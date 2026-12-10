import { useEffect } from 'react';
import { create } from 'zustand';
import { api, ApiError } from './api';
import { useMeta } from '../stores/meta';

/**
 * Which backend the Vite dev server proxies to (vite.config.ts → devProxy.ts),
 * baked in at dev-server start. null = not the dev server (production build
 * served by the unit itself) — nothing here is shown or polled then.
 *
 *  remote: true  → PEEKSEE_BACKEND_URL points at a unit (the Raspberry Pi).
 *                  The proxy never falls back to the local backend: if the
 *                  unit is down, the page says "Raspberry Pi disconnected".
 *  remote: false → the local development backend on this computer.
 */
export interface DevBackendInfo {
  remote: boolean;
  target: string;
}

declare const __PEEKSEE_DEV_BACKEND__: DevBackendInfo | null | undefined;

const BUILT_IN: DevBackendInfo | null =
  typeof __PEEKSEE_DEV_BACKEND__ === 'undefined' ? null : (__PEEKSEE_DEV_BACKEND__ ?? null);

export type UnitConnection = 'checking' | 'connected' | 'disconnected';

interface DevBackendState {
  backend: DevBackendInfo | null;
  /** Remote unit only: is it answering right now? */
  connection: UnitConnection;
  /** How often a remote unit is asked whether it is there (ms). */
  pollMs: number;
  /** Remote unit only: its /api/meta was read successfully since it last
   *  (re)connected. Until then the modes in the meta store may be stale and
   *  nothing hardware-related (illumination) may rely on them. */
  metaSynced: boolean;
}

export const UNIT_POLL_MS = 4000;

export const useDevBackend = create<DevBackendState>(() => ({
  backend: BUILT_IN,
  connection: 'checking',
  pollMs: UNIT_POLL_MS,
  metaSynced: false,
}));

/** The proxy (502 BACKEND_UNREACHABLE), a dead dev server or a timeout: the unit is not answering. */
export function isUnitUnreachable(err: unknown): boolean {
  if (err instanceof ApiError) return err.code === 'BACKEND_UNREACHABLE';
  return err instanceof TypeError || (err instanceof DOMException && (err.name === 'TimeoutError' || err.name === 'AbortError'));
}

const UNIT_PROBE_TIMEOUT_MS = 3000;

/**
 * While mounted and the dev server targets a remote unit, asks the unit
 * (GET /api/meta) every few seconds whether it is there. Going down marks it
 * disconnected; coming back re-reads its modes. Local backend / production:
 * does nothing. Returns the current connection state.
 */
export function useRemoteUnitConnection(): UnitConnection | null {
  const remote = useDevBackend((s) => s.backend?.remote ?? false);
  const intervalMs = useDevBackend((s) => s.pollMs);
  const connection = useDevBackend((s) => s.connection);

  useEffect(() => {
    if (!remote) return;
    let cancelled = false;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const probe = async () => {
      let next: UnitConnection;
      try {
        await api('/api/meta', { signal: AbortSignal.timeout(UNIT_PROBE_TIMEOUT_MS) });
        next = 'connected';
      } catch (err) {
        // Any answer from the unit (even an error) means it is there.
        next = isUnitUnreachable(err) ? 'disconnected' : 'connected';
      }
      if (cancelled) return;
      const before = useDevBackend.getState().connection;
      // Down: whatever we knew about its modes is stale from now on.
      useDevBackend.setState(next === 'connected' ? { connection: next } : { connection: next, metaSynced: false });
      // Back (or first contact): read the unit's real modes again, never keep guessing.
      if (next === 'connected' && before !== 'connected') {
        useDevBackend.setState({ metaSynced: false });
        void useMeta
          .getState()
          .fetchMeta()
          .then(() => {
            if (!cancelled && useDevBackend.getState().connection === 'connected') {
              useDevBackend.setState({ metaSynced: useMeta.getState().modes !== null });
            }
          });
      }
      timer = setTimeout(() => void probe(), intervalMs);
    };
    void probe();
    return () => {
      cancelled = true;
      clearTimeout(timer);
    };
  }, [remote, intervalMs]);

  return remote ? connection : null;
}

/** host:port of a target URL, for compact labels. */
export function targetHost(target: string): string {
  try {
    return new URL(target).host;
  } catch {
    return target;
  }
}

export interface BackendModeSummary {
  tone: 'ok' | 'warn' | 'off';
  text: string;
}

/**
 * The developer-facing "which backend am I on" line. Never calls a backend
 * the Raspberry Pi unless it is the configured remote unit AND it reports
 * that it runs on a Raspberry Pi (/api/meta host.raspberryPi).
 */
export function backendModeSummary(input: {
  backend: DevBackendInfo | null;
  connection: UnitConnection | null;
  hardware: string | null;
  raspberryPiHost: boolean | null;
}): BackendModeSummary | null {
  const { backend, connection, hardware, raspberryPiHost } = input;
  if (!backend) return null;
  const host = targetHost(backend.target);
  const mode = hardware ? `HARDWARE_MODE=${hardware}` : 'hardware mode unknown';
  if (backend.remote) {
    if (connection === 'disconnected') return { tone: 'off', text: `Backend: Raspberry Pi unit · ${host} · disconnected` };
    if (connection !== 'connected') return { tone: 'off', text: `Backend: Raspberry Pi unit · ${host} · connecting…` };
    if (raspberryPiHost === true) {
      return { tone: hardware === 'mock' ? 'warn' : 'ok', text: `Backend: Raspberry Pi unit · ${host} · ${mode} · connected` };
    }
    return {
      tone: 'warn',
      text:
        raspberryPiHost === false
          ? `Backend: remote ${host} · ${mode} · NOT a Raspberry Pi`
          : `Backend: remote ${host} · ${mode} · Raspberry Pi not confirmed (backend does not report its host)`,
    };
  }
  const notPi = hardware && hardware !== 'mock' && raspberryPiHost !== true ? ' · configured for the Pi camera but NOT running on a Raspberry Pi' : '';
  return {
    tone: 'warn',
    text: `Backend: local development (this computer) · ${host} · ${mode}${hardware === 'mock' ? ' · simulated camera, not the Raspberry Pi' : ''}${notPi}`,
  };
}

/**
 * Fail-safe illumination gate: LED/GPIO commands may be sent and the LED
 * controls shown ONLY when the backend's hardware mode is known, LED-capable
 * (`raspberrypi`, or `mock` = simulated GPIO for local development) and not
 * camera-only — and, for a remote unit, it is connected and its modes were
 * re-read since it (re)connected. Unknown, unavailable or stale = disabled.
 */
export function illuminationAllowed(input: {
  hardware: string | null;
  cameraOnly: boolean;
  remote: boolean;
  connection: UnitConnection | null;
  metaSynced: boolean;
}): boolean {
  if (input.cameraOnly) return false;
  if (input.hardware !== 'raspberrypi' && input.hardware !== 'mock') return false;
  if (input.remote && !(input.connection === 'connected' && input.metaSynced)) return false;
  return true;
}
