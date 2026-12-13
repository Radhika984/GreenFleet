import { describe, expect, it } from 'vitest';
import { createMemoryLogger, redact } from './log.js';

describe('logger', () => {
  it('writes JSON lines with level, time and fields', () => {
    const log = createMemoryLogger();
    log.info('hello', { route: '/api/health', status: 200 });
    expect(log.lines[0]).toMatchObject({ level: 'info', msg: 'hello', route: '/api/health', status: 200 });
    expect(typeof log.lines[0]?.t).toBe('string');
  });

  it('redacts secret-looking fields at any depth', () => {
    const out = redact({
      password: 'p',
      nested: { apiKey: 'k', token: 't', ok: 1, list: [{ cookie: 'c' }] },
      MONGODB_URI: 'mongodb://u:p@h',
    }) as Record<string, unknown>;
    expect(JSON.stringify(out)).not.toMatch(/"p"|"k"|"t"|"c"|mongodb:/);
    expect(out).toMatchObject({ password: '[redacted]', nested: { ok: 1 } });
  });

  it('does not redact harmless names that merely contain "pass"', () => {
    expect(redact({ OVERPASS_URL: 'https://overpass-api.de', MQTT_SIM_PASS: 's' })).toEqual({
      OVERPASS_URL: 'https://overpass-api.de',
      MQTT_SIM_PASS: '[redacted]',
    });
  });

  it('logs errors as name and message only (no stack)', () => {
    const log = createMemoryLogger();
    log.error('boom', { err: new Error('bad thing') });
    expect(log.lines[0]?.err).toEqual({ name: 'Error', message: 'bad thing' });
  });

  it('logs dates as ISO strings and ObjectIds, Maps and Sets in their JSON form (not {})', async () => {
    const { Types } = await import('mongoose');
    const id = new Types.ObjectId();
    const log = createMemoryLogger();
    log.info('when', {
      expiresAt: new Date('2026-12-20T12:00:00.000Z'),
      bad: new Date('nope'),
      nested: { at: [new Date(0)], id, secretToken: new Date(0) },
      m: new Map([['a', new Date(0)]]),
      s: new Set([1, 2]),
    });
    expect(log.lines[0]).toMatchObject({
      expiresAt: '2026-12-20T12:00:00.000Z',
      bad: null,
      nested: { at: ['1970-01-01T00:00:00.000Z'], id: id.toString(), secretToken: '[redacted]' },
      m: { a: '1970-01-01T00:00:00.000Z' },
      s: [1, 2],
    });
  });
});
