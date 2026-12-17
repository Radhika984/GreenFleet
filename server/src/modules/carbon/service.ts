import {
  carbonOf, demoTimeNote, dieselKgPerKm, factors, localDay, methodCards, roundHalfEven, scorecard, type MethodCard, type Scorecard,
} from '@greenfleet/shared';
import type { Clock } from '../../core/clock.js';
import type { Ingest } from '../telemetry/ingest.js';
import { FleetDaily } from '../telemetry/model.js';

/**
 * Module ⑨ (FR-04): net carbon for the Sustainability periods, the scenario inputs, the scorecard
 * and today's figure for the Command KPI (EXT-CMD-13).
 *
 * Sources: `fleetDaily` (the seeded 13-month history, flagged seeded, and the live days the
 * ingest writes) for past days, and the ingest's live totals for today. km and kWh are summed
 * first and the carbon is computed once from the sums (shared/carbon.ts: C5 all-in kWh/km, cited
 * factors, every kWh grid electricity; negative stays negative; half-even rounding).
 */

export type Period = 'month' | 'last' | 'ytd';

const MONTHS = ['January', 'February', 'March', 'April', 'May', 'June', 'July', 'August', 'September', 'October', 'November', 'December'];

export interface Totals {
  km: number;
  /** Battery energy used for those km (all-in), kWh. */
  kwh: number;
  kwhCharged: number;
  /** Of kwhCharged, charged in the 09:00–16:00 tariff window (grid energy, cheaper). */
  kwhOffPeak: number;
  idlePct: number | null;
  vans: number;
  days: number;
  seededDays: number;
}

export interface CarbonPeriod {
  period: Period;
  from: string;
  to: string;
  /** Subtitle label, e.g. "November 2026". */
  label: string;
  /** Hero caption, e.g. "Net CO₂ avoided this month". */
  heroLabel: string;
  km: number;
  vans: number;
  dieselT: number;
  gridT: number;
  netT: number;
  /** Scenario inputs (EXT-SUS-03): the client moves the sliders with shared/scenarioNetKg. */
  scenario: { km: number; dieselKgPerKm: number; evKgPerKm: number };
  scorecard: Scorecard | null;
  factors: MethodCard[];
  /** Lines inside the "How we count it" card, below the factor cards (demo time, DEMO_MODE only). */
  methodNotes: string[];
  days: number;
  seededDays: number;
}

const r1 = (n: number) => Math.round(n * 10) / 10;

export class CarbonService {
  /** `demoPace`: DEMO_MODE's pacing of injected incident vans (module ⑪), declared in the methodology. */
  constructor(private readonly d: { clock: Clock; ingest: Pick<Ingest, 'vans'>; demoPace?: number }) {}

  /** The org-local date range of a period, today included where it applies. */
  range(period: Period): { from: string; to: string; label: string; heroLabel: string } {
    const today = localDay(this.d.clock.now());
    const [y, m] = today.split('-').map(Number) as [number, number];
    if (period === 'month') return { from: `${today.slice(0, 7)}-01`, to: today, label: `${MONTHS[m - 1]} ${y}`, heroLabel: 'Net CO₂ avoided this month' };
    if (period === 'last') {
      const ly = m === 1 ? y - 1 : y;
      const lm = m === 1 ? 12 : m - 1;
      const last = new Date(Date.UTC(ly, lm, 0)).getUTCDate();
      const mm = String(lm).padStart(2, '0');
      return { from: `${ly}-${mm}-01`, to: `${ly}-${mm}-${String(last).padStart(2, '0')}`, label: `${MONTHS[lm - 1]} ${ly}`, heroLabel: 'Net CO₂ avoided last month' };
    }
    return { from: `${y}-01-01`, to: today, label: `${y} to date`, heroLabel: 'Net CO₂ avoided this year' };
  }

  /** Today so far, from the ingest's live per-van totals. */
  todayTotals(): Totals {
    const today = localDay(this.d.clock.now());
    const t: Totals = { km: 0, kwh: 0, kwhCharged: 0, kwhOffPeak: 0, idlePct: null, vans: 0, days: 1, seededDays: 0 };
    let idleMin = 0;
    let routeMin = 0;
    for (const l of this.d.ingest.vans.values()) {
      if (l.day.d !== today) continue;
      t.km += l.day.km;
      t.kwh += l.day.kwhDriven;
      t.kwhCharged += l.day.kwhCharged;
      t.kwhOffPeak += l.day.kwhOffPeak;
      idleMin += l.day.idleMin;
      routeMin += l.day.routeMin;
      if (l.day.km > 0 || l.day.kwhCharged > 0) t.vans++;
    }
    t.idlePct = routeMin > 0 ? (idleMin / routeMin) * 100 : null;
    return t;
  }

  /** Sums over a date range: past days from fleetDaily, today from the live totals. */
  async totals(from: string, to: string): Promise<Totals> {
    const today = localDay(this.d.clock.now());
    const rows = await FleetDaily.find({ d: { $gte: from, $lte: to < today ? to : this.prev(today) } }).lean();
    const t: Totals = { km: 0, kwh: 0, kwhCharged: 0, kwhOffPeak: 0, idlePct: null, vans: 0, days: 0, seededDays: 0 };
    let idleSum = 0;
    let idleDays = 0;
    for (const r of rows) {
      t.km += r.km;
      t.kwh += r.kwhDriven;
      t.kwhCharged += r.kwhCharged;
      t.kwhOffPeak += r.kwhOffPeak;
      t.vans = Math.max(t.vans, r.vans);
      t.days++;
      if (r.seeded) t.seededDays++;
      if (r.km > 0) {
        idleSum += r.idlePct;
        idleDays++;
      }
    }
    if (from <= today && today <= to) {
      const live = this.todayTotals();
      if (live.km > 0 || live.kwhCharged > 0) {
        t.km += live.km;
        t.kwh += live.kwh;
        t.kwhCharged += live.kwhCharged;
        t.kwhOffPeak += live.kwhOffPeak;
        t.vans = Math.max(t.vans, live.vans);
        t.days++;
        if (live.idlePct !== null && live.km > 0) {
          idleSum += live.idlePct;
          idleDays++;
        }
      }
    }
    t.idlePct = idleDays > 0 ? idleSum / idleDays : null;
    return t;
  }

  private prev(day: string): string {
    return new Date(Date.parse(`${day}T00:00:00Z`) - 86_400_000).toISOString().slice(0, 10);
  }

  /** GET /carbon?period= (EXT-SUS-01…05, EXT-CO2-01…04). */
  async period(period: Period): Promise<CarbonPeriod> {
    const r = this.range(period);
    const t = await this.totals(r.from, r.to);
    const c = carbonOf(t.km, t.kwh);
    const t2 = (kg: number) => roundHalfEven(kg / 1000, 2);
    return {
      period, from: r.from, to: r.to, label: r.label, heroLabel: r.heroLabel,
      km: Math.round(t.km), vans: t.vans,
      dieselT: t2(c.dieselKg), gridT: t2(c.gridKg), netT: t2(c.netKg),
      scenario: { km: t.km, dieselKgPerKm: dieselKgPerKm(), evKgPerKm: t.km > 0 ? c.gridKg / t.km : 0 },
      // No km, no scorecard: an empty period must not score "100 for energy per km".
      scorecard:
        t.km > 0
          ? scorecard({
              kwhPerKm: t.kwh / t.km,
              offPeakShare: t.kwhCharged > 0 ? t.kwhOffPeak / t.kwhCharged : 0,
              cleanShare: factors.depotCleanShare.value,
              idlePct: t.idlePct ?? 0,
            })
          : null,
      factors: methodCards(),
      // Lines inside the "How we count it" card below the factor cards: demo time in demo mode only.
      methodNotes: this.d.demoPace ? [demoTimeNote(this.d.demoPace)] : [],
      days: t.days, seededDays: t.seededDays,
    };
  }

  /** Command's "CO₂ avoided today" (EXT-CMD-13): today's net, kg (negative stays negative). */
  today(): { km: number; kwh: number; dieselKg: number; gridKg: number; netKg: number } {
    const t = this.todayTotals();
    const c = carbonOf(t.km, t.kwh);
    return { km: r1(t.km), kwh: roundHalfEven(t.kwh, 2), dieselKg: roundHalfEven(c.dieselKg, 1), gridKg: roundHalfEven(c.gridKg, 1), netKg: roundHalfEven(c.netKg, 1) };
  }
}
