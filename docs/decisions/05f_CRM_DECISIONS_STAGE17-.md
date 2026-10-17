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

---

## 3. PADR-070 — Staff UI: design system, component sources and frontend stack

Status: PROPOSED (2026-10-17). Owner direction (2026-10-17): "The UI should be very clear and very professional, and we should use the latest components from 21st.dev and shadcn." The owner-decided parts (shadcn/ui and 21st.dev as component sources; a clear, professional UI) are recorded as the owner's direction; the rest is mentor design, on the owner-decision list for acceptance. Refines PADR-068 (React web app, responsive and installable) and PADR-069 item 12 (frontend tooling chosen at the first UI milestone).

Decision:
1. **Frontend app**: one React 19 + TypeScript single-page application built with Vite 8, served as static files (claude/14 §1.2: "the frontend is a separate static deployment"), installable as a progressive web app. It calls only the public API (PADR-013 Stage 06: no private back door). It lives in `apps/web` as an npm workspace of the repository. Server state through TanStack Query; typed calls through `openapi-fetch` from the OpenAPI document (PADR-069 item 4); typed routes (TanStack Router, mentor default, confirmed in UI0). Not Next.js: a staff app behind login needs no server rendering or SEO, and a second server runtime would add a component to run, secure and keep in the deployment's footprint.
2. **shadcn/ui is the foundation.** Components are copied into `apps/web/src/components/ui` with the shadcn CLI (v4) and owned as project code; Tailwind CSS 4 with CSS-variable design tokens; one icon set (lucide). The primitive library (shadcn "base") is chosen in UI0 by a short spike between **Base UI** (`shadcn init -b base`; shadcn's default and recommendation for new projects since July 2026) and **React Aria** (`-b aria`; a first-class shadcn base since July 2026, with built-in strings for 30+ locales including ar-AE, right-to-left interactions and many calendar and numbering systems). Radix stays supported by shadcn but is not chosen for a new project unless the spike shows a reason. One base for the whole app: a second primitive library needs a recorded decision. Mentor default if the spike is inconclusive: Base UI.
3. **21st.dev is a vetted secondary source, not the foundation.** 21st.dev describes itself as "a registry: many authors, many styles"; mixing many authors' styles is the quickest way to lose a consistent, professional look. Rules: components come in only through the shadcn CLI (`npx shadcn@latest add "https://21st.dev/r/<author>/<component>?api_key=$API_KEY_21ST"`), as reviewed code in a pull request; never loaded at runtime or from a CDN. Each one passes the vetting checklist in `docs/ui/COMPONENT_POLICY.md` (licence recorded and allowing commercial use — a component without a clear licence is not used until the owner's team clears it; source and author; dependencies — no second primitive library, no remote fonts, CDNs, analytics or network calls, no heavy animation libraries in daily-use screens; keyboard, focus and screen-reader behaviour; axe clean; right-to-left; dark mode; no Next.js-only APIs; bundle cost) and is adapted to the project's tokens before use. Every imported component is listed in `apps/web/COMPONENTS.md`. Best uses: signup and onboarding screens, empty states, dashboard and settings patterns. Dense daily screens (lists, forms, inbox, calendar, record pages) are built from shadcn core plus the project's own patterns.
4. **Design language**: `docs/ui/DESIGN_SYSTEM.md` — a token set (colour with every text pair at WCAG 2.2 AA or better and control borders at 3:1, type scale, spacing, radius tiers, elevation only for floating layers, two density modes), one type family across the first markets' scripts (IBM Plex Sans, Plex Sans Arabic, Plex Sans Devanagari; OFL; self-hosted), the app shell with a shared patient context panel, keyboard-first work (command palette, shortcuts), and designed states for every screen (loading, empty, error, "saved, waiting for Unite", externally owned fields, "data as of", omitted fields and columns). The palette and type in that file are a starting proposal; the owner approves the direction from real screens in UI0.
5. **Five-layer placement**: the design system, layout and patterns are core platform; a tenant may set its logo and accent colour (tenant configuration), checked automatically for contrast and replaced by the default when it fails; no tenant-specific screens or CSS. Vertical modules add screens and fields through the same components.
6. **Internationalisation and direction**: every user-visible string goes through the i18n layer from the first screen (ICU messages; library chosen in UI0, mentor default Lingui); CSS logical properties only; shadcn `rtl: true`; dates, times, numbers, currency and phone numbers formatted through the locale component (PADR-060) with the Location's time zone shown when it differs from the user's. A pseudo-locale and a right-to-left smoke test run in CI from day one. Which staff-UI languages ship at launch is an owner question (Q-056; mentor recommendation: English at launch, Arabic when a customer needs it).
7. **Privacy in the client** (product rules, consistent with PADR-020, 039, 053, 059): no third-party scripts, fonts, CDNs or analytics; a strict Content Security Policy; no personal data in URLs or page titles (browser history and browser sync keep both); no search history stored (PADR-053); the service worker caches static files only and never API responses; client memory and caches are cleared on lock-and-switch, tenant switch and logout (shared front-desk computers, PADR-039); client errors are reported only to the platform's own API, through the same redaction.
8. **UI release gates** (proposed amendment to PADR-057 C, added to CI in UI0): automated accessibility checks (axe) on every gallery entry and route with zero serious or critical findings; keyboard-only tests for the core flows; screenshot comparisons of the component gallery (light, dark, right-to-left); a test that every network request goes to the app's own origin; a JavaScript bundle budget; a contrast test of the design tokens, including tenant accent colours.
9. **Agent tooling**: the shadcn MCP server in the project's `.mcp.json` (component search and install from configured registries); the Playwright MCP server for screenshot-based checks; the 21st MCP (`https://21st.dev/api/mcp`, per-developer API key) installed per developer, not committed. Prompts and screenshots sent to 21st.dev, any generator or any MCP server never contain real patient data or secrets.
10. **Scope placement**: a UI foundation milestone **UI0** (`docs/build/TASKS-UI0.md`) runs alongside the rest of Stage 17 because it adds no feature and changes no backend code; its API-connected tasks wait for the request pipeline and identity tasks (S17-07, S17-09). Feature screens are built inside M1 onward. The resource calendar with drag-to-reschedule (M2) gets its own spike at M2: shadcn has no resource scheduler; FullCalendar's timeline and resource views are a paid Premium licence (from USD 480 for 1–10 developers, read 2026-10-17); an own resource grid on shadcn primitives is the alternative.

Problem/Context: The owner wants a very clear, professional staff UI built with shadcn and 21st.dev, developed mainly by AI agents. The decisions cover the API and data in depth but not the client: no design system, no accessibility or right-to-left requirement, no client-side privacy rules (URLs, titles, caches on shared front-desk computers), no rule for third-party components. Without these, agents building screens one by one produce inconsistent styles, inaccessible widgets and client-side data leaks.

Alternatives:
- shadcn core only, no 21st.dev — the most consistent; rejected as the owner's direction includes 21st.dev, and its catalogue saves time for non-core screens when vetted.
- 21st.dev as the main source — fastest start and the most visual variety; rejected: many authors and styles, licences per component, dependencies and accessibility vary, and the result reads as assembled rather than designed.
- A packaged component library (MUI, Mantine, Ant Design) — complete and consistent; rejected: the owner chose shadcn, and copied, owned code is easier for agents to adapt to tokens, RTL and accessibility rules.
- Next.js — strong ecosystem and some 21st.dev components assume it; rejected for a logged-in staff app (no SEO; a second server runtime in the footprint).
- React Aria or Base UI decided now without a spike — rejected; both are credible and the difference shows only on the hardest widgets (time-zone-aware dates, RTL, comboboxes), which the spike tests.

Reason: shadcn gives owned, accessible, themeable code that agents can change safely; a vetting gate keeps 21st.dev's catalogue useful without losing consistency or bringing in licences, network calls or inaccessible widgets; designing the states and the privacy rules now prevents the costly fixes later (a patient name in browser history or a cached API response on a shared front-desk computer cannot be recalled).

Trade-offs: Vetting and adapting components takes time; fewer flashy effects on daily screens; one more spike (primitive library) and one at M2 (calendar); UI gates add CI time; IBM Plex is less common than Inter, and its Arabic and Devanagari faces must be checked for weight and metric match.

Risks: 21st.dev components that depend on Radix while the project uses Base UI or React Aria need rework; community components go unmaintained (they are copied code, so updates are deliberate); visual drift as agents build many screens (gallery screenshots, `ui-reviewer` subagent, the design-system file); tenant accent colours with poor contrast (automatic check and fallback).

Operational Impact: A component register to keep; screenshot baselines to update when a change is intended; a 21st.dev account and API key per developer (free tier: two component copies a day; membership for more; hosted AI generation is a paid add-on — owner decides if needed).

Security/Scalability Impact: Same-origin only, strict CSP and no third-party scripts shrink the client attack surface; static hosting scales without servers; caches cleared on user switch protect shared devices.

Future Migration Path: Native mobile app on the same public API (PADR-068); Arabic and other UI languages added as message catalogues; a published component kit for partners if ever needed; Next.js or a server-rendered layer only for public pages (marketing, online self-booking) if a measured need appears.

Sources (read 2026-10-17): shadcn/ui changelog (https://ui.shadcn.com/docs/changelog: CLI v4 March 2026, Base UI as the default July 2026, React Aria July 2026, RTL support January 2026, MCP server); Base UI as the default (https://ui.shadcn.com/docs/changelog/2026-07-base-ui-default); React Aria in shadcn (https://ui.shadcn.com/docs/changelog/2026-07-react-aria); shadcn RTL (https://ui.shadcn.com/docs/rtl); shadcn Vite installation (https://ui.shadcn.com/docs/installation/vite); components.json and registries (https://ui.shadcn.com/docs/components-json); shadcn MCP (https://ui.shadcn.com/docs/mcp); shadcn CLI (https://ui.shadcn.com/docs/cli: `init -b base|radix|aria --rtl`, `add --dry-run --view --diff`, `search`, `docs`); 21st.dev home page and a component page (https://21st.dev/, https://21st.dev/@originui/components/command.md: install command with API key, MIT licence for that component); 21st MCP (`@21st-dev/magic` 0.2.3 README: Magic MCP replaced by the 21st MCP at https://21st.dev/api/mcp; AI generation needs a paid add-on); Base UI (https://base-ui.com/react/overview/about); React Aria quality and internationalisation (https://react-aria.adobe.com/quality); Playwright MCP (https://github.com/microsoft/playwright-mcp); FullCalendar pricing (https://fullcalendar.io/pricing); npm registry versions 2026-10-17: shadcn 4.22.0, react 19.3.1, vite 8.3.4, tailwindcss 4.3.3, @base-ui/react 1.9.0, react-aria-components 1.22.1, @tanstack/react-query 5.104.3, @tanstack/react-router 1.170.45, @tanstack/react-table 9.3.1, @lingui/core 6.10.0, @axe-core/playwright 4.14.0, @playwright/test 1.64.1, vite-plugin-pwa 2.0.0, @fontsource ibm-plex-sans / -arabic / -devanagari 5.3.0 (OFL-1.1); WCAG 2.2 contrast ratios computed for the proposed tokens (DESIGN_SYSTEM.md).

Classification: Build for launch (all of the above). Design the seam now: native app; additional UI languages; public server-rendered pages. Not needed until measurements justify: a published component kit.
