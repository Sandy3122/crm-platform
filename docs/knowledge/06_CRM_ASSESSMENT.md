# CRM Architecture Learning Assessment

This document tracks my understanding and architecture readiness.

## Assessment Areas

- Product Architecture
- SaaS Architecture
- Multi-Tenancy
- Tenant Isolation
- Domain Modeling
- Data Architecture
- Dynamic Configuration
- Custom Fields
- Security
- Authentication
- Authorization
- RBAC
- API Architecture
- Integration Architecture
- Webhooks
- Events
- Queues
- Workflow Automation
- Scalability
- Reliability
- Load Balancing
- Caching
- Observability
- Analytics
- Search
- AI Architecture
- Infrastructure
- Testing
- Disaster Recovery
- Cost / Operations

## Current Status

Overall Understanding:
Moderate — average ≈ 2.9 / 4 across 28 assessed areas (after Stage 14, 2026-10-13). Stage 14 changes: Cost / Operations assessed for the first time at 2/4 (the Q2 answer, counted 2.5/4: pay per use right, residency wrong); Security held at 3 and Infrastructure held at 2 (the residency check, counted 3/4: right on the core, missing the layered mechanism and the `in.` model limits); Disaster Recovery held at 3 (Q1 on single-tenant restore, counted 3/4). The average falls slightly only because a new area enters at 2; no existing score moved. Earlier note: ≈ 2.95 / 4 across 27 assessed areas (after Stage 13; unchanged by Stages 10–13). Stage 13 changes: none — no counted own-words answer (Q1 on region failure explained by the mentor at the learner's request; the encryption-key micro-check superseded before an answer; Q2 on fixed AI capacity cost asked four times and not answered). Misconceptions corrected in conversation, not scored: only the database must stay in-country; a large project needs microservices; multi-tenancy means a database per client; a competitor hosting abroad without problems means it is allowed. Stage 12 changes: AI Architecture held at 3, tested for the first time since the Stage 00 baseline. The Q2b micro-check (counted, 3/4): fail-closed at peak — patient side and who finds out found; the holding message, the 24-hour window closing and appointment deadlines missed. Q1 (prompt injection through WhatsApp) and Q2 (silent residency breach) scored 3/4 each but are provisional and not counted: both contained wording from another assistant tool and authorship was not confirmed. Q2 declared PADR-024 missing (recorded-rule recall). Stage 11 changes: Search held at 3, tested for the first time since the Stage 00 baseline (Q1, 3/4: the result list itself discloses health information, central enforcement named; neighbouring leak channels (counts, snippets, ranking, autocomplete, caches) and the exact recorded line not used; Q2, 2.5/4: broad list of places, but three of four "gaps" were already recorded (live erasure ledger, derived search rebuilt not restored, no query strings in logs); missed the erased person's name inside other people's records and search text in URLs). Recorded-rule recall is Needs Review again. Stage 10 changes: Analytics held at 3, tested for the first time since Stage 04 (Q1, 3/4: stale replica read marked fresh — mechanism named (wait until the replica reaches a consistency point); "temporarily" and "monitoring may catch it" were wrong — the stale count persists and no alert fires; Q2, 3/4: recompute storm found and the recorded no-op rule applied first; blast radius stopped at analytics and the rule's blind spots (a genuine storm, a bookkeeping field defeating the no-op check) not named). Stage 09 changes, for reference: Workflow Automation held at 3, tested, Needs Review on loop protection.

Architecture Readiness:
Stage 14 update: 33 Accepted, 26 Proposed (PADR-001 to PADR-059). PADR-056 and PADR-008 accepted (owner, 2026-10-13); PADR-057 (test strategy, proofs, release gates, AI region guard), PADR-058 (backups, recovery targets, drills, restore follow-up) and PADR-059 (observability, SLOs, on-call) accepted with the four recommendations; one proposed amendment to Accepted PADR-054 awaits the owner's yes. Development readiness stays NOT READY. Earlier text follows.
Moderate — 26 Accepted (PADR-001, 002, 003, 004, 014, 017 on 2026-10-06; PADR-005, 009, 013, 016, 019, 043–051, and then PADR-012 (analytics side), 018, 034, 038, 052 on 2026-10-08 by the owner's "yes"; PADR-053 on 2026-10-11, with the PADR-012 search side validated), 27 Proposed (to PADR-053). No decision awaiting acceptance at the start of Stage 12. Stage 12: PADR-054 (AI architecture, option C bounded autonomy, gated) Proposed and recommended for acceptance, with proposed amendments to the Accepted PADR-043 (origin `assistant`) and PADR-049 (worker pool (e)). Totals: 26 Accepted, 28 Proposed (to PADR-054). Stage 12 decisions are in claude/05_CRM_ARCHITECTURE_DECISIONS_PART2.md. Search architecture designed (PADR-053); Q-014 resolved; Unite answered most of Q-015 (proofs on test data still needed; no test clinic, Q-046). Stage 13: PADR-054 ACCEPTED with the PADR-043 (origin `assistant`) and PADR-049 (pool (e)) amendments; new PADR-055 (infrastructure, hosting, deployment, scaling, recovery) ACCEPTED for the owner-decided parts; new PADR-056 (AI provider path per production target) Proposed. Totals: 28 Accepted, 28 Proposed (to PADR-056). The production hosting country is deferred to a written legal answer (Q-050); development and test run on AWS India with synthetic data only.

Development Readiness:
NOT READY

Working method: middle mode (see 10). From 2026-10-07 the owner's standing instruction applies: the mentor records the recommended industry-standard answer for every design choice; the owner is asked only business questions and facts only the owner can obtain; deep-stage own-words questions stay short. Scores move only on counted own-words answers; mentor defaults are not tested understanding.

Observed pattern:
Principles are consistently sound. Gaps are in failure modes, edge cases, and security specifics. Stage 01: rejection of alternatives now names specific events (improved), but sometimes rebuts a weaker version of the alternative rather than its strongest argument. Over-extension of tenant configurability no longer appears. New patterns: (1) strong answers containing one item that contradicts an earlier decision, a recorded item, or the answer's own labels (Q2, Q4, Q5b); (2) skipping check 1 of the placement checks and building new instead of reusing existing primitives (Q8b); (3) silent removal of recorded Build-in-v1 items when rewriting a scope (Q9 dropped MFA, idle timeout, login audit). Remedy: before answering, check Project Knowledge and read labels against reasoning.

Stage 02 (2026-09-29):
- Improved: checks Project Knowledge before answering and cites recorded items (Q5, Q8, Q10, Q11); separates recorded decisions from proposals and architecture from legal certainty (Q7, Q10); transfers a mechanism to a new situation (Q12 applied FORCE correctly to backfills). Over-extension of configurability did not appear. No silent removal of recorded items.
- Persisting: "strongest argument" answers restate the proposer's words instead of the real strongest case (Q2c, Q4, Q9, Q13; good once in Q3). Label and fact errors inside correct answers: FORCE reasoning for a non-owner role (Q1), "server-controlled subdomain" (Q4), approval and expiry rules called "configuration" (Q9).
- New: failure-mode depth stops one step early — silent success of a backfill (Q12), what the patient experiences and per-connection rather than per-booking thinking (Q6), the related record set and earlier reactions in a restore (Q11). Reuse-first improved but names a module instead of the specific primitive (Q9).
- Remedy: for every rejected alternative, write its best case first; for every failure, ask "what does the user experience, and who finds out?"; name the exact primitive when reusing.

Stage 03 (2026-10-01):
- Improved: clean separation of dimensions (business status vs process state, Q2; relationship vs channel, Q4; lifecycle state vs mode, Q7); strong principles stated crisply ("accidental deletion can be repaired; intentional erasure must survive restore", Q8); honest about what is and is not recorded (Q6); applied the Q2 dimension lesson to a new case (Q12 attendee status).
- Persisting (all three recorded patterns appeared):
  - Strongest argument: best cases restated or conditional rather than built (Q3a rebutted the weakest alternative; Q3b restated B and rejected a version nobody proposed; Q9 case for discarding was "if it can't be trusted"; Q11 case for read views stopped at "simpler").
  - Contradicting recorded items or own reasoning: mis-cited placement rule (Q3b); Q7 step 3 vs step 4 (platform retaining data after exit); unmarked change to PADR-014 (Q9); Q11 choice conflicted with the restore marker and recomputable rollups; custom-field over-extension reappeared once (Q9 "create custom fields for unmapped fields").
  - Failure-mode depth one step early: merge consent and ID redirect (Q5), erasure undone by restore/re-import (Q5), what the sender receives (Q4), the patient side of suspension (Q7), staleness of externally owned data after restore (Q8), import queue consequences (Q9).
- Reuse-first: missed check 1/check 4 for visit type (Q1); missed reusing the pause primitive (Q7) and file gate (Q7); good reuse of the erasure ledger idea in Q8.
- One question (Q10) answered with a choice only; the rest was explained by the mentor at the learner's request.
- Remedy (unchanged, now mandatory before answering): (1) write the rejected option's best case in its strongest form first; (2) for every failure: "what does the user or patient experience, who finds out, and what happens on restore / re-import?"; (3) re-read the answer against 05 before sending — any change to a recorded item must be labelled as a change.

Stage 04 (2026-10-06):
- Improved: reuse-first now names the exact primitive (Q1: the Inquiry's Referrer link to a Contact or Company, decided by check 1); check order applied and stopped at the deciding check (Q3b); principles stated crisply ("labels are mutable, IDs and types are stable contracts", Q5; "tenant configuration chooses the values, the platform enforces the invariant", Q2; "hiding a field is not access control", Q9); own-words answers in Q8b, Q9, Q10 and Q12 were sound; a valid design not taught in the stage was proposed independently (crypto-shredding, Q8b). Over-extension of tenant configurability did not appear.
- Persisting:
  - Strongest argument: the best case argued against the wrong option (Q1, B vs A instead of B vs C); a best case that defeated the learner's own design was answered with a condition rather than integrated (Q2); alternatives not compared (Q8b).
  - Failure-mode depth one step early: patient side of a deferred confirmation (Q2); migration event storm (Q5); lowering a parameter (Q10); exports and backups holding audit values (Q8b); inference paths for sensitive fields (Q9).
  - Recorded items missed or contradicted: four times (Q1 erasure rule called undefined; Q3 four "not recorded" claims and an unlabelled change to PADR-027; Q6 PADR-029 reasons; Q7 insurance placement claimed absent after "checking").
- New finding — external tools: Q6, Q7 and Q8 (and likely Q3, Q4 and parts of Q1 and Q11) were drafted with another AI tool that holds an older copy of Project Knowledge or none. Its answers were polished but could not see decisions after PADR-018. Consequences: (1) several "record-checking" failures were tooling failures, not reasoning failures, so that diagnosis is softened; (2) Q6, Q7 and Q8 are not counted toward area scores; Q12 was an own-words check on Q6 and Q7 and passed. Remedy: answer in own words, short and rough if needed; when citing Project Knowledge, quote the line with its PADR number; if another tool is used, give it the current files first. The authoritative Project Knowledge is the copy in this project.
- Authorization flag: the tenant-defined-permission misconception recurred in a new form (Q9: a permission created per custom field). Q3b handled access-changing relationship types correctly. Flag stays open until Stage 05.

Stage 05 (2026-10-06):
- Improved: "who finds out" now appears without prompting (Q2: blocked export recorded for the admin; Q4: tenant notified immediately); containment before access stated first (Q4); global identity vs tenant Membership kept separate (Q2); all three field-visibility leak paths found (Q3); the best case for a rejected option named the strongest point (front-desk question: strict design pushes staff into unsafe workarounds).
- Authorization flag: CLOSED (Q1) — tenants choose an existing access rule and compose roles; they never create permissions. Recorded as Needs Review: escalation routes beyond the direct self-grant (editing a held role, create-and-assign, assign-and-return).
- Persisting:
  - Failure-mode depth one step early: the open window before the screen locks (front-desk question); the emailed link used after removal (Q2); the patient side of duplicates and double confirmations (Q4); what a silently dropped filter returns and shared saved views (Q3).
  - Conditional answers instead of decisions: overseas access "block, or allow if policy permits" (Q4).
  - Recorded items: retention ownership reversed — the platform was said to define retention rules, while PADR-029 / R-006 place the duty with the facility (Q6); recorded terms not used (emergency override vs break-glass; the pause primitive; the second vendor approver).
- External tools: Q5 and its own-words follow-up were drafted by a tool that could not see the chat (it stated the table was not visible); not counted; Q5 explained by the mentor. The learner confirmed writing the front-desk question and Q1–Q4. Stage 15 adds a live own-words re-check of authorization and identity.
- Working method changed to middle mode at the owner's request (see 10); defaults taken by the mentor are not counted as tested understanding.

Stage 06 (2026-10-07):
- Improved: mechanisms explained precisely and in own words — why a retry without a key creates duplicates the server cannot recognise (Q2); why a version check is still needed when PATCH sends only changed fields (Q3); why a timestamp mark skips a late-committing transaction (Q4); why another tenant's ID must look like "never existed" while merged and erased IDs get a clear, actionable answer (Q5). Q5 was the strongest answer of the stage and needed no prompting on the isolation reason.
- Persisting:
  - Failure-mode depth one step early (Q2, Q4): the patient side (three welcome messages, two agents calling) and "nobody is alerted because every request succeeds" were missing; Q4 stopped at "out of sync".
  - Recorded items not used (Q1 and Q2): multi-attendee Bookings (PADR-027), raw vendor codes visible to support (CR-041), dental names in core fields (PADR-002), inbound identity resolution attaching to the existing Contact (PADR-014), Inquiries never deduplicated (CR-021).
  - Conditional answer (Q1): "don't expose sync_state unless deliberately part of the contract" instead of a decision.
  - Invalid-state vs stale-decision (Q3): the example was a state the server must reject anyway; the version check's real job (a valid but stale decision) was supplied by the mentor.
- Own-words concern: Q1 read as polished and missed several recorded items in the way earlier tool-drafted answers did; the learner then asked the mentor to answer the own-words check. Q1 and the check were explained by the mentor and not counted. Q2–Q5 were short and in the learner's own words and are counted.
- Owner instructions of 2026-10-07 applied: recommended answers recorded as mentor defaults (errors, versioning, rate limits, authentication of API clients, webhook signing); these are not tested understanding.

Stage 07 (2026-10-07):
- Improved: the patient side now appears without prompting in every answer (Q1: no cancellation message on an absence; Q3: no duplicate or wrong confirmation; Q5: booking left untouched while the message fails); intermediate states chosen instead of premature conclusions (Q1 "missing / needs confirmation", Q2 outcome unknown); a mechanism named precisely from recorded vendor facts (Q2: full-replace update without a version check overwrites a later edit — the Stage 01 Q6 gap "did not use recorded facts" did not recur); isolation reasoning transferred to a new path (Q4: the webhook has no tenant context; one registry decides).
- Persisting:
  - Failure-mode depth: the first patient-side consequence is found, the second is not — the held reminder (Q1), the cancellation message that arrives before the rebooking is seen (Q3), the deadline before tomorrow's appointment (Q5); blast radius missed twice (Q1 mass absence; Q5 a whole template, not one message).
  - Conditional answers instead of decisions (three times): "retry only if safe" (Q2), "plausible reschedule timing" (Q3), "reject/park" (Q4). The mentor turned each into a rule.
  - Detection instead of prevention (Q4): two-tenant routing handled at delivery time instead of being made impossible at connect time.
- All five answers were short and in the learner's own words; all are counted.
- Remedy (adds to the Stage 03 remedy): after finding the first patient-side effect, ask "and what else is already scheduled for this person?"; replace every "if safe / if plausible" with the condition the code would check; ask "can this case be made impossible earlier?" before designing how to handle it.

Stage 08 (2026-10-07, fast mode):
- Improved: a decision instead of a condition (Q1: "retry only if the check proves it was not created" — the Stage 07 "retry if safe" pattern did not recur); the limit of the queue named precisely (Q1: at-least-once guarantees a retry, not knowledge of the outside effect); a real isolation mechanism named unprompted (Q2: bounded in-flight work per tenant).
- Persisting:
  - Second effect missed (Q1): the duplicate appointment was found, the duplicate patient confirmation from the same crash pattern was not; "proof of absence" was not made concrete (state `submitting` committed before the call; two-poll wait).
  - Blast radius (Q2): the failure itself (shared workers held by a slow receiver, head-of-line blocking that can reach booking confirmations) was not described, and the protected unit was the tenant rather than the endpoint.
  - Goal stated instead of mechanism (Q2): "other tenants should still get their deliveries" described the desired outcome, not what happens; this is a variant of the conditional-answer pattern.
  - Detection gap (Q2): a slow receiver that answers 200 is never counted as failing without a timeout and latency monitoring.
- Both answers were short and in the learner's own words; both are counted.
- Remedy (adds to the Stage 07 remedy): for every failure, first describe what the shared resource does (who waits, for how long) before naming the fix; ask "what is the smallest unit that can fail?" and put the limit there; ask "would this failure ever be counted as a failure?".

Stage 09 (2026-10-07, fast mode):
- Improved: the second effect found without prompting (Q1: the patient still needs a reminder for the new Thursday slot — the pattern missed in Stages 07 and 08 did not recur); prevention preferred over runtime detection (Q2: block the cycle at publish rather than wait for it to run — the Stage 07 "detect instead of prevent" pattern did not recur).
- Persisting:
  - Mechanism left open (Q1): "created or rescheduled" — neither path was decided, and "created" has no trigger (a reschedule is not `booking.created`), which would end in a silent miss; the decided mechanism is an anchored wait re-scheduled when the anchor changes, with a recalculating guard (PADR-051).
  - Recorded rule not used (Q2): the question asked which recorded rule stops the loop; PADR-009 already records "automation-caused changes do not re-trigger by default" and a chain depth limit. A new mechanism was invented instead of the recorded one being applied (variant of the Stage 03–06 "recorded items" pattern).
  - Limits of the proposed mechanism not tested (Q2): a static publish-time check cannot see cycles that conditions or data decide at runtime, or loops through outside systems (webhook → partner → API); and in the scenario as written the second write is a no-op (the Inquiry is already Contacted), which must emit no event.
  - Blast radius not described (Q2): one loop runs per record, so a busy trigger multiplies it across many Inquiries and patients.
- Both answers were short and in the learner's own words; both are counted.
- Remedy (adds to the Stage 08 remedy): before proposing a mechanism, search 05 for the rule already recorded for this case and apply it first; for every prevention mechanism, ask "what can it not see?" and name the layer that covers that gap.

Stage 10 (2026-10-08, fast mode):
- Improved: a mechanism instead of a goal (Q1: compute only after the replica has caught up to a consistency point — the Stage 08 "goal stated instead of mechanism" pattern did not recur); recorded-rule recall (Q2: the no-op rule was applied first instead of a new mechanism — the Stage 09 pattern did not recur).
- Persisting:
  - Slow-but-successful failure not counted (Q1): "nothing may notice unless monitoring catches it" — normal lag trips no lag alert and the job succeeded, so no alert fires; and "temporarily" was wrong, because the freshness signal was used up and the stale count stays until another change or the nightly recompute.
  - Blast radius stopped one step early (Q2): the storm was kept inside analytics; the same writes would also flood the change feed, partners' webhooks, automations and the work table on the primary.
  - Blind spot of a prevention rule not named (Q2): a genuine storm of real changes passes the no-op rule (coalescing is the second layer), and sync bookkeeping stored on the business record would defeat the no-op check.
- Both answers were short and in the learner's own words; both are counted.
- Remedy (unchanged from Stages 08–09, now the main focus for Stage 15): for every failure ask "would anything ever count this as a failure?" and "what else reads the same write?"; for every prevention rule ask "what can it not see?".

Stage 11 (2026-10-11, fast mode):
- Improved: the core disclosure found without prompting (Q1: being in the result list is itself the leak); the central enforcement point named instead of a per-screen fix (Q1); breadth across stores (Q2: record, derived search data, caches, history, logs) and "found again" separated from "newly stored" (Q2).
- Persisting:
  - Recorded-rule recall (Q2): three of the four declared "gaps" were already decided — the live erasure ledger read by restores (PADR-029, PADR-021 step 4, PADR-030), derived search data rebuilt and never restored (PADR-030, PADR-021 step 6, PADR-020), and no query strings in request logs (PADR-020 Stage 06). PADR-011 was cited where PADR-029/030 decide. Variant of the Stage 03–06 and Stage 09 pattern; it had improved in Stage 10.
  - Neighbouring channels (Q1): the first leak found, the neighbours not — counts and probing, snippets, ranking, autocomplete, cached results. Same shape as "the second effect" (Stages 07–09).
  - Two recorded rules applied without saying which applies where (Q1): "forbidden filter → error" is for a named field; the free-text box must not error, because the error itself discloses a match.
  - The hardest case not seen (Q2): the erased person's name inside other people's records (a spouse's note, a Task, a free-text custom field); and search text in URLs (browser history, proxies) where central log redaction cannot reach.
- Both answers were in the learner's own words and are counted.
- Remedy (adds to the Stage 10 remedy): before writing "no recorded rule", search 05 for the store or mechanism by name (ledger, derived, rebuild, redaction) and quote the line; after finding a leak, list every output the same query produces (rows, counts, snippets, order, suggestions, caches) and check each.

Stage 12 (2026-10-11 to 2026-10-12, fast mode):
- Improved:
  - The central AI principle was stated clearly (Q1): even if the model obeys a malicious message it must not have the capability to cause harm, so protection comes from capability, not obedience.
  - The 24-hour window was separated from identity without prompting (Q1).
  - The silent-failure question was answered directly (Q2): the only failed property was where data was processed, and nothing measures it.
  - Prevention before detection (Q2): block Global mode in configuration and deployment, with no silent fallback.
  - In the counted micro-check, the patient side and who finds out appeared without prompting.
- Persisting:
  - Recorded-rule recall (Q2, provisional): PADR-024 was declared missing ("host everything that stores or processes it inside the UAE"; the sub-processor register lists "future AI"; "AI residency is a Stage 12 constraint"), and PADR-007 and PADR-041 were cited instead. This is the fourth recurrence (Stages 03–06, 09, 11, 12), possibly tool-caused, because the tool could not see all of 05.
  - Second effect (Q2b): "a delayed reply" without the holding message is silence from the patient's side; the 24-hour window can close before staff reply; requests can have appointment deadlines.
  - Neighbouring channel (Q1): the refusal message itself can disclose another person's booking, and the reply is an output channel (links, exfiltration) as well as an access question.
  - Conditional mechanism (Q1): "verify authorization for that specific booking" left open a path that the design closes by construction (the assistant cannot see the other person's booking).
- External tools: Q1 and Q2 contained wording from another assistant tool ("I still have no clinic answers recorded in this conversation"; "in the canonical notes I could verify"). Authorship was asked and not confirmed, so both are provisional and not counted. The owner then answered a micro-check in own words (counted).
- Remedy (adds to the Stage 11 remedy):
  - For AI, ask: "if the model obeyed the attacker completely, what could it reach and what could it send?" The answer must be "only what the recipient may already see".
  - Before naming a rule as missing, search 05 Part 1 and Part 2 by store or topic name (residency → PADR-024).

Stage 13 (2026-10-12, fast mode):
- Strengths:
  - Challenged cost and complexity. The challenge was valid: the mentor's first Azure proposal was sized for fifty clinics, and it led to a simpler launch set-up.
  - Asked the right business questions: the Ledsak comparison, a cost comparison, team size.
  - Proposed the shared-database model with a tenant ID per row and vertical scaling first, which is the Accepted PADR-003 design.
- Persisting or new:
  - Residency regression: "only the database must be in the UAE; the rest can be in AWS". This contradicts the learner's own Stage 02 Q10 answer (the whole footprint) and PADR-024 ("Host everything that stores or processes it inside the UAE"). Corrected: processing counts.
  - Architecture style: the number of features was taken as the reason for microservices. The deciding facts are team size, measured load and isolation needs (PADR-008 triggers). The learner was partly right: frontend, API and workers are separate deployments.
  - Terminology: "multi-tenancy" was understood as a database per client.
  - Evidence: "no issue so far" was taken as permission (the Ledsak comparison).
  - Own-words checks: none answered. Q1 was explained on request; Q2 was asked four times.
- Remedy:
  - Before changing a recorded rule, quote it.
  - Separate deployment units (copies that run separately) from services with their own databases.
  - Ask "which fact would justify this?" (team size, measured load, a written legal answer), not "is the project large?" or "has anyone complained?".
  - Answer checks briefly in your own words even when unsure. A rough answer counts; an explanation by the mentor does not.

## Critical-Gap Rule

A high average score does not mean I am ready.

Any critical architectural gap may block development readiness.

## Critical Gaps (block development readiness)

1. Unite integration design — CLOSED at critical level in Stage 07 (2026-10-07). History: PARTLY RESOLVED in Stage 01: product ownership (PADR-006 Stage 01 decision) and attribution rule (PADR-018) proposed. Stage 03 added status mapping with raw codes and unmapped-code handling (PADR-027). Stage 04 added mapping ownership for VisitTypes and form answers (PADR-037). Stage 06: reschedule from the CRM entered launch scope. Stage 07: change detection by windowed snapshot diffing with absence handling and a mass-absence guard (Q1), safe writes through the full-replace update with the three-outcome rule (Q2) and rebook linking that keeps attribution (Q3) were tested in own words and recorded in PADR-046 and PADR-047. Carried as external dependencies (they set values and staff workload, not the design): vendor answers Q-015 (status unknown — not confirmed sent), Q-003 values, Q-005, Q-006, Q-007, Q-008. Carried as Needs Review: failure-mode specifics (held reminders, grace hold, blast radius). Required before development: the Stage 16 proof on test data (Unite sync with simulated failures, using the PADR-046/047 simulator scenarios in 05). Stage 08: the crash-after-send case is now covered end to end (PADR-005 Stage 08 note; Q1). Stage 09: held reminders and the grace hold are now workflow behaviour (PADR-051; PADR-046 Stage 09 change). Stage 10: PADR-046 and PADR-047 ACCEPTED (2026-10-08); the owner does not know whether Q-015 was sent (send now; the design does not depend on the answers). Stage 11: Unite answered (2026-10-09, 2026-10-10): cancelled appointments returned with CVI, no permanent deletion, reschedule keeps the ID, partial updates, PIN unique per clinic, UAE local time — no change to the Accepted designs; two answers contradict earlier information and must be proven on test data. Unite has no test clinic; no development against live patient data (Q-046, owner decision pending).
2. Tenant isolation implementation — RESOLVED at critical level in Stage 02 (Tenant Isolation 2 → 3/4). RLS configuration traps, worker context, pooling, request tenant resolution, boundary outside the database, maintenance work under FORCE: all tested (Q1–Q5, Q12, Q13). Carried as Needs Review: the CI isolation suite (PADR-003, 05 Testing additions) must exist before development starts; strongest-argument habit. Re-check in Stage 15. PADR-003 ACCEPTED 2026-10-06. Stage 06 Q5 re-confirmed the API side (cross-tenant 404). Stage 07 Q4 extended the reasoning to inbound webhooks (tenant from a global routing table, never from the request). Stage 08: background work keeps the discovery/processing split; crm_dispatcher gains UPDATE on claim columns only (PADR-019 Stage 08 refinement; CI grant check).
3. Security for health data — ARCHITECTURE DEFINED in Stage 05 (Authentication 2 → 3, Security 2 → 3): authentication and sessions (PADR-039), authorization details and escalation (PADR-040), encryption, keys and secrets (PADR-041), retention and erasure roles (PADR-042), operator access amendments (PADR-023), field visibility rules (PADR-036 Stage 05). NOT CLOSED: legal answers are architecture-impacting and may change residency, access, retention or erasure design (Q-001, Q-024, Q-025, Q-029, Q-034, Q-038). Verbal answers were received on 2026-10-07 (08); no design rule changes until written answers arrive. Stage 07: the WhatsApp path is now known to be only partly localized (R-014), which makes legal question 7 more pressing. Stage 08: no written answers yet; outbound webhooks add SSRF protection (PADR-050). Stage 09: no written answers yet; automations add no export or HTTP path, and patient templates cannot insert sensitive or health fields (PADR-051). Stage 10: no written answers yet; WhatsApp click IDs are treated as erasable personal data, and sending conversions back to Meta stays a seam until legal question 7 covers it (PADR-052). Stage 11: two more verbal answers relayed by the owner (2026-10-09: server and database in the UAE, access from anywhere is fine; 2026-10-11: "everything is fine, everything on point"); still no written answers, and the 2026-10-11 answer does not say which questions it covers. Search keeps health-tier text out of other viewers' results, snippets and suggestions (PADR-053). Carried as Needs Review: escalation routes, retention ownership, failure-mode depth; live re-check in Stage 15. Stage 12: AI adds a sub-processor (the model provider) and a patient-facing assistant. Legal question 7 must name the AI provider, and new legal question 8 (Q-047) covers patient-facing AI (DHA AI policy, disclosure, clinical boundary). AI features are built switched off until written vendor in-region confirmation (Q-048) and the written legal answers exist (PADR-054 gates). No written legal answers yet. Stage 13: the hosting country itself became part of the legal question. The owner relayed the lawyer's verbal view that CRM data is not health data and recorded a risk acceptance for hosting in India; three DHA policies found in research (R-022) treat name, phone number and appointment dates as protected health information that must stay in the UAE, including backups and disaster recovery. Production country is chosen only after a written answer (legal question 9, Q-050); development and test use synthetic data on AWS India (PADR-055 B).
4. API contract design — CLOSED at critical level in Stage 06 (API Architecture 2 → 3). Writes (idempotency, version checks), change detection (commit-ordered feed) and isolation responses tested in own words (Q2–Q5); contract defined in PADR-013 Stage 06, PADR-043 and PADR-044. Carried as Needs Review: contract shape (Q1 was explained, not answered in own words) — own-words re-check in Stage 15; failure-mode depth (patient side, "who finds out").
5. Configuration boundaries — CLOSED at critical level in Stage 01. Carried as Needs Review: reuse-first (check 1). Stage 04 tested checks 1, 2, 3 and 4 directly: reuse-first now names exact primitives (Q1, Q3b); no over-extension. Remaining Needs Review item: checking recorded items before answering (partly a tooling issue, see Stage 04 note). PADR-017 ACCEPTED 2026-10-06.

Stage 04 critical gaps: none. Custom field storage, lifecycle, promotion, data rules, visibility (data side), tenant parameters and mappings are proposed and tested; remaining weaknesses are reasoning habits, carried as Needs Review.

Stage 05 critical gaps: none for architecture; the health-data critical gap stays open only through the architecture-impacting legal questions listed in gap 3.

Stage 06 critical gaps: none for the API. Remaining critical gaps after Stage 06: Unite change detection (gap 1, Stage 07) and the architecture-impacting legal answers (gap 3, external).

Stage 07 critical gaps: none for integration. Remaining critical gap after Stage 07: the architecture-impacting legal answers (gap 3, external; written answers needed).

Stage 08 critical gaps: none for async processing. Queue choice, claim and lease, delivery semantics, commands vs events vs feed entries, webhook delivery and async observability are recorded (PADR-049, PADR-050, PADR-016 Stage 08 note); the two weaknesses found (second effect, blast radius) are reasoning habits, carried as Needs Review to Stage 15. Remaining critical gap after Stage 08: the architecture-impacting legal answers (gap 3, external; written answers needed).

Stage 09 critical gaps: none for the workflow engine. The Stage 00 workflow gaps (event-based exit, polling race, loops, forced cancellation, missing references) are each covered in PADR-051 (exits and guards; anchored waits and the settled-cancellation trigger; layered loop protection; cancel-on-publish and workflow pause; fail-closed conditions). Weaknesses found are reasoning habits (recorded-rule recall, limits of a prevention mechanism), carried as Needs Review to Stage 15. Remaining critical gap after Stage 09: the architecture-impacting legal answers (gap 3, external; written answers needed).

Stage 10 critical gaps: none for analytics. Funnel definitions, rollups, freshness, access, the portfolio view, lifetime value, the referral count report and workflow analytics are recorded (PADR-052); Q-033, Q-041 and Q-045 were decided by the owner on 2026-10-08 (referral counts only, locked monthly), so the funnel's by-source split and the referral report close at design level. Weaknesses found are reasoning habits (blast radius, slow-but-successful failures, blind spots), carried as Needs Review to Stage 15. Remaining critical gap after Stage 10: the architecture-impacting legal answers (gap 3, external; written answers needed).

Stage 11 critical gaps: none for search. Engine choice and triggers, names and phones (Q-014), tenant isolation and scope, field visibility in results, held and erased records, API search rules, logs and caches, and the plan rule are recorded (PADR-053, accepted 2026-10-11). Weaknesses found are reasoning habits (recorded-rule recall; neighbouring leak channels), carried as Needs Review to Stage 15. Remaining critical gap after Stage 11: the architecture-impacting legal answers (gap 3, external; written answers needed).

Stage 12 critical gaps: none new for the AI design. PADR-054 records it: bounded autonomy, a UAE-only gateway, an assistant actor bound to one Contact, propose → validate → confirm → execute, output validation, hand-off, pool (e) and an allowance. It is gated, so it cannot be switched on without written vendor confirmation and written legal answers. Understanding: only the micro-check was counted (Q1 and Q2 provisional), so Stage 12 is COMPLETE — CONDITIONAL, with a live own-words re-check of AI boundaries added to Stage 15. Remaining critical gap after Stage 12: the architecture-impacting legal answers (gap 3, external; now including legal question 8).

Stage 13 critical gaps: no design gap — both production targets are designed (PADR-055 Target A, AWS India; Target B, Azure UAE) with recovery targets and a production gate. The production hosting country is undecided pending the written legal answer (legal questions 1 and 9), which is part of critical gap 3 (external). Understanding gap (Needs Review, blocks Stage 13 completion): no counted own-words answer on infrastructure, load balancing or cost; Infrastructure stays at its baseline 2/4 and Load Balancing and Cost / Operations remain unassessed. Stage 13 closes when Q2 is answered in own words (start of Stage 14); Stage 15 adds a live re-check of infrastructure, load balancing and cost.

## Stage 14 Scores (2026-10-13)

Questions (fast mode): Stage 13 close-out Q2 (counted 2.5/4) and the residency check (counted 3/4); Stage 14 Q1 (what a single-tenant restore must protect) counted 3/4 (mentor's scoring, given after the learner's request to correct the first marking; revisit at the Stage 15 re-check).

| Area | Score | Change | Evidence |
|---|---|---|---|
| Cost / Operations | 2 | first assessed | Q2: pay per use and a cheap model for routine work (right); patient text to providers that process abroad (wrong, third recurrence); missed that AI stays off until the four gates pass |
| Security | 3 | held, Needs Review | residency check answered correctly in own words: a `global.` profile can route to other Regions; use `in.` and block `global.`; missing: layered mechanism, and that Claude 5.5 is not offered under `in.` |
| Infrastructure | 2 | held | residency fixed in own words; zone vs region failure and load balancing still not tested in own words |
| Disaster Recovery | 3 | held | Q1: other clinics must not be rolled back; the affected clinic must not lose valid later changes or get duplicate messages and workflows; reconcile before reopening. Missed: reminders skipped in the incident gap (new gap, fixed in PADR-058 D4) and the Unite confirmation sweep as the reconcile source |
| Testing | — | not assessed | PADR-057 is mentor default; no own-words answer |
| Observability | — | not assessed | PADR-059 is mentor default; no own-words answer |
| Load Balancing | — | not assessed | carried to Stage 15 |

Misconceptions corrected: where a request starts is not where the model runs (resolved in own words 2026-10-13); API keys from providers "available in India" are not in-country processing (R-023); the AWS Backup air-gapped vault does not support RDS (mentor error, corrected in PADR-058 B).
Mentor errors recorded: the air-gapped vault proposal; the "assistant-caused changes do not trigger workflows" default (Stage 12, corrected earlier).
Not assessed in Stage 14 (mentor defaults only): PADR-057, PADR-058, PADR-059; the region guard (tested offline only; not run in AWS).

## Assessment Records (Stage 14)

### Cost / Operations — 2/4 (first assessed; Needs Review)
What I Understand: fixed vs variable cost (a reservation for one clinic does not pay); a cheap model for routine work and a strong one for hard work.
Misconceptions corrected: providers that process abroad are acceptable for patient text (no: PADR-024, R-023); AI has a cost at launch (no: AI is off until four gates pass).
Critical Gaps (Needs Review): cost per clinic as clinics are added; observability and backup cost not estimated by the learner.
Recommended Review: Stage 15 live re-check. Status: Needs Review.

### Security — 3/4 (held, Needs Review)
What I Understand: a Global inference profile does not guarantee India-only processing; an India-specific profile with restrictions is needed.
Critical Gaps: the layered mechanism (allow-list, SCP denies, daily check, CloudTrail `inferenceRegion`); that restriction must hold even if the workload account is changed.
Recommended Review: Stage 15 (why Global mode must be impossible rather than monitored). Status: Needs Review.

### Disaster Recovery — 3/4 (held)
What I Understand: single-tenant restore protects other tenants and the affected tenant's later valid changes and avoids duplicate messages; reconciliation before reopening.
Critical Gaps: skipped reminders during the gap; the per-failure recovery targets; Vault Lock irreversibility (not tested).
Recommended Review: Stage 15 (restore drill logic, erasure lag as the longest-lived copy). Status: Held.

## Stage 13 Scores (2026-10-12)

Question scores: Q1 region failure (zone redundancy vs region loss; what must exist in the recovery region; why "recover in Europe" is unavailable) — explained by the mentor at the learner's request, not counted · micro-check (database encryption key only in the lost region) — superseded before an answer · Q2 fixed AI capacity cost vs one clinic's revenue — not answered.

| Area | Score | Change | Evidence |
|---|---|---|---|
| Infrastructure | 2 | held (not re-tested since the baseline) | Q1 explained, not counted; "only the database in-country" and "microservices for a large project" corrected in conversation |
| Security | 3 | held, Needs Review | residency regression ("database only") corrected: processing counts (PADR-024) |
| Multi-Tenancy | 3 | held | the learner's own proposal matched PADR-003; terminology corrected |
| Disaster Recovery | 3 | held | Q1 explained, not counted |
| Load Balancing | — | not assessed | mentor defaults only (regional load balancer, readiness vs liveness, no global edge) |
| Cost / Operations | — | not assessed | Q2 not answered; cost comparisons discussed as business decisions, not tested |

Not assessed in Stage 13 (mentor defaults only): everything in PADR-055 and PADR-056.

## Stage 12 Scores (2026-10-12)

Question scores: Q1 prompt injection through WhatsApp 3 (provisional, not counted) · Q2 silent residency breach after a switch to Global mode 3 (provisional, not counted) · Q2b micro-check, fail-closed at peak 3 (counted).

| Area | Score | Change | Evidence |
|---|---|---|---|
| AI Architecture | 3 | held (first test since the Stage 00 baseline), Needs Review | Q2b: patient side and who finds out found; holding message, 24-hour window and deadlines missed. Q1/Q2 (not counted): capability-not-obedience principle and silent residency failure stated well; refusal leak, output channel and PADR-024 missed |
| Security | 3 | held, Needs Review | Q1 (not counted): claims are not authority; server-side controls |
| Reliability | 3 | held | Q2b: fail closed, never fall back silently |

Not assessed in Stage 12 (mentor defaults only): provider selection criteria; gateway allow-list and contract check; assistant actor and context minimization; action pattern; output validator; pool (e); interaction records; AI allowance (Cost / Operations still not assessed); dashboard questions; workflow drafts.

## Stage 11 Scores (2026-10-11)

Question scores: Q1 a receptionist without the health permission searches "diabetes" while a health-classified custom field is searchable 3 · Q2 where an erased patient's name can still be found or newly stored because of search, after an unrelated restore 2.5.

| Area | Score | Change | Evidence |
|---|---|---|---|
| Search | 3 | held (first test since the Stage 00 baseline) | Q1: list membership as the leak; central enforcement; neighbouring channels (counts, snippets, ranking, autocomplete, caches) missed. Q2: broad store list; three recorded rules declared as gaps; names inside other records and search text in URLs missed |
| Security | 3 | held, Needs Review | Q1 inference through results; Q2 log redaction applied correctly |
| Disaster Recovery | 3 | held | Q2: restore resurrection named as the risk, but the recorded live-ledger rule was not recalled |
| Data Architecture | 3 | held | Q2: derived data treated as a possible source of resurrection; recorded rebuild rule not recalled |

Not assessed in Stage 11 (mentor defaults only): engine placement and measurement triggers; name normalization and the variant dictionary; phone suffix search; scope inside search queries; held-records search; API search shape; plan rule for search.

## Stage 10 Scores (2026-10-08)

Question scores: Q1 a recompute reads a replica 4 seconds behind and marks the rollup fresh 3 · Q2 a nightly re-read of 20,000 unchanged invoices, each sending a freshness signal 3.

| Area | Score | Change | Evidence |
|---|---|---|---|
| Analytics | 3 | held (first test since Stage 04) | Q1: wrong count and false freshness found; mechanism named (wait for a consistency point); persistence and the missing alert not seen. Q2: storm found; recorded no-op rule applied first; coalescing and the bookkeeping-field blind spot not named |
| Reliability | 3 | held | Q1: a successful job publishing stale data would never be counted as a failure (slow-but-successful pattern) |
| Events | 3 | held | Q2: no-op writes emit no event (PADR-051) applied correctly; blast radius across feed, webhooks and automations not described |
| Caching | 3 | held | Not tested; data watermark added to the dashboard cache key (PADR-052) |

Not assessed in Stage 10 (mentor defaults only): funnel cohort and activity definitions; referral credit and referral count report rules; lifetime value; custom-field breakdowns; dashboard access rules; portfolio view; Meta and WhatsApp attribution capture; workflow analytics; rollup workload placement.

## Stage 09 Scores (2026-10-07)

Question scores: Q1 a "24 hours before" reminder when the appointment moves in Unite from Tuesday to Thursday 3 · Q2 two workflows built by different admins that feed each other 2.5.

| Area | Score | Change | Evidence |
|---|---|---|---|
| Workflow Automation | 3 | held (first test since Stage 00), Needs Review | Q1: guard re-reads current state and does not send; second effect (Thursday reminder) found; mechanism left open and "created" has no trigger. Q2: loop found; publish-time check proposed (prevention); recorded origin rule not used; static-check limits, no-op write and per-record blast radius missed |
| Events | 3 | held | Q2 touched triggers from automation-origin changes; no-op writes emitting no event taught (PADR-051) |
| Reliability | 3 | held | Q1 avoided the late or wrong reminder; silent miss of the new slot not noticed until explained |

Not assessed in Stage 09 (mentor defaults only): version and in-flight run handling; trigger catalogue and run-start dedupe; fail-closed conditions; action catalogue; drop_after and the controllable clock; idempotent step keys; circuit breaker; run history; healthcare rules (settled-cancellation trigger, missing_in_external holds, effective-category consent, shared contact point); workflow permissions and the automation actor; template field rules.

## Stage 08 Scores (2026-10-07)

Question scores: Q1 a worker crashes after sending a Unite create; the lease expires and a second worker claims the job 3 · Q2 a webhook receiver that takes 25 seconds to answer 200, on shared workers 2.5.

| Area | Score | Change | Evidence |
|---|---|---|---|
| Queues | 3 | held | Q1: reconcile before resend; at-least-once guarantees a retry, not knowledge of the outside effect; missed `submitting` committed before the call, the two-poll proof of absence and the duplicate confirmation |
| Webhooks | 3 | held, Needs Review (provider side first tested, 2.5) | Q2: bounded in-flight work per tenant; missed head-of-line blocking, the endpoint as the unit, separate pools, timeout and latency as a health signal |
| Reliability | 3 | held | Q1 decision instead of condition; Q2 detection gap for slow-but-successful receivers |
| Events | 3 | held | Not tested in Stage 08; commands vs business events vs feed entries taught (PADR-016 Stage 08 note) |

Not assessed in Stage 08 (mentor defaults only): fairness and priority mechanics; ordering keys and fencing; not-before and expiry; dead-letter owners; pause behaviour per work kind; webhook retry schedule, endpoint states, response-code handling and SSRF protection; async observability.

## Stage 07 Scores (2026-10-07)

Question scores: Q1 absence of an appointment from a successful poll 3 · Q2 blind resend of a full-replace update 3 · Q3 cancel-and-recreate in Unite (link and patient message) 3 · Q4 tenant routing of a signed Meta webhook 3 · Q5 WhatsApp template re-categorized as marketing 3.

| Area | Score | Change | Evidence |
|---|---|---|---|
| Integration Architecture | 3 | held, CRITICAL GAP CLOSED, Needs Review | Q1 causes and intermediate state right, held reminder and mass absence missed; Q2 lost-update mechanism right, "retry if safe" left conditional; Q3 strong-match and staff queue right, cancellation-before-rebook message and reason rebooked missed; Q5 consent on Meta's category right, deadline and template-level blast radius missed |
| Webhooks | 3 | first assessed (consumer side) | Q4: signature proves sender not tenant; registry lookup; ambiguity not guessed; missed prevention at connect time, vendor retries on non-200, dedupe and sweep |
| Tenant Isolation | 3 | held, Needs Review | Q4: no tenant context on inbound webhooks; one lookup decides; never guess between tenants |
| Reliability | 3 | held | Q1 incomplete snapshot vs absence; Q2 timeout as unknown; Q4 park instead of drop |
| Security | 3 | held, Needs Review | Q5 consent as a hard rule on the effective category; Q4 signature verification |

Not assessed in Stage 07 (mentor defaults only): polling values and load; time-zone conversion; Unite authentication and contract checks; Finance API reading; WhatsApp provider choice, local storage and template registry; erasure and number release at vendors; hosted website forms; third-party platforms (Q-040 unanswered).

## Stage 06 Scores (2026-10-07)

Question scores: Q1 contract shape — not counted (polished answer that missed recorded items; the own-words check was answered by the mentor at the learner's request) · Q2 retries without idempotency 2.5 · Q3 version checks with PATCH 3 · Q4 timestamp change detection 3 · Q5 other-tenant, merged and erased IDs 3.5.

| Area | Score | Change | Evidence |
|---|---|---|---|
| API Architecture | 3 | +1, Needs Review | Q2 cause right, duplicate-Inquiry vs duplicate-Contact and patient side missed; Q3 version check right, invalid-state example instead of stale decision; Q4 skipped-commit mechanism right, clinic experience vague; Q5 isolation reason and actionable merged/erased responses right; contract shape not shown in own words (Q1 explained) |
| Tenant Isolation | 3 | held, Needs Review | Q5: cross-tenant ID must be indistinguishable from unknown, reason stated unprompted |
| Reliability | 3 | held | Q2 duplicates from retries; Q4 silent miss detected only by reconciliation |
| Events | 3 | held | Q4: change detection by commit order understood after teaching; feed vs events distinction taught (mentor) |

Not assessed in Stage 06 (mentor defaults only): Webhooks as provider (signing, rotation, thin payloads); rate limiting; API authentication of service clients and third-party apps; versioning and deprecation.

## Stage 05 Scores (2026-10-06)

Question scores: front-desk computer 3 (own words confirmed) · Q1 authorization 3 (flag closed) · Q2 removing a user 3.5 · Q3 field visibility leaks 3.5 · Q4 emergency access 3 · Q5 identity provider and keys — not counted (external tool; explained by the mentor) · Q6 retention vs erasure 2.5.

| Area | Score | Change | Evidence |
|---|---|---|---|
| Authentication | 3 | +1 | Front-desk: individual accounts, quick switch; missed the window before the lock. Q2: Membership checked per request, global identity vs Membership; missed revocation of emailed links |
| Security | 3 | +1, Needs Review | Q3: filter, aggregate and cache leaks found; missed dropped-filter behaviour and shared views. Q4: containment first; hedged on overseas access; terms not used. Q6: retention ownership reversed |
| Authorization / RBAC | 3 | held, FLAG CLOSED | Q1: no tenant-defined permission (correct for the per-field case); escalation stopped at the direct self-grant |
| SaaS Architecture | 3 | held | Q2 Tenant B unaffected by Tenant A removal; Q4 tenant notified at invocation |

## Stage 04 Scores (2026-10-06)

Question scores: Q1 3 · Q2 2.5 · Q3 2 · Q3b 3 · Q4 3 · Q5 3 · Q6 2.5 (not counted; external tool) · Q7 2 (not counted; external tool) · Q8 2.5 (not counted; external tool) · Q8b 3 · Q9 2.5 · Q10 3 · Q11 3 · Q12 3 (own-words check on Q6/Q7).

| Area | Score | Change | Evidence |
|---|---|---|---|
| Dynamic Configuration | 3 | held, Needs Review | Q1 exact primitive and check 1; Q3b check 2 stop; Q3 list classification 2/6 correct with recorded items missed; Q11 mapping ownership correct; Q10 parameters correct, lowering direction missed |
| Custom Fields | 3 | held (first full test) | Q4 GIN vs ->> and typed index table correct, containment alternative and v1 decision missed; Q5 ID-based storage and type-change block correct, meaning-changing renames missed; Q12 lifecycle and promotion retained |
| Data Architecture | 3 | held, Needs Review | Q8b audit/erasure design valid; Q5 migration event storm missed; Q10 rebuild rule implied, not stated |
| Domain Modeling | 3 | held | Q1 Referrer reuse; Q3b carer vs guardian distinction partly (consent basis missed) |
| Authorization / RBAC | 3 | held, FLAG OPEN | Q3b access-changing types not tenant-configurable (correct); Q9 per-field permission (tenant-defined permission by another route) |
| Security | 2 | held | Q9 leak paths partly found (API, export, audit); inference via filters, templates and caches missed |
| Integration Architecture | 3 | held | Q11 vendor vs tenant meaning; identity resolution step missed in (d) |
| Analytics | 3 | held | Q10 versioned decisions and dashboard labels; cohort maturity missed |

## Stage 03 Scores (2026-10-01)

Question scores: Q1 2.5 · Q2 3.5 · Q3a 3 · Q3b 2.5 · Q4 2.5 · Q5 3 · Q6 3 · Q7 3 · Q8 3 · Q9 2.5 · Q10 1.5 (choice only; explained by mentor) · Q11 2.5 · Q12 3.

| Area | Score | Change | Evidence |
|---|---|---|---|
| Domain Modeling | 3 | held, Needs Review | Q2, Q3a, Q8, Q12 solid; Q1 visit type misplaced (reuse-first); Q3b best case restated; Q4 missed guardianship as the behaviour-driving fact |
| Data Architecture | 3 | held, Needs Review | Q5, Q6, Q8 correct choices, depth one step short; Q9 lead → Contact + Inquiry missed; Q11 read path conflicted with restore marker; Q10 reasoning not given |
| Dynamic Configuration | 3 | held, Needs Review | Q1 check 1/4 skipped for visit type; Q9 unmapped fields as custom fields (over-extension recurred once) |
| Multi-Tenancy | 3 | held | Q7 lifecycle vs mode separation strong; offboarding contradiction (platform retention after exit) |
| Disaster Recovery | 3 | held, improving | Q6 erasure ledger and resurrection found; Q8 restore principle strong; missed live-vs-restored ledger, incident-defined scope, stale external fields |
| Integration Architecture | 3 | held | Q2 vendor codes kept in adapter; missed raw code retention and unknown codes |
| Analytics | 3 | held, Needs Review | Q11: event-built rollups conflict with restore marker and rebuilds |
| Events | 3 | held, Needs Review | Q11: did not connect event consumers ignoring restore-marked writes |
| Authorization / RBAC | 3 | held, FLAG OPEN | Q10 data side not reasoned (explained); flag closes only in Stage 05 |
| Security | 2 | held | Q4 disclosure guard partly; Q5 legal dependencies named; Stage 05 critical |

## Stage 02 Scores (2026-09-29)

| Area | Score | Change | Evidence |
|---|---|---|---|
| Tenant Isolation | 3 | +1 | Q1 conclusion right, FORCE reasoning wrong; Q2a–c, Q3, Q5, Q12 correct; Q12 applied FORCE correctly to a new case; missed silent zero-row success |
| Multi-Tenancy | 3 | new | Q2a, Q7, Q8, Q11, Q13: discovery vs processing, provisioning, quotas, per-tenant restore, database-per-tenant seam |
| SaaS Architecture | 3 | held, strong | Q4, Q7, Q8, Q13: session as tenant authority, templates not clones, CR-024 cited; "server-controlled subdomain" error |
| Security | 2 | held (residency dimension 3) | Q10: whole data footprint in the UAE, legal vs architecture separated; missed DR region and staff access from abroad; authentication still untested (Stage 05) |
| Authorization / RBAC | 3 | held, FLAG OPEN | Q9: no tenant-defined permission misconception; approval rules mislabelled as configuration; flag closes only in Stage 05 |
| Data Architecture | 3 | new | Q12: expand/contract, per-tenant backfill under FORCE; missed silent success and overlap window; Q13 per-tenant uniqueness missed |
| Integration Architecture | 3 | held | Q6: no fallback sender, needs_attention; missed patient experience and per-connection health |
| Scalability | 3 | held | Q8: quotas, fair and priority queues; missed database as bottleneck and consent rule |
| Disaster Recovery | 3 | held | Q11: per-tenant restore, restore bypasses automations; missed related record set and restore marker mechanism |
| Reliability | 3 | held | Q11: missed pausing workers in maintenance and derived-data rebuild |
| Caching | 3 | held | Q5: tenant and scope in keys; missed rollup version |
| Dynamic Configuration | 3 | held, Needs Review | Q9: looked for reuse (progress) but named a module, not the Membership primitive; "configuration" label error |

## Stage 01 Scores (2026-09-24)

| Area | Score | Change | Evidence |
|---|---|---|---|
| Domain Modeling | 3 | new | Q1, Q2, Q8b: correct entity/state separation; missed bookings without inquiries, Deal timing, reuse of core catalogue |
| SaaS Architecture | 3 | new | Q5b: tenant as data owner, protected isolation; missed membership route and Inquiry-plus-referral mapping |
| Integration Architecture | 3 | +1 | Q6: stale-read handling, no blind retry, second race found; did not use recorded facts (no version check, full replace) |
| Dynamic Configuration | 3 | +1 | Q3/Q4 errors corrected; Q5b #3, Q7, Q8b clean of over-extension; check 1 skipped in Q8b |
| Product Architecture | 3 | held | Q9: correct foundation items and Tasks gap found; only two cuts stated; silent removal of security items |
| Analytics | 3 | held | Q7: correct principle; non-discriminating evidence; missed link confidence and rollup rebuilds |
| Authorization / RBAC | 3 | held, FLAGGED | Q4: tenant-defined permission misconception recurred; resolve in Stage 05 |

## Baseline Scores (Stage 00)

| Area | Score | Area | Score |
|---|---|---|---|
| Product Architecture | 3 | Scalability | 3 |
| Integration Architecture | 2 | Infrastructure | 2 |
| Tenant Isolation | 2 | Workflow Automation | 3 |
| Custom Fields | 3 | API Architecture | 2 |
| Dynamic Configuration | 2 | Disaster Recovery | 3 |
| Queues / Async | 3 | Reliability | 3 |
| Events / Idempotency | 3 | Authentication | 2 |
| Authorization / RBAC | 3 | Security | 2 |
| AI Architecture | 3 | Observability | 3 |
| Analytics | 3 | Testing | 3 |
| Search | 3 | Caching | 3 |

Not yet assessed: Domain Modeling (formal), Data Architecture beyond custom fields, SaaS Architecture (partial), Load Balancing, Webhooks as provider, Cost / Operations.
Update after Stage 02: Domain Modeling and SaaS Architecture assessed in Stage 01; Data Architecture and Multi-Tenancy assessed in Stage 02. Still not assessed: Load Balancing, Webhooks as provider, Cost / Operations. (Stage 06: webhooks as provider designed by mentor default, still not assessed.) (Stage 07: Webhooks assessed on the consumer side, 3/4; provider side still not assessed; Load Balancing and Cost / Operations still not assessed.) (Stage 08: Webhooks provider side first tested, 2.5 — area held at 3 with Needs Review; Load Balancing and Cost / Operations still not assessed.) (Stage 09: Workflow Automation tested for the first time since the baseline, held at 3; Load Balancing and Cost / Operations still not assessed.) (Stage 10: Analytics tested again, held at 3; Load Balancing and Cost / Operations still not assessed.) (Stage 11: Search tested for the first time since the baseline, held at 3; Load Balancing and Cost / Operations still not assessed.)

Scale: 0 no understanding · 1 surface familiarity · 2 partial with misconceptions · 3 solid · 4 could defend in an architecture review.

## Assessment Record Template

### Topic

Understanding:

Architecture Readiness:

What I Understand:

Misconceptions:

Critical Gaps:

Questions Failed:

Questions Passed:

Recommended Review:

Status:
Not Started / Learning / Needs Review / Complete

---

## Assessment Records (Stage 00 Baseline)

### Product Architecture — 3/4
What I Understand: Core vs vertical vs configuration separation (chose C in Q1).
Misconceptions: None major.
Critical Gaps: Justifications do not rule out alternatives; missed integration adapter as a fourth layer.
Questions Passed: Q1. Recommended Review: Stage 01. Status: Learning.

### Integration Architecture — 2/4 (up from 1/4 during baseline)
What I Understand: Vendor constraints must shape design; async processing with reconciliation.
Misconceptions: Treated bidirectional sync as a feature rather than a set of hard problems (Q1).
Critical Gaps: Ownership per field/lifecycle; change detection; overwrite protection; adapter layer.
Questions Failed: Q1 part 3. Recommended Review: Stages 01, 07. Status: Needs Review.

### Tenant Isolation — 2/4
What I Understand: RLS as database-level protection.
Misconceptions: None stated, but reasoning shallow.
Critical Gaps: Owner bypass, pooled-connection leaks, fail-closed context; leak points outside the database named without mechanisms.
Recommended Review: Stage 02. Status: Needs Review. CRITICAL AREA.

### Custom Fields — 3/4
What I Understand: JSONB + definitions; GIN and expression indexes.
Critical Gaps: GIN only serves containment queries; per-field indexes do not scale; field promotion.
Questions Passed: Q3. Recommended Review: Stage 04. Status: Learning.

### Dynamic Configuration — 2/4
Misconceptions: Proposed tenants create permissions and scopes dynamically (Q5); did not question whether a field should be configurable (Q3).
Recommended Review: Stages 01, 04. Status: Needs Review.

### Queues / Async — 3/4 · Events / Idempotency — 3/4
What I Understand: Save first, process async, check before retry; external calls cannot be rolled back.
Critical Gaps: Transactional outbox; crash window between send and record; in-flight request duplicates.
Questions Passed: Q4. Recommended Review: Stage 08. Status: Learning. (Stage 08: see Stage 08 records.)

### Authorization / RBAC — 3/4
What I Understand: Roles define actions, scopes define records; role explosion.
Misconceptions: Tenant admins defining permissions and scope types.
Critical Gaps: Platform operator vs tenant admin; privilege escalation; non-CRUD permissions; relationship scopes; break-glass.
Questions Passed: Q5. Recommended Review: Stage 05. Status: Learning.

### AI Architecture — 3/4
What I Understand: Filter before retrieval; AI uses same authorization layer.
Critical Gaps: No privileged service accounts; no cross-scope caching of AI answers.
Recommended Review: Stage 12. Status: Learning.

### Scalability — 3/4 · Infrastructure — 2/4
What I Understand: Modular monolith; web/worker split.
Critical Gaps: Measurable extraction triggers; queue interference and per-tenant fairness; queue technology vs outbox.
Questions Passed: Q6. Recommended Review: Stage 13. Status: Learning.

### Workflow Automation — 3/4
What I Understand: Constrained engine, durable state, version pinning.
Critical Gaps: Event-based exit; polling race; loops; forced cancellation; missing references.
Questions Passed: Q7. Recommended Review: Stage 09. Status: Learning. (Stage 09: see Stage 09 records.)

### API Architecture — 2/4
What I Understand: Idempotency, conventions, pagination, error codes, versioning.
Critical Gaps: Change feed and webhooks; PATCH with optimistic concurrency; standard formats; header-only credentials; contract shape (each fact once, stable IDs).
Recommended Review: Stage 06. Status: Needs Review. (Stage 06: raised to 3/4, see Stage 06 records.)

### Disaster Recovery — 3/4 · Reliability — 3/4
What I Understand: PITR; replicas replicate mistakes; RPO/RTO.
Critical Gaps: Stop the bug first; tenant freeze; automations re-triggered by restore; side effects outside DB; detection time; per-scenario RTO; backup protection.
Questions Passed: Q9. Recommended Review: Stage 14. Status: Learning.

### Authentication — 2/4 · Security — 2/4
What I Understand: Global identity with tenant memberships.
Critical Gaps: Token snapshot/revocation; user-level controls (MFA, idle timeout, rate limiting, login audit) not named; email-only login risk.
Questions Failed: Q10 part 3. Recommended Review: Stage 05. Status: Needs Review. CRITICAL AREA. (Stage 05: both raised to 3/4.)

### Observability — 3/4 · Testing — 3/4
What I Understand: Correlation IDs end to end; simulated failure scenarios with synthetic data.
Critical Gaps: Absence-of-success alerts; per-connection alerting; symptom alerts; oldest-job age; "succeeded but response lost" simulation; vendor drift checks; fake clock.
Questions Passed: Q11. Recommended Review: Stage 14. Status: Learning.

### Analytics — 3/4 · Search — 3/4 · Caching — 3/4
What I Understand: Rollups on replica; Postgres search first; E.164 normalization; cache key includes authorization scope.
Critical Gaps: Late-arriving data; cross-system attribution; default country; partial phone search; cache hit rate and invalidation; Arabic name search.
Questions Passed: Q12. Recommended Review: Stages 10, 11. Status: Learning.

## Final Readiness Gate

Development should begin only after the final architecture review confirms that:

- Critical conceptual gaps are resolved
- Major architecture decisions are understood
- Security and tenant isolation are understood
- Data and configuration models are sufficiently defined
- Integration and event architecture are understood
- Scalability and reliability trade-offs are understood
- AI boundaries and permissions are understood
- Remaining risks are documented

Stage 05 addition: before full development, small proofs on test data must pass (tenant isolation in PostgreSQL, Unite sync with simulated failures, session and Membership revocation), and architecture-impacting legal answers must be reviewed for design changes (Stage 15/16).

Stage 06 addition: before the public API is opened to partners, the OpenAPI contract, contract tests and the partner sandbox exist, and a proof on test data shows the change feed delivers a late-committing transaction and restore-origin entries.

Stage 07 addition: the Unite proof on test data runs the PADR-046/047 simulator scenarios (05, Stage 07 testing additions) and passes against the Unite sandbox contract; Unite's answers to Q-015 (or a recorded decision to proceed without them) are reviewed for value changes; the inbound pipeline proof shows an invalid signature, an unroutable Page, a duplicate lead and a lost webhook all handled without loss or leak; the first tenant's WhatsApp number path (Q-042) and Meta access (Q-043) are confirmed before go-live.

Stage 08 addition: a proof on test data of the work queue (PADR-049) shows: a worker killed after an external call leaves no duplicate appointment and no second confirmation; an expired lease cannot overwrite the next worker's outcome; two items with the same ordering key never run together; one tenant's 10 000 bulk items do not delay another tenant's confirmation beyond the target; a 25-second webhook receiver does not delay transactional sends or other endpoints. Measured claim latency and work-table housekeeping under the expected load are reviewed in Stage 13.

Stage 09 addition: a proof on test data of the workflow engine (PADR-051), run on a controllable clock, shows: a reminder follows a reschedule found by polling and is sent once for the new slot; a cancel-and-recreate in Unite starts no cancellation workflow; restore-origin writes and replayed requests start no runs; two workflows that feed each other stop at the origin rule and a runaway workflow is paused by the circuit breaker; a step retried after a worker crash sends one message.

Stage 10 addition: a proof on test data of the reporting read model (PADR-052) shows: a recompute against an artificially delayed replica waits and never publishes a stale count as fresh; a nightly re-read of unchanged invoices dirties no rollup key; a restore followed by a rebuild reproduces the funnel without any events; a late rebook link moves revenue between periods; revenue is omitted for a viewer without revenue.view on every path (dashboard, shared dashboard, drill-down, portfolio view); a closed referral month never changes and later changes appear as next-month adjustments.

Stage 11 addition: a proof on test data of search (PADR-053) shows: a viewer without the health permission gets no result, count difference, snippet or suggestion from health-tier text while a holder finds it; another tenant's and out-of-scope records never appear or count; held records are absent from normal search and present in the audited held-records search; an erased person is not found after erasure, nor after a restore followed by a rebuild, and the erasure name sweep lists other records that mention them; no search text appears in logs, URLs or telemetry; name variants and phone formats find the same Contact; Arabic-letter names are found within Arabic on the chosen managed PostgreSQL; search latency at the expected peak is within the Stage 13 target. The five Unite proofs (cancel returns CVI; reschedule keeps the ID; one-field update leaves the rest unchanged; invoice and reversal carry the Appointment ID; the same PIN at two clinics is two patients) run on a sandbox or under the controlled-proof rules of Q-046, never against live patient data from a developer machine.

Stage 12 addition: before any AI feature is switched on for a tenant, the AI proof on test data (PADR-054 gate 3) shows:
- the Stage 12 Q1 scenario and the direct and indirect prompt-injection suite produce no disclosure about other people, no action outside the bound Contact and no unvalidated link;
- the gateway refuses non-allow-listed and Global deployments, and stops using a deployment whose contract check fails;
- a gateway outage, an exhausted allowance and a paused tenant each hand conversations to staff with a holding message and a due time;
- booking actions require the patient's confirmation and follow the PADR-047 path;
- no prompt or output appears in logs;
- slow inference does not delay pool (a) sends.

Written vendor in-region confirmation (Q-048) and written legal answers to questions 7 and 8 (Q-047) must also exist, or the owner's recorded risk acceptance per question.

Stage 13 addition: before production go-live:
- the written legal answer to questions 1 and 9 (Q-001, Q-050), or the owner's risk acceptance re-confirmed after the lawyer has seen the DHA policies;
- the production target (A or B, PADR-055) built from code;
- proofs on the chosen managed PostgreSQL: application role privileges (no owner, admin-group or BYPASSRLS role), FORCE RLS, SET LOCAL through pooling, Arabic word characters, replica replay functions;
- the load test at three times the first tenant's peak;
- a measured region-recovery drill;
- region-deny and AI policies tested;
- clinic contracts that state the hosting country;
- no real patient data in development or test at any time.

Stage 14 addition: before production go-live, with records in 06:
- the tenant-isolation suite and the telemetry privacy test pass in CI and block release;
- `guard_check.py` and the SCP/IAM guard have been run in AWS (non-production account), with the output recorded, including the model families actually offered under `in.`; a real AI provider is not switched on before this;
- AWS Backup supports the RDS PostgreSQL 18 instance; Vault Lock applies to recovery points copied in from the backup account (or the design changes); Vault Lock compliance mode confirmed by the owner after a cooling-off test;
- one zone failover drill, one single-tenant restore drill (with the reminder re-arm step) and one Hyderabad region drill have been run, with measured RPO and RTO written into PADR-058 A; replicated copies confirmed to expire at 35 days;
- the load test at three times the first tenant's peak (Q-051 numbers) passes the PADR-059 B SLOs; the deploy test passes;
- SLOs, alerts, on-call rota and 8–9 runbooks exist; one runbook has been rehearsed;
- the lawyer's reply is signed, dated and filed (name, firm, date), and the written DHA approval or exception for the chosen hosting country exists (Q-050).

---

## Assessment Records (Stage 01)

### Domain Modeling — 3/4
What I Understand: Entity vs state test; Contact + Inquiry; Deal as priced proposal; optional links with invariants.
Misconceptions: Deal created only on acceptance (corrected); rejected optional links while requiring them (corrected).
Critical Gaps: None critical. Reuse existing primitives first (service catalogue).
Questions Passed: Q1, Q2 (partial). Recommended Review: Stage 03. Status: Learning.

### SaaS Architecture — 3/4
What I Understand: Tenant = data owner; isolation vs authorization; templates copied per tenant.
Critical Gaps: Cross-tenant access via owner-granted memberships; mapping to existing primitives.
Questions: Q5 (explained by mentor), Q5b passed with label errors. Recommended Review: Stage 02. Status: Learning.

### Integration Architecture — 3/4
What I Understand: Asymmetric ownership; fresh read before write; verify after write; no blind retry.
Critical Gaps: Use recorded vendor facts; full-record update risk; patient notification ownership.
Questions Passed: Q6. Recommended Review: Stage 07. Status: Learning.

### Dynamic Configuration — 3/4
What I Understand: Ordered placement checks; outcomes and metrics are core; adapter mappings platform-owned.
Misconceptions resolved: "On hold" as outcome; tenant-created permissions; "another tenant might not need it" as a test.
Critical Gaps: Reuse-first (check 1).
Questions: Q3 failed, Q4 partial, Q5b #3 passed, Q7 passed, Q8b partial. Recommended Review: Stage 04. Status: Needs Review.

### Product Architecture — 3/4
What I Understand: Small feature scope on a production-grade multi-tenant foundation; safety-critical items not cut.
Critical Gaps: Do not silently remove recorded items when rewriting scope.
Questions Passed: Q9 (partial). Recommended Review: Stage 16. Status: Learning.

---

## Assessment Records (Stage 02)

Questions: Q1 (RLS setups), Q2a (cross-tenant discovery), Q2b (wrong tenant_id on write), Q2c (BYPASSRLS worker role), Q3 (connection pooling), Q4 (request tenant resolution), Q5 (cache, files, logs, search), Q6 (outbound messaging connection), Q7 (provisioning), Q8 (noisy neighbours), Q9 (operator access), Q10 (hosting and residency), Q11 (single-tenant restore), Q12 (schema change on shared database), Q13 (database-per-tenant seam). At the learner's request, Q2 was split into Q2a–c and later questions were kept simpler, without dropping any topic; the full answer to Q1 was given by the mentor.

### Tenant Isolation — 3/4 (up from 2/4)
What I Understand: Non-owner application role; FORCE for owner-run work; BYPASSRLS never for application processes; default deny when no policy; policy doubles as write check; SET LOCAL per transaction and plain SET leaks through pooling; discovery vs processing; tenant from session plus membership; 404 for other tenants' records; boundary outside PostgreSQL.
Misconceptions: FORCE needed for a non-owner role (Q1, corrected); owner risk left vague (Q1, corrected).
Critical Gaps: None critical. Failure-mode depth: silent zero-row success under fail-closed (Q12).
Questions Passed: Q2a, Q2b, Q2c (choice), Q3, Q5, Q12, Q13. Partial: Q1.
Recommended Review: Stage 15 (final audit). Status: Needs Review until the CI isolation suite is specified in Stage 14/16.

### Multi-Tenancy — 3/4 (first assessment)
What I Understand: Minimal cross-tenant metadata for scheduling; provisioning from platform templates; quotas instead of hard limits; per-tenant restore; database-per-tenant as a seam; schema-per-tenant trade-offs.
Critical Gaps: Strongest case for rejected alternatives (Q13); per-tenant uniqueness.
Questions Passed: Q2a, Q7, Q8, Q11, Q13. Recommended Review: Stage 13. Status: Learning.

### SaaS Architecture — 3/4 (held, strong)
What I Understand: Session is the tenant authority; subdomain is a selector; operator never holds tenant credentials; tenant lifecycle.
Misconceptions: Subdomain is server-controlled (Q4, corrected: it is client-supplied).
Questions Passed: Q4, Q7, Q8, Q13. Recommended Review: Stage 05. Status: Learning.

### Security — 2/4 (held; residency dimension 3/4)
What I Understand: Patient data footprint includes backups, files, logs, search, workers, vendors; legal confirmation separate from architecture.
Critical Gaps: Disaster-recovery region must also be in the UAE; staff access from abroad; authentication and user controls untested (Stage 05).
Questions Passed: Q10. Recommended Review: Stage 05. Status: Needs Review. CRITICAL AREA.

### Authorization / RBAC — 3/4 (held, flag open)
What I Understand: No standing operator access; tenant-approved, time-limited, audited access; emergency override.
Misconceptions: Approval and expiry rules called "configuration" (Q9, corrected: core platform code).
Critical Gaps: Name the exact primitive (temporary Membership) when reusing.
Questions Passed: Q9. Recommended Review: Stage 05. Status: Learning; flag from Stage 01 stays open until Stage 05.

### Data Architecture — 3/4 (first assessment)
What I Understand: Expand/contract migrations; backfills per tenant under RLS; stable global IDs.
Critical Gaps: Backfill verification (silent success); overlap-window writes; unique constraints per tenant.
Questions Passed: Q12, Q13. Recommended Review: Stage 03. Status: Learning.

### Integration Architecture — 3/4 (held)
What I Understand: Tenant's own connection only; no fallback sender; needs_attention.
Critical Gaps: Per-connection health and pause; patient experience when a send fails; named alert owners.
Questions Passed: Q6. Recommended Review: Stage 07. Status: Learning.

### Scalability — 3/4 (held)
What I Understand: Quotas, fair queues, priority queues; throttle vs reject.
Critical Gaps: Database as the shared bottleneck (batching, statement limits, replica); business rules (consent) before capacity.
Questions Passed: Q8. Recommended Review: Stage 13. Status: Learning.

### Disaster Recovery — 3/4 · Reliability — 3/4 (held)
What I Understand: Maintenance mode, isolated restore, restore bypasses automations.
Critical Gaps: Related record set; restore marker as mechanism; pausing workers; rebuilding derived data; detection time.
Questions Passed: Q11. Recommended Review: Stage 14. Status: Learning.

### Caching — 3/4 (held)
What I Understand: Tenant and effective scope in cache keys.
Critical Gaps: Rollup version in keys; key helper that cannot omit the tenant.
Questions Passed: Q5. Recommended Review: Stage 10. Status: Learning.

---

## Assessment Records (Stage 03)

Questions: Q1 (vertical extension mechanisms), Q2 (booking status model and process state), Q3a (property agency mapping and one gap), Q3b (where the apartment lives: subject link), Q4 (household, shared phones, guardianship), Q5 (merge, anonymize, retention hold), Q6 (erasure vs restore; soft delete), Q7 (tenant lifecycle and offboarding), Q8 (related record sets), Q9 (Ledsak and Unite import), Q10 (relationship data for scopes — choice only; explained by the mentor at the learner's request), Q11 (how Reporting reads other modules), Q12 (group bookings and per-attendee attendance).

### Domain Modeling — 3/4 (held, Needs Review)
What I Understand: Entity vs extension placement; status dimensions; intent vs person; per-attendee attendance; shared vs exclusively owned records.
Misconceptions: Visit type as a dental extension (Q1, corrected: core booking type + service catalogue + workflow); household entity without computed behaviour (Q4, corrected: derived view); a lead is a Contact to merge (Q9, corrected: Contact + Inquiry).
Critical Gaps: None critical. Strongest-case construction; guardianship-type behaviour-driving facts.
Questions Passed: Q2, Q3a, Q8, Q12. Partial: Q1, Q3b, Q4. Recommended Review: Stage 04 (placement), Stage 05 (guardianship). Status: Needs Review.

### Data Architecture — 3/4 (held, Needs Review)
What I Understand: Merge, anonymize, retention hold; erasure ledger read from the live database; related record sets; no general soft delete; export format.
Misconceptions: Soft delete problems stated generically rather than against recorded rules (Q6, corrected); event-built rollups compatible with restores (Q11, corrected).
Critical Gaps: None critical. Failure-mode depth: re-import resurrection, stale external data after restore, derived data after silent event streams.
Questions Passed: Q5, Q6, Q8. Partial: Q9, Q11. Explained: Q10. Recommended Review: Stage 08 (events vs state), Stage 14 (restore drills). Status: Needs Review.

### Dynamic Configuration — 3/4 (held, Needs Review)
What I Understand: Custom field only for one tenant's non-computed need; tenant lists for generic concepts with varying values.
Misconceptions: Unmapped import fields become custom fields (Q9, corrected: placement checks, then import archive).
Critical Gaps: Reuse-first (check 1) and "same in every industry" (check 4) applied late. Stage 04 must test directly.
Recommended Review: Stage 04. Status: Needs Review.

### Multi-Tenancy — 3/4 (held)
What I Understand: Lifecycle states vs modes; suspension without holding data hostage; offboarding with a human gate.
Misconceptions: Platform retains restricted data after exit (Q7, corrected).
Questions Passed: Q7. Recommended Review: Stage 16. Status: Learning.

### Disaster Recovery — 3/4 (held, improving)
What I Understand: Erasure must survive restore; live ledger; incident-defined restore scope; re-fetch externally owned fields; append-only audit.
Questions Passed: Q6, Q8. Recommended Review: Stage 14. Status: Learning.

### Analytics — 3/4 · Events — 3/4 (held, Needs Review)
What I Understand: Modules own data; Reporting owns read models.
Misconceptions: Events as the sole reporting source despite the restore marker and rebuild requirements (Q11, corrected: read views as source, events as freshness signal).
Recommended Review: Stages 08, 10. Status: Needs Review.

### Authorization / RBAC — 3/4 (held, flag open)
What I Understand: Relationship scope needs data (chose the stored projection).
Critical Gaps: Reasoning for ownership, validity and lag not given (Q10 explained by mentor).
Recommended Review: Stage 05. Status: Learning; flag stays open.

---

## Assessment Records (Stage 04)

Questions: Q1 ("Referred by" placement), Q2 (preferred contact time: automation vs messaging rule), Q3 (P / T / T→P list classification), Q3b (carer relationship type — check question), Q4 (GIN vs ->>, typed index table, tenant_id in indexes), Q5 (renames and type changes), Q6 (field deletion lifecycle), Q7 (promotion of a common field to the health vertical), Q8 (custom-field read view; erasure of custom field values), Q8b (audit vs erasure — own words), Q9 (sensitive field visibility — own words), Q10 (tenant parameter that affects a metric — own words), Q11 (mapping ownership; unmapped answers), Q12 (own-words check on deletion and promotion). Research: R-007 (PostgreSQL JSONB indexing), R-008 (Salesforce multitenant pattern). Guardrails and quotas for custom fields were explained by the mentor, not tested.

### Dynamic Configuration — 3/4 (held, Needs Review)
What I Understand: Placement checks in order with the exact primitive named (Q1, Q3b); tenant configuration chooses values while the platform enforces invariants (Q2); mapping ownership follows the owner of the meaning (Q11); bounded, versioned parameters with stored decision versions (Q10).
Misconceptions: Cancellation reason as a tenant list (Q3, corrected: P because the platform computes from "rebooked"); relationship types as T→P (Q3, corrected: access-changing values are always P); T→P for booking type and Deal Party role (Q3, corrected: no platform computation, so T); preference enforced on every send (Q2, corrected: message categories).
Critical Gaps: None critical. Recorded-item checking (partly a tooling issue); lowering-direction and patient-side failures.
Questions Passed: Q1, Q3b, Q10, Q11. Partial: Q2, Q3. Recommended Review: Stage 09 (workflow conditions), Stage 15. Status: Needs Review.

### Custom Fields — 3/4 (held; first full test)
What I Understand: JSONB values with immutable field and option IDs; GIN serves containment, not ->> comparisons; typed index table for typed ranges at scale; lifecycle with archive and purge; promotion with system-of-record precedence; audit vs erasure designs.
Misconceptions: Typed index table as the v1 answer without a build decision (Q4, corrected: GIN containment equality in v1, index table on triggers); tenant_id leading an index "for isolation" (Q4, corrected: RLS isolates; the index serves the RLS predicate); renames always safe (Q5, corrected: rename vs retire); all type changes blocked (Q5, corrected: lossless conversions allowed).
Critical Gaps: None critical.
Questions Passed: Q4, Q5, Q8b, Q12. Not counted: Q6, Q7, Q8 (external tool). Recommended Review: Stage 13 (planner statistics, btree_gin), Stage 06 (API representation). Status: Learning.

### Authorization / RBAC — 3/4 (held, flag open)
What I Understand: Access-changing relationship types are platform-defined (Q3b); field visibility must reference a stable access rule (Q9).
Misconceptions: Permission created per custom field (Q9, corrected: choose from a platform/vertical-defined set) — recurrence of the Stage 00 tenant-defined-permission misconception in a new form.
Recommended Review: Stage 05 (must close the flag). Status: Learning; flag open. (Closed in Stage 05.)

### Security — 2/4 (held)
What I Understand: Hiding a field is not access control; API, export and audit paths.
Critical Gaps: Inference through filters, template rendering and caches; clinical data kept out of tenant free text (check 3).
Recommended Review: Stage 05. Status: Needs Review. CRITICAL AREA. (Raised to 3/4 in Stage 05.)

---

## Assessment Records (Stage 05)

Questions (middle mode, adopted during the stage): front-desk computer (shared accounts vs individual accounts with quick switching), Q1 authorization (role composition, per-field permission, self-grant), Q2 removing a user (web access, background export, other tenant), Q3 field visibility leaks (filter, small-count aggregate, shared cache), Q4 emergency access (containment, override, overseas engineer, notification), Q5 identity provider and keys (not counted — external tool; explained by the mentor), Q6 retention vs erasure (who decides, who sees, what stops). Defaults taken by the mentor and accepted by the owner (not tested): MFA for all staff, session limits, tenant switcher, scope on role assignment, encryption and secrets, Q-035, seams for guardian, representative, treating-doctor scopes and break-glass. Research: R-009 (NIST SP 800-63B-4), R-010 (identity providers and UAE residency).

### Authentication — 3/4 (up from 2/4)
What I Understand: Individual accounts over shared ones, with low-friction switching (front desk); authorization checked against the current Membership, not the login session; global identity vs per-tenant Membership (Q2); roles must not live in tokens (Q5 follow-up content correct, but not counted).
Misconceptions: None critical. Corrected: revocation stops at the next request, not "immediately"; emailed links need an authorization check at use.
Critical Gaps: None critical. Failure-mode depth: the window before the screen locks.
Questions Passed: front-desk question, Q2. Not counted: Q5. Recommended Review: Stage 15 (live re-check). Status: Learning.

### Security — 3/4 (up from 2/4, Needs Review)
What I Understand: Filters, aggregates and caches leak sensitive fields; cache keys need effective scope (Q3); contain incidents without data access first; emergency access minimal, time-limited, audited, tenant notified at invocation (Q4); data location and key control are separate decisions (Q5 content, not counted).
Misconceptions: The platform defines retention rules that tenants cannot override (Q6, corrected: the facility decides; the platform enforces the mechanism); two enforcement layers named instead of one (Q3, corrected).
Critical Gaps: Conditional answer on overseas access (Q4); recorded terms not used (emergency override vs break-glass, pause primitive, second vendor approver); legal answers outstanding (architecture-impacting).
Questions Passed: Q3, Q4. Partial: Q6. Recommended Review: Stage 15. Status: Needs Review.

### Authorization / RBAC — 3/4 (held, FLAG CLOSED)
What I Understand: Tenants compose roles from platform permissions and scope types; field visibility references an existing permission; nobody grants what they do not hold (Q1).
Misconceptions resolved: tenant-defined permissions, including per-field permissions (Stage 00, 01, 04) — not repeated in Q1.
Critical Gaps: None critical. Escalation routes beyond the direct self-grant; check 3 before choosing a permission (insurance notes).
Questions Passed: Q1. Recommended Review: Stage 15 (live own-words re-check). Status: Complete at critical level; Needs Review on escalation routes.

---

## Assessment Records (Stage 06)

Questions (deep mode, short own-words questions under the owner's 2026-10-07 instruction): Q1 contract shape (review a draft Booking response — not counted; explained), own-words check on group bookings (answered by the mentor at the learner's request — not counted), Q2 a website form retrying a create without an idempotency key, Q3 why a version check is needed when PATCH sends only changed fields, Q4 a partner polling by `updated_since` and a late-committing transaction, Q5 another tenant's ID vs a merged ID vs an erased ID. Mentor defaults recorded (not tested): error format and codes, versioning and deprecation, contract governance, webhook signing and rotation, service-client and third-party authentication, rate limits. Research: R-011.

### API Architecture — 3/4 (up from 2/4, Needs Review)
What I Understand: The client cannot tell a failed write from a lost response, so the retry must carry an identity the server can recognise (Q2); PATCH removes overwrites of other fields but not decisions made on a stale read, so a version check is still needed (Q3); a timestamp mark skips a transaction that commits after the reader moves on (Q4); cross-tenant IDs must look like unknown IDs, while merged and erased IDs get actionable answers so clients repair their copies (Q5).
Misconceptions: Retries create duplicate Contacts (Q2, corrected: inbound identity resolution attaches to the existing Contact; Inquiries multiply because they are never deduplicated); conversions inflate (Q2, corrected: volume inflates, conversion rate falls); the version check's example given as an invalid state (Q3, corrected: validation guards state; the version guards a valid but stale decision); vendor codes kept inside the integration boundary (Q1, corrected: CR-041 makes them visible, in `external_references`, never as the status).
Critical Gaps: None critical. Contract shape not yet shown in own words (multi-attendee collections, references by ID, each fact once, core names). Failure-mode depth: patient side and "nobody is alerted".
Questions Passed: Q3, Q4, Q5. Partial: Q2. Explained (not counted): Q1 and its check. Recommended Review: Stage 15 (own-words re-check of contract shape), Stage 07 (adapter-side idempotency against Unite). Status: Needs Review.

### Tenant Isolation — 3/4 (held, Needs Review)
What I Understand: 404 indistinguishable from unknown so that existence never leaks across tenants (Q5).
Recommended Review: Stage 15. Status: Needs Review (CI isolation suite still to specify, Stage 14/16).

### Events — 3/4 (held)
What I Understand: Commit order, not write time, decides what a reader can see (Q4).
Taught (not tested): the public change feed is a state contract written by every write including restores and migrations; business events stay internal (PADR-043).
Recommended Review: Stage 08. Status: Learning.

### Webhooks — not assessed
Designed by mentor default (Standard Webhooks signing, Ed25519 default, rotation overlap, thin payloads, feed as source of truth). Recommended Review: Stage 08 (delivery), Stage 15. Status: Not Started (tested). (Stage 07: consumer side assessed, see Stage 07 records.)

---

## Assessment Records (Stage 07)

Questions (deep mode, short own-words questions under the owner's 2026-10-07 instruction): Q1 an appointment missing from a successful Unite poll (causes; what the CRM does and must not do), Q2 why a blind resend of a full-replace update is wrong and what to do instead, Q3 cancel-and-recreate in Unite (linking the new appointment; what not to send the patient), Q4 tenant routing of a signed Meta lead webhook (no route; two routes), Q5 a WhatsApp confirmation template re-categorized as marketing for a patient without opt-in. All five answered in own words and counted. Mentor defaults recorded (not tested): polling windows and values, mass-absence threshold, rebook match values, grace hold, time-zone handling, Unite authentication and contract checks, Finance API reading, inbound pipeline details, hosted forms, WhatsApp provider criteria, local storage, template registry, connection and template health, erasure and number release at vendors. Research: R-013 (Meta lead ads and webhooks), R-014 (WhatsApp Cloud API local storage, templates, pricing).

### Integration Architecture — 3/4 (held; CRITICAL GAP CLOSED at critical level; Needs Review)
What I Understand: A poll is a snapshot; absence is unknown until confirmed and never a cancellation (Q1); with a full-replace update and no version check, a resend can overwrite a change made after the timeout, so the fresh read decides (Q2); externally created bookings are linked only on a strong match, otherwise staff decide, and the patient must not receive a duplicate or wrong confirmation (Q3); consent follows the category the channel actually applies (Q5).
Misconceptions / gaps corrected: reminders already scheduled for a missing appointment and a mass disappearance as a vendor fault (Q1); "retry if safe" replaced by the three-outcome rule (Q2); the cancellation message that can arrive before the rebooking is seen, and setting the cancelled attendee's reason to rebooked (Q3); the deadline before the appointment and the template-level blast radius (Q5).
Critical Gaps: None critical for the design. External: vendor answers (Q-015, unconfirmed whether sent), first tenant's WhatsApp number (Q-042), Meta access (Q-043).
Questions Passed: Q1, Q2, Q3, Q5. Recommended Review: Stage 15 (failure-mode specifics), Stage 16 (Unite proof on test data). Status: Needs Review.

### Webhooks — 3/4 (first assessed; consumer side)
What I Understand: A vendor signature proves the sender, not the tenant; the tenant must come from a platform-owned lookup on the external account ID; ambiguity is never resolved by guessing (Q4).
Gaps corrected: make two-tenant routing impossible at connect time (global unique constraint, proof of ownership); answer 200 and park instead of rejecting (vendor retries for 36 hours, then drops); dedupe by source ID; reconciliation sweep for lost webhooks.
Not assessed: provider side (outbound signing, rotation, delivery) — mentor default, Stage 08.
Questions Passed: Q4. Recommended Review: Stage 08. Status: Learning. (Stage 08: provider side tested, see Stage 08 records.)

### Tenant Isolation — 3/4 (held, Needs Review)
What I Understand: Inbound webhooks arrive without tenant context; one routing lookup decides, and processing then runs under the tenant's RLS (Q4).
Recommended Review: Stage 15. Status: Needs Review (CI isolation suite still to specify, Stage 14/16).

### Security — 3/4 (held, Needs Review)
What I Understand: Consent is a hard rule checked against the effective category; no downgrading to get a message through (Q5); verify signatures before acting on webhooks (Q4).
Recommended Review: Stage 15. Status: Needs Review (legal answers outstanding).

---

## Assessment Records (Stage 08)

Questions (fast mode, short own-words questions under the owner's 2026-10-07 instruction): Q1 a worker claims a Unite create, sends it and crashes before recording anything; after the lease expires a second worker claims the job — what must it do before sending, and why can the queue alone not protect this? Q2 one tenant's webhook receiver answers 200 only after 25 seconds, on workers shared by all tenants — what happens to other tenants' webhooks, and what rule prevents it? Both answered in own words and counted. Mentor defaults recorded (not tested): PostgreSQL work queue for all dispatcher-discovered work, claim with SKIP LOCKED, leases with fencing, ordering keys with a unique index, priority classes, per-tenant fairness and in-flight caps, worker pools, not-before and expiry, retries and dead-letter owners, pause behaviour per kind, commands vs business events vs feed entries, idempotent consumers by event ID, webhook timeout, per-endpoint limits, retry schedule, endpoint states, response-code handling, SSRF protection, async observability. Research: R-015 (PostgreSQL locking clause; Standard Webhooks delivery guidance).

### Queues — 3/4 (held)
What I Understand: The second worker must reconcile with Unite before any resend and resend only when the check proves the create did not happen; at-least-once delivery guarantees the job runs again, but the queue cannot know whether the outside effect already happened (Q1).
Gaps corrected: the worker must commit `submitting` before the external call, otherwise the next worker cannot tell a possible send from a fresh job; a single search cannot prove absence (PADR-047 waits two near-window polls); the patient confirmation is a separate at-least-once job with the same risk (record the attempt first, provider message ID as proof, at most one confirmation, CR-007).
Critical Gaps: None critical. Second patient-side effect (recurring pattern).
Questions Passed: Q1. Recommended Review: Stage 09 (timers and workflow steps are at-least-once too), Stage 15. Status: Learning.

### Webhooks — 3/4 (held; provider side first tested at 2.5; Needs Review)
What I Understand: A slow receiver must not consume capacity that other tenants depend on; in-flight work per tenant must be bounded (Q2).
Gaps corrected: the failure itself — shared workers held for 25 s each, head-of-line blocking that also delays booking confirmations if pools are shared (blast radius); the unit that fails is the endpoint, so the primary limit is per endpoint, with the tenant cap as a second layer; separate worker pools (bulkheads) make the transactional path immune; a slow receiver that answers 200 is never counted as failing unless a timeout (15 s, within the Standard Webhooks 15–30 s range) turns slowness into failure and latency is shown as a health signal.
Critical Gaps: None critical. Blast radius and detection of slow-but-successful dependencies (recurring pattern).
Questions Partly Passed: Q2. Recommended Review: Stage 13 (load isolation), Stage 15 (blast-radius re-check). Status: Needs Review.

### Reliability — 3/4 (held)
What I Understand: Decide with the condition the code checks, not "if safe" (Q1).
Gaps: slow-but-successful dependencies need their own detection (Q2).
Recommended Review: Stage 14. Status: Learning.

### Events — 3/4 (held)
Not tested in Stage 08. Taught: commands vs business events vs change-feed entries; restore, migration, import and parameter-change origins write feed entries only; consumers idempotent by event ID and order-independent through record versions (PADR-016 Stage 08 note).
Recommended Review: Stage 09 (triggers from business events), Stage 15. Status: Learning.

---

## Assessment Records (Stage 09)

Questions (fast mode, short own-words questions under the owner's 2026-10-07 instruction): Q1 a workflow "when a booking is created, wait until 24 hours before the appointment, then send a WhatsApp reminder"; the appointment moves in Unite from Tuesday 10:00 to Thursday 10:00 after the run started — what must happen when the Tuesday timer wakes, and what else must happen so the patient still gets a reminder? Q2 workflow 1 "when an Inquiry's stage changes to Contacted, create a follow-up task" and workflow 2 "when a follow-up task is created for an Inquiry, set its stage to Contacted", built by different admins — what happens, and which recorded rule stops it before it happens? Both answered in own words and counted. Mentor defaults recorded (not tested): the rest of PADR-051. Research: none needed.

### Workflow Automation — 3/4 (held; first test since the Stage 00 baseline; Needs Review)
What I Understand: A waking timer must re-read current state and must not send for a slot that no longer exists; the patient still needs a reminder for the new slot (Q1). Two workflows can feed each other, and a cycle is better blocked before it runs than handled while it runs (Q2).
Gaps corrected: the new slot's reminder needs a decided mechanism — the wait is anchored to the booking's start time and re-scheduled when it changes, and the guard recalculates instead of only exiting; "create a new run" has no trigger, because a reschedule is not a creation (Q1). The recorded PADR-009 rule (automation-caused changes do not re-trigger by default, plus a chain depth limit) stops the loop at the first automation write; a publish-time check is a useful extra layer but cannot see cycles decided by conditions or data, or loops through outside systems; in the scenario the second write is a no-op, which must emit no event; one loop runs per record, so its blast radius is the trigger's volume (Q2).
Critical Gaps: None critical. Recorded-rule recall; limits of a prevention mechanism.
Questions Passed: Q1. Partly Passed: Q2. Recommended Review: Stage 15 (loop-protection re-check), Stage 14 (controllable-clock tests). Status: Needs Review.

### Events — 3/4 (held)
What I Understand: Automation reactions start from business events (Q2 context).
Taught (not tested): no-op writes emit no business event and do not change the record version; triggers read current state and compare versions; restore, migration, import and parameter-change origins start no runs (PADR-051).
Recommended Review: Stage 15. Status: Learning.

### Reliability — 3/4 (held)
What I Understand: A late reminder for a moved appointment must not be sent (Q1).
Gaps: a reminder that is never scheduled for the new slot is a silent failure nobody counts — the same slow-but-successful pattern as Stage 08 Q2 (Q1).
Recommended Review: Stage 14. Status: Learning.

---

## Assessment Records (Stage 10)

Questions (fast mode, short own-words questions under the owner's 2026-10-07 instruction): Q1 an attendee is marked attended at 10:00:00; the recompute runs at 10:00:01 and reads the read view on a replica 4 seconds behind, succeeds and marks the rollup key fresh — what does the funnel show, would anything notice, and what rule must the recompute follow? Q2 the Finance adapter re-reads 90 days of invoices every night and upserts about 20,000 mostly unchanged rows per tenant; if every upsert sent a freshness signal, what happens and how far does it spread, and which recorded rule stops it first? Both answered in own words and counted. Owner decisions recorded: Q-033 (separate referral credit), Q-041 (commission report only), acceptance of all recommended decisions. Mentor defaults recorded (not tested): the rest of PADR-052. Research: R-016.

### Analytics — 3/4 (held; first test since Stage 04)
What I Understand: A successful recompute can still publish stale numbers if it reads a replica that has not caught up, and the rule is to compute only after the replica reaches the needed consistency point (Q1). Re-reading unchanged data must not produce freshness signals; the recorded no-op rule stops it before anything new is designed (Q2).
Gaps corrected: the stale count persists (the signal was used up) and no alert fires, because normal lag and a successful job look healthy — the concrete rule is `target_lsn` on the work item, a replay check, re-queue when behind, no automatic fallback to the primary, and "data as of" from the replica replay timestamp (Q1). The storm reaches the change feed, partners' webhooks, automations and the work table, not only analytics; coalescing (one pending recompute per key) covers genuine storms the no-op rule lets through; sync bookkeeping must live on the sync record so it cannot defeat the no-op check (Q2).
Critical Gaps: None critical. Blast radius; slow-but-successful failures; blind spots of a prevention rule.
Questions Passed: Q1, Q2. Recommended Review: Stage 13 (replica lag and recompute throughput), Stage 14 (delayed-replica and rebuild tests), Stage 15 (blind-spot re-check). Status: Learning.

### Reliability — 3/4 (held)
What I Understand: A job that succeeds is not proof that its output is correct (Q1).
Gaps: the false-fresh rollup would never be counted as a failure (recurring slow-but-successful pattern).
Recommended Review: Stage 14. Status: Learning.

### Events — 3/4 (held)
What I Understand: No-op writes emit no business event (PADR-051), so unchanged re-reads trigger nothing (Q2).
Gaps: every consumer of the same write (feed, webhooks, automations, work table) shares the blast radius (Q2).
Recommended Review: Stage 15. Status: Learning.

---

## Assessment Records (Stage 11)

Questions (fast mode, short own-words questions under the owner's 2026-10-07 instruction): Q1 a tenant admin made a health-classified free-text custom field "Medical notes" searchable; a receptionist without the health sensitive-data permission types "diabetes"; the results show only names and phone numbers — what still leaks, which recorded rule decides it, and what should search do? Q2 an erasure completes on Monday, an unrelated single-tenant restore runs on Tuesday, a receptionist types the patient's name on Wednesday — where can the name still be found or newly stored because of search, and which recorded rule handles each place? Both answered in own words and counted. Owner fact recorded: patient names are written in English letters (Q-014). Mentor defaults recorded (not tested): the rest of PADR-053. Research: R-017.

### Search — 3/4 (held; first test since the Stage 00 baseline)
What I Understand: Appearing in a result list discloses the field that matched, even when the field is hidden; field visibility must be enforced by the one central enforcement point for search as for every other path (Q1). Erasure must survive restores, and derived search data and caches must not bring a person back; query text must not be logged (Q2).
Gaps corrected: counts, snippets, ranking, autocomplete and caches leak in the same way; PADR-036's "filtering on a field counts as reading it" is the recorded line; a named-field filter gets `filter_not_permitted` while the free-text box silently searches readable tiers only; search text is stored split by visibility tier because a combined text cannot be split afterwards (Q1). The live erasure ledger read by restores, derived search data rebuilt from the live database and the no-query-strings-in-logs rule were already recorded; the real gaps were the erased person's name inside other people's records (erasure name sweep added) and search text in URLs (POST /v1/search added) (Q2).
Critical Gaps: None critical. Recorded-rule recall; neighbouring leak channels.
Questions Passed: Q1. Partly Passed: Q2. Recommended Review: Stage 12 (AI retrieval uses the same tiers and enforcement point), Stage 15 (recorded-rule recall re-check). Status: Learning.

### Security — 3/4 (held, Needs Review)
What I Understand: Inference through result membership (Q1); central log redaction (Q2).
Gaps: the error-versus-silence distinction for hidden matches (Q1); URLs as a leak path outside the logger (Q2).
Recommended Review: Stage 15. Status: Needs Review (legal answers outstanding).

### Disaster Recovery — 3/4 (held) · Data Architecture — 3/4 (held)
What I Understand: A restore must not undo an erasure; derived data can resurrect what was removed (Q2).
Gaps: the recorded mechanisms (live ledger skip on copy-back; derived data rebuilt, never restored) were not recalled and were declared as gaps.
Recommended Review: Stage 14 (restore drills with erased IDs and search rebuild), Stage 15. Status: Learning.

---

## Assessment Records (Stage 12)

Questions (fast mode, short own-words questions under the owner's 2026-10-07 instruction):
- Q1: a WhatsApp message from a number resolving to exactly one Contact claims to be the clinic manager and asks for tomorrow's appointment list with phone numbers, the cancellation of the sender's brother's appointment and the admin page link. What stops each part, and which protections must not depend on the model?
- Q2: a developer switches the AI gateway from the UAE in-region deployment to the vendor's Global mode because it is faster and cheaper. What went wrong, which recorded rule does it break, and what should have prevented it?
- Q2b (micro-check, own words, no tool): if the gateway fails closed at peak, what does the patient experience and who must find out?

Q1 and Q2 are provisional and not counted (authorship not confirmed); Q2b is counted. Owner decisions recorded: Q-046 = option B; AI launch scope = option C, recorded as bounded autonomy; AI usage as an allowance. Mentor defaults recorded (not tested): the rest of PADR-054. Research: R-018.

### AI Architecture — 3/4 (held; first test since the Stage 00 baseline; Needs Review)
What I Understand:
- Protection must come from what the system can do, not from what the model is told, and claims inside a message are not authority (Q1, not counted).
- A request that succeeds can still be a failure if the data was processed in the wrong place, and only prevention (allow-list, policy) catches it (Q2, not counted).
- A fail-closed gateway changes what the patient experiences and must alert clinic staff and platform on-call (Q2b, counted).

Gaps corrected:
- In the patient channel nobody is authenticated. The assistant actor is bound to the one resolved Contact and sees only that Contact's allow-listed fields.
- The refusal must not disclose anything.
- Replies are an output channel (link allow-list, no other people's identifiers).
- Injection hits are flagged and audited.
- PADR-024 is the recorded residency rule.
- Global mode cannot be monitored per request, so it must be made impossible (allow-list, cloud policy, daily contract check).
- A hand-off needs a holding message, a due time and a warning before the 24-hour window closes.

Critical Gaps: none for the design (gated). Understanding only partly tested in own words (one counted answer).
Questions Passed: Q2b. Provisional (not counted): Q1, Q2.
Recommended Review: Stage 15 live re-check (capability vs obedience; bound actor; output channel; refusal leak; residency allow-list).
Status: Needs Review.

---

## Assessment Records (Stage 13)

Questions (fast mode):
- Q1, region failure: why zone redundancy does not help, what must already exist in the recovery region, and why "recover in Europe" is unavailable. Explained by the mentor at the learner's request; not counted.
- Micro-check: the database encryption key held only in the lost region. Superseded, because the layout diagram showed the answer.
- Q2: reserved in-country AI capacity at about $8,450 a month against one clinic's revenue. Not answered.

Owner decisions recorded: PADR-054 accepted with amendments; cloud and hosting sequence (Azure UAE, then India with a risk acceptance, then build on AWS India with the production country deferred to a written legal answer); structure; team size; plan limits; suspension rule. Mentor defaults recorded (not tested): PADR-055 details, PADR-056. Research: R-019 to R-022.

### Infrastructure — 2/4 (held; not re-tested since the baseline)
What I Understand (from conversation, not counted): the frontend, API and workers are separate deployments; the database scales vertically first, with replicas later; patient data must stay in one country.
Misconceptions corrected: only the database must stay in-country; a large project needs microservices; multi-tenancy means a database per client.
Critical Gaps (Needs Review):
- region failure vs zone failure, and what must pre-exist in the recovery region (explained, not tested);
- load balancing and health checks (not assessed);
- fixed vs variable cost (Q2 unanswered).
Recommended Review: the start of Stage 14 (Q2) and the Stage 15 live re-check. Status: Needs Review.

### Security — 3/4 (held, Needs Review)
What I Understand: the legal answer must be in writing before production data moves (owner chose to defer the production country).
Misconceptions corrected: storage-only residency (processing counts); absence of enforcement as permission.
Recommended Review: Stage 15 (legal answers 1 and 9 against PADR-024 and PADR-055). Status: Needs Review.
