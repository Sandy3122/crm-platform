# Stage 17 — Foundation and Proofs (build mode) — status and handover

Status: IN PROGRESS (started 2026-10-16). Development readiness: NOT READY (most list (a) proofs not run).
Scope: `docs/knowledge/claude/10b_CRM_STAGE_STATUS_STAGE15-.md` "Stage 17". Proof results: `docs/status/PROOFS.md`.

## Context check (2026-10-16)

- Q-054 repository: not created; work is in a local git repository; push when GitHub is connected.
- AWS accounts: not created; list (b) waits.
- Clinic inputs: the owner holds all access and data; each is collected at the milestone that needs it. No real
  patient data in development or test; for Ledsak only column headers or made-up rows.
- Q-053 accepted (India and UAE packs at launch). Q-052 later (billing milestone).

## Done

- [x] PADR-069 stack choices and the work-queue spike (own dispatcher chosen; pg-boss 12 fails tenant isolation by
      construction and gives caps instead of fairness). `docs/decisions/05f_CRM_DECISIONS_STAGE17-.md`,
      `spikes/work-queue/README.md`.
- [x] Testing own-words check (3/4, counted).
- [x] Repository skeleton, tooling, CI workflow with the PADR-057 C release gates (`.github/workflows/ci.yml`),
      local CI runner (`npm run ci`).
- [x] Cluster bootstrap (roles), migration 000001 (committed) and `migrations/current.sql` parts 2–4 (provisioner
      policies, idempotency update grant, work-item failures column, feed retention) — commit after A5 passes.
- [x] Data-access layer (`src/platform/db`), tenant provisioning, catalog check, repository rules.
- [x] Proof A1 (database part) and proof A3 — see PROOFS.md.
- [x] Work queue: registry, claims, worker pools, retries, dead letters, pause, timeouts.
- [x] Outbox (`src/platform/events`), change feed and sequencer (`src/platform/feed`), audit helper
      (`src/platform/audit`) — written; A5 not yet run.
- [x] Claude Code setup (CLAUDE.md, rules, settings and hooks, subagents, skills, master prompts).

## Next steps (in order)

1. [ ] Run proof A5 five times; fix what fails; then `npx graphile-migrate commit` for parts 2–4 (after
       `migration-reviewer`).
2. [ ] Own-words check: **Observability** (before telemetry).
3. [ ] Telemetry: platform logger (pino; event codes; allow-listed fields; central redaction), metric and trace
       helpers; `tools/checks/privacy-scan.ts` over app logs, PostgreSQL logs (`log_error_verbosity = terse`) and
       Keycloak events; proof A11.
4. [ ] Own-words check: **liveness** (before health endpoints).
5. [ ] HTTP layer (Fastify): liveness (process only) and readiness (database reachable, schema in the supported
       range); request pipeline (session cookie `s1.<tenant>.<secret>` or bearer token → tenant transaction →
       Membership or service-client check); RFC 9457 errors; Idempotency-Key in the write's transaction; rate
       limits; `api/openapi.yaml` and generated types; A1 API part (byte-identical 404).
6. [ ] Identity: Keycloak realm for CI (`quay.io/keycloak/keycloak:26.8.1`), OIDC login with openid-client,
       sessions (inactivity ≤ 1 h, overall ≤ 24 h), tenant switch re-checks the Membership; proof A2.
7. [ ] Locale component and the India and UAE country packs (time zone, currency, calling code, formats,
       emergency number, holidays, WhatsApp storage region); values that are legal in nature (age of majority)
       marked for the owner's team to confirm; tests per pack including daylight-saving rules.
8. [ ] Minimal shared components the remaining proofs need: permission catalogue and enforcement point, field
       catalogue, plan-limit check, cache-key helper, search-table interface, trigger/action and rollup registries,
       booking system-of-record selector.
9. [ ] Proofs A4, A6, A7, A8, A9, A10 on those components (each with its criteria from claude/14 §2(a)).
10. [ ] Connect GitHub (Q-054), push, and record the first green GitHub Actions run (gitleaks, CodeQL, oasdiff,
        Keycloak service included).
11. [ ] `/stage-close 17`.

## Own-words checks (Stage 17)

| Date | Topic | Choice | Score | Counted | Missed |
|---|---|---|---|---|---|
| 2026-10-16 | Testing (missing FORCE on a new table) | B (correct) | 3/4 | yes | Why behavioural tests running as crm_app cannot see it (always under RLS); FORCE does not stop superusers or BYPASSRLS roles |
| — | Observability | — | — | — | — |
| — | Liveness | — | — | — | — |

## Findings so far (keep for the stage close)

- Spike: the lock step of a claim must repeat the full eligibility rule (READ COMMITTED re-check), or a second
  dispatcher re-claims live work; fair order is least-recently-served tenant within a priority class.
- A3: a pool must claim only the kinds it has registered (rolling deploys).
- Kysely 0.29 refuses statements on a finished transaction; pinned by an A1 test.
- Standard policy form uses `nullif(current_setting('app.tenant_id', true), '')` (05f implementation note).
- The change-feed watermark (`pg_snapshot_xmin`) is cluster-wide: a long transaction anywhere delays numbering for
  every tenant; mitigated by statement and idle-transaction timeouts and the 60 s alert.

## Owner-decision list (draft, finalised at the stage close)

1. Confirm PADR-069 (stack choices and the own dispatcher). Recommendation: yes.
2. Correction to PADR-069 item 2: TypeScript 5.9.3 instead of 6.0, because openapi-typescript 7.13 only supports
   TypeScript 5.x; move up when the tools support it. Recommendation: yes.
3. Create the GitHub repository and connect it (Q-054). Needed for CI.
4. Create the AWS accounts (production, non-production, backup; Hyderabad enabled) when ready, for list (b).

## Environment notes

- The Stage 17 workspace could not reach Docker Hub, Quay, Maven Central or nodejs.org; it ran PostgreSQL 18.4 from
  npm-packaged binaries and Node.js 22.22. On a developer machine use `docker compose up -d` (PostgreSQL 18 and
  Keycloak) and Node.js 24 LTS.
- Table types in `src/platform/db/schema.ts` are hand-written; switch to generated types (kysely-codegen) once
  the M0 schema settles.
