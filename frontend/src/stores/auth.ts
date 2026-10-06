import { create } from 'zustand';
import { api, get, post, setSessionExpiredHandler } from '../lib/api';

export type Role = 'superadmin' | 'admin' | 'healthworker' | 'patient';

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
  login: (email: string, password: string) => Promise<void>;
  logout: () => Promise<void>;
  fetchMe: () => Promise<void>;
  markExpired: () => void;
  clearExpiredFlag: () => void;
}

export const useAuth = create<AuthState>((set) => ({
  user: null,
  status: 'loading',
  sessionExpired: false,

  async login(email, password) {
    const res = await post<{ user: AuthUser }>('/api/auth/login', { email, password });
    set({ user: res.user, status: 'signedIn', sessionExpired: false });
  },

  async logout() {
    try {
      await post<{ ok: boolean }>('/api/auth/logout');
    } catch {
      // The local session must end even if the request fails (offline/network).
    } finally {
      set({ user: null, status: 'signedOut', sessionExpired: false });
    }
  },

  async fetchMe() {
    try {
      const res = await get<{ user: AuthUser }>('/api/auth/me');
      // A login may have completed while this request was in flight; never
      // clobber a fresh session with a stale probe.
      set((state) => (state.status === 'signedIn' ? state : { user: res.user, status: 'signedIn' }));
    } catch {
      set((state) => (state.status === 'signedIn' ? state : { user: null, status: 'signedOut' }));
    }
  },

  markExpired() {
    // Stale 401s (e.g. the initial /auth/me probe resolving after a fresh
    // login) must not destroy an active session.
    set((state) =>
      state.status === 'signedIn' ? state : { user: null, status: 'signedOut', sessionExpired: true },
    );
  },

  clearExpiredFlag() {
    set({ sessionExpired: false });
  },
}));

// Global 401 → session-expired wiring (api.ts calls this handler).
setSessionExpiredHandler(() => {
  useAuth.getState().markExpired();
});

// Seed a no-op call so bundlers keep the tree-shaken `api` import alive for
// type-only usage elsewhere if needed.
void api;
