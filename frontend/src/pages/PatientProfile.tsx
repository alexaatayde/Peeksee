import { useCallback, useEffect, useState } from 'react';
import { Link, useNavigate, useParams } from 'react-router-dom';
import { StatusBadge } from '../components/Badges';
import { ApiError, get, patch, post } from '../lib/api';
import type { Patient, Screening } from '../lib/types';
import { ageOf } from '../lib/types';
import { useAuth } from '../stores/auth';
import { PatientForm, type PatientFormValues } from './PatientForm';

const CAN_VERIFY = ['superadmin', 'admin'];
const CAN_DELETE = ['superadmin', 'admin'];
const CAN_WRITE = ['superadmin', 'admin', 'healthworker'];
const CAN_SCREEN = ['superadmin', 'admin', 'healthworker'];

/** Patient profile: Stitch patient-information card + session history +
 *  verification (admin) and screening entry points. */
export function PatientProfile() {
  const { id } = useParams<{ id: string }>();
  const role = useAuth((s) => s.user?.role);
  const navigate = useNavigate();

  const [patient, setPatient] = useState<Patient | null>(null);
  const [screenings, setScreenings] = useState<Screening[]>([]);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [editing, setEditing] = useState(false);
  const [verifying, setVerifying] = useState(false);
  const [verifyDialog, setVerifyDialog] = useState(false);
  const [verifyError, setVerifyError] = useState<string | null>(null);
  const [deleteConfirm, setDeleteConfirm] = useState(false);
  const [deleting, setDeleting] = useState(false);

  const load = useCallback(async () => {
    setLoading(true);
    setError(null);
    try {
      const res = await get<{ patient: Patient; screenings: Screening[] }>(`/api/patients/${id}`);
      setPatient(res.patient);
      setScreenings(res.screenings);
    } catch (err) {
      setError(err instanceof ApiError ? err.message : 'Unable to load the patient record');
    } finally {
      setLoading(false);
    }
  }, [id]);

  useEffect(() => {
    void load();
  }, [load]);

  async function onVerify() {
    setVerifying(true);
    setVerifyError(null);
    try {
      const res = await post<{ patient: Patient }>(`/api/patients/${id}/verify`);
      setPatient(res.patient);
      setVerifyDialog(false);
      await load();
    } catch (err) {
      setVerifyError(err instanceof ApiError ? err.message : 'Verification failed');
    } finally {
      setVerifying(false);
    }
  }

  async function onDelete() {
    setDeleting(true);
    try {
      await fetch(`/api/patients/${id}`, { method: 'DELETE', credentials: 'same-origin' });
      navigate('/patients');
    } catch {
      setDeleteConfirm(false);
      setDeleting(false);
    }
  }

  if (loading) {
    return (
      <div className="mx-auto w-full max-w-7xl py-10 text-center text-xs text-slate-400">Loading patient record…</div>
    );
  }
  if (error || !patient) {
    return (
      <div className="mx-auto w-full max-w-7xl">
        <div className="bg-white shadow-soft-card border border-slate-200/80 rounded-2xl p-10 text-center">
          <p role="alert" className="text-sm font-semibold text-rose-700">
            {error ?? 'Patient not found'}
          </p>
          <Link to="/patients" className="text-xs font-semibold text-[#185699] hover:underline mt-2 inline-block">
            Back to patients
          </Link>
        </div>
      </div>
    );
  }

  return (
    <div className="mx-auto space-y-4 w-full max-w-7xl">
      {editing ? (
        <PatientForm
          initial={patient}
          submitLabel="Save Changes"
          onCancel={() => setEditing(false)}
          onSubmit={async (values: PatientFormValues) => {
            const res = await patch<{ patient: Patient }>(`/api/patients/${id}`, {
              fullName: values.fullName,
              dob: values.dob,
              gender: values.gender,
              phone: values.phone || undefined,
              email: values.email || undefined,
              address: values.address || undefined,
            });
            setPatient(res.patient);
            setEditing(false);
          }}
        />
      ) : (
        <div className="bg-white shadow-soft-card border border-slate-200/80 rounded-2xl overflow-hidden">
          {/* Header: patient identity + actions */}
          <div className="px-6 py-5 border-b border-slate-100 flex flex-wrap items-center justify-between gap-3">
            <div className="flex items-center gap-3.5">
              <div className="relative shrink-0">
                <div className="w-12 h-12 rounded-full border-2 border-slate-300 bg-sky-50 flex items-center justify-center font-bold text-sky-800 text-sm ring-2 ring-white shadow-inner">
                  {patient.full_name
                    .split(/\s+/)
                    .slice(0, 2)
                    .map((s) => s[0]?.toUpperCase() ?? '')
                    .join('')}
                </div>
                <span className="absolute bottom-0 right-0 w-3 h-3 bg-emerald-500 rounded-full ring-2 ring-white" />
              </div>
              <div>
                <div className="flex items-center gap-1.5">
                  <h3 className="text-lg font-bold text-slate-900 leading-snug">{patient.full_name}</h3>
                  <span className="text-sky-600 font-semibold text-base leading-none">
                    {patient.gender === 'male' ? '♂' : patient.gender === 'female' ? '♀' : ''}
                  </span>
                </div>
                <p className="text-xs font-medium text-slate-500 mt-0.5">
                  Patient ID: <span className="font-mono font-semibold text-slate-700">{patient.patient_code ?? 'Not issued yet'}</span>
                </p>
              </div>
            </div>
            <div className="flex items-center gap-2 flex-wrap">
              <StatusBadge status={patient.status} />
              {role && CAN_SCREEN.includes(role) && (
                <Link
                  to={`/screenings/new?patientId=${patient.id}`}
                  className="inline-flex items-center gap-1.5 px-3.5 py-2 bg-[#185699] hover:bg-[#154c84] text-white text-xs font-semibold rounded-xl shadow-sm transition touch-target"
                >
                  <span className="material-symbols-outlined text-[16px]">visibility</span>
                  Start Screening
                </Link>
              )}
              {role && CAN_VERIFY.includes(role) && !patient.patient_code && (
                <button
                  type="button"
                  onClick={() => setVerifyDialog(true)}
                  className="inline-flex items-center gap-1.5 px-3.5 py-2 border border-emerald-500 text-emerald-700 bg-emerald-50/60 hover:bg-emerald-100 transition rounded-xl text-xs font-semibold touch-target"
                >
                  <span className="material-symbols-outlined text-[16px]">verified</span>
                  Verify &amp; Issue Patient ID
                </button>
              )}
              {role && CAN_WRITE.includes(role) && (
                <button
                  type="button"
                  onClick={() => setEditing(true)}
                  className="inline-flex items-center gap-1.5 px-3.5 py-2 border border-slate-200 bg-white hover:bg-slate-50 text-slate-700 text-xs font-semibold rounded-xl shadow-xs transition touch-target"
                >
                  <svg className="w-3.5 h-3.5" fill="none" stroke="currentColor" viewBox="0 0 24 24">
                    <path
                      d="M11 5H6a2 2 0 00-2 2v11a2 2 0 002 2h11a2 2 0 002-2v-5m-1.414-9.414a2 2 0 112.828 2.828L11.828 15H9v-2.828l8.586-8.586z"
                      strokeLinecap="round"
                      strokeLinejoin="round"
                      strokeWidth="2"
                    />
                  </svg>
                  Edit
                </button>
              )}
              {role && CAN_DELETE.includes(role) && (
                <button
                  type="button"
                  onClick={() => setDeleteConfirm(true)}
                  className="inline-flex items-center gap-1.5 px-3.5 py-2 border border-rose-200 bg-rose-50 hover:bg-rose-100 text-rose-700 text-xs font-semibold rounded-xl shadow-xs transition touch-target"
                >
                  Delete
                </button>
              )}
            </div>
          </div>

          <div className="grid grid-cols-1 lg:grid-cols-12">
            {/* Patient information (Stitch patient-info card) */}
            <div className="lg:col-span-5 border-r border-slate-100 p-6 space-y-5">
              <section>
                <div className="flex items-center gap-2 pb-2.5 border-b border-slate-100 text-slate-900">
                  <svg className="w-5 h-5 text-sky-700" fill="none" stroke="currentColor" viewBox="0 0 24 24">
                    <path
                      d="M16 7a4 4 0 11-8 0 4 4 0 018 0zM12 14a7 7 0 00-7 7h14a7 7 0 00-7-7z"
                      strokeLinecap="round"
                      strokeLinejoin="round"
                      strokeWidth="1.8"
                    />
                  </svg>
                  <h4 className="text-sm font-bold tracking-tight text-slate-800">Patient Information</h4>
                </div>
                <div className="mt-3 grid grid-cols-2 gap-x-4 gap-y-2.5 text-xs">
                  {[
                    ['Full Name', patient.full_name],
                    ['Date of Birth', patient.dob],
                    ['Age', `${ageOf(patient.dob)} yrs`],
                    ['Gender', patient.gender.charAt(0).toUpperCase() + patient.gender.slice(1)],
                    ['Contact Number', patient.phone ?? '—'],
                    ['Email', patient.email ?? '—'],
                  ].map(([label, value]) => (
                    <div key={label}>
                      <span className="text-[10px] font-bold text-slate-400 uppercase tracking-wider block">{label}</span>
                      <span className="font-semibold text-slate-800 block mt-0.5 tabular-nums">{value}</span>
                    </div>
                  ))}
                  <div className="col-span-2 mt-0.5">
                    <span className="text-[10px] font-bold text-slate-400 uppercase tracking-wider block">Address</span>
                    <span className="font-semibold text-slate-800 leading-snug block">{patient.address ?? '—'}</span>
                  </div>
                </div>
              </section>

              <section>
                <div className="flex items-center justify-between mb-2">
                  <div className="flex items-center gap-1.5">
                    <svg className="w-3.5 h-3.5 text-slate-500" fill="none" stroke="currentColor" viewBox="0 0 24 24">
                      <path
                        d="M12 8v4l3 3m6-3a9 9 0 11-18 0 9 9 0 0118 0z"
                        strokeLinecap="round"
                        strokeLinejoin="round"
                        strokeWidth="1.8"
                      />
                    </svg>
                    <h4 className="text-[11px] font-bold uppercase tracking-wider text-slate-700">Session History</h4>
                  </div>
                  <span className="text-[11px] text-slate-400 font-medium">{screenings.length} Sessions Recorded</span>
                </div>
                <div className="space-y-2">
                  {screenings.length === 0 && (
                    <p className="text-xs text-slate-500 bg-slate-50/80 border border-slate-100 rounded-xl p-3">
                      No screening sessions yet.
                    </p>
                  )}
                  {screenings.map((s) => (
                    <Link
                      key={s.id}
                      to={`/screenings/${s.id}`}
                      className="p-2.5 rounded-xl bg-white border border-slate-200 shadow-xs flex items-center justify-between hover:border-slate-300 transition duration-200"
                    >
                      <div className="min-w-0">
                        <div className="flex items-center gap-2">
                          <span className="text-[11px] font-mono font-bold text-slate-700">{s.screening_code}</span>
                        </div>
                        <div className="text-[10px] text-slate-400 mt-1 flex items-center gap-1.5">
                          <span className="tabular-nums">{s.created_at.slice(0, 10)}</span>
                          <span className="">•</span>
                          <span className="uppercase">{s.laterality}</span>
                        </div>
                      </div>
                      <div className="flex items-center gap-2">
                        <StatusBadge status={s.status} />
                        <span className="text-[10px] font-semibold px-1.5 py-0.5 rounded-md hover:bg-sky-50 transition leading-none shrink-0 text-[#185699]">
                          View Details →
                        </span>
                      </div>
                    </Link>
                  ))}
                </div>
              </section>
            </div>

            {/* Right pane: placeholder for the Phase 2+ report preview */}
            <div className="lg:col-span-7 bg-[#f8f9ff] p-6 flex flex-col items-center justify-center text-center">
              <span className="material-symbols-outlined text-slate-300" style={{ fontSize: 56 }}>
                description
              </span>
              <p className="text-sm font-semibold text-slate-700 mt-2">Report preview arrives in Phase 2 (reports)</p>
              <p className="text-xs text-slate-500 mt-1 max-w-sm leading-relaxed">
                The preliminary cataract screening report layout — per-eye findings, AI classification, and confidence —
                is built in the next increment.
              </p>
            </div>
          </div>
        </div>
      )}

      {/* Verify dialog */}
      {verifyDialog && (
        <div className="fixed inset-0 z-50 flex items-center justify-center bg-slate-900/40 backdrop-blur-sm p-4" role="dialog" aria-modal="true">
          <div className="relative max-w-md w-full bg-white rounded-2xl shadow-2xl border border-slate-200/90 overflow-hidden">
            <div className="px-6 py-4 border-b border-slate-100 flex items-center justify-between bg-slate-50/40">
              <h3 className="text-base font-bold text-slate-900">Verify Identity &amp; Issue Patient ID</h3>
              <button
                type="button"
                aria-label="Close dialog"
                onClick={() => setVerifyDialog(false)}
                className="w-8 h-8 rounded-full bg-slate-100 hover:bg-slate-200 text-slate-400 hover:text-slate-700 transition flex items-center justify-center"
              >
                <svg className="w-4 h-4" fill="none" stroke="currentColor" viewBox="0 0 24 24">
                  <path d="M6 18L18 6M6 6l12 12" strokeLinecap="round" strokeLinejoin="round" strokeWidth="2" />
                </svg>
              </button>
            </div>
            <div className="p-6 space-y-4">
              <p className="text-xs text-slate-600 leading-relaxed">
                Confirm that <strong className="text-slate-900">{patient.full_name}</strong> has presented valid
                identification. Verifying issues the Patient ID <strong className="font-mono">P###</strong> and
                activates the patient&apos;s account. This action is audit-logged.
              </p>
              <div className="p-3 bg-slate-50 border border-slate-200 rounded-xl text-xs space-y-1.5">
                <div className="flex justify-between"><span className="text-slate-500">Name</span><span className="font-semibold text-slate-800">{patient.full_name}</span></div>
                <div className="flex justify-between"><span className="text-slate-500">Date of birth</span><span className="font-semibold text-slate-800 tabular-nums">{patient.dob}</span></div>
                <div className="flex justify-between"><span className="text-slate-500">Address</span><span className="font-semibold text-slate-800">{patient.address ?? '—'}</span></div>
              </div>
              {verifyError && (
                <p role="alert" className="text-xs font-medium text-rose-700 bg-rose-50 border border-rose-200 rounded-xl px-3 py-2.5">
                  {verifyError}
                </p>
              )}
              <div className="flex items-center gap-2.5 pt-1">
                <button
                  type="button"
                  onClick={() => setVerifyDialog(false)}
                  className="px-4 py-2 rounded-full border border-slate-200 text-xs font-semibold text-slate-600 hover:bg-slate-50 transition leading-none shadow-xs"
                >
                  Cancel
                </button>
                <button
                  type="button"
                  disabled={verifying}
                  onClick={() => void onVerify()}
                  className="flex-1 inline-flex items-center justify-center gap-1.5 px-4 py-2 rounded-full text-xs font-semibold text-white shadow-sm hover:opacity-95 transition leading-none bg-[#185699] disabled:opacity-60"
                >
                  {verifying ? 'Issuing…' : 'Confirm & Issue Patient ID'}
                  <span className="material-symbols-outlined text-[16px]">verified</span>
                </button>
              </div>
            </div>
          </div>
        </div>
      )}

      {/* Delete confirm */}
      {deleteConfirm && (
        <div className="fixed inset-0 z-50 flex items-center justify-center bg-slate-900/40 backdrop-blur-sm p-4" role="dialog" aria-modal="true">
          <div className="relative max-w-sm w-full bg-white rounded-2xl shadow-2xl border border-slate-200/90 overflow-hidden p-6 space-y-4">
            <h3 className="text-base font-bold text-slate-900">Delete patient record?</h3>
            <p className="text-xs text-slate-600 leading-relaxed">
              This deactivates <strong className="text-slate-900">{patient.full_name}</strong>&apos;s record (soft
              delete — history is retained for auditing). Screening data is not removed.
            </p>
            <div className="flex items-center gap-2.5">
              <button
                type="button"
                onClick={() => setDeleteConfirm(false)}
                className="px-4 py-2 rounded-full border border-slate-200 text-xs font-semibold text-slate-600 hover:bg-slate-50 transition leading-none shadow-xs"
              >
                Cancel
              </button>
              <button
                type="button"
                disabled={deleting}
                onClick={() => void onDelete()}
                className="flex-1 inline-flex items-center justify-center px-4 py-2 rounded-full text-xs font-semibold text-white shadow-sm transition leading-none bg-rose-600 hover:bg-rose-700 disabled:opacity-60"
              >
                {deleting ? 'Deleting…' : 'Delete Record'}
              </button>
            </div>
          </div>
        </div>
      )}
    </div>
  );
}
