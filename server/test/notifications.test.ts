import { Types } from 'mongoose';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { fixedClock } from '../src/core/clock.js';
import { createMemoryLogger } from '../src/core/log.js';
import { syncAllIndexes } from '../src/db/mongo.js';
import { Notification } from '../src/modules/notifications/model.js';
import { NotificationService, type NotifyInput } from '../src/modules/notifications/service.js';
import { clearDb, startTestDb } from './mongo.js';

/**
 * Module ⑩: the Alert rules' "Who hears about it" (EXT-SET-04, Q4). "Driver and on-duty
 * dispatcher" sends the bell row to the dispatchers signed in with the app open; when none is,
 * to every dispatcher. "Driver, dispatcher and fleet manager" sends it to every dispatcher.
 */

const clock = fixedClock(new Date('2030-03-13T12:00:00+05:30'));
const orgId = new Types.ObjectId();
const [asha, ravi, meera] = [new Types.ObjectId().toString(), new Types.ObjectId().toString(), new Types.ObjectId().toString()];
let onDuty: string[] = [];
const emitted: { room: string; event: string }[] = [];
const svc = new NotificationService({
  orgId, clock, log: createMemoryLogger(),
  emit: (room, event) => void emitted.push({ room, event }),
  onDuty: async () => onDuty,
});
const n = (audience?: NotifyInput['audience']): NotifyInput => ({
  kind: 'incident_opened', refType: 'incident', refId: 'INC-2410', title: 'Battery overheating · EV-07', sub: 'INC-2410', tone: 'critical', href: '/incidents/INC-2410',
  ...(audience ? { audience } : {}),
});

let db: Awaited<ReturnType<typeof startTestDb>>;
beforeAll(async () => {
  db = await startTestDb();
  await syncAllIndexes(createMemoryLogger());
}, 120_000);
afterAll(async () => {
  await db?.stop();
});
beforeEach(async () => {
  await clearDb();
  emitted.length = 0;
});

describe('notification audience (EXT-SET-04, Q4)', () => {
  it('"on-duty dispatcher": only the dispatchers with the app open see it, live and in the bell', async () => {
    onDuty = [asha, asha];
    await svc.notify(n('dispatcher'));
    expect(emitted).toEqual([{ room: `user:${asha}`, event: 'notification:new' }]);
    expect((await svc.list(asha)).items).toHaveLength(1);
    expect((await svc.list(asha)).unread).toBe(1);
    expect((await svc.list(ravi)).items).toHaveLength(0);
    expect((await svc.list(ravi)).unread).toBe(0);
    // "Mark all read" for Ravi touches nothing he cannot see.
    await svc.markRead(ravi, 'all');
    expect((await Notification.findOne().lean())!.readBy).toEqual([]);
  });

  it('"on-duty dispatcher" with nobody on duty goes to every dispatcher, so nothing is lost', async () => {
    onDuty = [];
    await svc.notify(n('dispatcher'));
    expect(emitted).toEqual([{ room: 'org', event: 'notification:new' }]);
    for (const u of [asha, ravi, meera]) expect((await svc.list(u)).unread).toBe(1);
  });

  it('"fleet manager" (all dispatchers) and events without a rule go to every dispatcher', async () => {
    onDuty = [asha];
    await svc.notify(n('all_dispatchers'));
    await svc.notify(n());
    expect(emitted.map((e) => e.room)).toEqual(['org', 'org']);
    for (const u of [asha, ravi]) expect((await svc.list(u)).items).toHaveLength(2);
    // Stored as "everyone" (to: null), like the rows written before module ⑩.
    expect((await Notification.find().lean()).map((d) => d.to)).toEqual([null, null]);
  });

  it('rows written before module ⑩ (no `to`) stay visible to every dispatcher', async () => {
    await Notification.collection.insertOne({ orgId, kind: 'work_order', refType: 'work_order', refId: 'WO-0193', title: 'Work order', sub: 'x', tone: 'accent', href: '/fleet', at: clock.now(), readBy: [] });
    expect((await svc.list(meera)).unread).toBe(1);
  });
});
