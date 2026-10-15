# CRM — building with Claude Code: setup, operating model and master prompts

Status: rewritten 2026-10-16 (Stage 17) for the owner's goal: build the whole product with Claude Code (Claude Max) and other agentic tools. Every file below lives in the code repository, which carries the complete context: a byte-exact snapshot of this Project Knowledge in `docs/knowledge/`, a generated decision locator and document map, `AGENTS.md` for every agent, `CLAUDE.md` for Claude Code, the task queue and the status files. The repository copy is what the agents load; this copy is the record. Repository archive delivered in the Stage 17 chat (crm-platform.zip, full git history; GitHub not yet connected, Q-054).

Contents: Part A setup guide · Part B operating model (WORKFLOW) · Part C master prompts · Part D AGENTS.md · Part E CLAUDE.md · Part F Stage 17 task queue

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
| Subagents | `.claude/agents/` | `context-scout`, `isolation-auditor`, `migration-reviewer`, `independent-reviewer`, `decision-recorder`, `proof-runner`. |
| Slash commands | `.claude/skills/` | `/next-task`, `/plan-milestone`, `/lookup`, `/own-words-check`, `/new-tenant-table`, `/new-work-kind`, `/run-proof`, `/record-decision`, `/gates`, `/stage-close`, `/sync-knowledge`. |
| Master prompts | `docs/claude-code/MASTER_PROMPTS.md` | Master prompt, Stage 17 continuation, AWS proofs, M1–M14 (check → plan → approve → build), utility prompts, prompts for other tools. |

## One-time setup on your computer

1. Install Node.js 24 LTS, Git and Docker Desktop (Docker is optional but simplest). On Windows, Git for Windows is
   recommended so Claude Code can use Git Bash.
2. Install Claude Code (official instructions: https://code.claude.com/docs/en/setup):
   - macOS, Linux, WSL: `curl -fsSL https://claude.ai/install.sh | bash`
   - Windows PowerShell: `irm https://claude.ai/install.ps1 | iex`
   - check with `claude --version` and `claude doctor`; sign in with your Claude Max account when `claude` starts.
3. Unpack the repository archive (it contains the full git history) and, in that folder: `npm ci`.
4. `docker compose up -d` (PostgreSQL 18 and Keycloak). Copy `.env.docker.example` to `.env.local` (git-ignored) and
   load it (`set -a; . ./.env.local; set +a` in Bash; in PowerShell set the same variables).
5. `node tools/db/bootstrap.ts` then `npx graphile-migrate watch --once`.
6. `claude` in the repository root → `/gates`. Everything passes except what `docs/status/STAGE17.md` lists as not
   done (proof A5 has not been run yet).
7. Paste prompt 1 (master) and prompt 2 (Stage 17 continuation) from `MASTER_PROMPTS.md`. From then on, a normal
   working session is just `/next-task`.

## Day-to-day

- One task per session: `/next-task` → approve its plan → it builds, tests, reviews, records → approve the commit →
  `/clear`. Name sessions after tasks (`/rename S17-07`) and resume with `claude --continue`.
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

Official references (read 2026-10-16): setup https://code.claude.com/docs/en/setup · memory, rules and AGENTS.md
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

## Parallel work (when tasks are independent)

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
`/new-tenant-table`, `/new-work-kind`, `/run-proof <id>`, `/record-decision <title>`, `/gates`, `/stage-close <id>`,
`/sync-knowledge`. Subagents: `context-scout`, `isolation-auditor`, `migration-reviewer`, `independent-reviewer`,
`decision-recorder`, `proof-runner`.

---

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

## Part D — AGENTS.md as committed (2026-10-16)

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
  **PADR-070**.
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

## Commands

```
docker compose up -d                 # PostgreSQL 18 + Keycloak (or: sh tools/local-postgres.sh, no Docker)
node tools/db/bootstrap.ts           # roles + dev databases (export .env.docker.example or .env.local.example first)
npx graphile-migrate watch --once    # apply committed migrations + current.sql to crm_dev
npm run lint | typecheck | boundaries | check:repo
npm test                             # every test and proof on real PostgreSQL 18
npm run ci                           # all local release gates, in CI order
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
tools/          checks (release gates), db bootstrap, CI runner, knowledge index
infra/          AI region guard; Terraform later
docs/           knowledge snapshot, architecture locator and map, decisions, status, build tasks, prompts
```
````

---

## Part E — CLAUDE.md as committed (2026-10-16)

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

Slash commands (`.claude/skills/`): `/next-task`, `/plan-milestone`, `/lookup`, `/continue-build`,
`/own-words-check`, `/new-tenant-table`, `/new-work-kind`, `/run-proof`, `/record-decision`, `/gates`,
`/stage-close`, `/sync-knowledge`.

Guard rails: `.claude/settings.json` allows the gate commands, asks before commits, pushes, migration commits and edits
to release gates, CI, infra and `.claude/`, and denies reading `.env`, editing committed migrations and force-pushing.
Hooks in `.claude/hooks/` block dangerous edits and commands and check every edited file against the repository rules.
Path-scoped rules in `.claude/rules/` load when you touch migrations, data access, the work queue, tests or the API.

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
criterion); `migration-reviewer` on `migrations/current.sql` (parts 2–4); `npx graphile-migrate commit`.
Acceptance:
- [ ] A5 criteria proven: late commit delivered with no gap; restore- and migration-origin entries appear; no personal
      data in entries; expired cursor → cursor_expired (410 at the API in S17-07); sequencer runs while paused.
- [ ] Outbox: event and consumer items commit or roll back with the change; consumers run once.
- [ ] Five consecutive green runs; `docs/status/PROOFS.md` A5 row updated with evidence.
- [ ] Migration committed (hash), catalog check OK, `migrations/current.sql` empty.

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
