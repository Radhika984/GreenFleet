import { useCallback, useEffect, useRef, useState, type CSSProperties, type ReactNode } from 'react';
import { Link, useNavigate, useParams, useSearchParams } from 'react-router-dom';
import { api, ApiError } from '../lib/api';
import { clockText, int, km, plural } from '../lib/format';
import { useOnReconnect, useSocketEvent } from '../lib/socket';
import { ErrBox, MessagePanel, shortName, useZone } from '../command/Queue';
import type { Option } from '../command/types';
import { ago } from '../shell/Search';
import { IconSun } from '../shell/icons';
import { ListItem } from '../shell/ListItem';
import { PLOT, scales, tempAt } from '../incidents/chart';
import { PinnedAxis } from '../shell/PinnedAxis';
import type { IncidentDetail, IncidentItem, IncidentList } from '../incidents/types';
import '../incidents/incidents.css';

/**
 * Incidents (Incident.dc.html; screenshots 06–08; design-lock §3.3): the open / resolved list, and
 * one incident's facts, chart, timeline and charger scores, all from the server. On narrow screens
 * the list and the incident are separate views (/incidents and /incidents/:id).
 */

type Tab = 'open' | 'resolved';
const REROUTABLE = new Set(['battery_heat', 'low_charge']);
const num = (v: unknown): number | null => (typeof v === 'number' && Number.isFinite(v) ? v : null);
const str = (v: unknown): string | null => (typeof v === 'string' && v ? v : null);
const hhmm = (at: Date | string | number, zone: string) => clockText(at, zone).slice(0, 5);
const errText = (e: unknown) => (e instanceof ApiError ? e.message : 'Something went wrong.');

// ---- facts ------------------------------------------------------------------------------------

function Fact({ label, value, sub, ok }: { label: string; value: string; sub: string; ok?: boolean }) {
  return (
    <div className="card" style={{ padding: '12px 14px', minWidth: 0 }}>
      <div style={{ fontSize: 12, color: '#646A75' }}>{label}</div>
      <div className="mono" style={{ fontSize: 20, fontWeight: 500, marginTop: 2 }}>{value}</div>
      <div style={{ fontSize: 12, color: ok ? '#13795B' : '#646A75' }}>{sub}</div>
    </div>
  );
}

/** What was caught, by type (the design draws the heat incident; the others use the same tile). */
function caught(i: IncidentDetail): { label: string; value: string; sub: string; ok?: boolean } {
  const f = i.facts ?? {};
  const place = str(f.place) ?? str(f.street);
  switch (i.type) {
    case 'low_charge': {
      const soc = num(f.soc);
      const drops = num(f.dropsLeft);
      return { label: 'Caught at', value: soc !== null ? `${Math.round(soc)}%` : '—', sub: drops !== null ? `${plural(drops, 'drop')} left` : 'charge left' };
    }
    case 'idle':
      return { label: 'Caught at', value: `${Math.floor(num(f.idleMin) ?? 0)} min`, sub: place ? `stopped at ${place}` : 'stopped at a drop' };
    case 'telemetry_delay':
      return { label: 'Caught at', value: `${Math.floor(num(f.silentMin) ?? 0)} min`, sub: 'without telemetry' };
    case 'driver_report':
      return { label: 'Reported', value: str(f.issue) ?? 'Problem', sub: 'from the driver app' };
    case 'pack_hot':
      return { label: 'Caught at', value: num(f.caughtC) !== null ? `${num(f.caughtC)!.toFixed(1)}°C` : '—', sub: `at the ${num(f.guardC) ?? 45}°C guard` };
    default: {
      const c = num(f.caughtC);
      const m = num(f.marginC);
      return { label: 'Caught at', value: c !== null ? `${c.toFixed(1)}°C` : '—', sub: m === null ? '' : m >= 0 ? `${m.toFixed(1)}°C under the limit` : `${(-m).toFixed(1)}°C over the limit`, ok: m !== null && m >= 0 };
    }
  }
}

function Facts({ i }: { i: IncidentDetail }) {
  const zone = useZone();
  const f = i.facts ?? {};
  const limit = num(f.limitC) ?? 50;
  const crossAt = num(f.forecastAt) ?? i.chart?.forecastAt ?? null;
  const trend = num(f.forecastAt) !== null ? num(f.trendCPerMin) : (i.chart?.trendCPerMin ?? num(f.trendCPerMin));
  // The trend is per minute of van time (the pack's real rate); a forecast made while the van ran at
  // demo pace says so, as its crossing time is on the clock at that pace (like the arrival).
  const scale = num(f.forecastAt) !== null ? (num(f.timeScale) ?? 1) : (i.chart?.forecastScale ?? 1);
  const decision = num(f.decisionMs);
  const scored = num(f.candidatesScored) ?? i.candidates.length;
  const ack = num(f.ackMs);
  // Tenths as designed; a decision faster than 0.05 s shows its milliseconds instead of "0.0 s".
  const secs = (ms: number) => (ms < 50 ? `${Math.max(1, Math.round(ms))} ms` : `${(ms / 1000).toFixed(1)} s`);
  return (
    <div style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(170px, 1fr))', gap: 12 }}>
      <Fact {...caught(i)} />
      {i.type === 'battery_heat' && (
        <Fact label="Forecast" value={crossAt !== null ? `${limit}°C at ${hhmm(crossAt, zone)}` : '—'} sub={trend !== null ? `trend ${trend >= 0 ? '+' : '−'}${Math.abs(trend).toFixed(1)}°C/min${scale > 1 ? ` · demo time ×${scale}` : ''}` : 'too early to forecast'} />
      )}
      {REROUTABLE.has(i.type) && (
        <>
          <Fact label="Decision time" value={decision !== null ? secs(decision) : '—'} sub={decision === null && i.managedBy === 'approval' ? 'waiting for your approval' : `${plural(scored, 'charger')} scored`} />
          <Fact label="Driver acknowledged" value={ack !== null ? secs(ack) : '—'} sub={ack !== null ? `via ${str(f.ackDevice) ?? 'driver app'}` : i.reroute?.routeId ? 'waiting for the driver' : 'no reroute sent'} />
        </>
      )}
    </div>
  );
}

// ---- chart ------------------------------------------------------------------------------------

function Chart({ i }: { i: IncidentDetail }) {
  const zone = useZone();
  const c = i.chart!;
  const det = new Date(i.detectedAt ?? i.openedAt).getTime();
  const s = scales(c, det);
  const at = (t: number, v: number) => `${s.x(t).toFixed(1)},${s.y(v).toFixed(1)}`;
  const seen = c.points.filter(([t]) => t >= s.from);
  const detC = tempAt(c.points, det);
  const dx = s.x(det);
  // The forecast starts where it was made: at the detection, or later when the alarm came first.
  const madeAt = c.forecastMadeAt ?? det;
  const madeC = tempAt(c.points, madeAt);
  const z = num(i.facts?.z);
  const did = i.reroute?.routeId || i.events.some((e) => e.kind === 'reroute') ? 'reroute sent' : i.managedBy === 'approval' ? 'awaiting approval' : 'alert only';
  const tipX = dx - 162 >= PLOT.left ? dx - 162 : dx + 6;
  const summary = `Battery temperature of ${i.vanId}. ${detC !== null ? `Detected at ${detC.toFixed(1)} degrees at ${hhmm(det, zone)}. ` : ''}${c.forecastAt ? `Forecast crosses ${c.limitC} degrees at ${hhmm(c.forecastAt, zone)}.` : 'No crossing forecast.'}`;
  const key = { display: 'flex', alignItems: 'center', gap: 6 } as const;
  // On a phone the chart scrolls inside its card: it opens on the detection and its label.
  const scroller = useRef<HTMLDivElement>(null);
  const middle = (Math.min(tipX, dx) + Math.max(tipX + 156, dx)) / 2 / 640;
  useEffect(() => {
    const el = scroller.current;
    if (el && el.scrollWidth > el.clientWidth) el.scrollLeft = middle * el.scrollWidth - el.clientWidth / 2;
  }, [i.code]); // once per incident: live points never move the reader's own scroll
  return (
    <section style={{ background: '#14161A', color: '#FFFFFF', borderRadius: 16, padding: '18px 20px' }}>
      <div style={{ display: 'flex', flexWrap: 'wrap', justifyContent: 'space-between', alignItems: 'baseline', gap: 8 }}>
        <h3 style={{ margin: 0, fontSize: 15, fontWeight: 600 }}>Battery temperature, last 30 min</h3>
        <div style={{ display: 'flex', flexWrap: 'wrap', columnGap: 14, rowGap: 4, fontSize: 12, color: '#C9CDD4' }}>
          <span style={key}><span style={{ width: 14, height: 2, background: '#E8E6DF' }} />Measured</span>
          <span style={key}><span style={{ width: 14, height: 0, borderTop: '2px dashed #FF8A70' }} />Forecast</span>
          <span style={key}><span style={{ width: 14, height: 8, background: '#1F3A2E' }} />{i.vanId}'s normal range</span>
        </div>
      </div>
      <div className="gf-inc-chart" ref={scroller}>
        <div className="gf-pin-wrap" style={{ marginTop: 8 }}>
        <PinnedAxis viewH={220} ground="#14161A">
          <g fontFamily="var(--mono)" fontSize="10" fill="#8B919C">
            {s.yTicks.map((v) => <text key={v} x="0" y={s.y(v) + 4}>{v}°</text>)}
            <text x="0" y={s.y(c.limitC) + 4} fill="#FF8A70">{c.limitC}°</text>
          </g>
        </PinnedAxis>
        <svg viewBox="0 0 640 220" width="100%" role="img" aria-label={summary} style={{ display: 'block' }}>
          <g fontFamily="var(--mono)" fontSize="10" fill="#8B919C">
            {s.yTicks.map((v) => <text key={v} x="0" y={s.y(v) + 4}>{v}°</text>)}
            <text x="0" y={s.y(c.limitC) + 4} fill="#FF8A70">{c.limitC}°</text>
            {s.xLabels.map((l) => <text key={l.t} x={l.x.toFixed(1)} y="214">{hhmm(l.t, zone)}</text>)}
          </g>
          {c.band && <rect data-part="band" x={PLOT.left} y={s.y(c.band.hi).toFixed(1)} width={PLOT.right - PLOT.left} height={(s.y(c.band.lo) - s.y(c.band.hi)).toFixed(1)} fill="#1F3A2E" />}
          <path d={s.yTicks.map((v) => `M${PLOT.left} ${s.y(v).toFixed(1)}H${PLOT.right}`).join('')} stroke="#2A2D33" />
          <path data-part="limit" d={`M${PLOT.left} ${s.y(c.limitC).toFixed(1)}H${PLOT.right}`} stroke="#FF8A70" strokeWidth="1.5" strokeDasharray="5 4" />
          <polyline data-part="measured" points={seen.map(([t, v]) => at(t, v)).join(' ')} fill="none" stroke="#E8E6DF" strokeWidth="2.2" strokeLinejoin="round" />
          {c.forecastAt !== null && madeC !== null && (
            <polyline data-part="forecast" points={`${at(madeAt, madeC)} ${at(c.forecastAt, c.limitC)}`} fill="none" stroke="#FF8A70" strokeWidth="2.2" strokeDasharray="5 4" />
          )}
          <path d={`M${dx.toFixed(1)} 20V190`} stroke="#8FA3FF" strokeWidth="1.2" strokeDasharray="3 3" />
          {detC !== null && <circle data-part="detected" cx={dx.toFixed(1)} cy={s.y(detC).toFixed(1)} r="5" fill="#14161A" stroke="#FF8A70" strokeWidth="2.5" />}
          <rect x={tipX.toFixed(1)} y="14" width="156" height="34" rx="7" fill="#FFFFFF" />
          <text x={(tipX + 10).toFixed(1)} y="28" fontFamily="var(--sans)" fontSize="11" fill="#14161A" fontWeight="600">Detected {clockText(det, zone)}</text>
          <text x={(tipX + 10).toFixed(1)} y="41" fontFamily="var(--mono)" fontSize="10" fill="#4A505A">{z !== null ? `z ${z.toFixed(1)} · ` : ''}{did}</text>
        </svg>
        </div>
      </div>
    </section>
  );
}

// ---- timeline and scores -------------------------------------------------------------------------

const EVENT_COLOUR: Record<string, string> = {
  rising: '#D98A0B', approval: '#D98A0B', derate: '#D98A0B', detected: '#E8492F', reroute: '#2347E6',
  acknowledged: '#13795B', arrived: '#13795B', derate_end: '#13795B', fault_cleared: '#13795B', resolved: '#13795B',
};

function Timeline({ i }: { i: IncidentDetail }) {
  const zone = useZone();
  return (
    <section className="card" style={{ flex: '1 1 320px', minWidth: 0, padding: '16px 18px', boxSizing: 'border-box' }}>
      <h3 style={{ margin: '0 0 12px', fontSize: 15, fontWeight: 600 }}>What happened</h3>
      <ol style={{ listStyle: 'none', margin: 0, padding: 0, display: 'flex', flexDirection: 'column' }}>
        {i.events.map((e, n) => {
          const colour = EVENT_COLOUR[e.kind]; // planned steps and notes: the hollow dot
          const last = n === i.events.length - 1;
          const dot: CSSProperties = { width: 10, height: 10, borderRadius: '50%', marginTop: 4, flex: 'none', boxSizing: 'border-box', ...(colour ? { background: colour } : { border: '2px solid #9AA0A8' }) };
          return (
            <li key={`${e.at}-${e.kind}-${n}`} data-event={e.kind} style={{ display: 'flex', gap: 12 }}>
              <div style={{ display: 'flex', flexDirection: 'column', alignItems: 'center' }}>
                <span style={dot} />
                {!last && <span style={{ flex: 1, width: 2, background: '#EFEDE7', minHeight: 22 }} />}
              </div>
              <div style={{ paddingBottom: last ? 0 : 12, minWidth: 0 }}>
                <div style={{ fontSize: 13, color: e.estimate ? '#4A505A' : undefined }}><span className="mono" style={{ color: '#646A75' }}>{e.estimate ? `~${hhmm(e.at, zone)}` : clockText(e.at, zone)}</span> {e.text}</div>
                {e.sub && <div style={{ fontSize: 12, color: '#646A75' }}>{e.sub}</div>}
              </div>
            </li>
          );
        })}
      </ol>
    </section>
  );
}

function Why({ i }: { i: IncidentDetail }) {
  const chosen = i.candidates.find((c) => c.chosen) ?? null;
  const lead = chosen ?? i.candidates[0]!;
  const cost = i.costs;
  const a = i.avoidedCost;
  return (
    <section className="card" style={{ flex: '1.4 1 420px', minWidth: 0, padding: '16px 18px', boxSizing: 'border-box' }}>
      <div style={{ display: 'flex', flexWrap: 'wrap', justifyContent: 'space-between', alignItems: 'baseline', gap: 8, marginBottom: 10 }}>
        <h3 style={{ margin: 0, fontSize: 15, fontWeight: 600 }} title={lead.name}>Why {shortName(lead.name)}</h3>
        <span style={{ fontSize: 12, color: '#646A75' }}>Distance 50% · wait 30% · charge on arrival 20%</span>
      </div>
      <div style={{ overflowX: 'auto', border: '1px solid #EFEDE7', borderRadius: 10 }}>
        <table className="gf-why">
          <thead><tr><th>Charger</th><th>Distance</th><th>Wait</th><th>On arrival</th><th style={{ textAlign: 'right' }}>Score</th></tr></thead>
          <tbody>
            {i.candidates.map((c) => (
              <tr key={c.optionId} style={c.chosen ? { background: '#F5F7FF' } : undefined}>
                <td style={{ fontWeight: c.chosen ? 600 : undefined }} title={c.name}>
                  {shortName(c.name)}
                  {c.chosen && <> <span style={{ fontSize: 11, fontWeight: 500, color: '#1B39C2', background: '#DCE3FB', borderRadius: 999, padding: '1px 7px', marginLeft: 4 }}>Chosen</span></>}
                </td>
                <td className="mono">{km(c.distanceKm)}</td>
                <td className="mono" style={c.waitMin > 10 ? { color: '#8A4D00' } : undefined}>{Math.round(c.waitMin)} min</td>
                <td className="mono">{Math.round(c.arrivalPct)}%</td>
                <td className="mono" style={{ textAlign: 'right', fontWeight: c.chosen ? 500 : undefined }}>{c.score.toFixed(2)}</td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>
      {(a || chosen) && (
        <div style={{ display: 'flex', flexWrap: 'wrap', gap: 12, marginTop: 14 }}>
          {a && (
            <div style={{ flex: '1 1 160px', background: '#E6F4EE', borderRadius: 10, padding: '10px 12px' }}>
              <div style={{ fontSize: 12, color: '#13795B', fontWeight: 600 }}>Likely avoided</div>
              <div style={{ fontSize: 13, marginTop: 2 }}>{a.label}, est. ₹{int(a.value)}+</div>
            </div>
          )}
          {chosen && (
            <div style={{ flex: '1 1 160px', background: '#F5F4EF', borderRadius: 10, padding: '10px 12px' }}>
              <div style={{ fontSize: 12, color: '#4A505A', fontWeight: 600 }}>Cost of the detour</div>
              <div style={{ fontSize: 13, marginTop: 2 }}>{cost?.detourMin != null ? `${cost.detourMin >= 0 ? '+' : '−'}${Math.abs(cost.detourMin)} min · ${plural(cost.lateDrops ?? 0, 'delivery', 'deliveries')} late` : '—'}</div>
            </div>
          )}
        </div>
      )}
    </section>
  );
}

// ---- header and override -------------------------------------------------------------------------

function StatusPill({ i }: { i: IncidentDetail }) {
  const pill = (bg: string, fg: string, children: ReactNode) => (
    <span data-testid="status-pill" style={{ display: 'inline-flex', alignItems: 'center', gap: 6, height: 26, padding: '0 10px', borderRadius: 999, background: bg, color: fg, fontWeight: 500 }}>{children}</span>
  );
  if (i.state === 'resolved') return pill('#E6F4EE', '#13795B', 'Resolved');
  if (i.managedBy === 'autopilot') return pill('#EEF1FE', '#1B39C2', <><IconSun size={14} />Handled by Autopilot</>);
  if (i.managedBy === 'approval') return pill('#FDF3E2', '#8A4D00', 'Waiting for your approval');
  if (i.managedBy === 'dispatcher') return pill('#F0F0EC', '#4A505A', `Handled by ${str(i.facts?.handledByName) ?? 'a dispatcher'}`);
  return pill('#F0F0EC', '#4A505A', 'Alert only');
}

/** 07: up to 2 real alternatives and the depot, never the charger the van is already going to. */
function Override({ i, onClose, onDone }: { i: IncidentDetail; onClose: () => void; onDone: () => void }) {
  const [opts, setOpts] = useState<Option[] | null>(null);
  const [pick, setPick] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const current = i.reroute?.routeId ? i.reroute.optionId : null;

  useEffect(() => {
    let live = true;
    api<{ options: Option[]; depot: Option | null }>(`/incidents/${i.code}/options`).then(
      (r) => {
        if (!live) return;
        const list = [...r.options.filter((o) => o.optionId !== current).slice(0, 2), ...(r.depot && r.depot.optionId !== current ? [r.depot] : [])];
        setOpts(list);
        setPick(list[0]?.optionId ?? '');
        if (!list.length) setError('No other charger can be reached from here.');
      },
      (e: unknown) => { if (live) { setOpts([]); setError(errText(e)); } },
    );
    return () => { live = false; };
  }, [i.code, current]);

  const confirm = async () => {
    setBusy(true);
    setError(null);
    try {
      await api(`/incidents/${i.code}/override`, { method: 'POST', body: { optionId: pick } });
      onDone();
    } catch (e) {
      setError(errText(e));
      setBusy(false);
    }
  };

  return (
    <div className={`card gf-override${error ? ' err' : ''}`} role="dialog" aria-label="Override reroute" style={{ padding: 16, display: 'flex', flexWrap: 'wrap', alignItems: 'center', gap: 12, borderColor: '#C9D3FA', boxShadow: '0 0 0 3px #EEF1FE' }}>
      <div style={{ flex: '1 1 260px', minWidth: 200 }}>
        <div style={{ fontWeight: 600 }}>Send {i.vanId} somewhere else?</div>
        <div style={{ fontSize: 13, color: '#646A75' }}>The driver gets the new route at once. Autopilot stops managing this incident.</div>
      </div>
      {opts === null && <div style={{ fontSize: 13, color: '#646A75' }}>Loading…</div>}
      {!!opts?.length && <div className="gf-override-opts">{opts.map((o) => (
        <label key={o.optionId} className="gf-check" title={`${o.name} · ${km(o.km)} · ${Math.round(o.waitMin)} min wait`} style={{ display: 'flex', alignItems: 'center', gap: 8, fontSize: 13 }}>
          <input type="radio" name="dest" checked={pick === o.optionId} onChange={() => setPick(o.optionId)} />{shortName(o.name)}
        </label>
      ))}</div>}
      {error && <div style={{ flex: '1 1 100%' }}><ErrBox>{error}</ErrBox></div>}
      {/* Cancel and Confirm stay together at the right, as designed (07); only the options wrap. */}
      <div style={{ display: 'flex', gap: 12, marginLeft: 'auto', flex: 'none' }}>
        <button type="button" className="btn" onClick={onClose}>Cancel</button>
        {!!opts?.length && <button type="button" className="btn pri" disabled={busy || !pick} onClick={() => void confirm()}>Confirm override</button>}
      </div>
    </div>
  );
}

function Detail({ i, openOverride, onChanged }: { i: IncidentDetail; openOverride: boolean; onChanged: () => void }) {
  const zone = useZone();
  const canReroute = i.state === 'open' && REROUTABLE.has(i.type) && i.managedBy !== 'alert';
  const [panel, setPanel] = useState<'override' | 'message' | null>(openOverride && canReroute ? 'override' : null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const driver = str(i.facts?.driverName);
  const canApprove = canReroute && i.managedBy === 'approval' && i.candidates.length > 0;

  // The incident was resolved while the panel was open: there is nothing left to override.
  useEffect(() => { if (!canReroute) setPanel((p) => (p === 'override' ? null : p)); }, [canReroute]);

  const approve = async () => {
    setBusy(true);
    setError(null);
    try {
      await api(`/incidents/${i.code}/approve`, { method: 'POST', body: {} });
      onChanged();
    } catch (e) {
      setError(errText(e));
    } finally {
      setBusy(false);
    }
  };

  return (
    <>
      <header style={{ display: 'flex', flexWrap: 'wrap', justifyContent: 'space-between', alignItems: 'flex-start', gap: 12 }}>
        <div style={{ minWidth: 0 }}>
          <div className="gf-crumb" style={{ fontSize: 13, color: '#646A75' }}><Link to="/incidents" className="gf-touch">Incidents</Link> / <span className="mono">{i.code}</span></div>
          <h2 style={{ margin: '4px 0 0', fontSize: 24, fontWeight: 600, letterSpacing: -0.3 }}>{i.title} · <Link to={`/vehicles/${i.vanId}`} className="gf-touch" style={{ color: 'inherit' }}>{i.vanId}</Link></h2>
          <div style={{ display: 'flex', flexWrap: 'wrap', alignItems: 'center', gap: 10, marginTop: 8, fontSize: 13, color: '#4A505A' }}>
            <StatusPill i={i} />
            <span>Opened <span className="mono">{clockText(i.openedAt, zone)}</span></span><span>·</span>
            <span>{driver ? `Driver ${driver}` : i.driverNow ? 'Driver not recorded' : 'No driver assigned'}</span><span>·</span>
            <span>Policy “{i.policyText}”</span>
          </div>
        </div>
        <div style={{ display: 'flex', flexWrap: 'wrap', gap: 8 }}>
          <button type="button" className="btn" aria-expanded={panel === 'message'} onClick={() => setPanel('message')}>Message driver</button>
          {canReroute && <button type="button" className="btn" aria-expanded={panel === 'override'} onClick={() => setPanel('override')}>Override reroute</button>}
          {canApprove && <button type="button" className="btn" disabled={busy} onClick={() => void approve()}>Approve reroute</button>}
          <Link className="btn pri" to={`/vehicles/${i.vanId}?tab=maintenance&incident=${i.code}`}>Create work order</Link>
        </div>
      </header>
      {error && <ErrBox>{error}</ErrBox>}
      {panel === 'override' && canReroute && <Override i={i} onClose={() => setPanel(null)} onDone={() => { setPanel(null); onChanged(); }} />}
      {panel === 'message' && <MessagePanel vanId={i.vanId} driver={i.driverNow} onClose={() => setPanel(null)} />}
      <Facts i={i} />
      {i.chart && i.chart.points.length > 1 && <Chart i={i} />}
      <div style={{ display: 'flex', flexWrap: 'wrap', gap: 16, alignItems: 'flex-start' }}>
        <Timeline i={i} />
        {i.candidates.length > 0 && <Why i={i} />}
      </div>
    </>
  );
}

// ---- page -------------------------------------------------------------------------------------

export function Incidents() {
  const { id } = useParams();
  const nav = useNavigate();
  const [query] = useSearchParams();
  const [tab, setTab] = useState<Tab>('open');
  const [lists, setLists] = useState<Partial<Record<Tab, IncidentItem[]>>>({});
  const [counts, setCounts] = useState<{ open: number; resolved: number } | null>(null);
  const [listFailed, setListFailed] = useState(false);
  const [first, setFirst] = useState<string | null>(null);
  const [detail, setDetail] = useState<IncidentDetail | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [, tick] = useState(0);
  // With no incident in the URL, the newest open one is shown beside the list, and stays while others open.
  const sel = id ?? first;

  const loadList = useCallback(() => {
    for (const t of ['open', 'resolved'] as const) {
      api<IncidentList>(`/incidents?state=${t}&limit=50`).then(
        (r) => {
          setLists((l) => ({ ...l, [t]: r.items }));
          setCounts(r.counts);
          setListFailed(false);
          if (t === 'open') setFirst((c) => c ?? r.items[0]?.code ?? null);
        },
        () => setListFailed(true),
      );
    }
  }, []);

  const selRef = useRef(sel);
  selRef.current = sel;
  const loadDetail = useCallback(() => {
    const code = selRef.current;
    if (!code) return;
    api<IncidentDetail>(`/incidents/${encodeURIComponent(code)}`).then(
      (d) => { if (selRef.current === code) { setDetail(d); setError(null); } },
      (e: unknown) => {
        if (selRef.current !== code) return;
        const missing = e instanceof ApiError && (e.status === 404 || e.status === 400);
        if (missing) setDetail(null);
        setError(missing ? 'This incident was not found.' : "Couldn't load this incident.");
      },
    );
  }, []);

  useEffect(loadList, [loadList]);
  useEffect(() => { setError(null); loadDetail(); }, [sel, loadDetail]);

  // An incident opened by its link shows in its own tab.
  const shownFor = useRef<string | null>(null);
  useEffect(() => {
    if (!detail || detail.code !== id || shownFor.current === id) return;
    if (shownFor.current === null) setTab(detail.state);
    shownFor.current = id;
  }, [detail, id]);

  // Live: events reload at once; an open incident's chart grows every 10 s; ages tick.
  const soon = useRef(0);
  const changed = useCallback(() => {
    clearTimeout(soon.current);
    soon.current = window.setTimeout(() => { loadList(); loadDetail(); }, 250);
  }, [loadList, loadDetail]);
  useSocketEvent('incident:upsert', changed);
  useSocketEvent('incident:closed', changed);
  useOnReconnect(changed);
  const isOpen = detail?.state === 'open';
  useEffect(() => {
    const t = setInterval(() => { tick((n) => n + 1); if (isOpen) loadDetail(); }, 10_000);
    return () => clearInterval(t);
  }, [isOpen, loadDetail]);

  const items = lists[tab];
  const shown = detail && detail.code === sel ? detail : null;
  const tabStyle = (on: boolean): CSSProperties => ({ flex: 1, height: 34, border: 0, borderRadius: 8, fontSize: 13, fontWeight: 500, ...(on ? { background: '#FFFFFF', color: '#14161A', boxShadow: '0 1px 2px rgba(20,22,26,.08)' } : { background: 'transparent', color: '#4A505A' }) });

  return (
    <div className={`gf-inc${id ? ' one' : ''}`}>
      <section aria-label="Incident list" className="gf-inc-list">
        <h1 style={{ margin: '0 4px', fontSize: 22, fontWeight: 600, letterSpacing: -0.3 }}>Incidents</h1>
        <div role="tablist" aria-label="Incident state" style={{ display: 'flex', gap: 2, padding: 3, background: '#ECEAE3', borderRadius: 10 }}>
          {([['open', 'Open'], ['resolved', 'Resolved']] as const).map(([k, label]) => (
            <button key={k} type="button" role="tab" aria-selected={tab === k} style={tabStyle(tab === k)} onClick={() => setTab(k)}>{label} · {counts ? counts[k] : '—'}</button>
          ))}
        </div>
        {items?.map((it) => (
          <ListItem key={it.code} kind={it.title} tone={it.tone} title={it.sub} sub={it.status} time={ago(it.when)} selected={it.code === sel} onClick={() => nav(`/incidents/${it.code}`)} />
        ))}
        {items?.length === 0 && <div style={{ padding: '12px 14px', fontSize: 13, color: '#646A75' }}>{tab === 'open' ? 'No open incidents.' : 'No resolved incidents yet.'}</div>}
        {!items && listFailed && (
          <>
            <ErrBox>Couldn't load the incidents.</ErrBox>
            <button type="button" className="btn" style={{ alignSelf: 'flex-start' }} onClick={loadList}>Try again</button>
          </>
        )}
      </section>
      <div className="gf-inc-detail">
        {error && (
          <div style={{ display: 'flex', flexDirection: 'column', gap: 10 }}>
            <ErrBox>{error}</ErrBox>
            {shown === null && <div style={{ display: 'flex', gap: 8 }}><button type="button" className="btn" onClick={loadDetail}>Try again</button><Link className="btn" to="/incidents">All incidents</Link></div>}
          </div>
        )}
        {shown
          ? <Detail key={shown.code} i={shown} openOverride={query.get('override') === '1'} onChanged={() => { loadList(); loadDetail(); }} />
          : !error && !sel && lists.open && <div className="card" style={{ padding: '16px 18px', fontSize: 14 }}>Select an incident to see what happened.</div>}
      </div>
    </div>
  );
}
