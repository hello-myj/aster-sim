'use strict';
const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawnSync } = require('node:child_process');
const test = require('node:test');
const { parse } = require('../src/cli');
const { packageFixture } = require('./fixtures');

test('CLI selects the desktop board independently of the requested resolution', () => {
  const p4 = parse(['app.ast', '--profile', 'osptek-p4']);
  assert.deepEqual([p4.width, p4.height, p4.maxTouchPoints], [480, 480, 5]);
  assert.equal(p4.deviceProfile.board, 'osptek-p4-st7102');
  assert.equal(p4.deviceProfile.soc, 'esp32p4');
  assert.deepEqual(p4.missingFeatures, ['accelerometer', 'gyroscope']);
  const s3 = parse(['--profile', 'lckfb-s3', 'app.ast']);
  assert.deepEqual([s3.width, s3.height, s3.maxTouchPoints], [240, 320, 2]);
  assert.equal(s3.deviceProfile.arch, 1);
  const s31 = parse(['app.ast', '--profile', 'fakepod-s31']);
  assert.deepEqual([s31.width, s31.height, s31.maxTouchPoints], [460, 460, 1]);
  const waveshare = parse(['app.ast', '--profile', 'waveshare-35b']);
  assert.deepEqual([waveshare.width, waveshare.height, waveshare.maxTouchPoints], [320, 480, 2]);
  assert.equal(parse(['--resolution', '320x200', '--profile', 'osptek-p4', 'app.ast']).width, 320);
  const plain = parse(['app.ast']);
  assert.equal(plain.width, 240);
  assert.equal(plain.deviceProfile, undefined);
  for (const key of ['bad', '__proto__', 'constructor'])
    assert.throws(() => parse(['app.ast', '--profile', key]), /profile/);
});

test('virtual SD inputs cannot target a persistent or reserved directory', () => {
  const seed = (...pairs) => parse(['x.ast', ...pairs.flatMap(p => ['--sd-file', p])]);
  for (const pair of ['x', 'x=', '=x', 'aster/key=x', 'a/../b=x', '/root=x', 'C:\\dir=x',
                      'AStEr=x', 'a//b=x', 'a'.repeat(156) + '=x'])
    assert.throws(() => seed(pair), /--sd-file/);
  assert.throws(() => seed('d/a=x', 'D/A=y'), /Duplicate/);
  assert.throws(() => parse(['x.ast', '--sd-file', 'd=x', '--state', 'state']), /memory only/);
  assert.equal(seed('d/a=x=y').sdFiles[0].file, path.resolve('x=y'));
});

test('headless replay seeds a private copy, records input digests and checks touch capacity', t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'aster-cli-sd-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const app = path.join(dir, 'test.ast'), input = path.join(dir, 'input.bin');
  const replay = path.join(dir, 'replay.json'), report = path.join(dir, 'report.json');
  fs.writeFileSync(app, packageFixture());
  const data = Buffer.from([9, 0, 12]);
  fs.writeFileSync(input, data);
  const scenario = { version: 1, frames: 2, step_ms: 16, seed: 17,
    events: [{ frame: 0, type: 'touch', action: 1, x: 20, y: 20, slot: 4 }] };
  fs.writeFileSync(replay, JSON.stringify(scenario));
  assert.throws(() => parse([app, '--profile', 'lckfb-s3', '--replay', replay]), /touch/);
  const run = () => spawnSync(process.execPath, [path.resolve(__dirname, '../src/cli.js'), app,
    '--profile', 'osptek-p4', '--sd-file', 'cards/游戏.bin=' + input, '--replay', replay,
    '--diagnostics', report], { encoding: 'utf8', timeout: 15000 });
  const result = run();
  assert.equal(result.status, 0, result.stderr);
  const info = JSON.parse(fs.readFileSync(report));
  assert.equal(info.profile, 'osptek-p4');
  assert.equal(info.sdInputs['/sd/cards/游戏.bin'], crypto.createHash('sha256').update(data).digest('hex'));
  assert(!JSON.stringify(info.sdInputs).includes(input));
  assert.equal(info.replay.steps, 2);
  assert.deepEqual(fs.readFileSync(input), data);
  fs.writeFileSync(replay, JSON.stringify({...scenario, faults: {storage_bytes: 1}}));
  const failed = run();
  assert.equal(failed.status, 1, failed.stderr);
  assert.match(failed.stderr, /ENOSPC/);
  assert.deepEqual(fs.readFileSync(input), data);
});
