# Tasks — M5 Meta lead ads and hosted forms (simulator first)

Status: APPROVED by the owner 2026-11-23 (PR #92); recommendations taken as given. Building on branch `m5-lead-ads`. Source: claude/14 §4 M5 (lines 136-139) and order note 187; A10 (`docs/status/PROOFS.md` line 20, gaps 50-51, 62); PADR-045 (`05c` 285-312; PADR-081 changes nothing for Meta, `05f` 1314), PADR-037 (`05c` 60-85; `05e` 116 "as recorded"), PADR-052 (`05d` 178-269), PADR-044 (`05c` 252-271), PADR-013 (`05a` 353-394), PADR-014 (`05a` 395-432), `05f` §7.1 items 15 and 17 (lines 514, 516); requirements CR-080, CR-081 (`02` 371-372), CR-032 (`02` 387), CR-102 (`02` 446); mapping rows `04` 469-475 and 503; blueprint `09` 547-572.
Format follows `docs/build/TASKS-M4.md`. Brief from `context-scout`, 2026-11-23. Next decision number: PADR-082. Migrations: 000038 is committed; **000039 is merged but not committed** (it is still in `migrations/current.sql`); M5 expects one migration, **000040**.

## Readiness (PADR-073)

A10 is "PARTIAL – criteria met except milestone-bound gaps"; its Meta-half gaps are tied to M5 below (real lead lister and sweep caller, `PROOFS.md` 50; hosted form, public key lookup and route-write role, `PROOFS.md` 51; rate limit and bot check "stored, not enforced", `PROOFS.md` 20). M4 is merged into `main` (PRs #89, #90, #91) but **not released to `prod`**: `docs/status/M4-CLOSE.md` §5 items 1 to 5 are open. M5 can be planned now; its build waits for owner items 1 and 2 below.

## Owner decisions and facts (recommendation first; taken as recommended unless the owner says otherwise)

| # | Decision | Recommendation |
|---|---|---|
| 1 | **Migration 000039 is still uncommitted** (M4-CLOSE §5 item 1). **2026-11-23: block 13 (the M5-05 tables) is appended to `current.sql` so M5 can be built; it must become 000040.** Split, by the owner (the agent's `db:commit` is refused by the permission system): `cp migrations/current.sql .local/m5.sql && git show origin/main:migrations/current.sql > migrations/current.sql && npm run db:commit -- --message "m4 whatsapp send inbox and settings"`, then make `current.sql` the block-13 part of `.local/m5.sql` with `set local lock_timeout = '5s';` and `schema_version` 40. Until then `a1-m4-coverage` is red (it pins 000039 to the eight M4 tables). Every M5 table would otherwise pile onto it in `current.sql` | Run `npm run db:commit` for 000039 **before M5-04 starts**; M5's tables go into 000040. Until then M5-02, M5-03 and the pure parts of M5-06 and M5-07 can be built (they need no table) |
| 2 | **Changes to `tools/checks/` (owner's area)**: (a) add the Meta connection table to `CONNECTOR_WRITES` so the Page connect writes routes with `crm_connector`; (b) let `repo-rules.ts` allow a second file to open a `crm_connector` transaction (the Meta connect command); (c) one approved policy in `db-catalog.ts` for the public hosted-form key lookup (`05f` §7.1 item 17: no tenant in the request, returns route identifiers only) | Approve all three; the agent drafts each change as its own commit and asks before committing |
| 3 | **No live Meta call in M5.** The platform needs one Meta developer app (one endpoint per vendor app, PADR-045), Meta business verification, App Review with Advanced Access for `leads_retrieval`, `pages_manage_metadata`, `pages_show_list`, `pages_read_engagement` (and `pages_manage_ads`, which Meta lists for review), and the clinic's Meta access (Q-043, `08b` 41) | Build simulator first, as M4: a `LeadAdsChannel` interface, a simulator and the real Graph client over a local fake, one contract suite for both. The owner starts the Meta app, business verification and App Review now (they take weeks); the demo on a Meta test Page is an owner action at M5-12 |
| 4 | Hosted-form bot check | A server-side honeypot field plus a minimum fill time plus the per-form and per-source rate limits, all enforced (today they are stored, not enforced). No third-party captcha in M5 (it would be a new sub-processor and a script on the clinic's site); a captcha such as Turnstile is a later decision if spam is seen. **Note 2026-11-23 (independent review):** the fill time is reported by the visitor's browser, so it stops naive bots only; the real guard is the enforced limits. A stronger check without a third party is a server-signed render token (the snippet fetches it on load; the submission must return it after 3 s and before it expires). Recommendation: ship with honeypot + limits, add the render token only if spam is seen |
| 5 | Location of a lead | One Page belongs to one tenant (`05a` 455). The Location comes from a mapped "which clinic" answer; when the form has none, from a default Location set on the connection; when neither, the Inquiry is created without a Location and listed for staff. **Built as:** a mapped clinic question answered blank or with a value the map does not know gives NO Location (listed for staff), never the default, so a lead is never placed in the wrong clinic. Confirm or change |
| 6 | Campaign, ad set and ad names | Store the ids (`ad_id`, `adset_id`, `campaign_id`, `form_id`, `is_organic`) from the lead; names only if the lead read returns them without an extra ads permission (to verify in M5-01). No ads-account permission is requested in M5 |
| 7 | Branching | One branch `m5-lead-ads` for the milestone, merged once by pull request (as M2 to M4). Per-task branches are the rule in `AGENTS.md`; say so if you want that instead |
| 7b | **Merge guard (2026-11-23).** M5-03 serves `POST /webhooks/meta` as soon as `CRM_META_APP_SECRET` and `CRM_META_VERIFY_TOKEN` are set, but until M5-06 the inbox processor only marks a Meta lead processed: it would never become a Contact and the sweep would then treat it as known | **Do not merge `m5-lead-ads` into `main` and do not set `CRM_META_*` anywhere before M5-06 (lead processing) is built.** The Meta app and App Review can start; only the two variables wait |
| 8 | Open from M4 that M5 does not need: the web bundle limit (about 464 kB against 420 kB), PADR-078, the Gallabox questions, the M4 `prod` release | Stay on `M4-CLOSE.md` §5. M5 adds a lazy Settings page only; the entry chunk must not grow |

Facts to verify from Meta's current documentation in M5-01 (not facts yet): how long Meta keeps leads readable; the webhook body maximum (`PROOFS.md` 62); the current Graph API version and its end date; whether the lead read returns ad, ad set and campaign names; the leads read rate limit per Page (Meta's retrieval guide gives a formula tied to leads of the past 90 days).

## What already exists (do not rebuild)

- `src/platform/inbound/index.ts`: `verifySignature` (HMAC over raw bytes), `resolveRoute`, `parkNotification`, `connectRoute` and `disconnectRoute`, `storeInboxEntry` (dedupe on tenant, system, vendor event id), `getHostedForm` and `validateHostedFormOrigin`.
- `src/platform/http/routes/webhooks.ts`: `POST /webhooks/meta` with signature, rate limit and event cap; `extractEvents` already turns `leadgen` changes into routable events. **Missing:** the `GET` subscription handshake (`hub.mode`, `hub.verify_token`, `hub.challenge`).
- `src/platform/inbound/sweep.ts`: the `inbound.sweep_leads` kind, the `VendorLeadLister` seam, `scheduleSweep`, the repeated-failure alert. **Missing:** the real lister, registration in `buildRuntime`, a caller at connect time; its header comment says "M11" and must say M5.
- `src/platform/inbound/process.ts`: `inbound.process_inbox`; Meta lead ads and hosted forms are only marked processed today. `src/platform/inbound/port.ts`: `InboundIdentityPort` (the platform does not import modules).
- `inbound.hosted_form` (migration 000010): form key, allowed origins, two rate limits, status. **Missing:** a public route, enforcement of the limits, a bot check, the key lookup policy.
- `crm_connector` role and the connection pattern of M4 (`src/platform/messaging/connection.ts`, `src/modules/integration/whatsapp-routes.ts`, the request table of M4-10); `src/platform/secrets/` (secret store seam).
- Inquiry first-touch (`src/modules/inquiry/commands.ts`): `campaign_id`, `adset_id`, `ad_id`, `form_id`, `organic`, written once in the create transaction; source `organic_social`.
- Service clients: `iam.service_client` and the service-client check in `src/platform/http/auth.ts`.
- **Not existing:** a PADR-037 mapping and unmapped-value store for forms (only the Unite maps exist), a Meta Graph client, a Page connection record, lead processing into Contact and Inquiry, a consent record from a form checkbox, the hosted-form route, the server-side form route.

## Rules for every M5 task

- `/new-tenant-table` for every table; standard RLS; A1 entry; another tenant's record answers the same 404. `isolation-auditor` after every task with data access.
- The Meta signature is checked over the raw bytes before anything is parsed or stored; the tenant comes from the routing table by Page id, never from anything else in the payload. A Page is connected to one tenant only; a second tenant is refused at connect time.
- Lead answers, phone numbers, e-mails, names, Page access tokens and the form key's secret part never reach logs, metrics, traces, URLs, work-item payloads, the change feed or audit data (A11 scan stays green). Work items hold IDs only. Parked items hold identifiers only.
- Phone and e-mail always go through the locale component and identity resolution, never straight onto a Contact (`05c` 66). Every lead is a new Inquiry, also for a known Contact (PADR-014). An unmapped answer never blocks the Inquiry: the raw value is kept for re-mapping and counted (`05c` 67).
- Records are created through the owning modules' interfaces with feed origin `integration` (`05c` 300). No consent is assumed: a consent record is written only when the tenant maps the checkbox as opt-in evidence (`05c` 83).
- Every Meta call goes through `LeadAdsChannel`; the Page token is kept only in the secret store and revealed only by the Graph client (boundary test). Every work kind declares every `WorkKind` field and is registered once. Time from the platform clock.
- Migrations expand only, in `migrations/current.sql` → `migration-reviewer` → `db:commit` (the owner decides). Synthetic data only. `npm run ci` before done; commits of 2-3 files, author Seeram Sandeep; screenshots are never committed.
- UI tasks: `modern-web-guidance` first, `/ui-check`, `ui-reviewer` with screenshots in light, dark and right-to-left.

---

## M5-01 Own-words check, Meta facts and the M5 decisions
Status: done 2026-11-23 (Claude Code): facts in `docs/status/META-LEADADS-FACTS.md`; own-words check asked, not counted (recorded in `STAGE17.md`); the owner approved the plan with its recommendations (PR #92); items 1 to 3 stay open with the owner · Depends on: none · Migration: no · Decisions: PADR-045, 037 · gate: own-words lead-ads-intake
Steps: (1) `/own-words-check lead-ads-intake` (why the webhook is only a pointer and the sweep is the safety net); (2) write `docs/status/META-LEADADS-FACTS.md` from Meta's current documentation: webhook payload, subscription handshake, signature header, lead fields (`field_data`, `custom_disclaimer_responses`, `ad_id`, `adset_id`, `campaign_id`, `form_id`, `is_organic`), form list and leads read with the `time_created` filter, permissions and App Review, rate limits, and the five "to verify" facts above, each with source and date; (3) the owner answers items 1 to 8 above.
- [x] Every fact has a source and a date; nothing unconfirmed is written as a fact. Evidence: `docs/status/META-LEADADS-FACTS.md` (sources S1 to S5; section 6 lists what Meta does not state and the safe build for each).
- [x] The own-words check is recorded in `STAGE17.md` (not counted).
Reviewers: none (docs).

## M5-02 `LeadAdsChannel`, simulator, Graph client over a local fake
Status: done 2026-11-23 (Claude Code): built, independently reviewed twice (one high, eight mediums found and fixed; re-checked CLOSED) · Depends on: M5-01 · Migration: no · Decisions: PADR-045, 020
Steps: define the interface (read one lead, list a Page's forms, list a form's leads since a time, read a form's questions, check lead access, subscribe and unsubscribe the Page to the app, read the Page's subscription); typed errors (auth, permission, rate limited, not found, unavailable); the simulator; the Graph client (base URL and version from configuration, token from the secret store, body cap, timeout, paging, `X-Business-Use-Case-Usage` read for rate limits); a local fake HTTP server; one contract suite run on both.
- [x] The contract suite passes on the simulator and on the client over the fake. Evidence: `test/leadads-contract.test.ts` (contract on both, Graph rules, mutation checks), `test/support/leadads-contract.ts`, `test/support/meta-graph-fake.ts` (returns only the fields asked for, refuses unknown filters). The reviewer's 20 mutations: all but six lows are caught.
- [x] The token is never in a URL, log or error text (planted-secret test); `reveal` is allowed only in the Graph client (boundary test updated). Evidence: the planted-value and Authorization-header tests; `test/secrets-boundary.test.ts`.
- [x] Paging is followed to the end with a page cap; a partial read is reported, never silently short. Evidence: page-cap test, the cursor-less `next` test (review H1), skipped items counted and alerted.
  Decisions taken in review: lists return pointers only (id, form, ad, time), the answers are read one lead at a time; lead access means reading a lead, not a form; unsubscribe never reports success it did not get; `not_found` at Meta is ambiguous, so callers retry and alert, never treat it as "deleted". Known limit: a form with more than 5,000 leads in 48 hours (50 pages of 100) cannot be swept in one run and alerts each hour. Not proven until the live demo: whether `adset_id`, `campaign_id` and `is_organic` are returned by the single-lead read (facts file section 6).
Reviewers: independent-reviewer.

## M5-03 Subscription handshake, real sweep lister, sweep registered
Status: done 2026-11-23 (Claude Code): built, isolation-audited (two mediums fixed, re-checked CLOSED: SAFE TO MERGE for its scope) · Depends on: M5-02 · Migration: no · Decisions: PADR-045 (`05c` 290, 297, 311)
Steps: `GET /webhooks/meta` answers `hub.challenge` only when `hub.mode=subscribe` and the verify token matches (constant-time; the token from configuration); the body maximum set from the M5-01 fact; `VendorLeadLister` implemented on `LeadAdsChannel` (lists the Page's forms each run, then each form's leads with `time_created` over 48 h); `inboundSweepKind` registered in `buildRuntime`; the "M11" comment fixed.
- [x] A wrong verify token answers 403 and stores nothing; a right one echoes the challenge. Evidence: `test/leadads-sweep.test.ts` (handshake block; rate limited per address).
- [x] A lead only in the vendor list is entered by the sweep with source `sweep`; a lead already in the inbox creates nothing (A10 e, d). Evidence: same file, "a lead whose webhook was lost comes back once".
- [x] A new form created between two runs is swept on the next run. Evidence: same file.
  Also built: `CRM_META_APP_SECRET`, `CRM_META_VERIFY_TOKEN`, `CRM_META_APP_ID`, `CRM_META_GRAPH_VERSION` (default v27.0); `/webhooks/meta` is mounted only when they are set; the Gallabox receiver now needs its own park key (the Meta secret no longer switches it on). From the isolation review: the resolver gets the work item's tenant and route; the sweep re-reads the route before storing (a Page disconnected mid-run stores nothing); a throttled vendor is asked again at the time it names; the vendor budget (240 s) reaches every request.
Reviewers: isolation-auditor.

## M5-04 Page connection, routes and migration 000040 (part 1)
Status: todo · Depends on: M5-03, owner items 1 and 2 · Migration: **000040** · Decisions: PADR-045 (`05c` 294), `05f` §7.1 item 15
Steps: table `integration.meta_page_connection` (tenant, route, Page id, Page name, token secret reference, default Location, status, health, last success); the connect flow: the admin signs in with Facebook Login for Business (simulated), the callback checks lead access on the Page, then the `crm_connector` command writes the route and the connection, subscribes the Page to the app and schedules the sweep; pause, reconnect (new token) and remove; admin routes as asynchronous requests (as M4-10, because a request cannot use `crm_connector`); permission `integrations.manage`.
- [ ] A second tenant connecting a routed Page is refused at connect time with the same answer as an unknown Page (A10 c).
- [ ] Remove unsubscribes the Page, deletes the token from the secret store and ends the sweep; the route stops routing.
- [ ] A paused tenant still stores leads; processing waits (A10 f).
Isolation cases: another tenant's connection id answers 404 on every route. Reviewers: isolation-auditor, migration-reviewer.
Condition from the migration review of M5-05: form maps and unmapped answers are keyed by `inbound.route.id`, and a route row never changes (a disconnect is final, a new connect makes a new route). Reconnect with a new token must keep the same route; a remove-then-connect of the same Page copies the maps to the new route in the connect transaction (or the screen says that Remove clears the maps).
Conditions handed on by the M5-02 and M5-03 reviews: (a) the sweep's `LeadAdsResolver` reads the route's ACTIVE connection with `withTenant(tenantId)` joined by route id, takes the secret reference from that row only, checks the row's Page id, and never keys a cache by Page id alone; a disconnected or stale route never resolves (add a two-tenant test and a stale-route test); (b) Remove must have a path when the token is dead or revoked (unsubscribe then throws): stop routing and the sweep, delete the token, record "unsubscribe not confirmed" and alert; (c) `checkLeadAccess` reads the first listed form's leads, so a stale first form gives `not_found` for a real Page: try the next form or treat it as unconfirmed.

## M5-05 Form mapping and unmapped answers (PADR-037), migration 000040 (part 2)
Status: built 2026-11-23 (Claude Code), admin routes included (`src/modules/integration/form-routes.ts`: hosted forms, field maps, unmapped list; 14 tests in `test/form-settings-api.test.ts`); waiting for the final isolation audit. Earlier: Status: tables and store built 2026-11-23 (Claude Code): `inbound.form_field_map` and `inbound.unmapped_answer` (pending migration, to be 000040; one row per lead, field and reason; hosted forms use the form id `hosted`), `src/platform/inbound/form-map-store.ts`, erasure hook and merge mover, 17 tests in `test/form-map-store.test.ts`; isolation audit and migration review done, their fixes in (raw answers only with a Contact, guarded checks). The admin routes follow · Depends on: M5-04 · Migration: **000040** · Decisions: PADR-037 (`05c` 65-67, 79-83)
Steps: tables `integration.form_field_map` keyed by (source, connection or hosted form, form id, field key) with a target exactly as `FieldTarget` in `src/platform/inbound/form-mapping.ts` (`contact` field through identity resolution, `inquiry_field` with options, `location` with its value table, `ignore`) plus consent targets (`consent` with channel, `ignore`); load it into null-prototype objects (a key may be `__proto__`); re-mapping an unmapped checkbox later never creates consent after the fact; re-mapping an unmapped field to a `contact` target re-runs identity resolution for that lead's Contact (a phone first kept raw is not lost); the raw-value store accepts an empty list (a blank clinic answer) and `integration.unmapped_answer` (raw value kept, form, field, count, first and last seen); form questions read through `LeadAdsChannel` so new forms and questions appear as unmapped; admin routes to list, map and re-map; an alert to the tenant admin on a new unmapped field.
- [ ] Mapping is keyed by field key, never by label; a renamed label keeps its mapping.
- [ ] An unmapped answer does not block the Inquiry; it is listed with a count and can be re-mapped later (exit: "unmapped answers listed").
- [ ] No option is created by itself for an unknown answer value.
Isolation cases: maps and unmapped answers of tenant B are invisible to A. Reviewers: isolation-auditor, migration-reviewer.

## M5-06 Lead processing into Contact and Inquiry
Status: built 2026-11-23 (Claude Code): `src/platform/inbound/lead-processing.ts` (read the lead outside any transaction, then one write; not connected holds the lead hourly; a disconnected Page or an unreadable lead goes to the clinic dead letters), `src/app/lead-intake.ts` (identity by phone or e-mail, erased refused, a new Inquiry with attribution, consent on its point only, mapped custom values on unrestricted fields only), 11 tests in `test/lead-processing.test.ts`; Meta leads wait for M5-04's resolver in production. Earlier: Status: pure part built 2026-11-23 (Claude Code): `src/platform/inbound/form-mapping.ts` (`applyFormMap`, 27 tests in `test/form-mapping.test.ts`; two independent review rounds, all high and medium fixed); processing waits for M5-05 · Depends on: M5-05 · Migration: no · Decisions: PADR-014, 037, 052, 031, 048, `05c` 296, 300
Condition from the M5-03 isolation review: before `readLead`, processing checks that the entry's route is still active and uses that route's own connection (covers entries stored moments before a disconnect).
Open from the M5-06 and M5-08 isolation audits (all low, by choice): re-mapping a field to a `contact` target does not yet re-run identity resolution (the listed raw values are cleared instead); dead-lettered website entries keep their payload until handled (a retention purge is needed); the same submission id with another body is accepted and dropped (audited as a duplicate); a missing lead wiring only marks entries processed (tests rely on it); the payload grant covers every inbox system; unmapped rows recorded before a field became restricted keep their samples.
Conditions from the independent review of the pure part (fixed there: single phone and e-mail, consent bound to its contact point, tenant `contact` target, non-text values, case-variant keys, blank clinic answer): processing creates no Contact when `identified` is false; checks a mapped Location id exists in the tenant before writing it; needs a rule for several `inquiryFields` with one key (single-value fields take the first, the rest unmapped) and turns a type failure into an unmapped entry, never a throw; the standard key list (`STANDARD_FIELDS`) is confirmed against a live Meta form at the demo; if the locale component rejects the phone (or e-mail), or identity resolution makes no contact point, no consent record is written and the box is listed; only a phone or an e-mail identifies a person (a name alone creates no Contact: it could never be matched again).
Steps: the `inbound.process_inbox` branch for `meta_leadgen`: read the lead through `LeadAdsChannel` (the webhook is only a pointer); resolve identity through `InboundIdentityPort` (phone and e-mail normalized by the locale component; erasure ledger and objection checked); create or match the Contact, always a new Inquiry with first-touch (`ad_id`, `adset_id`, `campaign_id`, `form_id`, organic flag, Page) and provenance `captured`; apply the map; write a consent record with source `meta_lead_form` only when the checkbox is mapped as opt-in evidence; keep unmapped answers; the `leadgen_id` as an External Reference (per-tenant unique). A lead the vendor no longer returns is retried, then marked and alerted, never lost silently.
- [ ] A test lead becomes Contact + Inquiry with attribution within one processing run (exit).
- [ ] The same lead from webhook and sweep creates one Inquiry (A10 d).
- [ ] A lead for an erased person creates nothing and is counted, identifiers only.
- [ ] No consent record without the mapped checkbox; with it, one record with its source.
Reviewers: isolation-auditor, independent-reviewer.

## M5-07 Hosted form endpoint
Status: pure part built 2026-11-23 (Claude Code): `src/platform/inbound/hosted-submission.ts` (body contract, honeypot, 3-second fill time, caps) and `RateLimiter.hostedForm` (per form and per source, from the form's settings), 10 tests in `test/hosted-submission.test.ts`; the route waits for owner item 2 (c) · Depends on: M5-05, owner item 2 (c) · Migration: 000040 if a column is needed · Decisions: PADR-045 (`05c` 299), `05f` §7.1 item 17, CR-081
Steps: `POST /v1/public/forms/{form_key}/submissions`: key lookup through the one approved policy (route identifiers only); `Origin` must be in the allowed list; per-form and per-source rate limits enforced (the platform rate limiter); honeypot and minimum fill time; body and field caps; stored in the same inbox with `hosted_form`; processed by the M5-06 path with the hosted form's map; a client submission id makes a resubmission create nothing. CORS answers only allowed origins.
- [ ] A bad origin, an unknown or disabled key and an over-limit source are refused and store nothing (A10 g).
- [ ] A filled honeypot or a too-fast submission is accepted with the same answer and dropped (no signal to the bot).
- [ ] Unknown key and another tenant's disabled key answer the same.
Conditions from the independent review of the pure part (fixed there: submission id and fill time required, limits fail closed): store the submission as `<hosted_form_id>:<submission_id>`; set the route's own `bodyLimit` (64 KiB), not Fastify's 1 MiB default; the drop answer equals the accept answer (body, status, headers); count drops per form and reason (identifiers only) with an alert on the drop ratio; key IPv6 sources by /64 and keep per-form buckets out of the limiter's eviction (a flood of new sources can evict them today); refuse a submission that `applyFormMap` marks not identified.
Reviewers: isolation-auditor.

## M5-08 Server-side forms through service clients
Status: built 2026-11-23 (Claude Code): `POST /v1/form-submissions` (`src/modules/integration/form-submission-route.ts`, service clients with `forms.submit`, Idempotency-Key, the form found by key in the token's tenant; a different body with a used key answers 422 as the API rules say, not 409), `src/platform/inbound/hosted-processing.ts` (a submission becomes a Contact and an Inquiry, source website; the stored answers are cleared once processed, migration block 13e), 11 tests in `test/form-submissions-api.test.ts` · Depends on: M5-06 · Migration: block 13e (one column grant) · Decisions: PADR-044, 013, `05c` 299
Steps: `POST /v1/form-submissions` for a service client with permission `forms.submit`, an `Idempotency-Key` and the tenant's submission id; same inbox, same processing and mapping (source `website`); OpenAPI updated (additive).
- [ ] The same submission twice creates one Inquiry; a different body with the same key answers 422 (the API rules; PADR-013).
- [ ] A client without `forms.submit` answers 403; a client of tenant B cannot write into A.
Reviewers: isolation-auditor.

## M5-09 Settings: Meta lead ads, form mapping, hosted forms
Status: partial 2026-11-23 (Claude Code): the website-forms half is built (`apps/web/src/screens/settings/lead-forms*`: forms list, create and edit, key and embed code, the mapping screen with the unmapped list; 64 Playwright specs and 10 unit tests; lazy chunk about 10.6 kB, entry chunk unchanged); ui-reviewer findings being fixed. The Meta half (connected Pages with health, connect, pause, reconnect, remove) waits for M5-04 and a route list endpoint; the page says Meta Pages cannot be connected yet. The view-only state needs the API to expose the caller's permissions (no settings page has it). Earlier: todo · Depends on: M5-04, M5-05, M5-07 · Migration: no · Decisions: PADR-070, 037
Steps: a lazy Settings page "Lead forms": connected Pages with health and last success, connect, pause, reconnect, remove; per form the mapping screen with the unmapped list and counts; hosted forms with key, allowed origins, limits and the embed snippet; every state designed (empty, loading, error, waiting for Meta, no permission).
- [ ] Specs in light, dark and right-to-left, keyboard, phone width; no personal data in the URL or title.
- [ ] The entry chunk does not grow.
Reviewers: ui-reviewer.

## M5-10 A1 coverage and A10 Meta half on product code
Status: todo · Depends on: M5-03 to M5-08 · Migration: no · Decisions: PADR-073
Steps: A1 entries for every new table; A10 criteria (a) to (g) each mapped to a passing test on product code; the privacy scan with planted lead answers and tokens; five runs of the inbound proofs.
- [ ] Each A10 Meta criterion names its test; `docs/status/PROOFS.md` updated with evidence.
Reviewers: proof-runner, independent-reviewer.

## M5-11 Exit: demo, review, close
Status: todo · Depends on: M5-10 · Migration: no · Decisions: claude/14 §4 M5 exit
Steps: demo on the simulator: a test lead becomes Contact + Inquiry with attribution within minutes; a dropped webhook is swept back; unmapped answers are listed; a hosted-form and a server-side submission; independent milestone review; `docs/status/M5-CLOSE.md` with gaps and the owner list; the live demo on a Meta test Page is the owner's (item 3).
- [ ] Every exit sentence of claude/14 M5 has evidence.
Reviewers: independent-reviewer.

## Risks

- Meta App Review and business verification take weeks and can be refused; the build does not wait, the live demo does.
- A Page token expires or loses permission silently: health from the last successful read, the sweep's failing alert, and a "reconnect" state on the page.
- Spam on the hosted form without a captcha: limits plus honeypot first; measure before adding a third party.
- Meta changes the Graph version yearly: the version is configuration, and the daily contract check pattern of M3 can be reused later.

## Deferred (and why)

- Ads-account reads (campaign spend, names through the ads API): not needed for first-touch ids; M7 dashboard 5 decides.
- Click-to-WhatsApp referral: M4 (Gallabox) scope, not M5.
- Lead quality feedback to Meta (Conversions API for CRM): not in claude/14 M5.
