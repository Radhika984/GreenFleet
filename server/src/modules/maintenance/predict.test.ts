import { describe, expect, it } from 'vitest';
import { MAINT, predictMaintenance, type MaintenanceInput } from './predict.js';

const now = new Date('2026-12-09T09:00:00Z');
const day = (n: number) => new Date(now.getTime() - n * 86_400_000);
const base: MaintenanceInput = {
  now, odoKm: 48_420, kmPerDay14: 1580 / 12, lastTyreRotationKm: 40_000, lastServiceAt: day(60), lastServiceKm: 45_000,
  inServiceSince: new Date('2025-03-01'), heatEvents: [], stopsPerKm: 0.25, regenShare: 0,
};
const item = (r: ReturnType<typeof predictMaintenance>, key: string) => r.items.find((i) => i.key === key);

describe('predicted maintenance (EXT-VEH-05)', () => {
  it('battery cooling check: 3 heat events in 30 days → now, 2 → soon, older ones ignored', () => {
    const three = predictMaintenance({ ...base, heatEvents: [{ at: day(0), type: 'heat_event' }, { at: day(12), type: 'battery_warm' }, { at: day(25), type: 'battery_warm' }, { at: day(40), type: 'heat_event' }] });
    expect(item(three, 'cooling')).toMatchObject({ urgency: 'now', dueDays: 0, facts: { events: 3 } });
    const two = predictMaintenance({ ...base, heatEvents: [{ at: day(1), type: 'battery_warm' }, { at: day(29), type: 'battery_warm' }] });
    expect(item(two, 'cooling')).toMatchObject({ urgency: 'soon' });
    expect(item(predictMaintenance({ ...base, heatEvents: [{ at: day(3), type: 'heat_event' }] }), 'cooling')).toBeUndefined();
  });

  it('tyre rotation every 10,000 km: the design example, 1,580 km to go in 12 days', () => {
    const t = item(predictMaintenance(base), 'tyres')!;
    expect(t.kmLeft).toBe(1580);
    expect(t.dueDays).toBe(12);
    expect(t.urgency).toBe('soon');
  });

  it('brake pads: equivalent wear km against a 30,000 km life', () => {
    // 0.25 stops/km (≤ 1) and no regen → factor 1; 48,420 km → 18,420 used of the second set.
    const b = item(predictMaintenance(base), 'brakes')!;
    expect(b.facts.wearFactor).toBe(1);
    expect(b.kmLeft).toBe(MAINT.brakePadLifeKm - 18_420);
    // 3 stops/km → ×2 wear; full regen → ×0.6.
    const busy = item(predictMaintenance({ ...base, odoKm: 10_000, stopsPerKm: 3, regenShare: 1 }), 'brakes')!;
    expect(busy.facts.wearFactor).toBeCloseTo(1.2, 9);
    expect(busy.kmLeft).toBe(Math.round((30_000 - 12_000) / 1.2));
  });

  it('scheduled service every 15,000 km or 6 months, and next service is the earliest item', () => {
    const r = predictMaintenance(base);
    const s = item(r, 'service')!;
    expect(s.kmLeft).toBe(11_580);
    // 11,580 km at ~131.7 km/day is 88 days, before the 6-month date (~122 days away).
    expect(s.facts.dueBy).toBe('distance');
    expect(s.dueDays).toBe(88);
    expect(r.next!.key).toBe('tyres');
    const parked = predictMaintenance({ ...base, kmPerDay14: 0 });
    expect(item(parked, 'tyres')!.dueDays).toBeNull();
    expect(parked.next!.key).toBe('service');
  });
});
