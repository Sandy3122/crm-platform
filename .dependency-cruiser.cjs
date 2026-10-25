/**
 * Module boundaries (PADR-008, PADR-016, PADR-026, PADR-069). Checked in CI.
 * - Only src/platform/db may touch the database driver or the query builder: every statement
 *   runs inside the tenant-transaction helper or a named platform helper (PADR-003, PADR-068).
 * - The platform never imports feature modules; core never imports verticals.
 * - A module may use another module only through that module's index.ts (its public interface).
 */
module.exports = {
  forbidden: [
    {
      name: 'db-driver-only-in-platform-db',
      severity: 'error',
      comment: 'pg, pg-pool and kysely are private to src/platform/db (PADR-003, PADR-069).',
      from: { path: '^src/', pathNot: '^src/platform/db/' },
      to: { path: 'node_modules/(pg|pg-pool|pg-cursor|kysely)/' },
    },
    {
      name: 'platform-does-not-import-modules',
      severity: 'error',
      from: { path: '^src/platform/' },
      to: { path: '^src/(modules|verticals)/' },
    },
    {
      name: 'core-does-not-import-verticals',
      severity: 'error',
      comment: 'Dependencies point vertical -> core only (PADR-026).',
      from: { path: '^src/(platform|modules)/' },
      to: { path: '^src/verticals/' },
    },
    {
      name: 'modules-only-through-public-interface',
      severity: 'error',
      comment: "Another module's internals are off limits; use its index.ts (PADR-016).",
      from: { path: '^src/modules/([^/]+)/' },
      to: { path: '^src/modules/([^/]+)/.+', pathNot: ['^src/modules/$1/', '^src/modules/[^/]+/index\\.ts$'] },
    },
    {
      name: 'ui-never-imports-backend',
      severity: 'error',
      comment: 'The web app may only import generated API types from the backend (PADR-070).',
      from: { path: '^apps/web/src/' },
      to: { path: '^src/', pathNot: '^src/platform/http/api-types\\.gen\\.ts$' },
    },
    {
      name: 'backend-never-imports-ui',
      severity: 'error',
      from: { path: '^src/' },
      to: { path: '^apps/' },
    },
    {
      name: 'no-process-env-in-client',
      severity: 'error',
      comment: 'Client code uses import.meta.env through src/config.ts only.',
      from: { path: '^apps/web/src/', pathNot: '^apps/web/src/config\\.ts$' },
      to: { dependencyTypes: ['type-only'] },
    },
    {
      name: 'no-unresolvable',
      severity: 'error',
      from: {},
      to: { couldNotResolve: true },
    },
    {
      name: 'no-circular',
      severity: 'error',
      from: {},
      to: { circular: true },
    },
  ],
  options: {
    doNotFollow: { path: 'node_modules' },
    tsPreCompilationDeps: true,
    tsConfig: { fileName: 'tsconfig.json' },
    exclude: { path: '\\.test\\.ts$' },
  },
};
