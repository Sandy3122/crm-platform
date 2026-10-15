# CRM Launch Build Plan (Stage 16)

Status: Launch build plan, accepted with the Stage 16 decisions (drafted 2026-10-14; gaps resolved 2026-10-15, section 10). Written by the mentor.
Governing record: the accepted decisions PADR-001 to PADR-068 (index `claude/05_CRM_DECISIONS_INDEX.md`; precedence 05e > Part 2 > 05a–05d). The plan was drafted against PADR-001 to 061; the gaps it found (section 9.2) were decided on 2026-10-15 as PADR-062 to 068 and the safety additions (section 10), which govern where the plan text differs.

Reading rules:
- PADR numbers in brackets are the decisions each step follows.
- "MENTOR DEFAULT" marks lists and values the mentor proposed because the clinic's own lists are not available (owner instruction, 05e §3 item 4). All of it is tenant configuration (editable templates and settings), confirmed with the clinic at setup. None of it is code.
- Legal and regulatory matters belong to the owner's team (05e §1). The plan has no legal gates and no legal analysis. Product-quality gates stay: security, tenant isolation, patient safety, data loss.
- First customer: a 3-location dental group in Dubai (Unite EMR, WhatsApp, Ledsak CRM). It is one tenant with three Locations (PADR-060). Main market: India and other countries. Team: 1–2 developers.

Contents: 1 Build principles · 2 Proofs that gate development · 3 Early shared components · 4 Feature milestones · 5 Message cutover (Q-016) · 6 Starter automations (Q-044) · 7 Ledsak import · 8 Onboarding checklist · 9 Risks and Gaps found

---

## 1. Build principles

1. **One modular monolith.** One backend codebase. Module boundaries are checked in CI. Each module owns its tables; others use its commands, business events or published read views (PADR-008, 016, 034). No microservices; a module is extracted only on the PADR-008 triggers.
2. **One codebase, several deployments.** The same image runs as the API (at least 2 copies across zones) and as one worker deployment per pool (PADR-049, 055 A): (a) external writes and transactional messaging; (b) polling, inbox, sequencer, delivery status, workflow timers, periodic scheduler; (c) outbound webhooks; (d) bulk, imports, exports, reporting recomputes; (e) AI inference, 0 copies until AI is on. The frontend is a separate static deployment. Keycloak runs at least 2 copies. One PostgreSQL 18 serves every tenant (PADR-003, 060).
3. **Prove the risky mechanisms first.** The section 2 proofs run on the real shared components before feature work spreads. Order follows the cost of being wrong: isolation, work queue, workflows, change feed, reporting, search, the booking constraint, the Unite adapter. Proof code stays as the regression test.
4. **Everything country-dependent comes from the shared locale component** (PADR-060): country, currency, language and script, IANA time zone, default phone country, formats, emergency number, business hours, holidays, age of majority, WhatsApp storage region. Values are seeded from versioned country packs and edited within bounds. Locale-sensitive features are tested against at least two packs (05e §10).
5. **No clinic-specific code.** The Dubai group is configuration (PADR-001, 017). Unite is one adapter behind a per-Location booking connection (PADR-060, 061). A need that configuration cannot meet becomes a platform feature for every tenant, or waits.
6. **Registries with CI checks, not discipline**: work kinds, triggers and actions, rollup kinds, permissions, fields, RLS policies (PADR-003, 036, 040, 049, 051, 052).
7. **One path per concern**: one tenant transaction helper, one enforcement point, one work queue, one AI gateway, one plan-limit check, one locale component, one search layer, one cache-key helper, one logger (PADR-003, 040, 049, 054, 022, 060, 053, 020, 059).
8. **Synthetic data only outside production** (PADR-055 B). Live Unite calls only under the Q-046 controlled-proof rules, from the production deployment (05e §8).
9. **Time only through the platform clock interface**, so tests run on a controllable clock (PADR-051).
10. **Build switched off, not half-built**: AI until the PADR-054 gates pass; the revenue step until the Unite finance link is verified (Q-018).
11. **Scale only on measured triggers** (PADR-055 E): no replica, PgBouncer, shared rate-limit store, broker, search engine or work-table partitioning before its trigger.
12. **Small-team rules**: few, decisive, automatic tests (PADR-057 A); symptom-only paging (PADR-059 C); every environment from Terraform (PADR-055 C).

---

## 2. Proofs that gate full development

Each proof is an automated test or scripted drill with a pass/fail result recorded in 06 (PADR-057 B).

### 2a. Run locally and in CI on PostgreSQL 18 (no AWS needed)

Set-up: PostgreSQL 18 in a container (PADR-057 A2) with only the allowed extensions: pg_trgm, unaccent, btree_gin, btree_gist (PADR-055 C as amended, 05e §7). Locale set as close as possible to the RDS default (libc en_US UTF-8, PADR-053 Stage 13 note). Script behaviour is re-proven on RDS in B2.

| # | Proof | Pass criteria | Decisions |
|---|---|---|---|
| A1 | Tenant-isolation suite | **Roles:** the migration role owns every table; `crm_app` owns nothing, has no BYPASSRLS, TRUNCATE, ALTER or policy rights, and no DELETE on audit tables; `crm_dispatcher` has UPDATE on claim columns only; the inbound-router role reads routing identifiers only. **Policies:** every `tenant_id` table has RLS enabled, FORCE and the standard policy; a new table without them fails the build; plain `SET` of the tenant setting fails a CI check. **Pool:** through the application's real pool, Tenant A and B work alternate on one connection, with an error and a rollback midway; neither sees the other's rows; no tenant context returns nothing. **API:** another tenant's ID returns a 404 byte-identical to an unknown ID. Coverage grows with each feature (routes, background items, webhooks, search, exports, rollups, feed, AI retrieval). Release gate. | 003, 019, 020, 057 A4, C |
| A2 | Identity and revocation (Stage 05 carry-over) | A removed Membership is refused at the next request; a job started before removal delivers nothing; an e-mailed link after removal is refused; tokens carry no roles or permissions; a tenant switch re-checks the Membership; session timeouts hold. | 010, 019, 039, 044 |
| A3 | Work-queue proof | Worker killed after the external call (simulator), before recording: the reclaimed item is `outcome_unknown`, reconciles first, no duplicate appointment, no second confirmation. Fencing: an expired lease cannot record over the next worker. Ordering keys: two items with one key never run together (cancel + reschedule for one appointment). Fairness: one tenant's 10,000 bulk items do not delay another tenant's P0 confirmation beyond target (pool (a) oldest item < 30 s). Bulkhead: a 25-second webhook receiver delays no transactional send and no other endpoint, and is marked failing after the 15 s timeout. drop_after drops instead of sending late. Every work kind declares pool, ordering key, expiry, pause behaviour, retry policy, dead-letter owner (CI). | 049, 050, 005, 047, 022 |
| A4 | Workflow proof, controllable clock | A reschedule found by polling moves the anchored reminder (one reminder, new slot only). Cancel-and-recreate (grace hold, rebook link, reason `rebooked`) starts nothing. Restore-, migration- and import-origin writes and replayed requests start nothing. Two workflows that feed each other stop at the origin rule; opted-in chains stop at depth 3; the circuit breaker pauses a runaway workflow. A step retried after a crash sends once (execution key). Every trigger and action declares guard, expiry and idempotency key (CI). | 051, 046, 027, 016 |
| A5 | Change-feed late commit | A slow transaction that commits after a later one is still delivered (no gap). Restore- and migration-origin entries appear. No personal data in entries. Expired cursor → 410. Sequencer runs while a tenant is paused. | 043, 049 |
| A6 | Reporting, primary-read mode | No replica at launch: recomputes read published views on the primary, pool (d) only, concurrency 1 per tenant and 2 per copy, 30 s statement limit, "data as of" = transaction time (05e §7). 300 changes to one key → one recompute. Unchanged invoice re-read dirties nothing. Restore + rebuild reproduces the funnel with no events. A late rebook link moves revenue between periods. Revenue omitted (never 0) without revenue.view on dashboards, shared dashboards, drill-down, portfolio view. A closed referral month never changes. Every rollup kind declares its dirtying events (CI). | 052 (amended), 034, 018, 038 |
| A7 | Search proof | No health-tier result, count difference, snippet or suggestion without the health permission; a holder finds it; a named-field filter → 403. Out-of-scope and other-tenant records never appear or count. Held records only in the audited held search. Erased people not found after erasure, nor after restore + rebuild; the name sweep lists records that mention them. Name variants match (Mohammed / Muhammad; Abdul Rahman / Abdulrahman; Indian names in English letters from the language pack). Phone formats normalized with the Location's default country find one Contact (UAE and India packs; last digits from 6). Arabic and at least one Indic script behave as word characters; search stays within the script. No search text in logs, URLs or telemetry. | 053 (amended), 036, 060 |
| A8 | Double-booking constraint under concurrency | Two concurrent overlapping bookings of one resource (buffers included): one wins, the other gets a clear conflict. Group capacity holds under a row lock. Overbooking only with `scheduling.overbook` and a reason. Reservations count, expire through a pool (b) item and free the slot. Recurring hours correct across daylight-saving changes for two packs. Attendance actions move the funnel on Scheduling-owned Locations and return 422 `field_owned_by_external_system` on Unite Locations. | 061, 027, 013 (amended) |
| A9 | Unite simulator scenarios | Failed or partial snapshot never diffed. Disappearing appointment → `missing_in_external`, reminder held, staff task, never auto-cancelled. Mass disappearance → not diffed, alert. Reschedule outside the window → missing then found. Cancel-and-recreate → strong match links (`rebooked`), weak match queued, no "cancelled" message in the grace hold. Create with lost response → reconcile finds it. Reschedule timeout × three fresh-read outcomes. Front-desk edit between read and write → conflict. Cancel after attendance → not sent. Unknown code → needs_attention. Unparseable date. Failed token refresh → connection paused, nothing retried blindly. Zone conversion per Location. Oversized response split. Same PIN at two clinics = two patients. Both versions of the contradicted vendor behaviours (CVI vs vanishing; partial vs full update) simulated. | 046, 047, 027, 006 |
| A10 | Inbound pipeline proof | Invalid signature rejected before storage. Unknown Page or number parked with identifiers only. A second tenant cannot connect a routed Page. Duplicate lead or message ID creates nothing. Lost webhook recovered by the sweep. Paused tenant's notifications stored. Hosted form rejects bad origins and over-limit sources. WhatsApp: re-categorized template blocks only its sends and creates deadline tasks; consent on the effective category; free-form only inside 24 h; opt-out stops marketing at once; click-to-WhatsApp referral stored as first touch. | 045, 048, 037, 035, 052 |
| A11 | Telemetry privacy test | After the suite runs, a scan of app logs, metric labels, traces, error reports, PostgreSQL logs (`log_error_verbosity = terse`) and Keycloak events (redacted) finds no phone or e-mail pattern, synthetic patient name, message text or search text. Release gate. | 057 A6, 059 A, 05e §2.7 fix 4 |

### 2b. Need AWS accounts

Accounts: production, non-production and backup under AWS Organizations; Hyderabad enabled (PADR-055 D, 058 B, 060).

| # | Proof or drill | Pass criteria | Decisions |
|---|---|---|---|
| B1 | RDS role checks | `crm_app` is not the owner, not a member of `rds_superuser`, has no BYPASSRLS (`pg_roles`); FORCE RLS holds; SET LOCAL through the app pool (no RDS Proxy); RLS overhead measured; A1 re-run on RDS. | 003, 055 D, 057 B |
| B2 | Scripts under the RDS locale | Arabic and each supported Indic script are word characters for pg_trgm and full-text search; name packs pass. | 053 (amended), 057 B |
| B3 | AWS Backup and Vault Lock | Backup supports the RDS PostgreSQL 18 instance and cross-account copy; snapshot-only rules; PITR and cross-Region replication stay under RDS; Vault Lock (governance in non-production) applies to copied-in recovery points; maximum retention 35 days; vault-copy page at about 26 h. | 058 B, C; 05e §2.7 fixes 1, 3 |
| B4 | Cross-Region restorable-time lag | API field confirmed (R-025); scheduled check of now − latest restorable time alerts at ≤ 60 min; measured lag written into PADR-058 A. | 058 A; fix 2 |
| B5 | AI region guard (claude/12) | SCPs, IAM allow-list, daily `guard_check.py`, CloudTrail `inferenceRegion` check run in non-production; output and `in.` model families recorded. Needed before any real AI provider is enabled. | 057 C, D; 056 |
| B6 | Zone failover drill | Multi-AZ reboot with failover; database back ≤ 5 min; app recovers unaided. | 058 A, E |
| B7 | Hyderabad drill at realistic size | Data seeded at projected size; restore into ap-south-2, built from code; RPO, RTO, manual steps and restore time vs size recorded. | 058 E; fix 9 |
| B8 | Load test at 3× peak | Q-051 numbers (until then PADR-055 E figures). Pass = API p95 ≤ 500 ms, search p95 ≤ 300 ms, pool (a) oldest < 30 s, reminders ≤ 5 min late, recompute burst does not raise API p95. | 057 A8 (amended), 055 E |
| B9 | Deploy test | Rolling deploy with expand/contract under traffic and workers; readiness = database reachable and schema in the supported range; unaffected by simulated vendor outages. | 055 F, 025 |
| B10 | Backup-account restore | Once before go-live (account-compromise path). | 058 E |
| B11 | Single-tenant restore drill | PITR copy-back by related record set; ledger honoured; no events; rollups and search rebuilt; skipped reminders re-armed once or listed for calls. | 058 D, 021 |
| B12 | AWS log-group privacy scan | Load balancer, WAF, RDS and Keycloak log groups hold no personal data. | 057 A6 (amended) |
| B13 | Alert path | Each page (mass deletion, region guard, vault copy, region lag, reminder lateness) reaches the on-call phone through a channel with no patient data. | 059 C |

B10–B13 come from the same accepted decisions; they are listed so nothing is left for launch week.

### 2c. The gate

- **Full feature development** (M1 onward) starts when every list (a) proof passes in CI. Section 3 components are built before and during list (a), because the proofs run on them.
- **Production go-live** needs every list (b) item passed and recorded in 06. Vault Lock compliance mode is considered only at the production gate, with the owner (PADR-058 B).
- Other go-live prerequisites (product quality): the five Unite proofs under Q-046 option B from the production deployment (cancel returns CVI; reschedule keeps the ID; one-field update leaves the rest; invoices and reversals carry the Appointment ID; one PIN at two clinics is two patients); Meta Tech Provider onboarding and app review; Q-042 and Q-043 settled; the import review queue under its threshold (section 7.7).
- The AI proof (PADR-054 gate 3) gates switching AI on, not launch, because AI ships off.

---

## 3. Early shared components

Built in this order. Rows 1–5 form a walking skeleton (an authenticated request reaching an isolated table). Rows 6–13 complete what the proofs need. Rows 14–17 enable workflows, reporting, bookings and AI.

| # | Component | Depends on | Why early | PADR |
|---|---|---|---|---|
| 1 | Repository and CI; module-boundary checks (no cross-module table access, no core-to-vertical imports); Terraform for dev/test in ap-south-1; platform clock; structured logger with no free-text field and central redaction | — | Boundary and privacy checks are cheap only from day one. | 008, 016, 055 C, 051, 059 A, 020 |
| 2 | Tenant transaction helper and RLS scaffolding: roles, standard policy, tenant_id default from context, expand/contract migration tooling, CI checks (RLS + FORCE + policy, banned plain SET, grants, no DELETE on audit) | 1 | Every later table is born isolated. Proof A1. | 003, 019, 025 |
| 3 | Portability adapters: storage, secrets, key use, e-mail, AI, dispatcher wake-up | 1 | Keycloak e-mail, files and the queue wake-up use them; retrofitting touches every caller. | 055 C, 016 |
| 4 | API gateway layer: authentication, tenant transaction per request, RFC 9457 errors with stable codes, Idempotency-Key in the write's own transaction, rate limits (tenant, client, reserved UI share), OpenAPI with breaking-change check | 2 | Every endpoint uses it; idempotency must share the first write's transaction. | 013, 016, 022, 044 |
| 5 | Identity: Keycloak realms per environment, passkeys, MFA for all staff on health-vertical tenants, SSO federation, OAuth clients (client credentials with tenant claim; PKCE), per-request Membership check, tenant switcher | 2, 3 | Nothing is testable without a session and a Membership. Proof A2. | 010, 039, 044, 019 |
| 6 | Shared locale component and country packs (versioned, operator-maintained, edited within bounds, tested per pack) | 2 | Phones, time zones, hours, holidays, emergency number, age of majority and storage region all read it. A hard-coded value found later is a hunt. | 060, 012, 028, 061, 054 |
| 7 | Field catalogue; custom field definitions; JSONB values validated through Platform | 2 | Filters, conditions, search tiers, exports and the enforcement point refer to fields only through it. | 036, 004, 017 |
| 8 | Permission catalogue and single enforcement point: platform permissions and scope types (Location, treating doctor, guardian, representative), tenant-composed roles, escalation rules, field visibility for every consumer | 5, 7 | Every read path calls one component; adding it later leaves leak paths. | 007, 040, 036, 033 |
| 9 | Work-kind registry, dispatcher, pools (a)–(e): SKIP LOCKED claims, leases, fencing, ordering keys, fairness, in-flight caps, not_before, drop_after, pause primitive, dead-letter owners; CI check | 2, 3 | Every module enqueues work. Proof A3. | 049, 019, 022, 031 |
| 10 | Outbox and business events (thin, origin-marked, none for restore/migration/import/parameter_change); processed-events records; change entries and per-tenant sequencer | 9 | Automation, Reporting, webhooks and the feed hang on it. Proof A5. | 005, 016, 043 |
| 11 | Audit log (append-only; every patient-record view) and per-booking timeline | 2, 8 | Views are audited from the first screen; the timeline is the support tool for everything later. | 016, 042, 040 |
| 12 | Plan-limit check as one component: caps, allowances, rate limits; transactional categories protected by platform rule; warnings and notices | 2 | Every module adding Locations, users, endpoints or automation actions calls it. | 022, Q-022 |
| 13 | Search-table interface (rows per visibility tier with held flag, written in the owner's transaction) and the cache-key helper | 2, 7, 8 | Contacts searchable from their first create; adding later means missed write paths. | 053, 020 |
| 14 | Trigger and action registry with CI check (guard, expiry, idempotency key; no export or HTTP actions) | 7–10 | Modules register entries as they are built. Proof A4. | 051, 009 |
| 15 | Rollup-kind registry with CI check (dirtying events, pool (d), definition versions) | 9, 10 | Modules emit what rollups need from day one. Proof A6. | 052, 034 |
| 16 | Booking system-of-record selector per Location (one external connection or Scheduling; switching is a planned migration) | 2, 6 | Scheduling, the adapter, attendance actions and the assistant all branch on it. | 061, 006, 015 |
| 17 | AI gateway (allow-list as code), metering, interaction records without content, pool (e) at 0 copies, all off; CI check that vendor SDKs appear only in the gateway | 3, 9, 12 | Later features call one gateway; metering feeds the AI allowance. Small; can slip, but must exist before M13. | 054, 056, 057 D |

---

## 4. Feature build order to launch

All features use the one public API; the staff UI has no private back door (PADR-013 Stage 06). Sizes (S, M, L) are relative, for ordering only, not effort estimates. **M0** is the platform: section 3 and list (a); exit = list (a) green in CI.

**M1 — Core records (L)**
- Scope: Contact (E.164 contact points via the locale component; shared contact points; consent and opt-out; relationships incl. `guardian_of` and `authorized_representative_of` with recorded authorization, verification, limited scope, revocation, age of majority from the locale; staff-confirmed merge; erasure with UUID-only ledger; retention hold with no default hold for the clinical-records duty); Company; Inquiry (tenant stages mapped to open/won/lost; first-touch attribution with provenance; Referrer as a separate credit; inactivity parameter with bulk preview); Conversation shell; Deal with Deal Parties and subject links (check mainstream multi-party models first, R-004); Task; custom fields with typed-index range filters, sorting and per-tenant unique values; list filters and saved views evaluated with the viewer's permissions.
- Decisions: PADR-014 (A–E), 028, 029, 042, 004, 017, 026, 036, 037, 038, 013, 05e §2.3.
- Exit: API and UI demo per record; contract tests incl. merged → 301/409 and erased → 410; A1 covers every new table; erasure clears records, typed index, audit values and import archive; two test tenants (UAE and India packs) show correct phones and dates.

**M2 — Scheduling and calendar (L)**
- Scope: attendees and resource links; booking types; service catalogue (duration, buffers, resource types, capacity); Location hours and closures; resource hours per Location, breaks, time off; booking rules; availability; exclusion constraint; reservations (MENTOR DEFAULT 10 min); create, reschedule, cancel with reason, confirm, attended, no_show with Idempotency-Keys; day/week calendar per Location and resource; drag to reschedule; quick booking from a Conversation or Inquiry; group-booking UI; overbooking report; service relationship projection, treating-doctor scope, break-glass, Resource-to-Membership link.
- Decisions: PADR-061, 027, 014 C, 013 (amended), 033, 007, 040.
- Exit: A8 on product code; demo on a Scheduling-owned Location (book, drag, mark attended, funnel moves) and on a Unite Location (the same buttons return 422); a doctor sees only treating-relationship patients plus audited break-glass.

**M3 — Unite adapter, simulator first (L)**
- Scope: connection mapped to Locations (clinic IDs, Finance ClinicId); credentials in the secret store; token refresh; windowed polling with jitter and pacing (1 concurrent, 2/s, 30 s timeout, split above 2,000 rows or 5 MB); fingerprints; `missing_in_external` and confirmation sweep; mass-absence guard; rebook linking; grace hold; status mapping (platform) and VisitType mapping (tenant); zone parsing with raw string kept; daily contract check; Finance windowed reads; PatientSearch by PIN within its clinic; operation records with fresh read and three-outcome rule; "saved, waiting for Unite"; needs_attention, missing and possible-rebooking queues; per-Location absence-of-success alert; available slots from the adapter.
- Decisions: PADR-046, 047, 006, 027, 037, 005, 015, 018, 022, 05e §2.8.
- Exit: A9 on product code; a simulated clinic day end to end (front-desk edits, cancel-and-recreate, outage and reconnect, conflicts to the staff queue). Live proofs under Q-046 B are a go-live prerequisite. See gap 1.

**M4 — Inbound pipeline and WhatsApp (L)**
- Scope: one endpoint per vendor app; signature first; global routing table; tenant inbox; parking; dedupe; direct Cloud API as Meta Tech Provider (tenant pays Meta); storage region from the tenant's country at registration; template registry with effective category; 24-hour window; delivery status; connection and template health; opt-in and opt-out; shared inbox with assignment; identity resolution and shared-number holds; click-to-WhatsApp referral; message categories and contact-time preferences; suspension holding reply.
- Decisions: PADR-045, 048 (amended), 035 (amended), 014, 028, 031, 052, 020.
- Exit: WhatsApp half of A10; demo on a Meta test number (inbound handled within 1 minute; re-categorization creates tasks; opt-out stops marketing).

**M5 — Meta lead ads and hosted forms (M)**
- Scope: Page connection by an admin with lead access; leadgen webhook and fetch; hourly 48 h sweep; mapping per (connection, form_id, field); consent checkbox as opt-in evidence; ad, ad set, campaign, form, organic attribution; hosted form endpoint; server-side forms through service clients.
- Decisions: PADR-045, 037, 052, 044, 013.
- Exit: Meta half of A10; a test lead becomes Contact + Inquiry with attribution within minutes; a dropped webhook is swept back; unmapped answers listed.

**M6 — Workflows and templates (L)**
- Scope: the engine as decided (versions, catalogue, anchored waits, guards, drop_after, execution keys, loop layers, circuit breaker, run history, run facts); builder UI; workflow permissions with the publish-time escalation rule; the automation allowance through the plan-limit check; section 6 templates seeded as drafts; the section 5 cutover controls (gaps 2, 3).
- Decisions: PADR-051, 009, 022, 035, 048, 040, 046.
- Exit: A4 on product code; section 6 templates end to end on the simulator with a controllable clock; with the allowance exhausted, reminders still go (incl. bookings made after exhaustion) and non-transactional steps are held under drop_after.

**M7 — Reporting and dashboards (M).** Dashboard order (first clinic's value first; revenue last because it waits for verification):
1. Operational queues: needs_attention, missing, possible rebooking, unresolved identity, import review, unmapped values, dead items by owner (lists, not rollups; needed on day one).
2. Funnel by source: cohort and activity views, booked and attended by Location and month, captured vs imported provenance, "data as of".
3. Referral count report with monthly lock and next-month adjustments.
4. Activity by origin (staff, integration, automation) and workflow analytics.
5. Ad-level attribution (Meta lead ads, click-to-WhatsApp).
6. Revenue step and lifetime value: built, hidden until the finance link is verified (Q-018).
7. Custom-field breakdowns (on demand).
8. Portfolio view (one tenant transaction per tenant).
- Decisions: PADR-052 (amended), 034, 018, 038, 036, 040. Exit: A6 on product code; each dashboard shows "data as of"; revenue omitted without revenue.view on every path.

**M8 — Search (M)**
- Scope: `POST /v1/search`; script and language packs (Arabic and Indian names in English letters; Arabic and Indic scripts within script); trigrams; phone exact and suffix; PIN within its clinic; custom-field `searchable` flag; audited held-records search; erasure review list; autocomplete from readable tiers; per-user rate; no history, no result cache.
- Decisions: PADR-053 (amended), 036, 029, 042, 022. Exit: A7 on product code; variant seed reviewed with the clinic; local p95 ≤ 300 ms (B8 confirms).

**M9 — Tenant admin and settings (L)**
- Scope: Locations and locale values; booking system of record per Location; connections with health; mappings and unmapped lists; template registry; roles and assignments per Location; field visibility; custom fields, stages, parameters; contact-time windows; operator access requests (read-only, 2 h default, 8 h max) and the optional allowed-access-location setting; data classification; holds and erasure review; service clients and grants; webhook endpoints; subdomains and custom domains as selectors; tenant-to-tenant configuration copy; field promotion.
- Decisions: PADR-015, 017, 037, 048, 007, 040, 023, 042, 044, 050, 039, 004, 021.
- Exit: a new test tenant is configured end to end by its own admin.

**M10 — Signup, plans, usage, lifecycle (M)**
- Scope: self-serve signup (tenant country recorded, hosting country shown, self-serve countries as a platform setting); plans as data with Stage 13 values; 3/6/12-month bundles with renewal reminders; monthly allowance reset; usage page (80/95% warnings, daily notices at 100%, 7-day grace, WhatsApp volume); Tech Provider onboarding with the tenant's own Meta payment method; suspension with 30-day patient protection; maintenance; export; automated restore, move and offboarding with the human gate.
- Decisions: PADR-060, 021, 022, 031, 030, 045, 048.
- Exit: plan-limit tests on a controllable clock; suspension test (reminders continue, one holding reply per 24 h, rest stopped, person decides at 30 days); signup-to-first-message demo. Payment collection: gap 9.

**M11 — Public API docs, partner feed, sandbox (M)**
- Scope: published OpenAPI with breaking-change check; style guide (R-011 RFCs); docs incl. webhook receiver guidance and generic use from integration platforms (no listed apps, Q-040); changelog and deprecation notices; sandbox tenant per partner; credentials never cross environments.
- Decisions: PADR-013, 043, 044, 050, 022. Exit: Stage 06 testing additions green; a partner-style client syncs through the feed and verifies signed webhooks with the test vectors.

**M12 — Import tooling (M)**
- Scope: bulk jobs in pool (d) P3 (batches, quota pre-check, per-row results, idempotent re-run, origin `import`, no events); strong-match dedupe; review queue with owner and aging alert; source mapping with provenance; referrer-string screen; assignee mapping; PADR-017 checks for custom fields; import archive; ledger and objection checks; Ledsak reader (section 7).
- Decisions: PADR-032, 014 D, 037, 022, 029, 042, 049. Exit: a synthetic Ledsak-shaped file yields the section 7.6 counts; a re-run creates nothing; shared phones never auto-merge. Gaps 11–14.

**M13 — AI features, built and off (L)**
- Scope: staff assist (summaries, drafts, natural-language search through `POST /v1/search`, dashboard questions from rollups, workflow drafts); patient assistant (bound to one Contact; fixed actions; propose → validate → confirm → execute via Scheduling and PADR-047; slots only from the Location's system of record with a reservation; output validator; generic refusals; hand-off with the clinic's number and the Location country's emergency number; never clinical advice or triage; loop cap; drop_after); knowledge-set screens and dental templates (Q-049); disclosure in the tenant's languages; AI permissions, allowance and rate.
- Decisions: PADR-054 (amended), 056, 057 D, 022, 035, 040, 043, 061. Exit: AI proof suite green in CI against a stub model; everything off by default; B5 before any real provider.

**M14 — Operations readiness (M)**
- Scope: CloudWatch dashboards, alarms, SLOs; pages (SLO burn, region guard, vault copy ~26 h, region lag 60 min, any reminder > 5 min late, pool (a) oldest > 30 s for 5 min, oldest P0 in (a) and (b), database storage or credits, worker absence of success, mass deletion); tickets (certificates, vacuum, cost, policy denials, 80% limits); runbooks 1–9 plus deploy, rollback, region recovery, Keycloak upgrade; rota with business-hours response; production Terraform; budget with verified prices; drill calendar.
- Decisions: PADR-059 (amended), 058, 055, 057, 05e §2.7. Exit: list (b) passed and recorded.

Order notes: M2 before M3 (the adapter writes through Scheduling's commands, PADR-016 Stage 07). M3 before M4 (messages need trustworthy bookings; Unite is the riskiest integration). M6 needs M2–M4. Dashboards 1–3 can start after M5. CI checks, the privacy test and Terraform run from M0.

---

## 5. Message cutover plan (Q-016)

Recorded rule (Q-016, 05e §2.8): exactly one sender per message type, never both. The CRM takes over a type only on a set date, the same day the old sender's version is switched off.

Known today: Unite and the front desk notify patients (Q-016); Ledsak sends WhatsApp through Zingly from its automations (R-003). Who sends each type below is not known; the sender column is a guess to confirm at setup.

### 5.1 Message list — MENTOR DEFAULT (tenant configuration, confirmed at setup)

Category rules: confirmations, changes, cancellations and reminders for booked appointments are transactional, never deferred, protected by the allowance rules; follow-ups, marketing and recalls are deferrable (PADR-035 as read in 05e §4). Transactional → utility template; deferrable marketing → marketing template; free-form only inside an open 24-hour window; the effective category is the stricter of the platform's and Meta's (PADR-035 Stage 07, 048). Meta's guidance (template categorization page, https://developers.facebook.com/docs/whatsapp/updates-to-pricing/new-template-guidelines/, read 2026-10-14; a current fact to re-check before templates are submitted): utility must be non-promotional and tied to the user's own transaction; mixed or unclear content is marketing; feedback requests are utility only when specific to one interaction; calls to action to past customers are marketing. Meta's review decides; this table predicts.

| # | Type | Likely sender today | Platform category | Expected WhatsApp category | CRM trigger | Cutover rule |
|---|---|---|---|---|---|---|
| 1 | Booking confirmation | Unite or front desk | transactional | utility (free-form if window open) | Booking scheduled; on Unite Locations after the re-fetch confirms for CRM-made bookings (PADR-047), or when the poll first sees Unite-made ones (PADR-046) | CRM confirms bookings created at or after start time T; Unite's off from T |
| 2 | Reminder, 24 h | Unite (likely) | transactional | utility | Anchored wait, start − 24 h, guarded (PADR-051) | CRM sends reminders due at or after T, incl. bookings made before T (gap 2); Unite's off from T; T outside Unite's reminder batch time |
| 3 | Same-day reminder (optional) | unknown | transactional | utility | Anchored wait, start − 3 h (MENTOR DEFAULT) | As row 2; if nobody sends it today, only a start date |
| 4 | Reschedule notice | Unite or front desk | transactional | utility | Booking time changed (polling or applied CRM change); a linked cancel-and-recreate sends one "moved" message (PADR-046) | CRM sends for changes detected at or after T; the clinic decides whether changes made with the patient present are notified |
| 5 | Cancellation notice | Unite or front desk | transactional | utility | Settled cancellation (sync-origin after the ~10 min grace hold); `rebooked` sends nothing (PADR-051) | As row 4 |
| 6 | No-show follow-up | unknown (front desk or Ledsak) | deferrable (follow-up) | utility only if specific to the missed visit and non-promotional; else marketing (gap 5) | Attendee no_show, then a wait | New, or moves from Ledsak on the number-move day (7.10) |
| 7 | Post-visit check-in | unknown | deferrable (follow-up) | utility if it asks only about that visit; no clinical advice | Attended, then booking end + 24 h | As row 6 |
| 8 | Recall (e.g. 6-month check-up) | unknown (ask whether Unite does recalls) | deferrable (recall) | marketing; opt-in required | Time from the last attended visit (gaps 2, 6b) | As row 6; if Unite sends it, as rows 1–5 |
| 9 | Review request | unknown | deferrable; MENTOR DEFAULT marketing | marketing; opt-in required | Attended, then end + 2 h; per-Location review link as configuration | As row 6 |

Notes: rows 1–5 are the critical ones (a missed or doubled message is a patient-safety and trust problem). Contact-time preferences never delay rows 1–5. With the allowance exhausted, rows 1–5 still send; rows 6–9 wait under drop_after (Q-022 decision 4). Templates use only the approved patient fields, no clinical details (PADR-051). Keep a second approved utility template per transactional type (PADR-048).

### 5.2 Cutover procedure as a product feature

What the clinic does and what the product must show. How the switch is built is not decided (gaps 3, 4).
1. **Inventory** (section 8): per type, current sender, channel and, for Unite, the time of day it sends.
2. **Off by default.** Every CRM message type starts off; workflow templates are seeded as drafts (PADR-051); built-in notifications, if any (gap 3), are off too.
3. **Templates ready**: approved by Meta, effective category checked. A transactional type whose template Meta classes as marketing cannot be enabled as transactional (PADR-048).
4. **Enable with a start date.** A clinic admin enables one type at a time after: confirming the old sender's version is off from a stated date and time (recorded with who and when, audit log); setting start time T; reviewing an impact screen (messages of this type due in the next 7 days; bookings whose message falls within a day of T).
5. **At T** the type goes live; the clinic switches Unite's version off at the same moment (the CRM cannot check Unite).
6. **Duplicate watch, first 7 days (MENTOR DEFAULT).** The CRM never sends a type twice per booking (execution keys, PADR-051; one message per change, PADR-046/047). A Unite-plus-CRM duplicate is invisible to the CRM, so the watch needs a daily per-type send report for the admin to compare with Unite, and a staff "patient received this twice" action (gap 4). One confirmed duplicate triggers rollback.
7. **Rollback.** The admin switches the type off (a paused workflow holds waiting runs; expired steps are dropped and logged, never sent late). The clinic turns Unite's version back on. Staff get a list of bookings whose message fell due during the switch, to call them, as in the restore follow-up (PADR-058 D4); the list is part of gap 3.
8. **Order (MENTOR DEFAULT).** First, types nobody sends today (likely rows 3, 7, 9). Second, types Ledsak sends, on the WhatsApp number-move day. Then Unite types one at a time, a few days apart: cancellation and reschedule notices, then confirmations, reminders last (highest volume; move only after polling accuracy is shown on real data). Start on a normal weekday, never in the busiest week.

---

## 6. Starter automation set (Q-044) — MENTOR DEFAULT

Dental workflow templates, seeded as drafts in every dental tenant, edited by the clinic, published one by one under the section 5 rules. Waits and offsets are mentor defaults.

Recorded catalogue (PADR-051). Triggers: record created; stage changed; field changed; Booking scheduled, time changed, cancelled (settled); attendee status changed; confirmation attempt recorded; inbound message received; Task overdue; time relative to a date field. Waits: fixed; anchored to a date field; until an event with timeout. Conditions: catalogue fields with typed operators. Actions: create Task; assign; change stage or field; send message (through Messaging); notify staff; tag or list; exit.

The Trigger, Waits, Conditions and Actions columns name the catalogue entries each template needs; every named entry is in the recorded catalogue unless the last column lists it. "Missing" = an entry no accepted decision defines (gaps 2, 3, 5, 6, 7, 8). Such a template ships in the reduced form stated.

| # | Template | Trigger | Waits | Conditions | Actions | Message category | Missing entries → reduced form |
|---|---|---|---|---|---|---|---|
| T1 | New enquiry: instant reply and assignment | Inquiry created (WhatsApp, Meta lead, web form) | none | source; Location; in or out of business hours | send reply; assign per Location; notify assignee | WhatsApp: reply (free-form). Lead or form: template, utility if Meta accepts it as the person's own request, else marketing with opt-in (PADR-048, 037) | business-hours condition (6a); round-robin or queue assignment (6c) → one text, fixed assignee per Location |
| T2 | No-response chase | Inquiry created | until inbound message or stage change, timeout 24 h; then 48 h | still open; stage "New" or "Contacted" | Task "call the enquirer" + follow-up 1; then follow-up 2 + notify; exit on reply or stage change; lost-closing left to the inactivity rule (PADR-038) | deferrable follow-up; template category gap 5 | none |
| T3 | Booking confirmation | Booking scheduled | guard holds until sync state applied (Unite Locations) | attendee pending/confirmed; booking type not excluded | send confirmation | transactional → utility | workflow vs built-in (gap 3); first-load protection (gap 1); earlier bookings (gap 2) |
| T4 | Reminders (24 h; optional same-day) | Booking scheduled | anchored start − 24 h; start − 3 h | guard: scheduled, not cancelled, not missing (held), consent; drop_after = start | send reminder; replies to the inbox | transactional → utility, never deferred | earlier bookings (2); confirm-by-reply and writing it to Unite (7) → "reply to confirm or change", staff act |
| T5 | No-show → rebook task | attendee → no_show | fixed 2 h | no other upcoming booking | Task "call to rebook" (same day); optional follow-up (5.1 row 6); exit if rebooked | deferrable follow-up (gap 5) | upcoming-booking condition and exit (6b) → always create the Task |
| T6 | Cancellation → to-rebook task | attendee cancelled, settled (grace hold applied) | none | reason ≠ `rebooked` (re-read at execution, PADR-051, 027); optional reason = patient | Task "to rebook"; the notice itself is 5.1 row 5 | none (internal) | due "next working day" (6d) → due in 24 h |
| T7 | Post-treatment check-in | attendee → attended | anchored end + 24 h | booking type in treatment list (VisitType mapping, PADR-037) | send check-in; replies to staff; no automated reply to clinical content (PADR-054) | deferrable follow-up; utility if visit-specific (gap 5) | none |
| T8 | Recall | attendee → attended (check-up types) | anchored start + 6 months; then + 14 days | no upcoming booking; no later visit; opt-in | send recall; Task "recall call" if still unbooked | deferrable recall → marketing | related-record conditions (6b); pre-go-live visits never trigger (1, 2) → recall for post-go-live visits only |
| T9 | Review request | attendee → attended | anchored end + 2 h; deferrable | booking type list; opt-in; Location branch for its link | send request | MENTOR DEFAULT marketing | none (category gap 5) |
| T10 | Reactivation / retargeting to opted-in past patients | (a) attended; (b) one-off campaign to a saved view or list | (a) start + 12 months | (a) no visit since, no upcoming booking, opt-in | (a) send marketing template, add to "lapsed"; (b) send to the audience | deferrable marketing → marketing | (a) as T8; (b) campaign feature (8) |

Notes:
- T10 retargeting means WhatsApp marketing to past patients who opted in. Sending lists to Meta (Custom Audiences, Conversions API) stays a switched-off seam (05e §2.8). Campaign rules exist (consent on the effective category, one message per contact point, P3 bulk with fairness: PADR-022, 035, 048, 049). The campaign feature itself does not (gap 8).
- If the Ledsak export holds no opt-in evidence, imported patients are not eligible for T8–T10 (section 7.4); the audience starts near empty and grows as patients opt in.
- Fully on the recorded catalogue now: T2, T3 (if it is a workflow), T6 (24 h due), T7, T9. Reduced until a gap is decided: T1, T4 (for earlier bookings), T5, T8, T10.
- None needs a capability PADR-051 excludes (HTTP, scripts, export). When the clinic's real Ledsak list arrives, each automation is checked against this table first (Q-044).

---

## 7. Ledsak import plan (PADR-032)

Rules: PADR-032 with its Stage 04, 05, 06 and 11 notes; PADR-014 D; 037; 029 and 05e §2.3 (UUID-only ledger); 022; 049. Owed by the clinic: Q-020 (which records), Q-031 (export contents, meaning of the source field, Unite PINs).

### 7.1 Source extraction
- Preferred: the clinic admin exports from Ledsak and uploads the file through the import screen in the production tenant. No Ledsak credentials held by the platform.
- The file holds real patient data: it goes straight to production, never through a developer machine, development or test (PADR-055 B). Mapping work in test uses a synthetic file with the same columns.
- If the export lacks fields, a Ledsak API reader is the fallback. It is not decided (gap 11), nor is the retention of the uploaded file (gap 11).

### 7.2 Field mapping (tenant-owned, confirmed by the tenant admin, PADR-037)
| Ledsak data | CRM target | Rule |
|---|---|---|
| Lead, person part (name, phone, e-mail) | Contact | E.164 with the Location's default country. Strong match only: phone one-to-one on both sides, exact normalized name, date of birth agreeing where both have it; PIN strong only within the same connection and Unite clinic ID. Everything else → review queue. |
| Lead, interest part | Inquiry, one per lead, never deduplicated | Each lead is a separate interest. |
| Stage (two conflicting fields, R-003) | Tenant stage → open / won / lost | Admin picks the authoritative field from the sample, maps each value; lost leads get a tenant lost reason. |
| Assigned user(s) (two fields, R-003) | Membership | Each display name mapped; leavers → unassigned; no Memberships created for leavers. |
| Branch | Location | Mapped by the admin. |
| Source, UTM | First touch with provenance `imported:ledsak` | Mapped to the core source list; unmappable → Unknown; reported split from captured attribution (PADR-014 D). |
| "Referred by" text | Referrer (Contact or Company) | Staff map one distinct string at a time; never auto-matched; unmapped stays in the archive. |
| Groups or tags | Tags or lists | Only if wanted. |
| Custom fields | Custom fields only if they pass the PADR-017 checks | The rest stay in the read-only import archive. |
| Meta or Ledsak lead ID | External Reference | Per-tenant unique; a lead that also came through the CRM's Meta connection is not created twice. |
| Created time | Kept on the Inquiry | Whether it is the cohort date: gap 12. |
| WhatsApp history | Not imported | Whether to import it: gap 12. |

### 7.3 Unite patients
The import model covers Unite patients (PADR-032; v1 Feature Scope "patients from Unite"), with the PIN strong only within its clinic and date of birth from PatientSearch. Day to day they arrive through the adapter (bookings in the polled windows; PIN per clinic as an External Reference), not through the Ledsak file. How existing Unite patients and appointments are first loaded is not decided (gap 1).

### 7.4 Consent
- Contacts without recorded consent are excluded from marketing (CR-032, PADR-022, 032).
- Opt-in evidence in the export becomes a consent record with source `imported:ledsak`; no evidence, no consent.
- Opt-outs and withdrawals are always imported as objection records, even when the rest of the row is skipped (PADR-042).

### 7.5 Erasure-ledger and objection check
Every row is checked against the live ledger and kept objection records before it is written (PADR-032 Stage 05). The ledger is UUID-only (05e §2.3); a Ledsak row has no CRM UUID, so the ledger cannot recognize someone erased in the CRM. The plan therefore runs one go-live import (plus its delta, 7.10), before any erasure exists, following the option recorded under Q-029. Later imports have no protection (gap 14).

### 7.6 Dry run with counts
A validate-only run (mode not decided, gap 11) writes only a count report, no names: source rows; rejected rows with reasons; Contacts to create; auto-merges; review items by reason (shared phone, name, date of birth, PIN); Inquiries by open/won/lost; unmapped stages, sources, branches, assignees, fields; distinct referrer strings mapped and unmapped; consent and objection records; ledger hits; guardrail check (fields per entity, options per field, text length, JSONB size, PADR-022 Stage 13). The admin fixes mappings and reruns until the counts are accepted.

### 7.7 Review queue and go-live threshold
Named owner in the clinic and an aging alert (PADR-032). Threshold, MENTOR DEFAULT to agree: zero unresolved items for Contacts with an open Inquiry or a booking in the next 30 days; at most 2% of imported Contacts otherwise, with the owner's plan to clear them. Marketing is deduplicated per contact point meanwhile (PADR-022 Stage 03). Queue size also measures shared-phone families (Q-028).

### 7.8 Quota, batches, no events
Checked before start; a job exceeding a guardrail is rejected before any row (PADR-022). Pool (d) P3, small batches, fairness, statement limits; same batch ID re-run creates nothing. Origin `import`: feed entries only, no business events, no automations, no messages (PADR-016, 049), so imported open Inquiries get no T1/T2; staff use a saved view "imported, open". Search rows written in the same transaction (PADR-053); a per-tenant rollup rebuild follows (PADR-052).

### 7.9 Verification counts
Source rows = created + merged + queued + rejected, matching the accepted dry run; counts per stage category, source, Location and assignee match; staff spot-check 50 records across Locations (MENTOR DEFAULT); funnel by imported provenance visible after the rebuild; job and results audited.

### 7.10 Cutover sequence relative to the message cutover
1. CRM configured (section 8); Unite connected and polling; every message type off.
2. Synthetic rehearsal in test; dry runs in production until counts are accepted; referrer strings mapped.
3. Meta lead forms connected to the CRM (Q-043); new leads now land in the CRM.
4. Final Ledsak export taken after step 3, so no lead falls between systems (overlaps skipped by lead ID, else queued).
5. Import; verification counts; review queue down to the threshold.
6. WhatsApp number moved to the CRM's Cloud API setup (Q-042), storage region set at registration. Ledsak's WhatsApp automations stop that day and their types cut over that day (5.2 step 8).
7. Ledsak read-only for staff; how long it is kept is the clinic's choice.
8. Unite-sent types cut over one at a time (section 5).
The import (step 5) must finish before CRM messaging goes live (step 6); missing or duplicate Contacts would break inbound identity resolution and shared-number holds.

### 7.11 Rollback
Before go-live: hard deletion exists only through purge jobs and offboarding (PADR-029); the decided path is offboarding and re-provisioning the tenant (PADR-031, human gate). Purging one batch is not decided (gap 13). After go-live: no bulk rollback; fix forward (corrections, merges, re-mapping), with Ledsak read-only as reference.

---

## 8. First-tenant onboarding checklist (configuration only)

Every item is a setting, mapping or template (M9) or an operator step (PADR-021). No code.
1. **Tenant**: provisioned from dental vertical templates (PADR-021, 026); country UAE, hosting country shown (PADR-060); classification health (05e §4); clinic main phone number (required for the suspension reply, PADR-031). Onboarding onto this deployment is the owner's decision (05e §5), not a product gate.
2. **Locations**: three branches with name, address, map link.
3. **Locale values** (UAE pack, reviewed per Location): Asia/Dubai; AED; +971; formats; template and search languages (clinic to confirm); emergency number; business hours; holidays and closures; age of majority; WhatsApp storage region UAE.
4. **Booking system of record**: Unite for all three Locations (PADR-061, 006); no Scheduling availability set-up needed.
5. **Unite connection**: App ID and key in the secret store; base URL confirmed; Locations mapped to Unite clinic IDs and Finance ClinicIds (PADR-015); VisitTypes → booking types (PADR-037); polling on; first contract check green; five proofs under Q-046 B with the clinic's written agreement. First load: gap 1.
6. **Doctors linked to Resources**: each Unite doctor a Resource linked to the doctor's Membership (Q-030; PADR-033 treating-doctor scope, break-glass).
7. **WhatsApp**: number path settled (Q-042: owner, provider, coexistence app); registered on the platform's Cloud API setup with storage region UAE at registration (changing it later means deregistering, PADR-048); clinic's own Meta payment method (Q-022 decision 1).
8. **Meta lead ads**: Page connected by an admin with lead access; Leads Access Manager checked (Q-043); form questions mapped; consent checkbox mapped if present.
9. **Templates**: section 5 types in the clinic's languages; Meta categories checked; second utility template per transactional type.
10. **Roles and access**: role templates adjusted (front desk, call centre, doctor, manager, clinic admin, marketing); assignments per Location; MFA for all staff, passkeys preferred; field visibility; revenue.view for named roles only; holders of retention.manage, retention_hold.view and `referral_report.close` named; `scheduling.overbook` not granted; front-desk lock.
11. **Pipeline set-up**: stages → open/won/lost; lost reasons; inactivity rule; treatment-interest list; referring clinics created as Companies before the import.
12. **Plan and limits**: plan 1 (its Location cap of 3 equals the clinic's branches; a fourth branch needs plan 2); bundle term and renewal date; usage page reviewed (PADR-022).
13. **Contact-time windows** per Location (PADR-035; Q-036 asks whether the clinic wants them).
14. **Automations**: section 6 templates reviewed against the real Ledsak list (Q-044); left in draft; owners named.
15. **Cutover**: section 5 inventory filled in; order and dates agreed; the clinic's Unite settings owner and rollback contact named.
16. **Import**: export reviewed (Q-031); mappings confirmed; review-queue owner and threshold agreed (7.7).
17. **Referral report** confirmed by the clinic (Q-033). **Revenue step** hidden until verified (Q-018).
18. **AI**: all off; Q-049 answers collected for later.
19. **Load-test numbers** (Q-051): busiest hour for inbound WhatsApp, bookings and reminders per hour, largest campaign, staff at peak.
20. **Support access**: no standing operator access; the clinic knows how to approve and revoke a temporary operator Membership (PADR-023); allowed-access-location setting set or left off.
21. **Sign-off** by the clinic admin; cutover dates fixed in the CRM (5.2).

---

## 9. Risks to the plan, and Gaps found

### 9.1 Risks to the plan

| # | Risk | Effect | Mitigation in the decisions or this plan |
|---|---|---|---|
| R1 | Complete product at launch (Launch Scope Decision) for 1–2 developers | Long time to first revenue; pressure to skip proofs | Riskiest shared parts first; AI and the revenue step ship off; scale items stay trigger-based. Sequencing features after the first go-live would be the owner's scope decision. |
| R2 | No AWS accounts yet | List (b) and go-live slip | List (a) needs no AWS; create the three accounts early (B3, B4, B7 need cooling-off and drill time). |
| R3 | Clinic facts owed: Q-016 inventory, Q-020, Q-031, Q-042, Q-043, Q-044, Q-046 agreement, Q-049, Q-051 | Mappings, cutover, load test, number move wait | Mentor defaults (sections 5, 6, 7.7) let the build proceed; every item is in section 8. |
| R4 | The WhatsApp number may be held by Zingly or Ledsak, or used in the Business app | A new number patients do not recognize | Raise with the provider first (08 advice); a new number is an announced clinic change. |
| R5 | Contradictory Unite answers; no test clinic | Missing and rebook queues heavier than expected | Design works either way (A9); live proofs under Q-046 B set the values. |
| R6 | A type sent twice or not at all at cutover | Patient confusion, missed visits | One type at a time, reminders last, duplicate watch, rollback; gaps 2–4 first. |
| R7 | Meta classes a transactional template as marketing | Reminders blocked for patients without opt-in | Effective-category rule with deadline tasks; fallback utility template (PADR-048). |
| R8 | Wrong country-pack value (zone rule, emergency number) | Wrong reminder times; wrong number in the holding reply | Packs are reviewed data with tests (PADR-060); per-tenant review (section 8 item 3). |
| R9 | Non-Latin scripts misbehave on RDS | Weak name search for those scripts | B2 before go-live; the first tenant writes names in English letters (Q-014). |
| R10 | Ledsak data quality (two stage fields, name references) | Wrong stages or owners | Dry runs with counts; admin chooses fields; review threshold. |
| R11 | One person on call | Slow nights; burnout | Business-hours promise (05e §2.7 fix 5); symptom-only paging. |
| R12 | Keycloak patching falls on the team | Exposure if upgrades slip | Upgrade runbook; CI scans (PADR-057 A11). |
| R13 | Region loss before a replica loses up to 1 h (PADR-058 A) | Real data loss on Scheduling-owned Locations, which hold the only booking copy | Replica trigger = first tenant using Scheduling as system of record (PADR-055 E amended); the first tenant uses Unite. |
| R14 | No effort estimate | Planning risk | Relative sizes only; estimate after list (a), when platform cost is known. |

### 9.2 Gaps found

What the plan needs that no accepted decision covers. None is designed here. Each needs a recorded decision (PADR-062 onward) or an amendment before the milestone named.

1. **Unite first load (before M3 exit).** PADR-032 covers importing Unite patients as a model, but no decision says how a newly connected Location's existing appointments and patients are read and loaded. The documented PatientSearch needs a PIN or a search string (Q-008), so it cannot list all patients. Sync-origin writes emit business events (only restore, migration, import and parameter_change do not, PADR-016 Stage 08), so a first poll creating hundreds of Bookings with origin `sync` would fire "Booking scheduled" triggers: confirmations and reminders for appointments made long ago.
2. **Existing records and newly published workflows (before M6).** Runs start only from business events (PADR-051). Nothing defines how a workflow published at cutover covers bookings made earlier (reminders due after T for bookings made before T) or past visits (recall, reactivation).
3. **Booking notifications and the per-type cutover control (before M6).** The decisions describe reminders as workflow behaviour (PADR-051) and patient notices after a confirmed write (PADR-047), but do not settle whether confirmations and change notices are tenant workflows or built-in Messaging notifications. Nor do they define the per-type switch with a start time, the recorded "old sender off" confirmation, the impact screen, or the rollback call list (only the Q-016 rule exists).
4. **Cross-system duplicate watch (before the first cutover).** The CRM cannot see Unite's sends. A daily per-type send report and a staff "received twice" flag are not decided.
5. **WhatsApp category for non-marketing follow-ups (before M6).** PADR-035 maps reply, transactional and deferrable marketing onto WhatsApp forms, but not deferrable follow-ups (no-show follow-up, check-in, review request), nor who sets the category per template (platform or tenant). Misclassification is a recorded PADR-035 risk.
6. **Missing workflow catalogue entries (before M6):** (a) a condition on the Location's business hours and holidays; (b) conditions and exits over related records ("has an upcoming booking", "no attended visit since", "new booking created for this Contact"); (c) assignment strategies (round-robin, Location queue); (d) Task due times in working days.
7. **Confirmation by patient reply (before M6).** Reply buttons or keywords that set the attendee to confirmed are not defined. On Unite Locations the confirm action returns 422 (PADR-061, 013 amended) and PADR-047 covers only create, cancel and reschedule, so writing a confirmation to Unite is not decided.
8. **Campaigns (before T10b).** Audience from a saved view or list, scheduling, sending, results, and whether campaign sends count against the automation allowance are not defined (only the consent, dedupe and bulk-priority rules exist).
9. **Platform subscription billing (before M10).** Plan structure is decided (Q-022). Collecting payment for bundles, invoicing, renewal, failed payment, and the payment provider (a new sub-processor) are not.
10. **Stack and job library (before M0).** PADR-049 leaves a PostgreSQL-backed job library to be chosen against its rule list "in Stage 13/16"; no evaluation and no backend or frontend stack decision is recorded.
11. **Import tooling details (before M12):** a validate-only (dry-run) mode; retention and deletion of the uploaded source file (PADR-058 C requires a rule for any new stored copy); a Ledsak API reader if the export lacks fields.
12. **Import scope (before M12):** Ledsak WhatsApp conversation history (listed in Q-020, absent from PADR-032); which date an imported Inquiry uses for cohort reporting (Ledsak creation time or import time).
13. **Rollback of one import batch before go-live (before M12).** Hard deletion is only by purge jobs and offboarding (PADR-029); purging one batch is not defined.
14. **Erasure protection for later imports (before any import after go-live).** The UUID-only ledger cannot recognize an erased person in a later file. "Imports only before go-live" appears among the Q-029 options, not in PADR-032. Later tenants migrating from other systems face the same exposure.
15. **Staff mobile app (scope).** PADR-013 names "the CRM's own web and mobile clients"; no decision says whether a native staff app is in launch scope or what it may hold on the device.

---

## 10. Resolution of the gaps (owner decisions, 2026-10-15)

All gaps in section 9 are decided (claude/05e_CRM_DECISIONS_STAGE15-16.md sections 11–12):
- Gaps 1 (Unite first load) → PADR-063: the first snapshot is a silent baseline; patients come from the appointments found.
- Gaps 2, 3, 4 and 5 (cutover, built-in notifications, duplicate watch, follow-up categories) → PADR-062.
- Gaps 6 and 7 (workflow pieces, confirm by reply) → PADR-065.
- Gap 8 (campaigns) → PADR-064.
- Gap 9 (platform billing) → PADR-066 (payment provider chosen by the owner per market).
- Gap 10 (stack) → PADR-068: TypeScript on Node.js, React; the work-queue implementation is decided in Stage 17 by a spike against the work-queue proof.
- Gaps 11, 12, 13 and 14 (import tooling, scope, batch rollback, erased people in later imports) → PADR-067, with the keyed erasure fingerprint on by default.
- Gap 15 (staff mobile app) → PADR-068: responsive, installable web app at launch; native app later on the public API.
- Safety additions from the own-words checks (05e §12.1): a fixed per-workflow cap during a tenant's first 7 days; a per-conversation cap on automated messages; a hot-record alert. Add them to M6 (workflows) and the operations milestone.
Milestone M0 now starts with the stack set-up in Stage 17 (repository, CI with PostgreSQL 18, the isolation suite skeleton) and the work-queue spike.

## 11. Unite Finance feed — consume-once (owner fact, 2026-10-15)

- Unite returns Finance records only once per date range, and Ledsak pulls them today. The recorded re-read design (PADR-046 Finance bullet) is not built; the Finance feed is designed at its milestone with Unite's answers (Q-055; starting proposal in claude/05e section 13).
- From the start of development: no environment except the future production Finance consumer calls the live Finance endpoint with the clinic's credentials (it would silently take invoices from Ledsak). The Unite simulator models consume-once, including a crash after the response and before the save.
- The Finance cutover is its own date: the CRM's Finance sync starts the day Ledsak's stops. Revenue history comes from an import (PADR-067) or starts at that date.
- The Q-046 controlled proof checks the Appointment ID on invoices and reversals from records Unite shows or supplies, not by a live Finance fetch.
