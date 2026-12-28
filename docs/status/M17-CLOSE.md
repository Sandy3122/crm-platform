# M17 Operator console: close note (released 2026-12-28)

Written 2026-12-27. **Every task M17-01 to M17-23 is done and merged into the milestone branch `m17-operator-console`
(head `01d97ff7` before this close; 430 commits on top of `main` `876f40b7`).** Task file with every box: `docs/build/TASKS-M17.md`.

**Released 2026-12-28:** GitHub's full run 52225326116 on `c26e24ca` passed every job, the 4 browser shards included;
pull request #364 merged into `main` (merge `7012d8f9`); `prod` and tag `release/M17` at `7012d8f9`. Nothing is deployed.
Still open before the first deployment: the real Razorpay and Stripe test modes and the Terraform change (section 6).

## 1. What was built

| Part | Tasks | What our team can do now |
|---|---|---|
| A Foundation | M17-01 to M17-05 | Decisions PADR-102 and three amendments (`05f` §48-§51). Operator accounts with roles owner, support and billing; an activity log nobody can change. Sign-in with an e-mail code and an app code every time, own cookie, 30 minutes idle, 8 hours at most, the app code again for risky actions. `/ops/v1` only on the console's own address, one role check (`src/platform/ops/policy.ts`), one log helper. The separate web app `apps/ops` with its menu by role. |
| B Businesses | M17-06 to M17-10 | The list of all businesses (facts and counts only), a page per business, New business and New test business, resend the first admin's invite. Plan and limits, a plan editor. Suspend, reactivate, extend, maintenance with an impact preview; "Needs a decision" and a daily mail to the owners. Close an account step by step (the business admin still confirms the export); export for a move and cancel a move. |
| C Money | M17-11 to M17-14 | Bundles, payments and corrections with a dry run first (one invoice number sequence with the command). Razorpay and Stripe behind the payment port, both off until an owner switches them on: keys in the locked safe, a payment link per bundle, optional automatic renewal, signed provider callbacks, each payment recorded once. "Pay now" and the renewal switch in the CRM for the new permission `billing.pay`. |
| D People and access | M17-15 to M17-18 | Find a staff user by their whole address only; reset their second factor, sign them out everywhere, block or allow sign-in. Support access the business approves and the founder look (owners only, app code each time, read only, hidden from the business, each read logged first). Our team: invite, role, disable, reset an app code; the last active owner is kept. The activity log with filters and a CSV for owners. |
| E Platform | M17-19 to M17-22 | System health (counts and ages, never a customer or an error text). Platform settings (sign-up limit, app keys into the locked safe, a business's ad-result switches) and the Maintenance page (each command with a preview). The E-mail page (sender, test send, previews, delivery counts, lookup of one whole address). Notices to businesses, shown as a banner in the CRM, optional e-mail to the admins. |
| F Close | M17-23, M17-24 | An A1 guard over every new table; a proof that no operator session gets business records outside a look or an approved support access; a personal-data pass (nothing to fix); the fixes of the whole-milestone audit; this close. |

## 2. Migrations and schema

| Migration | What it adds |
|---|---|
| 000100 | `platform.operator`, `platform.operator_session`, `platform.operator_action` (add-only) (M17-02) |
| 000101 | Payment provider settings, `payment_link`, `payment_subscription`, `payment_provider_event`, `payment_attention` (M17-12/13) |
| 000102 | Sign-in block for staff users, the operator invite's expiry, the last-owner trigger (M17-15/18) |
| 000103 | `platform.platform_setting`, `platform.platform_key`, `platform.mail_delivery` (M17-20/21) |
| 000104 | Support access hand-off, `platform.founder_look`, `platform.operator_handoff`, the add-only `platform.operator_look_read` (M17-16/17) |
| 000105 | The plan editor's guard and the provisioning role's plan grants, `platform.ops_daily_mail` (M17-08/09/10) |
| 000106 | `platform.ops_notice`, the per-person dismissals and the mail claims (M17-22) |

The code needs schema 106 (`SUPPORTED_SCHEMA` {106, 106}, `src/platform/db/schema-version.ts:116`). Nothing is left in
`migrations/current.sql`. The next free number is 000107.

## 3. Proofs and tests

| Check | Result | Evidence |
|---|---|---|
| A1 rows of the 19 new tables | Green, 2026-12-27 (M17-23 run, docker lane: the a1-m17 files 41 tests) | `test/proofs/a1-m17-operator.test.ts`, `a1-m17-payments.test.ts`, `a1-m17-platform.test.ts`, `a1-m17-founder-look.test.ts`, `a1-m17-notices.test.ts`; guard over the committed files `a1-m17-coverage.test.ts` |
| No business records for an operator session | 4 of 4 | `test/proofs/m17-ops-no-tenant-data.test.ts`: 84 session routes x 3 roles, the ops cookie on `/v1`, a look reads that business's customers, leads, messages and appointments only (`05f` §53), never writes |
| A look and support access are read-only | 3 of 3 | `test/proofs/m17-operator-view-read-only.test.ts`: every write route of `/v1` (over 150) refused |
| Whole-milestone isolation re-check | SAFE TO MERGE, 2026-12-27 | 67 of 67 on the 8 fix and proof files; catalog check clean on a fresh template from `01d97ff7` |
| Payments | Green against **simulated** provider answers | `test/payments-online.test.ts`, `test/ops-billing.test.ts`, `test/billing-pay.test.ts`; never run against the real Razorpay or Stripe test modes (section 6) |
| Browser specs of the new screens | Run once each with a mocked API during the tasks; the milestone close run passed 2026-12-28 (run 52225326116, 4 of 4 shards) | `apps/ops/tests/*.spec.ts`, `apps/web/tests/settings-billing-pay.spec.ts`, `apps/web/tests/platform-notices.spec.ts` |

A1 stays PARTIAL as a whole (its gaps close milestone by milestone); M17's part of its coverage is complete. Details:
`docs/status/PROOFS.md`, section "M17 exit".

## 4. Owner decisions taken in M17

| Date | Decision | Where |
|---|---|---|
| 2026-12-26 | The plan and the answers: roles, sign-in, the founder look (no alert to other owners), one owner enough, Razorpay and Stripe | `docs/build/TASKS-M17.md` "Owner's answers"; `05f` §48-§51; STAGE17 items 151-154 |
| 2026-12-26 | Standing instruction: no stopping for approvals; owner points 4-6 taken as recommended (own address, provider per currency, session times) | Task file "Owner points" |
| 2026-12-27 | **Size budget of the console: two limits, like the CRM.** First load (entry chunk) 215 kB, all JavaScript 300 kB gzip, replacing one 175 kB limit for all chunks. Measured 206.7 and 251.8 kB. | `apps/ops/package.json` (commit `63cc60e9`); STAGE17 item 156 |
| 2026-12-27 | **PADR-103 accepted**: the bundle write's one nested transaction (lock, read-only check on a second connection, write), billing only | `05f` §52; STAGE17 item 155; `AGENTS.md` |
| 2026-12-27 | **Restore, move and connecting Unite stay terminal commands for M17** (a restore holds the whole export in the web server's memory); exit criterion 3 reworded | Task file exit criterion 3; STAGE17 item 157 |
| 2026-12-27 | **The founder look also shows customers, read-only** (amendment 2 to PADR-023): the same look (app code, reason, ticket, ends by itself, hidden, each read logged first) now reads customers, leads, messages and appointments of that one business; message text and sensitive or health fields stay hidden (message text confirmed hidden by the owner on 2026-12-28, "Keep message text hidden"); no write, export or download. Support access unchanged | `05f` §53; STAGE17 item 158; `src/platform/policy/grants.ts` `FOUNDER_LOOK_PERMISSIONS`; `test/proofs/m17-ops-no-tenant-data.test.ts:217` |

## 5. For the owner to look at (taken under the standing instruction)

- `tools/checks/db-catalog.ts`: the 17 new platform tables (no `tenant_id`, no row policy) and their grants; the look read
  log and the operator log add-only; one column grant on the read log for the offboarding blanking step; the provisioning
  role's grants on `platform.plan`. The payment rows are platform tables without row security (`05f` §51).
- `api/oasdiff-ignore.txt`: one line, `GET /v1/auth/session` gains the optional `operator_view`.
- `.github/workflows/ci.yml`: the `ops` job (build and size limits of `apps/ops`) and the web job's check that the CRM's
  bundle holds no console code.
- `register-client` from the panel is the key check only; registering a partner stays the business admin's step (M12-18).
- Accepted at review: `crm_app` reads every notice row in a tenant transaction; an admin may get a notice e-mail twice
  after a crash mid-send.
- The two warnings of 2026-12-26 stand: a stolen founder account can read businesses unseen, and since `05f` §53 that
  includes their customers, leads and appointments (not message text or sensitive and health fields); one owner alone can close a
  business or change live payment keys.

## 6. Follow-ups

Before the first deployment:
- **Real provider test modes.** Razorpay and Stripe were tested against simulated answers only. Run links, renewal and
  callbacks against both real test modes (needs test keys and a public callback address; register the two callback
  addresses at each provider, M15 runbook).
- **Terraform:** production's settings in `infra/` set `CRM_OPERATOR_ISSUERS`; drop it when `CRM_OPS_HOST` is added
  (production now refuses both together, M17-23).
- The console address's internet-address limit must be ON (M15); otherwise the per-address sign-in ceiling can be used to
  lock an operator out. The provider callbacks `/ops-hooks/*` stay on the public API address.
- Platform keys saved in the panel are not yet read by the running program (it still reads the deployment settings).

Later (low unless marked):
- "Bounced" in the e-mail counts is always 0 until a mail provider's bounce report is connected.
- Cross-business reads (the business list's filters, System health) open up to 500 business transactions per view,
  because `db-catalog` allows no approved read function across businesses; revisit when measured slow.
- Delivery notes not yet written are lost if the process stops within 10 seconds.
- PADR-103: the wait for the advisory lock itself relies on the provisioning statement timeout (5 s by default), not on
  the check's own bound (whole-milestone re-check, low).
- `test/proofs/a1-m17-coverage.test.ts`: "named in an A1 proof" is a name match only, not a check that the proof tests
  that table (re-check, low).
- The look read log keeps its rows; pruning needs a reviewed migration (keep-time is an owner team setting, `05f` §48.7).
- The restore and move loads and connecting Unite as a background job with progress (owner, 2026-12-27).
- Payments: a worker crash after the bundle write leaves the subscription state stale (visible); a link made at the
  provider after a replace or offboarding may be untracked (never shown to the customer); an open link is not cancelled at
  the provider when the bundle is paid by hand (a later payment lands as `paid_twice`).
- The plan editor's re-count holds an idle provisioning transaction; with many businesses the 10 s idle limit could fail
  a save (fine at launch size).
- The view guard does not look inside JSON bodies (none carry a signed link or file today); refuse every redirect for
  views later.
- Remove the shared `crm-platform-worktrees/m17-deps` worktree (shared `node_modules` of the M17 worktrees) after the close.
- Fold the console's entries in `apps/ops/COMPONENTS.md` into the one register `apps/web/COMPONENTS.md`.
- The console at phone width hides the theme and language choices; the Arabic catalogue is empty like the CRM's.

## 7. Own-words check of M17-01 (asked at this close, 2026-12-27)

Asked as multiple choice with a one-line reason; scored 0-4 from the owner's own words only.

> **Question.** An owner's console session is platform-wide. Why is it refused on the CRM's `/v1` routes, and how can a
> founder still read one business?
>
> - **A.** `/v1` checks a different password; the founder signs in to the CRM as a staff user of that business.
> - **B.** An ops session belongs to no business, and on `/v1` the business always comes from the session, so it is
>   refused. A founder look (app code again, reason, ticket) gives a one-time code that is exchanged once for a separate
>   read-only session of that one business; it ends with the look (2 hours by default, 8 at most) and each read is logged
>   in our log before it runs, never in the business's.
> - **C.** The ops session ends after 30 minutes; a founder look extends it to 8 hours so it also works on `/v1`.
> - **D.** It works on `/v1` for owners; only support and billing sessions are refused.
>
> Ask for one line: why is this safer than letting the ops session reach `/v1` directly?

Answered 2026-12-27: "I think it has to allow" (score 1/4); the owner then chose that the look shows customers,
read-only (`05f` §53, STAGE17 item 158).

Recommended answer: B. A good reason names one of: a stolen or forgotten console session reaches no customer data by
itself; each look is a separate, short, read-only session for one business; every read is recorded first (no log, no
read).

**What happened.** The owner first answered "I want the early requirement and i really did not understand this question.
Can you simplyfy it". Asked again in simple words ("why can't our team's console login open a business's CRM directly, and
what do we do instead when the founder needs to look inside one business?"), the owner answered: **"I think it has to
allow."**

**Score: 1 of 4.** In plain words: the answer is about what the founder should be ABLE to see, which is a fair business
wish, but it does not say why the console login itself must stay out of the CRM. The point is this: the console login is
not tied to any one business, so if it worked in the CRM, a stolen or forgotten console login would open every business's
customers at once, with no new app code, no reason, no time limit and no record of each read. The founder look gives the
same view in a safer way: the app code again, a reason and a ticket, one business only, read only, it closes by itself
after 2 hours (8 at most), and every read is written to our log before it happens. One point is given because the answer
shows the real need (the founder must be able to see customers), which the look did not meet yet.

**What it led to.** The follow-up question "What should the founder be able to see when looking inside one business?" was
answered "Look shows customers, read-only" (recommended). That is amendment 2 to PADR-023 (`05f` §53, STAGE17 item 158):
the look keeps all its safeguards and now also shows customers, leads, messages and appointments, read-only. The console
login itself still opens nothing in the CRM.
