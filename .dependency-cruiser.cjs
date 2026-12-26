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
      name: 'disk-only-through-files-helper',
      severity: 'error',
      comment:
        'Stored files go through src/platform/files, the one files helper (M11-10). The only other disk users are the ' +
        'development-only secret store and dev mail file, both refused in production.',
      from: {
        path: '^src/',
        pathNot: ['^src/platform/files/', '^src/platform/secrets/index\\.ts$', '^src/app/dev-mail\\.ts$'],
      },
      to: { dependencyTypes: ['core'], path: '^(node:)?fs(/promises)?$' },
    },
    // A webhook address is reached only through src/platform/egress, which checks it (PADR-050, M12-12a). The global
    // `fetch` is not an import: test/outbound-boundary.test.ts covers it.
    {
      name: 'outbound-http-and-dns-only-in-egress',
      severity: 'error',
      from: { path: '^src/', pathNot: '^src/platform/egress/' },
      to: { dependencyTypes: ['core'], path: '^(node:)?(http|https|http2|dns(/promises)?|dgram)$' },
    },
    {
      name: 'outbound-tls-only-in-egress',
      severity: 'error',
      comment: 'The mail sender reads the system root certificates.',
      from: { path: '^src/', pathNot: ['^src/platform/egress/', '^src/platform/mail/smtp\\.ts$'] },
      to: { dependencyTypes: ['core'], path: '^(node:)?tls$' },
    },
    {
      name: 'outbound-net-only-in-egress',
      severity: 'error',
      comment: 'The rate limiter uses isIP.',
      from: { path: '^src/', pathNot: ['^src/platform/egress/', '^src/platform/http/rate-limit\\.ts$'] },
      to: { dependencyTypes: ['core'], path: '^(node:)?net$' },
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
      name: 'web-never-imports-ops',
      severity: 'error',
      comment: "The CRM's bundle never contains operator-console code (PADR-102 point 1).",
      from: { path: '^apps/web/' },
      to: { path: '^apps/ops/' },
    },
    {
      name: 'ops-never-imports-backend',
      severity: 'error',
      comment: 'The operator console talks to the server only over /ops/v1 (PADR-102 point 2).',
      from: { path: '^apps/ops/src/' },
      to: { path: '^src/' },
    },
    {
      name: 'ops-shares-only-the-web-ui-kit',
      severity: 'error',
      comment:
        "The console reuses the staff UI's primitives, patterns and helpers, never its screens, routes or API client " +
        '(M17-05). Its i18n is its own (apps/ops/src/lib/i18n.ts, through its Vite alias).',
      from: { path: '^apps/ops/src/' },
      to: { path: '^apps/web/', pathNot: '^apps/web/src/(components/(ui|patterns)|lib)/' },
    },
    {
      name: 'ops-never-reaches-web-internals',
      severity: 'error',
      comment:
        'The same line through indirect imports: nothing the console imports from the UI kit may lead on to the ' +
        "staff UI's API client, screens or routes (M17-05 review), so they never end up in the console's bundle.",
      from: { path: '^apps/ops/src/' },
      to: {
        path: '^apps/web/',
        pathNot: '^apps/web/src/(components/(ui|patterns)|lib)/',
        reachable: true,
      },
    },
    {
      name: 'backend-never-imports-ui',
      severity: 'error',
      from: { path: '^src/' },
      to: { path: '^apps/' },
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
    // tsconfig.boundaries.json adds the web app's '@/...' import path to the root settings
    tsConfig: { fileName: 'tsconfig.boundaries.json' },
    exclude: { path: '\\.test\\.ts$' },
  },
};
