import { ApiError } from '../lib/ApiError.js';

/**
 * Thin HTTP client for the Python vision sidecar (FastAPI over a Unix socket
 * on the Pi, localhost TCP on Windows — selected by SIDECAR_URL).
 *
 * The browser NEVER talks to the sidecar; only Express does, through the
 * inference/imageProcessing services.
 */

export interface SidecarErrorBody {
  error?: { code?: string; message?: string };
}

export class SidecarError extends ApiError {
  constructor(status: number, code: string, message: string) {
    super(status, code, message);
  }
}

export async function sidecarPost<T>(
  baseUrl: string,
  path: string,
  body: unknown,
  timeoutMs: number,
  signal?: AbortSignal,
): Promise<T> {
  let res: Response;
  try {
    res = await fetch(`${baseUrl.replace(/\/+$/, '')}${path}`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(body),
      signal: AbortSignal.any([AbortSignal.timeout(timeoutMs), ...(signal ? [signal] : [])]),
    });
  } catch (err) {
    // Timeout or connection failure: the sidecar is down.
    throw new SidecarError(503, 'SIDECAR_UNAVAILABLE', 'Vision sidecar is not reachable');
  }

  const text = await res.text();
  let parsed: unknown = null;
  if (text) {
    try {
      parsed = JSON.parse(text);
    } catch {
      parsed = null;
    }
  }
  if (!res.ok) {
    const err = (parsed as SidecarErrorBody | null)?.error;
    const code = err?.code ?? 'SIDECAR_ERROR';
    // The sidecar reports a missing model as MODEL_UNAVAILABLE — surfaced
    // verbatim so the UI can show the right state.
    throw new SidecarError(res.status, code, err?.message ?? 'Vision sidecar request failed');
  }
  return parsed as T;
}
