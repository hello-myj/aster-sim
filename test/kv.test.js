'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');
const { Host, E } = require('../src/host');
const { checkManifest } = require('../src/package');
const { validPermissionChange } = require('../src/permissions');
const { serviceApi } = require('./fixtures');

const id = 'test.kv';
function profile(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'aster-kv-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}
function fixture(t, options, app = id) {
  const h = new Host({ manifest: { id: app, permissions: ['kv', 'fs', 'appmgr'] } }, options);
  t.after(() => h.stop());
  h.memory = new WebAssembly.Memory({ initial: 3 });
  const put = (value, p = 256) => {
    const b = Buffer.from(value);
    h.bytes(p, b.length).set(b);
    return [p, b.length];
  };
  return { h, api: serviceApi(h), put };
}

for (const disk of [false, true]) {
  test('KV length, prefix, bounds, zero values and delete on ' + (disk ? 'disk' : 'memory'), t => {
    const { api, h, put } = fixture(t, disk ? { state: profile(t) } : {});
    const k = put('x'.repeat(48)), end = h.memory.buffer.byteLength;
    const src = put(Buffer.alloc(65536, 0x42), 1024);
    assert.equal(api.aster_kv_get(...k, 0, 0), E.MISSING);
    assert.equal(api.aster_kv_set(...k, ...src), 0);
    assert.equal(api.aster_kv_set(...k, src[0], 65537), E.INVALID);
    assert.equal(api.aster_kv_set(...k, 0, 1), E.INVALID);
    assert.equal(api.aster_kv_get(...k, 0, 1), E.INVALID);
    assert.equal(api.aster_kv_get(...k, end - 2, 3), E.INVALID);
    assert.equal(api.aster_kv_get(...k, 0, 0), 65536);
    h.bytes(end - 4, 4).fill(0x55);
    assert.equal(api.aster_kv_get(...k, end - 4, 2), 65536);
    assert.deepEqual([...h.bytes(end - 4, 4)], [0x42, 0x42, 0x55, 0x55]);
    assert.equal(api.aster_kv_get(...k, end - 65536, 65536), 65536);
    assert.deepEqual(h.bytes(end - 65536, 65536), h.bytes(...src));
    assert.equal(api.aster_kv_set(...k, 0, 0), 0);
    assert.equal(api.aster_kv_get(...k, 0, 0), 0);
    assert.equal(api.aster_kv_get(...k, end - 2, 3), E.INVALID);
    assert.equal(api.aster_kv_delete(...k), 0);
    assert.equal(api.aster_kv_delete(...k), 0);
    assert.equal(api.aster_kv_get(...k, 0, 0), E.MISSING);
  });
}

test('in-memory KV overwrites without double charging and preserves data on ENOSPC', t => {
  const { api, h, put } = fixture(t, { storageBytes: 4 }), key = put('save');
  assert.equal(api.aster_kv_set(...key, ...put('abcd', 64)), 0);
  assert.equal(api.aster_kv_set(...key, ...put('efgh', 64)), 0);
  assert.equal(api.aster_kv_set(...key, ...put('12345', 64)), E.SPACE);
  assert.equal(api.aster_kv_get(...key, 64, 4), 4);
  assert.equal(h.string(64, 4), 'efgh');
});

test('KV validates the exact bytes and bounded NUL-terminated keys', t => {
  const { api, h, put } = fixture(t);
  for (const raw of ['', '.', '..', 'abc..d', 'a/b', 'a\\b', 'a:b', 'a\0b',
                     'x'.repeat(49), '界'.repeat(17)]) {
    const k = put(raw);
    assert.equal(api.aster_kv_set(...k, 0, 0), E.INVALID);
    assert.equal(api.aster_kv_get(...k, 0, 0), E.INVALID);
    assert.equal(api.aster_kv_delete(...k), E.INVALID);
  }
  const keys = ['Key', 'key', 'key.', 'key ', '界'.repeat(16), [0xfe], [0xff]];
  for (const [i, raw] of keys.entries())
    assert.equal(api.aster_kv_set(...put(raw), ...put([i], 64)), 0);
  for (const [i, raw] of keys.entries()) {
    assert.equal(api.aster_kv_get(...put(raw), 64, 1), 1);
    assert.equal(h.bytes(64, 1)[0], i);
  }
  assert.equal(api.aster_kv_delete(0, 1), E.INVALID);
  const end = h.memory.buffer.byteLength;
  put('x'.repeat(48) + '\0', end - 49);
  assert.equal(api.aster_kv_set(end - 49, -1, 0, 0), 0);
  assert.equal(api.aster_kv_get(end - 49, 48, 0, 0), 0);
  h.bytes(end - 1, 1)[0] = 120;
  assert.equal(api.aster_kv_delete(end - 49, -1), E.INVALID);
  assert.equal(api.aster_kv_delete(end - 48, -1), E.INVALID);
  h.permissions.delete('kv');
  assert.equal(api.aster_kv_delete(0, 0), E.PERMISSION);
});

test('manifest, permission change and storage reject noncanonical APP IDs before creating files', t => {
  const state = profile(t), abi = { min: '5.0', target: '5.0' };
  for (const bad of ['app.', 'a..b', 'bad/path', 'bad\\path', '.bad', 'x'.repeat(64)]) {
    assert.throws(() => checkManifest({ id: bad, abi }), /APP ID/);
    assert.equal(validPermissionChange(bad, 'kv', true), false);
    assert.throws(() => fixture(t, { state }, bad), /APP ID/);
  }
  assert.deepEqual(fs.readdirSync(state), []);
  const valid = 'x'.repeat(63);
  assert.equal(checkManifest({ id: valid, abi }).id, valid);
  assert.equal(validPermissionChange(valid, 'kv', true), true);
  fixture(t, { state }, valid);
});

test('persistent KV denies profile aliases, hard links and redirected directories', t => {
  const state = profile(t), { h, api, put } = fixture(t, { state });
  assert.throws(() => fixture(t, { state }, id.toUpperCase()), /Ambiguous/);
  assert.throws(() => fixture(t, { state }, 'shared'), /APP ID/);
  const secret = path.join(state, 'secret'), kv = path.join(h.root, 'kv');
  fs.writeFileSync(secret, 'keep');
  const key = put('key'), file = path.join(kv, Buffer.from('key').toString('hex'));
  fs.linkSync(secret, file + '.tmp');
  assert.equal(api.aster_kv_set(...key, 0, 0), E.PERMISSION);
  fs.linkSync(secret, file);
  assert.equal(api.aster_kv_get(...key, 64, 4), E.PERMISSION);
  assert.equal(api.aster_kv_delete(...key), E.PERMISSION);
  fs.renameSync(kv, kv + '.original');
  fs.symlinkSync(h.shared, kv, process.platform === 'win32' ? 'junction' : 'dir');
  assert.equal(api.aster_kv_set(...key, 0, 0), E.PERMISSION);
  assert.equal(api.aster_appmgr_install(...put('/data/app.ast'), ...put('/data/res', 64)), E.PERMISSION);
  assert.ok(!h.pendingInstall && !h.switchTo);
  assert.equal(fs.readFileSync(secret, 'utf8'), 'keep');
  assert.deepEqual(fs.readdirSync(h.shared).sort(), ['music', 'sd']);
});
