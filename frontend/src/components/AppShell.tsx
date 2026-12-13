import { useEffect, useState, type ReactNode } from 'react';
import { Link, Navigate, NavLink } from 'react-router-dom';
import logoUrl from '../assets/peeksee-logo.png';
import { canAccessRoute, homeRoute } from '../lib/access';
import { applyPendingUpdate } from '../lib/pwa';
import { useAuth } from '../stores/auth';
import { UserMenu } from './admin/AdminShell';
import { IcBell, IcChevronRight } from './admin/icons';
import { Note, roleLabel } from './admin/ui';
import { subroleLabel } from '../lib/clinicRoles';
import { HelpMenu } from './HelpMenu';
import {
  IconActivityLogs,
  IconAppointments,
  IconDashboard,
  IconHelp,
  IconPatients,
  IconReports,
  IconSettings,
  IconUsers,
} from './icons';
import { NotificationsMenu } from './NotificationsMenu';
import { SyncStatus } from './SyncStatus';
import '../styles/admin.css';
import '../styles/hw.css';

const NAV_ITEMS = [
  { to: '/dashboard', label: 'Dashboard', icon: IconDashboard },
  { to: '/patients', label: 'Patients', icon: IconPatients },
  { to: '/reports', label: 'Patient Reports', icon: IconReports },
  { to: '/appointments', label: 'Appointments', icon: IconAppointments },
  { to: '/activity-logs', label: 'Activity Logs', icon: IconActivityLogs },
  { to: '/my-activity', label: 'My Activity', icon: IconActivityLogs },
  { to: '/settings', label: 'Settings', icon: IconSettings },
  // Users lives in the SuperAdmin portal now; the item stays for SuperAdmins.
  { to: '/admin/users', label: 'Users', icon: IconUsers },
];

const PAGE_TITLES: Record<string, string> = {
  '/dashboard': 'Dashboard',
  '/patients': 'Patients',
  '/reports': 'Patient Reports',
  '/appointments': 'Appointments',
  '/activity-logs': 'Activity Logs',
  '/my-activity': 'My Activity',
  '/settings': 'Settings',
  '/users': 'Users',
};

function titleFor(pathname: string): string {
  if (PAGE_TITLES[pathname]) return PAGE_TITLES[pathname];
  if (pathname === '/patients/new') return 'New Patient';
  if (pathname === '/offline-changes') return 'Offline changes';
  if (pathname.startsWith('/patients/')) return 'Patient Record';
  if (pathname === '/screenings/new') return 'New Screening';
  if (pathname.startsWith('/screenings/')) return 'Screening Session';
  return 'Peeksee';
}

/**
 * Clinic portal shell (Admin / Health Worker, and SuperAdmins on clinic
 * pages). Same layout and styles as the SuperAdmin portal (AdminShell,
 * styles/admin.css): header with logo, role chip, notifications, help and
 * the user menu; pill sidebar; content column. The breadcrumb line above
 * each page leads back to the role's home.
 */
export function AppShell({ pathname, children }: { pathname: string; children: ReactNode }) {
  const [updateReady, setUpdateReady] = useState(false);
  const role = useAuth((s) => s.user?.role);
  const subrole = useAuth((s) => s.user?.subrole);
  const title = titleFor(pathname);
  // Role-restricted entries (Users, Activity Logs) come from lib/access.
  // A Health Worker's clinic role narrows the clinic pages (P3).
  const clinicRole = role === 'healthworker' ? (subrole ?? null) : undefined;
  const items = NAV_ITEMS.filter((item) => canAccessRoute(role, item.to, clinicRole));

  // PWA update prompt (new build waiting in the service worker).
  useEffect(() => {
    const handler = () => setUpdateReady(true);
    window.addEventListener('peeksee:update-ready', handler);
    return () => window.removeEventListener('peeksee:update-ready', handler);
  }, []);

  // Route guard: a role that may not use this route never renders it.
  if (!canAccessRoute(role, pathname, clinicRole)) {
    return <Navigate to={homeRoute(role)} replace />;
  }

  const home = homeRoute(role);
  const atHome = pathname === home;

  return (
    <div className="app" style={{ minHeight: '100vh' }} data-purpose="main-layout-container">
      <div className="wrap">
        <header className="hdr">
          <Link to={home} style={{ display: 'block', flex: 'none' }}>
            <img src={logoUrl} alt="Peeksee" style={{ height: 28, width: 'auto', display: 'block' }} />
          </Link>
          {role && <span className="chip">{subroleLabel(subrole) ?? roleLabel(role)}</span>}
          <span className="sp" />
          <div className="tools" style={{ position: 'relative' }}>
            <NotificationsMenu pathname={pathname} buttonClassName="rb" badgeClassName="dot" icon={<IcBell />} />
            <HelpMenu pathname={pathname} className="" buttonClassName="rb" icon={<IconHelp className="w-[18px] h-[18px]" />} />
            <UserMenu profileTo="/settings" profileLabel="Account settings" />
          </div>
        </header>

        <div className="row">
          <nav className="side hw" aria-label="Main Navigation" data-purpose="left-navigation-sidebar">
            <p className="ng">Clinic</p>
            {items.map(({ to, label, icon: Icon }) => (
              <NavLink key={to} to={to} className={({ isActive }) => (isActive ? 'ni on' : 'ni')}>
                <Icon className="w-[18px] h-[18px]" />
                {label}
              </NavLink>
            ))}
          </nav>

          <main className="content" data-purpose="central-workspace">
            {/* Offline / syncing / conflicts (audit M3). */}
            <SyncStatus />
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
            <div>
              <nav aria-label="Breadcrumb" className="hw-crumb">
                <Link to={home} aria-current={atHome ? 'page' : undefined}>
                  {role === 'superadmin' ? 'SuperAdmin' : 'Dashboard'}
                </Link>
                {!atHome && (
                  <>
                    <IcChevronRight size={14} />
                    <span aria-current="page">{title}</span>
                  </>
                )}
              </nav>
              {children}
            </div>
          </main>
        </div>
      </div>
    </div>
  );
}
