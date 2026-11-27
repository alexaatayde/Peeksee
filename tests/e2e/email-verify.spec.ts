import { expect, test, type APIRequestContext } from '@playwright/test';

/**
 * Patient email verification flow (Increment 4 follow-up), dev stack with
 * EMAIL_MODE=mock: registration sends the verification email (mock outbox),
 * unverified sign-in shows the exact message, Resend issues a fresh link
 * that supersedes the old one, and the one-time link verifies the account.
 */

const SUPERADMIN = { email: 'superadmin@peeksee.local', password: 'superadmin-dev-password' };

const SENT_MESSAGE = 'Verification email sent. Please check your email to verify your PeekSee account.';
const UNVERIFIED_MESSAGE = 'Please verify your email address before accessing your account.';

async function fetchLatestToken(request: APIRequestContext, email: string): Promise<string> {
  await request.post('/api/auth/admin/login', { data: SUPERADMIN });
  const res = await request.get(`/api/emails/outbox?email=${encodeURIComponent(email)}`);
  expect(res.status()).toBe(200);
  const messages = ((await res.json()) as { messages: { body: string }[] }).messages;
  return messages[0].body.match(/verify-email\?token=([A-Za-z0-9_-]+)/)?.[1] ?? '';
}

test('registration → unverified sign-in message → resend → verify → approval stage', async ({ page, context, request }) => {
  test.setTimeout(90_000);
  const email = `verify-e2e-${Date.now() % 100000}@peeksee.local`;

  /* ---- 1. Register: verification email sent. ---- */
  await page.goto('/register/patient');
  await page.getByLabel(/Full Name/).fill('Verify E2E');
  await page.getByLabel(/Date of Birth/).fill('1970-04-04');
  await page.getByLabel(/Gender/).selectOption('male');
  await page.getByLabel(/Email/).fill(email);
  await page.getByLabel(/^Password/).fill('verify-pass-123');
  await page.getByLabel(/^Confirm Password/).fill('verify-pass-123');
  await page.getByRole('button', { name: 'Register Patient' }).click();
  await expect(page.getByText(SENT_MESSAGE)).toBeVisible();
  await expect(page.getByRole('button', { name: /Resend Verification Email/i })).toBeVisible();

  /* ---- 2. Unverified sign-in shows the exact message, no session. ---- */
  await page.goto('/login/patient');
  await page.getByLabel(/Email address/).fill(email);
  await page.getByLabel(/^Password/).fill('verify-pass-123');
  await page.getByRole('button', { name: /Sign In/i }).click();
  await expect(page.getByRole('alert')).toContainText(UNVERIFIED_MESSAGE);
  await expect(page).toHaveURL(/login\/patient/);

  /* ---- 3. Resend issues a fresh link that supersedes the first one. ---- */
  const firstToken = await fetchLatestToken(request, email);
  expect(firstToken.length).toBeGreaterThan(20);
  const resend = await context.request.post('/api/auth/patient/resend-verification', { data: { email } });
  expect(resend.status()).toBe(200);
  expect(((await resend.json()) as { message: string }).message).toBe(SENT_MESSAGE);
  const newToken = await fetchLatestToken(request, email);
  expect(newToken).not.toBe(firstToken);
  // The first token is dead: the resend replaced it.
  const stale = await context.request.post('/api/auth/patient/verify-email', { data: { token: firstToken } });
  expect(stale.status()).toBe(400);

  /* ---- 4. Complete verification with the fresh one-time link. ---- */
  await page.goto(`/verify-email?token=${newToken}`);
  await expect(page.getByText('Email verified')).toBeVisible();
  // Single-use: replaying it fails.
  const replay = await context.request.post('/api/auth/patient/verify-email', { data: { token: newToken } });
  expect(replay.status()).toBe(400);

  /* ---- 5. Sign-in now proceeds to the approval stage (Patient ID). ---- */
  await page.goto('/login/patient');
  await page.getByLabel(/Email address/).fill(email);
  await page.getByLabel(/^Password/).fill('verify-pass-123');
  await page.getByRole('button', { name: /Sign In/i }).click();
  await expect(page.getByRole('alert')).toContainText('Account is pending approval and cannot sign in yet');
});
