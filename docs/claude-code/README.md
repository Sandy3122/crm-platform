# Building this CRM with Claude Code — setup and guide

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
   working session is just `/next-task`. For the UI, open a second session and paste prompt 2b (UI0).
8. When Claude Code starts, approve the project MCP servers (`shadcn`, `playwright`) and check them with `/mcp`.
   Optional for 21st.dev: create a free account and API key at https://21st.dev/mcp, put it in your environment as
   `API_KEY_21ST` (never in the repository), and add the 21st MCP for yourself:
   `claude mcp add --transport http 21st https://21st.dev/api/mcp --header "x-api-key: $API_KEY_21ST"`.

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
