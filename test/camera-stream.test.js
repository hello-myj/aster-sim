'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const { Host, E } = require('../src/host');
const { createCanvas } = require('../src/graphics');
const { wasmFixture } = require('./fixtures');

function fixture(t, camera = createCanvas(2, 1)) {
  let ms = 0;
  const host = new Host({
    manifest: { id: 'test.camera', abi: { min: '5.0', target: '5.0' }, permissions: ['camera'] },
    wasm: wasmFixture(), assets: new Map()
  }, { clock: () => ms }).start();
  t.after(() => host.stop());
  if (camera) {
    host.features.add(4);
    host.camera = camera;
  }
  const { aster_hw_call: hw, aster_sys_call: sys } = host.imports();
  const call = (op, ...args) => hw(0x110100 | op, ...args);
  const words = (off, n) => Array.from({ length: n }, (_, i) => host.u32(off + i * 4));
  function open(fps = 10) {
    assert.equal(call(1, fps, 1), 0);
    return host.u32(1);
  }
  function query() {
    [17, 1, 0].forEach((v, i) => host.u32(41 + 4 * i, v));
    return sys(0x10101, 0, 41, 12, 53, 16);
  }
  return { host, hw, sys, call, words, open, query, advance: dt => { ms += dt; } };
}

test('camera stream is a hardware route, gated by feature, version and consent', t => {
  const absent = fixture(t, null);
  assert.ok([E.DEVICE, E.UNSUPPORTED].includes(absent.call(1, 10, 1)));
  const f = fixture(t);
  f.host.permissions.clear();
  assert.equal(f.query(), 0);
  assert.deepEqual(f.words(53, 3), [1, 0, 0x1e]);
  assert.equal(f.sys(0x110101, 10, 1), E.UNSUPPORTED);
  assert.equal(f.hw(0x110201, 10, 1), E.ABI);
  assert.equal(f.call(5), E.UNSUPPORTED);
  assert.equal(f.call(1, 10, 1), E.PERMISSION);
  f.host.permissions.add('camera');
  assert.equal(f.call(1, 10, 1, 1), E.INVALID);
  for (const fps of [0, -1, 31]) assert.equal(f.call(1, fps, 1), E.INVALID);
  for (const off of [0, -1, 65533]) assert.equal(f.call(1, 10, off), E.INVALID);
  const h = f.open();
  assert.equal(f.call(1, 10, 5), E.BUSY);
  assert.equal(f.hw(0x70106, 5, 4), E.BUSY);
  assert.equal(f.call(4, h), 0);
  assert.equal(f.call(4, h), E.HANDLE);
  assert.equal(f.hw(0x70106, 5, 4), 0);
});

test('synthetic pixels, cadence, latest-frame overwrite and atomic snapshots', t => {
  const f = fixture(t), ctx = f.host.camera.getContext('2d');
  const h = f.open();
  assert.equal(f.call(2, h, 5, 4, 9), E.AGAIN);
  assert.equal(f.call(3, h, 21), 0);
  assert.deepEqual(f.words(21, 10), [2, 1, 0x1002, 4, 10, 0, 0, 0, 0, 0]);
  ctx.fillStyle = '#ff0000';
  ctx.fillRect(0, 0, 1, 1);
  ctx.fillStyle = '#00ff00';
  ctx.fillRect(1, 0, 1, 1);
  f.advance(99);
  assert.equal(f.call(2, h, 5, 4, 9), E.AGAIN);
  f.advance(1);
  assert.equal(f.call(3, h, 21), 0);
  assert.deepEqual(f.words(21, 10), [2, 1, 0x1002, 4, 10, 1, 1, 100, 0, 0]);
  ctx.fillStyle = '#0000ff';
  ctx.fillRect(0, 0, 2, 1);
  f.host.memory.grow(1);
  assert.equal(f.call(2, h, 5, 4, 9), 0);
  assert.deepEqual([...f.host.bytes(5, 4)], [0, 0xf8, 0xe0, 7]);
  assert.deepEqual(f.words(9, 3), [1, 100, 0]);
  assert.equal(f.call(2, h, 5, 4, 9), E.AGAIN);
  f.advance(370);
  assert.equal(f.call(2, h, 5, 4, 9), 0);
  assert.deepEqual([...f.host.bytes(5, 4)], [31, 0, 31, 0]);
  assert.deepEqual(f.words(9, 3), [4, 400, 2]);
  f.advance(30);
  assert.equal(f.call(3, h, 21), 0);
  f.advance(200);
  assert.equal(f.call(2, h, 5, 4, 9), 0);
  assert.deepEqual(f.words(9, 3), [7, 700, 4]);
});

test('bounds and overlap errors leave guest memory and the unread frame intact', t => {
  const f = fixture(t), h = f.open(30);
  f.host.bytes(5, 64).fill(0xaa);
  f.advance(1000);
  assert.equal(f.call(3, h, 65536 - 39), E.INVALID);
  for (const args of [[0, 4, 9], [5, 4, 0], [5, 3, 9], [5, 5, 9], [5, 4, 4],
    [-1, 4, 9], [5, -1, 9], [65532, 5, 9], [5, 4, 65525]]) {
    assert.equal(f.call(2, h, ...args), E.INVALID);
  }
  assert.deepEqual(f.host.bytes(5, 64), Buffer.alloc(64, 0xaa));
  assert.equal(f.call(2, h, 65532, 4, 9), 0);
  assert.deepEqual(f.words(9, 3), [30, 1000, 29]);
  f.advance(2 ** 32 * 1000);
  assert.equal(f.call(2, h, 5, 4, 9), 0);
  assert.deepEqual(f.words(9, 3), [30, 1000, 28]);
  f.host.camera.width++;
  f.advance(35);
  assert.equal(f.call(2, h, 5, 4, 9), E.IO);
  assert.equal(f.call(3, h, 21), 0);
  assert.equal(f.host.u32(57) | 0, E.IO);
});

test('foreign and stale handles, revocation, shutdown after a guest trap', t => {
  const a = fixture(t), b = fixture(t, a.host.camera);
  const h = a.open();
  assert.equal(b.call(1, 10, 1), E.BUSY);
  assert.equal(b.call(4, h), E.HANDLE);
  a.host.permissions.clear();
  assert.equal(a.call(3, h, 21), E.PERMISSION);
  assert.ok(!a.host.cameraStream);
  assert.ok(!a.host.handles.has(h));
  const h2 = b.open();
  assert.notEqual(h, h2);
  assert.equal(b.call(2, h, 5, 4, 9), E.HANDLE);
  b.host.permissions.clear();
  assert.equal(b.call(4, h2), 0);
  a.host.permissions.add('camera');
  const last = a.open();
  assert.notEqual(last, h);
  a.host.call = () => { throw new WebAssembly.RuntimeError('simulated trap'); };
  assert.throws(() => a.host.stop(), /simulated trap/);
  assert.ok(!a.host.cameraStream);
  assert.ok(!a.host.handles.has(last));
  b.host.permissions.add('camera');
  assert.notEqual(b.open(), last);
});
