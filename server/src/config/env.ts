import { existsSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { z } from 'zod';

/**
 * Environment, validated once at start-up. Fails fast with the names of the bad keys only:
 * values are never printed. Keys of modules not yet built are optional here and become
 * required when their module lands (see .env.example).
 */

const bool = z
  .enum(['true', 'false', '1', '0', ''])
  .default('false')
  .transform((v) => v === 'true' || v === '1');

const optionalText = z
  .string()
  .optional()
  .transform((v) => (v && v.trim() !== '' ? v.trim() : undefined));

export const envSchema = z.object({
  NODE_ENV: z.enum(['development', 'test', 'production']).default('development'),
  PORT: z.coerce.number().int().min(1).max(65535).default(4000),
  CLIENT_ORIGIN: z.url().default('http://localhost:5173'),
  MONGODB_URI: z
    .string()
    .regex(/^mongodb(\+srv)?:\/\//, 'must be a mongodb:// or mongodb+srv:// URI'),
  JWT_SECRET: z.string().min(32, 'must be at least 32 characters'),
  STORAGE_LIMIT_MB: z.coerce.number().positive().default(512),

  DEMO_MODE: bool,
  DEMO_DISPATCHER_EMAIL: optionalText,
  DEMO_DISPATCHER_PASSWORD: optionalText,
  DEMO_DRIVER_EMAIL: optionalText,
  DEMO_DRIVER_PASSWORD: optionalText,

  MQTT_HOST: z.string().default('127.0.0.1'),
  MQTT_PORT: z.coerce.number().int().min(1).max(65535).default(1883),
  MQTT_SIM_USER: optionalText,
  MQTT_SIM_PASS: optionalText,
  SIM_DEVICE_TOKEN: optionalText,
  SIMULATOR_MODE: z.enum(['separate', 'inprocess']).default('separate'),

  OCM_API_KEY: optionalText,
  OVERPASS_URL: z.url().default('https://overpass-api.de/api/interpreter'),

  GOOGLE_CLIENT_ID: optionalText,
  GOOGLE_CLIENT_SECRET: optionalText,
  MICROSOFT_CLIENT_ID: optionalText,
  MICROSOFT_CLIENT_SECRET: optionalText,
  MICROSOFT_TENANT: z.string().default('common'),
  OAUTH_REDIRECT_BASE: z.url().default('http://localhost:4000'),

  /** Default for the org's dispatch number ("Call dispatch"); editable in Settings › Organisation. */
  DISPATCH_PHONE: optionalText.pipe(
    z.string().regex(/^\+?[0-9][0-9 -]{5,18}[0-9]$/, 'must be a phone number like +91 120 400 0000').optional(),
  ),
});

export type Env = z.infer<typeof envSchema>;

export class EnvError extends Error {
  constructor(readonly problems: string[]) {
    super(`Invalid environment: ${problems.join('; ')}`);
    this.name = 'EnvError';
  }
}

/** Parses an environment object. Error messages name keys and rules, never values. */
export function parseEnv(source: Record<string, string | undefined>): Env {
  const result = envSchema.safeParse(source);
  if (!result.success) {
    const problems = result.error.issues.map(
      (i) => `${i.path.join('.') || '(root)'}: ${i.message}`,
    );
    throw new EnvError(problems);
  }
  return result.data;
}

/** Loads the repo-root .env (if present) into process.env without overriding real variables. */
export function loadDotEnv(): void {
  const rootEnv = fileURLToPath(new URL('../../../.env', import.meta.url));
  if (existsSync(rootEnv)) {
    try {
      process.loadEnvFile(rootEnv);
    } catch {
      throw new EnvError(['.env: could not be read']);
    }
  }
}

const SECRET_KEYS: ReadonlySet<keyof Env> = new Set<keyof Env>([
  'MONGODB_URI',
  'JWT_SECRET',
  'DEMO_DISPATCHER_PASSWORD',
  'DEMO_DRIVER_PASSWORD',
  'MQTT_SIM_PASS',
  'SIM_DEVICE_TOKEN',
  'OCM_API_KEY',
  'GOOGLE_CLIENT_SECRET',
  'MICROSOFT_CLIENT_SECRET',
]);

/** A loggable summary: secrets appear only as "set" / "not set". */
export function describeEnv(env: Env): Record<string, string | number | boolean> {
  const out: Record<string, string | number | boolean> = {};
  for (const key of Object.keys(envSchema.shape) as (keyof Env)[]) {
    const value: unknown = env[key];
    if (SECRET_KEYS.has(key)) out[key] = value ? 'set' : 'not set';
    else if (value === undefined) out[key] = 'not set';
    else out[key] = value as string | number | boolean;
  }
  return out;
}
