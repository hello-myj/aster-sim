'use strict';
/* Network service operations over the protocol objects. Public handles
 * carry a generation so a closed id cannot be reused. */
function trap(fn) {
  try {
    return fn();
  } catch (e) {
    return e && e.code === 'EINVAL' ? -1 : -7;
  }
}
const PROTO = { TCP: 1, UDP: 2, HTTP: 3, MQTT: 4, WS: 5 };
const OP = { SEND: 1, RECV: 2, HEADER: 3, SUBSCRIBE: 4, UNSUBSCRIBE: 5, OPERATION: 6 };
const OPEN = 40,
  HTTP_TAIL = 24,
  MQTT_TAIL = 48,
  IO = 56,
  STATUS = 40;
function u32(buf, at, v) {
  if (v === undefined) return buf.readUInt32LE(at);
  buf.writeUInt32LE(v >>> 0, at);
}
class NetAbi {
  constructor(host) {
    this.host = host;
    this.slots = [];
    const orig = host.netEvent.bind(host);
    host.netEventRaw = orig;
    host.netEvent = (handle, kind, state) => {
      const pub = this.slots.find(s => s.live && s.proto === kind && s.internal === handle >>> 0);
      if (pub) orig(pub.handle, kind, state);
    };
  }
  gate() {
    return this.host.network.gate();
  }
  adopt(proto, internal) {
    if (internal <= 0) return internal;
    if (this.slots.filter(s => s.live).length >= 4) {
      this.rawClose(proto, internal);
      return -11;
    }
    this.slots.push({ live: true, handle: internal >>> 0, proto, internal: internal >>> 0 });
    return internal;
  }
  resolve(handle) {
    return this.slots.find(s => s.live && s.handle === handle >>> 0) || null;
  }
  rawClose(proto, internal) {
    const h = internal >>> 0;
    if (proto === PROTO.TCP || proto === PROTO.UDP)
      return this.host.network.close(this.host.network.slots.get(h));
    if (proto === PROTO.HTTP) return this.host.http.close(this.host.http.slots.get(h));
    if (proto === PROTO.MQTT) return this.host.mqtt.close(this.host.mqtt.slots.get(h));
    if (proto === PROTO.WS) return this.host.ws.close(this.host.ws.slots.get(h));
    return -3;
  }
  info(off, size) {
    return trap(() => this.host.network.info(off, size));
  }
  open(off, size) {
    if (this.gate()) return this.gate();
    off >>>= 0;
    size >>>= 0;
    if (size < OPEN || !this.host.range(off, size)) return -1;
    const b = this.host.bytes(off, size);
    const hdr = [0, 1, 2, 3, 4, 5, 6, 7, 8, 9].map(i => u32(b, i * 4));
    if (hdr[0] !== size || hdr[1] !== 1 || hdr[8] || hdr[9]) return -1;
    const proto = hdr[2],
      flags = hdr[3],
      timeout = hdr[4],
      port = hdr[5],
      tOff = hdr[6],
      tLen = hdr[7];
    let internal = -3,
      expect = OPEN;
    if (proto === PROTO.HTTP) expect += HTTP_TAIL;
    else if (proto === PROTO.MQTT) expect += MQTT_TAIL;
    else if (proto === PROTO.WS && flags === 1) expect += 8;
    else if (proto !== PROTO.TCP && proto !== PROTO.UDP && proto !== PROTO.WS) return -3;
    if (size !== expect) return -1;
    if (proto === PROTO.TCP || proto === PROTO.UDP) {
      if (flags) return -1;
      internal = trap(() => this.host.network.open(proto, tOff, tLen, port, timeout));
    } else if (proto === PROTO.WS) {
      if (flags > 1 || port) return -1;
      const ho = flags ? u32(b, 40) : 0, hn = flags ? u32(b, 44) : 0;
      if (flags && (!ho || !hn || hn > 768 || !this.host.range(ho, hn))) return -1;
      internal = this.host.ws.connect(tOff, tLen, timeout, ho, hn);
    } else if (proto === PROTO.HTTP) {
      if (flags || port) return -1;
      const method = u32(b, 40),
        limit = u32(b, 44),
        ho = u32(b, 48),
        hn = u32(b, 52),
        bo = u32(b, 56),
        bn = u32(b, 60);
      internal = this.host.http.request(method, tOff, tLen, ho, hn, bo, bn, timeout, limit);
    } else {
      const opt = Buffer.alloc(80);
      opt.writeUInt32LE(80, 0);
      opt.writeUInt32LE(1, 4);
      opt.writeUInt32LE(flags, 8);
      opt.writeUInt32LE(port, 12);
      opt.writeUInt32LE(timeout, 16);
      opt.writeUInt32LE(u32(b, 40), 20);
      opt.writeUInt32LE(u32(b, 44), 24);
      opt.writeUInt32LE(tOff, 32);
      opt.writeUInt32LE(tLen, 36);
      // Copy client, user, password, will topic and will payload spans.
      b.copy(opt, 40, 48, 88);
      const at = this.host.memory.buffer.byteLength - 96;
      if (off + size > at) return -1;
      opt.copy(this.host.bytes(at, 80));
      internal = this.host.mqtt.connect(at, 80);
    }
    return this.adopt(proto, internal);
  }
  status(handle, off, size) {
    if (this.gate()) return this.gate();
    const slot = this.resolve(handle);
    if (!slot) return -10;
    off >>>= 0;
    size >>>= 0;
    const need = slot.proto === PROTO.WS ? STATUS + 16 : STATUS + 32;
    if (size < need || !this.host.range(off, need)) return -1;
    const scratch = this.host.memory.buffer.byteLength - 160;
    if (off + need > scratch) return -1;
    let rc = 0;
    if (slot.proto === PROTO.TCP || slot.proto === PROTO.UDP)
      rc = this.host.network.status(slot.internal, scratch, 56);
    else if (slot.proto === PROTO.HTTP) rc = this.host.http.status(slot.internal, scratch, 56);
    else if (slot.proto === PROTO.MQTT) rc = this.host.mqtt.status(slot.internal, scratch, 64);
    else rc = this.host.ws.status(slot.internal, scratch, 48);
    if (rc) return rc;
    const s = this.host.bytes(scratch, 80),
      out = this.host.bytes(off, need);
    out.fill(0);
    u32(out, 0, need);
    u32(out, 4, 1);
    u32(out, 8, slot.proto);
    if (slot.proto === PROTO.TCP || slot.proto === PROTO.UDP) {
      const state = u32(s, 12);
      u32(out, 12, state >= 6 ? 4 : state >= 4 ? 2 : 1);
      u32(out, 16, state);
      u32(out, 20, u32(s, 20));
      u32(out, 28, u32(s, 24));
      u32(out, 32, u32(s, 28));
      u32(out, 40, u32(s, 8));
      u32(out, 44, u32(s, 16));
      u32(out, 48, u32(s, 32));
      u32(out, 52, u32(s, 36));
      s.copy(out, 56, 40, 56);
    } else if (slot.proto === PROTO.HTTP) {
      const state = u32(s, 8);
      u32(out, 12, state >= 6 ? 4 : state >= 4 ? 2 : 1);
      u32(out, 16, state);
      u32(out, 20, u32(s, 16));
      u32(out, 24, u32(s, 32));
      u32(out, 32, u32(s, 24));
      u32(out, 40, u32(s, 12));
      u32(out, 44, u32(s, 20));
      u32(out, 48, u32(s, 28));
      s.copy(out, 56, 40, 56);
    } else if (slot.proto === PROTO.MQTT) {
      const state = u32(s, 8);
      u32(out, 12, state === 4 ? 2 : state >= 6 ? 4 : 1);
      u32(out, 16, state);
      u32(out, 20, u32(s, 12));
      u32(out, 24, u32(s, 52));
      u32(out, 28, u32(s, 16));
      u32(out, 32, u32(s, 20));
      [
        u32(s, 16),
        u32(s, 28),
        u32(s, 32),
        u32(s, 36),
        u32(s, 40),
        u32(s, 44),
        u32(s, 48),
        u32(s, 56)
      ].forEach((v, i) => u32(out, 40 + i * 4, v));
    } else {
      const state = u32(s, 8);
      u32(out, 12, state >= 6 ? 4 : state === 5 ? 3 : state >= 4 ? 2 : 1);
      u32(out, 16, state);
      u32(out, 20, u32(s, 12));
      u32(out, 24, u32(s, 32));
      u32(out, 28, u32(s, 20));
      u32(out, 32, u32(s, 16));
      u32(out, 40, u32(s, 24));
      u32(out, 44, u32(s, 28));
      u32(out, 48, u32(s, 36));
    }
    return 0;
  }
  io(handle, op, off, size) {
    if (this.gate()) return this.gate();
    const slot = this.resolve(handle);
    if (!slot) return -10;
    off >>>= 0;
    size >>>= 0;
    op >>>= 0;
    if (size < IO || !this.host.range(off, IO)) return -1;
    const b = Buffer.from(this.host.bytes(off, IO));
    if (u32(b, 0) < IO || u32(b, 4) !== 1) return -1;
    const flags = u32(b, 8),
      port = u32(b, 12),
      no = u32(b, 16),
      nl = u32(b, 20),
      dOff = u32(b, 24),
      dLen = u32(b, 28),
      aux = u32(b, 36);
    const h = slot.internal;
    if (slot.proto === PROTO.TCP || slot.proto === PROTO.UDP) {
      if (op === OP.SEND) return trap(() => this.host.network.send(h, dOff, dLen, no, nl, port));
      if (op !== OP.RECV) return -3;
      const pkt = this.host.memory.buffer.byteLength - 48;
      if (off < pkt + 32 && pkt < off + IO) return -1;
      const rc = trap(() => this.host.network.recv(h, dOff, dLen, pkt, 32));
      const p = this.host.bytes(pkt, 32),
        io = this.host.bytes(off, IO);
      u32(io, 32, u32(p, 8));
      u32(io, 12, u32(p, 12));
      p.copy(io, 40, 16, 32);
      return rc;
    }
    if (slot.proto === PROTO.HTTP) {
      if (op === OP.RECV) return this.host.http.read(h, dOff, dLen);
      if (op !== OP.HEADER) return -3;
      return this.host.http.header(h, no, nl, aux, dOff, dLen, off + 32);
    }
    if (slot.proto === PROTO.MQTT) {
      const qos = flags & 3,
        retain = (flags >> 2) & 1;
      if (op === OP.SEND) return this.host.mqtt.publish(h, no, nl, dOff, dLen, qos, retain);
      if (op === OP.SUBSCRIBE) return this.host.mqtt.subscribe(h, no, nl, qos, false);
      if (op === OP.UNSUBSCRIBE) return this.host.mqtt.subscribe(h, no, nl, 0, true);
      if (op === OP.OPERATION) return this.host.mqtt.operation(h, aux, off + 32);
      if (op !== OP.RECV) return -3;
      if (no < 24) return -1;
      const rc = this.host.mqtt.recv(h, no - 24, 1176);
      if (rc) return rc;
      const m = this.host.bytes(no - 24, 24),
        io = this.host.bytes(off, IO);
      u32(io, 32, u32(m, 8));
      u32(io, 12, u32(m, 12));
      u32(io, 8, (u32(m, 16) & 3) | ((u32(m, 20) & 1) << 2) | ((u32(m, 20) & 2) << 2));
      return 0;
    }
    if (op === OP.SEND) return this.host.ws.send(h, (flags >> 8) & 0xff, dOff, dLen);
    if (op !== OP.RECV) return -3;
    if (dOff < 28) return -1;
    const rc = this.host.ws.recv(h, dOff - 28, 4124);
    if (rc) return rc;
    const m = this.host.bytes(dOff - 28, 16),
      io = this.host.bytes(off, IO);
    u32(io, 32, u32(m, 12));
    u32(io, 8, (u32(io, 8) & 0xff) | ((u32(m, 8) & 0xff) << 8));
    return 0;
  }
  cancel(handle) {
    if (this.gate()) return this.gate();
    const slot = this.resolve(handle);
    if (!slot) return -10;
    if (slot.proto <= PROTO.UDP) return this.host.network.cancel(slot.internal);
    if (slot.proto === PROTO.HTTP) return this.host.http.cancel(slot.internal);
    if (slot.proto === PROTO.MQTT) return this.host.mqtt.cancel(slot.internal);
    return this.host.ws.cancel(slot.internal);
  }
  close(handle) {
    if (this.gate()) return this.gate();
    const slot = this.resolve(handle);
    if (!slot) return -10;
    const rc = this.rawClose(slot.proto, slot.internal);
    if (!rc) slot.live = false;
    return rc;
  }
  handlers() {
    const raw = {
      aster_net_info: (o, n) => this.info(o, n),
      aster_net_open: (o, n) => this.open(o, n),
      aster_net_io: (h, op, o, n) => this.io(h, op, o, n),
      aster_net_status: (h, o, n) => this.status(h, o, n),
      aster_net_cancel: h => this.cancel(h),
      aster_net_close: h => this.close(h)
    };
    return Object.fromEntries(
      Object.entries(raw).map(([k, fn]) => [k, (...args) => trap(() => fn(...args))])
    );
  }
}
module.exports = { NetAbi, PROTO, OP };
