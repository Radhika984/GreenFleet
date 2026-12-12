import type { MigrationDef } from '../db/migrations.js';
import { Baseline } from '../modules/anomaly/model.js';

/**
 * Module ③: the thermal mode is idle only below 1 kW of 8-minute |kW|
 * average (the sign of the signed average picks drive or charge), and a β fit is used when its
 * standard error is ≤ 0.1 °C/kW. Minutes now fall into different modes, so the saved baselines
 * are removed and rebuilt once from the minute history at the next start.
 */
export const m006BaselinesThermalMode: MigrationDef = {
  name: '006-baselines-thermal-mode',
  async up(log) {
    const { deletedCount } = await Baseline.deleteMany({});
    log.info('baselines grouped by the old thermal mode removed; rebuilt from history at start', { deletedCount });
  },
};
