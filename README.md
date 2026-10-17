# CRM platform

Multi-tenant, configurable, API-first CRM (first vertical: dental and healthcare). One modular-monolith backend in
TypeScript on Node.js, PostgreSQL 18 with row-level security, deployed on AWS India.

First run after downloading (details: `docs/claude-code/README.md`):
```
npm ci
docker compose up -d
npm run setup:dev
claude                      # then paste prompt 0 from docs/claude-code/MASTER_PROMPTS.md
```

- Start here: `CLAUDE.md` (rules and commands) and `docs/claude-code/README.md` (setup with Claude Code).
- Current status: `docs/status/STAGE17.md`; proof results: `docs/status/PROOFS.md`.
- Decisions: the claude.ai Project Knowledge (snapshot in `docs/knowledge/`) and `docs/decisions/`.
- Master prompts for every remaining stage and milestone: `docs/claude-code/MASTER_PROMPTS.md`.

Synthetic data only outside production. Legal matters belong to the owner's team.
