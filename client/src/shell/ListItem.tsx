import type { CSSProperties, ReactNode } from 'react';

/** Incident list item (Incident.dc.html; design-lock §1.4), reused by search and notifications (§5.1, §5.2). */

export type Tone = 'critical' | 'watch' | 'ok' | 'charging' | 'accent' | 'moving' | 'depot' | 'neutral' | string;

/** Dot and kind-line text colour per tone, from the design's status colours. */
export function toneColours(tone: Tone): { dot: string; text: string } {
  switch (tone) {
    case 'critical': return { dot: '#E8492F', text: '#B4301A' };
    case 'watch': return { dot: '#D98A0B', text: '#8A4D00' };
    case 'ok': return { dot: '#13795B', text: '#13795B' };
    case 'charging': return { dot: '#0B7C8C', text: '#0B6874' };
    case 'accent': return { dot: '#2347E6', text: '#1B39C2' };
    case 'moving': return { dot: '#14161A', text: '#2A2D33' };
    case 'depot': return { dot: '#6B717C', text: '#4A505A' };
    default: return { dot: '#9AA0A8', text: '#4A505A' };
  }
}

export function Dot({ colour, size = 8 }: { colour: string; size?: number }) {
  return (
    <svg width={size} height={size} viewBox="0 0 8 8" aria-hidden="true" style={{ flex: 'none' }}>
      <circle cx="4" cy="4" r="4" fill={colour} />
    </svg>
  );
}

interface Props {
  kind: string;
  tone: Tone;
  title: ReactNode;
  sub?: ReactNode;
  time?: string;
  selected?: boolean;
  /** Unread notification rows use the "Why" table's row tint (§5.2). */
  tint?: boolean;
  onClick?: () => void;
  onMouseEnter?: () => void;
  id?: string;
  role?: string;
  ariaSelected?: boolean;
  titleAttr?: string;
  /** One line with an ellipsis (search and notification rows, design-lock §6). The Incidents list wraps, as designed. */
  ellipsis?: boolean;
}

export function ListItem({ kind, tone, title, sub, time, selected, tint, onClick, onMouseEnter, id, role, ariaSelected, titleAttr, ellipsis }: Props) {
  const c = toneColours(tone);
  const style: CSSProperties = {
    display: 'block', width: '100%', textAlign: 'left', padding: '12px 14px', borderRadius: 12, boxSizing: 'border-box',
    border: `1px solid ${selected ? '#C9D3FA' : 'transparent'}`,
    background: selected ? '#FFFFFF' : tint ? '#F5F7FF' : 'transparent',
    boxShadow: selected ? '0 0 0 3px #EEF1FE' : 'none',
    color: '#14161A', fontFamily: 'inherit',
  };
  const clip = ellipsis ? 'gf-ellipsis' : undefined;
  return (
    <button type="button" id={id} role={role} aria-selected={ariaSelected} style={style} onClick={onClick} onMouseEnter={onMouseEnter} title={titleAttr}>
      <span style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', gap: 8 }}>
        <span style={{ display: 'inline-flex', alignItems: 'center', gap: 6, fontSize: 12, fontWeight: 600, color: c.text, }}>
          <span style={{ width: 8, height: 8, borderRadius: '50%', background: c.dot, flex: 'none' }} />
          {kind}
        </span>
        {time && <span className="mono" style={{ fontSize: 11, color: '#646A75', flex: 'none' }}>{time}</span>}
      </span>
      <span className={clip} style={{ display: 'block', fontSize: 14, fontWeight: 600, marginTop: 4 }}>{title}</span>
      {sub && <span className={clip} style={{ display: 'block', fontSize: 12, color: '#646A75', marginTop: 2 }}>{sub}</span>}
    </button>
  );
}
