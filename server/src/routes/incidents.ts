import { Router, type Response } from 'express';
import { z } from 'zod';
import { requireRole, userOf, type AuthOptions } from '../core/auth.js';
import { AppError } from '../core/errors.js';
import { validate, type Validated, NO_FIELDS, noInput } from '../core/validate.js';
import { User } from '../models/user.js';
import { Incident } from '../modules/incidents/model.js';
import type { Actor, IncidentService } from '../modules/incidents/service.js';

/**
 * Incidents, approvals, Autopilot and driver reports (docs/data-api.md §6.4, module ⑤).
 * D = dispatcher, Dr = driver.
 */

export const REPORT_TYPES = ['Battery or charging', 'Warning light', 'Tyre or brakes', 'Damage', 'Delivery problem', 'Other'] as const;

const codeParams = z.strictObject({ code: z.string().regex(/^INC-\d{4,}$/) });
const optionId = z.string().regex(/^(depot|hub:[A-Za-z0-9]{1,40})$/);

async function actorOf(res: Response): Promise<Extract<Actor, { type: 'user' }>> {
  const u = userOf(res);
  const doc = await User.findById(u.userId, { name: 1 }).lean();
  if (!doc) throw new AppError(401, 'UNAUTHENTICATED', 'Sign in to continue.');
  return { type: 'user', id: u.userId, name: doc.name, requestId: (res.locals.reqId as string | undefined) ?? null };
}

const wrap =
  (fn: (req: Parameters<Parameters<Router['get']>[1]>[0], res: Response) => Promise<unknown>) =>
  (req: Parameters<Parameters<Router['get']>[1]>[0], res: Response, next: (err?: unknown) => void) => {
    fn(req, res).then((body) => res.json(body), next);
  };

export function incidentsRouter(deps: { auth: AuthOptions; incidents: () => IncidentService | null }): Router {
  const r = Router();
  const D = requireRole(deps.auth, 'dispatcher');
  const svc = (): IncidentService => {
    const s = deps.incidents();
    if (!s) throw new AppError(503, 'UNAVAILABLE', 'GreenFleet is starting. Try again in a moment.');
    return s;
  };

  r.get('/incidents', D, validate({ query: z.strictObject({ state: z.enum(['open', 'resolved']).default('open'), limit: z.coerce.number().int().min(1).max(100).default(50) }) }), wrap(async (_req, res) => {
    const { query } = res.locals.valid as Validated<unknown, { state: 'open' | 'resolved'; limit: number }>;
    return svc().list(query.state, query.limit);
  }));

  r.get('/incidents/attention', D, noInput(), wrap(async () => svc().attentionCards()));

  r.get('/incidents/:code', D, validate({ query: NO_FIELDS, params: codeParams }), wrap(async (_req, res) => {
    const { params } = res.locals.valid as Validated<unknown, unknown, { code: string }>;
    return svc().detail(params.code);
  }));

  r.get('/incidents/:code/options', D, validate({ query: NO_FIELDS, params: codeParams }), wrap(async (_req, res) => {
    const { params } = res.locals.valid as Validated<unknown, unknown, { code: string }>;
    return svc().optionsFor(params.code);
  }));

  r.post('/incidents/:code/approve', D, validate({ query: NO_FIELDS, params: codeParams, body: z.strictObject({ optionId: optionId.optional() }) }), wrap(async (_req, res) => {
    const { params, body } = res.locals.valid as Validated<{ optionId?: string }, unknown, { code: string }>;
    return { incident: await svc().approve(params.code, body.optionId, await actorOf(res)) };
  }));

  r.post('/incidents/:code/override', D, validate({ query: NO_FIELDS, params: codeParams, body: z.strictObject({ optionId }) }), wrap(async (_req, res) => {
    const { params, body } = res.locals.valid as Validated<{ optionId: string }, unknown, { code: string }>;
    return { incident: await svc().override(params.code, body.optionId, await actorOf(res)) };
  }));

  r.put('/org/autopilot', D, validate({ query: NO_FIELDS, body: z.strictObject({ enabled: z.boolean() }) }), wrap(async (_req, res) => {
    const { body } = res.locals.valid as Validated<{ enabled: boolean }>;
    return svc().setAutopilot(body.enabled, await actorOf(res));
  }));

  // A driver reports a problem with their own van (EXT-DRV-08). A dispatcher's Driver view is read-only.
  r.post('/driver/reports', requireRole(deps.auth, 'driver', 'dispatcher'), validate({ query: NO_FIELDS, body: z.strictObject({ type: z.enum(REPORT_TYPES), note: z.string().trim().min(1).max(500) }) }), wrap(async (_req, res) => {
    const u = userOf(res);
    if (u.role !== 'driver') throw new AppError(403, 'READ_ONLY', "This is a read-only view of the driver's app.");
    if (!u.vanId) throw new AppError(403, 'FORBIDDEN', 'No van is assigned to you.');
    const { body } = res.locals.valid as Validated<{ type: string; note: string }>;
    return svc().driverReport(u.vanId, u.userId, body.type, body.note);
  }));

  // Login hero (EXT-AUTH-08): the latest real injected (demo) incident with a decision; until one
  // exists, the latest seeded incident, flagged seeded.
  r.get('/public/login-hero', noInput(), wrap(async () => {
    const pick = async (q: Record<string, unknown>) =>
      Incident.findOne({ ...q, type: 'battery_heat', 'facts.decisionMs': { $type: 'number' }, 'facts.marginC': { $type: 'number' } }, { code: 1, facts: 1 })
        .sort({ openedAt: -1 })
        .lean();
    const real = await pick({ injected: true, seeded: false });
    const inc = real ?? (await pick({ seeded: true }));
    if (!inc) return { marginC: null, decisionS: null, incidentCode: null, seeded: false };
    const f = inc.facts as { marginC: number; decisionMs: number };
    // Measured values, unrounded beyond the millisecond; the UI formats them.
    return { marginC: Math.round(f.marginC * 10) / 10, decisionS: Math.round(f.decisionMs) / 1000, incidentCode: inc.code, seeded: !real };
  }));

  return r;
}
