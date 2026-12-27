'use strict';
const profiles = require('./profiles.json');
const boardSoc = new Map(Object.values(profiles).map(p => [p.board, p.soc]));
const PAGE = 65536, MIB = 1024 * 1024;

// Optional WAMR v6 layout hints from the RISC-V package. The simulator runs
// portable WASM only. An absent or unknown AOT layout supplies no estimate.
function readAotMemory(aot) {
  if (aot.length < 8 || aot.readUInt32LE(0) !== 0x746f6100 || aot.readUInt32LE(4) !== 6)
    return null;
  let threaded = false, interruptible = false;
  for (let p = 8; p + 8 <= aot.length;) {
    const section = aot.readUInt32LE(p), size = aot.readUInt32LE(p + 4);
    p += 8;
    if (size > aot.length - p) return null;
    if (section === 0) {
      if (size < 24) return null;
      threaded = !!(aot.readUInt32LE(p + 16) & 4);
      interruptible = !!(aot[p + 23] & 0x80);
    } else if (section === 1) {
      if (!threaded || size < 24 || aot.readUInt32LE(p) || aot.readUInt32LE(p + 4) !== 1)
        return null;
      const flags = aot.readUInt32LE(p + 8), unit = aot.readUInt32LE(p + 12);
      if (flags !== 3 && !(flags === 1 && interruptible)) return null;
      const initial = unit * aot.readUInt32LE(p + 16);
      const maximum = unit * aot.readUInt32LE(p + 20);
      if (!maximum || initial > maximum || maximum > 0xffffffff) return null;
      return { initial, maximum, shared: flags === 3 };
    }
    p = Math.ceil((p + size) / 4) * 4;
  }
  return null;
}

function field(memory, key) {
  const n = Number(memory?.[key] ?? 0);
  if (!Number.isInteger(n) || n < 0 || n > 0xffffffff) throw Error('Invalid APP memory.' + key);
  return n;
}

// Mirror the firmware's heap policy without inventing a largest contiguous
// PSRAM block. This is an upper bound, not a reservation of host-side bytes.
function memoryBudget(pkg, profile, wasmInitial = 0) {
  const soc = profile?.board ? boardSoc.get(profile.board) : profile?.soc;
  const idf = soc === 'esp32p4' || soc === 'esp32s31';
  const policy = idf ? 'esp-idf' : soc === 'esp32s3' ? 'zephyr' : 'simulator';
  const memory = pkg.manifest.memory;
  const maximum = field(memory, 'max'), requested = field(memory, 'heap');
  const aot = idf && pkg.aotMemory;
  const initial = Math.max(field(memory, 'initial'), aot ? aot.initial : wasmInitial);
  const alignment = aot && aot.initial !== aot.maximum ? PAGE : 0;
  const target = idf ? Math.min(2 * MIB, Math.max(MIB, requested)) : requested || PAGE * 4;
  const available = maximum && policy !== 'simulator'
    ? Math.max(0, Math.floor(maximum / PAGE) * PAGE - initial - alignment) : target;
  return {
    policy,
    initialBytes: initial,
    maxBytes: maximum || null,
    requestedHeapBytes: requested || null,
    effectiveHeapBytes: Math.min(target, available),
    alignmentBytes: alignment,
    aotLayout: aot ? (aot.shared ? 'shared' : alignment ? 'growable' : 'fixed') : null
  };
}

function surfaceCost(plan, w, h, flags) {
  if (flags & 1) return 0;
  const bytes = w * h * 2;
  // IDF reserves cache-line padding before handing out aligned RGB565 pixels.
  return plan.policy === 'esp-idf' ? Math.ceil(bytes / 64) * 64 + 63 : bytes;
}

module.exports = { readAotMemory, memoryBudget, surfaceCost };
