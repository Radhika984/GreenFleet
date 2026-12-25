import { randomBytes } from 'node:crypto';
import type { Types } from 'mongoose';
import { recordAudit } from '../core/audit.js';
import type { Clock } from '../core/clock.js';
import type { Logger } from '../core/log.js';
import { User } from '../models/user.js';
import { Invite } from '../modules/auth/model.js';
import { hashToken, INVITE_MS } from '../modules/auth/service.js';

/**
 * The administrator's account: when ADMIN_EMAIL is set, an active
 * dispatcher with no password. Google sign-in works for it straight away (verified email);
 * a one-time set-password link, valid 7 days, is returned for the caller to print to the
 * terminal only. It is never logged or written to a file; only its hash is stored.
 */

export type AdminResult =
  | { status: 'link'; url: string; expiresAt: Date }
  | { status: 'has-password' }
  | { status: 'not-dispatcher' };

export function nameFromEmail(email: string): string {
  const local = email.split('@')[0] ?? 'Owner';
  const words = local.split(/[._\-+]+/).filter((w) => /[a-z]/i.test(w));
  const name = words.map((w) => w.replace(/\d+/g, '')).filter(Boolean).map((w) => w[0]!.toUpperCase() + w.slice(1).toLowerCase()).join(' ');
  return (name || 'Owner').slice(0, 80);
}

export async function seedAdmin(o: { email: string; orgId: Types.ObjectId; clientOrigin: string; clock: Clock; log: Logger }): Promise<AdminResult> {
  const email = o.email.trim().toLowerCase();
  await User.updateOne(
    { email },
    { $setOnInsert: { orgId: o.orgId, email, name: nameFromEmail(email), role: 'dispatcher', status: 'active', passwordHash: null, vanId: null } },
    { upsert: true, runValidators: true },
  );
  const u = await User.findOne({ email }).lean();
  if (!u || u.role !== 'dispatcher') {
    o.log.warn('admin account', { result: 'the email belongs to a driver; left unchanged' });
    return { status: 'not-dispatcher' };
  }
  if (u.status !== 'active') await User.updateOne({ _id: u._id }, { $set: { status: 'active' } });
  if (u.passwordHash) {
    o.log.info('admin account', { result: 'has a password; no link issued' });
    return { status: 'has-password' };
  }
  // A new link replaces any earlier unused one.
  await Invite.deleteMany({ userId: u._id, usedAt: null });
  const now = o.clock.now();
  const token = randomBytes(32).toString('base64url');
  const expiresAt = new Date(now.getTime() + INVITE_MS);
  await Invite.create({ tokenHash: hashToken(token), userId: u._id, createdBy: u._id, createdAt: now, expiresAt });
  await recordAudit({ orgId: o.orgId, actor: { type: 'system' }, action: 'user.admin_link', target: { type: 'user', id: u._id.toString() }, after: { expiresAt } }, o.clock);
  o.log.info('admin account', { result: 'set-password link issued', expiresAt });
  return { status: 'link', url: `${o.clientOrigin.replace(/\/$/, '')}/invite/${token}`, expiresAt };
}

/** Prints the link to an interactive terminal only (not when output is piped or redirected). */
export function printAdminLink(r: AdminResult): void {
  if (r.status !== 'link') return;
  if (!process.stdout.isTTY) {
    process.stdout.write('\nADMIN_EMAIL: a set-password link was created, but output is not a terminal, so it is not shown.\nRun `npm run admin-link` in a terminal to get a fresh one.\n\n');
    return;
  }
  process.stdout.write(
    `\nSet-password link for ADMIN_EMAIL (one-time, valid until ${r.expiresAt.toISOString()}):\n  ${r.url}\nIt is shown only now. Google sign-in works for this account without it.\n\n`,
  );
}
