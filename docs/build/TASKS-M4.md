# Tasks — M4 Inbound pipeline and WhatsApp (simulator first)

Status: PLANNED 2026-11-16 (draft for the owner's approval; no code yet). Source: claude/14 §4 M4 (lines 131-134), A10 (14:52), message category rules (14 §5.1, 197-211); PADR-045 (`05c` 285-311), PADR-048 as amended (`05c` 374-399, `05e` 219 and 234), PADR-035 (`05c` 5-29, `05e` 114), PADR-014 (`05a` 395-432), PADR-028 (`05b` 277-299), PADR-031 (`05b` 364-390, `05e` 278 and 317), PADR-052, PADR-020 (`05b` 29-48), PADR-062 (`05e` 280-286), PADR-078 (`05f` 943-950); `docs/status/PROOFS.md` A10 (line 20, gaps 49-50, 62).
Format follows `docs/build/TASKS-M3.md`. Brief from `context-scout`, 2026-11-16.

## Readiness (PADR-073)

A10 is "PARTIAL – criteria met except milestone-bound gaps" and every open gap is tied to a task below (G1 to G6). A1, A3, A4, A5 and A11 are PARTIAL with their gaps tied to milestones; A4 stays PARTIAL to M6. M3 is merged into `main` (PRs #82 and #83). The own-words check "Webhooks" was asked on 2026-11-16 and not answered in the owner's own words (not counted; the owner said to go on with the recommended answers; recorded in `STAGE17.md`).

## What already exists (do not rebuild)

- `src/platform/inbound/`: signature check, routing table (`inbound.route`), parking, inbox, `inbound.process_inbox` work kind, template registry (`registerTemplate`, `applyMetaCategory`, `canSendTemplate`), consent and opt-out (append-only), conversation window (`isWindowOpen`), WhatsApp connection record; migration 000010 (and 000011).
- `POST /webhooks/meta` (`src/platform/http/routes/webhooks.ts`): signature, rate limit, event cap.
- `src/modules/conversation/` (M1 shell with first-touch fields); `src/modules/contact/` (shared contact points, relationships, marketing guards); `src/modules/task/` and `deadlineTasksForStricterTemplate` (M1-12).
- `src/platform/secrets/` (M3 secret store), `src/platform/automation/` (engine), `src/platform/parameters/`, `src/platform/locale/`, `src/platform/limits/`.
- **Not existing:** a Cloud API client, any send path, delivery-status handling, template sync from Meta, a messaging module, a shared inbox (the screen is a mock, `05f` 958), the narrow route-writing role (`05f` 514), the absence-of-traffic alert, the two Meta facts below.

## Owner decisions and facts (recommendation first; taken as recommended unless the owner says otherwise)

| # | Decision | Recommendation |
|---|---|---|
| 1 | Branching | One branch `m4-whatsapp` for the milestone, merged once by pull request (as M2 and M3; GitHub checks have not run on those). Per-task branches are the rule in `AGENTS.md`; say so if you want that instead. |
| 2 | Live Meta | **No live call to Meta in M4.** Every effect goes through a `WhatsAppApi` interface; a simulator and an HTTP client over a local fake implement it. The demo on a Meta **test number** is an owner action at M4-12 (needs the Meta app, the test number and a tunnel); the exit is also met on the simulator. |
| 3 | PADR-078 (PROPOSED): quick booking from a Conversation moves into M4 with the shared inbox | Accept (M4-09). |
| 4 | Meta facts owed before build (`05f` 563): the webhook body maximum and whether a `wamid` encodes the phone number | M4-01 reads Meta's current documentation and cites it; anything Meta does not state is listed for the owner and the safe choice is built (treat the wamid as personal data: park a hash). |
| 5 | Route creation off `crm_app` (`05f` 514) | A narrow role, in migration 000037, used only by the vendor sign-in callback (M4-03). Needs the owner's `db:commit` (standing authorisation of 2026-11-14 applies only if repeated; the agent asks again if the permission system refuses). |
| 6 | Storage region | Set per number at registration from the tenant's country where Meta offers it, else none (PADR-048 amendment). Meta's list of regions is read in M4-01; India and UAE are the launch tenants. |
| 7 | Message categories and prices | Re-check Meta's categorization and pricing pages before templates are written (14:199; MASTER_PROMPTS 217); cite them in the task file. |
| 8 | Per-conversation caps (05e §12.1) | M6, not M4. M4 only counts sends so M6 can enforce. |
| 9 | Open from M3 and M2 that this milestone does not need: PADR-079 accept, erased-patient rule, PADR-041 region, the `release/M1..M3` tags | The owner's list stays in `M3-CLOSE.md` §5 and `M2-CLOSE.md` §6. M4 does not wait for them. |

Facts the owner must supply later (not needed to build): Q-042 the first tenant's WhatsApp number; Q-043 Meta access; the Tech Provider application and app review (go-live prerequisites, 14:81).

## Rules for every M4 task

- `/new-tenant-table` for every table; standard RLS; A1 entry; another tenant's record answers the same 404, byte for byte. `isolation-auditor` after every task with data access.
- The tenant comes from the route (phone number ID), never from the payload. The webhook body is never parsed before the signature is checked on the raw bytes.
- Message text, phone numbers, names and `wamid` values never reach logs, metrics, traces, URLs, work-item payloads, the change feed or audit data (A11 scan stays green). Work items hold IDs only.
- Every work kind declares every `WorkKind` field and is registered once in `src/platform/runtime/index.ts`. Time from the platform clock.
- One outbound send path; a consent check on the effective category inside it; no caller sends around it (a repo-rule test).
- Every effect on Meta goes through `WhatsAppApi`. Secrets only through the secret store, revealed only by the Cloud API client (boundary test).
- Migrations expand only in `migrations/current.sql` → `migration-reviewer` → `db:commit` (the owner decides). Expected: 000037 (M4-03), 000038 (M4-06 if the send table is new).
- Synthetic data only; no real patient number anywhere. `npm run ci` before done; commits of 2-3 files, author Seeram Sandeep, no AI or Co-Authored lines; screenshots are never committed.
- UI tasks: `modern-web-guidance` first, `/ui-check`, `ui-reviewer` with screenshots in light, dark and right-to-left.

---

## M4-01 Meta facts, the category pages, and the M4 decision draft
Status: todo · Depends on: none · Migration: no · Decisions: PADR-045, 048, 035; owner row 4 and 7
Steps: (1) read Meta's current Cloud API pages (webhook payload limits and retries, the `wamid` format, storage regions, categorization, pricing, the 24-hour window, template statuses and the re-categorization webhook, referral object) and record each fact with its source and date in `docs/status/META-CONTRACT-FACTS.md`; (2) list what Meta does not say as owner questions; (3) if a fact changes an accepted decision, draft a PROPOSED PADR (next number PADR-080) through `decision-recorder`; (4) set the webhook body limit and the parking rule from the facts.
- [ ] Every fact has a source URL and a date; no assumption is written as a fact.
- [ ] The 1 MiB body limit in `webhooks.ts` is either confirmed or changed with a test.
Reviewers: independent-reviewer.

## M4-02 Inbound hardening: parking, absence alert, signature and dedupe proofs
Status: todo · Depends on: M4-01 · Migration: no · Decisions: PADR-045 · Closes A10 gap G2 and G3
Steps: (1) parked notifications hold identifiers only (hash of the `wamid` if M4-01 says it can hold a number); (2) a per-number absence-of-traffic alert (a work kind with a real lister; the lead-ads sweep stays M5); (3) tests for every A10 inbound criterion on product code: bad signature 401 and nothing stored, unknown number parked with identifiers only and 200, a second tenant cannot connect a routed number, a duplicate message ID creates nothing, a paused tenant's notifications are stored and not processed.
- [ ] `test/inbound-hardening.test.ts` covers each criterion above; mutation checks (signature after parsing; tenant from payload; dedupe removed) each fail a named test.
- [ ] An alert fires for a number silent beyond its window and clears when traffic returns (clock-driven).
Isolation: webhook-route coverage (the M2 file has none): tenant B's number never stores into tenant A's inbox. Reviewers: isolation-auditor.

## M4-03 Connection onboarding, route writes and migration 000037
Status: todo · Depends on: M4-02 · Migration: **000037** · Decisions: PADR-048 (storage region), PADR-045 (routes written only after the authorization flow), `05f` 514 · Closes G4
Steps: (1) the narrow role that may write `inbound.route` (grants only, no BYPASSRLS, owns nothing); (2) the vendor sign-in callback (`/oauth/meta/callback` or the existing path) creates the connection and its route, stores the token in the secret store, and records the storage region from the tenant's country; (3) admin routes to list, pause, reconnect and remove a WhatsApp connection; offboarding removes routes and releases the number (PADR-031); (4) the `WhatsAppApi` interface and a simulator.
- [ ] `crm_app` cannot insert or update `inbound.route`; the callback role can, and only after a verified state parameter.
- [ ] A second tenant claiming a routed number is refused; the response never says whose number it is.
- [ ] The token never appears in a response, a log or the database (boundary test as in M3).
Isolation: not-yours, unknown and malformed connection ids answer the same 404. Reviewers: migration-reviewer, isolation-auditor.

## M4-04 Cloud API client behind `WhatsAppApi`
Status: todo · Depends on: M4-03 · Migration: no · Decisions: PADR-048, 020
Steps: an HTTP client with an injected `fetch` for send (text, template), template list, media metadata, and the health call; typed errors (auth failure, blocked number, rate limit, template paused); no URL, token, number or text in any error or log; one contract suite runs against the simulator and the client over a local fake that uses its own literal wire names.
- [ ] One contract suite, two implementations.
- [ ] Log-capture test: no token, number or message text in any log line or error message.
- [ ] `reveal` is called only by the client (repo-rule test).
Reviewers: independent-reviewer, isolation-auditor.

## M4-05 Inbound processing: conversations, identity, shared-number holds, referral, opt-out
Status: todo · Depends on: M4-02 · Migration: no · Decisions: PADR-014, 028, 031, 052, 048 (opt-in and opt-out), `05e` 278 and 317
Steps: extend `inbound.process_inbox` so a stored message (a) finds or creates the Conversation per (connection, contact point); (b) resolves identity: exactly one match attaches; none creates a Contact with origin `integration`; ambiguous or a shared number goes to a staff hold and shows no household member to another; (c) stores the click-to-WhatsApp referral as first touch once; (d) handles the opt-out and opt-in keywords (the platform list; append-only records; survives erasure); (e) opens the 24-hour window; (f) emits `message.received` to the outbox (origin `integration`); (g) a suspended tenant gets at most one holding reply per Conversation in 24 hours, nothing else, and a maintenance hold holds everything.
- [ ] A message from a number shared by a mother and a child is held and attached to neither; staff resolve it.
- [ ] STOP creates an opt-out at once; a marketing send after it is refused (see M4-07); opt-out survives an erasure of the Contact.
- [ ] A referral is stored once and never overwritten by a later message.
- [ ] Inbound handled within one minute in a clock-driven test (exit criterion).
Isolation: a contact point of tenant A never attaches to a Contact of tenant B. Reviewers: isolation-auditor, independent-reviewer.

## M4-06 Templates: registry sync, effective category, health, deadline tasks (migration 000038 if a table is needed)
Status: todo · Depends on: M4-04, M4-05 · Migration: **000038** only if the template status history needs a table · Decisions: PADR-048, 035, `05c` 381-382, 14 §5.1 · Closes G1
Steps: (1) a work kind pulls template status and category per connection and applies `applyMetaCategory`; (2) effective category = the stricter of the platform's and Meta's; (3) a paused, disabled or re-categorized template blocks only its own sends; (4) for each affected Booking, one staff task due before the appointment (`deadlineTasksForStricterTemplate`, now with the real `metaCategory` and the M1-12 follow-up that one erased or merged Contact must not stop the batch); the tenant admin is alerted once; the CRM never relabels to get through; (5) connection health: an auth failure or blocked number marks the connection unhealthy and pauses its sends with alerts to named owners.
- [ ] A re-categorized template blocks only its sends, creates one deadline task per affected booking, and alerts the admin once (A10).
- [ ] One erased and one merged Contact in a batch do not stop the others.
- [ ] A held send after repair goes out at most once, and only if still useful.
Reviewers: isolation-auditor, independent-reviewer.

## M4-07 Outbound send path, categories and delivery status
Status: todo · Depends on: M4-06 · Migration: no (or 000038) · Decisions: PADR-035, 048, 020, 031, `05e` 114
Steps: (1) one send function: connection chosen in the job's tenant transaction from the Booking's Location, never a fallback to another connection or a platform number, none valid puts the booking in `needs_attention`; (2) categories reply, transactional and deferrable; consent checked on the effective category; the API answers 422 `consent_missing` for marketing without consent; (3) free-form text only inside the 24-hour window, otherwise a template; (4) deferrable sends are work items with `not_before` and `drop_after` and the contact-time preference (the most restrictive window for a shared contact point, deduplicated per point); reminders for booked appointments are transactional and never deferred; (5) delivery status handling, never moving backwards; a failed transactional message becomes a staff task; (6) a repo-rule test: nothing outside this path calls `WhatsAppApi.send`.
- [ ] Marketing without consent: 422 `consent_missing`; transactional and reply pass; free-form outside the window is refused.
- [ ] A delivery status "sent" after "read" does not move the state back.
- [ ] Opt-out stops marketing at once, including sends already queued (exit criterion).
- [ ] Per-send counters exist for M6's caps (05e §12.1); no cap enforced here.
Isolation: a send never uses another tenant's connection even if the Location id is forged. Reviewers: isolation-auditor, independent-reviewer.

## M4-08 Shared inbox API: list, read, assign, reply, resolve holds
Status: todo · Depends on: M4-05, M4-07 · Migration: no · Decisions: PADR-014, 028, 13 (permissions), `05f` 958
Steps: Conversation routes under `src/modules/conversation/` for list (filters: mine, unassigned, held, needs reply), read (messages page by cursor, no totals), assign and unassign, reply (through the one send path), mark resolved, resolve a hold (pick the Contact); field visibility enforced at the one point; Idempotency-Key and If-Match; additive OpenAPI only (check with oasdiff in docker; new Problem codes trip the GitHub gate, so reuse existing codes).
- [ ] Reply outside the 24-hour window answers with a clear code and offers templates.
- [ ] Another tenant's Conversation answers 404 byte-identical; a user without the permission sees none.
- [ ] oasdiff: no breaking change.
Reviewers: isolation-auditor, independent-reviewer.

## M4-09 Shared inbox screens and quick booking from a Conversation
Status: todo · Depends on: M4-08, M2 calendar · Migration: no · Decisions: PADR-070 staff UI, PADR-078
Steps: replace the mock inbox: list with filters, thread with the 24-hour window state, composer with template picker, assignment, hold resolution, opt-out badge, referral shown as first touch; quick booking from a Conversation (PADR-078) reusing the M2-11 quick booking. All states designed (empty, loading, error, offline, forbidden); strings through i18n; no personal data in URLs, titles or browser storage; the bundle budget (420 kB) is checked, split lazily.
- [ ] Playwright: a11y in light, dark and right-to-left; keyboard; phone width; network spec (no third-party request).
- [ ] `/ui-check` and `ui-reviewer` with screenshots (kept local).
Reviewers: ui-reviewer.

## M4-10 Settings: WhatsApp connection, templates, preferences
Status: todo · Depends on: M4-06, M4-09 · Migration: no · Decisions: PADR-035 (contact-time preference, Build for launch), 048
Steps: a Settings > Integrations > WhatsApp page (status, number, region, health, pause, reconnect, template list with effective category and why); contact-time preference per Contact and the tenant default; the Integrations overview shows the real state.
- [ ] Page tests and the Playwright specs as in M4-09; a re-categorized template shows its blocked sends.
Reviewers: ui-reviewer.

## M4-11 A1 coverage and proof re-runs on product code
Status: todo · Depends on: M4-03 to M4-10 · Migration: no · Decisions: PADR-073
Steps: A1 entries for every new table, route, work kind, webhook and feed consumer; re-run A3 (new work kinds), A5 (integration-origin entries), A10 (WhatsApp half) and A11 (privacy scan with message text, numbers and `wamid`) five times each via `proof-runner`; update `docs/status/PROOFS.md` with evidence; labels honest (A4 stays PARTIAL to M6).
- [ ] Each proof green five times in a row, summary lines recorded.
- [ ] No criterion called closed for more than its tests prove.
Reviewers: proof-runner, independent-reviewer.

## M4-12 Exit: demo, review, close
Status: todo · Depends on: M4-11 · Migration: no · Decisions: 14 §4 M4 exit
Steps: a simulated day on the real app: inbound handled within 1 minute; a re-categorization creates tasks; an opt-out stops marketing; the owner-run demo on a Meta test number if the owner supplies it; `docs/status/M4-CLOSE.md` (readiness table, gaps, owner list); independent milestone review; `/stage-close M4`.
- [ ] `node tools/orchestrate/run.ts milestone M4` has no FAIL; `npm run ci` green except named known reds.
- [ ] Owner list written: Q-042, Q-043, Tech Provider review, PADR-078 acceptance, any new PADR.
Reviewers: independent-reviewer.

## Risks

- A `wamid` that encodes the phone number would break identifiers-only parking: M4-01 decides before M4-02.
- Identity resolution on a shared number can disclose one household member to another: held until staff resolve, tested on mother and child.
- The send path is the one place a mistake reaches a real patient: one function, consent inside it, repo-rule test, no live Meta call in M4.
- Template categories change on Meta's side without warning: only that template's sends block, never a relabel.
- The web bundle was 410.54 kB at the M3 close against a budget of 420 kB (raised on 2026-11-15; measure it again at M4-09): the inbox must load lazily or the owner raises the budget again.

## Deferred (and why)

Per-conversation caps and the notification-type catalogue (M6, PADR-062); Meta lead ads, the leadgen sweep and hosted-form limits (M5); ad-level attribution reports (M7); tenant-pays-Meta onboarding (M10); the Tech Provider application and live number registration (owner, go-live); outbound media and voice (not in the M4 scope).
