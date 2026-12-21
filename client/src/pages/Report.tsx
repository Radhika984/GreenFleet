import { useEffect, useState } from 'react';
import { useSearchParams } from 'react-router-dom';
import { ErrBox } from '../command/Queue';
import { api } from '../lib/api';
import { useSession } from '../lib/session';
import { Logo } from '../shell/icons';
import { CarbonHero, isPeriod, Method, ScoreCard, subtitle, type CarbonPeriod } from '../sustainability/parts';
import '../fleet/fleet.css';

/** The Sustainability report (design-lock §5.11): a print page of the same figures; "Save as PDF" makes the file. */
export function Report() {
  const { me } = useSession();
  const [query] = useSearchParams();
  const q = query.get('period');
  const period = isPeriod(q) ? q : 'month';
  const [c, setC] = useState<CarbonPeriod | null>(null);
  const [failed, setFailed] = useState(false);
  const [at] = useState(() => new Date());
  useEffect(() => {
    api<CarbonPeriod>(`/carbon?period=${period}`).then(setC, () => setFailed(true));
  }, [period]);
  const ready = !!c && !!me;
  const label = c?.label;
  useEffect(() => {
    if (!ready) return;
    const before = document.title;
    document.title = `GreenFleet sustainability report · ${label}`; // the PDF's suggested file name
    // Printed once the figures and the fonts are on the page.
    let live = true;
    void document.fonts.ready.then(() => requestAnimationFrame(() => { if (live) window.print(); }));
    return () => { live = false; document.title = before; };
  }, [ready, label]);
  const zone = me?.org.timeZone ?? 'Asia/Kolkata';
  const generated = new Intl.DateTimeFormat('en-GB', { timeZone: zone, day: 'numeric', month: 'short', year: 'numeric', hour: '2-digit', minute: '2-digit', hourCycle: 'h23' }).format(at);
  return (
    <div style={{ background: '#FFFFFF', minHeight: '100vh' }}>
      <main className="gf-report">
        <header style={{ display: 'flex', flexWrap: 'wrap', alignItems: 'center', justifyContent: 'space-between', gap: 12 }}>
          <div style={{ display: 'flex', alignItems: 'center', gap: 10 }}>
            <span style={{ display: 'flex', flex: 'none', borderRadius: 9, border: '1px solid #E6E3DB' }}><Logo /></span>
            <div>
              <h1 style={{ margin: 0, fontSize: 22, fontWeight: 600, letterSpacing: -0.3 }}>GreenFleet · Sustainability report</h1>
              <div style={{ fontSize: 13, color: '#646A75', marginTop: 2 }}>{me?.org.name ?? '—'} · {c ? subtitle(c) : '—'}</div>
            </div>
          </div>
          <div style={{ display: 'flex', alignItems: 'center', gap: 12 }}>
            <span style={{ fontSize: 13, color: '#646A75' }}>Generated {generated}</span>
            <button type="button" className="btn gf-screen-only" disabled={!ready} onClick={() => window.print()}>Save as PDF</button>
          </div>
        </header>
        {failed ? <ErrBox>Couldn't load the sustainability figures.</ErrBox> : <><CarbonHero c={c} /><ScoreCard s={c?.scorecard ?? null} loading={!c} /><Method c={c} /></>}
      </main>
    </div>
  );
}
