import type { ReactNode } from 'react';
import { Logo } from './icons';

/**
 * The dark hero of the Login design, shared by Sign in and Set password. `children` are the three bottom figures.
 * The headline and paragraph max-widths (424, 432 px) give the design's line breaks in IBM Plex
 * ("Catch the problem / before the driver does."; "…routes for / …small problems / before…"; owner,
 * 18 Dec 2026): measured in Plex, the lines fit at 401 and 422 px and the next word overflows at 453 and 442.
 * The map's placement is in base.css (.gf-hero-map).
 */
export function LoginHero({ children }: { children: ReactNode }) {
  return (
    <section className="gf-hero" style={{ flex: '1 1 520px', position: 'relative', isolation: 'isolate', overflow: 'hidden', background: '#14161A', color: '#FFFFFF', padding: '40px 48px', boxSizing: 'border-box', display: 'flex', flexDirection: 'column', justifyContent: 'space-between', gap: 40, minHeight: 560 }}>
      <div style={{ display: 'flex', alignItems: 'center', gap: 10 }}>
        <Logo size={32} />
        <span style={{ fontWeight: 600, fontSize: 17 }}>GreenFleet</span>
      </div>
      <HeroBand />
      <div style={{ maxWidth: 460 }}>
        <h1 style={{ margin: 0, fontSize: 40, lineHeight: 1.1, fontWeight: 600, letterSpacing: -0.8, maxWidth: 424 }}>Catch the problem before the driver does.</h1>
        <div className="gf-hero-anchor" style={{ paddingTop: 16 }}>
          <svg viewBox="0 0 700 900" preserveAspectRatio="xMidYMid slice" aria-hidden="true" className="gf-hero-map">
            <g fill="none" stroke="#2A2D33" strokeWidth="2"><path d="M-20 120H720M-20 300H720M-20 520H720M-20 700H720M90 -20V920M260 -20V920M430 -20V920M600 -20V920" /></g>
            <path d="M420 -20C400 140 450 220 430 360S380 560 440 680S470 860 450 920" stroke="#1E2A33" strokeWidth="22" fill="none" />
            <g fill="none" stroke="#3A3E46" strokeWidth="5" strokeLinecap="round"><polyline points="-20,640 200,600 420,520 720,430" /><polyline points="-20,260 220,256 460,236 720,210" /><polyline points="300,-20 310,200 330,460 340,920" /></g>
            <g className="gf-hero-marks">
            <polyline points="80,620 200,600 320,555 420,520 520,488" fill="none" stroke="#7BE3A6" strokeWidth="3" strokeLinecap="round" strokeOpacity="0.9" />
            <polyline points="330,460 340,360 360,280 400,240 460,236" fill="none" stroke="#7E95FF" strokeWidth="3" strokeDasharray="7 6" strokeLinecap="round" data-hero-route="" />
            <circle cx="520" cy="488" r="6" fill="#7BE3A6" data-hero-marker="" /><circle cx="330" cy="460" r="7" fill="#FF7A5C" /><circle cx="330" cy="460" r="18" fill="none" stroke="#FF7A5C" strokeOpacity="0.5" strokeWidth="2" data-hero-marker="" />
            <rect x="452" y="222" width="28" height="28" rx="8" fill="#FFFFFF" data-hero-marker="" /><path d="M468 228l-7 9h5l-1 7 7-10h-5z" fill="#0B7C8C" />
            </g>
          </svg>
          <p style={{ margin: 0, maxWidth: 432, fontSize: 16, lineHeight: 1.55, color: '#C9CDD4' }}>GreenFleet watches battery health, charging and routes for your electric delivery fleet, and acts on small problems before they become breakdowns.</p>
        </div>
      </div>
      <div style={{ display: 'grid', gridTemplateColumns: 'repeat(3, minmax(0, 1fr))', gap: 16, maxWidth: 560 }}>{children}</div>
    </section>
  );
}

/**
 * Phones (< 600 px; ): the hero map in its own band between the logo and the headline,
 * where no text sits, so the text stays on the plain dark background. The same elements as the hero
 * map at the same sizes and colours (grid, river, roads, the green trip, the dashed reroute, the
 * charger tile, the red van and its halo), arranged for a 160 px strip. Hidden from 600 px (base.css).
 */
function HeroBand() {
  return (
    <svg className="gf-hero-band" viewBox="0 0 390 160" preserveAspectRatio="xMidYMid slice" aria-hidden="true">
      <g fill="none" stroke="#2A2D33" strokeWidth="2"><path d="M-20 82H410M60 -20V180M330 -20V180" /></g>
      <path d="M246 -20C236 30 258 70 248 110S238 160 244 180" stroke="#1E2A33" strokeWidth="22" fill="none" />
      <g fill="none" stroke="#3A3E46" strokeWidth="5" strokeLinecap="round"><polyline points="-20,150 140,132 260,112 410,92" /><polyline points="-20,46 120,45 260,40 410,34" /><polyline points="136,-20 140,60 144,180" /></g>
      <polyline points="184,127 260,112 350,100" fill="none" stroke="#7BE3A6" strokeWidth="3" strokeLinecap="round" strokeOpacity="0.9" />
      <polyline points="141,104 140,72 146,50 180,44 284,40" fill="none" stroke="#7E95FF" strokeWidth="3" strokeDasharray="7 6" strokeLinecap="round" data-band-marker="" />
      <circle cx="350" cy="100" r="6" fill="#7BE3A6" data-band-marker="" /><circle cx="141" cy="112" r="7" fill="#FF7A5C" /><circle cx="141" cy="112" r="18" fill="none" stroke="#FF7A5C" strokeOpacity="0.5" strokeWidth="2" data-band-marker="" />
      <rect x="284" y="26" width="28" height="28" rx="8" fill="#FFFFFF" data-band-marker="" /><path d="M300 32l-7 9h5l-1 7 7-10h-5z" fill="#0B7C8C" />
    </svg>
  );
}

export function HeroFigure({ value, label, title, testId }: { value: string; label: string; title?: string; testId?: string }) {
  return (
    <div style={{ borderTop: '1px solid #3A3E46', paddingTop: 12 }} title={title} data-testid={testId}>
      <div className="mono" style={{ fontSize: 20 }}>{value}</div>
      <div style={{ fontSize: 12, color: '#A9AEB7', marginTop: 2 }}>{label}</div>
    </div>
  );
}
