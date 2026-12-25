import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';
import type { Charger, Counts, MapLabel, MapLayers, MapMeta, Position, VanStatus } from './types';
import { besideX, clearShift, EDGE, hits, placeCallout, textWidth, type Box } from './place';
import { EvDefs } from '../shell/VanTop';
import { VanCard } from './VanCard';

const SANS = "'IBM Plex Sans', system-ui, sans-serif";
const MONO = "'IBM Plex Mono', ui-monospace, monospace";

/**
 * The Command map card: real OpenStreetMap layers in the
 * design's light cartographic style, "cover" framing, zoom ×1–×3.4 with clamped pan, vans
 * interpolated between the 1 Hz positions and rotated to heading, trails, chargers, the depot,
 * the reroute line and the critical van's tag. Strokes and markers keep their designed pixel size
 * at every zoom (non-scaling strokes; markers drawn in screen space).
 */

export type Filter = 'all' | 'moving' | 'charging' | 'attention';

export const VAN_COLOUR: Record<VanStatus, string> = { moving: '#14161A', charging: '#0B7C8C', depot: '#14161A', watch: '#D98A0B', critical: '#E8492F' };

/** Opacity per marker group for a filter (the Command design's renderVals). */
export function groupOpacity(f: Filter) {
  const show = (k: Filter) => (f === 'all' || f === k ? 1 : 0.15);
  return { moving: show('moving'), charging: show('charging'), attention: f === 'all' || f === 'attention' || f === 'moving' ? 1 : 0.15, route: f === 'charging' ? 0.15 : 1, depot: f === 'all' ? 1 : 0.15 };
}

export interface Critical { vanId: string; tag: string }
export interface Reroute { vanId: string; paths: [number, number][][]; target: { name: string; x: number; y: number; free: number | null } }

interface Props {
  meta: MapMeta | null;
  layers: MapLayers | null;
  /** Roads in use (GET /map/in-use): drawn at the default zoom only, where side streets are not. */
  inUse?: string[];
  positions: Position[];
  chargers: Charger[];
  counts: Counts | null;
  filter: Filter;
  onFilter: (f: Filter) => void;
  zoom: number;
  onZoom: (z: number) => void;
  critical: Critical[];
  reroutes: Reroute[];
  selected: string;
  onSelect: (id: string) => void;
}

interface Anim { fx: number; fy: number; fh: number; tx: number; ty: number; th: number; t0: number; trail: [number, number][]; status: VanStatus; stale: boolean }

const ANIM_MS = 1000;
const TRAIL_PX = 60;
const ease = (t: number) => Math.min(1, Math.max(0, t));

function at(a: Anim, now: number): { x: number; y: number; h: number } {
  const k = ease((now - a.t0) / ANIM_MS);
  let dh = ((a.th - a.fh + 540) % 360) - 180; // shortest turn
  if (Math.abs(dh) > 170 && Math.hypot(a.tx - a.fx, a.ty - a.fy) < 1) dh = 0; // no spin when parked
  return { x: a.fx + (a.tx - a.fx) * k, y: a.fy + (a.ty - a.fy) * k, h: a.fh + dh * k };
}

const BOLT = 'M1.5 -7 -5 2h4.5l-1 6 6.5-9H.5l1-6Z';
const NSS = { vectorEffect: 'non-scaling-stroke' } as const;

/**
 * Labels as designed (11/600, uppercase, letter-spacing 2.4): the river and OSM places (road names are
 * the Driver map's), ≤ 18 characters, overlaps dropped by priority with a gap that keeps the
 * design's sparse density.
 */
function placeLabels(labels: MapLabel[], w2s: (x: number, y: number) => [number, number], cw: number, ch: number, overlays: Box[] = []) {
  // Design density (the Command design: 4 places and the river on the map): wide gaps, at most 6 places,
  // and nothing under the overlays (filters on top, legend and attribution at the bottom).
  const GAP = 56;
  const MAX_PLACES = 6;
  let places = 0;
  const prio = (k: string) => (k === 'river' ? 0 : 1);
  const boxes: { x0: number; y0: number; x1: number; y1: number }[] = [];
  const out: { key: string; x: number; y: number; text: string; angle: number; river: boolean; edge: boolean; box: Box }[] = [];
  for (const l of [...labels].filter((x) => x.kind !== 'road').sort((a, b) => prio(a.kind) - prio(b.kind))) {
    const text = l.text.toUpperCase();
    if (text.length > 18) continue;
    let [x, y] = w2s(l.x, l.y);
    // A label just outside the area (Raj Nagar, north) is drawn at the edge it lies beyond.
    const edge = l.y < 0;
    if (edge) y = Math.max(y, w2s(0, 0)[1] + 18, 84); // below the filter bar
    const w = text.length * 9.3;
    const river = l.kind === 'river';
    const box = river ? { x0: x - 8, y0: y - w, x1: x + 8, y1: y } : { x0: x - 4, y0: y - 13, x1: x + w + 4, y1: y + 4 };
    if (box.x0 < 8 || box.x1 > cw - 8 || box.y0 < 70 || box.y1 > ch - 60) continue;
    if (!river && places >= MAX_PLACES) continue;
    if (overlays.some((o) => hits(box, o))) continue; // not under the zoom buttons on a phone

    if (boxes.some((b) => b.x0 - GAP < box.x1 && box.x0 < b.x1 + GAP && b.y0 - GAP < box.y1 && box.y0 < b.y1 + GAP)) continue;
    boxes.push(box);
    if (!river) places++;
    out.push({ key: `${l.kind}:${l.text}`, x, y, text, angle: l.angle, river, edge, box });
  }
  return out;
}

export function MapCard(p: Props) {
  const card = useRef<HTMLElement>(null);
  const [size, setSize] = useState({ w: 800, h: 560 });
  const [overlays, setOverlays] = useState<Box[]>([]);
  const [center, setCenter] = useState<{ x: number; y: number } | null>(null);
  const anims = useRef(new Map<string, Anim>());
  const [, setFrame] = useState(0);
  const drag = useRef<{ x: number; y: number; cx: number; cy: number; moved: boolean } | null>(null);
  // The van card: opened by a click on a van, closed by a click anywhere else (not a pan) or Escape.
  // The selection (Shift + O's van) stays when it closes.
  const [cardVan, setCardVan] = useState<string | null>(null);
  const openCard = (id: string) => { p.onSelect(id); setCardVan(id); };
  useEffect(() => {
    if (!cardVan) return;
    let down: { x: number; y: number } | null = null;
    const onDown = (e: PointerEvent) => { down = { x: e.clientX, y: e.clientY }; };
    const onClick = (e: MouseEvent) => {
      const t = e.target as Element | null;
      if (t?.closest('[data-van-card], [data-van]')) return;
      if (down && Math.hypot(e.clientX - down.x, e.clientY - down.y) >= 4) return; // the end of a pan
      setCardVan(null);
    };
    const onKey = (e: KeyboardEvent) => { if (e.key === 'Escape') setCardVan(null); };
    document.addEventListener('pointerdown', onDown, true);
    document.addEventListener('click', onClick);
    document.addEventListener('keydown', onKey);
    return () => {
      document.removeEventListener('pointerdown', onDown, true);
      document.removeEventListener('click', onClick);
      document.removeEventListener('keydown', onKey);
    };
  }, [cardVan]);

  useLayoutEffect(() => {
    const el = card.current;
    if (!el) return;
    // The card's size, and where its overlays (filters, zoom, legend, attribution) cover the map.
    const measure = () => {
      setSize({ w: el.clientWidth, h: el.clientHeight });
      const c = el.getBoundingClientRect();
      setOverlays([...el.querySelectorAll('[data-map-overlay]')].map((o) => {
        const r = o.getBoundingClientRect();
        return { x0: r.left - c.left - 4, y0: r.top - c.top - 4, x1: r.right - c.left + 4, y1: r.bottom - c.top + 4 };
      }));
    };
    const ro = new ResizeObserver(measure);
    ro.observe(el);
    el.querySelectorAll('[data-map-overlay]').forEach((o) => ro.observe(o));
    measure();
    return () => ro.disconnect();
  }, []);

  // Interpolation: each 1 Hz position becomes the target of a 1 s move from where the van is drawn now.
  useEffect(() => {
    const now = performance.now();
    const seen = new Set<string>();
    for (const v of p.positions) {
      seen.add(v.id);
      const a = anims.current.get(v.id);
      if (!a) {
        anims.current.set(v.id, { fx: v.x, fy: v.y, fh: v.hdg, tx: v.x, ty: v.y, th: v.hdg, t0: now, trail: [[v.x, v.y]], status: v.status, stale: v.stale });
        continue;
      }
      const cur = at(a, now);
      const jump = Math.hypot(v.x - cur.x, v.y - cur.y) > 2000; // a van moved by the server (depot move): no glide across the map
      a.fx = jump ? v.x : cur.x; a.fy = jump ? v.y : cur.y; a.fh = cur.h;
      a.tx = v.x; a.ty = v.y; a.th = v.hdg; a.t0 = now; a.status = v.status; a.stale = v.stale;
      const last = a.trail[a.trail.length - 1];
      if (jump) a.trail = [];
      if (!last || Math.hypot(last[0] - v.x, last[1] - v.y) > 1) a.trail.push([v.x, v.y]);
      if (a.trail.length > 40) a.trail.splice(0, a.trail.length - 40);
    }
    for (const id of [...anims.current.keys()]) if (!seen.has(id)) anims.current.delete(id);
  }, [p.positions]);

  useEffect(() => {
    let raf = 0;
    let last = 0;
    const loop = (t: number) => {
      if (t - last > 33) { last = t; setFrame((n) => (n + 1) % 1_000_000); }
      raf = requestAnimationFrame(loop);
    };
    raf = requestAnimationFrame(loop);
    return () => cancelAnimationFrame(raf);
  }, []);

  const W = p.meta?.size.w ?? 1;
  const H = p.meta?.size.h ?? 1;
  const factors = useMemo(() => (p.meta?.zooms ?? []).map((z) => z.factor ?? 1), [p.meta]);
  const factor = factors[p.zoom] ?? 1;
  const s = Math.max(size.w / W, size.h / H) * factor; // "cover" at ×1

  // The area's top edge may come down as far as the filter bar's bottom, so a
  // charger at the top of the area can sit below the bar (on a phone "cover" leaves no other room).
  const topInset = Math.max(0, ...overlays.filter((o) => o.y0 < 30).map((o) => o.y1));
  const clamp = useCallback((x: number, y: number) => {
    const hx = size.w / (2 * s);
    const hy = size.h / (2 * s);
    return { x: Math.min(Math.max(x, hx), Math.max(hx, W - hx)), y: Math.min(Math.max(y, hy - topInset / s), Math.max(hy, H - hy)) };
  }, [size, s, W, H, topInset]);

  // Until the dispatcher pans, the view is moved as little as needed for no charger or the depot to sit
  // under the map's overlays (filters, zoom, legend, attribution) or be cut by its edge: place.ts clearShift.
  const home = clamp(W / 2, H / 2);
  const auto = useMemo(() => {
    if (center || !p.chargers.length || !overlays.length) return home;
    const hx = size.w / (2 * s);
    const hy = size.h / (2 * s);
    const at = (x: number, y: number): [number, number] => [(x - home.x) * s + size.w / 2, (y - home.y) * s + size.h / 2];
    const pts = [...p.chargers.map((ch) => at(ch.x, ch.y)), ...(p.meta?.depot ? [at(p.meta.depot.x, p.meta.depot.y)] : [])];
    // Content moves by (dx, dy) when the centre moves by (−dx/s, −dy/s), within the clamp.
    const lim = {
      dx0: (home.x - Math.max(hx, W - hx)) * s, dx1: (home.x - hx) * s,
      dy0: (home.y - Math.max(hy, H - hy)) * s, dy1: (home.y - (hy - topInset / s)) * s,
    };
    const d = clearShift(pts, 17, overlays, lim, 4, { w: size.w, h: size.h }); // the depot tile is 34 px
    return clamp(home.x - d.dx / s, home.y - d.dy / s);
  }, [center, p.chargers, p.meta, overlays, size, s, W, H, topInset, home.x, home.y, clamp]); // eslint-disable-line react-hooks/exhaustive-deps

  const c = center ? clamp(center.x, center.y) : auto;
  const w2s = (x: number, y: number): [number, number] => [(x - c.x) * s + size.w / 2, (y - c.y) * s + size.h / 2];

  const onPointerDown = (e: React.PointerEvent) => {
    if (e.button !== 0) return;
    drag.current = { x: e.clientX, y: e.clientY, cx: c.x, cy: c.y, moved: false };
  };
  const onPointerMove = (e: React.PointerEvent) => {
    const d = drag.current;
    if (!d) return;
    const dx = e.clientX - d.x;
    const dy = e.clientY - d.y;
    if (!d.moved && Math.hypot(dx, dy) < 4) return;
    if (!d.moved) (e.currentTarget as Element).setPointerCapture(e.pointerId);
    d.moved = true;
    setCenter(clamp(d.cx - dx / s, d.cy - dy / s));
  };
  const onPointerUp = () => { drag.current = null; };

  const zoomTo = (z: number) => {
    setCenter(c); // zoom about the current centre
    p.onZoom(z);
  };

  const op = groupOpacity(p.filter);
  const now = performance.now();
  const L = p.layers?.layers;
  const labels = useMemo(() => (L ? placeLabels(L.labels, w2s, size.w, size.h, overlays) : []), [L, c.x, c.y, s, size.w, size.h, overlays]); // eslint-disable-line react-hooks/exhaustive-deps
  const criticalOf = new Map(p.critical.map((k) => [k.vanId, k.tag]));
  // The reroute target is the charger of that name (the route itself ends at the nearest road node).
  const targetNames = new Set(p.reroutes.map((r) => r.target.name));
  const chargerAt = (name: string) => p.chargers.find((ch) => ch.name === name);

  const vans = [...anims.current.entries()].map(([id, a]) => ({ id, a, pos: at(a, now) }));
  const group = (st: VanStatus) => (st === 'moving' ? 'moving' : st === 'charging' ? 'charging' : st === 'depot' ? 'depot' : 'attention');

  const trail = (a: Anim, pos: { x: number; y: number }) => {
    const pts: [number, number][] = [w2s(pos.x, pos.y)];
    let len = 0;
    for (let i = a.trail.length - 1; i >= 0 && len < TRAIL_PX; i--) {
      const q = w2s(a.trail[i]![0], a.trail[i]![1]);
      const prev = pts[pts.length - 1]!;
      const d = Math.hypot(q[0] - prev[0], q[1] - prev[1]);
      if (d < 0.5) continue;
      if (len + d > TRAIL_PX) {
        const k = (TRAIL_PX - len) / d;
        pts.push([prev[0] + (q[0] - prev[0]) * k, prev[1] + (q[1] - prev[1]) * k]);
        len = TRAIL_PX;
        break;
      }
      pts.push(q);
      len += d;
    }
    return pts.length > 1 ? pts.map(([x, y]) => `${x.toFixed(1)},${y.toFixed(1)}`).join(' ') : null;
  };

  const vanUse = (id: string, pos: { x: number; y: number; h: number }, colour: string, scale = 1) => {
    const [x, y] = w2s(pos.x, pos.y);
    return (
      <g key={id} transform={`translate(${x.toFixed(1)} ${y.toFixed(1)})`} style={{ cursor: 'pointer' }} data-van={id} onClick={() => openCard(id)}>
        <title>{id}</title>
        <use href="#ev" transform={`rotate(${(pos.h - 90).toFixed(1)})${scale !== 1 ? ` scale(${scale})` : ''}`} style={{ color: colour }} />
      </g>
    );
  };

  const chargerTile = (ch: Charger, target: boolean) => {
    const [x, y] = w2s(ch.x, ch.y);
    return (
      <g key={ch.id} transform={`translate(${x.toFixed(1)} ${y.toFixed(1)})`} data-charger={ch.id}>
        <title>{ch.name}</title>
        <rect x="-13" y="-13" width="26" height="26" rx="8" fill="#FFFFFF" stroke={target ? '#2347E6' : '#D5D1C6'} strokeWidth={target ? 2 : 1} />
        <path d={BOLT} fill="#0B7C8C" />
      </g>
    );
  };

  // Reroute-target labels: right-aligned on the charger's left as designed; elsewhere beside it when
  // that spot is cut by the map edge or covers a charger tile, the depot and its caption, or another
  // target label (place.ts placeCallout).
  const obstacles: Box[] = p.chargers.map((ch) => { const [x, y] = w2s(ch.x, ch.y); return { x0: x - 14, y0: y - 14, x1: x + 14, y1: y + 14 }; });
  const tiles = obstacles.length; // charger tiles first: a label skips its own tile among them
  obstacles.push(...overlays);
  if (p.meta?.depot) { const [x, y] = w2s(p.meta.depot.x, p.meta.depot.y); obstacles.push({ x0: x - 17, y0: y - 17, x1: x + 17, y1: y + 36 }); }
  // Two reroutes to the same charger share one label.
  const uniqueTargets = p.reroutes.filter((r, i) => p.reroutes.findIndex((o) => o.target.name === r.target.name) === i);
  const targetLabels = uniqueTargets.map((r) => {
    const ch = chargerAt(r.target.name);
    const [x, y] = w2s(ch?.x ?? r.target.x, ch?.y ?? r.target.y);
    const name = r.target.name.length > 24 ? `${r.target.name.slice(0, 23).trimEnd()}…` : r.target.name;
    const sub = `Reroute target${r.target.free !== null ? ` · ${r.target.free} ${r.target.free === 1 ? 'bay' : 'bays'} free` : ''}`;
    const width = Math.max(textWidth(name, `600 11px ${SANS}`, 6.4), textWidth(sub, `400 11px ${SANS}`, 5.9));
    const own = obstacles.filter((o, k) => !(k < tiles && o.x0 === x - 14 && o.y0 === y - 14)); // its own tile is the anchor
    const at = placeCallout(x, y, width, size.w, size.h, 20, 'left', own);
    obstacles.push(at.box);
    return { vanId: r.vanId, name, sub, width, lx: at.lx, ty: at.ty, left: at.lx < x, box: at.box };
  });
  // A place name under a reroute-target label gives way to it (the label is live information).
  const shownLabels = labels.filter((l) => !targetLabels.some((t) => hits(l.box, t.box)));

  const filters: [Filter, string, number | undefined][] = [
    ['all', 'All', p.counts?.all], ['moving', 'Moving', p.counts?.moving], ['charging', 'Charging', p.counts?.charging], ['attention', 'Needs attention', p.counts?.attention],
  ];
  const zmax = Math.max(0, factors.length - 1);

  return (
    <section ref={card} className="card gf-map" aria-label="Live map" style={{ flex: '999 1 560px', minWidth: 0, position: 'relative', overflow: 'hidden', minHeight: 560, background: '#EEECE5' }}>
      <svg
        role="img" aria-label="Map of vehicles in Noida and Ghaziabad"
        width={size.w} height={size.h}
        style={{ position: 'absolute', inset: 0, display: 'block', touchAction: 'none', cursor: drag.current?.moved ? 'grabbing' : 'grab' }}
        onPointerDown={onPointerDown} onPointerMove={onPointerMove} onPointerUp={onPointerUp} onPointerCancel={onPointerUp}
      >
        <EvDefs />
        <rect width={size.w} height={size.h} fill="#EEECE5" />
        {L && p.meta && (
          <g transform={`translate(${(size.w / 2 - c.x * s).toFixed(2)} ${(size.h / 2 - c.y * s).toFixed(2)}) scale(${s})`}>
            <g fill="#E6E3DA">{L.blocks.map((d, i) => <path key={i} d={d} />)}</g>
            <g fill="#DDE7D3">{L.parks.map((d, i) => <path key={i} d={d} />)}</g>
            <g fill="#C8DCE5">{L.water.map((d, i) => <path key={i} d={d} />)}</g>
            <g fill="none" stroke="#C8DCE5" strokeWidth="22" strokeLinecap="round" strokeLinejoin="round">{L.river.map((d, i) => <path key={i} d={d} style={NSS} />)}</g>
            <g fill="none" stroke="#FAF9F6" strokeWidth="3" strokeLinecap="round" strokeLinejoin="round" data-layer="minor">
              {L.minor.map((d, i) => <path key={i} d={d} style={NSS} />)}
              {p.layers?.zoom === 0 && (p.inUse ?? []).map((d, i) => <path key={`u${i}`} d={d} style={NSS} data-in-use="" />)}
            </g>
            <g fill="none" strokeLinecap="round" strokeLinejoin="round">
              <g stroke="#D9D4C7" strokeWidth="10">{L.major.map((d, i) => <path key={i} d={d} style={NSS} />)}</g>
              <g stroke="#FFFFFF" strokeWidth="7">{L.major.map((d, i) => <path key={i} d={d} style={NSS} />)}</g>
            </g>
          </g>
        )}
        <g aria-hidden="true" fontFamily="var(--sans)" fontSize="11" fontWeight="600" letterSpacing="2.4" fill="#9AA0A8">
          {shownLabels.map((l) => (
            <text key={l.key} x={l.x.toFixed(1)} y={l.y.toFixed(1)} fill={l.river ? '#7FA3B3' : undefined} transform={l.angle ? `rotate(${l.angle} ${l.x.toFixed(1)} ${l.y.toFixed(1)})` : undefined}>{l.text}</text>
          ))}
        </g>

        {p.reroutes.map((r) => (
          <g key={`route-${r.vanId}`} style={{ opacity: op.route }} data-route={r.vanId}>
            {r.paths.map((path, i) => (
              <polyline key={i} points={path.map(([x, y]) => w2s(x, y).map((n) => n.toFixed(1)).join(',')).join(' ')} fill="none" stroke="#2347E6" strokeWidth="3.5" strokeDasharray="7 6" strokeLinecap="round" strokeLinejoin="round">
                <animate attributeName="stroke-dashoffset" from="26" to="0" dur="1s" repeatCount="indefinite" />
              </polyline>
            ))}
          </g>
        ))}

        <g style={{ opacity: op.charging }}>
          {p.chargers.filter((ch) => !targetNames.has(ch.name)).map((ch) => chargerTile(ch, false))}
        </g>


        <g style={{ opacity: op.charging }}>{vans.filter((v) => group(v.a.status) === 'charging').map((v) => vanUse(v.id, v.pos, VAN_COLOUR.charging))}</g>
        <g style={{ opacity: op.depot }}>{vans.filter((v) => group(v.a.status) === 'depot').map((v) => vanUse(v.id, v.pos, VAN_COLOUR.depot))}</g>
        {/* The depot marker above the vans parked at it (design: the house glyph stays visible). */}
        {p.meta?.depot && (() => {
          const [x, y] = w2s(p.meta.depot.x, p.meta.depot.y);
          return (
            <g data-depot="" style={{ opacity: op.depot }}>
              <g transform={`translate(${x.toFixed(1)} ${y.toFixed(1)})`}><rect x="-15" y="-15" width="30" height="30" rx="8" fill="#14161A" /><path d="M-8 7V-1L0 -7l8 6v8z" fill="#FFFFFF" /><rect x="-3" y="1" width="6" height="6" fill="#14161A" /></g>
              <text x={x.toFixed(1)} y={(y + 32).toFixed(1)} textAnchor="middle" fontFamily="var(--sans)" fontSize="11" fontWeight="600" fill="#4A505A">Depot</text>
            </g>
          );
        })()}
        <g style={{ opacity: op.moving }} fill="none" stroke="#14161A" strokeWidth="2.5" strokeLinecap="round" strokeOpacity="0.16">
          {vans.filter((v) => group(v.a.status) === 'moving').map((v) => { const t = trail(v.a, v.pos); return t ? <polyline key={v.id} points={t} /> : null; })}
        </g>
        <g style={{ opacity: op.moving }}>{vans.filter((v) => group(v.a.status) === 'moving').map((v) => vanUse(v.id, v.pos, VAN_COLOUR.moving))}</g>
        {/* Reroute targets above the vans, so no marker covers the target tile or its label (found in review). */}
        <g style={{ opacity: op.charging }}>{p.chargers.filter((ch) => targetNames.has(ch.name)).map((ch) => chargerTile(ch, true))}</g>
        {targetLabels.map((t) => (
          <g key={`label-${t.vanId}`} aria-hidden="true" data-target-label={t.vanId} fontFamily="var(--sans)" fontSize="11" fill="#4A505A" style={{ opacity: op.charging }}>
            <text x={(t.left ? t.lx + t.width : t.lx).toFixed(1)} y={(t.ty - 8).toFixed(1)} fontWeight="600" textAnchor={t.left ? 'end' : 'start'}>{t.name}</text>
            <text x={(t.left ? t.lx + t.width : t.lx).toFixed(1)} y={(t.ty + 6).toFixed(1)} fill="#2347E6" textAnchor={t.left ? 'end' : 'start'}>{t.sub}</text>
          </g>
        ))}
        <g style={{ opacity: op.attention }}>
          {vans.filter((v) => group(v.a.status) === 'attention' && !criticalOf.has(v.id)).map((v) => vanUse(v.id, v.pos, VAN_COLOUR[v.a.status]))}
          {vans.filter((v) => criticalOf.has(v.id)).map((v) => {
            const [x, y] = w2s(v.pos.x, v.pos.y);
            const tag = criticalOf.get(v.id)!;
            // The dark tag sits on the van's right as designed; on its left, or slid along the map, at an edge.
            const tagW = Math.round(16 + textWidth(tag, `400 11px ${MONO}`, 6.6));
            const rx = besideX(x, tagW, size.w, 14, 'right') - x;
            const ry = Math.max(EDGE - y, Math.min(-12, size.h - EDGE - 24 - y));
            return (
              <g key={v.id} transform={`translate(${x.toFixed(1)} ${y.toFixed(1)})`} data-van={v.id} data-critical="" style={{ cursor: 'pointer' }} onClick={() => openCard(v.id)}>
                <title>{v.id}</title>
                <circle r="10" fill="none" stroke="#E8492F" strokeWidth="2"><animate attributeName="r" values="10;30" dur="1.8s" repeatCount="indefinite" /><animate attributeName="opacity" values="0.9;0" dur="1.8s" repeatCount="indefinite" /></circle>
                <use href="#ev" transform={`rotate(${(v.pos.h - 90).toFixed(1)}) scale(1.3)`} style={{ color: VAN_COLOUR.critical }} />
                <rect x={rx.toFixed(1)} y={ry.toFixed(1)} width={tagW} height="24" rx="6" fill="#14161A" data-tag="" />
                <text x={(rx + 8).toFixed(1)} y={(ry + 16).toFixed(1)} fontFamily="var(--mono)" fontSize="11" fill="#FFFFFF">{tag}</text>
              </g>
            );
          })}
        </g>
      </svg>

      <div style={{ position: 'absolute', top: 14, left: 14, right: 14, display: 'flex', flexWrap: 'wrap', justifyContent: 'space-between', gap: 8, pointerEvents: 'none' }}>
        <div role="group" aria-label="Filter vehicles" className="gf-map-filters" data-map-overlay="" style={{ display: 'flex', flexWrap: 'wrap', gap: 2, padding: 3, background: '#FFFFFF', border: '1px solid #E6E3DB', borderRadius: 11, boxShadow: '0 2px 8px rgba(20,22,26,.08)', pointerEvents: 'auto' }}>
          {filters.map(([k, label, n]) => {
            const on = p.filter === k;
            return (
              <button key={k} type="button" aria-pressed={on} onClick={() => p.onFilter(k)} style={{ height: 34, padding: '0 12px', borderRadius: 8, border: 0, fontSize: 13, fontWeight: 500, display: 'inline-flex', alignItems: 'center', gap: 6, background: on ? '#14161A' : 'transparent', color: on ? '#FFFFFF' : '#4A505A' }}>
                {label} <span className="mono" style={{ color: on ? '#C9CDD4' : '#646A75' }}>{n ?? '—'}</span>
              </button>
            );
          })}
        </div>
        <div data-map-overlay="" style={{ display: 'flex', gap: 6, pointerEvents: 'auto' }}>
          <button type="button" className="btn gf-touch" aria-label="Zoom in" disabled={p.zoom >= zmax} onClick={() => zoomTo(Math.min(zmax, p.zoom + 1))} style={{ width: 40, padding: 0, boxShadow: '0 2px 8px rgba(20,22,26,.08)' }}><svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" aria-hidden="true"><path d="M12 5v14M5 12h14" /></svg></button>
          <button type="button" className="btn gf-touch" aria-label="Zoom out" disabled={p.zoom <= 0} onClick={() => zoomTo(Math.max(0, p.zoom - 1))} style={{ width: 40, padding: 0, boxShadow: '0 2px 8px rgba(20,22,26,.08)' }}><svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" aria-hidden="true"><path d="M5 12h14" /></svg></button>
        </div>
      </div>
      <div className="gf-map-legend" data-map-overlay="" style={{ position: 'absolute', left: 14, bottom: 14, display: 'flex', flexWrap: 'wrap', alignItems: 'center', gap: 14, padding: '8px 12px', background: '#FFFFFF', border: '1px solid #E6E3DB', borderRadius: 10, fontSize: 12, color: '#4A505A' }}>
        {([['Moving', '#14161A'], ['Charging', '#0B7C8C'], ['Watch', '#D98A0B'], ['Critical', '#E8492F']] as const).map(([label, colour]) => (
          <span key={label} style={{ display: 'flex', alignItems: 'center', gap: 6 }}><svg width="22" height="14" viewBox="-12 -7.5 24 15" aria-hidden="true" style={{ color: colour }}><use href="#ev" /></svg>{label}</span>
        ))}
        <span style={{ display: 'flex', alignItems: 'center', gap: 6 }}><svg width="18" height="4" viewBox="0 0 18 4" aria-hidden="true"><path d="M0 2h18" stroke="#2347E6" strokeWidth="3" strokeDasharray="5 3" /></svg>Reroute</span>
      </div>
      {cardVan && (() => {
        const v = vans.find((x) => x.id === cardVan);
        if (!v) return null;
        const [x, y] = w2s(v.pos.x, v.pos.y);
        return <VanCard code={cardVan} at={{ x, y }} map={size} top={topInset + 8} />;
      })()}
      <div className="gf-map-attr" data-map-overlay="" style={{ position: 'absolute', right: 14, bottom: 14, fontSize: 11, color: '#646A75', background: 'rgba(255,255,255,.85)', padding: '3px 8px', borderRadius: 6 }}>{p.meta?.attribution ?? '© OpenStreetMap contributors'} · demo data</div>
    </section>
  );
}
