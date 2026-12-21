import { useCallback, useEffect, useRef, useState, type ReactNode } from 'react';
import { Link, Navigate, useSearchParams } from 'react-router-dom';
import { ErrBox } from '../command/Queue';
import type { VanStatus } from '../command/types';
import { etaText, inText, type Pt } from '../driver/frame';
import { RouteMap, type Place, type Target } from '../driver/RouteMap';
import { api, ApiError } from '../lib/api';
import { clockText, plural } from '../lib/format';
import { useSession } from '../lib/session';
import { connectSocket, useOnReconnect, useSocketEvent } from '../lib/socket';
import { IconBell, IconCheck } from '../shell/icons';
import '../driver/driver.css';

/**
 * Driver app (Driver.dc.html; screenshots 22-25; design-lock §3.9, §4, §5.5, §5.7): Now, Today and
 * My van for the driver's own van. A dispatcher opens any van's app read-only with `?van=`.
 */

interface State {
  van: { code: string; plate: string; firstName: string | null; sohPct: number | null; nextService: { label: string } };
  readOnly: boolean;
  dispatchPhone: string | null;
  alert: { tone: 'critical' | 'watch'; title: string; body: string } | null;
  messages: { id: string; from: string; text: string; sentAt: string }[];
  position: Place | null;
  timeScale: number;
  route: { paths: Pt[][]; instruction: { text: string; turn: string; inM: number }; distanceM: number; etaMin: number; target: Target } | null;
  tiles: { socPct: number | null; packC: number | null; rangeKm: number | null; hot: boolean; stale: boolean };
  pendingPushId: string | null;
  navigating: { arriveAt: string | null } | null;
}
interface Today { done: number; total: number; items: { kind: 'charge' | 'drop'; title?: string; sub?: string; n?: number; place?: string | null; parcels?: number; dueText?: string; status: string; deliveredText?: string | null }[] }
interface VanUpdate { id: string; soc: number; tp: number; rangeKm: number; x: number; y: number; hdg: number; status: VanStatus; stale: boolean; ts?: number }

const TYPES = ['Battery or charging', 'Warning light', 'Tyre or brakes', 'Damage', 'Delivery problem', 'Other'];
const TABS = [['now', 'Now'], ['today', 'Today'], ['van', 'My van']] as const;
const HOT = 40;
const errText = (e: unknown) => (e instanceof ApiError ? e.message : 'Something went wrong.');

/** The dark logo tile of the Driver header. */
const Mark = () => <svg width="32" height="32" viewBox="0 0 28 28" aria-hidden="true" style={{ flex: 'none' }}><rect width="28" height="28" rx="8" fill="#14161A" /><path d="M20.5 10.5A7.5 7.5 0 1 0 21 16h-5.5" fill="none" stroke="#7BE3A6" strokeWidth="2.4" strokeLinecap="round" /><circle cx="15.5" cy="16" r="2" fill="#7BE3A6" /></svg>;

function TurnIcon({ turn }: { turn: string }) {
  const p = { width: 26, height: 26, viewBox: '0 0 24 24', fill: 'none', stroke: '#7BE3A6', strokeWidth: 2.4, strokeLinecap: 'round', strokeLinejoin: 'round', 'aria-hidden': true } as const;
  if (turn === 'arrive') return <svg {...p}><path d="m5 12 4.5 4.5L19 7" /></svg>;
  if (turn === 'straight') return <svg {...p}><path d="M12 20V5" /><path d="m8 9 4-4 4 4" /></svg>;
  if (turn === 'u_turn') return <svg {...p}><path d="M17 20V10a5 5 0 0 0-10 0v6" /><path d="m3 12 4 4 4-4" /></svg>;
  return <svg {...p}><g transform={turn.endsWith('right') ? 'translate(24 0) scale(-1 1)' : undefined}><path d="M18 20V10H7" /><path d="m11 6-4 4 4 4" /></g></svg>;
}

const Tile = ({ label, value, hot }: { label: string; value: string; hot?: boolean }) => <div><div style={{ fontSize: 12, color: '#646A75' }}>{label}</div><div className="mono" style={{ fontSize: 19, fontWeight: 500, color: value === '—' ? '#9AA0A8' : hot ? '#B4301A' : undefined }}>{value}</div></div>;

function Now({ s, zone, reload, onError }: { s: State; zone: string; reload: () => void; onError: (e: string | null) => void }) {
  const [busy, setBusy] = useState(false);
  const start = () => {
    if (!s.pendingPushId || busy) return;
    setBusy(true);
    onError(null);
    connectSocket().timeout(8000).emit('driver:ack', { pushId: s.pendingPushId, device: 'driver app' }, (err: Error | null, r?: { ok: boolean }) => {
      setBusy(false);
      if (err || !r?.ok) onError("Couldn't confirm the route. Check your connection and try again.");
      reload();
    });
  };
  const read = (id: string) => {
    onError(null);
    api(`/driver/messages/${id}/read`, { method: 'POST' }).then(reload, (e: unknown) => onError(errText(e)));
  };
  const c = s.alert?.tone === 'watch' ? { bg: '#FDF3E2', line: '#F2DA86', ink: '#8A4D00', title: '#8A4D00' } : { bg: '#FDECE8', line: '#F1B8AB', ink: '#B4301A', title: '#8F2614' };
  const r = s.route;
  const pct = (n: number | null, unit: string) => (n === null ? '—' : `${Math.round(n)}${unit}`);
  return (
    <>
      {s.alert && (
        <div role="alert" className="dr-alert" style={{ background: c.bg, borderColor: c.line }}>
          <svg width="24" height="24" viewBox="0 0 24 24" fill="none" stroke={c.ink} strokeWidth="2" strokeLinejoin="round" aria-hidden="true"><path d="M12 3 2 20h20L12 3Z" /><path d="M12 10v4M12 17h.01" /></svg>
          <div><div style={{ fontWeight: 600, color: c.title }}>{s.alert.title}</div><div className="body">{s.alert.body}</div></div>
        </div>
      )}
      {s.messages.map((m) => (
        <button key={m.id} type="button" className="dr-alert" disabled={s.readOnly} title={s.readOnly ? undefined : 'Tap to mark as read'} style={{ background: '#EEF1FE', borderColor: '#C9D3FA' }} onClick={() => read(m.id)}>
          <IconBell size={24} stroke="#2347E6" width={2} />
          <div>
            <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'baseline', gap: 8 }}><span style={{ fontWeight: 600, color: '#1B39C2' }}>Message from {m.from}</span><span className="mono" style={{ flex: 'none', fontSize: 12, color: '#646A75' }}>{clockText(m.sentAt, zone).slice(0, 5)}</span></div>
            <div className="body">{m.text}</div>
          </div>
        </button>
      ))}
      <div className="dr-map">
        <RouteMap van={s.position} path={r?.paths[0] ?? null} target={r?.target ?? null} held={!!s.alert} />
        <span className="dr-osm">© OpenStreetMap</span>
        {r && <div className="dr-turn"><TurnIcon turn={r.instruction.turn} /><div><div className="to" title={r.instruction.text}>{r.instruction.text}</div><div style={{ fontSize: 13, color: '#C9CDD4' }}>{inText(r.instruction.inM)}</div></div></div>}
        {r && <div className="dr-eta">{etaText(r.etaMin, r.distanceM, s.timeScale)}</div>}
      </div>
      <div className="dr-tiles">
        <Tile label="Charge" value={pct(s.tiles.socPct, '%')} />
        <Tile label="Battery" value={pct(s.tiles.packC, '°C')} hot={s.tiles.hot} />
        <Tile label="Range" value={pct(s.tiles.rangeKm, ' km')} />
      </div>
      {s.pendingPushId && <button type="button" className="dr-pri" disabled={s.readOnly || busy} onClick={start}>Start navigation</button>}
      {!s.pendingPushId && s.navigating && <div className="dr-ok" role="status"><IconCheck size={18} />Navigating{s.navigating.arriveAt ? ` · arrive ${clockText(s.navigating.arriveAt, zone).slice(0, 5)}` : ''}</div>}
      {s.dispatchPhone
        ? <a className="dr-sec" href={`tel:${s.dispatchPhone.replace(/[^+\d]/g, '')}`}>Call dispatch</a>
        : <button type="button" className="dr-sec" disabled title="Dispatch number not set">Call dispatch</button>}
    </>
  );
}

function TodayTab({ van, version }: { van: string; version: number }) {
  const [d, setD] = useState<Today | null>(null);
  const [failed, setFailed] = useState(false);
  const load = useCallback(() => {
    api<Today>(`/driver/today?van=${van}`).then((x) => { setD(x); setFailed(false); }, () => setFailed(true));
  }, [van]);
  useEffect(() => {
    load();
    const t = setInterval(load, 15_000);
    return () => clearInterval(t);
  }, [load, version]);
  if (failed && !d) return <><ErrBox>Couldn't load today's drops.</ErrBox><button type="button" className="dr-sec" onClick={load}>Try again</button></>;
  const dot = (kind: string, status: string) => (kind === 'charge' ? { border: '2px solid #2347E6' } : status === 'pending' ? { border: '2px solid #9AA0A8' } : { background: status === 'delivered' ? '#13795B' : '#9AA0A8' });
  return (
    <>
      <div className="dr-card" style={{ padding: 14 }}>
        <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'baseline' }}><span style={{ fontWeight: 600 }}>Today's drops</span><span className="mono" style={{ fontSize: 13, color: '#646A75' }}>{d ? `${d.done} of ${d.total} done` : '—'}</span></div>
        <div style={{ height: 6, borderRadius: 3, background: '#EFEDE7', marginTop: 10 }}><div style={{ width: `${d?.total ? (d.done / d.total) * 100 : 0}%`, height: '100%', borderRadius: 3, background: '#13795B' }} /></div>
      </div>
      <div className="dr-card" style={{ overflow: 'hidden' }}>
        {!d?.items.length && <div style={{ padding: 14, fontSize: 13, color: '#646A75' }}>{d ? 'No drops assigned today.' : 'Loading…'}</div>}
        {d?.items.map((it) => {
          const done = it.kind === 'drop' && it.status !== 'pending';
          return (
            <div key={it.kind === 'charge' ? 'charge' : it.n} className="dr-row" style={it.kind === 'charge' ? { background: '#F5F7FF' } : undefined}>
              <span style={dot(it.kind, it.status)} />
              <div style={{ minWidth: 0 }}>
                <div className="dr-place" style={done ? { color: '#646A75' } : undefined}>{it.kind === 'charge' ? it.title : `Drop ${it.n}${it.place ? ` · ${it.place}` : ''}`}</div>
                <div style={{ fontSize: 13, color: '#646A75' }}>{it.kind === 'charge' ? it.sub : it.status === 'pending' ? `${plural(it.parcels ?? 0, 'parcel')} · due ${it.dueText}` : it.deliveredText ? `Delivered ${it.deliveredText}` : 'Not delivered'}</div>
              </div>
            </div>
          );
        })}
      </div>
    </>
  );
}

function Report() {
  const [open, setOpen] = useState(false);
  const [sent, setSent] = useState(false);
  const [f, setF] = useState({ type: TYPES[0]!, note: '' });
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  if (!open) return <>{sent && <div className="dr-ok" role="status"><IconCheck size={18} />Sent · dispatch has it</div>}<button type="button" className="dr-sec" onClick={() => { setOpen(true); setSent(false); }}>Report a problem</button></>;
  const send = async () => {
    setBusy(true);
    setError(null);
    try {
      await api('/driver/reports', { body: { type: f.type, note: f.note.trim() } });
      setF({ type: TYPES[0]!, note: '' });
      setOpen(false);
      setSent(true);
    } catch (e) {
      setError(errText(e));
    } finally {
      setBusy(false);
    }
  };
  return (
    <div className="dr-card" role="dialog" aria-label="Report a problem" style={{ padding: 16, display: 'flex', flexDirection: 'column', gap: 14, borderColor: '#C9D3FA', boxShadow: '0 0 0 3px #EEF1FE' }}>
      <div style={{ fontWeight: 600 }}>Report a problem</div>
      <select className="dr-field" aria-label="Type of problem" value={f.type} onChange={(e) => setF({ ...f, type: e.target.value })}>{TYPES.map((t) => <option key={t}>{t}</option>)}</select>
      <textarea className="dr-field" aria-label="What happened" placeholder="What happened?" maxLength={500} value={f.note} onChange={(e) => setF({ ...f, note: e.target.value })} />
      {error && <ErrBox>{error}</ErrBox>}
      <button type="button" className="dr-pri" disabled={busy || !f.note.trim()} onClick={() => void send()}>Send</button>
      <button type="button" className="dr-sec" onClick={() => { setOpen(false); setError(null); }}>Cancel</button>
    </div>
  );
}

function MyVan({ s }: { s: State }) {
  const t = s.tiles;
  const row = (k: string, v: ReactNode, mono = true, hot = false) => <div className="dr-kv"><span>{k}</span><span className={mono ? 'mono' : undefined} style={hot ? { color: '#B4301A' } : undefined}>{v}</span></div>;
  return (
    <>
      <div className="dr-card" style={{ padding: 16, display: 'flex', flexDirection: 'column', gap: 14 }}>
        <div style={{ fontWeight: 600 }}>Your van</div>
        <div>{row('Charge', t.socPct === null ? '—' : `${Math.round(t.socPct)}% · ${t.rangeKm ?? '—'} km`)}<div style={{ height: 8, borderRadius: 4, background: '#EFEDE7', marginTop: 8 }}><div style={{ width: `${t.socPct ?? 0}%`, height: '100%', borderRadius: 4, background: '#14161A' }} /></div></div>
        {row('Battery temperature', t.packC === null ? '—' : `${t.packC.toFixed(1)}°C`, true, t.hot)}
        {row('Battery health', s.van.sohPct === null ? '—' : `${Math.round(s.van.sohPct)}%`)}
        {row('Next service', s.van.nextService.label, false)}
      </div>
      {s.readOnly ? <button type="button" className="dr-sec" disabled>Report a problem</button> : <Report />}
    </>
  );
}

export function Driver() {
  const { me, signOut } = useSession();
  const [q] = useSearchParams();
  const asked = q.get('van');
  const [tab, setTab] = useState<(typeof TABS)[number][0]>('now');
  const [s, setS] = useState<State | null>(null);
  const [failed, setFailed] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [version, setVersion] = useState(0);
  const role = me?.user.role;
  const query = role === 'dispatcher' && asked ? `?van=${encodeURIComponent(asked)}` : '';
  const allowed = role === 'driver' || (role === 'dispatcher' && !!asked);

  const seq = useRef(0);
  const reload = useCallback(() => {
    if (!allowed) return;
    const n = ++seq.current;
    api<State>(`/driver/state${query}`).then((x) => { if (n === seq.current) { setS(x); setFailed(null); setVersion((v) => v + 1); } }, (e: unknown) => { if (n === seq.current) setFailed(errText(e)); });
  }, [allowed, query]);
  useEffect(reload, [reload]);
  // The turn, the distance and the arrival follow the van; 30× as fast in a demo incident.
  const every = (s?.timeScale ?? 1) > 1 ? 1000 : 5000;
  useEffect(() => {
    const t = setInterval(reload, every);
    return () => clearInterval(t);
  }, [reload, every]);

  // A dispatcher's socket joins the van's room while the app is open; a driver's is in it already.
  const code = s?.van.code;
  useEffect(() => {
    if (role !== 'dispatcher' || !code) return;
    const sock = connectSocket();
    const watch = () => sock.emit('van:watch', { vanId: code });
    if (sock.connected) watch();
    sock.on('connect', watch);
    return () => { sock.off('connect', watch); sock.emit('van:unwatch', { vanId: code }); };
  }, [role, code]);
  useSocketEvent('driver:push', reload);
  useSocketEvent('incident:upsert', reload);
  useOnReconnect(reload);
  useSocketEvent<VanUpdate>('van:update', (u) => setS((x) => (x && x.van.code === u.id
    ? { ...x, position: { x: u.x, y: u.y, hdg: u.hdg, status: u.status }, timeScale: Math.max(1, u.ts ?? 1), tiles: { socPct: u.soc, packC: u.tp, rangeKm: u.rangeKm, hot: u.tp >= HOT, stale: u.stale } }
    : x)));

  if (me === null) return <Navigate to="/login" replace />;
  if (role === 'dispatcher' && !asked) return <Navigate to="/command" replace />;
  const zone = me?.org.timeZone ?? 'Asia/Kolkata';
  return (
    <div className="dr-page">
      <div className="dr">
        <header className="dr-head">
          <div style={{ display: 'flex', alignItems: 'center', gap: 10 }}>
            <Mark />
            <div style={{ minWidth: 0 }}><div className="dr-name">{s ? `${s.van.code} · ${s.van.firstName ?? 'No driver'}` : '—'}</div><div className="mono" style={{ fontSize: 12, color: '#646A75' }}>{s?.van.plate ?? '—'}</div></div>
          </div>
          {role === 'dispatcher' ? <Link className="dr-out" to={`/vehicles/${asked}`}>Back</Link> : <button type="button" className="gf-link dr-out" onClick={() => void signOut()}>Sign out</button>}
        </header>
        <main className="dr-body">
          {error && <ErrBox>{error}</ErrBox>}
          {failed && <><ErrBox>{failed}</ErrBox>{!s && <button type="button" className="dr-sec" onClick={reload}>Try again</button>}</>}
          {s && tab === 'now' && <Now s={s} zone={zone} reload={reload} onError={setError} />}
          {s && tab === 'today' && <TodayTab van={s.van.code} version={version} />}
          {s && tab === 'van' && <MyVan s={s} />}
          {!s && !failed && <div className="dr-card" style={{ padding: 14, fontSize: 13, color: '#646A75' }}>Loading…</div>}
        </main>
        <nav aria-label="Driver" className="dr-nav">{TABS.map(([k, label]) => <button key={k} type="button" aria-current={tab === k ? 'page' : undefined} onClick={() => { setTab(k); setError(null); }}>{label}</button>)}</nav>
      </div>
    </div>
  );
}
