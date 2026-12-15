import mongoose, { Types } from 'mongoose';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { createMemoryLogger } from '../src/core/log.js';
import { runMigrations, type MigrationDef } from '../src/db/migrations.js';
import { syncAllIndexes } from '../src/db/mongo.js';
import { Migration } from '../src/models/migration.js';
import { m008OffPeakNames } from '../src/migrations/008-off-peak-names.js';
import { m009BaselinesReplayFixes } from '../src/migrations/009-baselines-replay-fixes.js';
import { m010GuardAir14 } from '../src/migrations/010-guard-air-14.js';
import { Audit } from '../src/models/audit.js';
import { AlertRule } from '../src/modules/rules/model.js';
import { migrations } from '../src/migrations/index.js';
import { Baseline } from '../src/modules/anomaly/model.js';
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
  it('009 removes baselines learnt with the old minute replay, once', async () => {
    await Baseline.collection.insertMany([
      { v: 'EV-01', mode: 'drive', updatedAt: new Date() },
      { v: '*', mode: 'charge', updatedAt: new Date() },
    ]);
    await runMigrations([m009BaselinesReplayFixes], createMemoryLogger());
    expect(await Baseline.countDocuments()).toBe(0);
    await Baseline.collection.insertOne({ v: 'EV-01', mode: 'drive', updatedAt: new Date() });
    await runMigrations([m009BaselinesReplayFixes], createMemoryLogger());
    expect(await Baseline.countDocuments()).toBe(1); // applied once only
  });

  it('010 moves a battery_heat guard still on the old default (air + 12 °C) to 14, audited; other values kept; registered last', async () => {
    const [a, b] = [new Types.ObjectId(), new Types.ObjectId()];
    await AlertRule.collection.insertMany([
      { orgId: a, key: 'battery_heat', enabled: true, action: 'auto', audience: 'dispatcher', params: { z: 3, limitC: 50, windowMin: 15, guardC: 45, guardAirC: 12, limitAirC: 17 } },
      { orgId: b, key: 'battery_heat', enabled: true, action: 'auto', audience: 'dispatcher', params: { z: 3, limitC: 50, windowMin: 15, guardC: 45, guardAirC: 16, limitAirC: 17 } },
    ]);
    await runMigrations([m010GuardAir14], createMemoryLogger());
    expect((await AlertRule.findOne({ orgId: a }).lean())!.params).toMatchObject({ guardAirC: 14, limitAirC: 17 });
    expect((await AlertRule.findOne({ orgId: b }).lean())!.params).toMatchObject({ guardAirC: 16 });
    const audits = await Audit.find({ action: 'rules.update' }).lean();
    expect(audits).toHaveLength(1);
    expect(audits[0]).toMatchObject({ actor: { type: 'system', id: 'migration:010-guard-air-14' }, before: { battery_heat: { guardAirC: 12 } }, after: { battery_heat: { guardAirC: 14 } } });
    expect(migrations[migrations.length - 1]!.name).toBe('010-guard-air-14');
  });
});
