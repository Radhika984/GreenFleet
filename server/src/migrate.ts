import { describeEnv, loadDotEnv, parseEnv } from './config/env.js';
import { createLogger } from './core/log.js';
import { runMigrations } from './db/migrations.js';
import { connectMongo, disconnectMongo, syncAllIndexes } from './db/mongo.js';
import { migrations } from './migrations/index.js';
import './models/index.js';

/** npm run migrate: applies pending migrations and syncs indexes, then exits. */
const log = createLogger();
try {
  loadDotEnv();
  const env = parseEnv(process.env);
  log.info('migrate', {
    config: Object.entries(describeEnv(env)).map(([k, v]) => `${k}=${v}`).join(' '),
  });
  await connectMongo(env.MONGODB_URI, log);
  const result = await runMigrations(migrations, log);
  await syncAllIndexes(log);
  log.info('migrate done', result);
  await disconnectMongo();
} catch (err) {
  log.error('migrate failed', { err });
  process.exitCode = 1;
  await disconnectMongo().catch(() => undefined);
}
