import { expect, test } from '@playwright/test';
import fs from 'node:fs';
import path from 'node:path';

/**
 * Phase 2 checks: patient list + registration screenshots at the three
 * viewports, and the full walk-in workflow (create patient → verify →
 * screening session → IR/white LED sequence → capture → finish).
 */

const SHOTS_DIR = path.resolve(process.cwd(), 'docs', 'screenshots', 'phase2');
fs.mkdirSync(SHOTS_DIR, { recursive: true });

const VIEWPORTS = [
  { name: '1366x768', width: 1366, height: 768 },
  { name: '1024x600', width: 1024, height: 600 },
  { name: '390x844', width: 390, height: 844 },
];

const HEALTHWORKER = { email: 'hw@peeksee.local', password: 'dev-hw-password' };

async function login(page: import('@playwright/test').Page) {
  await page.goto('/login/healthworker');
  await page.getByLabel(/Email address/).fill(HEALTHWORKER.email);
  await page.getByLabel(/^Password/).fill(HEALTHWORKER.password);
  await page.getByRole('button', { name: /Sign In/i }).click();
  await expect(page).toHaveURL(/\/dashboard/);
}

test.describe('Phase 2 viewport pass', () => {
  for (const vp of VIEWPORTS) {
    test.describe(`viewport ${vp.name}`, () => {
      test.use({ viewport: { width: vp.width, height: vp.height } });

      test('patient list', async ({ page }) => {
        await login(page);
        await page.goto('/patients');
        // Search deterministically (the dev DB accumulates walk-ins across
        // runs — page 1 is not stable).
        await page.getByPlaceholder(/Search Patients/).fill('Peter Parker');
        await expect(page.getByText('Peter Parker', { exact: false }).first()).toBeVisible();
        await page.screenshot({ path: path.join(SHOTS_DIR, `patients-${vp.name}.png`), fullPage: true });
      });

      test('patient registration (sign-up)', async ({ page }) => {
        await page.goto('/register/patient');
        await expect(page.getByRole('heading', { name: 'Patient Registration' })).toBeVisible();
        await page.screenshot({ path: path.join(SHOTS_DIR, `registration-${vp.name}.png`), fullPage: true });
      });

      test('walk-in patient form', async ({ page }) => {
        await login(page);
        await page.goto('/patients/new');
        await expect(page.getByRole('heading', { name: 'New Patient' })).toBeVisible();
        await page.screenshot({ path: path.join(SHOTS_DIR, `patient-new-${vp.name}.png`), fullPage: true });
      });
    });
  }

  test('walk-in workflow: create → verify → screening → LED sequence → capture → finish', async ({ page }) => {
    test.setTimeout(120_000);
    await login(page);

    // 1. Create a walk-in patient (unique name per run — leftovers from
    //    earlier runs stay in the dev DB).
    const patientName = `Walk In ${Date.now() % 100000}`;
    await page.goto('/patients/new');
    await page.getByLabel(/Full Name/).fill(patientName);
    await page.getByLabel(/Date of Birth/).fill('1962-07-14');
    await page.getByLabel(/^Gender/).selectOption('female');
    await page.getByLabel(/Phone Number/).fill('+63 900 111 2222');
    await page.getByRole('button', { name: /Create Patient/i }).click();
    await expect(page).toHaveURL(/\/patients\/\d+/);
    // The Patient ID is assigned the moment the record is created.
    await expect(page.getByText(/Patient ID: P\d{3}/)).toBeVisible();

    // 2. Open the record as admin. Portal isolation means a
    //    signed-in healthworker cannot use the admin portal's sign-in form —
    //    sign out first, then sign in as the admin.
    // Log out lives in the header user menu (same as the SuperAdmin portal).
    await page.locator('button.who').click();
    await page.getByRole('button', { name: 'Log out' }).click();
    await expect(page).toHaveURL(/\/login/);
    await page.goto('/login/admin');
    await page.getByLabel(/Email address/).fill('admin@peeksee.local');
    await page.getByLabel(/^Password/).fill('dev-admin-password');
    await page.getByRole('button', { name: /Sign In/i }).click();
    await expect(page).toHaveURL(/\/dashboard/);
    await page.goto('/patients');
    await page.getByPlaceholder(/Search Patients/).fill(patientName);
    await expect(page.getByText(patientName, { exact: false }).first()).toBeVisible();
    await page.getByRole('button', { name: /View Patient Record/i }).first().click();
    await expect(page.getByText(/P\d{3}/)).toBeVisible();

    // 3. Start a screening session as the healthworker (portal isolation:
    //    the admin must sign out before the healthworker portal's sign-in).
    // Log out lives in the header user menu (same as the SuperAdmin portal).
    await page.locator('button.who').click();
    await page.getByRole('button', { name: 'Log out' }).click();
    await expect(page).toHaveURL(/\/login/);
    await login(page);
    await page.goto('/patients');
    await page.getByPlaceholder(/Search Patients/).fill(patientName);
    await page.getByRole('button', { name: /View Patient Record/i }).first().click();
    await page.getByRole('link', { name: /Start Screening/i }).click();
    await expect(page.getByText('Choose Eye')).toBeVisible();
    await page.getByRole('button', { name: /Scan Right Eye/i }).click();
    await page.getByRole('button', { name: /Start Session/i }).click();
    await expect(page).toHaveURL(/\/screenings\/\d+/);

    // 4. Wizard: preparation → alignment (IR on) → triple-shot capture.
    await expect(page.getByRole('timer')).toBeVisible();
    await expect(page.getByText(/Preparation — Right Eye/)).toBeVisible();
    await page.getByRole('button', { name: /Continue to alignment/i }).click();
    await expect(page.getByRole('button', { name: /IR Alignment/i })).toBeVisible();
    await expect(page.getByText(/Active · mock/)).toBeVisible();
    await page.getByRole('button', { name: /Alignment confirmed/i }).click();
    await page.getByRole('button', { name: /Capture \(triple shot\)/i }).click();
    await expect(page.getByRole('button', { name: /Retake \(triple shot\)/i })).toBeVisible({ timeout: 20_000 });
    await expect(page.getByAltText('OD capture shot 1')).toBeVisible();

    // 5. Finish the session → results page (reports + timings).
    await page.getByRole('button', { name: /Finish Screening/i }).click();
    await page.getByRole('button', { name: 'Finish', exact: true }).click();
    await expect(page.getByText('Workflow timing')).toBeVisible({ timeout: 20_000 });
    await page.screenshot({ path: path.join(SHOTS_DIR, 'workflow-finished.png'), fullPage: true });
  });
});
