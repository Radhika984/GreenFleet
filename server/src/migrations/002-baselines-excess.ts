import type { MigrationDef } from '../db/migrations.js';
import { Baseline } from '../modules/anomaly/model.js';

/**
 * Module ③: the temperature baseline is now the pack's excess over the
 * fleet median, not the absolute pack temperature. Saved baselines of the old kind are
 * removed, so the next start rebuilds them once from the stored minute history.
 */
export const m002BaselinesExcess: MigrationDef = {
  name: '002-baselines-excess',
  async up(log) {
    const { deletedCount } = await Baseline.deleteMany({});
    log.info('old baselines removed; rebuilt from history at start', { deletedCount });
  },
};
