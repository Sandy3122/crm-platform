# Handoff — 2026-12-21

## Goal
Finish the M10 follow-ups M10-18 to M10-22 (`docs/build/TASKS-M10-FOLLOWUPS.md`), one branch and PR each, then start
M11 (Signup, plans, usage; plan first, payment provider is the owner's MCQ).

## Done
- M10 closed and released: `prod` = c6d7ab3b, tags `release/M9`, `release/M10`. Nothing is deployed to AWS.
- M10-18 merged (PR #217). M10-19 merged (PR #218).
- M10-20 merged (PR #219): new permission `roles.assign` (PADR-096), Clinic admin template gives roles, one-time
  top-up through `tools/ops/backfill-role-templates.ts`, invite rate limit.
- M10-21 merged (PR #220): Doctor template holds `break_glass.use`; the Field visibility switch ("Emergency access")
  turns it on or off per role; it counts in any scope (`holdsBreakGlass`).
- M10-22 merged (PR #221): `PUT /v1/service-clients/{id}/grants`; no admin roles for service clients. Every M10
  follow-up is merged; the batch close is `docs/status/M10-CLOSE.md` section 10.

## Key decisions (owner, 2026-12-21)
- Browser tests: only the specs for what changed; one full run per milestone close.
- M10-20: Clinic admin holds `roles.assign` + `forms.submit` (not `roles.manage`); existing roles only via the operator
  command, and only when the role still has the template's earlier shape. PADR-096 accepted. Next number PADR-097.
- M10-21: emergency access counts for any doctor who holds it, at any scope (carries out PADR-033, no new PADR). The
  backfill never re-adds a permission someone switched by hand (an audited `role_permission.changed` row).
- M10-22: a service client never gets the Tenant admin role or a role with an admin-tier permission, `members.manage`
  or `security.manage`.

## Next steps
1. M11 (Signup, plans, usage): plan first in plan mode; the payment provider is the owner's MCQ.

## Owner items still open
Bundle at ~557.7 of 560 kB; go-live settings (SMTP, identity keys, `CRM_OPERATOR_ISSUERS`) at deployment; run the
role-template backfill in any environment with tenants from before M10-20 (it now also gives older Doctor roles
emergency access).

## Lessons
- Never run `check:db` or migrations while `npm run ci` runs: they rebuild the shared test template database and a
  test fails with "template database does not exist".
- Run gitleaks after committing (it scans history) and never quote flagged text in `.gitleaksignore`.

Rules: commits by Seeram Sandeep, 2-3 files, no AI footers; end tasks with Current/Next session lines.
