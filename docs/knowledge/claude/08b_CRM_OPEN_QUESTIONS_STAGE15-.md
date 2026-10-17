# CRM Open Questions — Part 2 (Stage 15 onward)

> Structure note (2026-10-15, Stage 16, explicit change, not silent). `08_CRM_OPEN_QUESTIONS.md` (Q-001 to Q-051 with history up to Stage 14) is left unchanged; this file holds the Stage 15 and Stage 16 status of every question it changes, and new questions from Q-052. Read 08 and this file together; this file is the later record. Rewriting 08 only to append would mean re-typing about 75 KB by hand.

## 1. Standing owner rule (2026-10-14)

Legal, regulatory and ethical matters are owned by the owner's team and lawyers (claude/05e section 1). From 2026-10-14:
- The legal questions are closed as architecture or readiness gates and transferred to the owner's team: Q-001, Q-024, Q-025, Q-029, Q-038, Q-047, Q-050, and legal questions 1–9. Their history in 08 stays as background.
- The product ships the mechanisms these questions concerned, as settings: hosting location (a deployment setting), consent and opt-out records, erasure with the erasure ledger, retention holds with reasons and review dates, audit, tenant-approved operator access, an optional per-tenant allowed-access-location setting, data classification.
- The lawyer's identity, the original email and a signed reply are the owner's records; no longer tracked here.

## 2. Status updates to existing questions

| Q | Status after Stages 15–16 |
|---|---|
| Q-001 Health-data obligations | Transferred to the owner's team (rule above). Product: data classification per tenant (health by default on health-vertical tenants); deployment footprint in one country (PADR-060). |
| Q-002 Which system staff use | Owner fact (2026-10-13): the front desk edits appointments in Unite; Unite states an edit keeps the appointment ID (verify in the Unite proof). Staff reschedule from the CRM too (Q-017). Resolved for design. |
| Q-003 Unite polling | Unchanged (resolved for design). First sync of a new connection is a silent baseline (PADR-063). |
| Q-005 Unite token lifetime | Unchanged; the adapter reads `expires_in`. |
| Q-007 Finance sync counter | Answered by the owner (2026-10-15): fetching consumes records — a date range is not returned again. The recorded re-read design does not hold; see Q-055. |
| Q-008 Unite patient API | Unchanged; "no national identity numbers of any country" (PADR-032 consolidated reading). |
| Q-009 WhatsApp provider | Unchanged recommendation (direct Cloud API, platform as Tech Provider); local-storage region set per number from the tenant's country where Meta offers it (PADR-048 amendment; R-026). |
| Q-015 Unite release questions | Owner (2026-10-14): Unite's follow-up reply received; content not recorded. Still to prove on test data: CVI on cancellation, partial updates, reversal Appointment IDs, status list. The design does not depend on the answers. |
| Q-016 Who notifies the patient | Rule recorded (one sender per message type, never both). Cutover is now a product feature (PADR-062): every notification type off by default, switched on per type with a start date after the admin confirms the old sender is off; duplicate watch; rollback. Mentor-default message list in claude/14 section 5, confirmed with the clinic at setup. Resolved for design. |
| Q-017 Reschedule from the CRM | Owner fact (2026-10-13): staff reschedule from the CRM; clinical notes, treatment records, X-rays and invoices stay in Unite. Resolved. |
| Q-018 Revenue step before verification | Open (clinic). Mentor default in force: revenue hidden until the Unite finance link is verified on test data. |
| Q-020 / Q-031 Ledsak import | Plan in claude/14 section 7; tooling PADR-067. Still owed: a sample Ledsak export and the meaning of its source field. |
| Q-021 Treatment plans | Unchanged: Deals created by staff. |
| Q-022 Plans and limits | Unchanged values; platform billing through a payment-provider adapter (PADR-066); payment provider per market is Q-052. |
| Q-024 Staff access from abroad | Transferred to the owner's team. Product: temporary, tenant-approved, audited support access; optional per-tenant allowed-access-location setting (PADR-023 consolidated reading). |
| Q-025 Retention vs erasure | Transferred to the owner's team. Product: no default clinical-retention hold where the external system keeps clinical records; holds for tenant-identified reasons with review dates (05e §2.3, §11.1). |
| Q-028 Guardian links | Built (Launch Scope). The import count sizes staff workload. |
| Q-029 Erasure ledger | Decided as a product setting (2026-10-15, PADR-067 option b): the ledger keeps a keyed fingerprint of an erased person's phones and e-mails, used only to block re-import; on by default. |
| Q-030 Doctors in the CRM | Owner fact (2026-10-13): yes. Setup links each doctor's login to their diary resource. Resolved. |
| Q-033 Referrer credit | Decided (2026-10-08); clinic confirmation of the report is not blocking. |
| Q-034 Carers | Built for launch (owner, 2026-10-13); design detail in the build plan milestone for relationships. |
| Q-036 Contact-time preferences | Built for launch; first tenant's values at setup. |
| Q-038 Marketing consent | Transferred to the owner's team. Product: consent and opt-out records apply to every tenant in every country (PADR-035, PADR-048). |
| Q-039 Operational values | Mentor defaults in force, plus new ones (2026-10-14/15): slot reservation hold 10 min (PADR-061); recompute on the primary until a replica exists — 1 per tenant, 2 per pool copy, 30 s statement limit (PADR-052 amendment); custom-field breakdowns on the primary — one per user, 10 s (05e §11.1); new-tenant per-workflow cap 200 actions per hour for the first 7 days; at most one automated message per workflow per conversation per hour and ten per conversation per day; hot-record alert at 20 writes by one client to one record in 5 minutes (05e §12.1); import upload files kept 7 days (PADR-067). Measured in the load test. |
| Q-042 First tenant's WhatsApp number | Open (clinic). Needed before channel onboarding (claude/14 milestone for WhatsApp). |
| Q-043 Meta access | Open (clinic). Needed before lead-form onboarding. |
| Q-044 Current automations | Owner fact (2026-10-13): "all kinds of automations, retargeting and everything"; retargeting = WhatsApp marketing to opted-in past patients. Mentor starter set of ten templates in claude/14 section 6; campaigns PADR-064. The actual Ledsak list still helps at setup. |
| Q-046 Unite test environment | Option B (controlled live proof) stands as a procedure for the five Unite proofs, run from the production deployment (PADR-060), never a developer machine. Owner action: the clinic's written agreement to the controlled proof and its test patients. Development uses the Unite simulator. |
| Q-047 Patient-facing AI (legal) | Transferred to the owner's team. Product rules unchanged: never clinical advice, diagnoses, medication or emergency triage; holding reply with the clinic's number and the Location country's emergency number (PADR-054 amendment). AI stays off until gates 1, 3 and 4 pass and the owner signs off gate 2. |
| Q-048 AI vendor confirmation | Technical now: the region guard run in the AWS account reads the models actually offered under the deployment's allow-list (PADR-056, PADR-057 D). |
| Q-049 Assistant content | Open (clinic). Before the assistant is enabled. |
| Q-050 Production hosting country | Superseded by PADR-060 (one production deployment, AWS India). Onboarding the Dubai clinic onto it is the owner's decision (mentor note on record: obtain the clinic's written agreement to the hosting country). |
| Q-051 First tenant's peak | Open (clinic). The load test uses the PADR-055 E design numbers until supplied. |

## 3. New questions (Stage 16)

### Q-052 — Payment provider for platform billing, per market
Category: Product / Business (owner)
Why It Matters: PADR-066 bills tenants through a payment-provider adapter; the provider differs by market (cards, local payment methods, invoicing, tax handling).
Options: one global provider; a provider per market behind the same adapter.
Decision Needed By: before the billing milestone (claude/14).
Status: Open — owner; deferred by the owner on 2026-10-16 to before the billing milestone (claude/05f section 1).
Related ADR: PADR-066, PADR-022.

### Q-053 — Countries at launch: self-serve list and country packs
Category: Product (owner)
Why It Matters: PADR-060 seeds each tenant's locale values from a country pack and lets a platform setting list the countries open to self-serve signup (default: all). Packs must exist and be tested for each country offered (time zone rules, phone format, currency, emergency number, holidays, name-search script pack).
Options: India and the UAE at launch, others added as data; all countries with generic defaults and operator review.
Mentor recommendation: ship packs for India and the UAE at launch; other countries open for operator-activated signup with a generic pack reviewed at onboarding.
Decision Needed By: before the signup milestone.
Status: Decided 2026-10-16 — the owner accepted the mentor recommendation (Stage 17 context check, claude/05f section 1).
Related ADR: PADR-060, PADR-053.

### Q-054 — Code repository and hosting of the source
Category: Operations (owner action)
Why It Matters: Stage 17 starts the foundation code and CI (PADR-068). A private repository (for example on GitHub) is needed, with CI able to run PostgreSQL 18.
Decision Needed By: start of Stage 17.
Status: Open — owner action (create the repository and give access).

### Q-055 — How the CRM consumes Unite's consume-once Finance API
Category: Integration / Reliability (decide at the Finance milestone)
Why It Matters: Unite returns each Finance record once (owner fact, 2026-10-15), and Ledsak pulls the same data today. A crash or timeout after Unite marks records as fetched loses them; any other caller (a test, a script, Ledsak) takes records the CRM then never sees; a restore cannot re-fetch.
Current Understanding: starting proposal recorded in claude/05e section 13 (single production consumer, land first, counter-based gap detection, repair by reset or import, one cutover date from Ledsak). Rule in force now: nothing but the future production consumer calls the live Finance endpoint.
Unknowns (asked of Unite by the owner, 2026-10-15): per App ID or global consumption; marked on response or on acknowledgement; reset or re-send of a range, or fetch by voucher; reading the balance without consuming; reversals as new records with the original Appointment ID.
Decision Needed By: before the Finance part of the Unite adapter milestone (claude/14).
Status: Open — owner decision: not a blocker; decide when the feature is built.
Related ADR: PADR-046 (Finance bullet suspended), PADR-018, PADR-030, PADR-058.

## 4. New questions (Stage 17)

### Q-056 — Staff-UI languages at launch
Category: Product (owner)
Why It Matters: PADR-070 builds the staff UI internationalisation- and right-to-left-ready from the first screen, but which languages ship translated at launch decides translation work, right-to-left review and testing in UI0 and M1. Patient-facing message languages are separate (tenant templates, PADR-054, PADR-062).
Options: English only at launch, other languages added as message catalogues; English and Arabic at launch; English, Arabic and an Indian language at launch.
Mentor recommendation: English at launch, built and tested i18n- and RTL-ready (pseudo-locale and RTL smoke tests in CI); Arabic added when a customer needs it.
Decision Needed By: before UI0-07 (app shell and i18n layer).
Status: Open — owner.
Related ADR: PADR-070, PADR-060.

