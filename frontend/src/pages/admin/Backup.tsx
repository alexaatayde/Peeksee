import { useCallback, useEffect, useState } from 'react';
import { IcClock, IcList, IcStorage, IcWarn } from '../../components/admin/icons';
import { Badge, DataTable, formatBytes, formatDateTime, Modal, Note, PageTop, PanelHeader, SwitchRow, TableRow } from '../../components/admin/ui';
import { ApiError, api, get, post } from '../../lib/api';
import type { BackupOverview, BackupSummary } from '../../lib/types';
import { useAuth } from '../../stores/auth';

const COLUMNS = '1.4fr 1fr .8fr .9fr 220px';
const TYPE_LABEL: Record<BackupSummary['type'], string> = { manual: 'Manual', automatic: 'Automatic', 'pre-restore': 'Before restore' };

function contentsLabel(c: BackupSummary['contents']): string {
  return ['Database', c.images && 'images', c.reports && 'PDFs'].filter(Boolean).join(' · ');
}

const checkbox = { display: 'flex', alignItems: 'center', gap: 10, minHeight: 40, fontSize: 15 } as const;

function triggerDownload(id: string) {
  const a = document.createElement('a');
  a.href = `/api/system/backups/${id}/download`;
  a.download = `${id}.tar`;
  document.body.appendChild(a);
  a.click();
  a.remove();
}

/** Typed-confirmation restore: re-verifies first, then stages the restore and waits for the restart. */
function RestoreModal({ backup, onClose, onStaged }: { backup: BackupSummary; onClose: () => void; onStaged: (restarting: boolean) => void }) {
  const [checked, setChecked] = useState<BackupSummary | null>(null);
  const [checking, setChecking] = useState(true);
  const [confirm, setConfirm] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    post<{ backup: BackupSummary }>(`/api/system/backups/${backup.id}/verify`, {})
      .then((r) => setChecked(r.backup))
      .catch((err: unknown) => setError(err instanceof ApiError ? err.message : 'Verification failed'))
      .finally(() => setChecking(false));
  }, [backup.id]);

  async function restore() {
    setBusy(true);
    setError(null);
    try {
      const r = await post<{ restarting: boolean }>(`/api/system/backups/${backup.id}/restore`, { confirm });
      onStaged(r.restarting);
    } catch (err) {
      setError(err instanceof ApiError ? err.message : 'The restore could not be started');
      setBusy(false);
    }
  }

  const ok = checked?.verification.ok === true;
  return (
    <Modal title="Restore this backup?" icon={<IcWarn />} onClose={busy ? () => undefined : onClose}>
      <div className="cell2" style={{ padding: '14px 16px', borderRadius: 18, background: '#F0F5FB' }}>
        <span style={{ minWidth: 0, flex: 1 }}>
          <span className="t1" style={{ display: 'block' }}>
            {formatDateTime(backup.createdAt)} · {TYPE_LABEL[backup.type]}
          </span>
          <span className="t2" style={{ display: 'block' }}>
            {contentsLabel(backup.contents)} · {formatBytes(backup.totalBytes)}
            {backup.rowCounts.patients !== undefined && ` · ${backup.rowCounts.patients} patients, ${backup.rowCounts.screenings ?? 0} screenings`}
          </span>
        </span>
      </div>

      {checking && <p className="t2" style={{ margin: 0 }}>Checking the backup…</p>}
      {checked && (
        <div>
          {checked.verification.checks.map((c) => (
            <div key={c.name} className="kv">
              <span>{c.name}</span>
              <span>
                <Badge tone={c.ok ? 'on' : 'off'}>{c.ok ? 'OK' : (c.detail ?? 'Failed')}</Badge>
              </span>
            </div>
          ))}
        </div>
      )}

      {ok && (
        <>
          <Note>
            Restoring replaces <b>all current data</b> with this backup and signs everyone out. A safety backup of the current data is taken first,
            and the previous data is kept on the unit in case the restore has to be undone. PeekSee restarts to finish.
          </Note>
          <div className="fld">
            <label htmlFor="r-confirm">Type RESTORE to confirm</label>
            <input className="inp mono" id="r-confirm" autoComplete="off" value={confirm} onChange={(e) => setConfirm(e.target.value)} />
          </div>
        </>
      )}
      {checked && !ok && <Note role="alert">This backup failed verification and can't be restored.</Note>}
      {error && <Note role="alert">{error}</Note>}

      <div style={{ display: 'flex', flexWrap: 'wrap', gap: 10, justifyContent: 'flex-end' }}>
        <button className="btn2" type="button" onClick={onClose} disabled={busy}>
          Cancel
        </button>
        <button className="btn2 danger" type="button" onClick={() => void restore()} disabled={!ok || confirm !== 'RESTORE' || busy}>
          {busy ? 'Preparing restore…' : 'Restore'}
        </button>
      </div>
    </Modal>
  );
}

/** SuperAdmin Backup & Restore (screens/Backup.html). */
export function Backup() {
  const [data, setData] = useState<BackupOverview | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [images, setImages] = useState(true);
  const [reports, setReports] = useState(true);
  const [destination, setDestination] = useState<'unit' | 'download'>('unit');
  const [running, setRunning] = useState(false);
  const [msg, setMsg] = useState<{ tone: 'blue' | 'orange'; text: string } | null>(null);
  const [scheduleMsg, setScheduleMsg] = useState<string | null>(null);
  const [restoring, setRestoring] = useState<BackupSummary | null>(null);
  const [staged, setStaged] = useState<{ restarting: boolean } | null>(null);
  const logout = useAuth((s) => s.logout);

  const load = useCallback(async () => {
    try {
      setData(await get<BackupOverview>('/api/system/backups'));
      setError(null);
    } catch (err) {
      setError(err instanceof ApiError ? err.message : 'Unable to load backups');
    }
  }, []);

  useEffect(() => {
    void load();
  }, [load]);

  // After a restore is staged the backend restarts; wait for it, then sign in again.
  useEffect(() => {
    if (!staged?.restarting) return;
    let sawDown = false;
    const timer = setInterval(() => {
      fetch('/api/health', { cache: 'no-store' })
        .then((r) => {
          if (!r.ok) return;
          if (sawDown) {
            clearInterval(timer);
            void logout();
          }
        })
        .catch(() => {
          sawDown = true;
        });
    }, 2000);
    return () => clearInterval(timer);
  }, [staged, logout]);

  async function backUp() {
    setRunning(true);
    setMsg(null);
    try {
      const res = await post<{ backup: BackupSummary } & BackupOverview>('/api/system/backups', { images, reports });
      setData(res);
      setMsg({ tone: 'blue', text: `Backup created and verified (${formatBytes(res.backup.totalBytes)}).${destination === 'download' ? ' Your download is starting.' : ''}` });
      if (destination === 'download') triggerDownload(res.backup.id);
    } catch (err) {
      setMsg({ tone: 'orange', text: err instanceof ApiError ? err.message : 'The backup failed' });
    } finally {
      setRunning(false);
    }
  }

  async function saveSchedule(next: BackupOverview['schedule']) {
    setScheduleMsg(null);
    try {
      setData(await api<BackupOverview>('/api/system/backups/schedule', { method: 'PUT', body: JSON.stringify(next) }));
      setScheduleMsg(next.enabled ? `Daily backup at ${next.time}, keeping the last ${next.keep}.` : 'Automatic backups are off.');
    } catch (err) {
      setScheduleMsg(err instanceof ApiError ? err.message : 'Unable to save the schedule');
    }
  }

  if (staged) {
    return (
      <>
        <PageTop crumb="System / Backup & Restore" title="Backup & Restore" />
        <Note tone="blue" role="status">
          {staged.restarting
            ? 'The restore is ready and PeekSee is restarting to apply it. Everyone has been signed out — you will be taken to the sign-in page when it is back.'
            : 'The restore is ready. Restart the PeekSee backend to apply it; until then the system is read-only.'}
        </Note>
      </>
    );
  }

  const s = data?.schedule;
  return (
    <>
      <PageTop crumb="System / Backup & Restore" title="Backup & Restore" sub="Encrypted copies of the database, fundus images and reports." />
      {error && <Note role="alert">{error}</Note>}
      {data?.lastRestore && (
        <Note tone={data.lastRestore.ok ? 'blue' : 'orange'} role="status">
          {data.lastRestore.ok
            ? `Last restore: ${formatDateTime(data.lastRestore.at)} by ${data.lastRestore.requestedBy}. The data from before it is kept on the unit.`
            : `The last restore (${formatDateTime(data.lastRestore.at)}) failed and the original data was kept: ${data.lastRestore.error}`}
        </Note>
      )}
      {data?.restorePending && <Note role="alert">A restore is waiting for the backend to restart. The system is read-only until then.</Note>}

      <div className="grid2">
        <section className="panel" aria-labelledby="h-new">
          <PanelHeader id="h-new" icon={<IcStorage />} orange title="Create backup" />
          <label style={checkbox}>
            <input type="checkbox" checked disabled />
            Database (SQLCipher) <span className="t2">· always included</span>
          </label>
          <label style={checkbox}>
            <input type="checkbox" checked={images} onChange={(e) => setImages(e.target.checked)} />
            Fundus images &amp; Grad-CAM
          </label>
          <label style={checkbox}>
            <input type="checkbox" checked={reports} onChange={(e) => setReports(e.target.checked)} />
            PDF reports
          </label>
          <div className="fld" style={{ marginTop: 12 }}>
            <label htmlFor="b-dst">Save to</label>
            <select className="inp" id="b-dst" value={destination} onChange={(e) => setDestination(e.target.value as 'unit' | 'download')}>
              <option value="unit">This unit (backup history)</option>
              <option value="download">Download to this computer</option>
              <option value="usb" disabled>
                USB drive (not available yet)
              </option>
            </select>
            <span className="hint">
              Every backup is kept on the unit{data?.freeBytes != null ? ` (${formatBytes(data.freeBytes)} free)` : ''}. Download a copy to keep one off the unit.
            </span>
          </div>
          {running && (
            <p className="t2" role="status" style={{ margin: '16px 0 0' }}>
              Backing up and verifying…
            </p>
          )}
          {msg && (
            <div style={{ marginTop: 16 }}>
              <Note tone={msg.tone} role={msg.tone === 'orange' ? 'alert' : 'status'}>
                {msg.text}
              </Note>
            </div>
          )}
          <button className="btn" type="button" style={{ marginTop: 18 }} onClick={() => void backUp()} disabled={running || !data || Boolean(data.busy)}>
            {running ? 'Backing up…' : 'Back up now'}
          </button>
        </section>

        <section className="panel" aria-labelledby="h-sch">
          <PanelHeader id="h-sch" icon={<IcClock />} title="Automatic backups" />
          {s && (
            <>
              <SwitchRow title="Daily backup" hint="Runs after clinic hours" on={s.enabled} onChange={(enabled) => void saveSchedule({ ...s, enabled })} />
              <div className="form" style={{ marginTop: 14 }}>
                <div className="fld">
                  <label htmlFor="b-time">Time</label>
                  <input className="inp" id="b-time" type="time" value={s.time} onChange={(e) => e.target.value && void saveSchedule({ ...s, time: e.target.value })} />
                </div>
                <div className="fld">
                  <label htmlFor="b-keep">Keep last</label>
                  <select className="inp" id="b-keep" value={s.keep} onChange={(e) => void saveSchedule({ ...s, keep: Number(e.target.value) as 7 | 14 | 30 })}>
                    {[7, 14, 30].map((n) => (
                      <option key={n} value={n}>
                        {n} backups
                      </option>
                    ))}
                  </select>
                </div>
              </div>
              <p className="t2" style={{ margin: '12px 0 0' }}>
                Automatic backups include everything. Older automatic backups are deleted; manual ones are kept.
              </p>
              {scheduleMsg && (
                <p className="t2" role="status" style={{ margin: '8px 0 0' }}>
                  {scheduleMsg}
                </p>
              )}
              {data?.lastAutoError && (
                <div style={{ marginTop: 12 }}>
                  <Note role="alert">
                    The last automatic backup failed ({formatDateTime(data.lastAutoError.at)}): {data.lastAutoError.message}
                  </Note>
                </div>
              )}
            </>
          )}
        </section>
      </div>

      <section className="panel" aria-labelledby="h-hist">
        <PanelHeader id="h-hist" icon={<IcList />} title="Backup history" />
        <DataTable columns={COLUMNS} minWidth={760} headers={['Created', 'Type', 'Size', 'Status', '']}>
          {data?.backups.length === 0 && <p className="t2" style={{ margin: '8px 18px' }}>No backups yet.</p>}
          {data?.backups.map((b) => (
            <TableRow key={b.id} columns={COLUMNS}>
              <span className="t1">{formatDateTime(b.createdAt)}</span>
              <span className="t2">
                {TYPE_LABEL[b.type]}
                <span style={{ display: 'block' }}>{contentsLabel(b.contents)}</span>
              </span>
              <span>{formatBytes(b.totalBytes)}</span>
              <span>
                <Badge tone={b.verification.ok ? 'on' : 'off'}>{b.verification.ok ? 'Verified' : 'Failed check'}</Badge>
              </span>
              <span className="acts">
                <a className="btn2" href={`/api/system/backups/${b.id}/download`} download={`${b.id}.tar`}>
                  Download
                </a>
                <button className="btn2 danger" type="button" onClick={() => setRestoring(b)} disabled={Boolean(data.busy) || data.restorePending}>
                  Restore
                </button>
              </span>
            </TableRow>
          ))}
        </DataTable>
      </section>

      <Note>Restoring replaces all current data and signs everyone out. Take a fresh backup first.</Note>

      {restoring && (
        <RestoreModal
          backup={restoring}
          onClose={() => {
            setRestoring(null);
            void load();
          }}
          onStaged={(restarting) => {
            setRestoring(null);
            setStaged({ restarting });
          }}
        />
      )}
    </>
  );
}
