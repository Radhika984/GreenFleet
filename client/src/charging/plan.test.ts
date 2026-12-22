import { describe, expect, it } from 'vitest';
import { hourOf, pct, vanPlans, type PlanRow, showLabel } from './plan';

const Z = 'Asia/Kolkata';
const at = (day: number, hm: string) => new Date(`2030-03-${String(day).padStart(2, '0')}T${hm}:00+05:30`).toISOString();
const now = Date.parse(at(13, '14:32'));
const row = (vanCode: string, start: string, end: string, o: Partial<PlanRow> = {}): PlanRow => ({ vanCode, start, end, kind: 'depot', label: 'Bay 1', status: 'planned', movable: true, ...o });

describe('charging timeline (16: 06–22 h)', () => {
  it('hours count from today\'s local midnight, across days', () => {
    expect(hourOf(at(13, '09:30'), now, Z)).toBeCloseTo(9.5);
    expect(hourOf(at(14, '01:15'), now, Z)).toBeCloseTo(25.25);
    expect(hourOf(at(12, '23:00'), now, Z)).toBeCloseTo(-1);
  });
  it('places bars as the design: 09 h at 18.75 %, 16 h at 62.5 %', () => {
    expect(pct(9)).toBe(18.75);
    expect(pct(16)).toBe(62.5);
    const [v] = vanPlans([row('EV-24', at(13, '09:30'), at(13, '11:00'))], now, Z);
    expect(v!.bars[0]!.left).toBeCloseTo(21.875);
    expect(v!.bars[0]!.width).toBeCloseTo(9.375);
    expect(v!.bars[0]!.title).toBe('09:30–11:00 · Bay 1');
  });
  it('cuts bars at the edges and says a session wholly outside in words', () => {
    const [cut, late, early] = vanPlans([row('EV-01', at(13, '21:00'), at(14, '01:00')), row('EV-02', at(13, '22:30'), at(13, '23:45'), { label: 'Bay 2' }), row('EV-03', at(13, '02:00'), at(13, '04:00'))], now, Z, ['EV-01', 'EV-02', 'EV-03']);
    expect(cut!.bars[0]!.left + cut!.bars[0]!.width).toBeCloseTo(100);
    expect(late).toMatchObject({ bars: [], outside: { side: 'right', text: '22:30–23:45 · Bay 2' } });
    expect(early!.outside!.side).toBe('left');
  });
  it('one row per van, in the order already shown; a new van goes last', () => {
    const rows = [row('EV-09', at(13, '18:00'), at(13, '20:30')), row('EV-24', at(13, '18:30'), at(13, '21:00')), row('EV-09', at(13, '10:00'), at(13, '11:00')), row('EV-02', at(13, '08:00'), at(13, '09:00'))];
    const out = vanPlans(rows, now, Z, ['EV-24', 'EV-09', 'EV-30']);
    expect(out.map((v) => v.code)).toEqual(['EV-24', 'EV-09', 'EV-02']);
    expect(out[1]!.bars.map((b) => b.key)).toEqual(['EV-09-0', 'EV-09-1']);
    expect(out[1]!.bars[0]!.left).toBeLessThan(out[1]!.bars[1]!.left);
  });
});

describe('showLabel: no label cut to a stub at a bar end (visual review, 22 Dec 2026)', () => {
  it('shows a label that fits its bar', () => { expect(showLabel(50, 30)).toBe(true); });
  it('hides a label in a short bar it does not fit (the "Ba" case)', () => { expect(showLabel(20, 30)).toBe(false); expect(showLabel(41, 30)).toBe(false); });
  it('a long bar keeps its long label, clipped as in the design', () => { expect(showLabel(60, 120)).toBe(true); });
});
