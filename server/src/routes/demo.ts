import { Router, type NextFunction, type Request, type Response } from 'express';
import { z } from 'zod';
import { VAN_CODE } from '@greenfleet/shared';
import { requireRole, userOf, type AuthOptions } from '../core/auth.js';
import { AppError } from '../core/errors.js';
import { validate, type Validated, NO_FIELDS, noInput } from '../core/validate.js';
import { DEMO_TARGET, type DemoService } from '../modules/demo/service.js';

/**
 * Module ⑪ (docs/data-api.md §6.8): Shift + O on Command. Mounted only when DEMO_MODE=true, so
 * otherwise the path answers 404 like any unknown one. D = dispatcher.
 */

const wrap =
  (fn: (req: Request, res: Response) => Promise<unknown>) =>
  (req: Request, res: Response, next: NextFunction) => {
    fn(req, res).then((body) => (body === undefined ? undefined : res.json(body)), next);
  };

const REFUSED = {
  INCIDENT_OPEN: [409, 'An overheating incident is already open.'],
  INJECT_PENDING: [409, 'A demo fault is already being injected.'],
  DEMO_COOLDOWN: [429, 'A demo fault was injected moments ago. Try again shortly.'],
  UNKNOWN_VAN: [404, 'Not found.'],
} as const;

export function demoRouter(deps: { auth: AuthOptions; demo: () => DemoService | null }): Router {
  const r = Router();
  const D = requireRole(deps.auth, 'dispatcher');
  r.post(
    '/demo/inject',
    D,
    validate({ query: NO_FIELDS, body: z.strictObject({ vanCode: z.string().regex(VAN_CODE).optional() }) }),
    wrap(async (_req, res) => {
      const svc = deps.demo();
      if (!svc) throw new AppError(503, 'UNAVAILABLE', 'GreenFleet is starting. Try again in a moment.');
      const { body } = res.locals.valid as Validated<{ vanCode?: string }>;
      const out = await svc.request(body.vanCode ?? DEMO_TARGET, 'key', userOf(res).userId);
      if (out.status === 'injected') return { status: 'injected', vanCode: out.vanId };
      if (out.status === 'waiting') {
        out.done.catch(() => undefined);
        res.status(202);
        return { status: 'waiting', vanCode: out.vanId, maxWaitS: out.maxWaitS };
      }
      const [status, msg] = REFUSED[out.code];
      throw new AppError(status, out.code === 'UNKNOWN_VAN' ? 'NOT_FOUND' : out.code, msg, undefined, out.retryAfterS ? { retryAfterS: out.retryAfterS } : undefined);
    }),
  );
  return r;
}
