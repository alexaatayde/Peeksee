import { expect, test } from '@playwright/test';

/**
 * PWA offline reload (CI suite — production build with the service worker):
 * after signing in, a full document reload while offline still boots the
 * app (cache-first shell) and restores the session (the /me probe fails
 * offline; a real 401 is what ends sessions, not a network failure).
 */

const SUPERADMIN = { email: 'superadmin@peeksee.local', password: 'superadmin123456' };

test('an offline reload keeps the shell and the session', async ({ page, context }) => {
  const base = 'http://127.0.0.1:3100';
  await page.goto(`${base}/login/admin`);
  await page.getByLabel(/Email address/).fill(SUPERADMIN.email);
  await page.getByLabel(/^Password/).fill(SUPERADMIN.password);
  await page.getByRole('button', { name: /Sign In/i }).click();
  await expect(page).toHaveURL(/dashboard/);

  // Offline: a full reload must still serve the precached shell and keep
  // the signed-in session alive.
  await context.setOffline(true);
  await page.reload();
  await expect(page.getByText('Patient Reports')).toBeVisible({ timeout: 20_000 });
  // The offline indicator shows (browser lost the Pi).
  await expect(page.getByText(/Offline — changes are saved on this device/)).toBeVisible();
  // Still signed in — the shell profile card renders.
  await expect(page.getByText('Peeksee').first()).toBeVisible();

  // Back online: the banner clears.
  await context.setOffline(false);
  await expect(page.getByText(/Offline — changes are saved on this device/)).toBeHidden({ timeout: 20_000 });
});
