'use strict';
const disk = require('node:fs');
const path = require('node:path');
const { validAppId } = require('./package');
const { checkId, inspect, child, ensureDir } = require('./profile-storage');
const KEY_MAX = 48, VALUE_MAX = 65536;

function invalidKey() {
  throw Object.assign(Error('Invalid KV key'), { code: 'EINVAL' });
}

module.exports = {
  initStorage(profile) {
    const fs = this.storageFs, id = this.manifest.id;
    if (fs === disk) {
      checkId(id);
      fs.mkdirSync(profile, { recursive: true });
      inspect(profile, true);
    } else if (!validAppId(id)) throw Error('Invalid APP ID');
    const dir = fs === disk ? ensureDir : (parent, name) => {
      const file = path.join(parent, name);
      fs.mkdirSync(file, { recursive: true });
      return file;
    };
    this.root = dir(profile, id);
    for (const area of ['data', 'cache', 'kv']) dir(this.root, area);
    this.shared = dir(profile, 'shared');
    for (const area of ['sd', 'music']) dir(this.shared, area);
  },
  kvPath(key) {
    // Hex encodes the original bytes, including punctuation and non-UTF8 keys.
    const name = key.toString('hex'), dir = path.join(this.root, 'kv');
    if (this.storageFs === disk) {
      const profile = path.dirname(this.root);
      inspect(profile, true);
      const app = child(profile, path.basename(this.root));
      if (!app || !child(app, 'kv'))
        throw Object.assign(Error('Missing KV directory'), { code: 'ENOENT' });
      // Hex names have no case-folding collisions. Check the one file,
      // without enumerating the entire key store for every read.
      inspect(path.join(dir, name), false, true);
    }
    return path.join(dir, name);
  },
  writeKv(key, bytes) {
    const fs = this.storageFs, file = this.kvPath(key);
    // MemoryFS reserves capacity before replacing a node. A temporary
    // sibling would charge the old value twice on an equal-size update.
    if (fs !== disk) return fs.writeFileSync(file, bytes);
    const tmp = file + '.tmp';
    inspect(tmp, false, true);
    fs.writeFileSync(tmp, bytes);
    fs.renameSync(tmp, file);
  },
  installReceipt(result) {
    const bytes = Buffer.alloc(4);
    bytes.writeInt32LE(result);
    this.writeKv(Buffer.from('store.install.result'), bytes);
  },
  closeStorage(key) {
    for (const [id, entry] of this.handles) {
      if (entry.kind !== 'file' && entry.kind !== 'dir') continue;
      if (key === 'sd' && entry.area !== 'sd') continue;
      this.handles.delete(id);
      if (entry.fd !== undefined) this.storageFs.closeSync(entry.fd);
    }
  },
  storageHandlers() {
    const fs = this.storageFs;
    const checkedHandle = (h, kind) => {
      this.permission('fs');
      const entry = this.get(h, kind);
      if (entry.area === 'sd') this.permission('sd');
      return entry;
    };
    const assetEntries = rel => {
      const prefix = rel ? rel + '/' : '',
        result = new Map();
      for (const name of this.pkg.assets.keys())
        if (name.startsWith(prefix)) {
          const parts = name.slice(prefix.length).split('/');
          result.set(parts[0], parts.length > 1);
        }
      return [...result].map(([name, dir]) => ({ name, dir }));
    };
    const key = (p, n) => {
      this.permission('kv');
      if (!p) invalidKey();
      if (n === -1) {
        p >>>= 0;
        n = this.buffer().subarray(p, p + KEY_MAX + 1).indexOf(0);
      }
      if (n < 1 || n > KEY_MAX) invalidKey();
      const bytes = this.bytes(p, n);
      if (bytes.includes(0) || bytes.includes('/') || bytes.includes('\\') || bytes.includes(':') ||
          bytes.includes('..') || (n === 1 && bytes[0] === 46)) invalidKey();
      return bytes;
    };
    return {
      aster_fs_open: (p, n, flags, out) => {
        const mode = flags & 3;
        if (![1, 2, 3].includes(mode) || flags & ~0x73 || (mode === 1 && flags & 0x70)) return -1;
        this.bytes(out, 4);
        const v = this.virtual(p, n, mode !== 1);
        let value;
        if (v.area === 'assets') {
          const data = this.pkg.assets.get(v.rel);
          if (!data) return -6;
          value = { data, position: 0, mode };
        } else {
          let f =
            mode === 1
              ? fs.constants.O_RDONLY
              : mode === 2
                ? fs.constants.O_WRONLY
                : fs.constants.O_RDWR;
          if (flags & 16) f |= fs.constants.O_CREAT;
          if (flags & 32) f |= fs.constants.O_TRUNC;
          if (flags & 64) f |= fs.constants.O_APPEND;
          const fd = fs.openSync(v.path, f);
          value = {
            fd,
            mode,
            append: !!(flags & 64),
            position: flags & 64 ? fs.fstatSync(fd).size : 0
          };
        }
        this.u32(out, this.add('file', { ...value, area: v.area }, 0x04000000));
        return 0;
      },
      aster_fs_read: (h, p, n) => {
        const f = checkedHandle(h, 'file');
        if (f.mode === 2) return -4;
        const b = this.bytes(p, n);
        const count = f.data
          ? f.data.copy(
              b,
              0,
              Math.min(f.position, f.data.length),
              Math.min(f.position + n, f.data.length)
            )
          : fs.readSync(f.fd, b, 0, n, f.position);
        f.position += count;
        return count;
      },
      aster_fs_write: (h, p, n) => {
        const f = checkedHandle(h, 'file');
        if (f.mode === 1 || f.data) return -4;
        const count = fs.writeSync(f.fd, this.bytes(p, n), 0, n, f.append ? null : f.position);
        f.position = f.append ? fs.fstatSync(f.fd).size : f.position + count;
        return count;
      },
      aster_fs_seek: (h, offset, whence) => {
        const f = checkedHandle(h, 'file');
        if (whence > 2 || whence < 0) return -1;
        const base =
          whence === 0
            ? 0
            : whence === 1
              ? f.position
              : f.data
                ? f.data.length
                : fs.fstatSync(f.fd).size;
        if (base + offset < 0) return -1;
        f.position = base + offset;
        return 0;
      },
      aster_fs_close: h => {
        this.permission('fs');
        const f = this.get(h, 'file');
        if (f.fd !== undefined) fs.closeSync(f.fd);
        this.handles.delete(h);
        return 0;
      },
      aster_fs_mkdir: (p, n) => {
        const v = this.virtual(p, n, true);
        fs.mkdirSync(v.path);
        return 0;
      },
      aster_fs_unlink: (p, n) => {
        const v = this.virtual(p, n, true);
        if (!v.rel) return -4;
        if (fs.statSync(v.path).isDirectory()) fs.rmdirSync(v.path);
        else fs.unlinkSync(v.path);
        return 0;
      },
      aster_fs_stat: (p, n, out, size) => {
        const v = this.virtual(p, n);
        if (!this.struct(out, size, 24)) return -1;
        let length, directory;
        if (v.area === 'assets') {
          const b = this.pkg.assets.get(v.rel);
          directory = !b && (!v.rel || assetEntries(v.rel).length > 0);
          if (!b && !directory) return -6;
          length = b?.length || 0;
        } else {
          const st = fs.statSync(v.path);
          length = st.size;
          directory = st.isDirectory();
        }
        this.bytes(out + 8, 8).writeBigUInt64LE(BigInt(length));
        this.u32(out + 16, directory ? 1 : 0);
        return 0;
      },
      aster_fs_opendir: (p, n, out) => {
        const v = this.virtual(p, n);
        this.bytes(out, 4);
        const entries =
          v.area === 'assets'
            ? assetEntries(v.rel)
            : fs
                .readdirSync(v.path, { withFileTypes: true })
                .map(d => ({ name: d.name, dir: d.isDirectory() }));
        if (v.area === 'assets' && v.rel && !entries.length) return -6;
        this.u32(out, this.add('dir', { area: v.area, entries, index: 0 }, 0x07000000));
        return 0;
      },
      aster_fs_dir_next: (h, p, n, out) => {
        const d = checkedHandle(h, 'dir'),
          item = d.entries[d.index];
        if (!item) return 0;
        this.bytes(out, 4);
        const count = this.output(p, item.name, n, true);
        if (count < 0) return count;
        this.u32(out, item.dir ? 1 : 0);
        d.index++;
        return count;
      },
      aster_fs_closedir: h => {
        this.permission('fs');
        this.get(h, 'dir');
        this.handles.delete(h);
        return 0;
      },
      aster_kv_set: (p, n, v, len) => {
        const k = key(p, n);
        if (len < 0 || len > VALUE_MAX || (len && !v)) return -1;
        this.writeKv(k, len ? this.bytes(v, len) : Buffer.alloc(0));
        return 0;
      },
      aster_kv_get: (p, n, out, cap) => {
        const k = key(p, n);
        if (cap && (!out || !this.range(out, cap))) return -1;
        const file = this.kvPath(k), stat = fs.statSync(file);
        if (stat.isDirectory() || stat.size > 0x7fffffff) return -7;
        const want = Math.min(cap, stat.size);
        if (want) {
          const dest = this.bytes(out, want), fd = fs.openSync(file, fs.constants.O_RDONLY);
          try {
            if (fs.readSync(fd, dest, 0, want, 0) !== want) return -7;
          } finally {
            fs.closeSync(fd);
          }
        }
        return stat.size;
      },
      aster_kv_delete: (p, n) => {
        const k = key(p, n);
        try {
          fs.unlinkSync(this.kvPath(k));
        } catch (error) {
          if (error.code !== 'ENOENT') throw error;
        }
        return 0;
      }
    };
  }
};
