'use strict';
const fs = require('node:fs');
const path = require('node:path');
const { validAppId, validRelative } = require('./package');

// These names share the profile's root with private application directories.
const reserved = new Set(['installed', 'shared', 'audio', 'registry.json', 'registry.json.tmp']);
function checkId(id) {
  if (!validAppId(id) || !validRelative(id) || reserved.has(id.toLowerCase()))
    throw Error('Invalid desktop APP ID');
}

// Check each owned component, including case aliases on case-sensitive hosts.
// A junction or symlink must never redirect an operation into another profile.
function inspect(file, directory, optional = false) {
  const stat = fs.lstatSync(file, { throwIfNoEntry: !optional });
  if (!stat) return;
  const real = stat.isSymbolicLink() ? null : fs.realpathSync.native(file);
  if (!real || path.relative(file, real) ||
      (!directory && path.basename(file) !== path.basename(real)) ||
      (directory ? !stat.isDirectory() : !stat.isFile() || stat.nlink !== 1))
    throw Object.assign(Error('Unsafe desktop storage entry'), { code: 'EPERM' });
}
function child(parent, name, directory = true) {
  const folded = name.toLowerCase();
  const aliases = fs.readdirSync(parent).filter(n => n.toLowerCase() === folded);
  const file = path.join(parent, name);
  if (!aliases.length && !fs.lstatSync(file, { throwIfNoEntry: false })) return null;
  if (aliases.length !== 1 || aliases[0] !== name)
    throw Object.assign(Error('Ambiguous desktop storage name'), { code: 'EPERM' });
  inspect(file, directory);
  return file;
}
function ensureDir(parent, name) {
  const dir = child(parent, name);
  if (dir) return dir;
  const file = path.join(parent, name);
  fs.mkdirSync(file);
  return file;
}

module.exports = { checkId, inspect, child, ensureDir };
