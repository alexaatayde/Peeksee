import AxeBuilder from '@axe-core/playwright';
import { expect, test, type Page } from '@playwright/test';

/**
 * Increment 4 accessibility audit: axe-core runs on the key screens. The
 * gate is: no critical or serious violations (moderate/minor are recorded in
 * the final report rather than blocking, since the Stitch design was
 * preserved 1:1).
 */

const HEALTHWORKER = { email: 'hw@peeksee.local', password: 'dev-hw-password' };

async function login(page: Page) {
  await page.goto('/login/healthworker');
  await page.getByLabel(/Email address/).fill(HEALTHWORKER.email);
  await page.getByLabel(/^Password/).fill(HEALTHWORKER.password);
  await page.getByRole('button', { name: /Sign In/i }).click();
  await expect(page).toHaveURL(/dashboard/);
}

async function expectNoSeriousViolations(page: Page, name: string) {
  const results = await new AxeBuilder({ page }).analyze();
  const serious = results.violations.filter((v) => v.impact === 'critical' || v.impact === 'serious');
  console.log(`[a11y:${name}] violations: ${results.violations.length} (serious: ${serious.length})`, serious.map((v) => v.id).join(','));
  expect(serious, `serious a11y violations on ${name}: ${serious.map((v) => `${v.id}: ${v.help}`).join(' | ')}`).toEqual([]);
}

test('landing page has no critical/serious violations', async ({ page }) => {
  await page.goto('/');
  await expectNoSeriousViolations(page, 'landing');
});

test('sign-in page has no critical/serious violations', async ({ page }) => {
  await page.goto('/login/healthworker');
  await expectNoSeriousViolations(page, 'sign-in');
});

test('dashboard has no critical/serious violations', async ({ page }) => {
  await login(page);
  await page.goto('/dashboard');
  await expectNoSeriousViolations(page, 'dashboard');
});

test('patients directory has no critical/serious violations', async ({ page }) => {
  await login(page);
  await page.goto('/patients');
  await expectNoSeriousViolations(page, 'patients');
});

test('settings has no critical/serious violations', async ({ page }) => {
  await login(page);
  await page.goto('/settings');
  await expectNoSeriousViolations(page, 'settings');
});

test('activity logs has no critical/serious violations', async ({ page }) => {
  await login(page);
  await page.goto('/activity-logs');
  await expectNoSeriousViolations(page, 'activity-logs');
});
