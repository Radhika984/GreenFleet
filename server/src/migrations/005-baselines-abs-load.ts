import type { MigrationDef } from '../db/migrations.js';
import { Baseline } from '../modules/anomaly/model.js';

/**
 * Module ③: the load difference is now the 8-minute average of |kW|
 * (the thermal mode keeps the signed average), so a van that drives and then charges keeps
 * its load. β fits learnt on the signed load are removed and rebuilt once from the minute
 * history at the next start.
 */
export const m005BaselinesAbsLoad: MigrationDef = {
  name: '005-baselines-abs-load',
  async up(log) {
    const { deletedCount } = await Baseline.deleteMany({});
    log.info('baselines fitted on the signed load removed; rebuilt from history at start', { deletedCount });
  },
};
