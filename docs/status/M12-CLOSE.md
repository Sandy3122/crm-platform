# M12 Public API, partner feed, webhooks, sandbox, safe moves — close note (2026-12-24)

**Current state: M12 is closed with the merge of this note.** All 42 tasks are done (M12-01 waived), the independent review of the milestone has no high or medium finding open, and the repeated proofs, the upgrade test and the browser run are green (sections 3 and 6).
The last full run (all checks, browser tests, secret scan of every branch) is made by hand on this close commit; its number stands in the text of the tag `release/M12`. Without a green one there is no tag. `prod` moves and the tag is set only after that green run.
`release/M12` is a marker in git: **nothing is deployed.** The newest migration is 000082. Task file: `docs/build/TASKS-M12.md`. How to deploy: `docs/runbooks/deploy-release.md` (never tried on AWS).

**Must be read with this close:** where the proof is weaker than the text (section 0), the follow-ups with their dates (section 4; `run.ts milestone` does not see them) and the open questions to the owner (section 7).

## 0. Where the proof is weaker than the text

The most important first. None of these is a known fault; each is a sentence that says more than its test shows.

| # | The text | What is really shown | What to do |
|---|---|---|---|
| 1 | "Restore, move and **deletion** re-run with **reminders**" (M12-20, box 5) | Now yes for all three: `reminders-set-up*.test.ts` (restore, move) and `offboarding-reminders.test.ts` (the whole way to the deletion, 6 tests, in `main` with #293). The last one found a real fault (a message taken just before the freeze still went out), repaired in M12-28 | Two named limits stay: a call already under way at the freeze may finish; a process that stands still between saving and calling for more than 18 minutes can still send one message. Run again on `1ed400fd`: green |
| 2 | "Migrations from the previous release" (release gate, green) | It has checked nothing. It looks for tags `release-*`; ours are `release/*` (`tools/ci/migrate-from-previous.sh:7`), so it says "no release tag yet" and passes. Repaired, it would still test an empty database | The hand test of section 6 counts for this release. The gate itself proves nothing until it is repaired (M12-20-F3, owner item 24) |
| 3 | "Published OpenAPI with **breaking-change check**" | GitHub compares each pull request with `main` of that moment (`ci.yml`, job `contract`, only on `pull_request`). No gate compares M12 as a whole with `release/M11`; it was done by hand on 2026-12-24. Eleven lines were added to `api/oasdiff-ignore.txt` in M12 (the last one, `new_bookings_held`, by M12-02f; the owner said yes to that field on 2026-12-24) | Closed: exactly the eleven lines, nothing taken away (section 6, with pull request and what the owner knows) |
| 4 | "**Credentials never cross environments**" | There is one deployment. A sandbox is a tenant in it, so what is proven is that a credential never crosses tenants (`sandbox-credentials.test.ts`, exit step 6), not environments | Say it so. A second environment comes with M15 |
| 5 | "A partner-style client … **verifies signed webhooks with the test vectors**" | Two halves in two files. The story checks real webhooks with the sample receiver and with the outside package `standardwebhooks`. The published example values are checked in `api-samples.test.ts:330` and `webhook-signature.test.ts:38,46`. The `v1` signature is not in the story | Proven: the story checks the webhooks it receives with our sample receiver and with `standardwebhooks`; the published example values are checked in two other files. Not proven: a partner's own code, and the `v1` signature inside the story |
| 6 | "It **loads everything**" | Four record types. The role "Partner program" opens no Deals and no tasks | Proven: the client loads the four record types of the story. Not proven: Deals and tasks, which the role "Partner program" does not open |
| 7 | "…ends with **the same data as the API**" | `shared` is left out of the comparison. `contact_display_name` and `referral_headline` are not saved by the sample at all, so a conversation in the copy is not the full answer | Owner item 9; say it so |
| 8 | "On the real API and worker" | Pools b and c, one round at a time; a and d do not run. The hourly call that starts the feed purge is made by the test. The clock is moved. The receiver is on this machine without https; `fetch` to the token address is replaced; secrets and mail are in memory | https, port 443 and public addresses: `webhook-egress*.test.ts`. The hourly loops: see 9 |
| 9 | "Scheduled purge", "raw messages cleared after 30 days", "usage" | The jobs are tested, the hourly loop in `src/app/worker.ts` that arms them is not | `test/worker-hourly.test.ts`: in `main` with #293: each check starts, goes on after an error, and runs again an hour later |
| 10 | "Stage 06 testing additions green" | 18 of 21 rows name a test. Row 16 is closed with M12-20, which makes 19 (`api-samples.test.ts:383` "receiver.mjs takes a signed change once", and exit step 4). Row 19 is left out (no third-party grants). **Row 21** (observability) closes only with the dashboards of M15 | The close names row 21 as OPEN and moved to M15, in the criterion itself; it is not counted as green. The move is the coordinator's choice; open question to the owner, item 25 |
| 11 | Stage 06, rows 2, 3, 8, 12 | Row 2: a field the schema does not name passes. Row 3: a test must expect each problem code, but the check sees the expectation, not a call. Row 8: `PATCH /v1/bookings/{id}/attendees/{attendeeId}` has no `If-Match`, so two people can overwrite each other without a warning. Row 12: `GET /v1/reports/breakdown/inquiries` answers 200 with `omitted: true`, not 403 | Named, not green. To leave row 8 so is the coordinator's choice; open question to the owner, item 26 |
| 12 | "WebhookEndpoint.keys: at least one key" (contract) | A disabled client's endpoint has none | Owner item 6, before the first partner |
| 13 | A3 "work starts on time" | It failed by chance on a loaded Mac. M12-24 repaired **a** cause, not proven the only one. In the full-pool test the send in pool a is a test kind, not the messaging module's | Five runs in a row on `1ed400fd`: green |
| 14 | "The move uses an export made after the source was frozen" | The real order is walked in `test/move-export.test.ts` and two command tests. The older move tests export first (`moveEarlierExport`) | Enough; name the file |
| 15 | Move: every step as an operator does it | `prepare-keys`, `release-connections` and `connect-target` run as functions against a fake, not as commands. The hint of `export_mismatch` has no command test | A walk through the runbook with made-up data before the first real move |
| 16 | "The second run of a move ends within the time limit", closing times | Measured with made-up data on a Mac, up to 500,000 rows | Measure with a clinic of real size before the first real move |
| 17 | Two criteria of M12-06a | Their words were changed by the coordinator | Owner item 12 |
| 18 | A8 criterion 3 (no double booking without the permission) | A restore can put two visits at one time | Owner item 11; exception written in `PROOFS.md` |
| 19 | M12-11 "the contract lists `removed_from_scope`" | No test of that line itself; the text about holds is text only | To accept it is the coordinator's choice; open question to the owner, item 27 |
| 20 | M12-15, empty, no permission, error, cap reached, loading, sandbox, off, client disabled | Looked at in screenshots, no test | The box is closed in these words: the owner's rule of 2026-12-04 asks for no such test |
| 21 | M12-06c "every key of a clinic goes" | Shown with the memory and the file store. The AWS store does not exist; its rules were read, not tried | Before the first deletion on AWS |
| 22 | M12-02f "an import never brings an erased person back" | No longer a criterion of M12-02f (coordinator's choice, 2026-12-24, not the owner's): no import of people exists. `POST /v1/contacts` has no erasure check, in any clinic | Follow-up M12-02f-F4, for M13. **Blocks a partner whose program may create Contacts:** it could enter an erased person again and would be told nothing. Owner item 16 |
| 23 | M12-06d "refused inside the saving transaction" | Shown (`offboarding-outside.test.ts`, `gallabox-connection.test.ts`). The claim is only read, not locked, and five known limits stand in the task entry: for example a WhatsApp number listed as connected that receives nothing, without an alert | Name them; follow-up M12-06d-F1 |

Not proven by anything in M12: a real partner, live Unite, Meta or WhatsApp, a real https receiver on the internet, anything on AWS.
Known faults of the test net itself: until M12-02e `test/m4-composition.test.ts` very probably sent made-up WhatsApp requests to the live
provider address on full runs (STAGE17 item 116; a fake and a network guard since then); `sandbox-credentials.test.ts` hung once in a full
run, cause not proven.

## 1. What was built, per task

| Task | What it does | PR | Migration |
|---|---|---|---|
| (plan) | The plan of the milestone | #249 | — |
| M12-01 | Own-words check: waived, not a score | — | — |
| M12-02a | A moved clinic can only live in one place | #252 | 000073 |
| M12-02b | Unite is read once before a restored clinic reopens | #263 | — |
| M12-02c | Reminders are set up again after a restore or a move; the first lead sweep | #281, #285 | — |
| M12-02d | A complete freeze; a move uses an export made after it (PADR-100) | #287, #290 | — |
| M12-02e | The WhatsApp number, Meta Page and Unite connection move with the clinic | #272 | — |
| M12-02f | People erased in the old clinic stay erased in the new one | #297 | 000081 |
| M12-02g | Two loads into one tenant take turns | #258 | — |
| M12-02h | A load that stopped is finished by the next run | #269 | — |
| M12-03 | Export 1: workflows, message settings, templates | #259 | — |
| M12-04 | Export 2: messages and messaging choices | #267 | — |
| M12-05 | Export 3: forms, lead history, record links; a damaged export is replaced | #273 | 000080 |
| M12-06a | Export 4: booking details, settings, access history | #284 | — |
| M12-06a-F1 | The second run of a move ends within the time limit | #291 | — |
| M12-06b | Export 5: connected systems and money | #289 | — |
| M12-06c | A key that no row names goes with the clinic | #292 | — |
| M12-06d | A late connection in a deleted clinic | #298 | 000082 |
| M12-07 | Offboarding removes the secrets of unfinished setups | #256 | — |
| M12-08 | A new tenant row only in the first state | #257 | 000076 |
| M12-09 | Sign-ins nobody uses any more are removed | #268 | 000079 |
| M12-10 | Feed: merge target, place to go on from, 30-day purge | #253 | 000074 |
| M12-11 | Feed: a client sees only what it may see | #255 | — |
| M12-12a | Webhooks: address check and signatures | #250 | — |
| M12-12b | Webhook endpoints: tables, permission, keys, routes | #260 | 000077 |
| M12-13 | Webhook delivery, retries, failing receivers | #265 | — |
| M12-14 | Webhook history, replay, test message, enable again | #266 | — |
| M12-15 | Settings: webhooks and API usage | #275 | — |
| M12-16 | Usage per client; deprecation notices | #254 | 000075 |
| M12-17 | Stage 06 test list mapped, gaps filled | #261 | — |
| M12-18 | API docs for partners, tested samples, changelog rule | #271 | — |
| M12-19 | A sandbox tenant per partner | #262 | 000078 |
| M12-20 | Exit: partner test (#280); proofs, upgrade test, review and this note | #280 and the pull request of this note | — |
| M12-21 | Erasing a person clears raw and queued WhatsApp messages | #251 | 000072 |
| M12-22 | The worker survives a result it cannot save | #264 | — |
| M12-24 | Work starts on time after a backlog | #277 | — |
| M12-25 | The ready role "Partner program" | #276 | — |
| M12-25b | Clinics see their API clients, block one, end an old key | #278 | — |
| M12-25c | Register a program on the screen | #286 | — |
| M12-26 | Creating a sandbox twice at once refuses the second address | #279 | — |
| M12-27 | `shared` counts only Contacts you may see | #282 | — |
| M12-28 | A clinic that is closing sends nothing more; found by the close test | #293 | — |
| M12-29 | The command that makes the database roles refuses unsafe settings; found while writing the runbook of a deployment | #294 | — |
| M12-28-F1 | **Open follow-up, not a task of M12:** Unite changes ask for the clinic's state. **Due before `writesEnabled` is switched on for any clinic** | — | — |
| M12-29-F1 | **Follow-up, built before its date:** the bootstrap finishes a database that is already there; `.env.local` is read only in development. Built 2026-12-24, isolation audit: no finding. **Due before the first production bootstrap** | #296 | — |

#270 and #274 were closed without a merge (replaced by #271 and #275). M12-23 does not exist. In `main` in the same days, but not M12:
#283 and #295 (plans of M16, documents) and #288 (M16-01a: leads start "new lead" automations). **#288 is part of this release** and needs a note to businesses (section 5).

## 2. The exit criteria, one by one

### From the build plan (`14_CRM_LAUNCH_BUILD_PLAN.md:171-173`)

| Criterion | Proof | Pull request | State |
|---|---|---|---|
| Stage 06 testing additions green | Table in the M12-17 entry; `stage-06-contract.test.ts`, `proofs/a1-m12-contract.test.ts` | #261, #280 | Met but for row 21, which is named as open and moves to M15 (points 10, 11) |
| A partner-style client syncs through the feed | `test/m12-exit-partner.test.ts`, 8 steps; `test/api-samples.test.ts:229` (also a hold and its release) | #280, #271 | Built; 4 of 4 runs green on `1ed400fd` |
| … and verifies signed webhooks with the test vectors | Exit steps 2, 4, 5; `api-samples.test.ts:330`; `webhook-signature.test.ts:38,46` | #280, #271, #250 | Built (point 5) |
| Published OpenAPI with breaking-change check | Job `contract` in `ci.yml`; `npm run api:docs` | #271 | Built; M12 against M11 compared by hand: no line outside the list (section 6). The public address is not known |
| Style guide; docs with receiver guidance; generic use from integration platforms | `docs/api/`; `test/api-docs.test.ts`, `api-docs-routes.test.ts` | #271 | Met |
| Changelog and deprecation notices | `api-docs.test.ts` "the changelog rule"; `http-deprecation.test.ts` | #271, #254 | Met. `Link` header: follow-up |
| Sandbox tenant per partner | `ops-create-sandbox`, `sandbox-outside`, `sandbox-connect-api`, `sandbox-data` | #262, #279 | Met |
| Credentials never cross environments | `sandbox-credentials.test.ts`; exit step 6 | #262, #280 | Met for tenants (point 4) |

### The six boxes of M12-20

| Box | Proof | State |
|---|---|---|
| 1. Token, loads everything, follows the feed, misses webhooks, catches up, update, merge, erasure, same data | Exit steps 2, 3 | Built (points 6, 7, 8) |
| 2. Verifies every webhook, also during a key rotation; drops a repeat and an old one | Exit steps 2, 4, 5 and `api-samples:330` | Built (point 5) |
| 3. Expired cursor: full read, equal again | Exit step 7 | Built |
| 4. The same key gets nothing from a second tenant | Exit step 6; `sandbox-credentials.test.ts` | Built |
| 5. A3 and A5 re-run; restore, move and deletion with reminders; export after the freeze | Section 6 | Built and run again on `1ed400fd`, green; deletion with reminders and the erased people of a move are in `main` (`offboarding-reminders`, `move-erasures`, `move-export`) |
| 6. Full run on GitHub green; independent review; browser run | Sections 3 and 6 | Green on the same code: #298 (run 51505916166); browser run green (51497058135); review: ready to close. The last full run (all checks, browser tests, secret scan of every branch) is made by hand on this close commit; its number stands in the text of the tag `release/M12`. Without a green one there is no tag. |

### The gaps M12 took over (task file, "gaps this milestone owns")

Closed: reminders after a move (#281, #285); both clinics reminding (#252); Unite before reopening (#263); changes between export and freeze
(#287, #290); opt-out after the export (#281); number and Page at the move (#272); raw messages after an erasure (#251); a stopped load (#269); the 11 missing
groups of the export (#259, #267, #273, #284, #289); old raw messages and secrets at offboarding (#256); the provisioning role (#257);
unused sign-ins (#268); A5 (2) (#253, #255); A3 webhook part (#265); erased people stay erased after a move (#297, `move-erasures.test.ts`).
Still no restore, move or deletion of a real clinic before the points of section 4 "Before the first real restore, move or deletion".

### Proof labels (`docs/status/PROOFS.md`)

| Proof | Label | Change in M12 |
|---|---|---|
| A3 | PARTIAL, only for the Unite re-run (webhook part closed, M12-13) | Unchanged |
| A5 | (1) and (2) PASS; as a whole PARTIAL | Stays PARTIAL as a whole, now only for the B11 drill |
| A1 | PARTIAL; new: `a1-m12-client-usage`, `a1-m12-contract`, `a1-m12-webhooks` | Unchanged; the new columns of 000081 and 000082 are pinned by tests |
| A8 | PARTIAL, with the exception of M12-06a | Unchanged; owner item 11 |
| A10, A11 | PARTIAL | Unchanged |
| B1 to B13 | NOT RUN (AWS, M15) | Unchanged |

### Where the full runs were made

**Owner, 2026-12-24: the full run before a merge is made on GitHub, not on the Mac.** On the Mac only the touched test files (two workers) and the static checks.

| What | Where | Result |
|---|---|---|
| Up to M12-28 (#293) | the full run on the Mac before the merge, as each pull request says; GitHub's checks | as each pull request says |
| M12-29, `2983cc0a` | Mac, full run | green, 7021 of 7021 |
| M12-29, `f6949a33` (the last commit, documents only) | Mac, full run again | **not green:** 1 of 7021 red: `test/meta-page-api.test.ts` ran into the 30 s limit |
| M12-29, `f6949a33` | GitHub, #294 | every check green, merged as `947e463a`. This run decided |
| M12-02f, `aa8f04aa` | GitHub, #297 | every check green (test job 36.5 minutes), merged as `0dbc5d93` |
| M12-29-F1, `72c6186c` | GitHub, #296 | every check green, merged as `9041781a` |
| M12-06d, `1ed400fd` | GitHub, #298, run 51505916166 | every check green, merged as `2a941e7d` with the same content |
| `main` `0dbc5d93`, started by hand with the browser tests | GitHub, 51497058135 | Browser, 4 of 4 parts and the report: green. The other test jobs: green. **Secret scan red** (two false alarms, below), so this run as a whole is red |

So the last local run of M12-29 was red. That the Mac was too busy is likely, not proven; the same test was green on GitHub.
The last full run (all checks, browser tests, secret scan of every branch) is made by hand on this close commit; its number stands in the text of the tag `release/M12`. Without a green one there is no tag.

**The two false alarms of the secret scan.** A run started by hand scans every branch. It stopped at two lines, both in commits (`e65b2780`, `9061d058`) that are on old task branches only, not in `main`. They are named with a reason in `.gitleaksignore` (#298).
The coordinator's record: the owner was asked for exactly these two and answered "Continue now, finish it". A scan of all branches on the Mac with these lines was clean. On GitHub the last full run has to show it: the runs of a pull request or of `main` scan only their own commits.

## 3. Reviews

Every task names its own reviewers in the task file. Not looked at again after their last small commits: M12-18 and M12-19 (tools only).
**Independent review of the milestone (2026-12-24), in two rounds:**
1. First verdict: **NOT READY**, because of finding M1 (medium): what happens when the key for the list of erased people is missing.
2. M1 was checked again and withdrawn as medium. Without the key an erasure of a person with an own number or e-mail is refused and nothing is changed (`src/platform/retention/index.ts:675`; test `test/retention.test.ts:164`), so nobody is erased without the mark that recognises them later.
   Two small gaps were left, weight low: M12-20-F2 (built 2026-12-26).
3. Last verdict, for `1ed400fd`: **READY TO CLOSE once #298, the repeated proofs and the last full run are green.** No high or medium finding is open. #298 and the proofs are green; the last full run is the one named in section 2. The other corrections of the review are in this note, the runbook and the lists.

Gaps that stay: the points of section 0. Three of them are the coordinator's choice and wait for the owner (items 25 to 27).

## 4. Follow-ups, each with an id and "due before what"

`run.ts milestone` cuts an id such as `M12-06a-F1` down to its parent, so it sees **none** of the `-F` ones. This list is made by hand.
Every one of them has its entry in `docs/build/TASKS-M12.md`.

**Done:** M12-06a-F1 (#291); M12-07-F1 became M12-06d; M12-12b-F1 became M12-06c (#292); M12-29-F1 (#296).

**Before the first real restore, move or deletion of a clinic**

| Id | What | Due |
|---|---|---|
| **M12-02f-F1** | The report of a move names the partner programs with undelivered erasures; the operator confirms that each was told | First move of a clinic with partner programs |
| **M12-02d-F1** | Measure how long the old clinic is closed, with a clinic of real size | First real move |
| **M12-02d-F2** | Measure the check of held items with a large queue (PADR-100, risk 2) | First real move |
| **M12-02d-F3** | WhatsApp's "not delivered" for a message sent before `release-connections` reaches nobody | First real move (proposed date) |
| **M12-06a-F2** | Reports rebuild measured with 500,000 rows | First move of that size |
| **M12-06a-F3** | Search rebuild with 20,000 erased entries ends in time | First move of that size (proposed date) |
| **M12-06a-F4** | Measure again above one million visits | First clinic of that size |
| **M12-06a-F5** | The doctor's double-time check (`other_time`) made faster | Before `RESTORE_MAX_ROWS` goes up |
| **M12-04-F1** | Load an export as a stream; until then the command refuses it | First clinic with more than 500,000 rows or 400 MB |
| **M12-06c-F2** | The AWS secret store keeps the clinic beside each key and has `removeAllOf` | First deletion on AWS |

**Before the first deployment**

| Id | What | Due |
|---|---|---|
| **M12-29-F2** | The database roles on RDS: its master user is no superuser. **Built 2026-12-26** (branch `m12-29-f2-roles-on-rds`): the bootstrap now goes through with such a user, twice, and the rights end as with a superuser (`test/bootstrap-rds-master.test.ts`, and by hand in a `postgres:18` container from nothing). Still open: the dry run on an empty test database on RDS (runbook A0) | First production bootstrap |
| **M12-20-F2** | **Built 2026-12-26** (branch `m12-29-f2-roles-on-rds`): production starts neither the API nor the worker without `CRM_ERASURE_FINGERPRINT_KEY`. Both gaps closed: the erasure of a WhatsApp sender known only by a user id is refused without the key, and a refused erasure answers 500 with `detail: fingerprint_key_missing` and logs that reason code (`test/erasure-key-production.test.ts`) | First deployment |
| **M12-06b-F1** | A visit type text from Unite stays after an erasure (privacy). The first deployment serves the first real clinic. Built 2026-12-26; its grant is in migration 000097 | First deployment |
| **M12-06b-F2** | `recipient_hash` uses one key for all clinics, so two exports side by side show shared patients (privacy). Built 2026-12-26: a key per business | First deployment |
| **M12-20-F4** | **Files of an export have no end date** (privacy). An export that is done keeps its files until the clinic is deleted, and an erasure does not touch them. So a file made before an erasure still holds the erased person and can still be downloaded (`src/platform/http/routes/exports.ts:74-95` looks only at `done`). To build: the files go after a fixed number of days, at most the 35 days of the erasure lag (PADR-058 C); the export of a clinic that is being deleted stays until the deletion. Today exports answer 503 in production, so nothing is stored yet | Before the S3 files store |
| **M12-20-F3** | The upgrade gate looks for the right tag name (owner's yes, item 24) | The second release that is deployed |

**Before the thing they name**

| Id | What | Due |
|---|---|---|
| **M12-28-F1** | Changes sent to Unite ask for the clinic's state right before the call | Before `writesEnabled` is switched on for any clinic |
| **M12-02f-F2** | One person, two spellings of the number | First clinic in Mexico, Brazil or Argentina |
| **M12-02f-F3** | The sentence above the calendar uses the name of the connected system instead of "Unite" | Before a second outside booking system |
| **M12-02f-F4** | An import of people asks whether the person was erased. `POST /v1/contacts` has the same gap (owner item 16) | M13, before the import is released; **and before the first partner whose program may create Contacts** |
| **M12-12a-F1** | Own cloud addresses in IPv6 are only stopped by network rules | Before webhooks run on AWS |
| **M12-16-F1** | The `Link` header with the address of the docs | First deprecated part of the API |
| **M12-21-F1** | The direct Meta WhatsApp route takes the sender lock | Before that route is switched on |
| **M12-25-F1** | A sure mark on `iam.role` | Before any route makes or renames a role |
| **M12-10-F1** | A new cursor format takes two releases (a rule, nothing to build) | The next change of the cursor |

**M15, or before it**

| Id | What |
|---|---|
| **M12-17-F1** | Row 21 of Stage 06: feed lag, webhook health and alarms on dashboards |
| **M12-24-F2** | The sampling timer says when it fails; a time limit for connecting; `jit` and `options` behind RDS Proxy |
| **M12-22-F1** | An item whose result can never be saved is tried without end; today an alert says so |

**No date, blocks nothing**

| Id | What |
|---|---|
| **M12-20-F1** | The operator is told when migrations of the release are missing (a log line and an alarm, no refusal). M12 itself refuses to start below its newest schema; a later release can have a lower `min` again. Until then: step B7 of `deploy-release.md`. Proposed date: before the first upgrade of a system in use |
| **M12-24-F1** | A full pool claims again without the 1 s sleep (`src/platform/work/index.ts:389-396`). It is owner item 7 and needs that yes. Seen on 2026-12-24: with 2,000 made-up clinics an export waited more than 2 minutes |
| **M12-02e-F1** | Three tests without a local fake: `m5-composition`, `m6-notice-wiring`, `unite-erasure-composition` (the network guard stops them) |
| **M12-06c-F1** | A WhatsApp connect that waited for a configured worker must be made again |
| **M12-06d-F1** | A WhatsApp number that is listed as connected but receives nothing gets an alert |
| **M12-25b-F1** | Client screens. M12-25c closed the dates and the panel text (STAGE17, 129); left is point 3: a role the person already holds is offered again. Harmless, the API refuses it |
| **M12-25c-F1** | `PUT .../grants` gets a version (`ETag`, `If-Match`), so two people do not overwrite each other |
| **M12-06a-F6** | The rebuild of doctor relationships looks at maintenance itself; `run.ts` names a reviewer for `src/platform/relationship/index.ts` |
| **M12-25-F2** | Share of webhook endpoints per client; field rights left out in `loadGrants` |
| **M12-09-F1** | The rule who may call the remover role, and the foreign-key rule, as gates (`tools/checks`, owner's yes) |
| **M12-28-F2** | Gallabox now documents a signature on its webhooks (read 2026-12-24): check it. A task of its own after M12; unknown whether their API takes a secret |
| — | No test, only read in the code: a lost WhatsApp connection and a first restore in place that stopped (M12-02h); the 409 when a number is added during an erasure, and the alarm when the clearing gives up (M12-21); a connection that never completes (M12-12a) |

## 5. The first deployment

The steps with commands, for an operator: `docs/runbooks/deploy-release.md` (never tried on AWS). Below is only what M12 adds.

### Must do, in this order

1. Settings: `CRM_DB_IDENTITY_REMOVER_PASSWORD`, different from `CRM_DB_PASSWORD` (the bootstrap refuses production without it); only the bootstrap and
   the operations host get it. `NODE_ENV=production`, `CRM_DB_HOST` and `CRM_DB_NAME` everywhere: without the last two the API, the worker and the operator commands quietly mean `localhost` and `crm_dev`. `CRM_SIGNUP_DAILY_CAP=0`. `CRM_HTTP_TRUST_PROXY_HOPS`, SMTP, identity keys, `CRM_OPERATOR_ISSUERS`.
   `CRM_ERASURE_FINGERPRINT_KEY` on the API, the workers **and** the operations host, before the first start; never change it later. Without the erasure key no customer with an own number or e-mail can be erased: the request fails and nothing is changed.
   In a business that already erased somebody, new visits, leads and older messages of unknown people wait until the key is set.
   The encrypted connection to RDS: `PGSSLMODE=verify-full` and `NODE_EXTRA_CA_CERTS` (runbook, step 3; part of the dry run in A0).
2. Role bootstrap, **not before the dry run on RDS has passed** (M12-29-F2 is built; runbook A0). It refuses a missing or known password and a missing database name (M12-29). Never two at the same time. It sets the password of **every** role again to the value it is given, so give it the present ones.
3. `migrate`. In the wrong order it stops at 000079 ("role crm_identity_remover is missing") and leaves schema **78**. The final build needs the newest schema (`min` is 82 with M12-06d), so on 78 it refuses to start.
   An earlier build (`af908ec1`) still started on 78 and said nothing. A deployment must stop on a failed `migrate` all the same.
4. Start the new copies. Wait until every old copy is gone.
5. Check by hand that the erasure key is the right one: a wrong key is noticed only by a move. Set the alarm on `reason_code = fingerprint_key_missing`. On an empty database there is nothing to compare with: check that the same key stands on the API, the workers and the operations host.
6. `npm run ops:clear-erased-messages`, dry run, then `--yes`, once.
7. When the new worker has run once: `tools/ops/backfill-role-templates.ts`, dry run, read it, then `--yes`.
8. Only now: signup, `set-plan`, sandboxes, moves.

### Must know

- Before the first deployment that businesses use: send the note about "new lead" automations (`docs/runbooks/note-new-lead-automations.md`, M16-01a). This date is our proposal; the owner has not answered (item 23).
- **Webhooks on AWS** need first: the AWS secret store; network rules that block our own ranges, IPv4 and IPv6; an outgoing address of their own (STAGE17 item 93).
- **Deleting a clinic on AWS** needs first: the same AWS secret store on the API, the workers and the operations host. With another store the command reports 0 and nobody notices. Without one it refuses (item 22).
- **Exports, restores and offboarding** need the S3 files adapter; until then exports answer 503.
- After a move was opened on the build of schema 81, never roll the code back below it: old code does not see the copied erasures.
- `show jit` on RDS; log alarms of `docs/runbooks/work-queue.md`, among them `work.item_never_saved`.
- `prod` stands on `release/M11` (`3ccad248`), schema 71. Nothing runs on AWS, so the first deployment starts from an empty database. The upgrade test is for every later one.

The pending table of `docs/status/PROJECT_STATUS.md`, the work plan of this close and the runbook were compared on 2026-12-24. What one of them did not have was added to the table or to the runbook.

## 6. The runs of M12-20

All on `1ed400fd`; `main` `2a941e7d` has the same content, and this close changes only documents. The commands:

```
for i in 1 2 3 4 5; do uptime; npx vitest run test/proofs/a3-work-queue.test.ts; done
for i in 1 2; do npx vitest run test/webhook-slow-receiver.test.ts; npx vitest run test/webhook-full-pool.test.ts; done
for i in 1 2 3 4 5; do npx vitest run --maxWorkers=2 test/proofs/a5-change-feed.test.ts test/feed-visibility.test.ts test/feed-resume-purge.test.ts test/restore-full.test.ts; done
for i in 1 2 3; do npx vitest run test/m12-exit-partner.test.ts; done
for i in 1 2 3; do npx vitest run --maxWorkers=2 test/reminders-set-up.test.ts test/reminders-set-up-cli.test.ts test/move-export.test.ts; done
npx vitest run --maxWorkers=2 test/restore test/move test/export-move-cli.test.ts test/offboarding        # once; test/move takes in move-erasures
npx vitest run --maxWorkers=2 test/proofs/a1- test/proofs/a4- test/proofs/a9- test/proofs/a10-            # once
```

**Results** (`1ed400fd`, 2026-12-24, 09:35 to 10:00, two workers, PostgreSQL 18; the Mac was busy at the start, load 39, later 3 to 6). **No red run.** The logs are not in the repository.

| Run | Result |
|---|---|
| A3, `a3-work-queue` | 5 of 5 green, 16 tests each |
| `webhook-slow-receiver`; `webhook-full-pool` | 2 of 2 green, 2 tests; 2 of 2 green, 1 test |
| A5 with `feed-visibility`, `feed-resume-purge`, `restore-full` | 5 of 5 green, 72 tests each; and `a5-change-feed` alone once, 16 tests |
| Exit test, `m12-exit-partner` | 4 of 4 green, 8 tests; one of them together with `api-samples` and `webhook-signature`, 25 tests |
| Every restore, move and offboarding file, `export-move-cli`, `reminders-set-up*` | 1 green, 22 files, 351 tests |
| `reminders-set-up`, `reminders-set-up-cli`, `move-export` | 3 of 3 green: once inside the 351 tests above, twice alone, 40 tests each |
| A1, A4, A9, A10 | 1 green, 39 files, 828 tests |

All runs that were planned are made.

The full run is GitHub's (owner, 2026-12-24); it takes the place of `npm run ci` on the Mac. #298, run 51505916166, is green in every job; its job "migrations, isolation suite, proofs, privacy test" holds the privacy scan (A11). The last full run (all checks, browser tests, secret scan of every branch) is made by hand on this close commit; its number stands in the text of the tag `release/M12`. Without a green one there is no tag.
The repeated runs above are single test files, on the Mac.

**M12 as a whole against M11: done 2026-12-24.** `release/M11` against `971e2468` (`api/`, the package files and `ci.yml` are the same in `1ed400fd`), with the very image GitHub uses (oasdiff v1.46.0, by its digest; the `latest` on the Mac is another build) and the same settings (`--allow-external-refs=false --composed=false`, fail on ERR), without network.

| Run | Result |
|---|---|
| With `api/oasdiff-ignore.txt` | exit 0, no breaking change |
| Without it | 11 errors, 0 warnings. **They are exactly the 11 lines M12 added to the file; no line outside it, and none of the 11 unused** |
| The rest (not breaking) | 14 new routes (13 for webhooks, 1 for the usage of a client), 4 added optional fields in the manifest of an export (`run`, `waiting`, each on two routes), and the answer 410 on `PUT /v1/contacts/{id}/contact-time`. Nothing was taken away |

| Lines | Pull request | What the owner knows |
|---|---|---|
| `merged_into`, `resume_cursor` in `GET /v1/changes` | #253 | shown in chat, no separate answer |
| `removed_from_scope` in `GET /v1/changes` | #255 | yes to sending these entries (item 3, 2026-12-22); the line itself was shown in chat |
| `tenant_kind` | #262 | not asked separately |
| `after_restore`, two routes | #263 | not asked separately |
| `client_allowed`, `for_programs`, two routes each | #278 | shown in chat, not asked separately |
| `new_bookings_held` | #297 | asked with item 19, yes on 2026-12-24 |

The check reads only the contract. It does not see a change of behaviour: an old cursor answers 410 once (M12-10), and a partner now gets only the entries it may see (M12-11).

**Browser run: green** (GitHub 51497058135, `0dbc5d93`, four parts and the report, 2026-12-24). The tests start only the web app (Vite and its production build) and answer the API calls themselves; they start no API, no worker and no database. So it counts for the released commit when these are unchanged:

`apps/web`, `package.json`, `package-lock.json`, `.github/workflows/ci.yml` and `.npmrc`. Compared on 2026-12-24 between `0dbc5d93` and `2a941e7d`: no difference. (`apps/web` holds the tests, their settings and the generated API types; the package files fix Playwright and its browser; the CI file fixes Node and the command.)
The last full run repeats the browser tests all the same.
Shaky since M10, green in this run: `forms-activities.spec.ts:612`, `forms-company-links.spec.ts:295`, `nav.spec.ts:233`. A failure in webhooks, API usage, API clients, Team, the sandbox notice or the start page blocks; one in
code M12 did not touch becomes a fix-up task and is named here. In this run: none.

### The upgrade from `release/M11`: done 2026-12-24, all eleven steps green

From `release/M11` (`3ccad248`, schema 71) to `35c10f55` (schema 82), on a Mac, PostgreSQL 18.6 in a container of its own. `src`, `migrations`, `tools`, `api` and `package-lock.json` are the same in `1ed400fd`, so it counts for that commit.
Made-up data only: 1,653,091 rows, 106 clinics (103 in normal use, 1 in maintenance, 1 being deleted, 1 suspended). **The Mac was busy (load 8.3), so every time below is only a hint.** Never tried on AWS. The steps for an operator: `docs/runbooks/deploy-release.md`.
The scripts and outputs are not in the repository.

| Question | Result |
|---|---|
| Do all migrations run on filled data? | Yes, eleven of them (000072 to 000082), less than two seconds together. The longest: 000080 0.6 s, 000072 0.5 s, 000074 0.2 s |
| Does a clinic notice it? | During 73 to 82 a new lead waited up to 533 ms, everything else up to 156 ms, no error. 000072 was not in this measurement. **Behind a long transaction everybody who needs the table of clinics waits up to 5 s**, then the migration gives up; repeating it worked |
| Is the old data the same? | Row count and checksum equal in all 144 tables, over the columns of M11. **61 of the 144 were empty, so nothing is shown for them** (list below) |
| Is the schema the right one? | Equal to one built from empty; the new columns hold on old rows what the migrations say |
| Do old copies run on the new schema? | M11 on schema 82: session, change, feed, incoming message, export. Not tried: a fresh sign-in, two releases at the same time, and going back after the new release had written |
| Does the new release run? | Session of before, sign-in, change, merged, erased and held Contact, incoming message, export, clearing of old raw messages, both one-time commands, a sandbox. No message was sent out |
| Migrate stopped in the middle | On 71, 72, 78 and 81 the worker ends and the API says 503 on `/readyz`, but it still takes requests, so the load balancer must ask `/readyz`. A later release can accept an older schema again and would say nothing: M12-20-F1 |
| What a partner notices | An old cursor answers 410 `cursor_expired` once, as planned (M12-10) |

**The 61 empty tables, not tested:**
- `contact` (5): consent, contact_tag, external_ref, relationship, tag_definition
- `conversation` (1): conversation_identifier
- `deal` (3): deal_party, product, subject_link
- `iam` (2): break_glass_grant, operator_access_request
- `inbound` (15): connection_checklist, connection_health, connection_location, connection_request, contact_time_preference, contact_time_window, form_field_map, form_question, hosted_form, hosted_submission, meta_page_connection, meta_page_request, parked_notification, unmapped_answer, whatsapp_consent
- `inquiry` (6): attendee_link, bulk_job, bulk_job_item, inactivity_change, inactivity_preview, inactivity_preview_item
- `platform` (29): billing_notice, booking_external_link, field_definition, field_value_index, inquiry, inquiry_link, invoice, notification_duplicate_flag, notification_type, notification_type_location, referral_adjustment, referral_close, referrer, resource_time_off, rollup_dirty, rollup_served, saved_view, slot_reservation, sync_attention_item, tenant_bundle, tenant_bundle_payment, tenant_invoice, tenant_ip_allowlist, tenant_operator_access_location, tenant_sign_in_policy, unite_doctor_map, unite_visit_type_map, unite_window_state, usage_counter

## 7. For the owner

**Nothing blocks the close.** The two lines for the secret scan are answered (as the coordinator recorded it: asked for exactly these two, "Continue now, finish it", 2026-12-24).

**Blocks the first partner, not the release**

| # | Question | Recommendation |
|---|---|---|
| 6 | May the API text say that the list of webhook keys can be empty? It can be, for a blocked program | Yes, now, while no partner uses it |
| 16 | May staff enter an erased person again when the person comes back? May a partner's program? **Blocks only a partner whose program may create Contacts** (M12-02f-F4) | Staff yes, with a warning; programs no |
| — | Who is the first partner? Which public addresses for the docs and the API, which contact address, one fixed sending address? | Only you know |
| — | Only made-up data in a sandbox, and no published form there? | Yes to both |

**Blocks nothing**

| # | Question | Recommendation |
|---|---|---|
| 23 | The note to businesses about "new lead" automations: may it go out before the first deployment that businesses use? PROJECT_STATUS said "before the release"; we propose to change that, because the release is only a mark in git and there is nobody to tell yet. **Not answered** | Yes |
| new | Without the key for the list of erased people, older WhatsApp messages wait too. You were told on 2026-12-24 and have not answered | Leave it so: the key is on the list of required settings |
| 5 | PADR-099: how webhooks, sandboxes and gone records work for partners. Built, still "proposed" | Accept as written |
| — | PADR-042, amendment 1: the erasure list also knows WhatsApp ids and repeated erasures. Built | Keep |
| 7 | Let the jobs of one clinic start faster? Today about 2 a second | Yes |
| 9 | A renamed patient keeps the old name in a partner's copy of conversations. Our sample does not save the name | Leave it until a partner needs it |
| 10 | The note typed at an emergency access is not in the export, so a deletion loses it | Leave it so |
| 11 | A restore can put two real visits at one time. Both are kept, marked and listed | Accept |
| 12 | Two criteria of M12-06a have other words than planned | Accept |
| 13 | After a restore, a new visit from Unite gets its reminder but no confirmation; it stands only in the operator's list | Leave it so |
| 14 | The Lock button does nothing yet | Hide it |
| 17 | Warn before a new Unite connection that would bring 30 days of visits twice, and let the business go on? | Yes |
| 20 | May the job that finishes an erasure run while a clinic is closed for maintenance? | Yes |
| 21 | A check of what the connection role may read | Yes |
| 22 | Refuse to delete a clinic when the key store cannot be reached? | Yes, as built |
| 24 | Repair the upgrade gate (tag name; not compare a release with itself), M12-20-F3 | Yes |
| 25 | Row 21 of the Stage 06 list (feed lag, webhook health and alarms on dashboards) moved from M12 to M15. The coordinator's choice, **not answered** | Yes: the dashboards come with AWS in M15; nothing runs before |
| 26 | Changing a visitor of a booking (`PATCH /v1/bookings/{id}/attendees/{attendeeId}`) does not ask for the version, so two people can overwrite each other without a warning. To close M12 with it is the coordinator's choice, **not answered** | Close with it. Repair it before the first partner who changes bookings, because asking for the version later breaks a partner's program |
| 27 | No test checks that the API text lists `removed_from_scope`; that the entries are sent is tested. The coordinator's choice, **not answered** | Accept |
| — | May partners see Deals and tasks? May a program ever see sensitive, health or clinical fields? | Later; never |
| — | How long to keep raw Meta leads and website entries? | 30 days |
| — | Call limits per plan: build them, or take the unused number out of plan 2? | Take it out until built |
| — | Two more rules in the database check: `tenant_self` only reads; who may call the remover role | Yes, with the next migration there |
| — | Measure the real first load of the start page instead of one file (566.77 of 570 kB used) | Yes |
| — | 10 new clinics per internet address a day; signup settings in configuration | Confirm both |
| — | The isolation gate in fewer round trips to the database (M12-24) | Yes, option 1 |

**Answered:** 1, 2, 3 (2026-12-22), 8 (570 kB, 2026-12-23), 15 (PADR-100 accepted, 2026-12-23), PADR-101 (M16).
**Answered on 2026-12-24, "Yes to all":** the list of erased people moves with a clinic (PADR-042, amendment 2; `05f` section 37); item 19, hold a new Unite visit of an unknown person when the key is missing, with the notice above the calendar and the mark in the API; the full run before a merge is made on GitHub.
Item 4 was not needed. Item 18 does not exist.
**Shown in chat, no separate answer:** the `db-catalog.ts` lines of M12-09, the `oasdiff-ignore.txt` lines of M12-10, M12-11 and M12-25b. They stay written like that.

**The owner was not asked separately:** the `oasdiff-ignore.txt` lines of M12-19 (`tenant_kind`, #262) and of M12-02b (`after_restore`, two routes, #263).

## 8. How it is closed

1. This note, `PROOFS.md`, `STAGE17.md`, `PROJECT_STATUS.md`, the runbook and the boxes of the task file: one pull request, documents only.
2. The last full run (all checks, browser tests, secret scan of every branch) is made by hand on this close commit; its number stands in the text of the tag `release/M12`. Without a green one there is no tag.
3. When it is green: `git push origin origin/main:prod` (fast-forward), then the annotated tag `release/M12` with the number of the run in its text.
4. If it is red: no tag and no `prod`. What is red gets repaired first, and this note says so.

Next: M16 (`docs/build/TASKS-M16.md`). First free migration number: 000083. Next decision number: PADR-102.
