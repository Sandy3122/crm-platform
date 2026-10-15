---
paths:
  - "src/platform/work/**"
  - "src/**/*kind*.ts"
  - "src/**/work-kinds/**"
---

# Work queue (PADR-049, spike `spikes/work-queue/README.md`)

- A new work kind declares every field of `WorkKind` (pool, priority, ordering key, expiry, pause behaviour,
  retry, lease > timeout, dead-letter owner) and is registered once. Pools: (a) external writes and transactional
  messaging, (b) polling, inbox, sequencer, delivery status, workflow timers, (c) outbound webhooks, (d) bulk,
  imports, exports, reporting recomputes, (e) AI inference (off until AI is switched on).
- Enqueue inside the business transaction with `enqueue(tx, ...)`. Work items hold IDs only, never message text,
  personal data or credentials.
- External effects: commit `submitting` before the call; use the vendor's ID as proof; on a later attempt reconcile
  before resending (PADR-005, 047). Record success with `ctx.completeIn(tx)` in the same transaction as the effect.
- User-started work re-checks the Membership before delivering (PADR-039).
- Claim-rule invariants (do not weaken without a recorded decision and new concurrency tests): only registered
  kinds of the pool; priority class, then least recently served tenant, then age; per-tenant round and in-flight
  caps; ordering key strict FIFO with one claimed per key (unique index); tenant state and mode honoured; the lock
  step repeats the full eligibility rule; expired leases reclaimed with attempt + 1.
- Any change to the claim SQL re-runs `test/proofs/a3-work-queue.test.ts` at least five times.
