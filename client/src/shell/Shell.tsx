import { useCallback, useEffect, useState, type ReactNode } from 'react';
import { NavLink, useLocation, useNavigate } from 'react-router-dom';
import { api } from '../lib/api';
import { useSession } from '../lib/session';
import { useOnReconnect, useSocketEvent } from '../lib/socket';
import { IconBolt, IconLeaf, IconMap, IconSearch, IconSliders, IconTriangle, IconTruck, Logo } from './icons';
import { SearchPalette } from './Search';
import './shell.css';

/**
 * Shared shell (design-lock §2): the 232 px sidebar from the sources, identical on every screen
 * except the active item. Below 792 px, where the design's flex-wrap puts the sidebar above the
 * content, it becomes a menu: the same logo block, Search button and items,
 * opened with a button in the Search button's style. No new visual style.
 */

/** Live open-incident count for the badge (EXT-NAV-02): the list endpoint's counts, refreshed on incident events. */
function useOpenCount(): number | null {
  const [n, setN] = useState<number | null>(null);
  const load = useCallback(() => {
    api<{ counts: { open: number } }>('/incidents?state=open&limit=1').then((r) => setN(r.counts.open), () => undefined);
  }, []);
  useEffect(load, [load]);
  useSocketEvent('incident:upsert', load);
  useSocketEvent('incident:closed', load);
  useOnReconnect(load);
  return n;
}

const NAV_ICON_ON = '#8FA3FF';

function Item({ to, icon: Icon, label, badge, active }: { to: string; icon: typeof IconMap; label: string; badge?: number | null; active?: boolean }) {
  return (
    <NavLink to={to} className={({ isActive }) => `ni${isActive || active ? ' on' : ''}`}>
      {({ isActive }) => (
        <>
          <Icon stroke={isActive || active ? NAV_ICON_ON : 'currentColor'} />
          {badge != null ? (
            <>
              <span style={{ flex: 1 }}>{label}</span>
              {badge > 0 && <span className="mono" style={{ fontSize: 11, background: '#3A1E19', color: '#FF9B85', borderRadius: 999, padding: '1px 7px' }} aria-label={`${badge} open`}>{badge}</span>}
            </>
          ) : (
            label
          )}
        </>
      )}
    </NavLink>
  );
}

export function Shell({ children }: { children: ReactNode }) {
  const { me, signOut } = useSession();
  const nav = useNavigate();
  const loc = useLocation();
  const open = useOpenCount();
  const [searchOpen, setSearchOpen] = useState(false);
  const [menuOpen, setMenuOpen] = useState(false);

  useEffect(() => setMenuOpen(false), [loc.pathname]);
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === 'k') {
        e.preventDefault();
        setSearchOpen(true);
      }
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, []);

  const out = async () => {
    await signOut();
    nav('/login', { replace: true });
  };

  const user = me?.user;
  const depot = me?.org.depotName ?? '';
  const fleetActive = loc.pathname.startsWith('/vehicles/');

  return (
    <div className="gf-root">
      <nav aria-label="Main" className={`gf-side${menuOpen ? ' open' : ''}`}>
        <div className="gf-side-top">
          <div style={{ display: 'flex', alignItems: 'center', gap: 10, padding: '4px 8px 12px', minWidth: 0, flex: 1 }}>
            <Logo />
            <div style={{ minWidth: 0 }}>
              <div style={{ fontWeight: 600, fontSize: 15, letterSpacing: -0.2, color: '#FFFFFF' }}>GreenFleet</div>
              <div className="gf-ellipsis" style={{ fontSize: 12, color: '#8B919C' }} title={depot}>{depot}</div>
            </div>
          </div>
          <button type="button" className="gf-dark-btn gf-menu-only" aria-label="Search" onClick={() => setSearchOpen(true)}><IconSearch /></button>
          <button type="button" className="gf-dark-btn gf-menu-only" aria-expanded={menuOpen} aria-controls="gf-nav-items" onClick={() => setMenuOpen((v) => !v)}>Menu</button>
        </div>
        <button type="button" className="gf-dark-btn gf-search gf-side-only" onClick={() => setSearchOpen(true)}>
          <IconSearch />
          <span style={{ flex: 1, textAlign: 'left' }}>Search</span>
          <span className="mono" style={{ fontSize: 11, border: '1px solid #33373E', borderRadius: 5, padding: '1px 5px' }}>Ctrl K</span>
        </button>
        <div id="gf-nav-items" className="gf-items">
          <div className="cap" style={{ padding: '6px 10px' }}>Operate</div>
          <Item to="/command" icon={IconMap} label="Command" />
          <Item to="/incidents" icon={IconTriangle} label="Incidents" badge={open ?? 0} />
          <Item to="/fleet" icon={IconTruck} label="Fleet" active={fleetActive} />
          <Item to="/charging" icon={IconBolt} label="Charging" />
          <div className="cap" style={{ padding: '14px 10px 6px' }}>Report</div>
          <Item to="/sustainability" icon={IconLeaf} label="Sustainability" />
          <div className="gf-spacer" />
          <Item to="/settings/alert-rules" icon={IconSliders} label="Settings" active={loc.pathname.startsWith('/settings')} />
          <div style={{ display: 'flex', alignItems: 'center', gap: 10, padding: 10, borderTop: '1px solid #25282E', marginTop: 6 }}>
            <div style={{ width: 32, height: 32, flex: 'none', borderRadius: '50%', background: '#DCE3FB', color: '#1B39C2', display: 'flex', alignItems: 'center', justifyContent: 'center', fontSize: 12, fontWeight: 600 }}>{user?.initials ?? ''}</div>
            <div style={{ flex: 1, minWidth: 0 }}>
              <div className="gf-ellipsis" style={{ fontSize: 13, fontWeight: 500, color: '#FFFFFF' }} title={user?.name}>{user?.name ?? '—'}</div>
              <div style={{ fontSize: 12, color: '#8B919C' }}>{user?.role === 'driver' ? 'Driver' : 'Dispatcher'}</div>
            </div>
            <a href="/login" className="gf-signout" onClick={(e) => { e.preventDefault(); void out(); }}>Sign out</a>
          </div>
        </div>
      </nav>
      <main className={loc.pathname === '/command' ? 'gf-main cmd' : loc.pathname.startsWith('/incidents') ? 'gf-main flush' : 'gf-main'}>{children}</main>
      {searchOpen && <SearchPalette onClose={() => setSearchOpen(false)} />}
    </div>
  );
}
