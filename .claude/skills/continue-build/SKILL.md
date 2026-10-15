---
name: continue-build
description: Continue the current stage from where it stopped, using docs/status/STAGE17.md and the master prompts. Use at the start of a session.
disable-model-invocation: true
argument-hint: "[optional focus, e.g. A5 or telemetry]"
---

Continue the current build stage of the CRM project.

1. Read `CLAUDE.md`, `docs/status/STAGE17.md` (next steps, open checks, known issues), `docs/status/PROOFS.md`,
   and the stage scope in `docs/knowledge/claude/10b_CRM_STAGE_STATUS_STAGE15-.md`. If `docs/knowledge/` is empty,
   stop and ask the owner to copy the Project Knowledge files in (see `docs/knowledge/README.md`).
2. Make sure the local database is up and the gates are green before new work: `npm run ci`. Report any red gate
   first and fix it before anything else.
3. Take the first unchecked step in STAGE17.md (or the focus given: $ARGUMENTS). If the step is preceded by an
   own-words check that has not been answered, run `/own-words-check <topic>` and stop to wait for the answer.
4. Build in small, tested steps: tests and proofs alongside the code, `isolation-auditor` after data-access or
   migration changes, `migration-reviewer` before committing a migration.
5. When a proof completes, run it through `proof-runner`; before calling it PASS, have `independent-reviewer`
   check the criteria.
6. Update `docs/status/STAGE17.md` (tick the step, add findings) and commit with a message that says what and why.
7. Stop at the end of a step and say in two or three lines what changed, what was found, and the next step.
