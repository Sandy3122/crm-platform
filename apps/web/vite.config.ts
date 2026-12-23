import { defineConfig, type Plugin } from 'vite';
import lingui from './lingui.config.ts';
import react from '@vitejs/plugin-react';
import tailwindcss from '@tailwindcss/vite';
import { VitePWA } from 'vite-plugin-pwa';
import { resolve } from 'node:path';

// react-aria ships the words of its own controls (Dismiss, Clear search, ...) in 34 languages and bundles all of them.
// The app speaks the languages in lingui.config.ts only, and react-aria already falls back to English for one it has
// no words for (Hindi), so the other languages are empty modules here: about 10 kB gzipped off the bundle. A language
// added to lingui.config.ts that react-aria does have words for is kept automatically.
const ARIA_WORDS = /node_modules\/react-aria(?:-components)?\/dist\/.*\/intl\/(?:.*\/)?([a-z]{2,3})-[A-Z]{2}\.mjs$/;
const appLanguages = new Set(['en', ...(lingui.locales as string[])]);
const onlyOurAriaWords: Plugin = {
  name: 'only-our-aria-words',
  enforce: 'pre',
  transform(_code, id) {
    const language = ARIA_WORDS.exec(id)?.[1];
    return language && !appLanguages.has(language) ? { code: 'export default {};', map: null } : null;
  },
};

export default defineConfig({
  plugins: [
    onlyOurAriaWords,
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
    rolldownOptions: {
      output: {
        codeSplitting: {
          // Small modules (under 1.55 kB before compression: our own helpers, the icons) used by more than one screen
          // each had a file of their own, and every file costs its import and export lines. Together they are one file.
          // Measured (M12-15, gzip): all JavaScript 577.8 -> about 557.5 kB; the start page loads about 7 kB more (242.4
          // -> 249.8); the webhook page 1 kB more. It is a trade of first load for total size: raise the number and the total
          // falls more but every screen loads more. The entry file is smaller (138 -> 92 kB).
          groups: [{ name: 'small', test: /apps\/web\/src\/|lucide-react/, minShareCount: 2, maxModuleSize: 1550 }],
        },
      },
    },
  },
});
