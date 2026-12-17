import { Types } from 'mongoose';
import { factors } from '@greenfleet/shared';
import { recordAudit } from '../../core/audit.js';
import type { Clock } from '../../core/clock.js';
import { AppError } from '../../core/errors.js';
import type { Logger } from '../../core/log.js';
import { Counter } from '../../models/counter.js';
import { User } from '../../models/user.js';
import type { NotifyInput } from '../notifications/service.js';
import { Van } from './model.js';

/**
 * Add vehicle (EXT-FLT-07, EXT-SIM-05; design-lock §5.6) and the driver list for its select.
 * The van gets the next EV number, starts at the depot fully charged (ops assumption) and joins
 * the running simulation at once (`cmd add_van`). Audited; a bell row.
 */

/** "UP16 EV 4821": state, district, series, number (the design's format). */
export const PLATE = /^([A-Z]{2})\s*(\d{1,2})\s*([A-Z](?:\s*[A-Z]){0,2})\s*(\d{4})$/;

export function normalisePlate(raw: string): string | null {
  const m = PLATE.exec(raw.trim().toUpperCase().replace(/[-.]/g, ' ').replace(/\s+/g, ' '));
  return m ? `${m[1]}${m[2]} ${m[3]!.replace(/\s+/g, '')} ${m[4]}` : null;
}

export interface VanActor {
  id: string;
  requestId: string | null;
  /** A demo session: capped at DEMO_MAX_VANS, and its vans go at the daily reset. */
  demo?: boolean;
}

/** The most vans the shared hosted demo may grow to through demo sessions. */
export const DEMO_MAX_VANS = 40;

export class VanService {
  constructor(
    private readonly d: {
      orgId: Types.ObjectId;
      clock: Clock;
      log: Logger;
      /** Starts the van in the simulator (Operations.addVan). */
      addToSimulation: (code: string) => Promise<void>;
      notify?: (n: NotifyInput) => Promise<void>;
      /** Ends a newly assigned driver's sessions, so their next sign-in carries the van. */
      revokeUser?: (userId: string) => Promise<void>;
    },
  ) {}

  async drivers(unassignedOnly: boolean) {
    const users = await User.find({ orgId: this.d.orgId, role: 'driver', ...(unassignedOnly ? { vanId: null } : {}) }, { name: 1, vanId: 1 }).sort({ name: 1 }).lean();
    const vans = new Map((await Van.find({ _id: { $in: users.map((u) => u.vanId).filter(Boolean) } }, { code: 1 }).lean()).map((v) => [v._id.toString(), v.code]));
    return users.map((u) => ({ id: u._id.toString(), name: u.name, vanCode: u.vanId ? (vans.get(u.vanId.toString()) ?? null) : null }));
  }

  /** The next EV number: one above the highest existing code (the counter never goes back). */
  private async nextCode(): Promise<string> {
    const codes = await Van.find({}, { code: 1 }).lean();
    const max = codes.reduce((m, v) => Math.max(m, Number(v.code.slice(3)) || 0), 0);
    await Counter.updateOne({ _id: 'EV' }, { $max: { seq: max } }, { upsert: true });
    const c = await Counter.findOneAndUpdate({ _id: 'EV' }, { $inc: { seq: 1 } }, { returnDocument: 'after' }).lean();
    return `EV-${String(c!.seq).padStart(2, '0')}`;
  }

  async add(input: { plate: string; model: 'Tata Ace EV'; driverId: string | null }, by: VanActor) {
    const plate = normalisePlate(input.plate);
    if (!plate) throw new AppError(400, 'VALIDATION', 'Use a plate like UP16 EV 4821.', { plate: 'Use a plate like UP16 EV 4821.' });
    if (by.demo && (await Van.countDocuments({ orgId: this.d.orgId })) >= DEMO_MAX_VANS) {
      throw new AppError(403, 'DEMO_LOCKED', `The demo fleet is full (${DEMO_MAX_VANS} vans). Vans added in the demo are removed every night at 03:00.`);
    }
    if (await Van.exists({ plate })) throw new AppError(409, 'PLATE_TAKEN', 'That plate is already in the fleet.', { plate: 'That plate is already in the fleet.' });

    let driver: { _id: Types.ObjectId; name: string } | null = null;
    if (input.driverId) {
      driver = Types.ObjectId.isValid(input.driverId)
        ? await User.findOne({ _id: new Types.ObjectId(input.driverId), orgId: this.d.orgId, role: 'driver', vanId: null }, { name: 1 }).lean()
        : null;
      if (!driver) throw new AppError(400, 'VALIDATION', 'That driver already has a van.', { driverId: 'That driver already has a van.' });
    }

    const code = await this.nextCode();
    const now = this.d.clock.now();
    let van;
    try {
      van = await Van.create({
        orgId: this.d.orgId, code, plate, model: input.model, capacityKwh: factors.batteryCapacity.value,
        driverId: driver?._id ?? null, inServiceSince: now, odoKmAtSeed: 0, seeded: false, demoAdded: !!by.demo,
      });
    } catch (err) {
      if ((err as { code?: number }).code === 11000) throw new AppError(409, 'PLATE_TAKEN', 'That plate is already in the fleet.', { plate: 'That plate is already in the fleet.' });
      throw err;
    }
    if (driver) {
      // Only if they still have no van (two dispatchers adding at once).
      const set = await User.updateOne({ _id: driver._id, vanId: null }, { $set: { vanId: van._id } });
      if (set.modifiedCount !== 1) {
        await Van.updateOne({ _id: van._id }, { $set: { driverId: null } });
        driver = null;
      } else {
        await this.d.revokeUser?.(driver._id.toString());
      }
    }

    await recordAudit(
      { orgId: this.d.orgId, actor: { type: 'user', id: by.id }, action: 'van.add', target: { type: 'van', id: code }, after: { plate, model: input.model, driver: driver?.name ?? null }, requestId: by.requestId },
      this.d.clock,
    );
    await this.d.addToSimulation(code);
    await this.d.notify?.({ kind: 'van_added', refType: 'van', refId: code, title: `${code} added`, sub: `${plate} · at the depot`, tone: 'ok', href: `/vehicles/${code}`, at: now });
    this.d.log.info('van added', { code, driver: !!driver });
    return { van: { id: code, code, plate, model: input.model, driver: driver ? { id: driver._id.toString(), name: driver.name } : null } };
  }
}
