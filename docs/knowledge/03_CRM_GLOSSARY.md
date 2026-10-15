# CRM Glossary

This glossary defines the terminology used throughout the project.

Tenant:
A customer organization using the SaaS platform.

User:
One global person account (identity). A user belongs to tenants only through Memberships (PADR-010). (Corrected in Stage 03; previously "A human account belonging to a tenant", which contradicted PADR-010.)

Team:
A group of users within a tenant.

Role:
A collection of permissions. (Stage 05: composed by the tenant from platform- and vertical-defined permissions; it carries no Location — the scope sits on the Role Assignment, PADR-040.)

Permission:
An authorization rule controlling an allowed action. (Stage 05: always defined in platform or vertical code; tenants never create permissions, PADR-040.)

Contact:
A person represented in the CRM.

Lead:
A display label or view for open Inquiries. Not a core entity (Stage 01, PADR-014).

Company:
An organization represented in the CRM.

Opportunity / Deal:
A priced proposal (e.g. a treatment plan presented to a patient), created when a priced proposal exists and closing won or lost. Holds expected value; realized revenue comes from the system of record.

Pipeline:
A configurable business process containing stages.

Stage:
A step within a pipeline.

Activity:
A recorded business interaction or action.

Event:
A record representing something that happened in the system. (Stage 08: see "Business Event" — internal, written to the outbox with the change, thin, consumed idempotently; not the same as a change-feed entry.)

Command:
An instruction requesting that the system perform an action. (Stage 08: a synchronous call to the owning module's interface when the caller needs an answer now, PADR-016 Stage 08 note.)

Webhook:
An HTTP-based mechanism for receiving or sending event notifications. (Stage 06: outbound webhooks are signed and thin, see "Outbound Webhook".) (Stage 07: inbound webhooks from vendors, see "Inbound Webhook".)

Integration:
A connection between the CRM and an external system.

Workflow:
A configurable sequence of business rules or actions.

Automation:
An action executed automatically when defined conditions occur.

Custom Field:
A field defined by one tenant on an entity that accepts custom fields, for that tenant's own need, from which the platform computes nothing (PADR-026 mechanism D). It is the last option after the placement checks (PADR-017). (Corrected in Stage 04; previously "A tenant-configurable field that is not part of the fixed core schema", which was broader than PADR-026.)

Metadata:
Data describing how another part of the system behaves or is structured.

Multi-Tenancy:
A SaaS architecture in which multiple customer organizations use the same platform while their data and access remain isolated.

RBAC:
Role-Based Access Control.

ABAC:
Attribute-Based Access Control.

Idempotency:
The ability to safely process the same operation more than once without producing an unintended duplicate effect.

Eventual Consistency:
A model where related systems or projections may become consistent after some delay rather than immediately.

Bounded Context:
A defined domain boundary within which a particular model and set of business rules apply.

Configuration:
Tenant-controlled or platform-controlled settings that influence system behavior without requiring code changes.

Vertical Module:
A domain-specific capability added for a particular industry without changing the generic CRM core.

---

## Terms Added in Stage 00

Location:
A physical or organizational site of a tenant (a clinic, branch, office). Core term.

Booking:
A scheduled session at a Location with one or more Booking Attendees and one or more linked Resources. Core term. (Dental vertical: Appointment.) (Definition changed 2026-10-06, approved Stage 03 proposal, PADR-027; previously "A scheduled time slot involving a contact and a resource at a location".)

Resource:
A person or thing that can be booked (staff member, room, equipment). Core term. (Dental vertical: Doctor/Dentist.)

Membership:
The link between a global user identity and one tenant, carrying that user's role assignments (roles with their scope) in that tenant.

Scope:
The set of records a permission applies to (for example: own records, own location, all locations). Scope types are platform-defined. (Stage 05: a scope is set on the Role Assignment.) (Stage 06: not the same as an OAuth scope, see "Scope (OAuth)".)

Platform Operator:
Staff of the CRM vendor. Not a tenant role. Access to tenant data is time-limited, approved, and audited.

Integration Adapter:
The component that translates between an external system's model (for example, Unite status codes) and the CRM's model. Vendor concepts never appear in the core.

Integration Connection:
A configured link to an external system for a tenant (and possibly a location), holding credentials and sync state.

External Reference:
A stored mapping between a CRM record and its identifier in an external system (for example, Unite appointmentid, PatientPin). (Stage 06: exposed read-only in the API as `external_references[]` with the raw status and sync state.)

Transactional Outbox:
A pattern where a data change and a record of the follow-up work are saved in the same database transaction; a worker then performs the follow-up work. (Stage 08: in this platform the outbox is the work queue itself — see "Work Item" and PADR-049.)

Row-Level Security (RLS):
A PostgreSQL feature that filters rows according to policies, used here to enforce the tenant boundary inside the database.

Point-in-Time Recovery (PITR):
Restoring a database to a specific moment using a base backup plus continuous write-ahead log archives.

RPO (Recovery Point Objective):
The maximum acceptable amount of data loss, measured in time.

RTO (Recovery Time Objective):
The maximum acceptable time to restore service after a failure.

Correlation ID:
An identifier carried through every step of a process (request, job, external call, message) so the whole journey can be traced.

Change Feed:
An API mechanism that lets clients retrieve records changed since a cursor or timestamp. (Refined in Stage 06: position-based, never timestamp-based — see "Change Feed (refined in Stage 06)".)

Optimistic Concurrency:
Rejecting an update if the record has changed since the client last read it, detected via a version number.

Rollup / Summary Table:
Precomputed aggregates used for dashboards, rebuilt when late data arrives. (Stage 10: see "Rollup Key", "Dirty Key" and "Data As Of", PADR-052.)

---

## Naming Convention (PADR-002, Accepted 2026-10-06)

| Layer | Naming rule | Examples |
|---|---|---|
| Core platform | Generic, stable, never renamed. Used in code, APIs, database. | Contact, Booking, Resource, Location, permission `booking.create`, scope `own_location` |
| Vertical module | Industry vocabulary mapped onto core concepts. Vertical registers its own concepts and permissions where behaviour differs. | Patient, Appointment, Doctor, Clinic, permission `clinical_record.view`, role template "Receptionist" |
| Tenant configuration | Display labels only. | One tenant calls locations "Branches" |

Rules:
1. Internal identifiers always use core names. Labels change freely on top.
2. Role templates are data composed from platform-defined permissions and scope types.
3. Relabel only when behaviour is identical. If behaviour differs, the concept belongs to the vertical module.
4. (Stage 03) One label never names two dimensions (for example, a process state and a business status).
5. (Stage 06) The public API uses core names only, in snake_case; vertical vocabulary appears only in labels and vertical-owned resources (PADR-002 Stage 06 note).

### Core → Dental Vertical Mapping (initial)

| Core term | Dental term |
|---|---|
| Contact | Patient |
| Booking | Appointment |
| Resource | Doctor / Dentist |
| Location | Clinic |
| Booking line item / Service | Treatment / Item |
| Inquiry | Enquiry (tenant label may be "Lead") |
| Deal | Treatment plan |
| Referrer (Contact/Company) | Referring doctor / clinic |

### Core → Other Verticals (Stage 03 paper test, illustrative)

| Core term | Property agency | Salon | Physiotherapy |
|---|---|---|---|
| Contact | Buyer / Seller / Landlord | Client | Patient |
| Inquiry | Buyer or seller enquiry | Enquiry | Referral / enquiry |
| Deal | Offer / Sale; Listing agreement | Package | Treatment plan |
| Booking | Viewing | Appointment | Session / Class |
| Booking Attendee | Viewer(s) | Bride, bridesmaids | Class attendees |
| Resource | Agent | Stylist, Room | Therapist, Gym |
| Subject (vertical entity) | Listing / Property | — | — |

---

## Terms Added in Stage 01

Inquiry:
One expression of interest by a Contact (for example, an Invisalign enquiry). Owns first-touch attribution, stage, and outcome. Core term.

Conversation:
A thread on one channel with one external party, created at first touch. Holds first-touch attribution until an Inquiry exists. Core term.

Outcome:
The fixed result category of an Inquiry or Deal: open, won, or lost. Defined by the core; tenants cannot add outcomes.

Stage Category:
The outcome category (open / won / lost) that every tenant-configured stage maps to.

Attribution:
The link between a result (booking, revenue) and the source that produced it. Core concept, owned by the Pipeline module.

First-Touch Attribution:
The source, campaign, channel, and ad details captured when an interest first reaches the CRM.

Link Method:
How a link between records was made: exact (the CRM created it), auto-matched, or staff-confirmed.

Unattributed:
Revenue or bookings with no complete link chain to an Inquiry. Reported explicitly, never guessed.

Referrer:
A Contact or Company credited in an Inquiry's attribution for referring the person.
Stage 04: the core answer to tenant requests for a "referred by" field (PADR-017 check 1); referral reports are the funnel filtered by referrer. Its relation to first-touch attribution is Q-033. (Stage 10, owner decision 2026-10-08: a separate credit, see "Referral Credit".)

Household:
A group of Contacts who share contact details (for example, a phone number). Placement (core or vertical) to confirm in Stage 03.
Stage 03 (PADR-028): not a stored entity; a derived view over Contact Relationships and shared Contact Points.

Service Catalogue:
The generic list of bookable services or line items. Core. Verticals extend it (for example, CPT codes in healthcare).

Data Owner:
The business that owns a tenant's data and is the billing customer. Defines the tenant boundary.

Isolation Boundary:
The boundary data must never cross: the tenant. Enforced by the database; not configurable.

Authorization Boundary:
The boundaries within a tenant (location, role, scope) that control who sees what. Configurable by the tenant through roles over platform-defined permissions.

Placement Checks:
The five ordered checks in PADR-017 used to decide whether a requirement is core, vertical, adapter, configuration, or redirected.

---

## Terms Added in Stage 02

Tenant Context:
The tenant a unit of work runs as. Set once per transaction by the tenant-transaction helper; RLS enforces it but cannot detect a wrong one.

Tenant Transaction (helper):
The single code path that opens a transaction, sets the tenant with SET LOCAL, runs the work, and commits. No other code touches the tenant setting.

SET / SET LOCAL:
PostgreSQL commands that change a setting. SET lasts for the rest of the session (leaks across pooled requests); SET LOCAL lasts only until the end of the current transaction and has no effect outside one.

Table Owner / Migration Role:
The database role that owns the tables. Used only by migrations. Owners bypass RLS unless FORCE is set, and can alter or disable the protection itself.

Application Role (crm_app):
The role used by web and worker processes. Owns nothing, has no BYPASSRLS, and cannot truncate, alter tables, or change policies.

Dispatcher Role (crm_dispatcher):
A narrow role that can read a few scheduling columns (identifiers, tenant_id, status, due time) across tenants to find and claim work. Never reads contents or credentials. (Stage 08, proposed refinement: also UPDATE on the work table's claim columns only — state, claimed_by, lease_until, attempt, claimed_at — because a row-locking claim requires it, PADR-019 Stage 08 note.)

FORCE ROW LEVEL SECURITY:
A table setting that makes the table owner subject to RLS policies. Has no effect on non-owner roles, which are always subject to policies.

BYPASSRLS:
A role attribute that ignores all RLS policies. Never given to application processes.

Fail Closed:
When protection is misconfigured or context is missing, access is denied (no rows, or an error) rather than granted.

Discovery vs Processing:
The split for cross-tenant background work: discovery finds and claims work across tenants with minimal metadata; processing runs inside one tenant's context under normal RLS.

Tenant Selector vs Tenant Authority:
A selector (subdomain, header) suggests which tenant the user wants; the authority (session bound to a tenant plus an active membership) decides. A selector that disagrees with the authority is rejected. (Stage 06: for API calls there is no selector at all; the token decides.) (Stage 07: for inbound webhooks the authority is the global routing table, see "Routing Table".)

Connection Pooling:
Reusing a small number of database connections across many requests. Any session-level setting left on a connection is inherited by the next request.

Connection Health:
The state of an integration connection (for example healthy or unhealthy after an authentication failure). An unhealthy connection pauses its sends and alerts its named owners. (Stage 07: tracked per vendor kind; WhatsApp also has template health.)

Quota:
A platform-defined limit per plan (for example contacts, API requests per minute, messages per hour), adjustable per tenant by the operator within bounds, visible to the tenant admin.

Noisy Neighbour:
One tenant's workload degrading service for other tenants on shared infrastructure.

Fair Queue:
A queue arrangement in which no single tenant can take all workers. (Stage 08: enforced at claim time — a few items per tenant per round and a per-tenant in-flight cap per worker pool, PADR-049.)

Priority Queue:
A separate queue for time-critical work (for example booking confirmations) that runs ahead of bulk work (for example imports). (Stage 08: delivered as priority classes P0–P3 inside each worker pool, PADR-022 Stage 08 note.)

Tenant State:
The lifecycle state of a tenant: provisioning, active, suspended, offboarding, deleted (PADR-031; approved 2026-10-06). Maintenance is a Tenant Mode, not a state. (Originally: provisioning, active, maintenance.)

Maintenance Mode:
A per-tenant mode (flag), orthogonal to the lifecycle state, that makes the tenant read-only for incident recovery and pauses that tenant's background work through the per-tenant pause primitive (approved 2026-10-06).

Restore Marker:
A flag on writes made during a restore. Automations, the outbox, and event consumers ignore marked writes, so a restore never sends messages or starts workflows. (Stage 06: restore-marked writes still write change-feed entries with origin `restore`, so outside systems learn about restored records.) (Stage 08: restore-marked writes create no business events and no work items for automations or messages at all, PADR-021 Stage 08 note.)

Related Record Set:
All records that depend on a restored record. Restores copy the whole set, not only the deleted rows.
Stage 03 refinement (PADR-030): records owned exclusively by the record travel with it; shared records (Conversation, Company, multi-party Deals) are their own units and are not part of a Contact's set.

Temporary Membership:
A Membership with an expiry time, used for approved platform operator support access. Visible to and revocable by tenant admins. (Stage 05: break-glass for an existing member is a temporary scope grant on their existing Membership, not a second Membership.)

Emergency Override:
Operator access granted without tenant approval during a severe incident, requiring a second approver at the vendor, full audit, and notification to the tenant at invocation (Stage 05; previously "afterwards") with a summary afterwards.

Data Residency:
The requirement that data be stored and processed within a specific country or region (here, the UAE for patient-related data).

Sub-processor:
An outside vendor that stores or processes tenant data on the platform's behalf (for example a WhatsApp provider or a logging service).

Expand / Contract Migration:
A schema change done across releases: add the new structure, write both, backfill, verify, switch reads, then remove the old structure later.

Backfill Verification:
A check, per tenant, that a data backfill actually changed what it should (for example zero rows with the old value present and the new value empty) before reads switch over.

Tenant Export:
A per-tenant copy of all of a tenant's data and files, used for restore, moving a tenant to its own database, and offboarding.

---

## Terms Added in Stage 03

Extension Mechanism:
How information is attached to the core (PADR-026): A core field, B 1:1 extension table, C linked vertical entity, D tenant custom field, E existing core primitive.

Extension Table:
A vertical-owned table sharing a core record's ID (1:1), holding a few typed, rule-bearing vertical attributes.

Linked Vertical Entity:
A vertical-owned entity with its own ID and lifecycle that references a core record (1:N), for example insurance coverage in the health vertical.

Health Vertical Layer:
Healthcare concepts shared by several healthcare verticals (insurance coverage, TPA approvals), reusable by dental, physiotherapy and others.

Booking Type:
The kind of booking (for example new, follow-up, urgent), a core Booking attribute referencing a tenant-managed list.

Booking Attendee:
A Contact attending a Booking, with a role and its own attendee status. Carries the links to Inquiry and Deal (PADR-014 amendment C, approved 2026-10-06). (Stage 06: also carries its own cancellation reason, PADR-027 refinement.)

Booking Resource Link:
A Resource linked to a Booking with a role (for example stylist, room).

Booking Status:
Core status of the session itself: scheduled, cancelled, held.

Attendee Status:
Core status per attendee: pending, confirmed, attended, no_show, cancelled.

Process State:
The CRM's asynchronous processing state for an external operation (PADR-005: requested, submitting, outcome_unknown, created_in_external, confirmation_sent, needs_attention), owned by Integrations. Never a booking or attendee status. (Stage 07: proposed rename created_in_external → applied_in_external; APPROVED by the owner on 2026-10-08, so the states are requested, submitting, outcome_unknown, applied_in_external, confirmation_sent, needs_attention; plus the sync state missing_in_external, PADR-046.) (Stage 08: `submitting` is committed before every external call; a job reclaimed while still `submitting` is treated as outcome_unknown.)

Raw Vendor Code:
The external system's original status code (for example Unite AAC), stored next to the mapped core status so mappings can be corrected.

Unmapped Code:
A vendor code with no platform mapping. Never mapped silently; the booking moves to needs_attention and operations is alerted.

Confirmation Attempt:
A record of an attempt to confirm a booking (for example "call not reachable"); an activity, not a status.

Cancellation Reason:
Core attribute recording why a booking was cancelled (patient, clinic, rebooked). (Stage 06: recorded per attendee as well as per booking.) (Stage 07: set to rebooked when a cancelled appointment is linked to its replacement; never invented for an appointment that merely disappeared.)

Primary Contact (of a Deal):
The Contact whose Inquiry the Deal came from; link invariants and attribution run through it.

Deal Party:
A further Contact or Company participating in a Deal with a role (for example co-buyer, guarantor). Seam (PADR-014 amendment A, approved 2026-10-06). (Launch Scope Decision 2026-10-07: Build for launch.)

Subject Link:
A generic core link from a Booking or Deal to a vertical-owned entity the interaction concerns (listing, pet, vehicle), with a role. Seam (PADR-014 amendment B, approved 2026-10-06). (Launch Scope Decision 2026-10-07: Build for launch.)

Contact Point:
A normalized phone number or email that can be linked to several Contacts. "Shared" is derived, never stored.

Contact Relationship:
A Contact-to-Contact link with a platform-defined type (guardian_of, spouse_of). Guardian relationships end at majority.

Service Relationship:
A stored projection (Resource, Contact, source, validity) used by relationship scopes such as "patients a doctor treats"; owned by Identity & Access (PADR-033).

Merge:
Combining duplicate Contacts: staff-confirmed, consent merged conservatively, External References moved, the losing ID kept as a redirecting tombstone.

Merge Tombstone:
The record left for a merged-away Contact ID; any lookup of the old ID resolves to the survivor. (Stage 06: in the API, GET answers 301 to the survivor; writes answer 409 `record_merged`.)

Anonymize:
Irreversibly removing identifying data while keeping non-identifying facts (source, campaign, date, outcome).

Erasure Ledger:
A live-database record of erased IDs (and, only if legal advice permits, keyed hashes) used so restores and imports never bring erased people back. (Stage 06: while an ID is in the ledger, the API answers 410 `record_erased`.)

Retention Hold:
A state for records the tenant must legally keep: kept, restricted from normal use, marketing and automations; its end is re-evaluated from the last procedure. (Stage 05: decided by the tenant through retention.manage; viewed only through retention_hold.view, PADR-042.)

Erasure Lag:
The time an erased person can still exist in backups: the backup retention window.

Tenant Mode:
A flag orthogonal to the lifecycle state (for example maintenance).

Per-tenant Pause Primitive:
The single mechanism that pauses a tenant's workers (polling, automations, sends), used by maintenance mode, suspension and connection health. (Stage 05: also the first containment step in incidents; needs no patient-data access.) (Stage 06: also pauses outbound webhook delivery.) (Stage 07: also pauses inbox processing; inbound webhooks are still accepted and stored while paused.) (Stage 08: each work kind declares whether it runs while paused; the change-feed sequencer keeps running; held items are re-evaluated on resume, PADR-031 Stage 08 note.)

Suspended:
Tenant state (for example non-payment): admin read-only access and export; inbound messages stored; sends held.

Offboarding:
Tenant state while the tenant leaves: export, confirmation, then full deletion.

Tenant Tombstone:
The record kept after a tenant is deleted; its ID is never reused and it blocks restores of that tenant from backups.

Restore Scope:
The records a restore brings back, defined by the incident (snapshot versus live difference), not by one record's graph.

Import Review Queue:
The staff queue for possible duplicates found during an import; has an owner, an aging alert and a go-live threshold.

Strong Match:
Import auto-merge criteria: one-to-one phone, exact normalized full name, and agreeing date of birth where available; PIN only within the same connection. (Stage 07: see also "Rebook Match" for linking a recreated appointment.)

Attribution Provenance:
Where attribution came from: captured by the CRM or imported:<source system>. Reported separately by default.

Import Archive:
Read-only storage of raw source rows from an import, kept for reference and audit; never live fields.

Published Read View:
A module's documented, versioned query contract that other modules (Reporting) may read.

Freshness Signal:
An event used only to tell Reporting which keys to recompute; the data itself is read from published read views.

---

## Terms Added in Stage 04

Field Definition:
The Platform-owned description of a custom field: entity type, immutable ID and key, label, type, validation, required, options, filterable flag, data classification, erasure class, visibility permission and version (PADR-004).

Field ID / Option ID:
Immutable identifiers of a custom field and of a dropdown option. Values are stored by ID, never by label. Keys and IDs are never reused.

Field Catalogue / Field Reference:
The single registry in which core, vertical and custom fields are described (stable ID, owning module, type, label, permission, classification). Workflow conditions, filters, views, the API, exports and read views refer to fields only through field references (PADR-036).

Definition Version:
A recorded version of a field definition; every change is audited. Retired options stay in old versions and keep their labels for history.

Retire (an option):
Stop new selections of a dropdown option while keeping its history and label. Used when an option's meaning changes, instead of renaming it.

Lossless Type Conversion:
A platform-defined field type change that loses no information (for example whole number → decimal) and is applied in place. Other type changes need a new field and a migration.

Archived Field:
A custom field that is hidden, read-only, accepts no writes and can be restored within a recovery window. A status on a configuration entity, not a soft delete.

Purge (of a field):
Removal of an archived field's values and index entries by a purge job after the recovery window.

Dependency Report:
The list of workflows, saved views, filters, integrations and mappings that use a field, shown before it is archived.

Field Promotion:
Moving a custom field that many tenants created independently into vertical or core schema, with per-tenant mapping confirmation and migration (PADR-004).

Typed Index Table:
A tenant-owned table copying values of filterable custom fields into typed columns (text, number, date) for range filters and sorting. A seam with build triggers (PADR-004); follows Salesforce's MT_Indexes pattern (R-008). (Launch Scope Decision 2026-10-07: Build for launch.)

GIN Containment Filter:
An equality filter on a custom field written with the jsonb containment operator (@>), which a GIN index can serve. The v1 filtering method (R-007).

Data Classification:
A field definition attribute: normal, sensitive or health. Drives erasure, visibility defaults and log redaction.

Erasure Class:
A field definition attribute telling the erasure job what to do: delete (always for free text and identifying types) or keep for counts (categorical fields only, within platform bounds).

Audit Value Table:
A separate table holding the old and new values of audited custom field changes. Audit rows stay append-only; only the erasure role may delete value rows.

Crypto-Shredding:
Encrypting values with a per-person key and destroying the key on erasure. Not needed until measurements justify (PADR-029 Stage 04 note).

Platform-Defined Value Set (P):
A fixed list of values the platform or another module computes from, or that changes access. Tenants may change only display labels.

Tenant-Managed List (T):
A list whose values tenants add, rename and retire, because nothing outside the tenant's own workflows and filters depends on them.

Tenant List Mapped to Platform Category (T→P):
A tenant list whose every value maps to a platform-defined category the platform computes from (for example Inquiry source).

Message Category:
The platform-defined type of an outbound message: reply, transactional or deferrable (PADR-035).

Contact-Time Preference:
A soft preference that delays only deferrable messages into the Contact's preferred window. Consent remains the hard rule (PADR-035).

Mapping Ownership:
Who maintains a mapping from an external system: the platform when the vendor defines the meaning (status codes, standard form fields); the tenant when the tenant defines the content (custom form questions, own VisitTypes) (PADR-037).

Unmapped Value:
A value from a tenant-owned mapping with no target. The record is still created, the raw value is kept for re-mapping and the tenant admin is alerted (PADR-037).

Bounded, Versioned Tenant Parameter:
A tenant setting within platform-defined bounds whose version and value are stored with every decision it produces (for example the inactivity rule) (PADR-038).

Cohort Maturity:
The share of a cohort (for example Inquiries created in one month) still open, shown so immature periods are not misread as drops.

Authorized Representative (proposed):
A proposed core relationship type for someone acting for an adult Contact with that Contact's consent or legal authority (for example a carer). Not tenant-configurable (Q-034).

---

## Terms Added in Stage 05

Authentication:
Establishing who a person is (password, MFA). Done by the identity provider (PADR-039).

Session:
The CRM's server-side record that the same, still-authorized person is using the application, bound to one tenant, with overall and inactivity timeouts (PADR-039).

Authorization:
Deciding what a Membership may do on which records (permissions, scopes, field visibility). Done by the CRM's enforcement point, never by the identity provider (PADR-040).

Identity Provider:
The service that authenticates staff and issues identity tokens through OpenID Connect. Holds staff identities only, never patient data or authorization data (PADR-039).

OpenID Connect (OIDC):
The standard protocol between the CRM and the identity provider, chosen so the provider can be replaced.

AAL2 (Authenticator Assurance Level 2):
The NIST SP 800-63B-4 level requiring two factors; reauthentication at most every 24 hours overall and after at most 1 hour of inactivity (R-009).

Overall Timeout / Inactivity Timeout:
The maximum session length since authentication, and the maximum idle time before reauthentication (R-009).

Device-Bound Unlock:
Unlocking a locked front-desk session with a step tied to that computer (PIN or passkey) plus the still-valid session, instead of full MFA (PADR-039).

Lock and Switch:
The one-tap action on a shared front-desk computer that locks the current person's session and lets another person switch to their own (PADR-039).

Passkey:
A phishing-resistant authenticator based on public-key cryptography (WebAuthn), preferred for MFA (PADR-039).

Permission Catalogue:
The registry of permissions defined in platform and vertical code (for example revenue.view, export, clinical_record.view, retention_hold.view). Tenants assign them; they never create them (PADR-040).

Role Assignment:
Membership + Role + scope (for example "Receptionist at Location A"). The Location scope sits here, not inside the role, so roles do not multiply per Location (PADR-040). (Stage 06: service clients hold Role Assignments too, PADR-044.)

Effective Scope:
The concrete set of permissions and Locations a user holds right now; used in cache keys and enforcement instead of role names (PADR-020, PADR-040).

Privilege Escalation:
Gaining a permission one does not hold, for example by editing a held role, creating and assigning a role, or having a colleague grant it back. Blocked on every route, audited and notified (PADR-040).

Enforcement Point:
The single Identity & Access component every consumer calls for authorization and field visibility (PADR-036, PADR-040).

Revocation at Use:
Re-checking Membership and permission at the moment a result is delivered or a link is used, not only when the work started (PADR-039).

Break-Glass:
Emergency access for an existing tenant member beyond their normal scope: a temporary scope grant with reason, expiry and audit. Seam until doctors use the CRM (PADR-007 Stage 05 note). Not the same as an Emergency Override, which is for platform operators. (Launch Scope Decision 2026-10-07: Build for launch.)

Containment First:
In an incident, stop the damage with the pause primitive before requesting any access to patient data (PADR-023 Stage 05 amendments).

Interim Operating Rule:
A rule applied until a legal answer arrives, not a settled decision (for example "only UAE-located operators see patient data" pending Q-024).

Architecture-Impacting Legal Question:
A legal question whose answer can change the design itself (residency, access, retention, erasure), recorded with the decisions it could change (08).

Key Management Service:
The cloud service that holds encryption keys in the UAE region, limits who may use them and logs every use (PADR-041).

Secret Store:
The managed store for passwords, vendor credentials and signing keys; nothing secret lives in code, configuration files or logs (PADR-041).

Service Client:
A tenant-owned, non-human identity for an integration's API access, so that removing a person never breaks an integration (PADR-041). (Stage 06: details in PADR-044.)

retention.manage / retention_hold.view:
Platform-defined permissions: the first decides between erasure and retention hold for the tenant; the second views records under a hold. Every use is audited; platform operators never hold them (PADR-042).

Objection Record:
The minimal record that a person objected to contact or withdrew marketing consent, kept even after erasure so they are never contacted again (PADR-042).

Middle Mode:
The working method from Stage 05: deep testing in Stages 06, 07 and 15; fast stages elsewhere with mentor defaults accepted by the owner (10).

---

## Terms Added in Stage 06

Launch Release:
What "v1" means in the documents from 2026-10-07: the complete product sold at launch (owner's Launch Scope Decision). "Build in v1" = "Build for launch".

Public API:
The single documented HTTP interface used by outside integrations, third-party apps and the CRM's own web and mobile clients (PADR-013 Stage 06). There is no private back door.

Resource:
(In the API.) A thing the API exposes at its own address, such as `/contacts/{id}`. Not to be confused with the core Resource (a bookable person or thing); the API resource for those is `/resources`.

Reference (in the API):
A pointer to another record: its stable `id`, with at most a display name. Never an embedded copy of the other record, so each fact lives in one place.

Problem Details:
The standard JSON error format for HTTP APIs defined by RFC 9457 (media type application/problem+json). The platform adds a stable `code` (R-011).

Stable Error Code:
A machine-readable error name (for example `field_archived`, `record_merged`) that is part of the API contract and is never renamed.

Idempotency Key:
A unique value a client sends in the `Idempotency-Key` header with a create or action. The server stores the key with the result in the same transaction and returns the stored result when the same request is retried, so a retry never creates a duplicate (PADR-013 Stage 06). Follows the practice of an IETF draft that expired in April 2026; documented as the platform's own contract (R-011).

Request Fingerprint:
A hash of the method, path and body stored with an idempotency key, used to detect a key reused for a different request (422 `idempotency_key_reused`).

Version (record version) / ETag / If-Match:
`version` is an integer that rises on every write and is exposed as the record's ETag. A client sends it back in `If-Match` when updating; a stale value is rejected with 412, a missing one with 428 (PADR-013 Stage 06).

Stale Decision:
An update that is valid on its own but was decided from an old read (for example assigning a follow-up to an Inquiry that was meanwhile closed with "do not contact"). Validation protects the state; the version check protects the decision (Stage 06 Q3).

JSON Merge Patch:
The update format of RFC 7396: send only the changed fields; `null` clears a field; arrays are replaced whole, which is why owned collections are changed through sub-resources.

Action Endpoint:
An API endpoint for a state change with side effects (cancel, reschedule, close, merge, erasure request), called with POST and an idempotency key, instead of editing a status field.

Cursor (pagination):
An opaque token that marks where the next page starts. Used instead of page numbers (offsets), which skip or repeat rows when records are inserted.

Change Feed (refined in Stage 06):
The per-tenant list of changes a client reads from its last position (PADR-043). Positions are assigned only to committed changes, in commit order, so a slow transaction cannot be skipped. Not based on timestamps (the Stage 00 definition said "since a cursor or timestamp"; timestamps can miss late-committing transactions, Stage 06 Q4).

Change Entry:
One thin record in the change feed: position, resource type, id, change type, version, time and origin. Carries no field values or personal data.

Sequencer:
The background job that gives committed change entries their positions, in order (PADR-043). (Stage 08: a work kind with one claimed item per tenant at a time; keeps running while the tenant is paused.)

Origin (of a change):
Why a change happened: user, integration, automation, sync, restore, migration, import or parameter_change. Restores and migrations appear in the feed but trigger no automations.

Thin Payload:
A webhook or feed entry that names what changed but does not carry the data; the receiver fetches current data with its own credentials, so authorization and visibility apply at read time.

Outbound Webhook:
An HTTP message the platform sends to a tenant's registered endpoint when subscribed changes happen, signed so the receiver can verify it came from the platform (PADR-043). A nudge; the change feed is the source of truth. (Stage 08: delivery rules in PADR-050.)

Webhook Signature (Standard Webhooks):
The headers `webhook-id`, `webhook-timestamp` and `webhook-signature`, signing the id, timestamp and exact body. Ed25519 by default, HMAC-SHA256 as a fallback; two signatures during key rotation (R-011).

Service Client:
(Stage 05 term, extended.) A tenant-owned non-human API identity with an owner, a purpose and a Role Assignment like a person's (PADR-044).

Third-Party App Grant:
A tenant admin's approval of an outside app (for example an integration platform) through the OAuth authorization code flow with PKCE; creates a tenant-owned grant whose permissions never exceed the approving admin's (PADR-044).

Client Credentials:
The OAuth 2.0 flow a service client uses to obtain a short-lived access token bound to one tenant (PADR-044).

Scope (OAuth):
A permission requested for a token. In this platform, scope names are platform permission names; a scope can narrow a token's permissions, never widen them. Not to be confused with an authorization Scope (the set of records a permission applies to).

Rate Limit:
The maximum number of requests per period for a tenant and for each client inside it; over the limit the API answers 429 with Retry-After (PADR-022 Stage 06).

Deprecation / Sunset:
A deprecated part of the API still works but is announced for removal; the `Deprecation` (RFC 9745) and `Sunset` (RFC 8594) headers tell clients, and the sunset date is when it is removed (PADR-013 Stage 06).

Breaking Change:
Any API change other than an addition (removing or renaming a field, changing a type or a meaning). Only allowed in a new major version.

Partner Sandbox:
A tenant with synthetic data where integrators test against the real API contract; its credentials never work in production.

---

## Terms Added in Stage 07

Snapshot (polling):
The complete list of appointments the vendor returns for one date window at one Location at one moment. Unite offers only snapshots, never a list of changes (PADR-046).

Snapshot Diffing:
Finding changes by comparing a new complete snapshot with the stored fingerprint of each appointment's vendor-owned fields. Only complete snapshots are diffed; a failed or partial fetch leaves the window unknown (PADR-046).

Fingerprint:
A hash of the vendor-owned fields of one external record (time, doctor, status code, patient, VisitType), stored to detect changes cheaply. Derived data; rebuilt after restore.

Polling Window:
A date range polled at a fixed interval: near (today to +14 days, every 5 minutes), recent past (−7 days to today, every 30 minutes), far future (+15 to +180 days, hourly) and the nightly sweep (−30 to +365 days). Mentor defaults; values in Stage 13.

Missing in External (`missing_in_external`):
The sync state of a booking whose external record disappeared from complete snapshots. Not a cancellation: statuses stay as they were, reminders are held, staff confirm (PADR-046).

Confirmation Sweep:
A wide-window poll at one Location used to confirm an absence, to catch up after an outage or restore, and to refresh externally owned fields (PADR-046, PADR-021).

Mass-Absence Guard:
The rule that a snapshot in which a large share of appointments vanished at once is treated as a vendor fault: not diffed, retried, platform operations alerted (PADR-046).

Rebook Match:
The strong-match rule for linking an appointment recreated in Unite to the Inquiry of the one it replaced: same connection and patient PIN, created within 30 minutes of the cancellation being detected, same Location, exactly one open Inquiry for the Contact. Weaker matches go to a staff queue (PADR-046).

Grace Hold:
A short delay (about two near-window cycles) before a cancellation found by polling can trigger a patient message, so that a rebooking can be recognized first (PADR-046, Q-016). (Stage 08: implemented as a not-before time on the follow-up work item.)

External Operation (operation record):
The record of one write to an external system (create, cancel, reschedule) with its state, attempts and the fresh read it used; one at a time per external record (PADR-047). (Stage 08: "one at a time" enforced by the work item's ordering key and a unique index.)

Fresh Read:
Reading the external record immediately before writing to it, because the vendor's full-replace update has no version check. After a timeout, the fresh read decides between "already applied", "resend" and "someone else changed it" (PADR-047).

Three-Outcome Rule:
After a timed-out update: fresh read shows the requested change → done, no resend; shows the old values and nothing else changed → resend built from that read; shows anything else changed → no resend, staff decide (PADR-047).

Applied in External (`applied_in_external`):
Name (approved by the owner on 2026-10-08) of the process state meaning "the external system confirmed this operation", replacing created_in_external so that one name covers create, cancel and reschedule (PADR-005 Stage 07 proposed change).

Inbound Webhook:
An HTTP notification a vendor (Meta, WhatsApp, a provider) sends to the platform. Verified by the vendor's signature before anything is stored; the tenant is decided by the routing table, never by the request (PADR-045).

Routing Table:
Platform data mapping an external account identifier (Meta Page ID, WhatsApp phone number ID) to one connection and tenant, with a global unique constraint so one account can never route to two tenants. Written only when a tenant admin connects the account through the vendor's authorization flow (PADR-045).

Inbox (inbound):
The per-tenant table where verified, routed inbound notifications are stored before processing; processing is asynchronous and idempotent (PADR-045).

Parked Notification:
An inbound notification with no active route, kept by the platform with identifiers only and alerted to platform operations; never delivered to a tenant (PADR-045).

Reconciliation Sweep (inbound):
A periodic read of the vendor's own list (for example Meta leads per form, filtered by creation time) that recovers items whose webhooks were lost (PADR-045).

Hosted Form Endpoint:
The platform's endpoint for website forms embedded in a browser: accepts only submissions for a registered form, checks the origin and applies abuse protection; never requires a service-client secret in the browser (PADR-045).

Lead ID (`leadgen_id`):
Meta's identifier for one lead form submission, sent in the webhook and used to fetch the answers; stored as an External Reference unique per tenant (R-013).

Local Storage (WhatsApp):
A WhatsApp Cloud API setting, chosen per phone number at registration, that keeps message content at rest in a chosen country (the UAE is supported); processing may still happen elsewhere for a short period and the contact book is not localized (R-014, PADR-048).

Customer Service Window:
The 24 hours after a WhatsApp user's last message to the business, during which free-form (non-template) messages may be sent (R-014).

Template (WhatsApp):
A pre-approved message format, the only kind of WhatsApp message allowed outside the customer service window; categorized by Meta as marketing, utility or authentication (R-014).

Effective Category:
The stricter of the platform's message category and Meta's current template category; consent and opt-in are checked against it (PADR-048).

Template Health:
The usability of one WhatsApp template (approved, paused, disabled, re-categorized). An unusable template blocks only the sends that use it, with one alert to the tenant admin (PADR-048).

---

## Terms Added in Stage 08

Work Item:
One unit of background work in the Platform's PostgreSQL work table: tenant, kind, pool, priority, ordering key, not-before, expiry, state, attempt and lease, plus a reference to the owning module's record. Created in the same transaction as the change that causes it (PADR-049).

Work Kind:
A registered type of background work (for example transactional send, external operation, near-window poll, sequencer, webhook delivery, timer, import). Each kind declares its pool, priority, ordering key, expiry, retry policy, pause behaviour and dead-letter owner; CI checks the declaration (PADR-049).

Business Event:
An internal fact about something that happened (for example `booking.cancelled`), written to the outbox in the same transaction as the change; thin (IDs, type, version, origin); consumed idempotently by event ID; never written for restore, migration, import or parameter-change origins. Not the public change feed (PADR-016 Stage 08 note).

At-Least-Once Delivery:
A guarantee that work is never lost but may run more than once (for example when a worker finishes the work and dies before recording it). Duplicates are prevented by idempotent consumers and by recording the attempt before any external call, not by the queue (PADR-049).

Claim:
Taking a due work item for processing: the dispatcher selects it with `FOR UPDATE SKIP LOCKED`, marks it claimed with a lease and an incremented attempt number, and commits (PADR-049, R-015).

SKIP LOCKED:
A PostgreSQL row-locking option that skips rows another transaction has locked instead of waiting for them; suitable for queue-like tables, not for general reads (R-015).

Lease:
The time until which a claimed work item belongs to one worker. If the worker crashes, the item becomes claimable again when the lease expires; long jobs renew it (PADR-049).

Fencing (attempt number):
The rule that a worker may record an item's outcome only if the item still carries the attempt number it claimed, so a worker whose lease expired cannot overwrite the result of the worker that took over (PADR-049).

Ordering Key:
A value shared by work items that must never run at the same time (for example one external appointment, one polling window, one tenant's feed). A unique index allows at most one claimed item per key (PADR-049).

Not-Before Time:
The earliest time a work item may run; used for deferred and held messages, the grace hold, timers and retry backoff (PADR-049).

Expiry (drop_after):
The time after which a work item has lost its purpose (for example a reminder after the appointment); it is then dropped and logged on the timeline, never run late (PADR-049).

Worker Pool (bulkhead):
A group of workers that claims only one family of work kinds (transactional writes and sends; polling, inbox and sequencer; outbound webhooks; bulk), so one slow or failing family cannot starve another (PADR-049, Stage 08 Q2).

Head-of-Line Blocking:
When slow items hold all shared workers, so every item queued behind them waits, including unrelated and urgent work (Stage 08 Q2).

Dead Letter (dead item):
A work item that failed its maximum attempts or a non-retryable error; kept with its error and assigned to a named owner (clinic, tenant admin or platform operations), never deleted silently (PADR-049).

Endpoint Health (outbound webhooks):
The state of one webhook endpoint: healthy, failing (after consecutive failures) or paused (after about 3 days of failures), with the tenant admin notified at each change; latency is part of health (PADR-050).

Server-Side Request Forgery (SSRF):
An attack in which a user-supplied URL makes the server call internal systems. Prevented for webhook URLs by an egress filter that refuses private and internal addresses and never follows redirects (PADR-050, R-015).

---

## Terms Added in Stage 10

Cohort View (funnel):
The funnel grouped by the month each Inquiry was created, following those Inquiries through booked, attended and invoiced; shown with cohort maturity and the rule version in force (PADR-052).

Activity View (funnel):
The funnel counting each step in the month it happened (bookings, attendances, revenue in its finance month). Answers "what happened this month", not "how did this month's Inquiries convert" (PADR-052).

Referral Credit:
The credit a Referrer receives for an Inquiry, reported next to first-touch source and never added to it; an Inquiry can count under its ad and under its referrer (owner decision Q-033, 2026-10-08).

Referral Count Report:
Per referrer and month: enquiries, booked and attended, split into new and existing patients, with revenue for staff allowed to see it. The CRM calculates no commission money; the clinic pays from the counts (owner decisions Q-041 and its clarification, 2026-10-08). (Replaces the term "Commission Report" recorded earlier the same day.)

New / Existing Patient (referral counts):
Existing = the Contact had an attended Booking or an invoice before the Inquiry was created (including synced and imported history); otherwise new.

Referral Month (locked):
A calendar month of the referral count report. Once closed by a person holding `referral_report.close`, its counts never change; later changes appear as adjustments in the next open month.

Lifetime Value (by acquisition source):
All of a Contact's invoiced revenue, grouped by the source and month of their first captured Inquiry; a separately named report, never mixed with funnel numbers (PADR-018 item 5).

Portfolio View:
A combined report for a person granted access by several tenants; it reads each tenant separately inside that tenant's context and combines the results per request, storing nothing combined (PADR-052).

Rollup Key:
The identity of one stored rollup cell: rollup kind, definition version, period, Location, source category (or referrer) and other platform dimensions (PADR-052).

Rollup Definition Version:
The platform version of a metric's definition; a new version is rebuilt for every tenant while the old one is still served.

Dirty Key:
A rollup key marked for recompute because a business event touched it. At most one pending recompute exists per key (coalescing).

Coalescing:
Collapsing many changes to the same rollup key into one pending recompute, so a burst of real changes costs one recompute (PADR-052, Stage 10 Q2).

Wait-for-Replica Rule (`target_lsn`):
The rule that a recompute item records the primary's write-ahead log position when it is claimed and computes only after the replica has replayed that position; otherwise it waits and tries again, never falling back to the primary automatically (PADR-052, Stage 10 Q1).

Replica Lag:
How far a read replica is behind the primary, measured in log position or time. Normal lag of seconds is enough to make a naive recompute publish stale numbers as fresh.

Data As Of (watermark):
The time a dashboard number reflects: the replica's last replayed commit time when the rollup was computed, not the time the job finished (PADR-052).

Click-to-WhatsApp Referral:
The `referral` object WhatsApp attaches to a message sent from an ad: ad or post ID, source type, URL and, except for WhatsApp Status ads, a click ID (R-016).

Click ID (`ctwa_clid`):
A per-click identifier from a click-to-WhatsApp ad; personal data, kept only with the conversation's first touch, removed on erasure, never in rollups or logs (PADR-052).

Run Facts (read view):
Automation's published view of workflow runs and their outcomes (IDs only), used for workflow analytics instead of reading run history directly (PADR-052).

Staff Activity:
Work counted as done by people: only changes with origin `user`. Automation and integration changes are reported separately (PADR-052).

---

## Terms Added in Stage 11

Search Table:
The Platform-owned, tenant-scoped derived table that holds normalized search keys, trigram text, full-text vectors and phone digits for searchable records, one row per record and visibility tier; written in the same transaction as the record and rebuilt (never restored) after a restore (PADR-053).

Visibility Tier (search):
The permission level a piece of search text belongs to: normal, sensitive (platform sensitivity permission) or health (health sensitive-data permission). A query includes only the tiers the viewer holds (PADR-053).

Searchable Flag:
A field-catalogue attribute of text custom fields: whether the field's text enters search; on by default for normal fields, off by default for sensitive and health fields (PADR-053).

Trigram (pg_trgm):
A three-character group used by the PostgreSQL pg_trgm extension to measure how similar two strings are; tolerates typos and partial input (R-017).

Name Normalization:
Turning a typed or stored name into a comparable form in the application: case folding, accent removal, hyphens and apostrophes as spaces, collapsed whitespace (PADR-053).

Variant Dictionary:
The platform-owned, versioned list that maps spellings of the same Arabic name written in English letters to one key (for example Mohammed / Muhammad / Mohamed); changing it rebuilds the search table (PADR-053).

Cross-Script Matching (transliteration):
Finding a name written in Arabic letters from the same name written in English letters, or the reverse. Not built at launch; a seam (PADR-053).

Phone Suffix Search:
Finding a Contact from the last digits of a number (at least 6), through a reversed-digits column (PADR-053).

Held-Records Search:
The separate, audited search over records under a retention hold, available only to holders of retention_hold.view (PADR-053).

Erasure Name Sweep:
The check made when an erasure completes: other records' free text is searched for the erased person's name and numbers, and the clinic gets a review list; nothing is edited automatically (PADR-053, PADR-029 Stage 11 note).

Search Request (`POST /v1/search`):
The API call for free-text search; the text travels in the request body so it never appears in URLs or logs (PADR-053).


## Terms Added in Stage 12 (2026-10-12) — AI (PADR-054)

- AI gateway: the one platform component through which every AI model call passes. It enforces the UAE-only allow-list, metering, token caps and the no-logging rule. Core platform capability (Platform module).
- Allow-list (AI): the list of exact model IDs or deployments confirmed in writing to process in the UAE. Changed only by a reviewed deployment, never a tenant setting.
- In-region inference: a model deployment whose prompts and outputs are processed only inside one region. Not the same as a resource "located" in a UAE region, which may still route processing elsewhere (Global, Geo or Data Zone modes).
- Staff assist: AI features for staff that read and draft only (summaries, reply drafts, natural-language search, dashboard questions, workflow drafts). They act with the requesting user's permissions.
- Patient assistant: the autonomous WhatsApp assistant. It replies inside the 24-hour window, only about the sender's own appointments and the clinic-approved knowledge set, and hands off to staff. Core capability (Assistant module); its content is tenant configuration.
- Assistant actor: the platform-defined, per-tenant non-human principal the patient assistant acts as. It holds a fixed list of actions and is bound per conversation to the one Contact the sender resolved to. Tenants cannot grant it anything. Not the automation actor.
- Knowledge set: the clinic-approved information the patient assistant may answer from (hours, locations, preparation, published prices). Tenant configuration approved by a holder of `ai.assistant.manage`; never patient data. A vertical may supply starting templates (for example dental FAQs).
- Bounded autonomy: the AI acts on its own only through platform-defined actions whose limits are enforced in code, so safety holds even if the model is hijacked.
- Propose → validate → confirm → execute: the action pattern for AI. The model proposes a structured action; code validates it; the patient (or staff member) confirms; the owning module executes it.
- Hand-off: moving a conversation from the patient assistant to the staff inbox, with a flag, a due time and a holding message to the patient.
- Prompt injection: instructions hidden in content a model reads that try to change its behaviour. Direct: in the user's own input. Indirect: in external content such as messages, form answers or notes. Treated as unpreventable at the model level and contained by capability limits.
- Output validator: deterministic code that checks every assistant reply before sending (link allow-list, no other people's identifiers, no sensitive or health text).
- AI allowance: the monthly consumption limit for AI usage per plan (Q-022 limit kind: consumption allowance).
- AI gates: the four conditions before AI is switched on for a tenant: written vendor in-region confirmation; written legal answers to questions 7 and 8; the AI proof on test data; the tenant admin's opt-in.


## Terms Added in Stage 13 (2026-10-12) — Infrastructure (PADR-055)

- Availability Zone: One or more separate data-centre buildings in a cloud region, with their own power, cooling and network. Zone redundancy protects against one building failing, not against the whole area failing (PADR-055 G).
- Cloud Region: A geographic area where a cloud provider runs several availability zones (for example AWS Mumbai, Azure UAE North). Protection against losing a whole area needs a second region in the same country (PADR-055).
- Recovery Region: The second region in the hosting country where copies of the data, images, secrets and keys already exist before an incident, so the system can be rebuilt there (PADR-055 G).
- Deployment Unit: A part of the system that is started, stopped and scaled on its own: the frontend, the backend API, each worker pool, and Keycloak. Several deployment units can come from one codebase; they are not separate services with their own databases (PADR-055 A).
- Vertical Scaling / Horizontal Scaling: Vertical scaling makes one server bigger (used first for the database); horizontal scaling adds more copies (used for the API and workers, which hold no data) (PADR-055 E).
- Production Gate: The checklist that must pass before real patient data enters the platform, including the written legal answer on the hosting country and the proofs on the chosen managed database (PADR-055 B; 06 Final Readiness Gate, Stage 13 addition).
- Owner Risk Acceptance: An explicit, recorded decision by the owner to proceed despite an open legal or security risk, with its wording, basis and conditions (for example PADR-055 B). It never replaces a written legal answer silently; it is reviewed in Stage 15.
- Portability Adapter: A small Platform-owned interface (storage, secrets, keys, email, AI, wake-up) that hides one cloud's service, so the platform can move between production targets without a rewrite (PADR-055 C).
- Holding Reply (suspension): The single automatic reply per conversation per 24 hours that a patient receives while the clinic is suspended, asking them to call the clinic (PADR-031 Stage 13 change).
