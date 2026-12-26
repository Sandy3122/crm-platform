# Tasks — M12 Public API docs, partner feed, sandbox

Status: **CLOSED 2026-12-24, close note `docs/status/M12-CLOSE.md`.** `prod` and the tag `release/M12` follow the green last full run. Planned 2026-12-22 under the owner's instruction of that day: do all of M12 without stopping for approvals, as
with M11. Every design choice below is taken as recommended and can be reversed. Not covered by that instruction: AWS,
money, secrets, deployment, and changing an accepted decision silently. Those, and the changes to protected paths, are
listed in "Needs the owner's yes". Revised the same day after the plan review of PR #249. One task = one branch from the latest `main` = one pull request.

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
| Reminders are not set up again after a restore or move (patient safety, PADR-058 D 4) | M11 review | M12-02c |
| After a move two tenants could both send reminders: a suspended source keeps sending | Plan review | M12-02a |
| Unite is not read again before a restored tenant reopens: the poll is held in maintenance (PADR-058 D 2) | Plan review | M12-02b |
| A move loses what changed between its export and the start of maintenance: exports are held in maintenance | M12-02a preparation | M12-02d |
| An opt-out or message that reaches the source of a move after its export is not known to the target | M12-02a preparation | M12-02c |
| A moved clinic cannot connect its WhatsApp number or Meta Page until the old tenant is deleted, 30 days later or more | M12-02a preparation | M12-02e |
| A person erased in the old clinic can come back in the new one: the record of erased numbers does not move | M12-02b review | M12-02f |
| **Live privacy gap:** erasing a person leaves the raw WhatsApp messages in `inbound.inbox` for good (number, name, text) and a queued message in `inbound.message_outbox` for days | Plan review | M12-21 |
| A load that stopped is not fully repaired by the next run: custom roles can stay without permissions, reported as present | M12-02g review | M12-02h |
| The tenant export leaves out 11 groups of clinic data (10 after M12-03) | M11 review | M12-03 to M12-06b |
| A moved clinic's old tenant keeps its processed raw WhatsApp messages longer than 30 days: the clearing waits in maintenance and during offboarding | M12-02a review | M12-07 |
| Secrets of pending WhatsApp and Meta setup requests survive offboarding | M11-14 | M12-07 |
| `provisioner_create` lets the provisioning role insert a tenant in any state | M11-08 | M12-08 |
| Identities and e-mail addresses of a deleted tenant's people stay | M11-14 | M12-09 |
| A5 (2): visibility filtering, `merged_into`, scheduled purge | `PROOFS.md` | M12-10, M12-11 |
| A3 (2): outbound webhook endpoint marked failing after the 15 s timeout, on the real sender | `PROOFS.md` | M12-13 |

Until M12-02a to 02f, M12-02h and M12-06b are merged: no restore, move or deletion of a real clinic. Until M12-21 is merged: an erasure
of a real person who wrote on WhatsApp is not complete.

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
  secrets are 24 to 64 bytes. The spec publishes a full example (key, message, signature) for `v2a` only; for `v1` it shows a
  signature without its key, so the `v1` test vector is the one of the reference library in the same repository. Timeout 15 to 30 s, no redirects, 410 disables, `Retry-After` respected: all match PADR-050.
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
   Locations; what a client cannot see is skipped (PADR-043 as accepted). For `erased`, `merged` and `removed_from_scope` the
   record's Location can no longer be read, so by default only clients with a tenant-wide view of the type get them.
   Giving them to Location clients too: agreed by the owner on 2026-12-22 (answer 3 below).
6. **Resume position.** `next_cursor` stays as it is (null on the last page). A new field `resume_cursor` is always
   present. Today a client that has caught up gets no position to continue from.
7. **Re-arm is its own step** of the restore tool, run while the tenant is still in maintenance and before it reopens.
8. **A moved clinic lives in one place.** The source is marked as moved out; the database then refuses to reopen it.
9. **Export completeness.** Everything a clinic would miss is exported. Keys and secrets never are. A restore puts
   history back as history: no old run, message, job or Unite write starts again. Access history is exported and never loaded.
10. **Audit values.** There are no separate "audit value rows": `audit_entries` already exports `platform.audit_log` with
    its `data`, which holds ids and codes only. Nothing to add.
11. **API docs** are built as static files in the repository. Putting them on a public address is a deployment.
12. **No new error codes** where an existing one fits: a new code can trip the breaking-change check.
13. **Reference client.** One small partner client and receiver under `test/support/`, also the example in the guide. No SDK.
14. **Resetting a sandbox** means a new sandbox, with the old one offboarded in the normal steps and the normal 30 days.
    The partner registers its client again. Emptying one in place would need a right the deletion role may not have.
15. **Migration commits.** `npm run db:commit` after `migration-reviewer` is approved by the owner for M12, as passed on by the
    coordinator session on 2026-12-22 (not seen first-hand by the planning agent). The command still asks before it runs.

## Needs the owner's yes

**The owner answered on 2026-12-22; no task is blocked any more.** The answers:

1. M12-08 may tighten `provisioner_create` in `tools/checks/db-catalog.ts`.
2. M12-09 may be built. The owner first asked to see its exact `db-catalog.ts` lines before the merge; later on 2026-12-22 the owner
   said not to stop for any approval. So the lines are shown in the pull request and in chat, and the merge does not wait.
3. M12-11: `erased`, `merged` and `removed_from_scope` (id only) also go to clients limited to a Location. PADR-099 (drafted in
   M12-12b) records it as an exception to PADR-043.
4. Raw WhatsApp messages in `inbound.inbox` are cleared 30 days after they arrive, for every tenant (built in M12-21).

| # | What exactly | Task | Why |
|---|---|---|---|
| 1 | `tools/checks/db-catalog.ts`: `provisioner_create` on `platform.tenant`, `check` from `'true'` to `(state = 'provisioning'::text)` | M12-08 (yes, 2026-12-22) | The release gate holds the exact policy text; the tighter policy fails it |
| 2 | `tools/checks/db-catalog.ts`: the entries for removing identities that no tenant and no operator uses (a narrow role or policy on `iam.identity`, `identity_email`, `identity_tenant`, `identity_credential`, `login_challenge`, `webauthn_challenge`). The exact lines are proposed in the task's pull request | M12-09 (yes, 2026-12-22) | These tables are shared and have no tenant_id; no role may delete from them today |
| 3 | Send `erased`, `merged` and `removed_from_scope` (id only) also to clients limited to a Location | M12-11, last step (yes, 2026-12-22) | PADR-043 says entries a client cannot see are skipped; this is an exception to it. Without it such a partner is never told to delete its copy. Everything else in M12-11 goes on |
| 4 | Only if M12-15 cannot make room: the 560 kB limit in `apps/web/package.json` | M12-15 | Not needed: M12-15 made room (557.8 of 560 kB), and the limit is unchanged. Only 2 kB is left, so M12-25b needs room; the owner may want the check to look at the real first load of the start page (a proposal, not built) |
| 5 | PADR-099 (draft, status proposed): the sandbox mark, `v2a`, the endpoint tied to a service client, HTTPS on port 443 only, and yes 3 | M12-12b | Records these choices in one place |
| 6 | `api/oasdiff-ignore.txt`: the seven lines below, and with them `minItems: 0` for `WebhookEndpoint.keys` in `api/openapi.yaml` and a point in the partner changelog | M12-18 review, **open**, before the first partner. Recommended: yes | The contract promises at least one key, but the answer for a disabled client's endpoint has none. The field text and the webhook guide already say so. The breaking-change check calls the correction a break; no partner uses the API yet, so now it costs nothing |
| 7 | Jobs of one clinic start faster: a pool asks again as soon as a job finishes; the limit of 2 jobs at a time for one clinic stays, so no clinic can push out another | M12-24, **open**, blocks no task. Recommended: yes | After an empty round a pool waits 1 second, so one clinic gets about 2 job starts a second in a pool, however short the jobs are. Measured once with production settings on an idle Mac: 5 jobs had started after 2.5 s, 20 after 9.6 s. It changes how often the database is asked |
| 8 | The 560 kB limit in `apps/web/package.json`, so that the register form of M12-25c can come back | M12-25c, **decided by the owner on 2026-12-23: "Yes, raise the JavaScript limit to 570 kB."** The all-JavaScript value is now 570 kB (the entry limit of 170 kB and the way of measuring are unchanged); M12-25c measured **566.64 kB** | Registering, a new key and a role are now on the screen; `tools/ops/register-client.mjs` stays for an operator |
| 9 | The Contact's name in a list of conversations (`contact_display_name`) for partners: (a) leave it, with the warning in the contract and the guide; (b) a feed entry for each conversation of a Contact that gets another name; (c) no name for service clients | M12-20, first part, **open**, blocks no task. Recommended: (a), until a partner needs the name in conversations | A rename gives the conversation no entry, so a partner that saves the name keeps an old one. The coordinator chose (a) for now on 2026-12-23. (b) makes more entries and webhooks for every rename; (c) takes a field away from the API |
| 10 | The note a person types when they open an emergency access is not in the export, so a deletion loses it. Recommended: leave it so | M12-06a, **open** | PADR-077 says the platform never returns the note. The export holds who, whom, when and the reason code, and the deletion names the notes and asks |
| 11 | A restore can put two visits at one time without the permission `scheduling.overbook`. Recommended: accept | M12-06a, **open** | An exception to proof A8, criterion 3. Only when a lost visit comes back and its time was given away meanwhile: both visits are real, so it is kept, marked and listed |
| 12 | Two acceptance criteria of M12-06a have other words than planned. Recommended: accept | M12-06a, **open** | The task entry shows the old and the new words and why |
| 13 | A visit first found in Unite after a restored clinic reopened: (a) when all its reminders wait, no item for staff; it stands only in the operator's list `unite-changes`; (b) an item for each such visit | M12-02c, part 2, **open**, blocks no task. Recommended: (a), built so | The patient gets the reminder but no confirmation message. (b) tells the clinic of each one, but after a restore that can be many items that need nothing |
| 14 | The shell's **Lock** button does nothing yet (`apps/web/src/components/layout/sidebar.tsx`: an empty handler, waiting for the PIN decision). A visible button that does nothing can make staff think the screen is locked. Suggested: hide it until lock-and-switch exists | M12-25c (found in the UI review; not changed in that task) | Sign-out, tenant switch and an ended session do empty what a sheet holds (the pasted key included); only Lock does not exist |
| 15 | PADR-100 (`05f` section 35): the export a move needs is made in maintenance, and maintenance holds all other work except a short named list; the move's copy counts in the daily export limit but is never refused because of it | M12-02d (yes, 2026-12-23) | Changes between the export and the freeze were lost in a move, in silence. The accepted text of maintenance held every job |
| 16 | May a person who was erased be entered again on purpose with `POST /v1/contacts`? Recommended: staff yes, because the person may come back as a new customer, with a warning that somebody with this number was erased, which never blocks; a partner program is refused. A no means that staff are refused too, also when the person asks to come back | M12-02f review, **open**, blocks no task, but blocks a partner whose program may create Contacts (M12-02f-F4) | Today anybody with the right to add a Contact, a program too, can enter the person again and is told nothing: the route has no erasure check, in every clinic. Unite, lead ads and forms are checked. Neither the warning nor the refusal is built: a refusal for programs changes what the API answers |
| 17 | Settings shows a warning before a new Unite connection is bound to a Location whose visits of the last 30 days would come a second time, and lets the business go on | M12-06b, **open**, blocks no task. Recommended: yes | Settings refuses today only while such a visit is still ahead (`live_bookings_exist`; new: also when it is linked to another connection). Later it says nothing: the past visits are then twice in the calendar and the reports. No patient gets a message by it, and the operator's own way (`connect-unite`) avoids it: only a visit that no load can tie to Unite (one of its people was erased, nobody is in it, or in a move it got its link after the export) can still come twice, and the operator gets these by id |
| 19 | **Without the erasure key: hold instead of going on.** This changes owner decision 1 of `docs/build/TASKS-M9-HOTFIX.md` (without the key the Unite sync goes on without the check). (a) Hold: in a business that erased somebody, a new visit from Unite whose customer the CRM does not know is left out until the key is set; known customers go on. (b) Go back to the old way. Recommended: (a), **with a notice above the calendar** of a Location whose bookings come from Unite: "New bookings may be missing here. Check Unite before you say that a time is free." Both built, without a migration; the API marks it with the optional field `new_bookings_held`. The notice has two limits: it gives no number of visits, and it sees only whether the API has the key, not whether the worker has it (the go-live check covers that) | M12-02f review, **answered: (a), with the notice and the added field in the API** (owner, 2026-12-24, "Yes to all"). The question named new leads and new Unite patients. That WhatsApp messages from before the last erasure wait without the key too is **the coordinator's choice by the same rule**: the owner was told on 2026-12-24 and has not answered | The old reason was that the sync would stop for the whole clinic. It does not any more: only new visits of unknown customers wait, and the first load of a new connection. The cost: such a visit is missing in the CRM calendar until the key is set, so the time looks free to staff, and it gets no confirmation and no reminder. The notice tells staff. The CRM itself cannot give the time away: a booking at such a Location is refused here and is made in Unite, where the visit stands. Leads and older WhatsApp messages wait too, and Meta keeps a lead for 90 days. With (b) an erased person can come back without a word. Business that erased nobody: no difference. The owner's rule "show a warning, never block" (`AGENTS.md`) says itself that it does not loosen erasure, so (a) is no breach of it |
| 20 | May the job that deletes the rest of an erased person's data also run while a clinic is in maintenance or being offboarded? Today it waits. Recommended: yes, as an addition to the short list of PADR-100. It only deletes, and nobody has to open the clinic again for it. The cost of a yes: a job that deletes could then run beside an export or a load of the same clinic. It must count as a change there (the export of a move is made again) and take its turn with a load. It needs an amendment to PADR-100 | M12-02f, **open**, does not block the merge | Today a move is refused until the clinic was opened once more and the job is done. In an offboarding without a move the number stays in the database until the clinic is deleted. No export holds it in either case |
| 21 | `tools/checks/db-catalog.ts`: a list of what `crm_connector` may READ, as there is one of what it may write | M12-06d, **open**, blocks no task, not built. Recommended: yes | The gate looks only at this role's write rights, so a wider read right would pass unseen; until then a test pins the columns (M12-06d) |
| 22 | A deletion on a host without a secret store: (a) refuse it, a dry run too; (b) delete, and say in the report and the record that the store was not looked at | M12-06c, **open**, blocks no task. Recommended: (a), built so (coordinator's choice) | With (a) no clinic can be deleted in production before the AWS store exists, but "deleted" always means that its keys are gone too. With (b) a clinic could be deleted earlier, but a key could stay behind that no row names, and somebody must remember to look later. Without a store no key can be saved in production either, so (a) costs little today |
| 23 | The note to businesses with active "new lead" automations (`docs/runbooks/note-new-lead-automations.md`): send it before the first deployment that businesses use, not before the tag `release/M12`? Recommended: yes | M12-20, **open**, blocks no task | `PROJECT_STATUS.md` said "before the release". The release is only a mark in git; nothing runs yet, so there is nobody to tell |
| 24 | `tools/ci/migrate-from-previous.sh` looks for the tags we really make: `git tag --list 'release/*' --no-contains HEAD --sort=-creatordate` | M12-20-F3, **open**, blocks no task, not built. Recommended: yes | The gate looks for `release-*`, our tags are `release/*`, so until now it has checked nothing and was green. Repaired, it still tests an empty database only |
| 25 | Row 21 of the Stage 06 list (feed lag, webhook health and alarms on dashboards) moves from M12 to M15 | M12-17-F1, **open**, blocks no task. The coordinator's choice. Recommended: yes | The dashboards come with AWS in M15; nothing runs before. M12 closes with this row named as open |
| 26 | `PATCH /v1/bookings/{id}/attendees/{attendeeId}` does not ask for the version (`If-Match`): close M12 with it? | M12-17, **open**, blocks no task. The coordinator's choice. Recommended: close with it, and repair it before the first partner who changes bookings | Two people can overwrite each other without a warning. Asking for the version later breaks a partner's program |
| 27 | No test checks that the API text lists `removed_from_scope`: accept? | M12-11, **open**, blocks no task. The coordinator's choice. Recommended: yes | That the entries are sent is tested; only the line in the text is not |

The lines of item 6 (with them the check passes, tried locally on 2026-12-23):

```
GET /v1/webhook-endpoints the `data/items/keys` response property's minItems was unset from `1` for the response status `200`
POST /v1/webhook-endpoints the `endpoint/keys` response property's minItems was unset from `1` for the response status `201`
GET /v1/webhook-endpoints/{id} the `keys` response property's minItems was unset from `1` for the response status `200`
PATCH /v1/webhook-endpoints/{id} the `keys` response property's minItems was unset from `1` for the response status `200`
POST /v1/webhook-endpoints/{id}/enable the `keys` response property's minItems was unset from `1` for the response status `200`
POST /v1/webhook-endpoints/{id}/previous-key/revoke the `keys` response property's minItems was unset from `1` for the response status `200`
POST /v1/webhook-endpoints/{id}/rotate-key the `endpoint/keys` response property's minItems was unset from `1` for the response status `200`
```

No change to `.github/`, `infra/` or `.claude/` is planned: the breaking-change check already runs in GitHub CI.

## Facts only the owner has

- Which partner comes first, and its receiver address (Q-040 is unanswered; the docs stay generic until then).
- The public address for the API docs, and the contact address for partners.
- The production secret store (AWS). Webhook signing keys need it, so webhooks cannot run in production before it exists.
- How long Meta lead entries (a pointer and ids) and website form entries (an id) stay in `inbound.inbox`. The owner's answer
  of 2026-12-22 names WhatsApp messages only (30 days, M12-21), so these are kept for good today. Recommended: 30 days too.
- **Limits per plan are not built** (PADR-013, PADR-022): every clinic and client has the same call limits, and the higher value of plan 2
  (300 calls a minute) is used nowhere. Build it, or take the value out of plan 2? The partner guide promises no number. (Found in M12-18.)
- Whether partners need one fixed sending IP address (AWS network; the code leaves one place for it).

## Left out, and where it belongs

- Third-party apps with a consent screen (OAuth code flow with PKCE): out of launch (PADR-071). The Stage 06 test line "a
  third-party grant never exceeds the approving admin" goes with it. Hashed client secrets: a later seam (PADR-092).
- Generated SDKs, streaming delivery, listings on named platforms: not needed at launch (PADR-013, PADR-043, Q-040).
- Restore drill B11, the operations dashboards and alarms (feed lag, hot-record alert, PADR-059): M15. Fixed sending IP
  address: AWS, M15.
- **M12-04-F1. Loading an export in a stream instead of holding it in memory** (found in M12-04): needed before the first restore or move of a clinic
  with more than 500,000 rows or 400 MB in its export. Until then the command refuses such an export, and an operator can raise the limit on a
  host with more memory. Not part of M12.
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
- A new tenant table: made with `platform.protect_tenant_table`, which gives the standard policy and DELETE for `crm_deleter`
  (the gate checks both); isolation test; an export source or a line in `not-exported.ts`.
- A migration raises `SUPPORTED_SCHEMA` (`src/platform/db/schema-version.ts`) when the code needs it.
- `EXPORT_FORMAT_VERSION` becomes 2 in M12-03. The restore accepts 1 and 2: an older export still loads, and the report names
  the groups it does not hold. The restore refuses any other number.
- **Each task that adds to the export (M12-04 to M12-06b) raises the format number** and moves its tables and columns from `NOT_EXPORTED`
  to `EXPORTED_SINCE` with that number (`not-exported.ts`), also when only a part of a group moves; add the number to
  `EXPORT_FORMAT_VERSIONS_READ`. The deletion of a clinic asks by the export the clinic confirmed, so an older export still says what is lost.
- New permissions follow the catalogue and role templates; a service client can never get an admin-tier one.
- No personal data in the feed, webhooks, logs, URLs or delivery history.
- Tests follow `AGENTS.md` "What we test": what can hurt gets tested; a plain route gets two tests; no wording tests.
- Each task updates its entry here, `docs/status/STAGE17.md` and `docs/status/PROJECT_STATUS.md` in the same change.

## Task order and what can run in parallel

Four lanes. Inside a lane: strictly in order. Different lanes may run at the same time.

| Lane | Tasks in order | Owns |
|---|---|---|
| A | M12-02a, 02g, 03, 02b, 04, 02e, 02h, 02c, 02d, 02f, 05, 06a, 06b | `restore`, `export`, `automation` |
| B | M12-10, 11, 12b, 13, 14, 25, 15, 25b; 12a at any time beside them, before 13 | `feed`, the new `webhooks` part, the settings screen |
| C | M12-21, 08, 07, 19, then 09 (08 moved forward by the coordinator, 2026-12-23) | contact erasure, `tenancy`, offboarding, provisioning |
| D | M12-16, 17, 18 | `http`, contract tests, API docs |

- **Migration slot:** one branch at a time may touch `migrations/current.sql`; first come, first served. Tasks that need it:
  02a, 02f, 10, 12b, 16, 19, 21 (and 08, 09).
- Across lanes: 07 waits for 02a and 12b waits for 07 (all three change offboarding); 04 waits for 21.
- 04 does not wait for 02f: its load asks the ledger and the fingerprints of the old clinic itself, while both are there.
- Shared files (`api/openapi.yaml`, `not-exported.ts`, the status files): the branch that merges second takes `main` in and
  runs the gates again.
- `AGENTS.md` keeps the strict order "merged, then next branch"; parallel lanes use separate worktrees, one agent each.
- If hands are short, lane A and M12-21 go first: patient safety, data loss and privacy.

## M12-01 Own-words check: additive-only v1; a partner that misses webhooks
Status: waived 2026-12-22 (recorded as a waiver, not a score) · Depends on: none · Migration: no · Decisions: PADR-013, 043
The owner's instruction of 2026-12-22 (all of M12 without stopping, as with M11) waives it the same way as M11-01.

## M12-02a A moved clinic can only live in one place
Status: done 2026-12-23 (Claude Code; branch `m12-02a-moved-out`; migration 000073; migration and code reviews passed) · Depends on: M12-01 · Migration: yes · Decisions: PADR-021, 031, 058 D
Why: a move accepts a suspended source (`restore/run.ts` 191-193), and a suspended tenant's timers go on sending reminders. A source
in maintenance is held, but today it must leave maintenance before offboarding can start (step 1 needs normal mode).
Steps: `moved_out_at` and `moved_to` on `platform.tenant`, written by the restore tool through the provisioning role (column
grant, as `last_restore_at`); the trigger `tenant_lifecycle_guard` refuses, once it is set, every change except offboarding, and
lets offboarding steps 1 and 2 start from maintenance for such a tenant only; the same rule in `LIFECYCLE_MATRIX` and
`offboarding.ts`; a "cancel the move" command, allowed only while the target has never left maintenance, which clears the mark.
Two transactions of the source, in this order, both before anything is written in the target: **S1** sets the mark, **S2** ends
the waiting reminder runs and queued sends. One transaction is not possible: only the provisioning role may write the tenant
row, and the release gate (`tools/checks/db-catalog.ts` 614-625) forbids it to read tenant tables. S1 alone is enough to be
safe: a marked tenant cannot leave maintenance, where sends, timers and events are held. So if the run stops after S1, after
S2 or during the load, nobody sends, and the next run goes on. Never S2 first: a stop would leave an open clinic without reminders.
The database cannot see the target from the source's transaction (row security), so the tool checks that the target never left
maintenance, and a cancel first **seals the target** (marks it as moved back to the source), then clears the source's mark.
The database lets a mark be cleared only on its own, on a tenant that is active and in maintenance and stays so in that
statement. Remaining limit: direct SQL as the provisioning role can clear a mark in one statement and reopen in a second;
the database cannot know that the target was not sealed. Only the tool holds that rule, and it writes an audit row.
The freeze (offboarding step 2) of a marked source also sets mode `normal`, because the export kinds are held in maintenance.
Checked in the code on 2026-12-22: the state `offboarding` alone holds the rest. The claim serves such a tenant only items with
`runs_when_offboarding`, and of all work kinds only `tenant.export` and `tenant.export_cleanup` declare it (`export/kind.ts` 105,
154): sends, timers, events, the Unite poll and writes, inbound processing and the consent mirror do not run. The API answers
only the export reads. Still written there, with no outside call: an incoming webhook or public form answer is stored and never
processed, and a delivery status is put on its attempt (a failed one makes a staff Task).
Added after the three reviews: the target is **claimed** before S1 (`move_source`, set once) and cannot leave maintenance until its
whole load has finished (`move_loaded_at`, written with the restore marker). The database counts every entering and leaving of
maintenance (`mode_changes`); the source remembers the target's count (`moved_target_changes`). No rule compares two clocks.
Tests: M = `test/moved-out.test.ts` (real queue, workflows, sends, export and move; simulated WhatsApp), O = `test/offboarding.test.ts`,
R = `test/restore.test.ts`.
- [x] The mark is refused unless the source is active and in maintenance. Suspended: refused, with the way out named. (M "is
  accepted only on an active tenant in maintenance"; R "a suspended source is refused source_suspended")
- [x] A marked source cannot be reopened, reactivated or suspended, also not by direct SQL as the provisioning role. A
  statement that clears the mark and leaves maintenance at once is refused. (M "a marked tenant cannot be reopened")
- [x] A marked source goes through all five offboarding steps from maintenance; an unmarked one still cannot. (O the two "M12-02a" tests)
- [x] A marked source after the freeze (state `offboarding`, mode `normal`) with a queued send, a due timer and a new incoming
  message makes no provider call, sends nothing and starts no run. (M "with a queued message, a due reminder")
- [x] Its waiting reminder runs and queued sends for the moved bookings are ended and never run, a crash between S1
  and S2, and between S2 and the load, included. A send a worker already holds is stopped, or the move waits for its result.
  (M the five tests of "a confirmed move ends the reminders", two operators at once included)
- [x] Cancelling after the target was opened is refused, also when both happen at once. (M "refused once the target was
  opened", "against the target being opened at the same moment")
- [x] The old clinic's offboarding (request, freeze and deletion) is refused until this move's whole load has finished in the
  target and the target was opened since; that stays true when the target is suspended or in maintenance later. (M "refused
  at the request, the freeze and the deletion")
- [x] A half loaded target is never opened, also after a cancel, also not by direct SQL as the provisioning role. (M "a cancel
  after a load that stopped part way", "while the move is still loading")
- [x] A move goes only into a new and empty tenant; the dry run says the same. (M "another real clinic in maintenance", "a clinic in use without any record yet")
- [x] Two operator hosts with clocks hours apart change no answer of the cancel. (M "two hosts whose clocks are hours apart")
- [x] A new tenant row carrying a mark, a claim or a count is refused by the database. (M "a new tenant row never carries a mark")
- [x] A worker that comes back after the move calls nobody; S2 checks for held work itself; an erasure at the same moment
  does not deadlock. (M the tests of "the source while its work is ended")

Choices made while building:
- Any work of the source a worker still holds refuses the move (`work_in_flight`), not only a send: an event or a timer could still
  start a run. The first check comes before the mark, so then nothing is written. A dead worker's work is ended by the move once its
  lease is over by 15 minutes (`LEASE_MARGIN_MS`), so an operator clock up to 15 minutes ahead is safe: a message it may have sent
  becomes "unknown outcome" and is never sent again.
- All waiting runs about a coming visit end, not only reminders. Runs about past visits, people and leads stay, held for good.
- Lock order, checked again after M12-21: lifecycle lock, runs, timer items, send items, attempts, outbox. S2 takes no sender lock: an
  erasure locks sender, contact, attempts, outbox, and never a booking's run or a work item.
- "New and empty" means: entered maintenance once and never left it, not the target of another move, nothing restored into it, and
  no contact, company, lead, deal, booking, consent, relationship, referrer, task, conversation or message, no WhatsApp or Meta
  connection, no published workflow and no person besides its first admin. Services, chairs,
  roles and Locations are set-up and may be there. Tenants made before migration 000073 are never "new".
- A claim is never taken back. A move that stopped between the claim and S1, or lost against a move to another tenant, leaves a target
  that only this move can fill; `cancel-move` seals it. A new tenant is cheap, a wrong unclaim is not.
- A cancel can seal the target between the claim and S1, when there is no mark to clear yet. So the move reads the target again after
  S1: sealed, it takes its own mark off and stops before S2. (M "a cancel that seals the target between the claim and the mark")
- A seal is for good. A cancel that stopped half way blocks the offboarding of both tenants until it is finished. The two can no longer
  cross: offboarding needs a target that was opened, a cancel one that never was. The earlier "take the seal off again" is gone.
- The move and the cancel print the ids of the coming bookings whose reminder or message was ended, or whose message has an unknown
  result; also when the command is run again. Staff act on that list until M12-02c.
- The audit rows of a move and a cancel name the other tenant (`other_tenant`, an id only), in both tenants' logs. Accepted in the
  review. No route and no export returns `moved_to` or `move_source`: only the operator commands print them.
- A marked tenant is not restored in place either (`moved_out`). Six older tests restored a clinic in place after moving it, or moved it
  twice; they now cancel the move first. One opened a half loaded target as superuser and went on; it now goes on in a new target.
- Known limits: direct SQL as the provisioning role can clear the source's mark in one statement and reopen in a second, and can
  write `move_loaded_at` without a load; the database cannot see the other tenant. An operator clock more than 15 minutes ahead
  can still take a live worker for a dead one. Raw messages of a moved source stay past 30 days until M12-07.
Reviewers: migration-reviewer, isolation-auditor, independent-reviewer.

## M12-02g Two loads into one tenant take turns
Status: done 2026-12-23 (Claude Code; branch `m12-02g-one-load-at-a-time`; code review passed) · Depends on: M12-02a · Migration: no · Decisions: PADR-021
Follow-up of M12-02a. GitHub found it on PR #255 (which changes no restore code): the test "two operators at once" failed once with
`load_failed (booking_attendees 23505)`.

Cause: the insert says `on conflict (tenant_id, id) do nothing`, and that names one key. Two loads that write the same row at the
same moment both pass that check; the later one then fails on the table's second unique key. Shown by slowing the index on a test
copy of the table: the same error 3 times out of 3 before the change, 0 out of 3 after it. The batch is one transaction, so no
row of it is half written or doubled; but the refused command is then a stopped load (see the last two points).

- [x] Every transaction of a confirmed load in the target (batch, data step, rebuild) first takes one lock per target tenant
  (`holdMaintenance` in `restore/run.ts`). The second load then finds the rows committed and counts them as already present.
  (`moved-out.test.ts` "M12-02g": fails without the lock)
- [x] "Two operators at once" passes 20 times in a row.

- `on conflict` was not widened to any key: that would hide a real conflict.
- No deadlock: the load lock is always the first lock of its transaction and is taken nowhere else. Lifecycle commands, the
  claim, the seal and the marker take the lifecycle lock only; the source is closed before the first batch, in its own transactions.
- A load that waits longer than the statement limit (5 seconds by default) for the other one's transaction stops with a raw
  database error. The same already holds for the lifecycle lock. Since M12-02h it is a named refusal (`waited_too_long`).
- **Running a stopped load again does not repair everything** (found in the review; older than this task). The permissions of a
  custom role go only into roles the same run inserted. If the first run stopped after the roles, the next run leaves their
  permissions out and still counts them as already present. The data steps for an older export have the same gap. Closed by M12-02h.
- The marker and the call list are outside the load lock. When two loads interleave, each one's audit row counts only the rows it
  inserted itself, so the counts of one run alone are partial.
Reviewers: isolation-auditor, independent-reviewer.

## M12-02b Read Unite once before a restored clinic reopens
Status: done 2026-12-23 (Claude Code; branch `m12-02b-unite-read-before-reopen`; last look of the reviewers before the merge) · Depends on: M12-02a · Migration: no · Decisions: PADR-058 D 2, 046, 047
Why: the Unite poll is held in maintenance (`unite/poll.ts` 408), so today nothing compares restored bookings with Unite before
the clinic reopens.
Steps: a step of the restore tool that runs the poll's own read and apply code once for every connected Location, under the
lifecycle lock; reads only, never a write to Unite. It applies with origin `restore`: no business event, no automation (the poll's
apply code emits `booking.created`, `rescheduled` and `cancelled`, `booking/external.ts` 58-60 and 122, and the workflows they
start would run at the reopening); each booking it changes is listed for staff. The result (complete or not, per Location) is kept for M12-02c.
Tests: U = `test/restore-unite-read.test.ts`, P = `test/unite-poll.test.ts`, C = `test/restore-unite-cli.test.ts`.
- [x] A booking cancelled or moved in Unite after the restore point is corrected before the clinic reopens. (U "cancelled, moved,
  new and vanished visits", "moved EARLIER in Unite")
- [x] A booking cancelled in Unite whose cancellation was already sent gets no second message after the reopening; no business
  event and no workflow run comes from this step, and staff see every booking it changed. (U "cancelled, moved, new and vanished
  visits", "a crash after the first Location")
- [x] A clinic reopened without the read, or a Location whose read failed, sends no second message either: its first complete poll of
  each window applies quietly, also after failed polls and a failed apply; later changes are messaged again; a clinic that
  was never restored is polled as before. (U the tests of "a Location that was not read before the reopening")
- [x] An incomplete or failed read changes nothing and is reported as not done for that Location. (U the tests of "a read that
  cannot be trusted")
- [x] The result is stale as soon as any load begins or writes, and the read is refused while a load is unfinished. (U "a restore that began")
- [x] A tenant that has nothing to do with Unite skips the step and says so; one whose visits came from Unite but that is not
  connected, or whose old clinic was, is not done. The command works from arguments to exit code. (C) No write call reaches Unite (simulator). (U "a clinic
  without an active Unite connection", "visits from Unite at a Location that is not connected any more"; the write list of the simulator is checked after every test)

Choices made while building:
- One command, `read-unite`, over the nightly window (30 days back, 365 ahead). Unite is asked with no transaction open; then one
  transaction per Location, under the exclusive lifecycle lock, applies everything of that read with its result, or nothing.
- The result is kept in audit rows (`unite.restore_read` per Location, `tenant.unite_read` per run); no column was needed. It is valid
  only for the same stay in maintenance, the same number of loads begun (`tenant.restore_started`, one audit row before the first batch
  of a run) and the same binding. M12-02c asks `uniteReadState`: null means "run
  the read first", and a Location that is not `complete` goes on the call list.
- Not read before the reopening (M12-02b review, high): the poll itself decides, with no flag for the operator (`unite/after-restore.ts`).
  A window is quiet until an audit row proves that everything in its range was compared since the last load. A real change made
  between the reopening and that first poll is not messaged: it is on the staff list (`unite-changes`), marked "patient may not know".
- Only a Location the load wrote Unite visits into is quiet (`unite.restore_loaded`), not one connected later. When the audit rows and
  the tenant's own last restore do not fit together (rows lost, or brought back by an export), every Location is quiet until a new proof.
- Staff are told in the app: each booking a quiet poll made or changed opens one attention item. A new kind needs a migration, so
  it is `operation_conflict` (holds no reminder, cancels nothing) with the new answer field `after_restore`: `new` says that no reminder is
  set up (M12-02c: at least one reminder could not be set up). A Location still quiet a day after the reopening gives one ops alert (`unite.quiet_after_restore`); two days when
  only the nightly window is open. A switched off or missing connection has no watch: since M12-02c the worker's hourly
  look gives the same alert for it.
- A stopped restore that cannot be finished is given up by name (`abandon-restore`, audited). It counts as a load, so Unite is read again. The
  first load of a move cannot be given up: M12-02a's rule stays.
- A waiting reminder follows a visit that Unite moved (`followBooking` in the workflow engine): without an event it would have kept the
  old time, too late for a visit moved earlier. No run is started and none is sent.
- A cancelled and a new visit of one patient are not joined by the read: staff get a `possible_rebooking` item.
- A Location with visits that have no link to Unite is refused (`bookings_without_link`): each appointment would load a second time.
- Move: the mobiles of the appointments THIS read sees are looked up in the old tenant's erasures, and a match is carried into the new
  tenant: neither the read nor a later poll brings that person back. Everyone else who was erased there can still come back by a
  later appointment, a lead sweep or an import: M12-02f. Without the erasure key nothing is read.
  Closed in M12-04: nor with a wrong or incomplete key, of this clinic or of the old one in a move (`fingerprintKeysFit`).
- The ordinary poll no longer applies an answer when maintenance began while it was asking (P "maintenance begins during the call").
- For M12-02e: links load only when the target's Unite connection has the SAME id as the source's, and binding a Location is refused while
  it has visits without a link. So: connect with the source's connection id, run the move again, bind, then read.
- Known limits: an erased person whose appointment has no readable mobile is not recognised, as in the ordinary poll; a write to
  Unite without a known result cannot be solved in maintenance; a changed doctor of a restored visit is not recorded (M12-06a).
Reviewers: isolation-auditor, independent-reviewer.

## M12-02e Release the source's WhatsApp number and Meta Page during a move
Status: done 2026-12-23 (Claude Code; branch `m12-02e-release-connections`; no migration; isolation audit and independent review passed) · Depends on: M12-02b · Migration: no · Decisions: PADR-021, 031, 041, 045, 048, 081
Built after 02b and before 02c: 02c needs an active sending connection in the target.
Why: one number or Page has one active route in the whole platform (`route_active_unique`, 000010 56). A marked source keeps it until
offboarding step 5, so the target answers `channel_unavailable` or `page_unavailable` and the clinic has no WhatsApp.
Findings, checked in the code on 2026-12-22:
- **The target cannot connect anything while it is in maintenance.** Connecting WhatsApp, a Page or Unite is a POST and answers 503
  (`http/auth.ts`, `allowedInMaintenance`); the WhatsApp and Page work, the template sync and the lead sweep are held
  (`messaging/settings.ts` 639, `leadads/requests.ts` 237, `messaging/templates.ts` 362, `inbound/sweep.ts` 167); and the target has no
  staff yet, because people are invited again. What must change: an operator command that calls the existing connect services
  directly for the target, then assigns the number to its Locations and reads the templates once. The routes stay closed.
- **Unite has no such route**, so the target can be connected to Unite before the release. It must be, before the step of 02b runs:
  without it every Unite booking of the move ends on the call list.
- **WhatsApp messages sent between the release and the target's connection never reach the platform.** The webhook is deleted at
  Gallabox and the adapter has no call that lists messages (`messaging/types.ts` 168-195). A STOP or a cancellation can be among
  them. That Gallabox shows them in its own inbox is assumed, not verified.
- **Meta leads of that time are found again** by the lead sweep, which looks back 48 hours (`inbound/sweep.ts` 16), but only if the
  target is connected and out of maintenance within 48 hours of the release.
- `removeConnection` changes nothing when the provider fails (`provider_failed`). `removeMetaPage` releases the Page also when Meta
  refuses (`unsubscribe_unconfirmed`, with an alert). After a crash a secret can stay behind a connection already `removed`.
Steps: one operator tool, `tools/ops/move-connections.ts` (`npm run ops:move-connections`), five steps, each with a dry run, handle, ticket and
audit rows (ids, counts and times only): `connect-unite`, `prepare-keys`, `release-connections`, `connect-target`, `confirm-gap`. Runbook:
`docs/runbooks/restore-tenant.md` section 2c.
Tests: C = `test/move-connections.test.ts` (real export, move, Gallabox and Graph clients against local fakes), L = `test/move-connections-cli.test.ts`
(the tool as a process), U = `test/restore-unite-read.test.ts`.
- [x] The purpose the clinic gave each template (`platform_category`) is read from the export of the move, never from the live source, and is set
  on the templates of the new connection. Meta's status and category come only from the provider's list. (C "number, Page, Locations, template purposes and leads arrive")
- [x] The release is refused unless the tenant is a marked source whose runs and sends have been ended (S2), and while a send
  is still in progress. The move itself never releases anything. (C "not a finished move, a sandbox, keys that do not work, work in flight"; the move alone releases nothing: C "number, Page, Locations, template purposes and leads arrive")
- [x] A crash after each step, a provider failure and a second run all end the same: routes released once, no secret left, no second
  provider call for a connection already removed. When Gallabox fails the number is not released here, and the command says so and that
  the number may have lost its webhook already. (C "stopped, failed or run twice", five tests on this; not every single line is stopped, see the limits)
- [x] Messages the source received before the release stay stored, unprocessed, and are counted by 02c. (C "number, Page, Locations, template purposes and leads arrive": the old clinic's inbox is the same after the release. The counting is 02c's)
- [x] A target in maintenance gets WhatsApp, a Page and Unite through the operator command; the API routes still answer 503, nothing
  is sent, and after it 02c finds an active sending connection for each assigned Location. (C "number, Page, Locations, template purposes and leads arrive" and "is made under the same id"; U "the real order after a move"; the 503 of every write route: `test/maintenance.test.ts`)
- [x] The command refuses the release when the target's keys or token do not pass their check, so the gap never starts without need.
  It prints the start and end of the gap; the target opens only on a recorded fact: the gap was confirmed, everything was given up by name, or there was nothing to release. What was given up and is still connected in the old clinic must be named once more at the opening. Only the first opening after a move is concerned. (C "the new tenant opens only on a recorded fact", five tests; the printed times: L "prints the gap with its start and end"; C the refusals and C "number, Page, Locations, template purposes and leads arrive", `connection_gap_open`)
- [x] A lead made during the gap is in the target after it opens, when that is within 48 hours; later, the command warns. (C "number, Page, Locations, template purposes and leads arrive"; the warning after 48 hours: C "a number another tenant took meanwhile" (the time and the leads nothing brings), printed by the tool)
- [x] After a release and a cancelled move the source has no connection and can connect the same number and Page again. (C "the new tenant gives back what it holds")
- [x] Only the named source's connections are released and only the named target's are made; another tenant's route, connection and
  secret never change, and a number held by a third tenant is refused as unavailable. (C "number, Page, Locations, template purposes and leads arrive" (a third clinic is unchanged) and "a number another tenant took meanwhile")
Decided by the coordinator under the owner's no-stops instruction, not by the owner:
- Five steps instead of two. `release-connections --side target` frees what the target of a cancelled move holds.
- A lead is entered as processed in the target only when the Inquiry made from that very lead is there (the source's pair of lead id and Inquiry id,
  read live). Never decided by time. A lead that cannot be tied is left to the sweep and counted: a visible double is better than a lost patient.
- The clinic confirms the settings checklist again; it is not copied. The gap confirmation is a check in the code, not in the database.
Limits:
- A lead whose person was erased in the source has no pair or no Inquiry any more. Since M12-02f the first sweep refuses such a person. The command counts and prints such leads (`maybe a person who was erased`); it cannot tell them from other leads without an Inquiry.
- The Unite credential is stored, not checked. A number on Meta Cloud is named and not touched (no adapter).
- The opening looks at the gap twice: early, for the message, and under the exclusive lifecycle lock. It cannot look in the transaction that writes the tenant
  row: that role may not read the audit log, and a grant for it is refused by the catalog check. So the look leaves a row, and a release that finds it stops.
- A connection that a move brings only for its history (M12-04: `removed`, no key, under the old id) is never released, connected or counted. (C "number, Page,
  Locations, template purposes and leads arrive" and "the new tenant gives back what it holds")
- One audit row per command in the target (`tenant.connection_step`), also for a refused or incomplete one. A process that is killed leaves none.
- Leads parked while nobody has the Page: only ids are kept, and nothing reads them back into a tenant. But a third tenant that claims the Page got the
  leads of the 48 hours before from Meta by its first sweep. Fixed: when another clinic had the Page, the sweep starts at the end of that clinic's last
  connection. While that clinic is itself in a move, or released the Page for one in the last 48 hours, it starts at the own connect: its leads of the gap
  are still its own. All tenants linked by moves, cancelled ones too, are one clinic. The tool counts with this same function. The target of a move whose Page
- **An ordinary clinic can miss leads too:** when it connects a Page that was last held by a clinic in a move (or one that released it for a move in the last
  48 hours), its first sweep starts at its own connect. Leads made while nobody had the Page are left out, and nobody is told: they may be the other clinic's.
- The opening reads what the old clinic still has just before the leads made before that ended; the tool says until when. (C "one clinic over several moves", three tests, and
  "a Page another tenant claims after the release")
- The opening reads what the old clinic still has just before the lock of the new one. It can only get less: a moved clinic cannot connect anything.
- A send whose worker died is waited for only until its lease ended and 15 minutes more (usually about 20 minutes, at most about half an hour).
- **Incident, 2026-12-23, while the tests of this task were written.** The first runs of `test/move-connections.test.ts` very probably sent
  template requests to the live Gallabox address (`server.gallabox.com`), which was not allowed. The test's worker used the address built
  into the program instead of the local fake; the failure was handled as an ordinary provider failure. The keys and ids in them were
  synthetic; no real key and no patient data. The traffic was not captured, so this is concluded from the code and from the
  runs, which took 47 seconds before the address was blocked and 8 after. Prevented now for every test: `test/support/network-guard.ts`, loaded by
  `vitest.config.ts`, refuses each connection and name lookup that is not to this machine or the test PostgreSQL, also in the Node
  processes a test starts (`test/network-guard.test.ts`). Not covered: programs that are not Node, worker threads, the browser suite.
  **An older case, found by the first full run with the guard.** Since commit `d0804d5a` (2026-11-23) the test `test/m4-composition.test.ts` very
  probably sent a WhatsApp send request to the live address of the provider on every full run with a network, on developer machines and in GitHub,
  up to about four times in a run. The keys and the recipient in it were made up. Nobody saw the answers. The cause: one worker in the test was
  built without the local fake and took a reply that an earlier test had queued. It uses the fake now, and the guard blocks such a call.
  **A run now fails at its end** when a test was refused by the guard and did not announce it (`expectRefused`), also when the program swallowed the error.
- Not verified with the providers: whether Gallabox shows or sends later the messages of the gap, whether a Page token survives the disconnect.
Follow-up **M12-02e-F1, three more tests without a local fake** (not built; needs nothing from the owner): `test/m5-composition.test.ts` 46,
`test/m6-notice-wiring.test.ts` 42 and `test/unite-erasure-composition.test.ts` 99 build a worker with a secret store and no fake address for WhatsApp. None makes
a call today, and the guard would block it and fail the run. Give each the fake. The composed worker also has no setting for a fake Meta address.
Reviewers: isolation-auditor, independent-reviewer.

## M12-02h A load that stopped is finished by the next run
Status: done 2026-12-23 (Claude Code; branch `m12-02h-finish-stopped-load`; isolation audit and independent review passed) · Depends on: M12-02b, M12-02g · Migration: no · Decisions: PADR-021
Why: found in the review of M12-02g. Role permissions (`onlyInto`, `restore/core.ts`) and the data steps for an older export worked only on
the ids the same run inserted. After a stopped load the next run found the roles present, never inserted their permissions, and
reported them as already present. The clinic then opened with custom roles that allow nothing, and nobody was told.

How: a role and its permissions are written in one transaction, and so are a row and its data steps. A stop leaves both or neither,
so the next run never has to guess what an earlier one did.

- [x] A stopped load leaves no role without its permissions and no row without its data steps. (New wording, confirmed by the
  coordinator 2026-12-23; before: "`onlyInto` entities and data steps also finish what a stopped earlier run left".)
  (`restore-stopped.test.ts` "a move, with an export of an older version whose data step must run exactly once per row", "stopped
  between a role and its permissions")
- [x] Rows that `onlyInto` left out are reported as left out, never as already present. "Already there" is now looked up by the row's own
  key; the command prints a third word, "left out". (both acceptance tests: every exported row is in exactly one count)
- [x] Role permissions that the clinic changed on purpose after the export are not overwritten and not added back. The audit rows that the
  export does not hold tell this, no clock is compared. ("a load stops, the clinic opens, an administrator takes a permission away",
  "a permission taken away after the export stays away when the role itself is lost later")
- [x] A wait that times out (57014, or the lock limit 55P03) is the named refusal `waited_too_long`, for a restore, a move and a cancelled move.
  It says to run the command again. ("another command holds the clinic": the test sees that the wait was for the other session's lock;
  only 57014 is made to happen)
- [x] Acceptance test: stop a load after every entity type in turn, run it again, and compare with an undisturbed load. It goes through every
  registered sink, also inside a type's second batch and in a rebuild, for a move and in place; another clinic stays unchanged. It fails with the name of an entity type that has no row in `test/support/restore-world.ts`.
  It was seen to fail with the old way of writing permissions and with the old, late data steps.
- [x] From M12-04: a load that stopped can leave removed WhatsApp connections that only hold history, with their routes, and no thread
  on them yet. The next run of the same load uses them: one row per connection, no second one. After `abandon-restore` they stay where
  they are, as no live connection. The target of a cancelled move can only be offboarded, and its deletion removes them.
  ("a move that stopped right after they were written", "a restore in place that is given up", "a cancelled move")
- [x] From M12-04: the clinic can be opened between the check and the write of these rows, because the connector role cannot read its
  state. Decided: no migration. The state is asked once more right after the write, so the load stops there; the rows stay, and they
  can do nothing. ("the clinic was opened and closed again": opened and left open, both before and after the check)
- [x] From M12-04: those rows now belong to a run of this stay in maintenance (`stillThisRun`, before and after the write). When the clinic
  was opened and closed again, the run begins again, so an older comparison with Unite no longer counts. (same test; seen to fail
  without either of the two)

- When nothing can tell why a role lacks a permission, nothing is added (nobody's access is widened) and the command lists the role by id
  with the permissions. The names are printed last, in a part marked as not for the ticket; they are never in the audit data or a log.
- A permission that was taken away and given again after the export does not come back with a role that was lost: it is listed.
- A data step now runs in the transaction of its rows: it sees them and what loaded before them, never rows of a later stage.
  It declares what else it reads (`reads`); one that reads the same or a later stage is refused before the first write.
- Entities written with their parent (`into`) may have no `owners` and no `before`: `checkSinks` refuses it, or an erased person's row could
  come back unseen.
- The refusals M12-04 asks before the old clinic is closed are asked of every run. In a second run the old clinic is already closed, and
  they still change nothing in the new one; `messages_waiting` needs `--accept-waiting-left-behind` again.
- By reading the code, not tested: not the same as an undisturbed load, and harmless: when the WhatsApp connection itself was lost, a first restore in place leaves its
  templates out (missing a reference), and a later run puts them back, blocked, on the removed connection.
Reviewers: isolation-auditor (safe to merge), independent-reviewer (ready), 2026-12-23; their low findings are worked in.

## M12-02c Reminders set up again after a restore or move
Status: done 2026-12-23 (Claude Code; branches `m12-02c-reminders-again`, part 1, and `m12-02c-part-2`; isolation audit: safe to merge; independent review and ui review: ready) · Depends on: M12-02e · Migration: no · Decisions: PADR-058 D 4-5, 021, 025, 046
Steps: an engine-owned function that starts the reminder run of a future booking directly, with no business event. It holds the
tenant's lifecycle lock exclusively. A fixed trigger id is made from booking and workflow. The database key also contains the
workflow version, so the function itself checks: any run with that id, in any version or state, counts as done. A separate
step in `tools/ops/restore-tenant.ts` after M12-02b; `docs/runbooks/restore-tenant.md`.
A booking and its reminder go to exactly one of three groups:
- **set up again:** booked, reminder time ahead, active reminder workflow, active sending connection for the Location;
- **call list:** time passed; no such workflow or connection; contact not usable; a Unite booking whose Location had no complete
  read in M12-02b; or a step that was handed over but never reached the provider (action log row, but `message_attempt` queued,
  pending or failed), or nobody knows whether it did (`outcome_unknown`; a load stores a pending attempt so, M12-04);
- **nothing to do:** already sent (`message_attempt` for that booking and workflow accepted, sent, delivered or read),
  or a run still waiting. In a move this is read from the live source, not from the export: the source may have
  sent after the export was made.
Tests: R = `test/reminders-set-up.test.ts`, K = `test/reminders-set-up-cli.test.ts` (the whole real way of a move by the commands alone),
U = `test/restore-unite-read.test.ts`, M = `test/move-connections.test.ts`.
- [x] A restored booking whose reminder time is ahead gets one reminder, at the right time, through the normal send gates
  (consent, opt-out, contact time). One whose time has passed gets none and is on the call list.
  (K; R "each patient is reminded once", "every case of the table")
- [x] Two reminders on one booking, one passed and one ahead: only the later one is sent and the booking is on the list.
  (R "two reminders")
- [x] A second run, two runs at once, a crash in the middle, and a workflow published again in between never give a second send.
  (R "each patient is reminded once", "a paused, an archived and a changed automation")
- [x] A suspended source: the move's re-arm is refused. After the source is reactivated and put in maintenance, sending one
  reminder on the way, move and re-arm give exactly one send in total.
  (R "suspended is refused")
- [x] No active sending connection: every booking is on the call list and no run is made.
  (R "every case of the table": a Location without a number)
- [x] Cancelled bookings are never set up. A booking with an open "missing", "needs attention" or "unknown outcome" item (Unite) is
  never set up and is on the call list.
  (R "every case of the table"; one kind of open item is tested, the step asks for any)
- [x] A time that passes between this step and the reopening is not sent late; the reopen command prints those bookings.
  (R "two reminders"; K: the command prints `CALL NOW`)
- [x] No business event is written; only reminder workflows start (no confirmation, no review request).
  (R "each patient is reminded once")
- [x] Reopening a move's target, or a restored tenant, is refused until this step has finished; a stopped run prints "reminders of
  N bookings are held: run again or cancel the move".
  (K, R "each patient is reminded once". Printed: the held visits by id and the command to run)
- [x] The step refuses outside maintenance and before M12-02b has run. Another tenant's bookings and workflows are never read
  (in a move: only the named source).
  (K; R "an ordinary maintenance", "every case of the table")
- [x] In a move the consent and opt-out state is read from the live source, not only from the export (`inbound.whatsapp_consent` is
  not in the export before M12-04). A contact who refused reminders there (a WhatsApp opt-out for transactional messages) gets
  none and is on the call list. A STOP refuses marketing only (PADR-048): the reminder still goes, and the STOP is in the target
  before it may open, so no marketing message is sent.
  (R "what happened in the old clinic after the export", "a STOP after the export")
- [x] In a move, a contact with a message the source received but did not process (`inbound.inbox`, not processed) is never set up
  and is on the call list: the message may be a STOP or a cancellation. One that cannot be tied to a contact is counted. The tool
  prints the number of such messages, and the target cannot be opened before that was printed and accepted by the operator.
  (the same test)
- [x] After a cancelled move the source's reminders, ended by the move (`tenant_moved`), are set up again before it reopens.
  (R "a cancelled move")
- [x] From the last review of M12-02b: a Location whose connection is disabled or missing after the reopening gives no alert (the
  watch does not run for it); only the runbook covers it. It is alerted or named here as well.
  (U "a Location that was not read and has no working Unite connection". The worker looks once an hour; the alert comes once)
- [x] From the same review: when the one `unite.restore_loaded` row of a Location is lost, that Location polls in the ordinary way. Fix: loads
  counted, no such row, and restored visits from Unite at the Location: a proof is still required.
  (U "the row that says a load wrote visits here is lost". The trace is the change feed, which is kept 30 days)
- [x] A visit first seen by a quiet poll after the reopening (M12-02b) started no run: that poll calls the same set-up function for it, and
  its reminder is sent once. The attention item then no longer says that a reminder is missing (`after_restore: new`). A visit the
  read before the reopening found is set up by this step like any other.
  (U "a visit first seen by a quiet poll gets its reminder". **The coordinator's choice, open for the owner:** a new visit whose reminders all wait
  gives no attention item; one with a reminder that cannot be set up, or a person nobody can write to, keeps its item. The item's sentence and the
  description of `after_restore` in the contract say so (no change of the answer). Such a visit gets no confirmation message and stands in `unite-changes`)
- [x] From M12-03: a run ended by a load (reason `restored`) is not "done". Such runs keep their trigger id, and two unique keys then block a new
  run: the fixed id of this step, and the booking's own id that "arm existing bookings" uses (`armBackfill`: workflow, version, trigger
  id, `on conflict do nothing`). A move clears `backfill_armed_at`, so the button works again, but it arms nothing for a booking whose
  ended run came from the old backfill, and gives no error. Both ids need one more part, and a test arms such a booking again.
  (R "a message type switched on with a backfill after the restore")
- [x] In a move, with no workflows in the target yet, every booking is on the call list (M12-03 improves this).
  (R "a paused, an archived and a changed automation": no active one)
- [x] After the opening, from the last review of M12-05: the first lead sweep of a moved clinic asks for the leads since 48 hours before the **opening**, not before its own run
  (`src/platform/inbound/sweep.ts`, `since`). Today a first good run more than about 15 minutes after the opening can miss a lead that the list of the opening called
  "comes by itself"; until this is built the runbook has the operator check each one. A test: the first good sweep runs hours late and the lead still arrives, once.
  (M "the first lead sweep after the opening"; the new command `check-leads` names what did not come)
- [x] A clinic does not open while a Location that Unite ran is not connected to Unite, unless the operator names it.
  (R "Locations Unite ran in the old clinic")

Found while building:
- **After a move no reminder would have been sent.** A Location's settings row (`platform.location_locale`: language, currency, holidays, business hours) is not in the export (its time zone is), and the
  send action stops without them (`no_location_locale`), at the time of the reminder. Only the whole real way (K) showed it. A Location a load
  brings now starts with the pack of its country, like a new Location; settings that are there stay. Nothing in the product changes these settings today, so nothing is
  lost. The step also asks the send action's own question: a Location without settings puts its visits on the call list (`no_location_settings`).
  Since M12-06a the export holds these settings, and the clinic's own win over the pack. (`test/restore-booking-settings.test.ts`, "a Location's own language, holidays and hours":
  in place, in a move, and an older export, which gets the pack)
- **A gap in the opening, made by this task and closed in it.** The opening looks in one transaction and writes in a second. In a clinic where nothing was
  loaded the first left no row, so a waiting load or read of Unite could run in between. Every opening now leaves one (`tenant.reopening`,
  or `tenant.move_target_opening`), so an ordinary end of maintenance has two audit rows.
- **From the isolation audit and the independent review of part 1** (each with a test, in R unless named):
  - The people of a visit are compared with the old clinic: erased, merged, on hold, another number (also another main number, or none), another person,
    another Location, or a Location with another name or time zone. No automatic reminder; the call list says whom not to contact and which number not to use ("people changed in the old clinic").
    A reminder switched off there after the export is not sent by itself either ("switched off").
  - A waiting run that counts from an old visit time is ended and judged anew; one whose visit goes on the call list ends ("a reminder that waits").
    Through the real Unite read the run follows the visit by itself: `test/restore-unite-read.test.ts`, "changed in Unite after the reminders were set up".
  - The done row names the messages of the old clinic by id. A message that arrives there later refuses the opening (`messages_since_reminders`).
  - What the opening's write can refuse is asked before its mark ("a move cancelled while its target is being opened").
  - A person erased in the old clinic after they were loaded: no automatic reminder, and the call list says so. Since M12-02f the clinic does not open with them.
  - Not compared, on purpose: the doctor and the service (no message names them), a corrected first name, the template and times of a workflow edited there.
  - What K does not run as a command: `prepare-keys`, `release-connections` and `connect-target` call the provider; they run as functions against the local fake.
- **From the reviews of part 2:** what a load wrote is found by the ids between its start and its end, not by reading the whole change feed at each poll (206,000 entries:
  20.5 ms before, about 6 ms after; measured before the last repair, which finds the end of a stopped load in another way). A load that stopped ends with the run that finished it (U "a load that stopped and was finished by a second run"). The wires to the worker
  have their own test (`test/restore-watch-wiring.test.ts`).
- The row of a finished step is written by one function (`recordRemindersSetUp`), also for tests about something else.
- Measured: 3,001 coming visits, 4.4 seconds; a second run 0.8 seconds.
Reviewers: isolation-auditor, independent-reviewer.

## M12-02d A move uses an export made after the source was frozen for the move
Status: done 2026-12-23 (Claude Code; branch `m12-02d-freeze-lock`; part 1 of 2, a complete freeze, done 2026-12-23: isolation audit and independent review passed; branch `m12-02d-export-after-freeze`: part 2, the export for a move, built: isolation audit "safe to merge" and independent review "ready, given green runs", both on cafeb1d0) · Depends on: M12-02c · Migration: no · Decisions: PADR-021, 030, 074, 100
Why: today an export can only run before maintenance starts, so every change between the export and the start of maintenance is
lost in a move, in silence. Found while preparing M12-02a.
Finding, checked in the code on 2026-12-22: `tenant.export` and its cleanup declare `maintenance: 'hold'` (`export/kind.ts` 105,
154), and `POST /v1/exports` answers 503 in maintenance. Reasons given in the code: "maintenance holds every bulk job"
(`kind.ts` 152) and "a restore may be running, so an export does not open here" (`http/auth.ts`, `allowedInMaintenance`). PADR-021
names only pollers, automations and sends as paused, so no accepted decision forbids an export in maintenance. The reason that
counts: an export must not read a tenant while a restore is writing into it. Also: `generated_at` in the manifest is the END of
the export, and each page is its own transaction, so only an export made while nothing changes is one consistent picture.
Steps: an operator command that queues the export for a named tenant admin (as offboarding step 3 does; the PADR-074 fence stays)
while the tenant is in maintenance. That one item may run in maintenance (decided per item, as `suspendedByItem` is for
suspension); every other export stays held. It never runs at the same time as a restore into the same tenant.
The move compares the export's `requested_at`, never `generated_at`, with the source's `maintenance_since`. Runbook: the new order.
- [x] An export can be made while the source is in maintenance; an ordinary export stays held, and the API still answers 503. (G "in maintenance its export is written"; `export.test.ts` "in maintenance nobody can ask")
- [x] A move refuses an export requested before the start of the source's current maintenance, dry run included, and names the way out. (G "only an export made in this maintenance", "one asked for in an earlier stay")
- [x] The export starts only when no work item claimed before maintenance is still held by a worker; a write in progress when
  maintenance began is in the export. (G "work a worker took before the maintenance"; for staff F "a write that is open when maintenance begins")
- [x] A booking, a contact and an opt-out changed just before maintenance are in the target after the move. (WhatsApp consent is
  exported from M12-04 on; until then the opt-out is taken from the live source, M12-02c.) (G "what staff changed just before the maintenance")
- [x] An export and a restore into the same tenant never run together. A restore in place still accepts an older export. (G "an export and a load into the same clinic"; F "a load and an export of the same clinic")
- [x] A person whose rights were removed while the export ran gets no result; another tenant's export id is refused. (G "a right taken away while it is written", "only an export made in this maintenance")
- [x] Small follow-up from M12-04: a source whose offboarding was requested before maintenance is refused as `offboarding_started`, before the
  target is claimed. Today it is refused as `source_live`, which names the wrong cause, and the target is already claimed.
  (F "refused as offboarding_started", "requested after the first look")

F = `test/freeze-lock.test.ts`. **Pull request 1** (no migration, no change of the API contract) makes the freeze complete. The points still open need the export inside
maintenance, which is pull request 2. Until that is merged, a change made between the export and the freeze is still lost in a move, and no real clinic is moved.
- **What was wrong.** A request read "not in maintenance", and could save after maintenance had begun. Now a request of the staff or of a service client that maintenance refuses holds the
  clinic's lifecycle lock (shared) from its first statement to its commit, so a freeze begins before it or after it. An invite link and the WhatsApp webhook do the same.
  This is the half of "a write in progress is in the export" that is about staff. The half about work items is pull request 2. (F "a write that is open when maintenance begins")
- **What still writes without the lock, and why that is safe.** The webhook of Meta leads: it only stores the entry, which is in no export; its processing is held in maintenance, and a move names what is left
  (`entries_left_behind`). Sign-out, a switch of the clinic and the second factor: maintenance allows them, and they write only sign-in data, which no export holds. The operator commands: see the table in part 2 below.
- **A WhatsApp notice that arrives in maintenance** ("delivered", "failed") was applied at once: a failed one made a staff Task in a clinic that, after a move, nobody opens again. Now it is kept as an inbox entry
  (ids, a status and a time; no number, no text), WhatsApp gets the same answer, and it is applied once when the maintenance ends, also after a restore in place. In a move a failed message that was promised to a
  patient puts its visit on the call list (`message_failed_in_old_clinic`); without a coming visit it is printed by id with its visit, and must be accepted like an unread message. One that comes after the reminders
  step stops the opening (`messages_since_reminders`). It is no message of a patient, so an export does not count it as waiting. It is cleared after 30 days like a message. In a moved-out clinic one
  that was never processed is cleared only after its offboarding was asked for, because that is refused until the new clinic has opened. (`test/m4-composition.test.ts` "M12-02d", `test/reminders-set-up.test.ts` "a message of the clinic that did not arrive", `test/raw-message-purge.test.ts`)
- **The backfill of role templates** skips a clinic in maintenance and names it, in the dry run too. (`test/ops-backfill-role-templates.test.ts`)
- **What the lock costs a write request**, measured 2026-12-23 on the development machine while other tests ran (small write through the real API and PostgreSQL 18, half with the lock and half without, mixed):
  on a busy Mac with the database on the same machine:
  one after another 10.9 ms before, 11.3 ms after (median of 1,500 each; the slowest 5 % from 14.0 and 14.4 ms). Ten at once: 20 to 26 ms before, 21 to 29 ms after, with no steady difference above the noise.
  In production it is one more round trip to the database for each write, plus the wait behind a command: at most about 5 seconds in all, for that clinic only.
- **No command waits without an end.** New writes of a clinic stand behind a command that waits for the lock alone. So a command waits 2 seconds, lets the others through for one second, tries once more, and is
  then refused as `waited_too_long`. Of `end-maintenance` the first half may be written by then: it says so, and the same command finishes the opening.
  Every other refusal of the second half says it too, and never "Nothing changed". A read of Unite before the opening that waited too long names its Location `waited_too_long`. When step 3 of an offboarding waited
  too long, one retired row of its export stays; the next run makes a new one. (F "a command that waited too long")
- **A load does not begin or go on beside an export of the same clinic** (`export_running`). This pull request looks from the side of the load only; the side of the export follows in pull request 2. It is asked in the dry run, and under the locks before every batch. A dead worker is waited for until its lease and 15 minutes are
  over. An ordinary export is not started in maintenance, so looking from the side of the load is enough today. A restore in place takes an older
  export as before. (F "a load and an export of the same clinic")
- Found: a clinic whose offboarding was requested cannot be put in maintenance at all (the database refuses it). So "put it in maintenance first" was no way out for it.
- Lock order where one transaction takes several: load lock, lifecycle lock, other advisory locks, rows. The freeze of an offboarding and a request that renews its session: tested in both orders, no deadlock.
- **It also closes the known limit of M12-02f** (an erasure already running when maintenance begins).
  Closed for the request itself: every write request takes the lock before it reads the mode. The record of an erasure is written in that request; its later job
  only deletes. That is enough for the new clinic, which gets the record. It was not enough for the old one: a job the freeze held never ran after the move, and the number stayed in the export and in
  the old clinic (found in the audit of M12-02f, closed there). An erasure job claimed before the freeze is waited for by the export of part 2, as all held work.
- **Follow-up M12-02d-F3, open; proposed date: before the first real move** (found by the isolation audit, 2026-12-23): WhatsApp can report a failure of the old clinic's message only after `release-connections`. The old clinic does not get it any more, and the
  new one cannot match it, because an export does not hold `provider_message_id`. So nobody is told. Choose: export that id, or match the notices of moved messages. Until then the runbook says it.

G = `test/move-export.test.ts`, R = `test/reminders-set-up.test.ts`. **Pull request 2** (PADR-100, no migration, no change of the API contract): the export for a move.
- `ops:restore-tenant -- export-for-move` asks for it while the old clinic is in maintenance. Only its work item gets the right to run then; the same command says how far it is. (G "the command")
- The proof a move asks for is the audit row of that command: the same stay in maintenance and the same number of loads, by count. The time is a second look. A stay that ends and begins again
  between the checks of a move and the closing of the old clinic is seen too. (G "what a move accepts")
- The export waits for work taken before the maintenance. At its end each item must be as it was at the start, by its number of claims, one by one. (G "work a worker took before the maintenance")
- An export and a load take the same lock (the load alone, exports together, so two exports of a clinic do not wait for each other), and each looks for the other when it begins. So the look before every batch of pull request 1 is now a look at each beginning of a load. (G "an export and a load")
- The clean-up of export files runs in maintenance. Every kind that can run in maintenance says whether it changes what an export holds (`besideExport`); a kind that does not say it cannot be registered.
- **About the older tests.** Tests of what a move does with an export still take the export first. `moveEarlierExport` (`test/support/move.ts`) writes the proof for them. The real order runs in G and in the
  two command tests (`export-move-cli`, `reminders-set-up-cli`). No assertion was removed.
- **Every operator command that writes in a clinic, and what it does beside a move** (asked by the isolation audit; the check at the end of the export sees only the work queue):

| Command | Beside a frozen clinic |
|---|---|
| `tenant-lifecycle` | Holds the lock alone. Every opening counts, so the export is refused |
| `offboard-tenant` | Refused in maintenance; a request made before it refuses the move |
| `restore-tenant` restore, move (as the target) | Not beside an export; every load counts, so the export is refused |
| `restore-tenant` abandon-restore | Counts as a load, so the older export is refused |
| `restore-tenant` cancel-move | Holds the lock alone and writes into the old clinic: it takes the mark off. The same export can be used again (R "a cancelled move, the reminders step in the old clinic") |
| `restore-tenant` unite-changes, check-leads; `decision-due` | Only read |
| `backfill-role-templates` | Skips a clinic in maintenance |
| `register-client` | Goes through the API as an administrator: 503 in maintenance |
| `move-connections` | Works only after the old clinic is marked as moved, and writes connections and history there |
| `restore-tenant` read-unite | **Not refused, named.** Holds the lock and needs maintenance, so it can run between the export and the move. It corrects visits; the new clinic gets the older ones and corrects them with its own `read-unite`, before it opens |
| `restore-tenant` set-up-reminders | **Not refused, named.** After a cancelled move it is the right step; the new clinic sets its own reminders up again (R "a cancelled move, the reminders step in the old clinic, then the move again") |
| `clear-ip-allowlist` | **Not refused, named.** Without the lock. The new clinic gets the old list of addresses, so a new export is needed |
| `set-plan`, `record-bundle`, `tenant-lifecycle clinic-phone` | **Not refused, named.** Without the lock. No export holds what they write; the operator sets it in the new clinic |
| `request-operator-access`, `clear-erased-messages`, `reset-second-factor`, `renew-feed` | **Not refused, named.** Without the lock. They write what no export holds, what belongs to erased people, or what comes back only as history; only their line in the history is left behind |
| `create-tenant`, `create-sandbox`, `create-operator-identity` | Write nothing in a clinic that works |

  The move does not refuse such an export. Its dry run and the move itself print a `CHECK` line: which command wrote after the export was asked for, and when; no names. Each of these commands leaves an audit row, so none is missed (`tenancy/after-export.ts`; G "an operator command that wrote"). The runbook (1a) says that none of them runs in that time, and what to do when one had to.
- Row 18 of the owner list (shall the move refuse, instead of only warn?) was withdrawn on the day it was written. The new clinic must read Unite itself before it opens, over the same range, and finds what `read-unite` corrected in the old one; a refusal would only keep the clinic closed longer. PADR-100 stays as accepted.
  Not repaired, named limits: a **past** visit that was 30 days old at the read in the old clinic and is older at the read in the new one (a midnight between the two) keeps its older state; a Location the new clinic cannot read, or that opens off Unite, is compared by hand (runbook 2b).
- **Follow-up M12-02d-F1, open, due before the first real move:** measure how long the old clinic is closed with a clinic of real size (`tools/dev/measure-restore.ts`), and write it in the runbook. First number (5,000 threads and visits, about 110,000 rows, made-up data, Apple M4 Pro with 24 GB, on battery at 22 %): export 1.7 seconds, move 17.5 seconds, 0.6 GB at the peak.
- **Found by that measurement, repaired by M12-06a-F1:** the same move run a second time stopped with `waited_too_long` (57014). Its entry stands after M12-06a.
- **Follow-up M12-02d-F2, open, due before the first real move (PADR-100, risk 2):** the check of every held item runs twice for each export and has no index of its own. Measure it with a large queue. First number: 100,000 held items, 0.07 seconds at the start and 0.56 at the end.
- Reminders and opt-outs of the old clinic are still read live after a move (M12-02c). They should find nothing new now; they stay as the second guard.
Reviewers: isolation-auditor, independent-reviewer.

## M12-02f People erased in the old clinic stay erased in the new one
Status: done 2026-12-24 (Claude Code; branch `m12-02f-late-erasures`; migration review: COMMIT; isolation audit of `a76e6ec5`: safe to merge, no finding; independent review of `a76e6ec5`: ready, its low points closed; ui review of `f0fd3623`: ship; the full run is GitHub's on the pull request, and if it is red this goes back to in progress) · Depends on: M12-02c part 1, M12-02d · Migration: 000081 (committed 2026-12-24) · Decisions: PADR-042, 031, 021
Why: a move leaves the erasure ledger and the fingerprints of erased numbers and addresses in the old tenant. The export skips the
erased person, but the new tenant does not know them: a later Unite poll, a lead sweep or an import can make
them a patient again. M12-02b carries over only the mobiles its one read of Unite sees. Found in the review of M12-02b.
Finding, checked in the code on 2026-12-23: the fingerprint key is derived from the root key and the tenant id (`retention/index.ts`
299), so a copied row matches nothing under the new tenant's key, and the old key can still be derived after the old tenant is gone.
Its ledger and fingerprint rows are NOT among the tables the deletion keeps (`DELETER_KEPT` in `db-catalog.ts`): they are deleted.
`isErasedValue` is called by the Unite sync and by the lead intake only (`lead-intake.ts` 135); whether that treats a form the person
fills in and a swept lead differently, and what imports do, must be checked first.
Steps: the move copies the source's fingerprint rows into the target, each with whose key made it (the source's tenant id; a
clinic moved twice has more than one). One check, `isErasedValue`, compares a value under every key the tenant holds rows of.
Two cases, kept apart:
- The person comes by themselves: a new WhatsApp message or a form they fill in. By design (M12-21) that is a new person, in the same
  clinic too. The move changes nothing about it.
- A system brings them back: a Unite poll, the sweep that fetches lead ads, an import. That must never happen, in either clinic.
Tests: E = `test/move-erasures.test.ts` (real export, move, erasure and commands), U = `test/restore-unite-read.test.ts`, R = `test/retention.test.ts`.
- [x] After a move, a person erased in the old clinic is not made again by a later Unite poll or a lead sweep, and starts no automation; each does what it does for a person erased in the
  same clinic. (Unite: U "a move: not done until the new tenant is connected"; leads: E "a lead, a message and an address of theirs are recognised": no Contact, no
  Lead, no business event, no job and no workflow run; and through a real sweep, inbox and processing: E "somebody who was not loaded was erased after the move".)
- The same for an **import**: not proven, there is no import yet. The coordinator's choice of 2026-12-24: it is no longer a criterion of this task but follow-up M12-02f-F4 below.
  **Open, in every clinic, not caused by moves:** `POST /v1/contacts` (staff and partner programs) has no erasure check, so an erased person can be entered again. Not
  built here; item 16 of "Needs the owner's yes".
- [x] A person who writes on **WhatsApp** after their erasure is a new person, in the old and in the new clinic alike: the inbox is told the same date of erasure in
  both. (E, the same test, asks the function the inbox uses; what the inbox does with it is `test/erasure-raw-messages.test.ts`.) **Narrowed:** the sentence said
  "or fills in a form". Forms and Meta leads of an erased person are refused in every clinic since M5; see the open points.
- [x] It still holds after the old tenant is deleted, and after a second move. (E, the same test. The rows of both old clinics are taken away by hand; the
  deletion command itself is not run there.)
- [x] An erasure in the source between the export and the end of the move is copied too; running the move again adds nothing twice. (E "erased before their records
  were loaded", "a lead, a message and an address", "stopped in the middle of the copy"; erased after they were loaded: refused, E "the move is refused, and refused again".)
- [x] Only the source of this move is read, only while its own mark names the new tenant; a number erased in an unrelated clinic is not blocked here. (U the same
  test, `not_the_source`; E "a third clinic is not concerned", in both directions; R "match only under the key of the clinic that made them".) The first opening reads the old clinic once more.
- [x] Reading an erased Contact by its id, and asking for its erasure, answer in the new clinic as in the old one: 410 for 35 days, then 404. (E "their id answers 410".) **Different on purpose:**
  410 only for someone who may see every Contact. With a right for some Locations or only as treating doctor: 404, because the ledger knows no Location.
  **Narrowed:** the sentence said "an erased record id". Every other route that names the id (change, tags, holds, merge, Deals, Inquiries) answers 404 in the new clinic, where
  the old one says 410: there is no row, and these routes do not share one path. Both answers say that there is nothing to work with.
- [x] Erasures made in the new clinic itself are kept. (E "the same number erased in both clinics": the later date counts.)
- [x] An unknown or different key version is refused. (R "are proven with that key"; E "with a key that is not the one": before the old clinic closes, dry run too.)
- [x] Copied fingerprint rows are never counted or shown as persons (PADR-042 amendment 1): the audit row counts `n_erasure_entries_copied` and
  `n_erasure_fingerprint_rows_copied`. (E "twice the same move adds nothing".)
- [x] Nothing of it appears in an export. (E: every file of the new clinic's export is read; no fingerprint, number or address is in it. The ids of the erasure are in the audit rows, as before.)
- [x] No value is stored or logged in clear; the copied rows are append-only and are deleted with the tenant. (E "the whole way out": the number is in no table of the
  new clinic, and the command does not print it; R: no update, no delete; `test/offboarding.test.ts`, the deletion of a moved clinic.)
How it works:
- After the last batch the move copies the ledger entries and the fingerprints. Each copied row says whose key made it (`key_owner`, empty = own). A look-up goes
  over the clinic's own key and those owners.
- The order at the end of a move: read the old clinic's erasures, look for loaded records of those people (then: refused), copy, ask the old clinic once more, marker.
  So an erasure is known here only when nothing of its person was loaded. The first version copied before it looked: a refused second run left a clinic whose opening no longer
  saw the missing erasure (found while testing; E "erased while the move runs a second time").
- **An erasure that was running when the maintenance began:** M12-02d closes it (in `main`, #287). Every request that writes takes the lifecycle lock before it reads the
  mode, so the start of maintenance waits for it, and an erasure is committed before that or refused with 503. The API route is the only way to erase, the record of it is written in that request (its
  later job only deletes), and a moved-out clinic
  cannot leave maintenance or be offboarded before the new one was opened. So the list of erasures of the old clinic stands still from the start of its maintenance until the
  opening. The checks at the end of the move, in `read-unite` and at the opening are a second net; their tests call the erasing function itself, past the API.
  (E "an erasure request that is open when the maintenance of the old clinic begins", through the real route.)
- **The deletion job of an erasure** (found in the isolation audit of 0c758bc4). The request makes the person unknown at once; a job then deletes what is left: unused phone numbers and addresses, consents, and
  the number in `inbound.whatsapp_conversation` and `inbound.whatsapp_consent`. Maintenance and an offboarding hold that job. Two rules:
  (1) no export (of a move, an ordinary one, an offboarding) holds what the job still has to delete in these two tables: rows from before the erasure whose number was the person's alone and is used by nobody
  since. Like every row an export source leaves out, they are not counted.
  The numbers are worked out once for each page. With 5,000 erasures and 20,000 numbers a page took up to 22 s before (a database without statistics) and 0.1 s now: measured by hand with made-up data on the developer's Mac on 2026-12-23; the script is not kept in the repository.
  Known limit, from before this task: WhatsApp still writes some Mexican mobiles with an extra 1 (`521...`), which is not the number a Contact holds. Neither the job nor this filter finds such a row. Follow-up M12-02f-F2. (E "no export holds the number any more".) (2) `export-for-move` and `move`, dry run too, refuse `erasure_unfinished` until the job is done: open the old clinic, wait, close it,
  export again. The move asks before the old clinic is marked, never after. (E "a move is refused before the old clinic is closed", and the route test above, which lets the real job run.) A job that failed for good refuses too.
  **What is left:** in a clinic that is offboarded without a move the held job never runs, so the number stays in its database, not in its export, until the clinic is deleted. No other job finishes an erasure: search
  rows, raw and queued messages, notes and links are cleared in the request itself. Whether the job may run in maintenance is owner item 20.
  Read together with M12-28 and M12-06c (2026-12-24): the export of an offboarding now waits while a worker holds this job, and goes on when the job ended or its lease and the margin are over; a job nobody took does not hold it up, and rule (1) keeps the number out.
  The last call of a deletion to the secret store removes nothing a moved clinic needs: the keys of the fingerprints come from the root key in the settings and the tenant id, not from that store, and the copied rows belong to the new tenant.
- **Known limit: a partner's program may not hear of the last erasures** (reading only, 2026-12-23; not caused by this task). `webhook.deliver` is held in maintenance. After a cancel and a reopening the
  deliveries go out; after the mark as moved never. The new clinic does not know the program (`service_clients`, `webhook_endpoints`, `webhook_subscriptions`: `reconnect` in `sinks.ts`), and its feed gets no entry for a copied erasure. A read of the
  person's id answers 410 there (404 for a program without `contacts.view` for the whole clinic, and for all after 35 days), but nothing makes the partner ask. What does work: the old clinic's feed can be read in maintenance and
  after the mark, until its offboarding freezes it, and holds the `erased` entry, also after 30 days, because the clean-up of the feed is held too (E "its old client still reads it in the feed of the old clinic"); and a new first load, after which the partner deletes what is in no list. The runbook (section 4) has the operator step.
  Not added to the refusal of rule (2): a partner whose endpoint is down would hold up the clinic's move for days, it would need a way to accept, and it would miss programs that only read the feed.
- **Follow-up M12-02f-F1, open, due before the first real move of a clinic with partners' programs:** the move's report lists the programs of the old clinic with their undelivered erasures (ids and counts only), and the
  offboarding of a moved clinic asks the operator to confirm that each was told. To decide there: also write `erased` entries into the new clinic's feed for the copied erasures.
- **Follow-up M12-02f-F2, open, due before the first clinic in Mexico, Brazil or Argentina (or another country where WhatsApp's id is not the dialled number):** one person, two spellings of the number.
  - Criterion: the deletion job, the export filter and the match of an incoming message (also of a person who was erased) find the same person, whichever of the two spellings WhatsApp sends and the Contact holds; one test per country.
  - What Meta says (read 2026-12-23, `developers.facebook.com/documentation/business-messaging/whatsapp/messages/send-messages`): for Brazil and Mexico the Cloud API may change "the extra added prefix" of a number,
    which is "not considered a bug", and the `wa_id` of an answer may differ from the number that was sent. The page does not say which digits, and does not name Argentina.
  - The digits, from providers' help pages and not from Meta: Mexico, a 1 after 52; Brazil, the ninth digit (a 9 after the area code) missing in some ids. Argentina (a 9 after 54) is named by one provider only as a country to check: not confirmed.
  - What our own number check does (measured): `+521...` is refused as not valid. The Brazilian number with and without the ninth digit, and the Argentine one with and without the 9, are valid and stay two different numbers.
  - To decide there: the pairs per country belong in the locale component, once. A Brazilian or Argentine number without the extra digit can also be a landline of somebody else, so a pair may not join two people without a further look.
- **Follow-up M12-02f-F4, open, belongs to M13 (import tooling):** an import of people asks `isErasedValue`, as the lead intake does, with a test, before it is released.
  `POST /v1/contacts` has the same gap (owner item 16), so this also blocks the first partner whose program may create Contacts: it could enter an erased person again and would be told nothing.
- **`read-unite` looks at the old clinic before its write, not after it.** A look after the write would find an erasure but not undo it: the person made from Unite has a new id,
  which no ledger entry names. It is not needed: the list stands still (the point above).
- **No erasure key configured** (found in the review): the Unite sync and the lead intake skipped the check without a word. Now a clinic that erased somebody holds: a lead, a website form
  and a WhatsApp message written before its last erasure wait and are asked again every hour (`inbound.held_without_erasure_key`); a new patient from Unite is left out and met again by
  every poll (`unite.held_without_erasure_key`), while known visits go on, so that a cancelled visit is not reminded; a first load waits as a whole and is tried once an hour. `read-unite` already refused
  (`erasure_key_missing`). A clinic that erased nobody works as before. (`unite-erasure-composition` with real polls of the worker, without the key and then with it; `unite-sync` "no erasure key", `lead-processing` "no erasure key", `erasure-raw-messages` 6, `unite-poll`
  "no erasure key for a first load".) Nothing of this ends in the dead letters: a wait is not counted as a failure, so it has no limit of tries, and it ends by itself when the key is set.
  Every line carries `reason_code` = `fingerprint_key_missing`, with ids and counts only: one alarm for all. A website gets its 202 as always, and the answers of a waiting entry are not
  deleted after 30 days; nor is an unprocessed WhatsApp message. Waiting leads stand in the list of leads that need attention. (`form-submissions-api` "no erasure key", 39 days;
  `lead-processing`, 13 tries.) Limit: Meta keeps a lead for 90 days; one that waits longer cannot be read there any more. **A wrong key** (not a missing one)
  is noticed only by a move, not by a look-up; the check of the key is on the list for the first deployment. This
  changes owner decision 1 of the hotfix before M9 (the sync went on without a key), and its test was rewritten: **the owner said yes on 2026-12-24, item 19.**
- The steps that read the old clinic for erasures, for its Unite people and for its reminders do it in transactions that can only read (`refuseOtherSource`). Other steps of a move write there on
  purpose: its mark, its audit, its connections.
- **What people see while the key is missing.** Operations: at every poll one error line `unite.held_without_erasure_key` with the count of visits left out, and the counter `unite_alerts_total`
  (`erasure_unchecked`); an error line for each waiting lead or message at every try; `unite.window_failed` once an hour for a waiting first load. Staff: a waiting lead stands in the list of leads that need
  attention. A visit left out of the calendar is no
  attention item, and the connection looks healthy; the calendar itself says it, next point.
- **The line above the calendar** (item 19, built 2026-12-24 after the owner's yes): "New bookings may be missing here. Check Unite before you say that a time is free." It stands above the calendar of a Location kept in
  Unite, on an empty day too, for as long as the key is missing and somebody was erased here; it blocks nothing. `GET /v1/bookings` with a `location_id` carries `new_bookings_held: true` then, for programs of partners too; else the
  field is absent. A Location the caller may not see answers 404 before the question is asked. With a key the API asks the database nothing more. (`unite-erasure-composition` "only without the key, at a Location kept in Unite, after an
  erasure", through the real `composeApi`: red before the code, and red with the wiring left out; `calendar.spec.ts` "new bookings may be missing".) The word is the business's own word for a booking. One line in
  `api/oasdiff-ignore.txt`: the owner was asked about the added field with item 19. Limits: no number of visits, because the number is stored nowhere (that needs a column, so a migration); and it looks at the key of the API, not of the
  worker, and not whether the key is the right one (the go-live check covers both). In the week view of a Location without any resource the line does not stand, because no list of bookings is asked for there. The sentence names Unite, as the owner approved
  it on 2026-12-24, so it fits only Locations kept in Unite. The JavaScript is 566.77 kB of 570.
- **Follow-up M12-02f-F3, open, due before a second outside booking system is connected:** the API gives the display name of the Location's connection, and the sentence above the calendar uses it instead of "Unite" (a platform text
  names no vendor, `apps/web/src/screens/calendar/refusal.ts:6`).
- **A visit of several people** (found in M12-06b, the same bug here and in `main`): one of them erased after the export and before the move refused the move for good (`source_erased_during_move`),
  because the kept visit counted them as loaded. Now the visit comes with the others, and only somebody who was really loaded refuses. (E "a visit of two people".) M12-06b changes the
  same line; who merges second keeps both rules and both sets of tests.
- The first opening and `read-unite` ask the old clinic too. Something is missing: `erasures_not_copied`, and the refusal prints the move to run again.
- Somebody erased after they were loaded: every later run is refused, `source_erased_during_move`. Until now a second run went through, with the person inside
  (found while preparing this task; failing test first).
- Measured as `crm_app` with 100,000 copied rows of two old clinics: every look-up uses an index, one value takes 2.5 to 4 ms, 1,000 values 70 ms. The proof of the key
  (50,000 erasures: 1.2 s) runs only in a move, a restore and `read-unite`.
Choices of the coordinator (1 and 2 **not answered by the owner**; 3 accepted):
1. A late erasure **refuses the opening**. The new clinic does not erase the person by itself, and operators get no new power to erase. For somebody who was loaded
   the way out is long: cancel, a new tenant, the move again. E "the whole way out" walks it.
2. Forms and Meta leads of an erased person **stay refused**, for ever, as in the old clinic. So a person who came back by WhatsApp and is a patient again is still
   refused when they fill in a form. Whether a form counts as "comes by themselves" is a question about every clinic, not about moves.
3. Amendment 2 to PADR-042 (`05f` section 37): accepted by the owner on 2026-12-24.
**Deployment:** 000081 was committed on 2026-12-24, before any deployment, so its locks (migration review, L1) stop nobody: it runs with the first set-up of a database, on an empty table.
Dependency: the plan said M12-02d. The build began on M12-02c part 1 instead, because it changes that part's commands and 02d was still being built; it is merged after M12-02d, whose
lock is what makes the old clinic's list of erasures stand still.
Reviews of 8b738ad2 (2026-12-23): migration COMMIT; isolation SAFE TO MERGE; independent READY AFTER FIXES (no defect in the code; the points are worked in above).
Reviews of the calendar line and the last texts (2026-12-24): isolation audit of a76e6ec5: SAFE TO MERGE, no finding; independent review of a76e6ec5: READY, low points only, closed; ui review of a76e6ec5: SHIP AFTER FIXES,
of f0fd3623: SHIP, no blocker, high or medium.
Runs, one suite at a time. Head 8100d974: 27 suites, green but one test each in `restore` and `restore-workflows`, which gave the move no erasure key; tests corrected in 1f5de45f, then green with
proof A5. On 1f5de45f 13 of 13 deliberate breaks of the code were caught; one of them is the old order (copy first, look after), with which the ordering test fails. The next
round: 30 files green on 4753f32f and 150577fb (`retention`, `unite-sync`, `unite-poll`, `lead-processing`, `form-submissions-api`, `erasure-raw-messages`, `move-erasures`, eight `restore*` files, the inbox and
move commands), and 22 of 22 breaks caught. The new no-key tests and the test of a visit of two people failed on the code before them. With M12-02d (a trial merge, same code): `move-erasures` 15, `freeze-lock` 13.
Last round, 2026-12-24, on 6940a466 (with #289 and #290 in it): 41 files, 607 tests, all green: every `restore*`, `erasure*`, `offboarding*` and move file, `export`, `moved-out`, `retention`, `freeze-lock`, `lifecycle`,
`unite-sync`, `leadads-sweep`, the contact files and the operator commands. The three tests of the deletion job in 9ba5efb0 failed on the code before it; the tests of a job in a worker's hands and of a dead job (df151f0f) cover code that existed already, so they were never red on an older version. Not in this round: proof A5, the whole suite,
`unite-poll`, `lead-processing`, `form-submissions-api` and the hosted-form files.
An early full run on the Mac by the coordinator, on 15cc8a9b (with #291 in it): 7,011 of 7,011 tests, every gate, A5 16 of 16. On fb2b09a1 (with #292 and #293 in it): the 28 files both sides touch, 490 tests, green, and the static checks.
The line above the calendar, 2026-12-24, on 4bf5a463: 25 files, 455 tests, green (every file that asks for bookings or mounts the scheduling routes, `unite-sync`, `unite-poll`, `move-erasures`, `retention`, the API guides) and its one browser test.
On the committed schema 81 (f8202ce4), 2026-12-24: 18 files, 378 tests, green: the migration tests, the catalog check in `proofs/a1-tenant-isolation`, every move and offboarding file, `retention`, `unite-sync`, `unite-poll`, `unite-erasure-composition`, `lead-processing`.
The full run that counts for the merge is the one on GitHub, on the pull request's last commit, after the migration is committed.
Reviewers: migration-reviewer, isolation-auditor, independent-reviewer, ui-reviewer.

## M12-03 Export and restore 1: workflows, notification settings, templates
Status: done 2026-12-23 (Claude Code; branch `m12-03-export-workflows-settings-templates`; no migration; isolation audit and independent review passed; the reminder once: M12-02c; templates in a move: M12-02e, in narrower words) · Depends on: M12-02d · Decisions: PADR-030, 021, 058 D
The coordinator started it on 2026-12-23 beside the other tasks of lane A: M12-02d is lane order, nothing here needs its code.
Steps: export sources and restore sinks for the group `workflows` in `not-exported.ts`; take the group out of that list.
History comes back as history: a run that was waiting is stored as ended and never wakes up. Workflows of a moved clinic
keep their state, so M12-02c can set up its reminders. The action log is loaded before the re-arm step. Export format 2.
Tests: W = `test/restore-workflows.test.ts` (real export, move, engine, queue and send path; simulated WhatsApp); the two operator commands
as processes: `test/export-move-cli.test.ts`.
- [x] Export, then move: definitions, versions and settings are equal in the target, row counts and checksums match, and each template of the
  connected number has the purpose from the export and the provider's status and category.
  Proven for definitions, versions, settings, steps and action log, row by row, without the staff ids of the old clinic (W "definitions,
  versions, settings and history are equal"). **Not for templates, on purpose:** see the first choice below. **In a move** the number is connected by M12-02e and, for the
  templates the provider lists: the purpose comes from the export, status and category from the provider. Not proven, and not claimed: that the
  templates are equal row by row (C "number, Page, Locations, template purposes and leads arrive").
- [x] After a move no old run wakes up and no message is sent by the load itself. (W the same test: an ordinary clinic sends in the same hours)
- [x] A moved clinic's future bookings get their reminder once; one the source already sent is not sent again. (M12-02c: `reminders-set-up.test.ts`, `reminders-set-up-cli.test.ts`.) Here:
  nothing already sent is sent again, and a new visit in the target starts the moved workflows (W the same test).
- [x] An export of format 1 still loads and the report names what it does not hold. (W "still loads, and the report names")
- [x] The load changes no row of the source tenant; another tenant's export id is refused. The move itself ends the source's waiting
  runs of coming visits, before the load (M12-02a). (W the first test and "a load that stopped is finished by the next run")
- [x] `test/offboarding.test.ts` is green with the group gone from the list.

Choices made while building:
- **Templates come back in place only.** A template row needs a WhatsApp connection of its tenant, and connections are never restored.
  Meta approves a template for one account, so an approval in the export must not open a send from another number. In a move
  the report says "connect it again"; the template sync then reads the provider's list, and each template waits until the clinic sets its
  purpose. Until then sends of that template are refused. The provider's template id is not in the export; the sync fills it in.
- **A waiting run is stored as `exited`, reason `restored`, without a timer.** The visit can have changed since the export, and in a move
  the old clinic can already have done the step. This also ends long waits that no call list shows, such as a recall in six months:
  the report lists every one of them (`waiting_runs_ended`): record, workflow, step and when that step was due, the earliest first, those
  already due marked, never cut. A run whose record is not in the target is not written, but listed as "record not restored". A run still live in the tenant is not touched.
- **The deletion of a clinic asks by the export the clinic confirmed** (`notInConfirmedExport`), not by what this release exports. A format 1
  export does not hold the group `workflows`, so its deletion still names it. The format is kept in the offboarding record, because the
  deletion empties the export table too. Refusing an old export was the other way; it was not taken: there is no way back from step 4 to
  step 3, and none at all once a deletion began.
  M12-12b added the webhook endpoints while the format was still 1, so a format 1 export may or may not hold them. They are listed as
  joined with format 2: a format 1 export counts as not holding them, and the deletion asks once too often rather than not at all.
- **A template restored in place is blocked until the next template sync**: status PENDING, Meta category MARKETING, no sync time. So an old approval
  never opens a send, and a template that Meta now calls marketing never goes out as a reminder without marketing consent.
- **A standard message that is on but has no approved template for its connection is listed** (`notification_type_without_template`); after a move
  these are all that are on.
- **In a move `backfill_armed_at` and `backfill_armed_runs` are cleared**, or the clinic could never arm its reminders again. See M12-02c.
- **A live row always wins**, so a workflow or message the clinic changed, paused or switched off after the export stays so. A version row above
  the live version number is not loaded: the next publish would take that number, and runs would read the old text.
- **In a move, a starter draft of the new tenant that was never published gives way** to the clinic's workflow of the same name. Every new
  tenant has these drafts, so otherwise the clinic's own workflow would be left out. The same for a standard message never switched on.
- **A standard message and its Locations are loaded in one transaction**, because no Location row means "every Location". When a Location
  is missing, or its workflow is not active, it is loaded switched off and listed.
- **A Task that is already past its due time does not raise `task.overdue`** after the reopening: with the moved workflows active, that would start
  them. The restored Task kept its origin, so the old rule for this did not see it. This is decided at the load: these Tasks are listed by
  id (`task_overdue_not_raised`). A Task that falls due after the load, also while the clinic is still closed, raises it as usual after the reopening.
- A run about an erased person or their visit, or about a record that is not in the target, is left out with its steps and actions.
- A step for a role that is not in the tenant is listed (`workflow_role_missing`): the "Tenant admin" role of the source is another role in the
  new tenant. The definition is not changed. Such a step ends with `role_unknown`.
- `task.workflow_run_id` is now exported. Old run history past its keeping time is cleared by the normal clean-up, armed by the restore.
- Changes to the restore engine: `run.ts` reads formats 1 and 2, and reports `attention` and `notInExport`; `core.ts` has `moveReason`,
  a `where` condition for a sink, and `attention`.

For the tasks that follow:
- M12-02c: a run with the reason `restored` (`RUN_RESTORED`) does **not** count as done, also when it carries the fixed trigger id of an earlier
  re-arm. The database key (workflow, version, trigger id) would then refuse the new run, so the id needs one more part, for example the restore.
- M12-02e: the purpose the clinic gave each template (`platform_category`) is read from the export, not from the live source.
- M12-04: load `inbound.whatsapp_conversation` before stage 8. Until then a move counts the "got this twice" flags as missing a reference. (built in M12-04)
Reviewers: isolation-auditor, independent-reviewer.

## M12-04 Export and restore 2: messages and messaging choices
Status: done 2026-12-23 (Claude Code; branch `m12-04-export-messages`; no migration; isolation audit and independent review passed) · Depends on: M12-03, M12-21 · Decisions: PADR-030, 029, 048
Steps: sources and sinks for `messages` (with `conversation.first_touch`) and `messaging_choices`, but `inbound.message_outbox` and
`inbound.inbox` move to `NOT_CLINIC_RECORDS`: the first is a short-lived queue copy, the second the raw delivery whose text is in
`conversation.message_stub`. Attempts not finished at export time are loaded as not sent and listed for the operator.
Erased people: `whatsapp_consent` and `whatsapp_conversation` are keyed by the number, so each number is also checked against
`platform.erasure_fingerprint` (with the source's own key in a move). `conversation_identifier` holds advert ids, no number: it is
checked through its conversation and the ledger.
Fingerprints (from M12-21, PADR-042 amendment 1): one row is not one person. A value erased again has further rows, and WhatsApp user
ids are stored under kind `phone`. Never count these rows or show them as persons; only ask whether a value is there, through
`src/platform/retention`.
Tests: X = `test/restore-messages.test.ts` (real export, move, erasure, queue and send path; simulated WhatsApp).
- [x] Message bodies, statuses and order are equal after a move; nothing is sent; the unsent list is right. (X "texts, order, statuses, advert")
- [x] An opt-out made after the export was taken still holds after a restore in place: the live row wins. (X "a "no" said after the export stays")
- [x] An erased person's messages, number and consent rows are not loaded back from an older export, in a restore and a move. (X "in place: no
  text, number or consent comes back" and "a move: the same, read with the key of the source")
- [x] One rule for a number that was erased: what was written after the last erasure is kept, whatever it is. What was written before stays out,
  except a "no" on a number that belongs to an active contact again. What stays out is counted per kind and shown, so the total fits the
  export. (X "in place: no text" and "what was written after the erasure is kept")
- [x] What the clinic received and had not processed at the export is counted in the manifest and shown. A move and a deletion need the
  operator's acceptance. (X "what waits unprocessed"; `test/export-move-cli.test.ts` "offboard-tenant delete")
- [x] What changed after the export is not overwritten, also in a second run. (X "what changed after the export")
- [x] No message body or number in any log line, report, operator line or audit row; provider ids, tokens and secret references are not in the
  files. (X "texts, order, statuses, advert")

Where this text did not fit the code, and what was done:
- **A thread, a consent and a send attempt each need a WhatsApp connection row, and a move never restores one.** So each missing connection gets a
  history row: the same id, status `removed` (the database never lets that change), no key, no provider id, its own disconnected route. It
  cannot send, receive or be switched on. The same after a loss in place that took the connection row.
- **The STOP flag is kept per connection.** A clinic that connects again has a new connection, so the old STOP was not seen. This was also so without
  a move. Now marketing is refused when the number said STOP on this connection or on a removed one of the clinic; START clears both.
- **"Not finished" is two things.** `queued` was not sent: stored `failed` with `restored_unsent`, listed as `messages_not_sent`. `pending` may have
  gone out: stored `outcome_unknown`, listed as `messages_outcome_unknown`. Neither is ever sent again.
- **`inbound.whatsapp_consent` is written by no production code.** The answers that decide are in `contact.consent`, in the export since format 1:
  dated and only added, so an older export cannot undo a later "no".
- **`inbound.inbox` is not only a copy.** A message still waiting to be processed at the export is not in it, so it is counted (above). Pictures and voice notes were never
  downloaded, so there is no file to export: the message comes without a text.

Choices made while building:
- A sender row made again after a loss, with a "no" in the export and none here: nobody knows which is later, so the "no" stays, and the row is
  listed (`opt_out_kept`). A row with the same id is the live one and wins.
- In a move the 24-hour window is closed at the load. Nothing marks a thread as unread; a thread whose last reply was not sent shows as "needs reply".
- A row of an erased sender is found by the fingerprint of the number, in a move with the source's key too. No key on the host, or not the one
  that made the fingerprints: refused (`fingerprint_key_missing`, `fingerprint_key_wrong`), never guessed. Each erasure keeps a check value for that.
- An export also needs `conversations.view`: it holds the message texts. A role with the other four rights can no longer export.
- The usage page does not count sends that came along in a move.
- An export with more than 500,000 rows, or more than 400 MB of files, is refused from its manifest, before a file is read, also in a dry
  run before the maintenance (`export_too_large`; `--max-rows` and `--max-mb` raise it).
- The deletion takes the code of every group the export does not hold (`--accept-data-not-in-export <code,code,...>`). A code left out or
  not on the list is refused, so a group added later is never accepted by habit.
- The restore marker's audit row holds the waiting counts and whether the operator accepted them in a move. Numbers only.
- Export format 3. A clinic that confirmed format 1 or 2 is still told that messages and messaging choices are missing.

Measured with `tools/dev/measure-restore.ts 30000` (one machine; 30,000 threads, 300,000 messages, 150,000 attempts, 510,000 rows; Node's heap
limited to 2 GB): export 8 seconds, move 35 seconds, the same move again 46 seconds, 1.4 GB of memory at the peak, because `run.ts` holds the
whole export in memory. With long texts (20,000 threads, 200,000 messages of 1,000 characters, the same heap): Arabic, 490 MB of files, 2.3 GB at
the peak; Hindi, 640 MB, 2.4 GB. Both ran, so the limit is 400 MB. Loading in a stream: see "Left out".

Known limits: the clinic's default contact time is in the group `settings` (M12-06a). An attempt with no thread and no booking cannot be tied to
an erased person; it holds a keyed hash, no number. After a move the patient's next message opens a new thread.
For M12-02e: the history connection keeps the source's id, so the new connection needs its own.
For M12-05: a lead or form still waiting in `inbound.inbox` at the export is not in it either.
Reviewers: isolation-auditor, independent-reviewer.

## M12-05 Export and restore 3: forms, lead history, record links
Status: done 2026-12-23 (Claude Code; branch `m12-05-export-forms-history-links`; migration 000080 committed) · Depends on: M12-04 · Migration: yes (000080: step 4 -> 3 for a damaged export) · Decisions: PADR-030, 029
Steps: sources and sinks for `forms`, `lead_history`, `record_links`. Preview and bulk-job rows are history only. For any of
these tables that turns out to be an old copy or pure working state, move it to `NOT_CLINIC_RECORDS` with the reason.
Tests: F = `test/restore-forms-history.test.ts` (real export, move, erasure and queue; no provider), O = `test/offboarding.test.ts`, E = `test/export.test.ts`.
- [x] Export, then move: the groups are equal in the target; no bulk job, form or stage change starts again. (F "every group is equal, also when the
  load stopped before each of them")
- [x] Answers of an erased person are not exported and not loaded back. `first_touch_identifier` (advert and lead ids, no number) is
  checked through its Inquiry. (F "is not in the export, and is not loaded back" and "in place too")
- [x] A row whose parent is missing in the target is counted and skipped, never invented. (F "a row whose parent is missing")
**Required here: a finished export stays whole, and no clinic is deleted on a broken one** (medium; found in the M12-22 audit, older than
that branch). A worker that lost its claim could finish the file it was writing and overwrite one file of an export another
worker had completed; step 4 and the start of the deletion compared only the checksum of the manifest.
- [x] Offboarding step 4 and the deletion itself (before anything is removed) read every file the manifest lists back on the server and
  compare its size and checksum. A missing or different file is refused with `export_damaged`; nothing is changed or deleted. (O "a file
  missing, shortened, exchanged or altered on disk")
- [x] Each attempt of an export writes under its own folder, so a finished export is never changed. (E "a stale run that finishes its file")
- [x] (low) A file left behind by a worker that crashed between writing it and checking whether its export had ended goes with the
  cleanup of that export. (E "a file finished by a worker that died before it could look")
**From the re-check of M12-02h (low; built here after M12-02h is taken in, because it is the same code):**
- [x] Ids in an export file are compared with exact case, so an id in capitals makes every second run fail (`23505`) after the old clinic is
  closed (`src/platform/messaging/export-messages.ts`, `known` in `keepConnectionsAsHistory`). `checkExport` puts every uuid column in lower
  case once, lists of ids (`inquiry_bulk_jobs.ids`) too; the one-off comparisons of M12-02h then go. The groups of this task follow the same rule. (`test/restore-stopped.test.ts`
  "an export file with its ids in capitals")
- [x] A test of `mergeRoles` (`src/platform/restore/core.ts`) for a role whose permissions fall into two batches: 3 permissions with batch size 2,
  listed once with all 3. (`test/restore-stopped.test.ts`)
**From the two reviews of 2026-12-23:**
- [x] No entry is lost silently around a move. A website form is unknown from the start of the move until the new clinic was opened. Entries accepted between the
  export and the start of the move are not in the new clinic: they are listed by id, and the operator must accept that before the move goes on. Ordinary
  maintenance accepts and holds, as before. (F "the website form around a move")
- [x] A Meta lead whose id is already on a Lead of the clinic makes no second Lead. (`test/lead-processing.test.ts` "the inbox was lost, the Lead was not")
- [x] `first_touch_identifier` and M12-02e: the load writes no inbox entries of its own for moved leads; `connect-target`, which is refused until the load has
  finished, enters them as processed; the sweep makes each moved lead once. (F "the Page keeps its field maps"; `test/move-connections.test.ts` "number, Page,
  Locations, template purposes and leads arrive")
- [x] Website entries and Meta leads that only the other tenant has are named by id and must be accepted: at the move, at the first opening and at a cancel.
  (F "entries the other clinic of the move received"; the commands: `test/export-move-cli.test.ts`)
- [x] The first opening has one list for M12-02e and this task: each entry once, with what happens to it. A Meta lead the first sweep brings is told, not asked about, and
  nobody is told to type it in. (`test/move-connections.test.ts`, the same test; the command: `test/move-connections-cli.test.ts` "prints the gap")
- [x] A confirmed export that was damaged during the wait is replaced by a new one: back to step 3, receipt and wait cleared, the full wait again. Never while it is
  whole, never once the deletion began. (O "a file missing, shortened, exchanged or altered on disk", "the database itself: step 4 goes back to 3")
- [x] Damage includes the run's own `manifest.json`; a storage error is thrown and not called damage. (O, the same test)
Reviewers: isolation-auditor, migration-reviewer (000080: ready to commit, no high or medium finding).

Where this text did not fit the code, and what was done:
- **A Meta lead form belongs to a Page connection, and that is never restored.** A question, field map or answer whose route is not in the target gets a
  route that only holds the history: disconnected (the database never lets that change), with the real Page id. When the clinic connects the
  Page again, the existing connect copies the field maps from it. The Pages are in the export as `lead_form_pages`, never loaded (`reconnect`).
- **An unmapped answer needs an inbox entry, and those are not exported.** An answer that is loaded gets an empty, processed entry named `history:<id>`.
  It makes no lead and takes no name a real lead can have.
- **`hosted_submission` is not a record:** the raw answers go when the entry is processed. It is now named with the messages and leads not processed yet.
- **`platform.inquiry`, `inquiry_link` and `referrer`** are stand-ins of migration 000009 that no code writes: `NOT_CLINIC_RECORDS`.
- **After a move the website form exists twice, with one key.** The public lookup answered "unknown" for a key in two tenants, so the clinic's website
  form would have stopped. For copies of one form it now takes the one whose clinic is open after the move. Anything else in two tenants
  stays unknown.

Choices made while building:
- Export format 4. An older export still loads; its Leads get a first touch "unknown" (without one a Lead is shown nowhere) and are listed.
- A bulk or inactivity change that was running is stored as cancelled and listed. Only previews that a change used are exported.
- In a move no id of the old clinic's staff is kept; a bulk job, which must name somebody, names nobody (the zero id).
- A first touch whose named source is not in the target keeps its category and is listed. A stage change never waits for the inactivity change that made it.
- Merge requests: a live open proposal wins. A row about the same Contact that cannot go in beside it is listed for review.
- An export that turns out damaged at step 3 or 4 is replaced by running `export` again; the damaged one ends `failed` and its files are removed.
- The list of entries left behind can name one too many (processed while the export was being written), never one too few. WhatsApp entries are not in it.
- A cancelled bulk or inactivity change has no field for a reason: staff see "cancelled", the operator's list says why. Its counts stay as they were, so they
  can be higher than its list of Leads.
- Existing exports have no run folder in their manifest and are read as before.

Taken in with M12-02e (both changed `lifecycle.ts`, `cancel-move.ts` and the two tools):
- The opening asks in one order (`run` in `src/platform/tenancy/lifecycle.ts`): the matrix and the old clinic's number and Page, then its entries, then the number and the Page
  once more under the lock. `--accept-left-behind <connection id>` is about connections, `--accept-entries-left-behind` about entries.
- `connect-target` prints counts only; the ids are in the list of the opening. The template purposes are read from the folder of the run that finished.
Known limit: a file that an export run is still writing when the clean-up looks for the last time (twice the longest run after the export ended) stays until the
clinic is deleted. No list names it, and nobody can download it.

## M12-06a Export and restore 4: booking details, settings, access history
Status: done 2026-12-23 (Claude Code; branch `m12-06a-export-booking-settings-access`; isolation audit: safe to merge; independent review: ready) · Depends on: M12-05 · Migration: no · Decisions: PADR-030, 031, 023
Steps: sources and sinks for `booking_details` and `settings`; `access_history` is exported and never loaded (a new reason in the
restore report). Sign-in and network rules of a live tenant are never overwritten.
Tests: B = `test/restore-booking-settings.test.ts` (real export, load, booking commands and HTTP), S = `test/restore-stopped.test.ts` (stops at every type).
- [x] After a move the doctor, room, opening hours and rules of every booking are equal, and there is no double booking that nobody was told of.
  (B "a move: the doctor, room, slot", "in place: a visit whose time was given away", "a load that stopped right after the visits"; S)
- [x] An export with an open emergency grant, an approved operator request and an operator location gives no access after a restore or move: the grant and
  the operator are refused, and loading never lets an operator in from more places than the live clinic allows. (B "the access history opens nothing")
- [x] A restore in place does not loosen the live sign-in policy or IP list. (B "sign-in rule and IP list in place")
- [x] What the clinic changed after the export stays: hours, a deleted view, a newer parameter. (B "hours and choices", "a parameter, a saved view")
Reviewers: isolation-auditor.

**Two criteria have other words than in the plan.** The coordinator's choice, not the owner's. Both are on the owner's list (`docs/status/PROJECT_STATUS.md`).
- First criterion. Old: "... are equal, and no double booking appears." New: "... and there is no double booking that nobody was told of." Why: when a lost visit comes back
  and its time was given to another patient meanwhile, both visits are real. The choice is to drop one in silence or to keep both, mark it and list it. A move into an
  empty clinic makes none.
- Second criterion. Old: "... gives no access after a restore or move: the grant, the operator and the location are refused." New: "the grant and the operator are refused, and
  loading never lets an operator in from more places than the live clinic allows." Why: the list of places is a limit, not a permission. An empty list means "from
  anywhere", so refusing to load it would open the clinic wider. A place gives nobody access: from a place on the list an operator can only ask, and is not in until the
  clinic says yes. (B "a move: no grant, no request and no operator comes along")

**Gap in older exports:** exports of format 1 to 4 hold no `resource_type`. A move from one drops every doctor or chair that has a type, and its visits
have no doctor and no slot, so their time looks free. Two CHECK lines name them: `resource_type_missing` (each doctor or chair that is not here) and `visit_without_slot`
(each coming visit). The runbook says what to do. (B "an export of format 4": a move, and a restore in place)

Choices of the coordinator (not of the owner; all reversible):
- The list of places operators may ask from is loaded like the IP list: only into a clinic that has none and did not empty it on purpose.
- The note of an emergency grant is not exported. It is its own group in `NOT_EXPORTED` (`emergency_access_notes`), so a deletion asks. On the owner's list.
- A lost visit whose time was given away meanwhile is kept, marked overbooked (`restored_slot_taken`) and listed on every run. A visit is never dropped in silence.
- Saved views: in place yes, in a move no (a view needs an owner, and the old staff are not there). The report says so.

How it works:
- Export format 5. A link and its slot are written in the transaction of their visit. One that was lost alone comes back only when the visit has the same
  version as in the export; a coming visit without it is listed (`booking_slot_not_restored`).
- `bookable_resources` is read before `resource_types`. No screen or command removes a type today; if one were gone by then, its doctor is listed (`resource_type_missing`).
- The files are read one after the other, not at one moment. `visit_resources` and `visit_slots` are read after `bookings`. A visit moved in between
  then has a slot at another time; the load lists it with the same code.
- Hours, breaks, days off, closures, rules and service choices come back only when their doctor, room, service or Location was not changed since the
  export (by audit id, no clock). Otherwise `schedule_changed_since`.
- An empty IP list means "from anywhere". So nothing is added to a list that is not empty. A lost list comes back without the entries the clinic took off after the export: a closed
  branch must not get in again (the newest audit row about an entry decides). Only when that would leave it empty although the clinic did not empty it, all entries come back and are
  listed (`ip_list_removed_back`). It stays empty when the newest audit row says that it was emptied; the operator then reads that it is EMPTY. Entries added after the
  export are listed by id (the audit log holds no address). The same for the places operators may ask from. (isolation audit; B "a list that was changed after the export")
- A list or sign-in rule that is not here and that the export does not hold is named (`ip_list_lost`, `operator_locations_lost`, `sign_in_policy_lost`), and so is a rule older than
  the clinic's last choice (`sign_in_policy_older`). The loader asks these three types once also when the export has no row of them. In a move it also reads what the old
  clinic's audit log says after the export; for an export of format 1 to 4 it reads the export's own audit entries. (isolation audit and independent review; B "a list made after an
  export that held none", "made after an export that held none: no line while", "a sign-in rule chosen after the export", "an export with an older sign-in rule",
  "a move: the sign-in rule and the lists it does not hold")
- A Location's own language, holidays and business hours win over the pack of its country that a load gives a Location without settings (M12-02c): the pack is written only when the
  export does not hold the clinic's own row, so for exports of format 1 to 4. (B "a Location's own language, holidays and hours")
- A business parameter: a version above the live highest is written only when no person chose the live one after the export, and only
  when its value is inside the limits of today (`assertInBounds`); what is outside, or has a key no code knows, is listed. (B "a parameter value outside the limits")
- New text fields: a new clinic starts with "health data". A move keeps that and says when the old clinic had chosen otherwise. (B "a move into a clinic whose new text fields")
- The reason text of a slot comes back as `erased` when everybody of the visit was erased.

Measured with `tools/dev/measure-restore.ts 22700` (one busy machine; 22,700 threads and visits, about 499,000 rows; Node's heap limited to 2 GB): move 97
seconds, the same move again 25 seconds, 1.2 GB at the peak. A visit now counts two rows more towards the limit of 500,000. The limit stays.
A clinic that is mostly visits (`tools/dev/measure-restore.ts 1000 ascii 160 60`: 60,000 visits of 20 doctors, about 317,000 rows): the first try stopped with `waited_too_long`. The rebuild of
"who treats whom" read all visits of a doctor for every patient of that doctor, which no load had to do before it brought the doctors of the visits. It now reads each visit once
(`src/platform/relationship/index.ts`; the change after a single visit works as before; `test/service-relationship.test.ts` "a full rebuild reads each visit" counts the rows read). After that: move 65 seconds, the same move again 13 seconds, 0.8 GB at the peak.

`test/restore-stopped.test.ts` still stops at every type, at its start and inside its second batch. The run after a stop loads all types of the same stage again, while the later
types of that stage are missing. It leaves out the types of the stages before, because the time grew with the square of the number of types. The first run of each stage and the
last two take every type. Every type of this task is also stopped inside its second batch, except `field_settings` and
`sign_in_policy` (one row for each clinic); the test names them (`ONE_BATCH`). Many older types have one or two rows in the test clinic and are stopped at only, as before. After a stop inside a second batch the finished types are compared too, not only the type
that was stopped, and after every stop no visit is without its slot. `bookable_resources` is stopped inside its second batch too. The two tests: 26 and 27 seconds on a calm Mac, 68 and 29 on a busy one; the limit is 180.

Known limits: what happened to a list or a sign-in rule after the export is known from the audit log only; when that was lost too, no line can come (the runbook says so). The calendar does not show the mark of a visit whose time was taken; only the CHECK list and `GET /v1/reports/overbooking` do. If the other
visit is cancelled, the time is offered again. Such a visit cannot be moved, only cancelled and booked again. M12-02c gives it no reminder and puts it on its call list
(`test/reminders-set-up.test.ts`, "every case of the table": the real load writes the mark, the step reads it).

## M12-06a-F1 The second run of a move ends within the time limit
Status: done 2026-12-23 (Claude Code; branch `m12-06a-f1-relationship-rebuild`; isolation audit of `6495db48`: safe to merge, no finding; independent review of `6495db48`: code ready, three wordings corrected after it; the full run follows, and if it is red this goes back to in progress) · Depends on: M12-06a, M12-02d · Migration: no · Decisions: PADR-033, 021, 100
Due: before the first real move and before the milestone closes.
Found by the measurement of M12-02d: the same move run a second time stopped with `waited_too_long`, when the old clinic is already closed. For a clinic on Unite that second run is step 5 of every move.

**Cause.** The rows were loaded a moment ago, so the database has no statistics of them. It expected one row, got 5,000, and compared every relationship with every visit (nested loops). The check for erased people compared every visit with every erased person, whatever the plan.

**Repair** (`src/platform/relationship/index.ts`). Turning nested loops off for these statements is the repair; batches keep each statement short. The rebuild goes through the people in id order, 5,000 per batch, in the one transaction under the maintenance check, reads the erased people as one list, and changes only rows that differ. Nobody sees a part of it.
Not chosen: `ANALYZE` after the load (the app role may not, it needs a migration, and one sample covers all clinics) and a longer limit (the work grew with the square).

- [x] The second `move` of step 5, in the real order, with an export from `export-for-move`, on rows the database has no statistics of, ends within the product's 5 seconds per statement (`test/move-export.test.ts` "the same move a second time ends").
- [x] Each statement reads each visit a fixed number of times; the total grows with batches times visits. A second rebuild changes no row (`test/service-relationship.test.ts` "a second full rebuild of a clinic just loaded").
- [x] The same answer as the statement before it, with batches of 1, 2, 3 and 5,000: people erased as the entry and in its list, merged, several on one visit, another tenant's erased person, lost, wrong and stray rows, `staff_assigned` untouched ("the batches give the same answer"). The refresh after one visit is compared in the same test.
- [x] The setting is put back after success, after an error in a savepoint and after an error that is not the database's; a caller's own value is kept ("nested loops are off for the rebuild only"). A batch below one person is refused.

On the code before the repair (`20c8b7c1`) these fail: "the same move a second time ends", "a second full rebuild of a clinic just loaded" (39,021,000 rows read, 140,000 allowed; 3,000 rows changed, 0 allowed), "nested loops are off" and "a batch of no people" (both only because the old function had no batch). "The batches give the same answer" passes there, as it must: it compares with the old statement.
Broken on purpose: 24 changes of the code in two rounds. 23 were caught at once; for the one that was not, a batch that reads the people before it again, a bound was added.

**Measured** (made-up data on a developer's Mac, up to 500,000 rows; production not measured (the rebuild alone: up to 250,000 visits); Apple M4 Pro, 2026-12-23). One second rebuild, the two statements, no statistics:

| Visits | Before | Now |
|---|---|---|
| 5,000 | 15.8 and 5.7 seconds | 0.015 and 0.024 seconds |
| 50,000 | stopped at 5 seconds | 0.9 seconds in all, slowest statement 0.05 |
| 250,000 | not run | 6.4 seconds in all, slowest statement 0.11 |

One pass without batches is faster in all (2.0 seconds at 250,000), but writes a first load in one statement of 5.6 seconds, over the limit.
The whole move with `tools/dev/measure-restore.ts` (limit 5 seconds, no statistics of the booking rows, all visits still to come, mains power): 5,000 threads and visits (110,000 rows): export 1.8 seconds, move 9.5, again 7.4, 0.55 GB. 22,700 (499,400 rows): export 7.0, move 108.5, again 52.9, 1.2 GB. The bookings to call alone: 0.1 seconds at 22,700, so left as it is. The slowest statement of a move: 1.7 seconds (first follow-up).
The refresh after ONE visit (22,700 visits, median, old check against the new list): no erased people 4.0 and 4.1 ms, 5,000 erased 7.4 and 18.8 ms, 20,000 erased 19.1 and 65.2 ms. So that path keeps the old check: there are two texts, and a test compares their answers.

Named limits and follow-ups, open:
- **M12-06a-F4, before a clinic with more than a million visits is moved:** every batch reads all visits of the clinic, because a visit has no person column, so the total grows with batches times visits. Measure again and raise the batch or restructure if it takes minutes. Today's limit of 500,000 rows stops far below that.
- **M12-06a-F5, before `RESTORE_MAX_ROWS` is raised:** the check of a doctor's slots for each 500 rows (`src/platform/restore/booking-sinks.ts`, `other_time`) took up to 1.7 seconds a statement at 22,700 visits; the 22 that passed 0.7 seconds took 31 seconds together, of 161 for both moves. It is below the limit of 5 seconds today.
- **M12-06a-F3, search rebuild of contacts; proposed date: before the first move of a clinic with 20,000 erased entries** (`src/modules/contact/search-rebuild.ts`, `staleContactIds`) still compares every contact with every erased person, and does not filter on entries of contacts. To do: 20,000 entries with long lists end within 5 seconds a statement. It runs in the queue after the opening and fails loudly there; it cannot stop a move.
- **M12-06a-F2, reports rebuild:** one work item reads the whole clinic, with 30 seconds a statement and 120 in all. Never measured on a large clinic. To do: measure it at 500,000 rows before the first move of that size.
- **M12-06a-F6:** `tools/orchestrate/run.ts` names no reviewer for `src/platform/relationship/index.ts`, although it decides whom a doctor may see. And the rebuild says that it may only run in maintenance; it does not check. No shared check exists, and its one caller holds the maintenance itself (`src/platform/restore/run.ts`).
Reviewers: isolation-auditor, independent-reviewer.

## M12-06b Export and restore 5: connected systems and money
Status: done 2026-12-23 (Claude Code; branch `m12-06b-export-connected-systems`; isolation audit of `feaeeb47` and `684e4ae3`: safe to merge; independent review of both: ready) · Depends on: M12-06a, M12-02c · Migration: no · Decisions: PADR-030, 031, 046, 047, 049
Steps: sources and sinks for `connected_system_setup` (with `visit_type_raw`) and `money_and_referrals`; export format 6. Built so:
- **A load never makes a connection**: its key is in no file. In place a lost Unite connection or Location binding is listed. In a move
  `connect-unite` makes it, and the same move, run a second time, then brings the doctor and visit type maps, the items and the changes.
  The Meta Page connection is exported and never loaded.
- **A change that was on its way to Unite** (`pending`, `submitting`, `outcome_unknown`) is never sent after a load. It is stored as
  `needs_attention` with the code `restored_open`, also when it is still open in the live clinic, and staff get one item
  (`operation_unknown`), which also holds the reminder of the visit. One that finished here since the export is left alone.
  One that is still open here is settled also when its patient was erased after the export; without that, `read-unite` would have refused the Location with `write_open`.
- **Items** keep their state, open included; `resolved_by` stays empty in a move. Of a visit with an erased person nothing comes back.
- **A month closed here is never changed**; when the export has other numbers it is listed. A lost close comes back with its correction
  lines in one transaction, before the reports are rebuilt. No line goes into a month that is closed here.
- **A Unite connection lost in place** (review F3). The load writes down which Locations were on Unite in the export and lost their connection
  (audit `unite.restore_was_connected`, for this maintenance). So the opening refuses with `location_not_on_unite`, and their coming visits go on the call
  list (`unite_not_read`) instead of getting a reminder. `connect-unite` with the same clinic as `--from` and `--to` makes the connection again under its old id
  from the restored export; the same restore then brings the links, so no visit comes twice: a Location is bound only when the visits of the last 30 days
  and the coming ones are tied, as far as the export can tie them. The others are printed by id: in a move or restore they cannot be tied by any load and can come twice. A connection whose Locations are on another one now is not made again. A Location cannot be bound in the settings while a coming
  visit is not linked to that very connection (`live_bookings_exist`).
- `set-up-reminders` also reads the open items and changes of the old clinic, so a clinic that moves without Unite calls these patients.
- CHECK list: `unite_writes_open`, `unite_items_not_loaded`, `unite_connection_missing`, `unite_location_missing`, `month_close_kept`, `month_line_kept`,
  `unite_writes_without_visit`, `invoice_without_visit`.
- From the audit of M12-06a: `sign_in_policy_lost` no longer appears when the clinic's last choice was the code by e-mail, which is what no row means.
Tests: C = `test/restore-connected.test.ts`, S = `test/restore-stopped.test.ts` (stops at every type; a second clinic with the same ids at Unite and the same invoice numbers stays as it was).
- [x] Restore in place with a live Unite connection, an open write in the export and its work item still held: after the reopening
  no Unite write call is made, the poll of the Location runs, and a person sees every write that was open. (C: "in place: none is sent …")
- [x] An open "missing" item is still open after the restore and still holds the reminder. (C: "in place: a lost item of a visit that is gone in Unite is open again …")
- [x] A moved clinic makes no call to Unite, Gallabox or Meta until a person connects it again. (C: "a move to a clinic that is not on Unite …", two days of the whole worker)
- [x] After a move a Location that Unite ran is closed for our own bookings until Unite is connected again or a person decides otherwise. M12-02c builds the
  gate; this task only checks that it holds. (criterion added by the coordinator in M12-06a) (C: the same test)
- [x] A restore in place never overwrites a live month close. (C: "a month closed here keeps its numbers …" and "a month that is closed while the load writes …")
- [x] No secret, secret reference or key is in any export file (a scan test over all sources). (C: "no file of an export holds a reference to a secret …" reads every file; `test/export.test.ts` checks the columns of every source)
- [x] `NOT_EXPORTED` is empty, or each line left has a written reason; the offboarding question asks only about those. (Two lines are left: the content of messages, and the
  notes of emergency accesses. `test/offboarding.test.ts`)
- [x] A full export, move and deletion on one clinic with every group filled passes end to end. Both runbooks are updated. (S: "the whole way of a clinic with every group filled")

Different from the plan:
1. The load context carries the work registry, because a load opens items for staff. The export has a new kind of key, a date.
2. A closed month and its correction lines are written in one transaction, not as two groups; the second group only counts.
3. A correction line also loads when its source month came back and its target month is open here; never into a month closed here.
4. Lost Unite connections and Locations are only compared and listed; in a move they say `reconnect`.
5. `set-up-reminders` also reads the open items and changes of the old clinic.
6. The plan called `booking_external_links.fingerprint` the only hash in the export. `message_attempts.recipient_hash` and
   `workflow_versions.content_hash` are there too, from before; the scan test names all three.
7. A move refuses `source_erased_during_move` only for an erasure after the person's rows were loaded (`run.ts`, `loadedRefs`). A person who is known as erased
   before their batch loads is not a late erasure, also when the visit is kept for its other people; before, such a clinic could not be moved with that export.
   Tests in `test/restore-connected.test.ts`: "a move: a visit of two people, one of them erased after the export …" (goes through) and "a move: a person erased in the
   old clinic while the load runs …" (refused). **M12-02f changes the same line** and adds `sink.holds` for rows an earlier run loaded: whoever merges second keeps
   both rules, with both sets of tests green. **Closed by M12-02f:** a person erased between two runs of the same move, whose rows the first run loaded, stops
   the second run too; `sink.holds` does that.
8. `connect-unite` reads the loaded export in a move too. It could never run before the load had ended (`move_unfinished`), and the load writes its end and the name of its
   export in one statement. When that export is not known (`move_export_unknown`) or its files are damaged (`export_mismatch`), the step refuses in words that fit a move
   (`test/move-connections-cli.test.ts`, which now runs a real move, tests `move_export_unknown` only; no command test makes `export_mismatch`). Before this task a move did not need the export here.

Open follow-ups (found by the audit, not built here):
- **M12-06b-F1 (privacy; due before the first deployment): the visit type text from Unite stays after an erasure.** `unite_visit_type_map.raw_value` is free text that Unite sends. If somebody at the clinic typed a
  person's name into a visit type there, that name stays here after the person was erased, and it is now also in the export file.
  **Built 2026-12-26 (branch `m12-06b-f1-f2-export-privacy`; the grant goes into migration 000097, part C, written with M16-08d B6; this
  branch carries the same statement in `current.sql` until the branches join):** `grant update (raw_value) on platform.unite_visit_type_map
  to crm_app`. The erasure (`src/platform/booking/erasure.ts`) locks the map rows of the texts of the person's visits (id order),
  then clears the text on the visit's link when every attendee of the visit is erased (the rule of the cancel reason; before it went
  also while another person was on the visit), removes `visit_type` from changes kept for Unite, and replaces a map text that no link
  still carries with `erased:<keyed hash of the text>`: an HMAC with a key of the business (HKDF of its erasure fingerprint key, label
  `crm.visit_type_erased.v1`, tenant id; never comparable with any other hash). The row and its service stay. Two erasures at once
  wait for each other on the lock. The next Unite visit with the same text, of another person, finds that row in the sync
  (`#serviceFor`), gives it its text back and keeps the staff's mapping; two syncs at once: one gives the text back, the other reads
  the row again. A Unite text that itself looks like `erased:<hash>` never matches such a row and gets the fallback service. The
  mapping screen shows such a row as `(erased)` with its service (it would have shown `erased:<id>` before this repair). Without the
  key the erasure refuses in production; in development the row id stands in for the hash (the mapping is then lost).
  **After a move to a new tenant id the hash no longer matches: a visit with such a text gets the fallback service until staff map
  it again.** The restore (`src/platform/restore/sinks.ts`, the link step) does the same for the links it leaves out because of an
  erased person, with the live rule (a visit with a second person who is not erased keeps the text), and counts the links left out
  by earlier batches of the run, so batch size and order give the same end. Logs, events and work items never held the text (they
  carry ids). Test: `test/visit-type-erasure.test.ts`.
- **M12-06b-F2 (privacy; due before the first deployment): two clinics could find shared patients.** `message_attempts.recipient_hash` is made with one key for the whole platform, so the same phone number gives the
  same code in every clinic's export. Two clinics that put their exports side by side could see which patients they share. A key per clinic, or a
  new code for each export, would end that. From before this task.
  **Built 2026-12-26 (branch `m12-06b-f1-f2-export-privacy`):** the send path keys the code per business: HKDF of the platform key, the
  label `crm.recipient_hash.v1` as salt and the tenant id as info, the same pattern as the erasure fingerprints (`fingerprintKeys`).
  Inside one business equal numbers keep equal codes (its limits, its webhook and reminder matches, its exports agree); across
  businesses they differ. No migration. Files made before: none exist (nothing is deployed). A restore in place keeps the tenant id, so
  the loaded codes still match. A move makes a new tenant id: the old clinic's codes no longer match, which changes only the per-number
  daily limit for the first day (the old sends went from another number; webhook and reminder matches need the old connection or a
  provider id, which a move does not carry). No comparison of exports reads this code. Test: `test/recipient-hash-per-business.test.ts`.
  The helper `recipientHashOf` of `test/m4-composition.test.ts` makes the code with `recipientHash(to, key, tenantId)` now.

Known limits: a connection made by hand after the last coming visit is over brings the visits of the last 30 days a second time. No patient gets a message by that: the
first load of a connection starts no automation, and a later change in Unite is said once, about the visit that is tied to Unite (C: "a new connection made
after the last coming visit"). The visits are then twice in the calendar and in the reports; the runbook says what to tell the clinic. No code asks for a write to Unite today, and sending is off unless it is switched on.
Reviewers: isolation-auditor (`feaeeb47`: safe to merge, no finding; `684e4ae3`: safe to merge), independent-reviewer (`feaeeb47` and `684e4ae3`: ready). This closes the export gap.

## M12-06c Late secrets: a key that no row names goes with the clinic
Status: done 2026-12-24 (Claude Code; branch `m12-06c-secrets-of-a-clinic`; isolation audit of `fa67b445`: safe to merge; independent review of `4c5cf141`: ready; the full run follows, and if it is red this goes back to in progress) · Depends on: M12-06b · Migration: no · Decisions: PADR-031, 041
The second gap of this task as planned, M12-07-F1, is now M12-06d.
**M12-12b-F1, a secret that no row names** (from M12-12b): a request that dies in the moment between a secret store that answered after its row
was gone and the request's own removal leaves one secret in the store. It signs nothing. Until now the store did not know whose a secret is.
Steps: the store is told the clinic with every new secret and keeps it **beside** the reference; one call per store, `removeAllOf`, removes everything of a clinic; the
deletion makes it last, when no row names a secret any more and just before the tombstone. The AWS store that comes later must do the same (contract in `src/platform/secrets/index.ts`).
The same call also removes a key left by a crash between the store and the commit in the WhatsApp, Meta and Unite routes, but only when the clinic is deleted: until then such a key stays in the store. Tests: X = `test/offboarding-outside.test.ts`, S = `test/secrets.test.ts`.
- [x] After an offboarding the store holds nothing of the clinic, also when a secret had no row; another clinic keeps everything. (X "a secret no row names goes too"; S "everything of one tenant goes")
- [x] A store that fails at this last call stops the deletion as `secret_store`: no tombstone, nothing after it runs, the next run finishes. (X "a store that fails at this last call")
- [x] Without a secret store the deletion is refused (`secrets_unavailable`), a dry run too, and nothing is touched. (X "without a secret store the deletion is refused"; the command itself: `test/export-move-cli.test.ts` "offboard-tenant delete, dry run")
- [x] `delete` run again on a deleted clinic clears the store again; when the store fails there, the refusal is `late_secrets_left` and the command says that the clinic is deleted already. (X "a secret that reached the store after the last call"; the words: `test/unused-identities.test.ts` "a dry run, then the run")
- [x] The report and the offboarding record hold counts only, never a secret or a reference. (X "a secret no row names goes too")
Choices of the coordinator (not of the owner; reversible):
- **The clinic is beside the reference, not in it.** The plan said "the clinic in every new reference" and "nothing under the tenant's prefix". The check on `platform.webhook_key.secret_ref`
  (migration 000077) allows only `sec_webhook_key_` and 32 hex characters, so a new form needs a migration, and the webhook key is the very secret of this gap. The words of the first criterion changed with it.
- No secret store means no deletion, so **no clinic can be deleted in production before the AWS store exists** (runbook `offboard-tenant.md`; first-deployment list in `PROJECT_STATUS.md`).
Known limits: two processes that write the development file at the same moment can bring a removed secret back or lose a new one, of any clinic (older than this task; runbook). A build from before this task cannot read the new entries of the development file:
after going back to one, connect again there (runbook). If the record `offboarding.secrets_removed` cannot be saved after the store was cleared, the count is lost: the next run finds nothing and records 0. A write that reaches the store after the last call is not seen by that run; the operator step is "run `delete` again" (runbook). A secret stored before this task has no clinic: it goes through the row that
names it, as before, and one without a row stays. That can only be in a developer's file: the only store of today refuses production.
**Follow-up M12-06c-F1, a WhatsApp connect that waited for a configured worker** (found by reading, not shown by a test; to do, blocks nothing): a worker without the provider settings
keeps the key pair and asks for a retry, so that a configured worker can take it (`src/platform/messaging/settings.ts`, `connection_deps_unavailable`). Every claim raises `attempt`, so that worker
takes the request for a crashed one, removes the pair and ends it as `provider_failed`. It fails visibly and nothing is left behind, but staff must connect again.
Done when: a connect that only waited for a configured worker is carried out by it, and one that really crashed is still reconciled and never connected twice.
**Follow-up M12-06c-F2** (due before the first deletion of a clinic on AWS): the AWS secret store keeps the clinic beside each key and has `removeAllOf`, as the contract in `src/platform/secrets/index.ts` says.
Reviewers: isolation-auditor, independent-reviewer.

## M12-06d A late connection in a deleted clinic
Status: done 2026-12-24 (Claude Code; branch `m12-06d-late-connections`; migration review: COMMIT; isolation audit of `8c359141` (a local trial branch with the same content): safe to merge, its last low point closed after it and read by the coordinator; independent review of `2f3c32a8` (the same trial branch): ready, its low points closed; the full run is GitHub's on the pull request, and if it is red this goes back to in progress) · Depends on: M12-06c, M12-02f · Migration: 000082 (committed 2026-12-24) · Decisions: PADR-031, 041
Split off M12-06c on 2026-12-24, because it needs a migration that comes after the one of M12-02f.
**M12-07-F1, a late connection row in a deleted clinic** (from M12-07): a worker process that dies right after it saved a WhatsApp or Meta
connection, with the whole deletion finished between its two questions, leaves a connection row and its active route in a deleted clinic.
Steps: two read grants for `crm_connector`: `state, moved_out_at` of `platform.tenant` (`id, kind` are there since 000078) and `id, state, attempt` of
`platform.work_item`; row level security limits both to the transaction's tenant. The check moves into the transactions that save
(`src/platform/messaging/connection.ts`, `src/platform/leadads/connection.ts`). Careful: `stillClaimedIn` locks the row (`for update`), which needs a right
this role must not have; use a plain read. The lifecycle lock still makes "the clinic is closed" exact, and a claim lost in between is found by the question asked after the save, as today.
**No check where the WhatsApp webhook id is saved**, on purpose: that only updates a row, so it can leave nothing new in a deleted clinic. And a clinic closed by then needs the id written down, because its deletion finds the
webhook at Gallabox by it if this worker dies before it takes the webhook back.
**The claim is only read, not locked**, so it can be lost between the look and the commit. For WhatsApp the next worker therefore waits for that save before it looks (a lock on the work item); otherwise it would remove the keys of a
connection that appears a moment later. For Meta the next worker finds the Page taken and finishes that connection. The clean-up of work that was given up waits in the same way. The wait ends with the database's statement
timeout (`CRM_DB_STATEMENT_TIMEOUT_MS`, 5 seconds unless set otherwise): then nothing is removed, and the step is tried again.
**Known limits:**
- A worker that dies right after it saved a new Page token leaves the old token in the clinic's own secret store. Nothing names it or uses it; it goes when the clinic is deleted (M12-06c).
- After a crash and a fault at Meta, giving a Page a new token can say "failed" although the new token is in use. Trying again is harmless.
- A WhatsApp connect whose worker died before it asked Gallabox for the webhook, and whose last try has no way to reach Gallabox: the request says "failed", but the number is listed as connected and receives nothing. No alert says so. Staff remove
  the connection and connect again; until then the number cannot be connected a second time.
- The same, but the worker died after Gallabox made the webhook and before its id was saved: messages do come in, but the webhook cannot be taken back by its id, so it stays at Gallabox. Once the connection is removed its address leads nowhere. Somebody
  can delete it in Gallabox's own screen.
- If the clean-up of a Page connect that was given up runs out of time itself, a half-made Page connection can stay: listed as connected, but no leads are read. Staff remove it and connect again.

**Repaired on the way: giving a Facebook Page a new token could leave it without any.** The worker saved the new token and died before it could tick off its request. The next worker did the work again; if Meta failed for a
moment then, it deleted the token it had been given, although the Page was already using it. From then on nobody read the leads of that Page. Now a token the Page uses is never deleted. Two rarer faults of the
same step are closed too: a worker that came back late could put its older, already deleted token over a newer one (now a token is replaced only if it is the one the reconnect started from); and a Page removed meanwhile was subscribed at Meta again without a word (now it is not, or an alert says so).
- [x] A repeated reconnect keeps the token its Page uses; a late one changes nothing; a removed Page is not subscribed again, or it is said; in a suspended clinic nothing is saved, and Meta is not told if the clinic was suspended before. (`test/leadads-page-connect-reconcile.test.ts`; each test was red before its repair.)
**The same on the WhatsApp side:** a worker connected the number and died before it could tick off its request. If the person who had asked was no longer allowed to manage integrations by then, or the next worker had no way to
reach Gallabox on its last try, that worker deleted the keys although the connection was using them. Now it looks first: a connection that works keeps its keys.
- [x] A WhatsApp connection that works keeps its keys in both cases. (`test/connection-request-kind.test.ts`; red before the repair.)
- [x] A connect whose clinic is closed or whose claim is lost is refused inside the saving transaction, for WhatsApp and Meta, and the
  new grants show `crm_connector` nothing of another clinic. (`test/offboarding-outside.test.ts`, "a connect worker that comes back late"; `test/gallabox-connection.test.ts`, the exact columns)
**Follow-up M12-06d-F1** (to do, no date): a WhatsApp number that is listed as connected but receives nothing, or a Page whose leads are not read (known limits above), raises an alert. Today nobody is told.
Reviewers: isolation-auditor, migration-reviewer, independent-reviewer.

## M12-07 Offboarding removes the secrets of pending setup requests
Status: done 2026-12-23 (branch `m12-07-offboarding-secrets`) · Depends on: M12-02a, M12-21 · Migration: no · Decisions: PADR-031, 041
Steps: at step 5, delete the secrets named by `inbound.connection_request` and `inbound.meta_page_request` before their rows
go; also delete the tenant's files folder when no export row exists, or refuse if no files helper is there.
Also clear the processed raw messages of a moved-out source (`moved_out_at` set) on the same 30-day rule as everywhere else, in maintenance and
during offboarding: today `inbound/raw-purge.ts` waits in both, so they stay until the deletion. Every other tenant keeps today's rule.
Finding for a moved-out source, checked in the code on 2026-12-22 (`src/app/offboarding.ts`):
- WhatsApp: `removeConnection` deletes the webhook at Gallabox by the source connection's own `provider_webhook_id`, with its own
  keys (`messaging/connection.ts` 526). A connection already `removed` is skipped; only its secret goes. Each connect registers its
  own webhook, so the target's has another id.
- Meta: `removeMetaPage` unsubscribes the app by **Page id** (`DELETE /{page}/subscribed_apps`, `leadads/graph.ts` 431), which is
  the same for every tenant. A connection already `removed` or `unsubscribe_unconfirmed` is not unsubscribed again.
- One number or Page has one active route in the whole platform (`route_active_unique`, 000010 56). So while the source's
  connection is active the target **cannot connect the same number or Page at all** (`channel_unavailable`, `page_unavailable`), and
  once the source's is removed step 5 no longer touches the provider. The cut-off cannot happen today; the test keeps it so.
Tests: X = `test/offboarding-outside.test.ts`, P = `test/raw-message-purge.test.ts`, F = `test/files.test.ts`.
- [x] A clinic with a pending WhatsApp and a pending Meta request leaves no secret behind; a crash and second run finish it.
  (X "a store that fails half way", "a store that removed the secret but never answered")
- [x] A failing secret store stops the deletion and says so; no row is deleted before its secret. (X the same tests; "a request
  made while the deletion runs", "a connection saved while its request is being ended")
- [x] A setup worker that comes back late leaves nothing behind unsaid: it saves nothing in a deleted clinic, takes back a webhook or
  Page subscription made while the clinic was frozen, and reports by id what it can no longer take back. (X "a connect worker that
  comes back late", for WhatsApp and Meta)
- [x] A deletion stuck on a WhatsApp connection whose keys are gone can be finished: one named connection, only in step 5, only when
  the store itself says the keys do not exist, with two records. (X "webhook removed by hand")
- [x] Another tenant's pending request and secret stay. (X "a store that fails half way")
- [x] A moved-out source, in maintenance and while offboarding, has no **processed** raw message older than 30 days; newer ones
  stay, and those of a tenant in ordinary maintenance are not touched. (P the three M12-07 tests) A message never processed
  stays until the deletion and is reported once a day: see "Decided" below.
- [x] A moved-out source whose number and Page were released and are now connected in the target: deleting the source, a crash and a
  second run included, makes no webhook removal and no unsubscribe call for them; the target's connection still receives.
  (X "released, connected again in the target", also with an unsubscribe Meta never confirmed)
- [x] The files folder goes as a whole, half written files included, with or without an export row; without the files helper the
  deletion is refused; no other folder can be reached. (X "no files helper"; F "deleteAll removes one tenant's folder")
Decided while building:
- The new outside step `setup_requests` runs last: a half-made connection can hold the same secret and needs it to remove its
  webhook. Secret first, then the request is ended (`failed`) and names none, so the row itself says how far a stopped run got.
- The two request tables are emptied only when no row names a secret. The deletion role may only delete, not read, so the check is
  one transaction earlier and the delete is rolled back when the number of rows differs; checked once more before the tombstone.
- **A never processed message in a moved-out source is kept**, as everywhere (M12-21): it can hold a STOP or a cancellation nobody has
  seen, and M12-02c counts these messages. It goes with the deletion of the source.
- The clearing runs per item for a marked tenant (`runsWhenMovedOut`) and stops when the deletion begins (step 5), so no work item is
  left behind a tombstone. After a cancelled move the clinic is an ordinary one again.
- Without a files helper step 5 is now always refused; before, a tenant without an export row passed.
- A late setup worker asks whether it may go on (its claim, and the clinic open and not moved out) under the lifecycle lock: before it
  saves, right after, and when the provider has answered. The saving role `crm_connector` may read neither the clinic's row nor the work
  queue, so the question is a transaction of its own and not part of the one that saves.
- No other work kind may carry the moved-out flag (P "no other kind"), and a queued send stays held beside the clearing in both states
  (`test/moved-out.test.ts`, "with a queued message, a due reminder").
Known limit: a worker process that dies between Gallabox registering a webhook and its id being saved leaves that webhook with no
record and no alert; the operator checks Gallabox by channel before the final confirmation (runbook, step 5).
Known limit: a worker process that dies in the moment after it saved and before it asks again can leave a connection row in a deleted
clinic: follow-up M12-07-F1, now M12-06d.
Reviewers: isolation-auditor.

## M12-08 The provisioning role can only insert a tenant in the first state
Status: done 2026-12-23 (Claude Code; branch `m12-08-provisioner-first-state`; migration 000076; migration review and isolation audit passed; owner's yes given 2026-12-22) · Depends on: M12-02a (coordinator's choice of 2026-12-23, not an owner answer: M12-19 was only the lane order; the rule is about the database and M12-19 builds on it) · Migration: yes · Decisions: PADR-019, 021, 031
Steps: replace the policy check with `state = 'provisioning'`; the matching line in `tools/checks/db-catalog.ts`.
- [x] An insert in state `active`, `suspended`, `offboarding` or `deleted` by `crm_provisioner` is refused by the database.
  (`test/tenant-first-state.test.ts`, the first three tests)
- [x] Signup and `ops:create-tenant` still work. (`test/signup.test.ts`, `test/ops-create-tenant.test.ts`; the seed:
  `test/dev-seed.test.ts`.) The sandbox command does not exist yet: that part moved to M12-19.
Reviewers: migration-reviewer, isolation-auditor.

Found while building: the policy alone does not close the gap. Policies of the same kind are joined with OR, and `tenant_self` (000001)
also accepts an insert of the row whose id is the tenant in the context, in any state. The application's helper inserts exactly
that way. So the insert trigger of M12-02a (`tenant_insert_guard`) now refuses every other state too, for every writer. The third
test shows both halves: what the policy holds by itself, and the case only the trigger holds.
Added after the reviews: the trigger also refuses a new row with `mode` other than `normal` or any value for maintenance, suspension,
decision date, offboarding, deletion or restore. Left free: `clinic_phone` (a setting), `created_at` and `state_changed_at` (they
have defaults and decide nothing). The fourth test compares its list with the table's real columns, so a new column (`kind` of
M12-19) must be put on one side. Follow-up for the owner (limit `tenant_self` to SELECT): `docs/status/STAGE17.md` number 101.

## M12-09 Remove sign-in identities nobody uses any more
Status: done 2026-12-23 (Claude Code; branch `m12-09-remove-unused-sign-ins`; migration 000079 committed, reviewed blob de65f331) · Depends on: M12-08 · Migration: yes · Decisions: PADR-031, 039, 071
Steps: after a tenant is deleted, remove each identity (with its e-mail, credentials and open codes) that has no other
tenant, is not an operator and is named by no operator access request. Idempotent; prints counts only. One narrow path in
the database helper, no `SECURITY DEFINER`.
Tests: U = `test/unused-identities.test.ts`, R = `test/identity-removed-race.test.ts`, O = `test/offboarding.test.ts`.
- [x] A person in two clinics keeps the sign-in when one clinic is deleted. An operator's identity is never removed.
  (U "a person of the deleted clinic only", "kept: a Membership elsewhere", "an operator is never removed"; O "a crash after some tables")
- [x] An invite accepted at the same moment is not broken by the removal. (U "invited at the same moment"; R the first two tests)
- [x] The role can delete nothing else (catalog test) and no e-mail address is in the output or the logs. (U "deletes nothing
  else", "the release gate passes, and reports", "a dry run, then the run")
Owner, on the `db-catalog.ts` lines: the owner decided on 2026-12-22 to build it; these lines were shown to the owner in the session chat on 2026-12-23, with no separate answer.
Built: `src/platform/tenancy/unused-identities.ts`; it runs after `ops:offboard-tenant delete` and as the command `identities`.
Decided while building:
- A new role `crm_identity_remover` deletes from two tables only, `iam.identity` and `iam.identity_tenant`. The address, second factors and
  passkey challenges go with the identity (cascade). No row level security was put on the sign-in tables: two triggers and the foreign
  keys bound the two deletes. The gate does not read triggers, so U pins them.
- Kept as well: a person removed from another clinic (it can bring them back), and one whose sign-in code still runs (at most 10
  minutes; the next run removes them). The two are counted apart: the first count never reaches zero.
- The role has a password of its own (`CRM_DB_IDENTITY_REMOVER_PASSWORD`) and only the operator's tool opens its pool, never the API or
  the workers (`test/identity-remover-callers.test.ts`; isolation audit). What stays after a removal is in the runbook, step 5.
- **Carry forward to M15 (infra):** `CRM_DB_IDENTITY_REMOVER_PASSWORD` must never be given to the API or worker tasks; only the operator
  tool gets it (and the role bootstrap, which sets it).
- **M12-09-F1, proposal for the owner** (not covered by the decision of 2026-12-22, not built): the caller rule (`repo-rules.ts`) and the foreign-key
  rule (`db-catalog.ts`: which keys to `iam.identity` cascade) as release gates in `tools/checks`. Today two normal tests hold them.
- The link to the deleted clinic goes for everyone, so a person of two clinics is no longer offered the deleted one at sign-in.
- An identity a refused sandbox run left behind (M12-19: a link, no Membership) is removed when that sandbox is deleted, so after the
  normal 30 days. While the clinic lives it stays: it looks the same as an invite between its two steps.
- After a move, a person not yet invited to the new clinic loses the old sign-in; the invite makes a new one.
Reviewers: migration-reviewer, isolation-auditor, independent-reviewer.

## M12-10 Feed: merge target, resume position, scheduled purge
Status: done 2026-12-23 (Claude Code; branch `m12-10-feed-merge-resume-purge`; migration 000074; migration review and isolation audit passed) · Depends on: M12-01 · Migration: yes · Decisions: PADR-043, 049
Steps: a nullable `merged_into` on `platform.change_entry`, written by the contact merge; `merged_into` and `resume_cursor` in
the answer of `GET /v1/changes`; a daily work kind that purges entries older than 30 days in batches, on the platform clock.
Tests: F = `test/feed-resume-purge.test.ts`, C = `test/contact-merge.test.ts`, A5 = `test/proofs/a5-change-feed.test.ts`.
- [x] A merge entry names the survivor; older merge entries show null; other entries never carry the field. (F "a merge entry
  names the survivor"; C the feed check of a real merge)
- [x] A client that has caught up continues from `resume_cursor` and misses nothing written later, late commits included. (F
  "in the middle it is next_cursor", "a change that started before the client caught up")
- [x] The purge removes only entries past 30 days, for its own tenant; a cursor older than that answers 410
  `cursor_expired`; one at the edge continues. It keeps running while the tenant is suspended. (F "removes only entries past
  30 days", "never deletes past a younger entry", "a purge that commits while a client reads", "runs for a suspended tenant")
- [x] An empty feed and a fully purged feed both give a usable `resume_cursor`. (F "an empty feed gives one", "a fully purged feed")
- [x] oasdiff reports no breaking change, with two new lines in `api/oasdiff-ignore.txt` (below). No test: the check run locally
  with the command of GitHub CI.

Choices made while building:
- First read without a cursor: starts at the oldest entry still kept. Before, it counted as position 0, so after the first purge
  every new client would have got 410 for good.
- A cursor ahead of the feed (a moved clinic, a database put back to an earlier point): 410 `cursor_expired`. Before, it answered an
  empty page and silently skipped every entry until the numbers caught up.
- The purge point and the entries are read in one statement: with two, a purge that commits in between hides entries.
- The age counts from the moment an entry got its number, because only then could a client read it. The purge goes from the front and
  stops at the first young entry. In maintenance it waits, as a restore or move may be using the feed.
- `api/oasdiff-ignore.txt` has two new lines, for `resume_cursor` and `merged_into`: the check calls every new answer field breaking,
  because our answers are closed (`additionalProperties: false`). Added under the owner's instruction of 2026-12-22 not to stop for
  approvals; the coordinator reports that the lines were shown to the owner in chat. The owner has not answered on them separately.
- A cursor belongs to one feed (isolation audit). Each feed has a random id, made by the database (`feed_state.feed_id`), and the cursor
  carries it; another tenant's cursor, one from before a renewal, and an old cursor with only a number are 410. (F "the feed id in the cursor")
- After the whole database was put back to an earlier point, an operator runs `npm run ops:renew-feed -- --all` before the API opens
  (`docs/runbooks/restore-tenant.md` section 6). A tenant restore in place needs no renewal: it only adds entries with new
  numbers. (`test/restore.test.ts`, the restore of a lost contact)
- Recovery after 410, as the contract now says it: page until `next_cursor` is null, keep that last `resume_cursor`, read in full, go
  on from it. (F "the documented recovery after 410", with an open change and a purge during the full read)
- The CHECK on `merged_into` is validated in the same migration because nothing is live yet. Rule for later: a CHECK on an existing,
  filled table is added NOT VALID and validated in the next migration.
- M12-10-F1, rule for later: once a feed client is live, a new cursor format takes two releases. The first accepts both formats and still gives the
  old one; only the next gives the new one. Else an old copy of the app refuses a cursor a new copy gave.
- A tenant without a feed row (provisioning always makes one) reads an empty page, and the log says `feed.missing` with the tenant id.
- The feed of a tenant in offboarding, or of a moved-out one (it stays in maintenance), is not purged: its entries stay past 30 days,
  ids and codes only, until the tenant's deletion.
- Known limit: the hourly loop in `worker.ts` that arms the purge is not run by a test (as for the other daily kinds); the function it calls is.
Reviewers: migration-reviewer, isolation-auditor.

## M12-11 Feed: a client sees only what it may see
Status: done 2026-12-23 (Claude Code; branch `m12-11-feed-visibility`; isolation audit findings fixed; A5 (2) PASS) · Depends on: M12-10 · Migration: no · Decisions: PADR-043, 040, 036, 019
Steps: one table from record type to view permission; a batch visibility read per type from each module's public interface,
through the one enforcement point (as `visibleInquiryIds` does today); owner decision 5 for records that are gone. A type
with no rule is hidden, and a test fails when a new type has none. Last step (owner's yes of
2026-12-22): gone records also to Location clients, id only; PADR-099 records the exception to PADR-043.
Tests: V = `test/feed-visibility.test.ts`, A5 = `test/proofs/a5-change-feed.test.ts`.
- [x] A client without `contacts.view` sees no contact entry; a client for Location 1 sees no entry of a Location 2 record. (V "noContacts",
  "location1", "the callers really differ"; A5 "a client for one Location pages the whole feed")
- [x] A treating-doctor scope and a held record are handled as in the record's own GET: visible in the feed only if GET works. (V "the
  same records, for every record type": ten kinds of caller, every record in the feed asked over HTTP)
- [x] A page where everything is hidden still moves the cursor on and says there is more; reading to the end always ends. (V "a page
  where everything is hidden"; A5 as above)
- [x] `erased`, `merged` and `removed_from_scope` reach a client with a tenant-wide view of the type and a Location client,
  with the id only. (V "reach a tenant-wide and a Location client with the id only".) The text of `GET /v1/changes` in the
  contract says so; the partner guide of M12-18 takes it over.
- [x] `merged_into` never tells a client the id of a survivor it may not see: the entry then carries null. (V "merged_into is null")
- [x] The contract's `change_type` list names `removed_from_scope`, which the feed already writes. No test: the check of GitHub CI
  run locally is clean with one new line in `api/oasdiff-ignore.txt` (below).
- [x] Taking a role away applies to the next request. Tenant B's entries never appear. (V "taking the role away", "another tenant's entries")
- [x] Known limit, written in the text of `GET /v1/changes`: a record moved out of a client's Location gives that client no entry.
  Clients that copy data should have tenant-wide view roles.
- [x] A5 (2) re-run by proof-runner: PASS or the exact remaining gap named. (PASS 2026-12-23, five runs of 54 tests, `docs/status/PROOFS.md`;
  A5 as a whole stays PARTIAL: independent review and the M14 B11 re-check)

Choices made while building:
- The check is `visibleEntries` (`src/platform/feed/visibility.ts`); it takes a page or one entry. Each module gives the rules of its
  types (`feed-rules.ts`), and `src/app/feed-rules.ts` joins them; a type without a rule does not compile there. At run time such a
  type is hidden and the log says `feed.type_without_rule`.
- A request reads at most `limit` entries, seen or not, and asks once per record type. So a page can be short or empty.
- Gone entries follow the owner's yes 3 of 2026-12-22, an exception to PADR-043 that PADR-099 (M12-12b) will record. It covers Location
  clients. A treating doctor gets one only for a record they can still read.
- Break-glass does not open the feed: it is for one named Contact, audited each time.
- A held record is hidden from everyone in the feed, holders of `retention_hold.view` included, though their GET works (isolation
  audit): every read of a held record is audited, and the feed and webhooks write no audit rows. `removed_from_scope` still goes, and
  the release of the hold writes `updated`. (V "a held Contact and its records are hidden from holders too")
- The Deals, tasks, threads and Inquiries of a held Contact go and come back without entries of their own, and entries left out are
  not sent again after a role is widened. The contract text says both, and what a client does then. No test: text only.
- Accepted: the number in the cursor, and a `next_cursor` on an empty page, show a limited client how many changes there were, not which.
- Types without a read of their own: a consent follows its Contact, a relationship needs both Contacts, a referrer follows the
  referrer list. `external_operation` is hidden from everyone; nothing writes it.
- `deleted` is allowed by the database and written by nothing. If it is ever written, only tenant-wide holders get it.
- `api/oasdiff-ignore.txt` has one new line, for the new `change_type` value: a new value in an answer counts as breaking. Added under
  the owner's instruction of 2026-12-22 not to stop for approvals; the owner has not answered on it separately.
- The older cursor and purge tests use made-up ids, so they now run with rules that show every entry (`test/support/feed.ts`).
Reviewers: isolation-auditor, proof-runner.

## M12-12a Webhooks: the address check and the signature
Status: done 2026-12-22 (Claude Code; PR #250) · Depends on: M12-01 (coordinator's choice of 2026-12-22, not an owner answer: it touches neither the feed nor the database, so it was built in parallel) · Migration: no · Decisions: PADR-050, 043, 020, 041
Steps: one egress helper, the only way to a webhook address. HTTPS on port 443 with a host name. It asks for every A and AAAA
answer and refuses the request if any of them is not a global unicast address by the IANA special-purpose lists (v4 and v6,
with mapped, NAT64 and 6to4 forms unpacked); connects to exactly the address it checked; TLS verifies the host name; no
redirects; proxy settings of the environment are ignored; 15 s for everything, DNS included; the answer is capped and not
kept. Signing with `node:crypto`: `v2a` and `v1`. Local receivers only by a test and development setting production refuses.
- [x] The published `v2a` example and the reference library's `v1` example are reproduced byte for byte, and `standardwebhooks` 1.4.2 verifies ours.
  (`test/webhook-signature.test.ts`: "reproduces the published v2a / v1 example", the v1 one also computed with openssl;
  "is verified by standardwebhooks")
- [x] A table of addresses, one or more per special-purpose block and per disguised form, is refused; public ones pass.
  (`test/webhook-egress.test.ts`: "the address rule")
- [x] One private answer among public ones: refused. Public when checked, private at the next lookup: never reached.
  ("one private answer among public ones", "public when checked, private at the next lookup")
- [x] A certificate for another host name fails. A redirect to a private address is not followed. A proxy variable changes nothing.
  ("a certificate for another host name", "does not follow a redirect", "proxy and TLS variables of the environment")
- [x] A slow DNS answer, a slow connection and a slow body are each cut at 15 s in total.
  ("the deadline: 15 seconds for everything", with the real 15 s. The slow connection is a server that never starts TLS. A
  TCP connect that never completes is under the same timer but is not tested.)
Built: `src/platform/egress` (`address.ts`, `signature.ts`, `send.ts`): `signWebhook`, and `createWebhookEgress` with `check`
(for M12-12b, at save time) and `post` (for M12-13). An answer is the status and `Retry-After`; everything else is a fixed
code. Setting `CRM_WEBHOOK_LOCAL_RECEIVERS` (plain http on this machine), refused at start unless NODE_ENV is development or
test. A boundary rule keeps DNS and TLS calls in `src/platform/egress`. No route or worker uses the helper yet.
Choices: every block of the lists is refused, also the few marked globally reachable; mapped and 6to4 forms are refused
whatever they carry, only NAT64 is judged by the address inside; if one of the two DNS questions fails, the request is
refused; an answer over 64 kB is cut and its status counts; so does a status that
arrived before the 15 s ran out or the connection broke in the body; `Retry-After` is capped at 3 days.
After the reviews: test settings work only with NODE_ENV development or test; `post` takes a signal (`aborted`); the boundary
rules cover http and net too, and `test/outbound-boundary.test.ts` the global `fetch`; the connection as production makes it
is proven in `test/webhook-egress-production.test.ts`.
Known limit (M12-12a-F1, before webhooks run on AWS): an address in public space that only our own network can reach (IPv6 of a cloud network) looks public. The
network rules of the worker must cover it (go-live item 93 in `docs/status/STAGE17.md`).
Reviewers: isolation-auditor, independent-reviewer.

## M12-12b Webhook endpoints: tables, permission, keys, routes
Status: done 2026-12-23 (Claude Code; branch `m12-12b-webhook-endpoints`; migration 000077; migration review and isolation audit passed) · Depends on: M12-12a, M12-07 · Migration: yes · Decisions: PADR-043, 050, 022, 041, 044
Steps: one migration with tenant tables for endpoints, their subscriptions (record type and change type) and deliveries;
permission `webhooks.manage`; routes to create, list, read, change, rotate the key and delete; plan cap through
`src/platform/limits`; keys in the secret store, the HMAC secret shown once, the Ed25519 public key shown with its key id;
the address check of M12-12a at save time; export source for the settings; keys removed at offboarding; draft PADR-099.
Note from M12-12a: a name with no DNS answer is refused at save time, on purpose.
A service client manages its own endpoints only. Source, PADR-043 (`05c:220-250`): "Tenants (through the UI or a client with the
subscription permission) register endpoints and subscribe to change types per resource type."
Tests: W = `test/webhook-endpoints.test.ts`, R = `test/webhook-endpoint-rules.test.ts`, A1 = `test/proofs/a1-m12-webhooks.test.ts`,
O = `test/offboarding-outside.test.ts`.
- [x] An endpoint subscribes to chosen record types and change types; an unknown one is refused. (W "is saved and read back",
  "refuses a private address, a bad address, unknown types"; R "subscriptions")
- [x] Any address other than HTTPS on 443 with a host name is refused, as is user info in the address and a private host. (R "the
  address at save time"; W "refuses a private address")
- [x] The 4th endpoint on plan 1 (cap 3) is refused `plan_limit_reached`, also with two requests at once. (W "two creates at the same
  moment for the last free place")
- [x] Without `webhooks.manage`: 403. Another tenant's endpoint or service client: 404 like an unknown one. (W "who may"; A1)
- [x] The private key and the HMAC secret are in no later answer, no log, no export and no database column. (W "a secret is in no
  table, log, later answer, audit entry, export or error", which reads every table)
- [x] Rotation keeps the old key for 24 hours, then removes it. Offboarding removes every key. (W "the replaced key stays valid for
  24 hours"; O "the deletion leaves no webhook signing key behind")
- [x] Create, change, rotate and delete are audited without the address's path or query. (W "the audit log and the export hold the
  host name")
How a key is made: a row that names the secret is committed first, then the secret is stored, then the endpoint is saved. A write
that stops leaves at most that row; the sweep `platform.webhook_key_sweep` removes the secret and then the row within the hour (W "a write
that stops half way"). No DNS question and no secret-store call happens inside a transaction.
Offboarding: the step `webhook_keys` removes each secret, then its row, and stops the deletion under that name if the store fails. Every
write takes the shared lifecycle lock of M12-07, so no key is reserved after the freeze; a request whose store answered after its
row was gone removes the secret itself. Remaining gap: that request's process dying in the moment between the two (or the
store refusing the removal, logged as `webhook.key_left_in_store`) leaves one secret that signs nothing: follow-up M12-12b-F1,
now M12-06c.
Choices: staff need a fresh second factor to add, rotate or change the address; a second rotation inside the 24 hours is 409
`key_overlap_active`, and `POST .../previous-key/revoke` ends them early; changing subscriptions asks for no second factor (ids only;
open choice in PADR-099); a deleted endpoint keeps a row without its address until its
deliveries are purged. A disabled service client cannot come back (PADR-092), so its endpoints' keys are removed at once, and the
endpoints are shown without a key, count against the cap and can only be deleted; nothing is sent for them (M12-13 must check the client's status). The export and the audit log hold the host name only; a
restore or move does not load endpoints ("connect again").
Limits: adding an endpoint or rotating uses three of the caller's rate-limit calls. A repeated request never shows the HMAC secret
again: whoever lost the first answer rotates the key.
Reviewers: migration-reviewer, isolation-auditor.

## M12-13 Webhook delivery: send, retry, mark failing (closes A3)
Status: done 2026-12-23 (Claude Code; branches `m12-13-webhook-delivery` and `m12-13b-a3-full-pool`; no migration; A3 re-run recorded in `PROOFS.md`) · Depends on: M12-12b · Migration: no · Decisions: PADR-050, 043, 049
Steps: when an entry is numbered, one delivery per endpoint subscribed to it (small, bounded work, so the feed is not slowed); a
work kind in pool (c) that sends through M12-12a; at most 2 at once and a rate limit per endpoint, and a cap per tenant;
retries with jitter over about 3 days, then `dead`; states healthy, failing (5 failures in a row), paused (failing for the whole
3 days: no new deliveries are made until an admin enables it again); notices to the tenant admin.
Notes from M12-11: for each delivery load the client's grants fresh, check `changes.view` and that the client is not disabled (the
grants do not say that), ask `visibleEntries`, and send the entry it returns (`merged_into` already nulled), never the input.
Notes from M12-12a: `post` returns a 3xx as an answer, and it is still a failure here. `signWebhook` throws if one key is bad:
one bad key must not stop signing with the good ones. From M12-12b: a client may subscribe to types it cannot see, so each
delivery is filtered by the client's rights at that moment; a disabled client's endpoint has no key and is skipped. The fan-out joins
the endpoint and skips deleted, paused and disabled ones. Delivery ids come from the platform clock (`uuidv7()` of the database is only
the default), or the history sorts by `created_at`. The work kind's timeout must be longer than 15 s. Pass a signal to
`post` and abort it when the lease is lost or the worker stops.
Tests: D = `test/webhook-delivery.test.ts`, F = `test/webhook-delivery-failures.test.ts`, L = `test/webhook-slow-receiver.test.ts`,
R = `test/webhook-delivery-safety.test.ts` (what the reviews found), A1 = `test/proofs/a1-m12-webhooks.test.ts`.
- [x] A receiver that takes 25 s is cut at 15 s and after 5 in a row is `failing`, with one notice; another endpoint of the same
  tenant and other tenants are not slowed. (A3) (L, real time and real HTTP)
- [x] After about 3 days of failures the endpoint is `paused` with one notice, and new entries make no delivery for it. (F "ten attempts over
  about 3 days")
- [x] Only subscribed record and change types are sent. A burst stays within the endpoint's rate and the 2 at once. (D "only what
  the endpoint subscribed to", "a burst")
- [x] 2xx is success; 3xx is a failure and is not followed; 410 disables with a notice; 429 and 503 with `Retry-After` slow only
  that endpoint; retries carry the same `webhook-id`. (F "answers")
- [x] During a key rotation every request carries both signatures, old and new; after the overlap only the new one. The key id is not
  sent: the receiver tries the keys it trusts. (D "signatures")
- [x] A crash after the send gives at most a repeat with the same `webhook-id`, never a lost delivery. (F "a crash after
  the send", "a delivery whose sender is gone for good")
- [x] Maintenance and suspension hold deliveries, the retry clock stops and nothing counts as a failure. (F "holds")
- [x] An entry the client may not see is not sent, also when its role was taken away after the entry was written. (D "the
  rights of the client at the moment of sending")
- [x] The body holds ids, codes, version and time only; logs hold no address path, query, body or key. (D "the entry of
  the feed and nothing else")
- [x] A3 re-run by proof-runner: this gap is closed. (`PROOFS.md` A3 row of 2026-12-23: `a3-work-queue` 16 of 16 and `webhook-slow-receiver` 2 of 2, each twice; and
  `test/webhook-full-pool.test.ts` "pool c full of 15 s hangs: a send in pool a runs at once and a fourth clinic gets its webhook within 20 s", three runs: all 8 places of pool c held, the send in pool a started within 86 ms, a fourth clinic served after about 16 s, under the 20 s of Limits. Not covered there: see the A3 row.)
Reviewers: isolation-auditor, independent-reviewer, proof-runner.

Choices made while building:
- A work item (`webhook.deliver`) stands for an endpoint, not for a delivery. There are two per endpoint, each with its own ordering
  key, so the queue itself never runs a third. The deliveries are rows; 10,000 waiting ones are still two items.
- Deliveries are made in the transaction that numbers the entries. A fault there is undone to a savepoint (`withSavepoint`, new in
  `src/platform/db`), so the feed goes on; the same transaction queues the range again (`webhook.fan_out`, tried for about 40 hours, then
  queued again by the hourly pass), and the fault is logged and counted. So no entry is lost. (R "a fault while the deliveries are made")
- Pool (c) runs 8 at once instead of the 4 in PADR-049's sizing note, and one clinic gets at most 3 places. Webhooks are its only user; a
  place holds no database transaction while it waits. Not measured under the load of many clinics; no task plans that yet.
- An attempt of 5 seconds or more, also a success, leaves its endpoint one request at a time for 10 minutes. (L "two clinics with
  three slow receivers each")
- 429, 502, 503 and 504 only slow the endpoint down, as PADR-050 says, and never make it `failing`. But when it gives nothing else for the
  whole retry period (a delivery used its ten attempts, or 3 days without a success; 91 hours since M12-14), it is `paused` and told like any other. A
  `Retry-After` shorter than the attempt's own wait is raised to it, up to a minute. (R "answers that ask to slow down")
- Time in which nothing could be tried moves the start of the 3 days. It is measured at the next request, under the endpoint's row
  lock, so it does not matter which work item wakes first. (R "a hold of more than 3 days")
- Just before the request the endpoint, its client and the clinic are read again. If anything changed, nothing goes out, the attempt
  is not counted and the next turn decides. (R "asked again just before the request")
- Per endpoint 5 requests a second, 10 in one go. Attempts after 5 s, 5 min, 30 min, 2, 5, 10, 14, 20 and 24 h, each up to 20 %
  earlier or later: 10 attempts in about 76 h.
- A failing endpoint gets one request at a time, with a pause of 10 s that doubles up to 5 min. `paused`: failing for 72 h (91 h since M12-14), or
  a delivery used up its attempts and nothing else arrived in that time. `Retry-After` counts up to 3 days.
- One change that a receiver refuses for ever while it takes others ends `dead` with its own notice (at most one a day per endpoint);
  the endpoint stays healthy.
- A fault of ours (no secret store, a lost key, a worker that stops) is not counted against the receiver. When the current key
  is lost, the administrators are told to rotate it. We never send unsigned.
- Notices: a Task for the administrators and an e-mail to everyone with `webhooks.manage` for the whole clinic and to the client's
  owner. The Task comes first, so it is there when the mail server is not. Neither holds the endpoint's name or address.
  They run in pool (d), so a mail server that hangs takes no place from a patient's message.
- Entries with the origin `restore`, `migration`, `import` or `parameter_change` make no delivery: the same list as the business
  events (`NON_EVENT_ORIGINS`). They are in the feed, and the contract says so. A rights check that says no is final for that delivery, as in the feed.
- What waits, and what happens to it:

| The clinic is | A waiting delivery | Afterwards |
|---|---|---|
| in maintenance or suspended | kept, not tried, not counted; new changes add deliveries | all are sent at the endpoint's rate; a change older than 30 days is purged from the feed and its delivery ends `dropped` (`entry_gone`), told once |
| offboarding | kept, never tried | deleted with the clinic |
| moved out | the source stays in maintenance: kept, never tried | deleted with the source; the new clinic connects again |
| normal, but the endpoint is paused or disabled | `dead` | can be replayed (M12-14) |
| normal, but the client is disabled or the endpoint deleted | `dropped` | nothing |

Limits: three clinics that each have three slow receivers can still fill the pool of one worker process (9 for 8 places). A fourth clinic then waits until one
place is free, at most about 20 seconds, because the clinic that was served longest ago goes first. An endpoint that was not slow in the
last 10 minutes gets two places until its first slow answer. A request that is open when an address changes or an endpoint is deleted still ends. Order is not promised.
Found, not changed (older code, now M12-22): a work item with a dedupe key that is tried again can meet a newer waiting item with the same key; the
unique index then refuses the write and the item waits for its lease to end. This kind avoids it by clearing its key at the start.
The isolation audit asked for a `WorkContext` method for that instead of a write to `platform.work_item` here; it waits for M12-22.
Note for M12-14: enable again must set `state`, `consecutive_failures`, `failing_since` and `slow_until`, and call `wakeSenders`; a
replay sets `attempts` to 0 and wakes too. A ping has no entry: `prepareDelivery` needs a branch for it, today it would end `entry_gone`.

## M12-14 Webhook history, replay, test ping, enable again
Status: done 2026-12-23 (Claude Code; branch `m12-14-webhook-history-replay`; no migration; all 4 criteria; isolation audit and correctness review passed) · Depends on: M12-13 · Migration: no · Decisions: PADR-050, 099
Steps: routes for state with recent deliveries (time, code, duration), replay of dead deliveries within the 30 feed days, a test
ping, and enable again after pause or 410; a slow-endpoint value (95th percentile) in the state.
Note from M12-12b: `platform.webhook_delivery` keeps the number of attempts and the last attempt (time, code, duration), not each
attempt (PADR-099).
The purge deletes the deliveries first, then the rows of deleted endpoints; an endpoint that still has a key is skipped until the key
sweep is done with it (foreign keys).
Tests: H = `test/webhook-history.test.ts`, C = `test/webhook-clock-purge.test.ts`.
- [x] Replay sends the same `webhook-id` and works once per request; a delivery past 30 days is refused. (H "replay")
- [x] The ping is signed like a real one, is rate limited and cannot reach a private address. (H "ping")
- [x] Each route: works with `webhooks.manage`, refused without it, 404 for another tenant. (H "who may, on every route")
- [x] Old delivery rows are purged with the feed window. (C "the purge")
Reviewers: isolation-auditor.

Routes, all under `/v1/webhook-endpoints/{id}`: `health`, `deliveries`, `deliveries/{delivery_id}`, `deliveries/{delivery_id}/replay`, `ping`,
`enable`. New paths and new schemas only; `api/oasdiff-ignore.txt` is unchanged.

Handed over from the review of M12-13, and what was done:
- **A receiver that always asks to wait** was never paused at a busy clinic. **A `Retry-After` of 3 days** used up the whole time by
  itself. One rule answers both: an endpoint is paused when nothing was taken for as long as ten attempts can take at most, 91
  hours (76 h and 20 %), for every kind of failure. Waits that were asked for count, holds of the clinic do not. No wait goes past that moment: a last
  attempt is made then. The hand-over asked for the age of the oldest waiting delivery; the time since the first failure
  is used, because a delivery's age also holds maintenance, and a replayed one is old from the start. (C "a receiver that asks to wait")
- **The start of the failing time stayed after a dropped delivery.** It now stands only while a delivery that was tried and failed is still owed; it moves
  to the oldest one that is left, or ends. A new address clears it too, with the count, `failing`, the wait and the attempts of what waits (H "what still waits"). (C "the start of the failing time")
- **The purge** is its own daily work kind, `platform.webhook_purge`: finished deliveries older than 30 days, then rows of endpoints deleted
  30 days ago that have no delivery and no key. Nothing stays for ever. (C "a deleted endpoint", "a full batch queues the next run itself")
  A deleted clinic loses its webhook rows with all others, moved out or not (`test/offboarding.test.ts` "M12-02a: a tenant that was moved
  out goes through all five steps"; `test/offboarding-outside.test.ts` "a store that fails half way").
- After M12-22 a waiting purge that meets a newer one with its key is merged with it: `platform.webhook_purge` has one key per clinic, names no
  record or person and has no `deleteWithheldResult`, so two of them are always the same work.
- **Only the last attempt is kept**: said in the contract for the tag, the list and the schema.

Choices made while building:
- A replay is for one delivery. There is no "replay all": after a long gap the feed is the way back (PADR-050). A replay that is already on its way is
  answered as it is, so asking twice sends once. It goes behind what is due. 60 a minute per endpoint, 120 per tenant.
- A ping is a delivery row of kind `ping` and takes the same way out. It is tried once, says nothing about the endpoint's health (also a 410), and only a
  `Retry-After` is followed. One at a time per endpoint; 6 a minute per endpoint, 20 per tenant.
- These limits are counted in memory per copy of the API, like all others.
- `paused` and `disabled` refuse replay and ping (400 `endpoint_paused`, `endpoint_disabled`): turn it on first. 400 and not 409: no existing 409 code fits,
  and a new code was not wanted; the errors[] code says why.
- The history shows no record id. The type (`contact.updated`) is shown only once a request went out: before that nobody has asked
  whether the client may know of the change.
- Enable needs `If-Match` and no second factor: the address and the key stay as they were.

Limits: a filter on a state that is rare reads through the endpoint's 30 days of rows (no index for it). On an endpoint with a long queue a ping
waits its turn. The 95th percentile cannot leave out the answers of an earlier address: a delivery row does not say which address it went to.
PADR-050's slow-endpoint **notice** is built: at the second slow success in a row, once until a fast one (`test/webhook-slow-receiver.test.ts`; C "a
slow receiver that answers 200"). It looks at the 200 deliveries around the last one, so among old retries it can come one answer late.

## M12-15 Settings screen: webhooks and service-client usage
Status: done 2026-12-23 (Claude Code; branch `m12-15-webhook-settings-screen-2`; ui-reviewer review passed); all JavaScript is 557.8 kB of 560 kB by `size-limit`, but the start page's real first load is about 7 kB bigger (see Bundle) · Depends on: M12-14, M12-16 · Migration: no · Decisions: PADR-050, 044, 070
Steps: run `modern-web-guidance` first. Settings, then Developers: endpoints with their state, add and edit, the key shown once,
recent deliveries, replay, ping, and usage per client. Reuse the existing settings list, sheet and table. Make room in the
bundle first.
- [x] Empty, loading, error, no permission, plan cap reached, failing and paused states are designed. (Closed 2026-12-24: the owner's rule of 2026-12-04 asks for no test of the states that were only looked at. Browser tests `settings-webhooks`, four: failing, paused, second factor, secret once; empty, no permission, error, cap reached, loading, sandbox, turned off and client disabled were looked at in screenshots only)
- [x] The secret is only in component memory and gone after closing; no address in page titles or browser storage. (`settings-webhooks` "a shared-secret webhook shows its secret once; after Done it is nowhere"; written and run once on its own, the milestone close runs it again)
- [x] All JS stays within 560 kB. Unit tests for the rules; at most 4 browser tests, run at the milestone close. (Unit tests: `webhooks-rules.test.ts`, `api-usage-rules.test.ts`. Size: 557.8 kB by `size-limit`, entry 91.4 kB; the price is in Bundle below.)
Reviewers: ui-reviewer.

Built: Settings > Developers > Webhooks (list with state, plan count and sandbox line; add and edit in a sheet; the secret of a `v1` webhook or the
public key of a `v2a` one shown once and gone after Done; detail with health, connection and keys, what is sent and 30 days of deliveries with the
last attempt only; test message, replay of one dead delivery, make a new key, stop the old key early, enable again, delete) and Developers > API usage
(clients, usage per day for 7, 30 or 90 days, errors by code in plain words, and the deprecation notice). Nothing on the server changed.

Choices made while building:
- The 95th percentile is worded as the contract has it: "95 of 100 answers took X or less", from the last N answers of the past 7 days; with fewer than 20 answers
  it says it is the slowest of them; with none it says nothing was answered.
- A change of address, a new key and a new webhook need a second factor verified in the last 10 minutes. A 403 `second_factor_required` is shown in the sheet with a link
  that opens the Second factor page in a new tab, so what was typed is kept.
- The plan limit is read from `GET /v1/usage` (limit `webhook_endpoints`); Add is disabled at the cap, and a server 403 `plan_limit_reached` is shown in words too.
- There is no screen to register service clients, so the add form says "register a service client first" when there is none.
- The secret lives only in the state of the sheet. Pressing Escape on the key panel closes it and the secret is gone; the panel says to make a new key if it was lost.
- New confirm dialogs (listed in the design system, owner decision to confirm): delete a webhook, make a new key, stop the old key early.

Bundle (gzip, sum of all JS files, `npx size-limit` after `npx vite build`): 557.04 kB before the feature, 577.79 kB with it (limit 560, so 17.8 kB over; the feature
itself is 19.9 kB, so trimming it cannot close the gap). The limit and the measuring were NOT changed. What was tried and left: terser (579.3 kB, worse), the `react-router`
production build (same size), one group for everything small (532 kB in total, but the start page loaded 71 kB more), one chunk for the icons only (the start page 5 kB more and the
total only 2 kB less). The chunks were already split by exact load set (159 of 166 files are loaded by a different set of screens), so merging helps only when some screens load a little more.
What is in `apps/web/vite.config.ts` now: one `codeSplitting` group, `small`, for our own modules and the icons that are under 1.55 kB before compression and are used by two or more screens.
Tuning (my gzip numbers, which are about 0.9 kB above `size-limit`'s; all JavaScript / start page / webhook page; with icons in the group, except the lines marked "no icons"):

| Under (bytes) | all JS | entry | start page | webhook page |
|---|---|---|---|---|
| none (before) | 578.7 | 138.2 | 242.4 | 290.4 |
| 1000 | 571.7 | 98.2 | 247.6 | 292.3 |
| 1000, no icons | 576.2 | 98.8 | 245.6 | 292.2 |
| 1200 | 571.3 | 98.1 | 247.8 | 292.5 |
| 1500 | 559.1 | 91.6 | 248.6 | 290.4 |
| 1500, no icons | 564.3 | 92.2 | 247.3 | 290.7 |
| **1550 (built)** | **558.3** | **91.6** | **249.8** | **291.5** |
| 1600 | 556.8 | 91.5 | 251.3 | 290.3 |
| 1800 | 555.3 | 91.5 | 253.5 | 289.8 |
| 2000 | 554.7 | 90.7 | 253.5 | 289.8 |

The smallest start page that keeps all JavaScript at 558 kB or less (by `size-limit`) is 1550. Result with `size-limit`: all JavaScript 557.81 kB, entry 91.36 kB, CSS 13.94 kB.
Checked on the built files: start page, today, inbox, contacts, calendar, reports, locations, team, usage and plan, the two developer pages and sign-in open with the same page errors as before the change
(three screens throw on the crude test answer in both builds); every JS and CSS file is in the service worker's precache list, and its only route is the navigation fallback.

What it costs, openly: the start page's real first load (all JavaScript it fetches, gzip) grows by about 7.4 kB (242.4 to 249.8), the team page by about 10 kB (224.5 to 234.4), the API usage page by 3 kB and the webhook page by 1.4 kB.
Only 2.2 kB of the 560 kB is left, so M12-25b (a new screen) needs room, and the next screen will not fit without a new way to make room.
A proposal for the owner, not built: check the real first load of the start page (and of the biggest screens) instead of the entry file and the sum of all files. That check would show what a person waits for; the sum of all files
mostly shows how many small files there are. It needs a change to the measuring, which this task does not make.

## M12-16 Usage per client, and deprecation notices
Status: done 2026-12-23 (Claude Code; branch `m12-16-usage-deprecation`; migration 000075; migration review and isolation audit passed) · Depends on: M12-01 · Migration: yes · Decisions: PADR-044, 022, 013
Steps: one small tenant table with counts per client, day and stable error code (`05d:684`: 412, 429 and 409 `request_in_progress` are
codes), plus all requests, idempotency replays and calls to deprecated parts, written in batches and not once per request; `GET /v1/service-clients/{id}/usage`; one table of
deprecated routes and fields that sets `Deprecation`, `Sunset` and `Link` and must match `deprecated: true` in the contract.
Tests: S = `test/client-usage-store.test.ts`, U = `test/client-usage.test.ts`, D = `test/http-deprecation.test.ts`, A1 =
`test/proofs/a1-m12-client-usage.test.ts`.
- [x] A client's calls appear in its own usage; another tenant's client answers 404; no path, id or query value is stored. (S "shows a
  client's own calls per day and code", "another tenant's client answers exactly like an unknown one"; A1)
- [x] Only codes from the contract's list are counted, so the table cannot grow without limit. (U "adds up per tenant"; S "the rows of a
  client and day have a limit")
- [x] Losing a counter write never fails or slows the request. (S "holds no call back and fails none", "a stop writes the last counts";
  U "a failed write is kept", "a write that hangs", "memory is bounded")
- [x] A route marked deprecated in a test sends all three headers in the RFC formats, with `Sunset` at least 12 months after
  `Deprecation`; a mark in only one of the two places fails a test. (D)
- [x] Counts are kept for 90 days and then purged. (S "the 90-day purge")
Reviewers: migration-reviewer, isolation-auditor.

Choices made while building:
- The code is read from the answer that goes out, not from the error handler: some routes send a 412, 403 or 301 problem without
  throwing it.
- Requests to the token endpoint are not counted: the caller types the client id there, so anyone could raise a client's numbers.
  A call to an address that is no route is not counted either: no token is checked there.
- We cannot see whether a client reads a deprecated answer field, so every successful answer of that route sends the headers and
  counts. A query or body field counts only when the call sent it.
- The list of codes is held in the code (`PROBLEMS`). The database checks only the shape, so a new code needs no migration.
- The counts are approximate, and the contract says so: a killed process loses about a minute; a connection that breaks at the commit
  can count twice. Each API process holds at most 10,000 client-days in memory; above that, or for counts older than yesterday that
  could not be written, they are dropped and the log says how many.
- M12-16-F1: `Link` needs a public address for the docs, which only the owner has. It is needed with the first deprecated part; today there is none.
- Counts are written in maintenance and suspension, never for an offboarding or deleted tenant. The purge runs in suspension and
  waits in maintenance. The counts are not exported (`not-exported.ts`, technical state); a deletion removes them.
- A write that waited too long (statement or lock timeout) ends that round, so a locked table costs one wait and not one per tenant;
  the tenant that waited goes last in the next round. (U "a write that waited too long")
- A daily purge that died is armed again a day later, not every hour, so its alert is not repeated each hour. One helper,
  `ranWithinADay`, now holds this for the usage counts, the feed (M12-10) and the raw messages (M12-21). (S "a run that died")

## M12-17 Stage 06 test list: map it and fill the gaps
Status: done 2026-12-23 with criterion 1 open (Claude Code; branch `m12-17-stage-06-tests`) · Depends on: M12-11, M12-16 · Migration: no · Decisions: PADR-013, 036, 043, 044, 019
Steps: a table in this task's entry with every item of `05d:683-685` and the test that proves it; write only the missing ones.
Expected to need work: credentials in a query string refused, 410 then 404 after erasure, every error code in the contract
raised by some test, unreadable fields left out and a filter on them refused.
- [ ] Every item has a named green test, or is "Left out" with its reason. (open: only row 21, which closes
  with the dashboards of M15, M12-17-F1: the coordinator's choice, owner item 25 not answered; row 19 is left out)
- [x] A token or key in the query string answers 400 and the value is in no log. (P "a token or key in the query string")
- [x] A token of tenant A reads nothing of tenant B on every list and detail route of the contract. (A1, 133 cases. A detail route: the same
  404 as an unknown id, or the 403 that A1's table of statuses names. An answer with ids: none of the other clinic, at any depth.
  An answer without ids: its values are compared in the file and case that A1's table `VALUES` names, not here)
- [x] A disabled client is refused at its next request, with a token that has not expired yet. (row 18)
Reviewers: isolation-auditor, independent-reviewer.

Tests: S = `test/stage-06-contract.test.ts`, A1 = `test/proofs/a1-m12-contract.test.ts` (both read their routes from
`api/openapi.yaml`, so a new route is covered or fails), P = `test/http-pipeline.test.ts`, I = `test/http-idempotency.test.ts`,
A5 = `test/proofs/a5-change-feed.test.ts`. "New" = written or tightened by this task.

| # | Point of the list | Test | State |
|---|---|---|---|
| 1 | Breaking-change check against the published version | CI job "OpenAPI lint and breaking-change check" (`.github/workflows/ci.yml`) | covered |
| 2 | Contract tests per endpoint | A1: every 200 of a GET fits its schema (a field the schema does not name passes unless it forbids others); P "the registry and the Problem.code x-extensible-enum list the same codes"; answers of writes: their own route files | new |
| 3 | Every stable error code is raised | P "every problem code is expected by some test" (sees the expectation, not the HTTP call). The last four: P "an unhandled error logs a code", `http-health` "readiness asked while the process stops", `inquiry-api` "(g) a retired stage", `operator-access` "a second approval while the first access is still live" | new |
| 4 | Cross-tenant 404 like an unknown id, with timing | `proofs/a1-api` "byte-identical 404s", "the timing of a cross-tenant 404"; `contact-api` "the median timing"; A1 on every detail route | covered |
| 5 | Merged: 301 on GET, 409 on writes, survivor untouched | S "merged: a read is a 301" (all Contact routes); `inquiry-api`, `task-api`, `deal-api`, `conversation-api`, `company-api`: the "merged Contact" cases for lists and new records | new |
| 6 | Erased: 410 in the ledger, then 404 | S "erased: a read and a write are a 410", for an administrator and for a caller who may only read; the "35-day" cases of `inquiry-api`, `task-api`, `deal-api`, `company-api` and "410 then 404" of `conversation-api` | new |
| 7 | Idempotency: replay, other body 422, at the same moment 409, a crash leaves no key, no automation | I "replays the stored response", "answers 422", "answers a concurrent duplicate 409", "leaves no key behind"; `proofs/a4-workflow` "a replayed API request" | covered |
| 8 | No `If-Match` 428, old version 412 | S "every write that declares If-Match"; three routes in their own files | new |
| 9 | Merge Patch cannot remove members of a collection | S "cannot remove the phones and e-mails" (answers 200, takes the name, ignores the unknown property) | new |
| 10 | Actions are idempotent | S "every write that declares the key is refused without it" and "every write that is not a search" (the replay itself is one helper: row 7) | new |
| 11 | Unreadable fields left out, not null | S "every route that answers custom fields" (Contact, Company, Inquiry, Deal: detail and lists); `contact-api` "a hidden custom field", `company-api` "custom fields: written and read by key", `reports-drilldown-api` "omits a custom field" | new |
| 12 | A filter on an unreadable field is 403 | `inquiry-api` "filters by one dropdown field", `contact-search-api`, `saved-views-api` | covered |
| 13 | Feed: slow transaction, restore and migration entries, no personal data, old cursor 410 | A5 "a slow transaction", "restore- and migration-origin entries", "entries carry no personal data", "M1-17: an expired cursor" | covered |
| 14 | Webhook signature against the published examples | `webhook-signature` "reproduces the published v2a example", "v1 example", "is verified by standardwebhooks, both schemes, both keys" | covered |
| 15 | Webhook key rotation overlap on a real endpoint | `test/webhook-delivery.test.ts` "during a rotation with the old and the new key" (M12-13) | covered |
| 16 | A repeated `webhook-id` is ignored by the reference receiver | `api-samples` "receiver.mjs takes a signed change once"; `m12-exit-partner` step 4 (M12-18, M12-20) | covered |
| 17 | A token of tenant A never reads tenant B | A1 | new |
| 18 | A disabled client is refused at its next request | `http-service-client-lifecycle` "a token minted before is refused at its next request" | covered |
| 19 | A third-party grant never exceeds the approving admin | Left out: no third-party grants at launch (see "Left out") | left out |
| 20 | Credentials in the query string are refused | P "a token or key in the query string is a 400 under each known name" (a fixed list of names, compared by their letters) and "no parameter of the contract has the name of a credential" | new |
| 21 | The observability line of the list (05d:684) | Counts per client, codes and deprecated use: M12-16, done. Feed lag, webhook health and alarms: M12-13 to M12-15 and the dashboards of M15 | open |

Found and fixed here:
- Low: after the 35 days an erased Contact still answered 410 on its tags (read and write), its retention hold (place and release)
  and as a side of a new merge, so those routes kept saying "this was a real person". All use the one rule now (`inactiveProblem`).
- Low: `/%761/...` reaches a v1 route but skipped the query check, and `key`, `x-api-key`, `refresh_token`, `auth`, `sig` and others
  were not refused. Such a value never signed anyone in.
- Medium (review): a caller who may see but not change Contacts got 403 for a Contact erased long ago and 404 for an unknown one
  (`PATCH` of the Contact, contact time, new merge). The erased state is now checked before the permission. Every other write that
  names a Contact already did so.
- Low (review): a merge request still named an erased side after the 35 days. It is 404 now, and the change feed leaves it out.
- `PUT /v1/contacts/{id}/contact-time` answers 410 but the contract did not say so. Added.

Where the list does not fit the code (left as it is):
- (Owner item 26, open.) `PATCH /v1/bookings/{id}/attendees/{attendeeId}` has no `If-Match`, so no 428 or 412: linking the new
  seat replaces a reason `patient` or `clinic` that somebody else has just recorded, without a warning.
- `GET /v1/reports/breakdown/inquiries` on an unreadable field answers 200 with `omitted: true`, not 403.

Tests that broke on a busy machine (what they prove is unchanged):
- Two older ones now wait with a deadline: `moved-out` (its hours went on after a timeout and moved
  the clock of the next test), `proofs/a1-m2-coverage` (feed numbers).
- `proofs/a3-work-queue`, slow pool against fast pool: the slow pool now stays full until the test opens a gate, and all 20 sends
  must be done while it is full. With both kinds in one pool the test fails (0 of 20 sends). The timeout and retry of a slow
  receiver is its own small case. Five runs in a row pass.
- Last full `npm run ci` (2026-12-23, machine load far above its cores): the test gate was red with 11 of 6,398 tests in three
  files, all "timed out in 30000ms": `unite-sync`, `proofs/a1-tenant-isolation`, `proofs/a10-webhook-limits`. Each file passes
  alone. The other 11 gates passed.

## M12-18 API docs: reference, style guide, partner guides, changelog
Status: done 2026-12-23 (Claude Code; branch `m12-18-api-docs-2`) · Depends on: M12-14, M12-17 · Migration: no · Decisions: PADR-013, 043, 050, 092
Steps: `docs/api/`: getting started (client, key, token), style guide (R-011 RFCs), syncing with the feed (first load, resume,
410 and full resync, erased and merged), receiving webhooks (verify `v2a` and `v1`, 5 minutes, repeats, order by `version`,
missed ones come from the feed), using it from an integration platform (generic, no names), limits, versions and deprecation,
`CHANGELOG.md`; an npm script that builds a static reference from `api/openapi.yaml` with the Redocly tool already used.
- [x] The build works offline and the page makes no third-party request.
  (`test/api-docs.test.ts`: "is built without a network", "makes no request")
- [x] The code samples in the guides are the files the tests run, not copies.
  (`test/api-docs.test.ts`: "a guide holds no code of its own"; `test/api-samples.test.ts` runs them on the real API and real webhooks)
- [x] A test fails when the contract changes without a changelog line.
  (`test/api-docs.test.ts`: "the changelog rule")
- [x] Internal and operator routes are not in the published reference, or are marked as staff routes.
  (`test/api-docs.test.ts`: "what is published"; `test/api-docs-routes.test.ts`: a client calls every published route)
- [x] No real clinic, person, address or key in any example.
  (`test/api-docs.test.ts`: "only reserved addresses, numbers and e-mails, and no private key")
Commands: `npm run api:docs` writes `dist/api-docs/index.html` (one file, no script). After a change of the contract: add a point to
`docs/api/CHANGELOG.md` that names each changed route or schema in backticks, run `npm run api:changelog`, commit both. A change
of wording only needs neither.
Choices: what is published is one list of tags in `tools/api-docs/surface.ts`; the nine staff routes for service clients are shown and
marked, because a partner must know them. The samples are in `docs/api/samples/`, not under `test/support/` as owner decision 13
says: a partner reads and copies them there, and M12-20 uses the same files (`test/support/partner-samples.ts`).
Open for the owner: the public address of the documentation and of the API. The placeholder `https://api.example.com` is in one
place, `docs/api/README.md`; the build reads it from there.
After two rounds of independent review (2026-12-23; the last commits, which moved and hardened the tool, were not reviewed again): every guide with a read loop says when to delete a copy, and that 404, 410 and 301 are answers;
the runbook no longer names a screen that does not exist, and `register-client.mjs` registers a client as the signed-in administrator
(tested against a real sandbox). It is our own tool in `tools/ops/`, not a sample: no partner text asks for a sign-in code, a cookie or a
second factor, and a test holds that. The changelog rule refuses a missing snapshot, a reworded old point and a snapshot written by hand;
the texts say that `WebhookEndpoint.keys` is empty for a disabled client (its schema still says at least one key: owner item 6); the sample client signs with all three kinds of keys; the build checks the page before it writes it.
The comparison of the changelog with `origin/main` is skipped until this task is merged, because main has no snapshot yet; it works from
the next branch on. The snapshot holds the operations, the schemas, the server addresses and the ways to sign in.
**Found, open:** no role a clinic can give to a client holds `changes.view` or `webhooks.manage`, and no route or screen makes a role. So
a partner at a real clinic or sandbox could not use the change feed or webhooks: solved by the ready role of M12-25.
**Found, older than this task (repaired in M12-27):** `shared` of a phone or e-mail also counts held Contacts and Contacts
outside the caller's Locations (`listContactPoints` in `src/modules/contact/commands.ts`, and the list version of it).
Reviewers: independent-reviewer.

## M12-19 Sandbox tenant per partner
Status: done 2026-12-23, its last criterion (webhooks) closed in M12-13 (Claude Code; branch `m12-19-sandbox-tenants`; migration 000078; migration review, isolation audit and UI review passed) · Depends on: M12-07 · Migration: yes · Decisions: PADR-044, 060, 021, 022
Steps: `kind` (`standard` or `sandbox`, default `standard`) on `platform.tenant`, set only when the tenant is made and by nobody
later; `npm run ops:create-sandbox` through the same provisioning command; a made-up data set built with the modules' own
commands (not `tools/dev/seed.ts`, which is for local databases); reset as in owner decision 14, in a runbook; one check, which
reads `kind` in the tenant's own transaction and never as the dispatcher, that refuses Unite, WhatsApp and Meta connections and real sends; no billing notices; the mark is shown to its admins (an added
field, checked against the breaking-change gate).
- [x] The sandbox command works with the rule of M12-08: it inserts the tenant in state `provisioning` (moved here from M12-08).
  (`test/ops-create-sandbox.test.ts`: "a dry run writes nothing; the run makes it whole"; the insert guard is unchanged)
- [x] Running the command twice makes one sandbox. A `standard` tenant can never become a sandbox or the other way round.
  (same file: "a dry run ... a repeat changes nothing", "two runs at once make one sandbox"; `test/sandbox-outside.test.ts`: "never lets the
  kind change, in either direction, for any role")
- [x] An assertion for a client of tenant A never yields a token for tenant B, even with the same public key in both. A
  sandbox client's token gives 404 for every production record, and the other way round.
  (`test/sandbox-credentials.test.ts`: the first two tests)
- [x] Every connect route and every send path refuses in a sandbox, with no outside call. Webhooks do work.
  Refusals proven: `test/sandbox-connect-api.test.ts`, `test/sandbox-outside.test.ts`. "Webhooks do work":
  `test/webhook-delivery-safety.test.ts` ("a sandbox gets its webhooks like a clinic", M12-13).
- [x] Reset: a new sandbox works at once, the old one's clients are refused from the freeze on, and its normal wait applies.
  (`test/sandbox-credentials.test.ts`: "a reset"; the wait: offboarding is unchanged and does not know the kind)
- [x] All names, numbers and addresses are from reserved or made-up ranges. (`test/sandbox-data.test.ts`)
- [x] A sandbox cannot be the source or target of a move with a `standard` tenant. (`test/ops-create-sandbox.test.ts`: "a move, on either side")
Note for M12-13: a sandbox sends webhooks like a clinic. Send with `createWebhookEgress(...).post` (`src/platform/egress`), which
does not look at the kind, and do NOT use `requireOutside` or `outsideKind` (`src/platform/tenancy/outside.ts`): they would drop the
delivery. If the code must know the kind, use `tenantKindIn(tx)` from that file. M12-13 adds the test "a sandbox (`makeSandbox` in
`test/support/db.ts`) gets its webhook delivered", which closes the open part above.
From the reviews (2026-12-23): the database also refuses the two connection REQUESTS, because the worker calls the provider before it
writes the connection; both request kinds (`messaging.connection_request`, `leadads.page_request`) are wrapped in `outsideKind`. The audit
row of the command holds the ticket and the operator, nothing about the partner's admin: a repeat finds the address through the sign-in lookup.
Open question for the owner: may a partner put anything but made-up data into a sandbox? Recommended, NOT answered: no; the partner
confirms "made-up data only" before the sandbox is made (`docs/runbooks/partner-sandbox.md` section 2). Part of the same question: a hosted
form works in a sandbox, so a published one would collect real people's details. Today the partner is only told not to publish one;
should the product refuse to publish a form in a sandbox? Recommended, NOT answered: yes, as a small later task.
Screens touched: the shell of every signed-in page (`app-shell.tsx`), one notice `SandboxBanner` with one string, `states.sandbox.description`.
Reviewers: migration-reviewer, isolation-auditor, ui-reviewer.

## M12-26 Two runs of ops:create-sandbox at once: the second address is refused
Status: done 2026-12-23 (Claude Code; branch `m12-26-sandbox-two-at-once`; the change was read by the coordinator session, which did not write it) · Depends on: M12-19 · Migration: no · Decisions: PADR-044, 060
Found on `main` twice on 2026-12-23 (GitHub runs 51277635728 and 51296721241): the test "two runs at once for two addresses: one admin, and the other run is refused" ended with codes `[0, 0]` instead of `[0, 2]`.
**The cause (not a weak test):** `createSandbox` (`src/app/sandbox.ts`) compares the run's address with the sandbox's admin early (`sandboxState`), when the first run may not have made its admin yet. After the lock that every run takes before it writes, it read "does this sandbox have an admin" and, if yes, used that admin **without comparing the address again**. When the slower run's address was the second one and the first run's admin was already in place, the second run reported "Done" for an address that was never added. There were not two admins: one Membership, the first address; the second run only did the idempotent finishing steps with that Membership. A sandbox with one admin and a run that said "Done" to somebody who cannot sign in. It needs the slower run to read the admin after the faster one finished its role, which is why it showed only now and then.
**The repair:** an admin found after the lock is accepted only when `sandboxState` (which compares the address with the admin's) agrees; otherwise the run stops with `other_address` (exit 2, "that sandbox has another admin: give that e-mail address, or add the person on the Team screen"). The same address twice is unchanged. No lock, limit or retry was added: the lock the run already takes and the lock of `joinFirstAdmin` stay.
`ops:create-tenant` has no such window: every run makes a new tenant id, and `--resume` goes through `joinFirstAdmin`, which refuses when an admin already exists (`already_finished`) or other staff exist (`tenant_in_use`) and never reuses an admin it did not check.
- [x] The failing case happens every time, without waiting: `test/ops-create-sandbox.test.ts` "a run that finds another address as admin after its check is refused…" holds the lock of the write open, lets the second run pass its check and block on it, adds the first address as admin, then lets go. Before the repair it failed every time ("done"); after it the second run is refused (`other_address`), no second person exists, and the first address finishes the sandbox.
- [x] The test that failed on GitHub passes (5 repeated runs, 5 passed), and the whole file passes (8 of 8).
Reviewers: none required by the changed files (`tools/orchestrate/run.ts reviewers`); the coordinator session read the code and the test.

## M12-20 Exit: partner end to end, proofs, close and release
Status: done 2026-12-24 (Claude Code; the partner test on branch `m12-20a-partner-end-to-end`, the close on `m12-20-close`; independent review of the milestone, `1ed400fd`: first not ready, then ready to close, no high or medium finding open) · Depends on: M12-02d, M12-02e, M12-02f, M12-06b, M12-15, M12-18, M12-19, M12-21, M12-25, M12-25b · Migration: no
Steps: one end-to-end test on the real API and worker with the reference partner client; proof re-runs; close note
`docs/status/M12-CLOSE.md`; `PROOFS.md`, `STAGE17.md`, `PROJECT_STATUS.md`; independent milestone review; one full browser
run (`gh workflow run ci.yml --ref main`); release `release/M12`. M12-08 and M12-09 do not hold the close if the owner's yes is
still missing: they move to M13 by name.
- [x] In a sandbox: the partner gets a token, loads everything, follows the feed, misses webhooks for a while, catches up from
  the feed, handles an update, a merge and an erasure, and ends with the same data as the API. (`test/m12-exit-partner.test.ts`, steps 2 and 3; four record types: the role opens no Deals and no tasks)
- [x] It verifies every webhook with the published example values and during a key rotation, and drops a repeat and an old one. (Steps 2, 4 and 5; the example values in `test/api-samples.test.ts` and `test/webhook-signature.test.ts`)
- [x] After an expired cursor it does a full resync and is equal again. (Step 7)
- [x] The same partner key gets nothing from a second tenant. (Step 6; `test/sandbox-credentials.test.ts`)
- [x] A3 and A5 re-run by proof-runner; labels say only what the tests prove. Restore, move and deletion re-run with reminders;
  the move uses an export made after the source was frozen (M12-02d). (No red run on `1ed400fd`; `docs/status/PROOFS.md`, "M12 exit")
- [x] The full run on GitHub green on the final code (was "`npm run ci` green"; owner, 2026-12-24: the full run is GitHub's); independent review with no open high or medium finding; the browser run green or its failures named as
  not touched by M12. (Same code, #298: run 51505916166, every check green. Browser: 51497058135, four of four parts. The last full run (all checks, browser tests, secret scan of every branch) is made by hand on this close commit; its number stands in the text of the tag `release/M12`. Without a green one there is no tag.)
Note from M12-18: leave `shared` of phones and e-mails out of the comparison "the same data as the API": it can change through
another Contact, and the feed has no entry for that.
Note from M12-17: the reference receiver must ignore a repeated `webhook-id`, with a test (Stage 06 list, row 16).
First part (2026-12-23, Claude Code, branch `m12-20a-partner-end-to-end`): **only the end-to-end partner test**, `test/m12-exit-partner.test.ts`,
the first four boxes in one story; its header says what is moved by hand and what is proven elsewhere. The published example values are checked in
`test/api-samples.test.ts`. It found that a copy could keep a
patient's old name in a conversation: `sync.mjs` no longer saves `contact_display_name` and `referral_headline`, and the guide and the contract say why.
**The coordinator chose this repair of the texts and the sample, not the owner.** Changing the product instead has two ways: a feed entry for
the conversations of a Contact that gets another name, or no name for service clients. Both are open, item 9 of "Needs the owner's yes".
**Second part (2026-12-24, branch `m12-20-close`, documents only).** The close note is `docs/status/M12-CLOSE.md`; its section 4 lists every follow-up with its date, because `run.ts milestone` does not see ids that end in `-F1`.
- **The API of M12 against `release/M11`:** eleven changes the check calls breaking, all of them added answer fields or one added answer value, and exactly the eleven lines M12 added to `api/oasdiff-ignore.txt`. No route, field or value was taken away.
- **Browser run:** all four parts green on `0dbc5d93` (GitHub run 51497058135). `apps/web`, `package.json`, `package-lock.json` and `.github/workflows/ci.yml` are the same in `main` `2a941e7d`.
- **Upgrade from `release/M11`:** green in all eleven steps, to `35c10f55` (schema 82, the same code as `1ed400fd`), made-up data, 106 clinics, 1.65 million rows. All 144 tables equal; 61 of them were empty, so nothing is shown for them. The Mac was busy, so times are only a hint. Never tried on AWS.
- **Repeated proof runs** on `1ed400fd`: no red run. A3 and A5 5 of 5, slow receiver and full pool 2 of 2, partner test 4 of 4, reminders with the export of a move 3 of 3; every restore, move and offboarding file with the reminders once (351 tests); A1, A4, A9 and A10 once (828 tests).
- **Independent review:** first NOT READY because of one medium finding (M1, the erasure key is missing). Checked again and withdrawn: without the key an erasure of a person with an own number or e-mail is refused (`src/platform/retention/index.ts:675`, `test/retention.test.ts:164`). Last verdict for `1ed400fd`: ready to close once #298, the repeated proofs and the last full run are green. No high or medium finding open. #298 and the proofs are green.
- **Secret scan:** a run started by hand reads every branch and found two false alarms, both in commits on old task branches only. They are named with a reason in `.gitleaksignore`.
- **`prod` and the tag follow the green last run, not this merge.** Not proven by M12: a real partner, live Unite, Meta or WhatsApp, a receiver on the internet, anything on AWS.
**Follow-up M12-20-F1** (to do; proposed date: before the first upgrade of a system in use): the operator is told when migrations of the release are missing, with a log line and an alarm and without a refusal, because old and new copies run side by side.
M12 itself refuses to start below schema 82; a later release can accept an older schema again and would say nothing. Until then: step B7 of `docs/runbooks/deploy-release.md`.
**Follow-up M12-20-F2** Status: built 2026-12-26 (Claude Code; branch `m12-29-f2-roles-on-rds`; no migration; no contract change). Production starts neither the API nor the worker without `CRM_ERASURE_FINGERPRINT_KEY`.
- The API: `assertApiProductionConfig` refuses a missing or blank key, beside the identity keys. The worker: `assertWorkerProductionConfig` (`src/platform/config/index.ts`), called first thing in `src/app/worker.ts`. One line that names the setting, never a value. Development and tests start without the key as before; the two warnings in the worker (`inbound.erasure_check_disabled`, `unite.erasure_check_disabled`) are now seen there only.
- Gap (1): `src/app/message-erasure.ts` refuses the erasure of a WhatsApp sender known only by a user id when there is no key, before it changes anything (the whole erasure is rolled back). Before, such a person was left out of the erased list and could come back unseen.
- Gap (2): a refused erasure answers 500 `internal_error` with `detail: fingerprint_key_missing` (`ErasureRefusedWithoutKey`, `src/platform/retention/index.ts`), and the API logs `http.unhandled_error` with `reason_code: fingerprint_key_missing`, so the alarm of the runbook finds it. No new Problem code: `detail` is already in the contract.
- [x] The API and the worker refuse production without the key, with no value in the message; the real worker program stops at once. Development and tests go on. (`test/erasure-key-production.test.ts`)
- [x] Without the key, an erasure of a person with an own number, and of a sender known only by a user id, answers 500 naming `fingerprint_key_missing`, in the answer and the log; nothing is erased. With a key the same erasure goes through and the sender is remembered. (same file)
- Rights audit M3 (2026-12-26, changed after its re-check): a wrong or changed key said nothing. A wrong key can only come with new settings, so with a start: the API and the worker check the key at their start **per erasure** (`erasureKeyStartCheck`, `src/app/erasure-key-check.ts`, with `erasureKeyFitCounts` in `src/platform/retention/index.ts`): the businesses in a fixed order, the newest 20 erasures of each configured key version, at most 50 businesses with erasures, within 10 seconds. One erasure that fits, anywhere, proves the key: start. In production they **refuse to start only when at least 3 erasures were checked and not one fits** (the message names the setting, never a value); the rolling deployment keeps the old copies. Fewer than 3 that do not fit, a damaged or moved-in erasure beside good ones, or erasures of a key version that is not configured: start, and alarm with the count (`retention.erasure_key_unfit`, `reason_code` `fingerprint_key_wrong` or `fingerprint_key_missing`, `count`). A business that cannot be read is skipped with a warning; after the time limit nothing more runs and the start says so. No erasures: quiet. An erasure from before M12-04 has no check row and counts as not fitting (none exists in production). The worker checks every business again every hour, an alarm only. (`test/erasure-key-check.test.ts`; the hourly code in `test/worker-hourly.test.ts`.)
  **Decided (coordinator, 2026-12-26): no hold of the intake** while a key does not fit one business: it would stop all new leads and messages of that business. The intake (Unite, WhatsApp, forms, Meta, webhooks) still takes "no match" as "never erased" there; the alarm is the answer.
- Fixture upkeep: the complete production settings in `src/platform/config/api-production.test.ts`, `test/config-service-token-production.test.ts` and `test/config-invite-production.test.ts` now carry a made-up erasure key.
**Follow-up M12-20-F3** (owner item 24; due before the second release that is deployed): the upgrade gate looks for the right tags.
**Follow-up M12-20-F4** (done 2026-12-26 with M15-C3: the files end after 30 days, `test/export-files-end.test.ts`; privacy): the files of an export get an end date. Today an export that is done keeps its files until the clinic is deleted, and an erasure does not touch them, so a file made before an erasure still holds the erased person and can still be downloaded (`src/platform/http/routes/exports.ts`).
To build: the files go after a fixed number of days, at most the 35 days of the erasure lag (PADR-058 C), with a test that an old one answers 404; the export of a clinic that is being deleted stays until the deletion. Exports answer 503 in production until that store exists, so nothing is stored today.
Reviewers: independent-reviewer, proof-runner.

## M12-25 A ready role for partner programs
Status: done 2026-12-23 (Claude Code; branch `m12-25-partner-role-and-client-screen-2`; no migration; isolation audit and its re-check passed) · Depends on: M12-11, M12-13, M12-18 · Migration: no · Decisions: PADR-040, 043, 044, 092, 096, 099
Added by the coordinator on 2026-12-23, after the review of M12-18, and split the same day: this task is the backend, the screen is M12-25b.
**Every choice below marked (C) is the coordinator's, not an owner's answer.**
What it is: the role template "Partner program" with `changes.view`, `webhooks.manage`, `contacts.view`, `companies.view`, `inquiries.view` and
`conversations.view`. `webhooks.manage` is allowed for a client by PADR-043 ("a client with the subscription permission") and PADR-044, and the owner's
list of 2026-12-21 (`CLIENT_FORBIDDEN_PERMISSIONS`) does not name it; a client reaches its own endpoints only.
Tests: P = `test/partner-role.test.ts` (real API and worker, no direct database write for the client), G = `test/service-client-grants.test.ts`,
T = `test/role-templates.test.ts`, A = `test/clinic-admin-roles.test.ts`, R = `test/restore-full.test.ts`.
- [x] A client registered the ordinary way with this role reads the feed and the records, makes its own webhook endpoint and gets a signed
  delivery. It cannot change a record, and another clinic's records answer like unknown ones. (P "for the whole clinic")
- [x] For one Location it sees that Location's records and all Companies, in the feed and in webhooks. It cannot add an endpoint: staff do. (P "for one Location")
- [x] (C) It opens no Deals and no tasks, because a Deal shows its amount and lost reason and a task its title and note to everybody with the view
  right: 403, no feed entry, no webhook, not even a count. (P "nothing of Deals and tasks")
- [x] It holds no right a client may never have, no protected field, money, export or report, and no right to change anything but its own
  webhooks. (T '"Partner program" holds nothing a client may never have')
- [x] (C) A service client is not given a field-visibility permission (sensitive, health, clinical): such a role is refused for a client, and the
  switch is refused for a role a client holds, also at the same moment. 403, audited; taking the role away always works. (G, three tests)
- [x] (C) The role is not given to a person: 403, audited. Taking it away works. (A "a Tenant admin cannot give a person")
- [x] A new clinic and a new sandbox have it; the operator backfill gives it to older ones once and leaves a role of the same name alone, reported as
  different. A move keeps the target's own role; a restore leaves a person without it and lists the assignment for review. (T, R,
  `test/ops-create-sandbox.test.ts`, `test/ops-backfill-role-templates.test.ts`)
- [x] The partner guides and the runbook name the role and its limits. (`test/ops-register-client.test.ts` registers a client with it)
**Found and closed on the way:** a client could see in its webhook history, and in the number that waits, how many changes there were of record types it may
not view. It now sees a delivery that was never sent only when it may view that type, and none that was dropped because it may not read the
record. Staff see all. (P "nothing of Deals and tasks"; `test/webhook-history.test.ts` "a client is not shown a delivery dropped")
**Known limits:**
- The role is known by its NAME (`forPrograms` on the template in code). Renamed in the database by hand, it is not known any more; a clinic's own
  role of that name counts as one. No route creates or renames a role today. **M12-25-F1: whoever builds such a route needs a sure mark first: a column on
  `iam.role`, so a migration.**
- A role that is refused for a person is refused also when the person already holds it and is given another role in the same change: take it away first.
- A client that got a role with a field-visibility permission before this task keeps it until somebody takes the role away.
- The numbers and empty pages of the feed let a client estimate how many changes the clinic has in all, without type or record.
After the release: one operator run for older clinics (`docs/runbooks/partner-sandbox.md` section 6).
For the owner (recommended, NOT answered): (1) Deals and tasks for partners later: first give the amount, currency, product and lost reason of a Deal, and
the title and note of a task, rights of their own, then add the two view rights to the role. (2) Put the three field-visibility permissions on the list of what a
client may never hold (`CLIENT_FORBIDDEN_PERMISSIONS`); today roles.ts refuses them without that list. Recommended: yes.
M12-25-F2, two points. Proposal, not built: leave the three field-visibility permissions out of a service client's rights when they are read (`loadGrants` in
`src/platform/policy/grants.ts`), so that a client with an older role loses them too, whatever way it got them.
Follow-up, not built: a share per client of the plan's number of webhook endpoints, because one client can use them all.
Reviewers: isolation-auditor.

## M12-25b Service clients in the settings: the list, the panel and the actions that remove access
Status: done 2026-12-23 in a smaller cut (Claude Code; branch `m12-25b-api-clients-screen`; ui-reviewer: ready; isolation-auditor: safe to merge; both at 71ee5b7e). **The registering form is NOT done** (see M12-25c) · Depends on: M12-15 and its bundle result, M12-25 · Migration: no · Decisions: PADR-044, 092, 096, 070
Split from M12-25 by the coordinator on 2026-12-23. **Needed before the first real partner.** Registering, a new key and a role are given with
`tools/ops/register-client.mjs` (below); the screen keeps what is urgent when a key leaks.
**What the cut is (coordinator's decision of 2026-12-23, because only 2.29 kB of the 560 kB was left and the full form cost 4.68 kB):** the page "API clients" (the old "API usage", same address) lists the clients with their state; the client's page has a panel with its id, key thumbprint and roles, "No role yet" when it has none, **"Stop the old key now"** and **"Disable"**, each with its question. Team and invite never offer the program role. `GET /v1/roles` marks each role `for_programs` and `client_allowed`. One short sentence on the page says that we register a client, give it a new key or a role with the administrator.
- [ ] ~~An administrator registers a client with a public key on the screen; a private key is refused before it is sent~~ **not done: its own entry, M12-25c.** What exists: the operator program registers it, refuses a private key before sending, and `test/ops-register-client.test.ts` proves it.
- [ ] ~~The role can be given for the whole clinic or for single Locations on the screen; what it allows is shown first~~ **not done: M12-25c.** What exists: the operator program (`ACTION=change-role`) gives one role for the whole clinic, also to a client that has none; the two role marks (`test/role-marks-client-register.test.ts`) are what M12-25c needs.
- [x] Ending the old key and disabling work on the screen, each with its question and If-Match (browser "stopping the old key and disabling…", keyboard path).
- [ ] ~~Changing the key on the screen~~ **not done: M12-25c.** What exists: the operator program gives a new key (`ACTION=new-key`; test "a new key and a new role…").
- [x] Without `service_clients.manage` the page shows no data and no button works; another clinic's client answers 404. (browser "without the right…"; the 404 is the existing route's, `test/service-client-grants.test.ts`; the operator program: "a signed-in person without the right…")
- [x] No key material in page titles, addresses, browser storage or logs; all JS within the limit. (the screen never takes a key; all JS **559.51 kB** of 560 kB, measured 2026-12-23)
- [x] The guide (`docs/api/getting-started.md` sections 3 and 5) and `docs/runbooks/partner-sandbox.md` sections 3 to 5 say who registers, changes a key and gives a role, and how.
- [x] (added) A client left without a role (the second call failed) shows "No role yet" and has no access (backend `test/role-marks-client-register.test.ts`; browser "a client with no role…"); the operator program gives it a role (test "a new key and a new role…", the last step).
- [x] (added) Team and the invite form never offer the role made for programs, except to a person who holds it already (so it can be taken off). (unit `personRoles`; browser "the Team invite offers…", "a person who already holds the program role…")
Reviewers: ui-reviewer, isolation-auditor.

Choices made while building:
- Two marks on every role of `GET /v1/roles`: `for_programs` and `client_allowed`, computed by `roleMarks` in `src/platform/policy/roles.ts` from the same rules the grant routes use. Additive, no migration; the partner changelog has the line and `api/published-surface.json` is renewed.
- `api/oasdiff-ignore.txt` has four new lines for these two answer fields (`GET /v1/roles`, `POST /v1/roles/{id}/field-visibility`): the check calls
  every new answer field breaking. Nothing that existed changes; the owner was not asked separately.
- **A client with only one key:** "Stop the old key now" is offered only while an old key still works. It never touches the current key, so an administrator can never lock a client out with it. With one key the page says so.
- **The operator program** (`tools/ops/register-client.mjs`), three jobs chosen with `ACTION`: register (as before), `new-key` (`POST .../rotate-key` with If-Match; the old key works 24 hours more) and `change-role` (`PUT .../grants`, one role; a client limited to Locations keeps that: `LOCATION=` or `WIDEN=yes` is required, the grants are read again before the change). Same sign-in, second factor, audit rows and rules as the screen's calls; no new route, right or SQL; the client keeps its id and its webhooks.

Follow-up **M12-25b-F1, wording and dates** (from the review of M12-25b, not built): (1) `when` in `webhooks-words.ts` (the older helper) puts a date in the language's own digits and script inside an English sentence, so a sentence such as "The old key still works until …" reads badly on a right-to-left screen; it comes right when the sentences are translated or the helper isolates the date. (2) "together with your administrator" in the panel and list texts should say more plainly who does what. (3) A role the person holds already (the program role) is offered again in that person's other role rows; harmless, the API refuses a wrong save, but untidy.

## M12-25c Register a service client, give a key and a role on the screen
Status: done 2026-12-23 (ui review: ready; Claude Code; branch `m12-25c-register-on-screen`); follow-up of M12-25b · Depends on: M12-25b · Migration: no · Decisions: PADR-044, 092, 096, 070
**Owner's decision of 2026-12-23: "Yes, raise the JavaScript limit to 570 kB."** Only the all-JavaScript value in `apps/web/package.json` changed (560 to 570 kB); the entry limit (170 kB) and the way of measuring did not. **Measured: all JavaScript 566.64 kB of 570 kB, entry chunk 91.52 kB** (559.51 kB before this task, so the task costs 7.13 kB).
Built: the register sheet from the branch `m12-25b-full-form` (name, purpose, the partner's public key pasted, a role and where it applies; the pasted-key check that refuses a private key and clears the field before anything is sent; "No role yet" with "Give the role again" when the second call fails), put on top of the merged M12-25b screen (its review fixes stay). New: **"New key"** (the partner's new public key; says first that the new key works at once, that the old key works 24 more hours and that the client keeps its id, roles and webhooks; the sheet hides while an old key still overlaps, as the API refuses a second change then) and **"Give role" / "Change roles"** (several roles, a place each, in the Team screen's rows; the complete set is sent, and the sheet says so, says what the roles allow, says when the set gives more than the client has now, and that you can give or take away only what you hold yourself). Each sheet needs a second factor verified in the last 10 minutes and offers the way to verify in a new tab, so what was typed is kept. The panel's texts no longer send the reader to the platform operator. Follow-up M12-25b-F1: dates in sentences are isolated for right-to-left screens (`isolate`), and the wording about who does what is plain. Not done from F1 (3): a role the person holds already is still offered in their other rows. No contract, migration or `tools/checks` change; the guide and the runbook name the screen as the normal way.
- [x] An administrator registers a client with a public key and sees its client id; a private key in any form is refused before it is sent and the field is cleared. (browser tests 1, 2 and 5, unit `checkKey`)
- [x] The role is given for the whole clinic or single Locations, and what it allows is shown first; "New key" and "Change roles" work with their warnings. (browser tests 1 to 5)
- [x] All JS stays within the bundle limit (the owner raised it to 570 kB on 2026-12-23; 566.64 kB).
Fix round after the UI review (2026-12-23): B1 a pasted private key is found in every form (any `BEGIN ... PRIVATE KEY` label, OpenSSH, PuTTY, private members at any depth and in lists, text that is not valid JSON, a private key beside a public one), the field is cleared and only the public members of the key type are sent; a public key in PEM form gets its own text. S1 "Change roles" opens after a fresh read, reads again right before saving and sends nothing when the roles are not what the rows started from ("Someone changed this client's roles. These are the current ones."). **Small gap left on purpose:** between that last read and the save another administrator can still change the roles, because `PUT .../grants` replaces the complete set and has no version. **Backend follow-up (not done): an ETag and `If-Match` on the roles of a client.** S2 words for `admin_role`, `client_disabled`, `same_key` come through as field errors. S3 a client registered while roles could not be read says it has no role yet and can do nothing; only a 403 on the roles means "you cannot give a role", any other error shows a retry and registers nothing; after an answer that never came the fields are locked so a retry is the same request and the sheet says to look at the list first. S4 the disable text and `getting-started.md` no longer send people to the operator. Polish: same words for role and place in both sheets, no default place, "Register a key" for an active client without a key, the "not allowed to give rights" text only on a change of roles. Lock is a stub in the shell today (an empty handler: owner item 14, hide it until lock-and-switch exists); sign-out, tenant switch and an ended session empty the pasted key text. Round two of the review: more spellings of a private-key block (spaces, SSH2, an END line alone), only the required public members of a fixed size are sent (no `kid`, `alg`, `use`), no crash on absurd nesting, the "roles changed meanwhile" note is read out at once, the locked fields are read-only and say so, and a backend test shows that an active client without a key gets its first key from the API. Round three: the register fields are unlocked only by a clear answer (never at the start of a retry) and are read-only while a request is out; a private member name in single quotes or bare is private; an RSA key outside 2048 to 8192 bits has its own words, and a modulus written with a leading zero byte (1367 characters) is accepted; the backend test also checks the `forbidden` code and that the row and the audit rows stay unchanged.
Tests: unit `clients-rules.test.ts` (27); `tests/settings-clients.spec.ts` (10 browser tests, the most the screen may have; run once alone for this file: 10 passed, the suite waits for the milestone close).
**Follow-up M12-25c-F1** (to do, no date): the roles of a client get a version (`ETag` and `If-Match` on `PUT .../grants`). The screen reads them again right before it saves; a small gap stays until then.
Reviewers: ui-reviewer.

## M12-21 Erasing a person also clears raw and queued WhatsApp messages
Status: done 2026-12-23 (Claude Code; PR #251) · Depends on: M12-01 · Migration: yes · Decisions: PADR-012, 029, 042
Built early (lane C, first); numbered last because it was found in the plan review. Facts checked in the code on 2026-12-22:
`gallabox-webhook.ts` stores the whole webhook body (number, name, text) in `inbound.inbox`; no code deletes or changes that row and no
role may; the erasure clears `whatsapp_consent`, `whatsapp_conversation` and message bodies only. `inbound.message_outbox` holds number
and text of a message not yet sent; the erasure does not reach it (written down in `send-ports.ts`), and the sweep removes it at
the message's own drop time, 7 days if none is given.
Steps: grant the application role the right to blank `inbox.payload`, with a BEFORE UPDATE trigger that allows only the fixed
erased value, so M5-08's rule "crm_app never rewrites a stored payload" (000039 636-644) otherwise stands (a migration; the erasure role would need a change of the
release gate, so it is not used); in the erasure's own transaction blank the raw messages of the numbers that were the
person's alone, keep the row so a repeated webhook is still recognised, stop that person's queued messages and delete their
outbox rows; a one-time run for people erased before, by the erasure fingerprints.
Added on 2026-12-22 (owner's answer 4): raw WhatsApp messages are cleared 30 days after they arrive, for every tenant, with
the same fixed value and trigger, by the daily work kind `inbound.purge_raw_messages`.
Tests: E = `test/erasure-raw-messages.test.ts` (real API and worker), P = `test/raw-message-purge.test.ts`.
- [x] After an erasure the number, name and text are in no table; planted values are searched for in every column. (E "no table
  holds the number, name or text")
- [x] A queued message to the person is ended, never sent, and leaves no staff task. One whose call is already out cannot be
  called back, but is never queued again and makes no task. (E the same test, "leased but not started", "a send whose call is out")
- [x] Any new payload other than the fixed erased value is refused by the database, and so is blanking an entry that is not
  WhatsApp. (E "crm_app cannot write another value")
- [x] A number shared with another active contact keeps that contact's messages. (E "a number another active Contact also uses")
- [x] A message being processed when the erasure starts is finished first, and the erasure then clears what it made. A message
  that arrives during the erasure waits, is stored after it, and is blanked when the worker handles it, not made into a person; the
  same for one sent before the (latest) erasure and delivered later. A repeated webhook stays a duplicate; a message written after
  the erasure is a new person. (E the first two "races" tests, "sent before the erasure", "erased twice", "a sender without a phone",
  "a repeated webhook")
- [x] An erasure and a staff reply, or a send asked for by a caller that already holds the contact, cannot block each other. (E "a
  staff reply holding its thread", "a send asked for by a caller that already holds the Contact")
- [x] The run for earlier erasures is a dry run first, safe to repeat and prints counts only. Another tenant's rows stay. (E part 5)
- [x] A processed WhatsApp message older than 30 days is blanked and its row stays; younger ones, Meta leads, website entries and
  other tenants' rows are untouched. (P "blanks processed messages older than 30 days")
- [x] A message never processed is not cleared: it stays and is reported once a day (a warning, and a gauge with the number now). (P "a message never processed")
- [x] A workflow step that meets an erasure of one attendee sends nothing, is tried again, and then each attendee gets exactly one
  message. (`test/workflow-send-message.test.ts` "a step that meets the erasure of attendee")
- [x] Small batches; armed once a day per tenant; runs while suspended, waits in maintenance. (P the last three tests before the runtime one)

Choices made while building:
- One lock per sender and tenant: storing a message, processing it and asking for a send share it; the erasure takes it alone,
  before it locks the contact. The staff reply takes it before the contact too. `requestSend` itself never waits for it: a caller that
  meets an erasure gets 409 `request_in_progress` (a route) or is tried again (a work item). So does an erasure whose person got a new
  number at that very moment.
- A message is the person's by their own numbers (linked, or used for a consent) or by a WhatsApp thread linked to them. A number
  they only gave a consent on counts as shared when somebody else has a live thread on it, also a thread held for staff.
- A sender without a phone is remembered by a fingerprint of the provider's id, and a value erased again gets a further fingerprint
  row, so the latest date counts. Both use the existing table.
- The command for earlier erasures is `npm run ops:clear-erased-messages`. **Run it once after the deployment, only
  after every old copy of the app has stopped** (an old copy still erases without clearing). It finds people by the
  erasure fingerprint; somebody erased while no key was configured is covered by the 30-day clearing only.
Known limits: a number that another patient typed in their own message stays up to 30 days; a WhatsApp thread row of a linked
sender whose number is no longer the person's contact point stays (the erasure role cannot reach it without a change of the
release gate); a message already handed to the provider cannot be recalled; a number the person only gave a consent on, with no
thread on it, is taken as theirs, because nothing shows who writes from it now; for a number erased twice before this task only the
first date is known; a thread held for staff can be the erased person's own, so those raw messages stay up to 30 days; an import can
bring back a person known only by a number they gave a consent on, when somebody else has a live thread on it (no fingerprint is
kept for it); one blocked recipient delays the whole workflow step, so the other attendees of that visit wait for the next try too.
Not proven by a test: the hourly call in the worker that arms the daily clearing, the alert when the clearing gives up, and the 409
when a number is added during an erasure.
Notes for later (M12-21-F1): the direct Meta WhatsApp route (`webhooks.ts`, system `whatsapp`) is connected only in tests; it must take the sender
lock before it is ever enabled. The index was built in the migration because nothing is deployed; a later index change on a filled
`inbound.inbox` is built concurrently, in its own migration.
Reviewers: migration-reviewer, isolation-auditor, independent-reviewer.

## M12-22 The worker survives a result it cannot save
Status: done 2026-12-23 (Claude Code; branch `m12-22-worker-survives-failed-save`) · Depends on: nothing · Migration: no · Decisions: PADR-049, 005
Found in the review of M12-13. (1) When the database refused to save how a work item ended, nobody caught the error and Node ended the
worker with all its pools, patient messages included. (2) An item that went back to waiting while a newer one with the same
dedupe key waited was refused by the database (one waiting item per key), which led to (1); its failure was not counted.
Tests: W = `test/work-save-failure.test.ts` (real PostgreSQL; the first one starts a real worker process).
- [x] A result that cannot be saved ends neither the process, nor the loop, nor the stop. The item stays claimed until its lease ends;
  the log line `work.outcome_not_saved` and the counter `work_outcome_not_saved_total` name pool, kind and code only. (W "the process,
  its other items and its stop go on")
- [x] A clash on a retry: the failure is counted, one item waits for both and keeps its place in its ordering key. (W "retry")
- [x] A clash on a reschedule: the earlier time and the later expiry stay. (W "reschedule") After a failure the item keeps its own
  time, so a new request never cuts a backoff or a vendor's Retry-After short. (W "retry")
- [x] Work cancelled by its key after a clash does not come back. (W "work cancelled by its key")
- [x] An item not saved twice in a row, by any workers, raises the alert `work.item_never_saved` with its id. (W "another worker that
  takes the item over") A metrics hook that throws is not told as a result that was not saved. (W "a metrics hook")
- [x] An export whose last retry fails ends `failed` and its files go; a retry with tries left deletes nothing; a worker that lost its
  claim deletes nothing. (`test/export.test.ts` "retries", "a worker that lost its claim") Found in the audit and older than this task:
  the row stayed `running` with its files, because the deletion looked at the outcome (`retry`) and not at the state the item ended in, and
  it ran before the claim was checked. A run that is still writing after its export ended removes its file itself. ("a file finished after")
- [x] The watch of a Unite connection comes back within an hour after it died. (`test/unite-watch.test.ts` "a watch that died") It
  is the job that notices a silent Unite; its failures add up over months, so it could end for good. The hourly call in
  `src/app/worker.ts` itself has no test.

Choices made while building:
- **The two items become one.** The item that goes back keeps its key, failures and place; the newer waiting one ends `dropped` with
  code `merged`. It is what already happens when the same work is asked for while an item waits. The first idea, the item gives up its key
  and both run, was not taken: `dropWaiting` could not find the item without a key, so a cancelled message could still go out; three mail
  kinds (billing, usage, clinic state) read what to send from their own key; and one sweep would become two for good.
- The merge runs under the lock of the item's own claim, so a worker that lost its claim never ends the waiting item.
- `runOnce` (tests only) still rejects, so a test sees the error. There is no global handler for unknown errors.
- Two items are merged only when they stand for the same work: same reference, person and Location, for a kind with
  `suspendedByItem` the same answer to suspension, and no `deleteWithheldResult`. (For other kinds the kind's answer of today holds, so a
  release that changes it does not end a running chain: W "a release that changes". The rights of a moved-out clinic's item add up:
  `test/raw-message-purge.test.ts` "a run that began before the move".) Otherwise the item that goes back ends `dead` with `key_clash` and the waiting one is not touched. (W "not
  the same work", "a merge never touches another tenant's") No kind of today can meet this: their keys name the record, and the export has none.
- The alert needs no count: the claim shows that the attempt before was never saved. What to do: `docs/runbooks/work-queue.md`, with the
  log alarm to add on AWS (nothing in `infra/` was changed).
Known limits (M12-22-F1, M15): an item whose result can never be saved is tried again after each lease, without end; the alert says so. Two items with
one key can still both RUN at the same time (the key holds for waiting items only; an ordering key prevents it). A merge keeps the older
item's `correlation_id`; the newer one's stays only on its dropped row (counter `work_merged_total`). Work
cancelled by key while an item of that key is RUNNING is left to its handler, as before (`dropWaiting` says so): the handler must check.
Other loops and timers without a wait, read one by one: the hourly arming in `src/app/worker.ts`, the sampling timer in
`runtime/index.ts`, the usage counts, the mails after a commit and the dead-letter hooks of `leadads/requests.ts` and
`inbound/hosted-purge.ts` all catch their errors; none can end the process. Two are silent: a claim round that fails and the sampling timer log nothing (since M12-24 a failed claim round is logged; the sampling timer still is not: M12-24-F2).
Later: M12-13 clears its own key when it starts (`webhooks/deliver.ts`, `#take`); that line is no longer needed for the clash.
Reviewers: isolation-auditor, independent-reviewer.

## M12-24 Work starts on time after a backlog, and a failed claim is told
Status: done 2026-12-23 (Claude Code; branch `m12-24-queue-late-start-2`; isolation audit and independent review passed) · Depends on: M12-22 · Migration: no · Decisions: PADR-005, 049, 053
Why: in proof A3 an item sometimes started seconds late although the queue was free. **A cause** was found, not proven to be the only one: when
PostgreSQL takes its statistics during a backlog, it estimates the claim query as very expensive, also after the backlog is gone, and compiles
it (JIT) on every run. In production the limit is 5 s: past it the pool takes nothing, and nothing said so.
The A3 failures first reported left no plan behind, so none of them is traced to this. **Second likely cause:** at most 2 jobs at a time for one clinic,
and the wait after an empty round ("Needs the owner's yes", item 7).

- [x] The dispatcher's connections have `jit` off, and the plan of the real claim statement has no JIT part after 10,000 waiting items
  were analyzed and deleted; with the `jit` of an app session the
  same plan has one (P "jit is off in every session", "the plan of the real statement"). No time is measured. On a server without JIT the second test is
  shown as skipped with the reason; the first still checks the setting
- [x] A claim that passes the statement time limit is told with its pool and code, through the production `startWorkers`; the loop goes on and
  takes the next item (P "a claim that passes the statement timeout")
- [x] Every failure is counted (`work_poll_failed_total`); the log gets one line a minute for each pool and code, with no SQL and no data
  (P "every failure is counted")
- [x] What the operator sees and does: `docs/runbooks/work-queue.md`

P = `test/work-claim-plan.test.ts`.

**How it was measured** (2026-12-23, PostgreSQL 18 in Docker on a shared Mac, throwaway scripts that are not in the repository; the values show the size, not a limit):

| What | How | Result |
|---|---|---|
| Time of one claim | idle, 21 clinics, 10,000 to 50,000 waiting items, statistics taken then | JIT 500 to 761 ms; without 5 to 23 ms. After the items were deleted: still about 500 ms, without 5 to 18 ms |
| Time of one claim, loaded | one A3 run on a Mac loaded on purpose, statistics not touched | one claim 8.5 s at plan cost 1,850,000; that run failed |
| A3 with JIT off | 6 runs with bad statistics made on purpose, some under load | 5 passed, 1 failed (start after 1,348 ms, loaded) |
| Plan cost of the claim | statistics from 20,000 rows for each test clinic, then deleted | up to 15,900,000 |
| the same | 40,000 rows over 40 clinics, then deleted | up to 35,800,000 |

**Other queries that run in a loop.** JIT starts at a plan cost of 100,000. Measured with `auto_explain` while the feed, webhook and reporting tests ran, with
20,000 rows for each clinic in **`work_item`, `change_entry` and `webhook_delivery`**, analyzed and then deleted. No other table had a backlog. All stay
below 100,000, so only the dispatcher's setting changes:
- dispatcher: gauge of the oldest due item 7,600; reporting health 3,000. They have the setting too, as every query of that role.
- feed: count of entries without a number 21,500; purge 17,300; numbering 11,700; merging of waiting numbering items 8,800.
- webhooks: "is there something to purge" 18,400; sweep for endpoints with work 8,800; purge of deliveries 6,900; the pick and the closing of
  a delivery round 1,900 or less; fan-out 110.
- reporting rebuilds: 60 or less, but that says little: they read tables that had no backlog.
These read one clinic, so their cost grows with that clinic's rows only; by calculation, not measured, the largest reaches 100,000 at about 90,000 stale
rows of one clinic. Not measured with a backlog of their own: the hourly clean-ups of idempotency keys and reservations, and the sweeps of the modules.

Is JIT on by default? Looked up on 2026-12-23. PostgreSQL 18: yes (`jit` on, from a cost of 100,000; postgresql.org, "Query Planning"). AWS RDS:
its documentation does not say so for version 18; the parameter page does not list `jit` and tells to look in `pg_settings`. So run `show jit` on the
RDS database before the first deployment; for the dispatcher the answer no longer matters.

Choices made while building:
- Off for the dispatcher only, not for the whole database: long reports may gain from JIT, and a database setting is easily lost in a new environment.
- The setting travels in the connection's `options`. **Check it when PgBouncer comes:** it refuses unknown `options`, or drops them silently
  when told to ignore them; then `jit=off` must be set on the role instead.
- The claim statement has its own file, `src/platform/work/claim-query.ts`, which the module's public interface does not export. The test asks for
  the plan of this statement, never of a copy.
Known limit: A3 can still fail, above all on an overloaded Mac (table above). Its limits and tests are unchanged.

**Follow-ups, not built (M12-24-F2, due in M15 or before it):**
- The sampling timer in `runtime/index.ts` logs nothing when it fails, and the gauge of the oldest due item then keeps its last value. So in the same outage
  that stops the claims, the gauge looks healthy.
- The database pools have no time limit for connecting (`src/platform/db/index.ts`): a host that does not answer leaves a claim round waiting, without a line.
- RDS Proxy and the connection's `options`: AWS's list of limits for PostgreSQL (RDS User Guide, "Quotas and limitations for RDS Proxy", read 2026-12-23) does not
  mention them. Test it with `show jit` before a proxy is put in between.
- Older than this task (found in its isolation audit): when a claim meets a duplicate key (`23505`, two dispatchers on one ordering key) five times in a row,
  `claim` in `src/platform/work/index.ts` answers "nothing to do", without a line or a count. The next round asks again, so nothing is lost.

**Follow-up M12-24-F1, a full pool claims again without the pause of one second** (to do; owner item 7, needs that yes): when all places are taken the round comes back empty and the pool sleeps a second (`src/platform/work/index.ts`).
Seen on 2026-12-24 in the rehearsal of the upgrade: with 2,000 made-up clinics an export waited more than two minutes behind the small jobs of the start.

**Proposal, needs the owner's yes (a change in `tools/checks/`): the isolation gate asks the database in fewer round trips.** Found on 2026-12-23 while
looking for why proof A1 takes 404 s of a 410 s test run, and why some of its cases pass the 30 s limit when the Mac is busy (never with a
wrong result). Nothing is built.
- Cause: `checkCatalog` (`tools/checks/db-catalog.ts`) sends 9,933 small queries one after another for 149 tables. One check takes 8 to 13.5 s; the same
  queries sent in one message take 0.32 s. About 97% is waiting for answers, 1.35 ms each through Docker's port. The copy of the database that each case
  makes takes 0.14 to 0.57 s and its removal 0.04 to 0.55 s, so a faster copy saves almost nothing. A1 runs the check for 44 broken copies.
- **Option 1, recommended:** the same checks with the same messages, asked in a few queries for all tables at once. Every case is still found in the full schema.
  It also saves about 10 s in the setup of every test run, which makes the same check. How fast the changed check is has not been measured; 0.32 s is
  the time of the queries alone. To prove before the merge: all A1 cases pass unchanged, and the old and the new check give the same complete list of
  problems for each case and for the unbroken database.
- Option 2, only the test file changes: the cases run on a copy with only the 17 tables they name, 4 at a time. Measured: 22 s for the 44 cases, at most
  3.4 s each, and the same complete lists of problems as in the full schema, 44 of 44. **Not taken** (coordinator, 2026-12-23): this is the gate for
  tenant isolation, so each break must go on being found in the full schema, among all real tables, not in a small one made for the test.
- Also measured: full copies, 8 cases at a time: 56 s, but one case took 22 s, too near the limit of 30 s.
Measured once or a few times on a shared Mac with other work running, with throwaway scripts that are not in the repository.

Reviewers: isolation-auditor, independent-reviewer.

## M12-28 A clinic that is closing sends nothing more
Status: done 2026-12-24 (Claude Code; branch `m12-20a-close-proofs`; isolation audit of `4b77ddc0`: safe to merge; independent review of `4b77ddc0`: no defect in the code; the result of the full run stands in the pull request, and if it is red this goes back to in progress) · Depends on: M12-07 · Migration: no · Decisions: PADR-031, 049, 098, 100
Found by the close test of M12-20 (`test/offboarding-reminders.test.ts`): a worker that had taken a reminder just before the freeze of an offboarding sent it to the patient
90 minutes later, after the export was finished. The export said "not sent". The queue holds back only work nobody has taken; the send path did not ask again.
Maintenance had the same gap. Suspension did not: a marketing message is asked about again right before the call (PADR-098 point 2), and a transactional one or a reply may go out then on purpose.
The branch also carries `db9790c2` from M12-20 (the worker's hourly loop in a function of its own, and `test/worker-hourly.test.ts`): the coordinator's choice, so that it needs no branch of its own.

**The repair, two halves:**
1. `runSend` (`src/platform/messaging/send.ts`) takes the shared lifecycle lock in its last transaction before the provider call and asks `heldNow` (`src/platform/work/index.ts`): would
   the queue hold this item back now? The rule itself is written once (`letsRun`, `src/platform/work/claim-query.ts`), for the claim and for this question. Held: the message goes back to
   waiting, with no attempt counted and nothing failed. It covers every kind of message, staff answers too, in an offboarding and a maintenance. In a suspension the exceptions of PADR-098 stay as they were.
   The shared lock closes the moment between the question and the save. No test turns red without it: that moment cannot be hit on purpose in a test.
2. An export of a clinic that is being offboarded waits while a worker holds its work and looks again at its end, with the functions the export of a move uses
   (`src/platform/work/beside-export.ts`). A killed worker is waited for until its lease ended and 15 minutes more: usually about 20 minutes, at most about half an hour (the check of a connection's messages has the longest lease, 10 minutes). `ops:offboard-tenant status` prints why an export waits.

- [x] A reminder and a staff answer taken just before the freeze are not sent after it.
- [x] The same in a maintenance; when the clinic opens again each goes out once. (An offboarding cannot be cancelled after its request, so "sent later" exists only here.)
- [x] The export waits for a call under way and holds how it ended; a killed worker does not block it for ever.
- [x] Work that is taken up again, or that comes, runs and ends while the export is written, makes it end `changed_meanwhile`; the next one is whole.
- [x] A rotation that goes on after its clinic was closed leaves no webhook at Gallabox, or says which connection has one.

**Isolation audit of `18327815` (2026-12-24): safe to merge, three low findings, all closed:** the end check of a closing clinic's export asks for work that may run while offboarding, not in maintenance; the removal of old
webhook signing keys says it is harmless beside an export (no export holds a key); an item that cannot be found counts as held (no test: the send path already stops earlier when its claim is gone). The daily clearing of raw messages of a moved clinic keeps `counts`: PADR-100 point 3 decided so.
**Isolation audit of `4b77ddc0` (2026-12-24): safe to merge, one more low finding (L4), closed:** a removal in the middle of a rotation disconnected only the new address; the old one stayed connected here for good (no message reached it). `markRemoved` now disconnects both; the test of a rotation in a closing clinic asks for it.
**Independent review of `4b77ddc0` (2026-12-24): no defect in the code;** its points on this entry, the runbook and the words are done.

**What stays:**
- A call to WhatsApp already under way at the freeze may still finish (it has 15 seconds); the export waits for it.
- **Named limit, the stalled worker.** A worker saves "being sent" (`pending`), then calls. If the whole process stands still exactly between the two, nothing asks again. The export waits for it
  until 18 minutes after it took the message (lease 3 minutes, margin 15). A process that wakes up later than that still sends one message, and the export says `pending` for it. The same limit holds for a move.
**Other work that reaches outside, looked at and not changed:** see the table below. None of it sends a message to a customer from this platform.

| Work | Can it still act after the freeze? | Why |
|---|---|---|
| Webhook deliveries | Hardly | asks for the clinic's state right before the request, without the lock: a moment is left |
| Connecting WhatsApp or a Meta Page | No | asks under the lock and undoes what it did (M12-07) |
| Changes sent to Unite | Yes, once writing is switched on (`writesEnabled`, off today) | reads the operation, not the clinic's state: follow-up M12-28-F1 below |
| Consent mirror to WhatsApp | Yes | no question after the claim. A late one sets the opt-in flags of one phone number at Gallabox to what this clinic knew; it sends nothing, and our own check before a message does not read those flags. It undoes no step |
| Turning a disabled WhatsApp webhook on again | No, as the product is built today | the check gets no address of ours (`ownCallbackUrls` is empty in `src/app/template-ports.ts`), so it only asks for a rotation. Even with an address it changes a webhook by its id, and one that was deleted does not come back |
| New WhatsApp webhook address (rotation) | It may change the address of a webhook that is still there; it no longer makes a new one | see below |
| E-mails to the clinic's administrators (webhook stopped, lifecycle, plan use, renewal) | Yes | the addresses are read once, then mailed |
| Reading from Unite, Meta, WhatsApp templates and health | Reads only | nothing is changed outside; the Unite read asks for the mode, not the state, before it writes here |

**The rotation could undo the removal of a webhook (repaired here on the coordinator's word).** When Gallabox says it does not know the webhook, `rotateWebhookToken` (`src/platform/messaging/connection.ts`) registers a new one.
If a stalled rotation went on just after the deletion of a clinic, or the release of a moved clinic's connections, removed the webhook, it made a new one that no row named. It needed the keys for that, and the same step
deletes them a moment later, so the gap was short. The step also starts only when the rotation's lease is over (3 minutes, 4 when staff asked for it; a release waits 15 more, a deletion does not).
Now it asks before the new webhook is made and again once its id is saved: is the clinic gone for good (`goneForGoodIn`, `src/platform/tenancy/connect-guard.ts`: being offboarded, deleted or moved out), or the connection removed? Then it takes it back. If Gallabox does not take it back, the warning `messaging.webhook_left_behind` names the connection
(`docs/runbooks/offboard-tenant.md`, section 4: remove it by hand). A clinic that is suspended or in an ordinary maintenance keeps the new webhook, so no message of its customers is lost.
**Together with M12-06c** (read again at the merge of 2026-12-24): a rotation stores no secret and makes no connection row, so the late-row check and the last call to the secret store have nothing of it to find. The step that removes the connection takes its keys, long before that
last call. A rotation that wants to give its webhook back after that cannot sign the call; a missing key is reported as `auth_failed`, never as "Gallabox does not know it", so the warning above is given and nothing passes in silence.
**Open question, before the first real move:** can a late rotation of the old clinic replace the new clinic's webhook? A change names one webhook by its id, so it cannot touch another. Only a webhook made new in the moment before the release could, and only if Gallabox allows
one per set of events; its public documents show several per account and do not say what happens with the same events twice (`docs/status/GALLABOX-CONTRACT-FACTS.md` section 14; `docs/runbooks/restore-tenant.md`, "Not verified with the providers").

**M12-28-F1 Unite changes ask for the clinic's state before the call.** Status: to do. **Due before `writesEnabled` is switched on for any clinic.** A worker that holds a change across a freeze, a maintenance or a suspension would
still make, move or cancel an appointment in Unite. Repair: the shared lifecycle lock and `heldNow` in the transaction that saves `submitting`, before each of the calls in `src/platform/unite/write.ts`, with a test like the ones above.

**Tests:** `test/offboarding-reminders.test.ts` (6) and `test/messaging-templates-fixes.test.ts` (two new cases). Each repair was taken out once, and the test meant for it turned red. In the table, R is `test/offboarding-reminders.test.ts` and T is `test/messaging-templates-fixes.test.ts`:

| Break | Red |
|---|---|
| `runSend` does not ask `heldNow` | R "a message a worker took just before the freeze…", R "the same for a maintenance…" |
| the rule forgets offboarding | the same first one, R "nothing goes out after the freeze…", R "the export waits…", R "the export looks again…" |
| the rule forgets maintenance | R "the same for a maintenance…" |
| the export does not wait | R "the export waits for a call under way…" |
| the export does not look again at its end | R "the export looks again at its end…", R "the export also sees work that came, ran and ended…" |
| a killed worker is waited for 25 hours | R "the export waits…", R "the export looks again…", R "nothing goes out after the freeze…" |
| the end check asks for work that may run in maintenance | R "the export also sees work that came, ran and ended…" |
| the rotation does not ask before it makes a webhook | T "makes no new webhook once the clinic is closed…" |
| the rotation does not ask again after it | the same |
| a webhook Gallabox keeps is not reported | the same |
| the rotation also refuses for a suspended clinic | T "a clinic that is suspended, or put in an ordinary maintenance…" |

L4 came later: its check is in T "makes no new webhook once the clinic is closed…".
`test/offboarding-outside.test.ts` had to change: where a connect worker stands still, the export now waits for it, and the test asserts that wait.
`test/sandbox-outside.test.ts` had to change too (found by the full run of `d151d365`): it called the send handler with a made-up item that had no row in the queue, and since L3 no row counts as held. It now queues and claims a real one, as a worker does, and
the sandbox's message is dropped as before: a real item of a sandbox is not held. No other test calls the send handler with an item that is not in the database.

**Follow-up M12-28-F2** (a task of its own after M12): Gallabox now documents a signature for its webhooks (`x-gallabox-signature`, their page on webhook settings, read 2026-12-24). PADR-081 item 5 was decided because none was documented.
Not known: whether their API accepts a secret from us. A change of that decision is the owner's.
Reviewers: isolation-auditor, independent-reviewer.

## M12-29 The database bootstrap refuses unsafe settings
Status: done 2026-12-24 (Claude Code; branch `m12-29-bootstrap-refuses`; isolation audit of `15cea9eb`: four findings (one medium, three low), all closed, second look at `2983cc0a`: safe to merge; independent review of `15cea9eb`: ready, its small points closed; full local run of `2983cc0a`: green, 7021 of 7021; the result for the last commit, documents only, stands in the pull request) · Migration: no
Found while writing the runbook for a deployment: `npm run db:bootstrap` gives every database role its password. Without `CRM_DB_PASSWORD` it did not stop, also not in
production: it used the development password that stands in this repository. It also always made two databases called `crm_dev` and `crm_shadow`.

**Now one helper decides before a connection is opened** (`bootstrapSettings`, `tools/db/settings.ts`; used by the command, `npm run setup:dev` and the test setup):
- "Development" is what the app calls it (`isDevelopmentEnv`: `NODE_ENV` is `development` or `test`). Unset is not development. A word it does not know (`prod`) is refused.
- **`NODE_ENV` comes from the real environment only, never from `.env.local`.** With `production` the file is not read at all, and a file that says `production` is refused (`loadLocalEnv`, `tools/env.ts`). Before, a
  production run from a checkout could quietly give every role a developer's local password.
- Outside development `CRM_DB_PASSWORD` must be given, and neither password may be the known development one. In production both must be given, differ, and not be the one of CI.
  The known password is accepted only with `NODE_ENV=development`, from `setup:dev` and from the test setup; `NODE_ENV=test` alone is not enough.
- A database on another host needs `NODE_ENV=development` or `production` in words. `setup:dev` counts as saying it only for a database on this machine; it refuses `production`. `test` never opens another host.
- **A tunnel or a socket proxy to a real database looks like this machine, and no program can tell. Use `NODE_ENV=production` for every real database.**
- `CRM_DB_NAME` is the name (default `crm_dev`), `CRM_SHADOW_DB_NAME` the shadow (default `crm_shadow`). In production the name must be given and no shadow database is made.
  Only a-z, 0-9 and _, at most 63 signs, and the two must differ. `setup:dev` also refuses when `DATABASE_URL` or `SHADOW_DATABASE_URL` names another one.
- A database that is there is never replaced: "already exists" is the server's answer to the attempt to make it, not an earlier look (`ensureDatabase`).
- A refusal is one line that names the setting, never a value or a host. The line `stopped` (the database said no, or no connection) shows the server's or the network's message, and that can hold a host name.
  It says that some roles may already be changed and that the command can be run again. Since M12-29-F1 that also finishes a new database whose set-up (extensions, who may connect) was cut off. The roles get a password the server cannot read back (a SCRAM verifier made here), so it is not in the server's log either.
  For that a password may hold only ASCII letters, digits and signs, no space.

- [x] Refused without a password, with the known one, for `crm_identity_remover` too, and for another host with nothing said; nothing is changed.
- [x] Production gets its own database name and no shadow database.
- [x] A developer's `.env.local` never reaches a production run; a database that is there keeps its data.
- [x] Development goes on as before (full local run); CI's settings are tested and were tried by hand.

GitHub's own run of this branch is the proof for CI; the branch is merged only when it is green.

**Tests:** `test/bootstrap-settings.test.ts`: the real program refuses twelve settings; a checkout with its own made-up `.env.local`; a database that is there keeps its data; the settings of development, CI and production; a role
signs in with its password, which proves the SCRAM verifier. That no password stands in the server's log has no test, it was looked at by hand (below). Three repairs were taken out once (the file read in production, `NODE_ENV` from the
file, making a database without replacing one): each time the test meant for it turned red.
**Tried by hand on empty PostgreSQL 18 containers (2026-12-24):** the step of `ci.yml` with its own settings and no `NODE_ENV`, then `migrate`; `setup:dev` twice; production, then `migrate`: no password in the
server's log with every statement logged; `crm_identity_remover` is refused with the password of the others.
**What changes for a developer:** `npm run db:bootstrap` alone now stops when the password is the development one; use `npm run setup:dev`, or put `NODE_ENV=development` in front. `tools/ci-local.ts` does so.

**Not solved, only known: a master user without superuser** (as on RDS). AWS lists its rights: `NOSUPERUSER … CREATEDB CREATEROLE NOREPLICATION`
([Understanding the rds_superuser role](https://docs.aws.amazon.com/AmazonRDS/latest/UserGuide/Appendix.PostgreSQL.CommonDBATasks.Roles.rds_superuser.html), 2026-12-24; read, not tried). Tried with a stand-in user on a container: the nine roles are made, then it stops with `must be able to SET ROLE "crm_owner"`; a second
run stops with `permission denied to alter role`. Nobody has run it on AWS. It goes into the deployment runbook (with M12-20). **Solved in M12-29-F2 (below), except the dry run on RDS.**

**M12-29-F1 The bootstrap finishes a database it finds, and only a named development run reads `.env.local`.** Status: done 2026-12-24 (Claude Code; branch `m12-29-f1-bootstrap-finishes`; no migration).
Isolation audit of `0fadffcb`: safe to merge, no finding. Full run: GitHub's checks on the pull request; it is merged only when they are green. It came from the isolation audit of M12-29 (low).
1. A database that is there and does not belong to `crm_owner` (for example one RDS made itself) is refused with one line that says what to do, before any role is touched. One that does belong to it gets the
   set-up again (`prepareDatabase`), so a run that stopped half-way is finished by the next. The output still says `kept`.
2. `tools/env.ts` reads `.env.local` only when `NODE_ENV` is unset, `development` or `test`. With `production` it is not read; any other word (`staging`) is refused. `db:bootstrap`, `db:migrate` and `setup:dev` say it in one line;
   `check:db` stops too, but with the program's error text, because its file stands in `tools/checks`.

- [x] A half-made database is finished by the next run; one with another owner is refused and nothing is changed; `NODE_ENV=staging` does not read the file. (`test/bootstrap-settings.test.ts`; each repair was taken out once and its test turned red.)
  If that refusal itself ever breaks, its test changes the roles of the shared test server: start a fresh test server before trusting other results.

**Is the set-up safe on a database in use?** Looked at on 2026-12-24 on PostgreSQL 18 with all 80 migrations: every right on databases, schemas, tables, columns and functions, and every extension, is the same before and after a second
bootstrap. It did not wait for a transaction that had `platform.tenant` locked, nor for an old open read. An extension that is there is left alone; the rights change only the row of the database and of the schema `public`.
**A rule follows from it:** no migration grants anything to PUBLIC on the database or on the schema `public` (none does today): the next bootstrap would take it away. It stands beside the code.
The role passwords are set again at every run, as before.

**The same kind of default elsewhere, looked at and not changed:**

| Where | What | Danger |
|---|---|---|
| API, worker, operator commands (`src/platform/config/index.ts`) | in production the known development password is accepted, and without `CRM_DB_NAME` the name is `crm_dev`; a missing password is not named | low once the bootstrap refuses to set that password; the wrong name shows at the first connection |
| `crm_identity_remover` in the same file | refuses a missing or an equal password, not the known one | low, same reason |
| `compose.yaml` | PostgreSQL and Keycloak with the known password, on every network address of the developer's machine | made-up data only; publishing on `127.0.0.1` would close it |
| `tools/dev-seed.ts` | no password of its own; refuses another host | none |

**Which operator commands could work with a developer's settings in production without a word?**

| Command | Before | Now |
|---|---|---|
| `db:bootstrap` | yes, from `.env.local` | no |
| `db:migrate` (also `db:watch`, `db:commit`) | yes: without `DATABASE_URL` it migrated the database of `.env.local` | no, with `NODE_ENV=production`: it stops and names `DATABASE_URL` (same repair, `loadLocalEnv`). **Without `NODE_ENV` it still reads the file**, as development needs |
| `check:db` | yes, read only | the same as `db:migrate`; it looks at `crm_dev` unless `CATALOG_DATABASE_URL` is given |
| every command in `tools/ops`, `start:api`, `start:worker` | no: none reads the file by itself, only when somebody writes `--env-file=.env.local` in the command | the same. Without `CRM_DB_HOST` and `CRM_DB_NAME` they try `localhost` and `crm_dev` (first row of the table above) |

**Follow-up M12-29-F2 The bootstrap works with a master user without SUPERUSER (as on RDS).** Status: built 2026-12-26 (Claude Code; branch `m12-29-f2-roles-on-rds`; no migration). Still to do: the dry run on an empty test database on RDS (runbook A0).
Why it stopped (PostgreSQL 16 and later): a user with CREATEROLE but without SUPERUSER gets only ADMIN on a role it makes, without SET and INHERIT. So it could not name `crm_owner` the owner of a database, and at the next run `alter role … nosuperuser … nobypassrls` was refused, because only a superuser may name those two, even to switch them off.
What `tools/db/bootstrap.ts` does now, only when the user that runs it is no superuser (for a superuser nothing changes):
1. It makes the roles as before. When a role is already there it leaves `nosuperuser` and `nobypassrls` out (such a user cannot give them, so a role it made never has them). It sets `createrole_self_grant` to empty for its session, so the result does not depend on the parameter group.
2. After every run, for every user, it checks the nine roles: no SUPERUSER, BYPASSRLS, REPLICATION, CREATEDB or CREATEROLE, and LOGIN. Otherwise it stops and names the roles. A superuser now also says `noreplication`.
3. To make and set up a database it gives itself membership in `crm_owner` (SET and INHERIT) for that step only and takes it away at the end, also when the step fails. The application roles are not touched; `crm_owner` becomes a member of nothing.
The result is the same as with a superuser: the same rights on the database and the schema `public`, the same extensions (owned by the master user instead of `postgres`) and the same owner. `tools/checks/db-catalog.ts` passes on it.
- [x] Run twice by such a user on its own databases on the shared test server: created, then kept; the rights equal those of the superuser's template after the migrations; the catalog check passes; a third run on the database in use changes nothing; the user keeps only ADMIN. (`test/bootstrap-rds-master.test.ts`; with the old bootstrap it stopped with `permission denied to alter role`.)
- [x] **Tried by hand on 2026-12-26** in a throwaway `postgres:18` container (18.6) with a user made as `login createrole createdb`, in production mode, from nothing: `created`, then `kept` twice; all 95 migrations as `crm_owner`; `db-catalog: OK`. The old bootstrap stopped there with `permission denied to alter role`.
- [x] **Database settings (A2).** In production the API and the worker refuse to start when `CRM_DB_HOST`, `CRM_DB_NAME` or `CRM_DB_PASSWORD` is missing or blank, naming the setting, never a value (`assertDatabaseSettings` beside `assertErasureKey`, `src/platform/config/index.ts`). Before, they meant `localhost`, `crm_dev` and no password. Development and tests unchanged. (`test/erasure-key-production.test.ts`, with the real worker program.)
  The 16 operator commands in `tools/ops` read their configuration through one helper, `loadOpsConfig` (`tools/ops/ops-config.ts`): in production it refuses the same three settings and says on stderr which database and host the command works on, never the password. `test/ops-config.test.ts` tests it, runs one real command without `CRM_DB_HOST`, and checks that no file in `tools/ops` calls `loadConfig` itself. Already safe before: `db:bootstrap` (`ROOT_DATABASE_URL`, `CRM_DB_NAME`, the passwords) and `db:migrate` (`DATABASE_URL`, M12-29-F1).
**Rights audit (2026-12-26): merge after fixes, nothing high. Repaired here:**
- M1: a killed run could leave the master user a member of `crm_owner`. The bootstrap now takes that membership away at its start too, and at its end stops (exit 1, one line saying what to do) when the master is still a member with SET or INHERIT. When taking it away fails, that is said, and the first error is the one shown.
- L2: the owner step holds an advisory lock, so two runs at once wait for each other. L3: the test removes leftovers of a killed earlier run, and shows that a failed step, a killed run and somebody else's grant end as they should.
- M2 and L1: the runbook says the master user is as powerful as the owner and how to keep it (Secrets Manager only, rotate after the bootstrap, alarm on each login, never used by the program), and that extension updates run as the master user.
**Only a real RDS can prove:** what the roles of RDS itself add (`rds_superuser`, `rdsadmin`), whether its parameter group or `rds.restrict_password_commands` changes anything, the extensions under the master user there, and the encrypted connection. That is the dry run of runbook A0.
Reviewers: isolation-auditor, independent-reviewer.

## M12-27 `shared` on a phone or e-mail counts only the Contacts you may see
Status: done 2026-12-23 (isolation audit: safe to merge; Claude Code; branch `m12-27-shared-only-what-you-see`) · Depends on: M12-18 (found there) · Migration: no · Decisions: PADR-028, 029, 040, 053
Why: `shared: true` also counted Contacts on hold and Contacts outside the caller's Locations. So a caller learned that somebody they may not see has this
number. It never gave a name or an id, and never counted another clinic.

**Decisions checked first: none asks for the old behaviour.** PADR-028 (05b:282) says only that "shared" is worked out and that messages from
such a number are held for staff; that check has its own code and is unchanged. PADR-053 (05d:293) says a shared number gives every linked Contact, "each subject to
scope". PADR-029 (05b:308): a held Contact is visible only to a role with its own right. Duplicates go through the import review and the merge a person confirms.

- [x] A person and a service client for one Location do not learn of a Contact at another Location, and still see `shared` for two Contacts of their own.
- [x] A treating doctor learns only of Contacts they treat.
- [x] A Contact on hold never shows through the number, for any caller, also one who may see held Contacts (that read is audited, this one is not).
- [x] A Contact of another clinic never counts.
- [x] A caller for the whole clinic sees every other shared number as before.

All in `test/contact-shared-in-sight.test.ts`, through the list and the single read; the first three failed on the old code.

Built: `pointsSharedInSight` (`src/modules/contact/reach.ts`) works out `shared` in SQL (`pointsUsedByOthersInReach`, with `inReach`, the same Location and treating parts as the list). `GET /v1/contacts` and `GET /v1/contacts/{id}` use it.
**The visibility rule now exists twice:** `readableAmong` (TypeScript) and `inReach` (SQL). `test/contact-reach-twice.test.ts` ties them together: for seven kinds of caller (whole clinic, one Location, treating doctor, doctor plus Location,
service client, emergency access, no right) and five kinds of Contact (at the Location, at another Location, without a Location, on hold, merged away) the list, `readableAmong` and the `shared` read must name the same Contacts, and the ones written down in the test.
Whoever changes one rule changes the other, or that test fails.
The two searches never answered `shared`, so they no longer work it out. Sending, incoming messages, Unite and erasure count over the whole clinic as before.
Contract: only descriptions changed. The meaning changed, so the partner changelog has a point.
Price: staff of one Location lose the hint "Another contact uses this phone" when that Contact is at another Location or on hold.

**Isolation audit (2026-12-23), two medium findings, both repaired here:**
1. `pointsSharedInSight` read every user of every number on the page into the program. With 70,000 Contacts on one placeholder number `GET /v1/contacts`
   gave 500 for a treating doctor (more than 65,535 parameters in `treatedAmong`). Now one statement with an EXISTS per (Contact, point) that stops at its
   first match (`pointsUsedByOthersInReach`, `commands.ts`), built from the same parts as the list (`inReach`: Location, treating, active, not on hold; the
   rule is written once). `treatedAmong` had the same limit for every caller; it now sends one array (`= any($1::uuid[])`, as `heldAmong`). Test: a doctor's page
   whose number 66,000 other Contacts share answers 200.
2. **The id of a phone or e-mail.** A new Contact with a known number gets the id the number already has (`addContactPoint`), and the id is a uuidv7 that holds the time
   it was made. So any reader, also "Partner program", could see from an older id that somebody else had the number first. Answers now carry one id per Contact
   and point (`pointAnswerId`, `src/modules/contact/point-id.ts`): a uuid version 8 from sha256 over the Contact's id and the point's id; the same for the same pair,
   different for every Contact, no time in it, no secret needed (the point id has random bits). Checked first: the id leaves only in `contact_points[].id` of
   `GET /v1/contacts` and `GET /v1/contacts/{id}` (the web client uses it only as a React list key); no route, search, webhook, feed entry or sample takes it or carries it.
   The full export keeps the real ids. Tests: the id has version 8, is not the clinic's id, is stable between single read and list, differs between the two Contacts of one
   number; a hidden earlier Contact changes nothing in the answer compared with a fresh number.
   Two older tests read the point id from an answer as if it were the clinic's: `test/contact-api.test.ts` (same id on both Contacts, now different) and
   `test/m11-exit-signup-to-first-message.test.ts` (took it as the point of a consent, now read from the table).
3. Also: a test that a merged-away Contact does not count; the contract wording of `shared` (a Contact on hold never counts, also for callers who may see held
   Contacts); the clinic-wide flag on the platform's own point view is now `sharedInClinic`, so nobody passes it on to a caller by mistake.
4. The rule exists twice, so `test/contact-reach-twice.test.ts` ties it together (see "Built"); `treatedAmong` is tested with 70,000 ids.

Reviewer: isolation-auditor (2026-12-23: safe to merge, all eight breaks caught).
