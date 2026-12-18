import { useEffect, useState, type FormEvent } from 'react';
import { useNavigate, useParams } from 'react-router-dom';
import { api, ApiError, UNREACHABLE } from '../lib/api';
import { useSession } from '../lib/session';
import { IconAlert } from '../shell/icons';
import { HeroFigure, LoginHero } from '../shell/LoginHero';
import { heroFigures, type Hero } from './Login';

/**
 * Set password (/invite/:token): the invite link and the ADMIN_EMAIL set-password link (EXT-AUTH, Q8).
 * Not drawn in the design; built only from the Login screen's components (hero, .fld, error box,
 * .btn.pri). Shown to the owner for approval in Phase 8.
 */
export default function Invite() {
  const { token = '' } = useParams();
  const nav = useNavigate();
  const { refresh } = useSession();
  const [invite, setInvite] = useState<{ email: string; name: string } | null | undefined>(undefined);
  const [hero, setHero] = useState<Hero | null>(null);
  const [password, setPassword] = useState('');
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);

  useEffect(() => {
    api<{ email: string; name: string }>(`/invites/${encodeURIComponent(token)}`).then(setInvite, (e: unknown) => {
      setInvite(null);
      setError(e instanceof ApiError && e.status !== 0 && e.status < 500 ? 'This invite link has expired or was already used.' : UNREACHABLE);
    });
    api<Hero>('/public/login-hero').then(setHero, () => setHero(null));
  }, [token]);

  const submit = async (ev: FormEvent) => {
    ev.preventDefault();
    if (busy || !invite) return;
    if (password.length < 8) return setError('Use at least 8 characters.');
    setBusy(true);
    setError(null);
    try {
      const r = await api<{ user: { role: string } }>(`/invites/${encodeURIComponent(token)}/accept`, { body: { password } });
      await refresh();
      nav(r.user.role === 'driver' ? '/driver' : '/command', { replace: true });
    } catch (e) {
      setError(e instanceof ApiError ? (e.body.fields?.password ?? e.body.message) : UNREACHABLE);
    } finally {
      setBusy(false);
    }
  };

  const fig = heroFigures(hero);
  return (
    <div className="login" style={{ minHeight: '100vh', display: 'flex', flexWrap: 'wrap', background: '#F5F4EF', color: '#14161A', fontFamily: 'var(--sans)', fontSize: 14 }}>
      <LoginHero>
        <HeroFigure value={fig.margin} label="before the limit, in the demo incident" />
        <HeroFigure value={fig.decision} label="to score chargers and reroute" />
        <HeroFigure value="Net CO₂" label="grid emissions counted, not hidden" />
      </LoginHero>
      <main style={{ flex: '1 1 440px', minWidth: 0, display: 'flex', alignItems: 'center', justifyContent: 'center', padding: '40px 24px', boxSizing: 'border-box' }}>
        <form onSubmit={submit} noValidate style={{ width: 380, maxWidth: '100%', display: 'flex', flexDirection: 'column', gap: 18 }}>
          <div>
            <h2 style={{ margin: 0, fontSize: 26, fontWeight: 600, letterSpacing: -0.4 }}>Set your password</h2>
            <p style={{ margin: '6px 0 0', color: '#4A505A' }}>
              {invite ? <>Welcome, {invite.name}. You'll sign in as <span className="mono">{invite.email}</span>.</> : 'Choose a password for your GreenFleet account.'}
            </p>
          </div>
          {invite !== null && (
            <label style={{ display: 'flex', flexDirection: 'column', gap: 6, fontSize: 13, fontWeight: 500 }}>
              Password
              <input className="fld" type="password" autoComplete="new-password" placeholder="At least 8 characters" value={password} onChange={(e) => setPassword(e.target.value)} />
            </label>
          )}
          {error && <div role="alert" className="errbox"><IconAlert /><span>{error}</span></div>}
          {invite !== null ? (
            <button type="submit" className="btn pri" disabled={busy || invite === undefined}>Set password and sign in</button>
          ) : (
            <a className="btn" href="/login">Back to sign in</a>
          )}
        </form>
      </main>
    </div>
  );
}
