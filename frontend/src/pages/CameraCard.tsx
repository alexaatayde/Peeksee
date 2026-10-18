import { useCallback, useEffect, useRef, useState } from 'react';
import { ApiError, get, post } from '../lib/api';

type CameraStatus = 'ready' | 'unavailable' | 'disconnected' | 'error';

interface CaptureMeta {
  id: string;
  path: string;
  mime: string;
  width: number;
  height: number;
  provider: string;
  capturedAt: string;
}

const STATUS_LABEL: Record<CameraStatus, string> = {
  ready: 'Ready',
  unavailable: 'Unavailable',
  disconnected: 'Disconnected',
  error: 'Error',
};

const STATUS_COLOR: Record<CameraStatus, string> = {
  ready: 'bg-emerald-50 text-emerald-700 border-emerald-200',
  unavailable: 'bg-amber-50 text-amber-700 border-amber-200',
  disconnected: 'bg-amber-50 text-amber-800 border-amber-200',
  error: 'bg-rose-50 text-rose-700 border-rose-200',
};

/** Live camera view with status indicator and capture (Phase 1 stand-in for
 *  the screening capture modal; Phase 2 embeds this component in the session). */
export function CameraCard() {
  const [status, setStatus] = useState<CameraStatus | null>(null);
  const [statusError, setStatusError] = useState<string | null>(null);
  const [capturing, setCapturing] = useState(false);
  const [captureError, setCaptureError] = useState<string | null>(null);
  const [lastCapture, setLastCapture] = useState<CaptureMeta | null>(null);
  const previewRef = useRef<HTMLImageElement | null>(null);

  const refreshStatus = useCallback(async () => {
    try {
      const res = await get<{ status: CameraStatus; mode: string; details?: string }>('/api/camera/status');
      setStatus(res.status);
      setStatusError(null);
    } catch (err) {
      setStatus('error');
      setStatusError(err instanceof ApiError ? err.message : 'Unable to reach the camera');
    }
  }, []);

  useEffect(() => {
    void refreshStatus();
    const timer = setInterval(() => void refreshStatus(), 5000);
    return () => clearInterval(timer);
  }, [refreshStatus]);

  async function onCapture() {
    if (capturing) return; // double-submit guard
    setCapturing(true);
    setCaptureError(null);
    try {
      const meta = await post<CaptureMeta>('/api/camera/capture');
      setLastCapture(meta);
      // Re-load the preview frame cache by nudging the stream.
      if (previewRef.current) {
        const img = previewRef.current;
        img.src = `/api/camera/preview?t=${Date.now()}`;
      }
    } catch (err) {
      setCaptureError(err instanceof ApiError ? err.message : 'Capture failed');
    } finally {
      setCapturing(false);
    }
  }

  return (
    <section className="bg-white p-5 rounded-2xl border border-slate-200/80 shadow-soft-card flex flex-col gap-4">
      <div className="flex items-center justify-between pb-3 border-b border-slate-100">
        <div className="flex items-center gap-3">
          <h2 className="text-sm font-semibold text-slate-800 tracking-tight">Camera Preview</h2>
          <span
            role="status"
            className={`inline-flex items-center gap-1.5 px-2.5 py-1 rounded-full text-[11px] font-semibold border leading-none ${
              status ? STATUS_COLOR[status] : 'bg-slate-100 text-slate-500 border-slate-200'
            }`}
          >
            <span
              className={`w-1.5 h-1.5 rounded-full ${
                status === 'ready' ? 'bg-emerald-500 animate-pulse' : status ? 'bg-slate-400' : 'bg-slate-300'
              }`}
            />
            {status ? STATUS_LABEL[status] : 'Checking…'}
          </span>
        </div>
        <button
          type="button"
          onClick={() => void onCapture()}
          disabled={capturing || status !== 'ready'}
          className="inline-flex items-center gap-1.5 px-3.5 py-2 bg-[#185699] hover:bg-[#154c84] disabled:bg-slate-400 disabled:cursor-not-allowed text-white text-xs font-semibold rounded-xl shadow-sm transition touch-target"
        >
          {capturing ? (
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
          <span>Capture</span>
        </button>
      </div>

      {statusError && (
        <p role="alert" className="text-xs font-medium text-rose-600">
          {statusError}
        </p>
      )}
      {captureError && (
        <p role="alert" className="text-xs font-medium text-rose-600">
          {captureError}
        </p>
      )}

      <div className="flex flex-col md:flex-row gap-4 items-center">
        {/* Retina scan viewport (Stitch capture modal visual language) */}
        <div className="relative w-full max-w-[340px] aspect-square bg-black rounded-3xl p-2 shadow-2xl flex items-center justify-center overflow-hidden border border-slate-800 ring-4 ring-slate-900/10">
          {status === 'ready' ? (
            <img
              ref={previewRef}
              alt="Live fundus camera preview"
              className="w-full h-full object-cover rounded-full shadow-inner"
              src="/api/camera/preview"
            />
          ) : (
            <p className="text-xs text-slate-500 text-center px-6">
              {status === null ? 'Checking camera…' : 'Camera preview unavailable'}
            </p>
          )}
          <div className="absolute inset-0 pointer-events-none rounded-full border border-sky-500/20 m-2 flex items-center justify-center" aria-hidden>
            <div className="w-8 h-8 border border-white/20 rounded-full" />
          </div>
        </div>

        <div className="flex-1 min-w-0 space-y-3">
          <div>
            <h3 className="text-xs font-bold uppercase tracking-wider text-slate-400">Capture workflow</h3>
            <p className="text-xs text-slate-500 leading-relaxed mt-1">
              Phase 1: live preview and single-shot capture. The guided two-eye screening session (Stitch capture
              modal), inference, and the 150&nbsp;s timing budget arrive in Phase 2.
            </p>
          </div>
          {lastCapture && (
            <div className="p-3 rounded-xl bg-slate-50/80 border border-slate-100 space-y-1 text-[11px]">
              <p className="font-semibold text-slate-800">Last capture</p>
              <img
                alt="Last captured frame"
                className="w-24 h-18 rounded-lg border border-slate-200"
                src={`/api/camera/captures/${lastCapture.path.split(/[\\/]/).pop()}`}
              />
              <p className="text-slate-500 tabular-nums">
                {lastCapture.width}×{lastCapture.height} · {lastCapture.provider} · {new Date(lastCapture.capturedAt).toLocaleTimeString()}
              </p>
            </div>
          )}
        </div>
      </div>
    </section>
  );
}
