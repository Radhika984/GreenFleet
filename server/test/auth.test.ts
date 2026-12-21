import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import bcrypt from 'bcryptjs';
import jwt from 'jsonwebtoken';
import { io as ioClient, type Socket as ClientSocket } from 'socket.io-client';
import request from 'supertest';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { createApp } from '../src/app.js';
import { SESSION_COOKIE } from '../src/core/auth.js';
import { Bus } from '../src/core/bus.js';
import { systemClock } from '../src/core/clock.js';
import { createMemoryLogger } from '../src/core/log.js';
import { Audit } from '../src/models/audit.js';
import { Org } from '../src/models/org.js';
import { User } from '../src/models/user.js';
import { Invite, Login } from '../src/modules/auth/model.js';
import { providerConfigs } from '../src/modules/auth/oauth.js';
import { AuthService } from '../src/modules/auth/service.js';
import type { Ingest } from '../src/modules/telemetry/ingest.js';
import { Van } from '../src/modules/vans/model.js';
import { startRealtime } from '../src/realtime/io.js';
import { OAUTH_COOKIE } from '../src/routes/auth.js';
import { clearDb, startTestDb } from './mongo.js';

/** Module ⑥: sign-in, sessions, limits, roles, sign-out, OAuth (mocked provider) and invites. */

const SECRET = 'x'.repeat(48);
const ORIGIN = 'http://localhost:5173';
const env = { NODE_ENV: 'test', CLIENT_ORIGIN: ORIGIN, STORAGE_LIMIT_MB: 512 } as const;
const PW = 'correct horse battery';
const COST = 4; // test hashes only; the product uses cost 12

let db: Awaited<ReturnType<typeof startTestDb>>;
let ids: { disp: string; drv: string; orgId: string };

interface Opts {
  demo?: boolean;
  oauth?: boolean;
  fetchImpl?: typeof fetch;
}

function build(o: Opts = {}) {
  const log = createMemoryLogger();
  const service = new AuthService({
    jwtSecret: SECRET,
    clock: systemClock,
    log,
    demo: { enabled: o.demo ?? false, dispatcherEmail: 'demo.dispatch@test.local', driverEmail: 'demo.driver@test.local' },
    dispatchPhone: '+91 120 400 0000',
    clientOrigin: ORIGIN,
  });
  const oauth = o.oauth
    ? providerConfigs({
        GOOGLE_CLIENT_ID: 'gid',
        GOOGLE_CLIENT_SECRET: 'gsecret',
        MICROSOFT_CLIENT_ID: 'mid',
        MICROSOFT_CLIENT_SECRET: 'msecret',
        MICROSOFT_TENANT: 'common',
        OAUTH_REDIRECT_BASE: 'http://localhost:4000',
      })
    : {};
  const sessionValid = (s: { userId: string; role: string; jti: string | null }) => service.sessionValid(s);
  const app = createApp({
    env,
    log,
    version: '0.1.0',
    trustProxy: 1, // one proxy hop, as in production (true made express-rate-limit warn on stderr)
    apiLimitPerMin: 10_000,
    auth: { jwtSecret: SECRET, sessionValid },
    authRoutes: { service, oauth, oauthRedirectBase: 'http://localhost:4000', ...(o.fetchImpl ? { fetchImpl: o.fetchImpl } : {}) },
  });
  return { app, service, log, sessionValid };
}

const sessionCookie = (res: request.Response): string | null => {
  const raw = res.headers['set-cookie'] as unknown as string[] | undefined;
  return raw?.find((c) => c.startsWith(`${SESSION_COOKIE}=`)) ?? null;
};
const cookiePair = (setCookie: string) => setCookie.split(';')[0]!;

async function login(app: ReturnType<typeof build>['app'], email: string, password: string, ip = '10.0.0.1', remember = false) {
  return request(app).post('/api/auth/login').set('X-Forwarded-For', ip).send({ email, password, remember });
}

beforeAll(async () => {
  db = await startTestDb();
});
afterAll(async () => {
  await db.stop();
});

beforeEach(async () => {
  await clearDb();
  const org = await Org.create({
    name: 'GreenFleet demo',
    depot: { name: 'Sahibabad depot', lat: 28.66585, lon: 77.35115 },
    chargingPolicy: { targetPct: 90, preferSolar: true, maxBays: 8, maxKw: 60 },
  });
  const hash = await bcrypt.hash(PW, COST);
  const disp = await User.create({ orgId: org._id, email: 'demo.dispatch@test.local', name: 'Priya Nair', role: 'dispatcher', passwordHash: hash });
  const van = await Van.create({ orgId: org._id, code: 'EV-07', plate: 'UP16 EV 0007', model: 'Tata Ace EV', capacityKwh: 21.3, inServiceSince: new Date('2025-01-01'), odoKmAtSeed: 0 });
  await Van.create({ orgId: org._id, code: 'EV-08', plate: 'UP16 EV 0008', model: 'Tata Ace EV', capacityKwh: 21.3, inServiceSince: new Date('2025-01-01'), odoKmAtSeed: 0 });
  const drv = await User.create({ orgId: org._id, email: 'demo.driver@test.local', name: 'Arjun Verma', role: 'driver', vanId: van._id, passwordHash: hash });
  await Van.updateOne({ _id: van._id }, { $set: { driverId: drv._id } });
  ids = { disp: disp._id.toString(), drv: drv._id.toString(), orgId: org._id.toString() };
});

describe('email + password (EXT-AUTH-01, 09)', () => {
  it('signs in, sets an httpOnly SameSite=Lax cookie, records the jti, and /me works', async () => {
    const { app } = build();
    const res = await login(app, 'Demo.Dispatch@test.local ', PW);
    expect(res.status).toBe(200);
    expect(res.body.user).toEqual({ id: ids.disp, name: 'Priya Nair', initials: 'PN', role: 'dispatcher', vanId: null });
    const c = sessionCookie(res)!;
    expect(c).toMatch(/HttpOnly/i);
    expect(c).toMatch(/SameSite=Lax/i);
    expect(c).not.toMatch(/Max-Age|Expires/i); // not remembered: a browser-session cookie
    expect(c).not.toMatch(/Secure/i); // Secure only in production
    const claims = jwt.verify(cookiePair(c).split('=')[1]!, SECRET) as { jti: string; role: string; exp: number; iat: number };
    expect(claims.role).toBe('dispatcher');
    expect(claims.exp - claims.iat).toBe(12 * 3600);
    expect(await Login.countDocuments({ jti: claims.jti, method: 'password', remember: false })).toBe(1);

    const me = await request(app).get('/api/me').set('Cookie', cookiePair(c)).expect(200);
    expect(me.body).toEqual({
      user: { id: ids.disp, name: 'Priya Nair', initials: 'PN', role: 'dispatcher', vanId: null },
      org: { name: 'GreenFleet demo', depotName: 'Sahibabad depot', timeZone: 'Asia/Kolkata', autopilot: false, demoMode: false, dispatchPhone: '+91 120 400 0000' },
    });
  });

  it('"Keep me signed in" gives a 7-day persistent cookie', async () => {
    const { app } = build();
    const res = await login(app, 'demo.dispatch@test.local', PW, '10.0.0.1', true);
    expect(sessionCookie(res)).toMatch(/Max-Age=604800/);
  });

  it('a driver session carries the van code', async () => {
    const { app } = build();
    const res = await login(app, 'demo.driver@test.local', PW);
    expect(res.body.user).toMatchObject({ role: 'driver', vanId: 'EV-07', initials: 'AV' });
  });

  it('wrong password, unknown email, invited user: the same 401 with the owner\'s wording', async () => {
    const { app } = build();
    await User.create({ orgId: ids.orgId, email: 'new@test.local', name: 'New Person', role: 'dispatcher', status: 'invited', passwordHash: await bcrypt.hash(PW, COST) });
    for (const [email, pw] of [['demo.dispatch@test.local', 'nope-nope'], ['nobody@test.local', PW], ['new@test.local', PW]] as const) {
      const res = await login(app, email, pw);
      expect(res.status).toBe(401);
      expect(res.body.error).toEqual({ code: 'BAD_CREDENTIALS', message: "That email and password don't match. Try again, or use a demo account." });
      expect(sessionCookie(res)).toBeNull();
    }
  });

  it('/api without a cookie, or with a forged or revoked token, is 401', async () => {
    const { app } = build();
    await request(app).get('/api/me').expect(401);
    const forged = jwt.sign({ sub: ids.disp, role: 'dispatcher', jti: 'made-up' }, SECRET, { algorithm: 'HS256' });
    await request(app).get('/api/me').set('Cookie', `${SESSION_COOKIE}=${forged}`).expect(401);
    const wrongKey = jwt.sign({ sub: ids.disp, role: 'dispatcher', jti: 'x' }, 'y'.repeat(48), { algorithm: 'HS256' });
    await request(app).get('/api/me').set('Cookie', `${SESSION_COOKIE}=${wrongKey}`).expect(401);
  });

  it('the stored password hash is bcrypt', async () => {
    const u = await User.findById(ids.disp).lean();
    expect(u!.passwordHash).toMatch(/^\$2[aby]\$\d{2}\$/);
  });
});

describe('sign-in rate limits (EXT-AUTH-02)', () => {
  it('5 failures per email+IP per 5 min, then 429 "Too many attempts…" even with the right password', async () => {
    const { app } = build();
    for (let i = 0; i < 5; i++) expect((await login(app, 'demo.dispatch@test.local', 'wrong-pw', '10.1.1.1')).status).toBe(401);
    const res = await login(app, 'demo.dispatch@test.local', PW, '10.1.1.1');
    expect(res.status).toBe(429);
    expect(res.body.error).toMatchObject({ code: 'RATE_LIMITED', message: 'Too many attempts. Try again in 5 minutes.', retryAfterS: 300 });
    // Another IP is not blocked by this limit.
    expect((await login(app, 'demo.dispatch@test.local', PW, '10.1.1.2')).status).toBe(200);
  }, 60_000);

  it('successful sign-ins do not count', async () => {
    const { app } = build();
    for (let i = 0; i < 7; i++) expect((await login(app, 'demo.dispatch@test.local', PW, '10.2.2.2')).status).toBe(200);
  }, 60_000);

  it('20 failures per email from any IPs per 15 min', async () => {
    const { app } = build();
    for (let i = 0; i < 20; i++) expect((await login(app, 'demo.driver@test.local', 'wrong-pw', `10.3.${i}.1`)).status).toBe(401);
    const res = await login(app, 'demo.driver@test.local', PW, '10.3.99.1');
    expect(res.status).toBe(429);
    expect(res.body.error.retryAfterS).toBe(900);
    expect((await login(app, 'demo.dispatch@test.local', PW, '10.3.99.1')).status).toBe(200);
  }, 180_000); // 21 bcrypt-12 compares; under full-suite load they exceeded 60 s

  it('30 failures per IP with any emails per 15 min', async () => {
    const { app } = build();
    for (let i = 0; i < 30; i++) expect((await login(app, `user${i}@test.local`, 'wrong-pw', '10.4.4.4')).status).toBe(401);
    expect((await login(app, 'demo.dispatch@test.local', PW, '10.4.4.4')).status).toBe(429);
    expect((await login(app, 'demo.dispatch@test.local', PW, '10.4.4.5')).status).toBe(200);
  }, 180_000); // 31 bcrypt-12 compares; timed out at 60 s under full-suite load (13 Dec 2026)

  it('demo sign-in: 20 per IP per 15 min', async () => {
    const { app } = build({ demo: true });
    for (let i = 0; i < 20; i++) {
      expect((await request(app).post('/api/auth/demo').set('X-Forwarded-For', '10.5.5.5').send({ role: 'driver' })).status).toBe(200);
    }
    expect((await request(app).post('/api/auth/demo').set('X-Forwarded-For', '10.5.5.5').send({ role: 'driver' })).status).toBe(429);
  });

  it('invite password set: 10 per IP per 15 min', async () => {
    const { app } = build();
    const token = 'A'.repeat(43);
    for (let i = 0; i < 10; i++) {
      expect((await request(app).post(`/api/invites/${token}/accept`).set('X-Forwarded-For', '10.6.6.6').send({ password: 'long enough' })).status).toBe(404);
    }
    expect((await request(app).post(`/api/invites/${token}/accept`).set('X-Forwarded-For', '10.6.6.6').send({ password: 'long enough' })).status).toBe(429);
  });
});

describe('demo accounts (EXT-AUTH-04)', () => {
  it('with DEMO_MODE the demo buttons sign in to the .env accounts', async () => {
    const { app } = build({ demo: true });
    const d = await request(app).post('/api/auth/demo').send({ role: 'dispatcher' }).expect(200);
    expect(d.body.user).toMatchObject({ id: ids.disp, role: 'dispatcher' });
    expect(sessionCookie(d)).toBeTruthy();
    const r = await request(app).post('/api/auth/demo').send({ role: 'driver' }).expect(200);
    expect(r.body.user).toMatchObject({ id: ids.drv, vanId: 'EV-07' });
    expect((await request(app).get('/api/auth/providers').expect(200)).body).toEqual({ google: false, microsoft: false, demo: true });
    expect(await Login.countDocuments({ method: 'demo' })).toBe(2);
  });

  it('a demo session (the button, or a password sign-in to a demo account) may not invite; without DEMO_MODE the account is a normal dispatcher', async () => {
    const { app } = build({ demo: true });
    const viaButton = cookiePair(sessionCookie(await request(app).post('/api/auth/demo').send({ role: 'dispatcher' }).expect(200))!);
    const viaPassword = cookiePair(sessionCookie(await login(app, 'demo.dispatch@test.local', PW))!);
    for (const c of [viaButton, viaPassword]) {
      const r = await request(app).post('/api/users/invites').set('Cookie', c).send({ email: 'x1@test.local', name: 'X', role: 'dispatcher' }).expect(403);
      expect(r.body.error).toEqual({ code: 'DEMO_LOCKED', message: "The demo account can't change this. Sign in with your own account to do it." });
      await request(app).get('/api/users').set('Cookie', c).expect(200); // reading is fine
    }
    expect(await Invite.countDocuments()).toBe(0);
    const { app: plain } = build({ demo: false });
    const c = cookiePair(sessionCookie(await login(plain, 'demo.dispatch@test.local', PW, '10.0.0.2'))!);
    await request(plain).post('/api/users/invites').set('Cookie', c).send({ email: 'x2@test.local', name: 'X2', role: 'dispatcher' }).expect(201);
  });

  it('without DEMO_MODE the endpoint is 404 and providers say demo: false', async () => {
    const { app } = build({ demo: false });
    await request(app).post('/api/auth/demo').send({ role: 'dispatcher' }).expect(404);
    expect((await request(app).get('/api/auth/providers').expect(200)).body.demo).toBe(false);
  });
});

describe('roles (EXT-AUTH-03, EXT-DRV-10)', () => {
  it('a driver gets 403 on dispatcher APIs; a dispatcher\'s Driver view is read-only', async () => {
    const { app } = build();
    const drv = cookiePair(sessionCookie(await login(app, 'demo.driver@test.local', PW))!);
    await request(app).get('/api/users').set('Cookie', drv).expect(403);
    await request(app).get('/api/incidents').set('Cookie', drv).expect(403);
    await request(app).get('/api/me').set('Cookie', drv).expect(200);
    const disp = cookiePair(sessionCookie(await login(app, 'demo.dispatch@test.local', PW))!);
    const r = await request(app).post('/api/driver/reports').set('Cookie', disp).send({ type: 'Other', note: 'test' }).expect(403);
    expect(r.body.error.code).toBe('READ_ONLY');
  });

  it('a role change invalidates the existing session', async () => {
    const { app } = build();
    const c = cookiePair(sessionCookie(await login(app, 'demo.dispatch@test.local', PW))!);
    await request(app).get('/api/me').set('Cookie', c).expect(200);
    await User.updateOne({ _id: ids.disp }, { $set: { role: 'driver' } });
    await request(app).get('/api/me').set('Cookie', c).expect(401);
  });
});

describe('a broken URL (Phase 10)', () => {
  it('is the caller\'s mistake (400), not a logged server error (500)', async () => {
    const { app, log } = build();
    const res = await request(app).get('/api/invites/%E0%A4%A');
    expect(res.status).toBe(400);
    expect(res.body.error).toEqual({ code: 'VALIDATION', message: 'The request could not be read.' });
    expect(JSON.stringify(log.lines)).not.toContain('unhandled error');
  });
});

describe('live connection and session expiry (Phase 10)', () => {
  it('a socket is closed when its session expires, not left open', async () => {
    const http = createServer();
    const ingest = { positions: () => [], vanUpdate: () => null, counts: () => ({}) } as unknown as Ingest;
    const rt = startRealtime({ http, bus: new Bus(), ingest, log: createMemoryLogger(), clock: { now: () => new Date('2030-03-13T09:00:00Z') }, jwtSecret: SECRET, deviceToken: 'd'.repeat(32), clientOrigin: ORIGIN });
    await new Promise<void>((r) => http.listen(0, '127.0.0.1', () => r()));
    const token = (s: number) => jwt.sign({ sub: ids.disp, role: 'dispatcher', jti: `j${s}` }, SECRET, { expiresIn: s });
    const connect = (s: number) =>
      new Promise<ClientSocket>((resolve, reject) => {
        const c = ioClient(`http://127.0.0.1:${(http.address() as AddressInfo).port}`, { transports: ['websocket'], reconnection: false, extraHeaders: { cookie: `${SESSION_COOKIE}=${token(s)}` } });
        c.once('connect', () => resolve(c));
        c.once('connect_error', reject);
      });
    const long = await connect(7 * 86_400);
    const short = await connect(3);
    const reason = await new Promise<string>((r) => short.once('disconnect', (x) => r(x)));
    expect(reason).toBe('io server disconnect');
    expect(long.connected).toBe(true);
    long.close();
    await rt.stop();
  });
});

describe('sign out (EXT-AUTH-11)', () => {
  let http: Server;
  afterAll(() => new Promise<void>((r) => (http ? http.close(() => r()) : r())));

  it('clears the cookie, revokes the session (REST 401) and disconnects its sockets', async () => {
    const { app, service, sessionValid } = build();
    http = createServer(app);
    const ingest = { positions: () => [], vanUpdate: () => null, counts: () => ({}) } as unknown as Ingest;
    const rt = startRealtime({ http, bus: new Bus(), ingest, log: createMemoryLogger(), clock: systemClock, jwtSecret: SECRET, deviceToken: 'd'.repeat(32), clientOrigin: ORIGIN, sessionValid });
    service.setEndSockets((jti) => rt.endSession(jti));
    await new Promise<void>((r) => http.listen(0, '127.0.0.1', () => r()));
    const port = (http.address() as AddressInfo).port;

    const c = cookiePair(sessionCookie(await login(app, 'demo.dispatch@test.local', PW))!);
    const other = cookiePair(sessionCookie(await login(app, 'demo.dispatch@test.local', PW))!);
    const connect = (cookie: string) =>
      new Promise<ClientSocket>((resolve, reject) => {
        const s = ioClient(`http://127.0.0.1:${port}`, { transports: ['websocket'], reconnection: false, extraHeaders: { cookie } });
        s.once('connect', () => resolve(s));
        s.once('connect_error', (e) => reject(e));
      });
    const s1 = await connect(c);
    const s2 = await connect(other);
    // The websocket upgrade checks the Origin too (cors covers only polling): another site's page
    // cannot open a socket with the user's cookie; the web app's own origin can.
    const fromOrigin = (origin: string) =>
      new Promise<ClientSocket>((resolve, reject) => {
        const s = ioClient(`http://127.0.0.1:${port}`, { transports: ['websocket'], reconnection: false, extraHeaders: { cookie: other, origin } });
        s.once('connect', () => resolve(s));
        s.once('connect_error', (e) => {
          s.close();
          reject(e);
        });
      });
    await expect(fromOrigin('https://evil.example')).rejects.toThrow();
    (await fromOrigin(ORIGIN)).close();
    const gone = new Promise<string>((r) => s1.once('disconnect', (reason) => r(reason)));

    const out = await request(app).post('/api/auth/logout').set('Cookie', c).expect(204);
    expect(sessionCookie(out)).toMatch(/gf_session=;/);
    expect(await gone).toBe('io server disconnect');
    expect(s2.connected).toBe(true); // the other session (another browser) stays signed in
    await request(app).get('/api/me').set('Cookie', c).expect(401);
    await request(app).get('/api/me').set('Cookie', other).expect(200);
    await expect(connect(c)).rejects.toThrow(/unauthorized/);
    s2.close();
    await rt.stop();
  });

  it('works without a cookie', async () => {
    const { app } = build();
    await request(app).post('/api/auth/logout').expect(204);
  });
});

const WORK_TENANT = '72f988bf-86f1-41af-91ab-2d7cd011db47';
/** An unsigned ID token shaped like Microsoft's v2 token (the server reads it as received over TLS). */
function msIdToken(c: Record<string, unknown>): string {
  const tid = c.tid as string;
  const claims = { aud: 'mid', iss: `https://login.microsoftonline.com/${tid}/v2.0`, exp: Math.floor(Date.now() / 1000) + 3600, ...c };
  const enc = (o: unknown) => Buffer.from(JSON.stringify(o)).toString('base64url');
  return `${enc({ alg: 'RS256', typ: 'JWT' })}.${enc(claims)}.sig`;
}

describe('OAuth (EXT-AUTH-05, 06; mocked provider)', () => {
  type Call = { url: string; body?: string; auth?: string };
  const provider = (info: Record<string, unknown>, calls: Call[], tokenOk = true): typeof fetch =>
    (async (input: string | URL | Request, init?: RequestInit) => {
      const url = String(input);
      const headers = (init?.headers ?? {}) as Record<string, string>;
      calls.push({ url, ...(typeof init?.body === 'string' ? { body: init.body } : {}), ...(headers.authorization ? { auth: headers.authorization } : {}) });
      if (url.includes('token')) {
        // Microsoft: the identity comes from the ID token (claims from `info` when it has a tid).
        const id = typeof info.tid === 'string' ? { id_token: msIdToken(info) } : {};
        return new Response(JSON.stringify(tokenOk ? { access_token: 'at-123', token_type: 'Bearer', ...id } : { error: 'invalid_grant' }), { status: tokenOk ? 200 : 400 });
      }
      return new Response(JSON.stringify(info), { status: 200 });
    }) as typeof fetch;

  async function start(app: ReturnType<typeof build>['app'], p: 'google' | 'microsoft') {
    const res = await request(app).get(`/api/auth/oauth/${p}/start`).expect(302);
    const loc = new URL(res.headers.location as string);
    const stateCookie = (res.headers['set-cookie'] as unknown as string[]).find((c) => c.startsWith(`${OAUTH_COOKIE}=`))!;
    return { loc, stateCookie, cookie: cookiePair(stateCookie) };
  }

  it('not configured: the buttons go back to /login with oauth_not_configured', async () => {
    const { app } = build();
    for (const p of ['google', 'microsoft']) {
      const res = await request(app).get(`/api/auth/oauth/${p}/start`).expect(302);
      expect(res.headers.location).toBe(`${ORIGIN}/login?error=oauth_not_configured&provider=${p}`);
    }
    expect((await request(app).get('/api/auth/providers')).body).toMatchObject({ google: false, microsoft: false });
  });

  it('start sends state + PKCE (S256) and keeps them in a 10-min httpOnly cookie', async () => {
    const { app } = build({ oauth: true });
    const { loc, stateCookie } = await start(app, 'google');
    expect(loc.origin + loc.pathname).toBe('https://accounts.google.com/o/oauth2/v2/auth');
    expect(loc.searchParams.get('client_id')).toBe('gid');
    expect(loc.searchParams.get('redirect_uri')).toBe('http://localhost:4000/api/auth/oauth/google/callback');
    expect(loc.searchParams.get('code_challenge_method')).toBe('S256');
    expect(loc.searchParams.get('code_challenge')).toMatch(/^[A-Za-z0-9_-]{43}$/);
    expect(loc.searchParams.get('state')).toMatch(/^[A-Za-z0-9_-]{43}$/);
    expect(stateCookie).toMatch(/HttpOnly/i);
    expect(stateCookie).toMatch(/Max-Age=600/);
    expect(stateCookie).toMatch(/Path=\/api\/auth\/oauth/);
    const ms = await start(app, 'microsoft');
    expect(ms.loc.toString()).toContain('https://login.microsoftonline.com/common/oauth2/v2.0/authorize');
  });

  it('a matching verified email signs in, links the account, and sends the verifier to the token endpoint', async () => {
    const calls: Call[] = [];
    const { app } = build({ oauth: true, fetchImpl: provider({ sub: 'g-123', email: 'Demo.Dispatch@test.local', email_verified: true }, calls) });
    const { loc, cookie } = await start(app, 'google');
    const res = await request(app).get(`/api/auth/oauth/google/callback?code=abc&state=${loc.searchParams.get('state')}`).set('Cookie', cookie).expect(302);
    expect(res.headers.location).toBe(`${ORIGIN}/command`);
    expect(sessionCookie(res)).toBeTruthy();
    expect((await User.findById(ids.disp).lean())!.oauth!.google).toBe('g-123');
    const tokenCall = new URLSearchParams(calls[0]!.body);
    expect(tokenCall.get('code')).toBe('abc');
    expect(tokenCall.get('grant_type')).toBe('authorization_code');
    expect(tokenCall.get('code_verifier')).toMatch(/^[A-Za-z0-9_-]{43}$/);
    expect(calls[1]).toMatchObject({ url: 'https://openidconnect.googleapis.com/v1/userinfo', auth: 'Bearer at-123' });
    expect(await Login.countDocuments({ method: 'google' })).toBe(1);
  });

  it('a driver lands on /driver', async () => {
    const { app } = build({ oauth: true, fetchImpl: provider({ sub: 'm-9', email: 'demo.driver@test.local', tid: WORK_TENANT, xms_edov: true }, []) });
    const { loc, cookie } = await start(app, 'microsoft');
    const res = await request(app).get(`/api/auth/oauth/microsoft/callback?code=abc&state=${loc.searchParams.get('state')}`).set('Cookie', cookie).expect(302);
    expect(res.headers.location).toBe(`${ORIGIN}/driver`);
  });

  it('a state mismatch, a missing state cookie or a cookie for another provider is rejected', async () => {
    const calls: Call[] = [];
    const { app } = build({ oauth: true, fetchImpl: provider({ sub: 'g-1', email: 'demo.dispatch@test.local', email_verified: true }, calls) });
    const { cookie } = await start(app, 'google');
    let res = await request(app).get('/api/auth/oauth/google/callback?code=abc&state=wrong').set('Cookie', cookie).expect(302);
    expect(res.headers.location).toBe(`${ORIGIN}/login?error=oauth_state&provider=google`);
    const g = await start(app, 'google');
    res = await request(app).get(`/api/auth/oauth/google/callback?code=abc&state=${g.loc.searchParams.get('state')}`).expect(302);
    expect(res.headers.location).toContain('error=oauth_state');
    res = await request(app).get(`/api/auth/oauth/microsoft/callback?code=abc&state=${g.loc.searchParams.get('state')}`).set('Cookie', g.cookie).expect(302);
    expect(res.headers.location).toContain('error=oauth_state');
    expect(calls).toHaveLength(0);
    expect(sessionCookie(res)).toBeNull();
  });

  it('an unknown email, or an unverified Google email, gets oauth_no_account and no session', async () => {
    for (const info of [{ sub: 'g-2', email: 'stranger@test.local', email_verified: true }, { sub: 'g-3', email: 'demo.dispatch@test.local', email_verified: false }]) {
      const { app } = build({ oauth: true, fetchImpl: provider(info, []) });
      const { loc, cookie } = await start(app, 'google');
      const res = await request(app).get(`/api/auth/oauth/google/callback?code=abc&state=${loc.searchParams.get('state')}`).set('Cookie', cookie).expect(302);
      expect(res.headers.location).toBe(`${ORIGIN}/login?error=oauth_no_account&provider=google`);
      expect(sessionCookie(res)).toBeNull();
    }
    expect((await User.findById(ids.disp).lean())!.oauth!.google).toBeNull();
  });

  it('an invited user (no password set yet) is neither signed in nor linked', async () => {
    const inv = await User.create({ orgId: ids.orgId, email: 'invited.oauth@test.local', name: 'Invited Person', role: 'dispatcher', status: 'invited' });
    const { app } = build({ oauth: true, fetchImpl: provider({ sub: 'g-inv', email: 'invited.oauth@test.local', email_verified: true }, []) });
    const { loc, cookie } = await start(app, 'google');
    const res = await request(app).get(`/api/auth/oauth/google/callback?code=abc&state=${loc.searchParams.get('state')}`).set('Cookie', cookie).expect(302);
    expect(res.headers.location).toBe(`${ORIGIN}/login?error=oauth_no_account&provider=google`);
    expect(sessionCookie(res)).toBeNull();
    expect((await User.findById(inv._id).lean())!.oauth?.google ?? null).toBeNull();
    await User.deleteOne({ _id: inv._id });
  });

  it('an account linked to one identity is not taken over by another with the same email', async () => {
    await User.updateOne({ _id: ids.disp }, { $set: { 'oauth.microsoft': 'm-original' } });
    const { app } = build({ oauth: true, fetchImpl: provider({ sub: 'm-attacker', email: 'demo.dispatch@test.local', tid: WORK_TENANT, xms_edov: true }, []) });
    const { loc, cookie } = await start(app, 'microsoft');
    const res = await request(app).get(`/api/auth/oauth/microsoft/callback?code=abc&state=${loc.searchParams.get('state')}`).set('Cookie', cookie).expect(302);
    expect(res.headers.location).toContain('error=oauth_no_account');
  });

  describe('Microsoft nOAuth guard', () => {
    async function msCallback(claims: Record<string, unknown>, calls: Call[] = []) {
      const { app, log } = build({ oauth: true, fetchImpl: provider(claims, calls) });
      const { loc, cookie } = await start(app, 'microsoft');
      const res = await request(app).get(`/api/auth/oauth/microsoft/callback?code=abc&state=${loc.searchParams.get('state')}`).set('Cookie', cookie).expect(302);
      return { res, log };
    }

    it('first sign-in links when xms_edov is true (boolean or 1), and reads only the ID token', async () => {
      const calls: Call[] = [];
      const { res } = await msCallback({ sub: 'm-1', email: 'demo.dispatch@test.local', tid: WORK_TENANT, xms_edov: true }, calls);
      expect(res.headers.location).toBe(`${ORIGIN}/command`);
      expect((await User.findById(ids.disp).lean())!.oauth!.microsoft).toBe('m-1');
      expect(calls.map((c) => c.url)).toEqual(['https://login.microsoftonline.com/common/oauth2/v2.0/token']);
      const r2 = await msCallback({ sub: 'm-2', email: 'demo.driver@test.local', tid: WORK_TENANT, xms_edov: 1 });
      expect(r2.res.headers.location).toBe(`${ORIGIN}/driver`);
    });

    it('first sign-in links for the personal-accounts tenant without xms_edov', async () => {
      const { res } = await msCallback({ sub: 'm-3', email: 'demo.dispatch@test.local', tid: '9188040d-6c67-4c5b-b112-36a304b66dad' });
      expect(res.headers.location).toBe(`${ORIGIN}/command`);
    });

    it('a work tenant without xms_edov (missing or false) gets the "no account" box and links nothing', async () => {
      for (const extra of [{}, { xms_edov: false }, { xms_edov: '0' }]) {
        const { res, log } = await msCallback({ sub: 'm-evil', email: 'demo.dispatch@test.local', tid: WORK_TENANT, ...extra });
        expect(res.headers.location).toBe(`${ORIGIN}/login?error=oauth_no_account&provider=microsoft`);
        expect(sessionCookie(res)).toBeNull();
        expect(log.lines.some((l) => l.msg === 'oauth link refused')).toBe(true);
      }
      expect((await User.findById(ids.disp).lean())!.oauth!.microsoft).toBeNull();
    });

    it('an identity linked earlier signs in later even without xms_edov', async () => {
      await User.updateOne({ _id: ids.disp }, { $set: { 'oauth.microsoft': 'm-linked' } });
      const { res } = await msCallback({ sub: 'm-linked', email: 'other@elsewhere.example', tid: WORK_TENANT });
      expect(res.headers.location).toBe(`${ORIGIN}/command`);
    });

    it('an ID token for another app, issuer or expired is refused (oauth_failed)', async () => {
      for (const bad of [{ aud: 'someone-else' }, { iss: 'https://evil.example/v2.0' }, { exp: Math.floor(Date.now() / 1000) - 10 }]) {
        const { res } = await msCallback({ sub: 'm-1', email: 'demo.dispatch@test.local', tid: WORK_TENANT, xms_edov: true, ...bad });
        expect(res.headers.location).toBe(`${ORIGIN}/login?error=oauth_failed&provider=microsoft`);
      }
    });
  });

  it('a provider error or a failed token exchange gives oauth_failed', async () => {
    const { app } = build({ oauth: true, fetchImpl: provider({}, [], false) });
    let s = await start(app, 'google');
    let res = await request(app).get(`/api/auth/oauth/google/callback?code=abc&state=${s.loc.searchParams.get('state')}`).set('Cookie', s.cookie).expect(302);
    expect(res.headers.location).toBe(`${ORIGIN}/login?error=oauth_failed&provider=google`);
    s = await start(app, 'google');
    res = await request(app).get(`/api/auth/oauth/google/callback?error=access_denied&state=${s.loc.searchParams.get('state')}`).set('Cookie', s.cookie).expect(302);
    expect(res.headers.location).toContain('error=oauth_failed');
  });
});

describe('team and invites (EXT-SET-08, Q8)', () => {
  it('a dispatcher invites a driver; the one-time link sets a password, activates and signs in', async () => {
    const { app } = build();
    const disp = cookiePair(sessionCookie(await login(app, 'demo.dispatch@test.local', PW))!);
    const inv = await request(app).post('/api/users/invites').set('Cookie', disp).send({ email: 'Neha@Test.local', name: 'Neha Gupta', role: 'driver', vanId: 'EV-08' }).expect(201);
    expect(inv.body.inviteUrl).toMatch(new RegExp(`^${ORIGIN}/invite/[A-Za-z0-9_-]{43}$`));
    const token = (inv.body.inviteUrl as string).split('/').pop()!;
    const stored = await Invite.findOne().lean();
    expect(stored!.tokenHash).toMatch(/^[0-9a-f]{64}$/);
    expect(stored!.tokenHash).not.toContain(token);
    const audit = await Audit.findOne({ action: 'user.invite' }).lean();
    expect(audit).toMatchObject({ actor: { type: 'user', id: ids.disp }, after: { email: 'neha@test.local', role: 'driver', van: 'EV-08' } });

    const users = await request(app).get('/api/users').set('Cookie', disp).expect(200);
    expect(users.body).toContainEqual(expect.objectContaining({ name: 'Neha Gupta', email: 'neha@test.local', role: 'driver', van: 'EV-08', status: 'invited' }));
    expect((await login(app, 'neha@test.local', 'anything-at-all', '10.9.9.9')).status).toBe(401);

    expect((await request(app).get(`/api/invites/${token}`).expect(200)).body).toEqual({ email: 'neha@test.local', name: 'Neha Gupta' });
    await request(app).post(`/api/invites/${token}/accept`).send({ password: 'short' }).expect(400);
    const acc = await request(app).post(`/api/invites/${token}/accept`).send({ password: 'a long new password' }).expect(200);
    expect(acc.body.user).toMatchObject({ name: 'Neha Gupta', role: 'driver', vanId: 'EV-08' });
    expect(sessionCookie(acc)).toBeTruthy();
    expect((await User.findOne({ email: 'neha@test.local' }).lean())!.status).toBe('active');
    const accepted = (await Audit.findOne({ action: 'user.invite_accepted' }).sort({ at: -1 }).lean())!;
    expect(String(accepted.target?.id)).toBe(String((await User.findOne({ email: 'neha@test.local' }).lean())!._id));
    // The link works once.
    await request(app).get(`/api/invites/${token}`).expect(404);
    await request(app).post(`/api/invites/${token}/accept`).send({ password: 'another password' }).expect(404);
    expect((await login(app, 'neha@test.local', 'a long new password', '10.9.9.8')).status).toBe(200);
  });

  it('rejects an existing email (409), a driver without a van, a van for a dispatcher, and an expired link', async () => {
    const { app } = build();
    const disp = cookiePair(sessionCookie(await login(app, 'demo.dispatch@test.local', PW))!);
    await request(app).post('/api/users/invites').set('Cookie', disp).send({ email: 'demo.driver@test.local', name: 'X', role: 'driver', vanId: 'EV-08' }).expect(409);
    await request(app).post('/api/users/invites').set('Cookie', disp).send({ email: 'a@test.local', name: 'A', role: 'driver' }).expect(400);
    await request(app).post('/api/users/invites').set('Cookie', disp).send({ email: 'b@test.local', name: 'B', role: 'dispatcher', vanId: 'EV-08' }).expect(400);
    await request(app).post('/api/users/invites').set('Cookie', disp).send({ email: 'c@test.local', name: 'C', role: 'driver', vanId: 'EV-99' }).expect(400);
    const inv = await request(app).post('/api/users/invites').set('Cookie', disp).send({ email: 'd@test.local', name: 'D', role: 'dispatcher' }).expect(201);
    await Invite.updateMany({}, { $set: { expiresAt: new Date(Date.now() - 1000) } });
    await request(app).get(`/api/invites/${(inv.body.inviteUrl as string).split('/').pop()}`).expect(404);
  });
});

describe('driver replacement', () => {
  it('the invite says who drives the van now; accepting replaces them, ends their sessions and is audited', async () => {
    const { app } = build();
    const disp = cookiePair(sessionCookie(await login(app, 'demo.dispatch@test.local', PW))!);
    const oldDriver = cookiePair(sessionCookie(await login(app, 'demo.driver@test.local', PW))!);
    await request(app).get('/api/me').set('Cookie', oldDriver).expect(200);

    const free = await request(app).post('/api/users/invites').set('Cookie', disp).send({ email: 'free@test.local', name: 'Free Van', role: 'driver', vanId: 'EV-08' }).expect(201);
    expect(free.body.replacesDriver).toBeNull();
    const inv = await request(app).post('/api/users/invites').set('Cookie', disp).send({ email: 'ravi@test.local', name: 'Ravi Kumar', role: 'driver', vanId: 'EV-07' }).expect(201);
    expect(inv.body.replacesDriver).toBe('Arjun Verma');
    // Nothing changes until the invite is accepted.
    await request(app).get('/api/me').set('Cookie', oldDriver).expect(200);

    const token = (inv.body.inviteUrl as string).split('/').pop()!;
    const acc = await request(app).post(`/api/invites/${token}/accept`).send({ password: 'ravi password 1' }).expect(200);
    expect(acc.body.user).toMatchObject({ name: 'Ravi Kumar', vanId: 'EV-07' });

    await request(app).get('/api/me').set('Cookie', oldDriver).expect(401);
    const old = await User.findById(ids.drv).lean();
    expect(old!.vanId).toBeNull();
    expect(await Login.countDocuments({ userId: ids.drv })).toBe(0);
    const van = await Van.findOne({ code: 'EV-07' }).lean();
    expect(van!.driverId!.toString()).toBe(acc.body.user.id);
    const audit = await Audit.findOne({ action: 'van.driver_replaced' }).lean();
    expect(audit).toMatchObject({ actor: { type: 'user', id: ids.disp }, target: { type: 'van', id: 'EV-07' }, before: { driverId: ids.drv }, after: { driverId: acc.body.user.id } });
    // Signing in again gives the old driver no van.
    const again = await login(app, 'demo.driver@test.local', PW, '10.7.7.7');
    expect(again.body.user.vanId).toBeNull();
  });
});

describe('owner admin account (ADMIN_EMAIL)', () => {
  it('seeds an active dispatcher with no password, a one-time link that sets it, and Google works first', async () => {
    const { seedAdmin, nameFromEmail } = await import('../src/seed/admin.js');
    const { Types } = await import('mongoose');
    const log = createMemoryLogger();
    const orgId = new Types.ObjectId(ids.orgId);
    const r1 = await seedAdmin({ email: 'Owner.Person@Example.com', orgId, clientOrigin: ORIGIN, clock: systemClock, log });
    expect(r1.status).toBe('link');
    expect(await Audit.countDocuments({ action: 'user.admin_link', 'actor.type': 'system' })).toBe(1);
    const u = await User.findOne({ email: 'owner.person@example.com' }).lean();
    expect(u).toMatchObject({ role: 'dispatcher', status: 'active', passwordHash: null, name: 'Owner Person' });
    expect(nameFromEmail('a.b-c99@x.y')).toBe('A B C');
    // The link is never logged.
    const url = (r1 as { url: string }).url;
    expect(JSON.stringify(log.lines)).not.toContain(url.split('/').pop()!);
    // A second run replaces the unused link.
    const r2 = await seedAdmin({ email: 'owner.person@example.com', orgId, clientOrigin: ORIGIN, clock: systemClock, log });
    expect(await Invite.countDocuments({ userId: u!._id })).toBe(1);
    const { app } = build({ oauth: true });
    await request(app).get(`/api/invites/${url.split('/').pop()}`).expect(404);
    const token = (r2 as { url: string }).url.split('/').pop()!;
    // No password yet: password sign-in fails.
    expect((await login(app, 'owner.person@example.com', 'whatever-pass', '10.8.8.8')).status).toBe(401);
    const acc = await request(app).post(`/api/invites/${token}/accept`).send({ password: 'owner password 1' }).expect(200);
    expect(acc.body.user).toMatchObject({ role: 'dispatcher' });
    expect((await login(app, 'owner.person@example.com', 'owner password 1', '10.8.8.9')).status).toBe(200);
    // With a password, no further link is issued, and an active user with a password cannot use a link.
    expect((await seedAdmin({ email: 'owner.person@example.com', orgId, clientOrigin: ORIGIN, clock: systemClock, log })).status).toBe('has-password');
  });

  it('Google sign-in works for the seeded admin before any password is set', async () => {
    const { seedAdmin } = await import('../src/seed/admin.js');
    const { Types } = await import('mongoose');
    await seedAdmin({ email: 'boss@gmail.example', orgId: new Types.ObjectId(ids.orgId), clientOrigin: ORIGIN, clock: systemClock, log: createMemoryLogger() });
    const fetchImpl = (async (input: string | URL | Request) =>
      String(input).includes('token')
        ? new Response(JSON.stringify({ access_token: 'at' }))
        : new Response(JSON.stringify({ sub: 'g-boss', email: 'boss@gmail.example', email_verified: true }))) as typeof fetch;
    const { app } = build({ oauth: true, fetchImpl });
    const res = await request(app).get('/api/auth/oauth/google/start').expect(302);
    const state = new URL(res.headers.location as string).searchParams.get('state');
    const c = (res.headers['set-cookie'] as unknown as string[]).find((x) => x.startsWith(`${OAUTH_COOKIE}=`))!.split(';')[0]!;
    const cb = await request(app).get(`/api/auth/oauth/google/callback?code=x&state=${state}`).set('Cookie', c).expect(302);
    expect(cb.headers.location).toBe(`${ORIGIN}/command`);
  });

  it('a driver email is left unchanged', async () => {
    const { seedAdmin } = await import('../src/seed/admin.js');
    const { Types } = await import('mongoose');
    const r = await seedAdmin({ email: 'demo.driver@test.local', orgId: new Types.ObjectId(ids.orgId), clientOrigin: ORIGIN, clock: systemClock, log: createMemoryLogger() });
    expect(r.status).toBe('not-dispatcher');
  });
});
