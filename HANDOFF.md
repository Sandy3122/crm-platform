# Handoff — 2026-12-21

## Goal
Finish the M10 follow-ups M10-18 to M10-22 (`docs/build/TASKS-M10-FOLLOWUPS.md`), one branch and PR each, then start
M11 (Signup, plans, usage; plan first, payment provider is the owner's MCQ).

## Done
- M10 closed and released: `prod` = c6d7ab3b, tags `release/M9`, `release/M10`. Nothing is deployed to AWS.
- M10-18 merged (PR #217). M10-19 merged (PR #218).
- M10-20 built on `m10-20-clinic-admin-roles` (see its PR): new permission `roles.assign` (PADR-096), Clinic admin
  template gives roles, one-time top-up through `tools/ops/backfill-role-templates.ts`, invite rate limit.

## Key decisions (owner, 2026-12-21)
- Browser tests: only the specs for what changed; one full run per milestone close.
- M10-20: Clinic admin holds `roles.assign` + `forms.submit` (not `roles.manage`); existing roles only via the operator
  command, and only when the role still has the template's earlier shape. PADR-096 accepted. Next number PADR-097.

## Next steps
1. M10-21: Doctor template gets `break_glass.use` and a route to grant or remove it per role (escalation rule in
   `src/platform/policy/roles.ts`; routes in `src/platform/http/routes/members.ts`; adding permissions to a role is
   `roles.manage`, not `roles.assign`). Needs isolation-auditor.
2. M10-22: a route to give service clients roles (`iam.role_assignment.service_client_id` exists; no migration).
3. M11 plan.

## Owner items still open
Bundle at ~557.7 of 560 kB; go-live settings (SMTP, identity keys, `CRM_OPERATOR_ISSUERS`) at deployment; run the
role-template backfill in any environment with tenants from before M10-20.

## Lessons
- Never run `check:db` or migrations while `npm run ci` runs: they rebuild the shared test template database and a
  test fails with "template database does not exist".
- Run gitleaks after committing (it scans history) and never quote flagged text in `.gitleaksignore`.

Rules: commits by Seeram Sandeep, 2-3 files, no AI footers; end tasks with Current/Next session lines.
