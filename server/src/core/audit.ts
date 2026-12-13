import type { ClientSession, Types } from 'mongoose';
import { Audit } from '../models/audit.js';
import type { Clock } from './clock.js';

export interface AuditEntry {
  orgId?: Types.ObjectId | null;
  actor: { type: 'user' | 'autopilot' | 'system'; id?: string | null };
  action: string;
  target: { type: string; id?: string | null };
  before?: unknown;
  after?: unknown;
  requestId?: string | null;
}

export async function recordAudit(entry: AuditEntry, clock: Clock, session?: ClientSession): Promise<void> {
  await Audit.create([{
    orgId: entry.orgId ?? null,
    actor: { type: entry.actor.type, id: entry.actor.id ?? null },
    action: entry.action,
    target: { type: entry.target.type, id: entry.target.id ?? null },
    before: entry.before ?? null,
    after: entry.after ?? null,
    at: clock.now(),
    requestId: entry.requestId ?? null,
  }], session ? { session } : {});
}
