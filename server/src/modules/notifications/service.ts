import { Types } from 'mongoose';
import type { Clock } from '../../core/clock.js';
import type { Logger } from '../../core/log.js';
import { Notification } from './model.js';

/**
 * The bell (EXT-CMD-06, design-lock §5.2): the latest 8 events as Incident list-item rows,
 * an unread count per dispatcher, "Mark all read". New rows go to the `org` room live.
 */

export interface NotifyInput {
  kind: 'incident_opened' | 'incident_resolved' | 'work_order' | 'van_added';
  refType: 'incident' | 'van' | 'work_order';
  refId: string;
  title: string;
  sub: string;
  tone: 'critical' | 'watch' | 'ok' | 'charging' | 'accent';
  href: string;
  at?: Date;
}

export interface NotificationRow {
  id: string;
  kind: NotifyInput['kind'];
  title: string;
  sub: string;
  tone: NotifyInput['tone'];
  href: string;
  at: string;
  read: boolean;
}

interface Doc {
  _id: Types.ObjectId;
  kind: string;
  title: string;
  sub: string;
  tone: string;
  href: string;
  at: Date;
  readBy?: Types.ObjectId[];
}

const row = (d: Doc, userId: string | null): NotificationRow => ({
  id: d._id.toString(),
  kind: d.kind as NotifyInput['kind'],
  title: d.title,
  sub: d.sub,
  tone: d.tone as NotifyInput['tone'],
  href: d.href,
  at: d.at.toISOString(),
  read: !!userId && (d.readBy ?? []).some((r) => r.toString() === userId),
});

export class NotificationService {
  constructor(
    private readonly d: {
      orgId: Types.ObjectId;
      clock: Clock;
      log: Logger;
      emit: (room: string, event: string, payload: unknown) => void;
    },
  ) {}

  async notify(n: NotifyInput): Promise<NotificationRow> {
    const doc = await Notification.create({ orgId: this.d.orgId, ...n, at: n.at ?? this.d.clock.now(), readBy: [] });
    const out = row(doc.toObject() as Doc, null);
    this.d.emit('org', 'notification:new', out);
    return out;
  }

  /** Never throws: a failed notification must not break the action that caused it. */
  async safeNotify(n: NotifyInput): Promise<void> {
    try {
      await this.notify(n);
    } catch (err) {
      this.d.log.error('notification failed', { kind: n.kind, ref: n.refId, err });
    }
  }

  private unreadFilter(userId: string) {
    return { orgId: this.d.orgId, readBy: { $ne: new Types.ObjectId(userId) } };
  }

  async list(userId: string, limit = 8): Promise<{ unread: number; items: NotificationRow[] }> {
    const [unread, docs] = await Promise.all([
      Notification.countDocuments(this.unreadFilter(userId)),
      Notification.find({ orgId: this.d.orgId }).sort({ at: -1, _id: -1 }).limit(limit).lean(),
    ]);
    return { unread, items: (docs as Doc[]).map((d) => row(d, userId)) };
  }

  async markRead(userId: string, ids: string[] | 'all'): Promise<{ unread: number }> {
    const uid = new Types.ObjectId(userId);
    const filter =
      ids === 'all'
        ? this.unreadFilter(userId)
        : { orgId: this.d.orgId, _id: { $in: ids.filter((i) => Types.ObjectId.isValid(i)).map((i) => new Types.ObjectId(i)) } };
    await Notification.updateMany(filter, { $addToSet: { readBy: uid } });
    return { unread: await Notification.countDocuments(this.unreadFilter(userId)) };
  }
}
