import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { Link } from 'react-router-dom';
import { api } from '../lib/api';
import { clockText, int } from '../lib/format';
import { useSession } from '../lib/session';
import { connectSocket, useConnected, useOnReconnect, useSocketEvent } from '../lib/socket';
import { Bell } from '../command/Bell';
import { MapCard, type Critical, type Filter, type Reroute } from '../command/MapCard';
import { Queue } from '../command/Queue';
import type { AttentionCard, Charger, Counts, DriverRoute, MapLayers, MapMeta, Position, Summary } from '../command/types';
import { IconSun } from '../shell/icons';
import '../command/command.css';

/**
 * Command (Main.dc.html; screenshots 02–05; design-lock §3.2): the live map, the needs-attention
 * queue and the KPI row, all from live data. Demo mode (CLAUDE.md §4, no visible UI): the page tells
 * the server it opened (the once-per-sign-in auto-inject), and Shift + O injects the overheat fault
 * on the van selected on the map (default EV-07).
 */

function useNow(ms: number): number {
  const [now, setNow] = useState(Date.now());
  useEffect(() => {
    const t = setInterval(() => setNow(Date.now()), ms);
    return () => clearInterval(t);
  }, [ms]);
  return now;
}

function Kpi({ label, children, to }: { label: string; children: React.ReactNode; to?: string }) {
  const inner = (
    <>
      <div style={{ fontSize: 12, color: '#646A75' }}>{label}</div>
      <div style={{ display: 'flex', flexWrap: 'wrap', alignItems: 'baseline', gap: 8, marginTop: 4 }}>{children}</div>
    </>
  );
  return to
    ? <Link className="card" to={to} style={{ padding: '14px 16px', textDecoration: 'none', color: 'inherit' }}>{inner}</Link>
    : <div className="card" style={{ padding: '14px 16px' }}>{inner}</div>;
}

const big = { fontSize: 24, fontWeight: 500 } as const;
const note = { fontSize: 12, color: '#646A75' } as const;
const dash = <span className="mono" style={{ ...big, color: '#9AA0A8' }}>—</span>;

export function Command() {
  const { me } = useSession();
  const zone = me?.org.timeZone ?? 'Asia/Kolkata';
  const connected = useConnected();
  const now = useNow(1000);
  const [ticked, setTicked] = useState(false);
  useEffect(() => { const t = setTimeout(() => setTicked(true), 0); return () => clearTimeout(t); }, []);

  const [meta, setMeta] = useState<MapMeta | null>(null);
  const [zoom, setZoom] = useState(0);
  const layerCache = useRef(new Map<number, MapLayers>());
  const [layers, setLayers] = useState<MapLayers | null>(null);
  const [positions, setPositions] = useState<Position[]>([]);
  const [inUse, setInUse] = useState<string[]>([]);
  const [chargers, setChargers] = useState<Charger[]>([]);
  const [summary, setSummary] = useState<Summary | null>(null);
  const [counts, setCounts] = useState<Counts | null>(null);
  const [cards, setCards] = useState<AttentionCard[] | null>(null);
  const [cardsFailed, setCardsFailed] = useState(false);
  const [routes, setRoutes] = useState<Record<string, DriverRoute['route']>>({});
  const [filter, setFilter] = useState<Filter>('all');
  const [selected, setSelected] = useState('EV-07');
  const [autopilot, setAutopilot] = useState<boolean | null>(me?.org.autopilot ?? null);
  const [autoBusy, setAutoBusy] = useState(false);

  useEffect(() => { if (me) setAutopilot((a) => a ?? me.org.autopilot); }, [me]);

  // ---- snapshot (on load and on every reconnect, design-lock §8.3) ----
  const loadCards = useCallback(() => {
    api<AttentionCard[]>('/incidents/attention').then((c) => { setCards(c); setCardsFailed(false); }, () => setCardsFailed(true));
  }, []);
  const loadSummary = useCallback(() => {
    api<Summary>('/fleet/summary').then((s) => { setSummary(s); setCounts(s.counts); }, () => undefined);
  }, []);
  const loadChargers = useCallback(() => { api<Charger[]>('/chargers').then(setChargers, () => undefined); }, []);
  // The roads the vans are using, drawn at the default zoom where side streets are left out.
  const loadInUse = useCallback(() => { api<{ paths: string[] }>('/map/in-use').then((r) => setInUse(r.paths), () => undefined); }, []);
  const loadAll = useCallback(() => {
    api<MapMeta>('/map/meta').then(setMeta, () => undefined);
    loadCards();
    loadSummary();
    loadChargers();
    loadInUse();
  }, [loadCards, loadSummary, loadChargers, loadInUse]);
  useEffect(loadAll, [loadAll]);
  useOnReconnect(loadAll);

  useEffect(() => {
    const hit = layerCache.current.get(zoom);
    if (hit) { setLayers(hit); return; }
    let live = true;
    api<MapLayers>(`/map/layers?zoom=${zoom}`).then((l) => { layerCache.current.set(zoom, l); if (live) setLayers(l); }, () => undefined);
    return () => { live = false; };
  }, [zoom]);

  useEffect(() => {
    const a = setInterval(loadCards, 15_000); // live temperatures and ages on the cards
    const b = setInterval(loadSummary, 15_000);
    const c = setInterval(loadChargers, 30_000);
    const d = setInterval(loadInUse, 15_000);
    return () => { clearInterval(a); clearInterval(b); clearInterval(c); clearInterval(d); };
  }, [loadCards, loadSummary, loadChargers, loadInUse]);

  // ---- live events ----
  useSocketEvent<Position[]>('fleet:positions', setPositions);
  useSocketEvent<Counts>('fleet:counts', setCounts);
  useSocketEvent<{ enabled: boolean }>('org:autopilot', (p) => setAutopilot(p.enabled));
  const reloadSoon = useRef(0);
  const cardsChanged = useCallback(() => {
    clearTimeout(reloadSoon.current);
    reloadSoon.current = window.setTimeout(loadCards, 250);
  }, [loadCards]);
  useSocketEvent('incident:upsert', cardsChanged);
  useSocketEvent('incident:closed', cardsChanged);

  // Demo mode: the auto-inject check runs once per sign-in on the server (EXT-DEMO-01).
  useEffect(() => { connectSocket().emit('command:opened', {}); }, []);
  useEffect(() => {
    if (!me?.org.demoMode) return;
    const onKey = (e: KeyboardEvent) => {
      if (!e.shiftKey || e.ctrlKey || e.metaKey || e.altKey || e.key.toLowerCase() !== 'o') return;
      const t = e.target as HTMLElement | null;
      if (t && (t.isContentEditable || ['INPUT', 'TEXTAREA', 'SELECT'].includes(t.tagName))) return;
      e.preventDefault();
      void api('/demo/inject', { method: 'POST', body: { vanCode: selected } }).catch(() => undefined); // no visible UI by design
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [me?.org.demoMode, selected]);

  // Reroute lines: the real road path of each van on its way to a charger (GET /driver/state, read-only).
  const routing = useMemo(() => (cards ?? []).filter((c) => c.reroute && !c.reroute.arrivedAt).map((c) => c.vanId), [cards]);
  const routingKey = routing.join(',');
  useEffect(() => {
    if (!routing.length) { setRoutes({}); return; }
    let live = true;
    const load = () => Promise.all(routing.map((v) => api<DriverRoute>(`/driver/state?van=${encodeURIComponent(v)}`).then((d) => [v, d.route] as const, () => [v, null] as const)))
      .then((pairs) => { if (live) setRoutes(Object.fromEntries(pairs)); });
    void load();
    const t = setInterval(load, 5000);
    return () => { live = false; clearInterval(t); };
  }, [routingKey]); // eslint-disable-line react-hooks/exhaustive-deps

  const reroutes: Reroute[] = (cards ?? []).flatMap((c) => {
    const r = routes[c.vanId];
    if (!c.reroute || c.reroute.arrivedAt || !r) return [];
    return [{ vanId: c.vanId, paths: r.paths, target: { name: c.reroute.name, x: r.target.x, y: r.target.y, free: c.reroute.free } }];
  });
  const critical: Critical[] = (cards ?? []).filter((c) => c.severity === 'critical').map((c) => {
    const tp = c.live?.tp ?? (typeof c.facts?.caughtC === 'number' ? c.facts.caughtC : null);
    return { vanId: c.vanId, tag: tp !== null ? `${c.vanId} · ${tp.toFixed(1)}°C` : c.vanId };
  });

  const toggleAutopilot = async () => {
    if (autopilot === null) return;
    setAutoBusy(true);
    try {
      const r = await api<{ enabled: boolean }>('/org/autopilot', { method: 'PUT', body: { enabled: !autopilot } });
      setAutopilot(r.enabled);
    } catch {
      // the button keeps its state; the server is the source of truth
    } finally {
      setAutoBusy(false);
    }
  };

  const k = summary?.kpis;
  const fleetSize = counts?.all ?? k?.fleetSize;
  const autoOn = autopilot === true;

  return (
    <>
      <header style={{ display: 'flex', flexWrap: 'wrap', alignItems: 'center', justifyContent: 'space-between', gap: 12 }}>
        <div>
          <h1 style={{ margin: 0, fontSize: 22, fontWeight: 600, letterSpacing: -0.3 }}>Command</h1>
          <div style={{ fontSize: 13, color: '#646A75', marginTop: 2 }}>Live view of {fleetSize ?? '—'} vehicles · Noida–Ghaziabad · demo data</div>
        </div>
        <div style={{ display: 'flex', flexWrap: 'wrap', alignItems: 'center', gap: 10 }}>
          <span data-testid="live-pill" style={{ display: 'inline-flex', alignItems: 'center', gap: 8, height: 32, padding: '0 12px', borderRadius: 999, background: '#FFFFFF', border: '1px solid #E6E3DB', fontSize: 13 }}>
            <svg width="8" height="8" viewBox="0 0 8 8" aria-hidden="true">
              <circle cx="4" cy="4" r="4" fill={connected ? '#13795B' : '#9AA0A8'}>{connected && <animate attributeName="opacity" values="1;.35;1" dur="1.6s" repeatCount="indefinite" />}</circle>
            </svg>
            {connected ? 'Live' : 'Reconnecting'} <span className="mono" style={{ color: '#646A75' }}>{ticked ? clockText(now, zone) : '--:--:--'}</span>
          </span>
          <button
            type="button" className="gf-touch" aria-pressed={autoOn} disabled={autopilot === null || autoBusy} onClick={() => void toggleAutopilot()}
            style={{ display: 'inline-flex', alignItems: 'center', gap: 8, height: 40, padding: '0 14px', borderRadius: 9, fontSize: 13, fontWeight: 500, cursor: 'pointer', ...(autoOn ? { background: '#EEF1FE', color: '#1B39C2', border: '1px solid #C9D3FA' } : { background: '#FFFFFF', color: '#4A505A', border: '1px solid #D5D1C6' }) }}
          >
            <IconSun size={16} />{autoOn ? 'Autopilot on' : 'Autopilot off'}
          </button>
          <Bell />
        </div>
      </header>

      <div style={{ display: 'flex', flexWrap: 'wrap', gap: 16, alignItems: 'stretch' }}>
        <MapCard
          meta={meta} layers={layers} inUse={inUse} positions={positions} chargers={chargers} counts={counts}
          filter={filter} onFilter={setFilter} zoom={zoom} onZoom={setZoom}
          critical={critical} reroutes={reroutes} selected={selected} onSelect={setSelected}
        />
        <Queue cards={cards} failed={cardsFailed} onRetry={loadCards} onChanged={loadCards} />
      </div>

      <section aria-label="Today" style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(200px, 1fr))', gap: 12 }}>
        <Kpi label="On the road">
          {k ? <span className="mono" style={big}>{k.onRoad}<span style={{ color: '#9AA0A8' }}>/{k.fleetSize}</span></span> : dash}
          {k && <span style={note}>{k.charging} charging · {k.atDepot} at depot</span>}
        </Kpi>
        <Kpi label="Fleet charge">
          {k?.fleetSocPct != null ? <span className="mono" style={big}>{Math.round(k.fleetSocPct)}%</span> : dash}
          {k?.rangeKm != null && <span style={note}>≈ {int(k.rangeKm)} km range left</span>}
        </Kpi>
        <Kpi label="Deliveries">
          {k ? <span className="mono" style={big}>{k.drops.done}<span style={{ color: '#9AA0A8' }}>/{k.drops.total}</span></span> : dash}
          {k?.drops.onTimePct != null && <span style={{ fontSize: 12, color: '#13795B' }}>{Math.round(k.drops.onTimePct)}% on time</span>}
        </Kpi>
        <Kpi label="CO₂ avoided today (net)" to="/sustainability">
          {k?.co2TodayKg != null ? <span className="mono" style={big}>{int(k.co2TodayKg)} kg</span> : dash}
          <span style={{ fontSize: 12, color: '#2347E6' }}>How it's counted</span>
        </Kpi>
      </section>
    </>
  );
}
