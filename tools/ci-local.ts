// Run the CI gates locally, in the same order as .github/workflows/ci.yml, against the local
// PostgreSQL 18 (tools/local-postgres.sh). GitHub-only scanners (gitleaks, CodeQL, oasdiff) run in CI.
import { spawnSync } from 'node:child_process';
import { existsSync } from 'node:fs';
import { loadLocalEnv } from './env.ts';

loadLocalEnv();

const startedAt = new Date().toISOString(); // PostgreSQL log lines older than this run are not scanned
const steps: [string, string][] = [
  ['lint', 'npm run lint'],
  ['types', 'npm run typecheck'],
  ['boundaries', 'npm run boundaries'],
  ['repo rules', 'npm run check:repo'],
  [
    'knowledge index current',
    'node tools/knowledge/build-index.ts && git diff --exit-code docs/architecture',
  ],
  ['dependency audit', 'npm run security:audit'],
  [
    'migrations + catalog (from empty: the test template)',
    'NODE_ENV=development node tools/db/bootstrap.ts && node tools/db/migrate.ts migrate && node tools/db/migrate.ts watch --once && node tools/checks/db-catalog.ts',
  ],
  ['isolation suite, proofs, tests', 'npx vitest run'],
];
// The browser gate (Playwright) runs only at a milestone close (owner, 2026-12-21: "we need to run only at the end of
// milestone"): `npm run ci -- --browser`, or the dispatched GitHub run. A task's `npm run ci` builds and measures the
// bundle but runs no browser tests.
const withBrowser = process.argv.includes('--browser');
if (existsSync('apps/web/playwright.config.ts')) {
  steps.push(
    ['web build', 'npm run --workspace apps/web build'],
    ['web bundle budget', 'npx --workspace apps/web size-limit'],
    ['web bundle holds no ops code', 'node apps/ops/build/check-web-bundle.ts apps/web/dist'],
  );
  if (withBrowser)
    steps.push([
      'web a11y, contrast, keyboard, network, rtl (milestone close only)',
      'PLAYWRIGHT_CHROMIUM_PATH=${PLAYWRIGHT_CHROMIUM_PATH:-} npx --workspace apps/web playwright test --grep-invert screenshots --workers=2',
    ]);
  else console.log('browser gate skipped: it runs only at a milestone close (npm run ci -- --browser)');
}
if (existsSync('apps/ops/package.json'))
  steps.push(
    ['ops console build', 'npm run --workspace apps/ops build'],
    ['ops console bundle budget', 'npx --workspace apps/ops size-limit'],
  );
if (existsSync('tools/checks/privacy-scan.ts'))
  steps.push([
    'telemetry privacy test',
    `sh tools/ci/capture-pg-log.sh ${startedAt} && PRIVACY_SCAN_REQUIRE=$([ -s test-output/telemetry/postgres.log ] && echo postgres) npm run privacy:scan`,
  ]);
if (existsSync('api/openapi.yaml')) steps.push(['OpenAPI lint', 'npm run api:lint']);

const env = {
  ...process.env,
  ROOT_DATABASE_URL:
    process.env.ROOT_DATABASE_URL ?? 'postgres://postgres@localhost:54318/postgres?host=/tmp',
  DATABASE_URL: process.env.DATABASE_URL ?? 'postgres://crm_owner@localhost:54318/crm_dev?host=/tmp',
  SHADOW_DATABASE_URL:
    process.env.SHADOW_DATABASE_URL ?? 'postgres://crm_owner@localhost:54318/crm_shadow?host=/tmp',
};
const results: [string, boolean, number][] = [];
for (const [name, cmd] of steps) {
  const t0 = Date.now();
  const r = spawnSync(cmd, { shell: true, stdio: 'inherit', env });
  results.push([name, r.status === 0, Date.now() - t0]);
}
console.log('\nlocal CI summary');
for (const [name, ok, ms] of results)
  console.log(`${ok ? 'PASS' : 'FAIL'}  ${name}  (${(ms / 1000).toFixed(1)} s)`);
process.exitCode = results.every(([, ok]) => ok) ? 0 : 1;
