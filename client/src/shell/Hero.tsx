import type { CSSProperties, ReactNode } from 'react';

/** The dark page hero with its contour lines (Fleet, Vehicle, Charging, Sustainability; design-lock §1.1). */
export function Hero({ children, style, label }: { children: ReactNode; style?: CSSProperties; label?: string }) {
  return (
    <section aria-label={label} className="gf-dark-hero" style={style}>
      <svg viewBox="0 0 1200 300" preserveAspectRatio="xMidYMid slice" aria-hidden="true" style={{ position: 'absolute', inset: 0, width: '100%', height: '100%' }}>
        <g fill="none" stroke="#1D2025" strokeWidth="1.5"><path d="M-20 250C200 210 340 270 560 220S900 130 1220 170M-20 190C220 160 360 210 580 160S920 80 1220 110M-20 130C240 110 380 150 600 100S940 30 1220 50M-20 70C260 60 400 90 620 40S960 -20 1220 -10" /></g>
      </svg>
      {children}
    </section>
  );
}

/** The side-view van (`#evs` in the sources), drawn in `currentColor`. */
export const VanSide = ({ colour, width = 34, height = 22 }: { colour: string; width?: number; height?: number }) => (
  <svg width={width} height={height} viewBox="-13 -8 26 16" aria-hidden="true" style={{ color: colour }}>
    <rect x="-12" y="-6.5" width="15" height="10" rx="1.6" fill="currentColor" /><path d="M3.5 -3.5H8L11.5 0.2V3.5H3.5Z" fill="currentColor" /><path d="M4.6 -2.5H7.6L10 0H4.6Z" fill="#BFD9E6" />
    <circle cx="-7.5" cy="4.2" r="2.4" fill="#0B0C0E" /><circle cx="7" cy="4.2" r="2.4" fill="#0B0C0E" /><circle cx="-7.5" cy="4.2" r="0.9" fill="#9AA0A8" /><circle cx="7" cy="4.2" r="0.9" fill="#9AA0A8" />
    <path d="M-4 -4.8-6.6-1h2l-.8 2.8 3-4h-2z" fill="#14161A" fillOpacity="0.8" />
  </svg>
);
