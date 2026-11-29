import fs from 'node:fs';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { spawn } from 'node:child_process';
import type { ChildProcessWithoutNullStreams } from 'node:child_process';
import { ApiError } from '../../lib/ApiError.js';
import type { CameraHealth, CameraProvider, CaptureResult, PreviewHandle } from './index.js';

type RealMode = 'raspberrypi' | 'pi-camera-only';

/** Camera app names: Raspberry Pi OS Bookworm+ ships `rpicam-*`; the older
 *  `libcamera-*` names were compatibility symlinks (removed in later releases). */
export interface CameraApps {
  vid: string;
  still: string;
}

export const LIBCAMERA_APPS: CameraApps = { vid: 'libcamera-vid', still: 'libcamera-still' };
export const RPICAM_APPS: CameraApps = { vid: 'rpicam-vid', still: 'rpicam-still' };

/** Picks rpicam-* when installed (searching PATH), else libcamera-*. */
export function resolveCameraApps(envPath = process.env.PATH ?? ''): CameraApps {
  const dirs = envPath.split(path.delimiter).filter(Boolean);
  const has = (bin: string) => dirs.some((d) => fs.existsSync(path.join(d, bin)));
  return has(RPICAM_APPS.still) && has(RPICAM_APPS.vid) ? RPICAM_APPS : LIBCAMERA_APPS;
}

/**
 * Optional sensor tuning shared by the preview and the still (CAMERA_TUNING_FILE /
 * CAMERA_AWB_GAINS, validated in config.ts). Unset = the camera apps' own
 * defaults: the auto-detected tuning file and automatic white balance.
 * EXPERIMENTAL: values are not calibrated for the clinical LED illumination.
 */
export interface CameraTuning {
  /** Absolute path of a libcamera tuning JSON, passed as `--tuning-file`. */
  tuningFile?: string;
  /** Manual red/blue gains [red, blue], passed as `--awbgains r,b` (disables AWB). */
  awbGains?: readonly [number, number];
}

/**
 * The tuning arguments for rpicam-* / libcamera-* (both apps accept the same
 * option names). Returned as separate argv entries for spawn() — no shell
 * is involved, so a path is never interpreted as a command.
 */
export function cameraTuningArgs(tuning: CameraTuning = {}): string[] {
  const args: string[] = [];
  if (tuning.tuningFile) args.push('--tuning-file', tuning.tuningFile);
  if (tuning.awbGains) args.push('--awbgains', `${tuning.awbGains[0]},${tuning.awbGains[1]}`);
  return args;
}

/** `*-vid` arguments: MJPEG preview on stdout. */
export function buildPreviewArgs(o: { width: number; height: number; fps: number; tuning?: CameraTuning }): string[] {
  return [
    '-t', '0',
    '--width', String(o.width),
    '--height', String(o.height),
    '--framerate', String(o.fps),
    '--codec', 'mjpeg',
    '--output', '-',
    '--nopreview',
    ...cameraTuningArgs(o.tuning),
  ];
}

/** `*-still` arguments: one full-resolution JPEG on stdout. */
export function buildStillArgs(o: { width: number; height: number; tuning?: CameraTuning }): string[] {
  return [
    '-o', '-',
    '--width', String(o.width),
    '--height', String(o.height),
    '--nopreview',
    '-t', '1',
    '--quality', '95',
    ...cameraTuningArgs(o.tuning),
  ];
}

export interface RaspberryPiOptions {
  /** Injectable process runner for tests. Defaults to child_process.spawn. */
  spawnFn?: typeof spawn;
  /** Camera app names (default libcamera-*; the factory resolves rpicam-* when present). */
  apps?: CameraApps;
  previewWidth?: number;
  previewHeight?: number;
  previewFps?: number;
  captureWidth?: number;
  captureHeight?: number;
  /** A still that takes longer than this is killed and reported (ms). */
  captureTimeoutMs?: number;
  /** Camera detection (app installed + a camera attached); injectable for
   *  tests. Default: `<still app> --list-cameras`. */
  checkBinary?: () => Promise<CameraDetection>;
  /** HARDWARE_MODE this provider serves (health/mode label). Default raspberrypi. */
  mode?: RealMode;
  /** No first frame this long after the preview process starts → disconnected (ms). */
  firstFrameTimeoutMs?: number;
  /** No new frame this long while previewing → frozen → disconnected (ms). */
  stallTimeoutMs?: number;
  /** A detection result is reused this long (health is polled) (ms). */
  detectCacheMs?: number;
  /** Optional tuning file / manual AWB gains, applied to preview AND still. */
  tuning?: CameraTuning;
}

export interface CameraDetection {
  ok: boolean;
  details?: string;
  /** Sensor of the first detected camera, e.g. "imx219". */
  sensor?: string;
}

const DEFAULTS = {
  previewWidth: 640,
  previewHeight: 480,
  previewFps: 15,
  captureWidth: 3280,
  captureHeight: 2464,
  captureTimeoutMs: 15_000,
  // rpicam-vid needs ~1–3 s to open the sensor and settle AE before frame 1.
  firstFrameTimeoutMs: 10_000,
  stallTimeoutMs: 5_000,
  detectCacheMs: 5_000,
};

export const NO_CAMERA_DETAILS =
  'No camera detected. Check the ribbon cable (contacts facing the right way, latch closed) and that the IMX219 is enabled (camera_auto_detect=1 or dtoverlay=imx219 in /boot/firmware/config.txt), then reboot.';

/**
 * Parses `rpicam-still --list-cameras`: one line per camera such as
 * `0 : imx219 [3280x2464 10-bit RGGB] (/base/.../imx219@10)`, or
 * "No cameras available!".
 */
export function parseCameraList(output: string): { sensors: string[] } {
  const sensors: string[] = [];
  for (const line of output.split('\n')) {
    const m = /^\s*\d+\s*:\s*([A-Za-z0-9_-]+)/.exec(line);
    if (m) sensors.push(m[1].toLowerCase());
  }
  return { sensors };
}

function defaultDetect(bin: string, spawnFn: typeof spawn): () => Promise<CameraDetection> {
  return () =>
    new Promise((resolve) => {
      let out = '';
      let done = false;
      const finish = (r: CameraDetection) => {
        if (done) return;
        done = true;
        clearTimeout(timer);
        resolve(r);
      };
      const child = spawnFn(bin, ['--list-cameras']);
      const timer = setTimeout(() => {
        child.kill?.('SIGKILL');
        finish({ ok: false, details: `${bin} --list-cameras did not answer` });
      }, 8_000);
      timer.unref?.();
      child.stdout?.on('data', (c: Buffer) => (out = (out + c.toString('utf8')).slice(-8000)));
      child.stderr?.on('data', (c: Buffer) => (out = (out + c.toString('utf8')).slice(-8000)));
      child.on('error', (e) => {
        finish({ ok: false, details: (e as NodeJS.ErrnoException).code === 'ENOENT' ? `${bin} not found — install rpicam-apps` : e.message });
      });
      child.on('close', (code) => {
        const { sensors } = parseCameraList(out);
        if (sensors.length > 0) finish({ ok: true, sensor: sensors[0] });
        else if (code === 0 || /no cameras/i.test(out)) finish({ ok: false, details: NO_CAMERA_DETAILS });
        else finish({ ok: false, details: stderrHint(out) || `${bin} --list-cameras exited with code ${code}` });
      });
    });
}

/** Parses MJPEG frames (FFD8 … FFD9) out of the camera app's stdout. */
function createMjpegParser(onFrame: (buf: Buffer) => void) {
  let buffer = Buffer.alloc(0);
  return (chunk: Buffer) => {
    buffer = Buffer.concat([buffer, chunk]);
    while (true) {
      const start = buffer.indexOf(Buffer.from([0xff, 0xd8]));
      if (start === -1) return;
      const end = buffer.indexOf(Buffer.from([0xff, 0xd9]), start);
      if (end === -1) {
        if (buffer.length > 8 * 1024 * 1024) buffer = buffer.subarray(start); // never grow unbounded
        return;
      }
      onFrame(buffer.subarray(start, end + 2));
      buffer = buffer.subarray(end + 2);
    }
  };
}

/** Last stderr line worth showing an operator (camera apps log progress there). */
function stderrHint(stderr: string): string {
  const lines = stderr
    .split('\n')
    .map((l) => l.trim())
    .filter((l) => /error|fail|no cameras|not available|busy|timeout/i.test(l));
  return (lines.pop() ?? '').slice(0, 200);
}

const noCamera = (stderr: string) => /no cameras/i.test(stderr);

interface Subscriber {
  onFrame: ((frame: Buffer) => void)[];
  onEnd: (() => void)[];
}

/**
 * Raspberry Pi IMX219 camera provider (rpicam/libcamera apps).
 *  - preview: one shared `*-vid` MJPEG process on stdout, fanned out to every
 *    viewer (the camera can only be opened by one process at a time).
 *  - capture: `*-still` full-res still (3280x2464 default) to stdout. The
 *    preview process is stopped first so the still can open the camera;
 *    viewers get an end-of-stream and reconnect after the capture.
 * Statuses: ready / unavailable (app missing or no camera detected) /
 * disconnected (preview process died, or delivered no frame: never started
 * or froze) / error (unexpected failure). Failures are 503s with the camera
 * app's own error line — never a simulated success or a mock frame.
 * The same provider serves HARDWARE_MODE=pi-camera-only (mode label only:
 * the camera itself never touches GPIO).
 */
export function createRaspberryPiCameraProvider(options: RaspberryPiOptions = {}): CameraProvider {
  const spawnFn = options.spawnFn ?? spawn;
  const apps = options.apps ?? LIBCAMERA_APPS;
  const mode: RealMode = options.mode ?? 'raspberrypi';
  const detect = options.checkBinary ?? defaultDetect(apps.still, spawnFn);
  const firstFrameTimeoutMs = options.firstFrameTimeoutMs ?? DEFAULTS.firstFrameTimeoutMs;
  const stallTimeoutMs = options.stallTimeoutMs ?? DEFAULTS.stallTimeoutMs;
  const detectCacheMs = options.detectCacheMs ?? DEFAULTS.detectCacheMs;
  const previewWidth = options.previewWidth ?? DEFAULTS.previewWidth;
  const previewHeight = options.previewHeight ?? DEFAULTS.previewHeight;
  const previewFps = options.previewFps ?? DEFAULTS.previewFps;
  const captureWidth = options.captureWidth ?? DEFAULTS.captureWidth;
  const captureHeight = options.captureHeight ?? DEFAULTS.captureHeight;
  const captureTimeoutMs = options.captureTimeoutMs ?? DEFAULTS.captureTimeoutMs;
  const tuning = options.tuning;

  let lastHealth: CameraHealth = { status: 'unavailable', mode };
  let sensor: string | undefined;
  type Preview = {
    child: ChildProcessWithoutNullStreams;
    subscribers: Set<Subscriber>;
    exited: Promise<void>;
    /** A frame arrived and the last one is recent (not frozen). */
    live: boolean;
    watchdog: NodeJS.Timeout | null;
  };
  let preview: Preview | null = null;
  /** Serializes stills: one camera, one capture at a time. */
  let pendingCapture: Promise<unknown> | null = null;
  /** The running still process (killed on shutdown). */
  let stillChild: ReturnType<typeof spawn> | null = null;
  let detected: { at: number; result: CameraDetection } | null = null;
  let closed = false;
  /** lastHealth is a failure the camera process itself reported (crash,
   *  freeze, no sensor): kept until a frame or a still succeeds again. */
  let processFault = false;

  function fault(h: CameraHealth): CameraHealth {
    processFault = true;
    lastHealth = h;
    return h;
  }
  function recovered() {
    processFault = false;
    lastHealth = health('ready');
  }

  const health = (status: CameraHealth['status'], details?: string): CameraHealth => ({
    status,
    mode,
    ...(details ? { details } : {}),
    ...(sensor ? { sensor } : {}),
  });

  function armWatchdog(current: Preview, ms: number, details: string) {
    if (current.watchdog) clearTimeout(current.watchdog);
    current.watchdog = setTimeout(() => {
      if (preview !== current) return;
      // Frozen or never started: stale frames must not pass for live video.
      fault(health('disconnected', details));
      preview = null;
      current.live = false;
      endSubscribers(current.subscribers);
      killPreview(current);
    }, ms);
    current.watchdog.unref?.();
  }

  function killPreview(current: Preview) {
    if (current.watchdog) clearTimeout(current.watchdog);
    current.watchdog = null;
    current.child.kill('SIGTERM');
    // A wedged camera app that ignores SIGTERM still releases the sensor.
    const force = setTimeout(() => current.child.kill('SIGKILL'), 2000);
    force.unref?.();
    void current.exited.then(() => clearTimeout(force));
  }

  function endSubscribers(subscribers: Set<Subscriber>) {
    for (const sub of subscribers) sub.onEnd.forEach((cb) => cb());
    subscribers.clear();
  }

  function startPreviewProcess() {
    const args = buildPreviewArgs({ width: previewWidth, height: previewHeight, fps: previewFps, tuning });
    const child = spawnFn(apps.vid, args) as ChildProcessWithoutNullStreams;
    const subscribers = new Set<Subscriber>();
    let stderr = '';
    const exited = new Promise<void>((resolve) => {
      child.on('exit', () => resolve());
      child.on('error', () => resolve());
    });
    const current: Preview = { child, subscribers, exited, live: false, watchdog: null };
    const push = createMjpegParser((frame) => {
      if (preview !== current) return;
      // Ready only once the camera actually delivers pictures.
      if (!current.live) {
        current.live = true;
        recovered();
      }
      armWatchdog(current, stallTimeoutMs, `The camera stopped sending frames for ${Math.round(stallTimeoutMs / 1000)} s (preview frozen)`);
      for (const sub of subscribers) sub.onFrame.forEach((h) => h(frame));
    });
    child.stdout.on('data', push);
    child.stderr.on('data', (c: Buffer) => {
      stderr = (stderr + c.toString('utf8')).slice(-4000); // status lines; kept short, never logged with images
    });
    child.on('error', (e) => {
      if (current.watchdog) clearTimeout(current.watchdog);
      const missing = (e as NodeJS.ErrnoException).code === 'ENOENT';
      fault(missing ? health('unavailable', `${apps.vid} not found — install rpicam-apps`) : health('error', e.message));
      if (preview === current) preview = null;
      endSubscribers(subscribers);
    });
    child.on('exit', () => {
      if (current.watchdog) clearTimeout(current.watchdog);
      if (preview === current) {
        // Died on its own (camera unplugged, app crash) — not a planned stop.
        fault(
          noCamera(stderr)
            ? health('unavailable', NO_CAMERA_DETAILS)
            : health('disconnected', stderrHint(stderr) || 'preview process exited'),
        );
        preview = null;
      }
      endSubscribers(subscribers);
    });
    preview = current;
    armWatchdog(current, firstFrameTimeoutMs, `The camera delivered no picture within ${Math.round(firstFrameTimeoutMs / 1000)} s`);
    return current;
  }

  /** Stops the shared preview (planned). With `waitForRelease`, resolves once
   *  the process has exited (camera free) — capped, then SIGKILL. */
  async function stopPreviewProcess(waitForRelease = false): Promise<void> {
    const current = preview;
    if (!current) return;
    preview = null;
    if (current.watchdog) clearTimeout(current.watchdog);
    current.watchdog = null;
    endSubscribers(current.subscribers);
    current.child.kill('SIGTERM');
    if (!waitForRelease) return;
    let timer: NodeJS.Timeout | undefined;
    const timedOut = new Promise<boolean>((resolve) => {
      timer = setTimeout(() => resolve(true), 2000);
      timer.unref?.();
    });
    const forced = await Promise.race([current.exited.then(() => false), timedOut]);
    clearTimeout(timer);
    if (forced) {
      current.child.kill('SIGKILL');
      await Promise.race([current.exited, new Promise((r) => setTimeout(r, 500))]);
    }
  }

  function runStill(): Promise<Buffer> {
    const args = buildStillArgs({ width: captureWidth, height: captureHeight, tuning });
    return new Promise<Buffer>((resolve, reject) => {
      const child = spawnFn(apps.still, args);
      stillChild = child;
      const chunks: Buffer[] = [];
      let stderr = '';
      let settled = false;
      const fail = (status: CameraHealth['status'], message: string, code = 'CAMERA_CAPTURE_FAILED') => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        if (stillChild === child) stillChild = null;
        fault(health(status, message));
        reject(new ApiError(503, code, message));
      };
      const timer = setTimeout(() => {
        child.kill?.('SIGKILL');
        fail('error', `${apps.still} did not finish within ${Math.round(captureTimeoutMs / 1000)} s`, 'CAMERA_TIMEOUT');
      }, captureTimeoutMs);
      timer.unref?.();
      child.stdout?.on('data', (c: Buffer) => chunks.push(c));
      child.stderr?.on('data', (c: Buffer) => {
        stderr = (stderr + c.toString('utf8')).slice(-4000);
      });
      child.on('error', (e) => {
        const missing = (e as NodeJS.ErrnoException).code === 'ENOENT';
        fail(missing ? 'unavailable' : 'error', `${apps.still} failed to start: ${e.message}`, missing ? 'CAMERA_UNAVAILABLE' : 'CAMERA_CAPTURE_FAILED');
      });
      // close (not exit): stdout is fully read before we use the image.
      child.on('close', (code) => {
        if (settled) return;
        const data = Buffer.concat(chunks);
        const isJpeg = data.length >= 3 && data[0] === 0xff && data[1] === 0xd8;
        if (code === 0 && isJpeg) {
          settled = true;
          clearTimeout(timer);
          if (stillChild === child) stillChild = null;
          recovered();
          resolve(data);
        } else if (noCamera(stderr)) {
          fail('unavailable', NO_CAMERA_DETAILS, 'CAMERA_NOT_DETECTED');
        } else if (code === 0) {
          fail('error', `${apps.still} returned no image data`);
        } else {
          const hint = stderrHint(stderr);
          fail('error', `${apps.still} exited with code ${code}${hint ? `: ${hint}` : ''}`);
        }
      });
    });
  }

  return {
    mode,

    async health(): Promise<CameraHealth> {
      // A running preview owns the camera: its frames (or its watchdog)
      // decide the state, and --list-cameras is not run against it.
      if (preview) return preview.live ? lastHealth : { ...lastHealth, details: lastHealth.details ?? 'Starting the camera' };
      // A still is running: the camera is busy, report the last known state.
      if (pendingCapture) return lastHealth;
      // Faults the camera process reported take priority over detection; a
      // new preview frame or a successful still clears them (reconnect).
      if (processFault) return lastHealth;
      if (!detected || Date.now() - detected.at > detectCacheMs) {
        detected = { at: Date.now(), result: await detect() };
      }
      const check = detected.result;
      if (check.sensor) sensor = check.sensor;
      lastHealth = check.ok ? health('ready') : health('unavailable', check.details);
      return lastHealth;
    },

    async startPreview(): Promise<PreviewHandle> {
      if (closed) throw new ApiError(503, 'CAMERA_UNAVAILABLE', 'The camera service is shutting down');
      const current = preview ?? startPreviewProcess();
      const sub: Subscriber = { onFrame: [], onEnd: [] };
      current.subscribers.add(sub);
      let stopped = false;
      return {
        mime: 'image/jpeg',
        onFrame(handler) {
          sub.onFrame.push(handler);
        },
        onEnd(handler) {
          sub.onEnd.push(handler);
        },
        async stop() {
          if (stopped) return;
          stopped = true;
          current.subscribers.delete(sub);
          // Last viewer gone: release the camera.
          if (current.subscribers.size === 0 && preview === current) await stopPreviewProcess();
        },
      };
    },

    async captureStill(): Promise<CaptureResult> {
      const exec = async (): Promise<CaptureResult> => {
        // The still needs the camera: end the live preview first.
        if (preview) await stopPreviewProcess(true);
        const data = await runStill();
        const id = randomUUID();
        // File NAME only: the JPEG comes back in memory (stdout), so no
        // plaintext copy touches the disk; the caller encrypts it.
        return {
          id,
          path: `${id}.jpg`,
          data,
          mime: 'image/jpeg',
          width: captureWidth,
          height: captureHeight,
          provider: 'raspberrypi' as const,
          capturedAt: new Date().toISOString(),
        };
      };
      if (closed) throw new ApiError(503, 'CAMERA_UNAVAILABLE', 'The camera service is shutting down');
      // Idle camera: start now. Otherwise queue behind the running still.
      const run = pendingCapture ? pendingCapture.then(exec, exec) : exec();
      const tracked = run.catch(() => undefined);
      pendingCapture = tracked;
      void tracked.then(() => {
        if (pendingCapture === tracked) pendingCapture = null;
      });
      return run;
    },

    /** Process shutdown: release the sensor so the next start can open it. */
    async shutdown(): Promise<void> {
      closed = true;
      stillChild?.kill?.('SIGKILL');
      stillChild = null;
      await stopPreviewProcess(true);
    },
  };
}
