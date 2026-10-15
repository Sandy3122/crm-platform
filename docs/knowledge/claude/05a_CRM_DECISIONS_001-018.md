> Re-organized on 2026-10-14 (Stage 16, explicit structure change, not silent). This file holds PADR-001 to PADR-018 (with the original document header, rules and ADR template), moved verbatim from claude/05_CRM_ARCHITECTURE_DECISIONS.md (Part 1, retired in Stage 16 because it exceeded the full-read limit). Only the Status lines of the decisions accepted on 2026-10-13/14 were changed. Read the index claude/05_CRM_DECISIONS_INDEX.md first. Later notes in claude/05_CRM_ARCHITECTURE_DECISIONS_PART2.md (Stages 12–14) and claude/05e_CRM_DECISIONS_STAGE15-16.md (Stages 15–16) are the later record and override this file where they differ.

# CRM Architecture Decisions

Six decisions were Accepted on 2026-10-06 by the project owner's delegation ("Manage it"): PADR-001, PADR-002, PADR-003, PADR-004 (with its Stage 04 refinements), PADR-014 (with its Stage 03 amendments A–E) and PADR-017 (with its Stage 04 additions). All explicit changes that were pending approval were approved on the same date. Three caveats were recorded with that approval: (1) the specific identity provider product stays provisional until Stage 13 (PADR-039); (2) "UAE-located operators only" is an interim operating rule pending Q-024 (PADR-023 Stage 05 amendments); (3) legal questions Q-001, Q-024, Q-025, Q-029, Q-034 and Q-038 are architecture-impacting open questions.

Stage 06 (2026-10-07): PADR-013 validated and RECOMMENDED FOR ACCEPTANCE; new PADR-043 (change feed and outbound webhooks) and PADR-044 (API clients, authentication, scopes and rate limits) recommended for acceptance; Stage 06 notes on PADR-004, 006, 017 (proposed amendment, pending owner), 019, 021, 022, 027 (refinement), 029, 036, 039. Acceptance of these is an owner decision (10, Stage 06 owner decisions).

Stage 07 (2026-10-07): new PADR-045 (inbound routing and inbox), PADR-046 (Unite adapter: change detection and reconciliation), PADR-047 (external write operations) and PADR-048 (WhatsApp channel adapter), all RECOMMENDED FOR ACCEPTANCE (owner decision, 10). Proposed change to PADR-005 (operation records; process state `created_in_external` renamed `applied_in_external`) pending the owner. Stage 07 notes on PADR-005, 006, 015, 018, 020, 024, 027, 029, 031, 035, 037. PADR-013, 043 and 044 are still awaiting the owner's acceptance decision.

Stage 08 (2026-10-07): new PADR-049 (asynchronous work: PostgreSQL work queue, claim and lease, fairness, delivery semantics; resolves Q-013) and PADR-050 (outbound webhook delivery), both RECOMMENDED FOR ACCEPTANCE. PADR-005 (with its Stage 07 proposed change), PADR-016 and PADR-019 (with a Stage 08 refinement: crm_dispatcher gets UPDATE on the work table's claim columns — state, claimed_by, lease_until, attempt, claimed_at; wording aligned in Stage 09) validated and RECOMMENDED FOR ACCEPTANCE. Stage 08 notes on PADR-008, 009, 020, 021, 022, 031, 034, 035, 039, 043, 045, 046, 047, 048. All acceptances are owner decisions (10, Stage 08 owner decisions); until then these decisions stay Proposed.

Stage 09 (2026-10-07): PADR-009 validated with the new PADR-051 (workflow runtime: versions, triggers, time, idempotent steps, loop protection, permissions); both RECOMMENDED FOR ACCEPTANCE. Recorded change to PADR-046 (Proposed): the cancellation grace hold applies to automation triggers whatever the tenant's Q-016 choice (PADR-046 Stage 09 note). Stage 09 notes on PADR-009, 027, 035 (shared contact point resolved), 036, 040, 046, 049. Acceptance is an owner decision (10, Stage 09 owner decisions).

Stage 10 (2026-10-08): the owner answered "yes" to all recommended decisions. ACCEPTED on 2026-10-08: PADR-005 (with the Stage 07 operation-record change and the rename to `applied_in_external`), PADR-009, PADR-013, PADR-016, PADR-019 (with the Stage 08 refinement), PADR-043, PADR-044, PADR-045, PADR-046 (with the Stage 09 change), PADR-047, PADR-048, PADR-049, PADR-050, PADR-051. The PADR-017 Stage 06 amendment was APPROVED (Q-041) and then changed by the owner the same day: the CRM keeps referral COUNTS per referrer and month (locked monthly), not commission amounts. Q-033 decided: the referrer is a separate credit. New PADR-052 (Reporting read model) RECOMMENDED FOR ACCEPTANCE; PADR-012 (analytics side), PADR-018, PADR-034 and PADR-038 validated in Stage 10 and RECOMMENDED FOR ACCEPTANCE (owner decision, 10). Totals after that: 20 Accepted, 32 Proposed. Later on 2026-10-08 the owner answered "Yes" to the Stage 10 recommendations: PADR-012 (analytics side), PADR-018, PADR-034, PADR-038 and PADR-052 ACCEPTED. Totals: 25 Accepted, 27 Proposed (PADR-001 to PADR-052).

Stage 11 (2026-10-11, fast mode): new PADR-053 (Search architecture) ACCEPTED by the owner on 2026-10-11 ("As recommended -> Yes"), together with the validation of PADR-012's search side (PADR-012 Stage 11 note; no amendment to its Accepted text). Stage 11 notes on PADR-004 (Launch Scope annotation: full-text search over custom fields is Build for launch), PADR-013, PADR-015, PADR-018, PADR-020, PADR-022, PADR-029, PADR-032 (recorded change: PIN strong match within the same connection AND Unite clinic), PADR-036, PADR-046 and PADR-047 (Unite vendor answers of 2026-10-09 and 2026-10-10). Totals: 26 Accepted, 27 Proposed (PADR-001 to PADR-053).

Terminology (owner decision 2026-10-07): "v1" and "Build in v1" in this document mean the launch release and "Build for launch" (see Launch Scope Decision below).

All other decisions below are **Proposed** unless their Status line says ACCEPTED. They emerged from the Stage 00 baseline assessment and later stages, and must be tested, researched, and explicitly accepted, changed, or rejected in the stage listed for each. None may be silently changed. An Accepted decision changes only through an explicit, recorded amendment.

Every significant architectural decision must eventually be recorded in this document.

## ADR Template

### ADR-XXX — Title

Status:
Proposed / Accepted / Superseded / Rejected

Date:

Decision:

Problem:

Context:

Alternatives Considered:

Chosen Approach:

Reason:

Trade-offs:

Benefits:

Risks:

Operational Impact:

Security Impact:

Scalability Impact:

Cost Impact:

Future Migration Path:

Research Sources:

Related Decisions:

Notes:

---

## Proposed Decisions (Stage 00)

Format note: condensed to Decision, Problem/Context, Alternatives, Reason, Trade-offs, Risks, Operational Impact, Security/Scalability Impact, Future Migration Path, Sources. Full template to be completed when each is accepted.

### PADR-001 — Four-layer placement: Core, Vertical Module, Tenant Configuration, Integration Adapter

Status: ACCEPTED (2026-10-06, owner delegation). History: Proposed (2026-09-23). Stage 01 (2026-09-24): validated through PADR-014 to PADR-017; recommend Accept after the Stage 03 second-vertical paper test. Stage 03 (2026-10-01): second-vertical paper test done (property agency; salon and physiotherapy for group bookings; vet and car dealership as cross-checks). Recommended for acceptance.
Decision: Generic capabilities in the core; industry concepts and rules in vertical modules; tenant-specific variation as configuration; external system models only in integration adapters.
Problem/Context: First tenant is dental with Unite EMR; platform must serve other verticals.
Alternatives: Industry columns in core (pollutes core); fully generic metadata engine (over-engineered); untyped JSON blobs (loses typing and reporting).
Reason: Keeps core reusable while giving each vertical typed, rule-bearing models.
Trade-offs: Requires an extension mechanism for verticals and continuous judgment on placement.
Risks: A "generic" core designed from one vertical may be dental-shaped.
Operational Impact: Module boundaries must be enforced by build-time checks.
Security/Scalability Impact: Vendor concepts isolated in adapters limit blast radius of vendor changes.
Future Migration Path: Test core against a second vertical on paper before building.
Sources: Stage 00 Q1, Q8 discussion; Unite Appointment API v0.0.5 (07, R-001).
Stage 03 note: the extension mechanism is PADR-026. The paper test found three core gaps (multi-party Deals, the subject of a Booking/Deal, multi-attendee/multi-resource Bookings); all are solvable without vertical columns in the core (PADR-014 Stage 03 amendments, PADR-027). Unite is an integration adapter, not part of the dental vertical: another dental tenant on a different EMR reuses the dental module with a different adapter.

### PADR-002 — Naming convention

Status: ACCEPTED (2026-10-06, owner delegation). History: Proposed (2026-09-23). Stage 01 (2026-09-24): validated (Inquiry/Deal/Booking core names; tenant relabels Inquiry as "Lead"; dental maps Deal to Treatment plan). Stage 03 (2026-10-01): core names held in the property, salon and physiotherapy paper tests (Deal = offer/sale; Booking = viewing/appointment/class). Recommended for acceptance.
Decision: Core names generic and stable; vertical modules use industry vocabulary mapped to core; tenants change display labels only. See 03_CRM_GLOSSARY.md.
Problem/Context: Product must feel native to each industry without renaming internals.
Alternatives: Generic names everywhere (alienates users); industry names in core (blocks other verticals).
Reason: Stable APIs and code; native user experience per vertical.
Trade-offs: Mapping layer to maintain.
Risks: Relabelling concepts that actually behave differently.
Operational Impact: Label resolution in UI and exports.
Security/Scalability Impact: None significant.
Future Migration Path: Add vertical vocabularies as verticals are added.
Sources: Stage 00 discussion following Q5.
Stage 03 note: the same label may never name two dimensions. PADR-005's process state "confirmed" collided with the core booking status "confirmed" (rename approved 2026-10-06, PADR-005 Stage 03 note).
Stage 06 note: the public API uses core names only, in snake_case, everywhere (resources, fields, error codes, event types). Vertical vocabulary (patient, doctor, appointment) appears only in display labels and vertical-owned resources, never in core resource or field names (PADR-013 Stage 06).

### PADR-003 — Tenant isolation: shared database, tenant_id, RLS plus application scoping

Status: ACCEPTED (2026-10-06, owner delegation). History: Proposed (2026-09-23). Stage 02 (2026-09-29): validated and researched (R-005); detailed rules below. Recommended for acceptance.
Decision: Shared PostgreSQL with tenant_id on tenant-owned tables; RLS as defence in depth alongside application-level scoping. Requirements: application connects as non-owner role; FORCE ROW LEVEL SECURITY; tenant set per transaction (SET LOCAL); fail closed when tenant context is missing; audited bypass role for operators. Tenant boundary also enforced in caches, jobs, integrations, search, files, logs, analytics, AI retrieval, outbound webhooks.
Problem/Context: A forgotten tenant filter must not expose another tenant's data.
Alternatives: Code review only; ORM scopes only; database per tenant.
Reason: Database enforces the boundary even when application code is wrong.
Trade-offs: RLS configuration traps; performance considerations of policies.
Risks: Owner-role bypass, pooled-connection context leaks, stores outside PostgreSQL.
Operational Impact: Tenant context handling in every worker and job.
Security/Scalability Impact: Strong isolation with single-database operations.
Future Migration Path: Database-per-tenant as a premium tier if required.
Sources: Stage 00 Q2. PostgreSQL behaviour verified against official documentation in Stage 02 (R-005).
Stage 02 validation (2026-09-29):
- Roles:
  - Owner / migration role: owns all tables; used only by migrations; never by the application.
  - crm_app: used by web and workers; owns nothing; no BYPASSRLS; no rights to TRUNCATE, ALTER tables, or create/alter/drop policies. Principle: the role that is restricted must never be the role that controls the restrictions.
  - crm_dispatcher: narrow cross-tenant discovery only (PADR-019).
  - Any role that bypasses RLS is reserved for audited operator and migration tooling, never for application processes (web or worker).
- ENABLE and FORCE ROW LEVEL SECURITY on every tenant table. FORCE only affects the table owner (a non-owner role is always subject to policies); it is kept so migrations, backfills, and scripts run as the owner remain filtered.
- One standard policy on every tenant table: tenant_id = current_setting('app.tenant_id')::uuid. A policy with only a USING expression is also used as the write check, so a row for another tenant is rejected with an error, not hidden. The tenant_id column defaults from the tenant context; code does not set it by hand.
- An RLS-enabled table with no policy returns no rows (default deny, fail closed). A table without ENABLE has no protection at all. CI check: every table with a tenant_id column has RLS enabled, FORCE set, and the standard policy; any deviating policy (for example USING (true)) requires explicit approval.
- Tenant context is set only by one helper: BEGIN → SET LOCAL app.tenant_id → work → COMMIT. A plain SET of the tenant setting is banned (CI check), because it persists on a pooled connection. SET LOCAL outside a transaction has no effect.
- CI test: alternate Tenant A and Tenant B work on a single pooled connection, including an error and rollback mid-way; neither may see the other's rows.
- A record in another tenant is answered exactly like a record that does not exist (404). Isolation never depends on IDs being secret.
- Uniqueness is per tenant: unique constraints include tenant_id.
- Limit: RLS cannot detect a wrong tenant context; how the context is chosen is PADR-019.
- Boundary outside PostgreSQL: PADR-020.
- Database-per-tenant premium tier stays a seam. Cheap v1 properties: tenant_id on every tenant row; globally unique IDs (UUID); no foreign keys or joins across tenants; tenant resolved in one place (PADR-019), where a "which database" lookup can be added later; per-tenant export (PADR-021).
- Schema-per-tenant rejected (Stage 02 Q13): every migration runs once per tenant and can leave tenants on different schema versions; tenant selection via search_path is session state and leaks on pooled connections; cross-tenant discovery would scan every schema; catalog bloat.
- Stage 02 sources: Q1, Q2a, Q2b, Q2c, Q3, Q4, Q12, Q13; R-005.
Stage 03 note: a general soft-delete column is not adopted, partly because it collides with the standard policy (soft-deleted rows stay visible unless every feature filters them, or the policy stops being standard) and with per-tenant unique constraints (see PADR-029). Audit tables are append-only: crm_app has no DELETE on them (CI grant check).
Stage 06 note (API side, consistent with the Accepted text; no amendment): every API lookup runs inside the caller's tenant transaction, so another tenant's records, merge tombstones and erasure-ledger entries are invisible by construction. The 404 for another tenant's ID is byte-for-byte the same response as for an unknown ID (same status, error code and body shape) and is never 403 or 410 (Stage 06 Q5). Idempotency records, change-feed entries and webhook subscriptions are tenant-owned tables under the standard policy (PADR-013 Stage 06, PADR-043).
Stage 07 note (consistent with the Accepted text; no amendment): the inbound routing table (PADR-045) is platform data, not tenant data: it maps an external account identifier (Meta Page ID, WhatsApp phone number ID) to a connection and tenant, holds identifiers only, and carries a GLOBAL unique constraint on active entries so that one external account can never route to two tenants. It is read by a narrow routing role like crm_dispatcher. Everything the inbound pipeline stores about the event itself (the inbox row, the lead, the message) is tenant-owned under the standard policy. "Uniqueness is per tenant" applies to tenant data; this is the one recorded exception, for platform routing data.

### PADR-004 — Custom fields: JSONB values + definitions table + typed index table

Status: ACCEPTED WITH THE STAGE 04 REFINEMENTS (2026-10-06, owner delegation). History: Proposed (2026-09-23). Stage 04 (2026-10-06): validated with the refinements below and researched (R-007, R-008). The refinement that changes PADR-016 was APPROVED on 2026-10-06.
Decision: Values in JSONB keyed by stable field keys; definitions table for type, validation, visibility; typed index table for fields marked filterable; universal fields promoted into vertical schema; guardrails on counts and size; heavy reporting and search moved off the transactional database. (As refined below: the typed index table is a seam with build triggers; v1 filtering uses GIN containment.)
Problem/Context: 200 tenants × ~30 fields, filtering and reporting required.
Alternatives: EAV as primary storage; ALTER TABLE per field; table per tenant.
Reason: Flexible without schema changes; typed filtering where needed.
Trade-offs: Application-level validation; index table kept in sync on write.
Risks: GIN index unused by ->> queries; planner statistics on JSONB; unbounded index growth.
Operational Impact: Field type changes need data migration.
Security/Scalability Impact: All indexes lead with tenant_id.
Future Migration Path: Search engine and analytics store for heavy workloads.
Sources: Stage 00 Q3; R-007; R-008.
Stage 03 note: custom fields are mechanism D of PADR-026 — only for one tenant's needs from which the platform computes nothing. Import must not turn unmapped source fields into custom fields by default (PADR-032).
Stage 04 refinements (2026-10-06; accepted 2026-10-06):
- Placement first. A custom field is the last rung, used only after the PADR-017 checks. A request containing "so we can report on…" is a check-2 signal. Worked examples in PADR-017 (Stage 04).
- Storage. Values live in a JSONB column on the owning module's table, keyed by immutable field ID. Dropdown values store immutable option IDs, never labels. Keep documents small: any update locks the whole row (R-007). Alternatives rejected: a column per field (runtime ALTER on shared tables; one tenant's field becomes everyone's column); EAV as primary storage (many rows per read; typed filters become self-joins); Salesforce-style string flex columns (designed for a different database and scale; JSONB already keeps JSON types, R-008).
- Ownership (CHANGE to PADR-016, APPROVED 2026-10-06). Platform owns definitions, validation and the field catalogue (PADR-036). Each owning module, including vertical modules, stores the values in a JSONB column on its own table, validated through Platform's interface. A vertical declares which of its entities accept tenant custom fields. Custom field keys have their own namespace (PADR-013 custom-fields object) and can never collide with core or vertical attributes.
- Definition contents: entity type; immutable ID and key; label; type; validation; required; options with a retired flag; filterable flag; data classification (normal / sensitive / health); erasure class; visibility permission (PADR-036); version.
- Filtering in v1. Equality filters on dropdown, boolean and number fields use a GIN index with the jsonb_path_ops operator class and the containment operator (@>). Comparisons written with ->> do not use that index (R-007). No range filters or sorting on custom fields in v1.
- Typed index table. Stays "Design the seam now" (no classification change). Build triggers: a tenant needs range filters or sorting on custom fields, or measured filter latency exceeds the Stage 13 target. When built: a tenant-owned table under the PADR-003 rules (tenant_id; RLS with ENABLE, FORCE and the standard policy; unique (tenant_id, entity_type, record_id, field_id)); typed value columns; indexes lead with tenant_id because RLS adds the tenant predicate to every query (isolation itself comes from RLS, not from the index); written in the same transaction as the JSONB; derived data under PADR-030 (rebuilt after a restore, never copied back); cleared by erasure. The pattern follows Salesforce's MT_Indexes pivot table (R-008).
- Planner statistics: one shared typed value column blurs per-tenant, per-field selectivity. Extended statistics and measurement in Stage 13 (open).
- Lifecycle. Definitions are versioned and every change is audited. A label rename is allowed. A change of an option's meaning is "retire the option and add a new one": the retired option accepts no new selections, keeps its history and is still reported under its own label; the admin screen asks which of the two is meant. Type changes: a platform-defined list of lossless conversions is applied in place (for example whole number → decimal, short text → long text); every other type change is "new field + migration". Migrations run per tenant, in batches (PADR-022), are verified, emit no business events (PADR-025), and derived data is rebuilt. Before a structured field becomes free text, check the need behind it (usually a missing option, or an "Other" option plus a separate details field).
- Deletion. Active → Archived → Purged.
  - Before archiving, the admin sees a dependency report (workflows, saved views, filters, API clients, mappings). Each active workflow that uses the field must be edited or paused; in-flight runs finish or are cancelled (PADR-009) and can still read archived values.
  - A workflow condition on an archived or missing field fails closed to the workflow owner; it is never evaluated as null.
  - API writes to an archived field are rejected with a stable error code; they are never silently ignored.
  - An archived field can be restored within a platform-bounded recovery window. Purge is a purge job (PADR-029) that removes values and index entries; backups keep them until the backup window expires (Q-032).
  - Field IDs and keys are never reused, including after a purge.
  - Archived values remain subject to erasure.
  - This is a status on one configuration entity, not a general soft-delete column. Against the PADR-029 reasons: per-tenant uniqueness is handled by "keys are never reused"; RLS stays standard (definitions are ordinary tenant rows; archived visibility is decided once, in the custom field module's interface); erasure still applies.
- Promotion. When many tenants of a vertical independently create the same field, it is a candidate for vertical or core placement (PADR-017 check 4). Detection uses metadata-only operator tooling (Q-035; Stage 05: per-tenant anonymous statistics). The platform decides; each tenant admin confirms the mapping of their own field. Values migrate per tenant, in batches, with provenance and no business events; promotion copies values and never clears the old field. Where an external system of record exists, it wins and discrepancies stay visible. Values that do not parse go to a staff review queue. Workflows and views get new versions; in-flight runs keep the archived field readable. The API deprecation path is Stage 06. Worked example: insurance policy number → the health vertical's Insurance Coverage entity (PADR-026), read from Unite where Unite is the system of record. Promotion tooling: Not needed until measurements justify.
- Reporting. Each module publishes a custom-field read view (tenant_id, entity_type, record_id, field_id, typed value columns, option_id). In v1 it is computed from the JSONB plus Platform's published definitions view, which includes retired options and their labels. Raw JSONB is never exposed. If the typed index table is built, the view may read from it without changing its contract (PADR-034).
- Erasure. Free text and identifying types (dates, numbers, phone-like text) are always deleted. Categorical fields are deleted by default; a tenant may mark one "keep for counts" within platform bounds. Erasure covers the typed index table and import archive rows. On health-vertical tenants, free-text custom fields default to classification health (PADR-024). Audit: PADR-029 Stage 04 note.
- Guardrails (explained by the mentor; not tested): platform-defined quotas per plan (PADR-022) on fields per entity, options per field, text length and JSONB size per record. Values in Stage 13 (Q-022).
- Per-tenant unique custom field values: not supported in v1 (would require the typed index table and a unique (tenant_id, field_id, value) constraint). Design the seam now.
- Search: v1 contact search covers name and phone (CR-018). Custom fields are filterable, not full-text searchable, in v1 (Stage 11).
- Visibility: PADR-036. Mappings into custom fields (forms, adapters, import): PADR-037.
- Stage 04 sources: Q1–Q12; R-007; R-008.
Launch Scope note (owner decision 2026-10-07, see Launch Scope Decision): the typed index table, range filters and sorting on custom fields, per-tenant unique custom field values and field promotion tooling are Build for launch. The Stage 04 build triggers no longer gate them; the design above is unchanged.
Stage 06 note (API representation; mentor default, accepted under the owner's 2026-10-07 instruction; no amendment to the Accepted text):
- Representation: `custom_fields` is an object keyed by the field key (stable, never reused). Each value is `{ field_id, value }`; dropdown values add `option { id, label }` with the option's current label; clients key on IDs. Keys live only inside `custom_fields`, so they can never collide with core or vertical attributes.
- Field-definitions endpoint (`GET /custom-field-definitions?entity_type=…`): returns key, field_id, label, type, options (with retired flag), filterable, status (active / archived / deprecated), `sunset_at` where set, and `readable` / `writable` for the calling client (PADR-036). Definition changes appear in the change feed (PADR-043).
- Writes: patched per key inside `custom_fields` (JSON Merge Patch, PADR-013 Stage 06). A write to an archived field returns 422 `field_archived`; to a retired option 422 `option_retired`; a type mismatch 422 `validation_failed` with the field key.
- Archived fields: values stay readable in API responses, marked archived in the definitions endpoint, during the recovery window; at purge the key disappears from responses. Archive and purge are announced in the change feed and by webhook (`custom_field_definition.updated`).
- Promoted fields: deprecation period of at least 6 months (mentor default; value confirmed in Stage 13). During it the old key is still returned, read-only, mirrored from the new home; writes to it return 422 `field_promoted` with a pointer to the new field; responses that include it carry the `Deprecation` header (RFC 9745) and a `Sunset` header (RFC 8594) with the removal date; the definitions endpoint shows status deprecated and `sunset_at`. After the date the old key is removed (R-011).
Stage 11 note (2026-10-11; annotation of the Launch Scope Decision, no design change to the Accepted text): the Stage 04 line "Custom fields are filterable, not full-text searchable, in v1" is superseded by the owner's Launch Scope Decision (2026-10-07), which made full-text search over custom fields Build for launch; this note records that the Launch Scope note above should have listed it. The search design is PADR-053: text-type custom field definitions gain a `searchable` flag in the field catalogue — on by default for classification normal, off by default for sensitive and health (a tenant admin may switch it on per field; matches are then returned only to holders of the field's permission). Search text is stored in a derived search table, split by visibility tier; archived fields leave search at archive; purge and erasure remove their search text; toggling the flag rebuilds that field's search text per tenant in throttled batches (pool d, no business events).

### PADR-005 — Asynchronous processing: transactional outbox and explicit state machines

Status: ACCEPTED (2026-10-08, owner decision: "yes" to all recommended decisions, Stage 10 owner decisions). History: with the Stage 07 change (operation records) and the rename created_in_external → applied_in_external APPROVED 2026-10-08. Proposed (2026-09-23). Validate in Stage 08. The Stage 03 rename was APPROVED on 2026-10-06. Stage 07 PROPOSED CHANGE (operation records; rename to `applied_in_external`) pending the owner — see Stage 07 note. Stage 08 (2026-10-07): VALIDATED (claim and lease, at-least-once delivery, state `submitting` committed before every external call, reconcile before resend; Stage 08 Q1, 3/4); RECOMMENDED FOR ACCEPTANCE together with the Stage 07 proposed change (owner decision, 10). Mechanics in PADR-049.
Decision: Data change and follow-up work saved in one transaction; workers perform external calls; processes modelled as explicit states (requested → submitting → outcome_unknown → created_in_external → confirmation_sent, with needs_attention; renamed from "confirmed" on 2026-10-06). External sends claimed atomically; at-least-once with deduplication.
Problem/Context: Unite has no idempotency key; timeouts leave outcome unknown.
Alternatives: Synchronous calls in request transaction; immediate blind retries.
Reason: No lost requests; debuggable, recoverable processes.
Trade-offs: Eventual consistency; more states to manage.
Risks: Duplicate appointments when requests are still in flight; crash between send and record.
Operational Impact: Reconciliation jobs and needs_attention queue for staff.
Security/Scalability Impact: Workers scale independently; tenant context carried in each job.
Future Migration Path: Queue technology may change (Q-013).
Sources: Stage 00 Q4; Unite Appointment API v0.0.5.
Stage 02 note: outbox discovery and processing are split (PADR-019): a narrow dispatcher role finds and claims work across tenants; processing runs in a new tenant transaction. Atomic claim mechanics (for example FOR UPDATE SKIP LOCKED) to be designed in Stage 08.
Stage 03 note (CHANGE, APPROVED 2026-10-06): these are process states, a separate dimension from the core booking status (PADR-027). The process state "confirmed" is renamed "created_in_external" so the sequence reads requested → submitting → outcome_unknown → created_in_external → confirmation_sent, with needs_attention. Process state is owned by the Integrations module's sync record, not by the Booking table (Scheduling). The outbox is a delivery mechanism, not a permanent event log (relevant to PADR-034).
Stage 05 note: a job that acts on a user's behalf (for example an export the user started) re-checks the user's Membership and permission before it delivers or commits a result (PADR-039).
Stage 06 note: the process state is exposed read-only in the API as `external_references[].sync_state`, next to `raw_status` (CR-041). An API client that created a booking must be able to tell created_in_external from outcome_unknown; hiding it would push clients into blind retries, the duplicate this decision exists to prevent (Stage 06 Q1). The change-feed sequencer (PADR-043) is new dispatcher-discovered work; claim mechanics in Stage 08.
Stage 07 PROPOSED CHANGE (2026-10-07; PADR-005 is Proposed, so this is a recorded change, not an amendment of an Accepted decision; pending the owner): the states above describe only a create, but cancel and reschedule are Build for launch. Proposal: every write to an external system is an operation record owned by Integrations (kind create / cancel / reschedule; state; attempts; the fresh-read snapshot used; correlation ID) — details in PADR-047. The process states become requested → submitting → outcome_unknown → applied_in_external → confirmation_sent, with needs_attention; `applied_in_external` replaces `created_in_external` (approved 2026-10-06) so that one state name does not mean three different things (PADR-002 Stage 03 rule). The API's `sync_state` follows (no partner has built against it yet). Until the owner decides, `created_in_external` stays the recorded name for creates and the operation records use the same states. Additional states found in Stage 07: `missing_in_external` on the sync record when an appointment is absent from complete snapshots (PADR-046).
Stage 08 note (2026-10-07; Stage 08 Q1, 3/4): mechanics are PADR-049. Rules confirmed: (1) the worker commits state `submitting` (with attempt number and correlation ID) BEFORE calling the external system, then commits the outcome; (2) a job reclaimed while its record is still `submitting` is treated as `outcome_unknown`, never as "not sent yet"; (3) the reclaiming worker reconciles first (PADR-047: search the near window; "not found" is proof only after two near-window polls); (4) the confirmation message to the patient is a separate job with the same rule: the attempt is recorded before the provider call, the provider's message ID is the proof it went out, and at most one confirmation per booking is sent (CR-007). The queue guarantees a job is never lost; only these state rules prevent duplicates.
Stage 10 note (owner decision 2026-10-08): the Stage 07 change and the rename are APPROVED. The process states are now requested → submitting → outcome_unknown → applied_in_external → confirmation_sent, with needs_attention; `applied_in_external` replaces `created_in_external` everywhere (operation records for create, cancel and reschedule; the API `sync_state`). Earlier mentions of `created_in_external` in this document are history.

### PADR-006 — Unite appointment ownership model

Status: ACCEPTED (2026-10-14, owner decision, Stage 16; the consolidated reading in claude/05e_CRM_DECISIONS_STAGE15-16.md section 4 governs where this text and its later notes differ). History: Proposed (2026-09-23). Product decision in Stage 01; technical design in Stage 07 (done 2026-10-07: PADR-046, PADR-047).
Decision: CRM owns booking intent and context (source, campaign, conversation, follow-ups) and creates appointments in Unite. After creation, Unite is authoritative for time, doctor, status, patient identity. CRM writes back only through narrow actions (status cancel; reschedule after re-fetch). Polling updates CRM copy; on conflict for Unite-owned fields, Unite wins and conflict is logged.
Problem/Context: Both systems can create/edit; Unite has no webhooks, no modified-since filter, full-replace updates, no version check.
Alternatives: Symmetric bidirectional sync; CRM read-only mirror; CRM as sole owner.
Reason: Avoids lost updates given API constraints.
Trade-offs: CRM cannot freely edit appointments; data lags by polling interval.
Risks: Polling window races; duplicate patients from EMR matching logic.
Operational Impact: Per-location polling of future date windows; conflict log.
Security/Scalability Impact: Polling load grows with locations; per-connection credentials.
Future Migration Path: Switch to event-driven sync if Unite adds webhooks or change feeds.
Sources: Unite Appointment Integration API v0.0.5 (07, R-001).
Stage 01 product decision (2026-09-24, Proposed, pending tenant confirmation — Q-002):
- CRM creates bookings in Unite and can cancel them (status endpoint). Unite is authoritative after creation.
- Any CRM update to a Unite appointment is built from a fresh read immediately before the write, changing only the requested fields; the CRM's local copy is never used to build a write (Unite update is full-replace, no version check).
- After every write, re-fetch and compare all fields; unexpected differences are logged as a conflict and move the booking to needs_attention. The race between read and write cannot be prevented, only narrowed and detected.
- No automatic retry after timeout without checking Unite's actual state.
- Reschedule from the CRM is deferred from v1: patient reschedule requests become staff tasks, completed in Unite (Q-017).
- Which system notifies the patient about changes made in Unite is a tenant decision (Q-016); at most one confirmation per booking (CR-007).
- Rejected alternatives: CRM-only policy (cannot prevent Unite edits); last-write-wins two-way sync (modifieddatetime sometimes "NULL", no timezone); CRM mirror only (breaks CR-001 and attribution).
Stage 03 note: re-confirmed with the project owner's question ("manage appointments from the CRM"): the CRM creates and cancels; it does not fully manage appointments in v1. Changing that is an explicit change to PADR-006 and Q-017. After a single-tenant restore, Unite-owned Booking fields are re-fetched from Unite, never trusted from the snapshot (PADR-030).
Launch Scope note (owner decision 2026-10-07 — EXPLICIT CHANGE): reschedule from the CRM is Build for launch, using the rules above (fresh read before write, change only requested fields, re-fetch and compare after write, no blind retry). Q-017 still asks the tenant how staff work. Adapter design in Stage 07.
Stage 06 note: in the CRM's own API, fields owned by the external system of record are read-only: a PATCH to them returns 422 `field_owned_by_external_system`. Cancel and reschedule are action endpoints (`POST /bookings/{id}/cancel`, `POST /bookings/{id}/reschedule`) with an Idempotency-Key, because they cause outside work through the outbox (PADR-013 Stage 06).
Stage 07 note (Stage 07 Q1–Q3): the technical design is PADR-046 (change detection: windowed snapshot diffing, absence handling that never infers a cancellation, mass-absence guard, rebook linking with a cancellation grace hold) and PADR-047 (writes: reconcile before retry on create; three-outcome rule after a fresh read on reschedule and cancel; one external operation at a time per appointment; the patient is told only after the re-fetch confirms). "No blind retry" is refined: after a timeout the fresh read decides — already applied → no resend; unchanged → resend built from that read; anything else changed → no resend, needs_attention with the patient's request attached.

### PADR-007 — Authorization: tenant-configurable roles over platform-defined permissions and scopes

Status: ACCEPTED (2026-10-14, owner decision, Stage 16; the consolidated reading in claude/05e_CRM_DECISIONS_STAGE15-16.md section 4 governs where this text and its later notes differ). History: Proposed (2026-09-23). Validated in Stage 05 (2026-10-06); details in PADR-040. Authorization flag closed in Stage 05 (live re-check in Stage 15).
Decision: Permissions (actions) and scope types defined by platform code; vertical modules register their own permissions; tenants compose roles; vertical modules ship default role templates. Non-CRUD permissions (export, view clinical, bulk delete, reassign). Relationship scopes (e.g. treating doctor). Break-glass access with reason and audit. Scope applied inside every query including lists, search, reports, exports. Users cannot grant permissions they do not hold. AI acts as the requesting user; filter before retrieval.
Problem/Context: Receptionists, doctors, call centre, managers, group admin with different data access.
Alternatives: Role per combination (role explosion); endpoint-level checks; RLS for everything.
Reason: Separates what from whose; scales with locations.
Trade-offs: Policy layer to build and test.
Risks: Privilege escalation via role management; stale relationship data from polling.
Operational Impact: Permission catalog versioning.
Security/Scalability Impact: Central enforcement point; auditability.
Future Migration Path: Richer ABAC if needed.
Sources: Stage 00 Q5.
Stage 02 note: break-glass and platform operator support access reuse the same primitive — a temporary Membership (PADR-023).
Stage 03 note: the data behind the relationship scope is PADR-033 (service relationship projection). Open for Stage 05: whether break-glass for someone who is already a member is a second temporary Membership or a temporary scope grant on the existing Membership. Guardian relationships (PADR-028) have authorization and disclosure consequences to define in Stage 05.
Stage 04 note: field visibility references one permission from a platform- or vertical-defined set; per-field permissions created with each custom field are rejected (they are tenant-defined permissions by another route — the Stage 00 misconception recurred in Stage 04 Q9). Relationship types that change access are platform-defined (P) and never reachable through tenant mapping (Stage 04 Q3). A carer is a proposed new core type authorized_representative_of with patient consent, limited scope and revocation (Q-034, Stage 05). The authorization flag stays open until Stage 05.
Stage 05 note (2026-10-06):
- Scope placement: the Location scope sits on the role assignment (Membership + Role + scope), not inside the role, so one "Receptionist" role serves every Location without role explosion. Scope types remain platform-defined.
- Escalation rules, enforcement point and shared-view rules: PADR-040.
- Break-glass for existing members: when built, it is a temporary scope grant on the existing Membership (with reason, expiry and audit), not a second Membership, so the person's identity and role history stay in one place. Classification unchanged: Design the seam now; build when doctors use the CRM (Q-030).
- Relationship scopes (PADR-033), guardian (PADR-028) and representative (Q-034) access: seams in v1; staff mediate these cases.
- Deal Party and group-attendee visibility: parties and attendees never gain access to each other's records; automated messages disclose only the recipient's own data (PADR-027, PADR-014 amendment A).
- AI retrieval uses the requesting user's effective scope (Stage 12).
Launch Scope note (owner decision 2026-10-07): break-glass and treating-doctor scopes with the service relationship projection are Build for launch; representative access stays blocked by Q-034 (legal).
Stage 06 note: service clients are authorized by the same model — a service client holds a Role Assignment (role composed from platform permissions, plus scope) in its tenant, checked by the same enforcement point (PADR-044). No separate permission vocabulary for the API.

### PADR-008 — Modular monolith

Status: ACCEPTED (2026-10-13, owner decision, Stage 14). History: Proposed (2026-09-23). Stage 01 (2026-09-24): first-cut boundaries defined in PADR-016. Infrastructure still to validate in Stage 13. Stage 08 (2026-10-07): the "job queue" is PostgreSQL work tables with separate worker pools (PADR-049), not a separate queue product.
Decision: One codebase with enforced module boundaries (each module owns its tables; others use its interface or events), one PostgreSQL database, a job queue, separate web and worker processes. Separate queues by priority; per-tenant fairness; per-integration rate limits.
Problem/Context: One tenant, ~40 staff; proposal of 15 microservices.
Alternatives: Microservices; unstructured monolith; serverless per endpoint.
Reason: Low operational cost with a clean extraction path.
Trade-offs: Discipline required to keep boundaries.
Risks: Boundary erosion; queue interference between workloads.
Operational Impact: Architecture checks in the build.
Security/Scalability Impact: Workers scale separately.
Future Migration Path: Extract a module on measurable triggers (resource cost, release coupling, failure isolation, team ownership, compliance boundary).
Sources: Stage 00 Q6.
Stage 02 note: per-tenant queue fairness and priority queues are Build in v1 (PADR-022).
Stage 08 note: "a job queue" and "separate queues by priority" are delivered by PostgreSQL work tables with priority classes and separate worker pools (bulkheads) per work family (PADR-049). A separate queue product stays Not needed until measurements justify, behind the dispatcher interface.

### PADR-009 — Workflow automation: constrained, versioned, durable

Status: ACCEPTED (2026-10-08, owner decision: "yes" to all recommended decisions, Stage 10 owner decisions). History: Proposed (2026-09-23). Stage 09 (2026-10-07): VALIDATED (Q1 anchored time 3/4; Q2 loop protection 2.5/4); details in PADR-051; RECOMMENDED FOR ACCEPTANCE together with PADR-051 (owner decision, 10).
Decision: Platform-defined triggers, type-aware conditions, platform-defined actions; definitions versioned and runs pinned to a version; durable timers stored in the database; event-based exits plus guard checks; idempotent steps; admin choice to let old runs finish or cancel them; loop protection (chain depth limit, automation-caused changes do not re-trigger by default); per-run history log. Triggers, conditions, and time kept as separate concepts. Actions are provider-neutral.
Problem/Context: Tenants need sequences with waits and exits.
Alternatives: Per-tenant code; general scripting builder; external tools only.
Reason: Flexibility without arbitrary code.
Trade-offs: Some processes will not be expressible.
Risks: Polling latency causing wrong wake-up decisions; missing references in old versions.
Operational Impact: Run history for support.
Security/Scalability Impact: No arbitrary HTTP or scripts from tenants.
Future Migration Path: Add triggers and actions as platform features.
Sources: Stage 00 Q7; Ledsak automation builder observations (07, R-003).
Stage 02 note: automation timers are discovered across tenants by the narrow dispatcher and processed per tenant (PADR-019); writes carrying a restore marker never trigger automations (PADR-021).
Stage 03 note: reminder choice by booking type is a workflow condition, not vertical code (PADR-026 worked example). Automations must not run on records under a retention hold or on inbound messages stored while a tenant is suspended (PADR-029, PADR-031).
Stage 04 note: conditions refer to fields through the field catalogue (PADR-036). A condition on an archived or missing field fails closed to the workflow owner and is never evaluated as null. Archiving a field requires a choice for each active workflow that uses it (edit or pause); in-flight runs finish or are cancelled and can still read archived values. Custom field migrations, promotions and bulk closes from tenant parameter changes emit no business events and trigger no customer-facing automations (PADR-004, PADR-038). Template rendering applies field visibility (PADR-036). Open for Stage 09: which Contact's contact-time preference applies on a shared contact point (PADR-035).
Stage 05 note: workflow permissions (who may build or activate workflows that send messages or export data) are Stage 09; automations never act with an operator's rights.
Stage 06 note: a replayed idempotent request creates nothing and therefore triggers no automation; this is what stops duplicate welcome messages on client retries (Stage 06 Q2). "No tenant-defined HTTP" stays: tenants who need outside reactions subscribe to signed outbound webhooks (PADR-043) instead of building HTTP actions in workflows.
Stage 07 note (inputs for Stage 09): reminders for a booking whose sync state is `missing_in_external` are held while a staff task resolves it (PADR-046); a cancellation found by polling is not a "cancelled" trigger until its grace hold ends without a linked rebooking; a rebooking linked automatically sets the cancelled attendee's reason to rebooked, which the cancel-and-recreate guard reads (PADR-027).
Stage 08 note (inputs for Stage 09): automation timers are work items with a not-before time in the PADR-049 work table (same claim, lease, fairness and pause rules); a timer whose purpose has expired (for example a reminder for a past appointment) is dropped and logged, never fired late. Workflow steps are at-least-once, so every action must be idempotent by run ID and step (Stage 09). Automations never react to restore-, migration-, import- or parameter_change-origin changes, because those write feed entries only and emit no business events (PADR-016 Stage 08 note).
Stage 09 note (2026-10-07): the runtime is PADR-051. Confirmed and refined: (1) waits anchored to a date field are re-scheduled when the field changes (prevention), and the guard at wake-up recomputes the anchor instead of only exiting (Stage 09 Q1); (2) loop protection is layered — automation-origin changes do not trigger by default (opt-in by permission), no-op writes emit no event, chain depth 3 for opted-in chains, one active run per workflow and record, a publish-time cycle check, and a per-workflow circuit breaker with owner alerts (Stage 09 Q2); (3) the polling-latency risk recorded above is handled by anchored waits, guard checks and the settled-cancellation trigger (PADR-051, PADR-046 Stage 09 note); (4) the risk "missing references in old versions" is handled by fail-closed conditions with the run blocked and the owner notified. Open item from Stage 04 (shared contact point preference) resolved in PADR-051.

### PADR-010 — Identity: global identity, per-tenant memberships, tenant-bound tokens

Status: ACCEPTED (2026-10-14, owner decision, Stage 16; the consolidated reading in claude/05e_CRM_DECISIONS_STAGE15-16.md section 4 governs where this text and its later notes differ). History: Proposed (2026-09-23). Validated and researched in Stage 05 (2026-10-06); details in PADR-039.
Decision: One global identity per person; membership per tenant with roles; each session/token bound to one tenant; switching re-checks membership. Prompt revocation through server-side membership checks on every request (wording tightened in Stage 05; previously "short-lived access tokens or server-side membership checks"). Use a proven authentication library or managed identity provider. MFA for admins and clinical-data roles (Stage 05: all staff on health tenants, CR-010); idle timeout; login rate limiting; login audit.
Problem/Context: Agency staff working across several tenants.
Alternatives: Separate account per tenant; multi-tenant tokens with tenant header; subdomain-only tenant resolution.
Reason: Independent tenant control with a single login.
Trade-offs: Token refresh frequency.
Risks: Token snapshot delaying revocation.
Operational Impact: Identity provider dependency.
Security/Scalability Impact: Smaller blast radius per token.
Future Migration Path: SSO for larger tenants.
Sources: Stage 00 Q10; R-009; R-010.
Stage 02 note: the session's tenant is the authority for every request; membership is checked per request (PADR-019), which also delivers prompt removal (CR-012) and expiry of temporary memberships (PADR-023). A subdomain may act only as a selector (Q-027).
Stage 05 note: the identity provider answers only "who is this person"; Memberships, roles, permissions and scopes live in the CRM and are never carried as token claims, because a token snapshot outlives a Membership removal (Stage 05 Q2). Tenant selection in v1 is an in-app tenant switcher on one app domain (Q-027); switching re-checks the target Membership. Details: PADR-039.
Launch Scope note (owner decision 2026-10-07): SSO for larger tenants is Build for launch.
Stage 06 note: the same rule applies to API tokens: a token identifies a service client and its tenant only; its permissions are read from the CRM at each request (PADR-044).

### PADR-011 — Backup and recovery

Status: ACCEPTED (2026-10-14, owner decision, Stage 16; the consolidated reading in claude/05e_CRM_DECISIONS_STAGE15-16.md section 4 governs where this text and its later notes differ). History: Proposed (2026-09-23). Validate in Stage 14.
Decision: Continuous backups with point-in-time recovery; initial targets RPO ≤ 15 minutes, RTO defined per scenario (instance failure, region failure, tenant-level logical restore). Encrypted, separately-credentialed, ideally immutable backups. Per-tenant maintenance mode. Restores bypass automation triggers. Recovery plans cover side effects outside the database. Mass-deletion alerting. Soft delete considered for core entities.
Problem/Context: Bug deletes one tenant's data; others keep working.
Alternatives: Whole-database restore; re-import from EMR; replica promotion.
Reason: Recover one tenant without harming others.
Trade-offs: Tenant-level restore tooling to build.
Risks: Merge conflicts with post-incident data; re-triggered automations.
Operational Impact: Regular restore drills.
Security/Scalability Impact: Backups protected from compromised production credentials.
Future Migration Path: Automated tenant restore tooling.
Sources: Stage 00 Q9. Provider capabilities to be verified in Stage 14.
Stage 02 note: single-tenant restore procedure, restore marker, maintenance mode that also pauses the tenant's workers, and related-record-set restore are defined in PADR-021. Backups and the disaster-recovery target must also stay inside the UAE (PADR-024); availability of a second in-country region is Q-023.
Stage 03 note: "Soft delete considered for core entities" is resolved by PADR-029 (no general soft-delete column; per-entity deletion semantics). Backups are never edited to erase a person; the backup retention window is therefore the erasure lag, and the erasure ledger (PADR-029) prevents resurrection on restore during that window. Its value is set in Stage 14 (Q-032).
Stage 05 note: backup encryption keys are controlled separately from production credentials (PADR-041).

### PADR-012 — Analytics and search: rollups and PostgreSQL first

Status: ACCEPTED (2026-10-08, owner decision "Yes" to the Stage 10 recommendations); search side VALIDATED in Stage 11 and detailed in PADR-053 (ACCEPTED 2026-10-11). History: for its analytics side (as detailed in PADR-052); the search side is validated in Stage 11. Proposed (2026-09-23). Validate in Stages 10 and 11.
Decision: Recomputable summary tables for dashboards, read from a replica, with "data as of" display. PostgreSQL text and similarity search first. Phones stored raw and normalized (E.164, default country per location, maintained library). Dashboard caches keyed by tenant, effective scope, filters, and rollup version.
Problem/Context: 40-second dashboard slowing bookings; name/phone search on 500k contacts.
Alternatives: Indexes only; 24-hour caching; immediate warehouse and search cluster.
Reason: Isolates analytics load with minimal new infrastructure.
Trade-offs: Rollup rebuild logic for late data.
Risks: Replica lag; attribution approximations (Q-011).
Operational Impact: Rollup scheduling and rebuild jobs.
Security/Scalability Impact: Cache keys include authorization scope.
Future Migration Path: Analytics store and search engine when measurements justify.
Sources: Stage 00 Q12; Unite Finance API (07, R-002).
Stage 01 note: revenue linkage and attribution rule defined in PADR-018; rollups for past periods are rebuilt when reversals arrive.
Stage 02 note: v1 search runs in PostgreSQL, so RLS covers it. Cache keys are built by one helper that cannot create a key without a tenant (PADR-020).
Stage 03 note: rollups read published read views of the source modules (PADR-034); events only signal which keys to recompute. The funnel "attended" step counts Inquiries whose linked Booking Attendee attended (PADR-027), and imported attribution is reported split by provenance (PADR-032). Rollup freshness has an absence-of-success alert.
Stage 10 note (2026-10-08): the analytics side is VALIDATED and detailed in PADR-052 (funnel cohort and activity views; rollups on Reporting-owned tenant tables; freshness signals with coalescing; the wait-for-replica rule with `target_lsn`; "data as of" from the replica replay timestamp; recomputes in pool (d) only; cache key = tenant + effective scope + filters + definition version + data watermark). RECOMMENDED FOR ACCEPTANCE for its analytics side (owner decision, 10). The search side stays for Stage 11.
Stage 11 note (2026-10-11; search side VALIDATED, consistent with the Accepted text "PostgreSQL text and similarity search first"; no amendment): details in PADR-053 (accepted by the owner 2026-10-11). Search runs in PostgreSQL on the primary (full-text search plus pg_trgm trigram matching over a Platform-owned, tenant-scoped derived search table written in the same transaction as the record), so RLS covers it and a patient created a second ago is findable. Phones: exact E.164 plus last-digits search; names: application-side normalization with a platform variant dictionary and trigram matching (Q-014 resolved). The "search engine when measurements justify" path now has named triggers, residency rules (UAE region; Amazon OpenSearch Service and Azure AI Search both list UAE regions, R-017) and erasure/restore propagation rules (PADR-053).

### PADR-013 — Public API contract principles

Status: ACCEPTED (2026-10-08, owner decision: "yes" to all recommended decisions, Stage 10 owner decisions). History: Proposed (2026-09-23). VALIDATED in Stage 06 (2026-10-07) with the Stage 06 decisions below; RECOMMENDED FOR ACCEPTANCE (owner decision, 10).
Decision: Idempotency keys on create; consistent conventions and one naming style; pagination, filtering, sorting; correct HTTP status plus stable error codes; versioning with backward compatibility; signed webhooks plus change feed; PATCH with optimistic concurrency (record version); ISO 8601 UTC and E.164; credentials in headers only, tenant- and permission-scoped tokens; each fact appears once; references carry stable IDs (names optional); custom fields as keyed object with a field-definitions endpoint.
Problem/Context: API-first product; lessons from Unite and Ledsak APIs.
Alternatives: Ad hoc endpoints per integration.
Reason: The first published contract becomes permanent.
Trade-offs: More upfront design.
Risks: Publishing an ambiguous v1.
Operational Impact: Contract tests and deprecation policy.
Security/Scalability Impact: Rate limits per tenant and client.
Future Migration Path: New versions for breaking changes.
Sources: Stage 00 Q8; Unite APIs (R-001, R-002); Ledsak lead API sample (R-003).
Stage 02 note: records in another tenant return 404, identical to non-existent records; API tokens are tenant-bound; API rate quotas per tenant and plan (PADR-022).
Stage 03 note: the API must not assume a Booking has one attendee and one resource, or that a Booking or Deal is only "about" its Contact (PADR-027, PADR-014 amendments). A merged Contact's old ID resolves to the survivor (PADR-029). Stage 06 to define how merge redirects appear in the API.
Stage 04 note (inputs for Stage 06): custom field values in API responses and exports carry both the option ID and its current label; clients key on IDs. Writes to an archived field are rejected with a stable error code. Custom field keys live in their own namespace inside the custom-fields object. Field visibility is applied by the serializer (PADR-036). Stage 06 to define the deprecation-warning period for archived and promoted fields.
Stage 05 note (inputs for Stage 06): API credentials belong to a tenant connection or service client, never to a person, so removing a person does not break an integration (PADR-041); token scopes are platform permissions; a filter on a field the caller cannot read returns a stable "not permitted" error, never a silently widened result (PADR-040); file downloads go through an authorization check at use, then a short-lived signed URL (PADR-039).
Stage 06 validation (2026-10-07). Questions Q1 (contract shape — explained), Q2 (retries without idempotency, 2.5), Q3 (why version checks with PATCH, 3), Q4 (timestamp change detection, 3), Q5 (other-tenant, merged and erased IDs, 3.5). Items marked "mentor default" were set by the mentor under the owner's standing instruction of 2026-10-07 (recommended industry-standard answers, recorded) and were not tested.
- Consumers (owner decision 2026-10-07: public-grade from launch). One public API serves outside integrations, third-party apps and the CRM's own web and mobile clients (the UI uses the same API; no private back door). The UI authenticates with the session cookie (PADR-039) plus CSRF protection; integrations use service-client tokens (PADR-044). (Resolves the Stage 06 inconsistency "Internal API" in the v1 Feature Scope.)
- Resources and naming (mentor default): core names only (PADR-002), snake_case, plural collection paths (`/contacts`, `/inquiries`, `/deals`, `/bookings`); sub-collections for owned links (`/bookings/{id}/attendees`, `/bookings/{id}/resources`, `/deals/{id}/parties`, subject links); no tenant ID in paths.
- Representation (Stage 06 Q1, explained by the mentor): every resource carries `id` (UUID), `version`, `created_at`, `updated_at`. A reference is `{ id }` plus at most a display name, never an embedded copy of the other record, so each fact lives once; display names are subject to field visibility. Times are UTC instants with `Z`; a Booking also carries its Location's IANA time zone. Phones are E.164 (raw value available where the source differs). Collections follow the domain: Booking `attendees[]` (each with contact, role, attendee status, cancellation reason, `inquiry`, `deal`) and `resources[]`; Deal `parties`; subject links. Booking `status` is only scheduled / cancelled / held (PADR-027). External system data sits in `external_references[]` (`system`, `connection_id`, `external_id`, `raw_status`, `sync_state`), read-only; raw vendor codes are visible there (CR-041), never as the core status. Vertical-owned data (for example the health vertical's Insurance Coverage) is a vertical resource, never a custom field or core field.
- Errors (mentor default; R-011): HTTP status plus a body in Problem Details format (RFC 9457, `application/problem+json`) with a stable machine-readable `code` (snake_case), a human `title`, `detail`, a correlation ID, and for validation errors a list of field-level errors. Stable codes are part of the contract and are never renamed. Status use: 400 malformed or missing required header; 401 no or invalid credentials; 403 authenticated but not permitted, including `filter_not_permitted` (PADR-040) and `tenant_suspended`; 404 not found, including other tenants' records and records outside the caller's scope; 409 `request_in_progress`, `record_merged` (writes); 410 `record_erased`, `cursor_expired`; 412 stale `If-Match`; 422 business-rule and validation failures (`validation_failed`, `field_archived`, `option_retired`, `field_promoted`, `field_owned_by_external_system`, `idempotency_key_reused`); 428 `If-Match` missing; 429 rate limited with `Retry-After`; 5xx never carries internal details.
- Missing, merged, erased (Stage 06 Q5, 3.5): (1) another tenant's ID: 404, identical to an unknown ID (PADR-003 Stage 06 note). (2) a merged Contact ID in the caller's tenant: GET returns 301 with `Location` to the survivor and a body with `code: record_merged` and `merged_into`; writes and actions on the old ID return 409 `record_merged` with `merged_into` and are never applied to the survivor automatically (a write meant for one record must not silently land on another, including consent). (3) an erased Contact ID in the caller's tenant: 410 `record_erased` with no personal data, while the erasure ledger holds the ID (the backup window, PADR-029); afterwards 404. Records under a retention hold return 404 to callers without retention_hold.view (PADR-042). The change feed carries the same facts (`merged`, `erased`, `removed_from_scope`, PADR-043).
- Writes (Stage 06 Q2 and Q3; details mentor default):
  - Idempotency: an `Idempotency-Key` header is required on every create (POST) and every action endpoint, for service clients and the CRM's own UI; missing → 400 `idempotency_key_required`. Keys are scoped to tenant plus client. The key, a request fingerprint (method, path, body hash), the status and the response are stored in the same transaction as the write. Same key and fingerprint → the stored response is replayed (nothing created, no automations); same key, different body → 422 `idempotency_key_reused`; same key while the first request is running → 409 `request_in_progress` with `Retry-After`; a request that failed before commit leaves no record. Key retention 24 hours (mentor default; value confirmed in Stage 13, Q-039). The header follows the expired IETF draft's practice; it is not a standard (R-011).
  - Source identifiers: inbound sources that carry their own submission ID (Meta lead ID, form submission ID) are stored as External References with a per-tenant unique constraint, a second guard against duplicate Inquiries from retried source webhooks (adapter details Stage 07).
  - Updates: PATCH uses JSON Merge Patch (RFC 7396); `null` clears a field. Arrays are never patched as a whole: owned collections (attendees, resources, Deal Parties, subject links) are changed through their sub-resources, because Merge Patch replaces arrays wholesale and a client missing one attendee would delete it.
  - Concurrency: `version` (integer, increments on every write) is exposed as a strong ETag; `If-Match` is required on PATCH and DELETE; missing → 428; stale → 412 with the current version. Principle (Stage 06 Q3): validation protects the state; the version protects the decision (a valid but stale decision, for example an assignee change made from a version read before the Inquiry was closed with "do not contact").
  - Actions: state changes with side effects are action endpoints with an Idempotency-Key, not status edits: `POST /bookings/{id}/cancel`, `/reschedule`, `/attendees/{id}/cancel`, `POST /inquiries/{id}/close`, `/reopen`, `POST /deals/{id}/close`, `POST /contacts/{id}/merge`, `POST /contacts/{id}/erasure-requests`. Status fields are read-only in PATCH.
  - Bulk: bulk endpoints are asynchronous jobs (202 with a job resource), checked against quotas before start (PADR-022), never partial without a per-item result list.
  - Client guidance (documented): retry only with the same key; exponential backoff with jitter; treat a timeout as unknown, never as failed; never retry 4xx except 409 `request_in_progress` and 429.
- Reads (Stage 06 Q4; details mentor default): cursor pagination only (opaque cursor, keyset underneath), default page 50, maximum 200, no offset paging and no totals by default; filters only on fields the field catalogue marks filterable, with a documented operator set per type; a filter on a field the caller cannot read → 403 `filter_not_permitted`; sorting from a fixed list per resource plus custom fields through the typed index table (Build for launch). Change detection is the change feed (PADR-043), never `updated_since` timestamps.
- Field visibility in serializers (PADR-036): a field the caller cannot read is omitted from the response (not returned as null, which would read as "no value"); the field-definitions endpoint and resource schema tell the client which fields are `readable` for it. Rollups and list totals obey revenue.view.
- Files (PADR-039): `GET /files/{id}/download` checks authorization at use and answers 302 to a short-lived signed URL; signed URLs are never placed in list responses, webhooks or the feed.
- Versioning and evolution (mentor default): a major version in the path (`/v1`); within a major version only additive changes (new resources, new optional fields, new error codes, new enum values). Clients must ignore unknown fields and handle unknown enum values (documented; tested in the sandbox). Anything else is breaking and needs a new major version, run alongside the old one for at least 12 months. Deprecations are announced in the changelog and by `Deprecation` (RFC 9745) and `Sunset` (RFC 8594) response headers. Custom field archive and promotion follow PADR-004 Stage 06.
- Contract governance (mentor default): an OpenAPI description is the source of truth for the public contract; CI fails on breaking changes against the published version; contract tests for every endpoint including error codes, visibility omissions, 404-equals-cross-tenant, idempotency replay and 412/428; a sandbox tenant with synthetic data for partners.
- Tenant resolution (PADR-019 Stage 06 note): the tenant comes only from the token or session; host names, subdomains and headers never select the tenant for API calls.
Classification: Build for launch (all of the above). Not needed until measurements justify: GraphQL or other query languages; generated SDKs beyond one reference client; batch request envelopes.
Stage 06 sources: Q1–Q5; R-011.
Stage 07 note (adapter side of the source-identifier rule; mentor default): Meta lead IDs (`leadgen_id`) and website form submission IDs are stored as External References with the per-tenant unique constraint (PADR-045). Website forms post through the public API: a tenant's server uses a service client; a form embedded in a browser never carries a service-client secret and instead posts to the platform's hosted form endpoint (PADR-045), which accepts only form submissions, applies abuse protection and enters the same inbox. Writes made by adapters (Unite polling, inbound sources) go through the owning module's interface and write change-feed entries with origin `sync` (polled system-of-record changes) or `integration` (inbound sources) (PADR-043).
Stage 11 note (2026-10-11; additive to the Accepted Stage 06 contract, mentor default accepted with PADR-053): free-text search is `POST /v1/search` with the search text in the JSON body, read-only and documented as exempt from the Idempotency-Key rule (it creates nothing). Search text, names, phone numbers and email addresses are never accepted as query-string parameters on GET list endpoints (they would land in browser history, proxy and load-balancer logs, which the central redaction cannot reach); GET list filters stay on IDs, categorical values, dates and numbers from the field catalogue, with the Stage 06 rules (`filter_not_permitted` for an unreadable named field). Results are capped (mentor default 50 per page, cursor paging), carry references and display names subject to field visibility, and never carry totals. Dashboard drill-down uses the normal list endpoints with ID and category filters (PADR-052). Attribution filters on Inquiries (source category, campaign, ad, ad set, form, referrer) are by ID. `ctwa_clid` is never a filter, never searchable and never returned.

### PADR-014 — Core CRM entity model: Contact, Inquiry, Deal, Booking, Conversation

Status: ACCEPTED WITH THE STAGE 03 AMENDMENTS A–E (2026-10-06, owner delegation). History: Proposed (2026-09-24). Validated in Stage 01; Stage 03 (2026-10-01): second-vertical paper test done; recommended for acceptance with amendments. The Stage 04 Referrer classification was APPROVED on 2026-10-06.
Decision:
- Contact is the person: one per person per tenant; may hold many External References (e.g. several Unite patient PINs).
- Inquiry is one interest: owns first-touch attribution, stage, and outcome. Every new interest creates a new Inquiry, including for existing Contacts; follow-ups on an open Inquiry are logged on it. "Lead" is a label or view of open Inquiries, not an entity. "New vs existing" describes the Contact.
- Conversation is the channel thread, created at first touch; it holds first-touch attribution until identity is resolved and an Inquiry exists.
- Deal is a priced proposal (e.g. treatment plan presented), created when a priced proposal exists, closing won or lost; holds expected value only. Realized revenue comes from the system of record (PADR-018).
- Booking is operational and may exist without an Inquiry or Deal (walk-ins, bookings made in the EMR).
- Links are optional with invariants: same tenant and same Contact; a Deal comes from at most one Inquiry; a Booking links to at most one Inquiry and at most one Deal (amendment C: these links sit on the Booking Attendee); each link records its method (exact / auto-matched / staff-confirmed). Automatic matching only on a strong match; otherwise a staff queue.
- Outcomes open / won / lost are fixed by the core. Stages are tenant-configured and map to a category. Which event means "won" is chosen per pipeline from platform-defined options. Lost by explicit reason or platform-defined inactivity rule.
- Inbound identity: normalize the number; if exactly one Contact matches, attach with reassignment allowed; if ambiguous, hold for staff; automations must not disclose one household member's details to another while unresolved (CR-009).
- Imported pre-CRM records: replaced by amendment D (attribution kept with provenance; never invented).
Problem/Context: Funnel attribution must survive repeat patients, shared phones, and bookings made outside the CRM.
Alternatives: Separate Lead entity converted to Contact (two person tables; lossy one-time copy); lifecycle stage and source on the Contact only (overwritten by each new interest); Lead until the EMR issues an ID (ties core to vendor timing); Deal created only on acceptance (no value on presented plans); unconstrained optional links.
Reason: Separate intent records preserve attribution per interest; one person table keeps deduplication, consent, and messaging in one place. Mainstream CRMs converge on a person record plus separate intent records (R-004).
Trade-offs: More records; links to externally created bookings are heuristic.
Risks: Mis-linked bookings inflate attribution; staff confirmation workload.
Operational Impact: Unresolved-link and unresolved-identity queues for staff.
Security/Scalability Impact: Shared phones require disclosure guards.
Future Migration Path: Additional intent types per vertical.
Sources: Stage 01 Q1, Q2; R-004.
Stage 03 paper test (2026-10-01) — property agency (buyer Sara, seller Omar, two viewings, offer/counter-offer), salon bridal package, physiotherapy group class; vet clinic and car dealership as cross-checks:
- Survived without change: Contact; Conversation; Inquiry as a need, not a listing (a Deal on a different apartment still comes from the buyer's Inquiry and keeps the ad's attribution); Booking independent of Inquiry/Deal. A seller-side listing intake is its own Inquiry.
- Gap 1 — multi-party Deals (co-buyers, B2B decision-makers, dental guarantor). Strongest counter-case recorded: buyer and seller are two separate relationships joined through the item, not parties to one Deal.
- Gap 2 — the subject of a Booking or Deal (apartment, pet, vehicle): neither Resource nor service catalogue.
- Gap 3 — Bookings with several attendees and several resources (bridal party with two stylists and a room; group class).
Stage 03 AMENDMENTS (APPROVED 2026-10-06; they amend the Decision text above):
- A. Deal keeps one primary Contact (the Contact of its Inquiry); the PADR-014 link invariants and attribution run through the primary Contact. Further participants attach through a core Deal Party link (Deal, Contact or Company, role). Role values: tenant-managed list seeded from vertical templates; a role the platform or a vertical computes from (for example commission split) is vertical-defined. Parties never gain visibility of each other's data (Stage 05: confirmed in PADR-007 Stage 05 note). Classification: Design the seam now. (Research note: verify mainstream multi-party deal models against current official documentation, R-004 Stage 03 note.)
- B. Subject link: subject entities (listing, pet, vehicle) are vertical-owned (PADR-026 mechanism C); the core gets a generic subject link table (many per Booking or Deal, with a role), validated through the owning vertical's interface (no database foreign key is possible). Core reporting, API and export must not hard-code "a booking is only about its Contact". Classification: Design the seam now (dental v1 has no subject distinct from the patient). Fallback if the second vertical, once built, shows no shared use: vertical-only links (PADR-026 B + C).
- C. The Booking-to-Inquiry and Booking-to-Deal links move from the Booking to the Booking Attendee (PADR-027): each attendee may come from a different Inquiry. The same-Contact invariant applies to the attendee's Contact.
- D. Imported attribution (replaces "Imported pre-CRM records carry source Imported/Unknown"): source values from a previous CRM are preserved with attribution provenance imported:<source system>, mapped onto the core source list, reported split by provenance by default, and never blended silently with captured attribution; values that cannot be mapped become Unknown (PADR-032).
- E. Contact deletion never cascades into shared records (Conversation, Company, multi-party Deals) (PADR-030).
Stage 04 note: the referral need ("Referred by", with a monthly report of inquiries and revenue per referring doctor) is the existing Referrer link on the Inquiry's attribution to a Contact or Company (PADR-017 check 1; check 2 confirms). A referring clinic is a Company. The referral report is the funnel filtered by referrer. Classification addition: Referrer link on Inquiry Build in v1 (APPROVED 2026-10-06). Whether the referrer is part of first-touch attribution or a separate credit is Q-033 (a metric definition, therefore core). The inactivity rule for "lost" is a bounded, versioned tenant parameter (PADR-038).
Launch Scope note (owner decision 2026-10-07): Deal Parties (amendment A) and subject links (amendment B) move from "Design the seam now" to Build for launch; the model is unchanged.
Stage 06 note (API side; no amendment): the API follows amendments A–C exactly — Booking attendees and resources as collections with Inquiry and Deal links on each attendee, Deal Parties and subject links as sub-resources (PADR-013 Stage 06). The R-004 verification of multi-party deal models is still required before the Deal Party build.
Stage 07 note (consistent with the Accepted text; no amendment): the "strong match" for linking an externally created Booking (a cancel-and-recreate in Unite) to an existing Inquiry is defined in PADR-046 (same connection and patient PIN; created within 30 minutes of the old appointment's cancellation being detected; same Location; the Contact has exactly one open Inquiry and it is the one linked to the cancelled appointment). Anything weaker goes to a staff "possible rebooking" queue, as this decision requires.

### PADR-015 — Tenant hierarchy (resolves Q-004)

Status: ACCEPTED (2026-10-14, owner decision, Stage 16; the consolidated reading in claude/05e_CRM_DECISIONS_STAGE15-16.md section 4 governs where this text and its later notes differ). History: Proposed (2026-09-24). Validate isolation mechanics in Stage 02. Stage 02 (2026-09-29): isolation mechanics validated (PADR-003, PADR-019, PADR-020).
Decision:
- Tenant = the data owner and billing customer (a business), never a physical site or a brand. Independently owned franchisees are separate tenants.
- Locations sit inside a tenant. Contacts belong to the tenant; location is recorded on Bookings (authoritative) and Inquiries (preferred location).
- Integration Connections belong to the tenant and map to one or more Locations. External location identifiers are External References per connection (Unite appointment clinic ID and finance clinic ID both map to one Location). At most one booking-system connection per Location.
- Isolation boundary = tenant (database-enforced, never configurable). Authorization boundary = location, role, scope within a tenant (tenant-composed roles over platform-defined permissions and scopes).
- Cross-tenant access only through memberships granted by each tenant (PADR-010). Cross-tenant aggregated reporting and referral exchange are later platform features.
- Product does not hard-code counts of locations, users, pipelines, or contacts; platform-defined quotas per tenant/plan protect fairness and cost (CR-024).
Problem/Context: Unite credentials per facility; group-level connections (ad accounts, shared WhatsApp number); patients visiting several clinics; future franchises and acquisitions with other EMRs.
Alternatives: Tenant = location (duplicate patients, group reporting breaks isolation); connection bound to exactly one location (fails for group-level connections); Tenant → Organization → Location with isolation at organization (unneeded level).
Reason: Matches data ownership; covers per-facility and group-level connections; supports acquisition with a different EMR.
Trade-offs: Franchise brand reporting deferred.
Risks: Wrong connection-to-location mapping; Unite patient PIN per facility (Q-008); polling load grows with locations.
Operational Impact: Connection-to-location mapping UI; tenant provisioning by platform operator in v1 (CR-023).
Security/Scalability Impact: Single isolation boundary; authorization within it.
Future Migration Path: Location groups (regions) as authorization scopes (seam); brand/franchise layer (not needed until measured).
Sources: Stage 01 Q5, Q5b; R-001; R-002; R-003 addendum (Ledsak maps Unite clinics to branches).
Stage 02 note: each tenant belongs to exactly one regional deployment (PADR-024); outbound messages always use the tenant's own connection mapped to the relevant Location, never another connection or a platform number (PADR-020); quota model in PADR-022.
Stage 03 note: because Unite PINs may be unique only per facility (Q-008), a PIN match is strong only within the same connection, and a PIN mismatch does not prove two people are different (PADR-032).
Launch Scope note (owner decision 2026-10-07): cross-tenant reporting for one owner of several tenants is Build for launch, designed in Stage 10, using owner-granted access only and respecting PADR-003 (no cross-tenant queries by the application; per-tenant reads under each tenant's context).
Stage 07 note: an external account (a Meta Page, a WhatsApp phone number ID) can be connected to only one tenant at a time — enforced by the global routing table (PADR-045) at connect time, with proof of ownership through the vendor's authorization flow. A group-level connection (one Page or number for all Locations) maps to several Locations inside the tenant; the Location of an inbound lead or message comes from the mapped form answer or from identity resolution, never from another tenant.
Stage 10 note: cross-tenant reporting for one owner is the PADR-052 portfolio view — owner-granted Memberships in each tenant, one tenant transaction per tenant, results combined in memory per request, nothing combined stored or cached, currencies never summed.
Stage 11 note (2026-10-10, vendor answer to Q-015): Unite states the patient PIN is unique within each clinic, not across the group. A Unite patient External Reference is therefore keyed by (connection, Unite clinic ID, PIN); a PIN alone never identifies a person across the tenant's Locations (resolves Q-008 for the design; PADR-032 Stage 11 change).

### PADR-016 — Module boundaries (first cut for the modular monolith)

Status: ACCEPTED (2026-10-08, owner decision: "yes" to all recommended decisions, Stage 10 owner decisions). History: Proposed (2026-09-24). Validate in Stage 03 (data ownership) and Stage 08 (events). Stage 03 (2026-10-01): data ownership validated with the placements below; events still to validate in Stage 08. Stage 04 refinement APPROVED 2026-10-06. Stage 08 (2026-10-07): events validated (commands vs business events vs change-feed entries, see Stage 08 note); RECOMMENDED FOR ACCEPTANCE with all its approved refinements (owner decision, 10).
Decision: Modules by business capability:
- Platform: tenancy, Locations, tenant configuration, custom field definitions (values: see Stage 04 note), audit, observability and per-booking timeline, outbox infrastructure.
- Identity & Access: identities, memberships, roles, permissions, scopes.
- Relationships: Contact, household (resolved: derived view, Stage 03 note), consent, phone normalization, deduplication.
- Pipeline: Inquiry, Deal, stages, outcomes, attribution, normalized revenue records.
- Scheduling: Booking, Resource, service catalogue (generic; verticals extend).
- Messaging: Conversation, channels, delivery. Never decides by itself to send.
- Automation: workflow definitions, runs, triggers, actions.
- Integrations: connections, adapters, External References, sync state. Adapters translate and own no business data.
- Reporting: rollups and dashboards from published data only.
- Vertical modules alongside (Dental: clinical access, insurance/TPA, CPT/treatment attributes, clinical referral letters).
Rules: each module owns its tables; others use its interface (commands, when an immediate answer is needed) or its events (reactions); events written via the outbox in the same transaction; consumers idempotent by event ID; no cross-module table access in write paths; build-time checks enforce this. Stage transitions in response to events are tenant workflows (Automation), not code in Pipeline; Pipeline reacts in code only for facts the core always requires.
Problem/Context: One cancellation touches bookings, inquiries, workflows, messaging, and rollups.
Alternatives: One module per table (no owner for business rules); by vertical (duplicates scheduling for each vertical); by external system (vendor owns core data; provider change migrates data).
Reason: Boundaries follow reasons for change; vendors and verticals stay replaceable.
Trade-offs: Discipline and build checks required.
Risks: Boundary erosion; chatty interfaces.
Operational Impact: Module ownership documented; architecture tests in CI.
Security/Scalability Impact: Tenant context carried in every command and event.
Future Migration Path: Extract a module on PADR-008 triggers.
Sources: Stage 01 Q8, Q8b.
Stage 02 note: Platform module also owns tenant lifecycle (provisioning, states, maintenance mode, export — PADR-021) and quotas (PADR-022). Identity & Access owns temporary Memberships for operator support access (PADR-023).
Stage 03 note (data ownership):
- Relationships: Contact, contact points (shared numbers derived), Contact relationships (guardian, spouse; PADR-028), consent, merges and merge tombstones, deduplication and import review queue, erasure of Contacts (PADR-029). "Household" is a derived view, not a stored entity (resolves the placement note above).
- Scheduling: Booking, Booking Attendee, Booking Resource link, booking type, core booking status and attendee status (PADR-027).
- Integrations: raw vendor codes and process/sync state (PADR-005 Stage 03 note, PADR-027).
- Pipeline: Deal Party and subject links (seams, PADR-014 amendments A and B); attribution provenance (PADR-032).
- Identity & Access: service relationship projection built from Scheduling's events (PADR-033); Resource-to-Membership link.
- Platform: tenant states and modes, per-tenant pause primitive, tenant tombstone, erasure ledger, export (PADR-029 to PADR-031).
- Vertical modules: vertical-owned entities (insurance coverage and TPA approvals in the health vertical; listing in a property vertical) attach by PADR-026.
- "Published data" = published, versioned read views plus events (PADR-034). Cross-module reads for reporting go through read views, never other modules' tables.
Stage 04 note (CHANGE, APPROVED 2026-10-06): "Platform: … custom fields" is refined. Platform owns custom field definitions, validation and the field catalogue (PADR-036). Each owning module (core or vertical) stores custom field values in a JSONB column on its own table, validated through Platform's interface, so modules keep owning their tables (PADR-004 Stage 04). Integrations owns raw unmapped values from tenant-owned mappings (PADR-037). Messaging owns message categories and applies contact-time preferences (PADR-035).
Stage 05 note: Identity & Access also owns role assignments with their scope, the permission catalogue registry (permissions defined in platform and vertical code), operator access requests, and the session and Membership checks (PADR-039, PADR-040). Platform owns the retention-hold mechanism and the audit log (PADR-042).
Stage 06 note (ownership of API concerns): Platform owns the API gateway layer (authentication of requests, tenant transaction, rate limits, idempotency records, error format, versioning) and the change feed with its sequencer (PADR-043). Identity & Access owns service clients, their credentials' metadata, third-party app authorizations and their role assignments (PADR-044). Integrations owns outbound webhook endpoints, subscriptions, signing keys and delivery state (delivery mechanics Stage 08). Each module owns its resources' API representation and writes its own change entries in its own transaction.
Stage 07 note (ownership of integration concerns): Integrations owns the inbound routing table (platform data), the per-tenant inbox, connection records and health, external operation records (PADR-047), polling schedules and snapshot fingerprints (PADR-046), and the WhatsApp template registry (PADR-048). Adapters still own no business data: a Unite change becomes a Scheduling command (update the Booking), a Meta lead becomes Relationships and Pipeline commands (resolve identity, create the Inquiry), an inbound WhatsApp message becomes a Messaging command (append to the Conversation). Messaging owns the 24-hour window state per Conversation and the effective-category consent check.
Stage 08 note (events validated; mentor default except where Stage 08 Q1 applies):
- Commands: a synchronous call to the owning module's interface when the caller needs an answer now (for example "create Booking"); run in the caller's tenant transaction; never across a network inside the monolith.
- Business events: facts about something that happened (for example `booking.cancelled`), written by the owning module to the outbox in the same transaction as the change; internal only; thin (event ID, type, record IDs, version, origin, occurred_at); consumers read current state through the owning module's interface or read views, never from the event body, so a late or repeated event cannot apply stale data.
- Change-feed entries (PADR-043): the public state-change contract, written for every API-visible write, including restore, migration, import and parameter_change origins.
- Writes with origin restore, migration, import or parameter_change write feed entries but NO business events, so they trigger no automations, messages or consumers (PADR-021, PADR-025, PADR-032, PADR-038).
- Consumers are idempotent by event ID: each consumer records the event IDs it has processed in the same transaction as its effect (a per-consumer processed-events table, tenant-owned, pruned after the retention window); a repeated event is acknowledged and ignored.
- Delivery is at-least-once and unordered across records; consumers that care about order compare the record version they read, never the event order.
- Jobs acting for a user re-check Membership and permission at delivery (PADR-039).

### PADR-017 — Configuration placement rules

Status: ACCEPTED WITH THE STAGE 04 ADDITIONS (2026-10-06, owner delegation). History: Proposed (2026-09-24). Stage 04 (2026-10-06): validated under pressure (checks 1, 2, 3 and 4 each tested) with the additions below; recommended for acceptance. Stage 06 AMENDMENT APPROVED 2026-10-08 (owner decision Q-041: commission report only; see Stage 06 note and the Stage 10 note).
Decision: Place every requirement by applying these checks in order, stopping at the first that decides:
1. Can existing primitives already express it? Map it to them.
2. Does it change the meaning of something the platform computes or others depend on (outcomes, metrics, API values)? Core, never configuration.
3. Is another system the system of record? Integrate or redirect.
4. Does it behave the same in every industry? Core (even if not every tenant uses it). Industry-specific rules go to a vertical module.
5. Only then: tenant configuration, limited to values the platform already handles (labels, stages, list values, custom fields, role composition, workflow composition).
Fixed rules: outcomes are core; platform metric definitions are core; permissions and scope types are defined by platform or vertical code, tenants only compose roles; vendor status mappings are platform-owned per vendor, never per tenant (refined by PADR-037: applies to codes whose meaning the vendor fixes); no tenant formulas or scripts; derived attributes (e.g. Traffic Type) are attributes of tenant-managed lists; templates (stages, roles) are copied into a tenant at setup; tenant parameters are bounded and versioned when they affect metrics.
Worked examples: "On hold" = open stage; Tracking Asset = core attribution (utm_content / ad ID); Insurance provider = health vertical, read from Unite; "Approve discount" = redirect (Unite invoicing); Unite AAC stays unconfirmed; revenue hidden from receptionists = role configuration over platform permission revenue.view, enforced everywhere; referral attribution = core link to a Contact/Company; referral commissions = a core referral count report per referrer and month, locked monthly; no rates, amounts or payments in the CRM (Stage 06 amendment as changed by the owner on 2026-10-08; replaces "commissions = out of scope"); cancellation → "To rebook" = tenant workflow; service catalogue = core, CPT codes = health vertical.
Problem/Context: Learner tendency (Stage 00) to over-extend configurability.
Alternatives: Case-by-case judgment without ordered checks.
Reason: Repeatable, defensible placement.
Trade-offs: Some tenant requests are declined or redirected.
Risks: Skipping check 1 (building new instead of reusing).
Operational Impact: Product requests reviewed against the checks.
Security/Scalability Impact: No tenant-defined code or permissions.
Future Migration Path: Checks refined with evidence.
Sources: Stage 01 Q3, Q4, Q5b, Q8b.
Stage 02 worked examples: operator support access = existing Membership primitive with expiry (check 1), approval and expiry rules are core platform code, not tenant configuration; hosting region = deployment decision, not a tenant setting; quotas = platform-defined per plan, operator-adjustable within bounds, never tenant-set; new tenant setup = copy of platform versioned templates, never a clone of another tenant.
Stage 03 worked examples: visit type = core booking type referencing a tenant-managed list (check 4: new/follow-up/urgent exists in every industry), default duration from the service catalogue (check 1), reminder choice = workflow condition, Unite VisitType = adapter mapping (refined in Stage 04: tenant-owned mapping, PADR-037); insurance coverage and TPA approvals = health-vertical linked entities, read from Unite where it is the system of record (check 3); employer name for one tenant = custom field, unless the employer is billed or reported on, in which case a link to a core Company (check 1); guardian_of = platform-defined relationship type because it changes access (check 2); treating-relationship validity window = platform-bounded, versioned tenant parameter (check 5); unmapped fields from an import = placement checks first, otherwise read-only import archive, never automatic custom fields. Duplicating a concept in every vertical is the signal that it belongs in the core (check 4).
Stage 04 additions (2026-10-06; accepted 2026-10-06):
- A custom field is the last rung. It is right only when the platform computes nothing from the value; a reliable report, a behaviour-driving workflow condition, a navigable link or an attribution credit are all forms of computing.
- List-value classification:
  - P (platform-defined fixed set): the platform or another module computes from the value, or the value changes access or disclosure.
  - T→P (tenant list mapped to platform categories): the platform computes from a category, but tenants need finer vocabulary.
  - T (tenant-managed list): nothing outside the tenant's own workflows and filters depends on the value.
  - Vertical-defined: a vertical computes from the value.
  - Values that change access or disclosure are always P and are never reachable by tenant mapping. Tenants may change only the display labels of P values (PADR-002).
- Applied: booking type T (confirms PADR-027); Inquiry lost reason T, with a platform-reserved "inactivity" reason tenants cannot rename in meaning or delete; booking cancellation reason P (confirms PADR-027: patient / clinic / rebooked; finer tenant reasons may map onto these as T→P); Inquiry source T→P (campaigns and ad IDs are attribution data, never source-list values); Contact relationship type P (confirms PADR-028); Deal Party role T, vertical-defined where a vertical computes from it (confirms PADR-014 amendment A); outcomes, booking status and attendee status P.
- Mapping ownership: vendor-defined meaning → platform-owned mapping; tenant-defined content → tenant-owned mapping (PADR-037). This refines the fixed rule "vendor status mappings are platform-owned per vendor": it applies to codes whose meaning the vendor fixes, not to values each tenant sets up inside the vendor's system (for example Unite VisitType).
- Tenant parameters that affect metrics: PADR-038. Parameters that control access (PADR-033 validity window): the current value applies at access time; changes are audited.
- Stage 04 worked examples:
  - "Referred by" free-text custom field on Inquiry → core Referrer link to a Contact or Company (check 1; check 2 confirms because of the report and revenue). Referral report = funnel filtered by referrer. Q-033 open.
  - "Preferred contact time" plus a tenant automation → core contact preference applied by Messaging to deferrable message categories only (checks 4 and 2; PADR-035).
  - "Carer" relationship type → not tenant-configurable (check 2). New core platform type, provisionally authorized_representative_of (check 4: representatives of adults exist in every industry), requiring recorded patient consent, a limited scope and revocation by the patient. guardian_of cannot be reused (it ends at majority). In v1, carers receive reminders through a contact point on the patient's Contact, added at the patient's request (check 1). Q-034.
  - "Medical alerts" free-text field visible only to doctors → redirect to Unite (check 3). If ever needed in the CRM: read from Unite through the health vertical, or a health-vertical concept with a clinical permission. Never a tenant free-text custom field.
  - "Follow-up date" → a Task with a due time (CR-020, check 1).
  - The same insurance policy number field created by many tenants → promotion to the health vertical's Insurance Coverage entity (PADR-004 Stage 04 promotion rules).
  - Request to change a dropdown into free text → usually a missing option; add the option, or an "Other" option plus a separate details field.
- Sources: Stage 04 Q1, Q2, Q3, Q3b, Q7, Q9, Q10, Q11.
Stage 05 worked examples: a "Call centre" role = tenant role composition from platform permissions without revenue.view and export (check 5, safe only because those permissions are enforced on every path); a requested permission "can_view_insurance_notes" = never a new permission; first check 3 (insurance belongs to the health vertical's Insurance Coverage, Unite as system of record), otherwise the field references the health vertical's sensitive permission; front-desk lock time = platform-bounded device setting, not free tenant configuration (PADR-039).
Stage 06 AMENDMENT (proposed 2026-10-07; APPROVED by the owner on 2026-10-08, Q-041 "report only"): the Launch Scope Decision includes referral commissions, which contradicts the Accepted worked example "commissions = out of scope". Proposed replacement of that worked example: "Referral commissions = a core commission REPORT, not a payments feature: the amount owed per referrer is computed from referral-attributed revenue (PADR-018 chain grouped by the Inquiry's Referrer) at a bounded, versioned tenant rate (PADR-038 pattern, stored with each period's figures); paying it stays in the clinic's finance system (check 3: another system of record for payments); the report obeys revenue.view." Depends on Q-033 (referrer vs first-touch credit). Approved 2026-10-08, then CHANGED by the owner the same day (explicit change, recorded below): the CRM keeps counts only; the clinic calculates and pays commissions itself.
Owner change (2026-10-08, explicit amendment of the approved Stage 06 amendment): "We don't actually calculate the commissions in the CRM; we just need the count." Replacement worked example: "Referral commissions = a core referral count report: per referrer and month, enquiries, booked and attended, split into new and existing patients, with revenue shown only to revenue.view holders; each month is locked when closed and later changes appear as adjustments in the next month. The CRM stores no rates or amounts and tracks no payments (check 3: the clinic's finance process is the system of record for commission money)." Details in PADR-052.
Stage 06 worked examples: an integration wanting "only changed records" = the core change feed (check 1), never a tenant-specific export job; a partner asking for a custom webhook payload = thin platform-defined event plus a GET (check 2: payload shapes are API values others depend on), never per-tenant payload templates.
Stage 07 worked examples (applying the Accepted checks; no amendment): Meta form questions and the clinic's Unite VisitTypes = tenant-owned mappings (fixed rule, PADR-037); Unite status codes and Meta standard fields (full name, phone, email) = platform-owned mappings; a WhatsApp template's category = Meta's review decides it (check 3: Meta is the system of record for the category) and the platform enforces the stricter of its own and Meta's category (check 2: consent depends on it); polling windows and grace periods = platform values, not tenant settings (they protect correctness, PADR-046).
Stage 10 note (2026-10-08): the referral count report is built as PADR-052 describes (counts per referrer and month split new and existing; revenue only for revenue.view; months locked at close with adjustments in the next open month; no rates, amounts or payment tracking). Q-033 decided by the owner: the referrer is a separate credit next to first-touch source, never summed (a metric definition, therefore core, check 2).

### PADR-018 — Revenue attribution rule (Q-011)

Status: ACCEPTED (2026-10-08, owner decision "Yes" to the Stage 10 recommendations). History: The revenue step still depends on the Unite release (Q-015) and the tenant's choice before verification (Q-018). Proposed (2026-09-24). Pending tenant agreement and verification of Unite's Finance API release (Q-015).
Decision:
1. Explicit links first: Invoice → Booking (via appointment ID) → the Booking's Inquiry, or its Deal and that Deal's Inquiry.
2. Every link records how it was made (exact / auto-matched / staff-confirmed); attributed revenue is reported split by link type.
3. No complete chain → "unattributed". Never guessed.
4. Reversals adjust the original invoice in the attribution funnel; finance-period views show reversals in their month; rollups of past periods are rebuilt.
5. Lifetime value by acquisition source is a separate, separately named report (deferred from v1).
6. Nothing in the rule is tenant-configurable; tenants filter by location, source, period.
7. Until the Unite release is verified: provisional patient-and-date estimate clearly labelled "estimated", or no revenue step (tenant choice, Q-018).
8. For EMRs without appointment IDs, adapters may offer patient-and-date matches as staff-confirmable suggestions only.
Alternatives: Appointment ID chain only (loses plan revenue booked in the EMR, e.g. day-70 fitting); fallback N-day window (credits unrelated revenue); ignore appointment ID for uniformity (discards exact links; uniformity achieved instead by link types).
Reason: Honest, explainable funnel; strongest available link per adapter.
Trade-offs: Unattributed bucket may be large until links are confirmed.
Risks: Reversals without appointment ID (Q-015); mis-linked bookings.
Operational Impact: Link confirmation queue; rollup rebuilds.
Security/Scalability Impact: Revenue visibility governed by revenue.view.
Future Migration Path: Multi-touch models only if the tenant needs them.
Sources: Stage 01 Q7; R-002 including Unite vendor statement of 23-Sep-2026.
Stage 03 note: with PADR-014 amendment C, the chain runs Invoice → Booking → Booking Attendee → Inquiry. Attribution provenance (captured vs imported) is a second split alongside link type (PADR-032).
Stage 04 note: revenue per referring doctor is the same chain grouped by the Inquiry's Referrer link (PADR-014 Stage 04 note); grouping by a free-text string would split one referrer's revenue across spellings while the totals still add up. Q-033 decides how referrer credit relates to first-touch attribution.
Launch Scope note (owner decision 2026-10-07): item 5 (lifetime value by acquisition source) is Build for launch, as a separately named report; the commission report is proposed in the PADR-017 Stage 06 amendment.
Stage 07 note (adapter side; mentor default): the Finance adapter reads by date windows and upserts idempotently by VoucherRefId and TransactionType, never relying on DataBalancetoSync (Q-007); Finance ClinicId maps to a Location as an External Reference of the connection; an invoice carrying an Appointment ID links exactly; one without it stays unattributed or becomes a staff-confirmable suggestion (item 8). Rebook linking (PADR-046) keeps the chain intact when the front desk cancels and recreates an appointment in Unite; invoices for an appointment linked later are attributed from then on and the affected rollups are rebuilt (item 4).
Stage 10 note (2026-10-08): VALIDATED with PADR-052. Q-033 decided (owner, 2026-10-08): referrer credit is separate from first-touch source and the two views are never added together; the referral report and the commission report use the same chain grouped by the Inquiry's Referrer. Item 5 (lifetime value) is defined in PADR-052. Late links, rebook links and reversals mark both old and new rollup keys dirty. Item 7 (revenue before the Unite release is verified) still waits for the tenant (Q-018). RECOMMENDED FOR ACCEPTANCE (owner decision, 10); the tenant confirms that the report meets their needs.
Stage 11 note (2026-10-09 and 2026-10-10, vendor answers to Q-015; vendor-stated, verify on test data before relying on them): the Finance API's Appointment ID is the same value as `appointmentid` in the Appointment API; it is already in the Finance API response; every invoice for an appointment carries it, including past invoices; an invoice created without an appointment has it empty (→ unattributed, item 3); one invoice never covers several appointments, while one appointment can have several invoices with different invoice numbers. Still unanswered: whether reversal invoices (TransactionType R) carry the original Appointment ID (item 4 then relies on VoucherRefId matching; asked again). Consequence for item 7 and Q-018: once verified on test data, the revenue step uses exact links and needs no "estimated" label; until then the mentor advice stands (hidden).

---

