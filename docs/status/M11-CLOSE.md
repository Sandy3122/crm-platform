# M11 Signup, plans, usage, lifecycle — close note (2026-12-22)

**Current state: DONE, ready for `release/M11`.** Every M11 task is done (M11-01 waived), the independent review passed and
its high findings are answered (M11-18, #247), and the milestone browser run is green (section 6). `release/M11` is a
marker in git: nothing is deployed. Task file: `docs/build/TASKS-M11.md`. Everything was built under the owner's standing instruction of
2026-12-22 ("no approvals"); every owner decision was taken as recommended and can be reversed (task file, "Owner
decisions").

## 1. What was built, per task

| Task | What it does | PR | Migration |
|---|---|---|---|
| M11-01 | Own-words check: waived by the owner's instruction, recorded as a waiver, not a score | — | — |
| M11-02 | Plans as data (`platform.plan`, `platform.tenant_plan` with a bounds trigger), the operator command `set-plan`; a tenant with no row is plan1 | #225 | 000063 |
| M11-03 | Location and staff-seat caps through the one plan-limit check, before the work starts (403 `plan_limit_reached`) | #226 | — |
| M11-04 | `GET /v1/usage`, notices at 80/95/100 % (Task and e-mail, daily at 100 %), 7-day grace, WhatsApp volume by category | #227 | 000064 |
| M11-05 | Settings > Usage and plan screen | #228 | — |
| M11-06 | Billing behind one port, manual adapter: bundles, invoices from one platform sequence, renewal reminders 30/7/1 days, decision-due list | #229 | 000065 |
| M11-07 | Suspension behaviour: transactional reminders keep going, marketing holds, one holding reply per conversation per 24 h, admins read-only (PADR-098) | #231 | 000066 |
| M11-08 | Lifecycle commands (suspend, reactivate, extend, maintenance) with an allowed-transition matrix in code and in the database, audited | #232 | 000067 |
| M11-09 | Maintenance: writes 503 with Retry-After, reads work, paused work and inbound processed after reopening | #234 | — |
| M11-10 | The one files helper (AES-256-GCM, local adapter; S3 seam not built) | #230 | — |
| M11-11 | Tenant export (PADR-030 format) through the files helper, `exports_per_day`, download through the API | #235 | 000068 |
| M11-12 | Restore and move, part 1: configuration, contacts, companies | #237 | 000069 |
| M11-13 | Restore and move, part 2: everything else, derived data rebuilt, A5 (1) real write paths | #238 | — |
| M11-14 | Offboarding in five steps with the human gate, the deletion role `crm_deleter` | #242, #245 (outside messaging removal tests); catalog rule abd1ca8b | 000071 |
| M11-15 | Self-serve signup backend (`/v1/signup/options`, `/start`, `/verify`) through the same provisioning command | #241 | 000070 |
| M11-16 | Screens: billing (part A, #233), standing bar, `POST /v1/locations` and first-run checklist (part B, #236), signup pages (part C, #240, #244), accessibility fixes (#248) | #233, #236, #240, #244, #248 | — |
| M11-17 | Exit test signup-to-first-message, re-runs, status files, this note | #243 | — |
| M11-18 | Fixes from the independent review: call list after a restore, acknowledged deletion, signup cap signal | #247 | — |

## 2. The exit test and the proofs

`test/m11-exit-signup-to-first-message.test.ts` (7 tests, 3 runs in a row green) runs the whole path on the real API
and worker compositions with the Gallabox fake: signup through the real routes, WhatsApp connected and its template
made sendable, a patient added and writing in, the first template message refused without marketing consent
(`consent_missing`, nothing recorded or sent) and sent with it (worker -> fake, then `sent` by webhook, counted in
usage). Plan 1's Location cap refuses the fourth Location. A second signed-up clinic sees none of it. No personal
data in any log line.

Re-runs (one run, all green): the plan-limit, usage, billing, suspension, lifecycle and maintenance tests on the
controllable clock, the A5 proof, restore-full and signup: 11 files, 158 tests.

Full `npm run ci` on this branch (2026-12-22): lint, types, boundaries, repo rules, knowledge index, dependency audit,
tests (363 files, 5,918 tests), web build, bundle budget, telemetry privacy and OpenAPI lint green. One red, not caused
by this branch: "migrations + catalog" checks the SHARED development database `crm_dev`, which already holds M11-14's
migration 000071 (applied from the M11-14 work: "Already up to date"), while this branch's `tools/checks/db-catalog.ts`
does not yet list M11-14's `provisioner_lifecycle` policy change and `work_item.runs_when_offboarding` (2 problems).
This branch has no migration and nothing that names offboarding. After `main` (with #242, #244, #245) was merged into
this branch the full `npm run ci` was run again (2026-12-22): **every gate green**, catalog OK, 366 files, 5,947
tests.

Proof labels: no label changes. A3 and A5 stay PARTIAL – criteria met except milestone-bound gaps. Their gaps "webhook
endpoint marked failing" (A3) and A5 (2) "visibility filtering, `merged_into`, scheduled purge" are relabelled to
**M12** in `docs/status/PROOFS.md` (owner decision 2). A5 (1) is PASS (M11-13, proof-runner 5 of 5).

## 3. Independent review and gaps

Independent review (2026-12-22, `independent-reviewer`, on 7c700672): **PASS WITH FOLLOW-UPS**. The three exit criteria
are proven. It found two high gaps and one medium; M11-18 (PR #247, no migration) answers them. That change had its own
isolation audit (safe to merge) and correctness review (a resumed restore could leave a booking off the list: fixed,
then cleared on re-check).

1. High, patient safety: restore and move set up no reminders again and told nobody. **Now:** every restore or move
   prints a call list of ALL the clinic's future active bookings (ids and start times only), marks the ones this run put
   back, and warns in plain words. Runbook: `docs/runbooks/restore-tenant.md`. **Still open:** the automatic re-arm of
   PADR-058 D 4 ("re-arm each at most once if the reminder time is still ahead; otherwise call list") is not built, so
   only half of that accepted decision exists. A person must check every listed booking by hand.
2. High, data loss: offboarding step 5 deleted data the export does not carry. **Now:** it refuses
   (`export_incomplete`) unless the operator adds `--accept-data-not-in-export`; the acceptance is recorded in the
   offboarding event and compared again on a resumed run. The one list is `src/platform/export/not-exported.ts`, and a
   catalogue test fails when a table or column is in neither the export nor that list. **Still open:** the export itself.
3. Medium: one person could use up the daily signup cap unnoticed. **Now:** `signup.cap_reached` is logged (one line per
   reason, hour and process) and a new limit allows 10 new clinics per client address in 24 hours.

Accepted gaps:

- M11-02: rate limits stay on code values (read before the database); `set-plan` only after the previous release's
  copies have drained.
- M11-03: an active staff Membership with a past `expires_at` would skip the seat check on re-invite (never set today);
  a refused invite still uses one hourly invite token; no test that an operator Membership takes no seat.
- M11-04: a failing send part-way may mail an admin twice on retry; on deploy day an old copy may send a second 100 %
  e-mail; `webhook_endpoints` and `tags_per_contact` show `current: null`.
- M11-06: one platform-wide invoice sequence lets a tenant estimate platform volume from gaps (PADR-097 point 2).
- M11-07: work queued before this release keeps the old "hold while suspended" flag; the holding reply is English only
  (other languages need the owner's wording).
- M11-08: a failed admin-notice queue after a lifecycle change logs `tenant.lifecycle_notice_failed` (no resend command);
  `provisioner_create` still lets the provisioning role insert a tenant row in any state.
- M11-10/11: production has no files helper until the S3 adapter exists, so exports answer 503 in production; an export
  reads page by page (not one snapshot) and holds a download in memory; message bodies, workflows and audit value rows
  are not exported.
- M11-12/13: memberships and service clients are never restored (invite again, reconnect); booking doctor links and
  occupancy are not exported; on a move the Unite links wait for a reconnect, and the first Unite load after that may
  make a second booking for an appointment the move already brought (data quality, no patient message); a re-run
  restore after the roles batch leaves a restored role with fewer permissions; a data-migration step exists only as a
  test step.
- M11-18: the signup counter sits in a metrics registry nothing exports yet, so the log line is the only live signal;
  `sourceKey` now also groups IPv6 addresses by /64 for the existing signup request and verify limits; the call list is
  long for a big clinic on purpose (more calls, never a missed patient).
- M11-15: a provisioning failure after the code was used needs `create-tenant --resume` (no automatic retry); the
  self-serve audit row says actor `operator` with handle `self_serve`; countries, cap and hosting country are
  configuration, not a settings table (recorded deviation).
- M11-16: announcements were checked by recording the live region, not with a real screen reader; a pop-up notice may
  also read out its button names; Locations have no address lines and make no change-feed entry; "Add a Location" shows to every admin who can
  read Members; the server gives one 401 for wrong, used and expired codes.

## 4. Follow-ups for M12

- A3: outbound webhook endpoint marked failing after the 15 s timeout, per endpoint, on the real sender (PADR-050).
- A5 (2): per-record visibility filtering on the feed, `merged_into` on merge entries, a scheduled purge job.
- From M11-14 (PR #242, recorded in its task-file entry): secrets held by pending WhatsApp and Meta setup requests are
  not removed at step 5; files under a tenant's folder may stay when there is no files helper and no export row; the
  identities (and e-mail addresses) of a deleted tenant's people stay until an M12 cleanup (no role may delete `iam`
  rows today).
- From M11-08 (never tightened): the `provisioner_create` policy (000001) still lets the provisioning role insert a
  tenant row in any state; tighten it to `provisioning` only (catalog change).

- Named build tasks to plan first in M12, so they do not fall between milestones (the B11 drill only tests, it builds
  nothing): (a) the reminder re-arm after a restore or move (PADR-058 D 4); (b) the tenant export carries message bodies,
  workflows, audit value rows and the other entries of `not-exported.ts`. Both before the first real restore or
  offboarding.

## 5. Owner list (actions and decisions)

1. **Patient safety:** a restore or a tenant move sets up no reminders again (section 3). Until the re-arm is built,
   someone must work through the printed call list after every restore or move.
2. Release note: deploy with `CRM_SIGNUP_DAILY_CAP=0` (signup closed) and raise it only when no copy of the previous
   release is running (an older copy does not know a code's purpose).
3. Release note: run the role bootstrap (`tools/db/bootstrap.ts`; `npm run setup:dev` in development) BEFORE `migrate`
   in every environment: migration 000071 needs the role `crm_deleter` and stops without changing anything if it is
   missing. Give the role its password like the other roles.
4. Exports, restore and offboarding are development-only until the S3 adapter of the files helper exists in production
   (infrastructure, AWS): the export routes answer 503 in production today.
5. A deleted tenant's identities and e-mail addresses stay until the M12 cleanup.
6. Secrets held by pending WhatsApp and Meta setup requests stay after offboarding (M12).
7. **Decision needed (not decided here):** M11-15's recorded deviation: self-serve countries and the daily cap live in
   configuration (`CRM_SELF_SERVE_COUNTRIES`, `CRM_SIGNUP_DAILY_CAP`, `CRM_HOSTING_COUNTRY`), not in the
   operator-activated platform setting PADR-021 and PADR-060 describe. Either accept it (a 05f amendment) or ask for the
   settings table.
8. Run `set-plan` only after the previous release's copies have drained (they read plan1 from code).
9. A tenant move makes the Location primary key `(tenant_id, id)` permanent (runbook note of M11-12).
10. Q-052 (online payment provider) stays open; billing runs on the manual adapter (PADR-097).
11. The holding reply's wording in Arabic and Hindi (and any other pack language).
12. On a move the Unite links wait for a reconnect, and the first Unite load may make a second booking (M11-13
    decision 8).
13. Deleting a clinic loses data its export does not carry (section 3, item 2). Do not accept that for a real clinic
    until the export is complete.
14. Set `CRM_HTTP_TRUST_PROXY_HOPS` correctly in production. If it is wrong, every visitor looks like one address and
    signup stops at 10 clinics a day.
15. Confirm the limit of 10 new clinics per client address in 24 hours (chosen by the builder of M11-18).
16. Every decision taken as recommended on 2026-12-22 (task file, "Owner decisions" 1-9 and the per-task decisions of
    M11-13 and M11-15) can be reversed.

## 6. How the milestone was closed

1. Independent review: PASS WITH FOLLOW-UPS, answered by M11-18 (section 3).
2. Browser runs on `main`: run 51025099903 had 8 failures, all specs waiting on things M11 moved (fixed in #246). Run
   51043338361 was green (2,254 tests). A last re-review of the signup screens then found that a refused code sent with
   Enter was silent for screen readers, and that #246 had dropped the check for it; #248 fixes that and puts a check
   back. Because #248 changed screens, the whole browser suite ran again: GitHub run 51058682120.
3. Two tests that failed by chance were made steady, with no product change: `test/alerts.test.ts` (a random id could
   contain "971", #246) and `test/unite-write.test.ts` (a random retry delay could be exactly 0, #247).
4. `release/M11`: `prod` fast-forwarded from `main` and tagged.
