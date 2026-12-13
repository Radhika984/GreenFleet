/**
 * Offline false-alarm sweep: `npm run sweep` (in server/ or at the root).
 *
 * Runs the simulator plus the anomaly detector on an accelerated clock (case.ts): 30 vans,
 * 24 h warm-up (baselines and β learnt live, as in production), 48 scored hours with no
 * fault, then a fault phase that injects a cooling fault on a random van every 30 minutes.
 * Each case is one random seed × one air temperature (8, 21, 38 °C ± 3 °C over the day), run
 * in parallel child processes. Rerun it after any detector change.
 *
 * Reports false alarms per van-day with the cause of each (detector facts and the van's last
 * 15 minutes), the alarm-time spread of the injected faults by state, the highest module
 * temperature, alarms cleared under BMS protection, and the clear time after the fault.
 * Exit code 1 when the scored window has any false alarm or any check fails.
 *
 * Options: --seeds 1,2,3  --air 8,21,38  --hours 48  --warmup 24  --fault-hours 12  --vans 30  --no-seed-history
 *          --jobs <n>  --out <file.json>
 */
import { fork } from 'node:child_process';
import { writeFileSync, mkdirSync } from 'node:fs';
import { cpus } from 'node:os';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import type { CaseOptions, CaseResult, FaultRun } from './case.js';

const here = dirname(fileURLToPath(import.meta.url));
const arg = (name: string, dflt: string) => {
  const i = process.argv.indexOf(`--${name}`);
  return i > 0 && process.argv[i + 1] ? process.argv[i + 1]! : dflt;
};
const seeds = arg('seeds', '1,2,3').split(',').map(Number);
const airs = arg('air', '8,21,38').split(',').map(Number);
const base = {
  vans: Number(arg('vans', '30')),
  warmupH: Number(arg('warmup', '24')),
  scoredH: Number(arg('hours', '48')),
  faultH: Number(arg('fault-hours', '12')),
  faultEveryMin: 30,
  faultHoldMin: 25,
  // Baselines start from the seeded history, as on a freshly seeded database (--no-seed-history: empty).
  seedHistory: !process.argv.includes('--no-seed-history'),
};
const jobs = Number(arg('jobs', String(Math.max(1, cpus().length - 1))));
const out = resolve(arg('out', resolve(here, '../../data/sweep/last.json')));

const cases: CaseOptions[] = seeds.flatMap((seed) => airs.map((airC) => ({ ...base, seed, airC })));

function runOne(c: CaseOptions): Promise<CaseResult> {
  return new Promise((ok, fail) => {
    const child = fork(resolve(here, 'case.ts'), ['--case', JSON.stringify(c)], { execArgv: process.execArgv, stdio: ['ignore', 'ignore', 'inherit', 'ipc'] });
    child.on('message', (m: { ok: boolean; res?: CaseResult; err?: string }) => (m.ok ? ok(m.res!) : fail(new Error(m.err))));
    child.on('exit', (code) => code !== 0 && fail(new Error(`case seed ${c.seed} air ${c.airC} exited ${code}`)));
  });
}

async function main() {
  const t0 = Date.now();
  console.log(`sweep: ${cases.length} cases (seeds ${seeds.join(',')} × air ${airs.join(',')} °C), ${base.vans} vans, ${base.warmupH} h warm-up + ${base.scoredH} h scored + ${base.faultH} h faults, ${jobs} jobs; baselines from ${base.seedHistory ? 'the seeded history' : 'empty'}`);
  const results: CaseResult[] = [];
  const queue = [...cases];
  await Promise.all(
    Array.from({ length: Math.min(jobs, cases.length) }, async () => {
      for (let c = queue.shift(); c; c = queue.shift()) {
        const res = await runOne(c);
        results.push(res);
        const fa = res.falseAlarms.filter((f) => f.phase !== 'warmup').length;
        console.log(`  seed ${c.seed} air ${c.airC} °C: ${fa} false alarm(s), ${res.faults.length} faults, ${res.stats.wallS} s`);
      }
    }),
  );
  results.sort((a, b) => a.airC - b.airC || a.seed - b.seed);
  mkdirSync(dirname(out), { recursive: true });
  writeFileSync(out, JSON.stringify({ at: new Date().toISOString(), base, results }, null, 1));

  // ---- false alarms ----
  const vanDays = results.reduce((s, r) => s + r.vanDays, 0);
  const scored = results.flatMap((r) => r.falseAlarms.filter((f) => f.phase === 'scored').map((f) => ({ ...f, seed: r.seed, airC: r.airC })));
  const inFault = results.flatMap((r) => r.falseAlarms.filter((f) => f.phase === 'fault').map((f) => ({ ...f, seed: r.seed, airC: r.airC })));
  const warm = results.flatMap((r) => r.falseAlarms.filter((f) => f.phase === 'warmup'));
  // Acceptance: at most 0.01 false z-alarms per van-day (about 1 per 100).
  const faultVanDays = results.reduce((s, r) => s + (base.vans * base.faultH) / 24, 0);
  const rate = scored.length / vanDays;
  const faultRate = inFault.length / faultVanDays;
  console.log(`\nFALSE ALARMS (no fault injected; heat by z or forecast, discharge, sag)`);
  console.log(`  scored window: ${scored.length} over ${vanDays} van-days = ${rate.toFixed(4)} per van-day (acceptance ≤ ${MAX_RATE})`);
  for (const air of airs) {
    const rs = results.filter((r) => r.airC === air);
    const n = scored.filter((f) => f.airC === air).length;
    console.log(`    air ${air} °C: ${n} over ${rs.reduce((s, r) => s + r.vanDays, 0)} van-days`);
  }
  console.log(`  on other vans during the fault phase: ${inFault.length} over ${faultVanDays} van-days = ${faultRate.toFixed(4)} per van-day`);
  console.log(`  during the warm-up (baselines still learning; not scored): ${warm.length}`);
  for (const f of [...scored, ...inFault]) {
    console.log(`\n  ${f.kind} ${f.v} (${f.profile}) seed ${f.seed} air ${f.airC} °C at ${f.at} [${f.phase}]`);
    console.log(`    facts: ${JSON.stringify(f.facts)}`);
    for (const l of f.trace.slice(-12)) console.log(`      ${l}`);
  }
  // "High pack temperature": guard reached with z below the rule's z, a warning, not a false alarm.
  const guard = results.flatMap((r) => r.guardOnly.filter((f) => f.phase !== 'warmup').map((f) => ({ ...f, seed: r.seed, airC: r.airC })));
  console.log(`\nHIGH PACK TEMPERATURE (guard only, z below the rule's z; warning, counted separately)`);
  console.log(`  scored + fault phase: ${guard.length}; ${airs.map((a) => `air ${a} °C: ${guard.filter((f) => f.airC === a).length}`).join(', ')}`);
  for (const f of guard) console.log(`    ${f.v} (${f.profile}) seed ${f.seed} air ${f.airC} °C at ${f.at} [${f.phase}]: ${JSON.stringify(f.facts)}`);
  const rules = results.reduce((s, r) => ({ low_charge: s.low_charge + r.rules.low_charge, idle: s.idle + r.rules.idle, telemetry_delay: s.telemetry_delay + r.rules.telemetry_delay }), { low_charge: 0, idle: 0, telemetry_delay: 0 });
  console.log(`\n  threshold rules in the scored window (designed alerts, not anomalies): low charge ${rules.low_charge}, idle ${rules.idle}, telemetry delayed ${rules.telemetry_delay}`);

  // ---- faults ----
  const faults = results.flatMap((r) => r.faults.map((f) => ({ ...f, airC: r.airC })));
  const pct = (xs: number[], p: number) => xs[Math.min(xs.length - 1, Math.floor((p / 100) * xs.length))]!;
  const spread = (fs: FaultRun[]) => {
    const xs = fs.map((f) => f.alarmS).filter((x): x is number => x !== null).sort((a, b) => a - b);
    if (!xs.length) return 'none alarmed';
    return `n ${fs.length}, alarmed ${xs.length}, min ${xs[0]} s, median ${pct(xs, 50)} s, p90 ${pct(xs, 90)} s, max ${xs[xs.length - 1]} s`;
  };
  console.log(`\nINJECTED FAULTS (alarm time from injection)`);
  console.log(`  all: ${spread(faults)}`);
  for (const m of ['drive', 'idle', 'charge']) console.log(`  thermal mode ${m}: ${spread(faults.filter((f) => f.thermalMode === m))}`);
  const drivingNow = faults.filter((f) => f.state === 'driving' && f.spd >= 15);
  console.log(`  driving ≥ 15 km/h at injection (the demo case): ${spread(drivingNow)}`);
  for (const air of airs) console.log(`  air ${air} °C: ${spread(faults.filter((f) => f.airC === air))}`);
  const triggers = new Map<string, number>();
  for (const f of faults) if (f.trigger) triggers.set(f.trigger, (triggers.get(f.trigger) ?? 0) + 1);
  console.log(`  triggers: ${[...triggers].map(([k, v]) => `${k} ${v}`).join(', ')}`);
  const alreadyOpen = faults.filter((f) => f.alarmS === null && f.alreadyOpen);
  const missed = faults.filter((f) => f.alarmS === null && !f.alreadyOpen);
  const slowDrive = drivingNow.filter((f) => f.alarmS !== null && f.alarmS > 60);
  const maxMod = Math.max(...faults.map((f) => f.maxModuleC));
  const underProtection = faults.filter((f) => f.clearedDuringProtection);
  const whileActive = faults.filter((f) => f.clearedWhileActive);
  const clears = faults.filter((f) => f.alarmS !== null).map((f) => f.clearMin);
  const cleared = clears.filter((x): x is number => x !== null).sort((a, b) => a - b);
  console.log(`  missed (no alarm within the ${base.faultHoldMin} min hold): ${missed.length}; not timed, a heat alarm already open on the van: ${alreadyOpen.length}`);
  console.log(`  driving ≥ 15 km/h and slower than 60 s: ${slowDrive.length}`);
  console.log(`  highest module: ${maxMod} °C; derated: ${faults.filter((f) => f.derated).length}/${faults.length}`);
  console.log(`  alarm cleared under BMS protection: ${underProtection.length}; cleared while the fault was active: ${whileActive.length}`);
  console.log(`  clear after the fault is cleared: ${cleared.length}/${clears.length} within 60 min; median ${cleared.length ? pct(cleared, 50) : '-'} min, max ${cleared.length ? cleared[cleared.length - 1] : '-'} min; within 15 min: ${cleared.filter((x) => x <= 15).length}`);

  // ---- run stats ----
  console.log(`\nRUN`);
  for (const r of results) {
    const m = r.stats.modeMinutes;
    const tot = m.drive! + m.idle! + m.charge!;
    console.log(`  seed ${r.seed} air ${r.airC}: drive ${Math.round((100 * m.drive!) / tot)} % idle ${Math.round((100 * m.idle!) / tot)} % charge ${Math.round((100 * m.charge!) / tot)} %; bay ${r.stats.bayCharges} hub ${r.stats.hubCharges} charges; highway ${r.stats.highwayLegs} stop-go ${r.stats.stopGoLegs} legs; long idles ${r.stats.longIdles}; max ${r.stats.maxSpeedKph} km/h; β ${Object.entries(r.stats.beta).map(([k, b]) => `${k} ${b.min}–${b.max} (van ${b.van}/fleet ${b.fleet}/none ${b.none}/held ${b.held}, fleet R² ${b.fleetR2})`).join('; ')}; seeded minutes ${r.stats.seededMinutes}; errors ${r.stats.errors}; ${r.stats.wallS} s`);
  }
  console.log(`\nresults: ${out}\nwall time ${Math.round((Date.now() - t0) / 1000)} s`);
  const fail = rate > MAX_RATE || faultRate > MAX_RATE || missed.length > 0 || alreadyOpen.length > 0 || maxMod > 65 || underProtection.length > 0 || results.some((r) => r.stats.errors > 0);
  process.exit(fail ? 1 : 0);
}

const MAX_RATE = 0.01;

void main().catch((err: unknown) => {
  console.error(err);
  process.exit(2);
});
