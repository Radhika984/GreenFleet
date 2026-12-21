import type { ReactNode } from 'react';
import { Navigate, Route, Routes, useLocation } from 'react-router-dom';
import { useSession } from './lib/session';
import { Shell } from './shell/Shell';
import Login from './pages/Login';
import Invite from './pages/Invite';
import { Command } from './pages/Command';
import { Incidents } from './pages/Incidents';
import { Fleet } from './pages/Fleet';
import { Vehicle } from './pages/Vehicle';

/** Routes (CLAUDE.md §7). Screens are added group by group in Phase 8; until then a route shows its title only. */

function Pending({ title }: { title: string }) {
  return <h1 style={{ margin: 0, fontSize: 22, fontWeight: 600, letterSpacing: -0.3 }}>{title}</h1>;
}

/** Signed-in dispatcher pages. Drivers go to their app; signed-out users to /login (§8.3). */
function Dispatcher({ children }: { children: ReactNode }) {
  const { me } = useSession();
  const loc = useLocation();
  // While the session is being checked, the shell renders at once with "—" for the user (design-lock §8.1).
  if (me === null) return <Navigate to="/login" replace state={{ from: loc.pathname }} />;
  if (me?.user.role === 'driver') return <Navigate to="/driver" replace />;
  return <Shell>{children}</Shell>;
}

/** Sign-in pages render at once; a session found meanwhile redirects to its home. */
function SignedOut({ children }: { children: ReactNode }) {
  const { me } = useSession();
  if (me) return <Navigate to={me.user.role === 'driver' ? '/driver' : '/command'} replace />;
  return <>{children}</>;
}

function Home() {
  const { me } = useSession();
  if (me === undefined) return null;
  return <Navigate to={!me ? '/login' : me.user.role === 'driver' ? '/driver' : '/command'} replace />;
}

const D = (title: string) => <Dispatcher><Pending title={title} /></Dispatcher>;

export default function App() {
  return (
    <Routes>
        <Route path="/" element={<Home />} />
        <Route path="/login" element={<SignedOut><Login /></SignedOut>} />
        <Route path="/invite/:token" element={<Invite />} />
        <Route path="/command" element={<Dispatcher><Command /></Dispatcher>} />
        <Route path="/incidents" element={<Dispatcher><Incidents /></Dispatcher>} />
        <Route path="/incidents/:id" element={<Dispatcher><Incidents /></Dispatcher>} />
        <Route path="/fleet" element={<Dispatcher><Fleet /></Dispatcher>} />
        <Route path="/vehicles/:id" element={<Dispatcher><Vehicle /></Dispatcher>} />
        <Route path="/charging" element={D('Charging')} />
        <Route path="/sustainability" element={D('Sustainability')} />
        <Route path="/settings" element={<Navigate to="/settings/alert-rules" replace />} />
        <Route path="/settings/:section" element={D('Settings')} />
        <Route path="/driver" element={<Pending title="Driver" />} />
        <Route path="*" element={<Home />} />
    </Routes>
  );
}

