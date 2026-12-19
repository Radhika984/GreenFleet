import { Types } from 'mongoose';
import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest';
import type { Cmd } from '@greenfleet/shared';
import { Bus } from '../src/core/bus.js';
import { fixedClock } from '../src/core/clock.js';
import { createMemoryLogger } from '../src/core/log.js';
import { syncAllIndexes } from '../src/db/mongo.js';
import { Audit } from '../src/models/audit.js';
import { Login } from '../src/modules/auth/model.js';
import { DemoFaults } from '../src/modules/demo/faults.js';
import { DEMO_STATE_ID, DemoState, DemoVan } from '../src/modules/demo/model.js';
import {
  AUTO_COOLDOWN_MS, AUTO_DELAY_MS, DEMO_MODULE, DEMO_TARGET, DemoService, KEY_COOLDOWN_MS, RESET_REASON, STALE_CLAIM_MS, WAIT_DRIVING_MS, REDISPATCH_MS,
} from '../src/modules/demo/service.js';
import { startTestDb } from './mongo.js';

/**
 * Module ⑪ rules for the hosted demo, on a real MongoDB with a fixed clock:
 * the global cooldowns (10 min auto, 2 min Shift + O), no injection while an overheating incident
 * is open, the 2-minute wait for the van to drive, one injection for simultaneous requests, the
 * daily 03:00 reset, and demo faults surviving a restart and a simulator reconnect.
 */

let db: Awaited<ReturnType<typeof startTestDb>>;
const orgId = new Types.ObjectId();
const T0 = new Date('2030-03-13T10:00:00+05:30');
const wait = (ms: number) => new Promise((r) => setTimeout(r, ms));
async function until(fn: () => boolean | Promise<boolean>, ms = 3_000): Promise<boolean> {
  const end = Date.now() + ms;
  while (Date.now() < end) {
    if (await fn()) return true;
    await wait(10);
  }
  return false;
}

beforeAll(async () => {
  db = await startTestDb();
  await syncAllIndexes(createMemoryLogger());
}, 120_000);
afterAll(async () => {
  await db?.stop();
});

/** A stand-in for DemoFaults: records injections; a fault stays until `cool()` (the incident is over). */
function fakeFaults() {
  const injected: { code: string; module: number }[] = [];
  const active = new Set<string>();
  let resets = 0;
  return {
    injected,
    active,
    resets: () => resets,
    cool: () => active.clear(),
    isInjected: (c: string) => active.has(c),
    inject: async (code: string, module: number) => {
      injected.push({ code, module });
      active.add(code);
    },
    resetAll: async () => {
      resets++;
      const faults = [...active];
      active.clear();
      return { faults, paced: [] as string[] };
    },
  };
}

let svc: DemoService | null = null;
afterEach(async () => {
  svc?.stop();
  svc = null;
  await Promise.all([DemoState.deleteMany({}), Audit.collection.deleteMany({}), Login.deleteMany({}), DemoVan.deleteMany({})]);
});

/** A service on a fixed clock; the day's reset already ran unless `lastResetDay` says otherwise. */
async function make(o: { at?: Date; driving?: () => boolean; dispatch?: (code: string) => Promise<unknown>; newEpisode?: (code: string) => void; gate?: { open: boolean }; heat?: () => boolean; lastResetDay?: string | null; closeInjected?: (r: string) => Promise<string[]>; autoDelayMs?: number; resetCheckMs?: number; resetRetryMs?: number[] } = {}) {
  const clock = fixedClock(o.at ?? T0);
  const faults = fakeFaults();
  const log = createMemoryLogger();
  const closed: string[] = [];
  await DemoState.updateOne({ _id: DEMO_STATE_ID }, { $set: { lastResetDay: o.lastResetDay === undefined ? '2030-03-13' : o.lastResetDay } }, { upsert: true });
  // Each poll of the 2-minute wait moves the fake clock by a second.
  // A closed `gate` holds the clock (the test is still asserting on the wait), so a slow database
  // round trip can never let the 2-minute wait run out underneath it.
  const sleep = async () => {
    if (o.gate && !o.gate.open) {
      await wait(5);
      return;
    }
    clock.set(new Date(clock.now().getTime() + 1000));
    await new Promise((r) => setImmediate(r));
  };
  svc = new DemoService({
    orgId, clock, log, faults: faults as never,
    heatIncidentOpen: o.heat ?? (() => false),
    closeInjected: o.closeInjected ?? (async (reason) => {
      closed.push(reason);
      return [];
    }),
    knownVan: (c) => /^EV-\d{2}$/.test(c),
    isDriving: o.driving ?? (() => true),
    ...(o.dispatch ? { dispatch: o.dispatch } : {}),
    ...(o.newEpisode ? { newEpisode: o.newEpisode } : {}),
    timing: { autoDelayMs: o.autoDelayMs ?? 20, resetCheckMs: o.resetCheckMs ?? 60_000, ...(o.resetRetryMs ? { resetRetryMs: o.resetRetryMs } : {}) },
    sleep,
  });
  await svc.start();
  return { svc, clock, faults, log, closed, at: (ms: number) => clock.set(new Date(T0.getTime() + ms)) };
}

const login = (jti: string) =>
  Login.create({ jti, userId: new Types.ObjectId(), method: 'demo', remember: false, createdAt: T0, expiresAt: new Date(T0.getTime() + 3_600_000) });

describe('auto-inject on sign-in (EXT-DEMO-01)', () => {
  it('the defaults are the agreed ones', () => {
    expect([AUTO_DELAY_MS, AUTO_COOLDOWN_MS, KEY_COOLDOWN_MS, WAIT_DRIVING_MS]).toEqual([6_000, 600_000, 120_000, 120_000]);
    expect(DEMO_TARGET).toBe('EV-07');
    expect(DEMO_MODULE + 1).toBe(4); // the design's "module 4"
  });

  it('fires once per sign-in, a few seconds after Command loads, on EV-07, audited', async () => {
    const t = await make();
    await login('jti-a');
    const userId = String((await Login.findOne({ jti: 'jti-a' }).lean())!.userId);
    expect(await t.svc.onCommandOpened({ userId, jti: 'jti-a' })).toBe(true);
    // Command opened again in the same session (a reload): not a second time.
    expect(await t.svc.onCommandOpened({ userId, jti: 'jti-a' })).toBe(false);
    expect(t.faults.injected).toEqual([]); // not before the delay
    expect(await until(() => t.faults.injected.length === 1)).toBe(true);
    expect(t.faults.injected[0]).toEqual({ code: 'EV-07', module: DEMO_MODULE });
    // The audit and the cooldown are written just after the fault is sent.
    expect(await until(async () => (await Audit.countDocuments({ action: 'demo.inject' })) === 1)).toBe(true);
    expect((await Login.findOne({ jti: 'jti-a' }).lean())!.autoInjectDone).toBe(true);
    const a = (await Audit.findOne({ action: 'demo.inject' }).lean())!;
    expect(a).toMatchObject({ actor: { type: 'system', id: null }, target: { type: 'van', id: 'EV-07' }, after: { source: 'auto', module: 4, signedInUser: userId } });
    expect((await DemoState.findById(DEMO_STATE_ID).lean())!).toMatchObject({ lastInjectAt: T0, lastInjectSource: 'auto', pending: null });
    await wait(60);
    expect(t.faults.injected).toHaveLength(1);
  });

  it('a session without a jti, or one already used, never injects', async () => {
    const t = await make();
    expect(await t.svc.onCommandOpened({ userId: 'u', jti: null })).toBe(false);
    expect(await t.svc.onCommandOpened({ userId: 'u', jti: 'no-such-session' })).toBe(false);
    await wait(60);
    expect(t.faults.injected).toEqual([]);
  });
});

describe('one global cooldown', () => {
  it('auto: not within 10 minutes of the last injection, whoever signed in', async () => {
    const t = await make();
    expect((await t.svc.request('EV-07', 'auto', 'user-1')).status).toBe('injected');
    t.faults.cool(); // that incident is over
    t.at(AUTO_COOLDOWN_MS - 1000);
    expect(await t.svc.request('EV-07', 'auto', 'user-2')).toEqual({ status: 'refused', code: 'DEMO_COOLDOWN', retryAfterS: 1 });
    t.at(AUTO_COOLDOWN_MS);
    expect((await t.svc.request('EV-07', 'auto', 'user-2')).status).toBe('injected');
    expect(t.faults.injected).toHaveLength(2);
    expect(await Audit.countDocuments({ action: 'demo.inject' })).toBe(2);
  });

  it('Shift + O: the same rules with a 2-minute cooldown, shared with the auto-inject', async () => {
    const t = await make();
    expect((await t.svc.request('EV-07', 'auto', 'u1')).status).toBe('injected');
    t.faults.cool();
    t.at(KEY_COOLDOWN_MS - 1000);
    expect(await t.svc.request('EV-03', 'key', 'u2')).toEqual({ status: 'refused', code: 'DEMO_COOLDOWN', retryAfterS: 1 });
    t.at(KEY_COOLDOWN_MS);
    expect(await t.svc.request('EV-03', 'key', 'u2')).toEqual({ status: 'injected', vanId: 'EV-03' });
    expect(t.faults.injected.at(-1)).toEqual({ code: 'EV-03', module: DEMO_MODULE });
    const a = (await Audit.findOne({ action: 'demo.inject', 'target.id': 'EV-03' }).lean())!;
    expect(a.actor).toEqual({ type: 'user', id: 'u2' });
    t.faults.cool();
    // A sign-in 5 minutes later: the last injection (the key, at +2 min) is 3 minutes old.
    t.at(5 * 60_000);
    expect(await t.svc.request('EV-07', 'auto', 'u3')).toEqual({ status: 'refused', code: 'DEMO_COOLDOWN', retryAfterS: 420 });
  });

  it('nothing while an overheating incident is open anywhere, or the van already has a demo fault; nothing is claimed', async () => {
    let heat = true;
    const t = await make({ heat: () => heat });
    expect(await t.svc.request('EV-07', 'auto', 'u')).toEqual({ status: 'refused', code: 'INCIDENT_OPEN' });
    expect(await t.svc.request('EV-11', 'key', 'u')).toEqual({ status: 'refused', code: 'INCIDENT_OPEN' });
    expect((await DemoState.findById(DEMO_STATE_ID).lean())!).toMatchObject({ pending: null, lastInjectAt: null });
    heat = false;
    t.faults.active.add('EV-07'); // injected, not yet detected
    expect(await t.svc.request('EV-07', 'key', 'u')).toEqual({ status: 'refused', code: 'INCIDENT_OPEN' });
    expect(t.faults.injected).toEqual([]);
    expect(await t.svc.request('EV-99X', 'key', 'u')).toEqual({ status: 'refused', code: 'UNKNOWN_VAN' });
  });
});

describe('only while the van is driving (EXT-DEMO-05)', () => {
  it('an idle van is waited for; it is injected as soon as it drives; a second request meanwhile is refused', async () => {
    const gate = { open: false };
    let polls = 0;
    // Drives from the 30th check after the second request below has been answered (about 30 s).
    const t = await make({ gate, driving: () => gate.open && ++polls >= 30 });
    const r = await t.svc.request('EV-07', 'auto', 'u');
    expect(r).toMatchObject({ status: 'waiting', vanId: 'EV-07', maxWaitS: 120 });
    expect(await t.svc.request('EV-07', 'key', 'u2')).toEqual({ status: 'refused', code: 'INJECT_PENDING' });
    gate.open = true;
    expect(await (r as Extract<typeof r, { status: 'waiting' }>).done).toBe('injected');
    expect(t.faults.injected).toEqual([{ code: 'EV-07', module: DEMO_MODULE }]);
    const st = (await DemoState.findById(DEMO_STATE_ID).lean())!;
    expect(st.pending).toBe(null);
    // The cooldown counts from the injection itself, not from the request.
    expect(st.lastInjectAt!.getTime() - T0.getTime()).toBeGreaterThanOrEqual(29_000);
    expect(st.lastInjectAt!.getTime() - T0.getTime()).toBeLessThan(WAIT_DRIVING_MS);
  });

  it('still idle after 2 minutes: given up quietly and logged; the claim is released and no cooldown starts', async () => {
    const t = await make({ driving: () => false });
    const r = await t.svc.request('EV-07', 'auto', 'u');
    expect(await (r as Extract<typeof r, { status: 'waiting' }>).done).toBe('skipped');
    expect(t.clock.now().getTime() - T0.getTime()).toBe(WAIT_DRIVING_MS);
    expect(t.faults.injected).toEqual([]);
    expect(t.log.lines.find((l) => l.msg === 'demo inject skipped')).toMatchObject({ level: 'info', van: 'EV-07', source: 'auto' });
    expect(t.log.lines.some((l) => l.level === 'error')).toBe(false);
    expect((await DemoState.findById(DEMO_STATE_ID).lean())!).toMatchObject({ pending: null, lastInjectAt: null });
    expect(await Audit.countDocuments({ action: 'demo.inject' })).toBe(0);
    expect((await t.svc.request('EV-07', 'key', 'u')).status).toBe('waiting'); // free to try again
  });

  it('an overheating incident that opens during the wait wins: nothing is injected', async () => {
    let polls = 0;
    let heat = false;
    const t = await make({
      heat: () => heat,
      driving: () => {
        if (++polls === 5) heat = true;
        return polls >= 6;
      },
    });
    const r = await t.svc.request('EV-07', 'auto', 'u');
    expect(await (r as Extract<typeof r, { status: 'waiting' }>).done).toBe('skipped');
    expect(t.faults.injected).toEqual([]);
    expect((await DemoState.findById(DEMO_STATE_ID).lean())!.pending).toBe(null);
  });
});

describe('EV-07 kept on delivery trips', () => {
  it('a dispatcher opening Command sends a stopped EV-07 on its trip at once, before the injection request', async () => {
    const calls: string[] = [];
    let driving = false;
    const t = await make({ driving: () => driving, dispatch: async (c) => { calls.push(c); driving = true; return 'sent'; }, autoDelayMs: 50 });
    await login('j-dispatch');
    expect(await t.svc.onCommandOpened({ userId: 'u', jti: 'j-dispatch' })).toBe(true);
    expect(await until(() => calls.length === 1, 1_000)).toBe(true);
    expect(calls).toEqual(['EV-07']);
    expect(t.faults.injected).toHaveLength(0); // the injection itself still waits the 6 s (here 50 ms)
    expect(await until(() => t.faults.injected.length === 1)).toBe(true);
    expect(t.faults.injected[0]!.code).toBe('EV-07');
    expect(calls).toHaveLength(1); // driving by then: no second dispatch
  });

  it('a request that finds EV-07 stopped dispatches it and injects once it drives; other vans are never dispatched', async () => {
    const calls: string[] = [];
    let polls = 0;
    const t = await make({ driving: () => calls.length > 0 && ++polls >= 3, dispatch: async (c) => { calls.push(c); return 'sent'; } });
    const r = await t.svc.request('EV-07', 'key', 'u');
    expect(r.status).toBe('waiting');
    expect(await (r as Extract<typeof r, { status: 'waiting' }>).done).toBe('injected');
    expect(calls).toEqual(['EV-07']);
    await DemoState.updateOne({ _id: DEMO_STATE_ID }, { $set: { lastInjectAt: null } });
    t.faults.cool();
    const r2 = await t.svc.request('EV-03', 'key', 'u');
    expect(r2.status).toBe('injected');
    expect(calls).toEqual(['EV-07']);
  });

  it('while waiting, EV-07 is asked again every 10 s (it may have just reached the depot when first asked)', async () => {
    const calls: number[] = [];
    // Each poll moves the fake clock 1 s; it drives from 35 s.
    const t = await make({ driving: () => t.clock.now().getTime() - T0.getTime() >= 35_000, dispatch: async () => { calls.push(t.clock.now().getTime() - T0.getTime()); return 'driving'; } });
    const r = await t.svc.request('EV-07', 'auto', 'u');
    expect(await (r as Extract<typeof r, { status: 'waiting' }>).done).toBe('injected');
    expect(calls.length).toBeGreaterThanOrEqual(4); // at the request, then about every 10 s
    for (let i = 1; i < calls.length; i++) expect(calls[i]! - calls[i - 1]!).toBeGreaterThanOrEqual(REDISPATCH_MS);
  });

  it('no dispatch while an overheating incident is open; a failing dispatch is logged and never breaks the request', async () => {
    const calls: string[] = [];
    const heat = await make({ heat: () => true, driving: () => false, dispatch: async (c) => { calls.push(c); return 'sent'; }, autoDelayMs: 10 });
    await login('j-heat');
    await heat.svc.onCommandOpened({ userId: 'u', jti: 'j-heat' });
    await wait(60);
    expect(calls).toHaveLength(0);
    heat.svc.stop();
    let polls = 0;
    const t = await make({ driving: () => ++polls >= 3, dispatch: async () => { throw new Error('boom'); } });
    const r = await t.svc.request('EV-07', 'key', 'u');
    expect(await (r as Extract<typeof r, { status: 'waiting' }>).done).toBe('injected');
    expect(t.log.lines.some((l) => l.msg === 'demo van dispatch failed')).toBe(true);
  });
});

describe('an injection is a new episode (decisions D-002)', () => {
  it('after the fault is in, the van\'s old heat alarm is released; a refused request releases nothing', async () => {
    const order: string[] = [];
    let heat = false;
    const t = await make({ heat: () => heat, newEpisode: (c) => void order.push(`release ${c} (fault in: ${t.faults.isInjected(c)})`) });
    expect((await t.svc.request('EV-07', 'key', 'u')).status).toBe('injected');
    expect(order).toEqual(['release EV-07 (fault in: true)']);
    t.faults.cool();
    await DemoState.updateOne({ _id: DEMO_STATE_ID }, { $set: { lastInjectAt: null } });
    heat = true;
    expect(await t.svc.request('EV-07', 'key', 'u')).toEqual({ status: 'refused', code: 'INCIDENT_OPEN' });
    expect(order).toHaveLength(1);
  });
});

describe('two dispatchers at the same moment: one injection', () => {
  it('two sign-ins open Command at once', async () => {
    const t = await make({ autoDelayMs: 0 });
    await Promise.all([login('jti-1'), login('jti-2')]);
    const [a, b] = await Promise.all([
      t.svc.onCommandOpened({ userId: 'd1', jti: 'jti-1' }),
      t.svc.onCommandOpened({ userId: 'd2', jti: 'jti-2' }),
    ]);
    expect([a, b]).toEqual([true, true]); // each sign-in gets its check
    expect(await until(async () => (await Audit.countDocuments({ action: 'demo.inject' })) === 1)).toBe(true);
    await wait(100);
    expect(t.faults.injected).toHaveLength(1);
    expect(await Audit.countDocuments({ action: 'demo.inject' })).toBe(1);
    expect(t.log.lines.some((l) => l.msg === 'demo auto-inject not needed')).toBe(true);
  });

  it('twenty simultaneous requests (two services, as after a restart overlap): exactly one injects', async () => {
    const t = await make();
    const other = new DemoService({
      orgId, clock: t.clock, log: t.log, faults: t.faults as never, heatIncidentOpen: () => false, closeInjected: async () => [],
      knownVan: () => true, isDriving: () => true, timing: { resetCheckMs: 60_000 },
    });
    await other.start();
    try {
      const out = await Promise.all(Array.from({ length: 20 }, (_, i) => (i % 2 ? other : t.svc).request('EV-07', i % 3 ? 'auto' : 'key', `u${i}`)));
      expect(out.filter((o) => o.status === 'injected')).toHaveLength(1);
      for (const o of out.filter((x) => x.status !== 'injected')) expect(['INJECT_PENDING', 'DEMO_COOLDOWN', 'INCIDENT_OPEN']).toContain((o as { code: string }).code);
      expect(t.faults.injected).toHaveLength(1);
      expect(await Audit.countDocuments({ action: 'demo.inject' })).toBe(1);
    } finally {
      other.stop();
    }
  });

  it('a claim left by a stopped process is released at start, and a stale one can be taken over', async () => {
    await DemoState.updateOne({ _id: DEMO_STATE_ID }, { $set: { pending: { since: T0, source: 'auto', van: 'EV-07' } } }, { upsert: true });
    const t = await make();
    expect((await DemoState.findById(DEMO_STATE_ID).lean())!.pending).toBe(null);
    t.svc.stop();
    await DemoState.updateOne({ _id: DEMO_STATE_ID }, { $set: { pending: { since: T0, source: 'auto', van: 'EV-07' } } });
    t.at(STALE_CLAIM_MS - 1000);
    expect(await t.svc.request('EV-07', 'key', 'u')).toEqual({ status: 'refused', code: 'INJECT_PENDING' });
    t.at(STALE_CLAIM_MS);
    expect((await t.svc.request('EV-07', 'key', 'u')).status).toBe('injected');
  });
});

describe('daily demo reset at 03:00 IST', () => {
  it('is due from 03:00 local, once per local day', async () => {
    const t = await make({ at: new Date('2030-03-14T02:59:00+05:30'), lastResetDay: '2030-03-13' });
    expect(await t.svc.resetDue()).toBe(false);
    t.clock.set('2030-03-14T03:00:00+05:30');
    expect(await t.svc.resetDue()).toBe(true);
    await t.svc.reset();
    t.clock.set('2030-03-14T23:59:00+05:30');
    expect(await t.svc.resetDue()).toBe(false);
    t.clock.set('2030-03-15T03:00:00+05:30');
    expect(await t.svc.resetDue()).toBe(true);
  });

  it('closes injected incidents ("Demo reset"), clears demo faults, drops a waiting request, audited', async () => {
    const t = await make({
      at: new Date('2030-03-14T03:00:00+05:30'),
      lastResetDay: '2030-03-14', // run by hand below, not by the schedule
      driving: () => false,
      closeInjected: async (reason) => {
        expect(reason).toBe(RESET_REASON);
        return ['INC-2410'];
      },
    });
    t.faults.active.add('EV-07');
    // A request waiting for EV-11 to drive when the reset runs.
    const r = await t.svc.request('EV-11', 'key', 'u');
    expect(r.status).toBe('waiting');
    const out = await t.svc.reset();
    expect(out).toEqual({ incidents: ['INC-2410'], faults: ['EV-07'], paced: [], restored: [], vansRemoved: [] }); // no restore hook in this unit test (runtime wires it; demo-e2e)
    expect(await (r as Extract<typeof r, { status: 'waiting' }>).done).toBe('skipped');
    expect(t.faults.injected).toEqual([]);
    const a = (await Audit.findOne({ action: 'demo.reset' }).lean())!;
    expect(a).toMatchObject({ actor: { type: 'system' }, target: { type: 'demo' }, after: { day: '2030-03-14', incidents: ['INC-2410'], faults: ['EV-07'], paced: [] } });
    expect((await DemoState.findById(DEMO_STATE_ID).lean())!).toMatchObject({ lastResetDay: '2030-03-14', pending: null });
  });

  it('the schedule runs it by itself (also on a start after 03:00), once; a failed run is logged and retried', async () => {
    let attempts = 0;
    const t = await make({
      at: new Date('2030-03-14T03:05:00+05:30'), lastResetDay: '2030-03-13', resetCheckMs: 5, resetRetryMs: [150],
      closeInjected: async () => {
        if (++attempts === 1) throw new Error('database dropped');
        return [];
      },
    });
    // The first attempt fails; checks every 5 ms leave it to the retry (150 ms here, 1 minute in production).
    expect(await until(() => t.log.lines.some((l) => l.msg === 'demo reset failed'))).toBe(true);
    expect((await DemoState.findById(DEMO_STATE_ID).lean())!.lastResetDay).toBe('2030-03-13');
    expect(await until(() => t.log.lines.some((l) => l.msg === 'demo reset recovered'))).toBe(true);
    expect(await Audit.countDocuments({ action: 'demo.reset' })).toBe(1);
    expect((await DemoState.findById(DEMO_STATE_ID).lean())!.lastResetDay).toBe('2030-03-14');
    // Many more checks that day: no second reset.
    await wait(300);
    expect(await Audit.countDocuments({ action: 'demo.reset' })).toBe(1);
    expect(t.faults.resets()).toBe(1);
    expect(attempts).toBe(2);
  });

  it('a start after 03:00 with nothing to reset still runs and audits the day', async () => {
    const t = await make({ at: new Date('2030-03-14T09:00:00+05:30'), lastResetDay: null, resetCheckMs: 20 });
    expect(await until(async () => (await Audit.countDocuments({ action: 'demo.reset' })) === 1)).toBe(true);
    expect(t.closed).toEqual([RESET_REASON]);
    await wait(100);
    expect(await Audit.countDocuments({ action: 'demo.reset' })).toBe(1);
  });
});

describe('demo faults survive a server restart and a simulator reconnect (EXT-DEMO-06)', () => {
  function rig() {
    const bus = new Bus();
    const sent: { van: string; cmd: Cmd }[] = [];
    const emitted: { room: string; event: string; payload: unknown }[] = [];
    let now = T0.getTime();
    const f = new DemoFaults({
      bus, log: createMemoryLogger(), initialised: async () => undefined, now: () => now,
      sink: { publishCmd: async (van, cmd) => void sent.push({ van, cmd }) },
      emit: (room, event, payload) => void emitted.push({ room, event, payload }),
    });
    return { bus, f, sent, emitted, tick: (ms: number) => (now += ms) };
  }
  const online = (bus: Bus, state: 'online' | 'offline') => bus.emit('simStatus', { v: 1, t: Date.now(), state, vans: 30, version: 't' });

  it('a restarted server loads the fault and the pacing, and re-applies both when the simulator comes online', async () => {
    const a = rig();
    await a.f.start();
    await a.f.inject('EV-07', DEMO_MODULE);
    await a.f.setPace('EV-07', 30);
    expect(a.emitted).toContainEqual({ room: 'org', event: 'demo:pace', payload: { vanId: 'EV-07', scale: 30 } });
    expect(await DemoVan.findOne({ v: 'EV-07' }).lean()).toMatchObject({ fault: { module: DEMO_MODULE, clearing: false }, pace: 30 });
    a.f.stop();

    // The "new process": nothing in memory, only the database.
    const b = rig();
    await b.f.start();
    expect(b.f.isInjected('EV-07')).toBe(true);
    expect(b.f.pace('EV-07')).toBe(30);
    expect(b.f.pace('EV-03')).toBe(1);
    online(b.bus, 'online');
    await until(() => b.sent.length >= 2);
    expect(b.sent.map((s) => [s.van, s.cmd.type, s.cmd.data])).toEqual([
      ['EV-07', 'inject_fault', { kind: 'heat', module: DEMO_MODULE }],
      ['EV-07', 'time_scale', { scale: 30 }],
    ]);
    // A simulator reconnect (offline → online) re-applies them again; only the demo van is touched.
    online(b.bus, 'offline');
    online(b.bus, 'online');
    await until(() => b.sent.length >= 4);
    expect(b.sent.every((s) => s.van === 'EV-07')).toBe(true);
    expect(b.sent).toHaveLength(4);
    b.f.stop();
  });

  it('the fault ends when the simulator reports it cleared; the reset clears faults and pacing at once', async () => {
    const r = rig();
    await r.f.start();
    await r.f.inject('EV-07', DEMO_MODULE);
    await r.f.clear('EV-07');
    expect(await DemoVan.findOne({ v: 'EV-07' }).lean()).toMatchObject({ fault: { clearing: true } });
    r.bus.emit('vanEvent', { v: 1, id: 'EV-07', t: T0.getTime(), type: 'fault_cleared', data: {} } as never);
    expect(await until(async () => (await DemoVan.countDocuments()) === 0)).toBe(true);
    expect(r.f.isInjected('EV-07')).toBe(false);

    await r.f.inject('EV-11', DEMO_MODULE);
    await r.f.setPace('EV-11', 30);
    r.sent.length = 0;
    expect(await r.f.resetAll()).toEqual({ faults: ['EV-11'], paced: ['EV-11'] });
    expect(r.sent.map((s) => [s.van, s.cmd.type, s.cmd.data])).toEqual([
      ['EV-11', 'clear_fault', {}],
      ['EV-11', 'time_scale', { scale: 1 }],
    ]);
    expect(r.emitted.at(-1)).toEqual({ room: 'van:EV-11', event: 'demo:pace', payload: { vanId: 'EV-11', scale: 1 } });
    expect(await DemoVan.countDocuments()).toBe(0);
    expect(r.f.vans()).toEqual([]);
    r.f.stop();
  });
});
