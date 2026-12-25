import type { Types } from 'mongoose';
import { IST_OFFSET_MS, localDay, localMidnight } from '@greenfleet/shared';
import type { Logger } from '../core/log.js';
import { Counter } from '../models/counter.js';
import { Incident } from '../modules/incidents/model.js';
import { VanEvent } from '../modules/telemetry/model.js';
import { WorkOrder, Workshop, WorkshopQueue } from '../modules/workorders/model.js';
import { woCode } from '../modules/workorders/service.js';

/**
 * Seeded completed work orders: one per seeded maintenance event in the
 * history (service, tyre rotation, battery heat event), oldest first, numbered from WO-0101,
 * flagged seeded, with real dates and workshops, so Vehicle › Maintenance has history from day
 * one and live numbers continue after them. Each also has a "done" entry in its workshop's queue.
 *
 * Mapping:
 *   service       → "Scheduled service", Tata Motors service (the OEM), done at the event time.
 *   tyre_rotation → "Tyre rotation", Depot workshop, done at the event time.
 *   heat_event    → "Battery cooling system inspection", Tata Motors service; raised at the event,
 *                   done at the next 08:00 (assumption: the history records the heat event, not
 *                   the inspection, so the inspection is placed at the start of the next shift).
 *                   Linked to the seeded incident of that van within ±2 h, if there is one.
 * Re-running replaces the seeded orders; live orders are never touched, and a seeded number is
 * never one a live order already uses. Numbered backwards so they end at WO-0192 (see SEEDED_WO_LAST).
 */

/**
 * The seeded orders end at WO-0192, so the first live order is always WO-0193, as in the design.
 * They are numbered backwards from it: how many there are depends on the
 * seed date (services, tyre rotations and heat events inside the 13 months), so numbering forward
 * from a fixed WO-0068 reached WO-0192 only on some dates.
 */
export const SEEDED_WO_LAST = 192;

const KINDS = {
  service: { task: 'Scheduled service', kind: 'oem' as const },
  tyre_rotation: { task: 'Tyre rotation', kind: 'depot' as const },
  heat_event: { task: 'Battery cooling system inspection', kind: 'oem' as const },
};

const nextShiftStart = (t: number): number => {
  const day = localDay(t);
  const today8 = localMidnight(day).getTime() + 8 * 3_600_000;
  return t < today8 ? today8 : today8 + 86_400_000;
};
const label = (t: number) => {
  const d = new Date(t + IST_OFFSET_MS);
  return `${d.toISOString().slice(0, 10)} ${d.toISOString().slice(11, 16)}`;
};

export async function seedWorkOrders(o: { log: Logger; orgId: Types.ObjectId }): Promise<{ count: number; first: string | null; last: string | null }> {
  const workshops = await Workshop.find({ orgId: o.orgId }, { name: 1, kind: 1 }).lean();
  const byKind = new Map(workshops.map((w) => [w.kind, w]));
  const events = await VanEvent.find({ seeded: true, type: { $in: ['service', 'tyre_rotation', 'heat_event'] as ('service' | 'tyre_rotation' | 'heat_event')[] } }, { v: 1, type: 1, at: 1, data: 1 }).sort({ at: 1, v: 1 }).lean();

  const old = await WorkOrder.find({ seeded: true }, { _id: 1 }).lean();
  await WorkshopQueue.deleteMany({ workOrderId: { $in: old.map((w) => w._id) } });
  await WorkOrder.deleteMany({ seeded: true });

  const taken = new Set((await WorkOrder.find({}, { code: 1 }).lean()).map((w) => w.code));
  const incidents = await Incident.find({ seeded: true }, { code: 1, vanId: 1, openedAt: 1 }).lean();
  const eligible = events.flatMap((e) => {
    const k = KINDS[e.type as keyof typeof KINDS];
    const ws = byKind.get(k.kind);
    return ws ? [{ e, k, ws }] : [];
  });
  // Numbers from the newest event backwards, ending at WO-0192 (a number a live order already
  // uses is skipped), so the seeded range ends just before the first live order WO-0193.
  const numbers: number[] = [];
  let n = SEEDED_WO_LAST + 1;
  for (let i = 0; i < eligible.length; i++) {
    do n--;
    while (taken.has(woCode(n)) && n > 1);
    if (n < 1) throw new Error('seed work orders: more seeded orders than numbers below WO-0193');
    numbers.unshift(n);
  }
  const orders = [];
  for (const [i, { e, k, ws }] of eligible.entries()) {
    const at = e.at.getTime();
    const doneAt = e.type === 'heat_event' ? nextShiftStart(at) : at;
    const inc = e.type === 'heat_event' ? incidents.find((i) => i.vanId === e.v && Math.abs(i.openedAt.getTime() - at) <= 2 * 3_600_000) : undefined;
    orders.push({
      orgId: o.orgId, code: woCode(numbers[i]!), vanId: e.v, task: k.task, workshopId: ws._id, workshopName: ws.name,
      slot: { id: 'seeded', label: label(doneAt), at: new Date(doneAt) },
      incidentId: inc?._id ?? null, incidentCode: inc?.code ?? null, coverVanId: null, driverPushId: null,
      sentToWorkshopAt: new Date(at), status: 'completed', completedAt: new Date(doneAt), createdBy: null, createdAt: new Date(at), seeded: true,
      seededAssumptions: e.type === 'heat_event' ? ['Made from a seeded heat event; the inspection is placed at the next 08:00.'] : ['Made from a seeded maintenance event.'],
    });
  }
  const docs = orders.length ? await WorkOrder.insertMany(orders) : [];
  if (docs.length) {
    await WorkshopQueue.insertMany(
      docs.map((w) => ({
        orgId: o.orgId, workshopId: w.workshopId, workOrderId: w._id, code: w.code, vanId: w.vanId, task: w.task,
        slotLabel: w.slot!.label, slotAt: w.slot!.at, sentAt: w.sentToWorkshopAt!, status: 'done', seeded: true,
      })),
    );
  }
  // The counter continues after the seeded range or the highest live order, whichever is higher.
  // Set (not $max), so moving the seeded range down (WO-0101 → WO-0068) also moves the counter.
  const liveMax = [...taken].reduce((m, c) => Math.max(m, Number(c.slice(3)) || 0), 0);
  await Counter.updateOne({ _id: 'WO' }, { $set: { seq: Math.max(SEEDED_WO_LAST, liveMax) } }, { upsert: true });
  const first = docs[0]?.code ?? null;
  const last = docs[docs.length - 1]?.code ?? null;
  o.log.info('seed work orders', { count: docs.length, first, last, linkedIncidents: orders.filter((x) => x.incidentCode).length });
  return { count: docs.length, first, last };
}
