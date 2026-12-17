import { Router, type NextFunction, type Request, type Response } from 'express';
import type { Types } from 'mongoose';
import { z } from 'zod';
import { VAN_CODE } from '@greenfleet/shared';
import { requireRole, userOf, type AuthOptions } from '../core/auth.js';
import { AppError } from '../core/errors.js';
import { validate, type Validated, NO_FIELDS, noInput } from '../core/validate.js';
import { User } from '../models/user.js';
import type { MessageService } from '../modules/messages/service.js';
import type { NotificationService } from '../modules/notifications/service.js';
import { search } from '../modules/search/service.js';
import type { Ingest } from '../modules/telemetry/ingest.js';
import type { VanService } from '../modules/vans/service.js';
import type { WorkOrderService } from '../modules/workorders/service.js';

/**
 * Module ⑦ (docs/data-api.md §6.3, §6.5, §6.7): messages, notifications, search, work orders,
 * Add vehicle and the driver list. D = dispatcher, Dr = driver.
 */

export interface WorkServices {
  orgId: Types.ObjectId;
  ingest: Ingest;
  notifications: NotificationService;
  messages: MessageService;
  workOrders: WorkOrderService;
  vanService: VanService;
}

const wrap =
  (fn: (req: Request, res: Response) => Promise<unknown>) =>
  (req: Request, res: Response, next: NextFunction) => {
    fn(req, res).then((body) => (body === undefined ? undefined : res.json(body)), next);
  };

const reqId = (res: Response) => (res.locals.reqId as string | undefined) ?? null;
const objectId = z.string().regex(/^[0-9a-f]{24}$/);

async function nameOf(userId: string): Promise<string> {
  const u = await User.findById(userId, { name: 1 }).lean();
  if (!u) throw new AppError(401, 'UNAUTHENTICATED', 'Sign in to continue.');
  return u.name;
}

export function workRouter(deps: { auth: AuthOptions; services: () => WorkServices | null }): Router {
  const r = Router();
  const D = requireRole(deps.auth, 'dispatcher');
  const svc = (): WorkServices => {
    const s = deps.services();
    if (!s) throw new AppError(503, 'UNAVAILABLE', 'GreenFleet is starting. Try again in a moment.');
    return s;
  };

  // ---- Messages (EXT-CMD-12) ----
  r.post(
    '/messages',
    D,
    validate({ query: NO_FIELDS, body: z.strictObject({ vanCode: z.string().regex(VAN_CODE), text: z.string().trim().min(1).max(500) }) }),
    wrap(async (_req, res) => {
      const { body } = res.locals.valid as Validated<{ vanCode: string; text: string }>;
      const u = userOf(res);
      return svc().messages.send(body.vanCode, body.text, { id: u.userId, name: await nameOf(u.userId), requestId: reqId(res) });
    }),
  );

  r.post(
    '/driver/messages/:id/read',
    requireRole(deps.auth, 'driver', 'dispatcher'),
    validate({ query: NO_FIELDS, body: NO_FIELDS, params: z.strictObject({ id: objectId }) }),
    wrap(async (_req, res) => {
      const u = userOf(res);
      if (u.role !== 'driver') throw new AppError(403, 'READ_ONLY', "This is a read-only view of the driver's app.");
      const { params } = res.locals.valid as Validated<unknown, unknown, { id: string }>;
      await svc().messages.markRead(params.id, { userId: u.userId, vanId: u.vanId });
      res.status(204).end();
      return undefined;
    }),
  );

  // ---- Notifications (EXT-CMD-06) ----
  r.get(
    '/notifications',
    D,
    validate({ query: z.strictObject({ limit: z.coerce.number().int().min(1).max(50).default(8) }) }),
    wrap(async (_req, res) => {
      const { query } = res.locals.valid as Validated<unknown, { limit: number }>;
      return svc().notifications.list(userOf(res).userId, query.limit);
    }),
  );

  r.post(
    '/notifications/read',
    D,
    validate({ query: NO_FIELDS, body: z.strictObject({ ids: z.union([z.literal('all'), z.array(objectId).min(1).max(50)]) }) }),
    wrap(async (_req, res) => {
      const { body } = res.locals.valid as Validated<{ ids: string[] | 'all' }>;
      return svc().notifications.markRead(userOf(res).userId, body.ids);
    }),
  );

  // ---- Search (EXT-SH-04) ----
  r.get(
    '/search',
    D,
    validate({ query: z.strictObject({ q: z.string().trim().min(1).max(64) }) }),
    wrap(async (_req, res) => {
      const { query } = res.locals.valid as Validated<unknown, { q: string }>;
      const s = svc();
      return search(query.q, { orgId: s.orgId, ingest: s.ingest });
    }),
  );

  // ---- Work orders (EXT-VEH-08) ----
  r.get(
    '/vans/:code/work-orders/draft',
    D,
    validate({
      params: z.strictObject({ code: z.string().regex(VAN_CODE) }),
      query: z.strictObject({ incident: z.string().regex(/^INC-\d{4,}$/).optional(), slot: z.enum(['after_shift', 'tomorrow_0800']).optional() }),
    }),
    wrap(async (_req, res) => {
      const { params, query } = res.locals.valid as Validated<unknown, { incident?: string; slot?: string }, { code: string }>;
      return svc().workOrders.draft(params.code, query.incident, query.slot);
    }),
  );

  r.post(
    '/work-orders',
    D,
    validate({
      query: NO_FIELDS,
      body: z.strictObject({
        vanCode: z.string().regex(VAN_CODE),
        task: z.string().trim().min(3).max(120),
        workshopId: objectId,
        slotId: z.enum(['after_shift', 'tomorrow_0800']),
        incidentCode: z.string().regex(/^INC-\d{4,}$/).optional(),
      }),
    }),
    wrap(async (_req, res) => {
      const { body } = res.locals.valid as Validated<{ vanCode: string; task: string; workshopId: string; slotId: string; incidentCode?: string }>;
      const u = userOf(res);
      res.status(201);
      return svc().workOrders.create(body, { id: u.userId, name: await nameOf(u.userId), requestId: reqId(res) });
    }),
  );

  r.get(
    '/vans/:code/work-orders',
    D,
    validate({ query: NO_FIELDS, params: z.strictObject({ code: z.string().regex(VAN_CODE) }) }),
    wrap(async (_req, res) => {
      const { params } = res.locals.valid as Validated<unknown, unknown, { code: string }>;
      return svc().workOrders.listForVan(params.code);
    }),
  );

  r.get('/workshops', D, noInput(), wrap(async () => svc().workOrders.workshops()));

  r.get(
    '/workshops/:id/queue',
    D,
    validate({ query: NO_FIELDS, params: z.strictObject({ id: objectId }) }),
    wrap(async (_req, res) => {
      const { params } = res.locals.valid as Validated<unknown, unknown, { id: string }>;
      return svc().workOrders.queue(params.id);
    }),
  );

  // ---- Add vehicle (EXT-FLT-07) and drivers ----
  r.post(
    '/vans',
    D,
    validate({ query: NO_FIELDS, body: z.strictObject({ plate: z.string().trim().min(1).max(20), model: z.literal('Tata Ace EV'), driverId: objectId.nullable() }) }),
    wrap(async (_req, res) => {
      const { body } = res.locals.valid as Validated<{ plate: string; model: 'Tata Ace EV'; driverId: string | null }>;
      res.status(201);
      return svc().vanService.add(body, { id: userOf(res).userId, requestId: reqId(res), demo: userOf(res).demo });
    }),
  );

  r.get(
    '/drivers',
    D,
    validate({ query: z.strictObject({ unassigned: z.enum(['', 'true', 'false']).optional() }) }),
    wrap(async (_req, res) => {
      const { query } = res.locals.valid as Validated<unknown, { unassigned?: string }>;
      return svc().vanService.drivers(query.unassigned === '' || query.unassigned === 'true');
    }),
  );

  return r;
}
