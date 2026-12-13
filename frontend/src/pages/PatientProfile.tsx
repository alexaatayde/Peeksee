import { useCallback, useEffect, useState } from 'react';
import { Link, useLocation, useNavigate, useParams } from 'react-router-dom';
import { ConflictChip, StatusBadge, SyncBadge } from '../components/Badges';
import { api, ApiError, get, post } from '../lib/api';
import { cachePatient, cachedPatient, pendingWritesFor, statusOf } from '../lib/offline/store';
import { savePatientEdit } from '../lib/patientEdit';
import type { EmailVerification, Patient, PatientAccount, Screening } from '../lib/types';
import { ageOf } from '../lib/types';
import { useAuth } from '../stores/auth';
import { useCan } from '../lib/useCan';
import { IcChevronRight, IcClock, IcEdit, IcEye, IcMail, IcTrash, IcUser } from '../components/admin/icons';
import { Field, Modal, Note, Panel, PanelHeader } from '../components/admin/ui';
import { Avatar, EmptyState, PageHead } from '../components/hw/ui';
import { AccountLinkCard } from '../components/hw/AccountLinkCard';
import { InvitationCard } from '../components/hw/InvitationCard';
import { ConsentCard } from '../components/hw/ConsentCard';
import { PatientAppointmentsCard } from '../components/hw/PatientAppointmentsCard';
import { PatientForm, type PatientFormValues } from './PatientForm';
import { clinicWallClock, useClinicTimeZone } from '../lib/clinicTime';
import { patientRecordState } from '../lib/appointmentScreening';

// Email-verification override (offline units). The Patient ID is assigned
// automatically at registration, so there is no manual verify step.
const CAN_OVERRIDE_EMAIL = ['superadmin', 'admin'];
const CAN_DELETE = ['superadmin', 'admin'];

/** Patient record: details + session history, email override (admin) and
 *  the Start Screening entry point. */

export function PatientProfile() {
  const { id } = useParams<{ id: string }>();
  const role = useAuth((s) => s.user?.role);
  // Clinic capabilities (lib/capabilities.ts, P3): demographics and the online
  // account are front-desk work; screening is clinical; consent is both.
  const canEdit = useCan('patients.edit');
  const canScreen = useCan('screening.operate');
  const canRecordConsent = useCan('consent.record');
  const canSeeScreenings = useCan('screening.view');
  const canInvite = useCan('patients.invite');
  const tz = useClinicTimeZone();
  const navigate = useNavigate();
  const location = useLocation();
  // Opened from the Patient List: go back to the same search, filters and page.
  const fromState = (location.state as { from?: unknown } | null)?.from;
  const backTo = typeof fromState === 'string' && fromState.startsWith('/patients') ? fromState : '/patients';

  const [patient, setPatient] = useState<Patient | null>(null);
  const [screenings, setScreenings] = useState<Screening[]>([]);
  const [emailVerification, setEmailVerification] = useState<EmailVerification | null>(null);
  // Staff only: the in-person account link for this record (audit H1).
  const [account, setAccount] = useState<PatientAccount | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [offlineCached, setOfflineCached] = useState(false);
  const [pendingEdit, setPendingEdit] = useState(false);
  /** An offline edit to this record was refused or conflicted (audit M3). */
  const [editNeedsAttention, setEditNeedsAttention] = useState(false);
  const [editing, setEditing] = useState(false);
  // Manual email-verification override (offline units, Admin only).
  const [emailOverrideDialog, setEmailOverrideDialog] = useState(false);
  const [overrideReason, setOverrideReason] = useState('');
  const [overrideReasonError, setOverrideReasonError] = useState<string | null>(null);
  const [overriding, setOverriding] = useState(false);
  const [overrideError, setOverrideError] = useState<string | null>(null);
  const [deleteConfirm, setDeleteConfirm] = useState(false);
  const [deleting, setDeleting] = useState(false);
  const [deleteError, setDeleteError] = useState<string | null>(null);

  const load = useCallback(async () => {
    setLoading(true);
    setError(null);
    try {
      const res = await get<{
        patient: Patient;
        screenings: Screening[];
        emailVerification?: EmailVerification | null;
        account?: PatientAccount;
      }>(`/api/patients/${id}`);
      setPatient(res.patient);
      setScreenings(res.screenings);
      setEmailVerification(res.emailVerification ?? null);
      setAccount(res.account ?? null);
      // Populate the recent-record cache (offline record viewing).
      void cachePatient(res.patient);
      const queued = await pendingWritesFor(res.patient.id);
      setPendingEdit(queued.length > 0);
      setEditNeedsAttention(queued.some((w) => statusOf(w) !== 'pending'));
    } catch (err) {
      // Offline record viewing: fall back to the encrypted cache.
      if (!navigator.onLine) {
        const cached = await cachedPatient(id ?? '');
        if (cached) {
          setPatient(cached);
          setOfflineCached(true);
          setLoading(false);
          return;
        }
      }
      setError(err instanceof ApiError ? err.message : 'Unable to load the patient record');
    } finally {
      setLoading(false);
    }
  }, [id]);

  useEffect(() => {
    void load();
  }, [load]);

  /** Session History only, without reloading the page (an appointment-linked
   *  screening started or changed elsewhere). Not audited as a record view. */
  const refreshScreenings = useCallback(async () => {
    try {
      const res = await get<{ screenings: Screening[] }>(`/api/patients/${id}/screenings`);
      setScreenings(res.screenings);
    } catch {
      // Keep the list on screen; the next full load shows the current state.
    }
  }, [id]);

  /** Admin manual email-verification override (offline units). */
  async function onEmailOverride() {
    if (overrideReason.trim().length < 5) {
      setOverrideReasonError('Enter a reason for the override (at least 5 characters)');
      return;
    }
    setOverriding(true);
    setOverrideError(null);
    try {
      const res = await post<{ ok: boolean; emailVerification: EmailVerification }>(
        `/api/patients/${id}/verify-email`,
        { reason: overrideReason.trim() },
      );
      setEmailVerification(res.emailVerification);
      setEmailOverrideDialog(false);
      setOverrideReason('');
    } catch (err) {
      setOverrideError(err instanceof ApiError ? err.message : 'Unable to mark the email as verified');
    } finally {
      setOverriding(false);
    }
  }

  async function onDelete() {
    setDeleting(true);
    setDeleteError(null);
    try {
      // api() throws on any non-2xx response, so a refused or failed delete
      // never navigates away as if it had worked.
      await api(`/api/patients/${id}`, { method: 'DELETE' });
      navigate(backTo);
    } catch (err) {
      setDeleteError(err instanceof ApiError ? err.message : 'Unable to delete the patient record. Try again.');
      setDeleting(false);
    }
  }

  if (loading) {
    return (
      <div className="hw-page">
        <Panel>
          <EmptyState title="Loading patient record…" role="status" />
        </Panel>
      </div>
    );
  }
  if (error || !patient) {
    return (
      <div className="hw-page">
        <PageHead title="Patient record" />
        <Panel>
          <EmptyState
            role="alert"
            title={error ?? 'Patient not found'}
            hint={
              <Link to={backTo} className="more">
                Back to patients
              </Link>
            }
          />
        </Panel>
      </div>
    );
  }

  // Patient portal: results and reports stay hidden until the Patient ID is
  // issued (identity verification at the health center). Sign-in itself is
  // already allowed — email verification activates the account.
  const patientIdPending = role === 'patient' && !patient.patient_code;
  const genderText = patient.gender.charAt(0).toUpperCase() + patient.gender.slice(1);

  return (
    <div className="hw-page">
      {role !== 'patient' && (
        <Link to={backTo} className="more" style={{ alignSelf: 'flex-start' }}>
          ← Back to patients
        </Link>
      )}
      <div className="top">
        <div className="cell2" style={{ minWidth: 0, gap: 16 }}>
          <Avatar name={patient.full_name} size="md" />
          <div style={{ minWidth: 0 }}>
            <h1 className="h1">{patient.full_name}</h1>
            <p className="sub" style={{ marginTop: 4 }}>
              Patient ID <span className="mono" style={{ color: '#0B2545' }}>{patient.patient_code ?? 'Pending'}</span> ·{' '}
              {ageOf(patient.dob)} yrs · {genderText}
            </p>
          </div>
        </div>
        <div className="acts-row">
          {canEdit && !editing && (
            <button type="button" onClick={() => setEditing(true)} className="btn2">
              <IcEdit />
              Edit
            </button>
          )}
          {role && CAN_OVERRIDE_EMAIL.includes(role) && emailVerification?.linked && !emailVerification.verified && (
            <button
              type="button"
              onClick={() => {
                setOverrideError(null);
                setOverrideReasonError(null);
                setOverrideReason('');
                setEmailOverrideDialog(true);
              }}
              className="btn2"
            >
              <IcMail />
              Mark Email Verified
            </button>
          )}
          {role && CAN_DELETE.includes(role) && (
            <button
              type="button"
              onClick={() => {
                setDeleteError(null);
                setDeleteConfirm(true);
              }}
              className="btn2 danger"
            >
              Delete
            </button>
          )}
          {canScreen && (
            <Link to={`/screenings/new?patientId=${patient.id}`} className="btn">
              <IcEye />
              Start Screening
            </Link>
          )}
        </div>
      </div>

      {patientIdPending && (
        <Note>
          <b>Your Patient ID is still being assigned.</b> Patient IDs are assigned automatically when you register. If this
          message stays, please contact the health center. Screening results and reports appear once your Patient ID is
          assigned.
        </Note>
      )}
      {offlineCached && (
        <Note tone="blue" role="status">
          Offline — showing the record cached on this device. Changes sync automatically when the connection to PeekSee
          returns.
        </Note>
      )}
      {pendingEdit && !editing && editNeedsAttention && (
        <Note role="alert" icon={<ConflictChip note="An offline edit to this record needs review" />}>
          An offline edit to this record could not be synced and needs review.{' '}
          <Link to="/offline-changes">Review offline changes</Link>
        </Note>
      )}
      {pendingEdit && !editing && !editNeedsAttention && (
        <Note role="status" icon={<SyncBadge state="pending" title="An offline edit is waiting to sync" />}>
          An offline edit to this record is waiting to sync.
        </Note>
      )}

      {editing ? (
        <PatientForm
          initial={patient}
          submitLabel="Save Changes"
          onCancel={() => setEditing(false)}
          onSubmit={async (values: PatientFormValues) => {
            const result = await savePatientEdit(patient, values);
            if (result.status === 'saved') setPatient(result.patient);
            else setPendingEdit(true);
            setEditing(false);
          }}
        />
      ) : (
        <div className="hw-grid wide">
          <Panel labelledBy="pi-h">
            <PanelHeader id="pi-h" icon={<IcUser />} title="Patient Information">
              <span className="acts-row" style={{ gap: 8 }}>
                <StatusBadge status={patient.status} />
                {emailVerification?.linked && (
                  <span
                    className={`bd ${emailVerification.verified ? 'b-ok' : 'b-warn'}`}
                    title={
                      emailVerification.verified
                        ? emailVerification.verifiedAt
                          ? `Verified ${emailVerification.verifiedAt.slice(0, 10)}`
                          : 'Email verified'
                        : 'Email not verified'
                    }
                  >
                    {emailVerification.verified ? 'Email verified' : 'Email unverified'}
                  </span>
                )}
              </span>
            </PanelHeader>
            <dl className="kvg">
              {[
                ['Full Name', patient.full_name],
                ['Date of Birth', patient.dob],
                ['Age', `${ageOf(patient.dob)} yrs`],
                ['Gender', genderText],
                ['Contact Number', patient.phone ?? '—'],
                ['Email', patient.email ?? '—'],
              ].map(([label, value]) => (
                <div key={label}>
                  <dt>{label}</dt>
                  <dd className="tabular-nums">{value}</dd>
                </div>
              ))}
              <div className="full">
                <dt>Address</dt>
                <dd>{patient.address ?? '—'}</dd>
              </div>
            </dl>
          </Panel>

          {role && role !== 'patient' && !offlineCached && (
            <AccountLinkCard
              patient={patient}
              account={account}
              canLink={canEdit}
              onLinked={(next, nextAccount) => {
                // Updated in place: the record now shows the link without a full reload.
                setPatient(next);
                setAccount(nextAccount);
              }}
            />
          )}

          {canInvite && !offlineCached && <InvitationCard patientId={patient.id} />}

          {role && role !== 'patient' && !offlineCached && (
            <ConsentCard patient={patient} canRecord={canRecordConsent} />
          )}

          {role && role !== 'patient' && !offlineCached && (
            <PatientAppointmentsCard
              patientId={patient.id}
              listFrom={backTo}
              tz={tz}
              canScreen={canScreen}
              onScreeningChange={() => void refreshScreenings()}
            />
          )}

          {/* Session history: the patient's own, or clinical staff (never a Secretary). */}
          {!patientIdPending && (role === 'patient' || canSeeScreenings) && (
            <Panel labelledBy="sh-h">
              <PanelHeader id="sh-h" icon={<IcClock />} orange title="Session History">
                <span className="chip">{screenings.length} Sessions Recorded</span>
              </PanelHeader>
              <div className="stack tight">
                {screenings.length === 0 && (
                  <EmptyState
                    title="No screening sessions yet."
                    hint={canScreen ? 'Use Start Screening to begin the first one.' : undefined}
                  />
                )}
                {screenings.map((s) => (
                  <Link
                    key={s.id}
                    to={`/screenings/${s.id}`}
                    state={role !== 'patient' ? patientRecordState(patient.id, backTo) : undefined}
                    className="lrow"
                  >
                    <span style={{ minWidth: 0 }}>
                      <span className="t1 mono" style={{ display: 'block' }}>
                        {s.screening_code}
                      </span>
                      <span className="t2 tabular-nums">
                        {s.created_at.slice(0, 10)} · <span style={{ textTransform: 'uppercase' }}>{s.laterality}</span>
                        {s.appointment_scheduled_at
                          ? ` · Appointment ${clinicWallClock(s.appointment_scheduled_at, tz).toLocaleString('en-US', {
                              month: 'numeric',
                              day: 'numeric',
                              year: 'numeric',
                              hour: 'numeric',
                              minute: '2-digit',
                            })}`
                          : null}
                      </span>
                    </span>
                    <span className="acts-row" style={{ gap: 12 }}>
                      <StatusBadge status={s.status} />
                      <span className="more" style={{ minHeight: 0 }}>
                        View Details
                        <IcChevronRight size={16} />
                      </span>
                    </span>
                  </Link>
                ))}
              </div>
            </Panel>
          )}
        </div>
      )}

      {/* Manual email-verification override dialog (offline units) */}
      {emailOverrideDialog && (
        <Modal title="Mark Email as Verified" icon={<IcMail />} onClose={() => setEmailOverrideDialog(false)}>
          <p className="t2" style={{ fontSize: 14, lineHeight: 1.55 }}>
            This override confirms <b style={{ color: '#0B2545' }}>{patient.full_name}</b>&apos;s email address on the
            patient&apos;s behalf — for offline units where the verification email cannot be delivered. It is separate from
            identity verification (Patient ID) and is audit-logged. A reason is required.
          </p>
          <Field label="Reason for override" htmlFor="override-reason" error={overrideReasonError}>
            <textarea
              id="override-reason"
              rows={3}
              className="inp"
              style={{ minHeight: 110 }}
              value={overrideReason}
              onChange={(e) => {
                setOverrideReason(e.target.value);
                setOverrideReasonError(null);
              }}
              placeholder="e.g. Patient presented in person; the unit is offline and no email can be sent."
            />
          </Field>
          {overrideError && <Note role="alert">{overrideError}</Note>}
          <div className="acts-row" style={{ justifyContent: 'flex-end' }}>
            <button type="button" onClick={() => setEmailOverrideDialog(false)} className="btn2">
              Cancel
            </button>
            <button type="button" disabled={overriding} onClick={() => void onEmailOverride()} className="btn3">
              {overriding ? 'Confirming…' : 'Confirm Override'}
            </button>
          </div>
        </Modal>
      )}

      {/* Delete confirm */}
      {deleteConfirm && (
        <Modal title="Delete patient record?" icon={<IcTrash />} onClose={() => setDeleteConfirm(false)}>
          <p className="t2" style={{ fontSize: 14, lineHeight: 1.55 }}>
            This deactivates <b style={{ color: '#0B2545' }}>{patient.full_name}</b>&apos;s record (soft delete — history is
            retained for auditing). Screening data is not removed.
          </p>
          {deleteError && <Note role="alert">{deleteError}</Note>}
          <div className="acts-row" style={{ justifyContent: 'flex-end' }}>
            <button type="button" onClick={() => setDeleteConfirm(false)} className="btn2">
              Cancel
            </button>
            <button type="button" disabled={deleting} onClick={() => void onDelete()} className="btn-danger">
              {deleting ? 'Deleting…' : 'Delete Record'}
            </button>
          </div>
        </Modal>
      )}
    </div>
  );
}
