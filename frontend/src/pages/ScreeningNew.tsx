import { useCallback, useEffect, useRef, useState } from 'react';
import { Link, useLocation, useNavigate, useSearchParams } from 'react-router-dom';
import { ApiError, get, patch, post } from '../lib/api';
import type { AppointmentRow, Patient, Screening } from '../lib/types';
import { ageOf } from '../lib/types';
import { useAuth } from '../stores/auth';
import { useCan } from '../lib/useCan';
import { useMeta } from '../stores/meta';
import { DECISION_LABEL, type ConsentSummary } from '../lib/consent';
import { ConsentDialog } from '../components/hw/ConsentDialog';
import { IcCalendar, IcChevronRight, IcEye, IcFile, IcUser } from '../components/admin/icons';
import {
  appointmentDay,
  appointmentsReturnPath,
  patientRecordReturn,
  type AppointmentsReturnState,
} from '../lib/appointmentScreening';
import { clinicWallClock, useClinicTimeZone } from '../lib/clinicTime';
import { Note, Panel, PanelHeader } from '../components/admin/ui';
import { Avatar, EmptyState, PageHead } from '../components/hw/ui';

const CAN_SCREEN = ['superadmin', 'admin', 'healthworker'];

/** Unfinished sessions (backend ACTIVE_STATUSES, audit B3): one per patient at a time. */
const ACTIVE_STATUSES: Screening['status'][] = ['in_progress', 'captured', 'analyzed'];

const ACTIVE_SESSION_MESSAGE =
  'This patient already has an unfinished screening session, so a second one was not started. Open it to continue, or finish or cancel it first.';

const APPOINTMENT_STATUS_LABEL: Record<AppointmentRow['status'], string> = {
  pending: 'Pending',
  confirmed: 'Confirmed',
  completed: 'Completed',
  declined: 'Declined',
  cancelled: 'Cancelled',
  no_show: 'No-Show',
};

/** Session start: confirm the patient, choose the eye, create the screenings row.
 *
 * Reached from a patient record (walk-in) or from Appointments → Start
 * Screening (`appointmentId`): the screening then belongs to that appointment.
 * The server decides (same patient, Confirmed, no live screening yet); this
 * page shows which appointment it is and why a start would be refused. A
 * Pending appointment is confirmed here only by the explicit Confirm button
 * (the normal staff action), never as a side effect of starting. */
export function ScreeningNew() {
  const [searchParams] = useSearchParams();
  const patientId = searchParams.get('patientId') ?? ''; // the patient's UUID
  const appointmentParam = searchParams.get('appointmentId');
  const appointmentId = appointmentParam !== null && /^[1-9]\d{0,9}$/.test(appointmentParam) ? Number(appointmentParam) : null;
  const navigate = useNavigate();
  const location = useLocation();
  const returnState = (location.state as AppointmentsReturnState | null) ?? null;
  const role = useAuth((s) => s.user?.role);
  const tz = useClinicTimeZone();
  // Appointment the screening will belong to (null = walk-in).
  const [appointment, setAppointment] = useState<AppointmentRow | null>(null);
  const [appointmentError, setAppointmentError] = useState<string | null>(null);
  const [confirmingAppointment, setConfirmingAppointment] = useState(false);
  // Confirming a request is front-desk work (P3); a Doctor only sees Confirmed ones.
  const canConfirm = useCan('appointments.review');
  // A screening already started for this appointment (from a refused start).
  const [existingScreeningId, setExistingScreeningId] = useState<number | null>(null);
  const inFlight = useRef(false);
  // Audit B3: one request id per intended start (patient + appointment + eye).
  // A retry after a lost response or a timeout resends the SAME id, so the
  // server returns the session it already created instead of a second one.
  const requestKey = useRef<{ for: string; id: string } | null>(null);
  // The patient's unfinished session (from the record, or from a refused start).
  const [activeSession, setActiveSession] = useState<{ id: number; message: string } | null>(null);

  const [patient, setPatient] = useState<Patient | null>(null);
  const [laterality, setLaterality] = useState<'od' | 'os' | 'unspecified'>('od');
  const [loading, setLoading] = useState(true);
  const [starting, setStarting] = useState(false);
  const [error, setError] = useState<string | null>(null);
  // Consent (audit H2): care is required to screen where the server says so; research is optional.
  const [consents, setConsents] = useState<ConsentSummary | null>(null);
  const [consentDialog, setConsentDialog] = useState(false);
  const [serverConsentBlock, setServerConsentBlock] = useState(false);
  const consentRequired = useMeta((s) => s.consentRequired);

  const loadAppointment = useCallback(async () => {
    if (appointmentId === null) return;
    try {
      const res = await get<{ appointment: AppointmentRow }>(`/api/appointments/${appointmentId}`);
      setAppointment(res.appointment);
      setAppointmentError(null);
    } catch (err) {
      setAppointment(null);
      setAppointmentError(err instanceof ApiError ? err.message : 'Unable to load the appointment');
    }
  }, [appointmentId]);

  useEffect(() => {
    if (appointmentParam !== null && appointmentId === null) setAppointmentError('This appointment link is not valid.');
    else void loadAppointment();
  }, [appointmentParam, appointmentId, loadAppointment]);

  useEffect(() => {
    if (!/^[0-9a-f-]{36}$/.test(patientId)) {
      setError('No patient selected');
      setLoading(false);
      return;
    }
    get<{ patient: Patient; consents?: ConsentSummary; screenings?: Screening[] }>(`/api/patients/${patientId}`)
      .then((res) => {
        setPatient(res.patient);
        setConsents(res.consents ?? null);
        // Known up front: an unfinished session to resume (the server re-checks on start).
        const open = res.screenings?.find((sc) => ACTIVE_STATUSES.includes(sc.status));
        setActiveSession(open ? { id: open.id, message: ACTIVE_SESSION_MESSAGE } : null);
      })
      .catch((err) => setError(err instanceof ApiError ? err.message : 'Unable to load the patient'))
      .finally(() => setLoading(false));
  }, [patientId]);

  async function start() {
    if (!patient || inFlight.current) return;
    inFlight.current = true; // one request per click, however fast
    setStarting(true);
    setError(null);
    const intent = `${patient.id}|${appointmentId ?? ''}|${laterality}`;
    if (requestKey.current?.for !== intent) requestKey.current = { for: intent, id: crypto.randomUUID() };
    try {
      // 201 = created; 200 + replayed = this same request already created it.
      const res = await post<{ screening: Screening; replayed?: boolean }>('/api/screenings', {
        patientId: patient.id,
        laterality,
        ...(appointmentId !== null ? { appointmentId } : {}),
        requestId: requestKey.current.id,
      });
      // Keep the Appointments list context for "Back to appointments" on the result.
      navigate(`/screenings/${res.screening.id}`, { state: returnState });
    } catch (err) {
      // The server is the gate: show the consent step when it asks for consent.
      if (err instanceof ApiError && err.code === 'CONSENT_REQUIRED') setServerConsentBlock(true);
      if (err instanceof ApiError && err.code === 'APPOINTMENT_HAS_SCREENING') {
        const id = (err.details as { screeningId?: number | null } | undefined)?.screeningId;
        if (typeof id === 'number') setExistingScreeningId(id);
      }
      // The appointment changed meanwhile (confirmed, cancelled, screened elsewhere): show its current state.
      if (err instanceof ApiError && err.code.startsWith('APPOINTMENT_')) void loadAppointment();
      if (err instanceof ApiError && err.code === 'ACTIVE_SCREENING_EXISTS') {
        const id = (err.details as { screeningId?: number | null } | undefined)?.screeningId;
        if (typeof id === 'number') setActiveSession({ id, message: err.message });
        else setError(err.message); // refused by the database guard; reload shows the session
      } else if (err instanceof ApiError) {
        setError(err.message);
      } else {
        // No answer (connection dropped, timeout): the start may or may not have happened.
        // The request id is kept, so trying again can't create a second session.
        setError("The server didn't answer. Try again: the same request is resent, so no second session is created.");
      }
      // A refused key is spent; anything else keeps it for the retry.
      if (err instanceof ApiError && err.code === 'REQUEST_ID_REUSED') requestKey.current = null;
      setStarting(false);
      inFlight.current = false;
    }
  }

  /** Pending appointment: the explicit, server-validated Confirm (same PATCH as the Appointments page). */
  async function confirmAppointment() {
    if (!appointment) return;
    setConfirmingAppointment(true);
    setError(null);
    try {
      await patch(`/api/appointments/${appointment.id}`, { status: 'confirmed' });
    } catch (err) {
      setError(err instanceof ApiError ? err.message : 'Unable to confirm the appointment');
    } finally {
      await loadAppointment();
      setConfirmingAppointment(false);
    }
  }

  if (loading) {
    return (
      <div className="hw-page">
        <Panel>
          <EmptyState title="Loading patient…" role="status" />
        </Panel>
      </div>
    );
  }
  if (role && !CAN_SCREEN.includes(role)) {
    return (
      <div className="hw-page">
        <PageHead title="New screening" />
        <Panel>
          <EmptyState
            title="Screening sessions are operated by health workers."
            hint={
              <Link to="/appointments" className="more">
                Back to appointments
              </Link>
            }
          />
        </Panel>
      </div>
    );
  }
  if (error && !patient) {
    return (
      <div className="hw-page">
        <PageHead title="New screening" />
        <Panel>
          <EmptyState
            role="alert"
            title={error}
            hint={
              <Link to="/patients" className="more">
                Find a patient
              </Link>
            }
          />
        </Panel>
      </div>
    );
  }

  const p = patient!;
  const careGranted = consents?.care.decision === 'granted';
  const consentBlocks = !careGranted && (consentRequired === true || serverConsentBlock);
  // Appointment problems that the server would refuse anyway (it re-checks on start).
  const linkedId = existingScreeningId ?? appointment?.screening?.id ?? null;
  // The appointment panel already offers this session when it is the appointment's own.
  const showActive = activeSession !== null && activeSession.id !== linkedId;
  // A malformed appointmentId is refused, never silently turned into a walk-in.
  const appointmentProblem: string | null =
    appointmentParam === null
      ? null
      : appointmentError
        ? appointmentError
        : !appointment
          ? 'Loading the appointment…'
          : appointment.patientId !== p.id
            ? 'This appointment belongs to a different patient. Go back to Appointments and start the screening from the right row.'
            : linkedId !== null
              ? 'A screening has already been started for this appointment.'
              : appointment.status === 'pending'
                ? 'This appointment is still Pending. Confirm it before starting its screening.'
                : appointment.status !== 'confirmed'
                  ? `This appointment is ${APPOINTMENT_STATUS_LABEL[appointment.status]} and can't take a new screening.`
                  : null;
  // Started from the Patient Record's Appointments card: back goes to the record.
  const recordReturn = patientRecordReturn(returnState, p.id);
  const backTo = recordReturn
    ? recordReturn.to
    : appointment
    ? appointmentsReturnPath(returnState, appointment.scheduledAt, tz)
    : returnState?.from && /^\/appointments(\?|$)/.test(returnState.from)
      ? returnState.from
      : `/patients/${p.id}`;
  return (
    <div className="hw-page" style={{ maxWidth: 880 }}>
      <PageHead title="New screening" sub="Confirm the patient, then choose the eye to screen first." />

      {appointmentParam !== null && (
        <Panel labelledBy="sn-appt">
          <PanelHeader id="sn-appt" icon={<IcCalendar />} title="Appointment">
            {appointment && <span className="chip">{APPOINTMENT_STATUS_LABEL[appointment.status]}</span>}
          </PanelHeader>
          {appointment && (
            <p className="t1" style={{ margin: '0 0 12px' }}>
              This screening belongs to {appointment.patientName}&apos;s appointment on{' '}
              <span className="tabular-nums">
                {clinicWallClock(appointment.scheduledAt, tz).toLocaleString('en-US', {
                  weekday: 'short',
                  month: 'short',
                  day: 'numeric',
                  year: 'numeric',
                  hour: 'numeric',
                  minute: '2-digit',
                })}
              </span>
              .
            </p>
          )}
          {appointmentProblem ? (
            <Note role={appointment || appointmentError ? 'alert' : 'status'} tone={appointment || appointmentError ? undefined : 'blue'}>
              {appointmentProblem}
            </Note>
          ) : (
            appointment &&
            appointmentDay(appointment.scheduledAt, tz) !== appointmentDay(new Date().toISOString(), tz) && (
              <Note tone="blue">This appointment is not scheduled for today. Check that you picked the right visit.</Note>
            )
          )}
          {appointment && (
            <div className="acts-row" style={{ marginTop: 14 }}>
              {linkedId !== null && (
                <Link to={`/screenings/${linkedId}`} state={returnState} className="btn">
                  Open Existing Screening
                </Link>
              )}
              {canConfirm && linkedId === null && appointment.status === 'pending' && appointment.patientId === p.id && (
                <button type="button" className="btn" disabled={confirmingAppointment} onClick={() => void confirmAppointment()}>
                  {confirmingAppointment ? 'Confirming…' : 'Confirm appointment'}
                </button>
              )}
              {linkedId === null && ['completed', 'declined', 'cancelled', 'no_show'].includes(appointment.status) && (
                <Link to={`/screenings/new?patientId=${p.id}`} state={recordReturn ? returnState : undefined} className="btn2">
                  Start a walk-in screening instead
                </Link>
              )}
              <Link to={backTo} state={recordReturn?.state ?? undefined} className="btn2">
                {recordReturn ? 'Back to patient record' : 'Back to appointments'}
              </Link>
            </div>
          )}
        </Panel>
      )}

      <Panel labelledBy="sn-patient">
        <PanelHeader id="sn-patient" icon={<IcUser />} title="Confirm patient">
          <span className="chip">Screening Session</span>
        </PanelHeader>
        <div className="cell2" style={{ marginBottom: 18 }}>
          <Avatar name={p.full_name} size="md" />
          <div style={{ minWidth: 0 }}>
            <p className="t1" style={{ margin: 0, fontSize: 17 }}>
              {p.full_name}
            </p>
            <p className="t2" style={{ margin: 0 }}>
              Patient ID: <span className="mono" style={{ color: '#0B2545' }}>{p.patient_code ?? 'Pending'}</span>
            </p>
          </div>
        </div>
        <dl className="kvg">
          <div>
            <dt>Date of Birth</dt>
            <dd className="tabular-nums">{p.dob}</dd>
          </div>
          <div>
            <dt>Age</dt>
            <dd className="tabular-nums">{ageOf(p.dob)} yrs</dd>
          </div>
          <div>
            <dt>Gender</dt>
            <dd style={{ textTransform: 'capitalize' }}>{p.gender}</dd>
          </div>
        </dl>
      </Panel>

      <Panel labelledBy="sn-consent">
        <PanelHeader id="sn-consent" icon={<IcFile />} orange title="Consent">
          <span className={`bd ${careGranted ? 'b-ok' : 'b-warn'}`}>{careGranted ? 'Care consent recorded' : 'Care consent needed'}</span>
        </PanelHeader>
        <dl className="kvg">
          <div>
            <dt>Screening and care (required)</dt>
            <dd>
              {consents?.care.decision
                ? `${DECISION_LABEL[consents.care.decision]} · notice ${consents.care.noticeVersion}`
                : 'Not recorded'}
            </dd>
          </div>
          <div>
            <dt>AI research use (optional)</dt>
            <dd>
              {consents?.research.decision
                ? `${DECISION_LABEL[consents.research.decision]} · notice ${consents.research.noticeVersion}`
                : 'Not recorded'}
            </dd>
          </div>
        </dl>
        {!careGranted && (
          <div style={{ marginTop: 14 }}>
            {consentBlocks ? (
              <Note role="alert">
                Record the patient&apos;s consent to screening and care before starting. Present the consent notice, let the patient
                (or their guardian) decide and sign. Declining research use does not prevent screening.
              </Note>
            ) : (
              <Note tone="blue">
                No care consent is recorded. This unit does not enforce it (development setting); production units refuse to start
                a screening without it.
              </Note>
            )}
          </div>
        )}
        {role && CAN_SCREEN.includes(role) && (
          <div className="acts-row" style={{ marginTop: 14 }}>
            <button type="button" className={careGranted ? 'btn2' : 'btn'} onClick={() => setConsentDialog(true)}>
              <IcFile />
              {careGranted ? 'Update consent' : 'Record consent'}
            </button>
          </div>
        )}
      </Panel>

      {consentDialog && (
        <ConsentDialog
          patient={p}
          onClose={() => setConsentDialog(false)}
          onRecorded={(next) => {
            setConsents(next);
            setConsentDialog(false);
            setServerConsentBlock(false);
            setError(null);
          }}
        />
      )}

      <Panel labelledBy="sn-eye">
        <PanelHeader id="sn-eye" icon={<IcEye />} orange title="Choose eye" />
        <div className="grid grid-cols-1 sm:grid-cols-3 gap-3" role="group" aria-labelledby="sn-eye">
          {(
            [
              ['od', 'Scan Right Eye', 'Right (OD)'],
              ['os', 'Scan Left Eye', 'Left (OS)'],
              ['unspecified', 'Unspecified', 'Choose later'],
            ] as const
          ).map(([key, label, sub]) => (
            <button
              key={key}
              type="button"
              aria-pressed={laterality === key}
              onClick={() => setLaterality(key)}
              className={laterality === key ? 'choice on' : 'choice'}
            >
              {label}
              <span className="t2">{sub}</span>
            </button>
          ))}
        </div>

        {showActive && (
          <div style={{ marginTop: 16 }}>
            <Note role="alert">
              {activeSession.message}{' '}
              <Link to={`/screenings/${activeSession.id}`} state={returnState} className="btn2 sm" style={{ marginLeft: 8 }}>
                Open Existing Screening
              </Link>
            </Note>
          </div>
        )}
        {error && (
          <div style={{ marginTop: 16 }}>
            <Note role="alert">{error}</Note>
          </div>
        )}

        <div className="acts-row" style={{ justifyContent: 'flex-end', marginTop: 22 }}>
          <Link to={backTo} state={recordReturn?.state ?? undefined} className="btn2">
            Cancel
          </Link>
          <button
            type="button"
            disabled={starting || consentBlocks || appointmentProblem !== null || activeSession !== null}
            title={
              consentBlocks
                ? 'Record care consent first'
                : (appointmentProblem ?? (activeSession ? 'Finish or cancel the unfinished session first' : undefined))
            }
            onClick={() => void start()}
            className="btn"
          >
            {starting ? 'Starting…' : 'Start Session'}
            <IcChevronRight />
          </button>
        </div>
      </Panel>
    </div>
  );
}
