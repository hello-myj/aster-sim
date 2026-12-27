'use strict';
const assert = require('node:assert/strict');
const test = require('node:test');
const { Host } = require('../src/host');
const { decodePackage } = require('../src/package');
const { readAotMemory, memoryBudget } = require('../src/app-memory');
const { serviceApi, packageFixture } = require('./fixtures');

const page = 65536, mib = 16 * page;
const p4 = { board: 'osptek-p4-st7102' };
const s31 = { board: 'fakepod-s31' };
const s3 = { board: 'aster.esp32s3.waveshare35b' };

function fixture(unit, initial, maximum, flags = 1) {
  const aot = Buffer.alloc(96);
  aot.write('\0aot');
  aot.writeUInt32LE(6, 4);
  aot.writeUInt32LE(48, 12);
  aot.writeUInt32LE(4, 32);
  aot[39] = 0x80;
  [1, 24, 0, 1, flags, unit, initial, maximum].forEach((x, i) => aot.writeUInt32LE(x, 64 + 4*i));
  return aot;
}
function packageWithAot(aot, target = 2) {
  const wasm = packageFixture();
  const at = Math.ceil(wasm.length / 4) * 4;
  const bytes = Buffer.alloc(at + aot.length);
  wasm.copy(bytes);
  bytes.writeUInt32LE(at, 28);
  bytes.writeUInt32LE(aot.length, 32);
  bytes.writeUInt32LE(target, 36);
  aot.copy(bytes, at);
  return decodePackage(bytes);
}
function screen(t, profile, width, height, memory) {
  const pkg = packageWithAot(fixture(30576, 1, 1));
  pkg.manifest.memory = memory;
  const h = new Host(pkg, { width, height, deviceProfile: profile }).start();
  t.after(() => h.stop());
  const api = serviceApi(h), desc = h.alloc(24), out = h.alloc(4), buf = h.alloc(32);
  return {
    h,
    create(flags, w = width, rows = height) {
      [24, 1, w, rows, 0x1002, flags].forEach((x, i) => h.u32(desc + i * 4, x));
      return api.aster_surface_create(desc, 24, out);
    },
    acquire() {
      h.u32(buf, 32);
      h.u32(buf+4, 1);
      assert.equal(api.aster_surface_acquire(h.u32(out), buf, 32), 0);
      return { ptr: h.u32(buf+8), flags: h.u32(buf+28) };
    },
    destroy() { assert.equal(api.aster_surface_destroy(h.u32(out)), 0); }
  };
}

test('only recognized RISC-V AOT layouts provide memory hints', () => {
  const aot = fixture(30576, 1, 1);
  assert.deepEqual(packageWithAot(aot).aotMemory, { initial: 30576, maximum: 30576, shared: false });
  assert.equal(packageWithAot(aot, 1).aotMemory, null);
  for (let end = 0; end < aot.length; ++end) assert.equal(readAotMemory(aot.subarray(0, end)), null);
  for (const [pos, value] of [[4, 5], [32, 0], [39, 0], [68, 0xffffffff], [76, 2], [80, 2], [88, 5]]) {
    const invalid = Buffer.from(aot);
    invalid.writeUInt32LE(value, pos);
    assert.equal(readAotMemory(invalid), null);
  }
});

test('IDF heap, folded initial and growth alignment respect the package maximum', () => {
  function estimate(memory, aot) {
    return memoryBudget({ manifest: { memory }, aotMemory: readAotMemory(aot) }, p4);
  }
  const fixed = fixture(30576, 1, 1);
  assert.equal(estimate({ initial: 12*page, max: mib, heap: 8*page }, fixed).effectiveHeapBytes, 4*page);
  assert.equal(estimate({ initial: page, max: mib, heap: 8*page }, fixed).effectiveHeapBytes, 15*page);
  assert.equal(estimate({ initial: page, heap: 4*mib }, fixed).effectiveHeapBytes, 2*mib);
  const growing = estimate({ initial: page, max: 8*page }, fixture(page, 6, 8, 3));
  assert.equal(growing.aotLayout, 'shared');
  assert.equal(growing.initialBytes, 6*page);
  assert.equal(growing.effectiveHeapBytes, page);
  assert.equal(growing.alignmentBytes, page);
  assert.equal(estimate({ initial: 7*page, max: 8*page }, fixture(page, 7, 8)).effectiveHeapBytes, 0);
});

test('IDF panel hints always fall back to charged, addressable ordinary buffers', t => {
  for (const [profile, width] of [[p4, 480], [s31, 460]]) {
    const app = screen(t, profile, width, width);
    assert.equal(app.h.memory.buffer.byteLength, page);
    assert.equal(app.create(1), 0);
    const d = app.h.diagnostics().memoryBudget;
    assert.equal(d.policy, 'esp-idf');
    assert.equal(d.effectiveHeapBytes, mib);
    assert.equal(d.surfaceBytes, Math.ceil(width * width * 2 / 64) * 64 + 63);
    const buf = app.acquire();
    assert.equal(buf.flags, 0);
    assert.ok(buf.ptr > 0);
    app.destroy();
    assert.equal(app.h.diagnostics().memoryBudget.surfaceBytes, 0);
  }
});

test('IDF falls back within explicit limits, with a diagnostic on insufficient room', t => {
  const app = screen(t, p4, 480, 480, { initial: 12*page, max: mib, heap: 8*page });
  assert.equal(app.create(1), -2);
  const d = app.h.diagnostics().memoryBudget;
  assert.equal(d.effectiveHeapBytes, 4*page);
  assert.deepEqual(d.lastSurfaceFailure, { requestedBytes: 460863, usedBytes: 0, panelFallback: true });
  assert.equal(app.create(0, 256, 256), 0);
  app.destroy();
  assert.equal(app.create(0, 256, 256), 0);
  assert.equal(app.h.alloc(mib+1), 0);
  const exact = screen(t, p4, 256, 128, { initial: page, max: 2*page });
  assert.equal(exact.create(0), -2); // padding counts even on an exact pixel boundary
  assert.equal(exact.h.diagnostics().memoryBudget.lastSurfaceFailure.requestedBytes, page + 63);
});

test('Zephyr, portable and unknown profiles do not inherit the IDF heap floor', t => {
  for (const profile of [s3, { board: 'aster.simulator' }, { board: 'unknown', soc: 'esp32p4' }, undefined]) {
    const app = screen(t, profile, 320, 480);
    assert.equal(app.h.diagnostics().memoryBudget.effectiveHeapBytes, 4*page);
    assert.equal(app.create(0), -2);
    assert.equal(app.create(1), 0);
    assert.deepEqual(app.acquire(), { ptr: 0, flags: 1 });
    app.destroy();
    assert.equal(app.create(1, 100, 100), 0);
    assert.equal(app.acquire().flags, 0);
  }
  const small = screen(t, s3, 240, 320, { initial: 3*page, max: 4*page });
  assert.equal(small.h.diagnostics().memoryBudget.effectiveHeapBytes, page);
  assert.equal(small.create(0), -2);
});
