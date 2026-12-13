import { fileURLToPath } from 'node:url';
import { loadDotEnv, parseEnv } from '../config/env.js';
import { createLogger } from '../core/log.js';
import { runMigrations } from '../db/migrations.js';
import { connectMongo, disconnectMongo, getUsageMb, syncAllIndexes } from '../db/mongo.js';
import { migrations } from '../migrations/index.js';
import '../models/index.js';
import { systemClock } from '../core/clock.js';
import { Org } from '../models/org.js';
import { printAdminLink, seedAdmin, type AdminResult } from './admin.js';
import { collectionSizes, runSeed } from './run.js';

/**
 * npm run seed [-- --refresh]
 * Downloads OSM (once; cached in server/data/), Open Charge Map, then seeds the road graph,
 * map layers, chargers, org, bays, users, vans and the seeded history. Idempotent.
 */
const log = createLogger();
try {
  loadDotEnv();
  const env = parseEnv(process.env);
  await connectMongo(env.MONGODB_URI, log);
  await runMigrations(migrations, log);
  await syncAllIndexes(log);
  const report = await runSeed({
    log,
    dataDir: fileURLToPath(new URL('../../data', import.meta.url)),
    overpassUrl: env.OVERPASS_URL,
    ocmApiKey: env.OCM_API_KEY,
    refresh: process.argv.includes('--refresh'),
    today: new Date(),
    dispatchPhone: env.DISPATCH_PHONE,
    demo: {
      dispatcherEmail: env.DEMO_DISPATCHER_EMAIL,
      dispatcherPassword: env.DEMO_DISPATCHER_PASSWORD,
      driverEmail: env.DEMO_DRIVER_EMAIL,
      driverPassword: env.DEMO_DRIVER_PASSWORD,
    },
  });
  let admin: AdminResult | null = null;
  if (env.ADMIN_EMAIL) {
    const org = await Org.findOne({}, { _id: 1 }).lean();
    if (org) admin = await seedAdmin({ email: env.ADMIN_EMAIL, orgId: org._id, clientOrigin: env.CLIENT_ORIGIN, clock: systemClock, log });
  }
  const sizes = await collectionSizes();
  log.info('seed report', { report, usedMb: Math.round((await getUsageMb()) * 10) / 10, sizes: sizes.map((s) => ({ ...s, dataMb: Math.round(s.dataMb * 100) / 100, indexMb: Math.round(s.indexMb * 100) / 100 })) });
  // Terminal only, after the log lines; never through the logger.
  if (admin) printAdminLink(admin);
  await disconnectMongo();
} catch (err) {
  log.error('seed failed', { err });
  process.exitCode = 1;
  await disconnectMongo().catch(() => undefined);
}
