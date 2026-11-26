import { defineConfig } from '@playwright/test';

/**
 * CI-mode config (Increment 3 exit criterion: "Passes in CI mode").
 * Self-contained: builds the PWA and boots four isolated mock backend
 * instances (scripts/e2e-servers.mjs) — no dev stack, no Python sidecar,
 * no hardware. Runs only the phase3 integration spec.
 *
 *   npm run test:e2e:ci
 */
export default defineConfig({
  testDir: '.',
  testMatch: '{phase3,offline-reload,superadmin-portal}*.spec.ts',
  outputDir: 'test-results',
  timeout: 120_000,
  expect: { timeout: 15_000 },
  use: {
    baseURL: 'http://127.0.0.1:3100',
  },
  projects: [{ name: 'chromium', use: { browserName: 'chromium' } }],
  webServer: {
    command: 'npm run build --workspace frontend && node scripts/e2e-servers.mjs',
    cwd: '../..', // project root (npm workspaces resolve there)
    url: 'http://127.0.0.1:3100/api/health',
    reuseExistingServer: false,
    timeout: 300_000,
  },
});
