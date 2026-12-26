'use strict';

// ABI 5 PCM 1.0. The ring owns mono input frames, while the sink receives
// 48 kHz stereo S16LE after mixing, before the hardware volume control.
const PCM_LIMIT = 4096, RATE = 48000;
const PREFILL = 1, PLAYING = 2, DRAINING = 3, DRAINED = 4, ERROR = 5;
const clip = sample => Math.max(-32768, Math.min(32767, sample));

class PcmStream {
  constructor(host, rate, channels, capacity, prefill) {
    this.host = host;
    this.handle = host.add('pcm', {});
    this.rate = rate;
    this.stride = channels * 2;
    this.samples = new Int16Array(capacity);
    this.prefill = prefill;
    this.state = PREFILL;
    this.started = false;
    this.head = this.fraction = this.queued = 0;
    this.accepted = this.consumed = this.underruns = this.error = 0;
    this.at = Math.floor(host.now() * RATE / 1000);
  }
  get playing() {
    return this.state === PLAYING;
  }
  write(data, E) {
    if (data.length % this.stride) return E.INVALID;
    if (this.state >= DRAINING) return this.error || E.PIPE;
    const capacity = this.samples.length;
    const count = Math.min(capacity - this.queued, data.length / this.stride);
    if (!count) return E.AGAIN;
    for (let i = 0; i < count; i++) {
      const p = i * this.stride, left = data.readInt16LE(p);
      this.samples[(this.head + this.queued + i) % capacity] =
        this.stride === 2 ? left : Math.trunc((left + data.readInt16LE(p + 2)) / 2);
    }
    this.queued += count;
    this.accepted = (this.accepted + count) >>> 0;
    if (this.queued >= this.prefill) {
      this.state = PLAYING;
      this.started = true;
    }
    return count * this.stride;
  }
  sample() {
    if (this.state === PREFILL || !this.queued) {
      if (this.playing) {
        this.underruns = (this.underruns + 1) >>> 0;
        this.state = PREFILL;
      }
      return 0;
    }
    const next = (this.head + 1) % this.samples.length;
    const a = this.samples[this.head], b = this.queued > 1 ? this.samples[next] : a;
    const result = a + Math.trunc((b - a) * this.fraction / RATE);
    this.fraction += this.rate;
    if (this.fraction >= RATE) {
      this.fraction -= RATE;
      this.head = next;
      this.queued--;
      this.consumed = (this.consumed + 1) >>> 0;
    }
    return result;
  }
  // Drain finite tails only. Cancellation stops all voices, retaining clips.
  stopVoices(drain) {
    let active = false;
    for (const [handle, { kind, voice }] of this.host.handles) {
      if (kind !== 'effect' || !voice.playing) continue;
      if (drain && !voice.loop && !voice.paused) {
        active = true;
        continue;
      }
      voice.stop(0, voice.at);
      this.host.send({ type: 'audio', op: 'effect-stop', handle, ms: 0 });
    }
    if (drain && !active) this.state = DRAINED;
  }
  sync() {
    const now = this.host.now(), end = Math.floor(now * RATE / 1000);
    let cursor = this.at;
    this.at = end;
    if (cursor >= end || this.host.paused || this.state >= DRAINED ||
        (this.state === PREFILL && !this.started)) return;
    const voices = [...this.host.handles.values()].filter(h => h.kind === 'effect' && h.voice.playing);
    const pair = [0, 0], output = this.host.options.pcmOutput;
    while (cursor < end && this.state < DRAINED) {
      const frames = Math.min(4096, end - cursor);
      const data = output && Buffer.allocUnsafe(frames * 4);
      let n = 0;
      for (; n < frames && this.state < DRAINED; n++) {
        const hadInput = this.queued > 0;
        pair[0] = pair[1] = this.sample();
        let active = false;
        for (const h of voices) {
          h.voice.mix(h.data, RATE, pair);
          active ||= h.voice.playing;
        }
        if (data) {
          data.writeInt16LE(clip(pair[0]), n * 4);
          data.writeInt16LE(clip(pair[1]), n * 4 + 2);
        }
        if (this.state === DRAINING && !this.queued) {
          if (hadInput) this.stopVoices(true);
          else if (!active) this.state = DRAINED;
        }
      }
      if (data) {
        try {
          output(data.subarray(0, n * 4), cursor);
        } catch {
          this.state = ERROR;
          this.error = -7; // ASTER_EIO
          this.stopVoices(false);
        }
      }
      cursor += n;
      // Without a sink, skip the remaining silence after starvation. The
      // usual effect clock can advance a loop across an arbitrarily long gap.
      if (!output && this.state === PREFILL) break;
    }
    for (const { voice } of voices) {
      voice.at = now - (end - cursor) * 1000 / RATE;
      if (cursor < end) voice.sync(now);
    }
  }
  close() {
    this.stopVoices(false);
    this.host.handles.delete(this.handle);
    this.host.pcm = null;
  }
}

function pcmCall(host, E, op, handle, input, len, out, cap) {
  if (host.stopped && !host.pcm) return E.PERMISSION;
  if (op !== 5 && !host.permissions.has('pcm')) return E.PERMISSION;
  const stream = host.pcm;
  if (op === 1) {
    if (handle || len !== 16 || cap !== 4) return E.INVALID;
    if (stream) return E.BUSY;
    if (host.nextHandle > 0x7fffffff) return E.SPACE;
    const [rate, channels, capacity, prefill] = [0, 4, 8, 12].map(i => host.u32(input + i));
    if (![16000, 24000, 32000, 44100, 48000].includes(rate) || ![1, 2].includes(channels) ||
        capacity < 256 || capacity > 4096 || !prefill || prefill > capacity) return E.INVALID;
    host.audioPosition();
    if (host.capture || host.audio.state || host.effectsActive()) return E.BUSY;
    host.pcm = new PcmStream(host, rate, channels, capacity, prefill);
    host.u32(out, host.pcm.handle);
    return 0;
  }
  if (!stream || handle !== stream.handle) return E.HANDLE;
  stream.sync();
  switch (op) {
    case 2:
      if (!len || len > PCM_LIMIT || cap) return E.INVALID;
      return stream.write(host.bytes(input, len), E);
    case 3:
      if (len || cap !== 32) return E.INVALID;
      [stream.state, stream.samples.length, stream.queued, stream.accepted, stream.consumed,
        stream.underruns, RATE, stream.error].forEach((v, i) => host.u32(out + i * 4, v));
      return 0;
    case 4:
      if (len || cap) return E.INVALID;
      if (stream.state < DRAINING) {
        stream.state = DRAINING;
        if (!stream.queued) stream.stopVoices(true);
      }
      return stream.error;
    case 5:
      if (len || cap) return E.INVALID;
      stream.close();
      return 0;
    default:
      return E.UNSUPPORTED;
  }
}

module.exports = { pcmCall, PCM_LIMIT };
