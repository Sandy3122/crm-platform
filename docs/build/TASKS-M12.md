# Tasks — M12 Public API docs, partner feed, sandbox

Status: PLANNED 2026-12-22 under the owner's instruction of that day: do all of M12 without stopping for approvals, as
with M11. Every design choice below is taken as recommended and can be reversed. Not covered by that instruction: AWS,
money, secrets, deployment, and changing an accepted decision silently. Those, and the changes to protected paths, are
listed in "Needs the owner's yes". One task = one branch from the latest `main` = one pull request.

NUMBERING: this M12 is the original plan's **M11** (`docs/knowledge/claude/14_CRM_LAUNCH_BUILD_PLAN.md:171-173`),
`docs/claude-code/MASTER_PROMPTS.md` 324-335. Format follows `docs/build/TASKS-M11.md`.

## Exit criteria (quoted)

- `14_CRM_LAUNCH_BUILD_PLAN.md:173`: "Exit: Stage 06 testing additions green; a partner-style client syncs through the
  feed and verifies signed webhooks with the test vectors."
- The Stage 06 testing additions are the list at `docs/knowledge/claude/05d_CRM_DECISIONS_049-053_SCOPE.md:683-685`.
  M12-17 maps every item to a test; the one item about third-party grants is out (see "Left out").
- Scope (`14:171-172`): "published OpenAPI with breaking-change check; style guide (R-011 RFCs); docs incl. webhook
  receiver guidance and generic use from integration platforms (no listed apps, Q-040); changelog and deprecation
  notices; sandbox tenant per partner; credentials never cross environments."

## Readiness (PADR-073)

M11 is closed and released (`release/M11`). No critical gap is open and every list (a) proof is PASS or PARTIAL with its
gaps tied to a milestone. M12 is clear to start. Gaps this milestone owns, to close before its exit:

| Gap | From | Task |
|---|---|---|
| Reminders are not set up again after a restore or move (patient safety, PADR-058 D 4) | M11 review | M12-02 |
| The tenant export leaves out 11 groups of clinic data | M11 review | M12-03 to M12-06 |
| Secrets of pending WhatsApp and Meta setup requests survive offboarding | M11-14 | M12-07 |
| `provisioner_create` lets the provisioning role insert a tenant in any state | M11-08 | M12-08 |
| Identities and e-mail addresses of a deleted tenant's people stay | M11-14 | M12-09 |
| A5 (2): visibility filtering, `merged_into`, scheduled purge | `PROOFS.md` | M12-10, M12-11 |
| A3 (2): outbound webhook endpoint marked failing after the 15 s timeout, on the real sender | `PROOFS.md` | M12-13 |

Until M12-02 and M12-06 are merged: no restore, move or deletion of a real clinic.

## Decisions this milestone carries out (precedence 05f > 05e > Part 2 > 05a-05d)

- PADR-058 D (`05_CRM_ARCHITECTURE_DECISIONS_PART2.md:599-640`): D 4 re-arm at most once per booking if the reminder time is still
  ahead, otherwise the call list, never a late reminder as if on time; D 5 reopen only after checks and staff sign-off.
- PADR-030 (`05b:336-363`), PADR-031 (`05b:364-390`), PADR-021 (`05b:63-99`): export, offboarding, restore and move.
- PADR-043 (`05c:220-250`): change feed and thin signed webhooks. PADR-050 (`05d:43-75`): delivery mechanics.
- PADR-044 (`05c:252-277`) with PADR-092 (`05f` section 26): service clients, signed assertion only, usage per client,
  sandbox tenant. PADR-071 (`05f`): third-party apps are out of launch, the seam stays.
- PADR-013 (`05a:353-410`): `/v1` additive only, `Deprecation` and `Sunset`, changelog, 12 months of overlap.
- PADR-022 (`05b:101-127`, Part 2 `:459-463`): partner limits, 3 or 10 webhook endpoints per plan.
- PADR-060 (`05e:126-163`): one production deployment, so a sandbox is a tenant in it, not a second environment.
- PADR-019, 020, 040, 041, 049: isolation, one enforcement point, secrets, the one work queue.

## Outside standards, checked 2026-12-22 at their source

- **Standard Webhooks 1.0.0**, `spec/standard-webhooks.md`, changed on 2026-11-18: the Ed25519 signature id is now
  **`v2a`**, over the SHA-256 hash of `endpoint_id.msg_id.timestamp.payload`. The older `v1a` is deprecated and must not be
  built. HMAC-SHA256 stays `v1` over `msg_id.timestamp.payload`. Prefixes `whsec_`, `whsk_` (never shown), `whpk_`. HMAC
  secrets are 24 to 64 bytes. The spec publishes an example key, message and signature for both schemes: these are "the
  test vectors". Timeout 15 to 30 s, no redirects, 410 disables, `Retry-After` respected: all match PADR-050.
- `standardwebhooks` 1.4.2 (npm, 2026-12-04) verifies `v2a`. It is used in tests only, as an independent verifier.
- RFC 9457 (problems), 9745 (`Deprecation`, a structured date such as `@1688169599`), 7396, 7523: proposed standards.
  RFC 8594 (`Sunset`, an HTTP date, never before the deprecation date): informational. RFC 9110: standard.
  None is obsoleted.
- `Idempotency-Key` (draft -09, 2026-11-21) and `RateLimit` headers (draft -12, 2026-11-20) are still drafts: the guide
  documents our own `Idempotency-Key` behaviour, and `RateLimit` headers stay not adopted (PADR-022).

## Owner decisions (taken as recommended under the instruction of 2026-12-22; all reversible)

1. **Own-words check (M12-01).** Waived the same way as M11-01; recorded as a waiver, not a score.
2. **Sandbox.** A tenant with a fixed `sandbox` mark in the one deployment, made by the same provisioning command, with
   made-up data. It can never connect to Unite, WhatsApp or Meta. A credential belongs to one tenant, so it cannot cross.
3. **Webhook signature.** `v2a` by default and `v1` on request, one key per endpoint. PADR-043 says "follows the
   Standard Webhooks specification", so using the current id carries the decision out and does not change it.
4. **A webhook endpoint belongs to one service client.** The client's roles decide which entries are sent, through the
   same check as the feed. Disabling the client stops its webhooks. Without this, a webhook would tell a receiver ids
   its client may not see.
5. **Feed visibility.** An entry needs `changes.view` and the view permission of its record type, within the client's
   Locations. `erased`, `merged` and `removed_from_scope` go to every client with the type permission (id only), because
   the record's Location can no longer be read and a partner must delete its copy.
6. **Resume position.** `next_cursor` stays as it is (null on the last page). A new field `resume_cursor` is always
   present. Today a client that has caught up gets no position to continue from.
7. **Re-arm is its own step** of the restore tool, run while the tenant is still in maintenance and before it reopens.
8. **Export completeness.** Everything a clinic would miss is exported. Keys and secrets never are. A restore puts
   history back as history: no old run, message or job starts again.
9. **Audit values.** There are no separate "audit value rows": `audit_entries` already exports `platform.audit_log` with
   its `data`, which holds ids and codes only. Nothing to add.
10. **API docs** are built as static files in the repository. Putting them on a public address is a deployment.
11. **No new error codes** where an existing one fits: a new code can trip the breaking-change check.
12. **Reference client.** One small partner client and receiver under `test/support/`, also the example in the guide. No SDK.

## Needs the owner's yes

Nothing else in the milestone waits for these. The tasks marked BLOCKED are skipped until the yes is given.

| # | What exactly | Task | Why |
|---|---|---|---|
| 1 | `tools/checks/db-catalog.ts`: `provisioner_create` on `platform.tenant`, `check` from `'true'` to `(state = 'provisioning'::text)` | M12-08 (BLOCKED) | The release gate holds the exact policy text; the tighter policy fails it |
| 2 | `tools/checks/db-catalog.ts`: the entries for removing identities that no tenant and no operator uses (a narrow role or policy on `iam.identity`, `identity_email`, `identity_tenant`, `identity_credential`, `login_challenge`, `webauthn_challenge`). The exact lines are proposed in the task's pull request | M12-09 (BLOCKED) | These tables are shared and have no tenant_id; no role may delete from them today |
| 3 | `npm run db:commit` for the migrations of M12-10, 12, 16, 19 (and 08, 09), each after `migration-reviewer` | those tasks | `AGENTS.md` keeps it the owner's decision. In M11 the "no approvals" instruction was read as covering it; confirm the same reading for M12 |
| 4 | Only if M12-15 cannot make room: the 560 kB limit in `apps/web/package.json` | M12-15 | 556.6 kB is used. The task first makes room or loads the screen's code from what exists |
| 5 | PADR-099 (draft, status proposed): the sandbox mark, `v2a`, and the endpoint tied to a service client | M12-12 | Records choices 2 to 4. No accepted decision changes |

No change to `.github/`, `infra/` or `.claude/` is planned: the breaking-change check already runs in GitHub CI.

## Facts only the owner has

- Which partner comes first, and its receiver address (Q-040 is unanswered; the docs stay generic until then).
- The public address for the API docs, and the contact address for partners.
- The production secret store (AWS). Webhook signing keys need it, so webhooks cannot run in production before it exists.
- Whether partners need one fixed sending IP address (AWS network; the code leaves one place for it).

## Left out, and where it belongs

- Third-party apps with a consent screen (OAuth code flow with PKCE): out of launch (PADR-071). The Stage 06 test line "a
  third-party grant never exceeds the approving admin" goes with it. Hashed client secrets: a later seam (PADR-092).
- Generated SDKs, streaming delivery, listings on named platforms: not needed at launch (PADR-013, PADR-043, Q-040).
- Restore drill B11, the operations dashboards and alarms (feed lag, hot-record alert, PADR-059): M15. Fixed sending IP
  address: AWS, M15.
- Import tooling: M13. AI features: M14. Subdomains, custom domains, tenant-to-tenant configuration copy: later growth.

## What already exists (do not rebuild)

- Feed: `src/platform/feed/index.ts` (`recordChange`, sequencer, `readFeed`, `CursorExpired`, `purgeFeed`), `GET
  /v1/changes` in `src/platform/http/routes/changes.ts`. `purgeFeed` is called only by the A5 test.
- Service clients: admin routes, role grants (M10-22), token endpoint, key rotation, tenant and client rate buckets.
- OpenAPI: `api/openapi.yaml` (3.1), `npm run api:lint`, `api:bundle`, `api:types`; oasdiff in the GitHub CI job "OpenAPI
  lint and breaking-change check".
- Export, restore and offboarding: `src/platform/export/`, `src/platform/restore/`, `src/platform/tenancy/offboarding.ts`,
  `src/app/tenant-export.ts`, `src/app/offboarding.ts`; the call list in `src/platform/restore/call-list.ts`.
- Workflow engine with anchored waits: `src/platform/automation/engine.ts`. Provisioning: `provisionTenant`,
  `tools/ops/create-tenant.ts`. Secrets: `src/platform/secrets/`. Plan limit `webhook_endpoints` in `src/platform/limits/`.
- NOT there: any outbound webhook table, sender, route or permission; a tenant mark for a sandbox; usage per client;
  deprecation headers; a changelog.

## Rules for every task

- Contract first: change `api/openapi.yaml`, then `npm run api:types`. v1 is additive only.
- A new tenant table: standard policy, isolation test, an export source or a line in `not-exported.ts`.
- New permissions follow the catalogue and role templates; a service client can never get an admin-tier one.
- No personal data in the feed, webhooks, logs, URLs or delivery history.
- Tests follow `AGENTS.md` "What we test": what can hurt gets tested; a plain route gets two tests; no wording tests.
- Each task updates its entry here, `docs/status/STAGE17.md` and `docs/status/PROJECT_STATUS.md` in the same change.

## Task order and what can run in parallel

Four lanes. Inside a lane: strictly in order. Different lanes may run at the same time.

| Lane | Tasks in order | Owns |
|---|---|---|
| A | M12-02, 03, 04, 05, 06 | `restore`, `export`, `automation` |
| B | M12-10, 11, 12, 13, 14, 15 | `feed`, the new `webhooks` part, the settings screen |
| C | M12-07, 19, then 08 and 09 after the yes | `tenancy`, offboarding, provisioning |
| D | M12-16, 17, 18 | `http`, contract tests, API docs |

- **Migration slot:** only one branch at a time may touch `migrations/current.sql`, in the order 10, 12, 16, 19, (08, 09).
- M12-12 waits for M12-07 (both change the outside steps of offboarding).
- Shared files (`api/openapi.yaml`, `not-exported.ts`, the status files): the branch that merges second takes `main` in and
  runs the gates again.
- `AGENTS.md` keeps the strict order "merged, then next branch"; parallel lanes use separate worktrees, one agent each.
- If hands are short, lane A goes first: it is the patient-safety and data-loss work.

## M12-01 Own-words check: additive-only v1; a partner that misses webhooks
Status: waived 2026-12-22 (recorded as a waiver, not a score) · Depends on: none · Migration: no · Decisions: PADR-013, 043
The owner's instruction of 2026-12-22 (all of M12 without stopping, as with M11) waives it the same way as M11-01.

## M12-02 Reminders set up again after a restore or move
Status: todo · Depends on: M12-01 · Migration: no · Decisions: PADR-058 D 4-5, 021, 025
Steps: an engine-owned function that starts the reminder run of a restored future booking directly, with no business
event; a fixed trigger id made from booking and workflow, so a second start is refused by the existing unique key; a
separate step in `tools/ops/restore-tenant.ts`; the call list keeps only what was not set up; `docs/runbooks/restore-tenant.md`.
A booking goes to exactly one of three groups: set up again; call list (time passed, no active reminder workflow, contact
not usable, or already tried); nothing to do (that reminder was already sent, or its run is still waiting).
- [ ] A restored booking whose reminder time is ahead gets one reminder, at the right time, through the normal send gates
  (consent, opt-out, contact time). A booking whose reminder time has passed gets none and is on the call list.
- [ ] Two reminders on one booking, one passed and one ahead: only the later one is sent and the booking is on the list.
- [ ] Running the step twice, two runs at once, and a crash in the middle never give a second send.
- [ ] A reminder already sent before the incident is not sent again. A still waiting run is left alone.
- [ ] No business event is written; only reminder workflows start (no confirmation, no review request).
- [ ] The step refuses outside maintenance; nothing is sent until the tenant reopens; a time that passes while it is closed
  goes to the call list and is not sent late.
- [ ] Isolation: another tenant's bookings and workflows are never read or started.
- [ ] In a move, with no workflows in the target yet, every booking is on the call list (M12-03 improves this).
Reviewers: isolation-auditor, independent-reviewer.

## M12-03 Export and restore 1: workflows, notification settings, templates
Status: todo · Depends on: M12-02 · Migration: no · Decisions: PADR-030, 021, 058 D
Steps: export sources and restore sinks for the group `workflows` in `not-exported.ts`; take the group out of that list.
History comes back as history: a run that was waiting is stored as ended and never wakes up. Workflows of a moved clinic
keep their state, so M12-02 can set up its reminders. The action log is loaded before the re-arm step.
- [ ] Export, then move: definitions, versions, settings and templates are equal in the target; row counts and checksums match.
- [ ] After a move no old run wakes up and no message is sent by the load itself.
- [ ] A moved clinic's future bookings get their reminder once; one the source already sent is not sent again.
- [ ] The source tenant's rows are never changed; another tenant's export id is refused.
- [ ] `test/offboarding.test.ts` is green with the group gone from the list.
Reviewers: isolation-auditor, independent-reviewer.

## M12-04 Export and restore 2: messages and messaging choices
Status: todo · Depends on: M12-03 · Migration: no · Decisions: PADR-030, 029, 048
Steps: sources and sinks for `messages` (with `conversation.first_touch`) and `messaging_choices`. Queue rows are loaded as
finished history: an unsent message is marked not sent and listed for the operator, never sent by a restore.
- [ ] Message bodies, statuses and order are equal after a move; nothing is sent.
- [ ] An opt-out made after the export was taken still holds after a restore in place: the live row wins.
- [ ] An erased person's messages are in no export and are not loaded back from an older one (erasure ledger).
- [ ] No message body or number in any log line. Provider tokens and secret references are not in the files.
Reviewers: isolation-auditor.

## M12-05 Export and restore 3: forms, lead history, record links
Status: todo · Depends on: M12-04 · Migration: no · Decisions: PADR-030, 029
Steps: sources and sinks for `forms`, `lead_history`, `record_links`. Preview and bulk-job rows are history only. For any of
these tables that turns out to be an old copy or pure working state, move it to `NOT_CLINIC_RECORDS` with the reason.
- [ ] Export, then move: the groups are equal in the target; no bulk job, form or stage change starts again.
- [ ] Answers of an erased person are not exported and not loaded back.
- [ ] A row whose parent is missing in the target is counted and skipped, never invented.
Reviewers: isolation-auditor.

## M12-06 Export and restore 4: booking details, connected systems, money, settings, access history
Status: todo · Depends on: M12-05 · Migration: no · Decisions: PADR-030, 031, 046
Steps: sources and sinks for the last five groups and `booking_external_link.visit_type_raw`. Connections are exported as
settings without secrets and come back switched off: a moved clinic never polls or writes to Unite by itself. Money and
access history are exported; a restore in place never overwrites a live month close. Update both runbooks.
- [ ] `NOT_EXPORTED` is empty, or each line left has a written reason; the offboarding question asks only about those.
- [ ] After a move the doctor, room, opening hours and rules of every booking are equal, and no double booking appears.
- [ ] No secret, secret reference or key is in any export file (a scan test over all sources).
- [ ] A moved clinic makes no call to Unite, Gallabox or Meta until a person connects it again.
- [ ] A full export, move and deletion on one clinic with every group filled passes end to end.
Reviewers: isolation-auditor, independent-reviewer (closes the export gap).

## M12-07 Offboarding removes the secrets of pending setup requests
Status: todo · Depends on: M12-01 · Migration: no · Decisions: PADR-031, 041
Steps: at step 5, delete the secrets named by `inbound.connection_request` and `inbound.meta_page_request` before their rows
go; also delete the tenant's files folder when no export row exists, or refuse if no files helper is there.
- [ ] A clinic with a pending WhatsApp and a pending Meta request leaves no secret behind; a crash and second run finish it.
- [ ] A failing secret store stops the deletion and says so; no row is deleted before its secret.
- [ ] Another tenant's pending request and secret stay.
Reviewers: isolation-auditor.

## M12-08 The provisioning role can only insert a tenant in the first state
Status: todo - BLOCKED on owner's yes 1 · Depends on: M12-19 · Migration: yes · Decisions: PADR-019, 021, 031
Steps: replace the policy check with `state = 'provisioning'`; the matching line in `tools/checks/db-catalog.ts`.
- [ ] An insert in state `active`, `suspended`, `offboarding` or `deleted` by `crm_provisioner` is refused by the database.
- [ ] Signup, `ops:create-tenant` and the sandbox command still work.
Reviewers: migration-reviewer, isolation-auditor.

## M12-09 Remove sign-in identities nobody uses any more
Status: todo - BLOCKED on owner's yes 2 · Depends on: M12-08 · Migration: yes · Decisions: PADR-031, 039, 071
Steps: after a tenant is deleted, remove each identity (with its e-mail, credentials and open codes) that has no other
tenant, is not an operator and is named by no operator access request. Idempotent; prints counts only. One narrow path in
the database helper, no `SECURITY DEFINER`.
- [ ] A person in two clinics keeps the sign-in when one clinic is deleted. An operator's identity is never removed.
- [ ] An invite accepted at the same moment is not broken by the removal.
- [ ] The role can delete nothing else (catalog test) and no e-mail address is in the output or the logs.
Reviewers: migration-reviewer, isolation-auditor, independent-reviewer.

## M12-10 Feed: merge target, resume position, scheduled purge
Status: todo · Depends on: M12-01 · Migration: yes · Decisions: PADR-043, 049
Steps: a nullable `merged_into` on `platform.change_entry`, written by the contact merge; `merged_into` and `resume_cursor` in
the answer of `GET /v1/changes`; a daily work kind that purges entries older than 30 days in batches, on the platform clock.
- [ ] A merge entry names the survivor; older merge entries show null; other entries never carry the field.
- [ ] A client that has caught up continues from `resume_cursor` and misses nothing written later, late commits included.
- [ ] The purge removes only entries past 30 days, for its own tenant; a cursor older than that answers 410
  `cursor_expired`; one at the edge continues. It keeps running while the tenant is suspended.
- [ ] An empty feed and a fully purged feed both give a usable `resume_cursor`. oasdiff reports no breaking change.
Reviewers: migration-reviewer, isolation-auditor.

## M12-11 Feed: a client sees only what it may see
Status: todo · Depends on: M12-10 · Migration: no · Decisions: PADR-043, 040, 036, 019
Steps: one table from record type to view permission; a batch visibility read per type from each module's public interface,
through the one enforcement point (as `visibleInquiryIds` does today); owner decision 5 for records that are gone. A type
with no rule is hidden, and a test fails when a new type has none.
- [ ] A client without `contacts.view` sees no contact entry; a client for Location 1 sees no entry of a Location 2 record.
- [ ] A treating-doctor scope and a held record are handled as in the record's own GET: visible in the feed only if GET works.
- [ ] A page where everything is hidden still moves the cursor on and says there is more; reading to the end always ends.
- [ ] `erased`, `merged` and `removed_from_scope` reach a client with the type permission.
- [ ] Taking a role away applies to the next request. Tenant B's entries never appear.
- [ ] Known limit, written in the guide: a record moved out of a client's Location gives that client no entry. Clients that
  copy data should have tenant-wide view roles.
- [ ] A5 (2) re-run by proof-runner: PASS or the exact remaining gap named.
Reviewers: isolation-auditor, proof-runner.

## M12-12 Webhook endpoints: tables, permission, keys, routes
Status: todo · Depends on: M12-11, M12-07 · Migration: yes · Decisions: PADR-043, 050, 022, 041, 044
Steps: one migration for `webhook.endpoint` and `webhook.delivery` (or tables in `platform`, if a new schema would need a
catalog change), standard policy; permission `webhooks.manage`; routes to create, list, read, change, rotate the key and
delete; plan cap through `src/platform/limits`; keys in the secret store, shown once (HMAC) or public key only (Ed25519);
the address check of M12-13's egress helper at save time; export source for the settings; keys removed at offboarding;
draft PADR-099.
- [ ] Only HTTPS on port 443 with a host name; user info in the address, IP literals and private hosts are refused.
- [ ] The 4th endpoint on plan 1 (cap 3) is refused `plan_limit_reached`, also with two requests at once.
- [ ] Without `webhooks.manage`: 403. Another tenant's endpoint or service client: 404 like an unknown one.
- [ ] The private key and the HMAC secret are in no answer after the first, no log, no export and no database column.
- [ ] Rotation keeps the old key valid for 24 hours, then removes it. Offboarding removes every key.
- [ ] Create, change, rotate and delete are audited without the address's path or query.
Reviewers: migration-reviewer, isolation-auditor.

## M12-13 Webhook delivery: sign, send, retry, mark failing (closes A3)
Status: todo · Depends on: M12-12 · Migration: no · Decisions: PADR-050, 043, 049, 020
Steps: when an entry is numbered, one delivery per matching endpoint (small, bounded work, so the feed is not slowed); a work
kind in pool (c); signing with `node:crypto` (`v2a`, `v1`); one egress helper that resolves the name, refuses private,
loopback, link-local, metadata and mapped IPv6 addresses, and connects to exactly the address it checked; 15 s for the whole
request; answer body capped and not stored; at most 2 at once per endpoint and a cap per tenant; retries with jitter over
about 3 days, then `dead`; states healthy, failing (5 in a row), paused; notice to the tenant admin. Local receivers are
allowed only by a test and development setting that production refuses.
- [ ] Both published example signatures are reproduced byte for byte, and `standardwebhooks` 1.4.2 verifies our requests.
- [ ] A receiver that takes 25 s is cut at 15 s and after 5 in a row is `failing`, with one notice; another endpoint of the same
  tenant and other tenants are not slowed. (A3)
- [ ] 2xx is success; 3xx is a failure and is not followed; 410 disables with a notice; 429 and 503 with `Retry-After` slow only
  that endpoint; retries carry the same `webhook-id`.
- [ ] A name that points to a public address when saved and a private one when sent is refused; so is a redirect to one.
- [ ] A crash after the send gives at most a repeat with the same `webhook-id`, never a lost delivery.
- [ ] Maintenance and suspension hold deliveries, the retry clock stops and nothing counts as a failure.
- [ ] An entry the client may not see is not sent, also when its role was taken away after the entry was written.
- [ ] The body holds ids, codes, version and time only; logs hold no address path, query, body or key.
- [ ] A3 re-run by proof-runner: this gap is closed.
Reviewers: isolation-auditor, independent-reviewer, proof-runner.

## M12-14 Webhook history, replay, test ping, enable again
Status: todo · Depends on: M12-13 · Migration: no · Decisions: PADR-050
Steps: routes for state with recent deliveries (time, code, duration), replay of dead deliveries within the 30 feed days, a test
ping, and enable again after pause or 410; a slow-endpoint value (95th percentile) in the state.
- [ ] Replay sends the same `webhook-id` and works once per request; a delivery past 30 days is refused.
- [ ] The ping is signed like a real one, is rate limited and cannot reach a private address.
- [ ] Each route: works with `webhooks.manage`, refused without it, 404 for another tenant.
- [ ] Old delivery rows are purged with the feed window.
Reviewers: isolation-auditor.

## M12-15 Settings screen: webhooks and service-client usage
Status: todo · Depends on: M12-14, M12-16 · Migration: no · Decisions: PADR-050, 044, 070
Steps: run `modern-web-guidance` first. Settings, then Developers: endpoints with their state, add and edit, the key shown once,
recent deliveries, replay, ping, and usage per client. Reuse the existing settings list, sheet and table. Make room in the
bundle first (owner's yes 4 only if that fails).
- [ ] Empty, loading, error, no permission, plan cap reached, failing and paused states are designed.
- [ ] The secret is only in component memory and gone after closing; no address in page titles or browser storage.
- [ ] All JS stays within 560 kB. Unit tests for the rules; at most 4 browser tests, run at the milestone close.
Reviewers: ui-reviewer.

## M12-16 Usage per client, and deprecation notices
Status: todo · Depends on: M12-01 · Migration: yes · Decisions: PADR-044, 022, 013
Steps: one small tenant table with counts per client and day (requests, refused by code group 4xx, 429, 412, idempotency replays,
calls to deprecated parts), written in batches and not once per request; `GET /v1/service-clients/{id}/usage`; one table of
deprecated routes and fields that sets `Deprecation`, `Sunset` and `Link` and must match `deprecated: true` in the contract.
- [ ] A client's calls appear in its own usage; another tenant's client answers 404; no path, id or query value is stored.
- [ ] Losing a counter write never fails or slows the request.
- [ ] A route marked deprecated in a test sends all three headers in the RFC formats, with `Sunset` at least 12 months after
  `Deprecation`; a mark in only one of the two places fails a test.
- [ ] Counts are kept for 90 days and then purged.
Reviewers: migration-reviewer, isolation-auditor.

## M12-17 Stage 06 test list: map it and fill the gaps
Status: todo · Depends on: M12-11, M12-16 · Migration: no · Decisions: PADR-013, 036, 043, 044, 019
Steps: a table in this task's entry with every item of `05d:683-685` and the test that proves it; write only the missing ones.
Expected to need work: credentials in a query string refused, 410 then 404 after erasure, every error code in the contract
raised by some test, unreadable fields left out and a filter on them refused.
- [ ] Every item has a named green test, or is "Left out" with its reason.
- [ ] A token or key in the query string answers 400 and the value is in no log.
- [ ] A token of tenant A reads nothing of tenant B on every list and detail route of the contract.
- [ ] A disabled client is refused at its next request, with a token that has not expired yet.
Reviewers: isolation-auditor, independent-reviewer.

## M12-18 API docs: reference, style guide, partner guides, changelog
Status: todo · Depends on: M12-14, M12-17 · Migration: no · Decisions: PADR-013, 043, 050, 092
Steps: `docs/api/`: getting started (client, key, token), style guide (R-011 RFCs), syncing with the feed (first load, resume,
410 and full resync, erased and merged), receiving webhooks (verify `v2a` and `v1`, 5 minutes, repeats, order by `version`,
missed ones come from the feed), using it from an integration platform (generic, no names), limits, versions and deprecation,
`CHANGELOG.md`; an npm script that builds a static reference from `api/openapi.yaml` with the Redocly tool already used.
- [ ] The build works offline and the page makes no third-party request.
- [ ] The code samples in the guides are the files the tests run, not copies.
- [ ] A test fails when the contract changes without a changelog line.
- [ ] Internal and operator routes are not in the published reference, or are marked as staff routes.
- [ ] No real clinic, person, address or key in any example.
Reviewers: independent-reviewer.

## M12-19 Sandbox tenant per partner
Status: todo · Depends on: M12-07 · Migration: yes · Decisions: PADR-044, 060, 021, 022
Steps: `kind` (`standard` or `sandbox`, default `standard`) on `platform.tenant`, set only when the tenant is made and by nobody
later; `npm run ops:create-sandbox` through the same provisioning command; a made-up data set built with the modules' own
commands (not `tools/dev/seed.ts`, which is for local databases); a second command to empty and fill it again; one check that
refuses Unite, WhatsApp and Meta connections and real sends; no billing notices; the mark is shown to its admins (an added
field, checked against the breaking-change gate).
- [ ] Running the command twice makes one sandbox. A `standard` tenant can never become a sandbox or the other way round.
- [ ] A sandbox client's token gives 404 for every production record, and a production token the same in the sandbox; a key
  registered in one is refused for a client of the other.
- [ ] Every connect route and every send path refuses in a sandbox, with no outside call. Webhooks do work.
- [ ] Emptying refuses any tenant that is not a sandbox (checked in the database transaction, not by the tool).
- [ ] All names, numbers and addresses are from reserved or made-up ranges.
- [ ] A sandbox cannot be the source or target of a move with a `standard` tenant.
Reviewers: migration-reviewer, isolation-auditor.

## M12-20 Exit: partner end to end, proofs, close and release
Status: todo · Depends on: M12-06, M12-15, M12-18, M12-19 · Migration: no
Steps: one end-to-end test on the real API and worker with the reference partner client; proof re-runs; close note
`docs/status/M12-CLOSE.md`; `PROOFS.md`, `STAGE17.md`, `PROJECT_STATUS.md`; independent milestone review; one full browser
run (`gh workflow run ci.yml --ref main`); release `release/M12`. M12-08 and M12-09 do not hold the close if the owner's yes is
still missing: they move to M13 by name.
- [ ] In a sandbox: the partner gets a token, loads everything, follows the feed, misses webhooks for a while, catches up from
  the feed, handles an update, a merge and an erasure, and ends with the same data as the API.
- [ ] It verifies every webhook with the published example values and during a key rotation, and drops a repeat and an old one.
- [ ] After an expired cursor it does a full resync and is equal again.
- [ ] The same partner key gets nothing from a second tenant.
- [ ] A3 and A5 re-run by proof-runner; labels say only what the tests prove. Restore, move and deletion re-run with reminders.
- [ ] `npm run ci` green; independent review with no open high or medium finding; the browser run green or its failures named as
  not touched by M12.
Reviewers: independent-reviewer, proof-runner.
