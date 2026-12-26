'use strict';

const { to565 } = require('./graphics');
const MAX_FPS = 30, RGB565 = 0x1002, FRAME_SIZE = 12, STATUS_SIZE = 40;
const leases = new WeakMap();
let generation = 0;

function closeCameraStream(host) {
  const stream = host.cameraStream;
  if (!stream) return;
  leases.delete(stream.camera);
  host.handles.delete(stream.handle);
  host.cameraStream = null;
}

// A simulated camera is an injected canvas, never a desktop capture device.
// Sample on the simulation clock. Skipped periods are accounted for in O(1)
// and only the latest complete frame needs to be materialized.
function sync(host, stream) {
  if (stream.error) return;
  const elapsed = Math.floor(host.now()) - stream.start;
  const n = Math.floor(elapsed / 1000) * stream.fps +
    Math.floor((elapsed % 1000) * stream.fps / 1000);
  if (n <= stream.count) return;
  const { camera, width, height } = stream;
  try {
    if (host.camera !== camera || camera.width !== width || camera.height !== height)
      throw Error('Camera geometry changed');
    stream.pixels = to565(camera);
  } catch {
    stream.error = -7;
    stream.ready = false;
    stream.pixels = null;
    return;
  }
  stream.dropped = (stream.dropped + n - stream.count - (stream.ready ? 0 : 1)) >>> 0;
  stream.count = n;
  stream.timestamp = (stream.start + Math.floor(n / stream.fps) * 1000 +
    Math.ceil(n % stream.fps * 1000 / stream.fps)) >>> 0;
  stream.ready = true;
}

function cameraStreamHandlers(host) {
  const { E } = require('./host');
  function allowed() {
    if (host.permissions.has('camera')) return true;
    closeCameraStream(host);
    return false;
  }
  function owned(handle) {
    const s = host.cameraStream;
    return s && s.owner === host.instance && s.handle === handle ? s : null;
  }
  function valid(off, size) {
    return off !== 0 && host.memory && host.range(off, size);
  }
  function write(out, values) {
    values.forEach((value, i) => host.u32(out + i * 4, value));
  }
  return {
    aster_cam_stream_open(fps, out) {
      if (!allowed()) return E.PERMISSION;
      const camera = host.camera;
      if (!camera || !host.features.has(4)) return E.DEVICE;
      out >>>= 0;
      if (!Number.isInteger(fps) || fps < 1 || fps > MAX_FPS || !valid(out, 4))
        return E.INVALID;
      if (host.cameraStream || leases.has(camera)) return E.BUSY;
      if (generation >= 0xffffff) return E.SPACE;
      const { width, height } = camera;
      if (![width, height].every(v => Number.isInteger(v) && v > 0 && v <= 8192))
        return E.IO;
      const handle = 0x0c000000 | ++generation;
      host.cameraStream = {
        handle, camera, width, height, fps, owner: host.instance, start: Math.floor(host.now()),
        count: 0, dropped: 0, timestamp: 0, error: 0, ready: false, pixels: null
      };
      leases.set(camera, handle);
      host.handles.set(handle, { kind: 'camera' });
      host.metrics.handlePeak = Math.max(host.metrics.handlePeak, host.handles.size);
      host.u32(out, handle);
      return 0;
    },
    aster_cam_stream_read(handle, off, capacity, out) {
      if (!allowed()) return E.PERMISSION;
      const s = owned(handle);
      if (!s) return E.HANDLE;
      off >>>= 0;
      out >>>= 0;
      capacity >>>= 0;
      if (capacity < s.width * s.height * 2 || !valid(off, capacity) ||
          !valid(out, FRAME_SIZE) || (off + capacity > out && out + FRAME_SIZE > off))
        return E.INVALID;
      sync(host, s);
      if (s.error) return s.error;
      if (!s.ready) return E.AGAIN;
      host.bytes(off, s.pixels.length).set(s.pixels);
      write(out, [s.count, s.timestamp, s.dropped]);
      s.ready = false;
      s.pixels = null;
      return 0;
    },
    aster_cam_stream_status(handle, out) {
      if (!allowed()) return E.PERMISSION;
      const s = owned(handle);
      if (!s) return E.HANDLE;
      out >>>= 0;
      if (!valid(out, STATUS_SIZE)) return E.INVALID;
      sync(host, s);
      write(out, [s.width, s.height, RGB565, s.width * s.height * 2, s.fps,
        Number(s.ready), s.count, s.timestamp, s.dropped, s.error]);
      return 0;
    },
    aster_cam_stream_close(handle) {
      if (!owned(handle)) return E.HANDLE;
      closeCameraStream(host);
      return 0;
    }
  };
}

module.exports = { cameraStreamHandlers, closeCameraStream };
