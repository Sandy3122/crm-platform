// The operator console (PADR-102 point 1): its own app, its own address, its own bundle. It reuses the staff UI's design
// system without copying it: `@/` points at apps/web/src, so the shared primitives, patterns and tokens are imported as
// they are (their own `@/...` imports keep working). Ops's own code is `@ops/`. One file is replaced: `@/lib/i18n` is
// ops's own (its locales, its catalogues, its locale key), so a shared component never loads the CRM's catalogues.
// The direction is one way: apps/web never imports this app (dependency-cruiser) and its build is checked for ops code
// (build/check-web-bundle.ts). No service worker: nothing here is cached, API answers least of all.
import { resolve } from 'node:path';
import tailwindcss from '@tailwindcss/vite';
import react from '@vitejs/plugin-react';
import { defineConfig } from 'vite';

const web = resolve(import.meta.dirname, '../web/src');

// react-aria bundles the words of its own controls in 34 languages; the console speaks English and Arabic only
// (the same trim as apps/web/vite.config.ts)
const ARIA_WORDS = /node_modules\/react-aria(?:-components)?\/dist\/.*\/intl\/(?:.*\/)?([a-z]{2,3})-[A-Z]{2}\.mjs$/;
const LANGUAGES = new Set(['en', 'ar']);

export default defineConfig({
  plugins: [
    {
      name: 'only-our-aria-words',
      enforce: 'pre',
      transform(_code, id) {
        const language = ARIA_WORDS.exec(id)?.[1];
        return language && !LANGUAGES.has(language) ? { code: 'export default {};', map: null } : null;
      },
    },
    tailwindcss(),
    react(),
  ],
  resolve: {
    // the exact i18n entry first: it wins over the `@` prefix below
    alias: [
      { find: /^@\/lib\/i18n$/, replacement: resolve(import.meta.dirname, 'src/lib/i18n.ts') },
      { find: /^@ops\//, replacement: `${resolve(import.meta.dirname, 'src')}/` },
      { find: /^@\//, replacement: `${web}/` },
    ],
  },
  server: {
    port: 5180,
    proxy: {
      // the API on this machine; it answers /ops/v1 only for the ops address (CRM_API_ORIGIN as in apps/web)
      '/ops/v1': { target: process.env.CRM_API_ORIGIN ?? 'http://localhost:3000', changeOrigin: false },
    },
  },
  build: {
    outDir: 'dist',
    sourcemap: 'hidden',
  },
});
