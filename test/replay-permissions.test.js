'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const http = require('node:http');
const { once } = require('node:events');
const { spawnSync } = require('node:child_process');
const path = require('node:path');
const os = require('node:os');
const { Host, E } = require('../src/host');
const { createCanvas } = require('../src/graphics');
const { permissions } = require('../src/sdk-compat.json');
const { Replay, validateReplay } = require('../src/replay');
const { serviceApi, wasmFixture } = require('./fixtures');
const { netFixture } = require('./net-fixture');

const id = 'test.consent';
const change = (frame, permission, granted) => ({ frame, type: 'permission', app_id: id, permission, granted });
const scenario = events => ({ version: 1, frames: 5, step_ms: 1, seed: 17, events });
function app(declared, fields) {
  return {
    manifest: { id, abi: { min: '5.0', target: '5.0' }, permissions: declared, ...fields },
    assets: new Map(), wasm: wasmFixture()
  };
}
function fixture(t, declared, events = [], options, fields) {
  const replay = new Replay(scenario(events));
  const h = new Host(app(declared, fields), { clock: () => replay.ms, ...options }).start();
  t.after(() => h.stop());
  const put = (s, p = 32) => {
    const data = Buffer.from(s);
    data.copy(h.bytes(p, data.length));
    return [p, data.length];
  };
  return { h, api: serviceApi(h), step: () => replay.step(h), put };
}

test('permission validation uses SDK keys and confines changes to the current instance', t => {
  for (const key of Object.keys(permissions)) validateReplay(scenario([change(0, key, true)]));
  for (const extra of [
    ...['', 'bad/id', 'a..b', '.bad', 'a'.repeat(64), 1, undefined].map(app_id => ({ app_id })),
    ...['__proto__', 'constructor', 'net ', 'FS', ['fs'], undefined].map(permission => ({ permission })),
    ...[0, 'false', null, undefined].map(granted => ({ granted }))
  ]) assert.throws(() => validateReplay(scenario([{ ...change(0, 'fs', false), ...extra }])), /permission/);
  const pkg = app(['fs']);
  const h = new Host(pkg);
  t.after(() => h.stop());
  assert.equal(h.setPermission(id, 'fs', false), E.STATE);
  h.start();
  assert.equal(h.setPermission(id, 'fs', 0), E.INVALID);
  assert.equal(h.setPermission(id, 'bogus', true), E.INVALID);
  assert.equal(h.setPermission('other', 'fs', false), E.MISSING);
  for (const granted of [false, true]) assert.equal(h.setPermission(id, 'net', granted), E.PERMISSION);
  h.input(change(0, 'fs', false));
  assert.deepEqual([...h.permissions], ['fs']);
  assert.equal(h.setPermission(id, 'fs', false), 0);
  assert.equal(h.setPermission(id, 'fs', false), 0);
  h.input(change(0, 'fs', true));
  assert.equal(h.permissions.size, 0);
  h.stop();
  assert.equal(h.setPermission(id, 'fs', true), E.STATE);
  const next = new Host(pkg).start();
  t.after(() => next.stop());
  assert.deepEqual([...next.permissions], ['fs']);
  assert.deepEqual(pkg.manifest.permissions, ['fs']);
});

test('same-frame changes are ordered between callbacks and also apply while paused', t => {
  const key = { frame: 0, type: 'key', code: 2, pressed: true };
  const { h, api, step } = fixture(t, ['appmgr'], [
    key, change(0, 'appmgr', false), { ...key, pressed: false },
    { frame: 1, type: 'pause', paused: true }, change(2, 'appmgr', true),
    { frame: 3, type: 'pause', paused: false }
  ]);
  const calls = [];
  const call = h.call.bind(h);
  h.call = (name, p) => {
    calls.push([p ? h.u32(p + 8) : name, api.aster_appmgr_count()]);
    return call(name, p);
  };
  step();
  step();
  step();
  assert.ok(h.paused && h.permissions.has('appmgr'));
  step();
  assert.deepEqual(calls, [[4, 1], [4, E.PERMISSION], [1, E.PERMISSION],
    ['aster_app_pause', E.PERMISSION], ['aster_app_resume', 1], [1, 1]]);
});

test('SD revocation closes only SD handles and playback, fs revocation closes every area', t => {
  const { h, api, step, put } = fixture(t, ['sd', 'fs'], [
    change(0, 'sd', false), change(1, 'sd', true), change(2, 'sd', false),
    change(3, 'fs', false), change(4, 'fs', true)
  ]);
  const open = area => {
    assert.equal(api.aster_fs_open(...put('/' + area + '/x'), 0x13, 80), 0);
    const file = h.u32(80);
    assert.equal(api.aster_fs_write(file, ...put('ID3')), 3);
    assert.equal(api.aster_fs_opendir(...put('/' + area), 80), 0);
    return { file, dir: h.u32(80) };
  };
  const sd = open('sd'), local = open('data');
  const play = file => api.aster_audio_start_file(...put(file));
  assert.equal(play('/sd/x'), 0);
  assert.equal(api.aster_audio_pause(), 0);
  step();
  assert.equal(h.audio.state, 0);
  assert.equal(h.storageFs.fds.size, 1);
  assert.equal(play('/sd/x'), E.PERMISSION);
  assert.equal(api.aster_fs_seek(local.file, 0, 0), 0);
  assert.equal(api.aster_fs_read(local.file, 100, 3), 3);
  assert.equal(api.aster_fs_dir_next(local.dir, 100, 20, 80), 1);
  step();
  assert.equal(api.aster_fs_read(sd.file, 100, 1), E.HANDLE);
  assert.equal(api.aster_fs_dir_next(sd.dir, 100, 20, 80), E.HANDLE);
  assert.equal(api.aster_fs_open(...put('/sd/x'), 1, 80), 0);
  assert.notEqual(h.u32(80), sd.file);
  assert.equal(play('/data/x'), 0);
  step();
  assert.equal(h.audio.state, 1);
  assert.equal(h.storageFs.fds.size, 1);
  step();
  assert.equal(h.audio.state, 0);
  assert.equal(h.storageFs.fds.size, 0);
  assert.equal(api.aster_fs_open(...put('/data/x'), 1, 80), E.PERMISSION);
  step();
  assert.equal(api.aster_fs_seek(local.file, 0, 0), E.HANDLE);
  assert.equal(api.aster_fs_closedir(local.dir), E.HANDLE);
});

test('mic and camera release streams immediately, including the camera lease', t => {
  const { h, api, step } = fixture(t, ['mic', 'camera'], [
    change(0, 'mic', false), change(0, 'camera', false),
    change(1, 'mic', true), change(1, 'camera', true)
  ]);
  h.pcmInput = Buffer.alloc(4);
  h.camera = createCanvas(2, 1);
  h.features.add(4).add(5);
  const mic = api.aster_audio_capture_open(64, 24);
  assert.ok(mic > 0);
  assert.equal(api.aster_cam_stream_open(30, 32), 0);
  const camera = h.u32(32);
  step();
  assert.equal(h.capture, null);
  assert.equal(h.cameraStream, null);
  assert.equal(api.aster_audio_capture_read(mic, 100, 4), E.PERMISSION);
  assert.equal(api.aster_cam_stream_status(camera, 100), E.PERMISSION);
  step();
  assert.equal(api.aster_audio_capture_read(mic, 100, 4), E.HANDLE);
  assert.equal(api.aster_cam_stream_status(camera, 100), E.HANDLE);
  assert.ok(api.aster_audio_capture_open(64, 24) > mic);
  assert.equal(api.aster_cam_stream_open(30, 32), 0);
  assert.notEqual(h.u32(32), camera);
});

test('PCM cancels queued samples at the revoke boundary and a grant cannot revive the stream', t => {
  const chunks = [];
  const { h, step } = fixture(t, ['pcm'], [change(1, 'pcm', false), change(2, 'pcm', true)],
    { deviceProfile: { board: 'osptek-p4-st7102' }, pcmOutput: data => chunks.push(data) });
  const media = h.imports().aster_media_call;
  [48000, 1, 256, 1].forEach((v, i) => h.u32(4 + 4 * i, v));
  const open = () => media(0x20101, 0, 4, 16, 20, 4);
  assert.equal(open(), 0);
  const old = h.u32(20);
  assert.equal(media(0x20102, old, 32, 512), 512);
  step();
  step();
  assert.equal(h.pcm, null);
  assert.equal(open(), E.PERMISSION);
  step();
  assert.equal(Buffer.concat(chunks).length, 48 * 4);
  assert.equal(media(0x20104, old), E.HANDLE);
  assert.equal(open(), 0);
  assert.notEqual(h.u32(20), old);
});

test('replay cancels undelivered messages, replies and pending installs across same-frame grants', t => {
  const revoke = key => [change(0, key, false), change(0, key, true)];
  const peer = app(['ipc', 'ime'], { id: 'peer' });
  const src = fixture(t, ['ipc'], revoke('ipc'), { catalog: [peer] });
  assert.equal(src.api.aster_ipc_send(...src.put('peer'), ...src.put('x', 64)), 0);
  src.step();
  assert.ok(!src.h.switchTo && !src.h.outgoing);
  const launch = { sender: 'peer', target: id, data: Buffer.from('x'), kind: 2 };
  const dst = fixture(t, ['ipc'], revoke('ipc'), { launch });
  dst.step();
  assert.equal(dst.api.aster_launch_read(32, 336), E.MISSING);
  const ime = fixture(t, ['ime'], revoke('ime'), {
    catalog: [peer], launch: { ...launch, kind: 3, token: 5, limit: 8, caller: peer }
  }, { input_method: true });
  assert.equal(ime.api.aster_launch_read(32, 336), 0);
  ime.step();
  assert.equal(ime.api.aster_ime_commit(0, 0), E.STATE);
  for (const key of ['fs', 'kv', 'appmgr']) {
    const { h, api, step, put } = fixture(t, ['fs', 'kv', 'appmgr'], revoke(key));
    assert.equal(api.aster_appmgr_install(...put('/data/app.ast'), ...put('/data/res', 64)), 0);
    step();
    assert.ok(!h.pendingInstall && !h.switchTo);
  }
});

test('KV and Wi-Fi retain data, and granting net does not enable real networking in replay', t => {
  const keys = ['kv', 'wifi', 'net'];
  const { h, api, step, put } = fixture(t, keys, [
    ...keys.map(k => change(0, k, false)), ...keys.map(k => change(1, k, true))
  ], { wifi: true });
  assert.equal(api.aster_kv_set(...put('name'), ...put('v', 64)), 0);
  assert.equal(api.aster_wifi_connect(...put('test'), 0, 0), 0);
  step();
  assert.equal(api.aster_kv_delete(...put('name')), E.PERMISSION);
  assert.equal(api.aster_wifi_reconnect(), E.PERMISSION);
  assert.equal(api.aster_wifi_forget(), E.PERMISSION);
  assert.equal(api.aster_net_info(100, 44), E.PERMISSION);
  assert.equal(fixture(t, [], [], { wifi: true }).api.aster_wifi_reconnect(), E.PERMISSION);
  step();
  assert.equal(api.aster_kv_get(...put('name'), 64, 8), 1);
  assert.equal(h.string(64, 1), 'v');
  h.u32(100, 84);
  h.u32(104, 1);
  assert.equal(api.aster_wifi_status(100, 84), 0);
  assert.equal(h.u32(108), 9);
  assert.equal(api.aster_net_info(100, 44), E.UNSUPPORTED);
});

test('net revocation drops live HTTP sessions and events, a later grant allows reconnect',
  { timeout: 10000 }, async t => {
    const server = http.createServer().listen(0, '127.0.0.1');
    t.after(() => { server.closeAllConnections(); server.close(); });
    await once(server, 'listening');
    const h = new Host(app(['net']), { network: true }).start();
    t.after(() => h.stop());
    const n = netFixture(h);
    const url = `http://127.0.0.1:${server.address().port}/`;
    h.bytes(32, url.length).write(url);
    const open = () => n.aster_http_request(1, 32, url.length, 0, 0, 0, 0, 5000, 32);
    const old = open();
    assert.ok(old > 0);
    const [req] = await once(server, 'request');
    const closed = once(req.socket, 'close');
    assert.ok(h.netEvents.has(old));
    assert.equal(h.setPermission(id, 'net', false), 0);
    assert.equal(h.http.slots.size, 0);
    assert.equal(open(), E.PERMISSION);
    assert.equal(h.setPermission(id, 'net', true), 0);
    await closed;
    assert.equal(h.pumpNetEvent(), false);
    assert.equal(n.aster_http_status(old, 256, 56), E.HANDLE);
    const next = open();
    assert.ok(next > old);
    const [, response] = await once(server, 'request');
    response.end();
    assert.equal(n.aster_http_close(next), 0);
  });

test('CLI replay drives a real WASM service call and rejects wrong or undeclared targets', t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'aster-consent-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const file = path.join(dir, 'app.wasm'), input = path.join(dir, 'replay.json');
  const manifest = app(['appmgr']).manifest;
  fs.writeFileSync(path.join(dir, 'manifest.json'), JSON.stringify(manifest));
  // Trap unless aster_appmgr_count (0x40101) returns -4 on guest frame 1
  // and 1 on frames 0 and 2. Two paused replay steps emit no guest frames.
  fs.writeFileSync(file, wasmFixture([
    0, 0x41, 0x81, 0x82, 0x10, ...Array(5).fill([0x41, 0]).flat(), 0x10, 0,
    0x41, 0x7c, 0x41, 1, 0x20, 0, 0x28, 2, 24, 0x41, 1, 0x46, 0x1b,
    0x47, 0x04, 0x40, 0x00, 0x0b, 0x0b
  ], 'aster_sys_call'));
  let runId = 0;
  function run(events, status) {
    const output = path.join(dir, `report-${++runId}.json`);
    fs.writeFileSync(input, JSON.stringify(scenario(events)));
    const result = spawnSync(process.execPath,
      [path.join(__dirname, '../src/cli.js'), file, '--replay', input, '--diagnostics', output],
      { encoding: 'utf8', timeout: 12000 });
    assert.equal(result.status, status, result.stderr);
    return JSON.parse(fs.readFileSync(output));
  }
  const good = run([
    { frame: 1, type: 'pause', paused: true }, change(2, 'appmgr', false),
    { frame: 3, type: 'pause', paused: false }, change(4, 'appmgr', true)
  ], 0);
  assert.equal(good.diagnostics.abiCalls.aster_appmgr_count, 3);
  assert.deepEqual(good.diagnostics.permissions, { declared: ['appmgr'], effective: ['appmgr'] });
  assert.match(run([change(0, 'net', true)], 1).error, /permission rejected.*net \(-4\)/);
  assert.match(run([{ ...change(0, 'appmgr', false), app_id: 'other' }], 1).error,
    /permission rejected.*other.*\(-6\)/);
});
