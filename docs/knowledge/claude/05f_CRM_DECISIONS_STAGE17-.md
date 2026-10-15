# CRM Architecture Decisions — Stage 17 onward (PADR-069 onward)

> Structure note (2026-10-16, Stage 17, explicit change, not silent). Stage 17 decisions are recorded in this new file instead of appending to `claude/05e_CRM_DECISIONS_STAGE15-16.md`, because the project tool replaces whole documents and 05e is large. Precedence: 05f > 05e > Part 2 > 05a–05d. The index `claude/05_CRM_DECISIONS_INDEX.md` lists this file.

---

## 1. Stage 17 context check (2026-10-16)

Owner answers:
- Q-054 code repository: not created yet. Build in a local git repository in the Stage 17 workspace; the owner creates the private repository and connects GitHub in claude.ai later, then the history is pushed and CI runs on GitHub.
- AWS accounts: not created. Only proof list (a) runs in Stage 17.
- Clinic inputs (Q-042, Q-043, Q-046 agreement, Q-049, Q-051, Ledsak sample): owner fact — "I have all the access and all the required data; we can use it whenever it is needed." Each is collected at the milestone that needs it. Rule kept: no real patient data in any development or test environment; for the Ledsak mapping only column headers or a file with made-up rows.
- Q-053: mentor recommendation accepted — country packs for India and the UAE at launch; other countries operator-activated with a generic pack reviewed at onboarding.
- Q-052: later (before the billing milestone).

Workspace facts verified (2026-10-16): no GitHub account linked to the session; Docker Hub, Quay, the PostgreSQL apt repository, nodejs.org and GitHub release downloads are blocked from the workspace; the npm registry works. PostgreSQL 18.4 runs locally from the npm-packaged server binaries (`@embedded-postgres/linux-x64` 18.4.0-beta.17; the "beta" is the wrapper's version) with pg_trgm 1.6, unaccent 1.1, btree_gin 1.3 and btree_gist 1.8, cluster locale libc `en_US.UTF-8`. CI on GitHub uses the official `postgres:18` service image. Keycloak cannot run in the workspace; identity tests use a local test issuer and Keycloak runs as a CI service.

---

## 2. PADR-069 — Stack choices inside PADR-068, and the work-queue implementation

Status: RECORDED 2026-10-16 (mentor decision within the scope PADR-068 delegated to Stage 17 — "framework and library choices are made in Stage 17 against the recorded rules"). On the Stage 17 owner-decision list for confirmation.

Decision:
1. **Runtime**: Node.js 24 LTS now; the production image moves to Node.js 26 when it enters Active LTS (scheduled 2026-10-28). CI runs both until then. `engines.node >= 24`. (The Stage 17 workspace only has Node.js 22.22; code avoids anything newer than 22 needs until CI runs.)
2. **Language**: TypeScript 6.0.x, `strict` plus `noUncheckedIndexedAccess`, compiled by `tsc` to JavaScript for images. TypeScript 7.0 is not used yet: it ships without the programmatic compiler API that lint and analysis tools need (expected in 7.1). Move to 7.x when the tools in use support it.
3. **HTTP framework**: Fastify 5. Request and response validation come from the OpenAPI schemas at runtime (PADR-068 trade-off); hooks carry the per-request pipeline (authentication → Membership check → tenant transaction → idempotency → handler).
4. **Contract tooling (contract first, PADR-013)**: OpenAPI 3.1 source files in `api/` are the source of truth; Redocly CLI lints and bundles them; `openapi-typescript` generates server and client types; routes are bound from the bundled document with their schemas; `oasdiff` checks breaking changes in CI against the last published version; the React client uses `openapi-fetch`.
5. **Data access**: `pg` (node-postgres 8) with Kysely 0.29 (SQL-first, typed; raw `sql` for anything complex). The pool and the Kysely instance are private to `platform/db`. The only ways to run SQL are the helpers `withTenant` (BEGIN → `set_config('app.tenant_id', $1, true)` → work → COMMIT), the dispatcher's discovery helper (crm_dispatcher role) and narrow platform helpers for non-tenant tables. A CI rule forbids importing `pg`, the pool or the Kysely constructor anywhere else. Database types are generated from the migrated schema (`kysely-codegen`) and checked in CI.
6. **Migrations**: graphile-migrate 1.4 — plain SQL files, committed migrations protected by hashes, `--! no-transaction` for single statements such as `CREATE INDEX CONCURRENTLY`, a shadow database in CI. Run by the migration (owner) role before the rolling deploy (PADR-025). The isolation and grant checks run after every migration in CI.
7. **Tests**: Vitest 5. Database tests run on real PostgreSQL 18 (never a mock); each test file gets its own database cloned from a migrated template. Proof code stays as regression tests (claude/14 §1.3).
8. **Lint, format, boundaries**: Biome 2 (lint and format) and dependency-cruiser 18 (module boundaries: no cross-module internals, no core-to-vertical imports, database access only through `platform/db`), plus repository checks for SQL (plain `SET` of the tenant setting banned; RLS, FORCE and the standard policy on every `tenant_id` table; grants).
9. **Logging**: pino 10 behind the platform logger: event codes instead of free-text messages, allow-listed field names, central redaction.
10. **Identity**: `openid-client` 6 and `jose` 6 against Keycloak (OpenID Connect); no custom authentication code (PADR-068).
11. **Work queue (PADR-049)**: the platform's own dispatcher over the tenant-scoped work table, decided by the spike below. No job library.
12. **Package manager**: npm; workspaces when the frontend package is added. The frontend build tool is chosen at the first UI milestone.

Spike (2026-10-16, `spikes/work-queue/` in the repository; PostgreSQL 18.4; synthetic data):
| Property | Own dispatcher | pg-boss 12.38 |
|---|---|---|
| Tenant-scoped work rows under RLS; dispatcher sees IDs and claim columns only; completion under the app role inside the tenant transaction | pass | fail — no tenant column, no RLS; one runtime role reads and settles every tenant's jobs |
| Fairness: new tenant behind 10,000 items of one tenant and 100 other tenants with backlog | pass (~0.27 s) | fail (not served in 5 s): per-group caps over FIFO order |
| Fairness, two tenants only (control) | — | ~1.0 s with 0.5 s polling: caps suffice while free workers exist |
| Ordering key, one at a time and FIFO, 8 dispatchers | pass (0 overlaps) | partly: strict FIFO per key within one queue only |
| Fencing by attempt | pass | pass |
| Pause one tenant except kinds that run while paused | pass | partly: skip a group at fetch; per-kind behaviour needs one queue per kind |
| Enqueue in the business transaction | pass | pass (adapter) |
Graphile Worker 0.18 was excluded on its documented behaviour: a crashed worker's jobs stay locked for at least 4 hours, with no lease renewal.

Implementation notes on accepted decisions (no change of meaning; found by the spike):
- PADR-003 standard policy form: `tenant_id = nullif(current_setting('app.tenant_id', true), '')::uuid`. On a reused pooled connection the setting reverts to an empty string, so the recorded form `current_setting('app.tenant_id')::uuid` raises a uuid syntax error; this form returns no rows for reads and fails writes on the NOT NULL tenant column. Both fail closed; this one matches proof A1 ("no tenant context returns nothing"). The CI policy check accepts exactly this form.
- PADR-049 claim rules as built: (a) within a pool, priority class first, then the tenant served least recently, then item age; (b) per-tenant cap per round and per-tenant in-flight cap; (c) an ordering key is strict FIFO — only the oldest ready item of a key is eligible and only while no item of that key is claimed, with the partial unique index as the guarantee and a retried round on a rare unique violation; (d) the row-lock step repeats the full eligibility rule (ready and due, or claimed with an expired lease), because `FOR UPDATE` re-evaluates the WHERE clause on the newest row version under READ COMMITTED — the first prototype missed this and double-claimed; (e) heartbeat lease renewal for long jobs and LISTEN/NOTIFY as a wake-up hint, as PADR-049 allows.

Problem/Context: PADR-068 fixed TypeScript on Node.js, React, SQL-first data access through the tenant-transaction helper, contract-first OpenAPI and Keycloak, and left the frameworks, libraries and the work-queue implementation to Stage 17 (build-plan gap 10). M0 cannot start without them.

Alternatives:
- Framework: NestJS (decorators and dependency injection hide the request lifecycle the tenant transaction depends on; heavier for 1–2 developers); Express 5 (no schema validation or serialization built in); Hono (lighter, multi-runtime; less mature for full JSON-schema validation from OpenAPI on Node.js).
- Data access: Prisma (its engine manages connections and transactions, the risk PADR-068 names); Drizzle (schema-as-code with its own migrations, while RLS, grants and policies are better reviewed as SQL); raw `pg` only (no typing of query results).
- Migrations: node-pg-migrate (runs pending migrations in one transaction by default; per-file non-transactional SQL not documented on its site); Kysely's migrator (TypeScript migrations rather than reviewed SQL); a home-made runner (more code to own).
- Test runner: `node:test` (no dependencies, fewer fixtures and less tooling for database tests).
- Work queue: pg-boss 12 (strongest candidate; see spike), Graphile Worker (4-hour crash lock), an external broker (rejected in PADR-049).
- TypeScript 7.0 (fast native compiler, but no programmatic API for tools until 7.1).

Reason: The smallest set of mature, maintained tools that keeps every SQL statement inside the tenant transaction, keeps RLS, grants and policies in reviewed SQL, and lets the OpenAPI document drive both validation and types. The spike showed that no library meets PADR-049 and PADR-003/019 together: the conflict with pg-boss is structural (one cross-tenant runtime role), not a missing option.

Trade-offs: The dispatcher is platform code to own (about the size of the spike plus tests), and its correctness rests on the A3 proof suite running on every change; Fastify plus OpenAPI binding needs a little glue; graphile-migrate's development workflow (`current.sql`, shadow database) must be learned; two Node.js versions in CI until 2026-10-28.

Risks: Subtle concurrency bugs in the dispatcher (the spike found one) — mitigated by keeping the spike's tests as permanent proofs and adding concurrency tests for every claim-rule change; a library releasing a breaking major (pinned versions, update through CI); the claim query's cost at many tenants (measured ~16 ms per round at 101 tenants with 10,000+ due items; re-measured in the B8 load test; PADR-049 scale path unchanged).

Operational Impact: One dispatcher loop per worker deployment (pools a–e); claim-latency and oldest-item metrics per pool (PADR-059); CI needs PostgreSQL 18 and Keycloak service containers.

Security/Scalability Impact: Isolation keeps the PADR-003/019 role split end to end (claim as crm_dispatcher with column grants; process and complete as crm_app inside the tenant transaction); no library holds a cross-tenant runtime role. Scale path for the queue unchanged (more workers, partition the work table, broker behind the dispatcher interface).

Future Migration Path: TypeScript 7.x after 7.1; Node.js 26 from its LTS date; a broker behind the dispatcher interface only on PADR-049 triggers; pg-boss could be reconsidered if it gains row-level tenant isolation and least-recently-served fairness.

Sources (read 2026-10-16):
- Node.js release schedule — https://github.com/nodejs/Release (24.x Active LTS until 2026-10-20, then maintenance to 2028-04-30; 26.x Active LTS from 2026-10-28).
- TypeScript 7.0 release and the deferred programmatic API — https://infoq.com/news/2026/08/typescript-7-released/ ; https://dev.to/the-modern-web/why-angular-vue-and-eslint-cant-upgrade-to-typescript-70-yet-and-why-ts-71-changes-441g
- Graphile Worker crash recovery — https://worker.graphile.org/docs/error-handling ; admin functions — https://worker.graphile.org/docs/admin-functions
- pg-boss 12 — https://pgboss.io/ ; queues https://pgboss.io/api/queues ; jobs https://pgboss.io/api/jobs ; workers https://pgboss.io/api/workers ; package type definitions 12.38.0
- graphile-migrate — https://github.com/graphile/migrate
- node-pg-migrate — https://salsita.github.io/node-pg-migrate/
- Kysely transactions — https://kysely.dev/docs/examples/transactions/simple-transaction
- oasdiff — https://github.com/oasdiff/oasdiff
- npm registry versions (2026-10-16): fastify 5.12.7, kysely 0.29.6, pg 8.23.1, pg-boss 12.38.0, graphile-worker 0.18.0, graphile-migrate 1.4.1, vitest 5.0.5, typescript 7.0.2 (6.0.3 on the 6.x line), @redocly/cli 2.64.0, openapi-typescript 7.13.0, openapi-fetch 0.17.0, @biomejs/biome 2.5.15, dependency-cruiser 18.6.0, pino 10.4.0, openid-client 6.8.8, jose 6.2.12, kysely-codegen 0.20.0.
- PADR-003, 008, 013, 019, 025, 039, 049, 057, 068; spike `spikes/work-queue/README.md`.

Classification: Build for launch (all of the above).

Corrections recorded while building (2026-10-16, explicit, not silent; on the owner-decision list):
- Item 2 (language): TypeScript **5.9.3** is used instead of 6.0.x, because openapi-typescript 7.13 (the contract type
  generator, item 4) accepts only TypeScript 5.x as a peer, and forcing the install is unsafe. Every compiler option the
  design relies on (`erasableSyntaxOnly`, `rewriteRelativeImportExtensions`, strict mode) exists in 5.9. Move to 6.x or
  7.x when the tools in use support it.
- Implementation note 1 (standard policy): the expression lives in one function, `platform.current_tenant_id()`
  (`select nullif(pg_catalog.current_setting('app.tenant_id', true), '')::uuid`), and every policy reads
  `tenant_id = platform.current_tenant_id()`. The catalog check verifies the function body, so a changed function fails
  the build.
- Work queue, found by proof A3: a worker pool claims only the kinds registered in its own deployment, so during a
  rolling deploy an old worker never takes a kind that only the new release knows.
