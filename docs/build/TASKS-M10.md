# Tasks — M10

Status: APPROVED 2026-12-12 (owner: "go ahead"). Build starts with M10-01 in a new session. All four owner
decisions below taken as recommended, no changes requested.

**Naming note (read first):** this milestone was originally planned as "M9 — Tenant admin and settings"
(`docs/knowledge/claude/14_CRM_LAUNCH_BUILD_PLAN.md:161`). On 2026-12-07 the owner repurposed the name "M9" for
different work — A4 proof gaps, IP Restrictions, Product Catalogue (`docs/status/STAGE17.md` item 38) — which is
built and merged. The original "Tenant admin and settings" scope was never built under any name, so it starts now
as **M10**. The knowledge snapshot's own "M10 — Signup, plans, usage, lifecycle" (`claude/14:166-169`) is not
started either and needs a new number once this milestone is scheduled — recommend it becomes **M11**, with every
later milestone in the snapshot's list shifting down by one from there. This is a build-sequencing note, not an
architecture decision, so it is recorded here and in `STAGE17.md`, not as a PADR.

Source: `docs/knowledge/claude/14_CRM_LAUNCH_BUILD_PLAN.md:161-164` (scope) and `:322-345` (section 8, the exit
checklist); `docs/claude-code/MASTER_PROMPTS.md:293-307` (prompt template); decisions PADR-007, 015, 017, 021, 023,
039, 040, 042, 044 (all ACCEPTED; `05_CRM_DECISIONS_INDEX.md`). Format follows `docs/build/TASKS-M9.md`.

## Readiness (PADR-073)

No list (a) proof blocks starting M10 (`PROOFS.md` rows 11-22, checked 2026-12-12): none is PASS, but none has an
M10-bound gap either — every open gap belongs to a different, already-named owner. M9 closed with "CLOSE WITH
NAMED GAPS" and no critical gap open. M10 is clear to start.

## What already exists (do not rebuild)

A large part of the original scope was already built, piecemeal, across M1-M9 — confirmed by reading the code, not
assumed from the plan:
- **Roles and assignments** (PADR-007/040): `src/platform/policy/roles.ts`, `catalogue.ts`, `grants.ts`; scopes
  tenant/location/treating_doctor; the escalation guard and its "take away only what you could give" mirror; the
  bootstrap "Tenant admin" system role (`admin-role.ts`, M2-03a); routes `GET /v1/roles`, `/v1/members`,
  `POST /v1/memberships/invites`; screens `settings/roles.tsx`, `team.tsx` (UI1-13).
- **Field visibility catalogue** (PADR-040): `src/platform/policy/fields.ts` — one visibility permission and one
  data classification per field, code-defined. No tenant admin screen for it yet (M10-07 below).
- **Break-glass**: `src/platform/policy/break-glass.ts`, routes already live.
- **Locations, locale, custom fields, stages/sources/referrers, contact-time windows**: all have routes and
  screens already (`locations.ts`, `custom-fields.ts`, `stages.tsx`, etc.).
- **Connections, booking system of record, mappings, templates**: Unite and WhatsApp connections, lead-ads field
  maps, template registry — all built across M3-M6.
- **Holds and erasure review** (PADR-042): `settings/held-records.tsx`, `erasure-review.tsx`, the retention-hold
  routes.
- **IP Restrictions and Products**: built in M9 (M9-07 to M9-12) — not part of this milestone's scope.
- **Operator Membership primitive** (PADR-023): `iam.membership.kind = 'operator'` with `expires_at` exists
  (migration 000001); the A2 proof covers an expired one. The request/approve/revoke flow around it does not exist
  yet — that is M10-02.
- **Service-client principal** (PADR-044): `iam.service_client` table (migration 000001) and the auth check in
  `src/platform/http/auth.ts` exist; routes used by `POST /v1/form-submissions`. Admin (create, rotate, disable) is
  missing — that is M10-05.

## Scope (built this milestone)

- **M10-02/03** — Operator access requests (PADR-023): the tenant-visible request/approve/revoke flow around the
  existing Membership primitive, the 2h default / 8h max window enforced server-side, and the optional per-tenant
  "allowed operator access locations" setting.
- **M10-04** — Second factor (passkey or TOTP) for tenant admins and for approving operator access (PADR-039).
  `docs/build/TASKS-M1.md:25` already recorded "yes, before go-live, with M9" — this is that commitment, now under
  M10's name.
- **M10-05** — Service-client admin: create, rotate secret, disable, and view/edit a client's grants
  (PADR-044). Today a compromised service-client credential has no rotation or disable path — a real gap, not
  cosmetic.
- **M10-06** — Per-tenant data classification setting ("health data by default" at the tenant level, distinct from
  the existing per-field classification) (PADR-042, `05e` §4 line 104).
- **M10-07** — Tenant admin screen for field visibility (reads the existing catalogue in `fields.ts`; no new
  policy engine).

## Scope named but NOT built here (owner decision below)

- **Webhook endpoint admin** (PADR-050): the knowledge snapshot places webhook *delivery* at M11
  (`claude/14:171-173`). Recommendation: defer the whole area — settings screen and delivery — to that milestone,
  rather than split a screen from its own backend here.
- **Subdomains and custom domains as selectors** (PADR-039): a DNS/TLS-adjacent infra piece, lower urgency than the
  security items above. Recommendation: defer to a later growth milestone.
- **Tenant-to-tenant configuration copy and field promotion** (PADR-017/021): a support/admin convenience feature
  with low immediate product value next to the security gaps above. Recommendation: defer.

## Owner decisions (recommendation first)

1. **DECIDED 2026-12-12 (owner: "go ahead", recommendation taken).** Milestone numbering: this is M10; the
   snapshot's own "M10 — Signup, plans, usage, lifecycle" becomes **M11**, and later milestones shift down by one
   from there (same pattern already used once when "M9" was repurposed).
2. **DECIDED 2026-12-12 (owner: "go ahead", recommendation taken).** Webhook endpoint admin defers to M11 (with
   delivery); subdomains/custom domains defer to a later growth milestone.
3. **DECIDED 2026-12-12 (owner: "go ahead", recommendation taken).** Tenant-to-tenant configuration copy and field
   promotion defer out of M10.
4. **DECIDED 2026-12-12 (owner: "go ahead", recommendation taken).** Service-client admin scope: admin CRUD +
   secret rotation + grant viewing only — no new authentication mechanism (M10-05 confirms the existing
   `auth.ts` check before building, not assumes it).

## M10-01 Own-words check: RBAC and operator access
Status: done 2026-12-12 (Claude Code) · Depends on: none · Migration: no · Decisions: PADR-007, 023
Gate: own-words-check RBAC (escalation through create-and-assign; why the Location scope sits on the assignment,
not the role; why operator access is time-boxed and tenant-visible rather than a standing grant).
- [x] Owner's own-words answer: WAIVED 2026-12-12. The check was put to the owner as three multiple-choice
  questions (escalation guard, location scope on the assignment, time-boxed/visible operator access), each with
  the recommended (correct) option listed first. The owner declined to answer in their own words for all three
  ("Now, Please don't test me go with the recommended approach") and asked to proceed with the recommended
  option on each. No score 0-4 was taken, because AGENTS.md scores only the owner's own words and none were
  given — this is recorded as a waiver, not a pass. The three recommended/correct answers used going forward:
  (1) the escalation guard blocks any create-and-assign that would hand out a permission the actor does not
  already hold in that scope; (2) Location scope lives on the role ASSIGNMENT so one role (e.g. Receptionist)
  serves every Location instead of multiplying roles per Location; (3) operator access is time-boxed (2h
  default/8h max) and tenant-visible because a standing cross-tenant grant is the single largest breach risk and
  an invisible support account defeats the tenant's trust that only they see their own data.

## M10-02 Operator access requests: request, approve, revoke
Status: in progress (Claude Code) · Depends on: M10-01 · Migration: yes · Decisions: PADR-023
Plan and owner decisions: `.orchestration/M10-02/03-plan.md` (approved 2026-12-12 after 2 plan-approver rounds).
Owner decisions: (a) the request list itself satisfies "visible to the tenant" for this task; a fuller
operator-activity view is a follow-up, not built here. (b) operator read access excludes health_data.view and
clinical_record.view. Implementation note: the "request" step is an internal ops-tool call
(`tools/ops/request-operator-access.ts`), not a public HTTP route — no operator sign-in path exists yet and
building one is out of scope; approve/deny/revoke are normal tenant-admin HTTP routes.
Steps: a request table (tenant-scoped, RLS forced); an API for a platform operator to request access naming a
reason; a tenant-visible list of open and past requests; approve/deny by a tenant admin; auto-expiry at 2h default
(configurable up to 8h max); revoke before expiry. Every grant and revoke is audited.
- [ ] A request past 8h is refused server-side regardless of what the client sends.
- [ ] A denied or revoked request's Membership cannot read tenant data (isolation test: the usual cross-tenant/
  unknown/hidden triple, applied to an expired or revoked operator Membership).
- [ ] An approval or denial is visible in the tenant's own activity/audit view.
Reviewers: migration-reviewer, isolation-auditor, independent-reviewer.

## M10-03 Allowed operator access locations (tenant setting)
Status: todo · Depends on: M10-02 · Migration: maybe (one nullable column or small table) · Decisions: PADR-023
Steps: an optional per-tenant setting restricting operator access to a named list of source locations/ranges,
off by default, following the `locale/settings.ts` validated-settings pattern (same pattern M9 used for IP
Restrictions — reuse, do not re-invent).
- [ ] With the setting off, operator access behaves exactly as M10-02 left it (regression test).
- [ ] With the setting on, a request from outside the allowed list is refused before any tenant data is touched.
Reviewers: migration-reviewer, isolation-auditor.

## M10-04 Second factor for tenant admins and operator approval
Status: todo · Depends on: M10-01 · Migration: yes · Decisions: PADR-039, 023; `docs/build/TASKS-M1.md:25`
Steps: passkey or TOTP second factor, required for a Tenant admin's sign-in and for approving an operator access
request. Follows the existing e-mail+OTP sign-in path (PADR-071) as the first factor; this adds the second.
- [ ] A Tenant admin without the second factor enrolled cannot approve an operator access request.
- [ ] Enrollment and verification have their own tests (security-critical, always tested per AGENTS.md).
Reviewers: isolation-auditor, independent-reviewer.

## M10-05 Service-client admin: create, rotate, disable, grants
Status: todo · Depends on: M10-01 · Migration: maybe (secret-rotation history) · Decisions: PADR-044
Steps: confirm first how `src/platform/http/auth.ts` currently authenticates a service-client token (the context-
scout brief flagged this as unverified); then build create, secret rotation (old secret keeps working for a short
overlap window or is invalidated immediately — decide and record which), disable, and a read view of a client's
current grants. No new authentication mechanism.
- [ ] A rotated secret's old value stops authenticating (or, if an overlap window is chosen, stops after it ends) —
  test both the refusal and the overlap behavior, whichever is chosen.
- [ ] A disabled service client is refused on its next call, not just blocked from new grants.
Reviewers: isolation-auditor, independent-reviewer.

## M10-06 Per-tenant data classification setting
Status: todo · Depends on: M10-01 · Migration: yes · Decisions: PADR-042, `05e` §4 line 104
Steps: a tenant-level "health data by default" setting distinct from the existing per-field classification in
`fields.ts`; decide and record how the two interact (tenant default vs. a field's own override) before building.
- [ ] A field's explicit classification always wins over the tenant default (test the override direction both ways).
Reviewers: migration-reviewer, isolation-auditor.

## M10-07 Tenant admin screen: field visibility
Status: todo · Depends on: M10-01 · Migration: no · Decisions: PADR-040
Steps: a settings screen reading the existing field catalogue (`fields.ts`) and letting a Tenant admin grant or
remove a field's visibility permission per role — no new policy engine, this screen only edits existing
`iam.role_permission` rows for field-visibility permissions.
- [ ] One route test (works) and one permission-refusal test (wrong caller), per the "test once, move on" rule.
- [ ] Screenshots: light, dark, right-to-left (one sample screen, per the UI test budget).
Reviewers: ui-reviewer, independent-reviewer.

## M10-08 Exit: verify, close
Status: todo · Depends on: M10-02 to M10-07 · Migration: no · Decisions: none
Steps: confirm the exit script in `claude/14` section 8 that this milestone owns (steps 10 and 20: role templates
and access review, support-access sign-off) can be run end to end by a tenant's own admin on a test tenant;
`docs/status/M10-CLOSE.md`; independent milestone review; `/stage-close M10`.
- [ ] A new test tenant's admin completes steps 10 and 20 of the section-8 checklist without platform-team help.
- [ ] `node tools/orchestrate/run.ts milestone M10` has no FAIL.
