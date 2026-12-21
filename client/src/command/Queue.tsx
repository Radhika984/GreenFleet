import { useEffect, useRef, useState, type ReactNode } from 'react';
import { Link, useNavigate } from 'react-router-dom';
import { api, ApiError } from '../lib/api';
import { clockText, km, minAgo, minutes, plural } from '../lib/format';
import { useSession } from '../lib/session';
import { IconAlert, IconCheck, IconSun } from '../shell/icons';
import { Dot, toneColours } from '../shell/ListItem';
import type { AttentionCard, Option } from './types';

/**
 * The needs-attention queue (Main.dc.html; design-lock §3.2, L1, §5.3, §5.4, §8): critical first,
 * then newest. Cards for High pack temperature, Telemetry delayed and Driver report are not drawn
 * in the design; they use the Idle card's pattern.
 */

const num = (v: unknown): number | null => (typeof v === 'number' && Number.isFinite(v) ? v : null);
const str = (v: unknown): string | null => (typeof v === 'string' && v ? v : null);

/** Station names in running text: shortened above 32 characters (design-lock §6). */
export function shortName(name: string): string {
  if (name.length <= 32) return name;
  const i = name.indexOf(' - ');
  return i > 0 ? name.slice(i + 3) : name;
}

function Head({ tone, label, right }: { tone: string; label: string; right: string }) {
  const c = toneColours(tone);
  return (
    <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', gap: 8 }}>
      <span style={{ display: 'inline-flex', alignItems: 'center', gap: 6, fontSize: 12, fontWeight: 600, color: c.text }}><Dot colour={c.dot} />{label}</span>
      <span className="mono" style={{ fontSize: 11, color: '#646A75', flex: 'none' }}>{right}</span>
    </div>
  );
}

export function OkStrip({ children }: { children: ReactNode }) {
  return (
    <div className="okstrip" role="status"><IconCheck size={16} />{children}</div>
  );
}

export function ErrBox({ children }: { children: ReactNode }) {
  return <div className="errbox" role="alert"><IconAlert size={16} /><span>{children}</span></div>;
}

/** The inline panel of 07-incident-override (accent border and ring), stacked for the narrow queue. */
function Panel({ label, title, sub, children }: { label: string; title: string; sub: string; children: ReactNode }) {
  return (
    <div className="card" role="dialog" aria-label={label} style={{ padding: 16, display: 'flex', flexWrap: 'wrap', alignItems: 'center', gap: 12, borderColor: '#C9D3FA', boxShadow: '0 0 0 3px #EEF1FE' }}>
      <div style={{ flex: '1 1 260px' }}><div style={{ fontWeight: 600 }}>{title}</div><div style={{ fontSize: 13, color: '#646A75' }}>{sub}</div></div>
      {children}
    </div>
  );
}

/** Choose another (design-lock §5.3): up to 3 real options as radio rows, the best checked. */
function ChooseAnother({ card, onClose, onDone }: { card: AttentionCard; onClose: () => void; onDone: () => void }) {
  const [opts, setOpts] = useState<Option[] | null>(null);
  const [pick, setPick] = useState('');
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const soc = num(card.live?.soc) ?? num(card.facts?.soc);

  useEffect(() => {
    api<{ options: Option[]; depot: Option | null }>(`/incidents/${card.code}/options`).then(
      (r) => {
        const all = [...r.options, ...(r.depot ? [r.depot] : [])].sort((a, b) => b.score - a.score).slice(0, 3);
        setOpts(all);
        setPick(all[0]?.optionId ?? '');
      },
      (e: unknown) => {
        setOpts([]);
        setError(e instanceof ApiError && e.body.code === 'NO_OPTIONS' ? `No other charger can be reached with ${soc !== null ? Math.round(soc) : '—'}% charge.` : e instanceof ApiError ? e.message : String(e));
      },
    );
  }, [card.code, soc]);

  const confirm = async () => {
    setBusy(true);
    setError(null);
    try {
      await api(`/incidents/${card.code}/approve`, { method: 'POST', body: { optionId: pick } });
      onDone();
    } catch (e) {
      setError(e instanceof ApiError ? e.message : String(e));
    } finally {
      setBusy(false);
    }
  };

  return (
    <Panel label="Choose another stop" title={`Choose another stop for ${card.vanId}`} sub="Scored like a reroute. The driver is notified when you confirm.">
      {opts === null && <div style={{ flex: '1 1 100%', fontSize: 13, color: '#646A75' }}>Loading…</div>}
      {opts && opts.length > 0 && (
        <div style={{ flex: '1 1 100%', display: 'flex', flexDirection: 'column', gap: 8 }}>
          {opts.map((o) => (
            <label key={o.optionId} className="gf-check" style={{ display: 'flex', alignItems: 'center', gap: 8, fontSize: 13, minWidth: 0 }} title={o.name}>
              <input type="radio" name={`choose-${card.code}`} checked={pick === o.optionId} onChange={() => setPick(o.optionId)} />
              <span className="gf-ellipsis">{o.name} · {km(o.km)} · {Math.round(o.waitMin)} min wait</span>
            </label>
          ))}
        </div>
      )}
      {error && <div style={{ flex: '1 1 100%' }}><ErrBox>{error}</ErrBox></div>}
      <button type="button" className="btn" onClick={onClose}>Cancel</button>
      {opts && opts.length > 0 && <button type="button" className="btn pri" disabled={busy || !pick} onClick={confirm}>Confirm</button>}
    </Panel>
  );
}

/** Message driver (design-lock §5.4). */
export function MessagePanel({ vanId, driver, onClose }: { vanId: string; driver: string | null; onClose: () => void }) {
  const [text, setText] = useState('');
  const [busy, setBusy] = useState(false);
  const [sent, setSent] = useState<string | null>(null);
  const [error, setError] = useState(false);
  const [noDriver, setNoDriver] = useState(!driver);
  // The parent re-renders every second (live clock): keep the 4 s close timer from restarting.
  const closeRef = useRef(onClose);
  closeRef.current = onClose;
  const zone = useZone();

  useEffect(() => {
    if (!sent) return;
    const t = setTimeout(() => closeRef.current(), 4000);
    return () => clearTimeout(t);
  }, [sent]);

  const send = async () => {
    setBusy(true);
    setError(false);
    try {
      const r = await api<{ sentAt: string }>('/messages', { method: 'POST', body: { vanCode: vanId, text: text.trim() } });
      setSent(clockText(r.sentAt, zone));
    } catch (e) {
      if (e instanceof ApiError && e.body.code === 'NO_DRIVER') setNoDriver(true);
      else setError(true);
    } finally {
      setBusy(false);
    }
  };

  return (
    <Panel label="Message driver" title={`Message ${driver ?? 'driver'} (${vanId})`} sub="Shows on the driver's phone at once.">
      {noDriver ? (
        <div style={{ flex: '1 1 100%' }}><div className="notebox">{vanId} has no driver assigned.</div></div>
      ) : (
        <textarea aria-label="Message" value={text} onChange={(e) => setText(e.target.value)} maxLength={500} disabled={!!sent} style={{ flex: '1 1 100%', minHeight: 80, border: '1px solid #D5D1C6', borderRadius: 9, padding: '10px 12px', fontSize: 13, fontFamily: 'inherit', boxSizing: 'border-box', resize: 'vertical' }} />
      )}
      {error && <div style={{ flex: '1 1 100%' }}><ErrBox>Couldn't send the message. Try again.</ErrBox></div>}
      {sent ? (
        <div style={{ flex: '1 1 100%' }}><OkStrip>Sent · <span className="mono">{sent}</span></OkStrip></div>
      ) : (
        <>
          <button type="button" className="btn" onClick={onClose}>Cancel</button>
          {!noDriver && <button type="button" className="btn pri" disabled={busy || !text.trim()} onClick={send}>Send</button>}
        </>
      )}
    </Panel>
  );
}

/** The org time zone for clock texts (data-api §6: the client formats times in it). */
export const useZone = () => useSession().me?.org.timeZone ?? 'Asia/Kolkata';

function Box({ children }: { children: ReactNode }) {
  return (
    <div style={{ display: 'flex', gap: 10, padding: '10px 12px', background: '#EEF1FE', borderRadius: 10, fontSize: 13, lineHeight: 1.45 }}>
      <IconSun size={16} stroke="#2347E6" style={{ flex: 'none', marginTop: 2 }} />
      <div>{children}</div>
    </div>
  );
}

function Stat({ label, value, hot }: { label: string; value: string; hot?: boolean }) {
  return (
    <div style={{ background: hot ? '#FDF4F1' : '#F5F4EF', borderRadius: 9, padding: '8px 10px', minWidth: 0 }}>
      <div style={{ fontSize: 11, color: '#646A75' }}>{label}</div>
      <div className="mono" style={{ fontSize: 16, fontWeight: 500, color: hot ? '#B4301A' : undefined }}>{value}</div>
    </div>
  );
}

function CriticalCard({ card, now, onChanged }: { card: AttentionCard; now: number; onChanged: () => void }) {
  const nav = useNavigate();
  const f = card.facts ?? {};
  const zone = useZone();
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const packC = num(card.live?.tp) ?? num(f.caughtC);
  const z = num(f.z);
  const limitC = num(f.limitC) ?? 50;
  // An early alarm comes before a crossing can be forecast: then the live forecast.
  const forecastAt = num(f.forecastAt) ?? num(card.live?.forecastAt);
  const hitsMin = forecastAt !== null ? Math.max(0, Math.round((forecastAt - now) / 60_000)) : null;
  const place = [str(f.street), str(f.place)].filter(Boolean).join(', ');
  const driver = str(f.driverName);
  const ackAt = str(f.acknowledgedAt);
  const r = card.reroute;
  const routeText = r ? <> to <span title={r.name}>{shortName(r.name)}</span>, {km(r.km)}, {plural(r.free, 'bay')} free. </> : null;
  const ack = ackAt ? <>Driver acknowledged at <span className="mono">{clockText(ackAt, zone)}</span>.</> : <>Waiting for the driver to acknowledge.</>;

  let box: ReactNode;
  if (r && card.managedBy === 'autopilot') box = <><b style={{ fontWeight: 600 }}>Autopilot rerouted</b>{routeText}{ack}</>;
  else if (r) box = <><b style={{ fontWeight: 600 }}>Rerouted by {str(f.handledByName) ?? 'a dispatcher'}</b>{routeText}{ack}</>;
  else if (card.managedBy === 'approval') box = <><b style={{ fontWeight: 600 }}>Waiting for your approval.</b>{card.best ? <> Best option: <span title={card.best.name}>{shortName(card.best.name)}</span>, {km(card.best.km)}.</> : ' No charger can be reached.'}</>;
  else box = <><b style={{ fontWeight: 600 }}>Alert only.</b>{card.best ? <> Best option: <span title={card.best.name}>{shortName(card.best.name)}</span>, {km(card.best.km)}.</> : null}</>;

  const approve = async () => {
    setBusy(true);
    setError(null);
    try {
      await api(`/incidents/${card.code}/approve`, { method: 'POST', body: {} });
      onChanged();
    } catch (e) {
      setError(e instanceof ApiError ? e.message : String(e));
    } finally {
      setBusy(false);
    }
  };

  return (
    <article className="card" data-card={card.code} style={{ padding: 16, display: 'flex', flexDirection: 'column', gap: 12, borderColor: '#F1B8AB', boxShadow: '0 0 0 3px #FDECE8' }}>
      <Head tone="critical" label={`Critical · ${card.title}`} right={minAgo(card.openedAt, now)} />
      <div style={{ minWidth: 0 }}>
        <div style={{ fontSize: 16, fontWeight: 600 }}>{card.vanId} {str(f.plate) && <span className="mono" style={{ fontSize: 12, color: '#646A75', fontWeight: 400 }}>{str(f.plate)}</span>}</div>
        <div className="gf-ellipsis" style={{ fontSize: 12, color: '#646A75' }}>{driver ? `Driver ${driver}` : 'No driver assigned'}{place ? ` · near ${place}` : ''}</div>
      </div>
      <div style={{ display: 'grid', gridTemplateColumns: 'repeat(3, minmax(0, 1fr))', gap: 8 }}>
        <Stat label="Battery" value={packC !== null ? `${packC.toFixed(1)}°C` : '—'} hot />
        <Stat label="vs normal" value={z !== null ? `z ${z.toFixed(1)}` : '—'} />
        <Stat label={`Hits ${limitC}°C`} value={hitsMin !== null ? `~${hitsMin} min` : '—'} />
      </div>
      <Box>{box}</Box>
      {error && <ErrBox>{error}</ErrBox>}
      <div style={{ display: 'flex', gap: 8 }}>
        {!r && card.managedBy === 'approval' && card.best
          ? <button type="button" className="btn pri" style={{ flex: 1 }} disabled={busy} onClick={approve}>Approve reroute</button>
          : <Link className="btn pri" to={`/incidents/${card.code}`} style={{ flex: 1 }}>Open incident</Link>}
        <button type="button" className="btn" style={{ flex: 1 }} onClick={() => nav(`/incidents/${card.code}?override=1`)}>Override</button>
      </div>
    </article>
  );
}

function LowChargeCard({ card, now, onChanged }: { card: AttentionCard; now: number; onChanged: () => void }) {
  const f = card.facts ?? {};
  const [choose, setChoose] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const soc = num(f.soc) !== null ? Math.round(num(f.soc)!) : null; // whole percents, as designed ("14%")
  const drops = num(f.dropsLeft);
  const b = card.best;
  const stop = b ? (b.kind === 'depot' ? (b.bayN !== null ? `depot bay ${b.bayN}` : 'the depot') : shortName(b.name)) : null;
  const approved = !!card.reroute;

  const approve = async () => {
    setBusy(true);
    setError(null);
    try {
      await api(`/incidents/${card.code}/approve`, { method: 'POST', body: b ? { optionId: b.optionId } : {} });
      onChanged();
    } catch (e) {
      setError(e instanceof ApiError ? e.message : String(e));
    } finally {
      setBusy(false);
    }
  };

  return (
    <>
      <article className="card" data-card={card.code} style={{ padding: '14px 16px', display: 'flex', flexDirection: 'column', gap: 10 }}>
        <Head tone="watch" label={card.title} right={minAgo(card.openedAt, now)} />
        <div style={{ fontSize: 14 }}>
          <b style={{ fontWeight: 600 }}>{card.vanId}</b> at {soc ?? '—'}%{drops !== null ? ` with ${plural(drops, 'drop')} left` : ''}.
          {stop ? <> Suggested: top up at <span title={b?.name}>{stop}</span>{b?.afterDrop ? ` after drop ${b.afterDrop}` : ''}{b?.addsMin ? ` (adds ${Math.round(b.addsMin)} min)` : ''}.</> : ' No charger can be reached.'}
        </div>
        {error && <ErrBox>{error}</ErrBox>}
        {approved ? (
          <OkStrip>Approved · driver notified</OkStrip>
        ) : (
          <div style={{ display: 'flex', gap: 8 }}>
            <button type="button" className="btn pri" style={{ flex: 1 }} disabled={busy || !b} onClick={approve}>Approve plan</button>
            <button type="button" className="btn" style={{ flex: 1 }} aria-expanded={choose} onClick={() => setChoose(true)}>Choose another</button>
          </div>
        )}
      </article>
      {choose && !approved && <ChooseAnother card={card} onClose={() => setChoose(false)} onDone={() => { setChoose(false); onChanged(); }} />}
    </>
  );
}

/** Idle at drop, and the undrawn watch cards in the same pattern. */
function WatchCard({ card, now }: { card: AttentionCard; now: number }) {
  const f = card.facts ?? {};
  const [msg, setMsg] = useState(false);
  const driver = str(f.driverName);
  let right = minAgo(card.openedAt, now);
  let body: ReactNode;
  let action: 'message' | 'open' = 'open';
  const v = <b style={{ fontWeight: 600 }}>{card.vanId}</b>;
  switch (card.kind) {
    case 'idle': {
      const since = num(f.idleSince);
      right = minutes(since !== null ? (now - since) / 60_000 : (num(f.idleMin) ?? 0));
      body = <>{v} waiting at {str(f.place) ?? str(f.street) ?? 'a drop'}.</>;
      action = 'message';
      break;
    }
    case 'pack_hot':
      body = <>{v} pack at {num(f.caughtC)?.toFixed(1) ?? '—'}°C, at or above the {num(f.guardC) ?? 45}°C guard.</>;
      break;
    case 'telemetry_delay':
      body = <>{v} has sent no telemetry for {minutes(num(f.silentMin) ?? 0)}.</>;
      break;
    case 'driver_report':
      body = <>{v} reported: {str(f.issue) ?? 'a problem'}.{card.status.startsWith('Driver: ') ? <> Driver note: “{card.status.slice(8)}”</> : null}</>;
      action = 'message';
      break;
    default:
      body = <>{v} · {card.sub}</>;
  }
  return (
    <>
      <article className="card" data-card={card.code} style={{ padding: '14px 16px', display: 'flex', flexDirection: 'column', gap: 6 }}>
        <Head tone={card.severity === 'critical' ? 'critical' : 'watch'} label={card.title} right={right} />
        <div style={{ fontSize: 14 }}>{body}</div>
        {action === 'message'
          ? <button type="button" className="gf-link gf-touch" style={{ fontSize: 13, alignSelf: 'flex-start' }} aria-expanded={msg} onClick={() => setMsg(true)}>Message driver</button>
          : <Link to={`/incidents/${card.code}`} className="gf-touch" style={{ fontSize: 13, alignSelf: 'flex-start' }}>Open incident</Link>}
      </article>
      {msg && <MessagePanel vanId={card.vanId} driver={driver} onClose={() => setMsg(false)} />}
    </>
  );
}

export function Queue({ cards, failed, onRetry, onChanged }: { cards: AttentionCard[] | null; failed: boolean; onRetry: () => void; onChanged: () => void }) {
  const [now, setNow] = useState(Date.now());
  const timer = useRef(0);
  useEffect(() => {
    timer.current = window.setInterval(() => setNow(Date.now()), 15_000);
    return () => clearInterval(timer.current);
  }, []);
  useEffect(() => setNow(Date.now()), [cards]);

  return (
    <aside aria-label="Needs attention" style={{ flex: '1 1 340px', minWidth: 0, display: 'flex', flexDirection: 'column', gap: 10 }}>
      <div style={{ display: 'flex', alignItems: 'baseline', justifyContent: 'space-between' }}>
        <h2 style={{ margin: 0, fontSize: 15, fontWeight: 600 }}>Needs attention <span className="mono" style={{ color: '#646A75', fontWeight: 400 }}>{cards ? cards.length : '—'}</span></h2>
        <Link to="/incidents" className="gf-touch" style={{ fontSize: 13 }}>All incidents</Link>
      </div>
      {failed && !cards && (
        <div className="card" style={{ padding: '14px 16px', display: 'flex', flexDirection: 'column', gap: 10 }}>
          <ErrBox>Couldn't load the queue.</ErrBox>
          <button type="button" className="btn" style={{ alignSelf: 'flex-start' }} onClick={onRetry}>Try again</button>
        </div>
      )}
      {cards && cards.length === 0 && (
        <div className="card" style={{ padding: '14px 16px' }}>
          <div style={{ fontSize: 14 }}>Nothing needs attention.</div>
          <div style={{ fontSize: 12, color: '#646A75' }}>New problems show up here as they happen.</div>
        </div>
      )}
      {cards?.map((c) =>
        c.kind === 'battery_heat' ? <CriticalCard key={c.code} card={c} now={now} onChanged={onChanged} />
          : c.kind === 'low_charge' ? <LowChargeCard key={c.code} card={c} now={now} onChanged={onChanged} />
            : <WatchCard key={c.code} card={c} now={now} />,
      )}
    </aside>
  );
}
