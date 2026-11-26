import { useCallback, useEffect, useState } from 'react';
import { Link } from 'react-router-dom';
import { IcChevronRight, IcClock, IcList, IcPlus, IcPulse, IcStorage } from '../../components/admin/icons';
import {
  Badge,
  DataTable,
  formatActivityTime,
  formatBytes,
  formatDateTime,
  initialsOf,
  parseServerTime,
  Kpi,
  Note,
  PageTop,
  Panel,
  PanelHeader,
  plural,
  ProgressBar,
  roleLabel,
  TableRow,
  type BadgeTone,
} from '../../components/admin/ui';
import { ApiError, get } from '../../lib/api';
import type { SystemOverview } from '../../lib/types';
import { useAuth } from '../../stores/auth';

const ACTIVITY_COLUMNS = '1.4fr 1fr 2fr 1fr';

function greeting(now = new Date()): string {
  const h = now.getHours();
  if (h < 12) return 'Good morning';
  if (h < 18) return 'Good afternoon';
  return 'Good evening';
}

type Health = SystemOverview['health'];

function sidecarBadge(s: Health['sidecar']): [BadgeTone, string] {
  if (s.status === 'mock') return ['warn', 'Mock mode'];
  if (s.status === 'online') return ['on', 'Online'];
  return ['off', 'Offline'];
}

function cameraBadge(c: Health['camera']): [BadgeTone, string] {
  if (c.mode === 'mock') return ['warn', 'Mock mode'];
  if (c.status === 'ready') return ['on', 'Connected'];
  return ['off', 'Not connected'];
}

function printerBadge(p: Health['printer']): [BadgeTone, string] {
  if (p.mode === 'mock') return ['warn', 'Mock mode'];
  if (!p.available) return ['off', 'Not connected'];
  // The most recent of a report print or a test page decides.
  const job = p.lastJob ? { ok: p.lastJob.status !== 'failed', at: p.lastJob.created_at } : null;
  const test = p.lastTest ?? null;
  const latest = job && test ? (parseServerTime(job.at) > parseServerTime(test.at) ? job : test) : (job ?? test);
  if (!latest) return ['neu', 'Not tested'];
  return latest.ok ? ['on', 'Ready'] : ['off', 'Last job failed'];
}

function HealthRow({ label, badge }: { label: string; badge: [BadgeTone, string] | null }) {
  return (
    <div className="kv">
      <span>{label}</span>
      <span>{badge ? <Badge tone={badge[0]}>{badge[1]}</Badge> : '—'}</span>
    </div>
  );
}

function percentOf(part: number, total: number | null): number {
  return total ? (part / total) * 100 : 0;
}

/** SuperAdmin Dashboard (screens/Main.html), backed by GET /api/system/overview. */
export function AdminDashboard() {
  const user = useAuth((s) => s.user);
  const [data, setData] = useState<SystemOverview | null>(null);
  const [error, setError] = useState<string | null>(null);

  const load = useCallback(async () => {
    setError(null);
    try {
      setData(await get<SystemOverview>('/api/system/overview'));
    } catch (err) {
      setError(err instanceof ApiError ? err.message : 'Unable to load the system overview');
    }
  }, []);

  useEffect(() => {
    void load();
  }, [load]);

  const firstName = user?.fullName.split(/\s+/)[0] ?? '';
  const k = data?.kpis;
  const h = data?.health;
  const s = data?.storage;
  const dash = '—';

  return (
    <>
      <PageTop
        crumb="Overview"
        title={`${greeting()}, ${firstName}`}
        sub={`System status for PeekSee${data?.unitName ? ` · ${data.unitName}` : ''}`}
        action={
          <Link className="btn" to="/admin/users?new=1">
            <IcPlus />
            Add user
          </Link>
        }
      />

      {error && (
        <Note role="alert">
          {error}{' '}
          <button type="button" className="btn2" style={{ minHeight: 32, marginLeft: 8 }} onClick={() => void load()}>
            Retry
          </button>
        </Note>
      )}

      {h?.sidecar.mode === 'mock' && (
        <Note>
          Running in <b>mock mode</b>. AI results are simulated and must not be released to patients.
        </Note>
      )}

      <div className="kpis">
        <Kpi
          label="Active users"
          value={k ? k.activeUsers : dash}
          sub={k ? `${plural(k.admins, 'Admin')} · ${plural(k.healthWorkers, 'Health Worker')} · ${k.inactiveUsers} inactive` : ' '}
        />
        <Kpi label="Screenings today" value={k ? k.screeningsToday : dash} sub={k ? `${plural(k.eyesCapturedToday, 'eye')} captured` : ' '} />
        <Kpi label="Pending review" value={k ? k.pendingReview : dash} sub="Awaiting release" />
        <Kpi label="Active sessions" value={k ? k.activeSessions : dash} sub={k ? `Across ${plural(k.sessionPortals, 'portal')}` : ' '} />
      </div>

      <div className="grid2">
        <Panel labelledBy="h-health">
          <PanelHeader id="h-health" icon={<IcPulse />} title="System health">
            <Link className="more" to="/admin/device">
              Hardware
              <IcChevronRight />
            </Link>
          </PanelHeader>
          <HealthRow label="API server" badge={h ? ['on', 'Online'] : null} />
          <HealthRow label="AI sidecar" badge={h ? sidecarBadge(h.sidecar) : null} />
          <HealthRow
            label="Database (SQLCipher)"
            badge={h ? (h.database.encrypted ? ['on', 'Encrypted'] : ['off', 'Not encrypted']) : null}
          />
          <HealthRow label="Camera" badge={h ? cameraBadge(h.camera) : null} />
          <HealthRow label="Printer (CUPS)" badge={h ? printerBadge(h.printer) : null} />
        </Panel>

        <Panel labelledBy="h-store">
          <PanelHeader id="h-store" icon={<IcStorage />} orange title="Storage & backup">
            <Link className="more" to="/admin/backup">
              Backups
              <IcChevronRight />
            </Link>
          </PanelHeader>
          <div style={{ display: 'flex', flexDirection: 'column', gap: 16 }}>
            <div>
              <div className="kv" style={{ paddingTop: 0 }}>
                <span>Images &amp; PDFs</span>
                <span>
                  {s ? (s.diskTotalBytes ? `${formatBytes(s.filesBytes)} of ${formatBytes(s.diskTotalBytes)}` : formatBytes(s.filesBytes)) : dash}
                </span>
              </div>
              <ProgressBar label="Images and PDFs storage used" percent={s ? percentOf(s.filesBytes, s.diskTotalBytes) : 0} />
            </div>
            <div>
              <div className="kv" style={{ paddingTop: 0, border: 0 }}>
                <span>Database</span>
                <span>{s ? formatBytes(s.databaseBytes) : dash}</span>
              </div>
              <ProgressBar label="Database storage used" percent={s ? percentOf(s.databaseBytes, s.diskTotalBytes) : 0} />
            </div>
            <Note tone="blue" icon={<IcClock />}>
              Last backup: {data ? (data.lastBackupAt ? formatDateTime(data.lastBackupAt) : 'Never') : dash}
            </Note>
            <Link className="btn2" to="/admin/backup" style={{ alignSelf: 'flex-start' }}>
              Back up now
            </Link>
          </div>
        </Panel>
      </div>

      <Panel labelledBy="h-act">
        <PanelHeader id="h-act" icon={<IcList />} title="Recent activity">
          <Link className="more" to="/admin/activity-logs">
            View all logs
            <IcChevronRight />
          </Link>
        </PanelHeader>
        <DataTable columns={ACTIVITY_COLUMNS} headers={['User', 'Role', 'Action', 'Time']} minWidth={640}>
          {data?.recentActivity.map((a) => (
            <TableRow key={a.id} columns={ACTIVITY_COLUMNS}>
              <span className="cell2">
                <span className="av sm">{initialsOf(a.actor)}</span>
                <span className="t1">{a.actor}</span>
              </span>
              <span className="t2">{roleLabel(a.actorRole) || '—'}</span>
              <span>{a.summary}</span>
              <span className="t2">{formatActivityTime(a.createdAt)}</span>
            </TableRow>
          ))}
          {data && data.recentActivity.length === 0 && <p className="t2" style={{ margin: '8px 18px' }}>No activity yet.</p>}
        </DataTable>
      </Panel>
    </>
  );
}
