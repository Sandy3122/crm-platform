# Tasks — M17 Operator console (our own admin panel)

Status: **APPROVED 2026-12-26 by the owner ("Approved, start M17").** M17-01 to M17-23 done and merged into the milestone
branch `m17-operator-console` (2026-12-27); merged into `main` by pull request #364 and **released 2026-12-28 (`prod` and
tag `release/M17` at `7012d8f9`)**. Nothing is deployed.
Close note: `docs/status/M17-CLOSE.md`. Planned from the owner's
answers of 2026-12-26 (recorded below). One task = one branch from the latest `main` = one pull request.
Format follows `docs/build/TASKS-M12.md`. M17 is a new milestone, not in `docs/knowledge/claude/14_CRM_LAUNCH_BUILD_PLAN.md`.

## What M17 is

A separate, locked web panel for **our own team** (the company that runs the CRM). Every job our team does today with
a terminal command in `tools/ops/` in normal work moves into the panel (the restore and move loads and connecting Unite
stay terminal commands, owner 2026-12-27, see exit criterion 3), so we see all businesses in one place, act on them with
buttons, and every action is logged with who, what, when and why. It also adds online payments (Razorpay and Stripe),
platform settings, system health, e-mail settings and notices to businesses.

Businesses keep using the normal CRM. Once our team creates a business in the panel, its first admin gets an invite
and takes over from there.

## Exit criteria

1. Every command in `tools/ops/` that our team runs in normal work has a panel action with the same checks, preview,
   reason and log entry (list in "Ops commands and where they go"). Only the very first owner account is created from
   the terminal (bootstrap).
2. Our team signs in with an e-mail code plus an authenticator-app code; roles owner, support and billing are enforced
   on every action at ONE enforcement point; every action lands in the operator activity log.
3. A business can be created, planned, billed (manual, Razorpay or Stripe), suspended, reactivated, put in maintenance
   and offboarded from the panel, with the same human gates as today. For a restore or a move the panel shows where the
   business stands and runs the light steps (export for a move, cancel a move); the loads themselves, and connecting
   Unite, stay terminal commands for M17, because a restore holds the whole export in the web server's memory (owner,
   2026-12-27, asked as multiple choice: "Yes, keep them as commands"). Follow-up: a background job with progress.
   (Was: "... offboarded, restored and moved from the panel".)
4. Razorpay and Stripe work end to end in their test modes: payment link per bundle, optional automatic renewal,
   signed provider callbacks, one payment recorded once. Both stay OFF until an owner switches them on.
   (M17 proves this against simulated provider answers, not the providers' real test modes; the run against the real
   test modes is a follow-up before the first deployment, `docs/status/M17-CLOSE.md`.)
5. Isolation and security tests green (new platform tables, the ops routes, the founder look being read-only, the ops
   session never reaching `/v1`, a tenant session never reaching `/ops/v1`).
6. Independent review passed; status files and `docs/status/PROJECT_STATUS.md` updated.

## Readiness (PADR-073)

M16's code is in `main`; `release/M16` waits for the owner's yes on #358 (and #355 infra). Every list (a) proof is
PARTIAL with its gaps tied to milestones (`docs/status/PROOFS.md:11-29`); none fails. M17 needs no AWS to build, so it
can start once this plan is approved. Live payments and the ops web address need AWS (M15) before go-live.

## Owner's answers (2026-12-26)

| Question | Answer |
|---|---|
| Who uses the panel | Our team, with roles: **owner** (founders, everything), **support** (help businesses, reset logins, no money or plans), **billing** (payments and invoices only) |
| How our team signs in | **E-mail one-time code + authenticator-app code** |
| Seeing inside a business | **Founders (owner role) may look without asking.** Read only, and **not shown to the business** |
| Payments | **Manual entry first, plus Razorpay and Stripe.** Payment link per bundle now, automatic renewal as an option. Stripe account is live, Razorpay exists; providers are switched on later from the panel |
| Founder look safeguards | **All except the e-mail alert** to the other owners |
| Two owners for risky actions | **No, one owner is enough** (reason, preview and the authenticator code again still apply) |
| Extra scope | System health, platform settings, notices to businesses, our team's activity log, other settings, sending e-mails, **creating new customer accounts** (the business takes over after), and **everything in `tools/ops/` from the panel** |

## Owner points (answered 2026-12-26 unless marked open)

1. **Changing accepted decisions** (never silently). M17-01 records them:
   - **PADR-102 (new)**: the operator console, its own web address, platform-wide operator sessions, roles, the
     operator activity log.
   - **Amendment to PADR-023**: owners may open a business read-only without its approval, hidden from the business.
     Today's rule is "no standing super-admin; access only with the business's approval".
   - **Amendment to PADR-091 / M10-14**: operators may sign in with our e-mail code under a separate operator issuer
     (`crm-ops`), with an authenticator code always required. Today the e-mail issuer can never be an operator.
   - **Amendment to PADR-097**: Razorpay and Stripe adapters behind the existing payment port; closes Q-052.
2. **Warning about the hidden founder look** (security, not legal), given 2026-12-26: if a founder's account is
   stolen, someone can read every business's customers and messages, and the businesses would never see it. Kept by
   the owner: the authenticator code again to start each look; a reason and a ticket; it ends by itself after 2 hours
   (8 hours at most); read only (no edits, exports, downloads or sends); recorded in our activity log, which no one can
   edit or delete. Declined by the owner: the e-mail alert to the other owners. Whether businesses must be told in
   their contract is for the owner's legal team.
3. **Two owners for risky actions**: declined by the owner, one owner is enough. Warning recorded: one person or one
   stolen owner account can close a business or change live payment keys alone. Kept: owner role only, reason,
   preview, the authenticator code again within 10 minutes, and the activity log.
4. **(taken as recommended 2026-12-26 under the owner's standing instruction)** **The panel's web address**: its own address, for example `ops.<your domain>`, separate from the CRM's. Optional
   office or VPN internet-address limit in front of it (set up in M15 infrastructure). Recommended: own address now,
   address limit on.
5. **(taken as recommended 2026-12-26 under the owner's standing instruction)** **Which provider for which business**: Razorpay for businesses billed in Indian rupees, Stripe for every other
   currency (for example AED). The owner can change the provider per business. Recommended: yes.
6. **(taken as recommended 2026-12-26 under the owner's standing instruction)** **Session lengths for our team**: signed out after 30 minutes idle and 8 hours at most; the authenticator code again
   for sensitive actions if it was last entered over 10 minutes ago. Recommended: yes.
7. **Tax details on invoices** (GST, VAT numbers, tax lines) belong to your finance and legal team. M17 keeps invoices as
   today (amount and currency) unless you give the rules.
8. **Protected paths this milestone must change** (owner approval each time): `tools/checks/db-catalog.ts` (new platform
   tables and policies), `.github/` (build and test the new `apps/ops` app), `infra/` (the ops web address, later).
   Approved for all of M17 by the owner's standing instruction of 2026-12-26 ('you no need to ask for any kind of
   approvals you have all rights ... Never stop for any kind of approvals').
9. **Supplied at bootstrap, not stored in the repository**: the founders' e-mail addresses for the first owner accounts,
   Razorpay and Stripe keys (entered in the panel into the locked safe for passwords).

## Decisions this milestone carries out

- PADR-023 operator access (`docs/knowledge/claude/05b_CRM_DECISIONS_019-034.md:128-160`, consolidated
  `05e_CRM_DECISIONS_STAGE15-16.md:103`): support access with the business's approval stays for the support role.
  Amended for owners (M17-01).
- PADR-031 lifecycle and the human gate (`05b:364-390`): the panel never automates suspend or offboard.
- PADR-071 e-mail code sign-in behind the identity seam (`docs/decisions/05f_CRM_DECISIONS_STAGE17-.md:185-300`).
- PADR-091 second factor (`05f:2314-2386`): amended for operators (M17-01).
- PADR-097 billing (`05f:2998-3052`): a bundle's end never suspends by itself; invoice numbers never reused; no card
  data; amended for Razorpay and Stripe.
- PADR-098 suspension safety (`05f:3097-3136`).
- PADR-090 (`05f:2212-2290`): a cross-tenant platform view needs its own decision, given by PADR-102.

## What already exists (do not rebuild)

- Ops commands with their checks, previews and audit: `tools/ops/*.ts` (list below). The panel calls the SAME functions
  in `src/platform/*`; the commands stay as a fallback and for tests.
- Operator identities and access requests: `src/platform/identity/index.ts:586-622,741-763`; reset second factor
  `src/platform/identity/second-factor.ts:790-810`; operator issuers `src/platform/config/index.ts:707-769`.
- TOTP: `src/platform/identity/second-factor.ts`. E-mail codes: `src/platform/mail/` (texts are code).
- Plans, bundles, invoices, decision-due: `src/platform/billing`, `platform.plan`, `platform.tenant_plan`,
  `platform.tenant_bundle`, `platform.tenant_invoice`, `platform.tenant_bundle_payment`.
- Lifecycle: `src/platform/tenancy/lifecycle.ts`. Export, restore, move, offboard: `src/platform/export`,
  `src/platform/restore`, `tools/ops/offboard-tenant.ts`.
- Secrets store, runtime writes (put, rotate, remove): `src/platform/secrets/index.ts:46-91`, AWS Secrets Manager adapter.
- Staff UI components and design system: `apps/web/src/components`, `docs/ui/DESIGN_SYSTEM.md`.

## Ops commands and where they go

| Command (`tools/ops/`) | Panel place | Role | Gate |
|---|---|---|---|
| `create-tenant` | Businesses → New business | owner, support | reason |
| `create-sandbox` | Businesses → New test business | owner, support | reason |
| `set-plan` | Business → Plan and limits | owner | reason, preview |
| `record-bundle` | Business → Billing | owner, billing | reason, dry run preview |
| `decision-due` | Home → Needs a decision | all | read only |
| `tenant-lifecycle` | Business → State | owner | reason, impact preview |
| `offboard-tenant` | Business → Close account | owner | reason, preview, step-up; business's export confirmation stays |
| `restore-tenant`, `move-connections` | Business → Restore or move | owner | reason, preview, step-up |
| `reset-second-factor` | People → Staff user | owner, support | reason, ticket |
| `request-operator-access` | Business → Support access | support, owner | business approves |
| `create-operator-identity` | Our team → Invite | owner | reason, step-up |
| `clear-ip-allowlist` | Business → Security | owner, support | reason, ticket |
| `secret-orphans` | Platform → Maintenance | owner | preview |
| `renew-feed`, `ad-results-stop`, `lead-lines` | Business → Connections | owner, support | reason |
| `clear-erased-messages`, `backfill-role-templates` | Platform → Maintenance | owner | preview |
| `register-client.mjs`, `ops-config` | Platform → Settings | owner | reason |

## Design in short

- **Separate app, separate address, separate session.** New Vite app `apps/ops` (reuses the design system and
  components; the CRM's own bundle never contains panel code). API routes under `/ops/v1`, answered only on the ops
  address, with their own OpenAPI file `api/ops-openapi.yaml` (not public). Own cookie `__Host-crm_ops_session`,
  platform-wide session stored server-side in `platform.operator_session`. A CRM session is refused on `/ops/v1` and an
  ops session is refused on `/v1`.
- **Operator accounts** in `platform.operator` (role, state, e-mail kept encrypted, issuer `crm-ops`); TOTP required at
  every sign-in; passkeys when M10-04c lands.
- **One permission check** for ops routes (`src/platform/ops/policy.ts`), the same way tenant routes have one.
- **One activity-log helper**: every ops action writes `platform.operator_action` (operator, role, action code,
  business id, reason code, ticket, result, time; never personal data). Add-only: the app role cannot update or delete.
- **Cross-business views show platform data and counts only** (state, plan, usage counts, bundle dates, health counts)
  through approved read functions; no customer data, no names of customers.
- **Founder look** reuses the temporary-Membership machinery of PADR-023 with a read-only template, an owner approver
  in place of the business, and entries written to our activity log in place of the business's log.
- **Payments**: the existing payment port gets `razorpay` and `stripe` adapters next to `manual`. Keys live in the
  locked safe (platform scope). Provider callbacks arrive at `/ops-hooks/razorpay` and `/ops-hooks/stripe`, are checked
  by signature, and are recorded once by provider event id. A failed or missing payment never suspends: it puts the
  business on the decision-due list.

## Rules for every task

- New tables: tenant tables get ENABLE + FORCE row security and the standard policy; platform tables are listed in
  `tools/checks/db-catalog.ts` (owner approval). Unique constraints include `tenant_id` where it exists.
- All SQL through `src/platform/db`. Ops reads of platform tables through `withPlatform`; actions on one business
  through the existing helpers with that business as the context.
- No personal data in URLs, page titles, logs, the activity log or browser storage. Business ids in URLs, never names.
- One migration task at a time; `migration-reviewer` before `db:commit`; a migration task raises `SUPPORTED_SCHEMA.min`.
  First free migration number: 000100 (check git first).
- Every ops route: two tests (works for the right role, refused for the wrong role and for a CRM session). Money,
  sign-in, the founder look and isolation get full tests (AGENTS.md "Always test").
- New screens: loading, empty, error and no-permission states; at most 10 browser tests per screen, run at the
  milestone close. All text through i18n, in plain sentence case.
- Reviewers: `isolation-auditor` on every task that touches data access, sessions or routes; `migration-reviewer` on
  migrations; `ui-reviewer` on `apps/ops` and `apps/web` changes.

## Task order

Part A must come first, in order. After M17-05, parts B, C, D and E can run one task at a time in any order, except
where "Depends on" says otherwise. Part F closes.

# Part A — Foundation

## M17-01 Own-words check and decision records
Status: done 2026-12-26 (Claude Code), branch `m17-01-decisions`, documents only · Depends on: plan approved · Migration: no · gate: own-words operator console
Steps: own-words check (sessions and the founder look). `decision-recorder` drafts PADR-102 and the three amendments
(PADR-023, PADR-091, PADR-097) in `docs/decisions/05f_*.md` with the owner's answers above, the warning about the hidden
look, and the safeguards; add them to the owner-decision list in `docs/status/STAGE17.md`; close Q-052.
Own-words check: not asked: the owner's standing instruction of 2026-12-26 ("Never stop for any kind of approvals"); can
be asked at the milestone close. Not scored.
- [x] Four records written in the required structure, owner's answers quoted, on the owner-decision list. Evidence:
  `docs/decisions/05f_CRM_DECISIONS_STAGE17-.md` §48 PADR-102 (lines 4193-4324, with the declined two-person rule and its
  warning in point 10), §49 amendment 1 to PADR-023, the founder look with the owner's warning and kept and declined
  safeguards (4325-4404), §50 amendment 1 to PADR-091 and M10-14, issuer `crm-ops` (4405-4463), §51 amendment 1 to
  PADR-097, Razorpay and Stripe, answers Q-052 (4464-4540; the 08b and 05f:14/525 lines are listed as "read as" and
  "owner refresh only", the snapshot is not edited). Owner-decision list `docs/status/STAGE17.md` items 151-154.
  Owner points 4, 5 and 6 taken as recommended and recorded in §48 and §51. Fix round 1 after the independent review (NOT READY: 1 high, 2 medium): the operator hand-off to `/v1` and the issuer rule (§48 points 11-12, §50), the PADR-023 Stage 06 note marked CHANGED, look reads logged first in `platform.operator_look_read` (§49 point 6), provider callbacks on the public API address (§51 point 7), and the low findings. Checked against PADR-003/019/020, 031, 071,
  090 and 098: the only changed texts are named in each record's "Changes to accepted texts" or "Exact text that
  changes" (PADR-019 and PADR-071 for `/ops/v1` only). `AGENTS.md` next decision number: PADR-103.
Reviewers: independent-reviewer.

## M17-02 Operator accounts, roles and the activity log (data)
Status: done 2026-12-26 (Claude Code), branch `m17-02-operator-data`, merged into `m17-operator-console` (`b3038b6e`); migration
`migrations/committed/000100-m17-02-operator-accounts-sessions-and-the-add-only-operator-.sql` after migration-reviewer and
isolation-auditor fixes; tests green in the reviews and in the M17-23 run (a1-m17-operator) · Depends on: M17-01 · Migration: yes (000100)
Steps: `platform.operator` (id, issuer `crm-ops`, encrypted e-mail plus a keyed lookup value, role owner|support|billing,
state active|disabled, created, disabled_at); `platform.operator_session`; `platform.operator_action` (add-only). Grants: the app role
inserts actions and never updates or deletes them. Catalog entries (owner approval). Bootstrap command
`tools/ops/create-first-owner.ts` that works only while no owner exists.
- [x] The app role cannot update or delete `operator_action` (real SQLSTATE): 42501 from the grants, and a trigger refuses even
  the owner role (23514), TRUNCATE included — `test/proofs/a1-m17-operator.test.ts:143,162`.
- [x] The bootstrap command refuses once an owner exists: exit 2, nothing stored, also for a disabled owner and for two runs at
  once — `test/ops-first-owner.test.ts:99,124,136`.
- [x] No e-mail address readable in plain text in the table or the log: every column of the three tables scanned as the
  superuser; the sealed value opens only with its own operator id — `test/proofs/a1-m17-operator.test.ts:188`; the command never
  prints it — `test/ops-first-owner.test.ts:63,99,113`.
Choices made (BRIEF standing permission, 2026-12-26): an operator is tied to a global identity (`iam.identity`, issuer `crm-ops`,
subject = operator id), so M17-03 reuses `iam.identity_credential` for the authenticator code and the founder look reuses
Membership (no new credential table). The address is sealed under the identity encryption key with the operator id as additional
data, found by an HMAC in its own domain (`operator_email`), so it never collides with a staff address in `iam.identity_email`.
The log's `result` is attempted|done|refused|failed|preview (PADR-102: an action inside one business writes `attempted` first,
then its result row, never an update) and `duration_minutes` (60-480, the founder look's length); the look's per-read log is a
separate table in M17-17. The log's `business_id` has no foreign key (a refused action may name an unknown id); every log column is a code, id or time,
CHECKed to its shape. The address comes on stdin, never as a flag (`CRM_FIRST_OWNER_EMAIL` only for automation, removed from the environment once read).
After review: an operator's identity is held by a trigger to issuer `crm-ops` and subject = operator id; states
invited|active|disabled; end reasons add role_changed and factor_reset; an ended session cannot be updated at all; an
`attempted` row needs a correlation id. Session columns for M17-03:
`token_hash`, `last_seen_at` (30 min idle), `expires_at` (8 h), `step_up_at` (10 min step-up), `ended_at`/`end_reason` (ended
stays ended). `SUPPORTED_SCHEMA` {100, 100}. Follow-up for M17-18: "the last owner cannot be disabled or demoted" is code, not a
trigger.
Reviewers: migration-reviewer, isolation-auditor.

## M17-03 Operator sign-in: e-mail code and authenticator code
Status: done 2026-12-26 (Claude Code), branch `m17-03-ops-signin`, merged into `m17-operator-console` (`d9d766d6`, review
follow-ups `fe587a93`); isolation-auditor findings fixed · Depends on: M17-02 · Migration: no (reuses 000100 and the iam tables)
Steps: issuer `crm-ops` behind the identity seam; code only to an active operator's address (unknown address answers
the same as a known one); TOTP enrolment forced at first sign-in, TOTP at every sign-in; session cookie
`__Host-crm_ops_session` (HttpOnly, Secure, SameSite=Strict), 30 min idle, 8 h max; CSRF; step-up (TOTP within 10 min)
for sensitive actions; rate limits on code requests and attempts; e-mail to the operator on every new sign-in;
`CRM_OPERATOR_ISSUERS` accepts `crm-ops`.
- [x] Sign-in fails without the TOTP code; a disabled operator cannot sign in; old sessions end when disabled —
  `test/ops-sign-in.test.ts:61,122,174,224`; a role change and an authenticator reset end them too — `:247,257`; refused
  app codes (sign-in and step-up) are logged — `:122`; a new enrolment voids the earlier secret — `:157`.
- [x] An ops session is refused on `/v1`; a CRM session is refused on `/ops/v1` — `test/ops-sign-in.test.ts:317` (and `/v1`
  is a plain 404 on the ops address); on any other address the ops routes answer like an unknown route — `:372`.
- [x] Brute force: attempts limited per address and per internet address — code requests and wrong codes
  `test/ops-sign-in.test.ts:398,479`, per (address, internet address) pair so another place is not locked out, plus a
  ceiling per address — `:418,436` (a known browser is not held by it, `:449`); authenticator codes `:497`; CSRF `:548`;
  idle and 8 h ends `:284` (line numbers refreshed 2026-12-27).
- [x] (isolation review HIGH-1, PADR-102 point 12) An active console operator resets a lost staff second factor and asks a
  business for access, also with only `CRM_OPS_HOST` set; a crm-ops identity without an active operator row is refused —
  `test/ops-operator-powers.test.ts:112,136,196` (functions and both terminal commands; refreshed 2026-12-27).
Choices made (BRIEF, owner points 4-6 as recommended): own address `CRM_OPS_HOST` (dev/test default `ops.localhost:<port>`);
30 min idle, 8 h at most, step-up 10 min (the sign-in counts as one). The e-mail code reuses `iam.login_challenge` keyed by
the operator address HMAC (`operator_email` domain); counters in `iam.login_attempt` (own domains); the authenticator in
`iam.identity_credential` of the crm-ops identity (code in `second-factor.ts`, shared). The pre-auth cookie is sealed and
makes at most one session. 05f section 50: `crm-ops` is fixed in code and NOT accepted in `CRM_OPERATOR_ISSUERS` (that list
stays https only, so a crm-ops identity without an operator row is never an operator); production starts with either the list or
`CRM_OPS_HOST` — `src/platform/config/api-production.test.ts` ("operator console address"). An invited operator becomes
active at the first sign-in. Ops problems have their own registry (not in the public contract).
Reviewers: isolation-auditor.

## M17-04 Ops API skeleton: routes, roles, log
Status: done 2026-12-26 (Claude Code), branch `m17-03-ops-signin` (with M17-03), merged into `m17-operator-console` (`d9d766d6`) · Depends on: M17-03 · Migration: no
Steps: `/ops/v1` router served only for the ops host; `api/ops-openapi.yaml` and its generated client; the one role
check `src/platform/ops/policy.ts` (action → roles, step-up); the one log helper writing
`operator_action` in the same transaction as the action.
- [x] Every ops route is in the policy table (a check fails the build if one is missing) — `test/ops-policy.test.ts:88,121`
  (only `route()` sets the policy marker; the routes without it must be exactly the 7 pinned public ones; routes, actions
  and `api/ops-openapi.yaml` agree both ways; an unknown action or an unpinned public route refuses to register).
- [x] An action and its log row are saved together or not at all — `test/ops-activity.test.ts:53,72,86`; inside one
  business the `attempted` row comes first and the action does not run without it — `:119,142,160`.
- [x] A sensitive action without a recent authenticator code is refused — `test/ops-policy.test.ts:217` (403
  `step_up_required`, logged), wrong role and 401 before 422 `:250`, role table `:143,188`.
Choices made: the router is an encapsulated plugin (`src/platform/http/ops/router.ts`) checking the raw Host header; every
route goes through `route()` (session, CSRF, `decideOps`, refusal logged). `api:lint` lints both contracts; the generated
types are `src/platform/http/ops/api-types.gen.ts` (`npm run api:ops-types`), for `apps/ops`. `business.read` is open to every
role (support and billing need the list for their work). Helpers `disableOperator`, `changeOperatorRole` end sessions
(M17-18 adds the last-owner check and the routes).
Reviewers: isolation-auditor.

## M17-05 Ops web app shell
Status: done 2026-12-26 (Claude Code), branch `m17-05-ops-shell`, review findings repaired, merged (`3bdee382`); size
budget changed by the owner 2026-12-27 (below) · Depends on: M17-04 (built in parallel against `.local/m17-plans/ops-api-contract.md`) · Migration: no
Steps: `apps/ops` (Vite, Tailwind 4, shared components and tokens), sign-in and TOTP enrolment screens, layout and
menu (Home, Businesses, People, Money, Our team, Platform, Activity log), the four states, i18n, its own build and size
limit, no service-worker caching of answers, nothing personal in the browser's storage. CI builds it (`.github/`,
owner approval).
Choices made (standing permission of 2026-12-26): the staff UI's kit is shared without copying: `apps/ops` resolves `@/`
to `apps/web/src` (only `components/ui`, `components/patterns` and `lib`, a dependency-cruiser rule) and replaces
`@/lib/i18n` with its own (locales en and ar, key `crm-ops-locale`); tokens by importing `apps/web/src/index.css`.
Menu by role: Home and Businesses all roles, People owner and support, Money owner and billing, Our team, Platform and
Activity log owners only (the server's 403 stays the judge). QR code drawn in the page with `uqr` 0.1.3 (MIT, no
dependencies). No service worker at all. Idle: warning at 28 minutes, sign-out at 30, activity shared across tabs.
- [x] Builds separately; the CRM's bundle contains no ops code (size check). Evidence: `apps/ops/package.json` scripts
  and `size-limit`: two limits since the owner's decision of 2026-12-27 ("Two limits, like the CRM"; commit `63cc60e9`):
  first load (entry chunk) 215 kB, measured 206.7 kB gzip, and all JavaScript 300 kB, measured 251.8 kB gzip, replacing the
  single 175 kB all-chunks limit (the shared libraries alone are about 150 kB; the size work of `01608c1e` took it from
  266.5 to 244.4 kB before the later screens); CSS 15 kB, measured 10.4 kB; CI job `ops`
  (`.github/workflows/ci.yml:183`) and the web job's step `apps/ops/build/check-web-bundle.ts` (`ci.yml:181`; local run:
  "155 files, no operator-console code"; the same script on the ops build finds its marks); dependency-cruiser rules
  `web-never-imports-ops`, `ops-shares-only-the-web-ui-kit` (`.dependency-cruiser.cjs:79,93,102`); storage rule
  `ops-storage-only-display-choices` (`tools/checks/repo-rules.ts:52`, `test/repo-rules.test.ts`). Fetch client:
  `apps/ops/src/api/client.test.ts:52-75` (CSRF), `:83-118` (one repeat after step-up), `:126-138` (401 -> sign-in);
  menu by role `apps/ops/src/nav/menu.test.ts:9-34`.
- Review repairs (ui-reviewer, isolation-auditor, 2026-12-26): signing out (by hand, at the idle limit or on a 401)
  closes the step-up prompt and signs out every open tab (`apps/ops/src/session/tabs.ts`, `store.ts`;
  `apps/ops/src/session/store.test.ts`); keys and clicks do not close the idle warning; focus goes to the set-up
  heading; skip link; display menu at phone width; state titles in heading order; the console's components and `uqr`
  in `apps/web/COMPONENTS.md`; the boundary rule follows indirect imports (`ops-never-reaches-web-internals`; the
  standing words moved to `apps/web/src/lib/standing-words.ts` so `states.tsx` no longer pulls in the API client) and
  the storage rule also scans the staff UI's shared kit. The dev proxy sends `Host: ops.localhost:3000`
  (`CRM_OPS_HOST`). For the server and infra (M17-04, M15): the console's host sends `Content-Security-Policy:
  frame-ancestors 'none'` and `X-Frame-Options: DENY` as response headers and serves no `.map` files.
- [x] Sign-in flow works in the browser (one browser spec). Evidence: `apps/ops/tests/sign-in.spec.ts:11` (enrolment:
  CSRF on every call, QR drawn in the page, address not in URL, title or storage, only display keys stored, no other
  origin, sign-out) and `:92` (support role, wrong code, menu, typed address shows no permission). Written for the
  milestone close; run once locally to check it: 2 passed.
Reviewers: ui-reviewer.

# Part B — Businesses

## M17-06 Business list and business page
Status: done 2026-12-26 (Claude Code), branch `m17-06-businesses`, isolation-auditor and ui-reviewer findings fixed, merged (`0854c784`) · Depends on: M17-05 · Migration: no
Steps: list of businesses (name of the business, country, state, mode, plan, staff seats used, locations used, bundle
end, decision-due flag, created); filters by state, plan, country, decision-due; search by business name or id;
business page with the same facts plus recent ops actions. Counts through approved platform read functions.
Choices made (standing permission of 2026-12-26; review fixes of the same day): no migration. The list pages FIRST: one
page of ids from the dispatcher role (state and a whole id narrowed in SQL, newest id first, `businessIdPage` in
`src/platform/tenancy`), then only that page's businesses are read, each in its own `withTenant` transaction. A filter
that needs a business's own data (plan, country, decision-due, a name part) walks the ids a chunk at a time and stops once
the page is full and one more matches (`total` is then null, `more` true). A business that cannot be read is an
unreadable row (id, state, mode) and the route logs its id and error code. Search text goes in a POST body
(`POST /businesses/search`), never in a URL. Open for the owner: a read function across businesses (one query for the
filters) needs `tools/checks/db-catalog.ts` to allow it (it forbids SECURITY DEFINER functions), so it is not drafted.
Reads write no activity-log row. "Mode" is the tenant's normal or maintenance; a test business shows a "Test" badge.
Server: `src/platform/ops/businesses.ts` (list, facts, recent actions, options), routes
`src/platform/http/ops/business-routes.ts` (all through `router.route`), `api/ops-openapi.yaml` (tag Businesses).
Screens: `apps/ops/src/pages/businesses.tsx` (filters and page in the address, the business id in links, never the
name), `apps/ops/src/pages/business.tsx`; the tab title is the page name only.
- [x] Shows no customer data; counts only (test). Evidence: `test/ops-businesses.test.ts:129` (only the allowed keys on
  list rows and the page; a synthetic customer of the business never appears), `:158` (recent actions are codes and
  ids), `:242` (filters, search in the body, paging first with an exact total, early stop with `total` null), `:282`
  (an unreadable business is a row with its error code; the list still answers), `:336` (no session and a CRM session:
  401 on every route), `:354` (unknown and malformed id: the same 404), `:361` (unknown on the CRM address).
- [x] Support and billing roles see the list; actions they may not do are not shown. Evidence: server
  `test/ops-businesses.test.ts:182` (support and billing read), `:194` (billing refused and logged); screens
  `apps/ops/src/lib/business-filters.test.ts` (what each role may start; filters in the address), browser specs
  `apps/ops/tests/businesses.spec.ts` (11, with one axe check per screen; billing sees no create buttons and no resend;
  run once locally after the review fixes: 11 passed).
Reviewers: isolation-auditor, ui-reviewer.

## M17-07 Create a business from the panel
Status: done 2026-12-26 (Claude Code), branch `m17-06-businesses` (with M17-06), isolation-auditor passed, merged (`0854c784`) · Depends on: M17-06 · Migration: no
Steps: "New business" form (business name, country, time zone, currency, plan, first admin's e-mail) → the
`create-tenant` function plus the first admin's invite; resend the invite; "New test business" (`create-sandbox`).
Choices made: the panel and `tools/ops/create-tenant.ts` both call `createBusiness` (`src/app/provision.ts`), which
gained the time zone, currency and plan (the command got `--time-zone`, `--currency`, `--plan`); the test business
calls `createSandbox`. Every create needs a reason and a ticket (`src/platform/ops/policy.ts`; the commands store the
ticket in the audit), and the steps are logged as attempted, then the result (`runBusinessSteps`). Resending the invite is
its own action (`business.invite_resend`), only for a business being set up or active (else 409 `business_state`); the
operator is the actor of the invite's audit row. A plan other than
the starting plan needs the owner (`plan.set`). A test business also invites its admin when it is made. The admin's
address goes only into the request body and the invite: never into the activity log, a URL or a log line.
- [x] A business created in the panel equals one created by the command (same rows, same audit). Evidence:
  `test/ops-create-business.test.ts:175` (the command run as a process against the panel: the same row counts in every
  business table, the same audit rows and the same tenant, location and plan rows; the invite is the only addition).
- [x] The first admin gets the invite and can sign in to the CRM. Evidence: `test/ops-create-business.test.ts:232`
  (the link from the dev mail file signs the admin in, `POST /v1/auth/invite` answers `signed_in`; a resend voids the
  earlier link; after use a resend is refused 409; the resend's own log rows; the operator as the audit actor), `:269`
  (a suspended business gets no new invite, 409 `business_state`), `:290` (plan needs the owner), `:321` (422 names
  fields only; the address is in no answer, log line or activity-log row), `:371` (test business made once, repeat
  changes nothing, another address 409). Screens: `apps/ops/src/pages/new-business.tsx`, `new-test-business.tsx`, unit tests
  `apps/ops/src/lib/business-form.test.ts`, browser specs in `apps/ops/tests/businesses.spec.ts`.
Reviewers: isolation-auditor.

## M17-08 Plans and limits
Status: done 2026-12-26 on `m17-08-business-actions` (Claude Code), security, migration and UI reviews done, merged (`4f00d69c`) ·
Depends on: M17-06 · Migration: yes, committed as `000105-m17-08-09-10-plan-editor-guard-provisioner-plan-grants-and-t.sql` (schema 105)
Steps: business → plan and per-business limits within bounds (`set-plan`, preview, reason); Platform → plan editor
(limits and their bounds for plan 1 and plan 2; add a plan), owner only.
What was built: `src/platform/http/ops/plan-routes.ts` calls `setTenantPlan` (the function of `tools/ops/set-plan.ts`);
its dry run is the preview. The plan editor is `src/platform/limits/plan-editor.ts` (`/plans`, `/plans/{code}`): every
limit named once, whole numbers, min <= value <= max, rate limits always not overridable; a change of bounds that would
leave a business's override outside them is refused (`overrides_outside_bounds`). It writes the catalogue as the
provisioning role, which already writes `platform.tenant_plan` for provisioning and set-plan: column grants on
`platform.plan` to that role only (insert code, limits, bounds; update limits, bounds; never delete or rename). The
application role still only reads it (the A1 proof is unchanged), and the new trigger `platform.plan_guard` refuses a plan
out of shape (23514). The Platform page link to `/platform/plans` in `section.tsx` is a stopgap; M17-20 owns that page.
Screens: `apps/ops/src/components/plan-panel.tsx`, `apps/ops/src/pages/plans.tsx` (`/platform/plans`).
- [x] Out-of-bounds values refused by the panel and by the database trigger. Evidence:
  `test/ops-business-actions.test.ts:246` (an override outside the bounds: 422 from the panel, 23514 from the database
  trigger; not overridable refused), `:284` (the plan editor: 422 `value_outside_bounds`, `missing_limit`, the database
  refuses again with 23514), `:317` (`overrides_outside_bounds` 409), `:223` (set-plan with preview and the audit row),
  `:154`/`:182` (roles, CRM session); form checks `apps/ops/src/lib/business-actions.test.ts`.
Reviewers: isolation-auditor, migration-reviewer (before `db:commit`), ui-reviewer.

## M17-09 State: suspend, reactivate, extend, maintenance, decision-due
Status: done 2026-12-26 on `m17-08-business-actions` (Claude Code), reviews done, merged (`4f00d69c`) · Depends on: M17-06 ·
Migration: yes (the daily mail's claim table, in 000105)
Steps: business → State with the impact preview (counts only) and the allowed actions (`tenant-lifecycle`); Home →
"Needs a decision" (`decision-due`); daily e-mail to owners listing it.
What was built: `src/platform/http/ops/state-routes.ts` calls the functions of `tools/ops/tenant-lifecycle.ts`
(`checkTransition` and `previewImpact` for the preview; `suspend`, `reactivate`, `extendSuspension`, `startMaintenance`,
`endMaintenance`, `setClinicPhone`), with the API's registry for the administrators' notice; a refusal answers 409 with
the command's code and the ids it names (`ids`, new in the Problem schema). `GET /decision-due` uses `listDecisionDue`.
Choice: the daily mail is not a work kind (work items belong to one business; this mail is for our team). It runs in
the worker's hourly sweep (`src/platform/ops/decision-due-mail.ts`, `src/app/worker.ts`). The claim table
`platform.ops_daily_mail` sends it once a day (at most 3 tries, 50 minutes apart), to active owners only, with counts and
a link and no business name or id (`Mailer.sendOpsDecisionDue`, text in code). Screens: `state-panel.tsx`,
`apps/ops/src/pages/home.tsx`.
- [x] Illegal changes are refused exactly as the command refuses them. Evidence: `test/ops-business-actions.test.ts:334`
  (`clinic_phone_missing`, `illegal_transition` from the change and from the preview, logged with the command's code).
- [x] Nothing changes by itself at day 30 (PADR-098 kept). Evidence: `test/ops-business-actions.test.ts:361` (day 31:
  still suspended; Needs a decision lists it for billing; the mail goes once, to the one active owner, counts and link
  only; still suspended after it), `:415` (extend needs days; reactivate clears the decision day).
Reviewers: isolation-auditor, migration-reviewer, ui-reviewer.

## M17-10 Close, restore and move a business
Status: done 2026-12-26 on `m17-08-business-actions` (Claude Code), reviews done, merged (`4f00d69c`); the restore and move
loads stay commands (owner, 2026-12-27, exit criterion 3) · Depends on: M17-04, M17-09 · Migration: no
Steps: close account (`offboard-tenant`; the business admin's export confirmation still required), restore over a
business, move (`restore-tenant`, `move-connections`); owner only, with reason, preview and the authenticator code again.
What was built: `src/platform/http/ops/close-routes.ts` runs the five steps of `tools/ops/offboard-tenant.ts` (request,
freeze, export, confirm, delete), each refused until the one before is recorded. Confirm passes on the SHA-256 that the
business admin computed and sent; the panel never makes it up. Moves: export-for-move and cancel-move of
`tools/ops/restore-tenant.ts`; their own dry runs are the previews. Choice, left as commands on purpose (the panel shows
where the business stands and the command line, ids only): the sign-ins nobody else uses (`identities`, which needs
`crm_identity_remover`, never held by the API, M12-09); and the restore and move loads, because a load holds the whole
export in memory, which the API process serving every business must not do. The same goes for read-unite,
set-up-reminders, the move-connections steps, connect-unite, prepare-keys, unite-changes, check-leads and
abandon-restore. Screens: `close-panel.tsx`, `move-panel.tsx`.
- [x] Refused for support and billing; the business's own confirmation step is not skipped. Evidence:
  `test/ops-business-actions.test.ts:182` (support and billing 403 on close and moves, logged), `:430` (without a fresh
  step-up 403 `step_up_required`, logged; confirm and delete before their turn 409 `out_of_order`; a checksum before
  the export is ready refused, the step stays at 3), `:511` (cancel-move answers the command's refusal).
Reviewers: isolation-auditor, ui-reviewer.

# Part C — Money

## M17-11 Manual billing in the panel
Status: done 2026-12-26 (Claude Code, branch `m17-11-billing-panel`), isolation-auditor passed after three rounds, merged
(`ce306d38`); its one nested transaction is PADR-103 (`05f` §52, accepted 2026-12-27) · Depends on: M17-06 · Migration: no
Steps: business → Billing: record a bundle (3, 6, 12 months), a payment, a correction (add-only, as today); invoice
list per business and for all businesses; billing role allowed.
- [x] Same rules as `record-bundle` (one invoice number sequence, no reuse, add-only corrections). Evidence:
  `test/ops-billing.test.ts` (12): the panel and the CLI share one invoice sequence, the same refusals (bad term 422,
  overlap 409), a correction voids the old bundle, a payment is recorded once, support refused, a CRM session refused on
  all 13 routes. Routes `src/platform/http/ops/billing-routes.ts`; panel `apps/ops/src/pages/business-billing.tsx`,
  Money page `apps/ops/src/pages/money.tsx` (every business's invoices and the payment matters).
Reviewers: isolation-auditor.

## M17-12 Razorpay and Stripe: payment links
Status: done 2026-12-26 (core `m17-12-payments-core`, merged `b5c55d49`; ops routes and UI `m17-11-billing-panel`, merged
`ce306d38`); isolation and migration reviews passed; tested against simulated provider answers only · Depends on: M17-11 ·
Migration: yes, `000101-m17-12-13-online-payments-provider-settings-links-subscripti.sql`
Steps: `razorpay` and `stripe` adapters on the payment port; Platform → Payments: an owner enters keys (into the
locked safe, never shown again), switches each provider on or off (owner, authenticator code again); provider per business
(rupees → Razorpay, else Stripe, changeable); "Send payment link" for a due bundle; provider callbacks at
`/ops-hooks/razorpay` and `/ops-hooks/stripe` with signature check; payment recorded once per provider event id;
invoice issued as today. Test modes only in CI. No card data stored.
- [x] A forged or replayed callback records nothing. Evidence: `test/payments-online.test.ts` (forged, replayed, stale).
- [x] The same payment event twice records one payment. Evidence: same file (replay, concurrent event ids).
- [x] Providers off: no link can be made; manual billing still works. Evidence: `test/ops-billing.test.ts` (link refused
  `provider_off`, the bundle and payment still recorded); `test/payments-online.test.ts`.
Note: ops side on m17-11-billing-panel: Platform → Payments (`apps/ops/src/pages/platform-payments.tsx`; keys owner
only with step-up, never echoed, `production` passed through: test-mode keys refused in production), provider per
business, "Send payment link" and the link list on the business billing panel.
Reviewers: isolation-auditor, migration-reviewer.

## M17-13 Automatic renewal (optional per business)
Status: done 2026-12-26 (core `m17-12-payments-core`, ops side `m17-11-billing-panel`, both merged); tested against
simulated provider answers only · Depends on: M17-12 · Migration: yes (in 000101)
Steps: Stripe subscriptions and Razorpay subscriptions (card, UPI AutoPay mandate); switch per business; each
successful charge records the next bundle and invoice; a failed charge e-mails the business admin and puts the
business on the decision-due list, never suspends; cancel from the panel or the business.
- [x] A failed charge never changes the business's state. Evidence: `test/payments-online.test.ts` (Stripe and Razorpay).
- [x] Cancelling stops the next charge. Evidence: same file; panel stop and business cancel in `test/ops-billing.test.ts`
  and `test/billing-pay.test.ts`.
Note: panel switch on the business billing panel; payment issues are listed by `GET /ops/v1/billing/attention` and
shown by `<PaymentIssues />` (`apps/ops/src/components/payment-issues.tsx`), ready for Home's "Needs a decision" (M17-09).
Reviewers: isolation-auditor, migration-reviewer.

## M17-14 Paying from inside the CRM
Status: done 2026-12-26 (Claude Code, branch `m17-11-billing-panel`), isolation-auditor and ui-reviewer passed, merged (`ce306d38`) · Depends on: M17-12 · Migration: no
Steps: the CRM's Billing screen shows "Pay now" for a due bundle and the automatic-renewal switch, for a new permission
`billing.pay` (tenant admin by default).
- [x] Refused without `billing.pay`; another business's bundle answers not found. Evidence: `test/billing-pay.test.ts`
  (6): 403 on all four routes without the permission, another business's, unknown and malformed bundle ids all 404,
  provider off refused in words. Screen `apps/web/src/screens/settings/billing-online.tsx`; browser spec
  `apps/web/tests/settings-billing-pay.spec.ts` (milestone close).
Reviewers: isolation-auditor, ui-reviewer.

# Part D — People and access

## M17-15 Staff users across businesses
Status: done 2026-12-26 on `m17-15-people-team` (Claude Code), reviews passed, merged (`512a9853`) · Depends on: M17-06 ·
Migration: yes, `000102-m17-15-18-sign-in-block-for-staff-users-operator-invite-expi.sql`
Steps: People → find a staff user by their exact e-mail (no partial search, no browsing list); see their businesses and
roles; reset their second factor (`reset-second-factor`), sign them out everywhere, block or unblock sign-in; reason and
ticket each time.
- [x] Partial e-mail search is refused; each action is logged. Evidence: `test/ops-people.test.ts:142` (partial, wildcard
  and domain-only refused 422 `exact_email_required`, unknown 404, all logged with no address), `:102` (owner and support
  find; business and role names only), `:178` (billing 403, CRM session and no session 401), `:206`, `:230`, `:254`
  (sign-out, block/unblock, second-factor reset: each logged attempted then done, an audit row in every business).
Choices: the block is a new column `iam.identity.sign_in_blocked_at` (crm_app may update that column only), read by the one
session rule (`activeMembership`) and the per-request session check, so no sign-in path makes a session and a live one
stops. The lookup needs a reason and a ticket too (it reveals a person's businesses; owner confirmed). The reset uses
`isPlatformOperator` from M17-03 (merged).
Review fixes (2026-12-26): a trigger refuses a block change under a business context (`:304`, 42501; A1 pins crm_app's
updatable identity columns to that one, `test/proofs/a1-m17-operator.test.ts`); actions reach the person's linked
businesses only, kept to businesses not deleted, with no scan of other businesses (`:292`); a business that fails during
an action is logged with its id and an error code; staff lookups are limited to 30 per operator per 10 minutes, counted
from the activity log (`:318`, 429 `rate_limited`, logged). Not done as asked: a link for the old issuer/subject first
admin and a migration backfill. Every production path already writes the link (invites and create-tenant's e-mail admin
go through `ensureIdentity`); writing one for the issuer/subject kind (tests only) would leave a non-e-mail link that the
unused sign-in removal keeps and re-records on every run; and a migration cannot see Memberships (FORCE row security,
see 000041/000063). The staff identity has no display name to show, so the result heading echoes the typed address
masked (memory only).
Screens: `apps/ops/src/pages/people.tsx` (address cleared after the answer, never in the URL, title or storage; no reason
chosen for the operator; focus on the first wrong field and on the result).
Reviewers: isolation-auditor, migration-reviewer (the draft), ui-reviewer: findings fixed, see above.

## M17-16 Support access with the business's approval
Status: done 2026-12-26 (Claude Code), branch `m17-16-access-look`; security, migration and UI reviews passed; merged (`dddce614`) · Depends on: M17-06 · Migration: shares M17-17's (000104)
Steps: business → Support access: request read-only access for N minutes (`request-operator-access`), see pending,
approved, ended; open the business read-only once approved, in a new window with a clear "support view" banner.
- [x] Without approval nothing opens; access ends by itself. Evidence: `test/ops-support-access.test.ts` (3: billing refused,
  ticket required; `not_approved` before the admin approves, only the asking operator opens, read only, ends at the grant
  end and the list shows `ended`; a revoke ends the session at the next request). Open = a one-time code (60 s, single use,
  stored hashed, bound to the grant) exchanged at `POST /v1/auth/handoff` for a read-only session (`src/platform/ops/handoff.ts`).
Reviewers: isolation-auditor.

## M17-17 Founder look (owners only, hidden from the business)
Status: done 2026-12-26 (Claude Code), branch `m17-16-access-look`; security, migration and UI reviews passed; merged (`dddce614`); migration `000104-m17-16-17-support-access-hand-off-founder-look-and-the-add-o.sql` · Depends on: M17-01, M17-16 · Migration: yes (000104)
Steps: business → Look inside: TOTP again, reason and ticket, 2 h default (8 h max); opens the business read-only with
a banner; no edits, exports, downloads or sends; entries go to our activity log and not to
the business's log.
- [x] Every write route refuses a look session (proof covering all write routes). Evidence:
  `test/proofs/m17-operator-view-read-only.test.ts` (3: every non-read `/v1` route of the composed API, over 150, gives 403
  `operator_read_only` to a look and a support session, exports and downloads too; an operator Membership signed in the
  ordinary way is refused every write; a sweep of every read writes nothing in the business, logs each read first and
  adds no audit row). Two guards: an `onRequest` hook before the body is read, and the pipeline after sign-in.
- [x] Support and billing roles cannot start a look. Evidence: `test/ops-founder-look.test.ts` (7), also the app code at
  that moment (`codeNow` in `src/platform/ops/policy.ts`), reason, ticket, 1 to 8 h (2 h default).
- [x] The look is in our activity log; the business's log has no entry. Evidence: `test/ops-founder-look.test.ts` (start
  and end rows with `duration_minutes`, no audit row, each read in `platform.operator_look_read` first, a read whose log
  row fails is refused 503); A1 rows of the 3 new tables in `test/proofs/a1-m17-founder-look.test.ts` (6). Where the look
  is hidden from the business is listed in `.local/m17-plans/M17-16-notes.md`. Review round 1 (2026-12-26): a look touches no
  Membership at all (authorised from the look row; the read-only template at the one permission point), the view's business
  transaction is read only, files are refused by what the answer is, one look at a time, the hourly sweep ends looks and idle
  codes, offboarding empties the read rows' ids; tests in `test/operator-view-guards.test.ts`, the look and support tests.
- [x] Owner decision 2026-12-27 (`05f` §53, amendment 2 to PADR-023, STAGE17 item 158): the look also shows customers,
  leads, messages and appointments, read-only. Its own fixed list `FOUNDER_LOOK_PERMISSIONS`
  (`src/platform/policy/grants.ts:159`, given at `:192`): the support template plus `contacts.view`, `companies.view`,
  `inquiries.view`, `conversations.view`, `bookings.view`, `scheduling.view`, `tasks.view`; no tier right, so sensitive and
  health fields and message text stay hidden. Support access (M17-16) keeps the support template (approved by the business,
  no customer rights). Evidence: `test/proofs/m17-ops-no-tenant-data.test.ts:217` (a look reads A's contacts, leads,
  conversations, messages without text and bookings, one read-log row each, first; B's records 404; writes and exports
  403 `operator_read_only`); `test/proofs/m17-operator-view-read-only.test.ts:253` (the sweep of every read with real
  records meets no read that writes; a support view still gets 403 on customers and messages). Owner 2026-12-28: message
  text stays hidden in the look ("Keep message text hidden"). The CRM screens are not changed: the banner and the `operator_read_only` message
  stand for read-only (edit buttons stay visible until the browser has a permission source, owner decision 2026-11-10).
Reviewers: isolation-auditor, independent-reviewer.

## M17-18 Our team and the activity log
Status: done 2026-12-26 on `m17-15-people-team` (Claude Code), reviews passed, merged (`512a9853`); the ops-team test's
"no PUT route" assert narrowed in M17-23 (M17-08 added `PUT /plans/:code`) · Depends on: M17-04 · Migration: yes (in 000102)
Steps: Our team → invite an operator, set role, disable, reset their sign-in (owner, authenticator code again);
Activity log screen with filters (operator, action, business, date) and a CSV download for owners.
- [x] The last owner cannot be disabled or demoted. Evidence: `test/ops-team.test.ts:192` (route 409 `last_owner`, logged;
  the one helper `refuseLastActiveOwner` in `disableOperator`/`changeOperatorRole`; a row trigger
  `platform.operator_last_owner_guard` refuses it for crm_app and crm_owner, 23514, and its refusal maps to the same 409)
  and `:241` (a console with a single owner and no other owner row; an invited-only owner does not block disabling a
  support operator). The trigger fires only when an active owner loses that status, takes an advisory lock and locks the
  owner rows (no write skew). This replaces the "code, not a trigger" note of M17-02: both now.
- [x] The log cannot be edited from any screen or route. Evidence: `test/ops-team.test.ts:330` (no PUT, PATCH or DELETE
  route; the activity routes are GET only; crm_app UPDATE/DELETE refused 42501) with the add-only trigger of M17-02.
Also tested: invite, role change, disable, authenticator reset and 403/401 for other roles and a CRM session
(`test/ops-team.test.ts:80`, `:107`, `:154`); filters and pages (`:283`); the CSV is owner-only, codes and ids only, and
formula-safe (`:309`); an invite works 7 days (`platform.operator.invited_at`), can be sent again while invited (200), and
a run-out invite gets no sign-in code until it is sent again (`:354`). Choices: owners see operators' addresses on Our
team (answer body only, no-store; owner confirmed); the invite e-mail is texts-as-code (`sendOperatorInvite`); the
activity list shows the business name (read in that business's own transaction), the CSV keeps ids; all times in UTC,
the same clock as the date filters. Migration numbered 000102 at commit.
Screens: `apps/ops/src/pages/team.tsx`, `apps/ops/src/pages/activity.tsx`; browser specs `people`, `team`, `activity`
(16, one axe check per screen) run green locally on 2026-12-26.
Reviewers: isolation-auditor, ui-reviewer, migration-reviewer: findings fixed.

# Part E — Platform

## M17-19 System health
Status: done 2026-12-26 (Claude Code), branch `m17-19-system-health`, merged (`1d829058`); isolation-auditor safe to merge, ui-reviewer findings repaired (partial read says Partly checked, worst first, per-source ages, 45-second shared system read, deleted business 404) · Depends on: M17-06 · Migration: no (no read function: `db-catalog` allows no SECURITY DEFINER; background tasks are one dispatcher query across businesses, the rest one tenant transaction per business, at most 500 per view, `complete: false` past that)
Steps: per business and in total: failed and stuck background tasks, failing partner deliveries, broken WhatsApp,
Meta, Google and Unite connections, held messages; counts and ages only; link to the business page.
- [x] Counts only, no customer data (test). `test/ops-health.test.ts` "both answers carry only allowed fields and
  strings": a planted error text, phone number, customer name and host never appear; each of the 12 codes counted
  with the age of its oldest; Beta's page counts only Beta's; owner and support 200 with no log row, billing 403
  logged as refused, CRM session 401 (8 tests). Server: `src/platform/ops/health.ts`, `src/platform/http/ops/health-routes.ts`,
  ad connections through `src/modules/adresult/health.ts` (a source port wired in `src/app/compose.ts`). Screen:
  `apps/ops/src/pages/health.tsx` (lazy), section `apps/ops/src/components/business-health.tsx`, menu entry for owner
  and support; browser spec `apps/ops/tests/health.spec.ts` (9 tests, one axe check) passed once with the API mocked.
Reviewers: isolation-auditor, ui-reviewer.

## M17-20 Platform settings and maintenance tools
Status: done 2026-12-26 (Claude Code), branch `m17-20-platform`, reviews done, merged (`36df0d83`) · Depends on: M17-06 · Migration: committed as
`000103-m17-20-21-platform-settings-platform-keys-and-the-system-mai.sql`: `platform.platform_setting`, `platform.platform_key`
Steps: sign-up daily limit; platform app keys (Meta app, Google Ads, other providers) into the locked safe; feature
switches per business; Maintenance page with the remaining commands (`secret-orphans`, `clear-erased-messages`,
`backfill-role-templates`, `renew-feed`, `ad-results-stop`, `lead-lines`, `clear-ip-allowlist`, `register-client`)
each with its preview.
- [x] Key values are never shown back after saving: `PUT /platform/keys/:name` puts the value into the secret store at the
  platform scope (`src/platform/settings/index.ts` savePlatformKey) and answers set / not set and a date only; owner, reason
  and the app code (`platform_key.set`). Tests: `test/ops-platform.test.ts:88` (route, store, log rows),
  `apps/ops/tests/platform.spec.ts:16` (page).
- [x] Sign-up daily limit set here is the one sign-up uses (`src/platform/identity/signup.ts:162,228`;
  `test/ops-platform.test.ts:142`).
- [x] Each Maintenance tool calls the SAME function as its command (commands refactored to `src/app/ops-maintenance.ts`),
  previews first (`preview` row), runs as `attempted` + result, refusals logged (`src/platform/ops/activity.ts`
  recordOpsPreview, runLoggedAction). Tests: `test/ops-platform.test.ts:157,174,250`; role and CRM-session refusals `:358`.
Choices: feature switches per business = the two switches that exist (ad results to Meta and Google; every other feature
is on for every business, owner rule 2026-12-23). `register-client` = the server's key check only; registering a partner
stays the business administrator's step with their second factor (M12-18, PADR-023) - owner to confirm. `lead-lines` =
the check-leads read. Keys saved here are not yet read by the running program (it still reads the deployment settings;
the page says when a key is also there) - follow-up with M15. Ops-config shown on the page (non-secret values only).
Reviewers: isolation-auditor, migration-reviewer, ui-reviewer.

## M17-21 E-mail settings and delivery
Status: done 2026-12-26 (Claude Code), branch `m17-20-platform`, reviews done, merged (`36df0d83`) · Depends on: M17-05 · Migration: in 000103
with M17-20 (`platform.mail_delivery`)
Steps: sender settings and a test send; list of system e-mails (sign-in code, invite, renewal, usage, lifecycle...)
with a preview of each; delivery counts (sent, failed, bounced) per kind and per business; look up one address's last
deliveries by exact address.
- [x] No full addresses in lists; exact lookup only; each lookup logged: every send is noted with the keyed hash of the
  address only (`src/platform/mail/delivery.ts` recordingMailer, wired in `src/app/mailer.ts`); counts are numbers; the
  lookup takes one whole address in the body and finds it by hash; its log row and answer hold no address. Tests:
  `test/ops-platform.test.ts:282,307`, `apps/ops/tests/platform.spec.ts` (e-mail part).
Choices: sender settings are shown, not changed, from the page (they are deployment settings); the test send goes to a
typed exact address. Bounced stays 0 until a mail provider's bounce report is connected (follow-up). Delivery rows kept
90 days; a person erased within those 90 days keeps hash-only rows until then (no address is stored). Notes not yet
written are lost if the process stops within 10 seconds. E-mail pages are owner-only (support has no Platform menu).
Reviewers: isolation-auditor, migration-reviewer, ui-reviewer.

## M17-22 Notices to businesses
Status: done 2026-12-27 (Claude Code), branch `m17-22-notices`, merged (`e2b10931`), reviews done
(security safe to merge, migration approved, UI fixes in); migration committed as
`000106-m17-22-notices-to-businesses-per-person-dismissals-and-the-n.sql`, SUPPORTED_SCHEMA 106 · Depends on: M17-05 · Migration: yes
Steps: create a notice (title, text, start and end time, who: all, by plan, by country, chosen businesses), shown as a
banner in the CRM, optional e-mail to business admins; staff can dismiss it.
- [x] A notice for some businesses never shows in others (isolation test): `test/notices.test.ts:162` (by plan, by
  country, chosen businesses; the audience count agrees), `:207` (an edit moves the audience), `:222` (the time window on
  the platform clock, end early), `:251` and `:269` (a dismissal is one person's; another business's notice is 404),
  `:288`, `:314`, `:347` (owner and support only; no session, a CRM session and a service client refused), `:390` (the
  e-mail goes to the admins of the matched businesses only, once); A1 rows of the three tables
  `test/proofs/a1-m17-notices.test.ts:124`, `:158`, `:230`. Built: `platform.ops_notice` with per-business dismissals and
  mail claims (migration 000106), `src/platform/notices/index.ts`, ops routes `src/platform/http/ops/notice-routes.ts`
  (`notice.read`, `notice.write`), CRM routes `src/platform/http/routes/notices.ts` (`GET /v1/notices`,
  `POST /v1/notices/{id}/dismiss`), work kind `platform.notice_mail`; console page `apps/ops/src/pages/notices.tsx`, CRM
  banner `apps/web/src/components/layout/platform-notices.tsx`. Browser specs (milestone close; run once with a mocked
  API, all passed): `apps/ops/tests/notices.spec.ts` (7 + 3 screenshots), `apps/web/tests/platform-notices.spec.ts` (4 + 1).
  The mail text is with the other admin notices in `src/platform/mail/notice-text.ts` and listed in `texts.ts`. The e-mail is
  queued by the worker's hourly sweep only (a save never walks every business). Accepted at review: crm_app reads every
  notice row (business_ids too) in a tenant transaction; an admin may get the e-mail twice after a crash mid-send.
Reviewers: isolation-auditor, migration-reviewer, ui-reviewer.

# Part F — Close

## M17-23 Security and isolation review
Status: done 2026-12-27 on `m17-23-security-review` (Claude Code), merged (`01d97ff7`); whole-milestone isolation re-check
SAFE TO MERGE · Depends on: all above
Steps: A1 proof extended to the new tables; tests that an ops session never reaches tenant data except through a look
or approved support access; a pass over logs, URLs and storage for personal data; `isolation-auditor` and
`independent-reviewer` on the whole milestone.
- [x] No open high or medium finding. Evidence: the whole-milestone isolation re-check after the fixes (2026-12-27, orchestrator):
  SAFE TO MERGE, no open high or medium finding; 67 of 67 tests on the 8 fix and proof files, the catalog check clean on a fresh
  template from `01d97ff7`. Asked at the re-check and added in M17-24: `test/ops-reset-operator-factor.test.ts` now proves the
  break-glass reset ends the operator's open CRM views (a look opened first; the dry run leaves it, the reset ends it; fails
  without `endViewsOfOperator`; 3 of 3 on the docker lane). Two low follow-ups in `docs/status/M17-CLOSE.md`.

Build part (evidence):
- A1: all 19 tables of 000100-000106 were already in an A1 proof (operator, payments, platform, founder-look, notices). Added
  `test/proofs/a1-m17-coverage.test.ts` (3): reads the committed M17 files, so a later table cannot slip by once committed
  (`a1-pending-tables` only watches `current.sql`): each table named in an A1 proof (`:41`), the 2 tenant tables forced row
  level security with exactly the standard policy, the 17 platform tables in `tools/checks/db-catalog.ts` with no policy
  (`:54`), the 3 add-only logs without UPDATE/DELETE/TRUNCATE for crm_app (`:94`).
- Ops session and business records: `test/proofs/m17-ops-no-tenant-data.test.ts` (4), on the composed API of the contract
  world (demo data), routes from Fastify's own lists: owner, support and billing walk all 84 session routes of `/ops/v1`
  (91 registered less the 7 pinned public sign-in routes) and no answer holds a customer name, contact point, message,
  company or task text, or a staff address (`:123`; the marker check is shown to find them in the admin's own `/v1/contacts`);
  allowed data is there: business name, People gives business ids and role names and never echoes the address, billing 403
  (`:155`); the ops cookie on the CRM address gets exactly the status no cookie gets on every `/v1` route, over 150 of them
  401 (`:181`); a look's hand-off session reads the customers, leads, messages (no text) and appointments of that business
  with the look template (05f section 53, amended 2026-12-27; before, `/v1/contacts` was 403 in a look), each read logged
  first, another business's records 404, any write or export is 403 `operator_read_only`, and the CRM session is 401 on
  `/ops/v1` (`:217`). The whole-API read-only sweep stays in `m17-operator-view-read-only.test.ts`.
- Personal-data pass over `git diff main..HEAD` (355 files): logger calls carry codes, ids and counts only; terminal tools print
  ids and counts, never the address they were given; ops URLs carry ids and codes (the business search text and the People
  address stay in memory, never in the address bar); page titles are fixed words (`apps/ops/src/lib/use-title.ts`); the only
  browser storage is the console's locale (`apps/ops/src/lib/i18n.ts`); no service worker in `apps/ops`, none changed in
  `apps/web`; the hand-off code sits in the URL fragment and is cleared at once (`apps/web/src/pages/handoff.tsx`); audit and
  activity rows hold codes and ids (the activity log's codes are also checked by the database, `a1-m17-operator.test.ts`).
  No finding to fix.
- Fixes from the whole-milestone isolation audit and the independent review (2026-12-27):
  1. (medium) A role change, an authenticator reset and the break-glass reset now end the operator's open CRM views in the
     same transaction (`src/platform/ops/operators.ts:302`, `:549`, `:625`), and the view checks read the operator's CURRENT
     role (`VIEW_ROLES`, `src/platform/ops/handoff.ts:28`, held equal to the policy table by the test; used at exchange `:160` and per request `:307`).
     `test/ops-view-ends-with-role.test.ts` (4: the roles equal the policy table; owner moved to support, look refused; a role changed without ending the views
     still refused; a reset by another owner ends the views). The 3 behaviour tests fail without the change.
  2. (low) Every `payment_link` / `payment_subscription` read and write inside a business transaction also names
     `business_id = tx.tenantId` (`src/platform/billing/online-work.ts`, 20 places; `online.ts`, 4). payments-online,
     billing, billing-pay, ops-billing green (75).
  3. (low) Production refuses to start with both `CRM_OPERATOR_ISSUERS` and `CRM_OPS_HOST` (`src/platform/config/index.ts:806`):
     with the console the hand-off is the only way an operator reaches `/v1`. Development and tests unchanged.
     `test/ops-operator-powers.test.ts:109`. Follow-up for the owner (infra, M15): production's Terraform sets
     `CRM_OPERATOR_ISSUERS`; remove it when `CRM_OPS_HOST` is added.
  4. `test/ops-team.test.ts:333` asserted no PUT route at all; M17-08 added `PUT /plans/:code` on purpose. Narrowed to what it
     proves: no PATCH or DELETE route, no PUT touching the activity log, the activity routes GET only.
  5. (PADR-103) `withProvisionerChecked` waits for its check, the application-pool connection included, no longer than the
     statement timeout: the write rolls back with `ProvisionerCheckTimeout` and nothing is written; a check that starts later
     is dropped (`src/platform/db/index.ts:234`). `test/provisioner-check-bounded.test.ts:44` (application pool of 1 held:
     refused within the timeout, no rows, no unhandled error, the next write works); without the change it hangs. Comments
     name PADR-103 (`src/platform/db/index.ts:6`, `tools/checks/repo-rules.ts:103`).
Tests run 2026-12-27 (docker lane): the A1 proofs a1-m17-* (41) and a1-pending-tables, a1-tenant-isolation (72), ops-policy, m17-operator-view-read-only, the new files above, ops-founder-look, ops-support-access, ops-team, ops-reset-operator-factor, operator-view-guards, ops-operator-powers, the production config tests, payments-online, billing, billing-pay, ops-billing, repo-rules: all green.
Reviewers: isolation-auditor, independent-reviewer (the whole milestone).

## M17-24 Exit
Status: done 2026-12-28 (Claude Code): GitHub's full run green on `c26e24ca`, merged by #364, released (`release/M17` =
`7012d8f9`). Open after the release: criterion 4 against the real provider test modes (below) · Depends on: M17-23
Steps: browser tests for the new screens (at most 10 per screen) in the milestone-close run; close note
`docs/status/M17-CLOSE.md`; `docs/status/PROJECT_STATUS.md`, `STAGE17.md`, `PROOFS.md` updated; release to `prod`
after the owner's yes; ask the deferred M17-01 own-words check (sessions and the founder look) and score it.
- [ ] Exit criteria 1 to 6 met, each with evidence: 1, 2, 3, 5 and 6 met and green in GitHub's full run of 2026-12-28;
  4 stays open (real Razorpay and Stripe test modes):
  - [x] 1. Every normal-work command has a panel action with the same checks, preview, reason and log entry: M17-07 (create,
    test business), M17-08 (set-plan), M17-09 (tenant-lifecycle, decision-due), M17-10 (offboard, export-for-move,
    cancel-move), M17-11 (record-bundle), M17-15 (reset-second-factor), M17-16 (request-operator-access), M17-18
    (create-operator-identity), M17-20 (the Maintenance tools on the same functions, `src/app/ops-maintenance.ts`). Only the
    first owner is made from the terminal (`tools/ops/create-first-owner.ts`, `test/ops-first-owner.test.ts`). Left as
    commands by the owner's choice of 2026-12-27: the restore and move loads, connect-unite and the steps around them
    (M17-10's list), and the unused sign-ins removal (`identities`, its own database role).
  - [x] 2. Sign-in with the e-mail code and the app code every time (`test/ops-sign-in.test.ts`); one role check
    (`src/platform/ops/policy.ts`, every route in it: `test/ops-policy.test.ts:88,121`); every action logged
    (`test/ops-activity.test.ts`).
  - [x] 3. As reworded on 2026-12-27: create (M17-07), plan (M17-08), bill (M17-11..13), suspend, reactivate, maintenance
    (M17-09), offboard (M17-10) from the panel with the same gates; restore and move loads stay commands (follow-up:
    a background job with progress).
  - [ ] 4. Payments end to end: proven against **simulated** provider answers (a fake fetch in
    `test/payments-online.test.ts`, `test/ops-billing.test.ts`, `test/billing-pay.test.ts`: links, renewal, signed
    callbacks, forged and replayed refused, one payment once, both off by default). Not run against the real Razorpay
    and Stripe test modes: a follow-up before the first deployment (needs test keys and a public callback address).
  - [x] 5. Isolation and security: A1 rows of all 19 new tables and the coverage guard (`test/proofs/a1-m17-*.test.ts`), the
    ops routes (`test/proofs/m17-ops-no-tenant-data.test.ts`), the look read-only
    (`test/proofs/m17-operator-view-read-only.test.ts`), the ops session refused on `/v1` and a CRM session on `/ops/v1`
    (`test/ops-sign-in.test.ts:317`, `m17-ops-no-tenant-data.test.ts`); all green in the M17-23 run and the re-check.
  - [x] 6. Independent review of the whole milestone (2026-12-27): its status-file findings (stale statuses, migration
    numbers, missing proof rows, the size figure, criteria 3 and 4) are fixed here; the isolation re-check passed (M17-23). Status files and `docs/status/PROJECT_STATUS.md` updated in this task.
- [x] Close note `docs/status/M17-CLOSE.md`; `PROJECT_STATUS.md`, `STAGE17.md`, `PROOFS.md` updated (2026-12-27).
- [x] PADR-103 recorded (`05f` §52), on the owner-decision list (item 155); the size budget and the ops scope decisions
  recorded (items 156, 157); `AGENTS.md` next number PADR-104.
- [x] Browser close run: the dispatched full run 52225326116 on `c26e24ca` (2026-12-28) passed all 4 browser shards and
  the browser gate report.
- [x] GitHub's full run green on the milestone pull request's last commit: #364 checks on `c26e24ca` (run 52225325172) and
  the dispatched run 52225326116 passed every job (lint, types, repo rules, migrations, isolation suite and proofs 4 of 4,
  OpenAPI check, secret scan, web and console bundle limits, privacy test, release gates).
- [x] Own-words check of M17-01 asked and scored: answer "I think it has to allow", 1/4; it led to amendment 2 of PADR-023
  (`05f` §53, STAGE17 item 158; `docs/status/M17-CLOSE.md` section 7).
- [x] Released 2026-12-28: #364 merged into `main` (merge `7012d8f9`), `prod` fast-forwarded to it, annotated tag
  `release/M17`. Nothing is deployed; that stays the owner's action.
- Open after the release (before the first deployment): criterion 4 against the real Razorpay and Stripe test modes (test
  keys and a public callback address); remove `CRM_OPERATOR_ISSUERS` from production's settings in `infra/` when
  `CRM_OPS_HOST` is added (production refuses both together). Full list: `docs/status/M17-CLOSE.md` section 6.
