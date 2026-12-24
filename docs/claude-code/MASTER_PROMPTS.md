# Master prompts for Claude Code (and other agentic tools)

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
2. Read GitHub's last run on main. Compare the result with "Known red gates" in docs/status/STAGE17.md. Tell me in plain words what is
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
  approval, code with tests, static checks and touched tests, subagent review, full run on GitHub, evidence in the task file, commit with my approval.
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

Read docs/status/STAGE17.md and docs/build/TASKS-S17.md. Read GitHub's last run on main first and report anything red.
Then work through the task file with /next-task, one task at a time, in order (S17-01 run A5 and commit the
migration; S17-02 Observability check; S17-03/04 telemetry and A11; S17-05 liveness check; S17-06 to S17-09 HTTP
layer, A1 API part, idempotency, identity and A2; S17-10 locale packs; S17-11 shared components; S17-12 to S17-17
proofs A8, A4, A6, A7, A9, A10; S17-18 GitHub when I have created the repository; S17-19 stage close).
For each task: context-scout brief, the own-words gate when the task has one (ask, then wait for my answer), a plan
for my approval, code with tests, static checks and touched tests, the reviewers, the full run on GitHub, evidence in the task file, commit with my approval, and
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
accessibility, RTL, tokens; recorded in apps/web/COMPONENTS.md). For every UI task: static checks, touched tests, /ui-check, and the
ui-reviewer subagent; look at the screenshots yourself. Never put real patient data in fixtures, screenshots or
prompts, including the 21st MCP. Do not touch backend code; UI0-09 waits for S17-07 and S17-09.
Finish with UI0-11: reviews, PADR-070 updated with the base choice, and ONE owner-decision list.
```

---

## 3. Stage 17b — AWS proofs (list b), once the accounts exist

```text
Start Stage 17b — AWS proofs (list b). The AWS accounts now exist: production, non-production and backup under AWS
Organizations, with Hyderabad (ap-south-2) enabled.

Read CLAUDE.md, docs/knowledge/claude/14_CRM_LAUNCH_BUILD_PLAN.md section 2(b), PADR-055, 057, 058, 059, 060. Work in the NON-PRODUCTION account only unless a step says
otherwise, with synthetic data only.

1. Write Terraform for the non-production environment (PADR-055 C, D): RDS PostgreSQL 18 Multi-AZ in ap-south-1 with
   the allowed extensions, customer-managed KMS keys for copied backups, the backup account vault with Vault Lock in
   governance mode, CloudWatch, no RDS Proxy. Show me the plan before applying anything.
2. Run B1 (RDS role checks and A1 on RDS), B2 (scripts under the RDS locale), B3 (AWS Backup and Vault Lock),
   B4 (cross-Region restorable-time lag), B5 (retired: the AI region guard was removed, PADR-072), B6 (zone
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
Start milestone M1 — Core records. The M1 entry rule of PADR-073 is met (every "now" gap closed; each open proof gap
is tied to a milestone task in docs/status/PROOFS.md "Open gaps and where they close").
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
057, 072, 022, 035, 040, 043, 061. Verify the models and providers currently offered before naming any model; no region
restriction applies to AI (PADR-072), and one end-to-end call per allowed provider path must work.
Begin with /own-words-check AI architecture (a fully hijacked patient assistant; what the bound assistant actor limits), and wait for my answer.
Then run /plan-milestone M13: write docs/build/TASKS-M13.md from the scope below and stop for my approval
before any code. Build sessions then use /next-task.
Scope: build the AI gateway with the allow-list as code, metering, interaction records without content; staff assist; the
patient assistant bound to one Contact with fixed actions (propose → validate → confirm → execute), slots from the
Location's system of record with a reservation, the output validator, hand-off with the clinic's number and the
Location country's emergency number, never clinical advice or triage; knowledge-set screens; disclosure in the tenant's
languages; AI permissions, allowance and rate. Everything off by default. Pool (e) at 0 copies.
Exit: the AI proof suite green in CI against a stub model; an end-to-end call per allowed provider path on synthetic data before any real provider; switching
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
work only on that task on branch task/<task id>, follow its acceptance criteria, run the static checks and the touched tests until green (the full run is GitHub's, on the pull request), write
the evidence under the task, and stop. Do not touch migrations/current.sql unless the task is a migration task.
```
