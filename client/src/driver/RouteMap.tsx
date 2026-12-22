import { useEffect, useMemo, useRef, useState } from 'react';
import { besideX, overlaps, textWidth } from '../command/place';
import type { MapLayers, VanStatus } from '../command/types';
import { api } from '../lib/api';
import { EvDefs } from '../shell/VanTop';
import { ahead, fitRoute, glide, toScreen, zoomFor, type Frame, type Pt } from './frame';

/**
 * The Driver map (Driver.dc.html; design-lock §7.3): the van, its real route and its target on the
 * real roads, north up. It re-fits as the route changes and follows the van between the 1 Hz positions.
 */

export interface Place { x: number; y: number; hdg: number; status: VanStatus }
export interface Target { kind: 'hub' | 'depot' | 'drop'; name: string; label: string; x: number; y: number }

const COLOUR: Record<VanStatus, string> = { moving: '#14161A', charging: '#0B7C8C', depot: '#14161A', watch: '#D98A0B', critical: '#E8492F' };
const NSS = { vectorEffect: 'non-scaling-stroke' } as const;
const H = 270;
const SANS = "'IBM Plex Sans', system-ui, sans-serif";

export function RouteMap({ van, path, target }: { van: Place | null; path: Pt[] | null; target: Target | null }) {
  const box = useRef<SVGSVGElement>(null);
  const [w, setW] = useState(358);
  const [layers, setLayers] = useState<MapLayers | null>(null);
  const frame = useRef<Frame | null>(null);
  const drawn = useRef<{ from: Place; to: Place; t0: number } | null>(null);
  const [, setTick] = useState(0);

  useEffect(() => {
    const el = box.current?.parentElement;
    if (!el) return;
    const ro = new ResizeObserver(() => setW(el.clientWidth));
    ro.observe(el);
    return () => ro.disconnect();
  }, []);

  const at = (now: number): Place | null => {
    const d = drawn.current;
    if (!d) return null;
    const k = Math.min(1, (now - d.t0) / 1000);
    const turn = ((d.to.hdg - d.from.hdg + 540) % 360) - 180;
    return { ...d.to, x: d.from.x + (d.to.x - d.from.x) * k, y: d.from.y + (d.to.y - d.from.y) * k, hdg: d.from.hdg + turn * k };
  };
  useEffect(() => {
    if (!van) return;
    const now = performance.now();
    const cur = at(now);
    const jump = !cur || Math.hypot(cur.x - van.x, cur.y - van.y) > 2000;
    drawn.current = { from: jump ? van : cur, to: van, t0: now };
  }, [van?.x, van?.y, van?.hdg, van?.status]); // eslint-disable-line react-hooks/exhaustive-deps

  const wanted = useMemo<Frame | null>(() => {
    const pts: Pt[] = [...(path && van ? ahead(path, van.x, van.y) : path ?? []), ...(van ? [[van.x, van.y] as Pt] : []), ...(target ? [[target.x, target.y] as Pt] : [])];
    return pts.length ? fitRoute(pts, w, H) : null;
  }, [path, target, van, w]);
  const want = useRef(wanted);
  want.current = wanted;

  useEffect(() => {
    let raf = 0;
    let last = 0;
    const still = window.matchMedia('(prefers-reduced-motion: reduce)').matches;
    const loop = (t: number) => {
      if (t - last > 33) {
        last = t;
        if (want.current) frame.current = frame.current && !still ? glide(frame.current, want.current, 0.12) : want.current;
        setTick((n) => (n + 1) % 1_000_000);
      }
      raf = requestAnimationFrame(loop);
    };
    raf = requestAnimationFrame(loop);
    return () => cancelAnimationFrame(raf);
  }, []);

  const zoom = wanted ? zoomFor(wanted.s) : null;
  useEffect(() => {
    if (zoom === null) return;
    let live = true;
    api<MapLayers>(`/map/layers?zoom=${zoom}`).then((l) => { if (live) setLayers(l); }, () => undefined); // the last streets stay
    return () => { live = false; };
  }, [zoom]);
  const L = layers?.layers;
  const streets = useMemo(() => L && (
    <>
      <g fill="#E6E3DA">{L.blocks.map((d, i) => <path key={i} d={d} />)}</g>
      <g fill="#DDE7D3">{L.parks.map((d, i) => <path key={i} d={d} />)}</g>
      <g fill="#C8DCE5">{L.water.map((d, i) => <path key={i} d={d} />)}</g>
      <g fill="none" strokeLinecap="round" strokeLinejoin="round">
        <g stroke="#C8DCE5" strokeWidth="22">{L.river.map((d, i) => <path key={i} d={d} style={NSS} />)}</g>
        <g stroke="#FAF9F6" strokeWidth="4">{L.minor.map((d, i) => <path key={i} d={d} style={NSS} />)}</g>
        <g stroke="#D9D4C7" strokeWidth="12">{L.major.map((d, i) => <path key={i} d={d} style={NSS} />)}</g>
        <g stroke="#FFFFFF" strokeWidth="9">{L.major.map((d, i) => <path key={i} d={d} style={NSS} />)}</g>
      </g>
    </>
  ), [L]);

  const f = frame.current ?? wanted;
  // The drawn frame has reached the wanted one (the glide after a new route is over): screenshots wait for it.
  const settled = !!f && !!wanted && Math.abs(f.s / wanted.s - 1) < 0.01 && Math.hypot(f.x - wanted.x, f.y - wanted.y) * wanted.s < 2;
  const pos = at(performance.now()) ?? van;
  const p = (x: number, y: number) => toScreen(f!, w, H, x, y);
  const line = f && path && pos ? ahead(path, pos.x, pos.y).map(([x, y]) => p(x, y).map((n) => n.toFixed(1)).join(',')).join(' ') : null;

  // Up to two road names in view, clear of the turn box, the ETA pill, the van and the target.
  const names = f && L
    ? L.labels.filter((l) => l.kind === 'road').map((l) => ({ ...l, s: p(l.x, l.y), len: textWidth(l.text, `400 10px ${SANS}`, 5.5) + l.text.length * 1.5 }))
      .filter(({ s: [x, y], len, angle, text }) => {
        const [dx, dy] = [Math.cos((angle * Math.PI) / 180) * len, Math.sin((angle * Math.PI) / 180) * len];
        const clear = (q: Pt | null) => !q || [0, 0.5, 1].every((k) => Math.hypot(x + dx * k - q[0], y + dy * k - q[1]) > 34);
        const inside = [[x, y], [x + dx, y + dy]].every(([a, b]) => a! > 10 && a! < w - 10 && b! > 82 && b! < H - 46);
        return text.length <= 24 && inside && clear(pos && p(pos.x, pos.y)) && clear(target && p(target.x, target.y));
      }).slice(0, 2)
    : [];

  return (
    <svg ref={box} className="map" width={w} height={H} viewBox={`0 0 ${w} ${H}`} role="img" aria-label={target ? `Route from your position to ${target.name}` : 'Your position'} data-settled={settled ? '' : undefined}>
      <EvDefs />
      <rect width={w} height={H} fill="#EEECE5" />
      {f && <g transform={`translate(${(w / 2 - f.x * f.s).toFixed(2)} ${(H / 2 - f.y * f.s).toFixed(2)}) scale(${f.s})`}>{streets}</g>}
      <g aria-hidden="true" fontFamily="var(--sans)" fontSize="10" letterSpacing="1.5" fill="#9AA0A8">
        {names.map((l) => <text key={`${l.text}:${l.x}`} x={l.s[0].toFixed(1)} y={(l.s[1] + 3).toFixed(1)} transform={l.angle ? `rotate(${l.angle} ${l.s[0].toFixed(1)} ${l.s[1].toFixed(1)})` : undefined}>{l.text}</text>)}
      </g>
      {line && <polyline data-testid="route" points={line} fill="none" stroke="#2347E6" strokeWidth="6" strokeLinecap="round" strokeLinejoin="round" />}
      {f && target && <Marker target={target} at={p(target.x, target.y)} van={pos ? p(pos.x, pos.y) : null} w={w} />}
      {f && pos && <use href="#ev" data-testid="van" transform={`translate(${p(pos.x, pos.y).map((n) => n.toFixed(1)).join(' ')}) rotate(${(pos.hdg - 90).toFixed(1)}) scale(1.5)`} style={{ color: COLOUR[pos.status] }} />}
    </svg>
  );
}

function Marker({ target, at: [x, y], van, w }: { target: Target; at: Pt; van: Pt | null; w: number }) {
  const full = target.kind === 'depot' ? 'Depot' : target.name;
  const name = full.length > 24 ? `${full.slice(0, 23).trimEnd()}…` : full;
  const sub = target.label === full ? null : target.label;
  const width = Math.max(textWidth(name, `600 12px ${SANS}`, 6.9), sub ? textWidth(sub, `400 11px ${SANS}`, 5.9) : 0);
  const lx = besideX(x, width, w, 20, 'right', (l) => !!van && overlaps(l, width, van[0] - 18, 36) && overlaps(y - 15, 32, van[1] - 18, 36));
  return (
    <g>
      <g transform={`translate(${x.toFixed(1)} ${y.toFixed(1)})`}>
        {target.kind === 'drop' ? <circle r="7" fill="#FFFFFF" stroke="#2347E6" strokeWidth="3" />
          : target.kind === 'depot' ? <><rect x="-14" y="-14" width="28" height="28" rx="8" fill="#14161A" /><path d="M-8 7V-1L0 -7l8 6v8z" fill="#FFFFFF" /><rect x="-3" y="1" width="6" height="6" fill="#14161A" /></>
          : <><rect x="-14" y="-14" width="28" height="28" rx="8" fill="#FFFFFF" stroke="#2347E6" strokeWidth="2" /><path d="M1.5 -7 -5 2h4.5l-1 6 6.5-9H.5l1-6Z" fill="#0B7C8C" /></>}
      </g>
      <text x={lx.toFixed(1)} y={(y - 4).toFixed(1)} fontFamily="var(--sans)" fontSize="12" fontWeight="600" fill="#14161A">{name}</text>
      {sub && <text x={lx.toFixed(1)} y={(y + 11).toFixed(1)} fontFamily="var(--sans)" fontSize="11" fill="#2347E6">{sub}</text>}
    </g>
  );
}
