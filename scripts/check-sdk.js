#!/usr/bin/env node
'use strict';
// Check the real SDK contract, rather than merely comparing ABI version strings.
const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const assert = require('node:assert/strict');
const snapshot = require('../src/sdk-compat.json');
const { Host } = require('../src/host');
const { FEATURES } = require('../src/replay');
function checkSdk(root) {
  const read = file => JSON.parse(fs.readFileSync(path.join(root, file), 'utf8'));
  const lock = read('contract/lock.json'),
    api = read('contract/api.json');
  assert.equal(
    lock.abi,
    snapshot.abi,
    'SDK ABI changed; review runtime implementations before updating the snapshot'
  );
  assert.equal(api.abi, snapshot.abi, 'API ABI does not match supported contract');
  const hashes = Object.fromEntries(
    Object.entries(lock.sha256).filter(
      ([name]) => name.startsWith('contract/') || name.startsWith('include/')
    )
  );
  assert.deepEqual(
    hashes,
    snapshot.contractHashes,
    'SDK public contract changed; review signatures, structures and constants, even if ABI is unchanged'
  );
  for (const [name, expected] of Object.entries(lock.sha256)) {
    const bytes = fs.readFileSync(path.join(root, name));
    const text = bytes.toString('utf8');
    const candidates = [
      bytes,
      Buffer.from(text.replace(/\r?\n/g, '\r\n')),
      Buffer.from(text.replace(/\r\n/g, '\n'))
    ];
    assert.ok(
      candidates.some(data => crypto.createHash('sha256').update(data).digest('hex') === expected),
      `SDK contract lock mismatch: ${name}`
    );
  }
  const fontHeader = fs.readFileSync(path.join(root, 'include/aster/font_metrics.h'), 'utf8');
  const fontMacro = /^#define ASTER_FONT_FACE_METRICS\s+(.+)$/m.exec(fontHeader);
  assert.ok(fontMacro, 'SDK native font metrics missing');
  const faces = [...fontMacro[1].matchAll(/\{\s*(\d+),\s*(\d+),\s*(\d+)\s*\}/g)].map(match => ({
    px: Number(match[1]),
    line_h: Number(match[2]),
    asc: Number(match[3])
  }));
  assert.deepEqual(
    faces,
    snapshot.fontFaces,
    'Simulator native font sizes and metrics differ from SDK'
  );
  assert.deepEqual(
    [...api.imports.env].sort(),
    [...snapshot.imports].sort(),
    'SDK import contract changed'
  );
  assert.deepEqual(api.feature_bits, FEATURES, 'SDK feature bits changed');
  assert.deepEqual(api.domains, snapshot.domains, 'SDK service domains changed');
  assert.deepEqual(api.permissions, snapshot.permissions, 'SDK permission bits changed');
  const domains = Object.keys(snapshot.domains).sort();
  const signatures = Object.fromEntries(domains.map(name => [name, '(iiiiii)i']));
  assert.deepEqual(api.signatures, signatures, 'SDK service signatures changed');
  assert.deepEqual(api.operations, snapshot.operations, 'SDK service routes or arguments changed');
  const host = new Host({ manifest: { id: 'test.sdkcompat', permissions: [] }, assets: new Map() });
  try {
    const env = host.imports();
    assert.deepEqual(api.imports.env.filter(n => n.startsWith('aster_')).sort(), domains);
    assert.deepEqual(Object.keys(env).filter(n => n.startsWith('aster_')).sort(), domains);
    for (const name of domains) assert.equal(env[name].length, 6, name);
  } finally {
    host.stop();
  }
  const platforms = fs
    .readdirSync(path.join(root, 'targets'))
    .filter(name => name.endsWith('.json'))
    .map(name => name.slice(0, -5))
    .sort();
  assert.ok(platforms.includes('xtensa'), 'SDK platform target xtensa is missing');
  const boards = [];
  for (const [name, profile] of Object.entries(require('../src/profiles.json'))) {
    if (name === 'custom') continue;
    const board = read(`hardware/${name}.json`);
    assert.equal(profile.board, board.board_id, name);
    assert.equal(profile.soc, board.soc, name);
    assert.equal(profile.target, board.cpu, name);
    assert.equal(profile.arch, { xtensa: 1, riscv: 3 }[board.cpu], name);
    // The desktop can start with a different orientation from the firmware.
    assert.deepEqual([profile.width, profile.height].sort(),
      [board.display.width, board.display.height].sort(), name);
    for (const feature of ['accelerometer', 'gyroscope'])
      assert.equal(!(profile.missingFeatures || []).includes(feature),
        board.capabilities.includes(feature), `${name} ${feature}`);
    boards.push(name);
  }
  for (const name of platforms) {
    const target = read(`targets/${name}.json`);
    assert.equal(target.id, name);
    assert.equal(
      target.memory?.max_linear,
      undefined,
      'platform targets do not carry a board memory cap'
    );
    assert.equal(target.display, undefined, 'platform targets do not select a panel');
  }
  return {
    abi: snapshot.abi,
    publicImports: domains.length,
    serviceOperations: Object.keys(api.operations).length,
    platforms,
    boards
  };
}
if (require.main === module) {
  try {
    console.log(
      JSON.stringify(
        checkSdk(path.resolve(process.argv[2] || path.join(__dirname, '../../aster-sdk'))),
        null,
        2
      )
    );
  } catch (error) {
    console.error(error.message);
    process.exitCode = 1;
  }
}
module.exports = { checkSdk };
