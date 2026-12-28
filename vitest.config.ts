import { resolve } from 'node:path';
import { defineConfig } from 'vitest/config';
import { DB_HOST, DB_PORT, ROOT_DATABASE_URL } from './test/support/env.ts';
import { guardChildren } from './test/support/network-guard.ts';
import { loadLocalEnv } from './tools/env.ts';

loadLocalEnv(); // .env.local on developer machines; forked test workers inherit it
// no test process, and no Node process a test starts, may reach anything but this machine and the test PostgreSQL
const root = new URL(ROOT_DATABASE_URL);
guardChildren([`${DB_HOST}:${DB_PORT}`, `${root.hostname}:${root.port || 5432}`]);

// Database tests run on real PostgreSQL 18 (PADR-057 A2, PADR-069). Each test file gets its own
// database cloned from a migrated template, so files can run in parallel without sharing rows.
export default defineConfig({
  // The staff UI imports itself as `@/...` (its own Vite alias). This suite includes `apps/web/src/**/*.test.ts`,
  // so it has to resolve the app the same way the app does, or a unit test is red here and green in `apps/web`.
  // The operator console (apps/ops) imports its own code as `@ops/...`; its unit tests run here too.
  resolve: {
    alias: {
      '@': resolve(import.meta.dirname, 'apps/web/src'),
      '@ops': resolve(import.meta.dirname, 'apps/ops/src'),
    },
  },
  test: {
    include: [
      'src/**/*.test.ts',
      'test/**/*.test.ts',
      'apps/web/src/**/*.test.ts',
      'apps/ops/src/**/*.test.ts',
    ],
    globalSetup: ['test/support/global-setup.ts'],
    pool: 'forks',
    testTimeout: 30_000,
    hookTimeout: 120_000,
    reporters: ['default'],
  },
});
