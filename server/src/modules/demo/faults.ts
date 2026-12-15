import { randomUUID } from 'node:crypto';
import type { Cmd } from '@greenfleet/shared';
import type { Bus } from '../../core/bus.js';
import type { Logger } from '../../core/log.js';
import type { CmdSink } from '../ops/operations.js';
import type { DemoLabels } from '../rules/labels.js';

/**
 * Injected demo faults (CLAUDE.md "Demo mode"). The server is the only sender of
 * `inject_fault`, so it knows which vans run an injected fault: incidents on those vans are
 * labelled `injected` ("Injected demo fault"). A simulator re-initialisation resets its vans,
 * so active faults are re-applied after the fleet is initialised again. Module ⑪ adds the
 * persistence across server restarts, the auto-inject and Shift + O.
 */
export class DemoFaults {
  private readonly active = new Map<string, { module: number; since: number }>();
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
    },
  ) {}

  start(): void {
    let online = false;
    this.off.push(
      this.d.bus.on('simStatus', (s) => {
        const was = online;
        online = s.state === 'online';
        if (online && !was && this.active.size) void this.reapply();
      }),
    );
    // The simulator reports the end of the fault once cooling has returned and the pack has cooled.
    this.off.push(
      this.d.bus.on('vanEvent', (e) => {
        if (e.type === 'fault_cleared') {
          void this.d.labels?.close(e.id, new Date(e.t));
          this.active.delete(e.id);
          this.clearing.delete(e.id);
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

  /** Clearing has been sent but the simulator has not yet reported the pack cooled. */
  private readonly clearing = new Set<string>();

  isClearing(code: string): boolean {
    return this.clearing.has(code);
  }

  async inject(code: string, module: number): Promise<void> {
    this.active.set(code, { module, since: this.d.now() });
    void this.d.labels?.open(code, new Date(this.d.now()));
    this.clearing.delete(code);
    await this.send(code, { type: 'inject_fault', data: { kind: 'heat', module } });
    this.d.log.info('demo fault injected', { van: code, module: module + 1 });
  }

  /** Restores cooling; the fault stays "active" until the simulator reports fault_cleared. */
  async clear(code: string): Promise<void> {
    if (!this.active.has(code) || this.clearing.has(code)) return;
    this.clearing.add(code);
    await this.send(code, { type: 'clear_fault', data: {} });
    this.d.log.info('demo fault clearing', { van: code });
  }

  private async reapply(): Promise<void> {
    await this.d.initialised();
    for (const [code, f] of this.active) {
      await this.send(code, { type: 'inject_fault', data: { kind: 'heat', module: f.module } });
      if (this.clearing.has(code)) await this.send(code, { type: 'clear_fault', data: {} });
      this.d.log.info('demo fault re-applied after simulator re-init', { van: code, module: f.module + 1 });
    }
  }

  private send(code: string, c: Pick<Cmd, 'type' | 'data'>): Promise<void> {
    return this.d.sink.publishCmd(code, { v: 1, cmdId: randomUUID().slice(0, 18), ...c } as Cmd);
  }
}
