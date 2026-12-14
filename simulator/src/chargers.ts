import type { Cmd, SimChargers } from '@greenfleet/shared';
import { localHour, SIM } from './config.js';

/**
 * Charger hardware (physical world only). Depot bays: hardware state and which van is
 * plugged in; the server decides who uses which bay. Public hubs: connectors and a queue of
 * other drivers, modelled because the public charger data (OpenStreetMap in this area) has no
 * live state (EXT-OCM-02, estimated).
 */

type ChargeData = Extract<Cmd, { type: 'charge' }>['data'];

export interface HubInfo {
  chargerId: string;
  connectors: number | null;
}

interface Hub {
  chargerId: string;
  connectors: number;
  /** Sessions of other drivers: end times (sim ms). */
  others: number[];
  fleet: Set<string>;
  waiting: number; // other drivers waiting
}

export class ChargePoints {
  readonly bays: { n: number; hw: 'ok' | 'fault'; repairAt: number | null; plugged: string | null }[];
  private hubs = new Map<string, Hub>();

  constructor(
    hubs: HubInfo[],
    private readonly rand: () => number,
    now: number,
  ) {
    this.bays = Array.from({ length: SIM.bayCount }, (_, i) => ({ n: i + 1, hw: 'ok' as const, repairAt: null, plugged: null }));
    // One bay starts with a hardware fault, repaired after 6–12 h.
    const faulty = this.bays[Math.floor(rand() * SIM.bayCount)]!;
    const [lo, hi] = SIM.bayFaultRepairH;
    Object.assign(faulty, { hw: 'fault', repairAt: now + (lo + (hi - lo) * rand()) * 3_600_000 });
    this.setHubs(hubs);
  }

  setHubs(list: HubInfo[]): void {
    const next = new Map<string, Hub>();
    for (const h of list) {
      const prev = this.hubs.get(h.chargerId);
      next.set(h.chargerId, prev ?? { chargerId: h.chargerId, connectors: h.connectors ?? SIM.hubConnectorsWhenUnknown, others: [], fleet: new Set(), waiting: 0 });
    }
    this.hubs = next;
  }

  /** Plugs a van in; false if no connector is free (the van queues). */
  plug(c: ChargeData, van: string): boolean {
    if (c.where === 'bay') {
      const bay = this.bays.find((b) => b.n === c.bayN);
      if (!bay || bay.hw === 'fault' || (bay.plugged && bay.plugged !== van)) return false;
      bay.plugged = van;
      return true;
    }
    const hub = c.chargerId ? this.hubs.get(c.chargerId) : undefined;
    if (!hub) return false;
    if (hub.fleet.has(van)) return true;
    if (hub.others.length + hub.fleet.size >= hub.connectors) return false;
    hub.fleet.add(van);
    return true;
  }

  unplug(c: ChargeData, van: string): void {
    if (c.where === 'bay') {
      const bay = this.bays.find((b) => b.n === c.bayN);
      if (bay?.plugged === van) bay.plugged = null;
    } else if (c.chargerId) this.hubs.get(c.chargerId)?.fleet.delete(van);
  }

  /** Other drivers arrive (Poisson), wait, charge and leave. */
  tick(dtS: number, now: number): void {
    for (const b of this.bays) {
      if (b.hw === 'fault' && b.repairAt !== null && now >= b.repairAt) Object.assign(b, { hw: 'ok', repairAt: null });
    }
    const hour = localHour(new Date(now));
    const perHour = hour >= 7 && hour < 22 ? SIM.hubArrivalsPerHourDay : SIM.hubArrivalsPerHourNight;
    for (const hub of this.hubs.values()) {
      hub.others = hub.others.filter((end) => end > now);
      const lambda = (perHour * hub.connectors * dtS) / 3600;
      if (this.rand() < lambda) hub.waiting++;
      while (hub.waiting > 0 && hub.others.length + hub.fleet.size < hub.connectors) {
        hub.waiting--;
        const [lo, hi] = SIM.hubSessionMin;
        hub.others.push(now + (lo + (hi - lo) * this.rand()) * 60_000);
      }
      hub.waiting = Math.min(hub.waiting, 6);
    }
  }

  snapshot(now: number): SimChargers {
    return {
      v: 1,
      t: now,
      bays: this.bays.map((b) => ({ n: b.n, hw: b.hw, plugged: b.plugged })),
      hubs: [...this.hubs.values()].map((h) => ({
        chargerId: h.chargerId,
        connectors: h.connectors,
        free: Math.max(0, h.connectors - h.others.length - h.fleet.size),
        queue: h.waiting,
      })),
    };
  }
}
