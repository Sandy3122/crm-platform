# Tasks — M11 Signup, plans, usage, lifecycle

Status: APPROVED 2026-12-22 under the owner's standing instruction of that day ("use the orchestrator and complete the
milestone as soon as possible with utmost quality; you do not need to ask for any approval; never stop for
approvals"). Every owner decision below is taken as recommended and recorded as such; the owner can reverse any of
them later. Source: `docs/knowledge/claude/14_CRM_LAUNCH_BUILD_PLAN.md:166-169` (named "M10" there, renumbered M11 by
the owner on 2026-12-12, `docs/status/STAGE17.md` item 45) and gap 9 (`14:382`); `docs/claude-code/MASTER_PROMPTS.md`
309-319. Format follows `docs/build/TASKS-M10.md`. One task = one branch from the latest `main` = one pull request.

## Readiness (PADR-073)

M10 and its follow-ups are closed and released (`release/M10.1`); no critical gap is open and no list (a) proof has an
open gap owned by this milestone except A5 (1) below. M11 is clear to start.

## Decisions this milestone carries out (precedence 05f > 05e > Part 2 > 05a-05d)

- PADR-060 (`05e:126-163`): country-neutral; signup records the tenant country, shows the hosting country; the
  self-serve country list is a platform setting (Q-053: India and UAE packs at launch, others operator-activated).
- PADR-021 (`05b:63-100`): provisioning is ONE idempotent command; self-serve signup is a new entry into the SAME
  command; maintenance = read-only plus tenant workers paused; restore marker; export serves restore, move, offboarding.
- PADR-022 (`05b:101-127`, Part 2 `:459-463`, `08_OPEN:232-251`), amended by PADR-082 point 2 (`05f:1518-1529`):
  plans as data, per-tenant adjustment within bounds; Stage 13 values; warnings 80/95%, daily at 100% until resolved,
  7-day grace; capacity caps block additions only; transactional sends never held; notices in app and by e-mail.
- PADR-031 (`05b:364-390`, Part 2 `:467-469`): states provisioning -> active <-> suspended -> offboarding -> deleted;
  maintenance an orthogonal flag; suspension with 30-day patient protection; offboarding five steps with a human gate.
- PADR-030 (`05b:336-363`): export format (one file per entity type, stable UUIDs, schema version, row counts and
  checksums, public API field names) and the related-set rules for restore and move.
- PADR-045 (`05c:285-312`), PADR-048 (`05c:374-403`) with PADR-081 (`05f:1441-1466`): suspended tenants still accept
  and store inbound; offboarding removes routing entries and the provider webhook and secret.
- PADR-066 (`05e:299-300`) as amended by **PADR-097** (this milestone): billing behind one port, manual adapter first.
- **PADR-098** (this milestone): during a suspension inbound processing, opt-out, consent mirroring and the Unite read
  poll keep running; transactional sends are decided per item; reminders continue past day 30 until a person decides.

## Owner decisions (taken as recommended under the instruction of 2026-12-22)

1. **Payment provider (Q-052, gap 9).** DECIDED: one payment-provider port with a MANUAL adapter at launch (the
   operator records a bundle and its payment through `tools/ops/record-bundle.ts`; the CRM issues its own invoice
   record; no card data; no new sub-processor). Q-052 stays open until the first online provider. PADR-097.
2. **"M11" label clash.** DECIDED: the A3 "webhook endpoint marked failing" and A5 (2) "visibility filtering, merged_into,
   purge" gaps belong to the partner-API milestone (the snapshot's M11, now **M12**); relabelled M12 in `PROOFS.md` at
   M11-17. A5 (1) restore-origin and migration-origin feed entries stay with M11 (M11-13).
3. **Tech Provider onboarding.** DECIDED: Gallabox is the first WhatsApp adapter (PADR-081), so the tenant pays Meta and
   Gallabox directly; M11 shows the WhatsApp step in the first-run checklist using the existing Gallabox screen. The
   direct Cloud API embedded signup stays with the kept second adapter (not built here).
4. **Defaults (MENTOR DEFAULT):** renewal reminders 30, 7 and 1 days before a bundle ends; offboarding waiting period 30
   days after the admin confirms the export; suspension decision due 30 days after suspension; holding reply at most
   once per conversation per 24 hours; platform-wide self-serve signup cap 50 per day (platform setting).
5. **Who may suspend, reactivate, extend, start maintenance or offboard.** DECIDED: only a platform operator through an
   ops command with a reason, audited (the PADR-031 human gate); never automatic, never a tenant route.
6. **Prices and money.** Not in the repository. The invoice amount and currency are what the operator records (integer
   minor units, ISO 4217). Invoice records survive offboarding (PADR-097 point 8).
7. **Suspension safety (PADR-098).** DECIDED: patient-safety reads keep running while suspended; reminders continue past
   day 30 until a person decides.
8. **Owner-only changes authorised by the instruction of 2026-12-22** (each is still reviewed by its reviewer first and
   named in the task's pull request): `npm run db:commit` per migration task (after `migration-reviewer`); additions in
   `tools/checks/db-catalog.ts` (new non-tenant tables, new `platform.tenant` policies for suspend/maintenance/offboard/
   delete, a deletion role and its grants); raising `SUPPORTED_SCHEMA.min`. NOT authorised and not built: anything on
   AWS (S3 for export files is infrastructure; M11 uses a local encrypted files adapter), money movement, secrets.
9. **Own-words check (M11-01).** Waived under the same instruction; recorded as a waiver, not a score.

## What already exists (do not rebuild)

- One plan-limit check `src/platform/limits/index.ts` (LIMITS :10-23, hard-coded PLANS :29, WARN_AT, GRACE_DAYS,
  unused `PlanResolver` :65); `platform.usage_counter` (000042) with warned levels and `over_since`; automation allowance
  `src/platform/automation/usage.ts`; warnings as `admin_alert` Tasks (`src/modules/task/automation.ts:170`). Every
  tenant is plan1 today. Rate limits are read before the database (`src/platform/http/auth.ts:299,302`).
- Tenant states and mode (`platform.tenant`, 000001:42-60); `403 tenant_suspended` for every non-active state, admins
  included (`auth.ts:312`); work kinds declare `runs_in_maintenance` / `runs_when_suspended`, copied onto each
  `work_item` when queued (`src/platform/db/schema.ts:391`); the claim serves only `active` and `suspended` tenants
  (`src/platform/work/index.ts:148,170`); `runnableTenantIds` (`tenancy/index.ts:106`). The three send kinds
  (`messaging/send.ts:942,1255`, `automation/engine.ts:1179,1214`) hold when suspended. Nothing changes state yet.
- Provisioning: `src/platform/tenancy/index.ts:23`, `src/app/provision.ts` (resumable), `tools/ops/create-tenant.ts`.
- Permissions: `export.run` exists (`src/platform/policy/catalogue.ts:125`); new permissions reach the Tenant admin
  role through the sync (`src/platform/policy/admin-role.ts:9-11`). Mailer interface `src/platform/mail/types.ts:23`
  (two implementations). No files helper exists yet. Gallabox connection setup (M4). The controllable clock.

## Rules for every task

- One Mailer method `sendAdminNotice(kind, facts)` (added in M11-04, reused for usage, renewal and lifecycle notices).
  The admin e-mail address is looked up at send time, never stored in a work payload. Mail content follows PADR-094.
- Every new work kind declares its PADR-049 attributes including pause behaviour; every new daily kind sends each
  notice once under a unique key, on the platform clock.
- Migration tasks: `migration-reviewer` and `isolation-auditor`, then `npm run db:commit` inside the task, so
  `current.sql` is empty when the next task starts; raise `SUPPORTED_SCHEMA.min` when the code needs the new schema.

## Task order

01 -> 02 -> 03 -> 04 -> 05 -> 06 -> 07 -> 08 -> 09 -> 10 -> 11 -> 12 -> 13 -> 14 -> 15 -> 16 -> 17, one at a time
(AGENTS.md: merge, pull, `branches:ready` before the next). The suspension behaviour (07) is merged BEFORE the suspend
command (08), so no command can ever hold patient reminders.

## M11-01 Own-words check: plans, suspension and the human gate
Status: waived 2026-12-22 (owner's standing instruction: no stops for approvals) · Depends on: none · Migration: no
- [x] Waived, not scored. The recommended answers used going forward: (1) a consumption allowance never holds a
  transactional send, because a missed reminder harms a patient while an over-limit marketing step only waits;
  (2) suspension is a human decision because non-payment and dispute are commercial facts no timer can judge;
  (3) export comes before deletion and the admin confirms the checksum, so offboarding can never lose the clinic's data.

## M11-02 Plans as data and the per-tenant plan
Status: done 2026-12-22 (Claude Code) · Depends on: M11-01 · Migration: yes (committed as 000063) · Decisions: PADR-022, 082 pt 2, 097
Steps: `platform.plan` (platform table, no tenant_id; code, per-limit value plus min and max bounds; seeded plan1/plan2
from today's `PLANS`); `platform.tenant_plan` (tenant table, RLS forced; plan code, effective_from, per-limit
overrides) with a TRIGGER that refuses an override outside the plan's bounds (a CHECK cannot read another table);
no migration-time backfill (a migration runs under forced row security with no tenant set, as in 000041/000046): a tenant with no row resolves to plan1, which is today's behaviour; `crm_app` may only SELECT `tenant_plan`; writes only through
the operator command `tools/ops/set-plan.ts` (audited, dry run first). A `PlanResolver` reads them through
`src/platform/db`; a missing row resolves to plan1, never unlimited. The engine's `planFor` (wired in `src/platform/runtime/index.ts`), tag caps and every
`checkCap`/`checkAllowance` caller use it. Rate limits stay on code values in this task (they are read before the
database; moving them needs the cache helper and is out of scope). Provisioning creates the plan1 row in its
transaction. `platform.plan` goes in NON_TENANT_TABLES in `tools/checks/db-catalog.ts`.
- [x] A tenant on plan2 gets plan2 limits in the automation allowance and the tag cap (real database). Evidence:
  `test/plans.test.ts:101`, `:116` (same counter refuses plan1, allows plan2), `:144` (tag cap with an override).
- [x] An override outside the bounds is refused by the command and by the trigger (real SQLSTATE). Evidence:
  `test/plans.test.ts:214`, `:239`, `:272`, `:319`; rate limits are not overridable (`:467`, `:490`); non-numbers 23514 (`:511`).
- [x] Isolation: read triple (own / unknown / other tenant) on `tenant_plan`, and the app role cannot write it. Evidence:
  `test/plans.test.ts:345`, `:380`, `:389`, `:410`; A1 proof `test/proofs/a1-m11-tenant-plan.test.ts` (9 tests).
- [x] A tenant with no row resolves to plan1; provisioning creates the row (idempotent on resume). Evidence:
  `test/plans.test.ts:417`, `:437`, `:443`, `:527` (a tenant from before M11-02 gets one row and one audit row).
Reviewers: isolation-auditor, migration-reviewer.
Owner-only change in this task, authorised by the instruction of 2026-12-22 (decision 8): `tools/checks/db-catalog.ts`
lists `platform.plan` in NON_TENANT_TABLES and exempts only that table from the "provisioner reads tenant data" check
(the override guard reads the catalogue as the writer). Review (2026-12-22): isolation-auditor MERGE AFTER FIXES (high:
no A1 proof named the tables, fixed by `test/proofs/a1-m11-tenant-plan.test.ts`); migration-reviewer COMMIT AFTER FIXES
(medium: rate-limit overrides were accepted but have no effect, now refused by the command and the database).
Runbook note: run `set-plan` only after the previous release's copies have drained (they read plan1 from code).

## M11-03 Capacity caps: Locations and staff seats, checked before the work starts
Status: done 2026-12-22 (Claude Code) · Depends on: M11-02 · Migration: no · Decisions: PADR-022
Steps: enforce the `locations` and `staff` caps (3/10 and 50/200) through the one check when creating a Location,
inviting a member (an open invite counts as a seat) and reactivating a member. Caps block additions only; a downgrade
leaves the tenant over the cap and blocks the next addition. Problem `plan_limit_reached` names the limit in
`errors[0].field` (cut 2026-12-22 after review: the used and maximum numbers are NOT added to the Problem, which
would change the API shape; screens read them from `GET /v1/usage`, M11-04).
- [x] The 4th Location on plan1 is refused; existing Locations keep working after a downgrade. Evidence:
  `test/caps.test.ts:202` (cap of 2 via an override, nothing inserted), `:215` (concurrent, repeated), `:167`.
  No route creates a Location after provisioning today: `createLocation` (`src/platform/tenancy/locations.ts`) is
  the one capped path; the POST route and its screen come with the first-run checklist (M11-16).
- [x] The 51st seat (members plus open invites) on plan1 is refused; a revoked invite frees the seat. Evidence:
  `test/caps.test.ts:229`, `:248`, `:267` (reactivation and re-invite are additions), `:281`, concurrency `:321`.
  A seat is an active staff Membership (an invite creates the Membership at once); removing it frees the seat.
- [x] Isolation: tenant B's Locations and seats do not count toward tenant A's cap. Evidence: `test/caps.test.ts:304`,
  `:202`. Mutation check: with `enforce` switched off in both paths, 10 of 11 tests fail.
Reviewers: isolation-auditor (routes).
Review 2026-12-22: isolation-auditor MERGE AFTER FIXES; the medium (Problem numbers) is the explicit cut above. Lows
recorded, not fixed: an active staff Membership whose `expires_at` has passed would skip the seat check on re-invite
(staff `expires_at` is never set today); a refused invite still leaves the global identity row and one hourly invite
token used; no test yet that an operator Membership does not take a seat (the count filters `kind = 'staff'`).

## M11-04 Usage: the usage answer, daily notices at 100%, e-mail notices, WhatsApp volume
Status: done 2026-12-22 (Claude Code) · Depends on: M11-03 · Migration: yes (000064) · Decisions: PADR-022, 082 pt 2
Steps: new permission `usage.view` (Tenant admin template). `GET /v1/usage`: every limit with plan value, override,
used, period, warning level, grace end; capacity counts; WhatsApp volume this month by category (counted from stored
outbound messages). The Mailer gains `sendAdminNotice`. A daily work kind sends the 100% notice every day until
resolved (an `admin_alert` Task and an e-mail); 80% and 95% notices also go by e-mail. Each notice states limit,
impact, usage and actions. Column `last_notice_on` on `platform.usage_counter`.
- [x] Controllable clock: 80% and 95% once each; at 100% one notice per day for three days; none after the counter
  drops below the limit or the month turns.
- [x] After 7 days of grace non-transactional steps stop; a transactional step still runs (plan2 too).
- [x] `GET /v1/usage` answers only the caller's tenant (isolation triple) and is refused without `usage.view`.
- [x] No personal data in the notice e-mail, the work payload or the audit row.
Evidence: `test/usage.test.ts` (12 tests, all criteria above, plus the production wiring engine -> notice, which fails
when the wiring is cut). Migration 000064: `last_notice_on` and the read view `platform.rv_contact_tag_definition`
(tag-definition count for the usage answer; platform code may not read the Contact module's table).
Reviewers: isolation-auditor, migration-reviewer.
Review 2026-12-22: migration-reviewer COMMIT (no high/medium). Isolation-auditor MERGE AFTER FIXES: the medium (no
test of the engine -> notice wiring) is fixed with a test; the tag-definition isolation case added; an unknown limit in
the notice hook now logs and returns instead of failing the business step. Accepted lows: a send that fails partway
through the recipients can mail an admin twice on retry (at least once); on deploy day an old copy's 100% crossing
may get a second e-mail. Caps `webhook_endpoints` and `tags_per_contact` show `current: null` (not counted per tenant).

## M11-05 Usage and plan screen
Status: done 2026-12-22 (Claude Code) · Depends on: M11-04 · Migration: no
Steps: Settings > Usage and plan: plan name, each limit as a meter (used/limit, warning state), grace end, WhatsApp
volume by category, the actions text. Tokens, i18n, logical properties, designed states (loading, error, empty, over).
- [x] Unit test of the meter state mapping (ok / 80 / 95 / over / grace); browser spec written (runs at milestone close).
  Evidence: `apps/web/src/screens/settings/usage-rules.test.ts` (ok / at80 / at95 / over / grace_ended, limit 0, full
  cap, null current); browser spec `apps/web/tests/settings-usage.spec.ts` (3 tests, runs at the milestone close).
Reviewers: ui-reviewer.
Review 2026-12-22: ui-reviewer SHIP AFTER FIXES, all fixed: the meter now draws in the design tokens in Chromium (the
browser's own gradients removed); 95% shows the warning colour like its badge; a cap that is exactly full is a warning
("At the limit"), only more than the limit is red; copy trimmed. Rendered in Chromium for the meter only (ports for a
full screenshot run were taken); the full screen is checked in the milestone-close browser run.
Bundle: the total JS budget (560 kB) was NOT raised. The screen pushed the total to 562.3 kB; a build plugin now drops
react-aria's control words for languages the app does not offer (the app always passes en/ar/hi to react-aria,
`main.tsx:49`), total 556.5 kB.

## M11-06 Billing: bundles, invoices, renewal reminders (manual adapter)
Status: done 2026-12-22 (Claude Code) · Depends on: M11-05 · Migration: yes (000065) · Decisions: PADR-066, 097, 031
Steps: `src/platform/billing` (port + manual adapter); `platform.tenant_bundle` (term 3/6/12 by check, starts_on,
ends_on, payment state) and `platform.tenant_invoice` (number from ONE platform-wide sequence with unique(tenant_id,
number); period; amount in minor units; currency; state); tenant tables with RLS forced; app role SELECT only; written
only by `tools/ops/record-bundle.ts` (operator, dry run, audited; corrections are new entries). New permission
`billing.view`; `GET /v1/billing` (bundle, days left, invoices). A daily work kind sends reminders at 30, 7 and 1 days
before the end (Task + `sendAdminNotice`, once each under a unique key) and, when a bundle ended with no successor,
lists the tenant as decision-due (`tools/ops/decision-due.ts`, plus a daily operator log alert). Never suspends.
- [x] Controllable clock: reminders on exactly days -30, -7, -1, once each; none when a renewal bundle exists.
- [x] Bundle end puts the tenant on the decision-due list and leaves its state `active`.
- [x] Isolation triple on `/v1/billing`; refused without `billing.view`; the app role cannot write bundles or invoices.
- [x] No card-data column exists (schema check in the test).
Evidence: `test/billing.test.ts` (16 tests: criteria 1-4, the operator command, one platform-wide invoice sequence
under concurrency, add-only corrections and payments, refusals that write nothing, no personal data) and
`test/proofs/a1-m11-billing.test.ts` (15 tests: bundle, invoice, payment and notice tables).
Design as built: corrections and payments only ADD rows (the provisioner may not read tenant rows): a replaced row
reads as void because a newer row points to it; a payment is a row in `platform.tenant_bundle_payment` and never
re-issues the invoice. Reminders keep running while a tenant is suspended (that is how it renews) and hold in
maintenance. A missed sweep day still sends that reminder later in the same window, once.
Reviewers: isolation-auditor, migration-reviewer.
Review 2026-12-22: migration-reviewer COMMIT AFTER FIXES; isolation-auditor MERGE AFTER FIXES. Fixed with tests: the
payment table (a payment no longer re-issues an invoice), `unknown_tenant` checked first (dry run too), a correction
naming another tenant's bundle refused with nothing written (plus the composite key), `overlapping_bundle`, no
self-replacement, decision-due carries on past one tenant's error, the command prints the invoice number not the
amount, the notice table's proof made unconditional. Noted, not changed: one platform-wide invoice sequence lets a
tenant estimate platform volume from gaps (PADR-097 point 2); invoice survival after offboarding is noted in M11-14.

## M11-07 Suspension behaviour: patient protection and the holding reply
Status: done 2026-12-22 (Claude Code) · Depends on: M11-06 · Migration: yes (000066) · Decisions: PADR-031 (Part 2 :467-469), 098, 045, 035
Steps: tests put a tenant into `suspended` directly (the command is M11-08). `platform.tenant` gets `suspended_at` and
the per-tenant clinic phone setting. Work queue: whether an item runs while suspended is decided per item from its
effective category (transactional runs) and re-checked at claim time, so items queued before the suspension are
covered. Keep running while suspended (PADR-098): inbound processing (no automations), opt-out/silence, consent
mirroring, the Unite read poll and confirmation sweep. Stop: marketing, non-transactional steps, outbound webhooks,
patient assistant, Unite writes. The holding reply: at most ONE per conversation per 24 h inside the service window
("not monitored, please call the clinic on <phone>"), stored like any message, skipped when no clinic phone is set.
Access while suspended: tenant admins (`isAdminTierMembership`) sign in read-only with an allow-list (sign-out, second
factor, export routes once they exist); other staff refused; service clients 403 `tenant_suspended`. On reactivation
held sends go out only if the appointment is still in the future, at most once.
- [x] Suspension exit test (controllable clock): a reminder queued BEFORE the suspension and one queued during it are
  sent; a marketing step is not; two inbound messages within 24 h get one holding reply, a third after 24 h a second.
- [x] A patient who replies STOP while suspended gets no further non-transactional message and the opt-out is recorded;
  an appointment cancelled in Unite during the suspension gets no reminder.
- [x] A tenant admin can read; every non-allow-listed write answers 403; other staff cannot sign in; service clients 403.
- [x] On reactivation a held send for a past appointment is dropped and logged; a future one is sent once.
- [x] Isolation: tenant B's suspension changes nothing for tenant A.
Evidence: `test/suspension.test.ts` (21 tests on real PostgreSQL, real pools, the send path, inbound processing, the
engine and the Unite poll on the simulator): criterion 1 `:528`, `:560`, `:582`, `:604`, `:629`; criterion 2 `:645`,
`:673`; criterion 3 `:951`-`:1045`; criterion 4 `:753`, `:797`; criterion 5 `:875`, `:1045`; concurrency `:823`
(two messages at once -> one holding reply, 3 rounds); kinds `:840`. Updated for PADR-098 point 1 (suspended inbox
now runs; maintenance rows unchanged): A10 (f) in `test/proofs/a10-pause-and-optout.test.ts` and row (i) in
`test/inbound-processing.test.ts`. Mutation checks: letting marketing run while suspended fails 5 tests; dropping the
suspended access rules fails 2.
As built: `messaging.send` decides per item (transactional and replies run, marketing holds) and re-checks at run
time; inbox, opt-out, consent mirror, silence check, Unite poll and watch, the send sweep and the workflow engine run
while suspended, the engine running only transactional steps; no automation from an inbound message (PADR-098
amendment 1); one holding reply per conversation per 24 h, English text from `src/platform/locale/patient-text.ts`
(other languages need the owner's wording); admins read-only, sign-out and switch for every member.
Accepted gaps: work items queued before this release keep their old "hold while suspended" flag (a migration cannot
see tenant rows under FORCE row security; no production deployment exists yet); a dropped past-appointment send ends
`failed` with code `appointment_passed`, like every other dropped send.
Reviewers: isolation-auditor, migration-reviewer.
Review 2026-12-22: migration-reviewer COMMIT AFTER FIXES (lock timeout added); isolation-auditor MERGE AFTER FIXES:
the concurrency test added, PADR-098 amendment 1 recorded for automations started by other events, sign-out and
switch allowed for every member, the circuit-breaker skipped for suspended steps, the holding reply's outcome logged
with ids only.

## M11-08 Lifecycle commands: suspend, reactivate, extend, maintenance
Status: done 2026-12-22 (Claude Code) · Depends on: M11-07 · Migration: yes (000067) · Decisions: PADR-031, 021, 098
Steps: `src/platform/tenancy/lifecycle.ts` under the provisioner path: `suspend(reason)`, `reactivate`,
`extendSuspension(days)`, `startMaintenance`, `endMaintenance`; an allowed-transition matrix; new `platform.tenant`
policies for these transitions (db-catalog change, authorised); `decision_due_on` = suspended_at + 30 days (extend
moves it); audited with operator and reason. Impact preview first (reminders due in 7 days and open conversations,
counts only). Tenant admins notified (Task + `sendAdminNotice`). `tools/ops/tenant-lifecycle.ts` (preview, then
`--confirm`). Suspend is refused while the clinic phone is missing. `decision-due` lists suspended tenants past day 30.
- [x] Every illegal transition is refused (matrix test); every legal one writes one audit row with the reason.
- [x] The preview shows counts only.
- [x] After 30 days the tenant is on the decision-due list and nothing changes by itself; reminders still send.
Evidence: `test/lifecycle.test.ts` (10 tests, real PostgreSQL): the command matrix `:443` (25 illegal pairs refused
`illegal_transition`, nothing written); the database matrix through the provisioner role `:478` (17 illegal state
pairs refused, 3 legal, plus the illegal mode pairs: maintenance only from and back to active); one audit row per
legal command with operator, ticket and reason code, free text refused `:572`; dates `:612`; clinic phone `:649`;
the preview's counts only `:672`; admin notices `:718`; maintenance `:753`; isolation `:787`; day 30+ on the
decision-due list, still suspended, a transactional reminder still sent `:841`. Mutation check: letting the guard
trigger allow every pair fails the database-matrix test.
As built: `src/platform/tenancy/lifecycle.ts` (commands, preview, notices queued as the tenant after the change),
`tools/ops/tenant-lifecycle.ts` (`npm run ops:tenant-lifecycle`, dry run by default, `--confirm`, `clinic-phone`
subcommand), migration 000067: `decision_due_on`, `maintenance_since`, the restrictive `provisioner_lifecycle` policy
(approved in `tools/checks/db-catalog.ts` under the owner's instruction of 2026-12-22) and the `tenant_lifecycle_guard`
trigger that pairs old and new state and mode for the provisioning role and refuses a suspension with no clinic phone.
Maintenance is the tenant's `mode` column (state stays `active`). The preview's conversation count comes from the
Conversation module through an injected port.
Decisions: no notice when maintenance starts (a Task written during maintenance would land in a tenant being
restored; the M11-16 maintenance banner tells admins); extend sends no notice; notices go to holders of `roles.manage`.
Accepted gaps: if queuing the admin notice fails after the change, the command logs `tenant.lifecycle_notice_failed`
and returns `notified: false` (no resend command); `provisioner_create` (000001) still lets the provisioning role insert
a tenant row in any state - to tighten with M11-14 or M11-15 (catalog change).
Reviewers: isolation-auditor, migration-reviewer.
Review 2026-12-22: migration-reviewer COMMIT (lows: guard by role membership - done; insert policy - recorded above);
isolation-auditor MERGE AFTER FIXES: no start-of-maintenance notice, `pg_has_role` in the guard, the clinic phone
re-checked in the same transaction (trigger), the conversation count through a port, `where id` on the decision-due
read, mode pairs tested at the database level.

## M11-09 Maintenance behaviour
Status: done 2026-12-22 (Claude Code) · Depends on: M11-08 · Migration: no · Decisions: PADR-021, 031
Steps: in maintenance every write answers 503 with Retry-After; reads work; kinds declared paused are held and
re-evaluated on reopening; inbound received is stored and processed after reopening; the feed keeps running.
- [x] A write answers 503 + Retry-After; a read answers 200.
- [x] An inbound message received in maintenance is processed exactly once after maintenance ends.
- [x] A reminder held in maintenance is sent on reopening if still due, dropped and logged if expired.
Evidence: `test/maintenance.test.ts` (16 tests, real PostgreSQL and the HTTP server): writes 503 `tenant_maintenance`
with Retry-After, reads 200, the same Idempotency-Key works after reopening `:627`; sign-out `:662`; service clients
`:672`; webhook stored, processing held `:711`; inbound stored in maintenance and processed exactly once after
reopening, concurrent claims and repeated drains, 3 rounds `:378`; reminder sent once if still due, dropped as
`expired` with ids only if not `:415` (control without maintenance `:464`); the feed keeps numbering `:475`; isolation
`:512`, `:760`; a refused write leaves no audit, feed, event or idempotency row `:806`; search (a read sent as POST)
works `:824`; second factor enrol/remove 503, verify works `:863`; invite redemption 503, link not used up `:878`.
Mutation check: removing the maintenance refusal in `src/platform/http/auth.ts` fails 3 tests.
As built: maintenance is the tenant's `mode` (state stays active). The request gate has its own maintenance allow-list
(GET/HEAD, sign-out, switch, second-factor verify and the passkey challenge) and one declared list of read-only POST
routes (search, held search, suggest, inquiry bulk preview, inactivity preview), matched on the route pattern; every
other request from staff or a service client is 503 before any side effect, Retry-After from
`CRM_MAINTENANCE_RETRY_AFTER_SECONDS` (default 300). New Problem code `tenant_maintenance` (Problem.code is an
extensible enum). The work queue already held paused kinds and serves them on reopening; no new mechanism.
Reviewers: isolation-auditor.
Review 2026-12-22: isolation-auditor MERGE AFTER FIXES (no isolation break): maintenance got its own allow-list (so a
suspended-allowed write such as an export request is refused while a restore may run), read-only POSTs allowed,
second-factor enrol and removal refused, invite redemption refused; tests added for each.

## M11-10 Files helper (local encrypted adapter)
Status: done 2026-12-22 (Claude Code) · Depends on: M11-09 · Migration: no · Decisions: PADR-030, 058
Steps: `src/platform/files`: the one files helper (AGENTS.md "files go through their one helper"): put/get/delete by
tenant-scoped key, encrypted at rest with a key from configuration, a local-disk adapter for dev/test and a seam for
S3 (infrastructure, owner, not built). Keys always carry the tenant; a read for another tenant's key fails.
- [x] Round trip; a tampered file fails to decrypt; tenant B cannot read tenant A's key (isolation).
  Evidence: `test/files.test.ts` (40 tests, no database): round trip of bytes and a 6 MiB stream; tampered, cut-short
  and version-changed files fail with no plaintext; tenant B cannot read A's key and A's file copied into B's folder
  fails to decrypt; invalid tenant ids and keys refused with nothing written; disk errors carry no path, tenant or key;
  the key and root configuration rules.
  As built: AES-256-GCM, a fresh IV per file, version and key-id bytes plus tenant and key in the authenticated data;
  keys lowercase only; the real folder must sit under `<root>/<tenant>`. A new boundaries rule allows `node:fs` only
  in `src/platform/files` (two named dev-only files exempt). `FILES_ROOT` (local disk) is refused outside development
  and test: production has no files helper until the S3 adapter exists (owner infrastructure) — this blocks M11-11
  exports in production, not in development.
Reviewers: isolation-auditor.
Review 2026-12-22: isolation-auditor MERGE AFTER FIXES; the three mediums (disk errors leaking paths, local disk in
production, no tenant-id test) and four lows fixed with tests.

## M11-11 Tenant export
Status: done 2026-12-22 (Claude Code) · Depends on: M11-10 · Migration: yes (000068) · Decisions: PADR-030, 021, 022, 074
Steps: a work kind in the bulk pool (declares the PADR-074 deliver permission `export.run`) writing the PADR-030 export
(one file per entity type, stable UUIDs, schema version, row counts and SHA-256 per file, manifest) through the files
helper; not exported per PADR-030 (:361-362). `exports_per_day` added to LIMITS (daily period) and checked before the
job starts. `POST /v1/exports`, `GET /v1/exports/{id}` and a download that streams through an API route under
`withTenant` (never a public URL); allowed for admins while suspended; audited.
- [x] Round trip: every manifest count and checksum matches the files.
- [x] The 11th export in a day is refused; no service-client or webhook secret is in any file.
- [x] Isolation: the files hold only the caller's tenant rows (second tenant seeded); another tenant's export id is 404.
- [x] A suspended tenant's admin can export.
Evidence: `test/export.test.ts` (15 tests, real PostgreSQL, the work queue and the files helper with a temporary
directory): round trip, every manifest count and SHA-256 against the stored and downloaded bytes `:336`; 11th export
refused, plan override, 14 requests at once give exactly 10 `:382`-`:436`; no secret in any file `:459`; isolation and
the identical 404 `:496`; permissions: each of the four missing alone, a Location-scoped grant, a service client, and a
right taken away before the job runs `:562`-`:646`; erased contacts' values and ids absent (audit rows may keep ids)
`:667`; a tampered file answers 500 `:764`; an expired export leaves no files `:789`; a suspended tenant's admin `:822`;
no path, key or link in any answer `:844`. `test/proofs/a1-m11-export.test.ts` (platform.tenant_export isolation) and a
delivery fence test for a list of permissions in `test/proofs/a2-identity.test.ts`. Mutation check: dropping one of the
four required permissions fails 2 tests.
As built: work kind `tenant.export` (bulk pool; runs while suspended, held in maintenance), each module lists its own
exportable tables and columns (`src/modules/*/export-sources.ts`, an allow-list), JSONL per entity type plus a manifest,
encrypted through the files helper; `POST /v1/exports`, `GET /v1/exports/{id}`, the download through the API under
`withTenant`, re-checking each file's SHA-256; `exports_per_day` (plan1 10) under a per-tenant lock; failed exports'
files removed by `tenant.export_cleanup`. Without a files helper (production today) the routes answer 503.
Decision (owner's instruction of 2026-12-22): a whole-tenant export carries every field, so requesting, delivering and
downloading it need `export.run` AND `health_data.view`, `sensitive_data.view` and `revenue.view`, tenant-wide.
Accepted gaps: each page is read in its own transaction (not one snapshot); a download is held in memory; message
bodies, workflows and audit value rows are not in this first export set (M11-12/13 restore reads what is there);
company-contact links of an erased contact keep ids only; the usage screen shows a plain label for the new limit.
Note for M11-14: `platform.tenant_export` has foreign keys without ON DELETE, so offboarding removes these rows first.
Reviewers: isolation-auditor, migration-reviewer.
Review 2026-12-22: migration-reviewer COMMIT (after the rebase onto 000067); isolation-auditor MERGE AFTER FIXES: the
four-permission rule, erased people's points, consents and links left out, failed exports' files removed, the manifest
served from the row, the status read staff-only; tests added for each.

## M11-12 Restore and move, part 1: configuration and contacts
Status: done (Claude Code, 2026-12-22) · Depends on: M11-11 · Migration: maybe · Decisions: PADR-021 (:72-80, :97, :99), 030 (:340-348)
Steps: `tools/ops/restore-tenant.ts` under the provisioner path: loads an export into a tenant in maintenance (restore)
or into a new tenant id (move); refuses a deleted (tombstoned) id; configuration by stable id; contacts and companies;
erased ids skipped; writes carry origin `restore` with feed entries of that origin; no business events, no sends;
restore marker on the tenant.
- [x] Export -> restore of configuration and contacts into an empty tenant gives the same counts; an erased id is skipped.
  Evidence: test/restore.test.ts (move: per-entity counts equal the manifest's and the source's, same ids; in place:
  deleted contacts return with the same ids; an erased contact skipped with its owned rows, on a move and in place).
- [x] No business event and no sending work item is created.
  Evidence: test/restore.test.ts (events, outbox and work items unchanged apart from the feed sequencer; feed entries
  with origin `restore` for inserted rows only; a second run writes no row and no feed entry).
Reviewers: isolation-auditor, migration-reviewer if a migration.
Done 2026-12-22 (branch `m11-12-restore`, migration 000069): `src/platform/restore/` (restoreTenant, moveTenant; table
sinks built from the export sources, so the columns are the allow-listed ones that went out); `npm run
ops:restore-tenant` (dry run unless `--confirm`; prints ids and counts only). Order: tenants checked (target active and
in maintenance; a move's source suspended or in maintenance; deleted refused), every file's size, SHA-256 and row count
checked, every row's keys checked against its entity's columns, all before any write; then batches of 500 in the
target's tenant transaction, each under a shared per-tenant lifecycle lock (lifecycle commands take it exclusive) and
re-checking state and mode. Insert-only (`on conflict do nothing`): live rows keep newer values. Erased ids (target
ledger, and on a move the source ledger, re-read after the last batch) skipped and counted, never reported. Restore
marker (`last_restore_at`, `last_restore_export`) and audit `tenant.restored` (ids and counts). Tests
`test/restore.test.ts` 14 (incl. maintenance ended mid-run, live source, load error without values, poisoned rows
re-signed, move clears source-tenant membership ids). Neighbours 822/822.
Decisions: the Location primary key is `(tenant_id, id)` so a move keeps Location ids (migration-reviewer COMMIT; the
key cannot go back to `(id)` once a move has run — runbook note); on a move `consent.recorded_by` and relationship
`verified_by`/`revoked_by`/`created_by` are cleared (they name the source's members), so a moved relationship arrives
unverified; in place they are kept; any database error while loading becomes `load_failed` (entity and SQLSTATE only).
Reviews: migration-reviewer COMMIT; isolation-auditor MERGE AFTER FIXES (3 medium: lifecycle mid-run, erasure during a
move, values in error output; 3 low), all fixed with tests.
Gaps (M11-13): memberships, role assignments, service clients, WhatsApp connections, booking setup, external
references, inquiries, deals, tasks, conversations, bookings, audit rows and the derived data are not loaded yet; roles
that clash by name with the target's are left out.

## M11-13 Restore and move, part 2: the rest, derived data and A5 (1)
Status: done (Claude Code, 2026-12-22; merged as PR #238 on 2026-12-22; isolation review MERGE AFTER FIXES: fixes below; proof-runner A5 (1) PASS) · Depends on: M11-12 · Migration: none · Decisions: PADR-021, 030
Steps: inquiries, deals, tasks, conversations, bookings, audit (append-only); derived data rebuilt (relationships,
reporting); the bookings' Unite links restored with them (no confirmation sweep, see review fixes); feed entries origin
`restore`; the migration-origin writer of A5 (1).
- [x] Full round trip: every entity type's count matches.
  Evidence: test/restore-full.test.ts "criterion 1" (export -> move into an empty tenant -> export the target: per entity
  the target's rows = its own + the source's, the documented skips equal its own; same SHA-256 for every entity with no
  own rows and no cleared column; report.notLoaded empty; every part-2 entity had rows).
- [x] A5 (1): every restored row has a feed entry with origin `restore`; a migration-origin write has origin `migration`.
  Evidence: test/restore-full.test.ts "criterion 2 / A5 (1)" (each restored row of every feed entity type exactly one
  `restore` entry and nothing else; an export of an older schema gets a data step: one `migration` entry per changed
  row; a step naming a row it was not given is refused) and two real-path tests in test/proofs/a5-change-feed.test.ts
  (a tenant move; applyDataMigration). No business event in any of them.
Reviewers: isolation-auditor, migration-reviewer if a migration; proof-runner for A5.
Built 2026-12-22 (branch `m11-13-restore-part2`, no migration): sinks next to each module's export sources (inquiry
config, referrers, inquiries, stage history; products, deals, parties; tasks; conversations) and the platform's (booking
services, resources, bookings, attendees, role assignments in place only, audit history); `RESTORE_REBUILDS` in
src/app/tenant-export.ts run once after the last batch in one target transaction under the maintenance check: service
relationship projection (directly), then queued through the owners' existing kinds: Contact, Company and Lead search
rebuilds, the custom-field index backfill (new `requestFieldIndexRebuild`), the reporting rebuild `all` (new
`enqueueRollupRebuild`). (The Unite confirmation sweep first queued here was removed by the review fixes.) Every
kind a rebuild may queue is checked before the first write. `src/platform/restore/migrate.ts`: `applyDataMigration`
and `useDataMigrations` (no module step today). Report gains `notRestored` (memberships invite_again; service clients and
WhatsApp connections reconnect; on a move role assignments invite_again), `migrated`, `rebuilt`. The CLI composes the
kinds with buildRuntime + `registerRestoreRebuildKinds` and prints the new lines. Tests: restore-full 11, A5 +2;
restore, export, a1-m11-export, lifecycle, erasure, erasure-api, a1 isolation, a1 pending, a6, unite-erasure green.
Decisions taken (safest option; owner may revisit):
1. Memberships are never loaded, in place either: the export leaves out the identity link (by design), and
   `iam.membership.identity_id` is required, so a Membership cannot be written back; removal is a status, so in place
   they are still there. Service clients are never loaded (their keys never leave). Reported, not silent.
2. Audit rows on a move get an id derived from the target tenant and the original id (md5, as a uuid): the audit table's
   key is the id alone, so the original id cannot exist twice; the same id on every run keeps a second move a no-op. In
   place the original id is kept. Actor ids are kept as history (ids only).
3. Inquiry stages, lost reasons, sources, products, booking services and resources clash on a natural key: left out like
   roles (skipAnyConflict); Leads naming a left-out row wait as missing references (PADR-030: no invented records).
4. The inquiry export gains `outcome_rule_version`/`outcome_rule_value` and the stage history `rule_version`/`rule_value`
   (numbers): without them a Lead closed by inactivity breaks a CHECK and the whole restore would refuse load_failed.
5. On a move the source's Membership ids are cleared on Leads, Deals, Tasks, Conversations (assignee), stage history
   (who), Tasks (done_by) and Resources (the doctor's Membership), as M11-12 decided for consents and relationships.
6. The custom-field index rebuild keeps the rows already there (the backfill upserts every stored value): deleting them
   first could let a unique field take a duplicate between maintenance end and the backfill.
7. On a move, audit `actor_id` and the ids inside audit `data` are kept as history: they are not foreign keys and are
   never used as references (isolation review finding 5).
Isolation review of PR #238 (2026-12-22, MERGE AFTER FIXES), fixed on the same branch:
- Finding 1 (high, patient safety): the post-restore Unite sweep is removed (`unite_confirmation_sweep` and
  `requestConfirmationSweep` are gone). The export gains `booking_external_links` (ids, external ids, Unite's raw times
  and status code, the fingerprint; the free-text visit type stays out) and the restore loads them after the bookings,
  in place and on a move, so the next scheduled poll finds every restored appointment linked and adds nothing. Test:
  restore-full "finding 1" runs the real poll and sync applier against the simulator after a restore: no new booking,
  no business event, no outbox row, only poll and feed work (with the links deleted the same poll adds 2 bookings).
- Finding 2 (high): a role assignment comes back only to an ACTIVE staff Membership with no live assignment and no audit
  row about it written after the export (time-free: an audit row the export does not hold), and only an unexpired
  grant; service-client assignments never. The rest is listed in the report (`heldForReview`, ids only). One audit row
  per grant restored (`access.role_restored`). A role's permissions go only into a role THIS restore inserted (new
  `onlyInto` sink option), never into a live role. It only adds grants, so the last-admin and mirror rules have nothing
  to guard. Test: restore-full "finding 2".
- Finding 3 (medium): restore-full "finding 3": a contact erased after the export with a lead, referrer, deal party,
  task, conversation and booking attendee: none restored, in place and on a move; `skippedErasedIds` 1.
- Finding 4 (low): the audit sink checks `entity_id` against the erasure ledger.
Decisions taken in the fixes (safest option; owner may revisit):
8. On a MOVE the Unite links wait as missing references: the Unite connection is not exported (connected again in the
   new tenant). When the new tenant connects Unite, that connection's first load is quiet (origin `import`, no business
   event, no message) but may create a second booking for an appointment the move already brought: a data-quality gap,
   not a patient message. Listed for the owner.
9. A grant held back for review is not re-granted by any later step: an administrator gives it again by hand.
10. Two exported grants of one member in different batches of 500: the second is held (the first made a live one).
Re-audit of PR #238 (2026-12-22, MERGE AFTER FIXES), fixed on the same branch:
- New high: a Unite link loads only when its booking has an attendee in the target, and never when any of the booking's
  exported attendees is an erased person (new `erasedVia` and `requiresRow` sink options; people judged from the
  export's attendee rows and the live erasure ledger). Without this an erased patient's booking came back without its
  attendee, the poll's change path failed on every run and the Location stopped syncing. The pre-erasure fingerprint
  (a hash of the Unite PIN) is therefore never written back.
- Medium: same fix (no link, so no fingerprint, for a booking with an erased attendee).
- Test: restore-full "an erased Unite patient": one patient erased before the export, one after; restore in place;
  Unite changes all three appointments; the real poll completes (no failure, no dead item), moves the other booking and
  brings back no booking, link or active Contact of the erased people. With the new options removed, the poll never
  completes after the restore.
- The poll-after-restore test now has its check: with the links deleted, the same poll adds both bookings again.
11. A booking whose exported attendees are ALL erased people stays out (nothing of it is left to restore) and the people
    are counted in `skippedErasedIds`; a booking with other attendees comes back (its erased seat does not).
Gaps (open, for the owner's list): a restore stopped after the roles batch and run again leaves a restored role with
fewer permissions (the re-run sees the role as live, so `onlyInto` adds none; accepted as low by the re-audit; an
administrator adds them); booking resource links (`platform.booking_resource`) and resource occupancy are not
exported, so a restored booking has no doctor and no double-booking slot; on a move the Unite links wait for a
reconnect (decision 8); message bodies are not exported (M11-11 accepted gap); a data step exists only as a test step
(no export format change yet).
Gap (patient safety, found by the M11 independent review, 2026-12-22): restore and move (M11-12 and M11-13) have no
"re-arm the skipped reminders once, else a call list" step (PADR-058 D, blueprint `09:1081` step 7, B11 in
`claude/14:71`), and workflows are not exported. A moved tenant, and bookings brought back by a restore, get no
reminders. M11-18 adds a call list; the re-arm itself is a named M12 task (`docs/status/M11-CLOSE.md`).

## M11-14 Offboarding with the human gate
Status: done 2026-12-22 (Claude Code, branch `m11-14-offboarding`; merged as PRs #242 and #245; catalog entries in commit abd1ca8b, migration committed as 000071) · Depends on: M11-13 · Migration: yes · Decisions: PADR-031 (:374, :386-389), 045, 048, 081, 097
Steps: the work queue gains a declared `runs_when_offboarding` (claim and `runnableTenantIds` serve `offboarding`
tenants only for kinds that declare it: export and purge), with fencing tests. A deletion role with its grants
(db-catalog change, authorised). `tools/ops/offboard-tenant.ts`, five steps, each refused until the previous one is
recorded: (1) verified request and hold check (a retention hold blocks); (2) freeze (state offboarding, service clients
disabled); (3) export through the file gate; (4) the admin's confirmation of receipt with the checksum compared to the
step 3 manifest, then the 30-day wait; (5) deletion, resumable and idempotent: tenant rows purged (append-only tables
through the deletion role), export files, identity rows linked only to that tenant, caches and search entries;
WhatsApp connection removed (Gallabox webhook and secret); Unite credentials revoked; routing entries removed (later
inbound parked); invoice records kept (PADR-097); tombstone (state deleted, id never reused), 404 for everything.
- [x] Each step refuses to run out of order or before the wait ends (controllable clock).
- [x] A crash halfway through step 5 and a re-run finishes with the same result.
- [x] After step 5 no tenant-scoped table holds a row of that tenant (catalogue-driven) except kept invoices, and its id
  cannot be provisioned again; another tenant's data is untouched.
- [x] An inbound webhook for the deleted tenant is parked, not processed.
Done 2026-12-22. Evidence: `test/offboarding.test.ts` (9 tests at first, 12 when merged as #242, more with M11-18; failed before the code, green after): steps out of order
and one second before the wait refused, the database guard refuses a skipped step; a retention hold blocks steps 1 and 5;
while offboarding an admin reads and downloads the export and is refused everything else (403 `tenant_suspended`), a
non-admin's session ended and a service client disabled; a kind without `runs_when_offboarding` is not claimed, the export
kind is; a fault after 40 tables then a re-run (and a third run) leaves only the kept rows, by every table with
`tenant_id` and by every foreign key to `platform.tenant` in `pg_constraint`; the other tenant's rows, files and Meta
route unchanged; a Meta webhook for the deleted tenant's Page parked, no inbox row or work; the tombstone refuses
provisioning the id again (unique), `--resume`, restore and move (`tenant_deleted`), and its cookie gets the same answer
as an unknown tenant's. `test/proofs/a1-m11-offboarding.test.ts` (A1 for the new table). Neighbours green: lifecycle,
suspension, maintenance, export, restore, A3, A1 (api, M11), A10 webhook, service-client lifecycle, dev seed. Full suite
(360 files, 5880 tests) was green except the catalog check's own test, which then waited for the catalog entries; they
are in (commit abd1ca8b) and the migration is committed as 000071, so that test passes now.
The deletion refuses to start if any table with `tenant_id` lacks forced row security (a DELETE without WHERE relies on it).
Review fixes (isolation and migration reviews, 2026-12-22): crm_deleter holds nothing on the shared iam tables (they
have no row security; a test shows every DELETE there refused) — identity rows are recorded and counted, not deleted,
until the owner decides (gates forbid SECURITY DEFINER); the guard freezes each record column outside its own step
(test: wait, receipt, export, deleted_at, ticket refused at step 4) and refuses step 2 without the freeze;
`protect_tenant_table` grants DELETE to crm_deleter (test: a later table is purged); the deletion refuses before
touching anything when a tenant table has a wider policy or the role cannot delete it (test), when no files helper is
configured while exports exist (test), or when the receipt no longer matches; queued work is dropped first; re-runs
remove secrets a crash left (Gallabox, Meta Pages); Meta Cloud WhatsApp secrets removed, its webhook by hand (runbook);
work_item is locked before tenant. Deploy note: the role bootstrap runs before migrate in every environment.
Built: migration (schema 71, after 000070): offboarding columns on `platform.tenant` (step, ticket, export id, receipt checksum, wait
end, deleted_at), the lifecycle guard extended to the five steps and the two new state changes (freeze, tombstone), the
`provisioner_lifecycle` policy widened to `offboarding` and `deleted`; `platform.tenant_offboarding_event` (tenant table,
app SELECT, provisioner INSERT); `work_item.runs_when_offboarding`; role `crm_deleter` (bootstrap, no bypass, DELETE on
every tenant table except the kept list, nothing on iam). `src/platform/tenancy/offboarding.ts` (the steps, deletion
order from `pg_constraint`, children first), `src/app/offboarding.ts` (Gallabox `removeConnection`, Meta `removeMetaPage`,
Unite secret removal), `withDeleter` in `src/platform/db`, `tools/ops/offboard-tenant.ts`, runbook
`docs/runbooks/offboard-tenant.md`.
Decisions taken (no accepted decision changed): progress lives in columns on `platform.tenant` (no new non-tenant
table); deletion runs in the operator command, not as a work kind, so `runnableTenantIds` is unchanged; the offboarding
refusal reuses 403 `tenant_suspended` (a new Problem code would trip the breaking-change check); a deleted tenant
answers 401 like an unknown one; kept: invoices, bundles, payments, retention holds, the offboarding record; identity rows
wait for the owner (see Gaps); there is no cache store to clear and search rows are tenant rows.
Gaps: identities of a deleted tenant stay until M12; the clinic's data is gone, the people's sign-in e-mails remain
(iam.identity, identity_tenant, identity_email, identity_credential, webauthn_challenge). No role holds DELETE on those
tables today (only crm_app on login_challenge, for expired codes), and the shared iam tables have no row security, so a
grant would reach every tenant; a SECURITY DEFINER function or row security on iam was ruled out for this task
(coordinator, 2026-12-22). The people concerned are recorded at step 5 (ids only, `offboarding.deletion_started`).
**Follow-up for M12:** remove a deleted tenant's identity links and the identities left with no tenant (with their
e-mails, credentials and challenges; operators untouched), through row security on iam or another reviewed path.
**Follow-ups for M12 (re-check, 2026-12-22):** secrets held by pending WhatsApp and Meta setup requests (the request
tables of 000039 and 000040) are not removed at step 5; with no files helper and no export rows, other files under the
tenant's folder may stay. The step-5 output counts only people with no other tenant as pending (`identities pending`).
No cancel of an offboarding before step 5; each table is deleted in one statement (no batching, fine at today's
sizes); the Gallabox and Meta removals are proven through their adapters' existing tests, not against the live
providers; catalog entries (policy text, dispatcher column, the deleter role rules) are applied (commit abd1ca8b).
Outside messaging follow-up (2026-12-22, `test/offboarding-outside.test.ts`, 8 tests, real adapters against the local Gallabox and Meta Graph fakes): step 5 deletes tenant A's Gallabox webhook at the provider (only A's), unsubscribes only A's Page at Meta, removes every secret of A (Gallabox key pair, Page token, Meta Cloud token), leaves no route or connection row of A; tenant B's webhook, Page subscription, secrets, routes and connections are untouched and no call was made for B; run on its own, a Gallabox number's row stays (marked removed, disconnected routes: released, not deleted) and the Meta Cloud row stays with its secret gone (webhook by hand, as the runbook says); a store that fails between 'marked removed' and the secret delete leaves orphans that the re-run removes without calling the providers again; a tenant with connections but no secret store or Meta app is refused, one with none passes. Not covered: the real Gallabox and Meta endpoints; the Graph host is rewritten to the fake in the test because the offboarding options carry no base URL.
Note from the M11-06 migration review: `platform.tenant_invoice` keeps foreign keys to `platform.tenant` and to
`platform.tenant_bundle`, so offboarding must keep the tenant row and the bundles (or a later migration relaxes those
keys); an invoice stores no snapshot of whom it was for and identifies only by `tenant_id` after deletion.
Reviewers: isolation-auditor, migration-reviewer.

## M11-15 Self-serve signup (backend)
Status: done 2026-12-22 (Claude Code) · Depends on: M11-14 · Migration: yes (committed as 000070) ·
Decisions: PADR-060, 021, 071
Steps: `GET /v1/signup/options` (countries and the hosting country, PADR-060), `POST /v1/signup/start` (e-mail, clinic
name, country; mails a code; rate-limited per address and per client address; enumeration-safe) and
`POST /v1/signup/verify` (code, with the clinic name and country sent again) which runs the SAME provisioning command
(`provisionTenantForEmailAdmin`): tenant `provisioning` -> active, plan1, the country's locale pack, one Location named
after the clinic, the admin by e-mail and signed in (same body and cookie as `POST /v1/auth/session`). No personal data
in URLs or logs. Built as the plan amendments say (`.orchestration/M11-15/03-plan.md`): no new code table, no settings
table.
- [x] A country not on the list is refused; one with a pack is provisioned with its locale and tenant country; the
  answer shows the hosting country. Evidence (line numbers as merged in #241; M11-18 adds tests to the file): `test/signup.test.ts:73` (options: countries + hosting country, no-store;
  a listed country without a pack stops the start), `:86` (400 `not_offered` at start and verify, no mail; text body
  refused), `:109` (tenant AE active, Location in Asia/Dubai, `tenant_plan` plan1, locale seeded, `tenant.provisioned`
  audit with operator `self_serve` and no address, the cookie is a working admin session).
- [x] Concurrent verify requests with one code create one tenant; a wrong or expired code is refused; rate limit 429;
  the daily platform cap refuses the next signup. Evidence: `:156` (5 parallel verifies x 3 rounds: one 201, four 401,
  one tenant), `:199` (wrong, expired, voided and a right code after 5 wrong tries: the same 401; no clinic name in any
  table afterwards), `:226` (6th request per address 429 + Retry-After), `:236` (21st per client address 429), `:242`
  (cap 2: three codes sent, two tenants made, the third verify 429 with Retry-After to the next UTC midnight and no
  tenant, the next start 429; the next day it works), `:169` (a half-made signup is repaired by `--resume`; a repeat
  with the claimed tenant id makes no second tenant).
- [x] Answers are identical for a known and an unknown e-mail. Evidence: `:310` (status, headers and body byte-identical,
  both mailed; a signup code does not sign in; a known person still gets a NEW clinic), `:346` (no address or clinic
  name in any log line; no address in clear in any table).
How it works: the e-mail code machinery was moved out of `createEmailCodeProvider` into `src/platform/identity/codes.ts`
and is used by sign-in and signup alike (code, keyed hashes, the `iam.login_attempt` counters, the sweep, the code check);
`iam.login_challenge` gained `purpose` ('sign_in' | 'signup', default 'sign_in') and `signup_tenant_id`. Verify claims
the code in one platform transaction (row lock on the newest signup challenge, the daily cap re-checked under a
transaction advisory lock, then `consumed_at` and a new tenant id set in one update guarded by `consumed_at is null`),
then provisions outside it with that tenant id (`ProvisionInput.tenantId`, new and optional) and `by: {operator:
'self_serve', ticket: <challenge id>}`, then starts the session through the one helper `startSession` (shared with sign-in).
The service is built in `src/app/main.ts` (`src/app/signup.ts`; composeApi takes it as a dep: building it inside
compose.ts would be an import cycle through provision.ts). Signup counters use their own HMAC domain, so sign-in and
signup tries never mix. The public routes also spend the pre-auth bucket per client address.
Decisions (taken as recommended under the owner's no-approvals instruction of 2026-12-22):
- RECORDED DEVIATION: self-serve countries, the daily cap and the hosting country are CONFIGURATION, not a
  `platform.setting` table (`CRM_SELF_SERVE_COUNTRIES` default every locale-pack country, `CRM_SIGNUP_DAILY_CAP` default
  50, `CRM_HOSTING_COUNTRY` default IN): a change is a deploy. The task text asked for an operator-written table; the
  plan review replaced it (no new non-tenant table, no catalog change, no new write path).
- No signup code table and no stored clinic name: the code reuses `iam.login_challenge` (purpose column); the clinic
  name and country are sent again at verify, so a failed or abandoned signup leaves no personal data.
- The daily cap counts tenants MADE by signup (challenge rows with `signup_tenant_id` set today, UTC), checked at start
  and at verify; codes sent do not count. A capped verify leaves the code unused. Those rows are kept 48 h (not 24 h) so
  the count holds across midnight.
- A signup is always a new clinic, also for an address that already works somewhere (same answer either way).
Gaps (not done here):
- If provisioning fails after the code is claimed (database error), the code is used up and the place counts toward the
  day's cap; the API logs `signup.provision_failed` with the tenant id only, and the operator repairs it with
  `create-tenant --resume`. No automatic retry.
- The `tenant.provisioned` audit row says actor type `operator` with handle `self_serve` (the shared provisioning helper);
  a distinct actor type for self-serve is not added.
- `apps/web/src/api/schema.gen.ts` was not regenerated here (the M11-16 frontend agent owns that file); the backend
  `api-types.gen.ts` was.
Review fixes (migration-reviewer COMMIT, isolation-auditor MERGE; low findings fixed): the daily cap is also checked
before the code check, so a full day answers 429 whether the code is right or not (L1, `test/signup.test.ts` daily-cap
test); signup has its own code mail text (`Mailer.sendSignupCode`: the code and the product name only) and a platform-wide
hourly cap on signup mails, `CRM_SIGNUP_MAILS_PER_HOUR` (default 200), above which every start is the same 429 (L2,
"signup mail" test); the signup session of a person who already works elsewhere reads only the new clinic's Location
(L4).
Runbook note (L3): the guarantee is ONE TENANT PER CODE, not one per person: a person may sign up several clinics with
several codes (each counts toward the daily cap). A verify whose provisioning failed after the code was used leaves a
tenant id in the log (`signup.provision_failed`, ids only); repair it with `npm run ops:create-tenant -- --operator
<handle> --ticket <OPS-n> --resume <tenant id>` and the admin address on stdin.
Release note: deploy with `CRM_SIGNUP_DAILY_CAP=0` (signup closed) and raise it only when no copy of the previous release
is running (an older copy does not know the code's purpose).
Reviewers: isolation-auditor, migration-reviewer (run by the coordinator before `db:commit`).

## M11-16 Signup, billing and suspension screens
Status: done 2026-12-22 (Claude Code; PRs #233, #236, #240, #244, #248; browser run GitHub run 51058682120) · Depends on: M11-15 · Migration: no
Steps: public signup pages (details, country with the hosting country shown, code), the first-run checklist (add a
Location through a new `POST /v1/locations` (permission `locations.manage`) over the capped `createLocation` of M11-03, invite staff, connect WhatsApp through the existing screen, send a first message); Settings > Billing (bundle,
days left, invoices); a suspended-tenant banner and read-only state for admins; maintenance notice.
- [x] Unit tests for signup form validation and the checklist state; browser specs written for signup and billing.
Reviewers: ui-reviewer.
Part A (2026-12-22, branch `m11-16a-billing-screen`): Settings > Billing (`/settings/workspace/billing`, permission
`billing.view`): bundle term, last covered day, days left and phase from the server, payment state in words, renew and
ended notes in the warning look, invoices (number, period, amount via the locale money helper, Issued/Void); no card
field, no pay button. Unit tests `billing-rules.test.ts`; browser spec `tests/settings-billing.spec.ts` (3, run at the
milestone close). Bundle: `cn()` now uses `src/lib/class-merge.ts` in place of tailwind-merge (-4.35 kB), checked
against tailwind-merge on every class string in the app, template and multi-line strings included, plus the
reviewer's edge cases (`class-merge.test.ts`; tailwind-merge stays a dev dependency for that test). All JS 556.39 of
560 kB: the remaining screens have 3.6 kB, so the signup pages and checklist must be small and reuse what exists.
ui-reviewer: MERGE AFTER FIXES, all fixed (last covered day, server days_left, deterministic spec, class-merge
groups, propertyReadSideEffects flag removed, bundle wording, warning look, polish).
Part B (2026-12-22, branch `m11-16b-standing-locations`): new GET /v1/auth/session/standing gives `tenant_state` and
`tenant_mode` (a separate read: adding them to the session answer failed the breaking-change check because SessionInfo
allows no extra fields); both session reads answer 200 for every member while suspended, so a suspended non-admin can sign out with
CSRF; `POST /v1/locations` (tenant-wide `locations.manage`, CSRF, Idempotency-Key, plan cap under the
createLocation lock, audit `location.created` with the country only); tests `test/locations-api.test.ts` (6, incl. a
Location-scoped manager refused), session standing and suspended sign-out in `http-csrf` / `suspension`. Screens: the
standing bar (suspended warning, maintenance info, role=status; refusals 403 `tenant_suspended` / 503
`tenant_maintenance` show the same words; one re-read after Retry-After); the first-run checklist on Today (second
Location with name + time zone from `Intl.supportedValuesOf`, country taken from the existing Location — no country
list in the client; invite staff; connect WhatsApp; Inbox, counted done once opened from the card), hidden in memory
only. Unit tests `first-run-rules.test.ts`, `standing.test.ts`; browser spec `tests/standing-first-run.spec.ts` (3, run
at the milestone close). All JS 559.15 of 560 kB. Reviews: isolation-auditor MERGE (low: Location-scoped test, added);
ui-reviewer MERGE AFTER FIXES, all fixed. Accepted gaps: Locations have no address lines and make no change-feed
entry (configuration, no column); "Add a Location" shows to every admin who can read Members because the client has no
permission list (owner decision 2026-11-10) and a refusal reads as a permission message. Signup pages wait for M11-15
and need bundle room (0.85 kB left).

Part C (2026-12-22, branch `m11-16c-signup-pages`): `/signup` (public; someone signed in goes to the app): clinic name,
work e-mail, country (names from `Intl.DisplayNames` over the codes of `GET /v1/signup/options`, no list in the client;
"Your data is stored in <country>"), then the 6-digit code (the sign-in's input, `one-time-code`), then `/` where the
first-run checklist shows. States: loading, options failed (retry), no country open, field errors, country no longer
offered (on the field), rate limited with when to retry (from Retry-After), wrong/used/expired code (one answer from
the server, one message, a new code offered), offline. Clinic name and e-mail only in component memory. Links between
sign-in and signup. The three calls use the generated types of M11-15 (`schema.gen.ts` regenerated after the merge; verify also handles 400 `not_offered`, and a 429 that can last until the next UTC day is worded in hours); the two POSTs are in `NO_KEY` and `SIGN_IN` of `api/client.ts`
(no Idempotency-Key, a 401 is a refused code). Bundle: made room first by replacing sonner with a small project toast
(`components/ui/toast.tsx`, same API, close button, hover/focus pause, icon per tone; -8.7 kB), the resend countdown
shared as `useSecondsLeft`; All JS 559.48 -> 555.90 of 560 kB with the page (chunk 3.63 kB); no size-limit change.
Tests: `signup-rules.test.ts` (12); `tests/signup.spec.ts` (3, run once locally as a smoke check, pass; the full run is at the
milestone close). Gap: the server gives one 401 for wrong, used and expired codes, so "expired" has no own state.
ui-reviewer: MERGE AFTER FIXES (2026-12-22), fixed: toast queue (nothing dropped, last three shown), toast region a top layer and landmark (F6/Alt+T, Escape, focus returns), toast store test, bad code said on the Code field (also sign-in), focus after refusals/resend/empty submit, per-field server errors with an options re-read after `not_offered`, toasts cleared on sign-out, one Toaster in the gallery; All JS 555.87 kB. Re-review 2026-12-22: the fixes are in; its new findings are fixed in m11-16f.
Follow-up m11-16d (2026-12-22): a refused "Send a new code" on the code step (country no longer offered, field errors, rate limit) now clears the old wrong-code message, says the refusal in the summary with the way back ("Change details") and focuses it; field errors that come with `not_offered` are kept; tests: 1 unit case, `signup.spec.ts` now 4 (passed locally once); All JS 556.19 kB (limit 560).
Follow-up m11-16f (2026-12-22, PR #248): a refused or empty code, e-mail or clinic name sent with Enter is announced
(`components/patterns/announcer.tsx`), sign-in has the same focus handling as signup, a country refused at the last step
points to "Change details", Country says it is required, a held toast is not pushed out. ui-reviewer: merge, after its
blocker on the toast announcement was undone (`toast.tsx` is as before). All JS 556.63 kB (limit 560).

## M11-17 Exit: signup-to-first-message, proofs and close
Status: done 2026-12-22 (Claude Code, PR #243; close steps in `docs/status/M11-CLOSE.md` section 6) · Depends on: M11-16 · Migration: no
Steps: a backend end-to-end test (signup -> verify -> Gallabox connection on the simulator -> first template message
sent); re-run the plan-limit and suspension tests on the controllable clock; A5 re-run; `PROOFS.md` (relabel A3 and
A5 (2) gaps to M12), `STAGE17.md`, close note `docs/status/M11-CLOSE.md`; independent review of the milestone; the
browser gate (`npm run ci -- --browser` or the dispatched GitHub run); release `release/M11`.
- [x] Signup-to-first-message test green. Evidence: `test/m11-exit-signup-to-first-message.test.ts` (7 tests, 3 runs
  in a row green) on the real `composeApi` (identity, signup and one mailer as main.ts builds them) and
  `composeWorkerRuntime`, Gallabox fake, a fetch guard so nothing leaves the machine: signup -> verify -> admin session
  -> WhatsApp connected over HTTP, Location mapped, the marketing template categorized and made sendable -> a patient
  added over HTTP writes in -> the first template message is refused `consent_missing` without consent (nothing
  recorded or sent) and, after the opt-in, accepted, sent by the worker through the fake and moved to `sent` by the
  status webhook, counted in `GET /v1/usage`. Plan 1: the 4th Location is 403 `plan_limit_reached`. A second signed-up
  clinic gets 404 or empty lists for every record of the first. No personal data, code, key or token in any log line.
  Mutation: the consent recorded as an opt-out fails the send step. Consent is recorded with the contact module's
  command (no staff route records consent; forms and inbound do).
- [x] Re-runs on the controllable clock: caps, plans, usage, limits, suspension, lifecycle, maintenance, billing, the
  A5 proof, restore-full, signup: 11 files, 158 tests green. `PROOFS.md`: A3 and A5 (2) gaps relabelled to M12.
  Close note `docs/status/M11-CLOSE.md`.
- [x] Independent review 2026-12-22: PASS WITH FOLLOW-UPS; its two high findings are answered by M11-18 (below).
- [x] Milestone browser run green: GitHub run 51058682120.
Reviewers: independent-reviewer.

## M11-18 Fixes from the independent milestone review
Status: done 2026-12-22 (Claude Code, branch `m11-18-review-fixes`, PR #247) · Depends on: M11-17 · Migration: no · Decisions: PADR-021, 058 D, 030, 031
Steps: a call list after a restore or move; the offboarding deletion refuses until the operator accepts what the export
lacks; an operator signal and a per-address daily limit for signup.
- [x] Every restore or move lists all future active bookings of that tenant only, ids and start times, with the ones put
  back marked. Evidence: `test/restore-full.test.ts` (the list; an attendee-only loss with a crash and a second run).
  Each clause of the query was removed by hand and a test failed.
- [x] Step 5 refuses `export_incomplete` without `--accept-data-not-in-export` and deletes nothing; a resumed run asks
  again when the list has grown. Evidence: `test/offboarding.test.ts` (also: every table and column is either exported
  or listed in `src/platform/export/not-exported.ts`).
- [x] A cap that refuses a signup raises `signup.cap_reached` (`daily_cap`, `mail_cap`, `address_cap`), no address in it;
  at most 10 clinics per client address in 24 hours. Evidence: `test/signup.test.ts`.
Gaps: the reminder re-arm of PADR-058 D 4 is not built (named M12 task); accepting a grown list and then finishing is
read, not tested; the signup counter is not exported anywhere yet.
Reviewers: isolation-auditor (safe to merge), independent-reviewer (merge, after fixes).
