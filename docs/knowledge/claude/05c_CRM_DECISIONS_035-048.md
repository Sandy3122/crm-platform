> Re-organized on 2026-10-14 (Stage 16, explicit structure change, not silent). This file holds PADR-035 to PADR-048, moved verbatim from claude/05_CRM_ARCHITECTURE_DECISIONS.md (Part 1, retired in Stage 16 because it exceeded the full-read limit). Only the Status lines of the decisions accepted on 2026-10-13/14 were changed. Read the index claude/05_CRM_DECISIONS_INDEX.md first. Later notes in claude/05_CRM_ARCHITECTURE_DECISIONS_PART2.md (Stages 12–14) and claude/05e_CRM_DECISIONS_STAGE15-16.md (Stages 15–16) are the later record and override this file where they differ.

## Proposed Decisions (Stage 04 — 2026-10-06)

### PADR-035 — Outbound message categories and contact-time preference

Status: ACCEPTED (2026-10-14, owner decision, Stage 16; the consolidated reading in claude/05e_CRM_DECISIONS_STAGE15-16.md section 4 governs where this text and its later notes differ). History: Proposed (2026-10-06). Validate in Stage 07 (channel adapter — done 2026-10-07, see Stage 07 note) and Stage 09 (workflows).
Decision:
- Every outbound message carries a platform-defined category (P): reply (to a message the Contact just sent); transactional (booking confirmation, cancellation, change); deferrable (follow-ups, marketing, non-urgent reminders).
- Consent and opt-out are hard rules on every send (CR-032).
- A contact-time preference is a soft rule, applied by Messaging only to deferrable messages, which are scheduled into the next preferred window. Replies and transactional messages are never deferred.
- Deferred sends reuse the outbox with a not-before time (PADR-005), discovered by the dispatcher (PADR-019). A deferred message whose related appointment has passed is dropped and logged on the per-booking timeline (the CR-031 rule).
- Tenants configure only bounded values (for example what "Morning" means at each Location).
Problem/Context: Stage 04 Q2. A preference enforced inside one automation protects only that automation; enforcing it on every send delays confirmations patients are waiting for.
Alternatives: Tenant custom field plus a workflow condition (bypassed by manual sends, other automations, confirmations and system messages); a hard block on every send (a patient who booked at 10 pm gets silence until morning; a confirmation can arrive after an 8:30 am appointment; no alert fires because the deferral looks correct).
Reason: Soft preferences where they are safe, hard rules where they are required, one enforcement point in Messaging.
Trade-offs: Every message type needs a category; some judgement calls.
Risks: Misclassification (marketing labelled transactional to bypass consent or preferences).
Operational Impact: Category shown on the timeline; template categories reviewed.
Security/Scalability Impact: Consent enforced centrally.
Future Migration Path: Quiet hours per Location; channel preferences.
Classification: message category Build in v1 (needed to apply consent correctly anyway); contact-time preference Design the seam now (build if the tenant confirms the need, Q-036).
Sources: Stage 04 Q2; CR-007, CR-031, CR-032; PADR-005, PADR-019.
Open (Stage 09): which Contact's preference applies to a message sent to a shared contact point (PADR-028).
Launch Scope note (owner decision 2026-10-07): contact-time preferences are Build for launch (Q-036 now sets the first tenant's configuration). Legal note (08, verbal only): Q-038 reported "no need" for marketing consent, but WhatsApp's own policy requires opt-in, so consent and opt-out recording stay.
Stage 06 note: messages sent through the API (`POST /conversations/{id}/messages`) must carry a category; the API rejects a marketing send to a Contact without consent with 422 `consent_missing` and never downgrades the category.
Stage 07 note (channel mapping; Stage 07 Q5): the platform categories are mapped onto WhatsApp's forms by the channel adapter (PADR-048): reply → free-form message if the Conversation's 24-hour customer service window is open, otherwise a template; transactional → a utility template; deferrable marketing → a marketing template. Meta's review decides a template's category; the EFFECTIVE category of a send is the stricter of the platform category and Meta's current category, and consent is checked against the effective category. A transactional send whose template Meta re-categorized as marketing is not sent to a Contact without marketing consent; it becomes a staff task due before the appointment (one per affected booking), the template is blocked for transactional use, and the tenant admin is alerted once. A free-form message inside an open window avoids the template category altogether.
Stage 08 note: deferred messages are work items with a not-before time and an expiry (drop_after) in the PADR-049 work table; the expiry implements "a deferred message whose related appointment has passed is dropped and logged".
Stage 09 note (resolves the open item above): a message is addressed to a Contact, so that Contact's contact-time preference applies; a deferrable marketing send to a contact point shared by several Contacts is deduplicated per contact point and uses the most restrictive window among those Contacts (PADR-051). Workflow message actions always pass through Messaging, which applies categories, consent on the effective category, preferences and template health; a workflow never changes a category or template to get a message through.

### PADR-036 — Field catalogue and field-level visibility (data side)

Status: ACCEPTED (2026-10-14, owner decision, Stage 16; the consolidated reading in claude/05e_CRM_DECISIONS_STAGE15-16.md section 4 governs where this text and its later notes differ). History: Proposed (2026-10-06). Authorization rules settled in Stage 05 (2026-10-06, see Stage 05 note); workflow conditions in Stage 09; API serialization settled in Stage 06 (2026-10-07).
Decision:
- Field catalogue: core, vertical and custom fields register as field references (stable ID, owning module, entity type, type, label, permission, data classification). Workflow conditions, list filters, saved views, the API, exports and read views refer to fields only through these references, so a promotion or rename does not require rewriting every consumer by hand.
- Visibility: a field definition references one permission from a small platform- or vertical-defined set (for example clinical_record.view registered by the dental vertical, or a platform sensitivity tier). Tenants choose a permission; they never create one (PADR-007). No per-field permissions.
- One enforcement point applies that permission for every consumer: API serializers, exports, search, list filters (filtering on a field counts as reading it), workflow template rendering (Tasks and messages), read views, rollups and caches (cache keys include effective scope, PADR-020).
- Central log redaction covers free-text custom field values (PADR-020).
Problem/Context: Stage 04 Q7 and Q9. Hiding a field on one screen is not access control; promotion breaks consumers that refer to custom field IDs directly.
Alternatives: Visibility by role name (roles are tenant-composed and renamed); a list of users (changes constantly); a permission created with each field (tenant-defined permissions by another route — the Stage 00 misconception); checks per consumer (forgotten paths: filters, templates, caches).
Reason: One model for all fields; one enforcement point.
Trade-offs: The catalogue must be maintained; every consumer goes through it.
Risks: A new consumer that bypasses the catalogue; inference through filters and aggregates.
Operational Impact: Tests for each consumer path.
Security/Scalability Impact: Closes leak paths for sensitive fields.
Future Migration Path: Attribute-based rules (Stage 05) if needed.
Classification: Build in v1, minimal: core and custom fields, and the single visibility enforcement point (sensitive fields exist from day one; v1 list filters and conditions need the references). Vertical attributes register when a vertical module adds them. (Changed from the Stage 04 Q7 in-chat note "Design the seam now": the v1 enforcement point and list filters depend on it.)
Sources: Stage 04 Q7, Q9; PADR-007, PADR-020.
Stage 05 note (2026-10-06):
- Permission set in v1: a platform sensitivity permission (for sensitive fields such as complaints) and the health vertical's sensitive-data permission; clinical_record.view registered by the dental vertical. Tenants pick one per field; they never create one.
- A field the viewer cannot read is not offered as a filter; a direct API filter on it returns a stable "not permitted" error and is never silently dropped (a dropped filter returns a wider, wrongly labelled list).
- Saved views and dashboards shared by another user are evaluated with the viewer's permissions, not the creator's.
- A dashboard breakdown by a field the viewer cannot read is omitted with a note, not shown broken; viewers who hold the permission see small counts (including 1).
- Cache keys use the effective scope (permissions and Locations), so a result computed for a manager is never served to a receptionist (PADR-020).
- The enforcement point is one component consulted by every path (API, export, search, filters, views, dashboards, templates, AI retrieval), not one layer per path.
Stage 06 note (API serialization; mentor default): a field the caller cannot read is omitted from API responses, never returned as null (null would read as "no value") and never masked; the field-definitions endpoint and each resource's published schema tell the client which fields are `readable` and `writable` for it. Writing a field the caller cannot write → 403 `field_not_permitted`. Filtering on an unreadable field → 403 `filter_not_permitted`; sorting on one → the same. The change feed and webhooks carry no field values at all, so visibility is applied when the client fetches (PADR-043). A service client's visibility is that of its role assignment (PADR-044).
Stage 09 note (workflow conditions and templates): conditions use catalogue references and fail closed on archived or missing fields (run `blocked`, owner notified). Internal Task and notification templates are rendered with the recipient's field visibility; patient-facing templates may insert only platform-approved fields and never fields classified sensitive or health (CR-009); a publisher must be able to read every field a workflow references (PADR-051).
Stage 11 note (2026-10-11; Stage 11 Q1, 3/4; detailed in PADR-053): free-text search is a read of every field it matches against ("filtering on a field counts as reading it" applies to search). Search therefore runs only over fields the viewer can read, decided by this decision's single enforcement point, and search text is stored split by visibility tier (normal; platform sensitivity permission; health sensitive-data permission) so the query includes only the tiers the viewer holds. Snippets, highlights, ranking, result counts and autocomplete are computed only from readable tiers; autocomplete never suggests words from sensitive or health text and never from a term dictionary built over free text. The two recorded behaviours point opposite ways and are kept apart: a caller who NAMES an unreadable field in an API filter gets 403 `filter_not_permitted`; the free-text box names no field, so it silently searches readable tiers only (an error there would itself disclose that something matched).

### PADR-037 — External field mapping ownership and unmapped values

Status: ACCEPTED (2026-10-14, owner decision, Stage 16; the consolidated reading in claude/05e_CRM_DECISIONS_STAGE15-16.md section 4 governs where this text and its later notes differ). History: Proposed (2026-10-06). Adapter details in Stage 07 (done 2026-10-07, see Stage 07 note).
Decision:
- Vendor-defined meaning (status codes; Meta standard form fields such as name, phone, email) → platform-owned mapping in the adapter, per vendor (PADR-017 fixed rule).
- Tenant-defined content (Meta custom form questions and answers; website form fields; the clinic's own Unite VisitTypes) → tenant-owned mapping, configured by the tenant admin in slots the adapter provides and validates. This resolves the Stage 04 tension: Unite VisitType → tenant booking type is tenant-owned.
- Identity inputs (phone, email) always go through normalization and identity resolution (PADR-012, PADR-014, CR-025); they are never written straight onto a Contact.
- Unmapped values from tenant-owned mappings: the record is never blocked (the Inquiry is created at once with its attribution); the target field is left empty, never guessed, and options are never auto-created; the raw value is kept on the integration side with the record for later re-mapping; the mapping owner (tenant admin) is alerted and reports show an unmapped count. No needs_attention unless something operational depends on the value. Unknown platform-owned codes keep the PADR-027 handling (needs_attention, platform operations alerted).
- Import (PADR-032) follows the same ownership.
Problem/Context: The fixed rule "vendor status mappings are platform-owned per vendor" could not target tenant-managed values (Stage 04 Q3, Q11).
Alternatives: All mappings platform-owned (cannot target per-tenant lists); all tenant-owned (tenants redefine vendor meanings such as status codes, breaking metrics); auto-create options for unknown answers (a vendor's form changes tenant configuration; a meaning decision nobody made); reject leads with unmapped answers (lost leads).
Reason: Whoever owns the meaning owns the mapping; leads are never lost; raw values allow repair.
Trade-offs: Tenant admins maintain mappings; the unmapped list needs attention.
Risks: Mappings left stale after form changes; alert fatigue.
Operational Impact: Unmapped-value list per connection with a named owner.
Security/Scalability Impact: Raw values held under the same isolation and residency rules and erased with their record.
Future Migration Path: Suggested mappings.
Classification: Build in v1 (Meta lead forms and Unite are in v1 scope).
Sources: Stage 04 Q3, Q11; PADR-017, PADR-027, PADR-032.
Stage 06 note: website forms and other sources that post leads through the public API follow the same rules: the API accepts a lead with a `source_payload` of unmapped answers, creates the Contact and Inquiry through identity resolution, never auto-creates options, and requires an Idempotency-Key plus the source's own submission ID where it has one (PADR-013 Stage 06).
Stage 07 note (adapter details; R-013; mentor default):
- Meta lead forms: a lead's answers arrive as `field_data` entries `{ name, values[] }`, where `name` is the question's field ID (customizable at form creation). Mapping slots are keyed by (connection, form_id, field name), never by question label. Standard fields (full_name, phone_number, email and similar) use the platform-owned mapping into identity resolution. A new form or a new question appears in the tenant admin's mapping screen as unmapped; its leads are still created at once (rule above). A store-locator answer (store number) can map to a Location through a tenant-owned slot.
- Attribution from Meta (`ad_id`, `adgroup_id`, `form_id`, campaign fetched from the ad, organic flag) is core first-touch attribution on the Inquiry, never a mapped field (PADR-017 Tracking Asset example).
- Consent evidence: a custom disclaimer checkbox on the lead form is read from `custom_disclaimer_responses` and, if the tenant maps it as WhatsApp opt-in evidence, recorded as a consent record with its source (R-012, R-013); otherwise no consent is assumed.
- Unite VisitTypes: tenant-owned slots per connection; an unmapped VisitType leaves the booking type empty (PADR-027 Stage 07 note). Whether VisitTypes have stable IDs is Q-015 item 10; until known, slots key on the raw value per connection.

### PADR-038 — Tenant parameters that affect metrics

Status: ACCEPTED (2026-10-08, owner decision "Yes" to the Stage 10 recommendations). History: Proposed (2026-10-06). Values in Stages 10 and 13.
Decision:
- Bounds are platform-defined; the vertical template supplies the default and the range (for example the inactivity rule N for Inquiries lost by inactivity, PADR-014).
- Every decision made by a parameter stores its reason (platform-reserved, for example "inactivity") plus the rule version and value.
- Changes apply going forward. A change that would close or reopen records in bulk shows a preview first ("this will close 1,240 open Inquiries now"); the admin chooses to apply the new value only going forward or to close the backlog. Any bulk close is throttled (PADR-022) and fires no customer-facing automations.
- Rebuilds read stored outcomes and versions and never re-derive them with the current parameter (PADR-034).
- Dashboards show the parameter version per period and cohort maturity (the share of a cohort still open).
- Parameters that control access (PADR-033) follow a different rule: the current value applies at access time; changes are audited.
Problem/Context: Stage 04 Q10.
Alternatives: Unbounded tenant values (N = 0 closes every inactive Inquiry and fires every "on lost" automation; a huge N means nothing is ever lost); re-deriving history with the current value (every rebuild rewrites the past); hidden parameter changes (managers compare months measured under different rules).
Reason: Comparable, explainable metrics.
Trade-offs: Version storage; preview tooling.
Risks: Lowering a parameter triggers mass changes; immature cohorts misread as drops.
Operational Impact: Parameter change audit; preview before saving.
Security/Scalability Impact: Bulk effects throttled.
Future Migration Path: Other metric parameters reuse the pattern.
Classification: Build in v1 for the inactivity rule.
Sources: Stage 04 Q10; PADR-014, PADR-017, PADR-034.
Stage 06 note: a bulk close from a parameter change writes change-feed entries (origin `parameter_change`) so outside systems see the closed Inquiries, but fires no customer-facing automations or business webhooks beyond the state-change entries (PADR-043).
Stage 10 note: dashboards show the inactivity-rule version per period and cohort maturity (PADR-052); Inquiries closed by the rule report reason inactivity with its version, and those closed by a workflow report reason automation with the workflow ID and version. RECOMMENDED FOR ACCEPTANCE (owner decision, 10).

---

## Proposed Decisions (Stage 05 — 2026-10-06)

Note: Stage 05 ran in middle mode. Items marked "mentor default" were decided by the mentor using industry practice and Project Knowledge and accepted by the owner, not tested.

### PADR-039 — Authentication and sessions

Status: ACCEPTED (2026-10-14, owner decision, Stage 16; the consolidated reading in claude/05e_CRM_DECISIONS_STAGE15-16.md section 4 governs where this text and its later notes differ). History: Proposed (2026-10-06). Approved as part of the Stage 05 changes, with the owner caveat that the identity provider PRODUCT stays provisional until Stage 13 (Q-037).
Decision:
- Identity provider: a managed identity service hosted in the same UAE cloud region as the platform's data where available, connected only through standard OpenID Connect so it can be replaced. Product chosen with the cloud provider in Stage 13 (for example Amazon Cognito in the AWS UAE region if AWS is chosen; a self-hosted open-source provider such as Keycloak in the UAE is the fallback) (R-010). The identity provider answers only "who is this person": it holds staff identities and authenticators, never patient data, never tenant Memberships, roles or permissions.
- MFA: required for every staff user on health-vertical tenants (CHANGE to CR-010, which required it for admins and clinical roles only). Phishing-resistant passkeys offered and preferred; authenticator app as fallback; SMS not used as the primary factor. (Mentor default.)
- Sessions: server-side sessions referenced by a secure, HttpOnly, SameSite cookie; overall reauthentication at most 24 hours and inactivity at most 1 hour, following NIST SP 800-63B-4 AAL2 (R-009). (Mentor default.)
- Shared front-desk computers: no shared accounts. Individual accounts; MFA once per shift on the device; screen lock after 1–2 minutes idle (a platform-bounded device setting); a one-tap "lock and switch user" that is faster than using someone else's session; unlock with a device-bound step (PIN or passkey) plus the still-valid session; each person's session ends at shift end. Badge or proximity tap: Design the seam now. (Stage 05 front-desk question.)
- Authorization data is never carried in tokens: Memberships, roles and permissions are read from the CRM on every request (PADR-019), so a removal takes effect at the user's next request (CR-012).
- Revocation at use: background jobs started by a user re-check the Membership and permission before delivering or committing a result; links sent by email or notification point into the app, which checks Membership and permission before issuing a short-lived signed URL; an undeliverable result containing patient data is deleted. Whatever is already displayed on a screen cannot be taken back; that is why export and other bulk actions are separate permissions.
- Tenant switching: one app domain with an in-app tenant switcher in v1; switching re-checks the target Membership and binds the session to the new tenant (Q-027). Per-tenant subdomains and custom domains: Design the seam now. (Mentor default.)
- Login protection: rate limiting per account and per source, lockout protection, login and MFA events in the CRM audit log as well as the identity provider's log (CR-013).
- Integration and API credentials never belong to a person (PADR-041).
Problem/Context: Shared front-desk computers, agency staff across tenants, health data, prompt revocation (CR-010 to CR-013).
Alternatives: Build authentication in-house (highest risk, no benefit); a managed identity provider outside the UAE (acceptable legally only if staff data may leave the UAE — unresolved, and harder to defend); roles as token claims (stale until the token expires — Stage 00 gap); shared front-desk accounts (strongest case: speed and avoiding unsafe workarounds — rejected because the audit names an account, not a person, and MFA becomes meaningless); full MFA after every short timeout (staff would leave sessions open, the workaround it was meant to prevent).
Reason: Individual accountability with low friction; revocation that does not depend on token lifetimes; a replaceable provider.
Trade-offs: Every request reads Membership (cacheable only per request); device-bound unlock to implement.
Risks: The window before the screen locks (someone uses an open session — the audit shows the wrong person); identity emails sent through a non-UAE path (R-010).
Operational Impact: Front-desk device setup; identity provider operations; MFA recovery process for staff.
Security/Scalability Impact: Smaller blast radius; no stale authorization in tokens.
Future Migration Path: SSO for larger tenants; badge tap at front desks; per-tenant subdomains.
Classification: Build in v1 (all of the above except the seams named).
Sources: Stage 05 front-desk question, Q2, Q5 (explained); R-009; R-010; PADR-010, PADR-019.
Launch Scope note (owner decision 2026-10-07): SSO, per-tenant subdomains and custom domains are Build for launch; subdomains and custom domains remain selectors only (PADR-019).
Stage 06 note: the CRM's own web client calls the public API with the session cookie; state-changing requests also require CSRF protection (SameSite cookie plus an anti-CSRF token). File downloads: `GET /files/{id}/download` checks Membership and permission at use and answers 302 to a short-lived signed URL; signed URLs never appear in list responses, the change feed or webhooks (PADR-013 Stage 06). Service clients authenticate differently (PADR-044).
Stage 08 note: every work kind that acts on a user's behalf carries the requesting Membership ID; the worker re-checks Membership and permission inside the tenant transaction before delivering or committing the result (PADR-049). Work items never carry a user's session or token.

### PADR-040 — Authorization model details

Status: ACCEPTED (2026-10-14, owner decision, Stage 16; the consolidated reading in claude/05e_CRM_DECISIONS_STAGE15-16.md section 4 governs where this text and its later notes differ). History: Proposed (2026-10-06). Approved as part of the Stage 05 changes.
Decision:
- Permissions and scope types are defined in platform and vertical code and registered in a permission catalogue. Tenants compose roles from them and assign roles; they never create permissions, scope types or per-field permissions.
- Role assignment = Membership + Role + scope (for example "Receptionist at Location A"). The Location scope sits on the assignment, not inside the role, so roles do not multiply per Location. Vertical role templates are copied into the tenant at provisioning (PADR-021).
- Non-CRUD permissions are first-class and enforced on every path: export, revenue.view (Deal values, dashboards, API, list totals), clinical_record.view, bulk actions, retention_hold.view (PADR-042). A role "without revenue" is simply a role without revenue.view; it is safe only because revenue.view is enforced everywhere.
- Escalation is blocked through every route: a user can grant, add to a role, create a role containing, or assign a role containing only permissions and scopes they themselves hold. This applies to editing a role the user already holds, creating a new role and assigning it to themselves, and assigning to a colleague who grants it back. Denied attempts are audited and notified to the tenant's other admins. Legitimate grants of sensitive permissions are made by someone who holds them and are audited.
- One enforcement point (Identity & Access policy component) is consulted by every consumer: API, screens, export, search, list filters, saved views, dashboards and rollups, caches, message and task templates, and AI retrieval. Field visibility (PADR-036) is part of it.
- Shared saved views and dashboards are evaluated with the viewer's permissions. A forbidden filter is an error, never silently dropped.
- Relationship parties (Deal Parties, group attendees, spouses, household members) gain no access to each other's records in v1; guardian and representative access are seams (PADR-028, Q-034).
- Background automations act within platform rules and the workflow's defined actions, never with an operator's rights (Stage 09 details).
Problem/Context: Stage 05 Q1 (authorization flag), Q3 (field visibility leaks); PADR-007.
Alternatives: Tenant-defined permissions (the recurring misconception: permissions nobody in the platform understands, unenforceable on new paths); role per Location (role explosion); checks per screen (forgotten paths); creator-permission saved views (a shared view becomes a leak).
Reason: A fixed vocabulary of permissions the platform can enforce everywhere, flexible composition for tenants.
Trade-offs: New permissions need a platform release; the enforcement point must be called by every new consumer.
Risks: A new consumer that bypasses the enforcement point; escalation through an unanticipated route.
Operational Impact: Permission catalogue versioning; audit review of grants.
Security/Scalability Impact: Escalation-proof role management; consistent enforcement.
Future Migration Path: Attribute-based rules if a vertical needs them; location groups as a scope type.
Classification: Build in v1.
Sources: Stage 05 Q1, Q3; PADR-007, PADR-036.
Stage 06 note: the escalation rule covers service clients: an admin can give a service client (or approve a third-party app with) only permissions and scopes the admin holds; service clients can never manage roles, service clients or webhook subscriptions unless explicitly granted the platform permission for it, and never grant beyond their own (PADR-044).
Stage 07 note: connecting or disconnecting a vendor account (Unite credentials, Meta Page, WhatsApp number) and editing tenant-owned mappings require platform permissions (for example integrations.manage, mappings.manage) held by the tenant admin role template; the permission to approve WhatsApp templates sent as marketing sits with roles that already hold marketing permissions.
Stage 09 note: workflow permissions are platform permissions (`workflows.view`, `workflows.manage`, `workflows.publish`, `workflows.publish_chained`); the escalation rule applies at every publish — the publisher must hold the permissions the workflow's actions need and be able to read every field it references. Runs act as the tenant's automation actor limited to the workflow's declared actions, never with the publisher's session or an operator's rights (PADR-051).

### PADR-041 — Encryption, keys and secrets

Status: ACCEPTED (2026-10-14, owner decision, Stage 16; the consolidated reading in claude/05e_CRM_DECISIONS_STAGE15-16.md section 4 governs where this text and its later notes differ). History: Proposed (2026-10-06). Approved as part of the Stage 05 changes (mentor default; Stage 05 Q5 explained by the mentor). Products chosen in Stage 13.
Decision:
- In transit: TLS for every connection (browser, API, database, internal services, vendors).
- At rest: database, backups, files and logs encrypted by the cloud provider with keys held in a key-management service in the same UAE region.
- Key use: only the services that need a key may use it (for example the database service); staff do not have key-use rights by default; every key use is logged; key deletion rights are tightly limited, because destroying a key makes its data unreadable (the crypto-shredding effect, PADR-029).
- Backups are encrypted with keys controlled separately from production credentials, so one stolen production credential cannot read backups (PADR-011).
- Secrets (database passwords, vendor credentials, signing keys) live in a managed secret store in the UAE region, never in code, configuration files or logs.
- Integration credentials (Unite app keys and tokens, WhatsApp provider keys) are stored per connection, encrypted, readable only inside the tenant's transaction by the adapter (PADR-019), and belong to the tenant's connection, never to a person. API tokens for tenant integrations belong to a service client of the tenant, not to a staff member.
- Webhook signatures are verified on every inbound webhook (details Stage 07/08).
Problem/Context: Residency is about where data is; key control is about who can read it (Stage 05 Q5).
Alternatives: Keys outside the UAE (weaker control over who can decrypt); application-level encryption of every field (high complexity, breaks search and filters — not needed until measurements justify); credentials in configuration files (leak through repositories and logs).
Reason: Residency and access control both satisfied with managed, auditable services.
Trade-offs: Dependence on the cloud provider's key and secret services.
Risks: Over-broad key-use rights; secrets copied into logs.
Operational Impact: Key rotation; secret rotation for vendor credentials; review of key-use logs.
Security/Scalability Impact: Compromise of one credential does not expose backups or other tenants' integrations.
Future Migration Path: Customer-managed keys for premium tenants; crypto-shredding if triggered (PADR-029).
Classification: Build in v1.
Sources: Stage 05 Q5 (explained); PADR-011, PADR-024, PADR-029.
Stage 06 note: outbound webhook signing keys (Ed25519 private keys, and HMAC secrets where a receiver needs them) are per subscription, kept in the secret store, shown to the tenant once at creation (HMAC) or published as a public key (Ed25519), and rotated with an overlap during which both signatures are sent (PADR-043). Service-client secrets are stored only as hashes; clients authenticating with signed assertions register a public key instead (PADR-044).
Stage 07 note (inbound verification and vendor credentials; mentor default): inbound Meta and WhatsApp Cloud API webhooks are verified with HMAC-SHA256 over the exact raw body using the platform app's secret (`X-Hub-Signature-256`), compared in constant time, before anything is parsed or stored; the endpoint verification token is a separate secret; a provider in between uses that provider's documented signature scheme. The platform's Meta app secret is a platform secret (one per deployment), not a tenant credential; tenant credentials are the per-connection Page and WhatsApp tokens and Unite app keys. Unite's app_id and app_key travel in the authorize URL (R-001), so request URLs to Unite are never logged with parameters. Credential rotation per connection is a tenant-admin action through the vendor's flow; a rotation that fails marks the connection unhealthy (PADR-020).

### PADR-042 — Retention and erasure roles

Status: ACCEPTED (2026-10-14, owner decision, Stage 16; the consolidated reading in claude/05e_CRM_DECISIONS_STAGE15-16.md section 4 governs where this text and its later notes differ). History: Proposed (2026-10-06). Approved as part of the Stage 05 changes. Legal basis open and architecture-impacting (Q-025, Q-029).
Decision:
- Who decides: the tenant (the health facility, which holds the retention duty) decides whether an erasure request is fulfilled or the record goes under a retention hold, through a person holding a platform-defined permission (for example retention.manage), with its own legal advice. The platform does not decide the facility's legal position.
- What the platform enforces: the mechanism. A hold cannot be lifted without that permission, a recorded reason and an audit entry; the hold end is re-evaluated from the last procedure (PADR-029); held records are excluded from marketing, automations, normal lists and search.
- Who sees held records: holders of retention_hold.view, a platform-defined permission the tenant assigns to a records role, used for legal and medical-records requests; every view is audited; platform operators never hold it.
- What stops at once, even under a hold: marketing, automations and any processing not needed for the legal duty.
- What is always kept, even after erasure: the record of the person's objection or marketing withdrawal (minimal, non-clinical), so that imports, merges and campaigns never contact them again (PADR-032 Stage 05 note).
- The reply to the person comes from the clinic, not an automation: what was stopped or deleted, what is kept and why, and that the hold is reviewed.
Problem/Context: Stage 05 Q6; R-006 (25-year retention, reported by secondary sources; not legal advice); erasure requests (CR-036, CR-037).
Alternatives: Platform-defined retention that tenants cannot change (the platform does not know each facility's legal position — the Stage 05 Q6 misconception); delete on request regardless of retention (may breach the facility's duty); delete the objection record too (the person can be re-contacted after a re-import).
Reason: The duty and the decision stay with the facility; the platform makes the decision enforceable and auditable.
Trade-offs: Facilities must name a responsible role.
Risks: Holds left indefinitely; inconsistent decisions between Locations.
Operational Impact: Retention role setup at provisioning; periodic hold review.
Security/Scalability Impact: Held records visible only to a permission-gated role.
Future Migration Path: Automated hold review reminders; legal-basis rules per vertical once Q-025 and Q-029 are answered.
Classification: Build in v1 (permissions, hold mechanism, objection record).
Sources: Stage 05 Q6; PADR-029; R-006.
Stage 06 note: erasure and hold decisions are actions in the API (`POST /contacts/{id}/erasure-requests`, decided by a holder of retention.manage); a held record is 404 to callers without retention_hold.view and appears in the change feed as `removed_from_scope` for clients that lose sight of it (PADR-029 Stage 06, PADR-043). Service clients never hold retention_hold.view or retention.manage by default.

---

## Proposed Decisions (Stage 06 — 2026-10-07)

Note: Stage 06 ran in deep mode under the owner's standing instruction of 2026-10-07: the mentor gives the recommended industry-standard answer for every design choice and records it; own-words questions tested the core concepts. Items marked "mentor default" were not tested.

### PADR-043 — Change feed and outbound webhooks

Status: ACCEPTED (2026-10-08, owner decision: "yes" to all recommended decisions, Stage 10 owner decisions). History: Proposed (2026-10-07). RECOMMENDED FOR ACCEPTANCE (owner decision, 10). Delivery mechanics (queues, retries, backoff, endpoint health) in Stage 08. Stage 08 (2026-10-07): delivery mechanics decided in PADR-050; sequencer claim mechanics in PADR-049.
Decision:
- Change feed (`GET /v1/changes?cursor=…`), one per tenant, readable by any client holding the feed permission:
  - Every write that changes API-visible state appends a change entry in the same transaction as the change, with no position yet. This includes restores, migrations, imports and parameter-driven bulk changes, each marked with `origin` (`user`, `integration`, `automation`, `sync`, `restore`, `migration`, `import`, `parameter_change`).
  - A per-tenant sequencer assigns increasing positions only to committed entries, in the order it finds them; the feed returns only positioned entries. A slow transaction therefore receives its position after it commits and can never land behind a reader's cursor (Stage 06 Q4). Discovery of unsequenced work runs under crm_dispatcher (PADR-019); claim mechanics in Stage 08. Feed latency is a few seconds.
  - Entries are thin: `position`, `resource_type`, `id`, `change_type`, `version`, `occurred_at`, `origin`, and for merges `merged_into`. No field values and no personal data. Clients fetch current state with GET, where authorization and field visibility apply at read time (PADR-036).
  - Change types: `created`, `updated`, `merged`, `erased`, `restored`, `removed_from_scope`. `erased` asks the client to delete its copy; `removed_from_scope` tells a client it can no longer see a record (for example a retention hold or a scope change).
  - Entries the client cannot see are skipped for that client (scope applied when the feed is read, by the enforcement point).
  - Cursors are opaque. Entries are kept for a retention window (mentor default 30 days; value in Stage 13, Q-039); an expired cursor returns 410 `cursor_expired` and the client must run a full resync through the list endpoints.
- Outbound webhooks:
  - Tenants (through the UI or a client with the subscription permission) register endpoints and subscribe to change types per resource type. Endpoints must use HTTPS.
  - Signing follows the Standard Webhooks specification: headers `webhook-id`, `webhook-timestamp`, `webhook-signature`; the signature covers the id, the timestamp and the exact body. Ed25519 is the default (receivers hold only a public key); HMAC-SHA256 is offered for receivers that cannot verify Ed25519. Rotation sends both old and new signatures during an overlap (R-011, PADR-041).
  - Receivers are told to use `webhook-id` as an idempotency key and to reject timestamps outside a tolerance window (mentor default 5 minutes).
  - Payloads are thin, the same shape as feed entries plus `tenant`-free metadata (the receiver knows its subscription); never personal data, never signed file URLs (PADR-020 Stage 06).
  - Webhooks are a nudge; the feed is the source of truth. A receiver that missed deliveries catches up from the feed. Delivery is at-least-once (Stage 08).
  - Delivery runs inside the tenant's context, paused with the tenant's pause primitive (maintenance, suspension) and per endpoint when it keeps failing (Stage 08 sets thresholds; the tenant admin is notified).
- Domain events for automations (PADR-016) are internal and separate from the public feed: restores, migrations and imports write feed entries but emit no business events and trigger no automations (PADR-021, PADR-025 Stage 06 notes).
Problem/Context: Integrations must stay in sync without re-reading everything; Unite's lack of a modified-since filter shows the cost (R-001). Timestamp polling (`updated_since`) silently misses records whose transaction committed after the reader moved its mark (Stage 06 Q4). The Launch Scope Decision makes webhooks and the change feed Build for launch.
Alternatives: `updated_since` timestamp polling (misses late-committing transactions; clock skew; equal timestamps) — rejected; a database sequence assigned at write time (assigned before commit, so it has the same gap) — rejected; timestamp polling with an overlap window (narrows but never closes the gap; duplicates to handle) — rejected as the contract, though partners may still overlap defensively; logical replication / CDC streams to customers (exposes storage format, crosses the module boundary, hard to authorize per client) — rejected; full-payload webhooks (leak personal data to any receiver, carry stale data on retries, cannot apply field visibility at delivery, and cannot be shrunk later) — rejected; webhooks only, no feed (a missed or failed delivery is lost forever) — rejected.
Reason: Commit-ordered positions make "nothing missed" a property of the design rather than of client behaviour; thin entries keep authorization and erasure in one place; restores and migrations stay visible to partners.
Trade-offs: A sequencer job and a change-entry table to run; partners make a GET per change (higher call volume, covered by rate limits and batch reads `GET /contacts?ids=…`); a few seconds of feed latency.
Risks: Sequencer stalls (feed stops advancing — absence-of-success alert); change-entry volume during migrations (batched, throttled); receivers ignoring signature checks (documented, sandbox tests).
Operational Impact: Feed lag metric per tenant (oldest unsequenced entry age); webhook endpoint health per subscription with the tenant admin as owner.
Security/Scalability Impact: No personal data in feed or webhooks; per-tenant feeds keep the tenant boundary; change entries are tenant rows under the standard RLS policy.
Future Migration Path: Streaming delivery (server-sent events or a managed event bus per tenant) on the same entries if partners need lower latency (Not needed until measurements justify).
Classification: Build for launch (feed, sequencer, thin webhooks, signing, rotation). Delivery mechanics: Stage 08.
Sources: Stage 06 Q4, Q5; R-011 (Standard Webhooks specification); PADR-019, PADR-021, PADR-034.
Stage 07 note: adapter writes appear in the feed like any other write: Booking changes found by Unite polling with origin `sync`; Contacts and Inquiries created from Meta leads and website forms, and inbound WhatsApp messages, with origin `integration`. An appointment that goes `missing_in_external` changes only its external reference's `sync_state`, which is an `updated` entry; no `erased` or cancellation is implied (PADR-046). The Meta webhook pattern (thin notification, fetch with your own credentials, retries and dedupe, R-013) is the same pattern this decision chose for our own outbound webhooks.
Stage 08 note: the sequencer is a work kind in PADR-049 with ordering key = the tenant's feed, so at most one sequencer runs per tenant at a time (positions stay serial); it keeps running while the tenant is paused or suspended; its absence-of-success alert fires when the oldest unsequenced entry is older than a threshold (mentor default 60 seconds). Outbound webhook delivery mechanics: PADR-050. A webhook delivery carries the change entry's `version`, so receivers discard deliveries older than what they already hold (deliveries are not ordered).

### PADR-044 — API clients, authentication, scopes and rate limits

Status: ACCEPTED (2026-10-08, owner decision: "yes" to all recommended decisions, Stage 10 owner decisions). History: Proposed (2026-10-07). RECOMMENDED FOR ACCEPTANCE (owner decision, 10). Mentor default throughout (under the owner's 2026-10-07 instruction); not tested in a question except the tenant-from-token rule (Stage 06 Q5 context).
Decision:
- Kinds of API caller:
  - The CRM's own web and mobile clients: the user's session (PADR-039), CSRF protection, the user's Membership and role assignments.
  - Service clients: a tenant-owned non-human identity created by a tenant admin for one integration (website form, call-centre system, BI tool), with a name, an owner (a person accountable, not the credential holder), a declared purpose, and a Role Assignment composed from platform permissions plus scope (PADR-040) — the same primitive as for people (PADR-017 check 1). Credentials never belong to a person (PADR-041).
  - Third-party apps (integration platforms of the Zapier or Make kind, partner products): OAuth 2.0 authorization code flow with PKCE; a tenant admin approves the app's requested permissions on a consent screen; approval creates a tenant-owned grant (a service client linked to the app) whose permissions are at most the approving admin's own (PADR-040 Stage 06). Removing the admin later does not break the grant; the tenant can revoke it at any time.
  - No personal API tokens for staff (removing a person must never break an integration, CR-062).
- Tokens: OAuth 2.0 client credentials grant for service clients (client authentication by signed assertion with a registered public key preferred, or a client secret stored only as a hash); short-lived access tokens (mentor default 15 minutes) bound to exactly one tenant and one client; tokens carry identity only (client, tenant, grant), never permissions, which are read from the CRM on every request (PADR-010 Stage 06); requested scopes can narrow a token's permissions but never widen them. Credentials travel only in the `Authorization` header; credentials in URLs or query strings are rejected with 400 and the request is logged without them (R-001 lesson).
- Revocation: disabling a service client, revoking a third-party grant or suspending the tenant takes effect at the next request (per-request check, PADR-019 Stage 06).
- Permissions as scopes: OAuth scope names are platform permission names (for example `contacts.read`, `bookings.write`, `changes.read`, `webhooks.manage`); there are no API-only permissions and no tenant-defined scopes. Sensitive permissions (revenue.view, clinical_record.view, export, retention_hold.view, retention.manage) are never granted to third-party apps by default and show a warning on the consent screen.
- Rate limits: per tenant and per client (PADR-022 Stage 06); usage visible to the tenant admin per client.
- Audit: every API request is attributed to the client (and the approving admin for third-party grants) in the audit log; patient-record views through the API are audited like screen views (CR-013).
- Environments: a sandbox tenant with synthetic data per partner; production credentials never work against the sandbox and vice versa.
Problem/Context: Public-grade API from launch (owner decision 2026-10-07); integration-friendly requirement (02: Zapier-like platforms, custom APIs, webhook systems); Stage 05 rules (no person-owned credentials, scopes as platform permissions).
Alternatives: Static API keys (long-lived, often leaked, no standard rotation — acceptable only as a client secret used to obtain short-lived tokens); personal access tokens (break when the person leaves; blur audit); permissions inside JWT claims (stale until expiry — the Stage 00 / Stage 05 lesson); tenant chosen by a header (client-supplied; PADR-019 rejected it); API-specific permission vocabulary (two models to keep in sync; leaks on new paths).
Reason: One authorization model for people and machines; standard OAuth flows that integration platforms already support; prompt revocation.
Trade-offs: OAuth server and consent screen to build or operate (the identity provider may host the authorization server; decided with Q-037 in Stage 13); token refresh traffic.
Risks: Over-broad grants accepted by admins without reading (consent screen warnings, periodic grant review); leaked client secrets (short tokens limit damage; signed assertions preferred).
Operational Impact: Client and grant management UI; key rotation; grant review reminders.
Security/Scalability Impact: Tenant-bound tokens; no standing broad keys; per-client limits isolate noisy integrations.
Future Migration Path: Mutual TLS or sender-constrained tokens for high-risk partners; a public app marketplace.
Classification: Build for launch (service clients, client credentials, third-party authorization with PKCE, scopes as permissions, rate limits, audit, sandbox).
Sources: Stage 06; R-011 (OAuth 2.0, RFC 6749; PKCE, RFC 7636 — established standards, not re-fetched in Stage 06); PADR-010, PADR-019, PADR-040, PADR-041.
Stage 07 note: Q-040 (which third-party platforms at launch) was not answered in Stage 07; the generic design above does not depend on it, but listing and testing on named platforms does (carried to Stage 16). A browser-embedded website form never holds a service-client secret; it uses the hosted form endpoint (PADR-045).

---

## Proposed Decisions (Stage 07 — 2026-10-07)

Note: Stage 07 ran in deep mode under the owner's standing instruction of 2026-10-07. Own-words questions Q1–Q5 (each 3/4) tested the core of each decision; items marked "mentor default" were set by the mentor and not tested. Values (windows, intervals, grace periods, thresholds) are confirmed in Stage 13 (Q-039).

### PADR-045 — Inbound routing and inbox

Status: ACCEPTED (2026-10-08, owner decision: "yes" to all recommended decisions, Stage 10 owner decisions). History: Proposed (2026-10-07). RECOMMENDED FOR ACCEPTANCE (owner decision, 10). Core tested in Stage 07 Q4 (3/4); details mentor default.
Decision:
- One endpoint per vendor app for all tenants (Meta lead ads, WhatsApp Cloud API, and any provider in between). Processing order for every inbound notification:
  1. Verify the vendor signature over the exact raw bytes before parsing (Meta and Cloud API: HMAC-SHA256 with the app secret in `X-Hub-Signature-256`, constant-time compare; R-013, PADR-041). Invalid → 401 and logged without payload; never stored.
  2. Resolve the route: the external account identifier in the payload (Meta `page_id`, WhatsApp `phone_number_id`) → connection and tenant through the global routing table.
  3. Store the notification in that tenant's inbox, inside a tenant transaction (tenant-owned table, standard RLS policy), with the vendor's event identifiers.
  4. Answer 200 quickly. Everything else (fetching the lead, identity resolution, creating records, replying) happens asynchronously from the inbox, discovered by crm_dispatcher and processed per tenant (PADR-019).
- Global routing table (platform data, not tenant data): (system, external account ID) → connection ID, tenant ID, status. A GLOBAL unique constraint on active entries makes "one Page or number routed to two tenants" impossible (the one recorded exception to per-tenant uniqueness, PADR-003 Stage 07 note). Entries are written only when a tenant admin connects the account through the vendor's authorization flow, which proves the admin controls it; a second tenant's attempt is refused at connect time with a clear message. Read by a narrow inbound-router role (identifiers only).
- Unroutable notifications (no active route): accepted with 200 (a non-200 makes the vendor retry for up to 36 hours), parked by the platform with identifiers only (no personal data is in the notification), and platform operations is alerted. If the cause is a tenant that left, the platform unsubscribes its app from that Page or number (PADR-031). Parked items have an age alert.
- Deduplication: vendors retry and batch (R-013), so the same event arrives more than once. Source IDs (Meta `leadgen_id`, WhatsApp message ID, form submission ID) are stored as External References with a per-tenant unique constraint (PADR-013 Stage 06); a duplicate is acknowledged and ignored.
- Recovery of lost notifications: a reconciliation sweep per connection reads the vendor's own list (Meta: bulk read per form with a `time_created` filter) hourly over the last 48 hours (longer than Meta's 36-hour retry period) and enters anything missing into the inbox. WhatsApp inbound messages have no list API to sweep; their protection is fast acknowledgement, the inbox, and an absence-of-traffic alert per number.
- Paused or suspended tenants: notifications are still accepted and stored (never rejected); processing waits for the pause to end and suspended-tenant messages trigger no automations (PADR-031).
- Website forms: a tenant's server posts through the public API with a service client, an Idempotency-Key and its submission ID (PADR-013 Stage 06). A form embedded in a browser never holds a service-client secret; it posts to the platform's hosted form endpoint, which accepts only submissions for a form the tenant registered (publishable form key), checks the allowed origin, applies per-form and per-source rate limits and a bot check, and writes into the same inbox.
- Outputs: records are created through the owning modules' interfaces (Relationships for identity resolution, Pipeline for the Inquiry, Messaging for the Conversation), with change-feed entries of origin `integration` (PADR-043).
Problem/Context: Stage 07 Q4. The vendor signature proves who sent a notification, not which tenant it belongs to; webhooks arrive with no tenant context (PADR-019); Meta drops notifications after 36 hours of failures and cannot replay them.
Alternatives: Per-tenant endpoint URLs with the tenant in the path (a URL is a client-supplied selector, PADR-019; Meta configures one callback per app, not per Page); look up the tenant by searching tenant data for the Page ID (a cross-tenant read of tenant tables); process synchronously before answering (slow responses cause vendor retries and duplicates; a crash loses the event); reject unroutable notifications (36 hours of retries, then loss); handle two-tenant routes at delivery time (leads already arriving; a guess either way leaks or loses data).
Reason: One place decides the tenant, from a table whose uniqueness makes ambiguity impossible; nothing is lost while the CRM or the tenant is unavailable; duplicates are harmless.
Trade-offs: A platform-level table with a global constraint; a parking area and sweep jobs to operate.
Risks: Routing entries left behind after a tenant leaves (offboarding step, PADR-031); a sweep that misses forms the tenant created later (sweep lists the Page's forms each run).
Operational Impact: Parked-item age alert (platform operations); inbox processing lag per tenant; absence-of-traffic alert per WhatsApp number; sweep results logged (items recovered = webhook losses).
Security/Scalability Impact: Signature before storage; identifiers-only parking; tenant data always under RLS; the router role cannot read tenant tables.
Future Migration Path: More vendors reuse the same pipeline; a managed ingestion gateway if inbound volume requires it (Not needed until measurements justify).
Classification: Build for launch (all of the above, including the hosted form endpoint).
Sources: Stage 07 Q4; R-013; PADR-003, PADR-013, PADR-019, PADR-031, PADR-043.
Stage 08 note: inbox processing items are PADR-049 work items (pool b, P1), keyed for dedupe by the vendor event ID; the Meta reconciliation sweep is a P2 item per connection; parked notifications are platform rows, not tenant work items.

### PADR-046 — Unite adapter: change detection and reconciliation

Status: ACCEPTED (2026-10-08, owner decision: "yes" to all recommended decisions, Stage 10 owner decisions). History: with the Stage 09 recorded change (grace hold applies to every automation trigger on a sync-origin cancellation). Proposed (2026-10-07). RECOMMENDED FOR ACCEPTANCE (owner decision, 10). Core tested in Stage 07 Q1 and Q3 (3/4 each); details mentor default. Closes the critical gap "Unite change detection" at critical level (06).
Decision:
- Snapshot diffing: Unite offers only `getallappointments(clinic_id, from_date, to_date)` filtered by appointment date, with no webhooks and no modified-since filter (R-001). Each poll is a snapshot of one date window at one Location; changes are found by comparing it with the stored fingerprint (hash of the Unite-owned fields: time, doctor, status code, patient PIN, VisitType) per appointment ID.
- Only complete snapshots are diffed: a fetch that errors, times out, pages incompletely or fails response-shape validation leaves the window "unknown" and is retried; it is never read as "everything was deleted".
- Windows per Location (mentor default; values in Stage 13): near today to +14 days every 5 minutes; recent past −7 days to today every 30 minutes (attendance codes); far future +15 to +180 days every 60 minutes; nightly sweep −30 to +365 days. Start times are spread across Locations (jitter); external writes run ahead of polls (PADR-022 Stage 07 note).
- Absence (Stage 07 Q1): an appointment that disappears from a complete snapshot gets sync state `missing_in_external`; its booking and attendee statuses are unchanged. Absence is confirmed only by the next complete snapshot AND a confirmation sweep over the wide window at that Location (no get-by-ID endpoint exists). If it reappears elsewhere (rescheduled outside the window), it is an ordinary change. If it is still missing, it becomes a needs_attention item for the clinic; the CRM never infers a cancellation or invents a cancellation reason. Reminders for a missing booking are held while a staff task, due before the reminder time, resolves it. No patient message is sent because of an absence.
- Mass-absence guard: if more than a threshold share of a window's appointments vanish in one snapshot (mentor default 20 % and at least 5 appointments), the snapshot is treated as suspect: not diffed, retried, platform operations alerted (a vendor fault, not cancellations).
- Rebook linking (Stage 07 Q3): a front-desk "reschedule" done in Unite as cancel + create appears as appointment A → CVI and a new appointment B, possibly in different snapshots. Strong rebook match (all required): same connection and patient PIN; B created within 30 minutes of A's cancellation being detected; same Location; the Contact has exactly one open Inquiry and it is the one linked to A. Then B's attendee is linked to that Inquiry (method auto-matched) and A's attendee cancellation reason is set to rebooked (auto, audited). Anything weaker → staff "possible rebooking" queue. Invoices for B count as unattributed until it is linked; linking later rebuilds the affected rollups (PADR-018).
- Cancellation grace hold: when the tenant has chosen "CRM notifies about Unite changes" (Q-016), a cancellation found by polling is held for two near-window cycles (about 10 minutes) before any patient message; if a rebooking is linked meanwhile, the patient receives one "moved" message (or none, per Q-016), never "cancelled" followed by "new booking". At most one message per change.
- New appointments created in Unite: become Bookings with no Inquiry link (walk-ins, front-desk bookings), operational until linked (PADR-014); the patient PIN becomes an External Reference of the matched Contact per connection; identity follows the conservative strong-match rule (PADR-032), otherwise a staff queue. The CRM never merges patients in Unite.
- Status mapping and unknown codes: PADR-027 (platform-owned); VisitType mapping: tenant-owned slots (PADR-037).
- Time zones (Q-006): Unite's zone-less times are parsed with the Location's IANA time zone (Asia/Dubai for the first tenant) and converted to UTC with a zone-aware library, never a fixed offset; the raw string is kept on the External Reference; a time that does not parse → needs_attention.
- Authentication (Q-005): per-connection credentials in the secret store (PADR-041); refresh ahead of the `expires_in` given in each token response; a 401 → one refresh → if that fails, the connection is unhealthy: polling and writes for that connection pause, pending operations are held (never retried blindly), the tenant admin and platform operations are alerted (PADR-020).
- Contract checks: a daily scheduled check against the Unite sandbox (field presence and types, status code list, date formats) and validation of every production response; an unknown field is ignored, a missing required field or changed format makes the snapshot invalid (not diffed) and alerts platform operations (vendor drift has happened, R-001).
- Finance API (R-002, Q-007): read by date windows (daily for recent days, nightly re-read of a longer window), upsert idempotently by VoucherRefId and TransactionType, never relying on DataBalancetoSync; Finance ClinicId → Location as an External Reference; reversals adjust the original (PADR-018).
- Outputs: changes are applied through Scheduling's interface (Unite wins for Unite-owned fields, conflicts logged, PADR-006) and write change-feed entries with origin `sync` (PADR-043); snapshot fingerprints and schedules are derived/operational data (rebuilt after restore, PADR-030).
- After a single-tenant restore or a long outage: a confirmation sweep per affected Location re-fetches Unite-owned fields (PADR-021 step 5).
Problem/Context: Critical gap since Stage 00: detect reschedules, cancellations and attendance in Unite without webhooks or a modified-since filter, without false cancellations and without lost attribution.
Alternatives: Poll only the next N days (misses far-future changes and attendance); trust `modifieddatetime` as a change marker (sometimes "NULL", no time zone, R-001); treat an absence as a cancellation (one bad response cancels bookings and messages patients); poll everything every minute (vendor rate limits, cost, still no deletions); ask staff to do everything in the CRM (cannot prevent Unite edits, PADR-006); wait for Unite webhooks (not offered; Q-015 item 7 asks for modified-since).
Reason: The only data Unite offers is a dated snapshot, so correctness must come from comparing complete snapshots, treating absence as unknown, and putting people in the loop wherever the data cannot decide.
Trade-offs: Polling cost grows with Locations and window sizes; changes are seen with a delay of up to the window interval; staff handle missing appointments and weak rebook matches.
Risks: Vendor rate limits lower than the windows need (Q-015 item 14); cancelled appointments disappearing instead of showing CVI (Q-015 item 13), which would turn every cancellation into a missing appointment and raise staff workload; reschedules in Unite done by cancel-and-create (Q-002) making the rebook queue busy.
Operational Impact: Absence-of-success alert per Location (no complete snapshot in 30 minutes); missing-appointment and rebook queues with the clinic as owner; mass-absence and contract-check alerts with platform operations as owner; polling load dashboard per connection.
Security/Scalability Impact: All polling processed per tenant under RLS; credentials per connection; polling load is a quota candidate (Q-022). Scale path: adaptive intervals (poll quiet Locations less often) — Not needed until measurements justify.
Future Migration Path: If Unite adds a modified-since filter or webhooks, the adapter switches to them behind the same interface and keeps the nightly sweep as a safety net.
Classification: Build for launch.
Sources: Stage 07 Q1, Q3; R-001, R-002; PADR-005, PADR-006, PADR-014, PADR-018, PADR-020, PADR-027, PADR-032, PADR-043.
Stage 08 note: polls and sweeps are PADR-049 work items scheduled per Location with not-before times and jitter; the next poll of a window is scheduled when the previous one completes (a slow poll never overlaps itself: ordering key = connection + window); the grace hold is a not-before time on the follow-up item; the absence-of-success alert per Location remains the primary detector of a stalled poller.
Stage 09 note (RECORDED CHANGE; PADR-046 is Proposed, so this is a recorded change, not an amendment of an Accepted decision): the cancellation grace hold above applies not only to patient messages under the Q-016 choice but to every automation trigger on a sync-origin cancellation, whatever the tenant chose for Q-016. Reason: a tenant workflow such as "cancelled → To-rebook task" or a cancellation message would otherwise fire on a cancel-and-recreate before the rebooking is linked. Scheduling still records the cancellation at once (booking and attendee status, change-feed entry); only the automation trigger waits for the hold to end (PADR-051). Found as an inconsistency at the start of Stage 09.
Stage 11 note (vendor answers to Q-015 received 2026-10-09 and 2026-10-10; vendor-stated, to verify on test data; no change to the Accepted design): (1) cancelled appointments are returned by GetAllAppointments with status CVI when the request's date range includes the appointment date (the 2026-10-09 reply said "we will check and try to include", the 2026-10-10 reply states it as current behaviour — the contradiction is why this must be proven before go-live); (2) appointments can never be permanently deleted and a cancellation cannot be reverted, so an appointment that vanishes from a complete snapshot is an anomaly, never a normal event — the existing `missing_in_external` handling and the mass-absence guard are exactly right, and the CRM's cancel action needs a clear "this cannot be undone in Unite" confirmation; (3) a reschedule done through Unite keeps the same appointment ID, so ordinary moves are plain changes and keep attribution — rebook linking stays as the fallback for staff who cancel and create (Q-002 still asks how the front desk works); (4) "currently there is no limit" on GetAllAppointments and it returns all appointments for the parameters (no paging) — the adapter still paces its own calls per connection, keeps a response-size and timeout check, and treats a truncated or invalid response as incomplete; (5) no modified-since filter for appointments or patients ("not possible right now") — snapshot diffing remains the design; (6) appointment times are UAE local time (resolves Q-006: parse with Asia/Dubai, as recorded). New API base URL supplied: `ucss-api.uniteae.care` with the existing App ID and key — very likely production; no development or testing with real patient data (Q-046).

### PADR-047 — External write operations (create, cancel, reschedule)

Status: ACCEPTED (2026-10-08, owner decision: "yes" to all recommended decisions, Stage 10 owner decisions). History: Proposed (2026-10-07). RECOMMENDED FOR ACCEPTANCE (owner decision, 10). Core tested in Stage 07 Q2 (3/4); details mentor default. Includes the proposed change to PADR-005 (rename to `applied_in_external`), which is a separate owner decision.
Decision:
- Every write to an external system of record is an operation record owned by Integrations: kind (create / cancel / reschedule), target (Booking and external ID), requested change, state (PADR-005 states), attempts, the fresh-read snapshot used, correlation ID, requester. Created in the same transaction as the CRM change and the outbox entry (PADR-005); exposed read-only as `sync_state` (PADR-013).
- One operation at a time per external record: operations on the same appointment are queued in order, never run in parallel (a cancel and a reschedule must not race through a full-replace update).
- Create (no idempotency key at Unite): on timeout the state becomes `outcome_unknown`; the adapter reconciles before any retry by searching the near window for a matching appointment (same Location, doctor, start time, patient mobile and name). Found → link it, state applied. Not found after a grace period (two near-window polls) → retry once, built from the original request; still unknown → needs_attention. Never an immediate blind retry.
- Reschedule (full-replace update, no version check, Stage 07 Q2): fresh read immediately before the write; the request is built from that read with only the requested fields changed; after the write, re-fetch and compare every field. After a timeout, the fresh read decides:
  - shows the requested change and nothing else changed → it landed; no resend; state applied;
  - shows the old values and nothing else changed → resend, built from this read;
  - shows anything else changed (another doctor, status cancelled, a different time set by the front desk) → no resend; needs_attention with the patient's request attached, because the request may be outdated.
  The same rule applies when the re-fetch after a successful write shows unexpected differences (a conflict, PADR-006).
- Cancel: uses the status endpoint (`updateappointmentstatus`), which changes only the status. After a timeout: re-read; already CVI → done; the appointment already attended (APH) or no longer present → not sent, needs_attention.
- Patient side: the patient is told about a create, cancel or reschedule only after the re-fetch confirms it (state applied), at most once (CR-007); if a slot taken meanwhile makes Unite reject or double-book, the comparison catches it and staff resolve it before any message.
- Who finds out: needs_attention items go to the clinic's booking queue (owner: tenant role with booking permissions); repeated outcome_unknown on one connection raises a connection-level alert (platform operations), because it signals a vendor or network problem rather than single bookings.
Problem/Context: Unite has no idempotency key on create and a full-replace update with no version check (R-001); reschedule from the CRM is Build for launch (Launch Scope Decision).
Alternatives: Blind retry after timeout (duplicates on create; overwrites a front-desk edit on update); build the update from the CRM's local copy (overwrites changes made in Unite since the last poll); lock the appointment in Unite before writing (no lock API); cancel-and-recreate for every reschedule (new appointment ID breaks the attribution chain and invoices; the patient may get two messages).
Reason: The fresh read is the only version check available; the three-outcome rule turns "retry if safe" into a decision the code can make.
Trade-offs: An extra read before every write and a re-fetch after it; staff handle the conflicting cases.
Risks: The race between the fresh read and the write cannot be closed, only narrowed and detected (PADR-006); a late-arriving original request applied after a front-desk edit (caught by the poller's diff, logged as a conflict).
Operational Impact: Operation records visible on the per-booking timeline; outcome_unknown age alert; conflict log.
Security/Scalability Impact: Writes use the connection's credentials inside the tenant transaction; writes have priority over polls in the connection's rate limiter.
Future Migration Path: If Unite adds partial updates, versions or idempotency keys (Q-015 item 12), the adapter uses them behind the same operation model.
Classification: Build for launch.
Sources: Stage 07 Q2; R-001; PADR-005, PADR-006, PADR-013, PADR-022.
Stage 08 note: "one operation at a time per external record" is enforced at claim time, not by code discipline: the operation's work item has ordering key = (connection, external record ID), and a partial unique index allows at most one claimed item per ordering key per tenant, so a second worker cannot claim a cancel while a reschedule for the same appointment is in flight (prevention, not detection). Stage 08 Q1 confirmed the crash case: a reclaimed item still in `submitting` is `outcome_unknown` and reconciles first.
Stage 11 note (vendor answers 2026-10-09 and 2026-10-10; vendor-stated, to verify): Unite now states that updateappointment changes only the fields sent and keeps the appointment ID. This CONTRADICTS the vendor document v0.0.5, which requires the full record with all mandatory fields (R-001). Until a test proves it, the design is unchanged: fresh read before every write, the request built from that read, re-fetch and compare after the write, three-outcome rule after a timeout. Even if partial updates are proven, the fresh read and the comparison stay, because there is still no version check (a partial update can still apply a stale decision). On a create timeout Unite recommends checking with GetAllAppointments — the recorded reconcile-first rule; no idempotency key exists or is planned.

### PADR-048 — WhatsApp channel adapter

Status: ACCEPTED (2026-10-08, owner decision: "yes" to all recommended decisions, Stage 10 owner decisions). History: Proposed (2026-10-07). RECOMMENDED FOR ACCEPTANCE (owner decision, 10). Core tested in Stage 07 Q5 (3/4); details mentor default; provider choice depends on Q-042 and Q-009.
Decision:
- Data location (R-014): every tenant WhatsApp number is registered with Cloud API local storage in the UAE (`data_localization_region` = AE). Local storage is set at registration and cannot simply be changed afterwards. Recorded limits: message content is processed in Meta data centres elsewhere for a short data-in-use period, and the contact book is not localized; both go to the sub-processor register and legal question 7 (Q-001).
- Provider (Q-009; mentor recommendation): prefer direct Cloud API with the platform as a Meta technology partner (Meta is then the only messaging sub-processor). A provider in between is acceptable only if it meets all criteria: runs on Cloud API with UAE local storage; stores no message content outside the UAE (or stores none); signs its webhooks; per-number credentials; template management and template status/category updates through its API; message deletion support for erasure; number migration to another provider on offboarding; a data processing agreement. Each tenant uses its own number and connection (PADR-020); no platform-wide sender.
- Message forms and categories (PADR-035 Stage 07 note): reply → free-form if the Conversation's 24-hour customer service window is open (tracked per Conversation from the patient's last inbound message), otherwise a template; transactional → utility template; deferrable marketing → marketing template.
- Template registry per connection: name, language, body parameters, Meta's current category and status (approved, paused, rejected, disabled), quality, synced from Meta. The EFFECTIVE category of a send is the stricter of the platform category and Meta's; consent is checked against it (marketing requires recorded opt-in, R-012).
- Template-level health (Stage 07 Q5): a template paused, disabled or re-categorized by Meta blocks only the sends that use it: affected sends are held; transactional ones become staff tasks due before the appointment (one per affected booking); the tenant admin is alerted once (the template is the tenant's); platform operations is alerted only if many tenants are affected. The CRM never downgrades or relabels a message to get it through. The setup screen recommends keeping a second approved utility template as a fallback.
- Inbound messages: through PADR-045 (signature, routing by `phone_number_id`, inbox, dedupe by message ID). Identity resolution and shared-number holds apply (PADR-014, PADR-028, CR-025). Delivery status updates (sent, delivered, read, failed) update the message record; a failed transactional message becomes a staff task with the booking's deadline.
- Connection health (PADR-020): number status and quality rating are tracked; an authentication failure or a blocked number pauses the connection's sends and alerts the tenant admin; held messages follow CR-031 (sent after repair only if still useful, at most once).
- Opt-in and opt-out: opt-in recorded with source and evidence (R-012); an opt-out keyword or request stops marketing at once and is kept after erasure (PADR-042).
- Erasure and offboarding: message content deleted at the provider or Meta where deletion is offered (not yet verified for Cloud API, R-014); recorded per vendor in the sub-processor register. Offboarding releases the number to the tenant (migration or deregistration from the platform's setup), never deletes it (PADR-031).
- Minimum necessary content in templates (CR-009); no clinical details.
Problem/Context: WhatsApp is the main patient channel; residency (PADR-024), consent (CR-032, R-012), message categories (PADR-035), provider replaceability (CR-008).
Alternatives: Keep the tenant's current provider through Ledsak (no control over storage, webhooks or templates); any provider without UAE local storage (message content at rest outside the UAE); treat the platform's own category as final (sends marketing-category templates to people without opt-in after Meta re-categorizes); fail the whole connection when one template fails (blocks every confirmation, not just the affected ones).
Reason: UAE storage at rest where the platform offers it; consent based on what Meta will actually charge and enforce; failures contained to the smallest unit (template, then connection) with a named owner.
Trade-offs: Meta partner onboarding work for direct Cloud API; template registry sync to maintain; the residency limits above cannot be removed by design.
Risks: Legal advice rejects the data-in-use processing abroad (would require a different channel or a legal exception, Q-001); the first tenant's number cannot be migrated (Q-042); template re-categorizations.
Operational Impact: Template status dashboard per tenant; quality rating alerts; opt-out processing audit.
Security/Scalability Impact: Per-number credentials in the secret store; inbound signature verification; per-number messaging limits respected by the rate limiter (PADR-022).
Future Migration Path: Other channels (SMS, email) behind the same channel interface with their own category rules (CR-008).
Classification: Build for launch.
Sources: Stage 07 Q5; R-012, R-013, R-014; PADR-020, PADR-024, PADR-029, PADR-031, PADR-035, PADR-045.
Stage 08 note: WhatsApp delivery-status updates (sent, delivered, read, failed) arrive through the inbox (PADR-045) and are processed as P1 work items; they update the message record by provider message ID, are idempotent (a status never moves backwards: failed or read overrides only earlier states) and a `failed` status for a transactional message creates the staff task with the booking deadline. Sends themselves record the attempt before the provider call and treat the provider message ID as proof of sending (PADR-005 Stage 08 note).
Stage 10 note (R-016): the inbound message's `referral` object from a click-to-WhatsApp ad (ad or post ID, source type, URL, headline, `ctwa_clid` when present) is stored as first-touch attribution on the Conversation (PADR-052). A provider in between must pass the referral object through unchanged (added to the provider criteria).

---

