import { io, type Socket } from 'socket.io-client';
import { SIM } from './config.js';

/**
 * One simulated driver phone per van with a driver (EXT-SIM-04). It connects to the
 * server like the real Driver app would, receives `driver:push`, and confirms with
 * `driver:ack` after a human-like delay (lognormal, median 20 s, 6–90 s). The server
 * times the first confirmation; the phone only reports which device it is.
 */

export interface PhoneOptions {
  serverUrl: string;
  deviceToken: string;
  rand: () => number;
  /** Overrides the delay (tests). */
  delayMs?: () => number;
  onError?: (van: string, err: Error) => void;
}

export function confirmDelayMs(rand: () => number): number {
  // Box–Muller normal → lognormal around the median.
  const u = Math.max(rand(), 1e-12);
  const z = Math.sqrt(-2 * Math.log(u)) * Math.cos(2 * Math.PI * rand());
  const s = SIM.phoneMedianS * Math.exp(SIM.phoneSigma * z);
  return Math.round(Math.min(SIM.phoneMaxS, Math.max(SIM.phoneMinS, s)) * 1000);
}

export class Phones {
  private readonly sockets = new Map<string, Socket>();
  private readonly timers = new Set<NodeJS.Timeout>();

  constructor(private readonly opts: PhoneOptions) {}

  connect(van: string): void {
    if (this.sockets.has(van)) return;
    const socket = io(this.opts.serverUrl, {
      auth: { deviceToken: this.opts.deviceToken, vanCode: van, device: SIM.phoneDevice },
      transports: ['websocket'],
      reconnectionDelayMax: 10_000,
    });
    socket.on('driver:push', (push: { pushId?: unknown }) => {
      if (typeof push?.pushId !== 'string') return;
      const delay = this.opts.delayMs?.() ?? confirmDelayMs(this.opts.rand);
      const timer = setTimeout(() => {
        this.timers.delete(timer);
        socket.emit('driver:ack', { pushId: push.pushId, device: SIM.phoneDevice });
      }, delay);
      this.timers.add(timer);
    });
    socket.on('connect_error', (err) => this.opts.onError?.(van, err));
    this.sockets.set(van, socket);
  }

  disconnect(van: string): void {
    this.sockets.get(van)?.disconnect();
    this.sockets.delete(van);
  }

  get connected(): number {
    return [...this.sockets.values()].filter((s) => s.connected).length;
  }

  close(): void {
    for (const t of this.timers) clearTimeout(t);
    this.timers.clear();
    for (const s of this.sockets.values()) s.disconnect();
    this.sockets.clear();
  }
}
