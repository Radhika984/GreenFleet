import request from 'supertest';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { healthSchema } from '@greenfleet/shared';
import { createApp } from '../src/app.js';
import { createMemoryLogger } from '../src/core/log.js';
import { startTestDb } from './mongo.js';

const env = { NODE_ENV: 'test', CLIENT_ORIGIN: 'http://localhost:5173', STORAGE_LIMIT_MB: 512 } as const;
let db: Awaited<ReturnType<typeof startTestDb>>;

beforeAll(async () => {
  db = await startTestDb();
});
afterAll(async () => {
  await db.stop();
});

describe('GET /api/health', () => {
  it('reports a connected database with its real size against the limit', async () => {
    const log = createMemoryLogger();
    const res = await request(createApp({ env, log, version: '0.1.0' })).get('/api/health');
    expect(res.status).toBe(200);
    const body = healthSchema.parse(res.body);
    expect(body.ok).toBe(true);
    expect(body.db.connected).toBe(true);
    expect(body.db.limitMb).toBe(512);
    expect(body.db.sizeMb).toBeGreaterThanOrEqual(0);
    expect(body.db.pct).toBeCloseTo(((body.db.sizeMb ?? 0) / 512) * 100, 1);
    expect(res.headers['cache-control']).toBe('no-store');
    expect(log.lines.some((l) => l.msg === 'request' && l.status === 200)).toBe(true);
  });

  it('returns 503 when the database is down', async () => {
    const app = createApp({ env, log: createMemoryLogger(), version: '0.1.0', health: { isConnected: () => false } });
    const res = await request(app).get('/api/health');
    expect(res.status).toBe(503);
    expect(res.body.ok).toBe(false);
    expect(res.body.db).toMatchObject({ connected: false, sizeMb: null, pct: null });
  });
});

describe('HTTP foundation', () => {
  const app = () => createApp({ env, log: createMemoryLogger(), version: '0.1.0' });

  it('sets security headers (CSP self only, no x-powered-by) and a request id', async () => {
    const res = await request(app()).get('/api/health');
    expect(res.headers['content-security-policy']).toContain("default-src 'self'");
    expect(res.headers['content-security-policy']).toContain("frame-ancestors 'none'");
    expect(res.headers['x-content-type-options']).toBe('nosniff');
    expect(res.headers['x-powered-by']).toBeUndefined();
    expect(res.headers['x-request-id']).toMatch(/^[0-9a-f-]{36}$/);
  });

  it('unknown API routes return the error shape', async () => {
    const res = await request(app()).get('/api/nope');
    expect(res.status).toBe(404);
    expect(res.body).toEqual({ error: { code: 'NOT_FOUND', message: 'Not found.' } });
  });

  it('malformed JSON and oversized bodies return VALIDATION without internals', async () => {
    const bad = await request(app()).post('/api/health').set('Content-Type', 'application/json').send('{"a":');
    expect(bad.status).toBe(400);
    expect(bad.body.error).toEqual({ code: 'VALIDATION', message: 'Request body is not valid JSON.' });

    const big = await request(app())
      .post('/api/health')
      .set('Content-Type', 'application/json')
      .send(JSON.stringify({ a: 'x'.repeat(40 * 1024) }));
    expect(big.status).toBe(400);
    expect(big.body.error.message).toBe('Request body is too large.');
    expect(JSON.stringify(big.body)).not.toMatch(/stack|at .*\.js/);
  });

  it('a body in an unknown charset is the caller\'s mistake (400), not a server error', async () => {
    const log = createMemoryLogger();
    const a = createApp({ env, log, version: '0.1.0' });
    const charset = await request(a).post('/api/health').set('Content-Type', 'application/json; charset=nope').send('{}');
    expect(charset.status).toBe(400);
    expect(charset.body.error.code).toBe('VALIDATION');
    expect(log.lines.filter((l) => JSON.stringify(l).includes('unhandled error'))).toEqual([]);
  });

  it('CORS allows only the client origin, with credentials', async () => {
    const ok = await request(app()).get('/api/health').set('Origin', 'http://localhost:5173');
    expect(ok.headers['access-control-allow-origin']).toBe('http://localhost:5173');
    expect(ok.headers['access-control-allow-credentials']).toBe('true');
    const evil = await request(app()).get('/api/health').set('Origin', 'https://evil.example');
    expect(evil.headers['access-control-allow-origin']).toBeUndefined();
  });

  it('the general API rate limit returns RATE_LIMITED with Retry-After', async () => {
    const limited = createApp({ env, log: createMemoryLogger(), version: '0.1.0', apiLimitPerMin: 2 });
    await request(limited).get('/api/health');
    await request(limited).get('/api/health');
    const res = await request(limited).get('/api/health');
    expect(res.status).toBe(429);
    expect(res.body.error.code).toBe('RATE_LIMITED');
    expect(res.headers['retry-after']).toBe('60');
  });
});
