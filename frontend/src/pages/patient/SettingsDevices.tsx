import { useCallback, useEffect, useState } from 'react';
import { IconDevices } from '../../components/patient/icons';
import { SettingsHeading } from '../../components/patient/SettingsHeading';
import { IconCircle, LoadError, Panel, PanelHeader, Skeleton } from '../../components/patient/ui';
import { ApiError } from '../../lib/api';
import { listSessions } from '../../lib/patientApi';
import { formatRelative } from '../../lib/patientFormat';
import type { Session } from '../../lib/patientTypes';

function describe(s: Session): string {
  const device = s.browser && s.os ? `${s.browser} on ${s.os}` : (s.browser ?? s.os);
  const when = s.lastActive
    ? `Last active ${formatRelative(new Date(s.lastActive))}`
    : `Signed in ${formatRelative(new Date(s.signedInAt))}`;
  return device ? `${device} · ${when}` : when;
}

function DeviceRow({ session }: { session: Session }) {
  return (
    <div className="flex flex-wrap items-center gap-4 py-4 px-[18px] bg-white border border-pk-border rounded-pk-card">
      <span className="w-[52px] h-[52px] rounded-full bg-pk-fill flex items-center justify-center text-pk-ink flex-none">
        <IconDevices size={24} width={1.8} />
      </span>
      <div className="flex-[1_1_220px] min-w-0">
        <div className="text-base font-medium">{session.current ? 'Current Device' : 'Other Device'}</div>
        <div className="text-sm text-pk-muted mt-0.5">{describe(session)}</div>
      </div>
      {session.current && (
        <span className="inline-flex items-center gap-1.5 min-h-[28px] px-[11px] rounded-full text-xs font-medium bg-[var(--pk-st-completed-bg)] text-[var(--pk-st-completed-fg)] before:content-[''] before:w-1.5 before:h-1.5 before:rounded-full before:bg-current">
          This device
        </span>
      )}
    </div>
  );
}

export function SettingsDevices() {
  const [sessions, setSessions] = useState<Session[] | null>(null);
  const [error, setError] = useState<string | null>(null);

  const load = useCallback(() => {
    setError(null);
    listSessions()
      .then(setSessions)
      .catch((e: unknown) => setError(e instanceof ApiError ? e.message : 'Unable to load your devices.'));
  }, []);

  useEffect(load, [load]);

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
          />
          {error ? (
            <LoadError message={error} onRetry={load} />
          ) : sessions === null ? (
            <Skeleton className="h-[86px] rounded-pk-card" />
          ) : (
            <div className="flex flex-col gap-3">
              {sessions.map((s) => (
                <DeviceRow key={s.id} session={s} />
              ))}
            </div>
          )}
        </Panel>
      </main>
    </>
  );
}
