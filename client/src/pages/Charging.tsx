import { useCallback, useEffect, useRef, useState } from 'react';
import { Link } from 'react-router-dom';
import { FROM_H, hourOf, HOURS, pct, showLabel, TO_H, vanPlans, type PlanRow } from '../charging/plan';
import { textWidth } from '../command/place';
import { ErrBox, useZone } from '../command/Queue';
import { api, ApiError } from '../lib/api';
import { clockText, plural } from '../lib/format';
import { useSession } from '../lib/session';
import { useOnReconnect, useSocketEvent } from '../lib/socket';
import { Hero } from '../shell/Hero';
import { Track } from '../shell/Switch';
import { EvDefs } from '../shell/VanTop';
import '../fleet/fleet.css';
import '../charging/charging.css';

/**
 * Charging (Charging.dc.html; screenshots 16, 17; design-lock §3.6): the 8 depot bays, today's plan
 * with the real Smart scheduling switch, and the public hubs.
 */

type BayState = 'charging' | 'complete' | 'reserved' | 'free' | 'fault';
interface Bay { n: number; state: BayState; vanCode: string | null; soc: number | null; toPct: number | null; minutes: number | null; etaAt: string | null; outAt: string | null; fault: string | null }
interface Bays { counts: Record<BayState, number>; tariffText: string; bays: Bay[] }
interface Plan {
  smart: boolean; rows: PlanRow[];
  stats: { costText: string; costNote: string; savingRs: number; peakKw: number; peakNote: string; solarHoursPct: number; kwh: number };
}
interface Hub {
  id: string; name: string; source: 'osm' | 'ocm'; sourceName: string; sourceUrl: string; licence: string; connectors: number; assumptionTitle: string | null;
  location: string | null; distanceKm: number; free: number | null; queue: number | null; context: string | null;
}
interface Hubs { sourceText: string; assumptionsText: string | null; hubs: Hub[] }

const BAY: Record<BayState, { label: string; colour: string; border: string; background: string }> = {
  charging: { label: 'Charging', colour: '#2BB3C0', border: '1.5px solid #2BB3C0', background: '#16262A' },
  free: { label: 'Free', colour: '#8B919C', border: '1.5px dashed #3A3E46', background: 'transparent' },
  reserved: { label: 'Reserved', colour: '#8FA3FF', border: '1.5px dashed #8FA3FF', background: '#181C2A' },
  fault: { label: 'Fault', colour: '#FF6A4D', border: '1.5px solid #FF6A4D', background: '#2A1714' },
  complete: { label: 'Complete', colour: '#7BE3A6', border: '1.5px solid #7BE3A6', background: '#15241D' },
};

function BayTile({ b }: { b: Bay }) {
  const zone = useZone();
  const s = BAY[b.state];
  const hm = (at: string | null) => (at ? clockText(at, zone).slice(0, 5) : null);
  const soc = b.soc !== null ? `${b.soc}%` : '—';
  const detail =
    b.state === 'charging' ? `${soc} → ${b.toPct ?? '—'}%${b.minutes !== null ? ` · ${b.minutes} min` : ''}`
    : b.state === 'reserved' ? `arriving · ${soc}`
    : b.state === 'complete' ? `${soc}${b.outAt ? ` · out at ${hm(b.outAt)}` : ''}`
    : b.state === 'fault' ? (b.fault ?? 'connector error') : 'ready';
  const progress = b.state === 'complete' ? 100 : b.state === 'charging' && b.soc !== null && b.toPct ? Math.min(100, (b.soc / b.toPct) * 100) : null;
  return (
    <div data-bay={b.n} data-state={b.state} style={{ border: s.border, background: s.background, borderRadius: 12, padding: 10, display: 'flex', flexDirection: 'column', alignItems: 'center', gap: 6 }}>
      <div style={{ width: '100%', display: 'flex', justifyContent: 'space-between', alignItems: 'center', fontSize: 11 }}><span className="mono" style={{ color: '#A9AEB7' }}>BAY {b.n}</span><span style={{ color: s.colour, fontWeight: 600 }}>{s.label}</span></div>
      <svg width="26" height="10" viewBox="0 0 26 10" aria-hidden="true"><rect width="26" height="10" rx="3" fill="#2A2D33" /><path d="M14 1.5 9.5 5.5h3l-.8 3 4.3-4.5h-3l1-2.5Z" fill={s.colour} /></svg>
      <svg width="46" height="64" viewBox="-15 -21 30 42" aria-hidden="true" style={{ color: s.colour }}>
        {b.state === 'charging' || b.state === 'complete' ? <g transform="rotate(-90) scale(1.75)"><use href="#ev" /></g>
          : b.state === 'fault' ? <path d="M-7 -7 7 7M7 -7-7 7" stroke="#FF6A4D" strokeWidth="2.4" strokeLinecap="round" />
          : (
            <>
              <rect x="-11" y="-19" width="22" height="38" rx="5" fill="none" stroke={b.state === 'free' ? '#3A3E46' : '#8FA3FF'} strokeDasharray="4 3" />
              {b.etaAt && <text x="0" y="4" textAnchor="middle" fontFamily="var(--mono)" fontSize="6.5" fill="#8FA3FF">{hm(b.etaAt)}</text>}
            </>
          )}
      </svg>
      <div style={{ fontWeight: 600, fontSize: 13, minHeight: 18 }}>{b.vanCode ? <Link to={`/vehicles/${b.vanCode}`} className="gf-touch" style={{ color: '#FFFFFF', textDecoration: 'none', justifyContent: 'center' }}>{b.vanCode}</Link> : '—'}</div>
      <div className="mono" style={{ fontSize: 11, color: '#A9AEB7', textAlign: 'center', minHeight: 15 }}>{detail}</div>
      {progress !== null && <div style={{ width: '100%', height: 4, borderRadius: 2, background: '#2A2D33' }}><div data-part="progress" style={{ width: `${progress}%`, height: '100%', borderRadius: 2, background: s.colour }} /></div>}
    </div>
  );
}

const legend = { display: 'flex', alignItems: 'center', gap: 6 } as const;

function Timeline({ plan, now }: { plan: Plan; now: number }) {
  const zone = useZone();
  const order = useRef<string[]>([]);
  const vans = vanPlans(plan.rows, now, zone, order.current);
  order.current = vans.map((v) => v.code);
  const nowH = hourOf(now, now, zone);
  // On a narrow screen the plan scrolls: it opens on the current time, not on an empty morning.
  const scroller = useRef<HTMLDivElement>(null);
  const opened = useRef(nowH);
  // The bars' track width, to tell which labels fit their bar.
  const ruler = useRef<HTMLDivElement>(null);
  const [trackW, setTrackW] = useState(624);
  useEffect(() => {
    const el = ruler.current;
    if (!el) return;
    const ro = new ResizeObserver(() => setTrackW(el.clientWidth));
    ro.observe(el);
    return () => ro.disconnect();
  }, []);
  useEffect(() => {
    const el = scroller.current;
    if (el) el.scrollLeft = 96 + ((el.scrollWidth - 96) * pct(Math.min(TO_H, Math.max(FROM_H, opened.current)))) / 100 - 120;
  }, []);
  return (
    <div style={{ minWidth: 0 }}>
    <div ref={scroller} data-testid="plan" style={{ overflowX: 'auto' }}>
      <div style={{ minWidth: 720 }}>
        <div ref={ruler} className="mono" style={{ marginLeft: 96, position: 'relative', height: 22, fontSize: 11, color: '#646A75' }}>
          {HOURS.map((h) => <span key={h} style={{ position: 'absolute', left: `${pct(h)}%` }}>{String(h).padStart(2, '0')}</span>)}
        </div>
        <div style={{ position: 'relative' }}>
          <div aria-hidden="true" style={{ position: 'absolute', left: 96, right: 0, top: 0, bottom: 0 }}>
            <div data-part="solar" style={{ position: 'absolute', left: `${pct(9)}%`, width: `${pct(16) - pct(9)}%`, top: 0, bottom: 0, background: '#FFF7DA', borderLeft: '1px solid #F2DA86', borderRight: '1px solid #F2DA86' }} />
            {nowH >= FROM_H && nowH <= TO_H && <div data-part="now" style={{ position: 'absolute', left: `${pct(nowH)}%`, top: -6, bottom: 0, width: 2, background: '#2347E6' }} />}
          </div>
          {vans.map((v) => (
            <div key={v.code} data-plan={v.code} style={{ display: 'flex', alignItems: 'center', height: 34, borderBottom: '1px solid #F0EEE8', position: 'relative' }}>
              <div className="gf-plan-van">{v.code}</div>
              <div style={{ flex: 1, position: 'relative', height: 34 }}>
                {v.bars.map((b) => <div key={b.key} className={`gf-bar ${b.kind}`} data-clip-ok title={b.title} style={{ left: `${b.left}%`, width: `${b.width}%` }}>{showLabel((b.width / 100) * trackW, textWidth(b.label, "400 11px 'IBM Plex Sans', system-ui, sans-serif", 5.9)) ? b.label : null}</div>)}
                {v.outside && <span className="mono" style={{ position: 'absolute', [v.outside.side]: 0, top: 9, fontSize: 11, color: '#646A75' }}>{v.outside.text}</span>}
              </div>
            </div>
          ))}
          {vans.length === 0 && <div style={{ position: 'relative', padding: '8px 0 8px 96px', fontSize: 13, color: '#646A75' }}>Nothing is planned to charge today.</div>}
        </div>
      </div>
    </div>
    {/* Outside the scroller, so a phone sees all of it (visual review, 22 Dec 2026). */}
    <div className="gf-plan-legend" style={{ display: 'flex', flexWrap: 'wrap', gap: 16, margin: '10px 0 0 96px', fontSize: 12, color: '#4A505A' }}>
      <span style={legend}><span style={{ width: 14, height: 10, borderRadius: 3, background: '#0B7C8C' }} />Depot bay</span>
      <span style={legend}><span style={{ width: 14, height: 10, borderRadius: 3, background: '#FFFFFF', border: '1.5px solid #0B7C8C' }} />Public hub</span>
      <span style={legend}><span style={{ width: 14, height: 10, borderRadius: 3, background: '#E8492F' }} />Urgent, not movable</span>
      <span style={legend}><span style={{ width: 14, height: 10, background: '#FFF7DA', border: '1px solid #F2DA86' }} />Solar-hour discount</span>
      <span style={legend}><span style={{ width: 2, height: 12, background: '#2347E6' }} />Now {clockText(now, zone).slice(0, 5)}</span>
    </div>
    </div>
  );
}

function Stat({ label, value, note, good }: { label: string; value: string; note: string; good?: boolean }) {
  return (
    <div className="gf-stat">
      <div style={{ fontSize: 12, color: '#646A75' }}>{label}</div>
      <div className="mono" style={{ fontSize: 20, fontWeight: 500, marginTop: 2 }}>{value}</div>
      <div style={{ fontSize: 12, color: good ? '#13795B' : '#646A75' }}>{note}</div>
    </div>
  );
}

function HubCard({ h }: { h: Hub }) {
  const licence = h.source === 'osm' ? '© OpenStreetMap contributors, ODbL' : h.licence;
  return (
    <div data-hub style={{ border: '1px solid #EFEDE7', borderRadius: 11, padding: 12, minWidth: 0 }}>
      <a className="gf-hub-name" href={h.sourceUrl} target="_blank" rel="noreferrer" title={`${h.name}\nSource: ${h.sourceName} · ${licence}`}>{h.name}</a>
      <div style={{ fontSize: 12, color: '#646A75' }}><span title={h.assumptionTitle ?? undefined}>{plural(h.connectors, 'connector')}</span> · {h.location ?? `${h.distanceKm} km from the depot`}</div>
      <div style={{ fontSize: 13, marginTop: 8 }}>
        {h.free === null ? <span style={{ color: '#646A75' }}>No live status yet</span>
          : h.queue ? <span style={{ color: '#8A4D00' }}>Queue of {h.queue}</span>
          : <span style={{ color: h.free > 0 ? '#13795B' : '#8A4D00' }}>{h.free} free</span>}
        {h.context && ` · ${h.context}`}
      </div>
    </div>
  );
}

const Retry = ({ what, onClick }: { what: string; onClick: () => void }) => (
  <div style={{ display: 'flex', flexDirection: 'column', gap: 10 }}><ErrBox>Couldn't load {what}.</ErrBox><button type="button" className="btn" style={{ alignSelf: 'flex-start' }} onClick={onClick}>Try again</button></div>
);

export function Charging() {
  const { me } = useSession();
  const [bays, setBays] = useState<Bays | null>(null);
  const [plan, setPlan] = useState<Plan | null>(null);
  const [hubs, setHubs] = useState<Hubs | null>(null);
  const [failed, setFailed] = useState<{ bays?: boolean; plan?: boolean; hubs?: boolean }>({});
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [now, setNow] = useState(() => Date.now());

  const load = useCallback(() => {
    const get = <T,>(k: 'bays' | 'plan' | 'hubs', set: (v: T) => void) =>
      api<T>(`/charging/${k}`).then((v) => { set(v); setFailed((f) => ({ ...f, [k]: false })); }, () => setFailed((f) => ({ ...f, [k]: true })));
    void get<Bays>('bays', setBays);
    void get<Plan>('plan', setPlan);
    void get<Hubs>('hubs', setHubs);
  }, []);
  useEffect(() => {
    load();
    const t = setInterval(load, 15_000);
    const c = setInterval(() => setNow(Date.now()), 5_000);
    return () => { clearInterval(t); clearInterval(c); };
  }, [load]);
  useSocketEvent<Bays>('bays:update', setBays);
  useSocketEvent<Plan>('plan:update', setPlan);
  useOnReconnect(load);

  const toggle = async () => {
    if (!plan || busy) return;
    setBusy(true);
    setError(null);
    try {
      setPlan(await api<Plan>('/charging/smart', { method: 'PUT', body: { enabled: !plan.smart } }));
    } catch (e) {
      setError(e instanceof ApiError ? e.message : 'Something went wrong.');
    } finally {
      setBusy(false);
    }
  };

  const c = bays?.counts;
  const s = plan?.stats;
  return (
    <>
      <Hero label="Depot bays">
        <svg width="0" height="0" aria-hidden="true" style={{ position: 'absolute' }}><EvDefs /></svg>
        <div style={{ position: 'relative', display: 'flex', flexWrap: 'wrap', alignItems: 'flex-end', justifyContent: 'space-between', gap: 12 }}>
          <div>
            <h1 style={{ margin: 0, fontSize: 26, fontWeight: 600, letterSpacing: -0.4 }}>Charging</h1>
            <div style={{ fontSize: 13, color: '#A9AEB7', marginTop: 4 }}>{me?.org.depotName ?? '—'} from above{c ? ` · ${c.charging} charging · ${c.complete} complete · ${c.reserved} reserved · ${c.free} free · ${c.fault} fault · ${bays!.tariffText}` : ' · —'}</div>
          </div>
          <Link className="btn gf-on-dark" to="/settings/charging-policy">Charging policy</Link>
        </div>
        {failed.bays && !bays ? <div style={{ position: 'relative' }}><Retry what="the depot bays" onClick={load} /></div> : <div className="gf-bays">{bays?.bays.map((b) => <BayTile key={b.n} b={b} />)}</div>}
      </Hero>

      <section className="card" aria-label="Today's charging plan" style={{ padding: '16px 18px', display: 'flex', flexDirection: 'column', gap: 14 }}>
        <div style={{ display: 'flex', flexWrap: 'wrap', justifyContent: 'space-between', alignItems: 'flex-start', gap: 12 }}>
          <div>
            <h2 style={{ margin: 0, fontSize: 15, fontWeight: 600 }}>Today's charging plan</h2>
            <div style={{ fontSize: 13, color: '#4A505A', marginTop: 4, maxWidth: 640 }}>In UP, public EV charging between 09:00 and 16:00 gets a 20% solar-hour discount (UPERC tariff order 2026-27, LMV-11(3)). Smart scheduling moves top-ups into that window when routes allow.</div>
          </div>
          <button type="button" role="switch" aria-checked={plan?.smart ?? false} disabled={!plan || busy} className="gf-switch-pill" onClick={() => void toggle()}><Track on={plan?.smart ?? false} />Smart scheduling</button>
        </div>
        {error && <ErrBox>{error}</ErrBox>}
        {failed.plan && !plan ? <Retry what="the charging plan" onClick={load} /> : plan && <Timeline plan={plan} now={now} />}
        <div style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(180px, 1fr))', gap: 12 }}>
          <Stat label="Energy cost today" value={s?.costText ?? '—'} note={s?.costNote ?? '—'} good={!!plan?.smart && (s?.savingRs ?? 0) > 0} />
          <Stat label="Peak depot load" value={s ? `${s.peakKw} kW` : '—'} note={s?.peakNote ?? '—'} />
          <Stat label="Charged in solar hours" value={s && s.kwh > 0 ? `${s.solarHoursPct}%` : '—'} note="of today's energy" />
        </div>
      </section>

      <section className="card" aria-label="Public hubs nearby" style={{ padding: '16px 18px' }}>
        <div style={{ display: 'flex', flexWrap: 'wrap', justifyContent: 'space-between', alignItems: 'baseline', gap: '2px 12px', marginBottom: 10 }}>
          <h2 style={{ margin: 0, fontSize: 15, fontWeight: 600 }}>Public hubs nearby</h2>
          <span style={{ fontSize: 12, color: '#646A75' }}>{hubs ? [hubs.sourceText, hubs.assumptionsText].filter(Boolean).join(' · ') : '—'}</span>
        </div>
        {failed.hubs && !hubs && <Retry what="the public hubs" onClick={load} />}
        {hubs?.hubs.length === 0 && <div style={{ fontSize: 13, color: '#646A75' }}>No public chargers found in the area.</div>}
        <div style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(220px, 1fr))', gap: 10 }}>{hubs?.hubs.map((h) => <HubCard key={h.id} h={h} />)}</div>
      </section>
    </>
  );
}
