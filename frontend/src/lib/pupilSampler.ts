import { api, ApiError } from './api';
import type { PupilDetection } from './pupilGuidance';

/**
 * Feeds live-preview frames the browser ALREADY has (the unit camera's
 * Safari-safe stream, see lib/camera) to POST /api/camera/pupil:
 *  - newest frame only, one request in flight (adapts to sidecar latency;
 *    no queue, no buffering), at most one request per minIntervalMs;
 *  - the same frame is never sent twice; no picture (capturing, dropped)
 *    → onIdle, nothing sent;
 *  - 429 (server busy) skips the frame; sidecar unreachable / slow /
 *    unsupported → onUnavailable with the real cause and a slower retry;
 *    one frame that failed to process → onUnavailable and a short retry;
 *  - stop() aborts the in-flight request.
 * Never opens the camera and never triggers a capture.
 */

export interface PupilSamplerOptions {
  getFrame: () => Blob | null;
  onDetection: (d: PupilDetection) => void;
  /** Guidance unavailable (message) or available again (null). */
  onUnavailable?: (message: string | null) => void;
  /** No live picture right now. */
  onIdle?: () => void;
  detect?: (frame: Blob, signal: AbortSignal) => Promise<PupilDetection>;
  minIntervalMs?: number;
  idlePollMs?: number;
  retryMs?: number;
  /** Retry delay after a single-frame processing failure (PUPIL_FAILED). */
  frameRetryMs?: number;
}

export const detectPupil = (frame: Blob, signal: AbortSignal) =>
  api<PupilDetection>('/api/camera/pupil', {
    method: 'POST',
    body: frame,
    headers: { 'Content-Type': 'image/jpeg' },
    signal,
  });

/** Why guidance stopped — never a simulated detection, always the real cause. */
export function pupilUnavailableMessage(err: unknown): string {
  const code = err instanceof ApiError ? err.code : '';
  switch (code) {
    case 'PUPIL_SIDECAR_UNREACHABLE':
      return 'Pupil guidance unavailable — the PeekSee unit cannot connect to its vision service.';
    case 'PUPIL_TIMEOUT':
      return 'Pupil guidance paused — the vision service is responding too slowly. Retrying…';
    case 'PUPIL_UNSUPPORTED':
      return 'Pupil guidance unavailable — the installed vision service does not support it (update needed).';
    case 'PUPIL_FAILED':
      return 'Pupil guidance could not read the last frame. Retrying…';
    case 'PUPIL_UNAVAILABLE':
      // Older unit backends: a refused connection and a timeout both arrive as this code.
      return 'Pupil guidance unavailable — the vision service is not reachable.';
    case 'BACKEND_UNREACHABLE':
      return 'Pupil guidance unavailable — cannot reach the PeekSee unit.';
    default:
      return 'Pupil guidance unavailable right now.';
  }
}

/**
 * A failure that concerns one frame (PUPIL_FAILED) retries soon; anything that
 * means the service is down, slow or missing backs off to retryMs.
 */
function isFrameFailure(err: unknown): boolean {
  return err instanceof ApiError && err.code === 'PUPIL_FAILED';
}

export function createPupilSampler(options: PupilSamplerOptions) {
  const detect = options.detect ?? detectPupil;
  const minIntervalMs = options.minIntervalMs ?? 140;
  const idlePollMs = options.idlePollMs ?? 60;
  const retryMs = options.retryMs ?? 4_000;
  const frameRetryMs = options.frameRetryMs ?? 1_000;
  let stopped = true;
  let timer: ReturnType<typeof setTimeout> | null = null;
  let controller: AbortController | null = null;
  let lastSent: Blob | null = null;
  let unavailable = false;

  const schedule = (ms: number) => {
    if (!stopped) timer = setTimeout(tick, ms);
  };

  async function tick() {
    timer = null;
    if (stopped) return;
    const frame = options.getFrame();
    if (!frame) {
      lastSent = null;
      options.onIdle?.();
      schedule(idlePollMs);
      return;
    }
    if (frame === lastSent) {
      schedule(idlePollMs / 2);
      return;
    }
    lastSent = frame;
    const started = Date.now();
    controller = new AbortController();
    try {
      const d = await detect(frame, controller.signal);
      if (stopped) return;
      if (unavailable) {
        unavailable = false;
        options.onUnavailable?.(null);
      }
      options.onDetection(d);
    } catch (err) {
      if (stopped || (err as { name?: string }).name === 'AbortError') return;
      if (err instanceof ApiError && err.status === 429) {
        schedule(minIntervalMs);
        return;
      }
      unavailable = true;
      options.onUnavailable?.(pupilUnavailableMessage(err));
      schedule(isFrameFailure(err) ? frameRetryMs : retryMs);
      return;
    } finally {
      controller = null;
    }
    schedule(Math.max(0, minIntervalMs - (Date.now() - started)));
  }

  return {
    start() {
      if (!stopped) return;
      stopped = false;
      lastSent = null;
      schedule(0);
    },
    stop() {
      stopped = true;
      if (timer) clearTimeout(timer);
      timer = null;
      controller?.abort();
      controller = null;
    },
    get running() {
      return !stopped;
    },
  };
}
