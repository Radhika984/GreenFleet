import { useEffect, useLayoutEffect, useRef, useState } from 'react';
import { Link } from 'react-router-dom';
import { api } from '../lib/api';
import { PILL } from '../shell/statusPill';
import type { VanStatus } from './types';
import { vanCardPlace } from './place';

/**
 * The card a click on a van opens on the Command map: code and plate, status, battery, pack
 * temperature, driver, and "Open vehicle". Built from existing parts: the card and shadow of the
 * notifications dropdown, the Vehicle header's plate chip and status pill, the KPI tiles' label and
 * value type, and the primary button. Values come from GET /vans/:code, refreshed every 5 s.
 */

interface VanFacts {
  code: string; plate: string; driver: { id: string; name: string } | null;
  status: VanStatus; statusText: string; stale: boolean; staleMin: number | null; socPct: number | null; packC: number | null;
}

const REFRESH_MS = 5000;
const label = { fontSize: 12, color: '#646A75' } as const;
const value = { fontSize: 15, fontWeight: 500, marginTop: 2 } as const;

interface Props {
  code: string;
  /** The van's position on the map, in px from the map card's top left. */
  at: { x: number; y: number };
  map: { w: number; h: number };
  /** The lowest the card may start: below the filter bar. */
  top: number;
}

export function VanCard({ code, at, map, top }: Props) {
  const el = useRef<HTMLDivElement>(null);
  const [box, setBox] = useState({ w: 248, h: 190 });
  const [van, setVan] = useState<VanFacts | null>(null);
  const [failed, setFailed] = useState(false);

  useEffect(() => {
    let live = true;
    setVan(null);
    setFailed(false);
    const load = () => api<VanFacts>(`/vans/${encodeURIComponent(code)}`).then(
      (v) => { if (live) { setVan(v); setFailed(false); } },
      () => { if (live) setFailed(true); },
    );
    void load();
    const t = setInterval(load, REFRESH_MS);
    return () => { live = false; clearInterval(t); };
  }, [code]);

  useLayoutEffect(() => {
    const node = el.current;
    if (!node) return;
    const measure = () => setBox({ w: node.offsetWidth, h: node.offsetHeight });
    const ro = new ResizeObserver(measure);
    ro.observe(node);
    measure();
    return () => ro.disconnect();
  }, []);

  const place = vanCardPlace(at.x, at.y, box.w, box.h, map.w, map.h, top);
  const pill = van ? (van.stale ? PILL.depot : PILL[van.status]) : null;

  return (
    <div
      ref={el} className="card" role="dialog" aria-label={`${code} details`} data-van-card={code}
      style={{
        position: 'absolute', left: place.left, top: place.top, zIndex: 5, boxSizing: 'border-box', padding: 12,
        width: place.docked ? map.w - 28 : 248, boxShadow: '0 2px 8px rgba(20,22,26,.12)', display: 'flex', flexDirection: 'column', gap: 12,
      }}
    >
      <div style={{ display: 'flex', flexWrap: 'wrap', alignItems: 'center', gap: 8 }}>
        <span style={{ fontSize: 15, fontWeight: 600 }}>{code}</span>
        {van && <span className="mono" style={{ fontSize: 12, color: '#4A505A', border: '1px solid #D5D1C6', borderRadius: 6, padding: '1px 6px', background: '#FFFFFF' }}>{van.plate}</span>}
      </div>
      {van && pill ? (
        <>
          <span data-testid="van-card-status" style={{ alignSelf: 'flex-start', display: 'inline-flex', alignItems: 'center', gap: 6, height: 26, padding: '0 10px', borderRadius: 999, background: pill[0], color: pill[1], fontSize: 12, fontWeight: 500, maxWidth: '100%', boxSizing: 'border-box' }}>
            <span style={{ width: 7, height: 7, borderRadius: '50%', background: pill[2], flex: 'none' }} />
            <span style={{ overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>{van.stale ? `No data${van.staleMin !== null ? ` ${van.staleMin} min` : ''}` : van.statusText}</span>
          </span>
          <div style={{ display: 'grid', gridTemplateColumns: '1fr 1fr', gap: 12 }}>
            <div><div style={label}>Battery</div><div className="mono" style={value} data-testid="van-card-soc">{van.socPct !== null ? `${Math.round(van.socPct)}%` : '—'}</div></div>
            <div><div style={label}>Pack temperature</div><div className="mono" style={value} data-testid="van-card-pack">{van.packC !== null ? `${van.packC.toFixed(1)}°C` : '—'}</div></div>
          </div>
          <div style={{ fontSize: 13, color: '#4A505A' }}>Driver <span style={{ color: '#14161A', fontWeight: 500 }} data-testid="van-card-driver">{van.driver?.name ?? 'none assigned'}</span></div>
        </>
      ) : (
        <div style={{ fontSize: 13, color: '#646A75' }}>{failed ? "Couldn't load this van." : 'Loading…'}</div>
      )}
      <Link className="btn pri gf-touch" to={`/vehicles/${encodeURIComponent(code)}`}>Open vehicle</Link>
    </div>
  );
}
