/// <reference types="vitest/config" />
import { defineConfig } from 'vite';
import react from '@vitejs/plugin-react';
import { VitePWA } from 'vite-plugin-pwa';

export default defineConfig({
  plugins: [
    react(),
    VitePWA({
      registerType: 'autoUpdate',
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
        // Offline strategy is refined in Phase 6 (sync + encrypted cache);
        // baseline: precache the shell, let API calls stay network-only.
        navigateFallback: '/index.html',
        runtimeCaching: [
          {
            urlPattern: /^https?:\/\/[^/]+\/api\/(?!camera\/preview).*/,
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
    },
  },
  test: {
    environment: 'jsdom',
    globals: true,
    setupFiles: ['src/test/setup.ts'],
    css: false,
  },
});
