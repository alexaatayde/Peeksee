/// <reference types="vitest/config" />
import { defineConfig } from 'vite';
import react from '@vitejs/plugin-react';
import { VitePWA } from 'vite-plugin-pwa';

export default defineConfig({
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
    proxy: {
      '/api': {
        target: 'http://localhost:3000',
        changeOrigin: false,
      },
      '/socket.io': {
        target: 'http://127.0.0.1:3000',
        ws: true,
        changeOrigin: false,
      },
    },
  },
  test: {
    environment: 'jsdom',
    globals: true,
    setupFiles: ['src/test/setup.ts'],
    css: false,
  },
});
