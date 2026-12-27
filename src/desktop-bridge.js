'use strict';
// Private line protocol for the native Python desktop. No HTTP/browser server.
const fs = require('node:fs'),
  path = require('node:path'),
  readline = require('node:readline');
const { DesktopCatalog } = require('./desktop-catalog'),
  { createRuntimeWorker } = require('./worker-transport'),
  { stopWorker } = require('./worker-stop');
let worker,
  options,
  registry,
  last = 0,
  stopping,
  quitting = false;
const send = m =>
  process.stdout.write(
    JSON.stringify({ ...m, ...(options ? { state: options.state } : {}) }) + '\n'
  );
const announce = () => {
  registry = new DesktopCatalog(options.state);
  send({ type: 'catalog', apps: registry.snapshot() });
};
async function stopCurrent(graceful = false) {
  if (stopping) return stopping;
  const old = worker;
  worker = null;
  if (old) {
    stopping = stopWorker(old, graceful);
    try { await stopping; } finally { stopping = null; }
  }
}
async function home() {
  await stopCurrent();
  send({ type: 'audio', op: 'stop' });
  if (registry) announce();
  send({ type: 'home' });
}
function start(id) {
  if (worker) throw Error('Stop the active APP before starting another');
  last = Date.now();
  const current = createRuntimeWorker(path.join(__dirname, 'desktop-worker.js'), {
    workerData: { ...options, appId: id }
  });
  worker = current;
  current.on('message', m => {
    if (worker !== current) return;
    last = Date.now();
    if (Buffer.isBuffer(m.data) || m.data instanceof Uint8Array)
      m.data = Buffer.from(m.data).toString('base64');
    if (m.type === 'home') {
      stopCurrent(true).catch(() => {});
    }
    if (m.type !== 'heartbeat') send(m);
  });
  current.on('error', e => {
    if (worker === current) {
      send({ type: 'error', message: e.message });
      home();
    }
  });
  current.on('exit', code => {
    if (worker === current) {
      worker = null;
      send({ type: 'home', error: code ? 'APP process exited ' + code : undefined });
    }
  });
}
let serial = Promise.resolve();
readline.createInterface({ input: process.stdin }).on('line', line => {
  serial = serial
    .then(async () => {
      if (line.length > 16384) throw Error('Command too large');
      const m = JSON.parse(line);
      if (m.type === 'configure') {
        let next, apps;
        try {
          // Validate the candidate before disturbing the current session.
          const same = options && path.resolve(options.state) === path.resolve(m.options.state);
          next = new DesktopCatalog(m.options.state);
          apps = next.snapshot();
          if (!same) next.exportIcons();
          await stopCurrent();
        } catch (error) {
          if (!m.request) throw error;
          send({ type: 'configure-failed', request: m.request, message: error.message });
          return;
        }
        options = m.options;
        registry = next;
        if (m.request) send({ type: 'configured', request: m.request });
        send({ type: 'audio', op: 'stop' });
        send({ type: 'catalog', apps });
        send({ type: 'home' });
      } else if (m.type === 'import') {
        try {
          if (worker || stopping) throw Error('Return home before importing');
          const id = registry.import(m.file, m.resources, p =>
            send({ type: 'install', request: m.request, ...p })
          );
          announce();
          send({ type: 'imported', id, request: m.request });
        } catch (e) {
          send({ type: 'import-failed', request: m.request, message: e.message });
        }
      } else if (m.type === 'clear-data' || m.type === 'uninstall') {
        if (worker || stopping) throw Error('Return home before managing APP data');
        const clearOnly = m.type === 'clear-data';
        registry = new DesktopCatalog(options.state);
        try {
          if (clearOnly) registry.clearData(m.id, { generation: m.generation });
          else registry.uninstall(m.id, { purgeData: m.purgeData, generation: m.generation });
        } catch (e) {
          // A stale confirmation must not leave the same obsolete catalog on screen.
          announce();
          throw e;
        }
        if (clearOnly) send({ type: 'data-cleared', id: m.id });
        else {
          announce();
          send({ type: 'uninstalled', id: m.id, purgeData: m.purgeData === true });
        }
      } else if (m.type === 'start') {
        if (stopping) await stopping;
        start(m.id);
      } else if (m.type === 'home') await home();
      else if (m.type === 'quit') {
        quitting = true;
        await stopCurrent();
        process.exit(0);
      } else if (worker) worker.postMessage(m);
    })
    .catch(e => send({ type: 'error', message: e.message }));
});
const watchdog = setInterval(() => {
  if (worker && Date.now() - last > 10000) {
    send({ type: 'error', message: 'APP callback timed out; returned home' });
    home();
  }
}, 500);
process.stdin.on('end', async () => {
  await serial;
  if (quitting) return;
  quitting = true;
  clearInterval(watchdog);
  await stopCurrent();
  process.exit(0);
});
