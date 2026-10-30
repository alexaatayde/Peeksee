import { useEffect, useState, type ReactNode } from 'react';
import { Link, Navigate, NavLink, useNavigate } from 'react-router-dom';
import { canAccessRoute } from '../lib/access';
import { useAuth } from '../stores/auth';
import {
  IconActivityLogs,
  IconAppointments,
  IconChevronRight,
  IconDashboard,
  IconLogout,
  IconReports,
  IconSettings,
  IconUsers,
} from './icons';
import { Logo } from './Logo';
import { HelpMenu } from './HelpMenu';
import { NotificationsMenu } from './NotificationsMenu';
import { applyPendingUpdate } from '../lib/pwa';
import { useConnectivity } from '../stores/connectivity';

const NAV_ITEMS = [
  { to: '/dashboard', label: 'Dashboard', icon: IconDashboard },
  { to: '/reports', label: 'Patient Reports', icon: IconReports },
  { to: '/appointments', label: 'Appointments', icon: IconAppointments },
  { to: '/activity-logs', label: 'Activity Logs', icon: IconActivityLogs },
  { to: '/settings', label: 'Settings', icon: IconSettings },
  { to: '/users', label: 'Users', icon: IconUsers },
];

const PAGE_TITLES: Record<string, string> = {
  '/dashboard': 'Dashboard',
  '/reports': 'Patient Reports',
  '/appointments': 'Appointments',
  '/activity-logs': 'Activity Logs',
  '/settings': 'Settings',
  '/users': 'Users',
};

function titleFor(pathname: string): string {
  if (PAGE_TITLES[pathname]) return PAGE_TITLES[pathname];
  if (pathname.startsWith('/patients/')) return 'Patient Record';
  if (pathname.startsWith('/screenings/')) return 'Screening Session';
  return 'Peeksee';
}

function initialsOf(name: string): string {
  return name
    .split(/\s+/)
    .filter(Boolean)
    .slice(0, 2)
    .map((part) => part[0]?.toUpperCase() ?? '')
    .join('');
}

function SideNavContent({ onNavigate }: { onNavigate?: () => void }) {
  const user = useAuth((s) => s.user);
  const logout = useAuth((s) => s.logout);
  const navigate = useNavigate();
  // Role-restricted entries (Users, Activity Logs) come from lib/access.
  const items = NAV_ITEMS.filter((item) => canAccessRoute(user?.role, item.to));

  return (
    <>
      <div>
        {/* Brand Logo Header — 70px tall so its divider lines up with the top bar's bottom border */}
        <div className="h-[70px] px-4 flex items-center border-b border-slate-200/80">
          {/* Wide wordmark (~4.7:1) sized by height to fit the 224px sidebar */}
          <Logo className="h-9 w-auto" />
        </div>
        {/* Navigation Menu */}
        <nav aria-label="Main Navigation" className="mt-4 px-2 space-y-1">
          {items.map(({ to, label, icon: Icon }) => (
            <NavLink
              key={to}
              to={to}
              onClick={onNavigate}
              className={({ isActive }) =>
                `relative flex items-center gap-2.5 px-3 py-2.5 rounded-xl text-sm overflow-hidden truncate transition-all touch-target ${
                  isActive
                    ? 'font-semibold shadow-sm bg-[#185699] text-white border border-[#154c84]'
                    : 'text-slate-600 hover:text-slate-900 hover:bg-slate-50 group font-medium'
                }`
              }
            >
              {({ isActive }) => (
                <>
                  <Icon className={`w-4 h-4 shrink-0 ${isActive ? 'text-white' : 'text-slate-400 group-hover:text-slate-700 transition'}`} />
                  <span className="truncate">{label}</span>
                </>
              )}
            </NavLink>
          ))}
        </nav>
      </div>
      {/* User Profile Card */}
      <div className="p-3 border-t border-slate-200/80 bg-white shrink-0 mt-auto">
        <div className="flex items-center justify-between gap-2">
          <div className="flex items-center gap-2 min-w-0">
            <div className="relative shrink-0">
              <div
                className="w-8 h-8 rounded-full bg-gradient-to-tr from-sky-200 to-indigo-100 flex items-center justify-center font-bold text-sky-800 text-xs ring-1 ring-white shadow-inner"
                style={{ background: 'linear-gradient(135deg, rgb(227,239,250) 0%, rgb(212,231,248) 100%)', color: 'rgb(24,86,153)' }}
              >
                {user ? initialsOf(user.fullName) : '…'}
              </div>
              <span className="absolute bottom-0 right-0 w-2 h-2 bg-emerald-500 rounded-full ring-1 ring-white" />
            </div>
            <div className="min-w-0 flex-1">
              <p className="text-xs font-semibold text-slate-800 truncate leading-tight">{user?.fullName ?? '…'}</p>
              <p className="text-[10px] text-slate-400 truncate leading-tight mt-0.5 capitalize">{user?.role ?? ''}</p>
            </div>
          </div>
          <button
            aria-label="Log out"
            title="Log out"
            type="button"
            onClick={() => void logout().then(() => navigate('/login'))}
            className="p-1.5 rounded-lg text-slate-400 hover:text-rose-600 hover:bg-slate-100 transition shrink-0 touch-target"
          >
            <IconLogout />
          </button>
        </div>
      </div>
    </>
  );
}

/** Right-rail profile header (Stitch dashboard): signed-in user, role, online dot. */
function RailProfile() {
  const user = useAuth((s) => s.user);
  return (
    <div className="bg-white border-b border-slate-200/80 flex items-center shrink-0 p-3">
      <div className="flex items-center gap-3 min-w-0">
        <div className="relative shrink-0">
          <div
            className="w-11 h-11 rounded-full flex items-center justify-center font-bold text-sm shadow-inner ring-1 ring-white"
            style={{ background: 'linear-gradient(135deg, rgb(227,239,250) 0%, rgb(212,231,248) 100%)', color: 'rgb(24,86,153)' }}
          >
            {user ? initialsOf(user.fullName) : '…'}
          </div>
          <span className="absolute bottom-0 right-0 w-3 h-3 bg-emerald-500 rounded-full ring-2 ring-white" />
        </div>
        <div className="min-w-0 flex-1">
          <div className="font-semibold text-sm text-slate-800 truncate leading-snug">{user?.fullName ?? '…'}</div>
          <div className="text-xs text-slate-500 truncate font-normal leading-none mt-1 capitalize">{user?.role ?? ''}</div>
        </div>
      </div>
    </div>
  );
}

/** The Stitch application shell: sidebar, top bar, right rail, canvas. */
export function AppShell({ pathname, children }: { pathname: string; children: ReactNode }) {
  const [navOpen, setNavOpen] = useState(false);
  const [updateReady, setUpdateReady] = useState(false);
  const role = useAuth((s) => s.user?.role);
  const online = useConnectivity((s) => s.online);
  const title = titleFor(pathname);

  // PWA update prompt (new build waiting in the service worker).
  useEffect(() => {
    const handler = () => setUpdateReady(true);
    window.addEventListener('peeksee:update-ready', handler);
    return () => window.removeEventListener('peeksee:update-ready', handler);
  }, []);

  // Route guard: a role that may not use this route never renders it.
  if (!canAccessRoute(role, pathname)) {
    return <Navigate to="/dashboard" replace />;
  }

  return (
    // Viewport-height shell: only <main> scrolls, so the top bar stays pinned. dvh tracks the visible
    // viewport on mobile browsers (100vh overshoots behind the URL bar and lets the whole shell shift).
    <div className="flex h-screen supports-[height:100dvh]:h-dvh w-full overflow-hidden bg-canvas" data-purpose="main-layout-container">
      {/* Left sidebar — drawer below md */}
      <aside
        className={`bg-white border-r border-slate-200/80 flex-col justify-between shrink-0 shadow-[2px_0_12px_rgba(0,0,0,0.02)] z-50 w-56 ${
          navOpen ? 'flex fixed inset-y-0 left-0' : 'hidden md:flex'
        }`}
        data-purpose="left-navigation-sidebar"
      >
        <SideNavContent onNavigate={() => setNavOpen(false)} />
      </aside>
      {navOpen && (
        <button
          aria-label="Close navigation"
          className="fixed inset-0 bg-slate-900/30 z-[45] md:hidden"
          onClick={() => setNavOpen(false)}
        />
      )}

      {/* Main content area */}
      <div className="flex-1 flex flex-col min-w-0 overflow-hidden" data-purpose="central-workspace">
        {/* Top application bar */}
        {/* Same metrics as the landing/portal header: px-4/6/8 gutters, 70px tall, vertically centred */}
        {/* backdrop-blur makes the header its own stacking context, so its z-index (not the dropdown's)
            decides what the header panels (notifications, help) can overlap: above the right rail and page
            dropdowns (≤z-30), below the mobile nav drawer and modals. `relative` anchors the panel on phones. */}
        <header className="relative min-h-[70px] bg-white/80 backdrop-blur-md border-b border-slate-200/80 px-4 sm:px-6 lg:px-8 py-3 flex items-center justify-between gap-3 shrink-0 z-40">
          <div className="flex items-center gap-3 md:gap-6 min-w-0">
            <button
              type="button"
              aria-label="Open navigation"
              className="md:hidden w-11 h-11 rounded-lg text-slate-600 hover:bg-slate-100 flex items-center justify-center"
              onClick={() => setNavOpen(true)}
            >
              <svg className="w-5 h-5" fill="none" stroke="currentColor" viewBox="0 0 24 24">
                <path d="M4 6h16M4 12h16M4 18h16" strokeLinecap="round" strokeWidth="2" />
              </svg>
            </button>
            {/* Same text size as the landing page header (15.6px, all breakpoints) */}
            <nav aria-label="Breadcrumb" className="flex items-center gap-2 min-w-0 text-[15.6px] font-medium text-slate-400">
              <Link className="hover:text-slate-600 transition hidden sm:inline shrink-0" to="/dashboard">
                Dashboard
              </Link>
              <IconChevronRight className="w-[18px] h-[18px] text-slate-300 hidden sm:block shrink-0" />
              <span className="text-slate-800 font-semibold truncate">{title}</span>
            </nav>
          </div>
          {/* Utility action controls. sm+: positioning context for the header panels, so their
              right edge lines up with the last control (the help button). */}
          <div className="flex items-center gap-2 md:gap-4 shrink-0 sm:relative">
            <NotificationsMenu pathname={pathname} />
            <HelpMenu pathname={pathname} />
          </div>
        </header>

        {/* Offline indicator (policy: the browser lost the Pi — the Pi keeps
            working; queued changes sync when the connection returns). */}
        {!online && (
          <div
            role="status"
            className="flex items-center gap-2 px-4 py-1 bg-rose-50 border-b border-rose-200 text-[11px] font-semibold text-rose-800"
          >
            <span className="material-symbols-outlined text-[14px]">cloud_off</span>
            <span>
              Offline — changes are saved on this device and sync automatically when the connection to PeekSee
              returns.
            </span>
          </div>
        )}

        {/* PWA update prompt */}
        {updateReady && (
          <div role="status" className="flex items-center justify-between gap-3 px-4 py-1.5 bg-sky-50 border-b border-sky-200 text-[11px] font-semibold text-sky-900">
            <span>A new version of PeekSee is ready.</span>
            <button
              type="button"
              onClick={() => {
                applyPendingUpdate();
                setUpdateReady(false);
              }}
              className="px-2.5 py-1 rounded-full bg-[#185699] text-white text-[10px] font-bold leading-none"
            >
              Reload now
            </button>
          </div>
        )}

        {/* Content workspace + pending appointment rail (rail hidden below xl) */}
        <div className="flex-1 flex min-w-0 overflow-hidden">
          <main className="flex-1 overflow-y-auto p-4 md:p-8">{children}</main>
          {/* Right rail: Phase 3 appointment queue; structural placeholder */}
          <aside
            className="hidden xl:flex bg-slate-50/60 border-l border-slate-200/80 flex-col shrink-0 h-full overflow-hidden w-56"
            data-purpose="pending-appointment-sidebar"
          >
            <RailProfile />
            <div className="bg-white border-b border-slate-200/80 p-3 flex items-center justify-between">
              <div className="flex items-center gap-2 min-w-0">
                <h2 className="text-xs font-semibold text-slate-800 tracking-tight truncate" style={{ fontSize: 13 }}>
                  Appointments
                </h2>
              </div>
              <div className="w-6 h-6 rounded-md bg-slate-100/80 text-slate-500 flex items-center justify-center shrink-0" title="Intake Queue">
                <IconActivityLogs className="w-3.5 h-3.5" />
              </div>
            </div>
            <div className="flex-1 overflow-y-auto p-2">
              <p className="text-[11px] text-slate-400 text-center mt-6 px-3">
                No pending appointments — the screening queue arrives in Phase 2/3.
              </p>
            </div>
            <div className="p-2.5 border-t border-slate-200/80 bg-white shrink-0 space-y-1.5">
              <Link
                to="/patients/new"
                className="w-full inline-flex items-center justify-center gap-1.5 px-3 py-2 text-xs font-medium border border-[#185699]/35 bg-white hover:bg-sky-50 text-[#185699] transition leading-none rounded-full touch-target"
              >
                <span>Add Walk-in</span>
                <svg className="w-3.5 h-3.5" fill="none" stroke="currentColor" viewBox="0 0 24 24">
                  <path d="M12 4v16m8-8H4" strokeLinecap="round" strokeLinejoin="round" strokeWidth="2" />
                </svg>
              </Link>
              <Link
                to="/appointments"
                className="w-full inline-flex items-center justify-center gap-1.5 px-3 py-2 text-xs font-medium text-white shadow-sm hover:opacity-95 transition leading-none rounded-full touch-target bg-[#185699]"
              >
                <span>View Schedule</span>
                <svg className="w-3.5 h-3.5 text-white" fill="none" stroke="currentColor" viewBox="0 0 24 24">
                  <path d="M14 5l7 7m0 0l-7 7m7-7H3" strokeLinecap="round" strokeLinejoin="round" strokeWidth="1.8" />
                </svg>
              </Link>
            </div>
          </aside>
        </div>
      </div>
    </div>
  );
}
