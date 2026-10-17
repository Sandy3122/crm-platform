# CRM Stage Status — Part 2 (Stage 15 onward)

> Structure note (2026-10-15, Stage 16, explicit change, not silent). `claude/10_CRM_STAGE_STATUS.md` (Stages 00–14, the completion rule, working rules and method) is left unchanged; this file holds Stage 15, Stage 16, the next stage and the current status. This file is the later record: its "Current Stage" replaces the one in 10. The Stage Completion Rule, the Working Rule (own words) and the Working Method in 10 still apply.

## Stage 15 — Final Architecture Audit
Status: COMPLETE — CONDITIONAL (2026-10-13 to 2026-10-14, deep mode, multiple choice at the learner's request). Conditions met in Stage 16: the owner answered the decision list (2026-10-14); the Needs Review carry-overs were re-checked in own words (Stage 16 checks 1–5).
Result:
- Counted own-words answers: Q1 3/4, Q2 3/4, Q2b 3/4, Q3 MCQ 2.5/4, Q3b MCQ 3/4, Q4 MCQ 3/4; Q3 not counted (another tool). Load Balancing first assessed at 2/4 (scores in claude/06b).
- Owner decisions: PADR-054 amendment approved (holding reply with clinic and emergency numbers; emergency triage never autonomous).
- Owner facts: Q-002, Q-016, Q-017, Q-030, Q-044, retargeting scope (claude/05e §2.8, claude/08b).
- Independent review of PADR-057, 058, 059: 12 findings, five HIGH; all fixes accepted on 2026-10-14 (claude/05e §2.7).
- Research: R-025 (claude/07b).
- The temporary checkpoint claude/13 was merged into claude/05e, 06b, 07b, 08b and this file in Stage 16 and deleted.

## Stage 16 — Development Blueprint
Status: COMPLETE (2026-10-14 to 2026-10-15, fast mode, decisions). Development readiness: NOT READY (proofs not run).
Result:
- Context check: Stage 15 decision list answered (all 26 Proposed decisions accepted subject to an independent review; PADR-029/042 change and review fixes accepted; on-call promise = business-hours response, best effort at night). Unite and clinic matters reported "set" by the owner, with mentor-default lists to be confirmed at setup. AWS accounts: later.
- Owner direction (2026-10-14): country-neutral SaaS for any country; main market India and other countries; the Dubai group is one customer; Unite is one integration; one production deployment; multi-tenant = one database (PADR-003); tenant = the customer business.
- Standing owner rule (2026-10-14): legal and regulatory matters belong to the owner's team; the product ships compliance mechanisms as settings; no legal gate in the architecture work.
- Decisions: 26 Proposed decisions accepted with consolidated readings after an independent review (3 HIGH resolved as product settings, 17 with consolidation notes, 6 as recorded); new PADR-060 (one country-neutral production deployment), PADR-061 (Scheduling as booking system of record when a Location has no booking connection), PADR-062 to PADR-067 (notification types and cutover; first sync baseline; campaigns; workflow additions and confirm-by-reply; platform billing; import tooling with the erasure fingerprint), PADR-068 (TypeScript and React; responsive web first); amendments to PADR-013, 041, 042, 048, 051, 052, 053, 054, 055, 057, 058, 059 and the PADR-031 reading. Totals: 68 Accepted, 0 Proposed.
- Structure: 05 re-organized into readable files (index, 05a–05e, Part 2); Part 1 retired; research Part 2 (07b), assessment Part 2 (06b), open questions Part 2 (08b) and this file created; blueprint 09 written from Accepted decisions; launch build plan claude/14 written.
- Own-words checks (all counted): API contract shape 3/4; loop protection 1.5/4 then re-check 3/4; blast radius 3/4; custom fields 3/4; load balancing 3/4. Load Balancing 2 → 3. Gaps found by the checks were fixed in the design (05e §12.1).
- Research: R-026 (India DPDP status; WhatsApp local-storage countries; RDS PostgreSQL 18 extensions).
- Critical gap remaining: no proof has run (claude/06b).

Stage 16 owner decisions (one list) — all answered 2026-10-14/15 (claude/05e §3, §12). Owner actions still open are in the Current Stage below.

## Stage 17 — Foundation and Proofs (build mode)
Status: IN PROGRESS (started 2026-10-16). Code is written at the owner's explicit request for the foundation and proofs.
Purpose: turn the blueprint into a running foundation and prove the risky mechanisms before full feature development.
Scope (unchanged from Stage 16):
1. Stack choices inside PADR-068, recorded as a decision: backend framework, data-access layer that wraps every statement in the tenant-transaction helper, migration tool, test runner, OpenAPI tooling, and the work-queue implementation (own dispatcher or a library that meets every PADR-049 rule — decided by a short spike).
2. Repository and CI: PostgreSQL 18 in CI; lint, type checks, tests; the release gates of PADR-057 C wired from day one.
3. Milestone M0 foundation (claude/14 section 3): roles and grants (owner/migration, crm_app, crm_dispatcher), RLS scaffolding with ENABLE + FORCE + standard policy and CI checks, the tenant-transaction helper, request tenant resolution with the per-request Membership check (Keycloak locally), error format and idempotency layer, the work table and dispatcher with pools, the outbox and change-feed sequencer, audit log, the locale component skeleton, telemetry helpers with the privacy test.
4. Local proofs (claude/14 section 2(a)), each with a pass/fail record in claude/06b: tenant isolation suite; work queue; workflow on a controllable clock; change-feed late commit; reporting in primary-read mode; search; double-booking exclusion constraint; Unite simulator scenarios; inbound pipeline; telemetry privacy test.
5. AWS proofs (section 2(b)) only after the owner creates the accounts.
6. Own-words checks before the related build items: Testing, Observability, liveness.
Exit: development readiness re-evaluated — READY for full feature development when every local proof passes and no critical gap remains; production go-live still needs list (b).

Progress (2026-10-16):
- Context check: Q-054 repository not created (work in a local git repository; archive delivered); AWS accounts not created; clinic inputs held by the owner and supplied at each milestone (owner fact); Q-053 accepted (India and UAE packs at launch); Q-052 later.
- Done: PADR-069 recorded (claude/05f) with the work-queue spike (own dispatcher chosen; pg-boss 12 fails tenant isolation by construction and gives caps instead of fairness); Testing own-words check 3/4 counted; repository, CI workflow with the PADR-057 C gates, local CI runner; migration 000001 and the current migration parts 2–4; the data-access layer; catalog and repository checks; work queue; outbox, change feed and audit helpers (written).
- Proofs: A1 PARTIAL (database part passes, 38 tests; API part waits for the HTTP layer); A3 PASS at platform level (12 tests, stable over 5 runs); A5 FAIL on its first run 2026-10-17 (4 of 7 tests pass; S17-01); the others not started (claude/06b).
- Owner goal recorded (2026-10-16): build the whole product with Claude Code (Claude Max) and other agentic tools. The repository now carries the complete context: a byte-exact snapshot of this Project Knowledge (`docs/knowledge/`), a generated decision locator and document map (`docs/architecture/`), `AGENTS.md` for every agent with `CLAUDE.md` importing it, subagents, slash commands, hooks, the operating model (`docs/build/WORKFLOW.md`) and the Stage 17 task queue (`docs/build/TASKS-S17.md`, 19 tasks with acceptance criteria). Record copy and master prompts: claude/15. Further Stage 17 work continues in Claude Code with `/next-task` (claude/15 Part C §2).
- Owner direction (2026-10-17): "The UI should be very clear and very professional, and we should use the latest components from 21st.dev and shadcn." Recorded as PADR-070 (PROPOSED; claude/05f §3): shadcn/ui as the owned foundation, 21st.dev as a vetted secondary source, a Vite single-page app, a design system with designed states and client-side privacy rules, UI release gates, and a UI foundation track UI0 (`docs/build/TASKS-UI0.md`) alongside Stage 17. New open question Q-056 (staff-UI languages at launch). Repository additions: `docs/ui/DESIGN_SYSTEM.md`, `docs/ui/COMPONENT_POLICY.md`, `ui-reviewer` subagent, `/add-ui-component` and `/ui-check`, shadcn and Playwright MCP servers.
- Done 2026-10-17: one-command developer setup (`npm run setup:dev`), first-run guide and prompt 0 (claude/15).
- New finding 2026-10-17: high advisory GHSA-vfj7-8cjw-p6xm in a development-only dependency (braces via graphile-migrate; no fix published) turns the audit gate red; owner decision 9 (recommendation: a dated exception), task S17-20.
- Not yet done: A5 fix; Observability and liveness own-words checks; telemetry and A11; HTTP layer and the A1 API part; identity and A2; locale packs; shared components for A4, A6–A10 and those proofs; first GitHub Actions run; stage close.

## Current Stage

Stage: 17 — Foundation and Proofs (build mode) — IN PROGRESS (2026-10-16).
Current status: development readiness NOT READY (list (a) proofs incomplete: A1 partial, A3 pass, A5 fail, others not started).
Next: continue Stage 17 in Claude Code (claude/15 Part B §2), starting with prompt 0 (first session on a new computer), then S17-01 (fix A5).

Next actions (owner):
1. Create a private code repository (for example on GitHub) and connect it, so the history can be pushed and CI can run (Q-054).
2. Set up Claude Code on your computer (claude/15 Part A), unpack the repository archive (it already contains this Project Knowledge), run `/gates`, then paste the master prompt and the Stage 17 continuation prompt; afterwards a working session is `/next-task`.
3. Create the AWS accounts when ready: production, non-production and backup under AWS Organizations; enable Hyderabad (needed only for proof list (b)).
4. Business input when convenient: payment provider per market (Q-052); staff-UI languages at launch (Q-056); product name and logo for the staff UI; PADR-070 acceptance.
5. Unite: forward their answer to the Finance questions (consume-once handling, Q-055) when it arrives.
6. Clinic inputs at the milestone that needs each: WhatsApp number and Meta access (Q-042, Q-043); the clinic's written agreement for the controlled Unite proof (Q-046); peak numbers (Q-051); assistant content (Q-049); Ledsak column headers only (Q-020/Q-031); confirmation of the mentor-default message list and automations at setup.
