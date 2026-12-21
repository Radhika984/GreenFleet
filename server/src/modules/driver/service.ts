import { IST_OFFSET_MS } from '@greenfleet/shared';
import type { Clock } from '../../core/clock.js';
import { AppError } from '../../core/errors.js';
import { Org } from '../../models/org.js';
import { User } from '../../models/user.js';
import { Charger } from '../chargers/model.js';
import { Incident, Push } from '../incidents/model.js';
import type { MessageService } from '../messages/service.js';
import { DayPlan, Route } from '../ops/model.js';
import { TRAVEL_TIME_FACTOR, type PathResult, type RoadGraph } from '../routing/graph.js';
import { nextInstruction } from '../routing/instruction.js';
import type { Ingest } from '../telemetry/ingest.js';
import { HealthMonthly } from '../telemetry/model.js';
import { Van } from '../vans/model.js';

/**
 * Driver app (EXT-DRV-01…07; docs/data-api.md §6.7): the Now, Today and My van tabs for one van.
 * A driver sees their own van; a dispatcher may open any van read-only (Q3).
 * The route shown is the real road path from the van's position to its current target (the
 * charger of an active reroute, else the next drop, else the depot), with the turn instruction
 * from the OSM street names (routing/instruction.ts).
 */

export interface DriverDeps {
  clock: Clock;
  ingest: Ingest;
  graph: RoadGraph;
  messages: Pick<MessageService, 'unreadFor'>;
  hubStatus: (id: string) => { free: number; queue: number; connectors: number } | null;
  freeBays: () => number;
  nextService: (code: string) => Promise<{ label: string; days: number | null; title: string | null }>;
}

const ALERT_TITLE: Record<string, string> = { battery_heat: 'Battery running hot', low_charge: 'Charge is low' };
const r1 = (n: number) => Math.round(n * 10) / 10;
const hhmm = (t: number) => new Date(t + IST_OFFSET_MS).toISOString().slice(11, 16);

interface Target {
  kind: 'hub' | 'depot' | 'drop';
  name: string;
  nodeId: number;
  label: string;
  /** Known arrival (a reroute's push, rescaled in demo time), else estimated from the path. */
  arriveAt: number | null;
}

export class DriverService {
  constructor(private readonly d: DriverDeps) {}

  /** The van a request may see: a driver's own van, or (dispatcher) the one asked for, read-only. */
  async resolveVan(user: { role: 'dispatcher' | 'driver'; vanId?: string | null }, asked: string | undefined): Promise<{ code: string; readOnly: boolean }> {
    if (user.role === 'driver') {
      if (!user.vanId) throw new AppError(403, 'FORBIDDEN', "You don't have a van assigned. Ask your dispatcher.");
      if (asked && asked !== user.vanId) throw new AppError(403, 'FORBIDDEN', 'You can only see your own van.');
      return { code: user.vanId, readOnly: false };
    }
    if (!asked) throw new AppError(400, 'VALIDATION', 'Pick a van.', { van: 'Required' });
    if (!(await Van.exists({ code: asked }))) throw new AppError(404, 'NOT_FOUND', 'Vehicle not found.');
    return { code: asked, readOnly: true };
  }

  async state(code: string, readOnly: boolean) {
    const now = this.d.clock.now().getTime();
    const van = await Van.findOne({ code }, { code: 1, plate: 1, driverId: 1 }).lean();
    if (!van) throw new AppError(404, 'NOT_FOUND', 'Vehicle not found.');
    const driver = van.driverId ? await User.findById(van.driverId, { name: 1 }).lean() : null;
    const org = await Org.findOne({}, { dispatchPhone: 1, 'depot.nodeId': 1 }).lean();
    const live = this.d.ingest.vans.get(code);
    const soh = await HealthMonthly.findOne({ v: code }, { soh: 1 }).sort({ m: -1 }).lean();

    // An open incident whose reroute is on its way: the alert card, the target and the push.
    const inc = await Incident.findOne(
      { vanId: code, state: 'open', type: { $in: ['battery_heat', 'low_charge'] }, 'reroute.routeId': { $ne: null }, 'reroute.arrivedAt': null },
      { code: 1, type: 1, reroute: 1, facts: 1, severity: 1 },
    ).sort({ severity: 1, openedAt: -1 }).lean();
    const route = await Route.findOne({ v: code, active: true }, { routeId: 1, purpose: 1, targetId: 1, to: 1, drops: 1, etaAt: 1 }).lean();
    const push = inc?.reroute?.pushId ? await Push.findOne({ pushId: inc.reroute.pushId }, { pushId: 1, payload: 1, acks: 1 }).lean() : null;
    const pushArrive = (push?.payload as { route?: { arriveAt?: string } } | undefined)?.route?.arriveAt;

    let target: Target | null = null;
    if (inc && route?.purpose === 'reroute' && route.routeId === inc.reroute?.routeId) {
      target = await this.chargerTarget(route.targetId ?? null, route.to, inc.reroute?.bayN ?? null, org?.depot?.nodeId ?? null);
      if (target && pushArrive) target.arriveAt = Date.parse(pushArrive);
    } else if (route) {
      target = await this.routeTarget(code, route, org?.depot?.nodeId ?? null);
    }

    let routeView = null;
    if (target && live) {
      const from = this.d.graph.nearest(live.x, live.y);
      const path = from && from.osmId !== target.nodeId ? this.d.graph.shortestPath(from.osmId, target.nodeId) : null;
      if (path) routeView = this.routeView(path, target, live.x, live.y, Math.max(1, live.last.ts ?? 1), now);
    }

    const alert = inc && target && (target.kind === 'hub' || target.kind === 'depot')
      ? {
          incidentCode: inc.code,
          tone: inc.type === 'battery_heat' ? 'critical' : 'watch',
          title: ALERT_TITLE[inc.type] ?? 'Charging stop',
          body: inc.reroute?.afterDrop
            ? `Top up at ${target.kind === 'depot' ? 'the depot' : target.name} after drop ${inc.reroute.afterDrop}.`
            : `${target.kind === 'depot' ? 'Return to the depot' : `Head to ${target.name}`} now.${target.kind === 'depot' && inc.reroute?.bayN ? ` Bay ${inc.reroute.bayN} is held for you.` : ''}`,
        }
      : null;

    const appAck = push?.acks?.find((a) => a.device === 'driver app');
    const navigating = push && appAck ? { arriveAt: pushArrive ?? null, at: appAck.at ? new Date(appAck.at).toISOString() : null } : null;
    const name = driver?.name ?? null;
    return {
      van: {
        code, plate: van.plate, driverName: name, firstName: name ? name.split(/\s+/)[0] : null,
        sohPct: soh ? r1(soh.soh) : null, nextService: await this.d.nextService(code),
      },
      readOnly,
      dispatchPhone: org?.dispatchPhone ?? null,
      alert,
      messages: await this.d.messages.unreadFor(code, 3),
      // Where the map draws the van between the 1 Hz van:update events; 30× only for a demo incident van.
      position: live ? { x: r1(live.x), y: r1(live.y), hdg: live.last.hdg, status: this.d.ingest.status(live) } : null,
      timeScale: Math.max(1, live?.last.ts ?? 1),
      route: routeView,
      tiles: live
        ? { socPct: r1(live.last.soc), packC: r1(live.last.tp), rangeKm: Math.round(this.d.ingest.rangeKm(live)), hot: live.last.tp >= 40, stale: this.d.ingest.isStale(live) }
        : { socPct: null, packC: null, rangeKm: null, hot: false, stale: true },
      pendingPushId: push && !appAck ? push.pushId : null,
      navigating,
    };
  }

  private async chargerTarget(targetId: string | null, name: string, bayN: number | null, depotNode: number | null): Promise<Target | null> {
    if (targetId === 'depot' || targetId === null) {
      if (depotNode === null) return null;
      return { kind: 'depot', name, nodeId: depotNode, label: bayN ? `Bay ${bayN} held` : `${this.d.freeBays()} free`, arriveAt: null };
    }
    const c = await Charger.findById(targetId, { displayName: 1, nodeId: 1 }).lean().catch(() => null);
    if (!c) return null;
    const st = this.d.hubStatus(targetId);
    return {
      kind: 'hub', name: c.displayName, nodeId: c.nodeId,
      label: st ? (st.free > 0 ? `${st.free} free` : `Queue of ${st.queue}`) : 'queue is estimated', arriveAt: null,
    };
  }

  private async routeTarget(code: string, route: { purpose: string; targetId?: string | null; to: string; drops: number[]; etaAt: Date }, depotNode: number | null): Promise<Target | null> {
    if (route.purpose === 'drops') {
      const plan = await DayPlan.findOne({ v: code, state: 'active' }, { drops: 1 }).sort({ 'shift.start': -1 }).lean();
      const next = (plan?.drops ?? []).filter((d) => route.drops.includes(d.n) && d.status === 'pending').sort((a, b) => a.n - b.n)[0];
      if (next) return { kind: 'drop', name: [next.place, next.street].filter(Boolean).join(', ') || `Drop ${next.n}`, nodeId: next.nodeId, label: `Drop ${next.n}`, arriveAt: null };
      if (depotNode === null) return null;
      return { kind: 'depot', name: 'Depot', nodeId: depotNode, label: 'Depot', arriveAt: route.etaAt.getTime() };
    }
    if (route.purpose === 'reroute') return this.chargerTarget(route.targetId ?? null, route.to, null, depotNode);
    if (depotNode === null) return null;
    return { kind: 'depot', name: 'Depot', nodeId: depotNode, label: `${this.d.freeBays()} free`, arriveAt: route.etaAt.getTime() };
  }

  private routeView(path: PathResult, target: Target, x: number, y: number, timeScale: number, now: number) {
    const ins = nextInstruction(path, x, y);
    const driveS = path.durationS / TRAVEL_TIME_FACTOR / timeScale;
    const arriveAt = target.arriveAt !== null && target.arriveAt > now ? target.arriveAt : now + driveS * 1000;
    const end = this.d.graph.xyOf(target.nodeId);
    return {
      paths: [[[Math.round(x * 10) / 10, Math.round(y * 10) / 10], ...path.points.map(([px, py]) => [Math.round(px * 10) / 10, Math.round(py * 10) / 10])]],
      instruction: { text: ins.text, turn: ins.turn, street: ins.street, inM: Math.round(ins.inM) },
      distanceM: Math.round(ins.remainingM),
      etaMin: Math.max(1, Math.ceil((arriveAt - now) / 60_000)),
      arriveAt: new Date(arriveAt).toISOString(),
      arriveText: hhmm(arriveAt),
      target: { kind: target.kind, name: target.name, label: target.label, x: Math.round(end.x * 10) / 10, y: Math.round(end.y * 10) / 10 },
    };
  }

  /** Today tab (EXT-DRV-05): the van's drops from its active plan, and the charging stop if one is on its way. */
  async today(code: string) {
    const plan = await DayPlan.findOne({ v: code, state: 'active' }, { drops: 1, shift: 1 }).sort({ 'shift.start': -1 }).lean();
    const drops = plan?.drops ?? [];
    const inc = await Incident.findOne(
      { vanId: code, state: 'open', 'reroute.routeId': { $ne: null }, 'reroute.arrivedAt': null },
      { reroute: 1, facts: 1 },
    ).lean();
    const route = inc ? await Route.findOne({ routeId: inc.reroute!.routeId }, { to: 1, targetId: 1 }).lean() : null;
    const items: Record<string, unknown>[] = [];
    if (inc && route) {
      const chargeMin = (inc.facts as { chargeMin?: number } | null)?.chargeMin ?? null;
      items.push({
        kind: 'charge', title: `Charging stop · ${route.targetId === 'depot' ? 'Depot' : route.to}`,
        sub: `Added ${hhmm(new Date(inc.reroute!.sentAt!).getTime())}${chargeMin ? ` · about ${chargeMin} min` : ''}`,
        afterDrop: inc.reroute!.afterDrop ?? null, status: 'pending',
      });
    }
    const view = (dr: (typeof drops)[number]) => ({
      kind: 'drop', n: dr.n, place: [dr.place, dr.street].filter(Boolean).join(', ') || null, parcels: dr.parcels,
      due: new Date(dr.due).toISOString(), dueText: hhmm(new Date(dr.due).getTime()), status: dr.status,
      deliveredAt: dr.deliveredAt ? new Date(dr.deliveredAt).toISOString() : null,
      deliveredText: dr.deliveredAt ? hhmm(new Date(dr.deliveredAt).getTime()) : null,
    });
    const pending = drops.filter((d) => d.status === 'pending').sort((a, b) => a.n - b.n).map(view);
    const closed = drops.filter((d) => d.status !== 'pending').sort((a, b) => a.n - b.n).map(view);
    return { done: drops.filter((d) => d.status === 'delivered').length, total: drops.length, items: [...items, ...pending, ...closed] };
  }
}
