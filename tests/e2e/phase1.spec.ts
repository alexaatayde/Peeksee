import { expect, test } from '@playwright/test';
import fs from 'node:fs';
import path from 'node:path';

/**
 * Phase 1 viewport pass: landing, sign-in, sign-up, and the signed-in shell
 * at 1366x768, 1024x600 (touch), and 390x844. Screenshots are the deliverable;
 * the assertions guard the critical content of each page.
 */

const SHOTS_DIR = path.resolve(process.cwd(), 'docs', 'screenshots', 'phase1');
fs.mkdirSync(SHOTS_DIR, { recursive: true });

const VIEWPORTS = [
  { name: '1366x768', width: 1366, height: 768 },
  { name: '1024x600', width: 1024, height: 600 },
  { name: '390x844', width: 390, height: 844 },
];

const HEALTHWORKER = { email: 'hw@peeksee.local', password: 'dev-hw-password' };

test.describe('Phase 1 viewport pass', () => {
  for (const vp of VIEWPORTS) {
    test.describe(`viewport ${vp.name}`, () => {
      test.use({ viewport: { width: vp.width, height: vp.height } });

      test('landing page', async ({ page }) => {
        await page.goto('/');
        await expect(page.getByRole('heading', { name: /Early Cataract Screening/i })).toBeVisible();
        await expect(page.getByRole('link', { name: /Open portal/i })).toHaveCount(3);
        await page.screenshot({ path: path.join(SHOTS_DIR, `landing-${vp.name}.png`), fullPage: true });
      });

      test('sign-in page (healthworker portal)', async ({ page }) => {
        await page.goto('/login/healthworker');
        await expect(page.getByText('Healthworker Portal')).toBeVisible();
        await expect(page.getByRole('heading', { name: 'Welcome Back' })).toBeVisible();
        await page.screenshot({ path: path.join(SHOTS_DIR, `signin-${vp.name}.png`), fullPage: true });
      });

      test('sign-up page (patient registration)', async ({ page }) => {
        await page.goto('/register/patient');
        await expect(page.getByRole('heading', { name: 'Patient Registration' })).toBeVisible();
        await page.screenshot({ path: path.join(SHOTS_DIR, `signup-patient-${vp.name}.png`), fullPage: true });
      });

      test('signed-in shell (dashboard)', async ({ page }) => {
        await page.goto('/login/healthworker');
        await page.getByLabel(/Email address/).fill(HEALTHWORKER.email);
        await page.getByLabel(/^Password/).fill(HEALTHWORKER.password);
        await page.getByRole('button', { name: /Sign In/i }).click();
        await expect(page).toHaveURL(/\/dashboard/);

        // Shell chrome: nav, breadcrumb, profile card. Below md the sidebar is
        // a drawer (hamburger), matching the DESIGN.md mobile adaptation.
        if (vp.width >= 768) {
          await expect(page.locator('aside').getByAltText('Peeksee Logo')).toBeVisible();
          await expect(page.getByText('Patient Reports')).toBeVisible();
          await expect(page.getByText('Jean Grey, RN')).toBeVisible();
        } else {
          await expect(page.getByRole('button', { name: 'Open navigation' })).toBeVisible();
        }
        // Header utilities are live: bell opens the notifications panel.
        await page.getByRole('button', { name: /^Notifications/ }).click();
        await expect(page.getByRole('dialog', { name: 'Notifications' })).toBeVisible();
        await page.keyboard.press('Escape');
        // Camera card for operator roles.
        await expect(page.getByText('Camera Preview')).toBeVisible();
        await page.screenshot({ path: path.join(SHOTS_DIR, `shell-dashboard-${vp.name}.png`), fullPage: true });
      });

      test('route guard redirects anonymous users to sign-in', async ({ page }) => {
        await page.goto('/dashboard');
        await expect(page).toHaveURL(/\/login/);
      });
    });
  }
});
