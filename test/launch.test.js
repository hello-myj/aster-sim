'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const { Host, E } = require('../src/host');
const { checkManifest } = require('../src/package');
const { takeLaunch } = require('../src/launch');
const { serviceApi, wasmFixture } = require('./fixtures');

function app(id, permissions = [], fields = {}) {
  return {manifest: {id, name: id, abi: {min: '5.0', target: '5.0.0'}, permissions, ...fields},
    wasm: wasmFixture(), assets: new Map()};
}
function run(t, pkg, catalog, launch) {
  const h = new Host(pkg, {catalog, launch}).start();
  t.after(() => h.stop());
  const put = (s, p = 32) => {
    const bytes = Buffer.from(s);
    bytes.copy(h.bytes(p, bytes.length));
    return [p, bytes.length];
  };
  return {h, api: serviceApi(h), put};
}

test('handler manifest bounds and opt-in', () => {
  const valid = types => app('test.files', ['fs','sd'], {file_types: types}).manifest;
  for (const types of [['.a'], ['A'], ['a','a'], [1], 'h264', ['a'.repeat(13)],
    ['1','2','3','4','5','6','7','8','9']])
    assert.throws(() => checkManifest(valid(types)), /file_types/);
  assert.throws(() => checkManifest({...valid(['nes']), permissions:['sd']}), /file_types/);
  for (const flag of [true, 'false', 1, null])
    assert.throws(() => checkManifest(app('example', [], {input_method:flag}).manifest), /input_method/);
  assert(checkManifest(valid(['264','h264','nes'])));
  assert(checkManifest(app('example', ['ime'], {input_method:true}).manifest));
});

test('file handling filters platforms, confines paths and requires an unambiguous target', t => {
  const fs = ['fs','sd'], types = {file_types:['nes']};
  const viewer = app('v.one', fs, types), other = app('v.two', fs, types);
  const catalog = [viewer, app('v.skip', fs, {...types, supported_boards:['other']})];
  const {h,api,put} = run(t, app('source',fs), catalog);
  for (const path of ['/sd/AsTeR', '/sd/aster/apps', '/sd/./aster', '/sd/aster./system'])
    assert.equal(api.aster_fs_opendir(...put(path), 301), E.PERMISSION, path);
  for (const path of ['/data/X.nes', '/sd/../X.nes', '/sd/../bad', '/sd//x.nes', '/sd/.nes',
    '/sd/dir./a.nes','/sd/./x.nes', '/sd/aster/apps/v/a.nes', '/sd/ASTER/secret.nes',
    '/sd/x\\a.nes', '/sd/coN.nes','/sd/'+'a'.repeat(152)+'.nes','/sd/f\0.nes'])
    assert.equal(api.aster_file_open(...put(path),0,0), E.INVALID, path);
  assert.equal(api.aster_file_open(...put('/sd/no.mp3'),0,0), E.MISSING);
  const path = '/sd/测试/file.Nes';
  const src = put(path);
  assert.equal(api.aster_file_handler(...src,0,33), E.INVALID);
  assert.equal(api.aster_file_handler(...src,0,301), 0);
  assert.equal(h.cstring(301),'v.one');
  assert.equal(api.aster_file_handler(...src,1,301), E.MISSING);
  catalog.push(other);
  assert.equal(api.aster_file_open(...src,0,0), E.BUSY);
  h.permissions.delete('sd');
  assert.equal(api.aster_file_open(...src,0,0), E.PERMISSION);
  h.permissions.add('sd');
  assert.equal(api.aster_file_open(...src,...put('v.two',500)), 0);
  assert.equal(api.aster_file_open(...src,...put('v.one',500)), E.BUSY);
  h.stop();
  const dst = run(t, other, catalog, takeLaunch(h,other));
  assert.equal(dst.api.aster_launch_read(31,335), E.INVALID);
  assert.equal(dst.api.aster_launch_read(31,336), 0);
  assert.equal(dst.h.u32(31),1);
  assert.equal(dst.h.cstring(47),'source');
  assert.equal(dst.h.cstring(111),path);
  assert.equal(dst.api.aster_launch_read(31,336), E.MISSING);
});

test('IPC snapshots binary payload, verifies both permissions, forbids stale and foreign reads', t => {
  const x = app('sender',['ipc']), y = app('receiver',['ipc']), no = app('denied');
  const {h, api, put} = run(t,x,[x,y,no]);
  const bytes = Buffer.from(Array.from({length:256}, (_, i)=>i));
  const payload = put(bytes,300);
  assert.equal(api.aster_ipc_send(...put('denied'), ...payload), E.PERMISSION);
  assert.equal(api.aster_ipc_send(...put('sender'), ...payload), E.INVALID);
  const to = put('receiver');
  for (const invalid of [[0,1],[65100,0],[300,257],[65535,2]])
    assert.equal(api.aster_ipc_send(...to,...invalid),E.INVALID);
  h.permissions.delete('ipc');
  assert.equal(api.aster_ipc_send(...to,...payload),E.PERMISSION);
  h.permissions.add('ipc');
  assert.equal(api.aster_ipc_send(...to,...payload),0);
  h.bytes(300,256).fill(0);
  h.stop();
  const r = takeLaunch(h,y);
  assert.equal(takeLaunch(h,y),undefined);
  assert.equal(run(t,x,[x,y],r).api.aster_launch_read(700,336), E.MISSING);
  const dst = run(t,y,[x,y],r);
  assert.equal(dst.api.aster_launch_read(700,336),0);
  assert.equal(dst.h.u32(700),2);
  assert.equal(dst.h.u32(704),256);
  assert.deepEqual(dst.h.bytes(780,256),bytes);
});

function keyboard(t) {
  const caller = app('notes',['ime']), ime = app('keys',['ime'], {input_method:true});
  const catalog = [caller,ime];
  const src = run(t,caller,catalog);
  assert.equal(src.api.aster_ime_list(0,400),0);
  assert.equal(src.h.cstring(400),'keys');
  assert.equal(src.api.aster_ime_list(1,400),E.MISSING);
  assert.equal(src.api.aster_ime_request(...src.put('keys'),-1,256),E.INVALID);
  assert.equal(src.api.aster_ime_request(...src.put('keys'),-1,6),0);
  src.h.stop();
  const k = run(t,ime,catalog,takeLaunch(src.h,ime));
  assert.equal(k.api.aster_ime_commit(0,0),E.STATE);
  assert.equal(k.api.aster_launch_read(400,336),0);
  assert.equal(k.h.u32(400),3);
  assert.equal(k.h.u32(404),0);
  assert.equal(k.h.u32(412),6);
  return {...k,caller,catalog};
}

test('IME commit is single use, bounded UTF-8 and routed to the actual requester', t => {
  const {h,api,put,caller,catalog} = keyboard(t);
  for (const text of ['你好!', 'a\0b', [0xed,0xa0,0x80], [0xff], [0xe2,0x80]])
    assert.equal(api.aster_ime_commit(...put(text)),E.INVALID);
  assert.equal(api.aster_ime_commit(1,0),E.INVALID);
  assert.equal(api.aster_ime_commit(...put('你好')),0);
  assert.equal(api.aster_ime_commit(0,0),E.STATE);
  h.stop();
  const dst = run(t,caller,catalog,takeLaunch(h,caller));
  assert.equal(dst.api.aster_launch_read(500,336),0);
  assert.equal(dst.h.u32(500),4);
  assert.equal(dst.h.u32(508),0xffffffff);
  assert.equal(dst.h.cstring(580),'你好');
  const cancel = keyboard(t);
  assert.equal(cancel.api.aster_ime_commit(0,0),0);
  cancel.h.stop();
  assert.equal(takeLaunch(cancel.h,cancel.caller).data.length,0);
});

test('replacement, permission changes, failed exit and a trap cancel pending routes', t => {
  const k = keyboard(t);
  k.catalog[0] = app('notes',['ime']);
  assert.equal(k.api.aster_ime_commit(0,0),E.STATE);
  const r = keyboard(t);
  r.h.permissions.delete('ime');
  r.h.permissions.add('ime');
  assert.equal(r.api.aster_ime_commit(0,0),E.STATE);
  for (const event of ['trap','replace','revoke','exit']) {
    const dst = app('next');
    const {h,api,put} = run(t,app('launcher',['appmgr']),[dst]);
    assert.equal(api.aster_appmgr_start(...put('next')),0);
    if (event === 'revoke') {
      h.permissions.clear();
      h.permissions.add('appmgr');
      assert(!h.switchTo && !h.outgoing);
      continue;
    }
    if (event === 'replace') h.options.catalog[0]=app('next');
    if (event === 'exit') h.exitCode = 1;
    if (event === 'trap') {
      h.call = () => {throw Error('stop trap');};
      assert.throws(() => h.stop(), /stop trap/);
    } else h.stop();
    assert.throws(() => takeLaunch(h,dst), /cancelled/);
  }
});

test('positive init result refuses a handoff and releases the instance', () => {
  const target = app('next');
  const h = new Host(app('caller',['appmgr']),{catalog:[target]});
  const call = h.call.bind(h);
  h.call = (name,...args) => {
    if (name !== 'aster_app_init') return call(name,...args);
    h.bytes(32,4).write('next');
    assert.equal(serviceApi(h).aster_appmgr_start(32,4),0);
    return 1;
  };
  assert.throws(()=>h.start(),/init failed: 1/);
  assert(h.stopComplete && !h.switchTo && !h.outgoing);
});
