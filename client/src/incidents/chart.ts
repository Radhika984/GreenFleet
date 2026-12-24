/**
 * Geometry of the Incident chart (Incident.dc.html: viewBox 640 × 220, plot x 40–612, the limit at
 * y 56 and the lowest grid line at y 164). With the design's data (35–50 °C, 14:02–14:35) every
 * coordinate is the design's own; colder, hotter or shorter data stretch the same frame.
 */

export const PLOT = { left: 40, right: 612, top: 56, bottom: 164 } as const;
const MIN = 60_000;

export interface ChartData {
  points: [number, number][];
  band: { lo: number; hi: number } | null;
  limitC: number;
  forecastAt: number | null;
  /** Set when the forecast was made after an early alarm; otherwise it was made at the detection. */
  forecastMadeAt?: number;
  /** °C per minute of van time, the pack's real rate (also under demo pacing). */
  trendCPerMin?: number | null;
  /** The van's time scale when that forecast was made (30 under demo pacing). */
  forecastScale?: number;
}

export interface Scales {
  x: (t: number) => number;
  y: (c: number) => number;
  from: number;
  to: number;
  yTicks: number[];
  /** Label x positions as in the design: at the line start, the last ones moved apart. */
  xLabels: { t: number; x: number }[];
}

const clamp = (n: number, lo: number, hi: number) => Math.min(hi, Math.max(lo, n));

export function scales(c: ChartData, detectedAt: number): Scales {
  const temps = c.points.map(([, v]) => v);
  if (c.band) temps.push(c.band.lo, c.band.hi);
  const lo = Math.min(35, Math.floor(Math.min(...temps, 35) / 5) * 5);
  const max = Math.max(...temps, c.limitC);
  const hi = max > c.limitC ? Math.ceil(max / 5) * 5 : c.limitC;
  const step = hi - lo > 30 ? 10 : 5;
  const yTicks: number[] = [];
  for (let v = lo; v <= hi; v += step) if (Math.abs(v - c.limitC) >= 2) yTicks.push(v);

  const first = c.points[0]?.[0] ?? detectedAt - 30 * MIN;
  const last = c.points[c.points.length - 1]?.[0] ?? detectedAt;
  // 30 minutes before the detection, or from the first reading when the van has reported for less.
  const from = Math.min(Math.max(first, detectedAt - 30 * MIN), detectedAt - 5 * MIN);
  const to = Math.max(last, detectedAt + MIN, c.forecastAt ?? 0);
  const x = (t: number) => PLOT.left + ((clamp(t, from, to) - from) / (to - from)) * (PLOT.right - PLOT.left);
  const y = (v: number) => PLOT.bottom - ((v - lo) / (hi - lo)) * (PLOT.bottom - PLOT.top);

  const span = to - from;
  const every = (span > 20 * MIN ? 10 : span > 8 * MIN ? 5 : 2) * MIN;
  const xLabels: { t: number; x: number }[] = [];
  for (let t = from; t < to - MIN; t += every) xLabels.push({ t, x: x(t) });
  const end = PLOT.right - 18;
  const prev = xLabels[xLabels.length - 1];
  if (prev && xLabels.length > 1 && prev.x > end - 64) {
    prev.x = end - 64;
    const before = xLabels[xLabels.length - 2]!;
    if (prev.x - before.x < 44) xLabels.pop();
  }
  xLabels.push({ t: to, x: end });
  return { x, y, from, to, yTicks, xLabels };
}

/** The measured temperature at a time: between the two readings around it. */
export function tempAt(points: [number, number][], t: number): number | null {
  if (!points.length) return null;
  const i = points.findIndex(([pt]) => pt >= t);
  if (i < 0) return points[points.length - 1]![1];
  if (i === 0) return points[0]![1];
  const [t0, c0] = points[i - 1]!;
  const [t1, c1] = points[i]!;
  return t1 === t0 ? c1 : c0 + ((c1 - c0) * (t - t0)) / (t1 - t0);
}
