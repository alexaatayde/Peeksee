import { useCallback, useEffect, useRef, useState } from 'react';
import { Link, useNavigate, useParams } from 'react-router-dom';
import { StatusBadge } from '../components/Badges';
import { ApiError, get, post } from '../lib/api';
import type { GpioStatus, ScreeningDetail } from '../lib/types';
import { useAuth } from '../stores/auth';

const CAN_OPERATE = ['superadmin', 'admin', 'healthworker'];

const BUDGET_MS = 150_000;
const LED_MODES = [
  { key: 'off', label: 'Off', icon: 'light_off' },
  { key: 'ir', label: 'IR Alignment', icon: 'dark_mode' },
  { key: 'white', label: 'White Capture', icon: 'light_mode' },
] as const;

function fmt(ms: number): string {
  const s = Math.floor(ms / 1000);
  return `${String(Math.floor(s / 60)).padStart(2, '0')}:${String(s % 60).padStart(2, '0')}`;
}

/** Live screening session: timer vs the 150 s target, LED control,
 *  per-eye capture through the IR→white sequence, finish/cancel. */
export function ScreeningSession() {
  const { id } = useParams<{ id: string }>();
  const navigate = useNavigate();
  const role = useAuth((s) => s.user?.role);
  const operator = !role || CAN_OPERATE.includes(role);

  const [detail, setDetail] = useState<ScreeningDetail | null>(null);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [elapsed, setElapsed] = useState(0);
  const [gpio, setGpio] = useState<GpioStatus | null>(null);
  const [gpioError, setGpioError] = useState<string | null>(null);
  const [actionError, setActionError] = useState<string | null>(null);
  const [capturingEye, setCapturingEye] = useState<'od' | 'os' | null>(null);
  const [intensity, setIntensity] = useState(100);
  const [ending, setEnding] = useState<'finish' | 'cancel' | null>(null);
  const previewRef = useRef<HTMLImageElement | null>(null);

  const load = useCallback(async () => {
    try {
      const res = await get<ScreeningDetail>(`/api/screenings/${id}`);
      setDetail(res);
    } catch (err) {
      setLoadError(err instanceof ApiError ? err.message : 'Unable to load the session');
    }
  }, [id]);

  useEffect(() => {
    void load();
  }, [load]);

  useEffect(() => {
    if (!detail) return;
    const started = detail.screening.started_at ? new Date(detail.screening.started_at + 'Z').getTime() : Date.now();
    const tick = () => setElapsed(Math.max(0, Date.now() - started));
    tick();
    const timer = setInterval(tick, 1000);
    return () => clearInterval(timer);
  }, [detail?.screening.started_at]); // eslint-disable-line react-hooks/exhaustive-deps

  const refreshGpio = useCallback(async () => {
    try {
      setGpio(await get<GpioStatus>('/api/gpio/status'));
      setGpioError(null);
    } catch {
      setGpio(null);
    }
  }, []);

  useEffect(() => {
    void refreshGpio();
  }, [refreshGpio]);

  async function setMode(mode: 'off' | 'ir' | 'white') {
    setActionError(null);
    try {
      await post('/api/gpio/mode', { mode });
      await refreshGpio();
    } catch (err) {
      setActionError(err instanceof ApiError ? err.message : 'LED control failed');
    }
  }

  async function setIntensityValue(percent: number) {
    setIntensity(percent);
    setActionError(null);
    try {
      await post('/api/gpio/intensity', { percent });
      await refreshGpio();
    } catch (err) {
      setActionError(err instanceof ApiError ? err.message : 'Intensity update failed');
    }
  }

  async function capture(eye: 'od' | 'os') {
    setCapturingEye(eye);
    setActionError(null);
    try {
      await post(`/api/screenings/${id}/capture`, { eye });
      if (previewRef.current) {
        previewRef.current.src = `/api/camera/preview?t=${Date.now()}`;
      }
      await load();
    } catch (err) {
      setActionError(err instanceof ApiError ? err.message : 'Capture failed');
    } finally {
      setCapturingEye(null);
    }
  }

  async function end(action: 'finish' | 'cancel') {
    setEnding(action);
    try {
      await post(`/api/screenings/${id}/${action}`);
      navigate(`/patients/${detail!.patient.id}`);
    } catch (err) {
      setActionError(err instanceof ApiError ? err.message : 'Unable to end the session');
      setEnding(null);
    }
  }

  if (loadError) {
    return (
      <div className="mx-auto w-full max-w-7xl">
        <div className="bg-white shadow-soft-card border border-slate-200/80 rounded-2xl p-10 text-center space-y-3">
          <p role="alert" className="text-sm font-semibold text-rose-700">{loadError}</p>
          <Link to="/patients" className="text-xs font-semibold text-[#185699] hover:underline inline-block">
            Back to patients
          </Link>
        </div>
      </div>
    );
  }
  if (!detail) {
    return <div className="mx-auto w-full max-w-7xl py-10 text-center text-xs text-slate-400">Loading session…</div>;
  }

  const { screening, patient, images } = detail;
  const overBudget = elapsed > BUDGET_MS;
  const sessionActive = (screening.status === 'in_progress' || screening.status === 'captured') && operator;

  return (
    <div className="mx-auto space-y-4 w-full max-w-7xl">
      {/* Header: patient + timer */}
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
              <span className="uppercase">{screening.laterality}</span>
            </p>
          </div>
        </div>
        <div className="flex items-center gap-3">
          <StatusBadge status={screening.status} />
          {/* Workflow timer vs the 150 s target (warn-only when exceeded). */}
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
            {fmt(elapsed)} / 02:30
            {overBudget && <span className="text-[10px] font-semibold uppercase">Over target</span>}
          </div>
        </div>
      </div>

      {actionError && (
        <p role="alert" className="text-xs font-medium text-rose-700 bg-rose-50 border border-rose-200 rounded-xl px-3 py-2.5">
          {actionError}
        </p>
      )}

      <div className="grid grid-cols-1 lg:grid-cols-12 gap-4">
        {/* Capture pane */}
        <div className="lg:col-span-7 bg-white rounded-2xl shadow-soft-card border border-slate-200/80 p-5 space-y-4">
          <div className="flex items-center justify-between pb-3 border-b border-slate-100">
            <h3 className="text-sm font-semibold text-slate-800 tracking-tight">Fundus Capture</h3>
            <div className="flex items-center gap-2">
              {images.map((img) => (
                <div key={img.id} className="relative">
                  <img
                    alt={`${img.eye.toUpperCase()} capture`}
                    className="w-12 h-12 rounded-lg border border-slate-200 object-cover"
                    src={`/api/camera/captures/${img.image_path.split(/[\\/]/).pop()}`}
                  />
                  <span className="absolute -bottom-1 -right-1 text-[8px] font-bold uppercase bg-slate-800 text-white rounded px-1">
                    {img.eye}
                  </span>
                </div>
              ))}
            </div>
          </div>

          <div className="flex items-center justify-center">
            <div className="relative w-full max-w-[340px] aspect-square bg-black rounded-3xl p-2 shadow-2xl flex items-center justify-center overflow-hidden border border-slate-800 ring-4 ring-slate-900/10">
              <img
                ref={previewRef}
                alt="Live fundus camera preview"
                className="w-full h-full object-cover rounded-full shadow-inner"
                src="/api/camera/preview"
              />
              <div className="absolute inset-0 pointer-events-none rounded-full border border-sky-500/20 m-2 flex items-center justify-center" aria-hidden>
                <div className="w-8 h-8 border border-white/20 rounded-full" />
              </div>
            </div>
          </div>

          <div className="grid grid-cols-2 gap-3">
            {(
              [
                ['od', 'Capture Left Eye'],
                ['os', 'Capture Right Eye'],
              ] as const
            ).map(([eye, label]) => (
              <button
                key={eye}
                type="button"
                disabled={!sessionActive || capturingEye !== null}
                onClick={() => void capture(eye)}
                className="inline-flex items-center justify-center gap-2 px-3.5 py-2.5 bg-[#185699] hover:bg-[#154c84] disabled:bg-slate-300 disabled:cursor-not-allowed text-white text-xs font-semibold rounded-xl shadow-sm transition touch-target"
              >
                {capturingEye === eye ? (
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
                <span>{label}</span>
              </button>
            ))}
          </div>
          <p className="text-[11px] text-slate-500 leading-relaxed">
            Sequence: IR on → operator confirms alignment → <strong>capture</strong> switches the illumination to
            white, takes the photo, and restores IR for the next eye.
          </p>
        </div>

        {/* LED + session pane */}
        <div className="lg:col-span-5 space-y-4">
          {operator && (
          <div className="bg-white rounded-2xl shadow-soft-card border border-slate-200/80 p-5 space-y-4">
            <div className="flex items-center justify-between pb-3 border-b border-slate-100">
              <h3 className="text-sm font-semibold text-slate-800 tracking-tight">Illumination (LED)</h3>
              <span
                role="status"
                className={`inline-flex items-center gap-1.5 px-2.5 py-1 rounded-full text-[11px] font-semibold border leading-none ${
                  gpio?.available
                    ? 'bg-emerald-50 text-emerald-700 border-emerald-200'
                    : 'bg-rose-50 text-rose-700 border-rose-200'
                }`}
              >
                <span className={`w-1.5 h-1.5 rounded-full ${gpio?.available ? 'bg-emerald-500 animate-pulse' : 'bg-rose-500'}`} />
                {gpio?.available ? `Active · ${gpio.provider}` : 'Unavailable'}
              </span>
            </div>

            {gpioError && (
              <p role="alert" className="text-xs font-medium text-rose-700 bg-rose-50 border border-rose-200 rounded-xl px-3 py-2.5">
                LED control unavailable — capture can still be attempted without illumination.
              </p>
            )}

            <div className="grid grid-cols-3 gap-2">
              {LED_MODES.map((m) => (
                <button
                  key={m.key}
                  type="button"
                  disabled={!gpio?.available}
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

            <div>
              <label htmlFor="pwm-intensity" className="block text-[11px] font-bold uppercase tracking-wider text-slate-500 mb-1.5">
                PWM Intensity — {intensity}%
              </label>
              <input
                id="pwm-intensity"
                type="range"
                min={0}
                max={100}
                step={5}
                value={intensity}
                disabled={!gpio?.available}
                onChange={(e) => setIntensity(Number(e.target.value))}
                onMouseUp={(e) => void setIntensityValue(Number((e.target as HTMLInputElement).value))}
                onTouchEnd={(e) => void setIntensityValue(Number((e.target as HTMLInputElement).value))}
                className="w-full accent-[#185699] h-11"
              />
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

            {sessionActive ? (
              <div className="grid grid-cols-2 gap-2 pt-2">
                <button
                  type="button"
                  disabled={ending !== null}
                  onClick={() => setEnding('cancel')}
                  className="px-3 py-2 rounded-xl border border-slate-200 text-xs font-semibold text-slate-600 hover:bg-slate-50 transition touch-target"
                >
                  Cancel Session
                </button>
                <button
                  type="button"
                  disabled={ending !== null}
                  onClick={() => setEnding('finish')}
                  className="px-3 py-2 rounded-xl text-xs font-semibold text-white bg-emerald-600 hover:bg-emerald-700 transition shadow-sm touch-target"
                >
                  Finish Session
                </button>
              </div>
            ) : (
              <Link
                to={`/patients/${patient.id}`}
                className="inline-flex items-center justify-center w-full px-3 py-2 rounded-xl text-xs font-semibold text-white bg-[#185699] hover:bg-[#154c84] transition shadow-sm touch-target"
              >
                Back to patient
              </Link>
            )}
          </div>
        </div>
      </div>

      {/* End-session confirmation */}
      {ending && (
        <div className="fixed inset-0 z-50 flex items-center justify-center bg-slate-900/40 backdrop-blur-sm p-4" role="dialog" aria-modal="true">
          <div className="relative max-w-sm w-full bg-white rounded-2xl shadow-2xl border border-slate-200/90 overflow-hidden p-6 space-y-4">
            <h3 className="text-base font-bold text-slate-900">
              {ending === 'finish' ? 'Finish this session?' : 'Cancel this session?'}
            </h3>
            <p className="text-xs text-slate-600 leading-relaxed">
              {ending === 'finish'
                ? 'The session is marked completed and its total time is recorded. Screening data is kept for the record.'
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
