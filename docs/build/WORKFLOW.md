# Building this product with Claude Code (and other agents)

The product is built by AI agents, mainly Claude Code on a Claude Max plan, with the owner as product owner,
approver and learner. This file is the operating model. Rules live in `AGENTS.md`; this says how work flows.

## Roles

| Who | Does | Never does |
|---|---|---|
| Owner | Picks what is next, answers business questions, approves plans, decisions and gate changes (commits, pull requests and merges of finished tasks follow the release rule in `AGENTS.md`), answers own-words checks, uploads Project Knowledge updates | Writes real patient data into any tool; skips a red gate |
| Main Claude Code session | Architect and implementer for one task at a time: context, plan, code, tests, gates, records | Changes an accepted decision silently; weakens a gate without approval; marks unproven work done |
| Subagents (`.claude/agents/`) | `context-scout` finds context; `isolation-auditor`, `migration-reviewer`, `independent-reviewer` review; `decision-recorder` drafts decisions; `proof-runner` runs proofs | Edit product code (reviewers only report) |
| Other agentic tools (Codex, Cursor, Gemini CLI, Copilot agent…) | Same rules through `AGENTS.md`; useful for second opinions or parallel independent tasks | Work on a task or file another agent has claimed |

## The task loop (one task per session)

1. Open a terminal in the repository, `claude`, then `/next-task`. Name the session after the task: `/rename S17-03`.
2. The loop in `/next-task`: gates green → claim → `context-scout` brief → own-words gate if the task has one →
   plan (plan mode: Shift+Tab until "plan mode on", or start with `claude --permission-mode plan`) → owner approves →
   implement with tests → static checks and the touched test files → reviewers → record evidence → commit, pull request, full run on GitHub and merge into `main` (release rule in `AGENTS.md`).
3. `/clear` before the next task. A clean context per task beats a long session; after two failed corrections on
   the same problem, `/clear` and restart the task with a sharper prompt.
4. Resume an interrupted task with `claude --continue` (or `--resume` to pick a session).

Deterministic guard rails run whatever the agent decides: permissions and hooks in `.claude/settings.json` block
dangerous edits and commands, check every edited file against the repository rules, and stop a turn from ending while
changed code fails the type check or the rules (Stop hook). CI repeats every gate on GitHub.

## Multi-agent run (`/orchestrate`)

For a full run with one agent per role (checker, approver, tests, builder, reviewers, commit and pull request) use
`/orchestrate [task id]`. The main session is the orchestrator and the only voice to the owner; a zero-token script does
the checks; models are chosen by risk tier to keep usage low. Design, roles, tools, connectors and cost rules:
`docs/build/ORCHESTRATION.md`. `/next-task` stays as the lighter single-session loop.

## Planning work

- Stages and milestones are planned into task files: `docs/build/TASKS-<id>.md`, written by `/plan-milestone <id>`
  and approved by the owner before code. Each task is small enough for one focused session and has acceptance
  criteria that a test or command proves.
- The current task file is named in `docs/status/STAGE17.md` (later: the milestone's status section).
- Order inside a milestone follows `docs/knowledge/claude/14_CRM_LAUNCH_BUILD_PLAN.md`; feature milestones start only
  when every list (a) proof passes.

## Verification is the agent's job, evidence is the output

- Every task ends with every GitHub check green on the pull request's last commit (owner, 2026-12-24: the full run is on GitHub, not on the Mac), and the evidence written into the task file. Locally: the static checks and the touched test files. `npm run ci` may still be used.
- Browser tests (Playwright) run only at a milestone close: `npm run ci -- --browser` or the dispatched GitHub run (owner, 2026-12-21).
- Proofs: PASS only when each criterion has a passing test and `independent-reviewer` agrees; concurrency proofs run
  five times. Results go to `docs/status/PROOFS.md`.
- Independent review comes from a context that did not write the change (a subagent, a new session, or another tool).
  Ask reviewers for gaps that affect correctness or the criteria, not style; do not over-engineer to satisfy them.

## The UI track

- The staff UI is built in `apps/web` under PADR-070: `docs/ui/DESIGN_SYSTEM.md` (look, layout, states, writing,
  privacy) and `docs/ui/COMPONENT_POLICY.md` (reuse → shadcn → vetted 21st.dev). Components arrive through
  `/add-ui-component`; every UI task ends with `/ui-check` (screenshots in light, dark and right-to-left) and the
  `ui-reviewer` subagent.
- UI0 (`docs/build/TASKS-UI0.md`) builds the foundation alongside Stage 17. The owner approves the design direction
  from real screens (UI0-06) before the app shell and patterns are built on it.
- Agents check their own UI visually: the Playwright MCP opens the app and takes screenshots; Claude reads them and
  compares them with the design system. Approved looks are locked in by screenshot baselines.

## Parallel work (when tasks are independent)

- UI0 tasks and backend Stage 17 tasks touch different folders and can run in parallel sessions.
- Independent tasks (different modules, no shared migration) can run in parallel sessions on separate git worktrees
  (see https://code.claude.com/docs/en/worktrees). Each claims its task in the task file first.
- Never two sessions on `migrations/current.sql` at once: migrations are serialized through one session.
- Merge one branch at a time; each merge re-runs the gates.

## Context management

- `CLAUDE.md` + `AGENTS.md` load every session and are kept short. Path-scoped rules in `.claude/rules/` load only when
  matching files are touched. Procedures are skills (`/…`) loaded on demand.
- The 1.4 MB knowledge snapshot is never loaded whole: `docs/architecture/PADR_LOCATOR.md` (every decision with exact
  line ranges, consolidated readings and later changes) and `docs/architecture/DOC_MAP.md` (every heading with line
  numbers) point to the 1–3 KB an agent needs; `context-scout` does the reading in its own context.
- Status files are the memory between sessions and tools: `docs/status/STAGE17.md`, the task files,
  `docs/status/PROOFS.md`, `docs/decisions/05f_*.md`. `docs/status/PROJECT_STATUS.md` is the one-page summary of the
  whole project for the owner, updated with every completed task and milestone (AGENTS.md).

## The owner in the loop (learning stays first)

- Own-words checks gate the build items that need them (listed in the task files). The agent asks one question, waits,
  scores 0–4 only the owner's own words, explains, and records the result.
- Decisions: the agent drafts with `/record-decision`; the owner accepts at the stage close (one decision list).
- The owner approves: plans, migration commits, any change to `tools/checks/`, CI, `infra/` or `.claude/`,
  anything that costs money, anything touching AWS accounts or production. Commits, pull requests and merges of finished
  tasks into `main`, and the release of a finished milestone to `prod`, run by themselves under the release rule in
  `AGENTS.md` (standing instruction of 2026-11-09), stopping at the first failed condition.

## Keeping the claude.ai project in step

- The claude.ai Project Knowledge stays the source of truth; `docs/knowledge/` is its exact snapshot.
- After each stage (or important decision): `/sync-knowledge` writes whole updated documents to
  `docs/knowledge-updates/` with a list of which project files they replace; the owner uploads them.
- If documents are changed in claude.ai, download them into `docs/knowledge/` and run
  `node tools/knowledge/build-index.ts`.

## Claude Max usage

- Plan-mode exploration and subagents use your plan's usage too; keep tasks small and sessions focused.
- Heavy reading belongs in `context-scout`; heavy test output belongs in `proof-runner`; the main session keeps
  only conclusions.
- Do the expensive verification (five-run concurrency proofs, full CI) once per task, at the end.
