import type { MethodCard, Scorecard } from '@greenfleet/shared/carbon';
import { Hero } from '../shell/Hero';
import { tonnes, waterfall } from './waterfall';
import './sustainability.css';

/** The parts of 18 that the Sustainability page and its printed report share. */

export type Period = 'month' | 'last' | 'ytd';
export const PERIODS: [Period, string][] = [['month', 'This month'], ['last', 'Last month'], ['ytd', 'Year to date']];
export const isPeriod = (p: string | null): p is Period => p === 'month' || p === 'last' || p === 'ytd';

/** GET /carbon?period= */
export interface CarbonPeriod {
  period: Period; from: string; to: string; label: string; heroLabel: string; km: number; vans: number; dieselT: number; gridT: number; netT: number;
  scenario: { km: number; dieselKgPerKm: number; evKgPerKm: number }; scorecard: Scorecard | null; factors: MethodCard[]; methodNotes: string[]; days: number; seededDays: number;
}

const h2 = { margin: 0, fontSize: 15, fontWeight: 600 } as const;
export const subtitle = (c: CarbonPeriod) => `${c.label} · ${c.vans} vans · ${c.km.toLocaleString('en-US')} km · demo data`;

export function CarbonHero({ c }: { c: CarbonPeriod | null }) {
  const shown = c && c.km > 0 ? c : null;
  const w = shown && waterfall(shown.dieselT, shown.gridT, shown.netT);
  const net = shown ? tonnes(shown.netT) : null;
  const text = c && !shown ? 'No driving recorded in this period.'
    : c && c.netT < 0 ? 'Grid emissions were higher than the diesel they replaced this period. We show the negative figure rather than hide it.'
    : "Real, but modest. India's grid is still coal-heavy, so most of the diesel saving is spent again at the power plant. We show both sides so the number holds up to an audit.";
  const netColour = w?.net.negative ? '#FF8A70' : '#7BE3A6';
  return (
    <Hero label="Net CO₂" style={{ flexDirection: 'row', flexWrap: 'wrap', gap: 28 }}>
      <div style={{ flex: '1 1 280px', position: 'relative' }}>
        <div style={{ fontSize: 13, color: '#A9AEB7' }}>{c?.heroLabel ?? 'Net CO₂ avoided'}</div>
        <div className="mono" data-testid="net" style={{ fontSize: 48, fontWeight: 500, letterSpacing: -1.5, marginTop: 4 }}>{net ? `${net} t` : '—'}</div>
        <p style={{ margin: '8px 0 0', fontSize: 14, lineHeight: 1.55, color: '#C9CDD4', maxWidth: 360 }}>{text}</p>
      </div>
      <div style={{ flex: '2 1 min(460px, 100%)', minWidth: 0, position: 'relative' }}>
        {w && shown && (
          <svg viewBox="0 0 560 220" width="100%" className="gf-waterfall" role="img" aria-label={`Waterfall: diesel equivalent ${tonnes(shown.dieselT)} tonnes, minus grid emissions ${tonnes(shown.gridT)} tonnes, equals net avoided ${net} tonnes`} style={{ display: 'block' }}>
            <path d={w.ticks.map((t) => `M0 ${t.y}H560`).join('')} stroke="#2A2D33" />
            <g fontFamily="var(--mono)" fontSize="10" className="tick" fill="#8B919C">{w.ticks.map((t) => <text key={t.label} x="0" y={t.y - 4}>{t.label}</text>)}</g>
            <rect data-part="diesel" x="60" y={w.diesel.y} width="120" height={w.diesel.h} rx="4" fill="#6B717C" />
            <rect data-part="grid" x="230" y={w.grid.y} width="120" height={w.grid.h} rx="4" fill="#FF8A70" />
            <path d={`M180 ${w.diesel.y}H230M350 ${w.grid.y + w.grid.h}H400`} stroke="#5A5F68" strokeDasharray="3 3" />
            <rect data-part="net" x="400" y={w.net.y} width="120" height={w.net.h} rx="4" fill={netColour} />
            <g fontFamily="var(--mono)" fontSize="13" className="value" fill="#FFFFFF">
              <text x="120" y={w.diesel.y - 8.5} textAnchor="middle">{tonnes(shown.dieselT)} t</text>
              <text x="290" y={w.grid.y - 8.5} textAnchor="middle">− {tonnes(shown.gridT)} t</text>
              <text x="460" y={w.net.labelY} textAnchor="middle" fill={netColour}>= {net} t</text>
            </g>
            <g className="narrow" fontFamily="var(--sans)" fontSize="19" fill="#C9CDD4">{([[120, 'Same km', 'on diesel'], [290, 'Grid emissions', 'charging'], [460, 'Net', 'avoided']] as const).map(([x, a, b]) => <text key={x} textAnchor="middle"><tspan x={x} y="212">{a}</tspan><tspan x={x} y="235">{b}</tspan></text>)}</g>
            <g className="wide" fontFamily="var(--sans)" fontSize="11" fill="#C9CDD4"><text x="120" y="208" textAnchor="middle">Same km on diesel</text><text x="290" y="208" textAnchor="middle">Grid emissions charging</text><text x="460" y="208" textAnchor="middle">Net avoided</text></g>
          </svg>
        )}
      </div>
    </Hero>
  );
}

export function ScoreCard({ s, loading }: { s: Scorecard | null; loading: boolean }) {
  return (
    <section className="card" aria-label="Fleet scorecard" style={{ flex: '1 1 min(320px, 100%)', minWidth: 0, padding: '16px 18px', display: 'flex', flexDirection: 'column', gap: 12, boxSizing: 'border-box' }}>
      <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'baseline' }}><h2 style={h2}>Fleet scorecard</h2><span className="mono" data-testid="grade" title={s?.note} style={{ fontSize: 26, fontWeight: 500 }}>{s?.grade ?? '—'}</span></div>
      {s?.metrics.map((m) => (
        <div key={m.key} title={m.note}>
          <div style={{ display: 'flex', justifyContent: 'space-between', fontSize: 13 }}><span>{m.label}</span><span className="mono">{m.text}</span></div>
          <div style={{ height: 6, borderRadius: 3, background: '#EFEDE7', marginTop: 6 }}><div data-score={m.key} style={{ width: `${Math.max(2, m.score)}%`, height: '100%', borderRadius: 3, background: m.tone === 'ok' ? '#13795B' : '#D98A0B' }} /></div>
        </div>
      ))}
      <div style={{ fontSize: 12, color: '#646A75' }}>{s ? s.lever.text : loading ? 'Loading…' : 'No driving recorded in this period.'}</div>
    </section>
  );
}

const TAG: Record<MethodCard['status'], [string, string]> = { verified: ['#E6F4EE', '#13795B'], secondary: ['#FDF3E2', '#8A4D00'], assumption: ['#F0F0EC', '#4A505A'] };

export function Method({ c }: { c: CarbonPeriod | null }) {
  return (
    <section className="card" aria-label="How we count it" style={{ padding: '16px 18px' }}>
      <div style={{ display: 'flex', flexWrap: 'wrap', justifyContent: 'space-between', alignItems: 'baseline', gap: '2px 12px', marginBottom: 10 }}><h2 style={h2}>How we count it</h2><span style={{ fontSize: 12, color: '#646A75' }}>Every factor is shown with how sure we are of it</span></div>
      <div className="gf-method">
        {c?.factors.map((f) => (
          <div key={f.label}>
            <div style={{ display: 'flex', justifyContent: 'space-between', gap: 8 }}><span style={{ fontWeight: 600, fontSize: 13 }}>{f.label}</span><span className="gf-tag" style={{ background: TAG[f.status][0], color: TAG[f.status][1] }}>{f.statusText}</span></div>
            <div className="mono" style={{ fontSize: 13, marginTop: 4 }}>{f.value}</div>
            <div style={{ fontSize: 12, color: '#646A75', marginTop: 2 }}>{f.source}</div>
          </div>
        ))}
      </div>
      {c?.methodNotes.map((n) => <div key={n} data-testid="method-note" style={{ fontSize: 13, color: '#646A75', marginTop: 10 }}>{n}</div>)}
    </section>
  );
}
