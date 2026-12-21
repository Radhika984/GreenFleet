import { timingSafeEqual } from 'node:crypto';
import type { Server as HttpServer } from 'node:http';
import jwt from 'jsonwebtoken';
import { Server, type Socket } from 'socket.io';
import { z } from 'zod';
import { VAN_CODE } from '@greenfleet/shared';
import type { Bus } from '../core/bus.js';
import type { Clock } from '../core/clock.js';
import type { Logger } from '../core/log.js';
import type { Ingest } from '../modules/telemetry/ingest.js';

/**
 * socket.io (docs/data-api.md §5).
 * Handshake: the session cookie's JWT (dispatchers and drivers; sessions are issued in M6),
 * or the simulator's device token (simulated phones: one van room, driver:ack only).
 * Rooms: org (dispatchers), van:<code>, user:<id>.
 */

export const SESSION_COOKIE = 'gf_session';

export type SocketUser =
  | { kind: 'user'; userId: string; role: 'dispatcher'; van: null }
  | { kind: 'user'; userId: string; role: 'driver'; van: string | null }
  | { kind: 'device'; van: string; device: string };

const claimsSchema = z.object({
  sub: z.string().min(1),
  role: z.enum(['dispatcher', 'driver']),
  vanId: z.string().regex(VAN_CODE).nullish(),
});

const ackSchema = z.strictObject({ pushId: z.string().min(1).max(64), device: z.string().min(1).max(60) });
const watchSchema = z.strictObject({ vanId: z.string().regex(VAN_CODE) });

export interface RealtimeOptions {
  http: HttpServer;
  bus: Bus;
  ingest: Ingest;
  log: Logger;
  clock: Clock;
  jwtSecret: string;
  deviceToken: string;
  clientOrigin: string;
  /** Records a driver confirmation (module ⑤); the reply tells the app whether it was the first. */
  onAck?: (a: { pushId: string; device: string; vanCode: string; at: Date }) => Promise<{ firstAck: boolean; ackAt: string; arriveAt: string | null } | null>;
  /** Revocation check of a session (module ⑥): its `logins` document exists and the user still matches. */
  sessionValid?: (s: { userId: string; role: string; jti: string | null }) => Promise<boolean>;
  /** Command loaded for a dispatcher session (`command:opened`): the demo auto-inject check (module ⑪). */
  onCommandOpened?: (s: { userId: string; jti: string | null }) => Promise<unknown>;
}

export interface Realtime {
  io: Server;
  /** Disconnects every socket of a signed-out session (EXT-AUTH-11). */
  endSession(jti: string): void;
  /** Whether the van's driver app or simulated phone is connected now (message delivery, M7). */
  driverConnected(van: string): Promise<boolean>;
  /** Dispatchers on duty: signed in with the app open now (Alert rules audience, Q4). */
  onDutyDispatchers(): Promise<string[]>;
  stop(): Promise<void>;
}

function safeEqual(a: string, b: string): boolean {
  const x = Buffer.from(a);
  const y = Buffer.from(b);
  return x.length === y.length && timingSafeEqual(x, y);
}

export function readCookie(header: string | undefined, name: string): string | null {
  if (!header) return null;
  for (const part of header.split(';')) {
    const i = part.indexOf('=');
    if (i < 0) continue;
    if (part.slice(0, i).trim() === name) {
      try {
        return decodeURIComponent(part.slice(i + 1).trim());
      } catch {
        return null;
      }
    }
  }
  return null;
}

export function startRealtime(o: RealtimeOptions): Realtime {
  const io = new Server(o.http, {
    serveClient: false,
    cors: { origin: o.clientOrigin, credentials: true },
    maxHttpBufferSize: 16 * 1024,
    // `cors` only covers HTTP long-polling: the websocket upgrade is checked here too. As REST
    // (app.ts): no Origin (the simulated phones, server-side clients) or the web app's own.
    allowRequest: (req, cb) => {
      const origin = req.headers.origin;
      cb(null, !origin || origin === o.clientOrigin);
    },
  });

  io.use((socket, next) => {
    void (async () => {
      const auth = (socket.handshake.auth ?? {}) as Record<string, unknown>;
      if (typeof auth.deviceToken === 'string') {
        const van = typeof auth.vanCode === 'string' && VAN_CODE.test(auth.vanCode) ? auth.vanCode : null;
        const device = typeof auth.device === 'string' ? auth.device.slice(0, 60) : '';
        if (!van || !device || !safeEqual(auth.deviceToken, o.deviceToken)) return next(new Error('unauthorized'));
        socket.data.user = { kind: 'device', van, device } satisfies SocketUser;
        return next();
      }
      const token = readCookie(socket.handshake.headers.cookie, SESSION_COOKIE);
      if (!token) return next(new Error('unauthorized'));
      let claims: z.infer<typeof claimsSchema> & { jti?: string; exp?: number };
      try {
        const decoded = jwt.verify(token, o.jwtSecret, { algorithms: ['HS256'] });
        const parsed = claimsSchema.safeParse(decoded);
        if (!parsed.success) return next(new Error('unauthorized'));
        claims = { ...parsed.data, ...(typeof decoded === 'object' && typeof decoded.jti === 'string' ? { jti: decoded.jti } : {}), ...(typeof decoded === 'object' && typeof decoded.exp === 'number' ? { exp: decoded.exp } : {}) };
      } catch {
        return next(new Error('unauthorized'));
      }
      if (o.sessionValid && !(await o.sessionValid({ userId: claims.sub, role: claims.role, jti: claims.jti ?? null }))) {
        return next(new Error('unauthorized'));
      }
      socket.data.jti = claims.jti ?? null;
      socket.data.exp = claims.exp ?? null;
      socket.data.user = (
        claims.role === 'dispatcher'
          ? { kind: 'user', userId: claims.sub, role: 'dispatcher', van: null }
          : { kind: 'user', userId: claims.sub, role: 'driver', van: claims.vanId ?? null }
      ) satisfies SocketUser;
      next();
    })().catch(() => next(new Error('unauthorized')));
  });

  io.on('connection', (socket: Socket) => {
    const user = socket.data.user as SocketUser;
    if (user.kind === 'device') {
      void socket.join(`van:${user.van}`);
    } else {
      void socket.join(`user:${user.userId}`);
      if (typeof socket.data.jti === 'string') void socket.join(`session:${socket.data.jti}`);
      if (user.role === 'dispatcher') void socket.join('org');
      else if (user.van) void socket.join(`van:${user.van}`);
      // The session is checked at the handshake only, so the connection ends when the session does.
      // Real time, as jsonwebtoken signs and verifies `exp` with it (not the injected clock).
      if (typeof socket.data.exp === 'number') {
        const left = Math.min(Math.max(0, socket.data.exp * 1000 - Date.now()), 2 ** 31 - 1);
        const end = setTimeout(() => socket.disconnect(true), left);
        end.unref();
        socket.on('disconnect', () => clearTimeout(end));
      }
    }

    socket.on('van:watch', (payload: unknown) => {
      const p = watchSchema.safeParse(payload);
      if (user.kind === 'user' && user.role === 'dispatcher' && p.success) void socket.join(`van:${p.data.vanId}`);
    });
    socket.on('van:unwatch', (payload: unknown) => {
      const p = watchSchema.safeParse(payload);
      if (user.kind === 'user' && user.role === 'dispatcher' && p.success) void socket.leave(`van:${p.data.vanId}`);
    });

    socket.on('command:opened', () => {
      if (user.kind !== 'user' || user.role !== 'dispatcher' || !o.onCommandOpened) return;
      const jti = typeof socket.data.jti === 'string' ? socket.data.jti : null;
      o.onCommandOpened({ userId: user.userId, jti }).catch((err: unknown) => o.log.error('command:opened failed', { err }));
    });

    // A driver (own van) or a simulated phone confirms a push. The server times the first
    // confirmation (push sent → first ack, EXT-SIM-04) and names the device.
    socket.on('driver:ack', (payload: unknown, cb?: unknown) => {
      const p = ackSchema.safeParse(payload);
      const van = user.kind === 'device' ? user.van : user.role === 'driver' ? user.van : null;
      const reply = typeof cb === 'function' ? (cb as (r: unknown) => void) : () => undefined;
      if (!p.success || !van) return reply({ ok: false });
      const device = user.kind === 'device' ? user.device : 'driver app';
      const ack = { pushId: p.data.pushId, device, vanCode: van, at: o.clock.now() };
      if (!o.onAck) {
        o.bus.emit('driverAck', ack);
        return reply({ ok: true });
      }
      o.onAck(ack)
        .then((r) => reply(r ? { ok: true, ...r } : { ok: false }))
        .catch((err: unknown) => {
          o.log.error('driver ack failed', { err });
          reply({ ok: false });
        });
    });
  });

  // 1 Hz live feed: positions for the map, tiles for watched vans, counts when they change.
  let lastCounts = '';
  let tick = 0;
  const timer = setInterval(() => {
    tick++;
    io.to('org').emit('fleet:positions', o.ingest.positions());
    for (const room of io.sockets.adapter.rooms.keys()) {
      if (!room.startsWith('van:')) continue;
      const update = o.ingest.vanUpdate(room.slice(4));
      if (update) io.to(room).emit('van:update', update);
    }
    const counts = o.ingest.counts();
    const key = JSON.stringify(counts);
    if (key !== lastCounts || tick % 10 === 0) {
      lastCounts = key;
      io.to('org').emit('fleet:counts', counts);
    }
  }, 1000);
  timer.unref();

  return {
    io,
    endSession: (jti) => io.in(`session:${jti}`).disconnectSockets(true),
    driverConnected: async (van) => {
      const sockets = await io.in(`van:${van}`).fetchSockets();
      return sockets.some((s) => {
        const u = s.data.user as SocketUser | undefined;
        return !!u && (u.kind === 'device' || (u.role === 'driver' && u.van === van));
      });
    },
    onDutyDispatchers: async () => {
      const sockets = await io.in('org').fetchSockets();
      return [...new Set(sockets.map((s) => s.data.user as SocketUser | undefined).flatMap((u) => (u && u.kind === 'user' && u.role === 'dispatcher' ? [u.userId] : [])))];
    },
    stop: () =>
      new Promise((resolve) => {
        clearInterval(timer);
        void io.close(() => resolve());
      }),
  };
}
