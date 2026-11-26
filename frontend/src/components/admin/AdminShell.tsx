import { Fragment, useEffect, useState, type FormEvent, type ReactNode } from 'react';
import { Link, Navigate, NavLink, Outlet, useLocation, useNavigate } from 'react-router-dom';
import logoUrl from '../../assets/peeksee-logo.png';
import { applyPendingUpdate } from '../../lib/pwa';
import { useAuth } from '../../stores/auth';
import { useConnectivity } from '../../stores/connectivity';
import { pendingWrites } from '../../lib/offline/store';
import { useHeaderPopover } from '../HeaderPopover';
import { NotificationsMenu } from '../NotificationsMenu';
import {
  IcBell,
  IcCamera,
  IcChevronDown,
  IcChip,
  IcDashboard,
  IcDatabase,
  IcFacilities,
  IcList,
  IcMail,
  IcSearch,
  IcSessions,
  IcSettings,
  IcShield,
  IcUsers,
  IcWarn,
} from './icons';
import { initialsOf, Modal, Note, plural, roleLabel } from './ui';
import '../../styles/admin.css';

interface NavItem {
  to: string;
  label: string;
  icon: (props: { size?: number }) => ReactNode;
  end?: boolean;
}

/** Sidebar groups (HANDOFF.md → Shared shell). The whole portal is
 *  SuperAdmin-only, so every item shows for every user who can see the shell. */
export const ADMIN_NAV: { group: string; items: NavItem[] }[] = [
  { group: 'Overview', items: [{ to: '/admin', label: 'Dashboard', icon: IcDashboard, end: true }] },
  {
    group: 'People',
    items: [
      { to: '/admin/users', label: 'Users', icon: IcUsers },
      { to: '/admin/facilities', label: 'Facilities', icon: IcFacilities },
      { to: '/admin/sessions', label: 'Sessions', icon: IcSessions },
    ],
  },
  { group: 'Audit', items: [{ to: '/admin/activity-logs', label: 'Activity Logs', icon: IcList }] },
  {
    group: 'System',
    items: [
      { to: '/admin/ai-model', label: 'AI Model', icon: IcChip },
      { to: '/admin/device', label: 'Device & Hardware', icon: IcCamera },
      { to: '/admin/consent', label: 'Consent Notice', icon: IcShield },
      { to: '/admin/email', label: 'Email / SMTP', icon: IcMail },
      { to: '/admin/backup', label: 'Backup & Restore', icon: IcDatabase },
      { to: '/admin/settings', label: 'Settings', icon: IcSettings },
    ],
  },
];

/** Header user menu (avatar, name, role). Shared with the Health Worker
 *  shell, which points the profile link at its own Settings page. */
export function UserMenu({ profileTo = '/admin/profile', profileLabel = 'My profile' }: { profileTo?: string; profileLabel?: string }) {
  const user = useAuth((s) => s.user);
  const logout = useAuth((s) => s.logout);
  const navigate = useNavigate();
  const location = useLocation();
  const { open, setOpen, rootRef, buttonRef } = useHeaderPopover(location.pathname);
  const [unsynced, setUnsynced] = useState<number | null>(null);

  return (
    <div style={{ position: 'relative' }} ref={rootRef}>
      <button className="who" type="button" ref={buttonRef} onClick={() => setOpen((v) => !v)} aria-expanded={open}>
        <span className="av">{user ? initialsOf(user.fullName) : '…'}</span>
        <span>
          <span className="who-n">{user?.fullName ?? '…'}</span>
          <span className="who-r">{roleLabel(user?.role)}</span>
        </span>
        <IcChevronDown />
      </button>
      {open && (
        <div
          style={{
            position: 'absolute',
            right: 0,
            top: 60,
            minWidth: 200,
            zIndex: 30,
            background: '#fff',
            border: '1px solid #DDE7F4',
            borderRadius: 18,
            boxShadow: '0 16px 40px rgba(11,37,69,.10)',
            padding: 6,
            display: 'flex',
            flexDirection: 'column',
          }}
        >
          <Link className="ni" to={profileTo} onClick={() => setOpen(false)}>
            {profileLabel}
          </Link>
          <button
            className="ni"
            type="button"
            onClick={() => {
              setOpen(false);
              // Unsynced changes: say what happens to them before logging out (audit M3/M3.1).
              void pendingWrites()
                .catch(() => [])
                .then((writes) => {
                  if (writes.length > 0) setUnsynced(writes.length);
                  else void logout().then(() => navigate('/login'));
                });
            }}
            style={{ border: 0, background: 'transparent', cursor: 'pointer', fontSize: 15 }}
          >
            Log out
          </button>
        </div>
      )}
      {unsynced !== null && (
        <Modal title="Unsynced offline changes" icon={<IcWarn />} onClose={() => setUnsynced(null)}>
          <p style={{ margin: '12px 0 18px', fontSize: 14 }}>
            {plural(unsynced, 'offline change')} on this device {unsynced === 1 ? 'has' : 'have'} not reached PeekSee.{' '}
            {unsynced === 1 ? 'It stays' : 'They stay'} encrypted on this device and sync{unsynced === 1 ? 's' : ''} when you sign in
            again with this account. Nobody else who signs in here can open {unsynced === 1 ? 'it' : 'them'}.
          </p>
          <div className="acts-row">
            <Link to="/offline-changes" className="btn3" onClick={() => setUnsynced(null)}>
              Review offline changes
            </Link>
            <button
              type="button"
              className="btn2 danger"
              onClick={() => {
                setUnsynced(null);
                void logout().then(() => navigate('/login'));
              }}
            >
              Log out (keep encrypted)
            </button>
            <button type="button" className="btn2" onClick={() => setUnsynced(null)}>
              Stay signed in
            </button>
          </div>
        </Modal>
      )}
    </div>
  );
}

function HeaderSearch() {
  const navigate = useNavigate();
  const [q, setQ] = useState('');
  function onSubmit(e: FormEvent) {
    e.preventDefault();
    const term = q.trim();
    // Phase 1: users are the searchable set (facilities and logs arrive in Phase 2).
    navigate(term ? `/admin/users?q=${encodeURIComponent(term)}` : '/admin/users');
  }
  return (
    <form role="search" onSubmit={onSubmit} style={{ display: 'contents' }}>
      <label className="srch">
        <IcSearch />
        <input type="search" placeholder="Search users, facilities, logs" aria-label="Search" value={q} onChange={(e) => setQ(e.target.value)} />
      </label>
    </form>
  );
}

/**
 * SuperAdmin portal shell (docs/peeksee-superadmin-handoff → Shared shell):
 * header (logo, SuperAdmin chip, search, notifications, user menu) and the
 * grouped sidebar. Renders child routes through <Outlet/>. Only SuperAdmins
 * get in; anyone else is sent to the operator dashboard (the server answers
 * 403 on every SuperAdmin endpoint as well).
 */
export function AdminShell() {
  const role = useAuth((s) => s.user?.role);
  const location = useLocation();
  const online = useConnectivity((s) => s.online);
  const [updateReady, setUpdateReady] = useState(false);

  useEffect(() => {
    const handler = () => setUpdateReady(true);
    window.addEventListener('peeksee:update-ready', handler);
    return () => window.removeEventListener('peeksee:update-ready', handler);
  }, []);

  if (role !== 'superadmin') return <Navigate to="/dashboard" replace />;

  return (
    <div className="app" style={{ minHeight: '100vh' }}>
      <div className="wrap">
        <header className="hdr">
          <Link to="/admin" style={{ display: 'block', flex: 'none' }}>
            <img src={logoUrl} alt="Peeksee" style={{ height: 28, width: 'auto', display: 'block' }} />
          </Link>
          <span className="chip">SuperAdmin</span>
          <span className="sp" />
          <HeaderSearch />
          <div className="tools" style={{ position: 'relative' }}>
            <NotificationsMenu pathname={location.pathname} buttonClassName="rb" badgeClassName="dot" icon={<IcBell />} />
            <UserMenu />
          </div>
        </header>

        <div className="row">
          <nav className="side" aria-label="SuperAdmin">
            {ADMIN_NAV.map(({ group, items }) => (
              <Fragment key={group}>
                <p className="ng">{group}</p>
                {items.map(({ to, label, icon: Icon, end }) => (
                  <NavLink key={to} to={to} end={end} className={({ isActive }) => (isActive ? 'ni on' : 'ni')}>
                    <Icon />
                    {label}
                  </NavLink>
                ))}
              </Fragment>
            ))}
          </nav>

          <main className="content">
            {!online && (
              <Note role="status">
                Offline — changes are saved on this device and sync automatically when the connection to PeekSee returns.
              </Note>
            )}
            {updateReady && (
              <Note tone="blue" role="status">
                A new version of PeekSee is ready.{' '}
                <button
                  type="button"
                  className="btn3"
                  style={{ minHeight: 32, marginLeft: 8 }}
                  onClick={() => {
                    applyPendingUpdate();
                    setUpdateReady(false);
                  }}
                >
                  Reload now
                </button>
              </Note>
            )}
            <Outlet />
          </main>
        </div>
      </div>
    </div>
  );
}
