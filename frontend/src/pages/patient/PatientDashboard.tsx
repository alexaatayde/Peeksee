import { useCallback, useEffect, useState } from 'react';
import { Link } from 'react-router-dom';
import mascot from '../../assets/patient/peeksee-mascot.png';
import { IconArrowRight, IconBars, IconCalendar, IconChevronRight } from '../../components/patient/icons';
import { NO_REPORTS_MESSAGE, PATIENT_ID_PENDING_MESSAGE, usePatient } from '../../components/patient/PatientContext';
import {
  DateTile,
  EmptyState,
  IconCircle,
  InfoPanel,
  LoadError,
  MoreLink,
  Panel,
  PanelHeader,
  PrimaryCTA,
  Skeleton,
  StatusBadge,
} from '../../components/patient/ui';
import { PageTitle } from '../../components/patient/PageHeading';
import { ApiError } from '../../lib/api';
import { subscribeAppointmentUpdates } from '../../lib/liveUpdates';
import { listAppointments, listReports } from '../../lib/patientApi';
import {
  firstNameOf,
  formatMonthShort,
  formatShortDate,
  formatTimeRange,
  formatWeekday,
} from '../../lib/patientFormat';
import type { Appointment, ReportSummary } from '../../lib/patientTypes';
import { clinicWallClock, useClinicTimeZone } from '../../lib/clinicTime';
import { useAuth } from '../../stores/auth';

/** Up to two: the next upcoming first, then the most recent past ones. */
function pickAppointments(list: Appointment[], now = new Date()): Appointment[] {
  const upcoming = list.filter((a) => new Date(a.start) >= now).sort((a, b) => a.start.localeCompare(b.start));
  const past = list.filter((a) => new Date(a.start) < now).sort((a, b) => b.start.localeCompare(a.start));
  return [...upcoming, ...past].slice(0, 2);
}

function AppointmentRow({ appt }: { appt: Appointment }) {
  // Displayed in clinic time (audit B2); pickAppointments compares the real instants.
  const tz = useClinicTimeZone();
  const start = clinicWallClock(appt.start, tz);
  return (
    <div className="flex items-center gap-3.5 py-3.5 border-t border-pk-tint first:border-t-0 first:pt-1">
      <DateTile month={formatMonthShort(start)} day={start.getDate()} />
      <div className="flex-1 min-w-0">
        <div className="text-[15px] font-medium leading-[1.3]">{appt.type}</div>
        <div className="text-[13px] text-pk-muted leading-[1.45]">
          {formatWeekday(start)} · {formatTimeRange(start, clinicWallClock(appt.end, tz))}
        </div>
        {appt.healthWorker && (
          <div className="text-[13px] text-pk-muted leading-[1.45]">
            {appt.healthWorker.name} · {appt.healthWorker.role}
          </div>
        )}
      </div>
      <StatusBadge variant={appt.status} size={26} />
    </div>
  );
}

const SROW = 'grid grid-cols-[minmax(0,.7fr)_minmax(0,1.8fr)_minmax(0,1.1fr)_minmax(0,1.3fr)_24px] gap-4 items-center px-5';

function ScreeningRow({ report, index }: { report: ReportSummary; index: number }) {
  const start = new Date(report.start);
  const date = formatShortDate(start);
  const cells = (
    <>
      <span className="font-semibold">{report.patientId}</span>
      <span className="flex flex-wrap items-center gap-2">
        Cataract Eye Fundus Screening
        {!report.ready && <StatusBadge variant="pending_results" size={26} />}
      </span>
      <span>{date}</span>
      <span className="text-pk-muted">{formatTimeRange(start, report.end ? new Date(report.end) : null)}</span>
    </>
  );
  const base = `${SROW} min-h-[60px] rounded-pk-row text-[15px] text-pk-ink no-underline border border-transparent ${
    // Reference: `.srow.r:nth-child(even)` after the header row = the 1st, 3rd… data rows.
    index % 2 === 0 ? 'bg-[#F3F7FC]' : ''
  }`;
  if (!report.ready) {
    return (
      <div className={base}>
        {cells}
        <span />
      </div>
    );
  }
  return (
    <Link
      to={`/patient/reports/${report.screeningId}`}
      aria-label={`Open report ${report.patientId ?? ''}, ${date}`}
      className={`${base} group hover:bg-white hover:border-pk-border-hover hover:text-pk-ink`}
    >
      {cells}
      <span className="flex text-pk-disabled group-hover:text-pk-link">
        <IconChevronRight width={2} size={18} />
      </span>
    </Link>
  );
}

export function PatientDashboard() {
  const user = useAuth((s) => s.user);
  const { patient, error: patientError, reload: reloadPatient } = usePatient();
  const [appointments, setAppointments] = useState<Appointment[] | null>(null);
  const [reports, setReports] = useState<ReportSummary[] | null>(null);
  const [apptError, setApptError] = useState<string | null>(null);
  const [reportError, setReportError] = useState<string | null>(null);

  const loadAppointments = useCallback(() => {
    if (!patient) return;
    setApptError(null);
    listAppointments(patient)
      .then((list) => setAppointments(pickAppointments(list)))
      .catch((e: unknown) => setApptError(e instanceof ApiError ? e.message : 'Unable to load appointments.'));
  }, [patient]);

  const loadReports = useCallback(() => {
    if (!patient) return;
    setReportError(null);
    listReports(patient)
      .then((list) => setReports(list.slice(0, 4)))
      .catch((e: unknown) => setReportError(e instanceof ApiError ? e.message : 'Unable to load your screenings.'));
  }, [patient]);

  useEffect(loadAppointments, [loadAppointments]);
  useEffect(
    () => (patient ? subscribeAppointmentUpdates(() => loadAppointments()) : undefined),
    [patient, loadAppointments],
  );
  useEffect(loadReports, [loadReports]);

  const idPending = patient !== null && !patient.id;

  return (
    <>
      <div className="pt-9 pb-7">
        <PageTitle>Hello, {firstNameOf(user?.fullName ?? '')}!</PageTitle>
        <p className="mt-2 mb-0 text-base text-pk-muted">How are you feeling today?</p>
      </div>

      {patientError && (
        <Panel className="p-6 mb-6">
          <LoadError message={patientError} onRetry={reloadPatient} />
        </Panel>
      )}

      <main className="grid grid-cols-[minmax(0,1.55fr)_minmax(0,1fr)] gap-6 max-[1080px]:grid-cols-1">
        <section
          aria-labelledby="hero-h"
          className="relative min-h-[360px] rounded-pk-panel bg-[linear-gradient(165deg,var(--pk-hero-from),var(--pk-hero-to))] p-8 overflow-hidden flex flex-col max-[760px]:min-h-[320px] max-[760px]:p-6"
        >
          <div className="relative z-[2] max-w-[58%]">
            <p className="m-0 text-[32px] leading-[1.12] font-normal tracking-[-0.02em] text-pk-muted-large">
              Eye Fundus Screening:
            </p>
            <h2 id="hero-h" className="m-0 text-[32px] leading-[1.12] font-normal tracking-[-0.02em] text-pk-ink">
              Get your eyes checked now!
            </h2>
          </div>
          <div className="relative z-[2] mt-auto pt-7">
            {idPending ? (
              <InfoPanel className="rounded-pk-card p-5 max-w-[420px] max-[760px]:max-w-[60%]">
                {PATIENT_ID_PENDING_MESSAGE}
              </InfoPanel>
            ) : (
              <PrimaryCTA to="/patient/appointments/book" icon={<IconArrowRight />}>
                Book an Appointment
              </PrimaryCTA>
            )}
          </div>
          <img
            src={mascot}
            alt=""
            className="absolute right-[5%] bottom-[18px] w-[300px] h-auto drop-shadow-[0_18px_18px_rgba(11,37,69,.14)] max-[760px]:w-[170px] max-[760px]:right-[-10px] max-[760px]:bottom-3.5"
          />
        </section>

        <Panel aria-labelledby="app-h" className="py-[26px] px-7">
          <PanelHeader
            className="mb-[18px]"
            icon={
              <IconCircle size={40} tone="link">
                <IconCalendar size={18} />
              </IconCircle>
            }
            title="My Appointments"
            titleId="app-h"
            right={<MoreLink to="/patient/appointments">View all</MoreLink>}
          />
          {apptError ? (
            <LoadError message={apptError} onRetry={loadAppointments} />
          ) : appointments === null ? (
            <div className="flex flex-col gap-3" aria-label="Loading appointments">
              <Skeleton className="h-[60px] rounded-pk-row" />
              <Skeleton className="h-[60px] rounded-pk-row" />
            </div>
          ) : appointments.length === 0 ? (
            <EmptyState>No appointments yet.</EmptyState>
          ) : (
            <div>
              {appointments.map((a) => (
                <AppointmentRow key={a.id} appt={a} />
              ))}
            </div>
          )}
        </Panel>

        <Panel aria-labelledby="scr-h" className="py-[26px] px-7 col-span-full">
          <PanelHeader
            className="mb-[18px]"
            icon={
              <IconCircle size={40} tone="link">
                <IconBars size={18} />
              </IconCircle>
            }
            title="Screening History"
            titleId="scr-h"
            right={<MoreLink to="/patient/reports">View all reports</MoreLink>}
          />
          {reportError ? (
            <LoadError message={reportError} onRetry={loadReports} />
          ) : reports === null ? (
            <div className="flex flex-col gap-1" aria-label="Loading screenings">
              {[0, 1, 2].map((i) => (
                <Skeleton key={i} className="h-[60px] rounded-pk-row" />
              ))}
            </div>
          ) : reports.length === 0 ? (
            <EmptyState>{NO_REPORTS_MESSAGE}</EmptyState>
          ) : (
            <div className="overflow-x-auto">
              <div className="min-w-[560px] flex flex-col gap-1">
                <div className={`${SROW} min-h-[32px] text-[13px] text-pk-muted`} role="presentation">
                  <span>ID</span>
                  <span>Screening</span>
                  <span>Date</span>
                  <span>Time</span>
                  <span />
                </div>
                {reports.map((r, i) => (
                  <ScreeningRow key={r.screeningId} report={r} index={i} />
                ))}
              </div>
            </div>
          )}
        </Panel>
      </main>
    </>
  );
}
