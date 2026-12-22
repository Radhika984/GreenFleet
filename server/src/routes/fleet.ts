import { Router, type NextFunction, type Request, type Response } from 'express';
import { z } from 'zod';
import { VAN_CODE } from '@greenfleet/shared';
import { refuseDemo, requireRole, userOf, type AuthOptions } from '../core/auth.js';
import { AppError } from '../core/errors.js';
import { NO_FIELDS, validate, type Validated } from '../core/validate.js';
import type { ChargingService } from '../modules/charging/service.js';
import type { DriverService } from '../modules/driver/service.js';
import type { FleetService } from '../modules/fleet/service.js';
import type { MapService } from '../modules/map/service.js';

/**
 * Organization, fleet, vans, map, chargers and the Driver app (docs/data-api.md §6.2, §6.3, §6.7).
 * D = dispatcher, Dr = driver. A driver may read their own van and its Driver app; a dispatcher
 * opens any van's Driver app read-only (Q3).
 */

export interface FleetServices {
  fleet: FleetService;
  map: MapService;
  driver: DriverService;
  charging: ChargingService;
}

const wrap =
  (fn: (req: Request, res: Response) => Promise<unknown>) =>
  (req: Request, res: Response, next: NextFunction) => {
    fn(req, res).then((body) => (body === undefined ? undefined : res.json(body)), next);
  };

const code = z.strictObject({ code: z.string().regex(VAN_CODE) });
const noQuery = NO_FIELDS;
type CodeParams = Validated<unknown, unknown, { code: string }>;

export function fleetRouter(deps: { auth: AuthOptions; services: () => FleetServices | null }): Router {
  const r = Router();
  const D = requireRole(deps.auth, 'dispatcher');
  const any = requireRole(deps.auth, 'dispatcher', 'driver');
  const svc = (): FleetServices => {
    const s = deps.services();
    if (!s) throw new AppError(503, 'UNAVAILABLE', 'GreenFleet is starting. Try again in a moment.');
    return s;
  };

  // ---- Organization (EXT-SET-07; dispatch number EXT-DRV-05) ----
  r.get('/org', D, validate({ query: noQuery }), wrap(async () => svc().fleet.org()));
  r.patch(
    '/org',
    D,
    refuseDemo, // the depot, name and dispatch number are shown to every visitor
    validate({
      query: NO_FIELDS,
      body: z
        .strictObject({
          name: z.string().trim().min(1).max(80).optional(),
          depot: z.strictObject({ lat: z.number().min(-90).max(90), lon: z.number().min(-180).max(180) }).optional(),
          timeZone: z.string().trim().min(1).max(64).optional(),
          // Call dispatch (EXT-DRV-05); empty or null clears it (the button is then disabled).
          dispatchPhone: z.union([z.literal(''), z.null(), z.string().trim().regex(/^\+?[0-9][0-9 ()-]{5,18}$/, 'Use a phone number like +91 120 400 0000.')]).optional(),
        })
        .refine((b) => Object.keys(b).length > 0, { message: 'Nothing to change' }),
    }),
    wrap(async (_req, res) => {
      const { body } = res.locals.valid as Validated<{ name?: string; depot?: { lat: number; lon: number }; timeZone?: string; dispatchPhone?: string | null }>;
      return svc().fleet.updateOrg(body, { id: userOf(res).userId, requestId: (res.locals.reqId as string | undefined) ?? null });
    }),
  );

  // ---- Fleet (EXT-CMD-13, EXT-FLT-01…06) ----
  r.get('/fleet/summary', D, validate({ query: noQuery }), wrap(async () => svc().fleet.summary()));
  r.get('/vans', D, validate({ query: noQuery }), wrap(async () => svc().fleet.vans()));

  // ---- Vehicle (EXT-VEH-01…07) ----
  r.get(
    '/vans/:code',
    any,
    validate({ params: code, query: noQuery }),
    wrap(async (_req, res) => {
      const { params } = res.locals.valid as CodeParams;
      const u = userOf(res);
      const s = svc();
      if (u.role === 'driver') {
        const v = await s.fleet.van(params.code); // 404 first, then ownership
        if (u.vanId !== params.code) throw new AppError(403, 'FORBIDDEN', 'You can only see your own van.');
        return v;
      }
      return s.fleet.van(params.code);
    }),
  );
  r.get(
    '/vans/:code/health',
    D,
    validate({ params: code, query: z.strictObject({ months: z.coerce.number().int().min(1).max(24).default(12) }) }),
    wrap(async (_req, res) => {
      const { params, query } = res.locals.valid as Validated<unknown, { months: number }, { code: string }>;
      return svc().fleet.health(params.code, query.months);
    }),
  );
  r.get(
    '/vans/:code/temperature-today',
    D,
    validate({ params: code, query: noQuery }),
    wrap(async (_req, res) => svc().fleet.temperatureToday((res.locals.valid as CodeParams).params.code)),
  );
  r.get(
    '/vans/:code/trips',
    D,
    validate({
      params: code,
      query: z.strictObject({
        date: z.string().regex(/^\d{4}-\d{2}-\d{2}$/).refine((d) => !Number.isNaN(Date.parse(`${d}T00:00:00Z`)) && new Date(`${d}T00:00:00Z`).toISOString().startsWith(d), 'Invalid date').optional(),
      }),
    }),
    wrap(async (_req, res) => {
      const { params, query } = res.locals.valid as Validated<unknown, { date?: string }, { code: string }>;
      return svc().fleet.trips(params.code, query.date);
    }),
  );
  r.get(
    '/vans/:code/maintenance',
    D,
    validate({ params: code, query: noQuery }),
    wrap(async (_req, res) => svc().fleet.maintenance((res.locals.valid as CodeParams).params.code)),
  );

  // ---- Map (EXT-MAP-01…04) and chargers (EXT-OCM-02) ----
  r.get('/map/meta', any, validate({ query: noQuery }), wrap(async () => svc().map.meta()));
  r.get('/map/in-use', D, validate({ query: noQuery }), wrap(async () => svc().map.inUse()));
  r.get(
    '/map/layers',
    any,
    validate({ query: z.strictObject({ zoom: z.coerce.number().int().min(0).max(3).default(0) }) }),
    wrap(async (_req, res) => {
      const { query } = res.locals.valid as Validated<unknown, { zoom: number }>;
      const { body, etag } = await svc().map.layers(query.zoom);
      res.set('ETag', etag);
      res.set('Cache-Control', 'private, no-cache');
      return body;
    }),
  );
  r.get('/chargers', D, validate({ query: noQuery }), wrap(async () => svc().charging.chargers()));

  // ---- Driver app (EXT-DRV-01…07) ----
  const vanQuery = z.strictObject({ van: z.string().regex(VAN_CODE).optional() });
  r.get(
    '/driver/state',
    any,
    validate({ query: vanQuery }),
    wrap(async (_req, res) => {
      const { query } = res.locals.valid as Validated<unknown, { van?: string }>;
      const s = svc();
      const { code: van, readOnly } = await s.driver.resolveVan(userOf(res), query.van);
      return s.driver.state(van, readOnly);
    }),
  );
  r.get(
    '/driver/today',
    any,
    validate({ query: vanQuery }),
    wrap(async (_req, res) => {
      const { query } = res.locals.valid as Validated<unknown, { van?: string }>;
      const s = svc();
      const { code: van } = await s.driver.resolveVan(userOf(res), query.van);
      return s.driver.today(van);
    }),
  );

  return r;
}
