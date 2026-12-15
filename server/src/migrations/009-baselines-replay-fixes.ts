import type { MigrationDef } from '../db/migrations.js';
import { Baseline } from '../modules/anomaly/model.js';

/**
 * Module ⑩ (14 Dec 2026): the minute-history replay decays a van's loads over gaps (overnight),
 * uses only live minutes in hours that mix live and seeded ones, starts a van's first minute from
 * parked (0 kW) loads (15 Dec 2026), and applies the comparison-group join hysteresis. Baselines
 * bootstrapped with the old replay are removed and rebuilt once from the minute history at the
 * next start.
 */
export const m009BaselinesReplayFixes: MigrationDef = {
  name: '009-baselines-replay-fixes',
  async up(log) {
    const { deletedCount } = await Baseline.deleteMany({});
    log.info('baselines from the old minute replay removed; rebuilt from history at start', { deletedCount });
  },
};
