# CRM Stage Status

This document controls the architecture-learning curriculum.

## Stages

### Stage 00 — Baseline Assessment
Status: COMPLETE (2026-09-23)
Result: 12 questions; average ≈ 2.7/4 across 22 areas; 5 critical gaps assigned to later stages; 13 Proposed decisions; 14 open questions.
Note: Stage 00 measures the starting point. Its gaps block development readiness, not progression.

### Stage 01 — Product & CRM Architecture
Status: COMPLETE (2026-09-24)
Result: 9 questions plus 2 check questions (Q5b, Q8b); two questions (Q5 tenant hierarchy, Q8 module boundaries) were explained by the mentor at the learner's request and verified by check questions. Average ≈ 2.8/4 across 24 areas. Critical gap "Configuration boundaries" closed at critical level (watch in Stages 03/04). Critical gap "Unite integration design" partly resolved (product ownership and attribution rule proposed; change detection remains, Stage 07). 5 new Proposed decisions (PADR-014 to 018); Q-004 resolved (proposed); Q-002 and Q-011 proposed pending tenant confirmation.
Pending actions carried forward: tenant confirmation of Q-002 details, Q-011, Q-017, Q-018; Unite vendor questions (Q-015) before their ~10-Oct-2026 release; Ledsak data migration scope (Q-020).

### Stage 02 — Multi-Tenancy
Status: COMPLETE (2026-09-29)
Result: 13 questions (Q2 split into Q2a–Q2c at the learner's request; questions simplified without dropping topics). Tenant Isolation 2 → 3/4; Multi-Tenancy and Data Architecture first assessed at 3/4. Average ≈ 2.85/4 across 26 areas. Critical gap "Tenant isolation implementation" resolved at critical level (Needs Review: CI isolation suite before development; final check in Stage 15). PADR-003 validated and researched (R-005), recommended for acceptance pending the project owner's explicit decision (ACCEPTED 2026-10-06). 7 new Proposed decisions (PADR-019 to 025). Q-001 hosting decision proposed (PADR-024) with legal confirmation outstanding; Q-012 model proposed (PADR-023); Q-022 model proposed (PADR-022). New research R-005 (PostgreSQL RLS and SET) and R-006 (UAE health data law). New candidate requirements CR-027 to CR-034; new questions Q-023 to Q-027. One classification change applied (per-tenant queue fairness → Build in v1); one pending approval (minimal per-tenant export → Build in v1; APPROVED 2026-10-06).
Pending actions carried forward: project owner to accept or amend PADR-003 and approve or reject the per-tenant export classification change (both done 2026-10-06); legal advice on UAE health data (Q-001, Q-024, Q-025) before go-live; all Stage 01 pending actions (Q-002, Q-011, Q-015 before ~10-Oct-2026, Q-016, Q-017, Q-018, Q-020).

### Stage 03 — Domain & Data Architecture
Status: COMPLETE (2026-10-01)
Result: 13 questions (Q1, Q2, Q3a, Q3b, Q4–Q12); Q10 answered with a choice only and explained by the mentor at the learner's request. Question scores averaged ≈ 2.7; no area score changed; average ≈ 2.85/4 across 26 areas. Second-vertical paper test done (property agency; salon and physiotherapy for group bookings; vet and car dealership as cross-checks): three core gaps found, all solvable without vertical columns. PADR-001 and PADR-002 recommended for acceptance; PADR-014 recommended for acceptance with Stage 03 amendments A–E. 9 new Proposed decisions (PADR-026 to 034). Q-010, Q-019, Q-026 resolved (proposed); Q-020 and Q-025 models proposed. Research: R-006 retention update (25 years from last procedure corroborated); R-001, R-003, R-004 notes. New candidate requirements CR-035 to CR-047; new questions Q-028 to Q-032. Inconsistencies fixed: glossary "User" corrected to match PADR-010; Lead/Opportunity lists annotated as superseded.
Explicit changes PENDING APPROVAL at the time (APPROVED 2026-10-06 by owner delegation, see Stage 05): PADR-005 rename of process state "confirmed" → "created_in_external"; PADR-014 amendments A–E; PADR-021 amendments (maintenance as a mode; step 4 and 5 refinements; incident-defined restore scope); glossary Booking definition; v1 classification change ("soft deletes" seam → per-entity deletion semantics Build in v1).
Critical gaps: none for Stage 03. Carried as Needs Review: strongest-argument habit, failure-mode depth, contradictions with recorded items, reuse-first (all recorded in 06).
Pending actions carried forward: see Current Stage → Next Action.

### Stage 04 — Dynamic Configuration & Custom Fields
Status: COMPLETE (2026-10-06)
Result: 14 questions (Q1, Q2, Q3, Q3b, Q4–Q8, Q8b, Q9–Q12). Q6, Q7 and Q8 were drafted with an external AI tool that had an older copy of Project Knowledge or none; they were corrected in full and not counted toward area scores; Q12 was an own-words check on Q6 and Q7 and passed. Guardrails and quotas for custom fields were explained by the mentor, not tested. Counted question scores averaged ≈ 2.8; no area score changed; average ≈ 2.85/4 across 26 areas. PADR-004 and PADR-017 validated and RECOMMENDED FOR ACCEPTANCE with their Stage 04 refinements (ACCEPTED 2026-10-06). 4 new Proposed decisions (PADR-035 to 038). Stage 04 notes on PADR-005, 007, 009, 013, 014, 016, 018, 020, 022–030, 032–034. Research R-007 (PostgreSQL JSONB indexing) and R-008 (Salesforce multitenant pattern). New candidate requirements CR-048 to CR-056; new questions Q-033 to Q-036; Q-015 item 10 added. Inconsistencies fixed: 02 Customization Requirements annotated ("Statuses", visibility, external mappings, tenant settings); glossary "Custom Field" aligned with PADR-026 mechanism D; 04 Stage 00 Unite status-code row annotated as superseded by PADR-027. Tension resolved: Unite VisitType mapping is tenant-owned (PADR-037). Ownership of custom field definitions vs values proposed (PADR-016 Stage 04 note).
Explicit changes PENDING APPROVAL at the time (APPROVED 2026-10-06): PADR-016 custom field ownership refinement; Referrer link on Inquiry → Build in v1 (PADR-014 Stage 04 note). Classification note: PADR-036 field catalogue classified Build in v1 (minimal), changed from the in-chat Q7 proposal "Design the seam now".
Critical gaps: none for Stage 04. Carried as Needs Review: recorded-item checking (partly a tooling issue), strongest-argument habit, failure-mode depth. Authorization flag (tenant-defined permissions) recurred in a new form (per-field permissions, Q9) and stayed open for Stage 05 (CLOSED in Stage 05).
Pending actions carried forward: see Current Stage → Next Action.

### Stage 05 — Security, Authentication, Authorization & RBAC
Status: COMPLETE (2026-10-06) — CONDITIONAL: authorization flag closed on the learner's own-words answer (learner confirmed authorship of the front-desk question and Q1–Q4); a short live re-check of authorization and identity is added to Stage 15.
Result:
- Working method changed during the stage, at the owner's request, from normal mode (~14 questions) to middle mode (6 questions plus mentor defaults; see Working Method below).
- Questions: front-desk computer (3, own words confirmed), Q1 authorization (3, flag closed), Q2 removing a user (3.5), Q3 field visibility leaks (3.5), Q4 emergency access (3), Q5 identity provider and keys (not counted — drafted by an external tool that could not see the chat; explained by the mentor; the follow-up own-words check was also answered by that tool), Q6 retention vs erasure (2.5).
- Area changes: Authentication 2 → 3; Security 2 → 3 (Needs Review); Authorization / RBAC held at 3, flag CLOSED. Average ≈ 2.9/4 across 26 areas.
- Owner decisions (2026-10-06, by delegation "Manage it"): PADR-001, 002, 003, 004, 014, 017 Accepted; all pending explicit changes approved; three caveats recorded (identity provider product provisional; overseas-access restriction is an interim rule; legal questions are architecture-impacting).
- 4 new Proposed decisions (PADR-039 to 042); Stage 05 notes on PADR-007, 010, 019, 020, 023, 024, 028, 029, 033, 036. Research R-009 (NIST SP 800-63B-4) and R-010 (identity providers and UAE residency). New candidate requirements CR-057 to CR-064; Q-012, Q-027, Q-035 resolved (proposed); new Q-037, Q-038.
- Defaults decided by the mentor and accepted by the owner (not tested): MFA for all staff on health tenants; sessions within NIST AAL2; single app domain with tenant switcher (Q-027); Location scope on the role assignment; guardian, representative and treating-doctor scopes stay seams; break-glass for members stays a seam until Q-030; encryption, keys and secrets (PADR-041); Q-035 per-tenant anonymous statistics.
- Inconsistencies fixed: break-glass classification vs PADR-023 (break-glass for members stays a seam; operator access is Build in v1); CR-013 "clinical records" defined as any patient record view; PADR-010 revocation wording aligned with PADR-019; scope placement decided (on the role assignment).
Critical gaps: health-data security — architecture defined, subject to architecture-impacting legal answers (Q-001, Q-024, Q-025, Q-029, Q-034, Q-038). Carried as Needs Review: escalation paths, failure-mode depth, conditional answers, retention ownership, external-tool use.

### Stage 06 — API Architecture
Status: COMPLETE (2026-10-07). API contract critical gap CLOSED at critical level; Needs Review: contract shape (own-words re-check in Stage 15).
Result:
- Owner decisions recorded before teaching continued (2026-10-07): Launch Scope Decision (complete product at launch; scale infrastructure measurement-triggered); standing instruction (mentor records recommended answers; owner asked only business questions and facts; short own-words questions in deep stages); public-grade API from launch; verbal legal answers recorded in 08.
- Questions: Q1 contract shape (polished answer that missed recorded items; own-words check answered by the mentor at the learner's request — not counted, explained), Q2 retries without idempotency (2.5), Q3 version checks with PATCH (3), Q4 timestamp change detection (3), Q5 other-tenant, merged and erased IDs (3.5).
- Area changes: API Architecture 2 → 3 (Needs Review). Average ≈ 2.95/4 across 26 areas.
- Decisions: PADR-013 validated with the Stage 06 contract (recommended for acceptance); new PADR-043 (change feed and outbound webhooks) and PADR-044 (API clients, authentication, scopes, rate limits), both recommended for acceptance; Stage 06 notes on PADR-002, 003, 004, 005, 006, 007, 009, 010, 014, 015 (launch note), 016, 019, 020, 021, 022, 023, 024, 025, 026, 029, 030, 031, 032, 034, 035, 036, 037, 038, 039, 040, 041, 042; PADR-027 refinement (attendee-level cancellation reason); PADR-017 proposed amendment (commission report) pending the owner; Launch Scope notes added to the decisions it changes.
- Mentor defaults (not tested): error format and codes (RFC 9457), versioning and deprecation (RFC 9745, RFC 8594), contract governance (OpenAPI, CI breaking-change checks), webhook signing (Standard Webhooks, Ed25519 default), service-client and third-party authentication (OAuth 2.0 client credentials, authorization code with PKCE), rate limits, values in Q-039.
- Research: R-011 (HTTP API standards and draft statuses); R-012 (WhatsApp opt-in, moved from 08).
- New candidate requirements CR-065 to CR-073; new questions Q-039 to Q-041; Q-015 item 12 added; Q-027 resolved for the API side.
- Inconsistencies fixed: v1 Feature Scope "Internal API" vs PADR-013 "Public API" (resolved: one public-grade API); 08 "sent to legal" vs 10 "send the legal questions" (resolved: verbal answers only, written answers still required); PADR-017 "commissions = out of scope" vs the Launch Scope Decision (proposed amendment, owner decision); three files written by the tool under `claude/` (00, 05, 10) — the project tool stores new documents in that folder, so the index now lists the actual paths.
Critical gaps after Stage 06: Unite change detection (Stage 07); architecture-impacting legal answers (external, written answers needed).
Carried as Needs Review: contract shape in own words; failure-mode depth (patient side, "who finds out"); recorded items used before answering; conditional answers.

Stage 06 owner decisions (one list) — status at the end of Stage 07: none answered; all carried into the Stage 07 owner decisions below.

### Stage 07 — Integration Architecture
Status: COMPLETE (2026-10-07). Unite change-detection critical gap CLOSED at critical level; Needs Review: failure-mode specifics (held reminders, grace hold, blast radius, prevention).
Result:
- Context check at the start: no decisions made after the Stage 06 files were written; none of the Stage 06 owner decisions answered (Q-015 still unconfirmed with three days to Unite's release; no written legal answers). Inconsistencies: none new; two gaps fixed in the stage — Q-016 was missing from the Stage 07 prompt's scope though carried in 10 (added to topic 1); PADR-005's process states covered only a create (proposed change, owner decision).
- Questions (deep mode, all own words, all counted): Q1 appointment missing from a successful Unite poll (3), Q2 blind resend of a full-replace update (3), Q3 cancel-and-recreate in Unite (3), Q4 tenant routing of a signed Meta webhook (3), Q5 WhatsApp template re-categorized as marketing (3).
- Area changes: Integration Architecture held at 3, critical gap CLOSED (Needs Review); Webhooks first assessed at 3 (consumer side). Average ≈ 2.95/4 across 27 areas.
- Decisions: new PADR-045 (inbound routing and inbox), PADR-046 (Unite adapter: change detection and reconciliation), PADR-047 (external write operations), PADR-048 (WhatsApp channel adapter), all recommended for acceptance; PADR-005 proposed change (operation records; `created_in_external` → `applied_in_external`) pending the owner; Stage 07 notes on PADR-003 (routing table as the one global-uniqueness exception), 006, 009, 013, 014, 015, 016, 017, 018, 019, 020, 021, 022, 023, 024, 027, 029, 030, 031, 033, 035, 037, 040, 041, 043, 044.
- Mentor defaults (not tested): polling windows and intervals, mass-absence threshold, rebook match values, grace hold, time-zone handling, Unite token refresh and contract checks, Finance API windowed reads, inbound pipeline details (sweep, parking, hosted forms), WhatsApp provider criteria and recommendation (direct Cloud API preferred), UAE local storage per number, template registry and effective category, connection and template health per vendor kind, erasure and number release at vendors.
- Research: R-013 (Meta lead ads: webhooks, retrieval, signature, retries); R-014 (WhatsApp Cloud API local storage including the UAE, templates, customer service window, pricing); notes on R-001, R-002, R-003, R-006, R-012.
- New candidate requirements CR-074 to CR-083; new questions Q-042 (first tenant's WhatsApp number and provider), Q-043 (Meta access); Q-015 items 13 and 14 added; Q-003 and Q-006 resolved (proposed) for the design; Q-009 understanding changed (direct Cloud API preferred; recommendation recorded); Q-040 not answered and carried to Stage 16.
- Carried forward, not closed (respected scope): delivery and claim mechanics for inbox, polling, operations and sweeps (Stage 08 — done); held reminders, grace hold and the cancel-and-recreate guard as workflow behaviour (Stage 09 — done); attribution with rebook links and click-to-chat referral data (Stage 10); polling, rate and volume values (Stage 13); Unite proof on test data and Meta/WhatsApp onboarding (Stage 16).
Critical gaps after Stage 07: architecture-impacting legal answers only (external; written answers needed; legal question 7 now names the WhatsApp and Meta paths).
Carried as Needs Review: failure-mode specifics (the second patient-side effect; blast radius); conditional answers ("if safe", "plausible"); prevention before detection; contract shape (from Stage 06).

Stage 07 owner decisions (one list) — status at the end of Stage 08: none answered; all carried into the Stage 08 owner decisions below.

### Stage 08 — Events, Webhooks, Queues & Async Processing
Status: COMPLETE (2026-10-07, fast mode). No critical Stage 08 gap; Needs Review: blast radius and the second effect (recurring), webhook provider side (2.5).
Result:
- Context check at the start: no decisions made after the Stage 07 files were written; none of the Stage 07 owner decisions answered (Q-015 still unconfirmed three days before Unite's release; acceptances of PADR-013 and 043–048, the PADR-005 rename and Q-041 unanswered; no written legal answers). Inconsistencies found and handled: PADR-008's "a job queue" read as a queue product while Q-013 was open (resolved by PADR-049); PADR-019's dispatcher grants (SELECT on scheduling columns only) could not support a row-locking claim, which needs UPDATE on at least one column (proposed refinement: UPDATE on claim columns only).
- Questions (fast mode, own words, both counted): Q1 a worker crashes after sending a Unite create and a second worker reclaims the job (3); Q2 a 25-second webhook receiver on shared workers (2.5).
- Area changes: none. Queues held at 3; Webhooks held at 3 with the provider side first tested at 2.5 (Needs Review); Reliability and Events held at 3. Average ≈ 2.95/4 across 27 areas.
- Decisions: new PADR-049 (asynchronous work: PostgreSQL work queue, claim and lease, fairness, delivery semantics; resolves Q-013) and PADR-050 (outbound webhook delivery), both recommended for acceptance; PADR-005 (with its Stage 07 proposed change), PADR-016 and PADR-019 (with the Stage 08 refinement) validated and recommended for acceptance; Stage 08 notes on PADR-005, 008, 009, 016, 019, 020, 021, 022, 031, 034, 035, 039, 043, 045, 046, 047, 048.
- Mentor defaults (not tested): work-table design and kind registry; claim with SKIP LOCKED; leases with fencing; ordering keys with a unique index; priority classes and worker pools; per-tenant fairness and in-flight caps; not-before and expiry; retries and dead-letter owners; pause behaviour per kind; commands vs business events vs feed entries; idempotent consumers by event ID; webhook timeout (15 s), per-endpoint limits, retry schedule (about 3 days), endpoint states, response-code handling, SSRF egress filter, replay; async observability; values added to Q-039.
- Research: R-015 (PostgreSQL 18 locking clause and the UPDATE-privilege rule; Standard Webhooks delivery guidance); notes on R-001, R-005, R-006, R-011.
- New candidate requirements CR-084 to CR-089; Q-013 resolved (proposed); Q-039 extended with async values; no new owner questions.
- Carried forward, not closed (respected scope): workflow semantics for timers, triggers from business events and idempotent steps (Stage 09 — done); values, worker counts, throughput and vacuum measurements, job-library choice, egress filter product (Stage 13); work-queue tests and proofs (Stage 14, Stage 16).
Critical gaps after Stage 08: architecture-impacting legal answers only (external; written answers needed).
Carried as Needs Review: blast radius (describe what the shared resource does before naming the fix; find the smallest unit that can fail); the second effect of one failure; slow-but-successful dependencies; prevention before detection; contract shape (from Stage 06).

Stage 08 owner decisions (one list) — status at the end of Stage 09: none answered; all carried into the Stage 09 owner decisions below.

### Stage 09 — Workflow & Automation Engine
Status: COMPLETE (2026-10-07, fast mode). No critical Stage 09 gap; Needs Review: loop protection and recorded-rule recall (Q2, 2.5).
Result:
- Context check at the start: no decisions made after the Stage 08 files were written; none of the Stage 08 owner decisions answered (Q-015 still unconfirmed three days before Unite's release; acceptances, the PADR-005 rename and Q-041 unanswered; no written legal answers). Inconsistencies found and handled: (1) wording mismatch — the Stage 08 header in 05 said crm_dispatcher gets UPDATE on "lease columns", PADR-019 and 10 said "claim columns" (header aligned to the PADR-019 wording); (2) grace-hold scope — PADR-046 applied the cancellation grace hold only under the tenant's Q-016 choice, while the Stage 09 carry-over made it a general trigger rule (resolved by a recorded change to PADR-046: the hold applies to every automation trigger on a sync-origin cancellation); (3) noted, not changed: the verbal legal answer may remove the CRM's retention hold, so "no automations on held records" stays until written advice arrives.
- Questions (fast mode, own words, both counted): Q1 a reminder timer when the appointment moves in Unite from Tuesday to Thursday (3 — guard and second effect found; trigger mechanism for the new slot left open as "created or rescheduled"); Q2 two workflows that feed each other (2.5 — loop found and a prevention mechanism proposed, publish-time cycle check; the recorded origin rule was not used; the limits of static checks and the no-op case were missed).
- Area changes: none. Workflow Automation held at 3, now tested (first time since Stage 00), Needs Review on loop protection. Average ≈ 2.95/4 across 27 areas.
- Decisions: PADR-009 validated with the new PADR-051 (workflow runtime: versions and run pinning; trigger catalogue from business events only; no-op writes emit no events; run-start dedupe and one active run per workflow and record; conditions through the catalogue failing closed; action catalogue with no export or HTTP; waits as work items, anchored to date fields and re-scheduled when they change; drop_after and guard checks; controllable clock; idempotent steps by execution key; layered loop protection with circuit breaker; run history; record-lifecycle and tenant-state rules; settled-cancellation trigger and rebooked guard; message actions through Messaging; shared-contact-point preference; patient template field allow-list; workflow permissions and the automation actor), both recommended for acceptance; recorded change to PADR-046 (grace hold scope); Stage 09 notes on PADR-009, 027, 035, 036, 040, 046, 049; Stage 09 classification, feature-scope, observability and testing additions in 05.
- Mentor defaults (not tested): everything in PADR-051 beyond the anchored wait (Q1) and the loop-protection layers (Q2); values added to Q-039 (chain depth 3, circuit-breaker threshold, run-history retention 90 days).
- Research: none needed (no changing external fact); stated in PADR-051; 07 unchanged.
- New candidate requirements CR-090 to CR-095; new question Q-044 (the automations the first tenant runs today); Q-016 note updated (grace hold now applies to automations regardless of the answer).
- Carried forward, not closed (respected scope): workflow analytics (run counts in dashboards, automation-attributed outcomes) to Stage 10; trigger and action values, circuit-breaker thresholds and timer throughput to Stage 13; simulated-clock tests and the workflow proof to Stage 14 and Stage 16; AI-suggested workflows to Stage 12.
Critical gaps after Stage 09: architecture-impacting legal answers only (external; written answers needed).
Carried as Needs Review: loop protection and recorded-rule recall (check the recorded rule before inventing a new one); blast radius; the second effect; prevention before detection; contract shape (from Stage 06).

Stage 09 owner decisions (one list):
1. FACT, URGENT — Was Q-015 sent to Unite? Their release is on or before 10 October (three days from 7 October). Items 1–14. If the release has landed, share the new Finance and Patient API documents.
2. ACCEPT — PADR-013, 043, 044 (Stage 06); PADR-045, 046 (with its Stage 09 grace-hold change), 047, 048 (Stage 07); PADR-005 (with its Stage 07 operation-record change), PADR-016, PADR-019 (with the Stage 08 refinement), PADR-049, PADR-050 (Stage 08); PADR-009 and PADR-051 (Stage 09), as recommended? Answering "yes" is enough. Until you answer they stay Proposed.
3. DECIDE — PADR-005 rename: `created_in_external` → `applied_in_external` (recommended). Until you answer, the current name stays.
4. BUSINESS — Referral commissions: report only (recommended), report plus payment tracking, or drop (Q-041). Needed before Stage 10 ends. Until you answer, the Accepted PADR-017 text stands.
5. BUSINESS — Which third-party platforms clinics need at launch (Q-040).
6. BUSINESS — Which plans self-serve signup offers and what each includes, including who pays WhatsApp's per-message charges, how many webhook endpoints and how many automation actions per month a plan includes (Q-022).
7. FACT — Written answers from the lawyer to legal questions 1–7, with question 3 clarified; question 7 naming the WhatsApp Cloud API path and Meta lead retrieval.
8. FACT (clinic) — Q-042 (WhatsApp number and provider), Q-043 (Meta access).
9. FACT (clinic, new) — Q-044: the list of automations the clinic runs today in Ledsak (trigger, wait, message or task), to seed the dental workflow templates and check the trigger and action catalogue covers them.
10. FACT (tenant) — Q-002, Q-016, Q-017, Q-018, Q-020, Q-028, Q-030, Q-031, Q-033 (needed for Stage 10), Q-036.
11. Default kept unless you object — the Accepted Decisions Register stays in 09 (no new Accepted decision in Stage 09, so 09 is unchanged).

Stage 09 owner decisions — status at the end of Stage 10 (2026-10-08): item 2 answered YES (all fourteen decisions Accepted); item 3 answered YES (rename approved); item 4 answered (Q-041: report only); Q-033 in item 10 answered by the owner (separate credit). Item 1: the owner does not know whether Q-015 was sent. Items 5–9 and the rest of item 10 unanswered; carried into the Stage 10 owner decisions below.

### Stage 10 — Analytics Architecture
Status: COMPLETE (2026-10-08, fast mode). No critical Stage 10 gap; Q-033 and Q-041 decided by the owner, so the funnel and the referral count report close at design level. Needs Review: blast radius, slow-but-successful failures, blind spots of prevention rules (recurring).
Result:
- Context check at the start: no decisions made after the Stage 09 files were written; none of the Stage 09 owner decisions answered at the start. Inconsistencies found and handled: (1) the PADR-051 circuit-breaker value (10 times the 7-day hourly baseline, or a fixed cap per plan) vs Q-039 ("5x in 10 minutes") — Q-039 aligned to PADR-051; (2) the Stage 10 carry-over placed rollup recomputes in "the bulk or polling pool", which would break the PADR-049 bulkhead for time-critical polling — corrected to pool (d) only (PADR-049 Stage 10 note).
- Owner decisions (2026-10-08): Q-033 — the referrer is a separate credit next to first-touch source, never summed; Q-041 — commission report only, payment outside the CRM (PADR-017 Stage 06 amendment APPROVED), then clarified the same day: referral counts only (enquiries, booked, attended; new and existing; revenue for revenue.view holders), months locked because the clinic pays on them (Q-045 resolved); "yes" to all recommended decisions — PADR-005 (with the rename to `applied_in_external`), 009, 013, 016, 019, 043–051 ACCEPTED; Q-015 — the owner does not know whether it was sent.
- Questions (fast mode, own words, both counted): Q1 a recompute reads a replica 4 seconds behind and marks the rollup fresh (3 — mechanism named; persistence of the stale count and the missing alert not seen); Q2 a nightly re-read of 20,000 unchanged invoices each sending a freshness signal (3 — recorded no-op rule applied first; blast radius beyond analytics and the rule's blind spots not named).
- Area changes: none. Analytics held at 3, tested for the first time since Stage 04; Reliability and Events held at 3. Average ≈ 2.95/4 across 27 areas.
- Decisions: new PADR-052 (Reporting read model: funnel cohort and activity views, referral credit, referral count report, lifetime value, rollups and freshness with the wait-for-replica rule and coalescing, custom-field breakdowns, access rules, portfolio view, Meta and WhatsApp attribution capture, workflow analytics, workload in pool (d)), recommended for acceptance; PADR-012 (analytics side), PADR-018, PADR-034 and PADR-038 validated and recommended for acceptance; Stage 10 notes on PADR-005, 012, 015, 017, 018, 020, 029, 034, 038, 048, 049, 051; Stage 10 classification, feature-scope, observability and testing additions in 05; 14 decisions marked Accepted.
- Mentor defaults (not tested): everything in PADR-052 beyond the wait-for-replica rule (Q1) and no-op suppression with coalescing (Q2); values added to Q-039.
- Research: R-016 (click-to-WhatsApp referral object and click ID; PostgreSQL recovery information functions).
- New candidate requirements CR-096 to CR-105; question Q-045 raised and resolved the same day (counts only); Q-033 and Q-041 resolved; Q-011, Q-015, Q-018, Q-022, Q-039 updated.
- Carried forward, not closed (respected scope): drill-down and attribution search (Stage 11); AI summaries of dashboards under the viewer's scope (Stage 12); replica lag, replay-function access on the managed service, rollup storage and recompute throughput (Stage 13); delayed-replica, rebuild and referral-month lock tests (Stage 14); dashboard build order (Stage 16).
Critical gaps after Stage 10: architecture-impacting legal answers only (external; written answers needed).
Carried as Needs Review: blast radius (what else reads the same write); slow-but-successful failures (would anything count this as a failure?); blind spots of prevention rules; loop protection and contract shape (from earlier stages).
Carry-over: PADR-012, PADR-018, Q-011, Q-018. Added in Stage 02: cache key helper with rollup version (PADR-020). Added in Stage 03: published read views (PADR-034); attended step per attendee and Inquiry (PADR-027); attribution provenance split (PADR-032). Added in Stage 04: custom-field read view (PADR-034 Stage 04); referral credit vs first-touch (Q-033); parameter versions and cohort maturity on dashboards (PADR-038). Added in Stage 05: dashboards hide breakdowns by fields the viewer cannot read (PADR-036, PADR-040); revenue.view enforced on every total. Added in Stage 06 (launch scope): lifetime value by acquisition source; cross-tenant reporting for one owner (owner-granted access, no cross-tenant queries by the application); commission report if the owner approves (Q-041). Added in Stage 07: rebook links and late links rebuild affected rollups (PADR-046, PADR-018); Meta attribution fields (ad, ad set, campaign, organic) on the Inquiry (PADR-037 Stage 07); WhatsApp click-to-chat referral data (research carried). Added in Stage 08: rollup recomputes are P2/P3 work items in the bulk or polling pool (corrected in Stage 10: pool (d) only) with per-tenant fairness; events stay freshness signals only (PADR-034 Stage 08 note). Added in Stage 09: workflow analytics (runs, guard exits, dropped steps, messages and tasks created by automations) read from Automation's published read view, never from run-history tables directly; automation-caused changes carry origin `automation` and must not be counted as staff activity; Inquiries closed by the inactivity parameter or by automations are reported with their reason (PADR-038, PADR-051).

Stage 10 owner decisions (one list):
1. FACT, URGENT — Send the Unite questions (Q-015; short ready-to-send email of 6 questions drafted 2026-10-08) today; their release is due on or before 10 October. When the release lands, share the new Finance and Patient API documents.
2. DONE (2026-10-08) — "Yes": PADR-052, PADR-012 (analytics side), PADR-018, PADR-034, PADR-038 ACCEPTED.
3. DONE (2026-10-08) — Q-045 answered: the CRM keeps referral counts only (enquiries, booked, attended; new and existing; revenue for allowed staff), locked monthly because the clinic pays on them.
4. FACT (clinic) — confirm the referral report (referrer shown next to the ad source, never added together) gives the clinic what it needs (Q-033 confirmation, not a design blocker).
5. BUSINESS — Which third-party platforms clinics need at launch (Q-040).
6. BUSINESS — Which plans self-serve signup offers and what each includes, including who pays WhatsApp's per-message charges, webhook endpoints and automation actions per plan (Q-022).
7. FACT — Written answers from the lawyer to legal questions 1–7 (question 3 clarified; question 7 naming the WhatsApp Cloud API path, Meta lead retrieval and, if wanted later, sending conversions back to Meta).
8. FACT (clinic) — Q-042 (WhatsApp number and provider), Q-043 (Meta access), Q-044 (current Ledsak automations).
9. FACT (tenant) — Q-002, Q-016, Q-017, Q-018 (revenue step estimated or hidden until the Unite release is verified), Q-020, Q-028, Q-030, Q-031, Q-036.
10. Done in this stage — the Accepted Decisions Register in 09 now lists the fourteen decisions accepted on 2026-10-08.

Stage 10 owner decisions — status after Stage 10 closed (2026-10-08, same day):
- Item 1 DONE — the owner sent the Unite email (Q-015). Awaiting Unite's answers and the release documents.
- Item 5 DONE — Q-040: no listed app on any integration platform at launch; generic webhook and HTTP use through the public API (mentor recommendation accepted).
- Item 6 DONE for structure — Q-022 (mentor recommendations accepted; detail in 08): each tenant pays Meta's WhatsApp charges directly (the platform is a Meta Tech Provider, no credit line); two plans that differ only by limits (Locations, staff users, automation actions per month, webhook endpoints, API rate), never by security or compliance; per-plan feature gating only when a real feature justifies it, through one entitlement check; plans sold as 3-, 6- or 12-month bundles (owner fact) with a monthly automation allowance inside every bundle (quota period independent of the billing term); over-limit rules by limit kind — capacity caps block additions only, rate limits throttle with no grace, the monthly allowance protects transactional patient messages by platform-defined category (PADR-035/048) while non-transactional automation is restricted under drop_after and fairness; warnings at about 80% and 95%; repeated notices with limit, impact, usage and actions; grace end stops non-transactional automation only; non-payment goes through the tenant lifecycle with a human gate. Prices are the owner's; values in Stage 13.
- Items 4, 8, 9 — one message to the clinic drafted for the owner to send (all clinic facts in one message, with mentor advice on Q-016, Q-018, Q-042 recorded in 08).
- Item 7 — written request to the lawyer drafted for the owner to send (seven questions; Q3 restated; Q4 with the keyed hash; Q7 naming WhatsApp, Meta lead forms and conversions).
- Teaching follow-up (2026-10-08, not a stage question): the owner asked for an explanation of "plans differ by limits, not features"; explained by the mentor. Own-words check on over-limit behaviour (a clinic reaching its monthly automation allowance while reminders are due): answer separated billing enforcement from patient safety, kept scheduled reminders running, specified admin notices (limit, impact, usage, actions, repeated) and admin actions. Missed: three kinds of limit (caps, allowances, rate limits); the recorded message-category rule (PADR-035) as the source of "critical" (recorded-rule recall, recurring); reminders for bookings made after exhaustion (the second effect); stale or bursting queued items (PADR-051 drop_after); grace end stopping reminders contradicted the stated principle; warnings before exhaustion (prevention before detection). Score 3/4 PROVISIONAL, NOT COUNTED: authorship was asked and not confirmed (the reply "Yes, I agree with recommendations" answered the recommendations). No area score changes either way (Workflow Automation and Cost and Operations already at 3). Not recorded in 06 unless authorship is confirmed.

### Stage 11 — Search Architecture
Status: COMPLETE (2026-10-11, fast mode). No critical Stage 11 gap; Q-014 resolved; PADR-053 ACCEPTED by the owner. Needs Review: recorded-rule recall (recurring) and neighbouring leak channels.
Result:
- Context check at the start (2026-10-08 to 2026-10-10): the clinic message was reported sent (2026-10-10); the lawyer gave further verbal answers only (2026-10-09: server and database in the UAE, access from anywhere is fine; 2026-10-11: "everything is fine, everything on point" as relayed); Unite answered the Q-015 email twice (2026-10-09 partial; 2026-10-10 detailed, with a new API URL and PatientSearch). Inconsistencies found and handled: (1) the Accepted PADR-004 said custom fields are "not full-text searchable in v1" while the Launch Scope Decision made it Build for launch — the later owner decision governs; annotated in PADR-004 (Stage 11 note) and the Stage 04 classification; (2) PADR-012 was Accepted as a whole while its search side was still to be validated — validated in Stage 11 without amendment; (3) two Unite answers contradict earlier information (cancelled appointments "we will try to include" vs "are returned with CVI"; partial updates vs the v0.0.5 full-record rule) — recorded as vendor-stated, to be proven on test data, no design change.
- Owner fact (2026-10-11): patient names are written in English letters in Unite and Ledsak (Q-014).
- Questions (fast mode, own words, both counted): Q1 a receptionist without the health permission searches "diabetes" while a health-classified custom field is searchable (3 — list membership as the leak and central enforcement found; counts, snippets, ranking, autocomplete and caches missed; the error-versus-silence distinction not made); Q2 where an erased patient's name can still be found or newly stored because of search after an unrelated restore (2.5 — broad list; three of four "gaps" were already recorded rules; names inside other people's records and search text in URLs missed).
- Area changes: none. Search held at 3, tested for the first time since the Stage 00 baseline; Security, Disaster Recovery and Data Architecture held at 3. Average ≈ 2.95/4 across 27 areas.
- Decisions: new PADR-053 (Search architecture: PostgreSQL search table on the primary with visibility tiers, written in the same transaction; name normalization with a platform variant dictionary and trigram matching; phone exact and last-digits search; exact Unite PIN within its clinic; scope inside the query; held-records search; erasure name sweep; POST /v1/search with no search text in URLs or logs; no query history or result caching; plan rule; measurement triggers and UAE-only engine path) — ACCEPTED 2026-10-11 ("As recommended -> Yes"); PADR-012 search side validated; Stage 11 notes on PADR-004, 012, 013, 015, 018, 020, 022, 029, 036, 046, 047; recorded change to PADR-032 (PIN strong match within the same clinic); Stage 11 classification, feature-scope, observability and testing additions in 05.
- Mentor defaults (not tested): everything in PADR-053 beyond field visibility in results (Q1) and erasure and restore in search (Q2).
- Research: R-017 (PostgreSQL 18 pg_trgm, unaccent, dictionaries and release notes; Arabic stemmer; Amazon OpenSearch Service and Azure AI Search in UAE regions); Stage 11 notes on R-001 and R-002 (Unite answers).
- New candidate requirements CR-106 to CR-112; Q-014 resolved; Q-006 and Q-008 resolved by vendor answers; Q-003, Q-015, Q-018, Q-002, Q-024 updated; new Q-046 (Unite test environment).
- Carried forward, not closed (respected scope): AI retrieval through the search layer (Stage 12); search values, index type, Arabic word-character proof and extension availability on the managed service (Stage 13); search tests and restore drill with search rebuild (Stage 14); recorded-rule recall re-check and review of the Unite proofs (Stage 15); search proof, variant dictionary seed and the Unite proofs under Q-046 (Stage 16).
Critical gaps after Stage 11: architecture-impacting legal answers only (external; written answers needed — the 2026-10-09 and 2026-10-11 answers are verbal).
Carried as Needs Review: recorded-rule recall (quote the deciding line in 05 before declaring a gap); neighbouring leak channels (every output of the same query); blast radius, slow-but-successful failures and blind spots (from earlier stages).

Stage 11 owner decisions (one list):
1. DONE (2026-10-11) — "Yes": PADR-053 ACCEPTED; PADR-012 search side validated.
2. DECIDE — Q-046, Unite test environment: (A, recommended) build against the platform's Unite simulator, ask Unite whether its documented sandbox (ucexternalapi-test.uniteemr.org) has the new Finance and Patient changes, and run the five proofs there; (B, fallback) a controlled live proof at one Location with dummy test patients created by the clinic, writes only to them, calls only from the UAE-hosted environment, nothing stored beyond the proof, redacted logs, the clinic's written agreement; (C) develop against live patient data — not acceptable. Until you choose, no development or testing uses the live Unite URL with real patients.
3. FACT — Send Unite the short follow-up drafted 2026-10-10 (is ucss-api.uniteae.care the live system; reversals carrying the Appointment ID; status list complete and new codes announced), adding one line: "Does your test environment (ucexternalapi-test.uniteemr.org) include the new Finance and Patient API changes?"
4. FACT / DECISION — Legal: the answers so far are verbal. Recommended: a short written reply from the lawyer to the seven numbered questions (an email is enough). If written answers cannot be obtained, the alternative is an explicit, recorded owner risk acceptance per question; the critical gap stays open until one of the two exists, and Stage 15 reviews it.
5. FACT (clinic) — Paste the clinic's replies to the 2026-10-10 message when they arrive (Q-002, 016, 017, 018, 020/031, 028, 030, 033, 036, 042, 043, 044), plus, if convenient, how the front desk usually finds a patient (phone, name or Unite file number; not blocking).

### Stage 12 — AI Architecture
Status: COMPLETE (2026-10-12, fast mode) — CONDITIONAL. Only the Q2b micro-check was counted in own words; Q1 and Q2 are provisional (authorship not confirmed), and a live own-words re-check of AI boundaries is added to Stage 15. No critical Stage 12 design gap: AI is built switched off until the PADR-054 gates pass.
Carry-over (added in Stage 02): AI residency constraint (PADR-024); AI tenant boundary rules (PADR-020). Added in Stage 04: AI retrieval applies field visibility through the field catalogue (PADR-036). Added in Stage 05: AI acts with the requesting user's Membership and effective scope; no AI service account with broader rights (PADR-040). Added in Stage 06: AI features that act through the API use the requesting user's session or a service client's role assignment, never a broader token (PADR-044). Added in Stage 08: AI jobs that run in the background (summaries, suggestions) are PADR-049 work items carrying the requesting Membership and re-checking it at delivery. Added in Stage 09: AI-suggested workflows are drafts built only from the platform trigger and action catalogue and published by a person under the PADR-051 publish checks; AI never publishes or acts as the automation actor. Added in Stage 10: AI summaries or questions about dashboards read the same rollups under the viewer's effective scope and revenue.view; never raw records across scope, never the portfolio view beyond the Memberships the owner holds (PADR-052). Added after Stage 10 (Q-022 plan rule): if an AI feature has a per-use cost, it is the first candidate for a plan limit or an entitlement; decide in Stage 12 whether AI usage is a limit (same code, an allowance, with the Q-022 over-limit rules) or an entitlement (the one central check). Added in Stage 11: AI retrieval and natural-language search go through the PADR-053 search layer and the field-visibility enforcement point — only the viewer's tiers, scope inside the query, held records excluded, erased records absent; AI translates questions into `POST /v1/search` or catalogue list filters, never raw SQL; any embedding or vector store is derived data under the PADR-053 engine rules (UAE region, sub-processor register, tenant filter from the one layer, tiers as filters, holds and erasures propagated with a measured lag, rebuilt after restore); prompts and questions that contain patient names follow the search-text rule (never logged or sent to telemetry); AI suggestions never draw on a term dictionary built over free text.
Result:
- Context check at the start (2026-10-11):
  - Q-046 decided by the owner: option B (controlled live proof), recorded with the mentor note in 08.
  - The Unite follow-up was sent; no answer yet. No new legal answers.
  - Clinic replies: none received (the owner's "some or all replies" selection was corrected on 2026-10-12).
- Inconsistencies found and handled:
  1. PADR-024 "v1 has no AI features" vs the Launch Scope Decision (annotated in 05 Part 2).
  2. An AI entitlement would change Q-022 decision 2 (resolved: AI is an allowance).
  3. Legal question 7 did not name an AI provider (added; new legal question 8, Q-047).
  4. PADR-016 "Messaging never decides by itself to send" vs an assistant that decides (resolved: a new Assistant module that sends through Messaging).
  5. 00 showed "Next Stage: 12" while the current stage was 12 (corrected).
  6. 05 exceeds the project tool's full-read limit (about 378 KB; 262,144 bytes shown). Stage 12 decisions are recorded in a new Part 2 file (explicit structure change; Part 1 unchanged).
- Research: R-018 — Bedrock In-Region/Geo/Global and the me-central-1 table; Azure deployment types; OpenAI UAE inference residency; Anthropic, OpenAI and Azure retention; OWASP LLM01:2025; WhatsApp terms on AI providers; DHA AI policy.
- Owner decisions (2026-10-11/12):
  - Q-046 = B.
  - AI launch scope = option C, recorded as bounded autonomy. Unbounded C was not recorded because it is not defensible for health data.
  - Plan rule = AI allowance (mentor default; no objection).
- Questions (fast mode):
  - Q1, prompt injection through WhatsApp (3, provisional, not counted): the capability-not-obedience principle was stated; the refusal leak, the output channel and the bound-Contact mechanism were missed.
  - Q2, silent residency breach after a switch to Global mode (3, provisional, not counted): silent success and prevention were right; PADR-024 was declared missing.
  - Q2b micro-check, fail-closed at peak (3, counted): patient side and who finds out found; holding message, 24-hour window and deadlines missed.
  - Q1 and Q2 contained wording from another assistant tool; authorship was asked and not confirmed.
- Area changes: none. AI Architecture held at 3 (first test since the Stage 00 baseline, Needs Review); Security and Reliability held at 3. Average ≈ 2.95/4 across 27 areas.
- Decisions:
  - New PADR-054 (AI architecture), RECOMMENDED FOR ACCEPTANCE: option C bounded autonomy with four gates; UAE-only gateway with allow-list, cloud policy and daily contract check; fail closed with hand-off; provider options and selection criteria; retention rules; no embeddings at launch; staff features act as the requesting user; assistant actor bound to one Contact with context minimization; propose → validate → confirm → execute; untrusted-content rules, output validator, generic refusals, hand-off with holding message and due time, loop cap; no logging or caching of AI content; interaction records; retrieval through the search layer and rollups; pool (e); AI allowance; disclosure and audit.
  - Proposed amendments to the Accepted PADR-043 (origin `assistant`) and PADR-049 (pool (e)).
  - Recorded changes to PADR-007, 016 (placement), 020, 022, 040; annotation of PADR-024.
  - Stage 12 notes on PADR-028, 029, 031, 035, 036, 039, 044, 047, 048, 051, 052, 053.
  - Correction of the in-chat default about assistant-origin workflow triggers: assistant-origin writes do trigger workflows.
  - All of the above are in claude/05_CRM_ARCHITECTURE_DECISIONS_PART2.md.
- Mentor defaults (not tested): everything in PADR-054 beyond fail-closed behaviour (Q2b); values added to Q-039.
- New candidate requirements CR-113 to CR-127. New questions Q-047 (legal question 8), Q-048 (AI vendor written in-region confirmation), Q-049 (clinic assistant content and coverage). Q-001, Q-022, Q-039 and Q-046 updated.
- Carried forward, not closed: AI provider choice and GPU availability, pool (e) sizing and AI values (Stage 13); AI proof on test data (Stage 14); live AI re-check and review of legal answers 7–8 (Stage 15); knowledge set seed and assistant build order (Stage 16).

Critical gaps after Stage 12: architecture-impacting legal answers only (external; written answers needed, now questions 1–8).

Carried as Needs Review:
- recorded-rule recall (search 05 Part 1 and Part 2 by topic before declaring a rule missing);
- the second effect (holding message, windows, deadlines);
- neighbouring channels (refusals and replies as output channels);
- external-tool use.

Stage 12 owner decisions (one list):
1. ACCEPT — PADR-054 as recommended, with the two amendments to Accepted decisions: PADR-043 (add change-feed origin `assistant`) and PADR-049 (add worker pool (e) for AI). Answering "yes" is enough. Until you answer they stay Proposed and AI cannot be switched on.
2. CONFIRM — Did you write Stage 12 Q1 and Q2 yourself? If yes, they count (no area score changes either way).
3. FACT — Legal: send the lawyer the written request with question 7 now naming the AI model provider and the new question 8 (Q-047, patient-facing AI). Written answers (or your recorded risk acceptance per question) are needed before go-live and before AI is switched on.
4. FACT — Q-046 option B: get the clinic's written agreement for the controlled Unite proof. Forward Unite's reply to the follow-up when it arrives; if their sandbox has the new changes, the proofs run there first.
5. FACT (clinic) — Paste the clinic's replies to the 2026-10-10 message when they arrive, and add Q-049 (assistant content, actions, languages, out-of-hours coverage) to the next clinic message.
6. Default kept unless you object — Stage 12 decisions live in claude/05_CRM_ARCHITECTURE_DECISIONS_PART2.md, because Part 1 exceeds the tool's read limit; Stage 16 re-organizes 05 into smaller files.

Stage 12 owner decisions — status at Stage 13 (2026-10-12): item 1 DONE (PADR-054 and both amendments ACCEPTED); item 2 answered "Mixed" (Q1/Q2 stay not counted); items 3–5 not moved; item 6 kept.

### Stage 13 — Infrastructure, Scalability & Reliability
Status: COMPLETE (2026-10-13, fast mode; closed at the start of Stage 14). Original status: decisions recorded 2026-10-12, completion pending a counted own-words answer. Closed by Q2 (counted 2.5/4) and the residency check (counted 3/4); the residency misconception, which recurred three times, was answered correctly in own words.
Carry-over: Infrastructure 2/4, PADR-008, PADR-016, Q-013, polling load per location. Added in Stage 02: quota values (PADR-022, Q-022); UAE cloud regions (Q-023); connection pooler behaviour; managed PostgreSQL role restrictions (R-005 open issues); RLS policy performance. Added in Stage 04: custom field guardrail values; btree_gin availability; planner statistics for the typed index table; filter latency target that triggers the typed index table (R-007). Added in Stage 05: choose the identity provider product together with the cloud provider (Q-037, PADR-039); key management service and secret store in the UAE region (PADR-041). Added in Stage 06: API values (Q-039); rate-limit values per plan and client; whether the identity product can be the OAuth authorization server for machine clients (Q-037, PADR-044); change-entry and idempotency table growth and cleanup. Added in Stage 07: Unite polling windows, intervals and load against vendor limits (PADR-046, Q-015 item 14); mass-absence threshold, rebook match time and grace hold values (Q-039); inbound endpoint capacity and Meta lead-retrieval limits; WhatsApp messaging limits and volume per plan (Q-022). Added in Stage 08: async values (Q-039: dispatcher interval, items per tenant per round, lease lengths, retry policies, housekeeping retention, webhook timeout and limits); worker counts per pool; measured claim latency, work-table write load, vacuum and housekeeping; triggers for partitioning the work table or adding a broker (PADR-049); choice of a maintained PostgreSQL-backed job library against the PADR-049 rule list; connection pooler behaviour with the claim transaction; webhook egress filter and static egress IP seam (PADR-050). Added in Stage 09: workflow values (Q-039: chain depth, circuit-breaker thresholds, run-history retention, per-tenant automation action quota per plan); timer volume in pool b (reminders for every booking) and timer lag target. Added in Stage 10: analytics values (Q-039: re-queue delay, replica lag alert, dirty-key alert, nightly recompute window, run-facts retention, commission period); typical replica lag and whether the managed PostgreSQL service lets the application read `pg_last_wal_replay_lsn()` and `pg_last_xact_replay_timestamp()` on replicas (R-016); rollup table sizes, recompute throughput in pool (d), partitioning of rollup tables; triggers for a dedicated reporting pool, a second replica or an analytics store (PADR-052). Added after Stage 10 (owner decisions Q-022, 2026-10-08): limit values for the two plans (Locations, staff users, automation actions per month, webhook endpoints, API rate); plan-limit values (warning thresholds about 80% and 95%, notice frequency, grace length); write the PADR-022 note recording the plan rule (plans differ by limits only; plan definitions as data with an entitlement seam; security, compliance and data-protection capabilities never plan-limited), bundles with a monthly allowance (quota period independent of billing term), and the over-limit rules by limit kind (08, Q-022 decision 4); confirm against the PADR-031 per-kind pause declarations what transactional patient messages do when a tenant is suspended after bundle expiry or non-payment (the rule: a commercial limit never silently stops patient-facing messages; any stop is a human decision); WhatsApp message volume shown to each tenant (charges paid by the tenant to Meta). Added in Stage 11: search values (minimum query lengths, similarity thresholds, result cap, statement time limit, per-user search rate in the UI share, p95 latency target); trigram index type (GIN vs GiST) by measurement; proof that Arabic letters are word characters for pg_trgm and full-text parsing under the managed service's collation provider; availability of pg_trgm and unaccent and whether custom text search files can be installed (R-017); search-table size and write amplification; the AWS me-central-1 service-disruption notice seen on 2026-10-08, with Q-023; Unite pacing per connection although Unite reports no rate limit, and response-size and timeout checks for unpaged GetAllAppointments. Added in Stage 12:
- AI provider choice, together with the cloud provider (Q-023) and the identity product (Q-037): written in-region confirmation per model and deployment type, abuse-monitoring storage location and retention, and zero-retention eligibility (Q-048, R-018).
- The cloud policy mechanism that denies Global, cross-Region, Geo and Data Zone inference.
- GPU instance availability in the UAE regions, if self-hosting is needed.
- Worker pool (e) sizing and AI latency targets.
- AI values (Q-039: reply cap, drop_after, interaction-record retention, token caps, per-minute AI rate, monthly AI allowance per plan).
- Stage 13 decisions are recorded in 05 Part 2.

Result:
- Context check (2026-10-12): nothing external moved (no legal request sent or answered, no Unite reply, no clinic replies, no Q-046 written agreement). PADR-054 ACCEPTED with both amendments; Stage 12 Q1/Q2 authorship "Mixed" (not counted).
- Inconsistencies found and handled (05 Part 2):
  1. A suspended tenant's patients would get silence (PADR-031 vs PADR-054 and the Q-022 rule) — resolved by the PADR-031 recorded change.
  2. The pool for the assistant's reply (PADR-054 H vs PADR-049) — clarified: inference in (e), send in (a).
  3. Pool (b) wording in PADR-022 — no change.
  4. Q-023 and the me-central-1 notice not researched — done (R-019).
- Research: R-019 (UAE clouds; AWS me-central-1 disruption), R-020 (Azure UAE), R-021 (AWS India), R-022 (UAE health-data law, DHA policies, PDPL, India DPDP — lawyer briefing).
- Owner decisions (2026-10-12, in order):
  1. Cloud: Azure UAE North + UAE Central, after AWS me-central-1 was found unable to reliably run applications and Google Cloud without a UAE region.
  2. Structure: frontend, backend codebase deployed as API and workers (one deployment per pool), Keycloak, one PostgreSQL. Team of 1–2 developers.
  3. Plan limit values accepted.
  4. Suspended clinics' patients protected for 30 days.
  5. Multi-tenancy proposal (one database, tenant ID per row, vertical first) — this is PADR-003.
  6. Hosting in India on the lawyer's verbal advice, with a confirmed risk acceptance.
  7. After the DHA policies were found: build and test on AWS India with synthetic data only, keep the backend portable, and choose the production country before go-live after the written legal answer.
- Decisions:
  - New PADR-055 (infrastructure, hosting, deployment, scaling, recovery) — ACCEPTED for the owner-decided parts.
  - New PADR-056 (AI provider path per production target) — Proposed, recommended.
  - Recorded changes: PADR-024 (hosting country chosen at the production gate) and PADR-031 (suspension rule).
  - Clarification of PADR-054 H.
  - PADR-022 plan-rule note with values.
  - Stage 13 notes on PADR-003, 008 (validated), 011, 016, 019, 021, 023, 025, 039, 041, 044, 049, 050, 052, 053.
  - All of these are in 05 Part 2.
- Questions (fast mode): Q1 region failure explained at the learner's request (not counted); the key micro-check superseded; Q2 fixed AI cost not answered (asked four times). Misconceptions corrected in conversation: only the database in-country; microservices for a large project; multi-tenancy as a database per client; "no issue so far" as permission.
- Area changes: none. Infrastructure stays 2/4; Load Balancing and Cost / Operations not assessed. Average ≈ 2.95/4 across 27 areas.
- Mentor error recorded: the first Azure proposal was sized for fifty clinics; simplified after the owner's challenge.
- New candidate requirements CR-128 to CR-135. New question Q-050 (legal question 9, production hosting country). Q-023 and Q-037 resolved (proposed). Q-001, Q-022, Q-024, Q-026, Q-039, Q-046 and Q-048 updated.

Critical gaps after Stage 13: architecture-impacting legal answers (external; written answers to questions 1–9, now including the production hosting country, Q-050).

Carried as Needs Review: infrastructure, load balancing and cost understanding (no counted answer); residency regression (processing counts); recorded-rule recall; external-tool use.

Stage 13 owner decisions (one list):
1. ANSWER — Q2 in your own words (closes Stage 13): "Reserved AI capacity in the UAE costs about $8,450 a month even with no use; one clinic pays a few hundred dollars a month. Would you switch AI on for the first clinic at that price? If not, what would you do instead?"
2. FACT / LEGAL — Send the lawyer the written request with questions 1–9: question 1 with the three DHA policies attached (R-022); question 7 naming the AI provider; question 8 (patient-facing AI, Q-047); new question 9 (production hosting country, Q-050). Written answers, or your recorded risk acceptance per question.
3. DECIDE (after item 2) — production target A (AWS India) or B (Azure UAE). Until then no real patient data anywhere.
4. ACTION — Create production and non-production AWS accounts under AWS Organizations; enable the Hyderabad Region (opt-in); development and test in Mumbai with synthetic data only.
5. ACTION (only if Target B becomes likely) — request Azure UAE Central access early.
6. ACCEPT — PADR-056 (AI provider path per production target) as recommended. Answering "yes" is enough.
7. FACT (clinic) — the contract states the hosting country and sub-processors (CR-128); the clinic's main phone number for the suspension holding reply (CR-130).
8. FACT (carried) — the clinic's written agreement for the Q-046 controlled proof (now run only from the production-country environment); Unite's reply to the follow-up; clinic replies including Q-049.

### Stage 14 — Testing, Observability & Disaster Recovery
Status: COMPLETE (2026-10-13, fast mode). Decisions PADR-057, 058, 059 accepted; development readiness NOT READY (legal gap 3 carried; proofs not yet run in AWS).
Carry-over: PADR-011. Added in Stage 02: CI isolation suite and restore-marker tests (05 Testing additions); restore drills (PADR-021); expand/contract verification (PADR-025); in-country DR target (Q-023). Added in Stage 03: backup retention window = erasure lag (Q-032); restore drills with erased IDs, shared records and external re-fetch (PADR-030). Added in Stage 04: Stage 04 testing additions in 05 (custom field lifecycle, erasure coverage, visibility paths, no-event migrations); typed index table rebuilt after restore. Added in Stage 05: Stage 05 testing additions in 05 (authorization tests per consumer path, escalation tests, revocation at use, session timeouts, operator-access expiry); security alerts (denied escalation, emergency override, key use). Added in Stage 06: Stage 06 testing and observability additions in 05 (API contract tests, idempotency, concurrency, change-feed gap test, webhook signing, cross-tenant 404, deprecated-field usage); OWASP API Security guidance (07 backlog). Added in Stage 07: Stage 07 testing and observability additions in 05 (Unite simulator scenarios, inbound pipeline tests, WhatsApp template and consent tests; per-Location sync alerts, sweep recoveries, parked items, template health); restore drill includes the confirmation sweep and fingerprint rebuild. Added in Stage 08: Stage 08 testing and observability additions in 05 (crash after external call, fencing, ordering-key exclusivity, fairness under bulk load, bulkhead isolation from slow webhook receivers, SSRF, pause and expiry, no business events from restore-origin writes; oldest-due-item age, expired leases, dead items by owner, sequencer absence-of-success, endpoint health and latency); restore drill checks that work items are held during maintenance and re-evaluated on reopening. Added in Stage 09: Stage 09 testing and observability additions in 05 (controllable clock; anchored reminders after reschedules; cancel-and-recreate triggers nothing; no runs from restore, migration, import or replayed requests; loop layers and circuit breaker; idempotent steps after a crash; fail-closed conditions; publish-time permission checks; template field rules; per-workflow run metrics and timer lag); restore drill checks that no workflow runs start from restore-origin writes. Added in Stage 10: Stage 10 testing and observability additions in 05 (delayed replica never publishes stale numbers as fresh; unchanged re-reads dirty nothing; coalescing; rebuild after restore without events; late links moving revenue between periods; revenue omitted on every path without revenue.view; portfolio view per tenant; locked referral months with next-month adjustments; click ID erasure; staff activity excludes automation; dirty-key age, replica lag and recompute absence-of-success alerts); restore drill rebuilds rollups and checks the funnel against source data. Added after Stage 10 (Q-022): plan-limit tests on a controllable clock — the same code on both plans; capacity caps block additions but never remove existing items; rate limits throttle without grace; with the monthly allowance exhausted, transactional reminders are still sent, including for bookings made after exhaustion; a tenant cannot mark its own workflow as protected; held non-transactional items past drop_after are dropped, not sent late, and are released with fairness (no burst at the monthly reset); grace end stops non-transactional automation only; warnings at the thresholds and repeated notices; downgrade and bundle-expiry paths never stop transactional patient messages without a human decision. Added in Stage 11: Stage 11 testing and observability additions in 05 (visibility tiers in results, counts, snippets and suggestions; named-field filter error vs silent free text; scope and cross-tenant; held-records search; erasure and restore with search rebuild and the erasure name sweep; no search text in logs, URLs or telemetry; name variants and phone formats; PIN per clinic; search latency and timeouts); restore drill rebuilds the search table and confirms erased IDs are not searchable. Added in Stage 12 — the Stage 12 testing and observability additions (05 Part 2):
- prompt-injection suite, direct and indirect, including the Q1 scenario;
- residency guard and contract-check failure; output validator; non-disclosing refusals;
- no assistant for shared, unresolved, held or erased Contacts;
- confirmation and the PADR-047 path for assistant booking actions;
- hand-off with holding message and due time (gateway down, allowance exhausted, paused tenant, 24-hour window closing, drop_after);
- loop cap against an auto-responder; Membership revoked during background summaries;
- no AI content in logs, no AI caching, pool (e) isolation from pool (a);
- AI observability: latency, oldest pool (e) item, hand-off rate, injection flags, contract-check status, allowance usage.
Added in Stage 13:
- Close Stage 13 first: Q2 in own words.
- Proofs on the chosen managed PostgreSQL (development on AWS RDS now; Azure Flexible Server if Target B): the application role is not the owner, not an admin-group member (`rds_superuser` / `azure_pg_admin`) and has no BYPASSRLS; FORCE RLS on every tenant table; SET LOCAL through transaction pooling (no RDS Proxy); Arabic letters as word characters for pg_trgm and full-text search under the database locale; `pg_last_wal_replay_lsn()` and `pg_last_xact_replay_timestamp()` callable by the application role on the replica; RLS policy overhead.
- Load test at three times the first tenant's expected peak: claim latency, work-table bloat and vacuum, replica lag, search p95 (target 300 ms), API p95 (target 500 ms).
- Deploy test: a rolling deploy with an expand/contract migration under traffic and running workers; readiness unaffected by a simulated Unite outage.
- Recovery drills: zone failover; region recovery from the cross-region backup copy into the recovery region, built from code, with RPO and RTO measured against PADR-055 G; single-tenant restore; backup retention 35 days as the erasure lag (Q-032).
- Suspension test (PADR-031 Stage 13 change): reminders continue, at most one holding reply per 24 hours, everything else stopped, a 30-day human decision.
- Region-deny and AI policy tests: Bedrock Global, `apac.` and non-`in.` profiles refused; the Azure deployment-type policy (if Target B).
- Stage 13 observability additions (05 Part 2): copies and restarts per deployment unit; database CPU, credits, connections, lag; work-table health; cross-region backup copy age; policy denials; certificate expiry; daily cost against budget.

Result (Stage 14, 2026-10-13):
- Stage 13 closed first (Q2 counted 2.5/4; residency check counted 3/4).
- Owner decisions: PADR-056 accepted with the Target B change (OpenAI UAE regional project replaces Azure OpenAI Regional Provisioned); PADR-008 accepted; carers (Q-034) Build for launch; production country decide later; no lawyer follow-up; the four recommendations accepted (separate backup account with a locked vault; CloudWatch first; region-loss RPO ≤ 1 hour as a measured target; quarterly zone-failover and single-tenant-restore drills, Hyderabad region drill twice a year).
- Decisions (05 Part 2): PADR-057 (test layers, proofs, release gates, AI region guard), PADR-058 (recovery targets per failure, backup account with Vault Lock, erasure lag, single-tenant restore follow-up, drills), PADR-059 (telemetry rules, SLOs, alerts, on-call, runbooks, CloudWatch first). Proposed PADR-054 amendment (clinic and emergency numbers in the holding reply; "emergency triage" never autonomous) awaits the owner's yes.
- Inconsistencies found and resolved: RPO (PADR-011 15 min vs PADR-055 G 1 h); erasure lag vs locked exports; backup protection vs production-account backups; readiness check vs expand/contract; PADR-008 and Q-032 bookkeeping; skipped reminders in a restore (new gap).
- Mentor error recorded: the air-gapped vault was proposed but does not list RDS DB instances; replaced by a standard AWS Backup vault with Vault Lock in a separate backup account.
- Built and tested offline: the AI region guard (claude/12_CRM_AI_REGION_GUARD.md).
- Research: R-023, R-024. New: Q-051. Resolved: Q-032 (35 days), Q-034 (for design). Updated: Q-001, 024, 025, 029, 038, 047, 050 with the lawyer's written reply of 2026-10-13.
- Critical gaps: legal gap 3 narrowed, not closed; guard and backup behaviour not yet proven in AWS.

### Stage 15 — Final Architecture Audit
Status: NOT STARTED (deep mode, ~4 questions)
Carry-over (added in Stage 02): re-check Tenant Isolation (Needs Review). Added in Stage 03: re-check the three reasoning habits (strongest argument, failure-mode depth, contradictions with recorded items). Added in Stage 04: own-words answers only; re-check Dynamic Configuration and Custom Fields. Added in Stage 05: live own-words re-check of authorization (tenant-defined permissions, escalation paths) and identity (why roles are not in tokens; the identity provider boundary); independent review of the whole design by a reviewer that has not seen the discussions; review of legal answers received and their architecture impact. Added in Stage 06: own-words re-check of API contract shape (collections following the domain, references by ID, each fact once, core names, raw codes in external references); review of written legal answers against PADR-023, 029, 042 (verbal answers recorded 2026-10-07). Added in Stage 07: own-words re-check of integration failure modes (the second patient-side effect, blast radius, prevention before detection); review of Unite's answers to Q-015 against PADR-046/047 values; review of the WhatsApp legal answer (question 7) against PADR-024/048. Added in Stage 08: own-words re-check of blast radius on a shared resource (what waits, the smallest unit that can fail, whether the failure is ever counted) and of the second effect of a crash (every job in the chain with the same gap). Added in Stage 09: own-words re-check of loop protection (which recorded rule stops a loop before it starts, why a static check alone is not enough, what contains a loop through an outside system). Added in Stage 10: own-words re-check of slow-but-successful failures (a job that succeeds with wrong output) and of blast radius across every consumer of one write (feed, webhooks, automations, rollups, work table); review the clinic's confirmation of the referral count report (Q-033). Added after Stage 10: if authorship of the over-limit answer was never confirmed, a short live own-words re-check of the over-limit rules (which limits get a grace period and why; where "critical" comes from; the booking made after exhaustion). Added in Stage 11: own-words re-check of recorded-rule recall (quote the deciding line in 05 before declaring a gap; Stage 11 Q2 declared three recorded rules as gaps) and of neighbouring leak channels (every output of the same query: rows, counts, snippets, order, suggestions, caches); review the Unite proof results against the contradictory vendor answers (CVI for cancellations; partial updates) and PADR-046/047; review the verbal legal answers of 2026-10-09 and 2026-10-11 and whatever written answers or risk acceptances exist. Added in Stage 12:
- a live own-words re-check of AI boundaries: if the model obeyed an attacker completely, what could it reach and send; why the assistant actor is bound to one Contact; replies and refusals as output channels; why Global mode must be impossible rather than monitored;
- review of legal questions 7 and 8 (Q-047) and of the AI vendor confirmation (Q-048) against PADR-054;
- confirm or record Stage 12 Q1/Q2 authorship;
- recorded-rule recall across 05 Part 1 and Part 2.
Added in Stage 13:
- Live own-words re-check of infrastructure: zone vs region failure; what must exist in the recovery region before an incident; why processing, not only storage, counts for residency.
- Live own-words re-check of load balancing: readiness vs liveness; why vendors never decide readiness; why no global edge in front of the API.
- Live own-words re-check of cost: fixed vs variable cost; cost per clinic as clinics are added; when a fixed AI capacity purchase makes sense.
- Review the written legal answers to questions 1 and 9 against PADR-024, PADR-055 and the DHA policies (R-022); review the owner's risk acceptance.
- Recorded-rule recall: the PADR-024 regression ("only the database in-country").

Added in Stage 14:
- Review the lawyer's written reply (Q-001, 024, 025, 029, 038, 047, 050) against PADR-024, 029, 042, 054, 055, 058; apply the PADR-029/042 change (no separate 25-year CRM copy if Unite retains clinical records, answer 3).
- Owner decision on the proposed PADR-054 amendment.
- Live own-words re-checks: why Global inference must be impossible rather than monitored (layers; CloudTrail `inferenceRegion`); restore of one tenant (including skipped reminders and the Unite sweep); erasure lag equals the longest-lived copy; per-failure recovery targets; Cost / Operations (cost per clinic as clinics are added).
- Recorded-rule recall across 05 Part 1 and Part 2; confirm no remaining internal contradiction (the five Stage 14 inconsistencies are resolved).
- Independent review of PADR-057, 058, 059 (mentor defaults, not tested).

### Stage 16 — Development Blueprint
Status: NOT STARTED (fast mode, decisions)
Carry-over: v1 Feature Scope (05). Added in Stage 02: tenant provisioning and offboarding process (PADR-021, Q-026). Added in Stage 03: offboarding runbook (PADR-031); import plan and go-live threshold (PADR-032, Q-020, Q-031). Added in Stage 04: import mapping of Ledsak custom and "referred by" fields; custom field setup for the first tenant. Added in Stage 05: proofs on test data before full development — tenant isolation in PostgreSQL, Unite sync with simulated failures, session and Membership revocation; consolidate the 09 blueprint. Added in Stage 06: full launch feature list, build order and effort under the Launch Scope Decision; API style guide (re-read the RFCs listed in R-011); OpenAPI contract and partner sandbox before partners; proof on test data of the change feed (late-committing transaction, restore-origin entries); verify mainstream multi-party deal models before building Deal Parties (R-004). Added in Stage 07: Unite proof on test data with the PADR-046/047 simulator scenarios; inbound pipeline proof; Meta app review, business verification and WhatsApp Tech Provider onboarding requirements (07 backlog); first tenant's WhatsApp number migration plan (Q-042); third-party platform listings (Q-040 — decided 2026-10-08: none at launch; document generic webhook and HTTP use instead). Added in Stage 08: work-queue proof on test data (06 Final Readiness Gate, Stage 08 addition); the work-kind registry as an early build item, because every module depends on it; webhook receiver documentation (duplicates, out-of-order deliveries, fast acknowledgement, replay). Added in Stage 09: dental workflow templates seeded from the clinic's current automations (Q-044); workflow proof on a controllable clock (06 Final Readiness Gate, Stage 09 addition); the trigger and action registry with its CI check as an early build item. Added in Stage 10: dashboard and report build order; reporting proof on test data (06 Final Readiness Gate, Stage 10 addition); the rollup-kind registry (events that dirty each kind, CI check) as an early build item; Conversions API send-back stays a seam pending legal question 7. Added after Stage 10 (Q-022): Tech Provider onboarding in which each tenant adds its own payment method in Meta after signup; plan definitions as data (two plans, limits only) in the signup and billing flow; bundle terms (3, 6, 12 months) with renewal reminders and a monthly allowance reset; usage page for tenant admins (current usage per limit, warnings, WhatsApp message volume); the plan-limit check as one platform component used by every module (an early build item, like the registries). Added in Stage 11: search proof on test data (06 Final Readiness Gate, Stage 11 addition); a seed list for the variant dictionary (common Arabic names written in English letters in the UAE, reviewed with the clinic); the erasure review list and held-records search screens; the five Unite proofs (cancel returns CVI; reschedule keeps the ID; one-field update; invoice and reversal Appointment IDs; PIN per clinic) on a sandbox or under the Q-046 controlled-proof rules (Q-046 decided 2026-10-11: option B with conditions). Added in Stage 12:
- AI build order: gateway, metering and pool (e) early (shared components); staff assist and the patient assistant last, switched off until the PADR-054 gates pass.
- Knowledge set seed for the first clinic and dental knowledge-set templates (Q-049).
- Assistant disclosure and holding-message wording (with Q-047).
- AI proof on test data (06 Final Readiness Gate, Stage 12 addition).
- Re-organize 05 into smaller files by decision range, so each can be read in full.
Added in Stage 13:
- Infrastructure as code (Terraform): Target A now; Target B kept buildable from code.
- The production gate checklist (PADR-055 B; 06 Final Readiness Gate, Stage 13 addition).
- Portability adapters (storage, secrets, keys, email, AI, wake-up) as early build items.
- Keycloak set-up: realms per environment, passkeys and MFA, SSO federation, OAuth clients for service clients with a tenant claim, third-party consent.
- Clinic contract template with the hosting-country and sub-processor disclosure.
- Budget with verified unit prices (AWS Pricing Calculator; Meta's WhatsApp rate card).
- AWS Organizations and service control policies (Region deny; Bedrock Global and non-`in.` deny).
- Runbooks: deploy, rollback, region recovery, Keycloak upgrade.

Added in Stage 14:
- Run the AI region guard in a non-production AWS account (SCP in the management account; IAM role; `guard_check.py` daily; CloudTrail check) and record the output and model families under `in.`.
- Create the backup account; AWS Backup vault with Vault Lock (governance in non-production); daily copy; test RDS PostgreSQL 18 support and Vault Lock on copied-in recovery points; compliance mode at the production gate with the owner.
- Run the managed PostgreSQL proofs; the isolation suite and telemetry privacy test in CI; load test (Q-051 numbers); deploy test.
- Run the first zone-failover, single-tenant-restore and Hyderabad region drills; write RPO and RTO into PADR-058 A.
- CloudWatch dashboards, alarms, SLO burn alerts, on-call rota and the 8–9 runbooks.
- Re-arm-or-call-list step for reminders skipped in a restore.
- Re-organize 05 into smaller files by decision range (Part 1 is over the read limit).

## Stage Completion Rule

A stage can be marked COMPLETE only when:

1. The required concepts have been taught.
2. My understanding has been tested.
3. Critical misconceptions are resolved.
4. Important architecture decisions are documented.
5. Required research is recorded.
6. Relevant project knowledge is updated.
7. The next-stage handoff prompt has been generated.

## Working Rule (added in Stage 04)

Answers are assessed only when written in my own words. If another tool is used for research, it must be given the current Project Knowledge files from this project, and its output is not submitted as my answer. When citing Project Knowledge, quote the line with its PADR, CR or Q number.

## Working Method (changed in Stage 05, 2026-10-06 — explicit change at the owner's request)

Middle mode replaces normal mode (~13–14 questions per stage):
- Deep (about 5–6 questions, every topic tested or explicitly carried): Stage 06 API, Stage 07 Integration, Stage 15 Final audit. Reason: mistakes there are expensive or hard to reverse (permanent API contract, double bookings, readiness gate).
- Fast (about 1–2 questions): Stages 08–14 and 16. The mentor takes industry-standard defaults consistent with Project Knowledge and records them as "mentor default, accepted by owner"; only owner decisions and one own-words check per stage are asked.
- Every stage ends with a single list of owner decisions, updated Project Knowledge and the next-stage prompt, managed by the mentor.
- Safeguards: independent review in Stage 15; proofs on test data before full development (Stage 16); legal review before go-live.
- Scores move only on counted own-words answers.

Owner instructions (2026-10-07):
- Launch scope: a complete, sellable product at launch, no phased MVP (05, Launch Scope Decision). Scale and infrastructure options stay measurement-triggered (mentor recommendation accepted).
- The mentor proposes the recommended, industry-standard answer for every design choice and records it; the owner is asked only for genuine business decisions (pricing, which customers, what clinics need) and facts only the owner can obtain (tenant, Unite, lawyer). Deep-stage own-words checks remain, so the owner can defend the design.
- Stage 06 observation: when the learner asks the mentor to answer an own-words check, the answer is recorded as explained and the area score does not move; a deep stage can close only if enough own-words answers are given (Stage 06 closed on Q2–Q5; Stage 07 closed on Q1–Q5; Stage 08, fast, closed on Q1–Q2; Stage 09, fast, closed on Q1–Q2; Stage 10, fast, closed on Q1–Q2; Stage 11, fast, closed on Q1–Q2; Stage 12, fast, closed CONDITIONAL on the counted Q2b micro-check, with Q1 and Q2 provisional because authorship was not confirmed; Stage 13, fast, decisions recorded 2026-10-12 and closed 2026-10-13 on Q2 and the residency check; Stage 14, fast, closed on Q1 plus the two Stage 13 close-out answers).

## Document Paths (Stage 06)

The project tool stores documents it creates in a `claude/` folder and cannot recreate root-level names. 00, 05 and 10 therefore live at `claude/00_CRM_PROJECT_INDEX.md`, `claude/05_CRM_ARCHITECTURE_DECISIONS.md` and `claude/10_CRM_STAGE_STATUS.md`; the other documents stay at the root. Content and numbering are unchanged.

Stage 12 (2026-10-12, explicit structure change): claude/05_CRM_ARCHITECTURE_DECISIONS.md (Part 1, about 378 KB) exceeds the project tool's full-read limit: 262,144 bytes are shown, and the rest is reachable only through search. Part 1 is left unchanged. New decisions and notes from Stage 12 on are in claude/05_CRM_ARCHITECTURE_DECISIONS_PART2.md. Read both.

Stage 14 (2026-10-13): claude/12_CRM_AI_REGION_GUARD.md holds the AI region guard (policies, script, procedure). The temporary claude/11_CRM_STAGE14_CHECKPOINT.md was merged into 00, 05 Part 2, 06, 07, 08 and 10 and deleted.

## Current Stage

Stage:
14 — Testing, Observability & Disaster Recovery — COMPLETE (fast mode, 2026-10-13). Stage 13 also complete.

Current Status:
COMPLETE. Next: Stage 15 — Final Architecture Audit (deep mode, about 4 questions).

Next Action:
1. Decide the proposed PADR-054 amendment (yes or no).
2. Supply the lawyer's name, firm, date and the original email for the record.
3. Create the AWS accounts (production, non-production, backup) under AWS Organizations; enable Hyderabad; then run the guard and the PostgreSQL proofs.
4. Clinic facts: Q-049, CR-128, CR-130, Q-046 agreement, Q-051 peak numbers.
5. Start a new chat in this project and paste the Stage 15 prompt.
