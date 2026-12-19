import { useCallback, useEffect, useRef, useState } from 'react';
import { useNavigate } from 'react-router-dom';
import { api } from '../lib/api';
import { useOnReconnect, useSocketEvent } from '../lib/socket';
import { ago } from '../shell/Search';
import { IconBell } from '../shell/icons';
import { ListItem } from '../shell/ListItem';
import type { NotificationRow } from './types';

/**
 * Notifications bell (Main.dc.html; design-lock §5.2): the red dot while anything is unread, and a
 * card under the bell with the latest 8 events as Incident list-item rows (unread rows tinted),
 * "Mark all read", and a click that opens the event and marks it read.
 */

const KIND: Record<string, string> = { incident_opened: 'Incident opened', incident_resolved: 'Incident resolved', work_order: 'Work order', van_added: 'Vehicle added' };

export function Bell() {
  const nav = useNavigate();
  const [open, setOpen] = useState(false);
  const [data, setData] = useState<{ unread: number; items: NotificationRow[] } | null>(null);
  const wrap = useRef<HTMLDivElement>(null);

  const load = useCallback(() => {
    api<{ unread: number; items: NotificationRow[] }>('/notifications?limit=8').then(setData, () => undefined);
  }, []);
  useEffect(load, [load]);
  useOnReconnect(load);
  useSocketEvent<NotificationRow>('notification:new', (row) => {
    setData((d) => (d ? { unread: d.unread + (row.read ? 0 : 1), items: [row, ...d.items.filter((i) => i.id !== row.id)].slice(0, 8) } : d));
  });

  useEffect(() => {
    if (!open) return;
    const onKey = (e: KeyboardEvent) => { if (e.key === 'Escape') setOpen(false); };
    const onDown = (e: PointerEvent) => { if (wrap.current && !wrap.current.contains(e.target as Node)) setOpen(false); };
    window.addEventListener('keydown', onKey);
    window.addEventListener('pointerdown', onDown);
    return () => { window.removeEventListener('keydown', onKey); window.removeEventListener('pointerdown', onDown); };
  }, [open]);

  const markRead = async (ids: string[] | 'all') => {
    const r = await api<{ unread: number }>('/notifications/read', { method: 'POST', body: { ids } }).catch(() => null);
    if (!r) return;
    setData((d) => (d ? { unread: r.unread, items: d.items.map((i) => (ids === 'all' || ids.includes(i.id) ? { ...i, read: true } : i)) } : d));
  };

  const unread = data?.unread ?? 0;
  return (
    <div ref={wrap} style={{ position: 'relative' }}>
      <button type="button" className="btn gf-touch" aria-label={unread ? `Notifications, ${unread} unread` : 'Notifications'} aria-expanded={open} onClick={() => setOpen((o) => !o)} style={{ width: 40, padding: 0, position: 'relative' }}>
        <IconBell size={18} />
        {unread > 0 && <span data-testid="bell-dot" style={{ position: 'absolute', top: 9, right: 10, width: 7, height: 7, borderRadius: '50%', background: '#E8492F', border: '2px solid #FFFFFF' }} />}
      </button>
      {open && (
        <div className="card" role="dialog" aria-label="Notifications" style={{ position: 'absolute', top: 48, right: 0, width: 360, maxWidth: 'calc(100vw - 32px)', padding: 12, boxSizing: 'border-box', boxShadow: '0 2px 8px rgba(20,22,26,.12)', zIndex: 20, display: 'flex', flexDirection: 'column', gap: 2 }}>
          <div style={{ display: 'flex', alignItems: 'baseline', justifyContent: 'space-between', padding: '2px 4px 8px' }}>
            <h2 style={{ margin: 0, fontSize: 15, fontWeight: 600 }}>Notifications</h2>
            {unread > 0 && <button type="button" className="gf-link gf-touch" style={{ fontSize: 13 }} onClick={() => void markRead('all')}>Mark all read</button>}
          </div>
          {data && data.items.length === 0 && <div style={{ padding: '12px 14px', fontSize: 13, color: '#646A75' }}>No notifications yet.</div>}
          {!data && <div style={{ padding: '12px 14px', fontSize: 13, color: '#646A75' }}>Loading…</div>}
          {data?.items.map((n) => (
            <ListItem
              key={n.id} kind={KIND[n.kind] ?? n.kind} tone={n.tone} title={n.title} sub={n.sub} time={ago(n.at)} tint={!n.read} ellipsis titleAttr={n.title}
              onClick={() => { if (!n.read) void markRead([n.id]); setOpen(false); nav(n.href); }}
            />
          ))}
        </div>
      )}
    </div>
  );
}
