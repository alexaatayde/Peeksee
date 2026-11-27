import { useCallback, useEffect, useState } from 'react';
import { AppointmentCalendar } from '../../components/patient/AppointmentCalendar';
import { AppointmentDetailsModal } from '../../components/patient/AppointmentDetailsModal';
import { IconCalendarCheck, IconPlus } from '../../components/patient/icons';
import { PageHeading } from '../../components/patient/PageHeading';
import { PATIENT_ID_PENDING_MESSAGE, usePatient } from '../../components/patient/PatientContext';
import {
  Chip,
  ChipButton,
  EmptyState,
  IconCircle,
  InfoPanel,
  LoadError,
  Panel,
  PanelHeader,
  PatientIdValue,
  PrimaryCTA,
  Skeleton,
  StatusBadge,
  BADGE_STYLES,
} from '../../components/patient/ui';
import { ApiError } from '../../lib/api';
import { subscribeAppointmentUpdates } from '../../lib/liveUpdates';
import { cancelAppointment, listAppointments } from '../../lib/patientApi';
import { formatNumericDate, formatTimeRangeFull } from '../../lib/patientFormat';
import { clinicWallClock, useClinicTimeZone } from '../../lib/clinicTime';
import type { Appointment } from '../../lib/patientTypes';
import { useAuth } from '../../stores/auth';

const G6 = 'grid grid-cols-[.8fr_1.2fr_1fr_1.4fr_1.1fr_1fr] gap-3 items-center px-5';

export function MyAppointments() {
  const user = useAuth((s) => s.user);
  const tz = useClinicTimeZone();
  const { patient, error: patientError, reload: reloadPatient } = usePatient();
  const [appointments, setAppointments] = useState<Appointment[] | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [openId, setOpenId] = useState<string | null>(null);

  const load = useCallback(() => {
    if (!patient) return;
    setError(null);
    listAppointments(patient)
      .then(setAppointments)
      .catch((e: unknown) => setError(e instanceof ApiError ? e.message : 'Unable to load appointments.'));
  }, [patient]);

  useEffect(load, [load]);
  // Staff confirm/decline/reschedule → refresh without a reload.
  useEffect(() => (patient ? subscribeAppointmentUpdates(() => load()) : undefined), [patient, load]);

  const idPending = patient !== null && !patient.id;
  const open = appointments?.find((a) => a.id === openId) ?? null;

  const onCancel = async (appt: Appointment) => {
    if (!patient) return;
    const updated = await cancelAppointment(patient, appt.id);
    // Table badge, calendar dot and modal all read from this list.
    setAppointments((list) => list?.map((a) => (a.id === updated.id ? updated : a)) ?? null);
  };

  return (
    <>
      <PageHeading
        crumb="My Appointments"
        title="Appointments"
        subtitle="Track, view or cancel your screening bookings."
        action={
          <PrimaryCTA
            to="/patient/appointments/book"
            disabled={idPending}
            aria-describedby={idPending ? 'id-pending' : undefined}
            icon={<IconPlus />}
          >
            Book Appointment
          </PrimaryCTA>
        }
      />

      {idPending && (
        <div id="id-pending" className="mb-6">
          <InfoPanel>{PATIENT_ID_PENDING_MESSAGE}</InfoPanel>
        </div>
      )}

      <div className="flex flex-wrap gap-6 items-start">
        <Panel as="main" aria-labelledby="al" className="flex-[999_1_640px] min-w-0 p-6">
          <PanelHeader
            icon={
              <IconCircle>
                <IconCalendarCheck />
              </IconCircle>
            }
            title="All Appointments"
            titleId="al"
            right={
              appointments && appointments.length > 0 ? (
                <Chip>{`${appointments.length} booking${appointments.length === 1 ? '' : 's'}`}</Chip>
              ) : null
            }
          />
          {patientError ? (
            <LoadError message={patientError} onRetry={reloadPatient} />
          ) : error ? (
            <LoadError message={error} onRetry={load} />
          ) : appointments === null ? (
            <div className="flex flex-col gap-2.5" aria-label="Loading appointments">
              {[0, 1, 2].map((i) => (
                <Skeleton key={i} className="h-[66px] rounded-[18px]" />
              ))}
            </div>
          ) : appointments.length === 0 ? (
            <EmptyState>No appointments yet.</EmptyState>
          ) : (
            <div className="overflow-x-auto">
              <div className="min-w-[720px] flex flex-col gap-2.5">
                <div className={`${G6} min-h-[36px] text-[13px] text-pk-muted`} role="presentation">
                  <span>Patient ID</span>
                  <span>Patient Name</span>
                  <span>Date</span>
                  <span>Time</span>
                  <span>Status</span>
                  <span>Action</span>
                </div>
                {appointments.map((a) => {
                  // Clinic time (audit B2), the same as the staff Appointments page.
                  const start = clinicWallClock(a.start, tz);
                  const date = formatNumericDate(start);
                  return (
                    <div
                      key={a.id}
                      className={`${G6} min-h-[66px] bg-white border border-pk-border rounded-[18px] text-[15px] hover:border-pk-border-hover`}
                    >
                      <span className="font-semibold">
                        <PatientIdValue id={a.patientId} />
                      </span>
                      <span>{a.patientName}</span>
                      <span>{date}</span>
                      <span>{formatTimeRangeFull(start, clinicWallClock(a.end, tz))}</span>
                      <span>
                        <StatusBadge variant={a.status} />
                      </span>
                      <ChipButton
                        onClick={() => setOpenId(a.id)}
                        label={`View details for ${date}, ${BADGE_STYLES[a.status].label}`}
                      >
                        View details
                      </ChipButton>
                    </div>
                  );
                })}
              </div>
            </div>
          )}
        </Panel>

        <aside className="flex-[1_1_340px] min-w-0 flex flex-col gap-6" aria-label="Calendar">
          <AppointmentCalendar appointments={appointments ?? []} onOpen={(a) => setOpenId(a.id)} />
        </aside>
      </div>

      {open && patient && (
        <AppointmentDetailsModal
          appointment={open}
          patient={patient}
          displayName={user?.fullName ?? patient.fullName}
          bookingBlocked={idPending}
          onClose={() => setOpenId(null)}
          onCancel={onCancel}
        />
      )}
    </>
  );
}
