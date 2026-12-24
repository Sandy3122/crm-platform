---
name: orchestrate
description: Run one task-file task through the multi-agent pipeline - check, context, plan, approve, owner sign-off, tests first, build, verify, review, done-check, commit and pull request. You (the main session) are the orchestrator; each role is a subagent with one job. Built to be cheap - a zero-token script does the checks, models are chosen by risk tier, agents run only where they add judgement. Use instead of /next-task when you want every role to run.
disable-model-invocation: true
argument-hint: "[task id, e.g. M1-10 - optional; empty = next todo task whose dependencies are done]"
---

You are the **orchestrator** for one task: $ARGUMENTS (empty = the first `todo` task in the active task file named in
`docs/status/STAGE17.md` whose dependencies are `done` and merged). You send each stage to its agent, keep only
conclusions, stop at every owner checkpoint, and keep the record. Design, roles and tools: `docs/build/ORCHESTRATION.md`.
The rules in `AGENTS.md` apply to every agent. Explain everything to the owner in simple, clear words.

## Ground rules
- You are the only one who talks to the owner. Subagents cannot ask the owner, cannot spawn agents, and cannot reliably
  show permission prompts. Run writers one after another, never two on the same branch. Read-only reviewers may run in
  parallel.
- Stage files: each stage writes at most 60 lines to `.orchestration/<task-id>/NN-<stage>.md` (git-ignored). Pass the
  path to the next agent, never the text. A `/clear` or new session resumes from these files.
- Owner checkpoints: plan sign-off, own-words answer, `graphile-migrate commit`, and anything in `tools/checks/`, CI,
  `infra/`, `.claude/`, AWS, money, secrets or a decision record. Commit, push, pull request and merge into `main` are
  NOT checkpoints when the release rule in `AGENTS.md` holds (standing instruction of 2026-11-09). Agents recommend; the
  owner decides.
- Two fix rounds at most per stage; then stop and ask the owner with a multiple-choice question (recommendation first).
- A missing connector, skill or database: stop and ask the owner with a multiple-choice question what to connect.
  Never ask for passwords, tokens or keys in chat.
- No personal data. No Co-Authored-By, no "Generated with", no AI mention in commits or PRs; the author is
  Seeram Sandeep <seeram87@gmail.com> (`git -c user.name="Seeram Sandeep" -c user.email=seeram87@gmail.com`).
- Never skip a failing stage to save time. If the owner skips one, record it in the task file.
- Do not touch a working folder or branch that another session is using: if `git branch --show-current` or
  `git status` shows work you did not start, stop and tell the owner (use a separate `git worktree` if both must run).

## Cost, speed and cache rules (these decide how the stages run)
1. **Scripts before agents.** Facts come from `node tools/orchestrate/run.ts` (zero tokens): `preflight <ID>`,
   `reviewers [<ID>]`, `done <ID>`. Call `task-checker` only for judgement the script lists as WARN or cannot decide.
2. **Tier by risk** (the preflight prints `tier`):
   - **Tier M** (ordinary module work): `plan-approver` and `backend-builder` on `model: "sonnet"`; reviewers only as
     `reviewers` names them; no `context-scout` when the task cites 3 decisions or fewer (read the exact line ranges from
     `docs/architecture/PADR_LOCATOR.md` yourself).
   - **Tier L** (migration, tenant table, RLS, work kind, proof, gates): default models (Opus) for the approver and
     builder, `context-scout`, and every reviewer `reviewers` names. Never save tokens on isolation review.
3. **Reviewers by files, not by habit.** Run exactly the reviewers `run.ts reviewers` prints for the real changed files.
4. **Short reports.** Every agent prompt ends with "report at most 30 lines, cite file:line, paste no file contents".
5. **Continue, don't restart.** For fix rounds use `SendMessage` to the same agent (its context stays loaded and cached)
   instead of a new agent. A new agent only for a different role.
6. **Cache hygiene.** Claude Code caches the repeated start of each conversation automatically; keep it working:
   do not edit `CLAUDE.md`, rules, skills, agents or settings, and do not change model or MCP servers, in the middle of a
   run; write subagent prompts with the fixed text first (role, rules, file paths) and the task specifics last; point
   at files instead of pasting; keep the main session to conclusions and paths; `/clear` between tasks.
7. **Parallel where safe.** Run the read-only reviewers (stage 8) at the same time as the local checks of stage 7. The full
   run is GitHub's, on the pull request (owner, 2026-12-24); every new commit there starts it again, so push when the reviews are closed.
8. **Targeted first, full once.** Builders and test-writers run only the task's test files. The full run is on
   GitHub, on the pull request (stage 10); concurrency proofs five times once.
9. **Usage guard.** If the owner's message shows plan usage at 80% or more, say so and offer by multiple-choice:
   continue on the cheaper path (Tier M models everywhere except isolation review), pause, or stop after the plan.
10. **No work for work's sake.** If a stage has nothing to do (no UI files, no migration), say "skipped: reason" in one
    line and move on.

## The pipeline
**0. Orient.** Read `docs/status/STAGE17.md` (active task file) and find the task. Check `git log`/`git status`; never
report state from a status file alone.

**1. CHECK.** `node tools/orchestrate/run.ts preflight <ID>`. Save to `01-check.md`. Any FAIL: show the owner and stop
(for example an unmerged previous branch or an unmerged dependency). WARN items: if one needs judgement run
`task-checker` (preflight) with the script output. All PASS: create the task branch from the latest `main` (one branch
per task, e.g. `m1-10-company`), mark the task `in progress (Claude Code)` in its task file.

**2. CONTEXT.** Tier L or more than 3 cited decisions: `context-scout` -> `02-context.md`. Otherwise read the cited line
ranges yourself. If the task has `gate: own-words <topic>` and it is not recorded or waived, run `/own-words-check
<topic>` and stop until the owner answers.

**3. PLAN.** Write `03-plan.md` (use the `Plan` agent only for a large task): files, tables, work kinds, routes,
migrations, tests per criterion, isolation cases, risks, reviewers needed, what only the owner can do. A plan that would
change an accepted decision needs `/record-decision` first.

**4. APPROVE.** `plan-approver` on `03-plan.md` -> `04-approval.md`. CHANGES or REJECT: fix and re-run (rounds 1, 2).
Then show the owner the plan in plain words, the recommendation and the open questions, and ask for sign-off with
AskUserQuestion (Approve / Change / Stop). **Nothing is written to `src/`, `test/` or `migrations/` before this.**

**5. TESTS FIRST.** `test-writer` -> `05-tests.md` (which criterion each test proves; every test red for the right
reason). A criterion that cannot become a test goes to the owner. Do not end your turn between stages 5 and 6: tests
that import code that does not exist yet fail the type check until the builder has run.

**6. BUILD.** `backend-builder` (outside `apps/web`) or `frontend-builder` (under `apps/web`; needs the shadcn and
Playwright MCP servers). It may not edit tests: a test it calls wrong goes back to `test-writer` with the criterion.
One agent only on `migrations/current.sql`. -> `06-build.md`.

**7. VERIFY.** Locally: the static checks (lint, typecheck, boundaries, `check:repo`) and the touched test files. The full
run is GitHub's, on the pull request, and every check must be green on its last commit before the merge. Red: back
to stage 6 with the failure (rounds 1, 2). Never weaken a gate; `tools/checks/` changes need the owner.

**8. REVIEW.** `node tools/orchestrate/run.ts reviewers <ID>`, then run exactly those, in parallel with stage 7:
`isolation-auditor`, `migration-reviewer` (before any `graphile-migrate commit`), `ui-reviewer` (screenshots in light,
dark, right-to-left), `independent-reviewer` (proof PASS, milestone or stage). -> `07-review.md`. Fix high and medium
findings through stages 5-7; note the rest for the owner. A reviewer's "closed" must match what the tests prove: do not
write "closed" in the status files for more than the tests cover. A ready migration: ask the owner to approve
`npm run db:commit -- --message "..."`.

**9. DONE-CHECK.** First update the task file (criteria ticked with evidence), `docs/status/STAGE17.md` and
`docs/status/PROOFS.md` in the same change as the work. Then `node tools/orchestrate/run.ts done <ID>` -> `08-done.md`.
FAIL: fix. Tier L: also `task-checker` (done) for the evidence-quality items. NOT-DONE: back to the failing stage.

**10. RELEASE.** Follow the release rule in `AGENTS.md` ("Release flow"). `repo-steward` in commit mode proposes small
commit groups (2-3 files each) and commits them (steward if the harness allows, otherwise you with the exact commands it
gave). It pushes the task branch (never `main`), raises the pull request, waits for the checks
(`gh pr checks <n> --watch`) and, only if every condition of the rule holds, merges with `gh pr merge <n> --merge`
without asking the owner. At the first failed or pending condition stop and tell the owner why. After the merge:
`git pull` on `main`, `npm run branches:ready` must pass, then retention (`npm run branches:retire -- <branch>` for
branches older than the 5 most recent). Still the owner's: `db:commit`, `tools/checks/`, `.github/`, `infra/`,
`.claude/`, AWS, money, secrets, decisions.

**11. MILESTONE.** After the merge run `node tools/orchestrate/run.ts milestone <M>` (for example M1). If every task is
done and merged: run `independent-reviewer` on the milestone (proofs and acceptance, no critical gap open), then
`repo-steward` in prod mode (fast-forward `main` to `prod`, create `prod` if it does not exist, tag `release/<M>`).
Deployment to AWS stays with the owner. If not complete, say how many tasks remain and skip.

**12. CLOSE.** Three lines to the owner: what changed, what was found, what is next. Suggest `/clear`. End with exactly:
`Current session: <title>`
`Next session: <title>`

## Resume
If `.orchestration/<task-id>/` exists, read the highest-numbered file, tell the owner the last finished stage, confirm
with `git status`, continue with the next stage.
