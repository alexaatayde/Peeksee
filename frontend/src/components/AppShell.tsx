import { useState, type ReactNode } from 'react';
import { Link, NavLink, useNavigate } from 'react-router-dom';
import { useAuth } from '../stores/auth';
import {
  EyeMark,
  IconActivityLogs,
  IconAppointments,
  IconBell,
  IconChevronRight,
  IconDashboard,
  IconHelp,
  IconLogout,
  IconPatients,
  IconReports,
  IconSettings,
  IconUsers,
} from './icons';
import { MockModeBar } from './MockModeBar';

const NAV_ITEMS = [
  { to: '/dashboard', label: 'Dashboard', icon: IconDashboard },
  { to: '/patients', label: 'Patients', icon: IconPatients },
  { to: '/reports', label: 'Patient Reports', icon: IconReports },
  { to: '/appointments', label: 'Appointments', icon: IconAppointments },
  { to: '/activity-logs', label: 'Activity Logs', icon: IconActivityLogs },
  { to: '/settings', label: 'Settings', icon: IconSettings },
  { to: '/users', label: 'Users', icon: IconUsers, roles: ['superadmin'] as string[] | undefined },
];

const PAGE_TITLES: Record<string, string> = {
  '/dashboard': 'Dashboard',
  '/patients': 'Patients',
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
  const items = NAV_ITEMS.filter((item) => !item.roles || (user && item.roles.includes(user.role)));

  return (
    <>
      <div>
        {/* Brand Logo Header */}
        <div className="px-4 py-5 border-b border-slate-100 flex items-center gap-2.5">
          <div className="w-8 h-8 rounded-xl bg-gradient-to-tr from-sky-600 to-cyan-400 flex items-center justify-center text-white shadow-md shadow-sky-500/20 shrink-0">
            <EyeMark />
          </div>
          <div className="min-w-0 flex-1">
            <h1 className="text-base font-bold tracking-tight text-slate-900 leading-none truncate">Peeksee</h1>
            <span className="text-[9px] font-semibold uppercase text-sky-600 tracking-wider truncate block mt-0.5">
              EYE AI
            </span>
          </div>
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

/** The Stitch application shell: sidebar, top bar, right rail, canvas. */
export function AppShell({ pathname, children }: { pathname: string; children: ReactNode }) {
  const [navOpen, setNavOpen] = useState(false);
  const title = titleFor(pathname);

  return (
    <div className="flex h-screen w-full overflow-hidden bg-canvas" data-purpose="main-layout-container">
      {/* Left sidebar — drawer below md */}
      <aside
        className={`bg-white border-r border-slate-200/80 flex-col justify-between shrink-0 shadow-[2px_0_12px_rgba(0,0,0,0.02)] z-20 w-56 ${
          navOpen ? 'flex fixed inset-y-0 left-0' : 'hidden md:flex'
        }`}
        data-purpose="left-navigation-sidebar"
      >
        <SideNavContent onNavigate={() => setNavOpen(false)} />
      </aside>
      {navOpen && (
        <button
          aria-label="Close navigation"
          className="fixed inset-0 bg-slate-900/30 z-10 md:hidden"
          onClick={() => setNavOpen(false)}
        />
      )}

      {/* Main content area */}
      <div className="flex-1 flex flex-col min-w-0 overflow-hidden" data-purpose="central-workspace">
        {/* Top application bar */}
        <header className="h-16 bg-white/70 backdrop-blur-md border-b border-slate-200/80 px-4 md:px-8 flex items-center justify-between shrink-0 z-10">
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
            <nav aria-label="Breadcrumb" className="flex items-center space-x-2 text-xs font-medium text-slate-400">
              <Link className="hover:text-slate-600 transition hidden sm:inline" to="/dashboard">
                Dashboard
              </Link>
              <IconChevronRight className="w-3.5 h-3.5 text-slate-300 hidden sm:block" />
              <span className="text-slate-800 font-semibold truncate">{title}</span>
            </nav>
          </div>
          {/* Utility action controls */}
          <div className="flex items-center gap-2 md:gap-4 shrink-0">
            <button
              aria-label="Notifications (not available yet)"
              type="button"
              disabled
              title="Notifications arrive in Phase 4"
              className="w-9 h-9 md:w-11 md:h-11 rounded-full text-slate-500 border border-slate-200/60 flex items-center justify-center cursor-not-allowed opacity-70"
            >
              <IconBell />
            </button>
            <button
              aria-label="Help & Support"
              type="button"
              disabled
              title="Help arrives in Phase 4"
              className="hidden sm:flex w-9 h-9 md:w-11 md:h-11 rounded-full text-slate-500 border border-slate-200/60 items-center justify-center cursor-not-allowed opacity-70"
            >
              <IconHelp />
            </button>
          </div>
        </header>

        <MockModeBar />

        {/* Content workspace + pending appointment rail (rail hidden below xl) */}
        <div className="flex-1 flex min-w-0 overflow-hidden">
          <main className="flex-1 overflow-y-auto p-4 md:p-8">{children}</main>
          {/* Right rail: Phase 3 appointment queue; structural placeholder */}
          <aside
            className="hidden xl:flex bg-slate-50/60 border-l border-slate-200/80 flex-col shrink-0 z-10 h-full overflow-hidden w-56"
            data-purpose="pending-appointment-sidebar"
          >
            <div className="bg-white border-b border-slate-200/80 p-3">
              <div className="flex items-center gap-2 min-w-0">
                <h2 className="text-xs font-semibold text-slate-800 tracking-tight truncate" style={{ fontSize: 13 }}>
                  Appointments
                </h2>
              </div>
            </div>
            <div className="flex-1 overflow-y-auto p-2">
              <p className="text-[11px] text-slate-400 text-center mt-6 px-3">
                No pending appointments — the screening queue arrives in Phase 2/3.
              </p>
            </div>
            <div className="p-2.5 border-t border-slate-200/80 bg-white shrink-0">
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
