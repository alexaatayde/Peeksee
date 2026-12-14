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
import { eyeName, type EyeCode } from '../lib/eyes';
import {
  EYES,
  eyeProgress,
  eyesAwaitingAnalysis,
  otherEye,
  resumeEye,
  resumeStep,
  stepForEye,
  type EyeProgress,
} from '../lib/screeningEyes';
import { useAuth } from '../stores/auth';
import { useMeta } from '../stores/meta';
import {
  backendModeSummary,
  illuminationAllowed,
  isUnitUnreachable,
  targetHost,
  useDevBackend,
  useRemoteUnitConnection,
  type BackendModeSummary,
} from '../lib/devBackend';
import { CameraPreview } from '../components/CameraPreview';
import { PupilGuidanceStatus, PupilOverlay, usePupilGuidance } from '../components/PupilGuidance';
import { currentResultFor } from '../lib/aiResults';
import {
  CameraError,
  createCameraSource,
  loadSourcePreference,
  saveSourcePreference,
  toCameraError,
  type CameraSource,
  type CameraSourceKind,
  type PreviewState,
} from '../lib/camera';
import { IcBulb, IcCamera, IcCameraBold, IcCheckCircle, IcChevronRight, IcClock, IcEye, IcList, IcUser } from '../components/admin/icons';
import { Modal, Note, Panel, PanelHeader } from '../components/admin/ui';
import { Avatar, EmptyState, PageHead } from '../components/hw/ui';
import { ScreeningResult } from './ScreeningResult';

const CAN_OPERATE = ['superadmin', 'admin', 'healthworker'];
/** Workflow target when System Settings hasn't been loaded (the default). */
const DEFAULT_BUDGET_SECONDS = 150;

const LED_MODES = [
  { key: 'off', label: 'Off', icon: 'light_off' },
  { key: 'ir', label: 'IR Alignment', icon: 'dark_mode' },
  { key: 'white', label: 'White Capture', icon: 'light_mode' },
] as const;

type PreviewLedMode = 'off' | 'ir' | 'white';

/**
 * Brightness preview: UI only. Its own mode selector and sliders keep local
 * state and never call the API, GPIO or Socket.IO. It is kept apart from the
 * unit's LED controls (rendered elsewhere) so a preview selection can never
 * read as the real light output.
 */
export function IlluminationBrightnessPreview() {
  const [mode, setMode] = useState<PreviewLedMode>('ir');
  const [irPct, setIrPct] = useState(0);
  const [whitePct, setWhitePct] = useState(0);

  return (
    <section
      className="stack tight mt-3"
      aria-labelledby="st-led-preview"
      data-testid="illumination-preview"
      style={{ border: '1px dashed var(--line, #cbd5e1)', borderRadius: 8, padding: 10 }}
    >
      <p id="st-led-preview" className="t2" style={{ margin: 0 }}>
        <strong>UI Preview — Hardware integration pending</strong>
      </p>
      <p className="t2" style={{ margin: 0 }}>
        Not sent to the unit. These controls do not change or show the real light output.
      </p>
      <div role="group" aria-label="Preview mode (not sent to the unit)" className="grid grid-cols-3 gap-2">
        {LED_MODES.map((m) => (
          <button
            key={m.key}
            type="button"
            aria-label={`Preview: ${m.label}`}
            aria-pressed={mode === m.key}
            onClick={() => setMode(m.key)}
            className={mode === m.key ? 'choice on' : 'choice'}
            style={{ minHeight: 40, fontSize: 12 }}
          >
            {m.label}
          </button>
        ))}
      </div>
      {mode === 'off' ? (
        <p className="t2" style={{ margin: 0 }}>Illumination Off</p>
      ) : mode === 'ir' ? (
        <div className="fld">
          <label htmlFor="st-ir-brightness" className="flex items-center justify-between gap-2">
            IR LED Brightness
            <span className="tabular-nums" aria-hidden="true">{irPct}%</span>
          </label>
          <input
            id="st-ir-brightness"
            type="range"
            min={0}
            max={100}
            value={irPct}
            aria-valuetext={`${irPct}% preview`}
            onChange={(e) => setIrPct(e.currentTarget.valueAsNumber)}
          />
        </div>
      ) : (
        <div className="fld">
          <label htmlFor="st-white-brightness" className="flex items-center justify-between gap-2">
            White Superflux LED Brightness
            <span className="tabular-nums" aria-hidden="true">{whitePct}%</span>
          </label>
          <input
            id="st-white-brightness"
            type="range"
            min={0}
            max={100}
            value={whitePct}
            aria-valuetext={`${whitePct}% preview`}
            onChange={(e) => setWhitePct(e.currentTarget.valueAsNumber)}
          />
        </div>
      )}
    </section>
  );
}

const LED_OUTPUT_LABEL: Record<PreviewLedMode, string> = { off: 'off', ir: 'IR on', white: 'white on' };

/**
 * What the unit's LEDs are actually doing, from the backend's reported GPIO
 * status and the fail-safe gate. Never from the preview selection.
 */
export function ledOutputState(args: {
  cameraOnly: boolean;
  ledsAllowed: boolean;
  unitDown: boolean;
  gpio: GpioStatus | null;
}): string {
  const { cameraOnly, ledsAllowed, unitDown, gpio } = args;
  if (cameraOnly) return 'Not used: camera-only unit, no LEDs installed';
  if (!ledsAllowed) {
    return unitDown
      ? 'Unknown: unit disconnected, no LED commands are sent'
      : 'Unknown: hardware mode not confirmed, no LED commands are sent';
  }
  if (gpio?.safety?.locked) return 'Off: physical illumination locked until the hardware is validated';
  if (!gpio?.available) return 'Unavailable';
  if (gpio.provider === 'mock') return `Simulated (mock GPIO): ${LED_OUTPUT_LABEL[gpio.mode]} · no physical LEDs`;
  return `Physical LEDs: ${LED_OUTPUT_LABEL[gpio.mode]}`;
}

export function fmtMs(ms: number): string {
  const s = Math.floor(ms / 1000);
  return `${String(Math.floor(s / 60)).padStart(2, '0')}:${String(s % 60).padStart(2, '0')}`;
}

/** Label for the unit camera, from the backend's reported HARDWARE_MODE
 *  (never assumed: the frontend may be proxied to a real Pi unit). */
export function deviceSourceLabel(hardware: string | null | undefined): string {
  switch (hardware) {
    case 'mock':
      return 'Unit camera (mock)';
    case 'raspberrypi':
      return 'Unit camera (Pi IMX219)';
    case 'pi-camera-only':
      return 'Unit camera (Pi IMX219 · camera-only)';
    default:
      return 'Unit camera';
  }
}

/** Developer-only: which backend this dev server uses, and the explicit
 *  "Raspberry Pi disconnected" state when the configured unit does not answer. */
function BackendModeBar({ summary, disconnectedFrom }: { summary: BackendModeSummary | null; disconnectedFrom: string | null }) {
  if (!summary && !disconnectedFrom) return null;
  return (
    <div className="stack tight">
      {summary && (
        <div className="acts-row" style={{ gap: 10 }} data-testid="backend-mode">
          <span className="t2">Developer</span>
          <span role="status" className={`bd ${summary.tone === 'ok' ? 'b-ok' : summary.tone === 'warn' ? 'b-warn' : 'b-off'}`}>
            {summary.text}
          </span>
        </div>
      )}
      {disconnectedFrom && (
        <div data-testid="unit-disconnected">
          <Note role="alert">
            <strong>Raspberry Pi disconnected</strong> — cannot reach the PeekSee unit at {targetHost(disconnectedFrom)}. Live
            preview and capture are off until it answers again; this computer does not switch to a local or simulated
            camera. Checking again every few seconds.
          </Note>
        </div>
      )}
    </div>
  );
}

/** Development camera sources (offered only while the unit camera is mocked). */
function sourceOptions(hardware: string | null | undefined): { key: CameraSourceKind; label: string }[] {
  return [
    { key: 'device', label: deviceSourceLabel(hardware) },
    { key: 'webcam', label: 'Webcam' },
    { key: 'test-image', label: 'Test image' },
  ];
}

/** Operator-facing text for analysis failures. Never implies a result exists. */
export function analysisErrorMessage(err: unknown): string {
  const code = err instanceof ApiError ? err.code : '';
  switch (code) {
    case 'MODEL_UNAVAILABLE':
      return 'AI model unavailable on this unit. No result was produced. The captures are saved; retry the analysis later or contact technical support.';
    case 'SIDECAR_UNAVAILABLE':
      return 'The AI service is not running, so no result was produced. The captures are saved; retry the analysis or contact technical support.';
    case 'SIDECAR_TIMEOUT':
      return 'The AI service did not answer in time, so no result was produced. The captures are saved; retry the analysis.';
    case 'INFERENCE_FAILED':
    case 'SIDECAR_BAD_RESPONSE':
    case 'SIDECAR_ERROR':
      return 'The AI analysis failed, so no result was produced. The captures are saved; retry the analysis or retake the images.';
    case 'BAD_IMAGE':
      return 'The captured images could not be processed. Retake this eye.';
    default:
      return err instanceof ApiError ? err.message : 'Analysis failed — no result was produced.';
  }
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
 * renders the full results page (report, timings).
 */
export function ScreeningSession() {
  const { id } = useParams<{ id: string }>();
  const navigate = useNavigate();
  const role = useAuth((s) => s.user?.role);
  const operator = !role || CAN_OPERATE.includes(role);

  const [detail, setDetail] = useState<ScreeningDetail | null>(null);
  const [loadError, setLoadError] = useState<string | null>(null);
  /** Remote Pi only: the session could not be loaded because the unit did not
   *  answer. Not an error page: it loads once the connection monitor sees the
   *  unit again (see the reconnect effect below). */
  const [loadWaitingForUnit, setLoadWaitingForUnit] = useState(false);
  const [step, setStep] = useState<WizardStep>('preparation');
  const [eye, setEye] = useState<'od' | 'os'>('od');
  const [actionError, setActionError] = useState<string | null>(null);
  const [busy, setBusy] = useState<'capture' | 'analyze' | 'finish' | 'cancel' | 'gpio' | null>(null);
  const [shotProgress, setShotProgress] = useState<{ shot: number; of: number } | null>(null);
  const [processingStage, setProcessingStage] = useState<'preprocessing' | 'inference' | null>(null);
  const [elapsed, setElapsed] = useState(0);
  const [gpio, setGpio] = useState<GpioStatus | null>(null);
  const [ending, setEnding] = useState<'finish' | 'cancel' | null>(null);
  const stepRef = useRef(step);
  stepRef.current = step;

  /* Camera source: the unit camera always; webcam / test image in development. */
  /* Which backend this is (dev server only) and, for a remote Pi, whether it
     answers. A configured Pi that is down is "disconnected": nothing falls
     back to a local or simulated camera. */
  const devBackend = useDevBackend((s) => s.backend);
  const unitConnection = useRemoteUnitConnection();
  const unitDown = unitConnection === 'disconnected';
  /* Webcam / test image: development aids, offered only by a mocked backend
     and never while the dev server targets the real unit. */
  const browserSources = useMeta((s) => s.camera?.browserSources ?? false) && !devBackend?.remote;
  const captureShots = useMeta((s) => s.camera?.captureShots ?? 3);
  // Workflow target from System Settings (150 or 180 s).
  const budgetSeconds = useMeta((s) => s.screening?.timerSeconds ?? DEFAULT_BUDGET_SECONDS);
  const BUDGET_MS = budgetSeconds * 1000;
  const [sourceKind, setSourceKind] = useState<CameraSourceKind>(loadSourcePreference);
  const activeKind: CameraSourceKind = browserSources ? sourceKind : 'device';
  const [testImageFile, setTestImageFile] = useState<File | null>(null);
  /** ready = a live picture is arriving; notice = transient state (reconnecting, capturing); error = needs Try again. */
  const [camera, setCamera] = useState<{ source: CameraSource; ready: boolean; error: string | null; notice?: string | null } | null>(null);
  /** HARDWARE_MODE=pi-camera-only: real camera, no illumination hardware, never clinical. */
  const cameraOnly = useMeta((s) => s.camera?.cameraOnly ?? false);
  const hardwareMode = useMeta((s) => s.modes?.hardware ?? null);
  const raspberryPiHost = useMeta((s) => s.raspberryPiHost);
  const backendSummary = backendModeSummary({ backend: devBackend, connection: unitConnection, hardware: hardwareMode, raspberryPiHost });
  /** /api/meta was attempted but failed (backend or remote unit unreachable at app start). */
  const metaMissing = useMeta((s) => s.loaded && s.modes === null);
  /* Illumination (LED/GPIO) is fail-safe: allowed only for a known,
     LED-capable, non-camera-only backend that is connected with fresh modes.
     Unknown / camera-only / disconnected / reconnecting = no GPIO command. */
  const metaSynced = useDevBackend((s) => s.metaSynced);
  const ledsAllowed = illuminationAllowed({
    hardware: hardwareMode,
    cameraOnly,
    remote: devBackend?.remote ?? false,
    connection: unitConnection,
    metaSynced,
  });
  const ledsAllowedRef = useRef(ledsAllowed);
  ledsAllowedRef.current = ledsAllowed;
  /** The unit says physical illumination is locked (not validated): send nothing. */
  const gpioLockedRef = useRef(false);
  const [cameraRetry, setCameraRetry] = useState(0);
  /* The unit's hardware mode decides every camera/LED label: if it could not be
     read when the app started (unit offline), read it again on open and on
     every camera Try again, instead of guessing. */
  useEffect(() => {
    if (useMeta.getState().loaded && !useMeta.getState().modes) void useMeta.getState().fetchMeta();
  }, [cameraRetry]);
  const liveStep = step === 'alignment' || step === 'capture';
  /* Pupil-centering aid on the Alignment step: unit camera only, live picture
     only. Reads the frames already on screen; never captures. */
  const pupilEnabled = step === 'alignment' && activeKind === 'device' && Boolean(camera?.ready) && !unitDown;
  const pupil = usePupilGuidance(pupilEnabled ? (camera?.source.preview() ?? null) : null, pupilEnabled);
  /** AI readiness from /api/health (INFERENCE_MODE=onnx: sidecar + model). */
  const [aiStatus, setAiStatus] = useState<{ ok: boolean; code?: string | null } | null>(null);
  const inferenceMode = useMeta((s) => s.modes?.inference);

  useEffect(() => {
    let cancelled = false;
    get<{ inference: { ok: boolean; code?: string | null } }>('/api/health')
      .then((h) => !cancelled && setAiStatus(h.inference))
      .catch(() => !cancelled && setAiStatus(null));
    return () => {
      cancelled = true;
    };
  }, [step]);

  /* Leaving the wizard turns the illumination off (IR stays on only while a
     session is open). Best-effort: the LED panel shows any failure.
     Camera-only mode never touches the LEDs. */
  useEffect(() => {
    if (!operator) return;
    return () => {
      // camera-only / unknown / disconnected / locked physical LEDs: never a GPIO command
      if (!ledsAllowedRef.current || gpioLockedRef.current) return;
      void post('/api/gpio/mode', { mode: 'off' }).catch(() => undefined);
    };
  }, [operator]);

  /* The camera runs only on the alignment/capture steps; leaving them, switching
     source or unmounting releases it (webcam light goes off, MJPEG stream closes). */
  useEffect(() => {
    // Remote unit disconnected: no preview, no capture until it answers again
    // (this effect re-runs and reconnects the moment it does).
    if (!liveStep || unitDown) {
      setCamera(null);
      return;
    }
    let cancelled = false;
    const source = createCameraSource(activeKind, {
      file: testImageFile,
      onEnded: () => {
        if (cancelled) return;
        setCamera({ source, ready: false, error: 'The webcam disconnected or was turned off. Reconnect it and press Try again.' });
      },
      // Unit camera: frames arriving = ready; a frozen or dropped stream is
      // cleared at once and reconnects, then fails with the camera's reason.
      onStatus: (state: PreviewState) => {
        if (cancelled) return;
        setCamera((c) => (c && c.source === source ? { source, ...cameraViewState(state) } : c));
      },
    });
    setCamera({ source, ready: false, error: null });
    source.start().then(
      () => {
        // The unit camera reports live/frozen/reconnecting through onStatus.
        if (!cancelled && source.kind !== 'device') setCamera({ source, ready: true, error: null });
      },
      (err: unknown) => {
        if (!cancelled) setCamera({ source, ready: false, error: toCameraError(err).message });
      },
    );
    return () => {
      cancelled = true;
      source.stop();
    };
  }, [liveStep, activeKind, testImageFile, cameraRetry, unitDown]);

  function chooseSource(kind: CameraSourceKind) {
    setSourceKind(kind);
    saveSourcePreference(kind);
    setActionError(null);
  }

  const load = useCallback(async (): Promise<ScreeningDetail | null> => {
    try {
      const res = await get<ScreeningDetail>(`/api/screenings/${id}`);
      setDetail(res);
      setLoadError(null);
      setLoadWaitingForUnit(false);
      return res;
    } catch (err) {
      if (useDevBackend.getState().backend?.remote && isUnitUnreachable(err)) {
        // The configured Pi is not answering: tell the connection monitor (so
        // its next successful probe counts as a reconnect) and wait for it.
        // Never retried here, and never redirected to another backend.
        useDevBackend.setState({ connection: 'disconnected' });
        setLoadWaitingForUnit(true);
        return null;
      }
      setLoadError(err instanceof ApiError ? err.message : 'Unable to load the session');
      return null;
    }
  }, [id]);

  const refreshGpio = useCallback(async () => {
    try {
      const status = await get<GpioStatus>('/api/gpio/status');
      gpioLockedRef.current = Boolean(status.safety?.locked);
      setGpio(status);
    } catch {
      setGpio(null);
    }
  }, []);

  /* Initial load. */
  useEffect(() => {
    void load();
    void refreshGpio();
  }, [load, refreshGpio]);

  /* The Pi was down when the session opened: load it once each time the
     connection monitor reports the unit back (one request per reconnect, no
     retry loop; a failure sends the monitor back to "disconnected"). */
  useEffect(() => {
    if (!loadWaitingForUnit || unitConnection !== 'connected') return;
    void load();
    void refreshGpio();
  }, [loadWaitingForUnit, unitConnection, load, refreshGpio]);

  /* Eye + step come from the server state ONCE per session (open or browser
     refresh): both eyes live in this one session, so later reloads (after a
     capture, an analysis or a patient update) must not move the operator off
     the eye they're working on. Actions set the step themselves after that. */
  const resumedFor = useRef<number | null>(null);
  useEffect(() => {
    if (!detail || resumedFor.current === detail.screening.id) return;
    resumedFor.current = detail.screening.id;
    const start = resumeEye(detail);
    setEye(start);
    setStep(resumeStep(detail, start));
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
    // Camera-only, unknown, stale or disconnected hardware: GPIO/LEDs are never used.
    // A unit that reports physical illumination locked is not asked either.
    if (!ledsAllowedRef.current || gpioLockedRef.current) return;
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
    if (unitDown) {
      setActionError('Raspberry Pi disconnected — capture is unavailable until the unit is reachable again.');
      return;
    }
    if (!camera?.ready || !id) {
      setActionError(camera?.error ?? 'The camera is not ready yet.');
      return;
    }
    setBusy('capture');
    setActionError(null);
    setShotProgress({ shot: 0, of: captureShots });
    try {
      // Same per-eye capture for every source: LED sequence, triple shot,
      // encrypted storage — the source only decides where frames come from.
      await camera.source.captureEye(id, eye, captureShots);
      await load();
      setShotProgress(null);
    } catch (err) {
      setShotProgress(null);
      setActionError(err instanceof ApiError || err instanceof CameraError ? err.message : 'Capture failed');
    } finally {
      setBusy(null);
      // The unit camera's live view reconnects after the still (new stream URL).
      setCamera((c) => (c ? { ...c, error: null } : c));
    }
  }

  async function analyze() {
    setBusy('analyze');
    setActionError(null);
    setProcessingStage('preprocessing');
    setStep('processing');
    try {
      await post(`/api/screenings/${id}/analyze`, { eye });
      const next = await load();
      setProcessingStage(null);
      // This eye's current result (CR1) is now on the server: show it.
      setStep(next && currentResultFor(next.aiResults, eye) ? 'result' : 'capture');
    } catch (err) {
      setProcessingStage(null);
      setStep('capture');
      setActionError(analysisErrorMessage(err));
    } finally {
      setBusy(null);
    }
  }

  /** Switch the active eye inside THIS session (audit B1: no new screening).
   *  Lands on the step that fits the eye: its result, its capture (captured,
   *  not analyzed yet) or preparation (not screened yet). Nothing is finished,
   *  released or deleted; the other eye's capture and result stay as they are. */
  function goToEye(target: EyeCode) {
    if (!detail || busy !== null) return;
    setActionError(null);
    setShotProgress(null);
    setProcessingStage(null);
    setEye(target);
    setStep(stepForEye(detail, target));
  }

  /** Finish: straight from the result step when every captured eye has a
   *  result; otherwise through the confirmation, which says why release
   *  would be refused (CR2) — after finishing, no more captures or analyses. */
  function requestFinish() {
    if (detail && eyesAwaitingAnalysis(detail).length === 0) void end('finish');
    else setEnding('finish');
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
      <div className="hw-page">
        <PageHead title="Screening session" />
        <BackendModeBar summary={backendSummary} disconnectedFrom={unitDown && devBackend ? devBackend.target : null} />
        <Panel>
          <EmptyState
            role="alert"
            title={loadError}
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
  if (!detail) {
    return (
      <div className="hw-page">
        <BackendModeBar summary={backendSummary} disconnectedFrom={unitDown && devBackend ? devBackend.target : null} />
        <Panel>
          <EmptyState
            title={loadWaitingForUnit ? 'Waiting for the Raspberry Pi…' : 'Loading session…'}
            hint={loadWaitingForUnit ? 'The session opens by itself as soon as the unit answers again.' : undefined}
            role="status"
          />
        </Panel>
      </div>
    );
  }

  const { screening, patient, images } = detail;
  // The results page appears once the operator finished the session (or it
  // was cancelled/reviewed elsewhere). While analyzed/in_progress the wizard
  // stays — its result step offers Retake / Screen other eye / Finish.
  const finished =
    screening.status === 'released' || screening.status === 'cancelled' || screening.status === 'pending_review';

  // Results page once the screening is finished (revisitable from the
  // patient profile; report/timings live there).
  if (finished) {
    return (
      <ScreeningResult
        detail={detail}
        onChanged={async () => {
          await load();
        }}
      />
    );
  }

  const overBudget = elapsed > BUDGET_MS;
  const capturesForEye = images.filter((i) => i.eye === eye);
  const hasCaptureGroup = capturesForEye.length > 0;
  const stageTimings = Object.entries(JSON.parse(screening.timings || '{}') as Record<string, number>);
  const other = otherEye(eye);
  const otherProgress = eyeProgress(detail, other);
  const awaitingAnalysis = eyesAwaitingAnalysis(detail);
  const otherEyeAction = `${OTHER_EYE_VERB[otherProgress]} ${eyeLabel(other)}`;

  return (
    <div className="hw-page">
      <BackendModeBar summary={backendSummary} disconnectedFrom={unitDown && devBackend ? devBackend.target : null} />
      {/* Header: patient + status + workflow timer */}
      <div className="top">
        <div className="cell2" style={{ minWidth: 0, gap: 16 }}>
          <Avatar name={patient.full_name} size="md" />
          <div style={{ minWidth: 0 }}>
            <h1 className="h1" style={{ fontSize: 26 }}>
              {patient.full_name}
            </h1>
            <p className="sub" style={{ marginTop: 4 }}>
              <span className="mono" style={{ color: '#0B2545' }}>{patient.patient_code}</span> ·{' '}
              <span className="mono">{screening.screening_code}</span> · {eyeName(eye)}
            </p>
          </div>
        </div>
        <div className="acts-row">
          <StatusBadge status={screening.status} />
          <div role="timer" aria-label="Session elapsed time" className={overBudget ? 'hw-timer over' : 'hw-timer'}>
            <IcClock />
            {fmtMs(elapsed)} / {fmtMs(BUDGET_MS)}
            {overBudget && <span className="hw-timer-tag">Over target</span>}
            {!firstCaptureAt && <span className="hw-timer-tag">Not started</span>}
          </div>
        </div>
      </div>

      {/* Step progress rail */}
      <ol className="steps" aria-label="Screening steps">
        {(['preparation', 'alignment', 'capture', 'processing', 'result'] as WizardStep[]).map((s, i) => {
          const state = stepIndex(step) === stepIndex(s) ? 'on' : stepIndex(step) > stepIndex(s) ? 'done' : '';
          return (
            <li key={s}>
              <span className={`step ${state}`} aria-current={state === 'on' ? 'step' : undefined}>
                <span className="n" aria-hidden="true">
                  {state === 'done' ? '✓' : i + 1}
                </span>
                <span>{s.charAt(0).toUpperCase() + s.slice(1)}</span>
              </span>
            </li>
          );
        })}
      </ol>

      {/* Both eyes of this session: where each stands, and a way back to either. */}
      {images.length > 0 && step !== 'confirm' && (
        <EyeSwitcher detail={detail} active={eye} disabled={busy !== null} onSelect={goToEye} />
      )}

      {cameraOnly && (
        <div role="note" className="note" data-testid="camera-only-banner">
          <span>
            <strong>Camera-only development mode — Development / Not for clinical use.</strong> The Pi camera runs without
            illumination hardware (no IR or white LEDs). Every image from this session is marked non-clinical, and its results
            cannot be released to the patient.
          </span>
        </div>
      )}

      {actionError && <Note role="alert">{actionError}</Note>}

      {/* ============ CONFIRM (only when the eye was not chosen upfront) ============ */}
      {step === 'confirm' && (
        <Panel labelledBy="st-confirm">
          <PanelHeader id="st-confirm" icon={<IcUser />} title="Confirm Patient ID" />
          <p className="ps" style={{ marginTop: -8 }}>
            Verify the patient record, then choose the eye to screen. The {budgetSeconds}-second workflow target starts at the
            first capture.
          </p>
          <div className="grid grid-cols-2 gap-3" style={{ maxWidth: 440 }}>
            {(
              [
                ['od', 'Scan Right Eye', 'Right (OD)'],
                ['os', 'Scan Left Eye', 'Left (OS)'],
              ] as const
            ).map(([key, label, sub]) => (
              <button key={key} type="button" aria-pressed={eye === key} onClick={() => setEye(key)} className={eye === key ? 'choice on' : 'choice'}>
                {label}
                <span className="t2">{sub}</span>
              </button>
            ))}
          </div>
          <div className="acts-row" style={{ justifyContent: 'flex-end', marginTop: 22 }}>
            <Link to={`/patients/${patient.id}`} className="btn2">
              Cancel
            </Link>
            <button type="button" onClick={() => setStep('preparation')} className="btn">
              Confirm Patient ID
            </button>
          </div>
        </Panel>
      )}

      {/* ============ PREPARATION ============ */}
      {step === 'preparation' && (
        <Panel labelledBy="st-prep">
          <PanelHeader id="st-prep" icon={<IcCheckCircle />} title={`Preparation — ${eyeName(eye)}`} />
          <p className="ps" style={{ marginTop: -8 }}>
            {cameraOnly
              ? 'Complete the setup below. The live camera preview opens next — camera-only mode has no illumination.'
              : 'Complete the setup below. The infrared alignment light comes on next.'}
          </p>
          <ol className="grid sm:grid-cols-2 gap-3" style={{ listStyle: 'none', margin: 0, padding: 0 }}>
            {[
              cameraOnly ? 'Seat the patient comfortably.' : 'Seat the patient comfortably and explain the brief white flash.',
              'Adjust the chin rest so the eye is centered in the viewport.',
              'Dim the room lighting to improve contrast.',
              'Ask the patient to fixate on the internal target.',
            ].map((item, i) => (
              <li key={item} className="lrow" style={{ justifyContent: 'flex-start', alignItems: 'flex-start', fontSize: 15 }}>
                <span className="ph-i" style={{ width: 28, height: 28, fontSize: 13, fontWeight: 600 }} aria-hidden="true">
                  {i + 1}
                </span>
                <span>{item}</span>
              </li>
            ))}
          </ol>
          <div className="acts-row" style={{ justifyContent: 'flex-end', marginTop: 22 }}>
            <button
              type="button"
              onClick={() => (otherProgress !== 'not_started' ? goToEye(other) : setStep('confirm'))}
              className="btn2"
            >
              {otherProgress !== 'not_started' ? `Back to ${eyeLabel(other)}` : 'Back'}
            </button>
            <button
              type="button"
              onClick={() => {
                void setMode('ir');
                setStep('alignment');
              }}
              className="btn"
            >
              Continue to alignment
              <IcChevronRight />
            </button>
          </div>
        </Panel>
      )}

      {/* ============ ALIGNMENT / CAPTURE / PROCESSING (viewport steps) ============ */}
      {(step === 'alignment' || step === 'capture' || step === 'processing') && (
        <div className="hw-grid wide">
          <Panel labelledBy="st-view">
            <PanelHeader
              id="st-view"
              icon={<IcCamera />}
              title={
                step === 'alignment'
                  ? `Alignment — ${eye.toUpperCase()}${cameraOnly ? '' : ' (IR)'}`
                  : step === 'capture'
                    ? `Capture — ${eye.toUpperCase()}`
                    : `Processing — ${eye.toUpperCase()}`
              }
            >
              <span className="acts-row" style={{ gap: 6 }}>
                {capturesForEye.slice(0, 3).map((img) => (
                  <img
                    key={img.id}
                    alt={`${img.eye.toUpperCase()} capture shot ${img.shot_index + 1}`}
                    className="w-11 h-11 rounded-xl border border-pk-border object-cover"
                    src={`/api/camera/captures/${img.image_path.split(/[\\/]/).pop()}`}
                  />
                ))}
              </span>
            </PanelHeader>

            <div className="stack tight">
              {inferenceMode === 'onnx' && aiStatus && !aiStatus.ok && (
                <Note role="status">
                  {aiStatus.code === 'MODEL_UNAVAILABLE'
                    ? 'AI model unavailable on this unit — images can be captured and saved, but no result can be produced yet.'
                    : 'AI service not reachable — images can be captured and saved, but no result can be produced yet.'}
                </Note>
              )}

              {metaMissing && !unitDown && (
                <Note role="alert">
                  Cannot read this unit&apos;s hardware mode — the PeekSee backend did not answer. Camera and illumination
                  status below may be incomplete. Check that the unit is on and reachable, then press Try again.
                </Note>
              )}

              {browserSources && liveStep && (
                <div className="acts-row" style={{ gap: 10 }}>
                  <span className="t2">Camera source</span>
                  <div role="radiogroup" aria-label="Camera source" className="seg">
                    {sourceOptions(hardwareMode).map((o) => (
                      <button
                        key={o.key}
                        type="button"
                        role="radio"
                        aria-checked={activeKind === o.key}
                        disabled={busy !== null}
                        onClick={() => chooseSource(o.key)}
                      >
                        {o.label}
                      </button>
                    ))}
                  </div>
                  {activeKind === 'test-image' && (
                    <label className="btn2 sm" style={{ cursor: 'pointer' }}>
                      {testImageFile ? testImageFile.name : 'Choose image…'}
                      <input
                        type="file"
                        accept="image/jpeg,image/png,image/webp"
                        className="sr-only"
                        disabled={busy !== null}
                        onChange={(e) => setTestImageFile(e.target.files?.[0] ?? null)}
                      />
                    </label>
                  )}
                  {activeKind !== 'device' && <span className="bd b-warn">Development source · not a fundus camera</span>}
                </div>
              )}

              {cameraOnly && liveStep && (
                <div className="acts-row" style={{ gap: 10 }}>
                  <span className="t2">Camera source</span>
                  <span className="bd b-warn">
                    Pi camera · camera-only · Development / Not for clinical use
                    {raspberryPiHost === false && ' · backend is NOT running on a Raspberry Pi'}
                  </span>
                </div>
              )}

              <div className="flex items-center justify-center py-2">
                <div className="relative w-full max-w-[360px] aspect-square bg-pk-ink rounded-[28px] p-2 flex items-center justify-center overflow-hidden">
                  {liveStep && unitDown && (
                    <p role="status" className="absolute inset-x-8 text-center text-sm font-medium text-[#C9D7EB]">
                      Raspberry Pi disconnected — no live picture
                    </p>
                  )}
                  {liveStep && !unitDown && (
                    <>
                      <CameraPreview
                        preview={camera?.ready ? camera.source.preview() : null}
                        className="w-full h-full object-cover rounded-full"
                      />
                      {pupilEnabled && <PupilOverlay state={pupil} />}
                      {camera && !camera.ready && !camera.error && (
                        <p role="status" className="absolute inset-x-8 text-center text-sm font-medium text-[#C9D7EB]">
                          {camera.notice ?? 'Starting camera…'}
                        </p>
                      )}
                      {camera?.error && (
                        <div role="alert" className="absolute inset-x-6 z-10 flex flex-col items-center gap-3 rounded-[20px] bg-pk-ink/90 px-4 py-4 text-center">
                          <p className="text-sm leading-snug text-white">{camera.error}</p>
                          <button type="button" onClick={() => setCameraRetry((n) => n + 1)} className="btn2 sm">
                            Try again
                          </button>
                        </div>
                      )}
                    </>
                  )}
                  {step === 'processing' && (
                    <div className="flex flex-col items-center gap-4 text-[#C9D7EB]">
                      <span aria-hidden className="inline-block h-10 w-10 animate-spin rounded-full border-[3px] border-[#C9D7EB]/30 border-t-pk-accent" />
                      <p className="text-sm font-medium text-white">
                        {processingStage === 'inference' ? 'Analyzing images' : 'Preparing images'}
                      </p>
                    </div>
                  )}
                  <div className="absolute inset-0 pointer-events-none rounded-full border border-[#C9D7EB]/25 m-2 flex items-center justify-center" aria-hidden>
                    <div className="w-8 h-8 border border-white/25 rounded-full" />
                  </div>
                </div>
              </div>

              {pupilEnabled && <PupilGuidanceStatus state={pupil} showStats={cameraOnly} />}

              {/* Capture progress (triple shot) */}
              {shotProgress && step === 'capture' && (
                <div role="progressbar" aria-label="Capture progress" aria-valuenow={shotProgress.shot} aria-valuemax={shotProgress.of} className="stack" style={{ gap: 8 }}>
                  <div className="flex justify-between text-sm text-pk-muted">
                    <span>
                      Capturing exposure {shotProgress.shot} of {shotProgress.of}
                    </span>
                    <span className="tabular-nums">{Math.round((shotProgress.shot / shotProgress.of) * 100)}%</span>
                  </div>
                  <div className="bar">
                    <span style={{ width: `${(shotProgress.shot / shotProgress.of) * 100}%`, transition: 'width .3s' }} />
                  </div>
                </div>
              )}

              <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
                {step === 'alignment' && (
                  <>
                    <button type="button" disabled={busy !== null} onClick={() => setStep('preparation')} className="btn2">
                      Back
                    </button>
                    <button type="button" disabled={busy !== null} onClick={() => setStep('capture')} className="btn">
                      Alignment confirmed — ready to capture
                    </button>
                  </>
                )}
                {step === 'capture' && (
                  <>
                    <button
                      type="button"
                      disabled={busy !== null || !camera?.ready || unitDown}
                      onClick={() => void capture()}
                      className={hasCaptureGroup ? 'btn2' : 'btn'}
                    >
                      {busy === 'capture' ? <span className="spin" aria-hidden="true" /> : <IcCameraBold />}
                      <span>{busy === 'capture' ? 'Capturing…' : hasCaptureGroup ? 'Retake (triple shot)' : 'Capture (triple shot)'}</span>
                    </button>
                    <button
                      type="button"
                      disabled={busy !== null || !hasCaptureGroup}
                      onClick={() => void analyze()}
                      className={hasCaptureGroup ? 'btn' : 'btn2'}
                    >
                      Proceed to analysis
                      <IcChevronRight />
                    </button>
                  </>
                )}
                {step === 'processing' && (
                  <>
                    <button type="button" disabled={busy !== null} onClick={() => setStep('capture')} className="btn2">
                      Back to capture
                    </button>
                    <button type="button" disabled={busy !== null} onClick={() => void analyze()} className="btn3">
                      Retry analysis
                    </button>
                  </>
                )}
              </div>
              <p className="t2">
                {cameraOnly
                  ? `Camera-only development mode: no illumination. Capture takes ${captureShots} exposures from the Pi camera for temporal averaging; the LEDs and GPIO are not used.`
                  : 'Sequence: IR on → operator confirms alignment → capture switches the illumination to white, takes three exposures for temporal averaging, and restores IR.'}
              </p>
            </div>
          </Panel>

          <div className="stack">
            {operator && (
              <Panel labelledBy="st-led">
                <PanelHeader id="st-led" icon={<IcBulb />} orange title="Illumination (LED)">
                  <span
                    role="status"
                    className={`bd ${ledsAllowed && gpio?.available ? (gpio.provider === 'mock' ? 'b-warn' : 'b-ok') : 'b-off'}`}
                  >
                    {cameraOnly
                      ? 'Not used'
                      : !ledsAllowed
                        ? 'Disabled'
                        : gpio?.safety?.locked
                          ? 'Locked · not validated'
                          : gpio?.available
                            ? (gpio.provider === 'mock' ? 'Simulated · mock GPIO' : 'Physical LEDs')
                            : 'Unavailable'}
                  </span>
                </PanelHeader>
                {/* Real output first, from the unit's reported state; the preview below is UI only. */}
                <p className="t2" style={{ margin: '0 0 8px' }}>
                  <strong>Unit LED output:</strong>{' '}
                  <span data-testid="led-output-state">{ledOutputState({ cameraOnly, ledsAllowed, unitDown, gpio })}</span>
                </p>
                {cameraOnly ? (
                  <p className="t2" style={{ margin: '0 0 8px' }}>
                    Camera-only development mode: no IR or white LEDs are installed and GPIO is never switched. Images are
                    captured under room light only.
                  </p>
                ) : !ledsAllowed ? (
                  <p className="t2" style={{ margin: '0 0 8px' }} data-testid="illumination-disabled">
                    {unitDown
                      ? 'The unit is disconnected: no LED commands are sent. Illumination stays off until the unit is back and its hardware mode is confirmed.'
                      : 'Waiting to confirm this unit’s hardware mode: no LED commands are sent until it is known to have illumination.'}
                  </p>
                ) : gpio?.safety?.locked ? (
                  <p className="t2" style={{ margin: '0 0 8px' }} data-testid="illumination-locked">
                    Physical illumination is locked: the LED hardware and its optical safety have not been validated, so no
                    LED command is sent and captures that need illumination are refused.
                  </p>
                ) : gpio?.available && gpio.provider === 'mock' ? (
                  <p className="t2" style={{ margin: '0 0 8px' }}>
                    Simulated illumination: GPIO is in mock mode, so no IR or white LEDs are switched on this unit.
                  </p>
                ) : null}
                {/* Unit LED commands: only when the unit is confirmed LED-capable and its GPIO
                    answers (mock or validated physical). Pressed = the unit's reported mode. */}
                {ledsAllowed && gpio?.available && !gpio.safety?.locked ? (
                  <div role="group" aria-label="Unit LED commands" className="grid grid-cols-3 gap-2">
                    {LED_MODES.map((m) => (
                      <button
                        key={m.key}
                        type="button"
                        aria-label={`Unit LEDs: ${m.label}`}
                        aria-pressed={gpio.mode === m.key}
                        disabled={busy !== null}
                        onClick={() => void setMode(m.key)}
                        className={gpio.mode === m.key ? 'choice on' : 'choice'}
                        style={{ minHeight: 76, fontSize: 13 }}
                      >
                        <span className="material-symbols-outlined text-[20px]" aria-hidden="true">
                          {m.icon}
                        </span>
                        {m.label}
                      </button>
                    ))}
                  </div>
                ) : null}
                <IlluminationBrightnessPreview />
              </Panel>
            )}

            <Panel labelledBy="st-session">
              <PanelHeader id="st-session" icon={<IcList />} title="Session" />
              <div className="kv">
                <span>Stage</span>
                <span style={{ textTransform: 'capitalize' }}>{screening.status.replace('_', ' ')}</span>
              </div>
              <div className="kv">
                <span>Captures</span>
                <span className="tabular-nums">
                  {images.length} ({images.filter((i) => i.eye === 'od').length} OD · {images.filter((i) => i.eye === 'os').length} OS)
                </span>
              </div>
              <div className="kv">
                <span>Stage timings</span>
                <span className="tabular-nums" style={{ fontSize: 13 }}>
                  {stageTimings.length === 0
                    ? '—'
                    : stageTimings.map(([k, v]) => (
                        <span key={k} style={{ display: 'block' }}>
                          {k.replace(/_/g, ' ')}: {Math.round(Number(v))} ms
                        </span>
                      ))}
                </span>
              </div>
              <div className="grid grid-cols-2 gap-2" style={{ marginTop: 14 }}>
                <button type="button" disabled={busy !== null} onClick={() => setEnding('cancel')} className="btn2 danger">
                  Cancel Session
                </button>
                <button type="button" disabled={busy !== null} onClick={() => setEnding('finish')} className="btn3">
                  Finish Screening
                </button>
              </div>
            </Panel>
          </div>
        </div>
      )}

      {/* ============ RESULT ============ */}
      {step === 'result' && (
        <Panel>
          <EyeResultCard detail={detail} eye={eye} />
          <div className="acts-row" style={{ justifyContent: 'flex-end', marginTop: 22, paddingTop: 18, borderTop: '1px solid #E6EEF9' }}>
            <button
              type="button"
              disabled={busy !== null}
              onClick={() => {
                setStep('capture');
                setActionError(null);
              }}
              className="btn2"
            >
              Retake this eye
            </button>
            <button type="button" disabled={busy !== null} onClick={() => goToEye(other)} className="btn2">
              {otherEyeAction}
            </button>
            <button type="button" disabled={busy !== null} onClick={requestFinish} className="btn">
              {busy === 'finish' ? 'Finishing…' : 'Finish Screening'}
            </button>
          </div>
        </Panel>
      )}

      {/* End-session confirmation */}
      {ending && (
        <Modal title={ending === 'finish' ? 'Finish this screening?' : 'Cancel this session?'} onClose={() => setEnding(null)}>
          <p className="t2" style={{ fontSize: 14, lineHeight: 1.55 }}>
            {ending === 'finish'
              ? 'The session ends and its total time is recorded. Results wait for review and stay hidden from the patient until they are released.'
              : 'The session is marked cancelled and its total time is recorded.'}
          </p>
          {ending === 'finish' && awaitingAnalysis.length > 0 && (
            <Note role="alert">
              {awaitingAnalysis.map(eyeLabel).join(' and ')} {awaitingAnalysis.length > 1 ? 'have' : 'has'} images but no AI
              result. After finishing, no more captures or analyses can be added, and these results can&apos;t be released.
            </Note>
          )}
          <div className="acts-row" style={{ justifyContent: 'flex-end' }}>
            <button type="button" onClick={() => setEnding(null)} className="btn2">
              Keep session open
            </button>
            <button type="button" onClick={() => void end(ending)} className={ending === 'finish' ? 'btn' : 'btn-danger'}>
              {ending === 'finish' ? 'Finish' : 'Cancel Session'}
            </button>
          </div>
        </Modal>
      )}
    </div>
  );
}

/** Unit-camera live-view state → the wizard's camera fields. */
export function cameraViewState(state: PreviewState): { ready: boolean; error: string | null; notice: string | null } {
  switch (state.status) {
    case 'live':
      return { ready: true, error: null, notice: null };
    case 'failed':
      return { ready: false, error: state.message ?? 'Live preview unavailable.', notice: null };
    case 'connecting':
      return { ready: false, error: null, notice: null };
    default:
      // reconnecting / paused (capturing): no picture shown, no stale frame.
      return { ready: false, error: null, notice: state.message ?? null };
  }
}

/** "Right Eye (OD)" — the label every eye action uses. */
function eyeLabel(eye: EyeCode): string {
  return `${eyeName(eye)} (${eye.toUpperCase()})`;
}

/** Result-step action for the other eye, by where that eye stands. */
const OTHER_EYE_VERB: Record<EyeProgress, string> = {
  not_started: 'Screen',
  captured: 'Continue',
  analyzed: 'Review',
};

const PROGRESS_TEXT: Record<Exclude<EyeProgress, 'analyzed'>, string> = {
  not_started: 'Not screened',
  captured: 'Captured · not analyzed',
};

/** Both eyes of the session side by side; selecting one switches to it in
 *  this same session (its result, its capture, or its preparation). */
function EyeSwitcher({
  detail,
  active,
  disabled,
  onSelect,
}: {
  detail: ScreeningDetail;
  active: EyeCode;
  disabled: boolean;
  onSelect: (eye: EyeCode) => void;
}) {
  return (
    <div className="grid grid-cols-2 gap-3" role="group" aria-label="Eyes in this screening">
      {EYES.map((eye) => {
        const progress = eyeProgress(detail, eye);
        const result = currentResultFor(detail.aiResults, eye);
        const status = result ? CLASS_BADGE[result.classification]?.label ?? 'Analyzed' : PROGRESS_TEXT[progress as Exclude<EyeProgress, 'analyzed'>];
        return (
          <button
            key={eye}
            type="button"
            aria-pressed={active === eye}
            disabled={disabled}
            onClick={() => onSelect(eye)}
            className={active === eye ? 'choice on' : 'choice'}
          >
            {eyeLabel(eye)}
            <span className="t2">{status}</span>
          </button>
        );
      })}
    </div>
  );
}

const CLASS_BADGE = {
  referral: { tone: 'b-alert', label: 'Referral Needed' },
  inconclusive: { tone: 'b-warn', label: 'Inconclusive' },
  normal: { tone: 'b-ok', label: 'Normal' },
} as const;

/** Per-eye AI result: classification, images, confidence, recommendation and
 *  the screening-not-diagnosis disclaimer. Simulated / development inputs are
 *  always labelled. */
export function EyeResultCard({ detail, eye }: { detail: ScreeningDetail; eye: 'od' | 'os' }) {
  // The server's current result for this eye; a retake clears it until re-analyzed.
  const result = currentResultFor(detail.aiResults, eye);
  const shot = detail.images.filter((i) => i.eye === eye).sort((a, b) => a.shot_index - b.shot_index)[0];

  if (!result) {
    return <p className="t2" style={{ textAlign: 'center', padding: '20px 0' }}>No AI result for the {eye.toUpperCase()} eye yet.</p>;
  }

  const badge = CLASS_BADGE[result.classification] ?? CLASS_BADGE.normal;

  const recommendation =
    result.classification === 'referral'
      ? 'Referral recommended: please schedule a comprehensive eye examination with an ophthalmologist within two weeks.'
      : result.classification === 'inconclusive'
        ? 'Repeat screening recommended: the captured images were insufficient for a reliable assessment.'
        : 'No referral recommended at this time. Routine follow-up per the clinic schedule.';

  const simulated = result.provider === 'mock';
  const devSource = shot?.capture_source && shot.capture_source !== 'raspberrypi' ? shot.capture_source : null;

  const figures: { src: string; alt: string; caption: string }[] = [];
  if (shot) {
    figures.push({
      src: shot.image_path,
      alt: `${eye.toUpperCase()} original capture`,
      caption: devSource ? 'Development capture' : 'Fundus Photograph',
    });
  }
  if (result.processed_image_path) {
    figures.push({ src: result.processed_image_path, alt: `${eye.toUpperCase()} processed image`, caption: 'Processed image' });
  }
  if (result.grad_cam_path) {
    figures.push({
      src: result.grad_cam_path,
      alt: `${eye.toUpperCase()} attention heatmap`,
      caption: `Attention heatmap${simulated ? ' · simulated' : ''}`,
    });
  }

  return (
    <div className="stack" style={{ gap: 18 }}>
      {simulated && (
        <div role="note" className="note">
          Simulated result — not produced by the trained model. Do not use for any clinical decision.
        </div>
      )}
      {devSource === 'pi-camera-only' && (
        <div role="note" className="note">
          Camera-only development capture (Pi camera, no illumination) — Development / Not for clinical use. This result cannot
          be released.
        </div>
      )}
      {devSource && devSource !== 'pi-camera-only' && (
        <div role="note" className="note">
          Development capture ({devSource === 'mock' ? 'synthetic image' : devSource === 'webcam' ? 'webcam' : 'test image'}) — not a
          clinical fundus image from the PeekSee camera.
        </div>
      )}
      <div className="ph" style={{ marginBottom: 0 }}>
        <span className="ph-i">
          <IcEye />
        </span>
        <h3 className="pt">
          {eyeName(eye)} — {simulated ? 'Simulated Result' : 'AI Screening Result'}
        </h3>
        <span className={`bd ${badge.tone}`} style={{ fontSize: 13, minHeight: 30, padding: '0 12px' }}>
          {badge.label}
        </span>
      </div>

      {figures.length > 0 && (
        <div className="grid grid-cols-1 sm:grid-cols-3 gap-3">
          {figures.map((f) => (
            <figure key={f.alt} className="m-0 flex flex-col gap-2">
              <img alt={f.alt} className="w-full h-32 object-cover rounded-2xl border border-pk-border" src={`/api/camera/captures/${f.src.split(/[\\/]/).pop()}`} />
              <figcaption className="t2" style={{ textAlign: 'center' }}>
                {f.caption}
              </figcaption>
            </figure>
          ))}
        </div>
      )}

      <div className="grid sm:grid-cols-2 gap-x-6">
        <div className="kv" style={{ paddingTop: 12, borderTop: '1px solid #E6EEF9' }}>
          <span>Confidence Score</span>
          <span className="tabular-nums">{Math.round(result.confidence * 100)}%</span>
        </div>
        <div className="kv" style={{ paddingTop: 12, borderTop: '1px solid #E6EEF9' }}>
          <span>Model version</span>
          <span className="mono" style={{ display: 'inline-flex', alignItems: 'center', gap: 6, justifyContent: 'flex-end' }}>
            {result.model_version}
            {result.provider === 'mock' && <span className="bd b-warn">Simulated</span>}
          </span>
        </div>
      </div>

      <div className="note blue">{recommendation}</div>

      <p className="t2" style={{ fontStyle: 'italic', margin: 0 }}>
        This is a preliminary AI-assisted screening result — it is <strong>not a diagnosis</strong>. The result must be
        reviewed and confirmed by a qualified ophthalmologist.
      </p>
    </div>
  );
}
