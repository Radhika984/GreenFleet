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
import { Charging } from './pages/Charging';
import { Sustainability } from './pages/Sustainability';
import { Report } from './pages/Report';
import { Settings } from './pages/Settings';
import { Driver } from './pages/Driver';

/** Routes (CLAUDE.md §7). */

/** Signed-in dispatcher pages (`bare`: without the shell, for the print page). Drivers go to their app; signed-out users to /login (§8.3). */
function Dispatcher({ children, bare }: { children: ReactNode; bare?: boolean }) {
  const { me } = useSession();
  const loc = useLocation();
  // While the session is being checked, the shell renders at once with "—" for the user (design-lock §8.1).
  if (me === null) return <Navigate to="/login" replace state={{ from: loc.pathname }} />;
  if (me?.user.role === 'driver') return <Navigate to="/driver" replace />;
  return bare ? <>{children}</> : <Shell>{children}</Shell>;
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
        <Route path="/charging" element={<Dispatcher><Charging /></Dispatcher>} />
        <Route path="/sustainability" element={<Dispatcher><Sustainability /></Dispatcher>} />
        <Route path="/sustainability/report" element={<Dispatcher bare><Report /></Dispatcher>} />
        <Route path="/settings" element={<Navigate to="/settings/alert-rules" replace />} />
        <Route path="/settings/:section" element={<Dispatcher><Settings /></Dispatcher>} />
        <Route path="/driver" element={<Driver />} />
        <Route path="*" element={<Home />} />
    </Routes>
  );
}

