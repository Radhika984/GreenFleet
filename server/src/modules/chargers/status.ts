import { hubWaitMin, type SimChargers } from '@greenfleet/shared';
import type { Types } from 'mongoose';
import type { Bus } from '../../core/bus.js';
import type { Logger } from '../../core/log.js';
import type { ChargerStatusSource, Hub } from '../routing/optimizer.js';
import type { Ingest } from '../telemetry/ingest.js';
import { Bay, Charger } from './model.js';

/**
 * Live charger state for the optimizer (EXT-OCM-02/04).
 * - Public hubs: connectors, free connectors and the queue of other drivers, from the
 *   simulator every 10 s. The public data (OpenStreetMap here; Open Charge Map has none in the
 *   area) has no live state, so these are simulated and every
 *   wait is labelled "estimated".
 * - Depot bays: the bays collection (hardware mirrored from the simulator, assignment by the
 *   server). A charging bay frees when its van reaches the target: (target − SoC) × capacity ÷
 *   bay power, from the van's live SoC; vans waiting for a bay take the first bays to free.
 */
export class ChargerStatus implements ChargerStatusSource {
  private hubs = new Map<string, { connectors: number; free: number; queue: number }>();
  private bays: { n: number; state: string; vanCode: string | null; powerKw: number }[] = [];
  private readonly off: (() => void)[] = [];
  private refreshing: Promise<void> | null = null;

  constructor(
    private readonly d: {
      bus: Bus;
      ingest: Ingest;
      log: Logger;
      orgId: Types.ObjectId;
      /** Van code by van _id (for bays). */
      codeOf: (id: string) => string | null;
      targetPct: () => number;
      /** Vans waiting at the depot for a bay. */
      waitingForBay: () => number;
    },
  ) {}

  async start(): Promise<void> {
    await this.refreshBays();
    this.off.push(
      this.d.bus.on('simChargers', (c) => {
        this.onSim(c);
        void this.refreshBays().catch((err: unknown) => this.d.log.error('bay refresh failed', { err }));
      }),
    );
  }

  stop(): void {
    for (const f of this.off) f();
  }

  onSim(c: SimChargers): void {
    this.hubs = new Map(c.hubs.map((h) => [h.chargerId, { connectors: h.connectors, free: h.free, queue: h.queue }]));
  }

  async refreshBays(): Promise<void> {
    if (this.refreshing) return this.refreshing;
    this.refreshing = (async () => {
      const docs = await Bay.find({ orgId: this.d.orgId }, { n: 1, state: 1, vanId: 1, powerKw: 1 }).lean();
      this.bays = docs.map((b) => ({ n: b.n, state: b.state, vanCode: b.vanId ? this.d.codeOf(String(b.vanId)) : null, powerKw: b.powerKw }));
    })().finally(() => {
      this.refreshing = null;
    });
    return this.refreshing;
  }

  hub(id: string) {
    const h = this.hubs.get(id);
    return h ? { ...h, waitMin: hubWaitMin(h) } : null;
  }

  /** For GET /chargers and tests. */
  hubIds(): string[] {
    return [...this.hubs.keys()];
  }

  depot(): { freeBays: number; nextFreeMin: number | null } {
    const freeBays = this.bays.filter((b) => b.state === 'free').length;
    const target = this.d.targetPct();
    const frees: number[] = [];
    for (const b of this.bays) {
      if (b.state === 'complete') frees.push(0); // the van is done and leaves at its next decision
      if (b.state !== 'charging' || !b.vanCode) continue;
      const live = this.d.ingest.vans.get(b.vanCode);
      if (!live) continue;
      const kwh = (Math.max(0, target - live.last.soc) / 100) * live.capacityKwh;
      frees.push((kwh / b.powerKw) * 60);
    }
    frees.sort((a, b) => a - b);
    // Vans already waiting take the first bays to free.
    const k = this.d.waitingForBay() - freeBays;
    const next = k < 0 ? 0 : (frees[k] ?? null);
    return { freeBays: Math.max(0, freeBays - this.d.waitingForBay()), nextFreeMin: next === null ? null : Math.round(next * 10) / 10 };
  }
}

/** The real public chargers as optimizer hubs (EXT-OCM-01/03): never invented. */
export async function loadHubs(): Promise<Hub[]> {
  const docs = await Charger.find({}, { _id: 1, displayName: 1, nodeId: 1, powerKw: 1 }).lean();
  return docs.map((c) => ({ id: String(c._id), name: c.displayName, nodeId: c.nodeId, powerKw: c.powerKw ?? null }));
}
