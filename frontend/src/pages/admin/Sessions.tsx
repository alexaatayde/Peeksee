import { useCallback, useEffect, useState } from 'react';
import { IcMonitor, IcSessions } from '../../components/admin/icons';
import {
  Badge,
  DataTable,
  formatAgo,
  formatSince,
  initialsOf,
  Modal,
  Note,
  PageTop,
  PanelHeader,
  PORTAL_LABELS,
  roleLabel,
  TableRow,
} from '../../components/admin/ui';
import { ApiError, api, get, post } from '../../lib/api';
import type { AdminSession } from '../../lib/types';

const COLUMNS = '1.5fr 1fr 1.6fr .9fr .9fr 130px';
const REFRESH_MS = 30_000;

/** SuperAdmin Sessions (screens/Sessions.html): who is signed in, where; end sessions. */
export function Sessions() {
  const [rows, setRows] = useState<AdminSession[] | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState<number | 'all' | null>(null);
  const [confirmAll, setConfirmAll] = useState(false);
  const [notice, setNotice] = useState<string | null>(null);

  const load = useCallback(async () => {
    try {
      setRows((await get<{ sessions: AdminSession[] }>('/api/admin/sessions')).sessions);
      setError(null);
    } catch (err) {
      setError(err instanceof ApiError ? err.message : 'Unable to load sessions');
    }
  }, []);

  useEffect(() => {
    void load();
    const timer = setInterval(() => void load(), REFRESH_MS);
    return () => clearInterval(timer);
  }, [load]);

  async function end(s: AdminSession) {
    setBusy(s.id);
    setNotice(null);
    try {
      await api(`/api/admin/sessions/${s.id}`, { method: 'DELETE' });
      setNotice(`Ended ${s.user.fullName}'s session. Logged to Activity Logs.`);
      await load();
    } catch (err) {
      setError(err instanceof ApiError ? err.message : 'Unable to end the session');
    } finally {
      setBusy(null);
    }
  }

  async function endAll() {
    setBusy('all');
    setNotice(null);
    try {
      const res = await post<{ revoked: number }>('/api/admin/sessions/revoke-others', {});
      setConfirmAll(false);
      setNotice(`Ended ${res.revoked} session${res.revoked === 1 ? '' : 's'}. Logged to Activity Logs.`);
      await load();
    } catch (err) {
      setError(err instanceof ApiError ? err.message : 'Unable to end the sessions');
    } finally {
      setBusy(null);
    }
  }

  const others = rows?.filter((s) => !s.current).length ?? 0;

  return (
    <>
      <PageTop
        crumb="People / Sessions"
        title="Active Sessions"
        sub="Who is signed in right now, on which portal and device."
        action={
          <button className="btn2 danger" type="button" onClick={() => setConfirmAll(true)} disabled={others === 0}>
            End all except mine
          </button>
        }
      />

      {notice && (
        <Note tone="blue" role="status">
          {notice}
        </Note>
      )}
      {error && <Note role="alert">{error}</Note>}

      <section className="panel" aria-labelledby="h-ses">
        <PanelHeader id="h-ses" icon={<IcMonitor />} title="Signed-in users">
          {rows && <span className="chip">{rows.length} active</span>}
        </PanelHeader>
        <DataTable columns={COLUMNS} minWidth={900} headers={['User', 'Portal', 'Device', 'Signed in', 'Last seen', '']}>
          {!rows && !error && <p className="t2" style={{ margin: '8px 18px' }}>Loading sessions…</p>}
          {rows?.map((s) => (
            <TableRow key={s.id} columns={COLUMNS}>
              <span className="cell2">
                <span className="av sm">{initialsOf(s.user.fullName)}</span>
                <span style={{ minWidth: 0 }}>
                  <span className="t1" style={{ display: 'block' }}>
                    {s.user.fullName}
                  </span>
                  <span className="t2" style={{ display: 'block' }}>
                    {roleLabel(s.user.role)}
                  </span>
                </span>
              </span>
              <span>
                <Badge tone="neu">{s.portal ? PORTAL_LABELS[s.portal] : '—'}</Badge>
              </span>
              <span style={{ minWidth: 0 }}>
                <span style={{ display: 'block' }}>{s.device}</span>
                <span className="t2 mono" style={{ display: 'block' }}>
                  {s.ip ?? '—'}
                </span>
              </span>
              <span className="t2">{formatSince(s.signedInAt)}</span>
              <span className="t2">{s.current ? 'Now' : formatAgo(s.lastSeenAt)}</span>
              <span style={{ display: 'flex', justifyContent: 'flex-end' }}>
                {s.current ? (
                  <span className="chip">This session</span>
                ) : (
                  <button
                    className="btn2 danger"
                    type="button"
                    onClick={() => void end(s)}
                    disabled={busy !== null}
                    aria-label={`End session for ${s.user.fullName}`}
                  >
                    End
                  </button>
                )}
              </span>
            </TableRow>
          ))}
        </DataTable>
      </section>

      {confirmAll && (
        <Modal title="End all other sessions?" icon={<IcSessions />} onClose={() => setConfirmAll(false)}>
          <p style={{ margin: 0, color: '#2C4A75' }}>
            {others === 1 ? '1 other session' : `${others} other sessions`} will be signed out now, including anyone in the middle of a
            screening. Your own session stays signed in.
          </p>
          <div style={{ display: 'flex', flexWrap: 'wrap', gap: 10, justifyContent: 'flex-end' }}>
            <button className="btn2" type="button" onClick={() => setConfirmAll(false)}>
              Cancel
            </button>
            <button className="btn2 danger" type="button" onClick={() => void endAll()} disabled={busy === 'all'}>
              {busy === 'all' ? 'Ending…' : 'End all except mine'}
            </button>
          </div>
        </Modal>
      )}
    </>
  );
}
