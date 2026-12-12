import bcrypt from 'bcryptjs';
import type { Types } from 'mongoose';
import { DEPOT_POINT, factors } from '@greenfleet/shared';
import type { Logger } from '../core/log.js';
import { Org } from '../models/org.js';
import { User } from '../models/user.js';
import { Bay } from '../modules/chargers/model.js';
import { Van } from '../modules/vans/model.js';
import { Workshop } from '../modules/workorders/model.js';
import { DEMO_DRIVER_VAN, DISPATCHER, emailFor } from './fleetData.js';
import { ensureDefaultRules } from '../modules/rules/model.js';
import { vanProfiles } from './profiles.js';

/**
 * Org, depot bays, workshops, users and the 30 vans (EXT-SIM-01, EXT-OCM-04).
 * Idempotent: identity documents are created once ($setOnInsert) so later edits survive a
 * re-seed. Demo account passwords are re-hashed from .env each run.
 */

export const DEPOT_BAYS = 8;
export const BCRYPT_COST = 12;

export interface FleetSeedInput {
  log: Logger;
  today: Date;
  depotNodeId: number;
  /** Default dispatch number from DISPATCH_PHONE; applied only while the org has none. */
  dispatchPhone?: string | undefined;
  demo: {
    dispatcherEmail?: string | undefined;
    dispatcherPassword?: string | undefined;
    driverEmail?: string | undefined;
    driverPassword?: string | undefined;
  };
}

export interface FleetSeedResult {
  orgId: Types.ObjectId;
  vans: number;
  users: number;
}

export async function seedFleet(input: FleetSeedInput): Promise<FleetSeedResult> {
  const { log } = input;
  const bayKw = factors.depotBayPower.value;

  const org = await Org.findOneAndUpdate(
    {},
    {
      $setOnInsert: {
        name: 'GreenFleet demo',
        'depot.name': 'Sahibabad depot',
        timeZone: 'Asia/Kolkata',
        // Design default: Autopilot on (Command toggle).
        autopilot: { enabled: true, changedBy: null, changedAt: null },
        // Bays charge to 100 % (Charging design: "100% · out at 16:00"); 8 bays × 7.4 kW.
        chargingPolicy: { targetPct: 100, preferSolar: true, maxBays: DEPOT_BAYS, maxKw: Math.round(DEPOT_BAYS * bayKw * 10) / 10 },
        dispatchPhone: input.dispatchPhone ?? null,
      },
      $set: { 'depot.lat': DEPOT_POINT.lat, 'depot.lon': DEPOT_POINT.lon, 'depot.nodeId': input.depotNodeId },
    },
    { upsert: true, returnDocument: 'after', runValidators: true },
  );
  if (!org) throw new Error('org upsert failed');
  const orgId = org._id;
  await ensureDefaultRules(orgId);
  if (input.dispatchPhone && !org.dispatchPhone) {
    await Org.updateOne({ _id: orgId, dispatchPhone: null }, { $set: { dispatchPhone: input.dispatchPhone } });
  }

  await Bay.bulkWrite(
    Array.from({ length: DEPOT_BAYS }, (_, i) => ({
      updateOne: {
        filter: { orgId, n: i + 1 },
        update: { $setOnInsert: { orgId, n: i + 1, state: 'free', vanId: null, sessionId: null, fault: null, powerKw: bayKw } },
        upsert: true,
      },
    })),
  );

  await Workshop.bulkWrite(
    [
      { name: 'Tata Motors service, Sahibabad', kind: 'oem' },
      { name: 'Depot workshop', kind: 'depot' },
    ].map((w) => ({ updateOne: { filter: { orgId, name: w.name }, update: { $setOnInsert: { orgId, ...w } }, upsert: true } })),
  );

  // Dispatcher (the design's signed-in user) and the demo accounts.
  const hash = async (pw?: string) => (pw ? bcrypt.hash(pw, BCRYPT_COST) : null);
  const dispatcherEmail = input.demo.dispatcherEmail ?? emailFor(DISPATCHER.name);
  await User.findOneAndUpdate(
    { email: dispatcherEmail.toLowerCase() },
    {
      $setOnInsert: { orgId, email: dispatcherEmail, name: DISPATCHER.name, role: 'dispatcher', status: 'active', vanId: null },
      ...(input.demo.dispatcherPassword ? { $set: { passwordHash: await hash(input.demo.dispatcherPassword) } } : {}),
    },
    { upsert: true, runValidators: true },
  );

  const profiles = vanProfiles(input.today);
  let users = 1;
  for (const p of profiles) {
    const van = await Van.findOneAndUpdate(
      { code: p.code },
      {
        $setOnInsert: {
          orgId,
          code: p.code,
          plate: p.plate,
          model: 'Tata Ace EV',
          capacityKwh: factors.batteryCapacity.value,
          inServiceSince: p.inServiceSince,
          odoKmAtSeed: 0, // set by the history seed
          seeded: true,
        },
      },
      { upsert: true, returnDocument: 'after', runValidators: true },
    );
    if (!van) throw new Error(`van ${p.code} upsert failed`);
    if (!p.driver) continue;
    const isDemoDriver = p.code === DEMO_DRIVER_VAN;
    const email = isDemoDriver && input.demo.driverEmail ? input.demo.driverEmail : emailFor(p.driver);
    const driver = await User.findOneAndUpdate(
      { email: email.toLowerCase() },
      {
        $setOnInsert: { orgId, email, name: p.driver, role: 'driver', status: 'active', vanId: van._id },
        ...(isDemoDriver && input.demo.driverPassword ? { $set: { passwordHash: await hash(input.demo.driverPassword) } } : {}),
      },
      { upsert: true, returnDocument: 'after', runValidators: true },
    );
    users++;
    if (driver && !van.driverId) await Van.updateOne({ _id: van._id }, { $set: { driverId: driver._id } });
  }

  log.info('seed fleet', { org: org.name, bays: DEPOT_BAYS, vans: profiles.length, users });
  return { orgId, vans: profiles.length, users };
}
