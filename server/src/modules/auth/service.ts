import { createHash, randomBytes, randomUUID } from 'node:crypto';
import bcrypt from 'bcryptjs';
import jwt from 'jsonwebtoken';
import { Types } from 'mongoose';
import { recordAudit } from '../../core/audit.js';
import type { SessionUser } from '../../core/auth.js';
import type { Clock } from '../../core/clock.js';
import { AppError } from '../../core/errors.js';
import type { Logger } from '../../core/log.js';
import { Org } from '../../models/org.js';
import { User } from '../../models/user.js';
import { Van } from '../vans/model.js';
import { Invite, Login } from './model.js';

/**
 * Sign-in and sessions (module ⑥; EXT-AUTH-01…11, EXT-SET-08; docs/data-api.md §6.1, §8).
 *
 * A session is an HS256 JWT {sub, role, vanId?, jti} in the httpOnly cookie `gf_session`, and
 * a `logins` document with the same jti. Both must be valid: signing out deletes the document,
 * so the cookie stops working at once (REST and socket.io). "Keep me signed in" gives a 7-day
 * persistent cookie; otherwise a browser-session cookie whose token lasts at most 12 h.
 */

export const BCRYPT_COST = 12;
export const REMEMBER_MS = 7 * 24 * 3600_000;
export const SESSION_MS = 12 * 3600_000;
export const INVITE_MS = 7 * 24 * 3600_000;

export type LoginMethod = 'password' | 'demo' | 'google' | 'microsoft' | 'invite';

export interface PublicUser {
  id: string;
  name: string;
  initials: string;
  role: 'dispatcher' | 'driver';
  vanId: string | null;
}

export interface IssuedSession {
  token: string;
  jti: string;
  /** Cookie Max-Age in ms, or null for a browser-session cookie. */
  maxAgeMs: number | null;
  user: PublicUser;
}

interface UserLike {
  _id: Types.ObjectId;
  name: string;
  role: 'dispatcher' | 'driver';
  vanId?: Types.ObjectId | null;
  email?: string;
}

/** Compared against when the email is unknown, so a miss takes as long as a wrong password. */
const DUMMY_HASH = bcrypt.hashSync('greenfleet-timing-equaliser', BCRYPT_COST);

export function initials(name: string): string {
  const parts = name.trim().split(/\s+/).filter(Boolean);
  const first = parts[0]?.[0] ?? '';
  const last = parts.length > 1 ? (parts[parts.length - 1]?.[0] ?? '') : '';
  return (first + last).toUpperCase();
}

export const hashToken = (token: string): string => createHash('sha256').update(token).digest('hex');

export interface AuthServiceOptions {
  jwtSecret: string;
  clock: Clock;
  log: Logger;
  demo: {
    enabled: boolean;
    dispatcherEmail?: string | undefined;
    driverEmail?: string | undefined;
  };
  dispatchPhone?: string | undefined;
  /** Base URL of the web app, for invite links. */
  clientOrigin: string;
  /** Disconnects the sockets of a session that was signed out (socket.io, set by the runtime). */
  endSockets?: (jti: string) => void;
}

export class AuthService {
  constructor(private readonly o: AuthServiceOptions) {}

  setEndSockets(fn: (jti: string) => void): void {
    this.o.endSockets = fn;
  }

  private async vanCodeOf(u: UserLike): Promise<string | null> {
    if (u.role !== 'driver' || !u.vanId) return null;
    const van = await Van.findById(u.vanId, { code: 1 }).lean();
    return van?.code ?? null;
  }

  async publicUser(u: UserLike): Promise<PublicUser> {
    return { id: u._id.toString(), name: u.name, initials: initials(u.name), role: u.role, vanId: await this.vanCodeOf(u) };
  }

  /** Creates the `logins` document and signs the token. */
  async issue(u: UserLike, method: LoginMethod, remember: boolean): Promise<IssuedSession> {
    const now = this.o.clock.now();
    const jti = randomUUID();
    const lifeMs = remember ? REMEMBER_MS : SESSION_MS;
    const user = await this.publicUser(u);
    await Login.create({ jti, userId: u._id, method, remember, autoInjectDone: false, createdAt: now, expiresAt: new Date(now.getTime() + lifeMs) });
    // A demo session: "Try the demo", or the demo accounts signed in any other way.
    const demoAccounts = [this.o.demo.dispatcherEmail, this.o.demo.driverEmail].filter(Boolean).map((e) => e!.toLowerCase());
    const demo = this.o.demo.enabled && (method === 'demo' || (!!u.email && demoAccounts.includes(u.email.toLowerCase())));
    const token = jwt.sign(
      { sub: user.id, role: user.role, ...(user.vanId ? { vanId: user.vanId } : {}), jti, ...(demo ? { demo: true } : {}) },
      this.o.jwtSecret,
      { algorithm: 'HS256', expiresIn: Math.floor(lifeMs / 1000) },
    );
    this.o.log.info('signed in', { user: user.id, role: user.role, method, remember });
    return { token, jti, maxAgeMs: remember ? lifeMs : null, user };
  }

  /** Email + password. Unknown email, no password set, invited or wrong password: the same 401. */
  async login(email: string, password: string, remember: boolean): Promise<IssuedSession> {
    const u = await User.findOne({ email: email.trim().toLowerCase() }).lean();
    const ok = await bcrypt.compare(password, u?.passwordHash ?? DUMMY_HASH);
    if (!u || !u.passwordHash || !ok || u.status !== 'active') {
      throw new AppError(401, 'BAD_CREDENTIALS', "That email and password don't match. Try again, or use a demo account.");
    }
    return this.issue(u as UserLike, 'password', remember);
  }

  /** "Try the demo": only with DEMO_MODE; the accounts are the seeded ones named in .env. */
  async demoLogin(role: 'dispatcher' | 'driver'): Promise<IssuedSession> {
    if (!this.o.demo.enabled) throw new AppError(404, 'NOT_FOUND', 'Not found.');
    const email = role === 'dispatcher' ? this.o.demo.dispatcherEmail : this.o.demo.driverEmail;
    const u = email ? await User.findOne({ email: email.toLowerCase(), role, status: 'active' }).lean() : null;
    if (!u) throw new AppError(503, 'UNAVAILABLE', 'The demo account is not set up. Run the seed with the demo accounts in .env.');
    return this.issue(u as UserLike, 'demo', false);
  }

  /** OAuth: signs in an existing active user only (CLAUDE.md §4). Returns null when there is none. */
  async oauthLogin(
    provider: 'google' | 'microsoft',
    id: { subject: string; email: string | null; canLinkByEmail: boolean },
  ): Promise<IssuedSession | null> {
    const { subject, email } = id;
    const field = `oauth.${provider}`;
    let u = await User.findOne({ [field]: subject }).lean();
    if (!u && email && !id.canLinkByEmail) {
      // nOAuth guard: an unverified email never links an account.
      this.o.log.warn('oauth link refused', { provider, reason: provider === 'microsoft' ? 'xms_edov not true and not a personal account' : 'email not verified' });
    }
    if (!u && email && id.canLinkByEmail) {
      const byEmail = await User.findOne({ email: email.trim().toLowerCase() }).lean();
      // An account already linked to another identity at this provider is not taken over.
      // Only an active account is linked: an invited user sets a password through the invite
      // link first, and their account is not bound to an identity before.
      if (byEmail && byEmail.status === 'active' && !byEmail.oauth?.[provider]) {
        await User.updateOne({ _id: byEmail._id, [field]: null }, { $set: { [field]: subject } });
        u = await User.findById(byEmail._id).lean();
        if (u?.oauth?.[provider] !== subject) u = null;
        else this.o.log.info('oauth linked', { user: u._id.toString(), provider });
      }
    }
    if (!u || u.status !== 'active') return null;
    return this.issue(u as UserLike, provider, false);
  }

  /** Revocation check used by REST and socket.io: the logins doc exists and the user still matches. */
  async sessionValid(s: { userId: string; role: string; jti: string | null }): Promise<boolean> {
    if (!s.jti || !Types.ObjectId.isValid(s.userId)) return false;
    const login = await Login.findOne({ jti: s.jti }, { userId: 1, expiresAt: 1 }).lean();
    if (!login || login.userId.toString() !== s.userId || login.expiresAt <= this.o.clock.now()) return false;
    const u = await User.findById(s.userId, { role: 1, status: 1 }).lean();
    return !!u && u.status === 'active' && u.role === s.role;
  }

  async logout(jti: string | null): Promise<void> {
    if (!jti) return;
    await Login.deleteOne({ jti });
    this.o.endSockets?.(jti);
  }

  /** Revokes every session of a user (role change, removal). */
  async revokeUser(userId: string): Promise<void> {
    const logins = await Login.find({ userId: new Types.ObjectId(userId) }, { jti: 1 }).lean();
    await Login.deleteMany({ userId: new Types.ObjectId(userId) });
    for (const l of logins) this.o.endSockets?.(l.jti);
  }

  async me(s: SessionUser) {
    const u = await User.findById(s.userId).lean();
    if (!u) throw new AppError(401, 'UNAUTHENTICATED', 'Sign in to continue.');
    const org = await Org.findById(u.orgId).lean();
    if (!org) throw new AppError(401, 'UNAUTHENTICATED', 'Sign in to continue.');
    return {
      user: await this.publicUser(u as UserLike),
      org: {
        name: org.name,
        depotName: org.depot?.name ?? '',
        timeZone: org.timeZone,
        autopilot: org.autopilot?.enabled ?? false,
        demoMode: this.o.demo.enabled,
        dispatchPhone: org.dispatchPhone ?? this.o.dispatchPhone ?? null,
      },
    };
  }

  providers(cfg: { google: boolean; microsoft: boolean }) {
    return { google: cfg.google, microsoft: cfg.microsoft, demo: this.o.demo.enabled };
  }

  // ---- Team and roles (EXT-SET-08, Q8) ----

  async listUsers(s: SessionUser) {
    const me = await User.findById(s.userId, { orgId: 1 }).lean();
    if (!me) throw new AppError(401, 'UNAUTHENTICATED', 'Sign in to continue.');
    const users = await User.find({ orgId: me.orgId }, { name: 1, email: 1, role: 1, vanId: 1, status: 1 }).sort({ role: -1, name: 1 }).lean();
    const vans = await Van.find({ _id: { $in: users.map((u) => u.vanId).filter(Boolean) } }, { code: 1 }).lean();
    const code = new Map(vans.map((v) => [v._id.toString(), v.code]));
    return users.map((u) => ({
      id: u._id.toString(),
      name: u.name,
      email: u.email,
      role: u.role,
      van: u.vanId ? (code.get(u.vanId.toString()) ?? null) : null,
      status: u.status,
    }));
  }

  /**
   * Creates the invited user and a one-time link. Nothing is emailed (no paid services, Q8):
   * the link is returned once and only its SHA-256 hash is stored.
   */
  async invite(
    s: SessionUser,
    input: { email: string; name: string; role: 'dispatcher' | 'driver'; vanId?: string | undefined },
    requestId: string | null,
  ) {
    const me = await User.findById(s.userId, { orgId: 1 }).lean();
    if (!me) throw new AppError(401, 'UNAUTHENTICATED', 'Sign in to continue.');
    const email = input.email.trim().toLowerCase();
    if (await User.exists({ email })) throw new AppError(409, 'CONFLICT', 'Someone already uses that email.', { email: 'Someone already uses that email.' });

    let van: { _id: Types.ObjectId; code: string; driverId?: Types.ObjectId | null } | null = null;
    let currentDriver: { name: string } | null = null;
    if (input.role === 'driver') {
      if (!input.vanId) throw new AppError(400, 'VALIDATION', 'Choose a van for the driver.', { vanId: 'Choose a van for the driver.' });
      van = await Van.findOne({ code: input.vanId, orgId: me.orgId }, { code: 1, driverId: 1 }).lean();
      if (!van) throw new AppError(400, 'VALIDATION', 'That van does not exist.', { vanId: 'That van does not exist.' });
      if (van.driverId) currentDriver = await User.findById(van.driverId, { name: 1 }).lean();
    } else if (input.vanId) {
      throw new AppError(400, 'VALIDATION', 'Only drivers have a van.', { vanId: 'Only drivers have a van.' });
    }

    const now = this.o.clock.now();
    const token = randomBytes(32).toString('base64url');
    const expiresAt = new Date(now.getTime() + INVITE_MS);
    let user;
    try {
      user = await User.create({ orgId: me.orgId, email, name: input.name.trim(), role: input.role, status: 'invited', passwordHash: null, vanId: van?._id ?? null });
    } catch (err) {
      if ((err as { code?: number }).code === 11000) throw new AppError(409, 'CONFLICT', 'Someone already uses that email.', { email: 'Someone already uses that email.' });
      throw err;
    }
    await Invite.create({ tokenHash: hashToken(token), userId: user._id, createdBy: new Types.ObjectId(s.userId), createdAt: now, expiresAt });
    await recordAudit(
      {
        orgId: me.orgId,
        actor: { type: 'user', id: s.userId },
        action: 'user.invite',
        target: { type: 'user', id: user._id.toString() },
        after: { email, name: user.name, role: input.role, van: van?.code ?? null, replacesDriver: currentDriver?.name ?? null, expiresAt },
        requestId,
      },
      this.o.clock,
    );
    return {
      inviteUrl: `${this.o.clientOrigin.replace(/\/$/, '')}/invite/${token}`,
      expiresAt: expiresAt.toISOString(),
      // The van already has a driver: accepting the invite replaces them.
      replacesDriver: currentDriver?.name ?? null,
    };
  }

  private async openInvite(token: string) {
    const inv = await Invite.findOne({ tokenHash: hashToken(token), usedAt: null }).lean();
    if (!inv || inv.expiresAt <= this.o.clock.now()) throw new AppError(404, 'NOT_FOUND', 'This invite link has expired or was already used.');
    const u = await User.findById(inv.userId).lean();
    // An invited user, or an active account that has never had a password (the seeded owner).
    if (!u || !(u.status === 'invited' || (u.status === 'active' && !u.passwordHash))) throw new AppError(404, 'NOT_FOUND', 'This invite link has expired or was already used.');
    return { inv, u };
  }

  /**
   * Makes `driverId` the van's driver. A previous driver loses the van at once: their vanId is
   * cleared and their sessions are ended (their token named the van). Audited.
   */
  private async assignDriver(vanId: Types.ObjectId, driverId: Types.ObjectId, orgId: Types.ObjectId, invitedBy: string, requestId: string | null): Promise<void> {
    const van = await Van.findOneAndUpdate({ _id: vanId }, { $set: { driverId } }, { returnDocument: 'before' }).lean();
    if (!van) return;
    const prev = van.driverId && !van.driverId.equals(driverId) ? van.driverId : null;
    // Anyone else still pointing at this van (the previous driver) loses it.
    const others = await User.find({ vanId, _id: { $ne: driverId }, role: 'driver' }, { _id: 1, name: 1 }).lean();
    if (others.length) await User.updateMany({ _id: { $in: others.map((o) => o._id) } }, { $set: { vanId: null } });
    for (const o of others) await this.revokeUser(o._id.toString());
    if (prev || others.length) {
      await recordAudit(
        {
          orgId,
          // The dispatcher who invited the new driver made the change.
          actor: { type: 'user', id: invitedBy },
          action: 'van.driver_replaced',
          target: { type: 'van', id: van.code },
          before: { driverId: prev?.toString() ?? null, unassigned: others.map((o) => o._id.toString()) },
          after: { driverId: driverId.toString() },
          requestId,
        },
        this.o.clock,
      );
      this.o.log.info('van driver replaced', { van: van.code, sessionsEndedFor: others.length });
    }
  }

  async getInvite(token: string) {
    const { u } = await this.openInvite(token);
    return { email: u.email, name: u.name };
  }

  /** Sets the password, activates the user and signs them in. The link works once. */
  async acceptInvite(token: string, password: string, requestId: string | null): Promise<IssuedSession> {
    const { inv, u } = await this.openInvite(token);
    const now = this.o.clock.now();
    const used = await Invite.updateOne({ _id: inv._id, usedAt: null }, { $set: { usedAt: now } });
    if (used.modifiedCount !== 1) throw new AppError(404, 'NOT_FOUND', 'This invite link has expired or was already used.');
    const passwordHash = await bcrypt.hash(password, BCRYPT_COST);
    await User.updateOne({ _id: u._id }, { $set: { passwordHash, status: 'active' } });
    if (u.role === 'driver' && u.vanId) await this.assignDriver(u.vanId, u._id, u.orgId, inv.createdBy.toString(), requestId);
    await recordAudit(
      { orgId: u.orgId, actor: { type: 'user', id: u._id.toString() }, action: 'user.invite_accepted', target: { type: 'user', id: u._id.toString() }, requestId },
      this.o.clock,
    );
    return this.issue(u as UserLike, 'invite', false);
  }
}
