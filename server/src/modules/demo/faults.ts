import { randomUUID } from 'node:crypto';
import type { Cmd } from '@greenfleet/shared';
import type { Bus } from '../../core/bus.js';
import type { Logger } from '../../core/log.js';
import type { CmdSink } from '../ops/operations.js';
import type { DemoLabels } from '../rules/labels.js';
import { DemoVan } from './model.js';

/** Demo pacing of an injected incident's van from reroute to close (EXT-DEMO-04). */
export const DEMO_PACE = 30;

/**
 * Injected demo faults (CLAUDE.md "Demo mode"). The server is the only sender of
 * `inject_fault`, so it knows which vans run an injected fault: incidents on those vans are
 * labelled `injected` ("Injected demo fault"). Faults and demo pacing are saved (`demoVans`), so
 * they survive a server restart, and re-applied after every simulator (re)initialisation, which
 * resets its vans (EXT-DEMO-06, ).
 */
export class DemoFaults {
  private readonly active = new Map<string, { module: number; since: number }>();
  private readonly paced = new Map<string, number>();
  /** Clearing has been sent but the simulator has not yet reported the pack cooled. */
  private readonly clearing = new Set<string>();
  private readonly off: (() => void)[] = [];

  constructor(
    private readonly d: {
      bus: Bus;
      sink: CmdSink;
      log: Logger;
      /** Resolves when a fleet re-initialisation in progress has finished. */
      initialised: () => Promise<void>;
      now: () => number;
      /** Ground-truth labels for the backtest (module ⑩): opened at injection, closed when cleared. */
      labels?: DemoLabels;
      /** The live pill (`demo:pace`, design lock §5.10). */
      emit?: (room: string, event: string, payload: unknown) => void;
    },
  ) {}

  /** Loads the saved faults and pacing (a server restart during a demo), then listens. */
  async start(): Promise<void> {
    try {
      for (const v of await DemoVan.find().lean()) {
        if (v.fault) {
          this.active.set(v.v, { module: v.fault.module, since: v.fault.since.getTime() });
          if (v.fault.clearing) this.clearing.add(v.v);
        }
        if (v.pace > 1) this.paced.set(v.v, v.pace);
      }
      if (this.active.size || this.paced.size) this.d.log.info('demo faults restored', { faults: [...this.active.keys()], paced: [...this.paced.keys()] });
    } catch (err) {
      this.d.log.error('demo faults not restored', { err });
    }
    let online = false;
    this.off.push(
      this.d.bus.on('simStatus', (s) => {
        const was = online;
        online = s.state === 'online';
        if (online && !was && (this.active.size || this.paced.size)) void this.reapply();
      }),
    );
    // The simulator reports the end of the fault once cooling has returned and the pack has cooled.
    this.off.push(
      this.d.bus.on('vanEvent', (e) => {
        if (e.type === 'fault_cleared') {
          void this.d.labels?.close(e.id, new Date(e.t));
          this.active.delete(e.id);
          this.clearing.delete(e.id);
          void this.save(e.id);
        }
      }),
    );
  }

  stop(): void {
    for (const f of this.off) f();
  }

  isInjected(code: string): boolean {
    return this.active.has(code);
  }

  isClearing(code: string): boolean {
    return this.clearing.has(code);
  }

  /** Vans with an active injected fault or demo pacing. */
  vans(): string[] {
    return [...new Set([...this.active.keys(), ...this.paced.keys()])];
  }

  pace(code: string): number {
    return this.paced.get(code) ?? 1;
  }

  async inject(code: string, module: number): Promise<void> {
    this.active.set(code, { module, since: this.d.now() });
    void this.d.labels?.open(code, new Date(this.d.now()));
    this.clearing.delete(code);
    await this.save(code);
    await this.send(code, { type: 'inject_fault', data: { kind: 'heat', module } });
    this.d.log.info('demo fault injected', { van: code, module: module + 1 });
  }

  /** Restores cooling; the fault stays "active" until the simulator reports fault_cleared. */
  async clear(code: string): Promise<void> {
    if (!this.active.has(code) || this.clearing.has(code)) return;
    this.clearing.add(code);
    await this.save(code);
    await this.send(code, { type: 'clear_fault', data: {} });
    this.d.log.info('demo fault clearing', { van: code });
  }

  /**
   * Demo pacing (EXT-DEMO-04): the simulator runs only this van at `scale` (30 from the reroute
   * of an injected incident to its close, 1 = normal). Saved, re-applied after a re-init, and
   * announced on `demo:pace` for the live pill.
   */
  async setPace(code: string, scale: number): Promise<void> {
    if (this.pace(code) === scale) return;
    if (scale > 1) this.paced.set(code, scale);
    else this.paced.delete(code);
    await this.save(code);
    await this.send(code, { type: 'time_scale', data: { scale } });
    this.d.emit?.('org', 'demo:pace', { vanId: code, scale });
    this.d.emit?.(`van:${code}`, 'demo:pace', { vanId: code, scale });
    this.d.log.info('demo pacing', { van: code, scale });
  }

  /**
   * Daily demo reset: every injected fault cleared and every paced van back
   * to normal time at once (the saved state goes immediately, not when the pack has cooled).
   */
  async resetAll(): Promise<{ faults: string[]; paced: string[] }> {
    const faults = [...this.active.keys()];
    const paced = [...this.paced.keys()];
    for (const code of faults) {
      await this.send(code, { type: 'clear_fault', data: {} });
      void this.d.labels?.close(code, new Date(this.d.now()));
    }
    for (const code of paced) await this.setPace(code, 1);
    this.active.clear();
    this.clearing.clear();
    await DemoVan.deleteMany({}).catch((err: unknown) => this.d.log.error('demo state not cleared', { err }));
    return { faults, paced };
  }

  private async save(code: string): Promise<void> {
    try {
      const f = this.active.get(code);
      const pace = this.pace(code);
      if (!f && pace === 1) {
        await DemoVan.deleteOne({ v: code });
        return;
      }
      await DemoVan.updateOne(
        { v: code },
        { $set: { fault: f ? { module: f.module, since: new Date(f.since), clearing: this.clearing.has(code) } : null, pace } },
        { upsert: true },
      );
    } catch (err) {
      this.d.log.error('demo state not saved', { van: code, err });
    }
  }

  private async reapply(): Promise<void> {
    await this.d.initialised();
    for (const [code, f] of this.active) {
      await this.send(code, { type: 'inject_fault', data: { kind: 'heat', module: f.module } });
      if (this.clearing.has(code)) await this.send(code, { type: 'clear_fault', data: {} });
      this.d.log.info('demo fault re-applied after simulator re-init', { van: code, module: f.module + 1 });
    }
    for (const [code, scale] of this.paced) {
      await this.send(code, { type: 'time_scale', data: { scale } });
      this.d.log.info('demo pacing re-applied after simulator re-init', { van: code, scale });
    }
  }

  private send(code: string, c: Pick<Cmd, 'type' | 'data'>): Promise<void> {
    return this.d.sink.publishCmd(code, { v: 1, cmdId: randomUUID().slice(0, 18), ...c } as Cmd);
  }
}
