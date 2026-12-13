import path from 'node:path';
import Database from 'better-sqlite3-multiple-ciphers';
import { expect, request as playwrightRequest, test, type APIRequestContext, type Page } from '@playwright/test';

/**
 * P8: Secretary / Doctor / Patient / Admin flows in a real browser (Chromium)
 * against the isolated :3110 server (playwright.roles.config.ts). Synthetic
 * people only; mock camera and inference; SMTP unconfigured, so invitations
 * stay queued and the "email link" is read from the test database (simulated
 * delivery). Serial: later steps use earlier ones.
 */

const BASE = 'http://127.0.0.1:3110';
const DB_PATH = path.resolve(process.cwd(), 'backend/data-e2e-3110/peeksee.db');
const DB_KEY = 'e2e-roles-db-key-0123456789abcdef';
const SUPERADMIN = { email: 'superadmin@peeksee.local', password: 'superadmin123456' };
const SEC = { email: 'e2e.secretary@peeksee.local', password: 'Secretary-pass-1', fullName: 'Sam Secretary' };
const DOC = { email: 'e2e.doctor@peeksee.local', password: 'Doctor-pass-1', fullName: 'Dana Doctor' };
const ADMIN = { email: 'e2e.admin@peeksee.local', password: 'Admin-pass-1', fullName: 'Ada Admin' };
const WALKIN = { fullName: 'Wanda Walkin', dob: '1957-07-07', email: 'wanda.e2e@peeksee.local', password: 'Wanda-chooses-9' };
const NOTE = 'Authorized for the synthetic P8 browser run; no real people.';

function db() {
  const d = new Database(DB_PATH);
  d.pragma('cipher = sqlcipher');
  d.pragma('legacy = 4');
  d.pragma(`key = '${DB_KEY}'`);
  d.pragma('busy_timeout = 5000');
  return d;
}
async function api(creds: { email: string; password: string }, portal: string): Promise<APIRequestContext> {
  const ctx = await playwrightRequest.newContext({ baseURL: BASE });
  const res = await ctx.post(`/api/auth/${portal}/login`, { data: creds });
  expect(res.status(), `API login ${creds.email}`).toBe(200);
  return ctx;
}
async function uiLogin(page: Page, portal: 'admin' | 'healthworker' | 'patient', creds: { email: string; password: string }) {
  await page.goto(`/login/${portal}`);
  await page.getByLabel(/^Email address/).fill(creds.email);
  await page.getByLabel(/^Password/).fill(creds.password);
  await Promise.all([
    page.waitForResponse((r) => r.url().includes(`/api/auth/`) && r.url().endsWith('/login') && r.request().method() === 'POST' && r.status() === 200),
    page.getByRole('button', { name: /Sign In/i }).click(),
  ]);
  await expect(page).not.toHaveURL(/\/login/);
}

test.describe.configure({ mode: 'serial' });

test.beforeAll(async () => {
  const sa = await api(SUPERADMIN, 'admin');
  for (const [u, extra] of [
    [SEC, { role: 'healthworker', subrole: 'secretary', professionalTitle: 'administrative_staff', authorizationNote: NOTE }],
    [DOC, { role: 'healthworker', subrole: 'doctor', professionalTitle: 'nurse', authorizationNote: NOTE }],
    [ADMIN, { role: 'admin' }],
  ] as const) {
    const res = await sa.post('/api/users', { data: { email: u.email, password: u.password, fullName: u.fullName, ...extra } });
    expect([201, 409], await res.text()).toContain(res.status());
  }
  await sa.dispose();
});

test('Secretary: sign-in lands on the front-desk dashboard; no My Activity, no clinical pages', async ({ page }) => {
  await uiLogin(page, 'healthworker', SEC);
  await expect(page).toHaveURL(/\/dashboard$/);
  const nav = page.getByRole('navigation').first();
  await expect(nav.getByRole('link', { name: /Appointments/ }).first()).toBeVisible();
  await expect(nav.getByRole('link', { name: /My Activity/ })).toHaveCount(0);
  await expect(nav.getByRole('link', { name: /Screening/ })).toHaveCount(0);
  await page.screenshot({ path: 'test-results/roles/evidence-secretary-dashboard.png', fullPage: true });
});

test('Secretary: registers a walk-in with an invitation; the record shows the invitation status', async ({ page }) => {
  await uiLogin(page, 'healthworker', SEC);
  await page.goto('/patients/new');
  await page.getByLabel(/^Full Name/).fill(WALKIN.fullName);
  await page.getByLabel(/^Date of Birth/).fill(WALKIN.dob);
  await page.getByLabel(/^Gender/).selectOption('female');
  await page.getByLabel(/^Email Address/).fill(WALKIN.email);
  await expect(page.getByRole('checkbox', { name: /Email the patient an invitation/ })).toBeChecked();
  await page.getByRole('button', { name: 'Create Patient' }).click();
  await expect(page.getByText(WALKIN.fullName).first()).toBeVisible();
  await expect(page.getByRole('heading', { name: WALKIN.fullName })).toBeVisible();
  await expect(page.getByText('Account Invitation')).toBeVisible();
  await expect(page.getByText('Not activated yet')).toBeVisible();
  await expect(page.getByText('Email queued')).toBeVisible(); // SMTP is unconfigured here: nothing is sent
  await expect(page.getByText(/Screening/i).and(page.getByRole('heading'))).toHaveCount(0); // no clinical section for the Secretary
  await page.screenshot({ path: 'test-results/roles/evidence-walkin-invitation.png', fullPage: true });
});

test('Secretary: a second registration with the same name and birth date stops for duplicate review', async ({ page }) => {
  await uiLogin(page, 'healthworker', SEC);
  await page.goto('/patients/new');
  await page.getByLabel(/^Full Name/).fill(WALKIN.fullName);
  await page.getByLabel(/^Date of Birth/).fill(WALKIN.dob);
  await page.getByLabel(/^Gender/).selectOption('female');
  await page.getByRole('button', { name: 'Create Patient' }).click();
  await expect(page.getByRole('heading', { name: /Possible duplicate/ })).toBeVisible();
  await expect(page.getByRole('list', { name: 'Matching records' }).getByRole('link', { name: WALKIN.fullName })).toBeVisible();
  await page.getByRole('button', { name: 'Back to the form' }).click();
  await expect(page.getByRole('heading', { name: /Possible duplicate/ })).toHaveCount(0);
  const d = db();
  expect((d.prepare(`SELECT count(*) AS n FROM patients WHERE full_name = ?`).get(WALKIN.fullName) as { n: number }).n).toBe(1);
  d.close();
});

/** Clinic-calendar helpers (Asia/Manila, UTC+8, no DST). */
const MANILA = 8 * 3_600_000;
const manilaDay = (offsetDays: number) => new Date(Date.now() + MANILA + offsetDays * 86_400_000).toISOString().slice(0, 10);
const slotIso = (day: string, hhmm: string) => new Date(`${day}T${hhmm}:00+08:00`).toISOString();
const MONTHS = ['January', 'February', 'March', 'April', 'May', 'June', 'July', 'August', 'September', 'October', 'November', 'December'];

test('Patient: activates from the (simulated) invitation link, then signs in to the portal', async ({ page }) => {
  // Simulated delivery: SMTP is off, so the link is read from the queued outbox row.
  const d = db();
  const row = d.prepare(`SELECT body, status FROM email_outbox WHERE purpose = 'patient_invitation' AND "to" = ? ORDER BY id DESC`).get(WALKIN.email) as { body: string; status: string };
  d.close();
  expect(row.status).toBe('pending'); // never sent: no SMTP in this environment
  const link = /(\/activate-account#token=[A-Za-z0-9_-]+)/.exec(row.body)![1];
  await page.goto(link);
  await page.getByLabel(/^New password/).fill(WALKIN.password);
  await page.getByLabel(/^Confirm new password/).fill(WALKIN.password);
  await page.getByRole('button', { name: 'Activate account' }).click();
  await expect(page.getByRole('heading', { level: 1 })).toHaveText('Your account is active');
  await uiLogin(page, 'patient', { email: WALKIN.email, password: WALKIN.password });
  await expect(page).toHaveURL(/\/patient/);
  await page.screenshot({ path: 'test-results/roles/evidence-patient-portal.png', fullPage: true });
});

test('Patient: requests an appointment online; it is Pending', async ({ page }) => {
  await uiLogin(page, 'patient', { email: WALKIN.email, password: WALKIN.password });
  await page.goto('/patient/appointments/book');
  const day = manilaDay(2);
  const [, m, dd] = day.split('-').map(Number);
  if (m !== new Date(Date.now() + MANILA).getUTCMonth() + 1) await page.getByRole('button', { name: /Next month/i }).click();
  await page.getByRole('button', { name: `${MONTHS[m - 1]} ${dd}`, exact: true }).click();
  await page.getByRole('group', { name: 'Time of day' }).getByRole('button', { name: /Morning/ }).click();
  await page.getByRole('button', { name: /^10:00/ }).click();
  await page.getByRole('button', { name: 'Book Appointment' }).click();
  await expect(page.getByText(/Appointment requested/)).toBeVisible();
  await page.getByRole('link', { name: 'View in My Appointments' }).click();
  await expect(page.getByText(/Pending/).first()).toBeVisible();
});

test('Secretary: confirms the online request from the Appointments page', async ({ page }) => {
  await uiLogin(page, 'healthworker', SEC);
  await page.goto('/appointments');
  await page.getByRole('group', { name: 'Appointment day' }).getByRole('button', { name: 'All appointments' }).click();
  await page.getByRole('button', { name: `Confirm appointment for ${WALKIN.fullName}` }).click();
  const row = page.getByRole('row').filter({ hasText: WALKIN.fullName });
  await expect(row.getByText('Confirmed')).toBeVisible();
  await expect(row.getByRole('link', { name: /Screening/ })).toHaveCount(0); // no clinical link for the front desk
});

test("Doctor: sees confirmed appointments (dashboard + list) and opens a Screening Session from one", async ({ page }) => {
  // A confirmed visit later today, if the clinic day still has a free slot (Today's Confirmed Patients).
  const sec = await api(SEC, 'healthworker');
  const reg = await sec.post('/api/patients', { data: { fullName: 'Tomas Today', dob: '1949-09-09', gender: 'male' } });
  const todayId = (await reg.json()).patient.id as string;
  const slots = (await (await sec.get(`/api/appointments/slots?date=${manilaDay(0)}`)).json()).slots as { start: string; available: boolean }[];
  const free = slots.find((s) => s.available && Date.parse(s.start) > Date.now());
  if (free) expect((await sec.post('/api/appointments', { data: { patientId: todayId, start: free.start, confirm: true } })).status()).toBe(201);
  await sec.dispose();

  await uiLogin(page, 'healthworker', DOC);
  await expect(page).toHaveURL(/\/dashboard$/);
  const today = page.getByRole('region', { name: "Today's Confirmed Patients" }).or(page.locator('section', { hasText: "Today's Confirmed Patients" })).first();
  await expect(today).toBeVisible();
  if (free) await expect(today.getByText('Tomas Today')).toBeVisible();
  await page.screenshot({ path: 'test-results/roles/evidence-doctor-dashboard.png', fullPage: true });

  await page.goto('/appointments');
  await page.getByRole('group', { name: 'Appointment day' }).getByRole('button', { name: 'All appointments' }).click();
  const row = page.getByRole('row').filter({ hasText: WALKIN.fullName });
  await expect(row).toBeVisible();
  await expect(page.getByRole('button', { name: /Confirm appointment|Mark as No-Show|Reschedule/ })).toHaveCount(0);
  await row.getByRole('link', { name: /Start screening/ }).click();
  await expect(page.getByRole('heading', { name: 'New screening' })).toBeVisible();
  await expect(page.getByText(WALKIN.fullName).first()).toBeVisible();
  await page.screenshot({ path: 'test-results/roles/evidence-screening-session-start.png', fullPage: true });
});

test('Unauthorized pages: Secretary, Doctor and Patient are kept out of what is not theirs', async ({ browser }) => {
  const secPage = await (await browser.newContext()).newPage();
  await uiLogin(secPage, 'healthworker', SEC);
  for (const path of ['/screenings', '/screenings/new', '/my-activity', '/reports', '/admin']) {
    await secPage.goto(path);
    await expect(secPage, path).not.toHaveURL(new RegExp(`${path.replace(/\//g, '\\/')}$`));
  }
  const apiRes = await secPage.request.get('/api/screenings');
  expect(apiRes.status()).toBe(403);

  const docPage = await (await browser.newContext()).newPage();
  await uiLogin(docPage, 'healthworker', DOC);
  await docPage.goto('/patients/new');
  await expect(docPage.getByRole('button', { name: 'Create Patient' })).toHaveCount(0);
  await docPage.goto('/appointments/book');
  await expect(docPage.getByRole('dialog', { name: /Book/ })).toHaveCount(0);
  expect((await docPage.request.post('/api/patients', { data: { fullName: 'X', dob: '1970-01-01', gender: 'male' } })).status()).toBe(403);

  const ptPage = await (await browser.newContext()).newPage();
  await uiLogin(ptPage, 'patient', { email: WALKIN.email, password: WALKIN.password });
  for (const path of ['/appointments', '/patients', '/screenings', '/admin']) {
    await ptPage.goto(path);
    await expect(ptPage, path).toHaveURL(/\/patient/);
  }
  expect((await ptPage.request.get('/api/screenings')).status()).toBe(403);
});

test('No-Show: Secretary marks a past visit; the patient sees it; Admin corrects it to a new time', async ({ page, browser }) => {
  // A confirmed visit, then moved into the past in the isolated test DB (the API refuses past bookings).
  const sec = await api(SEC, 'healthworker');
  const walkinId = (await (await sec.get(`/api/patients?q=${encodeURIComponent(WALKIN.fullName)}`)).json()).patients[0].id as string;
  const made = await sec.post('/api/appointments', { data: { patientId: walkinId, start: slotIso(manilaDay(9), '13:00'), confirm: true } });
  expect(made.status()).toBe(201);
  const apptId = (await made.json()).appointment.id as number;
  await sec.dispose();
  const past = slotIso(manilaDay(-1), '13:00');
  const d = db();
  d.prepare(`UPDATE appointments SET scheduled_at = ?, ends_at = ? WHERE id = ?`).run(past, new Date(Date.parse(past) + 3_600_000).toISOString(), apptId);
  d.close();

  await uiLogin(page, 'healthworker', SEC);
  await page.goto(`/appointments?day=${manilaDay(-1)}`);
  await page.getByRole('button', { name: `Mark as No-Show appointment for ${WALKIN.fullName}` }).click();
  const dialog = page.getByRole('dialog', { name: 'Mark this appointment as No-Show?' });
  await dialog.getByLabel('Note for the activity log (optional)').fill('Did not arrive (synthetic)');
  await dialog.getByRole('button', { name: 'Mark as No-Show' }).click();
  await expect(page.getByText(`${WALKIN.fullName}'s appointment was marked No-Show.`)).toBeVisible();
  await expect(page.getByRole('button', { name: `Correct No-Show for ${WALKIN.fullName}` })).toHaveCount(0); // Secretary cannot correct
  await page.screenshot({ path: 'test-results/roles/evidence-noshow-marked.png', fullPage: true });

  // The patient's history shows No-Show, with nothing to change it.
  const pt = await (await browser.newContext()).newPage();
  await uiLogin(pt, 'patient', { email: WALKIN.email, password: WALKIN.password });
  await pt.goto('/patient/appointments');
  await expect(pt.getByText('No-Show').first()).toBeVisible();
  await expect(pt.getByText('Did not arrive (synthetic)')).toHaveCount(0);
  await pt.screenshot({ path: 'test-results/roles/evidence-patient-history-noshow.png', fullPage: true });

  // Admin corrects it: new time + required reason.
  const adm = await (await browser.newContext()).newPage();
  await uiLogin(adm, 'admin', ADMIN);
  await adm.goto(`/appointments?day=${manilaDay(-1)}`);
  await adm.getByRole('button', { name: `Correct No-Show for ${WALKIN.fullName}` }).click();
  const fix = adm.getByRole('dialog', { name: 'Correct No-Show' });
  await fix.getByLabel('New appointment date').fill(manilaDay(10));
  await fix.getByRole('button', { name: '1:00 – 2:00 PM' }).click();
  const submit = fix.getByRole('button', { name: 'Correct to Confirmed' });
  await expect(submit).toBeDisabled();
  await fix.getByLabel('3 · Reason for the correction (required)').fill('Patient was seen; wrong row marked (synthetic)');
  await submit.click();
  await expect(adm.getByText(new RegExp(`${WALKIN.fullName}'s No-Show was corrected: Confirmed for`))).toBeVisible();
  await adm.screenshot({ path: 'test-results/roles/evidence-noshow-corrected.png', fullPage: true });
  const d2 = db();
  expect(d2.prepare(`SELECT status, scheduled_at FROM appointments WHERE id = ?`).get(apptId)).toEqual({ status: 'confirmed', scheduled_at: slotIso(manilaDay(10), '13:00') });
  expect((d2.prepare(`SELECT count(*) AS n FROM audit_logs WHERE action = 'appointment.no_show_corrected' AND entity_id = ?`).get(apptId) as { n: number }).n).toBe(1);
  d2.close();
});

test('Responsive: Secretary appointments and the patient portal fit a 390 px phone without sideways scrolling', async ({ browser }) => {
  const ctx = await browser.newContext({ viewport: { width: 390, height: 844 } });
  const page = await ctx.newPage();
  await uiLogin(page, 'healthworker', SEC);
  await page.goto('/appointments');
  await page.getByRole('group', { name: 'Appointment day' }).getByRole('button', { name: 'All appointments' }).click();
  await expect(page.getByText(WALKIN.fullName).first()).toBeVisible();
  const overflow = () => page.evaluate(() => document.documentElement.scrollWidth - window.innerWidth);
  expect(await overflow()).toBeLessThanOrEqual(1);
  await page.screenshot({ path: 'test-results/roles/evidence-mobile-secretary-appointments.png', fullPage: true });
  const pt = await (await browser.newContext({ viewport: { width: 390, height: 844 } })).newPage();
  await uiLogin(pt, 'patient', { email: WALKIN.email, password: WALKIN.password });
  await pt.goto('/patient/appointments');
  await expect(pt.getByText(/Confirmed|No-Show|Pending/).first()).toBeVisible();
  expect(await pt.evaluate(() => document.documentElement.scrollWidth - window.innerWidth)).toBeLessThanOrEqual(1);
  await pt.screenshot({ path: 'test-results/roles/evidence-mobile-patient-appointments.png', fullPage: true });
});
