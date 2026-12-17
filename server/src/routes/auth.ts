import { Router, type CookieOptions, type NextFunction, type Request, type Response } from 'express';
import { ipKeyGenerator, rateLimit, type RateLimitRequestHandler } from 'express-rate-limit';
import jwt from 'jsonwebtoken';
import { z } from 'zod';
import { VAN_CODE } from '@greenfleet/shared';
import { readSession, refuseDemo, requireRole, SESSION_COOKIE, userOf, type AuthOptions } from '../core/auth.js';
import { AppError } from '../core/errors.js';
import type { Logger } from '../core/log.js';
import { validate, type Validated, NO_FIELDS, noInput } from '../core/validate.js';
import {
  authorizeUrl,
  fetchIdentity,
  newPkce,
  PROVIDERS,
  redirectUri,
  sameState,
  type Provider,
  type ProviderConfig,
} from '../modules/auth/oauth.js';
import type { AuthService, IssuedSession } from '../modules/auth/service.js';

/**
 * Auth, session, OAuth, invites and the team list (docs/data-api.md §6.1, §6.2; module ⑥).
 */

export const OAUTH_COOKIE = 'gf_oauth';
const OAUTH_PATH = '/api/auth/oauth';
const OAUTH_STATE_MS = 10 * 60_000;

export interface AuthRouterDeps {
  auth: AuthOptions;
  service: AuthService;
  log: Logger;
  isProd: boolean;
  clientOrigin: string;
  oauth: Partial<Record<Provider, ProviderConfig>>;
  oauthRedirectBase: string;
  /** Injectable for tests (a mocked provider). */
  fetchImpl?: typeof fetch;
}

const email = z.string().trim().toLowerCase().pipe(z.email().max(254));
const password = z.string().min(8, 'Use at least 8 characters.').max(128);

function limitError(windowMs: number) {
  return (_req: Request, _res: Response, next: NextFunction) =>
    next(new AppError(429, 'RATE_LIMITED', 'Too many attempts. Try again in 5 minutes.', undefined, { retryAfterS: Math.ceil(windowMs / 1000) }));
}

const ipOf = (req: Request): string => ipKeyGenerator(req.ip ?? '0.0.0.0');
const emailOf = (req: Request): string => {
  const raw = (req.body as { email?: unknown } | undefined)?.email;
  return typeof raw === 'string' ? raw.trim().toLowerCase().slice(0, 254) : '';
};

/**
 * EXT-AUTH-02: failed sign-ins 5 / 5 min per email+IP, 20 / 15 min per email (any IP),
 * 30 / 15 min per IP (any email). Only failures count (a successful sign-in is not counted).
 */
export function loginLimiters(): RateLimitRequestHandler[] {
  const make = (windowMs: number, limit: number, key: (req: Request) => string) =>
    rateLimit({
      windowMs,
      limit,
      skipSuccessfulRequests: true,
      standardHeaders: 'draft-8',
      legacyHeaders: false,
      keyGenerator: key,
      handler: limitError(windowMs),
    });
  return [
    make(5 * 60_000, 5, (req) => `ei:${emailOf(req)}|${ipOf(req)}`),
    make(15 * 60_000, 20, (req) => `e:${emailOf(req)}`),
    make(15 * 60_000, 30, (req) => `i:${ipOf(req)}`),
  ];
}

const perIp = (windowMs: number, limit: number) =>
  rateLimit({ windowMs, limit, standardHeaders: 'draft-8', legacyHeaders: false, keyGenerator: ipOf, handler: limitError(windowMs) });

const wrap =
  (fn: (req: Request, res: Response) => Promise<unknown>) =>
  (req: Request, res: Response, next: NextFunction) => {
    fn(req, res).then((body) => (body === undefined ? undefined : res.json(body)), next);
  };

export function authRouter(d: AuthRouterDeps): Router {
  const r = Router();
  const reqId = (res: Response) => (res.locals.reqId as string | undefined) ?? null;

  const cookieBase: CookieOptions = { httpOnly: true, sameSite: 'lax', secure: d.isProd, path: '/' };
  const setSession = (res: Response, s: IssuedSession) => {
    res.cookie(SESSION_COOKIE, s.token, s.maxAgeMs ? { ...cookieBase, maxAge: s.maxAgeMs } : cookieBase);
  };
  const client = (path: string) => `${d.clientOrigin.replace(/\/$/, '')}${path}`;

  r.post(
    '/auth/login',
    ...loginLimiters(),
    validate({ query: NO_FIELDS, body: z.strictObject({ email, password: z.string().min(1).max(128), remember: z.boolean().default(false) }) }),
    wrap(async (_req, res) => {
      const { body } = res.locals.valid as Validated<{ email: string; password: string; remember: boolean }>;
      const s = await d.service.login(body.email, body.password, body.remember);
      setSession(res, s);
      return { user: s.user };
    }),
  );

  r.post(
    '/auth/demo',
    (_req, _res, next) => next(d.service.providers({ google: false, microsoft: false }).demo ? undefined : new AppError(404, 'NOT_FOUND', 'Not found.')),
    perIp(15 * 60_000, 20),
    validate({ query: NO_FIELDS, body: z.strictObject({ role: z.enum(['dispatcher', 'driver']) }) }),
    wrap(async (_req, res) => {
      const { body } = res.locals.valid as Validated<{ role: 'dispatcher' | 'driver' }>;
      const s = await d.service.demoLogin(body.role);
      setSession(res, s);
      return { user: s.user };
    }),
  );

  // Signing out works with any cookie, even an expired one: the session is revoked and the cookie cleared.
  r.post('/auth/logout', (req, res, next) => {
    const token = (req.cookies as Record<string, string> | undefined)?.[SESSION_COOKIE];
    const s = readSession(token, d.auth.jwtSecret);
    d.service
      .logout(s?.jti ?? null)
      .then(() => {
        res.clearCookie(SESSION_COOKIE, cookieBase);
        res.status(204).end();
      }, next);
  });

  r.get('/me', requireRole(d.auth, 'dispatcher', 'driver'), noInput(), wrap(async (_req, res) => d.service.me(userOf(res))));

  r.get('/auth/providers', noInput(), (_req, res) => {
    res.json(d.service.providers({ google: !!d.oauth.google, microsoft: !!d.oauth.microsoft }));
  });

  // ---- OAuth (EXT-AUTH-05, 06) ----
  const providerParam = z.strictObject({ provider: z.enum(PROVIDERS as [Provider, ...Provider[]]) });
  const stateClaims = z.object({ p: z.enum(['google', 'microsoft']), s: z.string().min(20), v: z.string().min(20) });
  const oauthCookie: CookieOptions = { httpOnly: true, sameSite: 'lax', secure: d.isProd, path: OAUTH_PATH };
  const fail = (res: Response, error: string, p?: Provider) =>
    res.redirect(302, client(`/login?error=${error}${p ? `&provider=${p}` : ''}`));

  r.get('/auth/oauth/:provider/start', validate({ params: providerParam }), (_req, res) => {
    const { params } = res.locals.valid as Validated<unknown, unknown, { provider: Provider }>;
    const cfg = d.oauth[params.provider];
    if (!cfg) return fail(res, 'oauth_not_configured', params.provider);
    const { state, verifier, challenge } = newPkce();
    const signed = jwt.sign({ p: params.provider, s: state, v: verifier }, d.auth.jwtSecret, {
      algorithm: 'HS256',
      expiresIn: OAUTH_STATE_MS / 1000,
      audience: 'oauth-state',
    });
    res.cookie(OAUTH_COOKIE, signed, { ...oauthCookie, maxAge: OAUTH_STATE_MS });
    res.redirect(302, authorizeUrl(cfg, redirectUri(d.oauthRedirectBase, params.provider), state, challenge));
  });

  r.get('/auth/oauth/:provider/callback', validate({ params: providerParam }), (req, res, next) => {
    const { params } = res.locals.valid as Validated<unknown, unknown, { provider: Provider }>;
    const p = params.provider;
    const cfg = d.oauth[p];
    if (!cfg) return fail(res, 'oauth_not_configured', p);
    const raw = (req.cookies as Record<string, string> | undefined)?.[OAUTH_COOKIE];
    res.clearCookie(OAUTH_COOKIE, oauthCookie);
    const q = z.object({ code: z.string().min(1).max(2048).optional(), state: z.string().min(1).max(200).optional(), error: z.string().max(200).optional() }).safeParse(req.query);
    let claims: z.infer<typeof stateClaims> | null = null;
    try {
      claims = stateClaims.parse(jwt.verify(raw ?? '', d.auth.jwtSecret, { algorithms: ['HS256'], audience: 'oauth-state' }));
    } catch {
      claims = null;
    }
    if (!q.success || !claims || claims.p !== p || !q.data.state || !sameState(q.data.state, claims.s)) {
      d.log.warn('oauth state rejected', { provider: p });
      return fail(res, 'oauth_state', p);
    }
    if (q.data.error || !q.data.code) return fail(res, 'oauth_failed', p);
    const verifier = claims.v;
    const code = q.data.code;
    void (async () => {
      let identity;
      try {
        identity = await fetchIdentity(p, cfg, code, verifier, redirectUri(d.oauthRedirectBase, p), d.fetchImpl);
      } catch (err) {
        d.log.warn('oauth exchange failed', { provider: p, err: (err as Error).message });
        return fail(res, 'oauth_failed', p);
      }
      const s = await d.service.oauthLogin(p, identity);
      if (!s) return fail(res, 'oauth_no_account', p);
      setSession(res, s);
      res.redirect(302, client(s.user.role === 'driver' ? '/driver' : '/command'));
    })().catch(next);
  });

  // ---- Invites (Q8) ----
  const tokenParam = z.strictObject({ token: z.string().regex(/^[A-Za-z0-9_-]{43}$/) });

  r.get('/invites/:token', validate({ query: NO_FIELDS, params: tokenParam }), wrap(async (_req, res) => {
    const { params } = res.locals.valid as Validated<unknown, unknown, { token: string }>;
    return d.service.getInvite(params.token);
  }));

  r.post(
    '/invites/:token/accept',
    perIp(15 * 60_000, 10),
    validate({ query: NO_FIELDS, params: tokenParam, body: z.strictObject({ password }) }),
    wrap(async (_req, res) => {
      const { params, body } = res.locals.valid as Validated<{ password: string }, unknown, { token: string }>;
      const s = await d.service.acceptInvite(params.token, body.password, reqId(res));
      setSession(res, s);
      return { user: s.user };
    }),
  );

  // ---- Team and roles (EXT-SET-08) ----
  const D = requireRole(d.auth, 'dispatcher');
  r.get('/users', D, noInput(), wrap(async (_req, res) => d.service.listUsers(userOf(res))));
  r.post(
    '/users/invites',
    D,
    refuseDemo, // an invite link would outlive the demo
    validate({
      query: NO_FIELDS,
      body: z.strictObject({
        email,
        name: z.string().trim().min(1).max(80),
        role: z.enum(['dispatcher', 'driver']),
        vanId: z.string().regex(VAN_CODE).optional(),
      }),
    }),
    wrap(async (_req, res) => {
      const { body } = res.locals.valid as Validated<{ email: string; name: string; role: 'dispatcher' | 'driver'; vanId?: string }>;
      res.status(201);
      return d.service.invite(userOf(res), body, reqId(res));
    }),
  );

  return r;
}
