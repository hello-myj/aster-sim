'use strict';
const { validPermissionChange } = require('./permissions');
const FEATURES = {
  display: 0,
  touch: 1,
  mouse: 2,
  keyboard: 3,
  camera: 4,
  'audio-in': 5,
  'audio-out': 6,
  wifi: 7,
  bluetooth: 8,
  accelerometer: 9,
  gyroscope: 10,
  filesystem: 11,
  rtc: 12,
  psram: 13,
  framebuffer: 14,
  'storage.app': 11,
  network: 15,
  http: 16,
  tls: 17,
  'audio-stream': 18,
  mqtt: 19,
  websocket: 20,
  'audio-effects': 21,
  'audio-effects-memory': 22,
  'media-player': 23,
  'graphics-accel': 24,
  cli: 25
};
// Round only the accumulated time. A 60 Hz clock advances by 16, 17, 17 ms.
function replayTime(config, frame) {
  if (config.step_ms !== undefined) return frame * config.step_ms;
  return Math.floor(frame * 1000 * config.fps_den / config.fps_num);
}
function validateReplay(value, maxTouchPoints = 2) {
  const integer = (n, min, max) => Number.isSafeInteger(n) && n >= min && n <= max;
  if (!integer(maxTouchPoints, 1, 5)) throw Error('Invalid replay touch capacity');
  if (!value || value.version !== 1 || !integer(value.frames, 1, 1000000) ||
      !integer(value.seed, 0, 0xffffffff))
    throw Error('Replay requires version=1, frames and u32 seed');
  const { step_ms: step, fps_num: num, fps_den: den } = value;
  // Match the existing 1..1000 ms interval range and keep all products
  // within Number's exact integer range even at the maximum frame count.
  if (step !== undefined
    ? !integer(step, 1, 1000) || num !== undefined || den !== undefined
    : !integer(den, 1, 1000000) || !integer(num, den, 1000 * den))
    throw Error('Specify either integer step_ms (1..1000) or integer fps_num/fps_den (1..1000 Hz)');
  if (
    value.epoch_ms !== undefined &&
    !integer(value.epoch_ms, 0, 8640000000000000 - replayTime(value, value.frames))
  )
    throw Error('Invalid replay epoch_ms');
  const faults = value.faults || {};
  if (
    Object.keys(faults).some(
      k => !['storage_bytes', 'allocation_fail_at', 'missing_features'].includes(k)
    )
  )
    throw Error('Unknown replay fault');
  for (const key of ['storage_bytes', 'allocation_fail_at'])
    if (
      faults[key] !== undefined &&
      !integer(faults[key], key === 'storage_bytes' ? 0 : 1, 0x7fffffff)
    )
      throw Error('Invalid replay fault ' + key);
  if (
    faults.missing_features !== undefined &&
    (!Array.isArray(faults.missing_features) ||
      faults.missing_features.some(x => FEATURES[x] === undefined))
  )
    throw Error('Unknown missing feature');
  if (!Array.isArray(value.events) || value.events.length > 100000)
    throw Error('Replay events must be an array, max 100000');
  let prior = -1;
  for (const [index, e] of value.events.entries()) {
    if (!e || typeof e !== 'object') throw Error('Invalid replay event ' + index);
    if (!integer(e.frame, 0, value.frames - 1) || e.frame < prior)
      throw Error('Replay event frames must be ordered and inside the run');
    prior = e.frame;
    if (e.type === 'touch') {
      if (
        !integer(e.x, 0, 2047) ||
        !integer(e.y, 0, 2047) ||
        ![1, 2, 3].includes(e.action) ||
        (e.slot !== undefined && !integer(e.slot, 0, maxTouchPoints - 1))
      )
        throw Error('Invalid replay touch');
    } else if (e.type === 'key') {
      if (!integer(e.code, 1, 767) || typeof e.pressed !== 'boolean')
        throw Error('Invalid replay key');
    } else if (e.type === 'sensor') {
      if (
        !['accel', 'gyro'].some(k => e[k] !== undefined) ||
        ['accel', 'gyro'].some(
          k =>
            e[k] !== undefined &&
            (!Array.isArray(e[k]) || e[k].length !== 3 || !e[k].every(Number.isFinite))
        )
      )
        throw Error('Invalid replay sensor');
    } else if (e.type === 'sensor-noise') {
      if (!Number.isFinite(e.amplitude) || e.amplitude < 0 || e.amplitude > 1000)
        throw Error('Invalid sensor noise amplitude');
    } else if (e.type === 'pause') {
      if (typeof e.paused !== 'boolean') throw Error('Replay pause needs explicit paused state');
    } else if (e.type === 'permission') {
      if (!validPermissionChange(e.app_id, e.permission, e.granted))
        throw Error('Invalid replay permission event ' + index);
    } else throw Error('Unsupported replay input ' + e.type);
  }
  return value;
}
class Replay {
  constructor(value, maxTouchPoints) {
    this.config = validateReplay(value, maxTouchPoints);
    this.frame = 0;
    this.cursor = 0;
    this.ms = 0;
    this.rng = value.seed >>> 0;
  }
  random() {
    this.rng = (Math.imul(this.rng, 1664525) + 1013904223) >>> 0;
    return this.rng / 4294967296;
  }
  step(host) {
    this.ms = replayTime(this.config, this.frame);
    while (
      this.cursor < this.config.events.length &&
      this.config.events[this.cursor].frame === this.frame
    ) {
      let event = this.config.events[this.cursor++];
      if (event.type === 'sensor-noise')
        event = {
          type: 'sensor',
          gyro: [0, 0, 0].map(() => (this.random() * 2 - 1) * event.amplitude)
        };
      if (event.type === 'pause') host.setPaused(event.paused);
      else if (event.type === 'permission') {
        const rc = host.setPermission(event.app_id, event.permission, event.granted);
        if (rc !== 0)
          throw Error(`Replay permission rejected at frame ${this.frame}: ${event.app_id} ${event.permission} (${rc})`);
      } else host.input(event);
    }
    host.tick();
    this.frame++;
  }
}
module.exports = { Replay, validateReplay, FEATURES };
