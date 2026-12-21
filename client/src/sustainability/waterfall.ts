/** The Sustainability waterfall of 18 (560 × 220): its scale adapts to the data and keeps 3 ticks. */

export const BASE = 190;
/** Between two ticks; the design's 4 t. */
const TICK_PX = 60;
/** The tallest stack: the first bar's label still fits above it. */
const MAX_PX = 160;

/** The smallest of 1, 2, 4, 5 × 10ⁿ that keeps `total` inside the drawing. */
export function tickStep(total: number): number {
  const min = (Math.max(total, 1e-6) * TICK_PX) / MAX_PX;
  const p = 10 ** Math.floor(Math.log10(min));
  // A hair of tolerance, so a value exactly on a step is not pushed to the next one by rounding.
  for (const m of [1, 2, 4, 5, 10]) if (m * p >= min * (1 - 1e-9)) return Number((m * p).toPrecision(3));
  return 10 * p;
}

export interface Waterfall {
  zero: number;
  ticks: { y: number; label: string }[];
  diesel: { y: number; h: number };
  grid: { y: number; h: number };
  net: { y: number; h: number; labelY: number; negative: boolean };
}

/** Diesel up from zero, grid emissions down from its top, and what is left. A negative net hangs below zero. */
export function waterfall(dieselT: number, gridT: number, netT: number): Waterfall {
  const below = Math.max(0, -netT);
  const step = tickStep(Math.max(dieselT + below, gridT));
  const px = TICK_PX / step;
  const zero = BASE - below * px;
  const r = (n: number) => Math.round(n * 10) / 10;
  const top = zero - dieselT * px;
  const dp = Math.max(0, -Math.floor(Math.log10(step) + 1e-9));
  return {
    zero: r(zero),
    ticks: [0, 1, 2].map((i) => ({ y: r(zero - i * TICK_PX), label: `${i === 0 ? 0 : (i * step).toFixed(dp)} t` })).filter((t) => t.y >= 4),
    diesel: { y: r(top), h: r(dieselT * px) },
    grid: { y: r(top), h: r(gridT * px) },
    net: netT >= 0 ? { y: r(zero - netT * px), h: r(netT * px), labelY: r(zero - netT * px - 10), negative: false } : { y: r(zero), h: r(below * px), labelY: r(zero - 10), negative: true },
  };
}

/** Days in an average month (365.25 / 12): a year-to-date scenario is shown per month. */
export const MONTH_DAYS = 365.25 / 12;
/** The period's net per month: the month tabs are one month already, year to date is averaged. */
export const perMonth = (kg: number, period: string, days: number): number => (period === 'ytd' && days > 0 ? (kg / days) * MONTH_DAYS : kg);

/** "1.48", "−0.20": a real minus sign, never "−0.00". */
export function tonnes(t: number): string {
  const s = Math.abs(t).toFixed(2);
  return t < 0 && s !== '0.00' ? `−${s}` : s;
}
