import type { NextFunction, Request, Response } from 'express';
import jwt from 'jsonwebtoken';
import { z } from 'zod';
import { VAN_CODE } from '@greenfleet/shared';
import { AppError } from './errors.js';

/**
 * Session check for the REST API (docs/data-api.md §6, §8): the httpOnly cookie `gf_session`
 * carries an HS256 JWT {sub, role, vanId?, jti}. Module ⑥ issues it and adds revocation
 * through `sessionValid`; module ⑤ only reads it. Roles: D = dispatcher, Dr = driver.
 */

export const SESSION_COOKIE = 'gf_session';

export interface SessionUser {
  userId: string;
  role: 'dispatcher' | 'driver';
  vanId: string | null;
  jti: string | null;
  /**
   * A "Try the demo" session, or a sign-in to one of the demo accounts: on the
   * shared hosted demo it may not change the team or the organization, and its added vans are capped.
   */
  demo: boolean;
}

const claimsSchema = z.object({
  sub: z.string().min(1),
  role: z.enum(['dispatcher', 'driver']),
  vanId: z.string().regex(VAN_CODE).nullish(),
  jti: z.string().optional(),
  demo: z.literal(true).optional(),
});

export interface AuthOptions {
  jwtSecret: string;
  sessionValid?: (u: SessionUser) => Promise<boolean>;
}

export function readSession(token: string | undefined, secret: string): SessionUser | null {
  if (!token) return null;
  try {
    const parsed = claimsSchema.safeParse(jwt.verify(token, secret, { algorithms: ['HS256'] }));
    if (!parsed.success) return null;
    return { userId: parsed.data.sub, role: parsed.data.role, vanId: parsed.data.vanId ?? null, jti: parsed.data.jti ?? null, demo: parsed.data.demo === true };
  } catch {
    return null;
  }
}

/** Requires a valid session with one of the roles; the user goes to res.locals.user. */
export function requireRole(o: AuthOptions, ...roles: SessionUser['role'][]) {
  return (req: Request, res: Response, next: NextFunction) => {
    void (async () => {
      const cookies = (req as Request & { cookies?: Record<string, string> }).cookies;
      const user = readSession(cookies?.[SESSION_COOKIE], o.jwtSecret);
      if (!user || (o.sessionValid && !(await o.sessionValid(user)))) {
        return next(new AppError(401, 'UNAUTHENTICATED', 'Sign in to continue.'));
      }
      if (!roles.includes(user.role)) return next(new AppError(403, 'FORBIDDEN', "You don't have access to this."));
      res.locals.user = user;
      next();
    })().catch(next);
  };
}

/** After requireRole: a demo session may not do this (the hosted demo is shared by every visitor). */
export function refuseDemo(req: Request, res: Response, next: NextFunction): void {
  void req;
  if ((res.locals.user as SessionUser | undefined)?.demo) {
    return next(new AppError(403, 'DEMO_LOCKED', "The demo account can't change this. Sign in with your own account to do it."));
  }
  next();
}

export function userOf(res: Response): SessionUser {
  return res.locals.user as SessionUser;
}
