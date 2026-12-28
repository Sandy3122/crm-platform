import { defineConfig, type Plugin } from 'vite';
import lingui from './lingui.config.ts';
import react from '@vitejs/plugin-react';
import tailwindcss from '@tailwindcss/vite';
import { VitePWA } from 'vite-plugin-pwa';
import { resolve } from 'node:path';
import { productionMessages } from './build/messages.ts';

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
    // production only: compiles every message at build time (the runtime has no ICU parser) and shortens the ids of t() calls
    productionMessages(resolve(import.meta.dirname, 'src')),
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
        // the tracking script (public/t) is for other websites: this app never needs it offline
        globIgnores: ['t/**'],
        navigateFallback: '/index.html',
        navigateFallbackDenylist: [/^\/v1\//, /^\/t\//, /^\/livez$/, /^\/readyz$/],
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
      // Google's return after "Sign in with Google" is a route of the API outside /v1
      '/oauth': { target: process.env.CRM_API_ORIGIN ?? 'http://localhost:3000', changeOrigin: true },
    },
  },
  build: {
    outDir: 'dist',
    sourcemap: 'hidden', // maps for our own debugging, not linked from the served files
    rolldownOptions: {
      output: {
        codeSplitting: {
          // Small modules (under 1.55 kB before compression: our own helpers and the icons) used by two or more screens
          // each had a file of their own, and every file costs its import and export lines. Together they are one file.
          // Measured (M12-15, gzip, size-limit): all JavaScript 577.8 -> 557.8 kB, entry file 137.9 -> 91.4 kB. The price:
          // the start page's real first load grows by about 7 kB (242.4 -> 249.8), the team page by about 10 kB. A higher
          // number lowers the total more and makes every first load bigger; a lower one does the reverse. Table: docs/build/TASKS-M12.md (M12-15).
          // M17 (all JavaScript at 700.37 of 700 kB): 1550 -> 1750 takes in three shared modules of 1.55 to 1.75 kB (ui/table,
          // radio-group, erasure-review) that were each a file of their own with an import line in every screen using them.
          // Measured (gzip, size-limit): all JavaScript 700.37 -> 696.68 kB, entry file 94.18 -> 94.11 kB; the shared
          // file loaded on the first visit grows by about 3.8 kB (125.0 -> 128.8). 1700: 698.06; 2000: 695.59 but +18 kB there.
          groups: [{ name: 'small', test: /apps\/web\/src\/|lucide-react/, minShareCount: 2, maxModuleSize: 1750 }],
        },
      },
    },
  },
});
