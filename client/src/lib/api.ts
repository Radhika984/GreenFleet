/** REST client: same-origin `/api`, the session cookie travels with every request. */

export interface ApiErrorBody {
  code: string;
  message: string;
  fields?: Record<string, string>;
  retryAfterS?: number;
}

/** "Can't reach GreenFleet" (CLAUDE.md §4 login messages): the request never got an answer. */
export const UNREACHABLE = "Can't reach GreenFleet right now. Check your connection and try again.";

export class ApiError extends Error {
  constructor(
    readonly status: number,
    readonly body: ApiErrorBody,
  ) {
    super(body.message);
  }
}

type Listener = () => void;
const unauthorised = new Set<Listener>();
/** Called on any 401 from a signed-in request, so the app can send the user to /login (design-lock §8.3). */
export function onUnauthorised(fn: Listener): () => void {
  unauthorised.add(fn);
  return () => unauthorised.delete(fn);
}

export async function api<T>(path: string, init: { method?: string; body?: unknown; quiet401?: boolean } = {}): Promise<T> {
  let res: Response;
  try {
    res = await fetch(`/api${path}`, {
      method: init.method ?? (init.body === undefined ? 'GET' : 'POST'),
      credentials: 'same-origin',
      headers: init.body === undefined ? { Accept: 'application/json' } : { Accept: 'application/json', 'Content-Type': 'application/json' },
      body: init.body === undefined ? undefined : JSON.stringify(init.body),
    });
  } catch {
    throw new ApiError(0, { code: 'UNREACHABLE', message: UNREACHABLE });
  }
  if (res.status === 204) return undefined as T;
  let data: unknown = null;
  try {
    data = await res.json();
  } catch {
    data = null;
  }
  if (!res.ok) {
    const body = (data as { error?: ApiErrorBody } | null)?.error;
    // A proxy or host error page (no JSON envelope) means the API itself wasn't reached.
    const err = new ApiError(res.status, body ?? { code: res.status >= 500 ? 'UNREACHABLE' : 'UNKNOWN', message: res.status >= 500 ? UNREACHABLE : 'Something went wrong.' });
    if (res.status === 401 && !init.quiet401) for (const fn of unauthorised) fn();
    throw err;
  }
  return data as T;
}
