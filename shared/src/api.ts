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
  'NO_DRIVER',
  'OUT_OF_AREA',
  'RATE_LIMITED',
  'UNAVAILABLE',
  // Module ⑪ demo injection (POST /demo/inject).
  'INCIDENT_OPEN',
  'INJECT_PENDING',
  'DEMO_COOLDOWN',
  // Demo sessions on the shared hosted demo.
  'DEMO_LOCKED',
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

/** Live telemetry pipeline (module ②): broker, simulator and ingest counters. */
export const pipelineSchema = z.object({
  broker: z.boolean(),
  simulator: z.enum(['online', 'offline']),
  /** When the simulator entered its current state (null before any status was seen). */
  simulatorSince: z.string().nullable(),
  /**
   * While the simulator is offline, per-van "Telemetry delayed" is not raised: the outage shows
   * here once instead. After it comes back, per-van delays resume after a
   * 2-minute grace, at this time (null while offline).
   */
  vanDelayChecksFrom: z.string().nullable(),
  vansReporting: z.number(), // vans with telemetry in the last 3 min
  messagesPerS: z.number(),
  invalid: z.number(), // dropped invalid or oversized payloads since start
  lastMessageAt: z.string().nullable(),
});
export type Pipeline = z.infer<typeof pipelineSchema>;

/** GET /api/health. */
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
  pipeline: pipelineSchema.optional(),
});
export type Health = z.infer<typeof healthSchema>;
