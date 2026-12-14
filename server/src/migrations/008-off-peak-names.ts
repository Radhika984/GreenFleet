import mongoose from 'mongoose';
import type { MigrationDef } from '../db/migrations.js';

/**
 * Module ⑨: the energy charged in the tariff's 09:00–16:00 window is grid
 * energy at a cheaper price, not solar generation. The stored names said "solar", so they are
 * renamed: vanDaily / fleetDaily `kwhSolar` → `kwhOffPeak`, chargingSessions `solarKwh` →
 * `offPeakKwh`. Values are unchanged. Documents that already have the new name are left alone.
 */
export const m008OffPeakNames: MigrationDef = {
  name: '008-off-peak-names',
  async up(log) {
    const db = mongoose.connection.db!;
    for (const [coll, from, to] of [
      ['vanDaily', 'kwhSolar', 'kwhOffPeak'],
      ['fleetDaily', 'kwhSolar', 'kwhOffPeak'],
      ['chargingSessions', 'solarKwh', 'offPeakKwh'],
    ] as const) {
      const res = await db.collection(coll).updateMany({ [from]: { $exists: true }, [to]: { $exists: false } }, { $rename: { [from]: to } });
      // A document somehow holding both keeps the new value; the old name goes.
      await db.collection(coll).updateMany({ [from]: { $exists: true } }, { $unset: { [from]: '' } });
      log.info('renamed field', { coll, from, to, docs: res.modifiedCount });
    }
  },
};
