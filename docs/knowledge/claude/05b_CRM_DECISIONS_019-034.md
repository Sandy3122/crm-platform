> Re-organized on 2026-10-14 (Stage 16, explicit structure change, not silent). This file holds PADR-019 to PADR-034, moved verbatim from claude/05_CRM_ARCHITECTURE_DECISIONS.md (Part 1, retired in Stage 16 because it exceeded the full-read limit). Only the Status lines of the decisions accepted on 2026-10-13/14 were changed. Read the index claude/05_CRM_DECISIONS_INDEX.md first. Later notes in claude/05_CRM_ARCHITECTURE_DECISIONS_PART2.md (Stages 12–14) and claude/05e_CRM_DECISIONS_STAGE15-16.md (Stages 15–16) are the later record and override this file where they differ.

## Proposed Decisions (Stage 02 — 2026-09-29)

### PADR-019 — Tenant context: resolution and propagation

Status: ACCEPTED (2026-10-08, owner decision: "yes" to all recommended decisions, Stage 10 owner decisions). History: with the Stage 08 refinement (crm_dispatcher UPDATE on claim columns only). Proposed (2026-09-29). Validated with PADR-010 in Stage 05 (2026-10-06); API side validated in Stage 06 (2026-10-07); validate with PADR-005 in Stage 08. Stage 08 (2026-10-07): validated with PADR-005 and PADR-049; PROPOSED REFINEMENT (crm_dispatcher needs UPDATE on lease and claim columns, see Stage 08 note); RECOMMENDED FOR ACCEPTANCE with that refinement (owner decision, 10).
Decision:
- Requests: the tenant comes from the session or token, bound to one tenant at login or tenant switch. On every request the server checks that the user's membership in that tenant is still active, then opens a tenant transaction (PADR-003 helper). A subdomain or header may only select which tenant to switch to; if it disagrees with the session's tenant, the request is rejected. The tenant is never derived from the record being requested (no lookup before a tenant is set).
- Background work is split into discovery and processing:
  - Discovery (outbox dispatcher, Unite polling scheduler, automation timers, reconciliation schedulers) uses the narrow crm_dispatcher role: its own policy on scheduling tables only, column grants limited to identifiers, tenant_id, status, and due/next-run time. No message contents, no credentials, no other tables. Claims are atomic (mechanics in Stage 08).
  - Processing: a new transaction, SET LOCAL to the job's tenant, normal RLS. Credentials and records are loaded under the tenant context.
- Wrong or missing context: a write whose tenant_id does not match the transaction's tenant is rejected by the policy's write check; the transaction rolls back; the error is logged with its correlation ID and alerted. Missing context fails closed. A job must treat "expected record not found" as an error, not as nothing to do.
- No application process (web or worker) has BYPASSRLS.
Problem/Context: RLS enforces whatever tenant is set; it cannot detect a wrong context. Background work genuinely needs to find work across tenants.
Alternatives: Tenant from subdomain alone (client-supplied, no authorization); X-Tenant-ID header (client-supplied); tenant from the requested record (needs a cross-tenant read, leaks existence); worker role with BYPASSRLS (no database backstop for the code handling the most outside input); loop over every tenant (still needs a cross-tenant tenant list, cost grows with tenants); one worker per tenant (does not scale; still needs scheduling across tenants); worker detects mismatch later (undetectable once the row is saved under the wrong tenant).
Reason: One place decides the tenant and it is authorized by membership; cross-tenant visibility is limited to a few scheduling columns.
Trade-offs: A job that forgets its tenant fails; extra dispatcher role and grants to maintain.
Risks: Dispatcher grants widening over time; subdomain/session mismatch handling in the browser.
Operational Impact: CI checks on role grants; alert on policy-violation errors.
Security/Scalability Impact: Isolation holds even when worker code is wrong; per-request membership check enables prompt revocation.
Future Migration Path: The tenant resolution point can add a "which database / which region" lookup (PADR-003 seam, PADR-024).
Sources: Stage 02 Q2a, Q2b, Q2c, Q4; R-005.
Stage 05 note: the membership check also applies (1) when a background job started by a user delivers or commits its result, and (2) when a link sent to a user (for example an export email) is used — the email carries only a link into the app, which checks Membership and permission before issuing a short-lived signed URL. In v1 tenant selection is an in-app switcher on one app domain (Q-027); per-tenant subdomains remain a seam and only ever act as selectors.
Stage 06 note (API side; resolves the API part of Q-027): for API calls the tenant comes only from the access token (service client) or the session (UI). Every API token is bound to exactly one tenant; there is no tenant selector in API paths, hosts or headers, and none is accepted. A request carrying a tenant header or host that names a different tenant is rejected with 400, never used to switch. On every request the server checks that the service client (or the user's Membership) is still active in that tenant before opening the tenant transaction, so disabling a client takes effect at its next request (PADR-044). Custom domains and per-tenant subdomains (Build for launch under the Launch Scope Decision) stay selectors for the web UI only. The change-feed sequencer is a new discovery job under crm_dispatcher (PADR-043).
Stage 07 note (inbound webhooks; Stage 07 Q4): an inbound vendor webhook arrives with no tenant context. The tenant is resolved in one place, the inbound router, from the external account identifier in the signed payload (Meta `page_id`, WhatsApp `phone_number_id`) through the global routing table (PADR-045) — never from anything else in the request and never by searching tenant data. The router role may read only the routing table; after resolution the event is written to that tenant's inbox inside a tenant transaction, and all further processing (fetching the lead, identity resolution) runs under normal RLS. An identifier with no active route is parked by the platform with identifiers only and alerted; an identifier can never have two active routes (global unique constraint).
Stage 08 note (PROPOSED REFINEMENT; PADR-019 is Proposed, so this is a recorded change, not an amendment): PostgreSQL requires UPDATE privilege on at least one column of a table for SELECT ... FOR UPDATE (R-015), and a claim must also write lease columns. crm_dispatcher therefore gets SELECT on the scheduling columns already listed AND UPDATE only on the claim columns of the work table (state, claimed_by, lease_until, attempt, claimed_at) — no INSERT or DELETE, no access to payload references beyond IDs, no other tables. Completing, failing or rescheduling a job is done by the worker under crm_app inside the job's tenant transaction (normal RLS), with a fencing check on the attempt number (PADR-049). CI grant check updated accordingly.

### PADR-020 — Tenant boundary outside PostgreSQL

Status: ACCEPTED (2026-10-14, owner decision, Stage 16; the consolidated reading in claude/05e_CRM_DECISIONS_STAGE15-16.md section 4 governs where this text and its later notes differ). History: Proposed (2026-09-29). Validate per area in Stages 05, 07, 10, 11, 12, 14. Stage 05 (2026-10-06): validated for caches, files and logs. Stage 07 (2026-10-07): validated for integrations (see Stage 07 note).
Decision:
- Caches: keys are built by one helper that cannot create a key without a tenant. Dashboard keys include tenant, effective scope (visible Locations and relevant permissions such as revenue.view, not the role name), filters, and rollup version.
- Files: the file record in PostgreSQL (under RLS) is the gate. Authorization is checked, then a short-lived signed URL is issued. Possession of a file ID alone never grants access. Storage paths are prefixed with the tenant ID to support per-tenant export, deletion, and restore (not as a security control).
- Logs: include tenant_id and correlation IDs as fields. Patient names, phone numbers, and SQL parameters are removed centrally in the logger, not per call. Log vendor location is subject to PADR-024.
- Search: v1 search runs in PostgreSQL, so RLS covers it. A future search engine gets the tenant filter from the transaction's tenant, added by one search layer, never by each feature; authorization scope applies; deletes and restores update the index.
- Outbound messages: the connection is chosen inside the job's tenant transaction — the tenant's connection mapped to the Booking's Location. Never fall back to another connection or a platform-wide number. No valid connection → the booking moves to needs_attention.
- Connection health: the first authentication failure marks the connection unhealthy and pauses its sends (so one revoked token does not fill needs_attention); per-connection alert to named owners (tenant admin, who owns the account; platform operations); absence-of-success alerts apply. After repair, held confirmations are sent only if the appointment is still in the future, at most once (CR-007).
- AI (Stage 12): acts as the requesting user; no privileged service account; filter before retrieval; embeddings carry tenant_id under the same isolation as source records; no caching of AI answers across users with different scopes.
Problem/Context: RLS only protects PostgreSQL.
Alternatives: Per-feature ad hoc tenant handling; platform default sender when a tenant connection fails (patient receives messages from an unknown sender, replies land outside the tenant, no consent basis — UAE consent rules to be confirmed).
Reason: Every store that holds tenant data needs the same boundary; single helpers make forgetting impossible rather than discouraged.
Trade-offs: Helpers and gates to build; signed URL expiry handling.
Risks: New stores added without a gate; log redaction gaps.
Operational Impact: Named alert owners per connection; redaction tests.
Security/Scalability Impact: Closes leak paths outside the database.
Future Migration Path: Search engine and analytics store follow the same rules when introduced.
Sources: Stage 02 Q5, Q6; PADR-003, PADR-007, PADR-012; Observability principles.
Stage 03 note: connection health, maintenance mode and tenant suspension all drive one per-tenant pause primitive (PADR-031). Export delivery uses the file gate with a short-lived signed URL.
Stage 04 note: central log redaction also covers free-text custom field values; field visibility applies to cache keys and rollups that break down by a sensitive field (PADR-036).
Stage 05 note: the signed URL is issued only at the moment of use, after the Membership and permission check; links in emails or notifications point into the app, never to the file itself (PADR-039). Redacted logs and correlation IDs are also what lets engineers outside the UAE diagnose incidents without patient data (PADR-023 Stage 05 amendments). An export that cannot be delivered because access was removed is deleted, not kept.
Stage 06 note: outbound webhooks are a tenant boundary outside PostgreSQL: each subscription belongs to one tenant, deliveries are built inside that tenant's transaction, payloads are thin (IDs and types only, no personal data), and a receiver gets details only by calling the API with its own tenant-bound token (PADR-043). Request logs for the API never record request bodies, query strings with filter values, or credentials.
Stage 07 note (integrations; mentor default except where a question is named):
- Inbound: the vendor signature proves the sender, not the tenant; the tenant comes from the global routing table (PADR-045, Stage 07 Q4). Raw inbound payloads are stored in the tenant's inbox only after routing; unroutable notifications are parked with identifiers only.
- Credentials: one set per connection in the secret store, read only inside the tenant transaction (PADR-041); never shared between tenants, never a platform-wide account for patient messaging.
- Health is tracked per connection kind: Unite (authentication and complete-snapshot success per Location; absence-of-success alert after 30 minutes), Meta lead source (fetch success; Leads Access Manager revocation shows as authorization failure), WhatsApp (number status and quality rating). In addition WhatsApp has template-level health: a template paused or re-categorized by Meta blocks only the sends that use it, with one alert to the tenant admin (PADR-048, Stage 07 Q5).
- Unhealthy connection behaviour by kind: Unite → polling and writes paused for that connection, pending operations held (never retried blindly), the clinic keeps working in Unite; Meta → webhooks still accepted and stored in the inbox, fetched after repair, then the reconciliation sweep closes any gap; WhatsApp → sends paused and held under the CR-031 rule (sent after repair only if still useful, at most once).
- The per-tenant pause primitive (PADR-031) also pauses polling, inbox processing and channel sends; inbound webhooks for a paused tenant are still accepted and stored (never rejected), so nothing is lost while the vendor retries.
Stage 08 note (outbound webhooks; PADR-050): tenant-supplied webhook URLs are a server-side request forgery risk. Deliveries go out through an egress filter that refuses private, loopback, link-local and cloud-metadata addresses, re-checks the resolved address at every delivery (DNS rebinding), never follows redirects (3xx is a failure) and accepts HTTPS only (Standard Webhooks guidance, R-015). Webhook delivery logs shown to the tenant admin hold status codes, timings and entry IDs only, never bodies of receiver responses beyond a short truncated excerpt, and never personal data (payloads are thin).
Stage 10 note (analytics): the dashboard cache key also carries the data watermark (the rollup rows' "data as of"), so a cached result is never served after a newer recompute; the portfolio view caches only per-tenant parts under each tenant's own key; WhatsApp click IDs (`ctwa_clid`) are personal data and are covered by central log redaction (PADR-052).
Stage 11 note (2026-10-11; search VALIDATED for launch, PADR-053): search stays inside PostgreSQL, so RLS covers every search path; the tenant comes from the transaction, never from a search parameter. Search text is never written to logs, traces, metrics or error reports (only length, latency and a result-count range); search requests carry the text in the request body, never in URLs (PADR-013 Stage 11 note). No server-side query history; "recent records" lists hold record IDs only and are checked at display time. No search-result caching at launch; if introduced, keys go through the cache key helper with tenant and effective scope. A future search engine follows the rule already recorded here, made concrete in PADR-053: UAE region, sub-processor register entry, tenant filter added by the one search layer from the transaction's tenant, index partitioned by tenant (routing key and mandatory tenant filter at minimum), derived data rebuilt from PostgreSQL, deletes and erasures propagated with a measured lag and an alert.

### PADR-021 — Tenant lifecycle: provisioning, maintenance, restore, export

Status: ACCEPTED (2026-10-14, owner decision, Stage 16; the consolidated reading in claude/05e_CRM_DECISIONS_STAGE15-16.md section 4 governs where this text and its later notes differ). History: Proposed (2026-09-29). Validate in Stage 03 (data), Stage 14 (restore drills), Stage 16 (plan). Stage 03 (2026-10-01): data side validated; related record sets and export format defined in PADR-030; states and offboarding in PADR-031; erasure interaction in PADR-029. Stage 03 amendments and the export classification APPROVED 2026-10-06.
Decision:
- Provisioning (CR-023): one application command, run under a platform role that can create tenants but cannot read tenant data. In one transaction: create the tenant (state provisioning), its Locations, and copies of the platform's versioned templates (roles, stages). After commit, via the outbox: send the first admin an invite and verify connection credentials. Mark the tenant active only when all checks pass. Safe to re-run if it fails halfway.
- The operator never sets or holds the admin's credentials; the admin sets their own password and MFA through the invite (CR-010).
- New tenants start from platform templates, never from a clone of another tenant. A tenant-to-tenant configuration copy for one owner is a later, owner-approved export/import (seam).
- Tenant states (initial): provisioning, active, maintenance (read-only). Superseded by the Stage 03 amendment: maintenance is a mode; lifecycle states in PADR-031.
- Maintenance mode (CR-016) makes the tenant read-only and pauses that tenant's workers: Unite pollers, scheduled automations, outbox sends.
- Single-tenant restore (CR-015):
  1. Put the tenant in maintenance mode.
  2. Stop the bug (fix or feature switch).
  3. Restore a point-in-time copy to a separate database server.
  4. Copy back the whole related record set by stable IDs (refined by PADR-030; see Stage 03 amendment), not only the deleted rows.
  5. Reconcile changes the tenant made since the incident.
  6. Rebuild derived data: rollups, caches, and later search.
  7. Reopen the tenant.
  Restore writes carry a restore marker; automations, the outbox, and event consumers ignore marked writes (tested). The mass-deletion alert shortens detection.
- Per-tenant export serves three needs: single-tenant restore, moving a tenant to its own database, and offboarding (data returned, then deleted). A minimal, tested per-tenant export is Build in v1 (APPROVED 2026-10-06); automated restore tooling remains a seam.
Problem/Context: Tenants are created by operators in v1; incidents must be recoverable per tenant without harming others.
Alternatives: Manual SQL checklist (error-prone, no audit); cloning an existing tenant (copies another tenant's customisations and references, cross-tenant read); self-serve signup now (deferred scope); whole-database restore (destroys all tenants' later work, including the victim's); rebuild from Unite (Unite does not hold CRM data such as inquiries and attribution); staff re-entry.
Reason: Repeatable, auditable, idempotent tenant operations; recovery that respects the tenant boundary.
Trade-offs: Lifecycle states and restore procedures to build and drill.
Risks: Restore re-triggering side effects; partial related-set restores; derived data left stale.
Operational Impact: Restore runbook and drills; provisioning audit trail.
Security/Scalability Impact: Provisioning role cannot read tenant data; restores never cross tenants.
Future Migration Path: Automated tenant restore and move tooling; self-serve signup.
Sources: Stage 02 Q7, Q11, Q13; PADR-011.
Stage 03 amendments (APPROVED 2026-10-06):
- Maintenance is a per-tenant mode, not a lifecycle state (a suspended tenant may still need a restore). Lifecycle states are in PADR-031.
- Step 4 is refined by PADR-030: Conversations are shared records and are not part of a Contact's set; only the Contact's links to them travel. Erased IDs from the live erasure ledger are skipped during the copy-back (PADR-029).
- Step 5 includes re-fetching externally-owned fields (for example Unite-owned Booking fields) from the system of record.
- The restore scope is defined by the incident (the difference between the snapshot and the live database for the affected records), not by one record's graph. The restore appends its own audit entries.
Launch Scope note (owner decision 2026-10-07): self-serve tenant signup with plans and quotas, tenant-to-tenant configuration copy and automated tenant restore, move and offboarding tooling are Build for launch. Self-serve signup must still create the tenant through the same provisioning command (templates, invite, credential checks); it is a new entry point, not a different process.
Stage 06 note (clarification, not a change to the restore marker): restore-marked writes still write change-feed entries with origin `restore` (PADR-043), because the change feed is a state contract for outside systems, not a business event. Automations, the outbox's business sends and event consumers keep ignoring them. Without this, partners would never learn about restored records (the PADR-034 trap, outside the platform). Step 6 also covers rebuilding nothing in partners' systems: they catch up from the feed.
Stage 07 note: step 5 is carried out by the Unite adapter's confirmation sweep (PADR-046) over the affected Locations, which re-fetches Unite-owned fields; snapshot fingerprints are derived data and are rebuilt, never restored. Inbound events received while the tenant was in maintenance are held in the inbox and processed after reopening; the Meta reconciliation sweep (PADR-045) closes any gap.
Stage 08 note: restore-marked writes create feed entries (origin restore) but no business events and no outbox business sends (PADR-016 Stage 08 note); the work table has no rows to ignore, which is stronger than consumers filtering a marker. Work items of the tenant (pending sends, timers, operations) are held by the pause primitive during maintenance and re-evaluated on reopening (expired ones dropped and logged, PADR-049).

### PADR-022 — Quotas, fairness and priority (resolves the model of Q-022)

Status: ACCEPTED (2026-10-14, owner decision, Stage 16; the consolidated reading in claude/05e_CRM_DECISIONS_STAGE15-16.md section 4 governs where this text and its later notes differ). History: Proposed (2026-09-29). Values in Stage 13.
Decision:
- Quotas are defined by the platform per plan; the operator may adjust them per tenant within bounds; each quota is visible to the tenant admin and the operator; the application enforces them. Examples: contacts, custom fields, API requests per minute, messages per hour, polling connections, storage.
- Bulk operations are checked before they start: an import that would exceed a quota is rejected before any row is written, never halfway. Work within quota is throttled, not rejected.
- Per-tenant fair queues: one tenant cannot take all workers.
- Priority queues: time-critical work (booking confirmations, Unite creates) runs ahead of bulk work (imports, bulk messaging).
- Database protection: imports in small batches, statement time limits, heavy reads on the replica.
- Business rules before capacity: bulk messaging honours consent; imported contacts without recorded marketing consent are excluded (CR-022, CR-032).
Problem/Context: One large tenant's bulk work delayed another tenant's confirmations by 40 minutes (Stage 02 Q8 scenario). CR-024 forbids hard-coded limits.
Alternatives: Add servers when it happens (does not isolate); hard-coded limits (contradicts CR-024); own database per large tenant (costly, does not fix queue contention); per-tenant connection pools (connections multiply by tenant count).
Reason: Fairness and cost control without product-level caps.
Trade-offs: Quota administration; tenant-visible limits need clear messaging.
Risks: Quotas set too low or too high before measurement.
Operational Impact: Quota dashboard; alerts when tenants approach limits.
Security/Scalability Impact: Noisy-neighbour protection; per-tenant API rate limits.
Future Migration Path: Plan tiers; database-per-tenant for premium (PADR-003 seam).
Sources: Stage 02 Q3 (option D discussion), Q8.
Stage 03 note: marketing sends are also deduplicated per contact point (one message per phone per campaign), which protects shared-number families and unresolved import duplicates (PADR-028, PADR-032).
Stage 04 note: custom field guardrails are quotas of this kind: fields per entity, options per field, text length and JSONB size per record (values in Stage 13). Custom field migrations, promotions and bulk closes from tenant parameter changes run in throttled batches.
Stage 05 note: login attempts are rate-limited per account and per source (PADR-039); exports count against a per-tenant quota and are audited.
Stage 06 note (API rate limits; mentor default, values in Stage 13): two layers, both enforced — a per-tenant limit (the plan quota) and a per-client limit inside it, so one misbehaving integration cannot use up the tenant's whole quota and starve the CRM's own UI and other clients. The CRM's own UI has its own reserved share. Limits use a token bucket per minute plus a concurrency cap for expensive endpoints (exports, bulk, change-feed catch-up). Over the limit → 429 `rate_limited` with `Retry-After`. The IETF RateLimit header fields are still an Internet-Draft (draft -11) and are not adopted as a standard; they may be emitted later once published (R-011). Usage per client is visible to the tenant admin. Webhook delivery has its own per-endpoint rate (Stage 08).
Stage 07 note (outbound calls to vendors; mentor default): each vendor connection has its own rate limiter (Unite per connection, Meta per Page under Meta's lead-retrieval limit, WhatsApp per number under Meta's messaging limits). Within a connection, priority order is: external writes (create, cancel, reschedule) → near-window polls → recent-past polls → far-window polls → nightly sweep. Poll start times are spread (jitter) across Locations so all tenants' polls never start together. Polling connections and WhatsApp volume are plan quota candidates (Q-022); WhatsApp charges are per message (R-014).
Stage 08 note (mechanics; PADR-049): fairness is enforced at claim time — each claim round takes at most a few due items per tenant (mentor default 5) in turn, and each tenant has a cap on in-flight items per worker pool. Priority classes inside each pool: P0 external writes and transactional sends; P1 near-window polls, inbox processing, feed sequencing, delivery-status updates; P2 far-window polls, sweeps, reconciliation; P3 bulk work (imports, bulk messaging, migrations, parameter-change closes). Separate worker pools (bulkheads) per work family so that one family cannot starve another: (a) external writes and transactional messaging, (b) polling, inbox and sequencer, (c) outbound webhooks (PADR-050), (d) bulk. Within a vendor connection the rate limiter still orders writes before polls (Stage 07 note). Values in Stage 13 (Q-039).
Stage 11 note (2026-10-11; Q-022 plan rule applied to search, PADR-053): search has no per-use outside cost; its cost is database load. It therefore counts only against the existing API rate limits (per tenant and per client, with the UI's reserved share) and the concurrency cap for expensive endpoints (search is added to that list), plus a statement time limit and a result cap. No separate search quota per plan. A per-user search rate inside the UI share protects against scripted scraping through a staff session (values in Stage 13).

### PADR-023 — Platform operator access through temporary Membership (proposes an answer to Q-012)

Status: ACCEPTED (2026-10-14, owner decision, Stage 16; the consolidated reading in claude/05e_CRM_DECISIONS_STAGE15-16.md section 4 governs where this text and its later notes differ). History: Proposed (2026-09-29). Finalized in Stage 05 (2026-10-06) with the amendments below. The overseas-access restriction is an INTERIM OPERATING RULE pending Q-024 (owner caveat, 2026-10-06).
Decision:
- No standing cross-tenant "Super Admin". No use of tenant credentials. No copies of production data for investigation.
- Request: operator names tenant, reason, ticket reference, and their location. The tenant admin approves.
- Approval creates a temporary Membership for the operator in that tenant with: an expiry time; a platform-defined "Support (read-only)" role template; the reason and ticket reference; an operator flag. Tenant admins can see and revoke it and cannot promote it.
- Everything already built applies: tenant-bound session, per-request membership check (access ends at the first request after expiry), RLS, scopes, audit. All views and actions are logged and visible to the tenant.
- Emergency override (for example, a platform-wide incident across many tenants): a second approver at the vendor, full audit, and the tenant notified (Stage 05 amendment: at invocation, not only afterwards).
- Break-glass access (PADR-007) reuses the same mechanism.
- Approval and expiry rules are core platform code, not tenant configuration.
Problem/Context: Support must sometimes see tenant data (CR-014); permanent access is the largest single breach risk.
Alternatives: Permanent super-admin (one phished account exposes every tenant, invisible to tenants); logging in as the tenant admin (breaks audit and MFA); nightly production copy (all tenants' patient data outside production controls); no operator access at all (pushes staff to unsafe workarounds).
Reason: Reuses the existing Membership primitive; tenant-visible, time-limited, audited.
Trade-offs: Approval delay; emergency path must be tightly controlled.
Risks: Emergency override misuse; approval fatigue.
Operational Impact: Access request workflow; review of override use.
Security/Scalability Impact: No standing access; access from outside the UAE subject to Q-024.
Future Migration Path: Finer-grained support roles; write access cases defined in Stage 05.
Sources: Stage 02 Q9; R-003 addendum (Ledsak "Super Admin"); Stage 05 Q4.
Stage 04 note: detecting promotion candidates (the same custom field created by many tenants) needs a cross-tenant read of configuration metadata only (field definitions, never values). Whether that is audited operator tooling or a narrow role like crm_dispatcher is Q-035 (Stage 05). Stage 05: resolved by per-tenant anonymous statistics (Q-035).
Stage 05 amendments (2026-10-06, proposed; part of the approved Stage 05 changes):
- Containment first: in an incident, operators first stop the damage with the per-tenant pause primitive or connection pause (PADR-031, PADR-020), which needs no access to patient data. Access is requested only if diagnosis still needs records.
- Durations: support access is read-only, default 2 hours, maximum 8 hours, renewable only by a new approval.
- Writes: no write access through support Memberships. Data corrections are made by tenant staff; an emergency write (to stop active harm) is possible only through the emergency override, with the second vendor approver, a recorded reason and the tenant notified at invocation.
- Notification: the tenant admin is notified when an emergency override is invoked, and receives a summary of what was viewed or changed afterwards.
- Location (INTERIM RULE pending Q-024): operators outside the UAE get no patient data; they work from redacted logs, correlation IDs, counts and timestamps (PADR-020). Record access, when needed, is by a UAE-located operator. Operational requirement: the on-call rota includes at least one UAE-located person with emergency rights.
- After an incident: duplicate records created in an external system of record (for example Unite) are not merged or deleted by the CRM; they become a staff list for the clinic. Any corrective message to patients is the clinic's decision, sent once, never automated.
- Terms: "emergency override" is for platform operators; "break-glass" is for tenant members (PADR-007).
Legal note (2026-10-07, verbal only — 08, Owner-reported verbal legal answers): the lawyer reportedly answered "yes" to staff abroad viewing patient data. The interim rule stays until the answer is received in writing; then this decision can be amended to audited access from abroad.
Stage 06 note: operator tooling never uses tenant API tokens or service clients; a disabled or suspended tenant's tokens are rejected (PADR-031) and operators cannot mint tokens for a tenant.
Stage 07 note: parked inbound notifications (PADR-045) contain identifiers only, so platform operations can investigate an unroutable Page or number without any tenant access. Connecting or disconnecting a tenant's vendor accounts is done by the tenant admin through the vendor's authorization flow, never by an operator holding the tenant's vendor credentials.

### PADR-024 — Hosting and data residency (proposes an answer to Q-001)

Status: ACCEPTED (2026-10-14, owner decision, Stage 16; the consolidated reading in claude/05e_CRM_DECISIONS_STAGE15-16.md section 4 governs where this text and its later notes differ). History: Proposed (2026-09-29). Legal confirmation required before go-live; security details settled in Stage 05 (PADR-041). Legal answers are architecture-impacting (owner caveat, 2026-10-06).
Decision:
- Working assumption until legal advice says otherwise: patient-related CRM data (Contacts with inquiries, bookings, treatment-plan Deals) is health data under UAE Federal Law No. 2 of 2019.
- Host everything that stores or processes it inside the UAE from day one: database, backups, file storage, logs, search, job workers, and the disaster-recovery target.
- Maintain a sub-processor register: every outside vendor touching patient data (WhatsApp provider, Meta, email, logging, monitoring, future AI), with data location and legal basis.
- Messages carry minimum necessary content (CR-009); WhatsApp provider data location is a selection criterion (Q-009); a lawyer confirms the exception or consent basis for patient messaging.
- v1 has no AI features; AI residency is a Stage 12 constraint, not a v1 blocker.
- Region is a deployment decision, not a tenant setting. Each tenant belongs to exactly one regional deployment; nothing assumes there is only one region (seam).
- Access by staff outside the UAE may count as processing outside the UAE; policy to be set with legal advice (Q-024).
Problem/Context: Article 13 of Federal Law No. 2 of 2019 restricts storing or processing UAE health data outside the UAE except as permitted by resolution (R-006).
Alternatives: Host anywhere (for example an EU region) as "marketing software" (likely non-compliant); only the main database in the UAE (backups, logs, files, AI calls leak abroad); per-tenant hosting region setting now (a deployment concern, premature).
Reason: The whole data footprint, not just the primary database, determines compliance.
Trade-offs: Fewer cloud and vendor choices; possible cost premium.
Risks: Legal interpretation differs; vendor paths (WhatsApp, Meta) cannot be fully localized; second in-country region for disaster recovery may not be available (Q-023).
Operational Impact: Sub-processor register maintenance; vendor due diligence.
Security/Scalability Impact: Region failure recovery constrained to in-country options.
Future Migration Path: Separate regional deployments for tenants in other countries.
Sources: Stage 02 Q10; R-006. Not legal advice.
Stage 03 note: the sub-processor register doubles as the deletion checklist for erasure and offboarding (PADR-029, PADR-031). The definition of health data is broad (names, patient identifiers — R-006 Stage 03 update), which supports the working assumption.
Stage 04 note: on health-vertical tenants, free-text custom fields default to data classification health, because tenants will type clinical details into any free-text field. Clinical data such as medical alerts is not collected through tenant custom fields (PADR-017 Stage 04; Q-001).
Stage 05 note: the identity provider holds staff identities only, never patient data; it is still placed in the same UAE region where practical (PADR-039). Identity emails (invites, password resets) may be sent through a non-UAE email path (R-010) and therefore never contain patient data; that path is recorded in the sub-processor register. Encryption keys stay in a UAE key-management service (PADR-041). A "clinical access" audit event (CR-013) means any view of a patient record in the CRM.
Stage 06 note: data a tenant pulls through the API leaves the platform under the tenant's own responsibility (the tenant is the data owner and chooses its integrations); the platform's duties are authorization, audit of API access by service client, and thin webhooks that carry no personal data, so a webhook receiver outside the UAE receives no patient data unless it calls the API. Whether a tenant may connect integrations hosted outside the UAE is the tenant's legal question; the platform records each service client's declared purpose and owner (PADR-044).
Stage 07 note (R-013, R-014): the "vendor paths cannot be fully localized" risk is now concrete. WhatsApp Cloud API local storage keeps message content at rest in the UAE (country code AE, set per number at registration and not changeable without re-registering), but content is processed in Meta data centres elsewhere for a short data-in-use period and the contact book is not localized. Meta lead forms: answers are held by Meta in the tenant's own ad account and pass through Meta's API. Both are recorded in the sub-processor register and are explicitly part of legal question 7 (Q-001). Design rules: every tenant number is registered with UAE local storage (PADR-048); a provider in between must not store messages outside the UAE; templates carry minimum necessary content (CR-009); the CRM's own copies stay in the UAE.

### PADR-025 — Schema changes on the shared database

Status: ACCEPTED (2026-10-14, owner decision, Stage 16; the consolidated reading in claude/05e_CRM_DECISIONS_STAGE15-16.md section 4 governs where this text and its later notes differ). History: Proposed (2026-09-29). Validate in Stage 13/14 (deployment and testing).
Decision:
- Expand then contract across releases: add the new structure; the new app writes both; backfill in small batches; verify; switch reads; remove the old structure in a later release. Old and new app versions must both work during a gradual deploy.
- Backfills run per tenant under a tenant context, or through the audited migration role (PADR-003). A backfill without context sees zero rows and would "succeed" while changing nothing.
- Mandatory verification per tenant before switching reads (for example, rows with the old value present and the new value empty must be 0).
- A final catch-up pass runs after the old app version is fully gone (old instances keep writing only the old column during the overlap).
- Migration checks in CI.
Problem/Context: One shared schema: every change hits all tenants at once; gradual deploys run two app versions together.
Alternatives: Rename in one migration (breaks the old version during the deploy); nightly downtime (unacceptable for clinics); schema per tenant (rejected, PADR-003 Stage 02 note).
Reason: Zero-downtime changes that fail loudly rather than silently.
Trade-offs: More releases per change.
Risks: Silent success; overlap-window writes.
Operational Impact: Migration runbook; verification queries kept with each migration.
Security/Scalability Impact: RLS stays in force during maintenance work.
Future Migration Path: Tooling to automate expand/contract steps.
Sources: Stage 02 Q12.
Stage 03 note: a module's migration that changes a published read view must keep the view's contract (PADR-034); CI checks that every published view compiles after each migration. Backfills do not emit business events, so derived data is rebuilt from read views, not from events.
Stage 04 note: tenant-initiated data migrations (custom field type changes, promotions) follow the same discipline: per tenant, batched, verified, no business events, derived data rebuilt. A migration that writes thousands of records as ordinary edits would fire every "record updated" automation (Stage 04 Q5).
Stage 06 note: a migration that changes data visible through the API writes change-feed entries with origin `migration` (PADR-043), in batches, so outside systems learn about the change; it still emits no business events. Expand/contract also applies to the public API: a schema change never changes a published field's meaning or type within the same API major version (PADR-013 Stage 06).

---

## Proposed Decisions (Stage 03 — 2026-10-01)

### PADR-026 — Vertical extension mechanism

Status: ACCEPTED (2026-10-14, owner decision, Stage 16; the consolidated reading in claude/05e_CRM_DECISIONS_STAGE15-16.md section 4 governs where this text and its later notes differ). History: Proposed (2026-10-01). Validate with the first non-dental vertical build.
Decision:
- The core never knows a vertical exists: no vertical columns on core tables, no vertical branches in core code. Dependencies point from vertical to core only.
- A new piece of information is placed with one of five mechanisms, after the PADR-017 checks:
  - A. Core field — behaves the same in every industry (check 4).
  - B. 1:1 extension table owned by the vertical, sharing the core record's ID — a few typed, rule-bearing attributes, exactly one per core record.
  - C. Linked vertical entity with its own ID and lifecycle, referencing the core record (1:N) — a thing in its own right.
  - D. Tenant custom field (PADR-004) — one tenant's need; the platform computes nothing from it.
  - E. Existing core primitive — check 1; no new structure.
- Behaviour attaches through core events the vertical reacts to and through vertical-registered permissions. The core never calls into a vertical to compute a core value (for example, Scheduling must not ask the dental module for a booking's duration).
- Vertical entities that must be referenced generically by core capabilities (reporting, API, export, automation) use a generic core link (for example the subject link, PADR-014 amendment B), validated through the owning vertical's interface.
- Health-vertical concepts shared by several healthcare verticals (insurance coverage, TPA approvals) are placed in a health vertical layer reusable by dental, physiotherapy and others.
Problem/Context: PADR-001 requires verticals without polluting the core; PADR-016 requires module-owned tables.
Alternatives: Vertical columns on core tables (pollutes the core, blocks other verticals); per-vertical copies of core entities (duplicates scheduling); everything as custom fields (loses typing, rules and reporting); a generic metadata engine (over-engineered).
Reason: Typed, rule-bearing vertical data with one-way dependencies; the core stays testable against any vertical.
Trade-offs: Judgment needed per item; extension tables add joins.
Risks: A concept that is really generic placed in a vertical and later duplicated (Stage 03 Q1: visit type); core calls into a vertical.
Operational Impact: Architecture tests: no core-to-vertical imports; no vertical columns on core tables.
Security/Scalability Impact: Vertical tables follow PADR-003 rules (tenant_id, RLS, per-tenant uniqueness).
Future Migration Path: Promote a vertical concept to the core when a second vertical needs it (explicit change).
Sources: Stage 03 Q1, Q3b; PADR-001, PADR-016, PADR-017.
Stage 04 note: mechanism D can be promoted to B or C (or A) when many tenants independently create the same field (PADR-004 Stage 04 promotion rules). A vertical declares which of its entities accept tenant custom fields; their values are stored on the vertical's own table (PADR-016 Stage 04 note, approved 2026-10-06). Vertical attributes register in the field catalogue (PADR-036).
Stage 05 note: vertical permissions (for example clinical_record.view from the dental vertical, and a health-vertical sensitive-data permission) register in the permission catalogue in code; tenants assign them to roles but never create them (PADR-040).
Stage 06 note (API): vertical-owned entities are published as their own API resources under a vertical namespace (for example `/health/insurance-coverages`), using the same conventions (PADR-013 Stage 06); B-type extension attributes appear as a named sub-object on the core resource (for example `health { … }`), never as top-level core fields; they are omitted entirely for tenants without that vertical. A vertical never changes a core resource's fields.

### PADR-027 — Booking structure and status model

Status: ACCEPTED (2026-10-14, owner decision, Stage 16; the consolidated reading in claude/05e_CRM_DECISIONS_STAGE15-16.md section 4 governs where this text and its later notes differ). History: Proposed (2026-10-01). Validate adapter mappings in Stage 07 (done 2026-10-07, see Stage 07 note); events in Stage 08. Stage 06 refinement (2026-10-07, explicit, see note).
Decision:
- Structure: a Booking has one or more Booking Attendees (Contact, role) and one or more Booking Resource links (Resource, role). No singular contact or resource column is the only relationship. A booking type references a tenant-managed list. Capacity (for classes) is a Booking or Resource attribute. Availability checks consider every linked Resource.
- Three separate status dimensions:
  - Booking status (Scheduling, core, fixed meanings): scheduled, cancelled, held — describes the session itself.
  - Attendee status (Scheduling, core, fixed meanings): pending, confirmed, attended, no_show, cancelled — per person. Confirmation and attendance are per attendee.
  - Process / sync state (Integrations): PADR-005 states including needs_attention. Never a booking or attendee status.
- The funnel's "attended" step counts Inquiries whose linked Booking Attendee attended (links move to the attendee, PADR-014 amendment C). Attendees without an Inquiry are operational attendance, not funnel volume.
- Cancellation reason (patient, clinic, rebooked) is a core attribute, not extra statuses. Confirmation attempts ("call not reachable") are records (activities), not statuses.
- Adapter mappings (platform-owned per vendor): Unite single-patient, single-doctor appointments map to one attendee and one resource; the Unite code maps to the attendee status, and the booking status follows (CVI → attendee cancelled and booking cancelled; APH → attended, booking held). Initial Unite mapping: AAC, YTC → pending; CNR → pending plus a confirmation-attempt record; ACF → confirmed; APH → attended; NSW → no_show; CVI → cancelled.
- The raw vendor code is stored next to the mapped status on the adapter's side of the record, so mappings can be corrected and history re-mapped.
- An unknown vendor code is never mapped silently: the last known core status is kept, the booking moves to needs_attention with an unmapped-code problem, and platform operations is alerted (the mapping is platform-owned). Scheduled contract checks against the vendor sandbox should catch new codes first.
- Externally reported transitions that the core would not allow from its own UI (for example cancelled → confirmed) are accepted because the external system is authoritative, recorded, and flagged for review.
- Attendees of a group booking never see each other's data; group reminders never list other attendees.
Problem/Context: Stage 03 Q2 and Q12; the glossary's singular "a contact and a resource" failed the salon and physiotherapy paper tests.
Alternatives: One status field mixing business status and process state (collision, PADR-005 rename); one Booking per attendee grouped under a parent (duplicates time, resources and status per person; group cancellation becomes N updates); vertical extension only for groups (duplicates in every vertical with classes); mapping unknown codes to a default (silent success).
Reason: Fixed meanings for what reports and workflows count; group bookings without vertical columns; lossless, correctable vendor mappings.
Trade-offs: Link tables instead of two columns; two status levels.
Risks: Mapping errors; attendee/booking status inconsistency.
Operational Impact: Unmapped-code alert with an owner; raw code visible to support.
Security/Scalability Impact: Disclosure guard for group attendees.
Future Migration Path: Waiting lists and recurring series as later platform features.
Classification: data shape (attendee and resource link tables, three dimensions, raw code, unmapped-code handling) Build in v1 — cheap now, costly to retrofit; group-booking UI not needed for dental v1.
Sources: Stage 03 Q2, Q12; R-001 status codes; PADR-005, PADR-006.
Stage 04 note: booking type is a tenant-managed list (T); cancellation reason is platform-defined (P), because the funnel and the Stage 09 cancel-and-recreate guard compute from "rebooked". The Unite VisitType → booking type mapping is tenant-owned (each clinic sets up VisitTypes in its own Unite); the status-code mapping stays platform-owned (PADR-037).
Launch Scope note (owner decision 2026-10-07): the group-booking UI is Build for launch.
Stage 06 REFINEMENT (2026-10-07, explicit; PADR-027 is Proposed, so this is a recorded change, not an amendment of an Accepted decision): the cancellation reason (patient / clinic / rebooked, P) is recorded per Booking Attendee as well as on the Booking. An attendee who cancels from a group session that still takes place has attendee status cancelled with their own reason, while the booking status stays scheduled; the booking-level reason is used only when the session itself is cancelled. Found in the Stage 06 own-words check (physiotherapy class, explained by the mentor). The funnel and the cancel-and-recreate guard (Stage 09) read the attendee-level reason.
Stage 06 note (API): `attendees[]` and `resources[]` are collections with their own sub-resources; attendee cancellation is an action (`POST /bookings/{id}/attendees/{attendee_id}/cancel`); `external_references[]` carries `raw_status` and `sync_state` read-only (PADR-013 Stage 06).
Stage 07 note (adapter mappings validated; Stage 07 Q1 and Q3):
- The status-code mapping above stands (platform-owned); unknown codes keep the needs_attention handling; completeness is still asked of the vendor (Q-015 item 8) and checked daily against the sandbox (PADR-046).
- CVI carries no reason. When a cancelled appointment is linked to its replacement (rebook match, PADR-046), the attendee's cancellation reason is set to rebooked (link method auto-matched or staff-confirmed, audited). Otherwise the reason stays unset until staff record it; the platform never invents patient or clinic.
- An appointment that disappears from complete snapshots is NOT a cancellation: the sync state becomes `missing_in_external`, the booking and attendee statuses are unchanged, and staff confirm in Unite (PADR-046). The CRM never invents a cancellation reason for it.
- The tenant-owned VisitType → booking type mapping uses adapter-provided slots per connection; an unmapped VisitType leaves the booking type empty, keeps the raw value and alerts the tenant admin (PADR-037).
Stage 09 note: the cancel-and-recreate guard is defined in PADR-051: the automation trigger fires only on a settled cancellation (sync-origin cancellations after the PADR-046 grace hold), and the guard re-reads the attendee-level reason at execution; `rebooked` ends the run.

### PADR-028 — Contact relationships and shared contact points (resolves Q-019)

Status: ACCEPTED (2026-10-14, owner decision, Stage 16; the consolidated reading in claude/05e_CRM_DECISIONS_STAGE15-16.md section 4 governs where this text and its later notes differ). History: Proposed (2026-10-01). Authorization and disclosure rules set in Stage 05 (2026-10-06) for v1 (see Stage 05 note).
Decision:
- Three facts, three homes:
  - Shared contact point: a normalized contact point (E.164 phone, email) can be linked to several Contacts; "shared" is derived (more than one Contact has it), never stored as a flag. Inbound messages from a shared contact point are held for staff (CR-025). Core (Relationships). Build in v1.
  - Contact relationship: a Contact-to-Contact link with a platform-defined type (guardian_of, spouse_of, and others). Types that change access or disclosure (guardian_of) are platform-defined (PADR-017 check 2). A guardian relationship carries a validity end or a date-of-birth rule so it ends at majority. Core (Relationships). Design the seam now (v1 scope defers the household linking UI).
  - Household group: a derived view from relationships and shared contact points, not a stored entity. Not needed until measurements justify.
- Spouse or other adult relationships grant no access or disclosure.
- When identity is resolved but the target booking is still ambiguous ("move the appointment" with several family bookings), replies ask which booking without listing other people's bookings.
Problem/Context: Shared family phones; minors; CR-025.
Alternatives: Stored Household entity (fuzzy membership over time; nothing computed from it in v1; strongest case is household-level aggregation such as family billing or nonprofit giving); dental-only concept (guardianship and shared numbers exist in every industry); phone matching only (detects sharing but not guardianship).
Reason: Each fact has a different behaviour; guardianship is the one that changes what the platform may do.
Trade-offs: Without guardian links in v1, messages from a parent about a child go to the staff queue.
Risks: Staff queue load for family clinics (Q-028); guardian access continuing past majority when date of birth is missing.
Operational Impact: Measure shared numbers with minors during import (PADR-032) to decide Q-028.
Security/Scalability Impact: Disclosure guards; guardian access defined in Stage 05.
Future Migration Path: Guardian links in v1 if Q-028 evidence justifies; household aggregation if a vertical needs it.
Sources: Stage 03 Q4; CR-025; PADR-014.
Stage 04 note: relationship types are a platform-defined fixed set (P); tenants may change only display labels and can never map their own label onto an access-changing type. A tenant request for "carer" leads to a proposed core type authorized_representative_of (Q-034), not tenant configuration. A carer messaging from their own phone resolves to the carer, not to a shared number; what protects the patient is "spouse or other adult relationships grant no access or disclosure": automated replies cover only the sender's own records and questions about others go to staff.
Stage 05 note (v1 rules): no relationship grants access in v1. Guardians and representatives are served by staff, who verify the relationship before disclosing anything; automated messages disclose only the recipient's own data. When guardian links are built (Q-028), a guardian may receive the minor's appointment messages and act on appointments, never clinical details beyond what CR-009 allows; access ends at majority automatically and fails closed when the date of birth is missing. Representative access depends on Q-034 (legal).
Launch Scope note (owner decision 2026-10-07): the household and guardian linking UI with the guardian access rules above is Build for launch; Q-028 now sizes the staff workload rather than deciding whether to build. Authorized representative access stays blocked by Q-034 (legal).

### PADR-029 — Deletion semantics, erasure and retention (resolves the model of Q-010)

Status: ACCEPTED (2026-10-14, owner decision, Stage 16; the consolidated reading in claude/05e_CRM_DECISIONS_STAGE15-16.md section 4 governs where this text and its later notes differ). History: Proposed (2026-10-01). Legal rules: roles set in Stage 05 (PADR-042); legal basis still open and architecture-impacting (Q-025, Q-029). Backup window in Stage 14 (Q-032). Classification change APPROVED 2026-10-06 (per-entity deletion semantics Build in v1).
Decision:
- No general soft-delete column (deleted_at on every table). "Delete" means one of five operations, chosen per entity and case:
  - Status, not deletion: Bookings are cancelled; Inquiries and Deals close as lost with a reason.
  - Merge (duplicates): staff-confirmed and audited; consent merges conservatively (a withdrawal on either record wins; both histories kept); External References move to the survivor; the losing ID becomes a tombstone that redirects to the survivor; the CRM never merges anything in Unite (a duplicate there becomes a staff task).
  - Anonymize (erasure where permitted): identifying data irreversibly removed; source, campaign, date and outcome kept for counts; free text and message bodies deleted entirely; external identifiers that can re-identify (for example the Meta lead ID) removed.
  - Retention hold (a legal duty applies): kept, excluded from marketing and automations, hidden from normal lists and search, visible only to a permission-gated role; the hold end is re-evaluated from the last procedure (known from attended bookings), not stored as a fixed date.
  - Hard delete: only by purge jobs and offboarding (PADR-031).
- Erasure ledger (Platform, live database): records the erased Contact's UUID and its related record set IDs, the date, and — only if legal advice permits (Q-029) — a keyed hash (tenant-scoped secret) of normalized phone and email for import matching. Restores read the live ledger (never the restored copy) and skip erased IDs during the copy-back (PADR-021 step 4); imports check it (PADR-032). Recovery exceptions are logged without identifiers.
- Backups are never edited; the backup retention window is the erasure lag.
- Erasure covers every store in the sub-processor register (WhatsApp provider message history, files, logs until expiry, later search); the lead in the tenant's own ad account is the tenant's to delete.
- Accidental mass deletion: mass-deletion alert and the PADR-021 restore.
Problem/Context: Q-010; retention of at least 25 years from the last procedure (R-006, Stage 03 update); erasure requests; restores and imports that could resurrect erased people.
Alternatives: General soft delete (collides with per-tenant unique constraints — partial indexes needed on every table; collides with the single standard RLS policy — every feature must filter or the policy stops being standard; does not erase anything); hard delete everywhere (no undo; conflicts with retention); relying on backups expiring (erased people return on restore).
Reason: Each operation has different consequences for uniqueness, restore, attribution, rollups, external references and legal duties.
Trade-offs: No generic "undo delete"; merges are hard to reverse.
Risks: The keyed hash may itself be personal data; a merge that re-enables marketing if consent rules are skipped.
Operational Impact: Merge queue; erasure procedure across stores; ledger kept for the backup window.
Security/Scalability Impact: Erasure survives restores and imports.
Future Migration Path: Automated erasure across sub-processors.
Classification: Build in v1 (statuses, merge tombstones, erasure ledger, retention hold mechanism); retention rules Stage 05 (roles: PADR-042).
Sources: Stage 03 Q5, Q6; R-006; PADR-011, PADR-021.
Stage 04 note (custom fields):
- Each field definition carries a data classification and an erasure class. Free text and identifying types (dates, numbers, phone-like text) are always deleted. Categorical fields (dropdown, boolean) are deleted by default; a tenant may mark one "keep for counts" (for example treatment interest) within platform bounds; free text can never be marked "keep".
- Erasure also covers the typed index table (if built) and import archive rows (PADR-032), which can contain the person.
- Audit of custom field changes stores values only in a separate audit value table. Audit rows remain append-only (crm_app has no DELETE on them); only the erasure role may delete audit value rows; erasure deletes them. Exports taken earlier are the tenant's responsibility; backups keep values until the backup window (Q-032). Alternatives: no values in audit (content always lost); crypto-shredding with per-person keys (closes the backup erasure lag only if keys are stored outside database backups; needs its own key erasure discipline across restores, UAE-resident keys and key handling on merges) — Not needed until measurements justify, trigger: legal advice that the backup erasure lag is unacceptable (Q-029, Q-032).
- Archiving or purging a custom field is a status on a configuration entity, not a general soft delete (PADR-004 Stage 04).
Stage 05 note: who decides between erasure and hold, who may see held records, and what is kept even after erasure (the objection / marketing-withdrawal record) are set in PADR-042. Crypto-shredding stays Not needed until measurements justify; if triggered, keys live in the UAE key-management service (PADR-041).
Legal note (2026-10-07, verbal only — 08): the lawyer reportedly said erasure requests must be fulfilled and that Unite may hold the 25-year records, so the CRM's copy may not need a retention hold. Nothing changes until written advice arrives; a change to this decision and PADR-042 is then proposed in Stage 15.
Stage 06 note (API; Stage 06 Q5, 3.5): the API reports these operations without leaking anything across tenants. A merged ID: GET → 301 to the survivor with `code: record_merged` and `merged_into`; writes and actions → 409 `record_merged`, never applied to the survivor automatically. An erased ID: 410 `record_erased` with no personal data while the live erasure ledger holds the ID, then 404. A held record: 404 for callers without retention_hold.view. Another tenant's ID: always 404, identical to unknown, because every lookup (records, tombstones, ledger) runs inside the caller's tenant. The change feed carries `merged`, `erased` and `removed_from_scope` entries so partners fix their copies (PADR-043); erasure also asks webhook receivers, through the `erased` entry, to delete their copies, which is the tenant's contractual duty toward its integrations.
Stage 07 note (integration stores): erasure removes from the CRM the inbox rows and raw payloads for the person (PADR-045), the raw unmapped values (PADR-037), External References that can re-identify (Meta lead ID, Unite PIN copies) and message bodies; snapshot fingerprints hold no personal data. At the vendors: WhatsApp message content at Meta or a provider is deleted where the vendor offers deletion (Meta's API for this is not verified, R-014 open issue; recorded per vendor in the sub-processor register); the lead in the tenant's own Meta account and the patient in Unite remain the tenant's to handle (the CRM never deletes in a system of record, consistent with "never merges anything in Unite").
Stage 10 note: erasure also removes the WhatsApp ad click ID (`ctwa_clid`) stored with a Conversation's and an Inquiry's first-touch attribution; the ad ID and source type are kept for counts (like source and campaign). Rollups hold no personal data, so erasure needs no rollup rebuild beyond the normal dirty-key recompute; frozen commission periods keep invoice IDs and amounts only (PADR-052).
Stage 11 note (2026-10-11; search, PADR-053; Stage 11 Q2): (1) Held records: the hold transaction marks the record's search rows as held, so normal search excludes them; holders of retention_hold.view use a separate held-records search, every use audited. (2) Erasure: the record's search rows are deleted in the same transaction as the anonymization; the erasure ledger and the restore copy-back rule (live ledger wins, PADR-021 step 4, PADR-030) stop a restore from bringing the person back, and the search table is derived data rebuilt from the live database after a restore, so it cannot resurrect them either. (3) NEW — erasure name sweep: other people's records can contain the erased person's name or number in free text (a note on a spouse's Inquiry, a Task, a free-text custom field). When an erasure completes, the erasure action itself (synchronously, holding the name only in memory, never in a work item or log) searches the tenant's free text for the person's normalized name and phone numbers and gives the tenant's retention.manage holders a review list of record IDs; it never edits or deletes other people's records automatically. (4) Backups keep the name until the backup window expires (the recorded erasure lag, Q-032); nothing in backups is searchable.

### PADR-030 — Related record sets and per-tenant export format

Status: ACCEPTED (2026-10-14, owner decision, Stage 16; the consolidated reading in claude/05e_CRM_DECISIONS_STAGE15-16.md section 4 governs where this text and its later notes differ). History: Proposed (2026-10-01). Validate in Stage 14 restore drills.
Decision:
- Related record set rules (used by restore, export and erasure):
  - Owned exclusively by the record → travels with it. For a Contact: Inquiries, Deals where the Contact is primary, Booking Attendee rows, consent records, External References, contact-point links, relationship links whose other end exists, Tasks.
  - Shared → its own unit: Conversation (belongs to a channel identity), Company, multi-party Deals. Contact deletion never cascades into shared records.
  - Configuration and Resources → referenced by stable ID; a missing reference is an explicit recovery decision, never an invented record.
  - Derived → rebuilt: rollups, caches, service relationship projection (PADR-033), later search.
  - Audit → append-only; never deleted by the application; a restore appends its own entries.
  - Externally owned fields → re-fetched from the system of record after a restore.
  - Erased IDs → skipped (live erasure ledger wins): accidental deletion can be repaired; intentional erasure must survive a restore.
- Restore scope = the incident difference, not one record's graph.
- Per-tenant export format: one file per entity type, machine-readable and documented, stable UUIDs with references as IDs; includes custom field definitions and values, configuration (stages, roles, lists), a file manifest with the files, External References, consent and audit history; a schema version; row counts and a checksum per file for verification. The same format serves restore, move to its own database, and offboarding.
Problem/Context: PADR-021 step 4 and export needed a defined set.
Alternatives: Cascade everything from the Contact (drags shared Conversations and other people's data); restore only deleted rows (loses dependents); vendor-specific dump (not portable, not verifiable).
Reason: Complete, verifiable restores and exports that respect shared records and erasure.
Trade-offs: Set definitions to maintain per entity.
Risks: New entities added without a set rule.
Operational Impact: Set definition checked when a new table is added; restore drills.
Security/Scalability Impact: Export delivered through the file gate (PADR-020).
Future Migration Path: Automated restore and move tooling.
Classification: set rules Build in v1 (restore depends on them); minimal per-tenant export Build in v1 (approved 2026-10-06).
Sources: Stage 03 Q8; PADR-021.
Stage 04 note: custom field values travel with their record (they live on the owning table). The export includes field definition versions, retired options with their labels and archived fields; values carry option IDs and labels. The typed index table is derived data (rebuilt, never copied back). Audit value rows (PADR-029 Stage 04) travel with audit history and are skipped for erased IDs. Raw unmapped values (PADR-037) travel with their record.
Stage 06 note: the export uses the same field names and representations as the public API (PADR-013 Stage 06), so one documented contract serves both. Idempotency records and change-feed entries are not exported (operational, short-lived); webhook subscriptions and service clients are exported as configuration without their secrets.
Stage 07 note: snapshot fingerprints, polling schedules and processed inbox rows are operational or derived (not exported, rebuilt after restore); external operation records (PADR-047) and connection configuration (without credentials) are exported with their bookings and configuration; the WhatsApp template registry is configuration (re-synced from Meta after a restore).

### PADR-031 — Tenant lifecycle states and offboarding (proposes an answer to Q-026)

Status: ACCEPTED (2026-10-14, owner decision, Stage 16; the consolidated reading in claude/05e_CRM_DECISIONS_STAGE15-16.md section 4 governs where this text and its later notes differ). History: Proposed (2026-10-01). Process in Stage 16; legal holds in Stage 05 (PADR-042: legal hold confirmed by counsel; tenant decides).
Decision:
- Lifecycle states: provisioning → active ⇄ suspended → offboarding → deleted.
  - Suspended (for example non-payment): tenant admin keeps read-only access and export; other logins blocked; API tokens rejected; workers paused; inbound messages accepted and stored with no automations; queued sends held and, on reactivation, sent only if the appointment is still in the future, at most once (CR-031 rule); a reconciliation poll catches up on resume.
  - Offboarding: normal activity stopped; export and deletion workflow allowed.
  - Deleted: tenant tombstone kept; tenant ID never reused; the tombstone blocks any restore or re-provisioning of that tenant from backups until they expire.
- Maintenance is a per-tenant mode (flag), orthogonal to the lifecycle state.
- One per-tenant pause primitive is used by maintenance mode, suspension and connection health.
- Offboarding steps: (1) verified request and legal-hold check; (2) agreed freeze; (3) export (PADR-030) delivered through the file gate; (4) the tenant's authorized admin confirms receipt and checksum, then a waiting period; (5) full deletion across every store in the sub-processor register, release (not deletion) of the tenant's WhatsApp number and deregistration of provider webhooks, revocation of Unite and other credentials, tenant tombstone. Retention is met by the export held by the tenant (the health facility) and by the system of record; the platform keeps nothing after exit except a legal hold confirmed by counsel.
Problem/Context: Q-026; non-payment; tenants leaving; retention duty held by the health facility.
Alternatives: Maintenance as a lifecycle state (cannot restore a suspended tenant); block all logins when suspended (holds data hostage); platform retains restricted data after exit (no contract or role to hold it); delete where tenant_id = X (misses sub-processors, webhooks, backups).
Reason: Commercial states without harming patients; offboarding that ends with nothing left and nothing resurrectable.
Trade-offs: More states and a manual runbook to drill.
Risks: Webhooks left pointing at a deleted tenant (patients' messages lost); deleting before the tenant confirmed the export.
Operational Impact: Offboarding runbook with a human gate.
Security/Scalability Impact: Credentials revoked; nothing retained after exit.
Future Migration Path: Automated offboarding tooling.
Classification: states and pause primitive Build in v1; offboarding as a documented, tested manual runbook Build in v1; automated offboarding Design the seam now.
Sources: Stage 03 Q7; PADR-021; R-006.
Stage 05 note: the per-tenant pause primitive is also the first containment step in incidents (PADR-023 Stage 05 amendments); setting it requires no access to patient data and is audited.
Launch Scope note (owner decision 2026-10-07): automated offboarding tooling is Build for launch; the human gate (step 4) stays.
Stage 06 note (API by state): suspended → service-client tokens rejected with 403 `tenant_suspended` (the tenant admin's read-only access and export use the UI session); outbound webhooks paused and the change feed keeps recording, so partners catch up after reactivation; maintenance mode → API writes rejected with 503 and `Retry-After` (reads allowed); offboarding → all service clients disabled, webhook subscriptions removed at step 5; deleted → 404 for everything (the tenant tombstone is never revealed through the API).
Stage 07 note (step 5 detailed for integrations): remove the tenant's entries from the global routing table (PADR-045) so a later notification for that Page or number is parked, never routed to a deleted tenant; unsubscribe the platform's app from the tenant's Pages; for WhatsApp, release the number to the tenant (migration to the tenant's chosen provider or deregistration from the platform's Cloud API setup, coordinated with the tenant, PADR-048) — never deleting the number or its WhatsApp Business account; revoke Unite credentials and stop polling. While suspended: inbound webhooks are still accepted into the inbox (never rejected, so the vendor does not drop them after its retry period) and processed without automations; Unite polling resumes with a confirmation sweep on reactivation.
Stage 08 note (pause primitive and work items): each work kind declares whether it runs while its tenant is paused. Paused (held, not claimed, retry clock stopped): outbound sends, external writes, polling, automation timers, outbound webhook deliveries, inbox processing. Still running: the change-feed sequencer (the feed keeps recording, PADR-043), inbound acceptance (synchronous, PADR-045) and purge or export jobs started by offboarding. On resume, held items are re-evaluated: expired items (a reminder for a past appointment, a confirmation no longer useful, CR-031) are dropped and logged on the timeline; the rest run in priority order with fairness, so a returning tenant does not flood the workers.

### PADR-032 — Data migration from previous systems (model for Q-020)

Status: ACCEPTED (2026-10-14, owner decision, Stage 16; the consolidated reading in claude/05e_CRM_DECISIONS_STAGE15-16.md section 4 governs where this text and its later notes differ). History: Proposed (2026-10-01). Scope and go-live threshold with the tenant (Q-020, Q-031).
Decision:
- A previous CRM's lead becomes a Contact plus an Inquiry. Contacts are deduplicated; Inquiries never are (each interest is separate). Stages map to the core open/won/lost categories; assignees map to Memberships.
- Strong match for automatic merge requires all of: the normalized phone is one-to-one (exactly one record on each side has it, nobody else in either source shares it); the normalized full name matches exactly; date of birth agrees where both sides have it. A PIN match is strong only within the same connection; a PIN mismatch does not prove two people are different. Everything else goes to the import review queue.
- Import review queue: named owner, aging alert; its size is a go-live readiness criterion agreed with the tenant; marketing sends are deduplicated per contact point while duplicates are unresolved. Its size also measures shared-phone families for Q-028.
- Attribution: source values are preserved with provenance imported:<source system>, mapped onto the core source list, reported split by provenance; unmappable values become Unknown (PADR-014 amendment D).
- Unmapped fields go through the PADR-017 checks; the rest are kept only in a read-only import archive (the raw source row), never as live custom fields.
- The import checks the erasure ledger, excludes contacts without recorded consent from marketing (CR-032), is checked against quotas before starting and runs in batches (PADR-022).
Problem/Context: Ledsak leads and Unite patients overlap; many phones are shared; Ledsak data has known quality issues (R-003).
Alternatives: Merge on phone alone (merges family members); merge leads rather than Contacts (loses a second interest and its attribution); discard all previous attribution (loses real history — strongest case for discarding: unknown meaning of the source field, which may be last touch or overwritten, would silently change a core metric definition); import every field as a custom field (imports the old system's mess).
Reason: Conservative identity, honest attribution, clean core.
Trade-offs: Staff review workload; some history kept only in the archive.
Risks: Unresolved duplicates cause double reminders and split history; Ledsak source semantics unknown (Q-031).
Operational Impact: Review queue ownership; readiness threshold before cutover.
Security/Scalability Impact: Import archive under the same isolation and residency rules.
Future Migration Path: Reusable importers per source system.
Classification: Build in v1 (go-live import is in v1 scope).
Sources: Stage 03 Q9; R-003; CR-022, CR-032.
Stage 04 note: mapping of source fields into custom fields is a tenant-owned mapping confirmed by the tenant admin (PADR-037). A previous system's free-text "referred by" values are mapped by staff, one distinct string at a time, to a Referrer Contact or Company (PADR-014 Stage 04 note); strings are never auto-matched to Contacts; anything unmapped stays in the import archive. Import archive rows are covered by erasure (PADR-029 Stage 04).
Stage 05 note: imports also honour recorded objections and marketing withdrawals kept under PADR-042, so an erased or objecting person is never re-contacted after a re-import.
Stage 06 note: imports run as asynchronous bulk jobs through the same public API rules (quota check before start, per-row results, idempotent re-run by import batch ID); imported records write change-feed entries with origin `import` and emit no business events or automations.
Stage 11 RECORDED CHANGE (2026-10-10; PADR-032 is Proposed, so this is a recorded change, not an amendment of an Accepted decision): Unite states the patient PIN is unique only within each clinic (Q-015 answer, resolves Q-008). "A PIN match is strong only within the same connection" becomes "within the same connection and the same Unite clinic ID". Unite's PatientSearch returns date of birth, so the strong-match rule's date-of-birth check can be applied to Unite patients at import. Unite's PatientSearch also accepts an Emirates ID; the CRM does not store Emirates IDs and does not use that search path at launch (mentor default; an identifying national number adds risk with no recorded need).

### PADR-033 — Relationship data for authorization scopes (service relationship)

Status: ACCEPTED (2026-10-14, owner decision, Stage 16; the consolidated reading in claude/05e_CRM_DECISIONS_STAGE15-16.md section 4 governs where this text and its later notes differ). History: Proposed (2026-10-01). Authorization rules set in Stage 05 (2026-10-06): seam in v1; rules below apply when built.
Decision:
- A core service relationship (Resource, Contact, source booking_derived / staff_assigned, valid_from, valid_until) is a stored projection owned by Identity & Access, built from Scheduling's published Booking events; staff-assigned entries feed the same table. Scheduling does not know it exists.
- Validity: while the Contact has a future booking with that Resource, or for N months after the last attended one; N is a platform-bounded, versioned tenant parameter; valid_until is compared at access time (no expiry job); a cancelled booking with no history ends it.
- A Resource that is a person is linked to a Membership (or explicitly marked "no CRM user"); without the link the doctor sees nothing and nobody finds out.
- Generic: agent–client, stylist–client, doctor–patient. The dental vertical adds only the permission that uses it (clinical_record.view).
- Lag: when the relationship has not arrived yet, access fails closed with an explanation and a "refresh from the system of record" action; the urgent case is break-glass (PADR-007, PADR-023).
- The projection is derived data: rebuilt after restores and on demand.
Problem/Context: PADR-007 relationship scope ("patients a doctor treats"); bookings arrive by polling.
Alternatives: Manual care teams only (stale, workload); derive at query time from Bookings (strongest case: always consistent, no extra table — rejected because the scope filter runs inside every list, search, report and export, joins another module's tables, and still inherits the polling lag).
Reason: Fast scope checks within module boundaries; rebuildable.
Trade-offs: Projection to maintain; lag bounded by polling.
Risks: Missing Resource-to-Membership links; relationship continuing after reassignment until valid_until.
Operational Impact: Setup check for Resource-to-Membership links.
Security/Scalability Impact: Fail closed for health data.
Future Migration Path: Richer care-team models if a vertical needs them.
Classification: Design the seam now (Resource-to-Membership link and projection shape); build when doctors use the CRM (Q-030).
Sources: Stage 03 Q10 (explained by the mentor); PADR-007, PADR-016.
Stage 04 note: N controls access, not a metric. Unlike PADR-038, the current value always applies at access time (security cannot follow history); changes are audited.
Stage 05 note: the relationship scope is a platform-defined scope type assigned on the role assignment (PADR-040). Break-glass for the lag case, when built, is a temporary scope grant on the existing Membership (PADR-007 Stage 05 note) — built together with this projection, not before.
Launch Scope note (owner decision 2026-10-07): the projection, the relationship scope and break-glass are Build for launch (Q-030 now decides configuration for the first tenant, not whether to build).
Stage 07 note: the "refresh from the system of record" action is a targeted poll of the near window for that Location (PADR-046), rate-limited per connection; the lag it bridges is the polling interval (about 5 minutes for the near window).

### PADR-034 — How Reporting reads other modules' data

Status: ACCEPTED (2026-10-08, owner decision "Yes" to the Stage 10 recommendations). History: Proposed (2026-10-01). Validate in Stage 08 (events) and Stage 10 (analytics). Stage 08 (2026-10-07): events side validated (freshness signal only, see Stage 08 note); analytics side still Stage 10.
Decision:
- Each module publishes documented, versioned read views (stable query contracts). Reporting's rollup jobs read only those views, on the replica. This is the data source for all rollups and every rebuild.
- Events are a freshness signal only: they tell Reporting which keys to recompute; the recompute reads the views. A scheduled full recompute repairs anything missed.
- A module's migration keeps its published views' contracts; CI checks every published view compiles after each migration.
- Rollup freshness has an absence-of-success alert; dashboards show "data as of".
- Full event-driven reporting projections: Not needed until measurements justify.
Problem/Context: PADR-016 "published data only"; PADR-012 recomputable rollups; PADR-021 restore marker.
Alternatives: Direct joins across modules' tables on the replica (couples Reporting to internals; breaks when a column is dropped; only an absence-of-success alert would notice); event-built projections only (strongest case: isolation and independence from schema changes — rejected because restore-marked writes and backfills emit no events, so restored records silently vanish from the funnel, and rebuilding past periods would need a permanent event log, since the outbox is not one).
Reason: Only a state-based contract allows rebuilding derived data after the event stream was intentionally silent.
Trade-offs: Views to maintain per module.
Risks: Views becoming a back door to internals; heavy view queries.
Operational Impact: View contract tests; rollup freshness alert.
Security/Scalability Impact: Views run under tenant context and RLS.
Future Migration Path: Event-driven projections or an analytics store when measurements justify.
Classification: Build in v1.
Sources: Stage 03 Q11; PADR-012, PADR-016, PADR-021, PADR-025.
Stage 04 note: each module publishes a custom-field read view (tenant_id, entity_type, record_id, field_id, typed value columns, option_id), computed in v1 from JSONB plus Platform's published definitions view (including retired options and their labels). Raw JSONB is never exposed: that would make the storage format the public contract (the "back door to internals" risk above). Its strongest case — a contract that never changes when tenants add fields — is outweighed because every consumer would then type values, filter archived and erased values and resolve labels. Rebuilds read stored outcomes and parameter versions, never re-deriving them (PADR-038). Rollups broken down by a field respect its visibility (PADR-036).
Stage 06 note: the same lesson applies outside the platform. The public change feed (PADR-043) is a state-change contract written by every write including restores, migrations and imports, never a stream of business events, so outside systems cannot silently miss records the way event-built rollups would.
Stage 08 note: confirmed — Reporting consumes business events only as freshness signals (which keys to recompute) and reads published read views; restores, migrations and imports emit no business events, so the scheduled full recompute and the rebuild after restore remain the safety net (PADR-016 Stage 08 note).
Stage 10 note (2026-10-08): the analytics side is VALIDATED (Stage 10 Q1 and Q2) and detailed in PADR-052: recomputes read published views on the replica only after it has replayed the item's `target_lsn`; no-op writes dirty nothing; one pending recompute per key; nightly recompute of recent periods and full rebuilds after restore, backfill, migration, parameter change or definition change. Automation publishes a run-facts read view (PADR-051). RECOMMENDED FOR ACCEPTANCE (owner decision, 10).

---

