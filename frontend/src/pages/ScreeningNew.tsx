import { useEffect, useState } from 'react';
import { Link, useNavigate, useSearchParams } from 'react-router-dom';
import { ApiError, get, post } from '../lib/api';
import type { Patient, Screening } from '../lib/types';
import { ageOf } from '../lib/types';
import { useAuth } from '../stores/auth';

const CAN_SCREEN = ['superadmin', 'admin', 'healthworker'];

/** Session start: confirm the patient, choose the eye, create the screenings
 *  row (Stitch capture-modal left pane visual language). */
export function ScreeningNew() {
  const [searchParams] = useSearchParams();
  const patientId = Number(searchParams.get('patientId'));
  const navigate = useNavigate();
  const role = useAuth((s) => s.user?.role);

  const [patient, setPatient] = useState<Patient | null>(null);
  const [laterality, setLaterality] = useState<'od' | 'os' | 'unspecified'>('od');
  const [loading, setLoading] = useState(true);
  const [starting, setStarting] = useState(false);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    if (!Number.isFinite(patientId) || patientId <= 0) {
      setError('No patient selected');
      setLoading(false);
      return;
    }
    get<{ patient: Patient }>(`/api/patients/${patientId}`)
      .then((res) => setPatient(res.patient))
      .catch((err) => setError(err instanceof ApiError ? err.message : 'Unable to load the patient'))
      .finally(() => setLoading(false));
  }, [patientId]);

  async function start() {
    if (!patient) return;
    setStarting(true);
    setError(null);
    try {
      const res = await post<{ screening: Screening }>('/api/screenings', {
        patientId: patient.id,
        laterality,
      });
      navigate(`/screenings/${res.screening.id}`);
    } catch (err) {
      setError(err instanceof ApiError ? err.message : 'Unable to start the session');
      setStarting(false);
    }
  }

  if (loading) {
    return <div className="mx-auto w-full max-w-4xl py-10 text-center text-xs text-slate-400">Loading patient…</div>;
  }
  if (role && !CAN_SCREEN.includes(role)) {
    return (
      <div className="mx-auto w-full max-w-4xl">
        <div className="bg-white shadow-soft-card border border-slate-200/80 rounded-2xl p-10 text-center space-y-3">
          <p className="text-sm font-semibold text-slate-700">Screening sessions are operated by health workers.</p>
          <Link to="/appointments" className="text-xs font-semibold text-[#185699] hover:underline inline-block">
            Back to appointments
          </Link>
        </div>
      </div>
    );
  }
  if (error && !patient) {
    return (
      <div className="mx-auto w-full max-w-4xl">
        <div className="bg-white shadow-soft-card border border-slate-200/80 rounded-2xl p-10 text-center space-y-3">
          <p role="alert" className="text-sm font-semibold text-rose-700">{error}</p>
          <Link to="/appointments" className="text-xs font-semibold text-[#185699] hover:underline inline-block">
            Back to appointments
          </Link>
        </div>
      </div>
    );
  }

  return (
    <div className="mx-auto w-full max-w-4xl">
      <div className="bg-white rounded-2xl shadow-2xl border border-slate-200/90 overflow-hidden">
        <div className="p-6 flex flex-col justify-between space-y-5">
          <div className="flex items-center justify-between pb-3.5 border-b border-slate-200/80">
            <div className="flex items-center gap-3">
              <div className="w-11 h-11 rounded-full border border-slate-200 bg-sky-50 flex items-center justify-center font-bold text-sky-800 text-sm ring-2 ring-white shadow-inner shrink-0">
                {patient!.full_name
                  .split(/\s+/)
                  .slice(0, 2)
                  .map((s) => s[0]?.toUpperCase() ?? '')
                  .join('')}
              </div>
              <div>
                <div className="flex items-center gap-1.5">
                  <h3 className="text-base font-bold text-slate-900 leading-tight">{patient!.full_name}</h3>
                  <span className="text-sky-600 font-semibold text-sm leading-none">
                    {patient!.gender === 'male' ? '♂' : patient!.gender === 'female' ? '♀' : ''}
                  </span>
                </div>
                <p className="text-xs font-medium text-slate-500 mt-0.5">
                  Patient ID: <span className="font-mono font-semibold text-slate-700">{patient!.patient_code ?? 'Pending verification'}</span>
                </p>
              </div>
            </div>
            <span className="inline-flex items-center px-2.5 py-1 text-xs font-semibold border border-sky-300 text-sky-700 bg-sky-50/60 shadow-xs rounded-full">
              Screening Session
            </span>
          </div>

          <div className="py-1 space-y-2.5 flex-1 flex flex-col justify-center">
            <div className="flex items-center gap-2 text-slate-800">
              <svg className="w-4 h-4 text-sky-700 shrink-0" fill="none" stroke="currentColor" viewBox="0 0 24 24">
                <path
                  d="M16 7a4 4 0 11-8 0 4 4 0 018 0zM12 14a7 7 0 00-7 7h14a7 7 0 00-7-7z"
                  strokeLinecap="round"
                  strokeLinejoin="round"
                  strokeWidth="1.8"
                />
              </svg>
              <h4 className="text-xs font-bold uppercase tracking-wider text-slate-700">Patient Information</h4>
            </div>
            <div className="grid grid-cols-2 gap-x-4 gap-y-2.5 bg-slate-50/50 p-3 rounded-xl border border-slate-200/70 text-xs">
              <div>
                <span className="text-[10px] font-semibold text-slate-400 uppercase tracking-wider block">Full Name</span>
                <span className="font-semibold text-slate-800 truncate block mt-0.5">{patient!.full_name}</span>
              </div>
              <div>
                <span className="text-[10px] font-semibold text-slate-400 uppercase tracking-wider block">Date of Birth</span>
                <span className="font-semibold text-slate-800 block mt-0.5 tabular-nums">{patient!.dob}</span>
              </div>
              <div>
                <span className="text-[10px] font-semibold text-slate-400 uppercase tracking-wider block">Age</span>
                <span className="font-semibold text-slate-800 block mt-0.5 tabular-nums">{ageOf(patient!.dob)} yrs</span>
              </div>
              <div>
                <span className="text-[10px] font-semibold text-slate-400 uppercase tracking-wider block">Gender</span>
                <span className="font-semibold text-slate-800 block mt-0.5 capitalize">{patient!.gender}</span>
              </div>
            </div>
          </div>

          <div className="pt-3 border-t border-slate-200/80">
            <p className="text-xs font-bold uppercase tracking-wider text-slate-700 mb-2">Choose Eye</p>
            <div className="grid grid-cols-2 sm:grid-cols-3 gap-3">
              {(
                [
                  ['od', 'Scan Left Eye', 'Left'],
                  ['os', 'Scan Right Eye', 'Right'],
                  ['unspecified', 'Unspecified', 'Not set'],
                ] as const
              ).map(([key, label, sub]) => (
                <button
                  key={key}
                  type="button"
                  onClick={() => setLaterality(key)}
                  className={`p-3.5 rounded-xl flex flex-col items-center justify-center gap-2 cursor-pointer transition shadow-xs touch-target ${
                    laterality === key
                      ? 'border-2 border-sky-600 bg-sky-50/50'
                      : 'border border-slate-200 hover:border-slate-300 bg-white'
                  }`}
                >
                  <span className={`text-xs text-center leading-snug ${laterality === key ? 'font-bold text-slate-900' : 'font-semibold text-slate-700'}`}>
                    {label}
                  </span>
                  <span className={`inline-flex items-center px-2 py-0.5 rounded-full text-[10px] font-semibold ${
                    laterality === key ? 'bg-emerald-100 text-emerald-800 border border-emerald-300' : 'bg-slate-100 text-slate-500'
                  }`}>
                    {sub}
                  </span>
                </button>
              ))}
            </div>
          </div>

          {error && (
            <p role="alert" className="text-xs font-medium text-rose-700 bg-rose-50 border border-rose-200 rounded-xl px-3 py-2.5">
              {error}
            </p>
          )}

          <div className="flex items-center justify-end gap-3 pt-3 border-t border-slate-200/80">
            <Link
              to={`/patients/${patient!.id}`}
              className="px-4 py-2 rounded-full border border-slate-200 text-xs font-semibold text-slate-600 hover:bg-slate-50 transition leading-none shadow-xs min-h-[44px] inline-flex items-center"
            >
              Cancel
            </Link>
            <button
              type="button"
              disabled={starting}
              onClick={() => void start()}
              className="px-4 py-2 rounded-full text-xs font-semibold text-white shadow-sm transition leading-none bg-[#185699] hover:bg-[#154c84] disabled:opacity-60 min-h-[44px] inline-flex items-center gap-2"
            >
              {starting ? 'Starting…' : 'Start Session'}
              <svg className="w-3.5 h-3.5" fill="none" stroke="currentColor" viewBox="0 0 24 24">
                <path d="M9 5l7 7-7 7" strokeLinecap="round" strokeLinejoin="round" strokeWidth="2" />
              </svg>
            </button>
          </div>
        </div>
      </div>
    </div>
  );
}
