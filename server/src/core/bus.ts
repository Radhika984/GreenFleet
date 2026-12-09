import { EventEmitter } from 'node:events';
import type { SimChargers, SimStatus, Telemetry, VanEventMsg } from '@greenfleet/shared';

/** Typed in-process event bus (ingest → consumers). Listener errors never break the emitter. */
export interface BusEvents {
  telemetry: [Telemetry];
  vanEvent: [VanEventMsg];
  simChargers: [SimChargers];
  simStatus: [SimStatus];
  driverAck: [{ pushId: string; device: string; vanCode: string; at: Date }];
}

export class Bus {
  private readonly ee = new EventEmitter();
  constructor(private readonly onError: (event: string, err: unknown) => void = () => undefined) {
    this.ee.setMaxListeners(50);
  }
  on<K extends keyof BusEvents>(event: K, fn: (...args: BusEvents[K]) => void | Promise<void>): () => void {
    const wrapped = (...args: BusEvents[K]) => {
      try {
        const r = fn(...args);
        if (r instanceof Promise) r.catch((err: unknown) => this.onError(event, err));
      } catch (err) {
        this.onError(event, err);
      }
    };
    this.ee.on(event, wrapped as (...a: unknown[]) => void);
    return () => this.ee.off(event, wrapped as (...a: unknown[]) => void);
  }
  emit<K extends keyof BusEvents>(event: K, ...args: BusEvents[K]): void {
    this.ee.emit(event, ...args);
  }
}
