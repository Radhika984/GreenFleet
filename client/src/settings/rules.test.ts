import { describe, expect, it } from 'vitest';
import { bodyOf, formOf, numberIn, RANGE, type Rule } from './rules';

const rules: Rule[] = [
  { key: 'battery_heat', enabled: true, action: 'auto', audience: 'dispatcher', params: { z: 3, limitC: 50, windowMin: 15 } },
  { key: 'low_charge', enabled: true, action: 'approve', audience: 'dispatcher', params: { pct: 15 } },
  { key: 'idle', enabled: false, action: 'alert', audience: 'dispatcher', params: { min: 10 } },
  { key: 'telemetry_delay', enabled: true, action: 'alert', audience: 'dispatcher', params: { min: 3 } },
];

describe('alert rules form', () => {
  it('sends back exactly what was loaded when nothing was changed', () => {
    const b = bodyOf(formOf(rules)) as { rules: { key: string; enabled: boolean; params: object }[] };
    expect(b.rules.map((r) => [r.key, r.enabled, r.params])).toEqual(rules.map((r) => [r.key, r.enabled, r.params]));
  });
  it('only Battery overheating sends an action and an audience (the others are fixed)', () => {
    const b = bodyOf({ ...formOf(rules), action: 'approve', audience: 'all_dispatchers' }) as { rules: Record<string, unknown>[] };
    expect(b.rules[0]).toMatchObject({ action: 'approve', audience: 'all_dispatchers' });
    for (const r of b.rules.slice(1)) expect(Object.keys(r).sort()).toEqual(['enabled', 'key', 'params']);
  });
  it('accepts only numbers in range, and says which field is wrong', () => {
    expect(['15', ' 15 ', '4', '51', '15.5', '', 'abc', '-15', '1e1'].map((t) => numberIn(t, RANGE.pct))).toEqual([15, 15, null, null, null, null, null, null, null]);
    expect(numberIn('48.5', RANGE.limitC)).toBe(48.5);
    const f = formOf(rules);
    expect(bodyOf({ ...f, text: { ...f.text, delayMin: '90' } })).toEqual({ error: 'Telemetry delayed: use 1 to 60 minutes.' });
  });
});
