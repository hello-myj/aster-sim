'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const path = require('node:path');
const { Host } = require('../src/host');
const { Replay } = require('../src/replay');
const { loadPackage } = require('../src/package');
const { serviceApi, wasmFixture } = require('./fixtures');

const p4 = { board: 'osptek-p4-st7102', soc: 'esp32p4', arch: 3 };
function fixture(t, options = {}, wasm = wasmFixture()) {
  let ms = 0;
  const chunks = [];
  const host = new Host(
    { manifest: { id: 'test.pcm', abi: { min: '5.0', target: '5.0' }, permissions: ['pcm'] },
      wasm, assets: new Map() },
    { clock: () => ms, deviceProfile: p4, pcmOutput: data => chunks.push(data), ...options }
  ).start();
  t.after(() => host.stop());
  const { aster_media_call: media, aster_sys_call: sys } = host.imports();
  // All ABI buffers are intentionally unaligned.
  const words = (p, values) => values.forEach((v, i) => host.u32(p + 4 * i, v));
  const read = (p, count) => Array.from({ length: count }, (_, i) => host.u32(p + 4 * i));
  const call = (op, ...args) => media(0x20100 | op, ...args);
  const open = (rate = 48000, channels = 1, capacity = 256, prefill = 1) => {
    words(9, [rate, channels, capacity, prefill]);
    return call(1, 0, 9, 16, 25, 4);
  };
  const write = samples => {
    const bytes = host.bytes(4097, samples.length * 2);
    samples.forEach((v, i) => bytes.writeInt16LE(v, 2 * i));
    return call(2, host.u32(25), 4097, bytes.length);
  };
  const status = () => {
    assert.equal(call(3, host.u32(25), 0, 0, 29, 32), 0);
    return read(29, 8);
  };
  const samples = () => {
    const b = Buffer.concat(chunks);
    return Array.from({ length: b.length / 2 }, (_, i) => b.readInt16LE(2 * i));
  };
  return { host, api: serviceApi(host), words, read, call, sys, open, write, status, samples,
    advance: dt => { ms += dt; } };
}

test('60 Hz replay accepts 400 mono samples per frame for ten seconds without starvation', t => {
  const r = new Replay({ version: 1, frames: 604, fps_num: 60, fps_den: 1, seed: 0, events: [] });
  const f = fixture(t, { clock: () => r.ms, pcmOutput: undefined });
  assert.equal(f.open(24000, 1, 2400, 1200), 0);
  const block = Array(400).fill(17);
  for (let i = 0; i < 600; i++) {
    r.step(f.host);
    assert.equal(f.write(block), 800);
  }
  assert.equal(r.ms, 9983);
  assert.equal(f.call(4, f.host.u32(25)), 0);
  for (let i = 0; i < 4; i++) r.step(f.host);
  assert.deepEqual(f.status(), [4, 2400, 0, 240000, 240000, 0, 48000, 0]);
});

test('P4C5 PCM discovery is independent of permission and honors missing audio-out', t => {
  for (const options of [{}, { noAudio: true }, { deviceProfile: { board: 'aster.esp32s3.lckfb' } }]) {
    const f = fixture(t, options);
    f.host.permissions.clear();
    f.words(9, [2, 1, 0]);
    const rc = f.sys(0x10101, 0, 9, 12, 25, 16);
    if (options.noAudio || options.deviceProfile) {
      assert.equal(rc, -3);
      assert.equal(f.open(), -3);
      continue;
    }
    assert.equal(rc, 0);
    assert.deepEqual(f.read(25, 4), [1, 0, 0x3e, 4096]);
    assert.equal(f.sys(0x20101, 0, 9, 16, 25, 4), -3);
    assert.equal(f.call(0), -3);
    assert.equal(f.call(6), -3);
    assert.equal(f.call(33), -3);
    assert.equal(f.call(1, 0, 9, 16, 24, 4), -1);
    assert.equal(f.open(), -4);
    assert.equal(f.host.u32(25), 1);
    assert.equal(f.call(5, 1), -10);
    f.host.permissions.add('pcm');
    assert.equal(f.open(), 0);
    f.host.permissions.clear();
    for (const op of [2, 3, 4]) assert.equal(f.call(op, f.host.u32(25)), -4);
    assert.equal(f.call(5, f.host.u32(25)), 0);
  }
});

test('PCM validates config, spans, handle lifetime and byte counts without partial mutations', t => {
  const f = fixture(t);
  for (const config of [[8000], [44100, 0], [44100, 3], [16000, 1, 255], [24000, 2, 4097],
    [48000, 2, 256, 0], [48000, 2, 256, 257]]) assert.equal(f.open(...config), -1);
  for (const args of [[0, 0, 16, 25, 4], [0, 9, 15, 25, 4], [0, 9, 16, 25, 3],
    [1, 9, 16, 25, 4], [0, 9, 16, -2, 4], [0, 9, 16, 8, 4]]) assert.equal(f.call(1, ...args), -1);
  assert.equal(f.open(32000, 2), 0);
  const id = f.host.u32(25);
  assert.equal(f.open(), -5);
  for (const args of [[2, id, 1, 0], [2, id, 0, 4], [2, id, 1, 2], [2, id, 1, 4100],
    [2, id, 1, 4, 10, 4], [2, id, 65535, 4], [3, id, 0, 0, 29, 31],
    [3, id, 0, 0, -4, 32], [4, id, 4, 1], [5, id, 0, 0, 0, 4]]) assert.equal(f.call(...args), -1);
  assert.deepEqual(f.status(), [1, 256, 0, 0, 0, 0, 48000, 0]);
  assert.equal(f.write(Array(600).fill(1)), 1024);
  assert.equal(f.write([1, 2]), -15);
  assert.deepEqual(f.status(), [2, 256, 256, 256, 0, 0, 48000, 0]);
  assert.equal(f.call(5, id), 0);
  assert.equal(f.open(24000, 1, 4096, 4096), 0);
  assert.notEqual(f.host.u32(25), id);
  for (const op of [2, 3, 4, 5]) assert.equal(f.call(op, id), -10);
  assert.equal(f.call(4, f.host.u32(25)), 0);
  assert.equal(f.status()[0], 4);
  assert.deepEqual(f.samples(), []);
});

test('finish bypasses prefill and linearly resamples private S16LE frames, including the last', t => {
  const f = fixture(t);
  assert.equal(f.open(16000, 1, 256, 256), 0);
  assert.equal(f.write([-300, 300]), 4);
  f.host.bytes(4097, 4).fill(0);
  f.host.memory.grow(1);
  f.advance(20);
  assert.deepEqual(f.status(), [1, 256, 2, 2, 0, 0, 48000, 0]);
  const id = f.host.u32(25);
  assert.equal(f.call(4, id), 0);
  assert.equal(f.call(4, id), 0);
  assert.equal(f.write([10]), -21);
  assert.equal(f.status()[0], 3);
  f.advance(1);
  assert.deepEqual(f.status(), [4, 256, 0, 2, 2, 0, 48000, 0]);
  assert.deepEqual(f.samples(), [-300, -100, 100, 300, 300, 300].flatMap(v => [v, v]));
});

test('44.1 kHz stereo folds to mono and preserves the rational cursor across ring wrap', t => {
  const f = fixture(t);
  assert.equal(f.open(44100, 2, 256, 240), 0);
  const src = Array.from({ length: 416 }, (_, i) => i * 131 - 27000);
  const stereo = values => values.flatMap(v => [v, v + Math.sign(v)]);
  assert.equal(f.write(stereo(src.slice(0, 240))), 960);
  f.advance(4);
  assert.deepEqual(f.status(), [2, 256, 64, 240, 176, 0, 48000, 0]);
  assert.equal(f.write(stereo(src.slice(240))), 704);
  assert.equal(f.call(4, f.host.u32(25)), 0);
  f.advance(9);
  f.host.tick();
  assert.deepEqual(f.status(), [4, 256, 0, 416, 416, 0, 48000, 0]);
  const expected = [];
  for (let n = 0; n < src.length * 48000; n += 44100) {
    const i = Math.floor(n / 48000), a = src[i], b = src[i + 1] ?? a;
    const sample = a + Math.trunc((b - a) * (n % 48000) / 48000);
    expected.push(sample, sample);
  }
  assert.deepEqual(f.samples(), expected);
});

test('a starvation counts once, freezes on pause and resumes only after re-prefill', t => {
  const f = fixture(t);
  assert.equal(f.open(48000, 1, 256, 96), 0);
  assert.equal(f.write(Array(96).fill(123)), 192);
  f.advance(1);
  f.host.setPaused(true);
  f.advance(60000);
  f.host.setPaused(false);
  assert.deepEqual(f.status(), [2, 256, 48, 96, 48, 0, 48000, 0]);
  f.advance(2);
  assert.deepEqual(f.status(), [1, 256, 0, 96, 96, 1, 48000, 0]);
  assert.equal(f.write(Array(48).fill(-123)), 96);
  f.advance(3);
  assert.deepEqual(f.status(), [1, 256, 48, 144, 96, 1, 48000, 0]);
  assert.equal(f.write(Array(48).fill(-123)), 96);
  f.advance(1);
  assert.deepEqual(f.status(), [2, 256, 48, 192, 144, 1, 48000, 0]);
  assert.deepEqual(f.samples(), [...Array(192).fill(123), ...Array(384).fill(0), ...Array(96).fill(-123)]);
});

function loadEffect(f, frames, left, right) {
  const bytes = 4 * frames, b = f.host.bytes(8193, bytes + 44);
  b.write('RIFF');
  b.writeUInt32LE(36 + bytes, 4);
  b.write('WAVEfmt ', 8);
  b.writeUInt32LE(16, 16);
  b.writeUInt16LE(1, 20);
  b.writeUInt16LE(2, 22);
  b.writeUInt32LE(48000, 24);
  b.writeUInt32LE(192000, 28);
  b.writeUInt16LE(4, 32);
  b.writeUInt16LE(16, 34);
  b.write('data', 36);
  b.writeUInt32LE(bytes, 40);
  for (let i = 0; i < frames; i++) {
    b.writeInt16LE(Array.isArray(left) ? left[i] : left, 44 + 4 * i);
    b.writeInt16LE(Array.isArray(right) ? right[i] : right, 46 + 4 * i);
  }
  const id = f.api.aster_audio_effect_load_memory(8193, bytes + 44);
  assert.ok(id > 0);
  return id;
}

test('PCM mixes effect voices before clipping, stops loops, drains finite tails and retains clips', t => {
  const f = fixture(t);
  const loop = loadEffect(f, 8, 20000, 10000), cue = loadEffect(f, 96, -12000, 7000);
  f.words(65, [36, 1, 1, 0, 0, 0, 65536, 32768, 0]);
  assert.equal(f.open(), 0);
  const id = f.host.u32(25);
  assert.equal(f.api.aster_audio_effect_play(cue), -5);
  assert.equal(f.api.aster_audio_effect_play_ex(loop, 65, 36), -5);
  assert.equal(f.write(Array(48).fill(30000)), 96);
  assert.equal(f.api.aster_audio_effect_play_ex(loop, 65, 36), 0);
  assert.equal(f.api.aster_audio_effect_play(cue), 0);
  assert.equal(f.call(4, id), 0);
  assert.equal(f.api.aster_audio_effect_play(cue), -5);
  f.advance(1);
  assert.deepEqual(f.status(), [3, 256, 0, 48, 48, 0, 48000, 0]);
  assert.equal(f.host.get(loop, 'effect').voice.playing, false);
  assert.equal(f.host.get(cue, 'effect').voice.playing, true);
  f.advance(2);
  assert.equal(f.status()[0], 4);
  assert.deepEqual(f.samples(), [
    ...Array(48).fill([28000, 32767]).flat(), ...Array(48).fill([-12000, 7000]).flat()
  ]);
  assert.equal(f.call(5, id), 0);
  assert.equal(f.api.aster_audio_effect_play(cue), 0);
  assert.equal(f.open(), -5);
  assert.equal(f.api.aster_audio_effect_stop(cue, 0), 0);
  assert.equal(f.open(), 0);
  assert.equal(f.write([123]), 2);
  assert.equal(f.api.aster_audio_effect_play(cue), 0);
  assert.equal(f.call(5, f.host.u32(25)), 0);
  assert.equal(f.host.get(cue, 'effect').voice.playing, false);
});

test('PCM effect changes render preceding samples first, preserving loop crossfade and gain ramp', t => {
  const f = fixture(t);
  const src = Array.from({ length: 8 }, (_, i) => i * 1000);
  const loop = loadEffect(f, 8, src, src);
  f.words(65, [36, 1, 1, 2, 8, 2, 65536, 65536, 0]);
  assert.equal(f.open(), 0);
  assert.equal(f.write(Array(96).fill(0)), 192);
  assert.equal(f.api.aster_audio_effect_play_ex(loop, 65, 36), 0);
  f.advance(1);
  f.words(65, [20, 1, 65536, 0, 1]);
  assert.equal(f.api.aster_audio_effect_set_params(loop, 65, 20), 0);
  const left = () => f.samples().filter((v, i) => !(i % 2));
  assert.equal(left().length, 48);
  assert.deepEqual(left().slice(0, 12),
    [0, 1000, 2000, 3000, 4000, 5000, 6000, 5000, 4000, 5000, 6000, 5000]);
  assert.equal(f.call(4, f.host.u32(25)), 0);
  f.advance(1);
  assert.equal(f.status()[0], 4);
  assert.equal(left()[48], Math.trunc(4000 * (65536 - Math.trunc(65536 / 48)) / 65536));
  assert.equal(left()[95], 0);
});

test('PCM reserves the audio device and releases all resources on sink failure or app exit', t => {
  const f = fixture(t, { pcmOutput() { throw Error('sink failed'); } });
  f.host.pcmInput = Buffer.alloc(4);
  f.host.features.add(5);
  assert.equal(f.api.aster_audio_capture_open(65, 24), -4);
  assert.equal(f.api.aster_audio_record(65, 4), -4);
  f.host.permissions.add('mic');
  const cap = f.api.aster_audio_capture_open(65, 24);
  assert.ok(cap > 0);
  assert.equal(f.open(), -5);
  assert.equal(f.api.aster_audio_capture_close(cap), 0);
  assert.equal(f.open(), 0);
  assert.equal(f.api.aster_audio_capture_open(65, 24), -5);
  assert.equal(f.api.aster_audio_record(65, 4), -5);
  assert.equal(f.api.aster_audio_start_file(0, 0), -5);
  assert.equal(f.write([1]), 2);
  f.advance(1);
  const status = f.status();
  assert.equal(status[0], 5);
  assert.equal(status[7] | 0, -7);
  assert.equal(f.write([2]), -7);
  assert.equal(f.call(4, f.host.u32(25)), -7);
  assert.equal(f.call(5, f.host.u32(25)), 0);
  assert.equal(f.open(), 0);
  f.host.stop();
  assert.equal(f.host.pcm, null);
  assert.equal(f.host.handles.size, 0);
  assert.equal(f.open(), -4);
});

test('teardown after a trapping frame cancels a live PCM stream without flushing it', t => {
  const f = fixture(t, {}, wasmFixture([0, 0, 11])); // unreachable
  assert.equal(f.open(), 0);
  assert.equal(f.write([1, 2, 3]), 6);
  assert.throws(() => f.host.tick(), WebAssembly.RuntimeError);
  f.host.stop();
  assert.equal(f.host.pcm, null);
  assert.equal(f.host.handles.size, 0);
  assert.deepEqual(f.samples(), []);
});

const dir = process.env.ASTER_SIM_SERVICE_DIR;
// Only the four terminating probes belong here. Fault probes require a worker watchdog.
for (const name of ['core', 'deny', 'mono', 'stereo']) {
  test('SDK service probe ' + name, { skip: !dir }, t => {
    const pkg = loadPackage(path.join(dir, 'aster.svc.' + name + '.ast'));
    assert.equal(pkg.manifest.id, 'aster.svc.' + name);
    let ms = 0, outputFrames = 0;
    const host = new Host(pkg, { deviceProfile: p4, clock: () => ms, width: 480, height: 480,
      pcmOutput(data) { outputFrames += data.length / 4; } });
    t.after(() => host.stop());
    host.start();
    for (let i = 0; i < 240 && host.exitCode === null; i++, ms += 33) host.tick();
    const logs = host.logs.map(log => log.message).join('');
    assert.equal(host.exitCode, 0, logs);
    assert.ok(logs.includes('svc ' + name + ' PASS'), logs);
    if (name === 'core') {
      assert.equal(host.eventPtr, host.instance.exports.__aster_event_slot.value);
      assert.equal(host.metrics.allocationAttempts, 0);
      assert.match(logs, /query=ok version=ok bounds=ok handle=ok domains=6/);
      assert.equal(logs.match(/calls=4096/g)?.length, 5);
    } else if (name === 'deny') assert.match(logs, /open=EPERM/);
    else {
      const frames = name === 'mono' ? 8000 : 22050;
      assert.ok(logs.includes('drained accepted=' + frames + ' consumed=' + frames), logs);
      assert.match(logs, /short=[1-9][0-9]* again=[1-9][0-9]* underruns=0 output_hz=48000/);
      assert.match(logs, /reopen=ok stale=EBADF/);
      assert.equal(outputFrames, 24000);
      assert.equal(host.pcm, null);
    }
  });
}
