import { describe, expect, it } from 'vitest';
import { cmdSchema, eventSchema, telemetrySchema } from './mqtt.js';
import { rangeKm } from './fleet.js';

const msg = {
  v: 1, id: 'EV-07', t: 1765000000000, lat: 28.66, lon: 77.35, hdg: 90, spd: 32, soc: 31, tp: 40.8,
  mt: [40, 41, 40.5, 42, 43.4, 41, 40, 39.5, 40, 41, 40, 40.2], kw: 6.1, volt: 330.2, odo: 41234.5, ts: 1,
};

describe('MQTT schemas', () => {
  it('accepts a valid telemetry message', () => {
    expect(telemetrySchema.parse(msg)).toEqual(msg);
  });
  it('rejects 11 module temperatures, unknown fields and bad van ids', () => {
    expect(telemetrySchema.safeParse({ ...msg, mt: msg.mt.slice(1) }).success).toBe(false);
    expect(telemetrySchema.safeParse({ ...msg, extra: 1 }).success).toBe(false);
    expect(telemetrySchema.safeParse({ ...msg, id: 'VAN-7' }).success).toBe(false);
    expect(telemetrySchema.safeParse({ ...msg, soc: 120 }).success).toBe(false);
  });
  it('telemetry ranges follow requirements §4: the area ± 0.01°, speed ≤ 120, temperatures −10…90, voltage ≤ 500', () => {
    for (const bad of [{ lat: 28.59 }, { lat: 28.691 }, { lon: 77.314 }, { lon: 77.451 }, { spd: 121 }, { tp: 91 }, { tp: -11 }, { volt: 501 }, { mt: [...msg.mt.slice(1), 90.5] }]) {
      expect(telemetrySchema.safeParse({ ...msg, ...bad }).success, JSON.stringify(bad)).toBe(false);
    }
    for (const ok of [{ lat: 28.596 }, { lon: 77.449 }, { spd: 120 }, { tp: 90 }, { tp: -10 }, { volt: 500 }]) {
      expect(telemetrySchema.safeParse({ ...msg, ...ok }).success, JSON.stringify(ok)).toBe(true);
    }
  });
  it('validates commands by type', () => {
    expect(cmdSchema.parse({ v: 1, cmdId: 'c1', type: 'time_scale', data: { scale: 30 } }).type).toBe('time_scale');
    expect(cmdSchema.safeParse({ v: 1, cmdId: 'c1', type: 'time_scale', data: { scale: 100 } }).success).toBe(false);
    expect(cmdSchema.safeParse({ v: 1, cmdId: 'c1', type: 'fly', data: {} }).success).toBe(false);
    const route = { v: 1, cmdId: 'c2', type: 'route', data: { routeId: 'r', purpose: 'drops', legs: [{ kind: 'drop', dropN: 1, points: [[0, 0], [10, 0]], speeds: [25], dwellS: 120 }] } };
    expect(cmdSchema.parse(route).type).toBe('route');
  });
  it('events default data to {}', () => {
    expect(eventSchema.parse({ v: 1, id: 'EV-01', t: 1, type: 'plugged' }).data).toEqual({});
  });
});

describe('range (EXT-FLT-05)', () => {
  it('31 % at 0.138 kWh/km → 48 km', () => expect(rangeKm(31, 0.138)).toBe(48));
  it('falls back to the starting value when unmeasured', () => expect(rangeKm(31, null)).toBe(48));
});
