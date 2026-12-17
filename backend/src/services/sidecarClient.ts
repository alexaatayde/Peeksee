import http from 'node:http';
import { ApiError } from '../lib/ApiError.js';

/**
 * Thin HTTP client for the Python vision sidecar. SIDECAR_URL selects the
 * transport:
 *  - `http://127.0.0.1:8400`                  localhost TCP (development)
 *  - `http://unix:/run/peeksee/sidecar.sock:` Unix socket (the Pi; matches
 *    deploy/peeksee-sidecar.service). Node's fetch cannot use a Unix socket,
 *    so that form goes through node:http with `socketPath`.
 *
 * The browser NEVER talks to the sidecar; only Express does, through the
 * inference/imageProcessing services. Request bodies (patient images) are
 * never logged.
 */

export interface SidecarErrorBody {
  error?: { code?: string; message?: string };
}

export class SidecarError extends ApiError {
  /**
   * Connection failures only: the OS error code (ECONNREFUSED, ENOENT,
   * EACCES, ...) for diagnostics logs. Never a message, path or body.
   */
  readonly reason: string | null;

  constructor(status: number, code: string, message: string, reason: string | null = null) {
    super(status, code, message);
    this.reason = reason;
  }
}

/** The OS error code behind a failed connection (fetch wraps it in `cause`), or null. */
export function connectionErrorCode(err: unknown): string | null {
  for (const candidate of [err, (err as { cause?: unknown } | null)?.cause]) {
    const code = (candidate as { code?: unknown } | null)?.code;
    if (typeof code === 'string' && /^E[A-Z0-9_]+$/.test(code)) return code;
  }
  return null;
}

/** `http://unix:/path/to.sock:` → socket path; anything else → null. */
export function parseUnixSocketUrl(baseUrl: string): string | null {
  const m = /^https?:\/\/unix:(\/[^:]+):?\/*$/.exec(baseUrl.trim());
  return m ? m[1] : null;
}

interface RawResponse {
  status: number;
  text: string;
}

function requestOverSocket(
  socketPath: string,
  method: 'GET' | 'POST',
  path: string,
  body: string | undefined,
  timeoutMs: number,
  signal?: AbortSignal,
): Promise<RawResponse> {
  return new Promise((resolve, reject) => {
    const req = http.request(
      {
        socketPath,
        path,
        method,
        headers: body
          ? { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(body) }
          : undefined,
        signal,
      },
      (res) => {
        const chunks: Buffer[] = [];
        res.on('data', (c: Buffer) => chunks.push(c));
        res.on('end', () => resolve({ status: res.statusCode ?? 0, text: Buffer.concat(chunks).toString('utf8') }));
        res.on('error', reject);
      },
    );
    req.setTimeout(timeoutMs, () => req.destroy(Object.assign(new Error('timeout'), { name: 'TimeoutError' })));
    req.on('error', reject);
    if (body) req.write(body);
    req.end();
  });
}

async function requestOverTcp(
  baseUrl: string,
  method: 'GET' | 'POST',
  path: string,
  body: string | undefined,
  timeoutMs: number,
  signal?: AbortSignal,
): Promise<RawResponse> {
  const res = await fetch(`${baseUrl.replace(/\/+$/, '')}${path}`, {
    method,
    headers: body ? { 'Content-Type': 'application/json' } : undefined,
    body,
    signal: AbortSignal.any([AbortSignal.timeout(timeoutMs), ...(signal ? [signal] : [])]),
  });
  return { status: res.status, text: await res.text() };
}

export async function sidecarRequest<T>(
  baseUrl: string,
  method: 'GET' | 'POST',
  path: string,
  body: unknown,
  timeoutMs: number,
  signal?: AbortSignal,
): Promise<T> {
  const payload = method === 'POST' ? JSON.stringify(body ?? {}) : undefined;
  const socketPath = parseUnixSocketUrl(baseUrl);
  let raw: RawResponse;
  try {
    raw = socketPath
      ? await requestOverSocket(socketPath, method, path, payload, timeoutMs, signal)
      : await requestOverTcp(baseUrl, method, path, payload, timeoutMs, signal);
  } catch (err) {
    const name = (err as { name?: string }).name;
    if (name === 'TimeoutError') {
      throw new SidecarError(504, 'SIDECAR_TIMEOUT', `Vision sidecar did not answer within ${Math.round(timeoutMs / 1000)} s`);
    }
    // Connection refused, missing socket, DNS: the sidecar is down.
    throw new SidecarError(503, 'SIDECAR_UNAVAILABLE', 'Vision sidecar is not reachable', connectionErrorCode(err));
  }

  let parsed: unknown = null;
  if (raw.text) {
    try {
      parsed = JSON.parse(raw.text);
    } catch {
      parsed = null;
    }
  }
  if (raw.status < 200 || raw.status >= 300) {
    const err = (parsed as SidecarErrorBody | null)?.error;
    const code = err?.code ?? 'SIDECAR_ERROR';
    // The sidecar reports a missing/incompatible model as MODEL_UNAVAILABLE —
    // surfaced verbatim so the UI can show the right state.
    throw new SidecarError(raw.status || 502, code, err?.message ?? 'Vision sidecar request failed');
  }
  return parsed as T;
}

export function sidecarPost<T>(baseUrl: string, path: string, body: unknown, timeoutMs: number, signal?: AbortSignal): Promise<T> {
  return sidecarRequest<T>(baseUrl, 'POST', path, body, timeoutMs, signal);
}

export function sidecarGet<T>(baseUrl: string, path: string, timeoutMs: number): Promise<T> {
  return sidecarRequest<T>(baseUrl, 'GET', path, undefined, timeoutMs);
}
