# CRM Architecture Decisions — Index (read this first)

Re-organized on 2026-10-14 (Stage 16, explicit structure change, not silent). The former single file `claude/05_CRM_ARCHITECTURE_DECISIONS.md` (Part 1, about 378 KB) exceeded the project tool's full-read limit, so it is split by decision range. Every file below can be read in full. Content was moved verbatim; only Status lines changed for the decisions accepted on 2026-10-13/14.
Stage 17 (2026-10-16, explicit structure change, not silent): Stage 17 decisions are recorded in a new file, `claude/05f_CRM_DECISIONS_STAGE17-.md`, instead of appending to 05e.

## Files and reading order

| File | Holds |
|---|---|
| `claude/05_CRM_DECISIONS_INDEX.md` | This index: rules, status of every decision, where to find it |
| `claude/05a_CRM_DECISIONS_001-018.md` | Original header, ADR template, PADR-001 to 018 |
| `claude/05b_CRM_DECISIONS_019-034.md` | PADR-019 to 034 |
| `claude/05c_CRM_DECISIONS_035-048.md` | PADR-035 to 048 |
| `claude/05d_CRM_DECISIONS_049-053_SCOPE.md` | PADR-049 to 053; v1 Scope Classification; v1 Feature Scope; Launch Scope Decision (2026-10-07); Observability and Testing Principles with additions up to Stage 11 |
| `claude/05_CRM_ARCHITECTURE_DECISIONS_PART2.md` | PADR-054 to 059; notes, changes and additions from Stages 12–14 (unchanged; its header still describes the old two-part layout) |
| `claude/05e_CRM_DECISIONS_STAGE15-16.md` | Stage 15 records (merged from the retired checkpoint claude/13), Stage 16 owner decisions, the standing legal rule, the consolidated readings of the 26 decisions accepted on 2026-10-14, PADR-060 to PADR-068, amendments (including the 2026-10-15 corrections and safety additions), country-neutral changes |
| `claude/05f_CRM_DECISIONS_STAGE17-.md` | Stage 17 context check, PADR-069 (stack choices inside PADR-068 and the own work-queue dispatcher, with the spike) and its recorded corrections, PADR-070 (staff UI: design system, shadcn/ui and 21st.dev, frontend stack) |

Precedence: a later record overrides an earlier one where they differ: 05f > 05e > Part 2 > 05a–05d. Inside a decision, later notes (Stage NN note, Launch Scope note, RECORDED CHANGE, AMENDMENT) refine the original Decision text. For the decisions accepted on 2026-10-14, the consolidated reading in 05e section 4 governs.

## Rules (unchanged)

- Every significant architecture decision is recorded here, with Decision, Problem/Context, Alternatives, Reason, Trade-offs, Risks, Operational Impact, Security/Scalability Impact, Future Migration Path, Sources.
- Nothing changes silently. An Accepted decision changes only through a recorded amendment approved by the owner.
- "v1" and "Build in v1" mean the launch release ("Build for launch", Launch Scope Decision).
- Standing owner rule (2026-10-14): legal and regulatory matters belong to the owner's team; the product hard-codes no jurisdiction's rules and ships compliance mechanisms as settings; no legal question is a development gate (05e section 1).
- Next number: PADR-071.

## Status of every decision (68 Accepted, 1 Recorded, 1 Proposed — 2026-10-17)

| PADR | Title | Accepted | File |
|---|---|---|---|
| 001 | Four-layer placement: Core, Vertical Module, Tenant Configuration, Integration Adapter | 2026-10-06 | 05a |
| 002 | Naming convention | 2026-10-06 | 05a |
| 003 | Tenant isolation: shared database, tenant_id, RLS plus application scoping | 2026-10-06 | 05a (implementation note on the policy form: 05f) |
| 004 | Custom fields: JSONB values + definitions table + typed index table | 2026-10-06 | 05a |
| 005 | Asynchronous processing: transactional outbox and explicit state machines | 2026-10-08 | 05a |
| 006 | Unite appointment ownership model (external booking systems) | 2026-10-14 | 05a, 05e §4 |
| 007 | Authorization: tenant-configurable roles over platform-defined permissions and scopes | 2026-10-14 | 05a, 05e §4 |
| 008 | Modular monolith | 2026-10-13 | 05a |
| 009 | Workflow automation: constrained, versioned, durable | 2026-10-08 | 05a |
| 010 | Identity: global identity, per-tenant memberships, tenant-bound tokens | 2026-10-14 | 05a, 05e §4 |
| 011 | Backup and recovery | 2026-10-14 | 05a, 05e §4 |
| 012 | Analytics and search: rollups and PostgreSQL first | 2026-10-08 | 05a |
| 013 | Public API contract principles (amended 2026-10-14: attendance actions, slot reservations) | 2026-10-08 | 05a, 05e §7 |
| 014 | Core CRM entity model: Contact, Inquiry, Deal, Booking, Conversation | 2026-10-06 | 05a |
| 015 | Tenant hierarchy | 2026-10-14 | 05a |
| 016 | Module boundaries | 2026-10-08 | 05a |
| 017 | Configuration placement rules | 2026-10-06 | 05a |
| 018 | Revenue attribution rule | 2026-10-08 | 05a |
| 019 | Tenant context: resolution and propagation | 2026-10-08 | 05b |
| 020 | Tenant boundary outside PostgreSQL | 2026-10-14 | 05b, 05e §4 |
| 021 | Tenant lifecycle: provisioning, maintenance, restore, export | 2026-10-14 | 05b, 05e §4 |
| 022 | Quotas, fairness and priority (plan limits) | 2026-10-14 | 05b, Part 2, 05e §4 |
| 023 | Platform operator access through temporary Membership | 2026-10-14 | 05b, 05e §4 |
| 024 | Hosting and data residency (superseded in substance by PADR-060) | 2026-10-14 | 05b, 05e §4–5 |
| 025 | Schema changes on the shared database | 2026-10-14 | 05b |
| 026 | Vertical extension mechanism | 2026-10-14 | 05b |
| 027 | Booking structure and status model | 2026-10-14 | 05b, 05e §4 |
| 028 | Contact relationships and shared contact points | 2026-10-14 | 05b, 05e §4 |
| 029 | Deletion semantics, erasure and retention | 2026-10-14 | 05b, 05e §2.3 |
| 030 | Related record sets and per-tenant export format | 2026-10-14 | 05b |
| 031 | Tenant lifecycle states and offboarding | 2026-10-14 | 05b, Part 2, 05e §4 |
| 032 | Data migration from previous systems | 2026-10-14 | 05b, 05e §4 |
| 033 | Relationship data for authorization scopes (service relationship) | 2026-10-14 | 05b |
| 034 | How Reporting reads other modules' data | 2026-10-08 | 05b |
| 035 | Outbound message categories and contact-time preference | 2026-10-14 | 05c, 05e §4 |
| 036 | Field catalogue and field-level visibility | 2026-10-14 | 05c |
| 037 | External field mapping ownership and unmapped values | 2026-10-14 | 05c |
| 038 | Tenant parameters that affect metrics | 2026-10-08 | 05c |
| 039 | Authentication and sessions | 2026-10-14 | 05c, 05e §4 |
| 040 | Authorization model details | 2026-10-14 | 05c, 05e §4 |
| 041 | Encryption, keys and secrets | 2026-10-14 | 05c, 05e §4 |
| 042 | Retention and erasure roles | 2026-10-14 | 05c, 05e §2.3 |
| 043 | Change feed and outbound webhooks (amended: origin `assistant`) | 2026-10-08 | 05c, Part 2 |
| 044 | API clients, authentication, scopes and rate limits | 2026-10-08 | 05c |
| 045 | Inbound routing and inbox | 2026-10-08 | 05c |
| 046 | Unite adapter: change detection and reconciliation | 2026-10-08 | 05c |
| 047 | External write operations (create, cancel, reschedule) | 2026-10-08 | 05c |
| 048 | WhatsApp channel adapter (amended 2026-10-14: storage region per number) | 2026-10-08 | 05c, 05e §7 |
| 049 | Asynchronous work: PostgreSQL work queue (amended: pool (e)) | 2026-10-08 | 05d, Part 2 (claim rules as built: 05f) |
| 050 | Outbound webhook delivery | 2026-10-08 | 05d |
| 051 | Workflow runtime | 2026-10-08 | 05d |
| 052 | Reporting read model (amended 2026-10-14: primary reads until a replica exists) | 2026-10-08 | 05d, 05e §7 |
| 053 | Search architecture (amended 2026-10-14: script and language packs) | 2026-10-11 | 05d, 05e §7 |
| 054 | AI architecture: gateway, bounded autonomy, permissions, retrieval, prompt injection, cost (amended 2026-10-13/14) | 2026-10-12 | Part 2, 05e §2.2, §7 |
| 055 | Infrastructure, hosting, deployment, scaling and recovery (amended 2026-10-14) | 2026-10-12 | Part 2, 05e §7 |
| 056 | AI provider path (Target A in force; Target B archived) | 2026-10-13 | Part 2 |
| 057 | Test strategy, proofs, release gates and the AI region guard (amended 2026-10-14) | 2026-10-13 | Part 2, 05e §7 |
| 058 | Backups, recovery targets, drills and the restore follow-up (amended 2026-10-14) | 2026-10-13 | Part 2, 05e §7 |
| 059 | Observability, SLOs, alerting, on-call and runbooks (amended 2026-10-14) | 2026-10-13 | Part 2, 05e §7 |
| 060 | One country-neutral production deployment | 2026-10-14 | 05e §5 |
| 061 | Scheduling as the booking system of record when a Location has no booking connection | 2026-10-14 | 05e §6 |
| 062 | Patient notification types and the message cutover | 2026-10-15 | 05e §11.2, §12 |
| 063 | First sync of a new external connection | 2026-10-15 | 05e §11.3, §12 |
| 064 | Campaigns (retargeting) | 2026-10-15 | 05e §11.4, §12 |
| 065 | Workflow catalogue additions and confirm-by-reply | 2026-10-15 | 05e §11.5, §12 |
| 066 | Platform billing | 2026-10-15 | 05e §11.6, §12 |
| 067 | Import tooling details (with the erasure fingerprint, option b) | 2026-10-15 | 05e §11.7, §12 |
| 068 | Technology stack and client scope (TypeScript, React, responsive web first) | 2026-10-15 | 05e §12.2 |
| 069 | Stack choices inside PADR-068 and the own work-queue dispatcher (with recorded corrections: TypeScript 5.9.3) | Recorded 2026-10-16 (mentor decision within PADR-068's delegation; owner confirmation on the Stage 17 decision list) | 05f §2 |
| 070 | Staff UI: design system, component sources (shadcn/ui foundation, vetted 21st.dev) and frontend stack (Vite SPA); proposed amendment to PADR-057 C (UI gates) | PROPOSED 2026-10-17 (owner direction for shadcn and 21st.dev; rest mentor design, on the Stage 17 decision list) | 05f §3 |

## Where to find common topics

- Tenant isolation: 003, 019, 020. Identity and access: 010, 039, 040, 044, 023. Custom fields and configuration: 004, 017, 026, 036, 037, 038.
- Bookings: 014, 027, 006, 046, 047 (external systems), 061 (CRM as system of record). Messaging: 035, 048, 045. Workflows: 009, 051.
- Async and events: 005, 016, 043, 049, 050. Reporting and search: 012, 018, 034, 052, 053. AI: 054, 056.
- Lifecycle, erasure, recovery: 021, 029, 030, 031, 032, 042, 011, 058. Infrastructure and operations: 008, 055, 057, 059, 060. Plans and limits: 022.
- Notifications, campaigns, first sync, imports, billing, stack: 062–068 (05e §11–12); framework, libraries and the work queue as built: 069 (05f); staff UI, design system and components: 070 (05f).
