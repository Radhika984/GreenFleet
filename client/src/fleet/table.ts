import type { VanStatus } from '../command/types';

/** GET /vans (Fleet table and roster). */
export interface VanRow {
  code: string; plate: string; status: VanStatus; statusText: string; driver: string | null;
  socPct: number | null; rangeKm: number | null; packC: number | null; sohPct: number | null;
  nextService: { label: string; days: number | null; title: string | null }; now: string; stale: boolean; staleMin: number | null;
}

export type Tab = 'all' | 'mov' | 'att' | 'chg' | 'dep';
export const TABS: [Tab, string][] = [['all', 'All'], ['mov', 'On the road'], ['att', 'Needs attention'], ['chg', 'Charging'], ['dep', 'At depot']];
export const PAGE = 12;

const attention = (v: VanRow) => v.status === 'critical' || v.status === 'watch';
/** "On the road" includes the vans that need attention, as in the design (24 = 21 + 2 + 1). */
export const inTab = (v: VanRow, t: Tab): boolean =>
  t === 'all' || (t === 'att' ? attention(v) : t === 'mov' ? v.status === 'moving' || attention(v) : t === 'chg' ? v.status === 'charging' : v.status === 'depot');

/** Critical first, then the other vans that need attention, then by number (the design's order). */
export function sortRows(rows: VanRow[]): VanRow[] {
  const rank = (v: VanRow) => (v.status === 'critical' ? 0 : v.status === 'watch' ? 1 : 2);
  return [...rows].sort((a, b) => rank(a) - rank(b) || a.code.localeCompare(b.code, 'en', { numeric: true }));
}

/** The table's filter: the tab and a search over vehicle, plate and driver. */
export function filterRows(rows: VanRow[], tab: Tab, q: string): VanRow[] {
  const s = q.trim().toLowerCase();
  return sortRows(rows).filter((v) => inTab(v, tab) && (!s || `${v.code} ${v.plate} ${v.driver ?? ''}`.toLowerCase().includes(s)));
}

/** The pill text: a van that stopped reporting says so (design-lock §5.9). */
export const pillText = (v: VanRow): string => (v.stale ? (v.staleMin !== null ? `No data ${v.staleMin} min` : 'No data') : v.statusText);

const cell = (v: string | number | null): string => {
  let s = v === null ? '' : String(v);
  // A cell that a spreadsheet would run as a formula is kept as text.
  if (typeof v === 'string' && /^[=+\-@\t\r]/.test(s)) s = `'${s}`;
  return /[",\r\n]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s;
};

/** Export CSV: every row of the current filter (all pages), the table's columns. */
export function toCsv(rows: VanRow[]): string {
  const head = ['Vehicle', 'Plate', 'Status', 'Driver', 'Charge (%)', 'Range (km)', 'Battery temp (°C)', 'Battery health (%)', 'Next service', 'Now'];
  const lines = rows.map((v) => [v.code, v.plate, pillText(v), v.driver, v.socPct, v.rangeKm, v.packC, v.sohPct, v.nextService.label, v.now].map(cell).join(','));
  return `${[head.join(','), ...lines].join('\r\n')}\r\n`;
}
