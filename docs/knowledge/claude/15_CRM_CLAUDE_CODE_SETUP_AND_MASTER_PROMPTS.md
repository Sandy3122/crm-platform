# CRM — building with Claude Code: setup, operating model, master prompts and staff-UI rules

Status: updated 2026-10-17 (Stage 17; one-command setup `npm run setup:dev` and prompt 0 added). Owner goals: build the whole product with Claude Code (Claude Max) and other agentic tools (2026-10-16); a very clear, very professional staff UI on shadcn/ui and 21st.dev components (2026-10-17, PADR-070 proposed). Every file below lives in the code repository, which carries the complete context: a byte-exact snapshot of this Project Knowledge in `docs/knowledge/`, a generated decision locator and document map, `AGENTS.md` for every agent, `CLAUDE.md` for Claude Code, the task queues and the status files. The repository copy is what the agents load; this copy is the record.

Contents: Part A setup guide · Part B operating model (WORKFLOW) · Part C master prompts · Part D AGENTS.md · Part E CLAUDE.md · Part F Stage 17 task queue · Part G staff-UI design system · Part H UI component policy · Part I UI0 task queue

---

## Part A — Building this CRM with Claude Code — setup and guide

This repository is set up so the product can be built end to end with Claude Code (Claude Max) and other agentic
tools. All the context the agents need is inside the repository; nothing has to be copied in by hand.

## What is in the repository for agents

| Piece | Where | Purpose |
|---|---|---|
| Rules for every agent | `AGENTS.md` | Product, working rules, where the context is, non-negotiable architecture rules, commands, definition of done. Read by Codex, Cursor, Gemini CLI, Copilot's agent and others. |
| Claude Code instructions | `CLAUDE.md` | Imports `AGENTS.md`; adds the session loop, subagents, skills and guard rails. |
| Full Project Knowledge | `docs/knowledge/` | Byte-exact snapshot of all 25 claude.ai project documents (decisions PADR-001–069, blueprint, build plan, requirements, glossary, domain model, research, assessment, questions, stage history). |
| Navigation | `docs/architecture/PADR_LOCATOR.md`, `DOC_MAP.md` | Generated: every decision with exact line ranges, consolidated readings and later changes; every heading of every document with its line number. Agents read 1–3 KB instead of 1.4 MB. |
| Build operating model | `docs/build/WORKFLOW.md` | Roles, the one-task loop, planning, verification, parallel work, context management, the owner in the loop. |
| Task queue | `docs/build/TASKS-S17.md` (then `TASKS-M1.md` …) | Agent-sized tasks with dependencies, own-words gates, context pointers and acceptance criteria. |
| Status and evidence | `docs/status/STAGE17.md`, `PROOFS.md`; `docs/decisions/05f_*.md` | Shared memory between sessions and tools. |
| Path-scoped rules | `.claude/rules/*.md` | Load only when Claude touches migrations, data access, the work queue, tests or the API. |
| Guard rails | `.claude/settings.json`, `.claude/hooks/*.mjs` | Permissions (allow gate commands; ask before commits, pushes, migration commits, gate/CI/infra/`.claude` edits; deny `.env`, committed-migration edits, force-push). Hooks block dangerous edits and commands, check each edited file against the repository rules, and stop a turn from ending while changed code fails the type check or the rules. Node scripts: Windows, macOS, Linux. |
| Subagents | `.claude/agents/` | `context-scout`, `isolation-auditor`, `migration-reviewer`, `independent-reviewer`, `decision-recorder`, `proof-runner`, `ui-reviewer`. |
| Slash commands | `.claude/skills/` | `/next-task`, `/plan-milestone`, `/lookup`, `/own-words-check`, `/new-tenant-table`, `/new-work-kind`, `/add-ui-component`, `/ui-check`, `/run-proof`, `/record-decision`, `/gates`, `/stage-close`, `/sync-knowledge`. |
| MCP servers | `.mcp.json` | `shadcn` (search and install components) and `playwright` (open the app and take screenshots). The 21st MCP is added per developer with their own key. |
| Staff UI | `docs/ui/DESIGN_SYSTEM.md`, `docs/ui/COMPONENT_POLICY.md`, `docs/build/TASKS-UI0.md` | Look, layout, states, writing and privacy rules; shadcn first, 21st.dev vetted; the UI foundation tasks. |
| Master prompts | `docs/claude-code/MASTER_PROMPTS.md` | Master prompt, Stage 17 continuation, AWS proofs, M1–M14 (check → plan → approve → build), utility prompts, prompts for other tools. |

## After downloading — first run on your computer (about 30 minutes, once)

**1. Install the tools (once).**
- Node.js 24 LTS (https://nodejs.org), Git, Docker Desktop (https://www.docker.com/products/docker-desktop/).
- Claude Code (official instructions: https://code.claude.com/docs/en/setup):
  macOS, Linux, WSL `curl -fsSL https://claude.ai/install.sh | bash` · Windows PowerShell
  `irm https://claude.ai/install.ps1 | iex`. Check with `claude --version` and `claude doctor`.
- Windows: both native Windows (with Git for Windows) and WSL 2 work, because every hook and tool is a Node script.
  WSL 2 (Ubuntu) is recommended: Docker Desktop already uses it, it matches CI, and `npm` is faster there. Keep the
  folder inside the Linux home (`~/code/...`), not under `/mnt/c`, and not in a OneDrive or Dropbox folder.

**2. Unpack and install.** Unzip `crm-platform.zip` into a folder you will keep (it contains the full git history),
then in that folder:
```
git log --oneline -3        # shows the latest commits: the history came with the archive
npm ci                      # installs exact dependency versions (a few minutes)
```

**3. Start the database and set up.**
```
docker compose up -d        # PostgreSQL 18 (port 54318) and Keycloak (8080); first time downloads the images
docker compose ps           # wait until postgres shows "healthy"
npm run setup:dev           # creates .env.local, roles, dev databases, applies migrations, runs the isolation check
```
Every line should say `ok`. If one says `FAIL`, it tells you the fix (usually: Docker is not running yet). It is safe
to run again at any time; it never deletes data. No Docker? Install PostgreSQL 18 yourself and put its addresses in
`.env.local` (see `.env.local.example`).

**4. Start Claude Code in the folder.**
```
claude
```
Sign in with your Claude Max account, trust the folder, and approve the two project MCP servers (`shadcn`,
`playwright`). Check with `/mcp`.

**5. Paste prompt 0 ("First session on a new computer") from `MASTER_PROMPTS.md`.** It runs `/gates`, explains the
results and starts the first task. Expect two red gates on day one — both are real work, not setup problems
(`docs/status/STAGE17.md` → "Known red gates"): proof A5 fails 3 of 7 tests (task S17-01) and the dependency audit
reports a new advisory in a development tool (task S17-20, waiting for your decision 9). Everything else is green.

**6. Optional, for the UI track:** open a second terminal in the same folder, run `claude`, paste prompt 2b (UI0).
It starts with an own-words check. For 21st.dev: create a free account and API key at https://21st.dev/mcp, put it
in your environment as `API_KEY_21ST` (never in the repository), and add the 21st MCP for yourself:
`claude mcp add --transport http 21st https://21st.dev/api/mcp --header "x-api-key: $API_KEY_21ST"`.

**If something fails:** paste the error into Claude Code and say "fix the setup". Database in a bad state:
`docker compose down -v` (deletes only the local development databases) then `docker compose up -d` and
`npm run setup:dev`.

## Day-to-day

- Each working day: `docker compose up -d` (if Docker was restarted), `claude`, then `/next-task`.
- One task per session: `/next-task` → answer its own-words check if it has one → approve its plan → it builds,
  tests, reviews, records → approve the commit → `/clear`. Name sessions after tasks (`/rename S17-07`) and resume with `claude --continue`.
- Plan mode for anything non-trivial: Shift+Tab until "plan mode on", or `claude --permission-mode plan`.
- New milestone: paste its block from `MASTER_PROMPTS.md` (own-words check → `/plan-milestone` → your approval).
- Questions about the design: `/lookup PADR-049` or `/lookup "erasure ledger"`.
- End of stage or milestone: `/stage-close`, then `/sync-knowledge` and upload the files it lists to claude.ai.

## When GitHub is connected (Q-054)

Create a private repository, then use the "Connect GitHub and run CI" utility prompt. For an organisation account,
gitleaks needs a free licence key in the repository secret `GITLEAKS_LICENSE`. Make the "release gates" job a
required check on `main`. Then work on branches (`task/<id>`) and merge through pull requests.

## Using other agentic tools

They read `AGENTS.md` and the same task files. Claude Code's hooks and subagents do not apply to them, so the CI gates
are the enforcement; claim tasks in the task file and never work on a task or migration another agent holds.
Prompts in `MASTER_PROMPTS.md` §6.

Official references (read 2026-10-16 and 2026-10-17): setup https://code.claude.com/docs/en/setup · memory, rules and AGENTS.md
https://code.claude.com/docs/en/memory · skills https://code.claude.com/docs/en/skills · subagents
https://code.claude.com/docs/en/sub-agents · hooks https://code.claude.com/docs/en/hooks-guide · settings
https://code.claude.com/docs/en/settings · best practices https://code.claude.com/docs/en/best-practices · AGENTS.md
https://agents.md/


---

## Part B — Building this product with Claude Code (and other agents)

The product is built by AI agents, mainly Claude Code on a Claude Max plan, with the owner as product owner,
approver and learner. This file is the operating model. Rules live in `AGENTS.md`; this says how work flows.

## Roles

| Who | Does | Never does |
|---|---|---|
| Owner | Picks what is next, answers business questions, approves plans, decisions, commits and gate changes, answers own-words checks, uploads Project Knowledge updates | Writes real patient data into any tool; skips a red gate |
| Main Claude Code session | Architect and implementer for one task at a time: context, plan, code, tests, gates, records | Changes an accepted decision silently; weakens a gate without approval; marks unproven work done |
| Subagents (`.claude/agents/`) | `context-scout` finds context; `isolation-auditor`, `migration-reviewer`, `independent-reviewer` review; `decision-recorder` drafts decisions; `proof-runner` runs proofs | Edit product code (reviewers only report) |
| Other agentic tools (Codex, Cursor, Gemini CLI, Copilot agent…) | Same rules through `AGENTS.md`; useful for second opinions or parallel independent tasks | Work on a task or file another agent has claimed |

## The task loop (one task per session)

1. Open a terminal in the repository, `claude`, then `/next-task`. Name the session after the task: `/rename S17-03`.
2. The loop in `/next-task`: gates green → claim → `context-scout` brief → own-words gate if the task has one →
   plan (plan mode: Shift+Tab until "plan mode on", or start with `claude --permission-mode plan`) → owner approves →
   implement with tests → `npm run ci` → reviewers → record evidence → commit (owner approves).
3. `/clear` before the next task. A clean context per task beats a long session; after two failed corrections on
   the same problem, `/clear` and restart the task with a sharper prompt.
4. Resume an interrupted task with `claude --continue` (or `--resume` to pick a session).

Deterministic guard rails run whatever the agent decides: permissions and hooks in `.claude/settings.json` block
dangerous edits and commands, check every edited file against the repository rules, and stop a turn from ending while
changed code fails the type check or the rules (Stop hook). CI repeats every gate on GitHub.

## Planning work

- Stages and milestones are planned into task files: `docs/build/TASKS-<id>.md`, written by `/plan-milestone <id>`
  and approved by the owner before code. Each task is small enough for one focused session and has acceptance
  criteria that a test or command proves.
- The current task file is named in `docs/status/STAGE17.md` (later: the milestone's status section).
- Order inside a milestone follows `docs/knowledge/claude/14_CRM_LAUNCH_BUILD_PLAN.md`; feature milestones start only
  when every list (a) proof passes.

## Verification is the agent's job, evidence is the output

- Every task ends with `npm run ci` green and the evidence written into the task file (commands and summary lines).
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
  `docs/status/PROOFS.md`, `docs/decisions/05f_*.md`.

## The owner in the loop (learning stays first)

- Own-words checks gate the build items that need them (listed in the task files). The agent asks one question, waits,
  scores 0–4 only the owner's own words, explains, and records the result.
- Decisions: the agent drafts with `/record-decision`; the owner accepts at the stage close (one decision list).
- The owner approves: plans, commits, migration commits, any change to `tools/checks/`, CI, `infra/` or `.claude/`,
  anything that costs money, anything touching AWS accounts or production.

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


---

## Part C — Master prompts for Claude Code (and other agentic tools)

How the build runs (full model: `docs/build/WORKFLOW.md`):
- Open a terminal in the repository root and run `claude`. `CLAUDE.md` (which imports `AGENTS.md`), the path-scoped
  rules, hooks, subagents and skills load automatically. The full Project Knowledge is already in `docs/knowledge/`.
- Work is a queue of agent-sized tasks with acceptance criteria in `docs/build/TASKS-<id>.md`. The day-to-day command
  is `/next-task`: one task per session, `/clear` between tasks, `/rename <task id>` to find it again.
- Stages and milestones begin with a planning prompt (below) that writes and gets approval for their task file
  (`/plan-milestone`), and end with `/stage-close`. Project Knowledge updates go back to claude.ai with
  `/sync-knowledge`.
- Prompt 1 sets the mentor stance for a session; the rules are already in `AGENTS.md`, so paste it when you start a
  stage or milestone, not before every task.

Slash commands: `/next-task`, `/plan-milestone <id>`, `/lookup <PADR|topic>`, `/own-words-check <topic>`,
`/new-tenant-table`, `/new-work-kind`, `/add-ui-component`, `/ui-check`, `/run-proof <id>`, `/record-decision <title>`,
`/gates`, `/stage-close <id>`, `/sync-knowledge`. Subagents: `context-scout`, `isolation-auditor`, `migration-reviewer`,
`independent-reviewer`, `decision-recorder`, `proof-runner`, `ui-reviewer`. MCP servers: `shadcn`, `playwright`
(project), 21st (per developer).

---

## 0. First session on a new computer (paste once, after `npm run setup:dev`)

```text
This is my first Claude Code session for this repository on this computer. I explicitly request code for the
Stage 17 foundation and proofs.

1. Check the setup: Node.js version, `docker compose ps`, and `npm run setup:dev` (safe to repeat). Fix any setup
   problem you find, explaining each fix in one line.
2. Run /gates. Compare the result with "Known red gates" in docs/status/STAGE17.md. Tell me in plain words what is
   green, what is red, and whether any red is NEW (not on that list). A new red comes first.
3. Explain in five lines how a normal working day goes in this repository (/next-task, plan approval, commit approval,
   /clear), and which decisions on the owner-decision list in docs/status/STAGE17.md are waiting for me.
4. Then continue with prompt 2 (Stage 17): start S17-01 with /next-task S17-01.
Keep to AGENTS.md: one question at a time, synthetic data only, never weaken a gate or a proof criterion.
```

## 1. Master prompt (paste at the start of a session)

```text
Act as my senior product architect, SaaS architect, database architect, security architect, integration architect,
AI architect, scalability architect and technical mentor for this CRM project, working inside this repository.

Ground rules:
- Treat the claude.ai Project Knowledge as the source of truth; its exact snapshot is in docs/knowledge/. Use
  docs/architecture/PADR_LOCATOR.md, docs/architecture/DOC_MAP.md and the context-scout subagent to read only the
  sections a task needs. Start from docs/status/STAGE17.md and the active task file in docs/build/.
- Do not blindly agree with me. When an idea is incorrect, risky, over-engineered, insecure, hard to maintain or
  unlikely to scale, say why and give better alternatives with trade-offs.
- Teach progressively. Before the build items that need it, run one own-words check (/own-words-check): one
  multiple-choice question with a one-line reason, wait for my answer, then score it, name misconceptions and decide
  what I should learn next. Score only answers in my own words.
- Distinguish core platform capabilities, tenant configuration, domain logic, reusable platform capabilities and
  vertical modules. Do not make everything dynamic.
- Prefer the simplest design that can evolve to large scale; add scale features only on measured triggers.
- Research current or changing facts from authoritative sources; never present assumptions as facts.
- Record significant decisions with /record-decision (Decision, Problem/Context, Alternatives, Reason, Trade-offs,
  Risks, Operational Impact, Security/Scalability Impact, Future Migration Path, Sources). Never change an accepted
  decision silently.
- Legal matters belong to my team; no legal gates. Still raise security, tenant isolation, patient safety, data loss
  and silent-failure risks.
- Keep real patient data out of every development and test environment.
- Work one task at a time from the active task file (/next-task): context, own-words gate if listed, plan for my
  approval, code with tests, `npm run ci`, subagent review, evidence in the task file, commit with my approval.
- Do not mark development READY while any list (a) proof fails or a critical gap is open.
- End the stage with /stage-close: readiness, gaps, decisions, documents to update, ONE owner-decision list and the
  exact prompt for the next stage.

Your objective is not to make me feel confident; it is to make sure I understand the architecture and that the
system is technically defensible.
```

---

## 2. Stage 17 — continue Foundation and Proofs (next session)

```text
Continue Stage 17 — Foundation and Proofs (build mode). I explicitly request code for the foundation and proofs.

Read docs/status/STAGE17.md and docs/build/TASKS-S17.md. Run /gates first and report anything red.
Then work through the task file with /next-task, one task at a time, in order (S17-01 run A5 and commit the
migration; S17-02 Observability check; S17-03/04 telemetry and A11; S17-05 liveness check; S17-06 to S17-09 HTTP
layer, A1 API part, idempotency, identity and A2; S17-10 locale packs; S17-11 shared components; S17-12 to S17-17
proofs A8, A4, A6, A7, A9, A10; S17-18 GitHub when I have created the repository; S17-19 stage close).
For each task: context-scout brief, the own-words gate when the task has one (ask, then wait for my answer), a plan
for my approval, code with tests, npm run ci, the reviewers, evidence in the task file, commit with my approval, and
a three-line summary. Record proofs in docs/status/PROOFS.md only with test evidence and independent-reviewer's
agreement. Ask me one question at a time. Keep real patient data out of every environment.
Finish with /stage-close 17: readiness evaluation, gaps, decisions recorded, documents to update (prepared with
/sync-knowledge), ONE owner-decision list, and the next prompt. Development stays NOT READY while any list (a) proof
fails or a critical gap is open.
```

Single-task form (any later session): `/next-task` — or `/next-task S17-07` for a specific task.

## 2b. UI0 — staff UI foundation (parallel track; separate session)

```text
Start UI0 — the staff UI foundation (PADR-070). I explicitly request code for it. The UI must be very clear and very
professional, built on shadcn/ui with vetted 21st.dev components.

Read CLAUDE.md, docs/ui/DESIGN_SYSTEM.md, docs/ui/COMPONENT_POLICY.md and docs/build/TASKS-UI0.md. Work through the
task file with /next-task, one task at a time. UI0-01 is an own-words check: ask it and wait for my answer. UI0-02 is a
spike between Base UI and React Aria: run it, record the result with /record-decision, and wait for my approval.
UI0-06 shows me three real screens (Today, Inbox, Patient record) with synthetic data, in light, dark and
right-to-left, desktop and phone: wait for my approval of the direction before UI0-07.
For every component: /add-ui-component (reuse → shadcn → vetted 21st.dev; licence, dependencies, no network calls,
accessibility, RTL, tokens; recorded in apps/web/COMPONENTS.md). For every UI task: npm run ci, /ui-check, and the
ui-reviewer subagent; look at the screenshots yourself. Never put real patient data in fixtures, screenshots or
prompts, including the 21st MCP. Do not touch backend code; UI0-09 waits for S17-07 and S17-09.
Finish with UI0-11: reviews, PADR-070 updated with the base choice, and ONE owner-decision list.
```

---

## 3. Stage 17b — AWS proofs (list b), once the accounts exist

```text
Start Stage 17b — AWS proofs (list b). The AWS accounts now exist: production, non-production and backup under AWS
Organizations, with Hyderabad (ap-south-2) enabled.

Read CLAUDE.md, docs/knowledge/claude/14_CRM_LAUNCH_BUILD_PLAN.md section 2(b), PADR-055, 057, 058, 059, 060 and
docs/knowledge/claude/12_CRM_AI_REGION_GUARD.md. Work in the NON-PRODUCTION account only unless a step says
otherwise, with synthetic data only.

1. Write Terraform for the non-production environment (PADR-055 C, D): RDS PostgreSQL 18 Multi-AZ in ap-south-1 with
   the allowed extensions, customer-managed KMS keys for copied backups, the backup account vault with Vault Lock in
   governance mode, CloudWatch, no RDS Proxy. Show me the plan before applying anything.
2. Run B1 (RDS role checks and A1 on RDS), B2 (scripts under the RDS locale), B3 (AWS Backup and Vault Lock),
   B4 (cross-Region restorable-time lag), B5 (AI region guard: guard_check.py live, then --cloudtrail), B6 (zone
   failover), B7 (Hyderabad drill at realistic size), B8 (load test at 3x peak — ask me for the clinic's peak numbers,
   Q-051), B9 (deploy test), B10 (backup-account restore), B11 (single-tenant restore), B12 (log-group privacy scan),
   B13 (alert path).
3. Record each result with evidence in docs/status/PROOFS.md and the measured RPO/RTO for PADR-058 A.
Before B8, run /own-words-check Load testing. Before B6/B7, /own-words-check Disaster recovery.
Ask before any action that costs money beyond the non-production budget or touches the production account.
Finish with /stage-close 17b.
```

---

## 4. Feature milestones (after every list (a) proof passes)

Every screen in these milestones follows `docs/ui/DESIGN_SYSTEM.md` and the patterns built in UI0; components come in
through `/add-ui-component`; UI tasks end with `/ui-check` and `ui-reviewer`. Feature milestones need UI0 done for
their screens (the API side does not wait).

Each milestone runs in two steps:
1. **Plan session**: paste the milestone's block below. It runs the own-words check, then `/plan-milestone <M>` writes
   `docs/build/TASKS-<M>.md` (agent-sized tasks with acceptance criteria) for your approval. No code yet.
2. **Build sessions**: `/next-task` until the task file is done; the last task verifies the exit criteria and runs
   `/stage-close <M>`.

### M1 — Core records

```text
Start milestone M1 — Core records. Development readiness is READY for feature work (all list (a) proofs pass).
Read CLAUDE.md, docs/knowledge/claude/14_CRM_LAUNCH_BUILD_PLAN.md section 4 "M1", and PADR-014 (A–E), 028, 029, 042,
004, 017, 026, 036, 037, 038, 013 and 05e section 2.3 in docs/knowledge/claude/.
Begin with /own-words-check Domain modeling (Contact vs Inquiry vs Deal, shared contact points, merge and erasure), and wait for my answer.
Then run /plan-milestone M1: write docs/build/TASKS-M1.md from the scope below and stop for my approval
before any code. Build sessions then use /next-task.
Scope: Contact with E.164 contact points through the locale component, shared contact points, consent and
opt-out, relationships (guardian_of, authorized_representative_of with authorization, verification, scope and
revocation; age of majority from the locale), staff-confirmed merge, erasure with the ledger and keyed fingerprint,
retention holds with reasons and review dates; Company; Inquiry with tenant stages mapped to open/won/lost and
first-touch attribution with provenance; Referrer credit; Conversation shell; Deal with Deal Parties; Task; custom
fields with the typed index table, range filters, sorting and per-tenant unique values; saved views evaluated with
the viewer's permissions. Use /new-tenant-table for every table.
Exit: API and UI demo per record; contract tests (merged → 301/409, erased → 410); A1 covers every new table;
erasure clears records, typed index, audit values and import archive; two test tenants (UAE and India packs) show
correct phones and dates. The last task verifies the exit criteria and runs /stage-close M1.
```

### M2 — Scheduling and calendar

```text
Start milestone M2 — Scheduling and calendar. Read CLAUDE.md, claude/14 section 4 "M2", PADR-061 (with the
resource-occupancy amendment in 05e §11.1), 027, 014 C, 013 (amended), 033, 007, 040.
Begin with /own-words-check Concurrency (why an exclusion constraint instead of an application overlap check;
what reservations do to it), and wait for my answer.
Then run /plan-milestone M2: write docs/build/TASKS-M2.md from the scope below and stop for my approval
before any code. Build sessions then use /next-task.
Scope: build availability (Location hours, closures, resource hours per Location, breaks, time off, service catalogue,
booking rules), the resource-occupancy table with the btree_gist exclusion constraint for bookings and reservations,
reservations (10 min default) expired by a pool (b) item, create/reschedule/cancel/confirm/attended/no_show actions
with Idempotency-Keys, the calendar UI, quick booking, group bookings, overbooking with permission and reason, the
service relationship projection with treating-doctor scope and audited break-glass.
Exit: proof A8 on product code; demo on a Scheduling-owned Location and on a Unite Location (same buttons → 422
field_owned_by_external_system); a doctor sees only treating-relationship patients plus audited break-glass.
The last task verifies the exit criteria and runs /stage-close M2.
```

### M3 — Unite adapter, simulator first

```text
Start milestone M3 — Unite adapter (simulator first). Read CLAUDE.md, claude/14 section 4 "M3" and section 11,
PADR-046, 047, 006, 027, 037, 005, 015, 018, 022, 063 and 05e §2.8 and §13 (Finance is consume-once — do not build the
Finance re-read; never call the live Finance endpoint).
Begin with /own-words-check Integration failure modes (a disappearing appointment; a lost create response), and wait for my answer.
Then run /plan-milestone M3: write docs/build/TASKS-M3.md from the scope below and stop for my approval
before any code. Build sessions then use /next-task.
Scope: build the Unite simulator first (every A9 scenario, both versions of the contradicted vendor behaviours), then the
adapter: connections mapped to Locations, credentials in the secret store, token refresh, windowed polling with
jitter and pacing, fingerprints, missing_in_external and the confirmation sweep, mass-absence guard, rebook linking,
grace hold, status and VisitType mapping, zone parsing, contract checks, PatientSearch by PIN within its clinic,
operation records with fresh read and the three-outcome rule, the first-sync baseline (PADR-063), the staff queues and
the per-Location absence-of-success alert.
Exit: proof A9 on product code; a simulated clinic day end to end. The five live Unite proofs (Q-046 B) are a go-live
prerequisite run from the production deployment, not here. The last task verifies the exit criteria and runs /stage-close M3.
```

### M4 — Inbound pipeline and WhatsApp

```text
Start milestone M4 — Inbound pipeline and WhatsApp. Read CLAUDE.md, claude/14 section 4 "M4", PADR-045, 048
(amended), 035 (amended), 014, 028, 031, 052, 020, 062. Verify Meta's current WhatsApp Cloud API, template
categorization and pricing pages before relying on them, and cite them.
Begin with /own-words-check Webhooks (signature first; why 200 then process asynchronously; dedupe by source ID), and wait for my answer.
Then run /plan-milestone M4: write docs/build/TASKS-M4.md from the scope below and stop for my approval
before any code. Build sessions then use /next-task.
Scope: one endpoint per vendor app with signature verification before storage, the global routing table, the tenant
inbox, parking with identifiers only, dedupe; WhatsApp through the direct Cloud API as Tech Provider; storage region
per number from the tenant's country; the template registry with effective category; the 24-hour window; delivery
status; connection and template health; opt-in and opt-out; the shared inbox with assignment; identity resolution
and shared-number holds; click-to-WhatsApp referral; message categories and contact-time preferences; the suspension
holding reply.
Exit: the WhatsApp half of proof A10; demo on a Meta test number (no real patient numbers). The last task verifies the exit criteria and runs /stage-close M4.
```

### M5 — Meta lead ads and hosted forms

```text
Start milestone M5 — Meta lead ads and hosted forms. Read CLAUDE.md, claude/14 section 4 "M5", PADR-045, 037, 052,
044, 013. Verify Meta's current leadgen webhook and Leads Access Manager documentation.
Begin with /own-words-check Integration (a dropped leadgen webhook and the 48 h sweep), and wait for my answer.
Then run /plan-milestone M5: write docs/build/TASKS-M5.md from the scope below and stop for my approval
before any code. Build sessions then use /next-task.
Scope: build Page connection by an admin with lead access, the leadgen webhook and fetch, the hourly 48 h sweep, mapping per
(connection, form_id, field), the consent checkbox as opt-in evidence, ad/ad set/campaign/form/organic attribution,
the hosted form endpoint, server-side forms through service clients.
Exit: the Meta half of proof A10; a test lead becomes Contact + Inquiry with attribution; a dropped webhook is swept
back; unmapped answers listed. The last task verifies the exit criteria and runs /stage-close M5.
```

### M6 — Workflows and templates

```text
Start milestone M6 — Workflows and templates. Read CLAUDE.md, claude/14 section 4 "M6", sections 5 and 6, PADR-051
(with the 05e §12.1 safety additions), 009, 022, 035, 048, 040, 046, 062, 064, 065.
Begin with /own-words-check Workflow automation (a loop through an outside system; what each loop layer cannot see), and wait for my answer.
Then run /plan-milestone M6: write docs/build/TASKS-M6.md from the scope below and stop for my approval
before any code. Build sessions then use /next-task.
Scope: build the engine as decided: versions and run pinning, the trigger and action catalogue with its CI check, anchored
waits, guards, drop_after, execution keys, the loop layers, the circuit breaker, the new-tenant cap and the
per-conversation cap, run history and run facts; the builder UI; workflow permissions with the publish-time escalation
rule; the automation allowance; the notification types and cutover controls (PADR-062); confirm-by-reply (PADR-065);
the starter templates seeded as drafts.
Exit: proof A4 on product code; the section 6 templates end to end on the simulator with TestClock; with the allowance
exhausted, reminders still go and non-transactional steps wait. The last task verifies the exit criteria and runs /stage-close M6.
```

### M7 — Reporting and dashboards

```text
Start milestone M7 — Reporting and dashboards. Read CLAUDE.md, claude/14 section 4 "M7", PADR-052 (amended), 034,
018, 038, 036, 040.
Begin with /own-words-check Analytics (why rollups read published views, and what "data as of" must mean before a
replica exists), and wait for my answer.
Then run /plan-milestone M7: write docs/build/TASKS-M7.md from the scope below and stop for my approval
before any code. Build sessions then use /next-task.
Scope: build in the claude/14 dashboard order: operational queues; funnel by source (cohort and activity views); the referral
count report with monthly lock; activity by origin and workflow analytics; ad-level attribution; revenue step and
lifetime value built but hidden until the finance link is verified; custom-field breakdowns on demand; portfolio view.
Exit: proof A6 on product code; every dashboard shows "data as of"; revenue omitted without revenue.view on every path.
The last task verifies the exit criteria and runs /stage-close M7.
```

### M8 — Search

```text
Start milestone M8 — Search. Read CLAUDE.md, claude/14 section 4 "M8", PADR-053 (amended), 036, 029, 042, 022.
Begin with /own-words-check Search (a receptionist searching a word that exists only in a health-tier field), and wait for my answer.
Then run /plan-milestone M8: write docs/build/TASKS-M8.md from the scope below and stop for my approval
before any code. Build sessions then use /next-task.
Scope: build POST /v1/search, script and language packs (Arabic names in English letters, Indian names in English letters,
Arabic and Indic scripts within script), trigrams, phone exact and suffix, PIN within its clinic, the searchable flag on
custom fields, the audited held-records search, the erasure review list, autocomplete from readable tiers, per-user
rate. No history, no result cache, no search text in URLs or logs.
Exit: proof A7 on product code; local p95 ≤ 300 ms. The last task verifies the exit criteria and runs /stage-close M8.
```

### M9 — Tenant admin and settings

```text
Start milestone M9 — Tenant admin and settings. Read CLAUDE.md, claude/14 section 4 "M9" and section 8, PADR-015,
017, 037, 048, 007, 040, 023, 042, 044, 050, 039, 004, 021.
Begin with /own-words-check RBAC (escalation through create-and-assign; why the Location scope sits on the assignment), and wait for my answer.
Then run /plan-milestone M9: write docs/build/TASKS-M9.md from the scope below and stop for my approval
before any code. Build sessions then use /next-task.
Scope: build every admin screen and API in the M9 scope, including roles and assignments per Location, field visibility,
operator access requests (read-only, 2 h default, 8 h max), the optional allowed-access-location setting, holds and
erasure review, service clients, webhook endpoints, subdomains and custom domains as selectors, tenant-to-tenant
configuration copy and field promotion.
Exit: a new test tenant configured end to end by its own admin, following claude/14 section 8.
The last task verifies the exit criteria and runs /stage-close M9.
```

### M10 — Signup, plans, usage, lifecycle

```text
Start milestone M10 — Signup, plans, usage, lifecycle. Read CLAUDE.md, claude/14 section 4 "M10", PADR-060, 021, 022,
031, 030, 045, 048, 066. Ask me for Q-052 (payment provider per market) before building the billing adapter.
Begin with /own-words-check SaaS lifecycle (a suspended clinic's patients during the 30 days), and wait for my answer.
Then run /plan-milestone M10: write docs/build/TASKS-M10.md from the scope below and stop for my approval
before any code. Build sessions then use /next-task.
Scope: build self-serve signup (tenant country recorded, hosting country shown, self-serve country list), plans as data with
the Stage 13 values, 3/6/12-month bundles, the monthly allowance, the usage page with 80/95% warnings and grace,
Tech Provider onboarding with the tenant's own Meta payment method, suspension with patient protection, maintenance,
export, automated restore, move and offboarding with the human gate, and billing through the payment-provider adapter.
Exit: plan-limit tests on TestClock; the suspension test; a signup-to-first-message demo. The last task verifies the exit criteria and runs /stage-close M10.
```

### M11 — Public API docs, partner feed, sandbox

```text
Start milestone M11 — Public API docs, partner feed, sandbox. Read CLAUDE.md, claude/14 section 4 "M11", PADR-013,
043, 044, 050, 022. Verify the current Standard Webhooks specification and the RFCs in R-011 before writing the guide.
Begin with /own-words-check API architecture (additive-only v1; a partner that misses webhooks), and wait for my answer.
Then run /plan-milestone M11: write docs/build/TASKS-M11.md from the scope below and stop for my approval
before any code. Build sessions then use /next-task.
Scope: build the published OpenAPI with the breaking-change check, the style guide, docs with webhook receiver guidance,
the changelog and deprecation notices, the partner sandbox tenant, and outbound webhook delivery per PADR-050
(15 s timeout, per-endpoint limits, about 3 days of retries, endpoint health, replay, SSRF egress filter).
Exit: the Stage 06 testing additions green; a partner-style client syncs through the feed and verifies signed webhooks
with the test vectors; the PADR-050 part of proof A3 (endpoint marked failing after the timeout).
The last task verifies the exit criteria and runs /stage-close M11.
```

### M12 — Import tooling

```text
Start milestone M12 — Import tooling. Read CLAUDE.md, claude/14 section 4 "M12" and section 7, PADR-032, 014 D, 037,
022, 029, 042, 049, 067. Use only a synthetic file with the Ledsak column headers; the real export goes straight into
the production tenant and never through a development machine.
Begin with /own-words-check Data migration (shared phones; erased people in a later import), and wait for my answer.
Then run /plan-milestone M12: write docs/build/TASKS-M12.md from the scope below and stop for my approval
before any code. Build sessions then use /next-task.
Scope: build bulk jobs in pool (d), dry-run mode with counts, strong-match dedupe, the review queue with owner and aging
alert, source mapping with provenance, the referrer-string screen, assignee mapping, custom-field checks, the import
archive, the ledger and fingerprint checks, batch rollback before go-live, upload files deleted after 7 days, and the
Ledsak reader.
Exit: a synthetic Ledsak-shaped file yields the section 7.6 counts; a re-run creates nothing; shared phones never
auto-merge. The last task verifies the exit criteria and runs /stage-close M12.
```

### M13 — AI features, built and off

```text
Start milestone M13 — AI features, built and off. Read CLAUDE.md, claude/14 section 4 "M13", PADR-054 (amended), 056,
057 D, 022, 035, 040, 043, 061 and docs/knowledge/claude/12_CRM_AI_REGION_GUARD.md. Verify the models currently offered
under the Bedrock `in.` profiles before naming any model.
Begin with /own-words-check AI architecture (a fully hijacked patient assistant; what the bound assistant actor limits), and wait for my answer.
Then run /plan-milestone M13: write docs/build/TASKS-M13.md from the scope below and stop for my approval
before any code. Build sessions then use /next-task.
Scope: build the AI gateway with the allow-list as code, metering, interaction records without content; staff assist; the
patient assistant bound to one Contact with fixed actions (propose → validate → confirm → execute), slots from the
Location's system of record with a reservation, the output validator, hand-off with the clinic's number and the
Location country's emergency number, never clinical advice or triage; knowledge-set screens; disclosure in the tenant's
languages; AI permissions, allowance and rate. Everything off by default. Pool (e) at 0 copies.
Exit: the AI proof suite green in CI against a stub model; B5 (region guard live) before any real provider; switching
AI on stays behind the PADR-054 gates and my sign-off. The last task verifies the exit criteria and runs /stage-close M13.
```

### M14 — Operations readiness and go-live

```text
Start milestone M14 — Operations readiness. Read CLAUDE.md, claude/14 section 4 "M14" and section 2(b) and 2(c),
PADR-059 (amended), 058, 055, 057 and 05e §2.7.
Begin with /own-words-check Observability operations (what pages a person at night, and what only opens a ticket), and wait for my answer.
Then run /plan-milestone M14: write docs/build/TASKS-M14.md from the scope below and stop for my approval
before any code. Build sessions then use /next-task.
Scope: build the CloudWatch dashboards, alarms and SLOs, the page list and ticket list, runbooks 1–9 plus deploy, rollback,
region recovery and Keycloak upgrade, the rota with business-hours response, production Terraform, the budget with
verified prices, and the drill calendar.
Exit: every list (b) item passed and recorded; the other go-live prerequisites in claude/14 section 2(c) listed with
status. The last task verifies the exit criteria and runs /stage-close M14 and a go-live readiness evaluation.
```

---

## 5. Utility prompts

Connect GitHub and run CI:
```text
The GitHub repository now exists: <owner>/<repo> (private). Add it as the origin, push main with its history, and
watch the first GitHub Actions run. Fix anything that fails only in CI (service containers, Node 24/26 matrix,
gitleaks licence for organisation accounts, CodeQL). Record the first green run in docs/status/STAGE17.md. Then set
branch protection on main so the "release gates" job is required (tell me the exact settings to click if you cannot).
```

Independent review of a stage:
```text
Use the independent-reviewer subagent to review Stage <n>: every proof claimed PASS, every decision recorded, and the
readiness verdict. It has not seen the work; give it only the files and the criteria. Report its findings unedited,
then tell me which ones you agree with and why.
```

Prepare Project Knowledge updates:
```text
Run /sync-knowledge. Then tell me exactly which files to upload to the claude.ai project, which existing documents
they replace, and a one-line summary of what changed in each.
```

A red gate:
```text
A release gate is red: <paste the failing step>. Find the cause before changing anything. If the fix weakens a gate
(tools/checks, the CI workflow, a proof's criteria), stop and ask me first. Otherwise fix it, re-run /gates, and
explain the cause in two lines.
```

Onboard a new developer:
```text
I am new to this repository. Using CLAUDE.md and docs/, explain in under a page: what the product is, the tenant
isolation model, the work queue, how to run the gates, and what I must never do. Then give me three own-words checks
(/own-words-check) on tenant isolation, one at a time.
```

---

## 6. Using other agentic tools on this repository

Codex, Cursor, Gemini CLI, GitHub Copilot's coding agent, Windsurf, Junie and other tools read `AGENTS.md` (the same
rules Claude Code follows). Hooks and subagents are Claude Code features, so with other tools the CI gates on GitHub
are the enforcement. Good uses: a second implementation opinion, an independent review in a fresh context, parallel
work on an independent task.

Independent review by another tool:
```text
Read AGENTS.md. Review the changes on this branch against the task <task id> in docs/build/ and the decisions it lists
(use docs/architecture/PADR_LOCATOR.md to find them). Report only gaps that affect correctness, tenant isolation,
privacy or the acceptance criteria, with file and line. Do not edit files.
```

Parallel independent task in another tool:
```text
Read AGENTS.md and docs/build/WORKFLOW.md. Claim task <task id> in its task file (status: in progress (<tool name>)),
work only on that task on branch task/<task id>, follow its acceptance criteria, run `npm run ci` until green, write
the evidence under the task, and stop. Do not touch migrations/current.sql unless the task is a migration task.
```


---

## Part D — AGENTS.md as committed

````markdown
# AGENTS.md — CRM platform

Instructions for every AI coding agent working in this repository (Claude Code, Codex, Cursor, Gemini CLI, Copilot
coding agent and others). Claude Code reads this through `CLAUDE.md`, which adds Claude-specific tooling.

## The product

Multi-tenant, configurable, API-first CRM. First vertical: dental and healthcare. First customer: a 3-location
dental group in Dubai (Unite EMR, WhatsApp) — configuration, never code. Main market: India and other countries.
One production deployment for every tenant on AWS Mumbai (ap-south-1), recovery in Hyderabad (ap-south-2).
One TypeScript/Node.js modular monolith (API + worker pools), PostgreSQL 18 with row-level security, Keycloak,
React web client. Team: 1–2 developers working with AI agents.

## How every agent works here

- Be the project's senior architect and mentor, not an order-taker. Challenge ideas that are wrong, risky,
  over-engineered, insecure or will not scale; give alternatives with trade-offs.
- The owner is learning the architecture while building it. Before the build items listed in the task files, ask
  ONE own-words check (multiple choice, one-line reason), wait, score 0–4, explain. Score only the owner's own words.
- Never change an accepted decision silently. Record decisions and amendments in `docs/decisions/05f_*.md` in the
  required structure (Decision, Problem/Context, Alternatives, Reason, Trade-offs, Risks, Operational Impact,
  Security/Scalability Impact, Future Migration Path, Sources) and put them on the owner-decision list. Next number:
  **PADR-071**.
- Legal and regulatory matters belong to the owner's team: no legal gates. Still raise security, tenant isolation,
  patient safety, data loss and silent-failure risks.
- Verify current facts (library versions, vendor behaviour, prices, AWS features) from authoritative sources; never
  present an assumption as a fact.
- Separate the five layers: core platform capability, tenant configuration, domain logic, reusable platform
  capability, vertical module. Do not make everything dynamic.
- Work one task at a time from the active task file (`docs/build/`), smallest safe step first, tests with the code.
- Ask the owner only business questions and facts only the owner has; recommend an answer for every design choice.

## Where the context is (read only what the task needs)

| Need | Go to |
|---|---|
| What to do next | `docs/status/STAGE17.md` and the active task file in `docs/build/` |
| Proof results | `docs/status/PROOFS.md` |
| A decision by number | `docs/architecture/PADR_LOCATOR.md` → open the exact line range it gives |
| A topic in any document | `docs/architecture/DOC_MAP.md` (every heading with its line number) |
| The current design in readable form | `docs/knowledge/09_CRM_ARCHITECTURE_BLUEPRINT.md` (via DOC_MAP) |
| Proofs, shared components, milestones | `docs/knowledge/claude/14_CRM_LAUNCH_BUILD_PLAN.md` |
| Decision status and precedence | `docs/knowledge/claude/05_CRM_DECISIONS_INDEX.md` (05f > 05e > Part 2 > 05a–05d) |
| Requirements, glossary, domain model | `docs/knowledge/02_*`, `03_*`, `04_*` (via DOC_MAP) |
| Open questions owned by the owner | `docs/knowledge/claude/08b_*` |
| How the agentic build runs | `docs/build/WORKFLOW.md`; prompts in `docs/claude-code/MASTER_PROMPTS.md` |
| Staff UI rules, look and components | `docs/ui/DESIGN_SYSTEM.md`, `docs/ui/COMPONENT_POLICY.md`; tasks `docs/build/TASKS-UI0.md` |

`docs/knowledge/` is a byte-exact snapshot of the claude.ai Project Knowledge (the source of truth). Never read a
100 KB file whole: use the locator or the map, then read the section. Never edit the snapshot to change a decision.

## Non-negotiable rules

Tenant isolation (PADR-003, 019, 020):
- Every table with `tenant_id`: ENABLE + FORCE row level security and exactly the standard policy
  `tenant_id = platform.current_tenant_id()`; `tenant_id` NOT NULL with the context default; unique constraints
  include `tenant_id`. Other policies only from the approved list in `tools/checks/db-catalog.ts`.
- All SQL through `src/platform/db` (`withTenant`, `withPlatform`, `withDispatcher`, `withProvisioner`). Never import
  `pg` or `kysely` elsewhere; never set `app.tenant_id` outside that helper; no nested transactions.
- No application role has BYPASSRLS, owns objects or alters tables. Another tenant's record answers like an unknown
  one (404). The tenant comes from the session, token or work item — never from the requested record.
- Caches, files, logs and search go through their one helper each.

One path per concern: one tenant-transaction helper, one permission and field-visibility enforcement point, one work
queue, one AI gateway, one plan-limit check, one locale component, one search layer, one cache-key helper, one logger.

Asynchronous work (PADR-005, 049): enqueue in the business transaction; every work kind declares pool, priority,
ordering key, expiry, pause behaviour, retry, lease, timeout and dead-letter owner; completion fenced by attempt;
restore, migration, import and parameter_change never emit business events.

Data, privacy, time, countries:
- Synthetic data only outside production. No real patient data in tests, fixtures, logs, prompts or chat.
- No personal data in logs, metrics, traces, error reports, URLs, the change feed, webhooks or audit data.
- Never call the live Unite Finance endpoint (consume-once) from anywhere but the future production consumer.
- Time through the platform clock, passed into SQL as a parameter. Country values from the locale component.
- Modules own their tables; others use commands, events or published read views. Verticals depend on core only.
- Scale features (replica, PgBouncer, broker, search engine, partitioning) only on measured triggers.

Staff UI (PADR-070, proposed): React SPA in `apps/web` (Vite, Tailwind 4, shadcn/ui owned in the repo; one primitive
base). Reuse first, then shadcn, then a 21st.dev component only after the vetting checklist in
`docs/ui/COMPONENT_POLICY.md`. Tokens only, logical CSS properties, every string through i18n, every screen with its
designed states, WCAG 2.2 AA. No personal data in URLs, page titles, browser storage or client logs; no third-party
requests; the service worker never caches API responses; caches cleared on lock-and-switch, tenant switch and logout.

## Commands

```
docker compose up -d                 # PostgreSQL 18 + Keycloak (or: npm run db:local in the no-Docker workspace)
npm run setup:dev                    # first run and safe to repeat: .env.local, roles, dev databases, migrations, catalog
npm run db:watch                     # apply committed migrations + current.sql to crm_dev (reads .env.local)
npm run db:commit -- --message "…"   # commit current.sql (after migration-reviewer; asks first)
npm run lint | typecheck | boundaries | check:repo
npm test                             # every test and proof on real PostgreSQL 18
npm run ci                           # all local release gates, in CI order (known reds: docs/status/STAGE17.md)
node tools/knowledge/build-index.ts  # regenerate PADR_LOCATOR and DOC_MAP after refreshing docs/knowledge
```

## Definition of done (every task)

1. `npm run ci` passes. Nothing is marked done on a red gate.
2. New tables, routes, work kinds, exports, rollups, search paths and feed consumers add isolation tests.
3. Migrations are expand/contract in `migrations/current.sql`; committed migrations are never edited.
4. Proof results go to `docs/status/PROOFS.md` with evidence; a proof is PASS only when every criterion has a
   passing test. Development is never READY while a list (a) proof fails or a critical gap is open.
5. The task file and `docs/status/STAGE17.md` are updated; the commit says what changed and why. No force-push,
   no skipped hooks. Changes to `tools/checks/`, CI or `infra/` need the owner's approval.

## Working with other agents

- The task files and status files are the shared memory: claim a task by marking it in progress with your tool's
  name, record findings there, leave a handover note when you stop.
- One agent per task and branch. Never two agents on `migrations/current.sql` or the same module at once.
- Independent review comes from an agent that did not write the change.

## Layout

```
src/platform/   shared components (config, clock, db, tenancy, work, events, feed, audit; more in claude/14 §3)
src/modules/    feature modules from M1 (public interface = index.ts); src/verticals/ dental and later verticals
migrations/     graphile-migrate: committed/ (immutable) and current.sql
test/proofs/    proofs A1–A11 (release gates, kept as regression tests)
tools/          checks (release gates), db bootstrap and migrate, dev setup, env loader, CI runner, knowledge index
infra/          AI region guard; Terraform later
docs/           knowledge snapshot, architecture locator and map, decisions, status, build tasks, prompts
```
````

---

## Part E — CLAUDE.md as committed

````markdown
# CLAUDE.md

@AGENTS.md

## Claude Code specifics

This project is built mainly with Claude Code (Claude Max). Everything above applies; this part adds the tooling.

Session loop (details in `docs/build/WORKFLOW.md`):
1. Start with `/next-task` (or `/plan-milestone <M>` when a milestone has no task file yet). For anything larger than
   a small fix, plan first in plan mode and get the owner's approval before editing.
2. Implement one task with its tests; run `npm run ci` (or `/gates`).
3. Review with the subagents below; fix findings.
4. Update the task file and status, commit, then clear the conversation before the next task so each task starts
   with a clean context.

Subagents (`.claude/agents/`) — use them; they keep the main context small and give independent review:
- `isolation-auditor` — after any change to migrations, `src/platform/db`, work kinds, routes or tenant data access.
- `migration-reviewer` — before every `graphile-migrate commit`.
- `independent-reviewer` — before marking a proof PASS, a milestone done or a stage complete.
- `decision-recorder` — to draft a decision record or amendment.
- `proof-runner` — to run a proof and record its result with evidence.
- `context-scout` — to find and summarise the decisions and sections a task needs, without loading whole documents.
- `ui-reviewer` — after any change under `apps/web`, with screenshots (light, dark, right-to-left).

Slash commands (`.claude/skills/`): `/next-task`, `/plan-milestone`, `/lookup`, `/own-words-check`,
`/new-tenant-table`, `/new-work-kind`, `/add-ui-component`, `/ui-check`, `/run-proof`, `/record-decision`, `/gates`,
`/stage-close`, `/sync-knowledge`.

MCP servers (`.mcp.json`, approve on first start): `shadcn` (search and install components from the shadcn registry
and the registries in `components.json`) and `playwright` (open the app, take screenshots, check what you built).
The 21st MCP is per developer with their own key (`docs/ui/COMPONENT_POLICY.md` → Tools); never send it real data.
For UI work, look at the screenshots yourself before calling a task done.

Guard rails: `.claude/settings.json` allows the gate commands, asks before commits, pushes, migration commits and edits
to release gates, CI, infra and `.claude/`, and denies reading `.env`, editing committed migrations and force-pushing.
Hooks in `.claude/hooks/` block dangerous edits and commands and check every edited file against the repository rules.
Path-scoped rules in `.claude/rules/` load when you touch migrations, data access, the work queue, tests, the API or the staff UI.

Context hygiene: never read a whole knowledge document; use `docs/architecture/PADR_LOCATOR.md`,
`docs/architecture/DOC_MAP.md` or the `context-scout` subagent and read only the line ranges you need.
````

---

## Part F — Tasks — Stage 17: Foundation and Proofs (remaining work)

Active task file for Stage 17. Use `/next-task` (or `/next-task S17-NN`). Status values: `todo`, `in progress (<tool>)`,
`done (<date>)`, `blocked (<reason>)`. A task is done only when every acceptance criterion has evidence written under it.
Proof criteria come from `docs/knowledge/claude/14_CRM_LAUNCH_BUILD_PLAN.md` §2(a); look them up there, they govern.

Owner inputs for this stage: none blocking until S17-18 (GitHub repository, Q-054). Synthetic data only.

---

## S17-01 Run proof A5 and commit the pending migration
Status: todo · Depends on: — · Context: PADR-043, 049, 016 (locator); `src/platform/feed`, `src/platform/events`
Steps: run `npx vitest run test/proofs/a5-change-feed.test.ts` five times; fix failures (code or test, never weaken a
criterion); `migration-reviewer` on `migrations/current.sql` (parts 2–4); `npm run db:commit -- --message "..."`.
Acceptance:
- [ ] A5 criteria proven: late commit delivered with no gap; restore- and migration-origin entries appear; no personal
      data in entries; expired cursor → cursor_expired (410 at the API in S17-07); sequencer runs while paused.
- [ ] Outbox: event and consumer items commit or roll back with the change; consumers run once.
- [ ] Five consecutive green runs; `docs/status/PROOFS.md` A5 row updated with evidence.
- [ ] Migration committed (hash), catalog check OK, `migrations/current.sql` empty.

First-run evidence (2026-10-17, Claude in the Stage 17 workspace): 4 of 7 tests pass and 3 fail — details and leads in
the A5 row of `docs/status/PROOFS.md`. Start with the late-commit test: it fails at exactly the 10 s
idle-in-transaction limit, so check whether the slow transaction waits on something that only happens after it
commits.

## S17-02 Own-words check: Observability
Status: todo · Depends on: — · gate for S17-03, S17-04
Run `/own-words-check Observability` (topic: what the platform must log and measure, and what must never appear,
for one booking reminder that silently never went out). Record the score in `docs/status/STAGE17.md`.

## S17-03 Platform logger, metrics and traces
Status: todo · Depends on: S17-02 · gate: own-words Observability · Context: PADR-059 A (Part 2), 05e §2.7 fix 4,
PADR-020, blueprint section on observability (DOC_MAP)
Acceptance:
- [ ] `src/platform/log`: event codes instead of free-text messages; field names from an allow-list (type-level and
      runtime); `tenant_id` and `correlation_id` on every line; central redaction of phone, e-mail and token patterns;
      JSON output via pino.
- [ ] Metric helper (counters, histograms) with a label allow-list (no personal data or free text in labels); trace
      helper with an attribute allow-list.
- [ ] Work queue `onOutcome` emits metrics: outcome per kind and pool, claim latency, oldest due item age per pool.
- [ ] A lint/repo rule forbids `console.*` and direct `pino` use outside `src/platform/log`.
- [ ] Tests for redaction and allow-lists; `npm run ci` green.

## S17-04 Telemetry privacy scan and proof A11
Status: todo · Depends on: S17-03 · Context: PADR-057 A6 (amended), 059 A, 05e §2.7 fix 4
Acceptance:
- [ ] `tools/checks/privacy-scan.ts` scans, after the test suite: application logs, metric labels, trace attributes,
      error reports, PostgreSQL logs (test cluster with `log_error_verbosity = terse`, JSON log output) and Keycloak
      events (CI) — for phone and e-mail patterns, synthetic patient names from the fixtures, message text and search
      text.
- [ ] Mutation cases: planting each kind of personal data in each channel makes the scan fail.
- [ ] Wired into `npm run ci` and the CI `database` job; A11 recorded in PROOFS.md.

## S17-05 Own-words check: liveness
Status: todo · Depends on: — · gate for S17-06
Run `/own-words-check liveness` (topic: liveness vs readiness when Unite or the database is slow). Record it.

## S17-06 HTTP server, liveness and readiness
Status: todo · Depends on: S17-05, S17-03 · gate: own-words liveness · Context: PADR-055 F, 059, 025; 06b Stage 16
check 5
Acceptance:
- [ ] Fastify server in `src/platform/http` with graceful shutdown (stop accepting, finish in-flight, close pools).
- [ ] Liveness answers from the process only (event loop responsive); never checks the database or a vendor.
- [ ] Readiness: database reachable through the app pool and schema version in the supported range (latest committed
      migration known to this build); never a vendor.
- [ ] Tests: liveness stays up while the database is down; readiness goes down; a simulated vendor outage changes
      neither.

## S17-07 Request pipeline, errors, OpenAPI, A1 API part
Status: todo · Depends on: S17-06 · Context: PADR-013 (Stage 06 contract), 019, 039, 044; `.claude/rules/api-and-privacy.md`
Acceptance:
- [ ] `api/openapi.yaml` (OpenAPI 3.1) with the first resources (Locations read/list, enough for the proofs); Redocly
      lint passes; types generated with `npm run api:types`; request and response validation from the schemas.
- [ ] Pipeline: session cookie `s1.<tenant>.<secret>` (hash looked up under that tenant's RLS) or bearer token (jose,
      Keycloak issuer, one tenant and one client per token) → tenant transaction → Membership or service-client check
      inside it → handler. Tenant never from the requested record; a tenant header or host that disagrees → 400;
      credentials in the query string → 400.
- [ ] RFC 9457 problem details with stable codes; a registry of codes.
- [ ] A1 API part: another tenant's ID returns a 404 byte-identical to an unknown ID (status, headers, body; timing
      within noise). PROOFS.md A1 updated.

## S17-08 Idempotency and rate limits
Status: todo · Depends on: S17-07 · Context: PADR-013 Stage 06 testing additions, 022, 044
Acceptance:
- [ ] Idempotency-Key stored in the write's own transaction (insert first, complete with the response); same key and
      body replays the stored response and creates nothing (no event, no work item); different body → 422; concurrent
      duplicate → 409 `request_in_progress` (short lock timeout); a crash before commit leaves no key; 24 h expiry with
      a housekeeping work kind.
- [ ] Rate limits per tenant and per client with a reserved share for the staff UI; in memory per API copy (a shared
      store only on the PADR-055 E trigger); 429 with Retry-After.

## S17-09 Identity, sessions and proof A2
Status: todo · Depends on: S17-07 · Context: PADR-010, 039, 044, 019, 023; Keycloak 26.8.1 (`compose.yaml`)
Acceptance:
- [ ] `infra/keycloak/realm-ci.json`: a test realm with synthetic users, imported by the CI service container.
- [ ] OIDC login (openid-client, authorization code + PKCE) creates a server-side session bound to one tenant;
      inactivity ≤ 1 h and overall ≤ 24 h (TestClock); logout; tenant switch re-checks the target Membership and binds
      a new session.
- [ ] A2 criteria: removed Membership refused at the next request; a job started before removal delivers nothing
      (Membership re-check at delivery); an e-mailed link used after removal refused; tokens carry no roles or
      permissions; tenant switch re-checks; session timeouts hold. CI job runs the Keycloak part.

## S17-10 Locale component and country packs (India, UAE)
Status: todo · Depends on: — · Context: PADR-060, 053 (amended), 028, 061, 054; Q-053 (accepted); claude/14 §1.4
Acceptance:
- [ ] `src/platform/locale`: country packs as versioned data (code, version, review status): IANA time zone, currency,
      calling code and phone formats, date and number formats, emergency number, business-hour defaults, holidays,
      WhatsApp local-storage region, age of majority. Tenant and Location values seeded from a pack and editable
      within bounds.
- [ ] India and UAE packs with every value sourced (current official sources, cited in the pack); values that are
      legal in nature (age of majority) marked `owner team to confirm`.
- [ ] Phone normalization to E.164 with the Location's default country (UAE and India formats; last-digits key).
- [ ] Recurring wall-clock hours expanded with the IANA zone, tested across daylight-saving changes with two
      test-only packs in DST zones (India and the UAE have no DST).

## S17-11 Minimal shared components the remaining proofs need
Status: todo · Depends on: S17-07 · Context: claude/14 §3 rows 7, 8, 12, 13, 14, 15, 16; PADR-007, 036, 040, 022,
020, 053, 051, 052, 061
Acceptance (each with its registry CI check where claude/14 says so):
- [ ] Permission catalogue and the single enforcement point (scope types incl. Location), field catalogue with
      classification (normal / sensitive / health) and field visibility.
- [ ] Plan-limit check component (caps, allowances, rate) with transactional categories protected.
- [ ] Cache-key helper that cannot build a key without a tenant.
- [ ] Search-table interface (rows per visibility tier, held flag, written in the owner's transaction).
- [ ] Trigger and action registry (guard, expiry, idempotency key; no export or HTTP actions); rollup-kind registry
      (dirtying events, pool d, definition versions); booking system-of-record selector per Location.

## S17-12 Proof A8 — double-booking constraint under concurrency
Status: todo · Depends on: S17-10, S17-11 · Context: PADR-061 (+ 05e §11.1 resource-occupancy amendment), 027, 013
Acceptance: every A8 criterion in claude/14 §2(a), including two concurrent overlapping bookings (one wins, the other
gets a clear conflict), group capacity under a row lock, overbooking only with `scheduling.overbook` and a reason,
reservations counted and expired by a pool (b) item, recurring hours across DST for two packs, attendance actions on
owned vs external Locations (422 `field_owned_by_external_system`). Five green runs.

## S17-13 Proof A4 — workflow on a controllable clock
Status: todo · Depends on: S17-11, S17-01 · Context: PADR-051 (+ 05e §12.1), 009, 046, 027, 016, 062, 065
Acceptance: every A4 criterion — anchored reminder follows a reschedule (one reminder, new slot); cancel-and-recreate
(grace hold, rebook link, reason `rebooked`) starts nothing; restore-, migration-, import-origin writes and replayed
requests start nothing; mutually feeding workflows stop at the origin rule; opted-in chains stop at depth 3; circuit
breaker pauses a runaway workflow; a retried step sends once; registry declarations checked.

## S17-14 Proof A6 — reporting in primary-read mode
Status: todo · Depends on: S17-11, S17-01 · Context: PADR-052 (amended; 05e §7 and §11.1), 034, 018, 038
Acceptance: every A6 criterion — recomputes on the primary in pool (d) only, concurrency 1 per tenant and 2 per copy,
30 s statement limit, "data as of" = transaction time; 300 changes to one key → one recompute; unchanged re-read
dirties nothing; restore + rebuild reproduces the funnel without events; late rebook link moves revenue between
periods; revenue omitted (never 0) without revenue.view; a closed referral month never changes.

## S17-15 Proof A7 — search
Status: todo · Depends on: S17-10, S17-11 · Context: PADR-053 (amended), 036, 060, 029, 042
Acceptance: every A7 criterion — tiers (no health result, count, snippet or suggestion without the permission; named
filter → 403); out-of-scope and other-tenant records never appear or count; held records only in the audited held
search; erased people not found after erasure or after restore + rebuild, with the name sweep; name variants (Arabic
and Indian names in English letters); phone formats for UAE and India packs; Arabic and one Indic script as word
characters within script; no search text in logs, URLs or telemetry.

## S17-16 Proof A9 — Unite simulator scenarios
Status: todo · Depends on: S17-01, S17-11 · Context: PADR-046, 047, 006, 027, 063; 05e §13 (Finance consume-once:
never call the live Finance API; the simulator models consume-once)
Acceptance: every A9 criterion in claude/14 §2(a) on the simulator, including both versions of the contradicted
vendor behaviours; the adapter core built for it is the M3 starting point.

## S17-17 Proof A10 — inbound pipeline
Status: todo · Depends on: S17-03, S17-07, S17-11 · Context: PADR-045, 048, 037, 035, 052; router role `crm_router`
Acceptance: every A10 criterion — invalid signature rejected before storage; unknown Page or number parked with
identifiers only; a second tenant cannot connect a routed Page; duplicate lead or message ID creates nothing; lost
webhook recovered by the sweep; paused tenant's notifications stored; hosted form origin and limits; WhatsApp
re-categorized template, consent on the effective category, 24 h window, opt-out, click-to-WhatsApp referral.

## S17-20 Dependency audit: new advisory in a development-only tool
Status: blocked (owner decision 9 in `docs/status/STAGE17.md`) · Depends on: — · Found: 2026-10-17
`npm run security:audit` (part of `npm run ci`) fails: GHSA-vfj7-8cjw-p6xm (high), braces ≤ 3.0.3, stack exhaustion
from deeply nested patterns. Path: graphile-migrate 1.4.1 (development dependency) → chokidar 3.6.0 → braces 3.0.3.
No fixed braces version is published. Production code does not depend on it; graphile-migrate reads only our own
migration file paths.
Steps once the owner decides: apply the chosen gate change in `package.json` and CI (both need the owner's approval);
recheck each week for a fixed braces or chokidar 4+ in graphile-migrate and remove the exception then.
Acceptance:
- [ ] `npm run ci` green with the owner's chosen option; the exception (if any) is written down with its review date.

## S17-18 GitHub repository and first green CI
Status: blocked (owner: create the repository, Q-054) · Depends on: — · Prompt: MASTER_PROMPTS §5 "Connect GitHub"
Acceptance:
- [ ] History pushed; GitHub Actions green on Node 24 and 26 with the postgres:18 and Keycloak services; gitleaks,
      CodeQL and (once `api/openapi.yaml` exists) oasdiff running; `release gates` required on `main`.

## S17-19 Stage close
Status: todo · Depends on: all above · Command: `/stage-close 17`
Acceptance: `independent-reviewer` confirms every list (a) proof; readiness evaluation; gaps; decisions (PADR-069
confirmation and corrections, anything new); documents to update prepared with `/sync-knowledge`; one owner-decision
list; the next prompt (Stage 17b AWS proofs and/or M1 planning with `/plan-milestone M1`).


---

## Part G — Staff UI design system (PADR-070)

Status: v0 proposal (2026-10-17). The rules in sections 1, 4, 5, 6 and 7 apply from the first screen. The palette and
type in section 2 are a starting proposal: the owner approves the direction from real screens in task UI0-06, and this
file is updated with what was approved.

## 1. Brief

- **Product**: a CRM for clinic groups — enquiries, patients, WhatsApp conversations, bookings, automations, reports.
  First vertical dental; first customer a three-branch group; main market India and other countries.
- **People**: front-desk staff (fast, interrupted, often on a shared computer or tablet), call-centre agents
  (keyboard-heavy, many conversations), doctors (read-mostly, own patients), managers (reports), clinic admins
  (settings).
- **Primary job of the UI**: find the right patient and act correctly within seconds — reply, book, move, confirm —
  without mistakes and without exposing what the person should not see.
- **Character**: calm, exact, quick. "Very clear and very professional" (owner, 2026-10-17) means: nothing decorative
  competes with patient data; every state is explicit; the same thing always looks and is named the same way.

## 2. Tokens (proposal v0)

Colour — light theme (all text pairs WCAG 2.2 AA or better; computed 2026-10-17):

| Token | Value | Use | Contrast |
|---|---|---|---|
| `canvas` | `#F6F8F8` | page background (cool porcelain, not cream) | — |
| `surface` | `#FFFFFF` | panels, tables, dialogs | — |
| `ink` | `#17232E` | primary text | 15.0 on canvas |
| `muted` | `#56616C` | secondary text, labels | 5.9 on canvas |
| `line` | `#D9DFE3` | dividers (decorative) | — |
| `control-border` | `#7D8891` | input and control outlines | 3.6 on surface (≥ 3:1 required) |
| `accent` | `#0E6F68` | primary action, selection, links | 6.0 on surface; white text on it 6.0 |
| `focus` | `#2563EB` | focus ring (2 px, offset) | 5.2 on surface |
| `success` / `warning` / `danger` / `info` | `#17703A` / `#9A4A06` / `#B42318` / `#1F4FBF` | status text and icons, always with an icon or word | 5.8 – 6.7 on canvas |

Dark theme: `canvas #0F1519`, `surface #161E24`, `ink #E6ECEF` (15.4), `muted #9AA6B0` (7.4), `line #2A353D`,
`control-border #66737D` (3.5), `accent #3FB8AE` with `#06201D` text on it (7.0), `focus #7AA2F7`, status
`#4ADE80` / `#F5A524` / `#F87171` / `#7AA2F7` (6.1 – 10.6).

Tenant branding (tenant configuration): logo and one accent colour. The accent is accepted only if it keeps every
accent pair at AA; otherwise the default accent is used and the admin is told why. Nothing else is tenant-styled.

Type: **IBM Plex Sans** with **IBM Plex Sans Arabic** and **IBM Plex Sans Devanagari** — one family across the
scripts of the first markets (OFL-1.1, self-hosted through Fontsource, no font CDN). Base size 14 px / 20 px line for
data screens, 16 px for long-form text and touch-first forms. Scale: 12, 13, 14, 16, 18, 22, 28. Weights 400, 500, 600.
Tabular figures for times, amounts and counts (verify the `tnum` feature in UI0-04). Sentence case everywhere; no
all-caps labels; no monospace for small labels (IDs that people read aloud, such as a Unite file number, use the body
face with tabular figures).

Space and shape: 4 px grid. Radius tiers by role, not one radius for everything: controls 6 px, panels 8 px, dialogs
and sheets 12 px, badges full. Elevation only for things that float (popovers, menus, dialogs, toasts); panels in the
page are separated by lines and space, not shadows.

Density: `comfortable` (44 px rows and targets — tablets, touch) and `compact` (32 px rows — call centre, managers);
a per-user setting with the same layout.

Motion: only in answer to an action (open, expand, move, confirm), 120–200 ms, and none when the user prefers reduced
motion. No entrance animations, parallax or decorative motion.

## 3. Layout

```
┌──────────┬──────────────────────────────────────────────────────────────┐
│ Clinic ▾ │  Search or go to…  Ctrl K                 Location: Marina ▾  │
│          ├────────────────────────────────────┬─────────────────────────┤
│ Today    │  Work area                         │  Patient context panel  │
│ Inbox  3 │  list · table · calendar · record  │  who · next booking ·   │
│ Calendar │                                    │  consent · open enquiry │
│ Patients │                                    │  · last messages ·      │
│ Enquiries│                                    │  timeline               │
│ Reports  │                                    │                         │
│ ──────── │                                    │                         │
│ Settings │                                    │                         │
│ Lock     │                                    │                         │
└──────────┴────────────────────────────────────┴─────────────────────────┘
```

- **Sidebar**: work areas in a fixed order, counts only where someone must act (unread inbox, needs-attention queue).
  Collapses to icons; on phones it becomes a bottom bar with five items.
- **Top bar**: one search (the command palette), Location switcher, tenant switcher (only for people with several
  Memberships), user menu with density, theme and lock.
- **Patient context panel** — the one memorable thing: the same panel opens beside the inbox, calendar, enquiries and
  search results, so staff never lose the patient while working. It shows only what the viewer may read.
- Content is left-aligned (start-aligned in right-to-left); tables align numbers to the end.
- Phones and tablets: the context panel becomes a sheet; the calendar shows one resource at a time.

## 4. Patterns (built once, used everywhere)

- **Lists and tables**: TanStack Table with virtual scrolling; column choice, sorting and filters from the field
  catalogue; saved views evaluated with the viewer's permissions; bulk actions only for holders of the bulk permission.
- **Record page**: header (name, key facts, primary actions), tabs or sections, timeline at the side or bottom; edits
  in place with explicit Save; version conflicts (412) explained with "reload and reapply".
- **Forms**: labels above inputs, help text under, errors under the field in words that say how to fix it; client
  validation derived from the OpenAPI schema; the server's answer is final.
- **Command palette**: go to a patient, booking or screen; run an action. It never stores search history (PADR-053);
  "recent" means recently opened records by ID.
- **Inbox**: conversation list, thread, composer, patient context panel. The composer shows the message category,
  consent and the 24-hour window state before sending, and switches to approved templates outside the window.
- **Calendar**: day and week per Location and per resource (built at M2 after its spike).
- **Dashboards**: sections with clear headings, not a wall of identical cards; every figure shows "data as of"; cells
  with a pending recompute are marked.
- **Toasts** only for confirmations of the person's own action; anything that needs action stays visible on the page.

## 5. States every screen designs (and tests)

| State | Rule |
|---|---|
| Loading | Skeleton in the final layout; never a blank screen or a spinner over the whole page |
| Empty | Says what this place is for and offers the next action |
| Error | Maps the RFC 9457 code to words: what happened and what to do; the correlation ID available to copy for support |
| Saved, waiting for Unite | Booking changes on Unite Locations show this state; the patient is told only after Unite confirms (PADR-047) |
| Externally owned field | Read-only on Unite Locations with a short reason; actions that would return 422 `field_owned_by_external_system` are not offered |
| Not permitted | Unreadable fields and revenue columns are omitted — not blank, not zero, not "hidden" (PADR-036, PADR-052) |
| Data as of | Reports show freshness; stale or pending cells are marked |
| Merged / erased | A merged record redirects to the survivor with a note; an erased one shows "This record was erased" with no data |
| Offline / connection lost | The banner says what still works; nothing is queued silently for later sending |
| Suspended tenant | Read-only with the reason and what continues for patients (PADR-031) |

## 6. Writing

- Name things by what staff understand: "Patients", "Enquiries", "Bookings", "Messages" — not internal terms
  (`Contact`, `Inquiry`, `work item`). Glossary terms map to labels in the i18n catalogue.
- Buttons say exactly what happens and keep the name through the flow: "Book appointment" → toast "Appointment booked".
- Errors never apologise and are never vague; they say what happened and how to fix it.
- Sentence case; plain verbs; no filler; numbers and dates in the Location's formats.

## 7. Rules that protect patients and the clinic

- No personal data in URLs or page titles (browser history and sync keep both); routes carry IDs only.
- No third-party requests: fonts, icons and scripts are bundled; strict CSP; CI fails on any request to another origin.
- The service worker caches static files only, never API responses. Lock-and-switch, tenant switch and logout clear
  in-memory data, the query cache and any drafts.
- Times show the Location's time zone, labelled when it differs from the user's.
- Accessibility: WCAG 2.2 AA; full keyboard use; visible focus; screen-reader names for every control; colour never
  carries meaning alone; touch targets ≥ 24 px (44 px in comfortable density).
- Right-to-left: logical properties only (`ms-`, `me-`, `ps-`, `pe-`, `start`, `end`); direction-aware icons flip;
  tested with a right-to-left smoke test in CI.

## 8. What would make it look unprofessional (review checklist)

- Components from different authors with different radii, shadows, spacing or motion side by side.
- Decorative gradients, glow, glassmorphism or entrance animations on work screens.
- Identical rounded cards with soft shadows as the layout for everything.
- Colour as the only signal; red used for anything other than danger.
- Truncated patient names without a tooltip or full view; ambiguous dates (always show the year when not this year).
- Inconsistent words for the same thing (Appointment / Booking / Visit) — the catalogue decides.


---

## Part H — UI component policy — shadcn/ui and 21st.dev (PADR-070)

## Sources, in order of preference

1. **A component that already exists in `apps/web/src/components`** (ui primitives or project patterns). Reuse first.
2. **shadcn/ui** (`npx shadcn@latest add <name>`), for the project's chosen base (Base UI or React Aria, decided in
   UI0-02). Copied into `apps/web/src/components/ui` and owned.
3. **21st.dev**, vetted (below), for non-core screens or a pattern shadcn does not have. Inspected first with
   `npx shadcn@latest add "<url>" --dry-run` and `--view` (files and dependencies, nothing written), then installed
   only through the shadcn CLI: `npx shadcn@latest add "https://21st.dev/r/<author>/<component>?api_key=$API_KEY_21ST"` (the key comes
   from the developer's environment; never typed into a command or committed).
4. **Built in the project** from shadcn primitives when nothing above fits — often the right answer for dense daily
   screens.

Never: runtime loading of components, CDNs, iframes of third-party widgets, a second primitive library without a
recorded decision, or copying code from a page without its licence.

## Vetting checklist (all must pass; record the answers in `apps/web/COMPONENTS.md`)

| # | Check | How |
|---|---|---|
| 1 | Licence allows commercial use and is recorded (author, source URL, licence) | Component page / repository; no licence → not used until the owner's team clears it |
| 2 | Needed: no existing component or shadcn component does the job | Search the register and `components/` first |
| 3 | Dependencies acceptable | `package.json` diff: no second primitive library (Radix in a Base UI project, or the reverse) unless rewritten onto ours; no animation library on daily screens; no Next.js-only imports (`next/*`); no new dependency without a pinned version |
| 4 | No network or third-party calls | No remote fonts, images, CDNs, analytics, `fetch` to other origins; CI's own-origin test passes |
| 5 | Accessible | Keyboard operable; focus visible and trapped where it should be; screen-reader names; axe zero serious/critical; reduced motion respected |
| 6 | Right-to-left ready | Logical properties only after adaptation; renders correctly in the RTL gallery screenshot |
| 7 | Uses the project's tokens | No hard-coded colours, radii, shadows or font families after adaptation; light and dark themes both correct |
| 8 | Fits the design language | Matches DESIGN_SYSTEM.md (radius tiers, elevation only for floating layers, motion rules, writing rules) |
| 9 | Cost | Bundle size added (gzip) noted; within the budget |
| 10 | Privacy | Renders no personal data into URLs, titles, storage or logs |

## After installing

- Adapt to tokens and RTL; delete unused variants; add the component to the gallery with light, dark, RTL and
  both densities; add keyboard and axe tests; record it in `apps/web/COMPONENTS.md`.
- The `ui-reviewer` subagent reviews the pull request.
- Updates to copied components are deliberate: `npx shadcn@latest add <name> --diff` shows what changed upstream;
  review it like any code, apply, and re-run the gallery checks.

## `apps/web/COMPONENTS.md` entry format

```
### <Component name>
- Source: shadcn | 21st.dev/<author>/<component> | project
- URL: <source URL> · Version / date pulled: <date>
- Licence: <licence> (checked <date>)
- Dependencies added: <packages with versions> · Bundle cost: <KB gzip>
- Adaptations: <tokens, RTL, removed variants, rewritten onto our base, ...>
- Gallery: <route> · Tests: <files>
- Used in: <screens>
```

## Tools

- shadcn MCP (in `.mcp.json`): search and install from the shadcn registry and any registry in `components.json`.
- 21st MCP (per developer, not committed): `claude mcp add --transport http 21st https://21st.dev/api/mcp --header "x-api-key: $API_KEY_21ST"`
  or the 21st plugin (`claude plugin marketplace add 21st-dev/magic-mcp`, then `/plugin install 21st`). Search and
  fetch work with a free key; hosted generation needs 21st's paid AI add-on. Never send real patient data, screenshots
  with real data, or secrets to it.
- Playwright MCP (in `.mcp.json`): lets the agent open the app, take screenshots and compare them to the design.


---

## Part I — Tasks — UI0: staff UI foundation (PADR-070)

Runs alongside the rest of Stage 17 (it adds no feature and changes no backend code). Tasks UI0-09 onward that talk to
the real API wait for S17-07 (request pipeline) and S17-09 (identity). Use `/next-task UI0-NN`. Read
`docs/ui/DESIGN_SYSTEM.md` and `docs/ui/COMPONENT_POLICY.md` first. Synthetic data only.

Owner inputs (recommended answers in brackets): Q-056 staff-UI languages at launch [English at launch, i18n- and
RTL-ready; Arabic when a customer needs it]; product name and logo [placeholder "Clinic CRM" and a text logo until
supplied]; whether to buy 21st.dev membership [not yet — the free tier (two copies a day) is enough for UI0; decide
after UI0-06]. PADR-070 acceptance (owner-decision list).

---

## UI0-01 Own-words check: component sources
Status: todo · Depends on: — · gate for UI0-02 onward
`/own-words-check UI component sourcing` (a beautiful 21st.dev component that brings its own primitive library,
remote fonts and entrance animations, for the patient list). Record it in `docs/status/STAGE17.md`.

## UI0-02 Spike: primitive base (Base UI vs React Aria)
Status: todo · Depends on: UI0-01 · Context: PADR-070 §2, §6; `spikes/work-queue/README.md` as the spike format
Steps: two throwaway Vite apps under `spikes/ui-base/{base,aria}` (`npx shadcn@latest init -t vite -b base --rtl` and
`-b aria --rtl`); in each build the same five hard widgets: (1) date-and-time picker that books in a Location's time
zone (Asia/Dubai) while the user's browser is in Asia/Kolkata; (2) async combobox searching patients by name or phone
(POST body, no history); (3) dialog + dropdown menu + popover in right-to-left with keyboard only; (4) data table
with row selection and keyboard navigation (TanStack Table); (5) a form with field errors from a problem-details
response. Measure: axe findings, keyboard path, screen-reader names (Playwright accessibility snapshot), RTL
screenshots, gzip bundle size, lines of code needed, how many shadcn components exist for that base.
Acceptance:
- [ ] `spikes/ui-base/README.md` with a results table and a recommendation; recorded in PADR-070 as the base choice
      (`/record-decision`), owner approves.

## UI0-03 Scaffold `apps/web`
Status: todo · Depends on: UI0-02 · Context: PADR-070 §1, §2; PADR-069 (tooling)
Acceptance:
- [ ] npm workspace `apps/web` (root `package.json` gains `"workspaces": ["apps/*"]`); Vite 8, React 19, TypeScript
      (same version as the root), Tailwind CSS 4 via `@tailwindcss/vite`; `npx shadcn@latest init -t vite -b <base>
      --rtl`; `components.json` committed; exact versions pinned.
- [ ] Root gates include the web app: Biome, `tsc`, dependency-cruiser rules for `apps/web` (UI never imports
      backend code; only the generated API types), repo rules (no `process.env` in the client except `import.meta.env`
      through one config module).
- [ ] Dev server proxies `/v1` to the local API; production build outputs static files only.
- [ ] Strict CSP in `index.html` and the static-hosting headers file (`default-src 'self'`; no inline scripts).

## UI0-04 Design tokens, themes, type, density
Status: todo · Depends on: UI0-03 · Context: DESIGN_SYSTEM.md §2
Acceptance:
- [ ] Tokens from DESIGN_SYSTEM.md §2 as CSS variables (light, dark), mapped to Tailwind and shadcn variables;
      radius tiers; elevation tokens for floating layers only; density classes (`comfortable`, `compact`).
- [ ] IBM Plex Sans, Plex Sans Arabic and Plex Sans Devanagari self-hosted via Fontsource with `unicode-range`
      subsets; tabular figures verified; font stacks per script.
- [ ] A contrast test (Vitest) computes every text and control pair for both themes and fails below AA / 3:1; the same
      function validates a tenant accent colour (fallback to default when it fails).
- [ ] lucide icons; direction-aware icons flip in RTL.

## UI0-05 Component gallery and the first core components
Status: todo · Depends on: UI0-04
Acceptance:
- [ ] A dev-only gallery route (`/_gallery`, excluded from production builds) showing every component in every state,
      light/dark, LTR/RTL, both densities.
- [ ] shadcn components added for the foundation: button, input, textarea, select, combobox, checkbox, radio group,
      switch, label/field, form errors, dialog, sheet, popover, dropdown menu, tooltip, tabs, table, badge, avatar,
      skeleton, toast (sonner), command, calendar/date picker, breadcrumb, separator, scroll area, kbd, empty state,
      spinner — each adapted to tokens and recorded in `apps/web/COMPONENTS.md`.
- [ ] Screenshot baselines (Playwright) for the gallery.

## UI0-06 Design direction review with the owner
Status: todo · Depends on: UI0-05 · gate: owner approval
Build three screens with synthetic data from real components (no API yet; typed fixtures shaped by the OpenAPI
types): **Today** (front desk: today's bookings by Location, arrivals, needs-attention queue), **Inbox** (conversation
list, thread, composer with category/consent/window state, patient context panel), **Patient record** (header, key
facts, bookings, enquiries, consent, timeline). Screenshots light/dark, LTR/RTL, desktop and phone.
Acceptance:
- [ ] `ui-reviewer` passes; `/ui-check` clean.
- [ ] Owner reviews the screenshots (and the running gallery) and approves the direction or lists changes;
      DESIGN_SYSTEM.md §2 updated to the approved values and marked approved.

## UI0-07 App shell
Status: todo · Depends on: UI0-06 · Context: DESIGN_SYSTEM.md §3; PADR-039 (front desk), PADR-019 (tenant switch)
Acceptance:
- [ ] Sidebar (collapsible; bottom bar on phones), top bar, Location switcher, tenant switcher (only with several
      Memberships), user menu (density, theme, lock), command palette with no stored search history.
- [ ] Lock-and-switch: one action locks the screen and clears in-memory data, the query cache and drafts; screen lock
      after the platform-bounded idle time.
- [ ] i18n layer (Lingui unless UI0-02 found a reason otherwise) with ICU messages, extraction script, a pseudo-locale
      and an RTL pseudo-locale; glossary label mapping (Patients, Enquiries, Bookings, Messages).
- [ ] Error boundary and the problem-details → message mapping with the correlation ID to copy.

## UI0-08 Core patterns
Status: todo · Depends on: UI0-07 · Context: DESIGN_SYSTEM.md §4, §5
Acceptance:
- [ ] Data table pattern (TanStack Table + virtual rows, column choice, sort, filters from a field-catalogue shape,
      saved-view shape, bulk-action slot); record-page layout with timeline; form pattern with OpenAPI-derived client
      validation and server errors mapped to fields; dashboard section with "data as of".
- [ ] Every state in DESIGN_SYSTEM.md §5 implemented as a reusable component and shown in the gallery.
- [ ] Omitted-field rendering: fields and columns absent from the API response are not rendered at all (test).

## UI0-09 API client, session and caches
Status: todo · Depends on: UI0-08, S17-07, S17-09 · Context: PADR-013, 039, 053; PADR-070 §7
Acceptance:
- [ ] Typed client from the OpenAPI document (`openapi-fetch`) and TanStack Query; idempotency keys on creates and
      actions; `If-Match` on edits with 412 handling.
- [ ] Login through the API's OIDC flow (Keycloak), session cookie, CSRF token on state changes; tenant switch and
      logout clear every cache.
- [ ] Service worker (vite-plugin-pwa) caches static assets only; a test proves API responses are never cached.
- [ ] Route params are IDs only; `document.title` never contains personal data (test over all routes).

## UI0-10 UI release gates in CI
Status: todo · Depends on: UI0-05 (gates grow as UI0 proceeds) · Context: PADR-070 §8 (proposed amendment to PADR-057 C)
Acceptance:
- [ ] `npm run test:ui -w apps/web`: Playwright + axe on every gallery entry and route (0 serious/critical), keyboard
      flows for the core screens, own-origin network assertion, RTL smoke, token contrast test.
- [ ] Screenshot comparisons for the gallery; bundle budget (size-limit) on the production build.
- [ ] Wired into `.github/workflows/ci.yml` (a `web` job in the release gates) and `tools/ci-local.ts`.

## UI0-11 Close UI0
Status: todo · Depends on: all above
Acceptance: `independent-reviewer` and `ui-reviewer` on the whole of UI0; PADR-070 updated with the base choice and
any changes; owner-decision list (PADR-070 acceptance, the PADR-057 C amendment, 21st.dev membership); the M1 UI
tasks use these patterns (`/plan-milestone M1` reads this file).
