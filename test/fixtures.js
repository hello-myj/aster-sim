'use strict';
// Synthetic byte buffers for loader/lifecycle tests; no APP files are shipped.
function wasmFixture(eventBody = [0, 0x0b], importName, arity = 6, eventSlot) {
  const bytes = [0, 97, 115, 109, 1, 0, 0, 0],
    section = (id, data) => bytes.push(id, data.length, ...data);
  const base = importName ? 1 : 0;
  const types = [2 + base, 0x60, 0, 1, 0x7f, 0x60, 1, 0x7f, 0];
  if (importName) types.push(0x60, arity, ...Array(arity).fill(0x7f), 1, 0x7f);
  section(1, types);
  if (importName)
    section(2, [1, 3, ...Buffer.from('env'), importName.length, ...Buffer.from(importName), 0, 2]);
  section(3, [2, 0, 1]);
  section(5, [1, 1, 1, 32]);
  section(6, [eventSlot ? 2 : 1, 0x7f, 0, 0x41, 0x80, 0x08, 0x0b, ...(eventSlot || [])]);
  const exports = [eventSlot ? 5 : 4];
  for (const [name, kind, index] of [
    ['memory', 2, 0],
    ['__heap_base', 3, 0],
    ...(eventSlot ? [['__aster_event_slot', 3, 1]] : []),
    ['aster_app_init', 0, base],
    ['aster_app_event', 0, base + 1]
  ])
    exports.push(name.length, ...Buffer.from(name), kind, index);
  section(7, exports);
  section(10, [2, 4, 0, 0x41, 0, 0x0b, eventBody.length, ...eventBody]);
  return Buffer.from(bytes);
}
function packageFixture(wasm = wasmFixture()) {
  const manifest = Buffer.from(
    JSON.stringify({ id: 'test.fixture', abi: { min: '5.0', target: '5.0.0' }, permissions: [] })
  );
  const offset = (64 + manifest.length + 3) & ~3,
    b = Buffer.alloc(offset + wasm.length);
  b.write('ASTP');
  b.writeUInt16LE(1, 4);
  b.writeUInt16LE(64, 6);
  b.writeUInt32LE(64, 12);
  b.writeUInt32LE(manifest.length, 16);
  b.writeUInt32LE(offset, 20);
  b.writeUInt32LE(wasm.length, 24);
  manifest.copy(b, 64);
  wasm.copy(b, offset);
  return b;
}

// Exercise the public domain imports in every service test. The typed Wasm
// import zero-fills missing i32 arguments, as the SDK register wrappers do.
function serviceApi(host) {
  const { domains, operations } = require('../src/sdk-compat.json');
  const env = host.imports(), api = {};
  for (const [name, { route, argc }] of Object.entries(operations)) {
    const domain = Object.keys(domains).find(key => domains[key].includes(route >>> 16));
    const call = env[domain];
    api[name] = (...args) => {
      if (args.length !== argc) throw Error(`Expected ${argc} arguments to ${name}`);
      if (argc <= 4) return call(route, ...args);
      const offset = host.alloc(argc * 4);
      if (!offset) throw Error('Could not allocate guest argument block');
      try {
        args.forEach((arg, i) => host.u32(offset + i * 4, arg));
        return call(route, 0, offset, argc * 4, 0, 0);
      } finally {
        host.free(offset);
      }
    };
  }
  return api;
}
module.exports = { wasmFixture, packageFixture, serviceApi };
