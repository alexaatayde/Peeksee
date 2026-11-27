import type { ReactNode } from 'react';
import { Link, useLocation, useNavigate } from 'react-router-dom';
import logo from '../../assets/patient/peeksee-logo.png';
import { useAuth } from '../../stores/auth';
import { useHeaderPopover } from '../HeaderPopover';
import { HelpMenu } from '../HelpMenu';
import { NotificationsMenu } from '../NotificationsMenu';
import {
  IconBell,
  IconCalendarFilled,
  IconCalendarPlusFilled,
  IconChevronDown,
  IconHelpCircle,
  IconHomeFilled,
  IconReportFilled,
  IconSliders,
} from './icons';
import { Avatar } from './ui';

const cx = (...parts: (string | false | null | undefined)[]) => parts.filter(Boolean).join(' ');

/** Pill item: 44px, 15px; active = white pill, 600, leading icon. */
export const PILL_ITEM =
  'inline-flex items-center justify-center gap-2 min-h-[44px] px-5 rounded-full border text-[15px] whitespace-nowrap no-underline cursor-pointer';
export const PILL_ON = 'bg-white border-pk-border-active text-pk-ink font-semibold shadow-[0_1px_2px_rgba(11,37,69,.05)]';
export const PILL_OFF = 'bg-transparent border-transparent text-pk-nav font-normal hover:text-pk-ink hover:bg-pk-hover';
export const PILL_TRACK = 'flex gap-0.5 p-1 border border-pk-border rounded-full bg-pk-track overflow-x-auto max-w-full';

const NAV: { to: string; label: string; icon: ReactNode; match: (path: string) => boolean }[] = [
  { to: '/patient', label: 'Dashboard', icon: <IconHomeFilled />, match: (p) => p === '/patient' || p === '/patient/' },
  {
    to: '/patient/reports',
    label: 'My Reports',
    icon: <IconReportFilled />,
    match: (p) => p.startsWith('/patient/reports'),
  },
  {
    to: '/patient/appointments',
    label: 'My Appointments',
    icon: <IconCalendarFilled />,
    match: (p) => p === '/patient/appointments' || p === '/patient/appointments/',
  },
  {
    to: '/patient/appointments/book',
    label: 'Book Appointment',
    icon: <IconCalendarPlusFilled />,
    match: (p) => p.startsWith('/patient/appointments/book'),
  },
  {
    to: '/patient/settings',
    label: 'Settings',
    icon: <IconSliders />,
    match: (p) => p.startsWith('/patient/settings'),
  },
];

function PillNav() {
  const { pathname } = useLocation();
  return (
    <nav aria-label="Main" className={cx(PILL_TRACK, 'mx-auto')}>
      {NAV.map((item) => {
        const active = item.match(pathname);
        return (
          <Link
            key={item.to}
            to={item.to}
            aria-current={active ? 'page' : undefined}
            className={cx(PILL_ITEM, active ? PILL_ON : PILL_OFF)}
          >
            {active && item.icon}
            {item.label}
          </Link>
        );
      })}
    </nav>
  );
}

function ProfileMenu() {
  const { pathname } = useLocation();
  const navigate = useNavigate();
  const user = useAuth((s) => s.user);
  const logout = useAuth((s) => s.logout);
  const { open, setOpen, rootRef, buttonRef } = useHeaderPopover(pathname);
  const name = user?.fullName ?? '';

  return (
    <div ref={rootRef} className="relative">
      <button
        ref={buttonRef}
        type="button"
        aria-expanded={open}
        aria-haspopup="true"
        onClick={() => setOpen((v) => !v)}
        className="flex items-center gap-3 min-h-[52px] py-1 pl-1 pr-3 border-0 bg-transparent cursor-pointer rounded-full text-left text-pk-ink hover:bg-pk-tint"
      >
        <Avatar name={name} />
        <span>
          <span className="block text-[15px] font-medium leading-[1.25]">{name}</span>
          <span className="block text-[13px] text-pk-muted leading-[1.3]">Patient</span>
        </span>
        <IconChevronDown />
      </button>
      {open && (
        <div className="absolute right-0 top-[60px] min-w-[200px] z-30 bg-white border border-pk-border rounded-[18px] shadow-pk-menu p-1.5 flex flex-col">
          <Link
            to="/patient/settings"
            onClick={() => setOpen(false)}
            className="block text-left px-3.5 py-3 rounded-xl text-[15px] text-pk-ink no-underline hover:bg-pk-fill"
          >
            Profile
          </Link>
          <button
            type="button"
            onClick={() => void logout().then(() => navigate('/login/patient'))}
            className="block text-left px-3.5 py-3 border-0 rounded-xl bg-transparent text-[15px] text-pk-ink cursor-pointer hover:bg-pk-fill"
          >
            Log out
          </button>
        </div>
      )}
    </div>
  );
}

/** Trigger styling for the shared header menus (48px round, white, 1px border). */
const TOOL_BUTTON =
  'relative w-12 h-12 rounded-full border border-pk-border-ctrl bg-white text-pk-ink inline-flex items-center justify-center cursor-pointer flex-none hover:bg-pk-fill';
const TOOL_BADGE =
  'absolute top-1.5 right-1.5 min-w-[18px] h-[18px] px-1 rounded-[9px] bg-pk-accent text-pk-ink text-[10px] font-bold flex items-center justify-center border-2 border-white';

/** Logo · PillNav · notifications, help, profile (HANDOFF §3). */
export function AppHeader() {
  const { pathname } = useLocation();
  return (
    // `relative` anchors the shared menu panels on phones; sm+ they anchor to the tools row.
    <header className="relative flex flex-wrap items-center gap-x-6 gap-y-4 pt-6 pb-1">
      <Link to="/patient" className="block flex-none">
        <img src={logo} alt="Peeksee" className="h-7 w-auto block" />
      </Link>
      <PillNav />
      <div className="flex items-center gap-2.5 sm:relative">
        <NotificationsMenu
          pathname={pathname}
          buttonClassName={TOOL_BUTTON}
          badgeClassName={TOOL_BADGE}
          icon={<IconBell size={20} />}
        />
        <HelpMenu
          pathname={pathname}
          className="block"
          label="How to use Peeksee"
          buttonClassName={TOOL_BUTTON}
          icon={<IconHelpCircle size={20} />}
        />
        <ProfileMenu />
      </div>
    </header>
  );
}
