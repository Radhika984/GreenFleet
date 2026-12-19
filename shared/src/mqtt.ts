import { z } from 'zod';
import { AREA } from './geo.js';

/**
 * MQTT payloads (docs/data-api.md §4). Every message carries `v: 1`. Payloads over 4 KB are
 * dropped by the broker before parsing.
 */

export const MQTT_MAX_PAYLOAD = 4096;
export const VAN_CODE = /^EV-\d{2,3}$/;
const vanCode = z.string().regex(VAN_CODE);
const xy = z.tuple([z.number(), z.number()]);

export const TOPICS = {
  telemetry: (van: string) => `fleet/${van}/telemetry`,
  event: (van: string) => `fleet/${van}/event`,
  cmd: (van: string) => `fleet/${van}/cmd`,
  chargers: 'sim/chargers',
  status: 'sim/status',
} as const;

/** The bounding box ± 0.01° (requirements §4). */
const AREA_MARGIN = 0.01;

/** EXT-SIM-02: one message per van per second. Ranges: requirements §4. */
export const telemetrySchema = z.strictObject({
  v: z.literal(1),
  id: vanCode,
  t: z.number().int().positive(), // epoch ms
  lat: z.number().min(AREA.s - AREA_MARGIN).max(AREA.n + AREA_MARGIN),
  lon: z.number().min(AREA.w - AREA_MARGIN).max(AREA.e + AREA_MARGIN),
  hdg: z.number().min(0).max(360),
  spd: z.number().min(0).max(120), // km/h
  soc: z.number().min(0).max(100), // %
  tp: z.number().min(-10).max(90), // pack °C = mean of modules (A1)
  mt: z.array(z.number().min(-10).max(90)).length(12),
  kw: z.number().min(-100).max(150), // + discharge, − charge
  volt: z.number().min(0).max(500),
  odo: z.number().min(0),
  ts: z.number().min(1).max(60), // time scale (1, or 30 for an injected incident van)
  // Ambient air °C from the van's outside sensor: sets the hot-day heat
  // guard. Optional: without it the guard and forecast target stay at their fixed 45 / 50 °C.
  amb: z.number().min(-30).max(60).optional(),
});
export type Telemetry = z.infer<typeof telemetrySchema>;

export const EVENT_TYPES = [
  'arrived', // end of a leg
  'drop_delivered',
  'plan_complete',
  'plugged',
  'unplugged',
  'charge_complete',
  'queued', // waiting for a hub connector
  'idle_start',
  'idle_end',
  'fault_cleared',
  'bms_derate', // BMS thermal protection started (hottest module ≥ 60 °C)
  'bms_derate_end', // ended (hottest module < 58 °C)
] as const;
export const eventSchema = z.strictObject({
  v: z.literal(1),
  id: vanCode,
  t: z.number().int().positive(),
  type: z.enum(EVENT_TYPES),
  data: z.record(z.string(), z.union([z.string(), z.number(), z.boolean(), z.null()])).default({}),
});
export type VanEventMsg = z.infer<typeof eventSchema>;

/** One leg of a plan: a polyline on graph edges with a speed per segment. */
export const legSchema = z.strictObject({
  kind: z.enum(['drop', 'depot', 'bay', 'hub']),
  dropN: z.number().int().positive().optional(),
  points: z.array(xy).min(2), // projected metres
  speeds: z.array(z.number().positive().max(130)), // km/h, one per segment (points.length − 1)
  dwellS: z.number().min(0).max(3600).default(0),
  /** DEMO_MODE's demo van: no random idle at this drop. */
  noIdle: z.boolean().optional(),
});
export type Leg = z.infer<typeof legSchema>;

const cmdData = {
  init: z.strictObject({
    x: z.number(),
    y: z.number(),
    hdg: z.number().min(0).max(360),
    soc: z.number().min(0).max(100),
    odo: z.number().min(0),
    kwhPerKm: z.number().positive().max(1),
    capacityKwh: z.number().positive(),
    /** The van has a driver, so the simulator runs a phone for it. */
    driver: z.boolean(),
  }),
  /** Drive these legs in order (drops, then possibly the depot). Replaces any current route. */
  route: z.strictObject({
    routeId: z.string().min(1).max(40),
    purpose: z.enum(['drops', 'charge', 'depot', 'reroute']),
    legs: z.array(legSchema).min(1).max(40),
  }),
  /** Plug in where the van is and charge to targetPct. */
  charge: z.strictObject({
    where: z.enum(['bay', 'hub']),
    bayN: z.number().int().min(1).max(8).optional(),
    chargerId: z.string().optional(),
    powerKw: z.number().positive().max(350),
    targetPct: z.number().min(1).max(100),
  }),
  park: z.strictObject({}),
  inject_fault: z.strictObject({ kind: z.literal('heat'), module: z.number().int().min(0).max(11) }),
  clear_fault: z.strictObject({}),
  time_scale: z.strictObject({ scale: z.number().min(1).max(60) }),
  add_van: z.strictObject({ x: z.number(), y: z.number(), hdg: z.number().min(0).max(360), soc: z.number().min(0).max(100), odo: z.number().min(0), kwhPerKm: z.number().positive().max(1), capacityKwh: z.number().positive(), driver: z.boolean() }),
  remove_van: z.strictObject({}),
};

const cmd = <T extends keyof typeof cmdData>(type: T) =>
  z.strictObject({ v: z.literal(1), cmdId: z.string().min(1).max(40), type: z.literal(type), data: cmdData[type] });

export const cmdSchema = z.discriminatedUnion('type', [
  cmd('init'),
  cmd('route'),
  cmd('charge'),
  cmd('park'),
  cmd('inject_fault'),
  cmd('clear_fault'),
  cmd('time_scale'),
  cmd('add_van'),
  cmd('remove_van'),
]);
export type Cmd = z.infer<typeof cmdSchema>;
export type CmdType = Cmd['type'];
export const cmdDataSchemas = cmdData;

/** Charger hardware and public-hub queues, every 10 s (queues are estimated, EXT-OCM-02). */
export const simChargersSchema = z.strictObject({
  v: z.literal(1),
  t: z.number().int().positive(),
  bays: z.array(z.strictObject({ n: z.number().int().min(1).max(8), hw: z.enum(['ok', 'fault']), plugged: z.string().nullable() })),
  hubs: z.array(z.strictObject({ chargerId: z.string(), connectors: z.number().int().positive(), free: z.number().int().min(0), queue: z.number().int().min(0) })),
});
export type SimChargers = z.infer<typeof simChargersSchema>;

export const simStatusSchema = z.strictObject({
  v: z.literal(1),
  t: z.number().int().positive(),
  state: z.enum(['online', 'offline']),
  vans: z.number().int().min(0),
  version: z.string(),
});
export type SimStatus = z.infer<typeof simStatusSchema>;
