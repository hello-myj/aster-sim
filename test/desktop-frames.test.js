'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const { inflateSync } = require('node:zlib');
const { Host } = require('../src/host');
const { createCanvas, to565 } = require('../src/graphics');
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
