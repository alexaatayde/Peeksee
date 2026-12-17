import { ApiError } from '../lib/ApiError.js';
import { parseUnixSocketUrl, sidecarGet, SidecarError } from './sidecarClient.js';

/**
 * Vision-sidecar diagnostics for pupil guidance and start-up.
 *
 * Logs say WHICH address the backend uses (unix socket vs TCP) and WHAT kind
 * of failure happened, so a SIDECAR_URL mismatch (e.g. the backend on its TCP
 * default while uvicorn listens on a socket) is visible at once. Logs never
 * carry credentials, request bodies, image bytes or sidecar error messages:
 * only the transport, the target address, a failure kind, an HTTP status and
 * an OS error code.
 */

/** Pino-compatible subset (tests pass a fake). */
export interface SidecarLog {
  info(obj: object, msg: string): void;
  warn(obj: object, msg: string): void;
}

export interface SidecarTransport {
  transport: 'unix-socket' | 'tcp';
  /** Socket path, or host:port. Never userinfo, path or query. */
  target: string;
}

/** Where SIDECAR_URL points, without anything that could be a credential. */
export function describeSidecarTransport(baseUrl: string): SidecarTransport {
  const socketPath = parseUnixSocketUrl(baseUrl);
  if (socketPath) return { transport: 'unix-socket', target: socketPath };
  try {
    const u = new URL(baseUrl);
    const port = u.port || (u.protocol === 'https:' ? '443' : '80');
    return { transport: 'tcp', target: `${u.hostname}:${port}` };
  } catch {
    return { transport: 'tcp', target: '(invalid SIDECAR_URL)' };
  }
}

/**
 * unreachable — nothing accepts the connection (refused, socket missing, no permission);
 * timeout     — connected, but no answer in time;
 * unsupported — the sidecar answers, but has no /pupil (older sidecar build);
 * failed      — the sidecar answered with an error or an unusable reply for this frame.
 */
export type PupilFailureKind = 'unreachable' | 'timeout' | 'unsupported' | 'failed';

export interface PupilFailure {
  kind: PupilFailureKind;
  /** Sidecar HTTP status when it answered; null when it never did. */
  sidecarStatus: number | null;
  /** OS error code for connection failures (ECONNREFUSED, ENOENT, ...). */
  reason: string | null;
}

export function classifyPupilFailure(err: unknown): PupilFailure {
  if (err instanceof SidecarError) {
    if (err.code === 'SIDECAR_UNAVAILABLE') return { kind: 'unreachable', sidecarStatus: null, reason: err.reason };
    if (err.code === 'SIDECAR_TIMEOUT') return { kind: 'timeout', sidecarStatus: null, reason: null };
    if (err.status === 404 || err.status === 405) return { kind: 'unsupported', sidecarStatus: err.status, reason: null };
    return { kind: 'failed', sidecarStatus: err.status, reason: null };
  }
  return { kind: 'failed', sidecarStatus: null, reason: null };
}

/** The API error the browser gets for each kind (codes the frontend maps to messages). */
export function pupilApiError(kind: PupilFailureKind): ApiError {
  switch (kind) {
    case 'unreachable':
      return new ApiError(503, 'PUPIL_SIDECAR_UNREACHABLE', 'Pupil guidance is unavailable: the backend cannot connect to the vision sidecar');
    case 'timeout':
      return new ApiError(504, 'PUPIL_TIMEOUT', 'Pupil guidance is unavailable: the vision sidecar did not answer in time');
    case 'unsupported':
      return new ApiError(501, 'PUPIL_UNSUPPORTED', 'Pupil guidance is not supported by the installed vision sidecar');
    case 'failed':
      return new ApiError(502, 'PUPIL_FAILED', 'Pupil guidance could not process this frame');
  }
}

/**
 * Logs pupil-guidance sidecar STATE CHANGES only: the first failure of a kind
 * (warn) and the recovery (info). Seven frames a second failing the same way
 * produce one line, not seven.
 */
export function createPupilStateLogger(log: SidecarLog | undefined, baseUrl: () => string) {
  let state: 'ok' | PupilFailureKind = 'ok';
  return {
    get state() {
      return state;
    },
    ok() {
      if (state === 'ok') return;
      const previous = state;
      state = 'ok';
      log?.info({ sidecar: describeSidecarTransport(baseUrl()), previous }, 'pupil guidance: vision sidecar answering again');
    },
    failure(f: PupilFailure) {
      if (state === f.kind) return;
      state = f.kind;
      log?.warn(
        { sidecar: describeSidecarTransport(baseUrl()), kind: f.kind, sidecarStatus: f.sidecarStatus, reason: f.reason },
        PUPIL_LOG_MESSAGE[f.kind],
      );
    },
  };
}

const PUPIL_LOG_MESSAGE: Record<PupilFailureKind, string> = {
  unreachable: 'pupil guidance: cannot connect to the vision sidecar (is it running, and does SIDECAR_URL match its address?)',
  timeout: 'pupil guidance: vision sidecar did not answer in time',
  unsupported: 'pupil guidance: vision sidecar has no /pupil endpoint (update the sidecar)',
  failed: 'pupil guidance: vision sidecar failed to process a frame',
};

export interface SidecarStartupReport extends SidecarTransport {
  reachable: boolean;
  kind: PupilFailureKind | null;
  reason: string | null;
  /** From /health; informational — pupil guidance does not need the model. */
  modelLoaded: boolean | null;
  /** /pupil listed in the sidecar's OpenAPI schema; null when that could not be read. */
  pupilSupported: boolean | null;
}

/**
 * One connectivity probe at start-up: GET /health (answers ok:true with or
 * without the EfficientNet model) and the OpenAPI path list for /pupil.
 * Never throws and never blocks start-up; the result is logged once.
 */
export async function checkSidecarAtStartup(baseUrl: string, log: SidecarLog, timeoutMs = 3_000): Promise<SidecarStartupReport> {
  const where = describeSidecarTransport(baseUrl);
  let report: SidecarStartupReport;
  try {
    const health = await sidecarGet<{ model?: { loaded?: unknown } } | null>(baseUrl, '/health', timeoutMs);
    const loaded = health?.model?.loaded;
    let pupilSupported: boolean | null = null;
    try {
      const schema = await sidecarGet<{ paths?: Record<string, unknown> } | null>(baseUrl, '/openapi.json', timeoutMs);
      if (schema && typeof schema.paths === 'object' && schema.paths) pupilSupported = '/pupil' in schema.paths;
    } catch {
      pupilSupported = null;
    }
    report = { ...where, reachable: true, kind: null, reason: null, modelLoaded: typeof loaded === 'boolean' ? loaded : null, pupilSupported };
  } catch (err) {
    const f = classifyPupilFailure(err);
    report = { ...where, reachable: false, kind: f.kind, reason: f.reason, modelLoaded: null, pupilSupported: null };
  }

  if (!report.reachable) {
    log.warn({ sidecar: report }, report.kind === 'unreachable' || report.kind === 'timeout'
        ? `vision sidecar NOT reachable at start-up (${report.kind}) — check that it is running and that SIDECAR_URL matches its address`
        : `vision sidecar answered its health check with an error at start-up (${report.kind})`);
  } else if (report.pupilSupported === false) {
    log.warn({ sidecar: report }, 'vision sidecar reachable, but it has no /pupil endpoint — update the sidecar for pupil guidance');
  } else {
    log.info({ sidecar: report }, 'vision sidecar reachable');
  }
  return report;
}
