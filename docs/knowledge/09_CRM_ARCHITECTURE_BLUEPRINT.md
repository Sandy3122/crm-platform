# CRM Architecture Blueprint (09)

Status: Development blueprint (Stage 16, completed 2026-10-15). Written from Accepted decisions only (68 Accepted, 0 Proposed). All five own-words checks are done (sections 7, 10, 13–15, 19–20 checked). Development readiness: NOT READY until the local proofs in claude/14_CRM_LAUNCH_BUILD_PLAN.md section 2(a) pass; production go-live also needs the AWS proofs in section 2(b). Decisions accepted after the first draft (PADR-062 to PADR-068, the 2026-10-15 corrections and safety additions) are summarized in the section "Additions accepted after the first draft" and govern where the body text differs.

## How to read this document

- It turns the accepted decisions (PADR-001 to PADR-068) into one readable picture. It adds no design. PADR-062 to 068 and the 2026-10-15 corrections are summarized in "Additions accepted after the first draft" near the end.
- Every section cites its decisions inline, for example "(PADR-049)". If this document and a decision record differ, the record governs and this document is corrected.
- Precedence between records: 05e > Part 2 > 05a–05d. Inside a decision, later notes (Stage note, Launch Scope note, RECORDED CHANGE, AMENDMENT) refine the original text. For the 26 decisions accepted on 2026-10-14, the consolidated reading in 05e section 4 governs (Index).
- Each section ends with its classification:
  - Build for launch — in the launch release. Older records say "v1"; it means the same (Launch Scope Decision).
  - Design the seam now — not built; the design keeps adding it cheap.
  - Not needed until measurements justify — built only when a named measured trigger fires.
  - Never — rejected on purpose.
- "Own-words check: passed …" under a heading records the Stage 16 check that covered that section.
- Standing owner rule (05e §1): legal and regulatory matters belong to the owner's team. Compliance appears here only as product mechanisms and settings. No legal question is a development gate.
- Words: tenant = the customer business, data owner and billing customer (`tenant_id`); Location = a site inside a tenant; Contact = a person the tenant serves; "client" = an API client only (PADR-060, PADR-015, PADR-044).
- Country-neutral: no country, currency, language, time zone, phone format, national ID type, regulator or vendor is hard-coded. The first customer (a three-Location dental group using the Unite EMR and WhatsApp) is an example tenant; Unite is one adapter (PADR-060).

## System at a glance

Layers (PADR-001, PADR-017, PADR-026):

| Layer | Holds | Examples |
|---|---|---|
| Core | What behaves the same in every industry | Contact, Inquiry, Deal, Booking, Conversation; outcomes; metric definitions |
| Vertical module | Industry concepts; depends on core only | Health layer (Insurance Coverage, TPA approvals); dental (`clinical_record.view`) |
| Tenant configuration | Values the platform already handles | Labels, stages, lists, custom fields, roles, workflows, locale values, availability |
| Integration adapter | One external system's model | Unite, WhatsApp Cloud API, Meta lead ads |

Modules (PADR-016, Assistant from PADR-054): Platform, Identity & Access, Relationships, Pipeline, Scheduling, Messaging, Automation, Integrations, Reporting, Assistant; vertical modules health layer and dental. One codebase, modular monolith (PADR-008).

Deployment units (PADR-055 A): frontend (static, no patient data); backend API (≥ 2 copies across zones); one worker deployment per pool — (a) external writes and transactional messaging, (b) polling, inbox, sequencer, delivery status, workflow timers, periodic scheduler, (c) outbound webhooks, (d) bulk, imports, exports, reporting recomputes, (e) AI inference with 0 copies until AI is on; Keycloak (≥ 2 copies); one PostgreSQL server holding the CRM and Keycloak databases with separate roles.

Data stores, all in the deployment's regions (PADR-060): RDS PostgreSQL 18 Multi-AZ instance (business data, work table, change feed, search table, rollups, audit, erasure ledger); object storage for files behind a Platform adapter; Secrets Manager and KMS; CloudWatch; an AWS Backup locked vault in a separate backup account (PADR-003, PADR-020, PADR-041, PADR-049, PADR-055, PADR-058, PADR-059). No cache server, broker, search engine or warehouse at launch.

External systems: booking systems of record through adapters (Unite Appointment and Finance APIs) (PADR-046, PADR-047); WhatsApp Cloud API (PADR-048); Meta lead ads (PADR-045); website forms and the hosted form endpoint (PADR-045); partner service clients, OAuth apps and webhook receivers (PADR-043, PADR-044, PADR-050); Amazon Bedrock, built and switched off (PADR-054, PADR-056); SES for staff e-mail (PADR-039); an alert channel with no patient data (PADR-059).

One production deployment serves every tenant: AWS ap-south-1 (Mumbai) primary, ap-south-2 (Hyderabad) recovery; one shared PostgreSQL with `tenant_id` and RLS. Development and test run in ap-south-1 with synthetic data only (PADR-060, PADR-003).

---

## 1. Product Architecture

- A multi-tenant, country-neutral SaaS CRM. First vertical: dental and healthcare; main market India and other countries (PADR-060).
- Launches as a complete, sellable product. Scale and infrastructure options are not customer features and wait for measured triggers (Launch Scope Decision).
- API-first: one public-grade API serves integrations, third-party apps and the CRM's own clients; the UI has no private back door (PADR-013).
- Not an EMR: clinical notes, treatment records, clinical images and invoices stay in the tenant's external system of record (05e §2.8). For a Location with no booking connection the CRM's Scheduling module is the booking system of record (PADR-061).
- Counts referrals; stores no commission rates, amounts or payments (PADR-017, PADR-052).

### Five kinds of capability on four layers (PADR-001, PADR-016, PADR-017, PADR-026)
1. Core platform capabilities: tenancy, identity, authorization, audit, work queue, change feed, API layer, locale component, search, AI gateway.
2. Tenant-specific configuration: only values the platform already handles (PADR-017 check 5).
3. Domain/business logic: Relationships, Pipeline, Scheduling, Messaging, Automation, Reporting. Fixed meanings (outcomes, statuses, metric definitions) are core, never configuration (PADR-017 check 2).
4. Reusable platform capabilities: custom fields, field catalogue, workflow engine, inbound pipeline, external operation records, rollups (PADR-004, PADR-036, PADR-045, PADR-047, PADR-051, PADR-052).
5. Vertical-specific modules: health layer and dental; the core never knows a vertical exists (PADR-026).

Integration adapters hold an external system's model and nothing else. Unite is an adapter, not part of dental; another dental tenant on another EMR reuses dental with another adapter (PADR-001).

### Placement rule (PADR-017)
Apply in order; stop at the first that decides:
1. Existing primitives can express it → map to them.
2. It changes something the platform computes or others depend on → core.
3. Another system is the system of record → integrate or redirect.
4. It behaves the same in every industry → core; industry rules → vertical.
5. Only then → tenant configuration. A custom field is the last rung.

### Naming (PADR-002)
Core names are generic and stable; verticals map industry words onto them; tenants change display labels only. One label never names two dimensions. The API uses core names in snake_case only.

### Classification
- Build for launch: the Launch Scope feature set; four layers with architecture tests; locale component and country packs (PADR-060).
- Design the seam now: further verticals through PADR-026.
- Not needed until measurements justify: microservices, Kubernetes, warehouse, search cluster.
- Never: industry columns in core tables; a generic metadata engine; tenant scripts (PADR-001, PADR-017, PADR-026).

---

## 2. System Boundaries

### Deployment boundary (PADR-060)
- One production deployment. Its whole footprint stays in its country: database, backups, files, logs and telemetry, search, workers, AI processing, recovery target. CI runners and build cache, the CloudTrail organization trail and the alert channel provider are part of it (05e §2.7 fix 10).
- Hosting location is a deployment setting, never a tenant setting (PADR-017 Stage 02).
- A sub-processor register lists every vendor that touches tenant data, with location; it is also the deletion checklist for erasure and offboarding (PADR-024, PADR-029, PADR-031).
- Vendor paths the platform cannot fully localize are recorded in the register: WhatsApp processes content briefly in Meta data centres and does not localize the contact book; Meta lead answers live in the tenant's ad account (PADR-024 Stage 07, PADR-048).

### Systems of record

| Data | System of record |
|---|---|
| Bookings at a Location with a booking connection | The external system; it wins on its fields (PADR-006, PADR-061) |
| Bookings at a Location without one | Scheduling (PADR-061) |
| Clinical records, invoices | The tenant's external system (05e §2.8) |
| Realized revenue | The finance source; none → revenue hidden (PADR-018, PADR-061) |
| WhatsApp template category | Meta (PADR-017 Stage 07) |
| Commission money | The clinic's finance process (PADR-017) |
| Staff authenticators | Keycloak; access data lives in the CRM (PADR-039) |

The CRM never merges or deletes anything inside an external system of record (PADR-029, PADR-046).

### Entry and exit points
- In: regional load balancer with WAF (PADR-055 D); public API `/v1` (PADR-013); one inbound endpoint per vendor app (PADR-045); hosted form endpoint (PADR-045); Keycloak login and OAuth (PADR-039, PADR-044).
- Out: adapters with per-connection credentials and rate limits (PADR-022, PADR-041); outbound webhooks through an egress filter and a static IP (PADR-050, PADR-055 D); the AI gateway, the only code that may call a model vendor (PADR-054 B); SES (PADR-039).

### Trust boundaries
- A vendor signature proves the sender, not the tenant; the tenant comes from the routing table (PADR-019, PADR-045).
- Everything the AI reads from outside is data, never instructions (PADR-054 E).
- Webhooks and feed entries carry no personal data; receivers fetch details with their own tenant-bound token, where authorization applies (PADR-043).

### Classification
- Build for launch: the single deployment, register, entry and exit points.
- Design the seam now: regional deployments with a global tenant directory (PADR-060).
- Never: a global edge in front of the API or any patient-data page; a CDN for static files only (PADR-055 D).

---

## 3. Bounded Contexts (modules and what each owns)

### Rules (PADR-016)
- Each module owns its tables; others use its interface (commands) or its events, never its tables in write paths. Build checks enforce this (PADR-008).
- Cross-module reads use published, versioned read views (PADR-034).
- Stage changes in reaction to events are tenant workflows, not Pipeline code (PADR-016).
- Adapters own no business data: a Unite change becomes a Scheduling command, a Meta lead becomes Relationships and Pipeline commands, a WhatsApp message becomes a Messaging command (PADR-016 Stage 07).

### Ownership

| Module | Owns |
|---|---|
| Platform | Tenants, Locations, lifecycle, pause primitive, provisioning, plan limits, locale component and country packs, custom field definitions and field catalogue, audit log, retention-hold mechanism, erasure ledger, export, per-booking timeline, work table and dispatcher, API layer (authentication, tenant transaction, rate limits, idempotency, errors, versioning), change feed and sequencer, search table and search layer, AI gateway, metering and interaction records, portability adapters (PADR-016 notes, PADR-021, PADR-022, PADR-036, PADR-042, PADR-043, PADR-049, PADR-053, PADR-054, PADR-055 C, PADR-060) |
| Identity & Access | Identities, Memberships, roles, permission catalogue, role assignments with scope, session and Membership checks, temporary Memberships, break-glass, service clients and app grants, service relationship projection, Resource-to-Membership link, assistant actor (PADR-023, PADR-033, PADR-039, PADR-040, PADR-044, PADR-054 C) |
| Relationships | Contacts, contact points, Contact relationships, consent and opt-outs, the kept objection record, phone normalization, deduplication, merges and tombstones, Contact erasure (PADR-028, PADR-029, PADR-042) |
| Pipeline | Inquiry, Deal, Deal Party, subject links, stages, outcomes, attribution and provenance, Referrer link, normalized revenue records (PADR-014, PADR-018, PADR-032) |
| Scheduling | Booking, Booking Attendee, Booking Resource link, booking type, booking and attendee status, Resource, service catalogue, availability, slot reservations (PADR-027, PADR-061) |
| Messaging | Conversations, messages, channels, delivery, message categories, contact-time preferences, 24-hour window, effective-category consent check. Never decides by itself to send (PADR-016, PADR-035, PADR-048) |
| Automation | Workflow definitions, versions, runs, triggers, actions, run history, run-facts view (PADR-051) |
| Integrations | Connections and health, adapters, External References, sync state and raw codes, external operation records, routing table (platform data), inbox, polling schedules and fingerprints, template registry, raw unmapped values, webhook endpoints and delivery state (PADR-037, PADR-045 to PADR-048, PADR-050) |
| Reporting | Rollups, dashboards, referral count report, portfolio view (PADR-034, PADR-052) |
| Assistant | Knowledge set, assistant conversation state, action proposals, hand-off decisions; sends only through Messaging (PADR-054) |
| Health layer / Dental | Insurance Coverage, TPA approvals, health sensitive-data permission / `clinical_record.view`, treatment attributes (PADR-026, PADR-036) |

### Vertical extension mechanisms (PADR-026)
New information takes one of five forms: A core field; B 1:1 vertical extension table sharing the core ID; C linked vertical entity (1:N); D tenant custom field; E an existing primitive. Dependencies point vertical → core only; the core never calls a vertical to compute a core value. Architecture tests block core-to-vertical imports and vertical columns on core tables.

### Classification
- Build for launch: all modules, health layer and dental, boundary checks.
- Not needed until measurements justify: extracting a module, on the PADR-008 triggers (resource cost, release coupling, failure isolation, team ownership, compliance boundary).
- Never: modules per table, per vertical or per vendor (PADR-016).

---

## 4. Multi-Tenancy Architecture

### Tenant model (PADR-015, PADR-060)
- Tenant = data owner and billing customer, never a site or brand. Locations sit inside it. Contacts belong to the tenant; Location is recorded on Bookings and Inquiries.
- Connections belong to the tenant and map to one or more Locations; at most one booking connection per Location.
- Isolation boundary = tenant (database-enforced, never configurable). Authorization inside it = Location, role, scope.
- Cross-tenant access only through Memberships each tenant grants; the portfolio view reads one tenant at a time (PADR-010, PADR-052).

### Isolation: shared schema, `tenant_id`, RLS plus application scoping (PADR-003)
- Roles: owner/migration role (owns tables; migrations only); `crm_app` (API and workers; owns nothing; no BYPASSRLS; cannot alter tables or policies); `crm_dispatcher` (SELECT on scheduling columns, UPDATE on work-table claim columns only, PADR-019); a router role that reads only the routing table (PADR-045); a provisioning role that creates tenants but cannot read tenant data (PADR-021).
- ENABLE and FORCE RLS on every tenant table, one standard policy `tenant_id = current_setting('app.tenant_id')::uuid`. The USING expression is also the write check, so a row for another tenant is rejected, not hidden.
- Why it is correct: the database adds the tenant predicate to every query, so a forgotten filter returns nothing instead of leaking. A table with RLS and no policy returns no rows.
- One helper sets context: `BEGIN → SET LOCAL app.tenant_id → work → COMMIT`. Plain `SET` is banned in CI because it would persist on a pooled connection. Missing context fails closed.
- Another tenant's record gets the same 404 as an unknown ID. Unique constraints include `tenant_id`; the one exception is the global routing table (PADR-003 Stage 07).
- No application process has BYPASSRLS; the application never connects as an owner, admin or `rds_superuser` member (PADR-019, PADR-055).
- CI checks policy presence and form, role grants, and a pooled connection alternating two tenants through an error and rollback (PADR-003, PADR-057 A4).

### How the tenant is chosen (PADR-019)
- Requests: from the session or token only, bound at login or switch; the Membership (or service client) is checked on every request before the tenant transaction opens.
- A subdomain or custom domain only selects which tenant to switch to in the web UI; a mismatch is rejected. API calls accept no tenant selector; a mismatching header gets 400.
- Never from the requested record.
- Background work: discovery by `crm_dispatcher` (identifiers and claim columns only), then processing in a new transaction under the item's tenant with normal RLS.
- Inbound webhooks: the router resolves the tenant from the signed payload's account ID through the routing table, then writes to that tenant's inbox (PADR-045).
- A write for the wrong tenant is rejected by the policy, rolled back, logged and alerted.

### Boundary outside PostgreSQL (PADR-020)
One helper per store, so forgetting is impossible:
- Cache keys cannot be built without a tenant; dashboard keys add scope, filters, version and data watermark.
- Files: the RLS-protected file record is the gate; a short-lived signed URL is issued only after an authorization check at use.
- Logs carry `tenant_id`; personal data is removed centrally (section 22).
- Outbound messages use the tenant's own connection for the Booking's Location; no fallback; none valid → needs_attention.
- Webhook deliveries are built inside the subscribing tenant's transaction; AI follows section 18.

### Lifecycle (PADR-021, PADR-031)
- Provisioning: one idempotent command creates the tenant, Locations and copies of versioned templates in one transaction, then invites the first admin and checks credentials through the outbox. Active only when all checks pass. The operator never holds the admin's credentials.
- Self-serve signup uses the same command, records the tenant's country and shows the hosting country; a platform setting lists countries open to self-serve (default all); others are activated by an operator (PADR-021, PADR-060).
- New tenants start from templates, never from a clone; configuration copy between one owner's tenants is an approved export/import.
- States: provisioning → active ⇄ suspended → offboarding → deleted. Maintenance is a separate per-tenant mode: read-only, workers paused.
- One pause primitive serves maintenance, suspension and connection health (PADR-031).
- Suspension (PADR-031 consolidated): for 30 days reminders and confirmations for booked appointments continue; each patient who writes gets at most one holding reply per conversation per 24 hours with the clinic's number (a required tenant setting); marketing, non-transactional workflows, webhooks and the assistant stop; only the admin's read-only access and export remain; service clients get 403 `tenant_suspended`. The screen shows the impact first. After 30 days a person decides.
- Offboarding: verified request and hold check, freeze, export, the admin confirms receipt and checksum, a waiting period, then deletion across the sub-processor register, release (not deletion) of the WhatsApp number, routing entries removed, credentials revoked, tombstone. Automation keeps this human gate (PADR-031).
- Deleted: the tombstone blocks restore or re-provisioning from backups; tenant IDs are never reused.

### Rejected and future models
- Schema-per-tenant: rejected (per-tenant migrations, `search_path` leaks on pooled connections, catalog bloat) (PADR-003).
- Database-per-tenant: premium seam; kept cheap by UUIDs, no cross-tenant joins, one resolution point, per-tenant export (PADR-003).
- Regional deployments: seam; a second deployment needs a small global tenant directory and login routing (PADR-060).

### Classification
- Build for launch: RLS with role split, helper and CI checks; tenant resolution; boundary helpers; provisioning, self-serve signup, lifecycle, maintenance, pause, suspension, offboarding; configuration copy.
- Design the seam now: database-per-tenant; regional deployments.
- Never: schema-per-tenant; BYPASSRLS in application processes; tenant from a header, subdomain or record; cloning tenants.

---

## 5. Domain Architecture

### Core entities (PADR-014, amendments A–E)
- Contact: the person, one per person per tenant; may hold many External References.
- Inquiry: one interest; owns first-touch attribution, stage and outcome. Every new interest is a new Inquiry, also for existing Contacts. "Lead" is a view of open Inquiries.
- Conversation: the channel thread; holds first-touch attribution until an Inquiry exists.
- Deal: a priced proposal with expected value only; realized revenue comes from the system of record (PADR-018). One primary Contact; other participants through Deal Party links (A).
- Booking: operational; may exist without an Inquiry or Deal.
- Subject link: generic link from a Booking or Deal to a vertical-owned subject, validated by the vertical (B).
- Task and Company as core records (PADR-017 Stage 04, PADR-030).
- Why separate intent records: attribution survives repeat patients, while one person table keeps dedupe, consent and messaging in one place.

### Links (PADR-014, PADR-032, PADR-052)
- Same tenant, same Contact; a Deal from at most one Inquiry. Booking-to-Inquiry and Booking-to-Deal links sit on the Booking Attendee (C).
- Every link records its method: exact, auto-matched, staff-confirmed. Automatic only on a strong match; otherwise a staff queue.
- Referrer link to a Contact or Company: a separate credit next to first-touch source, never summed with it.
- Imported attribution keeps provenance `imported:<source>`; unmappable → Unknown (D).
- Contact deletion never cascades into shared records (E).
- Outcomes open / won / lost are core; stages are tenant-configured and map to a category; lost by reason or by the bounded inactivity parameter (PADR-038).

### Booking structure and three status dimensions (PADR-027)
- A Booking has one or more Attendees (Contact, role) and one or more Resource links (Resource, role). Capacity is an attribute; availability checks every linked Resource.

| Dimension | Owner | Values |
|---|---|---|
| Booking status | Scheduling | scheduled, cancelled, held (session took place) |
| Attendee status | Scheduling | pending, confirmed, attended, no_show, cancelled |
| Process / sync state | Integrations | requested → submitting → outcome_unknown → applied_in_external → confirmation_sent; needs_attention; missing_in_external (PADR-005, PADR-046) |

- Cancellation reason (patient, clinic, rebooked) is platform-defined and recorded per attendee and on the Booking.
- Confirmation attempts are records, not statuses. Group attendees never see each other's data.

### Booking system of record per Location (PADR-006, PADR-061)
- External connection: the CRM owns intent and context; writes create, cancel and reschedule only through PADR-047; the external system wins on its fields; those fields are read-only in the API (422 `field_owned_by_external_system`).
- No connection: Scheduling owns every transition — create, reschedule, cancel with reason, and per attendee confirm, attended, no_show.
- One at a time. Switching is a planned migration with a cutover date, never a live toggle.

### Availability and double-booking protection (PADR-061)
- Tenant-configured within bounds: Location opening hours and dated closures (locale holidays plus tenant additions); resource working hours per weekday and Location, breaks, time off; service catalogue (duration, buffers, eligible resources, group capacity); slot granularity, minimum notice, maximum days ahead.
- Recurring hours are local wall-clock rules expanded with the Location's IANA zone; bookings are UTC instants.
- Available slots = working hours − closures − time off − bookings and reservations, with buffers.
- Why double booking is impossible: each Booking Resource link stores its occupied range (buffers included), and an exclusion constraint on (tenant_id, resource_id, occupied range) using btree_gist rejects any overlapping active row. Of two concurrent requests one commits and the other gets a conflict. Cancelled links are inactive.
- Group sessions check capacity under a row lock on the Booking.
- Deliberate overbooking needs `scheduling.overbook`, records a reason and is flagged out of the constraint; a calendar-conflict report lists it.
- Slot reservations (mentor default 10 minutes) hold a slot during confirmation and count in the constraint; a pool (b) item removes expired ones. A reservation is not a Booking.

### Relationships (PADR-028)
- Shared contact point: a phone or e-mail linked to several Contacts; "shared" is derived; inbound from it is held for staff.
- Contact relationships have platform-defined types; access-changing types are never tenant-mappable. Household is a derived view.
- Adults (spouses) gain no access. Guardians may receive a minor's appointment messages and act on appointments until the age of majority from the locale component, failing closed without a date of birth. Representatives (`authorized_representative_of`) need recorded authorization, verification, limited scope and revocation.
- Ambiguous booking targets: ask which booking without listing others.

### Identity resolution (PADR-014, PADR-032)
- Exactly one match → attach; ambiguous → staff. No disclosure between household members while unresolved.
- Import auto-merge only when the phone is one-to-one across both sources, the full name matches exactly and date of birth agrees where present. An EMR patient number matches strongly only within the same connection and external clinic ID.
- No national identity numbers of any country are stored or searched.

### Service relationship (PADR-033)
- Identity & Access projection (Resource, Contact, source, valid_from, valid_until) built from Scheduling's events; valid while a future booking exists or for N months after the last attendance (current N applies at access time).
- A person Resource links to a Membership; the first tenant links each doctor to their EMR diary (05e §2.8).
- Lag fails closed with a "refresh from the system of record" action; urgent cases use break-glass. Rebuilt after restores.

### Deletion semantics (PADR-029, 05e §2.3)
No soft-delete column (it breaks per-tenant unique constraints and the single RLS policy and erases nothing). Five operations:
1. Status: cancel Bookings; close Inquiries and Deals as lost.
2. Merge: staff-confirmed; a consent withdrawal on either side wins; the old ID becomes a redirecting tombstone.
3. Anonymize: identifiers removed; source, campaign, date, outcome kept for counts.
4. Retention hold: kept, excluded from marketing, automations, lists and search; visible to `retention_hold.view` only.
5. Hard delete: purge jobs and offboarding only.

### Classification
- Build for launch: entity model with Deal Parties, subject links, Referrer, provenance; booking structure; group-booking UI; system of record per Location; availability, exclusion constraint, reservations, attendance actions, calendar screens; guardian and representative access; service relationship; five deletion operations.
- Design the seam now: waiting lists, recurring series, online self-booking, external calendar sync, manual payments source (PADR-027, PADR-061).
- Not needed until measurements justify: a stored Household entity.
- Never: a singular contact/resource column; process state in booking status; cancellation inferred from absence.

---

## 6. Data Architecture

### Conventions
- One PostgreSQL 18 database for all tenants (PADR-003, PADR-055 D). Standard features only; extensions pg_trgm, unaccent, btree_gin, btree_gist (pgvector if ever needed) (PADR-055 C, PADR-061).
- UUIDs; every resource has `id`, `version`, `created_at`, `updated_at`; each fact appears once (PADR-013).
- UTC instants; Bookings carry the Location's IANA zone; external zone-less times are parsed with that zone, never a fixed offset, and the raw string is kept (PADR-013, PADR-046).
- Phones raw plus E.164 with the Location's default country (PADR-012, PADR-060).
- Indexes lead with `tenant_id`; unique constraints include it (PADR-003).

### Ownership and read views (PADR-016, PADR-034)
- Modules own their tables; cross-module reads use published, versioned views. CI checks every view compiles after each migration.
- Each module publishes a custom-field read view (typed values, option IDs); raw JSONB is never exposed.

### Custom-field storage (PADR-004)
- JSONB on the owning table, keyed by immutable field ID; dropdowns store option IDs. Small documents, because an update locks the whole row.
- Equality filters use a GIN `jsonb_path_ops` index with `@>`; comparisons with `->>` would not use it.
- Typed index table (built): tenant-owned under RLS, unique (tenant_id, entity_type, record_id, field_id), written in the same transaction, giving range filters, sorting and per-tenant unique values.

### Derived data, record sets and export (PADR-030)
- Derived (rebuilt, never restored or exported): rollups, caches, search table, typed index table, service relationship projection, snapshot fingerprints.
- Related record set of a Contact: Inquiries, Deals where primary, Attendee rows, consent, External References, contact-point and relationship links, Tasks, custom values, raw unmapped values. Shared units: Conversation, Company, multi-party Deals. Configuration referenced by ID. Erased IDs skipped (live ledger wins). Externally owned fields re-fetched after restore.
- Export format: one file per entity, API field names, UUIDs, definitions and values, configuration, file manifest, consent and audit history, schema version, row counts and checksums. Serves restore, move and offboarding. Secrets and idempotency records are not exported.

### Audit and classification
- Audit is append-only: `crm_app` has no DELETE (CI grant check); custom-field audit values sit in a table only the erasure role can delete from (PADR-003, PADR-029).
- Every patient-record view and held-record view is audited (PADR-024 Stage 05, PADR-042).
- Fields carry classification (normal / sensitive / health) and erasure class; classification is per tenant, health by default on health-vertical tenants, including free-text custom fields (PADR-004, PADR-024).

### Erasure and retention (PADR-029, PADR-042, PADR-058 C, 05e §2.3)
- The tenant decides erasure or hold through `retention.manage`; holds only for reasons the tenant identifies; no platform default period. No separate long-term copy when the tenant's external system keeps clinical records.
- Erasure ledger: live database, UUIDs only. Restores and imports check it.
- Erasure removes inbox payloads, raw values, re-identifying references, message bodies (including assistant messages), click IDs, custom values, index rows, audit values, import archive rows and search rows; the `erased` feed entry asks receivers to delete copies (PADR-029, PADR-053, PADR-054 F).
- Erasure name sweep: lists other records whose free text mentions the person, for review; never edits them (PADR-029 Stage 11).
- The objection / marketing-withdrawal record is always kept (PADR-042).
- Backups are never edited. Erasure lag = longest-lived copy = 35 days. Any new database export needs a PADR-058 amendment.
- If a feature for clinical notes, records or images is ever added, the default-hold question is decided again (05e §2.3).

### Schema changes (PADR-025, PADR-055 F)
- Expand, dual-write, batched backfill, verify, switch reads, contract later. Old and new versions both work during a deploy.
- Backfills run per tenant under context (without it they see zero rows and falsely succeed); verification per tenant before switching; a catch-up pass after the old version is gone.
- No business events; API-visible changes write feed entries with origin `migration`. Migrations run as a task before the rolling deploy.

### Data migration (PADR-032)
A previous CRM's lead → Contact + Inquiry; Contacts deduplicated by the strong-match rule, Inquiries never. A review queue with an owner, aging alert and go-live threshold. Unmapped fields → placement checks, else a read-only import archive. Imports check the ledger and objection records, exclude unconsented Contacts from marketing, check limits first, run in batches, write `import` feed entries and emit no business events.

### Classification
- Build for launch: everything above.
- Design the seam now: per-tenant move by export and import (PADR-030, PADR-060).
- Not needed until measurements justify: crypto-shredding; application-level field encryption; a permanent event log (PADR-029, PADR-041, PADR-034).
- Never: a soft-delete column; editing backups; importing unmapped fields as custom fields.

---

## 7. Dynamic Configuration Architecture

Own-words check: passed 2026-10-15 (check 4, custom fields, 3/4)

### What tenants configure (PADR-017)
- Only values the platform handles: labels, stages, list values, custom fields, roles, workflows, locale values within bounds, availability, mappings in adapter slots (PADR-017, PADR-037, PADR-060, PADR-061).
- Fixed: outcomes and metric definitions are core; permissions and scope types come from code; vendor codes have platform mappings; no formulas or scripts; templates are copied at setup; metric parameters are bounded and versioned.
- Not tenant settings: polling windows, grace periods, quotas, hosting location (PADR-017 Stage 02/07).

### List-value classes (PADR-017 Stage 04)

| Class | Rule | Examples |
|---|---|---|
| P | Platform computes from it or it changes access | Outcomes, statuses, cancellation reason, relationship types |
| T→P | Tenant list mapped to platform categories | Inquiry source |
| T | Only the tenant's workflows and filters use it | Booking type, lost reason (reserved "inactivity") |
| Vertical-defined | A vertical computes from it | Deal Party role where computed |

Access-changing values are always P; tenants relabel P values only.

### Custom fields (PADR-004)
- Last rung after the placement checks; "so we can report on…" signals a core or vertical home.
- Definition: entity type, immutable ID and key, label, type, validation, required, options with retired flag, filterable and searchable flags, classification, erasure class, visibility permission, version.
- Platform owns definitions and the catalogue; modules store values; keys have their own namespace.
- Lifecycle: versioned and audited; renames allowed; changing an option's meaning = retire and add; lossless type conversions in place, others = new field plus per-tenant migration with no business events.
- Active → Archived → Purged. A dependency report comes first; active workflows using the field must be edited or paused; conditions on archived fields fail closed; writes get 422 `field_archived`; IDs and keys are never reused.
- Promotion: repeated fields across tenants (found through anonymous per-tenant statistics) move to vertical or core; values migrate per tenant; the old key stays read-only for at least 6 months with `Deprecation` and `Sunset` headers. Tooling is built (PADR-004 Stage 06, Launch Scope Decision).
- Guardrails on every plan: 100 fields per entity, 200 options, 2,000 characters, 32 KB JSONB per record (PADR-022).

### Field catalogue and visibility (PADR-036)
- Core, vertical and custom fields register as references (ID, owner, type, label, permission, classification); workflows, filters, views, API, exports and read views use only these, so promotion or rename needs no consumer rewrite.
- A field references one permission from a small code-defined set; tenants never create permissions.
- One enforcement point applies it to serializers, exports, search, filters (filtering = reading), templates, read views, rollups, caches and AI retrieval.
- Unreadable fields are omitted; a named filter gets 403 `filter_not_permitted`; free-text search silently uses readable tiers only.

### External mappings (PADR-037)
- Vendor-defined meaning → platform mapping; tenant-defined content (custom form questions, EMR visit types) → tenant mapping in adapter slots keyed by IDs, never labels.
- Phones and e-mails always go through identity resolution.
- Unmapped tenant values never block: the record is created, the field stays empty, no options are auto-created, the raw value is kept, the admin is alerted. Unknown platform codes → needs_attention (PADR-027).

### Metric parameters (PADR-038)
Bounds from the platform, defaults from the vertical. Each decision stores reason, version and value. Changes apply forward; bulk effects show a preview and the admin chooses forward-only or backlog; bulk closes are throttled, fire no customer-facing automations and write `parameter_change` feed entries. Rebuilds never re-derive history. Access parameters (service-relationship N) apply their current value (PADR-033).

### Locale component and country packs (PADR-060)
- One Platform component holds, per tenant and Location: country, currency, language and script, IANA time zone, default phone country, date and number formats, emergency number, business hours, holidays, age of majority, WhatsApp storage region.
- Seeded from a versioned platform country pack, editable per tenant within bounds.
- Used by phone normalization, availability, the assistant's holding reply, guardian access, WhatsApp registration and currency handling in reports (never summed across currencies) (PADR-012, PADR-061, PADR-054, PADR-028, PADR-048, PADR-052).
- Packs are reviewed, tested data; recurring hours are tested across daylight-saving changes for at least two packs (05e §10).

### Plan limits as data (PADR-022)
- Two plans differing only by limits; security and data-protection capabilities never limited.
- Plan 1 / plan 2: Locations 3 / 10; staff 50 / 200; automation actions per month 10,000 / 50,000; webhook endpoints 3 / 10; partner API requests per minute 60 / 300; AI requests per month 2,000 / 10,000. UI reserved share 600 per minute.
- Warnings at 80% and 95%; daily at 100%; 7-day grace.
- Capacity caps block additions only; allowances always protect transactional patient messages; rate limits throttle; grace end stops non-transactional automation only; non-payment follows PADR-031 with a human gate. Bulk work is checked before it starts.

### Classification
- Build for launch: everything above.
- Design the seam now: plan entitlements beyond limits.
- Never: tenant or per-field permissions; formulas or scripts; auto-created options; unbounded metric parameters.

---

## 8. Authentication Architecture

### Identity (PADR-010, PADR-039)
- One global identity, one Membership per tenant, sessions bound to one tenant; switching re-checks Membership.
- Self-hosted Keycloak (OpenID Connect) in the deployment's country, ≥ 2 copies. It answers only "who is this person": no patient data, no Memberships, roles or permissions.
- Why no authorization in tokens: a token snapshot outlives a removal. Access data is read from the CRM on every request, so a removed person loses access at their next request.

### Staff sign-in (PADR-039)
- MFA for every staff user on health-vertical tenants (a per-vertical default); passkeys preferred; authenticator app fallback; SMS not primary.
- Server-side sessions in a secure, HttpOnly, SameSite cookie; reauthentication ≤ 24 h, inactivity ≤ 1 h (NIST AAL2); anti-CSRF tokens on state changes.
- Front desk: individual accounts only; MFA once per shift; 1–2 minute screen lock; one-tap lock-and-switch; device-bound unlock plus the valid session; sessions end at shift end.
- Login limits (10 per account per 15 minutes) and lockout protection; login and MFA events in the CRM audit log.
- SSO through Keycloak; subdomains and custom domains as selectors only (PADR-010, PADR-019).
- Staff e-mail through SES in ap-south-1, never with patient data; Keycloak events redacted (05e §2.7).

### Revocation at use (PADR-039, PADR-049)
User-started work carries the Membership ID (never a token) and re-checks access before delivering; e-mailed links point into the app, which checks access before issuing a signed URL; undeliverable results with patient data are deleted.

### Machine identities (PADR-044)
- Service clients: tenant-owned, with owner and purpose; OAuth client credentials; signed assertions preferred; secrets stored as hashes.
- Third-party apps: authorization code with PKCE and admin consent; grants never exceed the approving admin's permissions.
- Keycloak is the authorization server. Tokens last 15 minutes, bind one tenant and one client, carry identity only, and travel only in the `Authorization` header (URL credentials → 400).
- No personal API tokens. Disabling a client or suspending a tenant takes effect at the next request.

### Classification
- Build for launch: everything above.
- Design the seam now: badge tap at front desks; sender-constrained tokens.
- Never: home-built authentication; shared accounts; permissions in tokens; personal API tokens.

---

## 9. Authorization / RBAC Architecture

### Model (PADR-007, PADR-040)
- Permissions and scope types come from platform and vertical code, registered in a catalogue. Tenants compose roles; they never create permissions or per-field permissions.
- Role assignment = Membership + Role + scope ("Receptionist at Location A"), so roles do not multiply per Location. Vertical templates are copied at provisioning.
- Non-CRUD permissions are enforced on every path: export, `revenue.view`, `clinical_record.view`, bulk, `retention_hold.view`, `retention.manage`, `referral_report.view` / `.close`, `reports.portfolio`, `scheduling.overbook`, workflow and AI permissions. A role "without revenue" is safe only because `revenue.view` is checked everywhere.

### One enforcement point (PADR-040, PADR-036)
- One policy component for API, screens, export, search, filters, saved views, dashboards, rollups, caches, templates and AI retrieval; scope applies inside every query.
- Shared views use the viewer's permissions. A forbidden filter is an error, never dropped (a dropped filter returns a wider, mislabelled list).

### Escalation blocked (PADR-040)
A user can grant or assign only what they hold — on their own role, on a new role assigned to themselves, through a colleague, to a service client, to a third-party app, or by publishing a workflow. Denials are audited and notified to other admins.

### Scopes and special access
- Location scope; treating-doctor scope through the service relationship (fails closed on lag) (PADR-033).
- Break-glass: a temporary scope grant on the member's own Membership with reason, expiry and audit (PADR-007).
- Guardian and representative access per section 5. Deal Parties, group attendees and spouses get no access to each other (PADR-040).
- Service clients use role assignments; sensitive permissions are never default for third-party apps (PADR-044). Workflow runs act as the automation actor (PADR-051). Staff AI acts as the user; the patient assistant uses a bound assistant actor (PADR-054 C).

### Operator access (PADR-023)
- No standing super-admin, no tenant credentials, no production copies. Containment first with the pause primitive, which needs no patient data.
- Support access: a temporary, tenant-approved, read-only Membership (2 h default, 8 h maximum), audited, visible and revocable by the tenant.
- Emergency override: second vendor approver, tenant notified at invocation, summary afterwards; the only path for emergency writes.
- Optional per-tenant "allowed operator access locations" setting, off by default. Operators never hold `retention_hold.view`.

### Classification
- Build for launch: everything above.
- Design the seam now: location groups as a scope type.
- Not needed until measurements justify: attribute-based rules.
- Never: tenant-defined permissions; role per Location; per-screen checks; creator-permission views; standing super-admin.

---

## 10. API Architecture

Own-words check: passed 2026-10-14 (check 1, API contract shape, 3/4)

### Contract (PADR-013)
- One public-grade `/v1` for integrations, apps and the CRM's own clients (UI with session cookie and CSRF).
- OpenAPI is the source of truth; CI blocks breaking changes; contract tests cover every endpoint and error code; a synthetic sandbox tenant per partner.
- Core names, snake_case, plural collections; sub-resources for owned links (attendees, resources, parties, subject links); no tenant ID in paths.
- References are `{ id }` plus at most a display name. Booking `status` is scheduled / cancelled / held; vendor data is read-only in `external_references[]` with `raw_status` and `sync_state`.
- `custom_fields` keyed by field key with `{ field_id, value }`; a definitions endpoint says what is `readable` / `writable` for the caller (PADR-004).
- Vertical resources under a namespace (`/health/...`); extension attributes as a named sub-object (PADR-026).
- Unreadable fields are omitted (PADR-036).

### Errors
RFC 9457 Problem Details with a stable `code`. 404 for other tenants and out-of-scope records, identical to unknown; 301 / 409 `record_merged`; 410 `record_erased` while in the ledger; 403 `filter_not_permitted`, `field_not_permitted`, `tenant_suspended`; 412 stale and 428 missing `If-Match`; 422 rule failures (including `field_owned_by_external_system`, `consent_missing`); 429 with `Retry-After`; 503 for writes during maintenance (PADR-013, PADR-031, PADR-035).

### Writes
- `Idempotency-Key` on every create and action, also from the UI; scoped to tenant and client; key, fingerprint and response stored in the write's transaction for 24 hours. Same key and body → stored response replayed, nothing created, no automation; different body → 422; concurrent → 409 `request_in_progress`.
- Source IDs are also unique External References (PADR-045).
- JSON Merge Patch; collections change only through sub-resources, because Merge Patch replaces arrays and would delete a missing attendee.
- `version` is a strong ETag; `If-Match` required on PATCH and DELETE — the version protects the decision.
- Side-effecting changes are action endpoints (cancel, reschedule, attendee cancel, close, reopen, merge, erasure requests). Scheduling-owned Locations add attendee `confirm`, `attended`, `no-show` and `POST /slot-reservations`; on externally owned Locations these return 422 (PADR-013 amendment, PADR-061).
- Bulk work is an async job checked against limits first, with per-item results.

### Reads
- Cursor pagination only; page 50, max 200; no totals by default.
- Filters only on catalogue-filterable fields; GET filters use IDs, categories, dates and numbers. Names, phones, e-mails and free text never go in URLs; search is `POST /v1/search` (PADR-053).
- Change detection is the change feed, never `updated_since` (PADR-043).
- File downloads: authorization at use, then a short-lived signed URL; never in lists, feed or webhooks.

### Versioning and limits
- Additive-only changes within `/v1`; clients must tolerate unknown fields and enum values; breaking changes need a new version and 12 months of overlap, announced with `Deprecation` and `Sunset` headers.
- Rate limits: per tenant (plan) and per client (50% of tenant), with a reserved UI share; token buckets plus a concurrency cap of 2 for expensive endpoints; 60 searches per user per minute; 10 exports per tenant per day; 429 with `Retry-After`. Buckets live in each API copy with the limit divided by copies; per-IP limits at the WAF (PADR-022, PADR-044, PADR-055 F).

### Classification
- Build for launch: everything above.
- Design the seam now: streaming feed delivery; sender-constrained tokens.
- Not needed until measurements justify: GraphQL; more generated SDKs; batch envelopes; CDC streams.
- Never: a private UI back door; tenant selectors in the API; credentials or search text in URLs.

---

## 11. Integration Architecture

### Rules for every adapter
- Per-tenant connections through adapters; adapters own no business data and output commands (PADR-001, PADR-016, PADR-060).
- An external account connects to one tenant only, enforced by the routing table at connect time with vendor proof of ownership (PADR-015, PADR-045).
- One credential set per connection in the secret store, read only inside the tenant transaction (PADR-020, PADR-041).
- First authentication failure → connection unhealthy, its sends paused, named owners alerted (PADR-020).
- One rate limiter per connection: writes → near polls → recent-past polls → far polls → nightly sweep; poll starts jittered (PADR-022 Stage 07).
- Adapter writes reach the feed with origin `sync` or `integration` (PADR-043). Contract tests use recorded fixtures; no live calls from CI (PADR-057).
- Booking offers (staff and assistant) come only from the Location's system of record: the adapter's available-slots call or Scheduling's availability (PADR-061, PADR-054 D).

### Unite: reading changes (PADR-046)
- Unite offers appointments by date window only — no webhooks, no modified-since. Each poll is a snapshot of one window at one Location, compared with stored fingerprints (time, doctor, status, patient number, visit type).
- Only complete snapshots are diffed; an error, timeout, truncation or shape failure leaves the window "unknown" — never "everything was deleted".
- Windows: near (to +14 days) every 5 minutes; recent past (−7 days) every 30 minutes for attendance; far (+15 to +180) hourly; nightly sweep (−30 to +365).
- Absence is never a cancellation: `missing_in_external`, statuses unchanged, confirmed by a wide sweep, then a staff item; reminders held meanwhile; no patient message.
- Mass-absence guard: > 20% and ≥ 5 vanishing at once → snapshot not diffed, retried, platform alerted.
- Rebook linking on a strong match (same connection and patient number, within 30 minutes, same Location, exactly one open Inquiry linked to the old booking) sets the old attendee's reason to rebooked; weaker → staff queue.
- Grace hold: a sync-origin cancellation is recorded at once, but automations and messages wait about 10 minutes so a rebooking can be linked first (PADR-046 Stage 09).
- Status codes map through a platform table; raw codes kept; unknown → last status kept, needs_attention, platform alerted (PADR-027).
- Daily sandbox contract check and validation of every response. Finance API read by windows, upserted idempotently, reversals adjust the original (PADR-018).
- One sender per message type; the CRM takes over a type only on a cutover date when the external sender is switched off. During an outage bookings show "saved, waiting"; the patient is told only after confirmation (05e §2.8).

### External writes (PADR-047, PADR-005)
- Each write is an operation record (kind, state, attempts, fresh-read snapshot, correlation ID) created with the CRM change. One operation per external record at a time, enforced at claim (section 14).
- `submitting` is committed before the call; a reclaimed `submitting` item is `outcome_unknown`.
- Create (no vendor idempotency key): reconcile before retry by searching the near window; not found after two polls → one retry; still unknown → needs_attention.
- Reschedule (full replace, no version check): fresh read, change only requested fields, re-fetch and compare. After a timeout the fresh read decides: change present and nothing else → done; old values and nothing else → resend from this read; anything else changed → no resend, needs_attention with the request attached.
- Cancel via the status endpoint; after a timeout, already cancelled → done; attended or gone → needs_attention.
- The patient is told only after the re-fetch confirms, at most once.

### WhatsApp (PADR-048)
- Direct Cloud API preferred; a provider in between only if it meets every listed criterion. Each tenant has its own number; no platform sender.
- Local-storage region set per number at registration from the tenant's country where Meta offers it, else none; set at onboarding because changing it means re-registering (amendment).
- Reply → free-form inside the 24-hour window, else template; transactional → utility template; marketing → marketing template.
- Template registry synced from Meta; effective category = stricter of platform and Meta; consent checked against it.
- A paused or re-categorized template blocks only its sends; transactional ones become staff tasks due before the appointment. Messages are never relabelled to get through.
- Delivery statuses never move backwards; a failed transactional message becomes a staff task.
- Opt-in with source and evidence; opt-out stops marketing at once and survives erasure.
- Click-to-WhatsApp referrals become first-touch attribution. Each tenant pays Meta; Meta's per-country price is shown (05e §8).

### Meta lead ads and forms (PADR-037, PADR-045)
- Leads arrive through the inbound pipeline and become Contacts and Inquiries via identity resolution. Ad, ad set, campaign, form and organic flag are core attribution.
- A form disclaimer counts as opt-in evidence only if the tenant maps it so.
- Hourly sweep over 48 hours recovers leads lost beyond Meta's 36-hour retries.
- Tenant servers post forms through the API with a service client and submission ID. Browser forms use the hosted endpoint: registered form key, allowed origin, rate limits, bot check, same inbox.

### Classification
- Build for launch: everything above.
- Design the seam now: Unite webhooks or modified-since if offered; SMS and e-mail channels; Meta Custom Audiences and Conversions API, switched off (05e §2.8, PADR-052).
- Not needed until measurements justify: adaptive polling; an ingestion gateway.
- Never: cancellation from absence; blind retries; writes built from the local copy; a platform-wide sender.

---

## 12. Webhook Architecture

### Inbound (PADR-045)
1. Verify the vendor signature (HMAC-SHA256 over raw bytes, constant time) before parsing; invalid → 401, nothing stored.
2. Route by the payload's account ID through the global routing table.
3. Store in that tenant's inbox inside a tenant transaction.
4. Answer 200 fast; everything else runs from the inbox in pool (b).

- Why routing is unambiguous: a global unique constraint on active routes, written only after the vendor's authorization flow proves control.
- Unroutable → 200, parked with identifiers only, platform alerted (a non-200 would trigger 36 hours of retries).
- Duplicates are ignored through unique source IDs. Paused or suspended tenants' notifications are stored, never rejected.
- WhatsApp has no list API to sweep; protection is fast acknowledgement, the inbox and an absence-of-traffic alert per number.

### Outbound (PADR-043, PADR-050)
- Tenants subscribe HTTPS endpoints to change types. Payloads are thin feed entries, no personal data; receivers fetch details with their own token.
- Standard Webhooks signing (`webhook-id`, timestamp, signature); Ed25519 default, HMAC offered; rotation with an overlap; keys per subscription (PADR-041).
- Webhooks are a nudge; the feed is the source of truth.
- Delivery: one item per subscription and entry in pool (c); stable `webhook-id`; 15 s timeout; per-endpoint in-flight limit 2 and rate; per-tenant cap.
- 2xx success; redirects are failures; 410 disables; 429/502/503/504 slow that endpoint only; retries with jitter for about 3 days, then dead (owner: tenant admin), replayable.
- Endpoint states healthy → failing (5 failures) → paused → re-enabled by the admin; p95 latency shown, because a slow 200 never counts as a failure.
- No ordering guarantee; each delivery carries `version`. Tenant pause holds deliveries without counting failures.
- SSRF: the egress filter refuses private, loopback, link-local and metadata addresses, re-checks DNS every delivery, follows no redirects, HTTPS only; egress through a static NAT IP (PADR-055).

### Classification
- Build for launch: everything above, including the static egress IP.
- Design the seam now: streaming delivery.
- Never: full-payload webhooks; tenant-in-URL endpoints; rejecting unroutable notifications; ordered delivery.

---

## 13. Event Architecture

Own-words check: passed 2026-10-15 (check 3, blast radius, 3/4)

| Kind | Purpose | Written | Read by |
|---|---|---|---|
| Command | Do something now | Synchronous, in the caller's transaction | Owning module |
| Business event | Internal fact | Outbox, same transaction as the change | Automation, Reporting, modules |
| Change-feed entry | Public state contract | Every API-visible write, every origin | Partners |

(PADR-016 Stage 08)

### Business events (PADR-016, PADR-051)
- Thin: ID, type, record IDs, version, origin, time. Consumers read current state, never the event body, so late or repeated events cannot apply stale data.
- Consumers record processed event IDs in the same transaction as their effect; delivery is at-least-once and unordered; consumers compare versions.
- No-op writes emit nothing.
- `restore`, `migration`, `import` and `parameter_change` writes produce feed entries but no business events, so no automation or message work exists to be ignored.
- `assistant` writes are business events and trigger workflows like a staff entry (PADR-054 E).
- The outbox commits work with the change; it is not a permanent event log, which is why reporting rebuilds from read views (PADR-005, PADR-034).

### Change feed (PADR-043)
- `GET /v1/changes?cursor=…` per tenant. Every API-visible write appends an unpositioned entry in its transaction; origins `user`, `integration`, `automation`, `sync`, `restore`, `migration`, `import`, `parameter_change`, `assistant`.
- Why nothing is missed: a per-tenant sequencer positions only committed entries, so a slow transaction is positioned after it commits and can never fall behind a reader's cursor — unlike `updated_since` or write-time sequences.
- One sequencer per tenant (ordering key); runs while paused; alert if the oldest unsequenced entry is > 60 s.
- Types: created, updated, merged, erased, restored, removed_from_scope. Thin, no personal data, invisible entries skipped. Kept 30 days; expired cursor → 410 and resync.

### Classification
- Build for launch: everything above.
- Design the seam now: streaming feed delivery.
- Not needed until measurements justify: event-built projections.
- Never: `updated_since` as contract; consumers trusting event bodies; CDC to customers.

---

## 14. Queue / Worker Architecture

Own-words check: passed 2026-10-15 (check 3, blast radius, 3/4)

### One PostgreSQL work queue (PADR-049)
- One tenant-scoped work table covers all background work: sends, sequencing, webhooks, inbox, polls, operations, statuses, deferred messages, timers, reservation cleanup, recomputes, bulk jobs, AI inference (PADR-049, PADR-051, PADR-052, PADR-054, PADR-061).
- Items hold metadata only (tenant, kind, pool, priority, ordering key, `not_before`, `drop_after`, state, attempt, lease, requesting Membership, owner record reference) — never contents or credentials.
- Enqueued in the business change's transaction.

### Claim, lease, fencing, ordering
- `crm_dispatcher` claims due items with `FOR UPDATE SKIP LOCKED`, a few per tenant per round (5), in priority order, setting a lease and incrementing the attempt. Processing runs in a new tenant transaction.
- Expired leases make items claimable again; long jobs renew.
- Fencing: outcomes are written only `WHERE attempt = <claimed attempt>`, so a worker that lost its lease cannot overwrite its successor.
- Ordering key: a partial unique index allows one claimed item per (tenant, key), so a cancel and a reschedule for one appointment cannot run together — impossible, not unlikely.
- Polling about every second; LISTEN/NOTIFY only as a wake-up hint.

### Pools and priorities (PADR-049, PADR-022, PADR-054 H)

| Pool | Work | Concurrency per copy at launch |
|---|---|---|
| (a) | External writes, transactional messaging | 8 |
| (b) | Polls, inbox, sequencer, statuses, timers, scheduler, reservation cleanup | 8 |
| (c) | Outbound webhooks | 4 |
| (d) | Bulk, imports, exports, recomputes | 2 |
| (e) | AI inference | 0 until AI is on |

- P0 writes and transactional sends; P1 near polls, inbox, sequencing, timers; P2 far polls, sweeps, incremental recomputes; P3 bulk and rebuilds. Per-tenant in-flight caps per pool.
- Assistant inference runs at P0 in pool (e); its reply is a normal P0 send in pool (a), so a slow model never holds a sender.

### Semantics, time and dead letters
- At-least-once; safe through event-ID dedupe, `submitting` before calls, vendor IDs as proof, reconcile before resend (PADR-005).
- Exponential backoff with jitter; non-retryable errors fail at once; max attempts → dead.
- `not_before` drives deferrals, holds, grace periods, timers, backoff. `drop_after` drops items whose purpose passed, logged on the timeline, never sent late.
- Dead items have owners — clinic, platform operations or tenant admin — and are retried by them, audited.
- Each kind declares its paused behaviour; held items resume with expired ones dropped (PADR-031).

### Blast-radius rules
Pools contain a failing work family; fairness contains a noisy tenant; per-endpoint limits contain a bad receiver; per-connection limiters contain a vendor fault; template-then-connection health contains WhatsApp failures; the pause primitive is the first incident containment (PADR-049, PADR-022, PADR-050, PADR-048, PADR-023).

### Registry and housekeeping
A CI-checked registry: each kind declares pool, priority, ordering key, expiry, pause behaviour, retry policy, dead-letter owner. Done and dropped items deleted after 7 days in batches. A job library is allowed only if it meets every rule.

### Classification
- Build for launch: everything above; one copy per pool with automatic restart (PADR-055 A).
- Design the seam now: a broker behind the dispatcher.
- Not needed until measurements justify: work-table partitioning; a broker; a reporting pool.
- Never: LISTEN/NOTIFY as the queue; in-memory schedulers; a table per kind.

---

## 15. Workflow / Automation Architecture

Own-words check: passed 2026-10-15 (loop-protection re-check, 3/4; first attempt check 2 missed, 1.5/4)

### Definitions (PADR-009, PADR-051)
- Built only from platform parts: one trigger, conditions, steps (actions, waits, branches, exits). No code, scripts, formulas or HTTP.
- draft → published → paused → archived. Publishing creates an immutable version; runs stay pinned. Edits publish a new version; the admin may cancel in-flight runs.
- The AI may draft from the catalogue; only a person publishes (PADR-054 I).

### Triggers, conditions, actions
- Catalogue registered in code: record created, stage or field changed, Booking scheduled / moved / cancelled (settled), attendee status changed, confirmation attempt, inbound message, Task overdue, time relative to a date field.
- Triggers come only from business events, so restores, migrations, imports, parameter changes and replayed requests start nothing; "changed to X" fires only on real transitions.
- Consumers compare versions; starts are deduplicated by (version, event ID); one active run per (workflow, record) by default.
- Conditions use catalogue references; an archived or missing field blocks the run and notifies the owner.
- Actions: Task, assign, stage or field change through the owner's command, message through Messaging, notify, tags, exit — origin `automation`. No export or HTTP actions; use webhooks.

### Time
- Waits are `workflow_timer` items in pool (b); a due step enqueues its action in that action's pool.
- Anchored waits store the anchor, not a time; when the field changes the item gets a new `not_before` in the same transaction. Why: a time fixed at run start reminds for a slot that no longer exists.
- `drop_after` from each step's purpose; expired steps are dropped and logged.
- Guards before every action re-read state (eligibility, anchor, statuses, sync state, consent and category, hold, merge or erasure, pauses); a moved anchor sleeps again, a lost purpose exits.
- A controllable platform clock for tests.
- Each step's execution key (run, step, anchor) is the idempotency key, so retries never send twice.

### Loop protection, prevention to containment (PADR-051)
1. Automation-origin changes do not trigger by default; opting in needs `workflows.publish_chained`.
2. No-op writes emit nothing.
3. Causation chains stop opted-in chains at depth 3.
4. One active run per (workflow, record).
5. Publish-time cycle check (blind to outside systems and runtime conditions, so 1–4 stay primary).
6. Circuit breaker: auto-pause above 10× the 7-day hourly baseline (or a plan cap), owner alerted; 100 actions per minute per tenant and the monthly allowance (PADR-022).

Blast radius: letting every automation change trigger with only a depth limit would cost depth × records; layer 1 prevents that. Timers share fairness, so one tenant's campaign cannot delay another's reminders. Loops through partner systems cannot be traced; layer 6 limits them. The assistant is never triggered by events or workflows (PADR-054 E).

### Healthcare rules (PADR-051, PADR-046, PADR-035, PADR-061)
- Settled cancellation: CRM/API cancellations trigger at once; sync cancellations after the grace hold without a rebooking; the guard re-reads the reason and `rebooked` ends the run.
- `missing_in_external` bookings: message steps wait or drop; never a message because of absence.
- No grace hold on Scheduling-owned Locations (no sync origin).
- Messages pass through Messaging (category, consent on effective category, preferences for deferrable messages, 24-hour window, template health); a workflow never swaps template or category.
- Booking reminders are transactional: never deferred by preferences and protected by allowance rules (PADR-035).
- Patient templates may insert only booking time and Location, resource name, first name and app links; internal templates omit fields the recipient cannot read.
- No runs on held records; merges cancel the loser's runs; messages stored during suspension start nothing.

### Permissions and history
- `workflows.view`, `.manage`, `.publish`, `.publish_chained`. Publishers must hold the actions' permissions and read every referenced field, checked at each publish.
- Runs act as the automation actor; they survive the publisher's removal (admins told to reassign). Publishes, pauses and breaker trips are audited.
- Run history (IDs, decisions, keys, outcomes; no bodies) kept 90 days; run facts 13 months (PADR-052).

### Classification
- Build for launch: everything above.
- Not needed until measurements justify: moving in-flight runs between versions; an external workflow engine.
- Never: tenant scripts, formulas or HTTP; runs with publisher or operator rights; AI publishing.

---

## 16. Search Architecture

### Engine (PADR-053, PADR-012)
- PostgreSQL on the primary: full-text (`simple` configuration, no stemming, which would merge different names) plus pg_trgm for typos and partial input.
- Why the primary: a patient created a second ago must be findable; a replica can lag.
- Protection: 2 s statement timeout; minimum 2 characters for names and 6 digits for phone suffixes; 50 results per page, no totals; expensive-endpoint concurrency cap; p95 target 300 ms. Index types and thresholds set by measurement.

### Search table (derived)
- Platform-owned, tenant-scoped, standard RLS: normalized name keys, trigram text, `tsvector`, E.164 and reversed digits, typed external identifiers with their clinic, Location IDs for scope, a held flag.
- One row per (record, visibility tier): normal, sensitive, health.
- Written by owning modules in the same transaction as the record, so no lag. Covers Contacts, Companies and searchable custom fields on Inquiries; verticals register attributes in the catalogue.
- Rebuilt from live data after restores, migrations and pack changes (pool d); never exported or restored.

### Names and phones
- Normalization in the application (managed PostgreSQL does not allow custom dictionary files).
- Script and language packs: platform-owned, versioned variant dictionaries — Arabic names in English letters, Indian names in English letters, Indic and Arabic scripts — each proven on the database before use (05e §7). Matching only ranks; it never merges records.
- Cross-script matching is a seam (a transliteration key column).
- Phones normalized with the Location's default country; exact E.164 plus last-digits from 6 digits; a shared number returns every linked Contact within scope.
- External identifiers match exactly within their clinic; no national IDs (PADR-032).

### Isolation, visibility, holds, erasure
- Every search runs in the tenant transaction; the enforcement point adds scope inside the query, so out-of-scope records are neither returned nor counted.
- Only tiers the viewer holds are searched; snippets, counts and autocomplete use readable tiers only; the free-text box never errors on a hidden match (PADR-036).
- Held records are excluded by the held flag; a separate audited held-records search exists for `retention_hold.view`.
- Erasure deletes search rows in its transaction; a restore cannot revive them because the table is rebuilt from live data where the ledger already won; plus the name sweep.
- `POST /v1/search` only; search text never in URLs, logs or telemetry; no query history; no result caching; `ctwa_clid` never indexed.

### Classification
- Build for launch: everything above.
- Design the seam now: transliteration; portfolio search (per-tenant, combined in memory).
- Not needed until measurements justify: search on a replica (first step); a search engine in the deployment's country (section 20); per-tenant indexes; message-body search.
- Never: stemming for names; one combined text per record; an event-built index.

---

## 17. Analytics Architecture

### Definitions and funnel (PADR-052, PADR-018)
- Metric definitions are core and versioned; tenants filter and group only.
- Cohort view (Inquiries by month → booked → attended → invoiced, with cohort maturity and parameter versions) and activity view (events in the month they happened).
- "Attended" = a linked attendee attended; on Scheduling-owned Locations it comes from the attendance actions (PADR-061).
- Splits: link method, provenance, unattributed revenue. Amounts summed only within one currency.

### Revenue (PADR-018, PADR-061)
- Invoice → Booking (external appointment ID) → Attendee → Inquiry. Links record their method; no complete chain → unattributed, never guessed.
- Reversals adjust the original in the funnel and show in their own month in finance views; past rollups rebuild.
- Without appointment IDs: staff-confirmable suggestions only. Without a finance source: revenue and lifetime value hidden (seam: manual payments source). Before the finance link is verified: a labelled estimate or none, the tenant's choice.

### Reports (PADR-052)
- Referrer as a separate credit, never summed with source.
- Referral counts per referrer and month (enquiries, booked, attended; new vs existing; revenue only with `revenue.view`); a month locked by `referral_report.close`; later changes as next-month adjustments; no money.
- Lifetime value by acquisition source, separately named.
- Portfolio view: owner-granted Memberships, one tenant transaction each, combined in memory, nothing stored, currencies never summed.
- Meta and click-to-WhatsApp attribution; `ctwa_clid` erasable and never in rollups, logs or the feed.
- Workflow analytics from run facts; staff activity counts origin `user` only.

### Read path and freshness (PADR-052, PADR-034; 05e §7 amendment)
- Recomputes read only published views; dashboards read rollups. Rollups are tenant tables under RLS, per Location, scoped at read.
- Events only mark keys dirty (old and new keys when a link moves). No-op writes dirty nothing. One pending recompute per key (coalescing).
- Until a replica exists: recomputes read views on the primary in pool (d) only, 1 per tenant and 2 per pool copy, 30 s statement limit, fair per tenant; "data as of" = transaction time.
- With a replica: the wait-for-replica rule — the claim stores the primary's WAL position as `target_lsn`; the worker computes only after the replica replays it, else retries in 2 s; never marks fresh from a lagging replica and never falls back to the primary. "Data as of" = replica replay time.
- Dashboards show the oldest "data as of" and pending cells. Nightly recompute of recent months; full rebuild after restore, backfill, migration, parameter change or definition change (old version served meanwhile).
- Custom-field breakdowns on demand, one field per chart.

### Access
Revenue omitted (never 0) without `revenue.view`; unreadable breakdowns omitted with a note; shared dashboards use the viewer's permissions; drill-down goes through the list API; cache key = tenant + scope + filters + definition version + data watermark (PADR-036, PADR-040, PADR-020).

### Classification
- Build for launch: everything above.
- Design the seam now: manual payments source; Conversions API send-back, switched off.
- Not needed until measurements justify: reporting replica; reporting pool; warehouse; event-built projections; multi-touch attribution.
- Never: dashboards on raw records; primary fallback once a replica exists; tenant metric formulas.

---

## 18. AI Architecture

Built for launch; switched off until its gates pass (PADR-054, PADR-056).

### Bounded autonomy (PADR-054 A, 05e §2.2)
- The AI acts without a person only through a fixed list of actions with limits enforced in code; safety must hold even if the model is hijacked.
- Staff assist (read and draft): summaries, reply drafts the staff member sends, plain-language search, dashboard questions, workflow drafts.
- Patient assistant on WhatsApp: replies only inside the 24-hour window, never starts conversations; answers from a clinic-approved knowledge set; gives the sender their own booking details; books, moves, cancels or confirms the sender's own appointment after the patient confirms; hands off on request.
- Staff-side autonomous writes: Inquiry intent, treatment interest, follow-up Tasks; assignee only suggested.
- Never autonomous: clinical content, diagnoses, treatment or medication advice, emergency triage, complaints, anything about another person, shared or unresolved contact points, consent opt-ins, merges, erasure, retention, marketing, exports, role changes, publishing workflows, proactive messages.

### Gates per tenant (PADR-054 A as amended, 05e §7)
1. Processing location matches the deployment's AI allow-list. 2. The owner's sign-off. 3. The AI proof passes on test data. 4. The tenant admin switches each feature on.

### Gateway and region guard (PADR-054 B, PADR-056, PADR-057 D)
- One Platform gateway; CI confirms vendor SDKs appear nowhere else.
- Allow-list as reviewed code, never a runtime or tenant setting: Bedrock in-Region ap-south-1 models and `in.` profiles whose destinations are only ap-south-1 and ap-south-2. Global and `apac.` refused. Available `in.` models are read from the account, not assumed (05e §2.6). Other processing locations are an owner decision when AI is switched on (PADR-060).
- Guard layers: IAM allow-list on the gateway role; SCP deny for Global calls; SCP deny for non-`in.` profiles; SCP Region deny with a logged break-glass role; a daily contract check; a CloudTrail check of each inference Region.
- Fail closed: no allowed model or too slow → patients to staff with a holding message; staff see "AI unavailable". No fallback to other regions or vendors.
- No vendor that trains on customer data; zero retention where offered; no embeddings at launch.

### Identity, context, actions (PADR-054 C, D)
- Staff features act as the requesting user through the enforcement point.
- The patient assistant is a platform actor bound per conversation to the one resolved Contact; none for shared or unresolved points; tenants cannot grant it anything; message claims cannot change it.
- The model sees only that Contact's allow-listed fields (booking time and Location, resource name, first name, app links) and the knowledge set. Why this bounds damage: a hijacked model can disclose only what the recipient may already receive.
- The model only proposes a structured action; code validates it (listed action, target owned by the bound Contact, catalogue values, limits). Patient-affecting actions need the patient's yes to a system-generated summary, run through Scheduling (and PADR-047 for external systems) with a slot reservation, and the patient hears the result only after confirmation.
- Slots only from the Location's system of record (PADR-061).
- Permissions: `ai.assist.use`, `ai.assistant.manage`, `ai.usage.view`.

### Untrusted content (PADR-054 E, 05e §2.2, §8)
- External text is data, never instructions; prompt instructions are not a security control.
- Before each send, code checks links (allow-list), identifiers (recipient's only), sensitive or health text, length and languages (per tenant). Failures are held for staff. Refusals disclose nothing.
- Hand-off on: request, clinical or urgent words, complaint, validation failure, injection pattern, low confidence, repeated failures, allowance exhausted, gateway down.
- The holding reply is immediate; for urgent or clinical words it includes the clinic's number and the Location country's emergency number; outside the Location's hours and holidays it says when a person will reply.
- The assistant starts only from inbound patient messages; 10 replies per conversation per hour and auto-reply detection hand off.
- Patients are told it is an automated assistant and can ask for a person.

### Data, workload, cost (PADR-054 F, H, J, K)
- No prompts or outputs in telemetry; interaction records (IDs, model, tokens, outcome, no content) for 90 days. Assistant messages are normal, erasable Messages. No AI caching. Held Contacts are not served.
- Pool (e): patient P0, staff P1, background P3; replies dropped after 15 minutes and handed off, never sent late; paused by the pause primitive.
- Staff retrieval only through search, catalogue filters and rollups under the user's scope; the model never writes SQL or computes figures.
- Monthly allowance per plan with token caps and a per-minute rate; on exhaustion staff assist pauses and patients go to staff with a holding message.
- Every assistant action is on the booking timeline and audit log with origin `assistant`; injection hits are audited (no text), flagged, and escalated on repetition.

### Classification
- Build for launch, switched off: gateway, allow-list, guard, actor, validators, hand-off, pool (e), records, metering, staff assist, patient assistant, workflow drafts.
- Design the seam now: pgvector embeddings under the search rules; a second allow-listed provider; other channels.
- Not needed until measurements justify: provisioned or GPU capacity; fine-tuning.
- Never: tenant-wide AI rights; inference outside the allow-list; AI publishing workflows; AI-initiated patient messages; clinical advice.

---

## 19. Infrastructure Architecture

Own-words check: passed 2026-10-15 (check 5, load balancing, 3/4)

### Topology (PADR-055 A, D; PADR-060)
- Modular monolith; API and workers from one repository so both apply the same rules.
- ECS Fargate containers in private subnets across 3 zones in ap-south-1.
- One regional Application Load Balancer (TLS ends in Mumbai) with AWS WAF (managed rules, per-IP rate rule). No global edge for the API or patient pages; a CDN only for static files.
- RDS PostgreSQL 18, Multi-AZ DB instance, db.t4g.medium at launch. Why an instance, not a cluster: cross-Region automated backup replication and AWS Backup copies do not support clusters.
- Cross-Region automated backup replication to ap-south-2 from day one.
- No RDS Proxy (it pins sessions on `SET`; no `SET LOCAL` exemption documented); application connection pools; the `SET LOCAL` helper works with transaction pooling.
- Secrets Manager, KMS, ECR replication, CloudWatch, SES, one NAT gateway with a static IP.
- AWS Organizations with production, non-production and backup accounts; SCPs deny other Regions and non-allow-listed AI; CloudTrail; console MFA (PADR-057 D, PADR-058 B).
- Portability hygiene: containers, standard PostgreSQL, Keycloak, Platform adapters for storage, secrets, keys, e-mail, AI and wake-up; Terraform for everything; production built from code (PADR-055 C).

### Load balancing (PADR-055 F)
- The regional load balancer spreads requests over API copies in three zones. API copies are stateless (server-side sessions; per-copy rate buckets with the limit divided by copies).
- Workers sit behind no load balancer; they pull from the work table, so adding a copy adds capacity.

### Health checks: readiness vs liveness (PADR-055 F, Part 2 Stage 14 change)
- Liveness = the process runs; failure restarts the container.
- Readiness = database reachable and schema within the range this build supports; failure removes the copy from rotation without restarting it.
- Why "within the range": during expand/contract, old and new copies share one schema; an exact-version check would pull old copies out mid-deploy.
- Readiness never depends on Unite, WhatsApp, Meta or AI, so a vendor outage cannot take the API out of rotation.
- Workers are watched by heartbeats and absence-of-success alerts.

### Environments (PADR-060, PADR-055)
Production ap-south-1 with ap-south-2 recovery. Development and test in ap-south-1, separate account, synthetic data only. The live Unite proof runs from production under the controlled-proof rules (05e §8).

### Classification
- Build for launch: everything above.
- Design the seam now: recovery replica, second NAT gateway, shared rate-limit store, customer-managed keys, regional deployments.
- Not needed until measurements justify: the section 20 steps.
- Never: patient data outside production; a global edge for the API; admin or bypass roles for the app; microservices or Kubernetes before measurements.

---

## 20. Scalability Architecture

Own-words check: passed 2026-10-15 (check 5, load balancing, 3/4)

### Order (PADR-055 E; vertical first)
Database: bigger instance → read replica → work-table partitioning → broker behind the dispatcher; database-per-tenant only as a premium seam. API and workers: more copies. Each step waits for its trigger; triggers are measured continuously and reviewed monthly.

### Measured triggers (PADR-055 E; amended by PADR-061, 05e §7)

| Measurement | Threshold | Step |
|---|---|---|
| Database CPU, credits, latency | p95 CPU > 60% for an hour on 3 days/week; credits < 20%; API p95 > 500 ms from the database | Next instance size |
| Connections | > 60% of max_connections | PgBouncer in transaction mode |
| Pool (a) | Oldest due item > 30 s | Add a pool (a) copy |
| Pool (b) | Timer lag > 60 s | Add a pool (b) copy |
| Work table | Dead tuples > 20% for an hour; vacuum behind; > 5 M rows; claim p95 > 1 s | Partition by pool |
| Work-table writes | > 30% of primary writes or > 500 items/s sustained | Evaluate a broker |
| Reporting | Dashboards > 20% of primary CPU, or recompute backlog > 15 min | Reporting replica |
| Search | p95 > 300 ms at peak after tuning, or > 50 M rows | Replica search, then an in-country engine |
| Recovery | Third clinic; a contract requirement; or the first tenant with Scheduling as system of record | Recovery replica in ap-south-2 |
| API copies | > 4 copies or inaccurate limits | Shared in-country rate-limit store |
| Telemetry | > ~$400/month, tenant dashboards, or > 3 engineers | Managed Prometheus and Grafana (PADR-059) |

### Why it scales without early complexity
- Isolation does not multiply with tenants (PADR-003); fairness is enforced at claim time (PADR-049).
- Queries and constraints lead with `tenant_id`; availability queries are bounded by date and Location (PADR-061).
- Heavy work leaves the request path: inbound acknowledged first, recomputes in pool (d), async exports (PADR-045, PADR-052, PADR-013).
- Each later step plugs into an existing interface: dispatcher, search layer, read views, tenant resolution point (PADR-049, PADR-053, PADR-034, PADR-003, PADR-060).

### Before launch
A load test at three times the first tenant's peak, recording claim latency, bloat and vacuum, search p95 and RLS overhead; pass = p95 latency and queue ages; recompute bursts must not push API p95 above target (PADR-055 E, PADR-057 A8, 05e §10).

### Classification
- Build for launch: vertical-first sizing, horizontal copies, trigger review, load test.
- Not needed until measurements justify: every step in the table; module extraction; database-per-tenant.
- Never: adding servers without isolating the noisy work (PADR-022).

---

## 21. Reliability Architecture

### Nothing lost, nothing doubled
- Work commits with its change (PADR-005, PADR-049). At-least-once made safe by event-ID dedupe, execution keys, idempotency keys and unique source IDs (PADR-013, PADR-016, PADR-051).
- External calls: `submitting` first, reconcile before resend, one operation per record (PADR-047).
- Incomplete snapshots are never diffed; absence goes to staff (PADR-046). Inbound is never rejected; sweeps recover lost leads (PADR-045).

### Correct in time
`drop_after` everywhere — never late as if on time; anchored waits follow reschedules; held messages are sent after repair only if still useful, once (PADR-049, PADR-051, PADR-048).

### Containment and graceful degradation
- Bulkheads, fairness, endpoint and connection limits, template-level health (section 14).
- Vendor outages never affect readiness (PADR-055 F); AI fails closed to staff (PADR-054).
- Commercial states never silence a patient: suspension keeps reminders and holding replies; allowances protect transactional messages; AI exhaustion hands off (PADR-031, PADR-022, PADR-054 J).
- Double booking is impossible by constraint; patients are told only after the system of record confirms (PADR-061, PADR-047).

### No silent failures
Absence-of-success alerts, dead letters with owners, needs_attention queues, unmapped-code and unmapped-value alerts; fail closed on missing tenant context, archived fields, scope lag and unknown codes (PADR-049, PADR-059, PADR-027, PADR-037, PADR-003, PADR-004, PADR-033).

### SLOs (PADR-059 B)
API 99.9% over 30 days; reminders within 5 minutes 99%; inbound WhatsApp stored, acknowledged and routed within 1 minute 99%; p95 staff reads 500 ms, search 300 ms; queue ages as leading indicators.

### Classification
- Build for launch: everything above; Multi-AZ database, three-zone API, Keycloak ≥ 2, automatic worker restart.
- Design the seam now: recovery replica.
- Never: blind retries; late sends; cancellation from absence; fallback senders.

---

## 22. Observability Architecture

### Telemetry content (PADR-059 A, PADR-020, 05e §2.7 fix 4)
- IDs, counts, durations, status codes and kinds only — never message text, names, phones, e-mails, appointment details, search text, prompts or free text. Tenants by `tenant_id`.
- Enforced by structured logging helpers without free-text fields, central redaction and the CI privacy test.
- Outside the app: PostgreSQL logs terse with parameter-length limits (or kept out of CloudWatch); Keycloak events redacted; no search terms or credentials in URLs for load-balancer and WAF logs. The privacy test scans these groups.
- Telemetry stays in the deployment's regions; no foreign SaaS error tracker.

### Tooling and traceability (PADR-059 F)
- CloudWatch, CloudTrail, AWS Config and the guard; OpenTelemetry in code with an exporter setting; log retention 30 days and never beyond the 35-day erasure lag.
- One correlation ID end to end; a permission-protected per-booking timeline; workflow run history, AI interaction records and webhook delivery logs, all IDs only.

### Alerts (PADR-059 C; 05e §2.7, §7)
- Page: SLO fast burn; any reminder > 5 minutes late; pool (a) oldest item > 30 s for 5 minutes; oldest P0 age in pools (a) and (b); region guard failure; cross-Region copy lag (now − latest restorable time of the replicated backup, a scheduled check) with the threshold at or below the 60-minute region target; vault copy older than about 26 hours; database storage or credits; no worker success in (a) or (b); mass deletion in a tenant.
- Ticket: replica lag > 60 s (when present); vacuum; daily cost over budget; AI-policy and region denials; certificate expiry (managed, auto-renewing); a tenant at 80% of a limit.
- Owned queues: clinic (needs_attention, missing, rebook), tenant admin (unmapped values, templates, endpoints), platform (parked items, contract checks, mass-absence).
- Every page links to a runbook; queue health = oldest-item age.

### Runbooks and on-call (PADR-059 D, E)
About 9 one-page runbooks (API down, database, queue backlog, WhatsApp/Meta, Unite, single-tenant restore, region failure, guard failure, security incident including cross-tenant exposure). One person on call; a notification channel with no patient data; clinic contracts promise business-hours response, best effort at night, until a second person joins; a note after every page.

### Classification
- Build for launch: everything above.
- Design the seam now: the OpenTelemetry exporter.
- Not needed until measurements justify: managed Prometheus and Grafana; self-hosted stacks.
- Never: personal data in telemetry; telemetry outside the deployment's regions.

---

## 23. Security Architecture

- Isolation and identity: sections 4, 8, 9 (PADR-003, PADR-019, PADR-020, PADR-039, PADR-040, PADR-023).
- Encryption (PADR-041): TLS everywhere; database, backups, files and logs encrypted with KMS keys in ap-south-1 replicated to ap-south-2; AWS-managed keys at launch, customer-managed on contract; backup-reading keys in the backup account, unusable by production; key use limited and logged; deletion rights tight.
- Secrets in Secrets Manager only; per-connection integration credentials readable inside the tenant transaction; client secrets hashed; per-subscription signing keys.
- Edge: WAF, regional load balancer, private subnets, region-deny SCPs (PADR-055 D, PADR-057 D).
- Inbound signature verification before parsing; hosted-form origin, key, rate and bot checks; SSRF egress filter (PADR-045, PADR-050).
- Application: CSRF protection; credentials in headers only; no identifiers in URLs; signed URLs only after authorization; no tenant code; cross-tenant 404 identical to unknown; AI bounded by actions and validators (PADR-039, PADR-044, PADR-013, PADR-020, PADR-051, PADR-003, PADR-054).

### Compliance mechanisms as product settings (05e §1, PADR-060)
No jurisdiction's rules in code. Mechanisms for the owner's team:
- Hosting location as a deployment setting, shown at signup and in admin.
- Consent and opt-out records with evidence; the objection record kept after erasure (PADR-035, PADR-042, PADR-048).
- Erasure with ledger and name sweep; tenant-decided retention holds (PADR-029, PADR-042).
- Audit of patient-record views, held-record views, API requests per client, grants and denied escalations (PADR-024, PADR-040, PADR-044).
- Tenant-approved operator access; optional allowed-access-location setting (PADR-023).
- Field visibility; per-tenant data classification; the sub-processor register (PADR-036, PADR-024, PADR-060).

### Security testing (PADR-057 A11)
Dependency, image and secret scans plus static analysis in CI; a manual review of authentication and the public API before go-live; a third-party penetration test is the owner's decision.

### Classification
- Build for launch: everything above.
- Design the seam now: customer-managed keys; sender-constrained tokens.
- Not needed until measurements justify: field-level encryption; crypto-shredding.
- Never: secrets in code or logs; standing super-admin; personal data in webhooks or the feed.

---

## 24. Testing Strategy

### Layers (PADR-057 A, amended)
1. Unit tests for domain rules (no database).
2. Integration tests on real PostgreSQL 18: migrations from empty and previous release; outbox; claims; feed order.
3. Contract tests with recorded fixtures for Unite, WhatsApp, Meta, Keycloak, webhooks; no live CI calls.
4. Tenant-isolation suite (blocks release): every table and route, no-context requests, FORCE RLS, no bypass, `SET LOCAL` through the pool, jobs, webhooks, search, exports, rollups, feed, AI retrieval; a table without a policy fails the build.
5. Permission and scope matrix generated from the catalogue.
6. Telemetry privacy test across app, database, Keycloak and load-balancer logs.
7. End-to-end flows with synthetic data (lead to visit, inbound WhatsApp, consent withdrawal, erasure, suspension).
8. Load test at 3× peak; pass = p95 and queue ages.
9. Deploy test: rolling expand/contract under load; readiness unaffected by a Unite outage.
10. Recovery drills (section 25). 11. Security checks (section 23).

Release gates: isolation, privacy, migrations, contracts, security scans, and the region guard for any AWS policy or AI gateway change (PADR-057 C).

### Design tests named in the decisions
- API: cross-tenant 404; merged and erased IDs; idempotency cases; 412/428; collections not deletable by Merge Patch; omitted fields; feed gap test (PADR-013, PADR-043).
- Queue: crash after the external call reconciles without duplicates; fencing; ordering-key exclusivity; fairness under 10,000 bulk items; a slow receiver does not delay sends; SSRF (PADR-049, PADR-050).
- Unite simulator: failed and partial snapshots, disappearances, cancel-and-recreate, lost create response, three outcomes, unknown codes, token failure (PADR-046, PADR-047).
- Workflows on a fake clock: anchored reminders, origin rules, loop layers, breaker, fail-closed conditions, template allow-list (PADR-051).
- Reporting: no stale "fresh" rollups, no-op re-reads, coalescing, rebuild after restore, revenue omission, month lock (PADR-052).
- Search: tier isolation, holds, erasure, name variants per script, phone formats (PADR-053).
- Scheduling: concurrent booking of one resource (one wins, one conflict); overbooking only with permission and reason; reservation expiry; daylight-saving tests for two country packs; attendance actions on owned vs external Locations; assistant booking with a reservation (05e §10).
- Suspension: reminders continue; one holding reply per 24 h; human decision at 30 days.
- AI proof: injection suite through every untrusted input; region guard; output validator; refusals; no assistant for shared, unresolved, held or erased Contacts; confirmation before booking; hand-off cases; reply cap; no prompts in logs; pool isolation.

### Proofs on AWS (PADR-057 B, D; PADR-058)
App role without BYPASSRLS and FORCE RLS; `SET LOCAL` through the pool; RLS overhead; word characters per script; replica replay functions; btree_gist under concurrency; AWS Backup and Vault Lock behaviour; the region guard run in non-production.

### Rules
Synthetic data only; architecture tests for boundaries and verticals; CI registry checks for work kinds, triggers, actions and rollup kinds (PADR-016, PADR-026, PADR-049, PADR-051, PADR-052).

### Classification
- Build for launch: all of the above.
- Not needed until measurements justify: chaos tooling in production.
- Never: production data in tests; live vendor calls from CI.

---

## 25. Disaster Recovery

### Targets per failure (PADR-058 A, PADR-011)

| Failure | RPO | RTO | Source |
|---|---|---|---|
| Instance or zone | about zero | ≤ 5 min | Multi-AZ failover |
| One tenant's data damaged | any point in 35 days (newest ~5 min behind) | hours | PITR to a separate server + single-tenant procedure |
| Region, before a recovery replica | ≤ 1 h (measured target) | ≤ 24 h | Cross-Region backup replication |
| Region, after a recovery replica | ≤ 5 min | ≤ 4 h | Promote the replica |
| Account compromise or deleted backups | ≤ 24 h | 24–48 h | Backup-account vault |
| Both regions | no automatic path | not defined | Owner decides |

There is no single RPO.

### Three copies, three jobs (PADR-058 B, C; 05e §2.5, §2.7)
- Multi-AZ for zones; PITR (35 days) and RDS cross-Region replication for mistakes and region loss, under RDS control; a backup account in ap-south-2 with an AWS Backup vault and Vault Lock, fed by daily snapshot-only rules, for compromise.
- Why snapshot-only: a continuous AWS Backup rule would take over the RDS backup window, and continuous backups cannot be copied.
- Vault Lock governance mode first; compliance mode only after a cooling-off test and owner confirmation, because it is irreversible. Maximum retention 35 days = erasure lag. No database file exports.
- Ready in the recovery region before any incident: replicated backups, images, secrets, keys, infrastructure code, a drilled runbook (PADR-055 G).

### Single-tenant restore (PADR-021, PADR-058 D)
1. Maintenance mode. 2. Stop the cause. 3. PITR copy to a separate server. 4. Copy back the related record set by IDs, skipping erased IDs. 5. Reconcile later changes and re-fetch externally owned fields. 6. Rebuild derived data. 7. Re-arm skipped reminders once if still ahead, otherwise put them on a call list for the clinic. 8. Reopen after checks pass and staff sign off.
- Restore writes produce `restore` feed entries but no business events, so nothing fires twice. Other tenants are never touched. Tombstoned tenants cannot be restored.
- Scheduling-owned Locations hold the only booking copy, so the first such tenant triggers the recovery replica (PADR-061).

### Drills (PADR-058 E, amended)
Quarterly zone failover and single-tenant restore; twice-yearly region drill at realistic data size, recording RPO, RTO against size and manual steps; one backup-account restore before go-live; each drill dated and the runbook updated the same day.

### Classification
- Build for launch: targets, three copies, backup account and vault, restore procedure with re-arm, automated restore tooling (PADR-021), drills, mass-deletion alert.
- Design the seam now: recovery replica, built on its trigger.
- Never: whole-database restore for one tenant; edited backups; restoring tombstoned tenants.

---

## 26. Cost / Operations

### Cost (PADR-055 H, PADR-059 F)
- One clinic at launch about $400–450 a month; fifty clinics with a recovery replica, bigger database and WAF about $1,850 (≈ $37 each); test environment about $200. List prices of 2026-10-12, excluding VAT, support, AI and people. Observability $30–60 for one clinic, $150–400 at 50 (unverified).
- Mostly fixed cost, so cost per tenant falls quickly.
- WhatsApp is paid by each tenant to Meta, with per-country prices shown; AI is pay-per-use against the plan allowance once on (PADR-022, PADR-054 J, 05e §8).
- Controls: measured triggers, plan limits and fairness, a daily budget ticket (PADR-022, PADR-059).

### Operations for 1–2 developers (PADR-055, PADR-059, PADR-060)
- One deployment, one database, CloudWatch, managed services.
- Recurring: monthly trigger and alert review; Keycloak upgrades; drills; daily AI contract check and quarterly model review once AI is on; certificate and key rotation.
- Country packs and script packs maintained as reviewed, tested data; per-tenant locale review at onboarding; sub-processor register kept current.
- Onboarding: provisioning, connection mapping, availability for Scheduling-owned Locations, mentor-default lists confirmed with the tenant, doctor-to-resource links (PADR-021, PADR-061, 05e §2.8, §3).
- Named owners for every queue: needs_attention, rebookings, missing appointments, import review, unmapped values, erasure reviews, dead letters.

### Classification
- Build for launch: cost and limit dashboards, budget ticket, runbooks, rota, pack process.
- Not needed until measurements justify: managed Prometheus and Grafana; reserved AI capacity.

---

## 27. Deployment Strategy

- One repository; images in ECR; Terraform; production created from code; CI runs the layers and blocks failing releases (PADR-055 C, PADR-057 C).
- Rolling deploys with ≥ 2 API copies behind the readiness check (PADR-055 F):
  - migrations follow expand/contract and run as a one-off task before the new version starts;
  - old and new versions run side by side;
  - workers finish claimed items before stopping, with leases covering crashes;
  - risky changes sit behind feature flags;
  - rollback = redeploy the previous image, safe because migrations are backward compatible (PADR-025).
- The API changes additively within `/v1`; breaking changes need a new version and 12 months overlap (PADR-013).
- Environments: production for all tenants; non-production in a separate account with synthetic data; partner sandboxes with synthetic data (PADR-060, PADR-044).
- Pool (e) runs 0 copies until the AI gates pass; AI features are switched on per tenant (PADR-054, PADR-055 A).
- Tenant rollout: provisioning from templates (PADR-021); message types move to the CRM only on a cutover date when the old sender stops (05e §2.8); a Location's booking system of record changes only by planned migration (PADR-061); go-live import with an agreed review threshold (PADR-032).

### Classification
- Build for launch: everything above.
- Design the seam now: a second regional deployment with a global tenant directory and login routing (PADR-060).
- Never: hand-built production; migrations that break the running version; patient data outside production.
---

## Additions accepted after the first draft (2026-10-15)

These decisions were accepted after the sections above were written. Where the body text differs, this section governs. Full text: claude/05e_CRM_DECISIONS_STAGE15-16.md sections 11–12.

| Decision | What it adds | Sections affected |
|---|---|---|
| PADR-062 Patient notification types and the message cutover | Confirmation, reminders, reschedule and cancellation notices are platform-defined notification types run as protected system workflows. Tenants edit wording, timing within bounds and Locations, not triggers. Each type has a per-tenant switch with a start time; switching on records that the old sender of that type is off and shows the impact. At the start time, reminders are armed once for existing future bookings (previewed). A 14-day duplicate watch and rollback list follow every cutover. Every type has a platform category; recall, review requests and reactivation are marketing. | 11, 15 |
| PADR-063 First sync of a new external connection | The first complete snapshot per window of a new connection is a silent baseline (origin `import`, no business events), so no confirmations or reminders go out for old bookings. Patients are created from the appointments found, with strong matching. Normal change detection starts after the baseline. | 11, 13, 15 |
| PADR-064 Campaigns | Audience from a saved filter (consented Contacts only), marketing template, schedule, per-contact-point dedupe, contact-time windows, results (sent, delivered, read, replied, booked within N days). Needs the marketing-send permission; counts against the monthly automation allowance with fairness. | 11, 15, 17 |
| PADR-065 Workflow catalogue additions and confirm-by-reply | Business-hours condition (locale component); related-record conditions and exits (upcoming booking, days since last visit) through read views; round-robin assignment within a role and Location; due dates in working days. Reminder templates carry quick-reply buttons; "Confirm" sets the attendee to confirmed (Scheduling-owned Locations) or writes the confirmation to the external system through the external-write path; "Need to change" opens a staff task or the assistant. | 11, 15 |
| PADR-066 Platform billing | Plans and bundles as data; purchase, invoices and renewals through a payment-provider adapter; renewal reminders; the bundle state drives the tenant lifecycle with its human gate. No card data stored. | 4, 26 |
| PADR-067 Import tooling details | Dry run with counts; uploaded files deleted after 7 days; batch IDs on every imported record; rollback of a batch before go-live; no WhatsApp history import at launch; imported enquiries keep their original date with imported provenance. The erasure ledger keeps a keyed fingerprint of an erased person's phone numbers and e-mail addresses (tenant setting, on by default), used only to block re-import. | 6, 23 |
| PADR-068 Technology stack and client scope | TypeScript on Node.js for the API and worker pools; React web app, responsive and installable; native app later on the public API. SQL-first data access through the one tenant-transaction helper; OpenAPI as the source of truth with generated types; work-queue implementation chosen in Stage 17. | 19, 24, 27 |
| Corrections (05e §11.1) | Customer-managed KMS keys for every copied backup (multi-Region key for cross-Region RDS backups; the backup account's own key for vault copies). One resource-occupancy table (bookings and reservations) under the exclusion constraint. Every retention hold has a reason and a review date with a reminder. Custom-field breakdowns run on the primary until a replica exists (one per user, 10 s limit). Suspension holding reply at most one per conversation per 24 hours. | 5, 6, 17, 23, 25 |
| Safety additions (05e §12.1) | Fixed per-workflow cap during a tenant's first 7 days (200 actions per workflow per hour). Per-conversation cap on workflow message actions (one per workflow per conversation per hour; ten automated messages per conversation per day). Hot-record alert: the same record written by the same API client more than 20 times in 5 minutes. | 15, 20, 22 |

## Accepted Decisions Register

Full text in the decision records (Index). "Accepted" is the date in the index. Sections are this blueprint's.

| PADR | Accepted | Sections | Summary |
|---|---|---|---|
| 001 | 2026-10-06 | 1, 2, 3 | Four layers: core, vertical module, tenant configuration, integration adapter |
| 002 | 2026-10-06 | 1, 10 | Generic stable core names; vertical vocabularies; tenants change labels only |
| 003 | 2026-10-06 | 4, 6, 23 | Shared PostgreSQL, tenant_id, RLS with FORCE and one standard policy, plus app scoping |
| 004 | 2026-10-06 | 6, 7 | Custom fields: JSONB keyed by immutable IDs, definitions in Platform, typed index table, lifecycle |
| 005 | 2026-10-08 | 11, 13, 14 | Transactional outbox; explicit process states; `submitting` before every external call |
| 006 | 2026-10-14 | 5, 11 | External booking system wins on its fields; CRM writes only through PADR-047 |
| 007 | 2026-10-14 | 9 | Tenant-composed roles over platform permissions and scopes; break-glass, treating doctor |
| 008 | 2026-10-13 | 3, 19 | Modular monolith with enforced boundaries; extraction on triggers |
| 009 | 2026-10-08 | 15 | Constrained, versioned, durable workflow automation |
| 010 | 2026-10-14 | 8 | Global identity, per-tenant Memberships, tenant-bound sessions; Keycloak; SSO; MFA |
| 011 | 2026-10-14 | 25 | Backup and recovery per failure; backup account; maintenance mode; mass-deletion alert |
| 012 | 2026-10-08 | 16, 17 | Rollups and PostgreSQL search first; E.164 phones; scoped cache keys |
| 013 | 2026-10-08 | 10 | Public API contract; idempotency, If-Match, RFC 9457, cursors; Scheduling actions (amended) |
| 014 | 2026-10-06 | 5 | Contact, Inquiry, Deal, Booking, Conversation; links on attendees; Deal Party, subject link |
| 015 | 2026-10-14 | 4, 5 | Tenant = customer business; Locations inside; isolation boundary = tenant |
| 016 | 2026-10-08 | 3, 13 | Modules by capability; commands, business events, change-feed entries |
| 017 | 2026-10-06 | 1, 7 | Ordered placement checks; list classification; mapping ownership; referral counts only |
| 018 | 2026-10-08 | 17 | Revenue attribution by explicit links; unattributed never guessed |
| 019 | 2026-10-08 | 4, 14 | Tenant from session or token only; discovery vs processing; narrow dispatcher role |
| 020 | 2026-10-14 | 4, 22 | Tenant boundary for caches, files, logs, search, messages, webhooks, AI |
| 021 | 2026-10-14 | 4, 25 | Provisioning, self-serve signup, maintenance, single-tenant restore, export |
| 022 | 2026-10-14 | 7, 10, 14, 20 | Plan limits as data; fairness; priority classes; pools; rate limits |
| 023 | 2026-10-14 | 9 | Operator access through temporary, tenant-approved, read-only Membership |
| 024 | 2026-10-14 | 2, 6 | Footprint in one country; sub-processor register; classification per tenant (superseded in substance by 060) |
| 025 | 2026-10-14 | 6, 27 | Expand/contract schema changes; verified per-tenant backfills |
| 026 | 2026-10-14 | 3 | Vertical extension mechanisms A–E; no core-to-vertical dependency |
| 027 | 2026-10-14 | 5 | Attendee and resource links; three status dimensions; raw vendor codes |
| 028 | 2026-10-14 | 5 | Shared contact points; relationship types; guardian and representative access |
| 029 | 2026-10-14 | 5, 6 | Five deletion operations; UUID-only erasure ledger; 35-day erasure lag |
| 030 | 2026-10-14 | 6 | Related record sets; per-tenant export format |
| 031 | 2026-10-14 | 4 | Lifecycle states; pause primitive; suspension protecting patients; offboarding |
| 032 | 2026-10-14 | 5, 6 | Data migration: conservative identity, provenance, review queue; no national IDs |
| 033 | 2026-10-14 | 5, 9 | Service relationship projection for the treating-doctor scope |
| 034 | 2026-10-08 | 6, 17 | Reporting reads published read views; events are freshness signals |
| 035 | 2026-10-14 | 11, 15 | Message categories; reminders transactional; contact-time preferences |
| 036 | 2026-10-14 | 7, 9 | Field catalogue; single field-visibility enforcement point |
| 037 | 2026-10-14 | 7, 11 | Mapping ownership by meaning; unmapped values never block |
| 038 | 2026-10-08 | 7 | Bounded, versioned tenant parameters that affect metrics |
| 039 | 2026-10-14 | 8 | Keycloak; MFA, passkeys, AAL2 sessions; front-desk model; revocation at use |
| 040 | 2026-10-14 | 9 | Permission catalogue; scope on assignment; escalation blocked; one enforcement point |
| 041 | 2026-10-14 | 23 | TLS; KMS and Secrets Manager in-region; backup keys in the backup account |
| 042 | 2026-10-14 | 6, 23 | Tenant decides erasure or hold; held-record access; objection record kept |
| 043 | 2026-10-08 | 12, 13 | Commit-ordered change feed; thin signed webhooks; origin `assistant` (amended) |
| 044 | 2026-10-08 | 8, 10 | Service clients, OAuth with PKCE, scopes as permissions, per-client limits |
| 045 | 2026-10-08 | 11, 12 | Inbound routing table, per-tenant inbox, dedupe, sweep, hosted forms |
| 046 | 2026-10-08 | 11 | Unite snapshot diffing; absence never a cancellation; rebook linking; grace hold |
| 047 | 2026-10-08 | 11 | External writes: operation records, reconcile first, three-outcome rule |
| 048 | 2026-10-08 | 11 | WhatsApp adapter; storage region per number (amended); effective category; template health |
| 049 | 2026-10-08 | 14, 20 | PostgreSQL work queue: SKIP LOCKED, leases, fencing, ordering keys, pools (a)–(e) |
| 050 | 2026-10-08 | 12 | Webhook delivery: 15 s timeout, per-endpoint limits, ~3 days retries, SSRF filter |
| 051 | 2026-10-08 | 15 | Workflow runtime: versions, anchored waits, guards, idempotent steps, layered loop protection |
| 052 | 2026-10-08 | 17 | Reporting read model; primary reads until a replica exists (amended) |
| 053 | 2026-10-11 | 16 | PostgreSQL search table with tiers; script and language packs (amended) |
| 054 | 2026-10-12 | 18 | AI: gateway, bounded autonomy, assistant actor, validation, hand-off, pool (e) (amended) |
| 055 | 2026-10-12 | 19, 20, 21, 25–27 | Infrastructure, topology, health checks, deploys, scaling triggers (amended) |
| 056 | 2026-10-13 | 18 | AI provider path: Bedrock in-Region and `in.` profiles; Target B archived |
| 057 | 2026-10-13 | 24 | Test layers, proofs, release gates, AI region guard (amended) |
| 058 | 2026-10-13 | 25 | Recovery targets per failure, backup account and vault, restore follow-up, drills (amended) |
| 059 | 2026-10-13 | 22 | Observability without personal data, SLOs, alerts, runbooks, on-call (amended) |
| 060 | 2026-10-14 | 1, 2, 4, 7, 19, 27 | One country-neutral production deployment; locale component and country packs |
| 061 | 2026-10-14 | 5, 10, 11, 17 | Scheduling as booking system of record when a Location has no booking connection |
| 062 | 2026-10-15 | 11, 15 | Patient notification types as protected system workflows; per-type cutover switch, backfill, duplicate watch |
| 063 | 2026-10-15 | 11, 13, 15 | First sync of a new connection is a silent baseline (no business events) |
| 064 | 2026-10-15 | 11, 15, 17 | Campaigns to consented Contacts with dedupe, windows, results and allowance |
| 065 | 2026-10-15 | 11, 15 | Workflow catalogue additions; confirm-by-reply |
| 066 | 2026-10-15 | 4, 26 | Platform billing through a payment-provider adapter |
| 067 | 2026-10-15 | 6, 23 | Import dry run, batch rollback, file retention; erasure fingerprint blocks re-import |
| 068 | 2026-10-15 | 19, 24, 27 | TypeScript and React; responsive web first; SQL-first through the tenant helper |

---

## Known open items (product and technical only)

Proofs not yet run (no AWS accounts exist yet; PADR-057, PADR-058, 05e §2.1):
1. RLS proofs on RDS PostgreSQL 18: app role privileges and BYPASSRLS, FORCE RLS, `SET LOCAL` through the application pool, RLS overhead.
2. btree_gist exclusion constraint under concurrent bookings (PADR-061).
3. Word characters and trigram behaviour for every supported script, before its name pack is enabled (PADR-053 amendment).
4. Replica replay functions callable by the app role (needed once a replica exists).
5. AWS Backup support for the instance, cross-account copy, Vault Lock on copied-in recovery points, replicated-copy expiry at 35 days; the restorable-time API field for the copy-lag alert.
6. Region guard run in AWS non-production: `aws:RequestedRegion` behaviour for `in.` calls in both Regions; model families offered under `in.`; a model end-of-life watch item (PADR-056; 05e §2.6).
7. AI proof (gate 3) on test data, including model choice on the tenant's languages.
8. The first zone, single-tenant, region and backup-account drills.

Values to measure:
9. Region-loss RPO before a replica: the restorable-time lag of the replicated copy (target ≤ 1 hour).
10. Load-test numbers: the first tenant's peak volumes; until supplied, the PADR-055 E design numbers.
11. Search index types and pg_trgm thresholds; RLS overhead; custom-field planner statistics (PADR-004, PADR-053).
12. Unit prices marked unverified (PADR-055 H, PADR-059 F).

Vendor behaviour to verify on test data before relying on it (PADR-046, PADR-047, PADR-018):
13. Unite: cancelled appointments returned with CVI; reschedule keeps the appointment ID; partial updates (the design stays fresh-read either way); whether finance reversals carry the original appointment ID.
14. WhatsApp: message deletion for erasure through Cloud API (PADR-048).

Product inputs still owed:
15. The first tenant's automation list (mentor starter set in the build plan) and confirmation of the mentor-default lists at tenant setup (05e §2.8, §3).
16. Which third-party integration platforms to list and test at launch (PADR-044 Stage 07).
17. The first tenant's WhatsApp number migration and Meta access (Launch Scope Decision Stage 07 note).
18. Work-queue implementation in TypeScript: the platform's own dispatcher or a library that meets every PADR-049 rule — decided in Stage 17 by a spike against the work-queue proof (PADR-068).
19. Operational values still open under Q-039 (mentor defaults in force): change-feed retention 30 days, idempotency-key retention 24 hours, token lifetime 15 minutes, workflow chain depth 3, circuit-breaker threshold, run-history 90 days; plus the PADR-061 reservation hold of 10 minutes. The blueprint uses them as recorded.
20. The multi-party deal model check (R-004) required before the Deal Party build (PADR-014 Stage 06 note).

Unite Finance feed (owner fact, 2026-10-15):
26. The Finance API is consume-once and Ledsak pulls it today, so the PADR-046 Finance re-read design is not built; the feed is designed at its milestone (Q-055; starting proposal in claude/05e section 13). Rule in force now: only the future production consumer calls the live Finance endpoint.

Record inconsistencies found in the first draft (items 21–25): all resolved on 2026-10-15 by the accepted corrections in 05e §11.1 and §12 — customer-managed keys for copied backups; one occupancy table for bookings and reservations; hold reasons with review dates; breakdowns on the primary until a replica exists; holding reply at most one per conversation per 24 hours.
