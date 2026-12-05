# M3 close — Unite adapter, simulator first (2026-11-14)

**Status: M3 is built, and it IS merged into `main` — pull requests #82 (`7e482e8`, 2026-11-14) and #83 (`470e915`, 2026-11-15); the branch `m3-unite-adapter` was retired to the tag `archive/m3-unite-adapter`. It is NOT released to `prod`, and it is NOT go-live ready: the live proofs under Q-046 B are the owner's action and have not been run. No write was ever sent to Unite and no money endpoint was ever called; the only live calls were the read-only sandbox reads of M3-17 (section 4, gap 2).** All 17 tasks have code, tests and reviews.

*Corrected 2026-12-05: this line used to say "NOT merged into `main`", which `git log main --merges` had already contradicted since 2026-11-15. Everything about go-live readiness still stands: merged into `main` is not the same as proven against the live Unite.*

Written by the main session (Claude Code). Facts come from `git log`, `docs/build/TASKS-M3.md`, `docs/status/PROOFS.md` and the runs named below, all on 2026-11-14. The plan was drafted with an Opus planner from a `context-scout` brief; every owner decision in the plan was taken as recommended under your standing instruction of 2026-11-14.

## 1. What was built

| Task | What |
|---|---|
| M3-01 | `POST /v1/search` for Contacts; a Contact is written to the search index in the same transaction as every change (it never was); the add-person picker uses the route; deadlock and serialization failures answer a retryable 503 |
| M3-02 | PADR-079 drafted (PROPOSED); the Unite status codes fixed to PADR-027's seven (the old list was wrong); one async `UniteApi` interface |
| M3-03 | secret-store seam; migration 000034 (six tables) |
| M3-04 | the Unite HTTP client (token refresh, the 401 rule, typed errors, size limits, no URL or key in any error) |
| M3-05 | admin routes: create, rotate, pause and resume, bind and unbind a Location, visit-type map |
| M3-06 | `unite.poll`: paced, complete-snapshot-only, mass-absence guard, first-load flag |
| M3-07 | the sync entry into Scheduling and the applier (PIN, doctors, visit types, status map, first load with no events) |
| M3-08 | absence never cancels; rebook linking; attention queue; the engine's 10-minute minimum hold |
| M3-09 | `unite.write`: operation records, reconcile before resend, the three outcomes |
| M3-10 | `unite.watch`: one absence alert per Location, the daily contract check, alerts as log events and counters |
| M3-11 | paced slots and clinic-scoped patient search services |
| M3-12, 13 | the Unite settings page; the attention queue (routes and the Needs attention screen); `sync_state` on every booking answer and the badge in the booking sheet; confirms for Mark attended and Mark no-show |
| M3-16 | re-runs, the independent review, this note |
| M3-17 | the adapter checked against the vendor documents and the live sandbox (reads only): wire names, the cancelled list, patient search, the environment guard, the `initial_token` credential field |
| M3-14, 15 | A9 on product code (19 criteria mapped to database-backed tests); the simulated clinic day |

Migrations on the branch: 000034 and 000035, both committed under your standing authorisation, both reviewed by `migration-reviewer` (000034: 2 mediums and 5 lows, 000035: 1 medium and 8 lows; all fixed). `migrations/current.sql` is empty.

## 2. Gates and reviews

Full local `npm run ci` on 2026-11-14 (with nothing else running): lint, types, boundaries, repo rules, knowledge index, dependency audit, migrations and catalog, web build, web accessibility, contrast, keyboard, network and right-to-left specs, telemetry privacy test and OpenAPI lint all PASS. **Two reds:** (1) **the web bundle budget: all JavaScript is 410.54 kB against 395 kB (15.54 kB over; 7.04 kB over before M3, 8.50 kB from the Unite settings page and the queue). It is your budget to change; it was not raised.** (2) One test of `unite-clinic-day` failed once under the full parallel load (the change-feed numbering wait ran out); the wait was widened and the whole backend suite then ran clean: **149 files, 2365 tests passed**. The same file passed alone four times. Not run here: GitHub Actions (blocked by billing), so no green remote checks exist. The oasdiff check is GitHub-only and was not run.

Re-runs: A1, A3, A4, A8 and A9 five times in a row, green (8 files, 347 tests); A9 and the others keep their labels (`docs/status/PROOFS.md`).

Reviews: `isolation-auditor` on M3-01 (2 mediums, fixed), on M3-05 to M3-07 (6 mediums; M1 to M4 fixed with tests; M5 and M6 are gaps 1 and the smaller list below) and on 000035, the attention routes, the write runner, the watch and the query services (2 mediums in `write.ts` and 6 lows, the mediums and four lows fixed with tests); `migration-reviewer` twice (000034: 2 mediums and 5 lows; 000035: 1 medium and 8 lows; all fixed); `ui-reviewer` on the picker, M3-12 and M3-13 (no open high or medium after the fixes); the independent milestone review (7 findings, all fixed with tests). Mutation checks were run on every new rule: each one failed a named test when broken and was restored. **The write-runner fencing and the new error counter have no mutation check of their own** (the fencing is exercised through the finished-operation tests).

## 3. Exit criteria (claude/14 §4 M3)

| Criterion | Evidence | Verdict |
|---|---|---|
| A9 on product code | `docs/status/PROOFS.md` "M3 re-run": 19 criteria against database-backed tests | PROVEN against the simulator; the live half is open |
| A simulated clinic day end to end: front-desk edits, cancel-and-recreate, outage and reconnect, conflicts to the staff queue | `test/unite-clinic-day.test.ts`: 10 steps through the real work kinds, the real HTTP client over a local fake, the secret store and real binding; green five times in a row | PROVEN |
| Live proofs under Q-046 B | owner action; needs the clinic's written agreement | OPEN (go-live prerequisite) |

## 4. Gaps, critical first

**No critical gap is open for the simulated exit. These need the owner:**

1. **An erased patient comes back.** Erasure deletes the PIN reference. The next NEW appointment for that PIN creates a fresh Contact from Unite's name and mobile. The erasure ledger's fingerprint check does not cover the PIN yet. Recommendation: key a fingerprint of (connection, clinic, PIN) in the ledger and send a matching new appointment to the attention queue (`erased_patient`). Fix before the first real tenant. (Isolation audit M5.)
2. **The wire names were wrong and are now checked (M3-17).** On 2026-11-14 and 15 the vendor's documents arrived and the owner's sandbox credentials made read-only calls possible. The client now follows the document and the sandbox (`docs/status/UNITE-CONTRACT-GAPS.md`): field names, token life in minutes, dates-only list windows, the cancelled list, slots, patient search, and a guard that refuses a token whose environment is not the connection's. The writes (create, update) are built from the document and have not been sent to the sandbox.
3. **The contradicted vendor behaviours are settled by the sandbox.** A cancelled appointment leaves the default list and appears only in the cancelled list (`include_cancelled_appointment=true`), so every window is read twice; the update needs the patient part, which the client takes from the EMR's own patient record. What is still open is in section O of that register (visit types have no source, name search, duplicate patients on create).
4. **The secret store has no production implementation.** In-memory and local-file only (the local file is refused in production). The AWS Secrets Manager store is a go-live item (infrastructure is the owner's). PADR-041 says "UAE region" while the deployment is in Mumbai.
5. **No staff route sends a write to Unite.** PADR-061 keeps the staff buttons at 422 on a Unite Location, so `unite.write` is machinery for workflows and the assistant (M6, M9). The staff availability route is unchanged (422); `listExternalSlots` and `searchExternalPatients` are services without a route until their callers exist.

**Smaller items** (none blocks the merge): no test yet for the refusal of a sync update on a booking that holds a Scheduling slot (an invariant, not a user path); the Unite alerts are log events and counters only (nothing pages anyone); a poll that cannot find its credential configuration holds quietly; the cached Unite client keeps its token across a credential rotation; the stale-snapshot check takes no lock (an event can fire twice in a rare race); `query.ts` takes the clinic and the client from its caller and its lease release is not ownership-checked; the authorize call sends the app key in the URL query (not confirmed as a vendor requirement; needs the sandbox); an unhealthy connection stays held until an admin resumes it (rotating the credential does not clear it); `UniteNotConfigured` holds a poll quietly with no alert; the poll moves `unite_connection.version` without a change-feed entry; the cached Unite client keeps its token across a credential rotation until the vendor answers 401; the secrets-boundary scan misses `const { reveal } = store`; an attention item's feed entry always has origin `user`; the resolve route checks `integrations.manage` tenant-wide, not per Location; the catalog check does not cover views (a change to `tools/checks/` needs your approval); creating a connection puts the secret before the commit (an orphan on a commit failure); Contacts created in a first load carry feed origin `sync`, not `import` (PADR-079 reworded to say so).

M2's open list (`docs/status/M2-CLOSE.md` §6) still stands: the oasdiff line, PADR-076 to 078, the Contact search route (now built, M3-01), step-up before break-glass.

## 5. Owner-decision list (one list; recommendation first)

| # | Decision | Recommendation |
|---|---|---|
| 1 | Accept PADR-079 (first load, the sync entry, the mapping rules) | Accept |
| 2 | The erased-patient rule (gap 1) | Build the fingerprint and the attention item before the first real tenant |
| 3 | PADR-041: the secret store's region (UAE or the deployment's) | Amend to the deployment region at the next decision session |
| 4 | The live proofs of Q-046 B with the clinic's written agreement | Schedule them before go-live; they decide the production behaviour of the two lists, a live write test (writes stay off until then), the empty-window answer (O9) and the remaining open questions of the register |
| 5 | The AWS Secrets Manager implementation | A go-live task with the AWS accounts |
| 6 | Finance (Q-055): the consume-once redesign | Decide at the first Unite production consumer; M3 only keeps the simulator side |
| 7 | The web bundle budget | **Decided by the owner on 2026-11-15: raised to 420 kB** (`apps/web/package.json`); done |
| 8 | Confirm that the database migrations 000034 and 000035 were committed under your standing authorisation of 2026-11-14 (it is recorded only in the agent notes) | Confirm |
| 9 | Set `UNITE_SANDBOX_URL` to `https://ucexternalapiprod.uniteuae.care` (the host Unite's own Explorer uses for the sandbox; the token says `TEST`), and rotate the App Key and the portal password if the earlier consolidated note was shared | Do both; the environment guard protects the CRM either way |
| 10 | Merge the branch (one pull request; GitHub Actions is blocked by billing, so no green checks exist), then release `prod` with the tags `release/M1`, `release/M2`, `release/M3` | After item 1 of M2's list, item 7 here and the local gate run in section 2 |
| 11 | Accept the amendments to ACCEPTED decisions, all PROPOSED in `docs/decisions/05f_*.md`: PADR-079 Amendment 1 (§13.1), PADR-046 (§13.2), PADR-047 (§13.3), PADR-046 sync schedule (§13.4) | Accept |
| 12 | The first-load rule was taken as recommended AND widened: an appointment that arrives already cancelled and was never known is not tracked in any poll (not only a first load); a visit booked and cancelled between two polls leaves no trace | Accept |
| 13 | Visit types are not needed at launch (every synced booking uses the fallback service) until Unite says where a visit type can be read | Accept |
| 14 | The sync schedule is chosen per connection by an administrator (continuous, at set times, only on "Sync now"), default unchanged (§13.4) | Accept |
| 15 | Agree a live WRITE test with Unite before the live-write switch is ever turned on; before that, gate the switch per connection (isolation audit L3) and fix the unknown-outcome filing | Schedule with the live proofs |
| 16 | Ask Unite (register O1 to O6, O9, O10) | Send the list with the live-proof request |

## 5b. M3-18 (2026-11-15): the simulator, the poll and the first load now follow the real contract

What changed after the vendor documents and the sandbox (register: `docs/status/UNITE-CONTRACT-GAPS.md`):

- **Two lists, two paced calls.** `UniteApi.getAllAppointments` reads ONE list per call (`{ cancelled: true }` for the cancelled list); `readBothLists` merges them; the poll, the daily check and the write runner's fresh read use it through the pacer. If either read fails the window is unknown. Cancellations are changes, not absences (test: ten live appointments all cancelled give ten changes and no mass-absence alert).
- **Already-cancelled appointments we never knew are not tracked** (no Contact, booking or link), in a first load and in later polls. This widens the owner's recommended answer ("on a first load") on purpose: the windows overlap, so a skipped appointment would otherwise be created by the next window's poll. A cancellation of a known appointment is still followed. Cost: a visit booked and cancelled between two polls leaves no trace.
- **Simulator and local fake follow the contract**: live and cancelled lists (`vanish` kept only as a fault), doctor-less appointments, `Exception` answers (fault `request_refused`), a fault on the cancelled list only, the vendor mobile form, and a create without a PIN that finds the patient by name and mobile (a different spelling makes a duplicate patient). Synthetic fixtures shaped like the sandbox answers: `test/support/sandbox-shapes.ts`; the fake builds every answer from them; `test/unite-sandbox-shapes.test.ts`.
- **Writes stay unsent, by two locks.** A live-write switch (`writesEnabled`, default OFF in `registerUniteKinds`): a requested write goes to a person at once (`writes_not_enabled`) and does not hold the poll; a scan test (`test/unite-writes-guard.test.ts`) shows no product code names `requestExternalWrite` or the write work kind. No write has ever been sent to Unite.
- **Decision records**: PADR-079 Amendment 1 (§13.1), PADR-046 amendment (§13.2), PADR-047 amendment (§13.3), all PROPOSED, in `docs/decisions/05f_*.md`.
- **Credential form**: optional write-only `initial_token` field and a clear environment label (sandbox: test data only; production: real clinic data) on the settings page.
- **Mutation checks** (rule broken on purpose, named tests failed, restored): the skip rule, the write switch, the two-list read.
- **Plain-words explanation of the whole integration**: `docs/architecture/UNITE_INTEGRATION_EXPLAINED.md`.

Taken as recommended under the standing instruction: first-load skip (above), visit types not needed at launch (fallback service), two reads per window. **Left to the owner: the bundle budget** (a gate change is never automatic).

Still open for Unite (register section O): visit type source, name search, how a create can name a patient, the meaning of `modifieddatetime`, the complete status list, rate limits and the production host. The RefreshToken call has only run against the local fake (a live refresh needs the owner's say-so).

## 5c. M3-19 (2026-11-15): the sync schedule is configurable

On the owner's instruction, each connection has a sync mode chosen on the Unite settings page by a user with `integrations.manage`: keep in step all day (default, unchanged), at set times (times and weekdays in each Location's own time zone), or only when "Sync now" is pressed; "Sync now" works in every mode (once in five minutes). Migration 000036 (four columns, expand only), `src/platform/unite/schedule.ts` (pure, DST-tested), the poll and the watch honour it (the no-news alert waits the longest planned gap plus 90 minutes, and is off for manual; no daily check for manual), two routes (`sync-schedule`, `sync-now`) with OpenAPI, tests (17 pure, 8 API on the database including 404 isolation and permissions, 3 poll, 4 watch), and the screen. Decision: PADR-046 amendment §13.4 (PROPOSED).

## 5d. Review fixes after the M3-18 reviews (2026-11-15)

Isolation audit: no high or medium. Fixed: the reconcile after a lost create no longer matches a CANCELLED appointment (test); an operation that is already past `pending` when the write switch is off is filed as an unknown outcome, not a conflict (test); the guard scan now covers `src` and the web app, names the switch, and has mutation cases. Independent review: the second read of a run now waits for its pacer turn instead of sending the window back when another worker took it (test with a real competitor); an empty window answered `Success` with no data is an empty list (test); the owner list, the proof wording and the plain-words document were corrected. **Kept as known gaps** (none blocks the merge): the live-write switch is process-wide, not per connection (before the first live write); the fingerprint has no end time (O10); an oversized cancelled list re-reads the live list at each split level; the no-news alert watches only the `near` window; the Unite error classes still live in `simulator.ts`.

**Known lows after the last UI re-check** (none blocks the merge): N1 the refusal wording of Sync now when the server says not healthy always reads "Resume the connection first" (the screen already disables the button when the page knows better); N2 Latin parts (times, GMT offset) inside a right-to-left sentence are not wrapped in direction isolates; N3 the list card says "Last success" while the panel says "Last synced"; N4 the typed times are sorted on save, not on leaving the field; the scheduled-mode help does not say in words that fewer times mean an older copy (manual does). **Known lows of the schedule audit**: a mode change brings windows forward without the five-minute limit (bounded by the pacer, audited); a failing read under manual keeps retrying on a backoff; a schedule saved while an old build runs is ignored by it until replaced.

**Browser gate on this machine (2026-11-15):** `npm run ci` ran every gate green except the browser step, where the local dev server stalled (connection resets, 30-second timeouts on different tests in each run: 6 failures in the full run, then 7 in a rerun of the Unite spec that took 1.2 hours). In the last reruns the browser itself failed to start (`browserType.launch` timed out after 180 seconds) and axe analysis hung, on pages this work never touched (calendar, deals, roles). Each failed test that was run alone on a healthy moment passes (for example the "create: the environment is told in words" test: 2 of 2 in 6 seconds). The Unite spec had passed 92 of 92 in 1.7 minutes earlier the same day. This should be repeated on a quiet machine or in GitHub Actions once billing allows.

## 6. Project Knowledge documents to update at the next `/sync-knowledge`

PADR-079 rows in the decisions index and the locator; `docs/status/PROOFS.md` A9 (section "M3 re-run") to 06b; the new routes and `sync_state` in the API contract notes; AGENTS.md "next number" is PADR-080.

Sandbox credentials and the e-mail thread: you offered them; they are not in `.local/` yet. When they arrive, only read-only calls to the sandbox host will be made, the key goes only into the local-file secret store, and nothing is ever sent to the production host. That is what settles the unverified wire names (gap 2).

Current session: M3-16 Re-runs, independent review, close note
Next session: M4 planning (`/plan-milestone M4`), after the owner's decisions in section 5
