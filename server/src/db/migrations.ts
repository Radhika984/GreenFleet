import type { Logger } from '../core/log.js';
import { Migration } from '../models/migration.js';

/**
 * Versioned data migrations, run in name order at start-up and recorded in `migrations`.
 * Each migration must be idempotent: if one fails it is not recorded and runs again on the
 * next start. Index changes are not migrations; syncAllIndexes() handles them.
 */
export interface MigrationDef {
  name: string; // NNN-description
  up(log: Logger): Promise<void>;
}

export async function runMigrations(
  list: readonly MigrationDef[],
  log: Logger,
): Promise<{ applied: string[]; skipped: string[] }> {
  const names = list.map((m) => m.name);
  if (new Set(names).size !== names.length) throw new Error('duplicate migration name');
  const sorted = [...list].sort((a, b) => a.name.localeCompare(b.name));
  await Migration.createIndexes();
  const done = new Set((await Migration.find({}, { name: 1 }).lean()).map((m) => m.name));

  const applied: string[] = [];
  const skipped: string[] = [];
  for (const m of sorted) {
    if (done.has(m.name)) {
      skipped.push(m.name);
      continue;
    }
    const started = performance.now();
    log.info('migration start', { migration: m.name });
    await m.up(log);
    const ms = Math.round(performance.now() - started);
    await Migration.create({ name: m.name, appliedAt: new Date(), ms });
    log.info('migration done', { migration: m.name, ms });
    applied.push(m.name);
  }
  return { applied, skipped };
}
