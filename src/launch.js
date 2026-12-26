'use strict';
const { validSharedPath } = require('./package');
const FILE = 1, MESSAGE = 2, IME_REQUEST = 3, IME_RESULT = 4;
const decoder = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true });
const required = kind => kind === 0 ? ['appmgr'] : kind === FILE ? ['fs', 'sd']
  : kind === MESSAGE ? ['ipc'] : ['ime'];

// A grant made after revocation cannot resurrect an old handoff or reply.
function revokeLaunch(h, key) {
  if (key === 'ime') h.imeReply = null;
  if (h.options.launch && required(h.options.launch.kind).includes(key)) h.launchConsumed = true;
  if (h.outgoing && required(h.outgoing.kind).includes(key)) {
    h.outgoing = null;
    h.switchTo = null;
  }
  if (h.pendingInstall && ['kv', 'fs', 'appmgr'].includes(key)) {
    h.pendingInstall = null;
    h.switchTo = null;
  }
}

function extension(path) {
  if (!path?.startsWith('/sd/') || Buffer.byteLength(path) >= 160 ||
      !validSharedPath(path.slice(4))) return null;
  const base = path.slice(path.lastIndexOf('/') + 1);
  const dot = base.lastIndexOf('.');
  return dot > 0 && /^[a-zA-Z0-9]{1,12}$/.test(base.slice(dot + 1))
    ? base.slice(dot + 1).toLowerCase() : null;
}

function accepts(m, kind, ext) {
  if (kind === 0) return true;
  if (!required(kind).every(k => m.permissions?.includes(k))) return false;
  if (kind === FILE) return !!ext && m.file_types?.includes(ext);
  if (kind === IME_REQUEST) return m.input_method === true;
  return kind === MESSAGE || kind === IME_RESULT;
}

function launchHandlers(host, E) {
  function valid(p, n) { return p !== 0 && host.memory && host.range(p, n); }
  function decode(p, n, max = 63) {
    if (n < 1 || n > max || !valid(p, n)) return null;
    try {
      const text = decoder.decode(host.bytes(p, n));
      return text.includes('\0') ? null : text;
    } catch { return null; }
  }
  function id(p, n) {
    const s = decode(p, n);
    return s && /^[a-zA-Z0-9][a-zA-Z0-9_.-]*$/.test(s) && !s.includes('..') ? s : null;
  }
  function list(kind, ext) {
    return (host.options.catalog || []).map(p => p.manifest)
      .filter(m => m.id !== host.manifest.id && accepts(m, kind, ext) && !host.launchRestriction(m));
  }
  function permitted(kind) {
    return required(kind).every(k => host.permissions.has(k));
  }
  function handler(m, out) {
    if (!valid(out, 104)) return E.INVALID;
    if (!m) return E.MISSING;
    const dst = host.bytes(out, 104);
    dst.fill(0);
    dst.write(m.id, 0, 63);
    dst.write(m.name || m.id, 64, 39);
    return 0;
  }
  function send(kind, target, data, token = 0, limit = 0) {
    if (!target || target === host.manifest.id) return E.INVALID;
    if (host.stopped || host.switchTo || host.exitCode !== null) return E.BUSY;
    const matches = host.options.catalog?.filter(p => p.manifest.id === target) || [];
    if (matches.length > 1) return E.STATE;
    const app = matches[0];
    if (!app) return E.MISSING;
    if (kind === IME_RESULT && app !== host.imeReply?.caller) return E.STATE;
    if (!permitted(kind) || !accepts(app.manifest, kind,
        kind === FILE && extension(data.toString()))) return E.PERMISSION;
    if (host.launchRestriction(app.manifest)) return E.UNSUPPORTED;
    host.outgoing = { kind, sender: host.manifest.id, target, data: Buffer.from(data),
      token: token >>> 0, limit, recipient: app };
    if (kind === IME_REQUEST) host.outgoing.caller = host.pkg;
    host.switchTo = target;
    host.exitCode = 0;
    return 0;
  }
  return {
    aster_appmgr_start(p, n) {
      if (!permitted(0)) return E.PERMISSION;
      return send(0, id(p, n), []);
    },
    aster_launch_read(out, size) {
      if (size < 336 || !valid(out, 336)) return E.INVALID;
      const r = host.options.launch;
      if (!r || !r.kind || r.target !== host.manifest.id || host.launchConsumed || host.switchTo ||
          (r.recipient && r.recipient !== host.pkg)) return E.MISSING;
      const data = Buffer.from(r.data || []);
      if (data.length > (r.kind === MESSAGE ? 256 : 255) ||
          !permitted(r.kind) || !accepts(host.manifest, r.kind,
            r.kind === FILE && extension(data.toString()))) return E.PERMISSION;
      const dst = host.bytes(out, 336);
      dst.fill(0);
      dst.writeUInt32LE(r.kind);
      dst.writeUInt32LE(data.length, 4);
      dst.writeUInt32LE(r.token >>> 0, 8);
      dst.writeUInt32LE(r.limit >>> 0, 12);
      dst.write(r.sender, 16, 63);
      data.copy(dst, 80);
      host.launchConsumed = true;
      if (r.kind === IME_REQUEST) {
        const caller = r.caller || host.options.catalog?.find(p => p.manifest.id === r.sender);
        host.imeReply = { to: r.sender, token: r.token, limit: r.limit, caller };
      }
      return 0;
    },
    aster_file_handler(p, n, index, out) {
      if (!permitted(FILE)) return E.PERMISSION;
      const ext = extension(decode(p, n, 255));
      if (!ext || index < 0 || (p < out + 104 && out < p + n)) return E.INVALID;
      return handler(list(FILE, ext)[index], out);
    },
    aster_file_open(p, n, t, len) {
      if (!permitted(FILE)) return E.PERMISSION;
      const path = decode(p, n, 255), ext = extension(path);
      if (!ext) return E.INVALID;
      let target;
      if (!t && !len) {
        const candidates = list(FILE, ext);
        if (!candidates.length) return E.MISSING;
        if (candidates.length !== 1) return E.BUSY;
        target = candidates[0].id;
      } else target = id(t, len);
      return send(FILE, target, Buffer.from(path));
    },
    aster_ipc_send(p, n, data, bytes) {
      if (!permitted(MESSAGE)) return E.PERMISSION;
      if (bytes < 1 || bytes > 256 || !valid(data, bytes)) return E.INVALID;
      return send(MESSAGE, id(p, n), host.bytes(data, bytes));
    },
    aster_ime_list(index, out) {
      if (!permitted(IME_REQUEST)) return E.PERMISSION;
      if (index < 0) return E.INVALID;
      return handler(list(IME_REQUEST)[index], out);
    },
    aster_ime_request(p, n, token, limit) {
      if (!permitted(IME_REQUEST)) return E.PERMISSION;
      if (limit < 1 || limit > 255) return E.INVALID;
      return send(IME_REQUEST, id(p, n), [], token, limit);
    },
    aster_ime_commit(p, n) {
      if (!permitted(IME_RESULT)) return E.PERMISSION;
      const r = host.imeReply;
      if (!r) return E.STATE;
      if (n > r.limit || (n ? !decode(p, n, 255) : p)) return E.INVALID;
      const rc = send(IME_RESULT, r.to, n ? host.bytes(p, n) : [], r.token, r.limit);
      if (!rc) host.imeReply = null;
      return rc;
    }
  };
}

// Commit a handoff only after stop/destroy succeeded. A revoked permission,
// failure exit or replacement package cannot redirect previously queued data.
function takeLaunch(host, app) {
  const r = host.outgoing;
  host.outgoing = null;
  if (!r) return undefined;
  if (!host.stopComplete || host.exitCode !== 0 || app !== r.recipient ||
      !host.options.catalog?.includes(app) ||
      !required(r.kind).every(k => host.permissions.has(k))) throw Error('Launch cancelled');
  return r.kind ? r : undefined;
}

module.exports = { launchHandlers, takeLaunch, revokeLaunch };
