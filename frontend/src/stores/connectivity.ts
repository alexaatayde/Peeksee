import { create } from 'zustand';

/** Browser→Pi connectivity ("offline" = the browser lost the Pi). */
interface ConnectivityState {
  online: boolean;
  setOnline: (online: boolean) => void;
}

export const useConnectivity = create<ConnectivityState>((set) => ({
  online: typeof navigator === 'undefined' ? true : navigator.onLine,
  setOnline: (online) => set({ online }),
}));

/** Installs the global listeners once (called from main.tsx). */
export function initConnectivity(): void {
  window.addEventListener('online', () => useConnectivity.getState().setOnline(true));
  window.addEventListener('offline', () => useConnectivity.getState().setOnline(false));
}
