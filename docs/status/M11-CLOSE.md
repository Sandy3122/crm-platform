# M11 Signup, plans, usage, lifecycle — close note (2026-12-22)

**Current state: BUILT, close in progress.** Every M11 task is merged into `main` except M11-14 (offboarding, PR #242
in review, migration 000071) and this task (M11-17, branch `m11-17-exit`). Still to do before `release/M11`: merge
PR #242 and this branch, the independent review of the whole milestone, and the milestone-close browser run
(`npm run ci -- --browser` or the dispatched GitHub run). Those three are the orchestrator's steps, not this
branch's. Task file: `docs/build/TASKS-M11.md`. Everything was built under the owner's standing instruction of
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
| M11-14 | Offboarding in five steps with the human gate, the deletion role `crm_deleter` | #242 (in review) | 000071 (in the PR) |
| M11-15 | Self-serve signup backend (`/v1/signup/options`, `/start`, `/verify`) through the same provisioning command | #241 | 000070 |
| M11-16 | Screens: billing (part A, #233), standing bar, `POST /v1/locations` and first-run checklist (part B, #236), signup pages (part C, #240) | #233, #236, #240 | — |
| M11-17 | Exit test signup-to-first-message, re-runs, status files, this note | this branch | — |

## 2. The exit test and the proofs

`test/m11-exit-signup-to-first-message.test.ts` (7 tests, 3 runs in a row green) runs the whole path on the real API
and worker compositions with the Gallabox fake: signup through the real routes, WhatsApp connected and its template
made sendable, a patient added and writing in, the first template message refused without marketing consent
(`consent_missing`, nothing recorded or sent) and sent with it (worker -> fake, then `sent` by webhook, counted in
usage). Plan 1's Location cap refuses the fourth Location. A second signed-up clinic sees none of it. No personal
data in any log line.

Re-runs (one run, all green): the plan-limit, usage, billing, suspension, lifecycle and maintenance tests on the
controllable clock, the A5 proof, restore-full and signup: 11 files, 158 tests.

Proof labels: no label changes. A3 and A5 stay PARTIAL – criteria met except milestone-bound gaps. Their gaps "webhook
endpoint marked failing" (A3) and A5 (2) "visibility filtering, `merged_into`, scheduled purge" are relabelled to
**M12** in `docs/status/PROOFS.md` (owner decision 2). A5 (1) is PASS (M11-13, proof-runner 5 of 5).

## 3. Accepted gaps (from the task file; none critical, none high open)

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
- M11-15: a provisioning failure after the code was used needs `create-tenant --resume` (no automatic retry); the
  self-serve audit row says actor `operator` with handle `self_serve`; countries, cap and hosting country are
  configuration, not a settings table (recorded deviation).
- M11-16: Locations have no address lines and make no change-feed entry; "Add a Location" shows to every admin who can
  read Members; the server gives one 401 for wrong, used and expired codes.

## 4. Follow-ups for M12

- A3: outbound webhook endpoint marked failing after the 15 s timeout, per endpoint, on the real sender (PADR-050).
- A5 (2): per-record visibility filtering on the feed, `merged_into` on merge entries, a scheduled purge job.
- From M11-14 (PR #242, recorded in its task-file entry): secrets held by pending WhatsApp and Meta setup requests are
  not removed at step 5; files under a tenant's folder may stay when there is no files helper and no export row; the
  identities of a deleted tenant stay until an M12 cleanup (no role may delete `iam` rows today).

## 5. Owner actions

1. Release note: deploy with `CRM_SIGNUP_DAILY_CAP=0` (signup closed) and raise it only when no copy of the previous
   release is running (an older copy does not know a code's purpose).
2. Deploy note: run the role bootstrap (`tools/db/bootstrap.ts`; `npm run setup:dev` in development) BEFORE `migrate`
   in every environment: migration 000071 needs the role `crm_deleter` and stops without changing anything if it is
   missing. Give the role its password like the other roles.
3. Run `set-plan` only after the previous release's copies have drained (they read plan1 from code).
4. A tenant move makes the Location primary key `(tenant_id, id)` permanent (runbook note of M11-12).
5. The S3 adapter for the files helper (infrastructure, AWS): until then exports are off in production.
6. Q-052 (online payment provider) stays open; billing runs on the manual adapter (PADR-097).
7. The holding reply's wording in Arabic and Hindi (and any other pack language).
8. Every decision taken as recommended on 2026-12-22 (task file, "Owner decisions" 1-9 and the per-task decisions of
   M11-13 and M11-15) can be reversed.

## 6. Still to do for the close (orchestrator)

1. Merge PR #242 (M11-14) and then this branch into `main`; update M11-14 in the task file, `STAGE17.md` and
   `PROJECT_STATUS.md` after that merge.
2. Independent review of the milestone (`independent-reviewer`): no critical or high gap open.
3. The milestone-close browser run (not run by this task).
4. `release/M11`: fast-forward `prod` from `main` and tag, when 1-3 hold.
