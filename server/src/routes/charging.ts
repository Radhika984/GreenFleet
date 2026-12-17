import { Router, type NextFunction, type Request, type Response } from 'express';
import { z } from 'zod';
import { requireRole, userOf, type AuthOptions } from '../core/auth.js';
import { AppError } from '../core/errors.js';
import { validate, type Validated, NO_FIELDS, noInput } from '../core/validate.js';
import { User } from '../models/user.js';
import type { ChargingService, Policy } from '../modules/charging/service.js';

/**
 * Module ⑧ (docs/data-api.md §6): the Charging screen and Settings › Charging policy.
 * D = dispatcher. The switch and the policy are audited and re-plan at once.
 */

const wrap =
  (fn: (req: Request, res: Response) => Promise<unknown>) =>
  (req: Request, res: Response, next: NextFunction) => {
    fn(req, res).then((body) => (body === undefined ? undefined : res.json(body)), next);
  };

export const policySchema = z.strictObject({
  targetPct: z.number().int().min(50).max(100),
  preferSolar: z.boolean(),
  maxBays: z.number().int().min(1).max(8),
  maxKw: z.number().min(1).max(1000),
});

async function actorOf(res: Response) {
  const u = userOf(res);
  const doc = await User.findById(u.userId, { name: 1 }).lean();
  if (!doc) throw new AppError(401, 'UNAUTHENTICATED', 'Sign in to continue.');
  return { id: u.userId, name: doc.name, requestId: (res.locals.reqId as string | undefined) ?? null };
}

export function chargingRouter(deps: { auth: AuthOptions; charging: () => ChargingService | null }): Router {
  const r = Router();
  const D = requireRole(deps.auth, 'dispatcher');
  const svc = (): ChargingService => {
    const s = deps.charging();
    if (!s) throw new AppError(503, 'UNAVAILABLE', 'GreenFleet is starting. Try again in a moment.');
    return s;
  };

  r.get('/charging/bays', D, noInput(), wrap(async () => svc().bays()));
  r.get('/charging/plan', D, noInput(), wrap(async () => svc().plan()));
  r.get('/charging/hubs', D, noInput(), wrap(async () => svc().hubs()));
  r.put(
    '/charging/smart',
    D,
    validate({ query: NO_FIELDS, body: z.strictObject({ enabled: z.boolean() }) }),
    wrap(async (_req, res) => {
      const { body } = res.locals.valid as Validated<{ enabled: boolean }>;
      return svc().setSmart(body.enabled, await actorOf(res));
    }),
  );
  r.get('/charging-policy', D, noInput(), wrap(async () => svc().getPolicy()));
  r.put(
    '/charging-policy',
    D,
    validate({ query: NO_FIELDS, body: policySchema }),
    wrap(async (_req, res) => {
      const { body } = res.locals.valid as Validated<Policy>;
      return svc().setPolicy(body, await actorOf(res));
    }),
  );
  return r;
}
