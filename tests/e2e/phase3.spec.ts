import { expect, test, type APIRequestContext, type Page } from '@playwright/test';

/**
 * Phase 3 / Increment 3 integration tests ("CI mode"): four isolated mock
 * backends on 3100–3103 (scripts/e2e-servers.mjs). Exit criterion — the full
 * workflow: register patient → start screening → capture (mock, triple shot)
 * → analyze → view result → generate both PDFs → print (mock).
 *
 * Forced failures (camera error, printer error, model/sidecar unavailable)
 * each show their correct UI state.
 */

const SUPERADMIN = { email: 'superadmin@peeksee.local', password: 'superadmin123456' };
const EYE_LABEL = { od: 'RIGHT EYE', os: 'LEFT EYE' } as const;

async function loginViaUi(page: Page, baseUrl: string) {
  await page.goto(`${baseUrl}/login/admin`);
  await page.getByLabel(/^Email address/).fill(SUPERADMIN.email);
  await page.getByLabel(/^Password/).fill(SUPERADMIN.password);
  await page.getByRole('button', { name: /Sign In/i }).click();
  // SuperAdmins land on the SuperAdmin portal; the clinical pages below are opened by URL.
  await expect(page).toHaveURL(/:\/\/[^/]+\/admin$/, { timeout: 15_000 });
}

/** API-side setup for the forced-failure scenarios (the happy path does the
 *  full registration through the UI). */
async function apiSetup(base: string, request: APIRequestContext) {
  const login = await request.post(`${base}/api/auth/admin/login`, { data: SUPERADMIN });
  expect(login.ok()).toBeTruthy();
  const created = await request.post(`${base}/api/patients`, {
    data: { fullName: 'E2E Failure Patient', dob: '1950-01-01', gender: 'male' },
  });
  const patient = (await created.json()).patient as { id: number; patient_code: string };
  await request.post(`${base}/api/patients/${patient.id}/verify`);
  const screeningRes = await request.post(`${base}/api/screenings`, {
    data: { patientId: patient.id, laterality: 'od' },
  });
  const screening = (await screeningRes.json()).screening as { id: number };
  return { patient, screening };
}

test.describe('happy path: full screening workflow (3100)', () => {
  test('register → verify → screen → capture → analyze → result → PDFs → print', async ({ page, context }) => {
    const base = 'http://127.0.0.1:3100';

    /* ---- 1. Patient self-registration (UI) ---- */
    await page.goto(`${base}/register/patient`);
    await page.getByLabel(/^Full Name/).fill('E2E Happy Patient');
    await page.getByLabel(/^Date of Birth/).fill('1955-06-15');
    await page.getByLabel(/^Gender/).selectOption('female');
    await page.getByLabel(/^Phone/).fill('+639171112222');
    await page.getByLabel(/^Email address/).fill('happy.e2e@peeksee.local');
    await page.getByLabel(/^Address/).fill('Barangay San Isidro');
    await page.getByLabel(/^Password/).fill('patient-pass-123');
    await page.getByLabel(/^Confirm Password/).fill('patient-pass-123');
    await page.getByRole('button', { name: 'Register Patient' }).click();
    // Email verification (the Email Address field is the verification channel).
    await expect(page.getByText('Verification email sent. Please check your email to verify your PeekSee account.')).toBeVisible();
    await expect(page.getByRole('button', { name: /Resend Verification Email/i })).toBeVisible();

    /* ---- 2. SuperAdmin signs in (session persists through the flow) and
       completes the patient's email verification via the mock mailbox ---- */
    await loginViaUi(page, base);
    const outbox = await context.request.get(`${base}/api/emails/outbox?email=happy.e2e@peeksee.local`);
    expect(outbox.status()).toBe(200);
    const mail = ((await outbox.json()) as { messages: { body: string }[] }).messages[0];
    const token = mail.body.match(/verify-email\?token=([A-Za-z0-9_-]+)/)?.[1];
    expect(token).toBeTruthy();
    const verified = await context.request.post(`${base}/api/auth/patient/verify-email`, { data: { token } });
    expect(verified.status()).toBe(200);

    /* ---- 3. SuperAdmin opens the record: the Patient ID was assigned at registration ---- */
    await page.goto(`${base}/patients`);
    await page.getByPlaceholder(/Search/i).fill('E2E Happy Patient');
    await expect(page.getByText('E2E Happy Patient')).toBeVisible();
    await page.getByRole('button', { name: 'View Patient Record' }).first().click();
    await expect(page).toHaveURL(/patients\/\d+/);
    await expect(page.getByText(/P\d{3}/).first()).toBeVisible();

    /* ---- 3. Start the screening wizard ---- */
    await page.getByRole('link', { name: /Start Screening/i }).click();
    await expect(page).toHaveURL(/screenings\/new/);
    await page.getByRole('button', { name: /Start Session/i }).click();
    await expect(page).toHaveURL(/screenings\/\d+/);

    /* ---- 4. Wizard: preparation → alignment → capture → processing → result ---- */
    await page.getByRole('button', { name: /Continue to alignment/i }).click();
    await expect(page.getByText('Alignment — OD (IR)')).toBeVisible();
    await expect(page.getByAltText('Live fundus camera preview')).toBeVisible();
    await page.getByRole('button', { name: /Alignment confirmed/i }).click();

    await page.getByRole('button', { name: /Capture \(triple shot\)/i }).click();
    // Triple shot completes: three shot thumbnails + Retake/Proceed.
    await expect(page.getByRole('button', { name: /Retake \(triple shot\)/i })).toBeVisible({ timeout: 20_000 });
    for (const shot of [1, 2, 3]) {
      await expect(page.getByAltText(`OD capture shot ${shot}`)).toBeVisible();
    }

    await page.getByRole('button', { name: /Proceed to analysis/i }).click();
    await expect(page.getByText(`${EYE_LABEL.od} — AI Screening Result`)).toBeVisible({ timeout: 30_000 });
    const resultBadge = page.locator('text=/Normal|Referral Needed|Inconclusive/').first();
    await expect(resultBadge).toBeVisible();
    await expect(page.getByText('Confidence Score')).toBeVisible();
    await expect(page.getByText(/not a diagnosis/i)).toBeVisible();
    // Mock inference is labeled (policy).
    await expect(page.getByText('Simulated', { exact: true })).toBeVisible();

    /* ---- 5. Finish → results page ---- */
    await page.getByRole('button', { name: /Finish Screening/i }).click();
    await expect(page.getByText('Workflow timing')).toBeVisible({ timeout: 20_000 });
    await expect(page.getByText(/\/ 02:30/)).toBeVisible();
    await expect(page.getByText(/real-hardware numbers are unmeasured/i)).toBeVisible();
    await expect(page.getByText('Overall screening recommendation')).toBeVisible();

    // Printing and downloading wait for the results to be released (review step).
    const screeningId = Number(new URL(page.url()).pathname.split('/').pop());
    expect((await context.request.post(`${base}/api/screenings/${screeningId}/release`)).status()).toBe(200);
    await page.reload();

    /* ---- 6. Reports: generate both PDFs, download, regenerate, print ---- */
    const chartCard = page.getByTestId('report-card-provider_chart');
    await chartCard.getByRole('button', { name: /Generate PDF/i }).click();
    await expect(chartCard.getByText(/PSR-\d{6}-MC/)).toBeVisible({ timeout: 20_000 });
    await expect(chartCard.getByText(/Version 1/)).toBeVisible();

    const sheetCard = page.getByTestId('report-card-patient_sheet');
    await sheetCard.getByRole('button', { name: /Generate PDF/i }).click();
    await expect(sheetCard.getByText(/PSR-\d{6}-PI/)).toBeVisible({ timeout: 20_000 });

    // Download: the anchor carries the attachment URL; the endpoint itself is
    // verified with the browser's own cookies (the PWA service worker
    // swallows the download event in headless Chromium, so assert server-side).
    await expect(chartCard.getByRole('link', { name: 'Download' })).toHaveAttribute('href', /pdf\?download=1/);
    const downloadRes = await context.request.get(`${base}${await chartCard.getByRole('link', { name: 'Download' }).getAttribute('href')}`);
    expect(downloadRes.status()).toBe(200);
    expect(downloadRes.headers()['content-type']).toContain('application/pdf');
    expect(downloadRes.headers()['content-disposition']).toContain('attachment');
    expect(downloadRes.headers()['content-disposition']).toMatch(/_ScreeningResult_v1\.pdf/);
    expect((await downloadRes.body()).length).toBeGreaterThan(1000);

    // Regenerate bumps the version.
    await chartCard.getByRole('button', { name: 'Regenerate' }).click();
    await expect(chartCard.getByText(/Version 2/)).toBeVisible({ timeout: 20_000 });

    // Print (mock) → queue status shows printed.
    await chartCard.getByRole('button', { name: 'Print' }).click();
    await expect(page.getByText('printed').first()).toBeVisible({ timeout: 20_000 });
    await expect(chartCard.getByText(/Last print:/)).toBeVisible();

    // Preview opens the PDF in a new tab. (Headless Chromium ships without a
    // PDF viewer: an authenticated PDF in a popup becomes an internal
    // download and the popup never commits a URL, so we assert the tab opens
    // and the endpoint itself — already covered by the download assertions
    // above. Real browsers open the PDF inline.)
    const popupPromise = context.waitForEvent('page');
    await chartCard.getByRole('link', { name: 'Preview' }).click();
    const popup = await popupPromise;
    await expect(popup).not.toBeNull();

    // The derived visuals (processed image + Grad-CAM) must actually load
    // from the captures route, not 400 on the filename whitelist.
    const processed = page.getByAltText('OD processed image');
    await expect(processed).toBeVisible();
    await expect(processed).toHaveJSProperty('naturalWidth', 224);
    const gradCam = page.getByAltText('OD Grad-CAM heatmap');
    await expect(gradCam).toBeVisible();
    await expect(gradCam).toHaveJSProperty('naturalWidth', 224);

    await page.screenshot({ path: 'docs/screenshots/phase3/workflow-results.png', fullPage: true });
  });
});

test.describe('forced failure: camera error (3101)', () => {
  test('capture failure shows the camera-error UI state, session survives', async ({ page, request }) => {
    const base = 'http://127.0.0.1:3101';
    const { screening } = await apiSetup(base, request);

    await loginViaUi(page, base);
    await page.goto(`${base}/screenings/${screening.id}`);
    await page.getByRole('button', { name: /Continue to alignment/i }).click();
    await page.getByRole('button', { name: /Alignment confirmed/i }).click();

    await page.getByRole('button', { name: /Capture \(triple shot\)/i }).click();
    const alert = page.getByRole('alert');
    await expect(alert).toBeVisible({ timeout: 20_000 });
    await expect(alert).toContainText(/configured to fail|Camera/i);
    // The wizard recovers: capture stays available, no crash.
    await expect(page.getByRole('button', { name: /Capture \(triple shot\)/i })).toBeEnabled();
    await expect(page.getByRole('timer')).toBeVisible();
  });
});

test.describe('forced failure: printer error (3102)', () => {
  test('print failure shows the printer-error UI state and a failed queue job', async ({ page, request }) => {
    const base = 'http://127.0.0.1:3102';
    const { screening } = await apiSetup(base, request);
    // Complete the screening + generate a chart via API.
    await request.post(`${base}/api/screenings/${screening.id}/capture`, { data: { eye: 'od' } });
    await request.post(`${base}/api/screenings/${screening.id}/analyze`, { data: { eye: 'od' } });
    await request.post(`${base}/api/screenings/${screening.id}/finish`);
    await request.post(`${base}/api/screenings/${screening.id}/release`);
    await request.post(`${base}/api/screenings/${screening.id}/reports/provider_chart/generate`);

    await loginViaUi(page, base);
    await page.goto(`${base}/screenings/${screening.id}`);

    // Printer health shows unavailable; the print attempt fails visibly.
    await expect(page.getByText('Unavailable').first()).toBeVisible({ timeout: 20_000 });
    const chartCard = page.getByTestId('report-card-provider_chart');
    await chartCard.getByRole('button', { name: 'Print' }).click();
    const alert = page.getByRole('alert');
    await expect(alert).toBeVisible({ timeout: 20_000 });
    await expect(alert).toContainText(/configured to fail|Mock printer/i);
    // The failed job lands in the queue and on the report card.
    await expect(page.getByText('failed').first()).toBeVisible({ timeout: 20_000 });
    await expect(chartCard.getByText(/Last print:/)).toBeVisible();
  });
});

test.describe('forced failure: model/sidecar unavailable (3103)', () => {
  test('analysis failure shows the model-unavailable UI state, retry offered', async ({ page, request }) => {
    const base = 'http://127.0.0.1:3103';
    const { screening } = await apiSetup(base, request);
    await request.post(`${base}/api/screenings/${screening.id}/capture`, { data: { eye: 'od' } });

    await loginViaUi(page, base);
    await page.goto(`${base}/screenings/${screening.id}`);
    await page.getByRole('button', { name: /Continue to alignment/i }).click();
    await page.getByRole('button', { name: /Alignment confirmed/i }).click();

    // Existing captures → Proceed enabled.
    await page.getByRole('button', { name: /Proceed to analysis/i }).click();
    const alert = page.getByRole('alert');
    await expect(alert).toBeVisible({ timeout: 30_000 });
    await expect(alert).toContainText(/sidecar/i);
    // Back on the capture step with the retry path (proceed again).
    await expect(page.getByRole('button', { name: /Proceed to analysis/i })).toBeVisible();
    await expect(page.getByRole('button', { name: /Retake \(triple shot\)/i })).toBeVisible();
  });
});
