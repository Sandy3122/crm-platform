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

Status: ACCEPTED by the owner 2026-11-03, with the TypeScript 5.9.3 correction to item 2 (section 7). Was: RECORDED 2026-10-16 (mentor decision within the scope PADR-068 delegated to Stage 17 — "framework and library choices are made in Stage 17 against the recorded rules"). On the Stage 17 owner-decision list for confirmation.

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

Status: ACCEPTED by the owner 2026-11-03, including the recorded change to item 1 (React Router 7) and the PADR-057 C UI-gate amendment (section 7). Was: PROPOSED (2026-10-17). Owner direction (2026-10-17): "The UI should be very clear and very professional, and we should use the latest components from 21st.dev and shadcn." The owner-decided parts (shadcn/ui and 21st.dev as component sources; a clear, professional UI) are recorded as the owner's direction; the rest is mentor design, on the owner-decision list for acceptance. Refines PADR-068 (React web app, responsive and installable) and PADR-069 item 12 (frontend tooling chosen at the first UI milestone).

Decision:
1. **Frontend app**: one React 19 + TypeScript single-page application built with Vite 8, served as static files (claude/14 §1.2: "the frontend is a separate static deployment"), installable as a progressive web app. It calls only the public API (PADR-013 Stage 06: no private back door). It lives in `apps/web` as an npm workspace of the repository. Server state through TanStack Query; typed calls through `openapi-fetch` from the OpenAPI document (PADR-069 item 4); routes through React Router 7 in data mode (see the recorded change below). Not Next.js: a staff app behind login needs no server rendering or SEO, and a second server runtime would add a component to run, secure and keep in the deployment's footprint.
2. **shadcn/ui is the foundation, on React Aria.** Components are copied into `apps/web/src/components/ui` with the shadcn CLI (v4) and owned as project code; Tailwind CSS 4 with CSS-variable design tokens; one icon set (lucide). The primitive library is **React Aria** (`shadcn init -b aria --rtl`; `react-aria-components` 1.22.1, `@internationalized/date` 3.12.4). Chosen by the UI0-02 spike (2026-10-24, `spikes/ui-base/README.md`): React Aria's built-in timezone-aware date/calendar primitives, Arabic i18n for 30+ locales including ar-AE, Hijri calendar, and automatic RTL keyboard interactions outweigh the +58 KB gzip bundle premium (189 vs 131 KB) for a dental CRM in Dubai and India. Base UI would need a separate date library and i18n runtime anyway. Owner approved 2026-10-24. One base for the whole app: a second primitive library needs a recorded decision.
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
- React Aria or Base UI decided now without a spike — rejected at proposal time; both were credible and the difference shows only on the hardest widgets. The spike (UI0-02, 2026-10-24) confirmed React Aria is measurably better on 4 of 5 widgets for this project (date picker, combobox, RTL interactions, i18n). Base UI chosen only for English-only, LTR apps without date-heavy workflows.

Reason: shadcn gives owned, accessible, themeable code that agents can change safely; a vetting gate keeps 21st.dev's catalogue useful without losing consistency or bringing in licences, network calls or inaccessible widgets; designing the states and the privacy rules now prevents the costly fixes later (a patient name in browser history or a cached API response on a shared front-desk computer cannot be recalled).

Trade-offs: Vetting and adapting components takes time; fewer flashy effects on daily screens; one more spike (primitive library) and one at M2 (calendar); UI gates add CI time; IBM Plex is less common than Inter, and its Arabic and Devanagari faces must be checked for weight and metric match.

Risks: 21st.dev components that depend on Radix while the project uses Base UI or React Aria need rework; community components go unmaintained (they are copied code, so updates are deliberate); visual drift as agents build many screens (gallery screenshots, `ui-reviewer` subagent, the design-system file); tenant accent colours with poor contrast (automatic check and fallback).

Operational Impact: A component register to keep; screenshot baselines to update when a change is intended; a 21st.dev account and API key per developer (free tier: two component copies a day; membership for more; hosted AI generation is a paid add-on — owner decides if needed).

Security/Scalability Impact: Same-origin only, strict CSP and no third-party scripts shrink the client attack surface; static hosting scales without servers; caches cleared on user switch protect shared devices.

Future Migration Path: Native mobile app on the same public API (PADR-068); Arabic and other UI languages added as message catalogues; a published component kit for partners if ever needed; Next.js or a server-rendered layer only for public pages (marketing, online self-booking) if a measured need appears.

Sources (read 2026-10-17): shadcn/ui changelog (https://ui.shadcn.com/docs/changelog: CLI v4 March 2026, Base UI as the default July 2026, React Aria July 2026, RTL support January 2026, MCP server); Base UI as the default (https://ui.shadcn.com/docs/changelog/2026-07-base-ui-default); React Aria in shadcn (https://ui.shadcn.com/docs/changelog/2026-07-react-aria); shadcn RTL (https://ui.shadcn.com/docs/rtl); shadcn Vite installation (https://ui.shadcn.com/docs/installation/vite); components.json and registries (https://ui.shadcn.com/docs/components-json); shadcn MCP (https://ui.shadcn.com/docs/mcp); shadcn CLI (https://ui.shadcn.com/docs/cli: `init -b base|radix|aria --rtl`, `add --dry-run --view --diff`, `search`, `docs`); 21st.dev home page and a component page (https://21st.dev/, https://21st.dev/@originui/components/command.md: install command with API key, MIT licence for that component); 21st MCP (`@21st-dev/magic` 0.2.3 README: Magic MCP replaced by the 21st MCP at https://21st.dev/api/mcp; AI generation needs a paid add-on); Base UI (https://base-ui.com/react/overview/about); React Aria quality and internationalisation (https://react-aria.adobe.com/quality); Playwright MCP (https://github.com/microsoft/playwright-mcp); FullCalendar pricing (https://fullcalendar.io/pricing); npm registry versions 2026-10-17: shadcn 4.22.0, react 19.3.1, vite 8.3.4, tailwindcss 4.3.3, @base-ui/react 1.9.0, react-aria-components 1.22.1, @tanstack/react-query 5.104.3, @tanstack/react-router 1.170.45, @tanstack/react-table 9.3.1, @lingui/core 6.10.0, @axe-core/playwright 4.14.0, @playwright/test 1.64.1, vite-plugin-pwa 2.0.0, @fontsource ibm-plex-sans / -arabic / -devanagari 5.3.0 (OFL-1.1); WCAG 2.2 contrast ratios computed for the proposed tokens (DESIGN_SYSTEM.md).

Classification: Build for launch (all of the above). Design the seam now: native app; additional UI languages; public server-rendered pages. Not needed until measurements justify: a published component kit.

Recorded change to item 1 (2026-11-02, owner decision at UI0-09; explicit, not silent; PROPOSED with PADR-070, on the owner-decision list). Refines PADR-070 §1 only. No new number: PADR-070 is not yet accepted, and changes to an unaccepted decision are recorded inside it (as PADR-069's corrections and PADR-070 §2 were).

Exact text that changes:
- §1, "typed routes (TanStack Router, mentor default, confirmed in UI0)" becomes "routes through React Router 7 in data mode (`createBrowserRouter`, lazy routes, loaders; `react-router` 7.18.5), chosen by the owner at UI0-09; route params are IDs only, checked by a unit test".
- Unchanged: TanStack Query for server state and `openapi-fetch` for typed calls (both independent of the router); §7 privacy rules; PADR-053. The Sources line keeps its 2026-10-17 versions as the record of that date.

Decision:
1. The staff app keeps React Router 7 (data mode), which every UI0 screen (UI0-01 to UI0-11) already uses. TanStack Router is not adopted.
2. What TanStack Router's typed params would have given is covered by: a `requireSession` loader on the staff layout (no session: redirect to `/sign-in`, with no return-to parameter); fixed, translated page titles from route `handle` (never record data, §7); and a unit test that every dynamic segment is `:id` or `:somethingId`, with no splats.
3. Query parameters carry only IDs, categories, dates, sort and page. Search text never goes in a URL; it goes in the body of `POST /v1/search` (PADR-053). This overrides "search = query parameters" in the navigation spec in `docs/build/TASKS-UI0.md`. Every read of query parameters goes through one list-params helper that checks values against an allowlist.
4. Layers: routes and the navigation config are core platform code, not tenant configuration. A tenant cannot add routes or path patterns. Verticals add routes through the same route list.

Problem/Context: §1 named TanStack Router as a mentor default to be confirmed in UI0. UI0 was built on React Router 7, and switching now would mean rewriting the router and every route and redoing the screenshot baselines (about a day), only to get typed route and search params. The app puts almost nothing in URLs (§7, PADR-053), so typed search params are worth little here.

Alternatives (strongest case for each):
- Switch to TanStack Router now: fully typed paths, params and search params checked at compile time, and it fits TanStack Query well. Not chosen: about a day of rework and new screenshot baselines, for a benefit the ID-only rule mostly removes.
- Upgrade to React Router 8 now: the current major (8.5.1); data mode needs only the `v8_middleware` flag. Not chosen as part of this change: it is a separate dependency task, not a decision change.
- React Router 7 in framework mode with generated route types: typed params. Not chosen: framework mode brings its own build and server conventions, which the static Vite single-page app (§1) does not need.

Reason: the routes already work and are tested; the privacy rules make URLs nearly ID-only, so typed search params add little; one day goes to features instead of a router swap.

Trade-offs: route paths and params are strings, not compiler-checked; a broken link shows up in tests or the route walk, not in the type checker. Query-parameter parsing is our own small helper.

Risks:
- The text-scanning test misses routes once they come from the navigation config, or are written with other quote styles. Fix: test the route tree the app actually loads, and fail if it finds fewer routes than expected.
- A screen adds query parameters with free text or personal data. Fix: one list-params helper with an allowlist, plus a check that bans direct reads of query parameters elsewhere.
- React Router 7 support ends. Today 7.x and 8.x both get security updates (no end date given). Move to 8 as a small dependency task.

Operational Impact: none at run time. One dependency task later: the v7 to v8 upgrade (turn on the flag, check imports, re-run the UI gates).

Security/Scalability Impact: no change to the client's attack surface. Same-origin only and the §7 rules stand. Lazy routes keep the first download small.

Future Migration Path: React Router 8 (data mode) first. TanStack Router only if measured link or param bugs justify it. The ID-only test and the list-params helper carry over to any router.

Sources (read 2026-11-02): npm registry dist-tags for react-router (https://registry.npmjs.org/-/package/react-router/dist-tags: latest 8.5.1, version-7 7.18.5); React Router security policy (https://github.com/remix-run/react-router/blob/main/SECURITY.md: 8.x and 7.x supported); upgrading from v7 (https://reactrouter.com/upgrading/v7: data mode only `future.v8_middleware`; `react-router-dom` removed; minimums Node 22.22+, React 19.2.7+); npm registry @tanstack/react-router (https://registry.npmjs.org/@tanstack/react-router/latest: 1.170.46, not deprecated); v8 release date 2026-06-17 from secondary sources only (unverified); apps/web `src/router.tsx`, `src/route-params.test.ts`, `package.json`.

Classification: Build for launch: React Router 7 data mode, `requireSession`, titles from `handle`, the ID-only route test, the list-params helper. Design the seam now: the route-tree test that works with the navigation config. Not needed until measurements justify: TanStack Router.

---

## 4. PADR-071 — Launch staff sign-in with the platform's own e-mail one-time-code, behind an identity-provider seam (AMENDMENT, ACCEPTED)

Status: ACCEPTED by the owner in conversation on 2026-10-23 ("approve the recommendations", at S17-09 planning); heading corrected to ACCEPTED 2026-11-03 (owner), with the recorded change on tenant-admin and operator sign-in in section 7. Earlier text: PROPOSED (2026-10-22). Owner decision in conversation (2026-10-22): at launch staff sign in with the platform's own e-mail + one-time-code login instead of self-hosted Keycloak, because the owner's current system already uses only e-mail + one-time code and that is judged sufficient to start; Keycloak may be integrated later. The mechanism below is mentor design on the owner-decision list. What the owner's current system protects is unverified.

AMENDMENT (PROPOSED) to PADR-010, PADR-039 and the Keycloak parts of PADR-044. It also amends the matching lines of PADR-068 (Identity), PADR-069 item 10, blueprint section 8 and the Stage 17 tasks S17-07 and S17-09. Under the precedence rule 05f > 05e it governs where it differs, once accepted.

### Exact text that changes

PADR-010 (05a line 302 Decision; 05e §4 row 010):
- "Use a proven authentication library or managed identity provider." becomes: "Sign-in sits behind an identity-provider interface. At launch the provider is the platform's own e-mail one-time-code sign-in, built from maintained primitives. A proven provider (Keycloak or any OpenID Connect issuer) is added later through the same interface."
- 05e §4 row 010 "Identity is self-hosted Keycloak (OpenID Connect) in the deployment's country" becomes "Identity at launch is the platform's own e-mail one-time-code provider; Keycloak is a later provider."
- "MFA for admins and clinical-data roles ..." becomes: a platform default per vertical that stays "required for health-vertical staff". At launch the first tenant runs under a recorded exception (see Decision 6).
- Launch Scope note "SSO for larger tenants is Build for launch" becomes "Design the seam now". SSO arrives with the Keycloak or OIDC provider.

PADR-039 (05c lines 119-120, 126, 132-133; 05e §4 row 039):
- Bullet "Identity provider: a managed identity service ... Keycloak" is replaced by Decision 1 below.
- The bullet "MFA: required for every staff user on health-vertical tenants ... passkeys offered and preferred; authenticator app as fallback" is replaced by Decisions 5-6. The vertical default is unchanged; the launch exception is added. Passkeys remain the preferred stronger method.
- Sessions bullet: "following NIST SP 800-63B-4 AAL2" becomes "with AAL2-style timeouts (24 h overall, 1 h inactivity) as timing rules. The sign-in itself is not AAL2 while e-mail code is the only factor." The timeouts do not change.
- Login protection bullet: "... as well as the identity provider's log" becomes "in the CRM audit log". The platform has no separate identity-provider log at launch.
- Unchanged: server-side sessions, front-desk rules, no authorization in tokens, revocation at use, tenant switching, no credentials belonging to a person.
- Operational Impact "identity provider operations; MFA recovery" becomes "one-time-code operations (mail path, limits) and a recovery process".

PADR-044 (05c lines 270, 275; blueprint line 420):
- "Keycloak is the authorization server" becomes "the platform's token issuer at launch, behind the same interface; Keycloak later".
- Classification: "third-party authorization with PKCE" moves from Build for launch to Design the seam now. Service clients, client credentials, scopes as permissions, rate limits, audit and sandbox stay Build for launch.

PADR-068 (05e line 336) and PADR-069 item 10: "Identity: Keycloak through OpenID Connect libraries; no custom authentication code" becomes "Identity: the IdentityProvider interface. Launch provider: own e-mail one-time-code code (named components only, Decision 2). Custom code is limited to the named components. Cryptography comes from `node:crypto` and `jose`, never hand-written. `openid-client` is used when an OIDC provider is added."

Blueprint 09 (snapshot; owner refreshes it after acceptance, never edited by an agent):
- Lines 403 and 412, the Staff sign-in bullets, the Machine identities bullet "Keycloak is the authorization server", and the Classification "Never: home-built authentication". The "Never" line becomes "Never: home-built cryptography or an unreviewed authentication scheme; a platform-owned e-mail-code sign-in is allowed only as recorded in PADR-071".

Unchanged and still binding: PADR-019 (tenant from session), PADR-023, PADR-040, PADR-041, PADR-049 revocation at use, PADR-024/060 footprint.

### Decision

1. **Seam.** One `IdentityProvider` interface in `src/platform/identity`. Providers are registered by deployment code and config, never by tenants. Everything downstream sees only a `VerifiedIdentity`: `{ issuer, subject, authenticatedAt, methods[] }`. The interface has two entry points: person sign-in (begin and complete a challenge) and a machine-bearer verifier (`verifyBearer`, returning issuer, client, tenant). It never exposes e-mail, code, password or any provider claim beyond these fields.
   - Modules, sessions, Membership checks and the audit log use `iam.identity (issuer, subject)`, which already exists. Launch issuer: `crm-local`. Subject: a stable random UUID, never derived from the e-mail, so a later provider can reuse it.
   - Sessions stay server-side, opaque and tenant-bound (`s1.<tenant>.<secret>`). Tokens and sessions carry identity only, never roles or permissions. Membership is read on every request, so A2 is unchanged.
2. **Own e-mail one-time-code provider (Build for launch).** Maintained primitives only. Mentor defaults, to be confirmed in S17-09:
   - 6-digit code from a CSPRNG, stored only as an HMAC-SHA-256 with a server key (PADR-041), single use, expires in 10 minutes, at most 5 wrong attempts per code, then the code is dead. A new request invalidates earlier codes. Constant-time compare.
   - Request limits per account and per source (HMAC of the address, not stored in plain). The verify limit is PADR-039's 10 per account per 15 minutes. Counters live in PostgreSQL, because an in-memory counter per API copy (S17-08) multiplies the limit by the number of copies.
   - Enumeration-safe: "request code" and "invite" answer identically and with similar timing whether or not the e-mail is known, including across tenants (the identity is global). Users who are not Members of any tenant get no session.
   - Staff e-mail is personal data and now lives in the CRM database. A platform-scoped table (no `tenant_id`, like `iam.identity`) stores it encrypted (PADR-041 envelope) plus a normalised HMAC lookup hash, never in logs, URLs, audit rows or the change feed. New tables need an approved-policy entry in `tools/checks/db-catalog.ts` and a new migration; the committed migration comment "names and e-mail stay in Keycloak" is superseded by this record.
   - Mail goes through the one mail helper via SES in ap-south-1. Content is a code and the product name only, with no patient or tenant data. SES event destinations that log recipients stay off.
   - Audit events (code requested, verified, failed, locked, session created) carry the identity ID and a reason code, never e-mail, code or IP.
3. **Session and device controls (Build for launch).** Overall 24 h and inactivity 1 h (PADR-039, unchanged). Front desk: lock screen after 1-2 minutes, one-tap lock-and-switch, and unlock by a device-bound PIN plus the valid session. The PIN is stored hashed per device and attempt-limited. A new device gets an e-mail notice to the member. There is no "remember me" beyond 24 h: a trusted-device cookie may skip the code only inside the 24 h window.
4. **Step-up for high-risk actions (Build for launch).** Export, role or Membership changes, service-client or key creation, break-glass and platform-operator support access require a fresh code within the last 10 minutes. This does not make the sign-in two-factor. It limits the use of a stolen open session. Creating a service client and registering a new key for one need a fresh second factor (TOTP now, passkey later) within the last 10 minutes (PADR-092). Disabling a client and ending a key overlap need no step-up.
5. **Passkey and authenticator-app seam (Design the seam now).** A platform credential table with `kind` (`email_otp`, `passkey`, `totp`) and the `methods` field in `VerifiedIdentity`. A tenant setting `sign_in.required_methods` (tenant configuration, bounded by platform minimums) lets a tenant require more. Building passkeys later uses a maintained WebAuthn library; no assurance claim is made until then.
6. **Launch exception (recorded setting, not a legal analysis).** The health-vertical default "MFA required for every staff user" stays in the vertical template. The first tenant is provisioned with `sign_in.required_methods = [email_otp]` by owner decision, recorded in that tenant's configuration history with this PADR as the reason. Recommended (owner question): require a passkey or authenticator app for tenant admins and platform-operator support access at launch. The exception expires when a stronger method ships or when the owner chooses.
7. **Machine identities.**
   - Service clients (PADR-044): Build for launch behind the same seam. Client credentials; at launch the client authenticates only by signed assertion (`private_key_jwt`, RFC 7523) against its registered public key, and a hashed secret is Design the seam now (PADR-092); 15-minute tokens signed by a platform key (`jose`; keys per PADR-041), one tenant and one client per token, identity only. Registering a new key keeps the previous key valid for 24 hours (PADR-092). `iam.service_client` already exists.
   - Third-party apps (authorization code + PKCE + consent screen): out of launch scope; Design the seam now. Q-040 (which platforms) was never answered, and the first customer's integrations (Unite adapter, hosted form endpoint per PADR-045) need no third-party grant.
   - If the owner prefers, service clients can also leave launch; the public API is then session-only at launch, which conflicts with the PADR-013 launch commitment. I do not recommend it.
8. **Later Keycloak or OIDC provider.** Added as a second provider. Users are linked by an identity-link record, or imported into Keycloak keeping the existing subject IDs (whether Keycloak's import accepts a chosen user ID is unverified; confirm in that spike). Memberships do not move.
9. **Layer placement.** Core platform: seam, sessions, limits, audit, mail helper. Tenant configuration: `required_methods`, session durations inside platform bounds, front-desk lock timeout. Domain logic: none. Reusable platform capability: the one-time-code issuer/verifier, usable later for invite and step-up. Vertical module: the health vertical's default "MFA required". Not dynamic: code length, expiry, hash scheme. Not code: which methods a tenant requires.

### Problem/Context

The accepted design needs self-hosted Keycloak (two copies, its upgrades, its realm, its event redaction, a CI container) before the first login works. For a 1-2 person team that is a large dependency, and the owner's current system works with e-mail and one-time code only. The owner chose a simpler launch sign-in. It contradicts several accepted texts (above) and needs honest limits.

### Alternatives (strongest case for each)

- **Keycloak at launch (as accepted).** Strongest case: proven, passkeys/TOTP and SSO available, no home-built authentication, one-time code not our code. Rejected by the owner for launch effort. Keycloak 26 has no built-in e-mail OTP; it needs a community extension tied to Keycloak versions (forum and extension READMEs, read 2026-10-22). So Keycloak later does not replicate this sign-in; it brings passkeys/TOTP instead.
- **Managed provider (Cognito or similar).** Strongest case: no servers, passkeys built in. Rejected: unverified in-country behaviour, a new vendor and a tenant model mismatch; not evaluated further.
- **Passkeys as the only method from day one.** Strongest case: phishing-resistant, meets AAL2, fewer code mails. Not chosen as the only method because recovery and shared front-desk logistics need a design; kept as the preferred upgrade (Decision 5).
- **E-mail code only, no step-up or limits.** Strongest case: the least to build. Rejected: unlimited guesses and open sessions are the real exposure.
- **Magic link instead of code.** Strongest case: one tap. Rejected: mail scanners pre-click links, and a link opens in a different browser/device than the session wanted.

### Reason

It meets the owner's launch decision with the smallest custom surface: primitives from libraries, one interface, and the existing Membership-per-request model unchanged. The seam keeps modules identity-only, so Keycloak or passkeys arrive without touching them.

### Trade-offs

- Single factor: anyone who can read the member's mailbox signs in as that member. Real-time phishing of the code works. NIST SP 800-63B-4 (read 2026-10-22, https://pages.nist.gov/800-63-4/sp800-63b/authenticators/) states "Email SHALL NOT be used for out-of-band authentication". Confirmation and recovery codes are outside that ban, but a sign-in code is an authentication use. So PADR-039's AAL2 claim and the health-vertical MFA default are not met until a stronger method ships.
- We now own code-hashing, expiry, lockout, rate-limit, session and audit logic that Keycloak would have provided, plus the test burden (A2, A11).
- Shared front desks often have webmail open on the same device, which weakens the code further.

### Risks

- Mailbox takeover = account takeover. Mitigation: step-up for risky actions, new-device notice, short sessions, passkey required for admins (recommended).
- Delivery delay, spam foldering, SES limits or domain reputation block sign-in. Needs SPF/DKIM/DMARC on the sender domain; SES production access, quotas and price: unverified, check before go-live. Mitigation: 24 h sessions reduce code frequency; a documented admin recovery path.
- Code reuse or guess flaws: covered by limits and attempt-count tests, and independent review before A2 is PASS.
- Enumeration across tenants through invites. Covered by identical responses and a test.
- Personal data (e-mail) spreading: logs, mail logs, error reports, the privacy scan. Covered by the extended A11 scan.
- Drift to more home-built features (passwords, reset flows). Rule: no passwords, no custom MFA; new methods only through the seam.

### Operational Impact

- Keycloak leaves the launch deployment (PADR-055 A topology), the CI service container and `compose.yaml` use. S17-09 changes: no `realm-ci.json`; a fake mail outbox in tests; synthetic addresses only; CI and infra edits need the owner's approval.
- New runbooks: mail-path outage, locked-out member recovery, signing-key rotation. SES is already planned (PADR-039).
- The A11 privacy scan keeps its Keycloak source ready for later and adds the new tables, mail helper logs and SES configuration.

### Security/Scalability Impact

- Isolation unchanged: tenant from session or token, Membership on every request, 404 for other tenants' records (PADR-003, 019, 020).
- E-mail travels to the recipient's mail provider outside the platform's control; SES ap-south-1 is in the PADR-024/060 footprint (SES supported in ap-south-1 per the AWS General Reference, https://docs.aws.amazon.com/general/latest/gr/ses.html, read via search 2026-10-22). The code is a credential, so mail logs are treated as sensitive.
- Login traffic is small; the load is mail sending and a few DB rows. No new scale component.

### Future Migration Path

1. Add passkeys, then authenticator app, as credential kinds; make them required for admins first, then for health staff by default; retire the exception.
2. Add an OIDC provider (Keycloak or a customer's issuer) for SSO and third-party apps, through the same interface, with identity links.
3. Remove the own provider only if no tenant needs it. Subjects stay stable, Memberships untouched.

### Sources (read 2026-10-22)

- NIST SP 800-63B-4 authenticators page, https://pages.nist.gov/800-63-4/sp800-63b/authenticators/ (email prohibited for out-of-band authentication; confirmation/recovery codes excluded). AAL2 authenticator list not re-read from the primary source; a summary was taken from a secondary search result, unverified.
- Keycloak: no built-in e-mail OTP in 26.x, from the Keycloak forum thread on 26.1.3 and extension READMEs (secondary, via search). Latest release 26.8.1 on 13 Oct 2026 from an aggregator (secondary; confirm at keycloak.org). Not checked against the full 26.8 release notes.
- AWS General Reference, SES endpoints (ap-south-1 listed; via search, page not fully read). SES sandbox, quotas, price: unverified.
- Repository: blueprint 09 lines 399-426; 05a lines 299-316 (PADR-010); 05c lines 115-141 (PADR-039) and 252-277 (PADR-044); 05e lines 47-52, 97, 117, 328-341; 05b line 183 (identity provider holds staff identities only); TASKS-S17.md S17-07, S17-09; migration 000001 lines 79-134; PROOFS.md A2 row.
- Owner decision of 2026-10-22 (conversation). What the owner's current e-mail/OTP system protects: unverified.

### Classification

- **Build for launch:** the `IdentityProvider` interface; own e-mail one-time-code provider with hashing, expiry, attempt limits, rate limits, enumeration-safe responses; server sessions and audit; device PIN unlock; step-up for high-risk actions; new-device notice; service clients with client credentials (token endpoint, signed assertion, key rotation; PADR-092).
- **Design the seam now:** passkey and authenticator-app credential kinds; OIDC/Keycloak provider and SSO; third-party apps with PKCE and consent; trusted-device handling beyond 24 h (not planned).
- **Not needed until measurements justify:** SMS codes; risk scoring or geo-velocity checks; hardware-bound device attestation.

### Follow-ups once the owner accepts (not done here)

Update `docs/knowledge/claude/05_CRM_DECISIONS_INDEX.md` (status table row 071, amended rows 010/039/044, next number PADR-072), the AGENTS.md "Next number", the PADR locator (`node tools/knowledge/build-index.ts`), blueprint 09 section 8, S17-07/S17-09/UI0 line 102, `compose.yaml` and the CI Keycloak container (owner approval needed for CI/infra), and `docs/status/PROOFS.md` A2 and A11 notes.

---

## 5. PADR-072 — Remove the AI region restriction and the AI region guard (AMENDMENT, ACCEPTED)

Status: ACCEPTED by the owner 2026-11-03 (section 7). Was: PROPOSED (2026-10-22). Owner decisions in conversation (2026-10-22): there are no region-specific restrictions on AI usage, the AI region guard is removed completely, the generic AWS Region deny stays for the data-bearing services with Bedrock inference exempted, and the platform must have no obstacle to AI use cases. The mechanism below is mentor design, for the owner-decision list.

AMENDMENT (PROPOSED) to PADR-054 B and gate 1 of A, PADR-056, PADR-057 C and D, and the AI line of PADR-060 (05e §5). It also amends PADR-024's footprint sentence (as superseded by PADR-060), the PADR-055 D accounts line, blueprint 09, claude/12 and claude/14 (B5), and Q-048 (08b). Under 05f > 05e > Part 2 it governs where it differs, once accepted.

### Exact text that changes

PADR-054 (Part 2, as read with 05e line 218):
- A, gate 1 (Part 2:42; 05e:218 "processing location matches the deployment's AI allow-list") becomes: "Vendor terms are confirmed in writing and recorded in the sub-processor register: no training on customer data, retention period and the processing locations the vendor states (Q-048)." Gates 2 (owner sign-off), 3 (AI proof) and 4 (tenant admin switch) stay. In gate 3 the words "residency guard" (Part 2:44) are deleted.
- B (Part 2:50): "UAE-only inference ... with no exceptions" (read as "in the deployment's country", 05e:218) is deleted.
- B (Part 2:51): "Global, cross-Region, Geo and Data Zone modes are refused by the gateway and denied by cloud policy" is deleted. Replaced by: "The allow-list lists exact providers and model IDs, as reviewed code, never a runtime or tenant setting. It has no region or inference-mode dimension."
- B (Part 2:52): the daily contract check "still in-region" becomes "still offered, still on the allow-list and still within the vendor terms recorded". A failed check stops the gateway using that model and alerts platform operations.
- B (Part 2:53): "never falls back to another region, mode or vendor that is not on the allow-list" becomes "never falls back to a vendor or model that is not on the allow-list". Fail-closed behaviour (holding message, "AI unavailable") is unchanged.
- B (Part 2:54-59): provider options (a)-(d) are no longer filtered by region; selection criteria lose "written in-region confirmation".
- B (Part 2:60-61): zero retention where offered, "never a vendor that trains on customer data" and the sub-processor register entry stay. "must be in the UAE" (storage location of a retained copy) is deleted; the register records the location instead.
- B (Part 2:62): "no in-region embedding model" is no longer a reason; embeddings stay off at launch for the other reason (PADR-053 covers launch needs).

PADR-056 (Part 2:407-435): the Decision is replaced by: "The provider path is chosen in the AI proof from the allow-list, on quality, latency, retention terms and cost. Bedrock `in.` profiles, in-Region models and Global profiles are all permitted. OpenAI's own API is no longer excluded for region reasons." The Refused bullets (415), the SCP bullet (416), the daily GetInferenceProfile destination check (417), the Haiku 4.5 watch item (419) and the Target B bullets (421-425) are deleted. Retention facts (418) and the embeddings note (420) stay as information. Status line: "region rules superseded by PADR-072".

PADR-057 (Part 2:561-595): C (562) loses "and — for any change to AWS policy or the AI gateway — the region guard (D)". Section D (564-572) is deleted in full, with the guard text in its Problem/Context (574), Reason (583), Risks (587), Operational Impact (589), Security (591), Migration Path (593) and the `claude/12` source (595). The title loses "and the AI region guard". Sections A and B are unchanged.

PADR-060 / 05e §5 (05e:133): "AI processing" is deleted from the footprint list. Line 139 is replaced by: "AI: the AI gateway and its allow-list of providers and models are unchanged. No processing-location restriction applies (PADR-072)." Line 137's "one clear answer to where is my data" now excludes AI prompts (Decision 3). Index row 024 loses "AI processing". 05e:45 (§2.6 watch item) is deleted.

Blueprint 09 (snapshot; the owner refreshes it after acceptance, agents never edit it): line 817 item 1; the section "Gateway and region guard" 819-824 becomes "Gateway" (keep 820, 823 first sentence, 824; delete 821, 822 and "No fallback to other regions" in 823); lines 975, 1034, 1045, 1048, 1238, 1214-1215, 850 ("guard"), 853 ("inference outside the allow-list" becomes "inference by a provider or model outside the allow-list"). `claude/12_CRM_AI_REGION_GUARD.md` is retired. claude/14: B5 row (65), B13 (73), M-17 (108, "allow-list as code" stays), 181, 184. 08b:45 (Q-048) becomes "Vendor confirmation is the written terms in gate 1; no region check."

### Decision

1. **No region-specific restriction on AI.** The AI gateway may call any provider and model on its allow-list in any region and in any inference mode (in-Region, `in.`, `apac.`, Global, a vendor's own API). The gateway has no region parameter and no tenant or deployment setting for one.
2. **The AI region guard is removed completely**: the IAM allow-list on the gateway role, the Global-call SCP deny, the non-`in.` SCP deny, the daily region contract check, the CloudTrail `inferenceRegion` check and the offline policy tests (`infra/ai-region-guard/`, the CI job `region-guard`, the local CI step "region guard (offline)").
3. **What stays (the non-region AI controls).**
   - One gateway; vendor SDKs and endpoints only in the gateway module (CI check, claude/14:108). Allow-list of providers and model IDs as reviewed code. Fail closed when no allowed model is available or it is too slow.
   - No vendor that trains on customer data; zero retention or modified abuse monitoring where offered; a sub-processor register entry for the AI provider with its stated processing and retention locations.
   - Context minimisation (PADR-054 C), no prompts or outputs in logs, traces, metrics or errors, interaction records without content, held and erased records excluded from retrieval.
   - Gates 2, 3 and 4 per tenant (owner sign-off, AI proof on synthetic data, tenant admin switch). AI stays off until they pass.
   - Disclosure at the tenant admin's switch-on step for each AI feature (CR-128): "AI features send the prompt to the provider named in the sub-processor register, which may process it outside the hosting country."
4. **"One AI gateway" stays** (AGENTS.md, claude/14:24, PADR-054 B). Only the region dimension goes. Metering, token caps, allowance, the interaction record and the kill switch do not depend on the region.
5. **The generic AWS Region deny stays for the data-bearing services and exempts Bedrock inference (owner decision).** The Region deny (PADR-055 D, Part 2:317) protects the database, files, backups and recovery footprint (PADR-060) in ap-south-1/2. It carries an explicit exemption for Bedrock inference calls (including requests whose Region is `unspecified` for a Global profile and any other Region), so no cloud policy can block an allow-listed AI call. The gateway's IAM role is least-privilege by model (the allow-list), not by Region, with a spend alarm. These are infra changes and need the owner's approval when written.
6. **AI use cases are not blocked by the platform.** The AI proof (gate 3, B-list) includes one end-to-end call per allowed provider path on synthetic data from the deployed environment, and fails if any cloud or platform policy denies it. The provider is chosen in that proof (PADR-056 as amended).
7. **Layer placement.** Core platform: the gateway, allow-list code, metering, fail-closed. Tenant configuration: per-feature switches, AI allowance per plan. Domain logic: validators, hand-off, assistant actor. Reusable platform capability: interaction records. Vertical module: none. Not dynamic: the allow-list (code). Not code: which AI features a tenant switches on.

### Problem/Context

The accepted design (PADR-054 B, 056, 057 D, 060) processes AI prompts only inside the deployment's country (India, ap-south-1 and ap-south-2), enforced by a six-layer guard that has been written and tested offline only and never run in AWS (claude/12:3; no AWS accounts exist). It excludes Claude 5.5 (Global only from India, PADR-056:415), narrows model choice, needs a management-account SCP and a daily job, and a Python CI step for an otherwise TypeScript stack. The owner decided (2026-10-22) that no region restriction applies to AI. Removing it simplifies the build and widens model choice. It also removes the only control that stopped prompt content leaving the country, so the risks below are consciously accepted by the owner. No AI gateway code exists yet in `src/`, and nothing in `src/`, `test/` or `tools/checks/` references the guard: removal is repository and paper work.

### Alternatives (strongest case for each)

- **Keep the guard as accepted.** Gives every customer one answer to "where is my data" (05e:133); one configuration string (`global.`) otherwise breaks residency silently. Rejected by the owner.
- **Keep the guard, relax to a per-tenant opt-in.** Tenants needing in-country keep it, others get the best models. Not chosen: a tenant setting, two policy sets and per-tenant routing are more build than the owner wants. Kept as the Future Migration Path (a seam, not built).
- **Remove only the SCPs, keep the gateway allow-list and the daily check.** No organisation policy to maintain. Not chosen: a half guard keeps the model-choice limit.
- **Remove the region rule but keep the offline tests as regression tests.** Costs nothing. Rejected: they test a policy that no longer exists.
- **Remove the guard and the whole allow-list.** Least code. Rejected: the allow-list is a vendor control (training, retention, sub-processor), not a region control.
- **Drop the generic Region deny too.** Simplest. Not chosen by the owner: the database, files and recovery footprint stay in India.

### Reason

It meets the owner's decision with the smallest change: the region dimension is deleted, and the controls that bound the damage of a prompt leaving the country (minimisation, no-training, zero retention, off by default, tenant switch, sub-processor register) are kept. Guard code that cannot be run until AWS accounts exist is removed rather than left as unrun assurance. The Bedrock exemption keeps the data footprint rule without obstructing AI.

### Trade-offs

- Wider model choice (including Claude 5.5 Global) and a simpler build and CI, against losing the technical guarantee that prompt content stays in the hosting country.
- PADR-060's "one clear answer to where is my data" has a stated exception for AI prompts; the sub-processor register and the switch-on disclosure carry that answer.
- No automatic detection of a provider changing where it processes. Vendor terms are checked by people at gate 1, not by a daily job.

### Risks (security and privacy, not legal gates; the owner accepts or mitigates each)

1. **Patient content leaves the hosting country.** Staff-assist summaries and reply drafts carry free-text conversation content that can include clinical text. Mitigation: per-feature tenant switch with the disclosure; staff assist can stay off per tenant.
2. **Dubai first tenant.** Its data is already hosted in India by owner decision (05e:140). Prompts going to a third region is a second, separate transfer. Secondary sources say UAE Federal Law 2 of 2019 Art. 13 restricts storing, processing or transferring health data outside the UAE, with exceptions under Ministerial Decision 51 of 2021 (CMS, Latham, Global Compliance News, read 2026-10-22; not the primary text; unverified for this product). Whether it applies is for the owner's team. Product mechanism: AI off for that tenant, or on only after the tenant admin accepts the disclosure.
3. **India DPDP.** Section 16 is a negative-list model (transfer allowed except to restricted countries; sector rules still apply). Rules notified 13 November 2025; per secondary sources the operative duties start after 18 months (about May 2027); no restricted-country list was published as of those sources (law-firm blogs, not the Gazette; unverified). A later notification could bar a destination. Mitigation: the allow-list is code (one reviewed deployment) and the interaction record names the model.
4. **Provider terms and sub-processors.** Nothing technical now checks that the provider's stated locations match the register. Mitigation: gate 1 written terms per provider, re-read on any terms change.
5. **Minimisation is now the main privacy control.** The patient assistant sends only first name, booking time, Location, resource name and links. Staff assist has no such field list; it follows the user's field-visibility scope only. Recommendation: add a staff-assist input filter that strips sensitive-tier fields (PADR-036) in the AI proof before AI is switched on. The AGENTS.md rule of no real patient data in development, tests, logs, prompts or chat is unchanged.
6. **Silent drift.** The daily contract and CloudTrail checks caught vendor changes. Mitigation: scheduled provider terms review (owner) and vendor notices.
7. **Vendor retention outside the country** (for example abuse-monitoring copies, 30 days for some OpenAI models, PADR-056:418; not re-verified today). Mitigation: zero retention where offered; the register records the location.
8. **Hosting-country claims in sales and tenant documents (CR-128)** become inaccurate for AI unless amended. Mitigation: the disclosure line.
9. **Breach blast radius.** A compromised gateway credential can reach any Region and model. Mitigation: least-privilege gateway role limited to allow-listed models, and a spend alarm (infra change, owner approval).
10. **Wrong audience.** Anyone relying on `claude/12` or the B5 proof assumes residency is still tested. Mitigation: all listed documents updated in one change.

### Operational Impact

Removes one daily job, one CI job (Python), one SCP and one IAM policy that had not been created, proof B5 from the AWS proof list, and the "region guard" page from the alert path. Adds: provider-terms review in the sub-processor register process (owner), the disclosure text, and the least-privilege gateway role.

### Security/Scalability Impact

Security: lower assurance on data location, as above; tenant isolation, authorization and prompt-injection controls are unchanged. Scalability: none; removes one failure mode (a guard false positive blocking AI).

### Future Migration Path

If a tenant or the owner's team later requires in-country AI: reintroduce a region dimension as a deployment setting plus a per-tenant `ai.processing_scope` (tenant configuration, bounded by a platform minimum), and restore the guard layers from this repository's git history (`infra/ai-region-guard/`, the commit before this change) and `claude/12`. The gateway records the model per interaction, so the seam is one config field and one policy file. Not built now.

### Sources (read 2026-10-22)

Project: 05f numbering (this file §4); Part 2 lines 28-62, 317, 407-435, 533-595; 05e lines 44-45, 128-140, 218; blueprint 09 lines 809-853; claude/12 lines 1-30; claude/14 lines 24, 65, 73, 108, 181, 184; 08b:44-45; `infra/ai-region-guard/`; `.github/workflows/ci.yml`; `tools/ci-local.ts`. External (secondary; legal reading belongs to the owner's team): https://cms.law/en/are/legal-updates/uae-health-data-new-data-transfer-permissions , https://www.lw.com/en/insights/2021/08/UAE-Decision-on-Health-Data-Law-Provides-Clarity , https://www.globalcompliancenews.com/2021/07/21/united-arab-emirates-health-data-law-permitted-transfers-of-health-data-06072021/ , https://ksandk.com/data-protection-and-data-privacy/indias-new-cross-border-data-transfer-framework/ , https://dpdpactindia.in/dpdp-act/section-16/ . Vendor retention and model-region availability were not re-verified today: unverified.

### Classification

Build for launch: remove the guard and its CI step; keep the gateway, allow-list code, no-training and retention rules, the disclosure text and the least-privilege gateway role. Design the seam now: a per-tenant `ai.processing_scope` setting (only if the owner wants it). Not needed until measurements justify: any in-country AI infrastructure.

## 6. PADR-073 — M1 entry rule after the proof gap triage (AMENDMENT, ACCEPTED)

Status: ACCEPTED by the owner 2026-11-03 (section 7). Was: PROPOSED (2026-11-02). Amends claude/14 §2c (M1 entry, line 79) and the §4 M0 exit
(line 114). Nothing else. Under 05f > 05e > Part 2 it governs once accepted.

### Exact text that changes

- claude/14 line 79: "Full feature development (M1 onward) starts when every list (a) proof passes in CI." becomes:
  "M1 starts when every 'now' gap from the S17-27 triage is closed, and each list (a) proof is either PASS or
  'PARTIAL – criteria met except milestone-bound gaps' (PADR-073)."
- claude/14 line 114: "exit = list (a) green in CI" becomes "exit = the M1 entry rule in §2c (PADR-073)".
- claude/14 §2c, new bullet under production go-live: "Every list (a) proof is PASS in CI."
- `.claude/skills/plan-milestone/SKILL.md` step 1: same wording as line 79 (editing `.claude/` needs the owner's approval).
- `docs/status/PROOFS.md`: adds the result label "PARTIAL – criteria met except milestone-bound gaps".

### Decision

1. M1 may start once every "now" gap (S17-28 to S17-40) is closed.
2. A proof whose remaining gaps are all "feature" or "outside" is recorded as "PARTIAL – criteria met except
   milestone-bound gaps", with each gap listed next to its follow-up.
3. Each "feature" gap becomes a named task in the milestone that owns it and must close before that milestone's exit
   (not M1's exit unless M1 owns it).
4. Each "outside" gap gets an owner and a date on the owner-decision list.
5. No proof is called PASS while any gap is open.
6. Proofs that claude/14 §4 never re-runs later (A2, A3, A5, A11) reach PASS before M1 exit, or each remaining gap is
   tied to a named milestone task.
7. Every list (a) proof is PASS before production go-live.

### Problem/Context

Only A5 is PASS; the rest are PARTIAL (PROOFS.md). The triage (TASKS-S17 S17-27) shows many gaps cannot close without
M1–M8 features: the task model (A10 deadline tasks), the erasure ledger (A7 restore and rebuild), booking routes (A8 end
to end). Taken word for word, line 79 blocks M1 for ever: the proofs wait on features and the features wait on the proofs.

### Alternatives

- Keep the rule as written. Strongest case: nothing is built on weak foundations. But it cannot be met, so people would
  work around it quietly.
- Build stub features now to close the gaps. Strongest case: every proof turns green early. But each feature is built
  twice, and stubs are tested instead of product code.
- Drop the gate and start M1. Fastest, but nothing forces milestone-bound gaps to close; they would be forgotten.
- This rule: every gap has a home and a deadline, and PASS keeps its meaning.

### Reason

The rule splits gaps by who can close them and when. Platform work that can be done now is done now; every other gap
is tied to a named milestone exit, and claude/14 §4 already re-runs most proofs on product code at those exits.

### Trade-offs

M1 starts with proofs that are honestly PARTIAL. Some risk moves from M0 to later milestone exits, which get heavier.

### Risks

- A gap gets lost. Mitigation: every gap has a follow-up id in the triage table and in PROOFS.md; the milestone exit lists it.
- "Milestone-bound" becomes a dumping ground. Mitigation: the class needs a named feature and milestone; the independent
  reviewer checks it.
- A11 has no later re-run in claude/14 §4 and has AWS-bound gaps (load-balancer and WAF logs, also B12); point 6 covers it.

### Operational Impact

PROOFS.md gets the new label and follow-up ids. `/plan-milestone` adds the inherited gaps to each milestone's task file.
The owner-decision list gets dates.

### Security/Scalability Impact

None at runtime. Isolation, privacy and silent-failure gaps that need only platform code are all "now", so they close
before M1 starts. Point 7 keeps real patient data out until every proof passes.

### Future Migration Path

When every proof reaches PASS, the PARTIAL label goes away and line 79 can return to its original wording.

### Sources (read 2026-11-02)

claude/14 §2(a) lines 41–53, §2c line 79, §4 lines 114–160; `docs/build/TASKS-S17.md` S17-27 "Triage (2026-11-02)";
`docs/status/PROOFS.md`. No outside facts used.

### Classification

Build for launch (applies now). Build-process rule: no runtime setting, tenant configuration or code path.

## 7. Owner decisions of 2026-11-03 (the Stage 17 owner-decision list closed)

Status: ACCEPTED by the owner 2026-11-03 ("go with recommended"; answer every pending question so the build has no
blockages). Each line takes the recommendation already written on the owner-decision list (`docs/status/STAGE17.md`)
or in the task files. Nothing here changes an accepted decision except the recorded change in 7.2, which tightens
PADR-071 in the direction its own recommendation gave. Under 05f > 05e > Part 2 these govern.

### 7.1 Decisions taken

| # | Question (source) | Decision |
|---|---|---|
| 1 | PADR-069 stack choices and the own dispatcher (owner list 1) | Accepted. |
| 2 | PADR-069 item 2: TypeScript 5.9.3, not 6.0 (owner list 2) | Accepted; move up when openapi-typescript supports 6.x. |
| 3 | PADR-070 staff UI, with the item 1 change (React Router 7) (owner list 5, 15) | Accepted. The React Router 8 upgrade is a small dependency task when 8.x is stable for our stack. |
| 4 | PADR-057 C: add the UI gates (axe, keyboard flows, own-origin requests, screenshots, bundle budget, token contrast) (owner list 6) | Accepted. |
| 5 | Q-056 staff-UI languages at launch (owner list 7) | English at launch, built and tested i18n- and RTL-ready (pseudo-locale and RTL tests in CI). Arabic when a customer needs it; the `@lingui/core/macro` move (UI0 open item S10) is done before any second catalogue is filled. |
| 6 | Product name, logo; 21st.dev membership (owner list 8) | Placeholder name and logo until the owner supplies them; free 21st.dev tier only. |
| 7 | PADR-071 heading (triage b) | ACCEPTED (it was accepted 2026-10-23); see 7.2 for the admin sign-in question. |
| 8 | PADR-072 AI region guard removal | Accepted. |
| 9 | PADR-073 M1 entry rule (owner list 16) | Accepted. M1 may start. |
| 10 | Stage 17 close (owner list 11, first part) | Stage 17 closes as BUILT, NOT READY; open proof gaps carry into milestones under PADR-073. |
| 11 | Staff invite e-mail (triage a; closes A2 C3) | Built in M1. |
| 12 | `crm_router` column allowlist in `tools/checks/db-catalog.ts` (triage c; A1; owner list 11b) | Approved as a release gate. |
| 13 | A6 criterion-8 check (triage d) | Stays a Vitest test in the `npm test` release gate; no `tools/checks` gate. |
| 14 | A4 h: who the engine acts as at delivery (triage e) | The engine acts as the system; no publisher Membership re-check at delivery. Publishing still needs the permission at publish time. |
| 15 | A10 11a: `crm_app` can insert routes | Move route writes to a narrow role, done with the vendor sign-in callback that creates routes (M5 lead ads; M4 for WhatsApp numbers). Until then no route-creating endpoint exists. |
| 16 | A10 11c: PostgreSQL 16 allowance in `tools/dev-setup.ts` and the `uuidv7` stand-in in `tools/db/` | Revert to PostgreSQL 18 only (task M1-02b). |
| 17 | A10 11d: public hosted-form key lookup without a tenant in the request | Decide the mechanism in M5 with the hosted-form endpoint; it must use an approved policy from `tools/checks/db-catalog.ts` and return only the route identifiers. |
| 18 | A10 11e: the app role can undo an opt-out | Opt-out records become append-only for `crm_app` (no UPDATE or DELETE); a new consent is a new record with its source. Built in M1-04 with consent. |
| 19 | A8: deadlock-free lock order is a convention | Add a repo rule: occupancy rows are written only through the one locking writer in `src/platform/booking/commands.ts` (task M1-02b; `tools/checks/` change approved). |
| 20 | UI0 P4: stale file name in a `tools/checks/repo-rules.ts` message | Approved; fixed in M1-02b. |
| 21 | S17-34 point 3: record the action attempt before the provider call | Decided with M6, when the first real messaging action exists; until then at-least-once with the vendor key stays. A4 keeps this gap bound to M6. |
| 22 | Ledsak comparison: IP Restrictions and Product Catalogue (owner list 12) | M9 for both. Custom Entities later. |
| 23 | Config-driven four-level navigation framework (owner list 13) | The first M1 UI task, before screens. |
| 24 | Industry-neutral branding (owner list 14) | Accepted. Staff UI labels are generic by default (Contacts, Companies, Leads, Deals, Activities/Tasks) and tenant-configurable; the dental vertical is configuration. API and entity names stay the PADR-013/014 core names (Inquiry shows as "Leads" by default). |
| 25 | Q-055 Unite consume-once records | Decided at that part of the Unite milestone (as the owner set on 2026-10-15). |
| 26 | Q-052 payment provider | Decided before the billing milestone (deferred 2026-10-16). |
| 27 | Q-018 revenue before verification; Q-051 first tenant's peak | Mentor defaults stay in force (revenue hidden until the link is verified on test data; PADR-055 E design numbers). |

### 7.2 Recorded change to PADR-071: stronger sign-in for tenant admins and operator support access

Decision: tenant admins and operator support access must add a second factor to the e-mail one-time code: a passkey
(WebAuthn), with an authenticator app (TOTP) as the fallback. Ordinary staff keep the e-mail code at launch. Built
behind the existing identity-provider seam before production go-live, planned with M9 (tenant settings and admin).

Problem/Context: PADR-071 records single-factor sign-in as a launch exception to PADR-039 (MFA/AAL2) and left open
whether admins and operators get a stronger method. These accounts can change permissions, export data and reach every
Location, so one stolen mailbox would expose a whole tenant.

Alternatives: e-mail code for everyone (simplest, matches today's system, but one mailbox opens a tenant); a second
factor for everyone (strongest, but heavy for front-desk staff at launch); Keycloak now (rejected in PADR-071).

Reason: the risk sits with a few powerful accounts; a second factor for them only costs little and closes most of it.

Trade-offs: admins enrol a passkey or app; a recovery path (operator-verified reset, audited) is needed.

Risks: lost devices lock admins out (mitigated by two registered factors and the audited reset); a bug in the new
factor check locks everyone out (mitigated by the seam's tests and a per-tenant switch during rollout).

Operational Impact: enrolment at tenant setup; support runbook for resets.

Security/Scalability Impact: meets PADR-039 for privileged accounts; no scale impact.

Future Migration Path: the same seam later serves Keycloak or an external identity provider; staff-wide MFA can be
switched on per tenant.

Sources: PADR-071 recommendation text (section 4); PADR-039; owner list item 10.

### 7.3 Owner actions and facts (not decisions; none blocks M1)

| Item | Needed by |
|---|---|
| AWS accounts (production, non-production, backup; Hyderabad enabled) for list (b) and A11 load-balancer/WAF logs | Before list (b) proofs; before go-live |
| GitHub: fix Actions billing; buy Pro (or make the repository public after a secret and personal-data review) for CodeQL and a required `release gates` check | As soon as possible; local `npm run ci` is the gate until then |
| Meta facts: webhook body maximum; whether a wamid encodes the phone number (A10). The mentor checks Meta's documentation first; the owner confirms anything it leaves open | Before M4 |
| Unite sandbox or the clinic's written agreement to the controlled live proof (Q-046 B; A9 live) | Before M3 exit |
| First tenant's WhatsApp number (Q-042), Meta access (Q-043) | Before M4 / M5 onboarding |
| Sample Ledsak export (column headers or made-up rows) and the meaning of its source field (Q-020/Q-031) | Before M12 imports |
| Assistant content (Q-049) | Before the assistant is enabled |
| Product name and logo | Any time; placeholder until then |

### 7.4 Knowledge snapshot follow-up

`docs/knowledge/` is not edited. At the next `/sync-knowledge` the owner refreshes: claude/14 line 79, line 114 and
§2c (PADR-073); 05_CRM_DECISIONS_INDEX rows 069-073 (accepted); 08b Q-054 (done), Q-056 (decided).

---

## 8. PADR-074 — A2: a running handler finishes, but its result is withheld from a removed member (AMENDMENT, ACCEPTED)

Status: ACCEPTED (2026-11-12, owner's choice: option (c) of `docs/status/M1-CLOSE.md` §6 item 1). One point waits for the
owner's confirmation: naming the build task now as M6 exit item **A2-F** (Decision 5), so the gap meets PADR-073
point 6 today. Amends the A2 pass criterion in claude/14 §2(a) (line 44) and its copy in claude/15 (lines 946-947).
Refines, does not change, PADR-039 (05c line 124) and PADR-049 (05d line 27): both already say user-started work
re-checks the Membership and permission at delivery; this record says where that check sits and what "delivers nothing"
means for a handler that is already running. Under 05f > 05e > Part 2 it governs.

### Exact text that changes

- claude/14 line 44, A2 criterion: "a job started before removal delivers nothing" becomes "a queued or new job of a
  removed member is dropped before it runs; a job already running when the Membership is removed may finish, but its
  result is never handed to, or made readable by, the removed member (Membership and permission checked again at the
  completion and delivery fence, PADR-074)".
- claude/15 lines 946-947: the same words replace "a job started before removal delivers nothing (Membership re-check
  at delivery)".
- claude/14 §4 M6 Exit (line 144), add: "A2 delivery fence on product code (PADR-074, M6 exit item A2-F)".
- PADR-039 (05c line 124): no text change. Reading recorded here: "before delivering or committing a result" means the
  result meant for the person; the job's own platform records (its state, attempt, audit, and the record of any
  external effect already made) still commit, fenced by attempt as today.
- `src/platform/work/index.ts` line 297, the comment "A removed person's work delivers nothing", is corrected in the M6
  task (it is true only for work that has not started).

These snapshot lines are changed at the next `/sync-knowledge`; `docs/knowledge/` is not edited.

### Decision

1. Unchanged: a queued or new user-started work item whose Membership is gone is dropped before its handler runs
   (`dropped`, `membership_removed`), as built in S17-09.
2. A handler already running when the Membership is removed is not cut off. It finishes its work.
3. At the completion and delivery fence (the step that hands a result to the person: a file, a download link, a
   notification, an in-app message), the platform checks the Membership and the kind's permission again, in the same
   transaction that records completion. If either is gone:
   - nothing is handed to the person and nothing is made readable by them;
   - a result that holds patient data is deleted (PADR-039, unchanged);
   - the item still ends with its work recorded, with `membership_removed` as the reason; the exact state name is
     chosen in the M6 task (no new state is decided here);
   - external effects already made stay recorded through the PADR-005 states; nothing is undone silently.
4. Scope: only work items that carry a Membership ID (user-started). System work is unchanged: workflow runs act as the
   tenant's automation actor (05d line 136; 05f §7.1 #14: no publisher re-check at delivery).
5. Where it is built: M6 exit item **A2-F "delivery fence"**. Until then A2 is "PARTIAL – criteria met except
   milestone-bound gaps", with this one gap. Rule until the fence exists: no user-started work kind that hands a result
   to a person ships before A2-F. If one is needed earlier, A2-F moves to that milestone.
6. Layers:
   - Core platform capability: the check, in `src/platform/work` (one place, like today's pre-run check).
   - Domain logic: each kind marks which step is its "delivery".
   - Tenant configuration: none. No tenant can turn the fence off.
   - Reusable platform capability and vertical module: none.

### Problem/Context

The A2 criterion says "a job started before removal delivers nothing". The S17-24 test (`test/proofs/a2-identity.test.ts`
214-250) shows a handler already running when the Membership is removed finishes and delivers. Read word for word, that
is a gap, and PADR-073 point 6 blocks the M1 exit on it. Three readings were put to the owner (M1-CLOSE §6 item 1).

### Alternatives (strongest case for each)

- (a) Narrow the criterion to queued and new items only. Strongest case: A2 can be PASS now with no new code. Cost: the
  result of a running export may reach a removed member, which is exactly the patient-data exposure A2 exists to stop.
- (b) Cut the running handler off at removal. Strongest case: nothing at all happens after removal. Cost: half-done
  external calls, which fencing, `submitting` and `outcome_unknown` (PADR-005, 049) exist to avoid. It also needs
  cancellation inside every handler.
- (c) Chosen: finish the work, check again at the fence, withhold the result. Strongest case: it closes the exposure
  without breaking external calls, and it is what PADR-039 and PADR-049 already ask for.

### Reason

The risk is a removed person getting patient data, not the work being done. Checking at the moment of hand-over closes
that risk at one point in the platform, keeps the at-least-once rules intact, and needs no change in handlers.

### Trade-offs

- Work is done whose result nobody receives (wasted compute; small).
- A2 stays PARTIAL until M6.
- The window between the fence check and the person opening the result is not covered by this fence. It is covered by
  the existing rule that links point into the app, which checks access again (PADR-039).

### Risks

- A kind that hands over its result outside the fence (a handler that sends mail itself). Mitigation in A2-F: delivery
  only through the platform step, plus a repo rule or test that fails on a direct send from a user-started kind.
- A user-started kind with a deliverable ships before M6 without the fence. Mitigation: Decision 5's rule.
- Membership removed after the fence but before the person reads the result. Mitigation: in-app links re-check at use
  (already built for e-mailed links, M1-16).

### Operational Impact

- One more database read per completion of a user-started item.
- Withheld results are visible as items with reason `membership_removed`.
- No new runbook.

### Security/Scalability Impact

- Closes the last A2 exposure path for user-started work.
- Isolation unchanged (tenant from the work item, PADR-019).
- The cost is one small indexed read per item.

### Future Migration Path

If background jobs ever become long (hours), add lease-time Membership checks so they stop early. That would be a
saving, not a security need, since the fence already protects the result.

### Sources (read 2026-11-12)

No outside facts used. Repository only: claude/14 lines 44 and 141-144; claude/15 lines 946-947; 05c line 124
(PADR-039); 05d lines 14-27 and 136 (PADR-049, PADR-051); 05a line 206 (PADR-005 Stage 08 note); 05f §7.1 #14;
`src/platform/work/index.ts` 290-324; `test/proofs/a2-identity.test.ts` 214-275; `docs/status/PROOFS.md` lines 12 and
90; `docs/status/M1-CLOSE.md` §6 item 1.

### Classification

- Build for launch: the fence (M6 exit item A2-F), before any user-started kind with a deliverable.
- Design the seam now: the "delivery step" marker on work kinds.
- Not needed until measurements justify: lease-time checks for long jobs.

### Follow-ups (not done here)

- M6 task A2-F, with its test change: `a2-identity.test.ts` line 242 (`delivered` contains `mid`) flips. The test must
  separate "handler ran" from "result handed over" and add a permission-removed case.
- At `/sync-knowledge`: claude/14 lines 44 and 144, claude/15 lines 946-947, 05_CRM_DECISIONS_INDEX rows 074-075.

## 8.1 Amendment 1 to PADR-074: A2-F is proven on product code by the first result-handing kind, not at the M6 exit (AMENDMENT, ACCEPTED by the owner 2026-12-06 (backlog approval), recorded 2026-12-07)

Amends PADR-074 Decision 5, its "Exact text that changes" line 594 and its Classification line 689. The amendment only
moves WHEN A2-F is proven on product code. The rule in Decision 5 stays as it is, and so do Decisions 1-4 and 6 and
PADR-082 point 5. Under 05f > 05e > Part 2 it governs.

### Exact text that changes

- 05f 594: "claude/14 §4 M6 Exit (line 144), add: "A2 delivery fence on product code (PADR-074, M6 exit item A2-F)"."
  becomes "claude/14 §4 M6 Exit (line 144), add: "A2 delivery fence built and mandatory in `src/platform/work`
  (PADR-074, M6 item A2-F); its proof on product code is item A2-F-adopter (PADR-074 §8.1)"."
- 05f 618: "5. Where it is built: M6 exit item **A2-F "delivery fence"**." becomes "5. Where it is built: M6 item
  **A2-F "delivery fence"** (built). Where it is proven on product code: item **A2-F-adopter**, an exit item of the
  milestone that builds the first result-handing kind (§8.1)."
- 05f 620: "If one is needed earlier, A2-F moves to that milestone." becomes "That kind is A2-F's first product-code
  adopter, and its milestone does not exit until A2-F-adopter is closed (§8.1)."
- 05f 689: "Build for launch: the fence (M6 exit item A2-F), before any user-started kind with a deliverable." becomes
  "Build for launch: the fence (A2-F, built in M6); its first product adopter (A2-F-adopter) together with the first
  user-started kind with a deliverable."
- 05f 1473 (PADR-082 point 5.4): no text change. The words "an M6 exit item" now mean the fence itself, which M6 built.
- Status files, in the same change: `docs/status/PROOFS.md` A2 rows, `docs/build/TASKS-M6.md` M6-02,
  `docs/status/M6-CLOSE.md` row M6-02. The gap's owner becomes "A2-F-adopter, the milestone of the first
  result-handing kind". At `/sync-knowledge`: claude/14 line 144 and 05_CRM_DECISIONS_INDEX row 074.

### Decision

1. The fence (`ctx.deliverIn`, both halves, `deliverPermission`, `deleteWithheldResult`, `withheld`) is M6 work and is
   done. It is proven on test kinds (`test.user_export`, `test.slow_export`; `test/proofs/a2-identity.test.ts`).
2. The proof on product code becomes the named item **A2-F-adopter**. The first user-started work kind whose only
   effect is to hand a result to the person who started it (an export, a report, a download link) adopts the fence.
   Whichever milestone builds that kind carries A2-F-adopter as an exit item. `/plan-milestone` adds it to that
   milestone's task file.
3. Unchanged rule: no user-started kind that hands a result to a person ships without `deliverIn`. Such a kind
   declares `deliverPermission`, which makes the fence mandatory for it (`FenceRequired`, `fence_bypassed`).
4. A2 stays "PARTIAL – criteria met except milestone-bound gaps" with this one gap. It is carried past M8.
5. Layers: unchanged from PADR-074 Decision 6. The core platform capability is built. Domain logic is the adopting
   kind marking its delivery step. Tenant configuration: none.

### Problem/Context

PADR-074 Decision 5 put the proof on product code at the M6 exit. The fence is built, but the only kinds that exist
today write to the outside first and hand over an answer last (`leadads.page_request`, the WhatsApp connection
requests). Withholding at the hand-over would leave a Page really connected while the screen says it failed
(TASKS-M6 M6-02, "2026-12-05" item 4). No result-handing kind exists, so the M6 exit cannot be met unless one is
built only for the proof. On 2026-12-06 the owner approved the "backlog till M8" through an `/orchestrate`
multiple-choice question. That backlog said: "M6-02's export adopter carries past M8."

### Alternatives (strongest case for each)

- Keep the M6 exit. Strongest case: A2 reaches PASS sooner. Cost: M6 cannot close, or an export is built early just
  for the proof.
- Prove it on a connection kind. Strongest case: it uses code that exists. Cost: it shows a false result to the clinic.
  Already tried and reverted on 2026-12-05.
- Chosen: name the gap and bind it to the first kind that needs the fence. Strongest case: the proof runs on the real
  kind that carries the risk, at the moment that risk first exists.

### Reason

The exposure A2 guards against (a removed person receiving a result) only exists once a result-handing kind exists.
Proving the fence on that kind, at that time, tests the real path and builds nothing twice.

### Trade-offs

- A2 stays PARTIAL longer, past M8.
- The gap is tied to an event, not to a milestone named today.

### Risks

- A new result-handing kind ships without declaring `deliverPermission` and uses plain `completeIn`. The platform
  makes the fence mandatory only for declaring kinds, and no repo check exists yet (the "repo rule or test" in
  PADR-074 Risks is not built). Mitigation: `/plan-milestone` and the `isolation-auditor` ask of every new
  user-started kind, "does it hand a result to the person who started it?". A repo check is added with
  A2-F-adopter.
- Go-live arrives before any result-handing kind exists. Then A2 cannot reach PASS, and PADR-073 point 7 blocks
  go-live. **Decided 2026-12-07 (owner delegated "take the recommended decision", STAGE17 item 39): yes, A2 blocks
  go-live in that case**; PADR-073 point 7 is unchanged.

### Operational Impact

The M6 close (M6-19, M6-21) no longer waits on A2-F. `/plan-milestone` checks for the first result-handing kind.
No runtime change.

### Security/Scalability Impact

None at runtime. The fence and its mandatory rule are unchanged, and no kind that could leak a result exists today.

### Future Migration Path

When A2-F-adopter passes and no other A2 gap is open, A2 becomes PASS and this note is history.

### Sources (read 2026-12-07)

No outside facts used. From the repository: 05f 407-487 (PADR-073), 577-697 (PADR-074), 1469-1499 (PADR-082 point 5);
`docs/build/TASKS-M6.md` 84-211 (M6-02) and 317-324 (the backlog approval); `src/platform/work/registry.ts` 43-131;
`src/platform/work/index.ts` 379, 500-516; `docs/status/PROOFS.md` A2 rows; claude/14 lines 44 and 144; the owner's
`/orchestrate` answer of 2026-12-06 (the "backlog till M8").

### Classification

- Build for launch: A2-F-adopter, with the first result-handing kind. The fence itself is built.
- Design the seam now: a repo check that flags a user-started kind handing over a result without `deliverPermission`.
- Not needed until measurements justify: none new.

## 9. PADR-075 — A11: Keycloak events leave the criterion while no external identity provider is used (AMENDMENT, ACCEPTED)

Status: ACCEPTED (2026-11-12, owner's choice: `docs/status/M1-CLOSE.md` §6 item 2). Amends the A11 criterion
(claude/14 line 53) and suspends the Keycloak part of 05e §2.7 fix 4 (05e line 52). Follows PADR-071 (own e-mail
one-time-code sign-in at launch; Keycloak later, 05f §4). Under 05f > 05e > Part 2 it governs.

### Exact text that changes

- claude/14 line 53: "PostgreSQL logs (`log_error_verbosity = terse`) and Keycloak events (redacted)" becomes
  "PostgreSQL logs (`log_error_verbosity = terse`) and, when an external identity provider is in use, its events
  (redacted) (PADR-075)".
- 05e line 52 (§2.7 fix 4): "Keycloak event redaction" and the Keycloak part of "the privacy test scans these log
  groups too" are suspended while no external identity provider is used. The PostgreSQL, load-balancer, WAF and
  search-URL parts are unchanged.
- Blueprint 09 line 412 "Keycloak events redacted (05e §2.7)": already overtaken by PADR-071; at the next refresh read it
  as "an external identity provider's events redacted, when one is added".

### Decision

1. The A11 criterion does not include Keycloak events while the platform uses no external identity provider.
2. The scanner keeps its Keycloak source ready (PADR-071 Operational Impact, 05f line 276). It stays out of
   `PRIVACY_SCAN_REQUIRE` until then.
3. The criterion comes back, for that provider's events, when an external identity provider (Keycloak or another
   OpenID Connect issuer) is added (PADR-071 Future Migration Path step 2). Adding the provider and putting its events
   into the A11 criterion and `PRIVACY_SCAN_REQUIRE` are one task.
4. Unchanged: load-balancer and WAF logs stay in the criterion, bound to M14 exit (list (b), B12).
5. Layers: core platform capability (the privacy scan, a release gate). No tenant configuration, domain logic or
   vertical part.

### Problem/Context

A11 lists "Keycloak events (redacted)", added by 05e §2.7 fix 4 when Keycloak was the identity provider. PADR-071
removed Keycloak from launch, so there are no Keycloak events to scan. The criterion cannot be met, and PADR-073 point 6
blocks the M1 exit on it.

### Alternatives (strongest case for each)

- Keep the criterion and bind it to a named task. Strongest case: the text never changes. But there is nothing to
  scan until a provider exists, so the task would sit open with no date.
- Run a Keycloak container in CI only to scan its events. Strongest case: the scanner is proven now. But it tests a
  system the product does not use, at the cost of the CI container PADR-071 removed.
- Chosen: drop it while unused, bring it back with the provider. The scan covers what exists, and the trigger to
  restore it is clear.

### Reason

A release gate should test the running system. The sign-in path that does exist logs through the one logger and the
mail helper, and those app logs are already scanned.

### Trade-offs

- The Keycloak scanner source is not proven against real Keycloak events until a provider is added.

### Risks

- An external provider is added later and its events are never scanned. Mitigation: Decision 3 ties the two in one
  task; the PADR-071 migration path names this record.

### Operational Impact

None now. A11 takes "PARTIAL – criteria met except milestone-bound gaps" (the only gap left is load-balancer and WAF
logs, M14).

### Security/Scalability Impact

No change at runtime. Identity personal data (staff e-mail) stays covered through the app-log scan (PADR-071 Risks).

### Future Migration Path

When a provider is added, restore the criterion text for that provider and add its source to `PRIVACY_SCAN_REQUIRE`
(a `tools/checks/` change, owner approval).

### Sources (read 2026-11-12)

No outside facts used. Repository only: claude/14 line 53; 05e lines 47 and 52; 05f lines 187-216 and 272-289
(PADR-071); blueprint 09 line 412; `docs/status/PROOFS.md` lines 21, 33 and 94; `docs/status/M1-CLOSE.md` §6 item 2.

### Classification

- Build for launch: nothing new.
- Design the seam now: the ready scanner source.
- Restored with the external identity provider (not on a measurement trigger).

## 10. PADR-076 — Service relationship: refreshed inside the booking transaction, not from Scheduling's events (AMENDMENT, ACCEPTED by the owner 2026-11-30 as the interim, Alternative C)

Status: PROPOSED, awaiting the owner (drafted 2026-11-14 after the independent M2 review, which found this a medium: an accepted decision changed without a record). Amends PADR-033 (05b lines 420, 421 and 425; ACCEPTED 2026-10-14, consolidated reading 05e §4 row 033). Refines PADR-008 and PADR-016 (module boundaries) for this one projection. Under 05f > 05e > Part 2 it governs once accepted.

### Exact text that changes

- 05b line 420: "built from Scheduling's published Booking events; staff-assigned entries feed the same table. Scheduling does not know it exists." becomes "refreshed inside the same transaction as every booking write, by one platform call (`refreshServiceRelationships`) made from Scheduling's booking commands; staff-assigned entries feed the same table. Scheduling knows only that one call, not the table (PADR-076)."
- 05b line 421: "N is a platform-bounded, versioned tenant parameter" is unchanged. Added: "A change of N rebuilds the tenant's `booking_derived` rows through the rebuild work kind (origin `parameter_change`, no business events), because `valid_until` is stored with N already added (PADR-076)."
- 05b line 425: "rebuilt after restores and on demand" is unchanged. Added: "through one per-tenant rebuild work kind; it runs once for existing bookings before the first tenant whose Locations use Scheduling goes live (PADR-076)."
- 05b line 437 (Stage 05 note, break-glass part): see PADR-077.

These snapshot lines change at the next `/sync-knowledge`. `docs/knowledge/` is not edited.

### Decision

1. As built (M2-08): every booking command calls `refreshServiceRelationships(tx, clock, target)` after its write, in the same tenant transaction. Callers: `createBooking` (`src/platform/booking/commands.ts:186`), `addAttendee` (238, 253), `rescheduleBooking` (312), `cancelBooking` (348), `recordAttendance` (451), and the Contact merge `reassignAttendees` (556). The import is at line 15.
2. The derivation runs in one SQL statement (`project`, `src/platform/relationship/index.ts:61-96`). It serves both the incremental refresh (111-134) and the full rebuild (`rebuildServiceRelationships`, 137-139), so "rebuild equals incremental" holds by construction. A per-Contact advisory lock, taken in id order (98-104), stops two concurrent bookings of one Contact from writing a stale result. Erased Contacts get no row (78-79). The erasure hook deletes rows under the same lock (142-155). Validity is compared at access time (172). There is no expiry job.
3. N stays 12 months for now (`RELATIONSHIP_MONTHS`, `relationshipMonths(tx)` seam, index.ts:27-28). Before the first tenant whose Locations use Scheduling goes live, it becomes the tenant parameter `relationship.months` in the existing registry (`src/platform/parameters`). Platform bounds and the default are an owner question (recommended: bounds 1–60, default 12). The registry gains a `months` unit (today it allows `days | hours | count`, parameters/index.ts:19).
4. A rebuild work kind, `relationship.rebuild` (per tenant), is built before that same go-live. It declares pool (d), low priority, ordering key = tenant, expiry, pause behaviour (held while the tenant is paused), retry, lease, timeout and dead-letter owner (platform operator), as AGENTS.md requires. It is enqueued: (a) after a restore; (b) on an operator command; (c) by a change of `relationship.months`, with origin `parameter_change` and no business events, like `src/modules/inquiry/inactivity.ts`; (d) once after migration 000032, when the last old app copy has stopped (the table starts empty for bookings made before it).
5. Layers: core platform capability: the projection, its lock and its rebuild (`src/platform/relationship`). Domain logic: the validity rule (which attendee states count). Tenant configuration: N only, inside platform bounds. Reusable platform capability: the same projection serves doctor–patient, agent–client and stylist–client. Vertical module: only the permission that uses it (`clinical_record.view`, unchanged). Not dynamic: the rule itself and the lock order.

### Problem/Context

PADR-033 says the projection is built from Scheduling's published events and that Scheduling does not know it exists. M2-08 built it as a direct call from the booking commands. The deviation was noted in the task file (TASKS-M2, M2-08) but never recorded as a decision. The review also found that N is a constant and that nothing calls the rebuild. A second finding: the projector stores `valid_until = last attended_at + N` when the row is written (`src/platform/relationship/index.ts:67-71`), while PADR-033's Stage 04 note (05b:436) says the current N always applies at access time, so a change of N must also rebuild the rows.

### Alternatives (strongest case for each)

- (a) Event-driven projection: a consumer of `booking.*` and `attendance.changed`, as PADR-033 says. Strongest case: clean ownership, because Scheduling imports nothing from Identity & Access. Costs: events are optional in the commands (`emitBooking` returns early when no event sink is passed, commands.ts:51); the merge (`reassignAttendees`, 539-558) emits no booking event; import, restore and migration origins never emit events (AGENTS.md; `src/platform/automation/registry.ts:8`). So the projection would silently miss merges, imports and any caller without a sink. Between the commit and the event drain, a doctor is denied a patient they were just booked with. PADR-033 accepts a lag for polled Unite bookings, but here the CRM owns the booking, so the lag would be self-made.
- (b) Read view over `booking_attendee` at query time. Strongest case: always consistent, no table to maintain. PADR-033 already rejected it: the scope filter runs inside every list, search and export, with a join into another module's tables on every row.
- (c) Chosen: a same-transaction call. The relationship commits or rolls back with the booking. No write path can be missed, the merge and erasure hooks share one lock, and the rebuild uses the same SQL.

### Reason

Access control on health data must not depend on a step that can be skipped. A same-transaction call covers every writer, including merge and the future import, and leaves no ordering gap. Failing closed (PADR-033) then only has to cover the polled external-system lag, as intended.

### Trade-offs

- Scheduling's commands depend on `src/platform/relationship`. Both are under `src/platform/`, so `.dependency-cruiser.cjs` allows it (its rules forbid platform importing modules, core importing verticals, module internals, and cycles). `npm run boundaries` passes.
- The projector reads Scheduling's tables (`platform.booking`, `booking_attendee`, `booking_resource`) directly. This is the cross-module read PADR-033 warned about when it rejected (b). The difference: it runs once per write, not inside every list. This record accepts it for this projection only. The SQL stays in one file.
- Each booking write does a bit more work (one lock per attendee and one upsert).
- A future external booking writer (the M3 Unite adapter) must go through these commands (claude/14 already requires that). A direct table write would skip the projection.

### Risks

- A new writer of `booking_attendee` outside `commands.ts` skips the refresh. Today only commands.ts inserts attendees. Mitigation: a repo rule, like the occupancy-writer rule of 05f §7.1 #19 (a `tools/checks/` change, owner approval).
- N changes but rows keep the old N, until the work kind of Decision 4 exists.
- The table is empty for bookings made before 000032, until the one-time rebuild runs. Harmless today because no production tenant exists.
- Open low: on a shared booking, the merge keeps the loser's row.
- The parameter registry has no unit for months or minutes (`'days' | 'hours' | 'count'`): two units must be added.

### Operational Impact

- A runbook line: "after a restore, enqueue `relationship.rebuild` for the tenant".
- An operator command to enqueue it on demand.
- The setup check for Resource-to-Membership links is unchanged (`?crm_link=missing`).

### Security/Scalability Impact

- Access cannot run ahead of or behind the bookings the CRM owns.
- Isolation is unchanged: the table is under RLS (migration 000032), and the lock key includes the tenant.
- Cost per write is bounded by attendees per booking (at most 50). The rebuild is per tenant, in pool (d).

### Future Migration Path

If Identity & Access is ever split from Scheduling, replace the call with an outbox consumer that covers every origin, including merge and import. The derivation SQL and the rebuild stay as they are.

### Sources (read 2026-11-14)

No outside facts used. Repository only: 05b lines 416-439 (PADR-033); 05e §4 row 033; `src/platform/relationship/index.ts`; `src/platform/booking/commands.ts`; `src/platform/parameters/index.ts`; `src/modules/inquiry/inactivity.ts`; `.dependency-cruiser.cjs`; `migrations/committed/000032-*.sql`; `docs/build/TASKS-M2.md` (M2-08); the independent M2 review (2026-11-14).

### Classification

- Build for launch: the same-transaction refresh (built); before the first Scheduling tenant, the tenant parameter N and the `relationship.rebuild` work kind with its one-time run.
- Design the seam now: the `relationshipMonths(tx)` seam (built).
- Not needed until measurements justify: an outbox-based projection.

### Follow-ups (not done here)

- Task (before the first Scheduling tenant): parameter `relationship.months` with a `months` unit, plus the `relationship.rebuild` work kind, with isolation tests.
- At `/sync-knowledge`: 05b lines 420, 421 and 425; index row 033/076; AGENTS.md and STAGE17.md "next number" becomes PADR-079.

## 11. PADR-077 — Break-glass is a per-Contact, time-limited grant on the existing Membership (AMENDMENT, PROPOSED, awaiting the owner)

Status: PROPOSED, awaiting the owner (drafted 2026-11-14; the review rated it low/medium). Amends PADR-007 (05a lines 248 and 254; ACCEPTED 2026-10-14, 05e §4 row 007) and the break-glass part of the PADR-033 Stage 05 note (05b line 437). Operator support access (PADR-023: temporary, tenant-approved, read-only Membership) is unchanged.

### Exact text that changes

- 05a line 254: "it is a temporary scope grant on the existing Membership (with reason, expiry and audit)" becomes "it is a time-limited grant for ONE Contact, kept in `iam.break_glass_grant` and keyed to the existing Membership (reason code and note, expiry, revocation, audit on every read); it opens only that Contact's own record, never lists, search, writes or other modules' sub-routes (PADR-077)".
- 05a line 248 (Stage 02 note): "break-glass and platform operator support access reuse the same primitive — a temporary Membership" is read as "operator support access uses a temporary Membership (PADR-023); break-glass uses the per-Contact grant (PADR-077)".
- 05b line 437: "a temporary scope grant on the existing Membership" becomes "a per-Contact grant on the existing Membership (PADR-077)".

### Decision

1. As built (M2-09): table `iam.break_glass_grant`: tenant RLS, foreign key to `iam.membership`, `reason_code` in emergency / covering_colleague / referral / other, `note` of 1–300 characters, `expires_at > created_at`, no delete; `crm_app` updates only `revoked_at`, `last_alerted_at` and `note` (migration 000032). Logic in `src/platform/policy/break-glass.ts`: default 60 minutes, maximum 240. The note is never returned. Grants are compared at access time. Erasure replaces the note with a marker and ends the grants.
2. A grant opens exactly one door: `GET /v1/contacts/{id}`, and only while the caller still holds `break_glass.use` (`src/modules/contact/routes.ts`). Lists, search, writes and other modules' Contact sub-routes are not opened. Every read writes an audit row (ids only).
3. The alert is a log event plus a counter, sent after commit, at most one "used" alert per grant per 10 minutes. The counters `break_glass_granted_total` and `break_glass_used_total` are in a registry that nothing exports: no metrics route exists in `src`. Until there is one, the log line is the alert. Recommendation: export the counters with an alarm as soon as the API metrics endpoint exists, and before the first real tenant.
4. Layers: core platform capability: the grant table, the access-time check, the audit and the alert. Tenant configuration: who holds `break_glass.use`. Domain logic: the reason codes. Vertical module: none. Not dynamic: the maximum duration and the alert interval.

### Problem/Context

PADR-007's Stage 05 note asked for "a temporary scope grant on the existing Membership". A scope on the role assignment widens a whole permission, for example `contacts.view` at a Location, across lists, search and exports. For a doctor who needs one patient's record in an emergency, that is far more than the need.

### Alternatives (strongest case for each)

- (a) A temporary scope on the role assignment, as written. Strongest case: no new table; it reuses the scope machinery and one enforcement point. Cost: it opens every list and search the scope covers, it is hard to audit per patient, and reverting a role assignment is riskier than ending a row.
- (b) A second temporary Membership (the Stage 02 reading, the PADR-023 primitive). Strongest case: the same primitive as operator access. Already rejected in Stage 05: it splits one person's identity and history.
- (c) Chosen: a per-Contact grant keyed to the existing Membership. It is the smallest blast radius (one record), each read is audited against one patient, and ending a grant does not touch roles.

### Reason

Emergency access should open what the emergency needs and nothing more. The person's identity still lives in one Membership, so the spirit of the Stage 05 note (not a second Membership) is kept.

### Trade-offs

- One more table and one more place the Contact read checks (a third way in, next to Location and treating scope).
- A doctor who needs several patients asks several times.
- Grants do not show up in role screens. Live grants are listed by `GET /v1/break-glass` (the caller's own only).

### Risks

- **Step-up is not built.** PADR-071 Decision 4 (05f §5, accepted, Build for launch) requires a fresh sign-in code within the last 10 minutes for break-glass. No step-up exists in `src`. This is outside this amendment, but it must be built before break-glass is used by a real tenant.
- The alert reaches nobody until log alarms or a metrics export exist. Audit rows remain the record.
- Two concurrent POSTs with different Idempotency-Keys can make two live grants for one Contact. Each is audited and alerted (open low).
- Open owner questions (TASKS-M2, M2-09): whether health and sensitive fields show in an emergency read; the 200 no-op instead of 409; the `update (note)` grant.
- There is no break-glass screen yet. The demo is API only (independent review, exit criteria).

### Operational Impact

- Operators find a grant through the log line (request tenant and correlation id) and its audit rows.
- Until a metrics export exists, a CloudWatch Logs metric filter on `break_glass.used` is the cheapest alarm (an AWS set-up item, owner action).

### Security/Scalability Impact

- Narrower than the accepted design. The grant cannot widen lists or search.
- Removing `break_glass.use` closes every open grant at once.
- Expiry is checked at access time on the platform clock.
- Indexed by (tenant, membership, expires_at) and (tenant, contact); cost is negligible.

### Future Migration Path

- Export the counters to the metrics endpoint and an alarm.
- A tenant-admin view of all live grants.
- A break-glass screen in the staff UI.
- A tenant setting for the default duration inside the platform maximum, if a tenant asks for it.

### Sources (read 2026-11-14)

No outside facts used. Repository only: 05a lines 235-259 (PADR-007); 05b line 437; 05e §4 rows 007 and 023; 05f PADR-071 Decision 4; `migrations/committed/000032-*.sql`; `src/platform/policy/break-glass.ts`; `src/modules/contact/routes.ts`; `docs/build/TASKS-M2.md` (M2-09); the independent M2 review.

### Classification

- Build for launch: the grant (built); step-up (PADR-071 Decision 4, not built); counter export and alarm before the first real tenant.
- Design the seam now: a tenant setting for the default duration.
- Not needed until measurements justify: none.

### Follow-ups (not done here)

- Task: step-up for break-glass (and the other PADR-071 Decision 4 actions).
- Task: metrics export (with the API metrics endpoint) plus a log-alarm fallback.
- At `/sync-knowledge`: 05a lines 248 and 254, 05b line 437, index row 007/077.

## 12. PADR-078 — Reservation hold default and the quick-booking entry points (REFINEMENT AND AMENDMENT, PROPOSED, awaiting the owner)

Status: PROPOSED, awaiting the owner (drafted 2026-11-14). Refines PADR-061 (05e line 181) on the hold. Amends PADR-061 (05e line 185 and the Classification "calendar screens", line 207) on the Conversation entry. PADR-061 is ACCEPTED (2026-10-14).

### Exact text that changes

- 05e line 181: "(mentor default 10 minutes)" becomes "(default 10 minutes; a tenant parameter `booking.hold_minutes` inside platform bounds, PADR-078)".
- 05e line 185: "quick booking from a Conversation or Inquiry" becomes "quick booking from an Inquiry (M2); from a Conversation with the shared inbox (M4, PADR-078)".
- 05e line 207: "calendar screens" is read the same way for the Conversation entry.

### Decision

1. The hold stays 10 minutes for now: `RESERVATION_HOLD_MS = 10 * 60_000` (`src/platform/booking/commands.ts`). This matches PADR-061's own text, so the hold itself is not a deviation from PADR-061. The open item is owner decision 3 (TASKS-M2, "one tenant parameter").
2. The hold becomes the tenant parameter `booking.hold_minutes` in the existing registry. Recommended platform bounds: 2–30 minutes, default 10. The registry gains a `minutes` unit. Recommended timing: with M9 tenant settings, and before the assistant books in WhatsApp (PADR-054 D), whichever comes first. A change applies to new holds only and emits no business event.
3. A client cannot choose the length. The hold route calls `createReservation` without `holdMs` (`src/modules/scheduling/bookings.ts`). `holdMs` stays an internal option, used by tests.
4. Quick booking: built from the Lead (Inquiry) page (`apps/web/src/screens/lead/book-form.tsx`, `book-flow.ts`, `book-pending.ts`; `lead-book.spec.ts` 71 tests). From a Conversation it is not built, because no Conversation screen exists (the inbox is a mock). It moves to M4 (shared inbox), using the same sheet and the same booking command.
5. Layers: core platform capability: holds, their expiry work item and the constraint. Tenant configuration: the hold length inside bounds. Domain logic: none new. Vertical module: none. The quick-booking sheet is a reusable UI part.

### Problem/Context

Owner decision 3 recommended "keep 10 minutes, one tenant parameter". M2-06 built the constant and left the parameter. M2-11 could not build the Conversation entry because no Conversation screen exists.

### Alternatives (strongest case for each)

- Keep the constant. Strongest case: one value, nothing to configure, and it matches the text. Cost: a clinic whose patients answer slowly in WhatsApp cannot lengthen it without a release.
- A Location-level parameter. Strongest case: Locations differ. Cost: no recorded need, and more settings.
- Chosen: a tenant parameter with platform bounds, on the registry that exists. For the Conversation entry: defer to M4, rather than build a booking entry on a mock screen.

### Reason

The hold length is a business choice about patient response time, so it belongs in configuration. The bounds stop abuse: a long hold blocks a chair. An entry point should be built on the screen that will really host it.

### Trade-offs

- A settings field and a parameter test.
- M2's "quick booking from a Conversation" demo point is not shown in M2.

### Risks

- A tenant sets a long hold and real patients cannot book the slot. Mitigated by the 30-minute maximum.
- The M4 inbox forgets the booking entry. Mitigation: name it in the M4 task file.

### Operational Impact

None now. The expiry work item (`booking.reservation_expire`) is unchanged, and the work item becomes due when the hold ends.

### Security/Scalability Impact

None. Holds already count in the exclusion constraint. The bounds cap how long a slot can be held.

### Future Migration Path

- A per-Location value only if a tenant asks.
- The online self-booking page (PADR-061 future path) uses the same parameter.

### Sources (read 2026-11-14)

No outside facts used. Repository only: 05e lines 167-207 (PADR-061); `src/platform/booking/commands.ts`; `src/modules/scheduling/bookings.ts`; `src/platform/parameters/index.ts`; claude/14 §4 M4; `docs/build/TASKS-M2.md`.

### Classification

- Build for launch: `booking.hold_minutes` (M9 or before assistant booking); the Conversation entry with M4.
- Design the seam now: none.
- Not needed until measurements justify: per-Location hold length.

### Follow-ups (not done here)

- Add "quick booking from a Conversation" to the M4 task file.
- A parameter task in M9.
- At `/sync-knowledge`: 05e lines 181, 185 and 207, index row 061/078.

## 13. PADR-079 — Unite first load, the sync entry into Scheduling, and the mapping rules of the adapter (NEW, PROPOSED, awaiting the owner)

Status: PROPOSED, awaiting the owner (drafted 2026-11-14, M3-02). Closes gap 1 of claude/14 §9.2 ("Unite first load, before M3 exit"). Builds on PADR-046, 047, 006, 027, 037, 015 and 061 (all ACCEPTED). Amendment 1 (§13.1, drafted 2026-11-15) changes the text of PADR-046 and PADR-047 as listed in §13.2 and §13.3. The agents built M3 under this draft, as the owner instructed on 2026-11-14 ("take the recommended option"), so it is in force for the build and not yet an accepted decision.

### Exact text that changes

None. Every rule below is a gap fill: no accepted text says how a Location is first loaded, how a sync write enters Scheduling, how Unite statuses meet the attendee statuses that exist, or what happens to an unmapped doctor or VisitType.

### Decision

1. **First load.** A newly bound Location has no snapshot yet. Each polling window (PADR-046 windows) starts in a first-load pass: its first complete snapshot is applied through the sync entry with the **feed origin `import` and no business events**, so the change feed records the bookings and no "Booking scheduled" trigger fires (PADR-016 Stage 08: only restore, migration, import and parameter_change emit no events). The pass ends when that window has one complete snapshot applied: `first_load_completed_at` on the window state. The nightly window (−30 to +365 days) runs first. Every later snapshot is origin `sync` and emits events.
2. **No bulk patient import.** PatientSearch needs a PIN or a search string and cannot list patients (Q-008). Contacts are created only from appointments inside the polled windows. Older patients come later through the import of PADR-032.
3. **First-loaded appointments send nothing.** No confirmation or reminder for an appointment that already existed when the Location was bound: the clinic's current process covers them. A later, opt-in "catch-up reminders" can go through the reminder workflow's own schedule; it is not part of M3.
4. **The sync entry.** Unite changes reach Scheduling through one entry, `applyExternalAppointment` (create, update, cancel, attendance), in the Scheduling module. It acts as the system actor without an `Access` check, because the 422 `field_owned_by_external_system` rule (PADR-006, 061) exists to stop staff routes and must not stop the adapter. Only work kinds named `unite.*` may import it; a repository rule (test) enforces that. Staff routes keep the 422.
5. **No occupancy rows on Unite Locations.** The external system owns that calendar and availability comes from the adapter's available-slots call (PADR-061). Unite can hold overlapping appointments for one doctor, which the exclusion constraint on `resource_occupancy` would reject (23P01). The A8 scan still holds: only `src/platform/booking/occupancy.ts` writes the table.
6. **Status mapping (PADR-027) onto the statuses that exist.** `AAC`, `YTC` and `CNR` → attendee `booked` (`CNR` also opens a confirmation-attempt record); `ACF` → `confirmed`; `APH` → `attended` (the booking is held); `NSW` → `no_show`; `CVI` → `cancelled`, and the booking is cancelled with it. The raw code is stored beside the mapped status. An unknown code keeps the last status, opens a needs-attention item and raises an operations alert; it is never guessed (`src/platform/unite/status.ts`). No new status value is added. The seven codes are the list in PADR-027; the vendor has not said it is complete (Q-015 item 8).
7. **Unmapped doctor and VisitType never block** (PADR-037). Each connection gets one auto-created "Unmapped visit type" service; the mapping keys on the raw value. Doctors are created as bookable resources from `getdoctors` when the connection is bound; an unknown DoctorId seen later is created the same way. The key is (connection, DoctorId), so a reconnect never duplicates a resource. The tenant can rename them.
8. **Contact matching from the PIN.** Match on the external reference (connection, `unite_pin`, PIN) only. With no match, create a Contact (change-feed origin `sync`, also during first load: the Contact write has no `import` origin, and creating a Contact emits no business event) and the reference. The Booking carries `import` during first load. A phone match only feeds the existing duplicate suggestions and never merges (PADR-014 staff-confirmed merge). The same PIN at two clinics is two patients (PADR-015, Stage 11 note).
9. **Layers.** Core platform capability: the sync entry, the window state, the operation records, the pacer. Tenant configuration: the connection, the Location binding, the VisitType map. Domain logic: the status map and the diff rules (platform-owned, PADR-027). Reusable platform capability: the secret-store seam (decision 10). Vertical module: none.
10. **Secret-store seam.** `src/platform/secrets/`: `put`, `get`, `rotate`, `remove`; the database holds only a reference. Only the Unite HTTP client calls `get`; values are never logged. M3 ships an in-memory implementation (tests) and a local-file one (development). The AWS Secrets Manager implementation is deferred and is a go-live item.

### Problem/Context

PADR-032 covers importing Unite patients as a model. PADR-046 covers polling windows and diffs. Neither says what the first poll of a Location does with the appointments that already exist, and without a rule the first poll would create hundreds of Bookings with origin `sync` and fire confirmations and reminders for appointments made long ago. In the code, `createBooking` needs a service, a resource, an `Access` and an occupancy row that Unite appointments do not fit, and PADR-027's `pending` is not a status of the attendee enum.

### Alternatives (strongest case for each)

- **Suppress events by a flag on every sync write instead of the `import` origin.** Strongest case: one origin value. Cost: a second way to say "no events", next to the one the events module already has; rejected.
- **A bulk patient import before the first poll.** Strongest case: Contacts exist before bookings arrive. Cost: PatientSearch cannot list patients, so it cannot be built without an export from the vendor.
- **Let the adapter call the staff booking commands.** Strongest case: no new entry. Cost: it must carry an Access it does not have, and the overlap and the missing service would fail every real clinic day.
- **Add a `pending` attendee status.** Strongest case: a literal PADR-027. Cost: a new enum value touches every screen, report and the funnel for no new meaning; `booked` already means "not confirmed".
- Chosen: as in the decision.

### Reason

The first load must look like what it is: existing data arriving, not new events. The `import` origin is the project's own way to say that, already in the event rules. The sync entry keeps the staff 422 intact and gives the adapter exactly one door that a test can watch. Skipping occupancy follows from who owns the calendar.

### Trade-offs

- Appointments loaded at connection time get no reminders from the CRM; a clinic that wants them needs the later catch-up opt-in.
- A Unite Location has no occupancy rows, so the overbooking report does not cover it (it is a Scheduling report).
- Contacts of patients with no appointment inside the windows do not exist until PADR-032 import.

### Risks

- A wrong first-load marker would send years of reminders to real patients: the A9 product-code tests and the exit day assert zero events during first load.
- The sync entry could become a back door: the repository rule and the system-actor audit entries.
- The vendor behaviours that contradict each other (CVI against vanishing, partial against full update) stay guesses until the live proofs of Q-046 B, which are the owner's action before go-live.

### Operational Impact

First load makes a burst of reads (one complete snapshot per window, paced: one request at a time, two per second per connection, PADR-022) and of writes; the nightly window runs first so the longest range is done before the near windows. An operations view of "first load in progress" is the window state.

### Security/Scalability Impact

Credentials are in the secret store, never in the database, logs, work items or URLs. Every table is tenant-owned with the standard row-level policy. Tokens live in memory only. The PIN is a personal identifier: it is kept in the external reference, never in logs, metrics, the feed or work items.

### Future Migration Path

The catch-up reminders opt-in; PatientSearch-based enrichment; the AWS secret implementation (and the region question of PADR-041, which says "UAE region" while the deployment is in Mumbai: an amendment for the owner, not decided here); the Finance read after Q-055.

### Sources (read 2026-11-14)

No outside facts used. Repository only: claude/14 §4 M3 and §9.2 gap 1; 05c lines 313-373 (PADR-046, 047); 05a lines 188-234, 433-458, 496-501; 05b lines 240-275; 05e lines 63-70, 95-116, 167-210, 348-358; `07_CRM_RESEARCH.md` R-001; `src/platform/unite/`; `src/platform/booking/`; `src/platform/events/index.ts`.

### Classification

- Build for launch: first load, the sync entry, the status map, unmapped fallbacks, PIN matching, the secret-store seam (in-memory and local).
- Design the seam now: the AWS secret implementation; the catch-up reminders opt-in.
- Not needed until measurements justify: a bulk patient export reader; a per-window first-load progress screen.

### Follow-ups (not done here)

- Owner: accept or change PADR-079; decide the PADR-041 region wording; the live proofs of Q-046 B.
- At `/sync-knowledge`: add rows 076 to 079 to the decisions index and the locator (rebuilt by `node tools/knowledge/build-index.ts`).

## 13.1 Amendment 1 to PADR-079: the real Unite contract (two lists, already-cancelled appointments, token guard, no visit type, doctor-less appointments, writes kept unsent) (AMENDMENT, PROPOSED, awaiting the owner)

Status: PROPOSED, awaiting the owner (drafted 2026-11-15, M3-18, by the `decision-recorder` agent from `docs/status/UNITE-CONTRACT-GAPS.md`). It revises PADR-079, which is itself still PROPOSED, and amends two ACCEPTED decisions: PADR-046 (§13.2) and PADR-047 (§13.3). Owner questions 1 and 2 of M3-18 were taken as recommended (the owner's standing instruction of 2026-11-14). The build follows this draft; it is not an accepted decision.

### Exact text that changes in PADR-079 (§13 above)

1. Decision 1, add at the end: "A snapshot of a window is complete only when both appointment lists were read (decision 11). An appointment that arrives already cancelled (`CVI`) and was never known to the CRM is not tracked (decision 12)."
2. Decision 7: "the mapping keys on the raw value" becomes "the appointment list carries no visit type (decision 15), so every synced booking uses this fallback service until a source is found; the visit-type map stays in place for that source." Add: "An appointment with no doctor (`doctor_id` null) sits on one resource per connection named 'Doctor not assigned' (key: connection, `UNASSIGNED`)."
3. Risks, bullet 3: "CVI against vanishing is settled by the sandbox (decision 11): a cancellation is a status change on the cancelled list. Partial against full update stays a guess until a live write test, which needs the owner's agreement with Unite (decision 16)."
4. Operational Impact, add: "Each window read is two paced calls (live, then cancelled), so polling costs twice as many calls."
5. Decisions 11 to 17 below are added.

### Decision

11. **Two-list read.** The default appointment list leaves cancelled appointments out; `include_cancelled_appointment=true` returns ONLY the cancelled ones. One snapshot of a window is two paced calls (live first, then cancelled), merged by appointment id. If either call fails the window is unknown and nothing is diffed. A cancellation is a status change (`CVI`); "missing" means absent from BOTH lists. `UniteApi.getAllAppointments` takes an optional `{ cancelled }` flag; `readBothLists` does the two calls; the poll, the daily contract check and the write runner's fresh read all use it. The simulator keeps "vanish" only as a fault to test against.
12. **An appointment already cancelled when first seen is not tracked.** If an appointment arrives as `CVI` and the CRM has never known it, nothing is created: no Contact, no booking, no link. This holds in a first load AND in every later poll (the windows overlap, so a skipped appointment must not show up as new in the next window). A cancellation of an appointment the CRM already knows is followed as before (decision 6).
13. **The token must name the right environment.** The access token is a JWT and its `environment` claim must agree with the connection: a sandbox connection accepts only `TEST`; a production connection refuses `TEST`; a token with no claim is refused. The sandbox host name contains "prod" (`https://ucexternalapiprod.uniteuae.care`) while its token says `TEST`.
14. **Credentials and token life.** The credential has an optional, write-only `initial_token` (the vendor's first token for the `uniteemr.org` host, document 2.1), kept in the secret store like the App Key. `expires_in` is in minutes (240); the token's own `exp` is used when shorter. A failure can arrive as HTTP 200 with `Status` `Failed` or `Exception`; both count as refused.
15. **No visit type from the list.** Every synced booking uses the connection's fallback service until Unite says where a visit type can be read (O1). Visit types are not needed at launch (owner question 2, taken as recommended).
16. **Writes follow the vendor document and stay unsent.** A create carries no PIN: Unite matches the patient by name and mobile or makes a new one, so a create can make a duplicate patient; the reconcile after a lost answer matches on clinic, doctor, start and (the same PIN, or the same mobile) (§13.3). An update needs the patient part: the client reads the EMR's own patient record by PIN and sends it back unchanged with the new times, so the CRM never rewrites patient master data; if the EMR does not know the PIN nothing is sent and a person decides. **Live-write switch:** `writesEnabled` is set in the composition root and is OFF by default. While off, a requested write is never sent, the operation goes to a person at once (`writes_not_enabled`) and the poll is not held up. A repository scan test shows no product code can request a write. No write has ever been sent to the sandbox; turning the switch on needs the owner's agreement with Unite on a live write test.
17. **The simulator and the local fake follow the contract**: two lists, doctor-less appointments, `Exception` answers, the vendor mobile form (`971-123456789`), a create without a PIN. The synthetic fixtures (`test/support/sandbox-shapes.ts`) have exactly the sandbox's field names and types with invented values.

Layers: core platform capability (two-list read, token guard, token life, the write switch; the switch is a deployment setting, deliberately NOT tenant configuration); tenant configuration (the connection's environment, credentials incl. `initial_token`, fallback service); domain logic ("already cancelled and never known: not tracked", "missing = absent from both lists", fixed in code); reusable platform capability (the secret store, unchanged); vertical module: none.

### Problem/Context

On 2026-11-14 and 15 the adapter was checked against vendor document v0.0.5 and read-only sandbox calls (`docs/status/UNITE-CONTRACT-GAPS.md`, L1 to L8, W1 to W3). Many wire names had been guesses. Three findings changed the design: cancelled appointments come only from a second list; the list has no visit type; the "prod"-named host is the sandbox. In the sandbox window 103 of 143 appointments were cancelled: under the old first-load rule each would have become a Contact and a cancelled booking.

### Alternatives (strongest case for each)

- Read only the live list and treat a vanished appointment as missing: one call per window, but every cancellation becomes a "missing" item and the mass-absence guard would fire on a normal day. Rejected.
- Track already-cancelled appointments too: a full history, but 72 % of sandbox rows would make Contacts for people with no live visit (more personal data, duplicate suggestions, noise). Rejected.
- Skip already-cancelled appointments in the first load only: later polls would record a book-and-cancel between two polls, but the windows overlap, so a skipped appointment would arrive as "new" in the next window; the rule would depend on timing. Rejected.
- Turn on writes now and test them against the sandbox: proves W1 to W3 early, but may make duplicate patients in the vendor's system and needs Unite's agreement. Deferred.
- Make the live-write switch a tenant setting: one clinic group could go live alone, but a tenant admin could send writes before the vendor test. Rejected for launch.
- Trust the host name to tell sandbox from production: no token parsing, but the sandbox host says "prod". Rejected.

### Reason

The two-list read is the only way to see cancellations, and it turns the dangerous "vanish" case into a plain status change. The skip rule keeps the CRM to people with a live relationship; a cancellation in Unite cannot be undone (PADR-046 Stage 11 note), so an appointment first seen as cancelled never needs a reminder. The environment guard and the off-by-default switch remove two ways to touch real patients by mistake.

### Trade-offs

Polling makes twice as many calls (the pacer's 500 ms gap and one concurrent call per connection still fit). A visit booked and cancelled between two polls leaves no trace in the CRM. No visit types at launch: reports by visit type show one "Unmapped visit type" line per connection. Writes from the CRM do nothing until the switch is turned on.

### Risks

- A failed second call must never count as "no cancellations": either failure makes the window unknown (tests for a half-read window).
- The skip rule relies on "a cancellation cannot be reverted" (vendor-stated). If Unite reverts a `CVI`, the appointment would come back as live and be created as new (safe; earlier history is lost).
- If a visit-type source arrives, every fingerprint changes once (the fingerprint keeps an empty VisitType slot): re-baseline silently when the source is switched on.
- Duplicate patients on create (O3) stay a risk until Unite answers; the reconcile by mobile limits it to one duplicate.
- Unverified: that production behaves like the sandbox on the two lists; the value a production token puts in `environment` (only `TEST` has been seen); production rate limits.

### Operational Impact

Each window costs two calls (the first load too). Fewer "missing" items, because cancellations no longer create them. `writes_not_enabled` items reach the clinic's attention queue and staff do the change in Unite themselves. The connection screen shows the environment, so nobody mistakes the "prod"-named sandbox host for production.

### Security/Scalability Impact

Fewer Contacts are created, so less personal data is held. `initial_token` is write-only and never logged. The environment guard stops sandbox credentials reading a production host as the sandbox and the reverse. The switch and the scan test close the path to live writes. Polling load doubles per connection (a quota candidate, Q-022).

### Future Migration Path

If Unite returns both lists in one call or adds a modified-since filter, `readBothLists` switches behind the same interface. A visit-type source fills the existing visit-type map. The write switch can become per connection after a passed live write test. If clinics want book-and-cancel history, an opt-in "track cancelled" setting can be added.

### Sources (read 2026-11-15)

Unite Appointment Integration API v0.0.5 (17 May 2025) and read-only sandbox calls of 2026-11-14 and 15, recorded in `docs/status/UNITE-CONTRACT-GAPS.md` (the vendor files are git-ignored); 05c lines 313-373; §13 above; `src/platform/unite/write.ts`, `api.ts`, `types.ts`, `simulator.ts`; `src/modules/integration/unite-kinds.ts`, `unite-sync.ts`.

### Classification

- Build for launch: the two-list read, the skip rule, the environment guard, `initial_token`, the token-life rule, the doctor-less resource, the fallback service for all, the write switch with its scan test, the simulator and fixtures.
- Design the seam now: the visit-type source; a per-connection write switch.
- Not needed until measurements justify: adaptive poll intervals; a "track cancelled" opt-in.

## 13.2 PADR-046: the two lists settle "cancelled against vanished" (AMENDMENT, PROPOSED, awaiting the owner)

PADR-046 is ACCEPTED, so this is an amendment, recorded here; the 05c snapshot text is not edited. Exact text that changes (05c lines):

1. "Snapshot diffing" (line 317), add: "A snapshot is two calls: the default list (live appointments) and `include_cancelled_appointment=true` (cancelled appointments only), merged by appointment ID. The fingerprint's VisitType part is empty, because the list has none (PADR-079 decision 15)."
2. "Only complete snapshots are diffed" (line 318), add: "Complete means both lists were read. If either fails, the window is unknown."
3. "Absence" (line 320): "disappears from a complete snapshot" becomes "is absent from both lists of a complete snapshot".
4. "Mass-absence guard" (line 321), add: "Counted against the previous live appointments. A cancellation is not an absence."
5. "New appointments created in Unite" (line 324), add: "Exception: an appointment first seen with status `CVI` and never known is not tracked: no Contact, no booking, no reference (PADR-079 decision 12)."
6. "Authentication" (line 327), add: "`expires_in` is in minutes; the token's own `exp` is used when shorter; the token's `environment` claim must match the connection (PADR-079 decision 13)."
7. "Contract checks" (line 328), add: "The daily check reads both lists."
8. Risks (line 336): remove "cancelled appointments disappearing instead of showing CVI (Q-015 item 13)"; replace with "Settled in the sandbox (2026-11-14): cancelled appointments are returned as `CVI` on the cancelled list only. Not yet seen on production (unverified)."
9. Stage 11 note, item 1 (line 344), correct: "cancelled appointments are returned with status CVI only when `include_cancelled_appointment=true` is sent, and then ONLY the cancelled ones; the default list leaves them out."

Reason, trade-offs and risks are as in §13.1. The rest of PADR-046 is unchanged (windows, rebook linking, grace hold, time zones, the money-endpoint read).

## 13.3 PADR-047: the create reconcile matches on PIN or mobile, and writes need the live-write switch (AMENDMENT, PROPOSED, awaiting the owner)

PADR-047 is ACCEPTED; recorded here; the 05c snapshot text is not edited.

- 05c line 352, "Create". Old: "searching the near window for a matching appointment (same Location, doctor, start time, patient mobile and name)". New: "searching the near window, both lists, for a matching appointment: same clinic, doctor and start time, and the same person: the same PIN (the mobiles are compared only when both sides have one), or, when Unite made a new patient, the same mobile number. The name is not compared, because the front desk types it." Reason: a create carries no PIN and may make a duplicate patient; the reconcile must still find that appointment, or the one retry would make a second duplicate.
- Reschedule (line 353), add: "The update also needs the patient part: the EMR's own patient record, read by PIN and sent back unchanged. If the PIN is unknown to the EMR, nothing is sent; needs_attention."
- New bullet: "While the deployment's live-write switch is off (the default), no operation is sent. It goes to needs_attention at once (`writes_not_enabled`) and does not hold the poll (PADR-079 decision 16)."
- Stage 11 note (line 372): the fresh read uses both lists; partial against full update is still unproven, because no write has been sent.

### Follow-ups for the owner (§13.1 to §13.3)

- Accept or change PADR-079 with Amendment 1, the PADR-046 amendment (§13.2) and the PADR-047 amendment (§13.3).
- Agree a live write test with Unite before `writesEnabled` is ever turned on.
- Ask Unite: (O1) where a visit type or the booked items can be read; (O2) what the patient `searchString` matches; (O3) whether a create can name the patient by PIN or photo id, and the matching rule; (O4) whether `modifieddatetime` changes on every edit; (O5) the complete status list and whether `CancelAppointments` exists; (O6) rate limits, retention, the production host and token, the first token for the `uniteemr.org` host.
- Security: rotate the App Key and the portal password (O7); an earlier note held them in plain text.

## 13.4 PADR-046: the sync schedule is chosen by the tenant, per connection (AMENDMENT, PROPOSED, awaiting the owner)

Status: PROPOSED, awaiting the owner (drafted 2026-11-15, M3-19, on the owner's instruction of 2026-11-15: "set the sync at any particular time, configurable from the entity user's dashboard, instead of calling the Unite API all the time"). PADR-046 is ACCEPTED, so this is an amendment, recorded here; the 05c snapshot text is not edited. The build follows this draft; it is not an accepted decision.

### Decision

1. Each Unite connection has a **sync mode**, set by a user with `integrations.manage`: `continuous` (the default: the fixed windows of PADR-046, so nothing changes until someone chooses), `scheduled` (1 to 8 times of day `HH:MM`, on chosen ISO weekdays, read in **each Location's own time zone**; DST handled; a local time that does not exist is skipped), or `manual` (read only on "Sync now").
2. In `scheduled` mode every window of a Location (near, recent, far, nightly, sweep) is read at each planned time, each read still paced and still two lists (PADR-079 decision 11). In `manual` mode the windows are parked 30 days ahead and only "Sync now" or a change of mode brings them forward.
3. **Sync now**: works in every mode; every window of the connection's bound Locations becomes due at once; at most once in five minutes; refused (400, `errors[]` code) while the connection is paused or unhealthy (`not_healthy`), with no bound Location (`no_locations`), or too soon (`sync_too_soon`). No new Problem code.
4. A change of mode takes effect at once: all windows and their queued poll items are moved to their next time under the new choice in the same transaction; a poll that is running reads the schedule again under the binding lock when it ends. A first load after a bind always runs once, whatever the mode.
5. The **absence-of-success alert** (30 minutes) becomes: 30 minutes in `continuous`; the longest planned gap over the week plus 90 minutes in `scheduled` (30 minutes, and an hour because on the night the clocks go back a gap is an hour longer in real time); none in `manual`. The **daily contract check** does not run in `manual`.
6. Audit and change feed: `integration.unite.sync_schedule_changed` (mode and counts only) and `integration.unite.sync_requested`. Stored on `platform.unite_connection` (migration 000036, expand only: `sync_mode`, `sync_times`, `sync_days`, `last_manual_sync_at`, defaults keep today's behaviour).

Layers: tenant configuration (mode, times, days, per connection); core platform capability (the schedule rules, the poll and watch honouring them); no vertical code.

### Problem/Context

PADR-046 fixes the poll rhythm for everybody (every 5 minutes for the next two weeks, and so on). A clinic may not want Unite called all day: it costs vendor calls (each window is two reads), it may matter to the vendor's own load and limits (not yet known: register O6), and some clinics only need the CRM brought up to date a few times a day.

### Alternatives (strongest case for each)

- Keep the fixed rhythm for everybody: simplest and freshest; but no control, and every clinic pays the full call cost. Rejected on the owner's instruction.
- One global schedule per tenant: fewer settings; but a tenant with two Unite accounts, or a pilot clinic beside a live one, cannot differ. Per connection chosen (a connection already carries health, credentials and the pacer).
- Per Location schedule: finest control; but more screens and a Location bound to one connection already shares its health and pacer; deferred (the times already use each Location's zone).
- Cron expressions: flexible; but unusable for a clinic administrator and easy to get wrong. Rejected for times and weekdays.
- Only "Sync now" (no schedule): least calls; but staff forget, and the CRM goes stale. Offered as one of three modes, not the only one.

### Reason

The owner asked for it; the sync rhythm is a business choice (how stale may the copy be) not an engineering constant. Three modes cover keep-in-step, a few times a day, and full control, and the default keeps behaviour unchanged.

### Trade-offs

Less frequent sync means the CRM's copy is older by up to the longest planned gap: front-desk changes in Unite appear later, availability and confirmations built on the copy are less fresh, and the 10-minute hold on cancellations and the "missing" items work on coarser data. The alert threshold grows with the gap, so a stuck poll is noticed later.

### Risks

- A very sparse schedule (once a week) makes the alert threshold a week: shown to the administrator as the next planned sync; the screen says plainly that the copy can be that old.
- Several Locations at the same times all fire together: reads of one connection are paced (one call at a time, two a second), so a run takes minutes, not seconds.
- "Sync now" can be pressed by any administrator: limited to once in five minutes and audited.
- Changing the mode (for example manual to continuous) brings every window forward without the five-minute limit; it is bounded by the per-connection pacer (one call at a time, two a second), needs `integrations.manage` and is audited. Accepted for now.
- Under `manual` a read that fails is still retried on a backoff (capped at one hour) until it succeeds: a started sync is finished.
- A schedule saved while an older build is still running is ignored by that build until it is replaced (release note: replace every copy before choosing a schedule).

### Operational Impact

Fewer vendor calls for clinics that choose set times or manual (the near window alone is about 288 reads a day per Location in `continuous`). Support sees the mode in the connection detail and the audit trail.

### Security/Scalability Impact

Only `integrations.manage`; a connection of another tenant answers the same 404 on both routes (tested); no personal data in the audit rows or the change feed (mode and counts). Scalability: fewer, burstier polls; the pacer bounds each burst.

### Future Migration Path

Per-Location schedules; quiet hours inside `continuous`; a per-tenant default schedule; adaptive intervals from measured Unite limits (register O6).

### Sources (read 2026-11-15)

The owner's instruction of 2026-11-15; PADR-046 windows (05c lines 313-373); `src/platform/unite/schedule.ts`, `poll.ts`, `watch.ts`; `src/modules/integration/connections.ts`, `routes.ts`; migration 000036.

### Classification

Build for launch: the three modes, Sync now, the alert and check rules. Design the seam now: per-Location schedules. Not needed until measurements justify: adaptive intervals.

## 14. PADR-080 — Search under row-level security: no index for the matching predicates, a per-tenant scan in two stages, and the measured trigger for a token table (AMENDMENT, ACCEPTED by the owner 2026-12-07)

Status: ACCEPTED by the owner on 2026-12-07 (the owner delegated "take the recommended decision"; the recommendation
was "Accept", `docs/status/M8-CLOSE.md` owner item 2). Was: PROPOSED, awaiting the owner (drafted 2026-11-16 in M8, after the independent M8 review found this a medium: the engine departs from accepted PADR-053 without a record). Amends PADR-053 (05d lines 274-314; ACCEPTED 2026-10-11, amended 2026-10-14, 05e §4). Under 05f > 05e > Part 2 it governs once accepted.

### Decision

1. **No GIN or trigram index serves the search predicates for the application role.** Under row-level security PostgreSQL may put only leakproof operators into an index condition; LIKE, array containment (`@>`, `&&`), the pg_trgm operators (`%`, `<%`) and full-text `@@` are not leakproof (checked in `pg_proc.proleakproof` on PostgreSQL 18, 2026-11-16), so for `crm_app` the planner scans the tenant's rows even with `enable_seqscan = off` (EXPLAIN as crm_app on a 100,000-row corpus; the superuser plan uses the index). Migration 000037 therefore creates none; an unused index would only slow every write.
2. **The engine scans the tenant's rows in two stages** (`src/platform/search/index.ts`): stage 1 cheap word-prefix tests (exact name keys rank 3 per word, prefixes 2); stage 2, only when the page is not full, similar spellings (pg_trgm word similarity through two wrapper functions, threshold 0.6, words of 5+ letters, a stored shorter form of the word never counts) ranked at most 1 per word, so one cursor (rank, id) orders both stages. Measured on two tenants of 100,000 synthetic Contacts each: every query kind under 300 ms at the 95th percentile (typo 129 ms, the rest 23-78 ms).
3. **The measured trigger for the next step**: when a tenant's search p95 (search telemetry, M8-08) passes 300 ms, or a tenant passes 300,000 search rows, a token table (`(tenant_id, kind, token, record)` with B-tree ranges; text comparisons ARE leakproof, so the index works under row-level security) is built for prefixes and exact keys. A search engine or a replica stays behind the triggers of PADR-053.
4. **`tsv` stays written but unread** until a feature needs whole-word full-text ranking; free text is matched by word prefix on `trigram_text`, with words of sensitive and health fields stored under their field's permission (`~<permission>~<word>`, M8-06 isolation audit H1).

### Problem / Context

PADR-053 named `tsvector` plus pg_trgm with "the index choice (GIN or GiST) set by measurement". The measurement showed the index cannot be used by the role the application runs as, because the one tenant-isolation mechanism (PADR-003) forces a security barrier.

### Alternatives

(a) Indexes as PADR-053 assumed: unused under RLS (measured). (b) Mark the operators LEAKPROOF: needs a true superuser (not available on RDS) and weakens the barrier for every table. (c) A search table without RLS: breaks PADR-003. (d) A token table now: more writes, more code and another tenant table before any tenant needs it. (e) Chosen: a per-tenant scan with cheap tests, the costly test only when needed, and a measured trigger for (d).

### Reason

It keeps tenant isolation exactly as accepted and meets the 300 ms target with room at launch sizes (the first group is a few tens of thousands of patients).

### Trade-offs

Search cost grows linearly with the tenant's size; a tenant of several hundred thousand records will need the token table. Typo tolerance misses three measured short-word misspellings (fatma/fatima, rashida/rasheida, priyanka/prianka).

### Risks

A large tenant onboarded by import could cross the trigger quickly: the import milestone (M12) checks the row count. Telemetry is the only early warning until B8 runs at 3x peak.

### Operational Impact

Watch the search p95 per tenant; the trigger is an operations ticket, not a page.

### Security / Scalability Impact

No change to isolation (RLS and FORCE stay; the wrappers are SECURITY INVOKER; crm_app has no USAGE on schema public). Scalability is bounded per tenant by the trigger above.

### Future Migration Path

The token table (expand: a new table written by the same search layer, read behind the same `findCandidates`), then a search engine only on PADR-053's triggers.

### Sources

`test/bench/search-bench.ts` and the numbers in `docs/build/TASKS-M8.md` (M8-02, M8-03); the independent M8 review and the isolation audit of 2026-11-16; PostgreSQL 18 `pg_proc.proleakproof`; migration `current.sql` (000037).

### Classification

Build for launch: the two-stage scan and the telemetry. Design the seam now: the token table behind `findCandidates`. Not needed until measurements justify: a search engine or replica.

## 15. PADR-081 — WhatsApp through a provider-neutral `MessagingChannel` interface, Gallabox as the first adapter (ACCEPTED by the owner 2026-11-21)

Status: ACCEPTED by the owner 2026-11-21 ("Go Head", in answer to "Do you accept PADR-081, and do you approve this plan?"), with the Gallabox answers of 2026-11-20 recorded in the facts file (section 12). Was: PROPOSED, awaiting the owner (drafted 2026-11-19). Amends PADR-048 (05c lines 374-399; ACCEPTED, "prefer direct Cloud API as a Meta technology partner") and PADR-045 (05c lines 285-312, vendor signature check) for WhatsApp only. The owner's direction of 2026-11-19: the Gallabox native integration is built first. PADR-035, 014, 028, 031 and 052 keep their rules; only the provider-specific sentences listed below change. Facts: `docs/status/GALLABOX-CONTRACT-FACTS.md` (Gallabox API documentation read 2026-11-19; nothing was called live).

### Decision

1. **One interface, `MessagingChannel`, with provider adapters.** All effects on a messaging provider (send, status read, template list, contact mirror, webhook registration) go through it. Adapters: a simulator (tests and demo), `gallabox` (first, built in M4), `meta_cloud` (later, only when a tenant needs it; PADR-048's direct path stays valid as the second adapter, not removed). A tenant's connection names its provider. No code outside the adapter knows a provider's wire names.
2. **Gallabox account per tenant.** Each tenant uses its own Gallabox account: its own `apiKey` and `apiSecret` (stored as one secret in the secret store, revealed only by the Gallabox client) and its own `channelId` per WhatsApp number. The platform never shares one Gallabox account between tenants.
3. **The tenant owns the WhatsApp Business Account and the number.** Gallabox is a service provider of the tenant, not the owner of the number. Before the first live clinic is connected the owner obtains written confirmation of (a) whose Meta business account holds the number, (b) that the number can be moved away from Gallabox, (c) that the number is not also served by another API or by Zingly, and (d) Gallabox's answers to the questions in section 10 of the facts file. This is a go-live condition, not a build condition.
4. **The platform's own consent record is the only source of consent.** Gallabox's `messageOptIn` and `marketingOptIn` flags are a mirror we write, never read for a decision. Opt-out keywords are handled by the platform from the inbound message; if Gallabox flips its own flag first, the platform still records the opt-out.
5. **Inbound authenticity without a vendor signature.** Gallabox documents no webhook signature. Until Gallabox states a scheme, the inbound route is: one unguessable per-connection path token (at least 256 bits, stored hashed, rotatable), tenant and connection taken from that token and never from the payload, a body size cap, a per-connection rate limit, an optional source address allow-list. Per event type (revised 2026-11-19 after the second pass over the documentation, facts file section 11): `Message.Received` carries `accountId` and `channelId`, which must equal the connection's or the call is parked; the status events (`Message.WA.Status.*`) and `Template.Status` carry neither, so a status event must name a message id that is one of this connection's own send attempts, and a template event must name a template this connection has listed, otherwise it is parked and a re-read is queued. Status events are additionally confirmed by reading the message back (`GET .../messages/{id}/status`) before a delivery state is trusted. Any event type or payload shape the platform does not recognise is parked with identifiers only, never dropped and never guessed. If Gallabox later documents a signature, it is verified over the raw bytes first and this item shrinks. The A10 criterion "invalid signature rejected before storage" becomes "a call with an unknown, wrong or rotated token is rejected before storage".
6. **Duplicate sends are prevented by us.** Gallabox has no documented idempotency key. The platform writes its send attempt (state `pending`, its own id) before the call, and treats a timeout or an unreadable answer as `outcome_unknown` (the state already exists since migration 000011): never retried automatically, alerted, resolved by staff or by a status read when an id is known. A confirmed `202 ACCEPTED` id is stored and is the delivery-status key; `localMessageId` is stored when present.
7. **Templates are created in Gallabox and read by the platform** (the API lists and gets them; it cannot create or edit them). The registry syncs by reading on a schedule and on a `Template.Status` event. The effective category stays the stricter of the platform's and the provider's current category (PADR-035). A re-categorization that is only visible by re-reading is caught by the scheduled sync.
8. **Duplicate and lost webhooks are expected.** Inbound and status events are deduplicated per tenant by the message id; a scheduled reconcile reads recent message status and the contact and conversation lists to repair gaps (a webhook the provider disabled after failures is detected and re-registered; the alert goes to the tenant's named owners).
9. **One owner of the conversation.** The platform's shared inbox is the only place staff answer. The Gallabox channel for a connected number runs without Gallabox bots, auto-replies, broadcasts or its own agent inbox for that number; sends use notification mode, `context:{type:"notification"}` (assigned to nobody), so Gallabox never assigns and bots never answer. Gallabox's channel record also holds its own auto-reply, welcome, away, re-engagement, working-hours, assignment-rule and automatic opt-in or opt-out settings (facts file section 11); no API changes them, so the connection screen shows a checklist of all of them and a warning until the tenant admin confirms each is off for the number.
10. **Data location and health data are the provider's answer to give.** The storage region and health-data stance of Gallabox are not in its documentation. They are recorded in the sub-processor register (PADR-024 as superseded by PADR-060) when answered. For the UAE tenant, if Gallabox cannot keep message content in the UAE, this is raised to the owner's team as a residual risk; the platform's own storage stays in the deployment's country.
11. **Responses are parsed through a whitelist and never kept raw (added 2026-11-19).** The template list returns the provider's access token and password inside each template's channel record, and the webhook list returns our own path token. The Gallabox client parses only named fields, drops the rest in the same function, and no raw Gallabox response is logged, stored, put in an error or returned to a caller. From the channel record only `currentQualityRating`, `currentTier`, `broadcastLimit` and `fbAccountStatus` are read, for the health check. The sender of an inbound message may be identified without a phone number (a business-scoped user id, facts file section 11): identity resolution never assumes a phone number, and a sender with none is held for staff, not guessed.
12. **Not used from Gallabox:** broadcast, bots, contact tagging and conversation assignment (our own), the GET send variant with keys in the query string, and Gallabox's user and team endpoints.

### Problem / Context

PADR-048 chose direct Cloud API with all eight selection criteria required, among them a signed webhook, per-number credentials, template management through the API, regional storage and message deletion. The owner now wants the Gallabox native integration first, to reduce build and onboarding work for a small team and to match what competing CRMs offer. Gallabox's documentation shows account-level credentials, no webhook signature, no idempotency key, read-only templates and no statement on storage region, deletion or click-to-WhatsApp referral. Most of the M4 product (conversations, identity, consent, send path, templates registry, shared inbox, settings) is ours either way, so the cost is in the adapter and in the compensating controls above.

### Alternatives

- **Direct Cloud API first (PADR-048 as accepted).** Strongest control and the cleanest signature, storage and referral story; most onboarding work (Meta app review, Tech Provider status). Kept as the second adapter.
- **Gallabox only, no interface.** Fastest, but locks the product to one vendor and one wire format; rejected (CR-008 provider replaceability).
- **Gallabox plus Wati and others at once.** More surface than a 1-2 person team can test; rejected: one adapter first, the interface makes the second cheap.
- **Poll Gallabox only, no webhooks.** Removes the authenticity gap but slows inbound beyond the one-minute exit; kept as the reconcile path, not the main path.

### Reason

A neutral interface keeps the accepted direct path open and puts every provider difference in one adapter that has one contract suite. The compensating controls make a missing signature acceptable only with defence in depth, and the platform's own consent, send record and category rules stay the single source of truth. The owner's direction is Gallabox first; the interface is the price of not being locked in.

### Trade-offs

Less control than direct Cloud API: no click-to-WhatsApp referral, health events and quality signals are unverified; a second sender (Gallabox's own inbox and bots) is possible unless the setup in item 9 is kept; the provider holds message content; duplicate-send protection is ours.

### Risks

- A forged inbound call if the path token leaks: tokens are hashed, rotatable; `Message.Received` must also match the connection's account and channel, status events must name one of our own attempts, template events one of our own templates.
- Gallabox's API returns the BSP credential in the template list: only whitelisted fields are kept; a test feeds a response with a planted token and shows it reaches no log, error, database row or return value.
- Gallabox may auto-reply to STOP and flip its own opt-in flag: the platform records the opt-out from the inbound message itself and never depends on Gallabox's flag.
- A duplicate patient message after an unknown outcome: no automatic retry, alerted.
- The provider disables the webhook silently: a periodic list-and-compare alert.
- Gallabox cannot meet the UAE storage or health-data expectations: raised to the owner's team; the second adapter is the exit.
- Referral (first-touch attribution, PADR-052) is not delivered: attribution degrades for WhatsApp until the answer is known; no estimate is shown as fact.

### Operational Impact

Per-tenant secret (key and secret), per-connection webhook token, a scheduled reconcile and template sync, alerts for a disabled webhook, an unhealthy connection (auth failure, 429, repeated errors) and silence beyond a window. Offboarding removes the webhook and the secret and asks the tenant to move the number (PADR-031). Gallabox is added to the sub-processor register.

### Security / Scalability Impact

Secrets never in URLs, logs or the database (boundary test extended to the Gallabox client; the GET send variant is never used). Message text, numbers and message ids never reach logs, metrics, traces or the change feed. Sends respect the 429 headers through the rate limiter (PADR-022); real limits are owed by Gallabox. No change to tenant isolation: the tenant comes from the connection token, never the payload.

### Future Migration Path

Add the `meta_cloud` adapter behind the same interface; move a tenant by creating a second connection, switching the connection's provider and releasing the number at the old provider. SMS and e-mail use the same interface (PADR-048 future path).

### Exact text that changes

- 05c line 379: "prefer direct Cloud API with the platform as a Meta technology partner" becomes "a provider-neutral channel interface; Gallabox is the first adapter (PADR-081), the direct Cloud API stays the second".
- 05c line 379, criteria "signs its webhooks", "per-number credentials", "template management through its API", "message deletion", "number migration": for the `gallabox` adapter these are replaced by PADR-081 items 2, 3, 5, 7 and the go-live conditions in item 3.
- 05c lines 378 and 05e 219 and 234 (storage region "set at registration"): the region is the provider's and is recorded in the sub-processor register (item 10).
- 05c line 383 and 05c 290-291 (signature over raw bytes; route by `phone_number_id`): for Gallabox, route by the connection's path token and verify as in item 5.
- 05c line 398 (provider message ID as proof of sending): the stored `202` id, with the attempt recorded before the call (item 6).
- 14:132 and 14:52: M4 scope reads "Gallabox native adapter first"; the demo is on a Gallabox test channel supplied by the owner; the A10 signature criterion reads as in item 5.

### Sources

`docs/status/GALLABOX-CONTRACT-FACTS.md`; Gallabox API documentation https://api-docs.gallabox.com/ (read 2026-11-19); PADR-048 (05c 374-399), 045 (05c 285-312), 035 (05c 5-30; 05e 114), 031 (05b 364-390), 052 (05d 178-269), 024 and 060; the independent review of 2026-11-16 (option c).

## 16. PADR-082 — M6 workflow rules: notification types, allowance counting, confirm-by-reply, attempt before the provider call, the `withheld` state, the 14-day duplicate watch (AMENDMENT, ACCEPTED by the owner 2026-11-29; point 4.1 amended by the owner 2026-12-03 to the state names the code uses)

Status: ACCEPTED by the owner on 2026-11-29, as drafted after the independent review (drafted 2026-11-28 for M6-01). Source: `docs/build/TASKS-M6.md`, "Owner decisions and facts", items 3, 4, 5, 6, 7 and 10. The owner took the table's recommendation in each row during `/next-task` on 2026-11-28; the decision record itself still needs the owner's acceptance. Amends PADR-062 (05e 280-285), PADR-022 (05b 101-127; Stage 13 note Part 2 459-463; Q-022 decision 4, 08 241-248), PADR-065 (05e 295-297) and PADR-051 (05d 102-105; 05f §7.1 row 21, line 520). Refines PADR-074 (05f 613-614, 579-581). Confirms PADR-062 (05e 284) against claude/14 223. PADR-047 (05c 346-373) and PADR-061 (05e 182) are not changed. Under 05f > 05e > Part 2 > 05a-05d it governs once accepted. Snapshot lines in `docs/knowledge/` change only at the next `/sync-knowledge`.

### Decision

**Point 1 (owner item 3): which starter messages are notification types.** Amends PADR-062.
1. The platform notification types are exactly the five booking messages of claude/14 §5.1 rows 1-5: booking confirmation, 24 h reminder, same-day reminder, reschedule notice, cancellation notice. Of the starter set, T3 (confirmation) and T4 (24 h and same-day reminders) are their template forms. Rows 4 and 5 have no T-number; T6 is a separate internal Task, not the row 5 notice.
2. Each notification type is a protected system workflow (PADR-062). The tenant edits the wording (an approved utility template), the timing within platform bounds and the Locations. The tenant never edits the trigger. Each type is off by default and has a per-type switch with a start time (claude/14 219, 231; M6-12).
3. T1, T2 and T5 to T10 are ordinary tenant workflows, seeded as drafts in dental tenants and published one by one (PADR-051). §5.1 rows 6-9 are T5, T7, T8 and T9.
4. Layers:
   - Core platform capability: the notification-type mechanism (switch, start time, backfill, cutover screen).
   - Domain logic (Booking and Messaging, in code): the five types and their triggers.
   - Tenant configuration: wording, timing within bounds, Locations, switch and start time.
   - Reusable platform capability: the workflow engine they run on.
   - Vertical module (dental): the default wording and the drafts T1, T2, T5-T10.
   - No tenant can add a notification type.
Text that changes:
- 05e 281: add "The notification types are exactly claude/14 §5.1 rows 1-5 (T3 and T4 are their template forms); every other starter template is an ordinary tenant workflow seeded as a draft."
- claude/14 219 (§5.2 step 2): "built-in notifications, if any (gap 3), are off too" becomes "the five notification types (PADR-082 point 1) are off too".
- claude/14 231: "Dental workflow templates, seeded as drafts" becomes "... seeded as drafts, except T3 and T4, which are notification types".
- claude/14 241 (T3, last column): "workflow vs built-in (gap 3)" becomes "notification type (PADR-082)".
- claude/14 253: "T3 (if it is a workflow)" becomes "T3 and T4 as notification types".
- This point refines PADR-062 and updates the stale "(gap 3)" / "if it is a workflow" mentions at claude/14 219,
  241 and 253. claude/14 §10 (lines 396-397) already routed gaps 3 and 7 to PADR-062 and PADR-065 on 2026-10-15,
  and PADR-062 (05e 281) already names the five types; what was actually open was the sorting of T1-T10 and the
  stale text this point corrects, not an unclosed gap. (Independent review, 2026-11-28: the line range 370-388 is
  all of claude/14 §9.2, not gap 3 alone — gap 3 is line 376, gap 7 is line 380.)

**Point 2 (owner item 4): what counts against the automation allowance.** Amends PADR-022 (refines Q-022 decision 4).
1. One unit is counted per executed action step: a message actually accepted for sending, a Task created, a field or stage changed, an assignment, a staff notification, a tag or list change.
2. Waits, conditions, guards and exits count nothing. A run counts nothing by itself. A delivery attempt or retry counts nothing extra.
3. A unit is recorded once per PADR-051 execution key, in the same transaction that records the effect. So these count zero: a deduplicated retry; a step blocked by consent, category or template health; a step dropped by the per-conversation cap (05e 323) or the first-7-days cap; a step that expired under `drop_after`.
4. A step held under `drop_after` while the allowance is exhausted counts nothing until it actually runs.
5. A send of one of the five notification types never counts, and neither does the PADR-048 staff Task that replaces a blocked notification send. Continuation on exhaustion stays exactly as Q-022 decision 4 already states it, unchanged by this point: any action whose **effective message category is transactional** (platform-defined, never set by the tenant) keeps sending. What this point adds, on top of that unchanged continuation rule, is narrower: the counting *exemption* (never counted at all, not merely continued) applies only to the five platform-defined notification types, not to every transactional-category send. A tenant's own workflow that sends a transactional-category utility template still continues sending under Q-022, but it is still counted. (Independent review, 2026-11-28: the original wording presented the counting exemption as if Q-022 already said it; Q-022's own rule is about who sets the category, not about counting.)
6. Campaigns (PADR-064): each recipient message counts one unit.
7. The allowance is separate from the automation fairness rate (100 actions per minute per tenant, Part 2 462), the circuit breaker and the safety caps, and it does not replace them.
8. Layers: core platform capability (the one plan-limit check and the usage counter). The values are plan data (PADR-022). Domain modules report the effect through their own commands. No tenant setting changes what counts.
Text that changes:
- Part 2 461 and 08 243: after "automation actions per month", add "counted as in PADR-082 point 2".
- claude/14 213 "(Q-022 decision 4)" becomes "(Q-022 decision 4; counting per PADR-082 point 2)".

**Point 3 (owner item 5): confirm-by-reply.** Amends PADR-065. Notes the scope of PADR-047 and PADR-061.
1. Reminder templates carry quick-reply buttons "Confirm" and "Need to change" (PADR-065, unchanged).
2. A reply is matched to the reminder through the replied-to message id and the platform's own send attempt. The button payload is a fixed value ("confirm" or "change") and never names a booking, a Contact or a tenant. The tenant and booking come from our own send record, as in PADR-081 item 5.
3. A reply that cannot be matched becomes an inbox message for staff. So does a reply to a reminder for a slot that has since moved, and a reply after the booking's start.
4. Scheduling Locations: "Confirm" sets the attendee to confirmed through Scheduling's own confirm command (the PADR-061 action), with origin `automation` and an idempotency key derived from the replied-to send. It applies only while the attendee is still pending and the booking still upcoming.
5. Unite Locations: "Confirm" is recorded as an activity on the booking and creates a staff Task. Nothing is written to Unite. On Unite Locations the confirm action keeps returning 422 `field_owned_by_external_system` (PADR-061).
6. Writing "confirmed" to Unite needs the live proof Q-046 B (the owner's) to show the status code. It then needs its own amendment adding a `confirm` kind to PADR-047, which today covers create, cancel and reschedule only.
7. "Need to change" opens a staff Task on both kinds of Location and writes nothing automatically. The PADR-065 branch "or the assistant (if on)" is not built in M6. When the assistant milestone adds it, the staff Task is still created.
8. Layers: core (Scheduling's confirm command, Messaging's reply matching). Vertical or integration adapter boundary (the Unite adapter writes nothing). Tenant configuration (the template wording and the buttons' labels). No tenant switch turns on writing to Unite.
Text that changes:
- 05e 297: "or writes the confirmation to the external system through PADR-047 (Unite status endpoint; verify the confirmed code in the Unite proof)" becomes "on Locations with an external system, records the reply as an activity on the booking and creates a staff Task; writing it to the external system waits for the Unite live proof (Q-046 B) and a PADR-047 amendment".
- Same line: "'Need to change' opens a staff task or the assistant (if on)" becomes "'Need to change' always opens a staff Task and writes nothing automatically; an assistant hand-off may be added later on top of the Task".
- claude/14 242 (T4, last column): "confirm-by-reply and writing it to Unite (7) → 'reply to confirm or change', staff act" becomes "confirm-by-reply built on Scheduling Locations; on Unite Locations activity plus staff Task (PADR-082 point 3)".
- This point narrows PADR-065's Unite branch; it does not close claude/14 gap 7 by itself — claude/14 §10 (line
  397) already routed gap 7 to PADR-065 on 2026-10-15.

**Point 4 (owner item 6): the attempt is recorded before the provider call.** Amends PADR-051 (refines 05d 105 and the PADR-005 Stage 08 note, 05a 206); also refines the accepted PADR-081 item 6, which this point's wording differs from without having said so until this correction — see the note below. Closes 05f §7.1 row 21.
1. The action step writes its action-attempt record and commits it in the step's own database transaction before calling the provider. The record holds:
   - the PADR-051 execution key (the platform's own key, unique per tenant);
   - the attempt number;
   - **Amended by the owner 2026-12-03** (`STAGE17.md` owner item 28): the state `queued`, moving to `pending`
     once the provider call is actually in flight. Those are the two names the built send path already uses
     (`inbound.message_attempt.status`, migration 000039: `queued`, `pending`, `accepted`, `outcome_unknown`,
     `sent`, `delivered`, `read`, `failed`; `src/platform/messaging/send.ts`). The earlier wording said
     `pending` then `submitting`, which names no state the code has; the owner chose to amend the wording
     rather than add a third state to proven messaging code. Read every later "still `submitting`" in this
     point as "still `pending`". (Independent review, 2026-11-28, had already flagged that PADR-081 item 6,
     accepted 2026-11-21, must not gain a second name for the same pre-call record.)
   - the vendor's idempotency key or client reference, only where the adapter supports one.
2. The provider call runs outside any database transaction. A second transaction then records the outcome, fenced by attempt (PADR-049). For Gallabox, the outcome is the provider's `202` id, plus `localMessageId` when present.
3. A crash or timeout after the call: the reclaiming worker finds the stored attempt still `pending` (the in-flight state of point 1 as amended) and treats it as `outcome_unknown`, never as "not sent" (05a 206 rule 2). It reconciles before anything else:
   - An adapter with an idempotency key resends with the same key.
   - An adapter with a stored provider id reads the status.
   - With Gallabox and no stored id (no idempotency key, PADR-081 item 6): no automatic resend, an alert, and for a notification type a staff Task with the booking's deadline, as for a blocked transactional send (PADR-048).
4. A step therefore never sends twice automatically. The price is that an unknown outcome may end as "not sent" plus an alert and a Task.
5. Tasks, field changes and other internal effects stay idempotent on the execution key, in the owning module's transaction (05d 104, unchanged).
6. Where the work runs: the due timer still enqueues the send in pool (a) (05d 96, unchanged). A4 gap (g) closes when M6-06's crash test passes.
7. Layers: core platform capability (the attempt record, the work queue and the reconciliation). Each adapter declares whether it has a vendor key or a status read. No tenant configuration.
Text that changes:
- 05f 520 (row 21): "Decided with M6, when the first real messaging action exists; until then at-least-once with the vendor key stays. A4 keeps this gap bound to M6." becomes "Decided: PADR-082 point 4."
- 05d 105: "attempt recorded before the provider call, provider message ID as proof" becomes "attempt recorded and committed in the step's own transaction before the provider call, carrying the execution key and any vendor key; the provider's message ID as proof; after a crash, an unknown outcome is reconciled, never blindly resent (PADR-082 point 4, PADR-081 item 6)".

**Point 5 (owner item 7): the `withheld` state.** Refines PADR-074 Decision 3 and confirms Decision 5.
1. A user-started work item whose handler finished, but whose result is held back at the completion and delivery fence because the Membership or the kind's permission is gone, ends in a new terminal state `withheld`, recorded with `last_error_code: 'membership_removed'`. (Independent review, 2026-11-28: "audited" overstates this — no `src/platform/audit` entry is written today, only the work item's own `last_error_code` column. Say "recorded with the reason code", not "audited", until an audit entry is added.)
2. Work that never started keeps `dropped` with `membership_removed` (S17-09, unchanged).
3. External effects already made stay recorded through their PADR-005 states.
4. The build task name A2-F ("delivery fence", an M6 exit item) is confirmed.
5. Build notes for M6-02:
   - An expand migration widens the `platform.work_item` state CHECK (as 000011 did for `outcome_unknown`).
   - The `work_item_finished` partial index is left unchanged (`where state in ('done', 'dropped')`, 000001):
     nothing reads it yet (no pruner exists), and rebuilding it non-concurrently would lock the live work
     queue for the whole build (migration-reviewer, 2026-11-28). When a pruner needs `withheld` in it, add a
     second, wider index with `create index concurrently` in its own `--! no-transaction` migration instead.
   - The registry outcome type gains `withheld`.
   - The comment at `src/platform/work/index.ts` 316-317 is corrected (PADR-074).
   - Built M6-02 (2026-11-28): the Membership half only, as a primitive (`ctx.deliverIn`), proven by test kinds.
     "The kind's permission again" is not built — no `WorkKind` field today declares a permission to re-check
     at delivery. No real product kind uses `deliverIn` yet (user-started kinds that hand over a result still
     use plain `completeIn`, through a docstring convention, not an enforced check). **Per PADR-074 Decision 5,
     this means A2-F, and so A2, stay PARTIAL, and no user-started kind that hands a result to a person may
     ship before the permission half exists and a real kind is proven on `deliverIn`.** (Independent review,
     2026-11-28: the original draft disclosed the missing permission half but not that Decision 5's condition
     is therefore still unmet.)
   - "A result that holds patient data is deleted" (PADR-074 Decision 3) is also not built; it is a further
     open gap next to the permission half.
   - Not proven by a test that actually mutates production code path: the Membership check inside `deliverIn`
     (verified by reading and by a hang when `{lock:true}` is manually removed, 2026-11-28) and the
     `completedAs` metrics fix now have tests (`a2-identity.test.ts`: "deliverIn holds a lock on the Membership
     row..." and "a withheld result is reported to onOutcome as withheld...").
6. Layers: core platform capability only, in `src/platform/work`. No tenant setting.
Text that changes:
- 05f 613-614: "the exact state name is chosen in the M6 task (no new state is decided here)" becomes "the item ends in the terminal state `withheld`, recorded with the reason code `membership_removed` (PADR-082 point 5)".
- 05f 579-581: "One point waits for the owner's confirmation: naming the build task now as M6 exit item A2-F" becomes "The name A2-F is confirmed (PADR-082 point 5)".

**Point 6 (owner item 10): the duplicate watch runs 14 days.** Confirms PADR-062 (05e 284). Corrects claude/14.
1. For each notification type, the duplicate watch after its cutover runs 14 days, as 05e 284 already says. It covers the daily per-type send report and the staff "patient got this twice" flag counted per type. The 7 days in claude/14 223 is an older mentor default and is overridden (precedence 05f > 05e > Part 2 > 05a-05d).
2. The separate "next 7 days" of the cutover impact screen (05e 282) is a different number and is unchanged.
3. Layers: core platform capability (the cutover screen). The length is a platform constant, not tenant configuration.
Text that changes:
- claude/14 223: "Duplicate watch, first 7 days (MENTOR DEFAULT)" becomes "Duplicate watch, first 14 days (PADR-062)".

### Problem/Context

M6 builds the workflow engine's real actions, the notification types and the automation allowance. Six questions had no accepted answer, or two documents disagreed:
- No text sorts T1-T10 into notification types and drafts (claude/14 241, 253; gap 3).
- "Automation action" has no counting definition; claude/14 213 cites Q-022 decision 4, which defines what continues, not what counts.
- PADR-065 writes the confirmation to Unite, but PADR-047 covers only create, cancel and reschedule, and the Unite status code is unproven (Q-046 B).
- 05f §7.1 row 21 deferred the attempt-before-call rule to M6, and PADR-081 later found that Gallabox has no idempotency key.
- PADR-074 left the state name for a withheld result to M6.
- claude/14 says a 7-day duplicate watch where PADR-062 says 14 days.

### Alternatives

- **Point 1.** (a) All ten as free tenant workflows. Strongest case: one mechanism and full flexibility. Rejected: PADR-062 makes booking notifications protected, and a tenant could break the trigger of a patient-safety message. (b) Also make T6 and the no-show follow-up (row 6) notification types. Strongest case: they follow bookings too. Rejected: they are follow-ups (deferrable) or internal Tasks, not the one-sender booking messages of Q-016.
- **Point 2.**
  - (a) Count per run. Strongest case: simple, and predictable for the admin. Rejected: a 20-step run costs the same as a 1-step run, so the unit no longer tracks cost or load.
  - (b) Count per delivery attempt. Strongest case: closest to the provider's bill. Rejected: retries are our fault, not the tenant's, and the tenant pays Meta directly (Q-022 decision 1).
  - (c) Count notification types too, but never stop them. Strongest case: a truer usage figure. Rejected: clinics would see the allowance eaten by reminders they cannot turn down, and the "never stopped" rule would make the number meaningless for them.
  - (d) Exempt every transactional-category send from counting, not only the five notification types. Rejected: since M4-10, `crm_app` can set a template's `platform_category` while it awaits Meta's classification (PROOFS.md A10), so a wider exemption by category alone would be easier to reach for than intended. This concern rests on that build behaviour, not on Q-022's own text.
- **Point 3.** (a) Write "confirmed" to Unite now through the status endpoint, as PADR-065 says. Strongest case: the clinic sees it in Unite without staff work. Rejected for now: the confirmed code is unproven, and a wrong status written to the system of record is worse than a Task. (b) Do nothing on Unite Locations. Rejected: the patient's answer would be lost.
- **Point 4.** (a) At-least-once with the vendor key, the interim rule. Strongest case: no extra write. Rejected: Gallabox has no key, so at-least-once means a possible double reminder. (b) Hold the database transaction open across the provider call. Rejected: a crash loses the record, and it ties up connections during network waits. (c) Automatic resend after an unknown outcome. Rejected: it can double-send to a patient.
- **Point 5.** (a) Reuse `dropped` with a new reason. Strongest case: no migration. Rejected: support and metrics could no longer tell work that never ran from work that ran and was withheld. (b) `done` with a flag. Rejected: "done" would then mean two things (PADR-002 naming rule).
- **Point 6.** (a) 7 days. Strongest case: shorter for the clinic. Rejected: the accepted, later text says 14, and a weekly booking pattern needs two cycles to show a duplicate.

### Reason

Each point follows an accepted rule and closes the gap the narrowest way:
- PADR-062's protection belongs only to the one-sender booking messages.
- The allowance unit follows the work the tenant chose and caused.
- Nothing is written to the system of record before it is proven.
- PADR-081's "duplicate sends are prevented by us" gets the same mechanism PADR-005 already uses for Unite.
- A withheld result is a state of its own.
- The later accepted text wins over the older plan text.

### Trade-offs

- Point 1: tenants cannot build their own variant of a reminder trigger.
- Point 2: usage is harder to predict per run. The counter adds one write per executed step.
- Point 3: on Unite Locations, staff do the confirmation by hand until Q-046 B.
- Point 4: one extra committed write before every send. An unknown outcome with Gallabox ends as "not sent" plus a Task, rather than a possible duplicate.
- Point 5: a migration and one more state to handle in reports and retention.
- Point 6: a longer watch for the admin.

### Risks

- A new action kind added without reporting its unit, so usage is under-counted. Mitigation: the CI check on the action registry (PADR-051 risks) also checks that each kind declares how it counts.
- A missed reminder after a crash with Gallabox and no stored id. Mitigation: an alert and a staff Task with the booking's deadline.
- A forged or replayed button reply confirming someone else's booking. Mitigation: the match is through our own send record, never through the payload.
- Unverified: how Gallabox delivers a template quick-reply tap. Its documentation shows only an `nfm_reply` interactive example. Until a live call shows it, an unrecognised shape is parked (PADR-081 item 5), and confirm-by-reply falls back to an inbox message for staff.
- The usage counter as a hot row per tenant and month. At the fairness rate of 100 per minute this is small. It is measured in the load test.

### Operational Impact

- Usage per tenant on the quota dashboard, with the 80%, 95% and 100% notices (PADR-022).
- An alert and a staff Task on every `outcome_unknown` send.
- Activity and Task volume for Unite confirmations (watch it to size the case for Q-046 B).
- The `withheld` count per kind on the work dashboard.
- The 14-day cutover report.

### Security/Scalability Impact

- Security:
  - The tenant, booking and attendee for a reply come only from our own send record; the payload carries no personal data.
  - The attempt record holds ids and keys only, no message text or phone numbers (A11 scan).
  - `withheld` results that hold patient data are deleted (PADR-039, unchanged).
  - No tenant isolation change: every new row follows the standard RLS (PADR-003).
- Scalability:
  - One extra small write per send and per counted step.
  - The provider call stays outside transactions, so connections are not held during network waits.

### Future Migration Path

- Writing the Unite confirmation: after Q-046 B, a PADR-047 amendment adds a `confirm` operation kind behind the same Unite adapter. The Unite activity-plus-Task path then becomes its fallback.
- A second messaging adapter with an idempotency key (for example `meta_cloud`): point 4 then resends safely with the same key, with no change to the attempt record.
- The usage counter can be sharded or turned into a ledger if measurements show contention.
- New notification types are added only in code, by a platform release.

### Sources

Read 2026-11-28:
- `docs/build/TASKS-M6.md` 27-45 (owner items) and 3-25.
- 05e 182 and 280-297 (PADR-061, 062, 065) and 320-325 (PADR-051 safety additions).
- 05d 75-170 (PADR-051).
- 05b 101-127 (PADR-022); Part 2 459-463 (PADR-022 Stage 13 note); `docs/knowledge/08_CRM_OPEN_QUESTIONS.md` 232-251 (Q-022 decisions 1-4).
- 05c 346-373 (PADR-047); 05a 205 (PADR-005 Stage 07 change) and 206 (the Stage 08 note).
- 05f 520 (§7.1 row 21), 577-625 (PADR-074), 1312-1384 (PADR-081).
- claude/14 191-254 (§5, §6).
- `docs/status/GALLABOX-CONTRACT-FACTS.md` lines 22, 26-38, 63, 83, 104-116 (Gallabox documentation read 2026-11-19, Gallabox reply 2026-11-20; not re-read live today).
- `src/platform/work/index.ts` 78, 314, 326; `migrations/committed/000001` 152, 175 and `000011` 15.

Meta for Developers, read 2026-11-28 (vendor facts, re-check before templates are submitted):
- Interactive Message Templates: a quick-reply button component with a developer `payload`, returned on tap. https://developers.facebook.com/docs/whatsapp/api/messages/message-templates/interactive-message-templates/
- Button messages webhook reference: a tap arrives as type `button` with `button.payload`, and `context.id` points to the original message. https://developers.facebook.com/documentation/business-messaging/whatsapp/webhooks/reference/messages/button/
- Unverified: whether utility-category templates have any limit on quick-reply buttons.

### Classification

Build for launch:
- point 1 (the five notification types and the drafts);
- point 2 (counting through the one plan-limit check);
- point 3 on Scheduling Locations, and the activity-plus-Task path on Unite Locations;
- point 4;
- point 5;
- point 6.

Design the seam now: the Unite `confirm` write behind the Unite adapter (waits for Q-046 B); the assistant hand-off for "Need to change".

Not needed until measurements justify: sharding the usage counter.

## 17. PADR-083 — Late events: each trigger declares whether a late event is skipped or still starts; a pause holds runs instead of ending them (AMENDMENT, ACCEPTED by the owner 2026-11-29)

Status: ACCEPTED by the owner on 2026-11-29, as drafted (drafted 2026-11-29 for M6-05). Amends PADR-051 (`05d` 83 and 88). Built in `src/platform/automation` (registry, engine, lifecycle), tested in `test/proofs/a4-workflow.test.ts` (A4.9). Under 05f > 05e > Part 2 > 05a-05d it governs once accepted.

### Decision

1. **A late event is a per-trigger choice, not a blanket rule.** Every trigger declares `onLateEvent: 'skip' | 'start'` (required; the registry refuses a trigger without it). An event is *late* when another business event for the same record (same entity type and id) already reports a higher record version. The versions are compared as numbers, and a tie is not late.
2. A trigger that reports a **transition** ("time changed", "stage changed", "attendee status changed") declares `skip`: a late event starts nothing, and is logged with codes and counts only.
3. A trigger that reports the **creation of something to look after** ("booking created") declares `start`: a late event still starts a run. A run re-reads the record before every step and never uses the event body, so it does not act on stale data.
4. **Pausing a workflow, by a person or by the circuit breaker, holds its waiting runs; it does not end them.** A held run stays `waiting`; its timer ends without rescheduling (so a held run is not a poll). The run that trips the breaker is held like the others. Resuming wakes every held run; each re-reads its record, sleeps again if not yet due, is dropped and logged on the run if its deadline passed meanwhile, and otherwise goes once. Resuming needs the same permissions as publishing (the escalation rule, M6-08).
5. **Archiving a workflow ends its waiting runs** (reason `workflow_archived`). **Publishing a new version** may, by the admin's choice, end the waiting runs pinned to older versions (`cancelled_by_publish`); the default leaves them on their own version.

### Problem/Context

`05d` 88 says the consumer "compares the record version it read with the event's version, so a late or repeated event cannot start a run on stale data", and `05d` 83 says a pause "holds waiting runs at their next step". The build did neither as written. A pause or breaker trip *exited* every waiting run, so any pause permanently lost every scheduled reminder of that workflow. And read literally for every trigger, the version compare would skip a `booking.created` event that is consumed after the booking was moved, which is ordinary consumer lag (`orderingKey: none`); the reschedule event then finds no run to move and starts nothing, so the reminder would never exist.

### Alternatives

- **Skip every late event** (the literal text). Strongest case: one simple rule, and it matches the wording. Rejected: it loses reminders under ordinary lag; a missed reminder is a patient-safety problem.
- **Skip a late event when a newer event of the same type exists.** Strongest case: no per-trigger declaration. Rejected: one event type covers many transitions (field A changed at version 5, field B at version 6): the first would be skipped and A's change lost; the rule would also be hidden logic.
- **Read the record version through each owning module's interface** (the literal text). Strongest case: exact. Not chosen now: it needs a version reader per module, none exists, and production registers no trigger yet. The event-based lower bound can miss some staleness but never skips a current event. A module reader can replace it later behind the same declaration.
- **Keep exiting runs on a pause.** Rejected: it ends a patient's reminder because a person paused the workflow, or because a burst tripped the breaker.

### Reason

A reminder that is never sent is worse than a run that starts on slightly stale data, because the run re-reads the record before every step and the guards (record still active, not rebooked, not erased) stop it acting on a cancelled or changed record. A transition trigger has no such protection (its meaning is the old transition), so it is skipped. Holding instead of ending makes a pause what the decision says it is: a stop that can be undone.

### Trade-offs

- Each trigger's author must choose; a wrong `start` on a transition trigger runs on a moved-on record (the guards still apply), a wrong `skip` on a creating trigger can lose a run.
- The late test is a lower bound: a write that emits no event is invisible to it.
- Resuming a large workflow wakes every held run at once; the burst can trip the breaker again. Nothing is lost (the tripping run is held), but an admin may have to resume more than once. Spreading the wake-up is a later refinement.
- A held run waits in `waiting` with no work item until a resume; a mixed fleet where an older API copy serves the resume would leave it unwoken (see Risks).

### Risks

- **Mixed fleet during a deploy:** an older worker still exits a paused workflow's runs (`workflow_paused`); an older API copy that serves a resume only flips the status and does not wake the held runs. The window is minutes; there is no route that resumes yet. Before a resume route ships (M6-15) either deploy API and worker together as a written rule, or add a sweep that wakes `waiting` runs of `active` workflows that have no open timer.
- Production registers no trigger today, so `onLateEvent` has no real declarations yet: the first trigger's author makes the choice, with this record as the guide.
- "Never sent late" means not after the run's deadline. For a reminder set before a visit the deadline is the visit time, so a reminder that fell due during a long pause can go out shortly before the visit after a resume. That follows `05d` 83.

### Operational Impact

A held run is visible as `waiting` on the run history; `automation.event_late` is logged (code, event id, count). The breaker's audit row and alert are unchanged. An admin resumes after fixing what tripped it.

### Security/Scalability Impact

No new table or permission. The late check is one indexed existence query per event, only for `skip` triggers, inside the tenant transaction under row-level security. Resume does one insert per held run in the request's transaction; very large workflows should move to a single insert-select. Another tenant's workflow, run or event is never visible to any of these steps (tested).

### Future Migration Path

Replace the event-based version bound with a per-module version reader behind the same `onLateEvent` declaration. Add a real `blocked` run state and wake-up sweep when a migration is next due (M6-04b).

### Sources

`05d` 79-92 (PADR-051); `docs/build/TASKS-M6.md` M6-05; the M6-05 isolation review (2026-11-29); `test/proofs/a4-workflow.test.ts` A4.9 (late skip, numeric compare, ties, entity types, hold and resume, breaker trip and resume, cancel in flight, tenant isolation), each rule broken on purpose and caught.

## 18. PADR-084 — Run history retention: runs and run facts 13 months, step lines 90 days, the action log goes with its run (AMENDMENT, ACCEPTED by the owner 2026-11-29)

Status: ACCEPTED by the owner on 2026-11-29 (the three ages and the action-log choice were given as multiple-choice answers). Settles what PADR-051 (`05d` 113-118 and 170) leaves ambiguous. Built in `src/platform/automation/retention.ts` and migration 000042; tested in `test/workflow-history-usage.test.ts`. Under 05f > 05e > Part 2 > 05a-05d it governs once accepted.

### Decision

1. **Finished runs** (`platform.workflow_run`, and so the read view `rv_workflow_run_fact`) are kept **13 months** after their last change, then deleted. A run that is still `waiting` is never deleted, whatever its age.
2. **Step lines** (`platform.workflow_run_step`) are kept **90 days**, then deleted.
3. **The action log** (`platform.workflow_action_log`) is deleted **together with its run**, at 13 months. It stays never-rewritten: the application role has no UPDATE on it, only DELETE, and only the retention pass deletes.
4. One work kind per tenant, `workflow.history_prune` (pool d, priority 3, no ordering key, never expires, held in maintenance and when suspended, 10 attempts, platform operations owns dead letters). The engine arms it 90 days after a run starts or finishes; each pass deletes in bounded batches and arms itself for the next due row.
5. `tools/checks/db-catalog.ts` gets a `NO_UPDATE` list for tables that are never rewritten but may be deleted by a retention pass; the action log moves from `APPEND_ONLY` to it. A mutation case in `test/proofs/a1-tenant-isolation.test.ts` proves the gate fails when the application role gets UPDATE on it.

### Problem/Context

`05d` 113-118 asks for 90 days of step detail and `05d` 170 for 13 months of run facts, but does not say which table each age belongs to or what happens to the action log, which the circuit breaker reads for its seven-day baseline. The action log was append-only in the catalog gate, which would have made any deletion impossible.

### Alternatives

- **Keep the action log forever.** Strongest case: a complete send history for disputes. Rejected: the table grows without bound and the owner chose deletion with the run. The message itself is on the conversation record, not in this table.
- **Delete the action log at 90 days with the step lines.** Strongest case: matches the shortest age. Rejected: a run whose log is gone looks like a run that never acted, inside the window its facts are still reported.
- **Archive to a cold store.** Rejected for now: no reader needs it; scale features come only on measured triggers.

### Reason

One age per kind of row, each aged from the run it belongs to, is easy to explain and to test. Deleting the log with its run keeps every remaining run's history whole.

### Trade-offs

- After 13 months a run's action log is gone; the breaker only reads seven days, so it is unaffected.
- A tenant whose runs are all `waiting` is looked at again every 30 days, one cheap work item.
- The pruner deletes by age, not by what a run did, so a long-running `waiting` run keeps its rows until it finishes.

### Risks

- The `DELETE` grants widen what a compromised application role could remove inside its own tenant (row-level security still holds, and the application already could not touch other tenants). The catalog gate still forbids UPDATE on the action log.
- A mixed fleet during the deploy: an older build never arms the pruner, so history is simply kept a little longer.

### Operational Impact

Counts only in logs (`automation.history_pruned`). Dead letters go to platform operations. No setting; the ages are code constants.

### Security/Scalability Impact

Each pass runs in one tenant's transaction under row-level security, so it cannot reach another tenant's rows (tested: one tenant's due pass leaves the other's old lines in place). Batches of 500, at most 10 per pass, then the pass re-arms itself immediately.

### Future Migration Path

A per-plan retention setting or a cold archive can replace the constants behind the same work kind. A wider partial index for finished runs can be built with `create index concurrently` if the table grows large.

### Sources

`05d` 113-118, 170 (PADR-051); `docs/build/TASKS-M6.md` M6-11; owner answers of 2026-11-29 (13 months, 90 days, delete the action log with its run); `test/workflow-history-usage.test.ts` group R, each age broken on purpose and caught.

## 19. PADR-085 — Custom-field breakdowns read the typed index table until the custom-field read view exists (AMENDMENT, ACCEPTED by the owner 2026-11-30)

Status: ACCEPTED by the owner on 2026-11-30 (multiple-choice answer "Accept as interim"; drafted by the decision-recorder after the build was merged in PR #125). Alternative C is chosen: the route stays on the typed index. Still to build before the next release to `prod` (points 3b to 3d): the timeout problem code, and refusing `filterable` on an existing field until the index backfill exists. Point 3a (one breakdown per user) is built, using the existing `rate_limited` 429 instead of a new code.
- It amends 05e §11.1 item 4 (05e:277, accepted 2026-10-15), PADR-052 at 05d:211 and 05d:214, and the PADR-034 Stage 04 note at 05b:460.
- It refines PADR-004 (the typed index table) and PADR-036 (field visibility in breakdowns).

### Decision

1. **Read source (interim).** `GET /v1/reports/breakdown/inquiries` counts the values of one choice or yes/no custom field from Platform's typed index table `platform.field_value_index`, through the one fields helper (`breakdownFieldIndex`), on the primary. It never reads raw JSONB and uses no published read view until the view (point 6) and a replica exist.
2. **Who sees what (as built).** Only filterable fields of type choice or boolean. Counts cover only leads the viewer may open (Locations of `reports.view` AND `inquiries.view`; a held Contact's leads only with `retention_hold.view`). A field the viewer cannot read, an unknown id, a malformed id, another entity's field and another tenant's field all answer the same `omitted: true`. Retired options keep their labels; archived fields stay reportable until purge.
3. **Conditions for running on the primary (05e:277). They must be met before the next release to `prod`; none needs a migration.**
   a. One breakdown per user at a time: a non-blocking, transaction-scoped advisory lock keyed by tenant and user; a second request is refused. BUILT on 2026-11-30 with the existing `rate_limited` (429, `Retry-After: 2`), so no new problem code and no API change; the owner may still prefer a 409 code of its own (`report_in_progress`).
   b. The 10 s limit is per statement (PostgreSQL applies `statement_timeout` to each statement, not to the request); the route keeps to two heavy statements. The code comment and the task file that say "the whole read" are corrected.
   c. A statement cancelled at 10 s (SQLSTATE 57014) answers its own problem code (proposed `report_timeout`, 503 with `Retry-After`), never 500.
   d. No silent undercount: the index gets a row only when a value is written while the field is filterable (`src/platform/fields/index.ts`, `applyFieldValues`), and nothing back-fills when `filterable` is switched on later. Until a backfill work kind exists, `filterable` can be switched on only when a field is created.
4. **Not cached.** The answer stays `private, no-store`: the PADR-052 key includes a data watermark and a live read has none. Caching under the key starts when the read view brings a watermark.
5. **Layers.** Core platform capability (constants): the 10 s per-statement limit, one breakdown per user, choice and boolean only, the "omitted is identical" rule. Tenant configuration: the `filterable` flag. Reusable platform capability: `breakdownFieldIndex` (any module, any entity). Domain logic: which leads the viewer may open (Inquiry module). Vertical module: nothing.
6. **Target.** A published, versioned custom-field read view as PADR-034's Stage 04 note describes (tenant_id, entity_type, record_id, field_id, typed value columns, option_id; contract checked by the CI view-compile check; read on the replica once one exists).

### Problem/Context

PADR-052 (05d:211) says a breakdown is computed on demand from the custom-field read view on the replica and cached under the PADR-052 key. 05e:277 allows the primary before a replica exists, on two conditions: one breakdown per user at a time, and the cache. PADR-034's Stage 04 note asks each module to publish a read view so raw JSONB never becomes the contract. M7-12 had no free migration slot for the view and was built on the typed index table (000014), which is tenant-protected and holds typed values of filterable fields. Not built: the one-per-user guard, the cache, a problem code for a cancelled read (500 today). The build also showed: the index is not back-filled, and the 10 s limit is per statement.

### Alternatives

- **A. Build the full read view now** (migration 000044+) and hold the route. Meets the text, complete by construction (no undercount), but needs a migration slot and the owner's `db:commit`; the merged route would be withdrawn or run unguarded meanwhile; heavier per read.
- **B. A thin published view over `field_value_index`** joined to the definitions view. Meets the letter of PADR-034 cheaply, but still needs a slot and inherits every gap of the index.
- **C. Accept the index as interim, with the guard, the timeout code and the no-undercount rule built now (recommended).** No migration; closes the two safety conditions of 05e:277; the source is a Platform component reached through its one helper, so no module reads another's internals.
- **D. Keep it as built.** Rejected: breaks an accepted condition without a record; one user can hold several primary connections for more than 20 s; a timeout looks like a server fault; a later-filterable field undercounts silently.
- **E. `transaction_timeout`.** Rejected: it ends the session, which is wrong for a pooled connection.

### Reason

The two conditions of 05e:277 protect bookings on the shared database and can be built today, so they should not wait for the view. The index is a Platform-owned derived table under row-level security reached through one helper; what it can get wrong is completeness, and point 3d closes that without a migration. The view stays the target because it is complete by construction and carries a watermark for the cache.

### Trade-offs

The source is not a versioned contract until the view exists (the 13 route tests are the only guard on `breakdownFieldIndex`). Every chart load reads the primary (bounded by one per user and 10 s per statement). Point 3d removes a choice: an existing field cannot be made reportable without a new field until the backfill lands. Two new problem codes change the API contract and trip the oasdiff gate (needs the owner's approval).

### Risks

- Silent undercount: closed for the breakdown by 3d only. Records whose index rows were lost in a restore still undercount (no rebuild after restore was found in `src/`; unverified whether a restore runbook covers it). Field filters (`queryFieldIndex`) and workflow conditions read the same index and have the same gap: a separate open item.
- Primary load: the candidate id list is read into memory (now cut by creation month in SQL); 10 s per statement bounds time, not memory.
- Mixed fleet during a deploy: an older API copy has no guard (minutes).
- Not settled here: a holder's view of held leads writes no `inquiry.held_read` audit row (a count, not a record); the route is not in the A1 cross-tenant coverage list.

### Operational Impact

Logs carry codes and counts only (`report.breakdown_timeout`, `report.breakdown_busy`); no field ids or values in metrics. Any `report_timeout` in production goes to platform operations and is a trigger below. Nothing to run by hand; the future backfill work kind dead-letters to platform operations.

### Security/Scalability Impact

Every statement runs in the tenant's transaction under row-level security; hidden, unknown and other-tenant fields answer alike (tested with data on both sides). The advisory-lock key holds tenant and user ids only and ends with the transaction. Scale is bounded by one breakdown per user, two statements of at most 10 s, and the indexes `(tenant_id, field_id, value_text)` and `(tenant_id, entity_type, record_id)`.

### Future Migration Path

Move to the published read view, on the replica, cached under the PADR-052 key with its watermark, at the first of: a read replica is added (05e:277); breakdown p95 above 2 s over 7 days (a suggested threshold); any `report_timeout` in production; a second consumer of custom-field values outside the owning module (rollups by a custom field, an export, the change feed); otherwise the first free migration slot from 000044 (M7-15). Build the index backfill work kind before or with the view, then lift point 3d. The response shape does not change.

### Sources

05b:441-463 (PADR-034, note at 460); 05d:178-266 (PADR-052, lines 211, 214, 217); 05e:277; `docs/build/TASKS-M7.md` M7-12; `src/platform/fields/index.ts` (`applyFieldValues`, `breakdownFieldIndex`); `src/modules/inquiry/routes.ts`; migration 000014; `test/reports-breakdown-api.test.ts`; PostgreSQL 18 documentation, Client Connection Defaults (`statement_timeout` "applied to each statement separately") and Appendix A (57014 `query_canceled`), read 2026-11-30.

### Classification

Build for launch: points 1 to 5. Design the seam now: the read view and the index backfill work kind behind `breakdownFieldIndex`'s unchanged result shape. Not needed until measured: the replica and the cache.

### Exact text changes (once accepted)

- 05b:460, add: "Interim (PADR-085): until the custom-field read view exists, an on-demand breakdown reads Platform's typed index table through the fields helper, never raw JSONB."
- 05d:211: the breakdown is "computed on demand from the custom-field read view on the replica (one custom field per chart, statement time limit); until that view exists, from Platform's typed index table on the primary under PADR-085. Cached under the key below once its source carries a data watermark; until then not cached."
- 05d:214: "is omitted with a note" becomes "is omitted (`omitted: true`, the same answer as an unknown field)".
- 05e:277: "one breakdown per user at a time (a second request answers `report_in_progress`), a limit of 10 s per statement (a cancelled statement answers `report_timeout`), not cached until the source carries a data watermark (PADR-085)".

Owner question: accept the typed index table as the interim source, provided the one-per-user guard, the timeout code and "filterable only when the field is created" ship before the next release to `prod` (recommended)? Or hold the route until the read view is built in migration 000044+? Suggested names and numbers (`report_in_progress`, `report_timeout`, 503, 2 s) are proposals, not decided.

### 19.1 Note on point 3c, decided 2026-12-07

The owner delegated "take the recommended decision" (STAGE17 owner item 36). Point 3c is **accepted as built**: a
breakdown read stopped by the 10 s statement timeout answers the platform's generic 503 `database_unavailable` with
`Retry-After`, not a separate `report_timeout` code. Reason: the caller's answer and its retry are the same, and a new
problem code is a contract change the `oasdiff` gate flags. Consequence for this decision's production trigger ("any
`report_timeout` in production"): it is read as "any breakdown read cancelled by the statement timeout (SQLSTATE
57014) in production", which the database log shows. A dedicated log line stays a named low (TASKS-M7 M7-12). The
interim of this decision ("until the read view exists") is fulfilled: migration 000049 created `platform.rv_field_value`
(PR #151).

## 20. PADR-087 — Revenue stays hidden in reports until a clinic's finance link is verified (DECISION, ACCEPTED by the owner 2026-11-30, answer to Q-018)

Status: ACCEPTED by the owner on 2026-11-30 (multiple-choice answer "Hidden until verified", in the M7 session). Governs M7-16 and every report that could show money. Does not change PADR-052's rules on revenue (omitted, never 0; `revenue.view` per Location); it adds the missing rule for the period before the finance link is verified.

### Decision

1. **No revenue number is shown, computed for display, or sent by any report route for a tenant whose finance link is not verified.** The platform switch `reports.revenueVisible` stays off by default and is the first gate; `revenue.view` per Location is the second (unchanged).
2. **There is no "estimated" mode and no per-clinic choice** at this stage. A report either omits revenue entirely or, once the link is verified and the switch is on for the tenant, shows it as PADR-052 says.
3. **M7-16 is built behind the switch, hidden:** the link-method split (how a visit was linked to an invoice), the unattributed-revenue row and lifetime value are computed and tested with the switch on, and are never reachable with the switch off (routes answer as if the field did not exist: the key is absent, never null or 0).
4. **What "verified" means** is set when the Unite finance link is built (the future production consumer); until then nothing turns the switch on.

### Problem/Context

Q-018 asked how revenue should show before the finance link is verified: hidden, "estimated", or the clinic's choice. The finance source (`rv_invoice_visit`) is a stub until the link exists, and the live Unite finance endpoint is consume-once and must not be called from anywhere but the future production consumer.

### Alternatives

- **Shown as "estimated".** Managers see a figure early, but a wrong money number in a dashboard is trusted anyway; the label does not stop decisions on it.
- **Each clinic chooses.** More flexible, but one more setting to build, test and explain, and the unsafe choice is one click away.
- **Hidden until verified (chosen).** Safest; costs nothing to build because the switch already exists.

### Reason

A figure that may be wrong is worse than no figure in a reporting screen. The switch already exists and is off, so the decision costs no new setting.

### Trade-offs

Managers see counts but no money until the finance link is verified. The hidden revenue paths are built and tested but can only be exercised with the switch on in tests.

### Risks

Code that is never visible can rot: the tests that turn the switch on are the guard (revenue omitted on every path with the switch off, present and correct with it on). The wiring that turns the switch on per tenant is not built and belongs to the finance-link work.

### Operational Impact

None while the switch is off. Turning it on for a tenant later is an owner action and needs the verified link.

### Security/Scalability Impact

Money figures are financial data: omitted by default reduces exposure. Two-tenant tests apply to every revenue path.

### Future Migration Path

When the finance link is verified for a tenant, the switch is set for that tenant (a per-tenant setting, to be designed with the finance link) and the reports start to show revenue under `revenue.view`. An "estimated" mode can be added by a later decision.

### Sources

Owner answer to Q-018, 2026-11-30; PADR-052 (`05d` 178-266, revenue omitted never 0); `docs/build/TASKS-M7.md` M7-16; `docs/status/M7-CLOSE.md` owner list item 1.

## 21. PADR-086 — Contact tags: a closed list of tenant tags, owned by the Contact module, behind the `tag_or_list` action; a "list" is a saved view filtered by tag (REFINEMENT, ACCEPTED by the owner 2026-12-03)

Status: ACCEPTED 2026-12-03 (owner, asked at `/next-task` "complete M6 milestone": accepted as drafted, alternative B — a yes/no custom field per tag — declined because a merge loses the loser's tags). Drafted 2026-11-30 for M6-10 by the decision-recorder. Built in M6-10 (`tag_or_list`). Next free decision number after this one: **PADR-088** (PADR-087 is §20).
- Refines PADR-051 (`05d` 92: "add or remove a tag or list membership"; `05d` 90: conditions).
- Refines PADR-064 (`05e` 293: "an audience from a saved list filter") and the saved views of M1-15 (migration 000027, `platform.saved_view`).
- Overrides no accepted text. It reads `05d` 92 the way `05e` 293 already points to. Under 05f > 05e > Part 2 > 05a-05d it governs once accepted.

### What accepted text already decides
- **PADR-051** (`05d` 92) names the action but no entity, module, permission or record type. It says every action "writes through the owning module's interface with origin `automation`" (`05d` 93) and a step's execution key is its idempotency key (`05d` 103).
- **PADR-064** (`05e` 293): a campaign audience is "a saved list filter". So an audience is a filter, not a list that people are added to.
- **The launch plan** names a use: T10(a) "add to 'lapsed'" and T10(b) "send to a saved view or list" (claude/14 248); the Ledsak mapping row "Groups or tags -> Tags or lists, only if wanted" (claude/14 277).
- **Not decided anywhere:** which module owns a tag, which permission covers it, whether it applies to Contacts, Inquiries or both. This record decides those three points.

### Decision
1. **A tag is a label from a closed list that the tenant keeps.** Two tenant tables owned by the Contact module: `contact.tag_definition` (id, `code`, a display `label`, `retired`; the code is unique per tenant) and `contact.contact_tag` (tenant_id, contact_id, tag_id, added_at, added_by_origin; unique on tenant, contact, tag). Standard row-level security on both, `tenant_id` NOT NULL with the context default, every unique constraint including `tenant_id`. Staff and workflows only attach or remove an existing tag **id**: nobody types text onto a Contact, so no free text and no personal data can be stored through a tag. A definition is never deleted while a Contact carries it.
2. **Contacts only.** Inquiries get no tags (stage, source, lost reason and choice fields already describe an Inquiry).
3. **Permission.** Attaching or removing a tag by hand needs `contacts.manage`. Managing definitions uses the tenant-settings permission the admin screens already use. No new permission. A tag is visible to exactly whoever can see the Contact.
4. **The workflow action `tag_or_list`.** Params: `op` (`add` or `remove`) and `tag_id` (a uuid, the one id-type param, as `assign` does with `role_id`); the tag must exist and not be retired, checked at publish. It writes through the Contact module with origin `automation`; the execution key makes it idempotent. It declares `entityTypes` and resolves the Contact from a Contact run, an Inquiry run or a booking run's attendees. Publishing needs `contacts.manage` (the escalation rule, `05d` 135). Adding a present tag or removing an absent one changes nothing and emits nothing (`05d` 87); a retired tag cannot be added (`tag_retired`). A Contact under a retention hold, merged away or erased gets no tag.
5. **Change feed, events, audit.** A real change raises the Contact's version, writes an `updated` feed entry (ids and versions) and the event `contact.tags_changed`. The audit row holds ids only, never the label. Restore, migration and import emit no events.
6. **Merge and erasure.** A merge moves the loser's tags to the survivor as a union, in the merge transaction. Erasure deletes the person's `contact_tag` rows in the erasure transaction; definitions stay (tenant configuration).
7. **A tag can be read.** The Contact list accepts a "has tag / has not tag" filter; a saved view stores it (its `filters` JSON needs no migration); the workflow catalogue gains the condition "Contact has tag X", failing closed on a retired or missing tag (`05d` 90).
8. **A "list" is a saved view filtered by tag.** "Add or remove list membership" means adding or removing the tag the list is filtered on. A campaign (PADR-064) uses such a saved view as its audience, with its consent and category rules on top. No list entity is built.
9. **Import.** Ledsak groups or tags map, if the tenant wants them, to definitions the admin creates in the mapping step; imported tags carry origin `import` and emit no events.
10. **Limits** (mentor defaults, platform constants, through the one plan-limit check): 200 definitions per tenant, 50 tags per Contact; over a limit is refused with a clear problem code.
11. **Migration.** One expand-only migration (number taken at `db:commit` time, not fixed at 000045: M7 has an unmerged branch holding 000045): the two tables, indexes on (tenant, tag) and (tenant, contact), `protect_tenant_table`, grants for `crm_app` (select, insert, delete on `contact_tag`; select, insert, update of label and retired on `tag_definition`). No existing table changes. The `migration-reviewer` reviews it; **the owner commits it** (`npm run db:commit`).

### Problem/Context
PADR-051 lists the action "add or remove a tag or list membership" and the registry declares `tag_or_list`, but no tag or list table exists in `src/` or `migrations/`, and no accepted text says who owns a tag, which permission covers it or which records it applies to. T10(a) and (b) of the starter set need it. Saved views exist but store a filter, not members. The missing piece is a small label on a Contact that a filter can read.

### Alternatives
- **A. Contact tags in the Contact module, lists as saved views filtered by tag (recommended).** A tag describes a person, so the module that owns the person owns it; merge, erasure, visibility and the feed follow rules already tested. Fits PADR-064. One small migration.
- **B. A yes/no custom field per tag, `tag_or_list` as another name for `change_field`.** No migration, and filters, saved views and erasure classes already exist. Not chosen: a merge keeps only the survivor's field values, so the loser's tags would be lost silently; each tag uses a custom field slot and turns labels into schema; it changes `05d` 92 from a tag action into a field change (an amendment). It stays the fallback if the owner wants no migration now.
- **C. A platform-wide tag on any record (entity type + id).** One feature for every record type. Rejected: Platform would own data about other modules' records, no foreign key means a merge and erasure hook per module, and it adds a second visibility path.
- **D. Tags plus a static list entity with members now.** Matches the words literally. Rejected for launch: PADR-064 defines an audience as a saved filter, so nothing reads a static list; a list entity can come later behind the same action kind.
- **E. Free-text tags typed by staff.** Fastest. Rejected: free text can carry names, numbers or clinical notes into an unprotected place, and spelling variants break filters.
- **F. Tags on Inquiries as well.** Not now: stages and choice fields already cover lead states; it can be added later as the Inquiry module's own table.

### Reason
A tag describes a person, and every rule a person needs already lives in the Contact module. A closed list of ids keeps personal data out by design, not by review. Reading "list" as "a saved view filtered by tag" is what PADR-064 already implies, gives T10 its full form with one entity and leaves no unbuilt launch item.

### Trade-offs
Admins must create a tag before it can be used (slower than free text, but safe). A hand-picked static list is only possible by tagging each person (fine at clinic scale). No tags on Inquiries, Deals or Tasks. One migration and one owner commit are needed, and M6-10 cannot close without them. A tag change raises the Contact's version, so a client with an older version gets 412 on its next PATCH.

### Risks
- **A label with health meaning.** An admin can name a tag after a condition. Mitigations: tags show only to whoever can see the Contact, are never insertable into patient-facing templates (`05d` 132), the feed, events, logs and audit carry ids only, and the admin screen warns that tags are for operational labels. A "sensitive" class is left open and not built.
- **Chained workflows.** A tag change by automation starts no workflow unless it opted in (`05d` 107); no "tag added" trigger is added here.
- **Silent loss on merge or a missed erasure** if those steps forget the new table: closed by a merge test and an erasure test in the same task, and the table goes on the erasure coverage list.
- **Mixed fleet during a deploy:** an older worker has no executor, so the step dead-letters as today (minutes).

### Operational Impact
Logs carry codes and counts only (`contact.tag_added`, `contact.tag_removed`, `no_change`, `tag_retired`). No new work kind, no scheduled job. Admins get a small definitions screen; staff get tag chips on the Contact and a filter on the Contact list.

### Security/Scalability Impact
Both tables are under the standard policy and reached only through `withTenant`. Another tenant's tag id answers like an unknown one. Isolation tests cover the tables, the filter route, the action and the condition with data in two tenants. The filter is an indexed existence check; at 50 tags per Contact and clinic-sized tenants it stays small.

### Future Migration Path
A static list entity can be added behind the same action kind; Inquiry tags can be added as that module's own table; a sensitive class, a "tag added" trigger and Meta Custom Audience export are later options. Each is additive: the tables and the action contract do not change.

### Sources (all read 2026-11-30; no outside facts used)
`05d` 79-138 (mainly 87, 88, 90, 92, 93, 100, 103, 107, 120-121, 132, 135); `05e` 293, 296-297, 316; claude/14 233, 248, 251, 277, 381; `migrations/committed/000027-...sql` (`platform.saved_view`); `src/platform/automation/registry.ts` (`ACTION_KINDS`); `src/modules/contact/permissions.ts`, `merge.ts`, `erasure.ts`; `docs/build/TASKS-M6.md` M6-10.

### Exact text changes (once accepted)
- After `05d` 92: "A tag is a Contact tag from the tenant's closed list of tag definitions, owned by the Contact module and governed by `contacts.manage`; a 'list' is a saved view filtered by tag, so list membership means carrying that tag (PADR-086)."
- After `05d` 90: "Catalogue condition 'Contact has tag' (PADR-086), failing closed on a retired or missing tag."
- After claude/14 277: "Ledsak groups or tags map to tag definitions created by the admin (PADR-086)."
- The "Next number" line in `AGENTS.md` (stale: it still says PADR-085, which is taken) becomes **PADR-088** (an owner-approved edit, not done here).

**Owner answer, 2026-12-03:** accepted as drafted. "Tag or list membership" means a Contact tag from the clinic's own tag list, and a "list" is a saved view filtered by that tag. The no-migration alternative (a yes/no custom field per tag) was declined because a Contact merge would lose the loser's tags.

## 22. PADR-088 — The per-conversation message cap: the hourly rule applies to marketing sends only; a failed attempt does not count (AMENDMENT to `05e` §12.1 point 2, ACCEPTED by the owner 2026-12-03)

### Decision
The per-conversation cap on automated messages (`05e` §12.1 point 2) is amended in two ways, both in the one send
path:
1. **The hourly rule applies to a marketing send only.** A transactional send (a reminder, a confirmation, a
   corrected time) is no longer limited to one per workflow per conversation per hour. It remains subject to the
   daily rule. **A transactional send is the ONLY exemption**: an automated free-text reply keeps the hourly rule,
   because a reply inside the 24-hour window is the bot loop `05e` §12.1 point 2 was written for (added after the
   re-check of 2026-12-03; no automated caller sends a reply today). The category that decides this is the one the
   send path works out from the template, not the label the caller passed, so a marketing template sent through a
   step labelled transactional is still bound by the hourly rule.
2. **The daily rule stays exactly as written** — at most 10 automated messages per conversation per day across every
   workflow, for every category — but an attempt whose status is `failed` does not count, because it never reached
   anyone. `outcome_unknown` still counts: the provider may have taken it.
Everything else is unchanged: the caps are checked when the send is requested, an excess send is dropped before any
row is written, a reason code is logged, the conversation is flagged for staff, and a dropped transactional send
still makes the visit's staff Task. Sends by a person are never capped.

### Problem / Context
`05e` §12.1 point 2 was written to stop a reply loop with an outside bot: a bot answers the clinic's automated
message, the answer starts the workflow again, and the two machines talk to each other. M6-07 built the rule as
written. The reviews of 2026-12-03 (migration review and isolation audit) found that, read literally, the hourly rule
also refuses messages a patient is owed:
- a parent books two children on their own number: both children are attendees of ONE visit, so the step sends twice
  to the same conversation and the second child's reminder is refused;
- two visits on one number inside the same hour: the second reminder is refused;
- a visit moved inside the hour: the corrected time is refused and the patient keeps the old one.
Each refusal is flagged and makes a staff Task, so nothing is silent, but the patient only hears if staff act. A
clinic that books families would meet this every day.

### Alternatives
1. **Leave the rule as written** (every category, 1 an hour). No code change, the three cases are known limits that
   staff work around. Declined: a missed reminder is a missed visit, and the clinic would learn to ignore the flag.
2. **Raise the hourly number for transactional sends** (for example 5 an hour). Keeps a bound for every category, but
   the number is arbitrary, a larger family still loses a message, and the moved-visit case still fails in a busy
   hour.
3. **Count the hourly rule per visit, or per attendee, instead of per conversation.** The step's idempotency key
   already carries the attendee and the visit's start, so "per key" is exactly what the idempotency replay already
   catches: the rule would then never fire, and the loop it exists for — the same workflow firing again and again
   with a new key each time — would go unchecked.
4. **The accepted answer: exempt transactional sends from the hourly rule.**

### Reason
A loop needs an INBOUND message to feed it, and a transactional send is normally caused by a booking the clinic owns —
a visit created, moved or cancelled. A marketing send is the one most easily triggered by inbound activity and the one
a patient never urgently needs, so it keeps the tighter rule.

**Corrected after the independent review of 2026-12-03, two statements in the first draft of this record were wrong,
and the owner should know them:**
1. The **breaker does not catch this**. It counts ONE WORKFLOW'S TOTAL actions per hour (soft 160, hard 200 in a
   workflow's first week), so ten messages to one conversation never come near it. What bounds a transactional send
   per conversation is this record's daily cap of 10, and nothing else. The decision stands on that cap alone.
2. A transactional send **can** be caused indirectly by something the other side sent: confirm-by-reply (accepted
   PADR-082 point 3) turns an inbound reply into an attendee confirmation with origin `automation`, and a booking
   change can also arrive from Unite sync. That is bounded today — a confirmation acts only while the attendee is
   pending, an automation-origin event starts only a workflow that opted into chaining, and the daily cap of 10
   holds — so the risk is real but small. It belongs under Risks (below), not as a premise.

### Trade-offs
- A transactional workflow can now send up to 10 messages to one conversation in a day instead of one an hour. For a
  family of four with two visits each, that is the correct number; for a runaway workflow it is nine more messages to
  that one conversation than before, and ONLY the daily cap stops them (see the correction above: the breaker counts
  the workflow's whole hourly volume, not one conversation's).
- Counting only attempts that did not fail makes the daily count depend on delivery state, which arrives
  asynchronously. A status that turns `failed` AFTER the count was read makes that count too high, never too low, so
  the error is on the safe side: the cap may refuse one message it could have allowed. Acceptable: the cap is soft by
  design (PADR-051).

### Risks
- A clinic that wires a transactional template into a reply-triggered workflow could still loop up to 10 messages a
  day per conversation. Mitigations: the step's category must match the template's effective category (M6-10), and
  the exemption reads the EFFECTIVE category computed by the send path, not the label the caller passed, so a
  marketing template can never win the exemption (independent review, L1); the breaker still watches the workflow's
  whole hourly volume (its own actions, not this conversation's); and the daily cap of 10 holds.
- Confirm-by-reply (PADR-082 point 3) makes an inbound reply cause an automation-origin event. A workflow that both
  opted into chaining and sends a transactional message on that event is the one shape where a reply can drive
  sends. It is bounded by the chain-depth limit of 3, by the confirmation acting only on a pending attendee, and by
  the daily cap of 10. If a clinic builds that shape, the hourly rule can be reinstated for it without a migration.
- A flood of failed attempts (a bad number, a paused connection) no longer counts, so a workflow can keep retrying.
  Mitigation: the attempt's own retry and dead-letter rules (PADR-049) and the connection's health alert (M4-03).

### Operational Impact
No migration, no new column, no configuration. The constants stay in `src/platform/automation/limits.ts`
(platform operations only, no tenant setting). The flag codes are unchanged, so the inbox reader planned for
`automation_flagged_at` is unaffected. `automation_cap_hour` will now only ever appear on a marketing send.

### Security / Scalability Impact
No isolation change: the counts are read under row-level security from the tenant's own attempts, and the index
`message_attempt_conversation` serves them. Nothing new is logged: the log line carries the reason code and the
workflow id only. No personal data enters the count, the flag or the log.

### Future Migration Path
If the live load test (Q-039) shows a transactional workflow flooding a conversation, the hourly rule can be
reinstated for transactional sends with a number above 1, or counted per visit, without a migration: both are reads
of the same two columns. If a marketing workflow is later allowed more than one message an hour, only the constant
changes.

### Sources (read 2026-12-03)
`05e` §12.1 points 1 and 2 (the cap as written); `05d` 106-112 (PADR-051 loop protection); PADR-082 point 4.1 and
owner item 26 (a marketing step that cannot send is skipped, a transactional one makes the visit's Task);
`src/platform/messaging/send.ts` (`requestSend`, `conversationCapHit`); `src/app/workflow-messaging.ts`
(`recipientsOf`, the per-attendee idempotency key); `src/platform/db/schema.ts` (`MessageAttemptStatus`);
the migration review and isolation audit of M6-07, 2026-12-03.

### Exact text changes (once accepted)
- `05e` §12.1 point 2, after the two numbers: "The hourly rule applies to marketing sends only; a transactional send
  (reminder, confirmation, corrected time) is bound by the daily rule alone, because it is caused by a booking and
  cannot be driven round by an outside bot (PADR-088). An attempt that failed does not count."
- The "Next number" line in `AGENTS.md` becomes **PADR-089** (an owner-approved edit, not done here).

**Owner answer, 2026-12-03:** accepted as recommended — "Exempt transactional". Asked as a multiple choice with the
three alternatives above; the owner chose the exemption with the daily cap kept and failed attempts no longer
counted. **The two corrected facts above were found AFTER the owner answered** (independent review, same day) and are
recorded here unchanged in effect: the daily cap of 10 is the only bound on a transactional workflow's messages to one
conversation, and a reply can cause a transactional send through confirm-by-reply. The owner was told both. Nothing in
the decision was changed without the owner: if they want a bound inside the hour after all, alternative 2 (a higher
hourly number for transactional sends, for example 5) needs only a constant change in
`src/platform/automation/limits.ts`.

## 23. PADR-089 — An automated message whose send outcome is unknown is never sent again (at-most-once), and the clinic is told by a staff Task (DECISION, ACCEPTED by the owner 2026-12-07)

Status: ACCEPTED by the owner on 2026-12-07: the owner delegated "take the recommended decision"; the recommendation
was at-most-once (`docs/status/M6-CLOSE.md` owner item 1, A4 gap (g)'s open half). Refines PADR-082 point 4 and the
send path's design decision 8 (`src/platform/messaging/send.ts` header).

### Decision

1. When the provider call for a message attempt may have reached the provider but no answer was recorded (a lost
   answer, a worker that died mid-call, a pending attempt found by the sweep), the attempt becomes `outcome_unknown`
   and is **never sent again** by the platform, whatever the vendor's deduplication. This holds for a vendor that
   does not dedupe on our idempotency key.
2. For a transactional message (a reminder, a confirmation), the move to `outcome_unknown` makes one staff Task on
   the visit ("whatsapp message may not have arrived: check with the patient"), so a person at the clinic checks
   (built in PR #157). A marketing message makes no Task.
3. Operations still get one alert and the counter.

### Problem/Context

A4 criterion 7 ("a step retried after a crash sends once") is proven for a vendor that dedupes on the key. For one
that does not, a retry after an unknown outcome could send the same reminder twice. M6-06 left the choice open.

### Alternatives (strongest case for each)

- At-least-once (retry after an unknown outcome). Strongest case: no reminder is ever silently missing. Cost: the
  patient may get the same message twice, and for a cancellation or a changed time that confuses and erodes trust.
- Chosen: at-most-once plus a staff Task. Strongest case: no duplicate ever reaches a patient, and the rare unknown
  case reaches a person who can check.

### Reason

A duplicate message is visible to the patient and cannot be taken back; a possibly-missing one is caught by the Task.

### Trade-offs

A reminder that truly never left depends on staff acting on the Task.

### Risks

Staff ignore the Task: the same exposure as any staff Task; the alert and the counter still reach operations.

### Operational Impact

Tasks of type `admin_alert` with execution key `message_unknown:<attempt>` appear in the clinic's Task list; the rate
is expected to be very low (lease 180 s, provider timeout 15 s).

### Security/Scalability Impact

None. The Task carries ids and a fixed title only.

### Future Migration Path

If a vendor exposes a status lookup by our key, the unknown outcome can be resolved automatically before the Task.

### Sources

`src/platform/messaging/send.ts` (design decision 8), PR #157, `docs/build/TASKS-M6.md` M6-06 and M6-12,
`docs/status/PROOFS.md` A4 gap (g). No outside facts used.

## 24. PADR-090 — Development and test only: a standing "Platform admin" for the owner and developers, through the existing roles (NEW, ACCEPTED)

Status: ACCEPTED 2026-12-10 (owner decision: a separate "Platform admin" system role, variant E2, not a reuse of "Tenant admin"). Drafted by the decision-recorder from the owner's scoped request (convenience during the early build and testing). It sits alongside PADR-023 (`05b` 128-159, ACCEPTED 2026-10-14; consolidated reading `05e` §4; country note `05e` §8 line 233) and does not change it. No text of PADR-023 changes. It builds on PADR-007 (roles over platform permissions and scopes), PADR-019 (tenant from the session), PADR-071 (05f §4, sign-in) and the 05f §7.2 second factor for tenant admins, and changes none of them.

### What this record does NOT change
- PADR-023 in production, word for word: there is no standing cross-tenant "Super Admin". The only way to cross-tenant data in production is the temporary, tenant-approved, read-only, audited support Membership (`kind = 'operator'`, with an expiry).
- Row-level security, the standard policy, `withTenant`, the per-request Membership check, and the one permission enforcement point.

### Decision
1. **Scope: development and test only.** A standing "Platform admin" exists only where `NODE_ENV` is `development` or `test`. Those environments hold synthetic data only (the existing rule). Every other value, including unset, misspelt, `staging` and `production`, refuses it.
2. **It is a setup, not a new kind of access.** "Platform admin" is the name of one developer identity that has, in every tenant of the local database:
   - an ordinary Membership (`iam.membership`, `kind = 'staff'`, no expiry);
   - a new system role, also named "Platform admin" (owner's choice, variant E2), built the same way `ensureTenantAdminRole` builds "Tenant admin" (`src/platform/policy/admin-role.ts`): every permission in the existing catalogue, assigned with `scope_type = 'tenant'`, which already covers every Location. It is a second system role next to "Tenant admin", not a replacement for it, so it must be kept in step with the catalogue the same way "Tenant admin" already is.
   It is created through the existing paths (`addStaffMember`, then the new `ensurePlatformAdminRole`, mirroring `ensureTenantAdminRole`). It adds no new permission, scope, policy, database role, `BYPASSRLS` or code branch in `src/platform/policy` or `src/platform/db` beyond this one additional system-role constant.
3. **"Across tenants" means switching, not merging.** The person signs in, gets the existing `choose_tenant` answer, and works in one tenant per session. They switch tenants through the existing tenant switch, which clears the caches. No route, query or screen shows more than one tenant at a time. A view of all tenants at once would need a bypass of PADR-003 and is not part of this decision.
4. **The gate copies the `CRM_DEV_MAIL_FILE` pattern** (`devMailFile()` in `src/platform/config/index.ts` 116-125, and `devSecrets()` 127-135):
   - a new setting, `CRM_DEV_PLATFORM_ADMIN_EMAIL`, is read only through `src/platform/config`;
   - if it is absent, nothing is created;
   - if it is present while `NODE_ENV` is anything other than `development` or `test`, loading the configuration throws. A production process with the setting present refuses to start.
5. **The address must be undeliverable.** The setting accepts only an address under `.invalid` (as the existing seed addresses already are, for example `dev.admin@example.invalid`, `tools/dev/seed.ts` 92-93). In any environment that sends real e-mail, nobody can ever receive a sign-in code for it. In development the code goes to the dev mail file.
6. **Only the dev setup creates it.** The local seed (`npm run seed:dev` / `setup:dev`) creates and tops it up. The seed already refuses any database that is not on this machine (`assertLocalDatabase`, `tools/dev/seed-guard.ts`), and this step additionally requires the `NODE_ENV` allow-list. Each run adds the Platform admin to every tenant in the local database that lacks it (listed through `withPlatform` from `platform.tenant`), so tenants made later are covered on the next run. It never removes anything.
7. **Nothing else is relaxed.** Sign-in, the second factor for tenant admins (when built, 05f §7.2), step-up for high-risk actions (PADR-071 point 4) and audit all apply unchanged. Audit rows name the Membership as the actor.
8. **Tests (permissions and security, so always tested; two tests):**
   - configuration refuses the setting for `NODE_ENV` unset, `production` and `staging`, and accepts it for `development` and `test`;
   - the setting refuses an address that is not under `.invalid`.
   The seed's local-database refusal is already tested.

### Five layers
- **Core platform capability** (isolation, session-bound tenant, RLS, enforcement point): unchanged.
- **Reusable platform capability:** the existing policy (roles, `iam.role_assignment`, scopes), identity (one identity with many Memberships, `choose_tenant`) and the config dev-only gate. Only the gate gains one setting, in code.
- **Tenant configuration:** the role assignment rows in each dev tenant are ordinary data, written by dev tooling.
- **Domain logic and vertical module:** none.
- **Not dynamic on purpose:** the development/test gate is code (an allow-list in config). It is not a tenant setting, not a platform switch, and not a database flag that could be turned on in production.

### Problem/Context
The owner and developers test the same screens across the two synthetic seed tenants (UAE and India) and their Locations. Today each seeded admin belongs to one tenant, so a cross-tenant check means signing in again as another seeded person. The owner wants one always-on login for this, for convenience during the build, not as a production need. PADR-023 bans a standing super admin because of production risk: real patient data, one phished account exposing every tenant, and access invisible to tenants. In a local database of synthetic tenants, none of those harms exists. The risk to manage is that the convenience leaks into production.

### Alternatives (strongest case for each)
- **A. Reverse or amend PADR-023 to allow a standing super admin everywhere.** Strongest case: one mechanism in every environment, and support is faster later. Rejected (the owner agreed): it brings back PADR-023's largest single breach risk on real patient data.
- **B. A dev-only bypass, for example a database role or a "see everything" flag that skips RLS or the permission check.** Strongest case: one screen across all tenants, no tenant switching. Rejected: it is a second path around the one enforcement point, it tests something production never runs, and a bypass that exists in code can be turned on by mistake.
- **C. Use the PADR-023 operator flow in development (temporary, approved, read-only Membership).** Strongest case: it exercises the real production support path. Rejected for daily use: the approval and expiry slow every local check, and it is read-only, while developers need to act. It stays the path to test when operator access is built.
- **D. Do nothing; sign in as each seeded admin in turn.** Strongest case: nothing new, nothing to guard. Workable, but slower, and it is what the owner asked to improve.
- **E (recommended). A standing developer identity with an ordinary Tenant admin Membership in every dev tenant, gated like `CRM_DEV_MAIL_FILE`.** Strongest case: no new access path at all. Production code runs unchanged, and the only new code is a refusal.
- **E2 (variant, owner's choice).** As E, but with a separate system role named "Platform admin" instead of reusing "Tenant admin". It makes the dev account easy to spot in role lists, but it adds a reserved role name and another system role to keep in step with the catalogue. Recommended against unless the label matters to the owner.

### Reason
E gives the owner the convenience with no change to how access works: the same Membership, role, scope, RLS and audit that production uses. The only new mechanism is a refusal, and it follows a pattern already reviewed and in use (`devMailFile`, `devSecrets`). Three independent fences keep it out of production:
- the `NODE_ENV` allow-list, which fails closed;
- the local-database guard on the seed;
- an address that can never receive a sign-in code.

### Trade-offs
- The account works in one tenant at a time and switches; there is no all-tenants view.
- It holds every permission in every dev tenant, so it is not useful for testing what a limited role sees. Developers still use the seeded staff and doctor logins for that.
- A tenant created after the last seed run needs a re-run before the account can enter it.

### Risks
- **A dev setup reaches a production database.**
  - Path one: the seed is run through a port-forward or tunnel to a remote database on `localhost`. The local-database guard cannot see through a tunnel.
  - Path two: a dev dump is restored into production.
  - Mitigations: the `NODE_ENV` gate; the `.invalid` address that cannot receive a code in production; and production restores come only from production backups (PADR-011/058), never from dev dumps.
  - Residual: low. If it happened, it would be a Membership nobody can sign in to.
- **The gate is weakened later** (an added value such as `staging`, or a default changed). Mitigation: the two tests in point 8 and the existing config tests. A change to the allow-list is a change to this decision.
- **Habit.** A team used to a standing admin may ask for one in production. Mitigation: this record states that the production answer is PADR-023, unchanged.
- **Synthetic-data discipline.** The account sees whatever the dev database holds. The existing rule (synthetic only outside production) is what keeps that harmless.

### Operational Impact
- One optional line in `.env.local` (`CRM_DEV_PLATFORM_ADMIN_EMAIL=...@example.invalid`), then `npm run seed:dev`.
- No migration, no work kind, no route, no screen, nothing in AWS.
- Production deploy configuration must never set the variable; if it is set, the process refuses to start, which is loud, not silent.

### Security/Scalability Impact
- Production security is unchanged: no standing cross-tenant access, no new policy, no bypass, no change to the database catalogue, and `tools/checks/db-catalog.ts` is untouched.
- Development: one more fully privileged synthetic account per local database, visible in each tenant's member list and audit.
- No scalability effect.

### Future Migration Path
- When operator support access (PADR-023) is built, developers test it with its own flow; this dev account is not a substitute for it.
- If the owner later wants a single view across tenants for platform operations in production, that needs its own decision under PADR-023 and PADR-003 (for example, the per-tenant anonymous statistics already used for Q-035), not an extension of this one.
- Removing this decision means deleting one config setting and one seed step; no data in production needs changing.

### Sources (read 2026-12-10)
- `05b` 128-159 (PADR-023 with its Stage 05 to 07 notes).
- `05e` §8 line 233 (PADR-023 country-neutral change).
- `05_CRM_DECISIONS_INDEX.md` 19 and 55 (precedence; PADR-023 accepted 2026-10-14).
- 05f §4 (PADR-071) and §7.2 (second factor for tenant admins and operator access).
- `src/platform/config/index.ts` 14-25 and 116-135 (`devMailFile`, `devSecrets`).
- `src/platform/policy/admin-role.ts` (`ensureTenantAdminRole`, tenant-wide assignment).
- `src/platform/policy/roles.ts` (scopes `tenant | location | treating_doctor`).
- `src/platform/identity/index.ts` 45, 322 and 399-470 (`choose_tenant`, `addStaffMember`).
- `migrations/committed/000001-m0-foundation-part-1.sql` 92-103 (`iam.membership`, `kind staff | operator`, `expires_at`).
- `tools/dev/seed.ts` 1-7 and 92-93, and `tools/dev/seed-guard.ts` (local-database guard).
- RFC 6761 §6.2 and §6.4 (https://www.rfc-editor.org/rfc/rfc6761.html, read 2026-12-10): `.invalid` names are defined as nonexistent, and caching DNS servers SHOULD answer NXDOMAIN.

### Classification
Build for launch, as development tooling only. It is small (one config setting and one seed step), it ships nothing that production uses, and production is protected by a refusal.

### Exact text changes (once accepted)
- No change to PADR-023 or to any accepted text.
- The "Next number" line in `AGENTS.md` becomes **PADR-091** (an owner-approved edit, not done here).
- Optional: `docs/knowledge/claude/05_CRM_DECISIONS_INDEX.md` is a snapshot and is not edited here. The claude.ai Project Knowledge index gets a PADR-090 row at the next knowledge sync.

## 25. PADR-091 — Second factor: authenticator app (TOTP) first, at the operator-approval gate; sign-in enforcement and passkeys follow before go-live (AMENDMENT, ACCEPTED under the owner's standing M10 build-autonomy instruction, 2026-12-12)

Status: ACCEPTED 2026-12-12, under the owner's explicit instruction of the same date to proceed on all of M10
without a further approval round, with Opus consulted on the design (recorded in this session's conversation,
not reproduced here). Amends 05f §7.2 (build order and rollout switch only; the target is unchanged). Refines
PADR-071 Decisions 4 and 5 (05f §4), its Classification and Future Migration Path. Touches PADR-039 (05c
115-141; 05e §4 row 039), PADR-041 (05c 168-191) and PADR-023 (05b 128-160; 05e §4 row 023), and changes none
of their text. Under 05f > 05e > Part 2 > 05a–05d it governs where it differs.

### Exact text that changes
- 05f §7.2 Decision, after "...before production go-live, planned with M9 (tenant settings and admin)." add:
  "Build order (PADR-091): the authenticator app (TOTP) is built first, in M10-04, at the operator-approval
  gate only. Sign-in-time enforcement (M10-04b) and passkeys (M10-04c) follow, both before production go-live.
  Once built, the passkey is the preferred method and TOTP the fallback. 'M9' reads 'M10' (TASKS-M10.md
  naming note)."
- 05f §7.2 Trade-offs: "admins enrol a passkey or app" becomes "admins enrol an authenticator app now and a
  passkey when M10-04c ships".
- 05f §7.2 Risks: "...a per-tenant switch during rollout" becomes "...for sign-in-time enforcement, the tenant
  setting `sign_in.required_methods` (PADR-071 Decision 5) is the rollout switch. The approval-time gate has
  no switch: it fails closed for every tenant, and lockouts are recovered with the operator reset tool
  (PADR-091 point 6)."
- PADR-071 Decision 4 (05f:231): add "For approving operator support access, the fresh factor is a
  second-factor verification (TOTP now, passkey later) within the last 10 minutes, not an e-mail code
  (PADR-091)." The other step-up actions are unchanged.
- PADR-071 Classification (05f:301): "Design the seam now: passkey and authenticator-app credential kinds"
  becomes "Design the seam now: passkey credential kind (authenticator app: Build for launch, PADR-091)".
- PADR-071 Future Migration Path step 1 (05f:286): "Add passkeys, then authenticator app" becomes "Add
  authenticator app (M10-04), then passkeys (M10-04c)".
- PADR-071 Risks (05f:270): after "no custom MFA" add "(a standard verifier such as RFC 6238 built on
  `node:crypto` and passing the RFC's test vectors is not custom MFA; PADR-091 point 3)".
- `docs/build/TASKS-M10.md` M10-04 Steps: "passkey or TOTP second factor, required for a Tenant admin's
  sign-in and for approving an operator access request" becomes "TOTP second factor (PADR-091), required for
  approving an operator access request; sign-in-time enforcement is M10-04b and passkeys are M10-04c, both
  before go-live".
- Unchanged: TASKS-M1.md:25 ("before go-live"), the health-vertical MFA default and the first-tenant exception
  (PADR-071 Decision 6), PADR-039's AAL2 target, PADR-023.

### Decision
1. **Build order (amends §7.2).** TOTP is the first `kind` built in the credential seam PADR-071 Decision 5
   already names (`email_otp`, `passkey`, `totp`). Passkeys are their own task, M10-04c, using a maintained
   WebAuthn library as Decision 5 already requires, before production go-live. The target is unchanged:
   passkey preferred, TOTP fallback.
2. **Storage: platform-scoped, per identity.** A new table `iam.identity_credential`, keyed to `iam.identity`,
   no `tenant_id` — one enrolled factor works in every tenant the admin belongs to. Needs a reasoned
   `NON_TENANT_TABLES` entry in `tools/checks/db-catalog.ts` and a committed migration (owner gates, pending).
   The freshness stamp is two expand-only columns on the tenant-scoped `iam.session`:
   `second_factor_verified_at`, `second_factor_kind` — deliberately does not carry across a tenant switch.
3. **TOTP verifier: protocol code on `node:crypto`, not hand-written cryptography** (05f:211). HMAC from
   `node:crypto`; our code does only RFC 4226 truncation and RFC 6238 time stepping, tested against RFC 6238
   Appendix B vectors. Fixed: SHA-1, 6 digits, 30s period, ±1 step window, 20-byte secret, AES-256-GCM at rest
   under its own PADR-041 key, one-time acceptance (`last_step < step`), wrong attempts count against
   PADR-039's 10-per-15-minutes limit.
4. **Enrolment (M10-04).** Secret returned once as `otpauth://`/Base32, `cache-control: no-store`, never
   logged. Confirm-before-active. At most 2 active TOTP credentials per identity (the "two registered
   factors" from §7.2). Adding/removing a credential needs a fresh verification of an existing one. Every
   enrolment/removal sends an e-mail notice. Audit rows carry ids and reason codes only, never the secret.
5. **Scope of M10-04: the approval-time gate only.** `POST /v1/operator-access-requests/{id}/approve`
   additionally needs an active TOTP credential AND a `second_factor_verified_at` within the last 10 minutes.
   Otherwise 403 `second_factor_required`, nothing stored. No per-tenant switch — fails closed the same way
   for every tenant. Sign-in-time enforcement is M10-04b, out of this scope; the M10-04 criteria test only the
   approval gate, and this decision makes that line binding.
6. **Recovery ships in M10-04: `tools/ops/reset-second-factor.ts`**, following
   `tools/ops/request-operator-access.ts`'s pattern. `--identity --operator --ticket --reason`. Refuses a
   non-operator caller or actor-equals-target. Revokes all the target's TOTP credentials, ends their live
   sessions in every tenant (via `withPlatform` to list tenants, then `withTenant` per tenant — no BYPASSRLS),
   audits with operator id + ticket + reason in each affected tenant, e-mails the target. No second approver
   (accepted risk at the current 1-2 person team size; revisit per PADR-023's two-approver pattern later).
7. **Later sign-in rollout uses the existing setting** — `sign_in.required_methods` (PADR-071 Decisions 5/6),
   no new boolean.
8. **Tests (security, always tested):** RFC 6238 vectors; approval gate refused with no credential / stale
   stamp / another tenant's stamp, passes with a fresh stamp; enrolment confirm-before-active, replay refused,
   rate limit, 2-credential cap; reset tool refuses self-reset and non-operators, revokes + ends sessions
   everywhere; isolation test for the new session columns.

### Five layers
Core platform: credential table, verifier, session stamp, fail-closed gate. Reusable platform:
`requireFreshSecondFactor(maxAge)` (reused later by PADR-071 Decision 4's other step-up actions, and by the
reset tool). Tenant configuration: none yet (later, `sign_in.required_methods`). Domain logic: none. Vertical:
health-default MFA unchanged. Not dynamic on purpose: TOTP parameters, the 10-minute window, the credential
cap, the gate itself.

### Problem/Context
§7.2 orders "passkey first, TOTP fallback", both before go-live. Passkeys need a new dependency, relying-party
ID/origin config and browser ceremony screens that don't exist in `apps/web` yet — several days on their own.
TOTP needs neither. Enforcing a factor at sign-in before enrolment screens, a rollout switch and a tested
recovery path exist risks locking out every tenant admin.

### Alternatives
- **A. Passkey first, as §7.2 orders.** Phishing-resistant, meets NIST AAL2's phishing-resistant-option
  requirement, no shared secret server-side. Not chosen for M10-04 given the scope above; still required
  before go-live (M10-04c).
- **B. TOTP through a maintained library** (e.g. otplib). Fits "no custom MFA" (05f:270) most literally.
  Not chosen: the verifier is ~40 lines over `node:crypto`, proven by the RFC vectors, avoiding a dependency
  in the sign-in path. Fallback if the owner later reads 05f:270 strictly.
- **C. TOTP enforced at sign-in now.** Meets §7.2 in full at once. Rejected: no enrolment screen, rollout
  switch or tested recovery yet — a bug or lost phone locks out admins tenant-wide.
- **D. A per-tenant switch for the approval gate.** Matches §7.2's rollout mitigation. Rejected: a tenant
  must not be able to turn off a control protecting its own data; the gate blocks only approval (not
  sign-in), so a bug costs delayed support, not lockout, and the reset tool recovers it.
- **E. Store the credential per tenant.** Follows the standard RLS pattern. Rejected: the factor belongs to
  the person (identity is global, PADR-071 Decision 1); per-tenant storage would mean re-enrolling per tenant.

### Reason
TOTP gives the risky approval action a real second factor now, at small cost, through the seam PADR-071
already designed. The narrow scope (approval gate only, recovery included) cannot lock anyone out of sign-in.
Passkeys and sign-in enforcement keep their place before go-live.

### Trade-offs
TOTP is not phishing-resistant (NIST SP 800-63B-4); e-mail code + TOTP is not AAL2 (e-mail isn't an
authenticator, and AAL2 also requires a phishing-resistant option) — PADR-039's AAL2 holds only once passkeys
ship. The server now holds reversible encrypted TOTP secrets and owns a small verifier plus its tests. Admins
enrol again when passkeys arrive (TOTP stays as the fallback).

### Risks
- First enrolment protected only by the e-mail code (mailbox compromise could enrol an attacker's app) —
  mitigated by the enrolment e-mail notice and a tenant-visible audit row; closed further once passkeys ship.
- The reset tool is a social-engineering target (one operator, no second approver) — mitigated by the ticket
  requirement, self-reset refusal, target notice and visible audit; accepted at the current team size.
- Without an enrolment screen, no admin can approve operator access — ship the screen with or immediately
  after M10-04's backend.
- SHA-1 is being phased out by NIST (by 2030) — mitigated by storing algorithm per credential.
- Replay/guessing — covered by one-time acceptance, rate limiting, tests.
- Secret leakage via logs/responses — covered by `no-store`, the logger allow-list, and extending the A11
  privacy scan to the new table.
- Step-up for PADR-071 Decision 4's other actions remains unbuilt; this decision doesn't close that gap, but
  the reusable check makes closing it smaller later.

### Operational Impact
One new PADR-041 config key (TOTP encryption key). One expand-only migration (new table + two session
columns) — pending migration-reviewer and owner `db:commit`. A `db-catalog.ts` `NON_TENANT_TABLES` entry,
pending owner approval. New `second_factor_required` Problem code — additive but trips the GitHub oasdiff
gate, needs an owner-approved `api/oasdiff-ignore.txt` line (same pattern as M10-02/M10-03). A runbook entry:
"second factor lost" — who may ask, how the operator verifies identity, running the reset tool. No work kind,
no AWS change.

### Security/Scalability Impact
Isolation unchanged: credential is platform-scoped, read only through `src/platform/identity`; the stamp
lives on the tenant-scoped session, so one tenant's stamp never satisfies another. The reset tool crosses
tenants only through `withPlatform` + `withTenant` per tenant, never BYPASSRLS. Scale: trivial (few admins per
tenant, rare approvals).

### Future Migration Path
1. M10-04b: sign-in-time enforcement for tenant admins and operator Memberships — needs the enrolment screen,
   `sign_in.required_methods` rollout, and the tested reset tool; before go-live.
2. M10-04c: passkeys via a maintained WebAuthn library and browser ceremony — becomes the preferred method,
   before go-live; relying-party ID moves per-tenant once subdomains/custom domains arrive.
3. PADR-071 Decision 4's other step-up actions (export, role changes, keys, break-glass) reuse
   `requireFreshSecondFactor`.
4. Later: staff-wide MFA per tenant via `sign_in.required_methods`; a SHA-256 TOTP option; a second approver
   for resets once the team grows.

### Sources (read 2026-12-12)
RFC 6238 (rfc-editor.org/rfc/rfc6238.html) — X=30/T0=0 defaults, one-time acceptance, Appendix B vectors. NIST
SP 800-63B-4 authenticators and AAL pages (pages.nist.gov/800-63-4/sp800-63b/) — OTP not phishing-resistant,
AAL2 needs a phishing-resistant option, e-mail excluded as out-of-band. Google Authenticator Key URI format
(github.com/google/google-authenticator/wiki/Key-Uri-Format) — algorithm/period ignored by common apps. NIST
SHA-1 transition notice (csrc.nist.gov/News/2022/nist-transitioning-away-from-sha-1-for-all-apps). otplib and
@simplewebauthn/server version references — secondary sources, unverified, named only as alternatives.
Repository: 05f §4 185-306 (PADR-071) and §7.2 528-555; 05f:211, 05f:270; 05c 115-141 (PADR-039), 168-191
(PADR-041); 05e §4 rows 023/039/041; TASKS-M10.md 52-57 and 195-201; TASKS-M1.md:25;
`src/platform/identity/index.ts` 42-43, 60-100; `src/platform/http/routes/operator-access.ts` 174-224;
`src/platform/db/schema.ts` 301-328; `tools/checks/db-catalog.ts` 20-32; `tools/ops/request-operator-access.ts`.

### Classification
Build for launch: TOTP credential kind, verifier, enrolment, approval-time gate, reset tool (M10-04);
sign-in enforcement (M10-04b); passkeys (M10-04c, before go-live). Design the seam now: per-tenant
relying-party ID for custom domains; a second approver for resets. Not needed until measurements justify: a
SHA-256 TOTP option; hardware-key-only policies.

### Exact text changes (once accepted)
- The "Next number" line in `AGENTS.md` becomes **PADR-092**.
- Apply the text changes listed above to 05f §7.2 and §4, and to `docs/build/TASKS-M10.md` (done alongside
  this build; see M10-04/M10-04b/M10-04c in TASKS-M10.md and STAGE17.md).
- `tools/checks/db-catalog.ts`'s `NON_TENANT_TABLES` entry and `npm run db:commit` remain pending, owner-gated
  steps, done as part of M10-04's build with the standing authorization already in place.
- Knowledge index and locator: `docs/knowledge/claude/05_CRM_DECISIONS_INDEX.md` gets a PADR-091 row at the
  next knowledge sync; run `node tools/knowledge/build-index.ts` after this file settles.

## 26. PADR-092 — Service-client credentials: a registered public key, a token endpoint that mints 15-minute tokens, and a 24-hour key-rotation overlap (AMENDMENT)

Status: **ACCEPTED 2026-12-13**, under the owner's direct instruction of 2026-12-13, "Please don't stop for
any kind of approvals for M10" — the same authority basis PADR-091 was accepted under (the owner's standing
instruction of 2026-12-12, §25 above). This decision was drafted by `decision-recorder` as PROPOSED, per its
own standing rule that it never marks a decision Accepted itself; this session applies ACCEPTED on the basis
of the owner's instruction above, since a decision record is exactly the kind of approval that instruction
covers. Refines PADR-044 (05c 252-277) and amends PADR-071 Decisions 4 and 7 and its Classification (05f 231,
235, 300). Reuses PADR-091 point 5's `requireFreshSecondFactor`. Consistent with PADR-041 (05c:189: "clients
authenticating with signed assertions register a public key"). Under 05f > 05e > Part 2 > 05a–05d it governs
where it differs.

### Exact text that changes
- PADR-071 Decision 4 (05f:231): append "Creating a service client and registering a new key for one need a
  fresh second factor (TOTP now, passkey later) within the last 10 minutes (PADR-092). Disabling a client and
  ending a key overlap need no step-up."
- PADR-071 Decision 7, first bullet (05f:235): "Client credentials, signed assertion preferred or hashed
  secret," becomes "Client credentials; at launch the client authenticates only by signed assertion
  (`private_key_jwt`, RFC 7523) against its registered public key, and a hashed secret is Design the seam now
  (PADR-092);". Append "Registering a new key keeps the previous key valid for 24 hours (PADR-092)."
- PADR-071 Classification (05f:300): "service clients with client credentials" becomes "service clients with
  client credentials (token endpoint, signed assertion, key rotation; PADR-092)".
- PADR-044 (snapshot, owner refresh only): 05c:261 reads "at launch signed assertion only (PADR-092)"; 05c:272
  "key rotation" reads "key rotation with a 24-hour overlap (PADR-092)". Nothing else changes.
- `docs/build/TASKS-M10.md` lines 58, 86 and 239-248, as applied in this same change.
- `AGENTS.md` "Next number" becomes **PADR-093**.
- Unchanged: 15-minute tokens; identity-only tokens; scopes as permissions; disable takes effect at the next
  request; tenant comes from the credential (PADR-019); third-party PKCE apps stay Design the seam now.

### Decision
1. **One mechanism: the accepted one.** A service client gets an access token from `POST /v1/oauth/token`
   using the client credentials grant (RFC 6749 §4.4). It authenticates with
   `client_assertion_type=urn:ietf:params:oauth:client-assertion-type:jwt-bearer` and a JWT signed with its
   own private key (RFC 7523 §2.2). The assertion must have `iss = sub = client_id` and `aud` = the token
   endpoint URL. It must have `exp` at most 5 minutes after `iat`, and an allowed algorithm (ES256, EdDSA, RS256
   with at least 2048 bits). The platform answers with a 15-minute access token signed by a platform key held
   in the secret store (PADR-041), with a `kid`. The existing `createJoseVerifier`
   (`src/platform/http/identity.ts`) verifies these tokens against a local JWKS of the current and previous
   platform public keys. `src/app/compose.ts` wires it as `bearer`; today it passes none, so every bearer
   request in production gets 401. No shared secret is built.
2. **Tenant comes from the credential.** New clients get `client_id = sc1.<tenant-uuid>.<random>`, the same
   shape as the session cookie's `s1.<tenant>.<secret>`. The token endpoint reads the tenant from it, opens
   `withTenant` and looks up the client. An unknown client, another tenant's client, a bad signature and a
   disabled client all get the same `invalid_client` answer. The error body follows RFC 9457 and also carries
   the RFC 6749 §5.2 `error` member, so standard OAuth clients can parse it.
3. **Credential storage: public key only.** The client makes its own key pair and submits only the public JWK.
   A JWK with private members (`d`, `p`, `q`, `dp`, `dq`, `qi`, `k`) is refused. The kid is the RFC 7638
   thumbprint. The server never handles private key material for a client.
4. **Rotation: 24-hour overlap, then permanent refusal.** Registering a new key moves the current key to
   `previous_*` with `previous_key_expires_at = now + 24 h` (platform constant, not a tenant setting). While a
   previous key exists, another rotation gets 409. `POST /v1/service-clients/{id}/previous-key/revoke` ends
   the overlap at once and is the path for a compromised key. Every access token carries the thumbprint of the
   client key that obtained it (a credential reference, not a permission). The per-request check in `auth.ts`
   (`status = 'active'`) also requires that thumbprint to be the current key, or the previous key before its
   expiry. So ending an overlap or a rotation's expiry stops live tokens at their next request, like disable.
5. **Disable** sets `status = 'disabled'` and `disabled_at`. It is one-way at launch: a new client is created
   instead of re-enabling. The existing per-request check already makes it effective at the next request
   (PADR-044:262). Writes use ETag/If-Match and one change at a time, as in
   `src/platform/http/routes/members.ts`.
6. **Step-up.** Create and rotate call `requireFreshSecondFactor` (10 minutes, PADR-091). Disable and ending
   the overlap do not, because removing access must be quick.
7. **Grants.** `GET /v1/service-clients/{id}/grants` reads `iam.role_assignment` rows by `service_client_id`
   (migration 000006); no new storage. Grant edits go through the existing role-assignment command in
   `src/platform/policy/roles.ts`, which already accepts a service-client target and applies the escalation
   guard. Role changes keep PADR-071 Decision 4's step-up.
8. **Permission.** A new platform permission, `service_clients.manage`, in the Tenant admin template.
9. **Migration (expand only)** on `iam.service_client`: `name` text (1-100) and `purpose` text (1-500);
   `owner_membership_id` uuid with a composite foreign key `(tenant_id, owner_membership_id)` to
   `iam.membership`; `auth_method` text, default and check `'private_key_jwt'`; `public_jwk` jsonb and
   `public_key_thumbprint` text; `previous_public_jwk`, `previous_key_thumbprint`, `previous_key_expires_at`
   (all null or all set); `key_rotated_at`, and a row version for ETags. The columns are nullable for existing
   rows; the application requires them on create. A row without a key cannot get a token (fails closed). NOT
   NULL comes in a later contract step.

Tests (security, always tested): wrong-key assertion refused; old key accepted during the overlap and refused
after it, at the token endpoint and for an already-issued token at its next request; ending the overlap takes
effect at once; disabled client refused at its next call; another tenant's client gets the same answer as an
unknown one; create and rotate refused without a fresh second factor; a JWK with private members refused;
isolation test for the new columns and routes.

### Five layers
- **Core platform:** token endpoint, assertion check, platform signing key, per-request status and thumbprint
  check, table columns.
- **Reusable platform:** `requireFreshSecondFactor`; JWK validation; the token issuer behind PADR-071's seam.
- **Tenant configuration:** which clients exist, their name, owner, purpose and grants.
- **Domain logic:** none. **Vertical module:** none.
- **Not dynamic on purpose:** overlap length, token and assertion lifetimes, allowed algorithms, `auth_method`.

### Problem/Context
TASKS-M10 M10-05 assumed a rotatable shared secret. The code has none: `identity.ts` verifies signed JWTs from
one issuer key, `auth.ts:156-165` checks `status = 'active'`, and the table (000001:124-134) has no name,
owner, purpose or credential. No token endpoint exists, and production wires no bearer verifier. PADR-044
requires a name, an owner and a purpose, prefers signed assertions, and leaves the rotation behaviour open.
PADR-071 Decision 4 requires step-up for service-client and key creation. Owner decision 4 in TASKS-M10 says
"no new authentication mechanism".

### Alternatives (strongest case for each)
- **A. Hashed client secret (`client_secret_basic`).** Every integration tool supports it, and it is the
  simplest for partners. Not chosen for launch: RFC 9700 §2.5 recommends asymmetric client authentication, and
  a bearer secret is replayable wherever it leaks. Kept open by the `auth_method` column.
- **B. The client's self-signed JWT used directly as the bearer, with `identity.ts` changed to look up keys
  per client.** Least code, and no platform signing key. Rejected: it contradicts PADR-044/071 item 7 (client
  credentials grant, platform-signed tokens), so it would be the actual "new mechanism". Integrators would
  have to change when an OIDC or Keycloak issuer arrives. Token lifetime would be the client's choice. The
  tenant would be read from an unverified token before the key lookup.
- **C. Immediate invalidation on rotation.** Simplest, and closes a compromise at once. Not the default,
  because a planned rotation would break the integration until it redeploys. Ending the overlap and disable
  cover the compromise case.
- **D. Many active keys or a client `jwks_uri`.** Zero-downtime rotation managed by the client. Not needed
  until a partner needs it; `jwks_uri` adds outbound fetches (SSRF risk).
- **E. Overlap length as a tenant setting.** Lets a tenant choose. Rejected: it is a security constant
  (five-layer rule).
- **F. Owner as a free-text e-mail.** No join needed. Rejected: it copies personal data and goes stale; a
  Membership reference keeps one source of truth.

### Reason
It builds exactly the mechanism PADR-044 and PADR-071 already accepted, reuses the verifier and the
second-factor check, and gives rotation and revocation the same "next request" behaviour as disable.

### Trade-offs
Partners must sign JWTs, which some low-code tools cannot do (the hashed secret is the later answer). M10-05
grows by a token endpoint and platform-key handling. There is one extra column comparison per request.

### Risks
- Captured assertions can be replayed within their 5-minute life, because `jti` is not tracked (RFC 7523 §3
  makes this a MAY). Accepted with the short lifetime and TLS; trigger to revisit below.
- Platform signing key leak would let someone mint tokens for any tenant. Mitigated: secret store with logged
  use (PADR-041), rotation with `kid`, and the per-request client and key checks still apply.
- An admin cannot create clients before enrolling TOTP. Fails closed; the enrolment screen comes with M10-04.
- Token-endpoint brute force. Covered by per-client and per-source limits (PADR-022).
- New Problem codes trip the GitHub oasdiff gate; an owner-approved ignore line is needed.

### Operational Impact
- One new PADR-041 secret (platform token key) and its rotation runbook, with an overlap of at least 15
  minutes.
- Issuer and audience in configuration.
- One expand-only migration (migration-reviewer, then the owner's `db:commit`).
- Test harness tokens gain the thumbprint claim.
- Admin runbook entry: "client key compromised": end the overlap or disable.
- No work kind, no AWS change beyond the secret.

### Security/Scalability Impact
Isolation unchanged: the tenant comes from the client ID or the token, all reads run under `withTenant`, and
another tenant's client looks unknown. There is no private key material on the server for clients. Cost per
request is unchanged apart from one extra comparison on the row already read.

### Future Migration Path
1. Hashed secret as a second `auth_method` if a launch partner cannot sign.
2. `jti` tracking when token-endpoint volume or a partner's risk justifies it.
3. Client `jwks_uri` or multiple keys.
4. Sender-constrained tokens or mTLS (PADR-044).
5. An OIDC or Keycloak issuer takes over minting behind the same verifier; partners keep the same flow.

### Sources (read 2026-12-13)
- RFC 7523 §2.2 and §3 (rfc-editor.org/rfc/rfc7523.html): `client_assertion_type` value; `iss`, `sub`, `aud`,
  `exp` required; `jti` replay tracking is a MAY.
- RFC 9700 §2.5, January 2025 (rfc-editor.org/rfc/rfc9700.html): asymmetric client authentication RECOMMENDED;
  read the first 100,000 characters only.
- RFC 6749 §4.4 and §5.2, and RFC 7638: established standards, not re-fetched.
- jose: repository pins 6.2.12; npm registry latest is 6.3.1 (read 2026-12-13). That `importJWK`,
  `createLocalJWKSet` and `calculateJwkThumbprint` exist in 6.2.12 is unverified; confirm at build.
- That some cloud providers accept self-signed service-account JWTs (Alternative B): unverified.
- Repository: 05c 189, 252-277; 05f 231, 235, 300, §25 (PADR-091); TASKS-M10.md 46-48, 58, 86, 239-248;
  `src/platform/http/identity.ts` 1-50; `src/platform/http/auth.ts` 113-165, 212-215; `src/app/compose.ts`
  367; `test/support/api.ts` 82-88; migrations 000001:123-134 and 000006:19, 46-63;
  `src/platform/policy/roles.ts`; `src/platform/identity/second-factor.ts` 117.

### Classification
- **Build for launch:** token endpoint, signed assertion, platform signing key and wiring, key columns,
  24-hour overlap, end-overlap and disable actions, step-up, grants read view, `service_clients.manage`.
- **Design the seam now:** hashed-secret `auth_method`; contract step to NOT NULL.
- **Not needed until measurements justify:** `jti` replay store; multiple keys or `jwks_uri`; mTLS.

## 27. PADR-093 — Per-tenant default classification for new free-text custom fields; an explicit classification always wins (REFINEMENT AND AMENDMENT)

Status: **ACCEPTED 2026-12-13**, under the owner's direct instruction given during this milestone, "Please don't
stop for any kind of approvals for M10" — the same authority basis PADR-091 and PADR-092 were accepted under.
Drafted PROPOSED by `decision-recorder` (its standing rule: it never self-marks a decision Accepted).

Refines PADR-004 Stage 04 (05a:173, the Erasure bullet's last sentence), the PADR-024 Stage 04 note (05b:182) and
the PADR-024 consolidated reading (05e:104, "data classification per tenant (health by default on health-vertical
tenants)"). PADR-024's hosting content is superseded by PADR-060; its classification line was never a mechanism,
and this decision supplies one. It changes nothing in PADR-036 (field catalogue and visibility, 05c:35-36) or
PADR-017. It **replaces the task file's citation of PADR-042**: PADR-042 (05c:192-212) is "Retention and erasure
roles" and has nothing to do with classification. Under 05f > 05e > Part 2 > 05a–05d, it governs where it differs.

### Exact text that changes
- 05a:173 (snapshot; owner refresh only): "On health-vertical tenants, free-text custom fields default to
  classification health (PADR-024)." becomes "A free-text custom field created without an explicit classification
  takes the tenant's free-text default (normal or health); health-vertical tenants are provisioned with health;
  an explicit classification always wins (PADR-093)."
- 05b:182 (snapshot; owner refresh only): "on health-vertical tenants, free-text custom fields default to data
  classification health" becomes "on tenants whose free-text default is health (every health-vertical tenant is
  provisioned so), free-text custom fields created without an explicit classification are health (PADR-093)". The
  rest of the note is unchanged.
- 05e:104 (snapshot; owner refresh only): "data classification per tenant (health by default on health-vertical
  tenants)" becomes "data classification per tenant (a free-text default setting, health on health-vertical
  tenants; PADR-093)".
- 09_CRM_ARCHITECTURE_BLUEPRINT.md:310 (snapshot; owner refresh only): "classification is per tenant, health by
  default on health-vertical tenants, including free-text custom fields (PADR-004, PADR-024)" becomes "a free-text
  custom field without an explicit classification takes the tenant's free-text default (health on health-vertical
  tenants); an explicit classification wins (PADR-004, PADR-093)".
- `docs/build/TASKS-M10.md:273`: "Decisions: PADR-042, `05e` §4 line 104" becomes "Decisions: PADR-093 (refines
  PADR-004 Stage 04, PADR-024 Stage 04 note, 05e:104)". Line 276 keeps its criterion and appends "; a non-text
  field ignores the default; existing fields keep their classification".
- `AGENTS.md` "Next number" becomes **PADR-094**.
- Unchanged: the three classifications (`fields.ts:9`); the classification–permission pairing (`fields.ts:28-31`,
  `register()` 58-71, `createFieldDefinition` 209-218); classification and permission immutable after creation
  (`custom-fields.ts:60`); code-defined catalogue fields; PADR-042.

### Decision
1. **Setting.** Each tenant has one value, `free_text_default`, either `'normal'` or `'health'`. It decides the
   classification of a new **free-text** custom field (`field_type = 'text'`) created without an explicit
   classification. `'sensitive'` is left out on purpose: no accepted decision asks for it, and widening the CHECK
   later is a one-line change.
2. **Storage.** A new tenant table, `platform.field_settings`, owned by the custom-fields platform module
   (`src/platform/fields`). Columns: `tenant_id uuid primary key default platform.current_tenant_id() references
   platform.tenant (id)`; `free_text_default text not null default 'normal' check (free_text_default in
   ('normal','health'))`; `version integer not null default 1`; `updated_at timestamptz not null default now()`.
   Protected by `call platform.protect_tenant_table(...)`. Grants: `select, insert, update` to `crm_app`, `insert`
   to `crm_provisioner`. The migration follows 000057's guarded `do` block and bumps `platform.schema_version()`.
   Not a column on `platform.tenant` (the app has only SELECT there, 000001:59, and its `tenant_self` policy has
   no WITH CHECK of its own), and not a generic settings table (TASKS-M9.md:35; PADR-017).
3. **Default for existing and new tenants.** Existing tenants: no row is written, and a missing row reads as
   `'normal'` — behaviour is exactly as today, nothing is reclassified. New tenants: provisioning
   (`src/platform/tenancy/index.ts`, next to the `feed_state` insert) writes `'health'`, because the only vertical
   is dental/healthcare (PADR-004, PADR-024 Stage 04). No vertical flag is added to `platform.tenant`.
4. **Precedence: explicit always wins.** The API's `classification` member is optional. If present, it is used as
   sent, including `'normal'` on a health-default tenant and `'health'` on a normal-default tenant. If absent: a
   `text` field takes the tenant's `free_text_default`; any other type takes `'normal'`, as today.
5. **One resolver, applied before the tier check.** `resolveNewFieldClassification(tx, fieldType, explicit?)` in
   the fields module, called by both the route (`custom-fields.ts:267`, before `p.access.require(tier)`) and
   `createFieldDefinition` (`fields/index.ts:207`, replacing `?? 'normal'`), before the unchanged pairing check —
   so the default can never produce a health field without its tier permission; the creator gets the existing 403
   rather than a silent fallback to `'normal'`.
6. **Scope.** Only tenant-created custom fields through `createFieldDefinition`. Code-defined catalogue fields
   (`fields.ts`) and vertical fields are fixed in code with their own pairing; the setting never reaches them.
7. **Not retroactive.** Changing the setting affects only fields created afterwards; classification stays
   immutable after creation (`custom-fields.ts:60`).
8. **Who sets it.** `GET`/`PATCH /v1/custom-field-settings` (JSON Merge Patch, required `If-Match`, ETag from
   `version`), behind `custom_fields.manage` (Tenant admin template). Every change audited (old/new value, codes
   only). No step-up and no new permission to lower it: any holder of `custom_fields.manage` may already send an
   explicit `'normal'`, so lowering the default grants no new reach. No new Problem codes.
9. **Existing dental tenants (owner question, resolved):** turn the setting on now, as a recorded tenant-admin
   change (an explicit `PATCH` after this ships), not a migration backfill — so the change is visible in the
   audit trail and does not silently alter behaviour for any tenant mid-migration. Recommended and accepted under
   the same 2026-12-13 authority; applied once M10-06 merges, for the dev/test seed tenants that model it (there
   is no production deployment of M10 yet).
10. **Tests (always tested — permissions, isolation, migration):** explicit `'health'` on a normal-default tenant;
    explicit `'normal'` on a health-default tenant (both override directions); a `text` field with no
    classification on a health-default tenant gives health and 403s without `health_data.view`; a non-text field
    with no classification gives normal regardless of the setting; existing fields unchanged after the setting
    changes; tenant A's setting neither affects nor is readable by tenant B; the settings route itself (200, 403
    without permission, 412 on a stale If-Match).

### Five layers
Core platform capability: `platform.field_settings` and its protection. Reusable platform capability: the
resolver and the settings route. Tenant configuration: the value of `free_text_default`. Domain logic: none.
Vertical module: the value written at provisioning for the health vertical (today a provisioning constant, since
there is one vertical). Code, not configuration: which field types count as free text, the allowed values, the
classification–permission pairing, immutability after creation.

### Problem/Context
M10-06 asks for a tenant-level "health data by default" setting and a rule for how it interacts with a field's
own classification. The accepted text (05a:173, 05b:182, 05e:104, 09:310) says free-text custom fields default to
health on health-vertical tenants, but never says how: no definition of "health-vertical tenant" exists in code
(`platform.tenant` has no vertical column), no rule for "explicit", no statement on catalogue fields or on
retroactivity. Both the route and `createFieldDefinition` hard-code `'normal'` today. The task file cites
PADR-042, which is unrelated (retention holds).

### Alternatives
- **A column on `platform.tenant`.** Rejected: `crm_app` has only SELECT there; its permissive policy has no
  WITH CHECK of its own, so a write path would rest on column grants alone, uncaught by `db-catalog.ts`; also
  puts the fields module's configuration outside the module.
- **Apply the default to every field type, not just text.** Rejected: the accepted text says free text
  specifically (05b:182); applying it to dropdowns like "treatment interest" would hide them from front-desk
  staff without cause.
- **Let the tenant default override even an explicit classification.** Rejected: contradicts the task's own
  criterion and PADR-004's "default" wording; would need a new permission model nothing asks for.
- **A generic `vertical` flag on the tenant.** Rejected for now: one vertical exists; a flag nobody else reads is
  speculative ("do not make everything dynamic").
- **Backfill `'health'` into existing tenants via the migration.** Rejected: silently changes API behaviour for
  existing tenants (a create that worked yesterday 403s); left as the explicit, audited admin action in point 9.
- **Silently fall back to `'normal'` when the creator lacks the tier permission.** Rejected: defeats the default
  silently, the exact failure mode the default exists to prevent.

### Reason
The smallest mechanism that makes the accepted rule real: one value, owned by the module it configures, behind
the standard tenant policy, feeding the one place a classification is chosen, with the existing pairing check as
the only gate — and it changes nothing that exists today.

### Trade-offs
On a health-default tenant, an admin without `health_data.view` must choose `'normal'` explicitly for a normal
text field — leaving it out gives 403. New free-text fields on those tenants are hidden and unsearchable by
default for staff without health access, which is the intended effect. The setting is a convenience, not a
guarantee: an explicit `'normal'` is always allowed. One extra primary-key read per field creation.

### Risks
A tenant turning the default off and staff typing clinical details into normal fields — accepted under PADR-004's
"default" wording, every change audited. Existing dental tenants stay `'normal'` until the admin action in point 9
runs. A future second create path for custom fields (import, vertical packs) bypassing the resolver — mitigated,
since `createFieldDefinition` is the only writer of `platform.field_definition`. A UI that always sends a
classification turns the default into a pre-filled choice — acceptable if the form pre-fills the resolved value.

### Operational Impact
One expand-only migration (migration-reviewer, then the owner's `db:commit`); no work kind, event, change-feed
entry or AWS change; one provisioning line for new tenants; no change to `tools/checks/` (standard tenant policy).

### Security/Scalability Impact
Standard tenant table under `withTenant`, tenant from the session (PADR-019); app keeps read-only access to
`platform.tenant`; no personal data stored or logged, audit holds codes only; the tier pairing still decides who
may create health fields; cost is one indexed primary-key read per field creation.

### Future Migration Path
Widen the CHECK to `'sensitive'` if needed; a second vertical supplies its own provisioning default (a tenant
vertical flag only if several features need one); per-entity-type defaults if a tenant asks; a guarded
reclassification flow for existing fields (new field + migration, PADR-004) if real demand appears.

### Sources
Read 2026-12-13: PostgreSQL 18 `CREATE POLICY` docs (ALL is the default command; with only USING, that clause is
used for both USING and WITH CHECK). Repository: 05a:150-175; 05b:176-183; 05c:35-36, 192-212; 05e:13,104,137;
09:310; TASKS-M10.md:272-277; TASKS-M9.md:31-35; `src/platform/policy/fields.ts:9-71`;
`src/platform/fields/index.ts:174-218`; `src/platform/http/routes/custom-fields.ts:31-60,228-283`;
`src/platform/db/schema.ts:10-18`; `src/platform/tenancy/index.ts:41-63`; `migrations/committed/000001:42-62,
243-249`, `000057`; `tools/checks/db-catalog.ts:20-88,149-171`. No vendor, version or price facts are involved.

### Classification
- **Build for launch:** the `platform.field_settings` table and migration; the resolver in `createFieldDefinition`
  and the route; the settings route with audit; provisioning writes `'health'`; the tests in point 10; the
  existing-dental-tenant admin action in point 9.
- **Design the seam now:** the vertical-supplied provisioning value; widening to `'sensitive'`; a settings-screen
  toggle (UI task to be scheduled; not in M10-06's criteria).
- **Not needed until measurements justify:** a tenant vertical flag; per-entity defaults; a reclassification tool.


## 28. PADR-094 — Staff e-mail is sent over SMTP with TLS through the one mail helper; any SMTP provider, SES's SMTP endpoint included (AMENDMENT, ACCEPTED by the owner 2026-12-21)

Status: ACCEPTED by the owner 2026-12-21 (M10-13, AskUserQuestion on the missing production e-mail sender): "I think we can send the mails by using smtp. Please use those". Drafted by `decision-recorder`. AMENDMENT to PADR-039 (05e §4 row 039) and PADR-071 Decision 2 (05f §4); refines the one mail helper. Under 05f > 05e > Part 2 > 05a–05d it governs where it differs.

### Exact text that changes
- 05f:228 "Mail goes through the one mail helper via SES in ap-south-1." becomes "Mail goes through the one mail helper over SMTP with TLS required (PADR-094); the provider is a deployment setting, SES's SMTP endpoint included." The content sentence stays; "SES event destinations that log recipients stay off" reads "when SES is the provider".
- 05f:266 "SES limits ... SES production access, quotas and price: unverified" becomes "the provider's sending limits ... the chosen provider's limits and price: owner's go-live check (PADR-094)". 05f:275 "SES is already planned (PADR-039)" becomes "an SMTP account and credentials are a go-live item (PADR-094)". 05f:276 "SES configuration" becomes "the SMTP sender's configuration". 05f:281 "SES ap-south-1 is in the PADR-024/060 footprint" becomes "mail leaves through the chosen SMTP provider (PADR-094)".
- Snapshot, owner refresh only: 05e:117 "staff e-mail through SES in ap-south-1" becomes "staff e-mail over TLS SMTP through the one mail helper, any provider (PADR-094)". 05c:132 "identity emails sent through a non-UAE path (R-010)": the mail-path part is closed by this decision (owner's standing rule: a provider's hosting region is not a risk item). Blueprint 09:37, 09:103 and 09:412 become "an SMTP provider for staff e-mail (PADR-094)"; 09:868 "SES" becomes "SES only if chosen as the SMTP provider".
- Code comments: `src/platform/mail/index.ts:2-3`, `src/app/main.ts:22-24`.
- Unchanged: content rules (a code and the product name; the invite link with its token in the fragment; the second-factor notice without secrets; never patient or tenant data); sending after the response path is decided (`src/platform/identity/index.ts:233-236`, `invite.ts:103-106`); `CRM_DEV_MAIL_FILE` refused outside development and test.

### Decision
1. **One SMTP sender inside the one helper.** `src/platform/mail` gets an SMTP `Mailer` on a maintained SMTP client library (no hand-written SMTP). All callers keep the `Mailer` interface: sign-in codes, invites, second-factor notices, and `tools/ops/reset-second-factor.ts:88`.
2. **TLS required.** Implicit TLS (465) or STARTTLS that must succeed (587), with the certificate checked. A server that does not offer TLS is refused, never used in plain text. Port 25 is not used.
3. **Settings, not code; one sender for the deployment, not per tenant.** Host, port, user, password and From address come from the environment (the password from the secret store once it exists). The password is never logged or put in an error. A failure logs the event code only (`identity.mail_failed`).
4. **Production refuses to start without them.** `assertApiProductionConfig` names the missing setting, never its value. Ops tools that send mail do the same check. `unconfiguredMailer` is left for non-production only.
5. **Bounded.** Connection, greeting and socket timeouts plus a small pool, so a slow provider cannot pile up sends in the API. Open and click tracking off (it would pass the invite link, token included, through the provider's redirect).
6. **Layers.** Core platform: the sender, the TLS rule, the start-up check. Reusable platform capability: `Mailer` for any later platform mail. Tenant configuration, domain logic, vertical: none. Not dynamic: TLS, content rules.

### Problem/Context
Production wires `unconfiguredMailer` (`src/app/main.ts:24`). Every sign-in code and invite fails, only an event code is logged, and nobody can sign in to production (found by the M10-13 plan review). The accepted texts name SES in ap-south-1, but no AWS account exists yet. The owner chose SMTP.

### Alternatives (strongest case for each)
- **SES API through the SDK with the task's IAM role (as written).** No long-lived password, native event destinations. Not chosen: the owner chose SMTP, and it ties sending to an AWS account that does not exist yet. SES's SMTP endpoint works under this decision; an SES-API sender can be added behind `Mailer` later.
- **One vendor's HTTP mail API.** Richer delivery and bounce webhooks. Not chosen: lock-in for a few mails a day; SMTP works with all of them.
- **Own mail server.** Full control. Rejected: a 1-2 person team cannot carry IP-reputation and deliverability work.
- **Keep the dev file until AWS exists.** Nothing to build. Rejected: production stays unable to sign anyone in, silently.

### Reason
Every provider accepts SMTP. The owner can start with any account and move later by changing settings, not code; `Mailer` keeps every caller unchanged.

### Trade-offs
A long-lived SMTP password replaces a role credential. A new dependency in the sign-in path. No bounce or delivery feedback at launch.

### Risks
- Deliverability: without SPF, DKIM and DMARC on the sending domain, codes go to spam or are refused. The owner's go-live step.
- Credential rotation and leaks: rotate by a rolling restart with the new secret, then revoke the old one; the password is never logged.
- Rate limits: the per-account and per-source code limits (PADR-071 Decision 2) bound volume; the provider's quota is checked at go-live.
- Silent failure: sends are fire-and-forget with no retry, so a provider outage blocks every sign-in while only logs show it. Mitigation: alert on the `identity.mail_failed` rate through the alert channel (PADR-059), a go-live item.

### Operational Impact
Production settings for the sender; runbook lines for a mail outage and for rotation; DNS records for the sending domain; outbound traffic on 587 or 465 through the NAT. No migration, no work kind, no API change.

### Security/Scalability Impact
No tenant or patient data in mail; isolation unchanged. TLS protects only the hop to the provider; the code stays a single-use, 10-minute credential. Volume is tiny; one pool per process is enough.

### Future Migration Path
An SES-API or HTTP-API sender behind `Mailer`; bounce and complaint handling; a queued retry only if failures are measured (a queued item would hold the plain code, so not by default); a second provider for failover.

### Sources (read 2026-12-21)
AWS SES "Obtaining Amazon SES SMTP credentials using IAM" (https://docs.aws.amazon.com/ses/latest/dg/smtp-credentials.html): all connections require TLS; STARTTLS on 25/587/2587, TLS Wrapper on 465/2465; SMTP credentials are per Region and differ from AWS keys. AWS General Reference, SES endpoints (https://docs.aws.amazon.com/general/latest/gr/ses.html): `email-smtp.ap-south-1.amazonaws.com`. Google Email sender guidelines (https://support.google.com/mail/answer/81126): all senders need SPF or DKIM; bulk senders need SPF, DKIM and DMARC. SMTP library: Nodemailer (`npm view nodemailer version` on 2026-12-21: 10.6.8; 10.6.9 was published later the same day, 2026-12-21 07:22 UTC, and 10.6.8 stays pinned, the copy `smtp-server` also pins). Repository: the lines cited above.

### Classification
Build for launch: the SMTP sender, TLS rule, start-up refusal, timeouts, failure alert. Design the seam now: other senders behind `Mailer`, bounce handling. Not needed until measurements justify: queued retry, failover, per-tenant senders.

## 29. PADR-095 — New tenants start with e-mail-code sign-in; a second factor for tenant admins is the tenant's own setting (AMENDMENT, ACCEPTED by the owner 2026-12-21)

Status: ACCEPTED by the owner 2026-12-21 (M10-13, AskUserQuestion: should the new ops tool's sign-in policy require a second factor for admin roles from day one?): "No, e-mail code only". Drafted by `decision-recorder`. AMENDMENT, not a clarification: 05f §7.2 (530-532) says tenant admins "must add a second factor". It amends §7.2 for tenant admins only, PADR-071 Decision 6 and Risks (05f §4), and the wording of PADR-091 Future Migration Path step 1. It records what M10-04b built: the default policy adds nothing for admins (`TASKS-M10.md:240-241`). Under 05f > 05e > Part 2 > 05a–05d it governs where it differs.

### Exact text that changes
- 05f:530-532 "tenant admins and operator support access must add a second factor to the e-mail one-time code: a passkey (WebAuthn), with an authenticator app (TOTP) as the fallback." becomes "Operator support access must add a second factor to the e-mail one-time code: a passkey (WebAuthn), with an authenticator app (TOTP) as the fallback. Tenant admins must add one when their tenant's sign-in policy requires it; a new tenant starts with e-mail code only, and its admin tightens the policy in the product (PADR-095)."
- 05f:543 "admins enrol a passkey or app" becomes "operators, and admins whose tenant requires it, enrol a passkey or app". 05f:550 "meets PADR-039 for privileged accounts" becomes "meets PADR-039 for operator access, and for tenant admins where the tenant requires a second factor".
- 05f:233 (PADR-071 Decision 6), from "The first tenant is provisioned with ..." to "... or when the owner chooses.", becomes: "Every new tenant is provisioned with no sign-in policy row, read as ['email_otp'] (PADR-095). The default is recorded here; each tenant's history starts with its admin's first audited change. Operator support access always needs a second factor (§7.2, PADR-091). The exception does not expire when a stronger method ships; it ends per tenant when its admin tightens the policy, or when the owner changes this default." The health-vertical "MFA required" default stays recorded as a target but is not applied at provisioning.
- 05f:265 "passkey required for admins (recommended)" becomes "a second factor for admins where the tenant requires it; always for operator access".
- 05f:2456 (PADR-091 Future Migration Path 1): after "for tenant admins" add "(when the tenant's policy requires it; PADR-095)".
- `docs/build/TASKS-M10.md:233` "so it needs no new PADR" becomes "the tenant-admin default is recorded in PADR-095".
- Unchanged: operator Membership sessions are gated at sign-in whatever the policy (M10-04b); approving operator access needs a fresh second factor within 10 minutes (`src/platform/http/routes/operator-access.ts:196-205`, PADR-091 point 5); service-client step-up (PADR-092); PADR-039's AAL2 target (still unmet for admins who keep the default).

### Decision
1. Tenant creation (the M10-13 `ops:create-tenant` tool and `provisionTenantWithAdmin`) writes no `platform.tenant_sign_in_policy` row, so the tenant reads `['email_otp']` (`src/platform/security/sign-in-policy.ts:16, 42-49`). The tool has no option to set a stronger policy; there is one audited path only.
2. The tenant's admin may tighten it at any time on the sign-in policy screen (`PUT /v1/sign-in-policy`, `sign_in_policy.manage`, one audit row) to `['totp']`, `['passkey']` or `['totp','passkey']`. Enrolment stays reachable while a session is restricted, so tightening cannot lock the admin out (M10-04b tests).
3. This is a product setting, not a legal position: whether a clinic must use a second factor is for the clinic and the owner's team to decide.
4. Layers. Tenant configuration: `required_methods`. Core platform: the enforcement, the default constant, and the operator gate (not configurable). Vertical: the health "MFA required" target stays recorded, not applied.

### Problem/Context
M10-13 adds a supported way to create a tenant, and it has to pick the starting sign-in policy. §7.2 asks admins to have a second factor. The owner chose e-mail code only for new tenants.

### Alternatives (strongest case for each)
- **The tool sets `['totp','passkey']` for admins (§7.2 as written).** Closes "one mailbox opens a tenant" from day one. Not chosen: the owner's answer; it also adds an enrolment step to every clinic's first sign-in.
- **Default e-mail only, plus a tool flag to require a factor.** Not chosen: a second path to a security setting outside the audited screen.
- **E-mail only for N days, then tighten automatically.** Rejected: an automatic change can lock admins out without warning.

### Reason
Keeps onboarding as simple as the clinic's current tool, leaves the choice with the tenant, and adds no code: M10-04b's default already behaves this way.

### Trade-offs
Admins who keep the default have single-factor sign-in, so PADR-039's privileged-account target is met only where a tenant opts in.

### Risks
- One stolen admin mailbox opens the whole tenant, §7.2's own reason. In place: 24 h and 1 h sessions, the new-device notice, audit, the gated operator access. **Gap:** PADR-071 Decision 4's step-up for export and role or Membership changes is not built (`requireFreshSecondFactor` is used only in `operator-access.ts` and `service-clients.ts`, checked 2026-12-21).
- Sign-in depends on mail delivery (PADR-094).

### Operational Impact
None new. The onboarding runbook tells a clinic's admin where the sign-in policy screen is.

### Security/Scalability Impact
Isolation unchanged: the policy is a row-level-security-protected per-tenant row read under `withTenant`. Operator gates do not change. No scale effect.

### Future Migration Path
An in-product prompt asking admins to enrol; the PADR-071 Decision 4 step-up for exports and role changes; a per-vertical default once a vertical template exists; staff-wide MFA per tenant through the same setting.

### Sources (read 2026-12-21)
Repository only: 05f:185-306 (PADR-071), 528-555 (§7.2), 2314-2490 (PADR-091); `src/platform/security/sign-in-policy.ts`; `src/platform/http/routes/operator-access.ts:190-209`; `docs/build/TASKS-M10.md:226-265, 640-652`.

### Classification
Build for launch: the tool writes no policy row (M10-13). Design the seam now: the enrolment prompt, a vertical default. Not needed until measurements justify: automatic tightening.

## 30. PADR-096 — Giving roles is its own permission, `roles.assign`; the Clinic admin template holds it (ACCEPTED by the owner 2026-12-21)

Status: ACCEPTED by the owner 2026-12-21 (M10-20, AskUserQuestion after the isolation audit's M1: "Split: new
roles.assign"). Extends PADR-040 (the escalation rule) and the role templates of M10-10 (PADR-007). No migration.

### Decision
1. A new platform permission `roles.assign`: read the tenant's roles (`GET /v1/roles`) and give or take roles away
   (`PATCH /v1/members/{id}` with `role_assignments`, and the removal of a member who holds roles), always under the
   escalation rule and its mirror (nobody gives, or takes away, more than they hold for that scope).
2. `roles.manage` keeps everything else: changing what a role holds (`POST /v1/roles/{id}/field-visibility`),
   revoking another person's break-glass grant, and being one of the two permissions the last-admin guard counts.
   It still also assigns roles. The Tenant admin role gains `roles.assign` like any new catalogue permission
   (provisioning, and the worker's top-up for existing tenants, M10-12); until it holds it, giving or taking away a
   role that contains `roles.assign` (a topped-up Clinic admin) is refused for it too (fails closed).
3. `roles.assign` is admin-tier (`ADMIN_TIER_PERMISSIONS`): the tenant's sign-in policy applies to its holders.
4. The "Clinic admin" template holds `roles.assign` and `forms.submit` (with its earlier `members.manage`), so it can
   give Manager, Front desk, Call centre and Clinic admin, never Doctor, Marketing or Tenant admin. Existing tenants
   gain the two only through the operator command `tools/ops/backfill-role-templates.ts` (dry run first, audited), and
   only where the role still has the template's earlier shape.

### Problem/Context
Review 3 (M3): the Clinic admin template had `members.manage` without any right to give roles, so its invites landed
with no role. Giving it `roles.manage` (the first build of M10-20) also let it switch the sensitive-data tier on for
Front desk or Marketing (patient data), switch it off for doctors, and revoke a doctor's emergency access (isolation
audit M1).

### Alternatives (strongest case for each)
- **Clinic admin holds `roles.manage`.** No new permission, smallest change. Not chosen: a clinic-level admin would
  decide which roles see sensitive patient fields, which the owner keeps with the Tenant admin.
- **Restrict the field-visibility route and break-glass revoke by role name.** Rejected: permissions are checked by
  key, never by role name (PADR-007); a custom role would slip through.
- **No right to give roles; only the Tenant admin gives roles.** Rejected: the invite flow would stay half-done for
  every clinic admin (review 3 M3).

### Reason
Least privilege: assigning people to roles is a daily clinic task; deciding what a role may see is a tenant-level one.

### Trade-offs
One more permission to explain on the Roles screen. A `roles.assign` holder can still remove other members whose roles
it could give (for example another Clinic admin or a Manager), because taking away follows the same rule as giving.

### Risks
- A Clinic admin can give the Clinic admin role to others, spreading `roles.assign`; each such change is audited.
- Before the top-up command runs, an existing tenant's Clinic admins cannot give roles (fails closed).

### Operational Impact
Run the backfill command once per environment that has tenants from before M10-20 (none in production today).

### Security/Scalability Impact
Tenant isolation unchanged: no new table, the checks run in the one enforcement point and `src/platform/policy/roles.ts`.
The sign-in policy now covers Clinic admins. No scale effect.

### Future Migration Path
If roles become editable beyond the three tiers, that stays `roles.manage`. A per-Location `roles.assign` would
follow the existing per-scope escalation rule without a new decision.

### Sources (read 2026-12-21)
Repository only: `.orchestration/M10-close-3/review.md` (M3, L1); `src/platform/policy/roles.ts`, `catalogue.ts`,
`role-templates.ts`; `src/platform/http/routes/members.ts`; `src/modules/contact/break-glass-routes.ts:206`;
`docs/build/TASKS-M10-FOLLOWUPS.md` M10-20.

### Classification
Build for launch (M10-20).

## 31. PADR-097 — Platform billing at launch: one payment-provider port with a manual adapter; plans and bundles as data; renewal reminders; a bundle's end never suspends a tenant (AMENDMENT, ACCEPTED)

Status: AMENDMENT, ACCEPTED under the owner's standing instruction of 2026-12-22 ("complete the milestone; you do not
need to ask for any approval"); recommended option taken. Drafted by `decision-recorder`. AMENDMENT to PADR-066 (05e
§11.6, line 300; accepted in §12, line 316). It refines PADR-022 (plans as data, Part 2:460), applies PADR-031 (the
human gate on suspension) and changes when Q-052 is due (08b:52-58). It closes build plan gap 9 (claude/14:382), except
for the choice of an online provider. Under 05f > 05e > Part 2 > 05a–05d it governs where it differs.

### Exact text that changes
- Snapshot, owner refresh only: 05e:300 "purchase, invoices and renewals through a payment-provider adapter (provider
  chosen by the owner per market); renewal reminders; the bundle state drives the PADR-031 lifecycle with its human
  gate." becomes "purchase, invoices and renewals through one payment-provider port. At launch it has one manual
  adapter: the operator records the purchase and the payment, and the CRM issues its own invoice record. Online
  providers per market are added as adapters when Q-052 is answered. Renewal reminders go out 30, 7 and 1 days before a
  bundle ends. A bundle's end puts the tenant on the operator's decision-due list, and suspension stays the PADR-031
  operator command (PADR-097)." The sentence "The CRM does not store card data." stays.
- 05f:14 "Q-052: later (before the billing milestone)." reads, from this decision, "Q-052: later, before the first
  online payment adapter; the launch manual adapter needs no provider (PADR-097)." 05f:525 row 26 likewise.
- Snapshot, owner refresh only: 08b:56 "before the billing milestone" becomes "before the first online payment adapter
  (PADR-097)"; 14:382 gap 9 is "closed by PADR-097, except the online provider (Q-052)"; Part 2:460 gains "the
  operator may set per-tenant limit overrides within platform bounds, and each one is audited (PADR-097)".
- Code: `src/platform/limits/index.ts` `PLANS` stays only as the seed values for the plan rows; `PlanResolver` reads
  `platform.plan` and `platform.tenant_plan`.
- Unchanged: PADR-022 limit values and over-limit rules; the monthly allowance; PADR-031 states, the 30-day patient
  protection and the human gate; the PADR-094 mail content rules; no card data.

### Decision
1. **One port, one adapter at launch.** `src/platform/billing` defines the payment-provider port: record a purchase,
   record a payment, issue an invoice record, read the state. The launch adapter is **manual**: the operator records a
   bundle purchase and its payment (bank transfer, or an invoice paid outside the CRM) with `tools/ops/record-bundle.ts`,
   as an operator identity, dry run first, one audit row per change. No new sub-processor; card numbers never enter the
   CRM by any path.
2. **The invoice record.** A number that is never reused (one platform sequence, assigned inside the issuing
   transaction), the period, the amount the operator recorded (integer minor units) and the currency (ISO 4217, from
   the locale component). Wording, tax fields and legal content are settings for the owner's team; no legal or tax
   analysis is made here.
3. **Plans and bundles are data.** `platform.plan` (platform table, no `tenant_id`) holds the definitions.
   `platform.tenant_plan` holds each tenant's plan with optional per-limit overrides inside bounds the platform defines
   per limit; security and data-protection capabilities are never plan-limited. `platform.tenant_bundle` holds the
   bundle (3, 6 or 12-month term as a check constraint, start, end, recorded payment state). Tenant tables: ENABLE +
   FORCE RLS with the standard policy. The allowance stays monthly. A smaller plan never deletes data: caps block
   additions only.
4. **Prices are not in the repository.** They are the owner's commercial data; the invoice amount is what the operator
   records.
5. **Renewal reminders.** Mentor default 30, 7 and 1 days before a bundle ends (one platform setting). Tenant admins get
   an `admin_alert` Task and an e-mail through the one mail helper; the e-mail carries only the product name, the end
   date and a link (PADR-094: no tenant name, no amount). A daily sweep work kind sends each (bundle, offset) once under
   a unique key, on the platform clock, with its PADR-049 attributes declared.
6. **A bundle's end never suspends a tenant automatically.** With no following bundle recorded (also a failed or missing
   payment) the tenant stays in its state and goes on the operator's **decision-due** list; suspension stays the
   PADR-031 operator command.
7. **Tenant view.** Plan, bundle term, end date and invoices are visible to holders of a new admin-tier permission
   `billing.view` (the Tenant admin template holds it), through `withTenant` and the one enforcement point.
8. **Invoice records survive offboarding** (owner question answered with the recommendation): they hold no patient data
   and are kept, detached from the deleted tenant's data, for a period the owner's team sets.

### Problem/Context
PADR-066 sends purchase, invoices and renewals through a payment-provider adapter, but Q-052 (which provider per market)
is open. Gap 9 lists payment collection, invoicing, renewal and failed payment as undecided. Plan limits are hard-coded
(`src/platform/limits/index.ts:29`). M11 needs bundle state to drive renewal reminders and the operator's decisions.

### Alternatives
- **Pick a live provider now.** Online payment and automatic reconciliation from day one. Rejected for launch: Q-052 is
  open; prices, methods and availability would need verifying; it adds a sub-processor and moves money. Each candidate
  becomes an adapter behind the same port later.
- **No billing in M11.** Rejected: bundle state must drive reminders and the decision-due list; limits must be data.
- **Bundles as configuration.** Rejected: no audit trail, no history, no invoice record.

### Reason
Working bundles, invoices and reminders for the first customers without a payment sub-processor; the port makes an
online provider a new adapter, not a redesign.

### Trade-offs
Manual reconciliation by the operator; no self-serve checkout; invoices only as correct as what the operator records.

### Risks
- Silent revenue loss if nobody works the decision-due list: daily operator alert; the owner accepts the rest.
- Wrong entry: dry run, audit row, correcting entries; never edited in place.
- Duplicate reminders after a retry: unique key per (bundle, offset).

### Operational Impact
Runbook entries (record a bundle, correct an entry, work the decision-due list); one work kind; one ops command; one
migration with the plan seed. No external endpoint, no new secret.

### Security/Scalability Impact
Standard RLS and isolation tests on the new tables and routes; `billing.view` is admin-tier; no card data, no personal
data in logs or mail. One row per tenant per bundle; a cheap daily sweep.

### Future Migration Path
An online adapter per market once Q-052 is answered (hosted checkout keeps card data out; a signed provider webhook
becomes an idempotent work item recording the payment through the same path; the provider joins the sub-processor
register). Later: self-serve renewal, proration, dunning messages. Suspension stays human-gated; automatic suspension is
never built.

### Sources (read 2026-12-22)
05e:299-300, 316; 08b:52-58; claude/14:336, 382; Part 2:460; blueprint 09:184-192, 386-390; 05f:14, 525;
`src/platform/limits/index.ts`; `src/platform/mail/types.ts`. Candidate providers, prices and availability: unverified,
to be checked when Q-052 is answered.

## 32. PADR-098 — During a suspension the patient-safety reads keep running, and reminders continue past day 30 until a person decides (AMENDMENT, ACCEPTED)

Status: AMENDMENT, ACCEPTED under the owner's standing instruction of 2026-12-22 (recommended option taken). Amends
the PADR-031 Stage 07 note (Part 2:467-469; 05b:387-389) where it lists what stops during a suspension. Found by
`plan-approver` on the M11 plan: the code holds every one of these kinds while a tenant is suspended.

### Decision
1. While a tenant is suspended, these keep running (no automations are started by them): inbound acceptance AND
   processing into the conversation (so the holding reply can be sent), opt-out and silence handling
   (`src/platform/messaging/silence.ts`), consent mirroring (`messaging/consent-mirror.ts`), and the Unite READ poll
   and confirmation sweep (`unite/poll.ts`, `unite/watch.ts`). Unite writes stay held.
2. Transactional sends (effective category transactional, PADR-035, the same classifier `checkAllowance` uses) run
   while suspended; the decision is made per work item, not per work kind, and is re-checked at claim time so items
   queued before the suspension are covered.
3. At day 30 nothing changes by itself: transactional reminders continue until a person reactivates, extends or starts
   offboarding. The tenant stays on the operator's decision-due list, with a daily operator alert, until then.

### Problem/Context
PADR-031 promises 30-day patient protection, but a suspension that holds inbound processing, opt-out and the Unite
poll would keep sending reminders to a patient who replied STOP, and for appointments cancelled or moved in Unite.

### Alternatives
- Hold everything except sends (the code today plus sends): rejected, the two failures above.
- Stop reminders at day 30 if nobody decides: rejected, a silent stop of patient reminders is a patient-safety gap; the
  commercial cost of a few more reminders is the platform's.

### Reason
A reminder is only safe when the facts behind it (consent, the appointment) are current.

### Trade-offs
A suspended tenant still consumes a little worker time and Unite read calls; the platform pays it.

### Risks
A tenant left suspended for months keeps receiving reminders: the daily decision-due alert limits this.

### Operational Impact
The decision-due list and alert (PADR-097) cover suspended tenants past day 30.

### Security/Scalability Impact
No new data access: the same kinds, the same tenant transactions; Unite reads only.

### Future Migration Path
None needed; a later per-tenant "protection ends" date would be a new decision.

### Sources (read 2026-12-22)
Part 2:467-469; 05b:364-390; `src/platform/work/index.ts:122-185`; `src/platform/messaging/send.ts`;
`src/platform/automation/engine.ts`; `src/platform/messaging/silence.ts`; `src/platform/messaging/consent-mirror.ts`;
`src/platform/unite/poll.ts`; `src/platform/unite/watch.ts`.

### Amendment 1 (2026-12-22, M11-07 review) — ACCEPTED under the owner's instruction of 2026-12-22
**Decision.** "Inbound processing keeps running, with no automations" (point 1) means: an inbound patient message
received while the tenant is suspended starts no automation (no `message.received` trigger). Workflows started by
other events during the suspension (a booking synced from Unite, a booking reply, a hosted form entry, an opt-out) do
start, and only their transactional steps run (point 2); every non-transactional step is skipped with outcome
`tenant_suspended`. **Problem.** Read literally, point 1 would also stop the workflow that schedules the reminder for a
booking made during the suspension, which contradicts point 2 and the M11-07 criterion that a reminder queued during
the suspension is sent. **Alternatives.** Start no workflow at all while suspended (rejected: patients booked during a
suspension would get no reminder). **Risks.** A transactional step of a tenant-configured workflow runs while nobody
at the clinic is watching; bounded by the transactional category and the template rules. **Sources.**
`src/platform/inbound/process.ts` (trigger suppressed while suspended), `src/platform/automation/engine.ts`
(`tenant_suspended` skip), `test/suspension.test.ts`.

## 33. Amendment 1 to PADR-042: erasure fingerprints also record a repeated erasure and WhatsApp user ids, under kind `phone` (AMENDMENT)

Status: AMENDMENT, recorded 2026-12-23 under the owner's M12 instruction of 2026-12-22 (recommended option taken; not a
separate owner answer). On the owner-decision list (`docs/status/STAGE17.md`, entry 95). Built in M12-21. The rest of PADR-042 stands.
Amendment 2 (section 37, accepted 2026-12-24) says what a move does with these rows.

### Decision
1. `platform.erasure_fingerprint` keeps one row for the first erasure of a value, and one further row each time the same value is
   erased again (phone and e-mail). The further row is the fingerprint of the value with a counter (`<value>#again:<n>`). The
   latest date of these rows is the erasure date.
2. A WhatsApp sender without a phone is remembered by the fingerprint of the provider's user id (`wa-user:<id>`), stored
   under kind `phone`.
3. One row is therefore not one person and not always a phone. Nothing may count these rows or show them as persons. Code asks only
   "is this value there, and since when", through `src/platform/retention`.

### Problem/Context
PADR-042 keeps a minimal record after an erasure so that nobody is contacted again. The table was built for one question: was this
phone or e-mail erased (import check). M12-21 needs two more answers. A message sent before the erasure and delivered later must be
blanked, so the latest erasure date is needed; the table's key allows one row per value and its first date stays. And
some WhatsApp senders have only a user id, while the table accepts the kinds `phone` and `email` only.

### Alternatives
- An own kind for WhatsApp ids and an own column for the latest date: the cleanest shape. It changes a constraint and the
  table's meaning for the import check, so it needs a migration and its review. Left for later, not rejected.
- Update the date of the existing row: loses the first date and makes a record that is only added to rewritable.
- Do not remember senders without a phone: a late message would make the erased person new again.

### Reason
It closes the privacy gap with the table, the key and the access rules that exist. The values are hashed before they are
stored, so the prefix and the counter cannot be mistaken for a real phone.

### Trade-offs
The name `phone` is no longer exact, and a reader must know the rule in point 3.

### Risks
A later report or export that counts rows would overstate the number of erased people: written as a rule in M12-04. A value
erased twice before M12-21 has its first date only.

### Operational Impact
None for daily work. The one-time command `npm run ops:clear-erased-messages` reads the same rows.

### Security/Scalability Impact
No new personal data: only keyed hashes (HMAC-SHA-256 with the tenant's key), under the same tenant policy. One small row per
repeated erasure; a lookup reads one more row for each repeat.

### Future Migration Path
When a migration next touches this table: add a kind for provider user ids and a number or date for repeats. The provider
id cannot be read back from a hash, so old rows stay valid under `phone` and lookups check both kinds.

### Sources (read 2026-12-23)
05c:192-215; `migrations/committed/000018-*.sql:68-79`; `src/platform/retention/index.ts:336-382`; `src/app/message-erasure.ts`;
`test/erasure-raw-messages.test.ts` ("erased twice", "a sender without a phone").

## 34. PADR-099 — Partner API choices of M12: the sandbox mark, webhook signature `v2a`, an endpoint belongs to one service client, HTTPS on port 443 only, and entries of gone records also for Location clients (NEW; point 5 is an EXCEPTION to PADR-043)

Status: **PROPOSED**, drafted 2026-12-23 in M12-12b. The recommended options were taken under the owner's M12 instruction of 2026-12-22
not to stop for approvals. The owner has not answered on this record. On the owner-decision list (`docs/status/STAGE17.md`,
entry 100). For point 5 the task file records a "yes" of 2026-12-22 (`docs/build/TASKS-M12.md`, "Needs the owner's yes", 3).
Refines PADR-043, 044, 050 and 060; everything else in them stands.

### Decision
1. **Sandbox (M12-19).** A partner's test environment is an ordinary tenant in the one production deployment with a fixed mark
   `kind = sandbox`, set when the tenant is made and never changed. It holds made-up data only and can never connect to Unite,
   WhatsApp or Meta. A reset is a new sandbox; the old one is offboarded in the normal steps.
2. **Signature.** Webhooks are signed by Standard Webhooks 1.0.0 as changed on 2026-11-18: `v2a` (Ed25519) by default, `v1`
   (HMAC-SHA256) on request. The deprecated `v1a` is not built. The scheme is chosen when the endpoint is made and never changes. Each
   endpoint has its own key. A replaced key signs beside the new one for 24 hours and is then removed.
3. **An endpoint belongs to one service client.** That client's roles, read at each delivery, decide what is sent, by the same
   check as the feed. Disabling the client stops its webhooks. A staff member with `webhooks.manage` names the client; a service
   client with that permission can make and change endpoints of its own only. **Open choice:** staff need a fresh second factor to add
   an endpoint, change its address or rotate its key, but not to change its subscriptions, because a message carries ids only and
   the client's rights still filter it. Recommended: leave it so.
4. **HTTPS on port 443 with a host name only.** No other port, no IP address, no user info. Every address of the name must be public, at save
   time and at every delivery.
5. **Exception to PADR-043.** PADR-043 says entries a client cannot see are skipped. Entries `erased`, `merged` and
   `removed_from_scope` are also given to a client limited to some Locations, when it holds the view permission of the record type.
   They carry the id only, and the survivor's id of a merge only when the client may read the survivor. The same rule holds for the feed
   (M12-11) and for webhooks (M12-13).

Points 6 to 8 were added on 2026-12-23 in M12-13. They are built, and they are **proposals: the owner has not answered them**.

6. **A work item stands for an endpoint, not for a delivery** (refines PADR-050, "one delivery item per subscription and change
   entry"). Each delivery is a row of `platform.webhook_delivery`; two work items per endpoint send them one after the other.
7. **Pool (c) has 8 places, and one tenant at most 3** (PADR-049's sizing note says 4 places). The
   8 places are per worker process; the 3 of a tenant are counted over all of them.
8. **A slow success counts.** An answer after 5 seconds or more leaves that endpoint one request at a time for 10 minutes. It is no
   failure. Since M12-14 it causes PADR-050's slow-endpoint notice: at the second slow success in a row, then not again until a fast one came
   between, and once a day at most.

Points 9 to 11 were added on 2026-12-23 in M12-14. They are built, and they are **proposals too: the owner has not answered them**.

9. **An endpoint is paused at most 91 hours after the first failure since its last success** (PADR-050: "the whole retry period, about 3 days").
   91 hours is the longest the ten attempts can take. A wait the receiver asked for counts and is cut at that moment, when a last attempt decides;
   time in which maintenance or a suspension kept us from sending does not count. **This is a proposed amendment to PADR-050, unanswered:** PADR-050 says 429, 502, 503 and 504 only "slow
   down that endpoint". Here they still never make it `failing`, but a receiver that answers nothing else for the whole period is `paused`.
10. **A replay is asked for one delivery at a time, and a test ping is tried once** and changes nothing in the endpoint's health. Both have limits per
    endpoint and per tenant. **A known limit (proposed):** a ping shows the status code and the duration of one request to an address the caller chose, so
    somebody with `webhooks.manage` can use it to see whether a public host answers on port 443. It never reaches a private address, sends a fixed
    signed body, shows nothing of the answer, is limited to 20 a minute for a tenant and is audited.
11. **The delivery list does not show the entry** (PADR-050's admin view: "entry, status code, latency, attempt"). It shows the type of the change, not the
    id of the record: a person with `webhooks.manage` need not have the right to see that record, and no history answer holds record ids. The receiver has the id under the same `webhook-id`.

### Problem/Context
PADR-043 and PADR-050 leave open whose rights decide what an endpoint is told, which signature id is used, and which ports are allowed.
PADR-044 asks for a sandbox, and PADR-060 allows one production deployment. Once a record is erased or merged, its Location
can no longer be read, so a strict reading of PADR-043 would never tell a Location client to delete its copy.

### Alternatives
- **Sandbox as a second deployment.** Strongest separation. Not chosen: PADR-060, double cost and care, and it drifts from production.
- **Only `v1`.** Every receiver library knows it. Not chosen: the receiver then holds a key that can also sign, and PADR-043 makes
  Ed25519 the default. It stays available on request.
- **An endpoint of the tenant with its own list of rights.** Simpler to explain. Not chosen: a second place where rights are kept, and an
  endpoint could tell a partner ids that its client may not see.
- **Only staff may manage endpoints.** Smaller surface. Not chosen: PADR-043 allows a client with the permission. Its own endpoints
  only, because otherwise it could read along with a client that has more rights.
- **Any port.** Helps receivers on unusual ports. Not chosen: it makes our server a tool to try ports of others.
- **One work item per delivery (point 6).** Follows PADR-050 to the letter. Not chosen: a receiver that is down for three days would leave
  thousands of items in the queue that every pool reads, and the limit of two per endpoint would need its own lock.
- **4 places (point 7).** Not chosen: two endpoints that hang would take all of them for 15 seconds. More than 8 waits for a measurement.
- **Only failures count (point 8).** Not chosen: a receiver that always answers after 14 seconds would hold two places for ever.
- **72 hours, and waits that were asked for left out (point 9).** Not chosen: a receiver that asks to wait every time would never be paused, and one
  that asked for 3 days once would be paused at its first failure after it.
- **Follow every wait to its end (point 9).** Not chosen: 3 days asked for at hour 72 would end at hour 144, long after the period we promise.
- **Replay everything that is dead (point 10).** Not chosen: the feed gives the same changes in one read, without thousands of requests.
- **Gone records to tenant-wide clients only.** Follows PADR-043 to the letter. Not chosen: a partner limited to a Location would keep
  data of an erased person for good.

### Reason
Rights stay in one place, a receiver never holds a key that can forge a message, and an erasure reaches every copy we know of.

### Trade-offs
- Some receivers cannot verify `v2a` yet and must ask for `v1`.
- A partner with two clients needs two endpoints, and each counts against the plan's cap (3 or 10).
- A sandbox shares the production database and its capacity.
- A slow receiver gets its webhooks more slowly than it could take them with two requests at a time.
- A receiver that is only overloaded for four days is paused like a broken one, and somebody must turn it on again (point 9).
- After a long outage a person replays deliveries one by one, or the receiver reads the feed (point 10).
- The delivery history keeps the number of attempts and the last attempt only (time, code, duration), not every attempt. PADR-050
  asks for state and recent deliveries; one row per attempt would multiply the largest table of this part.

### Risks
- A Location client learns that a record with some id existed and is gone, though it may never have seen it. The id alone
  says nothing about a person.
- An address in public space that only our network can reach looks public to the check (`docs/status/STAGE17.md`, entry 93).
- Real data typed into a sandbox by hand is not detected.
- A receiver that asks for a wait at the very end of the period gets one request earlier than it asked (point 9).
- A paused endpoint that nobody turns on stays silent; the notices and the state in the settings tell it, and the feed keeps 30 days (point 9).
- Known limits (proposed) of points 8 and 9. A client that keeps changing its endpoint between two addresses never stays at one request at a time, so it can
  hold 2 places of pool (c) instead of 1. The slow notice can come one answer late, or twice in one slow period, within its limit of one a day. At a quiet clinic, a
  receiver that answers mostly 503 can let a delivery use its ten attempts and end `dead` before the pause comes; it can be replayed.
- A ping tells whether a public host answers (point 10). The same can be learned by adding an endpoint and changing a record.
- Three tenants with three slow receivers each can fill pool (c) of one worker process; another tenant then waits up to about 20 seconds.

### Operational Impact
The production secret store must exist before webhooks run (one secret per key). An endpoint whose client is disabled sends nothing;
the settings screen must say so. Administrators get a notice when an endpoint is failing, paused, disabled or slow, and turn it on again
themselves (points 8 and 9). The limits for replay and ping are counted per copy of the API (point 10). Old rows are removed by a daily work kind;
its dead letters are in `docs/runbooks/webhooks.md`. A sandbox is made and reset by an operator command.

### Security/Scalability Impact
No personal data in webhooks. The private key and the HMAC secret are in the secret store only; the HMAC secret is shown once.
Tenant isolation is unchanged: standard policy on every new table. Each delivery costs one visibility check.

### Future Migration Path
Another port, or a fixed sending address, can be allowed later in the one egress helper. A new signature version is a new value of the
scheme, for new endpoints. A sandbox can move to its own deployment with the tenant move (PADR-021). If the owner
refuses point 5, one line in `src/platform/feed/visibility.ts` limits these entries to tenant-wide clients.

### Sources (read 2026-12-23)
PADR-043 (05c:220-250); PADR-044 (05c:252-277) with PADR-092 (§26); PADR-050 (05d:43-75); PADR-060 (05e:126-163);
`docs/build/TASKS-M12.md` (owner decisions 2 to 5 and 14; "Needs the owner's yes"); Standard Webhooks, `spec/standard-webhooks.md`
(github.com/standard-webhooks/standard-webhooks, last changed 2026-11-18); `src/platform/egress`; branch
`m12-11-feed-visibility`, `src/platform/feed/visibility.ts`; for points 6 to 8 PADR-049 (05d:9-41), `src/platform/webhooks/turn.ts`,
`test/webhook-slow-receiver.test.ts`; for points 9 to 11 `src/platform/webhooks/outcome.ts`, `history.ts`, `test/webhook-clock-purge.test.ts`.

## 35. PADR-100 — Maintenance holds all of a clinic's work except a short named list; the export a move needs is made after the freeze and is on that list (AMENDMENT, ACCEPTED by the owner 2026-12-23)

Status: AMENDMENT, ACCEPTED by the owner on 2026-12-23: "Yes, I accept PADR-100 as recommended." The question named the five jobs of point 1, and that the move's copy counts in the daily export limit but is never refused because of it (point 7).

Amends:
- PADR-021, Stage 08 note (05b:99).
- The consolidated reading of PADR-031 (05e:111, "maintenance holds everything").

Refines:
- PADR-049, pause primitive (05d:25, 05d:485). Kinds may be answered per item, as PADR-098 point 2 did for suspension.
- PADR-022, export limit value (Part 2:462). This record adds one narrow exception.

Records:
- A reading of PADR-043 and PADR-050 for the two feed kinds.
- An exception for M12-07's raw-message clearing, which was built without a recorded decision.

Leaves unchanged: PADR-030 (export format, file gate), PADR-074 (delivery fence), the PADR-031 Stage 06 note (API writes get 503 in maintenance), PADR-005, and the PADR-049 claim rule.

Under 05f > 05e > Part 2 > 05a–05d, this record governs where they differ. Source of the work: `docs/build/TASKS-M12.md` "## M12-02d".

### Exact text that changes
These are changed at the next `/sync-knowledge`. `docs/knowledge/` is not edited by hand.

1. **05b:99**, PADR-021 Stage 08 note, last sentence.
   - Today: "Work items of the tenant (pending sends, timers, operations) are held by the pause primitive during maintenance and re-evaluated on reopening (expired ones dropped and logged, PADR-049)."
   - Becomes: "Work items of the tenant (pending sends, timers, operations) are held by the pause primitive during maintenance and re-evaluated on reopening (expired ones dropped and logged, PADR-049), except the work on the list in PADR-100 point 1. Nothing else runs in maintenance without a recorded decision."
2. **05e:111**, row 031.
   - Today: "maintenance holds everything".
   - Becomes: "maintenance holds everything except the list in PADR-100 point 1".
3. **05d:25**, PADR-049 pause primitive.
   - Today: "each kind declares whether it runs while its tenant is paused".
   - Becomes: "each kind declares whether it runs while its tenant is paused; a kind may instead declare that the answer is given per item, and then only a named platform command or mark sets it (suspension: PADR-098 point 2; maintenance: PADR-100)".
4. **05d:485**, "Pause behaviour declared per work kind".
   - Becomes: "Pause behaviour declared per work kind, or per item where a decision allows it (PADR-098, PADR-100)".
5. **Part 2:462**, after "exports 10 per day per tenant", add: "(the export queued by the operator's move command is counted but never refused, PADR-100)".
6. **05b:71** (PADR-021 Decision, which names pollers, automations and sends): no change.
7. **05c:250** and **05d:47/55**: no change. The reading is recorded in point 1 (a) and (b) below.
8. **Code and runbook**, changed by the M12-02d build:
   - In `src/platform/work/index.ts` near line 724, the comment saying only a moved-out clinic gives this right is corrected.
   - `docs/runbooks/restore-tenant.md` gets the new order. Today's step "make the export as late as you can" goes.

### Decision
1. **The list.** Maintenance holds all of a clinic's work, except exactly this list:
   - (a) **Feed numbering** (`feed/index.ts:238`). Already decided by the PADR-043 Stage 08 note (05c:250).
   - (b) **The fan-out of a range, tried again** (`webhooks/fan-out-again.ts:23`). This reads PADR-050 (05d:47, 55): making delivery items is part of numbering. The deliveries themselves stay held, and no call leaves the platform.
   - (c) **Clearing processed raw messages older than 30 days in a clinic that was moved out** (`inbound/raw-purge.ts:131`, `movedOutByItem`, M12-07). A moved-out clinic stays in maintenance until it is deleted; without this, its old raw messages would stay until then. This is per item, set by the moved-out mark only. Clinics in ordinary maintenance are not touched.
   - (d) **The export queued by the operator's move command** (`ops:restore-tenant -- export-for-move`), one item, per item.
   - (e) **The clean-up of export files** (`tenant.export` clean-up kind), for the whole kind.
     - It deletes only the files of failed runs, never a folder a manifest names, so it cannot disturb a restore or a finished export.
     - If it were held, the files of a failed export of a moved clinic would stay until offboarding.
   - Adding a kind or item to this list needs a recorded decision.
2. **Only the command sets the flag for (d).**
   - `enqueue` refuses the per-item maintenance flag for any kind that does not declare it, and only `tenant.export` declares it.
   - Only `requestExportForMove` sets it. It is not exported from the export module, and its one caller is the move command.
   - Every other export, including one queued before maintenance, stays held.
   - `POST /v1/exports` still answers 503 in maintenance, and no API route can set the flag.
3. **Kinds that may run beside the export declare it.** Each kind that may run in maintenance declares `besideExport`, checked by `validateKind` in `work/registry.ts`; an unknown kind counts as "counts".
   - `harmless`: (a), (b), (d) and (e). They write feed numbers, delivery items, work items or export files, which no export contains.
   - `counts`: (c), because it changes stored messages.
4. **Rights (PADR-074 unchanged).** The export runs in the name of a named tenant admin with an active staff Membership and every export permission. The check is one function, shared with offboarding step 3.
   - If those rights are removed while it runs, nothing is handed over and the files are deleted.
   - An export id, admin or audit row of another tenant is refused as unknown.
5. **The freeze is complete.** This is how PADR-021's "read-only" is carried out, not a new rule.
   - Every write request that maintenance refuses takes the clinic's lifecycle lock in shared mode as its first statement, before it reads the mode, and holds it to its commit. Invite redemption does the same.
   - Starting maintenance takes that lock exclusively, so it waits for writes already in progress; every later write sees the mode and gets 503.
   - The exclusive side waits at most 2 seconds (`lock_timeout` for that transaction only), tries once more after a second, and otherwise refuses with `waited_too_long`, changing nothing.
   - Hosted forms, the Unite poll and the webhook endpoints already take this lock.
6. **Work claimed before the freeze.** Judged by retry counts, not clocks.
   - At its start, the export waits (rescheduled in one minute, not counted as a failure, code `work_in_flight`) while a worker still holds held work or work of a "counts" kind. A dead worker's item counts until 15 minutes after its lease.
   - It remembers the id and retry count (`attempt`) of each such item.
   - Before handing over, each remembered item must still be there with the same count, nothing may be held by a worker, and the clinic's maintenance count, load count and moved mark must be unchanged. A missing item counts as changed.
   - Otherwise the export ends `failed` with `changed_meanwhile`, and the operator runs the command again.
7. **Daily limit.** The move's export is counted in `exports_per_day` but never refused by it. A clinic must not stay closed because of a plan limit. The API and offboarding step 3 keep the limit as today.
8. **Never at the same time as a restore into the same clinic.** Both use the same per-clinic load lock.
   - The export does not start while a load is running or unfinished; it reschedules.
   - A load is refused with `export_running` while an export item of that clinic is claimed and its lease, plus the 15-minute margin, has not run out. This is judged by the work item, not the export row, so a dead worker cannot block forever.
   - A queued, not yet claimed export does not stop a restore; it later fails with `restored_meanwhile`.
   - This also closes an existing gap: a restore in place could run beside an ordinary export claimed before maintenance.
9. **The move accepts only a fresh export.** A move into a new place refuses any export without the command's audit row `tenant.move_export_requested`, carrying the old clinic's current maintenance count (`mode_changes`) and load count (`restores`).
   - The counts are the proof. The time is only a second check: `requested_at` must be at or after `maintenance_since`, and the command writes the later of its clock and `maintenance_since`.
   - Otherwise the move is refused with `export_before_maintenance` (dry run too), and the message names the command.
   - A restore in place still accepts an older export.
10. **Layers.**
    - Core platform capability: the per-item maintenance flag (existing column `runs_in_maintenance`), the `besideExport` declaration, the lifecycle lock on write requests with its 2-second wait, and the shared load lock.
    - Domain logic (the platform's tenant lifecycle module): the move command, the proof check in the move, and which kinds are on the list. All code, never settings.
    - Reusable platform capability: the export format and file gate (unchanged), and the one "admin who may receive an export" check shared by offboarding and the move.
    - Tenant configuration: none. No clinic can switch any of this. The limit value stays platform data (Part 2:462); the exception is code on the operator path.
    - Vertical module: none.

### Problem/Context
Today an export can only run before maintenance. `tenant.export` and its clean-up declare `maintenance: 'hold'`, and `POST /v1/exports` answers 503 in maintenance. So a move uses an export made while the clinic was still open.

Every change between that export and the freeze is lost in the move, and nobody is told. Examples: a booking moved, a contact changed, a patient's opt-out. A lost opt-out can mean a message to a patient who said STOP.

The Stage 08 note (05b:99) and the consolidated PADR-031 reading (05e:111) hold all work in maintenance. But the code already lets three kinds run (list items a–c), and only one of them is decided by name. So the rule must become an explicit list.

Real constraints:
- An export must not read a clinic while a restore writes into it.
- Each export page is its own transaction, so an export is one consistent picture only if nothing changes while it runs.
- `requested_at` and `maintenance_since` can come from different machines' clocks, so times alone cannot prove the order.

### Alternatives (strongest case for each)
- **A. Keep as is and warn the operator.** Strongest case: no code, no change to an accepted decision, and the gap is usually short. Rejected: the loss is silent and can hit patient safety, and no warning can show what was lost. M12-02c's live opt-out copy guards opt-outs only.
- **B. Export before maintenance, plus a catch-up copy of changes.** Strongest case: the clinic is closed for less time. Rejected for launch:
  - It needs a second, proven-complete "changed since" path for every table, deletes included.
  - The change feed is a contract for partners, not a copy source.
  - PADR-030 wants one format for restore, move and offboarding.
  - Possible later if measurements call for it.
- **C. Read the live old clinic directly during the move.** Strongest case: always current, no export file. Rejected:
  - One process reads one tenant while writing another, which breaks the tenant boundary.
  - It skips PADR-030's checksums and counts.
  - It does not work for a move to another database (05b:81).
- **D. Let every export run in maintenance.** Strongest case: one kind-wide switch, simplest code. Rejected:
  - Maintenance also covers restores.
  - Old exports from before the freeze would run and could be taken for the move's export.
  - It opens an API path in a read-only mode.
- **E. Chosen.** A named list. The move's export and the export clean-up are added to it, with the freeze lock, the retry-count check, the load lock and the count proof.
- **On the limit, a second option.** The operator raises the clinic's export limit with the existing audited override (PADR-097). Strongest case: no exception in the limit rule. Not recommended: it adds a manual step while the clinic is closed, and a plan may allow 0 a day.

### Reason
A move must carry exactly what the old clinic held when it stopped. Only an export made after the freeze, of a clinic that cannot change, proves that. Writing the exceptions as one named list keeps "maintenance holds everything else" true and checkable, and puts the work that already runs today on the record.

### Trade-offs
- The clinic is closed for the whole export, not only the load. This must be measured on a clinic of real size and written in the runbook.
- One extra short lock statement on each write request.
- A new declaration (`besideExport`) for each kind that may run in maintenance.
- About ten existing tests change order: the export moves after the freeze. No assertion is removed.

### Risks
1. **Lock on the write path.**
   - New writes of a clinic can wait behind a lifecycle command for at most 2 seconds; then the command gives up and is run again.
   - PostgreSQL documents `lock_timeout` for locks on any "database object". The plan reports trying it on an advisory lock (error 55P03); I did not run that myself.
   - The order in which new shared requests queue behind a waiting exclusive one is not stated on the pages I read: unverified. The 2-second limit caps the effect either way.
   - It goes in its own commit and is measured.
2. **The per-item retry-count check** reads all of a clinic's held items twice per export, without an index of its own. To be measured with a large queue.
3. **A kind added later on the list without a correct `besideExport`.** Unknown counts as "counts", which is safe: the export only fails and is made again.
4. **An old worker running the item without the new checks.** Nothing is deployed yet; the runbook says to update the worker first.
5. **Unprocessed inbound messages at the freeze** are not in the export. The dry run counts them, and the runbook says to let the old clinic finish them first.
6. **Item (c) changes data in maintenance.** It is limited to moved-out clinics, and it counts against the export, so it can never run under an export unseen.

### Operational Impact
- New runbook order: keys, then finish unprocessed entries, then maintenance for both clinics, then `export-for-move` and wait for done, then `move`, then the M12-02c steps.
- Running the command again in the same maintenance stay returns the same export and its state, so it is also the "is it ready?" check.
- New codes: `export_before_maintenance`, `export_running`, `changed_meanwhile`, `restored_meanwhile`, `work_in_flight`, and `waited_too_long` (now also for lifecycle and offboarding). `offboarding_started` now also comes before the target is claimed.
- One audit row per command, with no personal data beyond the Membership id.
- **Built in two pull requests.** The first:
  - the freeze lock on writes and its 2-second wait;
  - no load beside an export (`export_running`);
  - the `offboarding_started` refusal before the claim.
- The second:
  - the per-item flag, the clean-up in maintenance, the command, the start and end checks;
  - the move's refusal of an older export.
- Until the second is merged, changes made before the freeze can still be lost in a move. M12-02c's checks of the old clinic are the only guard, and no real clinic should be moved.

### Security/Scalability Impact
- Tenant isolation is unchanged: `withTenant` with row-level security, files through the file gate (PADR-020, PADR-030), and another tenant's ids answer as unknown.
- PADR-074's delivery fence still applies at hand-over.
- No API path opens, and no tenant setting can switch anything on.
- The claim rule's invariants are unchanged: the item carries its own flag in an existing column. Any change to the claim SQL re-runs proof A3 at least five times.
- No migration, no new store, no new pool (the export stays in pool d). `tools/checks/` is not touched.
- Cost: one extra short lock per write request, and two reads of held work per export.

### Future Migration Path
- If measured export times keep clinics closed too long, add a change copy on top (alternative B) without changing this rule.
- A move to a separate database reuses the command and the proof.
- Any new kind on the list needs its own decision and a `besideExport` declaration.

### Classification
**Build for launch.** Automated move tooling is Build for launch (05b:96), and the silent loss is a data-loss and patient-safety gap.

### Sources (read 2026-12-23)
Project records:
- `docs/knowledge/claude/05_CRM_DECISIONS_INDEX.md:1-60`
- `docs/knowledge/claude/05b_CRM_DECISIONS_019-034.md:49, 63-100, 336-359, 364-388`
- `docs/knowledge/claude/05c_CRM_DECISIONS_035-048.md:250`
- `docs/knowledge/claude/05d_CRM_DECISIONS_049-053_SCOPE.md:25-36, 43-55, 485`
- `docs/knowledge/claude/05e_CRM_DECISIONS_STAGE15-16.md:101, 111`
- `docs/knowledge/claude/05_CRM_ARCHITECTURE_DECISIONS_PART2.md:462`
- `docs/knowledge/claude/14_CRM_LAUNCH_BUILD_PLAN.md:47`
- `docs/decisions/05f_CRM_DECISIONS_STAGE17-.md` §8 PADR-074 (577-636) and §32 PADR-098 (3097-3157)
- `docs/build/TASKS-M12.md:566-590` (M12-02d) and `:865-893` (M12-07)

Code (main c12a10d0):
- Read myself: `src/platform/feed/index.ts:226-242`, `src/platform/webhooks/fan-out-again.ts:1-45`, `src/platform/inbound/raw-purge.ts:119-138`, `src/platform/work/index.ts:48-120`, `src/platform/export/core.ts:222-246`.
- Taken from the plan, not re-read: the other line numbers.

Outside sources:
- PostgreSQL 18 manual, "System Administration Functions" (https://www.postgresql.org/docs/18/functions-admin.html). It confirms that transaction-level shared and exclusive advisory locks are held until the transaction ends, and that shared locks conflict only with exclusive ones.
- PostgreSQL 18 manual, "Client Connection Defaults" (https://www.postgresql.org/docs/18/runtime-config-client.html). It confirms that `lock_timeout` applies to each wait for a lock on any database object.
- Queue order behind a waiting exclusive lock: unverified.

## 36. PADR-101 — Ads: UTM values and click ids are captured by tenant setup; lead results may be sent to Google and Meta, off by default (NEW; AMENDMENT of PADR-052, 05e §2.8 and PADR-051, and a refinement of PADR-037)

Status: **ACCEPTED** by the owner on 2026-12-23, with the plan `docs/build/TASKS-M16.md` and its 12 decisions ("Yes, Think of it like a principle product manager don't restrict anything make this as a rule"). Nothing is built yet.
(Section 35 and number 100 are used by the M12 branches.)

### Changes to accepted texts
- PADR-052 (`05d` 225), "Sending conversions back to Meta (Conversions API) is a seam ...", becomes: "Results of a lead may be sent to Meta and Google under PADR-101: off by default, per tenant and
  platform." The condition in that bullet (the legal answer, Q-001 question 7, and opt-in rules) becomes advice from the owner's team, with no gate in the product; results follow the opt-out rule of point 6, and Google and Meta enter the list of sub-processors. The rest of that bullet stays: the click id is removed on erasure and is never in rollups, logs, the feed or reports.
- PADR-052 classification (`05d` 264) and Future Migration Path (`05d` 261): the send-back is "built under PADR-101".
- 05e §2.8 (`05e` 69): "Sending patient lists or conversions to Meta ... stays a switched-off seam" becomes "Sending patient **lists** (Custom Audiences, Customer Match) stays a switched-off seam;
  results of single leads follow PADR-101."
- PADR-037 (`05c`, Stage 07 note: attribution is "never a mapped field"): stays for the attribution itself. Added: "A tenant may also map a URL value to an option of its own choice field. The field is
  a copy for automations and reports; the first touch stays the record of origin and is never changed by it."
- First touch (PADR-018, 052): a tenant rule may set the source **category** of a website or webhook lead when it is created, never later and never for a Meta form lead. Linking a chat to a lead may fill **empty** click-id places; nothing in the first touch is changed.
- PADR-051 (`05d` 80 and 90) and the rule in `src/platform/automation/conditions.ts` that free text never enters a definition: changed to "A definition may hold a typed value for a kept URL value or an
  ordinary lead field. Never for a name, phone, e-mail, note, message, sensitive or health field, and never a value that looks like a phone number or e-mail address."
- PADR-051, one active run per workflow and record: becomes one per workflow, Setup and record. One run per workflow version and event becomes one per version, Setup and event.
- Not changed in PADR-051: no scripts, formulas or HTTP action; URL values are no approved field for messages to customers; consent, caps, guards and publish rights.

### Decision
1. **Capture by setup.** Each tenant decides which URL values are kept, what they mean and which source they stand for. Standard UTM names and click ids are starting rows, not code paths.
   A name the tenant did not choose is listed by name, without its content. A lead without such values is handled as before.
2. **Visitor id.** A random id in the visitor's browser, for one website. Our server learns it only with a form, or for 7 days after a tap on the WhatsApp button. Whether storage waits
   for cookie consent is the tenant's setting; the default is to start at once (owner, 2026-12-23; the recommendation was to wait).
3. **One generic incoming webhook** per lead source, with a secret, a test, a field map and the existing inbox and mapper.
4. **Automations have Setups:** each with all, any or no conditions and its own actions. Every matching Setup runs, from top to bottom. Conditions read URL values, lead facts and ordinary fields. Actions
   may set a field, stage, Location, working source or person, through the owning module's command. The first source is never changed (PADR-014, 018); a "working source" is an ordinary field of the tenant and enters no funnel, revenue or ad report.
5. **Results out.** Six events (received, contacted, qualified, booked, visited, paying customer), each tied by the tenant to a stage or event. No lost or bad lead event. Never a note, message, page path, Location, or sensitive or health field.
   Names are usual platform names or typed by the tenant. **One behaviour for every kind of business** (owner, 2026-12-23: "this is general crm", "Please don't restrict anything"): no health mode, no lock, no forced names. A risky choice shows a warning with a link and is never blocked ("We should show the warnings that's it").
6. **Opt-out.** Results are sent for everyone except people who opted out of sharing or of marketing messages (owner, 2026-12-23). The opt-out is a record of its own, read again at sending; if it cannot be read, nothing is sent. Google is told "granted" only for a person who really said yes.
7. **Meta:** leads of Meta forms by lead id; WhatsApp ad leads by click id, only "received" and "qualified"; website leads by Meta click behind a switch of its own; hashed phone and e-mail each behind a switch that is off. **Google:** click id through the Data Manager API; hashed phone and e-mail only when the tenant switched each on.
8. **At most one event** per lead, platform and target (Meta event name or Google conversion action), enforced by the database. The event id comes from a random seed kept with the lead, so a retry, restore or move gives the same id. Only events after "go live" are sent. Restore, move, import and parameter changes send nothing.
9. **Click ids are deleted 90 days after the click.** A business may copy one into its own field with an automation (point 10); that copy stays until the field is cleared or the person is erased.
10. **Values by path.** An automation may set a field from a path such as `{{lead.utm_params.gclid}}` (owner, 2026-12-23): a plain lookup in a fixed list of lead facts and kept URL values, never a formula, script or another record.

### Problem/Context
The businesses pay for ads and cannot see which campaign brings customers, and the platforms do not learn which leads were good. Website leads store no UTM value or click id today, and they cannot be added later. Google's and
Meta's rules on health limit what may be sent (sources below).

### Alternatives
- **Store the whole URL.** Simplest and complete. Not chosen: a URL can hold an e-mail address or a health detail that nobody asked for.
- **Fixed UTM columns only.** Less to build. Not chosen: the owner wants setup, not fixed names.
- **Only mapped campaigns in automations, no typed values.** Keeps PADR-051 as it is. Not chosen by the owner: every new campaign would need a click first. Mapping stays as an option for grouping.
- **Only the first matching Setup runs.** Fewer surprises. Not chosen by the owner.
- **An automation that overwrites the first source.** What Ledsak does. Not chosen: ad reports would then show what a rule said, not where the lead came from.
- **Store every visit on our server.** Full visitor reports. Not chosen: much personal data about people who never contacted the business.
- **Send only for people who clearly agreed.** The recommendation, because of health-related data and no undo. Not chosen by the owner: too few results for the platforms to learn from.
- **Wait for cookie consent by default.** The recommendation. Not chosen by the owner; it stays as a setting per business.
- **A stricter mode for health businesses** (neutral names, no hashed data to Google, a lock until Google's written answer). The recommendation, because the platforms limit health data. Not chosen by the owner: one general product without restrictions.
- **Google lead forms.** Not needed (owner, 2026-12-23).
- **A third-party tool for the send-back.** Less to build. Not chosen: a second place with customer data and its own consent handling.
- **Leave the seam off.** No risk. Remains the state if the platforms say no; the capture part is useful alone.

### Reason
Capture is useful at once and cannot be made up later. Sending is useful only when it is allowed, so it is separate and off until the business switches it on.

### Trade-offs
- A renamed campaign silently stops matching a typed value; the try-out and the run history show it.
- A business that uses "working source" sees two sources, and the screens must name them clearly.
- A stage set by an automation counts as a result only when the tenant switches that on, so some results are sent later or not at all.
- More results reach the platforms, for people who were never asked.
- Visitors who block cookies or scripts have no visit.
- A business types its Google numbers until Google gives the wider access that lists need.

### Risks
- Meta already limits the first clinic's website data sources as health sources, and one review was rejected (seen 2026-12-23). The product shows a block and never works around it.
- A platform blocks or suspends a business's account over health rules. The owner accepts this risk; the product warns before the choice, then shows a refusal or block, and links the platform's rules.
- A sent event cannot be taken back. Mitigation: a waiting time, opt-out read at sending, and an honest text at erasure.
- Sending without a yes, and tracking without cookie consent, may not be allowed in every country. Mitigation: a warning, and advice from the owner's legal team; nothing in the product waits for it. Both can be made stricter by setting or by a small change.
- URL values and forms are public and can be faked. They never give access or decide about care.

### Operational Impact
New alerts: access expired, platform blocked, nothing accepted for a day, webhook source failing. A yearly look at both platforms' rules and API versions. The owner keeps the Google sign-in verification and the Meta app.

### Security/Scalability Impact
All new tables under the standard tenant policy. Secrets only in the secret store; provider calls only to fixed hosts, from the work queue. The public script, form and webhook have limits per source. Google's quota is shared by all
businesses (300 requests a minute), so each business has its own share.

### Future Migration Path
Facebook login after App Review; real payments as value once revenue is switched on; ad cost as its own decision; other platforms behind the same sender port.

### Sources (read 2026-12-23)
`05d` 178-269; `05e` 69; `05c` 60-85; `05d` 75-173; `src/platform/automation/conditions.ts`; `src/platform/inbound/`; `src/app/lead-intake.ts`. Google:
https://support.google.com/adspolicy/answer/9472930 , https://support.google.com/adspolicy/answer/7475709 , https://developers.google.com/google-ads/api/docs/conversions/upload-offline ,
https://developers.google.com/data-manager/api/devguides/events/google-ads/conversion-adjustments . Meta: https://www.facebook.com/business/help/1402913027039332 , https://www.facebook.com/business/help/361948878201809 ,
https://developers.facebook.com/documentation/ads-commerce/conversions-api . The full table with dates is in `docs/build/TASKS-M16.md`, "Outside rules".

## 37. Amendment 2 to PADR-042: a moved clinic holds the erasure records of its old tenant, each fingerprint with whose key made it (AMENDMENT, ACCEPTED by the owner 2026-12-24)

Status: AMENDMENT, **ACCEPTED** by the owner on 2026-12-24: "Yes to all", to three questions asked together; this one was: a move copies the protected
records of erased people, alongside the old ones until the old clinic is deleted. Drafted 2026-12-23 in M12-02f (`docs/status/STAGE17.md`, entry 127).
The rest of PADR-042 and amendment 1 stand.
**The accepted text it changes:** `05e` section 12 (`docs/knowledge/claude/05e_CRM_DECISIONS_STAGE15-16.md:318`, PADR-067 with PADR-042 and 029), which says of the
fingerprints: made with a tenant-scoped secret, never used for export, erased with the tenant at offboarding, and existing only in the live ledger. After this
amendment: the secret stays scoped to the tenant that made the row, but a second tenant, the new one of a move, looks values up with it; they are still in no export file, but a
move copies them from one live ledger to another; and they end with each tenant that holds them, so the rows of the old clinic live on in the new one.

### Decision
1. A move copies the old tenant's `platform.erasure_ledger` entries and `platform.erasure_fingerprint` rows into the new tenant: same ids and dates, without who
   erased (a person of the other tenant).
2. `erasure_fingerprint.key_owner` names the tenant whose key made a copied row. Empty means the tenant's own key. A clinic moved twice holds more than one.
3. Every look-up of a number or address asks under the tenant's own key and under the key of each owner it holds rows of. A key is proven for each of them.

### Problem/Context
The key of a fingerprint is derived from the root key and the tenant id (PADR-042, M1-08). The new tenant of a move has another id, so it recognised nobody the old
clinic had erased, and a Unite poll or a lead made that person a patient again.

### Alternatives
- Make the fingerprints again with the new tenant's key: impossible, nobody has the number any more.
- Ask the old tenant at each look-up: reads across tenants for ever, and the old tenant is deleted later.
- One key for all tenants: a number erased in one clinic could be matched in another.
- Keep the old tenant's id for the new one: a move is into a new tenant (PADR-021).

### Reason
It keeps one key per tenant (`05e` section 12: a tenant-scoped secret; PADR-042 itself does not speak of keys) and needs one empty column. The old tenant can be deleted, because its key comes from its id.

### Trade-offs
- A look-up costs one more index step and one more hash for each owner and key version: one or two in practice.
- The same erasure records stand in two clinics until the old one is deleted, and along a chain of moves in each clinic of the chain. The last one keeps them all.
- A late erasure refuses the opening (choice 1 in `docs/build/TASKS-M12.md`, M12-02f). For somebody whose records were already loaded the way out is long: cancel the move,
  make a new tenant, connect everything again, move again. The clinic stays closed for that time.

### Risks
An erasure in the old clinic after the copy is not known in the new one. The first opening checks it and is refused (`erasures_not_copied`). After the opening nobody
asks the old clinic again: a person erased only there from then on is not erased in the new clinic.

### Operational Impact
The move needs the erasure key of the API whenever either clinic erased somebody. Two refusals with their way out are in `docs/runbooks/restore-tenant.md`.

### Security/Scalability Impact
No new personal data: ids, dates and keyed hashes. Row level security, grants and append-only stay; the new tenant holds the id of the old one. Each tenant is
read in its own transaction, the old one only while its own mark names the new tenant.

### Future Migration Path
A root key is not dropped while rows of its version exist, copied ones included. The column can stay empty for ever in a clinic that never moved.

### Sources (read 2026-12-23)
05c:192-215; 05e:318 (section 12, the accepted text changed here); section 33; `migrations/committed/000081-*.sql` (committed 2026-12-24); `src/platform/retention/index.ts`, `copied.ts`; `src/platform/restore/carry-erasures.ts`;
`test/move-erasures.test.ts`, `test/retention.test.ts`.

## 38. Amendment 1 to PADR-101: a Setup has a title, a name written by the business (AMENDMENT)

Status: AMENDMENT, recorded 2026-12-24 under the owner's M16 instruction of the same day ("you no need to ask for any kind of approvals"); recommended option taken, not a separate answer of the owner. It is on the
owner-decision list (`docs/status/STAGE17.md`). It adds to point 4 of PADR-101 (section 36); the rest stands.

### Decision
Each Setup of an automation has a title of at most 80 characters, written by the business; it may be empty. It is treated like the automation's own name: stored in the definition, carried by export and move, shown to staff who may see automations. It is
never in a log line, an audit entry, a staff notice, an error, a metric or the run history; those name a Setup by its id. No check refuses a title for what it looks like.

### Problem/Context
PADR-101 allows typed text in a definition only for kept URL values and ordinary lead fields, and refuses there what looks like a phone number or an e-mail address. The Setup title is a third free text, which the record did not name (found
by the independent review of M16-08a1).

### Alternatives
1. No title, "Setup 1", "Setup 2": nothing to leak, but a business with ten Setups cannot tell them apart.
2. A title with the phone and e-mail refusal: the automation's own name has none, so the rule would be uneven and easy to go round.
3. **Chosen:** the rule of the automation's own name.

### Reason
A title helps staff read their own automation, and one rule for both names is simple. The protection is where the text may go.

### Trade-offs
A person can type a customer's name into a title, as into the automation's name today.

### Risks
A later screen, log line or report could show the title where it does not belong. `test/workflow-setups.test.ts` looks for a planted title in logs, notices, audit and run rows.

### Operational Impact
Support sees a Setup's id, not its title.

### Security/Scalability Impact
Tenant data under the same row level security as the definition. No new table or column.

### Future Migration Path
A check on titles can be added at publish without changing stored definitions.

### Sources (read 2026-12-24)
Section 36, point 4; `src/platform/automation/setups.ts`, `engine.ts`; `docs/build/TASKS-M16.md` (M16-08a1).

## 39. Amendment 2 to PADR-101: a run belongs to a Setup by its id, and hands on to the next one (AMENDMENT)

Status: AMENDMENT, recorded 2026-12-24 under the owner's M16 instruction of the same day ("Never stop for any kind of approvals"); recommended option taken, not a separate answer of the owner. On the owner-decision list
(`docs/status/STAGE17.md`). It says how point 4 of PADR-101 (section 36) is built; the rest stands.

### Decision
1. Each Setup of an automation has its own run. A run stores the **id** of its Setup, not its position. Empty means the first Setup: every run made before migration 000084.
2. The run that reaches its first pause or its end starts the next Setup in the same transaction. A wait or a hold in one Setup never delays a later one. A pause of the automation and the circuit breaker stop the whole pass; resuming goes on in order.
3. Conditions of a Setup are judged once, when it starts. Not true: the run ends as `setup_not_matched` and the pass goes on. One that cannot be read blocks that Setup only.
4. The same event delivered again ends the pass, whatever version of the automation the earlier run has. A Setup that fails on every attempt hands on once and stays a dead letter.
5. A converted older automation keeps the Setup id `setup_1`; a new Setup or a copy gets an id never used before in that automation.
6. Publishing several Setups opens only with the editor that reads them (M16-08d).

### Problem/Context
PADR-101 says Setups run in order, at most one waiting run per automation, Setup and record. It does not say how a run knows its Setup, what a wait does to the Setups after it, or what happens at a repeated event.

### Alternatives
1. The position of the Setup on the run (first text of the task): after a Setup is inserted or moved, position 1 means another Setup, so a waiting recall no longer blocks a second one.
2. One run with a place (Setup and step): a run cannot wait in Setup 1 and work in Setup 2.
3. All runs created at the event: a later Setup would not see the change an earlier one made.
4. **Chosen:** one run per Setup, by id, handed on in one transaction.

### Reason
It keeps today's keys, holds and waits for each Setup, and a crash leaves either both the end of one Setup and the start of the next, or neither.

### Trade-offs
One event can write up to ten run rows. The last Setup starts after up to ten steps of the work queue.

### Risks
The first Setup of a new-form automation on a development database may have another id than `setup_1`; a run without an id is not compared with it. No released version could publish such an automation.

### Operational Impact
Staff see in the run history which Setup ran and why one did not. The old uniqueness rules cannot come back after several Setups have run: roll back code, not the schema.

### Security/Scalability Impact
Ids only; the same row level security. The breaker counts all Setups of an automation together.

### Future Migration Path
None needed: an empty Setup id stays valid for good.

### Sources (read 2026-12-24)
Section 36, point 4, and section 38; `src/platform/automation/engine.ts`, `setups.ts`; `docs/build/TASKS-M16.md` (M16-08a2).

## 40. Amendment 3 to PADR-101: long plain numbers in conditions on URL values; sensitive fields keep the conditions of today (AMENDMENT)

Status: AMENDMENT, recorded 2026-12-24 under the owner's M16 instruction of the same day ("Never stop for any kind of approvals"); recommended option taken, not a separate answer of the owner. On the owner-decision list
(`docs/status/STAGE17.md`). It narrows two sentences around conditions in PADR-101 (section 36); the rest stands.

### Decision
1. A typed value in a condition is refused when it looks like an e-mail address or a phone number. One exception: in a condition on a **URL value** a plain run of digits is allowed. Digits with a leading `+` or `00`, or written with phone separators, stay refused there too.
2. Sensitive and health custom fields are not offered for conditions, and typed values and the new operators are refused on them. The conditions possible on them today stay possible for a publisher who holds the field's right, so running automations go on.

### Problem/Context
Campaign, ad group and ad ids of Google and Meta are plain numbers of 10 to 18 digits. Refusing them would stop "campaign equals 22345678901", the most ordinary condition on ads. And the first text of M16-08b said that the API refuses sensitive and health fields, which would stop automations that run today.

### Alternatives
1. Refuse every long number: campaign ids cannot be used.
2. Allow everything: phone numbers of customers would land in automation definitions, which many staff can read.
3. **Chosen:** allow plain digits only where they are normally ids.

### Reason
The exception is as small as the need. Today's automations are not broken by a rule made for new ones.

### Trade-offs
A phone number typed as plain digits into a condition on a URL value is not recognised.

### Risks
As above; the editor shows a note beside such a value (M16-08d).

### Operational Impact
None for automations that exist.

### Security/Scalability Impact
Definitions are read by every holder of `workflows.view`. Typed values never reach run history, logs, notices or audit.

### Future Migration Path
None needed: values stay in the definition as text.

### Sources (read 2026-12-24)
Section 36; `src/platform/automation/conditions.ts`, `publish-check.ts`; `src/modules/inquiry/visit.ts`; `docs/build/TASKS-M16.md` (M16-08b).

## 41. Amendment 4 to PADR-101: what the campaign report counts, and who sees leads on hold (AMENDMENT)

Status: AMENDMENT, recorded 2026-12-24 under the owner's M16 instruction of the same day ("Never stop for any kind of approvals"); recommended option taken, not a separate answer of the owner. On the owner-decision list
(`docs/status/STAGE17.md`). It fills in the campaign report of PADR-101 (section 36); the rest stands.

### Decision
1. "Qualified" means: the lead is, or ever was, in a stage the business has marked "counts as qualified". No stage is marked until the business marks one. A retired stage keeps its mark. Changing a mark also changes past numbers.
2. The report groups by one choice field that the business maps URL values to, that can be filtered, is of normal classification and has no right of its own. Every other field answers like an unknown one, for every viewer.
3. Leads of people on hold count in the total. A viewer without `retention_hold.view` sees them only together, in one row `held`; a holder of the right sees them under their option, and that read is audited with the field and the number.
4. The report is read live (limit 10 seconds, one live report per person at a time), not kept as a rollup.

### Problem/Context
The report has to answer "which campaign brings customers" and must agree with the funnel report. Comparing it with the breakdown of the same field could have told a viewer which option a lead on hold has.

### Alternatives
1. "Qualified" as the stage a lead is in now: a won or lost lead would no longer count.
2. A date on every mark, so that past numbers stay: more to explain, and a mark set late would show nothing.
3. Leave leads on hold out: the total would differ from the funnel report.
4. **Chosen:** as above.

### Reason
One rule that can be said in one sentence, totals that agree between reports, and no way to learn more by comparing two of them.

### Trade-offs
A changed mark moves numbers people have already seen; the screen says so (M16-07). A field with a right of its own cannot be used for this report.
The `held` row shows all five numbers, so that the rows add up: someone who may change the marks could mark one stage after the other and see whether a lead on hold passed it. It never names a lead, and every change of a mark is audited.
As in the funnel report, a lead counts at the Location of its first booking: a viewer of that Location can work out the campaign of a lead they cannot open, never who it is.

### Risks
The time grows with the number of leads: 1.8 seconds measured for 100,000 leads over 36 months on the developer's Mac. When it gets slow on real data: an index on `inquiry.touch_value (tenant_id, name, inquiry_id)`.

### Operational Impact
Migration 000089; export format 11 (an older export loads its stages unmarked).

### Security/Scalability Impact
Only counts leave the server: no click id, visitor id, page or URL value. Rights and Locations are part of the ETag.

### Future Migration Path
A rollup can replace the live read without a change of the answer.

### Sources (read 2026-12-24)
Section 36; `src/modules/inquiry/campaign-report.ts`, `live-read.ts`; `test/reports-campaigns-api.test.ts`; `docs/build/TASKS-M16.md` (M16-09).

## 42. Amendment 5 to PADR-101: an incoming webhook has an address of its own, and how it answers (AMENDMENT)

Status: AMENDMENT, recorded 2026-12-25 under the owner's M16 instruction of 2026-12-24 ("Never stop for any kind of approvals"); recommended option taken, not a separate answer of the owner. On the owner-decision list
(`docs/status/STAGE17.md`). It clarifies point 3 of PADR-101 (section 36) beside PADR-045; the rest of both stands.

### Decision
1. PADR-045 rejected one address per tenant for **vendor** webhooks (Meta, WhatsApp). That stays. An incoming webhook a business sets up itself (a lead source) has its own address with a random id. The id only selects the source; a secret in a header or a signature proves the sender.
2. Everything that is not proven gets one and the same answer, 401: a wrong secret, no secret, an unknown id, a removed source. A paused source says so (403) only to a sender who proved itself.
3. A proven delivery is stored first and answered 202. A lead that cannot be made of it is listed for staff, never dropped silently.
4. Requests that are not proven never use up the limit of a source. Under a flood the route answers 503 with `Retry-After`; it never takes the database connections of the other routes.

### Problem/Context
Any website or tool must be able to send leads (owner, 2026-12-23). Such tools cannot send a business id we could trust, and many can set only an address and one header.

### Alternatives
1. One address for all, with the business in the body: the body would choose the business before anything is proven.
2. The secret in the address: it ends in logs and browser histories.
3. **Chosen:** a random id in the address that only selects, and a secret that proves.

### Reason
It works with simple tools, and knowing the address alone gives nothing.

### Trade-offs
A sender with a wrong secret is told no more than a stranger. Staff see on the source that a delivery with a wrong secret came.

### Risks
Tools that do not repeat a delivery after a 503 lose it on their side. A flood from very many addresses must be stopped before our servers (load balancer rule, on the infrastructure list).

### Operational Impact
A rate rule for `/v1/public/lead-sources/` at the load balancer before the first deployment. Log line `inbound.lead_source_busy` with a count shows a flood.

### Security/Scalability Impact
At most one look-up of the address and three reads of businesses run at once in each API process. Secrets are compared in constant time and kept in memory at most 5 minutes; "stop the old one now" works at once.

### Future Migration Path
None needed. More ways of proof can be added beside the two.

### Sources (read 2026-12-24)
Section 36; PADR-045; `src/platform/inbound/lead-source-door.ts`, `lead-source-proof.ts`; `src/modules/integration/lead-source-public-route.ts`; `docs/build/TASKS-M16.md` (M16-05).

## 43. Amendment 6 to PADR-101: what an automation may change on a lead, and what happens when it cannot (AMENDMENT)

Status: AMENDMENT, recorded 2026-12-25 under the owner's M16 instruction of 2026-12-24 ("Never stop for any kind of approvals"); recommended option taken, not a separate answer of the owner. On the owner-decision list
(`docs/status/STAGE17.md`). It fills in the actions of PADR-101 (section 36) that set a field, the stage and the Location of a lead; the rest stands.

### Decision
1. "Set the stage" leaves a won or lost lead alone unless the step says "also closed leads".
2. A field, stage or Location changed by an automation is not activity of the lead: the inactivity clock runs on. An assignment is activity, and so is the reopening of a closed lead by an automation.
3. A field with a special right can be a target, never the source of a value. The person who publishes must hold the right, and it is checked again at every run: once that person has lost the right or left, the step stops until someone with the right publishes again. The run gets this one right for this one write.
4. A click id copied into a field is an ordinary value of the business from then on: readers of the field see it, and it is not deleted after 90 days. It goes when the field is cleared or the person is erased.
5. An event is late only when a newer change of the **same** field ("field changed" with a chosen field) or a newer stage change ("stage changed") exists.
6. A target that is gone (field, option, stage, lost reason, Location, person) stops the Setup with one notice a day to the administrators; the next Setup goes on.
7. A lead or Contact that an erasure or a merge is working on makes the step wait in its place, up to 10 minutes, then it fails like any error, is retried, and is at last kept as failed work that needs the business's attention; the next Setup goes on. The erasure is never refused because of these actions.
8. A typed whole number of 9 or more digits is refused for a number field, because it cannot be told from a phone number.

### Problem/Context
Automations could message, assign and make tasks, but not change the lead. Copying a campaign value or a click id into a field, and moving a lead on, is what the owner showed as the goal (2026-12-23).

### Alternatives
1. Every change of an automation counts as activity: an automation could keep forgotten leads alive for ever, or close and reopen the same lead every day (found in the review).
2. Check the special right at publishing only: a person who has left would keep changing protected fields.
3. Skip a missing target silently: nobody would notice.
4. **Chosen:** as above.

### Reason
The business gets the full set of actions, and every case where nothing happens can be seen.

### Trade-offs
When a person leaves, automations they published that write protected fields stop until someone publishes them again. Resuming is not enough.

### Risks
With "close quiet leads" switched on and an automation that reopens closed leads, an untouched lead closes and reopens once in every inactivity period. The business chose both; it is not a fault.
Older actions (create a task, tag, send a message) can still meet an erasure in a deadlock; the erasure then has to be tried again (follow-up for the close of M16).

### Operational Impact
Release the workers before the API, so that no published step reaches a worker that does not know it. A new notice "target is gone" appears in the administrators' tasks.

### Security/Scalability Impact
Name, phone, e-mail, consent, sensitive and health fields cannot be set. Everybody with `workflows.view` can read the definition with its typed values. Every change goes through the Inquiry module's own command and its history.

### Future Migration Path
None needed: an unknown action or value in an older definition is kept as it is.

### Sources (read 2026-12-25)
Section 36; `src/app/workflow-lead.ts`, `src/platform/automation/engine.ts`, `publish-check.ts`; `src/modules/inquiry/commands.ts`; `docs/build/TASKS-M16.md` (M16-08c).

---

## 44. Amendment 7 to PADR-101, and to PADR-052: how a tap on a website's WhatsApp button reaches the chat and the lead (AMENDMENT)

Status: AMENDMENT, recorded 2026-12-25 under the owner's M16 instruction of 2026-12-24 ("Never stop for any kind of approvals"); recommended option taken, not a separate answer of the owner. On the owner-decision list
(`docs/status/STAGE17.md`). Point 6 changes PADR-052 (what a later message may change on a chat); the rest fills in PADR-101 (section 36).

### Decision
1. The visitor's browser makes a code of 10 signs when the button is tapped. We keep only its SHA-256 and the cleaned visit, for 7 days.
2. A message takes a code once, in its own transaction. A used, expired, invented or other business's code joins nothing, and the sender is told nothing.
3. The time of a click is copied as it was, never "now". Click ids 90 days old or older are not copied.
4. One function writes the visit of a chat and keeps its click ids apart from its values. The same click ids with another time keep the first time.
5. When a chat is linked to a lead, or a code joins a chat that names an open lead, the lead's empty places are filled. Ad data and visit are each taken whole or not at all. The first source never changes. When a person links them, the lead is filled only if that person may edit leads at its Location; otherwise only the link is made. The values are the chat's, whoever entered them: linking them on is the decision of the person who may edit the lead.
6. A later ad click fills the empty ad places of the chat, never the sender's first referral.
7. The join and the later ad click each run in a savepoint and are skipped from the third attempt of a message. A failure there never loses the message; at worst it arrives on the third attempt.

### Problem/Context
A customer who taps the WhatsApp button on a website writes from the phone, and nothing tied that message to the ad that brought them. Leads from WhatsApp had no campaign.

### Alternatives
1. A code from the server: a request has to end before WhatsApp opens; with a slow connection the button would wait or fail.
2. Keep the code itself: whoever reads the table could take another visitor's visit.
3. Join after the message, in a second step: a message could be shown and answered before its lead knows the campaign, and a fault would go unseen.
4. **Chosen:** as above.

### Reason
No cookie and no extra request before WhatsApp opens, every code works once, and the message always comes first.

### Trade-offs
A customer who deletes the code from the message arrives without the campaign.

### Risks
Anybody can send invented visits to the public address: they change a marketing label, never access or consent. Guessing a code is impractical (50 bits, limits per website). A code typed by hand with a mistake joins nothing.

### Operational Impact
Release the workers before the API. New log lines with fixed codes say when a website is full and when a join or a later ad click failed. The limits per minute are counted in each API process.

### Security/Scalability Impact
No code, click id, visitor id or page in logs, change feed, audit, events or work items. One website keeps at most 20,000 waiting codes and takes 600 a minute.

### Future Migration Path
None needed.

### Sources (read 2026-12-25)
Section 36; migration 000090; `src/platform/inbound/process.ts`, `whatsapp-taps.ts`; `src/modules/conversation/visit.ts`; `src/modules/inquiry/chat-fill.ts`; `docs/build/TASKS-M16.md` (M16-06).

## 45. Amendment 8 to PADR-101: whose word counts when results are shared with ad platforms (AMENDMENT)

Status: AMENDMENT, recorded 2026-12-25 under the owner's M16 instruction of 2026-12-24 ("Never stop for any kind of approvals"); recommended option taken, not a separate answer of the owner. On the owner-decision list
(`docs/status/STAGE17.md`). It fills in point 6 of PADR-101 (section 36): results are sent for everyone except people who opted out.

### Decision
1. A person's "yes" or "no" to sharing results is a record of its own, only ever added to. It comes from staff, a ticked box in a form or a Meta lead, or an incoming webhook. Without a record the person may be shared.
2. The newest record decides; at the same moment "no" wins. An opt-out from marketing messages on any channel counts as "no" here too; an opt-in to messages is never a "yes".
3. A "yes" from a form, a Meta lead or a webhook never beats a "no". It stays with the person as unconfirmed, does not count, and staff confirm it by recording a "yes".
4. A "yes" from such a source counts for an existing person who never answered.
5. A form's "no" counts from its arrival, its "yes" from when it was sent.
6. When a phone or e-mail with an opt-out leaves a person, the person keeps a "no" of their own. The opt-out of another person who shares the number does not count for that.
7. A choice a form repeats is not stored again; one unconfirmed "yes" waits per source.
8. A merge keeps the "no" of either person. A move into another business carries the newest choice of everybody, also of merged people.

### Problem/Context
Point 6 of PADR-101 did not say what happens when two answers disagree. A form only proves that somebody knows a phone number or an e-mail, not that it is that person.

### Alternatives
1. The newest answer always wins, whoever sent it: a stranger could undo a customer's "no" with one form.
2. Every "yes" of an existing person waits for staff (advice of the security review for point 4): safest, but a returning customer who ticks the box is the usual case, and most of these would wait for ever.
3. **Chosen:** as above.

### Reason
A "no" is never lost, and the usual "yes" works without extra work for staff.

### Trade-offs
A customer who changes their mind from "no" to "yes" in a form needs a member of staff to confirm it.

### Risks
Somebody who knows a customer's phone can tick "yes" for a customer who never answered (point 4). That customer may be shared anyway; the effect is that Google is told "granted" instead of nothing.

### Operational Impact
Migration 000091. Release the workers before the API. Going back to a program below schema 91 loses the mapping of the box and stops recording choices; see `docs/runbooks/deploy-release.md`.

### Security/Scalability Impact
The table is isolated per tenant and append-only for the application; an erasure deletes the person's rows. No text and no contact data in it, in logs or in audit.

### Future Migration Path
None needed. If the owner prefers the stricter rule for point 4, it is one condition in `src/modules/contact/ad-sharing.ts`; existing records stay.

### Sources (read 2026-12-25)
Section 36, point 6; migration 000091; `src/modules/contact/ad-sharing.ts`, `ad-sharing-store.ts`; `docs/build/TASKS-M16.md` (M16-11a).

## 46. Amendment 9 to PADR-101: when a result may still go, and where the sending work runs (AMENDMENT)

Status: AMENDMENT, recorded 2026-12-25 under the owner's M16 instruction of 2026-12-24 ("Never stop for any kind of approvals"); recommended option taken (plan of M16-11 and M16-12a, section 11, points 1 to 4 and 11), not a separate answer of the owner. On the owner-decision list (`docs/status/STAGE17.md`, item 148). It fills in points 5 and 6 of PADR-101 (section 36) and changes the comment of PADR-049's pool `c`.

### Decision
1. **A result that was stopped may open again, but only when the platform cannot have counted it.** Each lead has one record per platform and platform event; whether it goes the main way or by WhatsApp is noted on the record, can change until the first try and is then fixed. When the record ended because the lead was moved back, because an automation set the stage while the business does not count that, or because there was no click id, and no request ever left us, the same event later (a real "won" after a mistaken one) opens it again, unless the person was erased since. Every other record stays as it is: it is the protection against a second send. Once tried, a record that ended never changes again, with two exceptions, both with the same record and the same number: a result the platform refused may be sent again by a person ("Send again"), and a result that was only tested may be sent for real later. Never one that was accepted or whose answer is not known: it could count twice.
2. **"Moved back" is measured by the business's own order of stages.** A lead whose stage now stands before the stage of the rule was moved back, and nothing is sent. A lead that went forward, or to "lost" after it reached the stage, still counts: it was true. No code knows a stage name.
3. **A marketing opt-out on a phone or e-mail that left the person still counts** until the person says "yes" to sharing. Amendment 8 (section 45, point 6) keeps it as the person's own "no" when the number leaves.
4. **A person under a retention hold is not shared**, as for marketing messages today. The log shows the same words as for an opt-out ("This person is excluded from sharing", reason `opted_out`), so it does not tell anyone that a hold exists.
5. **The sending work runs in pool `c`**, the pool of the outbound webhooks (PADR-049), after the webhooks (priority 3 against their 2), and uses at most half of its places. A platform that hangs never takes a place from a customer's message, and partner webhooks still go out.

### Problem/Context
PADR-101 says results go out once and never for an opt-out, but not what happens when a lead goes back and forward, when a number leaves a person, or when a person is under a retention hold. PADR-049 calls pool `c` the pool of outbound webhooks; the ad platforms are a second kind of outbound call.

### Alternatives
1. One record for ever, never opened again: a business that fixes a mistaken "won" would never send the real one. Not chosen.
2. Measure "moved back" by the time of each move: a lead that went to "lost" after "qualified" would take back a true "qualified". Not chosen.
3. A pool of its own for the ad platforms: one more pool to size and watch, before any measurement says it is needed. Not chosen; it can be split off later.
4. **Chosen:** as above.

### Reason
Nothing is ever sent twice, a real result is not lost because of an earlier mistake, a "no" is never lost, a hold stays private, and no new pool is needed yet.

### Trade-offs
A record that was tried once and then stopped stays stopped, also when the business later fixes the cause. Half of pool `c` can be busy with ad platforms at a time.

### Risks
A business with many leads moved back and forward makes more records to check; each is small. If ad platforms and webhooks both grow, pool `c` may need to be split (a measured trigger, PADR-049).

### Operational Impact
Migration 000092 (schema `adresult`, export format 14). No new pool, no new role. The sender and its limits come with M16-12a.

### Security/Scalability Impact
The four tables are isolated per tenant (row security, the tenant in every key). The record holds codes and ids only; an erasure stops waiting results and empties their ids. A restore or a move switches every platform off and ends waiting records as `restored`, so nothing old is sent.

### Future Migration Path
A pool of its own for the ad platforms when a measurement asks for it: a change of one declaration. A stricter "never open again" is one condition in `src/modules/adresult/results.ts`.

### Sources (read 2026-12-25)
Section 36, points 5 and 6; section 45; PADR-049 (`05d:7-42`); plan of M16-11 and M16-12a, section 11 (`.local/m16-plans/m16-11-12a-plan.md`); `src/modules/adresult/`; migration 000092; `docs/build/TASKS-M16.md` (M16-11b).

## 47. Amendment to PADR-035, PADR-088 and `05e` §12.1 point 2: messages an automation sends that are not about a booking (AMENDMENT)

Status: AMENDMENT, recorded 2026-12-25 under the owner's M16 instruction of 2026-12-24 ("Never stop for any kind of approvals"); recommended option taken, not a separate answer of the owner. On the owner-decision list (`docs/status/STAGE17.md`, item 149): it changes who may be messaged and how often. Points 1 to 4 hold for the send path since M16-08f part F1; the message actions of points 5 to 7 come with the later parts.

### Decision
1. **PADR-035, what is transactional.** "Transactional" also covers the first answer to a person who has just asked the
   business something: an automation that starts with "new lead", with a template whose effective category is transactional,
   sent within 24 hours of the person's request (counted from when the person sent the form, not from when the lead was stored).
   Every later or other automated message about a lead or a customer (a chase, a stage or field change, a contact) is
   deferrable and needs a recorded marketing yes. The template's own category must still agree; a step never relabels a
   marketing template.
2. **PADR-088 and `05e` §12.1 point 2, the caps.** The exemption from the hourly rule holds for messages about a booking only.
   An automated message WITHOUT a booking is capped per NUMBER, not per conversation: counted by the recipient's keyed hash on
   the platform's own send records, also when no chat exists yet (a number typed into a form has none), whatever its category:
   - at most one an hour per automation and number, a transactional answer included;
   - at most 10 a day per number over every automated message to it. Booking messages count towards these 10 (the person
     feels every message that reaches the phone) but are never refused by this count: they keep their own rule, per
     conversation, as PADR-088 has it, with one change: the conversation count of a booking message counts only automated
     messages about a booking, so lead and other automated messages in the same chat can never push a reminder out.
     Today every automated message is about a booking, so that count is the same as before.
   An attempt that failed does not count; `outcome_unknown` does. The count is soft: two requests in the same instant can both
   pass. Another business's messages never count (the count is read under row level security). A refused message leaves no
   attempt, a log line with fixed codes only, and, when a chat exists, the conversation's staff flag.
3. **STOP.** A STOP holds for every number of the business: a STOP sent to any of the business's WhatsApp numbers stops every
   automated message that is not about a booking, answers included, from all of its numbers, checked when the message is
   requested and again right before the provider is called. A failed reading sends nothing and is tried again. It is the simple
   form: any opted-out conversation of the number stops it. The platform keeps when a STOP came but not when a START came, so a
   START lifts the STOP only on the number it was sent to; a person who said STOP to two numbers says START to both. While a
   business is suspended its holding reply does not answer a STOP, nor anyone who said STOP. Marketing and booking messages
   stay as they are (a STOP on that number stops their marketing only).
4. **The booking must be real.** A message that says it is about a booking keeps the booking rules only when that booking is
   one of this business, read in the same transaction when the message is requested; a made-up or another business's
   booking is refused as a programming error. Bookings are not deleted, and at run time a message is judged as before.
5. **Message actions for leads, and later for customers (contacts).** An automation about a lead may send a message through
   the one send path, under points 1 to 3; one about a customer later, marketing only. When such an answer cannot be sent
   (no number, no connection, a refusal), staff get one Task on the lead and the other steps of the Setup go on.
6. **A name that is not known** is filled with a neutral word per language from the locale component, with a warning in the
   builder; the message is not refused for it.
7. **A message queued while a merge proposal is open** is held and tried again, never dropped, for every record type, bookings
   included (the step-still-valid check answers `held` when only the merge guard fails).

**Release order:** F2 (the message action for leads) goes out workers first, then the API (05f, amendment 6 to PADR-101):
a worker that does not know the new rules must never run a message an API with them has queued.

**Not changed:** the approved fields for messages (`05d` 132), the hold, the template category, the preferred contact time, one
send path, every rule for messages about a booking (PADR-088 as accepted), and that a person's own send is never capped.
("STOP and opt-out" is no longer on this list: point 3 changes it.)

### Problem / Context
Businesses want to answer a new lead at once. The accepted texts name booking messages only: PADR-035 calls "booking
confirmation, cancellation, change" transactional, and PADR-088 exempts a transactional message from the hourly rule because a
visit belongs to the business and cannot be driven round by an outside bot. A lead is made by an outsider: anyone can type a
stranger's number into a form. The cap of `05e` §12.1 point 2 counts per conversation, and a chat row exists only after the
person wrote to us, so a first message to a number from a form was never counted at all (`send.ts`: "a send with no
conversation yet is never capped"). Forms have limits per minute, but those do not protect one number.

### Alternatives
- Marketing only for every lead message: most new leads (no recorded yes) would get no answer at all.
- Transactional for every lead message with a utility template: chases without consent, which PADR-035 names as the risk
  ("marketing labelled transactional to bypass consent").
- No cap by number, only per conversation: a form could be used to flood a person who never wrote to the business.
- Booking messages not counted towards the 10 a day: a person with many visits would get every reminder AND up to 10 other
  automatic messages a day.
- Booking messages refused by the count by number too: a reminder could be lost to lead messages (declined, as in the plan's
  open decision 6).
- The conversation count of a booking message counting every automated message, as before: ten lead messages in a chat would
  stop that day's reminders (declined).

### Reason
The answer is what the person asked for; everything else needs a yes. The count follows the phone, because the phone is what an
outsider can name, and the person feels every message that reaches it.

### Trade-offs
- A second real request within the hour (a family sharing one number) gets no second automatic answer; the lead and its Task
  are there for staff.
- A person with many visits on one day uses up the day's room with reminders: their enquiry that day gets no automatic answer,
  staff answer it from the Task. The reminders themselves always go.
- A STOP now also ends answers to a new request from that number; staff see the lead and its Task.

### Risks
- Meta may class the answer template as marketing; then it needs consent and is not sent without it.
- WhatsApp's own policy asks for an opt-in, so the form should say that the business may answer by WhatsApp.
- The count is soft (no lock): two requests at the same moment can both pass, one message over the cap at most per race.

### Operational Impact
More Tasks where a Location has no WhatsApp number or the cap is reached. One more log line code
(`messaging.automation_cap` with `outcome` `by_number:...`). One new index on `inbound.message_attempt`, built concurrently.

### Security / Scalability Impact
The number is compared as a keyed hash only, never stored or logged in the clear. The business-wide STOP read uses the
existing unique index of the conversations (PostgreSQL 18 skips over the business's few connections); no new index. One new partial index
`(tenant_id, recipient_hash, created_at) include (workflow_id, status) where workflow_id is not null`; the count reads at most
one day of one number's automated messages.

### Future Migration Path
Service messages for other starts (an order is ready, a form other than a lead) can be allowed later by the same rule: a named
start, a transactional template, a short window. A hard count (a lock per number) only if the soft count is seen to be passed.

### Sources
`05c` PADR-035 and PADR-048; `05e` §12.1 point 2; 05f sections 22 (PADR-088) and 36; `docs/knowledge/claude/14` lines 239-240;
`src/platform/messaging/send.ts` (`numberCapHit`, `automatedRule`, `check`), `src/app/workflow-messaging.ts`; the M16-08f plan.

### Addition (2026-12-26, M16-08f part F2)
Recorded under the same instruction, the recommended option taken; owner-decision list item 149 says it in plain words.
- **A. The count by number is exact.** For an automated message without a booking, the request takes a lock per business and
  number (its keyed hash, never the number) before it counts, held to the end of its transaction, so two requests at the
  same moment cannot both pass. Booking messages are unchanged. For these messages the sentence "The count is soft" of
  point 2 and the risk "one message over the cap at most per race" no longer hold.
- **B. An answer needs a proven request.** The lead came in through a website form, an incoming webhook or a Meta lead
  form (recorded once, by lead intake, as the lead's request channel), its first touch is `captured`, and the 24 hours of
  point 1 count from the earlier of the request time and when the lead was stored, so a time in the future never helps. An
  incoming webhook may name the field that says when the person sent the request; when it is named but missing or cannot be
  read, the lead is made without a proven request. Leads typed by staff, sent through the public API or loaded get no
  automatic answer and no Task for it; they may get marketing with a recorded yes.
- **C. An answer is never sent more than 24 hours after the request.** A message held past that (a merge proposal, a
  suspension) ends, and staff get one Task on the lead.
- **D. Lead messages, answers included, are not sent while the business is suspended** (skipped before queueing, held
  once queued) **and count against the plan allowance.** Both exceptions stay for
  messages about a booking only.
- **E. A restore or a move ends waiting lead runs that still have a message ahead** (reason `restored`, no Task); the
  operator's list gives the number per automation. **A message step about a lead runs at most 24 hours after it became
  due**: past that it is `expired` on the run (staff read "It was too late to do this"), no Task, and the Setup goes on, so
  resuming a paused automation never sends an old chase.
- **F. The same 24 hours hold for a transactional message step about a booking (a reminder, a confirmation) that has no
  window of its own** (`drop_after`): more than 24 hours past its due time (a paused automation
  resumed, a long worker stop) it is `expired`, no Task, and the run goes on; a reminder before a visit still ends at the
  visit's start, and no booking message goes out after the visit started (as before). PADR-088 is otherwise unchanged. A marketing message about a booking (a review
  request, a check-in after the visit) keeps the business's own window and, as in M6-10, is held and not lost while the
  allowance is used up.

Also built with F2, inside points 5 to 7 as written: the run of a lead whose answer is refused by the action's own checks goes on (an author's explicit `consent` or `template_usable` guard that fails still stops the Setup there, as for a booking, and makes the Task); the guard `contact_not_erased` now passes for a live lead (before, every lead failed it);
an answer refused for a STOP or a full day makes one Task per automation, person and day; a lead message refused by the
hourly count or for a missing marketing yes makes none; an unknown first name is filled with "there" (English; Arabic has
its own word; other languages fall back to English).

### Amendment line (2026-12-26, M16-08f part F5: messages about a customer)
Point 5's "one about a customer later, marketing only" is built: an automation about a customer (a Contact) may send a
marketing message with a recorded yes, under the same strict rule (STOP on any number, one an hour per automation and number,
10 a day per number), filled from the first name and the Location name only; never an answer. It goes from the customer's own
Location. **A customer without a Location gets no message only when the business has more than one Location** (skipped,
`no_location`, never another Location's number); **with exactly one, that one is used**: the sender and the quiet hours are
then clear, and a small business must not lose messages for a missing field (owner, 2026-12-26). A customer merged away before
the step stops the run; a step more than 24 hours late is skipped; a restore or a move ends waiting customer runs with a message
ahead, as for a lead. No Task for a missing yes, a STOP or a full count; one Task per automation and day when the business's own
setup refuses the message (no connection, a template missing, not approved or of the other category). The builder warns
(`may_message_twice`, never a block) when a "new customer" and a "new lead" automation both send a message, since one new lead
starts both; it names the other automation only to a person who may see automations. Owner-decision list item 150.

## 48. PADR-102 — Operator console: our own team works in a separate app on its own address, with platform-wide operator sessions, three roles, one ops permission point and an add-only activity log (NEW; the own decision PADR-090 asks for a cross-tenant platform view)

Status: **ACCEPTED** in substance by the owner on 2026-12-26 through the answers in `docs/build/TASKS-M17.md` ("Owner's answers" and "Owner points") and the plan approval of the same day ("Approved, start M17").
The wording of this record was written in M17-01 under the owner's standing instruction of 2026-12-26 ("Never stop for any kind of approvals") and was not shown to the owner; it is on the owner-decision list
(`docs/status/STAGE17.md`, item 151). Owner points 4 and 6 were open with a recommendation and are taken as recommended. Nothing is built yet (M17-02 onward).
Related records of this milestone: amendment 1 to PADR-023 (section 49, the founder look), amendment 1 to PADR-091 (section 50, operator sign-in), amendment 1 to PADR-097 (section 51, Razorpay and Stripe).

Owner's answers this record carries out (2026-12-26, quoted from `docs/build/TASKS-M17.md`):
- Who uses the panel: "Our team, with roles: **owner** (founders, everything), **support** (help businesses, reset logins, no money or plans), **billing** (payments and invoices only)".
- How our team signs in: "**E-mail one-time code + authenticator-app code**".
- Two owners for risky actions: "**No, one owner is enough** (reason, preview and the authenticator code again still apply)".
- Extra scope: "System health, platform settings, notices to businesses, our team's activity log, other settings, sending e-mails, **creating new customer accounts** (the business takes over after), and **everything in `tools/ops/` from the panel**".

### Changes to accepted texts
- PADR-090, Future Migration Path (`05f` 2290): "If the owner later wants a single view across tenants for platform operations in production, that needs its own decision under PADR-023 and PADR-003" is answered by
  this record, for platform data and counts only (point 8). PADR-090 itself is unchanged: its standing "Platform admin" stays development and test only, and this record does not extend it.
- PADR-071 Decision 1 (`05f` 222), "Sessions stay server-side, opaque and tenant-bound": stays for every staff session on `/v1`. Added: "Operator sessions of the operator console (PADR-102) are also
  server-side and opaque, but platform-wide: they carry no tenant, are accepted only on `/ops/v1`, and are never accepted on `/v1`."
- PADR-071 Decision 3 (`05f` 230), 24 h overall and 1 h inactivity: stays for staff. Operator sessions are stricter: 8 h overall and 30 minutes inactivity (point 5).
- PADR-019 (`05a` 389, "the tenant comes only from the token or session"): stays for `/v1` and every work item. Added for `/ops/v1` only: "An ops action names the business it acts on in its route, the way an
  operator names the tenant in a PADR-023 request and every `tools/ops` command takes `--tenant` today. The ops permission point (point 6) decides from the operator's role before any business data is
  touched; the work then runs in `withTenant` with that business as the context, or in `withPlatform` for platform tables."
- PADR-023, Stage 06 note (`05b` 158), "operators cannot mint tokens for a tenant": **CHANGED**. It reads: "The platform mints a tenant-bound, read-only session for an operator only through the
  hand-off of PADR-102 point 11, for one approved support-access grant or one founder look. No operator can mint any other tenant token, and operator tooling still never uses tenant API tokens or
  service clients."
- Not changed: PADR-003 (shared schema, row level security, application scoping), PADR-020 (one helper each for caches, files, logs, search), PADR-023 for the support role (its owner-role change is
  section 49), PADR-031 (the human gate), PADR-097 and PADR-098 (a bundle's end and a failed payment never suspend).

### Decision
1. **A separate app on its own address.** A new Vite app `apps/ops` reuses the design system and the components of `apps/web`; the CRM's bundle never contains panel code. The panel has its own web address,
   for example `ops.<domain>`, separate from the CRM's (owner point 4, recommended option taken). An office or VPN internet-address limit in front of it is optional and set up with the M15
   infrastructure; recommended: on.
2. **Its own API and contract.** Ops routes live under `/ops/v1` and are answered only for requests to the ops address; on the CRM address they answer like an unknown route. They are described in their own
   OpenAPI file `api/ops-openapi.yaml`, which is not published, not in the partner documentation and not in `docs/api/CHANGELOG.md`. Payment provider callbacks are not ops routes: they are served on the public API address like
   other provider webhooks, outside the ops address and its address limit (section 51 point 7).
3. **Operator accounts.** `platform.operator` is a platform table (no `tenant_id`, a reasoned entry in `tools/checks/db-catalog.ts`): one row per person of our team, with one role (`owner`, `support` or
   `billing`), a state (invited, active, disabled), the e-mail address kept encrypted with a lookup hash (the PADR-071 Decision 2 pattern) and the link to its `iam.identity` under the issuer `crm-ops`
   (section 50). The very first owner account is created from the terminal (bootstrap); every later operator is invited in the panel by an owner, with a reason and the authenticator code again.
   The founders' e-mail addresses are supplied at bootstrap and are never in the repository.
4. **Sign-in.** E-mail one-time code plus an authenticator-app code (TOTP) at every sign-in (section 50). Passkeys when M10-04c lands.
5. **Sessions.** `platform.operator_session` is a platform table: server-side, opaque, only a hash of the token stored, platform-wide (no tenant). Cookie `__Host-crm_ops_session` (Secure, HttpOnly,
   SameSite=Strict, Path=/, no Domain). Signed out after 30 minutes idle and 8 hours at most (owner point 6, recommended option taken). Sensitive actions need the authenticator code again if it was last
   entered more than 10 minutes ago (step-up): every action marked "step-up" in `docs/build/TASKS-M17.md` "Ops commands and where they go", starting a founder look, entering or changing provider keys,
   switching a provider on, inviting or disabling an operator and changing a role. A disabled operator, a changed role or a reset authenticator ends that operator's sessions at once.
   A CRM session is refused on `/ops/v1` and an ops session (cookie `__Host-crm_ops_session`) is always refused on `/v1`, both with the same 401 as no session. An ops session never becomes a tenant
   session; the only way an operator reaches `/v1` is the hand-off of point 11.
6. **One ops permission point.** `src/platform/ops/policy.ts` is the only place that decides an ops action, the way tenant routes have one enforcement point. Every ops route declares an action code;
   the point checks the session, the role, the step-up time, and that a reason (and a ticket where the action needs one) is given, before the handler runs. Default deny: an action with no declared
   roles is refused, and a test lists every ops route against the role table. The role table is code, not configuration:
   - owner: everything;
   - support: businesses (create, read, connections), staff user help (reset a second factor, clear an IP list), support access with the business's approval; no money, plans, business state, close,
     restore, move, keys or our team;
   - billing: bundles, payments, invoices, payment links and the decision-due list; no business state, people, keys or settings.
   - The decision-due list is readable by all three roles (support and billing read only), as `docs/build/TASKS-M17.md` "Ops commands and where they go" says.
7. **One activity log, add-only.** `platform.operator_action` is a platform table written by one helper. Each row: operator id, the role at that time, action code, business id (empty for platform
   actions), reason code, ticket reference, result (attempted, done, refused, failed), `duration_minutes` (empty except for a founder look start: the length the owner chose), time from the platform clock, correlation id. Never personal data: no e-mail, no name, no customer data and no free text
   besides the reason code and a ticket reference of limited form. The application role may insert and read only; nobody can update or delete a row ("which no one can edit or delete", owner point 2).
   This rule is for ops actions (reads inside a founder look have their own log, section 49 point 6). An ops action on platform tables writes its row in the same `withPlatform` transaction. An ops
   action that runs inside one business (`withTenant`) cannot share a transaction with a platform table (no nested transactions), so it writes an "attempted" row in its own `withPlatform` transaction
   first, and refuses to run if that write fails, then a second row with the result; rows are never updated. Every refused action gets a row too. The rows the shared `src/platform/*` functions already write in a
   business's own audit (a suspension, a reset) stay as today, so a business still sees what was done to it; the only exception is the founder look (section 49). The rows hold no business data, so
   they are not deleted when a business is offboarded; how long they are kept is a setting for the owner's team.
8. **Views across businesses show platform data and counts only.** State, plan, bundle dates, invoice and payment state, usage counts, health counts and the decision-due list, read from platform
   tables through `withPlatform` or counted per business inside `withTenant`. Never a customer's name, a message or a field value. No database role that skips row level security, no role that owns
   objects, and no policy beyond the approved list in `tools/checks/db-catalog.ts`. Business ids in URLs, never names; no business or personal data in page titles, logs, the activity log or browser storage.
9. **The same checks as the commands.** Each panel action calls the same function in `src/platform/*` that the `tools/ops` command calls, with the same checks, preview and dry run; the commands stay as a
   fallback and for tests. The panel never automates a suspension or an offboarding (PADR-031); offboarding still needs the business's export confirmation.
10. **One owner is enough for risky actions (two-person rule declined by the owner).** Closing, restoring or moving a business, changing live payment keys and switching a provider on need the owner role,
    a reason, a preview, the authenticator code again within 10 minutes, and land in the activity log. No second person approves. **Warning recorded (owner point 3):** one person, or one stolen owner
    account, can close a business or change live payment keys alone.
11. **The hand-off: the only way an operator reaches `/v1`.** For one approved support-access grant (PADR-023) or one founder look (section 49), `/ops/v1` mints a one-time hand-off code: random,
    single use, valid about 60 seconds, bound to that one grant or look, stored only as a hash. The operator's browser exchanges it on the CRM address for a tenant-bound, read-only session. That session
    carries the grant's or look's temporary Membership, ends when the grant or look ends (the per-request Membership check), and its cookie lives only on the CRM address, never on the ops address. No
    other way exists: no code without an approved grant or a started look, no code reused, no session that outlives its grant, and no write through it.
12. **Issuer rule for operator access.** `requestOperatorAccess` and the founder look accept operators from `platform.operator` (issuer `crm-ops`, section 50) in addition to identities of the issuers in
    `CRM_OPERATOR_ISSUERS`; `crm-ops` does not need to be listed in that setting.

### Five layers
Core platform capability: operator accounts, operator sessions, the ops permission point, the activity log, the ops address check. Reusable platform capability: the existing `src/platform/*` functions the
commands use. Tenant configuration: none. Domain logic: none. Vertical module: none. Not dynamic on purpose: the role table, the session times, the step-up window and the step-up action list.

### Problem/Context
Our team runs every platform job with terminal commands in `tools/ops/`: nothing shows all businesses in one place, each command needs a shell on a production host, and there is no record of who did
what across businesses other than ticket notes (M10-14 chose no platform audit table). The owner wants one locked panel for the team, with roles, payments, settings, health and notices
(`docs/build/TASKS-M17.md` "What M17 is"). PADR-090 said a production view across tenants needs its own decision; this is it.

### Alternatives
- **Keep the terminal commands only.** Nothing new to secure. Not chosen: the owner wants the panel, and shell access to production hosts is itself a wide door.
- **Put the panel inside `apps/web` as a platform role.** Less to build, one app. Not chosen: one bundle, one session and one address; a flaw in the CRM's pages would reach operator powers, and
  CRM code would carry operator screens.
- **Operators as members of a special "platform" tenant.** Reuses tenant sessions as they are. Not chosen: acting on other businesses would then need a way round PADR-003 from a tenant context.
- **A ready-made admin tool connected to the database** (for example a hosted internal-tools product). Fast screens. Not chosen: it needs direct database credentials, goes round the one data
  path and the one permission point, and puts platform data in another vendor's hands.
- **An outside identity provider for operators** (Keycloak or any OpenID Connect issuer through `CRM_OPERATOR_ISSUERS`). Stronger sign-in options. Not chosen now: the owner chose e-mail code plus
  authenticator code; the seam keeps this open (Future Migration Path).
- **Two owners for risky actions.** Recommended, because one stolen account could do lasting damage. Declined by the owner ("one owner is enough").

### Reason
A separate app, address and session keep operator powers out of reach of anything that goes wrong in the CRM, and the CRM's rules (tenant from the session, one enforcement point) stay as they are.
Reusing the command functions means the panel adds screens and a log, not a second set of business rules.

### Trade-offs
- A second app to build, test, size and deploy; a second OpenAPI file.
- The ops address needs its own DNS name and certificate, and the address limit needs M15.
- Operators must keep an authenticator app; a lost one needs another owner (section 50).
- 30 minutes idle sign-out is less comfortable than the CRM's hour.

### Risks
- **A stolen owner account** can act on every business alone (point 10) and can read businesses unseen (section 49). Mitigations kept: TOTP at every sign-in and again for risky actions, short sessions,
  the optional address limit, the add-only activity log. The owner accepted the rest.
- **An ops route reachable on the CRM address**, or a CRM session accepted on `/ops/v1`: tests for both directions are an exit criterion (`docs/build/TASKS-M17.md` exit criterion 5).
- **The activity log missing an action**: one helper, written in the action's transaction, and a route-coverage test.
- **Personal data in the activity log**: no free-text field besides a reason code and a ticket reference of limited form.

### Operational Impact
A bootstrap command for the first owner; DNS, certificate and the optional address limit for the ops address (M15); a runbook for a lost operator authenticator and for the last owner locked out;
someone reads the activity log and the decision-due list. The `tools/ops` commands stay documented as the fallback.

### Security/Scalability Impact
New platform tables (`platform.operator`, `platform.operator_session`, `platform.operator_action`) with reasoned `tools/checks/db-catalog.ts` entries; the activity log has insert and select grants only.
No new database role with more rights. Isolation tests: the founder look being read-only, the ops session never reaching `/v1`, a tenant session never reaching `/ops/v1`, every ops route refused for
the wrong role. The panel serves a handful of people: no scaling effect; counts across businesses are cheap platform reads or per-business counts on demand.

### Future Migration Path
Passkeys for operators when M10-04c lands; an outside identity provider through the same seam; a second-approver step can be added at the one ops permission point as one change if the owner asks for
it; the activity log can be copied to an outside log store when M15 has one.

### Sources (read 2026-12-26)
`docs/build/TASKS-M17.md` 1-170 (owner's answers, owner points, design in short); `05f` 2212-2290 (PADR-090), 185-300 (PADR-071), 2314-2420 (PADR-091), 2998-3096 (PADR-097), 3097-3110 (PADR-098);
`05b` 128-160 (PADR-023); `05e` 100-106 (consolidated readings 020-023); `05a` 389 (PADR-019 tenant resolution); `05b` 364-390 (PADR-031); `docs/build/TASKS-M10.md` 788-812 (M10-14);
`src/platform/config/index.ts` 705-770; `src/platform/identity/index.ts` 586-763.

## 49. Amendment 1 to PADR-023: owners may open a business read-only without its approval, hidden from the business (the founder look) (AMENDMENT)

Status: AMENDMENT, **ACCEPTED** in substance by the owner on 2026-12-26 ("Founders (owner role) may look without asking. Read only, and not shown to the business"; safeguards: "All except the e-mail
alert to the other owners"). Wording written in M17-01 under the owner's standing instruction of the same day and not shown to the owner; on the owner-decision list (`docs/status/STAGE17.md`, item 152).
The rest of PADR-023 stands. Built in M17-17.

### Exact text that changes
- `05b` 131: "No standing cross-tenant 'Super Admin'." becomes "No standing cross-tenant 'Super Admin' that can change a business's data or act in it. Exception (amendment 1, `05f` §49): an operator
  with the owner role of PADR-102 may open one business at a time, read-only and for a limited time, without the business's approval and hidden from it (the founder look)."
- `05b` 132-133, request and approval: stay for support access. For the founder look the owner starts it alone; the business does not approve it.
- `05b` 133, "Tenant admins can see and revoke it": stays for support access; a founder look is not shown to the business, so the business cannot see or revoke it.
- `05b` 134, "All views and actions are logged and visible to the tenant.": add "except a founder look, which is recorded in our add-only operator logs (PADR-102 point 7 and point 6 below) and not in the
  tenant's audit, member list or notices."
- Snapshot, owner refresh only: `05e` 103 (row 023) gains "Owners may also open a business read-only without its approval and hidden from it, under `05f` §49"; blueprint `09` 451-452 likewise.
- Unchanged: support access with the business's approval stays, and it is the only way for the support role; the emergency override (second vendor approver, the business notified at invocation, the
  only path for emergency writes) stays and is not built in M17; no use of tenant credentials; no production copies; containment first with the pause primitive; operators never hold
  `retention_hold.view`; operators never mint tokens for a business (Stage 06 note, CHANGED by PADR-102 only for the read-only hand-off session of its point 11); the business's optional "allowed operator access locations" setting (M10-03) applies to the founder look as it
  does to support access.

### Decision
1. **Who.** Only an operator with the owner role (PADR-102). Support and billing never.
2. **Start.** Each look starts with the authenticator code entered again at that moment (an earlier step-up does not count), a reason code and a ticket reference.
3. **Time.** The owner chooses the length when starting the look: 2 hours by default, from 1 to 8 hours. It ends by itself; a longer look is a new start, with the code again.
4. **Read only.** The look uses the same platform read-only template as support access. No edits, exports, downloads, file links, sends or any other write. This is enforced twice: by the template's
   permissions, and at the one enforcement point, which refuses every write route and every export, download and signed-link route for a look Membership, whatever the template holds.
5. **How.** It reuses the temporary Membership of PADR-023 (`kind = 'operator'`, with an expiry) with a mark that it is a founder look and the owner as the approver in place of the business. The owner
   reaches the business only through the hand-off of PADR-102 point 11: a one-time code minted by `/ops/v1` for this look and exchanged on the CRM address for a tenant-bound, read-only session that
   carries the look's Membership and dies with it. The ops session is never accepted on `/v1`. The per-request Membership check ends access at the first request after the expiry.
6. **Hidden from the business, recorded by us.** A look is not shown to the business and the business gets no message about it. M17-17 lists every place a business could notice a look and hides it
   there: seats and plan-limit counts, assignee and mention lists, session and device lists, the member list, the audit and notices. Our records:
   - `platform.operator_action` (PADR-102 point 7) holds one row for the start (operator, business, reason code, ticket, chosen length) and one for the end.
   - Each read during the look is logged in a separate add-only platform table, `platform.operator_look_read` (created in M17-17): look or grant id, operator id, route template, the path-parameter
     ids (opaque uuids, never contents or query text) and the time. It is written **log first**: in its own `withPlatform` transaction before the tenant read runs (no nested transaction), and if that
     write fails the read is refused (fail closed). The application role may insert and read it only.
7. **Declined by the owner:** an e-mail alert to the other owners when a look starts.
8. **Legal.** Whether businesses must be told about the founder look in their contract is for the owner's legal team; nothing in the product waits for it.

**The owner's security warning, given 2026-12-26 (owner point 2, recorded in substance):** if a founder's account is stolen, someone can read every business's customers and messages, and the
businesses would never see it. Kept by the owner: the authenticator code again to start each look; a reason and a ticket; it ends by itself after 2 hours (8 hours at most); read only (no edits, exports,
downloads or sends); recorded in our activity log, which no one can edit or delete. Declined by the owner: the e-mail alert to the other owners.

### Problem/Context
PADR-023 allows operator access only with the business's approval, visible to it. The founders want to look into a business without asking, for example to understand a complaint or check how a business
uses the product, without the business seeing it (owner's answer, 2026-12-26).

### Alternatives
- **Approval only, as accepted.** No unseen access at all. Not chosen by the owner.
- **A look without approval but visible to the business** (a line in its audit or a notice). Keeps the business informed. Recommended as the safer option; not chosen by the owner, who wants it hidden.
- **An e-mail alert to the other owners at each start.** A second person notices a stolen account. Recommended; declined by the owner.
- **Two owners to start a look.** Stops one stolen account alone. The owner declined two-person rules for risky actions (PADR-102 point 10).
- **A look with write rights.** Faster fixes. Not offered: writes stay with business staff or the emergency override.

### Reason
It gives the founders what they asked for with the smallest new surface: the existing temporary Membership, the existing read-only template and the existing per-request check, with our own log in place
of the business's.

### Trade-offs
- The business cannot see or revoke a look; its trust rests on our controls and our log.
- Two places record operator access: the business's audit for support access, our log for looks.

### Risks
- **A stolen founder account reads every business unseen** (the warning above). Mitigations: TOTP at sign-in and again at each start, short looks, read only, the add-only log, the optional address limit
  of PADR-102. No one is alerted at the time, because the owner declined the alert.
- **A write slipping through the template**: refused a second time at the enforcement point, with tests for writes, exports, downloads and sends.
- **A business finds out from outside**: a matter for the owner's legal team and contracts.

### Operational Impact
Owners review the founder-look entries of the activity log regularly (no automatic alert). The runbook for a stolen owner account says: disable the account, end its sessions, read its look entries.

### Security/Scalability Impact
Tenant data stays under row level security: the look reads through `withTenant` with its own temporary Membership, never a way round it. Isolation tests: a look cannot write, export, download or send;
a look Membership is absent from the business's member list, audit, seat counts and other lists of point 6; a read is refused when its log row cannot be written; it ends at expiry. One more add-only platform table (`platform.operator_look_read`) with a reasoned `tools/checks/db-catalog.ts` entry. No scaling effect.

### Future Migration Path
The alert to other owners, a visible line for the business, or a second approver can each be switched on later as one change at the start of a look, if the owner or the legal team asks.

### Sources (read 2026-12-26)
`05b` 128-160 (PADR-023 and its stage notes); `05e` 103; `05d` 428; blueprint `09` 450-456; `docs/build/TASKS-M17.md` 38-82 (owner's answers and points 2 and 3); section 48 (PADR-102);
`src/platform/identity/index.ts` 586-763 (temporary operator Membership); `src/platform/security/operator-access-location.ts`.

## 50. Amendment 1 to PADR-091, and to M10-14: operators sign in with our e-mail code under their own issuer `crm-ops`, with an authenticator code always required (AMENDMENT)

Status: AMENDMENT, **ACCEPTED** in substance by the owner on 2026-12-26 ("How our team signs in: E-mail one-time code + authenticator-app code"). Wording written in M17-01 under the owner's standing
instruction of the same day and not shown to the owner; on the owner-decision list (`docs/status/STAGE17.md`, item 153). The rest of PADR-091 and of M10-14 stands. Built in M17-03.

### Exact text that changes
- M10-14 and the comment of `operatorIssuers` (`src/platform/config/index.ts` 709-714): "the platform's own e-mail sign-in issuer is not an https URL, so it can never be listed" stays true for the
  tenant e-mail issuer `crm-local`. Added: "A second fixed issuer, `crm-ops`, belongs to the operator console's own e-mail sign-in (PADR-102). Its identities are platform operators. It is fixed in code,
  not listed in `CRM_OPERATOR_ISSUERS`, which keeps its https rule for outside providers."
- PADR-091 point 5 (`05f` 2367-2371), "Scope of M10-04: the approval-time gate only": stays for tenant staff. For operators, the second factor is enforced **at every sign-in** to the console now, not
  after M10-04b.
- PADR-071 Decision 4 (`05f` 231, as refined by PADR-091): for operators, the fresh factor for step-up is always the authenticator code within the last 10 minutes, never an e-mail code.
- M10-14, the production start check (`assertApiProductionConfig`, "refuses to start without `CRM_OPERATOR_ISSUERS`"): once the console's sign-in is built, the check accepts either the console's sign-in
  being configured or a valid list. Its purpose stays: in production there is always a way for an operator to sign in and reset a lost second factor. M17-03 makes this change.

### Decision
1. **Two separate issuers.** `crm-local` (tenant staff, PADR-071) and `crm-ops` (our team). An identity under `crm-local` can never be an operator. An identity under `crm-ops` exists only with a
   `platform.operator` row, can never sign in on the CRM address (the hand-off of PADR-102 point 11 is not a sign-in), and is never given a staff Membership in a business; its only Memberships in a business are the temporary operator ones (support access,
   PADR-023, and the founder look, section 49). It reaches `/v1` only through the hand-off of PADR-102 point 11: a one-time code (single use, about 60 seconds, bound to one approved grant or one look,
   stored hashed) exchanged on the CRM address for a tenant-bound, read-only session that carries that grant's Membership and ends with it. An ops session is always refused on `/v1`.
   `requestOperatorAccess` and the founder look accept `crm-ops` operators from `platform.operator` in addition to the issuers in `CRM_OPERATOR_ISSUERS` (PADR-102 point 12).
2. **Sign-in steps.** E-mail code (PADR-071 Decision 2: CSPRNG code stored as an HMAC, single use, 10 minutes, attempt and request limits, the same answer whether or not the address is known), then the
   authenticator code. No ops session exists before both are correct. An invited operator enrols the authenticator right after the first e-mail code, confirm-before-active, before anything else.
3. **The authenticator.** The same verifier and storage as PADR-091 points 3 and 4 (`iam.identity_credential`, RFC 6238, one-time acceptance, the PADR-039 attempt limit, at most two credentials).
4. **Recovery.** An owner resets another operator's authenticator in the panel, with a reason, a ticket and the authenticator code again; never their own. If every owner is locked out, the terminal
   bootstrap path (PADR-102 point 3) is the way back, documented in a runbook.

### Problem/Context
M10-14 made sure no tenant e-mail identity can ever be an operator, because an operator identity reaches across businesses. The owner wants our team to sign in with an e-mail code and an authenticator
code, without an outside identity provider. A separate issuer keeps the two kinds of identity apart while using the same, tested sign-in code.

### Alternatives
- **Operators from an outside provider only**, as M10-14 assumed. Not chosen by the owner for launch.
- **Allow `crm-local` identities to be operators** with a flag. Less code. Not chosen: one leaked tenant sign-in could then become an operator, and the M10-14 guarantee would be lost.
- **E-mail code only for operators.** Not chosen: the owner asked for the authenticator code as well, and an operator account reaches every business.

### Reason
The same sign-in code with a separate issuer and a factor that is always required gives operators a stronger sign-in than tenant staff, and keeps the M10-14 line between the two kinds of identity.

### Trade-offs
Operators cannot sign in without their phone; a lost phone needs another owner. Two issuers to keep in mind in tests.

### Risks
- **The issuer check missed in one place** lets a tenant identity act as an operator: tests that a `crm-local` identity is refused on `/ops/v1`; that an ops session is refused on `/v1`; that a hand-off code works once, only within its time and only for its grant; and that a
  hand-off session is read-only and dies with its grant.
- **Phishing in real time** of both codes still works against TOTP; passkeys (M10-04c) close that and are the planned next step.

### Operational Impact
A runbook for a lost operator authenticator and for the last owner locked out. Mail for operator codes goes through the one mail helper, like staff codes.

### Security/Scalability Impact
No new table beyond PADR-102's; operator e-mail is encrypted with a lookup hash; no codes, secrets or addresses in logs or the activity log. No scaling effect.

### Future Migration Path
Passkeys for operators (M10-04c), then passkey preferred and TOTP as fallback, as for staff; an outside provider can be added as a further operator issuer.

### Sources (read 2026-12-26)
`05f` 2314-2420 (PADR-091), 185-300 (PADR-071); `docs/build/TASKS-M10.md` 788-812 (M10-14); `src/platform/config/index.ts` 705-770; `docs/build/TASKS-M17.md` 38-48; section 48 (PADR-102).

## 51. Amendment 1 to PADR-097: Razorpay and Stripe behind the payment port, off until an owner switches them on (AMENDMENT; answers Q-052)

Status: AMENDMENT, **ACCEPTED** in substance by the owner on 2026-12-26 ("Payments: Manual entry first, plus Razorpay and Stripe. Payment link per bundle now, automatic renewal as an option. Stripe account
is live, Razorpay exists; providers are switched on later from the panel"). Owner point 5 (Razorpay for Indian rupees, Stripe for other currencies, changeable per business) was open with a recommendation
and is taken as recommended. Wording written in M17-01 under the owner's standing instruction of the same day and not shown to the owner; on the owner-decision list (`docs/status/STAGE17.md`, item 154).
The rest of PADR-097 stands. Built in M17-11 to M17-14.

### Exact text that changes
- PADR-097 Decision 1 (`05f` 3025-3029), "One port, one adapter at launch": becomes "One port, three adapters: `manual`, `razorpay` and `stripe`. The manual adapter stays and works with both providers
  off."
- PADR-097 Future Migration Path (`05f` 3087-3091), "An online adapter per market once Q-052 is answered": done by this record; self-serve renewal is point 6 below.
- `05f` 14, "Q-052: later (before the billing milestone)", and `05f` 525, row 26, read: "Q-052 answered by the owner on 2026-12-26: Razorpay and Stripe behind the payment port (`05f` §51)."
- Snapshot, owner refresh only: `08b` 56-57 (Q-052, "Decision Needed By" and "Status: Open") becomes "Status: Answered by the owner on 2026-12-26: Razorpay for businesses billed in Indian rupees,
  Stripe for every other currency, changeable per business, behind the PADR-066 payment port (`05f` §51)"; `05e` 300 ("purchase, invoices and renewals through a payment-provider adapter (provider chosen by the owner per
  market)", read by PADR-097 as "Online providers per market are added as adapters when Q-052 is answered", `05f` 3011) gains "Razorpay and Stripe adapters (PADR-097 amendment 1)"; claude/14 382 gap 9 is closed in full.
- Unchanged: a bundle's end never suspends a tenant (Decision 6); suspension stays the PADR-031 human gate; invoice numbers are never reused (Decision 2); prices are not in the repository (Decision 4);
  no card data enters the CRM by any path; the PADR-094 mail content rules.

### Decision
1. **Two adapters behind the existing port.** `razorpay` and `stripe` next to `manual` in `src/platform/billing`. Provider calls go only to the providers' fixed API hosts, from the work queue.
2. **Off until an owner switches them on.** Each provider is switched on in the panel by an owner, with a reason and the authenticator code again (PADR-102). While it is off nothing calls it, and the
   manual adapter works as today.
3. **Keys in the secrets store.** API keys and callback signing secrets are entered in the panel into the secrets store under platform scope, never shown again, never logged, never in the repository or
   the activity log. Test and live keys are separate; moving a provider to live keys is an owner action. **Warning (PADR-102 point 10):** one owner can change live keys alone.
4. **Which provider for which business.** By the business's billing currency: Indian rupees go to Razorpay; every other currency (for example AED) to Stripe. An owner can change the provider of one
   business, with a reason; the change is in the activity log. The currency comes from the locale component.
5. **A payment link per bundle.** An owner or billing operator makes a hosted payment link for a bundle at the provider (amount in integer minor units). The business's admins get it inside the CRM's
   billing page (M17-14) and by e-mail through the one mail helper, with the PADR-097 Decision 5 content rule (product name, end date, link; no business name, no amount).
6. **Automatic renewal, optional per business, off by default.** The business agrees on the provider's hosted page; the business or an owner can stop it at any time.
7. **Signed callbacks, recorded once.** Callbacks arrive at `/ops-hooks/razorpay` and `/ops-hooks/stripe`, served on the public API address like other provider webhooks, outside the ops
   address and its address limit (this affects the M15 infrastructure and M17-12/M17-13); the signature check is the gate. The raw body is checked against the provider's signature before anything else (Razorpay:
   `X-Razorpay-Signature`, HMAC-SHA256 with the callback secret; Stripe: `Stripe-Signature`, the `v1` HMAC-SHA256 over the timestamp and body, with a 5-minute tolerance); a wrong or missing signature
   stores nothing. An accepted callback is recorded once per provider and provider event id (Razorpay `x-razorpay-event-id`, Stripe event `id`), unique in the database, and a work item then records the
   payment through the same path the manual adapter uses, once per provider payment id. Payment links, renewal subscriptions and the once-per-event records are
   platform tables. The business is found from OUR stored link or subscription row (created when we made the link or subscription), matched by the provider's object id, never from the provider's
   payload alone; amount and currency are checked against that row, and a mismatch goes to the decision-due list instead of being recorded as paid.
8. **A failed or missing payment never suspends.** A failed, missing, refunded or disputed payment puts the business on the decision-due list; suspension stays the PADR-031 operator command.
9. **No card data.** Only the providers' hosted pages take card details. We store provider ids, amount, currency, state and time; no card numbers, no card fields in our screens. Razorpay and Stripe join
   the sub-processor register.
10. **Invoices.** The CRM issues its own invoice record for a recorded payment, with a number that is never reused (PADR-097 Decision 2). Tax details stay with the owner's finance and legal team (owner
    point 7).

### Problem/Context
PADR-097 built billing with a manual adapter only, because Q-052 (which provider per market) was open. The owner answered on 2026-12-26: Razorpay and Stripe, with payment links now and automatic renewal
as an option, both switched on later from the panel.

### Alternatives
- **Manual only, as today.** No provider risk. Not chosen: the owner wants online payment.
- **One global provider** (Stripe for every currency). One integration. Not chosen: Razorpay suits businesses billed in Indian rupees, and the owner already has both accounts.
- **Card fields in our own screens.** One look and feel. Not chosen: card data would enter the CRM, against PADR-097.
- **Callbacks that change a bundle directly.** Fewer steps. Not chosen: a work item recorded once per event keeps retries and duplicate deliveries harmless.

### Reason
The port was built for this: two adapters, hosted pages, signed callbacks recorded once, and the decision-due list for anything that is not a clean payment.

### Trade-offs
Two providers to keep up with (API versions, callback formats); a public callback address on the ops side; reconciling provider state with ours in the panel.

### Risks
- **A forged or replayed callback** records a payment that never happened: signature check on the raw body, Stripe's timestamp tolerance, one record per event id, amount and currency checked.
- **A stolen owner account changes live keys** to send payments elsewhere: the step-up, the activity log; the owner declined a second approver.
- **A provider is down**: the manual adapter still works; nothing suspends.

### Operational Impact
Register the callback addresses (on the public API address) at each provider when it exists (M15); enter keys in the panel; watch the decision-due list; a runbook for a payment that arrived but did not record.

### Security/Scalability Impact
Secrets only in the secrets store; callbacks verified before their content is trusted; recorded-once rows unique per provider and event id; no card data, no personal data in logs. Payment volume is one
or a few payments per business per term: no scaling effect.

### Future Migration Path
More providers behind the same port; proration and reminders before a renewal charge; a business switching provider by itself.

### Sources (read 2026-12-26)
`05f` 2998-3096 (PADR-097), 14 and 525; `08b` 52-58 (Q-052); `docs/build/TASKS-M17.md` 38-82 and 131-150; Razorpay, validate webhooks: https://razorpay.com/docs/webhooks/validate-test/ (signature
header, HMAC-SHA256, `x-razorpay-event-id`); Stripe, receive events: https://docs.stripe.com/webhooks (`Stripe-Signature`, `v1` HMAC-SHA256, 5-minute default tolerance, duplicates by event id).
The exact link, subscription and refund calls of each provider are verified in M17-12 and M17-13.

## 52. PADR-103 — The one nested transaction: a bundle write takes the business's bundle lock, runs a read-only check as the business on a second connection, then writes (AMENDMENT of the "no nested transactions" rule and of PADR-069 point 5)

Status: AMENDMENT, **ACCEPTED** by the owner on 2026-12-27. Asked as a multiple-choice question ("To stop two people paying for the same plan period at the same moment, the money code uses ONE exception to the
rule 'no transaction inside another' ... Do you accept it?"); answer "Accept, record it" (the recommended option). On the owner-decision list (`docs/status/STAGE17.md`, item 155). Records what M17-11 built
after its third review round, with the bounded wait added in M17-23. Refines PADR-097 (billing write path, §31); works next to PADR-102 (§48). Built and tested; nothing new to build.

### Changes to accepted texts
- `AGENTS.md` (line 65) "never set `app.tenant_id` outside that helper; no nested transactions." becomes "...; no nested transactions, except the one in PADR-103 (`withProvisionerChecked`, used only by
  `src/platform/tenancy/billing.ts`, repo rule `provisioner-checked-only-in-billing`)." Changed in M17-24.
- PADR-069 point 5 (`05f` 29), after "narrow platform helpers for non-tenant tables.", reads with this addition: "Transactions do not nest. One helper, `withProvisionerChecked`, may run one read-only
  check as the tenant on the application pool while its provisioning transaction is open (PADR-103). Only the bundle write uses it." (Recorded here; the accepted text at line 29 is not edited.)
- `.claude/rules/data-access.md` line 14 gains: "The one exception is `withProvisionerChecked` (PADR-103), allowed only in `src/platform/tenancy/billing.ts`." Changed in M17-24.
- The snapshot in `docs/knowledge/`: owner refresh only (never edited here).
- Code comments, already in place since M17-23: `src/platform/db/index.ts` 6 ("Transactions do not nest, except withProvisionerChecked (PADR-103)") and 229 ("PADR-103, accepted by the owner
  2026-12-27"); `tools/checks/repo-rules.ts` 103.
- Unchanged: PADR-003/019/020; PADR-097 insert-only bundles and invoices, corrections are new rows naming the replaced one; grants (the provisioning role inserts billing rows but never reads them;
  `crm_app` only reads, migration 000065 135-142); every other path still throws `NestedTransactionError` (`src/platform/db/index.ts` 152); A1 "transactions do not nest"
  (`test/proofs/a1-tenant-isolation.test.ts` 115-118) still passes.

### Decision
1. One helper in the data-access folder: `Database.withProvisionerChecked(tenantId, lockKey, check, write)` (`src/platform/db/index.ts` 221-272): (a) opens a provisioning transaction and sets the
   tenant context; (b) takes `pg_advisory_xact_lock(hashtextextended(lockKey, 0))` until that transaction ends; (c) runs `check` in a second transaction on the APPLICATION pool, as the same tenant,
   made read-only before `check` runs; (d) runs `write` in the provisioning transaction and commits. If `check` refuses, nothing is written.
2. The only nested transaction is step (c). Any helper called inside `check` or `write` still throws `NestedTransactionError`.
3. Step (c) is bounded (M17-23): it must finish within the statement timeout, the wait for an application-pool connection included; otherwise the write rolls back with `ProvisionerCheckTimeout`
   and nothing is written, and a check that gets its connection later is dropped (`src/platform/db/index.ts` 67-75, 176, 250-268).
4. Only caller: `writeBundle` in `src/platform/tenancy/billing.ts` (43-98), key `tenant_bundle:<tenant id>` (49). Every bundle reaches it through `recordBundle` (`src/platform/billing/admin.ts`
   112-174): the panel, `tools/ops/record-bundle.ts`, corrections and the online renewal (`src/platform/billing/online-work.ts` 718). Repo rule `provisioner-checked-only-in-billing`
   (`tools/checks/repo-rules.ts` 102-111, `test/repo-rules.test.ts` 109-120) refuses the call anywhere else under `src/`.
5. The check (`checkEntry`, `src/platform/billing/admin.ts` 181-208): a correction must name one of this business's current, not-yet-replaced bundles; new dates must not overlap another current
   bundle (not void, not replaced). Same rule as before; now it runs while the lock is held.
6. A second use needs its own amendment and a new repo-rule entry.

### Five layers
Core platform: the helper, the transaction-scoped advisory lock, the bounded wait, the repo rule. Reusable platform: billing (`recordBundle`, `writeBundle`). Domain logic: the overlap and correction
rule (platform billing). Tenant configuration: none. Vertical: none. Not dynamic on purpose: the lock key, the one caller, the order lock → check → write. Time limits are deployment settings
(`CRM_DB_STATEMENT_TIMEOUT_MS`, default 5000 ms, `src/platform/config/index.ts` 958; the idle-in-transaction limit is derived from it, `src/platform/db/index.ts` 137).

### Problem/Context
Two writers can record a bundle for one business at the same moment (an online renewal payment and an operator correction, or two panel entries). Each could pass the overlap check before the other
commits: two overlapping paid periods. Writer and reader are different roles on purpose (PADR-097, M11-06): the provisioning role may insert billing rows but cannot read them; the application role can
read as the tenant but cannot write. So check and write cannot share one transaction without widening a role. M17-11's first fix checked, then wrote, with no lock; review found the race.

### Alternatives
- **Exclusion constraint on bundle dates** (gist, btree_gist). Strongest: the database refuses overlaps everywhere, no exception to the rule. Not chosen: "current" means not void and not replaced by a
  LATER row; a partial index predicate may use only the row's own columns (no subqueries, only immutable functions; PostgreSQL 18 CREATE INDEX). Rows are insert-only, so a replaced row cannot be
  marked; the constraint would refuse a paid renewal over dates a correction moved away from (`test/ops-billing.test.ts` 527-534 proves that must work). Fixing it needs UPDATE on billing rows,
  reversing insert-only. The migration review of M17-11 rejected the draft constraint for this reason.
- **SERIALIZABLE.** Not chosen: the read happens in another role's transaction, so no dependency is seen; it would need SELECT for the provisioning role and 40001 retries in every caller.
- **One transaction with a row lock on `platform.tenant`.** Not chosen: the provisioning role still cannot read bundles (the same nesting or a wider role), and the lock queues bundle writes behind
  lifecycle writes on a busy row.
- **Chosen:** lock, read-only check on the application pool, write. No new grant, insert-only stays, the check runs as the tenant under row security, writers of one business go one at a time across
  processes. Cost: one recorded, fenced exception.

### Reason
The only option that closes the race without giving the provisioning role read access, without updates to insert-only rows, and without a retry loop in every caller. The exception is small: one
helper, one caller enforced by a repo rule, an inner transaction that cannot write and cannot wait longer than the statement timeout.

### Trade-offs
Reviewers must know the one named exception. Each bundle write holds two connections (one per pool) during the check. Correctness depends on every bundle writer taking the lock, fenced by the one
path and the repo rule, not by a database constraint.

### Risks
1. **A wait with no limit on the Node side** (the check waiting for an application-pool connection; node-postgres waits forever by default): **mitigated in M17-23.** The check, its connection
   included, is bounded by the statement timeout; the write then rolls back with `ProvisionerCheckTimeout` and the next write works (`test/provisioner-check-bounded.test.ts` 44, which hangs without
   the change). The database side was already bounded by `idle_in_transaction_session_timeout` (the larger of twice the statement timeout and 10 s).
2. A wait across the Node pool is invisible to PostgreSQL's deadlock detector. No cycle today: application-pool transactions never wait for the bundle lock; the check takes no locks; nested helpers
   throw; and the bound of Risk 1 ends any wait.
3. Lock waits are capped by `statement_timeout` (5 s by default; it counts lock waits). The online renewal retries (PADR-049); the panel shows an error.
4. Key collisions (64-bit `hashtextextended`, a key space shared with the other advisory-lock sites) only cause unrelated waits.
5. `transaction_read_only` stops data changes, `nextval`, row locks and DDL, not session-level side effects such as session advisory locks; the check is fixed billing code under the repo rule.

### Operational Impact
Nothing new to run. Watch for bundle writes failing with `ProvisionerCheckTimeout` or a cancellation (Risks 1, 3). The statement timeout also decides how long a second money writer waits.

### Security/Scalability Impact
Isolation unchanged: the check reads as the tenant under row security on the application role; the write inserts as the tenant under the standard policy on the provisioning role; the tenant id is a
uuid from the caller's context (ops route, command or work item), never from the record. No new grants, no BYPASSRLS, no new policy. Scale: a few bundle writes per business per term; contention only
between writers of one business.

### Future Migration Path
If bundles become updatable or gain a database-kept "current" flag, a partial exclusion constraint replaces lock, check and exception; delete the helper and the repo rule together. Works across
processes sharing the database. A second use needs a new amendment.

### Sources (read 2026-12-27, line numbers refreshed after the M17-23 merge, `01d97ff7`)
Code: `src/platform/db/index.ts` 1-7, 60-75, 111, 128-137, 152, 176, 221-272; `src/platform/tenancy/billing.ts` 37-98; `src/platform/billing/admin.ts` 112-208; `src/platform/billing/online-work.ts`
705-725; `src/platform/config/index.ts` 958; `tools/checks/repo-rules.ts` 102-111. Tests: `test/provisioner-check-bounded.test.ts` 43-44; `test/repo-rules.test.ts` 109-120;
`test/ops-billing.test.ts` 398-534; `test/proofs/a1-tenant-isolation.test.ts` 115-118. Migrations: 000065 135-142; 000001 59-62; 000002 18-19. Decisions: `05f` 29 (PADR-069 point 5), 2998-3096
(PADR-097), 4193-4324 (PADR-102); `AGENTS.md` 64-65; `.claude/rules/data-access.md` 14. PostgreSQL 18 manual: runtime-config-client, explicit-locking, functions-admin, sql-createindex,
sql-createtable, transaction-iso. node-postgres Pool documentation (`connectionTimeoutMillis`, default 0 = no limit).

### Classification
Build for launch: built in M17-11, wait bounded in M17-23.

## 53. Amendment 2 to PADR-023: the founder look also shows customers, leads, messages and appointments, read-only (AMENDMENT of `05f` §49 point 4)

Status: AMENDMENT, **ACCEPTED** by the owner on 2026-12-27. Asked as a multiple-choice question ("What should the founder be able to see when looking inside one business?"); answer "Look shows
customers, read-only" (the recommended option: "Keep the separate, logged, self-closing look, but let it also show customers, leads, messages and appointments, read-only. Every read is logged;
nothing can be changed."). It came from the M17-01 own-words check, where the owner answered "I think it has to allow" (`docs/status/M17-CLOSE.md` section 7). On the owner-decision list
(`docs/status/STAGE17.md`, item 158). Built on the M17 branch (`m17-look-customers`). The rest of §49 and of PADR-023 stands.

### Exact text that changes
- `05f` §49 point 4, first sentence, "The look uses the same platform read-only template as support access." becomes "The look uses its own fixed read-only template: the support template plus the
  view rights of customers, leads, messages and appointments and of what the customer page shows with them (amendment 2, `05f` §53)." The rest of point 4 (no edits, exports, downloads, file
  links, sends or other writes, enforced twice) stays word for word. (Recorded here; the accepted text at §49 is not edited.)
- `05f` §49 "Reason", "the existing read-only template": for the founder look read "a fixed read-only template of its own".
- Code: `src/platform/policy/grants.ts` 141-168 (the two templates) and 192 (the look gets its own); comments in `src/platform/http/auth.ts` 735-737 and `src/platform/ops/founder-look.ts` 5-7.
- Unchanged: support access keeps the support template (`OPERATOR_SUPPORT_PERMISSIONS`, `grants.ts` 141, M10-02), which the business approves and which holds no customer right; owner decision b of
  M10-02 (an operator never reads health data or clinical records); operators never hold `retention_hold.view`; the snapshot in `docs/knowledge/` (owner refresh only).

### Decision
1. **What a look reads.** A founder look's session gets the fixed list `FOUNDER_LOOK_PERMISSIONS` (`src/platform/policy/grants.ts` 159-167), tenant-wide in the one business: the support template
   (`changes.view`, `locations.view`, `referral_report.view`, `reports.view`, `workflows.view`) plus `contacts.view` and `companies.view` (customers), `inquiries.view` (leads),
   `conversations.view` (messages), `bookings.view` and `scheduling.view` (appointments and the calendar's set-up), `tasks.view` (the tasks on the customer page). Only `view` codes, a literal list
   changed only on review.
2. **Through the one enforcement point.** The list is applied by `loadGrants` (`grants.ts` 175-192), the one place that turns rights into answers, for the look actor the `/v1` pipeline builds from
   the look row (`src/platform/http/auth.ts` 737). Every module asks its usual question (`has`, `locations`); nothing else knows about looks.
3. **Field rules of a role without a tier right.** The list holds no `sensitive_data.view`, `health_data.view` or `clinical_record.view`: every field the business classifies sensitive or health is
   left out of the answer, as for a staff role without those rights (`src/platform/policy/fields.ts` 27-43). Message bodies are health data (`src/modules/conversation/routes.ts` 87-93): a look sees
   the conversations and each message's direction, time and delivery state, never its text. A held customer stays unknown (no `retention_hold.view`). No `revenue.view` (Q-018), no deals.
   Confirmed by the owner on 2026-12-28 (multiple choice, "Keep message text hidden", the recommended option): message text stays hidden in a look.
4. **Still read only, still hidden, still logged first.** Nothing else changes: the one-time hand-off; the read-only database transaction (`auth.ts` 686); every write, export and download refused
   before and after authentication whatever a template holds (`operatorMayCall` 213, the onRequest guard 226, the onSend guard 246, export reads 199); each read written FIRST to
   `platform.operator_look_read` with its route and record ids, and refused when that row cannot be written; the look ends by itself or when an owner ends it, and at the next request when its
   owner is demoted or disabled; nothing in the business's audit, member list or notices (§49 point 6).
5. **Support access unchanged.** Support access is asked for set-up questions and approved by the business on its own grant screen, with the support template the business sees and approves
   (escalation check, `src/platform/http/routes/operator-access.ts` 216-225). It gets no customer rights from this amendment.

### Problem/Context
§49 point 4 gave the look "the same platform read-only template as support access". That template holds no customer right (M10-02: module codes deliberately left out), so a founder in a look saw the
set-up and reports but no customer, lead, message or appointment (`docs/status/M17-CLOSE.md` section 5, as built). The founders want the look to understand a complaint or how a business uses the
product; that needs the records. The owner's security warning of §49 already assumed it ("someone can read every business's customers and messages").

### Alternatives
- **Let the console login reach the CRM directly** (the ops session accepted on `/v1`). Simplest for the founder. Rejected: a stolen or forgotten console session would reach every business's
  customers with no new code, reason, ticket, time limit or per-read log; the business always comes from the session on `/v1`, and an ops session belongs to no business (PADR-102 point 11).
- **Keep the look without customers** (as built). Smallest reach. Rejected by the owner on 2026-12-27.
- **Give the look the business's own roles or a full staff template** (writes refused at the enforcement point). Rejected: wider than asked (deals, revenue, members, integrations) and it would
  depend on each business's role set-up.
- **Also show message text and health fields.** Rejected: owner decision b of M10-02 (operators never read health data); a body read writes the business's audit, which a look must not do.
- **Chosen:** a fixed read-only look template with the view rights of the four screens the owner named and what the customer page shows with them.

### Reason
It gives the founders the records they asked for with no new path: the same look (code again, reason, ticket, ends by itself, log first, hidden), one more literal list at the one enforcement point,
and the field rules every staff role already has.

### Trade-offs
- A look now reads customer names and contact points: what a stolen founder account can read unseen grows from set-up data to customer data (the warning of §49 now applies in full).
- Message text, sensitive and health fields stay hidden, so a founder may still need the business (or an approved support access with the business's staff) to see a message's words.
- Two operator templates to keep apart: support (approved by the business) and look (owners only).
- The CRM's screens still show their edit buttons in a look (the browser has no permission source yet, owner decision 2026-11-10); the banner says "read only" and every write answers "This is a
  read-only view. Nothing can be changed from here."

### Risks
- **A stolen founder account reads every business's customers unseen.** Mitigations unchanged from §49: the app code at sign-in and again at each start, reason and ticket, 2 hours by default (8 at
  most), read only, the per-read log nobody can change, the optional address limit. No alert to other owners (declined by the owner).
- **A read handler that writes** (a "last seen" row, an audit line): the read-only transaction refuses it and the read answers 403 `operator_read_only`, so nothing is written; the proof's sweep of
  every read fails on such a route (`test/proofs/m17-operator-view-read-only.test.ts` 253).
- **A new module's `.view` code** reaches a look only by being added to the list on review.

### Operational Impact
Owners review the look entries of the activity log and the read log as before; the read log now names customer, lead, conversation and booking ids (opaque ids, never contents). The runbook for a
stolen owner account is unchanged (disable, end its sessions, read its look entries and reads).

### Security/Scalability Impact
Tenant isolation unchanged: the look reads through `withTenant` of the one business under row level security; another business's record answers 404 like an unknown one
(`test/proofs/m17-ops-no-tenant-data.test.ts` 217). Tests: a look reads the contacts, leads, conversations, messages (without text) and bookings of that business, each with its read-log row
first; a support view is still refused customers and messages (403 `forbidden`, `test/proofs/m17-operator-view-read-only.test.ts`); it is refused every write and export (403 `operator_read_only`); the console cookie still gets on `/v1` exactly what no cookie gets; a demoted owner's look is refused at its next request
(`test/ops-view-ends-with-role.test.ts` 93). No new table, grant, route or migration. No scaling effect.

### Future Migration Path
Deals or another module join the look by adding one `.view` code to the list, on review. If the owner later wants message text in a look, it needs its own amendment of owner decision b and a
look-side record of body reads in our log (never the business's audit). Hiding edit buttons in a look comes with the browser's permission source.

### Sources (read 2026-12-27)
Code: `src/platform/policy/grants.ts` 1-15, 130-192; `src/platform/policy/fields.ts` 27-43; `src/platform/http/auth.ts` 195-268, 655-760; `src/modules/conversation/routes.ts` 87-93, 812-860;
`src/platform/http/routes/operator-access.ts` 216-225; `src/platform/ops/founder-look.ts` 1-12. Tests: `test/proofs/m17-ops-no-tenant-data.test.ts` 217-349;
`test/proofs/m17-operator-view-read-only.test.ts` 193-272; `test/ops-view-ends-with-role.test.ts` 93-109. Decisions: `05f` §48 (PADR-102 point 11), §49 (amendment 1 to PADR-023); `05b` 128-136
(PADR-023); M10-02 owner decision b. Owner answers of 2026-12-27 (M17-01 own-words check and the follow-up question).

### Classification
Build for launch: built on the M17 branch before release/M17.

## 54. PADR-104 — The starter: Magnum's own first use runs on one server in one AWS account and one region, with the same images, roles and code as the full design; each part moves to PADR-055 D on a measured trigger (AMENDMENT of PADR-055 A, D, F and G, PADR-058 A, B and E, and `05e` §4 row 041 and §5)

Status: AMENDMENT, **ACCEPTED in substance** by the owner on 2026-12-30. The owner chose the lean start for the internal stage in chat. When Mumbai had no t4g.small or t4g.medium capacity in any zone that day, the owner chose the server too (multiple choice, "m6g.medium, $18.50 (Recommended)"). Wording written by the decision recorder on 2026-12-30 and not shown to the owner; on the owner-decision list (`docs/status/STAGE17.md`, item 159). Built and applied in M15-S1 (`infra/envs/starter`, branch `m15-starter-infra`). Holds only for the starter: PADR-055, PADR-058 and PADR-060 stay the full design and govern every step out of it. Refines PADR-050 (static egress address) and PADR-070 §1 (same origin). Nothing under `src/` changes.

### Exact text that changes
Each accepted text is quoted here and is not edited. "For the starter" means the environment in `infra/envs/starter` until the trigger named in Decision 6 moves that part.
- PADR-055 A (Part 2 line 285), "Backend API: at least 2 copies across availability zones": for the starter, one copy on one server (`CRM_API_COPIES=1`). Trigger 3.
- PADR-055 D, Target A (Part 2 lines 311-317; `05e` §2.5; Part 2 line 756):
  - "ECS on Fargate in private subnets across 3 availability zones; Application Load Balancer" becomes, for the starter, "ECS on one EC2 server in a public subnet (ports 80 and 443 only), HTTPS ended on that server by the `edge` container (Caddy, Let's Encrypt) with the same routing as the load balancer". TLS still ends in Mumbai. No global edge, as before.
  - "AWS WAF on the ALB from launch": none in the starter. Trigger 4.
  - "RDS for PostgreSQL 18, Multi-AZ DB instance … Launch size db.t4g.medium": for the starter, one zone, db.t4g.micro. Triggers 1 and 5.
  - "Cross-Region automated backup replication to ap-south-2 from day one": none in the starter. Trigger 1.
  - "Secrets Manager (replicated to ap-south-2), KMS (multi-Region key …) … ECR with replication": for the starter, no replicas, one customer key in ap-south-1.
  - "one NAT gateway with a static Elastic IP (gives the PADR-050 static egress IP)": no NAT. The server's Elastic IP is the static address, in and out.
  - "Accounts: production, non-production and backup" (as amended at Part 2 line 756): one account for the starter, an AWS "project" account whose AWS-managed policies allow one Region.
- PADR-055 F (Part 2 lines 339-340):
  - "Deploys: rolling, with at least 2 API copies": for the starter, each program stops and then starts again, a pause of about 10 to 30 seconds. Expand/contract migrations and rollback by the previous image stay.
  - "Rate limiting: per-IP at the edge (AWS WAF rate rule …)": none at the edge in the starter. The API's per-tenant and per-client limits (PADR-022) and the sign-in attempt limits stay.
- PADR-055 G and PADR-058 A (Part 2 lines 347-348 and 609-613): the starter has the targets in Decision 5, not the "≤ 5 minutes" zone row, the Hyderabad row or the account-compromise row.
- PADR-058 B (Part 2 lines 620-622), the separate backup account with Vault Lock in Hyderabad and the daily AWS Backup copy: none in the starter. Trigger 1.
- PADR-058 E (Part 2 lines 641-642), the quarterly zone failover drill and the twice-yearly Hyderabad drill: for the starter, a quarterly point-in-time restore of the database to a separate instance in another zone. The Hyderabad drill waits for trigger 1.
- `05e` §4 row 041 (line 119), "KMS and Secrets Manager in ap-south-1, replicated to ap-south-2 … AWS-managed keys at launch": for the starter, one customer-managed key in ap-south-1 with rotation on, and no replicas.
- `05e` §5, PADR-060 (line 132), "ap-south-2 (Hyderabad) recovery": for the starter, no recovery copy yet. The footprint rule (line 133) still holds: everything stays in ap-south-1.
- `AGENTS.md` line 10, "recovery in Hyderabad (ap-south-2)", reads with "(after PADR-104 trigger 1; the starter has no recovery copy)". Lines 27-28: the next number becomes **PADR-105**.
- Repository text brought in line in the same branch: `infra/README.md` (the starter's server is `m6g.medium`, `t4g.small` when AWS has room) and `infra/modules/database/variables.tf` ("Always true in production unless `single_zone_accepted` (PADR-104)").
- Unchanged:
  - PADR-003/019/020 and every isolation rule;
  - PADR-024/060 footprint;
  - PADR-025 expand/contract;
  - PADR-049 pools (one worker process for pools a-d, as in `infra/modules/services`);
  - PADR-050 egress filter in the application;
  - PADR-058 C (35 days);
  - PADR-070 (same origin, no third-party requests);
  - PADR-094 (staff mail over SMTP through SES);
  - the images, task definitions, roles and secret handling of `infra/modules/services`.

### Conflicts checked (2026-12-30)
- **PADR-055 A, D, F, G; PADR-058 A, B, E; `05e` row 041; PADR-060 recovery:** in conflict for the starter, changed above.
- **The database module's production rule** (`infra/modules/database/main.tf`): it refuses production without Multi-AZ unless `single_zone_accepted`. This record is the owner decision that flag asks for (`infra/envs/starter/data.tf`). Only the starter sets it.
- **PADR-024 / PADR-060 footprint:** no conflict. Database, backups, files, logs, images and the server are all in ap-south-1. The only outside requests are Let's Encrypt (certificates; no customer data) and the alarm e-mails. The Route 53 zone is a global DNS service, as in the full design.
- **PADR-055 D "no global edge in front of the API":** no conflict. Cloudflare Pages / Vercel for the web app were rejected (Alternatives).
- **PADR-070 §1 and §8 (same origin, every request to the app's own origin):** no conflict. The web app is still its own static deployment unit (the `web` container, nginx), served on the API's origin by the edge, as the load balancer's path routing does in the full design.
- **PADR-050 static egress:** kept. The server's Elastic IP replaces the NAT's.
- **PADR-059 paging:** reduced to e-mail alarms (Decision 4). Route 53 health checks were not used: their metrics exist only in US East (N. Virginia), and the account allows us-east-1 only for a fixed list of AWS-defined actions.
- **§51 point 7 (`/ops-hooks/razorpay`, `/ops-hooks/stripe` on the public API address):** found unmet by both edges while recording (they sent only `/v1/*`, `/webhooks/*` and `GET /oauth/google/callback` to the API). Fixed in the same branch: the Caddyfile and `infra/modules/edge` (`api_paths`, with its test) now send `/ops-hooks/*` to the API.

### Decision
1. **What runs.**
   - The account and place: one AWS account, Region ap-south-1 only.
   - The server: ECS on one EC2 server, `m6g.medium` (ARM Graviton, 1 vCPU, 4 GiB, plus 2 GiB swap). The owner chose it on 2026-12-30 because no Mumbai zone had t4g.small or t4g.medium capacity; t4g.small (about $8 a month) stays the cheaper target when AWS has room.
   - The programs: four services with one copy each, `edge`, `api`, `worker` (pools a-d in one process) and `web`, on the bridge network with fixed host ports. `migrate`, `ops` and `bootstrap` are started by a person only.
   - Images by digest only, from immutable ECR repositories, scanned before every push (no fixable high or critical finding).
2. **Same programs, same rights as the full design.**
   - Every task has its own execution role (its image, its log, its secrets) and its own task role, with the statements of `infra/modules/services`. The API and the worker never get the owner's or the identity remover's password (`infra/envs/starter/tests/environment.tftest.hcl`).
   - Root filesystems are read-only, all Linux capabilities are dropped and privileged containers are off.
   - The server's own role is only an ECS host, Session Manager, and a heartbeat metric in one namespace. IMDSv2 is required with hop limit 1, so a container cannot read the server's role.
   - No SSH and no open port but 80 (Let's Encrypt check and redirect only) and 443. People reach the server and the database tunnel through Session Manager with an AWS sign-in.
3. **The edge.**
   - Caddy (`tools/images/edge.Dockerfile`, `tools/images/Caddyfile`) gets certificates from Let's Encrypt for the CRM name and the console name. The certificates live on the server's disk (`/var/lib/crm-caddy`), and a CAA record allows only Let's Encrypt.
   - Routing is that of the full design's load balancer: `/v1/*`, `/webhooks/*`, `/ops-hooks/*` and `GET /oauth/google/callback` go to the API; everything else goes to the web app; `/livez` and `/readyz` answer 404 from outside. No access log, and Caddy's own error log keeps neither the address with its query string nor headers nor client addresses (a sign-in code can stand in a query string).
   - The operator console (M17) is on its own host name (`CRM_OPS_HOST`). `/ops/v1/*` goes to the API; the console's files are served by the edge with their own strict headers.
   - HTTP/1.1 and HTTP/2 only (UDP 443 is closed).
4. **Database, keys, watching.**
   - RDS for PostgreSQL 18, `db.t4g.micro`, one zone (`multi_az = false`, `single_zone_accepted = true`). Encrypted with our key; no public address; reachable only from the server's security group; no route out.
   - 35 days of automated backups. Deletion protection, a final snapshot, forced TLS (`rds.force_ssl`), and logs with no statement text or values.
   - The master password is made, stored and rotated by RDS; the programs never use the master user, and its login raises an alarm.
   - One customer-managed KMS key, with rotation, for the database, its snapshots, secrets, files, images, logs and the alarm topic. It can be used only through those services.
   - No NAT, ALB, WAF, backup account or cross-Region copy.
   - Alarms go by e-mail: the server's hardware check (AWS recovers it) and system check (reboot); server CPU; database CPU, credits, memory and disk; a master-user login; a per-minute heartbeat from the server (API ready and the page over HTTPS), where a missing beat counts as a failure.
5. **Recovery targets of the starter** (none of them measured yet; first measured in the first drill):

   | Failure | Response | Data lost | Back in |
   |---|---|---|---|
   | Server hardware fault | EC2 automatic recovery (same disk, same address) | none (data is in RDS and S3) | minutes |
   | Server lost, or its zone down | new server in another zone (`server_zone`); certificates fetched again | none | about an hour (target) |
   | Database's zone down | point-in-time restore to another zone; point `CRM_DB_HOST` at it; apply | about 5 minutes | hours |
   | A mistake damages one business's data | PADR-021 single-tenant restore from point-in-time backups | any point in 35 days | hours |
   | Region lost, or account compromised and backups deleted | **no recovery path**: no copy outside this account and region | possibly everything | not defined |

6. **Triggers that move each part to the full design.** They are measured continuously and reviewed monthly with PADR-055 E. Each is the owner's step; the code needs no change.
   1. **Data → Multi-AZ, cross-Region backup copy to Hyderabad, backup account with its vault (PADR-055 D, PADR-058 B).** The first of: a second business keeps real data in the CRM; any business signs a paid contract; personal data of customers of any business other than Magnum enters; one outage of the CRM lasts longer than 4 hours. Done before that business's first real record. Multi-AZ is one value (`multi_az = true`). The Hyderabad copies need an account that allows ap-south-2 (Future Migration Path).
   2. **Server size.** The alarm `server-cpu` (average above 70% for an hour) fires twice in a week, or swap use stays above 512 MiB for 15 minutes, or a task is stopped for lack of memory. Then the next size (`m6g.large`); if that also reaches a trigger, Fargate behind an ALB. Swap use is not reported yet: the heartbeat script should report it.
   3. **Deploys without a pause.** Any business or contract needs them, or more than two deploys a week fall inside a business's working hours. Then two API copies, Fargate behind an ALB, rolling deploys (PADR-055 F).
   4. **WAF.** Before self-serve sign-up opens (`CRM_SIGNUP_DAILY_CAP` above 0), before an outside party gets a public-API client, or on measured attack traffic. Then AWS WAF with the managed core rules and a per-IP rate rule, on the trigger 3 load balancer.
   5. **Database size.** PADR-055 E's database triggers, unchanged; the alarms `database-cpu`, `database-credits`, `database-memory` and `database-disk` watch them. Next class: db.t4g.small, then db.t4g.medium.

### Five layers
- Core platform capability: none changes. The images, the one-path helpers, row-level security and the code under `src/` are unchanged.
- Tenant configuration, domain logic, reusable platform capability, vertical module: none touched.
- Where the choices live: deployment values in Terraform (`instance_type`, `database_instance_class`, `multi_az`, `single_zone_accepted`, `server_zone`, `image_digests`), never tenant settings.
- Not dynamic on purpose: the edge's routing table is code (`Caddyfile`), kept equal to the load balancer's rules.

### Problem/Context
Magnum, the owner's own business, uses the CRM first; other businesses come later. The full design (PADR-055 D) costs about $220 or more a month per environment for its fixed parts. Its zone and region protections guard businesses and data that are not there yet.

The account the owner chose is an AWS "project" whose AWS-managed policies allow one Region. So the Hyderabad copies of PADR-055 D and PADR-058 B cannot be made in it.

On 2026-12-30 Mumbai had no t4g.small or t4g.medium capacity in any zone. The owner chose m6g.medium.

### Alternatives
- **The full PADR-055 D now.** Strongest case: no second move later, zone and region loss covered from day one, every proof of list (b) can run. Not chosen: about four times the cost for one business's own data, and its Hyderabad part cannot be built in this account.
- **Fargate behind an ALB in one account and one Region, without NAT, WAF or Hyderabad.** Strongest case: the same compute as the full design, rolling deploys, no server to patch. Not chosen: the ALB and two copies add a fixed monthly cost and buy little before trigger 3. It stays the next step.
- **Fargate tasks with public addresses and no load balancer.** Strongest case: no server. Not chosen: a task's address changes on every start, so there is no fixed address for DNS or for platforms' allow-lists (PADR-050), and certificates would have no place to stay.
- **A plain VM with Docker Compose, or Lightsail.** Strongest case: the simplest to run. Not chosen: every container would share the server's role, and the per-task roles, secrets injection and task definitions would differ from the full design. The step to Fargate would then change what the programs are, not only where they run.
- **The web app on Cloudflare Pages or Vercel.** Strongest case: free static hosting and a global CDN, which PADR-055 D allows for static files. Not chosen: a split origin needs CORS and code changes, and breaks PADR-070 §8's same-origin request test. Putting the API behind such an edge conflicts with PADR-055 D and PADR-024. Vercel's Hobby plan allows only personal or non-commercial use.
- **t4g.small (about $8 a month).** Strongest case: cheapest. Not chosen that day: no capacity in any Mumbai zone. It stays the target when AWS has room and memory allows.
- **A server in Hyderabad.** Asked by the owner when Mumbai had no capacity. Not possible: the account allows Mumbai only, and the server must sit next to the database, which has no public address.
- **Hyderabad copies from a second, standard AWS account now.** Strongest case: closes the region-loss risk. Not chosen now: a second account to set up and pay for, and whether a project account can send copies to it is untested.

### Reason
The cheapest set-up that keeps every rule about data and rights: same images, task definitions, per-task roles, secrets, migrations and isolation, with data only in ap-south-1. Each missing part is one value or one module away, and is moved by a trigger the owner can measure.

### Trade-offs
- One server and one zone: availability is lower than the full design's.
- A pause of 10 to 30 seconds on every deploy.
- No edge rate limit or WAF.
- Certificates to keep on a disk.
- One key for everything: one key policy guards all data.
- A second move later (to Fargate, ALB and Multi-AZ) that must be planned and rehearsed.

### Risks
1. **One server and one zone.** A zone outage stops the CRM. The database comes back by a point-in-time restore into another zone (about 5 minutes of data lost, hours to restore) and the server by a new one in another zone. Neither has been rehearsed. Trigger 1 and the quarterly drill.
2. **No copy outside Mumbai or outside this account.** Losing the Region, or a compromised account that removes deletion protection and deletes the backups, loses the CRM's data. This is the largest risk of the starter. Trigger 1.
3. **Every deploy pauses the CRM** for 10 to 30 seconds (one copy, fixed ports). A failing version rolls back by itself (circuit breaker). Webhooks that arrive in the pause are retried by their senders; nothing in the queue is lost (PADR-049).
4. **No WAF or per-IP limit at the edge.** Floods reach the API, which still has its tenant, client and sign-in limits. Sign-up stays closed (`CRM_SIGNUP_DAILY_CAP=0`). Trigger 4.
5. **A long-lived SMTP access key** (SES SMTP needs a key-based password, PADR-094). It can only send, only as the one sender. It is kept in Secrets Manager and rotated by hand. The same is true in the full design.
6. **Certificates on the server's disk.** They are lost when the server is replaced and fetched again. Let's Encrypt allows 5 certificates for the same set of names every 7 days and 5 failed validations per name per hour. Repeated replacements, or a DNS mistake, can lock the names out for days. Renewals are exempt from the per-domain limit.
7. **Memory on a 4 GiB server.** A migration or an operator task runs beside the four programs, with swap as the margin. No host memory metric exists yet (trigger 2).
8. **Watching is e-mail only.** An alarm read late means a longer outage. AWS sends no paging call. SES is in its sandbox for this account until production access is granted (M15-S1).

### Operational Impact
- A deploy: new digests in `image_digests`, then `terraform apply`. A secret change: the value, then a new `secrets_revision`, then apply (the services start again).
- A server replacement: `server_zone`, then apply; the certificates come back by themselves.
- Runbooks to write or adapt: point-in-time restore into another zone and pointing the programs at it; new server in another zone; SMTP key rotation; moving to trigger 1 and trigger 3.
- Quarterly: a restore drill of the database to a separate instance, with the times recorded (Decision 5). Monthly: read the triggers. Before a second business: trigger 1's account question answered.
- Cost per month (ap-south-1, on-demand, about $50 in all):

  | Item | Monthly | Checked |
  |---|---|---|
  | m6g.medium | $18.47 | AWS price list, 2026-12-30 ($0.0253 an hour) |
  | db.t4g.micro single-AZ | about $15.33 | not re-read here |
  | Public IPv4 address | $3.65 | verified, $0.005 an hour |
  | Storage, KMS, Secrets Manager, Route 53, alarms | the rest | not itemised |

  The full design costs about $220 or more per environment (unverified; PADR-055 H estimated $400-450 for a one-clinic production set-up in 2026-10).

### Security/Scalability Impact
- Isolation is unchanged: the same roles, row-level security, grants and per-task AWS rights.
- What the starter adds: containers cannot reach the server's role (IMDSv2, one hop); nothing is open but 80 and 443; the database has no route in or out except from the server. Against it: one key and one account mean one compromised administrator reaches everything, with no separate backup account to fall back on (Risk 2).
- CloudTrail is not set up by the starter's code; whether the project account keeps a trail by default is unverified. To check before the first business data beyond Magnum's.
- Scale: vertical only, on one server and one database, until triggers 2, 3 and 5.

### Future Migration Path
- **Fargate.** The same task definitions move to Fargate behind the ALB of `infra/modules/edge` (with WAF). Only where they run changes; the database stays where it is.
- **Multi-AZ** is one value.
- **Hyderabad copies.** They need an account that allows ap-south-2. AWS's page on project accounts (read 2026-12-30) shows the same Region rule after advanced features are switched on, so a standard AWS account is the likely way. It would also hold the PADR-058 B backup vault. Whether a project account can send backup copies to it is unverified; test it first. A cross-Region read replica (PADR-055 D, on its own trigger) needs RDS to stop managing the master password first: RDS cannot make a read replica of an instance whose master password it manages. Cross-Region automated backups are a separate feature and not affected.
- **Back to t4g.small** when AWS has room and memory allows.
- **Move to the full design** when trigger 1 fires: by snapshot restore into the new account, or in place if the account is kept.

### Sources (read 2026-12-30)
- Code: `infra/envs/starter` (`main.tf`, `compute.tf`, `data.tf`, `tasks.tf`, `alarms.tf`, `variables.tf`, `host/user-data.sh.tftpl`, `tests/environment.tftest.hcl`); `infra/modules/database`; `infra/modules/edge`; `infra/modules/services`; `infra/modules/mail`; `infra/README.md`, "The starter"; `tools/images/edge.Dockerfile`, `tools/images/Caddyfile`; `src/platform/http/routes/payment-hooks.ts`.
- Decisions: Part 2 PADR-055 (275-405), PADR-058 (599-668), 753-757; `05e` 41-42, 119, 126-139; `05f` §3 (PADR-070), §51 (point 7); `AGENTS.md` 10, 27-28.
- Status: `docs/build/TASKS-M15.md`, M15-S1; `docs/status/STAGE17.md`.
- Vendors: AWS VPC pricing (public IPv4 $0.005 an hour), https://aws.amazon.com/vpc/pricing/; Route 53 health-check metrics only in US East (N. Virginia), https://docs.aws.amazon.com/Route53/latest/DeveloperGuide/monitoring-health-checks.html; AWS managed policies for project accounts (the Region rule), https://docs.aws.amazon.com/accounts/latest/reference/scps-and-rcps-for-projects.html; RDS and Secrets Manager (no read replica with a managed master password), https://docs.aws.amazon.com/AmazonRDS/latest/UserGuide/rds-secrets-manager.html; Let's Encrypt rate limits, https://letsencrypt.org/docs/rate-limits/; Vercel terms §4 (Hobby is personal or non-commercial only), https://vercel.com/legal/terms; AWS price list API for EC2 in Asia Pacific (Mumbai), read 2026-12-30.

### Classification
- Build for launch: the starter as applied on 2026-12-30; the quarterly restore drill; a swap metric in the heartbeat (trigger 2).
- Design the seam now: Multi-AZ (one value); Fargate and ALB with the same task definitions; the account that allows Hyderabad, and the cross-Region copy and backup vault in it.
- Not needed until measurements justify: WAF (trigger 4), a larger server or database (triggers 2 and 5), a second API copy (trigger 3).

## 55. PADR-105 — WhatsApp tracking for websites: the script finds WhatsApp links by itself, or reads the visitor id the website already has; a chat joins the newest visit recorded before it (AMENDMENT of PADR-101 and its amendment 7, `05f` §36 and §44; changes M16-04 and M16-06)

Status: **ACCEPTED by the owner on 2026-12-30** (the plan: "Yes, build it"; the five questions answered by multiple choice, each "Recommended"; `docs/build/TASKS-M15.md`, M15-S7). Decision 11 was asked for by the owner the same day. The direction "general setting, privacy-safe" was accepted by the owner on 2026-12-30 (multiple choice, "Recommended"); the owner widened it the same day to a feature for every website (kinds A, B, C). The option "send the visit when the page is hidden or closed" was put to the owner and rejected. On the owner-decision list (`docs/status/STAGE17.md`, item 160).

### Exact text that changes
- §44 point 1, "The visitor's browser makes a code of 10 signs when the button is tapped": a "button" is now a link marked `data-crm-whatsapp` (mode `marked`, the default, unchanged) or, in mode `auto`, any WhatsApp link with a phone number and any `window.open` of one. The code, its format and its place stay.
- §44 point 2, "A message takes a code once": a message takes a code, or a website visitor id (mode `site_id`), once. For an id it takes the newest visit recorded before the message was sent and removes every visit of that id up to then.
- The runbook rule "nothing about a visitor reaches our server before a form is sent or a WhatsApp tap" is unchanged; in mode `site_id` the "tap" is a click on a WhatsApp link of the business.

### Decision
1. A website has one WhatsApp mode: `marked` (today), `auto` (kind A: the script finds WhatsApp links itself and adds `Ref: XXXXX-XXXXX` as the last line) or `site_id` (kind B: the script reads the visitor id the website already has and changes no link and no text). The JS API (kind C) works in every mode.
2. Only links with a phone number are touched, and only the business's numbers when it lists them: a share link or another number never changes.
3. In mode `site_id` the place of the id is set per website: a `localStorage` or `sessionStorage` key, a cookie name, or a page variable (a string, or a function with no arguments). The id must fully match the website's pattern.
4. The pattern is written in a small safe language (plain signs, `\b`, `\d`, `\w`, sets without negation, counts up to 64, no groups, alternation, `*`, `+`, look-arounds or back references; two counted parts separated by a sign neither matches; at most 200 characters, 8 counted parts), with named presets. One server function checks and compiles it.
5. The server keeps a keyed HMAC-SHA-256 of (website, id), under the tenant's erasure key (corrected 2026-12-31 to match the code; the text said SHA-256), and the cleaned visit for at most 7 days in `inbound.whatsapp_site_visit`, up to 3 visits per id; never the raw id there. Same public route, admission and limits as a code.
6. The inbox looks for codes first (last line, first line, anywhere), then ids (start, end, anywhere), at most 3 of each, in the first 4,096 characters. A match joins the newest visit recorded before the message (2 minutes' grace), within 7 days, through the one join path of §44.
7. The matched code or id is shown on the chat and the lead (`site_visitor_id`, `whatsapp_ref` on the identifier rows), under the visibility of the ad data, erased with the person.
8. `getVisit()` carries `site_visitor_id` and `whatsapp_ref`, so a form lead stores them too.
9. Nothing is sent for a visitor who does not click WhatsApp or send a form; the id may be read at page hide only into the browser's own record. Consent works exactly as for taps. The script writes nothing to the console.
10. A new chat makes a lead (owner, 2026-12-30): a switch on the WhatsApp page, on by default. A chat from a number with no open lead makes one, with the matched source or "WhatsApp – source unknown"; a number with an open lead gets the chat linked to it. No match never drops a chat.
11. New or returning (owner-requested 2026-12-30): each lead from a chat or a form is labelled when it is made, inside the tenant only: "Returning: known number" when the phone already belonged to a Contact (the existing phone matching), else "Returning: same website visitor" when its visitor id was seen on an earlier lead or chat (a hint linking to that lead, never a merge), else "New". Stored on the lead's identifier row and erased with it.
12. A form lead and a chat with the same visitor id are never joined automatically: the hint of decision 11 is all (owner, 2026-12-30). Kind B never changes any link, marked links included, and may call a page function once, without arguments (owner, 2026-12-30).

### Five layers
- Core platform capability: the safe pattern language, the fingerprint store and the join (`src/platform/inbound`).
- Tenant configuration: the mode, numbers, id place and pattern per website.
- Domain logic: the lead's and the chat's identifiers (inquiry, conversation modules).
- Reusable platform capability: the script and its JS API.
- Vertical module: none. Nothing here is for one industry or one tracker.

### Problem/Context
Most websites have no tracking of their own and no developer to mark links: `data-crm-whatsapp` reaches few of them. Some (the first customer's) already run another tracker that puts its own visitor id at the start of every WhatsApp message and must not change. Both lose the campaign of every WhatsApp chat today.

### Alternatives
1. Send the visit when the page is hidden or closed, so a chat can be joined even without a click we saw. **Rejected by the owner (2026-12-30):** it sends data about every visitor, also those who never write, against the rule that nothing leaves the browser before a form or a WhatsApp click.
2. A setting hard-wired to the first customer's tracker (one key, one pattern). Rejected: the product is one CRM for every business (owner, 2026-12-23), and the key differs per website.
3. Any regular expression, run with a time limit or with RE2. Rejected: Node has no regex time limit; RE2 is a native dependency for one field; a restricted language takes the real patterns.
4. Keep the raw id in the store. Rejected: anybody can feed the public route; a fingerprint is enough to join.
5. Keep only the latest visit per id. Rejected: a second click after the message, before the worker runs, would replace the visit the message belongs to.
6. A new shorter code for kind A. Rejected: a second format to find, less guessing safety, and cached v1.js copies already use `Ref:`.
7. **Chosen:** as above.

### Reason
It covers websites with no code, websites with their own tracker and developers, with one setting, one route and one join, and keeps the privacy rule of M16.

### Trade-offs
- Kind B joins by browser, not by click: two people sharing one browser share a visit (true of the script already).
- A page that opens WhatsApp by setting `location.href` is not seen without `crmTracking.whatsapp(url)`.
- The id in the message is controlled by the other tracker: if it changes its format, the business changes the pattern.
- The safe pattern language refuses some regular expressions a developer may want; presets and the test box show what works.

### Risks
- Wrapping `window.open` could clash with a page that wraps it too; any fault calls the original, and only WhatsApp addresses are changed.
- An id read from a page variable runs page code inside our click handler; it is called once, without arguments, in try/catch.
- Invented visits on the public route change a marketing label, never access or consent (as §44). Ids of the other tracker are not secret; a guessed id joins at most a visit of that website within 7 days, never another business's (the fingerprint has the website, the read runs under RLS).
- Delivery from a phone that switches to WhatsApp is still unproven on real devices (§44, runbook section 5).

### Operational Impact
- One migration (schema 108, expand only); the new reads fall back on schema 107, so `SUPPORTED_SCHEMA` min stays 107.
- The existing purge work kind also deletes expired id visits. Log lines keep fixed codes and ids only.
- Release the workers before the API, as for §44.

### Security/Scalability Impact
- No code, id, fingerprint, visit or message text in logs, metrics, traces, the change feed, webhooks, events, work items, audit data or addresses; nothing in the browser console.
- The pattern cannot backtrack badly (decision 4) and reads at most 4,096 characters; each website in `site_id` mode costs one compiled pattern per message (compiled for each message, not cached: corrected 2026-12-31 to match the code).
- The same limits as taps per source and website; at most 3 visits per id.

### Future Migration Path
- More presets as trackers are met. A `v2.js` only if a change could break pages.
- If phones turn out to drop the background request, a `sendBeacon` fallback (same body, same route).
- Joining a form lead and a chat with the same id to one Contact stays a staff decision (a hint on both, follow-up).

### Sources (read 2026-12-30)
- Code: `apps/web/public/t/v1.js`; `src/platform/inbound/whatsapp-taps.ts`, `tap-purge.ts`, `process.ts`, `visit-envelope.ts`, `websites.ts`; `src/modules/integration/whatsapp-tap-route.ts`, `website-public-route.ts`; `src/modules/conversation/commands.ts` (`joinConversationVisit`, erasure); `src/modules/inquiry/commands.ts` (erasure); `src/app/inbound-identity.ts`; migrations 000085, 000090.
- Decisions: §36 (PADR-101), §44 (amendment 7); PADR-014/028 (identity never guessed); PADR-003/019/020.
- Guide: `docs/runbooks/website-tracking.md`. Plan: `docs/build/TASKS-M15.md`, M15-S7.

### Classification
- Build for launch: modes `auto` and `site_id`, the page, the inbox match, the id on the lead.
- Design the seam now: the presets list.
- Not needed until measurements justify: `sendBeacon` fallback; automatic joining of a form lead and a chat.

### Amendments (2026-12-31)
Status: amendments A and B were **answered by the owner on 2026-12-31** (multiple choice, each "Recommended"); C to E follow the review of the
same day and change no product choice. On the owner-decision list (`docs/status/STAGE17.md`, item 160).

- **A. When a chat makes a lead (decision 10, owner).** A message makes a lead when its conversation names no OPEN lead, not only the first
  message of a new thread. A person whose leads are all closed (won or lost) gets a new lead, labelled "Returning: known number"; a person
  with an open lead gets the chat linked to it. One lead per conversation turn, never one per message: a conversation that already names an
  open lead makes nothing more. Never for STOP or START, a quick-reply tap, a redelivery, or while the business is suspended (PADR-098).
  Exact text that changes: decision 10, "A chat from a number with no open lead makes one" now reads "A message whose conversation names no
  open lead makes one (or links the conversation to the person's open lead)".
- **B. An id with no click recorded (decisions 6 and 7, owner).** When a message carries a website's own visitor id that matches a `site_id`
  website's pattern but no click was recorded for it (an ad blocker, no consent, a site that opens WhatsApp its own way), the id is still
  written on the chat and on its lead (`site_visitor_id`) and used for the New / Returning label. Only the visit and ad details are missing;
  the lead's source is `website`. Exact text that changes: decision 7, "The matched code or id" now reads "The matched code or id, and an id
  of the website's pattern even with no visit recorded".
- **C. Who sees the marks and the label (decision 7, review).** `website_match` and `returning` come only with the read of ONE lead or chat
  by a person (a staff session): never in lists, stored replays or answers to API clients. A chat's come only to a reader of its message
  bodies at its Location; the lead's follow the lead's own visibility, and the earlier lead is named only to a reader who may see it (its
  Location and a held person included).
- **D. Form leads (decisions 8 and 11).** A form or incoming-webhook lead keeps the checked `site_visitor_id` and `whatsapp_ref` of its visit
  (6 to 100 of `A-Za-z0-9._:-`; the code in its normal form) and gets the New / Returning label by the same rule as a chat. A Meta form lead
  has no visit and no label.
- **E. Pages that wrap `window.open` (Risks).** The first customer's site wraps `window.open` and also rewrites link addresses in its own
  click code. In mode `site_id` the script wraps `window.open` again at a click when the page replaced it, and counts a link the page made a
  WhatsApp one by the end of the click. The arguments are never changed, so the order of the wrappers does not matter; one click sends once.
  A page that keeps the browser's own `window.open` and calls it directly is still not seen (as `location.href`).
- **Warnings, never blocks (owner's rule of 2026-12-23).** The setup page warns when a click was refused because the id did not match the
  pattern (`last_whatsapp_refused_at`, a time only), and when a pattern accepts IDs shorter than 8 signs or IDs of digits alone.

## 56. PADR-106 — The lead log: every attempt to bring in a lead, and what it made, in one list (NEW; M15-L1 to L4)

Status: **PROPOSED, built on the owner's answers of 2026-12-31** (history 90 days; values shown to every reader of the log; Send
again and Dismiss now; record as PADR-106). On the owner-decision list (`docs/status/STAGE17.md`, item 162).

### Decision
1. One list, `GET /v1/lead-log`, of every attempt to bring in a lead: website forms, server forms (`POST /v1/form-submissions`, now
   their own event type), incoming webhooks, Meta lead ads, and WhatsApp chats that made or joined a lead. It is a read of the inbox
   and its processing items: no copy of any payload.
2. Each inbox entry notes what it made, in the same update as `lead_outcome`: the lead (`inquiry_id`, no foreign key), whether the
   customer was new (`contact_new`) and the field NAMES that arrived with where each went (`placement`, at most 200 names and 16 KiB;
   a name that looks like a phone or an e-mail is counted, never kept). Two more outcomes: `already_here` (a Meta lead whose Lead
   was already here) and `linked` (a chat that joined the person's open lead).
3. Attempts refused or dropped before an inbox row existed (spam `honeypot` and `too_fast`, `rate_limited`, `not_identified`, a
   webhook's `wrong_secret`, `paused`, `too_large`) are counted per form or source, reason and hour in `inbound.intake_count`:
   ids, codes and counts only. They are added up in memory and written every 30 seconds per business.
4. History: 90 days on screen; the counts are deleted at 90 days by the existing hosted-answers purge kind; kept bodies are still
   deleted at day 30, unchanged.
5. Who sees what: the list and the detail need `integrations.view`; a field's value is shown to every reader of the log (owner,
   2026-12-31), field by field, never the raw body as one block, never for a field that points at a restricted (health or
   sensitive) Inquiry field, never for a click id. The lead link only for a viewer who may see the lead (`visibleInquiryIds`).
6. Send again and Dismiss for website forms, server forms, incoming webhooks and Meta leads, with `integrations.manage`; the entry is
   locked, so a double press queues one item. Audit rows `lead_log.sent_again` and `lead_log.dismissed`, ids and codes only.

### Five layers
- Core platform capability: the inbox notes, the counts, the read (`src/platform/inbound/lead-log.ts`, `lead-outcome.ts`,
  `intake-count.ts`). Tenant configuration: none. Domain logic: the lead's visibility and attribution (inquiry module). Reusable
  platform capability: none new. Vertical module: none.

### Problem/Context
A business could not see what became of a lead that a form, a webhook or Meta sent: the only list was the stuck webhook leads, and a
spam drop or a refusal left nothing but a metric.

### Alternatives
1. A copy of every payload in a log table. Rejected: a second store of personal data, outside the erasure.
2. One database write per refused request. Rejected: a bot wave would cost one write per request.
3. **Chosen:** notes on the inbox entry plus hourly counts.

### Reason
It answers "what happened to my lead" from what is already stored, adds no personal data, and costs nothing per spam request.

### Trade-offs
- Up to 30 seconds of counts are lost if the server crashes (accepted). Older entries (before schema 109) show no lead link and no
  fields. A made lead's values are seen on the lead, not in the log.

### Risks
- Values of a waiting lead are shown to every reader of the log (owner's choice); restricted fields stay hidden.

### Operational Impact
- Schema 109, expand only. The new build reads and writes the new columns only after `platform.schema_version() >= 109`
  (`leadLogReady`), so the rolling deploy works on 108; `SUPPORTED_SCHEMA` is { min 108, latest 109 }.
- The two indexes are built inside `current.sql`, not concurrently: every deployment holds one small business (owner, 2026-12-31). A
  guard stops the migration when `inbound.inbox` or `platform.work_item` is over 256 MB, or an index is left invalid.

### Security/Scalability Impact
- Tenant isolation by RLS on the new table (standard policy); another business's entry answers 404. No value in logs, metrics, the
  change feed, events, webhooks, audit data or addresses; filters and the cursor are codes and times.

### Future Migration Path
- Staff, API and import leads ("other ways in") through a published read view of the Inquiry module, when asked.

### Sources (read 2026-12-31)
- Code: `src/platform/inbound/lead-attention.ts`, `hosted-processing.ts`, `lead-source-processing.ts`, `lead-processing.ts`,
  `process.ts`, `hosted-purge.ts`; `src/modules/adresult/log.ts` (the pattern). Decisions: PADR-003/019/020, PADR-037, PADR-101.

### Classification
- Build for launch: all of the above. Not needed until measured: concurrent index builds.

## 57. PADR-107 — Delete for settings: an item nothing uses is erased; an item in use is erased after its records move to another one of the same kind; history keeps the old name (AMENDMENT of PADR-029; refines PADR-004, PADR-086, PADR-040/096, PADR-043 and PADR-084)

Status: **AMENDMENT, ACCEPTED by the owner on 2026-12-31** (multiple-choice answers of that day). Delete: "If nothing is connected to
that location we should have that feasible or if they want to force do it they should change in every place". Past history: "History
keeps the old name". Scope: "Every gap at once". Plan: "Yes, but deploy all at the end". A custom field with values: "Move values or
archive". The safety limits of point 6: "Accept all". On the owner-decision list (`docs/status/STAGE17.md`, item 163).

### Exact text that changes (in the claude.ai Project Knowledge; the `docs/knowledge/` snapshot is synced afterwards, never edited here)
- `05b` PADR-029, Decision, first bullet: "… "Delete" means one of five operations, chosen per entity and case:" becomes "… For business
  records (Contacts, Inquiries, Deals, Bookings, Conversations and Messages), "Delete" means one of five operations, chosen per entity
  and case:".
- `05b` PADR-029, "Hard delete: only by purge jobs and offboarding (PADR-031)." becomes "Hard delete of business records: only by purge
  jobs and offboarding (PADR-031). Settings a business admin keeps (the list in `05f` §57) are really deleted by their Delete action, at
  once when nothing current uses the item, or after its records are moved to another item of the same kind; history keeps the old name."
- `05e` §4 row 029: "Five deletion operations; …" becomes "Five deletion operations for business records; Delete for settings by `05f`
  §57; …".
- `09` blueprint line 269 "Five operations:" becomes "Five operations for business records:"; line 274 adds "Settings: Delete, or move
  and delete; history keeps the old name (`05f` §57)."; line 277 (Classification) adds "Delete for settings (`05f` §57)".
- Not changed: PADR-004 Stage 04 (archive, the purge job, field keys never reused, `05a`:164-170); PADR-086 point 1 (still true: the
  move comes first); `05a` Stage 03 notes at lines 136 and 331.

### Decision
1. **Scope.** Delete covers these settings only: Locations (add, rename, delete, move); automations, drafts and archived ones too;
   stages; sources; lost reasons; Referrers; products; custom fields and their options; contact tags, with a tags screen; booking
   services, resources and resource types; custom roles (create, edit, delete); membership invites (cancel). Customer records are
   unchanged: Contacts, Inquiries, Deals, Bookings, Conversations and Messages keep PADR-029 (status, merge, erase/anonymise, retention
   hold), because erasure and retention rules apply to them.
2. **Nothing current uses the item: Delete erases it.** Its own parts go with it (a Location's hours, closures and settings; a role's
   permission rows; an automation's versions).
3. **Records still use it:** the answer is `409 in_use` with counts per kind (for example "42 leads, 3 saved views, 1 published
   automation"), kinds and counts only, never a customer's name. The admin picks a replacement; **move and delete** moves every current
   record to it and erases the item in the same action. A role the item plays passes to the replacement, with a warning (the initial
   stage, the inactivity target, a form's default source, a website's default Location).
4. **The replacement** is live (not retired, archived or deleted), of the same kind (stages: the same pipeline and category, so a move
   never reopens or closes a lead), not the item itself, and of the same tenant; another tenant's id answers 404 like an unknown one
   (`target_invalid` otherwise).
5. **History keeps the old name.** Current records move, closed ones too. History rows (stage and referrer changes, audit, automation
   run history for its PADR-084 life, ad results sent (PADR-101), won Deals' product lines, frozen referral periods, the service and
   resource of past bookings) keep the deleted item's name as text, with the reference set to empty, shown as "<name> (deleted)". Past
   bookings of a deleted Location move to the replacement (its staff keep seeing them) and keep the old Location's name as where they
   happened.
6. **What a settings delete never moves** (shown as "in use" until handled on its own screen): **future bookings** of a Location,
   service or resource (only booking actions change a customer's place or time, and they tell the customer: reminders stay correct);
   **published automations** that name the item (edit them first; drafts are re-pointed on a move, otherwise the publish check refuses
   the missing item); **a Location's Unite connection or WhatsApp channel** (disconnect or move first); **the last Location**
   (`last_location`); **built-in items** (`built_in`: the tenant's system role, platform-keyed items, the platform notification types of
   M6-12, which are switched off, never deleted).
7. **Custom fields and options** keep the PADR-004 lifecycle. A field with no stored values: Delete gives it the `purged` status at
   once (the row stays as the key's reservation; keys are never reused) and it is hidden everywhere. A field with values offers two
   choices only (owner: "Move values or archive"): move the values into a live field of the same type, mapping each option, then delete;
   or archive (values kept). An option in use moves its values to another live option of the same field; the deleted option is hidden
   from every picker and keeps its label for history and reports (as retired options, `05f` §19).
8. **Tags** move as a merge does (PADR-086 point 6): each Contact gets the union of its tags, no duplicates. The tags screen lists tags
   with counts: add, rename, delete.
9. **Referrers.** Deleting a Referrer removes the Referrer, not the person or business behind it. History reads the name live from the
   Contact or Company it pointed to (no name is copied, so erasing that person still removes it). Frozen referral periods keep their
   invoice ids and amounts (PADR-052).
10. **Locations, roles, automations, invites.** Location access rights never move by themselves (moving would widen who sees data):
    role assignments held only at the deleted Location are listed and removed with it; the admin may tick "give the same access at
    <replacement>", checked by `roles.assign` and the escalation rule (PADR-040, PADR-096). Moving records to another Location makes them
    visible to its staff: the dialog warns with the counts. Moving members to another role passes the escalation rule and the last-admin
    guard. A published automation is archived first in the same dialog, ending its waiting runs with reason `workflow_deleted`; the
    dialog says how many (so how many messages will not be sent). Starter seeding never re-creates a starter the business deleted.
    Invite cancel deletes the pending invite with its e-mail address; the link then answers like an unknown invite.
11. **A deletion is a business action.** One tenant transaction (`withTenant`): the item row is locked first and its uses counted
    again inside the lock. Foreign keys stay `NO ACTION`: a use the check missed makes the delete fail with `in_use`; nothing is
    deleted in cascade and the database never empties a reference. It needs the kind's existing manage permission at the one
    permission point (`locations.manage`, `workflows.manage`, `inquiry_settings.manage`, `deals.manage` for products,
    `custom_fields.manage`, `contacts.manage` for tags, `scheduling.manage`, `roles.manage`, `members.manage`); no `settings.manage`
    exists and none is added. Audit rows `<kind>.deleted` and `<kind>.moved_and_deleted` hold who, kind, id, replacement id, counts and
    time, no personal data. A move emits no business events and starts no automation (as restore, import, migration and
    parameter_change, PADR-005/049); moved records' timelines show origin `settings_move`, which stage-transition reports skip.
12. **Change feed and webhooks** (PADR-043): kinds already in the feed (`referrer`, `booking_service`, `bookable_resource`,
    `resource_type`) get a `<kind>.deleted` entry with the id only; the existing `deleted` change type is offered to webhooks. Moved
    records go out as normal `updated` entries, ids only.
13. **Size.** At launch the move runs inside the request transaction with a short statement timeout and a cap (10,000 moved rows,
    not measured); above it the answer is `too_many_to_move` with the counts. The batched move is the seam.
14. **One shared Delete dialog** on every settings screen: counts per kind, the replacement picker, the warnings, and a plain line
    that there is no undo. Warnings let the business go on (owner's rule of 2026-12-23); blocks are only the safety reasons of point 6
    and the security rules of points 4, 10 and 11.

15. **Owner's choices of 2026-12-31 after the build** (multiple choice, both "Accept"): a booking resource that has ever been booked
    cannot be deleted, only retired, because proof A8 keeps its slot records (point 5 then applies to services, not to resources); a
    cancelled invite's e-mail address stays on the shared sign-in identity until the removal of unused sign-ins (M12-09) clears it
    (point 10 deletes the invite and its link at once). Migration 000110 committed by the owner's approval the same day.

### Five layers
Core platform capability: the delete-with-move mechanism in `src/platform` (one uses registry, where each module declares which of
its tables point at which settings kind and how to count and move them; the `in_use` answer; lock-recount-move-delete; the history
label rule; the audit; the `deleted` feed entry). Tenant configuration: the items themselves. Domain logic: each module's rules (what
counts as a use, what may move, what blocks, the stage category rule, the escalation and Location-access rules). Reusable platform
capability: the shared Delete dialog in `apps/web`. Vertical module: none; no setting turns Delete on or off.

### Problem/Context
Most settings screens had no Delete: a business admin could only retire, archive or rename, so lists filled with old items and a name
could not be used again (keys are unique per tenant). PADR-029 was written for customer records, which carry erasure and retention
duties and would break per-tenant unique constraints and the single RLS policy with a soft-delete column. A settings item carries
neither duty; its only risk is the records and history that point at it.

### Alternatives
1. Keep PADR-029 for settings (retire or archive only). Strongest case: nothing lost, every step undoable, mostly built. Rejected:
   the owner asked for a real Delete; retired items keep their names reserved and clutter every picker.
2. A soft-delete column on settings tables. Rejected for PADR-029's own reasons (partial unique indexes, every read filters, nothing
   erased).
3. Hard delete with `ON DELETE CASCADE` or `SET NULL`. Strongest case: least code. Rejected: a cascade silently deletes records and
   history; `SET NULL` on the composite `(tenant_id, id)` keys would also empty `tenant_id` without a column list; a missed reference
   becomes silent data loss instead of an error; and there is no move.
4. Delete only when unused, re-point by bulk edit first (as HubSpot does for stages). Rejected: the owner wants the change "in every
   place" from the Delete itself, and bulk edit does not exist for tags, roles, options or resources.
5. History follows the move. Rejected by the owner ("History keeps the old name"): past funnels and run logs would stop being true.
6. Chosen: points 1 to 14.

### Reason
It gives the owner the Delete asked for, with move and delete, while customer records keep every PADR-029 duty. The database is the
safety net: a missed reference fails loudly instead of deleting or emptying silently.

### Trade-offs
No undo (an erased item comes back only with a restore of the business, PADR-021). Reports by current value count moved records
under the replacement, the past included (the admin's merge); reports reading history keep the old name. Every history read changes
once to show a label when the reference is empty. A busy Location, service or resource needs its future bookings rebooked or cancelled
first. A deleted custom field's key stays reserved.

### Risks
- Long moves on a big tenant lock many rows: the cap, a short statement timeout, the item row locked first and records in id order;
  batches through the work queue later.
- Saved views: re-pointed on a move; otherwise a condition on a deleted item finds nothing (fails closed) and is never dropped, since
  a dropped condition could widen a view used as an automation's audience (PADR-086) to every customer.
- Partners holding a deleted id get 404 after the `deleted` entry; a large move sends many `updated` entries.
- Starter re-seeding by name would re-create a deleted starter: the seed skips starters the business deleted.
- Moving records to another Location widens who sees them: the dialog warns with counts.
- A reference the registry missed fails with `in_use` (`NO ACTION`); each kind has a test that a use blocks and that a move empties
  every use.
- Rolling deploy: the new reads of an empty reference ship with Delete; only the new build deletes.
- A person resource (a staff member) keeps its name in booking history, as a removed Membership's past actions do; a Referrer's name
  is never copied.
- A restore brings back items deleted after the backup, with their references, and emits no business events.

### Operational Impact
One migration, expand only: label columns on history tables; `DROP NOT NULL` on history references that are NOT NULL today (for
example `inquiry.stage_change.to_stage_id`); `(tenant_id, <reference>)` indexes where a counted reference has none; `DELETE` grants for
`crm_app` on the settings tables. No foreign key is re-made and no backfill runs (an empty label with a present id reads the live
name). The owner commits it (`npm run db:commit`). Proof A1 grant expectations change and the oasdiff gate sees the new problem codes
(`in_use`, `target_invalid`, `last_location`, `built_in`, `too_many_to_move`) and the `deleted` change type: the owner approves the
lines. Deployed together at the end (owner, 2026-12-31). The runbook gets one line: there is no undo; a restore is the way back.

### Security/Scalability Impact
Every lookup of the item and the replacement runs in the tenant transaction; another tenant's id answers 404; the composite
`(tenant_id, id)` keys mean a record never points at another tenant's replacement; the tenant comes from the session. One permission
point, no new permission; role moves pass the escalation rule and the last-admin guard; Location access never moves without the tick.
No personal data in the `in_use` answer, audit, logs, metrics, feed or webhooks. Each count is an indexed `(tenant_id, reference)`
lookup; moves are capped until batching exists.

### Future Migration Path
A batched move work kind when a move exceeds the cap (pool, priority, ordering key = the item, expiry, pause, retry, lease, timeout,
dead-letter owner; no business events), the delete in its last batch. `deleted` feed entries for settings kinds that join the feed
later. A short undo window or bin, only if businesses ask. Deleting several items at once.

### Sources (read 2026-12-31)
- Decisions: PADR-029 (`05b`:300-335; `05e` §2.3 lines 29-37, §4 row 029 line 109); blueprint `09`:268-277; PADR-004 Stage 04
  (`05a`:164-170); `05a`:136 and 331; PADR-086 (`05f` §21), PADR-084 (§18), PADR-085 (§19); PADR-005/049, PADR-040/096, PADR-043,
  PADR-052.
- Code: `src/platform/policy/catalogue.ts`, `src/modules/inquiry/permissions.ts`, `src/modules/scheduling/permissions.ts`;
  `src/modules/contact/tag-routes.ts`, `src/modules/deal/product-routes.ts`, `src/platform/http/routes/custom-fields.ts`;
  `src/platform/fields/index.ts`; `src/platform/automation/starters.ts`, `lifecycle.ts`; `src/platform/webhooks/subscriptions.ts`;
  migrations 000023, 000045, 000031/000032.
- PostgreSQL 18: CREATE TABLE (https://www.postgresql.org/docs/18/sql-createtable.html), "A subset of columns can only be specified
  for ON DELETE actions"; ALTER TABLE (https://www.postgresql.org/docs/18/sql-altertable.html).
- Market reference, not a rule: HubSpot, "Set up and customize pipelines"
  (https://knowledge.hubspot.com/object-settings/set-up-and-customize-pipelines).

### Classification
Build for launch: points 1 to 14 for the whole scope. Design the seam now: the batched move work kind; `deleted` entries for kinds not
yet in the feed. Not needed until measured: the batched move itself (trigger: the first move over the cap); an undo window or bin
(trigger: businesses ask).

## 58. PADR-108 — Teams and automatic sharing of chats: a chat goes to a team, a person or both; new chats can be shared in turns per Location (NEW; M15-IX group A)

Status: **NEW, ACCEPTED by the owner on 2027-01-01** (multiple choice: "Accept all four (Recommended)", for the inbox decisions
PADR-108 to PADR-111, after the owner's request of the same day: "We should be able to assign the chats to the sales people").
On the owner-decision list (`docs/status/STAGE17.md`, item 167). Built on branch `m15-ix-assign` (M15-IX group A, IX-1 and IX-2;
schema 114, the migration in `migrations/current.sql`, committed only by the owner's `db:commit` after `migration-reviewer`).

### Exact text that changes
- No accepted PADR text changes. The M4-08 shared inbox API (`docs/build/TASKS-M4.md`, M4-08) assigned a chat to one person only;
  from this record a chat may also carry a team (`conversation.assignee_team_id`). Unassign clears both.

### Decision
1. **Teams are a reusable platform capability.** Two tenant tables in the `conversation` schema: `conversation.team` (a name,
   unique per business ignoring case) and `conversation.team_member` (a team and a Membership). Both have forced row-level security
   with the standard policy, `tenant_id` first in every key and composite foreign keys `(tenant_id, id)`, so a team can never hold
   another business's Membership. Creating, renaming and deleting teams and changing their members needs `inbox.manage` for the
   whole business (the Tenant admin role gets it; a business admin can give it to another role).
2. **A chat can be assigned to a team, to a person, or to both.** Assigning needs `conversations.manage` at the chat's Location,
   asked of the one permission point. The person must be able to see the chat's Location (`conversations.view` there). With a team
   and a person together, the person must be a member of that team. A team alone: the chat waits in the team's queue with no
   person. Another business's team or Membership answers 404, like an unknown one. Assignments and unassignments are audited with
   ids only.
3. **Automatic sharing is off by default and set per Location.** One rule per Location: `off`, or `round_robin`, optionally only
   among one team's members. The business switches it in Settings > Inbox > Inbox setup (`inbox.manage`).
4. **Who may take a turn:** an active staff Membership in good standing (never an operator), with `conversations.view` at the
   chat's Location, marked available (the availability switch; no row means available), and, with a team rule, a member of that
   team. A person changes their own availability; the inbox manager may change anyone's.
5. **Whose turn it is:** round robin among the people who may take a turn. The one who has waited longest since their last
   automatic chat goes first; a person never picked goes before anyone; ties go to fewer turns, then to the lower id. The turns are
   read from the audit rows of this action (`conversation.auto_assigned`, ids only). One pick at a time per Location (an advisory
   lock); the chat is locked and read again under it, so two work items never take the same chat or the same turn.
6. **It never overrides a manual assignment.** The work item reads the chat when it runs: a chat that already has a person is left
   alone, and a rule switched off meanwhile shares nothing.
7. **Nobody eligible: the chat stays unassigned** (it shows in the Unassigned folder) and the metric
   `conversation_auto_assign_no_assignee_total` counts it, with no personal data in its labels.
8. **When a Membership ends, that person's open chats go back to the team queue**: the team stays and the person is cleared; a
   chat with no team becomes Unassigned. It is a business action (audited, ids only) and emits no message to the customer.
9. **The work kind `conversation.auto_assign`**: pool b, ordering key = the conversation (also its dedupe key), queued in the same
   transaction that records a NEW chat's first inbound message, ids only in the item, completion fenced by the attempt (the
   assignment and the completion are one transaction, so a worker that lost its claim rolls its assignment back), held during
   maintenance and suspension. Its full declaration (priority, expiry, retry, lease, timeout, dead-letter owner) is in
   `src/modules/conversation/auto-assign.ts`, as PADR-005/049 require.

### Five layers
Core platform capability: the work kind, the fenced completion, the one permission point and the audit. Reusable platform
capability: teams and team members, assignment to a team or a person, the round-robin pick and the availability switch, for every
business and every channel. Tenant configuration: the teams, their members, the rule per Location, availability. Domain logic: the
eligibility rules (Location visibility, team membership, active Membership). Vertical module: none.

### Problem/Context
The owner compared the inbox with Gallabox's and asked for chats to be given to salespeople and to teams, and for new chats to be
shared automatically. The M4 inbox assigned a chat to one person by hand only. A business with several Locations and a sales team
needs a queue per team and an even share of new chats, without anyone seeing a chat of a Location they may not see.

### Alternatives
1. Keep assignment to a person only (M4-08). Strongest case: nothing new to build or secure. Rejected: the owner asked for teams and
   automatic sharing.
2. Teams as a role or a Location group in Identity & Access. Strongest case: one place for "who belongs where". Rejected: a team is
   an inbox queue, not a right; mixing it with roles would let a team change what someone may see.
3. Share by the fewest open chats (load-based). Strongest case: fairer when chats differ in length. Not chosen for launch: it needs
   a live count per person and a definition of "open" per business; kept as a later rule mode.
4. One rule for the whole business. Strongest case: simpler screen. Rejected: Locations have different staff; a per-Location rule
   keeps every pick inside the people who may see that Location.
5. Chosen: points 1 to 9.

### Reason
Round robin from the audit of earlier turns is simple, needs no new counter table, and is checked against the same permission
point as every read, so automatic sharing can never widen who sees a chat.

### Trade-offs
Round robin ignores how busy a person is. The turn order depends on the audit rows of earlier turns: if they are purged, the order
restarts (harmless). A person who forgets to mark themselves unavailable still gets chats.

### Risks
- A chat shared to someone who may not see its Location: prevented by asking the permission point at the time of the pick, not when
  the rule was saved.
- Two work items racing for one chat or one turn: the advisory lock per Location and the re-read under the chat's lock.
- Chats left with a person who has left: point 8. Until point 8 is built, such chats count as Unassigned in the folders (the
  Unassigned folder already includes chats whose Membership is no longer active).
- A team rule where no member may see the Location: nobody eligible, the chat stays unassigned and the metric shows it.

### Operational Impact
One migration (schema 114; the owner commits it). The metric `conversation_auto_assign_no_assignee_total` is watched per
deployment; a steady rise means a business's rule has nobody available. No new alert page.

### Security/Scalability Impact
Every team, member, rule and pick is read and written inside the tenant transaction under row-level security; composite keys stop
cross-business references; the tenant comes from the session or the work item, never from the request body. One pick per Location
at a time is enough at launch sizes; the lock is per Location, so Locations do not wait for each other.

### Future Migration Path
A load-based rule mode; working hours per person instead of a manual switch; skills-based routing (by tag or language); sharing of
reopened chats, not only new ones. Each is a new rule mode behind the same work kind.

### Sources (read 2027-01-01)
- Decisions: PADR-005/049 (work kinds), PADR-007 and PADR-040 (one permission point), PADR-003/019/020 (isolation).
- Build: `docs/build/TASKS-M4.md` (M4-08, M4-09), `docs/build/TASKS-M15.md` (M15-IX group A, IX-1 and IX-2).
- Code: `src/modules/conversation/auto-assign.ts`, `auto-assign-queue.ts`, `inbox.ts`, `inbox-routes.ts`, `permissions.ts`;
  `migrations/current.sql` (schema 114).
- Market reference, not a rule: the owner's Gallabox inbox screenshot of 2027-01-01.

### Classification
Build for launch: points 1 to 9 (points 1 to 7 and 9 built on `m15-ix-assign`; point 8 is still to build). Design the seam now:
the rule mode field for later modes. Not needed until measured: load-based or skills-based sharing (trigger: businesses ask).

## 59. PADR-109 — Inbox previews, message-text search and folder counts: the list shows the last message, staff can search inside message text, folders show how many (AMENDMENT of PADR-053 and of the M4-08/M4-09 inbox design decisions)

Status: **AMENDMENT, ACCEPTED by the owner on 2027-01-01** (multiple choice, each "Recommended": "Show preview, business can turn
off"; search by "Name, phone and message text"; "Yes, show counts"; then "Accept all four (Recommended)" for PADR-108 to PADR-111).
**Owner's change from the draft** (multiple choice, same day, "Who may see message previews and search inside message text?"):
"Everyone who can see the chat", not only holders of the health-data permission. On the owner-decision list
(`docs/status/STAGE17.md`, item 167).

### Exact text that changes (in the claude.ai Project Knowledge; the `docs/knowledge/` snapshot is synced afterwards, never edited here)
- `05d` PADR-053, Future Migration Path: "message-body search only with an engine and a legal check" becomes "message-text search
  in the inbox by a bounded scan (`05f` §59); its next step is a PADR-080 token table; an engine only on the triggers above".
- `05d` PADR-053, "result cap (50 per page, cursor paging, no totals)": unchanged for search results. Added: "Inbox folder counts,
  capped at 999+, are not search totals (`05f` §59)."
- `05d` PADR-053, measurement triggers, "large free-text corpora such as message bodies": stays an engine trigger; the first step
  for message text is the trigger in point 7 below.
- `docs/build/TASKS-M4.md`, M4-09 design decision 2: "the list never shows message text, only who, when, window state, opt-out and
  held badges" becomes "the list shows a last-message preview unless the business turned it off (PADR-109), and who, when, window
  state, opt-out and held badges".
- M4-08 (the conversation list answer): "a row never carries message text" becomes "a row carries `last_message_preview` unless the
  business turned it off (PADR-109)"; the API description "a message body is never a filter" becomes "message text is searched
  only through the inbox search in the body of a POST (PADR-109)".
- M4-08/M8 "no totals" for the inbox: the folder counts of point 8 are added.
- Not changed: PADR-053's rules on search text (body only, never logged, no URLs, no query history, no result caching); opening a
  chat's full messages (point 3).

### Decision
1. **The list shows a last-message preview.** About 80 characters of the newest message by arrival, or its kind when it is not
   text: "Photo", "Voice note", "File" (and the other kinds the chat already shows), never a file's name. On by default; the
   business turns it off with the tenant parameter `inbox.message_preview` (`inbox.manage`); off, no preview is sent at all.
2. **Who sees previews and may search message text: everyone who can see the chat in the list** (owner's change from the draft):
   `conversations.view` at the chat's Location, with the held-customer rule of the list (a held Contact's chats are left out without
   `retention_hold.view`). The health-data permission is not needed for the preview or for search.
3. **Opening a chat's full messages keeps its existing permission rule** (message bodies need `health_data.view` or
   `clinical_record.view`, M4-08). So a person without it sees previews and search hits in the list but not the full thread.
4. **The preview is read live and never stored.** It comes from the newest message row when the page is read (the index
   `message_stub (tenant_id, conversation_id, created_at, id)`); nothing is copied into the conversation row, a cache, the change
   feed or a webhook. A list page that carries previews writes **one audit row** with the ids on the page and a count, never text.
5. **Search covers name, phone and message text.** The words go in the body of a POST, are never logged, never put in a URL, a page
   title or browser storage, and never cached in the browser (no query key holds them; the inbox caches are cleared on lock,
   switch and logout). Telemetry holds length, latency and a result-count range only, as PADR-053.
6. **The first version of message-text search is a bounded scan**: the viewer's Location scope, messages of the last 180 days, at
   least 3 characters, the search statement timeout, 50 results per page with a cursor. The 180 days and the 3 characters are
   ops-console platform settings, applied live without a restart. A scan, because PADR-080 measured that GIN and trigram indexes
   cannot be used by the application role under row-level security.
7. **The next step is measured.** Trigger: message-text search p95 above 1,000 ms, or more than 1% of message-text searches timing
   out for one business over a week. The step: a PADR-080 token table for message words (B-tree ranges, which work under
   row-level security), written by the one search layer.
8. **Folders show counts**, capped at 999+, for the chats the viewer may open (their `conversations.view` Locations, the held rule
   of point 2). "Mentions" is 0 until internal notes with @mentions exist.
9. **Narrowed after the isolation review (2027-01-01).** Preview text and message-text matches go to staff (a Membership) only;
   a service client gets the message kind, never text, and never a person's display name. When the business turns previews off,
   message text is searched only for a caller who may read message bodies (point 3). A match on name, phone or WhatsApp number
   needs a Contact the caller may see (`contacts.view`), so a number cannot be guessed digit by digit.
10. **Where the first version lives.** The bounded scan of point 6 is in the conversation module
   (`src/modules/conversation/search.ts`) and reads the Contact name and phone in the same tenant transaction, as the list
   already does. This is a recorded exception to "one search layer" for the scan only: it holds no index, no cache and no copy of
   text. The measured next step of point 7 (the token table) is written and read by the one search layer in `src/platform/search`,
   and the scan moves there with it.

### Five layers
Core platform capability: the one search layer, the audit, the ops-console settings. Reusable platform capability: the preview,
the message-text scan and the folder counts for every channel. Tenant configuration: the preview switch. Domain logic: which
message kinds have a label, the held rule. Vertical module: none.

### Problem/Context
The M4 inbox and PADR-053 kept message text out of the list, search and totals, a privacy choice made when the first business was
a clinic and messages were treated as health data. The owner compared the inbox with Gallabox's, which shows the last message
("Image", "Welcome to ...") and counts per folder ("Unassigned 197"), and chose a preview, search inside message text and counts.
This is one general CRM for every business (owner's rule of 2026-12-23): the business decides, with a switch.

### Alternatives
1. Keep the M4 rules (no text, no totals). Strongest case: the least data shown to the most people. Rejected by the owner.
2. Preview and search only for holders of the health-data permission (the draft). Strongest case: a clinic's receptionist without
   that permission never reads message text. Rejected by the owner ("Everyone who can see the chat"); a business that wants the
   stricter rule turns the preview off.
3. Store the preview on the conversation row. Strongest case: a cheaper list read. Rejected: a second copy of message text to keep
   in step with edits, erasure and holds.
4. A search engine for message text now. Rejected: PADR-053's triggers are not met; a second store of message text.
5. Chosen: points 1 to 8.

### Reason
It gives staff what they need to work the inbox, keeps message text in one place (the message row), and leaves the business the
switch. Search stays in PostgreSQL under row-level security, bounded so it cannot load the database.

### Trade-offs
More people read some message text (the preview and search hits) than before. Message-text search is a scan: slower than name
search, limited to 180 days and 3 characters until the token table exists. Counts cost one query per folder per refresh.

### Risks
- **Health content in previews for people without the health-data permission**: by the owner's choice; the audit row per page
  records who saw which chats; the business can turn the preview off. To raise with the first business at onboarding.
- Search text leaking through logs or URLs: the rules of point 5, checked by the existing privacy scan (proof A11).
- A slow scan on a big business: the statement timeout, the 180-day window, the minimum length, and the trigger of point 7.
- Erased or held messages: the preview and search read live rows, so erased messages are gone and held Contacts follow the rule of
  point 2.

### Operational Impact
Two ops-console settings (the window and the minimum length). Watch message-text search p95 and timeouts per business (no query
text). No migration for the preview (built on the existing index); the counts and preview ship with schema 114 (PADR-108).

### Security/Scalability Impact
Every preview, count and search runs inside the tenant transaction under row-level security and the Location scope of the one
permission point. No message text in logs, metrics, traces, URLs, the change feed, webhooks or audit rows. The scan is bounded per
business; the token table is the measured next step.

### Future Migration Path
The PADR-080 token table for message words (point 7), then an engine only on PADR-053's triggers. A per-role preview rule, if
businesses ask for it.

### Sources (read 2027-01-01)
- Decisions: PADR-053 (`05d`:274-317), PADR-080 (`05f` §14), PADR-042 (holds), PADR-007/040.
- Build: `docs/build/TASKS-M4.md` M4-08 and M4-09 design decision 2; `docs/build/TASKS-M15.md` M15-IX group A (IX-3).
- Code: `src/modules/conversation/inbox.ts`, `routes.ts`, `permissions.ts`; `src/platform/search/index.ts`;
  `src/platform/settings/index.ts`.

### Classification
Build for launch: points 1 to 8. State on 2027-01-01: the preview (point 1) and the counts (point 8) are built on `m15-ix-assign`,
but with the draft's rule (preview text only for a person who may read message bodies) and without the audit row; the owner's
change (point 2), the audit row (point 4) and message-text search (points 5 to 7) are still to build. Design the seam now: the token
table behind the search layer. Not needed until measured: the token table itself (point 7 trigger) and any engine.

## 60. PADR-110 — Each business brings its own AI key and picks a model per job; AI may auto-reply to customers once the safety tests pass (AMENDMENT of PADR-054 A, B, C, J and K, and of PADR-072 Decision 3)

Status: **AMENDMENT, ACCEPTED by the owner on 2027-01-01** (multiple choice: "Also allow auto-reply"; providers "Anthropic (Claude),
OpenAI (GPT), Google (Gemini), OpenRouter", with the owner's words "From complete CRM admin panel we should be able to set which
provider should we use"; then "Accept all four (Recommended)" for PADR-108 to PADR-111). **Owner's change from the draft**
(multiple choice, same day, "When may a business switch on AI auto-reply?"): "As soon as safety tests pass", not after a two-week
wait. The owner's request: "AI replies. they can also able to setup there own api key from the setting and which model to choose
for what". This record is also gate 2 of PADR-054 A (the owner's sign-off), once and platform-wide. On the owner-decision list
(`docs/status/STAGE17.md`, item 167). Under 05f > 05e > Part 2 it governs where it differs.

### Exact text that changes (in the claude.ai Project Knowledge; the `docs/knowledge/` snapshot is synced afterwards, never edited here)
- PADR-054 A, gate 1 (as amended by PADR-072: "Vendor terms are confirmed in writing and recorded in the sub-processor register")
  becomes: "The business admin accepts the disclosure when entering the business's own key (`05f` §60 point 5)."
- PADR-054 A, gate 2 (as read with `05e`:218: the owner's sign-off) becomes: "This record (`05f` §60), one platform-wide
  sign-off." Gates 3 (the AI proof, now including the auto-reply safety tests of point 8) and 4 (the business switches each job on)
  stay.
- PADR-054 A, feature set, "Patient assistant on WhatsApp (autonomous)": reads "AI auto-reply on WhatsApp (autonomous), under
  `05f` §60 point 8"; "answers from a clinic-approved knowledge set" reads "from the business's approved instructions and knowledge
  text and the last 20 messages of the same chat".
- PADR-054 B, "Allow-list: exact model IDs ... configuration-as-code" (as amended by PADR-072: "The allow-list lists exact
  providers and model IDs, as reviewed code, never a runtime or tenant setting") becomes: "Providers are adapters in the one
  gateway, reviewed code; the platform operator turns each on or off in the ops console; each business picks the model per job
  from its vendor's list (`05f` §60 points 2 to 4)."
- PADR-054 B, the daily contract check ("still offered, still on the allow-list and still within the vendor terms recorded")
  becomes: "a model the vendor no longer lists shows a warning to the business; a call the vendor refuses fails closed".
- PADR-054 B, retention and "Never a vendor that trains on customer data": becomes "The vendor's terms, retention and training
  settings are the business's own contract, on its own key; the disclosure says so."
- PADR-054 C, context minimization for the assistant: adds "auto-reply may read the last 20 messages of the same chat; never
  internal notes, Tasks, other customers' data or sensitive and health fields".
- PADR-054 J: "AI usage is a monthly consumption allowance per plan" becomes "AI use is billed by the business's vendor on the
  business's key; the gateway still meters it and keeps the protective limits (`05f` §60 point 10)".
- PADR-054 K: "Patients are told at the start that they are talking to an automated assistant" becomes "Telling the customer that
  they are talking to an automated assistant is a business setting, on by default, with a warning when turned off"; adds "a 'Sent
  by AI' marker on each AI message for staff".
- PADR-072 Decision 3, "Allow-list of providers and model IDs as reviewed code": as PADR-054 B above. "No vendor that trains on
  customer data; zero retention ...; a sub-processor register entry for the AI provider": becomes "the vendor is the business's
  own, under its own contract; the platform records which provider each business uses". "Gates 2, 3 and 4 per tenant": becomes
  "gate 2 once, platform-wide (this record); gates 3 and 4 per business". The switch-on disclosure moves to key entry (point 5).
- Not changed: the one gateway (PADR-072 Decision 4); PADR-054 D (propose, validate, confirm, execute), E (untrusted content,
  output validation, hand-off, loop protection), F (no prompts or outputs in logs; interaction records without content), G, H (pool
  e) and I; the never-autonomous list; the emergency holding reply (05e §2.2).

### Decision
1. **One key per provider per business.** A business admin enters the business's own API key for a provider. It is stored
   encrypted through the secret store (`src/platform/secrets`; the database keeps only the reference), never shown again, and only
   its last 4 characters are displayed. Replacing or removing it is audited with ids only. Only the gateway reads the value.
2. **Providers: Anthropic, OpenAI, Google Gemini and OpenRouter.** Each is an adapter of reviewed code in ONE gateway,
   `src/platform/ai`; no other module calls a model vendor (the CI check of PADR-054 B stays). The platform operator turns each
   provider on or off in the ops console, applied live with no restart. A provider turned off stops every business's jobs on it
   (fail closed, with a notice to the business).
3. **A model per job.** Each business picks a provider and a model for each job: summary, reply draft, assist, auto-reply. The model
   list comes from each vendor's own list endpoint, called with the business's key. A model not on the vendor's list is saved with
   a warning (warn, don't block; owner's rule of 2026-12-23).
4. **The key is checked when entered** by reading the vendor's model list with it; a failed read shows a warning on the card.
5. **Gate 1 is the business admin's disclosure.** When entering a key, the admin accepts a disclosure: customer messages and the
   context of point 9 are sent to the named vendor under the business's own contract with it, and may be processed outside the
   hosting country (as PADR-072's switch-on line). The acceptance is audited (who, when, provider; no content).
6. **Gate 2 is this record**, one platform-wide sign-off by the owner. **Gates 3 and 4 stay**: the AI proof must pass, and the
   business switches each job on, one switch per job.
7. **AI auto-reply to customers is allowed.** A business may switch it on **as soon as the auto-reply safety tests (the AI proof,
   gate 3) pass**; there is no waiting period (owner's change from the draft).
8. **The auto-reply safety tests** (all in the AI proof, all green before any business may switch it on):
   - only inside the 24-hour customer service window, only free-form replies, never marketing (category `reply`); it never starts
     a conversation;
   - STOP and any opt-out stop it at once;
   - the prompt-injection rules and the output validator of PADR-054 E; a reply that fails is held for staff, not sent;
   - hand-off on urgent words, with the emergency holding reply (the business's phone number and the Location country's
     emergency number, 05e §2.2);
   - at most 10 AI replies per chat per hour, then hand-off;
   - detecting two bots answering each other, then hand-off;
   - a "Sent by AI" marker on each AI message for staff;
   - kill switches at business, provider and platform level, each stopping AI sends within 1 minute (a queued reply reads the
     switches again before it is sent);
   - fail closed: no key, a refused key, a vendor error or timeout, an exhausted quota, a switch off or a validator hit means no AI
     reply; the chat goes to staff with the holding reply of PADR-054 B and E.
9. **What auto-reply may read:** the business's approved instructions and knowledge text, the customer's first name, and the last
   20 messages of the same chat. Never internal notes, Tasks, other customers' data, or sensitive and health custom fields. A shared
   or unresolved contact point gets no auto-reply (PADR-054 C). Staff jobs (summary, reply draft, assist) act as the requesting user
   under their own scope (PADR-054 C, unchanged).
10. **Cost (PADR-054 J):** the business's vendor bills the business on its own key; the platform does not resell AI. The gateway
    still meters tokens per business and job in the interaction record (no content), shows them to `ai.usage.view` holders, and
    keeps the protective limits (per-request token caps, the reply cap of point 8, a per-business per-minute AI rate).
11. **Telling the customer it is an automated assistant** is a business setting, on by default; turning it off shows a warning and
    is allowed (PADR-054 K as amended).

### Five layers
Core platform capability: the one gateway with its adapters, the secret store, the kill switches, metering, fail closed. Tenant
configuration: the keys, the model per job, the switches per job, the disclosure setting, the instructions and knowledge text.
Domain logic: the auto-reply rules of point 8, the context of point 9, the hand-off. Reusable platform capability: interaction
records, the output validator. Vertical module: none.

### Problem/Context
PADR-054 and PADR-072 built AI around a platform-chosen allow-list of models, with the platform paying a plan allowance and a
written vendor confirmation per tenant. The owner wants each business to use its own AI account and key, to choose which model does
which job, and to let AI answer customers by itself, as competing inboxes do. This moves the vendor contract, its terms and its cost
to the business, and makes the safety of auto-reply the platform's main duty.

### Alternatives
1. Keep the platform's own keys and allow-list (PADR-054/072). Strongest case: one reviewed set of models and vendor terms for
   everyone. Rejected: the owner wants businesses to bring their own keys and choose models.
2. Draft-only AI (staff always sends). Strongest case: no AI message reaches a customer unchecked. Rejected by the owner ("Also
   allow auto-reply"); it stays available as a business's choice.
3. A fixed model list per provider in code. Strongest case: only tested models. Rejected: vendors add models often; the vendor's own
   list with a warning for unknown models follows the owner's warn-don't-block rule.
4. Auto-reply only after a two-week observation period (the draft). Rejected by the owner: "As soon as safety tests pass".
5. Chosen: points 1 to 11.

### Reason
The business owns its vendor relationship and cost; the platform keeps what it must own: one gateway, the safety tests, the kill
switches, the context rules and fail closed. The safety of an auto-reply does not depend on which model answers, because the
output validator, the caps and the hand-off are deterministic code.

### Trade-offs
Models are no longer tested by the platform one by one; a weak model gives weak answers within the safety limits. Four adapters to
keep working as vendors change their APIs. Vendor terms (training, retention, location) vary by business.

### Risks
- **WhatsApp's terms**: WhatsApp's terms bar general-purpose AI chatbots from 15 January 2026, while business-support use is
  reported as allowed. **Unverified against Meta's own text.** Mitigation: auto-reply answers only inside the business's own
  instructions and knowledge, hands off otherwise; the owner's team checks Meta's text.
- A business key leaked: stored only in the secret store, never in logs, URLs, the database, work items or answers; only the last 4
  characters shown.
- Prompt injection from a customer's message: PADR-054 E, the output validator and the 20-message context limit; safety holds even
  if the model is hijacked.
- Message text sent to a vendor outside the hosting country, including health content: by the business's disclosure (point 5).
- OpenRouter forwards a prompt to another company's model; the terms are those of OpenRouter and that company, under the business's
  own choice. The disclosure names the provider.
- A runaway loop or a flood of AI replies: the 10-per-hour cap, bot detection, the per-business rate and the kill switches.
- Turning the disclosure off may break a customer's trust or a local rule: a warning, the business's choice.

### Operational Impact
The ops console gets a provider on/off switch per provider and a platform-wide AI kill switch, applied live. Watch per provider:
error and timeout rates, fail-closed counts, hand-off rates, validator and injection hits (counts only). No vendor account for the
platform itself. A migration for the key references, the model per job and the switches (committed by the owner).

### Security/Scalability Impact
Keys through the one secret store; the gateway is the only reader. Every AI job reads tenant data inside the tenant transaction,
as the requesting user or as the assistant actor bound to one Contact. No prompts or outputs in logs, traces, metrics, errors, the
change feed or webhooks (PADR-054 F). AI work stays in pool (e), so slow vendors never delay sends in pool (a).

### Future Migration Path
More providers as new adapters; a platform-paid plan option for businesses without their own key (the old allowance of PADR-054 J);
other channels for auto-reply behind the same actor; per-Location instructions.

### Sources (read 2027-01-01)
- Decisions: PADR-054 (Part 2:28-187; `05e`:26-28 and 218), PADR-072 (`05f` §5), PADR-035 (`05c`:5-30), PADR-081 (`05f` §15),
  PADR-048, PADR-102 (ops console).
- Code: `src/platform/secrets/index.ts`, `src/platform/settings/index.ts`, `src/platform/messaging/send.ts`.
- External, unverified: Meta's WhatsApp Business terms on AI chatbots from 15 January 2026, as cited in PADR-054's Problem/Context
  (secondary coverage; Meta's own text not re-read).

### Classification
Build for launch: points 1 to 11, with auto-reply switched off for every business until the safety tests pass. Design the seam now:
a platform-paid option beside the business's own key. Not needed until measured: fine-tuning or embeddings (PADR-054 classification
unchanged).

## 61. PADR-111 — Staff send photos and files: the file is kept encrypted in the CRM and Gallabox fetches it through a short-lived link of our own (NEW; M15-IX)

Status: **NEW, ACCEPTED by the owner on 2027-01-01** (multiple choice: "Accept all four (Recommended)" for PADR-108 to PADR-111,
after the owner's request of the same day: "We should have all the feature, Attach files, photo"). On the owner-decision list
(`docs/status/STAGE17.md`, item 167).

### Exact text that changes
- No accepted PADR text changes. PADR-081 item 12 lists what is not used from Gallabox; sending media is not on it. This record
  adds outbound photos and files to the `gallabox` adapter behind `MessagingChannel` (PADR-081 item 1).

### Decision
1. **Staff upload the file to the CRM** through the one files helper, `src/platform/files` (encrypted at rest in the application,
   AES-256-GCM, one stream per object, bound to the business). The file belongs to the message and the chat shows it, as an
   incoming photo or file already is (M15-S111). Its size and type are checked before upload against the limits the provider
   documents for each kind (photo, video, audio, document).
2. **Why a link of our own.** Gallabox's send body for a photo, video, audio or document takes a link (`path`) that Gallabox fetches.
   Because the files helper encrypts in the application, a plain S3 presigned link would serve unreadable bytes. So the CRM hands
   Gallabox its own link route, **`GET /v1/media-links/{token}`**, which decrypts and streams the file.
3. **The token:** random, at least 256 bits, stored only as a hash (like the webhook path token of PADR-081 item 5), valid **60
   minutes**, at most **5 fetches**. The 60 minutes and the 5 fetches are ops-console platform settings, applied live. The business
   and the file come from the token's row, never from the request. An unknown, expired or used-up token gets **the same 404**. The
   token is never logged, never put in the change feed, a webhook, an audit row or an error; the route's log line holds no path.
   The answer carries the file's type, `Cache-Control: no-store` and `X-Content-Type-Options: nosniff`; the route is rate-limited.
4. **Sending goes through the one send path** (`src/platform/messaging/send.ts`), category `reply`, **inside the 24-hour window
   only**; outside it only a template may be sent (PADR-035, PADR-048), and media templates are not in this record. Consent,
   opt-out, the attempt written before the call and the `outcome_unknown` rule (PADR-081 item 6) apply unchanged.
5. **Erasure and retention:** the file is erased with the person's messages (PADR-029); used-up and expired token rows are purged.
6. **Confirm on the first live send whether Gallabox fetches the file at once.** If it fetches later or more often, the two
   ops-console settings are raised, with no code change. Unverified until then.

### Five layers
Core platform capability: the files helper, the one send path, the ops-console settings. Reusable platform capability: the
short-lived media link, for any provider that fetches media by link. Domain logic: the window rule and the kinds. Tenant
configuration: none. Vertical module: none.

### Problem/Context
The owner asked for staff to attach photos and files in the inbox, as Gallabox's own inbox does. Incoming photos and voice notes are
already saved and shown (M15-S111). Sending needs Gallabox to reach the file, but the CRM keeps every file encrypted in the
application, so the storage's own links cannot be handed out.

### Alternatives
1. An S3 presigned link. Strongest case: no route to build. Rejected: it serves the encrypted bytes, which Gallabox cannot read.
2. A second, unencrypted copy in a bucket with a presigned link. Strongest case: S3 serves it. Rejected: it weakens encryption at
   rest and leaves a plain copy to track and erase.
3. Upload the file to Gallabox first. Strongest case: no link of ours at all. Not chosen: no upload endpoint was found in the
   Gallabox documentation read for the facts file (`docs/status/GALLABOX-CONTRACT-FACTS.md`); it would also keep a copy at the
   provider. Kept as a path if Gallabox documents one.
4. A long-lived link. Rejected: a leaked link would open a customer's file for days.
5. Chosen: points 1 to 6.

### Reason
The file stays in one encrypted place; the link is short, hashed, counted and answers like an unknown one when it is not valid, so
a leaked or guessed link is worth little.

### Trade-offs
One public route that decrypts on request; a link that expires before Gallabox fetches it fails the send (seen as a failed
delivery, raised to staff). The file is read from storage for each fetch.

### Risks
- A leaked link opens the file until it expires or is used up: 60 minutes, 5 fetches, no-store, never logged.
- Gallabox fetching late, more than 5 times, or from a cache: point 6; the settings are raised live.
- A malicious or oversized upload: type and size checks before upload; the chat never runs a file.
- Guessing tokens: 256 bits, the same 404 for every failure, the rate limit.

### Operational Impact
Two ops-console settings. A migration for the token table (hashed token, file, expiry, fetch count; standard row-level security),
committed by the owner. Watch link fetch failures and sends that fail with an expired link (counts only).

### Security/Scalability Impact
The route runs without a staff session; the token is the only authority and it names the business, so the file is read inside that
business's tenant transaction. The token is the only secret in the link, and the link carries no file name or message text; none of them reach logs, metrics,
traces, the change feed or webhooks. Each fetch decrypts one file in memory (the files helper's chosen trade-off).

### Future Migration Path
Media templates outside the window; the `meta_cloud` adapter's media upload (PADR-081 future path) behind the same interface;
batching large files through a verified temporary file if a measured file outgrows memory.

### Sources (read 2027-01-01)
- Decisions: PADR-081 (`05f` §15), PADR-035 (`05c`:5-30), PADR-048, PADR-029, PADR-030/058 (encryption at rest).
- Facts: `docs/status/GALLABOX-CONTRACT-FACTS.md` section 3 (send types); `docs/build/TASKS-M15.md` M15-WA-M (Gallabox's send
  bodies use `caption`, `path`, `mimeType`).
- Code: `src/platform/files/crypto.ts`, `src/platform/files/index.ts`, `src/platform/messaging/send.ts`.

### Classification
Build for launch: points 1 to 6. Design the seam now: the link route is provider-neutral. Not needed until measured: media
templates and the temporary-file path.

## 62. PADR-112 — Staff send an approved template with a photo, video or PDF header, and fill a link button's ending, also outside the 24-hour window (AMENDMENT (PROPOSED) of PADR-111 point 4; M15-TPL-SEND follow-up)

Status: **AMENDMENT, PROPOSED, owner decision** (drafted 2027-01-02 for branch `m15-fu-templates`; not accepted). On the owner-decision list (`docs/status/STAGE17.md`, item 168). Refines PADR-111 (points 2, 3, 6) and PADR-081 item 1; PADR-035 and PADR-048 unchanged.

### Exact text that changes
- PADR-111 point 4: "...category `reply`, **inside the 24-hour window only**; outside it only a template may be sent (PADR-035, PADR-048), and media templates are not in this record." becomes "...category `reply`, **inside the 24-hour window only**; outside it only a template may be sent (PADR-035, PADR-048). An approved template whose header is a photo, video or PDF is sent with the same link, inside or outside the window (PADR-112)."
- PADR-111 Future Migration Path: "Media templates outside the window;" is removed.
- PADR-111 Classification: "Not needed until measured: media templates and the temporary-file path." becomes "Not needed until measured: the temporary-file path (media templates: PADR-112)."

### Decision
1. **A template with a file header.** When an approved template's header is a photo, video or document, staff pick the file on the Media tab. It is uploaded through the inbox's own upload route (the same type and size checks, `src/platform/files`, encrypted, key `conversation-media/<uuid>`, a neutral file name). The reply carries `attachment_id` with the template. The file must be one this business uploaded for this chat; any other id answers like an unknown one.
2. **The same link as a staff photo.** The send item, queued in the business transaction as `messaging.send`, makes the link at delivery time with `mintMediaLink` (PADR-111 point 3: hashed 256-bit token, `media_link_minutes` default 60, `media_link_fetches` default 5, the same 404). It passes the link to Gallabox as `headerValues.mediaUrl` with a neutral `mediaName`.
3. **Inside or outside the window.** It is a template, so the 24-hour rule does not apply (PADR-035, PADR-048). Everything else is as for any template: the template's category (a staff one-off send is transactional, as today), consent, STOP and opt-out, and the business-suspension check, all at delivery time; the attempt is written before the call; the `outcome_unknown` rule (PADR-081 item 6) applies.
4. **Link buttons with a variable ending.** Staff type the ending on the Link buttons tab; the screen percent-encodes it, as Meta asks (`button_values: [{ index, text }]`). The route builds the full address and refuses it (`button_values.<index>`/`invalid`, never repeating the text) when its origin differs from the origin of the template's own approved address, or when the text holds whitespace, control characters or a backslash. This is a security rule (a link in the business's name must not point somewhere else), not a product limit. Quick-reply payloads stay ours and are never typed by staff; they are mapped to the template's real quick-reply button positions, never by list order.
5. **Refuse only what cannot work, warn otherwise.** A missing file or link text, or a file whose kind does not match the header, is refused with a field error, because the provider would fail the send. A document that is not a PDF gets a warning on the screen, not a refusal: the route checks only that the file is of the kind the header names (Meta's pages do not say template document headers must be PDF; unverified either way).
6. **Watch the first live send** of a template with a file header and of one with a link ending (PADR-111 point 6). Raise the two ops-console settings if the fetch comes late; no code change is needed.

### Five layers
Core platform capability: the files helper, the one send path, `mintMediaLink`, and the two ops-console settings (already there). Reusable platform capability: template header files and link endings in `MessagingChannel`, for any provider. Domain logic: the window rule, the origin rule for link endings, and the consent checks. Tenant configuration: none new (the business's own approved templates, synced). Vertical module: none.

### Problem/Context
Outside the 24-hour window a business can only send templates, and many approved templates have a photo, video or PDF header (an offer, an invoice, a map) or a link button with a variable ending (an order or booking page). PADR-111 left these out, and the dialog marked such templates "not supported". This record closes the gap.

### Alternatives
1. Keep media templates out. Strongest case: nothing new to review. Rejected: businesses cannot use templates they already have approved, against the owner's "full feature" rule.
2. A fixed header file per template, stored in the CRM. Strongest case: staff pick nothing. Not chosen: businesses change the file per customer (an invoice). It can come later as a default.
3. Upload the file to Gallabox or Meta first and send a media id. Strongest case: Meta recommends ids, and fetch timing stops mattering. Not chosen: no Gallabox upload endpoint is known (PADR-111 alternative 3). It is the path for `meta_cloud`.
4. A longer-lived link for templates only. Strongest case: safer against a late fetch. Not chosen: longer exposure by default; the setting can be raised live if a late fetch is measured.
5. Chosen: points 1 to 6.

### Reason
It reuses the reviewed link, the send path and the consent checks unchanged. The only new surfaces are one field on an existing route and the link-ending rule, written so that a link ending cannot move the link to another site.

### Trade-offs
A file sent outside the window is exposed through the same one-time link, with no extra protection. One upload per send (no file library). The origin check rejects a few valid-looking endings, such as one that switches to another subdomain.

### Risks
- **Late fetch.** Meta or Gallabox may fetch a template header file later than a session message file (queued template sends, retries). The link may have expired, and the send fails as a failed delivery shown to staff. Mitigation: the ops-console settings `media_link_minutes` (5-1,440) and `media_link_fetches` (1-100), applied live. When Meta fetches is unverified.
- **Unconfirmed body shape.** The `buttonValues` list (`index` from 0, `sub_type`, `parameters`) and `headerValues` (`mediaUrl`, `mediaName`) were confirmed only from Gallabox's public Postman collection (https://documenter.getpostman.com/view/17087523/Tzz7QJTJ), not from a live send. A wrong shape fails the send visibly.
- A leaked link opens the file until it expires or is used up (PADR-111 risks, unchanged).
- A link ending that holds personal data goes to the customer (and anyone they forward it to). It is kept as message text, never logged.
- A non-PDF document header may be refused by Meta; the send then fails visibly, not silently.

### Operational Impact
No migration and no new setting. Watch link-fetch failures and failed template sends with a header file. An additive API change (`attachment_id` with a template, `button_values`, `url_buttons`, new 400 codes) needs the owner's oasdiff approval on the pull request.

### Security/Scalability Impact
Tenant isolation unchanged: the file is read inside the token's business transaction, and another business's attachment answers like an unknown one. No token, file name, link ending or message text goes to logs, metrics, traces, the change feed, webhooks or audit data. The origin rule blocks redirects in the business's name. Load: one extra file fetch per template send with a header, the same cost as a staff photo.

### Future Migration Path
Media ids through the `meta_cloud` adapter's upload (no link); a default header file per template; header variables, location headers and other button kinds (copy code, form, catalogue) in later records.

### Sources (read 2027-01-02)
- Decisions: PADR-111 (`05f` §61), PADR-081, PADR-035, PADR-048; `docs/knowledge/claude/05_CRM_DECISIONS_INDEX.md`.
- `src/platform/messaging/media-link.ts`; `src/platform/settings/index.ts`.
- Gallabox Postman collection, "Send WhatsApp Template" (Image, PDF, Button Message with Url): https://documenter.getpostman.com/view/17087523/Tzz7QJTJ
- Meta, template media: https://developers.facebook.com/documentation/business-messaging/whatsapp/templates/template-media/
- Meta, media types and sizes: https://developers.facebook.com/documentation/business-messaging/whatsapp/business-phone-numbers/media
- Unverified: when Meta fetches a header link; whether template document headers must be PDF.

### Classification
Build for launch: points 1 to 6. Design the seam now: header file and link ending in the provider-neutral `MessagingChannel`. Not needed until measured: longer links for templates, a file library, media ids for Gallabox.
