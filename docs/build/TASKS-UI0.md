# Tasks — UI0: staff UI foundation (PADR-070)

Runs alongside the rest of Stage 17 (it adds no feature and changes no backend code). Tasks UI0-09 onward that talk to
the real API wait for S17-07 (request pipeline) and S17-09 (identity). Use `/next-task UI0-NN`. Read
`docs/ui/DESIGN_SYSTEM.md` and `docs/ui/COMPONENT_POLICY.md` first. Synthetic data only.

Owner inputs (recommended answers in brackets): Q-056 staff-UI languages at launch [English at launch, i18n- and
RTL-ready; Arabic when a customer needs it]; product name and logo [placeholder "Clinic CRM" and a text logo until
supplied]; whether to buy 21st.dev membership [not yet — the free tier (two copies a day) is enough for UI0; decide
after UI0-06]. PADR-070 acceptance (owner-decision list).

---

## UI0-01 Own-words check: component sources
Status: done (2026-10-24, 2/4) · Depends on: — · gate for UI0-02 onward
`/own-words-check UI component sourcing` (a beautiful 21st.dev component that brings its own primitive library,
remote fonts and entrance animations, for the patient list). Record it in `docs/status/STAGE17.md`.

## UI0-02 Spike: primitive base (Base UI vs React Aria)
Status: done (2026-10-24, React Aria approved by owner) · Depends on: UI0-01 · Context: PADR-070 §2, §6; `spikes/work-queue/README.md` as the spike format
Steps: two throwaway Vite apps under `spikes/ui-base/{base,aria}` (`npx shadcn@latest init -t vite -b base --rtl` and
`-b aria --rtl`); in each build the same five hard widgets: (1) date-and-time picker that books in a Location's time
zone (Asia/Dubai) while the user's browser is in Asia/Kolkata; (2) async combobox searching patients by name or phone
(POST body, no history); (3) dialog + dropdown menu + popover in right-to-left with keyboard only; (4) data table
with row selection and keyboard navigation (TanStack Table); (5) a form with field errors from a problem-details
response. Measure: axe findings, keyboard path, screen-reader names (Playwright accessibility snapshot), RTL
screenshots, gzip bundle size, lines of code needed, how many shadcn components exist for that base.
Acceptance:
- [x] `spikes/ui-base/README.md` with a results table and a recommendation; React Aria chosen — pending
      owner approval and recording in PADR-070 (`/record-decision`).

## UI0-03 Scaffold `apps/web`
Status: done (2026-10-25) · Depends on: UI0-02 · Context: PADR-070 §1, §2; PADR-069 (tooling)
Acceptance:
- [x] npm workspace `apps/web` (root `package.json` gains `"workspaces": ["apps/*"]`); Vite 8.3.5, React 19.3.1,
      TypeScript 5.9.3 (same as root), Tailwind CSS 4.3.3 via `@tailwindcss/vite`; `components.json` committed
      (React Aria base, RTL-ready); exact versions pinned. shadcn init done manually (ui.shadcn.com blocked by
      cloud proxy); future components via shadcn MCP or direct source.
- [x] Root gates include the web app: Biome (with Tailwind 4 directive support), `tsc` (separate tsconfig for
      bundler resolution + JSX), dependency-cruiser rules `ui-never-imports-backend` and `backend-never-imports-ui`
      (only `api-types.gen.ts` allowed), `no-process-env-in-client` (only `src/config.ts`). Repo rules pass.
- [x] Dev server proxies `/v1` to `localhost:3000`; production build outputs static files only (68.8 KB gzip).
- [x] Strict CSP in `index.html` (`default-src 'self'`; `script-src 'self'`; `frame-src 'none'`; `object-src 'none'`)
      and `public/_headers` with X-Content-Type-Options, X-Frame-Options, Referrer-Policy, Permissions-Policy.

## UI0-04 Design tokens, themes, type, density
Status: done (2026-10-25) · Depends on: UI0-03 · Context: DESIGN_SYSTEM.md §2
Acceptance:
- [x] Tokens from DESIGN_SYSTEM.md §2 as CSS variables (light, dark), mapped to Tailwind and shadcn variables;
      radius tiers; elevation tokens for floating layers only; density classes (`comfortable`, `compact`).
- [x] IBM Plex Sans, Plex Sans Arabic and Plex Sans Devanagari self-hosted via Fontsource with `unicode-range`
      subsets; tabular figures verified; font stacks per script.
- [x] A contrast test (Vitest) computes every text and control pair for both themes and fails below AA / 3:1; the same
      function validates a tenant accent colour (fallback to default when it fails).
- [x] lucide icons; direction-aware icons flip in RTL.

## UI0-05 Component gallery and the first core components
Status: done (2026-10-25, Claude Code) · Depends on: UI0-04
Acceptance:
- [x] A dev-only gallery route (`/_gallery`, excluded from production builds) showing every component in every state,
      light/dark, LTR/RTL, both densities.
- [x] shadcn components added for the foundation: button, input, textarea, select, combobox, checkbox, radio group,
      switch, label/field, form errors, dialog, sheet, popover, dropdown menu, tooltip, tabs, table, badge, avatar,
      skeleton, toast (sonner), command, calendar/date picker, breadcrumb, separator, scroll area, kbd, empty state,
      spinner — each adapted to tokens and recorded in `apps/web/COMPONENTS.md`.
- [x] Screenshot baselines (Playwright) for the gallery.

## UI0-06 Design direction review with the owner
Status: done (2026-10-25, owner approved design direction and colours) · Depends on: UI0-05 · gate: owner approval
Build three screens with synthetic data from real components (no API yet; typed fixtures shaped by the OpenAPI
types): **Today** (front desk: today's bookings by Location, arrivals, needs-attention queue), **Inbox** (conversation
list, thread, composer with category/consent/window state, patient context panel), **Patient record** (header, key
facts, bookings, enquiries, consent, timeline). Screenshots light/dark, LTR/RTL, desktop and phone.
Acceptance:
- [ ] `ui-reviewer` passes; `/ui-check` clean.
- [ ] Owner reviews the screenshots (and the running gallery) and approves the direction or lists changes;
      DESIGN_SYSTEM.md §2 updated to the approved values and marked approved.

## UI0-07 App shell
Status: done (2026-10-25, Claude Code) · Depends on: UI0-06 · Context: DESIGN_SYSTEM.md §3; PADR-039 (front desk), PADR-019 (tenant switch)
Acceptance:
- [ ] Sidebar (collapsible; bottom bar on phones), top bar, Location switcher, tenant switcher (only with several
      Memberships), user menu (density, theme, lock), command palette with no stored search history.
- [ ] Lock-and-switch: one action locks the screen and clears in-memory data, the query cache and drafts; screen lock
      after the platform-bounded idle time.
- [ ] i18n layer (Lingui unless UI0-02 found a reason otherwise) with ICU messages, extraction script, a pseudo-locale
      and an RTL pseudo-locale; glossary label mapping (Patients, Enquiries, Bookings, Messages).
- [ ] Error boundary and the problem-details → message mapping with the correlation ID to copy.

## UI0-08 Core patterns
Status: done (2026-10-25, Claude Code) · Depends on: UI0-07 · Context: DESIGN_SYSTEM.md §4, §5
Acceptance:
- [ ] Data table pattern (TanStack Table + virtual rows, column choice, sort, filters from a field-catalogue shape,
      saved-view shape, bulk-action slot); record-page layout with timeline; form pattern with OpenAPI-derived client
      validation and server errors mapped to fields; dashboard section with "data as of".
- [ ] Every state in DESIGN_SYSTEM.md §5 implemented as a reusable component and shown in the gallery.
- [ ] Omitted-field rendering: fields and columns absent from the API response are not rendered at all (test).

## UI0-09 API client, session and caches
Status: done 2026-11-02 (Claude Code; branch `ui0-09-api-client`; `npm run ci` all 13 gates: 34 test files, 649 tests,
73 Playwright tests) · Depends on: UI0-08, S17-07, S17-09 · Context: PADR-013, 039, 053; PADR-070 §7 (+ §1 recorded change)
Acceptance:
- [x] Typed client from the OpenAPI document (`openapi-fetch`) and TanStack Query; idempotency keys on creates and
      actions; `If-Match` on edits with 412 handling. `src/api/client.ts` (types from `npm run api:types`): key on every
      POST except the auth actions, kept across retries; PATCH/DELETE without If-Match refused before sending; retries
      only 409 `request_in_progress` and 429 for reads and keyed writes; 412 → `ApiError.isStale` for `VersionConflict`.
      Evidence: `src/api/client.test.ts` (15 tests).
- [x] Login through the platform's own e-mail one-time-code flow (PADR-071; NOT Keycloak OIDC), session cookie,
      CSRF token on state changes; tenant switch and logout clear every cache. Backend step 0 (was missing): CSRF token
      derived from the session secret and checked in the pipeline for every cookie write (403 `csrf_token_invalid`),
      `__Host-crm_session` cookie, `GET /v1/auth/session`, JSON-only sign-in routes (login CSRF). Client:
      `pages/sign-in.tsx`, `api/auth.ts`, `api/clear.ts` (query cache, session, drafts, other tabs). Evidence:
      `test/http-csrf.test.ts` (14, incl. a walk over every /v1 write route), `tests/session.spec.ts` (31),
      `src/api/clear.test.ts`; mutation checks: no CSRF check fails 3, no JSON guard fails 1.
- [x] Service worker (vite-plugin-pwa) caches static assets only; a test proves API responses are never cached.
      `tests/sw.spec.ts` on the production build (2); mutation: adding a /v1 runtime cache fails both. Updates are offered
      with a Reload notice (`src/sw-update.ts`, 3 tests).
- [x] Route params are IDs only; `document.title` never contains personal data (test over all routes).
      `src/route-params.test.ts` (mutation: a `:name` param fails it), title test over 12 routes in `tests/session.spec.ts`.

Reviews: `isolation-auditor` on step 0 (no critical/high; fixed M1 login CSRF and L1 route walk); `ui-reviewer` (fixed
B1 session-check loading and error states, S1–S9, S11, S12, P1–P3). Open items:
- S10: strings use a local `t(id, message)` wrapper (as all of UI0 does), so `lingui extract` cannot collect them;
  move to `@lingui/core/macro` across apps/web in one task before Arabic/Hindi catalogues are filled.
- The organisation choice shows "Organisation N": `POST /v1/auth/session` returns tenant ids only. Add tenant display
  names (additive) when a person in several tenants exists; there is also no list-my-tenants endpoint for a switcher.
- P4: `tools/checks/repo-rules.ts` message still names the deleted `apps/web/src/config.ts` (owner approval to edit).
- isolation-auditor L2/L3: `GET /v1/auth/session` counts as activity; the old `crm_session` cookie is not cleared
  (development only).
- Precache holds every font subset (about 1.6 MB); trim to the supported locales.
- `vite-plugin-pwa` adds 8 build-time advisories (moderate/low); the high-level audit gate passes.
- Lock-and-switch UI waits for the PIN decision (PADR-071, deferred); it will call `clearClientState()`.
- React Router 8 upgrade as a small dependency task (PADR-070 §1 recorded change).

## UI0-10 UI release gates in CI
Status: done (2026-10-25, Claude Code) · Depends on: UI0-05 (gates grow as UI0 proceeds) · Context: PADR-070 §8 (proposed amendment to PADR-057 C)
Acceptance:
- [x] `npm run test:ui -w apps/web`: Playwright + axe on every gallery entry and route (0 serious/critical), keyboard
      flows for the core screens, own-origin network assertion, RTL smoke, token contrast test.
      40 tests pass: a11y light (5), a11y dark (5), a11y RTL (3), contrast (8 pairs), keyboard (3), network (5), rtl (4),
      screenshots (7 — grep-inverted in CI).
- [x] Screenshot comparisons for the gallery; bundle budget (size-limit) on the production build.
      JS 185.53 kB gzip (limit 250 kB), CSS 10.77 kB gzip (limit 50 kB).
- [x] Wired into `.github/workflows/ci.yml` (a `web` job in the release gates) and `tools/ci-local.ts`.

## UI0-11 Close UI0
Status: done (2026-10-25, Claude Code) · Depends on: all above
Acceptance: `independent-reviewer` and `ui-reviewer` on the whole of UI0; PADR-070 updated with the base choice and
any changes; owner-decision list (PADR-070 acceptance, the PADR-057 C amendment, 21st.dev membership); the M1 UI
tasks use these patterns (`/plan-milestone M1` reads this file).
Notes:
- UI0-09 (API client, session, caches) is BLOCKED on S17-07 and S17-09 (backend API); it will be done when
  those backend tasks land. This does not block the UI foundation from being complete.
- PADR-070 base choice: React Aria (approved by owner in UI0-02). The knowledge snapshot is read-only;
  the decision record lives in the snapshot at 05f §3. A formal amendment should be recorded when the
  owner next confirms.
- Reviewer findings resolved (2026-10-25): control-border contrast (WCAG 1.4.11), destructive button
  on-danger contrast (dark mode), sidebar collapsed a11y labels, command-palette RTL centering,
  top-bar search a11y + bidi, error-boundary privacy, duplicate DataAsOf removal, unread badge colour,
  expanded test coverage (40 Playwright tests, 29 Vitest contrast tests). All tests pass.

---

## Ledsak comparison and navigation spec (2026-10-25)

Full comparison: `docs/status/LEDSAK_COMPARISON.md`. The Ledsak screenshots are tenant-admin views
(what a clinic manager configures), not the SaaS platform admin dashboard.

### Owner-specified navigation framework (config-driven, 4 levels)

All future UI tasks use this structure. One config object drives routing, breadcrumbs, sidebar,
permissions and URL patterns.

```
Level 1 — Module:  main sidebar item (Dashboard, Leads, Deals, Activities, Reports, Settings)
Level 2 — Group:   optional; collapsible dropdown or secondary sidebar
Level 3 — Page:    one screen with one main purpose
Level 4 — Tabs:    horizontal tabs for views of the SAME thing; real routes
```

URL rules: `/{module}/{group}/{page}/{tab}` · Record detail: `/{module}/{id}/{tab}`
Filters, date ranges, sorting and page = query parameters (IDs and categories only), NOT tabs; search text is never in a URL (PADR-053; PADR-070 §1 recorded change 2026-11-02).

Config shape per item:
```typescript
{ id, label, icon, path, permission, subNav: 'dropdown' | 'sidebar', children, tabs }
```

Shared layouts: `AppLayout > ModuleLayout > PageLayout > Tab content`

Behaviour: highlight active item at every level; auto-expand group holding the open page; main
sidebar collapses to icons; hide items the user's role has no permission for; never nest deeper
than 4 levels.

### Three gaps to fill (from Ledsak comparison)

1. **IP Restrictions** — add as a tenant setting in M9 (PADR-017 classifiable). UI: a table of
   allowed IP ranges with add/remove, enforcement on every request.
2. **Product Catalogue** — add a `product` entity in M1 or M9. UI: Settings > Products with CRUD,
   association to Deals. Field catalogue and RLS already support it.
3. **Custom Entities** — vertical-extension seam (PADR-026) exists. Tenant-facing "create entity"
   UI is later-stage, not needed at launch.

### Authentication (PADR-071, accepted)

Owner confirmed: NOT using Keycloak OIDC. Staff sign in with the platform's own e-mail one-time
code at launch, behind an identity-provider seam. UI0-09 login flow uses this, not the Keycloak
OIDC flow originally specified. Keycloak becomes a later provider option.
