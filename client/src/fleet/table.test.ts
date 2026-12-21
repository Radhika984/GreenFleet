import { describe, expect, it } from 'vitest';
import { filterRows, inTab, pillText, toCsv, type VanRow } from './table';

const van = (code: string, over: Partial<VanRow> = {}): VanRow => ({
  code, plate: `UP16 EV ${code.slice(3)}00`, status: 'moving', statusText: 'On route', driver: null, socPct: 50, rangeKm: 80, packC: 31.5, sohPct: 94,
  nextService: { label: 'in 3 days', days: 3, title: 'Tyre rotation' }, now: 'Depot → Vaishali', stale: false, staleMin: null, ...over,
});
const rows = [van('EV-01'), van('EV-02', { status: 'charging' }), van('EV-10', { status: 'watch', driver: 'Neha Singh' }), van('EV-07', { status: 'critical', driver: 'Arjun Verma' }), van('EV-03', { status: 'depot' })];

describe('Fleet table', () => {
  it('puts critical first, then attention, then by number', () => {
    expect(filterRows(rows, 'all', '').map((v) => v.code)).toEqual(['EV-07', 'EV-10', 'EV-01', 'EV-02', 'EV-03']);
  });
  it('counts attention vans as on the road, and every van in exactly one of road, charging and depot', () => {
    expect(filterRows(rows, 'mov', '').map((v) => v.code)).toEqual(['EV-07', 'EV-10', 'EV-01']);
    for (const v of rows) expect((['mov', 'chg', 'dep'] as const).filter((t) => inTab(v, t))).toHaveLength(1);
  });
  it('searches vehicle, plate and driver inside the tab, ignoring case and outer spaces', () => {
    expect(filterRows(rows, 'att', ' ARJUN ').map((v) => v.code)).toEqual(['EV-07']);
    expect(filterRows(rows, 'all', 'up16 ev 02').map((v) => v.code)).toEqual(['EV-02']);
    expect(filterRows(rows, 'chg', 'arjun')).toEqual([]);
  });
  it('says how long a silent van has sent nothing', () => {
    expect(pillText(van('EV-01', { stale: true, staleMin: 4 }))).toBe('No data 4 min');
    expect(pillText(van('EV-01', { stale: true }))).toBe('No data');
  });
  it('exports quoted CSV that no spreadsheet runs as a formula', () => {
    const csv = toCsv([van('EV-01', { driver: '=HYPERLINK("x")', now: 'Sector 62, Noida', packC: null })]);
    const [head, line, end] = csv.split('\r\n');
    expect(head!.split(',')).toHaveLength(10);
    expect(line).toBe(`EV-01,UP16 EV 0100,On route,"'=HYPERLINK(""x"")",50,80,,94,in 3 days,"Sector 62, Noida"`);
    expect(end).toBe('');
  });
});
