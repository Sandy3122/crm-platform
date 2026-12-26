// The console's unit tests on their own, without the database the root suite prepares. The root vitest.config.ts runs
// the same files in CI (its include lists apps/ops/src).
import { resolve } from 'node:path';
import { defineConfig } from 'vitest/config';

export default defineConfig({
  resolve: { alias: { '@ops': resolve(import.meta.dirname, 'src') } },
  test: { include: ['src/**/*.test.ts'], pool: 'forks' },
});
