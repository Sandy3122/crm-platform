# Claude Code setup for this repository

Everything Claude Code needs is in the repository; nothing has to be configured by hand except your own machine.

## What is included

| Piece | Where | What it does |
|---|---|---|
| Project instructions | `CLAUDE.md` | Role, source of truth, non-negotiable architecture rules, commands, definition of done. Loads in every session. |
| Path-scoped rules | `.claude/rules/*.md` | Extra rules that load only when Claude works on matching files: migrations, data access, work queue, tests and proofs, API and privacy. |
| Permissions | `.claude/settings.json` | Allows the gate commands; asks before commits, pushes, migration commits, edits to release gates, CI, infra and `.claude/`; denies reading `.env`, editing committed migrations and force-pushes. |
| Safety hooks | `.claude/hooks/*.mjs` | Block edits to committed migrations, `.git`, the lock file and environment files; block commands that reach production, call the consume-once Unite Finance API, grant BYPASSRLS, set the tenant setting by hand, force-push, skip hooks or drop non-test databases; after every edit, format the file and apply the repository rules to it. Written in Node, so they work on Windows, macOS and Linux without `jq`. |
| Subagents | `.claude/agents/*.md` | `isolation-auditor`, `migration-reviewer`, `independent-reviewer`, `decision-recorder`, `proof-runner`. |
| Slash commands | `.claude/skills/*/SKILL.md` | `/continue-build`, `/own-words-check`, `/new-tenant-table`, `/new-work-kind`, `/run-proof`, `/record-decision`, `/gates`, `/stage-close`, `/sync-knowledge`. |
| Master prompts | `docs/claude-code/MASTER_PROMPTS.md` | The master prompt, Stage 17 continuation, AWS proofs, milestones M1–M14, utility prompts. |
| Status | `docs/status/STAGE17.md`, `docs/status/PROOFS.md` | Where the stage stands, next steps, proof results with evidence. |
| Knowledge snapshot | `docs/knowledge/` | Copies of the claude.ai Project Knowledge (fill it once — see its README). |

## One-time setup on your computer

1. Install Node.js 24 LTS and Git. On Windows, Git for Windows is recommended so Claude Code can use Git Bash.
2. Install Claude Code (official instructions: https://code.claude.com/docs/en/setup):
   - macOS, Linux, WSL: `curl -fsSL https://claude.ai/install.sh | bash`
   - Windows PowerShell: `irm https://claude.ai/install.ps1 | iex`
   - then `claude --version`, and `claude doctor` for a health check. Claude Code needs a Pro, Max, Team, Enterprise
     or Console account.
3. Unpack the repository archive (it contains the full git history), open a terminal in it and run `npm ci`.
4. Start PostgreSQL 18:
   - with Docker: `docker compose up -d`, then use `.env.docker.example`;
   - without Docker: install PostgreSQL 18 yourself with an `en_US.UTF-8` locale and adapt `.env.local.example`.
5. Load the environment and bootstrap: copy the example to `.env.local` (git-ignored), export it
   (`set -a; . ./.env.local; set +a` in Bash), then `node tools/db/bootstrap.ts` and `npx graphile-migrate watch --once`.
6. Fill `docs/knowledge/` from the claude.ai project (see `docs/knowledge/README.md`) and commit it.
7. Run `claude` in the repository root, then `/gates`. Everything should pass except the steps listed as not done in
   `docs/status/STAGE17.md` (proof A5 has not been run yet).
8. Paste prompt 1 (master prompt), then prompt 2 (Stage 17 continuation) from `MASTER_PROMPTS.md`.

## When GitHub is connected (Q-054)

Create a private repository, then ask Claude Code with the "Connect GitHub and run CI" utility prompt. For an
organisation account, gitleaks needs a free licence key in the repository secret `GITLEAKS_LICENSE`. Make the
"release gates" job a required check on `main`.

## Keeping the claude.ai project in step

Claude Code cannot write to the claude.ai project. At the end of each stage, `/sync-knowledge` writes whole updated
documents to `docs/knowledge-updates/` with a README saying which project files to replace. Upload them, then let
Claude Code refresh `docs/knowledge/`.

Official references (read 2026-10-16): memory and rules https://code.claude.com/docs/en/memory, skills
https://code.claude.com/docs/en/skills, subagents https://code.claude.com/docs/en/sub-agents, hooks
https://code.claude.com/docs/en/hooks-guide, settings https://code.claude.com/docs/en/settings, setup
https://code.claude.com/docs/en/setup.
