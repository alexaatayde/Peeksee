import { useCallback, useEffect, useRef, useState } from 'react';
import { IconClose, IconDevices } from '../../components/patient/icons';
import { Modal } from '../../components/patient/Modal';
import { SettingsHeading } from '../../components/patient/SettingsHeading';
import {
  DarkButton,
  EmptyState,
  ErrorBanner,
  IconCircle,
  LightButton,
  LoadError,
  Panel,
  PanelHeader,
  RoundButton,
  Skeleton,
  SuccessBanner,
} from '../../components/patient/ui';
import { ApiError } from '../../lib/api';
import { listSessions, revokeOtherSessions, revokeSession } from '../../lib/patientApi';
import { formatRelative, formatShortDate } from '../../lib/patientFormat';
import type { Session } from '../../lib/patientTypes';

/**
 * Settings → Devices (audit M2). The server lists only sessions that can
 * still be used (not revoked, not expired), this device first. The list is
 * re-read when the page regains focus, every minute while visible, and when
 * the next session reaches its expiry, so an expired or ended session never
 * stays on screen as signed in.
 */

/** How often the list is re-read while the page is visible. */
export const DEVICES_REFRESH_MS = 60_000;

/** "Chrome on Windows"; a neutral label when the browser did not say. */
export function deviceLabel(s: Pick<Session, 'browser' | 'os'>): string {
  if (s.browser && s.os) return `${s.browser} on ${s.os}`;
  return s.browser ?? s.os ?? 'Unknown device';
}

function activity(s: Session): string {
  if (s.current) return 'Active now';
  const rel = formatRelative(new Date(s.lastActiveAt));
  return rel === 'now' ? 'Last active just now' : `Last active ${rel}`;
}

type Confirm = { kind: 'one'; session: Session } | { kind: 'others' };

function DeviceRow({ session, onSignOut }: { session: Session; onSignOut: (s: Session) => void }) {
  const label = deviceLabel(session);
  return (
    <li className="flex flex-wrap items-center gap-4 py-4 px-[18px] bg-white border border-pk-border rounded-pk-card">
      <span className="w-[52px] h-[52px] rounded-full bg-pk-fill flex items-center justify-center text-pk-ink flex-none" aria-hidden="true">
        <IconDevices size={24} width={1.8} />
      </span>
      <div className="flex-[1_1_220px] min-w-0">
        <div className="text-base font-medium break-words">{label}</div>
        <div className="text-sm text-pk-muted mt-0.5 tabular-nums">
          {activity(session)} · Signed in {formatShortDate(new Date(session.signedInAt))}
        </div>
      </div>
      {session.current ? (
        <span className="inline-flex items-center gap-1.5 min-h-[28px] px-[11px] rounded-full text-xs font-medium bg-[var(--pk-st-completed-bg)] text-[var(--pk-st-completed-fg)] before:content-[''] before:w-1.5 before:h-1.5 before:rounded-full before:bg-current">
          This device
        </span>
      ) : (
        <LightButton onClick={() => onSignOut(session)} className="min-h-[44px] px-5 text-sm" aria-label={`Sign out ${label}`}>
          Sign out
        </LightButton>
      )}
    </li>
  );
}

export function SettingsDevices() {
  const [sessions, setSessions] = useState<Session[] | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [confirm, setConfirm] = useState<Confirm | null>(null);
  const [busy, setBusy] = useState(false);
  const [actionError, setActionError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const loadSeq = useRef(0);

  /** Reads the list. A background refresh keeps the current list on failure. */
  const load = useCallback(async (background = false) => {
    const seq = ++loadSeq.current;
    if (!background) setError(null);
    try {
      const next = await listSessions();
      if (seq === loadSeq.current) {
        setSessions(next);
        setError(null);
      }
    } catch (e) {
      if (seq !== loadSeq.current || background) return;
      setError(e instanceof ApiError ? e.message : 'Unable to load your devices.');
    }
  }, []);

  useEffect(() => {
    void load();
  }, [load]);

  // Stay current while the page is open: on focus / tab return, and every minute while visible.
  useEffect(() => {
    const refresh = () => {
      if (document.visibilityState === 'visible') void load(true);
    };
    window.addEventListener('focus', refresh);
    document.addEventListener('visibilitychange', refresh);
    const timer = window.setInterval(refresh, DEVICES_REFRESH_MS);
    return () => {
      window.removeEventListener('focus', refresh);
      document.removeEventListener('visibilitychange', refresh);
      window.clearInterval(timer);
    };
  }, [load]);

  // Re-read when the next listed session reaches its expiry.
  useEffect(() => {
    if (!sessions?.length) return;
    const next = Math.min(...sessions.map((s) => Date.parse(s.expiresAt)).filter(Number.isFinite));
    if (!Number.isFinite(next)) return;
    const delay = Math.max(0, next - Date.now()) + 1000;
    if (delay > 2 ** 31 - 1) return; // beyond setTimeout's range; the minute refresh covers it
    const timer = window.setTimeout(() => void load(true), delay);
    return () => window.clearTimeout(timer);
  }, [sessions, load]);

  const others = sessions?.filter((s) => !s.current) ?? [];

  const openConfirm = (c: Confirm) => {
    setActionError(null);
    setNotice(null);
    setConfirm(c);
  };

  async function confirmSignOut() {
    if (!confirm) return;
    setBusy(true);
    setActionError(null);
    try {
      if (confirm.kind === 'one') await revokeSession(confirm.session.id);
      else await revokeOtherSessions();
      setNotice(confirm.kind === 'one' ? `${deviceLabel(confirm.session)} has been signed out.` : 'All other devices have been signed out.');
      setConfirm(null);
      await load(true);
    } catch (e) {
      if (confirm.kind === 'one' && e instanceof ApiError && e.status === 404) {
        // Already ended (expired or signed out elsewhere): show the fresh list, not a success.
        setConfirm(null);
        setNotice('That device was no longer signed in.');
        await load(true);
      } else {
        setActionError(e instanceof ApiError ? e.message : 'Unable to sign out. Try again.');
      }
    } finally {
      setBusy(false);
    }
  }

  const closeConfirm = () => !busy && setConfirm(null);

  return (
    <>
      <SettingsHeading active="devices" />
      <main className="max-w-[1100px]">
        <Panel aria-labelledby="md">
          <PanelHeader
            className="mb-[18px]"
            icon={
              <IconCircle>
                <IconDevices />
              </IconCircle>
            }
            title="Manage Devices"
            titleId="md"
            subtitle="Devices currently signed in to your Peeksee account."
            right={
              others.length > 1 ? (
                <LightButton onClick={() => openConfirm({ kind: 'others' })} className="min-h-[44px] px-5 text-sm">
                  Sign out all other devices
                </LightButton>
              ) : undefined
            }
          />
          {notice && <SuccessBanner className="mb-3.5 px-4 py-3 rounded-pk-row">{notice}</SuccessBanner>}
          {error ? (
            <LoadError message={error} onRetry={() => void load()} />
          ) : sessions === null ? (
            <div role="status" aria-label="Loading your devices" className="flex flex-col gap-3">
              <Skeleton className="h-[86px] rounded-pk-card" />
              <Skeleton className="h-[86px] rounded-pk-card" />
            </div>
          ) : sessions.length === 0 ? (
            <EmptyState>No devices are signed in.</EmptyState>
          ) : (
            <>
              <ul className="m-0 p-0 list-none flex flex-col gap-3" aria-label="Signed-in devices">
                {sessions.map((s) => (
                  <DeviceRow key={s.id} session={s} onSignOut={(session) => openConfirm({ kind: 'one', session })} />
                ))}
              </ul>
              {others.length === 0 && <EmptyState>No other devices are signed in.</EmptyState>}
              <p className="m-0 mt-3.5 text-[13px] text-pk-muted">
                Device names come from each browser and may not be exact. If you don&apos;t recognise a device, sign it out and change
                your password.
              </p>
            </>
          )}
        </Panel>
      </main>

      {confirm && (
        <Modal
          label={confirm.kind === 'one' ? 'Sign out device' : 'Sign out all other devices'}
          role="alertdialog"
          onClose={closeConfirm}
          className="max-w-[440px] pt-8 px-7 pb-7"
        >
          <div className="absolute top-3.5 right-3.5">
            <RoundButton label="Close" onClick={closeConfirm}>
              <IconClose />
            </RoundButton>
          </div>
          <p className="m-0 mb-3 text-xl font-medium tracking-[-0.01em] leading-[1.3]">
            {confirm.kind === 'one' ? `Sign out ${deviceLabel(confirm.session)}?` : 'Sign out all other devices?'}
          </p>
          <p className="m-0 mb-5 text-sm leading-[1.6] text-pk-text2">
            {confirm.kind === 'one'
              ? 'That device will need your password to sign in again. This device stays signed in.'
              : `${others.length} other devices will need your password to sign in again. This device stays signed in.`}
          </p>
          {actionError && <ErrorBanner className="mb-4 px-4 py-3 rounded-pk-row">{actionError}</ErrorBanner>}
          <div className="flex flex-wrap gap-3">
            <DarkButton onClick={() => void confirmSignOut()} disabled={busy} aria-busy={busy || undefined}>
              {busy ? 'Signing out…' : 'Sign out'}
            </DarkButton>
            <LightButton onClick={closeConfirm} disabled={busy}>
              Cancel
            </LightButton>
          </div>
        </Modal>
      )}
    </>
  );
}
