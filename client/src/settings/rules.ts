/** Settings › Alert rules: the editable values, their ranges (requirements §4) and what is sent to PUT /rules. */

export type RuleKey = 'battery_heat' | 'low_charge' | 'idle' | 'telemetry_delay';
export interface Rule { key: RuleKey; enabled: boolean; action: 'auto' | 'approve' | 'alert'; audience: 'dispatcher' | 'all_dispatchers'; params: { z?: number; limitC?: number; windowMin?: number; pct?: number; min?: number } }

export type Field = 'limitC' | 'windowMin' | 'pct' | 'idleMin' | 'delayMin';
export interface Form {
  on: Record<RuleKey, boolean>; z: number; action: Rule['action']; audience: Rule['audience'];
  /** As typed, so a half-typed number is kept and explained instead of being changed. */
  text: Record<Field, string>;
}

export const RANGE: Record<Field, { min: number; max: number; whole: boolean; says: string }> = {
  limitC: { min: 40, max: 60, whole: false, says: 'Battery overheating: use 40 to 60 °C.' },
  windowMin: { min: 5, max: 60, whole: true, says: 'Battery overheating: use 5 to 60 minutes.' },
  pct: { min: 5, max: 50, whole: true, says: 'Low charge: use 5 to 50 %.' },
  idleMin: { min: 1, max: 120, whole: true, says: 'Idle at a drop: use 1 to 120 minutes.' },
  delayMin: { min: 1, max: 60, whole: true, says: 'Telemetry delayed: use 1 to 60 minutes.' },
};

/** The number in a field, or null when it is not one the rule accepts. */
export function numberIn(text: string, r: { min: number; max: number; whole: boolean }): number | null {
  const t = text.trim();
  if (!/^\d+(\.\d+)?$/.test(t)) return null;
  const n = Number(t);
  return n >= r.min && n <= r.max && (!r.whole || Number.isInteger(n)) ? n : null;
}

export function formOf(rules: Rule[]): Form {
  const by = (k: RuleKey) => rules.find((r) => r.key === k)!;
  const heat = by('battery_heat');
  const s = (n: number | undefined) => String(n ?? '');
  return {
    on: { battery_heat: heat.enabled, low_charge: by('low_charge').enabled, idle: by('idle').enabled, telemetry_delay: by('telemetry_delay').enabled },
    z: heat.params.z ?? 3, action: heat.action, audience: heat.audience,
    text: { limitC: s(heat.params.limitC), windowMin: s(heat.params.windowMin), pct: s(by('low_charge').params.pct), idleMin: s(by('idle').params.min), delayMin: s(by('telemetry_delay').params.min) },
  };
}

/** The first field that can't be saved, in words, or the body of PUT /rules. */
export function bodyOf(f: Form): { error: string } | { rules: object[] } {
  const v = {} as Record<Field, number>;
  for (const k of Object.keys(RANGE) as Field[]) {
    const n = numberIn(f.text[k], RANGE[k]);
    if (n === null) return { error: RANGE[k].says };
    v[k] = n;
  }
  return {
    rules: [
      { key: 'battery_heat', enabled: f.on.battery_heat, action: f.action, audience: f.audience, params: { z: f.z, limitC: v.limitC, windowMin: v.windowMin } },
      { key: 'low_charge', enabled: f.on.low_charge, params: { pct: v.pct } },
      { key: 'idle', enabled: f.on.idle, params: { min: v.idleMin } },
      { key: 'telemetry_delay', enabled: f.on.telemetry_delay, params: { min: v.delayMin } },
    ],
  };
}
