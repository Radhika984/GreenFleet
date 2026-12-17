import { localDay } from '@greenfleet/shared';
import { VanDaily, VanEvent, VanState } from '../telemetry/model.js';
import { Van } from '../vans/model.js';
import { predictMaintenance, type MaintenanceInput, type MaintenanceItem } from './predict.js';

export interface VanMaintenance {
  input: MaintenanceInput;
  items: MaintenanceItem[];
  next: MaintenanceItem | null;
}

/**
 * Gathers the vans' inputs from the database and predicts their maintenance (EXT-VEH-05), in a
 * fixed number of queries whatever the fleet size (Fleet table, fleet summary). `codes` null = all.
 */
export async function maintenanceForMany(codes: string[] | null, now: Date): Promise<Map<string, VanMaintenance>> {
  const vf = codes ? { code: { $in: codes } } : {};
  const vans = await Van.find(vf, { code: 1, odoKmAtSeed: 1, service: 1, inServiceSince: 1 }).lean();
  const list = vans.map((v) => v.code);
  const states = new Map(
    (await VanState.find({ v: { $in: list } }, { v: 1, 'last.odo': 1 }).lean()).map((s) => [s.v, (s.last as { odo?: number } | undefined)?.odo]),
  );
  const from = localDay(now.getTime() - 14 * 86_400_000);
  const days = await VanDaily.aggregate<{ _id: string; km: number; stops: number }>([
    { $match: { v: { $in: list }, d: { $gte: from, $lt: localDay(now) } } },
    { $group: { _id: '$v', km: { $sum: '$km' }, stops: { $sum: '$dropsDone' } } },
  ]);
  const byVan = new Map(days.map((d) => [d._id, d]));
  const events = await VanEvent.find(
    { v: { $in: list }, type: { $in: ['heat_event', 'battery_warm'] }, at: { $gte: new Date(now.getTime() - 30 * 86_400_000) } },
    { v: 1, at: 1, type: 1 },
  ).lean();
  const out = new Map<string, VanMaintenance>();
  for (const van of vans) {
    const d = byVan.get(van.code);
    const km = d?.km ?? 0;
    const input: MaintenanceInput = {
      now, odoKm: states.get(van.code) ?? van.odoKmAtSeed, kmPerDay14: km / 14,
      lastTyreRotationKm: van.service?.lastTyreRotationKm ?? null,
      lastServiceAt: van.service?.lastServiceAt ?? null,
      lastServiceKm: van.service?.lastServiceKm ?? null,
      inServiceSince: van.inServiceSince,
      heatEvents: events.filter((e) => e.v === van.code).map((e) => ({ at: e.at, type: e.type as 'heat_event' | 'battery_warm' })),
      stopsPerKm: km > 0 ? (d?.stops ?? 0) / km : 0,
      regenShare: 0,
    };
    out.set(van.code, { input, ...predictMaintenance(input) });
  }
  return out;
}

/** One van's maintenance (Vehicle › Maintenance, work-order drafts); null for an unknown van. */
export async function maintenanceFor(code: string, now: Date): Promise<VanMaintenance | null> {
  return (await maintenanceForMany([code], now)).get(code) ?? null;
}
