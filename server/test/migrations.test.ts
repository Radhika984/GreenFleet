import mongoose from 'mongoose';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { createMemoryLogger } from '../src/core/log.js';
import { runMigrations, type MigrationDef } from '../src/db/migrations.js';
import { syncAllIndexes } from '../src/db/mongo.js';
import { Migration } from '../src/models/migration.js';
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
});
