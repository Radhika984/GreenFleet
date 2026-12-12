import { localDay } from '@greenfleet/shared';
import { VanDaily, VanEvent, VanState } from '../telemetry/model.js';
import { Van } from '../vans/model.js';
import { predictMaintenance, type MaintenanceInput } from './predict.js';

/** Gathers a van's inputs from the database and predicts its maintenance (served by module ⑦). */
export async function maintenanceFor(code: string, now: Date) {
  const van = await Van.findOne({ code }).lean();
  if (!van) return null;
  const state = await VanState.findOne({ v: code }, { last: 1 }).lean();
  const odoKm = (state?.last as { odo?: number } | undefined)?.odo ?? van.odoKmAtSeed;
  const from = localDay(now.getTime() - 14 * 86_400_000);
  const days = await VanDaily.find({ v: code, d: { $gte: from, $lt: localDay(now) } }, { km: 1, dropsDone: 1 }).lean();
  const km = days.reduce((a, d) => a + d.km, 0);
  const stops = days.reduce((a, d) => a + d.dropsDone, 0);
  const events = await VanEvent.find(
    { v: code, type: { $in: ['heat_event', 'battery_warm'] }, at: { $gte: new Date(now.getTime() - 30 * 86_400_000) } },
    { at: 1, type: 1 },
  ).lean();
  const input: MaintenanceInput = {
    now, odoKm, kmPerDay14: km / 14,
    lastTyreRotationKm: van.service?.lastTyreRotationKm ?? null,
    lastServiceAt: van.service?.lastServiceAt ?? null,
    lastServiceKm: van.service?.lastServiceKm ?? null,
    inServiceSince: van.inServiceSince,
    heatEvents: events.map((e) => ({ at: e.at, type: e.type as 'heat_event' | 'battery_warm' })),
    stopsPerKm: km > 0 ? stops / km : 0,
    regenShare: 0,
  };
  return { input, ...predictMaintenance(input) };
}
