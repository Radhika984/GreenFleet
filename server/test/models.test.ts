import { Types } from 'mongoose';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { recordAudit } from '../src/core/audit.js';
import { fixedClock } from '../src/core/clock.js';
import { createMemoryLogger } from '../src/core/log.js';
import { syncAllIndexes } from '../src/db/mongo.js';
import { Audit } from '../src/models/audit.js';
import { nextSeq } from '../src/models/counter.js';
import { Org } from '../src/models/org.js';
import { User } from '../src/models/user.js';
import { clearDb, startTestDb } from './mongo.js';

let db: Awaited<ReturnType<typeof startTestDb>>;
beforeAll(async () => {
  db = await startTestDb();
  await syncAllIndexes(createMemoryLogger());
});
afterAll(async () => {
  await db.stop();
});
beforeEach(clearDb);

describe('models', () => {
  it('org requires its fields and defaults the time zone to Asia/Kolkata', async () => {
    await expect(Org.create({ name: 'X' })).rejects.toThrow(/depot|chargingPolicy/);
    const org = await Org.create({
      name: 'GreenFleet',
      depot: { name: 'Sahibabad', lat: 28.66585, lon: 77.35115 },
      chargingPolicy: { targetPct: 90, preferSolar: true, maxBays: 8, maxKw: 60 },
    });
    expect(org.timeZone).toBe('Asia/Kolkata');
    expect(org.autopilot?.enabled).toBe(false);
  });

  it('users: email is lower-cased and unique; role is constrained; unknown fields refused', async () => {
    const orgId = new Types.ObjectId();
    await User.create({ orgId, email: 'Asha@Example.com', name: 'Asha', role: 'dispatcher' });
    expect((await User.findOne({}).lean())?.email).toBe('asha@example.com');
    await expect(User.create({ orgId, email: 'asha@example.com', name: 'A2', role: 'driver' })).rejects.toThrow(/duplicate key/);
    // Deliberately invalid input, so it is not typed.
    const createUnchecked = (doc: object) => User.create(doc as never);
    await expect(createUnchecked({ orgId, email: 'b@example.com', name: 'B', role: 'admin' })).rejects.toThrow(/role/);
    await expect(createUnchecked({ orgId, email: 'c@example.com', name: 'C', role: 'driver', isAdmin: true })).rejects.toThrow(/isAdmin/);
  });

  it('counters are atomic under concurrency', async () => {
    const seqs = await Promise.all(Array.from({ length: 25 }, () => nextSeq('INC')));
    expect(new Set(seqs).size).toBe(25);
    expect(Math.max(...seqs)).toBe(25);
  });

  it('audits are append-only', async () => {
    await recordAudit(
      { actor: { type: 'system', id: 'test' }, action: 'x.y', target: { type: 'org' }, after: { a: 1 } },
      fixedClock('2026-12-08T10:00:00Z'),
    );
    const a = await Audit.findOne({}).lean();
    expect(a?.at.toISOString()).toBe('2026-12-08T10:00:00.000Z');
    await expect(Audit.updateOne({}, { $set: { action: 'changed' } })).rejects.toThrow('append-only');
    await expect(Audit.deleteMany({})).rejects.toThrow('append-only');
    await expect(Audit.findOneAndDelete({})).rejects.toThrow('append-only');
    expect(await Audit.countDocuments()).toBe(1);
  });
});
