'use strict';
const fs = require('node:fs');
const { wavEffect, EffectVoice } = require('./audio-effects');
let nextAudioSession = 1;
function wavInfo(b) {
  if (
    b.length < 12 ||
    b.toString('ascii', 0, 4) !== 'RIFF' ||
    b.toString('ascii', 8, 12) !== 'WAVE'
  )
    return { duration: 0, size: b.length, wav: false };
  let rate = 0,
    size = 0,
    native = false;
  for (let p = 12; p + 8 <= b.length; ) {
    const name = b.toString('ascii', p, p + 4),
      n = b.readUInt32LE(p + 4);
    if (p + 8 + n > b.length) throw Error('Truncated WAV');
    if (name === 'fmt ' && n >= 16) {
      rate = b.readUInt32LE(p + 16);
      native =
        b.readUInt16LE(p + 8) === 1 &&
        b.readUInt16LE(p + 10) === 2 &&
        b.readUInt32LE(p + 12) >= 8000 &&
        b.readUInt32LE(p + 12) <= 192000 &&
        b.readUInt16LE(p + 22) === 16;
    }
    if (name === 'data') size += n;
    p += 8 + n + (n & 1);
  }
  return { duration: rate ? Math.floor((size * 1000) / rate) : 0, size, wav: true, native };
}
function stopPlayback(host) {
  host.audio.state = host.audio.position = 0;
  for (const h of host.handles.values()) if (h.kind === 'effect') h.voice.stop(0, host.now());
  host.send({ type: 'audio', op: 'stop' });
  return 0;
}
module.exports = {
  audioFeedback(msg) {
    const a = this.audio;
    if (!a.session || msg.session !== a.session) return;
    if (
      msg.event === 'started' &&
      a.state === 1 &&
      Number.isFinite(msg.durationMs) &&
      msg.durationMs > 0 &&
      msg.durationMs <= 86400000
    ) {
      a.total = Math.round(msg.durationMs);
      a.position = Math.max(0, Math.min(a.total, Number(msg.positionMs) || 0));
      a.started = this.now();
    } else if (msg.event === 'ended' && a.state === 1) {
      a.state = 0;
      a.position = a.total;
    } else if (msg.event === 'error') {
      a.state = 0;
      this.log(3, 'Audio output could not decode the background stream');
    }
  },
  audioPosition() {
    const a = this.audio;
    if (a.effectOnly && a.state === 1 && !this.effectsActive()) {
      a.state = 0;
      a.position = 0;
    }
    const pos = a.position + (a.state === 1 ? this.now() - a.started : 0);
    if (a.total && pos >= a.total) {
      a.state = 0;
      a.position = a.total;
      return a.total;
    }
    return Math.floor(pos);
  },
  effectsActive() {
    let active = false;
    for (const h of this.handles.values())
      if (h.kind === 'effect') {
        h.voice.sync(this.now());
        active ||= h.voice.playing;
      }
    return active;
  },
  suspendEffects(paused) {
    for (const h of this.handles.values())
      if (h.kind === 'effect') h.voice.suspend(paused, this.now());
    this.send({ type: 'audio', op: 'effect-suspend', paused });
  },
  revokeFilePlayback(key) {
    const a = this.audio;
    if (!a.area || (key === 'sd' && a.area !== 'sd')) return;
    if (!a.effectOnly) {
      this.audioPosition();
      if (a.state) stopPlayback(this);
    }
    // Ignore late feedback for the retired stream. Loaded effects survive.
    a.session = a.area = undefined;
  },
  audioHandlers() {
    const enabled = () => this.features.has(6);
    const availableBytes = cap => Math.floor((this.now() - cap.started) * 44100 / 1000) * 4;
    const updateCapture = cap => {
      if (cap.end !== null) return;
      const produced = availableBytes(cap);
      if (produced - cap.offset > 88200) {
        cap.end = cap.offset + 88200;
        cap.error = -11;
      }
    };
    const control = op => {
      if (!enabled()) return -16;
      const a = this.audio;
      if (!this.pcm && !a.state && this.effectsActive()) {
        a.state = 1;
        a.total = a.bytes = a.position = 0;
        a.started = this.now();
        a.effectOnly = true;
      }
      a.position = this.audioPosition();
      a.started = this.now();
      if (op === 'pause') {
        if (a.state !== 1) return -12;
        a.state = 2;
      }
      if (op === 'resume') {
        if (a.state !== 2) return -12;
        a.state = 1;
      }
      if (op === 'stop') return stopPlayback(this);
      if (op === 'pause' || op === 'resume') this.suspendEffects(op === 'pause' || this.paused);
      this.send({ type: 'audio', op });
      return 0;
    };
    return {
      aster_audio_capture_open: (p, n) => {
        if (!this.features.has(5)) return -16;
        if (!p || n < 24 || !this.range(p, 24)) return -1;
        if (this.pcm || this.capture || this.audio.state) return -5;
        if (!this.pcmInput?.length || this.pcmInput.length % 4) return -7;
        const handle = this.nextHandle++;
        this.capture = { handle, started: this.now(), offset: 0, end: null, error: 0 };
        [24, 1, 44100, 2, 16, 0].forEach((v, i) => this.u32(p + i * 4, v));
        return handle;
      },
      aster_audio_capture_read: (handle, p, n) => {
        const cap = this.capture;
        if (!cap || cap.handle !== handle) return -10;
        if (!p || n <= 0 || n % 4 || !this.range(p, n)) return -1;
        updateCapture(cap);
        const count = Math.min(n, (cap.end ?? availableBytes(cap)) - cap.offset);
        if (!count) return cap.end === null ? -15 : cap.error;
        const dest = this.bytes(p, count);
        for (let done = 0; done < count;) {
          const pos = cap.offset % this.pcmInput.length;
          const chunk = Math.min(count - done, this.pcmInput.length - pos);
          this.pcmInput.copy(dest, done, pos, pos + chunk);
          cap.offset += chunk;
          done += chunk;
        }
        return count;
      },
      aster_audio_capture_finish: handle => {
        const cap = this.capture;
        if (!cap || cap.handle !== handle) return -10;
        updateCapture(cap);
        cap.end ??= availableBytes(cap);
        return 0;
      },
      aster_audio_capture_close: handle => {
        if (!this.capture || this.capture.handle !== handle) return -10;
        this.capture = null;
        return 0;
      },
      // Optional audio-stream capability is absent: no fake whole-file streaming.
      aster_audio_stream_open: () => -16,
      aster_audio_stream_write: () => -16,
      aster_audio_stream_finish: () => -16,
      aster_audio_stream_status: () => -16,
      aster_audio_stream_close: () => -16,
      aster_audio_get_info: (p, n) => {
        if (!enabled() && !this.pcmInput) return -16;
        if (!this.struct(p, n, 24)) return -1;
        [44100, 2, 16, 0].forEach((v, i) => this.u32(p + 8 + i * 4, v));
        return 0;
      },
      aster_audio_set_volume: volume => {
        if (!enabled()) return -16;
        if (volume < 0 || volume > 100) return -1;
        this.volume = volume;
        this.send({ type: 'audio', op: 'volume', volume });
        return 0;
      },
      aster_audio_get_volume: () => (enabled() ? this.volume : -16),
      aster_audio_start_file: (p, n) => {
        if (!enabled()) return -16;
        if (this.pcm || this.capture) return -5;
        const file = this.virtual(p, n),
          data = this.readVirtualFile(file),
          info = wavInfo(data);
        if (!info.wav && !(data[0] === 0xff || data.toString('ascii', 0, 3) === 'ID3')) return -3;
        for (const h of this.handles.values()) if (h.kind === 'effect') h.voice.stop(0, this.now());
        this.send({ type: 'audio', op: 'stop' });
        this.audio = {
          session: nextAudioSession++,
          area: file.area,
          state: 1,
          total: info.duration,
          bytes: info.size,
          position: 0,
          started: this.now()
        };
        this.send({
          type: 'audio',
          op: 'start',
          session: this.audio.session,
          data,
          volume: this.volume
        });
        return 0;
      },
      aster_audio_pause: () => control('pause'),
      aster_audio_resume: () => control('resume'),
      aster_audio_stop: () => control('stop'),
      aster_audio_seek: ms => {
        if (!enabled()) return -16;
        if (!this.audio.state) return -12;
        if (this.audio.total && ms > this.audio.total) return -1;
        this.audio.position = ms >>> 0;
        this.audio.started = this.now();
        this.send({ type: 'audio', op: 'seek', ms });
        return 0;
      },
      aster_audio_get_state: (p, n) => {
        if (!enabled()) return -16;
        if (!this.struct(p, n, 32, 2)) return -1;
        const ms = this.audioPosition(),
          a = this.audio;
        [
          a.state || (!this.pcm && this.effectsActive() ? 1 : 0),
          a.bytes,
          a.total ? Math.floor((a.bytes * ms) / a.total) : 0,
          this.volume,
          ms,
          a.total
        ].forEach((v, i) => this.u32(p + 8 + i * 4, v));
        return 0;
      },
      aster_audio_get_lyrics: () => (enabled() ? 0 : -16),
      aster_audio_effect_load: (p, n) => {
        if (!enabled()) return -16;
        const data = this.readVirtual(p, n),
          info = wavEffect(data);
        if ([...this.handles.values()].filter(x => x.kind === 'effect').length >= 4) return -2;
        const voice = new EffectVoice(info);
        voice.paused = this.paused;
        const handle = this.add('effect', { data, info, voice });
        this.send({ type: 'audio', op: 'effect-load', handle, data, info });
        return handle;
      },
      aster_audio_effect_load_memory: (p, n) => {
        if (!enabled() || !this.features.has(22)) return -16;
        n >>>= 0;
        if (n < 12 || n > 69632) return -1;
        const data = Buffer.from(this.bytes(p, n)),
          info = wavEffect(data);
        if ([...this.handles.values()].filter(x => x.kind === 'effect').length >= 4) return -2;
        const voice = new EffectVoice(info);
        voice.paused = this.paused;
        const handle = this.add('effect', { data, info, voice });
        this.send({ type: 'audio', op: 'effect-load', handle, data, info });
        return handle;
      },
      aster_audio_effect_play: h => {
        if (!enabled()) return -16;
        if (this.pcm && !this.pcm.playing) return -5;
        if (this.audio.state === 2) return -12;
        this.get(h, 'effect').voice.play(
          { flags: 0, start: 0, end: 0, fade: 0, pitch: 65536, gain: 65536, ms: 0 },
          this.now()
        );
        this.send({ type: 'audio', op: 'effect', handle: h, volume: this.volume });
        return 0;
      },
      aster_audio_effect_play_ex: (h, p, n) => {
        if (!enabled() || !this.features.has(21)) return -16;
        if (n !== 36) return -1;
        const b = this.bytes(p, n),
          u = i => b.readUInt32LE(i * 4);
        if (u(0) !== n || u(1) !== 1) return -1;
        if (this.pcm && !this.pcm.playing) return -5;
        if (this.audio.state === 2) return -12;
        const d = {
          flags: u(2),
          start: u(3),
          end: u(4),
          fade: u(5),
          pitch: u(6),
          gain: u(7),
          ms: u(8)
        };
        const rc = this.get(h, 'effect').voice.play(d, this.now());
        if (!rc)
          this.send({ type: 'audio', op: 'effect', handle: h, desc: d, volume: this.volume });
        return rc;
      },
      aster_audio_effect_set_params: (h, p, n) => {
        if (!enabled() || !this.features.has(21)) return -16;
        if (n !== 20) return -1;
        const b = this.bytes(p, n),
          u = i => b.readUInt32LE(i * 4);
        if (u(0) !== n || u(1) !== 1) return -1;
        const params = { pitch: u(2), gain: u(3), ms: u(4) },
          rc = this.get(h, 'effect').voice.change(params, this.now());
        if (!rc) this.send({ type: 'audio', op: 'effect-params', handle: h, params });
        return rc;
      },
      aster_audio_effect_stop: (h, ms) => {
        if (!enabled() || !this.features.has(21)) return -16;
        const rc = this.get(h, 'effect').voice.stop(ms >>> 0, this.now());
        if (!rc) this.send({ type: 'audio', op: 'effect-stop', handle: h, ms: ms >>> 0 });
        return rc;
      },
      aster_audio_effect_unload: h => {
        if (!enabled()) return -16;
        this.get(h, 'effect');
        this.handles.delete(h);
        this.send({ type: 'audio', op: 'effect-unload', handle: h });
        return 0;
      },
      aster_audio_record: (p, n) => {
        if (this.pcm || this.capture) return -5;
        if (!this.pcmInput) return -16;
        if (n > this.pcmInput.length) return -11;
        this.bytes(p, n).set(this.pcmInput.subarray(0, n));
        return n;
      }
    };
  },
  wifiHandlers() {
    const allowed = () => {
      this.permission('wifi');
      return this.features.has(7);
    };
    const operation = (op, fn) => {
      if (!allowed()) return -16;
      this.wifi.last = op;
      fn();
      return 0;
    };
    return {
      aster_wifi_scan_start: () => operation(1, () => {}),
      aster_wifi_scan_results: (p, cap) => {
        if (!allowed()) return -16;
        if (!cap) return 0;
        this.bytes(p, 56).fill(0);
        this.u32(p, 56);
        this.u32(p + 4, 1);
        this.output(p + 8, 'Aster Simulator', 33, true);
        this.u32(p + 44, -42);
        this.u32(p + 48, 6);
        this.u32(p + 52, 1);
        return 1;
      },
      aster_wifi_connect: (p, n, password, pn) => {
        if (!n || n > 32 || pn > 63) return -1;
        this.bytes(password, pn);
        const ssid = this.string(p, n);
        return operation(2, () => {
          this.wifi.ssid = this.wifi.saved = ssid;
          this.wifi.state = 9;
        });
      },
      aster_wifi_disconnect: () =>
        operation(3, () => {
          this.wifi.state = 0;
          this.wifi.ssid = '';
        }),
      aster_wifi_reconnect: () => {
        if (!this.wifi.saved) {
          this.permission('wifi');
          return -6;
        }
        return operation(4, () => {
          this.wifi.state = 9;
          this.wifi.ssid = this.wifi.saved;
        });
      },
      aster_wifi_forget: () =>
        operation(5, () => {
          this.wifi.saved = '';
          this.wifi.ssid = '';
          this.wifi.state = 0;
        }),
      aster_wifi_status: (p, n) => {
        if (!allowed()) return -16;
        if (!this.struct(p, n, 84)) return -1;
        [this.wifi.state, 0, this.wifi.last, 0, this.wifi.state === 9 ? -42 : 0, 1].forEach(
          (v, i) => this.u32(p + 8 + i * 4, v)
        );
        this.output(p + 32, this.wifi.ssid, 33, true);
        this.output(p + 65, this.wifi.state === 9 ? '192.0.2.2' : '', 16, true);
        return 0;
      },
      aster_wifi_get_saved_ssid: (p, n) => {
        if (!allowed()) return -16;
        return this.wifi.saved ? this.output(p, this.wifi.saved, n, true) : -6;
      }
    };
  }
};
