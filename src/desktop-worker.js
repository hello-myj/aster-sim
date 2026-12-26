'use strict';
const { parentPort: threadPort, workerData: threadData } = require('node:worker_threads');
const { performance } = require('node:perf_hooks');

// Account for time spent running the APP and encoding its frame. After a long
// stall, restart at the current time instead of replaying missed deadlines.
function nextDeadline(previous, started, fps) {
  const period = 1000 / fps;
  return (started - previous >= period ? started : previous) + period;
}

function boot(port, options) {
  const fs = require('node:fs'),
    { Host } = require('./host'),
    { takeLaunch } = require('./launch'),
    { DesktopCatalog } = require('./desktop-catalog');
  let host,
    timer,
    deadline,
    finished = false;
  const registry = new DesktopCatalog(options.state),
    catalog = registry.list();
  const send = m => port.postMessage(m);
  const announce = () => send({ type: 'catalog', apps: registry.list().map(p => p.manifest) });
  function home(error) {
    if (finished) return;
    finished = true;
    clearTimeout(timer);
    try {
      host?.stop();
    } catch (e) {
      error ||= e;
    }
    announce();
    send({ type: 'home', error: error?.message });
    port.close();
  }
  function start(id, launch) {
    const pkg = catalog.find(p => p.manifest.id === id);
    if (!pkg) throw Error('APP not installed: ' + id);
    host = new Host(pkg, {
      ...options,
      launch,
      catalog,
      send,
      commitInstall: (installed, request) => {
        send({ type: 'install', phase: 'copy', id: installed.manifest.id });
        registry.commit(installed, fs.readFileSync(request.program));
        send({ type: 'install', phase: 'done', id: installed.manifest.id });
      }
    });
    send({ type: 'ready', width: host.width, height: host.height, manifest: pkg.manifest });
    host.start();
    deadline = performance.now();
    run();
  }
  function run() {
    try {
      const started = performance.now();
      host.tick();
      if (host.exitCode !== null) {
        host.stop();
        const next = host.exitCode === 0 && host.switchTo;
        if (next) {
          host.completeInstall();
          const launch = takeLaunch(host, catalog.find(p => p.manifest.id === next));
          timer = setTimeout(() => {
            if (finished) return;
            try { start(next, launch); } catch (e) { home(e); }
          }, 0);
          return;
        }
        home();
        return;
      }
      send({ type: 'heartbeat', frames: host.frame });
      deadline = nextDeadline(deadline, started, host.fps);
      timer = setTimeout(run, Math.max(1, deadline - performance.now()));
    } catch (e) {
      home(e);
    }
  }
  try {
    start(options.appId);
    port.on('message', m => {
      try {
        if (m.type === 'stop') home();
        else if (m.type === 'volume') {
          host.volume = Math.max(0, Math.min(100, m.volume | 0));
          host.send({ type: 'audio', op: 'volume', volume: host.volume });
        } else host.input(m);
      } catch (e) {
        home(e);
      }
    });
  } catch (e) {
    home(e);
  }
}
module.exports = { nextDeadline };
if (require.main === module && threadPort) boot(threadPort, threadData);
else if (require.main === module)
  process.once('message', data =>
    boot(
      {
        postMessage: m => process.send(m),
        close: () => process.disconnect(),
        on: (name, fn) => process.on(name, fn)
      },
      data
    )
  );
