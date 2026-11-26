import { expect, test } from '@playwright/test';

/** Logo verification: the shared Logo component must render the official
 *  wordmark SVG (docs/assets/peeksee_logo (2).svg, 2359×501) at the right
 *  sizes in the landing and sign-in headers; the signed-in clinic portal
 *  uses the SuperAdmin portal's header logo. */
const NATURAL_W = 2359;
const NATURAL_H = 501;

test('logo renders everywhere at proper size', async ({ page }) => {
  await page.setViewportSize({ width: 1366, height: 768 });

  // Landing header logo (sm:h-[36.4px]).
  await page.goto('/');
  const landingLogo = page.locator('header img[alt="Peeksee Logo"]').first();
  await expect(landingLogo).toBeVisible();
  await expect(landingLogo).toHaveJSProperty('naturalWidth', NATURAL_W);
  const landingBox = await landingLogo.boundingBox();
  expect(Math.round(landingBox!.height)).toBe(36);
  expect(Math.round((landingBox!.width / landingBox!.height) * 100)).toBe(Math.round((NATURAL_W / NATURAL_H) * 100)); // aspect ratio preserved

  // Portal header logo — same shared header, same size and left edge as the landing page.
  await page.goto('/login/healthworker');
  const authHeaderLogo = page.locator('header img[alt="Peeksee Logo"]').first();
  await expect(authHeaderLogo).toBeVisible();
  await expect(authHeaderLogo).toHaveJSProperty('naturalWidth', NATURAL_W);
  const authBox = await authHeaderLogo.boundingBox();
  expect(Math.round(authBox!.height)).toBe(36);
  expect(Math.round(authBox!.x)).toBe(Math.round(landingBox!.x));

  // Clinic portal header logo after signing in: the same logo and size as
  // the SuperAdmin portal header (28px tall).
  await page.getByLabel(/Email address/).fill('hw@peeksee.local');
  await page.getByLabel(/^Password/).fill('dev-hw-password');
  await page.getByRole('button', { name: /Sign In/i }).click();
  await page.waitForURL(/dashboard/);
  await page.goto('/dashboard');
  const shellLogo = page.locator('header img[alt="Peeksee"]').first();
  await expect(shellLogo).toBeVisible();
  const shellBox = await shellLogo.boundingBox();
  expect(Math.round(shellBox!.height)).toBe(28);
});
