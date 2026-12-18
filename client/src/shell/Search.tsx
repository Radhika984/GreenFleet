import { useEffect, useRef, useState } from 'react';
import { useNavigate } from 'react-router-dom';
import { api } from '../lib/api';
import { IconSearch } from './icons';
import { ListItem } from './ListItem';

/**
 * Search / Ctrl K (design-lock §5.1): a centred white card with the Fleet search field and up to
 * 8 Incident list-item rows. ↑/↓ move, Enter opens, Esc or an outside click closes.
 */

export interface SearchRow { type: 'van' | 'driver' | 'incident'; kind: string; title: string; sub: string; tone: string; at?: string | null; href: string }

/** "2m", "6m", "1h", "3d" (the Incidents list format). */
export function ago(at: string | number | Date, now = Date.now()): string {
  const s = Math.max(0, (now - new Date(at).getTime()) / 1000);
  if (s < 3600) return `${Math.max(1, Math.floor(s / 60))}m`;
  if (s < 86_400) return `${Math.floor(s / 3600)}h`;
  return `${Math.floor(s / 86_400)}d`;
}

export function SearchPalette({ onClose }: { onClose: () => void }) {
  const nav = useNavigate();
  const card = useRef<HTMLDivElement>(null);
  const [q, setQ] = useState('');
  const [rows, setRows] = useState<SearchRow[] | null>(null);
  const [hi, setHi] = useState(0);
  const [failed, setFailed] = useState(false);

  useEffect(() => {
    const t = q.trim();
    if (!t) {
      setRows(null);
      return;
    }
    let live = true;
    const h = setTimeout(() => {
      api<SearchRow[]>(`/search?q=${encodeURIComponent(t.slice(0, 64))}`).then(
        (r) => { if (live) { setRows(r); setHi(0); setFailed(false); } },
        () => { if (live) { setRows([]); setFailed(true); } },
      );
    }, 120);
    return () => { live = false; clearTimeout(h); };
  }, [q]);

  useEffect(() => {
    const down = (e: MouseEvent) => {
      if (card.current && !card.current.contains(e.target as Node)) onClose();
    };
    document.addEventListener('mousedown', down);
    return () => document.removeEventListener('mousedown', down);
  }, [onClose]);

  const open = (r: SearchRow) => {
    onClose();
    nav(r.href);
  };

  const onKey = (e: React.KeyboardEvent) => {
    if (e.key === 'Escape') return onClose();
    if (!rows?.length) return;
    if (e.key === 'ArrowDown') { e.preventDefault(); setHi((h) => Math.min(rows.length - 1, h + 1)); }
    if (e.key === 'ArrowUp') { e.preventDefault(); setHi((h) => Math.max(0, h - 1)); }
    if (e.key === 'Enter') { e.preventDefault(); const r = rows[hi]; if (r) open(r); }
  };

  const t = q.trim();
  return (
    <div ref={card} className="card" role="dialog" aria-label="Search" onKeyDown={onKey}
      style={{ position: 'fixed', top: 96, left: '50%', transform: 'translateX(-50%)', width: 560, maxWidth: 'calc(100% - 32px)', boxSizing: 'border-box', padding: 12, boxShadow: '0 2px 8px rgba(20,22,26,.12)', zIndex: 50, display: 'flex', flexDirection: 'column', gap: 10 }}>
      <label className="gf-field" style={{ display: 'flex', alignItems: 'center', gap: 8, height: 40, padding: '0 12px', borderRadius: 9, border: '1px solid #D5D1C6', background: '#FFFFFF', color: '#646A75', boxSizing: 'border-box' }}>
        <IconSearch />
        <input autoFocus aria-label="Search" role="combobox" aria-expanded={!!rows?.length} aria-controls="gf-search-rows"
          aria-activedescendant={rows?.length ? `gf-sr-${hi}` : undefined}
          value={q} onChange={(e) => setQ(e.target.value)} placeholder="Vehicle, plate, driver or incident"
          style={{ flex: 1, minWidth: 0, border: 0, outline: 'none', fontSize: 13, color: '#14161A', background: 'transparent' }} />
      </label>
      <div id="gf-search-rows" role="listbox" style={{ display: 'flex', flexDirection: 'column', gap: 2 }}>
        {!t && <div style={{ padding: '12px 14px', fontSize: 13, color: '#646A75' }}>Type a van, plate, driver or incident.</div>}
        {t && rows && rows.length === 0 && (
          <div style={{ padding: '12px 14px', fontSize: 13, color: '#646A75' }}>{failed ? "Couldn't search right now. Try again." : `No matches for “${t}”.`}</div>
        )}
        {rows?.map((r, i) => (
          <ListItem key={r.href + i} id={`gf-sr-${i}`} role="option" ariaSelected={i === hi} selected={i === hi} ellipsis
            kind={r.kind} tone={r.type === 'driver' ? 'neutral' : r.tone} title={r.title} sub={r.sub}
            time={r.type === 'incident' && r.at ? ago(r.at) : undefined} titleAttr={r.title}
            onMouseEnter={() => setHi(i)} onClick={() => open(r)} />
        ))}
      </div>
    </div>
  );
}
