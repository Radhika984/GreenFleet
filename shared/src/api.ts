import { z } from 'zod';

/** Error codes of the REST contract (docs/data-api.md §6). */
export const ERROR_CODES = [
  'VALIDATION',
  'UNAUTHENTICATED',
  'BAD_CREDENTIALS',
  'FORBIDDEN',
  'READ_ONLY',
  'NOT_FOUND',
  'CONFLICT',
  'PLATE_TAKEN',
  'STATE_CHANGED',
  'NO_OPTIONS',
  'OUT_OF_AREA',
  'RATE_LIMITED',
  'UNAVAILABLE',
  'INTERNAL',
] as const;

export type ErrorCode = (typeof ERROR_CODES)[number];

export const errorBodySchema = z.object({
  error: z.object({
    code: z.enum(ERROR_CODES),
    message: z.string(),
    fields: z.record(z.string(), z.string()).optional(),
    retryAfterS: z.number().optional(),
  }),
});
export type ErrorBody = z.infer<typeof errorBodySchema>;

/** GET /api/health. mqtt and simulator are added when module ② exists. */
export const healthSchema = z.object({
  ok: z.boolean(),
  version: z.string(),
  uptimeS: z.number(),
  db: z.object({
    connected: z.boolean(),
    sizeMb: z.number().nullable(),
    limitMb: z.number(),
    pct: z.number().nullable(),
  }),
});
export type Health = z.infer<typeof healthSchema>;
