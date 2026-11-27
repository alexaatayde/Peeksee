import { expect, request as playwrightRequest, test, type APIRequestContext, type Page } from '@playwright/test';

/**
 * SuperAdmin portal, Phase 1 (CI suite, server farm on :3100): shell
 * navigation, Users → Reset password with the default options, the forced
 * password change that follows, the audit entry, and 403s for other roles.
 *
 * The farm runs NODE_ENV=production over plain http, so after signing in the
 * test moves around inside the app (clicks / history) instead of page.goto.
 */

const BASE = 'http://127.0.0.1:3100';
const SUPERADMIN = { email: 'superadmin@peeksee.local', password: 'superadmin123456' };
const HW = { email: 'e2e.reset.hw@peeksee.local', password: 'initial-pass-1', fullName: 'E2E Reset Worker' };
const ADMIN = { email: 'e2e.reset.admin@peeksee.local', password: 'initial-pass-2', fullName: 'E2E Reset Admin' };

/** API sign-in through the account's portal (the legacy /api/auth/login was retired, audit H6). */
async function apiAs(
  creds: { email: string; password: string },
  portal: 'admin' | 'healthworker' = 'admin',
): Promise<APIRequestContext> {
  const ctx = await playwrightRequest.newContext({ baseURL: BASE });
  const res = await ctx.post(`/api/auth/${portal}/login`, { data: creds });
  expect(res.status(), `API login for ${creds.email}`).toBe(200);
  return ctx;
}

async function uiLogin(page: Page, portal: 'admin' | 'healthworker', creds: { email: string; password: string }) {
  await page.goto(`${BASE}/login/${portal}`);
  await page.getByLabel(/^Email address/).fill(creds.email);
  await page.getByLabel(/^Password/).fill(creds.password);
  await page.getByRole('button', { name: /Sign In/i }).click();
}

/** In-app navigation (keeps the session; see the note above). */
async function pushRoute(page: Page, path: string) {
  await page.evaluate((p) => {
    window.history.pushState({}, '', p);
    window.dispatchEvent(new PopStateEvent('popstate'));
  }, path);
}

test.describe.configure({ mode: 'serial' });

test.beforeAll(async () => {
  const sa = await apiAs(SUPERADMIN);
  for (const [role, u] of [['healthworker', HW], ['admin', ADMIN]] as const) {
    const res = await sa.post('/api/users', { data: { role, email: u.email, password: u.password, fullName: u.fullName } });
    expect([201, 409]).toContain(res.status()); // 409: already created by an earlier attempt
  }
  await sa.dispose();
});

test('SuperAdmin lands on /admin; the sidebar navigates and marks the active page', async ({ page }) => {
  await uiLogin(page, 'admin', SUPERADMIN);
  await expect(page).toHaveURL(/:\/\/[^/]+\/admin$/);
  const nav = page.getByRole('navigation', { name: 'SuperAdmin' });
  await expect(nav.getByRole('link', { name: 'Dashboard' })).toHaveAttribute('aria-current', 'page');
  await expect(page.getByRole('heading', { level: 1 })).toContainText(/^Good (morning|afternoon|evening),/);
  await expect(page.getByRole('region', { name: 'System health' }).getByText('Mock mode').first()).toBeVisible();

  await nav.getByRole('link', { name: 'Users' }).click();
  await expect(page).toHaveURL(/\/admin\/users$/);
  await expect(nav.getByRole('link', { name: 'Users' })).toHaveAttribute('aria-current', 'page');
  await expect(page.getByRole('heading', { name: 'User Management' })).toBeVisible();
  await expect(page.getByText(HW.email)).toBeVisible();
});

test('reset with the default options → one-time password → forced change → audit entry', async ({ page, browser }) => {
  // 1. SuperAdmin resets the health worker's password, leaving both toggles on (the default).
  await uiLogin(page, 'admin', SUPERADMIN);
  await expect(page).toHaveURL(/:\/\/[^/]+\/admin$/);
  await page.getByRole('navigation', { name: 'SuperAdmin' }).getByRole('link', { name: 'Users' }).click();
  await page.getByRole('button', { name: `Reset password for ${HW.fullName}` }).click();
  const dialog = page.getByRole('dialog', { name: 'Reset password' });
  await expect(dialog.getByRole('button', { name: 'Require change on next login' })).toHaveAttribute('aria-pressed', 'true');
  await expect(dialog.getByRole('button', { name: 'Sign out all sessions' })).toHaveAttribute('aria-pressed', 'true');
  await dialog.getByRole('button', { name: 'Generate temporary password' }).click();
  const tempPassword = (await dialog.getByTestId('temp-password').textContent())!.trim();
  expect(tempPassword).toMatch(/^[A-Za-z2-9]{3}-[A-Za-z2-9]{3}-[A-Za-z2-9]{3}$/);
  await expect(dialog.getByText('Password reset. Logged to Activity Logs.')).toBeVisible();
  await dialog.getByRole('button', { name: 'Done' }).click();
  await expect(dialog).toBeHidden();
  await expect(page.getByText(tempPassword)).toHaveCount(0); // shown once only

  // 2. Audit log has the entry, without the password.
  const sa = await apiAs(SUPERADMIN);
  const logs = await (await sa.get('/api/audit-logs?q=password_reset')).json();
  const entry = logs.logs.find((l: { action: string }) => l.action === 'user.password_reset');
  expect(entry).toBeTruthy();
  expect(entry.details).toMatchObject({ forceChange: true, signOutAll: true });
  expect(JSON.stringify(entry)).not.toContain(tempPassword);
  await sa.dispose();

  // 3. The health worker: old password refused, temporary password forces a change.
  const hwContext = await browser.newContext();
  const hwPage = await hwContext.newPage();
  await uiLogin(hwPage, 'healthworker', HW);
  await expect(hwPage.getByRole('alert')).toContainText(/Invalid email or password/i);

  await uiLogin(hwPage, 'healthworker', { email: HW.email, password: tempPassword });
  await expect(hwPage).toHaveURL(/\/change-password$/);
  await expect(hwPage.getByRole('heading', { name: 'Set a new password' })).toBeVisible();
  // The server holds the session to "change password" too, not just the UI.
  const blocked = await hwPage.evaluate(async () => {
    const r = await fetch('/api/patients');
    return { status: r.status, code: (await r.json()).error?.code };
  });
  expect(blocked).toEqual({ status: 403, code: 'PASSWORD_CHANGE_REQUIRED' });
  // Trying to leave the screen in-app sends the user straight back.
  await pushRoute(hwPage, '/dashboard');
  await expect(hwPage).toHaveURL(/\/change-password$/);

  await hwPage.getByLabel('Temporary password', { exact: true }).fill(tempPassword);
  await hwPage.getByLabel('New password', { exact: true }).fill('e2e-new-password-1');
  await hwPage.getByLabel('Confirm new password', { exact: true }).fill('e2e-new-password-1');
  await hwPage.getByRole('button', { name: 'Save new password' }).click();
  await expect(hwPage).toHaveURL(/\/dashboard$/);
  await hwContext.close();

  // 4. The temporary password is dead; the new one works.
  const anon = await playwrightRequest.newContext({ baseURL: BASE });
  expect((await anon.post('/api/auth/healthworker/login', { data: { email: HW.email, password: tempPassword } })).status()).toBe(401);
  expect((await anon.post('/api/auth/healthworker/login', { data: { email: HW.email, password: 'e2e-new-password-1' } })).status()).toBe(200);
  await anon.dispose();
});

test('admin and healthworker: 403 from SuperAdmin endpoints, no SuperAdmin screens', async ({ page }) => {
  const admin = await apiAs(ADMIN);
  const hw = await apiAs({ email: HW.email, password: 'e2e-new-password-1' }, 'healthworker');
  for (const ctx of [admin, hw]) {
    expect((await ctx.get('/api/system/overview')).status()).toBe(403);
    expect((await ctx.post('/api/users/1/reset-password', { data: {} })).status()).toBe(403);
    expect((await ctx.patch('/api/users/1', { data: { status: 'disabled' } })).status()).toBe(403);
    expect((await ctx.get('/api/users?scope=staff')).status()).toBe(403);
  }
  await admin.dispose();
  await hw.dispose();

  // Admin UI: lands on the clinical dashboard; /admin bounces back; no Users item.
  await uiLogin(page, 'admin', ADMIN);
  await expect(page).toHaveURL(/\/dashboard$/);
  await expect(page.getByRole('navigation', { name: 'Main Navigation' }).getByRole('link', { name: 'Users' })).toHaveCount(0);
  await pushRoute(page, '/admin/users');
  await expect(page).toHaveURL(/\/dashboard$/);
  await expect(page.getByRole('navigation', { name: 'SuperAdmin' })).toHaveCount(0);
});

test('cross-origin reset requests are rejected (CSRF guard)', async () => {
  const sa = await apiAs(SUPERADMIN);
  const res = await sa.post('/api/users/2/reset-password', { data: {}, headers: { Origin: 'https://evil.example' } });
  expect(res.status()).toBe(403);
  await sa.dispose();
});

/* ------------------------------------------------------------- Phase 2 --- */

async function openAdminPage(page: Page, item: string) {
  await uiLogin(page, 'admin', SUPERADMIN);
  await expect(page).toHaveURL(/:\/\/[^/]+\/admin$/);
  await page.getByRole('navigation', { name: 'SuperAdmin' }).getByRole('link', { name: item }).click();
}

test('Facilities: add, assign staff from Users, counts update, deactivation guarded', async ({ page }) => {
  await openAdminPage(page, 'Facilities');
  await expect(page.getByRole('heading', { name: 'Facilities', level: 1 })).toBeVisible();

  const form = page.getByRole('region', { name: 'Add facility' });
  await form.getByLabel('Facility name').fill('E2E Health Unit');
  await form.getByLabel('Facility code').fill('e2e7');
  await form.getByLabel('Address').fill('Poblacion, Lipa');
  await form.getByLabel('Contact number').fill('0917 000 0007');
  await form.getByRole('button', { name: 'Save facility' }).click();
  await expect(form.getByText('E2E Health Unit added.')).toBeVisible();
  const row = page.locator('.tr.r', { hasText: 'E2E Health Unit' });
  await expect(row.getByText('E2E7')).toBeVisible();

  // Assign the health worker from Users → Edit → Facility.
  await page.getByRole('navigation', { name: 'SuperAdmin' }).getByRole('link', { name: 'Users' }).click();
  await page.getByRole('button', { name: `Edit ${HW.fullName}` }).click();
  const edit = page.getByRole('dialog', { name: 'Edit user' });
  await edit.getByLabel('Facility').selectOption('E2E7');
  await edit.getByRole('button', { name: 'Save' }).click();
  await expect(edit).toBeHidden();
  await expect(page.locator('.tr.r', { hasText: HW.fullName }).getByText('E2E Health Unit')).toBeVisible();

  // Back on Facilities: one user, the code is locked, deactivation is refused while staff are active.
  await page.getByRole('navigation', { name: 'SuperAdmin' }).getByRole('link', { name: 'Facilities' }).click();
  const updated = page.locator('.tr.r', { hasText: 'E2E Health Unit' });
  await expect(updated.locator(':scope > span').nth(2)).toHaveText('1'); // Users column
  await updated.getByRole('button', { name: 'Edit E2E Health Unit' }).click();
  const dialog = page.getByRole('dialog', { name: 'Edit E2E Health Unit' });
  await expect(dialog.getByLabel('Facility code')).toBeDisabled();
  await expect(dialog.getByText(HW.fullName)).toBeVisible();
  await dialog.getByRole('button', { name: 'Active' }).click();
  await dialog.getByRole('button', { name: 'Save' }).click();
  await expect(dialog.getByRole('alert')).toContainText('active staff account');
});

test('Sessions: a live session shows device and portal; ending it signs that user out', async ({ page }) => {
  // The health worker signs in on a "kiosk".
  const kiosk = await playwrightRequest.newContext({
    baseURL: BASE,
    userAgent: 'Mozilla/5.0 (X11; Linux aarch64) AppleWebKit/537.36 (KHTML, like Gecko) Chromium/120 Chrome/120 Safari/537.36',
  });
  expect((await kiosk.post('/api/auth/healthworker/login', { data: { email: HW.email, password: 'e2e-new-password-1' } })).status()).toBe(200);
  expect((await kiosk.get('/api/auth/me')).status()).toBe(200);

  await openAdminPage(page, 'Sessions');
  await expect(page.getByRole('heading', { name: 'Active Sessions' })).toBeVisible();
  const mine = page.locator('.tr.r', { hasText: 'This session' });
  await expect(mine).toHaveCount(1);
  const hwRow = page.locator('.tr.r', { hasText: HW.fullName }).filter({ hasText: 'PeekSee kiosk · Raspberry Pi' }).first();
  await expect(hwRow.getByText('Health Worker', { exact: true }).first()).toBeVisible();

  await hwRow.getByRole('button', { name: `End session for ${HW.fullName}` }).click();
  await expect(page.getByText(`Ended ${HW.fullName}'s session. Logged to Activity Logs.`)).toBeVisible();
  await expect.poll(async () => (await kiosk.get('/api/auth/me')).status()).toBe(401);
  await kiosk.dispose();
});

test('Activity Logs: filters narrow the entries; the CSV export matches the filters', async ({ page }) => {
  await openAdminPage(page, 'Activity Logs');
  await expect(page.getByRole('heading', { name: 'Activity Logs' })).toBeVisible();

  await page.getByLabel('Action').selectOption({ label: 'Password reset' });
  await page.getByRole('button', { name: 'SuperAdmin', exact: true }).click();
  const rows = page.locator('.tr.r');
  await expect(rows.first()).toContainText('Reset password');
  await expect(rows.first()).toContainText('e2e.reset.hw');
  await expect(page.locator('.chip', { hasText: /entr(y|ies)$/ })).toBeVisible();
  for (const text of await rows.allTextContents()) expect(text).toContain('Reset password');

  const href = await page.getByRole('link', { name: 'Export CSV' }).getAttribute('href');
  expect(href).toBe('/api/audit-logs/export.csv?action=password_reset&role=superadmin');
  // Download through the signed-in page (cookie auth) and check the slice.
  const csv = await page.evaluate(async (url) => (await fetch(url!)).text(), href);
  const lines = csv.trim().split('\r\n');
  expect(lines.length).toBeGreaterThan(1);
  for (const line of lines.slice(1)) expect(line).toContain('user.password_reset');
});

test('Phase 2 endpoints: 403 for admin and healthworker', async () => {
  const admin = await apiAs(ADMIN);
  const hw = await apiAs({ email: HW.email, password: 'e2e-new-password-1' }, 'healthworker');
  for (const ctx of [admin, hw]) {
    expect((await ctx.post('/api/facilities', { data: { name: 'Nope', code: 'NOPE' } })).status()).toBe(403);
    expect((await ctx.patch('/api/facilities/1', { data: { name: 'Nope' } })).status()).toBe(403);
    expect((await ctx.get('/api/admin/sessions')).status()).toBe(403);
    expect((await ctx.delete('/api/admin/sessions/1')).status()).toBe(403);
    expect((await ctx.post('/api/admin/sessions/revoke-others', { data: {} })).status()).toBe(403);
  }
  expect((await hw.get('/api/audit-logs')).status()).toBe(403);
  await admin.dispose();
  await hw.dispose();
});

/* ------------------------------------------------------------- Phase 3 --- */

test('AI Model: mock clearly marked, ONNX refused without a sidecar/model, test run labelled simulated', async ({ page }) => {
  await openAdminPage(page, 'AI Model');
  await expect(page.getByRole('heading', { name: 'AI Model', level: 1 })).toBeVisible();
  await expect(page.getByText(/Running in mock mode/)).toBeVisible();
  const current = page.getByRole('region', { name: 'Current model' });
  await expect(current.getByText('Not reachable')).toBeVisible(); // no Python sidecar in the CI farm
  await expect(current.getByText('≥ 75% (target, not measured here)')).toBeVisible();

  await current.getByRole('button', { name: 'ONNX' }).click();
  await expect(current.getByRole('alert')).toContainText("The vision sidecar isn't running");
  await expect(current.getByRole('button', { name: 'Mock' })).toHaveAttribute('aria-pressed', 'true');

  const test = page.getByRole('region', { name: 'Test inference' });
  await test.getByRole('button', { name: 'Run on sample image' }).click();
  await expect(test.getByText('Simulated result')).toBeVisible();
  await expect(test.getByText(/· mock$/)).toBeVisible();
  await expect(test.getByAltText('Synthetic test frame')).toBeVisible();

  // Upload goes to the sidecar for validation: with no sidecar, the real error comes back.
  const upload = page.getByRole('region', { name: 'Upload new model' });
  await upload.locator('input[type=file]').setInputFiles({ name: 'model_int8.onnx', mimeType: 'application/octet-stream', buffer: Buffer.from('not-a-real-model') });
  await upload.getByLabel('Version label').fill('e2e-v0');
  await upload.getByRole('button', { name: 'Upload & validate' }).click();
  await expect(upload.getByRole('alert')).toContainText('Vision sidecar is not reachable');
});

test('Device & Hardware: mocks labelled, tests run against the providers, nothing faked as hardware', async ({ page }) => {
  await openAdminPage(page, 'Device & Hardware');
  await expect(page.getByRole('heading', { name: 'Device & Hardware', level: 1 })).toBeVisible();
  await expect(page.getByText('Mock camera')).toBeVisible();
  await expect(page.getByText('Mock LEDs')).toBeVisible();
  await expect(page.getByText('Mock printer')).toBeVisible();
  const pi = page.getByRole('region', { name: 'Raspberry Pi 5' });
  await expect(pi.getByText(/of 5 done$/)).toBeVisible();

  const led = page.getByRole('region', { name: 'LED illumination (GPIO PWM)' });
  await led.getByLabel(/IR LED brightness/).fill('70');
  await led.getByRole('button', { name: 'Save as default' }).click();
  await expect(led.getByText('Saved. Captures use these levels from now on.')).toBeVisible();

  // The flash test and test frame pause while a screening is live on the unit (phase3 shares this server).
  const busy = await page.getByText(/A screening is in progress on this unit/).isVisible();
  if (busy) {
    await expect(led.getByRole('button', { name: 'Flash test' })).toBeDisabled();
  } else {
    await led.getByRole('button', { name: 'Flash test' }).click();
    await expect(led.getByText('Flash sequence ran on the mock LEDs — no light turned on.')).toBeVisible();
    const cam = page.getByRole('region', { name: 'IR camera' });
    await cam.getByRole('button', { name: 'Capture test frame' }).click();
    await expect(cam.getByAltText('Camera test frame')).toBeVisible();
    await expect(cam.getByText('Test frame · simulated · not saved')).toBeVisible();
  }

  const prt = page.getByRole('region', { name: 'Printer (CUPS)' });
  await prt.getByRole('button', { name: 'Print test page' }).click();
  await expect(prt.getByText('The mock printer accepted the test page — nothing was printed.')).toBeVisible();
  await expect(prt.getByText(/^Sent · /)).toBeVisible();
});

test('Phase 3 endpoints: 403 for admin and healthworker', async () => {
  const admin = await apiAs(ADMIN);
  const hw = await apiAs({ email: HW.email, password: 'e2e-new-password-1' }, 'healthworker');
  for (const ctx of [admin, hw]) {
    expect((await ctx.get('/api/system/ai')).status()).toBe(403);
    expect((await ctx.put('/api/system/ai/mode', { data: { mode: 'mock' } })).status()).toBe(403);
    expect((await ctx.post('/api/system/ai/test', { data: {} })).status()).toBe(403);
    expect((await ctx.post('/api/system/ai/model?versionLabel=x', { headers: { 'Content-Type': 'application/octet-stream' }, data: Buffer.from('x') })).status()).toBe(403);
    expect((await ctx.get('/api/system/device')).status()).toBe(403);
    expect((await ctx.put('/api/system/device/leds', { data: { ir: 1, white: 1 } })).status()).toBe(403);
    expect((await ctx.post('/api/system/device/printer/test', { data: {} })).status()).toBe(403);
  }
  await admin.dispose();
  await hw.dispose();
});

/* ------------------------------------------------------------- Phase 4 --- */

const E2E_CARE = 'E2E care notice: we collect your eye images and details to screen for cataract; only your health center sees them.';
const E2E_RESEARCH = 'E2E research notice: with your permission, de-identified images may improve the AI. Withdraw at any time.';

test('Consent: publish a new version → the patient sign-up shows it → the consent is recorded against it', async ({ page, browser }) => {
  await openAdminPage(page, 'Consent Notice');
  await expect(page.getByRole('heading', { name: 'Consent Notice', level: 1 })).toBeVisible();
  const publishBtn = page.getByRole('button', { name: /^Publish as v\d+$/ });
  const nextLabel = (await publishBtn.textContent())!.replace('Publish as ', '').trim();

  await page.getByLabel('Notice text').fill(E2E_CARE);
  await page.getByRole('button', { name: 'Research · optional' }).click();
  await page.getByLabel('Notice text').fill(E2E_RESEARCH);
  await page.getByRole('button', { name: 'Save draft' }).click();
  await expect(page.getByText('Draft saved. Patients still see the published version.')).toBeVisible();

  await publishBtn.click();
  await page.getByRole('dialog').getByRole('button', { name: `Publish ${nextLabel}` }).click();
  await expect(page.getByText(`Published ${nextLabel}. New sign-ups agree to this version from now on.`)).toBeVisible();
  const versions = page.getByRole('region', { name: 'Versions' });
  await expect(versions.locator('.tr.r').first()).toContainText(nextLabel);
  await expect(versions.locator('.tr.r').first()).toContainText('Current');

  // A patient (no session) registers on the public sign-up page.
  const patientCtx = await browser.newContext();
  const patient = await patientCtx.newPage();
  await patient.goto(`${BASE}/register/patient`);
  const box = patient.getByTestId('consent-notice');
  await expect(box.getByText(E2E_CARE)).toBeVisible();
  await expect(box.getByText(E2E_RESEARCH)).toBeVisible();
  await patient.getByLabel(/^Full Name/).fill('E2E Consent Patient');
  await patient.getByLabel(/^Date of Birth/).fill('1960-02-02');
  await patient.getByLabel(/^Gender/).selectOption('female');
  await patient.getByLabel(/^Phone Number/).fill('+639170000001');
  await patient.getByLabel(/^Email address/).fill('e2e.consent.patient@peeksee.local');
  await patient.getByLabel(/^Password/).fill('patient-pass-1');
  await patient.getByLabel(/^Confirm Password/).fill('patient-pass-1');
  await patient.getByRole('button', { name: 'Register Patient' }).click();
  await expect(box.getByRole('alert')).toContainText('Consent to screening and care is required');
  await box.getByLabel(/I agree: Consent to Eye Screening and Care/).check();
  await patient.getByRole('button', { name: 'Register Patient' }).click();
  // No SMTP on the CI farm: the server says the email is queued, never "sent".
  await expect(patient.getByText(/No email server is available right now/)).toBeVisible();
  await patientCtx.close();

  // The consent counts under the new version.
  await page.reload();
  await expect(page.getByRole('region', { name: 'Versions' }).locator('.tr.r').first()).toContainText(/[1-9]\d* agreed/);
});

test('Email: unconfigured relay is reported honestly; bad settings are not saved; outbox masks recipients', async ({ page }) => {
  await openAdminPage(page, 'Email / SMTP');
  await expect(page.getByRole('heading', { name: 'Email / SMTP', level: 1 })).toBeVisible();
  const smtp = page.getByRole('region', { name: 'SMTP settings' });
  await expect(smtp.getByText('Not configured')).toBeVisible();

  await smtp.getByRole('button', { name: 'Send test email' }).click();
  await expect(smtp.getByText(/Not sent — SMTP isn't configured/)).toBeVisible();

  // A relay that can't be reached fails the login test and is not saved.
  await smtp.getByLabel('SMTP host').fill('smtp.peeksee.invalid');
  await smtp.getByLabel('Port').fill('587');
  await smtp.getByLabel('Username').fill('unit@peeksee.invalid');
  await smtp.getByLabel('App password').fill('not-a-real-password');
  await smtp.getByLabel('From address').fill('PeekSee <unit@peeksee.invalid>');
  await smtp.getByRole('button', { name: 'Save settings' }).click();
  await expect(smtp.getByText(/The new settings were not saved/)).toBeVisible({ timeout: 40_000 });
  await expect(smtp.getByRole('button', { name: 'Save anyway' })).toBeVisible();
  const settings = await page.evaluate(async () => (await fetch('/api/system/smtp')).json());
  expect(settings).toMatchObject({ source: 'none', configured: false });
  expect(JSON.stringify(settings)).not.toContain('not-a-real-password');

  const outbox = page.getByRole('region', { name: 'Outbox' });
  await page.reload();
  await expect(outbox.getByText('Test email').first()).toBeVisible();
  const recipients = await outbox.locator('.tr.r .mono').allTextContents();
  expect(recipients.length).toBeGreaterThan(0);
  for (const r of recipients) expect(r).toMatch(/^[^@]{1,2}\*\*\*@/);
});

test('Phase 4 endpoints: 403 for admin and healthworker', async () => {
  const admin = await apiAs(ADMIN);
  const hw = await apiAs({ email: HW.email, password: 'e2e-new-password-1' }, 'healthworker');
  for (const ctx of [admin, hw]) {
    expect((await ctx.get('/api/system/consent')).status()).toBe(403);
    expect((await ctx.post('/api/system/consent/publish', { data: {} })).status()).toBe(403);
    expect((await ctx.get('/api/system/smtp')).status()).toBe(403);
    expect((await ctx.put('/api/system/smtp', { data: {} })).status()).toBe(403);
    expect((await ctx.post('/api/system/smtp/test', { data: { mode: 'email' } })).status()).toBe(403);
    expect((await ctx.get('/api/email-outbox')).status()).toBe(403);
    expect((await ctx.post('/api/email-outbox/1/retry')).status()).toBe(403);
  }
  await admin.dispose();
  await hw.dispose();
});

/* ------------------------------------------------------------- Phase 5 --- */

test('Backup: back up now → verified in history → download is a tar; restore needs verification + typed RESTORE (not run here)', async ({ page }) => {
  await openAdminPage(page, 'Backup & Restore');
  await expect(page.getByRole('heading', { name: 'Backup & Restore', level: 1 })).toBeVisible();

  const create = page.getByRole('region', { name: 'Create backup' });
  await create.getByRole('button', { name: 'Back up now' }).click();
  await expect(create.getByText(/^Backup created and verified/)).toBeVisible({ timeout: 30_000 });

  const hist = page.getByRole('region', { name: 'Backup history' });
  const first = hist.locator('.tr.r').first();
  await expect(first.getByText('Verified')).toBeVisible();
  await expect(first.getByText('Manual')).toBeVisible();

  // Download through the signed-in page: a ustar archive holding the encrypted database and manifest.
  const href = await first.getByRole('link', { name: 'Download' }).getAttribute('href');
  const tar = await page.evaluate(async (url) => {
    const r = await fetch(url!);
    const b = new Uint8Array(await r.arrayBuffer());
    const text = (from: number, len: number) => new TextDecoder().decode(b.slice(from, from + len)).replace(/\0.*$/s, '');
    return { status: r.status, type: r.headers.get('content-type'), size: b.length, firstName: text(0, 100), magic: text(257, 5) };
  }, href);
  expect(tar).toMatchObject({ status: 200, type: 'application/x-tar', magic: 'ustar' });
  expect(tar.firstName).toMatch(/^peeksee-\d{8}-\d{6}-[a-f0-9]{4}\//);
  expect(tar.size).toBeGreaterThan(1024);

  // Restore dialog: verification runs first; the button stays off until RESTORE is typed. Cancelled here.
  await first.getByRole('button', { name: 'Restore' }).click();
  const dialog = page.getByRole('dialog', { name: 'Restore this backup?' });
  await expect(dialog.getByText("Opens with this unit's key")).toBeVisible();
  await expect(dialog.getByText('SQLite integrity check')).toBeVisible();
  const go = dialog.getByRole('button', { name: 'Restore' });
  await expect(go).toBeDisabled();
  await dialog.getByLabel('Type RESTORE to confirm').fill('restore');
  await expect(go).toBeDisabled();
  await dialog.getByRole('button', { name: 'Cancel' }).click();
  await expect(dialog).toBeHidden();

  // The server enforces the typed confirmation too (nothing is staged).
  const id = href!.split('/')[4];
  const refused = await page.evaluate(async (backupId) => {
    const r = await fetch(`/api/system/backups/${backupId}/restore`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ confirm: 'yes' }) });
    return { status: r.status, code: (await r.json()).error?.code };
  }, id);
  expect(refused).toEqual({ status: 400, code: 'CONFIRMATION_REQUIRED' });
  await expect(page.getByText(/A restore is waiting/)).toHaveCount(0);
});

test('Settings: saved values reach the other portals (sign-up switch, timer, clinic name), then are put back', async ({ page, browser }) => {
  await openAdminPage(page, 'Settings');
  await expect(page.getByRole('heading', { name: 'System Settings', level: 1 })).toBeVisible();
  await expect(page.getByRole('region', { name: 'Set in the environment (read-only)' }).getByText('PK01')).toBeVisible();
  await expect(page.getByLabel('Hold results for review (locked on)')).toBeDisabled();

  try {
    await page.getByLabel('Clinic / program name').fill('E2E Rural Health Unit');
    await page.getByLabel('Capture timer per patient').selectOption('180');
    await page.getByLabel('Allow patient self sign-up').click();
    await page.getByRole('button', { name: 'Save changes' }).click();
    await expect(page.getByText('Saved. Changes apply as described next to each setting.')).toBeVisible();

    // A patient on the public sign-up page sees that online sign-up is off; the server refuses it too.
    const visitorCtx = await browser.newContext();
    const visitor = await visitorCtx.newPage();
    await visitor.goto(`${BASE}/register/patient`);
    await expect(visitor.getByText('Online sign-up is turned off. Please register at the health center.')).toBeVisible();
    const refused = await visitor.evaluate(async () => {
      const r = await fetch('/api/auth/patient/signup', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ fullName: 'No Signup', email: 'nosignup@peeksee.local', password: 'patient-pass-1' }) });
      return { status: r.status, code: (await r.json()).error?.code };
    });
    expect(refused).toEqual({ status: 403, code: 'SIGNUP_DISABLED' });
    const meta = await visitor.evaluate(async () => (await fetch('/api/meta')).json());
    expect(meta.screening).toEqual({ timerSeconds: 180 });
    await visitorCtx.close();

    // The Dashboard subtitle uses the clinic name.
    await page.getByRole('navigation', { name: 'SuperAdmin' }).getByRole('link', { name: 'Dashboard' }).click();
    await expect(page.getByText('System status for PeekSee · E2E Rural Health Unit')).toBeVisible();
  } finally {
    // Put the shared CI server back as it was.
    const sa = await apiAs(SUPERADMIN);
    const current = (await (await sa.get('/api/system/settings')).json()) as { settings: Record<string, unknown> };
    await sa.put('/api/system/settings', { data: { settings: { ...current.settings, patientSignup: true, captureTimerSeconds: 150 }, branding: { name: '', address: '' } } });
    await sa.dispose();
  }
});

test('Phase 5 endpoints: 403 for admin and healthworker (including backup download)', async () => {
  const sa = await apiAs(SUPERADMIN);
  const list = (await (await sa.get('/api/system/backups')).json()) as { backups: { id: string }[] };
  const id = list.backups[0]?.id ?? 'peeksee-20990101-000000-abcd';
  await sa.dispose();
  const admin = await apiAs(ADMIN);
  const hw = await apiAs({ email: HW.email, password: 'e2e-new-password-1' }, 'healthworker');
  for (const ctx of [admin, hw]) {
    expect((await ctx.get('/api/system/backups')).status()).toBe(403);
    expect((await ctx.post('/api/system/backups', { data: { images: true, reports: true } })).status()).toBe(403);
    expect((await ctx.get(`/api/system/backups/${id}/download`)).status()).toBe(403);
    expect((await ctx.post(`/api/system/backups/${id}/restore`, { data: { confirm: 'RESTORE' } })).status()).toBe(403);
    expect((await ctx.put('/api/system/backups/schedule', { data: { enabled: true, time: '18:00', keep: 7 } })).status()).toBe(403);
    expect((await ctx.get('/api/system/settings')).status()).toBe(403);
    expect((await ctx.put('/api/system/settings', { data: {} })).status()).toBe(403);
  }
  await admin.dispose();
  await hw.dispose();
});

/* ---------------------------------------------- portal by role (fix) --- */

test('a SuperAdmin opening /dashboard is sent to the SuperAdmin portal; an Admin keeps the clinic dashboard', async ({ page, browser }) => {
  await uiLogin(page, 'admin', SUPERADMIN);
  await expect(page).toHaveURL(/:\/\/[^/]+\/admin$/);
  await pushRoute(page, '/dashboard');
  await expect(page).toHaveURL(/:\/\/[^/]+\/admin$/);
  await expect(page.getByRole('navigation', { name: 'SuperAdmin' })).toBeVisible();
  await expect(page.getByRole('navigation', { name: 'Main Navigation' })).toHaveCount(0);

  const adminCtx = await browser.newContext();
  const adminPage = await adminCtx.newPage();
  await uiLogin(adminPage, 'admin', ADMIN);
  await expect(adminPage).toHaveURL(/:\/\/[^/]+\/dashboard$/);
  await expect(adminPage.getByRole('navigation', { name: 'Main Navigation' })).toBeVisible();
  await expect(adminPage.getByRole('navigation', { name: 'SuperAdmin' })).toHaveCount(0);
  await adminCtx.close();
});
