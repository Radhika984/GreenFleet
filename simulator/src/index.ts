import mongoose from 'mongoose';
import mqtt, { type MqttClient } from 'mqtt';
import { cmdSchema, rng, TOPICS, VAN_CODE, type Cmd, type SimStatus, type VanEventMsg } from '@greenfleet/shared';
import { ChargePoints, type HubInfo } from './chargers.js';
import { airTempC, SIM } from './config.js';
import { Phones } from './phones.js';
import { SimVan, type Emit } from './van.js';

/**
 * The simulator (architecture §5). It talks to the server only over MQTT (telemetry,
 * events, commands) and socket.io (the simulated phones), exactly like real vans and
 * phones would (D2). It reads the public charger list read-only from MongoDB.
 * The same start() runs standalone (`npm run start -w @greenfleet/simulator`) or
 * in-process inside the hosted server (SIMULATOR_MODE=inprocess).
 */

export const SIM_VERSION = '0.1.0';

export interface SimLogger {
  info(msg: string, fields?: Record<string, unknown>): void;
  warn(msg: string, fields?: Record<string, unknown>): void;
  error(msg: string, fields?: Record<string, unknown>): void;
}

export interface SimulatorOptions {
  mqttUrl: string;
  mqttUser: string;
  mqttPass: string;
  serverUrl: string;
  deviceToken: string;
  mongoUri: string;
  log: SimLogger;
  seed?: string;
  tickMs?: number;
  now?: () => number;
  /** Phone confirmation delay override (tests). */
  phoneDelayMs?: () => number;
}

export interface Simulator {
  readonly vans: ReadonlyMap<string, SimVan>;
  readonly chargers: ChargePoints;
  readonly phones: Phones;
  stop(): Promise<void>;
}

/**
 * Next 1 Hz tick against the absolute start time. If the process was paused (a suspended
 * laptop, a stalled event loop) and is more than 2 ticks behind, the missed ticks are skipped
 * and the schedule re-anchored, not replayed back to back: replaying ~1,000 ticks in a few
 * milliseconds published messages whose timestamps barely moved while the vans' state
 * advanced 1,000 s, which the forecast read as a steep fleet-wide rise (M3 run 7).
 */
export function nextTick(start: number, k: number, nowMs: number, tickMs: number): { k: number; delayMs: number; skipped: number } {
  const due = start + (k + 1) * tickMs;
  if (nowMs - due > 2 * tickMs) {
    const nk = Math.floor((nowMs - start) / tickMs) + 1;
    return { k: nk, delayMs: Math.max(0, start + nk * tickMs - nowMs), skipped: nk - (k + 1) };
  }
  return { k: k + 1, delayMs: Math.max(0, due - nowMs), skipped: 0 };
}

export async function startSimulator(opts: SimulatorOptions): Promise<Simulator> {
  const now = opts.now ?? (() => Date.now());
  const r = rng(opts.seed ?? `sim:${now()}`);
  const rand = () => r.next();
  const tickMs = opts.tickMs ?? SIM.tickMs;
  const vans = new Map<string, SimVan>();

  // Public hubs: read-only from the chargers collection (physical world).
  const db = await mongoose.createConnection(opts.mongoUri, { serverSelectionTimeoutMS: 10_000 }).asPromise();
  const loadHubs = async (): Promise<HubInfo[]> =>
    (await db.collection('chargers').find({}, { projection: { _id: 1, connectors: 1 } }).toArray()).map((c) => ({
      chargerId: String(c._id),
      connectors: typeof c.connectors === 'number' ? c.connectors : null,
    }));
  const chargers = new ChargePoints(await loadHubs(), rand, now());
  const phones = new Phones({
    serverUrl: opts.serverUrl,
    deviceToken: opts.deviceToken,
    rand,
    ...(opts.phoneDelayMs ? { delayMs: opts.phoneDelayMs } : {}),
    onError: (van, err) => opts.log.warn('phone connect error', { van, err: err.message }),
  });

  const status = (state: SimStatus['state']): string =>
    JSON.stringify({ v: 1, t: now(), state, vans: vans.size, version: SIM_VERSION } satisfies SimStatus);

  const client: MqttClient = await mqtt.connectAsync(opts.mqttUrl, {
    clientId: `greenfleet-sim-${Math.floor(rand() * 1e9).toString(36)}`,
    username: opts.mqttUser,
    password: opts.mqttPass,
    reconnectPeriod: 2000,
    will: { topic: TOPICS.status, payload: Buffer.from(status('offline')), qos: 1, retain: true },
  });

  const emitFor =
    (code: string): Emit =>
    (type, data = {}) => {
      const msg: VanEventMsg = { v: 1, id: code, t: now(), type, data };
      client.publish(TOPICS.event(code), JSON.stringify(msg), { qos: 1 });
    };

  const handle = (code: string, cmd: Cmd): void => {
    const van = vans.get(code);
    const emit = emitFor(code);
    switch (cmd.type) {
      case 'init':
      case 'add_van': {
        const prev = vans.get(code);
        if (prev) prev.park(emit, chargers);
        vans.set(code, new SimVan({ code, ...cmd.data }, airTempC(new Date(now())), rand));
        if (cmd.data.driver) phones.connect(code);
        else phones.disconnect(code);
        opts.log.info('van ready', { van: code, type: cmd.type });
        return;
      }
      case 'remove_van':
        van?.park(emit, chargers);
        vans.delete(code);
        phones.disconnect(code);
        return;
    }
    if (!van) {
      opts.log.warn('command for unknown van', { van: code, type: cmd.type });
      return;
    }
    switch (cmd.type) {
      case 'route':
        van.setRoute(cmd.data, emit, chargers);
        break;
      case 'charge':
        van.startCharging(cmd.data, emit, chargers);
        break;
      case 'park':
        van.park(emit, chargers);
        break;
      case 'inject_fault':
        van.injectHeat(cmd.data.module);
        break;
      case 'clear_fault':
        van.clearHeat();
        break;
      case 'time_scale':
        van.ts = cmd.data.scale;
        break;
    }
  };

  client.on('message', (topic, payload) => {
    const m = /^fleet\/([^/]+)\/cmd$/.exec(topic);
    if (!m || !VAN_CODE.test(m[1]!)) return;
    let parsed: unknown;
    try {
      parsed = JSON.parse(payload.toString('utf8'));
    } catch {
      opts.log.warn('invalid command JSON', { topic });
      return;
    }
    const res = cmdSchema.safeParse(parsed);
    if (!res.success) {
      opts.log.warn('invalid command', { topic });
      return;
    }
    handle(m[1]!, res.data);
  });
  // Every hub's state goes out at start-up and on each (re)connect, not only every 10 s, so the
  // server's charger candidates are complete from the first moment.
  const publishChargers = () => client.publish(TOPICS.chargers, JSON.stringify(chargers.snapshot(now())), { qos: 1 });
  client.on('connect', () => {
    void client.subscribeAsync('fleet/+/cmd', { qos: 1 }).catch(() => undefined);
    client.publish(TOPICS.status, status('online'), { qos: 1, retain: true });
    publishChargers();
  });
  await client.subscribeAsync('fleet/+/cmd', { qos: 1 });
  await client.publishAsync(TOPICS.status, status('online'), { qos: 1, retain: true });
  publishChargers();
  opts.log.info('simulator online', { hubs: chargers.snapshot(now()).hubs.length });

  let ticks = 0;
  // Drift-free 1 Hz: each tick is scheduled against an absolute start time (setInterval
  // drifts by the work done per tick, ~1 % with 30 vans, which would publish at 0.99 Hz).
  const start = Date.now();
  let k = 0;
  let timer: NodeJS.Timeout;
  let stopped = false;
  const schedule = () => {
    if (stopped) return;
    const next = nextTick(start, k, Date.now(), tickMs);
    if (next.skipped > 0) opts.log.warn('simulator fell behind: missed ticks skipped, not replayed', { skipped: next.skipped });
    k = next.k;
    timer = setTimeout(() => {
      tickOnce();
      schedule();
    }, next.delayMs);
  };
  const tickOnce = () => {
    const t = now();
    const air = airTempC(new Date(t));
    for (const van of vans.values()) {
      van.tick((tickMs / 1000) * van.ts, air, emitFor(van.code), chargers);
      client.publish(TOPICS.telemetry(van.code), JSON.stringify(van.telemetry(t)), { qos: 0 });
    }
    chargers.tick(tickMs / 1000, t);
    ticks++;
    if (ticks % 10 === 0) client.publish(TOPICS.chargers, JSON.stringify(chargers.snapshot(t)), { qos: 0 });
    if (ticks % 30 === 0) client.publish(TOPICS.status, status('online'), { qos: 1, retain: true });
  };
  schedule();
  const hubTimer = setInterval(() => {
    loadHubs().then((h) => {
      chargers.setHubs(h);
      publishChargers();
    }, () => undefined);
  }, 10 * 60_000);
  hubTimer.unref();

  return {
    vans,
    chargers,
    phones,
    async stop() {
      stopped = true;
      clearTimeout(timer);
      clearInterval(hubTimer);
      phones.close();
      await client.publishAsync(TOPICS.status, status('offline'), { qos: 1, retain: true }).catch(() => undefined);
      await client.endAsync().catch(() => undefined);
      await db.close();
    },
  };
}

export { SimVan } from './van.js';
export { Battery } from './battery.js';
export { ChargePoints } from './chargers.js';
export { confirmDelayMs } from './phones.js';
export { airTempC, SIM } from './config.js';
