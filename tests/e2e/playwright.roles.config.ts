import { defineConfig } from '@playwright/test';

/**
 * P8 role-separation browser suite (Secretary / Doctor / Patient / Admin).
 * Self-contained: builds the PWA and boots ONE isolated mock backend on :3110
 * (scripts/e2e-roles-server.mjs). No Pi, no real database, no email sent.
 *
 *   npx playwright test --config tests/e2e/playwright.roles.config.ts
 */
export default defineConfig({
  testDir: '.',
  testMatch: 'roles*.spec.ts',
  outputDir: 'test-results/roles',
  timeout: 90_000,
  expect: { timeout: 15_000 },
  workers: 1,
  reporter: [['list']],
  use: {
    baseURL: 'http://127.0.0.1:3110',
    trace: 'retain-on-failure',
    screenshot: 'only-on-failure',
  },
  projects: [{ name: 'chromium', use: { browserName: 'chromium' } }],
  webServer: {
    command: 'npm run build --workspace frontend && node scripts/e2e-roles-server.mjs',
    cwd: '../..',
    url: 'http://127.0.0.1:3110/api/health',
    reuseExistingServer: false,
    timeout: 300_000,
  },
});
