import { Router, type NextFunction, type Request, type Response } from 'express';
import { z } from 'zod';
import { requireRole, type AuthOptions } from '../core/auth.js';
import { AppError } from '../core/errors.js';
import { validate, type Validated, NO_FIELDS, noInput } from '../core/validate.js';
import type { CarbonService, Period } from '../modules/carbon/service.js';

/** Module ⑨ (docs/data-api.md §6.6): Sustainability and the Command CO₂ tile. D = dispatcher. */

const wrap =
  (fn: (req: Request, res: Response) => Promise<unknown>) =>
  (req: Request, res: Response, next: NextFunction) => {
    fn(req, res).then((body) => (body === undefined ? undefined : res.json(body)), next);
  };

export function carbonRouter(deps: { auth: AuthOptions; carbon: () => CarbonService | null }): Router {
  const r = Router();
  const D = requireRole(deps.auth, 'dispatcher');
  const svc = (): CarbonService => {
    const s = deps.carbon();
    if (!s) throw new AppError(503, 'UNAVAILABLE', 'GreenFleet is starting. Try again in a moment.');
    return s;
  };
  r.get(
    '/carbon',
    D,
    validate({ query: z.strictObject({ period: z.enum(['month', 'last', 'ytd']).default('month') }) }),
    wrap(async (_req, res) => {
      const { query } = res.locals.valid as Validated<unknown, { period: Period }>;
      return svc().period(query.period);
    }),
  );
  r.get('/carbon/today', D, noInput(), wrap(async () => svc().today()));
  return r;
}
