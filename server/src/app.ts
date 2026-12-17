import cookieParser from 'cookie-parser';
import cors from 'cors';
import express, { type Express } from 'express';
import { rateLimit } from 'express-rate-limit';
import helmet from 'helmet';
import type { Env } from './config/env.js';
import { AppError } from './core/errors.js';
import { errorHandler, notFoundHandler, requestLogger } from './core/http.js';
import type { Logger } from './core/log.js';
import { healthRouter, type HealthDeps } from './routes/health.js';
import { incidentsRouter } from './routes/incidents.js';
import type { IncidentService } from './modules/incidents/service.js';
import type { AuthOptions } from './core/auth.js';
import { authRouter, type AuthRouterDeps } from './routes/auth.js';
import { workRouter, type WorkServices } from './routes/work.js';
import { chargingRouter } from './routes/charging.js';
import { carbonRouter } from './routes/carbon.js';
import type { CarbonService } from './modules/carbon/service.js';
import { rulesRouter } from './routes/rules.js';
import type { RulesService } from './modules/rules/service.js';
import type { ChargingService } from './modules/charging/service.js';
import { demoRouter } from './routes/demo.js';
import type { DemoService } from './modules/demo/service.js';
import { fleetRouter, type FleetServices } from './routes/fleet.js';

export interface AppDeps {
  env: Pick<Env, 'NODE_ENV' | 'CLIENT_ORIGIN' | 'STORAGE_LIMIT_MB'>;
  log: Logger;
  version: string;
  startedAt?: number;
  health?: Partial<HealthDeps>;
  /** General API limit per IP per minute (docs/data-api.md §8). */
  apiLimitPerMin?: number;
  /** Session check for the authenticated API (module ⑥ adds revocation). */
  auth?: AuthOptions;
  /** The incident service, once the runtime is up (module ⑤). */
  incidents?: () => IncidentService | null;
  /** Sign-in, OAuth, invites and the team list (module ⑥). Needs `auth`. */
  authRoutes?: Omit<AuthRouterDeps, 'auth' | 'log' | 'isProd' | 'clientOrigin'>;
  /** Module ⑦ services, once the runtime is up. */
  work?: () => WorkServices | null;
  /** Module ⑧: the charging service, once the runtime is up. */
  charging?: () => ChargingService | null;
  /** Module ⑨: carbon, scenarios, scorecard. */
  carbon?: () => CarbonService | null;
  /** Module ⑩: alert rules, backtest, integrations. */
  rules?: () => RulesService | null;
  /** Module ⑪: demo injection. Given only when DEMO_MODE=true (otherwise /api/demo/* is 404). */
  demo?: () => DemoService | null;
  /** Phase 7: organization, fleet, vans, map, chargers and the Driver app. */
  fleet?: () => FleetServices | null;
  /** Overrides 'trust proxy' (tests use it to vary the client IP). */
  trustProxy?: boolean | number;
}

export function createApp(deps: AppDeps): Express {
  const { env, log } = deps;
  const isProd = env.NODE_ENV === 'production';
  const app = express();

  app.disable('x-powered-by');
  // One hop when hosted behind the platform's proxy, so rate limits see the client IP.
  app.set('trust proxy', deps.trustProxy ?? (isProd ? 1 : false));

  app.use(
    helmet({
      contentSecurityPolicy: {
        useDefaults: true,
        directives: {
          'default-src': ["'self'"],
          'connect-src': isProd ? ["'self'", 'wss:'] : ["'self'"],
          'img-src': ["'self'", 'data:'],
          'font-src': ["'self'"],
          'style-src': ["'self'"],
          'script-src': ["'self'"],
          'object-src': ["'none'"],
          'frame-ancestors': ["'none'"],
          // Only when served over HTTPS (hosted); locally the app runs on plain http.
          'upgrade-insecure-requests': isProd ? [] : null,
        },
      },
      hsts: isProd,
    }),
  );
  app.use(
    cors({
      origin: (origin, cb) => cb(null, !origin || origin === env.CLIENT_ORIGIN),
      credentials: true,
    }),
  );
  app.use(requestLogger(log));
  app.use(express.json({ limit: '32kb', strict: true }));
  app.use(cookieParser());

  app.use(
    '/api',
    rateLimit({
      windowMs: 60_000,
      limit: deps.apiLimitPerMin ?? 300,
      standardHeaders: 'draft-8',
      legacyHeaders: false,
      handler: (_req, _res, next, options) =>
        next(
          new AppError(429, 'RATE_LIMITED', 'Too many requests. Try again shortly.', undefined, {
            retryAfterS: Math.ceil(options.windowMs / 1000),
          }),
        ),
    }),
  );

  app.use(
    '/api',
    healthRouter({
      version: deps.version,
      limitMb: env.STORAGE_LIMIT_MB,
      startedAt: deps.startedAt ?? Date.now(),
      ...deps.health,
    }),
  );

  if (deps.auth && deps.authRoutes) {
    app.use('/api', authRouter({ ...deps.authRoutes, auth: deps.auth, log, isProd, clientOrigin: env.CLIENT_ORIGIN }));
  }
  if (deps.auth && deps.work) app.use('/api', workRouter({ auth: deps.auth, services: deps.work }));
  if (deps.auth && deps.charging) app.use('/api', chargingRouter({ auth: deps.auth, charging: deps.charging }));
  if (deps.auth && deps.carbon) app.use('/api', carbonRouter({ auth: deps.auth, carbon: deps.carbon }));
  if (deps.auth && deps.demo) app.use('/api', demoRouter({ auth: deps.auth, demo: deps.demo }));
  if (deps.auth && deps.fleet) app.use('/api', fleetRouter({ auth: deps.auth, services: deps.fleet }));
  if (deps.auth && deps.rules) app.use('/api', rulesRouter({ auth: deps.auth, rules: deps.rules }));
  if (deps.auth) app.use('/api', incidentsRouter({ auth: deps.auth, incidents: deps.incidents ?? (() => null) }));

  app.use('/api', notFoundHandler);
  app.use(errorHandler(log));
  return app;
}
