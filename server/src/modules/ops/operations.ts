import { randomUUID } from 'node:crypto';
import { localDay, localHourOf, project, type Cmd, type Leg, type VanEventMsg } from '@greenfleet/shared';
import type { Types } from 'mongoose';
import type { Bus } from '../../core/bus.js';
import type { Clock } from '../../core/clock.js';
import type { Logger } from '../../core/log.js';
import { Org } from '../../models/org.js';
import { Bay } from '../chargers/model.js';
import { TRAVEL_TIME_FACTOR, type RoadGraph } from '../routing/graph.js';
import type { Ingest } from '../telemetry/ingest.js';
import { VanState } from '../telemetry/model.js';
import { Van } from '../vans/model.js';
import { DayPlan, Route } from './model.js';
import type { Planner } from './planner.js';

/**
 * Fleet operations (EXT-SIM-03): the server is the dispatcher of the simulated world.
 * It sends each van its start state, its delivery trips, the way back to the depot and
 * a depot bay; the simulator only drives what it is told. Later modules take over parts
 * of this through hooks: M5 (low charge, reroutes, approvals) and M8 (the charging plan).
 *
 * Simulation assumptions (OPS constants), flagged in the report:
 * - around-the-clock operation (one shift plan after another) so the demo works at any hour;
 *   with it off, new plans start only between 08:00 and 20:00 local;
 * - a van charges at the depot when it ends a plan below 55 %, otherwise it reloads (10 min)
 *   and starts the next plan;
 * - a 10 % reserve on arrival back at the depot.
 */

export const OPS = {
  shiftStartHour: 8,
  shiftEndHour: 20,
  chargeBelowPct: 55,
  reservePct: 10,
  reloadMin: 10,
  tickMs: 5000,
  stateFreshMs: 60 * 60_000,
} as const;

/**
 * DEMO_MODE only: the demo van (EV-07) stays on delivery trips, so the
 * sign-in auto-inject finds it driving within seconds, as in the design. Demo assumptions, in
 * docs/decisions.md:
 * - always on shift (shift hours do not park it);
 * - a short hand-over at each drop (`dwellS`) and no random idle there;
 * - it heads back to charge earlier (`reservePct`), so when a dispatcher signs in while it charges
 *   it has enough for a trip, and `demoDispatch` sends it on its next trip at once (the charge stops
 *   where it is; the trip check then uses the normal 10 % reserve).
 */
export const DEMO_KEEP = { dwellS: 20, reservePct: 35 } as const;

/**
 * The demo dispatch (DEMO_KEEP): how many of a trip's drops, taken in order, the charge covers with
 * the way back to the depot from the last one. `steps`: each drop's leg length and its way back.
 * The largest such count; 1 when none fits (the caller's energy check then keeps the van in).
 */
export function dropsThatFit(steps: { lenM: number; backM: number }[], kwhOf: (m: number) => number, haveKwh: number): number {
  let best = 1;
  let sum = 0;
  steps.forEach((s, i) => {
    sum += s.lenM;
    if (kwhOf(sum + s.backM) <= haveKwh) best = i + 1;
  });
  return best;
}

/** Start-of-demo charge levels from the design (Command and Fleet screens). Others: 35–90 %. */
export const DESIGN_START: Record<string, { soc: number; at: 'road' | 'bay' | 'depot' }> = {
  'EV-07': { soc: 31, at: 'road' },
  'EV-12': { soc: 14, at: 'road' },
  'EV-03': { soc: 58, at: 'road' },
  'EV-02': { soc: 72, at: 'road' },
  'EV-05': { soc: 64, at: 'road' },
  'EV-11': { soc: 81, at: 'road' },
  'EV-14': { soc: 55, at: 'road' },
  'EV-21': { soc: 49, at: 'road' },
  'EV-16': { soc: 22, at: 'bay' },
  'EV-09': { soc: 46, at: 'bay' },
  'EV-24': { soc: 67, at: 'bay' },
  'EV-18': { soc: 100, at: 'depot' },
  'EV-27': { soc: 100, at: 'depot' },
  'EV-30': { soc: 100, at: 'depot' },
};

type Phase = 'unknown' | 'trip' | 'to_depot' | 'to_charger' | 'waiting_bay' | 'charging' | 'reloading' | 'parked';
/** On a route (stopped at a drop or in traffic included): a depot move never re-places these. */
const MOVING_PHASES: ReadonlySet<Phase> = new Set(['trip', 'to_depot', 'to_charger']);

interface OpsVan {
  code: string;
  id: Types.ObjectId;
  driver: boolean;
  capacityKwh: number;
  phase: Phase;
  routeId: string | null;
  routeKwhStart: number;
  bayN: number | null;
  /** Module ④: the charger a reroute is driving to (charges there on arrival). */
  reroute: { kind: 'hub' | 'depot'; chargerId: string | null; powerKw: number; toPct?: number } | null;
  readyAt: number;
  /** When the van was last initialised: its position is known from the first telemetry after this. */
  initAt: number;
  chain: Promise<void>;
  /** Module ⑧: the SoC its next charge stops at (a planned top-up), else the policy target. */
  chargeTo: number | null;
  /** Module ⑧ (EXT-CMD-09): a reroute that starts after the van delivers drop `afterDrop.n`. */
  pending: PendingReroute | null;
}

export interface RerouteOption {
  kind: 'hub' | 'depot';
  chargerId: string | null;
  name: string;
  powerKw: number;
  path: { points: [number, number][]; speeds: number[]; lengthM: number; durationS: number };
  /** The charger's road node (needed for a stop after a drop). */
  nodeId?: number;
  /** Go after this drop instead of now (low charge, EXT-CMD-09). */
  afterDrop?: { n: number; nodeId: number } | null;
  /** The top-up the stop charges to (routing/detour.ts topUpPct); default the policy target. */
  toPct?: number;
}

interface PendingReroute {
  opt: RerouteOption;
  routeId: string;
  createdBy: string;
}

/**
 * Module ⑧: the charging plan, as operations sees it. With Smart scheduling on, a van tops up
 * when its planned session is due; with it off, vans charge as before (unmanaged).
 */
export interface ChargingHooks {
  smart(): boolean;
  /** Is a planned depot session of the van due within `withinMs` (memory only, cheap)? */
  isDue(code: string, now: number, withinMs: number): boolean;
  /** Claims that session (the van is sent to charge now): its target SoC, or null. */
  takeDue(code: string, now: number, withinMs: number): Promise<{ toPct: number } | null>;
}

export interface CmdSink {
  publishCmd(van: string, cmd: Cmd): Promise<void>;
}

export interface OperationsDeps {
  bus: Bus;
  sink: CmdSink;
  ingest: Ingest;
  graph: RoadGraph;
  planner: Planner;
  log: Logger;
  clock: Clock;
  rand: () => number;
  aroundTheClock: boolean;
  /** DEMO_MODE: the demo van kept on delivery trips (DEMO_KEEP); absent otherwise. */
  demoVan?: string | null;
}

const round1 = (n: number) => Math.round(n * 10) / 10;

export class Operations {
  readonly vans = new Map<string, OpsVan>();
  private orgId!: Types.ObjectId;
  private depotNode!: number;
  private depot!: { x: number; y: number };
  private targetPct = 100;
  private timer: NodeJS.Timeout | null = null;
  private readonly off: (() => void)[] = [];
  private simOnline = false;
  private initialising: Promise<void> | null = null;
  private charging: ChargingHooks | null = null;

  constructor(private readonly d: OperationsDeps) {}

  async start(): Promise<void> {
    const org = await Org.findOne().lean();
    if (!org?.depot?.nodeId) throw new Error('operations: org or depot node missing (run the seed)');
    this.orgId = org._id;
    this.depotNode = org.depot.nodeId;
    this.depot = this.d.graph.xyOf(this.depotNode);
    this.targetPct = org.chargingPolicy?.targetPct ?? 100;
    for (const v of await Van.find().sort({ code: 1 }).lean()) this.track(v);
    this.off.push(this.d.bus.on('simStatus', (s) => this.onSimStatus(s.state)));
    this.off.push(this.d.bus.on('vanEvent', (e) => this.serial(e.id, () => this.onEvent(e))));
    this.off.push(this.d.bus.on('simChargers', (c) => this.mirrorBays(c.bays)));
    this.timer = setInterval(() => void this.tick(), OPS.tickMs);
    this.timer.unref();
  }

  async stop(): Promise<void> {
    if (this.timer) clearInterval(this.timer);
    for (const f of this.off) f();
    await Promise.all([...this.vans.values()].map((v) => v.chain));
  }

  private track(v: { _id: Types.ObjectId; code: string; driverId?: unknown; capacityKwh: number }): OpsVan {
    const ov: OpsVan = {
      code: v.code, id: v._id, driver: !!v.driverId, capacityKwh: v.capacityKwh, phase: 'unknown', routeId: null,
      routeKwhStart: 0, bayN: null, reroute: null, readyAt: 0, initAt: 0, chain: Promise.resolve(), chargeTo: null, pending: null,
    };
    this.vans.set(v.code, ov);
    return ov;
  }

  /** Runs one van's work strictly in order (events, ticks and inits never interleave). */
  private serial(code: string, fn: () => Promise<void>): Promise<void> {
    const v = this.vans.get(code);
    if (!v) return Promise.resolve();
    v.chain = v.chain.then(fn).catch((err: unknown) => this.d.log.error('operations error', { van: code, err }));
    return v.chain;
  }

  private cmd<T extends Cmd['type']>(code: string, type: T, data: Extract<Cmd, { type: T }>['data']): Promise<void> {
    return this.d.sink.publishCmd(code, { v: 1, cmdId: randomUUID().slice(0, 18), type, data } as Cmd);
  }

  /** The demo van, while it has a driver (DEMO_MODE only). */
  private isDemo(ov: OpsVan): boolean {
    return !!this.d.demoVan && ov.code === this.d.demoVan && ov.driver;
  }

  private shiftAllowed(ov: OpsVan): boolean {
    if (this.d.aroundTheClock || this.isDemo(ov)) return true;
    const h = localHourOf(this.d.clock.now());
    return h >= OPS.shiftStartHour && h < OPS.shiftEndHour;
  }

  // ---- simulator lifecycle -----------------------------------------------------------------

  private onSimStatus(state: 'online' | 'offline'): void {
    const was = this.simOnline;
    this.simOnline = state === 'online';
    if (state === 'online' && !was) {
      this.d.log.info('simulator online: initialising the fleet', { vans: this.vans.size });
      this.initialising = this.initFleet().finally(() => (this.initialising = null));
    }
    if (state === 'offline' && was) this.d.log.warn('simulator offline');
  }

  /** Sends every van its start state (last known, or the design's start of day) and its first job. */
  async initFleet(): Promise<void> {
    await Bay.updateMany({ orgId: this.orgId, state: { $ne: 'fault' } }, { $set: { state: 'free', vanId: null, sessionId: null } });
    await Route.updateMany({ active: true }, { $set: { active: false, endedAt: this.d.clock.now() }, $unset: { geom: '', nodeIds: '' } });
    const states = new Map((await VanState.find().lean()).map((s) => [s.v, s]));
    const vans = await Van.find().sort({ code: 1 }).lean();
    const now = this.d.clock.now().getTime();
    for (const v of vans) {
      const ov = this.vans.get(v.code) ?? this.track(v);
      const st = states.get(v.code);
      const last = st && now - st.updatedAt.getTime() < OPS.stateFreshMs ? (st.last as { lat: number; lon: number; hdg: number; soc: number; odo: number }) : null;
      let x: number, y: number, hdg = 0, soc: number;
      const odo = last?.odo ?? v.odoKmAtSeed;
      if (last) {
        [x, y] = project(last.lat, last.lon);
        hdg = last.hdg;
        soc = last.soc;
      } else {
        const ds = DESIGN_START[v.code];
        const atRoad = ds ? ds.at === 'road' : !!v.driverId;
        soc = ds?.soc ?? Math.round(35 + this.d.rand() * 55);
        if (atRoad && v.driverId) {
          const node = this.d.planner.randomNodeIn(this.d.planner.pickAnchor());
          ({ x, y } = this.d.graph.xyOf(node));
          hdg = Math.floor(this.d.rand() * 360);
        } else {
          ({ x, y } = this.depot);
        }
      }
      await this.serial(v.code, async () => {
        ov.phase = 'unknown';
        ov.routeId = null;
        ov.bayN = null;
        ov.chargeTo = null;
        ov.pending = null;
        ov.initAt = this.d.clock.now().getTime();
        await this.cmd(v.code, 'init', {
          x: round1(x), y: round1(y), hdg, soc, odo, kwhPerKm: this.d.ingest.kwhPerKmOf(v.code), capacityKwh: v.capacityKwh, driver: !!v.driverId,
        });
      });
    }
    // The tick gives each van its next job once its first telemetry after init has arrived.
  }

  /**
   * EXT-SIM-05: a van added in Fleet (M7) joins the running simulation at the depot, fully
   * charged (assumption: new vans are delivered charged), without a restart.
   */
  async addVan(code: string): Promise<void> {
    const v = await Van.findOne({ code }).lean();
    if (!v) throw new Error(`unknown van ${code}`);
    const ov = this.vans.get(code) ?? this.track(v);
    ov.driver = !!v.driverId;
    await this.serial(code, async () => {
      ov.phase = 'unknown';
      ov.routeId = null;
      ov.bayN = null;
      ov.initAt = this.d.clock.now().getTime();
      await this.cmd(code, 'add_van', {
        x: round1(this.depot.x), y: round1(this.depot.y), hdg: 0, soc: 100, odo: v.odoKmAtSeed,
        kwhPerKm: this.d.ingest.kwhPerKmOf(code), capacityKwh: v.capacityKwh, driver: ov.driver,
      });
    });
  }

  /**
   * The daily demo reset removes a van added in the demo: its bay is freed,
   * its route ended, and the simulator drops it.
   */
  async removeVan(code: string): Promise<void> {
    const ov = this.vans.get(code);
    if (!ov) return;
    await this.serial(code, async () => {
      await this.releaseBay(ov);
      await Route.updateMany({ v: code, active: true }, { $set: { active: false, endedAt: this.d.clock.now() }, $unset: { geom: '', nodeIds: '' } });
      await this.cmd(code, 'remove_van', {});
    });
    this.vans.delete(code);
  }

  /**
   * Settings › Organization moved the depot (Q9: inside the area, snapped to a road; the bays move
   * with it). Vans at the old depot (parked, waiting for a bay or on a bay) are placed at the new
   * one with their charge and odometer and take their next job from there; a van on the road
   * goes to the new depot at its next decision. Returns the vans moved.
   */
  async relocateDepot(nodeId: number): Promise<string[]> {
    const old = this.depot;
    this.depotNode = nodeId;
    this.depot = this.d.graph.xyOf(nodeId);
    const moved: string[] = [];
    const redirected: string[] = [];
    for (const ov of this.vans.values()) {
      const live = this.live(ov.code);
      if (!live) continue;
      // Driving to the old depot (to park, to charge, or a reroute to a depot bay): the same trip,
      // now to the new depot. Without this a van arrived at the old spot and plugged in or parked
      // there; an off-duty van stayed there for good (independent review before Phase 8).
      const toDepot = ov.phase === 'to_depot' || (ov.phase === 'to_charger' && ov.reroute?.kind === 'depot');
      if (toDepot || ov.pending?.opt.kind === 'depot') {
        redirected.push(ov.code);
        await this.serial(ov.code, () => this.redirectToDepot(ov));
        continue;
      }
      // A van on a delivery trip is never moved, even one stopped at a drop near the old depot.
      if (MOVING_PHASES.has(ov.phase) || Math.hypot(live.x - old.x, live.y - old.y) > 150 || live.last.spd >= 1) continue;
      moved.push(ov.code);
      await this.serial(ov.code, async () => {
        const now = this.d.clock.now();
        await this.releaseBay(ov);
        await Route.updateMany({ v: ov.code, active: true }, { $set: { active: false, endedAt: now }, $unset: { geom: '', nodeIds: '' } });
        ov.phase = 'unknown';
        ov.routeId = null;
        ov.chargeTo = null;
        ov.pending = null;
        ov.initAt = now.getTime();
        await this.cmd(ov.code, 'init', {
          x: round1(this.depot.x), y: round1(this.depot.y), hdg: 0, soc: live.last.soc, odo: live.last.odo,
          kwhPerKm: this.d.ingest.kwhPerKmOf(ov.code), capacityKwh: ov.capacityKwh, driver: ov.driver,
        });
      });
    }
    this.d.log.info('depot relocated', { nodeId, moved, redirected });
    return moved;
  }

  /**
   * The depot moved while the van was on its way there. A stop after a drop just gets the new
   * depot node (its route is made from the drop). A van driving there keeps its route id (the
   * incident and the driver app follow it by id) with a new path from where it is now.
   * Not rescaled for demo time ×30: the depot is not moved during a paced demo incident.
   */
  private async redirectToDepot(ov: OpsVan): Promise<void> {
    if (ov.pending?.opt.kind === 'depot') ov.pending.opt.nodeId = this.depotNode;
    const toDepot = ov.phase === 'to_depot' || (ov.phase === 'to_charger' && ov.reroute?.kind === 'depot');
    if (!toDepot || !ov.routeId) return;
    const live = this.live(ov.code);
    const start = live ? this.d.graph.nearest(live.x, live.y) : null;
    const p = start ? this.d.graph.shortestPath(start.osmId, this.depotNode) : null;
    if (!live || !p) return this.d.log.warn('depot moved: no route to the new depot', { van: ov.code });
    const now = this.d.clock.now();
    const points = p.points.map(([x, y]) => [round1(x), round1(y)] as [number, number]);
    const durationS = p.durationS / TRAVEL_TIME_FACTOR;
    const route = await Route.findOneAndUpdate(
      { routeId: ov.routeId, active: true },
      { $set: { geom: points, lengthM: Math.round(p.lengthM), etaAt: new Date(now.getTime() + durationS * 1000) } },
      { projection: { purpose: 1 }, returnDocument: 'after' },
    ).lean();
    if (!route) return;
    const leg: Leg = { kind: 'depot', points, speeds: p.speeds, dwellS: 0 };
    await this.cmd(ov.code, 'route', { routeId: ov.routeId, purpose: route.purpose as 'depot' | 'charge' | 'reroute', legs: [leg] });
  }

  // ---- decisions ---------------------------------------------------------------------------

  private live(code: string) {
    return this.d.ingest.vans.get(code) ?? null;
  }

  private atDepot(code: string, pos?: { x: number; y: number }): boolean {
    const p = pos ?? this.live(code);
    return !!p && Math.hypot(p.x - this.depot.x, p.y - this.depot.y) <= 150;
  }

  /** Chooses a van's next job from where it is. */
  private async decide(ov: OpsVan): Promise<void> {
    const live = this.live(ov.code);
    if (!live || live.last.t < ov.initAt) {
      ov.phase = 'unknown';
      return; // the tick retries once telemetry from the initialised van arrives
    }
    const soc = live.last.soc;
    if (this.atDepot(ov.code)) {
      if (this.offDuty(ov)) return this.offDutyAtDepot(ov, soc);
      if (soc < OPS.chargeBelowPct) return this.requestBay(ov);
      return this.startNextTrip(ov);
    }
    if (!ov.driver) return this.sendToDepot(ov, 'depot');
    return this.startNextTrip(ov);
  }

  /** Not on a delivery shift now: no driver, or (OPS_AROUND_THE_CLOCK=false) outside shift hours. */
  private offDuty(ov: OpsVan): boolean {
    return !ov.driver || !this.shiftAllowed(ov);
  }

  /**
   * An off-duty van at the depot charges as the charging policy says (module ⑧): with Smart
   * scheduling, in its planned slot (claimed under the plan's bay cap); unmanaged, at once when it
   * is more than 5 points below the target. The same rule for vans without a driver and for a
   * driver back after the shift, so overnight slots are used in shift mode too.
   */
  private async offDutyAtDepot(ov: OpsVan, soc: number): Promise<void> {
    if (this.charging?.smart()) {
      const due = await this.charging.takeDue(ov.code, this.d.clock.now().getTime(), 0);
      if (due) return this.requestBay(ov, due.toPct);
      return this.park(ov);
    }
    if (soc < this.targetPct - 5) return this.requestBay(ov);
    return this.park(ov);
  }

  private async park(ov: OpsVan): Promise<void> {
    ov.phase = 'parked';
    await this.cmd(ov.code, 'park', {});
  }

  /** The van's active plan, or a new one when it has none (and shifts are running). */
  private async activePlan(ov: OpsVan, startNodeId: number, anchorNear?: { x: number; y: number }) {
    const plan = await DayPlan.findOne({ v: ov.code, state: 'active' }).sort({ 'shift.start': -1 });
    if (plan && plan.drops.some((dr) => dr.status === 'pending')) return plan;
    if (plan) {
      plan.state = 'done';
      plan.set('shift.end', this.d.clock.now());
      await plan.save();
    }
    if (!this.shiftAllowed(ov)) return null;
    const now = this.d.clock.now();
    const anchor = anchorNear ? this.d.planner.pickAnchor(anchorNear) : undefined;
    const drops = this.d.planner.plan({ startNodeId, startAt: now, ...(anchor ? { anchor } : {}) });
    const d = localDay(now);
    const seq = (await DayPlan.countDocuments({ v: ov.code, d })) + 1;
    const created = await DayPlan.create({ v: ov.code, d, seq, shift: { start: now, end: null }, drops, state: 'active' });
    await this.syncDrops(ov.code);
    return created;
  }

  /** Energy (kWh) to drive a length at the van's measured rate. */
  private kwhFor(code: string, lengthM: number): number {
    return (lengthM / 1000) * (this.live(code)?.kwhPerKm14d ?? this.d.ingest.kwhPerKmOf(code));
  }

  private async startNextTrip(ov: OpsVan): Promise<void> {
    await this.tryTrip(ov, {});
  }

  /**
   * Sends the van on the next trip of its plan. `leaveNow` (the demo dispatch): only the trip, no
   * fallback (park, charge, a planned top-up) and nothing changed when it cannot go; returns
   * whether the trip was sent.
   */
  private async tryTrip(ov: OpsVan, o: { leaveNow?: boolean; reservePct?: number }): Promise<boolean> {
    const live = this.live(ov.code)!;
    const start = this.d.graph.nearest(live.x, live.y);
    if (!start) {
      this.d.log.warn('van off the road graph', { van: ov.code });
      return false;
    }
    const atDepot = this.atDepot(ov.code);
    const plan = await this.activePlan(ov, start.osmId, atDepot ? undefined : live);
    if (!plan) {
      if (!o.leaveNow) await (atDepot ? this.park(ov) : this.sendToDepot(ov, 'depot'));
      return false;
    }
    const pending = plan.drops.filter((dr) => dr.status === 'pending');
    const trip = pending[0]!.trip;
    const drops = pending.filter((dr) => dr.trip === trip);

    const demo = this.isDemo(ov);
    const dwellOf = (parcels: number) => (demo ? Math.min(DEMO_KEEP.dwellS, this.d.planner.dwellS(parcels)) : this.d.planner.dwellS(parcels));
    const legs: Leg[] = [];
    const kept: { dr: (typeof drops)[number]; lenM: number; durS: number }[] = [];
    let prev = start.osmId;
    let lengthM = 0;
    let durationS = 0;
    for (const dr of drops) {
      const p = this.d.graph.shortestPath(prev, dr.nodeId);
      if (!p) continue;
      legs.push({
        kind: 'drop', dropN: dr.n, points: p.points.map(([x, y]) => [round1(x), round1(y)]), speeds: p.speeds, dwellS: dwellOf(dr.parcels),
        ...(demo ? { noIdle: true } : {}),
      });
      lengthM += p.lengthM;
      durationS += p.durationS / TRAVEL_TIME_FACTOR + dwellOf(dr.parcels);
      kept.push({ dr, lenM: p.lengthM, durS: p.durationS / TRAVEL_TIME_FACTOR + dwellOf(dr.parcels) });
      prev = dr.nodeId;
    }
    // Smart scheduling (module ⑧): a top-up planned before this trip would end comes first.
    if (!o.leaveNow && this.charging?.smart() && legs.length > 0) {
      const due = await this.charging.takeDue(ov.code, this.d.clock.now().getTime(), durationS * 1000);
      if (due) {
        if (atDepot) await this.requestBay(ov, due.toPct);
        else {
          ov.chargeTo = due.toPct;
          await this.sendToDepot(ov, 'charge');
        }
        return false;
      }
    }
    // Enough charge for this trip and the way back, with the reserve? (M5 replaces this with the low-charge rule.)
    let back = this.d.graph.shortestPath(prev, this.depotNode);
    let needKwh = this.kwhFor(ov.code, lengthM + (back?.lengthM ?? 0));
    const reservePct = o.reservePct ?? (demo ? DEMO_KEEP.reservePct : OPS.reservePct);
    const haveKwh = ((live.last.soc - reservePct) / 100) * ov.capacityKwh;
    // The demo dispatch leaves now: a trip its charge does not cover is shortened to the drops it
    // does (at least one), each with the way back; the rest stay in the plan for the next trip.
    if (o.leaveNow && needKwh > haveKwh && kept.length > 1) {
      const n = dropsThatFit(
        kept.map((k) => ({ lenM: k.lenM, backM: this.d.graph.shortestPath(k.dr.nodeId, this.depotNode)?.lengthM ?? 0 })),
        (m) => this.kwhFor(ov.code, m),
        haveKwh,
      );
      kept.splice(n);
      legs.splice(n);
      lengthM = kept.reduce((a, k) => a + k.lenM, 0);
      durationS = kept.reduce((a, k) => a + k.durS, 0);
      prev = kept[kept.length - 1]!.dr.nodeId;
      back = this.d.graph.shortestPath(prev, this.depotNode);
      needKwh = this.kwhFor(ov.code, lengthM + (back?.lengthM ?? 0));
    }
    const sent = o.leaveNow ? kept.map((k) => k.dr) : drops;
    if (needKwh > haveKwh || legs.length === 0) {
      if (!o.leaveNow) await (atDepot ? this.requestBay(ov) : this.sendToDepot(ov, 'charge'));
      return false;
    }
    const fromPlace = atDepot ? 'Depot' : (this.d.planner.placeOf(live.x, live.y) ?? 'On the road');
    const toPlace = sent[sent.length - 1]!.place ?? 'Drops';
    await this.sendRoute(ov, { purpose: 'drops', legs, lengthM, durationS, from: fromPlace, to: toPlace, drops: sent.map((dr) => dr.n), trip, planId: plan._id });
    ov.phase = 'trip';
    return true;
  }

  /**
   * DEMO_MODE: a dispatcher signed in and the demo van is not on a route
   * (charging, reloading, parked, waiting for a bay): it leaves on its next delivery trip now, its
   * charge stopping where it is, if that charge covers the trip and the way back with the normal
   * reserve. 'driving': already on a route; 'sent': a trip was sent; 'unable': it stays.
   */
  async demoDispatch(code: string): Promise<'driving' | 'sent' | 'unable'> {
    const ov = this.vans.get(code);
    if (!ov || !this.isDemo(ov) || !this.simOnline) return 'unable';
    await this.whenInitialised();
    let out: 'driving' | 'sent' | 'unable' = 'unable';
    await this.serial(code, async () => {
      if (MOVING_PHASES.has(ov.phase)) {
        out = 'driving';
        return;
      }
      const live = this.live(code);
      if (!live || live.last.t < ov.initAt) return;
      const was = ov.phase;
      if (await this.tryTrip(ov, { leaveNow: true, reservePct: OPS.reservePct })) {
        ov.chargeTo = null;
        out = 'sent';
        this.d.log.info('demo van dispatched', { van: code, was, soc: Math.round(live.last.soc) });
      } else this.d.log.info('demo van cannot leave now', { van: code, phase: ov.phase, soc: Math.round(live.last.soc) });
    });
    return out;
  }

  private async sendToDepot(ov: OpsVan, purpose: 'depot' | 'charge'): Promise<void> {
    const live = this.live(ov.code)!;
    const start = this.d.graph.nearest(live.x, live.y);
    const p = start ? this.d.graph.shortestPath(start.osmId, this.depotNode) : null;
    if (!p) return this.d.log.warn('no route to the depot', { van: ov.code });
    const leg: Leg = { kind: 'depot', points: p.points.map(([x, y]) => [round1(x), round1(y)]), speeds: p.speeds, dwellS: 0 };
    await this.sendRoute(ov, {
      purpose, legs: [leg], lengthM: p.lengthM, durationS: p.durationS / TRAVEL_TIME_FACTOR,
      from: this.d.planner.placeOf(live.x, live.y) ?? 'On the road', to: 'Depot', drops: [], trip: null, planId: null,
    });
    ov.phase = 'to_depot';
    if (purpose === 'charge') await this.reserveBay(ov);
  }

  private async sendRoute(
    ov: OpsVan,
    r: {
      purpose: 'drops' | 'depot' | 'charge' | 'reroute'; legs: Leg[]; lengthM: number; durationS: number; from: string; to: string; drops: number[]; trip: number | null; planId: Types.ObjectId | null;
      targetId?: string | null; createdBy?: string;
      /** Module ⑧: a pre-assigned id (a reroute after a drop) and keeping a reserved bay. */
      routeId?: string; keepBay?: boolean;
    },
  ): Promise<string> {
    const live = this.live(ov.code)!;
    const now = this.d.clock.now();
    if (!r.keepBay) await this.releaseBay(ov);
    // A route replaced mid-way (a reroute, a new trip) keeps its distance and energy (Trips today).
    if (ov.routeId) {
      await Route.updateOne(
        { routeId: ov.routeId, active: true },
        { $set: { endOdo: live.last.odo, kwh: Math.round((live.kwhCounter - ov.routeKwhStart) * 1000) / 1000 } },
      );
    }
    await Route.updateMany({ v: ov.code, active: true }, { $set: { active: false, endedAt: now }, $unset: { geom: '', nodeIds: '' } });
    const routeId = r.routeId ?? `R-${ov.code}-${now.getTime().toString(36)}`;
    await Route.create({
      v: ov.code, routeId, purpose: r.purpose, planId: r.planId, trip: r.trip, from: r.from, to: r.to, drops: r.drops,
      geom: r.legs.flatMap((l, i) => (i === 0 ? l.points : l.points.slice(1))), lengthM: Math.round(r.lengthM),
      startedAt: now, etaAt: new Date(now.getTime() + r.durationS * 1000), createdBy: r.createdBy ?? 'operations', targetId: r.targetId ?? null, active: true,
      startOdo: live.last.odo,
    });
    ov.routeId = routeId;
    ov.routeKwhStart = live.kwhCounter;
    if (r.purpose !== 'reroute') ov.reroute = null;
    else ov.pending = null;
    await this.cmd(ov.code, 'route', { routeId, purpose: r.purpose, legs: r.legs });
    return routeId;
  }

  /**
   * Module ④ (EXT-RTE-03): sends the van along the optimizer's route to the chosen charger,
   * replacing its current route; on arrival it charges there (a public hub, or a depot bay) to the
   * stop's top-up (`toPct`, never above the charging-policy target), then continues its remaining
   * drops. Resolves once the
   * route command is published.
   * Module ⑧: a depot stop reserves its bay at once (EXT-CHS-01 "reserved"); with `afterDrop`
   * (low charge, EXT-CMD-09) the van first delivers that drop, then takes the route from it.
   */
  async reroute(code: string, opt: RerouteOption, createdBy: string): Promise<{ routeId: string; bayN: number | null }> {
    const ov = this.vans.get(code);
    if (!ov) throw new Error(`unknown van ${code}`);
    // A fleet re-initialisation (simulator reconnect) resets every van's route: wait for it,
    // or it would replace this reroute.
    if (this.initialising) await this.initialising;
    let routeId = '';
    await this.serial(code, async () => {
      routeId = `R-${code}-${this.d.clock.now().getTime().toString(36)}`;
      ov.chargeTo = null;
      if (opt.afterDrop && opt.nodeId !== undefined) {
        ov.pending = { opt, routeId, createdBy };
        if (opt.kind === 'depot') await this.reserveBay(ov);
        return;
      }
      await this.sendReroute(ov, opt, routeId, createdBy, null);
    });
    return { routeId, bayN: opt.kind === 'depot' ? ov.bayN : null };
  }

  private async sendReroute(ov: OpsVan, opt: RerouteOption, routeId: string, createdBy: string, path: RerouteOption['path'] | null): Promise<void> {
    const live = this.live(ov.code);
    const p = path ?? opt.path;
    const leg: Leg = { kind: opt.kind === 'hub' ? 'hub' : 'depot', points: p.points.map(([x, y]) => [round1(x), round1(y)]), speeds: p.speeds, dwellS: 0 };
    const keepBay = opt.kind === 'depot' && ov.bayN !== null;
    await this.sendRoute(ov, {
      purpose: 'reroute', legs: [leg], lengthM: p.lengthM, durationS: p.durationS / TRAVEL_TIME_FACTOR,
      from: live ? (this.d.planner.placeOf(live.x, live.y) ?? 'On the road') : 'On the road', to: opt.name, drops: [], trip: null, planId: null,
      targetId: opt.kind === 'hub' ? opt.chargerId : 'depot', createdBy, routeId, keepBay,
    });
    ov.reroute = { kind: opt.kind, chargerId: opt.chargerId, powerKw: opt.powerKw, ...(opt.toPct !== undefined ? { toPct: opt.toPct } : {}) };
    ov.phase = 'to_charger';
    if (opt.kind === 'depot' && ov.bayN === null) await this.reserveBay(ov);
  }

  /** The stop after a drop: the route from where the van is now (the drop) to the charger. */
  private async sendPending(ov: OpsVan): Promise<void> {
    const pr = ov.pending;
    if (!pr) return;
    ov.pending = null;
    const live = this.live(ov.code);
    const start = live ? this.d.graph.nearest(live.x, live.y) : null;
    const p = start && pr.opt.nodeId !== undefined ? this.d.graph.shortestPath(start.osmId, pr.opt.nodeId) : null;
    if (!p) {
      this.d.log.warn('stop after drop: no route from the drop, using the original route', { van: ov.code });
      return this.sendReroute(ov, pr.opt, pr.routeId, pr.createdBy, null);
    }
    await this.sendReroute(ov, pr.opt, pr.routeId, pr.createdBy, { points: p.points, speeds: p.speeds, lengthM: p.lengthM, durationS: p.durationS });
  }

  /** Module ⑧: the van's charging plan hooks (set once the charging service exists). */
  setCharging(h: ChargingHooks | null): void {
    this.charging = h;
  }

  /** Settings › Charging policy (module ⑧): the target the next charges stop at. */
  setTargetPct(pct: number): void {
    this.targetPct = pct;
  }

  get aroundTheClock(): boolean {
    return this.d.aroundTheClock;
  }

  /** Is the van on its delivery shift at time t (a driver, and shift hours unless around the clock)? */
  works(code: string, t: number): boolean {
    const ov = this.vans.get(code);
    if (!ov?.driver) return false;
    if (this.d.aroundTheClock || this.isDemo(ov)) return true;
    const h = localHourOf(new Date(t));
    return h >= OPS.shiftStartHour && h < OPS.shiftEndHour;
  }

  /** A pending stop after a drop (for the incident's suggestion and tests). */
  pendingStop(code: string): { afterDrop: number; routeId: string } | null {
    const p = this.vans.get(code)?.pending;
    return p?.opt.afterDrop ? { afterDrop: p.opt.afterDrop.n, routeId: p.routeId } : null;
  }

  /** A fleet (re)initialisation is in progress. */
  get initialisingFleet(): boolean {
    return this.initialising !== null;
  }

  /** Resolves when no fleet (re)initialisation is in progress. */
  async whenInitialised(): Promise<void> {
    while (this.initialising) await this.initialising;
  }

  /** Charging-policy target, % (Settings › Charging policy). */
  get chargeTargetPct(): number {
    return this.targetPct;
  }

  /** The depot's road node (a reroute stop's top-up counts the way back there). */
  get depotNodeId(): number {
    return this.depotNode;
  }

  /** Vans at the depot waiting for a bay (charger status, EXT-OCM-04). */
  waitingForBay(): number {
    return [...this.vans.values()].filter((v) => v.phase === 'waiting_bay').length;
  }

  codeOf(id: string): string | null {
    for (const v of this.vans.values()) if (String(v.id) === id) return v.code;
    return null;
  }

  /**
   * Starts charging on the bay reserved for the van, else the lowest free working bay, or waits
   * for one. `toPct`: a planned top-up's target (module ⑧), else the policy target.
   */
  private async requestBay(ov: OpsVan, toPct?: number): Promise<void> {
    if (toPct !== undefined) ov.chargeTo = toPct;
    const bay =
      (await Bay.findOneAndUpdate({ orgId: this.orgId, state: 'reserved', vanId: ov.id }, { $set: { state: 'charging' } }, { sort: { n: 1 }, returnDocument: 'after' }).lean()) ??
      (await Bay.findOneAndUpdate({ orgId: this.orgId, state: 'free' }, { $set: { state: 'charging', vanId: ov.id } }, { sort: { n: 1 }, returnDocument: 'after' }).lean()) ??
      (await this.takeCompleteBay(ov));
    if (!bay) {
      ov.phase = 'waiting_bay';
      return;
    }
    ov.bayN = bay.n;
    ov.phase = 'charging';
    const target = Math.min(this.targetPct, ov.chargeTo ?? this.targetPct);
    ov.chargeTo = null;
    await this.cmd(ov.code, 'charge', { where: 'bay', bayN: bay.n, powerKw: bay.powerKw, targetPct: target });
  }

  /**
   * No free bay: a van that has finished charging ("complete", already unplugged) is moved off its
   * bay to the parking area, and the bay goes to this van. Without this, vans parked overnight on
   * their completed bays (shift mode) kept every bay taken and the others waited all night
   * (full-day test with the real operations module, 14 Dec 2026).
   */
  private async takeCompleteBay(ov: OpsVan) {
    const prev = await Bay.findOneAndUpdate(
      { orgId: this.orgId, state: 'complete' },
      { $set: { state: 'charging', vanId: ov.id } },
      { sort: { n: 1 }, returnDocument: 'before' },
    ).lean();
    if (!prev) return null;
    const moved = prev.vanId ? [...this.vans.values()].find((v) => v.id.equals(prev.vanId!)) : undefined;
    if (moved && moved.bayN === prev.n) moved.bayN = null;
    return { ...prev, state: 'charging' as const, vanId: ov.id };
  }

  /** Holds the lowest free bay for a van on its way to charge (EXT-CHS-01 "reserved"). */
  private async reserveBay(ov: OpsVan): Promise<void> {
    if (ov.bayN !== null) return;
    const bay = await Bay.findOneAndUpdate(
      { orgId: this.orgId, state: 'free' },
      { $set: { state: 'reserved', vanId: ov.id } },
      { sort: { n: 1 }, returnDocument: 'after' },
    ).lean();
    if (bay) ov.bayN = bay.n;
  }

  private async releaseBay(ov: OpsVan): Promise<void> {
    if (ov.bayN === null) return;
    await Bay.updateOne({ orgId: this.orgId, n: ov.bayN, vanId: ov.id }, { $set: { state: 'free', vanId: null, sessionId: null } });
    ov.bayN = null;
  }

  // ---- events --------------------------------------------------------------------------------

  private async onEvent(e: VanEventMsg): Promise<void> {
    const ov = this.vans.get(e.id);
    if (!ov) return;
    const now = this.d.clock.now();
    switch (e.type) {
      case 'drop_delivered': {
        const n = e.data.dropN;
        if (typeof n !== 'number') return;
        const route = await Route.findOne({ routeId: String(e.data.routeId) }, { planId: 1 }).lean();
        if (!route?.planId) return;
        await DayPlan.updateOne(
          { _id: route.planId, drops: { $elemMatch: { n, status: 'pending' } } },
          { $set: { 'drops.$.status': 'delivered', 'drops.$.deliveredAt': now } },
        );
        await this.syncDrops(ov.code);
        // A low-charge stop planned after this drop (EXT-CMD-09) starts now.
        if (ov.pending?.opt.afterDrop?.n === n) await this.sendPending(ov);
        return;
      }
      case 'plan_complete': {
        if (String(e.data.routeId) !== ov.routeId) return; // a superseded route
        await this.finishRoute(ov);
        const purpose = e.data.purpose;
        // A stop after a drop that the trip ended without reaching: go now.
        if (ov.pending) return this.sendPending(ov);
        if (purpose === 'reroute' && ov.reroute) {
          // Arrived at the chosen charger: plug in (a hub may queue the van; the simulator models it).
          const rr = ov.reroute;
          ov.reroute = null;
          // It charges what the stop was planned for (the top-up), never above the policy target.
          if (rr.kind === 'depot') return this.requestBay(ov, rr.toPct);
          ov.phase = 'charging';
          return this.cmd(ov.code, 'charge', { where: 'hub', chargerId: rr.chargerId!, powerKw: rr.powerKw, targetPct: Math.min(this.targetPct, rr.toPct ?? this.targetPct) });
        }
        if (purpose === 'depot' || purpose === 'charge') {
          ov.phase = 'parked';
          const soc = this.live(ov.code)?.last.soc ?? 0;
          if (purpose === 'charge') return this.requestBay(ov);
          if (this.offDuty(ov)) return this.offDutyAtDepot(ov, soc);
          if (soc < OPS.chargeBelowPct) return this.requestBay(ov);
          ov.phase = 'reloading';
          ov.readyAt = now.getTime() + OPS.reloadMin * 60_000;
          return;
        }
        return this.startNextTrip(ov);
      }
      case 'charge_complete': {
        if (ov.bayN !== null) await Bay.updateOne({ orgId: this.orgId, n: ov.bayN, vanId: ov.id }, { $set: { state: 'complete' } });
        if (!ov.driver || !this.shiftAllowed(ov)) {
          ov.phase = 'parked';
          return;
        }
        ov.phase = 'reloading';
        ov.readyAt = now.getTime();
        return;
      }
      default:
        return;
    }
  }

  private async finishRoute(ov: OpsVan): Promise<void> {
    if (!ov.routeId) return;
    const live = this.live(ov.code);
    await Route.updateOne(
      { routeId: ov.routeId },
      {
        $set: { active: false, endedAt: this.d.clock.now(), endOdo: live?.last.odo ?? null, kwh: live ? Math.round((live.kwhCounter - ov.routeKwhStart) * 1000) / 1000 : 0 },
        $unset: { geom: '', nodeIds: '' },
      },
    );
    ov.routeId = null;
  }

  /** Today's drop totals for the van (all of today's plans) → live daily totals. */
  private async syncDrops(code: string): Promise<void> {
    const plans = await DayPlan.find({ v: code, d: localDay(this.d.clock.now()) }, { drops: 1 }).lean();
    let total = 0;
    let done = 0;
    let onTime = 0;
    for (const p of plans)
      for (const dr of p.drops) {
        total++;
        if (dr.status === 'delivered') {
          done++;
          if (dr.deliveredAt && dr.deliveredAt <= dr.due) onTime++;
        }
      }
    this.d.ingest.setDrops(code, { total, done, onTime });
  }

  /** Mirrors bay hardware from the simulator: a fault takes the bay out, a repair frees it. */
  private async mirrorBays(bays: { n: number; hw: 'ok' | 'fault' }[]): Promise<void> {
    for (const b of bays) {
      if (b.hw === 'fault') {
        const res = await Bay.findOneAndUpdate(
          { orgId: this.orgId, n: b.n, state: { $ne: 'fault' } },
          { $set: { state: 'fault', fault: 'connector error', vanId: null, sessionId: null } },
        ).lean();
        // A van charging there is moved to another bay; one on its way gets another reservation.
        const ov = res?.vanId ? [...this.vans.values()].find((v) => v.id.equals(res.vanId!)) : undefined;
        if (ov) {
          ov.bayN = null;
          void this.serial(ov.code, () => (res!.state === 'reserved' ? this.reserveBay(ov) : this.requestBay(ov)));
        }
      } else {
        await Bay.updateOne({ orgId: this.orgId, n: b.n, state: 'fault' }, { $set: { state: 'free', fault: null, vanId: null } });
      }
    }
  }

  // ---- periodic ------------------------------------------------------------------------------

  private async tick(): Promise<void> {
    if (!this.simOnline || this.initialising) return;
    const now = this.d.clock.now().getTime();
    for (const ov of this.vans.values()) {
      if (ov.phase === 'unknown') void this.serial(ov.code, () => this.decide(ov));
      else if (ov.phase === 'waiting_bay') void this.serial(ov.code, () => this.requestBay(ov));
      else if (ov.phase === 'reloading' && now >= ov.readyAt) void this.serial(ov.code, () => this.startNextTrip(ov));
      else if (ov.phase === 'parked' && this.offDuty(ov)) {
        if (this.atDepot(ov.code) && this.parkedShouldCharge(ov, now)) void this.serial(ov.code, () => this.decide(ov));
      } else if (ov.phase === 'parked' && this.atDepot(ov.code)) {
        const soc = this.live(ov.code)?.last.soc ?? 0;
        void this.serial(ov.code, () => (soc >= OPS.chargeBelowPct ? this.startNextTrip(ov) : this.requestBay(ov)));
      }
    }
  }

  /** An off-duty van parked at the depot: its planned slot came (smart), or it is low (unmanaged). */
  private parkedShouldCharge(ov: OpsVan, now: number): boolean {
    if (this.charging?.smart()) return this.charging.isDue(ov.code, now, 0);
    return (this.live(ov.code)?.last.soc ?? 100) < this.targetPct - 5;
  }

  /** For status and tests. */
  phases(): Record<string, Phase> {
    return Object.fromEntries([...this.vans.values()].map((v) => [v.code, v.phase]));
  }
}
