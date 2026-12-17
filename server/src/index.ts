import { createServer, type Server } from 'node:http';
import { fileURLToPath } from 'node:url';
import { createApp } from './app.js';
import { EnvError, describeEnv, loadDotEnv, parseEnv } from './config/env.js';
import { systemClock } from './core/clock.js';
import { createLogger } from './core/log.js';
import { runMigrations } from './db/migrations.js';
import { connectMongo, disconnectMongo, syncAllIndexes } from './db/mongo.js';
import { startStorageGuard } from './jobs/storageGuard.js';
import { migrations } from './migrations/index.js';
import './models/index.js';
import { startRuntime, type Runtime } from './runtime.js';
import { providerConfigs } from './modules/auth/oauth.js';
import { AuthService } from './modules/auth/service.js';
import { VERSION } from './version.js';

/** Start order (architecture §4): env → db → migrations/indexes → jobs → http → live pipeline. */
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

  let runtime: Runtime | null = null;
  const authService = new AuthService({
    jwtSecret: env.JWT_SECRET,
    clock: systemClock,
    log,
    demo: { enabled: env.DEMO_MODE, dispatcherEmail: env.DEMO_DISPATCHER_EMAIL, driverEmail: env.DEMO_DRIVER_EMAIL },
    dispatchPhone: env.DISPATCH_PHONE,
    clientOrigin: env.CLIENT_ORIGIN,
  });
  const sessionValid = (s: { userId: string; role: string; jti: string | null }) => authService.sessionValid(s);
  const oauth = providerConfigs(env);
  log.info('oauth providers', { google: !!oauth.google, microsoft: !!oauth.microsoft });
  const app = createApp({
    env, log, version: VERSION, health: { pipeline: () => runtime?.pipeline() ?? null },
    auth: { jwtSecret: env.JWT_SECRET, sessionValid },
    authRoutes: { service: authService, oauth, oauthRedirectBase: env.OAUTH_REDIRECT_BASE },
    incidents: () => runtime?.incidents ?? null,
    work: () => runtime,
    charging: () => runtime?.charging ?? null,
    carbon: () => runtime?.carbon ?? null,
    rules: () => runtime?.rulesService ?? null,
    fleet: () => (runtime ? { fleet: runtime.fleet, map: runtime.map, driver: runtime.driver, charging: runtime.charging } : null),
    ...(env.DEMO_MODE ? { demo: () => runtime?.demo ?? null } : {}),
  });
  const server: Server = createServer(app);
  await new Promise<void>((resolve, reject) => {
    server.once('error', reject);
    server.listen(env.PORT, () => resolve());
  });
  log.info('listening', { port: env.PORT });

  runtime = await startRuntime({
    http: server,
    log,
    clock: systemClock,
    mqtt: { bind: env.MQTT_BIND, port: env.MQTT_PORT, user: env.MQTT_SIM_USER, pass: env.MQTT_SIM_PASS },
    jwtSecret: env.JWT_SECRET,
    sessionValid,
    revokeUser: (id) => authService.revokeUser(id),
    deviceToken: env.SIM_DEVICE_TOKEN,
    clientOrigin: env.CLIENT_ORIGIN,
    aroundTheClock: env.OPS_AROUND_THE_CLOCK,
    demo: { enabled: env.DEMO_MODE },
    integrations: { env, sourcesPath: fileURLToPath(new URL('../data/sources.json', import.meta.url)) },
    simulator: env.SIMULATOR_MODE === 'inprocess' ? { mongoUri: env.MONGODB_URI, serverUrl: `http://127.0.0.1:${env.PORT}` } : null,
  });

  authService.setEndSockets((jti) => runtime?.realtime.endSession(jti));

  let stopping = false;
  const shutdown = (signal: string) => {
    if (stopping) return;
    stopping = true;
    log.info('shutting down', { signal });
    stopGuard();
    setTimeout(() => process.exit(1), 10_000).unref();
    // runtime.stop() flushes telemetry and closes socket.io, which also closes the HTTP server.
    void (runtime?.stop() ?? Promise.resolve())
      .catch((err: unknown) => log.error('shutdown error', { err }))
      .finally(() => {
        void disconnectMongo().finally(() => process.exit(0));
      });
  };
  process.on('SIGINT', () => shutdown('SIGINT'));
  process.on('SIGTERM', () => shutdown('SIGTERM'));
}

main().catch((err: unknown) => {
  createLogger().error('fatal start-up error', { err });
  process.exit(1);
});
