import { Router } from 'express';
import type { Health, Pipeline } from '@greenfleet/shared';
import { isDbConnected, getUsageMb } from '../db/mongo.js';

export interface HealthDeps {
  version: string;
  limitMb: number;
  startedAt: number;
  measureMb?: () => Promise<number>;
  isConnected?: () => boolean;
  cacheMs?: number;
  /** Telemetry pipeline status, once the runtime is up. */
  pipeline?: () => Pipeline | null;
}

/** GET /api/health. Public. Database size is cached for 60 s (dbStats is not free). */
export function healthRouter(deps: HealthDeps): Router {
  const measure = deps.measureMb ?? getUsageMb;
  const connected = deps.isConnected ?? isDbConnected;
  const cacheMs = deps.cacheMs ?? 60_000;
  let cached: { at: number; mb: number } | null = null;

  const router = Router();
  router.get('/health', async (_req, res) => {
    const isUp = connected();
    let sizeMb: number | null = null;
    if (isUp) {
      try {
        if (!cached || Date.now() - cached.at > cacheMs) cached = { at: Date.now(), mb: await measure() };
        sizeMb = Math.round(cached.mb * 10) / 10;
      } catch {
        sizeMb = null;
      }
    }
    const body: Health = {
      ok: isUp,
      version: deps.version,
      uptimeS: Math.round((Date.now() - deps.startedAt) / 1000),
      db: {
        connected: isUp,
        sizeMb,
        limitMb: deps.limitMb,
        pct: sizeMb === null ? null : Math.round((sizeMb / deps.limitMb) * 1000) / 10,
      },
    };
    const pipeline = deps.pipeline?.();
    if (pipeline) body.pipeline = pipeline;
    res.status(isUp ? 200 : 503).set('Cache-Control', 'no-store').json(body);
  });
  return router;
}
