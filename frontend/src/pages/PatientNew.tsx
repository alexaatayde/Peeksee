import { useState } from 'react';
import { Link, useNavigate } from 'react-router-dom';
import { ApiError, post } from '../lib/api';
import { queueWrite } from '../lib/offline/store';
import { syncNow } from '../lib/offline/sync';
import type { Patient } from '../lib/types';
import { useAuth } from '../stores/auth';
import { useConnectivity } from '../stores/connectivity';
import { PatientForm, type PatientFormValues } from './PatientForm';

const CAN_WRITE = ['superadmin', 'admin', 'healthworker'];

/** Walk-in patient creation by an operator (healthworker/admin/superadmin).
 *  Offline-supported: without a connection to the Pi the registration is
 *  queued (encrypted) and syncs automatically once the connection returns. */
export function PatientNew() {
  const navigate = useNavigate();
  const role = useAuth((s) => s.user?.role);
  const online = useConnectivity((s) => s.online);
  const [savedOffline, setSavedOffline] = useState(false);

  if (role && !CAN_WRITE.includes(role)) {
    return (
      <div className="mx-auto w-full max-w-3xl">
        <div className="bg-white shadow-soft-card border border-slate-200/80 rounded-2xl p-10 text-center space-y-3">
          <p className="text-sm font-semibold text-slate-700">Patients self-register from the Patient Portal.</p>
          <Link to="/appointments" className="text-xs font-semibold text-[#185699] hover:underline inline-block">
            Back to appointments
          </Link>
        </div>
      </div>
    );
  }

  return (
    <div className="mx-auto w-full max-w-3xl space-y-3.5">
      {savedOffline && (
        <div className="bg-white shadow-soft-card border border-sky-200 rounded-2xl p-5 space-y-2" role="status">
          <div className="flex items-center gap-2">
            <span className="material-symbols-outlined text-[20px] text-sky-700" aria-hidden>
              cloud_upload
            </span>
            <p className="text-sm font-semibold text-sky-900">Registration saved on this device</p>
          </div>
          <p className="text-xs text-slate-600 leading-relaxed">
            PeekSee is offline. The registration is queued (encrypted) and will sync automatically — the patient will
            appear as <strong>Pending</strong> in the directory once the connection returns.
          </p>
          <Link to="/appointments" className="text-xs font-semibold text-[#185699] hover:underline inline-block">
            Back to appointments
          </Link>
        </div>
      )}
      <PatientForm
        submitLabel="Create Patient"
        onCancel={() => navigate('/appointments')}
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
