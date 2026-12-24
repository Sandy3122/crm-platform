---
name: next-task
description: Take the next task from the active task file in docs/build/ and carry it through the build loop (context, own-words gate, plan, implement, verify, review, record, commit).
disable-model-invocation: true
argument-hint: "[task id, e.g. S17-03 — optional]"
---

Run one task through the build loop. Task: $ARGUMENTS (if empty, the first task whose status is `todo` and whose
dependencies are `done` in the active task file named in `docs/status/STAGE17.md`).

1. **Gates first.** GitHub's last run on `main` must be green (`gh run list --branch main --limit 1`). If it is red, stop and report it.
2. **Claim.** Set the task's status to `in progress (Claude Code)` in its task file.
3. **Context.** Ask the `context-scout` subagent for a brief on the decisions, sections and criteria the task lists.
   Read only what the brief points to.
4. **Own-words gate.** If the task says `gate: own-words <topic>` and the check is not recorded in
   `docs/status/STAGE17.md`, run `/own-words-check <topic>` and stop until the owner answers.
5. **Plan.** Unless the task is a one-sentence change, present a plan (files, tables, tests, risks) and wait for the
   owner's approval. Flag anything that would change an accepted decision: that needs `/record-decision` first.
6. **Implement** with tests alongside the code, smallest safe steps. Use `/new-tenant-table`, `/new-work-kind` and
   `/add-ui-component` where they apply; UI tasks end with `/ui-check` and `ui-reviewer`.
7. **Verify.** The static checks and the touched test files must pass; the full run is GitHub's, on the pull request. For concurrency work, run the relevant proof five times. Show the evidence
   (commands and summary lines), not a claim.
8. **Review.** `isolation-auditor` for data access or migrations; `migration-reviewer` before committing a migration;
   `independent-reviewer` before calling a proof PASS. Fix findings that affect correctness or the criteria.
9. **Record.** Mark the acceptance criteria met in the task file with evidence; update `docs/status/PROOFS.md` and
   `docs/status/STAGE17.md`; note anything learned for the stage close.
10. **Commit** (the owner approves the commit), then tell the owner in three lines: what changed, what was found, the
    next task. Suggest `/clear` before the next one.
