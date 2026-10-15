> Re-organized on 2026-10-14 (Stage 16, explicit structure change, not silent). This file holds PADR-049 to PADR-053, the v1 Scope Classification, the v1 Feature Scope, the Launch Scope Decision and the Observability and Testing Principles with every stage addition up to Stage 11, moved verbatim from claude/05_CRM_ARCHITECTURE_DECISIONS.md (Part 1, retired in Stage 16 because it exceeded the full-read limit). Only the Status lines of the decisions accepted on 2026-10-13/14 were changed. Read the index claude/05_CRM_DECISIONS_INDEX.md first. Later notes in claude/05_CRM_ARCHITECTURE_DECISIONS_PART2.md (Stages 12–14) and claude/05e_CRM_DECISIONS_STAGE15-16.md (Stages 15–16) are the later record and override this file where they differ.

## Proposed Decisions (Stage 08 — 2026-10-07)

Note: Stage 08 ran in fast mode under the owner's standing instruction of 2026-10-07. Two own-words questions were asked: Q1 (a worker crashes after sending a Unite create, 3/4) and Q2 (a slow webhook receiver on shared workers, 2.5/4). Everything else is mentor default, not tested. Values are confirmed in Stage 13 (Q-039).

### PADR-049 — Asynchronous work: PostgreSQL work queue, claim and lease, fairness, delivery semantics (resolves Q-013)

Status: ACCEPTED (2026-10-08, owner decision: "yes" to all recommended decisions, Stage 10 owner decisions). History: Proposed (2026-10-07). RECOMMENDED FOR ACCEPTANCE (owner decision, 10). Core tested in Stage 08 Q1 (3/4) and Q2 (2.5/4, worker-pool isolation); details mentor default.
Decision:
- One mechanism for all dispatcher-discovered work: a Platform-owned, tenant-scoped work table in the same PostgreSQL database. Kinds covered: outbox business sends, change-feed sequencing (PADR-043), outbound webhook deliveries (PADR-050), inbox processing (PADR-045), Unite polls and sweeps (PADR-046), external operations (PADR-047), the Meta reconciliation sweep, WhatsApp delivery-status updates (PADR-048), deferred and held messages (PADR-035, CR-031), automation timers (PADR-009) and bulk jobs (imports, exports, migrations, parameter-change closes).
- Work items hold metadata only: tenant_id, kind, pool, priority class, ordering key, not_before, drop_after (expiry), state (ready / claimed / done / failed / dead / dropped), attempt, claimed_by, lease_until, last error code, correlation ID, the requesting Membership ID where a user started it, and a reference to the owning module's record (the operation record, inbox row, outbox message). The owning module keeps its own data (PADR-016); the work item never stores message contents or credentials.
- Enqueue: the work item is inserted in the same transaction as the business change (transactional outbox, PADR-005). A failed transaction leaves no work; a committed one cannot lose it.
- Discovery and claim (PADR-019): the dispatcher (crm_dispatcher) selects due, ready items for one pool with `FOR UPDATE SKIP LOCKED` (R-015), at most a few per tenant per round (fairness) and in priority order, sets them claimed with `lease_until` and an incremented attempt number, and commits. Workers then process each item in a new transaction under the item's tenant (SET LOCAL, normal RLS).
- Lease: a crashed or stalled worker's item becomes claimable again when its lease expires; long jobs renew their lease (heartbeat). Fencing: completion, failure and rescheduling update the item only `WHERE attempt = <the attempt this worker claimed>`, so a worker whose lease expired cannot overwrite the outcome of the worker that took over.
- Ordering key: items with the same ordering key run one at a time. A partial unique index allows at most one claimed item per (tenant_id, ordering_key), so concurrent claims of a cancel and a reschedule for the same appointment are impossible, not merely unlikely (PADR-047). Used for: external record (operations), connection + window (polls), tenant feed (sequencer).
- Worker pools (bulkheads): (a) external writes and transactional messaging, (b) polling, inbox, sequencer, delivery status, (c) outbound webhooks, (d) bulk. Each pool claims only its kinds, with its own worker count, so a slow or failing family cannot starve another (Stage 08 Q2). Priority classes P0–P3 inside each pool (PADR-022 Stage 08 note); per-tenant in-flight caps per pool; vendor rate limiters per connection (PADR-022 Stage 07 note).
- Delivery semantics: at-least-once. A job can run twice (a worker may finish the work and die before recording it). Therefore:
  - internal consumers are idempotent by event ID (processed-events record in the same transaction as the effect, PADR-016 Stage 08 note);
  - external effects follow PADR-005 Stage 08: commit `submitting` before the call; use the vendor's own ID as proof where one exists (WhatsApp message ID, Meta lead ID); otherwise reconcile before resending (PADR-047);
  - consumers never rely on order across records; they compare record versions.
- Not-before and expiry: not_before implements deferred messages, CR-031 held sends, the PADR-046 grace hold, timers and retry backoff. drop_after makes items whose purpose has passed (a reminder after the appointment, a confirmation no longer useful) end as `dropped`, logged on the per-booking timeline, never sent late.
- Retries: exponential backoff with full jitter per kind, honouring a vendor's Retry-After; non-retryable errors (validation, permission, 4xx other than 408/409/425/429) fail at once; after the kind's maximum attempts the item becomes `dead`.
- Dead letters with owners: every kind names who must act on a dead item — booking-related kinds (operations, transactional sends, unresolved inbox items) → the clinic's needs_attention queue (tenant role with booking permissions); platform kinds (sequencer, polls, sweeps, parked items) → platform operations; tenant integrations (webhook deliveries) → the tenant admin (PADR-050). A dead item is never deleted silently; it can be retried after repair by its owner (audited).
- Pause primitive (PADR-031): each kind declares whether it runs while its tenant is paused; paused items are held with their retry clock stopped and re-evaluated on resume (expired ones dropped and logged).
- Restore, migration, import, parameter change: they create feed entries but no business events and no business sends (PADR-016 Stage 08 note), so no work items for automations or messages exist to be ignored.
- User-started work re-checks Membership and permission at delivery (PADR-039).
- Housekeeping: done and dropped items are deleted after a short retention (mentor default 7 days; dead items kept until resolved); batch deletion so the table stays small and vacuum keeps up (values Stage 13).
- Library: a maintained PostgreSQL-backed job library may implement this if it meets every rule above (SKIP LOCKED claims, leases with fencing, per-tenant fairness, ordering keys, not-before and expiry, pools); chosen in Stage 13/16 against this list. No product was evaluated in Stage 08.
Problem/Context: Q-013. Every kind of background work in PADR-005, 035, 043, 045–048 and 009 is discovered across tenants and processed per tenant; work must never be lost (it is created with the business change), never run twice in parallel for the same external record, never let one tenant or one slow receiver delay another tenant's confirmations, and never act for a removed user.
Alternatives: (1) External broker (for example RabbitMQ, a cloud queue service or Kafka) fed by an outbox relay — strongest case: independent scaling, mature consumer tooling, very high throughput, and the database freed from queue churn; rejected for launch because a relay is still needed (a broker cannot join the PostgreSQL transaction), it adds a second store that must sit in the UAE, enter the sub-processor register and carry tenant isolation (PADR-020, PADR-024), and the rules that matter here (not-before, expiry, per-record ordering, per-tenant fairness, pause primitive) are queries over rows that brokers express poorly; volume is tens of items per second, not tens of thousands. (2) PostgreSQL LISTEN/NOTIFY alone — not durable (notifications are lost when no listener is connected); may be used only as a wake-up hint on top of the table. (3) Advisory locks for claiming — not adopted: the row lock plus lease and fencing columns already give claim, crash recovery and auditability in the data itself; not researched further. (4) A separate table and poller per kind — duplicates claim, lease, fairness and pause logic eight times. (5) An in-memory scheduler in each process — loses work on restart.
Reason: Work and the change that causes it commit together; one claim mechanism gives every kind leases, fairness, ordering, expiry and pause handling; isolation and residency need nothing new.
Trade-offs: Queue churn on the main database (inserts, updates, deletes, vacuum); claim latency in the order of the dispatcher's polling interval (mentor default 1 second, with LISTEN/NOTIFY as an optional wake-up); throughput bounded by one PostgreSQL primary.
Risks: Table bloat if housekeeping or vacuum falls behind; a lease shorter than a slow vendor call (two workers then act — fencing protects the record, the reconcile-first rule protects the vendor side); a kind added without declaring pool, ordering key, expiry, pause behaviour and dead-letter owner (CI check on the kind registry).
Operational Impact: Per pool, kind and tenant: oldest due item age, claimed items with expired leases, dead items by owner, dropped counts; absence-of-success alerts for the sequencer and pollers; runbook for retrying dead items.
Security/Scalability Impact: crm_dispatcher sees identifiers and claim columns only (PADR-019 Stage 08 refinement); processing always under RLS; scale path: more workers per pool, then partitioning the work table by pool, then a broker behind the dispatcher interface.
Future Migration Path: Not needed until measurements justify — a broker or managed queue behind the same dispatcher interface (the work table becomes the outbox it relays from). Triggers: sustained claim latency or work-table write load measurably harming transactional queries on the primary, or throughput beyond what tuned workers and partitioning sustain (thresholds set in Stage 13).
Classification: Build for launch (all of the above). Not needed until measurements justify: external broker or managed queue; partitioning of the work table.
Sources: Stage 08 Q1, Q2; R-015 (PostgreSQL 18 locking clause; Standard Webhooks delivery guidance); PADR-005, PADR-016, PADR-019, PADR-022, PADR-031, PADR-039, PADR-043, PADR-045–048.
Stage 09 note: workflow timers are work kind `workflow_timer` (pool b, P1), with `drop_after` derived from each step's purpose and `not_before` re-computed when an anchored date field changes; due steps enqueue their action in the action's own pool (PADR-051). The trigger and action registry gets the same CI check as the work-kind registry.
Stage 10 note: new work kinds `rollup_recompute` (pool d, P2, one pending item per rollup key, carries `target_lsn`) and `rollup_rebuild` (pool d, P3, per tenant). The Stage 10 carry-over wording in 10 ("bulk or polling pool") is corrected to pool (d) only (inconsistency found at the start of Stage 10).

### PADR-050 — Outbound webhook delivery

Status: ACCEPTED (2026-10-08, owner decision: "yes" to all recommended decisions, Stage 10 owner decisions). History: Proposed (2026-10-07). RECOMMENDED FOR ACCEPTANCE (owner decision, 10). Core tested in Stage 08 Q2 (2.5/4); details mentor default following the Standard Webhooks specification (R-015). Completes the delivery part of PADR-043.
Decision:
- One delivery item per (subscription, change entry), created when the entry is sequenced, in pool (c) of PADR-049; payload thin (PADR-043) with a `webhook-id` that stays the same across retries and a fresh `webhook-timestamp` and signature per attempt.
- Request timeout 15 seconds (low end of the specification's 15–30 s recommendation); a slower response counts as a failure. Receivers are told to acknowledge quickly and process asynchronously.
- Isolation: per-endpoint in-flight limit (mentor default 2) and per-endpoint rate; per-tenant cap across its endpoints; the webhook pool is separate from transactional work, so no receiver can delay booking writes or patient messages (Stage 08 Q2).
- Response handling: 2xx success; 3xx failure (redirects are never followed); 410 Gone → endpoint disabled and the tenant admin notified; 429, 502, 503, 504 → slow down that endpoint only, honouring Retry-After; other 4xx/5xx, timeouts and connection errors → failure and retry.
- Retries: exponential backoff with jitter over about 3 days (schedule similar to the specification's example: seconds, minutes, then hours), then the delivery is `dead` (dead-letter owner: tenant admin).
- Endpoint health states: healthy → failing (after consecutive failures, mentor default 5; tenant admin notified, endpoint latency and error shown) → paused (after failures for the whole retry period, about 3 days; tenant admin notified; new deliveries not created while paused) → re-enabled by the tenant admin. After re-enabling, the receiver catches up from the change feed (the source of truth); dead deliveries can be replayed from the delivery list within the feed retention window.
- Latency is a health signal: per-endpoint p95 response time shown to the tenant admin, with a slow-endpoint notice, because a slow receiver that still answers 200 never trips failure counts.
- Ordering: not guaranteed; each delivery carries the entry's `version`; receivers keep the newest.
- Tenant pause, maintenance, suspension: deliveries held (not attempted, retry clock stopped, not counted as failures); the feed keeps recording; on resume held deliveries run with fairness. Offboarding removes subscriptions (PADR-031).
- Security: HTTPS only; server-side request forgery protection through an egress filter (private, loopback, link-local and metadata addresses refused; resolved address checked at every delivery; no redirects); signing per PADR-043 and PADR-041; deliveries leave from the UAE region; delivery logs hold no personal data.
- Tenant admin view: endpoint state, recent deliveries (entry, status code, latency, attempt), dead deliveries with replay, test-ping, signing key rotation (PADR-043).
Problem/Context: PADR-043 left delivery mechanics to Stage 08; tenant receivers are outside the platform's control and may be down, slow, misconfigured or malicious (internal-network URLs).
Alternatives: Shared worker pool with only a per-tenant cap (Stage 08 Q2 answer — protects other tenants but not the same tenant's other endpoints, and not transactional work if pools are shared); long timeouts (30 s or more) with failure counting only (a slow-but-successful receiver holds workers indefinitely and is never detected); unlimited retries (dead receivers accumulate work forever); disabling an endpoint after the first failures (brief receiver outages lose deliveries; the feed would recover them, but tenants experience it as unreliable); ordered delivery per endpoint (one failing delivery blocks all later ones; thin payloads plus versions make order unnecessary).
Reason: Contain every receiver failure to its own endpoint; tell the tenant admin early; keep the feed as the recovery path so pausing is safe.
Trade-offs: Receivers must handle duplicates and out-of-order deliveries (documented; Standard Webhooks practice); per-endpoint state and limits to operate.
Risks: Tenant admins ignoring failing-endpoint notices (the feed still protects data completeness; the integration owner on the service client is also notified); egress filter misconfiguration (tested in CI).
Operational Impact: Per-endpoint health and latency dashboard for tenant admins; platform alert only when many endpoints fail at once (a platform-side fault).
Security/Scalability Impact: SSRF protection; no personal data in transit to receivers; isolation per endpoint and tenant.
Future Migration Path: Static egress IP addresses for receivers behind firewalls (Design the seam now: route webhook egress through one egress point); streaming delivery (PADR-043 seam).
Classification: Build for launch (all of the above). Design the seam now: static egress IPs. Not needed until measurements justify: streaming delivery.
Sources: Stage 08 Q2; R-015 (Standard Webhooks specification: retries over days with backoff and jitter, timeout 15–30 s, 410 disables, throttle on 429/502/504, SSRF protection, manual replay); PADR-020, PADR-031, PADR-041, PADR-043, PADR-049.

---

## Proposed Decisions (Stage 09 — 2026-10-07)

Note: Stage 09 ran in fast mode under the owner's standing instruction of 2026-10-07. Two own-words questions were asked: Q1 (a reminder timer after the appointment moved in Unite, 3/4) and Q2 (two workflows that feed each other, 2.5/4). Everything else is mentor default, not tested. Values are confirmed in Stage 13 (Q-039). No external research was needed: the decision rests on recorded decisions (PADR-009, 016, 027, 035, 036, 040, 046, 048, 049) and general workflow-engine practice, not on a changing vendor fact.

### PADR-051 — Workflow runtime: versions, triggers, time, idempotent steps, loop protection, permissions

Status: ACCEPTED (2026-10-08, owner decision: "yes" to all recommended decisions, Stage 10 owner decisions). History: Proposed (2026-10-07). RECOMMENDED FOR ACCEPTANCE together with PADR-009 (owner decision, 10). Core tested in Stage 09 Q1 (time anchored to a field, 3/4) and Q2 (loop protection, 2.5/4); details mentor default. Completes the design of PADR-009.
Decision:
- Definitions and versions:
  - A workflow is tenant configuration composed only from platform-defined parts (PADR-017 check 5): one trigger, conditions, steps (actions, waits, branches, exits). No tenant code, scripts, formulas or HTTP calls.
  - Workflow states: draft → published → paused → archived. Publishing creates an immutable version; every run is pinned to the version it started on.
  - Editing a published workflow publishes a new version. In-flight runs continue on their own version by default; at publish the admin may choose "cancel in-flight runs" (remaining steps dropped and logged on each run). Moving in-flight runs onto a new version is not offered.
  - Pausing a workflow stops new runs and holds waiting runs at their next step; on resume, held steps are re-evaluated by their guard and expired ones are dropped and logged.
- Triggers (platform-defined catalogue, registered in code by core and vertical modules, like permissions):
  - Examples: record created; stage changed; field changed (through the field catalogue, PADR-036); Booking scheduled, time changed, cancelled (settled, see below); attendee status changed; confirmation attempt recorded (CR-042); inbound message received; Task overdue; scheduled time relative to a date field.
  - Triggers come only from business events (PADR-016 Stage 08). Restore, migration, import and parameter_change origins emit none, so they start nothing. A replayed idempotent API request creates nothing and starts nothing (PADR-013 Stage 06).
  - A write that changes nothing (same values) emits no business event and does not increase the record version. "Changed to X" triggers fire only on a real transition.
  - The Automation consumer reads current state through the owning module's interface, never the event body. It compares the record version it read with the event's version, so a late or repeated event cannot start a run on stale data.
  - Run starts are deduplicated: unique (workflow version, trigger event ID); by default at most one active run per (workflow, record), so two events for one record cannot start two parallel runs. A workflow may opt in to one run per triggering event where that is the meaning (for example each inbound message).
- Conditions: field references through the field catalogue with type-aware operators (PADR-036, PADR-004). A condition on an archived, purged or missing field fails closed: the run stops in state `blocked` and the workflow owner is notified. It is never evaluated as empty (PADR-009 Stage 04).
- Actions (platform-defined catalogue):
  - Create Task; assign; change stage or a field through the owning module's command; send a message through Messaging; notify staff; add or remove a tag or list membership; exit.
  - Every action writes through the owning module's interface with origin `automation` and the run's causation data.
  - There is no export action and no HTTP action. Tenants who need outside reactions subscribe to signed webhooks (PADR-043, PADR-050).
- Time:
  - Waits are PADR-049 work items (kind `workflow_timer`, pool b, P1), with per-tenant fairness and the pause primitive. A timer's due step then enqueues its action in the pool that action belongs to (a message send goes to pool a).
  - Wait types: fixed duration; until a time anchored to a date field (for example 24 h before the Booking's start); until an event, with a timeout.
  - Anchored waits store the anchor (field reference plus offset), not a fixed time. When the anchor field changes, the waiting work item gets a new `not_before` in the same transaction as the reaction to the change (prevention, Stage 09 Q1).
  - Every step's `drop_after` derives from its purpose (a reminder's is the appointment start). An expired step is dropped and logged on the run and the per-booking timeline, never executed late (PADR-049).
  - Event-based exits end waiting runs early (fast path). Guard checks at wake-up, before every action, re-read current state and recompute anchors (safety net). The guard checks: record still eligible, anchor time, booking and attendee status, sync state, consent and effective category, retention hold, merge or erasure, and tenant and workflow pause. A guard that finds the anchor moved later goes back to sleep; if the purpose is gone it exits with a logged reason.
  - The engine reads time only through a platform clock interface, so tests run on a controllable clock.
- Idempotent steps:
  - Steps run at least once (PADR-049). Each step has an execution key (run ID, step ID, plus the anchor value for anchored sends), passed as an idempotency key to the owning module's command.
  - Messaging, Tasks and field updates deduplicate on that key, so a retry never sends twice or creates two Tasks. A genuinely new slot (the appointment moved) gets a new key.
  - External effects keep PADR-005 Stage 08 rules: attempt recorded before the provider call, provider message ID as proof.
- Loop protection (Stage 09 Q2), layered from prevention to containment:
  1. Automation-origin changes do not trigger workflows by default (recorded PADR-009 rule). A workflow may opt in to react to automation changes only through a platform permission (`workflows.publish_chained`).
  2. No-op writes emit no event (above).
  3. Every change carries a causation chain (correlation ID and depth). An opted-in chain stops at depth 3 (mentor default; Stage 13); the run that would exceed it is blocked and the owner notified.
  4. At most one active run per (workflow, record) by default.
  5. Publish-time cycle check: the trigger and action graph of opted-in workflows is analysed at publish. A cycle among them blocks publishing with an explanation. It is a warning when only conditions might break the cycle. The check cannot see cycles that pass through outside systems or that conditions decide at runtime, so layers 1–4 stay the primary protection.
  6. Containment: a per-workflow circuit breaker auto-pauses a workflow whose actions exceed a rate threshold (mentor default: 10 times its 7-day hourly baseline, or a fixed cap per plan) and alerts the workflow owner and tenant admins. A per-tenant automation action quota applies (PADR-022). Loops through outside systems (a partner's webhook receiver writing back through the API with origin `integration`) cannot be traced across systems; layer 6 limits them.
- Run history (support): every run records the version, the trigger event and record version, and for each step:
  - condition results;
  - guard decisions (with the reason for exits and drops);
  - the execution key;
  - the action outcome with the IDs it touched.
  Message bodies and field values are not stored (IDs only; log redaction, PADR-020). Runs are visible to workflow admins and on the per-booking timeline. Retention mentor default 90 days (Stage 13). Erasure removes the person's identifiers from run history; runs for an erased Contact are cancelled.
- Record lifecycle and tenant states:
  - Runs never start on records under a retention hold; waiting runs exit at their next guard (PADR-029).
  - A merge cancels runs on the merged-away Contact, and the survivor's runs continue (no re-trigger).
  - Inbound messages stored while a tenant is suspended start no runs, then or on reactivation; staff get a list of them instead (PADR-031).
  - Maintenance and suspension hold timers through the pause primitive (PADR-031 Stage 08).
- Healthcare rules (inputs from Stages 03–08):
  - Cancel-and-recreate guard. The automation trigger "attendee cancelled" fires only when the cancellation is settled:
    - for CRM- or API-origin cancellations, at once;
    - for sync-origin cancellations found by polling, when the PADR-046 grace hold ends without a linked rebooking, whatever the tenant's Q-016 choice (explicit change to PADR-046, see its Stage 09 note).
    At execution the guard re-reads the attendee-level cancellation reason (PADR-027 Stage 06): `rebooked` → the run exits with that reason, so no "To rebook" task or "sorry you cancelled" message follows a reschedule done as cancel-and-create.
  - Bookings in `missing_in_external`: message steps wait (guard holds them) while the PADR-046 staff task resolves the booking. If the step's `drop_after` passes first, it is dropped and logged. No message is ever sent because of an absence.
  - Message actions go through Messaging, which applies the category, consent against the effective WhatsApp category (PADR-048), the contact-time preference for deferrable messages (PADR-035), the 24-hour window and template health. A workflow never chooses another template or category to get a message through. A blocked transactional send becomes the PADR-048 staff task with the booking's deadline.
  - Shared contact points (resolves the PADR-035 open item): a message is addressed to a Contact, so that Contact's contact-time preference applies. A deferrable marketing send to a contact point shared by several Contacts is deduplicated per contact point (PADR-022 Stage 03) and uses the most restrictive window among them. Automated messages disclose only the addressed Contact's own data; inbound replies from a shared point are held for staff (CR-025).
  - Patient-facing templates may use only platform-approved fields: booking time and Location, resource display name, the Contact's own first name, and links into the app. Fields classified sensitive or health are never insertable (CR-009). Internal Task and notification templates are rendered with the recipient's field visibility: fields the assignee cannot read are omitted (PADR-036).
- Permissions (PADR-040 rules applied):
  - Platform permissions: `workflows.view`, `workflows.manage` (drafts), `workflows.publish` (activate, pause, archive) and `workflows.publish_chained`.
  - Escalation rule: a person can publish a workflow only if they hold the permissions its actions need (for example `messages.send`, and the marketing-send permission for deferrable marketing) and can read every field its conditions and templates reference. This is checked again at every publish.
  - At runtime a run acts as the tenant's automation actor, limited to the workflow's declared actions under platform rules. It never acts with the publisher's session, never with broader rights, and never with an operator's rights. Operator support Memberships are read-only and cannot publish (PADR-023).
  - When the publisher's Membership is removed, published workflows keep running (an integration-like asset of the tenant, CR-062), but the tenant admins are notified to reassign ownership.
  - Every publish, pause and circuit-breaker trip is audited.
Problem/Context: PADR-009 fixed the principles in Stage 00. Stages 02–08 added rules (dispatcher-discovered timers, restore marker, field catalogue, permissions, grace hold, effective category, work queue) that the engine must combine without contradictions. Tenants need sequences with waits and exits without arbitrary code.
Alternatives:
- Fixed timers computed once at run start (Stage 09 Q1): the reminder fires for a slot that no longer exists or never fires for the new one, silently.
- Guards that only exit (no re-scheduling): the patient gets no reminder and nothing is counted as a failure.
- Runs moved to the newest version on edit (in-flight state may not exist in the new graph; support cannot explain what happened).
- Publish-time cycle detection as the only loop protection (Stage 09 Q2 answer). Strongest case: it prevents before anything runs, and it explains the problem to the admin at the moment they can fix it. Rejected as the only layer because conditions, data and outside systems create cycles a static graph cannot see; kept as a layer.
- Allowing all automation changes to trigger, with only a depth limit: every chain runs to the limit on every record, which is a blast radius of depth × records.
- Running actions with the publisher's rights: removing the publisher breaks the workflow, and a powerful publisher widens what automations can do.
- A general scripting or HTTP action (rejected since Stage 00; webhooks instead).
- An external workflow engine (for example a durable-execution service). Strongest case: mature timers, retries and history out of the box. Rejected for launch because it adds a store that must sit in the UAE and enter the sub-processor register, duplicates the PADR-049 queue, and still needs every platform rule above (consent, guards, permissions) built around it. Not needed until measurements justify.
Reason: Every rule recorded since Stage 00 meets in one engine with a single path for time (the work queue), one for effects (owning modules' interfaces with idempotency keys) and one for permissions (PADR-040). Prevention comes first (anchored waits, origin rule, no-op suppression) and containment backs it up (guards, circuit breaker).
Trade-offs:
- Some processes cannot be expressed.
- Admins must understand versions and the opt-in for chained workflows.
- Run history and anchored waits add storage and work.
- The cycle check gives warnings that admins may ignore.
Risks:
- A new trigger or action added without its guard, expiry or idempotency key (CI check on the trigger and action registry, like the work-kind registry).
- Circuit-breaker thresholds set too low (false pauses of legitimate campaigns) or too high.
- Template field allow-list too narrow for clinics' wording needs.
Operational Impact:
- Workflow owner notifications (blocked runs, circuit-breaker trips, ownership reassignment).
- Per-workflow run counts and action rates.
- Run history viewer for support.
Security/Scalability Impact:
- No tenant code; no export or HTTP from automations; publish-time permission checks.
- Timers share PADR-049 fairness and pause, so one tenant's campaign cannot delay another tenant's reminders.
- Scale path: more workers in pool b; partition the work table (PADR-049 triggers).
Future Migration Path: more triggers and actions as platform features; AI-suggested workflows built from the same catalogue (Stage 12); an external durable-execution engine behind the same Automation interface only if measurements justify.
Classification: Build for launch (all of the above, including the controllable clock and the run history). Not needed until measurements justify: moving in-flight runs between versions; an external workflow engine. Never: tenant scripts, formulas or HTTP actions.
Sources: Stage 09 Q1, Q2; PADR-005, PADR-009, PADR-016, PADR-022, PADR-027, PADR-029, PADR-031, PADR-035, PADR-036, PADR-040, PADR-046, PADR-048, PADR-049; R-003 (Ledsak automation builder: no waits, exits or run history visible).
Stage 10 note: Automation publishes a run-facts read view (IDs and outcomes only, kept 13 months) for workflow analytics; staff-activity metrics count only origin `user` (PADR-052). Circuit-breaker value wording aligned: Q-039 now repeats this decision's mentor default (10 times the workflow's 7-day hourly baseline, or a fixed cap per plan); the value is set in Stage 13.

---

## Proposed Decisions (Stage 10 — 2026-10-08)

Note: Stage 10 ran in fast mode under the owner's standing instruction of 2026-10-07. Two own-words questions were asked: Q1 (a recompute that reads a lagging replica and marks a rollup fresh, 3/4) and Q2 (a nightly re-read of 20,000 unchanged invoices sending freshness signals, 3/4). Everything else is mentor default, not tested. Owner decisions recorded on 2026-10-08: Q-033 (the referrer is a separate credit next to first-touch source, never summed) and Q-041 (commission report only; payment outside the CRM). Values are confirmed in Stage 13 (Q-039). Research: R-016 (WhatsApp click-to-WhatsApp referral data; PostgreSQL recovery information functions).

### PADR-052 — Reporting read model: funnel definitions, rollups, freshness, access, attribution reports

Status: ACCEPTED (2026-10-08, owner decision "Yes" to the Stage 10 recommendations). History: Proposed (2026-10-08). RECOMMENDED FOR ACCEPTANCE (owner decision, 10). Core tested in Stage 10 Q1 (wait-for-replica rule, 3/4) and Q2 (no-op suppression and coalescing, 3/4); details mentor default. Completes PADR-012 (analytics side) and PADR-034 (analytics side); applies PADR-018, PADR-036, PADR-038, PADR-040 and PADR-051.
Decision:
- Metric definitions are core (PADR-017 check 2). Tenants filter and group; they never change a definition. Every rollup kind has a platform definition version.
- Funnel (CR-019), two views of the same facts:
  - Cohort view: Inquiries grouped by creation month, then booked (an attendee linked to the Inquiry exists) → attended (a linked attendee attended, PADR-027) → invoiced (PADR-018 chain revenue). Shows cohort maturity (share still open) and the inactivity-rule version in force for each period (PADR-038).
  - Activity view: bookings, attendances and revenue counted in the month they happened (revenue in its finance month, reversals in their own month, PADR-018 item 4).
  - Location of an Inquiry = Location of its first linked Booking; otherwise its preferred Location; otherwise "unassigned". Revenue Location = the invoice's Location (Finance ClinicId mapping, PADR-015).
  - Splits always available: link method (exact / auto-matched / staff-confirmed), attribution provenance (captured / imported), unattributed revenue as its own row, revenue step estimated or hidden until the Unite release is verified (Q-018).
  - Amounts are summed only within one currency; a tenant or portfolio with several currencies shows one total per currency.
- Referral credit (owner decision Q-033, 2026-10-08): the Referrer link (PADR-014 Stage 04 note) is a separate credit next to first-touch source. The by-source view uses first-touch attribution only; the by-referrer view counts Inquiries with a Referrer. An Inquiry may appear in both; the two views are never added together. A Referrer set or changed later marks the affected keys dirty.
- Referral count report (owner decisions 2026-10-08: Q-041 and its clarification "we don't calculate commissions in the CRM; we just need the count"; PADR-017 Stage 06 amendment as changed on 2026-10-08):
  - The CRM calculates no commission money: no rates, no amounts owed, no payment tracking. The clinic pays referring doctors in its own finance process, using the counts.
  - Per referrer and month, three counts side by side: enquiries (Inquiries with that Referrer created in the month), booked (Inquiries whose first booking was made in the month), attended (Inquiries whose first attendance happened in the month). Each Inquiry counts at most once per step, so several appointments do not inflate the counts.
  - Basis for the monthly statement: each step is counted in the month it happened (activity basis), so a month can be closed when it ends. The cohort view stays available for analysis but is not what is locked.
  - Every count is split into new and existing patients. Existing = the Contact had an attended Booking or an invoice before the Inquiry was created (including synced and imported history); otherwise new. Returning patients sent again by a referrer are counted (owner decision).
  - Revenue per referrer (PADR-018 chain grouped by the Inquiry's Referrer) is shown only to holders of revenue.view; for everyone else the column is omitted, never shown as 0.
  - Monthly lock (owner decision: the clinic pays on the count): a month is closed by a user holding the platform permission `referral_report.close`. Its counts, revenue figures and the contributing Inquiry and Booking IDs are frozen. Later changes (referrer corrected, a late or corrected link, a cancellation, a corrected attendance, an invoice reversal) appear as adjustment lines (+/−, with the reason and the affected month) in the next open month. Closed months are never rewritten.
  - Viewing needs `referral_report.view`; the patient list behind a count opens through the normal list API with the viewer's scope and field visibility; exporting needs the export permission. Referrers have no access to the CRM through this report.
- Lifetime value by acquisition source (PADR-018 item 5, separately named): acquisition source = first-touch source of the Contact's earliest captured Inquiry (imported provenance shown separately); revenue = all the Contact's invoices through External References, attributed or not; grouped by acquisition month with age in months. Never mixed with funnel numbers.
- Read path:
  - Rollup recomputes read only published read views (PADR-034) on the read replica; they write rollup rows on the primary. Dashboards read rollup rows, never raw records.
  - Rollup rows are Reporting-owned, tenant-owned tables under the standard RLS policy. Key = rollup kind + definition version + period + Location + source category (or referrer) + other platform dimensions.
  - Rollups are stored per Location; the viewer's Location scope is applied when reading, so one stored row serves every role.
- Freshness (Stage 10 Q1 and Q2):
  - Business events are freshness signals only: Reporting maps each event to the rollup keys it affects (old and new keys when a link or date moves) and marks them dirty. Restore, migration, import and parameter-change origins emit no events, so rebuilds after those are explicit (below).
  - No-op writes emit no business event (PADR-051), so re-reads of unchanged data (for example the nightly Finance re-read) dirty nothing. Sync bookkeeping (last-synced time) lives on Integrations' sync record, never on the business record, so it cannot defeat the no-op rule.
  - Coalescing: at most one pending recompute item per rollup key (unique index on pending items per key, the PADR-049 ordering-key mechanism). Many real changes to one key cost one recompute.
  - Wait-for-replica rule: when the dispatcher claims a recompute item it stores the primary's current WAL position (`pg_current_wal_lsn()`) as `target_lsn` on the item. The worker computes only when the replica's `pg_last_wal_replay_lsn()` has reached `target_lsn`; otherwise it sets a short not_before (mentor default 2 s) and the item is claimed again. It never marks a key fresh from a replica that has not caught up, and never falls back to the primary automatically (that would move every tenant's analytics load onto the database that serves bookings).
  - "Data as of" for a rollup row = the replica's `pg_last_xact_replay_timestamp()` at compute time. A dashboard shows the oldest "data as of" among the cells it displays and marks cells with a pending recompute.
  - Safety nets: a nightly recompute of the current and previous three months per tenant (P3); a full rebuild per tenant after a restore, backfill, migration, parameter bulk change or definition version change (P3, fairness applies; old-version rows keep being served until the new version is complete).
- Workload (PADR-049): recompute items run only in pool (d), the bulk pool — incremental recomputes P2, full rebuilds P3 — with per-tenant fairness and in-flight caps and statement time limits. Never in pool (b): polls, inbox processing and the feed sequencer are time-critical. A dedicated reporting pool is Not needed until measurements justify.
- Custom-field breakdowns (PADR-034 Stage 04, PADR-004): standard dimensions are pre-rolled; a breakdown by a custom field is computed on demand from the custom-field read view on the replica (one custom field per chart, statement time limit), cached under the key below. Only fields the catalogue marks reportable (filterable) are offered. Retired options are reported under their own labels; archived fields stay reportable until purge.
- Access (PADR-036, PADR-040):
  - Every revenue cell and total requires revenue.view; without it the revenue columns are omitted, never shown as 0.
  - A breakdown by a field the viewer cannot read is omitted with a note; holders of the permission see small counts, including 1 (PADR-036 Stage 05).
  - Shared dashboards and saved views are evaluated with the viewer's permissions and scope.
  - Drill-down from a cell opens the matching records through the normal list API with the same filters, so record-level authorization and field visibility apply (no separate path).
  - Cache key (one helper, PADR-020) = tenant + effective scope + filters + rollup definition version + data watermark.
- Cross-tenant portfolio view for one owner (Launch Scope Decision; PADR-015):
  - The owner holds a Membership in each tenant, granted by that tenant's admin, with a role that includes `reports.portfolio` and the needed report permissions.
  - The portfolio view reads each tenant's rollups in a separate tenant transaction, one per tenant, and combines the results in memory per request. Nothing combined is stored, and nothing is cached across tenants (each tenant's part is cached under its own key).
  - Each tenant's part uses the owner's permissions in that tenant (revenue.view may differ between tenants). Revoking the Membership removes that tenant at the owner's next request. Amounts in different currencies are never summed.
- Integration-sourced attribution:
  - Meta lead ads: `ad_id`, ad set (`adgroup_id`), campaign, `form_id` and the organic flag are first-touch attribution on the Inquiry (PADR-037 Stage 07). Reports group by IDs and show the current names fetched from Meta.
  - WhatsApp click-to-WhatsApp ads (R-016): the inbound message's `referral` object (`source_type` ad or post, `source_id`, `source_url`, headline, and `ctwa_clid` when present) is stored as first-touch attribution on the Conversation and copied to the Inquiry created from it. A referral on a later message to a Contact with an open Inquiry is logged as a touch and never overwrites first-touch. `ctwa_clid` is absent for WhatsApp Status ad placements; reports still group by ad ID.
  - `ctwa_clid` is a per-click personal identifier: it is removed on erasure (PADR-029), never stored in rollups, logs or the change feed, and never shown in reports. Sending conversions back to Meta (Conversions API) is a seam (Design the seam now; needs the legal answer on sub-processors, Q-001 legal question 7, and opt-in rules).
  - Rebook links, late links, reversals and staff-confirmed links mark both the old and the new keys dirty (PADR-018, PADR-046).
- Workflow analytics (PADR-051):
  - Automation publishes a read view of run facts (run, workflow and version, record type and ID, start and end, outcome: completed / exited by guard with reason / blocked / cancelled, steps dropped, actions emitted by type). IDs and outcomes only. Run facts are kept 13 months (mentor default) so workflow rollups stay rebuildable for a year; detailed run history stays 90 days (Q-039).
  - Staff-activity metrics (messages sent, stage changes, tasks completed) count only origin `user`. Origin `integration` is reported as integration activity, and origin `automation` as automation activity. A task created by an automation and completed by a person counts as staff completion.
  - Inquiries closed as lost report their reason category: staff reason (tenant list), inactivity (with the rule version, PADR-038), or automation (with the workflow ID and version).
Problem/Context: CR-019 (funnel with "data as of"); the Stage 00 40-second dashboard; late facts (reversals, rebook links, late Appointment IDs) land in past periods; restores and backfills emit no events (PADR-034); revenue is permission-gated; the Launch Scope Decision adds lifetime value, referral commissions (delivered as referral counts, owner decision 2026-10-08) and a portfolio view; Stage 09 added workflow analytics.
Alternatives:
- Dashboards query records directly on the primary. Strongest case: always current, no rollup code. Rejected: the Stage 00 failure (heavy reads slowing bookings) and no "data as of" contract.
- Event-built projections. Strongest case: isolation from other modules' schemas and near-real-time updates. Rejected for launch: restores, migrations and imports emit no events, so restored records would silently vanish from the funnel, and rebuilding past periods would need a permanent event log (PADR-034). Not needed until measurements justify.
- Reading the replica without the wait rule. Rejected: under normal lag, a successful job marks a stale key fresh and nothing ever notices (Stage 10 Q1).
- Falling back to the primary when the replica lags. Strongest case: always correct numbers. Rejected as automatic behaviour: one lagging replica would move every tenant's analytics load onto the database that serves bookings (blast radius).
- A data warehouse or analytics store now. Strongest case: unlimited ad-hoc analysis and independent scaling. Rejected for launch: a second UAE-hosted store with its own isolation and erasure duties (PADR-020, PADR-024) for volumes PostgreSQL handles. Not needed until measurements justify.
- Referrer replacing first-touch source (Q-033 option). Rejected by the owner's decision: an ad that brought a referred patient would lose its credit, so ad spend would look worse than it is.
- Commission payment tracking (Q-041 option). Rejected by the owner's decision: it makes the CRM a second record of money owed and paid (PADR-017 check 3).
- Commission amounts calculated in the CRM (revenue × a versioned rate per referrer; recorded briefly on 2026-10-08). Strongest case: the clinic gets the amount owed without a spreadsheet. Rejected by the owner's clarification: the clinic calculates and pays commissions in its own process and needs only the counts; storing rates would add a money definition the CRM does not need.
- Cohort basis for the locked monthly statement (counting attendance against the month the enquiry was created). Rejected: a month could never be closed while its enquiries were still booking and attending.
- A cross-tenant query for the portfolio view. Rejected: PADR-003 forbids cross-tenant queries by the application; owner-granted Memberships give the same result tenant by tenant.
Reason: Numbers are explainable (definitions are core and versioned), honest about freshness (the replica watermark, not the job time), rebuildable after anything that emits no events, and protected by the same enforcement point as records.
Trade-offs:
- Rollup code and recompute work to maintain.
- A few seconds of extra delay when the replica lags.
- Custom-field breakdowns are on demand, so they are slower than pre-rolled dimensions.
- Referral-count adjustments appear in the next month instead of correcting a closed one.
Risks:
- A new event type or a new rollup dimension without a key mapping (CI check: every rollup kind declares the events that dirty it, as for the work-kind registry).
- Long replica lag freezing dashboards (lag ceiling alert, below).
- Rollup definition changes forcing a full rebuild for every tenant (fairness and P3; old version served meanwhile).
- Click IDs leaking into logs (central log redaction, PADR-020).
Operational Impact:
- Alerts: oldest dirty rollup key per tenant older than 15 minutes (owner: platform operations); replica lag above 60 seconds (platform operations); no successful recompute in pool (d) for 30 minutes (absence of success).
- Rollup rebuild runbook (after restore, backfill or definition change).
- Monthly close of the referral count report by the clinic (the person holding `referral_report.close`).
Security/Scalability Impact:
- Rollups are tenant rows under RLS; dashboards never bypass the enforcement point; revenue is omitted without revenue.view; the portfolio view never runs a cross-tenant query; click IDs are erasable personal data.
- Scale path: more pool (d) workers; partition rollup tables by period; a second replica for reporting; an analytics store behind the same read-view contract only when measurements justify.
Future Migration Path: an analytics store or event-built projections fed from the same read views; multi-touch attribution models only if a tenant needs them (PADR-018); Conversions API send-back after legal confirmation.
Classification:
- Build for launch: funnel cohort and activity views; referral credit; referral count report with monthly lock; lifetime value; rollups with freshness, coalescing, the wait-for-replica rule and "data as of"; custom-field breakdowns; access rules; portfolio view; Meta and WhatsApp attribution capture; workflow analytics.
- Design the seam now: Conversions API send-back of click IDs.
- Not needed until measurements justify: dedicated reporting pool; analytics store or warehouse; event-built projections; multi-touch attribution.
Sources: Stage 10 Q1, Q2; owner decisions Q-033 and Q-041 (2026-10-08); R-016; PADR-012, PADR-014, PADR-015, PADR-017, PADR-018, PADR-020, PADR-029, PADR-032, PADR-034, PADR-036, PADR-037, PADR-038, PADR-040, PADR-046, PADR-049, PADR-051.

---

## Proposed Decisions (Stage 11 — 2026-10-11)

Note: Stage 11 ran in fast mode under the owner's standing instruction of 2026-10-07. Two own-words questions were asked: Q1 (a receptionist searching "diabetes" when a health-classified custom field is searchable, 3/4) and Q2 (where an erased patient's name can still be found because of search after an unrelated restore, 2.5/4). Everything else is mentor default, accepted by the owner. Owner fact used: patient names in Unite and Ledsak are written in English letters (2026-10-11).

### PADR-053 — Search architecture: PostgreSQL search table, names and phones, visibility tiers, held and erased records

Status: ACCEPTED (2026-10-11, owner decision: "As recommended -> Yes"). Core tested in Stage 11 Q1 (3/4) and Q2 (2.5/4); details mentor default. Validates the search side of the Accepted PADR-012 without amending it; resolves Q-014.
Decision:
- Engine and placement:
  - Search runs in PostgreSQL on the primary database: full-text search (`tsvector`, `simple` configuration — no language stemming, because stemming merges different names) plus pg_trgm trigram matching for spelling tolerance and partial input. Reason for the primary: freshness (a patient created at the front desk must be findable at once; a replica can lag, PADR-052).
  - Protection of the primary: statement time limit for search queries, minimum query length (2 characters for names; 6 digits for phone suffixes), result cap (50 per page, cursor paging, no totals), and the concurrency cap for expensive endpoints (PADR-022 Stage 11 note).
  - Index choice per column (GIN or GiST trigram operator classes; GiST serves "closest first" ordering, GIN does not, R-017) and similarity thresholds are set by measurement in Stage 13.
- Search table (derived data):
  - One Platform-owned, tenant-scoped table under the PADR-003 standard policy: tenant_id, entity type, record ID, visibility tier, normalized name keys, trigram text, `tsvector`, phone digits (E.164 and reversed for suffix search), External Reference values that staff type (Unite PIN with its clinic), the scope attributes the enforcement point needs (Location IDs), and a held flag.
  - One row per (record, visibility tier): normal; sensitive (platform sensitivity permission); health (health sensitive-data permission).
  - Written by each owning module through Platform's interface in the same transaction as the record change (no search lag at launch; no event-built index). Searchable entities at launch: Contacts (names, phones, emails, searchable custom fields, Unite PIN), Companies (name), Inquiries (searchable custom fields; list filters for the rest). Vertical modules register searchable attributes with their classification in the field catalogue (PADR-036).
  - Derived data under PADR-030: never exported or restored, rebuilt from the live database after a restore, migration or definition change (throttled, pool d, no business events).
- Names (Q-014; owner fact: names are in English letters in Unite and Ledsak):
  - Normalization in the application, not in database dictionaries (custom rules files must be installed in the server's shared-data directory, which managed PostgreSQL services generally do not allow — to verify in Stage 13, R-017): case folding, accent removal, hyphens and apostrophes as spaces, whitespace collapsed.
  - A platform-owned, versioned variant dictionary for Arabic names written in English letters maps variants to one key (for example Mohammed / Muhammad / Mohamed / Mohammad; Abdul / Abdel / Abd al; Al- / El- / Al prefixes; bin / ibn; Yousef / Yousuf / Youssef). Platform-owned because it changes matching for every tenant (PADR-017 check 2); changes are versioned and the search table is rebuilt.
  - Trigram similarity on the normalized name for typos and partial names; exact key matches rank first.
  - Arabic letters (for example a WhatsApp profile name) are normalized within Arabic only (diacritics and tatweel removed; alef forms unified; taa marbuta and alef maqsura unified) and searched within Arabic. Proof needed on the chosen managed PostgreSQL that Arabic letters count as word characters for pg_trgm and full-text search, because PostgreSQL 18 uses the cluster's default collation provider for this (R-017).
  - Cross-script matching (محمد finding "Mohammed") is not built: Design the seam now (a transliteration key column in the same table), built when a tenant needs it.
- Phones (the primary lookup path): input normalized to E.164 using the Location's default country (PADR-012); exact match on E.164; last-digits search from 6 digits through the reversed-digits column; local formats (050…, +971 50…, 00971…) all reach the same number. Shared contact points return every Contact linked to the number (PADR-028), each subject to scope.
- Exact identifiers: a typed Unite PIN matches exactly within its clinic (PADR-015 Stage 11 note); no fuzzy matching on identifiers.
- Tenant isolation and scope: every search runs inside the tenant transaction under RLS; the field-visibility and scope enforcement point (PADR-036, PADR-040) supplies the predicate (Location scope, relationship scope through the service relationship projection) inside the query; out-of-scope records are neither returned nor counted. No cross-tenant search, including for portfolio owners (seam: per-tenant searches combined in memory, like the PADR-052 portfolio view).
- Field visibility (Stage 11 Q1): search runs only over the tiers the viewer holds; snippets, highlights, ranking, counts and autocomplete use readable tiers only; autocomplete suggests only names of records the viewer can see, never words from free text; named-field API filters keep 403 `filter_not_permitted`; the free-text box never errors on a hidden match.
- Custom fields: text-type definitions carry a `searchable` flag — default on for normal, off for sensitive and health; enabling it for a sensitive or health field indexes it in that tier only; archived fields leave search; dropdown, boolean, number and date custom fields are filters (typed index table), not free text (PADR-004 Stage 11 note).
- Held records: excluded from normal search through the held flag, set in the hold transaction; a separate held-records search for retention_hold.view holders, audited per use (PADR-042).
- Erased records (Stage 11 Q2): search rows deleted in the erasure transaction; restores cannot bring them back (live erasure ledger, PADR-029/030; search table rebuilt from live data); erasure name sweep of other records' free text into a review list for retention.manage holders, never automatic edits (PADR-029 Stage 11 note); backups remain the recorded erasure lag.
- API: `POST /v1/search` with the text in the body; no names, phones, emails or free text in URLs; list filters by ID and category; drill-down through the list endpoints; attribution filters by ID; `ctwa_clid` never indexed, filtered or returned (PADR-013 Stage 11 note).
- Logs, history, caches: search text never logged or sent to telemetry (length, latency and a result-count range only); no stored query history; "recent records" by record ID only; no search-result caching at launch.
- Plan rule: search counts against the API rate limits and the expensive-endpoint concurrency cap only; no separate search quota (PADR-022 Stage 11 note).
- Measurement triggers for a separate search engine (any one, measured after index and query tuning): search p95 latency above the Stage 13 target; search load measurably slowing transactional queries on the primary; a capability PostgreSQL cannot meet acceptably (cross-script matching at quality, relevance ranking across many entity types, large free-text corpora such as message bodies). First step before an engine: run search on a replica with the wait-for-replica rule where freshness allows.
- If an engine is introduced: UAE region only (Amazon OpenSearch Service lists me-central-1; Azure AI Search lists UAE North, R-017); entered in the sub-processor register; fed from the PostgreSQL search table (which stays the source of truth) through the work queue; the tenant filter added by the one search layer from the transaction's tenant, with tenant routing and a mandatory tenant filter (per-tenant indexes only if measurements justify); visibility tiers carried as filterable attributes; deletes, holds and erasures propagated with a measured lag, an alert above a threshold, and the lag recorded as part of the erasure lag; rebuilt after restores.
Problem/Context: CR-018 (spelling-tolerant name search, format-independent phone search); Q-014 (Arabic names, transliteration variants); full-text search over custom fields at launch (Launch Scope Decision); health-classified free text in custom fields (PADR-024 Stage 04); retention holds and erasure (PADR-029, PADR-042); drill-down and attribution filters (PADR-052).
Alternatives: (1) A separate search engine from launch (OpenSearch or a managed equivalent) — strongest case: better relevance and fuzzy matching, offloads the primary, scales to message bodies; rejected for launch because it adds a second store of health data that must sit in the UAE, enter the sub-processor register and carry tenant isolation, visibility tiers, holds and erasure outside RLS, with an indexing lag the front desk would notice, for volumes (hundreds of thousands of Contacts per tenant) PostgreSQL serves well. (2) Search on a read replica — rejected for launch: replica lag makes a just-created patient unfindable; kept as the first scale step. (3) Database dictionaries (unaccent rules, synonym files) for name variants — rejected: files in the server's shared-data directory are usually not installable on managed PostgreSQL, and changing them needs reindexing. (4) Language stemming (english or arabic Snowball configurations) — rejected for names: stemming merges different names. (5) One combined search text per record — rejected: it cannot be split by permission afterwards (Stage 11 Q1). (6) Event-built search index — rejected: restores, migrations and imports emit no business events (PADR-034 lesson). (7) Cross-script transliteration at launch — rejected: owner fact (English letters) and cost; seam.
Reason: One store, one isolation mechanism, no lag, and the visibility, hold and erasure rules enforced by the same database and enforcement point as every other read.
Trade-offs: Write amplification on every Contact change (search rows in the same transaction); trigram and full-text indexes on the primary; relevance ranking simpler than a dedicated engine; the variant dictionary needs curation.
Risks: Search load on the primary at peak front-desk hours; Arabic word-character behaviour on the chosen managed service (proof); dictionary errors merging two different names (ranking only — matching never merges records); the erasure name sweep missing misspellings (it is a review aid, not a guarantee).
Operational Impact: Search latency and timeout counts per tenant (no query text); search-table rebuild jobs after restore or dictionary change with progress; erasure review list with an owner; variant dictionary versioning.
Security/Scalability Impact: RLS on every search path; tiers prevent inference through results, counts, snippets and suggestions; no search text in URLs or logs; scale path: tuning → replica with wait-for-replica → UAE-hosted engine behind the one search layer.
Future Migration Path: Engine behind the same search layer and API (`POST /v1/search` unchanged); transliteration key column populated when a tenant needs cross-script search; message-body search only with an engine and a legal check.
Classification: Build for launch (all of the above). Design the seam now: cross-script transliteration. Not needed until measurements justify: separate search engine; search on a replica; per-tenant indexes.
Sources: Stage 11 Q1, Q2; R-017 (PostgreSQL 18 pg_trgm, unaccent, text search dictionaries and release notes; managed search services in UAE regions); PADR-003, PADR-012, PADR-013, PADR-020, PADR-022, PADR-028, PADR-029, PADR-030, PADR-034, PADR-036, PADR-040, PADR-042, PADR-052.

---

## v1 Scope Classification (Proposed, Stage 00)

Purpose: prevent over-engineering. Every recommendation is classified into one of three categories. Validate and refine in Stage 01 and Stage 16.

| Category | Meaning | Items |
|---|---|---|
| Build in v1 | Cheap now, costly to retrofit, or safety-critical | Tenant isolation (RLS + app scoping, tenant context in jobs/caches); transactional outbox and idempotency for Unite; explicit booking state machine with needs_attention; point-in-time backups; enforced module boundaries; generic core naming; versioned durable workflows with loop protection; stable IDs and clean first API contract; proven auth provider with MFA for sensitive roles (Stage 05: all staff on health tenants), idle timeout, login rate limiting and audit; correlation IDs and per-booking timeline; per-connection sync alerts; per-tenant queue fairness (moved in Stage 02); minimal, tested per-tenant export (approved 2026-10-06); per-entity deletion semantics: statuses, merge tombstones, erasure ledger, retention hold (approved 2026-10-06); Referrer link on Inquiry (approved 2026-10-06) |
| Design the seam now, build later | Leave room so adding it later is easy | Typed index table for custom fields; break-glass access for tenant members (stays a seam until Q-030, confirmed in Stage 05); SSO; change-feed API; automated tenant-level restore tooling; database-per-tenant premium tier. ("Soft deletes" removed 2026-10-06, replaced by per-entity deletion semantics in Build in v1.) |
| Not needed until measurements justify | Ignore for now | Microservices; dedicated search cluster; data warehouse and streaming pipeline; Kubernetes |

Rule: simplicity comes from a small first version, not from skipping the "Build in v1" list.
Note (2026-10-07): superseded in part by the Launch Scope Decision below — every customer-facing item in "Design the seam now" (typed index table, break-glass, SSO, change-feed API, automated restore tooling) is Build for launch; database-per-tenant and the "Not needed until measurements justify" row stay measurement-triggered.

### Stage 02 changes and additions (2026-09-29)

Changes to the table above (explicit, not silent):
- Per-tenant queue fairness moved from "Design the seam now" to "Build in v1". Reason: the platform is genuinely multi-tenant from day one (CR-024); one tenant's bulk work must not delay another's confirmations (Stage 02 Q8).
- A minimal, tested per-tenant export moves from "Design the seam now" (as part of tenant-level restore tooling) to "Build in v1", because it serves restore, move, and offboarding (PADR-021). Automated tenant restore tooling stays a seam. (Was pending approval; APPROVED 2026-10-06 and applied to the table.)

Added — Build in v1:
- Role separation (owner/migration, crm_app, crm_dispatcher); ENABLE + FORCE + standard policy; one tenant-transaction helper; plain SET banned (PADR-003).
- CI isolation checks: policy presence and form; role grants; pooled-connection alternation test with rollback (PADR-003, PADR-019).
- Tenant resolved from session with per-request membership check (PADR-019).
- Cache key helper; file gate with short-lived signed URLs; tenant_id in logs with central redaction (PADR-020).
- Connection health: pause sends, per-connection alerts to named owners (PADR-020).
- Tenant provisioning command, template copy, invite flow; tenant states; maintenance mode that pauses workers; restore marker; mass-deletion alert (PADR-021).
- Quota checks, priority queues, batched imports (PADR-022).
- Operator access through temporary Membership (PADR-023, details Stage 05 amendments).
- UAE hosting for every store of patient data; sub-processor register (PADR-024); legal advice before go-live.
- Expand/contract migrations with backfill verification and CI migration checks (PADR-025).

Added — Design the seam now, build later:
- Tenant-to-tenant configuration copy (owner-approved export/import).
- Custom domains per tenant.
- Multi-region deployments (tenant belongs to one region).
- "Which database" lookup at the tenant resolution point (database-per-tenant tier).

Added — Not needed until measurements justify:
- Search engine isolation layer (v1 search is PostgreSQL).

### Stage 03 changes and additions (2026-10-01)

Changes to the table above (explicit; APPROVED 2026-10-06 and applied to the table):
- "Soft deletes" removed from "Design the seam now" and replaced in "Build in v1" by "per-entity deletion semantics: statuses, merge tombstones, erasure ledger, retention hold" (PADR-029). Reason: a general soft-delete column collides with per-tenant unique constraints and the single standard RLS policy and does not satisfy erasure.
- The Stage 02 item (minimal per-tenant export → Build in v1) is strengthened: restore depends on the same related-record-set rules and format (PADR-030).

Added — Build in v1:
- Vertical extension rules and architecture tests: no core-to-vertical dependencies, no vertical columns on core tables (PADR-026).
- Booking data shape: attendee and resource link tables; booking status, attendee status and process state as separate dimensions; raw vendor code; unmapped-code handling (PADR-027).
- Shared contact points with derived "shared" and hold-for-staff (PADR-028; CR-025).
- Merge with conservative consent and redirecting tombstones; erasure ledger; retention hold mechanism (PADR-029).
- Related record set rules; append-only audit with no DELETE grant for crm_app (PADR-030).
- Tenant lifecycle states, maintenance as a mode, one per-tenant pause primitive, tenant tombstone; offboarding as a documented, tested manual runbook (PADR-031).
- Go-live import model: Contact + Inquiry, conservative strong match, review queue with owner and threshold, attribution provenance, import archive, per-contact-point marketing dedup (PADR-032).
- Published read views for Reporting with CI compile checks and rollup freshness alerts (PADR-034).

Added — Design the seam now, build later:
- Deal Party link (PADR-014 amendment A).
- Subject link to vertical-owned entities (PADR-014 amendment B).
- Contact relationships including guardian_of with validity end (PADR-028) — may move to Build in v1 on Q-028 evidence.
- Service relationship projection and Resource-to-Membership link (PADR-033).
- Automated offboarding tooling (PADR-031).

Added — Not needed until measurements justify:
- Stored Household entity (PADR-028).
- Event-driven reporting projections / permanent event log (PADR-034).
- Group-booking UI (dental v1 has single-attendee bookings; the data shape is built).

### Stage 04 changes and additions (2026-10-06)

Changes to the table above: none. The typed index table for custom fields stays "Design the seam now", now with explicit build triggers (PADR-004 Stage 04).

Explicit changes then pending approval (APPROVED 2026-10-06): PADR-016 custom field ownership refinement (definitions in Platform, values on the owning module's table); Referrer link on Inquiry added to Build in v1 (PADR-014 Stage 04 note; applied to the table).

Added — Build in v1:
- Custom field definitions with immutable field and option IDs, versioning and audited changes; rename vs retire; platform-defined lossless type conversions; "new field + migration" for other type changes; migrations without business events (PADR-004).
- Custom field lifecycle Active → Archived → Purged with a dependency report, fail-closed workflow conditions, rejected API writes, recovery window, purge job, never-reused keys (PADR-004).
- Equality filters on custom fields through GIN containment with jsonb_path_ops (PADR-004).
- Data classification and erasure class on every field definition; erasure covering index table and import archive rows; audit value table erasable by the erasure role only (PADR-004, PADR-029).
- Custom-field published read view computed from JSONB plus definitions (PADR-034).
- Custom field guardrail quotas (PADR-022; values Stage 13).
- Platform-defined message categories on every outbound message (PADR-035).
- Minimal field catalogue and the single field-visibility enforcement point (PADR-036).
- Mapping ownership (platform vs tenant) and non-blocking unmapped-value handling (PADR-037).
- Bounded, versioned inactivity parameter with preview, stored decision versions and cohort maturity on dashboards (PADR-038).

Added — Design the seam now, build later:
- Contact-time preference applied to deferrable messages (PADR-035; Q-036).
- authorized_representative_of relationship type (Q-034).
- Per-tenant unique custom field values (needs the typed index table).
- Vertical attributes in the field catalogue (registered when a vertical exists).

Added — Not needed until measurements justify:
- Range filters and sorting on custom fields (until the typed index table's build triggers are met).
- Full-text search over custom fields (Stage 11).
- Field promotion tooling (promotions are planned migrations until frequent).
- Crypto-shredding of audit values (trigger: legal advice on the backup erasure lag, Q-029, Q-032).

### Stage 05 changes and additions (2026-10-06)

Changes to the table above (explicit, approved 2026-10-06): the pending Stage 02, Stage 03 and Stage 04 changes were applied; "MFA for sensitive roles" now reads MFA for all staff on health tenants (CR-010 change); break-glass for tenant members confirmed as a seam until Q-030 (resolves the tension with PADR-023, whose operator access is Build in v1).

Added — Build in v1:
- Managed identity provider in the UAE region through OpenID Connect (product provisional, Q-037); MFA for all staff on health tenants; server-side sessions within NIST AAL2 limits; no authorization data in tokens; revocation at use for jobs and links (PADR-039).
- Front-desk model: individual accounts, MFA per shift, 1–2 minute lock, one-tap lock-and-switch, device-bound unlock (PADR-039).
- In-app tenant switcher on one app domain (PADR-039, Q-027).
- Permission catalogue in code; role assignment with Location scope; escalation blocked on every route with audit and admin notification; one enforcement point; viewer-permission evaluation of shared views; forbidden filters as errors (PADR-040).
- Field visibility permission set: platform sensitivity permission, health vertical sensitive-data permission, clinical_record.view (PADR-036 Stage 05).
- Encryption in transit and at rest with UAE-region keys; key-use logging; separate backup keys; managed secret store; per-connection integration credentials owned by the connection (PADR-041).
- Retention permissions (retention.manage, retention_hold.view), hold mechanism and kept objection record (PADR-042).
- Operator access amendments: read-only, 2 h default / 8 h maximum, containment by pause first, tenant notified at invocation, interim UAE-located rule and UAE on-call (PADR-023).
- Audit of every patient-record view (CR-013 definition).

Added — Design the seam now, build later:
- Per-tenant subdomains and custom domains as tenant selectors (Q-027).
- Badge or proximity tap at front desks.
- Break-glass as a temporary scope grant on an existing Membership (with PADR-033, when doctors use the CRM).
- Guardian and authorized-representative access rules (PADR-028 Stage 05 note, Q-034).
- Customer-managed keys for premium tenants.

Added — Not needed until measurements justify:
- Application-level field encryption.

### Stage 06 changes and additions (2026-10-07)

Changes to the tables above: none beyond the Launch Scope Decision (owner, 2026-10-07), which already moved the change-feed API, signed outbound webhooks and the other customer-facing seams to Build for launch. Explicit records in this stage: PADR-027 refinement (attendee-level cancellation reason); PADR-017 proposed amendment (commission report) pending the owner.

Added — Build for launch:
- Public API contract per PADR-013 Stage 06: core names in snake_case; references as IDs; collections following the domain; read-only `external_references` with raw status and sync state; Problem Details errors with stable codes; 404 for other tenants identical to unknown; 301/409 for merged IDs; 410 for erased IDs while in the ledger; Idempotency-Key on every create and action (stored in the same transaction, 24 h); JSON Merge Patch with required `If-Match` (412/428); action endpoints for side-effecting state changes; asynchronous bulk jobs; cursor pagination; catalogue-driven filters with `filter_not_permitted`; field omission for unreadable fields; `/v1` with additive-only changes, 12-month overlap for breaking versions, `Deprecation` and `Sunset` headers; OpenAPI as the contract source with CI breaking-change checks and contract tests; partner sandbox.
- Change feed with a commit-ordered sequencer, thin entries, origins, 30-day retention and `cursor_expired`; thin signed webhooks (Standard Webhooks, Ed25519 default, HMAC fallback, rotation overlap) (PADR-043).
- Service clients with role assignments, OAuth 2.0 client credentials, third-party app authorization with PKCE and admin consent, scopes as platform permissions, header-only credentials, per-request revocation, per-tenant and per-client rate limits, API audit (PADR-044).
- Custom field API: keyed object, definitions endpoint with readable/writable per caller, archive and promotion deprecation (PADR-004 Stage 06).

Added — Design the seam now, build later:
- Streaming delivery of feed entries (server-sent events or an event bus) on the same entry model.
- Sender-constrained tokens or mutual TLS for high-risk partners.

Added — Not needed until measurements justify:
- GraphQL or other query languages; generated SDKs beyond one reference client; batch request envelopes; logical replication / CDC streams to customers.

### Stage 07 changes and additions (2026-10-07)

Changes to the tables above: none. Explicit records in this stage: PADR-005 proposed change (operation records; rename to `applied_in_external`) pending the owner; Q-009 understanding changed from "external provider first" to "direct Cloud API preferred, provider only if it meets the PADR-048 criteria" (recommendation, depends on Q-042).

Added — Build for launch:
- Inbound pipeline: signature before storage, global routing table with a global unique constraint and proof of ownership at connect, per-tenant inbox, 200 then asynchronous processing, dedupe by source ID, parking with identifiers only and an age alert, hourly Meta reconciliation sweep over 48 hours, hosted form endpoint for browser forms (PADR-045).
- Unite adapter: windowed snapshot diffing per Location, complete-snapshot rule, `missing_in_external` with staff confirmation and held reminders, mass-absence guard, rebook linking with the strong-match rule, cancellation grace hold, time-zone conversion with the Location's IANA zone, token refresh and connection health, daily sandbox contract checks and response validation, Finance API windowed idempotent reads (PADR-046).
- External write operations: operation records, one operation at a time per appointment, reconcile before retry on create, three-outcome rule after a fresh read on reschedule and cancel, patient told only after verification (PADR-047).
- WhatsApp channel: UAE local storage per number, template registry with Meta's category and status, effective category and consent check, 24-hour window per Conversation, template-level and connection-level health, delivery status handling, opt-in and opt-out records (PADR-048).
- Tenant-owned Meta form mappings keyed by form and field ID; Meta attribution as core first-touch; disclaimer-based opt-in evidence (PADR-037 Stage 07).

Added — Design the seam now, build later:
- Switching the Unite adapter to a modified-since filter or webhooks if Unite adds them (PADR-046), keeping the nightly sweep.
- Additional channels (SMS, email) behind the channel interface (PADR-048).

Added — Not needed until measurements justify:
- Adaptive polling intervals per Location (PADR-046).
- A managed ingestion gateway for inbound webhooks (PADR-045).

### Stage 08 changes and additions (2026-10-07)

Changes to the tables above: none. Explicit records in this stage: PADR-019 proposed refinement (crm_dispatcher UPDATE on claim columns); Q-013 resolved (proposed) by PADR-049.

Added — Build for launch:
- PostgreSQL work table for all dispatcher-discovered work; claims with FOR UPDATE SKIP LOCKED; leases with fencing by attempt number; ordering keys with a partial unique index (one claimed item per key); not-before and expiry; priority classes; per-tenant fairness and in-flight caps; worker pools per work family (PADR-049).
- At-least-once delivery rules: `submitting` committed before every external call; vendor IDs as proof of sending; reconcile before resend; internal consumers idempotent by event ID; version comparison instead of order (PADR-005, PADR-016, PADR-049 Stage 08).
- Dead-letter states with named owners per kind; retry of dead items by their owner (PADR-049).
- Pause behaviour declared per work kind; held items re-evaluated and expired ones dropped on resume (PADR-031 Stage 08).
- Outbound webhook delivery: 15 s timeout, per-endpoint in-flight limit and rate, separate webhook pool, response-code handling, about 3 days of retries, endpoint states healthy → failing → paused with tenant admin notices, latency as a health signal, replay of dead deliveries, SSRF egress filter (PADR-050).
- Work-kind registry with a CI check that every kind declares pool, priority, ordering key, expiry, pause behaviour, retry policy and dead-letter owner (PADR-049).

Added — Design the seam now, build later:
- Static egress IP addresses for webhook receivers behind firewalls (PADR-050).
- A broker or managed queue behind the dispatcher interface (PADR-049).

Added — Not needed until measurements justify:
- External broker or managed queue; partitioning of the work table (PADR-049).

### Stage 09 changes and additions (2026-10-07)

Changes to the tables above: none. Explicit record in this stage: PADR-046 recorded change (grace hold applies to automation triggers whatever Q-016 says).

Added — Build for launch:
- Workflow versions and run pinning; publish with optional cancellation of in-flight runs; workflow pause with re-evaluation on resume (PADR-051).
- Trigger catalogue from business events only; no-op writes emit no events; run-start dedupe and one active run per workflow and record (PADR-051).
- Waits as work items: fixed, anchored to a date field (re-scheduled when the field changes), until an event with timeout; drop_after per step; guard checks before every action; controllable clock (PADR-051).
- Idempotent steps by execution key passed to owning modules' commands (PADR-051).
- Layered loop protection: origin rule, no-op suppression, chain depth, one run per record, publish-time cycle check, circuit breaker and per-tenant automation quota (PADR-051).
- Settled-cancellation trigger with the attendee-level rebooked guard; holds for `missing_in_external`; message actions through Messaging with consent on the effective category (PADR-051, PADR-046 Stage 09 note).
- Workflow permissions with publish-time escalation checks; automation actor; patient template field allow-list (PADR-051).
- Run history for support with IDs only (PADR-051).

Added — Not needed until measurements justify:
- Moving in-flight runs to a new version; an external durable-execution engine behind the Automation interface (PADR-051).

### Stage 10 changes and additions (2026-10-08)

Changes: none to earlier classifications. Correction of wording only: rollup recomputes run in pool (d), not "the bulk or polling pool" (PADR-049 Stage 10 note).

Added — Build for launch:
- Funnel cohort and activity views with link-method, provenance and unattributed splits, cohort maturity and parameter versions (PADR-052).
- Referral credit as a separate view next to first-touch source (Q-033); referral count report per referrer and month (enquiries, booked, attended; new and existing patients; revenue for revenue.view holders) with monthly lock and next-month adjustments (Q-041 and the owner's clarification; PADR-017 Stage 06 amendment as changed).
- Lifetime value by acquisition source (PADR-018 item 5, PADR-052).
- Rollup freshness: dirty keys from events, no-op suppression, one pending recompute per key, wait-for-replica rule (`target_lsn`), "data as of" from the replica replay timestamp, nightly recompute and full rebuilds (PADR-052).
- Custom-field breakdowns on demand; access rules for dashboards (revenue omitted without revenue.view, unreadable breakdowns omitted, viewer permissions on shared dashboards, drill-down through the list API) (PADR-052).
- Portfolio view for one owner across tenants through owner-granted Memberships (PADR-052).
- Meta and click-to-WhatsApp first-touch attribution capture; click ID erasable and never in rollups or logs (PADR-052, R-016).
- Workflow analytics from Automation's run-facts read view; staff activity counted only for origin `user` (PADR-052).

Added — Design the seam now, build later:
- Sending conversions back to Meta with click IDs (Conversions API), after legal confirmation (PADR-052).

Added — Not needed until measurements justify:
- Dedicated reporting worker pool; analytics store or warehouse; event-built projections; multi-touch attribution; a second replica dedicated to reporting (PADR-052).

### Stage 11 changes and additions (2026-10-11)

Changes: the Stage 04 classification "Full-text search over custom fields (Stage 11) — Not needed until measurements justify" is superseded by the Launch Scope Decision (Build for launch); recorded as an annotation (PADR-004 Stage 11 note).

Added — Build for launch:
- PostgreSQL search table with visibility tiers, written in the same transaction; name normalization with the platform variant dictionary; trigram and full-text matching; phone exact and last-digits search; exact Unite PIN within its clinic (PADR-053).
- Searchable flag on text custom fields (default off for sensitive and health) (PADR-053, PADR-004 Stage 11 note).
- Held-records search for retention_hold.view; erasure name sweep with a review list (PADR-053, PADR-029 Stage 11 note).
- `POST /v1/search`; no search text in URLs or logs; no query history; no result caching (PADR-053, PADR-013 Stage 11 note).

Added — Design the seam now, build later:
- Cross-script (Arabic letters ↔ English letters) transliteration key (PADR-053).
- Cross-tenant search for portfolio owners (per-tenant searches combined in memory) (PADR-053).

Added — Not needed until measurements justify:
- Separate search engine (UAE region only); search on a read replica; per-tenant indexes; message-body search (PADR-053).

## v1 Feature Scope (Proposed, Stage 01 — 2026-09-24)

Principle: small feature scope, production-grade foundation. The platform is genuinely multi-tenant from day one; the dental group's 3 locations are seed configuration, not product constraints.
Note (2026-10-07): the principle "small feature scope" is superseded by the Launch Scope Decision (complete product at launch); the table is kept as history, and its "Deferred" row and the "API: Internal API" row are superseded (Launch Scope Decision; PADR-013 Stage 06: one public-grade API).

| Area | v1 |
|---|---|
| Tenancy & Access | Multi-tenant from day one; any number of Locations, users, memberships within platform quotas; tenant provisioning by platform operator (no self-serve signup); roles from platform templates; MFA for admins and clinical roles (Stage 05: all staff on health tenants); idle timeout; login rate limiting; login audit |
| Relationships | Contacts, normalized phones, staff-confirmed deduplication, marketing consent, contact search by name and phone (CR-018) |
| Pipeline | Inquiries with first-touch attribution (Meta lead ads, website forms, WhatsApp); configurable stages; fixed outcomes; Deals for treatment plans |
| Tasks | Basic follow-up tasks: assignee, due time, related Contact/Inquiry, status, completion note (CR-020) |
| Messaging | WhatsApp via one provider behind a channel adapter; shared inbox; staff notifications for new inquiries |
| Scheduling & Unite | Create and cancel in Unite; polling per Location; needs_attention queue; per-booking timeline; reschedule requests become staff tasks |
| Automation | Small catalogue of triggers and actions; versioned durable runs; loop protection |
| Reporting | Funnel source → inquiry → booked → attended; revenue step per PADR-018 |
| Platform | Custom fields (JSONB + definitions), audit log, point-in-time backups, outbox, correlation IDs |
| Data onboarding | Import of existing contacts/leads from Ledsak and patients from Unite (Stage 03, approved: imported attribution kept with provenance, CR-022) |
| API | Internal API designed to PADR-013 rules (superseded 2026-10-07: one public-grade API used by the CRM's own clients and integrations, PADR-013 Stage 06) |
| Deferred | Reschedule from CRM, household linking UI (seam in model), lifetime value by source, signed outbound webhooks, self-serve tenant signup, cross-tenant reporting, referral commissions (superseded 2026-10-07: all Build for launch, Launch Scope Decision) |

Stage 02 additions (2026-09-29):
- Tenancy & Access: quotas visible to tenant admins; operator support access through approved, time-limited temporary Memberships visible to and revocable by tenant admins.
- Messaging: connection health status and pause on authentication failure; bulk messaging excludes contacts without consent.
- Platform: tenant lifecycle states and per-tenant maintenance mode (including workers); UAE hosting of all patient-data stores.
- Deferred: tenant-to-tenant configuration copy, custom domains, multi-region deployments.

Stage 03 additions (2026-10-01):
- Relationships: staff-confirmed merge with conservative consent; erasure (anonymize) with erasure ledger; retention hold; shared-number handling with marketing dedup per contact point.
- Scheduling & Unite: raw Unite code visible to support; unmapped codes to needs_attention; confirmation attempts recorded.
- Tenancy & Access: suspended state with admin read-only access and export; offboarding runbook.
- Data onboarding: leads imported as Contact + Inquiry; import review queue with a go-live threshold; imported attribution with provenance (replaces "source Imported", approved 2026-10-06 with PADR-014 amendment D); read-only import archive.
- Reporting: funnel reads published read views; imported attribution shown separately.
- Deferred: guardian linking UI (pending Q-028 evidence), multi-party Deals, subject links, group-booking UI, treating-relationship scopes (pending Q-030).

Stage 04 additions (2026-10-06):
- Platform: custom fields with types, validation, required, options (rename and retire), visibility by platform/vertical permission, data classification and erasure class; archive and purge with a dependency report; equality filters; custom-field read view for dashboards; guardrail quotas.
- Pipeline: Referrer link (Contact or Company) on Inquiries; referral report as the funnel filtered by referrer (approved 2026-10-06; Q-033 decides how it relates to first-touch attribution).
- Pipeline: lost-by-inactivity parameter, bounded and versioned, with a preview of bulk effects.
- Messaging: message category on every outbound message.
- Integrations: tenant-owned mappings for Meta custom questions, website form fields and Unite VisitTypes; unmapped-values list for tenant admins.
- Deferred: contact-time preferences (pending Q-036), custom-field range filters and sorting, per-tenant unique custom field values, carer / authorized representative (Q-034).

Stage 05 additions (2026-10-06):
- Tenancy & Access: individual accounts only; MFA for all staff (passkeys preferred); front-desk lock and one-tap user switch; in-app tenant switcher; role assignment per Location; escalation-proof role management with admin notifications; operator access read-only with 2 h default / 8 h maximum and tenant notification at emergency invocation.
- Relationships: retention-hold handling with retention.manage and retention_hold.view; objection record kept after erasure.
- Platform: audit of every patient-record view; encryption with UAE-region keys; managed secret store.
- Deferred: guardian and representative access, break-glass for members, subdomains and custom domains, badge tap.

Stage 06 additions (2026-10-07):
- API & Integrations: public API for outside integrations and the CRM's own clients; service clients and third-party app authorization managed by tenant admins; change feed; signed outbound webhooks with subscriptions and endpoint health; per-client usage and rate limits visible to tenant admins; partner sandbox; API changelog with deprecation notices.

Stage 07 additions (2026-10-07):
- Scheduling & Unite: changes in Unite seen within minutes (near window) and attendance within about 30 minutes; missing appointments confirmed by staff, never auto-cancelled; reschedule and cancel from the CRM verified against Unite before the patient is told; cancel-and-recreate in Unite recognized as a rebooking on a strong match; Finance revenue read idempotently.
- Integrations: one connection per Meta Page and per WhatsApp number per tenant (exclusive); Meta leads within minutes with an hourly catch-up sweep; hosted website forms; unmapped answers listed for the tenant admin; connection and template health visible to the tenant admin.
- Messaging: WhatsApp numbers with UAE storage at rest; template registry with Meta's category and status; 24-hour window handling; opt-in and opt-out records.

Stage 08 additions (2026-10-07):
- API & Integrations: outbound webhook endpoints show health (healthy, failing, paused), recent deliveries with status and response time, and dead deliveries that the tenant admin can replay; endpoints that keep failing are paused with a notice, and the receiver catches up from the change feed; a disabled (410) endpoint is reported to the tenant admin.
- Platform: background work is never lost and never run twice in parallel for the same appointment; one tenant's bulk work or one slow webhook receiver never delays another tenant's confirmations; work that has lost its purpose (a reminder for a past appointment) is dropped and shown on the timeline instead of being sent late.

Stage 09 additions (2026-10-07):
- Automation: tenant admins build workflows from platform triggers, conditions and actions; waits relative to appointment times follow reschedules automatically; reminders never fire for a past or moved appointment; a reschedule done in Unite as cancel-and-create does not trigger cancellation workflows; workflows that would loop are blocked at publish or auto-paused with an alert; each run's history is visible to admins and support; only people who hold the needed permissions can publish workflows that send messages.

Stage 10 additions (2026-10-08):
- Reporting: funnel by source and by referrer (never summed) with booked, attended and invoiced steps by Location and month, cohort and activity views, "data as of" that reflects the real replica lag; lifetime value by acquisition source; referral counts per referrer and month (enquiries, booked, attended; new and existing), locked monthly — the CRM calculates no commission money; portfolio view for owners of several tenants; ad-level attribution for Meta lead ads and click-to-WhatsApp ads; workflow analytics; dashboards that hide revenue and unreadable breakdowns from viewers without permission.

Stage 11 additions (2026-10-11):
- Search: find patients by phone in any format (or its last digits), by name with spelling tolerance (Mohammed / Muhammad / Mohamed, Abdul Rahman / Abdulrahman, typos), by Unite file number, and by searchable custom fields; results show only what the viewer may see; records under a retention hold are hidden from normal search; erased people cannot be found again; drill-down from dashboards opens the matching records.

## Launch Scope Decision (Owner decision, 2026-10-07 — EXPLICIT CHANGE)

Decision (project owner): the product launches as a complete, sellable SaaS product, not a phased MVP. There is no "v1 then add features later" plan for customer-facing features.

How this changes the records above:
- Terminology: "v1" in this document now means "launch release". "Build in v1" = "Build for launch".
- Every customer-facing feature previously listed as "Deferred" in the v1 Feature Scope or as "Design the seam now" moves to "Build for launch", unless it is blocked by an external fact (below):
  - Reschedule from the CRM (PADR-006: fresh read before write, verify after write; Q-017 still asks the tenant how staff work).
  - Household and guardian linking UI with guardian access rules (PADR-028 Stage 05 note); Deal Parties (PADR-014 A); subject links (PADR-014 B); group-booking UI (PADR-027).
  - Contact-time preferences (PADR-035); break-glass and treating-doctor scopes with the service relationship projection (PADR-007, PADR-033).
  - Range filters and sorting on custom fields through the typed index table (PADR-004); full-text search over custom fields (Stage 11); per-tenant unique custom field values.
  - Lifetime value by acquisition source (PADR-018 item 5); signed outbound webhooks and the change-feed API (PADR-013); SSO for larger tenants (PADR-010); per-tenant subdomains and custom domains (Q-027).
  - Self-serve tenant signup with plans and quotas (CR-023 change); tenant-to-tenant configuration copy; automated tenant restore, move and offboarding tooling (PADR-021, PADR-031); field promotion tooling (PADR-004).
  - Cross-tenant reporting for one owner of several tenants, and referral commissions: included, designed in Stage 10 (cross-tenant reporting must respect PADR-003 and use owner-granted access only).
- Blocked by external facts (built when the fact arrives, design ready now): authorized representative access (legal Q5, Q-034); keyed hash in the erasure ledger (legal Q4 follow-up, Q-029); Unite change detection beyond polling (Q-015 item 7).
- Mentor recommendation accepted with the decision: scale and infrastructure options are NOT customer features and stay triggered by measured load or customer demand, because building them before they are needed adds cost and failure modes without customer value: microservices, Kubernetes, dedicated search cluster, data warehouse and streaming pipeline, multi-region deployments, database-per-tenant premium tier, customer-managed keys, application-level field encryption, crypto-shredding, event-driven reporting projections. Each keeps its recorded seam and trigger.
- Consequence: larger build and longer time to the first paying tenant; the full feature list, build order and effort are set in Stage 16.
- Stage 06 note: referral commissions conflict with the Accepted PADR-017 worked example "commissions = out of scope"; the proposed amendment (commission report, not payments) awaits the owner (PADR-017 Stage 06).
- Stage 07 note: the integration scope above is complete for launch; what remains blocked by external facts in integrations is the vendor answers (Q-015, which tune values), the first tenant's WhatsApp number (Q-042), Meta access (Q-043) and the third-party platforms list (Q-040).
- Stage 08 note: no launch-scope change. The async design adds no customer feature; a separate queue product, static egress IPs for webhooks and streaming delivery stay measurement- or demand-triggered (PADR-049, PADR-050).
- Stage 09 note: the workflow engine (PADR-051) is Build for launch; moving in-flight runs between versions and an external workflow engine stay measurement-triggered.
- Stage 10 note (2026-10-08): referral commissions resolved by the owner (Q-041 and its clarification: referral counts only, locked monthly; PADR-017 amendment approved and changed); the Stage 06 conflict note above is closed. Cross-tenant reporting is the PADR-052 portfolio view. A warehouse, event-built projections and multi-touch attribution stay measurement-triggered.
- Stage 11 note (2026-10-11): full-text search over custom fields is Build for launch as designed in PADR-053 (the PADR-004 Stage 04 "not full-text searchable in v1" line is superseded by this decision; annotated in PADR-004). A dedicated search cluster stays measurement-triggered, with named triggers in PADR-053.

## Observability and Testing Principles (Proposed, Stage 00)

Status: Proposed (2026-09-23). Validate in Stage 14.

Observability:
- One correlation ID (e.g. booking ID) carried through channel message, CRM write, outbox job, Unite call, and confirmation.
- Per-booking timeline visible to support in the application, protected by permissions.
- Alert on absence of success (e.g. no successful sync for a location in 30 minutes), not only on errors.
- Alerts measured per tenant and per integration connection, not only globally.
- Symptom alerts: bookings stuck in outcome_unknown or needs_attention beyond a threshold.
- Queue health measured by oldest-job age, not queue size.
- Mass-deletion alert per tenant.
- Every alert has a named owner and a written response procedure; avoid alert fatigue.
- Logs correlate by IDs; no patient names or phone numbers in logs.

Testing:
- Vendor sandbox for real request/response formats; own simulator for failure scenarios.
- Simulator must model "create succeeded but response lost" (appointment appears later in getallappointments).
- Scheduled contract checks against the Unite sandbox to detect field renames and shape changes.
- Workflow tests use a controllable fake clock.
- Synthetic test patients only; never real clinic data.

Sources: Stage 00 Q9, Q11; Unite Appointment API v0.0.5 version history (R-001).

Stage 02 additions (2026-09-29):
- Observability: logs carry tenant_id as a field; redaction of names, phones, and SQL parameters is central in the logger; alerts on RLS policy-violation errors (wrong tenant context); connection health state per integration connection with named owners (tenant admin and platform operations); quota-approach alerts per tenant.
- Testing: CI isolation suite — every tenant table has RLS enabled, FORCE, and the standard policy; no deviating policy without approval; role grants checked (crm_app and crm_dispatcher); plain SET of the tenant setting rejected; pooled-connection alternation test including error and rollback; cross-tenant 404 test; restore-marker test (marked writes trigger no automations, outbox messages, or events); migration backfill verification per tenant.

Stage 03 additions (2026-10-01):
- Observability: unmapped vendor status code alert to platform operations; rollup freshness (absence-of-success) alert; import review queue aging alert with a named owner; recovery exceptions logged without identifiers.
- Testing: architecture tests (no core-to-vertical imports, no vertical columns on core tables); CI grant check that crm_app has no DELETE on audit tables; CI check that every published read view compiles after each migration; restore test that erased IDs in the live ledger are not restored; merge test that a consent withdrawal on either record survives; import test that shared phones never auto-merge; export verification (row counts and checksums).

Stage 04 additions (2026-10-06):
- Observability: unmapped tenant-owned values counted per connection with the tenant admin as owner; workflow-owner notice when a field used by a workflow is archived; deferred messages dropped after the appointment logged on the timeline; preview counts and audit for tenant parameter changes.
- Testing: every custom field write validated against its definition version; a condition on an archived or purged field fails closed (never treated as empty); API write to an archived field returns the stable error code; custom field migrations and promotions emit no business events; field keys and IDs cannot be reused; erasure removes custom field values from records, the typed index table (if built), audit value rows and import archive rows; the custom-field read view includes retired options with their labels; field visibility is enforced on API, export, search, list filters, template rendering, read views and caches; only the erasure role can delete audit value rows (CI grant check); rebuilds use stored outcome versions, not current parameters.

Stage 05 additions (2026-10-06):
- Observability: alerts and tenant-admin notifications for denied escalation attempts, emergency override invocation, operator access grants and expiries; key-use logging reviewed; login anomalies (rate-limit hits, MFA failures) per tenant; audit of every patient-record view and of every retention-hold view.
- Testing: authorization test per consumer path (API, screens, export, search, filters, saved views, dashboards, caches, templates; AI retrieval when built) for every sensitive permission, including revenue.view; escalation tests (edit own role, create-and-assign, assign-and-return) all denied and audited; Membership removal takes effect at the next request; a job started before removal does not deliver; an emailed link used after removal is refused; session overall and inactivity timeouts; operator Membership expiry ends access at the next request; shared saved views evaluated with the viewer's permissions; forbidden filters return the stable error; no Membership, role or permission data in tokens; integration credentials readable only inside the tenant transaction; objection record survives erasure and blocks re-contact after re-import.

Stage 06 additions (2026-10-07):
- Observability: change-feed lag per tenant (age of the oldest unsequenced entry) with an absence-of-success alert; webhook endpoint health per subscription with the tenant admin as owner; API error rates per client and per stable error code; idempotency replay and 409 `request_in_progress` counts per client (a spike means a client is retrying badly); 412 conflict rate per resource; 429 counts per client visible to the tenant admin; credentials-in-URL rejections; requests to deprecated fields or versions per client (to contact them before the sunset date).
- Testing: OpenAPI breaking-change check in CI against the published version; contract tests per endpoint including every stable error code; cross-tenant 404 identical to unknown (status, code, body shape, timing within noise); merged ID → 301 on GET and 409 on writes, never applied to the survivor; erased ID → 410 while in the ledger, 404 after; idempotency: same key and body replays the stored response and creates nothing (no automation fires), different body → 422, concurrent duplicate → 409, crash before commit leaves no key; PATCH without `If-Match` → 428, stale → 412; Merge Patch cannot delete collection members; action endpoints idempotent; unreadable fields omitted (not null) on every endpoint, filter on them → 403; change feed: a deliberately slow transaction that commits after a later one is still delivered (no gap), restore- and migration-origin writes appear in the feed, entries carry no personal data, expired cursor → 410; webhook signature verification with the published test vectors, rotation overlap, replayed `webhook-id` ignored by the reference receiver; token for Tenant A never reads Tenant B; disabled client refused at its next request; third-party grant never exceeds the approving admin's permissions; credentials in query strings rejected.

Stage 07 additions (2026-10-07):
- Observability: per Location, age of the last complete Unite snapshot (absence-of-success alert after 30 minutes); counts of `missing_in_external`, possible-rebooking and outcome_unknown items with their ages (owner: clinic; connection-level spikes to platform operations); mass-absence guard trips; daily contract-check results; polling calls per connection against the vendor limit; Meta reconciliation sweep recoveries (a non-zero count means webhook loss); inbox processing lag per tenant; parked unroutable notifications and their age; WhatsApp number quality rating, template status changes and template-level blocks (owner: tenant admin); absence of inbound WhatsApp traffic per number; signature-verification failures per endpoint.
- Testing: simulator scenarios for Unite — complete vs failed snapshot (a failed or partial fetch is never diffed); disappearing appointment (never cancelled automatically; reminder held; staff task created); mass disappearance (snapshot not diffed, alert); reschedule outside the window (missing then found); cancel-and-recreate (strong match links and sets reason rebooked; weak match goes to the queue; no "cancelled" message during the grace hold); create with lost response (reconcile finds it; no duplicate); reschedule timeout with each of the three fresh-read outcomes; front-desk edit between read and write (conflict detected); cancel after attendance (not sent); unknown status code; unparseable date; token expiry and failed refresh (connection paused, nothing retried blindly); time-zone conversion against the Location zone. Inbound — invalid signature rejected before storage; unknown Page parked with identifiers only; second tenant cannot connect an already-routed Page; duplicate `leadgen_id` creates nothing; lost webhook recovered by the sweep; paused tenant's notifications stored, not rejected; hosted form rejects disallowed origins and over-limit sources. WhatsApp — re-categorized template blocks only its sends and creates staff tasks with deadlines; consent checked against the effective category; free-form allowed only inside the 24-hour window; opt-out stops marketing at once.

Stage 08 additions (2026-10-07):
- Observability: per pool, kind and tenant — age of the oldest due item (the primary queue health signal, not queue length); claimed items whose lease has expired; items in `submitting` or `outcome_unknown` older than a threshold; dead items by owner and age (owner: clinic, tenant admin or platform operations per kind); dropped (expired) items per kind; per-tenant in-flight against caps; absence-of-success alerts for the feed sequencer (oldest unsequenced entry older than 60 s) and pollers (existing Unite alert); webhook endpoints by state, per-endpoint p95 latency and failure rate (owner: tenant admin), and a platform alert when many endpoints fail at once; work-table size, dead-tuple ratio and housekeeping lag (owner: platform operations).
- Testing: a worker killed after the external call but before recording → the reclaimed item is treated as `outcome_unknown`, reconciles, creates no duplicate appointment and no second confirmation; a worker whose lease expired cannot record an outcome over the next worker (fencing by attempt); two workers cannot claim items with the same ordering key at once (unique index), including a cancel and a reschedule for one appointment; fairness — one tenant with 10 000 due bulk items does not delay another tenant's P0 send beyond the target; bulkheads — a webhook receiver answering in 25 s does not delay transactional sends or other endpoints, and is marked failing after the timeout; 410 disables an endpoint; 429 with Retry-After slows only that endpoint; `webhook-id` is stable across retries; SSRF — endpoints resolving to private, loopback or metadata addresses and redirects are refused; restore-, migration- and import-origin writes create feed entries but no business events or work items for automations and messages; paused tenant's items are not claimed while the sequencer keeps running, and expired items are dropped on resume; a user-started job delivers nothing after the user's Membership is removed; every registered work kind declares pool, ordering key, expiry, pause behaviour, retry policy and dead-letter owner (CI).

Stage 09 additions (2026-10-07):
- Observability: per workflow — runs started, blocked (fail-closed), exited by guard with reason, steps dropped as expired, action rate against its baseline, circuit-breaker trips (owner: workflow owner and tenant admins); timer lag (due vs executed) per tenant in pool b; runs waiting on `missing_in_external` bookings; workflows whose publisher lost their Membership.
- Testing (on a controllable clock): an anchored reminder follows a reschedule (one reminder, for the new slot) and is dropped for a past appointment; moving an appointment inside the reminder window sends at once only if still useful; a cancel-and-recreate in Unite triggers no cancellation workflow (grace hold, then reason rebooked); restore-, migration-, import- and parameter-change-origin writes start no runs; a replayed idempotent request starts no run; a duplicated or late business event starts one run at most; a no-op write starts nothing; two workflows that feed each other stop at the origin rule, and opted-in chains stop at depth 3; the circuit breaker pauses a runaway workflow and alerts; a step retried after a crash sends one message and creates one Task; a condition on an archived field blocks the run and notifies the owner; a paused tenant's timers are held and expired ones dropped on resume; retention-hold, merged and erased records end their runs; a publisher cannot publish a workflow using permissions or fields they lack; patient templates cannot insert sensitive or health fields; Task templates omit fields the assignee cannot read; every registered trigger and action declares guard, expiry and idempotency key (CI).

Stage 10 additions (2026-10-08):
- Observability: per tenant, age of the oldest dirty rollup key (alert above 15 minutes; owner: platform operations); replica replay lag (alert above 60 seconds); absence of successful recomputes in pool (d) for 30 minutes; recompute items re-queued because the replica was behind (count and wait time); rollup rebuild progress after restore or definition change; dashboards show "data as of" and pending cells.
- Testing: an artificially delayed replica never produces a "fresh" stale rollup (the item waits for `target_lsn`); a nightly re-read of unchanged invoices dirties no key and writes no feed entries; 300 changes to one key produce one recompute; a restore followed by a rebuild restores funnel counts with no events; a late rebook link moves revenue from one period's key to another and both are recomputed; revenue columns are omitted for a viewer without revenue.view on dashboards, shared dashboards, drill-down and the portfolio view; a breakdown by an unreadable field is omitted; the portfolio view runs one transaction per tenant and drops a tenant at the next request after its Membership is revoked; a closed referral month never changes and a later cancellation, corrected link or referrer correction appears as an adjustment in the next month; each Inquiry counts at most once per step; returning patients are counted and labelled existing; `ctwa_clid` is removed by erasure and never appears in logs, rollups or the change feed; staff-activity counts exclude origin `automation`.

Stage 11 additions (2026-10-11):
- Observability: search latency (p50/p95) and statement-timeout counts per tenant, with no query text; search-table rebuild progress after restore, migration or variant-dictionary change; erasure review lists open and their age (owner: tenant retention.manage holders); held-records search use audited.
- Testing: a receptionist without the health permission searching a word that appears only in a health-tier field gets no result, no count difference, no snippet and no suggestion; the same search by a permission holder finds it; a named-field API filter on that field returns 403 `filter_not_permitted`; a free-text query never errors on a hidden match; out-of-scope records are neither returned nor counted; another tenant's records never appear (RLS); a held record is absent from normal search and present in the audited held-records search; after erasure the person is not found, a restore followed by a rebuild does not bring them back, and the erasure name sweep lists another Contact's note that mentions them; search text never appears in logs, URLs or telemetry; Mohammed / Muhammad / Mohamed, Abdulrahman / Abdul Rahman and "Al Mansoori" / "Almansoori" find each other; +971 50 123 4567, 0501234567 and the last 7 digits find the same Contact; a Unite PIN matches only within its clinic; `ctwa_clid` is not searchable; Arabic-letter names are found within Arabic on the chosen managed PostgreSQL (proof).
