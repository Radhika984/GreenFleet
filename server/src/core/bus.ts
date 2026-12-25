import { EventEmitter } from 'node:events';
import type { SimChargers, SimStatus, Telemetry, VanEventMsg } from '@greenfleet/shared';

/** Typed in-process event bus (ingest → consumers). Listener errors never break the emitter. */
export interface BusEvents {
  telemetry: [Telemetry];
  vanEvent: [VanEventMsg];
  simChargers: [SimChargers];
  simStatus: [SimStatus];
  driverAck: [{ pushId: string; device: string; vanCode: string; at: Date }];
  /** One finished minute of a van (ingest → baselines). */
  minute: [{ v: string; start: number; tp: number; kw: number; sag: number | null; spd: number }];
  /** Anomaly or rule detection opened / cleared (turned into incidents by the incident service). */
  detection: [Detection];
  detectionCleared: [{ kind: DetectionKind; v: string; at: number; reason: string }];
}

/** pack_hot: pack at the absolute guard with z below the rule's z, "High pack temperature", warning. */
export type DetectionKind = 'battery_heat' | 'pack_hot' | 'discharge_high' | 'voltage_sag' | 'low_charge' | 'idle' | 'telemetry_delay';

export interface Detection {
  kind: DetectionKind;
  v: string;
  /** Detection time (epoch ms): the end of the debounce, or the boundary crossing for rules. */
  at: number;
  facts: Record<string, number | string | boolean | null>;
  /** Battery detections: normal band and the last 30 min of pack temperature (10 s points). */
  chart?: { band: { lo: number; hi: number } | null; points: [number, number][]; limitC: number; forecastAt: number | null };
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
