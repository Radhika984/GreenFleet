/**
 * Predicted maintenance (EXT-VEH-05, docs/data-api.md §7). Every constant is an assumption
 * and is labelled so in the UI and the methodology.
 */
export const MAINT = {
  coolingWindowDays: 30,
  coolingNowEvents: 3,
  coolingSoonEvents: 2,
  tyreRotationKm: 10_000,
  brakePadLifeKm: 30_000,
  /** Equivalent wear: +50 % per stop per km above 1, −40 % at full regenerative braking. */
  brakeStopFactor: 0.5,
  brakeRegenFactor: 0.4,
  serviceKm: 15_000,
  serviceMonths: 6,
} as const;

export interface MaintenanceInput {
  now: Date;
  odoKm: number;
  /** Mean km per day over the last 14 days (0 if the van did not drive). */
  kmPerDay14: number;
  lastTyreRotationKm: number | null;
  lastServiceAt: Date | null;
  lastServiceKm: number | null;
  inServiceSince: Date;
  /** Heat events in the last 30 days: heat detections/incidents and self-resolved "battery warm" episodes. */
  heatEvents: { at: Date; type: 'heat_event' | 'battery_warm' }[];
  /** Stops per km (deliveries) over the last 14 days. */
  stopsPerKm: number;
  /** Share of braking energy recovered by regeneration, 0–1. The simulator does not model regen: 0. */
  regenShare: number;
}

export type Urgency = 'now' | 'soon' | 'later';

export interface MaintenanceItem {
  key: 'cooling' | 'tyres' | 'brakes' | 'service';
  urgency: Urgency;
  /** Days until due (0 = now), or null when it cannot be estimated. */
  dueDays: number | null;
  /** Kilometres until due, when the rule is distance based. */
  kmLeft: number | null;
  facts: Record<string, number | string | null>;
}

const DAY = 86_400_000;
const urgencyFor = (days: number | null): Urgency => (days === null ? 'later' : days <= 0 ? 'now' : days <= 14 ? 'soon' : 'later');
const daysFor = (km: number, perDay: number) => (km <= 0 ? 0 : perDay > 0 ? Math.ceil(km / perDay) : null);

function addMonths(d: Date, months: number): Date {
  const x = new Date(d);
  x.setUTCMonth(x.getUTCMonth() + months);
  return x;
}

export function predictMaintenance(i: MaintenanceInput): { items: MaintenanceItem[]; next: MaintenanceItem | null } {
  const items: MaintenanceItem[] = [];

  // (1) Battery cooling check: recurring heat events in 30 days.
  const since = i.now.getTime() - MAINT.coolingWindowDays * DAY;
  const recent = i.heatEvents.filter((e) => e.at.getTime() >= since).sort((a, b) => a.at.getTime() - b.at.getTime());
  if (recent.length >= MAINT.coolingSoonEvents) {
    const now = recent.length >= MAINT.coolingNowEvents;
    items.push({
      key: 'cooling', urgency: now ? 'now' : 'soon', dueDays: now ? 0 : 7, kmLeft: null,
      facts: { events: recent.length, windowDays: MAINT.coolingWindowDays, lastAt: recent[recent.length - 1]!.at.toISOString(), lastType: recent[recent.length - 1]!.type },
    });
  }

  // (2) Tyre rotation every 10,000 km.
  const tyreBase = i.lastTyreRotationKm ?? 0;
  const tyreLeft = Math.round(MAINT.tyreRotationKm - (i.odoKm - tyreBase));
  const tyreDays = daysFor(tyreLeft, i.kmPerDay14);
  items.push({ key: 'tyres', urgency: urgencyFor(tyreDays), dueDays: tyreDays, kmLeft: Math.max(0, tyreLeft), facts: { everyKm: MAINT.tyreRotationKm, kmPerDay: Math.round(i.kmPerDay14 * 10) / 10 } });

  // (3) Brake pads: equivalent wear km against a 30,000 km life. Without a pad-change record,
  // pads are taken to be replaced each time they reach their life (wear counts from new).
  const factor = (1 + MAINT.brakeStopFactor * Math.max(0, i.stopsPerKm - 1)) * (1 - MAINT.brakeRegenFactor * Math.min(1, Math.max(0, i.regenShare)));
  const eqKm = i.odoKm * factor;
  const used = eqKm % MAINT.brakePadLifeKm;
  const brakeLeftKm = Math.round((MAINT.brakePadLifeKm - used) / factor);
  const brakeDays = daysFor(brakeLeftKm, i.kmPerDay14);
  items.push({
    key: 'brakes', urgency: urgencyFor(brakeDays), dueDays: brakeDays, kmLeft: brakeLeftKm,
    facts: { lifeKm: MAINT.brakePadLifeKm, wearFactor: Math.round(factor * 1000) / 1000, stopsPerKm: Math.round(i.stopsPerKm * 100) / 100, regenShare: i.regenShare },
  });

  // (4) Scheduled service: every 15,000 km or 6 months, whichever comes first.
  const svcKmBase = i.lastServiceKm ?? 0;
  const svcKmLeft = Math.round(MAINT.serviceKm - (i.odoKm - svcKmBase));
  const svcDate = addMonths(i.lastServiceAt ?? i.inServiceSince, MAINT.serviceMonths);
  const byDate = Math.max(0, Math.ceil((svcDate.getTime() - i.now.getTime()) / DAY));
  const byKm = daysFor(svcKmLeft, i.kmPerDay14);
  const svcDays = byKm === null ? byDate : Math.min(byDate, byKm);
  items.push({ key: 'service', urgency: urgencyFor(svcDays), dueDays: svcDays, kmLeft: Math.max(0, svcKmLeft), facts: { everyKm: MAINT.serviceKm, everyMonths: MAINT.serviceMonths, dueBy: byKm !== null && byKm < byDate ? 'distance' : 'date' } });

  // Next service = the earliest item.
  const dated = items.filter((x) => x.dueDays !== null);
  const next = dated.length ? dated.reduce((a, b) => (b.dueDays! < a.dueDays! ? b : a)) : null;
  return { items, next };
}
