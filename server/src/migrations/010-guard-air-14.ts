import { recordAudit } from '../core/audit.js';
import { systemClock } from '../core/clock.js';
import type { MigrationDef } from '../db/migrations.js';
import { AlertRule, GUARD_AIR_C } from '../modules/rules/model.js';

/**
 * Module ⑩: the hot-day guard becomes max(45 °C, air + 14 °C) (was air + 12).
 * The hot-day backtest gave 117 "High pack temperature" warnings at air + 12 °C and 22 at
 * air + 14 °C with every real heat event still caught (re-measured on the labelled seed: 100 → 0
 * and 124 → 0, see rules/model.ts GUARD_AIR_C). Saved battery_heat rules still on the old
 * default 12 move to 14, audited as a system change; any other saved value is kept.
 */
export const m010GuardAir14: MigrationDef = {
  name: '010-guard-air-14',
  async up(log) {
    const rules = await AlertRule.find({ key: 'battery_heat', 'params.guardAirC': 12 }, { orgId: 1 }).lean();
    for (const r of rules) {
      await AlertRule.updateOne({ _id: r._id }, { $set: { 'params.guardAirC': GUARD_AIR_C } });
      await recordAudit({
        orgId: r.orgId, actor: { type: 'system', id: 'migration:010-guard-air-14' }, action: 'rules.update', target: { type: 'org', id: String(r.orgId) },
        before: { battery_heat: { guardAirC: 12 } }, after: { battery_heat: { guardAirC: GUARD_AIR_C } },
      }, systemClock);
    }
    log.info('battery_heat guard offset moved to air + 14 °C', { rules: rules.length });
  },
};
