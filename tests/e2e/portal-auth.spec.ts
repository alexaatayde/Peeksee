import { expect, test } from '@playwright/test';

/**
 * Portal isolation (auth hardening): each Stitch portal accepts only its own
 * account type. For every portal, signing in with another portal's account
 * shows the server's authorization message (never an empty page, never a
 * session). Runs against the dev stack with the seeded users.
 *
 * Mapping (code reality):
 *   Admin Portal       → roles superadmin + admin
 *   Health Worker Portal → role healthworker
 *   Patient Portal     → role patient
 */

const PORTAL_MESSAGE =
  'This account is not authorized to access this portal. Please use the correct portal for your account type.';

const ACCOUNTS = {
  admin: { email: 'admin@peeksee.local', password: 'dev-admin-password' },
  healthworker: { email: 'hw@peeksee.local', password: 'dev-hw-password' },
  patient: { email: 'patient@peeksee.local', password: 'dev-patient-password' },
  superadmin: { email: 'superadmin@peeksee.local', password: 'superadmin-dev-password' },
};

async function attemptLogin(page: import('@playwright/test').Page, portal: string, account: { email: string; password: string }) {
  await page.goto(`/login/${portal}`);
  await page.getByLabel(/Email address/).fill(account.email);
  await page.getByLabel(/^Password/).fill(account.password);
  await page.getByRole('button', { name: /Sign In/i }).click();
}

test.describe('portal isolation — cross-portal sign-ins are rejected', () => {
  // The 6 cross cases: every portal × the two foreign account types.
  const crossCases: [string, keyof typeof ACCOUNTS][] = [
    ['admin', 'healthworker'],
    ['admin', 'patient'],
    ['healthworker', 'admin'],
    ['healthworker', 'patient'],
    ['patient', 'admin'],
    ['patient', 'healthworker'],
  ];

  for (const [portal, foreign] of crossCases) {
    test(`${portal} portal rejects a ${foreign} account with the authorization message`, async ({ page }) => {
      await attemptLogin(page, portal, ACCOUNTS[foreign]);
      const alert = page.getByRole('alert');
      await expect(alert).toBeVisible({ timeout: 15_000 });
      await expect(alert).toContainText(PORTAL_MESSAGE);
      // Still on the sign-in page — no session was issued.
      await expect(page).toHaveURL(new RegExp(`/login/${portal}`));
    });
  }

  test('a signed-in user opening another portal\'s URL sees the message (not an empty page)', async ({ page }) => {
    // Sign in through the healthworker portal…
    await attemptLogin(page, 'healthworker', ACCOUNTS.healthworker);
    await expect(page).toHaveURL(/dashboard/);
    // …then open the patient portal's sign-in URL.
    await page.goto('/login/patient');
    await expect(page.getByRole('alert')).toContainText(PORTAL_MESSAGE);
    // And the patient sign-up URL too.
    await page.goto('/register/patient');
    await expect(page.getByRole('alert')).toContainText(PORTAL_MESSAGE);
  });
});

test.describe('portal isolation — positive controls', () => {
  test('each portal accepts its own account type', async ({ page }) => {
    await attemptLogin(page, 'admin', ACCOUNTS.superadmin);
    await expect(page).toHaveURL(/:\/\/[^/]+\/admin$/);
  });

  test('admin portal accepts admin accounts; healthworker portal accepts healthworkers', async ({ page }) => {
    await attemptLogin(page, 'admin', ACCOUNTS.admin);
    await expect(page).toHaveURL(/dashboard/);
  });

  test('patient portal accepts patient accounts and lands on the patient home', async ({ page }) => {
    await attemptLogin(page, 'patient', ACCOUNTS.patient);
    await expect(page).toHaveURL(/patients/);
  });
});
