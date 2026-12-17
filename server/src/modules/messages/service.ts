import { randomUUID } from 'node:crypto';
import { Types } from 'mongoose';
import { recordAudit } from '../../core/audit.js';
import type { Clock } from '../../core/clock.js';
import { AppError } from '../../core/errors.js';
import type { Logger } from '../../core/log.js';
import { User } from '../../models/user.js';
import { Push } from '../incidents/model.js';
import { Van } from '../vans/model.js';
import { Message } from './model.js';

/**
 * Message driver (EXT-CMD-12, design-lock §5.4, §5.5). The message is stored, then pushed to
 * the van's room as `driver:push` kind `message` (the Driver app and the simulated phone,
 * which confirms it like any push). `delivered` = the driver's app or phone was connected
 * when it was sent. Messaging a driver acknowledges their open reports.
 */

export interface MessageActor {
  id: string;
  name: string;
  requestId: string | null;
}

export class MessageService {
  constructor(
    private readonly d: {
      orgId: Types.ObjectId;
      clock: Clock;
      log: Logger;
      emit: (room: string, event: string, payload: unknown) => void;
      driverConnected: (van: string) => Promise<boolean>;
      acknowledgeReports?: (van: string, by: { id: string; name: string }) => Promise<string[]>;
    },
  ) {}

  async send(vanCode: string, text: string, by: MessageActor) {
    const van = await Van.findOne({ code: vanCode }, { driverId: 1 }).lean();
    if (!van) throw new AppError(404, 'NOT_FOUND', 'Van not found.');
    const driver = van.driverId ? await User.findById(van.driverId, { name: 1, status: 1 }).lean() : null;
    if (!driver) throw new AppError(422, 'NO_DRIVER', `${vanCode} has no driver assigned.`);

    const sentAt = this.d.clock.now();
    const pushId = randomUUID();
    const msg = await Message.create({
      orgId: this.d.orgId, vanId: vanCode, toUserId: driver._id, fromUserId: new Types.ObjectId(by.id), fromName: by.name,
      text, pushId, sentAt,
    });
    const message = { id: msg._id.toString(), from: by.name, text, sentAt: sentAt.toISOString() };
    await Push.create({ pushId, vanId: vanCode, incidentId: null, kind: 'message', payload: { messageId: message.id }, sentAt });
    const delivered = await this.d.driverConnected(vanCode);
    this.d.emit(`van:${vanCode}`, 'driver:push', { pushId, kind: 'message', alert: { title: `Message from ${by.name}`, body: text }, message });
    if (delivered) await Message.updateOne({ _id: msg._id }, { $set: { deliveredAt: sentAt } });

    await recordAudit(
      { orgId: this.d.orgId, actor: { type: 'user', id: by.id }, action: 'message.send', target: { type: 'van', id: vanCode }, after: { messageId: message.id, chars: text.length, delivered }, requestId: by.requestId },
      this.d.clock,
    );
    const acknowledged = this.d.acknowledgeReports ? await this.d.acknowledgeReports(vanCode, { id: by.id, name: by.name }) : [];
    this.d.log.info('message sent', { van: vanCode, delivered, reportsAcknowledged: acknowledged.length });
    return { id: message.id, sentAt: message.sentAt, delivered };
  }

  /** The driver tapped the card (design-lock §5.5): it is marked read and disappears. */
  async markRead(id: string, driver: { userId: string; vanId: string | null }): Promise<void> {
    if (!Types.ObjectId.isValid(id) || !driver.vanId) throw new AppError(404, 'NOT_FOUND', 'Message not found.');
    const mine = { _id: new Types.ObjectId(id), vanId: driver.vanId, toUserId: new Types.ObjectId(driver.userId) };
    const r = await Message.updateOne({ ...mine, readAt: null }, { $set: { readAt: this.d.clock.now() } });
    // Reading it twice is fine; someone else's message is not found.
    if (r.matchedCount !== 1 && !(await Message.exists(mine))) throw new AppError(404, 'NOT_FOUND', 'Message not found.');
  }

  /**
   * The latest unread messages for a van's Driver app (Now tab shows 3): only those sent to the
   * van's current driver, so a replacement driver never sees (and cannot dismiss) messages sent
   * to the previous one (independent review before Phase 8).
   */
  async unreadFor(vanCode: string, limit = 3) {
    const van = await Van.findOne({ orgId: this.d.orgId, code: vanCode }, { driverId: 1 }).lean();
    if (!van?.driverId) return [];
    const docs = await Message.find({ vanId: vanCode, toUserId: van.driverId, readAt: null }).sort({ sentAt: -1 }).limit(limit).lean();
    return docs.map((m) => ({ id: m._id.toString(), from: m.fromName, text: m.text, sentAt: m.sentAt.toISOString() }));
  }
}
