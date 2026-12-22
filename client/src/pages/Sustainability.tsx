import { useCallback, useEffect, useRef, useState } from 'react';
import { useSearchParams } from 'react-router-dom';
import { GRID_FACTOR_NOW, scenarioNetKg } from '@greenfleet/shared/carbon';
import { ErrBox } from '../command/Queue';
import { api } from '../lib/api';
import { useOnReconnect } from '../lib/socket';
import { CarbonHero, isPeriod, Method, PERIODS, ScoreCard, subtitle, type CarbonPeriod, type Period } from '../sustainability/parts';
import { perMonth, tonnes } from '../sustainability/waterfall';
import '../fleet/fleet.css';

/**
 * Sustainability (Sustainability.dc.html; screenshots 18, 19; design-lock §3.7): net CO₂ from real km
 * and kWh, the scenario sliders on the server's own factors (shared/carbon.ts), the scorecard and
 * the method. The report is a print page of the same parts (§5.11).
 */

function Scenario({ c }: { c: CarbonPeriod | null }) {
  const [solar, setSolar] = useState(0);
  const [grid, setGrid] = useState<number>(GRID_FACTOR_NOW);
  const net = (solarShare: number, gridFactor: number) => (c && c.km > 0 ? perMonth(scenarioNetKg({ ...c.scenario, solarShare, gridFactor }), c.period, c.days) / 1000 : null);
  const now = net(0, GRID_FACTOR_NOW);
  const then = net(solar / 100, grid);
  return (
    <section className="card" aria-label="What would move the number" style={{ flex: '1.3 1 min(440px, 100%)', minWidth: 0, padding: '16px 18px', display: 'flex', flexDirection: 'column', gap: 12, boxSizing: 'border-box' }}>
      <div><h2 style={{ margin: 0, fontSize: 15, fontWeight: 600 }}>What would move the number</h2><div style={{ fontSize: 13, color: '#646A75', marginTop: 2 }}>Try a scenario. Same fleet, same kilometres.</div></div>
      <label className="gf-range">
        <span style={{ display: 'flex', justifyContent: 'space-between', gap: 8 }}><span>Share of charging from rooftop solar at the depot</span><span className="mono" style={{ fontWeight: 500 }}>{solar}%</span></span>
        <input type="range" min="0" max="60" step="5" value={solar} style={{ '--pct': solar / 60 } as React.CSSProperties} onChange={(e) => setSolar(Number(e.target.value))} />
      </label>
      <label className="gf-range">
        <span style={{ display: 'flex', justifyContent: 'space-between', gap: 8 }}><span>Grid emission factor (CEA trend)</span><span className="mono" style={{ fontWeight: 500, flex: 'none' }}>{grid.toFixed(3)} t/MWh</span></span>
        <input type="range" min="0.45" max={GRID_FACTOR_NOW} step="0.025" value={grid} style={{ '--pct': (grid - 0.45) / (GRID_FACTOR_NOW - 0.45) } as React.CSSProperties} onChange={(e) => setGrid(Number(e.target.value))} />
      </label>
      <div style={{ display: 'flex', flexWrap: 'wrap', alignItems: 'baseline', gap: 12, padding: 14, borderRadius: 11, background: '#E6F4EE' }}>
        <div className="mono" data-testid="scenario" style={{ fontSize: 30, fontWeight: 500, color: '#13795B' }}>{then !== null ? `${tonnes(then)} t` : '—'}</div>
        {/* A multiple of a zero or negative figure says nothing, so the figure itself is shown. */}
        <div style={{ fontSize: 13, color: '#1F5F48' }}>net CO₂ avoided a month{then !== null && now !== null && (now >= 0.005 ? ` · ${(then / now).toFixed(1)}× today` : ` · ${tonnes(now)} t today`)}</div>
      </div>
    </section>
  );
}

export function Sustainability() {
  const [query, setQuery] = useSearchParams();
  const q = query.get('period');
  const period: Period = isPeriod(q) ? q : 'month';
  const [c, setC] = useState<CarbonPeriod | null>(null);
  const [failed, setFailed] = useState(false);
  const cur = useRef(period);
  cur.current = period;
  const load = useCallback(() => {
    api<CarbonPeriod>(`/carbon?period=${period}`).then((r) => { if (cur.current === period) { setC(r); setFailed(false); } }, () => { if (cur.current === period) setFailed(true); });
  }, [period]);
  useEffect(() => {
    load();
    const t = setInterval(load, 60_000);
    return () => clearInterval(t);
  }, [load]);
  useOnReconnect(load);
  // The previous period's figures never stand under the new period's tab.
  const shown = c?.period === period ? c : null;
  return (
    <>
      <header style={{ display: 'flex', flexWrap: 'wrap', alignItems: 'center', justifyContent: 'space-between', gap: 12 }}>
        <div><h1 style={{ margin: 0, fontSize: 22, fontWeight: 600, letterSpacing: -0.3 }}>Sustainability</h1><div style={{ fontSize: 13, color: '#646A75', marginTop: 2 }}>{shown ? subtitle(shown) : '— · demo data'}</div></div>
        <div style={{ display: 'flex', flexWrap: 'wrap', gap: 8 }}>
          <div role="tablist" aria-label="Period" className="gf-periods">
            {PERIODS.map(([k, label]) => <button key={k} type="button" role="tab" aria-selected={period === k} className="gf-seg" onClick={() => setQuery(k === 'month' ? {} : { period: k }, { replace: true })}>{label}</button>)}
          </div>
          <a className="btn" href={`/sustainability/report?period=${period}`} target="_blank" rel="noopener"><svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.8" aria-hidden="true"><path d="M12 4v11M7 10l5 5 5-5M5 20h14" /></svg>Download report</a>
        </div>
      </header>
      {failed && !shown && <><ErrBox>Couldn't load the sustainability figures.</ErrBox><button type="button" className="btn" style={{ alignSelf: 'flex-start' }} onClick={load}>Try again</button></>}
      <CarbonHero c={shown} />
      <div style={{ display: 'flex', flexWrap: 'wrap', gap: 16, alignItems: 'stretch' }}>
        <Scenario c={shown} />
        <ScoreCard s={shown?.scorecard ?? null} loading={!shown && !failed} />
      </div>
      <Method c={shown} />
    </>
  );
}
