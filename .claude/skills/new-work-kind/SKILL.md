---
name: new-work-kind
description: Add a background work kind with every PADR-049 declaration, an idempotent handler and its tests.
disable-model-invocation: true
argument-hint: "<kind.name> <pool a|b|c|d|e> <what it does>"
arguments: [kind, pool, purpose]
---

Add work kind $kind in pool $pool: $purpose.

1. Declare every field of `WorkKind` (see `.claude/rules/work-queue.md`): priority P0–P3, ordering key (required
   when two items for one external record must never run together), expiry (`caller` when it has a natural
   deadline such as an appointment start; `never` only with a written reason), pause behaviour for maintenance and
   suspension (PADR-031), retry (non-retryable errors → `dead` at once), lease longer than timeout, dead-letter
   owner (clinic needs_attention, tenant admin, or platform operations).
2. Handler: read the item's record under its tenant (`ctx.details()`, `ctx.inTenant`); treat "record not found" as
   an error; make the effect idempotent (execution key or `consumeOnce`); for external calls commit `submitting`
   first and reconcile on a later attempt; record success with `ctx.completeIn(tx)` in the effect's transaction.
   User-started work re-checks the Membership before delivering.
3. Register it once where the module registers its kinds; enqueue only inside the business transaction.
4. Tests on real PostgreSQL: success, retry then dead, drop after expiry, pause behaviour, crash and reclaim if it
   calls anything external, and an isolation case.
5. Static checks and the touched test files; ask `isolation-auditor` to review.
