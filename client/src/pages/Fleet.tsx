import { useCallback, useEffect, useMemo, useState, type FormEvent } from 'react';
import { Link } from 'react-router-dom';
import { ErrBox, OkStrip } from '../command/Queue';
import type { Summary, VanStatus } from '../command/types';
import { filterRows, inTab, PAGE, pillText, TABS, toCsv, type Tab, type VanRow } from '../fleet/table';
import { api, ApiError } from '../lib/api';
import { plural } from '../lib/format';
import { useSession } from '../lib/session';
import { useOnReconnect, useSocketEvent } from '../lib/socket';
import { Hero, VanSide } from '../shell/Hero';
import { IconSearch } from '../shell/icons';
import '../fleet/fleet.css';

/**
 * Fleet (Fleet.dc.html; screenshots 09–11; design-lock §3.4, §5.6): the roster of every van in its
 * live status colour, and the table with tabs, search, pages and CSV export. Add vehicle is an
 * inline panel between the two.
 */

type FleetSummary = Summary & { healthMedian: number | null; dueForService: number };

const ROSTER: Record<VanStatus, { colour: string; label: string }> = {
  moving: { colour: '#E8E6DF', label: 'On route' }, watch: { colour: '#F2A93B', label: 'Watch' }, critical: { colour: '#FF6A4D', label: 'Critical' },
  charging: { colour: '#2BB3C0', label: 'Charging' }, depot: { colour: '#6B717C', label: 'At depot' },
};
const LEGEND: VanStatus[] = ['moving', 'watch', 'critical', 'charging', 'depot'];
const PILL: Record<VanStatus, [string, string]> = {
  critical: ['#FDECE8', '#B4301A'], watch: ['#FDF3E2', '#8A4D00'], moving: ['#F0F0EC', '#2A2D33'], charging: ['#E3F4F6', '#0B6874'], depot: ['#F0F0EC', '#4A505A'],
};

function AddVehicle({ onClose, onAdded }: { onClose: () => void; onAdded: () => void }) {
  const [plate, setPlate] = useState('');
  const [driverId, setDriverId] = useState('');
  const [drivers, setDrivers] = useState<{ id: string; name: string }[]>([]);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [added, setAdded] = useState<string | null>(null);

  useEffect(() => {
    api<{ id: string; name: string }[]>('/drivers?unassigned=true').then(setDrivers, () => setError("Couldn't load the drivers. You can still add the van without one."));
  }, []);
  useEffect(() => {
    if (!added) return;
    const t = setTimeout(onClose, 4000);
    return () => clearTimeout(t);
  }, [added]); // eslint-disable-line react-hooks/exhaustive-deps

  const save = async (e: FormEvent) => {
    e.preventDefault();
    if (busy || added) return;
    setBusy(true);
    setError(null);
    try {
      const r = await api<{ van: { code: string } }>('/vans', { body: { plate: plate.trim(), model: 'Tata Ace EV', driverId: driverId || null } });
      setAdded(r.van.code);
      onAdded();
    } catch (err) {
      setError(err instanceof ApiError ? err.message : 'Something went wrong.');
    } finally {
      setBusy(false);
    }
  };

  return (
    <form className="card gf-panel" role="dialog" aria-label="Add a vehicle" onSubmit={(e) => void save(e)}>
      <div style={{ flex: '1 1 100%' }}>
        <div style={{ fontWeight: 600 }}>Add a vehicle</div>
        <div style={{ fontSize: 13, color: '#646A75' }}>It starts at the depot and joins the simulation at once.</div>
      </div>
      <label className="gf-form">Plate<input className="gf-in mono" value={plate} onChange={(e) => setPlate(e.target.value)} placeholder="UP16 EV 0000" maxLength={20} autoFocus disabled={!!added} /></label>
      <label className="gf-form">Model<select className="gf-in" disabled={!!added}><option>Tata Ace EV</option></select></label>
      <label className="gf-form">Driver
        <select className="gf-in" value={driverId} onChange={(e) => setDriverId(e.target.value)} disabled={!!added}>
          <option value="">No driver</option>
          {drivers.map((d) => <option key={d.id} value={d.id}>{d.name}</option>)}
        </select>
      </label>
      {error && <div style={{ flex: '1 1 100%' }}><ErrBox>{error}</ErrBox></div>}
      {added ? (
        <div style={{ flex: '1 1 100%' }}><OkStrip>{added} added · at the depot</OkStrip></div>
      ) : (
        <>
          <button type="button" className="btn" onClick={onClose}>Cancel</button>
          <button type="submit" className="btn pri" disabled={busy || !plate.trim()}>Save</button>
        </>
      )}
    </form>
  );
}

function Row({ v }: { v: VanRow }) {
  const [bg, fg] = v.stale ? PILL.depot : PILL[v.status];
  const soc = v.socPct !== null ? Math.round(v.socPct) : null;
  const bar = soc !== null && soc < 20 ? '#D98A0B' : v.status === 'charging' ? '#0B7C8C' : '#14161A';
  return (
    <tr>
      <td>
        <Link to={`/vehicles/${v.code}`} className="gf-cell-link">{v.code}<span className="mono">{v.plate}</span></Link>
      </td>
      <td><span style={{ display: 'inline-flex', alignItems: 'center', height: 24, padding: '0 10px', borderRadius: 999, fontSize: 12, fontWeight: 500, background: bg, color: fg }}>{pillText(v)}</span></td>
      <td style={{ color: '#4A505A' }}>{v.driver ?? '—'}</td>
      <td>
        <div style={{ display: 'flex', alignItems: 'center', gap: 8 }}>
          <span style={{ width: 64, height: 6, borderRadius: 3, background: '#EFEDE7', overflow: 'hidden' }}><span style={{ display: 'block', height: '100%', width: `${soc ?? 0}%`, background: bar }} /></span>
          <span className="mono">{soc !== null ? `${soc}%` : '—'}</span>
        </div>
      </td>
      <td className="mono">{v.rangeKm !== null ? `${v.rangeKm} km` : '—'}</td>
      <td className="mono" style={{ color: v.packC !== null && v.packC >= 40 ? '#B4301A' : '#14161A' }}>{v.packC !== null ? `${v.packC.toFixed(1)}°C` : '—'}</td>
      <td className="mono" style={{ color: v.sohPct !== null && Math.round(v.sohPct) < 90 ? '#8A4D00' : '#14161A' }}>{v.sohPct !== null ? `${Math.round(v.sohPct)}%` : '—'}</td>
      <td style={{ color: v.nextService.days !== null && v.nextService.days <= 7 ? '#8A4D00' : '#4A505A' }} title={v.nextService.title ?? undefined}>{v.nextService.label}</td>
      <td className="gf-ellipsis" style={{ color: '#4A505A', maxWidth: 240 }} title={v.now}>{v.now}</td>
    </tr>
  );
}

export function Fleet() {
  const { me } = useSession();
  const [rows, setRows] = useState<VanRow[] | null>(null);
  const [failed, setFailed] = useState(false);
  const [summary, setSummary] = useState<FleetSummary | null>(null);
  const [tab, setTab] = useState<Tab>('all');
  const [q, setQ] = useState('');
  const [page, setPage] = useState(0);
  const [adding, setAdding] = useState(false);

  const load = useCallback(() => {
    api<VanRow[]>('/vans').then((r) => { setRows(r); setFailed(false); }, () => setFailed(true));
    api<FleetSummary>('/fleet/summary').then(setSummary, () => undefined);
  }, []);
  useEffect(load, [load]);
  useEffect(() => {
    const t = setInterval(load, 10_000);
    return () => clearInterval(t);
  }, [load]);
  useSocketEvent('incident:upsert', load);
  useSocketEvent('incident:closed', load);
  useOnReconnect(load);

  const shown = useMemo(() => filterRows(rows ?? [], tab, q), [rows, tab, q]);
  const pages = Math.max(1, Math.ceil(shown.length / PAGE));
  const at = Math.min(page, pages - 1);
  const view = shown.slice(at * PAGE, (at + 1) * PAGE);

  const exportCsv = () => {
    const url = URL.createObjectURL(new Blob(['\uFEFF', toCsv(shown)], { type: 'text/csv;charset=utf-8' }));
    const a = document.createElement('a');
    a.href = url;
    a.download = `greenfleet-vehicles-${new Intl.DateTimeFormat('en-CA', { timeZone: me?.org.timeZone ?? 'Asia/Kolkata' }).format(new Date())}.csv`;
    a.click();
    setTimeout(() => URL.revokeObjectURL(url), 1000);
  };

  return (
    <>
      <Hero label="Fleet">
        <div style={{ position: 'relative', display: 'flex', flexWrap: 'wrap', alignItems: 'flex-end', justifyContent: 'space-between', gap: 12 }}>
          <div>
            <h1 style={{ margin: 0, fontSize: 26, fontWeight: 600, letterSpacing: -0.4 }}>Fleet</h1>
            <div style={{ fontSize: 13, color: '#A9AEB7', marginTop: 4 }}>{rows?.length ?? '—'} Tata Ace EV vans · {me?.org.depotName ?? '—'} · live</div>
          </div>
          <div style={{ display: 'flex', gap: 8 }}>
            <button type="button" className="btn gf-on-dark" aria-disabled={!rows || undefined} onClick={() => { if (rows) exportCsv(); }}>Export CSV</button>
            <button type="button" className="btn" style={{ borderColor: '#FFFFFF' }} aria-expanded={adding} onClick={() => setAdding(true)}>Add vehicle</button>
          </div>
        </div>
        <div data-testid="roster" style={{ position: 'relative', display: 'grid', gridTemplateColumns: 'repeat(auto-fill, minmax(64px, 1fr))', gap: 6 }}>
          {rows?.map((v) => {
            const crit = v.status === 'critical';
            return (
              <Link key={v.code} to={`/vehicles/${v.code}`} title={`${v.code} · ${pillText(v)}`} data-status={v.status} style={{ display: 'flex', flexDirection: 'column', alignItems: 'center', gap: 4, padding: '8px 4px', borderRadius: 10, textDecoration: 'none', background: crit ? '#2A1714' : '#1B1E23', border: `1px solid ${crit ? '#5A2A22' : '#25282E'}` }}>
                <VanSide colour={v.stale ? '#6B717C' : ROSTER[v.status].colour} />
                <span className="mono" style={{ fontSize: 10, color: crit ? '#FF9B85' : '#A9AEB7' }}>{v.code}</span>
              </Link>
            );
          })}
        </div>
        <div data-testid="legend" style={{ position: 'relative', display: 'flex', flexWrap: 'wrap', gap: 18, fontSize: 12, color: '#C9CDD4' }}>
          {LEGEND.map((s) => (
            <span key={s} style={{ display: 'flex', alignItems: 'center', gap: 6 }}>
              <span style={{ width: 8, height: 8, borderRadius: '50%', background: ROSTER[s].colour }} />{ROSTER[s].label} <span className="mono" style={{ color: '#FFFFFF' }}>{rows ? rows.filter((v) => v.status === s).length : '—'}</span>
            </span>
          ))}
          <span style={{ marginLeft: 'auto', color: '#A9AEB7' }}>
            Battery health median <span className="mono" style={{ color: '#FFFFFF' }}>{summary?.healthMedian != null ? `${Math.round(summary.healthMedian)}%` : '—'}</span> · {summary ? plural(summary.dueForService, 'van') : '—'} due for service
          </span>
        </div>
      </Hero>

      {adding && <AddVehicle onClose={() => setAdding(false)} onAdded={load} />}

      <section className="card" aria-label="Vehicles" style={{ overflow: 'hidden' }}>
        <div style={{ display: 'flex', flexWrap: 'wrap', justifyContent: 'space-between', alignItems: 'center', gap: 10, padding: '12px 14px', borderBottom: '1px solid #EFEDE7' }}>
          <div role="tablist" aria-label="Vehicle status" style={{ display: 'flex', flexWrap: 'wrap', gap: 2, padding: 3, background: '#F5F4EF', borderRadius: 10 }}>
            {TABS.map(([k, label]) => (
              <button key={k} type="button" role="tab" aria-selected={tab === k} className="gf-seg" onClick={() => { setTab(k); setPage(0); }}>
                {label} <span className="mono" style={{ color: '#646A75' }}>{rows ? rows.filter((v) => inTab(v, k)).length : '—'}</span>
              </button>
            ))}
          </div>
          <label className="gf-search-field">
            <IconSearch stroke="#646A75" />
            <input aria-label="Search vehicles" value={q} onChange={(e) => { setQ(e.target.value); setPage(0); }} placeholder="Vehicle, plate or driver" />
          </label>
        </div>
        {failed && !rows && (
          <div style={{ padding: 14, display: 'flex', flexDirection: 'column', gap: 10 }}>
            <ErrBox>Couldn't load the vehicles.</ErrBox>
            <button type="button" className="btn" style={{ alignSelf: 'flex-start' }} onClick={load}>Try again</button>
          </div>
        )}
        <div style={{ overflowX: 'auto' }}>
          <table className="gf-table fleet">
            <thead><tr><th>Vehicle</th><th>Status</th><th>Driver</th><th>Charge</th><th>Range</th><th>Battery temp</th><th>Battery health</th><th>Next service</th><th>Now</th></tr></thead>
            <tbody>
              {view.map((v) => <Row key={v.code} v={v} />)}
              {rows && shown.length === 0 && <tr><td colSpan={9} style={{ color: '#646A75' }}>{q.trim() ? `No vehicles match “${q.trim()}”.` : 'No vehicles here right now.'}</td></tr>}
              {!rows && !failed && <tr><td colSpan={9} style={{ color: '#646A75' }}>Loading…</td></tr>}
            </tbody>
          </table>
        </div>
        <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', padding: '12px 14px', fontSize: 13, color: '#646A75' }}>
          <span>Showing <span className="mono">{view.length}</span> of <span className="mono">{rows?.length ?? '—'}</span></span>
          <div style={{ display: 'flex', gap: 6 }}>
            <button type="button" className="btn" disabled={at === 0} onClick={() => setPage(at - 1)}>Previous</button>
            <button type="button" className="btn" disabled={at >= pages - 1} onClick={() => setPage(at + 1)}>Next</button>
          </div>
        </div>
      </section>
    </>
  );
}
