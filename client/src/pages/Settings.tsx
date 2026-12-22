import { useCallback, useEffect, useRef, useState, type FormEvent, type ReactNode } from 'react';
import { Link, Navigate, useParams } from 'react-router-dom';
import { ErrBox } from '../command/Queue';
import { api, ApiError } from '../lib/api';
import { useSession } from '../lib/session';
import { bodyOf, formOf, numberIn, RANGE, type Field, type Form, type Rule, type RuleKey } from '../settings/rules';
import { Track } from '../shell/Switch';
import '../fleet/fleet.css';
import '../settings/settings.css';

/**
 * Settings (Settings.dc.html; screenshots 20, 21; design-lock §3.8, §5.8): Alert rules as designed,
 * and the other sections built from its cards, rows, fields and switches.
 */

const SECTIONS: [string, string][] = [
  ['organization', 'Organization'], ['team', 'Team and roles'], ['alert-rules', 'Alert rules'], ['charging-policy', 'Charging policy'], ['integrations', 'Integrations'], ['plan', 'Plan and billing'],
];
const errText = (e: unknown) => {
  if (!(e instanceof ApiError)) return 'Something went wrong.';
  const first = e.body.fields && Object.values(e.body.fields)[0];
  return e.status === 400 && first ? first : e.message;
};
const dateText = (d: string | null) => (d ? new Intl.DateTimeFormat('en-GB', { timeZone: 'UTC', day: 'numeric', month: 'short', year: 'numeric' }).format(new Date(`${d}T00:00:00Z`)) : '—');

/** The page around a section: title, save note and button (only where something can be saved), section links. */
function Frame({ id, title, intro, save, note, error, children }: { id: string; title: string; intro: string; save?: { run: () => void; disabled: boolean }; note?: string | null; error?: string | null; children: ReactNode }) {
  const { me } = useSession();
  // On a phone the sections are a scrolling row: the open one is scrolled into view (visual review, 390 px).
  const nav = useRef<HTMLElement>(null);
  useEffect(() => {
    const el = nav.current;
    const on = el?.querySelector<HTMLElement>('.sn.on');
    if (el && on && el.scrollWidth > el.clientWidth) el.scrollLeft += on.getBoundingClientRect().left - el.getBoundingClientRect().left - (el.clientWidth - on.offsetWidth) / 2;
  }, [id]);
  return (
    <>
      <header style={{ display: 'flex', flexWrap: 'wrap', alignItems: 'center', justifyContent: 'space-between', gap: 12 }}>
        <div><h1 style={{ margin: 0, fontSize: 22, fontWeight: 600, letterSpacing: -0.3 }}>Settings</h1><div style={{ fontSize: 13, color: '#646A75', marginTop: 2 }}>{me?.org.depotName ?? '—'}</div></div>
        {save && <div style={{ display: 'flex', gap: 8, alignItems: 'center' }}><span role="status" style={{ fontSize: 13, color: '#646A75' }}>{note}</span><button type="button" className="btn pri" disabled={save.disabled} onClick={save.run}>Save changes</button></div>}
      </header>
      <div style={{ display: 'flex', flexWrap: 'wrap', gap: '16px 24px', alignItems: 'flex-start' }}>
        <nav ref={nav} aria-label="Settings sections" className="gf-set-nav">
          {SECTIONS.map(([k, label]) => <Link key={k} to={`/settings/${k}`} className={`sn${k === id ? ' on' : ''}`} aria-current={k === id ? 'page' : undefined}>{label}</Link>)}
        </nav>
        <div className="gf-set-body">
          <div><h2 style={{ margin: 0, fontSize: 17, fontWeight: 600 }}>{title}</h2><p style={{ margin: '4px 0 0', color: '#4A505A', fontSize: 13, maxWidth: 640 }}>{intro}</p></div>
          {error && <ErrBox>{error}</ErrBox>}
          {children}
        </div>
      </div>
    </>
  );
}

/** Loads a section; a failed load offers Try again. */
function useSection<T>(path: string, onLoad?: (d: T) => void): { data: T | null; setData: (d: T) => void; failed: ReactNode } {
  const [data, setData] = useState<T | null>(null);
  const [error, setError] = useState(false);
  const cb = useRef(onLoad);
  cb.current = onLoad;
  const load = useCallback(() => {
    setError(false);
    api<T>(path).then((d) => { setData(d); cb.current?.(d); }, () => setError(true));
  }, [path]);
  useEffect(load, [load]);
  return { data, setData, failed: error && !data ? <><ErrBox>Couldn't load these settings.</ErrBox><button type="button" className="btn" style={{ alignSelf: 'flex-start' }} onClick={load}>Try again</button></> : null };
}

/** Save with its note and error; the note goes when something is changed again. */
function useSave() {
  const [busy, setBusy] = useState(false);
  const [note, setNote] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const run = async (fn: () => Promise<string>) => {
    setBusy(true);
    setNote(null);
    setError(null);
    try {
      setNote(await fn());
    } catch (e) {
      setError(errText(e));
    } finally {
      setBusy(false);
    }
  };
  return { busy, note, error, setError, run, touched: () => { setNote(null); setError(null); } };
}

const Dot = ({ colour }: { colour: string }) => <span style={{ width: 8, height: 8, flex: 'none', borderRadius: '50%', background: colour }} />;
const Toggle = ({ on, label, onClick }: { on: boolean; label: string; onClick: () => void }) => <button type="button" role="switch" aria-checked={on} aria-label={label} className="gf-toggle" onClick={onClick}><Track on={on} large /></button>;
const Loading = () => <section className="card" style={{ padding: '16px 18px', fontSize: 13, color: '#646A75' }}>Loading…</section>;

// ---- alert rules (20, 21) -------------------------------------------------------------------------

interface RulesView { rules: Rule[]; dataSources: { mqttConnected: number; fleetSize: number; osmDate: string | null; ocmKey: boolean; tariff: string } }
interface Backtest { z: number; days: number; text: string; hotDay: { text: string } | null }
const Z: [number, string][] = [[2.5, 'A little (z 2.5)'], [3, 'Clearly (z 3.0)'], [3.5, 'Far (z 3.5)']];

/** The real replay for the values on screen, saved or not. Asked once typing has stopped. */
function useBacktest(z: number, limitC: number | null, windowMin: number | null): { result: Backtest | null; failed: boolean } {
  const [state, setState] = useState<{ key: string; result: Backtest | null; failed: boolean }>({ key: '', result: null, failed: false });
  const key = limitC !== null && windowMin !== null ? `${z}/${limitC}/${windowMin}` : '';
  useEffect(() => {
    if (!key) return;
    let live = true;
    const t = setTimeout(() => {
      api<Backtest>('/rules/backtest', { body: { z, limitC, windowMin } }).then((result) => { if (live) setState({ key, result, failed: false }); }, () => { if (live) setState({ key, result: null, failed: true }); });
    }, 300);
    return () => { live = false; clearTimeout(t); };
  }, [key]); // eslint-disable-line react-hooks/exhaustive-deps
  return state.key === key ? state : { result: null, failed: false };
}

function AlertRules() {
  const [f, setF] = useState<Form | null>(null);
  const { data, failed } = useSection<RulesView>('/rules', (d) => setF(formOf(d.rules)));
  const s = useSave();
  const edit = (p: Partial<Form>) => { s.touched(); setF((x) => (x ? { ...x, ...p } : x)); };
  const type = (k: Field, v: string) => { if (f) edit({ text: { ...f.text, [k]: v } }); };
  const flip = (k: RuleKey) => { if (f) edit({ on: { ...f.on, [k]: !f.on[k] } }); };
  const limit = f ? numberIn(f.text.limitC, RANGE.limitC) : null;
  const window = f ? numberIn(f.text.windowMin, RANGE.windowMin) : null;
  const bt = useBacktest(f?.z ?? 3, limit, window);

  const save = () => {
    if (!f) return;
    const b = bodyOf(f);
    if ('error' in b) return s.setError(b.error);
    void s.run(async () => {
      setF(formOf((await api<{ rules: Rule[] }>('/rules', { method: 'PUT', body: b })).rules));
      return 'Saved · applies to new readings';
    });
  };
  const num = (k: Field, label: string) => <input className="num" inputMode="decimal" aria-label={label} aria-invalid={numberIn(f!.text[k], RANGE[k]) === null} value={f!.text[k]} onChange={(e) => type(k, e.target.value)} />;
  const ds = data?.dataSources;
  const small = (k: RuleKey, dot: string, title: string, text: ReactNode) => (
    <section className="card gf-rule" aria-label={title}>
      <div><div style={{ display: 'flex', alignItems: 'center', gap: 8 }}><Dot colour={dot} /><span style={{ fontWeight: 600 }}>{title}</span></div><div className="gf-rule-text">{text}</div></div>
      <Toggle on={f!.on[k]} label={`${title} rule`} onClick={() => flip(k)} />
    </section>
  );
  return (
    <Frame id="alert-rules" title="Alert rules" intro="Decide what counts as a problem, and what GreenFleet may do on its own. Fewer, sharper alerts get acted on; a flood of them gets ignored." save={{ run: save, disabled: !f || s.busy }} note={s.note} error={s.error}>
      {failed}
      {!f && !failed && <Loading />}
      {f && (
        <>
          <section className="card" aria-label="Battery overheating" style={{ padding: 18, display: 'flex', flexDirection: 'column', gap: 14 }}>
            <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'flex-start', gap: 12 }}>
              <div>
                <div style={{ display: 'flex', alignItems: 'center', gap: 8 }}><Dot colour="#E8492F" /><span style={{ fontWeight: 600, fontSize: 15 }}>Battery overheating</span><span style={{ fontSize: 11, fontWeight: 500, color: '#B4301A', background: '#FDECE8', borderRadius: 999, padding: '1px 8px' }}>Critical</span></div>
                <div style={{ fontSize: 13, color: '#646A75', marginTop: 4 }}>Each van is compared with its own normal, not a fixed number.</div>
              </div>
              <Toggle on={f.on.battery_heat} label="Battery overheating rule" onClick={() => flip('battery_heat')} />
            </div>
            <div style={{ display: 'flex', flexWrap: 'wrap', alignItems: 'center', gap: 10, fontSize: 13 }}>
              <span>Alert when temperature is</span>
              <div role="radiogroup" aria-label="Sensitivity" className="gf-z">{Z.map(([z, label]) => <button key={z} type="button" role="radio" aria-checked={f.z === z} onClick={() => edit({ z })}>{label}</button>)}</div>
              <span>above normal, or forecast to pass</span>{num('limitC', 'Temperature limit in °C')}<span>°C within</span><span style={{ display: 'inline-flex', alignItems: 'center', gap: 10 }}>{num('windowMin', 'Forecast window in minutes')}min</span>
            </div>
            <div className="gf-info" data-testid="backtest">
              <svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="#2347E6" strokeWidth="1.8" aria-hidden="true" style={{ flex: 'none' }}><circle cx="12" cy="12" r="9" /><path d="M12 7v5l3 2" /></svg>
              <div style={{ flex: 1, minWidth: 220, fontSize: 13, lineHeight: 1.5 }}>
                {bt.failed ? "Couldn't replay these settings. Try again in a moment."
                  : limit === null || window === null ? 'Enter a limit and a window to replay these settings.'
                  : bt.result ? <><b>Replayed on the last {bt.result.days} days:</b> {bt.result.text}{bt.result.hotDay && <div data-testid="hot-day"><b>Hot day</b>{bt.result.hotDay.text.replace(/^Hot day/, '')}</div>}</>
                  : 'Replaying the last 30 days…'}
              </div>
            </div>
            <div className="gf-pairs">
              <label className="gf-form">What GreenFleet does<select className="gf-in" value={f.action} onChange={(e) => edit({ action: e.target.value as Rule['action'] })}><option value="auto">Reroute to best charger automatically</option><option value="approve">Suggest a reroute, wait for approval</option><option value="alert">Alert only</option></select></label>
              <label className="gf-form">Who hears about it<select className="gf-in" value={f.audience} onChange={(e) => edit({ audience: e.target.value as Rule['audience'] })}><option value="dispatcher">Driver and on-duty dispatcher</option><option value="all_dispatchers">Driver, dispatcher and fleet manager</option></select></label>
            </div>
          </section>
          {small('low_charge', '#D98A0B', 'Low charge', <>Below {num('pct', 'Low charge limit in percent')} % with drops still to do · suggest a top-up and wait for approval</>)}
          {small('idle', '#D98A0B', 'Idle at a drop', <>Longer than {num('idleMin', 'Idle limit in minutes')} min · notify the dispatcher</>)}
          {small('telemetry_delay', '#9AA0A8', 'Telemetry delayed', <>No data for {num('delayMin', 'Telemetry delay in minutes')} min · mark the van as stale on the map</>)}
          <section className="card" aria-label="Data sources" style={{ padding: '16px 18px' }}>
            <h2 style={{ margin: '0 0 10px', fontSize: 15, fontWeight: 600 }}>Data sources</h2>
            <div className="gf-pairs" style={{ gap: 10 }}>
              <Source name="Vehicle telemetry (MQTT)" text={`${ds?.mqttConnected ?? '—'} connected`} colour={ds && ds.mqttConnected >= ds.fleetSize ? '#13795B' : '#8A4D00'} />
              <Source name="OpenStreetMap roads" text={dateText(ds?.osmDate ?? null)} mono />
              <Source name="Open Charge Map" text={ds?.ocmKey ? 'Key set' : 'Not set'} colour={ds?.ocmKey ? '#13795B' : '#8A4D00'} />
              <Source name="Tariff" text={ds?.tariff ?? '—'} />
            </div>
          </section>
        </>
      )}
    </Frame>
  );
}

const Source = ({ name, text, colour = '#646A75', mono }: { name: string; text: string; colour?: string; mono?: boolean }) => <div className="gf-source"><span>{name}</span><span className={mono ? 'mono' : undefined} style={{ color: colour, textAlign: 'right' }}>{text}</span></div>;

// ---- organization ------------------------------------------------------------------------------------

interface OrgView { name: string; depot: { name: string; lat: number; lon: number; snappedTo: { distM: number } | null }; timeZone: string; dispatchPhone: string | null }
const zones = ['Asia/Kolkata', ...Intl.supportedValuesOf('timeZone').filter((z) => z !== 'Asia/Kolkata' && z !== 'Asia/Calcutta')];

function Organization() {
  const { refresh } = useSession();
  const [f, setF] = useState({ name: '', lat: '', lon: '', timeZone: 'Asia/Kolkata', phone: '' });
  const [snapped, setSnapped] = useState<number | null>(null);
  const fill = (o: OrgView) => setF({ name: o.name, lat: String(o.depot.lat), lon: String(o.depot.lon), timeZone: o.timeZone, phone: o.dispatchPhone ?? '' });
  const { data, failed } = useSection<OrgView>('/org', fill);
  const s = useSave();
  const set = (k: keyof typeof f) => (e: { target: { value: string } }) => { s.touched(); setSnapped(null); setF({ ...f, [k]: e.target.value }); };
  const save = () => {
    const [lat, lon] = [Number(f.lat), Number(f.lon)];
    if (!f.name.trim()) return s.setError('Enter a name.');
    if (!f.lat.trim() || !f.lon.trim() || !Number.isFinite(lat) || !Number.isFinite(lon)) return s.setError('Enter the depot location as numbers, e.g. 28.66585 and 77.35115.');
    void s.run(async () => {
      const o = await api<OrgView>('/org', { method: 'PATCH', body: { name: f.name.trim(), depot: { lat, lon }, timeZone: f.timeZone, dispatchPhone: f.phone.trim() || null } });
      fill(o);
      setSnapped(o.depot.snappedTo?.distM ?? null);
      await refresh();
      return 'Saved';
    });
  };
  return (
    <Frame id="organization" title="Organization" intro="Your company, where its depot is, and the clock every screen uses." save={{ run: save, disabled: !data || s.busy }} note={s.note} error={s.error}>
      {failed}
      {!data && !failed && <Loading />}
      {data && (
        <section className="card" aria-label="Organization details" style={{ padding: 18, display: 'flex', flexDirection: 'column', gap: 14 }}>
          <label className="gf-form" style={{ flex: 'none' }}>Name<input className="gf-in" value={f.name} onChange={set('name')} maxLength={80} /></label>
          <div>
            <div style={{ fontSize: 13, fontWeight: 500, marginBottom: 6 }}>Depot location</div>
            <div style={{ display: 'flex', flexWrap: 'wrap', gap: 10 }}><input className="num" style={{ width: 120 }} aria-label="Depot latitude" inputMode="decimal" value={f.lat} onChange={set('lat')} /><input className="num" style={{ width: 120 }} aria-label="Depot longitude" inputMode="decimal" value={f.lon} onChange={set('lon')} /></div>
            <div style={{ fontSize: 12, color: '#646A75', marginTop: 6 }}>Inside the map area; snapped to the nearest road on save.</div>
          </div>
          {snapped !== null && <div className="gf-note">Depot snapped to the nearest road, {snapped} m away.</div>}
          <div className="gf-pairs">
            <label className="gf-form">Time zone<select className="gf-in" value={f.timeZone} onChange={set('timeZone')}>{(zones.includes(f.timeZone) ? zones : [f.timeZone, ...zones]).map((z) => <option key={z}>{z}</option>)}</select></label>
            <label className="gf-form">Dispatch number<input className="gf-in mono" type="tel" value={f.phone} onChange={set('phone')} placeholder="+91 120 400 0000" maxLength={24} /></label>
          </div>
        </section>
      )}
    </Frame>
  );
}

// ---- team and roles -------------------------------------------------------------------------------------

interface UserRow { id: string; name: string; email: string; role: 'dispatcher' | 'driver'; van: string | null; status: string }

function Team() {
  const { data: users, setData, failed } = useSection<UserRow[]>('/users');
  const [vans, setVans] = useState<{ code: string; driver: string | null }[]>([]);
  const [f, setF] = useState({ email: '', name: '', role: 'driver' as UserRow['role'], van: '' });
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [link, setLink] = useState<{ name: string; url: string; copied: boolean } | null>(null);
  useEffect(() => {
    api<{ code: string; driver: string | null }[]>('/vans').then(setVans, () => setError("Couldn't load the vans."));
  }, []);
  const taken = f.role === 'driver' ? vans.find((v) => v.code === f.van)?.driver : null;
  const invite = async (e: FormEvent) => {
    e.preventDefault();
    if (busy) return;
    setBusy(true);
    setError(null);
    setLink(null);
    try {
      const r = await api<{ inviteUrl: string }>('/users/invites', { body: { email: f.email.trim(), name: f.name.trim(), role: f.role, ...(f.role === 'driver' ? { vanId: f.van } : {}) } });
      setLink({ name: f.name.trim(), url: r.inviteUrl, copied: false });
      setF({ email: '', name: '', role: 'driver', van: '' });
      setData(await api<UserRow[]>('/users'));
    } catch (err) {
      setError(errText(err));
    } finally {
      setBusy(false);
    }
  };
  const copy = async () => {
    if (!link) return;
    try {
      await navigator.clipboard.writeText(link.url);
      setLink({ ...link, copied: true });
    } catch {
      setError("Couldn't copy the link. Select it and copy it by hand.");
    }
  };
  const cap = (r: string) => r.charAt(0).toUpperCase() + r.slice(1);
  return (
    <Frame id="team" title="Team and roles" intro="Dispatchers use every screen. A driver sees only the Driver app, for their own van.">
      {failed}
      {!users && !failed && <Loading />}
      {users && (
        <section className="card" aria-label="Users" style={{ overflow: 'hidden' }}>
          <div style={{ overflowX: 'auto' }}>
            <table className="gf-table van">
              <thead><tr><th>Name</th><th>Email</th><th>Role</th><th>Van</th><th>Status</th></tr></thead>
              <tbody>
                {users.map((u) => (
                  <tr key={u.id}><td style={{ fontWeight: 500 }}>{u.name}</td><td style={{ color: '#4A505A' }}>{u.email}</td><td style={{ color: '#4A505A' }}>{cap(u.role)}</td><td className="mono">{u.van ?? '—'}</td><td style={{ color: u.status === 'invited' ? '#8A4D00' : '#4A505A' }}>{cap(u.status)}</td></tr>
                ))}
              </tbody>
            </table>
          </div>
        </section>
      )}
      <form className="card" aria-label="Invite someone" style={{ padding: 18, display: 'flex', flexDirection: 'column', gap: 14 }} onSubmit={(e) => void invite(e)}>
        <h2 style={{ margin: 0, fontSize: 15, fontWeight: 600 }}>Invite someone</h2>
        <div className="gf-pairs">
          <label className="gf-form">Email<input className="gf-in" type="email" value={f.email} onChange={(e) => setF({ ...f, email: e.target.value })} required maxLength={254} /></label>
          <label className="gf-form">Name<input className="gf-in" value={f.name} onChange={(e) => setF({ ...f, name: e.target.value })} required maxLength={80} /></label>
          <label className="gf-form">Role<select className="gf-in" value={f.role} onChange={(e) => setF({ ...f, role: e.target.value as UserRow['role'] })}><option value="driver">Driver</option><option value="dispatcher">Dispatcher</option></select></label>
          {f.role === 'driver' && <label className="gf-form">Van<select className="gf-in" value={f.van} onChange={(e) => setF({ ...f, van: e.target.value })} required><option value="">Choose a van</option>{vans.map((v) => <option key={v.code}>{v.code}</option>)}</select></label>}
        </div>
        {taken && <div className="gf-note">{f.van} already has a driver ({taken}). When the invite is accepted, {taken} loses the van and is signed out.</div>}
        {error && <ErrBox>{error}</ErrBox>}
        {link && (
          <div className="gf-info" role="status">
            <div style={{ flex: '1 1 260px', minWidth: 0, fontSize: 13, lineHeight: 1.5 }}><b>One-time link for {link.name} — shown once.</b> It works for 7 days.<div className="mono" style={{ overflowWrap: 'anywhere', marginTop: 4 }}>{link.url}</div></div>
            <button type="button" className="btn" onClick={() => void copy()}>{link.copied ? 'Copied' : 'Copy link'}</button>
          </div>
        )}
        <button type="submit" className="btn pri" style={{ alignSelf: 'flex-start' }} disabled={busy || !f.email.trim() || !f.name.trim() || (f.role === 'driver' && !f.van)}>Create invite</button>
      </form>
    </Frame>
  );
}

// ---- charging policy ----------------------------------------------------------------------------------------

interface Policy { targetPct: number; preferSolar: boolean; maxBays: number; maxKw: number }

function ChargingPolicy() {
  const [f, setF] = useState({ targetPct: '', maxBays: '', maxKw: '', preferSolar: true });
  const fill = (p: Policy) => setF({ targetPct: String(p.targetPct), maxBays: String(p.maxBays), maxKw: String(p.maxKw), preferSolar: p.preferSolar });
  const { data, failed } = useSection<Policy>('/charging-policy', fill);
  const s = useSave();
  const set = (k: 'targetPct' | 'maxBays' | 'maxKw') => (e: { target: { value: string } }) => { s.touched(); setF({ ...f, [k]: e.target.value }); };
  const save = () => {
    const targetPct = numberIn(f.targetPct, { min: 50, max: 100, whole: true });
    const maxBays = numberIn(f.maxBays, { min: 1, max: 8, whole: true });
    const maxKw = numberIn(f.maxKw, { min: 1, max: 1000, whole: false });
    if (targetPct === null) return s.setError('Target charge: use 50 to 100 %.');
    if (maxBays === null) return s.setError('Depot bays in use at once: use 1 to 8.');
    if (maxKw === null) return s.setError('Peak depot load limit: use 1 to 1,000 kW.');
    void s.run(async () => {
      fill(await api<Policy>('/charging-policy', { method: 'PUT', body: { targetPct, maxBays, maxKw, preferSolar: f.preferSolar } }));
      return 'Saved · the plan is updated';
    });
  };
  const row = (title: string, text: ReactNode, right?: ReactNode) => <section className="card gf-rule" aria-label={title}><div><div style={{ fontWeight: 600 }}>{title}</div><div className="gf-rule-text">{text}</div></div>{right}</section>;
  return (
    <Frame id="charging-policy" title="Charging policy" intro="How full vans leave the depot, and how much the depot may draw at once. The charging plan is made again as soon as you save." save={{ run: save, disabled: !data || s.busy }} note={s.note} error={s.error}>
      {failed}
      {!data && !failed && <Loading />}
      {data && (
        <>
          {row('Target charge', <>Charge to <input className="num" aria-label="Target charge in percent" inputMode="numeric" value={f.targetPct} onChange={set('targetPct')} /> % before each shift</>)}
          {row('Prefer the solar window (09:00–16:00)', 'Use the cheaper solar-hour tariff first when routes allow', <Toggle on={f.preferSolar} label="Prefer the solar window" onClick={() => { s.touched(); setF({ ...f, preferSolar: !f.preferSolar }); }} />)}
          {row('Depot bays in use at once', <>At most <input className="num" aria-label="Depot bays in use at once" inputMode="numeric" value={f.maxBays} onChange={set('maxBays')} /> of the 8 bays</>)}
          {row('Peak depot load limit', <>At most <input className="num" aria-label="Peak depot load limit in kW" inputMode="decimal" value={f.maxKw} onChange={set('maxKw')} /> kW</>)}
        </>
      )}
    </Frame>
  );
}

// ---- integrations, plan and billing (read-only) -------------------------------------------------------------

interface Integrations {
  mqtt: { connected: number; broker: boolean; simulator: string }; osm: { date: string | null; chargingStations: number }; ocm: { keySet: boolean; stations: number };
  google: { configured: boolean }; microsoft: { configured: boolean }; tariff: { rate: number; status: 'verified' | 'secondary' | 'assumption' };
}
const STATUS = { verified: ['#E6F4EE', '#13795B', 'Verified'], secondary: ['#FDF3E2', '#8A4D00', 'Secondary source'], assumption: ['#F0F0EC', '#4A505A', 'Assumption'] } as const;

function IntegrationsPage() {
  const { data: d, failed } = useSection<Integrations>('/integrations');
  const set = (on: boolean, yes: string, no: string): [string, string] => (on ? [yes, '#13795B'] : [no, '#8A4D00']);
  const card = (name: string, [text, colour]: [string, string], detail: ReactNode, tag?: ReactNode) => (
    <section key={name} className="card" aria-label={name} style={{ padding: '16px 18px' }}>
      <div style={{ display: 'flex', flexWrap: 'wrap', justifyContent: 'space-between', gap: 8 }}><span style={{ fontWeight: 600 }}>{name}</span><span style={{ fontSize: 13, color: colour, display: 'inline-flex', alignItems: 'center', gap: 8 }}>{text}{tag}</span></div>
      <div style={{ fontSize: 13, color: '#646A75', marginTop: 4 }}>{detail}</div>
    </section>
  );
  const t = d && STATUS[d.tariff.status];
  return (
    <Frame id="integrations" title="Integrations" intro="Where GreenFleet's data comes from, and what is connected. Keys are set on the server and never shown here.">
      {failed}
      {!d && !failed && <Loading />}
      {d && (
        <>
          {card('MQTT broker', set(d.mqtt.broker && d.mqtt.connected > 0, `${d.mqtt.connected} connected`, d.mqtt.broker ? 'No vans connected' : 'Offline'), `Vehicle telemetry, once a second. Simulator ${d.mqtt.simulator}.`)}
          {card('OpenStreetMap', [dateText(d.osm.date), '#646A75'], `Roads, places and ${d.osm.chargingStations} public charging ${d.osm.chargingStations === 1 ? 'station' : 'stations'}. © OpenStreetMap contributors · ODbL`)}
          {card('Open Charge Map', set(d.ocm.keySet, 'Key set', 'Not set'), d.ocm.stations > 0 ? `${d.ocm.stations} public charging stations.` : 'No station in the map area comes from it, so the public hubs are OpenStreetMap records.')}
          {card('Google sign-in', set(d.google.configured, 'Configured', 'Not set up'), 'For people who already have a GreenFleet account with the same email.')}
          {card('Microsoft sign-in', set(d.microsoft.configured, 'Configured', 'Not set up'), 'For people who already have a GreenFleet account with the same email.')}
          {card('Tariff', [`UPERC 2026-27 · ₹${d.tariff.rate.toFixed(2)}/kWh`, '#646A75'], '20% solar-hour discount from 09:00 to 16:00, LMV-11(3).', <span style={{ display: 'inline-flex', alignItems: 'center', height: 20, padding: '0 8px', borderRadius: 999, fontSize: 11, fontWeight: 500, background: t![0], color: t![1] }}>{t![2]}</span>)}
        </>
      )}
    </Frame>
  );
}

function PlanPage() {
  const { data, failed } = useSection<unknown[]>('/vans');
  return (
    <Frame id="plan" title="Plan and billing" intro="What this workspace is on.">
      {failed}
      <section className="card" aria-label="Demo plan" style={{ padding: '16px 18px' }}>
        <div style={{ display: 'flex', alignItems: 'center', gap: 8 }}><span style={{ fontSize: 15, fontWeight: 600 }}>Demo plan</span><span style={{ display: 'inline-flex', alignItems: 'center', height: 20, padding: '0 8px', borderRadius: 999, fontSize: 11, fontWeight: 500, background: '#F0F0EC', color: '#4A505A' }}>Free</span></div>
        <div style={{ fontSize: 13, color: '#646A75', marginTop: 4 }}>All features for {data?.length ?? '—'} vans. No payments are taken.</div>
      </section>
    </Frame>
  );
}

export function Settings() {
  const { section } = useParams();
  switch (section) {
    case 'organization': return <Organization />;
    case 'team': return <Team />;
    case 'alert-rules': return <AlertRules />;
    case 'charging-policy': return <ChargingPolicy />;
    case 'integrations': return <IntegrationsPage />;
    case 'plan': return <PlanPage />;
    default: return <Navigate to="/settings/alert-rules" replace />;
  }
}

