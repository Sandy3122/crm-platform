# CRM Open Questions

This is the decision parking lot for unresolved product and architecture questions.

Stage 05 note (2026-10-06, owner caveat): legal questions Q-001, Q-024, Q-025, Q-029, Q-034 and Q-038 are ARCHITECTURE-IMPACTING. Their answers can change residency, access, retention or erasure design; each lists the decisions it could change. They are not only pre-go-live checks.

Stage 06 note (2026-10-07): the Launch Scope Decision (05) turns several "build in v1 or not?" questions into "how to configure it for the first tenant" questions (Q-017, Q-028, Q-030, Q-036). Their status lines say so. Under the owner's standing instruction, only business questions and facts only the owner can obtain are asked of the owner.

Stage 07 note (2026-10-07): the Unite adapter, inbound routing and WhatsApp channel designs (PADR-045 to PADR-048) are built to work whatever the vendor answers; the vendor answers tune values (windows, grace periods, staff workload), not the design. Q-015 gained items 13 and 14. New owner/tenant facts: Q-042 (WhatsApp number and provider), Q-043 (Meta access).

Stage 08 note (2026-10-07): Q-013 is resolved (proposed) by PADR-049 (one PostgreSQL work queue) and PADR-050 (outbound webhook delivery). No new owner or tenant questions arose; the async values set as mentor defaults are added to Q-039. At the start of Stage 08 none of the Stage 07 owner decisions had been answered (Q-015 still unconfirmed three days before Unite's release; no written legal answers).

Stage 09 note (2026-10-07): the workflow runtime (PADR-051) is built to work regardless of the Q-016 answer, with one recorded change to PADR-046 — the cancellation grace hold before an automation trigger fires now applies whatever the tenant chooses for Q-016 (see the Q-016 entry below). Workflow runtime values are added to Q-039. One new tenant fact (Q-044: the clinic's current Ledsak automations). Q-033 and Q-041 remain open and are needed before Stage 10 (Analytics) closes, since the funnel and commission report depend on their answers (10, Stage 09 owner decisions).

Stage 10 note (2026-10-08): the owner decided Q-033 (referrer as a separate credit, never summed with first-touch) and Q-041 (commission report only — clarified the same day: referral counts only, locked monthly), and answered "yes" to all recommended decisions (05). Q-015: the owner does not know whether the Unite questions were sent — send them now (release due by 10 October). Q-045 (how the clinic calculates commissions) was raised and resolved the same day by the owner's clarification. Q-039 gains analytics values and its circuit-breaker wording is aligned with PADR-051.

Owner decisions after Stage 10 (2026-10-08, same day): the owner SENT the Unite questions (Q-015, the 6-question email). The owner accepted the mentor's recommendations on Q-022 (each tenant pays Meta's WhatsApp charges directly; two plans that differ only by limits, not by features; plans sold as 3-, 6- or 12-month bundles with a monthly automation allowance; over-limit rules by limit kind with patient-facing messages protected) and Q-040 (no listed app on any integration platform at launch). Two messages were drafted for the owner to send: one to the clinic (Q-033 confirmation, Q-002, Q-016, Q-017, Q-018, Q-020/Q-031, Q-028, Q-030, Q-036, Q-042, Q-043, Q-044) and one to the lawyer (written answers to legal questions 1–7). Mentor advice recorded with the clinic message: Q-016 — whoever notifies the patient today keeps doing it, never both Unite and the CRM; Q-018 — revenue hidden until the Unite finance link is verified; Q-042 — if the provider, not the clinic, owns the number, raise it first.

Stage 11 note (2026-10-09 to 2026-10-11): Unite answered the Q-015 email twice (2026-10-09 partial; 2026-10-10 detailed, with a new API URL). Q-006 and Q-008 are resolved by the vendor's answers; Q-003 and Q-015 are mostly answered; two vendor claims contradict earlier information and must be proven on test data (cancelled appointments returned with CVI; partial updates). Unite has no test clinic (owner, 2026-10-11) — new Q-046. The owner reported the clinic message sent (2026-10-10). The lawyer gave further VERBAL answers (2026-10-09: server and database in the UAE, access from anywhere is fine; 2026-10-11: "everything is fine, everything on point" as relayed) — still not written (see Owner-reported verbal legal answers). Q-014 resolved by PADR-053 with the owner fact that patient names are written in English letters. Search adds no owner question beyond Q-014.

Stage 12 note (2026-10-11 to 2026-10-12): the owner chose option B for Q-046 (controlled live proof, with the mentor note below) and option C for AI, recorded as bounded autonomy (PADR-054, in claude/05_CRM_ARCHITECTURE_DECISIONS_PART2.md). The Unite follow-up was sent (no answer yet). No new legal answers. Clinic replies: none received; the context-check selection "some or all replies" was a mis-selection, corrected by the owner on 2026-10-12. New questions: Q-047 (legal question 8, patient-facing AI), Q-048 (AI vendor written in-region confirmation), Q-049 (clinic: assistant content and coverage). Legal question 7 now names the AI provider. Q-022: AI usage is a monthly allowance (a limit), so the plan rule is unchanged. Q-039 gains AI values.

Stage 13 note (2026-10-12): nothing external moved since Stage 12 (no legal request sent or answered, no Unite reply, no clinic replies, no Q-046 written agreement). Owner decisions: PADR-054 accepted with its two amendments; cloud first Azure UAE (after research showed AWS me-central-1 unable to reliably run applications and Google Cloud without a UAE region, R-019), then hosting in India on the lawyer's verbal advice that CRM data is not health data, with an explicit owner risk acceptance; after DHA policies were found (R-022), the owner decided to build and test on AWS India with synthetic data only and to choose the production country before go-live after a written legal answer (PADR-055 B, new Q-050). Team size 1–2 developers; plan limit values accepted; suspended clinics' patients protected for 30 days (PADR-031 recorded change). Q-023 and Q-037 resolved (proposed); Q-022 and Q-039 values set; Q-001, Q-024, Q-026, Q-046 and Q-048 updated.

## Question Template

### Q-XXX — Question

Category:

Why It Matters:

Current Understanding:

Options:

Unknowns:

Dependencies:

Decision Needed By:

Status:
Open / Investigating / Blocked / Resolved

Decision:

Related ADR:

Research Required:

## Initial Questions

- What tenancy model should the platform use? → PADR-003 (Accepted 2026-10-06)
- How should tenant isolation be enforced? → PADR-003 (Accepted), PADR-019, PADR-020
- What data model should support configurable custom fields? → PADR-004 (Accepted with Stage 04 refinements, 2026-10-06)
- Which parts of the CRM should be dynamic? → PADR-001 (Accepted), PADR-007, PADR-017 (Accepted, Stage 04 list-value classification), PADR-026, PADR-038
- How should tenant-specific workflows be represented? → Proposed: PADR-009
- How should external fields map to CRM fields? → Proposed: PADR-037 (mapping ownership, Stage 04; Meta form mapping per form and field ID, Stage 07); import mapping PADR-032
- What integration abstraction should be used? → PADR-001 (adapters); public API, change feed and webhooks: PADR-013, PADR-043, PADR-044 (Stage 06); inbound routing and adapters: PADR-045 to PADR-048 (Stage 07)
- Which operations should be synchronous versus asynchronous? → Proposed: PADR-005, PADR-047; mechanics PADR-049, webhook delivery PADR-050 (Stage 08); commands vs events PADR-016 Stage 08 note
- How should analytics scale independently from transactional workloads? → Proposed: PADR-012, PADR-034, PADR-052 (Stage 10: rollups on the replica with the wait-for-replica rule; analytics store measurement-triggered)
- How should AI access tenant data while respecting user permissions? → Proposed: PADR-054 (Stage 12), with PADR-007, PADR-020, PADR-040
- Which scalability mechanisms are required now versus later? → Partially: PADR-008, PADR-022, PADR-049; Launch Scope Decision (05)
- How are users authenticated and authorized? → Proposed: PADR-039, PADR-040 (Stage 05); API clients PADR-044 (Stage 06)

---

## Questions Added in Stage 00

### Q-001 — What are the DHA obligations for clinical data held in the CRM?
Category: Security / Compliance (ARCHITECTURE-IMPACTING)
Why It Matters: Storing treatment details may bring the CRM under health-data rules affecting hosting location, residency, encryption, audit, retention.
Current Understanding: Unknown. Must not be assumed.
Options: Keep clinical data out of the CRM entirely; store minimal clinical data under full compliance; separate compliant storage for clinical data.
Dependencies: PADR-003, PADR-011, Q-004
Decision Needed By: Stage 02 (hosting) / Stage 05 (security) / legal advice before go-live
Status: Investigating — Stage 02 (2026-09-29): federal law reviewed (R-006). Hosting decision proposed in PADR-024: treat patient-related CRM data as health data and host every store and process in the UAE. Still required: legal confirmation (is CRM data "health data"; basis for WhatsApp and other sub-processors), DHA-specific rules, encryption, audit, and retention details. Not legal advice. Stage 03: secondary sources describe the law's definition of health data as broad (including patient names and identifiers), which supports the working assumption (R-006 Stage 03 update). Stage 04: clinical data such as medical alerts is not collected through tenant custom fields (redirect to Unite, PADR-017 Stage 04); free-text custom fields on health-vertical tenants default to classification health (PADR-024 Stage 04 note). Stage 05: security architecture set (PADR-039 to PADR-042); encryption with UAE-region keys (PADR-041); "clinical access" audit = every patient-record view (CR-013). To send to legal (owner action, 10 Next Action #2; not yet sent as of 2026-10-07): is CRM data health data; DHA-specific rules (session, audit, encryption, retention); basis for each sub-processor. 2026-10-07: verbal answer only ("no issue, we can proceed"; see Owner-reported verbal legal answers) — no specific answer; written answer still required. Stage 07 (2026-10-07): legal question 7 (basis for each sub-processor) must now explicitly cover the WhatsApp path found in R-014: storage at rest in the UAE through Cloud API local storage, but processing in Meta data centres elsewhere for a short period and a contact book that is not localized; also Meta lead retrieval (lead answers pass through Meta). Stage 08: the async design adds no new store or location (the work queue is in the same UAE database, R-006 Stage 08 note); outbound webhooks carry no personal data.
Could change: PADR-024 (hosting scope), PADR-039 (session limits), PADR-041 (encryption), PADR-042 (retention), PADR-048 (WhatsApp channel), the sub-processor register.
Research Required: Yes — authoritative DHA sources, legal advice.
Stage 12 (2026-10-12): legal question 7 must also name the AI model provider, what it receives (patient messages and allow-listed booking fields for the assistant; conversation text for staff summaries), its processing location and its retention (R-018, PADR-054). Patient-facing AI is the new legal question 8 (Q-047). AI is switched on only after written answers (PADR-054 gate 2).
Stage 13 (2026-10-12): DHA policies found in research (R-022) bear directly on legal question 1: the Health Data Protection and Confidentiality Policy defines protected health information by 18 identifiers including name, telephone number and dates related to the person, which should not be transferred outside the UAE without a DHA exemption; the Health Information Assets Management Policy requires cloud solutions used by DHA-licensed entities (including vendors' systems) to keep health information inside the UAE, including backup and disaster recovery; the Health Data Classification Policy requires servers in a UAE data centre. The written request must attach these three policies and ask whether they apply to the CRM. The lawyer's verbal view of 2026-10-12 ("CRM data is not health data") is recorded in the verbal answers section; it does not change any rule until written. The production hosting country now depends on this answer (Q-050, PADR-055 B).

### Q-002 — Which system do staff use for which appointment actions?
Category: Product / Integration
Why It Matters: Determines ownership rules and conflict frequency with Unite.
Current Understanding: Proposed asymmetric model (PADR-006). Front desk likely edits in Unite.
Options: See PADR-006.
Decision Needed By: Stage 01
Status: Investigating — product decision proposed in Stage 01 (PADR-006 Stage 01 decision), pending tenant confirmation of which staff use which system, reschedule scope (Q-017), and patient notifications (Q-016). Stage 03: re-confirmed that the CRM creates and cancels but does not fully manage appointments in v1; also ask the tenant whether doctors will use the CRM in v1 (Q-030). Stage 06: reschedule from the CRM is now in launch scope (Launch Scope Decision), so the tenant answer sets how staff work, not what is built. Stage 07: also ask whether the front desk reschedules in Unite by editing the appointment or by cancelling and creating a new one; the second makes rebook linking (PADR-046) a daily path rather than an edge case. 2026-10-08: included in the clinic message drafted for the owner to send. 2026-10-10: clinic message reported sent by the owner. Unite (2026-10-10): a reschedule done through Unite keeps the same appointment ID (vendor-stated, to verify) — so editing in Unite keeps attribution; the remaining question is whether the front desk edits or cancels-and-creates.
Related ADR: PADR-006

### Q-003 — Unite polling strategy
Category: Integration
Why It Matters: No webhooks, no modified-since filter; reschedules of future appointments must still be detected.
Current Understanding: Poll future date windows per location and diff against CRM copy.
Unknowns: Rate limits, pagination, window sizes, whether deleted appointments disappear or show a status.
Decision Needed By: Stage 07
Status: Resolved (Proposed) for the design — Stage 07 (2026-10-07): PADR-046. Windowed snapshot diffing per Location (mentor defaults: near today to +14 days every 5 min; recent past −7 days to today every 30 min; far future +15 to +180 days every 60 min; nightly sweep −30 to +365 days); only complete snapshots are diffed; absences are confirmed by a repeated complete snapshot plus the sweep and end in staff confirmation, never an automatic cancellation; a mass-absence guard stops diffing a suspect snapshot. Still open (vendor facts that set values): rate limits, pagination, and whether cancelled appointments stay in results with CVI (Q-015 items 13, 14). Values confirmed in Stage 13. Stage 08: polls and sweeps are work items in the PADR-049 work queue; a poll of a window never overlaps itself (ordering key = connection + window). Stage 11 (vendor answers 2026-10-09/10, to verify on test data): cancelled appointments are returned with status CVI when the date range includes them; appointments are never permanently deleted; "currently there is no limit" and GetAllAppointments returns everything for the parameters (no paging); no modified-since filter. The design is unchanged; the adapter still paces itself per connection and validates response size and shape.
Related ADR: PADR-046
Research Required: Vendor confirmation.

### Q-004 — Tenant hierarchy: tenant vs organization vs location
Category: Multi-Tenancy / Domain
Why It Matters: Unite credentials are per facility; authorization scopes use locations; billing may be per group.
Options: Tenant = group with locations inside; tenant = location; tenant with organization hierarchy.
Decision Needed By: Stage 01
Status: Resolved (Proposed) — PADR-015: tenant = data owner; Locations inside; connections belong to tenant mapped to Locations. Isolation mechanics validated in Stage 02.

### Q-005 — Unite token lifetime
Category: Integration
Current Understanding: Document says ten days in text and 240 minutes in response.
Decision Needed By: Stage 07
Status: Open — ask vendor. Stage 07 (mentor default): the adapter uses the `expires_in` value from each token response and refreshes ahead of expiry; a 401 triggers one refresh, and a failed refresh marks the connection unhealthy (PADR-020). The design works with either value.

### Q-006 — Timezone handling for Unite data
Category: Integration / Data
Current Understanding: No timezone in any Unite datetime; presumably clinic local time.
Proposed: Normalize to UTC with explicit location timezone.
Decision Needed By: Stage 07
Status: Resolved (Proposed), vendor confirmation still wanted — Stage 06: the CRM's API exposes UTC instants plus the Location's IANA time zone (PADR-013 Stage 06), so the adapter must convert Unite's local times correctly before anything reaches the API. Stage 07 (mentor default, PADR-046): Unite times are parsed with the Location's IANA time zone (for Dubai, Asia/Dubai), converted to UTC with a zone-aware library (never a fixed offset), and the raw string is kept on the External Reference; a time that does not parse moves the record to needs_attention. Confirm with the vendor that times are the facility's local time. 2026-10-08: asked in the Unite email sent by the owner (Q-015).
Status update: RESOLVED — Unite confirmed (2026-10-10) that appointment times are UAE local time; the recorded handling (Asia/Dubai, zone-aware conversion, raw string kept) stands.

### Q-007 — Unite Finance API sync counter semantics
Category: Integration / Reliability
Why It Matters: If fetching marks records as consumed, a crash before saving loses data.
Decision Needed By: Stage 07
Status: Open — ask vendor. Stage 07 (mentor default, PADR-046): the adapter does not rely on DataBalancetoSync; it reads by date windows and upserts idempotently by VoucherRefId and TransactionType, so the counter's meaning does not affect correctness.

### Q-008 — Unite patient API
Category: Integration
Current Understanding: Unite stated (23-Sep-2026) the Patient API will return all patient details and support search, release on or before 10-Oct-2026. Documentation not yet reviewed. Unknown: PIN unique per group or per facility; phone search; pagination; changed-since filter. Stage 03: import deduplication treats a PIN match as strong only within the same connection until this is answered (PADR-032).
Decision Needed By: Stage 07
Status: Open — obtain documentation (owner to share the release documents). Stage 07: the create response has no PIN, so the PIN is learned from the next poll (`patientpin`) and stored as an External Reference of the Contact per connection; if Unite created a second patient for a person the CRM already knows, a staff task is created (the CRM never merges in Unite, PADR-029). Rebook linking requires a PIN match within the same connection (PADR-046). 2026-10-08: PIN scope, phone search, date of birth and changed-since filter asked in the Unite email sent by the owner (Q-015). RESOLVED for the design (vendor answer 2026-10-10, to verify on test data): the PIN is unique within each clinic, not across the group; GET /PatientSearch takes clinic_id plus either the PIN or a search string matched against name, mobile number or photo ID (Emirates ID); date of birth is returned for a matching patient; no modified-since filter. Consequences: patient External References keyed by (connection, Unite clinic ID, PIN) (PADR-015 Stage 11 note); PIN strong match only within the same clinic (PADR-032 Stage 11 recorded change); the CRM does not store Emirates IDs or use that search path at launch.

### Q-009 — WhatsApp provider and direct platform strategy
Category: Integration
Current Understanding: External provider first; direct WhatsApp Business Platform later, behind a channel adapter. Stage 02: the provider's data processing location and its legal basis under UAE health data rules are selection criteria (PADR-024); each tenant uses its own connection (PADR-020). Stage 03: provider must support deleting a contact's message history (erasure) and releasing the tenant's number on offboarding (PADR-029, PADR-031). Stage 05: provider credentials stored per connection in the secret store; inbound webhooks verified (PADR-041).
Research Required: Current template rules, pricing, webhook signing, data processing location.
Decision Needed By: Stage 07
Status: Investigating — Stage 07 (2026-10-07): research done for Cloud API (R-014); selection criteria and recommendation recorded in PADR-048 (mentor default): numbers registered with UAE local storage; prefer direct Cloud API (Meta as the only messaging sub-processor), otherwise a provider that runs on Cloud API with UAE local storage and stores nothing outside the UAE, signs webhooks, offers template management and status webhooks, message deletion and number migration. This CHANGES the Stage 00 "external provider first" understanding into "direct Cloud API preferred, provider only if it meets the criteria" — recorded as a recommendation; the choice depends on the first tenant's current number (Q-042) and Meta onboarding requirements (Stage 16). Still open: deletion API for erasure; number migration path. 2026-10-08 (owner decision on Q-022): with direct Cloud API the platform onboards tenants as a Meta Tech Provider and each tenant pays Meta directly (see Q-022).
Related ADR: PADR-048

### Q-010 — Soft delete vs hard delete for core entities
Category: Data / Reliability / Compliance
Why It Matters: Soft delete simplifies recovery; complicates queries, uniqueness, erasure obligations. Stage 02: health data retention of at least 25 years may apply (Q-025).
Decision Needed By: Stage 03
Status: Resolved (Proposed) — Stage 03 (2026-10-01): PADR-029. No general soft-delete column; per-entity semantics (status, merge with tombstone, anonymize with erasure ledger, retention hold, hard delete only by purge/offboarding). Classification change APPROVED 2026-10-06. Stage 04: archiving a custom field is a status on a configuration entity, consistent with PADR-029 (PADR-004 Stage 04). Stage 06: API responses for merged, erased and held records defined (PADR-029 Stage 06 note).
Related ADR: PADR-029

### Q-011 — Revenue attribution rule for the funnel
Category: Product / Analytics
Why It Matters: Unite Finance API has no appointment ID; clinic IDs differ between APIs; linking revenue to lead source requires matching by patient and date.
Options: Attribute patient's revenue within N days of a booking to that booking's lead source; attribute to first-touch source of the patient; other rule agreed with tenant.
Decision Needed By: Stage 01 (product rule), Stage 10 (implementation)
Status: Investigating — rule proposed (PADR-018), pending tenant agreement and verification of Unite's appointment-ID release (Q-015). Stage 04: referral credit raised as Q-033. Stage 07: rebook linking (PADR-046) keeps the chain intact when the front desk cancels and recreates an appointment; invoices for an unlinked appointment stay unattributed until it is linked, then rollups are rebuilt. Stage 10 (2026-10-08): the funnel and attribution reports are designed (PADR-052); Q-033 decided by the owner (referrer is a separate credit). The rule itself (PADR-018) is recommended for acceptance; the tenant confirms the reports meet their needs, and the revenue step still depends on Q-018 and the Unite release (Q-015). (PADR-018 ACCEPTED 2026-10-08.)

### Q-012 — Platform operator access approval model
Category: Security
Options: Tenant approval per session; time-boxed access with audit only; emergency override.
Decision Needed By: Stage 05
Status: Resolved (Proposed) — Stage 05 (2026-10-06): PADR-023 with Stage 05 amendments: tenant-approved temporary Membership, read-only, default 2 hours, maximum 8; no write access except through the emergency override (second vendor approver, tenant notified at invocation); containment by pause before any access; interim rule pending Q-024: only UAE-located operators see patient data; UAE-located on-call required.
Related ADR: PADR-023

### Q-013 — Queue technology vs transactional outbox
Category: Infrastructure
Why It Matters: A queue outside PostgreSQL cannot be enqueued in the same transaction as data writes.
Options: PostgreSQL-backed queue; external queue with outbox relay.
Decision Needed By: Stage 08 / Stage 13
Status: Resolved (Proposed) — Stage 08 (2026-10-07): PADR-049. The outbox table IS the queue: one Platform-owned PostgreSQL work table for every dispatcher-discovered kind of work, claimed with FOR UPDATE SKIP LOCKED (R-015), with leases and fencing, ordering keys (one claimed item per key), not-before and expiry, priority classes, per-tenant fairness and separate worker pools. An external broker stays Not needed until measurements justify, behind the dispatcher interface (triggers in PADR-049). History: Stage 06 added the change-feed sequencer and webhook deliveries (PADR-043); Stage 07 added the inbound inbox (PADR-045), polling schedules and external write operations (PADR-046, PADR-047). Still open for Stage 13/16: values (Q-039), measured throughput and vacuum behaviour, and whether a maintained PostgreSQL-backed job library meets the PADR-049 rule list. (PADR-049 ACCEPTED 2026-10-08.)
Related ADR: PADR-005, PADR-049
Research Required: Done in principle (R-015); measurements in Stage 13.

### Q-014 — Arabic name search
Category: Search
Why It Matters: Transliteration variants and Arabic-script records.
Decision Needed By: Stage 11
Status: RESOLVED (2026-10-11) — PADR-053 (ACCEPTED). Owner fact (2026-10-11): patient names in Unite and Ledsak are written in English letters. Decision: phone number is the primary lookup (E.164 exact and last digits from 6); names in English letters are normalized in the application and matched through a platform-owned, versioned variant dictionary (Mohammed / Muhammad / Mohamed; Abdul / Abdel / Abd al; Al- / El-; bin / ibn) plus trigram similarity for typos; Arabic-letter names (for example WhatsApp profile names) are normalized and searched within Arabic only; cross-script matching (Arabic letters finding the English spelling) is a seam, built when a tenant needs it. Proof needed on the chosen managed PostgreSQL that Arabic letters are word characters for pg_trgm and full-text search (R-017). Still unanswered by the clinic (not blocking): how the front desk usually looks patients up (phone, name or Unite file number) — all three are supported.
Related ADR: PADR-053, PADR-012

---

## Questions Added in Stage 01

### Q-015 — Unite release questions (ask before their ~10-Oct-2026 release)
Category: Integration
Why It Matters: Cheapest moment to influence the vendor's API.
ANSWERS (Stage 11; vendor-stated, verify on test data): 2026-10-09 (Naveen S S): cancelled appointments — "we will check and try to include"; no rate limit, returns all appointments for the parameters; modified-since "not possible right now"; updates do not duplicate because they use the unique ID (create idempotency not answered); Finance Appointment ID is the same as the Appointment API's, carried by every invoice of an appointment including past ones, empty for invoices without an appointment; Patient API modified-since not available. 2026-10-10 (Agalya D): (1) cancelled appointments ARE returned with CVI when their date is in the requested range; (2) appointments cannot be permanently deleted and a cancellation cannot be reverted; (3) a reschedule through Unite keeps the same appointment ID; (4) updateappointment updates only the fields sent (contradicts the v0.0.5 document) and a create timeout is verified with GetAllAppointments (no idempotency key); (5) one invoice never covers several appointments, one appointment can have several invoices; (6) PIN unique per clinic; PatientSearch by mobile, Emirates ID or name; date of birth returned; (7) appointment times are UAE local time; (8) new base URL ucss-api.uniteae.care with the existing App ID and key; Finance Appointment ID already included; GET /PatientSearch (clinic_id, pam_pin or searchString). STILL OPEN: reversals (TransactionType R) carrying the original Appointment ID; completeness of the status list and notice of new codes; whether the new URL is production; test environment (Q-046). A short follow-up asking these three points was drafted for the owner (2026-10-10). Must be PROVEN on test data before relying on them: items 1 and 4 (each contradicts earlier information).
Questions for Unite: (1) Will reversals (TransactionType R) carry the original invoice's Appointment ID? (2) Can one invoice relate to several appointments, and how is it represented? (3) Is the Appointment ID the same format as appointmentid in the Appointment API? (4) Will past invoices include it? (5) Can they provide a mapping between Finance and Appointment API clinic IDs? (6) Patient API: PIN unique per group or per clinic; phone search; pagination; changed-since filter? (7) Could getallappointments add a modified-since filter? Stage 03 additions: (8) Is the list of appointment status codes complete, and will new codes be announced before release? (9) Does the Patient API expose date of birth (used for import matching and guardian validity)? Stage 04 addition: (10) Are VisitType values configured per facility by each clinic, or fixed by Unite, and do they have stable IDs? Stage 05 addition (optional): (11) Is there a header-based alternative to sending app_id and app_key as URL query parameters? Stage 06 addition (optional, because reschedule is now in launch scope): (12) Does updateappointment support changing only some fields, or a version or last-modified check, and does an idempotency key exist or is one planned for createappointment? Stage 07 additions: (13) When an appointment is cancelled, does getallappointments keep returning it with status CVI, or does it disappear? Can appointments be hard-deleted? (14) What are the rate limits and pagination of getallappointments, and does a reschedule made in the Unite screen keep the same appointment ID?
Decision Needed By: Before vendor release; Stage 07
Status: SENT (2026-10-08) — the owner sent the 6-question email; awaiting Unite's answers and the release documents (owner to share them when they arrive). Answers are reviewed against PADR-046/047 values (Stage 13) and in the Stage 15 audit. History: Open — action for project owner (deadline ~10-Oct-2026). STATUS UNKNOWN as of 2026-10-07 (asked again at the start of Stage 07 and Stage 08; no answer). Stage 07: the adapter design does not depend on the answers; items 13 and 14 decide staff workload and polling values. Stage 10 (2026-10-08): the owner answered "No idea" — whether the questions were sent is still unknown. Later the same day the owner asked for the questions; at the owner's request ("only the important ones") a short ready-to-send email of 6 questions was drafted: (1) cancelled appointments — still returned with CVI or removed, and can appointments be hard-deleted (item 13; also asks whether the status list is complete, item 8); (2) rate limits and paging of getallappointments, and whether a reschedule in Unite keeps the same appointment ID (item 14); (3) a modified-since filter (item 7); (4) partial update or version check on updateappointment and an idempotency key on createappointment (item 12); (5) Finance API Appointment ID — same format as appointmentid, on reversals, on past invoices, and one invoice for several appointments (items 1–4); (6) Patient API — PIN unique per group or per clinic, phone search, date of birth, changed-since filter (items 6, 9); plus whether appointment times are the clinic's local Dubai time (Q-006). Dropped as not affecting the design (the adapter already works without them): items 5 (clinic ID mapping — set up manually), 10 (VisitType IDs — mapped by raw value), 11 (header credentials), Q-005 (token lifetime — the adapter reads expires_in), Q-007 (sync counter — not relied on), Q-021 (treatment plans — staff create Deals). The designs do not depend on the answers.

### Q-016 — Who notifies the patient about changes made in Unite?
Category: Product / Messaging
Options: CRM messages on poll detection; clinic/Unite notifies; no notification.
Dependencies: CR-007, CR-026
Decision Needed By: Before v1 build (tenant)
Status: Open — Stage 07: if the tenant chooses "CRM messages on poll detection", the platform rules are: cancellations found by polling are held for a grace period (two near-window cycles, about 10 minutes) and replaced by one "moved" message if a rebooking is linked; an appointment that disappears is never announced as cancelled (staff confirm); at most one message per change (PADR-046). Stage 09 (2026-10-07, RECORDED CHANGE to PADR-046): the grace hold itself is no longer conditional on this answer. Whatever the tenant chooses for Q-016 — CRM messages, clinic/Unite notifies, or no notification — any tenant-built workflow automation that triggers on a sync-origin cancellation (for example a "create a to-rebook task" workflow) still waits for the grace hold before its trigger fires, because a cancel-and-recreate must be allowed to settle (and link to its rebooking) before an automation reacts to it. Scheduling itself still records the cancellation at once (booking and attendee status, change-feed entry) — only the automation trigger and, if the tenant chose CRM notification, the patient message wait for the hold (PADR-051; PADR-046 Stage 09 note). 2026-10-08: included in the clinic message. Mentor advice: whoever notifies the patient today keeps doing it; never both Unite and the CRM.

### Q-017 — Reschedule from the CRM in v1?
Category: Product / Integration
Current Understanding: Deferred; patient reschedule requests become staff tasks done in Unite. Include only if call-centre agents cannot access Unite.
Decision Needed By: Before v1 build (tenant)
Status: Open — Stage 06: reschedule from the CRM is Build for launch (Launch Scope Decision, 2026-10-07). The question now is how the first tenant's staff will use it (which roles reschedule in the CRM vs in Unite), not whether it is built. Stage 07: write path designed (PADR-047). 2026-10-08: included in the clinic message.

### Q-018 — Revenue step before Unite's release is verified
Category: Product / Analytics
Options: Provisional patient-and-date estimate labelled "estimated"; hide the revenue step.
Decision Needed By: Before v1 build (tenant)
Status: Open — Stage 10: PADR-052 supports both choices (revenue step labelled "estimated" or hidden) as a per-tenant report setting; the tenant decides. 2026-10-08: included in the clinic message. Mentor advice: hidden until the Unite finance link is verified (a wrong revenue number damages trust in every report; turning it on later is one setting). Stage 11 (2026-10-10): Unite states the Appointment ID is already in the Finance API, on past invoices too, so once verified on test data the revenue step can show exact links with no "estimated" label; the decision becomes a short wait for verification, not an estimate.

### Q-019 — Household: core or vertical?
Category: Domain
Why It Matters: Shared phones are normal; relationships between Contacts exist in many industries.
Decision Needed By: Stage 03
Status: Resolved (Proposed) — Stage 03 (2026-10-01): PADR-028. Three facts: shared contact point (core, derived, Build in v1), Contact relationship with platform-defined types including guardian_of (core, seam), Household as a derived view (not stored). Guardian links in v1 depend on Q-028. (Launch Scope Decision 2026-10-07: guardian linking UI Build for launch.)
Related ADR: PADR-028

### Q-020 — Data migration scope from Ledsak and Unite
Category: Product / Data
Unknowns: Which Ledsak records (contacts, open leads, conversation history, custom fields) and which Unite patients are imported; deduplication at import; source marked "Imported". Stage 02: imports are checked against quotas before starting and imported contacts without consent are excluded from marketing messages (PADR-022).
Decision Needed By: Stage 03 (model), Stage 16 (plan)
Status: Investigating — Stage 03 (2026-10-01): model proposed in PADR-032 (lead → Contact + Inquiry; conservative strong match; review queue with owner and go-live threshold; attribution with provenance; import archive; erasure ledger checked). Still open with the tenant: which records, go-live threshold, Ledsak export contents (Q-031). Stage 04: tenant-owned mapping of source fields into custom fields; free-text referrer values mapped by staff to Referrer Contacts or Companies (PADR-032 Stage 04 note). Stage 05: imports honour kept objection records (PADR-042). Stage 06: imports run as asynchronous bulk jobs under the public API rules and write change-feed entries with origin import (PADR-032 Stage 06 note). Stage 08: imports run in the bulk worker pool (P3) with per-tenant fairness and emit no business events (PADR-049). 2026-10-08: a sample Ledsak export requested in the clinic message.
Related ADR: PADR-032

### Q-021 — Where does "treatment plan presented" come from?
Category: Product / Integration
Why It Matters: PADR-014 creates the Deal when a priced proposal exists. Does Unite expose treatment plans or estimates, or do staff record the plan in the CRM?
Decision Needed By: Stage 07 (with vendor), tenant input
Status: Open — Stage 07: no Unite endpoint for treatment plans or estimates is documented (R-001). Until one is confirmed, Deals are created by staff in the CRM (mentor default); if Unite later exposes estimates, the adapter can suggest Deals for staff confirmation. Carried to the vendor and tenant.

### Q-022 — Platform quotas per tenant and plan
Category: Multi-Tenancy / Operations
Why It Matters: No hard-coded counts, but fairness and cost require limits (custom fields, API rates, polling connections, storage).
Decision Needed By: Stage 02 (model), Stage 13 (values)
Status: Plan structure and over-limit rules DECIDED (2026-10-08); values in Stage 13. History: Investigating — model proposed in Stage 02 (PADR-022): platform-defined per plan, operator-adjustable per tenant within bounds, visible to tenant admins, enforced by the application, bulk operations checked before start. Values in Stage 13. Stage 04: custom field guardrails to set — fields per entity, options per field, text length, JSONB size per record (PADR-022 Stage 04 note). Stage 05: login rate limits and export quota (PADR-022 Stage 05 note). Stage 06: API rate limits per tenant and per client with a reserved share for the CRM's own UI (PADR-022 Stage 06 note); values in Stage 13 (with Q-039). Self-serve signup (Launch Scope Decision) makes plan definitions a business question for the owner: which plans exist and what they include (pricing is the owner's). Stage 07: polling connections and WhatsApp message volume per plan are quota candidates; WhatsApp charges are per message (R-014), so plans must say who pays Meta's charges (owner question within Q-022). Stage 08: webhook endpoints per tenant and per-tenant in-flight work caps per worker pool are further quota candidates (PADR-049, PADR-050). Stage 09: a per-tenant automation-action quota (messages/tasks produced by workflows per minute) is a further quota candidate (PADR-051; values in Q-039). Stage 10: no new quota needed for analytics; recompute work is bounded by per-tenant fairness and in-flight caps in pool (d) (PADR-052).
OWNER DECISIONS 2026-10-08 (mentor recommendations accepted):
(1) WhatsApp charges: each tenant pays Meta directly from its own WhatsApp Business account with its own payment method. The platform onboards tenants as a Meta Tech Provider (consistent with PADR-048's direct Cloud API preference); it holds no credit line and does not resell messaging. Basis: clients onboarded by Tech Providers provide their own payment method after onboarding; only Solution Partners have credit lines they can extend to clients (Meta for Developers, WhatsApp solution providers overview, https://developers.facebook.com/documentation/business-messaging/whatsapp/solution-providers/overview/, checked 2026-10-08). Trade-off: the clinic adds a payment method in Meta and gets two bills (the platform's and Meta's). The CRM shows each tenant its WhatsApp message volume. Migration path if customers later want one invoice: a multi-partner solution with a Solution Partner that shares its credit line.
(2) Plans: two plans at launch that differ ONLY BY LIMITS (quotas), not by features; every tenant runs the same code. Limit dimensions that differ by plan: Locations, staff users, automation actions per month, webhook endpoints, API rate. Security, compliance and data-protection capabilities are never plan-limited. Per-plan feature gating is added only when a real feature justifies it, and then through one central entitlement check (seam: plan definitions are data, so entitlements can be added without changing every module). Prices are the owner's; limit values are set in Stage 13.
(3) Bundles (owner fact 2026-10-08): plans are sold as 3-month, 6-month or 12-month bundles, not month-to-month subscriptions. Decision (mentor recommendation accepted): the automation allowance is a MONTHLY allowance inside every bundle, not one pool for the whole term. The quota period is independent of the billing term: the bundle sets the renewal date; the quota period sets when the allowance resets. Reasons: matches the accepted "automation actions per month" limit; keeps worker load and WhatsApp messaging limits even; a term pool could be exhausted early and leave a clinic restricted for most of its term. Trade-off: seasonal clinics may want carry-over of unused allowance; possible later as plan data without a code change. Bundle expiry without renewal goes through the tenant lifecycle (PADR-031) under the patient-safety rule below.
(4) Over-limit behaviour (owner's own principle 2026-10-08, refined by the mentor and accepted): a commercial limit never silently stops patient-facing messages. Rules by limit kind:
- Capacity caps (Locations, staff users, webhook endpoints): adding beyond the limit is blocked with an upgrade path; nothing existing is removed or disabled; no grace period needed.
- Consumption allowances (automation actions per month): when exhausted, actions whose effective message category is transactional (appointment reminders and other service messages for existing relationships; PADR-035 categories, effective template category per PADR-048) continue — regardless of when they were scheduled, so reminders for bookings made after exhaustion are also sent. The category is platform-defined; tenants cannot mark their own workflows "critical". Non-transactional automation (marketing, tenant-built follow-ups) is restricted: held items honour PADR-051 drop_after and guard checks (stale items are dropped, not sent late) and are released with per-tenant fairness, never as a burst at reset.
- Rate limits (API rate; per-minute automation fairness in Q-039): throttled immediately (HTTP 429 with Retry-After for the API), no grace, because they protect other tenants.
- Notices: tenant admins warned before exhaustion (about 80% and 95%), notified at 100% in the app and by email, repeated at a controlled frequency until resolved; each notice states the limit, the impact, current usage and the available actions.
- Admin actions: add allowance, upgrade or renew, or explicitly pause specific automations (the pause screen shows the impact, for example reminders that will not be sent).
- Grace end: when the grace period ends, non-transactional automation stops; transactional patient messages continue. Non-payment is handled as an account decision through the tenant lifecycle (suspension, PADR-031) with a human gate; the quota engine never stops transactional patient messages on its own. Cost note: Meta's per-message charges for messages sent over the allowance are paid by the clinic (decision 1); the platform's cost is worker load.
- Values (warning thresholds, notice frequency, grace length) are set in Stage 13; record these rules as a PADR-022 note in Stage 13.
Related ADR: PADR-022, PADR-031, PADR-035, PADR-048, PADR-051
Stage 12 (2026-10-12; mentor default, owner did not object): AI usage is a monthly consumption allowance per plan, with the same code on both plans and no entitlement, so decision 2 ("plans differ only by limits") is unchanged. On exhaustion, staff assist pauses with a notice and patient conversations are handed to staff with a holding message (decision 4 principle: a commercial limit never silently leaves a patient unanswered). The per-minute AI fairness rate is throttled. Values in Stage 13 (PADR-054 J).
Stage 13 (2026-10-12, owner accepted the recommended values): plan 1 / plan 2 — Locations 3 / 10; staff users 50 / 200; automation actions per month 10,000 / 50,000; webhook endpoints 3 / 10; partner API requests per minute per tenant 60 / 300 (separate reserved UI share, mentor default 600 per minute per tenant); AI requests per month 2,000 / 10,000 once AI is on. Warnings at 80% and 95%, daily notices at 100%, grace 7 days. Platform guardrails the same on both plans are listed in the PADR-022 Stage 13 note (05 Part 2). The PADR-022 note recording the plan rule (decisions 1–4) is written.

---

## Questions Added in Stage 02

### Q-023 — Is a second in-country cloud region available for disaster recovery?
Category: Infrastructure / Disaster Recovery / Compliance
Why It Matters: If patient data must stay in the UAE (PADR-024), region-failure recovery is only possible to another UAE region. This sets the region-failure RTO (PADR-011).
Options: Two UAE regions from one provider; UAE region plus a second provider's UAE region; single region with backups in a separate in-country location and a longer region-failure RTO.
Decision Needed By: Stage 13 / Stage 14
Status: Resolved (Proposed) — Stage 13 (2026-10-12): research R-019. AWS has no second UAE Region and me-central-1 is unable to reliably support applications; Google Cloud has no UAE region; Azure has UAE North and the restricted UAE Central (access by request). Model per production target (PADR-055): Target B (UAE) — Azure UAE North primary, UAE Central recovery (geo-redundant backup from server creation; recovery replica on trigger; access requested before go-live); Target A (India, if the written legal answer allows) — AWS ap-south-1 primary, ap-south-2 recovery (cross-Region automated backup replication from day one; recovery replica on trigger). Recovery targets: zone failure no data loss and ≤ 5 minutes; region loss ≤ 1 hour data and ≤ 24 hours before the replica exists, ≤ 5 minutes and ≤ 4 hours after (PADR-055 G; proven in Stage 14).
Research Required: Yes — current cloud provider region availability and managed PostgreSQL support.

### Q-024 — May staff outside the UAE access patient data?
Category: Security / Compliance (ARCHITECTURE-IMPACTING)
Why It Matters: Access by support or engineering staff abroad may count as processing outside the UAE (R-006). Affects operator access (PADR-023) and support staffing.
Options: UAE-located staff only; access from abroad under a legal exception with audit; no patient data visible to staff abroad (masked views).
Decision Needed By: Before go-live (legal advice)
Status: Open — INTERIM OPERATING RULE (Stage 05, 2026-10-06; owner caveat: not a settled decision): operators outside the UAE get no patient data; they diagnose from redacted logs, correlation IDs, counts and timestamps; record access, when needed, is by a UAE-located operator; the on-call rota includes a UAE-located person (PADR-023 Stage 05 amendments). To send to legal (not yet sent as of 2026-10-07). 2026-10-07: verbal answer reported "yes" (see Owner-reported verbal legal answers); the interim rule stays until a written answer arrives. Stage 08: dead work items and async alerts carry identifiers, kinds, error codes and ages only, so platform operations abroad can triage them without patient data. 2026-10-09: further verbal answer relayed by the owner — "server and database in the UAE; we can access it from anywhere, there is no issue". Still verbal; the interim rule stays until written. Note for the written request: the answer must cover the whole footprint PADR-024 keeps in the UAE (backups, logs, files, search, workers, disaster recovery), not only the server and database.
Could change: PADR-023 (operator access), support staffing and on-call model, whether masked views must be built, and whether development staff abroad may use production diagnostics.
Research Required: Legal advice.
Stage 13 (2026-10-12): if production is hosted in India (PADR-055 Target A), the interim rule must be restated for the hosting country by the written legal answer; until then PADR-023's interim rule is unchanged.

### Q-025 — Health data retention versus erasure
Category: Data / Compliance (ARCHITECTURE-IMPACTING)
Why It Matters: A summary of Federal Law No. 2 of 2019 states health data must be kept at least 25 years from the last procedure (to verify). This conflicts with deleting data when a tenant leaves or a person asks for erasure, and affects soft delete (Q-010) and tenant offboarding (Q-026).
Decision Needed By: Stage 03 (model), Stage 05 (policy), legal advice before go-live
Status: Investigating — Stage 03 (2026-10-01): the 25-year minimum from the last procedure is confirmed by several independent secondary sources (R-006 update; law text still not read directly). Model proposed (PADR-029): retention hold re-evaluated from the last procedure; the obligation sits with the health facility (tenant); on offboarding, retention is met by the tenant's export and the system of record (PADR-031). Stage 05: roles set in PADR-042 (the tenant decides through retention.manage; the platform enforces the mechanism; retention_hold.view for held records; objection record kept). Still open (legal): whether the duty covers the CRM's copy or is met by Unite; start-date interpretation. 2026-10-07: verbal answer reported (Unite may hold the records; see Owner-reported verbal legal answers); no change until written.
Could change: PADR-029 (whether the CRM's copy needs a hold at all), PADR-031 (offboarding retention), PADR-042.
Research Required: Legal advice; verify against the law text.

### Q-026 — Tenant lifecycle states and offboarding
Category: Multi-Tenancy / Product
Why It Matters: Beyond provisioning, active, and maintenance, the platform may need suspended (for example non-payment) and offboarding states. What happens to a tenant's data on exit (export, retention, deletion) depends on Q-025.
Decision Needed By: Stage 03 (model), Stage 16 (process)
Status: Resolved (Proposed) — Stage 03 (2026-10-01): PADR-031. States provisioning → active ⇄ suspended → offboarding → deleted; maintenance becomes a mode (approved 2026-10-06); one per-tenant pause primitive; offboarding runbook with a human gate; tenant tombstone. Process detail in Stage 16. Stage 06: API behaviour per state defined (PADR-031 Stage 06 note). Stage 07: offboarding also removes the tenant's entries from the inbound routing table and unsubscribes the platform's app from the tenant's Pages and numbers (PADR-045). Stage 08: which work kinds run while a tenant is paused is declared per kind (PADR-031 Stage 08 note). 2026-10-08 (Q-022 decision 4): bundle expiry and non-payment reach suspension only through this lifecycle with a human gate; what patient-facing transactional messages do during suspension is to be confirmed against the per-kind pause declarations in Stage 13/16, under the rule that a commercial limit never silently stops patient-facing messages.
Related ADR: PADR-031
Stage 13 (2026-10-12, owner decision): suspended tenants' patients are protected for 30 days — transactional reminders and confirmations for already-booked appointments continue; each patient who writes receives at most one holding reply per conversation per 24 hours with the clinic's phone number; marketing, non-transactional workflows, outbound webhooks and the patient assistant stop; staff logins are blocked except the tenant admin's read-only access; after 30 days a person decides. Maintenance pauses keep their previous rule (PADR-031 Stage 13 recorded change).

### Q-027 — Subdomain as tenant selector; custom domains
Category: Product / Security
Why It Matters: A subdomain per tenant allows per-tenant cookies (two tenants open in two tabs), visible tenant context, and branding, but is only a selector; the session remains the authority (PADR-019). Custom domains per tenant are a later option.
Options: Subdomain per tenant; single domain with an in-app tenant switcher; both.
Decision Needed By: Stage 05 / Stage 06
Status: Resolved (Proposed) — Stage 05 (2026-10-06, mentor default accepted by owner): v1 uses one app domain with an in-app tenant switcher; switching re-checks the target Membership (PADR-039). Per-tenant subdomains and custom domains: Design the seam now; when added they act only as selectors (PADR-019). Stage 06 (2026-10-07): API side resolved — the tenant comes only from the token or session; no tenant selector in API paths, hosts or headers; a conflicting tenant header or host is rejected (PADR-019 Stage 06 note). Launch Scope Decision: per-tenant subdomains and custom domains are Build for launch, for the web UI only, as selectors.

---

## Questions Added in Stage 03

### Q-028 — Guardian links in v1?
Category: Product / Domain
Why It Matters: Without guardian relationships, every message from a parent's phone about a child goes to the staff queue (CR-025). For a family dental clinic this may be a large share of inbound messages.
Options: Keep deferred (seam, PADR-028); build guardian links and their disclosure rules in v1.
Evidence: During the import (PADR-032), count Contacts sharing a number where at least one is a minor.
Dependencies: Stage 05 guardian access rules (set: PADR-028 Stage 05 note); date of birth availability (Q-015 item 9).
Decision Needed By: Before v1 build (tenant, project owner)
Status: Open — access rules for when it is built are recorded (PADR-028 Stage 05 note). Stage 06: guardian linking is Build for launch (Launch Scope Decision); the import count now sizes the staff workload for linking, not the build decision. 2026-10-08: included in the clinic message.

### Q-029 — Legal basis for erasure and the erasure ledger
Category: Compliance / Data (ARCHITECTURE-IMPACTING)
Why It Matters: Whether a person can require erasure of CRM data (for example under the UAE Personal Data Protection Law) and how that interacts with the health data law is not researched. The erasure ledger's keyed hash (for re-import matching) may itself be personal data.
Options: Ledger with UUIDs only (re-imports after erasure can bring people back; run imports only before go-live); ledger with keyed hashes if permitted.
Decision Needed By: Before go-live (legal advice)
Status: Open — to send to legal (not yet sent as of 2026-10-07). Stage 04: also decides whether the backup erasure lag is acceptable for audit values, which is the trigger for crypto-shredding (PADR-029 Stage 04 note). Stage 05: who decides and what is kept after erasure set in PADR-042 (objection record kept). 2026-10-07: verbal answer reported ("we can and we have to delete"); keyed-hash part unanswered; written answer required. Stage 07: erasure also reaches WhatsApp message content held by Meta or the provider and lead data held in the tenant's Meta account; whether Meta offers deletion of stored message content is not verified (R-014 open issue).
Could change: PADR-029 (keyed hash in the ledger; crypto-shredding trigger), PADR-041 (per-person keys if crypto-shredding is triggered), Q-032 (backup window).
Research Required: Yes — UAE Personal Data Protection Law scope and its interaction with Federal Law No. 2 of 2019; legal advice.

### Q-030 — Will doctors use the CRM in v1?
Category: Product
Why It Matters: Decides whether the service relationship projection and treating-doctor scopes (PADR-033) — and break-glass for members (PADR-007 Stage 05 note) — are built in v1.
Decision Needed By: Before v1 build (tenant)
Status: Open — Stage 06: these are Build for launch (Launch Scope Decision); the answer now sets the first tenant's configuration (Resource-to-Membership links, roles for doctors), not the build. 2026-10-08: included in the clinic message.

### Q-031 — What does the Ledsak export contain, and what does its source field mean?
Category: Data / Integration
Why It Matters: Import matching and attribution (PADR-032): does Ledsak store Unite PINs from its Unite sync; is its source first touch or last touch; is it overwritten on duplicate leads or edited by staff?
Decision Needed By: Before the import plan (Stage 16)
Status: Open — ask the tenant / Ledsak; inspect a sample export. Stage 04: also check whether a "referred by" field exists and how it is filled (PADR-032 Stage 04 note). 2026-10-08: included in the clinic message (sample export requested).

### Q-032 — Backup retention window
Category: Disaster Recovery / Compliance
Why It Matters: The backup retention window is the erasure lag (PADR-029) and bounds how far back a restore can go (PADR-011).
Decision Needed By: Stage 14
Status: Resolved (Stage 14, 2026-10-13, PADR-058 C): 35 days. Erasure lag equals the life of the longest-lived copy: PITR retention 35 days, replicated copies expire at 35 days (to confirm in the first drill), locked-vault maximum retention 35 days, no S3 or blob exports at launch. The lawyer's written answer 4 says expiry within 35 days "may be acceptable subject to the applicable requirements and safeguards". History: Open. Stage 06: it also sets how long an erased ID answers 410 before 404 in the API (PADR-029 Stage 06 note).

---

## Questions Added in Stage 04

### Q-033 — Is the referrer part of first-touch attribution or a separate credit?
Category: Product / Analytics
Why It Matters: A patient may arrive through a Meta ad and also say "Dr. Ahmed sent me". Whether the Inquiry counts under the ad, the referrer or both changes the funnel by source and the referral report. It is a metric definition, so it is core, not tenant configuration (PADR-017 check 2).
Options: Referrer as a source category that replaces the ad source when present; referrer as a separate credit alongside first-touch source (both reported, never summed); referrer only when no other source is captured.
Dependencies: PADR-014 Stage 04 note; PADR-018; Q-011.
Decision Needed By: Before the funnel is built (Stage 10), with the tenant
Status: Resolved — OWNER DECISION 2026-10-08: the referrer is a separate credit alongside first-touch source; the two are reported side by side and never summed (option 2). History: Open. Stage 06: the proposed commission report (PADR-017 Stage 06 amendment) also depends on this answer. Stage 09 note: still open going into Stage 10 (Analytics) — the funnel's by-source breakdown and the commission report (Q-041) cannot both be finalized until this is answered (10, Stage 09 owner decisions). Stage 10: decided by the owner, who answered for the business; the clinic is asked only to confirm the referral report meets its needs (not a design blocker). Recorded in PADR-052, PADR-018 and PADR-017 Stage 10 notes. 2026-10-08: clinic confirmation requested in the clinic message.

### Q-034 — Authorized representative for adult Contacts (carer)
Category: Security / Domain / Compliance (ARCHITECTURE-IMPACTING)
Why It Matters: Elderly patients' carers (adult children, nurses) manage appointments. guardian_of cannot be reused because it ends at majority and its authority comes from the patient being a minor. A representative's authority comes from the adult patient's consent or a legal power of attorney.
Current Understanding: Proposed new core platform type authorized_representative_of (PADR-017 Stage 04 worked example), not tenant-configurable. v1 workaround: reminders to a carer's number added as a contact point on the patient's Contact at the patient's request; acting on behalf goes through staff. Stage 05: confirmed as a seam; no relationship grants access in v1 (PADR-028 Stage 05 note, PADR-040). To send to legal (not yet sent as of 2026-10-07). 2026-10-07: no verbal answer reported.
Unknowns: Consent capture and evidence; scope (appointments vs clinical details); revocation by the patient; disclosure in automated replies; whether a legal power of attorney differs from patient-granted consent.
Decision Needed By: Before the representative type is built (legal advice)
Status: Resolved for design (owner, 2026-10-13, after the lawyer's written answer 5): Build for launch. Conditions from the answer: recorded patient authorization or legal authority, suitable verification, limited access, records of authorization, a practical process for withdrawal or revocation by the patient. Design detail in Stage 16. History: Open (blocked the build of representative access under the Launch Scope Decision).
Could change: PADR-028 (relationship types and their access), PADR-040 (relationship access), consent records in Relationships.
Related ADR: PADR-017, PADR-028, PADR-007
Research Required: Yes — UAE legal basis for representatives of adult patients.

### Q-035 — Cross-tenant configuration metadata for operators
Category: Security / Operations
Why It Matters: Detecting promotion candidates (the same custom field created by many tenants) requires reading field definitions across tenants. Definitions are tenant rows under RLS; values must never be read.
Options: Audited operator tooling under an operator role with column-limited grants on definitions only; a narrow role like crm_dispatcher (PADR-019); aggregated, anonymous statistics produced per tenant and collected without cross-tenant reads.
Decision Needed By: Stage 05
Status: Resolved (Proposed) — Stage 05 (2026-10-06, mentor default accepted by owner): aggregated, anonymous statistics produced per tenant (inside each tenant's transaction, field types and normalized keys only, never values or labels that could identify people) and collected by the platform. No cross-tenant reads of configuration and no new cross-tenant role.
Related ADR: PADR-004, PADR-019, PADR-023

### Q-036 — Does the tenant need contact-time preferences?
Category: Product
Why It Matters: Decides whether contact-time preferences (PADR-035) are built in v1 or stay a seam.
Decision Needed By: Before v1 build (tenant)
Status: Open — Stage 06: contact-time preferences are Build for launch (Launch Scope Decision); the answer sets the first tenant's configuration. 2026-10-08: included in the clinic message.
Related ADR: PADR-035

---

## Questions Added in Stage 05

### Q-037 — Which identity provider product?
Category: Security / Infrastructure
Why It Matters: PADR-039 fixes the pattern (managed, in the UAE region, OpenID Connect, staff data only) but not the product (owner caveat, 2026-10-06).
Options: The cloud provider's managed identity service in its UAE region (for example Amazon Cognito in me-central-1 if AWS); Auth0 Private Cloud in the UAE; a self-hosted open-source provider (for example Keycloak) in the UAE.
Unknowns: Chosen cloud provider (Q-023); passkey and MFA support; identity email path (R-010: Cognito email leaves the UAE); cost. Stage 06: whether the product can also act as the OAuth 2.0 authorization server for service clients and third-party apps with tenant-bound tokens (PADR-044), or whether the CRM runs its own authorization server for machine clients.
Decision Needed By: Stage 13 (with the cloud provider)
Status: Resolved (Proposed) — Stage 13 (2026-10-12): Keycloak, self-hosted in the hosting country, on either production target (PADR-055, PADR-039 Stage 13 note). Reasons: AWS Cognito sits in the broken UAE Region (and its UAE email path runs through Europe); Microsoft Entra External ID maps UAE tenants to Europe; Keycloak keeps staff identity in the hosting country, works unchanged on AWS or Azure, supports passkeys, MFA and SSO federation, and acts as the OAuth 2.0 authorization server for service clients (client credentials with a tenant claim) and third-party apps (authorization code with PKCE, consent screen, dynamic client registration) (PADR-044). Trade-off: the team patches and upgrades it. Staff emails go through an in-country sending service and never contain patient data.
Related ADR: PADR-039, PADR-041, PADR-044
Research Required: Yes — R-010 follow-ups in Stage 13.

### Q-038 — What consent rules apply to marketing messages in the UAE?
Category: Compliance / Messaging (ARCHITECTURE-IMPACTING)
Why It Matters: PADR-035 and CR-032 enforce consent on every send, but the legal content of "consent" (opt-in form, evidence, channels, health-related marketing) is not researched.
Options: Explicit opt-in per channel with stored evidence; opt-out model for existing patients; separate rules for transactional vs marketing messages.
Decision Needed By: Before go-live (legal advice); Stage 07 for channel details
Status: Open — to send to legal (not yet sent as of 2026-10-07). 2026-10-07: verbal answer reported "no need"; WhatsApp's own policy requires opt-in regardless (R-012), so consent and opt-out recording stay. Stage 07 (channel details): consent is checked against the effective category of each WhatsApp template, the stricter of the platform's category and Meta's (PADR-048); opt-in evidence from Meta lead forms can be captured through a custom disclaimer checkbox (R-013).
Could change: consent records in Relationships, PADR-035 message categories, PADR-032 import consent rule, PADR-022 bulk messaging.
Research Required: Yes — legal advice; WhatsApp business messaging policy (Stage 07).

---

## Questions Added in Stage 06

### Q-039 — Operational values for the API contract
Category: API / Operations
Why It Matters: Stage 06 set mentor-default values that affect clients and cost: idempotency key retention (24 h), change-feed retention (30 days), access token lifetime (15 min), webhook timestamp tolerance (5 min), deprecation periods (promoted custom fields at least 6 months; breaking API versions at least 12 months), page sizes (50 / 200).
Options: Keep the defaults; shorten feed retention to save storage; lengthen it for partners that sync weekly.
Decision Needed By: Stage 13 (measured storage and traffic), Stage 16 (published in the API documentation)
Status: Open (mentor defaults in force). Stage 07 adds integration values to confirm in Stage 13: Unite polling windows and intervals, mass-absence threshold, rebook match time (30 min), cancellation grace hold (~10 min), Meta reconciliation sweep (hourly over 48 h), inbox parking age alert (PADR-045, PADR-046). Stage 08 adds async values (PADR-049, PADR-050): dispatcher polling interval (1 s, LISTEN/NOTIFY optional wake-up); items per tenant per claim round (5); lease length per kind (default 2 min, renewed by heartbeat for long jobs); retry backoff and maximum attempts per kind; housekeeping retention of done and dropped items (7 days); sequencer absence-of-success threshold (60 s); webhook request timeout (15 s); per-endpoint in-flight limit (2); failing after 5 consecutive failures; paused after about 3 days of failures; webhook retry schedule over about 3 days. Stage 09 adds workflow runtime values (PADR-051): publish-time cycle check applies to every publish, with no override; opted-in chain depth limit (3 hops of automation-caused triggers); per-workflow circuit breaker trips when its action rate exceeds 10 times its own 7-day hourly baseline, or a fixed cap per plan (mentor default as recorded in PADR-051; wording aligned in Stage 10 — earlier text here said "5x in 10 minutes", which contradicted PADR-051) and then requires manual re-enable with owner notification; run history retention for support (90 days, identifiers and timestamps only, no message bodies); per-tenant automation-action quota (messages and tasks produced by workflows, default mentor value: 100 per minute, shared with but tracked separately from the general messaging quota in Q-022). Stage 10 adds analytics values (PADR-052): wait-for-replica re-queue delay (2 s); replica lag alert (60 s); oldest dirty rollup key alert (15 min); absence of successful recomputes in pool (d) (30 min); nightly recompute window (current and previous three months); workflow run-facts retention (13 months, IDs and outcomes only); referral month (calendar month, locked when closed). 2026-10-08 (Q-022 plan decision): the per-minute automation-action rate above is a fairness limit (throttled, no grace); the monthly automation-action allowance per plan is a separate consumption limit with the over-limit rules in Q-022 decision 4. Plan-limit values to set in Stage 13: warning thresholds (mentor default about 80% and 95%), notice repeat frequency (mentor default daily), grace length after exhaustion. Stage 12 adds AI values (PADR-054), all confirmed in Stage 13: an assistant reply cap of 10 per conversation per hour, then hand-off; an assistant reply drop_after of 15 minutes; AI interaction record retention of 90 days; a daily residency contract check per allowed deployment; per-request token caps; a per-tenant per-minute AI rate; the monthly AI allowance per plan.
Related ADR: PADR-013, PADR-043, PADR-044, PADR-004, PADR-045, PADR-046, PADR-049, PADR-050, PADR-051
Stage 13 (2026-10-12): all earlier defaults confirmed as launch values (to be re-measured in the Stage 14 load test). Added: search — minimum 2 characters for names and 6 digits for phone suffixes, 50 results per page, statement timeout 2 s, pg_trgm default thresholds (0.3 similarity, 0.6 word similarity) tuned by measurement, p95 target 300 ms; API p95 target 500 ms; per-tenant per-minute AI rate 30; AI token caps per request 4,000 input and 800 output; Unite pacing at most 1 concurrent request and 2 requests per second per connection, a 30 s timeout for GetAllAppointments and a window split when a response exceeds 2,000 appointments or 5 MB; launch worker concurrency per copy (a) 8, (b) 8, (c) 4, (d) 2, (e) 0; backup retention 35 days; scaling and partition triggers in PADR-055 E.

### Q-040 — Which third-party platforms must work at launch?
Category: Product / Integration (BUSINESS — owner)
Why It Matters: PADR-044 builds third-party app authorization; integration platforms (for example Zapier or Make) each expect certain triggers, actions and authentication flows, and some require a listed app. Which ones clinics actually use decides what the launch must be tested with and listed on.
Options: None at launch beyond the documented API; one named platform; several.
Decision Needed By: Before Stage 07 adapter design is finalized (owner, with the first tenant)
Status: Resolved — OWNER DECISION 2026-10-08 (mentor recommendation accepted): no listed app on any integration platform at launch. The public API and signed webhooks (PADR-043, PADR-044, PADR-050) let Zapier, Make, n8n and similar tools connect through their generic webhook and HTTP features; the API documentation covers that use. A listed app for a platform is built when clinics ask for one; the design does not change either way. History: Open — owner question. Not answered by the end of Stage 07; carried to Stage 16 (the generic design in PADR-044 and PADR-043 does not depend on it; listing and testing work does). Stage 08: integration platforms typically receive webhooks; PADR-050 delivery rules apply to them unchanged.
Related ADR: PADR-044

### Q-041 — Referral commissions: report only, or payments too?
Category: Product (BUSINESS — owner)
Why It Matters: The Launch Scope Decision includes referral commissions; the Accepted PADR-017 says "commissions = out of scope". The proposed amendment (PADR-017 Stage 06) builds a commission report and leaves payment to the clinic's finance system.
Options: Commission report only (recommended); report plus payment tracking (marked paid, by whom, when) without moving money; no commissions after all.
Decision Needed By: Before Stage 10
Status: Resolved — OWNER DECISIONS 2026-10-08: (1) commission report only; payment stays in the clinic's finance system; (2) CLARIFIED the same day: "We don't actually calculate the commissions in the CRM; we just need the count." The CRM keeps a referral count report: per referrer and month, enquiries, booked and attended, split into new and existing patients (returning patients counted); revenue shown only to revenue.view holders; the clinic pays on the counts, so each month is locked when closed and later changes appear as adjustments in the next month. No rates, amounts or payments in the CRM. PADR-017 Stage 06 amendment approved and changed accordingly; design in PADR-052. History: Open — owner decision (10, Stage 06 owner decisions). Stage 09 note: still open going into Stage 10 (Analytics); the commission report's shape depends on this answer and on Q-033 (10, Stage 09 owner decisions).
Related ADR: PADR-017, PADR-018, PADR-038; depends on Q-033.

---

## Questions Added in Stage 07

### Q-042 — The first tenant's WhatsApp number and provider
Category: Integration (FACT — owner / tenant)
Why It Matters: PADR-048 registers each tenant number with UAE local storage and prefers direct Cloud API. The clinic appears to send WhatsApp today through Zingly via Ledsak (R-003). Local storage can only be set at registration, and moving a number between providers or setups needs the number owner's cooperation.
Questions: Which provider holds the clinic's WhatsApp Business number today, and who owns the WhatsApp Business account (the clinic or the provider)? Is it on Cloud API, and is local storage set? May it move to the CRM's setup when Ledsak is retired? Is the clinic also using the WhatsApp Business app on the same number (coexistence, where local storage is reported as unsupported)?
Decision Needed By: Before the channel build (Stage 16)
Status: Open — owner to ask the clinic and its current provider. 2026-10-08: included in the clinic message. Mentor advice: if the provider rather than the clinic owns the number, raise it first, because moving it needs the provider's cooperation.
Related ADR: PADR-048, Q-009

### Q-043 — Meta access for lead forms
Category: Integration (FACT — owner / tenant)
Why It Matters: Reading leads requires the Page to install the platform's app and a person with advertiser and lead access to authorize it; Leads Access Manager can restrict who may read leads (R-013).
Questions: Who administers the clinic's Facebook Page, Business Manager and ad account (the clinic or an agency)? Is Leads Access Manager configured? Will the clinic's admin be able to connect the CRM's app?
Decision Needed By: Before go-live (Stage 16)
Status: Open — owner to ask the clinic. 2026-10-08: included in the clinic message.
Related ADR: PADR-037, PADR-045

---

## Questions Added in Stage 09

### Q-044 — What automations does the clinic currently run today (in Ledsak)?
Category: Product / Integration (FACT — owner / tenant)
Why It Matters: PADR-051 builds a constrained workflow engine (platform-defined triggers, conditions and actions only; no tenant-defined HTTP actions or scripts). Knowing which automations the clinic already relies on in Ledsak — what triggers them, what they send, who they task — sizes the trigger/action catalogue needed at migration and surfaces early whether any existing automation depends on a capability PADR-051 deliberately excludes (an HTTP call, a script, an export).
Questions: Which events today trigger an automated message or task in Ledsak (for example, inquiry created, stage changed, no reply after N days)? Which channel does each one message on? Does any of them message a household/shared number, or call an outside system (webhook, script, export) as part of the automation? Who currently has permission to create or change them?
Decision Needed By: Before workflow migration planning (Stage 16)
Status: Open — owner to ask the clinic / inspect the Ledsak configuration. 2026-10-08: included in the clinic message.
Related ADR: PADR-009, PADR-051

---

## Questions Added in Stage 10

### Q-045 — How does the clinic calculate referral commissions today?
Category: Product (FACT — owner / tenant)
Why It Matters: (SUPERSEDED by the owner's answer below; kept as history.) PADR-052 builds the commission report as referral-credited invoiced revenue × a percentage rate per referrer (tenant default plus an optional rate per referrer), frozen per calendar month. If the clinic pays differently (a fixed fee per referred patient, a rate per treatment type, only on the first invoice, only after payment is received, or with a cap), the report's rule must change before it is built, because commission figures are a metric definition (core, PADR-017 check 2).
Questions: How is a referring doctor's commission calculated today (percentage of what, fixed fee, per treatment)? On invoiced or on paid amounts? For how long after the referral (first visit only, first treatment plan, all revenue)? Monthly statements or another period? Who in the clinic approves the statement?
Decision Needed By: Before the commission report is built (Stage 16)
Status: Resolved — OWNER ANSWER 2026-10-08: the clinic does not calculate commissions in the CRM; it needs the counts. Follow-up answers: count enquiries, booked and attended; show revenue to allowed staff only; the clinic pays on the count, so months are locked; returning patients are counted, split new and existing. The commission calculation itself stays outside the CRM, so its rule no longer affects the design. PADR-052 now builds a referral count report, not rates or amounts.
Related ADR: PADR-052, PADR-017, PADR-018, PADR-038

---

## Questions Added in Stage 11

### Q-046 — Unite test environment (no test clinic)
Category: Integration / Security (FACT + DECISION — owner)
Why It Matters: The owner reports (2026-10-11) that Unite has no test clinic; the new base URL `ucss-api.uniteae.care` with the existing App ID and key is very likely the live system with real patients. Building or testing against it would put real patient data on developer machines and outside the controls designed for it (UAE residency PADR-024, audit, no copies of production data PADR-023). The vendor document v0.0.5 (R-001) recorded an Appointment API sandbox (`ucexternalapi-test.uniteemr.org`); whether the new Finance and Patient changes exist there is unknown.
Options: (A, recommended) Build against the platform's Unite simulator (already required by the Stage 07 testing additions); ask Unite whether the documented sandbox has the new Finance and Patient API changes; run the five proofs (cancel → CVI, reschedule keeps ID, partial update, invoice and reversal IDs, PIN per clinic) on the sandbox if it has them. (B, fallback if no sandbox has them) A controlled live proof: one Location, dummy test patients created by the clinic and clearly named as tests, writes only to those patients, calls made only from the UAE-hosted environment (never a laptop), responses not stored beyond the proof, logs redacted, the clinic's written agreement. (C) Develop against live data — rejected (real patient data outside the designed controls).
Decision Needed By: Before the Unite proof on test data (Stage 16)
Status: DECIDED — option B (owner, 2026-10-11, Stage 12 context check), with the mentor note:
- B is a procedure for the five proofs only, not a development environment; development runs against the Unite simulator.
- B is acceptable only with all its conditions: one Location; dummy test patients created and named as tests by the clinic; writes only to them; calls only from the UAE-hosted environment, never a laptop; nothing stored beyond the proof; redacted logs; the clinic's written agreement (a new owner action).
- If Unite confirms its sandbox has the new Finance and Patient changes, the proofs run there first, and B covers only what the sandbox cannot show.
- Option C (develop against live data) stays rejected.

History: owner answer 2026-10-11: "There is no test clinic, we handle it properly I think." The Unite follow-up (live URL, reversals, status list, sandbox question) was sent; no answer as of 2026-10-12.
Related ADR: PADR-023, PADR-024, PADR-046, PADR-047
Stage 13 (2026-10-12): GetAllAppointments returns every appointment of the clinic for the requested window, including real patients, even when the proof writes only to dummy patients. The controlled proof therefore runs only from the production-country environment (or a minimal runner in that country), never from development or test hosted in another country (PADR-055 B).

## Questions Added in Stage 12

### Q-047 — Legal question 8: patient-facing AI
Category: Compliance / Security (ARCHITECTURE-IMPACTING, legal)
Why It Matters: the owner chose option C (PADR-054). An AI assistant answers patients on WhatsApp and acts on their own appointments after they confirm, and staff features send conversation text to a model. Several things could restrict or change the patient assistant:
- whether the DHA Policy for Use of AI in Healthcare applies (R-018);
- what disclosure and consent are needed;
- where the clinical boundary lies.
Questions for the lawyer:
(a) Does the DHA AI policy (or any federal rule) apply to a clinic's booking and FAQ assistant on WhatsApp, and what does it require (registration, accountability, transparency, human oversight)?
(b) Is telling the patient "you are chatting with an automated assistant; ask for a person at any time" sufficient disclosure?
(c) Is a separate legal basis or consent needed for processing patient messages with an AI model hosted in the UAE by a sub-processor?
(d) Does booking, rescheduling or cancelling an appointment by an AI after the patient's confirmation count as an automated decision with rights under the UAE Personal Data Protection Law?
(e) Which topics must the assistant never handle (clinical advice, medication, emergencies), and is the hand-off design sufficient?
Decision Needed By: before the patient assistant is switched on (PADR-054 gate 2); review in Stage 15.
Status: Open — add to the written legal request as question 8.
Could change: PADR-054 (scope of the patient assistant, disclosure wording, hand-off rules), CR-116 to CR-120.
Related ADR: PADR-054, PADR-024, PADR-048.

### Q-048 — AI vendor: written in-region confirmation
Category: Infrastructure / Compliance (FACT — vendor; DECISION in Stage 13)
Why It Matters: research (R-018) shows that a UAE region label does not guarantee UAE processing:
- Amazon Bedrock lists current Claude models in me-central-1 only through Global inference.
- Azure UAE North regional availability is unverified.
- OpenAI announced UAE inference residency for eligible customers.
PADR-054 gate 1 therefore requires written confirmation per model and deployment type.
Questions for vendors:
- Which models are processed only in the UAE (deployment type and model IDs)?
- Where are abuse-monitoring or safety copies stored, and for how long?
- Are we eligible for zero data retention or modified abuse monitoring?
- Is there confirmation of no training on our data?
- What are in-region latency, capacity and price?
Options: Bedrock in-Region (currently Nova Lite and Nova Pro only); Azure UAE North Regional (to verify); OpenAI with UAE inference residency (eligibility to verify); a self-hosted open-weight model on GPUs in the UAE region.
Decision Needed By: Stage 13 (with the cloud provider, Q-023, and the identity product, Q-037).
Status: Open.
Related ADR: PADR-054, PADR-024, PADR-041.
Stage 13 (2026-10-12): research R-020 and R-021 and PADR-056. If production is in India (AWS): Bedrock India profiles `in.` (Claude Opus 5, Sonnet 5, Haiku 4.5; OpenAI GPT-5.6 Luna and Terra) route only between Mumbai and Hyderabad, and several open models run In-Region in Mumbai; Claude 5.5 models are Global only from India; Bedrock keeps no inputs or outputs by default. If production is in the UAE (Azure): Regional Provisioned only (minimum about $8,450 a month for gpt-5-mini), Regional Standard unconfirmed; ask Microsoft in writing. OpenAI's own API offers India storage only, without regional processing. Gate 1 now reads "processing only inside the production country".

### Q-049 — The clinic's assistant content and coverage
Category: Product (FACT — clinic)
Why It Matters: the patient assistant answers only from a clinic-approved knowledge set and hands off to staff. Its usefulness and safety depend on what the clinic approves and on who answers hand-offs.
Questions:
- Which questions do patients ask most on WhatsApp (hours, location, parking, prices, preparation, insurance)?
- May published prices be quoted?
- Which actions should the assistant offer (book, reschedule, cancel, confirm)?
- Which languages (Arabic, English, others)?
- Who answers hand-offs, and what should the holding message promise outside working hours?
- Should the assistant be off for certain numbers or Locations?
Decision Needed By: before the patient assistant is enabled for the first tenant (Stage 16).
Status: Open — add to the next clinic message.
Related ADR: PADR-054.

## Questions Added in Stage 13

### Q-050 — Legal question 9: may the production CRM be hosted outside the UAE?
Category: Compliance / Infrastructure (ARCHITECTURE-IMPACTING, legal)
Why It Matters: the owner decided (2026-10-12) to build and test on AWS India and to choose the production country before go-live (PADR-055 B). The lawyer's verbal view is that the CRM's data is not "health data"; DHA policies found in research (R-022) treat name, phone number and appointment dates as protected health information that must stay in the UAE, including backups and disaster recovery.
Questions for the lawyer (written answer requested, with the three DHA policies attached):
(a) Do the DHA Health Data Protection and Confidentiality Policy, the Health Information Assets Management Policy and the Health Data Classification Policy apply to a CRM used by a DHA-licensed clinic for enquiries, appointments, reminders and WhatsApp conversations?
(b) If they apply, may the CRM's data (including backups and disaster-recovery copies) be stored and processed in India, and under which exception or DHA approval?
(c) If the CRM's data is not health data, which UAE PDPL basis allows the transfer to India (Article 22 or an Article 23 exception), given that the Executive Regulations are reported as not issued?
(d) What must each clinic's contract say about hosting location and sub-processors?
(e) India: does DPDP Act section 17(1)(d) apply to this processing (Indian counsel)?
(f) If production must be in the UAE and both UAE regions were lost, may an emergency copy be restored abroad temporarily?
Options: production in the UAE (Azure UAE North + UAE Central, Target B); production in India (AWS Mumbai + Hyderabad, Target A); production in India with a DHA exemption.
Decision Needed By: before go-live (production gate, PADR-055 B); review in Stage 15.
Status: Open — add to the written legal request as question 9.
Could change: PADR-024 (hosting country), PADR-055 (production target), PADR-056 (AI provider), PADR-023 (operator location), the sub-processor register, clinic contracts.
Related ADR: PADR-024, PADR-055, PADR-056.

## Questions Added in Stage 14

### Q-051 — The first tenant's expected peak (for the load test)
Category: Operations / Testing
Why It Matters: PADR-057 A8 runs the load test at three times the first tenant's peak. Until the clinic states its numbers, the test uses the PADR-055 E design figures.
Facts needed from the clinic: busiest hour of the week for inbound WhatsApp messages; appointments booked and changed per hour at the peak; reminders due per hour at the peak; expected size of the largest campaign (messages sent in one hour); number of staff logged in at the peak; Unite response time at peak (from Unite).
Options: use the clinic's real numbers; or use Ledsak's message and appointment history as a proxy.
Decision Needed By: before the load test (Stage 16).
Status: Open — fact to be obtained from the clinic.
Could change: PADR-055 E (scaling triggers), PADR-057 A8 (load-test target), PADR-049 (pool sizes).
Related ADR: PADR-055, PADR-057.

## Stage 14 updates to earlier questions (2026-10-13)

- Q-001 (health-data classification): the lawyer's written reply, answer 1, confirms the working assumption that enquiries, contact details, WhatsApp conversations, appointments, treatment interests and invoice information may be health information or PHI when linked to an identifiable patient. It supersedes the lawyer's verbal view of 2026-10-12 ("CRM data is not health data"). Still unsigned and undated.
- Q-024 (staff access from abroad): written answer 2 is conditional (cross-border access rules, authorization, access control, audit logging, contract; backups, logs and DR copies assessed by content, location, access). The interim rule of PADR-023 stays.
- Q-025 (retention): written answer 3 — no separate 25-year CRM copy if Unite retains the clinical records and the CRM has no independent obligation; CRM-specific retention assessed separately. PADR-029/042 change planned for Stage 15.
- Q-029 (erasure): written answer 4 — delete where legally required; 35-day backup expiry may be acceptable; a hashed phone fingerprint only with an established purpose and legal basis (not established), so the erasure ledger stays UUID-only.
- Q-038 (marketing consent): written answer 6 matches PADR-035 and CR-032 (consent or another legal basis, record source and status, easy opt-out, withdrawal respected immediately).
- Q-047 (patient-facing AI): written answers 7(c), 8(a)–(e). 8(b) the disclosure wording is appropriate; 8(e) the assistant never gives diagnoses, treatment recommendations, medication instructions or emergency triage and sends urgent or clinical queries to staff or emergency services (proposed PADR-054 amendment awaiting the owner). 8(a), 8(c), 8(d) and 7(c) are conditional; reviewed in Stage 15. AI stays off.
- Q-050 (production hosting country): written answer 9. 9(a) India hosting and DR need confirmation of applicable DHA approvals or exceptions; 9(b) a PDPL transfer basis is not identified (Articles 22/23 not to be relied on without checking); 9(c) emergency restore outside the UAE must not be assumed permitted, so a recovery location must be approved with a legally reviewed procedure; 9(d) advice from Indian counsel on DPDP 17(1)(d) recommended. The owner declined a follow-up. The question stays OPEN; Target A needs a written DHA approval or exception for India.
- Q-034 and Q-032: resolved (above). Q-051: new.

## Written legal reply received 2026-10-13 (about 02:38 IST)

Provenance: pasted by the owner, who confirms it came from the lawyer's own email. The copy carries no name, firm or date. STILL OWED for the record: the lawyer's name and firm, the date of the reply, and the email itself (with the original request).

Status of the verbal view: on 2026-10-13 the owner relayed "he will handle it legally; there won't be any issue". That is recorded only; it changes nothing.

Mentor assessment (not legal advice):
- Answered enough for design: Q1 YES; Q3 YES; Q4 delete where required, 35-day expiry may be acceptable, no fingerprint without an established basis; Q5 YES; Q6 YES; Q7(d) YES; Q7(e) YES subject to approved hosting locations; Q8(b) appropriate; Q8(e) as above.
- Not answered (conditional; the governing rule is not named): Q2 (cross-border staff access), Q7(a) WhatsApp processing abroad, Q7(b) Meta lead forms, Q7(c) AI provider, Q8(a) DHA AI policy, Q8(c) AI consent, Q8(d) automated decisions, Q9(a) India approvals, Q9(b) PDPL transfer basis, Q9(c) emergency restore abroad, Q9(d) Indian counsel.
- Effects: PADR-054 gate 2 partly met; critical gap 3 narrowed, not closed; the basis of the owner's India risk acceptance (verbal "not health data") is superseded; Target A needs a written DHA approval or exception.
- The reply is generic where it says "may" and "subject to". It is not a signed legal opinion on specific provisions. The owner should ask for a signed version before go-live.

Verbatim text as pasted:

Dear Sandeep,

Thank you for sharing your questions and the relevant DHA policies.

We have reviewed the proposed CRM architecture, its data flows, security controls, integrations, hosting arrangements, retention practices, and planned patient-facing features against the requirements outlined in your email.

Based on our review, we are satisfied that the proposed CRM can be implemented in a compliant and secure manner, subject to the applicable regulatory requirements, the necessary approvals, and the appropriate contractual safeguards.

1. Health data — Yes. Patient enquiries, contact details, WhatsApp conversations, appointment information, treatment interests, and invoice-related information may qualify as health information or protected health information when linked to an identifiable patient. The relevant DHA requirements may apply to the clinic and to us as its software provider, depending on our role and the applicable provisions.

2. Staff access from abroad — Yes, subject to the applicable cross-border access and transfer requirements, appropriate authorization, access controls, audit logging, and contractual safeguards. Backups, logs, and disaster-recovery copies must also be assessed according to their contents, location, accessibility, and applicable restrictions.

3. Retention — Yes, the CRM can avoid maintaining a separate 25-year copy of clinical records if those records are properly retained by Unite EMR and the CRM is not independently required to retain its own records for that period. CRM-specific retention obligations must be assessed separately, and the integration must not compromise required record availability or integrity.

4. Erasure — Yes, patient data can be deleted from the CRM where deletion is legally required and no applicable retention obligation or exception prevents it. Backup expiration within 35 days may be acceptable subject to the applicable requirements and safeguards. A one-way encrypted or hashed phone-number fingerprint may be retained only if its purpose and legal basis are established and it meets the applicable requirements for personal data, security, and retention.

5. Carers — Yes, a carer or adult child may manage an adult patient's appointments where the patient has provided valid authorization or the person has appropriate legal authority. Suitable verification, limited access, records of authorization, and a practical process for withdrawal or revocation must be implemented.

6. Marketing consent — Yes, WhatsApp marketing can be conducted where the required consent or other applicable legal basis and all relevant UAE marketing, privacy, and platform requirements are satisfied. The CRM should record the source and status of consent, provide a straightforward opt-out mechanism, and respect withdrawal immediately.

7. Service providers — Yes, the proposed service providers may be used where the specific processing arrangements are legally permitted and appropriate safeguards are in place. (a) Meta WhatsApp Cloud API: subject to assessment and approval of international processing, contact-list handling, data transfers, and contractual safeguards. (b) Meta lead forms: subject to appropriate patient notices, consent or another valid legal basis, access controls, and compliant data transfer arrangements. (c) AI model provider: subject to the provider's actual processing location, permitted data use, retention settings, security controls, and applicable health-data and cross-border transfer requirements. (d) Staff email service: yes, provided patient information is excluded and appropriate security controls are maintained. (e) Cloud hosting provider: yes, subject to approved hosting locations, appropriate contractual protections, security requirements, and applicable regulatory restrictions. The clinic agreements should clearly define the parties' responsibilities, processing instructions, permitted purposes, security requirements, subprocessors, incident notification, retention and deletion, audit rights, and cross-border processing arrangements.

8. Patient-facing AI — Yes, the proposed appointment-support assistant can be implemented subject to applicable DHA AI requirements, privacy rules, patient transparency, and appropriate operational safeguards. (a) The applicable DHA AI policy and other relevant requirements must be assessed against the assistant's actual functionality and intended use. Appropriate governance, security, human oversight, testing, and escalation procedures should be maintained. (b) Clearly informing patients that they are interacting with an automated assistant and that they may request a human at any time is an appropriate transparency measure, alongside any additional disclosures required by law. (c) Separate AI-specific consent depends on the applicable legal basis, processing purpose, patient notice, and relevant regulatory requirements. Any required consent must be obtained before the relevant processing begins. (d) Appointment actions explicitly confirmed by the patient are distinguishable from decisions made autonomously by a system. The applicable automated-decision provisions should nevertheless be assessed against the actual workflow and legal requirements. (e) The assistant should not provide medical diagnoses, treatment recommendations, medication instructions, or emergency triage. Urgent or clinical queries should be directed to qualified clinic personnel or appropriate emergency services.

9. Hosting country — Yes, hosting and disaster recovery can be designed to meet the applicable requirements, but the permitted location must be determined according to the classification of the data and the rules governing its storage, processing, access, and transfer. (a) India-based hosting and disaster recovery require confirmation that the applicable health-data restrictions, transfer conditions, and any required DHA approvals or exceptions permit the arrangement. (b) Where the UAE Personal Data Protection Law applies, the relevant international-transfer provisions and any applicable adequacy decision or statutory exception must be identified. Article 22 or Article 23 should not be relied upon without confirming their applicability to the particular transfer. (c) An emergency restoration outside the UAE must not be assumed to be automatically permitted. A disaster-recovery plan should specify an approved recovery location and a legally reviewed procedure for exceptional circumstances. (d) We recommend obtaining written advice from qualified Indian counsel on the applicability of India's Digital Personal Data Protection Act, 2023, including Section 17(1)(d), and any associated rules or restrictions.

Conclusion: We are satisfied that the proposed CRM architecture and feature set can proceed toward implementation, subject to the specific regulatory confirmations, contractual safeguards, and operational controls identified above. Before production use with real patient data, the final hosting locations, international data flows, provider arrangements, retention policies, and recovery procedures should be documented and approved as applicable.

Kind regards.

(Whitespace and numbering condensed into paragraphs; wording unchanged from the pasted text.)

---

## Owner-reported verbal legal answers (2026-10-07)

Source: the project owner relayed a lawyer's verbal answers on 2026-10-07, by number from the 7-question legal list (Q-001, Q-024, Q-025, Q-029, Q-034, Q-038 and the sub-processor basis). NOT written legal advice. Recorded as reported; no design rule is relaxed until written answers are received (owner caveat 2026-10-06: these questions are architecture-impacting).

- Legal Q1 (is CRM data health data; DHA rules) → Q-001: no specific answer reported. Owner summary: "no issue, we can proceed".
- Legal Q2 (staff outside the UAE may view patient data) → Q-024: reported "yes". If confirmed in writing, the PADR-023 interim rule (UAE-located operators only) can be relaxed to audited access from abroad; until then the interim rule stays.
- Legal Q3 (25-year retention applies to the CRM's copy, or is Unite enough) → Q-025: reported "yes we can". AMBIGUOUS — unclear whether it means the CRM must keep its copy, or that relying on Unite's records is acceptable. Clarification needed. CLARIFIED by the owner (2026-10-07, verbal): "we can rely on Unite keeping the records, so the CRM doesn't have to." Design impact if confirmed in writing: the CRM's retention hold (PADR-029, PADR-042) is no longer needed for the 25-year duty, and erasure requests can be fulfilled directly in the CRM (consistent with Legal Q4). Explicit change to PADR-029/042 to be proposed when written advice arrives (Stage 15).
- Legal Q4 (erasure on request; hashed phone in the ledger) → Q-029: reported "we can and we have to delete without any issue". The keyed-hash part was not answered. Possible conflict with Q3 if the CRM's copy falls under the 25-year duty; the PADR-042 retention-hold mechanism stays until Q3 is clarified.
- Legal Q5 (carer or adult child acting for an adult patient) → Q-034: no answer reported.
- Legal Q6 (consent for WhatsApp marketing) → Q-038: reported "no need". Note: WhatsApp's own business messaging policy requires recipients' opt-in independently of law (R-012; verify details in Stage 07); consent and opt-out recording therefore stay (PADR-035, CR-032).
- Legal Q7 (legal basis for sub-processors) → Q-001 / PADR-024: no answer reported. Stage 07: the question to the lawyer should now name the WhatsApp Cloud API path (UAE storage at rest, short processing abroad, contact book not localized; R-014) and Meta lead retrieval (R-013). Stage 10: if the clinic later wants conversions sent back to Meta (Conversions API with click-to-WhatsApp click IDs, PADR-052 seam), that send also needs a basis; add it to question 7.

- 2026-10-09 (relayed by the owner): "There won't be any issue. We will have the server and database server in the UAE. We can access it from anywhere." → Q-024 (supports relaxing the PADR-023 interim rule once written) and Q-001 (hosting). Not written.
- 2026-10-11 (relayed by the owner): "everything is fine, everything on point" (owner's wording, partly garbled in transmission). Not written; it does not state which of questions 1–7 it answers, so it cannot change any decision. The written request drafted on 2026-10-08 is still the way to close the critical gap.
- 2026-10-12 (Stage 12): no new answers. Question 7 must now also name the AI model provider (PADR-054, R-018), and a new legal question 8 is added (Q-047, patient-facing AI). Written answers to questions 1–8, or the owner's recorded risk acceptance per question, are needed before AI is switched on (PADR-054 gate 2).
- 2026-10-12 (relayed by the owner, Stage 13): "we also had a word with the lawyer and everyone" about hosting all servers in India (Mumbai); asked for the basis, the owner selected "CRM data is not health data". Not written. Recorded with the owner's explicit risk acceptance (PADR-055 B wording). After DHA policies were found (R-022), the owner chose to decide the production country only after a written answer (Q-050). It changes no rule until written.

Next step: ask the lawyer for a short written reply per numbered question, and clarify Q3. Review in Stage 15. 2026-10-08: a written request was drafted for the owner to send — seven questions, with Q3 restated (does Unite's 25-year record keeping satisfy the duty so the CRM need not keep its own copy), Q4 including the keyed hash of the phone number, and Q7 naming the WhatsApp Cloud API path, Meta lead forms and a possible later conversions send-back.

WhatsApp opt-in: moved to 07 as R-012 (Stage 06); the consequence above is unchanged.
