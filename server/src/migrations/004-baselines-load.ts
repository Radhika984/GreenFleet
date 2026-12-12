import type { MigrationDef } from '../db/migrations.js';
import { Baseline } from '../modules/anomaly/model.js';

/**
 * Module ③: the temperature baseline is now the load-adjusted excess
 * (excess − β · load difference), with a β fit per van and mode. Saved baselines learnt on
 * the unadjusted excess are removed, so the next start rebuilds them once from the stored
 * minute history (minutes near heat episodes and derates left out).
 */
export const m004BaselinesLoad: MigrationDef = {
  name: '004-baselines-load',
  async up(log) {
    const { deletedCount } = await Baseline.deleteMany({});
    log.info('baselines without the load fit removed; rebuilt from history at start', { deletedCount });
  },
};
