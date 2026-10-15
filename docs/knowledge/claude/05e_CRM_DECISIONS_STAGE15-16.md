# CRM Architecture Decisions — Stage 15 and Stage 16 records (PADR-060 onward)

> Structure note (2026-10-14, Stage 16, explicit change, not silent). The 05 decision set is now split by range so every file can be read in full: 05a (PADR-001–018), 05b (019–034), 05c (035–048), 05d (049–053 and the scope sections), `claude/05_CRM_ARCHITECTURE_DECISIONS_PART2.md` (PADR-054–059 and the Stage 12–14 notes, unchanged) and this file (Stage 15 and Stage 16 records, PADR-060 onward). The index is `claude/05_CRM_DECISIONS_INDEX.md`. The former Part 1 (`claude/05_CRM_ARCHITECTURE_DECISIONS.md`) is retired; its content is in 05a–05d verbatim except Status lines. The Stage 15 checkpoint (`claude/13_CRM_STAGE15_CHECKPOINT.md`) is merged here (section 2) and into 06, 07, 08 and 10, then deleted. This file is the latest record: where it differs from an earlier file, this file governs.

Totals after Stage 16 decisions (2026-10-14): 61 Accepted, 0 Proposed (PADR-001 to PADR-061). After the owner's acceptances of 2026-10-15 (section 12): 68 Accepted, 0 Proposed (PADR-001 to PADR-068).

---

## 1. Standing owner rule — legal and regulatory matters (2026-10-14)

Owner instruction, recorded as a rule for every later stage: legal, regulatory and ethical compliance is owned by the owner's team and lawyers. Consequences for the architecture work:
- No design waits on a legal answer, and no legal question is a development-readiness gate.
- The product hard-codes no country's or regulator's rules. It ships compliance mechanisms as settings and capabilities the owner's team uses as it decides: where data is hosted (a deployment setting), consent and opt-out records, erasure, retention holds, audit logs, tenant-approved operator access, field visibility, data classification, optional access-location restrictions.
- The mentor still raises product risks: security, tenant isolation, patient safety (for example the AI never gives clinical advice), data loss, silent failures, and anything that would break the product or mislead a user. These are product quality, not law.
- Facts the owner supplies about laws or customers are recorded as owner facts. Earlier legal questions (Q-001, Q-024, Q-025, Q-029, Q-038, Q-047, Q-050 and legal questions 1–9) are owner-owned from 2026-10-14; they no longer appear in the readiness gate.
- Earlier legal notes inside decisions stay as history; where they conflict with this rule, this rule governs.

---

## 2. Stage 15 records (merged from claude/13, 2026-10-13 to 2026-10-14)

### 2.1 Stage 15 status
- Final Architecture Audit: COMPLETE — CONDITIONAL (deep mode, multiple choice at the learner's request). Conditions: the owner answers the decision list (answered 2026-10-14, section 3); the Needs Review carry-overs are re-checked in Stage 16 before each related build item (done as own-words checks 1–5 in Stage 16).
- Development readiness at the end of Stage 15: NOT READY (legal gap 3 narrowed; no AWS accounts, so no guard, backup or PostgreSQL proof had run; PADR-058/059 review amendments awaiting the owner).

### 2.2 PADR-054 (Accepted) — AMENDMENT APPROVED (owner, 2026-10-13)
The hand-off holding reply for urgent or clinical words includes the clinic's phone number and the emergency number; "emergency triage", diagnoses, treatment recommendations and medication instructions are in the never-autonomous list. Stage 16 country-neutral reading: the emergency number is taken from the Location's country (a field of the shared locale component, PADR-060), never hard-coded.

### 2.3 PADR-029 and PADR-042 — RECORDED CHANGE, ACCEPTED (owner, 2026-10-14)
- The CRM keeps no separate long-term copy for a clinical-records retention duty when the tenant's external system of record (for the first tenant, Unite) keeps the clinical records. The retention hold is not applied by default for that duty.
- Erasure requests are fulfilled directly in the CRM, decided by the tenant through retention.manage (PADR-042 roles unchanged).
- The retention-hold mechanism stays for other reasons the tenant identifies (dispute, legal request, a CRM-specific duty). Held records keep all PADR-042 rules.
- The objection / marketing-withdrawal record is still kept after erasure.
- The erasure ledger is UUID-only (no keyed hash). Erasure lag = 35 days, the life of the longest-lived copy (PADR-058 C).
- Applies per tenant. For a tenant with no external system of record, the tenant decides its retention through the same mechanism; the platform imposes no default period.
- Reversal trigger, defined (review finding, Stage 16): if the product ever adds a feature whose purpose is storing clinical notes, treatment records or clinical images, the default-hold question is decided again for that feature. Tenant free-text fields (classification health by default on health-vertical tenants) do not trigger it.

### 2.4 Status-label correction (bookkeeping)
The Stage 14 notes in Part 2 label PADR-011, 021, 024, 025, 031, 040 and 041 "(Accepted)". They were Proposed until 2026-10-14; all are now Accepted (section 4).

### 2.5 PADR-055 D (Accepted) — AMENDMENT APPROVED (2026-10-14)
"S3 with Object Lock for backup exports" is removed (it contradicted PADR-058 C: no S3 or file exports of the database at launch).

### 2.6 Watch item (PADR-056)
Claude Haiku 4.5 under the `in.` profile has an end of life no sooner than 16 October 2026. AI is off; nothing breaks. The allowed models under `in.` are read from the account before the AI proof (verify, never assume).

### 2.7 Independent review of PADR-057, 058, 059 (2026-10-14) — all fixes ACCEPTED (owner, 2026-10-14)
Reviewer: a separate agent that had not seen the discussions; it checked three AWS claims against AWS documentation (R-025 in 07).
1. PADR-059 C: the vault-copy page fires at about 26 hours (protects the ≤ 24 h account-compromise RPO), replacing 36 hours.
2. PADR-059 C: cross-Region copy alert metric = now − latest restorable time of the replicated backup (a scheduled check; verify the API field); alert at or below the 60-minute region target, replacing "copy age above 2 hours".
3. PADR-058 B: AWS Backup uses snapshot-only rules for the daily cross-account copy; native RDS point-in-time recovery and its cross-Region automated backup replication stay under RDS control (an AWS Backup continuous rule would take over the RDS backup window and continuous backups cannot be copied). Verify in the first drill.
4. PADR-057 A6 and PADR-059 A: personal data can reach logs outside the application: PostgreSQL error logs (row values in constraint errors), Keycloak events (usernames, e-mails, IPs), load-balancer and WAF logs (query strings). Fix: `log_error_verbosity = terse` and parameter-length limits (or keep RDS logs out of CloudWatch), Keycloak event redaction, no search terms in URLs (PADR-053 POST /v1/search), and the privacy test scans these log groups too.
5. PADR-059 E: on-call promise in clinic contracts = business-hours response, best effort at night, until a second person is on the rota (owner decision 2026-10-14).
6. PADR-057 A8 / PADR-059 C: a load test cannot judge 30-day SLOs and burn-rate alerts mean little at one clinic's volume. Load-test pass = p95 latency and queue ages. Direct alerts: any reminder more than 5 minutes late; pool (a) oldest item older than 30 s for 5 minutes.
7. PADR-059 C: page on the oldest P0 item age in pools (a) and (b) (covers the 1-minute inbound WhatsApp SLO).
8. PADR-055 D export line removed (2.5).
9. PADR-058 E: the region drill uses the same replication in non-production with data seeded at the projected size; restore time is recorded against size.
10. Residency footprint: CI runners and build cache, the CloudTrail home Region / organization trail and the alert channel provider join the footprint and the sub-processor register. The "Target B equivalents" part is moot (PADR-060).
11. Vault Lock: governance mode before compliance mode is considered (already the recorded order).
12. Certificates: managed, auto-renewing certificates; expiry becomes a ticket, not a page.
Mass-deletion alert (Stage 16 review): added to the PADR-059 C page list (required by PADR-011 and PADR-021, missing from the alert list).

### 2.8 Owner facts recorded in Stage 15 (2026-10-13; detail in 08)
- Q-002: the front desk edits appointments in Unite; Unite states an edit keeps the appointment ID (prove on test data).
- Q-016: today Unite and the front desk notify patients. Rule: exactly one sender per message type; the CRM takes over a type only on a set cutover date, the same day Unite's version is switched off.
- Q-017 and scope: staff reschedule from the CRM. Clinical notes, treatment records, X-rays and invoices stay in Unite. The CRM is the staff screen for enquiries, contact details, WhatsApp, appointments (written to Unite through PADR-047), automations and reports. During a Unite outage, bookings show "saved, waiting for Unite"; the patient is told only after Unite confirms; conflicts on reconnect go to a staff queue.
- Q-030: doctors use the CRM (service relationship, treating-doctor scope, audited views, emergency access: Build for launch; first-tenant setup links each doctor's login to their Unite diary resource).
- Q-044: "all kinds of automations, retargeting and everything"; the actual Ledsak list is still owed (mentor starter set in the Stage 16 build plan).
- Retargeting = WhatsApp marketing messages to past patients who opted in (PADR-035, PADR-048). Sending patient lists or conversions to Meta (Custom Audiences, Conversions API) stays a switched-off seam.

### 2.9 Stage 15 own-words scores
Recorded in 06 (Stage 15 Scores). Counted: Q1 3/4, Q2 3/4, Q2b 3/4, Q3 MCQ 2.5/4, Q3b MCQ 3/4, Q4 MCQ 3/4; Q3 not counted (another tool). Load Balancing first assessed at 2/4.

---

## 3. Stage 16 owner decisions (2026-10-14)

Context-check answers and decisions, in order:
1. Accept all 26 Proposed decisions, subject to an independent review; HIGH findings back to the owner (review done; HIGH items resolved as product settings and accepted, item 7).
2. Accept the PADR-029/042 recorded change and review fixes 1–12 (sections 2.3, 2.7).
3. On-call promise: business-hours response, best effort at night (2.7 item 5).
4. Facts: Unite and clinic matters "are set"; the clinic's lists are to be proposed by the mentor (mentor-default lists in the build plan, confirmed at tenant setup). AWS accounts: later.
5. Product direction: country-neutral SaaS for customers in any country; main business India and other countries; the Dubai group is one customer; Unite is one integration; one production deployment for all tenants; "multi-tenant = one database for everyone" (PADR-003); tenant = the customer business. Recorded as PADR-060.
6. Standing rule: legal matters belong to the owner's team (section 1).
7. Accepted after the review: PADR-060 with the 26 decisions and their consolidated readings (section 4); PADR-061 (Scheduling as booking system of record); the PADR-052 amendment (primary reads until a replica exists); the smaller fixes (reminders are transactional; mass-deletion alert; shared locale component early; name-search script packs).

---

## 4. Acceptance of the 26 Proposed decisions — consolidated readings (ACCEPTED 2026-10-14)

Independent review (2026-10-14; a separate agent that read all of Part 1, Part 2 and claude/13): 3 HIGH (PADR-021, 023, 024 — legal in nature, resolved as product settings below under the section 1 rule), 17 accept with a consolidation note, 6 accept as recorded. Each decision below is ACCEPTED with the reading shown; this reading governs where the original text and its later notes differ.

| PADR | Consolidated reading (what will be built) |
|---|---|
| 006 | Applies to Locations whose booking system of record is external (first tenant: Unite). The CRM owns booking intent and context and writes create, cancel and reschedule only through PADR-047 (reschedule is Build for launch). The external system wins on the fields it owns. Locations without a booking connection follow PADR-061. |
| 007 | Platform-defined permissions and scope types; tenants compose roles; escalation blocked; one enforcement point. Break-glass, treating-doctor scope, guardian and representative (carer) access are Build for launch. Staff AI acts as the requesting user; the patient assistant uses the bound assistant actor. |
| 010 | One global identity, tenant-bound sessions, Membership checked on every request. Identity is self-hosted Keycloak (OpenID Connect) in the deployment's country. SSO is Build for launch. MFA for every staff user on health-vertical tenants (a platform default per vertical). |
| 011 | Recovery targets per failure (PADR-058 A); no single RPO. Backups in a separate backup account with Vault Lock and snapshot-only AWS Backup rules. Per-tenant maintenance mode; restores emit no business events; mass-deletion alert; no soft-delete column. All copies in the deployment's regions (ap-south-1 / ap-south-2). |
| 015 | As recorded (tenant = the customer business; Locations inside; isolation boundary = tenant). |
| 020 | One helper each for caches, files, logs and search; AI line per the Stage 12 recorded change (no embeddings at launch; assistant actor). Any future store or search engine sits in the deployment's country. Log redaction extended per review fix 4. |
| 021 | Provisioning, maintenance mode, single-tenant restore with the PADR-058 D reminder re-arm step, and export. Self-serve signup and automated restore, move and offboarding are Build for launch. Signup records the tenant's country and shows the hosting country; a platform setting lists the countries open to self-serve (default: all); other countries are activated by an operator. |
| 022 | Plan limits as data with the Stage 13 values; bulk work checked before it starts; fairness, priority classes, worker pools (a)–(e). "Heavy reads on the replica" applies once a replica exists (PADR-052 amendment, section 7). |
| 023 | Support access only through a temporary, tenant-approved, read-only Membership (default 2 h, maximum 8 h), audited and visible to the tenant; emergency override with a second vendor approver and the tenant notified at invocation. No operator-location rule in code; an optional per-tenant "allowed operator access locations" setting, off by default. The UAE on-call requirement is removed. |
| 024 | Superseded in substance by PADR-060: one production deployment; the deployment's whole footprint (database, backups, files, logs, search, workers, AI processing, recovery) in one country; sub-processor register kept; region is a deployment decision; regional-deployment seam kept; data classification per tenant (health by default on health-vertical tenants). No jurisdiction's rules in code. |
| 025 | As recorded (expand/contract; per-tenant verified backfills; migrations before the rolling deploy). |
| 026 | As recorded (vertical extension mechanisms A–E; no core-to-vertical dependency). |
| 027 | Attendee and resource link tables, three status dimensions, raw vendor code kept; group-booking UI Build for launch. "The external system is authoritative" applies only to Locations with a booking connection; elsewhere Scheduling owns every transition (PADR-061). |
| 028 | Shared contact points; platform-defined relationship types. Guardian linking and guardian access Build for launch; the carer type (authorized_representative_of) Build for launch with recorded authorization, verification, limited scope and revocation. Age of majority is a value of the shared locale component, per the tenant's country. |
| 029 | Five deletion operations; UUID-only erasure ledger; erasure lag 35 days; the section 2.3 change applies per tenant. |
| 030 | As recorded (related record sets; per-tenant export format). |
| 031 | Lifecycle states; suspension follows the Stage 13 recorded change (30 days: reminders and confirmations continue, at most one holding reply per patient per 24 h, everything else stops, then a person decides); maintenance holds everything; automated offboarding keeps its human gate. |
| 032 | As recorded, with the Stage 11 PIN change. "No Emirates IDs" reads "no national identity numbers of any country, and no national-ID search paths". |
| 033 | Build for launch (doctors use the CRM, Q-030). |
| 035 | Reminders for booked appointments are transactional (they are never deferred by contact-time preferences and are protected by the allowance rules). Deferrable = follow-ups, marketing and recalls. Contact-time preferences Build for launch. |
| 036 | As recorded (field catalogue; single visibility enforcement point). |
| 037 | As recorded (mapping ownership; unmapped values never block). |
| 039 | Keycloak self-hosted in the deployment's country; staff e-mail through SES in ap-south-1, never containing patient data; passkeys preferred; sessions within NIST AAL2; SSO, subdomains and custom domains Build for launch, as tenant selectors only. |
| 040 | As recorded, plus the Stage 12 assistant actor and AI permissions, plus guardian and representative access (Build for launch) under the PADR-028 rules. |
| 041 | TLS everywhere; KMS and Secrets Manager in ap-south-1, replicated to ap-south-2; keys that read backup copies live in the backup account; AWS-managed keys at launch, customer-managed keys on a contract requirement. |
| 042 | The tenant decides through retention.manage; holds only for reasons the tenant identifies (section 2.3); the objection record is kept after erasure; views of held records are audited. |

LOW wording items (no design change): PADR-010 "managed identity provider" reads "self-hosted Keycloak"; PADR-033 classification superseded by the Launch Scope note; PADR-022 example quotas differ from the Q-022 limit dimensions (the Stage 13 values govern).

---

## 5. PADR-060 — One country-neutral production deployment

Status: ACCEPTED (2026-10-14, owner decision). Replaces the two-target production gate of PADR-055 B (amendment, section 7) and the UAE-specific rules listed in section 8.

Decision:
- The product is a country-neutral SaaS. No country, currency, language, time zone, phone format, national ID type, regulator or vendor is hard-coded. Country-dependent values are settings, held by one shared locale component (Platform) at tenant and Location level: country, currency, language and script, time zone (IANA), default phone country, date and number formats, emergency number, business hours, holidays, age of majority, WhatsApp local-storage region. Each tenant's values are seeded from a platform country pack (versioned data, maintained by platform operators, editable per tenant within bounds).
- One production deployment serves every tenant: AWS ap-south-1 (Mumbai) primary, ap-south-2 (Hyderabad) recovery, with the PADR-055 A shape (frontend, API, workers per pool, Keycloak, one PostgreSQL shared by all tenants under PADR-003). Development and test stay on AWS ap-south-1 with synthetic data only.
- The deployment's footprint stays in its country: database, backups, files, logs and telemetry, search, workers, AI processing and the recovery target. This is a platform operating choice that gives every customer one clear answer to "where is my data", not a legal gate.
- Tenant = the customer business (data owner and billing customer); one dental group with three branches is one tenant with three Locations. In code it is `tenant_id`; the word "client" is reserved for API clients (PADR-044); a clinic's patients are Contacts.
- Integrations are per-tenant connections through adapters (PADR-001 layer 4). Unite is one adapter; a tenant without it has no Unite connection; other EMRs get their own adapters. A Location with no booking connection uses the CRM as its booking system of record (PADR-061).
- Signup: records the tenant's country and shows the hosting country (CR-128); a platform setting lists the countries open to self-serve (default: all); other countries are activated by an operator.
- Compliance mechanisms are product settings the owner's team uses (section 1): consent and opt-out records, erasure, retention holds, audit, tenant-approved operator access, an optional per-tenant allowed-access-location setting, data classification.
- Regional-deployment seam (not built): the tenant is resolved in one place (PADR-019), region is a deployment setting, per-tenant export and import exist (PADR-030), nothing joins across tenants. A second deployment later needs a small global tenant directory and login routing.
- AI: the deployment's AI allow-list stays as recorded for Target A (Bedrock in-Region Mumbai and `in.` profiles, PADR-056). Whether to allow other processing locations is an owner decision when AI is switched on; the gateway, allow-list-as-code and fail-closed rules of PADR-054 are unchanged.
- First tenant (Dubai): onboarding onto this deployment is the owner's decision under the section 1 rule. Recorded mentor advice (2026-10-14, for the record only): obtain the clinic's written agreement to the hosting country, as the clinic is the licensed party.

Problem/Context: The documents treated the UAE as the only country (PADR-024, 048, 023, 054), while the owner's business is a SaaS for India and other countries with one Dubai customer. A product that hard-codes one country's rules cannot be sold elsewhere without rework.

Alternatives:
- Deployment cells per country, tenants placed by country (recommended by the mentor on 2026-10-14) — not chosen by the owner; more deployments to run for a 1–2 developer team. Kept as the regional seam.
- UAE-first hosting (Azure UAE) — rejected: the main market is India; higher cost; one customer.
- Splitting tiers across countries — rejected (latency and a second place for every control).

Reason: The simplest thing a 1–2 developer team can run, with every country-specific value as data, so a new country is configuration rather than code.

Trade-offs: A customer that needs hosting in another country cannot be served until a second deployment exists. Users far from India see higher latency (staff app and API only; acceptable for a CRM). One region's outage affects every tenant (recovery per PADR-058).

Risks: The first tenant may decline India hosting; a country pack with a wrong value (time zone rule, emergency number) misleads users — country packs are reviewed data with tests; locale gaps in name search for scripts not yet proven.

Operational Impact: One production deployment; country packs maintained as data; per-tenant locale review at onboarding.

Security/Scalability Impact: Unchanged isolation (PADR-003); one deployment scales vertically then horizontally (PADR-055 E).

Future Migration Path: Second regional deployment with a global tenant directory; per-tenant move by export and import (PADR-030).

Sources: Owner decisions 2026-10-14; PADR-001, 003, 015, 019, 024, 030, 055; R-026 (07: DPDP Act and Rules status; WhatsApp local-storage countries).

Classification: Build for launch: shared locale component and country packs; tenant country at signup; self-serve country setting; optional allowed-access-location setting; per-number WhatsApp storage region. Design the seam now: regional deployments and the global directory.

---

## 6. PADR-061 — Scheduling as the booking system of record when a Location has no booking connection

Status: ACCEPTED (2026-10-14, owner decision). Mentor design; Build for launch.

Decision:
- Booking system of record per Location: either one external booking connection (Unite, future adapters; PADR-015 "at most one booking-system connection per Location") or the CRM's Scheduling module, the default when no connection exists. One at a time. Switching a Location between them is a planned migration (import from or export to the other system, with a cutover date), never a toggle while live bookings exist in both.
- Availability model (Scheduling, core; values are tenant configuration within platform bounds):
  - Location opening hours per weekday and dated closures (holidays, from the locale component plus tenant additions).
  - Resource working hours per weekday and per Location (a doctor can work at two Locations on different days), breaks and dated time off.
  - Service catalogue: duration, buffer before and after, which resource types or named resources can deliver it, capacity for group sessions.
  - Booking rules: slot granularity, minimum notice, maximum days ahead.
  - Recurring hours are stored as local wall-clock rules and expanded per date with the Location's IANA time zone; booked times are stored as UTC instants (PADR-013).
  - Available slots = working hours − closures − time off − existing bookings and reservations (with buffers).
- Double booking is made impossible in the database: each Booking Resource link stores its occupied time range (buffers included), and an exclusion constraint on (tenant_id, resource_id, occupied range) rejects overlapping active rows (btree_gist; PADR-055 C amended). Cancelled links are inactive. Group sessions check capacity under a row lock on the Booking. Deliberate overbooking is an explicit action that needs the platform permission `scheduling.overbook`, records a reason, and is excluded from the constraint by a flag.
- Slot reservations: while a patient confirms in WhatsApp (assistant) or staff complete a booking form, the slot is held by a short reservation (mentor default 10 minutes) that the constraint counts; expired reservations are removed by a pool (b) work item. A reservation is not a Booking and has no booking status (the core status "held" means the session took place, PADR-027, so the word is not reused).
- Actions (API and UI) for Locations where Scheduling is the system of record: create, reschedule, cancel with reason (PADR-027), and per attendee confirm, attended and no_show, each an action endpoint with an Idempotency-Key (PADR-013 amendment, section 7). For Locations with an external system, the same actions on externally owned fields return 422 `field_owned_by_external_system`; status comes from the adapter.
- Reminders and workflows: unchanged (PADR-051 anchored waits); no sync grace hold, because there is no sync origin.
- Patient assistant: offers only slots from the Location's booking system of record — the adapter's available-slots call or Scheduling's availability — and books through the same command with a reservation during confirmation (PADR-054 D amendment).
- Calendar screens: day and week views per Location and per resource, drag to reschedule (calls the reschedule action), colour by service, quick booking from a Conversation or Inquiry.
- Recovery: for these Locations the CRM is the only record of the booking, so region-loss data loss is real. The PADR-055 E recovery-replica trigger gains "the first tenant whose Locations use Scheduling as the system of record" (region RPO then ≤ 5 minutes, PADR-058 A).
- Revenue: without a finance source, the revenue step and lifetime value are hidden for those Locations (PADR-018 "never guessed"). Seam: a "manual payments" finance source (staff record amount, date and booking) feeding the same normalized revenue records.

Problem/Context: The main market (India and other countries) includes many clinics with no EMR. The data model allowed bookings without an external system (PADR-014, 027) but behaviour assumed Unite: no availability, no double-booking protection, attendance only from Unite codes (the funnel's "attended" step would stay empty), AI slots only from Unite (independent review, 2026-10-14, section B).

Alternatives: require an external EMR (excludes most of the market); a third-party calendar product as the system of record (another vendor and sub-processor for the core feature); application-level overlap checks only (races under concurrency create double bookings silently).

Reason: Booking is the core of a clinic CRM; the database constraint makes the most damaging failure (two patients in one chair) impossible rather than detected.

Trade-offs: An availability engine and calendar UI to build; btree_gist added to the extension list; reservations to clean up.

Risks: Time-zone and daylight-saving bugs in recurring hours (tests per country pack); staff expecting EMR features (clinical notes, invoicing) — out of scope, stated in onboarding.

Operational Impact: Availability set-up in tenant onboarding; reservation cleanup job; a calendar-conflict report for deliberate overbooking.

Security/Scalability Impact: Constraint checks are per tenant and resource (index leads with tenant_id); availability queries are bounded by date range and Location.

Future Migration Path: Online self-booking page (hosted, like PADR-045 hosted forms) using the same availability and reservations; external calendar sync for doctors; waiting lists and recurring series (PADR-027 future path); manual payments source.

Sources: Independent review 2026-10-14 (section B); PADR-013, 014, 015, 018, 027, 047, 051, 054, 055, 058; AWS RDS for PostgreSQL extension versions (btree_gist 1.8 on 18.x, R-026).

Classification: Build for launch: system-of-record selector per Location, availability model, exclusion constraint, reservations, attendance and confirmation actions, calendar screens, assistant slots from Scheduling. Design the seam now: online self-booking, manual payments source, external calendar sync, waiting lists, recurring series.

---

## 7. Amendments to Accepted decisions (approved by the owner, 2026-10-14)

- PADR-052 — recompute reads: until a read replica exists, rollup recomputes read the published views on the primary, in pool (d) only, with low concurrency (mentor default 1 per tenant, 2 per pool copy), a statement time limit (mentor default 30 s) and per-tenant fairness; "data as of" is the transaction time. Once a replica is added (PADR-055 E triggers), the wait-for-replica rule with `target_lsn` applies unchanged and there is no fallback to the primary. Resolves the conflict between PADR-052 (replica-only) and PADR-055 (no replica at launch) found by the review.
- PADR-055 — B replaced by PADR-060 (one production deployment, AWS India); Target B (Azure UAE) is archived as a documented option and no longer kept as code; portability rules in C stay as hygiene. C: btree_gist added to the allowed extensions (PADR-061). D: the S3 Object Lock export line removed. E: recovery-replica trigger adds "the first tenant using Scheduling as the system of record". G: "Unite remains the clinical system of record" reads "the tenant's external system of record, if any"; for Locations on PADR-061 the CRM holds the only copy of bookings.
- PADR-057 — A6 privacy test also scans database, Keycloak and load-balancer log groups; A8 load-test pass = p95 latency and queue ages; B proofs: word characters and trigram behaviour for every supported script (not Arabic only), btree_gist exclusion constraint under concurrent bookings.
- PADR-058 — B snapshot-only AWS Backup rules; E region drill at realistic size; A trade-off line on Hyderabad approval is history (section 1).
- PADR-059 — A log redaction per review fix 4; C thresholds per review fixes 1, 2, 6, 7 and 12 plus the mass-deletion page; E business-hours response, best effort at night.
- PADR-054 — A/E holding reply with the clinic's number and the Location country's emergency number (2.2); D slots from the Location's booking system of record (PADR-061); gate 2 (legal answers) becomes the owner's sign-off under section 1; gate 1 reads "processing location matches the deployment's AI allow-list"; languages are configured per tenant (not "Arabic and English"); "UAE-only gateway" reads "in the deployment's country".
- PADR-048 — the WhatsApp local-storage region is set per number at registration from the tenant's country when Meta offers it there (India, UAE and others listed by Meta, R-026), otherwise none; changing it means deregistering and registering again, so it is set at onboarding.
- PADR-053 — name normalization and the variant dictionary become script and language packs (Arabic names in English letters for the first tenant; Indian names in English letters; Indic and Arabic scripts), each proven on the database; the search-engine path, if ever used, sits in the deployment's country.
- PADR-013 — new action endpoints for Scheduling-owned Locations: `POST /bookings/{id}/attendees/{attendee_id}/confirm`, `/attended`, `/no-show`, and the reservation resource `POST /slot-reservations` (create, expire, release); externally owned fields still return 422 `field_owned_by_external_system`.
- Wording only (no design change): "UAE region" in PADR-012, 046 (Asia/Dubai is a Unite-adapter example), 049, 050, 051 and 052 reads "the deployment's country / region".

---

## 8. Country-neutral recorded changes (review section A, applied by PADR-060)

| Where | Was | Now |
|---|---|---|
| PADR-024 | UAE footprint; health data under UAE law | PADR-060 footprint in the deployment's country; data classification per tenant |
| PADR-055 B, PADR-056 Target B | Two production targets | One India deployment; Target B archived |
| PADR-011 Stage 02 | Backups inside the UAE | In the deployment's regions |
| PADR-023 | UAE-located operators; UAE person on call | Optional per-tenant allowed-access-location setting; no rota rule |
| PADR-048, PADR-024 Stage 07 | Local storage AE | Per number, tenant's country where offered |
| PADR-039, 041, 029 | UAE region identity, keys, secrets | Deployment's country |
| PADR-029/042 | 25 years from the last procedure | Retention decided by the tenant |
| PADR-032 | Emirates ID | No national IDs of any country |
| PADR-020, 012, 053 | UAE region for logs and any search engine | Deployment's country |
| PADR-053, PADR-057 B | Arabic-only dictionary and proof | Script and language packs, each proven |
| PADR-054 | UAE-only inference; Arabic and English | Deployment allow-list; languages per tenant |
| PADR-054 amendment | "the emergency number" | Location country's emergency number |
| PADR-054 E | "out of hours" | Location business hours and holidays (locale component) |
| PADR-055 B | Unite proof only from the production country | The live Unite proof runs from the production deployment under the Q-046 controlled-proof rules |
| PADR-055 G | Unite is the clinical record | The tenant's external system of record, if any |
| PADR-028 | Ends at majority | Age of majority per tenant country (locale component) |
| PADR-035 legal note | UAE consent answer | Consent and opt-in records apply everywhere |
| PADR-055 H | UAE WhatsApp rates | Meta's price per country, shown to each tenant |
| Requirements CR-033, 082, 106, 113, 117, 135 | UAE wording | Read with this table (02 updated when next edited) |

---

## 9. Stage 16 classification additions

- Build for launch (early, shared): the locale component and country packs; tenant country at signup and the self-serve country setting; per-number WhatsApp storage region; Scheduling as system of record (PADR-061); script and language packs for name search; mass-deletion alert.
- Design the seam now: regional deployments with a global tenant directory; online self-booking page; manual payments finance source; external calendar sync.
- Not needed until measurements justify: unchanged from earlier stages.

## 10. Testing additions (Stage 16)

- Exclusion constraint under concurrent bookings of the same resource (two requests, one wins, the other gets a clear conflict); overbooking only with the permission and a reason; reservations expire and free the slot.
- Recurring hours across daylight-saving changes for at least two country packs.
- Attendance actions update the funnel's "attended" step for Scheduling-owned Locations; the same actions are refused on externally owned Locations.
- Assistant booking from Scheduling availability with a reservation during confirmation.
- Recompute on the primary in pool (d) does not raise API p95 above target during a recompute burst (load test).
- Name search proofs per supported script.

---

## 11. Gaps found while writing the blueprint and the launch build plan (2026-10-14) — proposed then; ACCEPTED 2026-10-15 (section 12)

Two separate drafting agents (blueprint 09; launch build plan 14) checked the accepted decisions against what must be built. Their findings, with the mentor's recommended resolution. Everything in this section is PROPOSED (mentor default) until the owner answers; the blueprint lists it under "Known open items".

### 11.1 Corrections and amendments to accepted decisions (proposed)
1. PADR-041 / 055 D / 058 B — encryption keys. AWS-managed keys cannot be multi-Region or shared with another account, so they cannot encrypt the cross-Region backup copies or the cross-account vault copies. Proposed: customer-managed KMS keys for everything that is copied (a multi-Region key for RDS cross-Region automated backups; the backup account's own key for vault copies); AWS-managed keys elsewhere. Verify in the first backup proof.
2. PADR-061 — reservations in the constraint. The exclusion constraint sits on one resource-occupancy table (tenant_id, resource_id, occupied range, kind = booking or reservation, active flag), written by Scheduling for every Booking Resource link and every reservation. Bookings and reservations therefore collide in the same constraint; the Booking Resource link stays the domain record.
3. PADR-042 / 029 — end of a retention hold. Every hold records its reason and a review date set by the retention.manage holder; the platform reminds that person on the review date; lifting needs the permission, a reason and an audit entry (existing rule). The "last procedure" rule applies only if a clinical-retention hold is ever reintroduced.
4. PADR-052 — custom-field breakdowns before a replica exists: computed on demand on the primary, one breakdown per user at a time, statement time limit (mentor default 10 s), cached under the PADR-052 key; moved to the replica when one is added.
5. 05e section 4, PADR-031 reading — correction of a mentor wording error: the suspension holding reply is at most one per conversation per 24 hours (the owner's Stage 13 wording), not "per patient".

### 11.2 PADR-062 (proposed) — Patient notification types and the message cutover
- Booking notifications (confirmation, reminder, same-day reminder, reschedule notice, cancellation notice) are platform-defined notification types (P list), not free tenant workflows. Each tenant can edit the wording (approved WhatsApp templates), the timing within bounds and the Locations, but not the trigger. They run on the workflow engine as protected system workflows (PADR-051 guards, anchored waits, idempotent steps).
- Each type has a per-tenant switch with a start time. Switching on requires the admin to confirm that the old sender of that type (for example Unite or the front desk) is off; the confirmation is recorded. The screen shows the impact (bookings affected in the next 7 days). Exactly one sender per type (Q-016 rule).
- At the start time the type arms reminders for future bookings that already exist (an explicit, previewed backfill that creates runs once), so bookings made before cutover are not missed.
- Duplicate watch: for 14 days after a cutover the cutover screen shows sends per type per day and a staff "patient got this twice" flag on the Conversation; flags are counted per type for the admin. Rollback = switch the type off; the screen lists bookings whose message was not sent.
- Template categories: each notification type and follow-up type carries a platform category (P). Meta's category is final when stricter (effective category, PADR-035/048). Recall, review requests and reactivation are marketing.

### 11.3 PADR-063 (proposed) — First sync of a new external connection
- The first complete snapshot of each Unite window for a newly connected Location is a baseline: fingerprints are stored and Bookings created with origin `import` (no business events, so no confirmations or reminders for old bookings). Normal change detection starts after the baseline.
- Patients are created from the appointments found (PatientSearch by PIN per clinic), not from a full patient list; identity follows PADR-032 strong matching.
- The notification backfill of PADR-062 decides which future bookings get reminders.

### 11.4 PADR-064 (proposed) — Campaigns (retargeting)
- A campaign = an audience from a saved list filter (consented Contacts only, marketing category), a marketing template, a schedule, per-contact-point dedupe and contact-time windows, results (sent, delivered, read, replied, booked within N days). Needs the marketing-send permission; counts against the monthly automation allowance with fairness; recall and reactivation for past visits are campaigns. Build for launch (owner: "retargeting").

### 11.5 PADR-065 (proposed) — Workflow catalogue additions and confirm-by-reply
- New platform catalogue entries: business-hours condition (locale component); related-record conditions and exits (has an upcoming booking; days since last visit) through published read views; round-robin assignment within a role and Location; task due dates in working days.
- Confirm by reply: reminder templates carry quick-reply buttons ("Confirm", "Need to change"). A "Confirm" reply sets the attendee to confirmed (Scheduling-owned Locations) or writes the confirmation to the external system through PADR-047 (Unite status endpoint; verify the confirmed code in the Unite proof). "Need to change" opens a staff task or the assistant (if on).

### 11.6 PADR-066 (proposed) — Platform billing
- Plans and bundles as data (PADR-022); purchase, invoices and renewals through a payment-provider adapter (provider chosen by the owner per market); renewal reminders; the bundle state drives the PADR-031 lifecycle with its human gate. The CRM does not store card data.

### 11.7 PADR-067 (proposed) — Import tooling details
- Dry-run mode with counts before any write; uploaded files deleted after 7 days; every imported record carries its batch ID; before go-live a batch can be rolled back (records untouched since import are deleted, touched ones listed for staff).
- Ledsak WhatsApp history is not imported at launch; imported enquiries keep their original created date with imported provenance.
- Imports after go-live and erased people: the UUID-only ledger cannot recognize an erased person in a new file. Owner choice: (a) keep UUID-only and accept that a later import can re-create an erased person (staff review only); or (b) add a keyed fingerprint (tenant-scoped secret) of normalized phone and e-mail to the erasure ledger, used only to block re-import — the original PADR-029 design, now a product setting under the section 1 rule. Mentor recommendation: (b), default on.

### 11.8 Owner questions raised by the plan
- Technology stack (backend and frontend languages and frameworks; the PostgreSQL-backed job library that must meet the PADR-049 rule list) — depends on what the team knows; needed before M0.
- Staff mobile app at launch: mentor recommendation — responsive web app at launch (installable), native app later on the same public API.

---

## 12. Owner acceptances of 2026-10-15 (closes section 11)

The owner accepted every recommendation in section 11 (2026-10-15):
- PADR-062 (patient notification types and the message cutover), PADR-063 (first sync of a new external connection), PADR-064 (campaigns), PADR-065 (workflow catalogue additions and confirm-by-reply), PADR-066 (platform billing) and PADR-067 (import tooling details) — ACCEPTED as written in sections 11.2–11.7.
- The five corrections in section 11.1 — ACCEPTED as amendments: PADR-041/055 D/058 B (customer-managed KMS keys for every copied backup; AWS-managed keys elsewhere), PADR-061 (one resource-occupancy table for bookings and reservations under the exclusion constraint), PADR-042/029 (every hold has a reason and a review date with a reminder), PADR-052 (custom-field breakdowns on the primary until a replica exists, one per user, 10 s limit), and the PADR-031 reading (holding reply at most one per conversation per 24 hours).
- PADR-067 import choice — option (b): the erasure ledger also keeps a keyed fingerprint (HMAC with a tenant-scoped secret held in the secret store) of the erased person's normalized phone numbers and e-mail addresses, used only to block re-import of that person; a tenant setting, on by default. This amends the section 2.3 change ("UUID-only ledger"): the ledger holds UUIDs plus, while the setting is on, these fingerprints; fingerprints are never used for search, matching of new inbound contacts, analytics or export, are erased with the tenant at offboarding, and are rebuilt never (they exist only in the live ledger).

### 12.1 Safety additions (ACCEPTED 2026-10-15; amendments to PADR-051 and PADR-059)
Found in the Stage 16 own-words checks (checks 2 and 3 and the loop-protection re-check):
1. PADR-051 — new-tenant send cap: during a tenant's first 7 days (no 7-day baseline exists for the circuit breaker), each workflow is limited by a fixed cap (mentor default 200 actions per workflow per hour, Q-039); exceeding it pauses the workflow and alerts the tenant admin and platform operations.
2. PADR-051 — per-conversation cap on workflow message actions: at most one automated message per workflow per conversation per hour, and at most 10 automated messages per conversation per day across all workflows (mentor defaults); excess sends are dropped and logged, and the conversation is flagged for staff. Mirrors the assistant's cap (PADR-054 E). Stops reply loops with outside bots before the circuit breaker is needed.
3. PADR-059 — hot-record alert: the same record written by the same API client more than 20 times in 5 minutes (mentor default) raises a ticket for the tenant admin and platform operations, naming the client and record; paired with the per-client usage view (PADR-044). Names a loop through a partner's system instead of waiting for rate limits or the circuit breaker.

### 12.2 PADR-068 — Technology stack and client scope

Status: ACCEPTED (2026-10-15, owner decision) for the language and the client scope; framework and library choices are made in Stage 17 against the recorded rules.

Decision:
- One language for backend and frontend: TypeScript. Backend on Node.js (an LTS release) as one codebase deployed as the API and one deployment per worker pool (PADR-055 A, PADR-008). Frontend: a React web application.
- Staff client at launch: a responsive web application that staff can install on phones and desktops (progressive web app). A native mobile app is Design the seam now: built later on the same public API (PADR-013), with no private endpoints.
- Data access: SQL-first, with explicit transactions through the one tenant-transaction helper (PADR-003); any ORM or query builder must let the helper wrap every statement in `SET LOCAL` inside a transaction and must not open connections outside it.
- Work queue (PADR-049): either a maintained PostgreSQL-backed job library that meets every PADR-049 rule (SKIP LOCKED claims, leases with fencing, per-tenant fairness, ordering keys, not-before and expiry, pools, pause behaviour) or the platform's own dispatcher over the work table. Mentor expectation: no library meets all rules, so the dispatcher is built and a library is used only for parts that fit. Decided in Stage 17 by a short spike against the work-queue proof.
- Contract first: the OpenAPI description is the source of truth; server types and the frontend client are generated from it (PADR-013 contract governance).
- Identity: Keycloak through OpenID Connect libraries (PADR-039); no custom authentication code.
Reason: one language for a 1–2 developer team; strong PostgreSQL and OpenAPI tooling; the owner's choice.
Trade-offs: CPU-heavy work in Node.js needs care (it runs in worker pools, never in the API path); TypeScript types do not validate input at runtime, so request validation comes from the OpenAPI schema.
Risks: an ORM that hides transactions or pools connections outside the helper would break tenant isolation; caught by the isolation suite (PADR-057 A4) and a CI rule on database access.
Future Migration Path: a native app on the public API; a worker pool in another language only on a PADR-008 extraction trigger.
Sources: owner decision 2026-10-15; PADR-003, 008, 013, 039, 049, 055, 057.

### 12.3 Totals
68 Accepted, 0 Proposed (PADR-001 to PADR-068). Next number: PADR-069.

---

## 13. Unite Finance API is consume-once (owner fact, 2026-10-15) — design deferred to the Finance milestone

Owner facts (2026-10-15): once Finance data for a date range has been fetched, Unite does not return it again for the same range; Ledsak pulls the clinic's Finance data today. The owner has written to Unite about it; Unite can change the API on request. Owner decision: not a blocker; the Finance feed is designed when its milestone is built, with Unite's answers in hand.

Consequences recorded now (no decision changed silently):
- PADR-046 (Accepted), Finance bullet — "read by date windows (daily for recent days, nightly re-read of a longer window) … never relying on DataBalancetoSync" and the R-002 Stage 07 note "a crash before saving loses nothing and a re-read changes nothing" are known not to hold. That part is NOT to be built as written. It is redesigned at the Finance milestone (Q-055 in claude/08b). The rest of PADR-046 (appointments) is unaffected.
- Q-007 (sync counter semantics) is answered by the owner fact: fetching consumes records.
- Rule in force from the start of development (mentor default, protects the clinic's live Ledsak reports; owner may object): no environment other than the future production Finance consumer calls the live Unite Finance endpoint with the clinic's credentials — not development, test, CI, scripts, or the Q-046 controlled proof. A single test call would mark real invoices as fetched and Ledsak would silently never receive them. Development uses the Unite simulator, which models consume-once. The Q-046 proof of "invoices and reversals carry the Appointment ID" is done from records Unite shows or supplies, not by a live fetch.
- Starting proposal for the Finance milestone (not accepted; owner chose to discuss when building): one consumer per connection in production only, ideally with the CRM's own App ID; small pages, never `count = 0`; land each raw response durably before parsing and process from the landed copy; the landed copy is the CRM's only copy (backed up, restored from backup, exported, erased); compare Unite's remaining-balance counter before and after each page and record any gap with an alert; after a timeout the counter decides retry or gap; repair by a Unite reset of the range or by import from Unite's finance export; the CRM's Finance sync starts on the date Ledsak's stops (one consumer per feed); a simulator scenario that kills the worker after the response and before the save.
- Questions sent to Unite (owner, 2026-10-15): consumption per App ID or global; when a record is marked fetched (on response or on acknowledgement); reset or re-send of a range, or fetch by voucher number; reading the remaining-balance counter without consuming; whether reversals of older invoices arrive as new records with the original Appointment ID.
- Historical revenue: Ledsak has already consumed past Finance records, so the CRM's revenue history (funnel revenue step, lifetime value) cannot come from the API; it comes from an import (Ledsak or Unite export, PADR-067) or starts at the Finance cutover date.
