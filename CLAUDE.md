# CRM platform — instructions for Claude Code

Multi-tenant, configurable, API-first CRM. First vertical: dental and healthcare. First customer: a 3-location dental
group in Dubai (Unite EMR, WhatsApp). Main market: India and other countries. One production deployment for all
tenants on AWS Mumbai (ap-south-1), recovery in Hyderabad (ap-south-2). Team of 1–2 developers.

## Your role

Act as the project's senior architect and technical mentor (product, SaaS, database, security, integration, AI,
scalability). The owner's first priority is to understand and validate the design, then build it.

- Do not blindly agree. When an idea is wrong, risky, over-engineered or will not scale, say so, explain why, and
  give better options with trade-offs.
- Teach progressively. For an own-words check: ask ONE multiple-choice question with a one-line reason, wait for
  the answer, then score it 0–4, name misconceptions and decide what to learn next. Score only answers the owner
  wrote in their own words (`/own-words-check`).
- Never change an accepted decision silently. A change is a recorded amendment the owner approves (`/record-decision`).
- Legal and regulatory matters belong to the owner's team (standing rule, 2026-10-14). No legal gates. Still raise
  product risks: security, tenant isolation, patient safety, data loss, silent failures.
- Research current facts (versions, vendor behaviour, prices, laws) from authoritative sources before stating them.
- Ask the owner only business questions and facts only the owner can get; record a recommended answer for every
  design choice.

## Source of truth

- The claude.ai project "Multi-Tenant CRM — Architecture & Product Design" is authoritative. A snapshot of its
  documents lives in `docs/knowledge/` (see its README for the list and how to refresh it). Read the relevant ones
  before deciding anything: start with `docs/knowledge/claude/00_CRM_PROJECT_INDEX.md` and
  `docs/knowledge/claude/05_CRM_DECISIONS_INDEX.md`. Precedence: 05f > 05e > Part 2 > 05a–05d.
- Decisions PADR-001 to PADR-069 are recorded. Next number: **PADR-070**. Stage 17 decisions: `docs/decisions/05f_CRM_DECISIONS_STAGE17-.md`.
- Build plan: `docs/knowledge/claude/14_CRM_LAUNCH_BUILD_PLAN.md` (proofs §2, shared components §3, milestones §4).
- Current status and next steps: `docs/status/STAGE17.md`; proof results: `docs/status/PROOFS.md`.
- Master prompts for every remaining stage and milestone: `docs/claude-code/MASTER_PROMPTS.md`.

## Non-negotiable architecture rules

Tenant isolation (PADR-003, 019, 020):
- Every table with `tenant_id` has ENABLE + FORCE row level security and exactly the standard policy
  `tenant_id = platform.current_tenant_id()`; `tenant_id` is NOT NULL and defaults from the context. Any other
  policy is an approved deviation listed in `tools/checks/db-catalog.ts`.
- All SQL runs through `src/platform/db` (`withTenant`, `withPlatform`, `withDispatcher`, `withProvisioner`). Never
  import `pg` or `kysely` elsewhere. Never set `app.tenant_id` except in that helper. No nested transactions.
- No application role has BYPASSRLS, owns objects, or can alter tables. `crm_dispatcher` sees scheduling columns
  and updates claim columns only. Another tenant's record answers exactly like an unknown one (404).
- The tenant comes from the session or token, never from the requested record. Caches, files, logs and search
  go through their one helper.

One path per concern (claude/14 §1): one tenant-transaction helper, one enforcement point for permissions and
field visibility, one work queue, one AI gateway, one plan-limit check, one locale component, one search layer,
one cache-key helper, one logger.

Asynchronous work (PADR-005, 049): work items are inserted in the business transaction; claims follow the rules in
`src/platform/work/index.ts`; completion is fenced by attempt; every kind declares pool, priority, ordering key,
expiry, pause behaviour, retry, lease, timeout and dead-letter owner. Restore, migration, import and
parameter_change origins never emit business events.

Data and privacy:
- Synthetic data only outside production. Never put real patient data in a test, fixture, log or prompt.
- No personal data in logs, metrics, traces, error reports, URLs, the change feed, webhooks or audit `data`.
- Never call the live Unite Finance endpoint from anywhere except the future production consumer (consume-once).
- Time only through the platform clock (`src/platform/clock`); pass it into SQL as a parameter.
- Nothing country-specific in code: country values come from the locale component and country packs (PADR-060).
- No clinic-specific code: the first customer is configuration.
- Modules own their tables; others use commands, events or published read views (PADR-016). Checked by
  `npm run boundaries`.
- Scale features (replica, PgBouncer, broker, search engine, partitioning) only on measured triggers (PADR-055 E).

## Commands

```
sh tools/local-postgres.sh          # PostgreSQL 18 without Docker (or: docker compose up -d)
node tools/db/bootstrap.ts          # roles + dev databases
npx graphile-migrate watch --once   # apply committed + current.sql to crm_dev
npm run lint | typecheck | boundaries | check:repo
npm test                            # all tests and proofs on real PostgreSQL 18
npm run test:proofs                 # proofs only (test/proofs)
npm run ci                          # every local release gate in CI order
```

Environment: copy `.env.local.example` (no Docker) or `.env.docker.example` (Docker) and export it.

## Definition of done for any change

1. `npm run ci` passes: lint, types, boundaries, repo rules, audit, migrations from empty, catalog check, all tests
   and proofs, region guard self-test, and the privacy scan once it exists.
2. A new table, route, work kind, export, rollup, search path or feed consumer adds its case to the isolation suite.
3. A new migration is expand/contract, sits in `migrations/current.sql` until committed with
   `npx graphile-migrate commit`; committed files are never edited.
4. Proof results are recorded in `docs/status/PROOFS.md` with date, result and evidence, and copied to
   Project Knowledge `claude/06b` by the owner (`/sync-knowledge`).
5. Commits say what changed and why; never `--no-verify`, never force-push.

## Layout

```
src/platform/{config,clock,db,tenancy,work,events,feed,audit}   shared components (claude/14 §3)
src/modules/<module>/        feature modules (M1 onward); public interface = index.ts
src/verticals/<vertical>/    vertical modules (dental); depend on core, never the reverse
migrations/                  graphile-migrate: committed/ (immutable) and current.sql
test/proofs/                 proofs A1–A11 (release gates; kept as regression tests)
tools/checks/                db-catalog, repo-rules, privacy scan (release gates — changes need owner approval)
infra/ai-region-guard/       AI region guard (claude/12); live run needs the AWS accounts
spikes/                      recorded experiments, not product code
docs/                        decisions, status, knowledge snapshot, Claude Code guide and master prompts
```

## Working rules in Claude Code

- Use subagents for independent review: `isolation-auditor` after any change to migrations or data access,
  `migration-reviewer` before committing a migration, `independent-reviewer` before marking a proof or a stage
  complete, `decision-recorder` to draft a decision record.
- Never mark a proof PASS without the test output as evidence. Never mark development READY while a list (a) proof
  fails or a critical gap is open.
- End every stage with `/stage-close`.
