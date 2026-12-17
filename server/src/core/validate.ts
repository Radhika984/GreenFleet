import type { NextFunction, Request, Response } from 'express';
import { z } from 'zod';
import { AppError } from './errors.js';

/**
 * Zod validation at the HTTP boundary. Schemas should be z.strictObject so unknown
 * fields are rejected. Keys starting with "$" or containing "." are rejected everywhere
 * (MongoDB operator injection). Parsed values are placed in res.locals.valid.
 */

export interface Validated<B = unknown, Q = unknown, P = unknown> {
  body: B;
  query: Q;
  params: P;
}

export function findOperatorKey(value: unknown, depth = 0): string | null {
  if (depth > 20 || value === null || typeof value !== 'object') return null;
  for (const [k, v] of Object.entries(value)) {
    if (k.startsWith('$') || k.includes('.')) return k;
    const nested = findOperatorKey(v, depth + 1);
    if (nested) return nested;
  }
  return null;
}

export function zodFields(error: z.ZodError): Record<string, string> {
  const fields: Record<string, string> = {};
  for (const issue of error.issues) {
    const key = issue.path.join('.') || '(root)';
    if (!(key in fields)) fields[key] = issue.message;
  }
  return fields;
}

export function validate<B extends z.ZodType, Q extends z.ZodType, P extends z.ZodType>(schemas: {
  body?: B;
  query?: Q;
  params?: P;
}) {
  return (req: Request, res: Response, next: NextFunction) => {
    const parts = { body: req.body, query: req.query, params: req.params } as const;
    const valid: Record<string, unknown> = {};
    for (const part of ['body', 'query', 'params'] as const) {
      const input: unknown = parts[part] ?? {};
      const bad = findOperatorKey(input);
      if (bad) return next(new AppError(400, 'VALIDATION', 'Invalid field name.', { [bad]: 'not allowed' }));
      const schema = schemas[part];
      if (!schema) {
        valid[part] = input;
        continue;
      }
      const result = schema.safeParse(input);
      if (!result.success) {
        return next(new AppError(400, 'VALIDATION', 'Some fields are invalid.', zodFields(result.error)));
      }
      valid[part] = result.data;
    }
    res.locals.valid = valid as unknown as Validated<z.infer<B>, z.infer<Q>, z.infer<P>>;
    next();
  };
}

/** No fields allowed (data-api §6: unknown fields are rejected), for parts an endpoint does not take. */
export const NO_FIELDS = z.strictObject({});

/** For endpoints that take no query: any query field is a 400. */
export const noInput = () => validate({ query: NO_FIELDS });
