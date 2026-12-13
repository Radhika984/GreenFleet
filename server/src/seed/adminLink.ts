import { loadDotEnv, parseEnv } from '../config/env.js';
import { systemClock } from '../core/clock.js';
import { createLogger } from '../core/log.js';
import { connectMongo, disconnectMongo } from '../db/mongo.js';
import '../models/index.js';
import { Org } from '../models/org.js';
import { printAdminLink, seedAdmin } from './admin.js';

/** npm run admin-link: creates the ADMIN_EMAIL account if needed and prints a fresh set-password link. */
const log = createLogger();
try {
  loadDotEnv();
  const env = parseEnv(process.env);
  if (!env.ADMIN_EMAIL) throw new Error('ADMIN_EMAIL is not set in .env');
  await connectMongo(env.MONGODB_URI, log);
  const org = await Org.findOne({}, { _id: 1 }).lean();
  if (!org) throw new Error('no org: run npm run seed first');
  printAdminLink(await seedAdmin({ email: env.ADMIN_EMAIL, orgId: org._id, clientOrigin: env.CLIENT_ORIGIN, clock: systemClock, log }));
  await disconnectMongo();
} catch (err) {
  log.error('admin-link failed', { err: (err as Error).message });
  process.exitCode = 1;
  await disconnectMongo().catch(() => undefined);
}
