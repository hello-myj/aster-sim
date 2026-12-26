'use strict';
const { domains, operations } = require('./sdk-compat.json');
const { pcmCall, PCM_LIMIT } = require('./pcm');
const { FEATURES } = require('./replay');
const CORE = 1, PCM = 2, AUDIO = 5, MAJOR = 1, LOG_LIMIT = 256;
// CORE and PCM use buffer routes. The remaining operations use SDK register wrappers.
const services = new Map();
for (const [name, ids] of Object.entries(domains))
  for (const sid of ids) {
    if (services.has(sid)) throw Error(`Duplicate service ID: ${sid}`);
    services.set(sid, { domain: name, mask: sid === CORE ? 0x1e : sid === PCM ? 0x3e : 0 });
  }
const bindings = new Map();
for (const [name, { route, argc }] of Object.entries(operations)) {
  const sid = route >>> 16, op = route & 255;
  const service = services.get(sid);
  if (!service || sid < 3 || ((route >>> 8) & 255) !== MAJOR ||
      !op || op > 31 || bindings.has(route) ||
      ![0, 1, 2, 3, 4, 7, 9].includes(argc))
    throw Error(`Invalid service route for ${name}`);
  bindings.set(route, { name, argc });
  service.mask |= 1 << op;
}

// A JS function alone links to *any* Wasm import type. Re-export the handler
// through (import "m" "f" (func (param i32 i32 i32 i32 i32 i32) (result i32)))
// (export "f" (func 0)) so the engine checks the exact ABI at link time.
const signature = new WebAssembly.Module(Uint8Array.of(
  0, 97, 115, 109, 1, 0, 0, 0,
  1, 11, 1, 0x60, 6, 0x7f, 0x7f, 0x7f, 0x7f, 0x7f, 0x7f, 1, 0x7f,
  2, 7, 1, 1, 109, 1, 102, 0, 0,
  7, 5, 1, 1, 102, 0, 0
));

function createServices(host, handlers, E) {
  for (const name of Object.keys(operations))
    if (typeof handlers[name] !== 'function') throw Error(`Missing service handler: ${name}`);

  function valid(p, n) {
    return p !== 0 && host.memory && host.range(p, n);
  }
  function mask(sid) {
    if (sid === 17 && (!host.camera || !host.features.has(FEATURES.camera))) return 0;
    if (sid === PCM &&
        (host.options.deviceProfile?.board !== 'osptek-p4-st7102' || !host.features.has(6)))
      return 0;
    return services.get(sid)?.mask || 0;
  }
  function core(op, a, input, len, out, cap) {
    if (op === 3 ? (a >>> 0) > 4 : a !== 0) return E.INVALID;
    switch (op) {
      case 1: {
        if (len !== 12 || cap !== 16) return E.INVALID;
        const sid = host.u32(input), ops = mask(sid);
        if (!ops) return E.UNSUPPORTED;
        if (host.u32(input + 4) !== MAJOR || host.u32(input + 8)) return E.ABI;
        host.u32(out, MAJOR);
        host.u32(out + 4, 0);
        host.u32(out + 8, ops);
        host.u32(out + 12, sid === CORE ? LOG_LIMIT : sid === PCM ? PCM_LIMIT : 0);
        break;
      }
      case 2:
        if (len || cap) return E.INVALID;
        return host.now() | 0;
      case 3:
        if (cap || len < 1 || len > LOG_LIMIT) return E.INVALID;
        host.log(a, host.string(input, len));
        break;
      case 4:
        if (cap || len !== 4) return E.INVALID;
        host.exitCode = host.u32(input) | 0;
        break;
    }
    return 0;
  }
  function invoke(domain, route, a, b, c, d, e) {
    const sid = route >>> 16;
    const calls = host.metrics.abiCalls;
    calls[domain] = (calls[domain] || 0) + 1;
    const service = services.get(sid);
    if (service?.domain !== domain) return E.UNSUPPORTED;
    if (((route >>> 8) & 255) !== MAJOR) return E.ABI;
    if (sid === CORE || sid === PCM) {
      const op = route & 255;
      if (op >= 32 || !(mask(sid) & (1 << op))) return E.UNSUPPORTED;
      b >>>= 0;
      d >>>= 0;
      if ((c ? !valid(b, c) : b) || (e ? !valid(d, e) : d) ||
          (c && e && b < d + e && d < b + c)) return E.INVALID;
      if (sid === PCM) return pcmCall(host, E, op, a, b, c, d, e);
      return core(op, a, b, c, d, e);
    }
    const binding = bindings.get(route >>> 0);
    if (!binding) return E.UNSUPPORTED;
    const { name, argc } = binding;
    if (sid === 17 && !mask(sid) && name !== 'aster_cam_stream_close') return E.UNSUPPORTED;
    if ((name === 'aster_audio_record' || name === 'aster_audio_capture_open' ||
      name === 'aster_audio_capture_read') && !host.permissions.has('mic')) return E.PERMISSION;
    if (name === 'aster_cam_read' && !host.permissions.has('camera')) return E.PERMISSION;
    if (argc > 4) {
      if (a || d || e || c !== argc * 4 || !valid(b, c)) return E.INVALID;
      const words = host.bytes(b, c);
      // Copy arguments before the operation can grow or overwrite guest memory.
      return handlers[name](...Array.from({ length: argc }, (_, i) => words.readInt32LE(i * 4)));
    }
    if (e || (argc < 4 && d) || (argc < 3 && c) ||
        (argc < 2 && b) || (argc < 1 && a)) return E.INVALID;
    // Render elapsed samples before changing an effect's parameters or lifetime.
    if (sid === AUDIO) host.pcm?.sync();
    return handlers[name](a, b, c, d);
  }
  const imports = {};
  for (const name of Object.keys(domains)) {
    const f = invoke.bind(null, name);
    imports[name] = new WebAssembly.Instance(signature, { m: { f } }).exports.f;
  }
  return imports;
}

module.exports = { createServices };
