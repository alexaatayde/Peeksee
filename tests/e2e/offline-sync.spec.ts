import { expect, test } from '@playwright/test';

/**
 * Increment 4 exit criteria (offline):
 *  - Go offline, register a patient (queued, encrypted), reconnect, confirm
 *    the sync applied exactly once (no duplicates), then capture works.
 *  - Logout leaves no patient data in IndexedDB.
 *
 * While offline the app navigates client-side (no page reloads — those are
 * covered by the SW-reload spec in the CI suite). "Capture" runs after
 * reconnect: offline, the browser cannot reach the camera on the Pi at all
 * (the Pi IS the server). Offline-supported actions are registration,
 * record viewing, and queued edits.
 */

const HEALTHWORKER = { email: 'hw@peeksee.local', password: 'dev-hw-password' };

async function login(page: import('@playwright/test').Page) {
  await page.goto('/login/healthworker');
  await page.getByLabel(/Email address/).fill(HEALTHWORKER.email);
  await page.getByLabel(/^Password/).fill(HEALTHWORKER.password);
  await page.getByRole('button', { name: /Sign In/i }).click();
  await expect(page).toHaveURL(/dashboard/);
}

test('offline registration syncs exactly once on reconnect; capture then works', async ({ page, context }) => {
  test.setTimeout(120_000);
  await login(page);
  await page.goto('/patients');
  const patientName = `Offline Sync ${Date.now() % 100000}`;

  /* ---- 1. Go offline and register a patient (queued locally). ---- */
  await context.setOffline(true);
  // SPA navigation only while offline (no document reloads).
  await page.getByRole('link', { name: /New Patient/i }).click();
  await page.getByLabel(/Full Name/).fill(patientName);
  await page.getByLabel(/Date of Birth/).fill('1963-03-03');
  await page.getByLabel(/^Gender/).selectOption('male');
  await page.getByRole('button', { name: /Create Patient/i }).click();

  // The offline-saved callout (Stitch pending visual).
  await expect(page.getByText('Registration saved on this device')).toBeVisible();

  // The directory shows the queued row as Pending.
  await page.getByRole('link', { name: /Back to patients/i }).click();
  await expect(page.getByText('Offline — showing records saved on this device')).toBeVisible();
  await expect(page.getByText(patientName)).toBeVisible();
  await expect(page.getByText('Pending', { exact: true }).first()).toBeVisible();

  /* ---- 2. Reconnect: the queued write syncs automatically. ---- */
  await context.setOffline(false);
  await expect(page.getByText('Offline — showing records saved on this device')).toBeHidden({ timeout: 30_000 });
  // Search deterministically (the dev DB accumulates walk-ins across runs).
  await page.getByPlaceholder(/Search Patients/).fill(patientName);
  await expect(page.getByText(patientName, { exact: true })).toBeVisible({ timeout: 30_000 });

  // Exactly one row for the patient — no duplicates.
  await expect(page.getByText(patientName, { exact: true })).toHaveCount(1);
  // The row is server-backed now: Synced badge present.
  await expect(page.getByText('Synced', { exact: true }).first()).toBeVisible();

  /* ---- 3. Capture works after the sync roundtrip. ---- */
  await page.getByRole('button', { name: /View Patient Record/i }).first().click();
  await expect(page).toHaveURL(/patients\/\d+/);
  await page.getByRole('link', { name: /Start Screening/i }).click();
  await page.getByRole('button', { name: /Scan Right Eye/i }).click();
  await page.getByRole('button', { name: /Start Session/i }).click();
  await expect(page).toHaveURL(/screenings\/\d+/);
  await page.getByRole('button', { name: /Continue to alignment/i }).click();
  await page.getByRole('button', { name: /Alignment confirmed/i }).click();
  await page.getByRole('button', { name: /Capture \(triple shot\)/i }).click();
  await expect(page.getByRole('button', { name: /Retake \(triple shot\)/i })).toBeVisible({ timeout: 20_000 });
});

test('logout leaves no patient data in IndexedDB and no key in sessionStorage', async ({ page }) => {
  await login(page);

  // Visit the directory + a patient record so the cache is populated.
  await page.goto('/patients');
  await page.getByRole('button', { name: /View Patient Record/i }).first().click();
  await expect(page).toHaveURL(/patients\/\d+/);

  const before = await page.evaluate(async () => {
    const keys = await indexedDB.databases();
    return keys.map((k) => k.name).filter((n) => n?.includes('peeksee'));
  });
  expect(before.length).toBeGreaterThan(0);

  // Sign out through the shell (Log out lives in the header user menu).
  await page.locator('button.who').click();
  await page.getByRole('button', { name: 'Log out' }).click();
  await expect(page).toHaveURL(/login/);

  // Exit criterion: the offline stores are empty and the key is gone.
  const state = await page.evaluate(async () => {
    const names = (await indexedDB.databases()).map((k) => k.name).filter((n) => n?.includes('peeksee'));
    const stores: Record<string, number> = {};
    for (const name of names) {
      const db = await new Promise<IDBDatabase>((resolve, reject) => {
        const request = indexedDB.open(name!);
        request.onsuccess = () => resolve(request.result);
        request.onerror = () => reject(request.error);
      });
      const counts = await Promise.all(
        [...db.objectStoreNames].map(
          (store) =>
            new Promise<number>((resolve, reject) => {
              const tx = db.transaction(store, 'readonly');
              const req = tx.objectStore(store).count();
              req.onsuccess = () => resolve(req.result);
              req.onerror = () => reject(req.error);
            }),
        ),
      );
      const namesCopy = [...db.objectStoreNames];
      db.close();
      namesCopy.forEach((storeName, i) => {
        stores[storeName] = counts[i];
      });
    }
    return { stores, sessionKey: sessionStorage.getItem('peeksee-offline-key') };
  });

  const totalRows = Object.values(state.stores).reduce((sum, n) => sum + n, 0);
  expect(totalRows).toBe(0); // no patient data survives logout
  expect(state.sessionKey).toBeNull();
});
