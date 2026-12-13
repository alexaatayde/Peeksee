import { useCallback, useEffect, useState, type ReactNode } from 'react';
import { Link } from 'react-router-dom';
import { ApiError, get } from '../lib/api';
import type { AppointmentListResponse, DashboardStats, PatientListResponse, UserListResponse } from '../lib/types';
import { can } from '../lib/capabilities';
import { useAuth } from '../stores/auth';
import { HeaderPanel, headerIconButtonClass, useHeaderPopover } from './HeaderPopover';
import { IconBell } from './icons';

const GROUP_LIMIT = 5;

interface NotificationItem {
  key: string;
  title: string;
  detail: string;
  to: string;
}

interface NotificationGroup {
  key: string;
  label: string;
  total: number;
  items: NotificationItem[];
  viewAll?: string;
}

/**
 * Header notifications bell. Notifications are derived from live work queues
 * (no separate notification store exists): pending access requests
 * (SuperAdmin), patients awaiting verification (Admins), pending appointment
 * requests (Secretary, P4), and screening sessions still in progress
 * (clinical roles only: a Secretary never loads screening data here). An item disappears once the
 * underlying work is done (approved, verified, finished).
 */
export function NotificationsMenu({
  pathname,
  buttonClassName,
  badgeClassName,
  icon,
}: {
  pathname: string;
  /** Optional trigger styling (the patient portal header); defaults to the shell's. */
  buttonClassName?: string;
  badgeClassName?: string;
  icon?: ReactNode;
}) {
  const role = useAuth((s) => s.user?.role);
  const subrole = useAuth((s) => s.user?.subrole);
  const [groups, setGroups] = useState<NotificationGroup[] | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [loading, setLoading] = useState(false);
  const { open, setOpen, close, rootRef, buttonRef } = useHeaderPopover(pathname);

  const load = useCallback(async () => {
    if (!role || role === 'patient') {
      setGroups([]);
      return;
    }
    setLoading(true);
    setError(null);
    try {
      const next: NotificationGroup[] = [];
      const actor = { role, subrole };
      const clinical = can(actor, 'dashboard.clinical');
      const deskRequests = role === 'healthworker' && can(actor, 'appointments.review');
      const [users, patients, stats, requests] = await Promise.all([
        role === 'superadmin' ? get<UserListResponse>('/api/users?status=pending&scope=staff') : Promise.resolve(null),
        role === 'superadmin' || role === 'admin'
          ? get<PatientListResponse>(`/api/patients?status=pending&pageSize=${GROUP_LIMIT}&sort=created`)
          : Promise.resolve(null),
        clinical ? get<DashboardStats>('/api/dashboard/stats') : Promise.resolve(null),
        deskRequests
          ? get<AppointmentListResponse>(`/api/appointments?status=pending&when=upcoming&sort=date&pageSize=${GROUP_LIMIT}`)
          : Promise.resolve(null),
      ]);
      if (users && users.total > 0) {
        next.push({
          key: 'users',
          label: 'Access requests',
          total: users.total,
          viewAll: '/admin/users?status=pending&scope=staff',
          items: users.users.slice(0, GROUP_LIMIT).map((u) => ({
            key: `user-${u.id}`,
            title: u.fullName,
            detail: `${u.role === 'admin' ? 'Admin' : u.role === 'healthworker' ? 'Healthworker' : u.role} awaiting approval`,
            to: '/admin/users?status=pending&scope=staff',
          })),
        });
      }
      if (patients && patients.total > 0) {
        next.push({
          key: 'patients',
          label: 'Patients awaiting verification',
          total: patients.total,
          items: patients.patients.map((p) => ({
            key: `patient-${p.id}`,
            title: p.full_name,
            detail: 'Identity check and Patient ID pending',
            to: `/patients/${p.id}`,
          })),
        });
      }
      if (requests && requests.total > 0) {
        next.push({
          key: 'requests',
          label: 'Pending appointment requests',
          total: requests.total,
          viewAll: '/appointments?day=all&status=pending',
          items: requests.appointments.map((a) => ({
            key: `appointment-${a.id}`,
            title: a.patientName,
            detail: `Requested ${new Date(a.scheduledAt).toLocaleString()}`,
            to: '/appointments?day=all&status=pending',
          })),
        });
      }
      const inProgress = (stats?.recentScreenings ?? []).filter((s) => s.status === 'in_progress');
      if (inProgress.length > 0) {
        next.push({
          key: 'sessions',
          label: 'Sessions in progress',
          total: stats?.activeSessions ?? inProgress.length,
          items: inProgress.slice(0, GROUP_LIMIT).map((s) => ({
            key: `screening-${s.id}`,
            title: s.patientName,
            detail: `Screening started ${new Date(s.createdAt).toLocaleString()}`,
            to: `/screenings/${s.id}`,
          })),
        });
      }
      setGroups(next);
    } catch (err) {
      setError(err instanceof ApiError ? err.message : 'Unable to load notifications');
    } finally {
      setLoading(false);
    }
  }, [role, subrole]);

  // Badge stays live across navigation; the panel refreshes each time it opens.
  useEffect(() => {
    void load();
  }, [load, pathname]);

  const count = groups?.reduce((sum, g) => sum + g.total, 0) ?? 0;

  return (
    // Static root: the panel positions against the shell's header controls. Phones: the (relative) header,
    // spanning it edge to edge. sm+: the (relative) utility-controls row, right edge flush with the help button.
    <div ref={rootRef}>
      <button
        ref={buttonRef}
        type="button"
        aria-label={count > 0 ? `Notifications (${count} pending)` : 'Notifications'}
        aria-haspopup="dialog"
        aria-expanded={open}
        aria-controls="notifications-panel"
        title="Notifications"
        onClick={() => {
          if (!open) void load();
          setOpen((v) => !v);
        }}
        className={buttonClassName ?? headerIconButtonClass(open)}
      >
        {icon ?? <IconBell />}
        {count > 0 && (
          <span
            aria-hidden="true"
            className={
              badgeClassName ??
              'absolute -top-0.5 -right-0.5 min-w-[18px] h-[18px] px-1 rounded-full bg-rose-500 text-white text-[10px] font-bold leading-[18px] text-center ring-2 ring-white'
            }
          >
            {count > 99 ? '99+' : count}
          </span>
        )}
      </button>

      {open && (
        <HeaderPanel id="notifications-panel" title="Notifications" closeLabel="Close notifications" onClose={close} busy={loading}>
          {error ? (
            <div role="alert" className="m-3 text-xs font-medium text-rose-800 bg-rose-50 border border-rose-200 rounded-xl px-3 py-2.5">
              {error}
              <button type="button" onClick={() => void load()} className="ml-2 underline font-semibold">
                Retry
              </button>
            </div>
          ) : groups === null ? (
            <div className="p-4 space-y-3" aria-label="Loading notifications">
              {[0, 1, 2].map((i) => (
                <div key={i} className="h-10 rounded-xl bg-slate-100 animate-pulse" />
              ))}
            </div>
          ) : groups.length === 0 ? (
            <div className="px-6 py-10 text-center">
              <IconBell className="w-6 h-6 mx-auto text-slate-300" />
              <p className="mt-2 text-sm font-semibold text-slate-700">You're all caught up</p>
              <p className="mt-1 text-xs text-slate-400">
                {role === 'patient'
                  ? 'Updates about your appointments and reports will appear here.'
                  : 'Access requests, patient verifications and open sessions will appear here.'}
              </p>
            </div>
          ) : (
            groups.map((group) => (
              <section key={group.key} className="py-2 border-b border-slate-100 last:border-b-0">
                <div className="flex items-center justify-between px-4 py-1">
                  <h3 className="text-[11px] font-semibold uppercase tracking-wide text-slate-400">{group.label}</h3>
                  <span className="text-[10px] font-bold text-[#123A6B] bg-pk-fill rounded-full px-2 py-0.5">{group.total}</span>
                </div>
                <ul>
                  {group.items.map((item) => (
                    <li key={item.key}>
                      <Link
                        to={item.to}
                        onClick={() => setOpen(false)}
                        className="flex items-start gap-2.5 px-4 py-2 hover:bg-slate-50 focus:outline-none focus-visible:bg-pk-fill"
                      >
                        <span className="mt-1.5 w-2 h-2 rounded-full bg-[#123A6B] shrink-0" aria-hidden="true" />
                        <span className="min-w-0">
                          <span className="block text-xs font-semibold text-slate-800 truncate">{item.title}</span>
                          <span className="block text-[11px] text-slate-500 truncate">{item.detail}</span>
                        </span>
                      </Link>
                    </li>
                  ))}
                </ul>
                {group.viewAll && group.total > group.items.length && (
                  <Link
                    to={group.viewAll}
                    onClick={() => setOpen(false)}
                    className="block px-4 pt-1 text-[11px] font-semibold text-[#123A6B] hover:underline"
                  >
                    View all {group.total}
                  </Link>
                )}
              </section>
            ))
          )}
        </HeaderPanel>
      )}
    </div>
  );
}
