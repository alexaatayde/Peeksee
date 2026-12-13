import { useState, type ReactNode } from 'react';
import { ApiError } from '../../lib/api';
import { canCancel } from '../../lib/patientApi';
import { clinicWallClock, useClinicTimeZone } from '../../lib/clinicTime';
import {
  formatLongDate,
  formatNumericDate,
  formatTimeRange,
  genderLabel,
  parseCalendarDate,
} from '../../lib/patientFormat';
import type { Appointment, AppointmentStatus, Patient } from '../../lib/patientTypes';
import { IconArrowRight, IconClose, IconHelpCircle, IconHistory, IconMessage, IconUser, SexIcon } from './icons';
import { Modal } from './Modal';
import {
  Avatar,
  DarkButton,
  ErrorBanner,
  Field,
  IconCircle,
  InnerCard,
  LightButton,
  PatientIdValue,
  PrimaryCTA,
  RoundButton,
  StatusBadge,
} from './ui';

/** Remarks per status (HANDOFF §4.4). `declined` is shown as Not Available;
 *  nothing reschedules it automatically, so the patient books again. */
const REMARKS: Record<AppointmentStatus, string | null> = {
  confirmed: 'Please proceed to the Health Station upon your appointment.',
  pending: null,
  cancelled: null,
  declined: 'No available examiner. Please book a new schedule.',
  completed: 'The session is completed. Proceed to My Reports to view your results.',
  // Set by the clinic only; nothing is rebooked automatically (P7).
  no_show: 'The clinic recorded that this appointment was missed. Please book a new schedule if you still need a screening.',
};

function SectionTitle({ icon, children }: { icon: ReactNode; children: string }) {
  return (
    <h3 className="mt-0 mb-3 text-base font-medium flex items-center gap-2.5">
      <IconCircle size={36}>{icon}</IconCircle>
      {children}
    </h3>
  );
}

function CancelDialog({
  onYes,
  onNo,
  busy,
  error,
}: {
  onYes: () => void;
  onNo: () => void;
  busy: boolean;
  error: string | null;
}) {
  return (
    <Modal
      label="Cancel appointment"
      role="alertdialog"
      onClose={onNo}
      scrim="rgba(11,37,69,.2)"
      className="max-w-[400px] pt-8 px-7 pb-7 text-center"
    >
      <div className="absolute top-3.5 right-3.5">
        <RoundButton label="Close" onClick={onNo}>
          <IconClose />
        </RoundButton>
      </div>
      <span className="w-[60px] h-[60px] rounded-full bg-pk-peach text-[#C2501A] inline-flex items-center justify-center">
        <IconHelpCircle size={28} width={2} />
      </span>
      <p className="mt-4 mb-6 text-xl font-medium tracking-[-0.01em] leading-[1.3]">Do you want to cancel this appointment?</p>
      {error && <ErrorBanner className="mb-4 px-4 py-3 rounded-pk-row text-left">{error}</ErrorBanner>}
      <div className="flex justify-center gap-3">
        <DarkButton onClick={onYes} disabled={busy} aria-busy={busy || undefined} className="min-w-[110px]">
          Yes
        </DarkButton>
        <LightButton onClick={onNo} disabled={busy} className="min-w-[110px]">
          No
        </LightButton>
      </div>
    </Modal>
  );
}

/** Appointment Details modal with the status-specific footer action. */
export function AppointmentDetailsModal({
  appointment,
  patient,
  displayName,
  bookingBlocked,
  onClose,
  onCancel,
}: {
  appointment: Appointment;
  patient: Patient;
  displayName: string;
  /** Patient ID still pending: Reschedule? stays grey. */
  bookingBlocked: boolean;
  onClose: () => void;
  onCancel: (appt: Appointment) => Promise<void>;
}) {
  const [confirming, setConfirming] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const tz = useClinicTimeZone();
  const start = clinicWallClock(appointment.start, tz); // clinic time (audit B2)
  const remarks = REMARKS[appointment.status];
  const reschedulable = appointment.status === 'cancelled' || appointment.status === 'declined' || appointment.status === 'no_show';

  const confirmCancel = async () => {
    setBusy(true);
    setError(null);
    try {
      await onCancel(appointment);
      setConfirming(false);
    } catch (e) {
      setError(e instanceof ApiError ? e.message : 'Unable to cancel this appointment. Please try again.');
    } finally {
      setBusy(false);
    }
  };

  return (
    <>
      <Modal label="Appointment details" onClose={confirming ? () => undefined : onClose}>
        <div className="m-2.5 rounded-3xl bg-[linear-gradient(165deg,var(--pk-hero-from),var(--pk-hero-to))] p-[22px] flex items-center gap-4">
          <Avatar name={displayName} size={60} tone="white" />
          <div className="flex-1 min-w-0">
            <div className="text-2xl font-normal tracking-[-0.02em] leading-[1.15] flex items-center gap-2">
              {displayName} <SexIcon gender={patient.gender} color="#0B2545" width={2} />
            </div>
            <div className="text-sm text-pk-muted mt-0.5 flex items-center gap-1.5">
              Patient ID: <PatientIdValue id={patient.id} />
            </div>
          </div>
          <RoundButton label="Close" onClick={onClose}>
            <IconClose />
          </RoundButton>
        </div>

        <div className="pt-3 px-[22px] pb-6 flex flex-col gap-5">
          <div>
            <SectionTitle icon={<IconUser size={16} width={2.2} />}>Patient Information</SectionTitle>
            <InnerCard className="p-4 grid grid-cols-2 gap-x-4 gap-y-3.5">
              <Field valueSize={14} label="Full name" value={patient.fullName} />
              <Field
                valueSize={14}
                label="Date of birth"
                value={patient.dob ? formatLongDate(parseCalendarDate(patient.dob)) : null}
              />
              <Field valueSize={14} label="Gender" value={genderLabel(patient.gender)} />
              <Field valueSize={14} label="Contact number" value={patient.contact} />
              <Field valueSize={14} label="Age" value={patient.age ?? null} />
              <Field valueSize={14} label="Address" value={patient.address} />
            </InnerCard>
          </div>

          <div>
            <SectionTitle icon={<IconHistory />}>Appointment</SectionTitle>
            <InnerCard className="py-3.5 px-4 flex flex-wrap items-center gap-x-3.5 gap-y-1.5 text-sm">
              <strong className="font-semibold">
                <PatientIdValue id={appointment.patientId} />
              </strong>
              <span className="flex-1">{appointment.patientName}</span>
              <span>{formatNumericDate(start)}</span>
              <span className="text-pk-muted">{formatTimeRange(start, clinicWallClock(appointment.end, tz), '–')}</span>
              <StatusBadge variant={appointment.status} />
            </InnerCard>
            {appointment.status === 'pending' && (
              <p className="mt-2.5 mx-1 mb-0 text-[13px] text-pk-muted">
                Waiting for the health worker admin to approve your booking.
              </p>
            )}
          </div>

          {remarks && (
            <div>
              <SectionTitle icon={<IconMessage />}>Remarks</SectionTitle>
              <InnerCard className="py-3.5 px-4 text-sm leading-[1.55] text-pk-text2">{remarks}</InnerCard>
            </div>
          )}

          {canCancel(appointment) && (
            <div className="flex justify-center pt-1">
              <DarkButton onClick={() => setConfirming(true)}>Cancel Appointment</DarkButton>
            </div>
          )}

          {reschedulable && (
            <div className="flex justify-end">
              <PrimaryCTA
                to="/patient/appointments/book"
                disabled={bookingBlocked}
                className="!min-h-[52px]"
                circleClassName="!w-[42px] !h-[42px]"
                icon={<IconArrowRight size={18} width={2.2} />}
              >
                Reschedule?
              </PrimaryCTA>
            </div>
          )}
        </div>
      </Modal>

      {confirming && (
        <CancelDialog
          busy={busy}
          error={error}
          onYes={() => void confirmCancel()}
          onNo={() => {
            setError(null);
            setConfirming(false);
          }}
        />
      )}
    </>
  );
}
