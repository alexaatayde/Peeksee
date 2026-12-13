import { create } from 'zustand';
import { api, ApiError, get, post, setSessionExpiredHandler } from '../lib/api';
import { assertOwner, lockOfflineState, unlockOfflineState } from '../lib/offline/store';
import { homeRoute } from '../lib/access';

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

/** Where a portal's signed-in users land. Patients go to the patient portal
 *  (the record id is no longer part of the URL; kept for call-site compatibility).
 *  SuperAdmins land on the SuperAdmin portal (/admin). */
export function portalHome(portal: Portal, _patientId?: string | null, role?: Role | null): string {
  if (portal === 'patient') return '/patient';
  return homeRoute(role ?? undefined);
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
  /** Set after a SuperAdmin password reset: the user must choose a new
   *  password before anything else (the server enforces it too). */
  mustChangePassword?: boolean;
  /** Patients: a new email waiting for confirmation by link (audit M1); the account still uses `email`. */
  pendingEmail?: string | null;
  /** Health Workers: 'secretary' | 'doctor'; null = not assigned (no clinic access). */
  subrole?: string | null;
  /** Display only; never decides access. */
  professionalTitle?: string | null;
}

interface AuthState {
  user: AuthUser | null;
  status: 'loading' | 'signedOut' | 'signedIn';
  sessionExpired: boolean;
  /** Portal that issued the session (server-side claim, surfaced via /me). */
  portal: Portal | null;
  /** Linked clinical record for patient-role users (patient home redirect). */
  patientId: string | null;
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

function persistSessionUser(state: { user: AuthUser | null; portal: Portal | null; patientId: string | null }): void {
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

function restoreSessionUser(): { user: AuthUser; portal: Portal | null; patientId: string | null } | null {
  try {
    const raw = sessionStorage.getItem(SESSION_USER_KEY);
    if (!raw) return null;
    const parsed = JSON.parse(raw) as { user: AuthUser; portal: Portal | null; patientId: string | null };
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
    const res = await post<{ user: AuthUser; portal?: Portal; patientId?: string | null }>(
      `/api/auth/${portal}/login`,
      { email, password },
    );
    // Offline store (audit M3.1): staff open their own encrypted queue with
    // their password (same account → their queued changes come back; another
    // account's stay hidden). Patients don't queue changes: just lock.
    try {
      if (res.user.role === 'patient') await lockOfflineState();
      else await unlockOfflineState(res.user.id, password);
    } catch {
      await lockOfflineState().catch(() => {}); // storage unavailable: no offline store, sign-in still works
    }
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
      // Offline policy (M3.1): the key leaves this tab and the record cache is
      // wiped. Queued changes the worker was warned about stay encrypted for
      // their next sign-in; nothing is deleted without a server audit row.
      await lockOfflineState({ forgetIfEmpty: true }).catch(() => {});
      sessionStorage.removeItem(SESSION_USER_KEY);
      set({ user: null, status: 'signedOut', sessionExpired: false, portal: null, patientId: null });
    }
  },

  async fetchMe() {
    try {
      const res = await get<{ user: AuthUser; portal?: Portal | null; patientId?: string | null }>('/api/auth/me');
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
      // This tab's offline key must belong to the account the cookie is for.
      const signedIn = useAuth.getState().user;
      if (signedIn) await assertOwner(signedIn.id).catch(() => {});
    } catch (err) {
      if (useAuth.getState().status === 'signedIn') return; // stale probe
      if (err instanceof ApiError) {
        // A real 401/403 ends the session: lock the offline store (queued
        // changes stay encrypted for the same account's next sign-in).
        void lockOfflineState().catch(() => {});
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
    // cleared, the offline store is locked (queued changes kept, encrypted).
    const state = useAuth.getState();
    if (state.status !== 'signedIn') {
      void lockOfflineState().catch(() => {});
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
