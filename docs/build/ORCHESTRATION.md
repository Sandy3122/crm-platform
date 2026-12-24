# Orchestration: how the agents work together on one task

Status: set up 2026-11-09 (owner request). Not yet run on a real task: the first run is the test; record what happened
in "Lessons" at the end of this file. The script and its unit tests are verified; the agents and the skill are not yet
exercised end to end.

This file explains the multi-agent pipeline. The rules are in `AGENTS.md` (they apply to every agent). The general
operating model is in `docs/build/WORKFLOW.md`. The runnable procedure is the skill `/orchestrate`
(`.claude/skills/orchestrate/SKILL.md`).

## The idea in four lines
- The **main Claude Code session is the orchestrator**. It is the only one that talks to the owner.
- Each **role is a subagent** with one job, its own tools and its own limits. It reads, does its job, and returns a report.
- The **owner approves** plans, migration commits and any change to gates, CI, infra or `.claude/`. Commits, pushes, pull
  requests and merges of a finished task run by themselves when every condition in the release rule (`AGENTS.md`) holds;
  a finished milestone is released from `main` to `prod` the same way.
- Every stage writes a short file, so a `/clear`, a crash or a new session can continue where it stopped.

## Why the orchestrator is the main session
Subagents cannot ask the owner a question, cannot start other subagents, and cannot reliably wait for a permission
prompt. The owner's checkpoints (plan sign-off, own-words check, commit approval) therefore have to live in the main
session. A background workflow script was rejected for the same reason: it runs without the owner.

## Roles

| Role you asked for | Agent | Model | May edit | Does |
|---|---|---|---|---|
| Check | script `tools/orchestrate/run.ts` (zero tokens) + `task-checker` (new, judgement only) | none / Sonnet | nothing | Script: git order, open PRs, dependencies merged, task status, own-words gate, database up, tier, reviewers needed, acceptance boxes, commit author and text. Agent: only decisions, missing capabilities and evidence quality. Says GO / NO-GO and DONE-OK / NOT-DONE. |
| Approve | `plan-approver` (new) | Sonnet (tier M) / Opus (tier L) | nothing | Checks the plan against decisions, isolation, one-path-per-concern, migrations, tests, size. Recommends APPROVE / CHANGES / REJECT. **The owner gives the real approval.** |
| Work | `backend-builder` (new), `frontend-builder` (exists) | backend: Sonnet (tier M) / Opus (tier L); frontend: Sonnet | `src/`, `migrations/current.sql`, `api/openapi.yaml` / `apps/web` | Implements the approved plan so the tests pass. Never edits tests, gates, CI, infra, committed migrations. |
| Tests | `test-writer` (new) | Sonnet | `test/` only | Writes tests from the acceptance criteria before the code, shows each is red for the right reason. |
| Commit and push | `repo-steward` (extended with commit mode) | Sonnet | git only | Proposes small commit groups and commits them, pushes the task branch, raises the pull request, waits for the checks and merges it into `main` when every release condition holds; fast-forwards `prod` and tags the release when a milestone is complete. Never merges, never pushes `main`. |
| Support | `context-scout`, `isolation-auditor`, `migration-reviewer`, `independent-reviewer`, `ui-reviewer`, `decision-recorder`, `proof-runner` (all exist) | mixed | nothing (reviewers report) | Context briefs, reviews, decision drafts, proof runs. |

Why two reviewers' worth of separation: the agent that writes tests is not the one that writes the code, and neither is
the one that approves the plan or checks that the task is done. A mistake has to get past a different mind each time.

## The pipeline

```
 owner  -> /orchestrate [task]
 0 Orient        main        reads STAGE17 + task file, checks git
 1 CHECK         run.ts preflight (script)   -> 01-check.md        GO / NO-GO   (task-checker only for WARN items)
                 main creates the task branch from latest main, marks the task in progress
 2 CONTEXT       context-scout (tier L, or >3 decisions) -> 02-context.md      [owner: own-words answer if the task has the gate]
 3 PLAN          main (or Plan agent)        -> 03-plan.md
 4 APPROVE       plan-approver               -> 04-approval.md     [OWNER SIGNS OFF: approve / change / stop]
 5 TESTS FIRST   test-writer                 -> 05-tests.md        all tests red for the right reason
 6 BUILD         backend-builder / frontend-builder -> 06-build.md tests green, lint, types, boundaries
 7 VERIFY        static checks + touched tests locally             green; the full run is GitHub's, at stage 10
 8 REVIEW        run.ts reviewers picks them from the changed files; they run in parallel with stage 7 -> 07-review.md
                                                                   [OWNER approves graphile-migrate commit if any]
 9 DONE-CHECK    run.ts done (script) [+ task-checker on tier L] -> 08-done.md         DONE-OK / NOT-DONE
10 RELEASE       repo-steward (commit, PR, merge modes)            commit -> push task branch -> PR -> checks green -> merge into main
                                                                   (stops and asks at the first failed condition) -> git pull -> branches:ready -> retention
11 MILESTONE     run.ts milestone <M>; last task of a milestone: independent-reviewer, then steward prod mode
                                                                   fast-forward main -> prod, tag release/<M> (prod is created by the first one)
12 CLOSE         main: three lines + "Current session" / "Next session"
```

Stage files live in `.orchestration/<task-id>/` (git-ignored; the durable record is the task file, STAGE17 and PROOFS
that stage 9 updates).

### Fix rounds
A failing stage goes back to the stage that caused it, at most **two** rounds. After the second failure the orchestrator
stops and asks the owner a multiple-choice question with a recommendation (this matches WORKFLOW.md: after two failed
corrections, restart the task with a sharper prompt).

### Rules every stage keeps
Tenant isolation (RLS, `src/platform/db` only), one path per concern, work-queue declarations, synthetic data only, no
personal data in logs/URLs/feed/audit, platform clock, small commits (2-3 files) by Seeram Sandeep, no Co-Authored-By
or generated-by lines, one branch per task, strict merge order (task done and gates green, merged into `main`,
`git pull`, `npm run branches:ready`, only then the next branch).

## Cost, speed and cache
The pipeline is built so that a model is paid for only where judgement is needed.

| Lever | What it does |
|---|---|
| Script first | `node tools/orchestrate/run.ts preflight\|reviewers\|done <ID>` answers every question git, the task files or the file list can answer: working tree, `branches:ready`, open PRs, task status, dependencies in `origin/main`, own-words gate, database up, tier, which reviewers the changed files need, open acceptance boxes, commit authors and AI or co-author lines. It takes about a second and costs nothing. |
| Risk tiers | **Tier L** (migration, RLS, tenant table, work kind, proof, gates): Opus for approver and builder, `context-scout`, every reviewer the files need. **Tier M** (ordinary module work): Sonnet for approver and builder, no `context-scout` for three decisions or fewer, only the reviewers the files need. Chosen by the script from the task text; the owner can override. |
| Reviewers by files | `isolation-auditor` only for migrations, `src/platform/(db\|tenancy\|work\|search\|feed\|cache\|files\|authz\|events)`, `routes.ts`, `tools/db`; `migration-reviewer` only for migrations; `ui-reviewer` only for `apps/web/src`; `independent-reviewer` only for a proof PASS, milestone or stage. |
| Short, file-based handoffs | Stage files of at most 60 lines; agents get paths, not pasted text; every report is capped at 30-40 lines. The main session keeps conclusions only. |
| Continue, don't restart | Fix rounds go to the same agent with `SendMessage`, so its loaded context is reused instead of rebuilt. |
| Parallel where safe | The read-only reviewers work at the same time as the local checks. Push when their points are closed: every new commit starts GitHub's full run again. |
| Targeted first, full once | Builders run only the task's test files; the full run on GitHub, on the pull request; concurrency proofs five times once. |
| Usage guard | If plan usage is 80% or more, the orchestrator offers: cheaper path, pause, or stop after the plan. |

**About the cache, honestly.** Claude Code reuses ("caches") the repeated start of a conversation automatically, so
repeated text is billed at a lower rate for a limited time. Nothing in this repository switches it on or off, and the
orchestrator cannot see the hit rate. What the orchestration does is keep that reuse effective: it does not edit
`CLAUDE.md`, rules, skills, agents or settings, and does not change model or MCP servers, in the middle of a run; it puts
fixed text first and task specifics last in agent prompts; it keeps the main conversation short; and it asks for a
`/clear` between tasks (a long chat resends its whole history on every message). To measure the effect, open
`/flightdeck` (cost and context per agent) during the first run and write the numbers into "Lessons".

**What it will not do to save tokens:** skip a failing gate, skip the isolation review on a tier L task, skip the owner's
sign-offs, or let a cheaper model mark a proof PASS.

## Skills, tools and connectors by role

| Role | Project skills it uses | Tools and MCP servers |
|---|---|---|
| Orchestrator (main) | `/orchestrate`, `/own-words-check`, `/record-decision`, `/gates`, `/stage-close`, `/sync-knowledge`, `/plan-milestone`, `deep-work` (multi-file shared logic) | `AskUserQuestion` for every owner checkpoint, `gh`, git, npm |
| Checker | `/lookup` | the script above; agent: `Read`, `Grep`, `Glob`, `Bash` (read-only) |
| Approver | `/lookup` | `Read`, `Grep`, `Glob`, `Bash` (read-only) |
| Test writer | `/new-tenant-table`, `/new-work-kind` (for the isolation and work-kind test shape) | `Read`, `Edit`, `Write` (test/ only), `Bash` (`npx vitest run`) |
| Backend builder | `/new-tenant-table`, `/new-work-kind`, `/gates` | `Read`, `Edit`, `Write`, `Bash` (npm lint, typecheck, boundaries, check:repo, vitest) |
| Frontend builder | `/add-ui-component`, `/ui-check` | the **shadcn** MCP server (search and install components), the **playwright** MCP server (screenshots) |
| Reviewers | `/run-proof` (proof-runner) | `Read`, `Grep`, `Glob`, `Bash`; `ui-reviewer` uses screenshots |
| Committer | none | git, `gh` (signed in), `npm run branches:*` |

Connected today (`.mcp.json`): `shadcn`, `playwright`. GitHub is used through the `gh` CLI. The session may also show
many other connectors on the owner's account (ads, trading, mail and so on); the orchestration never uses them, and
nothing leaves the machine except git pushes to the project repository.

### Adding a connector later
The owner chose to start with what exists and add third-party servers later. To add one:
1. The orchestrator asks which one, by multiple-choice question; it never asks for a password or token in chat.
2. The owner adds it outside the chat (`claude mcp add ...` or `.mcp.json`, then approves it in `/mcp`). `.mcp.json`
   edits need the owner's approval (settings ask-rule).
3. Add a row to the table above (role, what it is for, what data it may see). **No personal data and no real patient
   data ever goes to a connector.**
4. Candidates discussed: an issue tracker (Linear or Atlassian) to mirror task status, Slack to notify the owner when
   approval is needed, the GitHub MCP server for review tools beyond `gh`. None is connected.

## Limits that are known and honest
- **Permissions for the new commands.** `.claude/settings.json` does not yet allow `node tools/orchestrate/run.ts *`,
  `gh pr list *`, `gh pr view *`, `git fetch origin`, `npm run branches:check|ready` and `pg_isready *`. Until the owner
  adds them, each shows a permission prompt (the pull request description lists the exact lines).
- **Commits and pushes ask for permission** (`.claude/settings.json`). A background subagent may not be able to show
  that prompt. If `repo-steward` is refused it returns the exact commands and the orchestrator runs them in the main
  session after the owner agrees. This was designed, not yet tested.
- **Tests first can leave the type check red** until the builder has run (tests import code that does not exist yet).
  The Stop hook type-checks changed files, so the orchestrator must not end its turn between stages 5 and 6.
- **Cost.** Each role is a separate context and uses plan usage. Keep tasks small; expensive checks run once per task.
- **Worktrees.** Two tasks in parallel need two worktrees and two sessions, and never two on `migrations/current.sql`.
- **The approver is advice.** It cannot approve alone; this keeps the rule in WORKFLOW.md that the owner approves plans.
  Letting low-risk tasks start without the owner would be a rule change and needs a decision record (next PADR number
  in `AGENTS.md`).

## How to start
1. `claude` in the repository, then `/orchestrate` (or `/orchestrate M1-10`).
2. Answer the multiple-choice questions. Watch the stages in the pane if you use the flightdeck mod (`/flightdeck`).
3. After the pull request is merged, `/clear` and run `/orchestrate` again for the next task.

`/next-task` still exists for a lighter, single-session run of the same loop.

## Lessons
(Fill in after the first real run: what blocked, what was slow, which role found the most.)

