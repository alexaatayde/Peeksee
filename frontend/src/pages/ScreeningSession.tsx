import { useCallback, useEffect, useRef, useState } from 'react';
import { Link, useNavigate, useParams } from 'react-router-dom';
import { StatusBadge } from '../components/Badges';
import { ApiError, get, post } from '../lib/api';
import { getScreeningSocket } from '../lib/socket';
import type {
  GpioStatus,
  ScreeningCaptureEvent,
  ScreeningDetail,
  ScreeningFailedEvent,
  ScreeningProcessingEvent,
  ScreeningResultEvent,
  ScreeningStaleEvent,
} from '../lib/types';
import { eyeName } from '../lib/eyes';
import { useAuth } from '../stores/auth';
import { ScreeningResult } from './ScreeningResult';

const CAN_OPERATE = ['superadmin', 'admin', 'healthworker'];
const BUDGET_MS = 150_000;

const LED_MODES = [
  { key: 'off', label: 'Off', icon: 'light_off' },
  { key: 'ir', label: 'IR Alignment', icon: 'dark_mode' },
  { key: 'white', label: 'White Capture', icon: 'light_mode' },
] as const;

export function fmtMs(ms: number): string {
  const s = Math.floor(ms / 1000);
  return `${String(Math.floor(s / 60)).padStart(2, '0')}:${String(s % 60).padStart(2, '0')}`;
}

type WizardStep = 'confirm' | 'preparation' | 'alignment' | 'capture' | 'processing' | 'result';

const STEP_ORDER: WizardStep[] = ['confirm', 'preparation', 'alignment', 'capture', 'processing', 'result'];

function stepIndex(step: WizardStep): number {
  return STEP_ORDER.indexOf(step);
}

/**
 * Live screening session (Increment 3): one continuous wizard from
 * preparation through a per-eye result — no dashboard hopping.
 * Patient ID confirmation happens first (ScreeningNew / the confirm step),
 * then: preparation → IR alignment → triple-shot capture (live progress) →
 * processing (sidecar stages) → result. Back/Cancel are handled safely.
 * Once the screening carries AI results and is finished, the same route
 * renders the full results page (reports, print, timings).
 */
export function ScreeningSession() {
  const { id } = useParams<{ id: string }>();
  const navigate = useNavigate();
  const role = useAuth((s) => s.user?.role);
  const operator = !role || CAN_OPERATE.includes(role);

  const [detail, setDetail] = useState<ScreeningDetail | null>(null);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [step, setStep] = useState<WizardStep>('preparation');
  const [eye, setEye] = useState<'od' | 'os'>('od');
  const [actionError, setActionError] = useState<string | null>(null);
  const [busy, setBusy] = useState<'capture' | 'analyze' | 'finish' | 'cancel' | 'start' | 'gpio' | null>(null);
  const [shotProgress, setShotProgress] = useState<{ shot: number; of: number } | null>(null);
  const [processingStage, setProcessingStage] = useState<'preprocessing' | 'inference' | null>(null);
  const [elapsed, setElapsed] = useState(0);
  const [gpio, setGpio] = useState<GpioStatus | null>(null);
  const [ending, setEnding] = useState<'finish' | 'cancel' | null>(null);
  const previewRef = useRef<HTMLImageElement | null>(null);
  const stepRef = useRef(step);
  stepRef.current = step;

  const load = useCallback(async () => {
    try {
      const res = await get<ScreeningDetail>(`/api/screenings/${id}`);
      setDetail(res);
      setLoadError(null);
    } catch (err) {
      setLoadError(err instanceof ApiError ? err.message : 'Unable to load the session');
    }
  }, [id]);

  const refreshGpio = useCallback(async () => {
    try {
      setGpio(await get<GpioStatus>('/api/gpio/status'));
    } catch {
      setGpio(null);
    }
  }, []);

  /* Initial load + step derivation from server state. */
  useEffect(() => {
    void load();
    void refreshGpio();
  }, [load, refreshGpio]);

  useEffect(() => {
    if (!detail) return;
    const screening = detail.screening;
    if (screening.laterality === 'od' || screening.laterality === 'os') setEye(screening.laterality);
    // Derive the step from what the server knows: a finished analysis lands
    // on the result step for that eye; a fresh session (or one opened via
    // "Screen other eye") starts at preparation.
    const latest = [...detail.aiResults].sort((a, b) => b.id - a.id)[0];
    if (latest && latest.eye === screening.laterality) {
      setStep('result');
    } else if (!detail.images.length) {
      setStep(screening.laterality === 'unspecified' ? 'confirm' : 'preparation');
    }
  }, [detail]);

  /* 150 s workflow timer (warn-only when exceeded). It starts at the first
     capture of the session, not when the session is opened. */
  const firstCaptureAt = detail?.firstCaptureAt ?? null;
  useEffect(() => {
    if (!firstCaptureAt) {
      setElapsed(0);
      return;
    }
    const started = new Date(firstCaptureAt).getTime();
    const tick = () => setElapsed(Math.max(0, Date.now() - started));
    tick();
    const timer = setInterval(tick, 1000);
    return () => clearInterval(timer);
  }, [firstCaptureAt]);

  /* Socket.IO: live progress + failure/stale handling (dedupe by eventId). */
  useEffect(() => {
    if (!detail) return;
    const socket = getScreeningSocket();
    socket.connect();
    void socket.joinScreening(detail.screening.id);

    const offCapture = socket.on<ScreeningCaptureEvent>('screening:capture', (e) => {
      setShotProgress({ shot: e.shot, of: e.of });
    });
    const offProcessing = socket.on<ScreeningProcessingEvent>('screening:processing', (e) => {
      setProcessingStage(e.stage);
      setStep('processing');
    });
    const offResult = socket.on<ScreeningResultEvent>('screening:result', () => {
      void load();
    });
    const offFailed = socket.on<ScreeningFailedEvent>('screening:failed', (e) => {
      setProcessingStage(null);
      setBusy(null);
      setActionError(e.message ?? `The ${e.stage ?? 'screening'} step failed (${e.code ?? 'unknown'}).`);
      // Back on the capture step: the operator can retake or retry analysis.
      setStep('capture');
    });
    const offStale = socket.on<ScreeningStaleEvent>('screening:stale', () => {
      navigate(`/patients/${detail.patient.id}`, { replace: true });
    });
    const offPatient = socket.on<{ patientId: number }>('patient:updated', () => {
      void load();
    });
    return () => {
      offCapture();
      offProcessing();
      offResult();
      offFailed();
      offStale();
      offPatient();
    };
  }, [detail?.screening.id]); // eslint-disable-line react-hooks/exhaustive-deps

  async function setMode(mode: 'off' | 'ir' | 'white') {
    setBusy('gpio');
    setActionError(null);
    try {
      await post('/api/gpio/mode', { mode });
      await refreshGpio();
    } catch (err) {
      setActionError(err instanceof ApiError ? err.message : 'LED control failed');
    } finally {
      setBusy(null);
    }
  }

  async function capture() {
    setBusy('capture');
    setActionError(null);
    setShotProgress({ shot: 0, of: 3 });
    try {
      await post(`/api/screenings/${id}/capture`, { eye });
      await load();
      setShotProgress(null);
    } catch (err) {
      setShotProgress(null);
      setActionError(err instanceof ApiError ? err.message : 'Capture failed');
    } finally {
      setBusy(null);
    }
  }

  async function analyze() {
    setBusy('analyze');
    setActionError(null);
    setProcessingStage('preprocessing');
    setStep('processing');
    try {
      await post(`/api/screenings/${id}/analyze`, { eye });
      await load();
      setProcessingStage(null);
    } catch (err) {
      setProcessingStage(null);
      setStep('capture');
      setActionError(err instanceof ApiError ? err.message : 'Analysis failed');
    } finally {
      setBusy(null);
    }
  }

  async function screenOtherEye() {
    const other = eye === 'od' ? 'os' : 'od';
    setBusy('start');
    setActionError(null);
    try {
      const res = await post<{ screening: { id: number } }>('/api/screenings', {
        patientId: detail!.patient.id,
        laterality: other,
      });
      navigate(`/screenings/${res.screening.id}`, { replace: true });
    } catch (err) {
      setActionError(err instanceof ApiError ? err.message : 'Unable to start the other-eye session');
      setBusy(null);
    }
  }

  async function end(action: 'finish' | 'cancel') {
    setBusy(action);
    try {
      await post(`/api/screenings/${id}/${action}`);
      await setMode('off').catch(() => undefined);
      if (action === 'finish') {
        await load(); // results page now
      } else {
        navigate(`/patients/${detail!.patient.id}`);
      }
    } catch (err) {
      setActionError(err instanceof ApiError ? err.message : 'Unable to end the session');
      setBusy(null);
      setEnding(null);
    }
  }

  if (loadError) {
    return (
      <div className="mx-auto w-full max-w-7xl">
        <div className="bg-white shadow-soft-card border border-slate-200/80 rounded-2xl p-10 text-center space-y-3">
          <p role="alert" className="text-sm font-semibold text-rose-700">{loadError}</p>
          <Link to="/appointments" className="text-xs font-semibold text-[#185699] hover:underline inline-block">
            Back to appointments
          </Link>
        </div>
      </div>
    );
  }
  if (!detail) {
    return <div className="mx-auto w-full max-w-7xl py-10 text-center text-xs text-slate-400">Loading session…</div>;
  }

  const { screening, patient, images } = detail;
  // The results page appears once the operator finished the session (or it
  // was cancelled/reviewed elsewhere). While analyzed/in_progress the wizard
  // stays — its result step offers Retake / Screen other eye / Finish.
  const finished =
    screening.status === 'released' || screening.status === 'cancelled' || screening.status === 'pending_review';

  // Results page once the screening is finished (revisitable from the
  // patient profile; reports/print/timings live there).
  if (finished) {
    return <ScreeningResult detail={detail} />;
  }

  const overBudget = elapsed > BUDGET_MS;
  const capturesForEye = images.filter((i) => i.eye === eye);
  const hasCaptureGroup = capturesForEye.length > 0;

  return (
    <div className="mx-auto space-y-4 w-full max-w-7xl">
      {/* Header: patient + wizard steps + timer */}
      <div className="bg-white rounded-2xl shadow-soft-card border border-slate-200/80 p-5 flex flex-wrap items-center justify-between gap-4">
        <div className="flex items-center gap-3.5">
          <div className="w-11 h-11 rounded-full border border-slate-200 bg-sky-50 flex items-center justify-center font-bold text-sky-800 text-sm ring-2 ring-white shadow-inner">
            {patient.full_name
              .split(/\s+/)
              .slice(0, 2)
              .map((s) => s[0]?.toUpperCase() ?? '')
              .join('')}
          </div>
          <div>
            <h2 className="text-base font-bold text-slate-900 leading-tight">{patient.full_name}</h2>
            <p className="text-xs font-medium text-slate-500 mt-0.5">
              <span className="font-mono font-semibold text-slate-700">{patient.patient_code}</span> ·{' '}
              <span className="font-mono text-slate-600">{screening.screening_code}</span> ·{' '}
              <span className="uppercase">{eye}</span>
            </p>
          </div>
        </div>
        <div className="flex items-center gap-3">
          <StatusBadge status={screening.status} />
          <div
            role="timer"
            aria-label="Session elapsed time"
            className={`inline-flex items-center gap-2 px-3.5 py-2 rounded-xl border text-sm font-bold tabular-nums ${
              overBudget ? 'bg-amber-50 border-amber-300 text-amber-800' : 'bg-white border-slate-200 text-slate-800'
            }`}
          >
            <svg className="w-4 h-4" fill="none" stroke="currentColor" viewBox="0 0 24 24">
              <path d="M12 8v4l3 3m6-3a9 9 0 11-18 0 9 9 0 0118 0z" strokeLinecap="round" strokeLinejoin="round" strokeWidth="1.8" />
            </svg>
            {fmtMs(elapsed)} / 02:30
            {overBudget && <span className="text-[10px] font-semibold uppercase">Over target</span>}
            {!firstCaptureAt && <span className="text-[10px] font-semibold uppercase text-slate-500">Not started</span>}
          </div>
        </div>
      </div>

      {/* Step progress rail */}
      <div className="bg-white rounded-2xl shadow-soft-card border border-slate-200/80 px-5 py-3 flex items-center gap-2 overflow-x-auto">
        {(['preparation', 'alignment', 'capture', 'processing', 'result'] as WizardStep[]).map((s, i) => (
          <div key={s} className="flex items-center gap-2 shrink-0">
            {i > 0 && <div className="w-6 h-px bg-slate-200" aria-hidden />}
            <span
              className={`inline-flex items-center gap-1.5 px-3 py-1.5 rounded-full text-[11px] font-semibold leading-none border ${
                stepIndex(step) === stepIndex(s)
                  ? 'bg-[#185699] text-white border-[#154c84]'
                  : stepIndex(step) > stepIndex(s)
                    ? 'bg-emerald-50 text-emerald-700 border-emerald-200'
                    : 'bg-white text-slate-500 border-slate-200'
              }`}
            >
              {stepIndex(step) > stepIndex(s) && <span aria-hidden>✓</span>}
              {s.charAt(0).toUpperCase() + s.slice(1)}
            </span>
          </div>
        ))}
      </div>

      {actionError && (
        <p role="alert" className="text-xs font-medium text-rose-700 bg-rose-50 border border-rose-200 rounded-xl px-3 py-2.5">
          {actionError}
        </p>
      )}

      {/* ============ CONFIRM (only when the eye was not chosen upfront) ============ */}
      {step === 'confirm' && (
        <div className="bg-white rounded-2xl shadow-soft-card border border-slate-200/80 p-6 space-y-5">
          <div>
            <h3 className="text-sm font-bold text-slate-900">Confirm Patient ID</h3>
            <p className="text-xs text-slate-500 mt-1">
              Verify the patient record, then choose the eye to screen. The 150-second workflow target starts at the
              first capture.
            </p>
          </div>
          <div className="grid grid-cols-2 gap-3 max-w-md">
            {(
              [
                ['od', 'Scan Right Eye', 'Live'],
                ['os', 'Scan Left Eye', 'Ready'],
              ] as const
            ).map(([key, label, badge]) => (
              <button
                key={key}
                type="button"
                onClick={() => setEye(key)}
                className={`p-3.5 rounded-xl flex flex-col items-center gap-1.5 transition touch-target ${
                  eye === key ? 'border-2 border-sky-600 bg-sky-50/50' : 'border border-slate-200 hover:border-slate-300 bg-white'
                }`}
              >
                <span className={`text-xs text-center leading-snug ${eye === key ? 'font-bold text-slate-900' : 'font-semibold text-slate-700'}`}>
                  {label}
                </span>
                <span
                  className={`inline-flex items-center gap-1 px-2 py-0.5 rounded-full text-[10px] font-semibold leading-none ${
                    eye === key ? 'bg-emerald-100 text-emerald-800 border border-emerald-300' : 'bg-slate-100 text-slate-500'
                  }`}
                >
                  <span className={`w-1.5 h-1.5 rounded-full ${eye === key ? 'bg-emerald-500 animate-pulse' : 'bg-slate-400'}`} />
                  {badge}
                </span>
              </button>
            ))}
          </div>
          <div className="flex items-center justify-end gap-3 pt-3 border-t border-slate-200/80">
            <Link
              to={`/patients/${patient.id}`}
              className="px-4 py-2 rounded-full border border-slate-200 text-xs font-semibold text-slate-600 hover:bg-slate-50 transition leading-none shadow-xs touch-target inline-flex items-center"
            >
              Cancel
            </Link>
            <button
              type="button"
              onClick={() => setStep('preparation')}
              className="px-5 py-2.5 rounded-full text-xs font-semibold text-white bg-[#185699] hover:bg-[#154c84] transition shadow-sm touch-target"
            >
              Confirm Patient ID
            </button>
          </div>
        </div>
      )}

      {/* ============ PREPARATION ============ */}
      {step === 'preparation' && (
        <div className="bg-white rounded-2xl shadow-soft-card border border-slate-200/80 p-6 space-y-5">
          <div>
            <h3 className="text-sm font-bold text-slate-900">Preparation — {eyeName(eye)}</h3>
            <p className="text-xs text-slate-500 mt-1">
              Complete the setup below. The infrared alignment light comes on next.
            </p>
          </div>
          <ul className="grid sm:grid-cols-2 gap-3">
            {[
              'Seat the patient comfortably and explain the brief white flash.',
              'Adjust the chin rest so the eye is centered in the viewport.',
              'Dim the room lighting to improve contrast.',
              'Ask the patient to fixate on the internal target.',
            ].map((item, i) => (
              <li key={item} className="flex items-start gap-2.5 text-xs text-slate-700 leading-relaxed">
                <span className="w-5 h-5 rounded-full bg-[#185699] text-white text-[10px] font-bold flex items-center justify-center shrink-0 mt-px">
                  {i + 1}
                </span>
                {item}
              </li>
            ))}
          </ul>
          <div className="flex items-center justify-end gap-3 pt-3 border-t border-slate-200/80">
            <button
              type="button"
              onClick={() => setStep('confirm')}
              className="px-4 py-2 rounded-full border border-slate-200 text-xs font-semibold text-slate-600 hover:bg-slate-50 transition leading-none shadow-xs touch-target"
            >
              Back
            </button>
            <button
              type="button"
              onClick={() => {
                void setMode('ir');
                setStep('alignment');
              }}
              className="px-5 py-2.5 rounded-full text-xs font-semibold text-white bg-[#185699] hover:bg-[#154c84] transition shadow-sm touch-target"
            >
              Continue to alignment
            </button>
          </div>
        </div>
      )}

      {/* ============ ALIGNMENT / CAPTURE / PROCESSING (viewport steps) ============ */}
      {(step === 'alignment' || step === 'capture' || step === 'processing') && (
        <div className="grid grid-cols-1 lg:grid-cols-12 gap-4">
          <div className="lg:col-span-7 bg-white rounded-2xl shadow-soft-card border border-slate-200/80 p-5 space-y-4">
            <div className="flex items-center justify-between pb-3 border-b border-slate-100">
              <h3 className="text-sm font-semibold text-slate-800 tracking-tight">
                {step === 'alignment' && `Alignment — ${eye.toUpperCase()} (IR)`}
                {step === 'capture' && `Capture — ${eye.toUpperCase()}`}
                {step === 'processing' && `Processing — ${eye.toUpperCase()}`}
              </h3>
              <div className="flex items-center gap-2">
                {capturesForEye.slice(0, 3).map((img) => (
                  <img
                    key={img.id}
                    alt={`${img.eye.toUpperCase()} capture shot ${img.shot_index + 1}`}
                    className="w-12 h-12 rounded-lg border border-slate-200 object-cover"
                    src={`/api/camera/captures/${img.image_path.split(/[\\/]/).pop()}`}
                  />
                ))}
              </div>
            </div>

            <div className="flex items-center justify-center">
              <div className="relative w-full max-w-[340px] aspect-square bg-black rounded-3xl p-2 shadow-2xl flex items-center justify-center overflow-hidden border border-slate-800 ring-4 ring-slate-900/10">
                {(step === 'alignment' || step === 'capture') && (
                  <img
                    ref={previewRef}
                    alt="Live fundus camera preview"
                    className="w-full h-full object-cover rounded-full shadow-inner"
                    src={`/api/camera/preview?t=${Date.now()}`}
                  />
                )}
                {step === 'processing' && (
                  <div className="flex flex-col items-center gap-4 text-sky-200">
                    <span aria-hidden className="inline-block h-10 w-10 animate-spin rounded-full border-[3px] border-sky-500/30 border-t-sky-400" />
                    <div className="text-center">
                      <p className="text-xs font-bold text-sky-100 uppercase tracking-wider">
                        {processingStage === 'inference' ? 'Running inference' : 'Preprocessing images'}
                      </p>
                      <p className="text-[11px] text-sky-300/80 mt-1">
                        Temporal average · CLAHE · bilateral · artifact suppression · model inference
                      </p>
                    </div>
                  </div>
                )}
                <div className="absolute inset-0 pointer-events-none rounded-full border border-sky-500/20 m-2 flex items-center justify-center" aria-hidden>
                  <div className="w-8 h-8 border border-white/20 rounded-full" />
                </div>
              </div>
            </div>

            {/* Capture progress (triple shot) */}
            {shotProgress && step === 'capture' && (
              <div role="progressbar" aria-label="Capture progress" aria-valuenow={shotProgress.shot} aria-valuemax={shotProgress.of} className="space-y-2">
                <div className="flex justify-between text-[11px] font-semibold text-slate-600">
                  <span>
                    Capturing exposure {shotProgress.shot} of {shotProgress.of}
                  </span>
                  <span className="tabular-nums">
                    {Math.round((shotProgress.shot / shotProgress.of) * 100)}%
                  </span>
                </div>
                <div className="h-1.5 rounded-full bg-slate-100 overflow-hidden">
                  <div
                    className="h-full bg-[#185699] rounded-full transition-all duration-300"
                    style={{ width: `${(shotProgress.shot / shotProgress.of) * 100}%` }}
                  />
                </div>
              </div>
            )}

            <div className="grid grid-cols-2 gap-3">
              {step === 'alignment' && (
                <>
                  <button
                    type="button"
                    disabled={busy !== null}
                    onClick={() => setStep('preparation')}
                    className="px-3.5 py-2.5 border border-slate-200 text-xs font-semibold text-slate-600 hover:bg-slate-50 rounded-xl transition touch-target"
                  >
                    Back
                  </button>
                  <button
                    type="button"
                    disabled={busy !== null}
                    onClick={() => setStep('capture')}
                    className="px-3.5 py-2.5 bg-emerald-600 hover:bg-emerald-700 disabled:opacity-60 text-white text-xs font-semibold rounded-xl shadow-sm transition touch-target"
                  >
                    Alignment confirmed — ready to capture
                  </button>
                </>
              )}
              {step === 'capture' && (
                <>
                  <button
                    type="button"
                    disabled={busy !== null}
                    onClick={() => void capture()}
                    className="inline-flex items-center justify-center gap-2 px-3.5 py-2.5 bg-[#185699] hover:bg-[#154c84] disabled:bg-slate-400 disabled:cursor-not-allowed text-white text-xs font-semibold rounded-xl shadow-sm transition touch-target"
                  >
                    {busy === 'capture' ? (
                      <span aria-hidden className="inline-block h-3.5 w-3.5 animate-spin rounded-full border-2 border-white/40 border-t-white" />
                    ) : (
                      <svg className="w-4 h-4" fill="none" stroke="currentColor" viewBox="0 0 24 24">
                        <path
                          d="M3 9a2 2 0 012-2h.93a2 2 0 001.664-.89l.812-1.22A2 2 0 0110.07 4h3.86a2 2 0 011.664.89l.812 1.22A2 2 0 0018.07 7H19a2 2 0 012 2v9a2 2 0 01-2 2H5a2 2 0 01-2-2V9z"
                          strokeLinecap="round"
                          strokeLinejoin="round"
                          strokeWidth="1.8"
                        />
                        <path d="M15 13a3 3 0 11-6 0 3 3 0 016 0z" strokeLinecap="round" strokeLinejoin="round" strokeWidth="1.8" />
                      </svg>
                    )}
                    <span>{busy === 'capture' ? 'Capturing…' : hasCaptureGroup ? 'Retake (triple shot)' : 'Capture (triple shot)'}</span>
                  </button>
                  <button
                    type="button"
                    disabled={busy !== null || !hasCaptureGroup}
                    onClick={() => void analyze()}
                    className="inline-flex items-center justify-center gap-2 px-3.5 py-2.5 bg-emerald-600 hover:bg-emerald-700 disabled:bg-slate-400 disabled:cursor-not-allowed text-white text-xs font-semibold rounded-xl shadow-sm transition touch-target"
                  >
                    Proceed to analysis
                    <svg className="w-3 h-3" fill="none" stroke="currentColor" viewBox="0 0 24 24">
                      <path d="M9 5l7 7-7 7" strokeLinecap="round" strokeLinejoin="round" strokeWidth="2" />
                    </svg>
                  </button>
                </>
              )}
              {step === 'processing' && (
                <>
                  <button
                    type="button"
                    disabled={busy !== null}
                    onClick={() => setStep('capture')}
                    className="px-3.5 py-2.5 border border-slate-200 text-xs font-semibold text-slate-600 hover:bg-slate-50 rounded-xl transition touch-target"
                  >
                    Back to capture
                  </button>
                  <button
                    type="button"
                    disabled={busy !== null}
                    onClick={() => void analyze()}
                    className="px-3.5 py-2.5 bg-[#185699] hover:bg-[#154c84] text-white text-xs font-semibold rounded-xl shadow-sm transition touch-target"
                  >
                    Retry analysis
                  </button>
                </>
              )}
            </div>
            <p className="text-[11px] text-slate-500 leading-relaxed">
              Sequence: IR on → operator confirms alignment → capture switches the illumination to white, takes three
              exposures for temporal averaging, and restores IR.
            </p>
          </div>

          <div className="lg:col-span-5 space-y-4">
            {operator && (
              <div className="bg-white rounded-2xl shadow-soft-card border border-slate-200/80 p-5 space-y-4">
                <div className="flex items-center justify-between pb-3 border-b border-slate-100">
                  <h3 className="text-sm font-semibold text-slate-800 tracking-tight">Illumination (LED)</h3>
                  <span
                    role="status"
                    className={`inline-flex items-center gap-1.5 px-2.5 py-1 rounded-full text-[11px] font-semibold border leading-none ${
                      gpio?.available ? 'bg-emerald-50 text-emerald-700 border-emerald-200' : 'bg-rose-50 text-rose-700 border-rose-200'
                    }`}
                  >
                    <span className={`w-1.5 h-1.5 rounded-full ${gpio?.available ? 'bg-emerald-500 animate-pulse' : 'bg-rose-500'}`} />
                    {gpio?.available ? `Active · ${gpio.provider}` : 'Unavailable'}
                  </span>
                </div>
                <div className="grid grid-cols-3 gap-2">
                  {LED_MODES.map((m) => (
                    <button
                      key={m.key}
                      type="button"
                      disabled={!gpio?.available || busy !== null}
                      onClick={() => void setMode(m.key)}
                      className={`flex flex-col items-center gap-1.5 py-2.5 px-2 rounded-xl border text-xs font-semibold transition shadow-xs touch-target ${
                        gpio?.mode === m.key
                          ? 'border-sky-600 bg-sky-50/50 text-[#185699]'
                          : 'border-slate-200 bg-white text-slate-600 hover:bg-slate-50'
                      } ${!gpio?.available ? 'opacity-50 cursor-not-allowed' : ''}`}
                    >
                      <span className="material-symbols-outlined text-[20px]">{m.icon}</span>
                      {m.label}
                    </button>
                  ))}
                </div>
              </div>
            )}

            <div className="bg-white rounded-2xl shadow-soft-card border border-slate-200/80 p-5 space-y-3">
              <h3 className="text-sm font-semibold text-slate-800 tracking-tight">Session</h3>
              <div className="space-y-1.5 text-xs">
                <div className="flex justify-between">
                  <span className="text-slate-500">Stage</span>
                  <span className="font-semibold text-slate-800 capitalize">{screening.status.replace('_', ' ')}</span>
                </div>
                <div className="flex justify-between">
                  <span className="text-slate-500">Captures</span>
                  <span className="font-semibold text-slate-800 tabular-nums">
                    {images.length} ({images.filter((i) => i.eye === 'od').length} OD · {images.filter((i) => i.eye === 'os').length} OS)
                  </span>
                </div>
                <div className="flex justify-between">
                  <span className="text-slate-500">Stage timings</span>
                  <span className="font-semibold text-slate-800 font-mono tabular-nums text-[10px]">
                    {JSON.stringify(JSON.parse(screening.timings || '{}'))}
                  </span>
                </div>
              </div>
              <div className="grid grid-cols-2 gap-2 pt-2">
                <button
                  type="button"
                  disabled={busy !== null}
                  onClick={() => setEnding('cancel')}
                  className="px-3 py-2 rounded-xl border border-slate-200 text-xs font-semibold text-slate-600 hover:bg-slate-50 transition touch-target"
                >
                  Cancel Session
                </button>
                <button
                  type="button"
                  disabled={busy !== null}
                  onClick={() => setEnding('finish')}
                  className="px-3 py-2 rounded-xl text-xs font-semibold text-white bg-emerald-600 hover:bg-emerald-700 transition shadow-sm touch-target"
                >
                  Finish Session
                </button>
              </div>
            </div>
          </div>
        </div>
      )}

      {/* ============ RESULT ============ */}
      {step === 'result' && (
        <div className="bg-white rounded-2xl shadow-soft-card border border-slate-200/80 p-6 space-y-5">
          <EyeResultCard detail={detail} eye={eye} />
          <div className="flex flex-wrap items-center justify-end gap-3 pt-3 border-t border-slate-200/80">
            <button
              type="button"
              disabled={busy !== null}
              onClick={() => {
                setStep('capture');
                setActionError(null);
              }}
              className="px-4 py-2 rounded-full border border-slate-200 text-xs font-semibold text-slate-600 hover:bg-slate-50 transition leading-none shadow-xs touch-target"
            >
              Retake this eye
            </button>
            <button
              type="button"
              disabled={busy !== null}
              onClick={() => void screenOtherEye()}
              className="px-4 py-2 rounded-full border border-sky-300 text-sky-700 hover:bg-sky-50 text-xs font-semibold transition leading-none shadow-xs touch-target"
            >
              Screen other eye
            </button>
            <button
              type="button"
              disabled={busy !== null}
              onClick={() => void end('finish')}
              className="px-5 py-2 rounded-full text-xs font-semibold text-white bg-emerald-600 hover:bg-emerald-700 transition shadow-sm touch-target"
            >
              {busy === 'finish' ? 'Finishing…' : 'Finish & view reports'}
            </button>
          </div>
        </div>
      )}

      {/* End-session confirmation */}
      {ending && (
        <div className="fixed inset-0 z-50 flex items-center justify-center bg-slate-900/40 backdrop-blur-sm p-4" role="dialog" aria-modal="true">
          <div className="relative max-w-sm w-full bg-white rounded-2xl shadow-2xl border border-slate-200/90 overflow-hidden p-6 space-y-4">
            <h3 className="text-base font-bold text-slate-900">
              {ending === 'finish' ? 'Finish this session?' : 'Cancel this session?'}
            </h3>
            <p className="text-xs text-slate-600 leading-relaxed">
              {ending === 'finish'
                ? 'The session ends and its total time is recorded. Results wait for review and stay hidden from the patient until they are released.'
                : 'The session is marked cancelled and its total time is recorded.'}
            </p>
            <div className="flex items-center gap-2.5">
              <button
                type="button"
                onClick={() => setEnding(null)}
                className="px-4 py-2 rounded-full border border-slate-200 text-xs font-semibold text-slate-600 hover:bg-slate-50 transition leading-none shadow-xs"
              >
                Keep session open
              </button>
              <button
                type="button"
                onClick={() => void end(ending)}
                className={`flex-1 px-4 py-2 rounded-full text-xs font-semibold text-white shadow-sm transition leading-none ${
                  ending === 'finish' ? 'bg-emerald-600 hover:bg-emerald-700' : 'bg-rose-600 hover:bg-rose-700'
                }`}
              >
                {ending === 'finish' ? 'Finish' : 'Cancel Session'}
              </button>
            </div>
          </div>
        </div>
      )}
    </div>
  );
}

/** Per-eye result card (Stitch report-modal right-pane elements). */
export function EyeResultCard({ detail, eye }: { detail: ScreeningDetail; eye: 'od' | 'os' }) {
  const result = [...detail.aiResults].filter((r) => r.eye === eye).sort((a, b) => b.id - a.id)[0];
  const shot = detail.images.filter((i) => i.eye === eye).sort((a, b) => a.shot_index - b.shot_index)[0];

  if (!result) {
    return (
      <div className="text-center py-6 space-y-2">
        <p className="text-xs font-semibold text-slate-600">No AI result for the {eye.toUpperCase()} eye yet.</p>
      </div>
    );
  }

  const badge =
    result.classification === 'referral'
      ? { wrap: 'bg-rose-100 text-rose-700 border-rose-300', label: 'Referral Needed' }
      : result.classification === 'inconclusive'
        ? { wrap: 'bg-amber-50 text-amber-800 border-amber-300', label: 'Inconclusive' }
        : { wrap: 'bg-emerald-50 text-emerald-700 border-emerald-200', label: 'Normal' };

  const recommendation =
    result.classification === 'referral'
      ? 'Referral recommended: please schedule a comprehensive eye examination with an ophthalmologist within two weeks.'
      : result.classification === 'inconclusive'
        ? 'Repeat screening recommended: the captured images were insufficient for a reliable assessment.'
        : 'No referral recommended at this time. Routine follow-up per the clinic schedule.';

  return (
    <div className="space-y-5">
      <div className="flex flex-wrap items-center justify-between gap-3">
        <h3 className="text-sm font-bold text-slate-900">
          {eyeName(eye).toUpperCase()} — AI Screening Result
        </h3>
        <span className={`inline-flex items-center gap-1.5 px-3 py-1 rounded-full text-xs font-bold border leading-none ${badge.wrap}`}>
          <span className="w-1.5 h-1.5 rounded-full bg-current" />
          {badge.label}
        </span>
      </div>

      <div className="grid sm:grid-cols-3 gap-3">
        {shot && (
          <figure className="space-y-1.5">
            <img
              alt={`${eye.toUpperCase()} original capture`}
              className="w-full h-28 object-cover rounded-lg border border-slate-200"
              src={`/api/camera/captures/${shot.image_path.split(/[\\/]/).pop()}`}
            />
            <figcaption className="text-[10px] font-semibold text-slate-500 text-center">Fundus Photograph</figcaption>
          </figure>
        )}
        {result.processed_image_path && (
          <figure className="space-y-1.5">
            <img
              alt={`${eye.toUpperCase()} processed image`}
              className="w-full h-28 object-cover rounded-lg border border-slate-200"
              src={`/api/camera/captures/${result.processed_image_path.split(/[\\/]/).pop()}`}
            />
            <figcaption className="text-[10px] font-semibold text-slate-500 text-center">Processed (224×224)</figcaption>
          </figure>
        )}
        {result.grad_cam_path && (
          <figure className="space-y-1.5">
            <img
              alt={`${eye.toUpperCase()} Grad-CAM heatmap`}
              className="w-full h-28 object-cover rounded-lg border border-slate-200"
              src={`/api/camera/captures/${result.grad_cam_path.split(/[\\/]/).pop()}`}
            />
            <figcaption className="text-[10px] font-semibold text-slate-500 text-center">
              Grad-CAM{result.provider === 'mock' && ' · simulated overlay'}
            </figcaption>
          </figure>
        )}
      </div>

      <div className="grid sm:grid-cols-2 gap-x-6 gap-y-2 text-xs">
        <div className="flex justify-between gap-4 py-1.5 border-b border-slate-100">
          <span className="text-slate-500 font-medium">Confidence Score</span>
          <span className="font-bold text-slate-800 tabular-nums">{Math.round(result.confidence * 100)}%</span>
        </div>
        <div className="flex justify-between gap-4 py-1.5 border-b border-slate-100">
          <span className="text-slate-500 font-medium">Model</span>
          <span className="font-semibold text-slate-800 font-mono text-[11px]">
            {result.model_version}
            {result.provider === 'mock' && (
              <span className="ml-1.5 px-1.5 py-0.5 rounded bg-amber-50 text-amber-800 border border-amber-200 text-[9px] font-bold uppercase">
                Simulated
              </span>
            )}
          </span>
        </div>
        <div className="flex justify-between gap-4 py-1.5 border-b border-slate-100">
          <span className="text-slate-500 font-medium">Inference time</span>
          <span className="font-semibold text-slate-800 tabular-nums">{Math.round(result.inference_time_ms)} ms</span>
        </div>
        <div className="flex justify-between gap-4 py-1.5 border-b border-slate-100">
          <span className="text-slate-500 font-medium">Preprocessing</span>
          <span className="font-semibold text-slate-800 tabular-nums">
            {result.preprocess_time_ms != null ? `${Math.round(result.preprocess_time_ms)} ms` : '—'}
          </span>
        </div>
      </div>

      <p className="text-xs text-slate-700 bg-sky-50/60 border border-sky-200 rounded-xl px-3 py-2.5 leading-relaxed">{recommendation}</p>

      <p className="text-[11px] text-slate-500 leading-relaxed italic">
        This is a preliminary AI-assisted screening result — it is <strong>not a diagnosis</strong>. The result must be
        reviewed and confirmed by a qualified ophthalmologist.
      </p>
    </div>
  );
}
