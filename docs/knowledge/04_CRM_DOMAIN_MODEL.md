# CRM Domain Model

Status:
In Discovery (core entity model PADR-014 Accepted 2026-10-06 with amendments A–E; API representation defined in Stage 06, PADR-013 — Accepted 2026-10-08; integration concepts defined in Stage 07, PADR-045 to PADR-048 — Accepted 2026-10-08; reporting concepts defined in Stage 10, PADR-052; search concepts defined in Stage 11, PADR-053 — Accepted 2026-10-11)

Important:
This is not the final domain model.

The domain model must be discovered, challenged, and validated during the architecture-learning process.

## Initial Candidate Concepts

(Historical list from project start. Superseded in part: Lead is a label/view of open Inquiries, not an entity, and Opportunity is named Deal in the core — PADR-014, Stage 01.)

- Tenant
- User
- Team
- Role
- Permission
- Contact
- Lead
- Company
- Opportunity
- Pipeline
- Stage
- Activity
- Task
- Note
- Conversation
- Campaign
- Form
- Custom Field
- Workflow
- Automation
- Integration
- Webhook
- Event
- Notification
- Audit Log

## For Each Concept Determine

- Purpose
- Ownership
- Relationships
- Tenant scope
- Lifecycle
- Business rules
- Whether it is core or configurable
- Whether it belongs to a bounded context
- Whether it should support extension/customization

## Domain Modeling Rules

Do not finalize the model based only on the initial candidate list.

The model should emerge from requirements, business processes, tenancy requirements, integration requirements, and future extensibility.

Do not create abstractions merely for the sake of abstraction.

Industry-specific entities should be evaluated separately from the generic CRM core.

---

## Stage 00 Findings (Proposed, not final)

### Layering (PADR-001, Accepted 2026-10-06)
Every concept belongs to exactly one of:
1. Core platform (generic, industry-neutral)
2. Vertical module (industry concepts and rules)
3. Tenant configuration (custom fields, labels, pipelines, role composition)
4. Integration adapter (external system models and translation)

### Additional Candidate Concepts

| Concept | Proposed layer | Notes |
|---|---|---|
| Location | Core | Unite credentials are per facility; hierarchy to resolve (Q-004) |
| Booking | Core | Generic scheduling: who, with whom, when, where, what for, status, external reference |
| Resource | Core | Bookable person or thing |
| Membership | Core | User ↔ tenant link with roles and scope |
| Custom Field Definition | Core | Type, validation, visibility, filterable flag |
| Integration Connection | Core | Per tenant (and possibly per location); credentials and sync state |
| External Reference | Core | Maps CRM IDs to external IDs |
| Workflow Definition Version | Core | Versioned, immutable once published |
| Workflow Run | Core | Pinned to one definition version; durable state and timers |
| Outbox Message | Core (infrastructure) | Follow-up work saved with the data change |
| Appointment semantics, treatments/items, insurance/TPA | Dental vertical | Insurance provider is a vertical concept, not a custom field |
| Clinical record access | Dental vertical | Registers permission `clinical_record.view` |
| Unite status codes (AAC, ACF, APH, CNR, CVI, YTC, NSW) | Integration adapter | Mapped to core booking statuses. (Superseded in Stage 03 by PADR-027: codes map to the attendee status, and the booking status follows. Annotated in Stage 04.) |

### Generic Booking Test
The core Booking must fit at least these without new core columns: dental appointment, property viewing, salon booking, physiotherapy session. Validate on paper against a second vertical before building (Stage 03).

### Questions for Stage 01 / 03
- Is Lead a separate entity or a lifecycle stage of Contact?
- Tenant vs organization vs location hierarchy (Q-004).
- How does a vertical module attach to core entities (extension tables, linked entities, events)?
- Booking status model: which statuses are core, which are vertical, which are adapter mappings?
- Where does "patients a doctor treats" (relationship for authorization scope) live?

---

## Stage 01 Findings (Proposed, not final)

### Core CRM entity model (PADR-014, Accepted 2026-10-06 with amendments A–E)

| Concept | Layer | Owns | Notes |
|---|---|---|---|
| Contact | Core (Relationships) | Person identity, phones (raw + E.164), consent, External References | One per person per tenant; phone is never a unique key |
| Conversation | Core (Messaging) | Channel thread, first-touch attribution until an Inquiry exists | Created immediately on inbound message |
| Inquiry | Core (Pipeline) | One interest: attribution, preferred location, stage, outcome, assignee | "Lead" is a label/view |
| Deal | Core (Pipeline) | Priced proposal, expected value, stage, won/lost | Dental: Treatment plan |
| Booking | Core (Scheduling) | Operational appointment; location authoritative here | May exist without Inquiry or Deal |
| Revenue record | Core (Pipeline) | Normalized invoice lines and reversals from the system of record | Read-only mirror |
| Task | Core | Follow-up work with assignee, due time, related records | CR-020 |
| Service catalogue | Core (Scheduling) | Generic services / line items | Health vertical adds CPT codes |
| Insurance / TPA | Dental (health) vertical | Coverage, policy, per-treatment applicability | Read from Unite where available |

Link invariants: same tenant and Contact; Deal from at most one Inquiry; Booking links to at most one Inquiry and at most one Deal (amendment C: carried on the Booking Attendee); every link records its method (exact / auto-matched / staff-confirmed).

### Tenant hierarchy (PADR-015)
Tenant (data owner) → Locations. Integration Connections belong to the tenant and map to one or more Locations. Contacts are tenant-scoped.

### Module boundaries (PADR-016)
Platform, Identity & Access, Relationships, Pipeline, Scheduling, Messaging, Automation, Integrations, Reporting; vertical modules alongside.

### Answers to Stage 00 questions
- Is Lead a separate entity? No. Contact + Inquiry; Lead is a label/view.
- Tenant hierarchy (Q-004): PADR-015.
- How a vertical module attaches to core entities: still open (Stage 03).
- Booking status model: core statuses fixed; vendor codes mapped in adapters, platform-owned (for example, Unite AAC is not "confirmed"). Vertical statuses: Stage 03.
- "Patients a doctor treats" relationship for authorization scope: still open (Stages 03, 05).

### Questions for Stage 03
- Household: core or vertical? (Q-019)
- Vertical extension mechanism for Contact, Booking, and the service catalogue.
- Second-vertical paper test of Contact / Inquiry / Deal / Booking (for example, property viewings or a salon).

---

## Stage 02 Findings (Proposed, not final)

### Data rules for every tenant-owned table (PADR-003, Accepted 2026-10-06)
- Carries tenant_id, filled from the transaction's tenant context (not set by hand), under RLS with ENABLE, FORCE, and the standard policy.
- Primary keys are globally unique (UUID), so rows can move between databases and restores match by stable ID.
- No foreign keys or joins across tenants; links between records require the same tenant (already a PADR-014 invariant).
- Unique constraints include tenant_id (uniqueness is per tenant, never global). (Stage 07: the platform routing table is the one recorded exception, because it is platform data, not tenant data — PADR-003 Stage 07 note.)
- Files are referenced through a file record in PostgreSQL; storage paths carry the tenant ID.

### Platform and access concepts

| Concept | Layer | Owns | Notes |
|---|---|---|---|
| Tenant | Core (Platform) | Identity, state (provisioning / active / maintenance), plan, regional deployment | Further states (suspended, offboarding): Q-026 (resolved by PADR-031) |
| Plan | Core (Platform) | Default quota values | Platform-defined, not tenant-configurable |
| Quota override | Core (Platform) | Per-tenant adjustment within plan bounds | Set by operator; visible to tenant admin (PADR-022) |
| Usage counter | Core (Platform) | Current usage per quota | Checked before bulk operations start |
| Membership (extended) | Core (Identity & Access) | Adds: kind (staff / operator support), expiry time, reason, ticket reference, approved by, operator location | Temporary memberships for support (PADR-023); break-glass for members is a scope grant (Stage 05) |
| Operator access request | Core (Identity & Access) | Requested tenant, reason, ticket, approval state, emergency flag, second approver | Visible to the tenant |
| Integration Connection (extended) | Core (Integrations) | Adds: health state, last success time, named owners | PADR-020 |
| Role and stage templates | Core (Platform) | Versioned platform templates copied into a tenant at provisioning | Never cloned from another tenant |
| Restore marker | Core (infrastructure) | Flag on writes made during a restore | Ignored by automations, outbox, events |
| Sub-processor register | Operations (not a tenant record) | Vendor, data processed, location, legal basis | PADR-024 |

### Answers and open items
- Cross-tenant work is limited to scheduling metadata (identifiers, tenant_id, status, due time) through the dispatcher role; processing is always per tenant (PADR-019).
- Tenant data export must cover the related record sets and files (PADR-021); its format is a Stage 03 data question.

### Questions for Stage 03
- Tenant export format and the related record set for each core entity (what must travel together).
- Soft delete, retention of at least 25 years for health data (to verify), and erasure (Q-010, Q-025).
- Which tenant lifecycle states beyond provisioning, active, and maintenance exist, and what happens to data on exit (Q-026).

---

## Stage 03 Findings (Proposed, not final — 2026-10-01)

### Vertical extension (PADR-026)
Five mechanisms: A core field, B 1:1 extension table, C linked vertical entity, D tenant custom field, E existing core primitive. Dependencies point from vertical to core only; the core never calls a vertical to compute a core value. Worked examples:

| Need | Placement | Reason |
|---|---|---|
| Insurance coverage (many per patient, validity) | C — health vertical entity, 1:N from Contact | Own identity and history; Unite may be the system of record |
| TPA approval (pending / approved / rejected, per treatment) | C — second health vertical entity, 1:N from Coverage, linked to Deal or Booking service line | Own states |
| Visit type (new / follow-up / emergency) | A + E — core booking type (tenant list); duration from service catalogue; reminder = workflow condition | Exists in every industry; B would make Scheduling call the vertical |
| Employer name (one tenant) | D — custom field; link to core Company if billed or reported on | One tenant's need |

### Second-vertical paper test (PADR-014 Stage 03)

| Core entity | Property agency result |
|---|---|
| Contact | Fits: buyer, seller |
| Conversation | Fits |
| Inquiry | Fits: the buyer's need, not a listing; seller intake is a separate Inquiry |
| Deal | Fits with gap: multi-party (seam: Deal Party) |
| Booking | Fits with gaps: subject (seam: subject link); group bookings (PADR-027) |

### Booking (PADR-027)

| Concept | Layer | Owns | Notes |
|---|---|---|---|
| Booking | Core (Scheduling) | Time, Location, booking type, booking status (scheduled / cancelled / held), cancellation reason, capacity | Session-level |
| Booking Attendee | Core (Scheduling) | Contact, role, attendee status (pending / confirmed / attended / no_show / cancelled), links to Inquiry and Deal (approved 2026-10-06); cancellation reason (Stage 06 refinement) | Per-person confirmation and attendance |
| Booking Resource link | Core (Scheduling) | Resource, role | Availability checked for every linked Resource |
| Confirmation attempt | Core (activity) | Attempt result (for example unreachable) | Not a status |
| Raw vendor code + process state | Integrations | Unite code, PADR-005 process state | Unmapped code → needs_attention + alert |

### Relationships (PADR-028)

| Concept | Layer | Notes |
|---|---|---|
| Contact Point | Core (Relationships) | Normalized phone / email linked to many Contacts; "shared" derived. Build in v1 |
| Contact Relationship | Core (Relationships) | Platform-defined types; guardian_of ends at majority. Seam (Launch Scope Decision: linking UI Build for launch) |
| Household | Derived view | Not stored (resolves Q-019) |
| Deal Party | Core (Pipeline) | Seam (PADR-014 amendment A) (Launch Scope Decision: Build for launch) |
| Subject link | Core (Pipeline/Scheduling) to vertical entities | Seam (PADR-014 amendment B) (Launch Scope Decision: Build for launch) |
| Service Relationship | Core (Identity & Access) projection | Resource, Contact, source, validity; seam (PADR-033) (Launch Scope Decision: Build for launch) |
| Resource ↔ Membership link | Core (Identity & Access) | Needed for relationship scopes |

### Deletion, retention and erasure (PADR-029)

| Entity or case | "Delete" means |
|---|---|
| Booking | Cancelled (status) |
| Inquiry, Deal | Closed lost with reason |
| Duplicate Contact | Merge; loser kept as redirecting tombstone; consent withdrawal wins |
| Erasure request | Anonymize; erasure ledger in the live database |
| Legal retention applies | Retention hold, re-evaluated from last procedure |
| Accidental mass deletion | Mass-deletion alert → PADR-021 restore |
| General deleted_at column | Not adopted |

### Related record sets (PADR-030)
- Travel with a Contact: Inquiries, Deals where primary, Booking Attendee rows, consent, External References, contact-point links, relationship links whose other end exists, Tasks.
- Own units (never cascaded from a Contact): Conversation, Company, multi-party Deals.
- Referenced by ID: configuration (stages, lists, roles), Resources.
- Rebuilt: rollups, caches, service relationship projection, later search.
- Audit: append-only; never deleted by the application.
- Externally owned fields: re-fetched after restore.
- Erased IDs: skipped.

### Tenant lifecycle (PADR-031)
States: provisioning → active ⇄ suspended → offboarding → deleted. Maintenance is a mode. One per-tenant pause primitive. Deleted leaves a tenant tombstone. Offboarding ends with nothing retained by the platform (retention met by the tenant's export and the system of record), except a legal hold confirmed by counsel.

| Concept | Layer | Notes |
|---|---|---|
| Tenant (extended) | Core (Platform) | Lifecycle state, modes (maintenance), pause flag |
| Tenant tombstone | Core (Platform) | Blocks restore/re-provisioning of a deleted tenant |
| Erasure ledger | Core (Platform) | Live database only; read by restore and import |
| Import review queue | Core (Relationships) | Owner, aging alert, go-live threshold |
| Import archive | Core (Platform) | Raw source rows, read-only |

### Data migration (PADR-032)
A previous CRM's lead → Contact (deduplicated conservatively) + Inquiry (never deduplicated). Imported attribution kept with provenance. Unmapped fields → placement checks or import archive.

### Module data ownership and Reporting reads (PADR-016 Stage 03 note, PADR-034)
Reporting reads published, versioned read views of each module; events are freshness signals only; no reads of other modules' tables.

### Answers to earlier questions
- Vertical extension mechanism: PADR-026.
- Second-vertical paper test: done; three gaps, all resolvable without vertical columns.
- Booking status model: PADR-027 (booking status, attendee status, process state; adapter mappings with raw code).
- Household (Q-019): derived view (PADR-028).
- Soft delete (Q-010): not adopted as a general column (PADR-029).
- Export format and related record sets: PADR-030.
- Tenant states and offboarding (Q-026): PADR-031.
- Data migration model (Q-020): PADR-032.
- "Patients a doctor treats": service relationship projection (PADR-033).

### Questions for later stages
- Stage 04: booking type list and other tenant-managed lists as configuration; custom field rules for vertical extension tables.
- Stage 05: guardian access and disclosure; break-glass for existing members; retention and erasure legal rules (Q-025, Q-029); Deal Party visibility. (Answered in Stage 05 findings below.)
- Stage 06: merge redirects, multi-attendee Bookings and subject links in the API. (Answered in Stage 06 findings below.)
- Stage 07: Unite status mapping details; PIN uniqueness (Q-008); Ledsak export contents (Q-031). (Answered in Stage 07 findings below, except Q-008 and Q-031, which wait for the vendor and tenant.)
- Stage 08: events as freshness signals; restore marker and consumers.

---

## Stage 04 Findings (Proposed, not final — 2026-10-06)

### Configuration concepts

| Concept | Layer | Owns | Notes |
|---|---|---|---|
| Custom Field Definition | Core (Platform) | Entity type, immutable ID and key, label, type, validation, required, options (with retired flag), filterable, data classification, erasure class, visibility permission, version | Versioned; changes audited (PADR-004) |
| Custom field values | Owning module (core or vertical) | JSONB column on the owning table, keyed by field ID; option IDs, never labels | Validated through Platform's interface (PADR-016 Stage 04, approved 2026-10-06) |
| Field Catalogue | Core (Platform) | Field references for core, vertical and custom fields | Used by conditions, filters, views, API, export, read views (PADR-036) |
| Typed index table | Core (Platform), derived | Typed copies of filterable values | Seam with build triggers; rebuilt after restore (PADR-004) (Launch Scope Decision: Build for launch) |
| Audit value table | Core (Platform) | Old and new values of audited field changes | Erasable by the erasure role only (PADR-029) |
| Tenant-managed list | Owning module | Tenant values for T and T→P lists (booking type, lost reason, source, Deal Party role) | Classification rule in PADR-017 Stage 04 |
| Mapping (tenant-owned) | Core (Integrations) | Tenant's mapping of its own form questions, answers and VisitTypes to CRM fields and lists | PADR-037 |
| Unmapped value | Core (Integrations) | Raw value kept with the record for re-mapping | Tenant admin alerted (PADR-037) |
| Tenant parameter version | Core (Platform) | Bounded value, version and effective date | Stored with every decision it produces (PADR-038) |
| Message category | Core (Messaging) | reply / transactional / deferrable on every outbound message | PADR-035 |
| Contact-time preference | Core (Relationships) | Preferred windows for deferrable messages | Seam (Q-036) (Launch Scope Decision: Build for launch) |

### List-value classification (PADR-017 Stage 04)

| List | Class | Reason |
|---|---|---|
| Outcome (open / won / lost) | P | Platform metrics |
| Booking status, attendee status | P | Platform computes from them |
| Booking cancellation reason (patient / clinic / rebooked) | P | Funnel and rebooking guard compute from "rebooked" |
| Contact relationship type | P | Changes access and disclosure |
| Message category | P | Consent and preference rules |
| Inquiry source | T→P | Platform reports by source category; tenants need finer values |
| Booking type | T | Nothing outside tenant workflows and filters depends on it |
| Inquiry lost reason | T (plus platform-reserved "inactivity") | Explanation only; inactivity is produced by the platform rule |
| Deal Party role | T; vertical-defined where a vertical computes from it | PADR-014 amendment A |

### Placement worked examples (PADR-017 Stage 04)

| Request | Placement | Check |
|---|---|---|
| "Referred by" free-text field + referral report | Core Referrer link to Contact or Company | 1 (2 confirms) |
| "Preferred contact time" + automation | Core contact preference applied by Messaging to deferrable messages | 4, 2 |
| "Carer" relationship type | New core type authorized_representative_of (proposed); v1: contact point on patient's Contact | 2, 4, 1 |
| "Medical alerts" free-text, doctors only | Redirect to Unite; never a tenant custom field | 3 |
| "Follow-up date" | Task due time | 1 |
| Policy number field in many tenants | Promotion to health vertical Insurance Coverage | 4 |

### Custom field lifecycle (PADR-004 Stage 04)
- Rename label: allowed. Change of an option's meaning: retire and add.
- Type change: lossless conversions in place; otherwise new field + migration (per tenant, batched, verified, no business events).
- Deletion: Active → Archived (restorable) → Purged; dependency report first; conditions fail closed; API writes rejected; keys never reused.
- Promotion: platform decides, tenant confirms mapping, system of record wins, provenance kept.

### Questions for later stages
- Stage 05: field visibility permission set and enforcement point; authorized representative (Q-034); operator metadata access (Q-035); erasure basis for audit values (Q-029). (Answered or carried in Stage 05 findings below.)
- Stage 06: custom field ID + label in API; archived-field errors and deprecation period; custom-field namespace. (Answered in Stage 06 findings below.)
- Stage 07: Meta lead form payload identifiers; Unite VisitType configuration (Q-015 item 10). (Meta answered in Stage 07 findings below; VisitType waits for the vendor.)
- Stage 09: conditions via field references; fail-closed conditions; shared-contact-point preference.
- Stage 10: referral credit vs first-touch (Q-033); parameter versions and cohort maturity on dashboards.
- Stage 13: guardrail values; btree_gin; planner statistics.

---

## Stage 05 Findings (Proposed, not final — 2026-10-06)

### Identity and access concepts (Identity & Access module unless stated)

| Concept | Layer | Owns | Notes |
|---|---|---|---|
| User (identity) | Core, authenticated by the identity provider | Global person; link to the identity provider subject | No authorization data at the provider (PADR-039) |
| Session | Core | Server-side session bound to one tenant; overall and inactivity timeouts; device lock state | Cookie references it; Membership re-checked per request (PADR-039, PADR-019) |
| Membership | Core | User ↔ tenant; kind (staff / operator support); expiry for temporary ones | PADR-010, PADR-023 |
| Role | Tenant configuration over core | Name and the set of permissions it contains | Copied from vertical templates at provisioning; carries no Location (PADR-040) |
| Role Assignment | Core | Membership + Role + scope (Location, or a platform scope type) | Avoids role per Location (PADR-040) |
| Permission catalogue | Platform and vertical code | Permission definitions (revenue.view, export, clinical_record.view, retention.manage, retention_hold.view, sensitivity tiers) | Tenants never create permissions |
| Temporary scope grant (break-glass) | Core | Extra scope on an existing Membership with reason, expiry, audit | Seam until Q-030 (PADR-007 Stage 05 note) (Launch Scope Decision: Build for launch) |
| Operator access request | Core | Tenant, reason, ticket, operator location, approval, emergency flag, second approver, notification sent | PADR-023 Stage 05 amendments |
| Escalation attempt record | Core (audit) | Denied grant attempts | Notified to the tenant's other admins (PADR-040) |
| Service client | Core | Tenant-owned non-human identity for integration API access | Credentials never belong to a person (PADR-041); details PADR-044 (Stage 06) |
| Connection credentials | Core (Integrations) + secret store | Per-connection vendor credentials | Readable only inside the tenant transaction (PADR-041) |
| Audit log | Core (Platform) | Logins, MFA events, patient-record views, permission grants, operator access, retention-hold views | Append-only (PADR-030, PADR-024 Stage 05) |
| Retention decision | Core (Platform) | Erasure vs hold decision, decided by, reason | retention.manage (PADR-042) |
| Objection record | Core (Relationships) | Minimal record of an objection or marketing withdrawal | Kept after erasure (PADR-042) |

### Access rules for relationships (PADR-028 Stage 05, PADR-040)

| Relationship | v1 access | When built |
|---|---|---|
| Spouse, household member, Deal Party, group attendee | None to each other's records | Unchanged |
| Guardian of a minor | None automated; staff verify and assist | Appointment messages and actions for the minor; ends at majority; fails closed without date of birth (Q-028) |
| Authorized representative of an adult | None automated; staff assist; reminders via a contact point on the patient's Contact at the patient's request | Depends on legal advice (Q-034) |
| Treating doctor (service relationship) | Not built | Relationship scope type + break-glass scope grant (Q-030, PADR-033) |

(Launch Scope Decision 2026-10-07: guardian linking and treating-doctor scopes are Build for launch; representative access stays blocked by Q-034.)

### Answers to earlier questions
- Guardian access and disclosure: no automated access in v1; rules for when it is built recorded (PADR-028 Stage 05 note).
- Break-glass for existing members: a temporary scope grant on the existing Membership; seam until Q-030.
- Retention and erasure roles: PADR-042 (legal basis still open, Q-025, Q-029).
- Deal Party visibility: parties never see each other's data.
- Operator metadata access (Q-035): per-tenant anonymous statistics.
- Scope placement: on the Role Assignment.

### Questions for later stages
- Stage 06: service clients and API tokens; token scopes as platform permissions; forbidden-filter error; tenant from the token, never from the host. (Answered in Stage 06 findings below.)
- Stage 07: per-connection credentials in the secret store; inbound webhook verification. (Answered in Stage 07 findings below.)
- Stage 09: workflow permissions (who may build or activate workflows that send messages or export).
- Stage 12: AI retrieval with the requesting user's effective scope.
- Stage 13: identity provider product (Q-037); key-management and secret-store services.

---

## Stage 06 Findings (Proposed, not final — 2026-10-07)

### API and integration concepts

| Concept | Layer | Owns | Notes |
|---|---|---|---|
| Idempotency record | Core (Platform) | Tenant, client, key, request fingerprint, status, stored response, expiry | Written in the same transaction as the create or action; tenant-owned under RLS; kept 24 h (Q-039) (PADR-013 Stage 06) |
| Change entry | Core (Platform) | Position (assigned after commit), resource type, record id, change type, version, origin, time, merged_into | No field values or personal data; retention window (Q-039) (PADR-043) |
| Feed sequencer state | Core (Platform) | Last assigned position per tenant | Discovered through crm_dispatcher (PADR-019) |
| Webhook endpoint | Core (Integrations) | URL (HTTPS), owner, health state, signing scheme, active keys | Per tenant; paused with the tenant's pause primitive (PADR-043) |
| Webhook subscription | Core (Integrations) | Endpoint, resource types, change types | Thin deliveries; delivery mechanics Stage 08 |
| Webhook signing key | Core (Integrations) + secret store | Ed25519 key pair or HMAC secret, validity window | Rotation sends two signatures during the overlap (PADR-041 Stage 06) |
| Service client (extended) | Core (Identity & Access) | Name, owner (accountable person), purpose, credential metadata (public key or secret hash), status, Role Assignment | Never owned by a person (PADR-044) |
| Third-party app | Core (Identity & Access, platform-level registry) | App identity, redirect URIs, requested permissions | Registered by the platform; not tenant data |
| Third-party app grant | Core (Identity & Access) | Tenant, app, approving admin, granted permissions (≤ admin's), status | Revocable by the tenant; becomes a service client for authorization (PADR-044) |
| Access token | Identity provider or CRM authorization server | Client, tenant, grant, expiry | Carries no permissions; 15 min (Q-039) |
| API usage counter | Core (Platform) | Requests per tenant and per client per period | Visible to the tenant admin (PADR-022 Stage 06) |

### How core concepts appear in the API (PADR-013 Stage 06)

| Domain concept | API shape | Notes |
|---|---|---|
| Booking | `/bookings/{id}` with `attendees[]`, `resources[]`, `subjects[]`, `external_references[]` | `status` only scheduled / cancelled / held; `starts_at`/`ends_at` in UTC plus the Location's time zone |
| Booking Attendee | Sub-resource `/bookings/{id}/attendees/{attendee_id}` | Contact reference, role, attendee status, cancellation reason, `inquiry`, `deal`; cancel is an action |
| Deal Party, subject link | Sub-resources of Deal (and Booking for subjects) | Changed through their own endpoints, never by patching an array |
| External Reference | Read-only `external_references[]` on the record | `system`, `connection_id`, `external_id`, `raw_status`, `sync_state` (CR-041, PADR-005) |
| Custom field values | `custom_fields` object keyed by field key | `{ field_id, value, option { id, label } }`; definitions endpoint per entity type (PADR-004 Stage 06) |
| Vertical entity | Own resource under a vertical namespace (for example `/health/insurance-coverages`) | B-type attributes as a named sub-object on the core resource (PADR-026 Stage 06) |
| Merge tombstone | GET → 301 to the survivor; writes → 409 `record_merged` | Never applied to the survivor automatically |
| Erased Contact | 410 `record_erased` while in the erasure ledger, then 404 | No personal data in the response |
| Record in another tenant | 404 identical to unknown | Lookups run inside the caller's tenant (PADR-003 Stage 06) |
| Record under retention hold | 404 to callers without retention_hold.view; feed `removed_from_scope` | PADR-042 Stage 06 |

### Answers to earlier questions
- Stage 03/04/05 questions for Stage 06 (merge redirects, multi-attendee Bookings, subject links, custom field ID + label, field-definitions endpoint, archived-field errors and deprecation, service clients, token scopes, forbidden filters, tenant from the token): answered in PADR-013 Stage 06, PADR-043, PADR-044 and the Stage 06 notes on PADR-004, 019, 029, 036.
- Attendee-level cancellation reason: added (PADR-027 Stage 06 refinement).

### Questions for later stages
- Stage 07: Unite adapter writes change entries with origin `sync`; source submission IDs as External References with per-tenant uniqueness; reschedule through Unite's full-replace update; third-party platforms named in Q-040. (Answered in Stage 07 findings below, except Q-040, which is unanswered.)
- Stage 08: sequencer claim mechanics; webhook delivery, retries, endpoint health.
- Stage 10: commission report if approved (Q-041); lifetime value; owner-level cross-tenant reporting.
- Stage 13: API values (Q-039); OAuth authorization server choice (Q-037).

---

## Stage 07 Findings (Proposed, not final — 2026-10-07)

### Integration concepts (Integrations module unless stated)

| Concept | Layer | Owns | Notes |
|---|---|---|---|
| Routing entry | Platform data (not tenant data) | System, external account ID (Meta Page ID, WhatsApp phone number ID), connection ID, tenant ID, status | GLOBAL unique on active entries; written only at connect time after vendor authorization; read by a narrow router role (PADR-045) |
| Inbox item | Core (Integrations), tenant-owned | Vendor event identifiers, received time, raw verified payload, processing state | Written after signature check and routing; processed asynchronously and idempotently (PADR-045) |
| Parked notification | Platform data | Identifiers only (no personal data), received time | Unroutable notifications; age alert to platform operations (PADR-045) |
| Hosted form | Core (Integrations), tenant configuration | Publishable form key, allowed origins, field mapping, abuse limits | Browser forms never hold a service-client secret (PADR-045) |
| Polling schedule | Core (Integrations), operational | Connection, Location, window, interval, next run | Discovered by crm_dispatcher (PADR-019, PADR-046) |
| Snapshot fingerprint | Core (Integrations), derived | External ID, hash of vendor-owned fields, last seen time, missing counter | Rebuilt after restore, never exported (PADR-046, PADR-030) |
| External operation | Core (Integrations) | Kind (create / cancel / reschedule), target, requested change, state, attempts, fresh-read snapshot, correlation ID, requester | One at a time per external record (PADR-047) |
| Rebook link candidate | Core (Integrations → Scheduling/Pipeline) | Old and new appointment, match facts, decision (auto / staff), reason set | Strong match auto-links; weaker goes to a staff queue (PADR-046) |
| Connection (extended) | Core (Integrations) | Adds: kind-specific health (Unite last complete snapshot per Location; Meta fetch status; WhatsApp number status and quality) | PADR-020 Stage 07 |
| WhatsApp template | Core (Messaging), tenant configuration synced from Meta | Name, language, parameters, platform category, Meta category and status, quality | Effective category = stricter of the two (PADR-048) |
| Customer service window | Core (Messaging), derived per Conversation | Expiry time (24 h after the last inbound message) | Decides free-form vs template (PADR-048) |
| Message delivery status | Core (Messaging) | Sent / delivered / read / failed per outbound message | A failed transactional message becomes a staff task with the booking's deadline |

### Sync states on External References (PADR-005, PADR-046, PADR-047)

| Sync state | Meaning | Booking / attendee status changed? |
|---|---|---|
| requested, submitting | Operation queued or in flight | No |
| outcome_unknown | Timed out; reconcile before any retry | No |
| applied_in_external (approved 2026-10-08; replaces created_in_external) | Vendor confirmed the operation by re-fetch | Follows the vendor |
| confirmation_sent | Patient told, once | No |
| missing_in_external | Record vanished from complete snapshots; staff confirm | No (never inferred as cancelled) |
| needs_attention | A person must decide (conflict, unknown code, unconfirmed absence, weak match) | No |

### How each source enters the core (PADR-016 Stage 07 note)

| Source | Becomes | Through | Change-feed origin |
|---|---|---|---|
| Unite appointment change | Booking update (Unite-owned fields) | Scheduling interface | sync |
| Unite appointment created in Unite | Booking without Inquiry link (until linked) | Scheduling interface; Relationships for identity | sync |
| Unite invoice | Revenue record | Pipeline interface | sync |
| Meta lead | Contact (identity resolution) + Inquiry with first-touch attribution | Relationships, Pipeline | integration |
| Website / hosted form | Contact + Inquiry | Relationships, Pipeline | integration |
| Inbound WhatsApp message | Message on a Conversation (identity resolution; shared-number hold) | Messaging, Relationships | integration |

### Answers to earlier questions
- Unite status mapping details: PADR-027 mapping confirmed; CVI carries no reason (rebooked set only by a link); an absence is never a cancellation (PADR-027 Stage 07 note).
- Meta lead form payload identifiers: answers keyed by field ID (`field_data[].name`), never by label; mapping slots per (connection, form, field) (PADR-037 Stage 07, R-013).
- Per-connection credentials and inbound webhook verification: PADR-041 Stage 07 note, PADR-045.
- Source submission IDs as External References with per-tenant uniqueness: PADR-045.
- Reschedule through Unite's full-replace update: PADR-047.
- Still waiting: PIN uniqueness (Q-008, vendor), VisitType IDs (Q-015 item 10, vendor), Ledsak export contents (Q-031, tenant), treatment plans from Unite (Q-021).

### Questions for later stages
- Stage 08: claim and scheduling mechanics for inbox processing, polling schedules, external operations and the sweep (one queue choice with the outbox, Q-013); delivery status handling as events.
- Stage 09: held reminders for `missing_in_external`; the grace hold as a trigger condition; the cancel-and-recreate guard reading the attendee reason rebooked.
- Stage 10: attribution with rebook links and late links (rollup rebuilds); WhatsApp click-to-chat referral data.
- Stage 13: polling values, rate limits per vendor, WhatsApp volume per plan (Q-022, Q-039).
- Stage 16: Unite proof on test data; Meta and WhatsApp onboarding requirements; Q-040 platform listings.

---

## Stage 10 Findings (Proposed, not final — 2026-10-08)

Note: Stages 08 and 09 added no new domain entities beyond the work item (PADR-049, a Platform infrastructure record) and the existing Workflow Definition Version and Workflow Run (PADR-051).

### Reporting concepts (Reporting module unless stated)

| Concept | Layer | Owns | Notes |
|---|---|---|---|
| Rollup row | Core (Reporting), derived | Rollup key (kind, definition version, period, Location, source category or referrer, dimensions), counts and sums per currency, data as of | Tenant-owned under RLS; rebuilt from read views; never exported or restored (PADR-052, PADR-030) |
| Dirty key / recompute item | Core (Platform work queue) | Rollup key, `target_lsn`, state | One pending item per key; pool (d) (PADR-049 Stage 10 note) |
| Rollup definition | Platform code | Metric definition and version | Core metric (PADR-017 check 2); a new version triggers rebuilds |
| Referral month | Core (Reporting) | Month, state (open / closed), closed by, frozen counts per referrer (enquiries, booked, attended; new and existing), revenue figures, contributing Inquiry and Booking IDs, adjustment lines | Never rewritten after close; no rates, amounts or payment data (Q-041 and its clarification) |
| Run facts | Core (Automation), published read view | Run, workflow version, record, outcome, steps dropped, actions emitted | IDs only; kept 13 months (PADR-052) |
| First-touch attribution (extended) | Core (Messaging on Conversation; Pipeline on Inquiry) | Adds: Meta ad, ad set, campaign, form, organic flag; WhatsApp referral (source type, source ID, URL, headline, click ID) | Click ID is personal data, erased with the person (PADR-029 Stage 10 note) |
| Inquiry close reason (extended) | Core (Pipeline) | Reason category: staff reason / inactivity (rule version) / automation (workflow and version) | Reported in the funnel (PADR-038, PADR-051) |

### Metric definitions (PADR-052)

| Metric | Definition |
|---|---|
| Inquiries (cohort) | Inquiries created in the month, by first-touch source category and Location |
| Booked | Inquiries with at least one linked Booking Attendee |
| Attended | Inquiries with at least one linked attendee whose status is attended |
| Invoiced revenue | PADR-018 chain revenue, split by link method and provenance; unattributed as its own row |
| By referrer | The same metrics for Inquiries with a Referrer; never added to the by-source totals (Q-033) |
| Lifetime value | All of a Contact's invoices by the source and month of their first captured Inquiry |
| Referral counts | Per referrer and month, activity basis: enquiries created, first bookings made, first attendances; each split new / existing patient; revenue for revenue.view holders (Q-041 clarification, Q-045 resolved) |
| Staff activity | Changes with origin `user` only |

### Answers to earlier questions
- Stage 04: referral credit vs first-touch (Q-033) — decided by the owner: separate credit; parameter versions and cohort maturity on dashboards — PADR-052.
- Stage 06: commission report (Q-041) — referral counts only, locked monthly; lifetime value — PADR-052; owner-level cross-tenant reporting — portfolio view through owner-granted Memberships.
- Stage 07: attribution with rebook links and late links — old and new keys marked dirty; WhatsApp click-to-chat referral data — R-016, PADR-052.

### Questions for later stages
- Stage 11: drill-down lists from dashboards use the normal list and search API with the viewer's scope; search over Inquiries by attribution fields.
- Stage 12: AI summaries of dashboards read the same rollups under the viewer's scope and permissions.
- Stage 13: replica lag and the managed service's support for the replay functions; rollup storage and recompute throughput.
- Stage 16: dashboard and report build order.

---

## Stage 11 Findings (Proposed, not final — 2026-10-11)

### Search concepts

| Concept | Layer | Owns | Notes |
|---|---|---|---|
| Search row | Core (Platform), derived | Tenant, entity type, record ID, visibility tier, normalized name keys, trigram text, full-text vector, phone digits (and reversed), typed external identifiers (Unite PIN with clinic), scope attributes (Location IDs), held flag | Written through Platform's interface in the owning module's transaction; rebuilt after restore; never exported (PADR-053, PADR-030) |
| Variant dictionary | Platform data | Name variants → key, version | Platform-owned; a new version rebuilds search rows (PADR-053) |
| Searchable flag | Core (Platform), on the field definition | Whether a text custom field enters search | Default off for sensitive and health (PADR-053) |
| Erasure review list | Core (Platform) | Record IDs whose free text mentioned an erased person | Holds no name; owner: retention.manage holders (PADR-029 Stage 11 note) |
| Recent records | Core (per user) | Record IDs only | Access checked at display time; no query history (PADR-053) |

### Unite patient identity (vendor answer 2026-10-10)

| Fact | Consequence |
|---|---|
| PIN unique per clinic, not per group | Patient External Reference keyed by (connection, Unite clinic ID, PIN); PIN strong match only within the same clinic (PADR-015 Stage 11 note, PADR-032 Stage 11 change) |
| PatientSearch by mobile, Emirates ID or name; date of birth returned | Date of birth usable in import matching and guardian age rules; Emirates ID never stored or used at launch |
| Reschedule in Unite keeps the appointment ID | Moves keep their attribution links; rebook linking only for cancel-and-create |

### Answers to earlier questions
- Stage 10: drill-down lists use the normal list API with the viewer's scope; Inquiry attribution filters are by ID (PADR-053, PADR-013 Stage 11 note).
- Stage 03: retention-hold records hidden from search; erasure reaches the search table (PADR-053).
- Q-008 (PIN uniqueness): answered by the vendor (above).

### Questions for later stages
- Stage 12: AI retrieval reads through the same search layer, tiers and enforcement point; embeddings, if any, follow PADR-053's engine rules (UAE, derived, erasure propagation).
- Stage 13: index type, thresholds and latency target; Arabic word characters and extension availability on the managed service.
- Stage 16: search proof on test data; Unite proofs (Q-046).


---

## Stage 12 Findings (Proposed, not final — 2026-10-12)

### AI concepts (PADR-054)

| Concept | Layer | Owns | Notes |
|---|---|---|---|
| AI gateway | Core platform capability (Platform) | Allow-list use, metering, token caps, no-logging rule | Every model call; UAE-only; fails closed (CR-113) |
| Allow-list entry | Platform data (deployment configuration) | Exact model or deployment ID, vendor, confirmation reference, last contract-check result | Changed only by reviewed deployment; never tenant configuration |
| Assistant actor | Core (Identity & Access), one per tenant | Fixed action list | Bound per conversation to one resolved Contact; tenants cannot grant it anything |
| Assistant module | Core module (new) | Knowledge set, assistant conversation state, action proposals, hand-off decisions | Sends only through Messaging, so Messaging still never decides by itself to send (PADR-016) |
| Knowledge set entry | Tenant configuration (content), approved by `ai.assistant.manage` | Question topic, approved answer text, language, status | Never patient data; a vertical may supply templates (dental FAQs); changes audited |
| Action proposal | Assistant, transient | Proposed action, target, parameters, validation result | Never executed without validation; patient-affecting actions need the patient's confirmation |
| AI interaction record | Platform, operational | IDs, feature, deployment ID, prompt template version, token counts, outcome, validation results | No content; kept 90 days; not exported |
| AI usage meter | Platform (quotas, PADR-022) | Usage per tenant per month | Monthly allowance per plan (Q-022) |
| Hand-off | Assistant → Messaging (staff inbox) | Reason, due time, window-close time | Patient gets a holding message (CR-120) |

### Placement under the five layers
- Core platform capabilities: AI gateway, assistant actor, action pattern, output validator, hand-off, metering.
- Tenant configuration: knowledge set content, which AI features are on, the AI allowance shown per plan (values platform-defined).
- Domain/business logic: which actions exist (book, reschedule, cancel, confirm own appointment), validated through Scheduling's commands and the PADR-047 path.
- Reusable platform capabilities: the same gateway and action pattern serve staff assist and the patient assistant, and future channels.
- Vertical-specific modules: dental knowledge-set templates and dental intent categories; no AI logic in the core is dental-specific.

### Answers to earlier questions
- Stage 10: AI summaries of dashboards read the same rollups under the viewer's scope; the model only phrases the figures (PADR-054 G).
- Stage 11: AI retrieval reads through the search layer, tiers and enforcement point; no embeddings at launch (pgvector seam under PADR-053 rules).

### Questions for later stages
- Stage 13: AI provider and deployment with written in-region confirmation (Q-048); GPU availability in UAE regions; pool (e) sizing; AI allowance values.
- Stage 14: AI proof on test data (prompt-injection suite, residency guard, hand-off, booking path).
- Stage 16: knowledge set seed for the first clinic (Q-049); assistant build order (last, switched off until the gates pass).
