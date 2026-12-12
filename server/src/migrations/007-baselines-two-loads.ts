import type { MigrationDef } from '../db/migrations.js';
import { Baseline } from '../modules/anomaly/model.js';

/**
 * Module ③ fix D: the load adjustment fits two βs, one on the driving
 * load and one on the charging load. The saved one-load fits don't carry over, so the saved
 * baselines are removed and rebuilt once from the minute history at the next start.
 */
export const m007BaselinesTwoLoads: MigrationDef = {
  name: '007-baselines-two-loads',
  async up(log) {
    const { deletedCount } = await Baseline.deleteMany({});
    log.info('baselines with a one-load fit removed; rebuilt from history at start', { deletedCount });
  },
};
