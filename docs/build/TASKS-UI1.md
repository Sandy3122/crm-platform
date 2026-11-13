# Tasks — UI1: Leadsaka-style settings, lists and integrations (proposed 2026-11-12)

Runs alongside M2. Read `docs/ui/LEADSAKA_ADAPTATION.md` (why, IA, specs) and `docs/ui/DESIGN_SYSTEM.md` first. Use
`/next-task UI1-NN`. One branch per task. Synthetic data only. Every string through i18n, tokens only, logical CSS,
every screen with loading / empty / error / not-permitted states, WCAG 2.2 AA, `ui-reviewer` with light, dark and
right-to-left screenshots after any change under `apps/web`. A task that needs an API change is split: contract and
backend first (`isolation-auditor`, `migration-reviewer`), UI after.

Owner inputs: PADR-076 (look and feel, `LEADSAKA_ADAPTATION.md` §3); whether the tenant accent for the first customer is
`#295FB2`; which connectors come first (recommended order in §6).

## Slice 1 — Settings on the backend that exists (no migration, no contract change)

## UI1-01 Settings navigation and page frame
Status: done (2026-11-12; merged to `main` in pull request #69) · Depends on: — · Context: TASKS-UI0.md:164-202
Acceptance:
- [x] `nav/config.ts` Settings module has the groups Workspace, Lead settings, Customisation, Integrations. Pages whose API
      does not exist (Team, Custom fields) show `ComingSoon`. Data and Account groups are added with UI1-07 and UI1-08.
- [x] `config.test.ts` still passes (depth ≤ 4, real permission keys); breadcrumbs and titles work for every new page.
- [x] `SettingsPage` pattern (`screens/settings/frame.tsx`): title, purpose line, count pill, header action slot.
- [x] **Design change, owner to confirm:** a module with `subNav: 'sidebar'` (Settings) now shows its groups and pages as a
      secondary panel beside the screen (`nav/frame.tsx` `SettingsNav`) instead of expanding inside the main sidebar, which
      stays short. The phone "More" sheet still lists the same pages. `tests/nav.spec.ts` was updated to match.
- [x] The scrolling `<main>` is keyboard-focusable (axe `scrollable-region-focusable`), found by the Integrations page,
      which has nothing else to focus.

## UI1-02 Settings pattern: managed list with sheet form
Status: done (2026-11-12) · Depends on: UI1-01
Acceptance:
- [x] One reusable pattern (`screens/settings/choice-list.tsx`) for "list of tenant choices with add, rename, retire".
      Reorder (`position`) is NOT built: the API accepts it, but a drag or arrow control needs its own design (open).
- [x] Writes use `useWrite` (Idempotency-Key, `If-Match` from the row version); a 412 offers Reload; a 403 shows the
      not-permitted state; Retire runs at once and says a refusal under the button.

## UI1-03 Stages, Sources, Lost reasons pages
Status: done (2026-11-12) · Depends on: UI1-02
Acceptance:
- [x] `/settings/lead-settings/stages|sources|lost-reasons`: table with name, code, category, order, status pill
      (Active / Retired), first-stage and inactivity-close marks; add, rename, retire. **Not built:** changing the order,
      and changing which stage is first or the inactivity target (the API allows both; needs a design).
- [x] Category and key are fixed after creation (the API says so); the form explains it before saving.
- [x] Tests: `choice-rules.test.ts` (plain node) and `tests/settings.spec.ts` (browser; every write asserts method, path,
      `If-Match`, Idempotency-Key, CSRF and body; light, dark, right-to-left, axe; nothing typed in storage).
- [x] Also built from UI1-05: Locations page, read only (the API has no Location write). Referrers not built.
- [x] Also built from UI1-11: the Integrations overview, honest ("Not available yet", milestone named, no secrets,
      never "Connected"; `integrations-catalogue.test.ts`).

## UI1-04 Inactivity rule page
Status: done (2026-11-13; Claude Code, branch `ui1-settings-rest`) · Depends on: UI1-02 · API: `/v1/inquiry-settings/inactivity` (+ `/preview`, `/changes/{id}`)
- [x] `/settings/lead-settings/inactivity` (`inquiry_settings.manage`): shows the rule and the tenant's range; changing the
      number is two steps, PREVIEW (how many open Leads would close now) then APPLY "from now on only" or "also close the
      waiting ones" (the page follows the background close until it ends). A changed number hides the old preview.
      Out-of-range input is caught in the form (nothing sent); 409 codes show in words; 403 shows not-permitted.
- Evidence: `tests/settings-inactivity.spec.ts` (12 tests: exact requests, progress, refusals, storage, four looks).

## UI1-05 Locations and Referrers pages (read, then manage where the API allows)
Status: done (2026-11-13; Locations in UI1-03, Referrers on `ui1-settings-rest`) · Depends on: UI1-02
- [x] Referrers: list (active first), Retire and Reactivate (PATCH with If-Match). The list API carries ids only and a
      screen never reads one record per row, so a row says "Contact" or "Company" and links to the record.
      **Not built:** "Add referrer" (needs a way to pick a Contact or Company: no search yet).
- Evidence: `tests/settings-referrers.spec.ts` (9 tests).

## UI1-06 Lead and Contact list upgrade (the Leadsaka list feel)
Status: done (2026-11-13; Claude Code, branch `ui1-06-list-upgrade`) · Depends on: UI1-01
- [x] Compact density default (`DataTable` `density`, 36px rows, `LoadMoreTable` defaults to compact, so every record list
      has it), sticky header (already in `DataTable`, kept; test checks `position: sticky`), count-pill tabs
      (All / Open / Won / Lost = the API `outcome` query), filters in a Filters panel with Reset and Apply
      (`records/list-controls.tsx`: Stage and Source on Leads; the panel edits a draft, nothing is sent until Apply).
      No search text in the address (test: address stays empty, storage stays empty).
      **Differences from the wording of the task, for the owner to confirm:**
      1. *Count pill* shows the rows loaded so far ("4", or "4+" while more can load) and only on the selected tab. The
         API gives no totals, so the other tabs show no number rather than an invented one. Real counts need an API
         change (a count route or a `total` in the page), not built.
      2. *Multi-select* is not built: each list filter takes ONE id or category (`stage_id`, `source_category`), so the
         selects are single choice. Multi-select needs the API to accept lists.
      3. *"Create" button*: Contacts already has "New contact". Leads has none on purpose: a Lead needs a `contact_id` and
         there is no contact search to pick one, so a Lead is created from its Contact (`NewLeadButton`). Needs a contact
         picker design (and the M8 search) first.
      4. Contacts get density only: the Contact API has no outcome or status filter, so no tabs there.
- [x] Server-side search only when the API has it (M8); until then no search box (none added).
- Evidence: `npx playwright test tests/records-leads.spec.ts tests/records-contacts.spec.ts tests/records-review-fixes.spec.ts`
  (187 tests; leads tests rewritten for tabs, Filters, Apply, Reset and Source; new Contacts density test; new axe test
  with the panel open in light, dark, LTR, RTL). Screenshots looked at in light, dark, RTL and at 375px.

## UI1-07 Saved views and column chooser
Status: done in part (2026-11-13; Claude Code, branch `ui1-settings-rest`) · Depends on: UI1-06 · API: `/v1/saved-views`
- [x] Checked the API: a view stores a name, `shared` and FILTERS only. For Leads the allowed filters are `stage_id`,
      `outcome`, `source_category` (+ `contact_id`, `referrer_id`, one custom field); Contacts, Companies, Tasks, Deals have
      none. **Columns (visible, hidden, order) and a default view cannot be stored: contract task first (below).**
- [x] Leads list: pick a saved view (it sets the tabs and the Filters), "Save view" when filters are applied (name, share).
      Settings > Data > Saved views: list, rename, share or unshare, delete (with a confirmation); the buttons show for
      everyone because the client does not know the owner, and a refusal is said in words.
- [ ] **Needs a contract change first (owner):** `columns` (ordered, with hidden ones) and `is_default` on a saved view, per
      user; then the column chooser. Until then DataTable's own column toggle is in-memory only.
- Evidence: `tests/saved-views.spec.ts` (14 tests), `screens/lead/views.test.ts` (unit).

## UI1-08 Account profile page
Status: done (2026-11-13; Claude Code, branch `ui1-settings-rest`) · Depends on: UI1-01 · API: `/v1/auth/session` (read only until a profile route exists)
- [x] Read only: when this sign-in ends (viewer's time zone), Sign out, and a plain note that name, e-mail and language are
      not available yet (the session read gives only the tenant, the expiry and the CSRF token). No secret on the page.
- Evidence: `tests/settings-profile.spec.ts` (7 tests).

## UI1-09 Words page (rename record types)
Status: done in part (2026-11-13; Claude Code, branch `ui1-settings-rest`) · Depends on: UI1-01 · Context: `nav/label-overrides.ts`
- [x] Read only: the five record types with the standard word and the word in use (one and many), from the same helper
      every screen uses. **Renaming is not built:** there is no stored tenant setting yet (tenant-config API, M9), so the
      page says so and offers no box that cannot save.
- Evidence: `tests/settings-words.spec.ts` (6 tests).

## Slice 2 — Needs backend first (each is a contract + migration + review, then UI)

**Not started, on purpose (2026-11-13):** each of UI1-10 to UI1-14 needs a new API (contract, migration, isolation review)
or a later milestone, and a migration commit is the owner's decision (AGENTS.md). No screen ships before its endpoint
(`LEADSAKA_ADAPTATION.md` §5), and the UI must never fake one. What each is waiting for: UI1-10 bulk route + work kind;
UI1-11 connector config APIs (M3 Unite, M4 WhatsApp, M5 Meta, M11 API keys); UI1-12 custom-field routes (migration 000014
has the tables, no route); UI1-13 members list and role routes; UI1-14 routing rules, hosted forms, import/export, an
activity-log route. Recommended order for the owner: UI1-13 (Team, most asked) then UI1-12, then UI1-10.

## UI1-10 Bulk operations
Status: done in part, first slice (2026-11-13; Claude Code, branch `ui1-10-bulk-stage`); waits for the owner's `db:commit` of migration 000029 · Depends on: PADR-005 work kind · see `LEADSAKA_ADAPTATION.md` §5
First slice only: **change stage of Leads (Inquiries) by a list of ids, at most 200**. Owner decisions (2026-11-13, multiple choice): (1) two new tables in
`migrations/current.sql`, `inquiry.bulk_job` and `inquiry.bulk_job_item` (the work queue carries no payload and no per-record result); the migration is written
and reviewed here but the commit (`db:commit`) is the owner's, asked at that moment; (2) a NEW permission `inquiries.bulk` in code, checked IN ADDITION to
`inquiries.manage` for each record's Location; (3) a person-started bulk change behaves like many single changes (origin `user`, business events and automations
as for one change). Not in this slice: "all N matching" (needs a frozen id snapshot), assign, contacts, export (`export.run`), a lost stage (needs one lost
reason for all: allowed only if `lost_reason_id` is sent and valid, else refused), a per-tenant rate or plan limit (PADR-022 has no entry yet).
- [x] Contract, work kind `inquiry.bulk_stage` (pool d), the four routes and the new permission `inquiries.bulk` as above; no new Problem code
      (the suite pins 56); oasdiff clean. "A job is already running" is 409 `request_in_progress`; the job and its items are read by the
      STARTER only (anyone else, another tenant, an unknown id: the same 404). `test/inquiry-bulk-stage.test.ts` (35) and
      `test/inquiry-bulk-audit.test.ts` (13) pass; `npm test` 103 files, 1556 tests.
- [x] Migration (expand only, `migrations/current.sql`, schema version 29: `inquiry.bulk_job` with the requested ids, counters, cursor and one
      running job per tenant; `inquiry.bulk_job_item` one outcome per id, insert only; standard RLS; `crm_app` select + insert, update only the progress
      columns, no delete). `migration-reviewer`: safe to commit as 000029, no high or medium against the SQL. **The commit (`db:commit`) is the owner's:
      not done.** Until it is done `current.sql` is not empty and the schema-version test that follows `migrations/committed` stays red.
- [x] Isolation audit: no high. Mediums fixed tests first: (M1) job and items are read by the starter only (a Location-limited member could read another
      Location's results); (M2) a transient database error (SQLSTATE classes 40 and 08, 55P03, 57014) retries the batch instead of blaming a healthy record,
      an ordinary failure on one record is saved in its own transaction and costs no re-run of the others, 20 failures end the job `failed`, the abort signal
      is checked between records; (M3) the held-Contact rule now has tests. Also: a failed job writes an audit row, fenced on the claim (`stillClaimedIn`, a
      small addition to `src/platform/work`).
- [x] UI: Leads list row checkboxes, "N selected" bar, "Change stage" sheet (stage, lost reason, Preview, Apply, progress, the leads that were left as
      they were with a link). `tests/leads-bulk.spec.ts` (12).
- **Open, for the owner (recorded, not fixed):** (1) the migration commit above; (2) the dev seed roles do not hold `inquiries.bulk`, and no
      production path gives any admin permission to a role (see UI1-12): bulk is unusable outside tests until a role bootstrap exists; (3) lows from the
      audit: the module reads `platform.work_item` directly (L2); permission and Location are decided on data read before the row lock (L3: a Location change
      in that gap would be missed); losing `inquiries.manage` (but not `inquiries.bulk`) ends a job `done` with every item `not_permitted` instead of
      `cancelled` (L4); the 409 title says "Idempotency-Key" (L6); each item's audit row uses the id the caller sent, which for `not_found` may not exist
      in the tenant (L7); (4) later: an index `work_item (tenant_id, ref_type, ref_id) where state in ('ready','claimed')` as its own
      `--! no-transaction` migration (the orphan check has no fitting index); `bulk_job_item` is not on the `APPEND_ONLY` list in `tools/checks`
      (owner); a retention plan for the job tables; a `planned = cardinality(ids)` check; (5) not built: "all N matching", assign, contacts, export.

## UI1-11 Integrations hub and connector pages
Status: planned · Depends on: M3 (Unite), M4 (WhatsApp, inbound), M5 (Meta, forms), M11 (API keys) · see §6
- [ ] Hub with honest status; Unite EMR first (simulator), then WhatsApp, Meta Lead Ads, Google lead forms, telephony, email,
      inbound webhook (with test and execution history), API keys, AI providers (off).
- [ ] Secrets write-only; "Test connection" server-side; event log per connector.

## UI1-12 Custom fields (typed)
Status: done (2026-11-13; Claude Code, branch `ui1-12-custom-fields`) · Depends on: migration 000014 + `src/platform/fields` (the model is PADR-004, not PADR-053) · see §4
Backend first, NO migration (`platform.field_definition` serves it), NO new Problem code (the oasdiff gate; errors use `bad_request` with an `errors[]` code),
then the UI. Owner decisions (2026-11-13, multiple choice): (1) a NEW permission `custom_fields.manage`, in code, given to the workspace admin role
(tenants still cannot invent permissions, PADR-040); (2) order = CREATION order for now (no `position` column, so no reorder: a later task with its own
migration); (3) at most 100 custom fields per record type, enforced on create. Taken as defaults (say so if you disagree): the path is
`/v1/custom-field-definitions` as the accepted text says (05a:182); five types only (text, number, date, choice, yes/no = `boolean`); record types
contact, inquiry (Lead), company, deal; archive is one-way (no restore) and there is no dependency report before it, so the page WARNS in words; no change-feed
entry for definition changes (needs a migration); audit rows already exist.
- [x] `GET`, `POST`, `PATCH /v1/custom-field-definitions` as above (`src/platform/http/routes/custom-fields.ts`, contract in
      `api/openapi.yaml`; no migration, no new Problem code, the suite pins 56; oasdiff clean). The new permission
      `custom_fields.manage` is in `policy/catalogue.ts`. `test/custom-field-definitions-api.test.ts` (33) and
      `test/custom-field-definitions-audit.test.ts` (17) pass; `npm test` 101 files, 1508 tests.
- [x] Isolation audit (2026-11-13): no high finding; four mediums fixed tests first: (M1) a caller without the data tier
      permission (`sensitive_data.view`, `health_data.view`) cannot list or change a sensitive or health definition (PATCH
      403 after the 404, GET omits it); (M3) a new normal field has no permission, so a member whose role is scoped to one
      Location sees and writes it (before: only with `locations.view` tenant-wide, which silently hid it); (L3) the last
      active option of a required choice cannot be retired; (M2/L2) the contract says what really happens: archived values
      are kept but no longer shown on records, and "required" is checked on create and when cleared.
- [x] UI: Settings > Customisation > Custom fields (a tab per record type, add with a code that follows the name, edit
      label / required / filter / retire and add choices, archive with a warning). `tests/settings-custom-fields.spec.ts`
      (13) + the page in the responsive audit; `custom-field-rules.test.ts` (unit).
- **Open, for the owner (recorded, not fixed):**
  1. **Nobody can hold `custom_fields.manage` in production.** Only `tools/dev/seed.ts` and the role functions ever put a
     permission on a role: there is no tenant role template or operator grant path, so the same is true of `roles.manage`
     and `members.manage` (the Team and Roles pages of UI1-13 too). The seed has no admin role and `test/dev-seed.test.ts`
     pins its role as "nothing administrative". A reviewed bootstrap (a role template at provisioning plus a backfill
     migration) is needed before these Settings pages can be used outside tests.
  2. Archived values: the accepted PADR-004 text says "readable until purge"; the code (`canRead` fails closed on an
     archived field) keeps them but hides them. The contract now says so. Decide: change the policy, or amend PADR-004.
  3. A field with no permission is stored as the constant `record_access` because the column is NOT NULL (a migration
     could allow null); fields already stored with `locations.view` keep working as before (tenant-wide only).
  4. A Location-scoped member now sees new normal fields, so must fill in required ones when creating a record.
  5. Not built: reorder (needs a `position` column), restore, `datetime` and `reference` types, a dependency report
     before archive, a change-feed entry for definitions, readable/writable flags in the list answer (PADR-036 asks).

## UI1-13 Team, roles and permissions
Status: done (2026-11-13; Claude Code, branch `ui1-13-team-roles`) · Depends on: members list and role routes (none today) · `roles.manage`, `members.manage`
Backend first, NO migration (the existing tables serve it: `iam.membership`, `iam.role`, `iam.role_permission`, `iam.role_assignment`),
NO new Problem code (the oasdiff gate), then the UI. Design choices made here (recommended answers; none changes an accepted decision):
PADR-007/040 (roles, escalation blocked on every route), PADR-039/074 (a removed member loses access at the next request; work
already running may finish but its result is withheld).
- [x] `GET /v1/roles`, `GET /v1/members`, `PATCH /v1/members/{id}` as above (`src/platform/http/routes/members.ts`,
      contract in `api/openapi.yaml`, no migration, no new Problem code: the suite pins 56). `test/members-api.test.ts`
      (26 tests) and `test/members-lockout.test.ts` (10 tests) pass; `npm test` 98 files, 1455 tests.
- [x] Isolation audit (2026-11-13): no high finding. One medium (a tenant could be left with no admin) fixed with two
      rules, tests first: (a) you may only take away what you could give (PADR-040 mirrored), (b) a change that would leave
      no other active staff Membership holding `roles.manage` and `members.manage` at tenant scope is refused with 400
      `last_admin` (an `errors[]` code), serialised per tenant by an advisory lock. Lows fixed: removing a member voids its
      unused invites; one undecryptable stored e-mail gives that member `email: null` instead of a 500; the denial audit
      row names the target (id only).
- [x] UI: Settings > Workspace > Team (list, roles with Location scope, deactivate with a confirmation that says what
      happens to running work, reactivate with no roles) and Roles (read-only matrix). `tests/settings-team.spec.ts` (14),
      both pages in the responsive audit.
- **Open, for the owner (recorded, not fixed):** (1) production does not wire the invite service in `src/app/compose.ts`
  and `main.ts` (needs a mailer, keys and the app origin), so there the invite route does not exist and every member's
  e-mail reads `null`; the Team page then shows "Staff member" and says inviting is not available. (2) The shared request
  pipeline may touch the caller's own session row before the handler's lock: under a real race PostgreSQL can stop one
  of two simultaneous admin removals with a deadlock (500); safe (one side still wins and an admin remains) but not
  pretty. (3) `expires_at` of a role assignment is dropped when a set is replaced and expired rows are listed as current:
  harmless today because nothing writes an expiry. (4) A changed role's own permissions are not covered by the
  last-admin rule (no route does that yet). (5) Membership changes are in the audit log but not in the change feed.
- Not decided here, for the owner: the invite route does not yet use Idempotency-Key or If-Match (found by the scout); the
  change feed does not cover memberships; no notification to other admins on a denied escalation (PADR-040 asks for it).

## UI1-14 Lead distribution, lead forms, import/export, activity log
Status: planned · Depends on: M5, M12, M7

## UI1-15 Responsive and states audit of every main screen
Status: done (2026-11-12, branch `ui1-responsive-audit`) · Depends on: UI1-01
- [x] `tests/responsive.spec.ts`: the 15 main screens (Today, five record lists, Inbox, Calendar, Reports, six Settings
      pages) at phone 390, tablet 768, laptop 1280 and desktop 1920, in light and dark: heading drawn, no sideways page
      scroll, no serious axe violation, navigation reachable (sidebar from `md`, bottom bar and More sheet below), and the
      phone reaches every Settings page through More. 120 checks pass.
- [x] Found by looking at the screenshots (the tests passed): on a phone the Settings tables scrolled sideways and Rename
      and Retire were off-screen. Below `md` the managed lists are now cards (`ChoiceList`), tested at 390 wide.
- [x] The five Settings pages added in UI1-04, 05, 07, 08 and 09 are in the audit too (161 checks pass).
- [ ] Open: record lists (Leads, Contacts...) still scroll sideways inside their box on a phone. That is normal for a data
      table and rows open on tap, but a card layout for lists is a design decision for UI1-06.

## Close UI1
- [ ] `npm run ci` green; `ui-reviewer` clean; `docs/status/STAGE17.md` and this file match git; owner decision on PADR-076.
