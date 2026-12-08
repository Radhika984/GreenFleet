import type { Server } from 'node:http';
import { createApp } from './app.js';
import { EnvError, describeEnv, loadDotEnv, parseEnv } from './config/env.js';
import { systemClock } from './core/clock.js';
import { createLogger } from './core/log.js';
import { runMigrations } from './db/migrations.js';
import { connectMongo, disconnectMongo, syncAllIndexes } from './db/mongo.js';
import { startStorageGuard } from './jobs/storageGuard.js';
import { migrations } from './migrations/index.js';
import './models/index.js';
import { VERSION } from './version.js';

/** Start order (architecture §4): env → db → migrations/indexes → jobs → http. */
async function main(): Promise<void> {
  const log = createLogger();
  let env;
  try {
    loadDotEnv();
    env = parseEnv(process.env);
  } catch (err) {
    if (err instanceof EnvError) {
      log.error('invalid environment', { problems: err.problems });
      process.exit(1);
    }
    throw err;
  }
  // describeEnv is safe by construction (secrets → "set"/"not set"); logged as one line of text.
  const config = Object.entries(describeEnv(env)).map(([k, v]) => `${k}=${v}`).join(' ');
  log.info('starting', { version: VERSION, config });

  await connectMongo(env.MONGODB_URI, log);
  const { applied } = await runMigrations(migrations, log);
  await syncAllIndexes(log);
  log.info('migrations', { applied });

  const stopGuard = startStorageGuard({ limitMb: env.STORAGE_LIMIT_MB, log, clock: systemClock });

  const app = createApp({ env, log, version: VERSION });
  const server: Server = app.listen(env.PORT, () => log.info('listening', { port: env.PORT }));

  let stopping = false;
  const shutdown = (signal: string) => {
    if (stopping) return;
    stopping = true;
    log.info('shutting down', { signal });
    stopGuard();
    server.close(() => {
      void disconnectMongo().finally(() => process.exit(0));
    });
    setTimeout(() => process.exit(1), 10_000).unref();
  };
  process.on('SIGINT', () => shutdown('SIGINT'));
  process.on('SIGTERM', () => shutdown('SIGTERM'));
}

main().catch((err: unknown) => {
  createLogger().error('fatal start-up error', { err });
  process.exit(1);
});
