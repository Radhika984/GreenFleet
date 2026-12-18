/** The closed icon set (design-lock §1.5): paths copied from design/source. No new icon is drawn. */
import type { CSSProperties } from 'react';

interface P {
  size?: number;
  stroke?: string;
  style?: CSSProperties;
}
const base = (size: number, stroke: string, style?: CSSProperties) => ({
  width: size,
  height: size,
  viewBox: '0 0 24 24',
  fill: 'none',
  stroke,
  strokeWidth: 1.8,
  strokeLinejoin: 'round' as const,
  'aria-hidden': true,
  style,
});

export const Logo = ({ size = 28 }: { size?: number }) => (
  <svg width={size} height={size} viewBox="0 0 28 28" aria-hidden="true">
    <rect width="28" height="28" rx="8" fill="#FFFFFF" />
    <path d="M20.5 10.5A7.5 7.5 0 1 0 21 16h-5.5" fill="none" stroke="#13795B" strokeWidth="2.4" strokeLinecap="round" />
    <circle cx="15.5" cy="16" r="2" fill="#13795B" />
  </svg>
);

export const IconMap = ({ size = 18, stroke = 'currentColor', style }: P) => (
  <svg {...base(size, stroke, style)}><path d="M9 4 3 6.5v13L9 17l6 2.5 6-2.5v-13L15 7 9 4Z" /><path d="M9 4v13M15 7v12.5" /></svg>
);
export const IconTriangle = ({ size = 18, stroke = 'currentColor', style }: P) => (
  <svg {...base(size, stroke, style)}><path d="M12 3 2 20h20L12 3Z" /><path d="M12 10v4M12 17h.01" /></svg>
);
export const IconTruck = ({ size = 18, stroke = 'currentColor', style }: P) => (
  <svg {...base(size, stroke, style)}><path d="M3 6h11v10H3zM14 9h4l3 3v4h-7" /><circle cx="7" cy="17.5" r="1.8" /><circle cx="17" cy="17.5" r="1.8" /></svg>
);
export const IconBolt = ({ size = 18, stroke = 'currentColor', style }: P) => (
  <svg {...base(size, stroke, style)}><path d="M13 2 4 14h7l-1 8 9-12h-7l1-8Z" /></svg>
);
export const IconLeaf = ({ size = 18, stroke = 'currentColor', style }: P) => (
  <svg {...base(size, stroke, style)}><path d="M5 19c0-8 5-14 15-15-1 10-7 15-15 15Z" /><path d="M5 19 13 11" /></svg>
);
export const IconSliders = ({ size = 18, stroke = 'currentColor', style }: P) => (
  <svg width={size} height={size} viewBox="0 0 24 24" fill="none" stroke={stroke} strokeWidth={1.8} aria-hidden="true" style={style}>
    <path d="M4 6h10M18 6h2M4 12h4M12 12h8M4 18h12" /><circle cx="16" cy="6" r="2" /><circle cx="10" cy="12" r="2" /><circle cx="18" cy="18" r="2" />
  </svg>
);
export const IconSearch = ({ size = 16, stroke = 'currentColor', style }: P) => (
  <svg width={size} height={size} viewBox="0 0 24 24" fill="none" stroke={stroke} strokeWidth={1.8} aria-hidden="true" style={style}>
    <circle cx="11" cy="11" r="7" /><path d="m20 20-3.5-3.5" />
  </svg>
);
export const IconBell = ({ size = 18, stroke = 'currentColor', style, width = 1.8 }: P & { width?: number }) => (
  <svg width={size} height={size} viewBox="0 0 24 24" fill="none" stroke={stroke} strokeWidth={width} aria-hidden="true" style={style}>
    <path d="M6 16v-5a6 6 0 0 1 12 0v5l1.5 2h-15L6 16Z" /><path d="M10 20a2 2 0 0 0 4 0" />
  </svg>
);
export const IconSun = ({ size = 16, stroke = 'currentColor', style }: P) => (
  <svg width={size} height={size} viewBox="0 0 24 24" fill="none" stroke={stroke} strokeWidth={1.8} aria-hidden="true" style={style}>
    <circle cx="12" cy="12" r="5" /><path d="M12 3v3M12 18v3M3 12h3M18 12h3" />
  </svg>
);
export const IconCheck = ({ size = 16, style }: P) => (
  <svg width={size} height={size} viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth={2.2} aria-hidden="true" style={style}>
    <path d="m5 12 4.5 4.5L19 7" />
  </svg>
);
/** The error-box triangle (01b): stroke 2. */
export const IconAlert = ({ size = 16, style }: P) => (
  <svg width={size} height={size} viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth={2} strokeLinejoin="round" aria-hidden="true" style={style}>
    <path d="M12 3 2 20h20L12 3Z" /><path d="M12 10v4M12 17h.01" />
  </svg>
);

export const Google = () => (
  <svg width="16" height="16" viewBox="0 0 24 24" aria-hidden="true">
    <path d="M21.6 12.2c0-.7-.1-1.3-.2-2H12v3.8h5.4a4.6 4.6 0 0 1-2 3v2.5h3.2c1.9-1.7 3-4.3 3-7.3Z" fill="#4285F4" />
    <path d="M12 22c2.7 0 5-.9 6.6-2.4l-3.2-2.5c-.9.6-2 1-3.4 1-2.6 0-4.8-1.8-5.6-4.1H3.1v2.6A10 10 0 0 0 12 22Z" fill="#34A853" />
    <path d="M6.4 14c-.2-.6-.3-1.3-.3-2s.1-1.4.3-2V7.4H3.1a10 10 0 0 0 0 9.2L6.4 14Z" fill="#FBBC05" />
    <path d="M12 6c1.5 0 2.8.5 3.8 1.5l2.9-2.9A10 10 0 0 0 3.1 7.4L6.4 10C7.2 7.7 9.4 6 12 6Z" fill="#EA4335" />
  </svg>
);
export const Microsoft = () => (
  <svg width="16" height="16" viewBox="0 0 24 24" aria-hidden="true">
    <path d="M3 3h8.5v8.5H3z" fill="#F25022" /><path d="M12.5 3H21v8.5h-8.5z" fill="#7FBA00" />
    <path d="M3 12.5h8.5V21H3z" fill="#00A4EF" /><path d="M12.5 12.5H21V21h-8.5z" fill="#FFB900" />
  </svg>
);
