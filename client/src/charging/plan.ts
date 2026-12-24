import { clockText } from '../lib/format';

/** One session of GET /charging/plan. */
export interface PlanRow { vanCode: string; start: string; end: string; kind: 'depot' | 'hub' | 'urgent'; label: string; status: string; movable: boolean }

/** The timeline of 16: 06 to 22 h. */
export const FROM_H = 6;
export const TO_H = 22;
export const HOURS = [6, 9, 12, 15, 18, 21];
export const pct = (h: number): number => ((h - FROM_H) / (TO_H - FROM_H)) * 100;

const dayNumber = (at: number, zone: string) => Date.parse(new Intl.DateTimeFormat('en-CA', { timeZone: zone }).format(new Date(at))) / 86_400_000;

/** Hours since today's midnight in the org time zone: 9.5 at 09:30, above 24 tomorrow, below 0 yesterday. */
export function hourOf(at: string | number, now: number, zone: string): number {
  const t = new Date(at).getTime();
  const [h, m, s] = clockText(t, zone).split(':').map(Number) as [number, number, number];
  return (dayNumber(t, zone) - dayNumber(now, zone)) * 24 + h + m / 60 + s / 3600;
}

export interface Bar { key: string; left: number; width: number; kind: PlanRow['kind']; label: string; title: string }
export interface VanPlan {
  code: string;
  bars: Bar[];
  /** A van whose sessions all lie outside 06–22 h: said in words at that edge, never dropped. */
  outside: { side: 'left' | 'right'; text: string } | null;
}

/**
 * The plan's sessions as one row per van, bars cut at 06 and 22 h. `order` keeps the rows in place
 * when Smart scheduling moves the bars (16 → 17 slides them); new vans come after, by start time.
 */
export function vanPlans(rows: PlanRow[], now: number, zone: string, order: string[] = []): VanPlan[] {
  const byVan = new Map<string, PlanRow[]>();
  for (const r of [...rows].sort((a, b) => a.start.localeCompare(b.start))) byVan.set(r.vanCode, [...(byVan.get(r.vanCode) ?? []), r]);
  const codes = [...order.filter((c) => byVan.has(c)), ...[...byVan.keys()].filter((c) => !order.includes(c))];
  return codes.map((code) => {
    const sessions = byVan.get(code)!;
    const time = (at: string) => clockText(at, zone).slice(0, 5);
    const text = (r: PlanRow) => `${time(r.start)}–${time(r.end)} · ${r.label}`;
    const bars: Bar[] = [];
    let outside: VanPlan['outside'] = null;
    sessions.forEach((r, i) => {
      const a = hourOf(r.start, now, zone);
      const b = hourOf(r.end, now, zone);
      if (b <= FROM_H || a >= TO_H) {
        outside ??= { side: b <= FROM_H ? 'left' : 'right', text: text(r) };
        return;
      }
      const left = pct(Math.max(a, FROM_H));
      bars.push({ key: `${code}-${i}`, left, width: pct(Math.min(b, TO_H)) - left, kind: r.kind, label: r.label, title: text(r) });
    });
    return { code, bars, outside: bars.length ? null : outside };
  });
}

/**
 * The label a bar shows: the longest of the whole label, its first part or its last part ("Sahibabad ·
 * heat" → "Sahibabad" → "heat") that fits whole, with the bar's 6 px padding each side; otherwise none.
 * No label is ever cut ("Ba", "Sahibabad · he": visual reviews of 22 and 24 Dec 2026); the bar's title
 * still has the whole session.
 */
export function fitLabel(label: string, barPx: number, widthOf: (text: string) => number): string | null {
  const parts = label.split(' · ');
  const tries = parts.length > 1 ? [label, parts[0]!, parts[parts.length - 1]!] : [label];
  return tries.find((t) => widthOf(t) + 12 <= barPx) ?? null;
}
