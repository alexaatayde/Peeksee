/// <reference types="vitest/config" />
import { fileURLToPath } from 'node:url';
import { defineConfig, loadEnv } from 'vite';
import react from '@vitejs/plugin-react';
import { VitePWA } from 'vite-plugin-pwa';
import { BACKEND_URL_ENV, buildDevProxy, resolveBackendTarget } from './devProxy';

export default defineConfig(({ command, mode }) => {
  // PEEKSEE_BACKEND_URL from the shell or frontend/.env.local (git-ignored).
  // Unset = the local backend (default). See devProxy.ts.
  const envDir = fileURLToPath(new URL('.', import.meta.url));
  const backend = resolveBackendTarget({ ...loadEnv(mode, envDir, ''), ...process.env });
  const devServer = command === 'serve' && mode !== 'test' && !process.env.VITEST;
  if (devServer) {
    console.log(
      backend.remote
        ? `[peeksee] ${BACKEND_URL_ENV}: /api + /socket.io → ${backend.api} (remote unit; its database, camera and GPIO are used)`
        : `[peeksee] /api → ${backend.api}, /socket.io → ${backend.socket} (local backend; set ${BACKEND_URL_ENV} to use a remote unit)`,
    );
  }
  return {
    // Which backend this dev server proxies to, for the developer-facing mode
    // line and the "Raspberry Pi disconnected" state (lib/devBackend.ts).
    // null in builds and tests: the production app is served by the unit itself.
    define: {
      __PEEKSEE_DEV_BACKEND__: JSON.stringify(devServer ? { remote: backend.remote, target: backend.api } : null),
    },
    plugins: [
      react(),
      VitePWA({
        // Prompt-based update flow: the app shows a "Reload now" banner when a
        // new build is waiting (see main.tsx / AppShell).
        registerType: 'prompt',
        includeAssets: ['logo_peeksee.svg'],
        manifest: {
          name: 'Peeksee Eye AI',
          short_name: 'Peeksee',
          description: 'AI-assisted preliminary cataract screening for Rural Health Units',
          theme_color: '#185699',
          background_color: '#edf3f9',
          display: 'standalone',
          start_url: '/',
          icons: [
            { src: 'logo_peeksee.svg', sizes: 'any', type: 'image/svg+xml', purpose: 'any' },
          ],
        },
        workbox: {
          // Increment 4 strategy:
          //  - app shell: cache-first (precacheAndRoute)
          //  - view-only API GETs: network-first with cached fallback (offline
          //    record viewing), bounded by an expiration plugin
          //  - everything else (auth, writes, camera, PDFs, print): network-only
          navigateFallback: '/index.html',
          // API navigations (e.g. opening a report PDF in a new tab) must never
          // be SPA-fallbacked — they go straight to the network.
          navigateFallbackDenylist: [/^\/api\//],
          runtimeCaching: [
            {
              urlPattern: /^https?:\/\/[^/]+\/api\/meta$/,
              handler: 'NetworkFirst',
              options: { cacheName: 'api-meta', expiration: { maxEntries: 2, maxAgeSeconds: 60 * 60 } },
            },
            {
              urlPattern: /^https?:\/\/[^/]+\/api\/patients(\/\d+)?(\?.*)?$/,
              handler: 'NetworkFirst',
              options: { cacheName: 'api-patients', expiration: { maxEntries: 60, maxAgeSeconds: 24 * 60 * 60 } },
            },
            {
              urlPattern: /^https?:\/\/[^/]+\/api\/screenings\/\d+$/,
              handler: 'NetworkFirst',
              options: { cacheName: 'api-screenings', expiration: { maxEntries: 40, maxAgeSeconds: 24 * 60 * 60 } },
            },
            {
              urlPattern: /^https?:\/\/[^/]+\/api\/.*$/,
              handler: 'NetworkOnly',
            },
          ],
        },
      }),
    ],
    server: {
      port: 5173,
      proxy: buildDevProxy(backend),
    },
    test: {
      environment: 'jsdom',
      globals: true,
      setupFiles: ['src/test/setup.ts'],
      css: false,
    },
  };
});
