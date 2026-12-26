'use strict';
// Model the SDK's protocol wrappers in tests. The host only sees the six
// network service operations, with their normal guest-memory descriptors.
const { PROTO, OP } = require('../src/net');
const { serviceApi } = require('./fixtures');
const SCRATCH = 64000;

function netFixture(host) {
  const api = serviceApi(host);
  const word = offset => host.u32(SCRATCH + offset);
  function put(p, size, ...words) {
    host.bytes(p, size).fill(0);
    [size, 1, ...words].forEach((v, i) => host.u32(p + 4 * i, v));
  }
  function open(size, proto, flags, timeout, port, address, len, ...extra) {
    put(SCRATCH, size, proto, flags, timeout, port, address, len, 0, 0, ...extra);
    return api.aster_net_open(SCRATCH, size);
  }
  function io(h, op, flags, port, name, len, data, cap, aux = 0) {
    put(SCRATCH, 56, flags, port, name, len, data, cap, 0, aux);
    return api.aster_net_io(h, op, SCRATCH, 56);
  }
  function status(size, offsets, wireSize = 72) {
    return (h, p, n) => {
      if ((n >>> 0) < size) return -1;
      const rc = api.aster_net_status(h, SCRATCH, wireSize);
      if (rc) return rc;
      put(p, size, ...offsets.map(at => at ? word(at) : 0));
      return 0;
    };
  }
  const calls = {
    aster_network_get_info: api.aster_net_info,
    aster_network_open: (kind, p, n, port, ms) => open(40, kind, 0, ms, port, p, n),
    aster_network_send: (h, p, n, hp, hn, port) => io(h, OP.SEND, 0, port, hp, hn, p, n),
    aster_network_recv: (h, p, cap, out, size) => {
      if ((size >>> 0) < 32 || !host.range(out, 32) || (cap && !host.range(p, cap >>> 0)) ||
          (cap && (p >>> 0) < (out >>> 0) + 32 && (out >>> 0) < (p >>> 0) + (cap >>> 0))) return -1;
      const rc = io(h, OP.RECV, 0, 0, 0, 0, p, cap);
      put(out, 32, word(32), word(12), word(40), word(44), word(48), word(52));
      return rc;
    },
    aster_network_status: status(56, [40, 16, 44, 20, 28, 32, 48, 52, 56, 60, 64, 68]),
    aster_http_request: (method, u, un, hp, hn, bp, bn, timeout, limit) =>
      open(64, PROTO.HTTP, 0, timeout, 0, u, un, method, limit, hp, hn, bp, bn),
    aster_http_status: status(56, [16, 40, 20, 44, 32, 48, 24, 0, 56, 60, 64, 68]),
    aster_http_read: (h, p, n) => io(h, OP.RECV, 0, 0, 0, 0, p, n),
    aster_http_header: (h, np, nl, index, p, n, req) => {
      if (n && (req >>> 0) < (p >>> 0) + (n >>> 0) && (p >>> 0) < (req >>> 0) + 4) return -1;
      const rc = io(h, OP.HEADER, 0, 0, np, nl, p, n, index);
      if (rc >= 0 || rc === -20) host.u32(req, word(32));
      return rc;
    },
    aster_mqtt_connect: (p, size) => {
      const gate = host.mqtt.gate();
      if (gate) return gate;
      if ((size >>> 0) < 80) return -1;
      const v = host.bytes(p, 80);
      const fields = [8, 16, 12, 32, 36, 20, 24, 40, 44, 48, 52, 56, 60, 64, 68, 72, 76];
      return open(88, PROTO.MQTT, ...fields.map(at => v.readUInt32LE(at)));
    },
    aster_mqtt_status: status(64, [16, 20, 40, 28, 32, 44, 48, 52, 56, 60, 64, 24, 68]),
    aster_mqtt_publish: (h, p, n, d, len, qos, retain) =>
      io(h, OP.SEND, (qos & 3) | ((retain & 1) << 2), 0, p, n, d, len),
    aster_mqtt_subscribe: (h, p, n, qos) => io(h, OP.SUBSCRIBE, qos & 3, 0, p, n, 0, 0),
    aster_mqtt_unsubscribe: (h, p, n) => io(h, OP.UNSUBSCRIBE, 0, 0, p, n, 0, 0),
    aster_mqtt_operation: (h, seq, p) => {
      const rc = io(h, OP.OPERATION, 0, 0, 0, 0, 0, 0, seq);
      if (!rc) host.u32(p, word(32));
      return rc;
    },
    aster_mqtt_recv: (h, p, size) => {
      if ((size >>> 0) < 1176) return -1;
      const rc = io(h, OP.RECV, 0, 0, p + 24, 128, p + 152, 1024);
      if (rc) return rc;
      [1176, 1, word(32), word(12), word(8) & 3, (word(8) >> 2) & 3]
        .forEach((v, i) => host.u32(p + i * 4, v));
      return 0;
    },
    aster_ws_connect: (p, n, t) => open(40, PROTO.WS, 0, t, 0, p, n),
    aster_ws_connect_with_headers: (p, n, hp, hn, t) =>
      open(48, PROTO.WS, 1, t, 0, p, n, hp, hn),
    aster_ws_status: status(48, [16, 20, 32, 28, 40, 44, 24, 48], 56),
    aster_ws_send: (h, op, p, n) => io(h, OP.SEND, (op & 255) << 8, 0, 0, 0, p, n),
    aster_ws_recv: (h, p, size) => {
      if ((size >>> 0) < 4124) return -1;
      const rc = io(h, OP.RECV, 0, 0, 0, 0, p + 28, 4096);
      if (rc) return rc;
      host.bytes(p, 28).fill(0);
      [4124, 1, (word(8) >> 8) & 255, word(32)].forEach((v, i) => host.u32(p + i * 4, v));
      return 0;
    }
  };
  for (const name of ['network', 'http', 'mqtt', 'ws'])
    for (const method of ['cancel', 'close'])
      calls[`aster_${name}_${method}`] = h => {
        const proto = host.netabi.resolve(h)?.proto;
        if (name === 'network' ? !proto || proto > PROTO.UDP : proto !== PROTO[name.toUpperCase()])
          return -10;
        return api[`aster_net_${method}`](h);
      };
  return Object.fromEntries(Object.entries(calls).map(([key, fn]) => [key, (...args) => {
    try {
      return fn(...args);
    } catch (error) {
      if (error.code === 'EINVAL') return -1;
      throw error;
    }
  }]));
}

module.exports = { netFixture };
