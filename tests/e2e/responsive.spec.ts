import { expect, test, type Page } from '@playwright/test';
import fs from 'node:fs';
import path from 'node:path';

/**
 * Increment 4 responsive audit: the seven locked target viewports across the
 * key screens, plus a touch-target spot check on the 1024×600 layout.
 * Screenshots land in docs/screenshots/phase4/.
 */

const SHOTS_DIR = path.resolve(process.cwd(), 'docs', 'screenshots', 'phase4');
fs.mkdirSync(SHOTS_DIR, { recursive: true });

const VIEWPORTS = [
  { name: '1920x1080', width: 1920, height: 1080 },
  { name: '1440x900', width: 1440, height: 900 },
  { name: '1366x768', width: 1366, height: 768 },
  { name: '1024x768', width: 1024, height: 768 },
  { name: '1024x600', width: 1024, height: 600 },
  { name: '768x1024', width: 768, height: 1024 },
  { name: '390x844', width: 390, height: 844 },
];

const HEALTHWORKER = { email: 'hw@peeksee.local', password: 'dev-hw-password' };

async function login(page: Page) {
  await page.goto('/login/healthworker');
  await page.getByLabel(/Email address/).fill(HEALTHWORKER.email);
  await page.getByLabel(/^Password/).fill(HEALTHWORKER.password);
  await page.getByRole('button', { name: /Sign In/i }).click();
  await expect(page).toHaveURL(/dashboard/);
}

for (const vp of VIEWPORTS) {
  test.describe(`viewport ${vp.name}`, () => {
    test.use({ viewport: { width: vp.width, height: vp.height } });

    test('key screens render without horizontal overflow', async ({ page }) => {
      await login(page);
      for (const [route, name] of [
        ['/dashboard', 'dashboard'],
        ['/patients', 'patients'],
        ['/settings', 'settings'],
        ['/activity-logs', 'activity-logs'],
      ] as const) {
        await page.goto(route);
        await expect(page.locator('main').first()).toBeVisible();
        const overflow = await page.evaluate(() => document.documentElement.scrollWidth - document.documentElement.clientWidth);
        expect(overflow, `${route} overflows by ${overflow}px`).toBeLessThanOrEqual(1);
        await page.screenshot({ path: path.join(SHOTS_DIR, `${name}-${vp.name}.png`), fullPage: false });
      }
    });
  });
}

test('touch targets are at least 44px on the 1024x600 layout', async ({ page }) => {
  await page.setViewportSize({ width: 1024, height: 600 });
  await login(page);
  await page.goto('/patients');

  // The New Patient primary action + a nav item + a row action button.
  const targets = [
    page.getByRole('link', { name: /New Patient/i }),
    page.getByRole('link', { name: 'Patient Reports' }),
    page.getByRole('button', { name: 'View Patient Record' }).first(),
  ];
  for (const target of targets) {
    await expect(target).toBeVisible();
    const box = await target.boundingBox();
    expect(box).not.toBeNull();
    expect(box!.height, 'touch target height').toBeGreaterThanOrEqual(44);
  }

  // The sign-in button on the auth screen (fresh context — the portal guard
  // bounces a signed-in user away from /login).
  const fresh = await page.context().browser()!.newContext({ viewport: { width: 1024, height: 600 } });
  const authPage = await fresh.newPage();
  await authPage.goto('/login/healthworker');
  const signIn = authPage.getByRole('button', { name: /Sign In/i });
  const box = await signIn.boundingBox();
  expect(box!.height).toBeGreaterThanOrEqual(44);
  await fresh.close();
});
