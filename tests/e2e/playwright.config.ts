import { defineConfig } from '@playwright/test';

/**
 * Phase 1 viewport checks. Expects the dev stack to be running:
 *   backend  : npm run dev:backend   (http://localhost:3000, mock modes, seeded dev users)
 *   frontend : npm run dev:frontend  (http://localhost:5173, proxies /api)
 * Screenshots land in docs/screenshots/phase1/.
 */
export default defineConfig({
  testDir: '.',
  outputDir: 'test-results',
  timeout: 60_000,
  // The phase3 spec needs its own isolated server farm (playwright.ci.config.ts).
  testIgnore: ['phase3*.spec.ts', 'offline-reload*.spec.ts', 'superadmin-portal*.spec.ts'],
  use: {
    baseURL: 'http://localhost:5173',
  },
  projects: [{ name: 'chromium', use: { browserName: 'chromium' } }],
});
