import type { ErrorCode } from '@greenfleet/shared';

/** An expected failure with a public message. Anything else becomes 500 INTERNAL. */
export class AppError extends Error {
  constructor(
    readonly status: number,
    readonly code: ErrorCode,
    readonly publicMessage: string,
    readonly fields?: Record<string, string>,
    readonly extra?: { retryAfterS?: number },
  ) {
    super(publicMessage);
    this.name = 'AppError';
  }
}

export const Errors = {
  validation: (message: string, fields?: Record<string, string>) =>
    new AppError(400, 'VALIDATION', message, fields),
  notFound: (message = 'Not found.') => new AppError(404, 'NOT_FOUND', message),
  unavailable: (message = 'Service unavailable.') => new AppError(503, 'UNAVAILABLE', message),
};
