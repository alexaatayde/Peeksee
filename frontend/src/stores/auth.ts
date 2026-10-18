import { create } from 'zustand';
import { api, ApiError, get, post, setSessionExpiredHandler } from '../lib/api';
import { setSessionKeyFromPassword, wipeOfflineState } from '../lib/offline/store';

export type Role = 'superadmin' | 'admin' | 'healthworker' | 'patient';

/** Stitch portal keys — one per portal (admin / healthworker / patient). */
export type Portal = 'admin' | 'healthworker' | 'patient';

/** The portal an account belongs to (single mapping; the server enforces it). */
export function portalForRole(role: string): Portal | null {
  if (role === 'superadmin' || role === 'admin') return 'admin';
  if (role === 'healthworker') return 'healthworker';
  if (role === 'patient') return 'patient';
  return null;
}

/** Where a portal's signed-in users land. Patient home is the interim
 *  own-record page until the patient portal screens arrive (P5). */
export function portalHome(portal: Portal, patientId: number | null): string {
  if (portal === 'patient') return patientId ? `/patients/${patientId}` : '/patients';
  return '/dashboard';
}

export interface AuthUser {
  id: number;
  email: string;
  fullName: string;
  phone: string | null;
  role: Role;
  status: string;
  facilityCode: string | null;
  lastLoginAt: string | null;
}

interface AuthState {
  user: AuthUser | null;
  status: 'loading' | 'signedOut' | 'signedIn';
  sessionExpired: boolean;
  /** Portal that issued the session (server-side claim, surfaced via /me). */
  portal: Portal | null;
  /** Linked clinical record for patient-role users (patient home redirect). */
  patientId: number | null;
  login: (email: string, password: string, portal: Portal) => Promise<void>;
  logout: () => Promise<void>;
  fetchMe: () => Promise<void>;
  markExpired: () => void;
  clearExpiredFlag: () => void;
  setUser: (user: AuthUser) => void;
}

/** The signed-in user survives page reloads via sessionStorage so an offline
 *  reload keeps the session (the /me probe fails offline — only a real 401
 *  ends the session). Cleared on logout. */
const SESSION_USER_KEY = 'peeksee-session-user';

function persistSessionUser(state: { user: AuthUser | null; portal: Portal | null; patientId: number | null }): void {
  if (state.user) {
    try {
      sessionStorage.setItem(
        SESSION_USER_KEY,
        JSON.stringify({ user: state.user, portal: state.portal, patientId: state.patientId }),
      );
    } catch {
      /* storage unavailable */
    }
  } else {
    sessionStorage.removeItem(SESSION_USER_KEY);
  }
}

function restoreSessionUser(): { user: AuthUser; portal: Portal | null; patientId: number | null } | null {
  try {
    const raw = sessionStorage.getItem(SESSION_USER_KEY);
    if (!raw) return null;
    const parsed = JSON.parse(raw) as { user: AuthUser; portal: Portal | null; patientId: number | null };
    return parsed.user && parsed.user.id ? parsed : null;
  } catch {
    return null;
  }
}

export const useAuth = create<AuthState>((set) => ({
  user: null,
  status: 'loading',
  sessionExpired: false,
  portal: null,
  patientId: null,

  async login(email, password, portal) {
    // Each portal calls only its own endpoint; the portal comes from the
    // ROUTE, never from the request body.
    const res = await post<{ user: AuthUser; portal?: Portal; patientId?: number | null }>(
      `/api/auth/${portal}/login`,
      { email, password },
    );
    // Derive the offline-cache key from the password (policy: key derived at
    // login; stores wiped on logout/session expiry).
    await setSessionKeyFromPassword(password);
    const state = {
      user: res.user,
      status: 'signedIn' as const,
      sessionExpired: false,
      portal: (res.portal ?? portalForRole(res.user.role) ?? portal) as Portal | null,
      patientId: res.patientId ?? null,
    };
    persistSessionUser(state);
    set(state);
  },

  async logout() {
    try {
      await post<{ ok: boolean }>('/api/auth/logout');
    } catch {
      // The local session must end even if the request fails (offline/network).
    } finally {
      // Offline privacy policy: no patient data survives logout.
      await wipeOfflineState();
      sessionStorage.removeItem(SESSION_USER_KEY);
      set({ user: null, status: 'signedOut', sessionExpired: false, portal: null, patientId: null });
    }
  },

  async fetchMe() {
    try {
      const res = await get<{ user: AuthUser; portal?: Portal | null; patientId?: number | null }>('/api/auth/me');
      // A login may have completed while this request was in flight; never
      // clobber a fresh session with a stale probe.
      set((state) => {
        if (state.status === 'signedIn') return state;
        const next = {
          user: res.user,
          status: 'signedIn' as const,
          portal: res.portal ?? portalForRole(res.user.role),
          patientId: res.patientId ?? null,
        };
        persistSessionUser(next);
        return next;
      });
    } catch (err) {
      if (useAuth.getState().status === 'signedIn') return; // stale probe
      if (err instanceof ApiError) {
        // A real 401/403 ends the session and wipes the offline cache.
        void wipeOfflineState();
        sessionStorage.removeItem(SESSION_USER_KEY);
        set({ user: null, status: 'signedOut', portal: null, patientId: null });
        return;
      }
      // Network failure (offline): restore the last known session so the
      // app keeps working against the cached shell.
      const restored = restoreSessionUser();
      if (restored) {
        set({ user: restored.user, status: 'signedIn', portal: restored.portal, patientId: restored.patientId });
      } else {
        set({ user: null, status: 'signedOut', portal: null, patientId: null });
      }
    }
  },

  markExpired() {
    // Stale 401s (e.g. the initial /auth/me probe resolving after a fresh
    // login) must not destroy an active session. Whenever the session IS
    // cleared, the offline cache goes with it (policy).
    const state = useAuth.getState();
    if (state.status !== 'signedIn') {
      void wipeOfflineState();
      sessionStorage.removeItem(SESSION_USER_KEY);
    }
    set((state) =>
      state.status === 'signedIn'
        ? state
        : { user: null, status: 'signedOut', sessionExpired: true, portal: null, patientId: null },
    );
  },

  clearExpiredFlag() {
    set({ sessionExpired: false });
  },

  setUser(user) {
    set({ user });
  },
}));

// Global 401 → session-expired wiring (api.ts calls this handler).
setSessionExpiredHandler(() => {
  useAuth.getState().markExpired();
});

// Seed a no-op call so bundlers keep the tree-shaken `api` import alive for
// type-only usage elsewhere if needed.
void api;
