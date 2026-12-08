/**
 * JSON-lines logger (no logging library). Fields whose names look secret are redacted,
 * so a careless call can't leak a password, token, cookie or key.
 */

export type Level = 'debug' | 'info' | 'warn' | 'error';
export type Fields = Record<string, unknown>;

export interface Logger {
  debug(msg: string, fields?: Fields): void;
  info(msg: string, fields?: Fields): void;
  warn(msg: string, fields?: Fields): void;
  error(msg: string, fields?: Fields): void;
}

const SECRET_FIELD = /password|passwd|(^|_)pass$|secret|token|cookie|authorization|api[-_]?key|jwt|uri$/i;

export function redact(value: unknown, depth = 0): unknown {
  if (depth > 6 || value === null || typeof value !== 'object') return value;
  if (value instanceof Error) return { name: value.name, message: value.message };
  if (Array.isArray(value)) return value.map((v) => redact(v, depth + 1));
  const out: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(value)) {
    out[k] = SECRET_FIELD.test(k) ? '[redacted]' : redact(v, depth + 1);
  }
  return out;
}

export function createLogger(
  write: (line: string) => void = (line) => process.stdout.write(line + '\n'),
  minLevel: Level = 'info',
): Logger {
  const order: Record<Level, number> = { debug: 10, info: 20, warn: 30, error: 40 };
  const emit = (level: Level, msg: string, fields?: Fields) => {
    if (order[level] < order[minLevel]) return;
    const safe = fields ? (redact(fields) as Fields) : {};
    write(JSON.stringify({ t: new Date().toISOString(), level, msg, ...safe }));
  };
  return {
    debug: (m, f) => emit('debug', m, f),
    info: (m, f) => emit('info', m, f),
    warn: (m, f) => emit('warn', m, f),
    error: (m, f) => emit('error', m, f),
  };
}

/** A logger that records lines in memory (tests). */
export function createMemoryLogger(): Logger & { lines: Fields[] } {
  const lines: Fields[] = [];
  const logger = createLogger((line) => lines.push(JSON.parse(line) as Fields), 'debug');
  return Object.assign(logger, { lines });
}
