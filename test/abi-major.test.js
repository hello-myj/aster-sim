'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const { Host } = require('../src/host');
const { createCanvas } = require('../src/graphics');
const { FEATURES } = require('../src/replay');
const { checkManifest, decodePackage } = require('../src/package');
const { domains, operations } = require('../src/sdk-compat.json');
const { wasmFixture, packageFixture } = require('./fixtures');

function setup(t, wasm) {
  const manifest = { id: 'test.dispatch', abi: { min: '5.0', target: '5.0.0' }, permissions: ['pcm'] };
  const host = new Host({ manifest, wasm, assets: new Map() }, { clock: () => 0x10000002a });
  t.after(() => host.stop());
  if (!wasm) host.memory = new WebAssembly.Memory({ initial: 1 });
  return host;
}

test('ABI 5 accepts only compatible manifests', () => {
  const check = (min, target) => checkManifest({ id: 'test.abi', abi: { min, target } });
  assert.throws(() => checkManifest({ id: 'test.abi' }), /Invalid ABI/);
  for (const bad of [undefined, null, 5, '5', '５.0', '+5.0', '5.0\n', '5.', '5.0.', '5.0.0.0',
    '0005.0', '5.0000', '5.0.0000', '256.0', '5.256', '5.0.256']) {
    assert.throws(() => check(bad, '5.0'), /Invalid ABI/);
    assert.throws(() => check('5.0', bad), /Invalid ABI/);
  }
  for (const min of ['3.13.0', '4.7.0', '5.0.1', '5.1', '6.0'])
    assert.throws(() => check(min, min), /unsupported ABI/);
  assert.throws(() => check('5.0', '4.7'), /unsupported ABI/);
  assert.throws(() => check('5.0', '6.0'), /unsupported ABI/);
  assert.throws(() => check('5.0.1', '5.0'), /unsupported ABI/);
  check('5.0.0', '5.0');
  check('005.00', '5.255.255');
  assert.deepEqual(decodePackage(wasmFixture()).manifest.abi, { min: '5.0.0', target: '5.0.0' });
});

test('reject implicit initialization in both package loading and direct host startup', t => {
  for (const name of ['', '__post_instantiate', '__wasm_call_ctors']) {
    // A valid void function traps if executed. Include a multi-byte custom
    // section length carrying unrelated bytes that resemble a start section.
    const wasm = Buffer.from([
      0, 97, 115, 109, 1, 0, 0, 0, 0, 128, 1, 0, 8, 1, 0, ...Array(124).fill(0),
      1, 4, 1, 96, 0, 0, 3, 2, 1, 0,
      ...(name ? [7, name.length + 4, 1, name.length, ...Buffer.from(name), 0, 0] : [8, 1, 0]),
      10, 5, 1, 3, 0, 0, 11
    ]);
    assert.ok(WebAssembly.validate(wasm));
    const error = name ? /implicit WASM initializer/ : /WASM start section/;
    assert.throws(() => decodePackage(packageFixture(wasm)), error);
    const host = setup(t, wasm);
    assert.throws(() => host.start(), error);
    assert.equal(host.instance, undefined);
  }
  for (const suffix of [[0, 128], [0, 128, 128, 128, 128, 16], [7, 2, 1, 4]]) {
    const wasm = Buffer.concat([wasmFixture(), Buffer.from(suffix)]);
    assert.throws(() => decodePackage(wasm), /WASM/);
  }
});

test('static event slots require an immutable i32, eight-byte alignment and 56 valid bytes', t => {
  const withSlot = global => setup(t, wasmFixture(undefined, undefined, 6, global));
  const host = withSlot([0x7f, 0, 0x41, 0x80, 4, 11]); // 512
  host.options.allocationFailAt = 1;
  host.start();
  assert.equal(host.eventPtr, 512);
  assert.equal(host.metrics.allocationAttempts, 0);
  host.tick();
  assert.equal(host.u32(512), 56);
  assert.equal(host.u32(520), 1);
  host.memory.grow(1);
  host.tick();
  assert.equal(host.u32(536), 1);
  for (const global of [
    [0x7f, 1, 0x41, 0x80, 4, 11], // mutable i32
    [0x7d, 0, 0x43, 0, 0, 0, 68, 11], // immutable f32, also 512
    [0x7f, 0, 0x41, 0, 11],
    [0x7f, 0, 0x41, 4, 11],
    [0x7f, 0, 0x41, 0xf0, 0xff, 3, 11] // 65520
  ]) assert.throws(() => withSlot(global).start(), /Invalid __aster_event_slot/);
});

test('Wasm links six typed domain imports and reads now_ms directly from a real event', t => {
  // Store env.aster_sys_call(0x10102, 0, 0, 0, 0, 0) at byte 32.
  const event = [0, 0x41, 32, 0x41, 0x82, 0x82, 4, 0x41, 0, 0x41, 0, 0x41, 0, 0x41, 0,
    0x41, 0, 0x10, 0, 0x36, 2, 0, 0x0b];
  const h = setup(t, wasmFixture(event, 'aster_sys_call')).start();
  const env = h.imports();
  assert.deepEqual(domains, {
    aster_sys_call: [1, 3, 4, 6, 12, 16, 18],
    aster_storage_call: [8],
    aster_hw_call: [7, 15, 17],
    aster_gfx_call: [9, 10, 14],
    aster_media_call: [2, 5],
    aster_net_call: [11, 13]
  });
  assert.deepEqual(Object.keys(env).filter(k => k.startsWith('aster_')).sort(), Object.keys(domains).sort());
  assert.equal(typeof env.memcpy, 'function');
  h.tick();
  assert.equal(h.u32(32), 42);
  assert.equal(h.metrics.abiCalls.aster_sys_call, 1);
  for (const name of ['aster_dispatch', 'aster_time_now_ms', 'aster_gfx_exec', 'aster_log', 'constructor']) {
    const old = setup(t, wasmFixture(undefined, name));
    assert.throws(() => old.start(), /Unsupported import/);
  }
  for (const name of Object.keys(domains)) {
    assert.equal(env[name].length, 6);
    setup(t, wasmFixture(undefined, name)).start();
    const bad = setup(t, wasmFixture(undefined, name, 5));
    assert.throws(() => bad.start(), WebAssembly.LinkError);
  }
});

test('calls to the wrong domain fail before service or argument processing', t => {
  const env = setup(t).imports();
  for (const [name, ids] of Object.entries(domains)) {
    for (const { route } of [{ route: 0x10102 }, ...Object.values(operations)]) {
      if (!ids.includes(route >>> 16)) assert.equal(env[name](route, 1, 2, 3, 4, 5), -3, name);
    }
  }
  for (let op = 1; op <= 5; op++) assert.equal(env.aster_media_call(0x20100 | op), -3);
});

test('QUERY validates versions and excludes P4C5 PCM on the generic board', t => {
  const h = setup(t);
  const { aster_sys_call: sys } = h.imports();
  const query = (sid, major = 1, minor = 0) => {
    [sid, major, minor].forEach((v, i) => h.u32(17 + 4 * i, v));
    return sys(0x10101, 0, 17, 12, 29, 16);
  };
  const reply = () => [0, 4, 8, 12].map(i => h.u32(29 + i));
  assert.equal(query(1), 0);
  assert.deepEqual(reply(), [1, 0, 0x1e, 256]);
  assert.equal(query(17), -3);
  h.camera = createCanvas(2, 1);
  h.features.add(FEATURES.camera);
  for (const { route } of Object.values(operations)) {
    assert.equal(query(route >>> 16), 0);
    assert.ok(h.u32(37) & (1 << (route & 255)));
  }
  assert.equal(query(12), 0);
  assert.deepEqual(reply(), [1, 0, 0x06, 0]);
  assert.equal(query(1, 2), -13);
  assert.equal(query(1, 1, 1), -13);
  assert.equal(query(2), -3);
  assert.equal(query(0x10001), -3);
  assert.deepEqual(reply(), [1, 0, 0x06, 0]);
  for (const route of [0x10105, 0x20101, 0x20105, 0x301ff, 0xffff0101])
    assert.equal(sys(route, 0, 0, 0, 0, 0), -3);
  for (const route of [0x10201, 0x30005])
    assert.equal(sys(route, 0, 0, 0, 0, 0), -13);
});

test('core rejects null, overlapping, out-of-range and malformed buffers before any side effects', t => {
  const h = setup(t);
  const { aster_sys_call: sys } = h.imports();
  [1, 1, 0].forEach((v, i) => h.u32(32 + i * 4, v));
  const before = Buffer.from(h.buffer());
  for (const args of [
    [1, 1, 32, 12, 64, 16], [1, 0, 0, 12, 64, 16], [1, 0, 32, 12, 0, 16],
    [1, 0, 32, 11, 64, 16], [1, 0, 32, 12, 64, 17], [1, 0, 32, 12, 43, 16],
    [1, 0, 32, 12, 17, 16], [1, 0, -1, 12, 64, 16], [1, 0, 32, 12, 65521, 16],
    [2, 1, 0, 0, 0, 0], [2, 0, 1, 0, 0, 0], [2, 0, 0, 1, 0, 0],
    [2, 0, 0, 0, 1, 0], [2, 0, 0, 0, 0, 1], [2, 0, 0, 0, 64, 4],
    [3, 5, 32, 1, 0, 0], [3, -1, 32, 1, 0, 0], [3, 0, 32, 0, 0, 0],
    [3, 0, 32, 257, 0, 0], [3, 0, 65535, 2, 0, 0], [3, 0, 32, 1, 64, 0],
    [4, 0, 32, 3, 0, 0], [4, 0, 32, 4, 0, 4], [4, 0, 65533, 4, 0, 0]
  ]) {
    const [op, ...words] = args;
    assert.equal(sys(0x10100 | op, ...words), -1, args.join(','));
  }
  assert.deepEqual(h.buffer(), before);
  assert.deepEqual(h.logs, []);
  assert.equal(h.exitCode, null);
});

test('core preserves log levels, UTF-8 lengths and signed exit codes', t => {
  const h = setup(t);
  const { aster_sys_call: sys } = h.imports();
  h.bytes(1, 256).fill(65);
  assert.equal(sys(0x10103, 0, 1, 256, 0, 0), 0);
  assert.equal(h.logs[0].message, 'A'.repeat(256));
  h.bytes(1, 3).write('测');
  assert.equal(sys(0x10103, 4, 1, 3, 0, 0), 0);
  assert.equal(h.logs[1].level, 4);
  assert.equal(h.logs[1].message, '测');
  h.u32(65532, -7);
  assert.equal(sys(0x10104, 0, 65532, 4, 0, 0), 0);
  assert.equal(h.exitCode, -7);
});

test('all services enforce unused registers and the three graphics argument blocks', t => {
  const h = setup(t);
  h.permissions.add('mic');
  h.permissions.add('camera');
  h.camera = createCanvas(2, 1);
  h.features.add(FEATURES.camera);
  const env = h.imports(), sys = env.aster_sys_call;
  assert.equal(sys(operations.aster_system_get_abi_version.route, 0, 0, 0, 0, 0), 0x50000);
  assert.equal(sys(operations.aster_app_set_framerate.route, 44, 0, 0, 0, 0), 0);
  assert.equal(h.fps, 44);
  let packed = 0;
  for (const [name, { route, argc }] of Object.entries(operations)) {
    const domain = Object.keys(domains).find(k => domains[k].includes(route >>> 16));
    const call = env[domain];
    if (argc <= 4) {
      const words = [0, 0, 0, 0, 0];
      for (let i = argc; i < 5; i++) {
        words[i] = 1;
        assert.equal(call(route, ...words), -1, name);
        words[i] = 0;
      }
    } else {
      packed++;
      const length = argc * 4;
      for (const words of [[0, 0, length, 0, 0], [0, 17, length - 1, 0, 0],
          [0, 65537 - length, length, 0, 0], [1, 17, length, 0, 0],
          [0, 17, length, 1, 0], [0, 17, length, 0, 1]])
        assert.equal(call(route, ...words), -1, name);
    }
  }
  assert.equal(packed, 3);
  assert.equal(env.aster_gfx_call(0x90101, 0, 17, 36, 0, 0), -10); // Unaligned, valid block, bad surface.
});
