import { defineConfig } from 'vite';
import react from '@vitejs/plugin-react';
import tailwindcss from '@tailwindcss/vite';
import { VitePWA } from 'vite-plugin-pwa';
import { resolve } from 'node:path';

export default defineConfig({
  plugins: [
    tailwindcss(),
    react(),
    // Static files only (PADR-070 §7): the precache is the build output; there is no runtime caching, so API
    // answers are never stored, and navigations to /v1 or the health routes are never served from the cache.
    VitePWA({
      registerType: 'prompt', // the new worker waits for SKIP_WAITING, sent when the person presses Reload
      injectRegister: false,
      manifest: false,
      workbox: {
        globPatterns: ['**/*.{js,css,html,woff2,svg}'],
        navigateFallback: '/index.html',
        navigateFallbackDenylist: [/^\/v1\//, /^\/livez$/, /^\/readyz$/],
        runtimeCaching: [],
        cleanupOutdatedCaches: true,
        sourcemap: false,
      },
    }),
  ],
  resolve: {
    alias: {
      '@': resolve(import.meta.dirname, 'src'),
    },
  },
  server: {
    proxy: {
      '/v1': {
        // the API on this machine; set CRM_API_ORIGIN when port 3000 is taken (npm run start:api uses CRM_HTTP_PORT)
        target: process.env.CRM_API_ORIGIN ?? 'http://localhost:3000',
        changeOrigin: true,
      },
    },
  },
  build: {
    outDir: 'dist',
    sourcemap: 'hidden', // maps for our own debugging, not linked from the served files
  },
});
