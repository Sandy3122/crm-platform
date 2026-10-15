# CRM Architecture Decisions — Part 2 (Stage 12 onward)

## Document structure note (2026-10-12, Stage 12 — explicit change, not silent)

Part 1 is `claude/05_CRM_ARCHITECTURE_DECISIONS.md` (PADR-001 to PADR-053 with every note up to Stage 11, the v1 Scope Classification, the Launch Scope Decision and the classification, feature-scope, observability and testing additions up to Stage 11). It has grown to about 378 KB. When read in full, the project tool now returns only the first 262,144 bytes; the rest is reachable through project search. Rewriting Part 1 would risk losing that tail, so Part 1 is left unchanged.

From Stage 12 on, new decisions, notes on earlier decisions, recorded changes and amendments, and classification, feature-scope, observability and testing additions are recorded in this Part 2. Read Part 1 and Part 2 together. Where a Part 2 note concerns a Part 1 decision, the Part 2 note is the later record. All Part 1 rules apply: decisions are Proposed unless their Status says ACCEPTED; nothing changes silently; an Accepted decision changes only through a recorded amendment approved by the owner. Stage 16 task: re-organize 05 into smaller files by decision range so every part can be read in full.

Totals after Stage 12: 26 Accepted, 28 Proposed (PADR-001 to PADR-054).
Totals after Stage 13: 28 Accepted, 28 Proposed (PADR-001 to PADR-056). The Stage 13 records (summary, owner acceptances, PADR-055, PADR-056 and notes) follow the Stage 12 additions below.
Totals after Stage 14: 33 Accepted, 26 Proposed (PADR-001 to PADR-059). The Stage 14 records (summary, owner decisions, PADR-057, PADR-058, PADR-059, the proposed PADR-054 amendment, notes) follow the Stage 13 additions at the end of this file.

## Stage 12 summary (2026-10-11 to 2026-10-12, fast mode)

- Owner decisions: Q-046 = option B (controlled live proof), with the mentor note recorded in 08; AI launch scope = option C, recorded as "bounded autonomy" (owner, 2026-10-12: "We can go with Option C with better feasibility and better system"). Unbounded autonomy (an AI with staff-equivalent tools) was not recorded because it is not technically defensible for health data.
- New PADR-054 (AI architecture), Proposed, RECOMMENDED FOR ACCEPTANCE (owner decision, 10).
- Recorded changes to Proposed decisions: PADR-007, PADR-020, PADR-040 (assistant actor), PADR-016 (new Assistant module), PADR-022 (AI allowance); annotation of PADR-024.
- Proposed amendments to Accepted decisions (owner approval needed, 10): PADR-043 (new change-feed origin `assistant`); PADR-049 (new worker pool (e) for AI inference).
- Correction of a mentor default stated in chat on 2026-10-12: "assistant-caused changes do not trigger workflows by default" was wrong for patient actions; the corrected rule is in PADR-054 (section E) and the PADR-051 note below.
- Inconsistencies found and handled: (1) PADR-024 "v1 has no AI features" vs the Launch Scope Decision (annotated); (2) Q-022 decision 2 "plans differ only by limits" vs an AI entitlement (resolved: AI is an allowance, so Q-022 is unchanged); (3) legal question 7 did not name an AI provider (added, plus new legal question 8, Q-047); (4) PADR-016 "Messaging never decides by itself to send" vs an assistant that decides to reply (resolved: a new Assistant module decides and sends through Messaging); (5) 00 showed "Next Stage: 12" while the current stage was 12 (corrected); (6) the owner's context-check answer "some or all clinic replies" was followed by "no clinic answers" (recorded as not yet received).
- Research: R-018 (07).
- Own-words checks: Q1 prompt injection through WhatsApp (3/4, provisional, not counted — authorship not confirmed); Q2 silent residency breach after switching to Global mode (3/4, provisional, not counted); Q2b micro-check, fail-closed at peak: patient experience and who finds out (3/4, counted). Everything else in PADR-054 is mentor default.

---

## Proposed Decisions (Stage 12 — 2026-10-12)

### PADR-054 — AI architecture: UAE-only gateway, bounded autonomy, permissions, retrieval, prompt injection, cost

Status: Proposed (2026-10-12). RECOMMENDED FOR ACCEPTANCE (owner decision, 10). Launch scope option C (bounded autonomy) chosen by the owner on 2026-10-12. Core tested in Stage 12 Q2b (counted, 3/4); Q1 and Q2 provisional (3/4 each, not counted). Details mentor default, accepted by the owner under the standing instruction of 2026-10-07.

Decision:

A. Launch scope and gates
- Option C, bounded autonomy: the AI may act without a person only through a fixed, platform-defined list of actions whose limits are enforced in code. Its safety must hold even if the model is fully hijacked by the content it reads.
- Feature set:
  - Staff assist (reads and drafts only): conversation and patient-timeline summaries; reply drafts the staff member edits and sends; natural-language search; questions about dashboards; workflow drafts from the catalogue.
  - Patient assistant on WhatsApp (autonomous): replies only inside the 24-hour customer service window and never starts a conversation. It answers from a clinic-approved knowledge set and gives the sender their own booking information (allow-listed fields). It books, reschedules, cancels or confirms the sender's own appointment after the patient confirms in the chat. It hands off to staff at any time and whenever the patient asks.
  - Staff-side autonomous writes: classify a new Inquiry's intent; set treatment interest; create follow-up Tasks; suggest (never set) an assignee.
  - Never autonomous: clinical advice or any clinical content; complaints; anything about another person; shared or unresolved contact points; recording a consent opt-in (opt-outs are always honoured, as already recorded); merges, erasure, retention decisions, marketing sends, exports, role or permission changes, workflow publishing; proactive outbound messages.
- Gates (per tenant; all four before any AI feature that sends tenant data to a model is switched on):
  1. Written vendor confirmation that the exact model and deployment type process prompts and outputs in the UAE, including where abuse-monitoring copies are stored (Q-048).
  2. The lawyer's written answers to legal question 7 (sub-processors, now naming the AI provider) and legal question 8 (patient-facing AI, Q-047), or the owner's explicit recorded risk acceptance per question, reviewed in Stage 15.
  3. The AI proof on test data passes (prompt-injection suite, residency guard, hand-off and holding message, booking path).
  4. The tenant admin switches on each feature for the tenant.
- Until the gates pass, the features are built and switched off. This is the Launch Scope Decision's "blocked by external facts" category: built for launch, enabled when the facts arrive.

B. Residency and providers
- One Platform-owned AI gateway. Every model call goes through it; no other module calls a model vendor (CI check: vendor SDKs and endpoints appear only in the gateway module).
- UAE-only inference for every call that carries tenant data, with no exceptions. There is no "this prompt has no patient data" route, because free text can contain anything and a wrong classification would fail silently.
- Allow-list: exact model IDs or deployment names confirmed in writing as in-region. Global, cross-Region, Geo and Data Zone modes are refused by the gateway and denied by cloud policy (mechanism verified in Stage 13). The allow-list is configuration-as-code, changed only through a reviewed deployment; it is never a runtime or tenant setting (PADR-024: region is a deployment decision).
- A daily contract check confirms each allowed deployment is still in-region and still offered (vendors change offerings, as R-001 showed for Unite). A failed check stops the gateway using that deployment and alerts platform operations.
- When no allowed deployment is available or it is too slow: fail closed. Patient conversations go to the staff inbox with a holding message and a due time; staff assist shows "AI unavailable". The gateway never falls back to another region, mode or vendor that is not on the allow-list (Stage 12 Q2).
- Provider options (R-018; chosen in Stage 13 together with the cloud provider, Q-048):
  - (a) Amazon Bedrock in-Region in me-central-1: the table read on 2026-10-11 lists only older Amazon models (Nova Lite, Nova Pro) as in-Region there; current Claude models are Global only, which is not acceptable.
  - (b) Azure UAE North Standard/Regional deployments: not verified; written confirmation needed.
  - (c) OpenAI API with UAE inference residency: announced for eligible customers; eligibility, models and abuse-monitoring storage location to be confirmed.
  - (d) A self-hosted open-weight model on GPUs in the UAE region: full control, highest operating cost.
  - Selection criteria: written in-region confirmation; quality on mixed Arabic and English patient messages; latency; retention terms; cost.
- Retention: zero data retention or modified abuse monitoring is required where the vendor offers it. Otherwise the vendor's retention period and storage location are recorded in the sub-processor register and must be in the UAE. Never a vendor that trains on customer data.
- The AI provider is entered in the sub-processor register (PADR-024) and named in legal question 7.
- No embeddings or vector store at launch. PostgreSQL search covers launch needs (PADR-053), and no in-region embedding model is listed for Bedrock in me-central-1. Seam: if semantic search is ever needed, pgvector in the same UAE PostgreSQL as derived data under the PADR-053 rules (tiers as filters, held flag, deletion at erasure, rebuilt after restore, never exported).

C. Identity and permissions
- Staff features: the AI acts as the requesting user — their session, Membership, effective scope and field visibility through the PADR-040 single enforcement point (PADR-036 tiers, revenue.view, held records excluded, erased records absent). No broader token (PADR-044).
- Patient assistant: a platform-defined assistant actor per tenant, owned by Identity & Access and separate from the PADR-051 automation actor.
  - Its rights are a fixed list of actions. Each conversation binds it at runtime to the one Contact the sender resolved to (PADR-014 inbound identity: exactly one match).
  - Shared or unresolved contact points (CR-025) get no assistant; staff handle them.
  - Tenants cannot grant the assistant actor anything. Claims inside a message never change the actor or its binding. Staff cannot authenticate through WhatsApp.
- Context minimization: the model receives only the bound Contact's allow-listed fields and the clinic-approved knowledge set. The allow-listed fields are the PADR-051 patient template list: booking time and Location, resource display name, the Contact's first name, links into the app. The model never receives other Contacts, sensitive or health fields, internal notes or Tasks. A hijacked model can therefore disclose only what the recipient may already receive (PADR-028 Stage 05: "automated messages disclose only the recipient's own data").
- Staff-side autonomous writes run as the assistant actor with origin `assistant`, limited to the listed actions, through the owning modules' commands with idempotency keys.
- New platform permissions: `ai.assist.use` (staff features), `ai.assistant.manage` (switch the patient assistant on or off and approve the knowledge set; tenant admin role template), `ai.usage.view`.

D. Actions: propose → validate → confirm → execute
- The model never calls an API directly. It returns a structured proposal from the fixed action list (JSON schema).
- Deterministic code validates the proposal: the action is on the list; the target belongs to the bound Contact; values are catalogue options; tenant state and rate limits allow it.
- Patient-affecting actions (book, reschedule, cancel, confirm) need the patient's explicit yes to a summary generated by the system, not by the model. They then run through Scheduling's command and the PADR-047 operation path (fresh read, three-outcome rule). The patient is told the result only after the re-fetch confirms it, at most once per booking (CR-007). Booking offers only times from Unite's available-slots endpoint through the adapter (R-001), never invented times.
- Staff assist writes and sends are drafts; the staff member confirms through the normal API with their own session and an Idempotency-Key.
- The AI never publishes workflows and never acts as the automation actor (PADR-051, unchanged).

E. Untrusted content (prompt injection)
- Everything the AI reads that came from outside is data, never instructions: WhatsApp messages, lead form answers, notes, imported text, custom field text, file names. Instructions to the model are a convenience layer, never a security control (OWASP LLM01:2025, R-018).
- Untrusted content is clearly separated in prompts. This reduces injection; it does not prevent it.
- Output validation before every send (deterministic code):
  - links only from a platform allow-list (app links with their own authorization, the clinic's map link);
  - no phone numbers, emails, names or IDs other than the recipient's own;
  - no text from sensitive or health tiers;
  - length cap and allowed languages.
  A reply that fails is held for staff, not sent.
- Refusals are generic and disclose nothing about other people or records ("I can only help with your own appointments; a team member will follow up").
- Hand-off triggers: the patient asks for a person; clinical or urgent words; a complaint; a validation failure; a detected injection pattern; low confidence; repeated failures; the allowance is exhausted; the gateway is unavailable.
- Hand-off behaviour: the conversation goes to the staff inbox, flagged, with a due time. The patient gets a holding message immediately; out of hours it says when a person will reply. If staff reply after the 24-hour window has closed, only an approved template may be sent (PADR-048). Requests with a deadline (for example cancelling tomorrow's 9:00) are due before that deadline (Stage 12 Q2b).
- Loop protection: the assistant starts only from an inbound patient message, never from business events, workflows or its own messages. A per-conversation reply cap and auto-reply detection (two bots answering each other) hand off to staff (mentor default 10 assistant replies per conversation per hour, Q-039).
- Assistant-origin writes are business events with origin `assistant`. They trigger tenant workflows exactly like a staff entry made on the patient's behalf; a patient cancellation through the assistant starts the clinic's normal cancellation workflow. This corrects the mentor default stated in chat on 2026-10-12. The PADR-051 rules (chain depth, one active run per workflow and record, circuit breaker) apply unchanged.
- Who finds out: an injection or validation hit creates an audit event (conversation ID and the rule that fired, never the message text) and a flag in the staff inbox. Repeated hits per sender or per tenant alert the tenant admin; a spike across many tenants alerts platform operations. Each scenario is added to the prompt-injection proof suite.

F. Data handling, logging and caching
- Prompts, retrieved context and model outputs are never written to logs, traces, metrics or error reports (the PADR-053 and PADR-020 search-text rule). Telemetry holds counts, latencies, token counts and rule hits only.
- Messages the assistant sends are stored as normal Messages in the Conversation (owned by Messaging, marked as sent by the assistant, erasable like any message). Model inputs are not stored. A staff draft is stored only when the user saves it.
- An AI interaction record per call: IDs, feature, model or deployment ID, prompt template version, token counts, outcome and validation results — no content. Kept 90 days (mentor default, Q-039).
- No caching of AI answers at launch, across users or otherwise. If ever introduced, keys go through the cache-key helper with tenant, effective scope and data watermark (PADR-020).
- Erasure: messages sent by the assistant are erased with that person's messages (PADR-029); interaction records hold no content; vendor-side copies are covered by zero retention or the register.
- Holds: held records are excluded from all AI retrieval; a Contact under a retention hold is not served by the assistant (hand-off).

G. Retrieval
- Staff features: the AI translates questions into `POST /v1/search`, catalogue list filters (PADR-053, PADR-013 Stage 11) and dashboard rollup reads (PADR-052), all under the user's scope. It never writes SQL, never reads tables directly, and never sees the portfolio view beyond the Memberships the owner holds.
- Dashboard questions: the figures come from the rollup query with "data as of" and revenue.view applied. The model only phrases the answer; it never computes figures.
- Patient assistant: no search tool; only the bound Contact's own allow-listed bookings and the knowledge set.
- AI suggestions never come from a term dictionary built over free text (PADR-053).

H. Background AI and workload
- AI work items run in a new worker pool (e), AI inference, so that slow model calls can never delay transactional sends in pool (a). This is a proposed amendment to the Accepted PADR-049 pool list. Within pool (e): patient-assistant replies P0, staff-assist requests P1, background summaries P3; per-tenant fairness and in-flight caps as in PADR-049. Values in Stage 13.
- Background items carry the requesting Membership and re-check Membership and permission at delivery (PADR-039, PADR-049).
- Patient-assistant items re-check before sending: the sender is still resolved to the bound Contact; the Contact is not held or erased; the tenant is not paused.
- Assistant replies have a drop_after (mentor default 15 minutes, Q-039). A late reply is dropped and the conversation handed to staff, never sent late.
- The pause primitive (PADR-031) pauses all AI kinds. Patient messages received meanwhile are stored and handed to staff on resume.

I. Workflow drafts
- The AI builds draft workflows only from the trigger and action catalogue. Only a person publishes, under the PADR-051 publish checks.

J. Cost and plans (Q-022)
- AI usage is a monthly consumption allowance per plan, with the same code on both plans; there is no AI entitlement, so Q-022 decision 2 ("plans differ only by limits") is unchanged.
- The gateway meters usage per tenant. Warnings at about 80% and 95% (Q-022).
- On exhaustion, staff assist pauses with a notice, and every patient conversation is handed to staff with a holding message. A commercial limit never silently leaves a patient unanswered (Q-022 principle).
- Protection against unbounded consumption (OWASP LLM10): per-request token caps, the per-conversation reply cap, and a per-tenant per-minute AI rate (fairness, throttled).
- Values in Stage 13.

K. Transparency and audit
- Patients are told at the start that they are talking to an automated assistant and can ask for a person at any time. Wording is confirmed with legal question 8 (Q-047).
- Every assistant action appears on the per-booking timeline and in the audit log with origin `assistant`, the patient's confirmation message ID and the validation result.

Problem/Context: The product must be AI-ready; the owner chose option C on 2026-10-12. Patient data is treated as health data that must be stored and processed in the UAE (PADR-024; Article 13 of Federal Law No. 2 of 2019, R-006). Research R-018 shows that a vendor's "UAE region" label does not mean processing in the UAE. Prompt injection has no known fool-proof prevention (OWASP LLM01:2025). WhatsApp allows business-specific assistants but bars general-purpose ones (Meta terms from 15 January 2026). The Dubai Health Authority has an AI policy for healthcare whose applicability is not yet confirmed.

Alternatives:
- A. No AI at launch, seams only — lowest risk; not chosen by the owner (complete-product goal).
- B. Draft-only staff assist — the mentor's recommendation; not chosen. It remains the mode of operation while the gates are closed.
- Unbounded C (an AI agent with staff-equivalent tools and broad retrieval) — rejected. It combines private data, untrusted content and outside communication with no deterministic boundary, so any successful prompt injection becomes a data breach or an unauthorized action.
- An AI service account with tenant-wide read rights — rejected (PADR-040; blast radius).
- Global or cross-region inference for speed or price — rejected (PADR-024; Stage 12 Q2).
- Routing "non-patient" prompts to non-UAE models — rejected (classification errors are silent).
- Embeddings or a vector store at launch — rejected: no need, no in-region embedding model on Bedrock UAE, and one more derived store to erase and rebuild.
- Safety through the system prompt alone — rejected (OWASP: not a control).
- Automatic fallback to another provider or region — rejected (silent residency breach).

Reason: The design bounds what the AI can do, so safety holds even if the model is hijacked. Residency is enforced by an allow-list and cloud policy, not by region labels. It reuses existing primitives: the enforcement point, the search layer, the work queue, the Messaging rules, the PADR-047 write path and the Q-022 limit rules.

Trade-offs: The AI can do fewer things than a person. More conversations are handed to staff. Capable models running in the UAE may be limited, slower or more expensive. Features may ship switched off. A gateway, a new pool and a contract check must be operated.

Risks:
- Vendor in-region claims change (mitigated by the daily contract check).
- Model quality on mixed Arabic and English messages.
- Patients treating the assistant as clinical advice (mitigated by hand-off rules and disclosure).
- Legal question 8 may restrict patient-facing AI.
- Injection techniques keep evolving (adversarial testing in CI).
- Allowance exhaustion moves load to staff at peak times.
- WhatsApp policy changes.

Operational Impact:
- The allow-list is reviewed configuration; the residency contract check runs daily.
- Pool (e) metrics: latency, oldest item age, hand-off rate, validation-failure and injection-flag counts, cost per tenant.
- The clinic reviews its knowledge set.
- An adversarial test suite runs in CI.
- An incident runbook covers a residency breach: identify the conversations, request deletion from the vendor, legal review.

Security/Scalability Impact:
- A hijacked model can reach only the recipient's own allow-listed data and the listed own-booking actions, which need the patient's confirmation.
- Tenant isolation is unchanged: retrieval runs inside the tenant transaction under RLS.
- AI work is isolated in its own pool, so slow inference cannot delay transactional sends.
- Scale path: provisioned in-region capacity, more pool (e) workers, routing between allow-listed in-region models.

Future Migration Path:
- More autonomous actions added to the platform list one at a time, each with validation and tests.
- Other channels behind the same assistant actor.
- pgvector embeddings if semantic search is needed.
- A second in-UAE provider for failover (also allow-listed).
- Further AI uses only after legal review.

Sources: R-018 (Amazon Bedrock regional availability and inference modes; AWS Middle East cross-Region announcement; Microsoft Foundry deployment types; Microsoft Q&A on UAE North; OpenAI UAE inference residency announcement; OpenAI, Anthropic and Azure retention terms; OWASP LLM01:2025; Meta WhatsApp terms coverage; DHA AI policy coverage; R-001 available slots); Stage 12 Q1, Q2, Q2b; PADR-007, 013, 014, 016, 020, 022, 024, 028, 029, 031, 035, 036, 039, 040, 043, 044, 047, 048, 049, 051, 052, 053.

Classification:
- Build for launch, switched off until the gates pass: gateway, allow-list and cloud policy, residency contract check, assistant actor, action list with validation, output validator, hand-off with holding message, pool (e), interaction records, metering and allowance, staff assist features, patient assistant, workflow drafts.
- Design the seam now: pgvector embeddings; a second in-UAE provider; other channels.
- Not needed until measurements justify: self-hosted GPU models (unless Stage 13 finds they are the only in-UAE option); fine-tuning (never on patient data without a legal basis).
- Never: AI with tenant-wide rights; non-UAE inference for tenant data; AI publishing workflows; AI-initiated outbound patient messages; clinical advice to patients.

---

## Stage 12 notes on earlier decisions (2026-10-12)

- PADR-007 (Proposed) — RECORDED CHANGE: "AI acts as the requesting user; filter before retrieval" holds for staff features. The patient assistant acts as the platform-defined assistant actor, narrower than any staff role and bound to one Contact per conversation (PADR-054 C). AI never acts with an operator's rights.
- PADR-016 (Accepted) — module placement (Proposed, consistent with the Accepted rule that Messaging never decides by itself to send): a new core module, Assistant, owns the knowledge set, assistant conversation state, action proposals and hand-off decisions. It sends only through Messaging's interface, so Messaging still applies categories, the 24-hour window, consent and template health. Platform owns the AI gateway, allow-list, contract check, metering and interaction records. Identity & Access owns the assistant actor and the AI permissions. Owner confirmation is requested with PADR-054.
- PADR-020 (Proposed) — validated for AI with a RECORDED CHANGE to its AI line, which now reads: AI acts as the requesting user for staff features; no AI principal has broader rights than the person it serves; the patient assistant's actor is narrower than any staff role and bound to one Contact; filter before retrieval; no embeddings at launch (pgvector seam under PADR-053 rules); no caching of AI answers; prompts and outputs never logged.
- PADR-022 (Proposed) — note: AI usage is a monthly consumption allowance per plan, plus a per-minute AI fairness rate; on exhaustion, staff assist pauses and patient conversations go to staff with a holding message. Values in Stage 13 (Q-022, Q-039).
- PADR-024 (Proposed) — ANNOTATION: the line "v1 has no AI features; AI residency is a Stage 12 constraint, not a v1 blocker" is superseded by the owner's 2026-10-12 decision (option C, bounded and gated). AI inference is part of the UAE-only footprint; the AI provider enters the sub-processor register; legal question 7 names it and legal question 8 (Q-047) covers patient-facing AI.
- PADR-028 (Proposed) — note: the assistant never serves shared or unresolved contact points and discloses only the recipient's own data.
- PADR-029 (Proposed) — note: erasure covers messages sent by the assistant; AI interaction records hold no content.
- PADR-031 (Proposed) — note: the pause primitive pauses all AI work kinds; assistant replies have a drop_after; messages received while paused are handed to staff on resume.
- PADR-035 (Proposed) — note: assistant messages are category reply; contact-time preferences never defer them.
- PADR-036 (Proposed) — note: AI retrieval and AI drafts apply field visibility through the single enforcement point; the patient assistant sees only the PADR-051 patient allow-list.
- PADR-039 (Proposed) — note: background AI items re-check Membership and permission at delivery.
- PADR-040 (Proposed) — RECORDED CHANGE: the enforcement point also governs the assistant actor; tenants cannot grant the assistant actor any permission (escalation rule); new platform permissions `ai.assist.use`, `ai.assistant.manage`, `ai.usage.view`.
- PADR-043 (Accepted) — PROPOSED AMENDMENT (owner approval needed): add origin `assistant` to the change-feed origin list. Additive within API v1 (clients must already accept unknown enum values, PADR-013 Stage 06). Until approved, the decision text stands and the assistant is not switched on.
- PADR-044 (Accepted) — note, no change: there is no API token for AI with broader rights; staff features use the user's session; a partner's own AI agent is an ordinary service client.
- PADR-047 (Accepted) — note, no change: booking actions by the assistant use operation records, the fresh read and the three-outcome rule; the patient is told only after the re-fetch confirms.
- PADR-048 (Accepted) — note, no change: assistant replies are free-form only inside the 24-hour window; the assistant never sends templates on its own; the effective-category rules are unchanged; the assistant stays within the clinic's business tasks (Meta terms, R-018).
- PADR-049 (Accepted) — PROPOSED AMENDMENT (owner approval needed): add worker pool (e), AI inference, as a bulkhead so slow model calls cannot delay pool (a). Until approved, the decision text stands and AI is not switched on.
- PADR-051 (Accepted) — note, no change: assistant-origin writes are business events and trigger workflows like a staff entry made on the patient's behalf; the assistant itself is never triggered by business events or workflows; the AI never publishes workflows or acts as the automation actor.
- PADR-052 (Accepted) — note, no change: dashboard questions read the same rollups under the viewer's scope and revenue.view; figures come from the rollup query, never from the model.
- PADR-053 (Accepted) — note, no change: AI retrieval goes only through the search layer and catalogue list filters; no embeddings at launch; the pgvector seam follows the engine rules already recorded.

## Stage 12 classification, feature-scope, observability and testing additions

Classification — Build for launch, switched off until the PADR-054 gates pass:
- AI gateway with UAE-only allow-list, cloud policy and daily residency contract check.
- Assistant actor, fixed action list, validator, output validator, generic refusals, hand-off with holding message and due time.
- Worker pool (e) (pending the PADR-049 amendment), interaction records, metering and monthly AI allowance.
- Staff assist (summaries, reply drafts, natural-language search, dashboard questions, workflow drafts) and the patient assistant.

Classification — Design the seam now: pgvector embeddings; a second in-UAE provider; other channels for the assistant.
Classification — Not needed until measurements justify: self-hosted GPU inference (unless Stage 13 makes it the only in-UAE option); fine-tuning.
Classification — Never: non-UAE inference for tenant data; AI with tenant-wide rights; AI-initiated outbound patient messages; clinical advice to patients.

Feature scope (launch, when enabled): staff can ask for a summary of a patient's conversation, get a reply draft to edit, search in plain words and ask questions about dashboards, all limited to what they may see. Patients on WhatsApp get instant answers from the clinic's approved information and can book, move, cancel or confirm their own appointment after saying yes. They are told they are talking to an automated assistant, can ask for a person at any time, and are never left without an answer: when the AI cannot help, a staff member is notified and the patient gets a holding message.

Observability: AI latency per feature; oldest pool (e) item age; hand-off rate and reasons; validation-failure and injection-flag counts (no content); residency contract check status; allowance usage per tenant; absence-of-success alert for the gateway; handed-off items approaching their due time or the end of the 24-hour window.

Testing (AI proof on test data, gate 3):
- Prompt-injection suite, direct and indirect: WhatsApp text, lead form answers, notes, custom field text, file names, including the Stage 12 Q1 scenario.
- Residency guard: the gateway refuses non-allow-listed IDs and Global prefixes; a failed contract check stops use.
- Output validator: links, other people's identifiers, health-tier text.
- Refusals that disclose nothing.
- Access boundaries: no assistant for shared, unresolved, held or erased Contacts; confirmation required before booking actions; the PADR-047 path with timeouts.
- Hand-off cases: allowance exhausted; gateway down; holding message and due time; the 24-hour window closing before staff reply; drop_after; pause and resume.
- Loop cap against an auto-responder; Membership revoked during a background summary.
- Hygiene: no prompts or outputs in logs; no AI caching; metering accuracy; slow inference does not delay pool (a) sends.

---

## Stage 13 summary (2026-10-12, fast mode)

- Context check (start of Stage 13): nothing external moved since 2026-10-12 (no legal request sent or answered, no Unite reply, no clinic replies, no Q-046 written agreement). Owner decisions at the check: PADR-054 ACCEPTED with both amendments (PADR-043 origin `assistant`; PADR-049 pool (e)); Stage 12 Q1/Q2 authorship "Mixed" (they stay not counted).
- Inconsistencies found and handled:
  1. PADR-031 suspension (staff logins blocked, outbound sends and inbox processing paused) and PADR-054 ("messages received while paused are handed to staff on resume") left a suspended tenant's patients with silence, against the Q-022 / PADR-054 J rule that a commercial state never silently leaves a patient unanswered. Resolved by the PADR-031 recorded change below (owner decision).
  2. PADR-054 H put patient-assistant replies at P0 in pool (e) while PADR-049 / PADR-022 put P0 transactional sends in pool (a). Clarified below (inference in pool (e); the reply is a normal Messaging send in pool (a)).
  3. Wording only: PADR-022 Stage 08 note lists pool (b) as "polling, inbox and sequencer"; PADR-049 governs (polling, inbox, sequencer, delivery status; PADR-051 adds workflow timers). No decision changed.
  4. Stale research: Q-023 had no research since Stage 02; the AWS me-central-1 notice of 2026-10-08 had not been checked. Researched in R-019.
- Research: R-019 (UAE cloud options and the AWS me-central-1 disruption), R-020 (Azure UAE: PostgreSQL, platform services, AI, prices), R-021 (AWS India: services, Bedrock India, prices), R-022 (UAE health-data law, DHA policies, UAE PDPL and India DPDP — lawyer briefing, not legal advice).
- Sequence of owner decisions in the stage (all 2026-10-12, recorded in order; none changed silently):
  1. Cloud: the owner leaned to AWS (or Google Cloud). Facts: AWS me-central-1 "currently unable to reliably support customer applications" with data in mec1-az2 lost (R-019); Google Cloud has no UAE region. Owner chose Azure UAE North + UAE Central.
  2. Structure: one frontend, one backend codebase deployed as API and workers (one deployment per pool), Keycloak, one PostgreSQL ("This is correct Okay"). Team: 1–2 developers.
  3. Plan limit values: accepted as recommended (PADR-022 note below).
  4. Suspended tenants: patients protected for 30 days (PADR-031 recorded change below).
  5. Multi-tenancy: the owner proposed "one database with a tenant ID per row, vertical scaling first, replicas later" instead of "multi-tenancy (a database per client)". This is the Accepted PADR-003 design (terminology corrected; no change).
  6. Hosting country: the owner decided to host in India (Mumbai) on the lawyer's verbal advice that CRM data is not health data, and confirmed an explicit risk acceptance (wording in PADR-055 B). New evidence then found (R-022): DHA policies treat patient name, phone number and appointment dates as protected health information that must not be stored outside the UAE, including backups and disaster recovery. Owner's final decision: build and test on AWS India (Mumbai) with synthetic data only; keep the backend portable; choose the production country before go-live after the lawyer's written answer with the DHA policies in front of them.
- Own-words checks: Q1 (region failure: why zone redundancy does not help; what must already exist in the recovery region; why "recover in Europe" is not available) — explained by the mentor at the learner's request, not counted. Micro-check (database encryption key held only in the lost region) — superseded before an answer (the diagram showed it). Q2 (fixed AI capacity cost vs one clinic's revenue) — asked four times, not answered. No counted answer in Stage 13.
- Misconceptions corrected in conversation (not scored): "only the database must stay in-country"; "a large project needs microservices"; "multi-tenancy means a database per client"; "a competitor hosting abroad without problems means it is allowed".
- Mentor error recorded: the first Azure proposal was sized for 50 clinics (Application Gateway WAF, NAT, early replica); the owner's challenge on cost was valid and the launch set-up was simplified under the "evolve on measured triggers" rule.

---

## Owner acceptances recorded in Stage 13 (2026-10-12)

- PADR-054 (AI architecture) — ACCEPTED as recommended, with both amendments to Accepted decisions approved:
  - PADR-043 — AMENDMENT APPROVED: change-feed origin `assistant` added (additive within API v1).
  - PADR-049 — AMENDMENT APPROVED: worker pool (e), AI inference, added as a bulkhead.
  - The PADR-016 module placement (new core module Assistant; AI gateway in Platform; assistant actor in Identity & Access), recorded in Stage 12 as "owner confirmation requested with PADR-054", is confirmed with this acceptance.
- PADR-055 (below) — ACCEPTED for the parts the owner decided (structure, team-size conclusion, development and test hosting, the rule that the production country is chosen before go-live). Values and operational details inside it are mentor defaults accepted under the 2026-10-07 standing instruction.

Totals after Stage 13: 28 Accepted, 28 Proposed (PADR-001 to PADR-056).

---

## Decisions (Stage 13 — 2026-10-12)

### PADR-055 — Infrastructure, hosting, deployment, scaling and recovery

Status: ACCEPTED (2026-10-12, owner decisions listed in the Stage 13 summary). Details mentor default. Validates PADR-008 (infrastructure side), resolves Q-023 (model per hosting target) and Q-037 (identity product), and records the production-hosting gate. No own-words answer was counted for this decision (Stage 13 summary).

Decision:

A. Shape (validates PADR-008; team of 1–2 developers)
- One backend codebase (modular monolith, module boundaries of PADR-016 checked in the build). No microservices; a module is extracted only on the PADR-008 triggers (resource cost, release coupling, failure isolation, team ownership, compliance boundary).
- Deployment units:
  - Frontend: its own project and deployment (static files; holds no patient data).
  - Backend API: at least 2 copies across availability zones; serves the staff app's data, the public API and inbound webhooks (fast acknowledgement, PADR-045). The API never waits on Unite, WhatsApp or Meta.
  - Workers: one deployment per PADR-049 pool — (a) external writes and transactional messaging; (b) polling, inbox, sequencer, delivery status, workflow timers and the scheduler that creates periodic work items; (c) outbound webhooks; (d) bulk, imports, exports and reporting recomputes; (e) AI inference, 0 copies until AI is switched on. One copy each at launch with automatic restart (work waits safely in the work table); (a) and (b) go to 2 copies on the scaling triggers in E.
  - Keycloak: at least 2 copies.
  - One PostgreSQL server: the CRM database and the Keycloak database as separate databases with separate roles.
- The backend API and the workers share one repository, so workers apply exactly the same domain rules as the API.

B. Hosting country and the production gate (owner decisions 2026-10-12)
- Development and test: AWS Asia Pacific (Mumbai) ap-south-1, synthetic data only. No real patient data and no copy of production data ever enters development or test (PADR-023 "no copies of production data" applies).
- Production country: chosen before go-live, after the lawyer's written answer to legal question 1 (with the three DHA policies of R-022 attached) and new legal question 9 (Q-050). Production targets:
  - Target A — India: AWS ap-south-1 (Mumbai) primary, ap-south-2 (Hyderabad) recovery. Allowed only if the written answer supports it, or under the owner's recorded risk acceptance re-confirmed after the lawyer has seen the DHA policies.
  - Target B — UAE: Azure UAE North (Dubai) primary, Azure UAE Central (Abu Dhabi, restricted, access by request) recovery. The default under PADR-024 if the written answer requires UAE hosting.
  - AWS me-central-1 is not a target while AWS states it cannot reliably support applications and has no second UAE Region (R-019).
- Owner risk acceptance (confirmed by the owner, 2026-10-12, wording as confirmed): "All CRM data, including UAE clinics' patient data, will be stored and processed in India (Mumbai primary, a second Indian region for recovery). Basis: the lawyer's verbal advice that the CRM's data is not 'health data' under UAE Federal Law No. 2 of 2019. Risk accepted: the owner accepts that this advice may be wrong or incomplete, including possible regulatory action against the platform or the clinics, and a forced move to UAE hosting later. Conditions: a written answer from the lawyer is still requested; if it disagrees, hosting moves to the UAE; the lawyer also confirms the UAE personal data law's transfer rules and India's DPDP Act; every clinic's contract states where its data is hosted." Status after the DHA evidence: superseded for production by the gate above (the owner chose to decide production after the written answer); it still covers the choice of AWS India for development and test.
- Every clinic's contract states the hosting country and the sub-processors (CR-128).
- Whatever the country, PADR-024's footprint rule applies inside it: database, backups, files, logs, search, workers, AI and the recovery target all in that one country; no global routing of patient data (PADR-024 recorded change below).
- Unite proofs (Q-046 option B): GetAllAppointments returns every appointment of the clinic for the window, including real patients, so the controlled proof runs only from the production-country environment (or a minimal runner in that country), never from development or test in another country.

C. Portability rules (so that Target B costs weeks, not a rewrite)
- Containers for every deployment unit; no provider-specific serverless in the core.
- Standard PostgreSQL 18 only; extensions limited to pg_trgm, unaccent, btree_gin (and pgvector if ever needed), which both targets offer (R-020, R-021); no Aurora-only or provider-only database features.
- Keycloak for identity on both targets (no provider identity service).
- Object storage, secrets, key use, email sending, AI inference and the dispatcher wake-up behind small adapters in Platform.
- Infrastructure as code for each target with one tool (mentor default: Terraform); the production environment is created from code, never by hand.

D. Production topology per target (mentor defaults)
- Target A (AWS India):
  - ECS on Fargate in private subnets across 3 availability zones; Application Load Balancer (regional; TLS ends in Mumbai) with path routing to frontend and API. No CloudFront or other global edge in front of the API or any page that carries patient data; a CDN may serve static frontend files only.
  - AWS WAF on the ALB from launch (managed core rule set and a per-IP rate rule; low cost on AWS, R-021).
  - RDS for PostgreSQL 18, Multi-AZ DB instance (not a Multi-AZ DB cluster, because cross-Region automated backup replication and AWS Backup copies do not support clusters, R-021). Launch size db.t4g.medium; vertical steps in E.
  - Cross-Region automated backup replication to ap-south-2 from day one (Mumbai's supported destinations include Hyderabad, R-021). A cross-Region read replica in ap-south-2 is added on trigger (third clinic signed or a contract recovery requirement).
  - No RDS Proxy: it pins sessions on SET for PostgreSQL and documents no SET LOCAL exemption (R-021). Application-side connection pools; PgBouncer in transaction mode as a sidecar only when the connection trigger in E is reached. The PADR-003 transaction helper (SET LOCAL inside the transaction) works with transaction pooling.
  - Secrets Manager (replicated to ap-south-2), KMS (multi-Region key for backup and replica encryption), S3 with Object Lock for backup exports and replication to ap-south-2, ECR with replication, CloudWatch Logs (no patient data, PADR-020), SES in ap-south-1 for staff email (Keycloak), one NAT gateway with a static Elastic IP (gives the PADR-050 static egress IP; a second NAT gateway on trigger).
  - Accounts: separate production and non-production AWS accounts under AWS Organizations; service control policies deny Regions outside ap-south-1 / ap-south-2 and deny Bedrock Global and non-`in.` inference profiles (PADR-056); CloudTrail on; console access with MFA.
- Target B (Azure UAE):
  - Azure Container Apps (zone-redundant environment); Container Apps ingress at launch (TLS ends in Dubai). Application Gateway WAF v2 added on trigger (penetration-test finding, attack traffic, or a customer requirement). Azure Front Door is not used for API or patient traffic (global edge; TLS may end outside the UAE, R-020).
  - Azure Database for PostgreSQL Flexible Server 18, General Purpose, zone-redundant HA, built-in PgBouncer, geo-redundant backup enabled at creation (it cannot be added later), Microsoft-managed encryption keys (customer-managed keys only on a contract requirement, because they must be chosen at creation and need a key store in each region, R-020). The application never uses the server admin or any `azure_pg_admin` member (that group can reach every non-restricted role's objects, R-020).
  - Key Vault, Blob Storage (immutable backup exports; GRS to UAE Central), Log Analytics with Application Insights through the regional ingestion endpoint only. UAE Central access requested before go-live; a cross-region read replica in UAE Central added on the same trigger as Target A.
  - Not used: Entra External ID (UAE tenants' directory data is mapped to Europe, R-020), Azure AI Search (not needed by PADR-053; UAE North closed to new services).

E. Scaling and the measurement plan (owner preference: vertical first)
- Database: vertical first (db.t4g.medium → m7g.large → m7g.xlarge, or the Azure equivalents), then the reporting read replica (PADR-052 triggers), then work-table partitioning (PADR-049), then a broker behind the dispatcher; database-per-tenant only as the premium seam (PADR-003).
- API and workers: horizontal (more copies); they hold no data.
- Triggers (mentor defaults; measured continuously, reviewed monthly):
  - Database: p95 CPU above 60% for an hour on 3 days in a week, burst-credit balance below 20%, or API p95 above 500 ms caused by the database → next instance size.
  - Connections above 60% of max_connections → PgBouncer sidecar.
  - Pool (a): oldest due item older than 30 s; pool (b): workflow-timer lag above 60 s → add a copy to that pool.
  - Work table: dead tuples above 20% for an hour, autovacuum not keeping up, more than 5 million rows, or claim latency p95 above 1 s → partition by pool; work-table writes above 30% of primary write load or sustained above 500 items/s → broker evaluation.
  - Replica lag above 60 s (PADR-052 alert); dashboard queries above 20% of primary CPU or a recompute backlog above 15 minutes sustained → dedicated reporting replica.
  - Search p95 above 300 ms at the expected peak after index tuning, or a search table above 50 million rows → search-engine evaluation (PADR-053, in-country only).
- Before launch: a synthetic load test at three times the first tenant's expected peak (Stage 14), recording claim latency, work-table bloat and vacuum, replica lag, search p95 and RLS overhead.

F. Load balancing, health checks and deploys
- One regional load balancer per target (D). Never a global edge for API or patient traffic.
- Health checks: liveness (process running) is separate from readiness (database reachable and schema at the expected migration version). Readiness never depends on Unite, WhatsApp, Meta or the AI provider, so a vendor outage cannot take the API out of rotation. Workers sit behind no load balancer; they are watched by heartbeats and the PADR-049 absence-of-success alerts.
- Deploys: rolling, with at least 2 API copies; database migrations follow expand/contract (PADR-025) and run as a separate one-off task before the new version starts; old and new versions run side by side; workers finish their claimed items before stopping, and leases cover crashes; risky behaviour changes go behind feature flags; rollback is redeploying the previous image (safe because migrations are backward compatible).
- Rate limiting: per-IP at the edge (AWS WAF rate rule, or the Azure ingress / Application Gateway when added); per-tenant and per-client token buckets in the API (PADR-022), kept in each API copy's memory with the limit divided by the number of copies at launch; a shared store (ElastiCache / Azure Managed Redis, in-country) on trigger (more than 4 API copies or measured inaccuracy).
- Outbound webhooks: the PADR-050 egress filter runs in the application (resolved address checked at every delivery, private, loopback, link-local and metadata ranges refused, no redirects); pool (c) runs in its own deployment.

G. Availability and recovery targets (mentor defaults; proven in Stage 14 drills)

| Failure | Response | Data lost (RPO) | Back in (RTO) |
|---|---|---|---|
| One instance or availability zone | Automatic database failover; app copies in other zones | none | ≤ 5 minutes |
| Whole primary region, before the recovery replica exists | Restore from the cross-region backup copy into the recovery region; recreate the environment from code | ≤ 1 hour (target; measured in the drill) | ≤ 24 hours |
| Whole primary region, after the recovery replica is added | Promote the replica; recreate the environment from code | ≤ 5 minutes | ≤ 4 hours |
| A bug or mistake damages one tenant's data | Single-tenant restore (PADR-021) from point-in-time backups | to any point in the retention window | hours |

- Backup retention for point-in-time recovery: 35 days (sets the erasure lag, Q-032; confirmed in Stage 14).
- What must exist in the recovery region before any incident: the cross-region backup copy (and later the replica), container images, secrets and the keys needed to read the copies, infrastructure code, approved access (Azure UAE Central) and a drilled runbook. Restore drills twice a year (Stage 14).
- Unite remains the clinical system of record; a CRM outage loses CRM data at most up to the RPO, never a medical record.

H. Cost (first estimate, list prices read 2026-10-12; excludes VAT, support plans, AI and people; rows marked "est" in R-020/R-021 are unverified for that region)

| Monthly | Target A — AWS India | Target B — Azure UAE |
|---|---|---|
| One clinic, launch set-up | about $400–450 | about $700 |
| Fifty clinics (recovery replica, larger database, WAF) | about $1,850 (≈ $37 per clinic) | about $3,000 (≈ $60 per clinic) |
| Test environment | about $200 | about $150–250 |

- The launch cost is mostly fixed (database with standby, app containers, load balancer), so the cost per clinic falls quickly as clinics are added.
- WhatsApp is paid by each clinic to Meta (Q-022 decision 1) and shown to the clinic as volume: for example, 3,000 utility reminders ≈ $47 and a 2,000-message marketing campaign ≈ $115 a month at reseller-reported UAE rates (Meta's own table could not be read; R-020).
- Hosting inside the UAE costs about $70 a month more than an equivalent US East set-up for one clinic and about $8 per clinic at fifty clinics (R-020); the India figures are lower again, partly because AWS WAF is cheap and Fargate costs less per vCPU than Container Apps consumption.

Problem/Context: Stage 13 had to choose a cloud, regions and recovery for a health CRM under PADR-024, with a team of 1–2 developers and one launch clinic. AWS's only UAE Region was hit on 1 March 2026 and is still unable to reliably run applications (R-019); Google Cloud has no UAE region; Azure has two UAE regions (one restricted). The owner then moved hosting to India on verbal legal advice, and DHA policies found in research point the other way (R-022).

Alternatives:
- Microservices from launch — rejected: breaks the single-transaction outbox (PADR-049), multiplies RLS isolation across databases (PADR-003) and the change-feed commit order (PADR-043); not justified by a 1–2 developer team or tens of jobs per second.
- A database per clinic — rejected (PADR-003); kept as the premium seam.
- Hosting production in India now — not chosen for production: the written legal answer is missing and DHA policies conflict; chosen for development and test only.
- Azure UAE only, starting now — not chosen: the owner preferred to build on AWS India and decide production after the legal answer; kept as Target B.
- AWS me-central-1 — rejected while AWS states it cannot reliably support applications.
- Google Cloud — rejected for patient data (no UAE region); usable only for workloads that never touch patient data.
- Splitting the platform across clouds (database in the UAE, application abroad) — rejected: processing outside the country, and every database call would cross borders.
- Global edge services (Azure Front Door, CloudFront) for the API — rejected: TLS may end outside the country.
- RDS Proxy — rejected: PostgreSQL session pinning on SET (R-021).
- Provider identity services (Cognito, Entra External ID) — not chosen: Cognito is absent from a usable UAE region, and Entra External ID maps UAE tenants to Europe; Keycloak works unchanged on both targets and keeps staff identity in the hosting country.

Reason: The simplest set-up that a 1–2 developer team can run, that keeps every byte of patient data in one country with a recovery site in the same country, and that can move between the two production targets without a rewrite.

Trade-offs: Keycloak must be patched and upgraded by the team. Until the recovery replica is added, a full region loss means up to an hour of CRM data lost and about a day to recover. Portability adapters add a little code. Production cannot start until the legal answer arrives.

Risks:
- The legal answer arrives late and delays go-live.
- Azure UAE Central access may not be granted (Target B).
- Physical risk to all data centres in one country (the March 2026 strikes; Dubai and Abu Dhabi are about 130 km apart).
- AI quality on mixed Arabic and English is unproven on in-country models (PADR-056).
- Several unit prices are unverified for the region (R-020, R-021).

Operational Impact: Terraform for two targets; drilled recovery runbook; monthly review of the scaling triggers; Keycloak upgrades; region-access request (Target B); AWS Organizations and service control policies (Target A).

Security/Scalability Impact: The application never connects as an owner, admin or bypass role (PADR-003; Azure `azure_pg_admin` and AWS `rds_superuser` included); region-deny policies stop data leaving the chosen country; vertical database scaling, horizontal app scaling and measured triggers keep the PADR-049 / 052 / 053 scale paths open.

Future Migration Path: Target A ↔ Target B through the portability rules; a recovery replica, a second NAT gateway, WAF (Azure), PgBouncer, Redis, a reporting replica, work-table partitioning, a broker and a search engine, each on its trigger; customer-managed keys on a contract requirement; database-per-tenant for premium tenants.

Sources: R-019, R-020, R-021, R-022; Stage 13 owner decisions; PADR-003, 008, 011, 016, 020, 021, 022, 023, 024, 025, 039, 041, 044, 049, 050, 052, 053, 054.

Classification:
- Build for launch: the deployment units in A; portability rules in C; the Target A topology for development and test; the production gate in B; health checks, deploy rules and rate limiting in F; the recovery targets and drills in G; cross-region backup copies.
- Design the seam now: Target B topology as code; recovery replica; second NAT gateway; Application Gateway WAF (Target B); shared rate-limit store; customer-managed keys.
- Not needed until measurements justify: PgBouncer sidecar, reporting replica, work-table partitioning, broker, search engine, module extraction, database-per-tenant.
- Never: patient data in development or test; global edge in front of the API; the application connecting as an admin or bypass role; production in a country the written legal answer (or the owner's re-confirmed risk acceptance) does not cover.

### PADR-056 — AI provider path per production target

Status: ACCEPTED (2026-10-13, owner decision; recorded change for Target B in the Stage 14 owner decisions: OpenAI UAE regional project replaces Azure OpenAI Regional Provisioned). Earlier status: Proposed (2026-10-12), recommended for acceptance. Mentor default; refines PADR-054 B (provider options) and Q-048. AI stays switched off at launch until the PADR-054 gates pass.

Decision:
- Gate 1 of PADR-054 is read as "processing only inside the production country", decided by PADR-055 B. The gateway, allow-list, cloud policy, daily contract check and fail-closed behaviour of PADR-054 are unchanged.
- Target A (AWS India):
  - Allowed: Bedrock models In-Region in ap-south-1 (for example Qwen3 Next 80B, Qwen3 235B, Mistral Large 3, DeepSeek V3.2, gpt-oss) and the India geographic profiles `in.` whose destinations are only ap-south-1 and ap-south-2 (Claude Sonnet 5, Opus 5 and Haiku 4.5; OpenAI GPT-5.6 Luna and Terra) (R-021).
  - Refused: Global profiles (all Claude 5.5 models from India are Global only), the `apac.` profile (Nova from Mumbai routes to other countries), and any profile not on the allow-list.
  - Cloud policy: an SCP denies Bedrock calls where `aws:RequestedRegion` is `unspecified` with a `global.*` profile (AWS-documented pattern), and denies any inference profile not matching `in.*` (adaptation of the AWS geographic pattern, to be tested in the AI proof); Regions other than ap-south-1 and ap-south-2 are denied.
  - Daily contract check: `GetInferenceProfile` from both Regions; destinations must be a subset of {ap-south-1, ap-south-2}; otherwise the profile is removed from use and platform operations alerted.
  - Retention: Bedrock stores no inputs or outputs by default; OpenAI GPT-5.x models keep classifier-flagged traffic up to 30 days in the processing Region (zero retention requested where eligible); Claude Fable 5 / 5.1 are excluded (all traffic kept 30 days).
  - Watch item: Claude Haiku 4.5's model card gives end of life no sooner than 16 October 2026; the allow-list must not depend on a single model.
  - Embeddings (only if the pgvector seam is ever built): Titan Text Embeddings V2 is In-Region in both Regions.
- Target B (Azure UAE):
  - Azure OpenAI Regional Provisioned in UAE North (gpt-4.1, gpt-4o, gpt-5-mini, gpt-5.1, o-series) has a minimum of 25–50 PTU, about $8,450 a month reserved for gpt-5-mini, whether used or not (R-020). Not justified for the first clinics.
  - Written confirmation is requested from Microsoft on whether any Regional Standard (pay-per-use) model can be deployed in UAE North (a price meter exists for gpt-4o regional; the deployment tables do not confirm it).
  - Otherwise: a self-hosted open-weight model on an in-region GPU, or AI stays off.
  - Cloud policy: a custom Azure Policy denies `Microsoft.CognitiveServices/accounts/deployments/sku.name` values other than `Standard` and `ProvisionedManaged`, with the built-in "Allowed locations" policy.
- OpenAI's own API is not used: India is storage-only residency, and its UAE region needs a separate sales-approved contract and sub-processor (R-018, R-021).
- Selection inside the allowed set is made in the AI proof (PADR-054 gate 3) on mixed Arabic and English test conversations, latency and cost per conversation.

Problem/Context: PADR-054 left the provider to Stage 13 with the cloud. The candidate production countries differ sharply in AI options (R-020, R-021).

Alternatives: Bedrock Global or `apac.` (rejected: processing abroad); Azure Global or Data Zone (rejected: same); Azure PTU now (rejected: fixed cost far above launch revenue); OpenAI direct (rejected: no in-country processing for India; separate contract for the UAE); self-hosting from launch (not needed while AI is off).

Reason: Keep AI switched off until the gates pass, and know in advance which in-country options exist for each production target.

Trade-offs: Fewer model choices than Global; in-country Claude models may lag the newest releases; Target B may mean no affordable AI at launch.

Risks: Model end-of-life and profile changes (contract check); Arabic quality; vendor price changes.

Operational Impact: Allow-list as reviewed configuration; daily contract check; quarterly review of in-country model availability.

Security/Scalability Impact: Unchanged from PADR-054; policy-level denial of out-of-country inference.

Future Migration Path: New in-country models added to the allow-list after the proof; a second in-country provider for failover.

Sources: R-018, R-020, R-021; PADR-024, PADR-054, PADR-055.

Classification: Build for launch, switched off: the allow-list, the cloud policy and the contract check for the chosen target. Not needed until measurements justify: PTU or self-hosted GPUs.

---

## Stage 13 notes on earlier decisions (2026-10-12)

- PADR-003 (Accepted) — note, no change: the owner's "one database, a tenant ID on every row, vertical scaling first, replicas later" is this decision. Proofs to run on each target before development (Stage 14): the application role is not the owner, not an admin-group member and has no BYPASSRLS (Azure `azure_pg_admin` can reach every non-restricted role's objects and, from PostgreSQL 16, admins can create BYPASSRLS roles; RDS `rds_superuser` behaviour on BYPASSRLS is undocumented — check `pg_roles`); FORCE RLS on every tenant table; SET LOCAL through the chosen pooling; RLS policy overhead in the load test.
- PADR-008 (ACCEPTED 2026-10-13; status in Part 1 still reads Proposed, which this Part 2 record supersedes) — validated on the infrastructure side by PADR-055 A (team of 1–2 developers; separate deployments, one codebase). Recommended for acceptance with PADR-055.
- PADR-011 (Proposed) — note: recovery targets per scenario recorded in PADR-055 G; backup retention 35 days; validation in Stage 14.
- PADR-016 (Accepted) — note: module placement for AI confirmed with the PADR-054 acceptance; portability adapters (storage, secrets, keys, email, AI, wake-up) are Platform-owned.
- PADR-019 (Accepted) — note, no change: crm_dispatcher keeps UPDATE on claim columns only; no pooler mode may change its grants.
- PADR-021 (Proposed) — note: single-tenant restore uses point-in-time backups within the 35-day window; region recovery follows PADR-055 G.
- PADR-022 (Proposed) — NOTE recording the plan rule and values (Q-022 decisions 1–4; owner accepted the values on 2026-10-12):
  - Plan rule: two plans that differ only by limits; plan definitions are data with an entitlement seam; security, compliance and data-protection capabilities are never plan-limited; each tenant pays Meta directly (Tech Provider, no credit line); plans sold as 3-, 6- or 12-month bundles with monthly allowances (quota period independent of the billing term); over-limit rules by limit kind (capacity caps block additions only; consumption allowances protect transactional patient messages by platform-defined category, including bookings made after exhaustion, with non-transactional items under drop_after and fairness; rate limits throttle with no grace; grace end stops non-transactional automation only; non-payment through the PADR-031 lifecycle with a human gate).
  - Values (plan 1 / plan 2): Locations 3 / 10; staff users 50 / 200; automation actions per month 10,000 / 50,000; webhook endpoints 3 / 10; partner API requests per minute per tenant 60 / 300 (the CRM's own UI has a separate reserved share, mentor default 600 per minute per tenant); AI requests per month 2,000 / 10,000 (once AI is on).
  - Same on both plans (platform guardrails, mentor defaults): custom fields per entity 100; options per field 200; text custom field 2,000 characters; custom-field JSONB 32 KB per record; automation fairness 100 actions per minute per tenant; per-client API limit 50% of the tenant limit; expensive-endpoint concurrency 2 per client; exports 10 per day per tenant; search 60 per minute per user; login attempts 10 per account per 15 minutes.
  - Notices: warnings at 80% and 95%; daily notices at 100% until resolved; grace 7 days after an allowance is exhausted.
- PADR-023 (Proposed) — note: the interim "UAE-located operators only" rule stays pending Q-024. If production is in India, the rule must be restated for the hosting country by the written legal answer; until then it is unchanged.
- PADR-024 (Proposed) — RECORDED CHANGE (owner decision 2026-10-12): the hosting country is chosen before go-live between the UAE and India (PADR-055 B), on the written legal answer or the owner's re-confirmed risk acceptance; the default remains the UAE. All other rules apply inside the chosen country: the whole footprint (database, backups, files, logs, search, workers, AI, recovery target) in one country; sub-processor register; no global routing; region is a deployment decision. Development and test hold synthetic data only. Evidence added: DHA policies treat patient name, phone number and dates as protected health information that must not leave the UAE (R-022).
- PADR-025 (Proposed) — validated for deploys: migrations run as a separate task before the rolling deploy; old and new versions overlap (PADR-055 F). Verification per tenant unchanged.
- PADR-031 (Proposed) — RECORDED CHANGE (owner decision 2026-10-12, resolves Stage 13 inconsistency 1): pauses now have two reasons with different rules.
  - Maintenance (short, operator-controlled): unchanged — every kind declared paused is held and re-evaluated on reopening.
  - Suspension (commercial, human-gated): for 30 days from suspension, transactional reminders and confirmations for already-booked appointments continue (effective category transactional, PADR-035 / PADR-048); each patient who writes receives at most one platform holding reply per conversation per 24 hours ("this channel is not monitored at the moment; please call the clinic on <number>"), sent inside the customer service window, and the message is stored; marketing, non-transactional workflows, outbound webhooks and the patient assistant stop; staff logins are blocked except the tenant admin's read-only access and export. After 30 days a person decides (reactivate, extend, offboard). The suspension screen shows the impact (reminders due in the next 7 days, open conversations) before confirming; the tenant admin is notified. The clinic's phone number becomes a required tenant setting.
- PADR-039 (Proposed) — note: identity product = Keycloak (self-hosted) on either target (resolves Q-037); MFA, passkeys and SSO federation from Keycloak; staff identity data stays in the hosting country; staff emails through an in-country sending service (Target A: SES in ap-south-1; Target B: Azure Communication Services with data location UAE, processing outside not excluded, R-020) and never containing patient data.
- PADR-041 (Proposed) — note: secrets in the provider's in-country secret store replicated to the recovery region; keys able to decrypt the recovery copies exist in the recovery region before any incident; Microsoft-managed or AWS-managed keys at launch, customer-managed keys only on a contract requirement.
- PADR-044 (Accepted) — note: Keycloak acts as the OAuth 2.0 authorization server for service clients (client credentials with a tenant claim) and third-party apps (authorization code with PKCE, consent screen, dynamic client registration available); the CRM still reads permissions per request (no roles in tokens, PADR-039).
- PADR-049 (Accepted, amended) — notes: pool (e) amendment approved; launch sizing (one copy per pool; concurrency per copy: (a) 8, (b) 8, (c) 4, (d) 2, (e) 0); separate deployments per pool; partition and broker triggers in PADR-055 E; claim transaction works with transaction pooling; no RDS Proxy.
- PADR-050 (Accepted) — note: static egress IP is built on Target A (NAT Elastic IP) and stays a seam on Target B; the egress filter runs in the application.
- PADR-052 (Accepted) — note: replica lag alert 60 s; reporting-replica trigger in PADR-055 E. Proof on each target that the application role can call `pg_last_wal_replay_lsn()` and `pg_last_xact_replay_timestamp()` on the replica (not documented by either provider, R-020, R-021).
- PADR-053 (Accepted) — notes: search values (minimum 2 characters for names, 6 digits for phone suffixes; 50 results per page; statement timeout 2 s for search; pg_trgm default thresholds 0.3 / 0.6 tuned by measurement; p95 target 300 ms); custom text-search files cannot be installed on either managed service, which the application-side variant dictionary already assumes; proof that Arabic letters are word characters under the database's locale (both targets default to a libc en_US UTF-8 locale; untested).
- PADR-054 (Accepted) — CLARIFICATION (Stage 13 inconsistency 2): model inference for patient-assistant replies runs in pool (e) at P0 within that pool; the reply it produces is handed to Messaging and sent as a normal P0 send in pool (a), so a slow model never holds a sending worker and every send passes the Messaging checks. Provider path in PADR-056.

## Stage 13 classification, feature-scope, observability and testing additions

Classification — Build for launch: deployment units (frontend, API, workers per pool, Keycloak, one PostgreSQL); production gate and portability adapters; Target A topology for development and test; cross-region backup copies; health checks; rolling deploys with expand/contract; per-IP and per-tenant rate limiting; suspension behaviour with holding replies; plan limits as data.
Classification — Design the seam now: Target B (Azure UAE) as code; recovery replica; shared rate-limit store; customer-managed keys.
Classification — Not needed until measurements justify: PgBouncer sidecar, reporting replica, work-table partitioning, broker, search engine, GPU or PTU AI capacity.

Feature scope: clinics see where their data is hosted in their contract and in the admin area; a suspended clinic's patients still receive reminders for booked appointments for 30 days and get a reply telling them to call the clinic.

Observability: per deployment unit — copies running, restarts, CPU and memory; API p95 and error rate; database CPU, burst credits, connections, replication lag, storage; work-table size, dead tuples and vacuum; cross-region backup copy age (alert when the latest copy is older than 2 hours); region-deny and AI-policy denials (count, no content); certificate expiry; cost per day against budget.

Testing (Stage 14):
- RLS and role proofs on the chosen managed PostgreSQL (application role privileges, FORCE RLS, SET LOCAL through pooling, policy overhead).
- Arabic word characters for pg_trgm and full-text search under the database locale; replica replay functions callable by the application role.
- Load test at three times the first tenant's peak with the PADR-055 E measurements.
- Deploy test: a rolling deploy with an expand/contract migration while traffic and workers run; readiness unaffected by a simulated Unite outage.
- Recovery drills: zone failover; restore from the cross-region backup copy into the recovery region from code, measuring RPO and RTO; single-tenant restore.
- Suspension test: reminders continue, one holding reply per 24 hours, everything else stopped, 30-day human decision.
- Region-deny and AI policy tests (Global and non-`in.` profiles refused).

---

## Stage 14 summary (2026-10-12 to 2026-10-13, fast mode — Testing, Observability and Disaster Recovery)

- Stage 13 closed first. Q2 (reserved AI capacity versus one clinic's revenue) was counted 2.5/4 (right: pay per use, cheap model for routine work; wrong: providers that process outside the production country; missed: AI stays off until the four PADR-054 gates pass). The residency check ("does a `global.` Bedrock profile guarantee India-only processing?") was answered correctly in own words on 2026-10-13 and counted 3/4: right on the core and on the fix (use the `in.` profile, block `global.`); missing the layered mechanism and the fact that Claude 5.5 is not offered under `in.` (Global only from India). The residency misconception, which recurred three times, is resolved.
- Owner decisions of 2026-10-13: PADR-056 ACCEPTED, with a recorded change for Target B (OpenAI UAE regional project replaces Azure OpenAI Regional Provisioned; see PADR-056 note below); PADR-008 ACCEPTED; carer / authorized-representative access (Q-034) moved to Build for launch; production country: decide later; no follow-up to the lawyer. Then, "Accept all four recommendations ... proceed with the proposed defaults ... keep the implementation practical and straightforward for our current team size": (1) backups in a separate backup account with a locked vault; (2) CloudWatch first; (3) region-loss RPO kept as a ≤ 1 hour target measured in the drill; (4) drill cadence below. PADR-057, PADR-058 and PADR-059 are therefore ACCEPTED for the owner-decided parts; values inside them are mentor defaults.
- Inconsistencies found at the start of the stage and how each is resolved (none silent):
  1. RPO: PADR-011 "≤ 15 minutes" versus PADR-055 G "≤ 1 hour" for region loss. Resolved: there is no single RPO. Named targets per failure in PADR-058 A. PADR-011's 15 minutes is read as the target for the failures that point-in-time recovery covers (about 5 minutes behind); region loss is ≤ 1 hour until measured.
  2. Erasure lag: "35-day PITR equals erasure lag" versus PADR-055 D locked backup exports with no retention set. Resolved: erasure lag is the life of the longest-lived copy. Locked-vault maximum retention is 35 days; no S3 or blob exports at launch; replicated copies expire at 35 days (to be confirmed in the drill). Q-032 is 35 days.
  3. Backup protection: PADR-011 and PADR-041 versus backups living in the production account. Resolved by PADR-058 B (separate backup account, locked vault).
  4. Readiness check: PADR-055 F "schema at the expected migration version" versus expand/contract (PADR-025). Corrected below to "schema within the range this build supports".
  5. Bookkeeping: PADR-008 never listed for owner decision (now accepted); Q-032 still "Open" (now resolved).
  6. New gap found while designing the restore: nothing re-arms reminders skipped during an incident gap. Fixed in PADR-058 D.
- Mentor error recorded: the first proposal for the locked vault was the AWS Backup logically air-gapped vault. The AWS feature table does not list RDS DB instances for that vault type, so it cannot protect this database. Replaced by a standard AWS Backup vault with Vault Lock (PADR-058 B). The owner was told in the Stage 14 close.
- Research: R-023 (provider processing locations, checked 2026-10-12/13) and R-024 (AWS backup, recovery, region-guard and observability facts, checked 2026-10-13) in 07.
- Built and tested this stage: the AI region guard (IAM allow-list, two SCP denies for global and non-`in.` inference profiles, a Region deny, a daily contract check, a CloudTrail check). Tested offline only (12 policy scenarios, a selftest, and a run of the script against the real boto3 service model with stubbed responses). NOT run in AWS: no AWS accounts exist yet. Stored as `claude/12_CRM_AI_REGION_GUARD.md`.
- Own-words checks counted in Stage 14: Q1 (what a single-tenant restore must protect) answered in own words and scored in 06; the residency check above.

---

## Owner decisions recorded in Stage 14 (2026-10-13)

1. PADR-056 ACCEPTED. Recorded change for Target B: an OpenAI UAE regional project (`ae.api.openai.com`, pay per use; UAE storage and processing for gpt-5.6-luna, gpt-5.5, gpt-5.2 on Responses and Chat Completions, and for text-embedding-3-large; needs OpenAI approval plus Modified Abuse Monitoring or Zero Data Retention; 10% uplift on models released from 5 March 2026) replaces Azure OpenAI Regional Provisioned (about $8,450 a month minimum) as the Target B AI path. OpenAI enters the sub-processor register for Target B (legal question 7(c)). Target A path unchanged: Bedrock in-Region Mumbai and `in.` profiles. The model families usable under `in.` must be read from the account's profile list at the AI proof; Claude 5.5 is Global only from India.
2. PADR-008 ACCEPTED (modular monolith; validated on the infrastructure side by PADR-055 A).
3. Q-034 carers: Build for launch (recorded patient authorization or legal authority, verification, limited access, records, revocation). Design detail in Stage 16.
4. Production target: decide later (PADR-055 B unchanged). Applying the recorded rule, Target A now also needs a written DHA approval or exception for India, because the lawyer's written reply (9a) does not support India hosting by itself.
5. Lawyer follow-up: declined by the owner ("not needed"). The open points stay open.
6. The four recommendations accepted (details in PADR-058, PADR-059): separate backup account with locked vault; CloudWatch first; region-loss RPO ≤ 1 hour as a measured target; drill cadence.

Totals after these: 33 Accepted, 26 Proposed (PADR-001 to PADR-059).

---

## Decisions (Stage 14 — 2026-10-13)

### PADR-057 — Test strategy, proofs, release gates and the AI region guard

Status: ACCEPTED (2026-10-13; the owner accepted the Stage 14 recommendations "with the proposed defaults"). Values are mentor defaults.

Decision:

A. Test layers (practical for 1–2 developers; every layer runs in CI unless marked "environment")
1. Unit tests for domain rules (state machines, plan limits, consent, quiet hours, phone normalization, restore marker rules). Fast, no database.
2. Integration tests against a real PostgreSQL (the same major version as production, PostgreSQL 18): migrations apply from empty and from the previous release; outbox, work table claim and lease, change-feed commit order.
3. Contract tests for every external system using recorded fixtures: Unite (including malformed and slow replies), WhatsApp, Meta lead forms, Keycloak, outbound webhooks. No live call from CI. Live proofs run only in the production-country environment (PADR-055 B).
4. Tenant-isolation suite (CI, blocks release): for every tenant-scoped table and every API route, a second tenant's data must be invisible and unwritable. Includes: a request with no tenant context returns nothing; FORCE RLS on; the application role cannot bypass RLS; SET LOCAL is cleared at transaction end through the pool; background items and webhooks carry tenant context; search, exports, rollups, change feed and AI retrieval are covered. A new table without a policy fails the build.
5. Permission and scope tests: each role and Membership scope against each route (matrix generated from the permission catalogue).
6. Telemetry privacy test (CI): a log-scan test that fails when any log line, metric label, trace attribute or error report contains a phone number pattern, an e-mail pattern, a patient name from the synthetic data set, or message text (PADR-059 A).
7. End-to-end flows with synthetic data (environment): lead to booking to reminder to visit; inbound WhatsApp to handled; consent withdrawal; erasure; suspension.
8. Load test (environment, before go-live): three times the first tenant's peak (Q-051 supplies the numbers; until then the PADR-055 E design numbers). Measures p95 API latency, queue ages, database CPU and burst credits, connections, work-table growth and vacuum. Pass: PADR-059 B SLOs hold at 3x.
9. Deploy test (environment): a rolling deploy with an expand/contract migration while traffic and workers run; no failed requests beyond the retry budget; old and new copies side by side; readiness unaffected by a simulated Unite outage.
10. Recovery drills (PADR-058 E).
11. Security checks in CI: dependency and container image scan, secret scan, static analysis; a manual review of authentication and the public API before go-live. A third-party penetration test is not planned for launch; the owner decides at the production gate whether to commission one.

B. Proofs on the chosen managed PostgreSQL (RDS PostgreSQL 18, ap-south-1), each with pass / fail recorded in 06:
- The application role has no BYPASSRLS, is not the table owner, and FORCE RLS holds.
- SET LOCAL tenant context does not leak across pooled connections (no RDS Proxy at launch; the application pool is tested).
- RLS policy overhead on the hottest queries is acceptable (measured, not assumed).
- Arabic letters count as word characters for pg_trgm and full-text search under the database locale.
- The application role can call `pg_last_wal_replay_lsn()` and `pg_last_xact_replay_timestamp()` on a replica (for the replica lag alert).
- Backup tests of PADR-058 (support for the standard vault, Vault Lock on copied-in recovery points, PITR restore time).
Target B proofs are written as the same suite and run only if Target B becomes likely.

C. Release gates (a release is blocked if any fails)
Tenant-isolation suite, telemetry privacy test, migrations from the previous release, contract tests, security scans, and — for any change to AWS policy or the AI gateway — the region guard (D).

D. AI region guard (details, files and procedure in `claude/12_CRM_AI_REGION_GUARD.md`)
Layers, simplest first:
1. IAM allow-list on the AI gateway role: only the `in.` inference profile ARN, the foundation-model ARNs in ap-south-1 and ap-south-2 reachable only through that profile (condition `bedrock:InferenceProfileArn`), and the in-Region model in Mumbai. Nothing else.
2. SCP deny, AWS's documented pattern: Bedrock actions are denied when `aws:RequestedRegion` is `unspecified` and the inference profile ARN matches `global.*` (this is how a Global call appears).
3. SCP deny: any Bedrock call that uses an inference profile other than `in.*` (adaptation of AWS's non-US pattern).
4. SCP Region deny: every Region except ap-south-1 and ap-south-2, with AWS's global-service exception list and a break-glass role exemption. `unspecified` is never put in the allow list.
5. A daily contract check (`guard_check.py`): every `in.` profile lists only India model Regions; a call through an `in.` profile succeeds; a call through a `global.` profile must return AccessDeniedException; a call in us-east-1 must be denied.
6. A CloudTrail check that every Converse and InvokeModel event shows `additionalEventData.inferenceRegion` inside ap-south-1 or ap-south-2.
- Status: tested offline only. It must be run in AWS (non-production account) and its output recorded before any real AI provider is switched on. Open until then: the exact behavior of `aws:RequestedRegion` for `in.` calls in both Regions; model families offered under `in.`.

Problem/Context: Stage 14 had to prove that the design's claims hold: tenant isolation, recovery, limits, suspension, AI residency. The team is 1–2 developers, so tests must be few, automatic and decisive. Residency of AI inference is the claim most easily broken by a configuration detail (a `global.` profile is chosen by one string).

Alternatives:
- Manual testing before each release — rejected: not repeatable; tenant isolation regressions are silent.
- Full contract testing against live vendors in CI — rejected: flaky, and Unite live calls touch real patients.
- Only an IAM policy for the AI guard — rejected: a single layer is lost by one policy edit; the SCP is held in the organization's management account and cannot be edited from the workload account.
- A test environment copy of production data — rejected (PADR-023).
- A third-party isolation or penetration test now — deferred to the production gate.

Reason: Each layer closes a failure the others do not: the allow-list stops accidental use; the SCPs hold even if the workload account is changed; the daily check and CloudTrail catch drift and prove where processing actually happened.

Trade-offs: The isolation suite and the guard add CI time and a small script to maintain; both are cheap compared with a cross-tenant leak or a residency breach. The policy is verified offline only until accounts exist.

Risks: A model needed later is not offered under `in.` (Claude 5.5 is not); then quality on Arabic and English needs an in-country alternative (PADR-056) or the feature stays off. AWS can change profile naming or add Regions to `in.`; the contract check fails closed on any Region outside India. SCP size limit 5,120 characters (current policy 1,485).

Operational Impact: One scheduled job (daily) and one CI job; failures page the on-call person only for the guard (a residency breach is a symptom of the highest severity).

Security/Scalability Impact: Defense in depth for residency; no impact on scale. The break-glass role is the only exemption; its use is logged and reviewed.

Future Migration Path: Target B equivalent (Azure Policy allowed locations plus the OpenAI UAE project and Azure OpenAI data zone controls) to be written when Target B becomes likely. Add per-model checks when a second model is introduced.

Sources: AWS Bedrock cross-Region inference and the AWS documented SCP patterns (R-024); OWASP LLM Top 10 2025 (PADR-054); project files `claude/12_CRM_AI_REGION_GUARD.md`.

---

### PADR-058 — Backups, recovery targets, drills and the restore follow-up

Status: ACCEPTED (2026-10-13). The owner accepted: separate backup account with a locked vault; region-loss RPO as a measured target; drill cadence. Values are mentor defaults. Refines PADR-011, PADR-021, PADR-041 and PADR-055 G; resolves Q-032.

Decision:

A. Recovery targets (named per failure; there is no single RPO)

| Failure | RPO (data lost) | RTO (back in) | Source of recovery |
|---|---|---|---|
| One instance or availability zone | about zero | ≤ 5 minutes | Multi-AZ DB instance automatic failover |
| A bug or mistake damages one tenant's data | any point in the last 35 days; the newest point is about 5 minutes behind (RDS uploads transaction logs every five minutes) | hours | PITR restore to a separate server, then the PADR-021 procedure |
| Whole primary region, before a recovery replica | ≤ 1 hour as a TARGET, measured in the drill (not guaranteed) | ≤ 24 hours | RDS cross-Region automated backup replication to Hyderabad |
| Whole primary region, after a recovery replica is added | ≤ 5 minutes | ≤ 4 hours | Promote the replica |
| Production account compromised or backups deleted | ≤ 24 hours | ≤ 24–48 hours | Daily AWS Backup copy in the separate backup account |
| Both Indian regions lost | no automatic recovery path | not defined | A legally reviewed procedure is required (lawyer 9c); the owner decides |

- RDS cross-Region automated backups are not supported for Multi-AZ DB clusters, so launch uses a Multi-AZ DB instance (as in PADR-055 D). The restorable-time lag of the replicated copy is not documented by AWS; it is measured in the first drill and written into this table.
- PADR-011's "≤ 15 minutes" is read as: for failures PITR covers, about 5 minutes. Region loss is ≤ 1 hour as a target. Account compromise is ≤ 24 hours.

B. Backup protection (resolves inconsistency 3)
- A separate AWS account for backups (under the AWS Organizations, with the production and non-production accounts), in ap-south-2 (Hyderabad), with its own credentials and its own KMS key, not usable by production credentials.
- AWS Backup standard vault with Vault Lock. The logically air-gapped vault is NOT used: AWS's feature table does not list RDS DB instances for it (R-024).
- Daily AWS Backup copy of the production database to the backup-account vault. A copy of a continuous backup becomes a snapshot with no PITR; it is the "account compromise" source only.
- Vault Lock mode: governance mode in non-production; compliance mode only at the production gate, after a cooling-off test and the owner's confirmation. Compliance mode cannot be removed after the cooling-off period (at least 3 days), AWS deletes vault contents if the account is closed, and a mistake cannot be undone. Minimum and maximum retention are enforced on backup and copy jobs; maximum retention is 35 days (erasure lag).
- To test before production: that AWS Backup supports the RDS PostgreSQL 18 instance and cross-account copy; that Vault Lock applies to recovery points copied in from another account (AWS's page is silent on this).
- Keys: the key that reads the copies exists in the backup account and the recovery region; the production credentials cannot delete it (PADR-041).

C. Erasure lag (resolves inconsistency 2)
- Erasure lag equals the life of the longest-lived copy: 35 days (PITR retention, replicated copies, vault maximum retention). No S3 or file exports of the database at launch. Any new export or archive requires a PADR-058 amendment and a retention rule.
- The live erasure ledger holds UUIDs only (lawyer answer 4: a phone fingerprint is not established) and is kept at least 35 days after the last copy that could contain the record. Q-032: 35 days.
- Confirm in the first drill that replicated copies expire at 35 days.

D. Single-tenant restore follow-up (adds the missing step; refines PADR-021)
PADR-021's sequence stands: maintenance mode for that tenant, stop the cause, restore to a separate server, copy back the related record set, reconcile, rebuild derived data, reopen. Additions from Stage 14 (including the owner's Q1 answer):
1. What must not happen: other tenants' data rolled back; the affected clinic losing valid changes made after the restore point; duplicate messages or workflows.
2. Valid changes after the restore point are re-applied or listed for staff; the Unite confirmation sweep reconciles appointments before reopening.
3. Restore-origin writes carry the restore marker and emit no business events; the live erasure ledger skips erased IDs; rollups and search are rebuilt.
4. NEW: reminders skipped during the incident gap. List restored future appointments whose reminders were skipped. Re-arm each at most once per booking if the reminder time is still ahead; otherwise add it to a call list for the clinic. Never send a late reminder as if it were on time.
5. Reopen only after the consistency checks pass and a staff member signs off.

E. Drills (owner accepted the cadence)
- Each quarter: availability-zone failover (reboot with failover on the Multi-AZ instance in the non-production account; AWS FIS is available in ap-south-1 but not ap-south-2, so the region drill is manual) and a single-tenant restore from PITR using the PADR-021 procedure with the reminder follow-up.
- Twice a year: a Hyderabad region drill — restore from the cross-region copy into ap-south-2, recreate the environment from code, bring the application up; record RPO (restorable-time lag), RTO and every manual step; record the result in 06.
- Once before go-live: restore from the backup-account copy (account-compromise path).
- Every drill produces a dated record and updates the runbook the same day.
- Production data is never used in drills outside the production country; drills run with synthetic data in non-production, and in production only as a real restore that stays in the approved regions.

Problem/Context: A backup that is in the same account and never restored is not a recovery plan. The documents had three different RPO statements, a locked-export design with no retention, and no step for reminders skipped during a restore.

Alternatives:
- RDS native backups only — rejected: one compromised production account can delete them.
- AWS Backup logically air-gapped vault — rejected for now: RDS DB instances not listed in its feature table.
- Multi-AZ DB cluster — rejected: cross-Region automated backup replication is not supported for it.
- A single RPO of 15 minutes for every failure — rejected: not achievable for region loss before a replica; stated per failure instead.
- Cross-account S3 exports with Object Lock — rejected for launch: extra copy that lengthens the erasure lag.

Reason: Three copies with three jobs: Multi-AZ (zone loss), PITR plus cross-Region replication (mistakes and region loss), and the locked vault in a separate account (compromise).

Trade-offs: Daily vault copies mean up to 24 hours loss in a compromise; the RDS cross-Region copy is simple but its lag is unmeasured; Hyderabad is the recovery region, and its approval depends on the DHA question (lawyer 9a, 9c).

Risks: The legal basis for India recovery is not confirmed (critical gap 3, narrowed not closed). Vault Lock compliance mode is irreversible. Recovery of a region costs hours of one developer's time that nobody has practiced.

Operational Impact: One backup account, one vault, two drills a year plus quarterly drills; the runbook of PADR-059 D.

Security/Scalability Impact: Production credentials cannot delete the locked copies; at larger sizes restore time grows with database size — measured in each drill; a replica is added on the PADR-055 E triggers.

Future Migration Path: Add the recovery replica; move to the air-gapped vault if AWS adds RDS DB instance support; Target B equivalent: Azure Backup with an immutable vault and geo-redundant storage within UAE North and UAE Central.

Sources: R-024 (AWS RDS PITR and cross-Region automated backups; AWS Backup Vault Lock and vault features; AWS FIS Regions); PADR-011, PADR-021, PADR-041, PADR-055 G; written legal reply 2026-10-13 (answers 4 and 9).

---

### PADR-059 — Observability, SLOs, alerting, on-call and runbooks

Status: ACCEPTED (2026-10-13). The owner accepted "CloudWatch first, Prometheus/Grafana only if needed". Values are mentor defaults.

Decision:

A. What telemetry may carry
- IDs, counts, durations, status codes and kinds only. Never message text, names, phone numbers, e-mail addresses, appointment details or free text, in logs, metrics labels, traces or error reports. A tenant is identified by tenant ID.
- Enforced by the telemetry privacy test in CI (PADR-057 A6) and by structured logging helpers that have no field for free text.
- Telemetry stays in the production country (PADR-024). No SaaS error tracker that stores data abroad: Sentry SaaS stores only in the US or EU, so it is not used. Scrubbed error reports go to CloudWatch Logs (Mumbai; Hyderabad for the recovery region).

B. Service level objectives (symptoms, not causes)
- API availability: 99.9% of requests succeed over 30 days (excludes client errors).
- Appointment reminders sent within 5 minutes of their due time: 99%.
- Inbound WhatsApp messages handled (stored and acknowledged, assistant or staff notified) within 1 minute: 99%.
- Queue ages from PADR-055 E per pool (P0 oldest item, P1 …), as the leading indicators.
- API p95 latency: staff reads 500 ms; search 300 ms (PADR-053).

C. Alerts (page only on symptoms; one on-call person)
- Page (wake someone): an SLO burning fast (for example a 14x error-budget burn over 1 hour); the region guard fails; cross-Region backup copy older than 2 hours; the latest vault copy older than 36 hours; database free storage low or CPU credits exhausted; no worker success (PADR-049 absence alerts) for pool (a) or (b); certificate expiry within 7 days.
- Ticket (next working day): replica lag above 60 s (when a replica exists); dead tuples and vacuum; cost per day above budget; region-deny and AI-policy denials (counts, no content); a tenant at 80% of a plan limit.
- Every page links to a runbook.

D. Runbooks (one page each, practiced in drills; about 8–9)
1. API down or error rate high. 2. Database failover or storage / CPU problem. 3. Queue backlog or worker stalled (by pool). 4. WhatsApp or Meta outage / token or quality issue. 5. Unite outage or malformed replies. 6. Single-tenant restore (PADR-058 D). 7. Region failure and recovery (PADR-058 E). 8. Region guard or AI policy failure (stop AI, review CloudTrail). 9. Suspected security incident, including a cross-tenant exposure and the notification duty. Each runbook states the first check, the decision points, who to tell (the clinic, the owner, the lawyer if patient data) and how to confirm recovery.

E. On-call for a team of 1–2 developers
- One person on call at a time, rotating weekly when there are two developers; a phone notification through a channel that carries no patient data; target acknowledgement 15 minutes (business hours) and 30 minutes (night) agreed with the first tenant in writing; escalation to the owner. Pages are rare by design.
- A short post-incident note for every page: what happened, what the user saw, the fix, one prevention task.

F. Tooling and cost (Build for launch / Design the seam / Not needed until)
- Build for launch: CloudWatch metrics, logs, alarms and dashboards in Mumbai; CloudTrail; AWS Config and the guard; structured JSON logs with IDs only; CloudWatch alarms notify through the in-country notification service.
- Design the seam now: OpenTelemetry instrumentation in the code with an exporter setting, so a later move to Amazon Managed Service for Prometheus (available in both Indian regions) plus Grafana needs no code changes.
- Not needed until measurements justify: self-hosted Prometheus, Grafana, Loki or Tempo (more systems for 1–2 developers to run; they would also hold telemetry that must stay in-country).
- Cost (unverified; run the AWS Pricing Calculator before commitment): about $30–60 a month for one clinic; about $150–400 a month at 50 tenants. The main drivers are log volume and custom metrics; log retention is 30 days in CloudWatch and no longer than the 35-day erasure lag for anything that could contain an identifier.
- Triggers to add Prometheus and Grafana: custom-metric or log cost above about $400 a month, a need for tenant-level dashboards beyond CloudWatch's ability, or more than 3 engineers.

Problem/Context: Stage 14 asked for observability that carries no patient data, stays in the production country, is cheap and runnable by one or two people.

Alternatives:
- CloudWatch only (chosen for launch).
- OpenTelemetry + Amazon Managed Prometheus + Grafana — design seam, not launch.
- Self-hosted Prometheus + Grafana + Loki — rejected for now: operations load, and a second place where telemetry must be secured.
- Datadog, New Relic, Sentry SaaS — rejected: data leaves the production country or the region choice cannot be proven (Sentry SaaS: US or EU only).

Reason: One vendor already in the account, in-country, no new systems to patch; telemetry carries no personal data, so even a mistake in tooling is low risk.

Trade-offs: CloudWatch dashboards and queries are less flexible and costlier at high log volume; tenant-level views need discipline in metric design.

Risks: Log volume growth; a developer logging free text by accident (mitigated by the CI test); alert fatigue (mitigated by symptom-only paging); one person on call burns out.

Operational Impact: About 8–9 runbooks, a weekly rotation, a monthly alert review.

Security/Scalability Impact: No patient data in telemetry reduces the blast radius of a telemetry breach; CloudWatch scales with no work; Managed Prometheus is the next step.

Future Migration Path: Switch exporter to OpenTelemetry collector → Amazon Managed Prometheus; add Grafana (managed) in-country; Target B: Azure Monitor and Application Insights in UAE North with the same telemetry rules.

Sources: R-024 (AWS Managed Prometheus Regions, Sentry data storage regions, CloudWatch features); PADR-024, PADR-049, PADR-052, PADR-053, PADR-055.

---

## Proposed amendment to an Accepted decision (needs the owner's yes)

- PADR-054 A and E (Accepted): the hand-off holding reply for urgent or clinical words includes the clinic's phone number and the emergency number, and "emergency triage" is named in the never-autonomous list. Basis: the lawyer's written answer 8(e) ("should not provide medical diagnoses, treatment recommendations, medication instructions, or emergency triage; urgent or clinical queries should be directed to qualified clinic personnel or appropriate emergency services"). Status: PROPOSED, not yet in effect. Owner decision requested in the Stage 14 close.

---

## Stage 14 notes on earlier decisions (2026-10-13)

- PADR-003 (Accepted) — note: the tenant-isolation CI suite and the managed PostgreSQL proofs of PADR-057 are the evidence for RLS on RDS PostgreSQL 18; the proofs are written, not yet run.
- PADR-008 (Accepted 2026-10-13) — validated by PADR-055 A; extraction triggers unchanged.
- PADR-011 (Accepted) — recorded change: "RPO ≤ 15 minutes" is replaced by the per-failure targets in PADR-058 A; "separately-credentialed, ideally immutable backups" is met by PADR-058 B.
- PADR-021 (Accepted) — addition: the restore follow-up for skipped reminders (PADR-058 D4) and the Q1 principles.
- PADR-024 (Accepted) — annotation: the working assumption that CRM data is health data is confirmed in writing (lawyer answer 1, 2026-10-13); this supersedes the verbal view of 2026-10-12 on which the owner's India risk acceptance was based. Telemetry footprint rule: PADR-059 A.
- PADR-025 (Accepted) — consistent with the corrected readiness check below.
- PADR-028, PADR-029, PADR-030 — note: retention and the lawyer's answer 3 (no separate 25-year copy if Unite retains clinical records) are applied in Stage 15; PADR-029/042 change planned there.
- PADR-031 (Accepted) — test: suspension proof in PADR-057 A7 (reminders continue, one holding reply per 24 hours, everything else stopped, 30-day human decision).
- PADR-040, PADR-041 (Accepted) — PADR-041: keys that read backup copies are held in the backup account (PADR-058 B).
- PADR-049 (Accepted) — queue-age and absence-of-success alerts are the page triggers of PADR-059 C.
- PADR-052, PADR-053 (Accepted) — proofs listed in PADR-057 B (replica replay functions; Arabic word characters).
- PADR-054 (Accepted) — see the proposed amendment above; AI stays off until the four gates pass; gate 2 (legal) partly met by the written reply.
- PADR-055 (Accepted) — recorded changes:
  - F: readiness is "database reachable and schema within the range this build supports" (not "at the expected migration version"), so a rolling deploy with expand/contract keeps old copies serving.
  - G: the RPO column is replaced by PADR-058 A; no restore outside the production country without a legally reviewed procedure (written answer 9c); a loss of both in-country regions has no automatic recovery path.
  - D: accounts are production, non-production and backup; SCP policies in `claude/12_CRM_AI_REGION_GUARD.md`.
  - E: the load test target uses Q-051 once the clinic supplies its peak.
- PADR-056 (Accepted 2026-10-13) — recorded change for Target B: OpenAI UAE regional project instead of Azure OpenAI Regional Provisioned (owner decision 1). Provider facts checked 2026-10-12/13 are in R-023. The model for patient replies on Target A is chosen only from models actually offered under the `in.` profile; Claude 5.5 is not one of them.

---

## Stage 14 classification, feature-scope, observability and testing additions

Classification — Build for launch: the nine test layers and the isolation suite in CI; telemetry privacy test; managed-database proofs; load, deploy and recovery drills; separate backup account with locked vault; PITR plus cross-Region copy; region guard (IAM, SCPs, daily check); CloudWatch observability; SLOs; symptom-only paging; 8–9 runbooks; the reminder re-arm step in single-tenant restore.
Classification — Design the seam now: OpenTelemetry exporter setting; recovery replica; Target B guard equivalent; Vault Lock compliance mode at the production gate.
Classification — Not needed until measurements justify: Prometheus, Grafana, Loki, Tempo; chaos tooling in production; a third-party penetration test (owner decides at the production gate); a global edge.

Feature scope: clinics see their hosting country and sub-processors (CR-128); a restored clinic receives a call list of reminders that could not be re-armed.

Observability additions: guard failures; vault copy age (page at 36 hours); AI-policy denials by count; tenant plan-limit use.

Testing additions: guard_check.py in AWS (non-production); AWS Backup and Vault Lock tests; the measurement of replicated-copy lag; the first Hyderabad region drill; the first single-tenant restore drill with the reminder follow-up.
