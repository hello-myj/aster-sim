'use strict';
const fs = require('node:fs');
const crypto = require('node:crypto');
const { deflateSync, inflateSync } = require('node:zlib');
const { FEATURES } = require('./replay');
const { Network } = require('./network');
const { Http } = require('./http');
const { Mqtt } = require('./mqtt');
const { Ws } = require('./ws');
const { NetAbi } = require('./net');
const { createServices } = require('./services');
const { cameraStreamHandlers, closeCameraStream } = require('./camera-stream');
const { launchHandlers } = require('./launch');
const { SessionPermissions, validPermissionChange } = require('./permissions');
const path = require('node:path');
const { performance } = require('node:perf_hooks');
const { createCanvas, textFont, decodeImage, to565, from565, execGraphics } = require('./graphics');
const { MemoryFS } = require('./memory-fs');
const { memoryBudget, surfaceCost } = require('./app-memory');
const { validRelative, validSharedPath, checkManifest, checkWasmLifecycle } = require('./package');
// Public ABI triple is the reviewed contract, single-sourced from the snapshot;
// the packed form feeds aster_system_get_abi_version (0x00MMmmPP).
const compat = require('./sdk-compat.json');
const abiParts = String(compat.abi).split('.').map(Number);
const abiPacked = ((abiParts[0] << 16) | (abiParts[1] << 8) | abiParts[2]) >>> 0;
// JS exposes an i32 and an f32 global as the same Number. Let the engine
// check the exact type and mutability via (import "m" "g" (global i32)).
const eventSlotType = new WebAssembly.Module(Uint8Array.of(
  0, 97, 115, 109, 1, 0, 0, 0,
  2, 8, 1, 1, 109, 1, 103, 3, 0x7f, 0
));
const EVENT_BYTES = 56;
const E = {
  INVALID: -1,
  MEMORY: -2,
  UNSUPPORTED: -3,
  PERMISSION: -4,
  BUSY: -5,
  MISSING: -6,
  IO: -7,
  EXISTS: -9,
  HANDLE: -10,
  SPACE: -11,
  STATE: -12,
  ABI: -13,
  AGAIN: -15,
  DEVICE: -16,
  PIPE: -21
};
function operationFeature(name) {
  if (name.startsWith('aster_gfx_') || name.startsWith('aster_surface_') ||
      name === 'aster_display_get_info') return FEATURES.display;
  if (name === 'aster_input_touch') return FEATURES.touch;
  if (name === 'aster_input_keys_state') return FEATURES.keyboard;
  if (name.startsWith('aster_cam_') && name !== 'aster_cam_stream_close') return FEATURES.camera;
  if (name === 'aster_accel_read') return FEATURES.accelerometer;
  if (name === 'aster_gyro_read') return FEATURES.gyroscope;
  if (name.startsWith('aster_fs_') || name.startsWith('aster_kv_')) return FEATURES.filesystem;
  if (name === 'aster_time_get') return FEATURES.rtc;
  return null;
}
function storeReleaseNumber(version) {
  if (typeof version !== 'string' || !/^\d+\.\d+(?:\.\d+)?$/.test(version)) return -1;
  const [major, minor, patch = 0] = version.split('.').map(Number);
  return Math.max(major, minor, patch) <= 255 ? major * 65536 + minor * 256 + patch : -1;
}

function fitBox(bw, bh, gw, gh) {
  let dw, dh;
  if (gw * bh <= gh * bw) {
    dw = gw;
    dh = Math.floor((bh * gw) / bw);
  } else {
    dh = gh;
    dw = Math.floor((bw * gh) / bh);
  }
  dw = Math.max(1, Math.min(gw, dw || 1));
  dh = Math.max(1, Math.min(gh, dh || 1));
  return { bw, bh, dw, dh, mx: Math.floor((gw - dw) / 2), my: Math.floor((gh - dh) / 2) };
}
function errno(e) {
  return (
    {
      ENOENT: -6,
      EEXIST: -9,
      EACCES: -4,
      EPERM: -4,
      ENOSPC: -11,
      EBADF: -10,
      ENOTDIR: -1,
      EISDIR: -1
    }[e.code] || -7
  );
}
class Host {
  constructor(pkg, options = {}) {
    this.pkg = pkg;
    this.options = options;
    this.manifest = pkg.manifest;
    this.firmwareFonts = options.firmwareFonts
      ? new (require('./firmware-fonts').FirmwareFonts)(options.firmwareFonts)
      : null;
    this.maxTouchPoints = options.maxTouchPoints ?? 2;
    if (
      !Number.isInteger(this.maxTouchPoints) ||
      this.maxTouchPoints < 1 ||
      this.maxTouchPoints > 5
    )
      throw Error('maxTouchPoints must be 1..5');
    this.width = options.width || 240;
    this.height = options.height || 320;
    if (
      (this.manifest.orientation === 'landscape' && this.width < this.height) ||
      (this.manifest.orientation === 'portrait' && this.width > this.height)
    )
      [this.width, this.height] = [this.height, this.width];
    this.metrics = {
      abiCalls: {},
      allocationAttempts: 0,
      guestPeakBytes: 0,
      hostAllocationPeakBytes: 0,
      handlePeak: 0,
      frameMs: [],
      frameSamples: 0,
      frameTotalMs: 0,
      frameMaxMs: 0
    };
    this.phase = 'load';
    this.handles = new Map();
    this.nextHandle = 1;
    this.timerSequence = 0;
    this.timerSlots = Array(8).fill(0);
    this.freeBlocks = [];
    this.allocations = new Map();
    this.permissions = new SessionPermissions(this, this.manifest.permissions || []);
    this.fps = 30;
    this.frame = 0;
    this.boot = performance.now();
    this.exitCode = null;
    this.paused = false;
    this.stopped = false;
    this.keys = new Set();
    this.touches = new Map();
    this.logs = [];
    this.accel = options.accel || [0, 0, 9.80665];
    this.gyro = options.gyro || [0, 0, 0];
    this.imuSample = null;
    this.imuSequence = 0;
    this.features = new Set([0, 1, 2, 3, 9, 10, 11, 12, 14]);
    if (options.wifi) this.features.add(7);
    if (options.network && options.clock)
      throw Error('Real networking is unavailable in deterministic replay');
    if (options.network) for (const bit of [15, 16, 17, 19, 20]) this.features.add(bit);
    this.network = new Network(this);
    this.http = new Http(this);
    this.mqtt = new Mqtt(this);
    this.ws = new Ws(this);
    this.netabi = new NetAbi(this);
    if (options.camera) {
      this.camera = decodeImage(fs.readFileSync(options.camera), 320, 240).canvas;
      this.features.add(4);
    }
    if (options.pcmInput) {
      this.pcmInput = fs.readFileSync(options.pcmInput);
      this.features.add(5);
    }
    if (!options.noAudio) {
      this.features.add(6);
      this.features.add(21);
      this.features.add(22);
    }
    for (const name of options.missingFeatures || []) this.features.delete(FEATURES[name]);
    this.volume = 70;
    this.audio = { state: 0, total: 0, bytes: 0, position: 0, started: this.now() };
    this.wifi = { ssid: '', state: 0, last: 0, saved: '' };
    this.storageFs = options.state
      ? fs
      : options.memoryStorage || new MemoryFS(options.storageBytes);
    this.initStorage(path.resolve(options.state || path.join(__dirname, '../memory-session')));
    this.memoryBudget = memoryBudget(pkg, options.deviceProfile);
    this.maxLinear = this.memoryBudget.maxBytes ?? 0x100000000;
    this.lastSurfaceFailure = null;
    this.fit = null;
    this.rgb565Frames = options.rgb565Frames ?? (process.env.ASTER_DESKTOP_RGB565 === '1');
    this.screenCanvas = createCanvas(this.width, this.height);
    this.pendingPixels = null;
    this.presentCount = 0;
    this.send = options.send || (() => {});
    const unavailable = this.launchRestriction(this.manifest);
    if (unavailable) throw Error(unavailable);
  }
  launchRestriction(manifest) {
    const board = this.options.deviceProfile?.board || 'aster.simulator';
    if (manifest.supported_boards?.length && !manifest.supported_boards.includes(board))
      return `Unsupported board: ${board}`;
    for (const feature of manifest.requires || [])
      if (!this.features.has(FEATURES[feature])) return `Required capability unavailable: ${feature}`;
    return null;
  }
  now() {
    return this.options.clock ? this.options.clock() : Math.floor(performance.now() - this.boot);
  }
  buffer() {
    return Buffer.from(this.memory.buffer);
  }
  range(p, n) {
    return (
      Number.isInteger(p) &&
      Number.isInteger(n) &&
      (p >>> 0) + (n >>> 0) <= this.memory.buffer.byteLength &&
      n >= 0
    );
  }
  bytes(p, n) {
    if (!this.range(p, n)) throw Object.assign(Error('WASM memory bounds'), { code: 'EINVAL' });
    return this.buffer().subarray(p >>> 0, (p >>> 0) + n);
  }
  u32(p, v) {
    if (v === undefined) return this.bytes(p, 4).readUInt32LE();
    this.bytes(p, 4).writeUInt32LE(v >>> 0);
  }
  string(p, n) {
    return this.bytes(p, n).toString('utf8');
  }
  cstring(p) {
    const b = this.buffer();
    p >>>= 0;
    if (p >= b.length) throw Error('Invalid string');
    const end = b.indexOf(0, p);
    if (end < 0) throw Error('Unterminated string');
    return b.toString('utf8', p, end);
  }
  output(p, text, cap, nul = false) {
    const b = Buffer.from(text);
    if (b.length + (nul ? 1 : 0) > cap) return -11;
    this.bytes(p, cap);
    b.copy(this.buffer(), p);
    if (nul) this.buffer()[p + b.length] = 0;
    return b.length;
  }
  struct(p, cap, size, version = 1) {
    if (cap < size || !this.range(p, size) || this.u32(p) < size || this.u32(p + 4) !== version)
      return false;
    this.bytes(p, size).fill(0);
    this.u32(p, size);
    this.u32(p + 4, version);
    return true;
  }
  add(kind, value, type = 0, sequence = this.nextHandle++) {
    const h = (type | sequence) >>> 0;
    this.handles.set(h, { kind, ...value });
    this.metrics.handlePeak = Math.max(this.metrics.handlePeak, this.handles.size);
    return h;
  }
  get(h, kind) {
    const v = this.handles.get(h >>> 0);
    if (!v || v.kind !== kind) throw Object.assign(Error('Bad handle'), { code: 'EBADF' });
    return v;
  }
  alloc(n) {
    if (++this.metrics.allocationAttempts === this.options.allocationFailAt) return 0;
    if (n < 0 || n > this.maxLinear) return 0;
    n = Math.ceil(Math.max(n, 1) / 16) * 16;
    const i = this.freeBlocks.findIndex(x => x.n >= n);
    if (i >= 0) {
      const block = this.freeBlocks.splice(i, 1)[0];
      if (block.n > n) this.freeBlocks.push({ p: block.p + n, n: block.n - n });
      this.allocations.set(block.p, n);
      this.trackMemory();
      return block.p;
    }
    const p = this.heap,
      end = p + n;
    if (end > this.maxLinear) return 0;
    if (end > this.memory.buffer.byteLength) {
      try {
        this.memory.grow(Math.ceil((end - this.memory.buffer.byteLength) / 65536));
      } catch {
        return 0;
      }
    }
    this.heap = end;
    this.allocations.set(p, n);
    this.trackMemory();
    return p;
  }
  free(p) {
    const n = this.allocations.get(p);
    if (n) {
      this.allocations.delete(p);
      this.freeBlocks.push({ p, n });
      this.freeBlocks.sort((a, b) => a.p - b.p);
      for (let i = 0; i < this.freeBlocks.length - 1; ) {
        const a = this.freeBlocks[i],
          b = this.freeBlocks[i + 1];
        if (a.p + a.n === b.p) {
          a.n += b.n;
          this.freeBlocks.splice(i + 1, 1);
        } else i++;
      }
    }
  }
  surfaceBytes() {
    let total = 0;
    for (const h of this.handles.values())
      if (h.kind === 'surface') total += surfaceCost(this.memoryBudget, h.w, h.h, h.flags);
    return total;
  }
  permission(p) {
    if (!this.permissions.has(p))
      throw Object.assign(Error('Permission denied'), { code: 'EPERM' });
  }
  // Trusted simulator control. Never route a guest import or UI input here.
  // Replay events run between callbacks, including while the VM is paused.
  setPermission(appId, key, granted) {
    if (!validPermissionChange(appId, key, granted)) return E.INVALID;
    if (!this.instance || this.stopped) return E.STATE;
    if (appId !== this.manifest.id) return E.MISSING;
    if (!this.permissions.declared.includes(key)) return E.PERMISSION;
    if (granted) {
      this.permissions.add(key);
      return 0;
    }
    if (!this.permissions.delete(key)) return 0;
    if (key === 'fs' || key === 'sd') {
      this.closeStorage(key);
      this.revokeFilePlayback(key);
    } else if (key === 'mic') this.capture = null;
    else if (key === 'camera') closeCameraStream(this);
    else if (key === 'pcm') {
      this.pcm?.sync();
      this.pcm?.close();
    } else if (key === 'net') {
      // Retire public handles before callbacks can report late transitions.
      // stop() detaches the transports permanently, preventing a later grant.
      this.netabi.slots.length = 0;
      this.netEvents?.clear();
      for (const transport of [this.ws, this.mqtt, this.http, this.network])
        for (const slot of transport.slots.values()) transport.close(slot);
    }
    return 0;
  }
  virtual(p, n, write = false) {
    this.permission('fs');
    const v = this.string(p, n);
    const match = /^\/(assets|data|cache|music|sd)(?:\/(.*))?$/.exec(v);
    const allowed = match?.[1] === 'sd' ? validSharedPath : validRelative;
    if (!match || (match[2] && !allowed(match[2])))
      throw Object.assign(Error('Invalid sandbox path'), { code: 'EPERM' });
    const [, area, rel = ''] = match;
    if (area === 'sd') this.permission('sd');
    if (area === 'assets') {
      if (write) throw Object.assign(Error('Read only assets'), { code: 'EPERM' });
      return { area, rel };
    }
    if (area === 'music' && write) throw Object.assign(Error('Read only music'), { code: 'EPERM' });
    const base = path.join(['music', 'sd'].includes(area) ? this.shared : this.root, area),
      target = path.resolve(base, rel);
    let parent = target;
    while (!this.storageFs.existsSync(parent)) parent = path.dirname(parent);
    const realBase = this.storageFs.realpathSync(base),
      realParent = this.storageFs.realpathSync(parent);
    if (realParent !== realBase && !realParent.startsWith(realBase + path.sep))
      throw Object.assign(Error('Sandbox symlink escape'), { code: 'EPERM' });
    return { area, rel, path: target };
  }
  readVirtual(p, n) {
    return this.readVirtualFile(this.virtual(p, n));
  }
  readVirtualFile(v) {
    if (v.area === 'assets') {
      const b = this.pkg.assets.get(v.rel);
      if (!b) throw Object.assign(Error('Missing asset'), { code: 'ENOENT' });
      return b;
    }
    return this.storageFs.readFileSync(v.path);
  }
  syncIn(s) {
    if (s.ptr) from565(s.canvas, this.bytes(s.ptr, s.w * s.h * 2));
  }
  syncOut(s) {
    if (s.ptr) to565(s.canvas).copy(this.buffer(), s.ptr);
  }
  // Screenshots and replay digests may request the last presented image after
  // the APP has already reused or freed its surface. Keep the encoded snapshot.
  get screen() {
    if (this.pendingPixels) {
      from565(this.screenCanvas, inflateSync(this.pendingPixels));
      this.pendingPixels = null;
    }
    return this.screenCanvas;
  }
  send565(pixels) {
    const data = deflateSync(pixels, { level: 1 });
    this.pendingPixels = data;
    this.fit = null;
    this.presentCount++;
    this.send({ type: 'frame', codec: 'rgb565-z', width: this.width, height: this.height, data });
    return 0;
  }
  sendPng() {
    this.presentCount++;
    this.send({ type: 'frame', data: this.screen.toBuffer('image/png') });
    return 0;
  }
  flushRect(s, src, x, y, w, h, pitch) {
    if (s.flags) {
      // Scale-to-fit and platform canvases compose in surface coordinates.
      this.syncIn(s);
      from565(s.canvas, src, x, y, w, h, pitch);
      this.syncOut(s);
      return this.present(s);
    }
    // A normal flush writes directly to the last displayed image. It must
    // neither expose other guest edits nor update the acquired canvas.
    this.fit = null;
    if (this.rgb565Frames && s.w === this.width && s.h === this.height) {
      if (w === this.width && h === this.height && pitch === w) return this.send565(src);
      const display = this.pendingPixels ? inflateSync(this.pendingPixels) : to565(this.screenCanvas);
      for (let i = 0; i < h; i++) {
        const offset = i * pitch * 2;
        src.copy(display, ((y + i) * this.width + x) * 2, offset, offset + w * 2);
      }
      return this.send565(display);
    }
    if (!this.presentCount) this.screen.getContext('2d').fillRect(0, 0, this.width, this.height);
    from565(this.screen, src, x, y, w, h, pitch);
    return this.sendPng();
  }
  present(s, x = 0, y = 0, w = s.w, h = s.h) {
    // A direct flush may have put video on the display without changing the
    // private canvas. Publish only the explicit graphics rect on 1:1 surfaces.
    if (!s.flags && (w !== s.w || h !== s.h)) {
      if (!s.ptr) return this.flushRect(s, to565(s.canvas, x, y, w, h), x, y, w, h, w);
      const span = ((h - 1) * s.w + w) * 2;
      return this.flushRect(s, this.bytes(s.ptr + 2 * (y * s.w + x), span), x, y, w, h, s.w);
    }
    if (this.rgb565Frames && s.ptr && !s.flags && s.w === this.width && s.h === this.height)
      return this.send565(this.bytes(s.ptr, s.w * s.h * 2));
    // The composite below replaces the whole screen, including letterbox bars.
    this.pendingPixels = null;
    this.syncIn(s);
    const c = this.screen.getContext('2d');
    c.fillStyle = '#000';
    c.fillRect(0, 0, this.width, this.height);
    if (s.flags & 2) {
      const fit = fitBox(s.w, s.h, this.width, this.height);
      c.drawImage(s.canvas, fit.mx, fit.my, fit.dw, fit.dh);
      this.fit = fit;
    } else {
      c.drawImage(s.canvas, 0, 0);
      this.fit = null;
    }
    return this.sendPng();
  }
  mapTouch(x, y) {
    x = Math.max(0, Math.min(this.width - 1, Math.floor(x)));
    y = Math.max(0, Math.min(this.height - 1, Math.floor(y)));
    if (!this.fit) return { x, y };
    let rx = x - this.fit.mx,
      ry = y - this.fit.my;
    if (rx < 0) rx = 0;
    if (ry < 0) ry = 0;
    if (rx >= this.fit.dw) rx = this.fit.dw - 1;
    if (ry >= this.fit.dh) ry = this.fit.dh - 1;
    return {
      x: Math.min(this.fit.bw - 1, Math.floor((rx * this.fit.bw) / this.fit.dw)),
      y: Math.min(this.fit.bh - 1, Math.floor((ry * this.fit.bh) / this.fit.dh))
    };
  }
  log(level, message) {
    const item = { level, message, ms: this.now() };
    this.logs.push(item);
    if (this.logs.length > 200) this.logs.shift();
    this.options.log?.(item);
    this.send({ type: 'log', ...item });
  }
  imports() {
    const a = {
      aster_system_get_abi_version: () => abiPacked,
      aster_system_get_info: (p, n) => {
        if (!this.struct(p, n, 128)) return -1;
        this.u32(p + 8, abiPacked);
        this.output(p + 12, this.options.deviceProfile?.platform || 'simulator', 16, true);
        this.output(p + 28, this.options.deviceProfile?.board || 'aster.simulator', 40, true);
        this.output(p + 68, this.options.deviceProfile?.soc || 'portable-wasm', 24, true);
        this.u32(p + 92, this.options.deviceProfile?.arch || 4);
        this.u32(p + 100, 1);
        let flags = 0n;
        for (const bit of this.features) flags |= 1n << BigInt(bit);
        this.bytes(p + 120, 8).writeBigUInt64LE(flags);
        return 0;
      },
      aster_player_get_info: () => E.UNSUPPORTED,
      aster_player_control: () => E.UNSUPPORTED,
      aster_player_bt_list: () => E.UNSUPPORTED,
      aster_gfx_accel_get_info: () => E.UNSUPPORTED,
      aster_gfx_accel_render: () => E.UNSUPPORTED,
      aster_gfx_accel_render_batch: () => E.UNSUPPORTED,
      aster_cli_exec: () => E.UNSUPPORTED,
      aster_system_has_feature: bit => (this.features.has(bit) ? 1 : 0),
      aster_app_set_framerate: fps => {
        this.fps = Math.min(fps >>> 0 || 30, 60);
        return 0;
      },
      aster_display_count: () => (this.features.has(0) ? 1 : 0),
      aster_display_get_info: (i, p, n) => {
        if (i) return -6;
        if (!this.struct(p, n, 56)) return -1;
        [this.width, this.height, 9600, 0x1002].forEach((v, j) => this.u32(p + 8 + j * 4, v));
        this.bytes(p + 24, 8).writeBigUInt64LE(1n << 2n);
        this.u32(p + 32, 60);
        this.u32(p + 36, this.width > this.height ? 1 : 0);
        this.u32(p + 44, this.width);
        this.u32(p + 48, this.height);
        return 0;
      },
      aster_input_get_info: (p, n) => {
        if (!this.struct(p, n, 20)) return -1;
        this.u32(p + 8, (this.features.has(1) ? 1 : 0) | (this.features.has(3) ? 2 : 0));
        this.u32(p + 12, this.features.has(1) ? this.maxTouchPoints : 0);
        return 0;
      },
      aster_input_touch: (p, n) => {
        const max = Math.min(n >>> 0, this.maxTouchPoints);
        if (!max) return 0;
        this.bytes(p, max * 12); // Same three-u32 snapshot layout as firmware.
        const points = [...this.touches.entries()].sort(([a], [b]) => a - b).slice(0, max);
        points.forEach(([, point], index) =>
          [point.x, point.y, 1].forEach((v, field) => this.u32(p + index * 12 + field * 4, v))
        );
        return points.length;
      },
      aster_input_keys_state: (p, n) => {
        const keys = [...this.keys].slice(0, n >>> 0);
        this.bytes(p, keys.length * 4);
        keys.forEach((v, i) => this.u32(p + i * 4, v));
        return keys.length;
      },
      aster_timer_create: (period, repeat, user, out) => {
        if (!out || period <= 0 || period > 86400000 || (repeat !== 0 && repeat !== 1))
          return E.INVALID;
        this.bytes(out, 4);
        const slot = this.timerSlots.indexOf(0);
        if (this.timerSequence >= 0xffffff || slot < 0) return E.SPACE;
        const timer = { slot, period, repeat, user, due: this.now() + period };
        const id = this.add('timer', timer, 0x06000000, ++this.timerSequence);
        this.timerSlots[slot] = id;
        this.u32(out, id);
        return 0;
      },
      aster_timer_destroy: h => {
        const timer = this.get(h, 'timer');
        this.timerSlots[timer.slot] = 0;
        this.handles.delete(h);
        return 0;
      },
      aster_surface_create: (p, n, out) => {
        if (n < 24 || this.u32(p) < 24 || this.u32(p + 4) !== 1) return -1;
        const flags = this.u32(p + 20),
          fmt = this.u32(p + 16);
        if (flags & 1 && flags & 2) return -1;
        let w = this.u32(p + 8),
          h = this.u32(p + 12);
        if (flags & 2) {
          if (!w || !h) return -1;
        } else {
          w = w || this.width;
          h = h || this.height;
        }
        if (fmt !== 0x1002 && fmt !== 0xffff) return -3;
        if (!w || !h || w > 4096 || h > 4096 || flags & ~3) return -1;
        this.bytes(out, 4);
        // The IDF port declines PANEL_CANVAS even for a full-size surface.
        const panel = this.memoryBudget.policy !== 'esp-idf' && w === this.width && h === this.height;
        const canvasFlags = panel ? flags & 1 : 0;
        const granted = canvasFlags | (flags & 2 ? 2 : 0);
        const used = this.surfaceBytes(), bytes = surfaceCost(this.memoryBudget, w, h, granted);
        if (used + bytes > this.memoryBudget.effectiveHeapBytes) {
          this.lastSurfaceFailure = { requestedBytes: bytes, usedBytes: used, panelFallback: !!(flags & 1) };
          return E.MEMORY;
        }
        this.u32(
          out,
          this.add(
            'surface',
            { w, h, flags: granted, ptr: 0, canvas: createCanvas(w, h) },
            0x02000000
          )
        );
        return 0;
      },
      aster_surface_destroy: h => {
        const s = this.get(h, 'surface');
        if (this.gfxFrame?.s === s) this.gfxFrame = null;
        if (s.ptr) this.free(s.ptr);
        this.handles.delete(h);
        return 0;
      },
      aster_surface_acquire: (h, p, n) => {
        const s = this.get(h, 'surface');
        if (!this.struct(p, n, 32)) return -1;
        if (!(s.flags & 1) && !s.ptr) {
          s.ptr = this.alloc(s.w * s.h * 2);
          if (!s.ptr) return -2;
          this.syncOut(s);
        }
        [s.ptr, s.w, s.h, s.w * 2, 0x1002, s.flags].forEach((v, i) => this.u32(p + 8 + i * 4, v));
        return 0;
      },
      aster_surface_present: h => {
        if (this.gfxFrame) {
          this.gfxFrame.error ||= -5;
          return this.gfxFrame.error;
        }
        return this.present(this.get(h, 'surface'));
      },
      aster_surface_flush: (h, p, x, y, w, hh, pitch) => {
        if (this.gfxFrame) {
          this.gfxFrame.error ||= -5;
          return this.gfxFrame.error;
        }
        const s = this.get(h, 'surface');
        if (!p || w <= 0 || hh <= 0 || x < 0 || y < 0 || x + w > s.w || y + hh > s.h || pitch < w)
          return E.INVALID;
        const span = ((hh - 1) * pitch + w) * 2;
        if (span > 0xffffffff) return E.INVALID;
        return this.flushRect(s, this.bytes(p, span), x, y, w, hh, pitch);
      },
      aster_gfx_exec: (h, ...args) => execGraphics(this, this.get(h, 'surface'), ...args),
      aster_gfx_fonts_pending: () => 0,
      aster_gfx_text_w: (px, p, n) => {
        if (this.firmwareFonts) return this.firmwareFonts.measure(px, this.string(p, n));
        const c = this.screenCanvas.getContext('2d');
        textFont(c, px);
        return Math.ceil(c.measureText(this.string(p, n)).width);
      },
      aster_gfx_bmp_load: (p, n, w, h, out, ow, oh) => {
        this.bytes(out, 4);
        this.bytes(ow, 4);
        this.bytes(oh, 4);
        const img = decodeImage(this.readVirtual(p, n), w, h),
          c = img.canvas.getContext('2d'),
          pixels = c.getImageData(0, 0, img.canvas.width, img.canvas.height);
        for (let i = 0; i < pixels.data.length; i += 4) {
          if (
            pixels.data[i] >> 3 === 0 &&
            pixels.data[i + 1] >> 2 === 0 &&
            pixels.data[i + 2] >> 3 === 0
          )
            pixels.data[i + 3] = 0;
          else pixels.data[i + 3] = 255;
        }
        c.putImageData(pixels, 0, 0);
        this.u32(out, this.add('bitmap', { canvas: img.canvas }));
        this.u32(ow, img.canvas.width);
        this.u32(oh, img.canvas.height);
        return 0;
      },
      aster_gfx_bmp_free: h => {
        this.get(h, 'bitmap');
        this.handles.delete(h);
        return 0;
      },
      aster_img_probe: (p, n, out, size) => {
        if (!this.struct(out, size, 88)) return -1;
        const bytes = this.readVirtual(p, n),
          im = decodeImage(bytes, 0, 0),
          fmt = bytes[0] === 0x89 ? 3 : bytes[0] === 0xff ? 2 : 1;
        [fmt, im.width, im.height, bytes.length, im.width, im.height].forEach((v, i) =>
          this.u32(out + 8 + i * 4, v)
        );
        return 0;
      },
      aster_img_render: (p, n, out, size) => {
        if (size < 40 || this.u32(out) < 40 || this.u32(out + 4) !== 1) return -1;
        const im = decodeImage(this.readVirtual(p, n), this.u32(out + 16), this.u32(out + 20)),
          b = to565(im.canvas);
        if (b.length > this.u32(out + 12)) return -11;
        this.bytes(this.u32(out + 8), b.length).set(b);
        this.u32(out + 24, im.canvas.width);
        this.u32(out + 28, im.canvas.height);
        return 0;
      },
      aster_imu_get_info: (p, n) => this.imuRead(p, n, true),
      aster_imu_read: (p, n) => this.imuRead(p, n, false),
      aster_accel_read: (p, n) => this.sensor(p, n, this.accel),
      aster_gyro_read: (p, n) => this.sensor(p, n, this.gyro),
      aster_cam_info: (w, h) => {
        if (!this.camera) return -16;
        this.bytes(w, 4);
        this.bytes(h, 4);
        this.u32(w, this.camera.width);
        this.u32(h, this.camera.height);
        return 0;
      },
      aster_cam_read: (p, n) => {
        if (!this.camera) return -16;
        if (this.cameraStream) return E.BUSY;
        const b = to565(this.camera);
        if (n < b.length) return -11;
        this.bytes(p, b.length).set(b);
        return 0;
      },
      aster_time_get: (p, n) => {
        if (!this.struct(p, n, 56)) return -1;
        const d = new Date(
          this.options.clock ? (this.options.epochMs ?? 1767225600000) + this.now() : Date.now()
        );
        this.bytes(p + 8, 8).writeBigUInt64LE(BigInt(d.getTime()));
        this.u32(p + 16, 1);
        (this.options.clock
          ? [
              d.getUTCFullYear(),
              d.getUTCMonth() + 1,
              d.getUTCDate(),
              d.getUTCHours(),
              d.getUTCMinutes(),
              d.getUTCSeconds(),
              d.getUTCDay()
            ]
          : [
              d.getFullYear(),
              d.getMonth() + 1,
              d.getDate(),
              d.getHours(),
              d.getMinutes(),
              d.getSeconds(),
              d.getDay()
            ]
        ).forEach((v, i) => this.u32(p + 20 + i * 4, v));
        return 0;
      }
    };
    Object.assign(
      a,
      this.storageHandlers(),
      cameraStreamHandlers(this),
      launchHandlers(this, E),
      this.audioHandlers(),
      this.wifiHandlers(),
      this.netabi.handlers()
    );
    a.aster_appmgr_count = () => {
      this.permission('appmgr');
      return (this.options.catalog || [this.pkg]).length;
    };
    a.aster_appmgr_list = (i, p, n) => {
      this.permission('appmgr');
      const app = (this.options.catalog || [this.pkg])[i];
      if (!app) return -6;
      if (!this.struct(p, n, 168, 2)) return -1;
      this.output(p + 8, app.manifest.id, 64, true);
      this.output(p + 72, app.manifest.name || app.manifest.id, 40, true);
      this.output(p + 112, app.manifest.version || '0.0.0', 24, true);
      this.u32(p + 136, app.manifest.id === this.manifest.id ? (this.paused ? 2 : 1) : 0);
      this.u32(p + 140, app.hasAot ? 1 : 0);
      this.output(p + 148, app.manifest.category || '', 16, true);
      return 0;
    };
    a.aster_appmgr_install = (p, n, r, rn) => {
      this.permission('appmgr');
      this.permission('fs');
      this.permission('kv');
      const program = this.virtual(p, n),
        resources = this.virtual(r, rn);
      if (this.switchTo || this.stopped) return E.BUSY;
      if (program.area !== 'data' || resources.area !== 'data' || this.pendingInstall) return -4;
      this.installReceipt(E.AGAIN);
      this.pendingInstall = { program: program.path, resources: resources.path };
      this.switchTo = this.manifest.id;
      this.exitCode = 0;
      return 0;
    };
    a.aster_appmgr_uninstall = (p, n) => {
      this.permission('appmgr');
      if (this.switchTo || this.stopped) return E.BUSY;
      const id = this.string(p, n);
      if (id === this.manifest.id) return -5;
      const list = this.options.catalog || [],
        i = list.findIndex(a => a.manifest.id === id);
      if (i < 0) return -6;
      list.splice(i, 1);
      return 0;
    };
    const wrap = (name, fn) => {
      const bit = operationFeature(name);
      return (...args) => {
        this.metrics.abiCalls[name] = (this.metrics.abiCalls[name] || 0) + 1;
        if (bit !== null && !this.features.has(bit)) return -16;
        try {
          return fn(...args);
        } catch (e) {
          if (e instanceof WebAssembly.RuntimeError) throw e;
          if (e.code === 'EINVAL' || e instanceof RangeError) return -1;
          this.log(2, `${name}: ${e.message}`);
          return errno(e);
        }
      };
    };
    const env = Object.create(null);
    for (const [name, fn] of Object.entries(this.libcImports())) env[name] = wrap(name, fn);
    for (const [name, fn] of Object.entries(a)) a[name] = wrap(name, fn);
    const services = createServices(this, a, E);
    this.apiNames = Object.keys(services);
    return Object.assign(env, services);
  }
  imuRead(p, n, info) {
    const size = info ? 16 : 48;
    // Unlike struct(), validate everything before touching the caller's output.
    if (
      !p ||
      !Number.isInteger(n) ||
      n < size ||
      !this.range(p, size) ||
      this.u32(p) < size ||
      this.u32(p + 4) !== 1
    )
      return -1;
    if (!this.features.has(9) || !this.features.has(10)) return -16;
    let sample;
    if (!info) {
      const now = this.now();
      if (!this.imuSample || now - this.imuSample.timestamp >= 10) {
        if (
          ![...this.accel, ...this.gyro].every(
            v => Number.isFinite(v) && Number.isFinite(Math.fround(v))
          )
        )
          return -7;
        this.imuSequence = (this.imuSequence + 1) >>> 0;
        this.imuSample = {
          timestamp: now,
          sequence: this.imuSequence,
          accel: [...this.accel],
          gyro: [...this.gyro]
        };
      }
      sample = this.imuSample;
    }
    this.bytes(p, size).fill(0);
    this.u32(p, size);
    this.u32(p + 4, 1);
    if (info) {
      this.u32(p + 8, 3);
      this.u32(p + 12, 10);
    } else {
      this.bytes(p + 8, 8).writeBigUInt64LE(BigInt(sample.timestamp));
      this.u32(p + 16, sample.sequence);
      this.u32(p + 20, 3);
      [...sample.accel, ...sample.gyro].forEach((v, i) =>
        this.bytes(p + 24 + i * 4, 4).writeFloatLE(v)
      );
    }
    return 0;
  }
  sensor(p, n, values) {
    if (n < 12) return -1;
    values.forEach((v, i) => this.bytes(p + i * 4, 4).writeFloatLE(v));
    return 0;
  }
  completeInstall() {
    if (!this.pendingInstall) return;
    const vfs = this.storageFs,
      request = this.pendingInstall;
    this.pendingInstall = null;
    let result = 0;
    try {
      const { decodePackage, validRelative } = require('./package');
      const installed = decodePackage(
        vfs.readFileSync(request.program),
        'download.ast',
        this.options
      );
      const storeUpdate = path.basename(request.program) === 'store-update.ast';
      if (storeUpdate || installed.manifest.id === 'aster.store') {
        const current = storeReleaseNumber(this.manifest.version);
        if (!storeUpdate || this.manifest.id !== 'aster.store' || installed.manifest.id !== 'aster.store' ||
            current < 0 || storeReleaseNumber(installed.manifest.version) <= current)
          throw Object.assign(Error('Invalid Store update'), { code: 'EPERM' });
      } else if (installed.manifest.id === this.manifest.id) {
        throw Object.assign(Error('Self update denied'), { code: 'EPERM' });
      }
      let count = 0,
        total = 0;
      const collect = (base, prefix = '', depth = 0) => {
        if (depth > 16) throw Object.assign(Error('Resource depth'), { code: 'EINVAL' });
        for (const ent of vfs.readdirSync(base, { withFileTypes: true })) {
          const name = prefix + ent.name;
          if (!validRelative(name)) throw Object.assign(Error('Resource path'), { code: 'EPERM' });
          const child = path.join(base, ent.name);
          if (ent.isDirectory()) collect(child, name + '/', depth + 1);
          else {
            const content = vfs.readFileSync(child);
            count++;
            total += content.length;
            if (count > 4096 || total > 1073741824 || installed.assets.has(name))
              throw Object.assign(Error('Resource limit/collision'), { code: 'EINVAL' });
            installed.assets.set(name, Buffer.from(content));
          }
        }
      };
      collect(request.resources);
      this.options.commitInstall?.(installed, request);
      const catalog = this.options.catalog;
      if (!catalog) throw Object.assign(Error('No catalog'), { code: 'EINVAL' });
      const old = catalog.findIndex(p => p.manifest.id === installed.manifest.id);
      if (old < 0) catalog.push(installed);
      else catalog[old] = installed;
    } catch (error) {
      result = errno(error);
      this.log(2, `Store install failed: ${error.message}`);
    }
    this.installReceipt(result);
  }
  start() {
    checkManifest(this.manifest);
    checkWasmLifecycle(this.pkg.wasm);
    const module = new WebAssembly.Module(this.pkg.wasm),
      imports = this.imports();
    for (const i of WebAssembly.Module.imports(module))
      if (i.module !== 'env' || i.kind !== 'function' || !Object.hasOwn(imports, i.name))
        throw Error(`Unsupported import ${i.module}.${i.name}`);
    this.instance = new WebAssembly.Instance(module, { env: imports });
    this.memory = this.instance.exports.memory;
    for (const name of ['aster_app_init', 'aster_app_event'])
      if (typeof this.instance.exports[name] !== 'function')
        throw Error(`Missing lifecycle export: ${name}`);
    if (!(this.memory instanceof WebAssembly.Memory) || !this.instance.exports.__heap_base)
      throw Error('APP must export memory and __heap_base (use SDK build)');
    const actualInitial = this.memory.buffer.byteLength;
    if (!this.memoryBudget.aotLayout && actualInitial > this.memoryBudget.initialBytes)
      this.memoryBudget = memoryBudget(this.pkg, this.options.deviceProfile, actualInitial);
    if (actualInitial > this.maxLinear || this.memoryBudget.initialBytes > this.maxLinear)
      throw Error('APP initial memory exceeds the package maximum');
    this.heap = Math.ceil(Number(this.instance.exports.__heap_base.value) / 16) * 16;
    const slot = this.instance.exports.__aster_event_slot;
    if (slot === undefined) {
      this.eventPtr = this.alloc(EVENT_BYTES);
      if (!this.eventPtr) throw Error('No event buffer memory');
    } else {
      try {
        new WebAssembly.Instance(eventSlotType, { m: { g: slot } });
      } catch {
        throw Error('Invalid __aster_event_slot type');
      }
      this.eventPtr = slot.value >>> 0;
      if (!this.eventPtr || this.eventPtr % 8 || !this.range(this.eventPtr, EVENT_BYTES))
        throw Error('Invalid __aster_event_slot address');
    }
    const rc = this.call('aster_app_init');
    if (rc !== 0) {
      this.outgoing = this.switchTo = this.pendingInstall = null;
      this.stop();
      throw Error(`aster_app_init failed: ${rc}`);
    }
    if (this.exitCode === null) this.call('aster_app_start');
    return this;
  }
  trackMemory() {
    this.metrics.guestPeakBytes = Math.max(
      this.metrics.guestPeakBytes,
      this.memory?.buffer.byteLength || 0
    );
    this.metrics.hostAllocationPeakBytes = Math.max(
      this.metrics.hostAllocationPeakBytes,
      [...this.allocations.values()].reduce((a, b) => a + b, 0)
    );
  }
  diagnostics() {
    this.trackMemory();
    const sorted = [...this.metrics.frameMs].sort((a, b) => a - b),
      kinds = {};
    for (const h of this.handles.values()) kinds[h.kind] = (kinds[h.kind] || 0) + 1;
    return {
      appId: this.manifest.id,
      appVersion: this.manifest.version,
      abiTarget: this.manifest.abi?.target,
      phase: this.phase,
      trap: this.lastTrap || null,
      frame: this.frame,
      paused: this.paused,
      virtualMs: this.now(),
      permissions: {
        declared: this.permissions.declared,
        effective: this.permissions.declared.filter(key => this.permissions.has(key))
      },
      presents: this.presentCount,
      guestBytes: this.memory?.buffer.byteLength || 0,
      guestPeakBytes: this.metrics.guestPeakBytes,
      memoryBudget: { ...this.memoryBudget, surfaceBytes: this.surfaceBytes(),
                      lastSurfaceFailure: this.lastSurfaceFailure },
      hostAllocatedBytes: [...this.allocations.values()].reduce((a, b) => a + b, 0),
      hostAllocationPeakBytes: this.metrics.hostAllocationPeakBytes,
      handles: kinds,
      handlePeak: this.metrics.handlePeak,
      abiCalls: { ...this.metrics.abiCalls },
      frameTiming: {
        samples: this.metrics.frameSamples,
        meanMs: this.metrics.frameSamples
          ? this.metrics.frameTotalMs / this.metrics.frameSamples
          : 0,
        maxMs: this.metrics.frameMaxMs,
        p95RecentMs: sorted.length ? sorted[Math.ceil(sorted.length * 0.95) - 1] : 0,
        recentSamples: sorted.length
      }
    };
  }
  stateDigest() {
    const storage =
      this.storageFs instanceof MemoryFS
        ? [...this.storageFs.nodes]
            .filter(([, n]) => !n.dir)
            .map(([p, n]) => [
              path.relative(path.dirname(this.shared), p),
              crypto.createHash('sha256').update(n.data).digest('hex')
            ])
            .sort((a, b) => (a[0] < b[0] ? -1 : 1))
        : null;
    return {
      memorySha256: this.memory
        ? crypto.createHash('sha256').update(this.buffer()).digest('hex')
        : null,
      pixelSha256: crypto
        .createHash('sha256')
        .update(this.screen.toBuffer('image/png'))
        .digest('hex'),
      storage,
      frame: this.frame,
      presents: this.presentCount,
      exitCode: this.exitCode,
      paused: this.paused,
      virtualMs: this.now()
    };
  }
  call(name, ...args) {
    this.phase = name;
    this.send({
      type: 'phase',
      diagnostics: {
        appId: this.manifest.id,
        phase: name,
        frame: this.frame,
        guestBytes: this.memory?.buffer.byteLength || 0
      }
    });
    try {
      return this.instance?.exports[name]?.(...args);
    } catch (e) {
      this.lastTrap = { phase: name, message: e.message };
      throw e;
    } finally {
      this.trackMemory();
    }
  }
  /* N5.5: coalesced network state notifications (one per handle, newest
   * wins, at most 8 distinct handles; delivered one per frame before FRAME). */
  netEvent(handle, kind, state) {
    if (!this.netEvents) this.netEvents = new Map();
    if (this.netEvents.size >= 8 && !this.netEvents.has(handle)) {
      const oldest = this.netEvents.keys().next().value;
      this.netEvents.delete(oldest);
    }
    const prev = this.netEvents.get(handle);
    if (prev && prev.kind === kind && prev.state === state) return; /* no transition */
    this.netEvents.set(handle, { kind, state });
  }
  pumpNetEvent() {
    if (!this.netEvents || !this.netEvents.size || this.exitCode !== null) return false;
    const [handle, v] = this.netEvents.entries().next().value;
    this.netEvents.delete(handle);
    /* SYS(5) code=3 ASTER_SYS_NET_STATE, value=handle, data[2]=kind, data[3]=state */
    this.event(5, [3, handle, v.kind, v.state]);
    return true;
  }
  event(type, payload = []) {
    if (this.exitCode !== null || this.paused) return;
    const p = this.eventPtr;
    this.bytes(p, EVENT_BYTES).fill(0);
    this.u32(p, EVENT_BYTES);
    this.u32(p + 4, 1);
    this.u32(p + 8, type);
    this.bytes(p + 16, 8).writeBigUInt64LE(BigInt(this.now()));
    payload.forEach((v, i) => this.u32(p + 24 + i * 4, v));
    this.call('aster_app_event', p);
  }
  tick() {
    if (this.paused || this.exitCode !== null) return;
    this.pcm?.sync();
    // Visit slots in firmware order, with one time sample. An earlier callback
    // can destroy a later timer before its slot is reached.
    const now = this.now();
    for (const id of this.timerSlots) {
      if (!id) continue;
      const t = this.handles.get(id);
      if (now < t.due) continue;
      // Coalesce missed periods without drifting. A fired one-shot still
      // owns its handle until the application explicitly destroys it.
      if (t.repeat) t.due += (Math.floor((now - t.due) / t.period) + 1) * t.period;
      else t.due = Infinity;
      this.event(3, [id, t.user]);
      if (this.exitCode !== null) return;
    }
    if (this.pumpNetEvent() && this.exitCode !== null) return;
    const started = performance.now();
    try {
      this.event(1, [this.frame++]);
    } finally {
      const ms = performance.now() - started;
      this.metrics.frameSamples++;
      this.metrics.frameTotalMs += ms;
      this.metrics.frameMaxMs = Math.max(this.metrics.frameMaxMs, ms);
      this.metrics.frameMs.push(ms);
      if (this.metrics.frameMs.length > 512) this.metrics.frameMs.shift();
    }
  }
  input(msg) {
    if (msg.type === 'audio-feedback') {
      this.audioFeedback(msg);
      return;
    }
    if (msg.type === 'touch') {
      const slot = msg.slot === undefined ? 0 : msg.slot;
      if (
        this.paused ||
        this.stopped ||
        this.exitCode !== null ||
        !this.features.has(1) ||
        !Number.isInteger(slot) ||
        slot < 0 ||
        slot >= this.maxTouchPoints ||
        ![1, 2, 3].includes(msg.action) ||
        !Number.isFinite(msg.x) ||
        !Number.isFinite(msg.y)
      )
        return;
      if (msg.action !== 1 && !this.touches.has(slot)) return;
      const action = msg.action === 1 && this.touches.has(slot) ? 2 : msg.action;
      const m = this.mapTouch(
        Math.max(0, Math.min(this.width - 1, Math.floor(msg.x))),
        Math.max(0, Math.min(this.height - 1, Math.floor(msg.y)))
      );
      if (action === 3) this.touches.delete(slot);
      else this.touches.set(slot, m);
      this.event(2, [m.x, m.y, action, slot]);
    }
    if (msg.type === 'key' && Number.isInteger(msg.code) && msg.code > 0 && msg.code < 768) {
      if (msg.pressed) this.keys.add(msg.code);
      else this.keys.delete(msg.code);
      this.event(4, [msg.code, msg.pressed ? 1 : 0]);
    }
    if (msg.type === 'sensor') {
      for (const name of ['accel', 'gyro'])
        if (Array.isArray(msg[name]) && msg[name].length === 3 && msg[name].every(Number.isFinite))
          this[name] = msg[name];
    }
    if (msg.type === 'pause') {
      this.setPaused(!this.paused);
    }
  }
  setPaused(pause) {
    if (this.exitCode !== null || pause === this.paused) return;
    if (pause) {
      this.gfxFrame = null;
      this.call('aster_app_pause');
      this.pcm?.sync();
      this.paused = true;
    } else {
      // Only dispatch pauses. Overdue timers coalesce on the first resumed tick.
      this.pcm?.sync();
      this.paused = false;
      this.call('aster_app_resume');
    }
    this.keys.clear();
    this.touches.clear();
    this.suspendEffects(this.paused || this.audio.state === 2);
  }
  stop() {
    if (this.stopped) return;
    this.stopped = true;
    this.gfxFrame = null;
    this.touches.clear();
    this.keys.clear();
    try {
      this.call('aster_app_stop');
    } finally {
      try {
        this.call('aster_app_destroy');
      } finally {
        this.pcm?.close();
        closeCameraStream(this);
        this.capture = null;
        this.ws.stop();
        this.mqtt.stop();
        this.http.stop();
        this.network.stop();
        this.closeStorage('fs');
        this.timerSlots.fill(0);
        this.handles.clear();
        this.send({ type: 'audio', op: 'stop' });
      }
    }
    this.stopComplete = true;
  }
}
Object.assign(Host.prototype, require('./storage'), require('./libc'), require('./peripherals'));
module.exports = { Host, E, errno };
