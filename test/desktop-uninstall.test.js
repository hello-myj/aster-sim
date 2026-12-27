'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const { spawnSync } = require('node:child_process');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { DesktopCatalog } = require('../src/desktop-catalog');
const { Host } = require('../src/host');
const { wasmFixture } = require('./fixtures');

const id = 'test.app';
function install(catalog, name = id) {
  const pkg = {
    manifest: { id: name, name, abi: { min: '5.0', target: '5.0.0' } },
    wasm: wasmFixture(),
    assets: new Map([['nested/file', Buffer.from('owned')]])
  };
  catalog.commit(pkg);
  return catalog.entries.find(e => e.id === name).generation;
}
function fixture(t) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'aster-uninstall-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const state = path.join(root, 'profile'), catalog = new DesktopCatalog(state);
  const generation = install(catalog);
  const p = (...parts) => path.join(state, ...parts);
  const put = (...parts) => {
    fs.mkdirSync(path.dirname(p(...parts)), { recursive: true });
    fs.writeFileSync(p(...parts), 'keep');
    return p(...parts);
  };
  return { catalog, state, generation, p, put };
}

function bridge(state, ...actions) {
  const commands = [{type:'configure', options:{state}}, ...actions, {type:'quit'}];
  const result = spawnSync(process.execPath, [path.join(__dirname, '../src/desktop-bridge.js')], {
    input: commands.map(m => JSON.stringify(m)+'\n').join(''), encoding:'utf8', timeout:10000
  });
  assert.equal(result.status, 0, result.stderr);
  return result.stdout.trim().split('\n').map(line => JSON.parse(line));
}

test('clear data keeps the registry, code, resources, icons and sibling saves through restart', t => {
  const { catalog, p, put, state, generation: old } = fixture(t);
  const generation = install(catalog);
  install(catalog, id + '.extra');
  const index = fs.readFileSync(catalog.index);
  const areas = ['data', 'cache', 'kv'];
  for (const area of areas) put(id, area, 'nested', 'state');
  const keep = [put('installed', id, generation, 'icon.bin'), put('shared/sd/aster/apps', id, 'icon.bin'),
                put('shared/sd', 'note'), put('shared/music', 'track'), put(id + '.extra', 'data/save'),
                put(id, 'other', 'note'), put(id, 'cache.bak')];
  for (let n = 0; n < 2; ++n) catalog.clearData(id, { generation });
  for (const area of areas) assert(!fs.existsSync(p(id, area)));
  assert.deepEqual(fs.readFileSync(catalog.index), index);
  assert.deepEqual(fs.readFileSync(p('installed', id, old, 'app.wasm')), wasmFixture());
  for (const file of keep) assert.equal(fs.readFileSync(file, 'utf8'), 'keep');
  const reloaded = new DesktopCatalog(state);
  const pkg = reloaded.list().find(item => item.manifest.id === id);
  assert.deepEqual(pkg.wasm, wasmFixture());
  assert.equal(pkg.assets.get('nested/file').toString(), 'owned');
  const host = new Host(pkg, { state });
  try {
    host.start();
    host.tick();
    for (const area of areas) assert.deepEqual(fs.readdirSync(p(id, area)), []);
  } finally {
    host.stop();
  }
});

test('data-only requests reject stale or missing generations and invalid manifests', t => {
  const { catalog, generation, p, put, state } = fixture(t);
  const save = put(id, 'data/save');
  const next = new DesktopCatalog(state);
  const latest = install(next);
  assert.throws(() => catalog.clearData(id, { generation }), /Catalog changed/);
  for (const value of [undefined, null, true, generation, [latest]])
    assert.throws(() => next.clearData(id, { generation: value }), /APP changed/);
  for (const bad of ['missing', 'test', 'TEST.APP', 'shared', '../test.app', 'test.app.'])
    assert.throws(() => next.clearData(bad, { generation: latest }));
  fs.writeFileSync(p('installed', id, latest, 'manifest.json'), '{"id":"test.app.child"}');
  assert.throws(() => next.clearData(id, { generation: latest }), /Invalid desktop generation/);
  assert.equal(fs.readFileSync(save, 'utf8'), 'keep');
});

test('data-only preflight rejects aliases, redirected directories and hard links before any deletion', t => {
  for (const kind of ['alias', 'root', 'nested', 'file']) {
    const { catalog, generation, p, put } = fixture(t);
    const keep = put('shared/sd', 'keep');
    const save = put(id, 'data/save');
    if (kind === 'alias') put(id, 'KV', 'other');
    else if (kind === 'file') {
      fs.mkdirSync(p(id, 'kv'));
      fs.linkSync(keep, p(id, 'kv/link'));
    } else {
      const dest = kind === 'root' ? p(id, 'kv') : p(id, 'kv/nested');
      fs.mkdirSync(path.dirname(dest), {recursive:true});
      fs.symlinkSync(p('shared/sd'), dest, process.platform === 'win32' ? 'junction' : 'dir');
    }
    assert.throws(() => catalog.clearData(id, { generation }), /Unsafe|Ambiguous/);
    assert.equal(fs.readFileSync(save, 'utf8'), 'keep');
    assert.equal(fs.readFileSync(keep, 'utf8'), 'keep');
    assert.equal(catalog.list().length, 1);
  }
});

test('the private clear-data command is generation-bound, idle-only and never uninstalls', t => {
  const { catalog, generation, put, state } = fixture(t);
  const save = put(id, 'data/save');
  const action = {type:'clear-data', id, generation};
  for (const commands of [[{type:'clear-data', id}], [{...action, generation:'invalid'}],
                          [{type:'start', id}, action]]) {
    const replies = bridge(state, ...commands);
    assert(replies.some(m => m.type === 'error'), JSON.stringify(replies));
    assert(!replies.some(m => m.type === 'data-cleared'));
    assert(fs.existsSync(save));
  }
  const replies = bridge(state, action);
  assert(replies.some(m => m.type === 'data-cleared' && m.id === id));
  assert(!replies.some(m => m.type === 'uninstalled' || m.type === 'error'));
  assert(!fs.existsSync(save));
  assert.deepEqual(new DesktopCatalog(state).entries, catalog.entries);
});

test('retry after a private storage failure keeps the exact installed generation', t => {
  const { catalog, generation, put, state, p } = fixture(t);
  put(id, 'data/save');
  const cache = put(id, 'cache/last');
  const keep = put('shared/sd', 'saved');
  const index = fs.readFileSync(catalog.index);
  const unlink = fs.unlinkSync;
  const intercept = t.mock.method(fs, 'unlinkSync', file => {
    if (file === cache) throw Error('storage failure');
    return unlink(file);
  });
  try {
    assert.throws(() => catalog.clearData(id, { generation }), /storage failure/);
  } finally {
    intercept.mock.restore();
  }
  assert.deepEqual(fs.readFileSync(catalog.index), index);
  const retry = new DesktopCatalog(state);
  retry.clearData(id, { generation });
  assert(!fs.existsSync(cache) && !fs.existsSync(p(id, 'data')));
  assert.equal(retry.snapshot()[0].desktopGeneration, generation);
  assert.equal(fs.readFileSync(keep, 'utf8'), 'keep');
});

test('default uninstall removes all owned generations, retaining private and shared files', t => {
  const { catalog, p, put } = fixture(t);
  install(catalog);
  install(catalog, id + '.extra');
  const keep = ['data','cache','kv'].map(dir => put(id, dir, 'state'));
  keep.push(put('shared/sd', 'books', id), put('shared/music', 'track'),
            put('shared/sd/aster/apps', id, 'icon.bin'), put(id + '.extra', 'data/save'));
  catalog.uninstall(id);
  assert(!fs.existsSync(p('installed', id)));
  assert.deepEqual(catalog.list().map(pkg => pkg.manifest.id), [id + '.extra']);
  install(catalog);
  for (const file of keep) assert.equal(fs.readFileSync(file, 'utf8'), 'keep');
});

test('confirmed purge is limited to data/cache/kv for the selected generation', t => {
  const { catalog, generation, p, put } = fixture(t);
  const areas = ['data','cache','kv'];
  for (const area of areas) put(id, area, 'nested', 'value');
  const keep = [put(id, 'other', 'note'), put(id, 'data.bak'), put('shared/sd', 'notes'),
                put('installed', id, 'unknown', 'file'), put('installed', id, generation, 'extra'),
                put('installed', id, 'a'.repeat(24), 'unknown'), put(id + '.extra', 'kv', 'x')];
  assert.throws(() => catalog.uninstall(id, { purgeData: true }));
  assert.throws(() => catalog.uninstall(id, { generation, purgeData: 'true' }));
  catalog.uninstall(id, { generation, purgeData: true });
  for (const area of areas) assert(!fs.existsSync(p(id, area)));
  for (const name of ['assets','app.wasm','manifest.json'])
    assert(!fs.existsSync(p('installed', id, generation, name)));
  for (const file of keep) assert.equal(fs.readFileSync(file, 'utf8'), 'keep');
  assert.deepEqual(catalog.list(), []);
});

test('stale confirmation, changed registry and failed publication never remove files', t => {
  const { catalog, generation, p, put, state } = fixture(t);
  const save = put(id, 'data/save');
  const other = new DesktopCatalog(state);
  const latest = install(other);
  assert.throws(() => catalog.uninstall(id, { generation, purgeData: true }), /Catalog changed/);
  assert.throws(() => other.uninstall(id, { generation, purgeData: true }), /APP changed/);
  other.writeIndex = () => { throw Error('disk full'); };
  assert.throws(() => other.uninstall(id, { generation: latest, purgeData: true }), /disk full/);
  for (const g of [generation, latest]) assert(fs.existsSync(p('installed', id, g, 'app.wasm')));
  assert(fs.existsSync(save));
  assert.equal(new DesktopCatalog(state).snapshot()[0].desktopGeneration, latest);
});

test('reserved IDs, aliases and mismatched manifests are rejected before deletion', t => {
  const { catalog, generation, p, put, state } = fixture(t);
  const marker = put('shared/sd', 'marker');
  const original = fs.readFileSync(catalog.index);
  for (const bad of ['../shared', '.', '..', '/shared', 'SHARED', 'installed', 'Registry.JSON',
                     'audio', 'x.', 'a.b/..', 'a\\b', 'aux', 'CoM1.txt', ['test.app'], null]) {
    fs.writeFileSync(catalog.index, JSON.stringify([{id: bad, generation}]));
    assert.throws(() => new DesktopCatalog(state));
  }
  fs.writeFileSync(catalog.index, original);
  assert.throws(() => install(catalog, id.toUpperCase()), /Ambiguous/);
  put(id.toUpperCase(), 'data/save');
  assert.throws(() => catalog.uninstall(id, {generation, purgeData:true}), /Ambiguous/);
  fs.writeFileSync(p('installed', id, generation, 'manifest.json'), '{"id":"other"}');
  assert.throws(() => catalog.uninstall(id), /Invalid desktop generation/);
  assert.deepEqual(fs.readFileSync(catalog.index), original);
  assert(fs.existsSync(marker));
});

test('linked program and private subtrees fail closed before the index switch', t => {
  for (const where of ['installed', 'assets', 'private', 'nested']) {
    const { catalog, generation, p, put } = fixture(t);
    const marker = put('shared/sd', 'protected');
    const dest = {installed:p('installed',id,generation),assets:p('installed',id,generation,'assets'),
                  private:p(id),nested:p(id,'cache','sub')}[where];
    fs.mkdirSync(path.dirname(dest), {recursive:true});
    if (fs.existsSync(dest)) fs.renameSync(dest, dest + '.saved');
    fs.symlinkSync(p('shared/sd'), dest, process.platform === 'win32' ? 'junction' : 'dir');
    const index = fs.readFileSync(catalog.index);
    assert.throws(() => catalog.uninstall(id, {generation,purgeData:true}), /Unsafe/);
    assert.deepEqual(fs.readFileSync(catalog.index), index);
    assert.equal(fs.readFileSync(marker,'utf8'),'keep');
  }
});

test('private bridge honors default retention and generation-bound purge', t => {
  for (const purgeData of [false, true]) {
    const { catalog, generation, put, state } = fixture(t);
    const file = put(id, 'data/save');
    const replies = bridge(state, {type:'uninstall', id, generation, ...(purgeData ? {purgeData:true} : {})});
    assert(!replies.some(m => m.type === 'error'), JSON.stringify(replies));
    assert(replies.some(m => m.type === 'uninstalled' && m.purgeData === purgeData));
    assert.equal(fs.existsSync(file), !purgeData);
    assert.deepEqual(new DesktopCatalog(catalog.state).entries, []);
  }
});
