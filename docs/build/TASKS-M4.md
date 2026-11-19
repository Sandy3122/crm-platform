# Tasks — M4 Inbound pipeline and WhatsApp (Gallabox first, simulator first)

Status: REPLANNED 2026-11-19 for the Gallabox native integration (draft for the owner's approval; no code yet).  Second pass over the Gallabox documentation done the same day (facts file section 11): see PADR-081 items 5, 9 and 11. The 2026-11-16 plan assumed the direct Meta Cloud API; the owner's direction of 2026-11-19 is Gallabox first behind a provider-neutral `MessagingChannel` (PADR-081, PROPOSED). Gallabox facts: `docs/status/GALLABOX-CONTRACT-FACTS.md` (API documentation read 2026-11-19; nothing called live). Source: claude/14 §4 M4 (lines 131-134), A10 (14:52), message category rules (14 §5.1, 197-211); PADR-045 (`05c` 285-311), PADR-048 as amended (`05c` 374-399, `05e` 219 and 234), PADR-035 (`05c` 5-29, `05e` 114), PADR-014 (`05a` 395-432), PADR-028 (`05b` 277-299), PADR-031 (`05b` 364-390, `05e` 278 and 317), PADR-052, PADR-020 (`05b` 29-48), PADR-062 (`05e` 280-286), PADR-078 (`05f` 943-950); `docs/status/PROOFS.md` A10 (line 20, gaps 49-50, 62).
Format follows `docs/build/TASKS-M3.md`. Briefs from `context-scout`, 2026-11-16 and 2026-11-19. Decision numbers: PADR-081 is this change; the next free number is PADR-082. Migrations: 000037 is taken by M8; M4 uses 000038 and, if needed, 000039.

## Readiness (PADR-073)

A10 is "PARTIAL – criteria met except milestone-bound gaps" and every open gap is tied to a task below (G1 to G6). A1, A3, A4, A5 and A11 are PARTIAL with their gaps tied to milestones; A4 stays PARTIAL to M6. M3 is merged into `main` (PRs #82 and #83). The own-words check "Webhooks" was asked on 2026-11-16 and not answered in the owner's own words (not counted; the owner said to go on with the recommended answers; recorded in `STAGE17.md`).

## What already exists (do not rebuild)

- `src/platform/inbound/`: signature check, routing table (`inbound.route`), parking, inbox, `inbound.process_inbox` work kind, template registry (`registerTemplate`, `applyMetaCategory`, `canSendTemplate`), consent and opt-out (append-only), conversation window (`isWindowOpen`), WhatsApp connection record; migration 000010 (and 000011).
- `POST /webhooks/meta` (`src/platform/http/routes/webhooks.ts`): signature, rate limit, event cap.
- `src/modules/conversation/` (M1 shell with first-touch fields); `src/modules/contact/` (shared contact points, relationships, marketing guards); `src/modules/task/` and `deadlineTasksForStricterTemplate` (M1-12).
- `src/platform/secrets/` (M3 secret store), `src/platform/automation/` (engine), `src/platform/parameters/`, `src/platform/locale/`, `src/platform/limits/`.
- **Not existing:** a Gallabox client, the `MessagingChannel` interface (no `WhatsAppApi` exists in `src/` either), any send path, delivery-status handling, template sync from Meta, a messaging module, a shared inbox (the screen is a mock, `05f` 958), the narrow route-writing role (`05f` 514), the absence-of-traffic alert, a per-connection webhook token, the reconcile job.
- **Existing code that assumes Meta and must change:** `src/platform/http/routes/webhooks.ts` (`/webhooks/meta`, one platform app secret, signature check) stays for lead ads (M5) and is not the Gallabox route; `src/platform/inbound/index.ts` `verifySignature` and `resolveRoute` (route by phone number id) get a sibling for the per-connection token; `test/secrets-boundary.test.ts` allows `reveal` only in the secret store and the Unite client: the Gallabox client is added there.

## Owner decisions and facts (recommendation first; taken as recommended unless the owner says otherwise)

| # | Decision | Recommendation |
|---|---|---|
| 1 | Branching | One branch `m4-whatsapp` for the milestone, merged once by pull request (as M2 and M3; GitHub checks have not run on those). Per-task branches are the rule in `AGENTS.md`; say so if you want that instead. |
| 2 | Live Gallabox | **No live call to Gallabox in M4 until the owner supplies a test channel.** Every effect goes through the `MessagingChannel` interface; a simulator and the Gallabox HTTP client over a local fake implement it, one contract suite for both. The demo on a **Gallabox test channel** is an owner action at M4-12 (needs a Gallabox account, a test number, an API key pair and a tunnel); the exit is also met on the simulator. |
| 3 | PADR-078 (PROPOSED): quick booking from a Conversation moves into M4 with the shared inbox | Accept (M4-09). |
| 4 | Gallabox facts owed (the ten questions in the facts file, section 10): webhook authentication, retry and replay, idempotency, real rate limits, storage region and health-data stance, number ownership, referral, quality events, bots and auto-replies, test channel | The owner sends the questions to Gallabox and records the answers in the facts file. Anything unanswered is built the safe way (PADR-081 items 5 to 9: path token, attempt record before send, reconcile, no automatic retry). Treat message ids and numbers as personal data (park a hash). |
| 5 | Route creation off `crm_app` (`05f` 514) | A narrow role, in migration 000038, used only by the connection-setup command (M4-03: the tenant admin enters the Gallabox key pair and channel; there is no vendor sign-in flow). Needs the owner's `db:commit` (the agent asks; the permission system may refuse). |
| 6 | Storage region and health data | Not in Gallabox's documentation (facts file section 9). Recorded in the sub-processor register when Gallabox answers; for the UAE tenant an answer that is not UAE is raised to the owner's team as a residual risk (PADR-081 item 10). Not a build blocker. |
| 7 | Message categories and prices | Templates are created in Gallabox and approved by Meta; the platform only reads them. Re-check Meta's categorization pages and Gallabox's price list before the template rules are written (14:199); cite them in the task file. |
| 8 | Per-conversation caps (05e §12.1) | M6, not M4. M4 only counts sends so M6 can enforce. |
| 9 | Business facts, recommended (PADR-081 item 3, 9) | (a) **The clinic owns its WhatsApp Business Account and number**; Gallabox is its provider. (b) **One Gallabox account per tenant**, one channel per number. (c) **The shared inbox in this CRM is the only place staff answer**: the number runs without Gallabox bots, auto-replies, broadcasts or agent inbox; sends use the notification mode so nothing is auto-assigned. (d) **The CRM keeps consent**; Gallabox's opt-in flags are a mirror. (e) Before the first live clinic: written confirmation of who holds the number now (the repo says Zingly via Ledsak) and that it can be moved to the clinic's own account. Accept or change each. |
| 10 | Open from M3 and M2 that this milestone does not need: PADR-079 accept, erased-patient rule, PADR-041 region, the `release/M1..M3` tags | The owner's list stays in `M3-CLOSE.md` §5 and `M2-CLOSE.md` §6. M4 does not wait for them. |

Facts the owner must supply later (not needed to build): Q-042 the first tenant's WhatsApp number and who holds it; Gallabox account, test channel and the answers to the ten questions; the tenant's Meta business verification (done by or through Gallabox, to be confirmed). The Tech Provider application is needed only for the second adapter (`meta_cloud`), not for Gallabox.

## Rules for every M4 task

- `/new-tenant-table` for every table; standard RLS; A1 entry; another tenant's record answers the same 404, byte for byte. `isolation-auditor` after every task with data access.
- The tenant and the connection come from the per-connection webhook path token, never from the payload. The body is never parsed before the token is checked and the size cap applied; the payload's account and channel must equal the connection's or the call is parked (PADR-081 item 5). No Gallabox signature is documented; if Gallabox adds one, it is verified over the raw bytes first.
- Message text, phone numbers, names, Gallabox and WhatsApp message ids and webhook tokens never reach logs, metrics, traces, URLs, work-item payloads, the change feed or audit data (A11 scan stays green). Work items hold IDs only.
- Every work kind declares every `WorkKind` field and is registered once in `src/platform/runtime/index.ts`. Time from the platform clock.
- One outbound send path; a consent check on the effective category inside it; no caller sends around it (a repo-rule test).
- Every effect on a messaging provider goes through `MessagingChannel`. The Gallabox key pair (one secret) is kept only in the secret store and revealed only by the Gallabox client (boundary test). The query-string send variant of Gallabox (keys in the URL) is never used. A repeated send is a repeated message at Gallabox: the attempt is written before the call and an unclear outcome is `outcome_unknown`, never retried by itself.
- Migrations expand only in `migrations/current.sql` → `migration-reviewer` → `db:commit` (the owner decides). Expected: 000038 (M4-03), 000039 (M4-06 or M4-07 if the template history or send attempt table is new).
- Synthetic data only; no real patient number anywhere. `npm run ci` before done; commits of 2-3 files, author Seeram Sandeep, no AI or Co-Authored lines; screenshots are never committed.
- UI tasks: `modern-web-guidance` first, `/ui-check`, `ui-reviewer` with screenshots in light, dark and right-to-left.

---

## M4-01 Gallabox answers, the interface and the M4 decision
Status: steps 3 and 4 built (Claude Code, branch m4-whatsapp, 2026-11-19); steps 1 and 2 and the first two boxes stay with the owner, so the task is not done · Depends on: none · Migration: no · Decisions: PADR-081 (PROPOSED), 045, 048, 035
Steps: (1) the owner sends the ten questions of `docs/status/GALLABOX-CONTRACT-FACTS.md` section 10 to Gallabox; each answer is written into the facts file with its date and source (an unanswered question stays listed, nothing is assumed); (2) the owner accepts, changes or rejects PADR-081; the agent updates the exact text lines it lists in the knowledge copies only through the owner's process, never silently; (3) define the `MessagingChannel` interface (send text and template, read message status, list and get templates, mirror a contact's consent, register, list and re-register a webhook, health) and its typed errors in `src/platform/messaging/`; (4) set the webhook body cap and the parking rule from the answers (default: 256 KiB, parked with identifiers only).
- [ ] Every fact has a source and a date; no assumption is written as a fact.
- [ ] PADR-081 is ACCEPTED or amended by the owner before M4-03 starts; the owner-decision list in `STAGE17.md` carries it.
- [x] The interface compiles with the simulator behind it and a contract suite skeleton. Evidence: `src/platform/messaging/` (types, errors, limits, simulator, index); `npx vitest run test/messaging-contract.test.ts test/messaging-types.test.ts` = 2 files, 36 tests passed; lint, typecheck, boundaries and repo rules green for the new files. 18 contract cases run on the simulator; 9 mutation checks (retry by itself, hidden de-duplication, status moving backwards, URL in the webhook list, error quoting the request, provider-user support not declared, health not `ok:false`, a read saying "may have been sent", a URL attached to an error) each make the contract fail. The independent review found no leak; its 4 design findings are fixed (below).
  Decisions taken in the interface (from the independent review): (a) the adapter does not check a template before it sends: the send path (M4-07) checks name, language, status and category against the registry first, because the template list carries the provider's credentials and Gallabox's send has no language field; (b) `capabilities.providerUserRecipients`: an adapter without it answers `unsupported` for a sender with no phone number; (c) `UNKNOWN` template category and status exist and mean strictest and not sendable; (d) `listWebhooks` takes every URL of ours (current and rotated tokens); (e) `health` returns `ok:false` for a refused key, it does not throw; (f) rate-limit snapshots reach the limiter through an observer given to the adapter at construction (M4-04).
  Handed on: M4-02 needs a provider-neutral inbound event type and parser so no route knows Gallabox's wire names (per-event checks of PADR-081 item 5); M4-04 builds the observer, the whitelist parse and the planted-secret test, and leaves template header and button values out until a template needs them; M4-07 owns the status-never-backwards rule on stored statuses and the template check; M4-05 aligns `contact_wa_id` with a sender that has no phone number.
Reviewers: independent-reviewer.

## M4-02 Inbound hardening: path token, parking, absence alert, dedupe proofs
Status: todo · Depends on: M4-01 · Migration: no · Decisions: PADR-045 as amended by PADR-081 item 5 · Closes A10 gap G2 and G3 (the signature criterion is re-worded by PADR-081)
Steps: (0) a provider-neutral inbound event type and a Gallabox parser behind it, so the route never reads Gallabox wire names (review of M4-01); (1) a Gallabox inbound route `POST /webhooks/gallabox/:token` beside the existing Meta route (which stays for lead ads): the token (at least 256 bits) is looked up hashed, the connection and tenant come from it, wrong, unknown or rotated tokens answer a uniform 401 and store nothing; body cap before parsing; per-connection rate limit; per event type (PADR-081 item 5, revised): `Message.Received` must carry the connection's `accountId` and `channelId`; a status event must name a message id that is one of this connection's attempts; a `Template.Status` must name a template this connection has listed; otherwise the call is parked with identifiers only and a re-read is queued; an unknown event type or payload shape is parked, never dropped; (2) parked notifications hold identifiers only (hash of message ids and numbers); (3) a per-connection absence-of-traffic alert (work kind with a real lister); (4) tests for every inbound criterion on product code: bad token 401 and nothing stored, mismatched account parked, a status event for an unknown message id parked, an unrecognised payload shape parked, a second tenant cannot claim a token or channel, a duplicate message id creates nothing, a paused tenant's events are stored and not processed.
- [ ] `test/inbound-hardening.test.ts` covers each criterion; mutation checks (token compared after parsing; tenant from payload; dedupe removed; token compared with a non-constant-time check) each fail a named test.
- [ ] An alert fires for a connection silent beyond its window and clears when traffic returns (clock-driven).
Isolation: tenant B's token never stores into tenant A's inbox; tokens never in logs or URLs of our own pages. Reviewers: isolation-auditor.

## M4-03 Connection setup, route writes and migration 000038
Status: todo · Depends on: M4-02 · Migration: **000038** · Decisions: PADR-081 (items 2, 3, 5, 9), PADR-045, `05f` 514 · Closes G4
Steps: (1) migration: the narrow role that may write `inbound.route` (grants only, no BYPASSRLS, owns nothing); `provider` and the hashed webhook token on the connection; (2) a tenant-admin command "connect WhatsApp": enter the Gallabox API key, API secret, account id and channel id (the secret goes straight to the secret store and is never returned again); the command calls Gallabox once to check the keys, registers the webhook (`POST /devapi/webhooks`, events: messages, statuses, template status) with the new token in the URL, stores the route; (3) admin routes to list, pause, rotate the token, reconnect and remove a connection (offboarding deletes the webhook and the secret, releases the route, PADR-031); (4) a connection screen checklist, with a warning until the tenant admin confirms each is off for the number: Gallabox bots, auto-reply, welcome, away and re-engagement messages, working-hours rules, assignment rules, agent inbox, automatic opt-in or opt-out update and its auto-reply text (PADR-081 item 9; the facts file section 11 shows these settings exist and no API changes them).
- [ ] `crm_app` cannot insert or update `inbound.route`; the setup role can, only through the command.
- [ ] A second tenant claiming a routed channel is refused; the response never says whose it is.
- [ ] The key pair never appears in a response, a log or the database (boundary test as in M3).
Isolation: not-yours, unknown and malformed connection ids answer the same 404. Reviewers: migration-reviewer, isolation-auditor.

## M4-04 Gallabox client behind `MessagingChannel`
Status: todo · Depends on: M4-03 · Migration: no · Decisions: PADR-081, 020
Steps: an HTTP client with an injected `fetch` and a rate-limit observer (`RateLimitObserver`, called on every answer with the `X-RateLimit-*` values) for `POST /devapi/messages/whatsapp` (text and template; 202 means accepted, not delivered), `GET .../messages/{id}/status`, template list and get, contact upsert (consent mirror), webhook list, create, update and delete, and a health call; headers `apiKey` and `apiSecret` only; every response is parsed through a whitelist of named fields and the raw body is dropped in the same function (the template list carries the provider's access token and password, the webhook list our path token; PADR-081 item 11); only `currentQualityRating`, `currentTier`, `broadcastLimit`, `fbAccountStatus` are read from the channel record; no error body is documented, so errors are classified by status code and never quote a body; typed errors (auth failure, rate limit with the `X-RateLimit-*` headers fed to the limiter, template not approved, unknown outcome on timeout); no URL, key, number or text in any error or log; one contract suite runs against the simulator and the client over a local fake that uses Gallabox's literal wire names (taken from the facts file, synthetic values).
- [ ] One contract suite, two implementations.
- [ ] Log-capture test: no key, secret, number, token or message text in any log line or error message.
- [ ] Planted-secret test: a fake template-list response with a planted provider token and a fake webhook-list response with a planted path token reach no log, error, database row or return value.
- [ ] `reveal` is called only by the Gallabox client (the boundary test is extended; repo-rule test).
- [ ] A timeout after sending yields `outcome_unknown`, never a second POST.
Reviewers: independent-reviewer, isolation-auditor.

## M4-05 Inbound processing: conversations, identity, shared-number holds, referral, opt-out
Status: todo · Depends on: M4-02 · Migration: no · Decisions: PADR-014, 028, 031, 052, 048 (opt-in and opt-out), `05e` 278 and 317
Steps: extend `inbound.process_inbox` so a stored message (a) finds or creates the Conversation per (connection, contact point); (b) resolves identity (the sender may carry no phone number, only a business-scoped user id: a sender with no phone is held, never guessed; facts file section 11): exactly one match attaches; none creates a Contact with origin `integration`; ambiguous or a shared number goes to a staff hold and shows no household member to another; (c) stores the click-to-WhatsApp referral as first touch once if the payload carries one (no documented Gallabox payload does, so for Gallabox first touch stays empty and is never estimated); (d) handles the opt-out and opt-in keywords (the platform list; append-only records; survives erasure; Gallabox may also auto-reply and flip its own flag, which changes nothing here); (e) opens the 24-hour window; (f) emits `message.received` to the outbox (origin `integration`); (g) a suspended tenant gets at most one holding reply per Conversation in 24 hours, nothing else, and a maintenance hold holds everything.
- [ ] A message from a number shared by a mother and a child is held and attached to neither; staff resolve it.
- [ ] STOP creates an opt-out at once; a marketing send after it is refused (see M4-07); opt-out survives an erasure of the Contact.
- [ ] A referral is stored once and never overwritten by a later message.
- [ ] Inbound handled within one minute in a clock-driven test (exit criterion).
Isolation: a contact point of tenant A never attaches to a Contact of tenant B. Reviewers: isolation-auditor, independent-reviewer.

## M4-06 Templates, reconcile, health, deadline tasks (migration 000039 if a table is needed)
Status: todo · Depends on: M4-04, M4-05 · Migration: **000039** only if the template status history or the reconcile cursor needs a table · Decisions: PADR-081 (items 7, 8), 048, 035, `05c` 381-382, 14 §5.1 · Closes G1
Steps: (1) a work kind reads template status and category per connection (scheduled, and on a `Template.Status` event) and applies `applyMetaCategory` with the provider's category; templates are created in Gallabox, never by us; (2) effective category = the stricter of the platform's and the provider's; (3) a paused, rejected or re-categorized template blocks only its own sends; (4) for each affected Booking, one staff task due before the appointment (`deadlineTasksForStricterTemplate`, with the M1-12 follow-up that one erased or merged Contact must not stop the batch); the tenant admin is alerted once; the CRM never relabels to get through; (5) connection health: quality rating, tier and account status read from the template list's channel record (whitelisted fields only), a falling rating or tier alerts the tenant admin; an auth failure, repeated errors or a 429 storm marks the connection unhealthy and pauses its sends with alerts to named owners; (6) reconcile: a scheduled job lists the webhooks and re-registers a disabled one (alert), and reads recent message status and conversations to repair missed events, idempotently.
- [ ] A re-categorized template blocks only its sends, creates one deadline task per affected booking, and alerts the admin once (A10).
- [ ] One erased and one merged Contact in a batch do not stop the others.
- [ ] A disabled webhook is detected, re-registered and alerted; a missed status event is repaired by the reconcile, once.
- [ ] A held send after repair goes out at most once, and only if still useful.
Reviewers: isolation-auditor, independent-reviewer.

## M4-07 Outbound send path, categories, attempt record and delivery status
Status: todo · Depends on: M4-06 · Migration: no (or 000039) · Decisions: PADR-035, 081 (items 4, 6), 048, 020, 031, `05e` 114
Steps: (0) before any call the send path checks the template's name, language, status and effective category against the registry (the adapter does not); (1) one send function: connection chosen in the job's tenant transaction from the Booking's Location, never a fallback to another connection or number, none valid puts the booking in `needs_attention`; the attempt is recorded `pending` before the Gallabox call, set to `accepted` with the returned id on 202, or `outcome_unknown` on a timeout (never retried by itself; alert; staff or a status read resolves it); (2) categories reply, transactional and deferrable; consent checked on the effective category from the platform's own record; the API answers 422 `consent_missing` for marketing without consent; (3) free-form text only inside the 24-hour window (the platform's rule; Gallabox does not state it), otherwise a template; (4) deferrable sends are work items with `not_before` and `drop_after` and the contact-time preference (most restrictive window for a shared contact point); reminders for booked appointments are transactional and never deferred; sends use notification mode, `context:{type:"notification"}`, so Gallabox assigns nothing; (5) delivery status from webhook and status read, never moving backwards, deduplicated by message id; a failed transactional message becomes a staff task; (6) a repo-rule test: nothing outside this path calls `MessagingChannel.send`.
- [ ] Marketing without consent: 422 `consent_missing`; transactional and reply pass; free-form outside the window is refused.
- [ ] A delivery status "sent" after "read" does not move the state back; a duplicate status event changes nothing.
- [ ] Opt-out stops marketing at once, including sends already queued (exit criterion); Gallabox's flag is mirrored after, never read.
- [ ] An unclear outcome is never sent twice by the platform.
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
Steps: a simulated day on the real app: inbound handled within 1 minute; a re-categorization creates tasks; an opt-out stops marketing; a forged webhook is refused; the owner-run demo on a Gallabox test channel if the owner supplies it; `docs/status/M4-CLOSE.md` (readiness table, gaps, owner list); independent milestone review; `/stage-close M4`.
- [ ] `node tools/orchestrate/run.ts milestone M4` has no FAIL; `npm run ci` green except named known reds.
- [ ] Owner list written: Q-042 and who holds the number, the Gallabox answers still open, PADR-081 and PADR-078 acceptance, any new PADR.
Reviewers: independent-reviewer.

## Risks

- No documented webhook signature: a leaked path token lets someone forge inbound messages; tokens are long, hashed, rotatable, and the payload's account and channel must match (M4-02). Gallabox's answer may improve this.
- No idempotency key at Gallabox: a retried send is a second message to a patient; the attempt record and `outcome_unknown` are the guard (M4-07).
- A message id that encodes the phone number would break identifiers-only parking: park a hash.
- A second sender at Gallabox (bots, auto-replies, agent inbox, automatic opt-out replies) would confuse patients: checklist and confirmation on the connection screen (M4-03).
- Gallabox's template list returns the provider's access token and password; a webhook list returns our path token: whitelist parsing, no raw response kept, planted-secret test (M4-04).
- No error response is documented, the inbound text payload shape is not shown, and the template send has no language field: the client classifies by status code, unrecognised payloads are parked, and a template name that exists in more than one language blocks its sends until Gallabox answers (questions 12, 13, 17).
- Click-to-WhatsApp referral may not arrive (first-touch attribution degrades, PADR-052); do not show a guess.
- Identity resolution on a shared number can disclose one household member to another: held until staff resolve, tested on mother and child.
- The send path is the one place a mistake reaches a real patient: one function, consent inside it, repo-rule test, no live Meta call in M4.
- Template categories change at Meta without warning, and Gallabox shows them only by a status event or a re-read: only that template's sends block, never a relabel.
- The web bundle was 410.54 kB at the M3 close against a budget of 420 kB (raised on 2026-11-15; measure it again at M4-09): the inbox must load lazily or the owner raises the budget again.

## Deferred (and why)

Per-conversation caps and the notification-type catalogue (M6, PADR-062); Meta lead ads, the leadgen sweep and hosted-form limits (M5); ad-level attribution reports (M7); tenant-pays-Meta onboarding (M10); the `meta_cloud` adapter and the Tech Provider application (a later tenant that needs the direct path); live number registration and moving the number (owner, go-live); outbound media and voice (not in the M4 scope).
