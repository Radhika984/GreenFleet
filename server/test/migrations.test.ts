import mongoose from 'mongoose';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { createMemoryLogger } from '../src/core/log.js';
import { runMigrations, type MigrationDef } from '../src/db/migrations.js';
import { syncAllIndexes } from '../src/db/mongo.js';
import { Migration } from '../src/models/migration.js';
import { m008OffPeakNames } from '../src/migrations/008-off-peak-names.js';
import { clearDb, startTestDb } from './mongo.js';

let db: Awaited<ReturnType<typeof startTestDb>>;
beforeAll(async () => {
  db = await startTestDb();
});
afterAll(async () => {
  await db.stop();
});
beforeEach(clearDb);

describe('migrations', () => {
  it('applies pending migrations in name order, once, and records them', async () => {
    const ran: string[] = [];
    const list: MigrationDef[] = [
      { name: '002-second', up: async () => void ran.push('002') },
      { name: '001-first', up: async () => void ran.push('001') },
    ];
    const log = createMemoryLogger();
    const first = await runMigrations(list, log);
    expect(first.applied).toEqual(['001-first', '002-second']);
    expect(ran).toEqual(['001', '002']);

    const second = await runMigrations(list, log);
    expect(second.applied).toEqual([]);
    expect(second.skipped).toEqual(['001-first', '002-second']);
    expect(ran).toEqual(['001', '002']);
    expect(await Migration.countDocuments()).toBe(2);
  });

  it('does not record a failed migration, so it runs again next start', async () => {
    let attempts = 0;
    const flaky: MigrationDef = {
      name: '001-flaky',
      up: async () => {
        attempts += 1;
        if (attempts === 1) throw new Error('fail once');
      },
    };
    await expect(runMigrations([flaky], createMemoryLogger())).rejects.toThrow('fail once');
    expect(await Migration.countDocuments()).toBe(0);
    const res = await runMigrations([flaky], createMemoryLogger());
    expect(res.applied).toEqual(['001-flaky']);
  });

  it('refuses duplicate names', async () => {
    const m: MigrationDef = { name: '001-x', up: async () => undefined };
    await expect(runMigrations([m, m], createMemoryLogger())).rejects.toThrow('duplicate');
  });

  it('syncAllIndexes builds the declared indexes', async () => {
    await syncAllIndexes(createMemoryLogger());
    const idx = await mongoose.connection.db!.collection('users').indexes();
    expect(idx.find((i) => i.key.email === 1)?.unique).toBe(true);
  });

  it('008 renames the tariff-window kWh from "solar" to "off-peak", values unchanged', async () => {
    const db = mongoose.connection.db!;
    await db.collection('vanDaily').insertOne({ v: 'EV-01', d: '2026-12-01', kwhSolar: 4.5 });
    await db.collection('fleetDaily').insertOne({ d: '2026-12-01', kwhSolar: 40 });
    await db.collection('chargingSessions').insertMany([{ vanId: 'EV-01', solarKwh: 2.25 }, { vanId: 'EV-02', offPeakKwh: 1 }]);
    await runMigrations([m008OffPeakNames], createMemoryLogger());
    const v = await db.collection('vanDaily').findOne({ v: 'EV-01' });
    expect(v).toMatchObject({ kwhOffPeak: 4.5 });
    expect(v).not.toHaveProperty('kwhSolar');
    expect(await db.collection('fleetDaily').findOne({ d: '2026-12-01' })).toMatchObject({ kwhOffPeak: 40 });
    const s = await db.collection('chargingSessions').find().sort({ vanId: 1 }).toArray();
    expect(s.map((x) => [x.offPeakKwh, 'solarKwh' in x])).toEqual([[2.25, false], [1, false]]);
  });
});
