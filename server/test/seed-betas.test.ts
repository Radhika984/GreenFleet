import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { fixedClock } from '../src/core/clock.js';
import { createMemoryLogger } from '../src/core/log.js';
import { Baselines } from '../src/modules/anomaly/baselines.js';
import { LOAD_PARTS, MODES } from '../src/modules/anomaly/stats.js';
import { TelemetryMin, VanEvent } from '../src/modules/telemetry/model.js';
import { generateHistory } from '../src/seed/history.js';
import { vanProfiles } from '../src/seed/profiles.js';
import { startTestDb } from './mongo.js';

/**
 * on a freshly seeded database every van has usable driving and charging
 * βs in every thermal mode from the first start; no mode falls back to β = 0. The seeded
 * minutes include drive → hub charge → drive (or park) sessions with the simulator's physics.
 */

let db: Awaited<ReturnType<typeof startTestDb>>;
const today = new Date('2026-12-12T06:30:00Z');
const log = createMemoryLogger();
let b: Baselines;
let codes: string[];

beforeAll(async () => {
  db = await startTestDb();
  const profiles = vanProfiles(today);
  codes = profiles.map((p) => p.code);
  const h = generateHistory(today, profiles);
  await TelemetryMin.insertMany(h.minutes);
  await VanEvent.insertMany(h.events);
  b = new Baselines(log, fixedClock(today));
  await b.load();
}, 300_000);

afterAll(async () => {
  await db?.stop();
});

describe('βs learnt from the seeded history', () => {
  it('no van, mode or load falls back to β = 0, and the start-up log says so', () => {
    const sum = b.betaSummary(codes);
    const none: string[] = [];
    for (const mode of MODES) for (const v of codes) for (const p of LOAD_PARTS) if (sum[mode][v]![p].source === 'none') none.push(`${v} ${mode}/${p}: ${sum[mode][v]![p].why}`);
    expect(none).toEqual([]);
    const lines = log.lines.filter((l) => l.msg === 'load β by van');
    expect(lines).toHaveLength(MODES.length * LOAD_PARTS.length);
    for (const l of lines) expect(l.none).toBe(0);
  });

  it('recovers the simulator physics: β_drive ≈ 1.1 °C/kW and β_charge ≈ 0.55 °C/kW', () => {
    for (const mode of MODES) {
      const f = b.beta('*', mode);
      expect(f.drive.beta, mode).toBeGreaterThan(0.8);
      expect(f.drive.beta, mode).toBeLessThan(1.3);
      expect(f.charge.beta, mode).toBeGreaterThan(0.35);
      expect(f.charge.beta, mode).toBeLessThan(0.75);
    }
  });
});
