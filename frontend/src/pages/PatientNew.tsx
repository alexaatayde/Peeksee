import { useState } from 'react';
import { Link, useLocation, useNavigate } from 'react-router-dom';
import type { BookingReturn } from '../components/hw/BookAppointmentDialog';
import { ApiError, post } from '../lib/api';
import { queueWrite } from '../lib/offline/store';
import { syncNow } from '../lib/offline/sync';
import type { DuplicateCandidate, InvitationStatus, Patient } from '../lib/types';
import { useCan } from '../lib/useCan';
import { useAuth } from '../stores/auth';
import { useConnectivity } from '../stores/connectivity';
import { Note, Panel } from '../components/admin/ui';
import { EmptyState, PageHead } from '../components/hw/ui';
import { PatientForm, type PatientFormValues } from './PatientForm';

const CAN_WRITE = ['superadmin', 'admin', 'healthworker'];

/** Walk-in patient creation by an operator (healthworker/admin/superadmin).
 *  Offline-supported: without a connection to the Pi the registration is
 *  queued (encrypted) and syncs automatically once the connection returns. */
export function PatientNew() {
  const navigate = useNavigate();
  // Opened from the Appointments booking dialog (M7a): go back to it afterwards.
  const bookingReturn = (useLocation().state as { bookingReturn?: BookingReturn } | null)?.bookingReturn;
  const role = useAuth((s) => s.user?.role);
  const online = useConnectivity((s) => s.online);
  const [savedOffline, setSavedOffline] = useState(false);
  const canInvite = useCan('patients.invite');
  const [invite, setInvite] = useState(true);
  /** Possible duplicates the server found; registering needs an explicit "different person". */
  const [review, setReview] = useState<{ matches: DuplicateCandidate[]; payload: Record<string, unknown> } | null>(null);
  const [reviewBusy, setReviewBusy] = useState(false);
  const [reviewError, setReviewError] = useState<string | null>(null);

  async function create(body: Record<string, unknown>) {
    const res = await post<{ patient: Patient; invitation?: InvitationStatus }>('/api/patients', body);
    if (bookingReturn) {
      // Back to the booking dialog with the new record selected.
      const { id, full_name, patient_code, dob } = res.patient;
      navigate('/appointments', { state: { book: { ...bookingReturn, patient: { id, full_name, patient_code, dob } } } });
      return;
    }
    // The record shows the invitation's account and email status.
    navigate(`/patients/${res.patient.id}`);
  }

  async function registerAnyway() {
    if (!review) return;
    setReviewBusy(true);
    setReviewError(null);
    try {
      await create({ ...review.payload, duplicatesReviewed: true });
      setReview(null);
    } catch (err) {
      setReviewError(err instanceof ApiError ? err.message : 'Unable to save the patient. Try again.');
    } finally {
      setReviewBusy(false);
    }
  }

  if (role && !CAN_WRITE.includes(role)) {
    return (
      <div className="hw-page">
        <PageHead title="New patient" />
        <Panel>
          <EmptyState
            title="Patients self-register from the Patient Portal."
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

  return (
    <div className="hw-page">
      <PageHead
        title="Register patient"
        sub="Walk-in registration. Required fields are marked *. You can start a screening from the patient record once it is saved."
      />
      {savedOffline && (
        <Note tone="blue" role="status">
          <b>Registration saved on this device.</b> PeekSee is offline. The registration is queued (encrypted) and will
          sync automatically — the patient receives a Patient ID as soon as it reaches PeekSee.{' '}
          <Link to="/patients" className="more" style={{ minHeight: 0 }}>
            Back to patients
          </Link>
        </Note>
      )}
      {review && (
        <Panel labelledBy="dup-h">
          <h2 id="dup-h" className="h2" style={{ margin: 0 }}>
            Possible duplicate — check before registering
          </h2>
          <p className="t2" style={{ fontSize: 14, lineHeight: 1.55 }}>
            {review.matches.length === 1 ? 'A record' : `${review.matches.length} records`} with the same date of birth and the same name or
            phone number already {review.matches.length === 1 ? 'exists' : 'exist'}. If this is the same person, open that record instead of
            creating a new one. Records are never merged automatically.
          </p>
          <ul aria-label="Matching records" style={{ listStyle: 'none', padding: 0, margin: '0 0 12px', display: 'grid', gap: 8 }}>
            {review.matches.map((m) => (
              <li key={m.id} style={{ display: 'flex', gap: 10, flexWrap: 'wrap', alignItems: 'baseline' }}>
                <Link to={`/patients/${m.id}`} className="more" style={{ minHeight: 0 }}>
                  {m.full_name}
                </Link>
                <span className="mono t2">{m.patient_code ?? 'ID pending'}</span>
                <span className="tabular-nums t2">born {m.dob}</span>
                <span className="t2">{m.reason === 'name_and_dob' ? 'same name' : 'same phone'}</span>
                <span className="t2">{m.account === 'none' ? 'no portal account' : m.account === 'linked' ? 'portal account linked' : 'portal account not linked'}</span>
              </li>
            ))}
          </ul>
          {reviewError && <Note role="alert">{reviewError}</Note>}
          <div className="acts-row">
            <button type="button" className="btn2" onClick={() => setReview(null)} disabled={reviewBusy}>
              Back to the form
            </button>
            <button type="button" className="btn" onClick={() => void registerAnyway()} disabled={reviewBusy}>
              {reviewBusy ? 'Saving…' : 'Different person — register anyway'}
            </button>
          </div>
        </Panel>
      )}
      <PatientForm
        extra={
          canInvite
            ? ({ email }) => (
                <label style={{ display: 'flex', alignItems: 'flex-start', gap: 10, fontSize: 14, lineHeight: 1.5 }}>
                  <input
                    type="checkbox"
                    checked={invite && !!email && online}
                    disabled={!email || !online}
                    onChange={(e) => setInvite(e.target.checked)}
                    aria-describedby="invite-hint"
                  />
                  <span>
                    Email the patient an invitation to activate their Patient Portal account
                    <span id="invite-hint" className="t2" style={{ display: 'block', fontSize: 13 }}>
                      {!online
                        ? 'Available when PeekSee is online. You can send it later from the patient record.'
                        : !email
                          ? 'Enter an email address to send an invitation.'
                          : 'The patient chooses their own password from a one-time link (valid 24 hours). You never see or set it.'}
                    </span>
                  </span>
                </label>
              )
            : undefined
        }
        submitLabel="Create Patient"
        onCancel={() => (bookingReturn ? navigate('/appointments', { state: { book: bookingReturn } }) : navigate('/patients'))}
        onSubmit={async (values: PatientFormValues) => {
          const payload = {
            fullName: values.fullName,
            dob: values.dob,
            gender: values.gender,
            phone: values.phone || undefined,
            email: values.email || undefined,
            address: values.address || undefined,
          };
          if (!online) {
            // Offline registration: queue as a pending write (idempotency key).
            await queueWrite({
              clientUuid: crypto.randomUUID(),
              op: 'patient_create',
              data: payload,
              updatedAt: new Date().toISOString(),
              createdAt: Date.now(),
            });
            setSavedOffline(true);
            return;
          }
          const body = { ...payload, invite: canInvite && invite && !!payload.email };
          try {
            await create(body);
          } catch (err) {
            if (err instanceof ApiError && err.code === 'POSSIBLE_DUPLICATE') {
              const matches = (err.details as { matches?: DuplicateCandidate[] } | undefined)?.matches ?? [];
              setReviewError(null);
              setReview({ matches, payload: body });
              return;
            }
            if (err instanceof ApiError && !navigator.onLine) {
              await queueWrite({
                clientUuid: crypto.randomUUID(),
                op: 'patient_create',
                data: payload,
                updatedAt: new Date().toISOString(),
                createdAt: Date.now(),
              });
              setSavedOffline(true);
              void syncNow();
              return;
            }
            throw err;
          }
        }}
      />
    </div>
  );
}
