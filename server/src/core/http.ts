import { randomUUID } from 'node:crypto';
import type { ErrorRequestHandler, RequestHandler } from 'express';
import type { ErrorBody } from '@greenfleet/shared';
import { AppError } from './errors.js';
import type { Logger } from './log.js';

/** Request ID + one JSON log line per request (no bodies, no headers, no query values). */
export function requestLogger(log: Logger): RequestHandler {
  return (req, res, next) => {
    const reqId = randomUUID();
    res.locals.reqId = reqId;
    res.setHeader('X-Request-Id', reqId);
    const started = performance.now();
    res.on('finish', () => {
      log.info('request', {
        reqId,
        method: req.method,
        route: req.baseUrl + (req.route?.path ?? req.path),
        status: res.statusCode,
        ms: Math.round(performance.now() - started),
      });
    });
    next();
  };
}

export const notFoundHandler: RequestHandler = (_req, _res, next) => {
  next(new AppError(404, 'NOT_FOUND', 'Not found.'));
};

interface BodyParserError {
  type?: string;
  status?: number;
}

/** The one error handler: {error:{code,message}}; never a stack trace. */
export function errorHandler(log: Logger): ErrorRequestHandler {
  return (err: unknown, _req, res, _next) => {
    let appErr: AppError;
    const bp = err as BodyParserError;
    if (err instanceof AppError) appErr = err;
    else if (bp?.type === 'entity.too.large') appErr = new AppError(400, 'VALIDATION', 'Request body is too large.');
    else if (bp?.type === 'entity.parse.failed') appErr = new AppError(400, 'VALIDATION', 'Request body is not valid JSON.');
    // A request Express or its body parser could not read (a broken URL, an unknown charset): the caller's mistake.
    else if ((bp?.status ?? 0) >= 400 && (bp?.status ?? 0) < 500) appErr = new AppError(400, 'VALIDATION', 'The request could not be read.');
    else {
      log.error('unhandled error', { reqId: res.locals.reqId, err });
      appErr = new AppError(500, 'INTERNAL', 'Something went wrong.');
    }
    if (appErr.extra?.retryAfterS) res.setHeader('Retry-After', String(appErr.extra.retryAfterS));
    const body: ErrorBody = {
      error: {
        code: appErr.code,
        message: appErr.publicMessage,
        ...(appErr.fields ? { fields: appErr.fields } : {}),
        ...(appErr.extra?.retryAfterS ? { retryAfterS: appErr.extra.retryAfterS } : {}),
      },
    };
    if (!res.headersSent) res.status(appErr.status).json(body);
  };
}
