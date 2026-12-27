'use strict';
const fs = require('node:fs'),
  path = require('node:path'),
  crypto = require('node:crypto');
const { loadPackage, validRelative } = require('./package');
const { checkId, inspect, child, ensureDir } = require('./profile-storage');

// Only assets and explicitly confirmed private subtrees are recursive. Collect
// and validate every child before changing the index or removing anything.
function planTree(dir, plan) {
  if (!dir) return;
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const file = path.join(dir, entry.name);
    inspect(file, entry.isDirectory());
    if (entry.isDirectory()) planTree(file, plan);
    else plan.push([file, false]);
  }
  plan.push([dir, true]);
}

function planPrivate(state, id, plan, removeRoot) {
  const data = child(state, id);
  if (!data) return;
  for (const area of ['data', 'cache', 'kv']) planTree(child(data, area), plan);
  if (removeRoot) plan.push([data, true]);
}

function removePlanned(plan) {
  for (const [file, directory] of plan) {
    inspect(file, directory);
    if (!directory) fs.unlinkSync(file);
    else if (!fs.readdirSync(file).length) fs.rmdirSync(file);
  }
}

function programFiles(dir, id) {
  const manifest = child(dir, 'manifest.json', false), wasm = child(dir, 'app.wasm', false);
  if (!manifest || !wasm || JSON.parse(fs.readFileSync(manifest, 'utf8')).id !== id) return null;
  return { manifest, wasm };
}

class DesktopCatalog {
  constructor(state) {
    this.state = path.resolve(state);
    fs.mkdirSync(this.state, { recursive: true });
    inspect(this.state, true);
    this.root = ensureDir(this.state, 'installed');
    this.index = path.join(this.state, 'registry.json');
    this.entries = child(this.state, 'registry.json', false)
      ? JSON.parse(fs.readFileSync(this.index, 'utf8')) : [];
    if (!Array.isArray(this.entries)) throw Error('Invalid desktop registry');
    const ids = new Set();
    for (const entry of this.entries) {
      this.generation(entry);
      const key = entry.id.toLowerCase();
      if (ids.has(key)) throw Error('Duplicate desktop APP ID');
      ids.add(key);
    }
  }
  generation(entry) {
    checkId(entry?.id);
    if (typeof entry.generation !== 'string' || !/^[a-f0-9]{24}$/.test(entry.generation))
      throw Error('Invalid registry entry');
    return path.join(this.root, entry.id, entry.generation);
  }
  snapshot() {
    return this.list().map((pkg, i) => ({
      ...pkg.manifest, desktopGeneration: this.entries[i].generation
    }));
  }
  list() {
    return this.entries.map(e => {
      const app = child(this.root, e.id), dir = app && child(app, e.generation);
      if (!dir || !child(dir, 'manifest.json', false) || !child(dir, 'app.wasm', false))
        throw Error('Incomplete desktop generation');
      const pkg = loadPackage(path.join(dir, 'app.wasm'));
      if (pkg.manifest.id !== e.id) throw Error('Desktop manifest ID mismatch');
      const assets = child(dir, 'assets');
      if (assets) this.readAssets(assets, pkg.assets);
      return pkg;
    });
  }
  readAssets(base, assets, prefix = '', depth = 0) {
    if (!fs.existsSync(base)) return;
    if (depth > 16) throw Error('Resource depth limit');
    for (const ent of fs.readdirSync(base, { withFileTypes: true })) {
      const name = prefix + ent.name;
      if (!validRelative(name) || ent.isSymbolicLink()) throw Error('Invalid resource path');
      const file = path.join(base, ent.name);
      if (ent.isDirectory()) this.readAssets(file, assets, name + '/', depth + 1);
      else if (ent.isFile()) {
        if (assets.has(name)) throw Error('Duplicate asset');
        assets.set(name, fs.readFileSync(file));
      }
    }
  }
  commit(pkg, program, progress = () => {}) {
    const manifest = Buffer.from(JSON.stringify(pkg.manifest));
    const total =
      pkg.wasm.length +
      manifest.length +
      [...pkg.assets.values()].reduce((n, b) => n + b.length, 0);
    let done = 0;
    progress({ phase: 'copy', done, total, file: 'app.wasm' });
    const write = (file, data, name) => {
      const fd = fs.openSync(file, 'w');
      try {
        for (let offset = 0; offset < data.length; ) {
          const n = fs.writeSync(fd, data, offset, Math.min(262144, data.length - offset));
          if (!n) throw Error('Resource write stalled');
          offset += n;
          done += n;
          progress({ phase: 'copy', done, total, file: name });
        }
      } finally {
        fs.closeSync(fd);
      }
    };
    const entry = { id: pkg.manifest.id, generation: crypto.randomBytes(12).toString('hex') },
      dir = this.generation(entry);
    child(this.state, entry.id);
    ensureDir(this.root, entry.id);
    fs.mkdirSync(dir);
    fs.mkdirSync(path.join(dir, 'assets'));
    write(path.join(dir, 'app.wasm'), pkg.wasm, 'app.wasm');
    write(path.join(dir, 'manifest.json'), manifest, 'manifest.json');
    for (const [name, data] of pkg.assets) {
      if (!validRelative(name)) throw Error('Invalid asset path');
      const file = path.join(dir, 'assets', name);
      fs.mkdirSync(path.dirname(file), { recursive: true });
      write(file, data, name);
    }
    if (program?.subarray(0, 4).toString() === 'ASTP') {
      const off = program.readUInt32LE(40),
        len = program.readUInt32LE(44);
      if (len) fs.writeFileSync(path.join(dir, 'icon.bin'), program.subarray(off, off + len));
    }
    progress({ phase: 'commit', done, total, file: '' });
    const entries = this.entries.filter(e => e.id !== entry.id).concat(entry);
    this.writeIndex(entries);
    this.exportIcons();
  }
  writeIndex(entries) {
    const temp = this.index + '.' + crypto.randomBytes(12).toString('hex') + '.tmp';
    fs.writeFileSync(temp, JSON.stringify(entries), { flag: 'wx' });
    fs.renameSync(temp, this.index);
    this.entries = entries;
  }
  exportIcons() {
    for (const entry of this.entries) {
      const app = child(this.root, entry.id), generation = app && child(app, entry.generation);
      const source = generation && child(generation, 'icon.bin', false);
      if (!source) continue;
      let dir = this.state;
      for (const name of ['shared', 'sd', 'aster', 'apps', entry.id]) dir = ensureDir(dir, name);
      const dest = child(dir, 'icon.bin', false) || path.join(dir, 'icon.bin');
      fs.copyFileSync(source, dest);
    }
  }
  import(file, resources, progress = () => {}) {
    progress({ phase: 'check', file: path.basename(file) });
    const pkg = loadPackage(file);
    if (resources) {
      if (!fs.statSync(resources).isDirectory())
        throw Error('Resource directory is not a directory');
      progress({ phase: 'prepare', file: resources });
      this.readAssets(path.resolve(resources), pkg.assets);
    }
    this.commit(pkg, fs.readFileSync(file), progress);
    return pkg.manifest.id;
  }
  #checkedApp(id, generation, allowLegacy = false) {
    checkId(id);
    const current = this.entries.find(e => e.id === id);
    if (!current) throw Error('APP not installed');
    if (generation === undefined ? !allowLegacy : generation !== current.generation)
      throw Error('APP changed; confirm again');
    inspect(this.state, true);
    inspect(this.root, true);
    const app = child(this.root, id), dir = app && child(app, current.generation);
    if (!dir) throw Error('Missing desktop generation');
    const files = programFiles(dir, id);
    if (!files) throw Error('Invalid desktop generation');
    return { app, dir, files };
  }
  #checkIndex() {
    if (!child(this.state, 'registry.json', false) ||
        JSON.stringify(JSON.parse(fs.readFileSync(this.index, 'utf8'))) !== JSON.stringify(this.entries))
      throw Error('Catalog changed; confirm again');
  }
  clearData(id, { generation } = {}) {
    this.#checkedApp(id, generation);
    const plan = [];
    planPrivate(this.state, id, plan, false);
    this.#checkIndex();
    removePlanned(plan);
  }
  uninstall(id, { purgeData = false, generation } = {}) {
    if (typeof purgeData !== 'boolean') throw Error('Invalid uninstall option');
    // A legacy, unversioned request may only uninstall and keep the data.
    const current = this.#checkedApp(id, generation, !purgeData);
    const { app } = current, plan = [];
    // Updates leave old generations behind. Never delete the whole app
    // directory: other folders or files in it are not ours to remove.
    for (const name of fs.readdirSync(app)) {
      if (!/^[a-f0-9]{24}$/.test(name)) continue;
      const dir = child(app, name);
      const files = dir === current.dir ? current.files : programFiles(dir, id);
      if (!files) continue;
      planTree(child(dir, 'assets'), plan);
      const icon = child(dir, 'icon.bin', false);
      if (icon) plan.push([icon, false]);
      plan.push([files.wasm, false], [files.manifest, false], [dir, true]);
    }
    plan.push([app, true]);
    if (purgeData) planPrivate(this.state, id, plan, true);
    this.#checkIndex();
    this.writeIndex(this.entries.filter(e => e.id !== id));
    removePlanned(plan);
  }
}
module.exports = { DesktopCatalog };
