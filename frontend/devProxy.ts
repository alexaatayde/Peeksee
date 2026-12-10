import type { IncomingMessage, ServerResponse } from 'node:http';
import type { ProxyOptions } from 'vite';

/**
 * Dev-server proxy for the PeekSee backend.
 *
 * Default (PEEKSEE_BACKEND_URL unset): the local backend on this machine,
 * exactly as before — `/api` → http://localhost:3000 and `/socket.io` →
 * http://127.0.0.1:3000.
 *
 * Remote unit (e.g. the Raspberry Pi 5 running the real IMX219 camera, the
 * Python sidecar and the GPIO service): set PEEKSEE_BACKEND_URL to its
 * Express backend, e.g. in frontend/.env.local (git-ignored) or the shell:
 *
 *   PEEKSEE_BACKEND_URL=http://raspberry5.local:3000 npm run dev:frontend
 *
 * The browser still talks only to Vite (same origin), and Vite forwards
 * everything to the ONE backend: there is no second camera implementation
 * and no second database on the Mac side.
 *
 * changeOrigin stays false on purpose: the backend's CSRF guard
 * (middleware/sameOrigin.ts) requires Origin/Referer to match Host, and the
 * browser's Origin is the Vite address. Rewriting Host to the Pi would make
 * every POST (login, capture, pupil) fail with 403. Keeping Host also keeps
 * the httpOnly session cookie host-only for the Vite origin.
 */

export const BACKEND_URL_ENV = 'PEEKSEE_BACKEND_URL';

export const DEFAULT_API_TARGET = 'http://localhost:3000';
/** Socket.IO keeps its IPv4 literal: Node may resolve localhost to ::1 first. */
export const DEFAULT_SOCKET_TARGET = 'http://127.0.0.1:3000';

export interface BackendTarget {
  /** True when PEEKSEE_BACKEND_URL points somewhere (remote unit). */
  remote: boolean;
  api: string;
  socket: string;
}

/**
 * Reads PEEKSEE_BACKEND_URL. Accepts only an http(s) origin (scheme, host,
 * optional port) — a path, query, credentials or another scheme is rejected
 * with a clear message instead of proxying somewhere unexpected.
 */
export function resolveBackendTarget(env: Record<string, string | undefined>): BackendTarget {
  const raw = env[BACKEND_URL_ENV]?.trim();
  if (!raw) return { remote: false, api: DEFAULT_API_TARGET, socket: DEFAULT_SOCKET_TARGET };

  let url: URL;
  try {
    url = new URL(raw);
  } catch {
    throw new Error(`${BACKEND_URL_ENV} must be a URL such as http://raspberry5.local:3000 (got "${raw}")`);
  }
  if (url.protocol !== 'http:' && url.protocol !== 'https:') {
    throw new Error(`${BACKEND_URL_ENV} must use http:// or https:// (got "${raw}")`);
  }
  if (url.username || url.password) {
    throw new Error(`${BACKEND_URL_ENV} must not contain credentials`);
  }
  if ((url.pathname && url.pathname !== '/') || url.search || url.hash) {
    throw new Error(`${BACKEND_URL_ENV} must be the backend origin only, without a path (got "${raw}")`);
  }
  const origin = url.origin;
  return { remote: true, api: origin, socket: origin };
}

/** JSON body the frontend's api() understands, so the UI can say what happened. */
export function backendUnreachableBody(target: string, err: { code?: string; message?: string }) {
  return {
    error: {
      code: 'BACKEND_UNREACHABLE',
      message: `Cannot reach the PeekSee backend at ${target}. Check that the unit is powered on, on the same network, and that the backend is running.`,
      details: { target, cause: err.code ?? err.message ?? 'unknown' },
    },
  };
}

/**
 * Answers a failed proxied HTTP request with 502 + JSON (Vite's own handler
 * would send an empty 500). A response that has already started (e.g. the
 * live MJPEG stream when the unit drops off) is just ended: the frontend's
 * stream watchdog detects the drop and reconnects.
 */
export function handleProxyError(target: string, err: Error & { code?: string }, res: ServerResponse | unknown): void {
  if (!res || typeof (res as ServerResponse).writeHead !== 'function') return; // WebSocket: Vite logs and closes it
  const out = res as ServerResponse;
  if (out.headersSent || out.writableEnded) {
    out.end();
    return;
  }
  out.writeHead(502, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' });
  out.end(JSON.stringify(backendUnreachableBody(target, err)));
}

export function buildDevProxy(target: BackendTarget): Record<string, ProxyOptions> {
  const withErrors = (dest: string): ProxyOptions['configure'] => (proxy) => {
    proxy.on('error', (err: Error & { code?: string }, _req: IncomingMessage, res: unknown) => {
      handleProxyError(dest, err, res);
    });
  };
  return {
    '/api': {
      target: target.api,
      changeOrigin: false,
      configure: withErrors(target.api),
    },
    '/socket.io': {
      target: target.socket,
      ws: true,
      changeOrigin: false,
      configure: withErrors(target.socket),
    },
  };
}
