import { useEffect, useState, type FormEvent } from 'react';
import { useNavigate, useSearchParams } from 'react-router-dom';
import { api, ApiError, UNREACHABLE } from '../lib/api';
import { useSession, type Me } from '../lib/session';
import { Google, IconAlert, Microsoft } from '../shell/icons';
import { HeroFigure, LoginHero } from '../shell/LoginHero';

/** Login.dc.html (screenshots 01, 01b). */

interface Providers { google: boolean; microsoft: boolean; demo: boolean }
export interface Hero { marginC: number | null; decisionS: number | null; incidentCode: string | null; seeded: boolean }
type Provider = 'google' | 'microsoft';
const LABEL: Record<Provider, string> = { google: 'Google', microsoft: 'Microsoft' };

/** Messages for the OAuth redirect back to /login?error=… (CLAUDE.md §4, design-lock §3.1 and L5). */
export function oauthMessage(error: string | null, provider: string | null): string | null {
  if (!error) return null;
  const name = provider === 'microsoft' ? 'Microsoft' : provider === 'google' ? 'Google' : 'That';
  switch (error) {
    case 'oauth_not_configured': return `${name} sign-in isn't set up yet.`;
    case 'oauth_no_account': return 'No GreenFleet account uses that email. Ask your dispatcher for an invite.';
    case 'oauth_state':
    case 'oauth_failed': return `${name} sign-in didn't finish. Try again.`;
    default: return null;
  }
}

/** "6.6°C" and "0.4 s" from the measured values; "—" until an incident exists (design-lock §8.1). */
export function heroFigures(h: Hero | null): { margin: string; decision: string } {
  const margin = h?.marginC == null ? '—' : `${h.marginC.toFixed(1)}°C`;
  const s = h?.decisionS;
  const decision = s == null ? '—' : `${s >= 0.1 ? s.toFixed(1) : s.toFixed(2)} s`;
  return { margin, decision };
}

const homeOf = (m: Me | { user: { role: string } }) => (m.user.role === 'driver' ? '/driver' : '/command');

export default function Login() {
  const nav = useNavigate();
  const [params] = useSearchParams();
  const { refresh } = useSession();
  const [providers, setProviders] = useState<Providers | null>(null);
  const [hero, setHero] = useState<Hero | null>(null);
  const [email, setEmail] = useState('');
  const [password, setPassword] = useState('');
  const [remember, setRemember] = useState(true);
  const [error, setError] = useState<string | null>(() => oauthMessage(params.get('error'), params.get('provider')));
  const [busy, setBusy] = useState(false);

  // A server that is waking up (a free host asleep, or busy starting) may not answer the first
  // time: both are retried after 1, 2, 4, 8, 15, 15… s until they answer, so the demo card and the
  // hero figures appear without a reload.
  useEffect(() => {
    let stopped = false;
    const timers: number[] = [];
    const load = <T,>(path: string, set: (v: T) => void, attempt = 0) => {
      api<T>(path).then(
        (v) => !stopped && set(v),
        () => {
          if (!stopped) timers.push(window.setTimeout(() => load(path, set, attempt + 1), Math.min(15_000, 1000 * 2 ** attempt)));
        },
      );
    };
    load<Providers>('/auth/providers', setProviders);
    load<Hero>('/public/login-hero', setHero);
    return () => {
      stopped = true;
      timers.forEach((t) => window.clearTimeout(t));
    };
  }, []);

  const done = async (u: { role: string }) => {
    await refresh();
    nav(homeOf({ user: u }), { replace: true });
  };
  const fail = (e: unknown) => setError(e instanceof ApiError ? e.body.message : UNREACHABLE);

  const submit = async (ev: FormEvent) => {
    ev.preventDefault();
    if (busy) return;
    if (!email.trim() || !password) return setError('Enter your work email and password.');
    setBusy(true);
    setError(null);
    try {
      const r = await api<{ user: { role: string } }>('/auth/login', { body: { email, password, remember } });
      await done(r.user);
    } catch (e) {
      if (e instanceof ApiError && e.body.code === 'VALIDATION') setError("That email and password don't match. Try again, or use a demo account.");
      else fail(e);
    } finally {
      setBusy(false);
    }
  };

  const demo = async (role: 'dispatcher' | 'driver') => {
    if (busy) return;
    setBusy(true);
    setError(null);
    try {
      const r = await api<{ user: { role: string } }>('/auth/demo', { body: { role } });
      await done(r.user);
    } catch (e) {
      fail(e);
    } finally {
      setBusy(false);
    }
  };

  const oauth = async (p: Provider) => {
    let pr = providers;
    if (!pr) {
      // Clicked before the provider list arrived: ask now rather than report the server as unreachable.
      try {
        pr = await api<Providers>('/auth/providers');
        setProviders(pr);
      } catch (e) {
        return fail(e);
      }
    }
    if (!pr[p]) return setError(`${LABEL[p]} sign-in isn't set up yet.`);
    window.location.assign(`/api/auth/oauth/${p}/start`);
  };

  const fig = heroFigures(hero);
  const heroTitle = hero?.incidentCode ? `${hero.incidentCode}${hero.seeded ? ' (seeded incident)' : ''}` : undefined;

  return (
    <div className="login" style={{ minHeight: '100vh', display: 'flex', flexWrap: 'wrap', background: '#F5F4EF', color: '#14161A', fontFamily: 'var(--sans)', fontSize: 14 }}>
      <LoginHero>
        <HeroFigure value={fig.margin} label="before the limit, in the demo incident" title={heroTitle} testId="hero-margin" />
        <HeroFigure value={fig.decision} label="to score chargers and reroute" title={heroTitle} testId="hero-decision" />
        <HeroFigure value="Net CO₂" label="grid emissions counted, not hidden" />
      </LoginHero>

      <main style={{ flex: '1 1 440px', minWidth: 0, display: 'flex', alignItems: 'center', justifyContent: 'center', padding: '40px 24px', boxSizing: 'border-box' }}>
        <form onSubmit={submit} noValidate style={{ width: 380, maxWidth: '100%', display: 'flex', flexDirection: 'column', gap: 18 }}>
          <div>
            <h2 style={{ margin: 0, fontSize: 26, fontWeight: 600, letterSpacing: -0.4 }}>Sign in</h2>
            <p style={{ margin: '6px 0 0', color: '#4A505A' }}>Welcome back. Use your work account.</p>
          </div>
          <div style={{ display: 'grid', gridTemplateColumns: 'repeat(2, minmax(0, 1fr))', gap: 10 }}>
            <button type="button" className="btn" onClick={() => void oauth('google')}><Google />Google</button>
            <button type="button" className="btn" onClick={() => void oauth('microsoft')}><Microsoft />Microsoft</button>
          </div>
          <div style={{ display: 'flex', alignItems: 'center', gap: 10, color: '#646A75', fontSize: 12 }}>
            <span style={{ flex: 1, height: 1, background: '#E6E3DB' }} />or with email<span style={{ flex: 1, height: 1, background: '#E6E3DB' }} />
          </div>
          <label style={{ display: 'flex', flexDirection: 'column', gap: 6, fontSize: 13, fontWeight: 500 }}>
            Work email
            <input className="fld" type="email" autoComplete="username" placeholder="you@company.com" value={email} onChange={(e) => setEmail(e.target.value)} />
          </label>
          <label style={{ display: 'flex', flexDirection: 'column', gap: 6, fontSize: 13, fontWeight: 500 }}>
            Password
            <input className="fld" type="password" autoComplete="current-password" placeholder="Your password" value={password} onChange={(e) => setPassword(e.target.value)} />
          </label>
          <label className="gf-check" style={{ display: 'flex', alignItems: 'center', gap: 8, fontSize: 13, color: '#4A505A' }}>
            <input type="checkbox" checked={remember} onChange={(e) => setRemember(e.target.checked)} style={{ width: 16, height: 16 }} />
            Keep me signed in on this device
          </label>
          {error && (
            <div role="alert" className="errbox"><IconAlert /><span>{error}</span></div>
          )}
          <button type="submit" className="btn pri" disabled={busy}>Sign in</button>
          {providers?.demo && (
            <div style={{ background: '#FFFFFF', border: '1px solid #E6E3DB', borderRadius: 12, padding: 14, display: 'flex', flexDirection: 'column', gap: 10 }}>
              <div style={{ fontSize: 13, fontWeight: 600 }}>Try the demo</div>
              <div style={{ display: 'grid', gridTemplateColumns: 'repeat(2, minmax(0, 1fr))', gap: 10 }}>
                <button type="button" className="btn" style={{ fontSize: 13 }} disabled={busy} onClick={() => demo('dispatcher')}>As a dispatcher</button>
                <button type="button" className="btn" style={{ fontSize: 13 }} disabled={busy} onClick={() => demo('driver')}>As a driver</button>
              </div>
              <div style={{ fontSize: 12, color: '#646A75' }}>Simulated fleet of 30 vans in Noida–Ghaziabad.</div>
            </div>
          )}
        </form>
      </main>
    </div>
  );
}
