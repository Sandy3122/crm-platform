# Handoff: M10 closed and released; next are M10-18 to M10-22, then M11 (2026-12-21)

**State.** M9 and M10 are released: `prod` = `c6d7ab3b`, tags `release/M9` (`659d77bd`) and `release/M10`. Close note:
`docs/status/M10-CLOSE.md` section 9. Nothing is deployed to AWS; deploying stays the owner's step.

**Owner rules from 2026-12-21** (in `AGENTS.md`):
- Browser tests run by what a task changed (`playwright test --only-changed=origin/main` plus the specs of the screens
  its source touches). The whole suite runs once per milestone close (`gh workflow run ci.yml --ref main`); a failure
  there in untouched code becomes a fix-up task and blocks neither the merge nor the close.
- Backend, isolation and proofs always run in full (GitHub runs them on every PR, about 10 minutes).

**Next, in order** (owner decision: before M11):
1. `docs/build/TASKS-M10-FOLLOWUPS.md`: M10-18 (custom fields made in Settings take the tenant's default tier; today
   "Allergies" reaches Marketing and exports), then M10-19 to M10-22. One branch and PR each.
2. M11 Signup, plans, usage, lifecycle (`docs/knowledge/claude/14_CRM_LAUNCH_BUILD_PLAN.md`, the "M10 — Signup" block,
   renumbered). Plan first; the payment provider (build plan gap 9) is the owner's decision.

**Owner items still open:** bundle at ~557.7 of 560 kB;
go-live settings (SMTP, identity keys, `CRM_OPERATOR_ISSUERS`) at deployment.

**Done by the owner 2026-12-21:** GitGuardian incident 43826821 (synthetic SMTP test password in the M10-13a-mail
tests, PRs #208 and #216) resolved as a false positive.

**Lessons.** Run gitleaks after committing (it scans history, not the working tree) and never quote flagged text in
`.gitleaksignore`. Playwright `--only-changed` follows imports only from specs, so app-code changes need their screens'
specs named by hand.

Current session: M10-08 Exit: verify, close
Next session: M10-18 Custom fields created in Settings choose their visibility tier
