import { describe, expect, it } from 'vitest';
import { EnvError, describeEnv, parseEnv } from './env.js';

const base = {
  MONGODB_URI: 'mongodb://user:hunter2@127.0.0.1:27017/greenfleet',
  JWT_SECRET: 'x'.repeat(32),
  MQTT_SIM_PASS: 'p'.repeat(16),
  SIM_DEVICE_TOKEN: 'd'.repeat(24),
};

describe('env', () => {
  it('parses a minimal environment with defaults', () => {
    const env = parseEnv(base);
    expect(env.PORT).toBe(4000);
    expect(env.STORAGE_LIMIT_MB).toBe(512);
    expect(env.DEMO_MODE).toBe(false);
    expect(env.SIMULATOR_MODE).toBe('separate');
    expect(env.MQTT_BIND).toBe('127.0.0.1');
    expect(env.MQTT_SIM_USER).toBe('simulator');
    expect(env.OPS_AROUND_THE_CLOCK).toBe(true);
    expect(env.OCM_API_KEY).toBeUndefined();
  });

  it('treats empty optional keys as not set and parses DEMO_MODE', () => {
    const env = parseEnv({ ...base, OCM_API_KEY: '  ', DEMO_MODE: 'true' });
    expect(env.OCM_API_KEY).toBeUndefined();
    expect(env.DEMO_MODE).toBe(true);
  });

  it('fails fast on missing or weak required keys, naming keys but not values', () => {
    try {
      parseEnv({ MONGODB_URI: 'postgres://nope', JWT_SECRET: 'short-secret-value' });
      expect.unreachable();
    } catch (err) {
      expect(err).toBeInstanceOf(EnvError);
      const msg = (err as EnvError).message;
      expect(msg).toContain('MONGODB_URI');
      expect(msg).toContain('JWT_SECRET');
      expect(msg).not.toContain('short-secret-value');
      expect(msg).not.toContain('postgres://nope');
    }
  });

  it('validates DISPATCH_PHONE when set', () => {
    expect(parseEnv({ ...base, DISPATCH_PHONE: '+91 120 400 0000' }).DISPATCH_PHONE).toBe('+91 120 400 0000');
    expect(parseEnv({ ...base, DISPATCH_PHONE: '' }).DISPATCH_PHONE).toBeUndefined();
    expect(() => parseEnv({ ...base, DISPATCH_PHONE: 'call me' })).toThrow(EnvError);
  });

  it('rejects an invalid port', () => {
    expect(() => parseEnv({ ...base, PORT: '70000' })).toThrow(EnvError);
  });

  it('describeEnv never reveals secrets', () => {
    const d = describeEnv(parseEnv({ ...base, OCM_API_KEY: 'ocm-key-123' }));
    expect(d.MONGODB_URI).toBe('set');
    expect(d.JWT_SECRET).toBe('set');
    expect(d.OCM_API_KEY).toBe('set');
    expect(d.GOOGLE_CLIENT_SECRET).toBe('not set');
    expect(JSON.stringify(d)).not.toMatch(/hunter2|ocm-key-123|xxxxxxxx/);
  });
  it('describeEnv shows the owner admin address only as set / not set', () => {
    expect(describeEnv(parseEnv({ ...base, ADMIN_EMAIL: 'owner@example.com' })).ADMIN_EMAIL).toBe('set');
    expect(describeEnv(parseEnv(base)).ADMIN_EMAIL).toBe('not set');
    expect(JSON.stringify(describeEnv(parseEnv({ ...base, ADMIN_EMAIL: 'owner@example.com' })))).not.toContain('owner@example.com');
  });
  it('requires the MQTT and device credentials (module 2)', () => {
    const { MQTT_SIM_PASS: _p, ...noPass } = base;
    expect(() => parseEnv(noPass)).toThrow(/MQTT_SIM_PASS/);
    expect(() => parseEnv({ ...base, SIM_DEVICE_TOKEN: 'short' })).toThrow(/SIM_DEVICE_TOKEN/);
    expect(parseEnv({ ...base, OPS_AROUND_THE_CLOCK: 'false' }).OPS_AROUND_THE_CLOCK).toBe(false);
    const d = describeEnv(parseEnv(base));
    expect(d.MQTT_SIM_PASS).toBe('set');
    expect(d.SIM_DEVICE_TOKEN).toBe('set');
  });
});
