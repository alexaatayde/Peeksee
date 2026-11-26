import { useEffect, useState } from 'react';
import { Link } from 'react-router-dom';
import { QUEUE_CHANGED_EVENT } from '../lib/offline/store';
import { refreshCounts, resumeSync, syncNow, useSyncState } from '../lib/offline/sync';
import { useConnectivity } from '../stores/connectivity';
import { Note, plural } from './admin/ui';

/** How long "All offline changes synced" stays up. */
export const SYNCED_NOTICE_MS = 6_000;

/**
 * Clinic shell sync banner (audit M3). One line, most important state first:
 *  - changes need attention (conflict / refused): persistent, links to review
 *  - session ended: sign in again; changes stay on this device
 *  - offline, with or without waiting changes
 *  - could not reach PeekSee: retrying, with "Retry now"
 *  - syncing
 *  - synced (briefly)
 * Counts only, never patient details.
 */
export function SyncStatus() {
  const online = useConnectivity((s) => s.online);
  const { phase, pending, conflicts, failed, unreadable, lastSyncedAt, lastSyncedCount } = useSyncState();
  const [now, setNow] = useState(() => Date.now());

  // A staff shell mounted: pick up the queue (and any stale session stop).
  useEffect(() => {
    resumeSync();
    const onChange = () => void refreshCounts();
    window.addEventListener(QUEUE_CHANGED_EVENT, onChange);
    return () => window.removeEventListener(QUEUE_CHANGED_EVENT, onChange);
  }, []);

  // Let the "synced" line expire.
  useEffect(() => {
    if (!lastSyncedAt) return;
    setNow(Date.now());
    const left = lastSyncedAt + SYNCED_NOTICE_MS - Date.now();
    if (left <= 0) return;
    const t = window.setTimeout(() => setNow(Date.now()), left);
    return () => window.clearTimeout(t);
  }, [lastSyncedAt]);

  const attention = conflicts + failed + unreadable;
  const lines = [];

  if (attention > 0) {
    lines.push(
      <Note key="attention" role="alert">
        <b>{plural(attention, 'offline change')} need{attention === 1 ? 's' : ''} attention.</b>{' '}
        {unreadable > 0 && conflicts + failed === 0
          ? 'They were saved before your password was reset and can\'t be opened.'
          : conflicts > 0 && failed > 0
            ? `${plural(conflicts, 'conflict')} and ${failed} that PeekSee could not apply.`
            : conflicts > 0
              ? 'The record changed on PeekSee after the offline edit.'
              : 'PeekSee could not apply them.'}{' '}
        They stay on this device until you review them.{' '}
        <Link to="/offline-changes" className="btn3" style={{ minHeight: 32, marginLeft: 8 }}>
          Review changes
        </Link>
      </Note>,
    );
  }

  if (phase === 'auth') {
    lines.push(
      <Note key="auth" role="alert">
        Your session has ended, so {pending > 0 ? plural(pending, 'offline change') : 'offline changes'} can&apos;t sync. Sign in
        again with the same account to sync them. They stay encrypted on this device until then.
      </Note>,
    );
  } else if (!online) {
    lines.push(
      <Note key="offline" role="status">
        {pending > 0
          ? `Offline: ${plural(pending, 'change')} saved on this device. They sync automatically when the connection to PeekSee returns.`
          : 'Offline: changes are saved on this device and sync automatically when the connection to PeekSee returns.'}
      </Note>,
    );
  } else if (phase === 'retrying' && pending > 0) {
    lines.push(
      <Note key="retry" role="status">
        Couldn&apos;t reach PeekSee to sync {plural(pending, 'change')}. They are safe on this device and PeekSee will try again
        automatically.{' '}
        <button type="button" className="btn3" style={{ minHeight: 32, marginLeft: 8 }} onClick={() => void syncNow()}>
          Retry now
        </button>
      </Note>,
    );
  } else if (phase === 'syncing') {
    lines.push(
      <Note key="syncing" tone="blue" role="status">
        Syncing {plural(pending, 'offline change')}…
      </Note>,
    );
  } else if (lastSyncedAt && now - lastSyncedAt < SYNCED_NOTICE_MS && pending === 0) {
    lines.push(
      <Note key="synced" tone="blue" role="status">
        {attention > 0
          ? `${plural(lastSyncedCount, 'offline change')} synced.`
          : `All offline changes synced (${plural(lastSyncedCount, 'change')}).`}
      </Note>,
    );
  }

  return <>{lines}</>;
}
