import { defineConfig } from 'vitest/config';
import { loadLocalEnv } from './tools/env.ts';

loadLocalEnv(); // .env.local on developer machines; forked test workers inherit it

// Database tests run on real PostgreSQL 18 (PADR-057 A2, PADR-069). Each test file gets its own
// database cloned from a migrated template, so files can run in parallel without sharing rows.
export default defineConfig({
  test: {
    include: ['src/**/*.test.ts', 'test/**/*.test.ts', 'apps/web/src/**/*.test.ts'],
    globalSetup: ['test/support/global-setup.ts'],
    pool: 'forks',
    testTimeout: 30_000,
    hookTimeout: 120_000,
    reporters: ['default'],
  },
});
