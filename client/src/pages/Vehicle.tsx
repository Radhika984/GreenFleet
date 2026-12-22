import { useCallback, useEffect, useRef, useState } from 'react';
import { Link, useParams, useSearchParams } from 'react-router-dom';
import { ErrBox, MessagePanel, OkStrip, useZone } from '../command/Queue';
import type { VanStatus } from '../command/types';
import { api, ApiError } from '../lib/api';
import { clockText, int } from '../lib/format';
import { connectSocket, useOnReconnect, useSocketEvent } from '../lib/socket';
import { Hero } from '../shell/Hero';
import { PinnedAxis } from '../shell/PinnedAxis';
import { healthChart, moduleFill, tempChart, type HealthMonth } from '../vehicle/charts';
import '../fleet/fleet.css';

/**
 * Vehicle (Vehicle.dc.html; screenshots 12–15; design-lock §3.5): the battery pack and live stats at
 * 1 Hz, battery health and today's temperature, predicted maintenance, today's trips, and work orders.
 */

interface Van {
  code: string; plate: string; model: string; capacityKwh: number; inServiceSince: string; driver: { id: string; name: string } | null;
  status: VanStatus; statusText: string; stale: boolean; staleMin: number | null; socPct: number | null; rangeKm: number | null; packC: number | null; modules: number[];
  band: { lo: number; hi: number } | null; odo: number | null; kmToday: number | null; sohPct: number | null; openIncident: { code: string; type: string } | null;
}
interface Live { id: string; soc: number; rangeKm: number; tp: number; mt: number[]; odo: number; kmToday: number; stale: boolean }
interface Predicted { key: string; title: string; urgent: boolean; due: string; reason: string }
interface HistoryRow { title: string; at: string; tone: string; incidentCode: string | null }
interface Trip { startedAt: string; from: string; to: string; km: number | null; kwh: number | null; kwhPerKm: number | null; drops: number; inProgress: boolean; high: boolean }
interface Draft {
  nextCode: string; task: string; workshops: { id: string; name: string }[]; slots: { id: string; label: string }[]; slotId: string | null;
  cover: { vanCode: string; drops: number; offRoadH: number } | null;
}
interface Order { code: string; task: string; workshop: string; slot: string; slotAt: string | null; status: string; createdAt: string; completedAt: string | null; sentTo: { workshop: string; at: string } | null }

type Tab = 'overview' | 'trips' | 'maintenance';
const TABS: [Tab, string][] = [['overview', 'Overview'], ['trips', 'Trips today'], ['maintenance', 'Maintenance']];
const PILL: Record<VanStatus, [string, string, string]> = {
  critical: ['#FDECE8', '#B4301A', '#E8492F'], watch: ['#FDF3E2', '#8A4D00', '#D98A0B'], moving: ['#F0F0EC', '#2A2D33', '#14161A'],
  charging: ['#E3F4F6', '#0B6874', '#0B7C8C'], depot: ['#F0F0EC', '#4A505A', '#6B717C'],
};
const h2 = { margin: 0, fontSize: 15, fontWeight: 600 } as const;
const between = { display: 'flex', justifyContent: 'space-between', alignItems: 'baseline', gap: 8 } as const;
const errText = (e: unknown) => (e instanceof ApiError ? e.message : 'Something went wrong.');
const dayText = (at: string, zone: string, opts: Intl.DateTimeFormatOptions = { day: 'numeric', month: 'short' }) => new Intl.DateTimeFormat('en-GB', { timeZone: zone, ...opts }).format(new Date(at));
/** An order's slot as a date: "Tomorrow 08:00" would be wrong a day later. The year shows only when it is not this one. */
const whenText = (at: string, zone: string) => `${dayText(at, zone, { day: 'numeric', month: 'short', ...(dateKey(at, zone).slice(0, 4) !== dateKey(new Date(), zone).slice(0, 4) ? { year: 'numeric' } : {}) })}, ${clockText(at, zone).slice(0, 5)}`;
const dateKey = (at: Date | string, zone: string) => new Intl.DateTimeFormat('en-CA', { timeZone: zone }).format(new Date(at));

/** Loads a section, again every `everyMs`; a failure shows only while there is nothing to show. */
function useLoad<T>(path: string, everyMs: number | null = null): { data: T | null; failed: boolean; reload: () => void } {
  const [data, setData] = useState<T | null>(null);
  const [failed, setFailed] = useState(false);
  const cur = useRef(path);
  cur.current = path;
  const reload = useCallback(() => {
    api<T>(path).then((d) => { if (cur.current === path) { setData(d); setFailed(false); } }, () => { if (cur.current === path) setFailed(true); });
  }, [path]);
  useEffect(() => {
    reload();
    if (!everyMs) return;
    const t = setInterval(reload, everyMs);
    return () => clearInterval(t);
  }, [reload, everyMs]);
  return { data, failed: failed && data === null, reload };
}

function Failed({ what, retry }: { what: string; retry: () => void }) {
  return (
    <div style={{ display: 'flex', flexDirection: 'column', gap: 10 }}>
      <ErrBox>Couldn't load {what}.</ErrBox>
      <button type="button" className="btn" style={{ alignSelf: 'flex-start' }} onClick={retry}>Try again</button>
    </div>
  );
}

// ---- overview -----------------------------------------------------------------------------------

function Pack({ code, modules }: { code: string; modules: number[] }) {
  const hot = modules.length ? modules.indexOf(Math.max(...modules)) : -1;
  const pos = (i: number) => ({ x: 58 + (i % 6) * 42, y: i < 6 ? 62 : 104 });
  const label = modules.length
    ? `Top view of ${code} battery pack: 12 modules from ${Math.min(...modules).toFixed(1)} to ${Math.max(...modules).toFixed(1)} degrees, hottest is module ${hot + 1}`
    : `Top view of ${code} battery pack, no readings yet`;
  return (
    <svg viewBox="0 0 430 200" width="100%" role="img" aria-label={label} style={{ display: 'block', maxWidth: 520 }}>
      {[[40, 22], [40, 170], [300, 22], [300, 170]].map(([x, y]) => <rect key={`${x}-${y}`} x={x} y={y} width="12" height="8" rx="2" fill="#0B0C0E" />)}
      <rect x="20" y="28" width="390" height="144" rx="26" fill="#1E2126" stroke="#3A3E46" strokeWidth="1.5" />
      <rect x="340" y="44" width="30" height="112" rx="10" fill="#2B3B45" />
      <path d="M322 28V172" stroke="#2A2D33" />
      <rect x="50" y="54" width="266" height="92" rx="9" fill="#15171B" stroke="#33373E" />
      {modules.map((c, i) => {
        const p = pos(i);
        return (
          <g key={i} data-module={i + 1}>
            <rect x={p.x} y={p.y} width="38" height="38" rx="5" fill={moduleFill(c)} />
            <text x={p.x + 19} y={p.y + 23} textAnchor="middle" fontFamily="var(--mono)" fontSize="10" fill="#FFFFFF">{c.toFixed(1)}</text>
          </g>
        );
      })}
      {hot >= 0 && modules[hot]! >= 43 && (
        <rect data-part="hot" x={pos(hot).x} y={pos(hot).y} width="38" height="38" rx="5" fill="none" stroke="#FF9B85" strokeWidth="2"><animate attributeName="stroke-opacity" values="1;0.2;1" dur="1.4s" repeatCount="indefinite" /></rect>
      )}
      <text x="58" y="44" fontFamily="var(--sans)" fontSize="11" fill="#A9AEB7">Battery pack · 12 modules · °C</text>
      <text x="380" y="192" textAnchor="end" fontFamily="var(--sans)" fontSize="11" fill="#8B919C">front →</text>
    </svg>
  );
}

function Stat({ label, value, sub, hot }: { label: string; value: string; sub: string; hot?: boolean }) {
  return (
    <div>
      <div style={{ fontSize: 12, color: '#A9AEB7' }}>{label}</div>
      <div className="mono" style={{ fontSize: 22, fontWeight: 500, color: hot ? '#FF9B85' : '#FFFFFF', marginTop: 2 }}>{value}</div>
      <div style={{ fontSize: 12, color: '#8B919C', marginTop: 2 }}>{sub}</div>
    </div>
  );
}

function Health({ code, soh }: { code: string; soh: number | null }) {
  const { data, failed, reload } = useLoad<{ months: HealthMonth[]; cycles: number | null }>(`/vans/${code}/health?months=13`);
  const c = data && data.months.length > 1 ? healthChart(data.months) : null;
  const median = data?.months[data.months.length - 1]?.fleetMedianPct ?? null;
  const gap = soh !== null && median !== null ? soh - median : null;
  const med = median !== null ? `median ${Math.round(median)}%` : '';
  return (
    <section className="card" style={{ padding: '16px 18px' }}>
      <div style={between}><h2 style={h2}>Battery health</h2><span style={{ fontSize: 12, color: '#646A75' }}>last 12 months</span></div>
      {failed ? <div style={{ marginTop: 10 }}><Failed what="the battery health" retry={reload} /></div> : (
        <div style={{ display: 'flex', flexWrap: 'wrap', gap: 24, alignItems: 'center', marginTop: 10 }}>
          <div style={{ flex: '0 0 auto' }}>
            <div className="mono" style={{ fontSize: 40, fontWeight: 500, letterSpacing: -1 }}>{soh !== null ? `${Math.round(soh)}%` : '—'}</div>
            <div style={{ fontSize: 12, color: '#646A75' }}>state of health · {data?.cycles != null ? int(data.cycles) : '—'} cycles</div>
            {gap !== null && (
              <div style={{ fontSize: 13, color: gap < -2 ? '#8A4D00' : '#13795B', marginTop: 6 }}>
                {gap < -2 ? `${Math.round(-gap)} points below the fleet (${med})` : gap > 2 ? `Above the fleet (${med})` : `In line with the fleet (${med})`}
              </div>
            )}
          </div>
          {c && (
            <svg viewBox="0 0 420 120" width="100%" role="img" aria-label={`State of health over the last 12 months, now ${soh !== null ? Math.round(soh) : 'unknown'} percent`} style={{ flex: '1 1 280px', minWidth: 0, display: 'block' }}>
              <g fontFamily="var(--mono)" fontSize="10" fill="#646A75">{c.ticks.map((v) => <text key={v} x="0" y={c.y(v) + 4}>{v}%</text>)}</g>
              <path d={c.ticks.map((v) => `M40 ${c.y(v)}H420`).join('')} stroke="#EFEDE7" />
              <polyline data-part="soh" points={c.van} fill="none" stroke="#14161A" strokeWidth="2" />
              <polyline data-part="median" points={c.median} fill="none" stroke="#9AA0A8" strokeWidth="1.2" strokeDasharray="4 4" />
              {c.label && <text x={c.label.x} y={c.label.y} fontFamily="var(--sans)" fontSize="10" fill="#646A75">fleet median</text>}
            </svg>
          )}
          {data && !c && <div style={{ fontSize: 13, color: '#646A75' }}>No history yet for this van.</div>}
        </div>
      )}
    </section>
  );
}

function TempToday({ code }: { code: string }) {
  const zone = useZone();
  const { data, failed, reload } = useLoad<{ points: [number, number][]; band: { lo: number; hi: number } | null; incidentCode: string | null }>(`/vans/${code}/temperature-today`, 60_000);
  useSocketEvent('incident:upsert', reload);
  useSocketEvent('incident:closed', reload);
  const c = data && data.points.length ? tempChart(data.points, data.band) : null;
  const now = data?.points[data.points.length - 1]?.[1];
  return (
    <section className="card" style={{ padding: '16px 18px' }}>
      <div style={between}><h2 style={h2}>Battery temperature today</h2>{data?.incidentCode && <Link to={`/incidents/${data.incidentCode}`} className="gf-touch" style={{ fontSize: 13 }}>See incident {data.incidentCode}</Link>}</div>
      {failed && <div style={{ marginTop: 10 }}><Failed what="today's temperatures" retry={reload} /></div>}
      {data && !c && <div style={{ fontSize: 13, color: '#646A75', marginTop: 10 }}>No readings yet today.</div>}
      {c && (
        <div className="gf-veh-chart">
          <div className="gf-pin-wrap" style={{ marginTop: 8 }}>
          <PinnedAxis viewH={140} ground="#FFFFFF">
            <g fontFamily="var(--mono)" fontSize="10" fill="#646A75">{[c.hi, c.mid, c.lo].map((v) => <text key={v} x="0" y={c.y(v) + 4}>{v}°</text>)}</g>
          </PinnedAxis>
          <svg viewBox="0 0 640 140" width="100%" role="img" aria-label={`Battery temperature today, now ${now?.toFixed(1)} degrees`} style={{ display: 'block' }}>
            <g fontFamily="var(--mono)" fontSize="10" fill="#646A75">
              {[c.hi, c.mid, c.lo].map((v) => <text key={v} x="0" y={c.y(v) + 4}>{v}°</text>)}
              {c.labels.map((l) => <text key={l.t} x={l.x} y="138">{clockText(l.t, zone).slice(0, 5)}</text>)}
            </g>
            {data!.band && <rect data-part="band" x="40" y={c.y(data!.band.hi)} width="580" height={Math.max(0, c.y(data!.band.lo) - c.y(data!.band.hi))} fill="#E9EEE6" />}
            {c.lines.map((l) => <polyline key={l.slice(0, 24)} data-part="temp" points={l} fill="none" stroke="#14161A" strokeWidth="2" strokeLinejoin="round" />)}
            {c.last && <circle cx={c.last.x} cy={c.last.y} r="4.5" fill="#FFFFFF" stroke="#E8492F" strokeWidth="2.5" />}
          </svg>
          </div>
        </div>
      )}
    </section>
  );
}

function Side({ predicted, history, failed, retry }: { predicted: Predicted[] | null; history: HistoryRow[] | null; failed: boolean; retry: () => void }) {
  const zone = useZone();
  const today = dateKey(new Date(), zone);
  const dot = (h: HistoryRow) => (h.tone === 'critical' ? '#B4301A' : /battery|pack/i.test(h.title) ? '#D98A0B' : '#9AA0A8');
  const line = { display: 'flex', justifyContent: 'space-between', gap: 8, textDecoration: 'none', color: '#14161A', fontSize: 13 } as const;
  return (
    <div style={{ flex: '1 1 300px', minWidth: 0, display: 'flex', flexDirection: 'column', gap: 16 }}>
      <section className="card" style={{ padding: '16px 18px', display: 'flex', flexDirection: 'column', gap: 12 }}>
        <h2 style={h2}>Predicted maintenance</h2>
        {failed && <Failed what="the maintenance" retry={retry} />}
        {predicted?.map((p) => (
          <div key={p.key} style={{ border: `1px solid ${p.urgent ? '#F1B8AB' : '#EFEDE7'}`, background: p.urgent ? '#FDF4F1' : undefined, borderRadius: 10, padding: 12 }}>
            <div style={{ display: 'flex', justifyContent: 'space-between', gap: 8 }}>
              <span style={{ fontWeight: 600, fontSize: 13 }}>{p.title}</span>
              <span style={{ fontSize: 12, color: p.urgent ? '#B4301A' : '#4A505A', fontWeight: p.urgent ? 500 : undefined, flex: 'none' }}>{p.due}</span>
            </div>
            <div style={{ fontSize: 12, color: p.urgent ? '#4A505A' : '#646A75', marginTop: 4 }}>{p.reason}</div>
          </div>
        ))}
        {predicted?.length === 0 && <div style={{ fontSize: 13, color: '#646A75' }}>Nothing due.</div>}
        {!predicted && !failed && <div style={{ fontSize: 13, color: '#646A75' }}>Loading…</div>}
      </section>
      <section className="card" aria-label="Incident history" style={{ padding: '16px 18px', display: 'flex', flexDirection: 'column', gap: 10 }}>
        <h2 style={h2}>Incident history</h2>
        {history?.map((h, i) => {
          const body = (
            <>
              <span>{/* The design's "●" is 10 px in its font; Plex draws it at 4 px, so it is a 10 px circle (visual review). */}<svg aria-hidden="true" width="10" height="10" viewBox="0 0 10 10" style={{ verticalAlign: '-0.05em' }}><circle cx="5" cy="5" r="5" fill={dot(h)} /></svg> {h.title}</span>
              <span className="mono" style={{ color: '#646A75', flex: 'none' }}>{dateKey(h.at, zone) === today ? 'today' : dayText(h.at, zone)}</span>
            </>
          );
          return h.incidentCode
            ? <Link key={i} to={`/incidents/${h.incidentCode}`} className="gf-hist" style={line}>{body}</Link>
            : <div key={i} style={line}>{body}</div>;
        })}
        {history?.length === 0 && <div style={{ fontSize: 13, color: '#646A75' }}>No incidents.</div>}
        {!history && !failed && <div style={{ fontSize: 13, color: '#646A75' }}>Loading…</div>}
      </section>
    </div>
  );
}

function Overview({ van, live }: { van: Van; live: Live | null }) {
  const m = useLoad<{ predicted: Predicted[]; history: HistoryRow[] }>(`/vans/${van.code}/maintenance`);
  useSocketEvent('incident:upsert', m.reload);
  useSocketEvent('incident:closed', m.reload);
  const modules = live?.mt ?? van.modules;
  const max = modules.length ? Math.max(...modules) : null;
  const pack = live?.tp ?? van.packC;
  const soc = live?.soc ?? van.socPct;
  const range = live?.rangeKm ?? van.rangeKm;
  const odo = live?.odo ?? van.odo;
  const kmToday = live?.kmToday ?? van.kmToday;
  const cooling = m.data?.predicted.find((p) => p.key === 'cooling');
  return (
    <div style={{ display: 'flex', flexWrap: 'wrap', gap: 16, alignItems: 'flex-start' }}>
      <div className="gf-veh-left">
        <Hero label="Battery pack" style={{ flexDirection: 'row', flexWrap: 'wrap', alignItems: 'center', gap: 24 }}>
          <div className="gf-veh-pack"><Pack code={van.code} modules={modules} /></div>
          <div style={{ position: 'relative', flex: '1 1 260px', display: 'grid', gridTemplateColumns: 'repeat(2, minmax(0, 1fr))', gap: 18 }}>
            <Stat label="Hottest module" value={max !== null ? `${max.toFixed(1)}°C` : '—'} hot={max !== null && max >= 43} sub={max !== null ? `module ${modules.indexOf(max) + 1}${cooling ? ' · cooling check due' : ''}` : 'no readings yet'} />
            <Stat label="Pack average" value={pack !== null ? `${pack.toFixed(1)}°C` : '—'} sub={van.band ? `normal ${Math.round(van.band.lo)}–${Math.round(van.band.hi)}°C` : 'normal range not learnt yet'} />
            <Stat label="Charge" value={soc !== null ? `${Math.round(soc)}%` : '—'} sub={range !== null ? `${Math.round(range)} km range left` : '—'} />
            <Stat label="Odometer" value={odo !== null ? `${int(odo)} km` : '—'} sub={kmToday !== null ? `${Math.round(kmToday)} km today` : '—'} />
          </div>
        </Hero>
        <Health code={van.code} soh={van.sohPct} />
        <TempToday code={van.code} />
      </div>
      <Side predicted={m.data?.predicted ?? null} history={m.data?.history ?? null} failed={m.failed} retry={m.reload} />
    </div>
  );
}

// ---- trips today ----------------------------------------------------------------------------------

function Trips({ code }: { code: string }) {
  const zone = useZone();
  const { data, failed, reload } = useLoad<{ trips: Trip[] }>(`/vans/${code}/trips`, 15_000);
  if (failed) return <Failed what="today's trips" retry={reload} />;
  return (
    <section className="card" aria-label="Trips today" style={{ overflow: 'hidden' }}>
      <div style={{ overflowX: 'auto' }}>
        <table className="gf-table van">
          <thead><tr><th>Started</th><th>Route</th><th>Distance</th><th>Energy</th><th>Efficiency</th><th>Drops</th></tr></thead>
          <tbody>
            {data?.trips.map((t) => (
              <tr key={t.startedAt}>
                <td className="mono">{clockText(t.startedAt, zone).slice(0, 5)}</td>
                <td>{t.from} → {t.to}</td>
                <td className="mono">{t.km !== null ? `${t.km.toFixed(1)} km` : '—'}</td>
                <td className="mono">{t.inProgress ? 'in progress' : t.kwh !== null ? `${t.kwh.toFixed(1)} kWh` : '—'}</td>
                <td className="mono" style={t.high ? { color: '#8A4D00' } : undefined}>{t.kwhPerKm !== null ? `${t.kwhPerKm.toFixed(2)} kWh/km` : '—'}</td>
                <td className="mono">{t.drops}</td>
              </tr>
            ))}
            {data?.trips.length === 0 && <tr><td colSpan={6} style={{ color: '#646A75' }}>No trips yet today.</td></tr>}
            {!data && <tr><td colSpan={6} style={{ color: '#646A75' }}>Loading…</td></tr>}
          </tbody>
        </table>
      </div>
    </section>
  );
}

// ---- maintenance -------------------------------------------------------------------------------------

function Maintenance({ code, incident, onCancel }: { code: string; incident: string | null; onCancel: () => void }) {
  const zone = useZone();
  const [draft, setDraft] = useState<Draft | null>(null);
  const [task, setTask] = useState('');
  const [workshop, setWorkshop] = useState('');
  const [slot, setSlot] = useState('');
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [done, setDone] = useState<{ code: string; driverNotified: boolean } | null>(null);
  const orders = useLoad<Order[]>(`/vans/${code}/work-orders`);
  const inc = incident && /^INC-\d{4,}$/.test(incident) ? `incident=${incident}` : '';

  const load = useCallback(() => {
    setError(null);
    api<Draft>(`/vans/${code}/work-orders/draft${inc ? `?${inc}` : ''}`).then(
      (d) => {
        setDraft(d);
        setTask(d.task);
        setWorkshop(d.workshops[0]?.id ?? '');
        setSlot(d.slotId ?? '');
      },
      (e: unknown) => setError(errText(e)),
    );
  }, [code, inc]);
  useEffect(load, [load]);

  // Another time can need another cover van: only that line changes, never what was typed.
  const slotRef = useRef('');
  const pickSlot = (s: string) => {
    setSlot(s);
    slotRef.current = s;
    setDraft((d) => (d ? { ...d, cover: null } : d));
    api<Draft>(`/vans/${code}/work-orders/draft?slot=${s}`).then((d) => { if (slotRef.current === s) setDraft((x) => (x ? { ...x, cover: d.cover } : x)); }, () => undefined);
  };

  const submit = async () => {
    setBusy(true);
    setError(null);
    try {
      const r = await api<{ code: string; driverNotified: boolean }>('/work-orders', { body: { vanCode: code, task: task.trim(), workshopId: workshop, slotId: slot, ...(inc ? { incidentCode: incident } : {}) } });
      setDone(r);
      orders.reload();
    } catch (e) {
      setError(errText(e));
    } finally {
      setBusy(false);
    }
  };

  const cover = draft?.cover;
  return (
    <>
      <section className="card" aria-label="New work order" style={{ padding: 18, display: 'flex', flexDirection: 'column', gap: 14, maxWidth: 760 }}>
        <div style={between}><h2 style={{ ...h2, fontSize: 16 }}>New work order</h2><span className="mono" style={{ fontSize: 12, color: '#646A75' }}>{done?.code ?? draft?.nextCode ?? '—'} · draft</span></div>
        <label className="gf-form" style={{ flex: 'none' }}>Task<input className="gf-in" value={task} onChange={(e) => setTask(e.target.value)} maxLength={120} disabled={!draft || !!done} /></label>
        <div className="gf-veh-two">
          <label className="gf-form">Workshop<select className="gf-in" value={workshop} onChange={(e) => setWorkshop(e.target.value)} disabled={!draft || !!done}>{draft?.workshops.map((w) => <option key={w.id} value={w.id}>{w.name}</option>)}</select></label>
          <label className="gf-form">When<select className="gf-in" value={slot} onChange={(e) => pickSlot(e.target.value)} disabled={!draft || !!done}>{draft?.slots.map((s) => <option key={s.id} value={s.id}>{s.label}</option>)}</select></label>
        </div>
        {cover && (
          <div data-testid="cover" style={{ fontSize: 13, color: '#4A505A', background: '#F5F4EF', borderRadius: 10, padding: '10px 12px' }}>
            {code} is off the road for about {cover.offRoadH} h. {cover.vanCode} (ready at depot) covers its {cover.drops} {slot === 'tomorrow_0800' ? 'morning ' : ''}{cover.drops === 1 ? 'drop' : 'drops'}.
          </div>
        )}
        {error && <ErrBox>{error}</ErrBox>}
        {done ? <OkStrip>{done.code} created · {done.driverNotified ? 'workshop and driver notified' : 'workshop notified'}</OkStrip> : (
          <div style={{ display: 'flex', gap: 8 }}>
            {draft
              ? <button type="button" className="btn pri" disabled={busy || task.trim().length < 3 || !workshop || !slot} onClick={() => void submit()}>Create work order</button>
              : error && <button type="button" className="btn" onClick={load}>Try again</button>}
            <button type="button" className="btn" onClick={onCancel}>Cancel</button>
          </div>
        )}
      </section>
      {!!orders.data?.length && (
        <section className="card" aria-label="Work orders" style={{ overflow: 'hidden' }}>
          <div style={{ padding: '16px 18px 12px' }}><h2 style={h2}>Work orders</h2></div>
          <div style={{ overflowX: 'auto' }}>
            <table className="gf-table van">
              <thead><tr><th>Order</th><th>Task</th><th>When</th><th>Workshop</th><th>Status</th></tr></thead>
              <tbody>
                {orders.data.map((o) => (
                  <tr key={o.code}>
                    <td className="mono">{o.code}</td>
                    <td className="gf-ellipsis" style={{ maxWidth: 280 }} title={o.task}>{o.task}</td>
                    <td style={{ color: '#4A505A' }}>{whenText(o.slotAt ?? o.createdAt, zone)}</td>
                    <td style={{ color: '#4A505A' }}>{o.sentTo ? `Sent to ${o.sentTo.workshop} · ${whenText(o.sentTo.at, zone)}` : o.workshop}</td>
                    <td>{o.status === 'open' ? 'Open' : `Done${o.completedAt ? ` · ${dayText(o.completedAt, zone)}` : ''}`}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        </section>
      )}
    </>
  );
}

// ---- page --------------------------------------------------------------------------------------------

export function Vehicle() {
  const { id = '' } = useParams();
  const [query, setQuery] = useSearchParams();
  const t = query.get('tab');
  const tab: Tab = t === 'trips' || t === 'maintenance' ? t : 'overview';
  const [van, setVan] = useState<Van | null>(null);
  const [live, setLive] = useState<Live | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [message, setMessage] = useState(false);
  const zone = useZone();
  const idRef = useRef(id);
  idRef.current = id;

  const load = useCallback(() => {
    api<Van>(`/vans/${encodeURIComponent(id)}`).then(
      (v) => { if (idRef.current === id) { setVan(v); setError(null); } },
      (e: unknown) => {
        if (idRef.current !== id) return;
        const missing = e instanceof ApiError && (e.status === 404 || e.status === 400);
        setError(missing ? 'This vehicle was not found.' : "Couldn't load this vehicle.");
      },
    );
  }, [id]);
  useEffect(() => {
    setVan(null);
    setLive(null);
    setError(null);
    setMessage(false);
    load();
    const timer = setInterval(load, 15_000);
    return () => clearInterval(timer);
  }, [load]);
  useSocketEvent('incident:upsert', load);
  useSocketEvent('incident:closed', load);

  // 1 Hz tiles for this van while its page is open; the room is joined again after a reconnect.
  const watch = useCallback(() => { connectSocket().emit('van:watch', { vanId: id }); }, [id]);
  useEffect(() => {
    watch();
    return () => { connectSocket().emit('van:unwatch', { vanId: id }); };
  }, [watch, id]);
  useOnReconnect(() => { watch(); load(); });
  useSocketEvent<Live>('van:update', (u) => { if (u.id === idRef.current) setLive(u); });

  const go = (next: Tab) => setQuery(next === 'overview' ? {} : { tab: next }, { replace: true });

  if (!van) {
    return (
      <>
        <div className="gf-crumb" style={{ fontSize: 13, color: '#646A75' }}><Link to="/fleet" className="gf-touch">Fleet</Link> / {id}</div>
        {error ? (
          <>
            <ErrBox>{error}</ErrBox>
            <div style={{ display: 'flex', gap: 8 }}><button type="button" className="btn" onClick={load}>Try again</button><Link className="btn" to="/fleet">All vehicles</Link></div>
          </>
        ) : <div style={{ fontSize: 13, color: '#646A75' }}>Loading…</div>}
      </>
    );
  }
  const [bg, fg, dotColour] = van.stale ? PILL.depot : PILL[van.status];
  return (
    <>
      <header style={{ display: 'flex', flexWrap: 'wrap', justifyContent: 'space-between', alignItems: 'flex-start', gap: 12 }}>
        <div>
          <div className="gf-crumb" style={{ fontSize: 13, color: '#646A75' }}><Link to="/fleet" className="gf-touch">Fleet</Link> / {van.code}</div>
          <div style={{ display: 'flex', flexWrap: 'wrap', alignItems: 'center', gap: 10, marginTop: 4 }}>
            <h1 style={{ margin: 0, fontSize: 26, fontWeight: 600, letterSpacing: -0.4 }}>{van.code}</h1>
            <span className="mono" style={{ fontSize: 13, color: '#4A505A', border: '1px solid #D5D1C6', borderRadius: 6, padding: '2px 8px', background: '#FFFFFF' }}>{van.plate}</span>
            <span data-testid="van-status" style={{ display: 'inline-flex', alignItems: 'center', gap: 6, height: 26, padding: '0 10px', borderRadius: 999, background: bg, color: fg, fontSize: 12, fontWeight: 500 }}>
              <span style={{ width: 7, height: 7, borderRadius: '50%', background: dotColour }} />{van.stale ? `No data${van.staleMin !== null ? ` ${van.staleMin} min` : ''}` : van.statusText}
            </span>
          </div>
          <div style={{ fontSize: 13, color: '#4A505A', marginTop: 6 }}>{van.model} · {van.capacityKwh} kWh battery · in service since {dayText(van.inServiceSince, zone, { month: 'short', year: 'numeric' })} · {van.driver ? `driver ${van.driver.name}` : 'no driver'}</div>
        </div>
        <div style={{ display: 'flex', flexWrap: 'wrap', gap: 8 }}>
          <Link className="btn" to={`/driver?van=${van.code}`}>Driver's view</Link>
          <button type="button" className="btn" aria-expanded={message} onClick={() => setMessage(true)}>Message driver</button>
          <button type="button" className="btn pri" onClick={() => go('maintenance')}>Create work order</button>
        </div>
      </header>
      {message && <MessagePanel vanId={van.code} driver={van.driver?.name ?? null} onClose={() => setMessage(false)} />}
      <div role="tablist" aria-label="Vehicle sections" className="gf-tabs">
        {TABS.map(([k, label]) => <button key={k} type="button" role="tab" aria-selected={tab === k} onClick={() => go(k)}>{label}</button>)}
      </div>
      {tab === 'overview' && <Overview van={van} live={live} />}
      {tab === 'trips' && <Trips code={van.code} />}
      {tab === 'maintenance' && <Maintenance key={`${van.code}-${query.get('incident') ?? ''}`} code={van.code} incident={query.get('incident')} onCancel={() => go('overview')} />}
    </>
  );
}
