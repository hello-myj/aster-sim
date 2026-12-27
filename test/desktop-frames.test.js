'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const { inflateSync } = require('node:zlib');
const { Host } = require('../src/host');
const { createCanvas, to565 } = require('../src/graphics');
const { serviceApi } = require('./fixtures');
const { nextDeadline } = require('../src/desktop-worker');

function fixture(width, height, orientation, rgb565Frames = true) {
  const frames = [];
  const host = new Host(
    { manifest: { id: 'test.desktop-frames', orientation }, assets: new Map() },
    { width, height, rgb565Frames, send: frame => frames.push(frame) }
  );
  const size = width * height * 2;
  host.memory = new WebAssembly.Memory({ initial: Math.ceil((size + 64) / 65536) });
  const surface = { w: host.width, h: host.height, ptr: 64, flags: 0 };
  return { host, surface, frames, pixels: host.bytes(surface.ptr, size) };
}

test('desktop sends tightly packed RGB565 in the active APP orientation', () => {
  for (const [w, h, orientation] of [
    [240, 320], [320, 480], [460, 460], [480, 480], [241, 319],
    [240, 320, 'landscape'], [480, 320, 'portrait'], [1280, 720]
  ]) {
    const { host, surface, frames, pixels } = fixture(w, h, orientation);
    const rotated = orientation !== undefined;
    const width = rotated ? h : w, height = rotated ? w : h;
    pixels.writeUInt16LE(0xf800, 0);
    pixels.writeUInt16LE(0x07e0, width * 2);
    pixels.writeUInt16LE(0x001f, pixels.length - 2);
    host.present(surface);
    const [frame] = frames;
    assert.equal(frame.codec, 'rgb565-z');
    assert.deepEqual([frame.width, frame.height], [width, height]);
    assert.deepEqual(inflateSync(frame.data), pixels);
    assert.equal(host.presentCount, 1);
    assert.deepEqual(host.mapTouch(width, height), { x: width - 1, y: height - 1 });
  }
});

test('snapshot and replay digest represent the submitted pixels after guest memory changes', () => {
  const direct = fixture(241, 319), png = fixture(241, 319, undefined, false);
  png.surface.canvas = createCanvas(241, 319);
  direct.pixels.fill(Buffer.from([0xad, 0x63, 0x00, 0xf8]));
  direct.pixels.copy(png.pixels);
  direct.host.present(direct.surface);
  png.host.present(png.surface);
  assert.equal(png.frames[0].codec, undefined);
  direct.pixels.fill(0);
  direct.host.memory.grow(1);
  assert.deepEqual(to565(direct.host.screen), png.pixels);
  assert.equal(direct.host.stateDigest().pixelSha256, png.host.stateDigest().pixelSha256);
});

test('letterbox, partial and platform canvases use PNG and reset touch mapping correctly', () => {
  const { host, surface, frames, pixels } = fixture(320, 480);
  host.present(surface);
  const small = { w: 160, h: 120, flags: 2, ptr: 64, canvas: createCanvas(160, 120) };
  pixels.fill(Buffer.from([0, 0xf8]));
  host.present(small);
  assert.deepEqual(host.mapTouch(160, 240), { x: 80, y: 60 });
  assert.deepEqual(host.mapTouch(319, 479), { x: 159, y: 119 });
  const snapshot = to565(host.screen);
  assert.equal(snapshot.readUInt16LE(0), 0);
  assert.equal(snapshot.readUInt16LE(120 * 320 * 2), 0xf800);
  host.present(surface);
  assert.deepEqual(host.mapTouch(319, 479), { x: 319, y: 479 });
  host.present({ ...small, flags: 0 });
  host.present({ ...surface, flags: 1, ptr: 0, canvas: createCanvas(320, 480) });
  assert.deepEqual(frames.map(f => f.codec), ['rgb565-z', undefined, 'rgb565-z', undefined, undefined]);
  for (const i of [1, 3, 4]) assert.equal(frames[i].data.toString('ascii', 1, 4), 'PNG');
});

test('frame pacing absorbs timer jitter and restarts after suspension or FPS change', () => {
  assert.equal(nextDeadline(100, 103, 50), 120);
  assert.equal(nextDeadline(120, 121, 25), 160);
  assert.equal(nextDeadline(160, 5000, 50), 5020);
});

for (const rgb565 of [false, true]) {
  for (const acquired of [false, true]) {
    test(`explicit graphics damage preserves a direct frame (rgb565=${rgb565}, acquired=${acquired})`, () => {
      const { host, surface, frames, pixels } = fixture(6, 5, undefined, rgb565);
      host.heap = 4096;
      const api = serviceApi(host);
      const handle = host.add('surface', {
        ...surface, ptr: acquired ? surface.ptr : 0, canvas: createCanvas(6, 5)
      });
      const cmd = host.alloc(24), movie = host.alloc(12);
      const block = (x, y, w, h, color) => {
        [1, x | y << 16, w | h << 16, color, 0, 0].forEach((v, i) => host.u32(cmd + 4 * i, v));
        assert.equal(api.aster_gfx_exec(handle, cmd, 1, 0, 0, x, y, w, h), 1);
      };
      block(0, 0, 6, 5, 0x001f);
      host.bytes(movie, 12).fill(Buffer.from([0, 248]));
      assert.equal(api.aster_surface_flush(handle, movie, 1, 1, 3, 2, 3), 0);
      if (acquired) pixels.writeUInt16LE(0xffff, 0);
      block(2, 3, 2, 2, 0x07e0);
      const visible = to565(host.screen);
      assert.equal(visible.readUInt16LE(0), 0x001f);
      for (let y = 1; y < 5; y++) for (let x = 0; x < 6; x++) {
        const expected = y < 3 && x >= 1 && x < 4 ? 0xf800 :
          y >= 3 && x >= 2 && x < 4 ? 0x07e0 : 0x001f;
        assert.equal(visible.readUInt16LE(2 * (y * 6 + x)), expected);
      }
      assert.equal(host.presentCount, 3);
      if (rgb565) assert.deepEqual(inflateSync(frames[2].data), visible);
      assert.equal(api.aster_surface_present(handle), 0);
      assert.equal(to565(host.screen).readUInt16LE(14), 0x001f);
    });
  }

  test(`direct flush patches only the display, preserving the private canvas (rgb565=${rgb565})`, () => {
    const { host, surface, frames, pixels } = fixture(4, 4, undefined, rgb565);
    host.heap = 4096;
    const api = serviceApi(host);
    const handle = host.add('surface', { ...surface, canvas: createCanvas(4, 4) });
    pixels.writeUInt16LE(0x001f, 0);
    assert.equal(api.aster_surface_present(handle), 0);
    // Edit the private canvas outside the patch before submitting an external,
    // padded, unaligned source. Do not read the pending desktop frame yet.
    pixels.writeUInt16LE(0x07e0, 0);
    const src = host.alloc(16) + 1;
    host.bytes(src, 8).set([0, 248, 255, 255, 1, 2, 224, 7]);
    assert.equal(api.aster_surface_flush(handle, src, 1, 0, 1, 2, 3), 0);
    assert.equal(api.aster_surface_flush(handle, surface.ptr, 3, 3, 1, 1, 1), 0);
    assert.equal(host.presentCount, 3);
    const visible = to565(host.screen);
    assert.equal(visible.readUInt16LE(0), 0x001f);
    assert.equal(visible.readUInt16LE(2), 0xf800);
    assert.equal(visible.readUInt16LE(10), 0x07e0);
    assert.equal(visible.readUInt16LE(30), 0x07e0);
    assert.equal(pixels.readUInt16LE(2), 0);
    assert.equal(pixels.readUInt16LE(10), 0);
    if (rgb565) assert.deepEqual(inflateSync(frames[2].data), visible);
    assert.equal(api.aster_surface_flush(handle, src, 0, 0, 1, 3, 0x40000000), -1);
    assert.equal(host.presentCount, 3);
    assert.equal(api.aster_surface_present(handle), 0);
    assert.deepEqual(to565(host.screen), pixels);
  });
}

test('a direct update before acquire does not seed the private canvas', () => {
  const { host } = fixture(4, 4, undefined, false);
  host.heap = 4096;
  const api = serviceApi(host);
  const handle = host.add('surface', { w: 4, h: 4, flags: 0, ptr: 0, canvas: createCanvas(4, 4) });
  const src = host.alloc(2), buf = host.alloc(32);
  host.bytes(src, 2).writeUInt16LE(0xf800);
  assert.equal(api.aster_surface_flush(handle, src, 0, 0, 1, 1, 1), 0);
  assert.equal(to565(host.screen).readUInt16LE(0), 0xf800);
  host.u32(buf, 32);
  host.u32(buf + 4, 1);
  assert.equal(api.aster_surface_acquire(handle, buf, 32), 0);
  assert.equal(host.bytes(host.u32(buf + 8), 2).readUInt16LE(0), 0);
});
