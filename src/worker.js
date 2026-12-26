'use strict';
const { parentPort: threadPort, workerData: threadData } = require('node:worker_threads');
function boot(parentPort, workerData) {
  const { loadPackage, validSharedPath } = require('./package');
  const { Host } = require('./host');
  const { takeLaunch } = require('./launch');
  const fs = require('node:fs');
  const path = require('node:path');
  const { createHash } = require('node:crypto');
  const { MemoryFS } = require('./memory-fs');
  const { Replay } = require('./replay');
  const replay = workerData.replay ? new Replay(workerData.replay, workerData.maxTouchPoints) : null;
  const memoryStorage = workerData.state
    ? undefined
    : new MemoryFS(replay?.config.faults?.storage_bytes);
  let sdInputs;
  function seedSd() {
    if (!workerData.sdFiles || sdInputs) return;
    if (!memoryStorage) throw Error('SD input requires memory storage');
    sdInputs = {};
    for (const {name, file} of workerData.sdFiles) {
      if (!validSharedPath(name) || Buffer.byteLength(name) + 4 >= 160)
        throw Error('Invalid virtual SD name');
      const stat = fs.statSync(file);
      if (!stat.isFile()) throw Error('SD input must be a regular file');
      memoryStorage.reserve(null, stat.size);
      const target = path.join(host.shared, 'sd', name);
      if (memoryStorage.existsSync(target)) throw Error('Duplicate virtual SD entry');
      memoryStorage.mkdirSync(path.dirname(target), { recursive: true });
      const bytes = fs.readFileSync(file);
      memoryStorage.writeFileSync(target, bytes);
      sdInputs['/sd/' + name] = createHash('sha256').update(bytes).digest('hex');
    }
  }
  let host,
    timeout,
    activePkg,
    finished = false;
  function send(msg) {
    parentPort.postMessage(msg);
  }
  function finish(error) {
    if (finished) return;
    finished = true;
    clearTimeout(timeout);
    const diagnostics = host?.diagnostics() || {
      appId: activePkg?.manifest.id,
      appVersion: activePkg?.manifest.version,
      abiTarget: activePkg?.manifest.abi?.target,
      phase: 'load'
    };
    const state = host?.stateDigest();
    try {
      host?.stop();
    } catch (e) {
      error ||= e;
    }
    if (workerData.screenshot && host) {
      try {
        fs.writeFileSync(workerData.screenshot, host.screen.toBuffer('image/png'));
      } catch (e) {
        error ||= e;
      }
    }
    send({
      type: 'done',
      error: error?.stack,
      code: error ? 1 : host?.exitCode || 0,
      frames: host?.frame,
      presents: host?.presentCount,
      diagnostics,
      state,
      replay: replay
        ? { steps: replay.frame, seed: replay.config.seed,
            ...(replay.config.step_ms !== undefined
              ? { stepMs: replay.config.step_ms }
              : { fpsNum: replay.config.fps_num, fpsDen: replay.config.fps_den }) }
        : null
    });
    parentPort.close();
  }
  function run() {
    try {
      if (replay) replay.step(host);
      else host.tick();
      if (host.exitCode !== null && host.switchTo) {
        host.stop();
        if (!host.switchTo || host.exitCode !== 0) return finish();
        host.completeInstall();
        const app = host.options.catalog.find(x => x.manifest.id === host.switchTo);
        if (!app) throw Error('Missing handoff target');
        const launch = takeLaunch(host, app);
        timeout = setTimeout(() => {
          if (finished) return;
          try { start(app, launch); } catch (e) { finish(e); }
        }, 0);
        return;
      }
      if (
        host.exitCode !== null ||
        (workerData.frames && (replay ? replay.frame : host.frame) >= workerData.frames)
      ) {
        finish();
        return;
      }
      send({
        type: 'heartbeat',
        frames: host.frame,
        paused: host.paused,
        diagnostics: host.diagnostics()
      });
      timeout = setTimeout(run, replay ? 0 : 1000 / host.fps);
    } catch (e) {
      finish(e);
    }
  }
  function start(pkg, launch) {
    activePkg = pkg;
    const fault = replay?.config.faults || {};
    host = new Host(pkg, {
      ...workerData,
      launch,
      rgb565Frames: false, // Browser and CLI consumers expect PNG frames.
      memoryStorage,
      catalog,
      send,
      clock: replay ? () => replay.ms : undefined,
      epochMs: replay?.config.epoch_ms,
      missingFeatures: [...(workerData.missingFeatures || []), ...(fault.missing_features || [])],
      allocationFailAt: fault.allocation_fail_at
    });
    seedSd();
    host.start();
    send({
      type: 'ready',
      sdInputs,
      maxTouchPoints: host.maxTouchPoints,
      width: host.width,
      height: host.height,
      manifest: host.manifest,
      hasAot: pkg.hasAot,
      features: [...host.features],
      apis: host.apiNames
    });
    run();
  }
  let catalog;
  try {
    catalog = workerData.files.map(file => loadPackage(file, workerData));
    if (new Set(catalog.map(p => p.manifest.id)).size !== catalog.length)
      throw Error('Duplicate application ID in catalog');
    start(catalog[0]);
    parentPort.on('message', msg => {
      try {
        if (msg.type === 'stop') finish();
        else if (replay) return;
        else if (msg.type === 'reset') {
          clearTimeout(timeout);
          host.stop();
          start(catalog[0]);
        } else host.input(msg);
      } catch (e) {
        finish(e);
      }
    });
  } catch (e) {
    finish(e);
  }
}
if (threadPort) boot(threadPort, threadData);
else
  process.once('message', data =>
    boot(
      {
        postMessage: message => process.send(message),
        close: () => process.disconnect(),
        on: (event, handler) => process.on(event, handler)
      },
      data
    )
  );
