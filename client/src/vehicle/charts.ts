/** Geometry of the two Vehicle charts (Vehicle.dc.html): the design's frames, fed with real data. */

export interface HealthMonth { month: string; sohPct: number; fleetMedianPct: number | null }

const r1 = (n: number) => Math.round(n * 10) / 10;

/** Battery health: viewBox 420 × 120, x 40–420, 100 % at y 12, the lowest line (90 % or less) at y 110. */
export function healthChart(months: HealthMonth[]) {
  const vals = months.flatMap((m) => (m.fleetMedianPct === null ? [m.sohPct] : [m.sohPct, m.fleetMedianPct]));
  const lo = Math.min(90, Math.floor(Math.min(...vals, 90) / 5) * 5);
  const y = (v: number) => r1(12 + ((100 - Math.min(100, v)) / (100 - lo)) * 98);
  const x = (i: number) => r1(40 + (months.length > 1 ? (i / (months.length - 1)) * 380 : 0));
  const step = 100 - lo > 20 ? 10 : 5;
  const ticks: number[] = [];
  for (let v = 100; v >= lo; v -= step) ticks.push(v);
  const at = Math.min(months.length - 1, Math.round((months.length - 1) * 0.72));
  const m = months[at];
  return {
    lo, ticks, y,
    van: months.map((d, i) => `${x(i)},${y(d.sohPct)}`).join(' '),
    median: months.flatMap((d, i) => (d.fleetMedianPct === null ? [] : [`${x(i)},${y(d.fleetMedianPct)}`])).join(' '),
    /** "fleet median" sits just above the higher of the two lines, so neither runs through it. */
    label: m && m.fleetMedianPct !== null ? { x: Math.min(x(at), 360), y: r1(Math.min(y(m.sohPct), y(m.fleetMedianPct)) - 6) } : null,
  };
}

const MIN = 60_000;
const HOUR = 60 * MIN;

/** Battery temperature today: viewBox 640 × 140, x 40–620, 45° at y 24 and 31° at y 120 unless the data needs more. */
export function tempChart(points: [number, number][], band: { lo: number; hi: number } | null) {
  const temps = points.map(([, v]) => v);
  if (band) temps.push(band.lo, band.hi);
  const lo = Math.floor(Math.min(31, ...temps));
  const hi = Math.ceil(Math.max(45, ...temps));
  const y = (v: number) => r1(120 - ((v - lo) / (hi - lo)) * 96);
  const first = points[0]?.[0] ?? 0;
  const last = points[points.length - 1]?.[0] ?? first;
  const from = Math.floor(first / (HOUR / 2)) * (HOUR / 2); // half hours: IST is offset by one
  const to = Math.max(last + 15 * MIN, from + HOUR);
  const x = (t: number) => r1(40 + ((t - from) / (to - from)) * 580);
  const spanH = (to - from) / HOUR;
  const every = (spanH > 14 ? 4 : spanH > 5 ? 2 : spanH > 2 ? 1 : 0.5) * HOUR;
  const labels: { t: number; x: number }[] = [];
  for (let t = from; t < to && x(t) <= 600; t += every) labels.push({ t, x: x(t) });
  // The line breaks where the van sent nothing for more than 10 minutes, instead of bridging it.
  const lines: string[] = [];
  let run: string[] = [];
  points.forEach(([t, v], i) => {
    if (i > 0 && t - points[i - 1]![0] > 10 * MIN) {
      lines.push(run.join(' '));
      run = [];
    }
    run.push(`${x(t)},${y(v)}`);
  });
  if (run.length) lines.push(run.join(' '));
  return { lo, hi, mid: Math.round((lo + hi) / 2), y, labels, lines, last: points.length ? { x: x(last), y: y(points[points.length - 1]![1]) } : null };
}

/** The module heat-map fills (design-lock §3.5): green below 40 °C, amber to 43, red from 43. */
export const moduleFill = (c: number): string => (c >= 43 ? '#D83F26' : c >= 40 ? '#B07E22' : '#2F7D68');
