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
