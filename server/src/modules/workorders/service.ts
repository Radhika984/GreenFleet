import { randomUUID } from 'node:crypto';
import mongoose, { Types } from 'mongoose';
import { IST_OFFSET_MS, localDay, localMidnight } from '@greenfleet/shared';
import { recordAudit } from '../../core/audit.js';
import type { Clock } from '../../core/clock.js';
import { AppError } from '../../core/errors.js';
import type { Logger } from '../../core/log.js';
import { Counter, nextSeq } from '../../models/counter.js';
import { User } from '../../models/user.js';
import { Incident, Push } from '../incidents/model.js';
import { maintenanceFor } from '../maintenance/load.js';
import type { MaintenanceItem } from '../maintenance/predict.js';
import type { NotifyInput } from '../notifications/service.js';
import { DayPlan } from '../ops/model.js';
import { Van } from '../vans/model.js';
import { WorkOrder, Workshop, WorkshopQueue } from './model.js';

/**
 * Work orders (EXT-VEH-08, design-lock §3.5 screens 14–15, A9).
 *
 * Draft: the next number (A9: shown as a preview, assigned atomically on create), the task
 * prefilled from the incident or the van's next predicted maintenance item, the org's
 * workshops, and the "When" slots:
 *   - "After today's shift (hh:mm)": the last pending drop's due time of the van's active
 *     delivery plan + 30 min to return, rounded up to the quarter hour; without an active plan,
 *     the 20:00 shift end. Offered only while it is ahead.
 *   - "Tomorrow 08:00": the next shift start.
 * The cover van ("covers its drops", EXT-VEH-09) comes from the charging scheduler (module ⑧)
 * for the chosen slot; null (no line) when the van has no drops then or no van qualifies.
 *
 * Create: in one transaction the number from the `WO` counter, the order, the workshop's in-app
 * queue entry and the audit record; then a push to the driver's app (kind work_order), a bell row; from a driver report, the report is resolved and linked
 *.
 */

export const TASK_FOR_INCIDENT: Record<string, string> = {
  battery_heat: 'Battery cooling system inspection',
  pack_hot: 'Battery cooling system inspection',
  low_charge: 'Battery and charging check',
  idle: 'Vehicle check',
  telemetry_delay: 'Telematics unit check',
  charger_fault: 'Charging inlet check',
};
export const TASK_FOR_REPORT: Record<string, string> = {
  'Battery or charging': 'Battery and charging check',
  'Warning light': 'Warning light diagnosis',
  'Tyre or brakes': 'Tyre and brake check',
  Damage: 'Damage inspection',
  'Delivery problem': 'Vehicle check',
  Other: 'Vehicle check',
};
export const TASK_FOR_PREDICTED: Record<MaintenanceItem['key'], string> = {
  cooling: 'Battery cooling system inspection',
  tyres: 'Tyre rotation',
  brakes: 'Brake pad check',
  service: 'Scheduled service',
};

const SHIFT_START_H = 8;
export const SHIFT_END_H = 20;
export const RETURN_MS = 30 * 60_000;
const QUARTER = 15 * 60_000;

export interface Slot {
  id: 'after_shift' | 'tomorrow_0800';
  label: string;
  at: string;
}

const hhmm = (t: number) => new Date(t + IST_OFFSET_MS).toISOString().slice(11, 16);
export const woCode = (n: number) => `WO-${String(n).padStart(4, '0')}`;

export interface WorkOrderActor {
  id: string;
  name: string;
  requestId: string | null;
}

export class WorkOrderService {
  constructor(
    private readonly d: {
      orgId: Types.ObjectId;
      clock: Clock;
      log: Logger;
      emit: (room: string, event: string, payload: unknown) => void;
      notify?: (n: NotifyInput) => Promise<void>;
      resolveReport?: (code: string, woCode: string, by: { id: string; name: string }) => Promise<void>;
      /** Module ⑧: the cover van for the slot (EXT-VEH-09). */
      cover?: (vanCode: string, slotAt: number) => Promise<{ vanCode: string; drops: number; offRoadH: number } | null>;
    },
  ) {}

  async slots(vanCode: string): Promise<Slot[]> {
    const now = this.d.clock.now().getTime();
    const today = localDay(now);
    const midnight = localMidnight(today).getTime();
    const plan = await DayPlan.findOne({ v: vanCode, state: 'active' }, { drops: 1 }).sort({ 'shift.start': -1 }).lean();
    const lastDue = plan?.drops.length ? Math.max(...plan.drops.map((x) => new Date(x.due).getTime())) : null;
    const end = lastDue !== null ? Math.ceil((lastDue + RETURN_MS) / QUARTER) * QUARTER : midnight + SHIFT_END_H * 3_600_000;
    const out: Slot[] = [];
    if (end > now && localDay(end) === today) out.push({ id: 'after_shift', label: `After today's shift (${hhmm(end)})`, at: new Date(end).toISOString() });
    const tomorrow = midnight + 86_400_000 + SHIFT_START_H * 3_600_000;
    out.push({ id: 'tomorrow_0800', label: 'Tomorrow 08:00', at: new Date(tomorrow).toISOString() });
    return out;
  }

  private async taskFor(vanCode: string, incidentCode: string | undefined): Promise<string> {
    if (incidentCode) {
      const inc = await Incident.findOne({ code: incidentCode, vanId: vanCode }, { type: 1, facts: 1 }).lean();
      if (inc) {
        if (inc.type === 'driver_report') return TASK_FOR_REPORT[String((inc.facts as { issue?: string })?.issue)] ?? 'Vehicle check';
        return TASK_FOR_INCIDENT[inc.type] ?? 'Vehicle check';
      }
    }
    const m = await maintenanceFor(vanCode, this.d.clock.now());
    return m?.next ? TASK_FOR_PREDICTED[m.next.key] : '';
  }

  async draft(vanCode: string, incidentCode?: string, slotId?: string) {
    if (!(await Van.exists({ code: vanCode }))) throw new AppError(404, 'NOT_FOUND', 'Van not found.');
    const [counter, workshops, slots, task] = await Promise.all([
      Counter.findById('WO').lean(),
      Workshop.find({ orgId: this.d.orgId }, { name: 1, kind: 1 }).sort({ kind: -1, name: 1 }).lean(),
      this.slots(vanCode),
      this.taskFor(vanCode, incidentCode),
    ]);
    const slot = slots.find((x) => x.id === slotId) ?? slots[0];
    const cover = slot && this.d.cover ? await this.d.cover(vanCode, new Date(slot.at).getTime()) : null;
    return {
      nextCode: woCode((counter?.seq ?? 0) + 1),
      task,
      workshops: workshops.map((w) => ({ id: w._id.toString(), name: w.name, kind: w.kind })),
      slots,
      slotId: slot?.id ?? null,
      cover,
    };
  }

  async create(input: { vanCode: string; task: string; workshopId: string; slotId: string; incidentCode?: string | undefined }, by: WorkOrderActor) {
    const van = await Van.findOne({ code: input.vanCode }, { driverId: 1 }).lean();
    if (!van) throw new AppError(400, 'VALIDATION', 'That van does not exist.', { vanCode: 'That van does not exist.' });
    const workshop = Types.ObjectId.isValid(input.workshopId)
      ? await Workshop.findOne({ _id: new Types.ObjectId(input.workshopId), orgId: this.d.orgId }).lean()
      : null;
    if (!workshop) throw new AppError(400, 'VALIDATION', 'Choose a workshop.', { workshopId: 'Choose a workshop.' });
    const slot = (await this.slots(input.vanCode)).find((s) => s.id === input.slotId);
    if (!slot) throw new AppError(400, 'VALIDATION', 'That time is no longer available.', { slotId: 'That time is no longer available.' });
    let incident: { _id: Types.ObjectId; code: string; type: string; state: string } | null = null;
    if (input.incidentCode) {
      incident = await Incident.findOne({ code: input.incidentCode, vanId: input.vanCode }, { code: 1, type: 1, state: 1 }).lean();
      if (!incident) throw new AppError(400, 'VALIDATION', 'That incident is not for this van.', { incidentCode: 'That incident is not for this van.' });
    }

    const cover = this.d.cover ? await this.d.cover(input.vanCode, new Date(slot.at).getTime()) : null;

    // A9 + owner (13 Dec 2026): the number, the order, the workshop queue entry and the audit are
    // one transaction, so a failed save never skips a number.
    const createdAt = this.d.clock.now();
    const driver = van.driverId ? await User.findById(van.driverId, { name: 1 }).lean() : null;
    const pushId = driver ? randomUUID() : null;
    const session = await mongoose.startSession();
    let code = '';
    let woId: Types.ObjectId | null = null;
    try {
      await session.withTransaction(async () => {
        code = woCode(await nextSeq('WO', session));
        const [wo] = await WorkOrder.create(
          [{
            orgId: this.d.orgId, code, vanId: input.vanCode, task: input.task, workshopId: workshop._id, workshopName: workshop.name,
            slot: { id: slot.id, label: slot.label, at: new Date(slot.at) }, incidentId: incident?._id ?? null, incidentCode: incident?.code ?? null,
            coverVanId: cover?.vanCode ?? null, driverPushId: pushId, sentToWorkshopAt: createdAt, status: 'open', createdBy: new Types.ObjectId(by.id), createdAt, seeded: false,
          }],
          { session },
        );
        woId = wo!._id;
        await WorkshopQueue.create(
          [{ orgId: this.d.orgId, workshopId: workshop._id, workOrderId: wo!._id, code, vanId: input.vanCode, task: input.task, slotLabel: slot.label, slotAt: new Date(slot.at), sentAt: createdAt, status: 'queued' }],
          { session },
        );
        await recordAudit(
          {
            orgId: this.d.orgId, actor: { type: 'user', id: by.id }, action: 'work_order.create', target: { type: 'work_order', id: code },
            after: { van: input.vanCode, task: input.task, workshop: workshop.name, slot: slot.label, incident: incident?.code ?? null, sentToWorkshop: true, coverVan: cover?.vanCode ?? null }, requestId: by.requestId,
          },
          this.d.clock,
          session,
        );
      });
    } catch (err) {
      this.d.log.error('work order not saved', { van: input.vanCode, err });
      if ((err as { code?: number }).code === 11000) throw new AppError(409, 'CONFLICT', "Couldn't save the work order. Try again.");
      throw err;
    } finally {
      await session.endSession();
    }
    if (!woId) throw new AppError(500, 'INTERNAL', "Couldn't save the work order. Try again.");

    // The driver's app (and the simulated phone) get the work order as a push.
    if (driver && pushId) {
      const alert = { title: `Work order ${code}`, body: `${input.task} · ${workshop.name} · ${slot.label}` };
      await Push.create({ pushId, vanId: input.vanCode, incidentId: incident?._id ?? null, kind: 'work_order', payload: { workOrder: code }, sentAt: createdAt });
      this.d.emit(`van:${input.vanCode}`, 'driver:push', { pushId, kind: 'work_order', alert, workOrder: { code, task: input.task, workshop: workshop.name, slot: slot.label } });
    }
    // The bell row (the workshop itself was notified through its queue, above).
    await this.d.notify?.({
      kind: 'work_order', refType: 'work_order', refId: code, title: `Work order ${code} · ${input.vanCode}`,
      sub: `${input.task} · ${workshop.name} · ${slot.label}`, tone: 'accent', href: `/vehicles/${input.vanCode}?tab=maintenance`, at: createdAt,
    });

    if (incident?.type === 'driver_report' && incident.state === 'open' && this.d.resolveReport) {
      await this.d.resolveReport(incident.code, code, { id: by.id, name: by.name });
    }
    this.d.log.info('work order created', { code, van: input.vanCode, workshop: workshop.name, slot: slot.id, incident: incident?.code ?? null, driverNotified: !!driver });
    return { code, createdAt: createdAt.toISOString(), driverNotified: !!driver, sentTo: { workshop: workshop.name, at: createdAt.toISOString() } };
  }

  /** A van's work orders, newest first (Vehicle › Maintenance), with "Sent to {workshop}" and its time. */
  async listForVan(vanCode: string, limit = 50) {
    if (!(await Van.exists({ code: vanCode }))) throw new AppError(404, 'NOT_FOUND', 'Van not found.');
    const docs = await WorkOrder.find({ vanId: vanCode }).sort({ createdAt: -1, code: -1 }).limit(limit).lean();
    return docs.map((w) => ({
      code: w.code, task: w.task, workshop: w.workshopName, slot: w.slot?.label ?? '', slotAt: w.slot?.at?.toISOString() ?? null,
      status: w.status, createdAt: w.createdAt.toISOString(), completedAt: w.completedAt?.toISOString() ?? null,
      sentTo: w.sentToWorkshopAt ? { workshop: w.workshopName, at: w.sentToWorkshopAt.toISOString() } : null,
      incidentCode: w.incidentCode ?? null, seeded: w.seeded === true,
    }));
  }

  async workshops() {
    const list = await Workshop.find({ orgId: this.d.orgId }, { name: 1, kind: 1 }).sort({ kind: -1, name: 1 }).lean();
    const counts = await WorkshopQueue.aggregate<{ _id: Types.ObjectId; n: number }>([
      { $match: { orgId: this.d.orgId, status: 'queued' } },
      { $group: { _id: '$workshopId', n: { $sum: 1 } } },
    ]);
    const queued = new Map(counts.map((c) => [c._id.toString(), c.n]));
    return list.map((w) => ({ id: w._id.toString(), name: w.name, kind: w.kind, queued: queued.get(w._id.toString()) ?? 0 }));
  }

  /** A workshop's in-app queue: open orders by slot time, then the latest done. */
  async queue(workshopId: string, limit = 50) {
    if (!Types.ObjectId.isValid(workshopId)) throw new AppError(404, 'NOT_FOUND', 'Workshop not found.');
    const ws = await Workshop.findOne({ _id: new Types.ObjectId(workshopId), orgId: this.d.orgId }, { name: 1 }).lean();
    if (!ws) throw new AppError(404, 'NOT_FOUND', 'Workshop not found.');
    const [queued, done] = await Promise.all([
      WorkshopQueue.find({ workshopId: ws._id, status: 'queued' }).sort({ slotAt: 1 }).limit(limit).lean(),
      WorkshopQueue.find({ workshopId: ws._id, status: 'done' }).sort({ slotAt: -1 }).limit(10).lean(),
    ]);
    const view = (q: (typeof queued)[number]) => ({
      code: q.code, vanId: q.vanId, task: q.task, slot: q.slotLabel, slotAt: q.slotAt.toISOString(), sentAt: q.sentAt.toISOString(), status: q.status, seeded: q.seeded === true,
    });
    return { workshop: { id: ws._id.toString(), name: ws.name }, queued: queued.map(view), done: done.map(view) };
  }
}
