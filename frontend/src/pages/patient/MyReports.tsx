import { useCallback, useEffect, useState } from 'react';
import { IconBars } from '../../components/patient/icons';
import { PageHeading } from '../../components/patient/PageHeading';
import { NO_REPORTS_MESSAGE, usePatient } from '../../components/patient/PatientContext';
import {
  Chip,
  ChipLink,
  EmptyState,
  IconCircle,
  LoadError,
  Panel,
  PanelHeader,
  Skeleton,
  StatusBadge,
} from '../../components/patient/ui';
import { ApiError } from '../../lib/api';
import { listReports } from '../../lib/patientApi';
import { formatNumericDate, formatTimeRangeFull } from '../../lib/patientFormat';
import type { ReportSummary } from '../../lib/patientTypes';

const G5 = 'grid grid-cols-[.8fr_1.3fr_1fr_1.4fr_1fr] gap-3 items-center px-5';

export function MyReports() {
  const { patient, error: patientError, reload: reloadPatient } = usePatient();
  const [reports, setReports] = useState<ReportSummary[] | null>(null);
  const [error, setError] = useState<string | null>(null);

  const load = useCallback(() => {
    if (!patient) return;
    setError(null);
    listReports(patient)
      .then(setReports)
      .catch((e: unknown) => setError(e instanceof ApiError ? e.message : 'Unable to load your reports.'));
  }, [patient]);

  useEffect(load, [load]);

  return (
    <>
      <PageHeading crumb="My Reports" title="My Reports" subtitle="Your screening results, newest first." />

      <Panel as="main" aria-labelledby="rl">
        <PanelHeader
          icon={
            <IconCircle>
              <IconBars />
            </IconCircle>
          }
          title="Screening Reports"
          titleId="rl"
          right={reports && reports.length > 0 ? <Chip>{`${reports.length} report${reports.length === 1 ? '' : 's'}`}</Chip> : null}
        />
        {patientError ? (
          <LoadError message={patientError} onRetry={reloadPatient} />
        ) : error ? (
          <LoadError message={error} onRetry={load} />
        ) : reports === null ? (
          <div className="flex flex-col gap-2.5" aria-label="Loading reports">
            {[0, 1, 2].map((i) => (
              <Skeleton key={i} className="h-[68px] rounded-[18px]" />
            ))}
          </div>
        ) : reports.length === 0 ? (
          <EmptyState>{NO_REPORTS_MESSAGE}</EmptyState>
        ) : (
          <div className="overflow-x-auto">
            <div className="min-w-[620px] flex flex-col gap-2.5">
              <div className={`${G5} min-h-[36px] text-[13px] text-pk-muted`} role="presentation">
                <span>Patient ID</span>
                <span>Patient Name</span>
                <span>Date</span>
                <span>Time</span>
                <span>Action</span>
              </div>
              {reports.map((r) => {
                const start = new Date(r.start);
                const date = formatNumericDate(start);
                return (
                  <div
                    key={r.screeningId}
                    className={`${G5} min-h-[68px] bg-white border border-pk-border rounded-[18px] text-[15px] hover:border-pk-border-hover`}
                  >
                    <span className="font-semibold">{r.patientId}</span>
                    <span>{r.patientName}</span>
                    <span>{date}</span>
                    <span>{formatTimeRangeFull(start, r.end ? new Date(r.end) : null)}</span>
                    {r.ready ? (
                      <ChipLink to={`/patient/reports/${r.screeningId}`} label={`View details for report ${r.patientId ?? ''}, ${date}`}>
                        View details
                      </ChipLink>
                    ) : (
                      <span>
                        <StatusBadge variant="pending_results" />
                      </span>
                    )}
                  </div>
                );
              })}
            </div>
          </div>
        )}
      </Panel>
    </>
  );
}
