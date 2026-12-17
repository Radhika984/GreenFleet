import { Router, type NextFunction, type Request, type Response } from 'express';
import { z } from 'zod';
import { requireRole, userOf, type AuthOptions } from '../core/auth.js';
import { AppError } from '../core/errors.js';
import { validate, type Validated, NO_FIELDS, noInput } from '../core/validate.js';
import { User } from '../models/user.js';
import type { Sensitivity } from '../modules/rules/backtest.js';
import type { RuleInput, RulesService } from '../modules/rules/service.js';

/** Module ⑩ (docs/data-api.md §6.2): Settings › Alert rules, backtest, Integrations. D = dispatcher. */

const wrap =
  (fn: (req: Request, res: Response) => Promise<unknown>) =>
  (req: Request, res: Response, next: NextFunction) => {
    fn(req, res).then((body) => (body === undefined ? undefined : res.json(body)), next);
  };

/** Ranges (requirements §4; the rule model enforces the same). */
const zValue = z.union([z.literal(2.5), z.literal(3), z.literal(3.5)]);
const params = z.strictObject({
  z: zValue.optional(),
  limitC: z.number().min(40).max(60).optional(),
  windowMin: z.number().int().min(5).max(60).optional(),
  guardC: z.number().min(35).max(60).optional(),
  guardAirC: z.number().min(5).max(30).optional(),
  limitAirC: z.number().min(5).max(30).optional(),
  pct: z.number().int().min(5).max(50).optional(),
  min: z.number().int().min(1).max(120).optional(),
});
const rule = z.strictObject({
  key: z.enum(['battery_heat', 'low_charge', 'idle', 'telemetry_delay']),
  enabled: z.boolean(),
  action: z.enum(['auto', 'approve', 'alert']).optional(),
  audience: z.enum(['dispatcher', 'all_dispatchers']).optional(),
  params,
}).refine((r) => r.key !== 'telemetry_delay' || r.params.min === undefined || r.params.min <= 60, {
  // requirements §4: telemetry delay 1–60 min (idle, which shares the field, allows 1–120).
  message: 'Use 1 to 60 minutes.', path: ['params', 'min'],
});
export const rulesBody = z.strictObject({ rules: z.array(rule).min(1).max(4) });
export const backtestBody = z.strictObject({ z: zValue, limitC: z.number().min(40).max(60), windowMin: z.number().int().min(5).max(60) });

async function actorOf(res: Response) {
  const u = userOf(res);
  const doc = await User.findById(u.userId, { name: 1 }).lean();
  if (!doc) throw new AppError(401, 'UNAUTHENTICATED', 'Sign in to continue.');
  return { id: u.userId, name: doc.name, requestId: (res.locals.reqId as string | undefined) ?? null };
}

export function rulesRouter(deps: { auth: AuthOptions; rules: () => RulesService | null }): Router {
  const r = Router();
  const D = requireRole(deps.auth, 'dispatcher');
  const svc = (): RulesService => {
    const s = deps.rules();
    if (!s) throw new AppError(503, 'UNAVAILABLE', 'GreenFleet is starting. Try again in a moment.');
    return s;
  };
  r.get('/rules', D, noInput(), wrap(async () => svc().list()));
  r.put(
    '/rules',
    D,
    validate({ query: NO_FIELDS, body: rulesBody }),
    wrap(async (_req, res) => {
      const { body } = res.locals.valid as Validated<{ rules: RuleInput[] }>;
      return svc().save(body.rules, await actorOf(res));
    }),
  );
  r.post(
    '/rules/backtest',
    D,
    validate({ query: NO_FIELDS, body: backtestBody }),
    wrap(async (_req, res) => {
      const { body } = res.locals.valid as Validated<{ z: Sensitivity; limitC: number; windowMin: number }>;
      return svc().backtest(body.z, body.limitC, body.windowMin);
    }),
  );
  r.get('/integrations', D, noInput(), wrap(async () => svc().integrations()));
  return r;
}
