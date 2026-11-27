import { get, post } from './api';
import { readMultipartStream } from './cameraStream';
import defaultTestImage from '../assets/eye-square.webp';

/**
 * Camera sources for the screening wizard. Every source implements the same
 * `CameraSource` interface, so the wizard runs one workflow (preview →
 * capture → analyze) whatever produced the images:
 *
 *  - device:     the unit's own camera via the backend (Raspberry Pi IMX219
 *                in production or camera-only development mode, the mock
 *                provider in development). Preview is the backend MJPEG
 *                stream, read frame by frame so a frozen or dropped stream
 *                is detected (never shown as live) and reconnected; capture
 *                runs the server-side triple shot (with the LED sequence
 *                unless the unit is in camera-only mode).
 *  - webcam:     development only — the Mac webcam via getUserMedia. Frames
 *                are grabbed here and uploaded; the backend runs the same LED
 *                sequence, triple-shot grouping and encrypted storage.
 *  - test-image: development only — a bundled or chosen image file, uploaded
 *                the same way.
 *
 * The browser sources are offered only when /api/meta reports
 * camera.browserSources (HARDWARE_MODE=mock); the backend refuses their
 * uploads otherwise.
 */

export type CameraSourceKind = 'device' | 'webcam' | 'test-image';
export type Eye = 'od' | 'os';

export type CameraPreview =
  /** Unit camera: the latest live frame (object URL); null = no live picture right now. */
  | {
      type: 'stream';
      subscribe(listener: (frameUrl: string | null) => void): () => void;
      /** The JPEG on screen right now (null = no live picture) — read by the pupil guidance. */
      latestFrame?(): Blob | null;
    }
  | { type: 'video'; element: HTMLVideoElement }
  | { type: 'image'; url: string };

/** Unit camera live-view state (device source). */
export type PreviewStatus = 'connecting' | 'live' | 'reconnecting' | 'paused' | 'failed';
export interface PreviewState {
  status: PreviewStatus;
  /** Operator-facing explanation (reconnecting / paused / failed). */
  message?: string;
}

export interface CameraSource {
  readonly kind: CameraSourceKind;
  readonly label: string;
  /** Acquire the camera/stream/image. Rejects with a CameraError. */
  start(): Promise<void>;
  /** Release everything (camera tracks, object URLs). Safe to call twice. */
  stop(): void;
  /** What the viewport shows; null until start() resolved. */
  preview(): CameraPreview | null;
  /** Per-eye capture through the backend (same screening workflow for all sources). */
  captureEye(screeningId: string | number, eye: Eye, shots: number): Promise<CaptureEyeResponse>;
  /** True while the preview is expected to drop (the unit camera releases
   *  its live stream for the still capture and reconnects afterwards). */
  readonly capturing?: boolean;
}

export interface CaptureEyeResponse {
  shots: number;
  group: string;
  steps: string[];
  captureMs: number;
  /** 'none' = camera-only development capture (GPIO never used). */
  illumination?: 'led-sequence' | 'none';
  /** Only the IMX219 with LED illumination is a clinical capture. */
  clinical?: boolean;
}

export type CameraErrorCode =
  | 'PERMISSION_DENIED'
  | 'NOT_FOUND'
  | 'IN_USE'
  | 'INSECURE_CONTEXT'
  | 'UNSUPPORTED'
  | 'DISCONNECTED'
  | 'NOT_READY'
  | 'LOAD_FAILED';

export class CameraError extends Error {
  readonly code: CameraErrorCode;
  constructor(code: CameraErrorCode, message: string) {
    super(message);
    this.code = code;
  }
}

/** Maps getUserMedia failures to a message the operator can act on. */
export function toCameraError(err: unknown): CameraError {
  if (err instanceof CameraError) return err;
  const name = (err as { name?: string } | null)?.name ?? '';
  switch (name) {
    case 'NotAllowedError':
    case 'SecurityError':
    case 'PermissionDeniedError':
      return new CameraError(
        'PERMISSION_DENIED',
        'Camera access was blocked. Allow camera access for this site in the browser (and in macOS System Settings → Privacy & Security → Camera), then try again.',
      );
    case 'NotFoundError':
    case 'DevicesNotFoundError':
    case 'OverconstrainedError':
      return new CameraError('NOT_FOUND', 'No camera was found. Connect a webcam, or choose another camera source.');
    case 'NotReadableError':
    case 'TrackStartError':
    case 'AbortError':
      return new CameraError('IN_USE', 'The camera is in use by another app (e.g. Zoom, FaceTime) or could not be started. Close it and try again.');
    default:
      return new CameraError('LOAD_FAILED', (err as Error | null)?.message || 'The camera could not be started.');
  }
}

/** Long edge cap for uploaded frames (≈ IMX219 half-res; keeps uploads small). */
const MAX_FRAME_EDGE = 1640;
const JPEG_QUALITY = 0.92;
/** Spacing between the exposures of one capture (temporal-averaging input). */
const SHOT_INTERVAL_MS = 120;

export interface EncodedFrame {
  mime: 'image/jpeg';
  data: string;
}

/** Draws a video/image to a canvas (long edge capped) and encodes it as JPEG. */
export function encodeFrame(source: CanvasImageSource, width: number, height: number): EncodedFrame {
  const scale = Math.min(1, MAX_FRAME_EDGE / Math.max(width, height));
  const canvas = document.createElement('canvas');
  canvas.width = Math.round(width * scale);
  canvas.height = Math.round(height * scale);
  const ctx = canvas.getContext('2d');
  if (!ctx) throw new CameraError('UNSUPPORTED', 'This browser cannot capture frames (no canvas support).');
  ctx.drawImage(source, 0, 0, canvas.width, canvas.height);
  const dataUrl = canvas.toDataURL('image/jpeg', JPEG_QUALITY);
  const data = dataUrl.slice(dataUrl.indexOf(',') + 1);
  if (!dataUrl.startsWith('data:image/jpeg') || !data) {
    throw new CameraError('UNSUPPORTED', 'This browser could not encode the captured frame.');
  }
  return { mime: 'image/jpeg', data };
}

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

function uploadFrames(
  screeningId: string | number,
  eye: Eye,
  source: 'webcam' | 'test-image',
  frames: EncodedFrame[],
): Promise<CaptureEyeResponse> {
  return post<CaptureEyeResponse>(`/api/screenings/${screeningId}/capture-upload`, { eye, source, frames });
}

/* ------------------------------------------------------------- device --- */

export interface DeviceSourceOptions {
  /** Live-view state changes (connecting → live → reconnecting/failed …). */
  onStatus?: (state: PreviewState) => void;
  /** Injectable for tests. */
  fetchFn?: typeof fetch;
  /** No first frame this long after (re)connecting → treat as dropped (ms). */
  firstFrameMs?: number;
  /** No new frame this long while live → frozen → dropped (ms). */
  stallMs?: number;
  /** Automatic reconnect attempts before giving up (operator presses Try again). */
  maxReconnects?: number;
  /** First reconnect delay; doubles per attempt (ms). */
  reconnectDelayMs?: number;
  createObjectURL?: (blob: Blob) => string;
  revokeObjectURL?: (url: string) => void;
}

const DEVICE_DEFAULTS = { firstFrameMs: 12_000, stallMs: 3_000, maxReconnects: 3, reconnectDelayMs: 1_000 };

/**
 * The unit camera. The live view is read frame by frame (lib/cameraStream):
 *  - ready = frames are arriving (start() resolves on the first one);
 *  - a stream that ends, errors or stops delivering frames (frozen) is
 *    dropped at once — the stale picture is cleared, never left on screen
 *    as if live — and reconnected with backoff; after maxReconnects the
 *    source fails with the backend's reason (GET /api/camera/status: no
 *    camera detected, camera app missing, …);
 *  - a capture pauses the view (the Pi needs the camera for the stills) and
 *    reconnects afterwards.
 */
export function createDeviceSource(options: DeviceSourceOptions = {}): CameraSource {
  const fetchFn = options.fetchFn ?? ((input: RequestInfo | URL, init?: RequestInit) => fetch(input, init));
  const toUrl = options.createObjectURL ?? ((blob: Blob) => URL.createObjectURL(blob));
  const revoke = options.revokeObjectURL ?? ((url: string) => URL.revokeObjectURL(url));
  const firstFrameMs = options.firstFrameMs ?? DEVICE_DEFAULTS.firstFrameMs;
  const stallMs = options.stallMs ?? DEVICE_DEFAULTS.stallMs;
  const maxReconnects = options.maxReconnects ?? DEVICE_DEFAULTS.maxReconnects;
  const reconnectDelayMs = options.reconnectDelayMs ?? DEVICE_DEFAULTS.reconnectDelayMs;

  let state: PreviewState = { status: 'connecting' };
  let frameUrl: string | null = null;
  /** The previous frame's URL is revoked one frame late, so an <img> still decoding it never breaks. */
  let previousUrl: string | null = null;
  /** The JPEG behind frameUrl (pupil guidance reads it; no extra camera access). */
  let frameBlob: Blob | null = null;
  const listeners = new Set<(url: string | null) => void>();
  let controller: AbortController | null = null;
  let generation = 0;
  let connectStartedAt = 0;
  let lastFrameAt = 0;
  let attempts = 0;
  let watchdog: ReturnType<typeof setInterval> | null = null;
  let retryTimer: ReturnType<typeof setTimeout> | null = null;
  let started = false;
  let stopped = false;
  let capturing = false;
  let waiter: { resolve: () => void; reject: (e: CameraError) => void } | null = null;

  function setState(next: PreviewState) {
    state = next;
    options.onStatus?.(next);
    if (next.status === 'live') {
      waiter?.resolve();
      waiter = null;
    } else if (next.status === 'failed') {
      waiter?.reject(new CameraError('DISCONNECTED', next.message ?? 'Live preview unavailable.'));
      waiter = null;
    }
  }

  function setFrame(url: string | null) {
    if (previousUrl) revoke(previousUrl);
    previousUrl = frameUrl;
    frameUrl = url;
    if (url === null) frameBlob = null;
    if (url === null && previousUrl) {
      revoke(previousUrl);
      previousUrl = null;
    }
    listeners.forEach((l) => l(url));
  }

  function disconnect() {
    generation++;
    controller?.abort();
    controller = null;
  }

  function connect() {
    disconnect();
    if (retryTimer) clearTimeout(retryTimer);
    retryTimer = null;
    const gen = generation;
    controller = new AbortController();
    connectStartedAt = Date.now();
    lastFrameAt = 0;
    if (attempts === 0) setState({ status: 'connecting' });
    readMultipartStream(
      // transport=fetch: plain byte stream (Safari cannot fetch-read multipart/x-mixed-replace).
      `/api/camera/preview?transport=fetch&t=${Date.now()}`,
      (frame) => {
        if (gen !== generation) return;
        lastFrameAt = Date.now();
        const blob = new Blob([frame.bytes as BlobPart], { type: frame.mime });
        setFrame(toUrl(blob));
        frameBlob = blob;
        if (state.status !== 'live') {
          attempts = 0;
          setState({ status: 'live' });
        }
      },
      controller.signal,
      fetchFn,
    ).then(
      () => {
        if (gen === generation) drop('The live preview stream ended.');
      },
      (err: { name?: string; message?: string; status?: number }) => {
        if (gen !== generation || err?.name === 'AbortError') return;
        drop(err?.message || 'The live preview connection was lost.', err?.status);
      },
    );
  }

  /** The stream is gone or frozen: clear the picture, then retry or fail. */
  function drop(reason: string, httpStatus?: number) {
    disconnect();
    setFrame(null);
    if (stopped || capturing) return;
    const final = httpStatus === 401 || httpStatus === 403 || attempts >= maxReconnects;
    if (final) {
      void fail(reason);
      return;
    }
    attempts++;
    setState({ status: 'reconnecting', message: `${reason} Reconnecting…` });
    retryTimer = setTimeout(connect, reconnectDelayMs * 2 ** (attempts - 1));
  }

  async function fail(reason: string) {
    // The backend knows why (no camera detected, camera app missing, process crashed).
    let details = '';
    try {
      const health = await get<{ status: string; details?: string }>('/api/camera/status');
      if (health.status !== 'ready' && health.details) details = health.details;
    } catch {
      /* status unavailable: keep the stream's own reason */
    }
    if (stopped) return;
    setState({
      status: 'failed',
      message: details
        ? `Camera unavailable: ${details}`
        : `${reason} Check the camera connection, then press Try again.`,
    });
  }

  function tick() {
    if (stopped || capturing || !controller) return;
    const now = Date.now();
    if (state.status === 'live' && now - lastFrameAt > stallMs) {
      drop(`No new frames for ${Math.max(1, Math.round(stallMs / 1000))} s — the preview froze.`);
    } else if (state.status !== 'live' && now - connectStartedAt > firstFrameMs) {
      drop('The camera did not deliver a picture.');
    }
  }

  const streamPreview: CameraPreview = {
    type: 'stream',
    subscribe(listener) {
      listeners.add(listener);
      listener(frameUrl);
      return () => {
        listeners.delete(listener);
      };
    },
    latestFrame: () => frameBlob,
  };

  return {
    kind: 'device',
    label: 'Unit camera',
    get capturing() {
      return capturing;
    },
    start() {
      started = true;
      stopped = false;
      attempts = 0;
      const ready = new Promise<void>((resolve, reject) => {
        waiter = { resolve, reject };
      });
      watchdog = setInterval(tick, Math.max(20, Math.min(250, Math.floor(stallMs / 3))));
      connect();
      return ready;
    },
    stop() {
      stopped = true;
      started = false;
      waiter = null;
      if (watchdog) clearInterval(watchdog);
      if (retryTimer) clearTimeout(retryTimer);
      watchdog = null;
      retryTimer = null;
      disconnect();
      setFrame(null);
      listeners.clear();
    },
    preview: () => (started && !stopped ? streamPreview : null),
    async captureEye(screeningId, eye) {
      capturing = true;
      // The Pi needs the camera for the stills: close the live view first
      // (no frozen frame left on screen while capturing).
      disconnect();
      setFrame(null);
      setState({ status: 'paused', message: 'Capturing — the live preview resumes after the exposures.' });
      try {
        return await post<CaptureEyeResponse>(`/api/screenings/${screeningId}/capture`, { eye });
      } finally {
        capturing = false;
        attempts = 0;
        if (!stopped && started) connect();
      }
    },
  };
}

/* ------------------------------------------------------------- webcam --- */

export interface WebcamOptions {
  /** Called when the camera stops on its own (unplugged, revoked, sleep). */
  onEnded?: () => void;
  /** Injectable for tests. */
  mediaDevices?: Pick<MediaDevices, 'getUserMedia'>;
  /** Injectable for tests: frame encoder. */
  encode?: (video: HTMLVideoElement) => EncodedFrame;
}

export function createWebcamSource(options: WebcamOptions = {}): CameraSource {
  let stream: MediaStream | null = null;
  let video: HTMLVideoElement | null = null;
  let stopped = false;
  const encode = options.encode ?? ((v: HTMLVideoElement) => encodeFrame(v, v.videoWidth, v.videoHeight));

  function release() {
    stream?.getTracks().forEach((t) => {
      t.onended = null;
      t.stop();
    });
    stream = null;
    if (video) {
      video.pause();
      video.srcObject = null;
      video.remove();
    }
    video = null;
  }

  return {
    kind: 'webcam',
    label: 'Webcam',
    async start() {
      const media = options.mediaDevices ?? (typeof navigator !== 'undefined' ? navigator.mediaDevices : undefined);
      if (!media?.getUserMedia) {
        throw typeof window !== 'undefined' && window.isSecureContext === false
          ? new CameraError('INSECURE_CONTEXT', 'The webcam needs a secure page. Open the app at http://localhost:5173 (or over HTTPS).')
          : new CameraError('UNSUPPORTED', 'This browser does not support webcam access.');
      }
      try {
        stream = await media.getUserMedia({
          audio: false,
          video: { width: { ideal: 1640 }, height: { ideal: 1232 }, facingMode: 'user' },
        });
      } catch (err) {
        throw toCameraError(err);
      }
      if (stopped) {
        // The wizard moved on while the permission prompt was open.
        release();
        return;
      }
      stream.getVideoTracks().forEach((t) => {
        t.onended = () => {
          release();
          options.onEnded?.();
        };
      });
      // The preview shows this same element, so a capture always draws the
      // frame the operator is looking at.
      video = document.createElement('video');
      video.muted = true;
      video.playsInline = true;
      video.autoplay = true;
      video.srcObject = stream;
      try {
        await video.play();
      } catch {
        /* autoplay can be deferred until the element is attached; frames are checked at capture */
      }
    },
    stop() {
      stopped = true;
      release();
    },
    preview: () => (video ? { type: 'video', element: video } : null),
    async captureEye(screeningId, eye, shots) {
      if (!video || !stream) throw new CameraError('DISCONNECTED', 'The webcam is not running. Re-select the source or reload the page.');
      if (!options.encode && (video.readyState < 2 || video.videoWidth === 0)) {
        throw new CameraError('NOT_READY', 'The webcam is still starting — wait for the live picture, then capture again.');
      }
      const frames: EncodedFrame[] = [];
      for (let i = 0; i < shots; i++) {
        if (i > 0) await sleep(SHOT_INTERVAL_MS);
        if (!video) throw new CameraError('DISCONNECTED', 'The webcam stopped during capture.');
        frames.push(encode(video));
      }
      return uploadFrames(screeningId, eye, 'webcam', frames);
    },
  };
}

/* --------------------------------------------------------- test image --- */

export interface TestImageOptions {
  /** A chosen image file; the bundled sample eye image when omitted. */
  file?: File | null;
  /** Injectable for tests. */
  loadImage?: (url: string) => Promise<HTMLImageElement>;
  encode?: (img: HTMLImageElement) => EncodedFrame;
}

function loadImageElement(url: string): Promise<HTMLImageElement> {
  return new Promise((resolve, reject) => {
    const img = new Image();
    img.onload = () => resolve(img);
    img.onerror = () => reject(new CameraError('LOAD_FAILED', 'The test image could not be loaded. Choose a JPEG, PNG or WebP image.'));
    img.src = url;
  });
}

export function createTestImageSource(options: TestImageOptions = {}): CameraSource {
  let objectUrl: string | null = null;
  let img: HTMLImageElement | null = null;
  let url: string | null = null;
  const encode = options.encode ?? ((el: HTMLImageElement) => encodeFrame(el, el.naturalWidth, el.naturalHeight));

  return {
    kind: 'test-image',
    label: 'Test image',
    async start() {
      if (options.file) {
        if (!options.file.type.startsWith('image/')) {
          throw new CameraError('LOAD_FAILED', 'Choose an image file (JPEG, PNG or WebP).');
        }
        objectUrl = URL.createObjectURL(options.file);
      }
      const src = objectUrl ?? defaultTestImage;
      img = await (options.loadImage ?? loadImageElement)(src);
      url = src;
    },
    stop() {
      if (objectUrl) URL.revokeObjectURL(objectUrl);
      objectUrl = null;
      img = null;
      url = null;
    },
    preview: () => (url ? { type: 'image', url } : null),
    async captureEye(screeningId, eye, shots) {
      if (!img) throw new CameraError('NOT_READY', 'The test image is not loaded yet.');
      const frame = encode(img);
      return uploadFrames(screeningId, eye, 'test-image', Array.from({ length: shots }, () => frame));
    },
  };
}

/* ------------------------------------------------------------ factory --- */

export function createCameraSource(
  kind: CameraSourceKind,
  opts: { file?: File | null; onEnded?: () => void; onStatus?: (state: PreviewState) => void } = {},
): CameraSource {
  if (kind === 'webcam') return createWebcamSource({ onEnded: opts.onEnded });
  if (kind === 'test-image') return createTestImageSource({ file: opts.file });
  return createDeviceSource({ onStatus: opts.onStatus });
}

const SOURCE_KEY = 'peeksee.cameraSource';

/** Remembered dev source choice (per browser; falls back to the unit camera). */
export function loadSourcePreference(): CameraSourceKind {
  try {
    const v = localStorage.getItem(SOURCE_KEY);
    return v === 'webcam' || v === 'test-image' ? v : 'device';
  } catch {
    return 'device';
  }
}

export function saveSourcePreference(kind: CameraSourceKind): void {
  try {
    localStorage.setItem(SOURCE_KEY, kind);
  } catch {
    /* storage unavailable: the choice just isn't remembered */
  }
}
