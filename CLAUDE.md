# CLAUDE.md

@AGENTS.md

## Modern web practices (mandatory)

For any HTML, CSS, or client-side JS work (UI components, layout, animation, forms, accessibility, performance, web
APIs), run the `modern-web-guidance` skill first, before writing code: `search` for the capability, then `retrieve` the
matching guides.
- Prefer native platform features over libraries and legacy patterns.
- Use the guide's fallbacks instead of heavy polyfills.
- Do not add a dependency for something the platform now does natively without checking the guide first.
- Modernize legacy code only when it is in scope for the current task.
- Skip the skill for backend, infrastructure and tooling work.

## Claude Code specifics

This project is built mainly with Claude Code (Claude Max). Everything above applies; this part adds the tooling.

Session loop (details in `docs/build/WORKFLOW.md`):
1. Start with `/next-task` (or `/plan-milestone <M>` when a milestone has no task file yet). For anything larger than
   a small fix, plan first in plan mode and get the owner's approval before editing.
2. Implement one task with its tests; run the static checks and the touched test files
   (the full run is on GitHub, on the pull request).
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
- `/orchestrate` runs the whole loop with one agent per role (`task-checker`, `plan-approver`, `test-writer`,
  `backend-builder` / `frontend-builder`, the reviewers above, `repo-steward` for commits and pull requests); the
  checks come from `node tools/orchestrate/run.ts` at no token cost. See `docs/build/ORCHESTRATION.md`.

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
