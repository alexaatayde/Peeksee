import { useEffect, useState, type ComponentType, type ReactNode } from 'react';
import { Link, Navigate } from 'react-router-dom';
import logoUrl from '../assets/peeksee-logo.png';
import { canAccessRoute, homeRoute } from '../lib/access';
import { applyPendingUpdate } from '../lib/pwa';
import { useAuth } from '../stores/auth';
import { UserMenu } from './admin/AdminShell';
import { IcBell, IcChevronRight } from './admin/icons';
import { Note, roleLabel } from './admin/ui';
import { subroleLabel, titleLabel } from '../lib/clinicRoles';
import { activeNavItem, clinicNavFor, clinicPageTitle, clinicPortalOf, PORTAL_HEADING, type NavIcon } from '../lib/clinicNav';
import { HelpMenu } from './HelpMenu';
import {
  IconActivityLogs,
  IconAppointments,
  IconCamera,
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

const NAV_ICONS: Record<NavIcon, ComponentType<{ className?: string }>> = {
  dashboard: IconDashboard,
  register: IconPatients,
  book: IconAppointments,
  appointments: IconAppointments,
  patients: IconPatients,
  screenings: IconCamera,
  reports: IconReports,
  activity: IconActivityLogs,
  settings: IconSettings,
  users: IconUsers,
};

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
  const professionalTitle = useAuth((s) => s.user?.professionalTitle);
  // A Health Worker's clinic role picks the portal (P4): Secretary or
  // Doctor / Specialist sidebar. Every entry passes lib/access as well.
  const clinicRole = role === 'healthworker' ? (subrole ?? null) : undefined;
  const portal = clinicPortalOf(role, subrole);
  const title = clinicPageTitle(pathname, portal);
  const items = clinicNavFor(role, subrole);
  const active = activeNavItem(items, pathname);
  const portalLabel = subroleLabel(subrole);
  const titleText = portalLabel ? titleLabel(professionalTitle) : null;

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
          {role && (
            <span className="chip" title={titleText ? `${portalLabel} · ${titleText}` : undefined}>
              {portalLabel ?? roleLabel(role)}
            </span>
          )}
          <span className="sp" />
          <div className="tools" style={{ position: 'relative' }}>
            <NotificationsMenu pathname={pathname} buttonClassName="rb" badgeClassName="dot" icon={<IcBell />} />
            <HelpMenu pathname={pathname} className="" buttonClassName="rb" icon={<IconHelp className="w-[18px] h-[18px]" />} />
            <UserMenu profileTo="/settings" profileLabel="Account settings" />
          </div>
        </header>

        <div className="row">
          <nav className="side hw" aria-label="Main Navigation" data-purpose="left-navigation-sidebar">
            <p className="ng">{PORTAL_HEADING[portal]}</p>
            {items.map(({ to, label, icon }) => {
              const Icon = NAV_ICONS[icon];
              const on = to === active;
              return (
                <Link key={to} to={to} className={on ? 'ni on' : 'ni'} aria-current={on ? 'page' : undefined}>
                  <Icon className="w-[18px] h-[18px]" />
                  {label}
                </Link>
              );
            })}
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
