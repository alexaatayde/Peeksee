import { useState } from 'react';
import { Link, useLocation, useNavigate } from 'react-router-dom';
import type { BookingReturn } from '../components/hw/BookAppointmentDialog';
import { ApiError, post } from '../lib/api';
import { queueWrite } from '../lib/offline/store';
import { syncNow } from '../lib/offline/sync';
import type { Patient } from '../lib/types';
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
      <PatientForm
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
          try {
            const res = await post<{ patient: Patient }>('/api/patients', payload);
            if (bookingReturn) {
              // Back to the booking dialog with the new record selected.
              const { id, full_name, patient_code, dob } = res.patient;
              navigate('/appointments', { state: { book: { ...bookingReturn, patient: { id, full_name, patient_code, dob } } } });
              return;
            }
            navigate(`/patients/${res.patient.id}`);
          } catch (err) {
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
