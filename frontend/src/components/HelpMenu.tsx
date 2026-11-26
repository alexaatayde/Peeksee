import type { ReactNode } from 'react';
import { useAuth } from '../stores/auth';
import { HeaderPanel, headerIconButtonClass, useHeaderPopover } from './HeaderPopover';
import { IconHelp } from './icons';

const OPERATOR_ROLES = ['superadmin', 'admin', 'healthworker'];

const SECTIONS: { title: string; body: string; roles?: string[] }[] = [
  {
    title: 'Dashboard',
    body: 'Your upcoming appointments and latest screenings at a glance. Book an Appointment starts a new booking.',
    roles: ['patient'],
  },
  {
    title: 'My Reports',
    body: 'Your screening results, newest first. Open one to preview the report and download it as a PDF. Screenings still being reviewed show Pending Results.',
    roles: ['patient'],
  },
  {
    title: 'Appointments',
    body: 'Book a date and time, then track your bookings. Pending and Confirmed appointments can be cancelled from View details.',
    roles: ['patient'],
  },
  {
    title: 'Settings',
    body: 'Update your name, email, phone and password, and see the devices signed in to your account.',
    roles: ['patient'],
  },
  {
    title: 'Dashboard',
    roles: OPERATOR_ROLES,
    body: 'Live totals for patients, active sessions and today’s screenings, with trend chips comparing the last 7 days to the week before. Charts break patients down by age and monthly registrations; the calendar shows screening activity per day.',
  },
  {
    title: 'Verifying patients',
    body: 'Pending patients need an identity check before a Patient ID is issued. Open them from the notifications bell to work the queue.',
    roles: ['superadmin', 'admin'],
  },
  {
    title: 'Screening sessions',
    body: 'A session walks through Preparation, Alignment, Capture, Processing and Result. The Screening Report can be generated and downloaded from the result screen.',
    roles: OPERATOR_ROLES,
  },
  {
    title: 'Users',
    body: 'Approve or reject access requests from Admins and Healthworkers, and create new accounts.',
    roles: ['superadmin'],
  },
  {
    title: 'Notifications',
    body: 'The bell lists work waiting on you — access requests, patients awaiting verification and sessions still in progress. Items clear once the work is done.',
    roles: OPERATOR_ROLES,
  },
  {
    title: 'Navigation',
    body: 'Use the left sidebar (the ☰ menu on small screens) to move between sections. The breadcrumb at the top always links back to the Dashboard. Settings holds your profile and password.',
    roles: OPERATOR_ROLES,
  },
];

/**
 * Header help button and its popover explaining the main features and navigation.
 * Shares the notifications panel's chrome, anchoring and dismissal (see HeaderPopover).
 */
export function HelpMenu({
  pathname,
  className = 'hidden sm:block',
  label = 'Help & Support',
  buttonClassName,
  icon,
}: {
  pathname: string;
  /** Optional overrides for the patient portal header; defaults are the shell's. */
  className?: string;
  label?: string;
  buttonClassName?: string;
  icon?: ReactNode;
}) {
  const role = useAuth((s) => s.user?.role);
  const { open, setOpen, close, rootRef, buttonRef } = useHeaderPopover(pathname);

  const sections = SECTIONS.filter((s) => !s.roles || (role && s.roles.includes(role)));

  return (
    // Static root, like NotificationsMenu: the panel positions against the (relative) utility-controls row.
    // Phones have no help button (the nav drawer covers it).
    <div ref={rootRef} className={className}>
      <button
        ref={buttonRef}
        type="button"
        aria-label={label}
        aria-haspopup="dialog"
        aria-expanded={open}
        aria-controls="help-panel"
        title={label}
        onClick={() => setOpen((v) => !v)}
        className={buttonClassName ?? headerIconButtonClass(open)}
      >
        {icon ?? <IconHelp />}
      </button>

      {open && (
        <HeaderPanel
          id="help-panel"
          title={label}
          closeLabel="Close help"
          onClose={close}
          focusClose
          footer={
            <button
              type="button"
              onClick={close}
              className="px-4 py-2 rounded-full bg-[#123A6B] text-white text-xs font-semibold hover:opacity-95 focus:outline-none focus-visible:ring-2 focus-visible:ring-offset-2 focus-visible:ring-[#123A6B]/50"
            >
              Got it
            </button>
          }
        >
          <div className="px-4 py-3 space-y-3">
            {sections.map((s) => (
              <section key={s.title}>
                <h3 className="text-xs font-semibold text-slate-800">{s.title}</h3>
                <p className="mt-0.5 text-[11px] leading-relaxed text-slate-500">{s.body}</p>
              </section>
            ))}
          </div>
        </HeaderPanel>
      )}
    </div>
  );
}
