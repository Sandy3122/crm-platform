# CRM Requirements

## Core Requirements

The platform should eventually support:

- Multi-tenant organizations
- Users
- Teams
- Roles
- Permissions
- Contacts
- Leads
- Companies
- Opportunities / Deals
- Activities
- Tasks
- Notes
- Communications
- Pipelines
- Stages
- Custom Fields
- Forms
- Workflows
- Automation
- Integrations
- Webhooks
- Events
- Notifications
- Audit Logs
- Search
- Analytics
- AI

(Note, Stage 03: this is the original list. "Leads" are delivered as a label/view of open Inquiries and "Opportunities" as Deals — PADR-014.)

(Note, Stage 06: owner decision 2026-10-07 — the product launches complete; "eventually" in this list now means "at launch" for customer-facing capabilities, except those blocked by external facts and the AI features scoped in Stage 12 (05, Launch Scope Decision).)

(Note, Stage 07: "Forms" at launch means tenant website forms posting through the public API or the platform's hosted form endpoint, and Meta lead forms through the lead-ads integration (PADR-045, PADR-037).)

(Note, Stage 08: "Webhooks" covers both inbound vendor webhooks (PADR-045) and signed outbound webhooks with delivery health per endpoint (PADR-043, PADR-050); "Events" are internal business events that drive reactions and automations, separate from the public change feed (PADR-016 Stage 08 note).)

(Note, Stage 10: "Analytics" at launch means the funnel (by source and by referrer), lifetime value, the referral count report (locked monthly), workflow analytics and a portfolio view for owners of several tenants, all from rebuildable rollups with an honest "data as of" (PADR-052); a separate analytics store is introduced only when measurements justify it.)

(Note, Stage 11: "Search" at launch means PostgreSQL search over a derived, tenant-scoped search table: phone lookup in any format, spelling-tolerant names with a platform variant dictionary, exact Unite file numbers, and searchable custom fields, all limited to what the viewer may see; a separate search engine is introduced only when measurements justify it (PADR-053).)

(Note, Stage 09: "Workflows" and "Automation" are delivered by a constrained, versioned workflow engine built from platform-defined triggers (sourced only from business events), conditions (through the field catalogue) and actions (never a tenant-defined HTTP call or script) — PADR-009, PADR-051.)

## Customization Requirements

Each tenant should be able to configure appropriate parts of the CRM without code changes.

Examples:

- Custom fields
- Field types
- Required fields
- Field visibility
- Forms
- Pipelines
- Stages
- Statuses
- Workflows
- Automation
- External field mappings
- Tenant settings

(Note, Stage 04: this is the original list, clarified by PADR-017 and PADR-037. "Statuses" means tenant-managed stages and lists only; outcomes and booking and attendee statuses are fixed by the core (PADR-014, PADR-027). "Field visibility" means choosing one platform- or vertical-defined permission per field, never creating permissions (PADR-036). "External field mappings" covers tenant-defined content only (form questions, the tenant's own VisitTypes); mappings of vendor-defined meaning such as status codes are platform-owned (PADR-037). "Tenant settings" that affect metrics are bounded and versioned (PADR-038).)

(Note, Stage 05: "Roles" and "Permissions" in the lists above mean tenants compose roles and assign them with a Location scope; permissions themselves are defined in platform and vertical code (PADR-040).)

(Note, Stage 06: tenants also configure their integrations — service clients, third-party app approvals and webhook subscriptions — within platform rules; payload shapes, error codes and permissions are platform-defined (PADR-013 Stage 06, PADR-043, PADR-044).)

(Note, Stage 07: tenants connect their own vendor accounts (Unite credentials, Meta Pages, WhatsApp numbers) and maintain their own form and VisitType mappings and WhatsApp templates; polling windows, grace periods and matching rules are platform values, not tenant settings (PADR-045 to PADR-048).)

(Note, Stage 08: retry schedules, timeouts, worker pools, priorities and fairness limits are platform values, never tenant settings; tenants manage only their webhook endpoints (enable, re-enable after a pause, replay dead deliveries) (PADR-049, PADR-050).)

(Note, Stage 09: tenants build and publish workflows (choosing from the platform's trigger, condition and action catalogue) and hold the permissions those actions need; chain-depth limits, circuit-breaker thresholds, run-history retention and the publish-time cycle check are platform values, never tenant settings (PADR-051).)

## Integration Requirements

The platform should support integrations with external systems such as:

- WhatsApp providers
- Zapier-like platforms
- Email providers
- Telephony
- Lead platforms
- Advertising platforms
- Custom APIs
- Webhook-based systems

(Note, Stage 06: "Zapier-like platforms", "Custom APIs" and "Webhook-based systems" are served by the public API, the change feed, signed outbound webhooks and third-party app authorization (CR-065 to CR-071). Which platforms must work at launch is Q-040.)

(Note, Stage 07: "WhatsApp providers" — direct WhatsApp Cloud API preferred, a provider only if it meets the PADR-048 criteria; "Lead platforms" / "Advertising platforms" — Meta lead ads at launch (PADR-045, PADR-037). Email providers and telephony were not designed in Stage 07; they follow the same channel and inbound patterns when scoped (Stage 16).)

## Scalability Requirements

The architecture should be capable of evolving toward large scale through appropriate use of:

- Horizontal scaling
- Caching
- Queues
- Background workers
- Database scaling
- Search infrastructure
- Observability
- Rate limiting
- Fault tolerance

Do not over-engineer the initial implementation.

(Note, Stage 08: "Queues" and "Background workers" are delivered by one PostgreSQL work queue with separate worker pools, per-tenant fairness and priority classes; a separate queue product is introduced only when measurements justify it (PADR-049).)

## Security Requirements

Security must be designed from the beginning, including:

- Tenant isolation
- Authentication
- Authorization
- Role and permission management
- Secure secrets handling
- Auditability
- Data protection
- API security
- Rate limiting

## AI Requirements

AI should eventually provide capabilities such as:

- CRM search
- Analytics assistance
- Insights
- Recommendations
- Automation assistance
- Natural-language interaction
- RAG
- Tool calling
- AI-driven workflows

AI must respect tenant isolation and user permissions.

---

## Candidate Requirements Discovered in Stage 00

Status: Candidate. To be validated in Stage 01 before being treated as requirements.

### First Tenant: Unite EMR Integration
- CR-001: The CRM can create appointments in Unite EMR on behalf of staff and channels (call centre, WhatsApp, web forms).
- CR-002: The CRM keeps a synchronized copy of appointments made or changed in Unite EMR, via polling (Unite provides no webhooks).
- CR-003: The CRM can cancel appointments in Unite through the status endpoint.
- CR-004: Per-location Unite credentials are stored securely per tenant.
- CR-005: Invoice/revenue data from the Unite Finance API is available for funnel reporting, subject to an agreed attribution rule (Q-011).
- CR-006: Sync failures and stuck bookings are visible to staff and alert operators.

### Messaging
- CR-007: Appointment confirmations via WhatsApp, sent at most once per booking under normal operation.
- CR-008: Messaging provider can be replaced without changing workflows (channel adapter).
- CR-009: Patient messages contain no clinical details beyond what is necessary.

### Security (health data)
- CR-010: MFA required for tenant admins and any role with access to clinical data.
- CR-011: Idle session timeout suitable for shared front-desk computers.
- CR-012: Removal of a user from a tenant takes effect promptly (target defined in Stage 05).
- CR-013: Audit log of logins and access to clinical records.
- CR-014: Platform operator (vendor staff) access to tenant data is time-limited, approved, and audited.

### Operations
- CR-015: Point-in-time recovery of the database; ability to restore a single tenant's data without disturbing other tenants.
- CR-016: Per-tenant maintenance/read-only mode for incident recovery.
- CR-017: Per-booking timeline visible to support staff (correlation across channel, CRM, queue, Unite, messaging).

### Search and Reporting
- CR-018: Contact search by name (spelling-tolerant) and phone (format-independent).
- CR-019: Funnel dashboard: leads by source → booked → attended → invoiced revenue, by location and month, with "data as of" time.

---

## Candidate Requirements Discovered in Stage 01

Status: Candidate. Confirm with the tenant where marked.

### Core CRM
- CR-020: Follow-up task management: assignee, due date/time, related Contact and Inquiry, status, completion note. Tasks can be created by staff and by automations.
- CR-021: Every new interest from a person creates a new Inquiry with its own first-touch attribution, including for existing Contacts; follow-ups on an open Inquiry are logged on it.
- CR-022: Import existing contacts/leads from Ledsak and patients from Unite at go-live, marked with source "Imported" (never invented attribution). Scope to confirm (Q-020).

### Multi-Tenancy / Platform
- CR-023: Tenant provisioning by the platform operator in v1 (create tenant, locations, first admin, connections). Self-serve signup deferred.
- CR-024: No hard-coded limits on locations, users, pipelines, or contacts; platform-defined quotas per tenant or plan protect fairness and cost.

### Messaging
- CR-025: Inbound messages from a number shared by several Contacts are held for staff identification; automations must not disclose one person's details to another while identity is unresolved.
- CR-026: Which system notifies the patient about appointment changes made in Unite is decided by the tenant (Q-016); at most one confirmation per booking.

### Updates to Stage 00 candidates
- CR-005: Unite stated on 23-Sep-2026 that the Finance API will include the Appointment ID (release on or before 10-Oct-2026). Attribution rule: PADR-018. Status: vendor-stated, unverified.
- CR-018: Contact search by name and phone is in v1 scope.
- CR-019: Revenue step labelled "estimated" or hidden until the Unite release is verified (Q-018).

---

## Candidate Requirements Discovered in Stage 02

Status: Candidate. Confirm with the tenant where marked.

### Multi-Tenancy / Platform
- CR-027: Tenant lifecycle states (at least provisioning, active, maintenance). Per-tenant maintenance mode makes the tenant read-only and also pauses that tenant's background work (Unite polling, scheduled automations, outbound sends). Extends CR-016.
- CR-028: Tenant admins can see their quotas and current usage. Bulk operations (imports, bulk messaging) are checked against quotas before they start; an operation that would exceed a quota is rejected before any change, never halfway.
- CR-029: Per-tenant data export, usable for single-tenant restore, moving a tenant to its own database, and returning data when a tenant leaves. v1 classification pending approval (05, v1 Scope Classification).
- CR-030: A record belonging to another tenant is answered exactly like a record that does not exist.

### Messaging
- CR-031: Each integration connection has a health status. An authentication failure marks the connection unhealthy, pauses its sends, and alerts named owners (tenant admin and platform operations). After repair, held confirmations are sent only if the appointment is still in the future, at most once. Messages are never sent through another tenant's connection or a platform-wide number.
- CR-032: Bulk and automated marketing messages are sent only to Contacts with recorded consent; imported Contacts without consent are excluded.

### Security / Compliance
- CR-033: All stores and processing of patient-related data (database, backups, files, logs, search, workers, disaster-recovery target) are hosted in the UAE. A sub-processor register lists every outside vendor that touches patient data, with data location and legal basis. Legal confirmation before go-live (Q-001).
- CR-034: Platform operator access requests record tenant, reason, ticket, and operator location; tenant admins can see and revoke operator access and see what was viewed.

### Updates to earlier candidates
- CR-012: Delivered by a membership check on every request (PADR-019); target time still defined in Stage 05.
- CR-014: Proposed mechanism: temporary Membership with expiry, read-only support role, tenant approval, emergency override with second approver (PADR-023). Finalize in Stage 05.
- CR-015: Procedure proposed in PADR-021 (related record set restored by stable IDs, restore marker, rebuild derived data).
- CR-016: Extended by CR-027 (workers paused too).
- CR-023: Provisioning command proposed in PADR-021 (single transaction, templates from the platform, invite flow, idempotent re-run; operator never holds admin credentials).
- CR-024: Quota model proposed in PADR-022 (per plan, operator-adjustable within bounds, visible to tenant admin); values in Stage 13.

---

## Candidate Requirements Discovered in Stage 03

Status: Candidate. Confirm with the tenant where marked.

### Relationships and data lifecycle
- CR-035: Duplicate Contacts are combined by a staff-confirmed, audited merge. A consent withdrawal on either record survives the merge; the merged-away ID resolves to the survivor. The CRM never merges patients in Unite; a duplicate there becomes a staff task (PADR-029).
- CR-036: An erasure request anonymizes the person's identifying data (message bodies and free text deleted entirely) across every store in the sub-processor register, and the erasure survives restores and re-imports (PADR-029). Legal basis to confirm (Q-029).
- CR-037: Records the tenant must legally retain are kept under a retention hold: excluded from marketing and automations, hidden from normal lists and search, visible only to a permission-gated role (PADR-029; rules in Stage 05).
- CR-038: Shared phone numbers never cause an automatic merge; marketing sends are deduplicated per contact point (one message per phone per campaign) (PADR-028, PADR-032).
- CR-039: When a sender's identity is resolved but the target booking is ambiguous, the reply asks which booking without listing other people's bookings (PADR-028).

### Scheduling
- CR-040: Bookings support one or more attendees and one or more resources; confirmation and attendance are recorded per attendee (PADR-027). Dental v1 uses single-attendee bookings; the data shape is built in v1.
- CR-041: Support staff can see the raw external status code next to the CRM status; an unknown external status code moves the booking to needs_attention and alerts platform operations (PADR-027).
- CR-042: Unsuccessful confirmation attempts (for example "call not reachable") are recorded as activities, available to workflows (PADR-027).

### Tenant lifecycle
- CR-043: A suspended tenant's admin keeps read-only access and export; inbound patient messages are stored; queued confirmations are held and sent after reactivation only if still in the future, at most once (PADR-031).
- CR-044: Offboarding: the tenant receives a verified export and confirms receipt before any deletion; the tenant's WhatsApp number is released to them and provider webhooks deregistered; credentials revoked; nothing is retained by the platform afterwards except a legal hold confirmed by counsel (PADR-031).

### Data migration
- CR-045: Imported leads become a Contact plus an Inquiry; Contacts are merged automatically only on a strong match; other possible duplicates go to a review queue with a named owner and a go-live threshold agreed with the tenant (PADR-032, Q-020).
- CR-046: Imported source and UTM values are kept with their provenance and reported separately from attribution captured by the CRM; unmapped source fields are kept only in a read-only import archive (PADR-032).

### Reporting
- CR-047: Dashboard rollups can be rebuilt at any time from source data (including after restores and backfills); stale rollups raise an alert (PADR-034).

### Updates to earlier candidates
- CR-015: Related record set rules and restore scope defined in PADR-030; erased people are never restored (PADR-029).
- CR-016 / CR-027: Maintenance proposed as a per-tenant mode rather than a lifecycle state; lifecycle states in PADR-031 (explicit change pending approval).
- CR-022: "Marked with source Imported" is proposed to become "imported attribution kept with provenance" (PADR-014 amendment D, pending approval).
- CR-025: Detection of shared numbers is derived from contact points (PADR-028); guardian links that would reduce the staff queue depend on Q-028.
- CR-029: Export format defined in PADR-030; v1 classification still pending approval.

---

## Candidate Requirements Discovered in Stage 04

Status: Candidate. Confirm with the tenant where marked.

### Custom fields
- CR-048: Tenant admins can define custom fields on entities that accept them (core entities, and vertical entities the vertical declares), with type, validation, required, dropdown options and a visibility permission chosen from a platform- or vertical-defined set. Fields and options keep immutable IDs; labels can be renamed; an option whose meaning changes is retired and replaced; type changes are limited to lossless conversions, otherwise a new field plus a migration (PADR-004).
- CR-049: Deleting a custom field shows its dependencies (workflows, saved views, filters, integrations, mappings) first and archives it; archived fields are read-only, restorable within a recovery window, then purged. Integrations writing an archived field receive a clear error. Field keys are never reused (PADR-004).
- CR-050: Staff can filter lists by equality on dropdown, boolean and number custom fields; dashboards can break down by custom field values, with retired options shown under their own labels (PADR-004, PADR-034).
- CR-051: Custom field values are protected by their visibility permission everywhere: screens, API, export, search, list filters, message and task templates, dashboards and caches (PADR-036).
- CR-052: Erasure removes a person's custom field values (free text always; categorical values unless marked "keep for counts"), including copies in the audit trail and the import archive (PADR-029 Stage 04 note).

### Pipeline and reporting
- CR-053: Inquiries can record a referrer (a Contact or a Company); the referral report shows inquiries, bookings, attendance and revenue per referrer (PADR-014 Stage 04 note; relation to first-touch attribution: Q-033). Confirm with the tenant.
- CR-054: Changing the inactivity period after which open Inquiries close as lost shows how many records the change would close now and lets the admin choose to apply it only going forward; dashboards show which rule applied in each period and how much of a cohort is still open (PADR-038).

### Messaging
- CR-055: Every outbound message has a platform-defined category (reply, transactional, deferrable). Consent applies to every send; a contact-time preference, if built, delays only deferrable messages; deferred messages about past appointments are dropped (PADR-035; need confirmed with the tenant, Q-036).

### Integrations
- CR-056: Tenant admins map their own form questions and answers (Meta custom questions, website forms) and their own Unite VisitTypes to CRM fields and lists. A lead with an unmapped answer is still created; the answer is kept and shown to staff, and the tenant admin sees a list of unmapped values to fix (PADR-037).

### Updates to earlier candidates
- CR-020: A "follow-up date" is a Task due time, not a custom field (PADR-017 Stage 04).
- CR-025: A carer messaging from their own phone is not a shared-number case; automated replies cover only the sender's own records (PADR-028 Stage 04 note). Representatives of adult patients: Q-034.
- CR-032: Consent is enforced centrally on every send using the message category (PADR-035).

---

## Candidate Requirements Discovered in Stage 05

Status: Candidate. Confirm with the tenant where marked.

### Authentication and sessions
- CR-057: Every staff member has an individual account; shared accounts are not allowed. On shared front-desk computers the screen locks after 1–2 minutes idle, and staff can lock and switch user in one tap and unlock with a device-bound step (PIN or passkey); each person's session ends at shift end (PADR-039).
- CR-058: Staff switch between tenants they belong to with an in-app tenant switcher; switching re-checks the Membership in the target tenant (PADR-039, Q-027).
- CR-059: A background job or emailed link started by a user re-checks that user's Membership and permission when it delivers or is used; results for removed users are not delivered and are deleted if they contain patient data (PADR-039).

### Authorization
- CR-060: Tenant admins compose roles from platform- and vertical-defined permissions and assign them per Location; nobody can grant, add to a role, create or assign a role containing permissions they do not hold; denied attempts are audited and the tenant's other admins are notified (PADR-040).
- CR-061: Shared saved views and dashboards show only what the viewer may see; a filter on a field the viewer cannot read is not offered, and an API filter on it returns a clear error (PADR-036 Stage 05, PADR-040).

### Security, operator access and retention
- CR-062: Integration credentials and API tokens for integrations belong to the tenant's connection or service client, not to a staff member, so removing a person never breaks an integration; credentials are kept in a secret store and never logged (PADR-041).
- CR-063: The tenant admin is notified when a platform emergency override is invoked, and receives a summary of what was viewed or changed; support access is read-only for 2 hours by default, at most 8 (PADR-023 Stage 05 amendments).
- CR-064: The tenant names who decides on erasure requests and who may view records under a retention hold; the person's objection to being contacted is kept even after erasure so that later imports or campaigns never contact them (PADR-042).

### Updates to earlier candidates
- CR-010: CHANGED (approved 2026-10-06): MFA is required for every staff user on health-vertical tenants, not only admins and clinical roles; passkeys preferred, authenticator app as fallback, SMS not the primary factor (PADR-039).
- CR-011: Delivered by session limits within NIST AAL2 (≤ 24 h overall, ≤ 1 h inactivity) and the front-desk lock in CR-057 (PADR-039, R-009).
- CR-012: Target defined: removal takes effect at the user's next request; background jobs and links re-check at delivery or use (CR-059).
- CR-013: "Access to clinical records" means any view of a patient record in the CRM; login and MFA events are also audited in the CRM (PADR-024 Stage 05 note, PADR-039).
- CR-014: Finalized in PADR-023 Stage 05 amendments (CR-063).
- CR-016 / CR-027: Maintenance as a per-tenant mode — approved 2026-10-06.
- CR-022: "Imported attribution kept with provenance" (PADR-014 amendment D) — approved 2026-10-06.
- CR-029: Minimal per-tenant export Build in v1 — approved 2026-10-06.
- CR-037: Roles defined: retention.manage (decides) and retention_hold.view (views held records) (PADR-042).

---

## Candidate Requirements Discovered in Stage 06

Status: Candidate. Owner decisions of 2026-10-07 apply: complete product at launch; public-grade API from launch.

### Public API
- CR-065: One public API serves outside integrations and the CRM's own web and mobile clients. It uses core names, references records by stable IDs, follows the domain (for example several attendees and resources per Booking), reports errors in a standard machine-readable format with stable error codes, and offers a sandbox tenant with synthetic data for partners (PADR-013 Stage 06).
- CR-066: Every create and every action (cancel, reschedule, close, merge, erasure request) accepts an idempotency key; a retried request with the same key returns the original result and creates nothing, sends nothing and triggers no automation again (PADR-013 Stage 06).
- CR-067: Every update carries the version the client last read; an update based on an older version is rejected and nothing is overwritten silently; fields owned by another system of record (for example Unite-owned booking fields) are read-only through the API (PADR-013 Stage 06, PADR-006).
- CR-068: Integrations can retrieve every change since their last position through a change feed and never miss a change, including records restored, migrated or imported; merged, erased and no-longer-visible records are announced so partners can fix their copies (PADR-043).
- CR-069: Tenant admins subscribe endpoints to signed outbound webhooks; webhooks carry no personal data; the tenant admin sees each endpoint's health and is notified when deliveries keep failing (PADR-043; delivery details Stage 08).
- CR-070: Tenant admins create service clients for their integrations and approve third-party apps, granting only permissions they hold themselves; disabling a client or revoking an app takes effect at its next request; sensitive permissions are never granted to third-party apps by default (PADR-044).
- CR-071: API use is rate-limited per tenant and per client, with a reserved share for the CRM's own screens; tenant admins see usage per client; a limited request is told when to retry (PADR-022 Stage 06, PADR-044).
- CR-072: A record in another tenant is answered exactly like a record that does not exist; a merged record points to its survivor; an erased record is reported as erased (without personal data) for as long as the erasure ledger holds it (PADR-013 Stage 06, PADR-029 Stage 06; extends CR-030 and CR-035).
- CR-073: API changes within a version are additive only; breaking changes come as a new version that runs alongside the old one for at least 12 months; deprecations (including promoted custom fields, at least 6 months) are announced in a changelog and in response headers (PADR-013 Stage 06, PADR-004 Stage 06; values Q-039).

### Updates to earlier candidates
- CR-003: cancel is an API action with an idempotency key; reschedule from the CRM is also in launch scope as an action (Launch Scope Decision; PADR-006 Launch Scope and Stage 06 notes).
- CR-023: CHANGED by the owner's Launch Scope Decision (2026-10-07): self-serve tenant signup with plans and quotas is in launch scope; it uses the same provisioning command (PADR-021 Launch Scope note). Plans are an owner question (Q-022).
- CR-028: Usage visibility extends to API usage per client (CR-071).
- CR-030: API behaviour defined (CR-072).
- CR-040: The group-booking UI is in launch scope (Launch Scope Decision); an attendee who cancels from a session that still takes place records their own cancellation reason (PADR-027 Stage 06 refinement).
- CR-049: Integrations writing an archived field receive error `field_archived`; promoted fields stay readable through a deprecation period with notices (PADR-004 Stage 06).
- CR-051 and CR-061: in the API, a field the caller cannot read is omitted (never returned empty), and the caller can see which fields it may read (PADR-036 Stage 06).
- CR-053: Referral commissions are in launch scope; proposed as a commission report computed from referral-attributed revenue, with payments left to the clinic's finance system (PADR-017 Stage 06 proposed amendment; owner decision Q-041).
- CR-055: contact-time preferences are in launch scope (Launch Scope Decision).
- CR-062: Extended by CR-070 (service clients and third-party apps).

---

## Candidate Requirements Discovered in Stage 07

Status: Candidate. Values (intervals, grace periods, thresholds) are mentor defaults to confirm in Stage 13 (Q-039). Confirm with the tenant where marked.

### Unite integration
- CR-074: Changes made in Unite to appointments in the next 14 days appear in the CRM within about 5 minutes; attendance codes within about 30 minutes; further-future changes within about an hour; a nightly sweep repairs anything missed. A Location with no successful complete sync for 30 minutes raises an alert (PADR-046).
- CR-075: An appointment that disappears from Unite's results is never cancelled automatically in the CRM and never announced to the patient as cancelled; it is confirmed by a wider check, then given to staff; reminders for it are held until staff resolve it, with a task due before the reminder time. If many appointments disappear at once, nothing is changed and platform operations is alerted (PADR-046).
- CR-076: A reschedule or cancellation made from the CRM is verified against Unite before the patient is told. If a timeout leaves the result unknown, the CRM checks Unite first; if someone else changed the appointment in the meantime, nothing is resent and staff decide. Only one change per appointment is sent to Unite at a time (PADR-047). Confirm with the tenant which roles reschedule in the CRM (Q-017).
- CR-077: When the front desk "reschedules" in Unite by cancelling and creating a new appointment, the CRM links the new appointment to the same Inquiry when the match is strong (same patient and Location, created shortly after the cancellation, one open Inquiry) and records the old one as rebooked; otherwise staff confirm. While this is being decided, the patient does not receive a "cancelled" message (PADR-046; patient notification policy Q-016).
- CR-078: Appointment times from Unite are converted from the Location's local time to UTC correctly; a time the CRM cannot read is shown to staff rather than guessed (PADR-046, Q-006).

### Inbound sources
- CR-079: A Meta Page or WhatsApp number can be connected to only one tenant at a time; connecting requires the tenant admin to authorize through Meta with an account that controls it (PADR-045).
- CR-080: Meta leads appear in the CRM within minutes, are never duplicated even when Meta resends them, and are never lost: leads whose notification failed are recovered within the hour by a catch-up check. Notifications for a Page that belongs to no tenant are kept (identifiers only) and alerted, never delivered to a tenant (PADR-045).
- CR-081: Website forms can post leads through the public API (server-side) or through the platform's hosted form endpoint (forms embedded in a browser), with spam and abuse protection; a resubmitted form never creates a second Inquiry (PADR-045).

### WhatsApp
- CR-082: Each tenant's WhatsApp number stores message content in the UAE (WhatsApp local storage); the tenant manages its own templates, and the CRM shows each template's Meta category and status. A message is sent only if the patient's consent covers the category Meta actually applies; if a template becomes unusable (paused or re-categorized), only the messages using it are held, staff get a task per affected booking with the appointment's deadline, and the tenant admin is alerted once (PADR-048). Confirm the clinic's current number and provider (Q-042).
- CR-083: Free-form WhatsApp replies are used only within 24 hours of the patient's last message; outside that window the CRM uses an approved template (PADR-048).

### Updates to earlier candidates
- CR-002: Delivered by windowed snapshot diffing (PADR-046; CR-074, CR-075).
- CR-003: Cancel through the status endpoint with a re-check after a timeout; reschedule through the verified update path (PADR-047; CR-076).
- CR-004: Credentials per connection in the secret store, refreshed ahead of expiry; a failed refresh pauses that connection and alerts (PADR-046, PADR-020).
- CR-005: The Finance API is read by date windows and stored idempotently, without relying on the vendor's sync counter (PADR-046, Q-007).
- CR-006: Extended by the Unite, inbound and WhatsApp alerts in 05 (Stage 07 observability additions).
- CR-008: Channel adapter defined (PADR-048); a provider must meet the PADR-048 criteria.
- CR-026: If the tenant chooses CRM notifications for changes made in Unite, cancellations are held for a short grace period and replaced by one "moved" message when a rebooking is linked (PADR-046).
- CR-031: Connection health per vendor kind, plus template-level health for WhatsApp (PADR-020 Stage 07, PADR-048).
- CR-032: Consent is checked against the effective category of each WhatsApp template (PADR-048); opt-in evidence can be captured from a Meta lead form checkbox (PADR-037 Stage 07).
- CR-044: Offboarding also removes the tenant's routing entries and releases (never deletes) its WhatsApp number (PADR-031 Stage 07).
- CR-056: Meta form mappings are keyed by form and question ID, never by label (PADR-037 Stage 07).

---

## Candidate Requirements Discovered in Stage 08

Status: Candidate. Values (timeouts, limits, retry periods) are mentor defaults to confirm in Stage 13 (Q-039).

### Background work
- CR-084: Background work (messages, writes to Unite, polling, inbound processing, timers, imports) is never lost when a server crashes: it is saved together with the change that caused it and picked up again by another worker. A crash in the middle of a write to an external system never produces a duplicate appointment or a second patient confirmation; when the outcome is unknown, the CRM checks the external system first (PADR-049, PADR-005 Stage 08 note).
- CR-085: One tenant's bulk work (imports, campaigns, migrations) or one slow outside system never delays another tenant's booking confirmations or writes; time-critical work runs ahead of bulk work (PADR-049, PADR-022).
- CR-086: Work that has lost its purpose (a reminder for an appointment that has passed, a held confirmation no longer useful) is dropped and shown on the per-booking timeline instead of being sent late (PADR-049, CR-031).
- CR-087: Work that keeps failing ends in a named owner's queue — the clinic for booking-related work, the tenant admin for webhook deliveries, platform operations for platform jobs — and is never discarded silently (PADR-049).

### Outbound webhooks
- CR-088: Each webhook endpoint shows its state (healthy, failing, paused), recent deliveries with status and response time, and failed deliveries that the tenant admin can replay. A receiver that is slow (more than 15 seconds) or failing affects only its own endpoint; endpoints that keep failing for about 3 days are paused with a notice and catch up from the change feed after re-enabling (PADR-050).
- CR-089: Webhook URLs cannot point at internal or private network addresses, and redirects are never followed (PADR-050).

### Updates to earlier candidates
- CR-006: Extended by async alerts: oldest due work per tenant, stuck or dead work by owner, stalled change feed (05, Stage 08 observability additions).
- CR-007: "At most once" is enforced by recording each send attempt before the provider call and using the provider's message ID as proof (PADR-005 Stage 08 note).
- CR-043: On reactivation, held work is re-evaluated: expired items are dropped and logged; the rest runs in priority order without flooding other tenants (PADR-031 Stage 08 note).
- CR-059: Every background job started by a user carries that user's Membership and re-checks it at delivery (PADR-039 Stage 08 note).
- CR-069: Delivery details defined (CR-088, CR-089).

---

## Candidate Requirements Discovered in Stage 09

Status: Candidate. Values (chain depth, circuit-breaker threshold, run-history retention, automation-action quota) are mentor defaults to confirm in Stage 13 (Q-039).

### Workflow runtime
- CR-090: A workflow wait anchored to a date field (for example, an appointment's scheduled time) is automatically re-scheduled whenever that field changes; a reminder or other time-based action never fires against a past or already-changed value, because the guard re-reads the record at wake-up and either exits (the field moved out of the condition) or re-anchors to the new value (PADR-009, PADR-051).
- CR-091: A booking cancelled and recreated in Unite (rather than edited in place) does not, by itself, trigger a tenant's cancellation workflow: the automation trigger for a sync-origin cancellation waits for the same grace hold Scheduling uses before announcing a cancellation to the patient, so a cancel-and-recreate can settle and link to its rebooking first. This hold applies whatever the tenant chose for Q-016 (PADR-051; PADR-046 Stage 09 recorded change).
- CR-092: A workflow that would create an automation loop is blocked at publish time by a cycle check across the platform's trigger and action catalogue. Because a static check cannot see every loop (for example one that only appears through a runtime condition, or through an outside system reacting to the CRM), the platform also limits it at runtime: automation-caused changes do not re-trigger further workflows by default (opt-in per workflow, permission-gated); an opted-in chain is capped at a fixed depth; at most one active run of a given workflow is allowed per record at a time; and a circuit breaker pauses a workflow and alerts its owner if its run rate spikes far above its own baseline (PADR-051).
- CR-093: Each workflow run's history (which steps ran, when, and their outcome) is visible to tenant admins and platform support for troubleshooting a specific record; history holds identifiers and timestamps only, never message bodies or other free-text content (PADR-051).
- CR-094: Publishing a workflow, or a change that would add a new automation-caused trigger to a chain, requires the publisher to hold the permissions every one of the workflow's actions needs (for example, a permission to send a given message category or export data) and to be able to read every field the workflow references; an escalation attempt is rejected and audited the same way a role-escalation attempt is (PADR-040, PADR-051). A workflow run always acts as a constrained tenant automation actor limited to its own declared actions — never with the publishing user's session or an operator's rights.
- CR-095: A workflow message action is always routed through the platform's Messaging capability, which applies the message's category, checks consent against the effective category, applies the recipient's contact-time preference and shared-contact-point deduplication, and checks template health before sending; a workflow can never bypass these checks by picking a different category or template. Patient-facing message and task templates may insert only platform-approved fields, and never a field classified sensitive or health (PADR-035, PADR-036, PADR-048, PADR-051).

### Updates to earlier candidates
- CR-020: Extended — a Task created by a workflow follows the same assignee/due-date/status model as a staff-created Task, and is marked with its originating run for traceability (PADR-051).
- CR-026: The "at most one confirmation per booking" rule now also covers workflow-triggered messages about the same change, enforced by the no-op-write suppression and one-active-run-per-record rules in PADR-051, not by the workflow author's own logic.
- CR-031: Connection and template health (PADR-020 Stage 07, PADR-048) now also gates whether a workflow's message action can run; a held template holds the workflow step, not just a direct send.

---

## Candidate Requirements Discovered in Stage 10

Status: Candidate. Owner decisions of 2026-10-08 apply (Q-033 referrer as a separate credit; Q-041 and its clarification: referral counts only, no commission money in the CRM). Values are mentor defaults to confirm in Stage 13 (Q-039).

### Reporting
- CR-096: The funnel shows Inquiries → booked → attended → invoiced revenue by Location and month in two views: by the month the Inquiry was created (with the share still open and the inactivity rule in force) and by the month each step happened. Revenue linked exactly, auto-matched or staff-confirmed, imported attribution and unattributed revenue are shown separately; amounts in different currencies are never added together (PADR-052).
- CR-097: Every dashboard shows how current its numbers are ("data as of"), taken from the data the numbers were computed from, not from when the job ran; cells waiting for a recompute are marked; numbers that stay stale for more than 15 minutes alert platform operations (PADR-052).
- CR-098: The referral report shows Inquiries, bookings, attendance and revenue per referrer next to the report by first-touch source; an Inquiry with both an ad source and a referrer appears in both, and the two reports are never added together (Q-033, PADR-052). The clinic confirms the report meets its needs.
- CR-099: The referral count report shows, per referrer and month, how many enquiries the referrer sent, how many booked and how many attended, each split into new and existing patients (a returning patient sent again is counted as existing). Each enquiry counts once per step. Revenue per referrer is shown only to staff allowed to see revenue. The clinic pays referrers from these counts, so a month is locked once an authorized person closes it; later changes (corrected referrer, cancellation, corrected attendance) appear as adjustments in the next month. The CRM calculates no commission amounts and records no payments (owner decisions 2026-10-08; Q-041, Q-045; PADR-052).
- CR-100: Lifetime value by acquisition source shows each Contact's total invoiced revenue grouped by the source and month of their first captured Inquiry, as a separately named report (PADR-018 item 5, PADR-052).
- CR-101: A person who owns or manages several tenants and has been granted access by each one sees a combined portfolio view; each tenant's figures follow that person's permissions in that tenant, and removing access in one tenant removes it from the portfolio at once (PADR-052).
- CR-102: Leads from Meta lead ads and from click-to-WhatsApp ads are attributed to the ad, ad set and campaign they came from; the WhatsApp ad click identifier is kept only for the conversation, removed on erasure and never shown in reports (PADR-052, R-016).
- CR-103: Workflow analytics show runs, exits with reasons, dropped steps and messages and tasks created by each workflow; staff activity reports never count work done by automations or integrations as staff work; Inquiries closed as lost show whether staff, the inactivity rule or a workflow closed them (PADR-052).
- CR-104: Dashboards follow the viewer's permissions everywhere: revenue is hidden (not shown as zero) without the revenue permission, breakdowns by fields the viewer cannot read are omitted with a note, shared dashboards use the viewer's permissions, and clicking a number opens only the records the viewer may see (PADR-052, PADR-036).
- CR-105: Dashboards can break numbers down by a reportable custom field, including retired options under their own labels (PADR-052; extends CR-050).

### Updates to earlier candidates
- CR-005: Invoices reach the funnel through the Finance adapter; a later link to an appointment moves the revenue into the right period automatically (PADR-052).
- CR-019: Delivered by CR-096 and CR-097; the revenue step is labelled "estimated" or hidden until the Unite release is verified (Q-018, tenant choice).
- CR-047: Rebuilds read only published read views, wait for the replica to catch up, and run in the bulk worker pool so they never delay bookings (PADR-052).
- CR-053: Resolved by the owner's decisions (CR-098, CR-099).
- CR-054: Dashboards show the rule version and cohort maturity (CR-096).

---

## Candidate Requirements Discovered in Stage 11

Status: Candidate. Owner fact of 2026-10-11 applies (patient names are written in English letters). Values (minimum lengths, thresholds, latency target) are mentor defaults to confirm in Stage 13.

### Search
- CR-106: Staff find a patient by phone number typed in any format (+971 50…, 050…, 00971…) or by its last digits (at least 6), by name with spelling tolerance (Mohammed / Muhammad / Mohamed, Abdul Rahman / Abdulrahman, Al-/El- prefixes, typos), or by Unite file number (exact, within its clinic). A just-created patient is findable at once (PADR-053; extends CR-018).
- CR-107: Search results, result counts, highlighted snippets, ordering and suggestions use only fields the viewer may read; a word that appears only in a field the viewer cannot read never affects what the viewer sees, and the search never shows an error that would reveal a hidden match (PADR-053, PADR-036).
- CR-108: Tenant admins choose which text custom fields are searchable; fields classified sensitive or health are not searchable unless the admin switches them on, and even then only staff with that field's permission get matches (PADR-053, PADR-004 Stage 11 note).
- CR-109: Records under a retention hold do not appear in normal search; staff with retention_hold.view use a separate, audited held-records search (PADR-053, PADR-042).
- CR-110: After an erasure the person cannot be found by search, including after a restore; the clinic receives a review list of other records whose free text still mentions the person's name or number (PADR-053, PADR-029 Stage 11 note).
- CR-111: Search text is never written to logs or telemetry and never appears in web addresses; the system keeps no history of what staff searched (PADR-053, PADR-020 Stage 11 note).
- CR-112: Search through the API uses `POST /v1/search` with the same visibility rules; list filters by ID or category serve integrations and dashboard drill-down; search counts against the normal API rate limits, with no separate search quota (PADR-053, PADR-013 and PADR-022 Stage 11 notes).

### Updates to earlier candidates
- CR-018: Delivered by CR-106 and CR-107 (Q-014 resolved).
- CR-051: Search now explicitly includes counts, snippets, ordering and suggestions (CR-107).
- CR-037: Held records are hidden from normal search and reachable through the audited held-records search (CR-109).
- CR-036: Erasure also removes the person from search and produces the review list (CR-110).
- CR-004 / CR-005: Unite stated (2026-10-10) that cancelled appointments stay visible with status CVI, a reschedule keeps the appointment ID, the Finance API carries the Appointment ID on all invoices, and the patient PIN is unique per clinic; to be proven on test data (Q-015, Q-046).


## Candidate Requirements Added in Stage 12 (2026-10-12) — AI (PADR-054)

(Note, Stage 12: "AI" in the Core Requirements list at launch means option C, bounded autonomy, chosen by the owner on 2026-10-12. Staff assist reads and drafts; a WhatsApp patient assistant acts only on the sender's own appointments after their confirmation; a short list of staff-side autonomous writes. Everything is built for launch and switched off per tenant until the PADR-054 gates pass: written UAE in-region confirmation from the AI vendor, written legal answers to questions 7 and 8, the AI proof on test data, and the tenant admin's opt-in.)

- CR-113: Every AI model call goes through one platform gateway, which calls only model deployments confirmed in writing to process prompts and outputs in the UAE. Global, cross-region and data-zone modes are refused. If no allowed deployment is available, the request fails closed: patient conversations go to staff with a holding message, and staff assist shows that AI is unavailable. It never falls back to another region or vendor.
- CR-114: AI features are switched off per tenant until the PADR-054 gates pass. The tenant admin then switches on each feature separately.
- CR-115: Staff AI features act only with the requesting user's permissions, scope and field visibility. Their results never include records or fields the user cannot see, and never held or erased records.
- CR-116: The patient assistant replies on WhatsApp only inside the 24-hour customer service window. It replies only to a sender whose number resolves to exactly one Contact, and only about that Contact's own appointments and the clinic-approved information. It tells the patient it is an automated assistant, hands off to a person on request, and never starts a conversation.
- CR-117: Booking, rescheduling, cancelling or confirming an appointment through the assistant requires the patient's explicit confirmation of a system-generated summary. It offers only slots read from Unite. The patient is told the outcome only after the change is confirmed in Unite.
- CR-118: Every assistant reply is checked before sending: only allow-listed links; no names, numbers or identifiers of anyone other than the recipient; no sensitive or health information. A reply that fails the check is held for staff. Refusals never mention other people or their records.
- CR-119: Messages, notes, form answers and other content the AI reads can never change what the AI is permitted to do. Detected injection attempts are flagged to staff and audited without storing the message text in logs.
- CR-120: When the assistant hands a conversation to staff, the patient immediately receives a holding message (out of hours: when a person will reply). The hand-off carries a due time that respects any appointment deadline and warns staff before the 24-hour WhatsApp window closes.
- CR-121: AI prompts, retrieved context and model outputs are never written to logs, traces, metrics or error reports. AI answers are not cached.
- CR-122: AI usage is metered per tenant against a monthly allowance, with warnings at about 80% and 95%. When it is exhausted, staff assist pauses with a notice and patient conversations are handed to staff with a holding message; a patient is never left silently unanswered.
- CR-123: AI-suggested workflows are drafts built only from the platform's trigger and action catalogue; only a person with publish permission can publish them.
- CR-124: Answers to questions about dashboards take their figures from the same rollups, under the viewer's permissions and with "data as of". The AI never computes the figures itself.
- CR-125: Staff-side autonomous AI writes are limited to: classifying a new Inquiry's intent; setting treatment interest; creating follow-up Tasks; suggesting an assignee. Each is audited with origin assistant and can be changed by staff.
- CR-126: Every assistant action appears on the per-booking timeline and in the audit log with origin assistant, the patient's confirmation message and the validation result.
- CR-127: The assistant's replies run separately from transactional messaging, so slow AI responses never delay booking confirmations or reminders.


## Candidate Requirements Added in Stage 13 (2026-10-12) — Infrastructure and operations (PADR-055)

Status: Candidate. Owner decisions of 2026-10-12 apply (PADR-055 structure and hosting approach; plan limit values; suspension rule). Values are mentor defaults unless stated.

### Hosting and operations
- CR-128: Each clinic's contract, and its admin area, state the country where its data is hosted and the sub-processors that handle it (PADR-055 B, PADR-024).
- CR-129: No real patient data, and no copy of production data, is ever used in development or test; those environments use synthetic data only (PADR-055 B, PADR-023).
- CR-130: When a clinic is suspended, for 30 days its patients still receive reminders and confirmations for appointments already booked, and a patient who writes gets at most one automatic reply a day asking them to call the clinic on its phone number; everything else stops, and after 30 days a person decides what happens next. The clinic's main phone number is a required setting (PADR-031 Stage 13 change).
- CR-131: Plan limits (plan 1 / plan 2): Locations 3 / 10; staff users 50 / 200; automation actions per month 10,000 / 50,000; webhook endpoints 3 / 10; partner API requests per minute 60 / 300; AI requests per month 2,000 / 10,000. Admins are warned at 80% and 95%, notified daily at 100%, and get 7 days of grace; appointment reminders and confirmations are never stopped by a limit (PADR-022 Stage 13 note).
- CR-132: An outage at Unite, WhatsApp, Meta or the AI provider never takes the staff app offline; the app stays usable and the affected work waits and retries (PADR-055 F).
- CR-133: New versions are released without downtime for clinics (rolling deploys; database changes in expand/contract steps) (PADR-055 F, PADR-025).
- CR-134: Recovery targets: a data-centre (zone) failure loses no data and the system is back within 5 minutes; a whole-region loss loses at most 1 hour of CRM data with service back within 24 hours, improving to at most 5 minutes and 4 hours once the recovery replica is added; one clinic's data can be restored to any point in the last 35 days without affecting other clinics (PADR-055 G, PADR-021).
- CR-135: The platform can move between the two production targets (AWS India, Azure UAE) without rewriting the application (PADR-055 C).
