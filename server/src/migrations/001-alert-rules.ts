import type { MigrationDef } from '../db/migrations.js';
import { Org } from '../models/org.js';
import { ensureDefaultRules } from '../modules/rules/model.js';

/** Module ③: every existing org gets the design's default alert rules. New orgs get them from the seed. */
export const m001AlertRules: MigrationDef = {
  name: '001-alert-rules',
  async up(log) {
    for (const org of await Org.find({}, { _id: 1 }).lean()) {
      const inserted = await ensureDefaultRules(org._id);
      log.info('default alert rules', { orgId: String(org._id), inserted });
    }
  },
};
