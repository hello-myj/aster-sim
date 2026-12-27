'use strict';
const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const { readAotMemory } = require('./app-memory');

function validRelative(p) {
  return (
    typeof p === 'string' &&
    p.length > 0 &&
    !p.includes('\\') &&
    !p.includes(':') &&
    !p.includes('\0') &&
    !p.startsWith('/') &&
    p
      .split('/')
      .every(
        x =>
          x &&
          x !== '.' &&
          x !== '..' &&
          !/[. ]$/.test(x) &&
          !/[<>"|?*\x00-\x1f]/.test(x) &&
          !/^(con|prn|aux|nul|com[1-9]|lpt[1-9])(?:\.|$)/i.test(x)
      )
  );
}
function validSharedPath(rel) {
  return validRelative(rel) && !rel.includes('..') && !/^aster(?:\/|$)/i.test(rel);
}

function parseAbi(value) {
  if (typeof value !== 'string' || !/^[0-9]{1,3}(?:\.[0-9]{1,3}){1,2}$/.test(value))
    throw Error('Invalid ABI');
  const [major, minor, patch = 0] = value.split('.').map(Number);
  if (Math.max(major, minor, patch) > 255) throw Error('Invalid ABI');
  return (major << 16) | (minor << 8) | patch;
}
const { abi: supported, permissions } = require('./sdk-compat.json');
const device = parseAbi(supported);
function validAppId(id) {
  return typeof id === 'string' && /^[a-zA-Z0-9][a-zA-Z0-9_.-]{0,62}$/.test(id) &&
    !id.includes('..') && !id.endsWith('.');
}
function checkManifest(m) {
  if (!validAppId(m?.id)) throw Error('Invalid APP ID');
  const minimum = parseAbi(m.abi?.min), target = parseAbi(m.abi?.target);
  if ((minimum >> 16) !== (device >> 16) || (target >> 16) !== (device >> 16) ||
      minimum > target || minimum > device)
    throw Error('Requires unsupported ABI; host is ' + supported);
  if (m.permissions !== undefined && (!Array.isArray(m.permissions) ||
      m.permissions.some(key => typeof key !== 'string' || !Object.hasOwn(permissions, key)) ||
      new Set(m.permissions).size !== m.permissions.length))
    throw Error('Invalid permissions');
  if (m.file_types !== undefined && (!Array.isArray(m.file_types) || m.file_types.length > 8 ||
      new Set(m.file_types).size !== m.file_types.length ||
      m.file_types.some(t => typeof t !== 'string' || !/^[a-z0-9]{1,12}$/.test(t)) ||
      (m.file_types.length && (!m.permissions?.includes('fs') || !m.permissions.includes('sd')))))
    throw Error('Invalid file_types');
  if (m.input_method !== undefined && (typeof m.input_method !== 'boolean' ||
      (m.input_method && !m.permissions?.includes('ime'))))
    throw Error('Invalid input_method');
  // These limits match the fixed-width fields in the firmware package manifest.
  const idLists = [
    ['supported_boards', 39],
    ['requires', 23]
  ];
  for (const [field, maxLength] of idLists) {
    const values = m[field];
    if (values === undefined) continue;
    if (
      !Array.isArray(values) ||
      values.length > 8 ||
      values.some(id => typeof id !== 'string' || id.length > maxLength || !/^[A-Za-z0-9_.-]+$/.test(id))
    )
      throw Error(`Invalid ${field}`);
  }
  if (m.orientation && !['portrait', 'landscape'].includes(m.orientation))
    throw Error('Invalid orientation');
  return m;
}

// Inspect only section boundaries and function export names. The desktop
// catalog can check many packages without compiling every installed APP.
function checkWasmLifecycle(wasm) {
  const bytes = Buffer.isBuffer(wasm) ? wasm : Buffer.from(wasm);
  if (bytes.length < 8 || bytes.readUInt32LE() !== 0x6d736100 || bytes.readUInt32LE(4) !== 1)
    throw Error('No portable WASM payload');
  let pos = 8;
  function uleb(end) {
    let value = 0;
    for (let shift = 0; shift <= 28; shift += 7) {
      if (pos >= end) throw Error('Truncated WASM section');
      const byte = bytes[pos++];
      if (shift === 28 && byte > 15) throw Error('Invalid WASM length');
      value += (byte & 127) * 2 ** shift;
      if (!(byte & 128)) return value;
    }
  }
  while (pos < bytes.length) {
    const id = bytes[pos++], size = uleb(bytes.length), end = pos + size;
    if (end > bytes.length) throw Error('Truncated WASM section');
    if (id === 8) throw Error('Unsupported WASM start section');
    if (id === 7) {
      const count = uleb(end);
      for (let i = 0; i < count; i++) {
        const length = uleb(end);
        if (pos + length >= end) throw Error('Truncated WASM export');
        const name = bytes.toString('utf8', pos, pos + length);
        pos += length;
        const kind = bytes[pos++];
        uleb(end); // export index
        if (kind === 0 && (name === '__post_instantiate' || name === '__wasm_call_ctors'))
          throw Error('Unsupported implicit WASM initializer: ' + name);
      }
      if (pos !== end) throw Error('Invalid WASM export section');
    }
    pos = end;
  }
}
function loadPackage(file, options = {}) {
  file = path.resolve(file);
  if (fs.statSync(file).isDirectory()) {
    if (fs.existsSync(path.join(file, 'app.toml')))
      throw Error(
        'Build project with aster build --no-aot first; pass its .ast or build directory'
      );
    file = path.join(file, 'app.wasm');
  }
  const b = fs.readFileSync(file);
  return decodePackage(b, file, options);
}
function decodePackage(b, file = 'download.ast', options = {}) {
  let manifest,
    wasm,
    assets = new Map(),
    aotMemory = null,
    hasAot = false;
  if (b.subarray(0, 4).equals(Buffer.from([0, 97, 115, 109]))) {
    const mf = options.manifest || path.join(path.dirname(file), 'manifest.json');
    manifest = fs.existsSync(mf)
      ? JSON.parse(fs.readFileSync(mf, 'utf8'))
      : {
          id: 'local.wasm',
          name: path.basename(file),
          abi: { min: supported, target: supported },
          permissions: []
        };
    wasm = b;
  } else {
    if (b.length < 64 || b.toString('ascii', 0, 4) !== 'ASTP' || b.readUInt16LE(4) !== 1)
      throw Error('Expected .ast (ASTP v1) or .wasm; AOT-only modules cannot run on Windows');
    const hs = b.readUInt16LE(6),
      flags = b.readUInt32LE(8);
    if (![64, 72].includes(hs) || b.length < hs || flags & ~5 || b.readBigUInt64LE(56))
      throw Error('Invalid package header');
    const limit = b.length - (flags & 1 ? 64 : 0),
      sections = [];
    const section = (at, required = false) => {
      const off = b.readUInt32LE(at),
        len = b.readUInt32LE(at + 4);
      if (!len && !required) return Buffer.alloc(0);
      if (!len || off < hs || off + len > limit || off % 4)
        throw Error('Package section outside bounds');
      if (sections.some(([o, l]) => off < o + l && o < off + len))
        throw Error('Overlapping package sections');
      sections.push([off, len]);
      return b.subarray(off, off + len);
    };
    manifest = JSON.parse(section(12, true).toString('utf8'));
    wasm = section(20, true);
    const aot = section(28);
    hasAot = aot.length > 0;
    if (hasAot && b.readUInt32LE(36) === 2) aotMemory = readAotMemory(aot);
    section(40);
    if (flags & 1) {
      if (!options.pubkey)
        throw Error('Signed package requires --pubkey PEM (or run the verified raw .wasm)');
      if (
        !crypto.verify(
          null,
          b.subarray(0, limit),
          fs.readFileSync(options.pubkey),
          b.subarray(limit)
        )
      )
        throw Error('Invalid package signature');
    }
    if (hs === 72) {
      const a = section(64);
      if (!!a.length !== !!(flags & 4)) throw Error('Assets flag mismatch');
      if (a.length) {
        if (a.length < 16 || a.toString('ascii', 0, 4) !== 'ASTR' || a.readUInt16LE(4) !== 1)
          throw Error('Invalid assets');
        const n = a.readUInt16LE(6),
          end = 16 + n * 12;
        if (n > 64 || end > a.length) throw Error('Invalid asset table');
        for (let i = 0; i < n; i++) {
          const p = a.readUInt32LE(16 + i * 12),
            d = a.readUInt32LE(20 + i * 12),
            l = a.readUInt32LE(24 + i * 12),
            z = a.indexOf(0, p);
          if (p < end || z < p || z - p >= 96 || d < end || d + l > a.length)
            throw Error('Invalid asset bounds');
          const name = a.toString('utf8', p, z);
          if (!validRelative(name) || assets.has(name)) throw Error('Invalid/duplicate asset path');
          assets.set(name, Buffer.from(a.subarray(d, d + l)));
        }
      }
    }
    if (
      manifest.wasm_sha256 &&
      crypto.createHash('sha256').update(wasm).digest('hex') !== manifest.wasm_sha256
    )
      throw Error('WASM hash mismatch');
  }
  checkManifest(manifest);
  checkWasmLifecycle(wasm);
  return { file, manifest, wasm, assets, hasAot, aotMemory };
}
module.exports = {
  loadPackage, decodePackage, checkManifest, checkWasmLifecycle, validAppId, validRelative, validSharedPath
};
