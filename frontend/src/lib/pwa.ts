/** PWA update-flow plumbing (kept free of the virtual:pwa-register module so
 *  components can import it in unit tests). */

let applyUpdate: (() => void) | null = null;

export function registerApplyUpdate(fn: (() => void) | null): void {
  applyUpdate = fn;
}

/** Called by the "Reload now" banner — activates the waiting service worker. */
export function applyPendingUpdate(): void {
  applyUpdate?.();
}
