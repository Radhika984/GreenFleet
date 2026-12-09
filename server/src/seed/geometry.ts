/**
 * Hand-written geometry for the map seed (D4): Douglas–Peucker simplification, multipolygon
 * ring assembly, rectangle clipping and compact SVG path strings. No geometry library.
 * All coordinates are projected metres [x, y].
 */

export type Pt = [number, number];
export interface Box {
  x0: number;
  y0: number;
  x1: number;
  y1: number;
}

function segDist2(p: Pt, a: Pt, b: Pt): number {
  const dx = b[0] - a[0];
  const dy = b[1] - a[1];
  const len2 = dx * dx + dy * dy;
  let t = len2 === 0 ? 0 : ((p[0] - a[0]) * dx + (p[1] - a[1]) * dy) / len2;
  t = Math.max(0, Math.min(1, t));
  const ex = a[0] + t * dx - p[0];
  const ey = a[1] + t * dy - p[1];
  return ex * ex + ey * ey;
}

/** Douglas–Peucker (iterative). Keeps the first and last point. */
export function simplifyLine(points: Pt[], tol: number): Pt[] {
  if (points.length <= 2 || tol <= 0) return points.slice();
  const keep = new Uint8Array(points.length);
  keep[0] = 1;
  keep[points.length - 1] = 1;
  const tol2 = tol * tol;
  const stack: [number, number][] = [[0, points.length - 1]];
  while (stack.length) {
    const [i, j] = stack.pop()!;
    let maxD = 0;
    let idx = -1;
    for (let k = i + 1; k < j; k++) {
      const d = segDist2(points[k]!, points[i]!, points[j]!);
      if (d > maxD) {
        maxD = d;
        idx = k;
      }
    }
    if (idx >= 0 && maxD > tol2) {
      keep[idx] = 1;
      stack.push([i, idx], [idx, j]);
    }
  }
  return points.filter((_, k) => keep[k] === 1);
}

/** Simplifies a closed ring (first point not repeated at the end). */
export function simplifyRing(ring: Pt[], tol: number): Pt[] {
  if (ring.length <= 4) return ring.slice();
  // Split at the point farthest from the first, simplify both halves.
  let far = 0;
  let farD = -1;
  for (let k = 1; k < ring.length; k++) {
    const d = (ring[k]![0] - ring[0]![0]) ** 2 + (ring[k]![1] - ring[0]![1]) ** 2;
    if (d > farD) {
      farD = d;
      far = k;
    }
  }
  const a = simplifyLine(ring.slice(0, far + 1), tol);
  const b = simplifyLine([...ring.slice(far), ring[0]!], tol);
  return [...a.slice(0, -1), ...b.slice(0, -1)];
}

export function ringArea(ring: Pt[]): number {
  let s = 0;
  for (let i = 0, j = ring.length - 1; i < ring.length; j = i++) {
    s += (ring[j]![0] + ring[i]![0]) * (ring[j]![1] - ring[i]![1]);
  }
  return Math.abs(s / 2);
}

/** Drops a repeated closing point. */
export function openRing(points: Pt[]): Pt[] {
  if (points.length > 1) {
    const f = points[0]!;
    const l = points[points.length - 1]!;
    if (f[0] === l[0] && f[1] === l[1]) return points.slice(0, -1);
  }
  return points.slice();
}

/**
 * Joins way segments into closed rings by matching endpoints (OSM multipolygon members).
 * Segments that cannot be closed are dropped (incomplete relations at the bbox edge are
 * closed along a straight line only if their ends are within `closeTolM`).
 */
export function assembleRings(segments: Pt[][], closeTolM = 1): Pt[][] {
  const key = (p: Pt) => `${p[0].toFixed(2)},${p[1].toFixed(2)}`;
  const pool = segments.filter((s) => s.length >= 2).map((s) => s.slice());
  const rings: Pt[][] = [];
  while (pool.length) {
    let cur = pool.pop()!;
    let grew = true;
    while (key(cur[0]!) !== key(cur[cur.length - 1]!) && grew) {
      grew = false;
      const end = key(cur[cur.length - 1]!);
      const start = key(cur[0]!);
      for (let i = 0; i < pool.length; i++) {
        const s = pool[i]!;
        if (key(s[0]!) === end) cur = [...cur, ...s.slice(1)];
        else if (key(s[s.length - 1]!) === end) cur = [...cur, ...s.slice(0, -1).reverse()];
        else if (key(s[s.length - 1]!) === start) cur = [...s, ...cur.slice(1)];
        else if (key(s[0]!) === start) cur = [...s.slice().reverse(), ...cur.slice(1)];
        else continue;
        pool.splice(i, 1);
        grew = true;
        break;
      }
    }
    const f = cur[0]!;
    const l = cur[cur.length - 1]!;
    if (key(f) === key(l) || Math.hypot(f[0] - l[0], f[1] - l[1]) <= closeTolM) {
      const ring = openRing(cur);
      if (ring.length >= 3) rings.push(ring);
    }
  }
  return rings;
}

/** Sutherland–Hodgman clip of a ring to an axis-aligned box. */
export function clipRing(ring: Pt[], box: Box): Pt[] {
  type Edge = { inside: (p: Pt) => boolean; cut: (a: Pt, b: Pt) => Pt };
  const lerpX = (a: Pt, b: Pt, x: number): Pt => [x, a[1] + ((b[1] - a[1]) * (x - a[0])) / (b[0] - a[0])];
  const lerpY = (a: Pt, b: Pt, y: number): Pt => [a[0] + ((b[0] - a[0]) * (y - a[1])) / (b[1] - a[1]), y];
  const edges: Edge[] = [
    { inside: (p) => p[0] >= box.x0, cut: (a, b) => lerpX(a, b, box.x0) },
    { inside: (p) => p[0] <= box.x1, cut: (a, b) => lerpX(a, b, box.x1) },
    { inside: (p) => p[1] >= box.y0, cut: (a, b) => lerpY(a, b, box.y0) },
    { inside: (p) => p[1] <= box.y1, cut: (a, b) => lerpY(a, b, box.y1) },
  ];
  let out = ring;
  for (const e of edges) {
    if (out.length === 0) break;
    const input = out;
    out = [];
    for (let i = 0; i < input.length; i++) {
      const cur = input[i]!;
      const prev = input[(i + input.length - 1) % input.length]!;
      const ci = e.inside(cur);
      const pi = e.inside(prev);
      if (ci) {
        if (!pi) out.push(e.cut(prev, cur));
        out.push(cur);
      } else if (pi) out.push(e.cut(prev, cur));
    }
  }
  return out;
}

/** Clips a polyline to a box (Liang–Barsky per segment); returns the inside pieces. */
export function clipLine(line: Pt[], box: Box): Pt[][] {
  const pieces: Pt[][] = [];
  let cur: Pt[] = [];
  for (let i = 0; i + 1 < line.length; i++) {
    const a = line[i]!;
    const b = line[i + 1]!;
    const dx = b[0] - a[0];
    const dy = b[1] - a[1];
    let t0 = 0;
    let t1 = 1;
    let visible = true;
    for (const [p, q] of [
      [-dx, a[0] - box.x0],
      [dx, box.x1 - a[0]],
      [-dy, a[1] - box.y0],
      [dy, box.y1 - a[1]],
    ] as const) {
      if (p === 0) {
        if (q < 0) visible = false;
      } else {
        const r = q / p;
        if (p < 0) t0 = Math.max(t0, r);
        else t1 = Math.min(t1, r);
      }
    }
    if (!visible || t0 > t1) {
      if (cur.length >= 2) pieces.push(cur);
      cur = [];
      continue;
    }
    const pa: Pt = [a[0] + t0 * dx, a[1] + t0 * dy];
    const pb: Pt = [a[0] + t1 * dx, a[1] + t1 * dy];
    if (cur.length === 0) cur.push(pa);
    cur.push(pb);
    if (t1 < 1) {
      if (cur.length >= 2) pieces.push(cur);
      cur = [];
    }
  }
  if (cur.length >= 2) pieces.push(cur);
  return pieces;
}

/** Compact SVG path: absolute start, then relative integer steps (rounded without drift). */
export function pathData(parts: Pt[][], closed: boolean): string {
  let d = '';
  for (const part of parts) {
    if (part.length < 2) continue;
    let px = Math.round(part[0]![0]);
    let py = Math.round(part[0]![1]);
    let seg = `M${px} ${py}`;
    let steps = 0;
    for (let i = 1; i < part.length; i++) {
      const x = Math.round(part[i]![0]);
      const y = Math.round(part[i]![1]);
      if (x === px && y === py) continue;
      seg += `${steps === 0 ? 'l' : ' '}${x - px} ${y - py}`;
      px = x;
      py = y;
      steps++;
    }
    if (steps === 0) continue;
    d += seg + (closed ? 'z' : '');
  }
  return d;
}
