import { createHash, randomBytes, timingSafeEqual } from 'node:crypto';
import { z } from 'zod';

/**
 * OAuth 2.0 authorization-code flow with PKCE (S256), written with fetch (CLAUDE.md §4,
 * EXT-AUTH-05). The provider's userinfo endpoint is read over TLS with the access token,
 * so no ID-token signature check is needed. Client IDs and secrets come from .env; a
 * provider without them is "not configured" and its button shows the 01b error box.
 */

export type Provider = 'google' | 'microsoft';
export const PROVIDERS: readonly Provider[] = ['google', 'microsoft'];

export interface ProviderConfig {
  clientId: string;
  clientSecret: string;
  authorizeUrl: string;
  tokenUrl: string;
  userinfoUrl: string;
  scope: string;
  /** Google states whether the email is verified; Microsoft is checked through xms_edov / tenant. */
  requireVerifiedEmail: boolean;
}

export interface OAuthEnv {
  GOOGLE_CLIENT_ID?: string | undefined;
  GOOGLE_CLIENT_SECRET?: string | undefined;
  MICROSOFT_CLIENT_ID?: string | undefined;
  MICROSOFT_CLIENT_SECRET?: string | undefined;
  MICROSOFT_TENANT: string;
  OAUTH_REDIRECT_BASE: string;
}

export function providerConfigs(env: OAuthEnv): Partial<Record<Provider, ProviderConfig>> {
  const out: Partial<Record<Provider, ProviderConfig>> = {};
  if (env.GOOGLE_CLIENT_ID && env.GOOGLE_CLIENT_SECRET) {
    out.google = {
      clientId: env.GOOGLE_CLIENT_ID,
      clientSecret: env.GOOGLE_CLIENT_SECRET,
      authorizeUrl: 'https://accounts.google.com/o/oauth2/v2/auth',
      tokenUrl: 'https://oauth2.googleapis.com/token',
      userinfoUrl: 'https://openidconnect.googleapis.com/v1/userinfo',
      scope: 'openid email profile',
      requireVerifiedEmail: true,
    };
  }
  if (env.MICROSOFT_CLIENT_ID && env.MICROSOFT_CLIENT_SECRET) {
    const tenant = encodeURIComponent(env.MICROSOFT_TENANT || 'common');
    out.microsoft = {
      clientId: env.MICROSOFT_CLIENT_ID,
      clientSecret: env.MICROSOFT_CLIENT_SECRET,
      authorizeUrl: `https://login.microsoftonline.com/${tenant}/oauth2/v2.0/authorize`,
      tokenUrl: `https://login.microsoftonline.com/${tenant}/oauth2/v2.0/token`,
      // Not used: the identity comes from the ID token (it carries tid and xms_edov).
      userinfoUrl: 'https://graph.microsoft.com/oidc/userinfo',
      scope: 'openid email profile',
      requireVerifiedEmail: false,
    };
  }
  return out;
}

export const redirectUri = (base: string, p: Provider): string => `${base.replace(/\/$/, '')}/api/auth/oauth/${p}/callback`;

const b64url = (buf: Buffer): string => buf.toString('base64url');

export function newPkce(): { state: string; verifier: string; challenge: string } {
  const state = b64url(randomBytes(32));
  const verifier = b64url(randomBytes(32));
  const challenge = b64url(createHash('sha256').update(verifier).digest());
  return { state, verifier, challenge };
}

export function authorizeUrl(cfg: ProviderConfig, redirect: string, state: string, challenge: string): string {
  const u = new URL(cfg.authorizeUrl);
  u.search = new URLSearchParams({
    client_id: cfg.clientId,
    redirect_uri: redirect,
    response_type: 'code',
    scope: cfg.scope,
    state,
    code_challenge: challenge,
    code_challenge_method: 'S256',
    prompt: 'select_account',
  }).toString();
  return u.toString();
}

export function sameState(a: string, b: string): boolean {
  const x = Buffer.from(a);
  const y = Buffer.from(b);
  return x.length === y.length && timingSafeEqual(x, y);
}

const tokenResponse = z.object({ access_token: z.string().min(1), id_token: z.string().min(1).optional() });
const userinfo = z.object({
  sub: z.string().min(1).max(255),
  email: z.email().max(254).optional(),
  email_verified: z.union([z.boolean(), z.enum(['true', 'false'])]).optional(),
});

/** Microsoft's tenant for personal accounts (outlook.com, hotmail.com, live.com). */
export const MS_CONSUMER_TENANT = '9188040d-6c67-4c5b-b112-36a304b66dad';

const msClaims = z.object({
  sub: z.string().min(1).max(255),
  aud: z.string(),
  iss: z.string(),
  exp: z.number(),
  tid: z.string().min(1).max(64),
  email: z.email().max(254).optional(),
  xms_edov: z.union([z.boolean(), z.number(), z.string()]).optional(),
});

export class OAuthError extends Error {
  constructor(readonly step: 'token' | 'userinfo' | 'id_token', readonly status: number | null) {
    super(`oauth ${step} failed${status ? ` (${status})` : ''}`);
    this.name = 'OAuthError';
  }
}

export interface Identity {
  subject: string;
  email: string | null;
  /**
   * Whether the email may link a not-yet-linked GreenFleet account (first sign-in).
   * Google: `email_verified`. Microsoft (nOAuth guard, ): the ID token's
   * `xms_edov` (email domain owner verified) is true, or the account is in the personal-
   * accounts tenant. A subject already linked signs in either way.
   */
  canLinkByEmail: boolean;
}

/**
 * Reads the claims of an ID token received directly from the provider's token endpoint over
 * TLS. OpenID Connect Core 3.1.3.7 allows TLS server validation in place of the signature
 * check for such a token; audience, issuer and expiry are still checked.
 */
export function readMicrosoftIdToken(idToken: string, clientId: string, nowMs: number): z.infer<typeof msClaims> {
  const part = idToken.split('.')[1];
  let raw: unknown = null;
  try {
    raw = part ? JSON.parse(Buffer.from(part, 'base64url').toString('utf8')) : null;
  } catch {
    raw = null;
  }
  const c = msClaims.safeParse(raw);
  if (!c.success) throw new OAuthError('id_token', null);
  const issOk = c.data.iss === `https://login.microsoftonline.com/${c.data.tid}/v2.0`;
  if (c.data.aud !== clientId || !issOk || c.data.exp * 1000 <= nowMs) throw new OAuthError('id_token', null);
  return c.data;
}

const edovTrue = (v: unknown): boolean => v === true || v === 1 || v === 'true' || v === '1';

/** Exchanges the code (with the PKCE verifier) and reads the identity. */
export async function fetchIdentity(
  provider: Provider,
  cfg: ProviderConfig,
  code: string,
  verifier: string,
  redirect: string,
  fetchImpl: typeof fetch = fetch,
  nowMs: number = Date.now(),
): Promise<Identity> {
  let res = await fetchImpl(cfg.tokenUrl, {
    method: 'POST',
    headers: { 'content-type': 'application/x-www-form-urlencoded', accept: 'application/json' },
    body: new URLSearchParams({
      grant_type: 'authorization_code',
      code,
      redirect_uri: redirect,
      client_id: cfg.clientId,
      client_secret: cfg.clientSecret,
      code_verifier: verifier,
    }).toString(),
    signal: AbortSignal.timeout(10_000),
  });
  if (!res.ok) throw new OAuthError('token', res.status);
  const tok = tokenResponse.safeParse(await res.json().catch(() => null));
  if (!tok.success) throw new OAuthError('token', res.status);

  if (provider === 'microsoft') {
    if (!tok.data.id_token) throw new OAuthError('id_token', null);
    const c = readMicrosoftIdToken(tok.data.id_token, cfg.clientId, nowMs);
    const email = c.email ? c.email.toLowerCase() : null;
    return { subject: c.sub, email, canLinkByEmail: !!email && (edovTrue(c.xms_edov) || c.tid === MS_CONSUMER_TENANT) };
  }

  res = await fetchImpl(cfg.userinfoUrl, {
    headers: { authorization: `Bearer ${tok.data.access_token}`, accept: 'application/json' },
    signal: AbortSignal.timeout(10_000),
  });
  if (!res.ok) throw new OAuthError('userinfo', res.status);
  const info = userinfo.safeParse(await res.json().catch(() => null));
  if (!info.success) throw new OAuthError('userinfo', res.status);
  const verified = info.data.email_verified === true || info.data.email_verified === 'true';
  const email = info.data.email ? info.data.email.toLowerCase() : null;
  return { subject: info.data.sub, email, canLinkByEmail: !!email && (!cfg.requireVerifiedEmail || verified) };
}
