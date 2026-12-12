import type { MigrationDef } from '../db/migrations.js';
import { AlertRule } from '../modules/rules/model.js';

/**
 * Module ③: the battery-heat guard and forecast target follow the air
 * temperature on hot days: guard = max(45 °C, air + 12 °C), target = max(50 °C, air + 17 °C).
 * Saved battery_heat rules get the two offsets; a value already saved is kept.
 */
export const m003HeatAirOffsets: MigrationDef = {
  name: '003-heat-air-offsets',
  async up(log) {
    const g = await AlertRule.updateMany({ key: 'battery_heat', 'params.guardAirC': { $exists: false } }, { $set: { 'params.guardAirC': 12 } });
    const l = await AlertRule.updateMany({ key: 'battery_heat', 'params.limitAirC': { $exists: false } }, { $set: { 'params.limitAirC': 17 } });
    log.info('battery_heat air offsets added', { guard: g.modifiedCount, limit: l.modifiedCount });
  },
};
