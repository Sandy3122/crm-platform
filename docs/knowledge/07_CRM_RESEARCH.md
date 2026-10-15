# CRM Architecture Research

This document contains verified research used for important architecture decisions.

## Research Record Template

### Topic

Question:

Date Researched:

Why It Matters:

Primary Sources:

Additional Sources:

Findings:

Alternative Approaches:

Trade-offs:

Current Recommendation:

Confidence:

Open Issues:

What Could Change:

Related Architecture Decisions:

## Research Rules

Prefer current and authoritative sources.

For rapidly changing topics such as cloud services, frameworks, databases, APIs, AI models, pricing, security standards, and infrastructure capabilities, verify current information before using it for a major decision.

Do not record a recommendation without recording the evidence and alternatives considered.

Do not treat a third-party opinion as an authoritative fact.

---

## R-001 — Unite EMR Appointment Integration API

Question: What does Unite EMR's appointment API support, and what constraints does it place on CRM integration?

Date Researched: 2026-09-23

Why It Matters: First tenant's operational source of truth for appointments. Shapes PADR-005, PADR-006.

Primary Sources: Vendor document "Unite Appointment Integration API", version 0.0.5 (17-May-2025), supplied by project owner.

Additional Sources: Unite public website (uniteemr.com, unite.care): DHA/NABIDH and MOHAP/Riayati integration claims, 200–400+ UAE clinics (marketing claims, not verified).

Findings:
- Auth: per-facility app_id, app_key, and vendor-issued initial bearer token. GET /gateway/authorize with app_id and app_key as URL query parameters. Refresh via POST /gateway/refreshtoken with refresh token as bearer and body (app_id, app_key, expired token).
- Token lifetime inconsistent: text says valid ten days; response shows expires_in 240 (minutes).
- Sandbox: https://ucexternalapi-test.uniteemr.org. Production URL provided at go-live. One example uses a different host over plain http (ucexternal-integration.unitecaredxb.com).
- Endpoints: getclinics; getdoctors; available slots (7-day window from date; path name inconsistent between available-slots and getavailableslots); getitemdetails (items with price, duration, package CPT codes); createappointment; createappointmentwithitemdetails; updateappointment; updateappointmentwithitemdetails; updateappointmentstatus; getallappointments (clinic_id, from_date, to_date); createinvoice (itemized lines, VAT, multiple payments).
- Patient matching on create: by photo ID or name + mobile; creates new patient if no match. Create response returns appointmentid and status only, not the patient PIN.
- Update requires full record (all mandatory fields). No partial update, no version/ETag.
- No idempotency key on create.
- No webhooks (confirmed by project owner). getallappointments filters by appointment date range only — no modified-since filter. Response includes createddatetime, modifieddatetime (sometimes the string "NULL"), patientpin, nationality.
- Status codes: AAC Awaiting Confirmation, ACF Confirmed, APH Honoured, CNR Call Not Reachable, CVI Cancelled, YTC Yet to Confirm, NSW No Show.
- Date formats: dd-MM-yyyy HH:mm; slots keyed YYYY-MM-DD with hh:mm AM/PM. No timezone anywhere.
- IDs: clinic IDs like DHA-H-44JKWE; doctor IDs like DHA-REW688; appointment IDs up to 15 digits.
- Errors: body Status "Failed" with free-text Message.
- Version 0.0.4 renamed fields (vendor contract drift has occurred).
- Project owner reports a separate patient API exists; not yet reviewed.

Alternative Approaches: Symmetric bidirectional sync; CRM read-only mirror; CRM as sole owner.

Trade-offs: See PADR-006.

Current Recommendation: Asymmetric ownership (PADR-006); outbox + reconciliation before retry (PADR-005); poll future date windows per location and diff; store external IDs as strings; normalize all times to UTC with explicit location timezone; credentials in a per-tenant vault; scheduled contract checks against sandbox.

Confidence: High for documented behaviour; medium for undocumented behaviour (rate limits, deletion semantics, pagination).

Open Issues: Rate limits; pagination of getallappointments; whether deleted appointments appear; token lifetime; timezone; patient API contents. See Q-003, Q-005, Q-006.

What Could Change: Vendor adds webhooks or change feed; new API version renames fields.

Related Architecture Decisions: PADR-001, PADR-005, PADR-006, PADR-013.

Stage 03 note (2026-10-01): status code mapping proposed in PADR-027 (AAC, YTC → pending; CNR → pending plus a confirmation-attempt record; ACF → confirmed; APH → attended; NSW → no_show; CVI → cancelled). CNR describes a confirmation attempt, not an appointment state. Raw codes are stored; unknown codes go to needs_attention. Completeness of the code list asked in Q-015 item 8.

Stage 04 note (2026-10-06): Unite VisitType values are set up by each clinic inside its own Unite, so the VisitType → booking type mapping is tenant-owned, in slots the adapter provides; status codes remain platform-owned (PADR-037). Whether VisitType values are configured per facility or fixed by Unite is to confirm with the vendor (Stage 07).

Stage 05 note (2026-10-06): app_id and app_key travel as URL query parameters on authorize, so they may appear in proxy or vendor logs; the adapter stores them per connection in the secret store and never logs request URLs with parameters (PADR-041). Confirm with the vendor whether a header-based alternative exists (Stage 07).

Stage 06 note (2026-10-07): Unite's API is the counter-example for the CRM's own contract (PADR-013 Stage 06): no idempotency key → ours requires one on every create; full-replace update without version → ours uses JSON Merge Patch with If-Match; no modified-since filter → ours offers a commit-ordered change feed (PADR-043); credentials in the URL → ours rejects them; free-text errors → ours uses RFC 9457 with stable codes (R-011). Reschedule from the CRM is now in launch scope (owner decision 2026-10-07), so the full-replace update path must be designed safely in Stage 07.

Stage 07 note (2026-10-07): the adapter design built on these constraints is PADR-046 (change detection by windowed snapshot diffing, absence handling, rebook linking, contract checks) and PADR-047 (external write operations: reconcile before retry, three-outcome rule after a fresh read, one operation at a time per appointment). No get-by-ID endpoint is documented, so confirming an absence needs a wide-window sweep. New vendor questions: Q-015 item 13 (are cancelled appointments still returned with CVI, or do they disappear?) and item 14 (rate limits and pagination of getallappointments; does a reschedule in the Unite screen keep the appointment ID?). The token lifetime is taken from the response's expires_in (240 minutes), not the document text, until Q-005 is answered.

Stage 08 note (2026-10-07): because createappointment has no idempotency key, a worker that crashes after sending a create leaves the outcome unknown; the work queue (PADR-049) only guarantees the job runs again, so the operation record must be committed as `submitting` before the call and the next worker reconciles before any resend (PADR-005 Stage 08 note, Stage 08 Q1).

Stage 11 note (2026-10-11): vendor answers to Q-015 by email (UniteCare Software Solutions, 2026-10-09 and 2026-10-10; screenshots supplied by the owner; vendor-stated, unverified): cancelled appointments are returned with status CVI when the requested date range includes them (the 2026-10-09 reply said they would "check and try to include" them — contradiction to resolve by test); appointments cannot be permanently deleted and a cancellation cannot be reverted; a reschedule through Unite keeps the appointment ID; updateappointment updates only the fields sent (CONTRADICTS the v0.0.5 document's full-record requirement — test before relying on it); a create timeout is checked with GetAllAppointments (no idempotency key); "currently there is no limit" on GetAllAppointments, which returns all appointments for the parameters; no modified-since filter; times are UAE local time. New base URL `ucss-api.uniteae.care` with the existing App ID and key (probably production). Owner: there is no test clinic (Q-046). Design consequences: PADR-046 and PADR-047 Stage 11 notes (no change to the Accepted designs).

## R-002 — Unite EMR Finance API

Question: Can invoice and revenue data be pulled for funnel reporting?

Date Researched: 2026-09-23

Why It Matters: Revenue step of the lead-to-revenue funnel (CR-005, CR-019).

Primary Sources: Vendor document "Finance API — Unite EMR" (version 5), supplied by project owner.

Findings:
- Base URL https://ucexternalapi.uniteuae.care/gateway/ (different host from appointment API).
- Token valid four hours (expires_in 240); refresh endpoint documented; no refresh token shown in response.
- POST getfinancedetails with fromDate, toDate (dd-MM-yyyy), count (0 = all).
- Response includes DataBalancetoSync and OverallDataBalancetoSync, suggesting server-side tracking of consumed records. Semantics undocumented.
- TransactionType N (normal invoice/advance) and R (cancellation) — past figures can change.
- Fields include VoucherRefId, InvoiceDisplayNumber, PatientPin, DoctorName (name only), DepartmentName, VisitType, IsTPA, ClinicId (format like 1093101, differs from appointment API clinic IDs), Custom1–Custom5.
- No appointment ID in the response.
- Date formats: dd/MM/yyyy and yyyy-MM-dd HH:mm:ss.ffff.

Current Recommendation: Treat as eventually-consistent revenue feed; rebuildable rollups; map clinic IDs explicitly; attribution by patient and date requires an agreed business rule (Q-011).

Confidence: Medium — sync counter semantics unknown.

Open Issues: Q-007 (DataBalancetoSync), Q-011 (attribution).

Related Architecture Decisions: PADR-012.

Stage 07 note (2026-10-07): until Q-007 is answered, the adapter does not rely on DataBalancetoSync: it reads by date windows (daily for recent days, a nightly re-read of a longer window) and upserts idempotently by VoucherRefId and TransactionType, so a crash before saving loses nothing and a re-read changes nothing (PADR-046). Finance ClinicId maps to a Location as an External Reference of the connection (PADR-015).

Stage 11 note (2026-10-11; vendor answers, unverified): the Appointment ID is now included in the Finance API response and has the same value as `appointmentid`; every invoice for an appointment carries it, including past invoices; it is empty for an invoice created without an appointment; one invoice never covers several appointments, one appointment can have several invoices (different invoice numbers). Still unanswered: whether reversals (TransactionType R) carry the original Appointment ID. Patient API: GET /PatientSearch with clinic_id (required) and either pam_pin or searchString (matched against name, mobile number or photo ID); the PIN is unique within each clinic, not across the group; date of birth is returned for a matching patient; no modified-since filter. Consequences: PADR-018, PADR-015 and PADR-032 Stage 11 notes; Q-008 resolved for the design; Q-018 simplifies once verified.

## R-003 — Ledsak CRM (current CRM in use) — observations

Question: What can be learned from the automation builder and lead API of the CRM currently in use?

Date Researched: 2026-09-23

Primary Sources: Screenshots of Ledsak automation builder (account.ledsak.ai/automations/new) and a sample lead API response, supplied by project owner. Observational only; internals not known.

Findings (automation builder):
- Triggers: Lead Trigger, Activity Trigger, Schedule Trigger.
- Condition types mix field conditions (Lead Fields), memberships (Lead Group, Branches, Staff, Lead Sources, Lead Stages), events (New Lead, Duplicate Lead), and time (After Office Hours).
- Operators: Equal, Not Equal, Contains, In, Not In — same list regardless of field type.
- Actions include field/group/stage/branch/source updates, assign to staff role/team, staff update, and "Whatsapp Message (Zingly)" — provider name inside the action.
- Multiple "Setups" per automation; semantics not visible. Status Active/inactive.
- Not visible on the create screen: delays, wait-for-event with timeout, exit conditions, run history.

Findings (lead API sample):
- Good: ISO 8601 UTC timestamps, E.164 phone, opaque ID, structured UTM parameters.
- Issues: core fields duplicated in lead_details; two conflicting stages (stage vs pipeline.stage); assigned_user and assigned_users both present; references as display names instead of IDs; custom fields as untyped name/value list with mixed value types; mixed camelCase and snake_case.

Current Recommendation: Use as a reference for the constrained trigger-condition-action model; avoid the listed issues (PADR-009, PADR-013).

Confidence: Medium (observational).

Related Architecture Decisions: PADR-009, PADR-013.

Stage 03 note (2026-10-01): for import (PADR-032), the meaning of Ledsak's source field is unknown (first or last touch; possibly overwritten by the "Duplicate Lead" event or edited by staff) and whether Ledsak stores Unite PINs is unknown (Q-031). Its known data-quality issues are why unmapped fields go to a read-only import archive rather than becoming custom fields.

Stage 04 note (2026-10-06): Ledsak's custom fields as an untyped name/value list referenced by display names illustrate what PADR-004 avoids: values keyed by immutable field and option IDs, with labels resolved from versioned definitions. A free-text "referred by" field in the export is mapped by staff to Referrer Contacts or Companies (PADR-032 Stage 04 note).

Stage 06 note (2026-10-07): every issue in the lead API sample has a matching rule in PADR-013 Stage 06: one place per fact; references as IDs with an optional display name; snake_case only; custom fields as an object keyed by field key carrying field ID, value and option ID plus label. The Stage 06 Q1 exercise was built from these issues.

## R-002 update — Unite vendor statement (23-Sep-2026)

Source: Email from Unite (UniteCare Software Solutions FZE, Support Operations Lead) to the project owner, 23-Sep-2026, supplied as a screenshot.
Findings (vendor-stated, unverified):
- Finance API will include the Appointment ID in its response, allowing invoices to be mapped to appointments.
- Patient API will return all patient details and support searching for specific patients.
- Planned release to the live environment on or before 10-Oct-2026.
Status: Unverified until available in the sandbox and passing contract checks. Design must work if the release is late, partial, or missing for some invoices.
Open vendor questions: Q-015.
Related: PADR-018, Q-008, Q-011.

## R-003 addendum — Ledsak integrations page (observational)

Source: Screenshot of account.ledsak.ai/connectors supplied by project owner, 24-Sep-2026.
Findings:
- Unite EMR card describes syncing Unite clinics with Ledsak branches: connection at account level mapped to branches (consistent with PADR-015).
- One flat list mixes lead sources (Facebook, Website, Google Ads, Tawk.to, Website Tracker), messaging providers (Zingly, Zingly WhatsApp, Gallabox, Pinnacle, Cliniceo, Brevo), and an EMR.
- Same provider appears twice (Zingly, Zingly WhatsApp): connection and channel not distinguished.
- "API Workflow" and custom webhook integrations let tenants define their own HTTP integrations.
- Header shows "Super Admin" role.
Our design: group integrations by capability (lead source, messaging channel, booking system, data export); separate connection from channel; no tenant-defined HTTP integrations (PADR-009) — public API and signed webhooks instead (PADR-013); platform operator separate from tenant admin (Q-012). Stage 02: operator access through temporary Memberships, no standing super-admin (PADR-023). Stage 06: the public API, change feed and signed webhooks (PADR-013 Stage 06, PADR-043) and third-party app authorization (PADR-044) are what replace tenant-defined HTTP integrations. Stage 07: the first tenant's current WhatsApp path appears to run through Zingly via Ledsak; whether its number can move to the CRM's WhatsApp setup is Q-042.

## R-004 — Mainstream CRM data models: lead, contact, deal

Question: How do mainstream CRMs model leads, contacts, and deals, and what does that imply for PADR-014?
Date Researched: 2026-09-24
Primary Sources:
- Salesforce Help, "What happens when I convert leads?" (help.salesforce.com, sales.faq_leads_what_happens_when.htm)
- Salesforce Help, "Convert Qualified Leads" (help.salesforce.com, sf.leads_convert.htm)
- HubSpot Knowledge Base, "Use contact and company lifecycle stages" (knowledge.hubspot.com/records/use-lifecycle-stages)
- HubSpot Knowledge Base, "HubSpot's default lead properties" (knowledge.hubspot.com/properties/hubspots-default-lead-properties)
Findings:
- Salesforce: Lead is a separate object. Conversion creates or updates an account and contact and optionally an opportunity; the lead becomes read-only. Conversion into an existing contact is supported and fills only empty contact fields rather than overwriting. Duplicate matching rules run during conversion.
- HubSpot: lifecycle stage is a property of contacts and companies; "Opportunity" means associated with a deal, "Customer" means at least one closed deal (stage largely derived from associated records). HubSpot also has a separate Lead object; a lead can have only one associated deal; open deals are those not in closed-won or closed-lost stages.
Alternative Approaches: Separate lead object with conversion (Salesforce); lifecycle property plus separate lead and deal objects (HubSpot); Contact + Inquiry + Deal (PADR-014).
Trade-offs: Conversion keeps pre-qualified records separate but splits person data across two tables and is a one-time copy; lifecycle-only models overwrite per-interest facts.
Current Recommendation: PADR-014 (Accepted 2026-10-06). Mainstream practice converges on a person record plus separate intent records with open/won/lost outcomes.
Confidence: High for documented behaviour.
What Could Change: Vendor product changes; revisit only if a vertical needs pre-qualification records separate from people.
Related Architecture Decisions: PADR-014.
Stage 03 note (2026-10-01): PADR-014 amendment A (Deal Party) was supported in teaching by the mentor's recollection that mainstream CRMs attach several contacts with roles to a deal (for example Salesforce opportunity contact roles; HubSpot association labels). NOT YET VERIFIED against current official documentation — verify before building the Deal Party seam (research backlog). (Amendment A was approved on 2026-10-06 as a seam; this verification is still required before it is built. Stage 06: Deal Parties are now Build for launch, so this verification moves up to Stage 16 at the latest.)

## R-005 — PostgreSQL row-level security, policies, and SET / SET LOCAL

Question: How do RLS, policy expressions, and session settings actually behave, and which configuration traps affect tenant isolation?
Date Researched: 2026-09-28
Why It Matters: Tenant isolation is a critical gap (PADR-003). Mis-configuration silently exposes every tenant.
Primary Sources (official PostgreSQL documentation, current version):
- "Row Security Policies" (postgresql.org/docs/current/ddl-rowsecurity.html)
- "CREATE POLICY" (postgresql.org/docs/current/sql-createpolicy.html; same wording in versions 10 to 18 and devel)
- "SET" (postgresql.org/docs/current/sql-set.html; same wording in versions 12 to 19)
Findings:
- When RLS is enabled on a table and no policy exists, a default-deny policy applies: no rows are visible or modifiable (fail closed).
- Table owners normally bypass row security; FORCE ROW LEVEL SECURITY makes the owner subject to it. Superusers and roles with the BYPASSRLS attribute bypass row security. Operations that apply to the whole table, such as TRUNCATE and REFERENCES, are not subject to row security.
- For ALL and UPDATE policies with only a USING expression, the USING expression is also used as the WITH CHECK expression for rows being added. "Check" means an error is thrown if the expression is false or null; "filter" means rows are silently ignored.
- Policies can be targeted at specific roles and specific commands (used for the narrow dispatcher role).
- SET (session) persists for the rest of the session once its transaction commits. SET LOCAL lasts only until the end of the current transaction, committed or not. SET LOCAL outside a transaction block emits a warning and otherwise has no effect.
Alternative Approaches: Application-only scoping; database per tenant; schema per tenant (search_path is session state, so it has the same pooled-connection leak as a plain SET).
Trade-offs: RLS adds policy evaluation cost and configuration traps; alternatives trade them for weaker protection or much higher operational cost.
Current Recommendation: PADR-003 Stage 02 rules (Accepted 2026-10-06): non-owner app role without BYPASSRLS or table-control rights; ENABLE + FORCE; one standard policy (USING doubles as write check); tenant set only with SET LOCAL inside one transaction helper; plain SET banned; CI checks and pooled-connection test.
Confidence: High (official documentation).
Open Issues: Policy performance at scale (index design leading with tenant_id; Stage 13); behaviour of the chosen connection pooler in transaction mode (verify when the pooler is chosen, Stage 13).
What Could Change: New PostgreSQL releases; chosen managed PostgreSQL service restrictions on roles (verify with the provider in Stage 13).
Related Architecture Decisions: PADR-003, PADR-019, PADR-025.
Stage 08 note (2026-10-07): the dispatcher's claim uses a row-locking SELECT, which requires UPDATE privilege on at least one column (R-015); crm_dispatcher's policy and grants therefore include UPDATE on the work table's claim columns only (PADR-019 Stage 08 refinement).

## R-006 — UAE health data law: storage and processing location

Question: Where may patient-related CRM data be stored and processed?
Date Researched: 2026-09-28
Why It Matters: Hosting, backups, logs, vendors, disaster recovery, and support access (Q-001, PADR-024).
Primary Sources:
- Federal Law No. (2) of 2019 Concerning the Use of Information and Communications Technology in Health Fields, Articles 12 and 13 (English text via lexaidxb.com legislation database).
Additional Sources (law-firm and industry summaries — secondary, not authoritative):
- Lexology / Global Compliance News, "UAE: Health Data Law — Permitted Transfers of Health Data" (2021, updated 2024).
- BSA Law / Mondaq, "The New UAE Health Data Law — An In-Depth Look".
- CMS, "UAE Health Data — new data transfer permissions".
- U.S.-U.A.E. Business Council, "Department of Health – Abu Dhabi Clarifies Cross-Border Health Data Laws" (2025).
- PwC, "Healthcare data protection in the UAE: A new federal law" (2019).
Findings:
- Article 13: health data related to health services provided in the UAE may not be stored, processed, generated, or transferred outside the UAE, except where a resolution is issued by a health authority in coordination with the Ministry.
- Ministerial Resolution No. 51 of 2021 sets out exceptions in 10 circumstances (for example pharmacovigilance, scientific research, insurance claims, wearables). Where no specific exception applies, the formal consent of the patient or their representative may be relied on (per Global Compliance News summary).
- Where an exception is used, a copy of the data must also be retained in the UAE (per CMS summary). Other provisions still apply, including confidentiality (Article 4).
- Abu Dhabi Department of Health stated that ultimately all health data and related software and operations must be fully localized inside the UAE, and that time-limited exceptions have been granted during software development to use global developer resources. This is Abu Dhabi, not Dubai: a signal of regulatory direction, not a rule for the first tenant.
- Retention: Article 20 requires health data to be kept for not less than 25 years from the patient's last procedure (per PwC summary; verify against the law text).
Alternative Approaches: Host outside the UAE and rely on exceptions or consent; host only the primary database in the UAE.
Trade-offs: Full localization narrows cloud and vendor choice; relying on exceptions creates per-flow legal work and consent management.
Current Recommendation: PADR-024 — treat patient-related CRM data as health data; host every store and process in the UAE; sub-processor register; legal advice before go-live.
Confidence: Medium. Primary law text reviewed only through a legislation database; exceptions and retention rely on secondary summaries. Dubai (DHA)-specific rules not yet reviewed. Not legal advice.
Open Issues: Whether CRM marketing and scheduling data is "health data" (legal); DHA-specific requirements; WhatsApp and Meta processing path; staff access from outside the UAE (Q-024); retention versus erasure (Q-025); second in-country cloud region for disaster recovery (Q-023).
What Could Change: New resolutions or executive regulations; DHA guidance; the UAE Personal Data Protection Law's interaction with health data (not reviewed).
Related Architecture Decisions: PADR-011, PADR-020, PADR-023, PADR-024.

### R-006 Stage 03 update — retention and scope of "health data" (researched 2026-09-30)

Sources (secondary, law-firm and industry summaries):
- Latham & Watkins via Lexology, "New UAE Law Regulates Healthcare Data" (2019).
- Lexology, "UAE issues new healthcare data law" (2019) and Legal 500 republication.
- Lexology, "United Arab Emirates: New law regulating data in the health sector" (Privacy Matters, 2019).
- Global Compliance News, "UAE: New Health Data Law" (2019).
- Lexology, "Cabinet Decision No. 32/2020 on the Implementing Regulation of UAE Federal Law No. 2/2019".
- PwC, "Healthcare data protection in the UAE" (2019); Meyer-Reumann & Partners; Kayrouz & Associates (2026).
Findings:
- Several independent summaries agree: Article 20 requires health information to be kept for a period suited to its purpose, and not less than 25 years from the date of the last health procedure on the person; one summary adds "or as long as necessary, if longer". One summary describes the start as the most recent point of contact.
- Implementing Regulation (Cabinet Decision 32/2020), Article 7: health data is stored according to each health facility's record-retention rules, provided they comply with the Ministry's rules. One firm notes it does not clarify how to determine the start date of the retention period.
- The law's definition of health data is described as broad, including patient names, information collected during consultation, diagnosis and treatment, alphanumeric patient identifiers, procedure codes, images and lab results.
Confidence: raised from medium to medium-high for the 25-year minimum (independent sources agree); the law text itself still not read directly. Not legal advice.
Implications (PADR-029, PADR-031): retention clock starts at the last procedure (known by the EMR); retention hold re-evaluated, not a fixed date; the obligation sits with the health facility (tenant); on offboarding, retention is met by the tenant's export and the system of record.
Open: whether the duty covers the CRM's copy or is met by Unite; start-date interpretation; UAE Personal Data Protection Law interaction (Q-029).
Stage 05 note (2026-10-06): the facility-holds-the-duty finding is the basis of PADR-042 (the tenant decides between erasure and hold; the platform enforces the mechanism). DHA-specific rules were not researched further in Stage 05; they are part of the legal questions (Q-001), which are architecture-impacting.
Stage 06 note (2026-10-07): verbal answers from the lawyer were relayed by the owner (08, Owner-reported verbal legal answers). They are not written advice and are not research evidence; no design rule is relaxed until written answers arrive.
Stage 07 note (2026-10-07): the WhatsApp processing path is now partly known (R-014): message content can be stored at rest in the UAE through Cloud API local storage, but is processed for a short period in Meta data centres elsewhere and the contact book is not localized. Legal question 7 (basis for each sub-processor) must cover this path explicitly.
Stage 08 note (2026-10-07): the PADR-049 work queue lives in the same UAE PostgreSQL database, so asynchronous processing adds no new store or location; a future external broker would have to meet PADR-024 (UAE hosting, sub-processor register) before it could be introduced.

## R-007 — PostgreSQL JSONB storage and indexing for custom fields

Question: Which queries can a JSONB index serve, and what does that imply for custom field filtering (PADR-004)?
Date Researched: 2026-10-01 (used in Stage 04 Q4)
Why It Matters: Custom field filters over hundreds of thousands of records per tenant; PADR-004 recorded the risk "GIN index unused by ->> queries".
Primary Sources:
- PostgreSQL 18 documentation, "8.14. JSON Types", sections 8.14.2 (Designing JSON Documents) and 8.14.4 (jsonb Indexing) — postgresql.org/docs/current/datatype-json.html (current = PostgreSQL 18; 19 in beta at the time).
Findings:
- jsonb is stored in a decomposed binary format; it does not preserve key order or duplicate keys (the last value wins). JSON numbers map to PostgreSQL numeric.
- Documents should have a somewhat fixed structure and be kept to a manageable size, because any update acquires a row-level lock on the whole row.
- The default GIN operator class for jsonb supports the key-exists operators ?, ?| and ?&, the containment operator @>, and the jsonpath match operators @? and @@.
- The non-default operator class jsonb_path_ops supports only @>, @? and @@, but its index is usually much smaller and its searches more specific than the default class. It produces no index entries for structures without values (for example {"a": {}}).
- An indexable operator must be applied directly to the indexed column (or indexed expression) for the index to be used; a query applying ? to an extracted sub-object does not use a whole-column index. Expression indexes on a specific key are smaller and faster than a whole-column index but serve only that key.
- A plain GIN index on the column stores copies of every key and value in the column.
- jsonb also supports btree and hash indexes, usually useful only for equality of complete documents.
Interpretation for this project (not from the source): a comparison written as custom_fields->>'key' = 'value' extracts text and compares with =, which is not one of the indexable jsonb operators, so the GIN index is not used; the same equality written as containment (custom_fields @> '{"key": "value"}') can use it. GIN containment cannot serve ranges or sorting.
Alternative Approaches: Expression index per field (does not scale to ~200 tenants × ~30 filterable fields; needs type-specific expressions); typed index table (R-008 pattern; serves typed ranges and sorting); GIN containment (equality only).
Current Recommendation: PADR-004 Stage 04 refinements (Accepted 2026-10-06) — v1 equality filters through GIN containment with jsonb_path_ops; the typed index table stays a seam with build triggers (range filters, sorting, or measured latency). (Launch Scope Decision 2026-10-07: the typed index table is now Build for launch.)
Confidence: High for documented behaviour.
Open Issues: Leading tenant_id in a GIN index needs the btree_gin extension — availability on the chosen managed PostgreSQL to verify (Stage 13); planner statistics for a shared typed value column across tenants and fields (extended statistics; measure in Stage 13).
What Could Change: New PostgreSQL releases; measured query plans on real data.
Related Architecture Decisions: PADR-004, PADR-034.

## R-008 — Salesforce published multitenant data architecture (custom fields and pivot indexes)

Question: How does a large multitenant CRM platform store tenant-defined fields and index them?
Date Researched: 2026-10-01 (used in Stage 04)
Why It Matters: PADR-004 named the Salesforce pattern as a reference to verify in Stage 04.
Primary Sources:
- Salesforce Architects, "Platform Multitenant Architecture" (architect.salesforce.com/docs/architect/fundamentals/guide/platform-multitenant-architecture.html).
- Salesforce Developers wiki, "Multi Tenant Architecture" (developer.salesforce.com).
- Force.com whitepaper, "The Force.com Multitenant Architecture" (developerforce.com, 2008) — historical.
Findings (from the published descriptions, read through search-result excerpts of the official pages):
- Tenant data for all objects lives in a shared data table (MT_Data). Each field is described by a metadata row (MT_Fields) that maps it to a generic "flex" column.
- Flex columns use a universal data type (variable-length string), so one flex column can hold many fields of different types; values are stored in a canonical format and converted with database functions on read and write.
- Because one flex column holds many fields' data, native database indexes on flex columns are not practical. The platform synchronously copies data of fields marked for indexing into an MT_Indexes pivot table with strongly typed columns (StringValue, NumValue, DateValue), backed by standard non-unique database indexes; a similar pivot table exists for unique fields.
- MT_Data carries an IsDeleted column for deleted rows.
Alternative Approaches: JSONB per record (PADR-004); EAV; columns per field.
Trade-offs: The flex-column design avoids schema changes for any number of tenant fields at very large scale, at the cost of a custom data dictionary, canonical string storage and conversion on every access.
Current Recommendation: Adopt the pivot-index idea as the typed index table (PADR-004 seam); keep values in JSONB, which already preserves JSON types and supports indexing, rather than string flex columns. Salesforce's IsDeleted column is not adopted (PADR-029: no general soft delete).
Confidence: Medium-high — official Salesforce pages, read as excerpts; details are simplified descriptions and may not reflect current internals.
Open Issues: None blocking.
What Could Change: Salesforce publishes revised architecture descriptions.
Related Architecture Decisions: PADR-004, PADR-029.

## R-009 — NIST SP 800-63B-4: reauthentication and session timeouts

Question: What session limits are defensible for staff handling health data, and for shared front-desk computers?
Date Researched: 2026-10-06 (Stage 05)
Why It Matters: CR-011 (idle timeout), CR-010 (MFA), PADR-039.
Primary Sources:
- NIST SP 800-63B-4, Digital Identity Guidelines: Authentication and Authenticator Management (pages.nist.gov/800-63-4/sp800-63b.html; nvlpubs.nist.gov/nistpubs/SpecialPublications/NIST.SP.800-63B-4.pdf).
Additional Sources (secondary, used only to observe that older figures still circulate): vendor and blog summaries quoting SP 800-63B revision 3 values.
Findings:
- At AAL2 (multi-factor), an overall reauthentication timeout SHALL be established and SHOULD be no more than 24 hours; the inactivity timeout SHOULD be no more than 1 hour.
- At AAL3, the overall timeout SHALL be no more than 12 hours and the inactivity timeout SHOULD be no more than 15 minutes; reauthentication requires the same factors as initial authentication.
- At AAL2, when the inactivity timeout has passed but the overall timeout has not, the verifier MAY allow reauthentication with only a password or biometric match together with the still-valid session secret.
- Session activity resets the inactivity timeout; successful reauthentication resets both timeouts. NIST suggests prompting users shortly before an inactivity timeout.
- AAL2 verifiers SHALL offer at least one phishing-resistant authentication option.
- Many secondary sources still quote revision 3 values (12 hours overall, 30 minutes inactivity at AAL2): an example of outdated information that must not be recorded as current.
Alternative Approaches: Shorter AAL3-style limits for all staff (more friction, pushes staff to leave sessions open); no overall limit (sessions live for days).
Trade-offs: NIST is US federal guidance, not UAE law; used here as a defensible benchmark, not a legal requirement.
Current Recommendation: PADR-039 — sessions within AAL2 limits (≤ 24 h overall, ≤ 1 h inactivity); shared front-desk computers use a much shorter screen lock (1–2 minutes) with a device-bound unlock and quick user switch, which the inactivity-reauthentication rule permits; passkeys offered as the phishing-resistant option.
Confidence: High (official NIST publication).
Open Issues: Whether DHA or UAE rules set stricter session limits (part of Q-001, legal).
What Could Change: Future NIST revisions; UAE regulator guidance.
Related Architecture Decisions: PADR-010, PADR-039.

## R-010 — Identity providers and UAE data residency

Question: Which identity options can keep staff identity data in the UAE, and with what limits?
Date Researched: 2026-10-06 (Stage 05)
Why It Matters: PADR-039, PADR-024 (residency), Q-037 (product choice in Stage 13).
Primary Sources:
- AWS, "Amazon Cognito is now available in Middle East (UAE) Region" (aws.amazon.com what's new, March 2024).
- AWS General Reference, "Amazon Cognito endpoints and quotas" (docs.aws.amazon.com/general/latest/gr/cognito.html) — user pool endpoint cognito-idp.me-central-1.amazonaws.com.
- Amazon Cognito Developer Guide, "Email settings for Amazon Cognito user pools" (docs.aws.amazon.com/cognito/latest/developerguide/user-pool-email.html).
- Auth0, "Cloud Deployment" (auth0.com/platform/cloud-deployment); Auth0 Docs, "Private Cloud on AWS" and "Private Cloud on Azure".
- Microsoft Learn, "Microsoft Entra data residency" (learn.microsoft.com/en-us/entra/fundamentals/data-residency).
Additional Sources (secondary): azurehero.de, "Your Entra ID Data is by a Big Chance Not in Your Country!" (EMEA Entra ID data location).
Findings:
- Amazon Cognito is available in the AWS Middle East (UAE) Region, me-central-1, since March 2024.
- A Cognito user pool in me-central-1 can send email through Amazon SES only from an alternate Region (Europe (Frankfurt), or Europe (London) in some configurations), so invite and password-reset emails leave the UAE.
- Auth0 public cloud regions: United States, United Kingdom, Europe, Australia, Japan and Canada. Auth0 Private Cloud (enterprise) can be deployed in many regions, including the UAE.
- Microsoft Entra ID stores directory data by geography; for EMEA tenants a secondary source states the data sits in Amsterdam and Dublin. Not confirmed with Microsoft for UAE tenants — verify before relying on it.
- A self-hosted open-source identity provider (for example Keycloak) can run wherever the platform runs, including the UAE, at the cost of operating it.
Alternative Approaches: Managed provider in the UAE region (Cognito if AWS); Auth0 Private Cloud in the UAE (enterprise cost); self-hosted provider in the UAE (operational burden); managed provider outside the UAE (staff data abroad; harder to defend).
Trade-offs: Managed in-region services reduce operational risk but tie the choice to the cloud provider; email paths may still leave the UAE.
Current Recommendation: PADR-039 — managed identity service in the same UAE region as the data where available, through OpenID Connect so it can be replaced; identity emails carry no patient data and their path is recorded in the sub-processor register; product chosen with the cloud provider in Stage 13 (Q-037). The identity provider holds staff identities only.
Confidence: High for AWS documentation; medium for Auth0 region lists (marketing page); low-medium for Entra ID EMEA location (secondary source).
Open Issues: Whether staff personal data may be processed outside the UAE (legal, part of Q-024/Q-001); the chosen cloud provider (Q-023, Stage 13); passkey support in the chosen product (verify in Stage 13).
What Could Change: Providers add UAE regions or in-region email; legal advice.
Related Architecture Decisions: PADR-010, PADR-024, PADR-039, PADR-041.
Stage 06 note (2026-10-07): PADR-044 needs an OAuth 2.0 authorization server for service clients (client credentials) and third-party apps (authorization code with PKCE). Whether the chosen identity product can play that role for machine clients, with tokens bound to one CRM tenant, is part of Q-037 (Stage 13).


## R-011 — HTTP API standards: errors, idempotency, concurrency, deprecation, rate limits, webhook signing, client authentication

Question: Which current standards and practices should the public API contract (PADR-013, PADR-043, PADR-044) follow, and which are not formal standards?
Date Researched: 2026-10-07 (Stage 06)
Why It Matters: The first published contract is permanent (PADR-013); citing a draft as a standard, or an obsolete RFC, would mislead integrators.
Primary Sources (verified in Stage 06):
- RFC 9457, "Problem Details for HTTP APIs" (July 2023; obsoletes RFC 7807) — rfc-editor.org/rfc/rfc9457.html.
- draft-ietf-httpapi-idempotency-key-header (IETF HTTPAPI working group), document history on datatracker.ietf.org/doc/draft-ietf-httpapi-idempotency-key-header/history/.
- RFC 9745, "The Deprecation HTTP Response Header Field" — rfc-editor.org/info/rfc9745/.
- draft-ietf-httpapi-ratelimit-headers (revision -11) — datatracker.ietf.org/doc/draft-ietf-httpapi-ratelimit-headers/.
- Standard Webhooks specification — github.com/standard-webhooks/standard-webhooks/blob/main/spec/standard-webhooks.md.
Established standards used without re-fetching in Stage 06 (stable, long-published; verify wording when writing the API style guide in Stage 16): RFC 9110 (HTTP Semantics: status codes, ETag, If-Match, 412, Retry-After); RFC 6585 (428 Precondition Required, 429 Too Many Requests); RFC 7396 (JSON Merge Patch); RFC 8594 (Sunset header); RFC 6749 (OAuth 2.0, client credentials and authorization code grants); RFC 7636 (PKCE).
Findings:
- Problem Details: RFC 9457 defines a JSON object (media type application/problem+json) for machine-readable error details and obsoletes RFC 7807. It is meant to describe the HTTP interface, not to be a debugging dump. Problem types can be API-specific.
- Idempotency-Key: the IETF draft's revision -07 was published 15 October 2025 and the datatracker records it as expired on 18 April 2026. An editor's copy dated June 2026 exists on a mirror, but no RFC has been published. The header name and practice (unique key per operation, server stores the result and replays it, 409 for a concurrent duplicate, an error for a reused key with a different body, 400 when a required key is missing) are widely implemented (the draft lists Stripe, Adyen and others) but must be documented as our own contract, not cited as a standard.
- Deprecation header: published as RFC 9745; used together with the Sunset header (RFC 8594) to announce deprecation and the removal date.
- RateLimit header fields: still an Internet-Draft (revision -11); not a published standard. Retry-After (RFC 9110) with 429 (RFC 6585) is the standard way to tell a client when to retry.
- Standard Webhooks: three headers `webhook-id`, `webhook-timestamp` (Unix seconds) and `webhook-signature` (one or more space-separated signatures, which allows key rotation). The signed content is `id.timestamp.body`, and the exact bytes sent must be the bytes signed. Two schemes: HMAC-SHA256 (symmetric, `v1`) and Ed25519 (asymmetric, `v1a`); the specification recommends preferring asymmetric signatures. Receivers should check the timestamp against a tolerance (no fixed value mandated) and use `webhook-id` for deduplication. It discusses thin vs full payloads (thin is easier to evolve) and recommends retries with exponential backoff over days.
Alternative Approaches: Our own error envelope (no benefit over RFC 9457); idempotency through natural keys only (works only where a source supplies an ID); full-replace PUT with version (clients must send every field — the Unite problem); JSON Patch operations (RFC 6902, more expressive but harder for integrators); vendor-specific webhook signing (every receiver writes custom verification code); static API keys (long-lived, no standard rotation).
Trade-offs: Following published standards and one well-adopted community specification lets integrators reuse libraries; draft-based practices (Idempotency-Key, RateLimit headers) must be pinned in our own documentation so a later RFC does not silently change our behaviour.
Current Recommendation: PADR-013 Stage 06 (RFC 9457 errors with stable codes; Idempotency-Key as our documented contract; JSON Merge Patch with If-Match/412/428; Deprecation and Sunset headers; 429 with Retry-After, RateLimit headers only once published); PADR-043 (Standard Webhooks signing, Ed25519 default, HMAC fallback, rotation by multiple signatures, thin payloads); PADR-044 (OAuth 2.0 client credentials; authorization code with PKCE for third-party apps).
Confidence: High for RFC 9457, RFC 9745 and the draft statuses (official IETF and RFC Editor pages); high for the Standard Webhooks specification content (read directly); medium-high for the established RFCs not re-fetched in this stage.
Open Issues: Whether the identity provider chosen in Stage 13 (Q-037) can act as the OAuth authorization server for service clients and third-party apps; token lifetime and key-retention values (Q-039).
What Could Change: The Idempotency-Key or RateLimit drafts becoming RFCs (adopt their exact semantics in a minor, additive way); a new revision of the Standard Webhooks specification.
Related Architecture Decisions: PADR-013, PADR-022, PADR-043, PADR-044, PADR-004 (deprecation of promoted fields).
Stage 08 note (2026-10-07): the specification's delivery sections (retry schedule, success and failure handling, timeouts, SSRF, replay) were read in Stage 08 and are recorded in R-015; they shape PADR-050.

## R-012 — WhatsApp Business opt-in policy (Meta)

Question: Does WhatsApp require recipient opt-in independently of UAE law?
Date Researched: 2026-10-07 (recorded first in 08 with the owner-reported verbal legal answers; moved here in Stage 06)
Primary Sources: Meta for Developers, "Get opt-in for WhatsApp" (developers.facebook.com, WhatsApp Business Platform documentation).
Findings: recipients must opt in before a business messages them; the opt-in must state that the person is opting in to messages and name the business; opt-in may be collected by website, SMS, phone (IVR) or in person/paper; opt-out requests must be honoured; sustained low quality leads to rate limiting and other enforcement.
Current Recommendation: consent and opt-out recording stay regardless of the verbal legal answer to Q-038 (PADR-035, CR-032). Template categories and the 24-hour service window in Stage 07.
Confidence: High for the policy as documented on that date; platform policies change — re-check in Stage 07.
Related Architecture Decisions: PADR-035, PADR-022, PADR-032.
Stage 07 note (2026-10-07): template categories and the 24-hour customer service window are recorded in R-014. The opt-in evidence for a Meta lead can be captured with a custom disclaimer checkbox on the lead form, whose answers are read through `custom_disclaimer_responses` (R-013). The opt-in policy page itself was not re-fetched in Stage 07; re-check before go-live.

## R-013 — Meta lead ads: webhooks, retrieval and webhook security

Question: What does Meta send for a lead ad submission, how are answers identified, and how are webhooks verified and retried?
Date Researched: 2026-10-07 (Stage 07)
Why It Matters: Meta lead forms are a launch lead source (PADR-037); the inbound pipeline must be isolated per tenant, deduplicated and recoverable (PADR-045).
Primary Sources:
- Meta for Developers, Marketing API, "Retrieving Leads" (developers.facebook.com/documentation/ads-commerce/marketing-api/guides/lead-ads/retrieving).
- Meta for Developers, "Meta Webhooks for Lead Ads for Customer Relationship Management" (developers.facebook.com/documentation/ads-commerce/marketing-api/guides/lead-ads/quickstart/webhooks-integration; updated 8 Dec 2025).
- Meta for Developers, Graph API, "Get started with webhooks" (developers.facebook.com/docs/graph-api/webhooks/getting-started).
Findings:
- Setup: the app subscribes to the Page's `leadgen` field (`/{page-id}/subscribed_apps?subscribed_fields=leadgen`); notifications are sent only if the Page has installed the app and has not disabled the app platform.
- Notification payload (thin): object `page`, entries with `changes[].value` containing `leadgen_id`, `page_id`, `form_id`, `adgroup_id`, `ad_id`, `created_time`. The answers are not in the notification.
- Retrieval: `GET /{leadgen_id}` returns `created_time`, `id`, `ad_id`, `form_id` and `field_data`, a list of `{ name, values[] }`. `name` is the question's field ID, which can be customized when the form is created ("tokenization"); a store-locator question returns the store number. Custom disclaimer checkbox answers are not in `field_data`; they are read through `custom_disclaimer_responses` (`checkbox_key`, `is_checked`).
- Bulk read: leads can be read per form or per ad (`/{form_id}/leads`, `/{ad_id}/leads`) with cursor paging and a `time_created` filter (GREATER_THAN, etc.). Leads without ad IDs come from organic reach (`is_organic`), ad previews, or a reader without advertiser privileges.
- Permissions: reading leads needs `leads_retrieval` plus Page permissions (and `ads_management` for ad-level fields); a long-lived Page access token is recommended for continuous fetching. Business admins can restrict lead access through Leads Access Manager.
- Rate limit for lead retrieval: 200 × 24 × (leads created in the past 90 days) calls per 24 hours per Page.
- Webhook security: endpoint verification by a GET with `hub.mode=subscribe`, `hub.challenge` and `hub.verify_token`; every event notification is signed with SHA-256 using the app secret in the `X-Hub-Signature-256` header (`sha256=…`). Endpoints must use HTTPS with a valid certificate; Meta also offers mTLS (its client certificate CA changed from 31 March 2026).
- Delivery: notifications may be batched (up to 1000 updates; batching not guaranteed). Failed deliveries are retried immediately and then with decreasing frequency for 36 hours, then dropped; receivers must deduplicate. Historical notifications cannot be queried. Real-time pings may be delayed by up to a few minutes.
Alternative Approaches: polling bulk reads only (higher latency, rate-limit cost); third-party lead connectors (another sub-processor holding patient data); webhooks only (leads lost after 36 hours of failure).
Trade-offs: webhook plus reconciliation sweep costs two code paths but gives minute-level latency and no silent loss.
Current Recommendation: PADR-045 (signature check, global routing by `page_id`, per-tenant inbox, 200 then asynchronous fetch, dedupe by `leadgen_id` External Reference, hourly sweep of the last 48 hours by form); PADR-037 Stage 07 (tenant-owned mapping per form keyed by field ID, never by label).
Confidence: High (official Meta documentation, read directly).
Open Issues: whether the first tenant's Page and ad account can grant the CRM's app the needed permissions (Q-043); Meta app review and business verification requirements for `leads_retrieval` (verify in Stage 16).
What Could Change: Graph API version changes (the documentation uses v25.0 at the time); webhook security changes (mTLS CA).
Related Architecture Decisions: PADR-013, PADR-037, PADR-045.

## R-014 — WhatsApp Business Platform (Cloud API): local storage, templates, service window, pricing

Question: Can WhatsApp message data stay in the UAE, and what message rules must the channel adapter follow?
Date Researched: 2026-10-07 (Stage 07)
Why It Matters: WhatsApp is the main patient channel; PADR-024 residency; PADR-035 categories; Q-009 provider choice.
Primary Sources:
- Meta for Developers, WhatsApp Business Platform, "Register a business phone number" (developers.facebook.com/documentation/business-messaging/whatsapp/business-phone-numbers/registration/; updated 26 Jun 2026).
- Meta for Developers, WhatsApp Business Platform, "Local storage" (developers.facebook.com/documentation/business-messaging/whatsapp/local-storage/).
- Meta for Developers, WhatsApp Business Platform, "Template fundamentals" (developers.facebook.com/documentation/business-messaging/whatsapp/templates/overview).
- Meta for Developers, WhatsApp Business Platform, "Pricing" (developers.facebook.com/documentation/business-messaging/whatsapp/pricing).
Additional Sources (provider documentation, secondary): Infobip, 360dialog and Clickatell pages describing local storage (Clickatell lists UAE among regions; 360dialog notes local storage is not supported for coexistence numbers).
Findings:
- Local storage is set per business phone number with the `data_localization_region` parameter at registration; the United Arab Emirates (AE) is a supported value. Once enabled it cannot be changed directly; the number must be deregistered and registered again. Without it, Cloud API's default storage is in the United States.
- With local storage, message content is processed in Meta data centres during a data-in-use period (provider documentation states up to 60 minutes) and is then kept only in the selected country; Meta's documentation states the contact book is hosted in Meta data centres regardless of the local storage setting.
- Templates are the only messages that can be sent outside a customer service window; each template is categorized marketing, utility or authentication; review can take up to 24 hours; templates carry a quality status and can be paused.
- A customer message opens a 24-hour customer service window; non-template messages are allowed (and free) only inside it.
- Pricing has been per message since 1 July 2025: marketing templates are always charged; utility templates delivered inside an open customer service window are free; volume tiers lower utility and authentication rates; the UAE has a higher marketing rate than its region.
- The category is decided by Meta's review, so a template's effective category may differ from what the business intended (Stage 07 Q5 scenario).
Alternative Approaches: direct Cloud API as a Meta Tech Provider (one sub-processor: Meta); a Business Solution Provider on Cloud API (adds the provider as a sub-processor, may store messages itself); keeping the tenant's current provider through Ledsak (no control over storage or webhooks).
Trade-offs: direct Cloud API minimizes sub-processors but requires the platform to meet Meta's partner onboarding; a provider simplifies onboarding and billing but adds a data location to verify.
Current Recommendation: PADR-048 — register tenant numbers with UAE local storage; prefer direct Cloud API (provider only if it meets the PADR-048 criteria); template registry synced with Meta's category and status; effective category = stricter of ours and Meta's; 24-hour window tracked per Conversation.
Confidence: High for local storage parameter and AE support, template categories and window (official Meta pages, read as search excerpts); medium for the data-in-use period (provider documentation); pricing values change often and are not recorded.
Open Issues: whether processing outside the UAE during the data-in-use period and the non-localized contact book are acceptable (legal question 7, Q-001); Meta's API for deleting message content for erasure (Q-009, not verified); template status and category-change webhook field names (verify when building); Tech Provider requirements (Stage 16); whether the first tenant's existing number can be migrated (Q-042).
What Could Change: Meta pricing calendar; supported local storage regions; template category rules.
Related Architecture Decisions: PADR-020, PADR-024, PADR-029, PADR-031, PADR-035, PADR-045, PADR-048.

## R-015 — PostgreSQL row locking for work queues; Standard Webhooks delivery guidance

Question: Can PostgreSQL itself serve as the work queue for all dispatcher-discovered work (Q-013), and what does current guidance say about delivering outbound webhooks reliably?
Date Researched: 2026-10-07 (Stage 08)
Why It Matters: PADR-049 (one work queue in PostgreSQL) and PADR-050 (outbound webhook delivery) rest on these facts; PADR-019's dispatcher grants depend on the privilege rule.
Primary Sources:
- PostgreSQL 18 documentation, "SELECT" — The Locking Clause (postgresql.org/docs/current/sql-select.html; current = PostgreSQL 18.6 at the time; 19 in beta).
- Standard Webhooks specification, version 1.0.0 (github.com/standard-webhooks/standard-webhooks/blob/main/spec/standard-webhooks.md), sections "Deliverability and reliability", "Delivery success and failure", "Request timeouts", "Server side request forgery (SSRF)", "Visibility into failures and manual retries".
Findings (PostgreSQL):
- A locking clause (FOR UPDATE, FOR NO KEY UPDATE, FOR SHARE, FOR KEY SHARE) locks the selected rows against concurrent updates.
- With NOWAIT the statement errors instead of waiting for a locked row; with SKIP LOCKED, rows that cannot be locked immediately are skipped.
- The documentation warns that skipping locked rows gives an inconsistent view of the data, so it is not suitable for general-purpose work, but it can be used to avoid lock contention when several consumers read a queue-like table.
- NOWAIT and SKIP LOCKED apply only to row-level locks; the ROW SHARE table-level lock is still taken normally.
- Using a locking clause requires UPDATE privilege on at least one column of each table locked, in addition to SELECT on the columns used.
- With LIMIT, locking stops once enough rows have been returned; ORDER BY with a locking clause at READ COMMITTED can return rows out of order if they were changed while waiting (not a concern when SKIP LOCKED never waits).
- Locking clauses cannot be used with GROUP BY, HAVING, WINDOW, DISTINCT, UNION, INTERSECT or EXCEPT.
Findings (Standard Webhooks):
- Producers should retry until success or until delivery is judged impossible, on a schedule spanning several days with exponential backoff and random jitter; the example schedule runs from immediate retries to roughly three days in total.
- When delivery keeps failing over a long period, producers should notify the consumer through another channel (for example email) and are recommended to disable the endpoint.
- Success is any 2xx response; everything else, including timeouts and connection resets, is a failure. Suggested handling: 3xx is a failure (update the URL rather than follow redirects); 410 Gone means the receiver no longer wants webhooks, so disable the endpoint; 429, 502 and 504 indicate load, so throttle; a Retry-After header should be taken into account.
- Recommended request timeout: between 15 and 30 seconds.
- Webhook senders are especially exposed to server-side request forgery because customers supply URLs; recommended defence: send through a proxy that filters internal IP addresses and place webhook workers in a subnet that cannot reach internal services.
- Producers should let consumers see failed deliveries with reasons and replay specific deliveries or a time range after an outage.
- The `webhook-id` stays the same across retries (idempotency key); the timestamp is per attempt.
Interpretation for this project (not from the sources): because SKIP LOCKED never waits, many dispatchers can claim from one work table without blocking each other; the row lock lasts only for the short claim transaction, so a lease column plus a fencing attempt number is what protects work after the claim commits. The UPDATE-privilege rule means crm_dispatcher needs UPDATE on the claim columns (PADR-019 Stage 08 refinement). A 25-second response is a success under a 30-second timeout and a failure under a 15-second one, which is why latency must also be watched (Stage 08 Q2).
Alternative Approaches: external broker or managed queue with an outbox relay; LISTEN/NOTIFY alone (not durable); advisory locks for claiming (not researched — not adopted); one table and poller per work kind.
Trade-offs: see PADR-049 and PADR-050.
Current Recommendation: PADR-049 (PostgreSQL work table with SKIP LOCKED claims, leases, fencing, ordering keys, fairness, pools); PADR-050 (15 s timeout, about 3 days of retries with jitter, response-code handling, endpoint health states, SSRF egress filter, replay).
Confidence: High (official PostgreSQL documentation and the specification text, read directly).
Open Issues: Throughput and vacuum behaviour of the work table under the expected load (measure in Stage 13); choice of a maintained PostgreSQL-backed job library, if any, against the PADR-049 rule list (Stage 13/16); behaviour of the chosen connection pooler with the claim transaction (Stage 13, with R-005).
What Could Change: New PostgreSQL releases; a new revision of the Standard Webhooks specification.
Related Architecture Decisions: PADR-005, PADR-019, PADR-022, PADR-043, PADR-049, PADR-050.

## R-016 — Click-to-WhatsApp ad referral data; PostgreSQL recovery information functions

Question: (1) Does the WhatsApp Cloud API tell the business which ad a conversation came from, and what does it carry? (2) Which PostgreSQL functions let a reporting job prove that a read replica has replayed a given change before computing from it?
Date Researched: 2026-10-07 (Stage 10)
Why It Matters: First-touch attribution for WhatsApp leads (PADR-052, carried from Stage 07); correct "data as of" and no stale "fresh" rollups when recomputes read a replica (Stage 10 Q1).
Primary Sources:
- Meta for Developers, WhatsApp Business Platform, "Text messages webhook reference" (developers.facebook.com/documentation/business-messaging/whatsapp/webhooks/reference/messages/text).
- Meta for Developers, Marketing API, "Conversions API for Business Messaging" (developers.facebook.com/docs/marketing-api/conversions-api/business-messaging/).
- PostgreSQL 18 documentation, "9.28. System Administration Functions" — Backup Control Functions and Recovery Information Functions (postgresql.org/docs/current/functions-admin.html; current = PostgreSQL 18.6 at the time; 19 in beta).
Additional Sources (secondary, not relied on for facts): provider documentation (DoubleTick, DM Champ) and an open-source gateway issue showing that some unofficial gateways drop the referral object.
Findings (WhatsApp):
- When a user messages the business from a click-to-WhatsApp ad, the messages webhook includes a `referral` object with the ad or post ID (`source_id`), `source_type` (ad or post), `source_url`, headline, body, media details and `ctwa_clid`.
- `ctwa_clid` is omitted entirely for messages that come from an ad shown in WhatsApp Status.
- Meta describes `ctwa_clid` as a personal identifier, unique per click, and uses it as the key for sending conversion events back through the Conversions API; the business is told to store it with the conversation.
Findings (PostgreSQL):
- `pg_current_wal_lsn()` returns the primary's current write-ahead log write location; these location functions are read-only and need no superuser rights.
- `pg_last_wal_replay_lsn()` returns the last WAL location replayed during recovery; while recovery (streaming replication) is in progress it increases monotonically.
- `pg_last_xact_replay_timestamp()` returns the time at which the commit record of the last replayed transaction was generated on the primary.
- `pg_wal_lsn_diff()` returns the difference in bytes between two locations (usable for lag in bytes).
Interpretation for this project (not from the sources): a recompute item claimed on the primary after the triggering commit can record `pg_current_wal_lsn()` as its target; the worker computes only when the replica's replay location has reached it, and uses the replica's last replayed commit time as "data as of" (PADR-052). A job that simply reads the replica and succeeds is not evidence the replica had the change.
Alternative Approaches: reading the primary for every recompute (correct but moves analytics load onto bookings); a fixed delay before recomputing (still wrong under unusual lag, and slow always); event payloads as the data source (rejected, PADR-034).
Trade-offs: the wait rule adds a few seconds when the replica lags and a re-queue loop; it never silently publishes stale numbers.
Current Recommendation: PADR-052 — store the WhatsApp referral object as first-touch attribution on the Conversation (click ID treated as erasable personal data, never in rollups or logs); wait-for-replica rule with `target_lsn`; "data as of" from `pg_last_xact_replay_timestamp()`.
Confidence: High for the Meta webhook fields and PostgreSQL functions (official documentation read directly; Meta pages read as search excerpts plus the reference page); provider pass-through of the referral object must be verified per provider.
Open Issues: whether the chosen managed PostgreSQL service exposes these functions to the application role on its replicas (Stage 13); whether a provider in between passes the referral object through (Q-009/Q-042); legal basis for sending click IDs back to Meta (Q-001 legal question 7).
What Could Change: Meta webhook versions; new PostgreSQL releases; managed-service restrictions.
Related Architecture Decisions: PADR-012, PADR-034, PADR-048, PADR-052.

## R-017 — Search in PostgreSQL (full-text, trigram, Arabic), and managed search services in UAE regions

Question: (1) What do PostgreSQL's full-text search, pg_trgm and unaccent support today, and what limits matter for Arabic names and Arabic letters? (2) If a separate search engine is ever needed, is a managed one available in a UAE region?
Date Researched: 2026-10-08 (Stage 11)
Why It Matters: PADR-053 (search architecture), PADR-012 search side, Q-014 (Arabic name search), PADR-024 (residency of any search store).
Primary Sources:
- PostgreSQL 18 documentation, "F.35. pg_trgm — support for similarity of text using trigram matching" (postgresql.org/docs/current/pgtrgm.html; current = PostgreSQL 18.6; PostgreSQL 19 Beta 4 released 24 September 2026).
- PostgreSQL 18 documentation, "F.48. unaccent — a text search dictionary which removes diacritics" (postgresql.org/docs/current/unaccent.html).
- PostgreSQL 18 documentation, "12.6. Dictionaries" (postgresql.org/docs/current/textsearch-dictionaries.html).
- PostgreSQL 18 Release Notes, "E.6. Release 18", Migration to Version 18 (postgresql.org/docs/18/release-18.html).
- PostgreSQL 12 documentation, "12.10. psql Support" listing the built-in Snowball dictionaries including `arabic_stem` (postgresql.org/docs/12/textsearch-psql.html; Arabic, Indonesian, Irish, Lithuanian, Nepali and Tamil stemmers were added in PostgreSQL 12 by a sync with the Snowball project).
- AWS General Reference, "Amazon OpenSearch Service endpoints and quotas" (docs.aws.amazon.com/general/latest/gr/opensearch-service.html) — lists Middle East (UAE) me-central-1 for the OpenSearch Service API.
- Microsoft Learn, "Azure AI Search regions list" / "search region support" (learn.microsoft.com/azure/search/search-region-support) — lists UAE North.
Additional Sources (secondary, not relied on for facts): AWS re:Post knowledge-center pages carrying a banner about ongoing service disruptions in the AWS Middle East (UAE) Region (me-central-1), seen 2026-10-08 — not investigated; relevant to the cloud choice and in-country disaster recovery (Q-023, Stage 13).
Findings (PostgreSQL):
- pg_trgm measures similarity by shared three-character groups; it ignores non-word (non-alphanumeric) characters when extracting trigrams, and pads each word with spaces.
- Functions and operators: `similarity`, `word_similarity`, `strict_word_similarity`; operators `%`, `<%`, `<<%` and distance operators `<->`, `<<->`, `<<<->`. Default thresholds: similarity 0.3, word similarity 0.6, strict word similarity 0.5 (settable per session).
- GiST and GIN trigram indexes support the similarity operators and also `LIKE`, `ILIKE`, `~`, `~*` and `=` (equality less efficient than B-tree). Unlike B-tree, the pattern need not be left-anchored. A pattern with no extractable trigrams degenerates to a full-index scan. Ordering by distance ("closest first, LIMIT n") is efficient with GiST but not with GIN. Similarity is case-insensitive in a default build.
- The pg_trgm documentation suggests a separate table of unique words from documents to propose spellings for misspelled search terms — a term dictionary built over free text.
- pg_trgm and unaccent are "trusted" extensions: a non-superuser with CREATE privilege on the database can install them.
- unaccent is a filtering dictionary that removes diacritics; its rules come from a file that must be stored in the server's `$SHAREDIR/tsearch_data/` directory; the bundled `unaccent.rules` covers characters "directly useful for most European languages" (no Arabic rules are mentioned). The `unaccent()` function wraps it for use outside text search. Each rule can be any string substitution.
- Dictionaries: `simple` lowercases and checks stop words; Snowball stemmers reduce word forms per language; synonym and thesaurus dictionaries read files from the same shared-data directory; changing a thesaurus requires reindexing.
- PostgreSQL ships a Snowball `arabic_stem` dictionary and an `arabic` text search configuration (since PostgreSQL 12).
- PostgreSQL 18 changed full-text search to use the cluster's default collation provider (rather than always libc) to read configuration files and dictionaries; clusters whose default provider is ICU or builtin may see changed behaviour in some full-text functions and in pg_trgm, and the release notes recommend reindexing full-text and pg_trgm indexes after pg_upgrade for such clusters.
- PostgreSQL 18 also added `casefold()` for more accurate case-insensitive matching and the builtin `PG_UNICODE_FAST` collation provider.
Findings (managed search services):
- Amazon OpenSearch Service has an API endpoint in Middle East (UAE), me-central-1 (the endpoints table also lists Middle East (Bahrain)). Region availability of OpenSearch Serverless and OpenSearch Ingestion in me-central-1 was not shown in the excerpt read — verify if ever needed.
- Azure AI Search lists UAE North among its regions (with availability zones and semantic ranker shown in current tables).
Interpretation for this project (not from the sources): (1) whether Arabic letters count as "word characters" for pg_trgm and full-text parsing depends on the cluster's locale and collation provider, so it must be proven on the chosen managed service before relying on Arabic-letter search; (2) because rules and synonym files live in the server's shared-data directory, which managed services usually do not let customers write (verify in Stage 13), name variant handling belongs in the application, stored in a normalized column; (3) stemming (english or arabic) is wrong for personal names because it merges different names; the `simple` configuration plus trigram matching fits names; (4) the "unique words" spelling table must not be built over free text that holds sensitive or health content, because suggestions from it would disclose words to viewers without the permission (PADR-053); (5) a managed engine could stay in the UAE, so residency does not block the future migration path.
Alternative Approaches: a search engine from launch; search on a read replica; database dictionaries for variants; language stemming; event-built index (see PADR-053).
Trade-offs: PostgreSQL search keeps one store and one isolation mechanism with no lag; relevance ranking is simpler than a dedicated engine.
Current Recommendation: PADR-053 — PostgreSQL search table on the primary with visibility tiers; application-side name normalization and variant dictionary; trigram plus `simple` full-text; phones by E.164 and last digits; engine only on measured triggers, UAE region only.
Confidence: High for PostgreSQL behaviour (official documentation, version 18.6); medium-high for the managed-service region listings (official pages read as search excerpts); the Arabic word-character behaviour on a specific managed service is unverified (proof needed).
Open Issues: Arabic-letter behaviour of pg_trgm and full-text parsing on the chosen managed PostgreSQL and its collation provider (Stage 13 proof); whether the managed service allows custom text search files (Stage 13); index type and thresholds by measurement (Stage 13); the me-central-1 service disruption banner (Stage 13 with Q-023).
What Could Change: PostgreSQL 19 (in beta) text search or collation changes; managed services adding or removing regions.
Related Architecture Decisions: PADR-012, PADR-020, PADR-024, PADR-036, PADR-053.

## Research Backlog (verify before accepting related ADRs)

- PostgreSQL RLS behaviour: owner bypass, FORCE ROW LEVEL SECURITY, SET LOCAL with connection pooling (done, R-005).
- Salesforce published multitenant architecture (custom fields, index tables) (done, R-008).
- Authentication library / managed identity provider options (Stage 05) (done, R-010; product choice Stage 13, Q-037).
- WhatsApp Business Platform: provider options, template rules, pricing, webhook signatures (Stage 07) (done in part, R-014; provider choice Q-009/Q-042; deletion API and template-status webhooks still to verify).
- DHA health data obligations: hosting, residency, retention (Stage 02/05). Stage 02: federal law reviewed (R-006); DHA-specific rules and legal confirmation still required — now part of the architecture-impacting legal questions (Q-001).
- Managed PostgreSQL PITR capabilities and granularity (Stage 14).
- Queue technology options compatible with transactional outbox (Stage 08/13). Stage 08: decided in principle (PADR-049: PostgreSQL work table, R-015); a maintained PostgreSQL-backed job library, if used, is chosen in Stage 13/16 against the PADR-049 rule list; external brokers stay measurement-triggered.
- Mainstream CRM data models (done, R-004).
- Unite Finance API appointment ID and Patient API after vendor release (Stage 07; Q-015). Stage 07: not yet available to review; carried to the vendor release (owner to share documents).
- WhatsApp click-to-chat ad referral data availability per provider for first-touch attribution (Stage 07). Stage 07: not researched; carried to Stage 10 (attribution) with the provider choice. Stage 10: done for the direct Cloud API (R-016); pass-through by a provider in between still to verify with the provider choice.
- Consent requirements for marketing messages in the UAE (Stage 05/07) — now Q-038 (legal, architecture-impacting).
- Added in Stage 02:
  - Cloud providers with UAE regions: how many in-country regions, managed PostgreSQL availability, backup storage location (Stage 13/14; Q-023).
  - WhatsApp providers' and Meta's data processing locations for UAE senders (Stage 07; Q-009). Stage 07: Cloud API part done (R-014); provider-specific storage depends on the provider chosen.
  - Connection pooler behaviour in transaction mode with SET LOCAL (Stage 13).
  - Managed PostgreSQL restrictions on custom roles, BYPASSRLS, and FORCE ROW LEVEL SECURITY (Stage 13).
  - Health data retention (25 years) versus erasure rights under UAE law (Stage 03/05; Q-025). Stage 03: retention minimum corroborated by several secondary sources (R-006 update); law text and erasure rights still to verify — legal question.
- Added in Stage 03:
  - UAE Personal Data Protection Law (Federal Decree-Law No. 45 of 2021): scope, erasure rights, and interaction with health data under Federal Law No. 2 of 2019; whether a keyed hash in an erasure ledger is permitted (Stage 05; Q-029) — sent to legal; architecture-impacting.
  - Mainstream CRM multi-party deal models (Salesforce opportunity contact roles; HubSpot association labels) from current official documentation, before building the Deal Party seam (PADR-014 amendment A). Stage 06: Deal Parties are Build for launch; verify by Stage 16.
  - WhatsApp provider support for per-contact message deletion and number portability on offboarding (Stage 07; Q-009). Stage 07: still open; verify for the chosen provider (Meta deletion API not verified).
  - Managed PostgreSQL backup retention options (sets the erasure lag, Q-032; Stage 14).
- Added in Stage 04:
  - btree_gin extension availability on the chosen managed PostgreSQL (for tenant_id in GIN indexes) (Stage 13; R-007).
  - Planner statistics for a shared typed value column across tenants and fields; extended statistics (Stage 13; R-007).
  - Meta lead form payloads: how standard and custom questions and their answers are identified (stable IDs vs labels), to design tenant-owned mappings (Stage 07; PADR-037) (done, R-013).
  - Unite VisitType: configured per facility or fixed by Unite (Stage 07; R-001 Stage 04 note). Stage 07: still a vendor question (Q-015 item 10).
  - Legal and authorization basis for an authorized representative of an adult patient (carer, power of attorney) under UAE law (Stage 05; Q-034) — sent to legal.
- Added in Stage 05:
  - OWASP guidance on session management and authorization testing, to shape the Stage 14 security test suite (Stage 14).
  - Passkey (WebAuthn) support and MFA options in the chosen identity product (Stage 13; Q-037).
  - Key-management and secret-store services in the chosen UAE region (Stage 13; PADR-041).
  - Microsoft Entra ID data location for UAE tenants, from Microsoft documentation, if Microsoft is considered (Stage 13; R-010).
  - Whether Unite offers header-based credentials instead of URL query parameters (Stage 07; R-001 Stage 05 note). Stage 07: still a vendor question (Q-015 item 11).
- Added in Stage 06:
  - HTTP API standards (done, R-011): RFC 9457, Idempotency-Key draft status, RFC 9745, RateLimit draft status, Standard Webhooks.
  - Re-read RFC 9110, RFC 6585, RFC 7396, RFC 8594, RFC 6749 and RFC 7636 when writing the API style guide (Stage 16); watch the Idempotency-Key and RateLimit drafts for publication.
  - Whether the chosen identity product can act as the OAuth 2.0 authorization server for service clients and third-party apps, with tenant-bound tokens (Stage 13; Q-037; PADR-044).
  - Integration platforms' expectations for third-party apps (OAuth flows, webhook subscription APIs, polling triggers) for the platforms the owner names in Q-040 (Stage 07). Stage 07: not started — Q-040 unanswered; carried.
  - OWASP API Security guidance (current edition) for the Stage 14 API test suite (Stage 14).
- Added in Stage 07:
  - Meta app review, business verification and Tech Provider onboarding requirements for `leads_retrieval` and WhatsApp Cloud API (Stage 16).
  - WhatsApp Cloud API: message deletion for erasure; template status and category-change webhooks; number migration between providers (Stage 16, with the provider choice).
  - Unite Patient API and Finance API release documents, when the owner supplies them (contract checks before development).
  - Re-check the WhatsApp opt-in policy page before go-live (R-012).
- Added in Stage 08:
  - PostgreSQL row locking for queue tables and the UPDATE-privilege rule (done, R-015).
  - Standard Webhooks delivery guidance: retries, timeouts, response codes, SSRF, replay (done, R-015).
  - Work-table throughput, vacuum and housekeeping behaviour under expected load; dispatcher claim latency (Stage 13, measured).
  - Maintained PostgreSQL-backed job libraries in the chosen stack, checked against the PADR-049 rule list (claims with SKIP LOCKED, leases with fencing, per-tenant fairness, ordering keys, not-before and expiry, pools) (Stage 13/16).
  - Egress filtering options for outbound webhooks in the chosen cloud (proxy or network policy; static egress IPs) (Stage 13; PADR-050).
- Added in Stage 10:
  - WhatsApp click-to-WhatsApp referral object and PostgreSQL recovery information functions (done, R-016).
  - Whether the chosen managed PostgreSQL service lets the application read `pg_last_wal_replay_lsn()` and `pg_last_xact_replay_timestamp()` on read replicas, and its typical replica lag (Stage 13).
  - Rollup table sizes and recompute throughput per tenant under expected load; partitioning of rollup tables by period (Stage 13, measured).
  - Meta Conversions API for business messaging: requirements and data sent, before the send-back seam is built (Stage 16, with legal question 7).
- Added in Stage 11:
  - PostgreSQL full-text search, pg_trgm and unaccent behaviour; managed search services in UAE regions (done, R-017).
  - Proof on the chosen managed PostgreSQL: Arabic letters treated as word characters by pg_trgm and full-text parsing under its collation provider; availability of pg_trgm and unaccent; whether custom text search files can be installed (Stage 13).
  - Trigram index type (GIN vs GiST) and similarity thresholds measured on realistic name data; search p95 latency target (Stage 13).
  - AWS Middle East (UAE) me-central-1 service disruption notice seen on AWS pages (2026-10-08): check status and history when choosing the cloud provider and the in-country disaster-recovery option (Stage 13, Q-023).
  - Unite: whether the documented Appointment API sandbox has the new Finance and Patient API changes; whether `ucss-api.uniteae.care` is production (Q-046); reversals and status-code completeness (Q-015 follow-up).


---

## R-018 — AI model providers in the UAE, data retention, prompt-injection guidance, WhatsApp AI terms, DHA AI policy

Question: (1) Can current AI models run with processing inside the UAE, and what leaves the UAE under each provider's modes? (2) What do providers retain from API use? (3) What is current authoritative guidance on prompt injection? (4) Does WhatsApp allow an AI assistant for a clinic? (5) Does Dubai Health Authority regulate AI used by clinics?

Date Researched: 2026-10-11 and 2026-10-12 (Stage 12)

Why It Matters: PADR-054 (AI architecture); PADR-024 (UAE-only processing); legal questions 7 and 8 (Q-001, Q-047); AI provider choice in Stage 13 (Q-048).

Primary Sources:
- Amazon Bedrock User Guide, "Regional availability by models" (docs.aws.amazon.com/bedrock/latest/userguide/models-region-compatibility.html), read 2026-10-11.
- AWS Machine Learning Blog, "Introducing Amazon Bedrock global cross-Region inference for Anthropic's Claude models in the Middle East Regions (UAE and Bahrain)".
- Microsoft Learn, "Region availability for Foundry Models sold by Azure" (learn.microsoft.com/en-us/azure/foundry/foundry-models/concepts/models-sold-directly-by-azure-region-availability), updated 2026-09-04, read 2026-10-11.
- Anthropic Privacy Center, "How long do you store my organization's data?" (privacy.claude.com/en/articles/7996866).
- OpenAI API documentation, "Your data" (developers.openai.com/api/docs/guides/your-data).
- OWASP GenAI Security Project, "LLM01:2025 Prompt Injection" (genai.owasp.org/llmrisk/llm01-prompt-injection/).
- R-001 (Unite Appointment Integration API v0.0.5: available-slots endpoint).

Additional Sources (not authoritative on their own):
- Microsoft Q&A answers on UAE North inference and on Foundry data retention (learn.microsoft.com/en-us/answers/...).
- Zawya press release, "OpenAI expands inference residency to the United Arab Emirates" (2026); Arabian Business on OpenAI UAE data residency.
- TechCrunch (2025-10-18) and other coverage of the WhatsApp Business Solution terms on AI providers.
- WAM (2021-09-15) and Khaleej Times on the DHA AI policy; International Bar Association article "How is AI in healthcare being regulated in the UAE?".

Findings:
- Amazon Bedrock has three modes:
  - In-Region: requests never leave the chosen Region.
  - Geo: requests stay within a defined geography (US, EU, Japan, Australia or India); no Middle East geography is listed.
  - Global: requests may be routed to any supported commercial Region worldwide.
- Bedrock in me-central-1 (UAE), table read 2026-10-11:
  - Claude Haiku 5.5, Sonnet 5.5 and Opus 5.5 are supported through Global only.
  - Amazon Nova Lite and Nova Pro are listed with In-Region support; Nova 2 Lite is Global only.
  - The Titan text embedding models are not listed for me-central-1.
  - AWS describes Claude availability in the UAE as delivered through global cross-Region inference; logs stay in the source Region, while processing may be elsewhere.
- Microsoft Foundry deployment types:
  - Global: may process in any Azure region where the model is deployed.
  - Data Zone: processes within the US, EU or Asia Pacific zone; no Middle East zone.
  - Standard/Regional: processes in the deployment's region.
  - Data at rest stays in the designated geography (Americas, Europe, Asia Pacific, Middle East and Africa), which is wider than the UAE.
  - The Middle East and Africa tab of the official availability table could not be read; whether current models have Regional deployments in UAE North is unverified.
  - One Microsoft Q&A answer states that models can be provisioned in UAE North while inference is not executed locally; a third-party listing claims UAE North has standard deployments (not authoritative).
- OpenAI:
  - Announced UAE data residency at rest (2025) and UAE inference residency (2026) for eligible API customers, with GPU execution of prompts and responses in the UAE.
  - The help center notes that inference residency does not cover all CPU processing or system data.
  - Eligibility, covered models and whether zero retention or modified abuse monitoring is required are not confirmed.
  - The API keeps abuse-monitoring logs for 30 days by default; zero data retention or modified abuse monitoring is available to approved customers.
- Anthropic API: inputs and outputs are deleted within 30 days unless a zero data retention agreement applies; content flagged by trust and safety may be kept up to 2 years (classification scores up to 7 years). A third-party claim of 7-day retention contradicts the official page; the official page is used.
- Azure abuse monitoring: prompts and completions are retained up to 30 days; customers cannot disable this without approval for modified abuse monitoring. Source: Microsoft Q&A, citing the official abuse-monitoring page, which was not read directly.
- OWASP LLM01:2025:
  - Direct injection comes from user input; indirect injection comes from external content the model reads.
  - It is unclear whether fool-proof prevention exists.
  - Recommended mitigations: constrain model behaviour; validate output formats with deterministic code; filter input and output; enforce privilege control and least privilege, handling functions in code rather than giving them to the model; require human approval for high-risk actions; segregate and identify external content; run adversarial testing.
- WhatsApp: the WhatsApp Business Solution terms, effective 15 January 2026, bar AI providers from distributing general-purpose assistants. A business's own assistant for customer support, bookings and common questions remains allowed (news coverage; the terms text itself was not read).
- Dubai Health Authority: launched a Policy for Use of Artificial Intelligence in Healthcare in 2021. Its scope covers AI solutions used by medical facilities and professionals in its jurisdiction, and it requires compliance with UAE privacy and ethics rules. A legal commentary describes the DHA and Abu Dhabi health-department AI policies as effectively binding, with accountability and transparency requirements. The policy text itself was not read.
- Unite exposes an available-slots endpoint (7-day window), so booking through an assistant can offer real slots (R-001).

Interpretation for this project (not from the sources):
1. A "UAE region" label or endpoint does not mean processing in the UAE; only an in-region deployment type, confirmed in writing per model, does. The gateway must therefore allow-list exact deployments and deny Global, Geo and Data Zone modes by policy.
2. On the data read, current frontier models on Bedrock are not usable for patient data in the UAE.
3. Retention copies (abuse monitoring) are part of the footprint and must be zero or stored in the UAE.
4. Prompt injection must be contained by capability limits, not by instructions.
5. A clinic's booking and FAQ assistant fits WhatsApp's allowed use if it stays within business tasks.
6. The DHA policy may apply to a patient-facing assistant, which is legal question 8.

Alternative Approaches: self-hosted open-weight models on GPUs in the UAE region; staying draft-only (option B); no AI at launch.

Trade-offs: see PADR-054.

Current Recommendation: PADR-054. UAE-only gateway with an allow-list and daily contract check. Provider chosen in Stage 13 against written in-region confirmation, retention terms, quality, latency and cost. Bounded autonomy with propose → validate → confirm → execute, output validation and hand-off.

Confidence:
- High: Bedrock modes and the me-central-1 table (official, read 2026-10-11); Azure deployment-type definitions; Anthropic retention (official); OWASP LLM01.
- Medium: OpenAI UAE inference residency (press release and help article; eligibility unknown); Azure abuse monitoring (Microsoft Q&A); WhatsApp terms (news coverage).
- Low to medium: Azure UAE North regional availability (unverified); DHA policy content (news and legal commentary only).

Open Issues:
- Written vendor confirmation per model and deployment type, including abuse-monitoring storage location (Q-048, Stage 13).
- GPU instance availability in the UAE regions for self-hosting (Stage 13).
- The WhatsApp terms text (Stage 16, Meta onboarding).
- The DHA AI policy text and its applicability (legal question 8, Q-047).
- Quality on mixed Arabic and English patient messages (evaluation in the AI proof).

What Could Change: vendors adding in-region availability in the UAE for current models; Meta's terms; new DHA or federal AI rules; OWASP list revisions.

Related Architecture Decisions: PADR-020, PADR-022, PADR-024, PADR-040, PADR-047, PADR-048, PADR-049, PADR-051, PADR-053, PADR-054.

---

## R-019 — UAE cloud options and the AWS Middle East disruption (2026)

Question: Which clouds can host every store and process of patient data inside the UAE with an in-country recovery site, and what is the state of AWS me-central-1 after the notice seen on 2026-10-08?

Date Researched: 2026-10-12 (Stage 13)

Why It Matters: PADR-024 (UAE footprint), Q-023 (second in-country region), PADR-011 (region-failure RTO), PADR-055.

Primary Sources:
- AWS Health Dashboard, public current events (health.aws.amazon.com/public/currentevents), read 2026-10-12.
- AWS documentation: Regions and Availability Zones (docs.aws.amazon.com/global-infrastructure/latest/regions/aws-regions.html); service endpoint pages for me-central-1.
- Google Cloud locations (docs.cloud.google.com/infrastructure-manager/docs/locations, updated 2026-10-07).
- Microsoft Learn: Azure regions list (updated 2026-09-23); region access request process; Azure Database for PostgreSQL overview (updated 2026-01-09).
- Oracle Cloud Infrastructure regions (docs.oracle.com, updated 2026-06-22).

Additional Sources (secondary): Khaleej Times, InfoQ (2026-09), Computing, The Register (2026-03-02), DatacenterDynamics (2026-08-27), TechPolicy.press (2026-03-12), Cybernews (2026-04-09).

Findings:
- AWS me-central-1 (UAE, 3 AZs, opt-in) — public event opened 2026-03-01 and still open:
  - 1 March: objects struck the mec1-az2 data centre (fire, power cut); mec1-az3 then lost power; AWS later stated two UAE facilities were struck in drone attacks.
  - 30 April: the Region is "currently unable to reliably support customer applications"; recovery expected to take several months; billing operations suspended.
  - 15 September (latest update): AWS cannot restore access to resources and data hosted exclusively in mec1-az2; migration help to other Regions offered; an update promised "in the coming months". AWS's earlier advice was to recover in other Regions, ideally in Europe.
  - me-south-1 (Bahrain, outside the UAE) was also hit; data held only there cannot be restored; next update early 2027.
  - AWS has no second Region in the UAE.
- Google Cloud: Middle East regions are Doha (me-central1), Dammam (me-central2) and Tel Aviv (me-west1); no UAE region found.
- Microsoft Azure: UAE North (Dubai, 3 AZs, open to all customers); UAE Central (Abu Dhabi, restricted — "specific customer scenarios, such as disaster recovery within a specific geographic area"; no AZs; paired with UAE North; access through a support request). No credible report of a damaged Microsoft UAE data centre (Microsoft denied hits, March 2026; one unspecified report of damage "in the area" is unverified); the IRGC named Microsoft a target (31 March / 1 April 2026).
- Oracle: UAE East (Dubai) and UAE Central (Abu Dhabi), both public, one availability domain each; OCI Database with PostgreSQL in the UAE unverified; a Dubai Oracle site was reported "impacted by shrapnel" (DCD).
- Other UAE options (Core42 sovereign cloud on Azure, Khazna data centres, e& OneCloud on Oracle Alloy, du/Microsoft) exist; none researched for managed PostgreSQL.

Alternative Approaches: Azure UAE North + UAE Central; Oracle UAE (single-AD regions); AWS me-central-1 after recovery plus a second provider for in-country recovery; hosting outside the UAE (legal question).

Trade-offs: Azure gives two UAE regions on one provider but the recovery region is restricted and single-zone; Oracle has two public regions but single-AD each and unverified managed PostgreSQL; AWS UAE is not usable now.

Current Recommendation: PADR-055 Target B (Azure UAE North + UAE Central) if production must be in the UAE; AWS me-central-1 not a target while AWS's statement stands.

Confidence: High for the AWS event (AWS's own updates, matched by press), Google and Azure region facts; medium for the absence of Azure damage.

Open Issues: Azure UAE Central access approval; physical risk to all UAE sites; AWS restoration timeline.

What Could Change: AWS restores me-central-1 or opens a second UAE Region; Google opens a UAE region; Azure opens UAE Central to all.

Related Architecture Decisions: PADR-011, PADR-024, PADR-055.

## R-020 — Azure UAE: PostgreSQL Flexible Server, platform services, AI and prices

Question: What do Azure's UAE regions offer for the PADR-055 Target B design, and what does it cost?

Date Researched: 2026-10-12 (Stage 13)

Primary Sources: Microsoft Learn — PostgreSQL Flexible Server supported versions (2026-08-26), access control (2026-07-14), extensions (2026-07-10, 2026-08-12), high availability (2026-07-22), read replicas and promotion (2026-07-16), backup and restore (2026-07-05), data encryption (2026-07-16, 2026-09-19), PgBouncer (2026-10-03), limits (2026-07-10), maintenance (2026-07-08); Container Apps; Key Vault and Managed HSM (2026-09-10); immutable Blob storage (2026-08-25); Application Insights data retention and privacy (2026-10-09); Front Door edge locations, routing and FAQ; Entra data residency and EU data storage (2026-04-27); Communication Services privacy (2026-09-23); Azure Policy for Foundry deployments; Foundry deployment types and region availability (2026-09-04); provisioned throughput sizing (2026-09-24); Foundry data privacy and abuse monitoring (2026-05-19); MicrosoftDocs model-matrix files (deployments-provisioned.md, 2026-09-03); Azure Retail Prices API (prices.azure.com, read 2026-10-12).

Additional Sources (secondary): Microsoft Q&A answers; HELM Arabic (Stanford CRFM, Dec 2025, erratum Jun 2026); WhatsApp reseller rate pages (Sleekflow, whautomate, Zernio, Gallabox).

Findings — PostgreSQL Flexible Server:
- Versions 14–18 (18.6); PostgreSQL 18 standard support to 14 Nov 2030.
- No customer superuser; the server admin is CREATEROLE and a member of `azure_pg_admin`, which can manage roles and reach objects owned by any non-restricted role; from PostgreSQL 16 the admin can create BYPASSRLS roles. FORCE RLS: no Azure-specific caveat documented.
- Extensions through the `azure.extensions` allow-list: pg_trgm 1.6, unaccent 1.1, btree_gin 1.3, vector 0.8.2, pg_stat_statements, pg_cron. Custom text-search files cannot be installed (no host access; no explicit Microsoft statement).
- Default locale reported as libc en_US.utf8 (medium confidence); ICU or builtin as database default provider undocumented.
- HA: zone-redundant (UAE North) or same-zone (UAE Central only); synchronous standby; failover 60–120 s with no data loss; standby not readable.
- Read replicas: up to 5, asynchronous, any region; cross-region recovery point typically up to 5 minutes; promotion "to primary" or "to independent"; after promotion HA, PgBouncer, geo-backup and Entra settings must be reconfigured; replicas have no HA or backups.
- Backups: 7–35 days point-in-time restore in the same region; geo-redundant backup only at server creation, to the paired region (UAE Central); geo-restore up to 1 hour of data loss, latest copy only.
- Customer-managed keys: chosen at creation; key store in the same region; geo-backup needs a second key store in UAE Central; an unreachable key makes the server inaccessible within about 60 minutes.
- Built-in PgBouncer: General Purpose and Memory Optimized tiers; transaction mode; single-threaded on the primary; SET LOCAL inside an explicit transaction is safe; LISTEN is not.
- Default max_connections: D2 859, D4 1,718.
Findings — platform:
- Available in UAE North (docs or price meters): Container Apps, AKS, Key Vault and Managed HSM, immutable Blob storage, GRS to UAE Central, Log Analytics, Application Gateway WAF v2, Azure Firewall, DDoS Protection, Backup, Site Recovery, Redis.
- Application Insights: data stored in the chosen region only through regional ingestion endpoints; availability tests run from global points of presence; Microsoft usage data goes to West Europe or West US.
- Front Door is global; it cannot force a point of presence; TLS terminates at the nearest edge (a Dubai POP exists).
- Entra External ID: UAE tenants are mapped to Europe; Go-Local covers only Australia and Japan; Azure AD B2C closed to new customers from 1 May 2025.
- Communication Services Email: UAE is a data location, but data "may transit or be processed in other geographies".
- Azure AI Search in UAE North: high demand prevents creating new services (2026-10-01).
- Azure Policy: built-in "Allowed locations"; no built-in for AI deployment types; custom policy on `Microsoft.CognitiveServices/accounts/deployments/sku.name`.
Findings — AI in the UAE on Azure:
- Regional Provisioned in UAE North: gpt-4.1, gpt-4o, gpt-5-mini, gpt-5.1, o1, o3-mini, o4-mini. Data Zone not available for the Middle East. Regional Standard: only embeddings and Whisper in the latest readable matrix; a gpt-4o regional price meter exists (deployability unverified). No Azure OpenAI in UAE Central.
- PTU minimums: gpt-5-mini 25, gpt-4.1 / gpt-4o / gpt-5.1 50; Regional PTU in UAE North $2.36 per PTU-hour, $338 per PTU-month reserved; gpt-5-mini floor ≈ $8,450 a month reserved.
- Abuse-monitoring data stored in the deployment's geography; retention period and reviewer location for the UAE not stated; modified abuse monitoring by application.
- Foundry managed compute launches with Global scope (not UAE-only). GPU VMs in UAE North include NC40ads_H100_v5 ($9.98/h), NV A10 v5 (from $0.649/h), NC RTX PRO 6000 v6 ($1.617/h).
- Arabic: HELM Arabic places Qwen3-235B as the best open model; Arabic-specific open models trail; no independent result for gpt-5-mini.
Findings — prices, UAE North (USD, Retail Prices API, 2026-10-12): PostgreSQL D2ds_v5 $0.217/h, D4ds_v5 $0.434/h, B2ms $0.158/h, storage $0.138/GB-month, backup LRS $0.105/GB-month, HA doubles compute; Container Apps consumption $0.000024 per vCPU-second active and $0.000003 per GiB-second (free monthly grants); Application Gateway WAF v2 $0.475/h + $0.019/CU-h; NAT $0.045/h + $0.045/GB; Blob Hot LRS $0.0203, GRS $0.0406/GB-month; Log Analytics $3.29/GB after 5 GB; Key Vault $0.0396 per 10,000 operations; egress $0.181/GB after 100 GB. UAE North is about 18–22% above US East for PostgreSQL, 32% for Application Gateway and Key Vault, 43% for Log Analytics.
Findings — WhatsApp (UAE, per message, reseller-reported, Meta's table unreadable): marketing $0.0576, utility $0.0157, authentication $0.0157; Meta confirms per-message pricing since 1 July 2025, free non-template replies and utility templates inside an open service window, rate cards effective 1 July 2026, AED billing from 1 April 2026. A reseller claim that service messages are charged from 1 October 2026 is unverified.

Current Recommendation: PADR-055 Target B and PADR-056 (Azure branch).

Confidence: High for Microsoft Learn facts and API prices; medium for service availability inferred from price meters and the default locale; low for Azure Regional Standard in UAE North.

Open Issues: UAE Central access; Arabic word characters under the default locale; replay functions for the application role on replicas; Regional Standard AI deployability; WhatsApp rates from Meta's own card.

What Could Change: New model deployments in UAE North; UAE Central opened; price changes.

Related Architecture Decisions: PADR-003, PADR-039, PADR-041, PADR-052, PADR-053, PADR-054, PADR-055, PADR-056.

## R-021 — AWS India (Mumbai and Hyderabad): services, Bedrock India and prices

Question: Can AWS ap-south-1 with ap-south-2 run PADR-055 Target A with every byte in India, and what are the AI options and costs?

Date Researched: 2026-10-12 (Stage 13)

Primary Sources: AWS Availability Zones; Health Dashboard current events and RSS feeds; service endpoint pages for RDS, ECS/Fargate, ELB, WAF, KMS, Secrets Manager, S3, CloudWatch Logs, ECR, AWS Backup, Cognito, SES, Lambda, EventBridge Scheduler, End User Messaging; RDS cross-Region read replicas and automated backup replication (Region table); RDS Proxy pinning; RDS for PostgreSQL 18 announcement (2025-11-14) and versions; AWS Backup feature availability; Cognito email and SMS settings, feature plans, quotas, pre token generation; Bedrock Regional availability, model cards (Claude Haiku 4.5, Sonnet 5, Opus 5, 5.5 family; OpenAI GPT-5.6 Terra and Luna; gpt-oss; DeepSeek V3.2; Mistral Large 3; Qwen3; Nova; Titan and Cohere embeddings), geographic and global cross-Region inference pages, abuse detection; AWS blogs on India geographic inference (2026-09-29) and securing cross-Region inference (2026-01-13); EC2 instance types by Region; AWS JSON price files (ELB, NAT, Secrets Manager, ECR, published 2026-09/10).

Additional Sources (secondary): Sparecores, cloudprice.net, Bytebase (RDS prices); Cloud Mercato (GPU price); Hugging Face mirror of the AWS Price List (KMS, Cognito); infraspec.dev (Fargate, 2024, low confidence).

Findings — services:
- Both Regions have 3 AZs; ap-south-2 is an opt-in Region. No 2026 Health Dashboard event for either Region (one one-hour Direct Connect packet-loss item in ap-south-1 on 31 July 2026).
- Available in both: RDS for PostgreSQL (18 GA since November 2025), Multi-AZ DB clusters, RDS Proxy, Aurora PostgreSQL, Fargate, ALB, WAF, KMS (multi-Region keys), Secrets Manager (replication), S3, CloudWatch Logs, ECR (replication; both accounts opted in), AWS Backup (cross-Region copy, except Multi-AZ DB clusters; copied continuous backups become snapshots), Cognito, SES API (SMTP not in Hyderabad), Lambda, EventBridge Scheduler.
- RDS automated backup replication: Mumbai's destinations include Hyderabad (Hyderabad's only destination is Mumbai); supported for Multi-AZ DB instances, not Multi-AZ DB clusters. Cross-Region read replicas for PostgreSQL 10–18; promotion is manual and yields a single-AZ instance.
- RDS quotas in ap-south-1 are lower by default (20 DB instances, 20 parameter groups).
- RDS Proxy pins PostgreSQL sessions on SET and set_config; the SET LOCAL exemption is documented only for MySQL.
- Cognito: Mumbai pools can use SES in Mumbai; Hyderabad pools only Mumbai or Singapore; SMS to UAE needs sender ID registration and new UAE sender ID registrations are paused. (Not used: Keycloak chosen, PADR-055.)
Findings — Bedrock in India:
- India geographic profiles `in.` route only between ap-south-1 and ap-south-2: Claude Opus 5, Sonnet 5, Haiku 4.5 (announced 2026-09-29), OpenAI GPT-5.6 Terra and Luna (2026-08-18).
- In-Region in ap-south-1: gpt-oss-120b / 20b, DeepSeek V3.2, Mistral Large (2402) and Mistral Large 3, Qwen3 235B A22B and Qwen3 Next 80B, Titan Text Embeddings V2 (also in ap-south-2), Titan Multimodal Embeddings, Cohere Embed Multilingual v3.
- Global only from India: Claude Haiku / Sonnet / Opus 5.5, Nova 2 Lite, Cohere Embed v4. Nova Micro / Lite / Pro use `apac.` (routes to other countries).
- No in-Region text-generation model found in ap-south-2.
- Claude Haiku 4.5: end of life "no sooner than 16 October 2026".
- Policy: AWS-documented SCP denies Bedrock where `aws:RequestedRegion` = `unspecified` and the profile is `global.*`; the geographic pattern can be adapted to allow only `in.*` (adaptation untested).
- Retention: Bedrock stores no inputs or outputs by default; OpenAI GPT-5.x flagged traffic up to 30 days; Claude Fable 5 / 5.1 all traffic up to 30 days; retained data stays in the processing Region.
- Prices in ap-south-1 (per 1M tokens, input / output): DeepSeek V3.2 $0.74 / $2.22; Mistral Large 3 $0.59 / $1.76; Qwen3 Next 80B $0.18 / $1.41; GPT-5.6 Luna $0.22 / $1.32 and Terra $2.20 / $13.20 (model-card tables, India not confirmed); Claude through `in.` about 10% above global list (unverified).
- GPUs: ap-south-1 offers G4dn to P6-B200 and Inf2 / Trn1; g5.xlarge ≈ $1.21/h (third party).
- OpenAI API: India is storage-only residency (no regional processing). Azure OpenAI lists no Indian regions for Regional Standard.
Findings — prices, ap-south-1 (USD): RDS db.t4g.medium $0.084 / $0.167 per hour (Single-AZ / Multi-AZ), db.m7g.large $0.240 / $0.479, db.m7g.xlarge $0.479 / $0.958 (db.m7g.large Multi-AZ in us-east-1 $0.337); ap-south-2 db.m7g.large $0.2396 Single-AZ; ALB $0.0239/h + $0.008/LCU-h; NAT $0.056/h + $0.056/GB; public IPv4 $0.005/h; KMS $1 per key-month; Secrets Manager $0.40 per secret-month; ECR $0.10/GB-month; Cognito M2M $0.00225 per token request; S3 Standard about $0.025/GB-month (secondary); internet egress $0.1093/GB (first 10 TB); Fargate x86 about $0.04256 per vCPU-hour and $0.004655 per GB-hour (2024 source, low confidence). Unverified for Mumbai: RDS gp3 and backup storage, Fargate ARM, CloudWatch Logs, inter-Region transfer, WAF.

Current Recommendation: PADR-055 Target A for development and test now and as a production candidate; PADR-056 (AWS branch).

Confidence: High for official AWS pages; medium for third-party prices; low for the Fargate source.

Open Issues: Unverified unit prices (check in the AWS Pricing Calculator); the `in.*`-only SCP test; Haiku 4.5 end of life; Arabic quality of in-India models.

What Could Change: New `in.` profiles or in-Region models; price changes.

Related Architecture Decisions: PADR-003, PADR-049, PADR-052, PADR-054, PADR-055, PADR-056.

## R-022 — Hosting UAE clinics' patient data outside the UAE: UAE health-data law, DHA policies, UAE PDPL, India DPDP (lawyer briefing)

Question: Which rules would apply if a Dubai clinic's CRM data were stored and processed in India? (Research to brief the lawyer; not legal advice.)

Date Researched: 2026-10-12 (Stage 13)

Primary Sources:
- Federal Law No. 2 of 2019 (uaelegislation.gov.ae/en/legislations/1209; elaws.moj.gov.ae; ehs.gov.ae).
- Federal Decree-Law No. 45 of 2021 on Personal Data Protection (uaelegislation.gov.ae/en/legislations/1972).
- DHA, Health Data Protection and Confidentiality Policy (in force 10 October 2022).
- DHA, Health Information Assets Management Policy, DHA/HISHD/PP-12 (in force 26 March 2023).
- DHA, Health Data Classification Policy (2021).
- DHA, NABIDH Information Security Standards (2020; cloud section not retrieved).

Additional Sources (secondary): Al Tamimi; CMS; Hogan Lovells; Simmons & Simmons; Latham & Watkins; Taylor Wessing; Kayrouz & Associates (Feb 2026); Chambers Data Protection 2026 (UAE); itsecnow; trade.gov; SCC Online, Taxmann, AZB & Partners and Hunton on India's DPDP Act and Rules.

Findings (primary):
- Federal Law No. 2 of 2019: Article 1 defines health information as information processed and attributed to the health sector, whether related to health or insurance facilities or to health-service beneficiaries; it applies to ICT use in the health fields across the State including free zones (Article 2); Article 13 forbids storing, processing, generating or transferring health data and information related to health services provided in the State outside the State, except as set by a health-authority decision; Article 24 sets fines of AED 500,000–700,000 for breaching Article 13; Article 20 sets retention of at least 25 years.
- DHA Health Data Protection and Confidentiality Policy: protected health information is defined by 18 identifiers including name, telephone number and all elements of dates related to an individual; it should not be transferred outside the UAE unless DHA approves an exemption; marketing is a secondary use needing written consent.
- DHA Health Information Assets Management Policy: applies to all information systems purchased, developed, managed or used by DHA-jurisdiction entities for healthcare services, including vendors; §4.5.3 requires cloud solutions to prevent storing health information outside the UAE, including for the provider's backup or disaster recovery.
- DHA Health Data Classification Policy: all information servers must be in a secure data centre within the UAE.
- UAE PDPL: does not apply to personal health data that has its own legislation (Article 2(2)(e)); health data is sensitive personal data; cross-border transfers under Article 22 (countries with data-protection legislation or agreements, in cases approved by the Data Office) or Article 23 exceptions (contract binding the recipient to equivalent protection, explicit consent, and others). Executive Regulations reported as not issued (secondary, unverified on the portal).
Findings (secondary):
- Commentators read "health information" broadly (patient names and dates of birth; cloud and IT suppliers affected); no ruling or commentary addresses scheduling or CRM data specifically.
- Ministerial Resolution No. 51 of 2021 lists about ten exceptions (treatment abroad, research, insurance, telehealth, patient request and others); none expressly covers general cloud hosting (CMS).
- India: DPDP Rules notified 13 November 2025; most of the Act (sections 3–17) takes effect 13 May 2027. Section 17(1)(d) exempts processing in India of personal data of people outside India under a contract with a person outside India from most of the Act (accountability and security safeguards still apply). Until May 2027 the IT Act section 43A and 2011 rules apply.

Interpretation for this project (not from the sources; not legal advice):
- A CRM holding a Dubai clinic's patient names, phone numbers and appointment dates appears to fall within DHA's protected-health-information definition, and DHA's hosting rules bind the clinic's choice of vendor. The lawyer's verbal view (CRM data is not health data) must be tested against these three DHA policies in writing.
- If the CRM data were not health data, the PDPL transfer rules would apply instead, without Executive Regulations to rely on.
- India's side appears manageable under the section 17(1)(d) exemption (to be confirmed by Indian counsel).

Current Recommendation: PADR-055 B — production country chosen only after the written legal answer to questions 1 and 9 (Q-001, Q-050); development and test with synthetic data only.

Confidence: High that the DHA documents say what is quoted (primary PDFs); medium for secondary commentary; legal conclusions are for the lawyer.

Open Issues: Whether the DHA policies apply to the CRM (lawyer); whether a DHA exemption is possible; PDPL basis if not health data; Indian counsel on DPDP.

What Could Change: A newer DHA policy version; PDPL Executive Regulations; a DHA exemption; Indian rules.

Related Architecture Decisions: PADR-023, PADR-024, PADR-029, PADR-055.

## Research backlog additions (Stage 13)

- Done: R-019, R-020, R-021, R-022.
- Fill the unverified unit prices in the AWS Pricing Calculator (Mumbai: RDS gp3 and backup storage, Fargate ARM, CloudWatch Logs, inter-Region transfer, WAF) and download Meta's WhatsApp rate card for the UAE (Stage 16 budget).
- Test the `in.*`-only Bedrock SCP and the Azure deployment-type policy in the AI proof (Stage 14).
- Proofs on the chosen managed PostgreSQL (roles, FORCE RLS, Arabic word characters, replay functions, SET LOCAL through pooling) (Stage 14).
- Indian counsel on DPDP section 17(1)(d) if Target A is chosen for production.
- Microsoft written answer on Regional Standard AI deployability in UAE North (Q-048) if Target B is chosen.

## R-023 — Where AI providers actually process data (checked 2026-10-12 and 2026-10-13)

Purpose: PADR-054 B and PADR-056 need the processing location, not the label. Pages read with WebFetch; items marked "not read" could not be read.

- OpenAI (data controls): data residency regions list India for STORAGE only (no regional processing for India). UAE: storage and in-region processing for gpt-5.6-luna, gpt-5.5, gpt-5.2 (Responses and Chat Completions) and text-embedding-3-large, through a regional project on `ae.api.openai.com`. Requires OpenAI approval plus Modified Abuse Monitoring or Zero Data Retention. Models released from 5 March 2026 carry a 10% uplift. Owner decision 2026-10-13: this replaces Azure OpenAI Regional Provisioned for Target B.
- Anthropic API (data residency): the `inference_geo` setting accepts only "us" or "global". No India or UAE processing option on the first-party API. In AWS Bedrock, Claude 5.5 is offered Global only from India, so it cannot be used under the `in.` profile.
- Gemini API (terms): for paid-tier use, prompts and responses may be logged and cached in any country. Not usable for patient-linked text under PADR-024.
- Vertex AI (data residency): the global endpoint carries no residency guarantee. The table for Mumbai models could not be read; a regional endpoint would need written confirmation per model.
- TypeSafe Jev: US West Coast, single region; secondary sources only (not read from TypeSafe itself). Not usable for patient-linked text under PADR-024.
- Cost note (mentor estimate, assumed token sizes, recompute in the AI proof): pay-per-use inference for appointment-support traffic is a few dollars per clinic per month; reserved regional capacity on Azure starts at about $8,450 a month.
- Consequence: the owner's idea of using Jev, a Gemini key, an OpenAI key or an Anthropic key for patient text is not allowed under PADR-024 unless the provider's processing location is confirmed in writing inside the production country. They remain usable for non-patient work (internal tooling, synthetic data).

## R-024 — AWS backup, recovery, region-guard and observability facts (checked 2026-10-13 against AWS documentation)

- RDS point-in-time recovery: transaction logs are uploaded to S3 every five minutes; a restore creates a NEW DB instance within the retention period.
- RDS cross-Region automated backup replication: copies snapshots and transaction logs as soon as they are ready; not supported for Multi-AZ DB clusters (use a Multi-AZ DB instance); the lag until a point is restorable in the destination is not documented, so it is measured in the drill.
- AWS Backup: supports RDS DB instances (single-AZ and Multi-AZ) for cross-Region and cross-account copy, and continuous backup / PITR. A copy of a continuous backup becomes a snapshot with no PITR. The logically air-gapped vault feature table does NOT list RDS DB instances, so it is not used (correction of an earlier mentor proposal).
- Vault Lock: governance mode can be removed by a privileged user; compliance mode is immutable after a cooling-off period of at least 3 days; minimum and maximum retention are enforced on backup and copy jobs; AWS deletes vault contents if the account is closed. The page does not say whether the lock applies to recovery points copied in from another account (to test).
- AWS Fault Injection Service is available in ap-south-1 but not in ap-south-2.
- Amazon Managed Service for Prometheus is available in both ap-south-1 and ap-south-2. Sentry SaaS stores data only in the US or the EU.
- Bedrock cross-Region inference: system-defined inference profiles `in.*` (India geography: Mumbai and Hyderabad) and `global.*`. AWS documents an SCP deny that blocks Global inference using `aws:RequestedRegion` = `unspecified` together with `bedrock:InferenceProfileArn` matching `global.*`; `unspecified` must not be placed in a Region-deny allow list. The IAM allow-list needs the profile ARN plus the foundation-model ARNs of the source and destination Regions, scoped with `bedrock:InferenceProfileArn`. CloudTrail `additionalEventData.inferenceRegion` shows where a call was processed. AWS's Region-deny SCP example uses NotAction for global services, `StringNotEquals aws:RequestedRegion` and `ArnNotLike aws:PrincipalARN` for a break-glass role.
- The guard built from these facts: `claude/12_CRM_AI_REGION_GUARD.md`. Tested offline only; not run in AWS.
- Unverified: CloudWatch, Prometheus and AWS Backup unit costs. The estimates in PADR-059 F ($30–60 a month for one clinic; $150–400 at 50 tenants) are mentor estimates to be run in the AWS Pricing Calculator.

## Research backlog additions (Stage 14)

- Done: R-023, R-024.
- Run `guard_check.py` and the policy tests in an AWS non-production account; record the model families actually offered under `in.` (Stage 16).
- Test AWS Backup with the RDS PostgreSQL 18 instance; Vault Lock on recovery points copied in from another account; measure the replicated-copy lag and PITR restore time (first drills).
- Confirm replicated backups expire at 35 days.
- Price CloudWatch logs and metrics, AWS Backup storage and cross-Region transfer in the AWS Pricing Calculator.
- Written confirmation from OpenAI of UAE processing eligibility if Target B is chosen (Q-048).
- Indian counsel on DPDP 17(1)(d) if Target A is chosen (carried).
