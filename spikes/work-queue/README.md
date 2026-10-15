# Spike: work-queue implementation (Stage 17, 2026-10-16)

Question (PADR-068): use a maintained PostgreSQL-backed job library that meets every PADR-049 rule, or build the platform's own dispatcher over the work table?

Environment: PostgreSQL 18.4 (libc `en_US.UTF-8`), Node.js 22.22, `pg` 8.23.1, `pg-boss` 12.38.0. Synthetic data only.

Run: `PGHOST=/tmp PGPORT=54318 node own-dispatcher.mjs` and `node pgboss-probe.mjs` (databases `spike_wq`, `spike_pgboss`).

## Candidates

- **Graphile Worker 0.18** — excluded from the run on documentation: a job held by a crashed worker stays locked for at least 4 hours and there is no lease renewal (https://worker.graphile.org/docs/error-handling). PADR-049 needs short leases (pool (a) oldest item < 30 s).
- **pg-boss 12.38** — probed (`pgboss-probe.mjs`).
- **Own dispatcher** — prototyped (`own-schema.sql`, `own-dispatcher.mjs`).

## Results

| Property (PADR-049 / 003 / 019) | Own dispatcher | pg-boss 12.38 |
|---|---|---|
| Work rows tenant-scoped under RLS; dispatcher sees IDs and claim columns only; completion under the app role in the tenant transaction | PASS (T5) | FAIL (P1): no tenant column, no RLS; one runtime role reads and settles every tenant's jobs; completion is on pg-boss's own connection |
| Fairness: a new tenant's item behind 10,000 of tenant A and 100 other tenants with backlog | PASS (T1): served in ~0.27 s | FAIL (P2): not served within 5 s — `groupConcurrency` caps in-flight work but the order stays FIFO across groups |
| Fairness, two tenants only (control) | — | ~1.0 s (P2b, polling 0.5 s): caps alone are enough when free workers exist |
| Ordering key: one at a time, FIFO per key, 8 concurrent dispatchers | PASS (T2): 0 overlaps, 250/250 in order | Partly: `key_strict_fifo` per queue only (one key cannot span queues/kinds) |
| Fencing: an expired attempt cannot record over the next | PASS (T3) | PASS (P3): settle by `{id, retryCount}` |
| Pause one tenant, except kinds that run while paused | PASS (T4) | Partly (P4): `ignoreGroups` skips a tenant; "runs while paused" would need one queue per kind |
| Enqueue in the business change's transaction | PASS (by construction) | PASS (P5): `db` adapter; rollback leaves nothing |
| Claim cost with backlog (101 tenants, 10,000+ due) | ~16 ms per round | ~10 ms per fetch |

## Findings that change how the dispatcher is written

1. **Lock re-check must repeat the full eligibility rule.** Under READ COMMITTED, `FOR UPDATE` re-evaluates the WHERE clause on the newest row version. The first prototype re-checked only `state in ('ready','claimed')`, so a second dispatcher re-claimed live claims (T2 failed with 44 overlaps). Fixed: `(ready and due) or (claimed and lease expired)`.
2. **Fair order is "least recently served tenant first" inside each priority class**, not item age. Ordering by age starved a new tenant behind every older tenant's head (T1 failed). Fixed with `max(claimed_at)` per tenant and pool.
3. **Ordering keys are strict FIFO per key**: only the oldest ready item of a key is eligible, and only when no item of that key is claimed. The partial unique index stays as the guarantee; a rare unique violation between two dispatchers retries the round.
4. **Standard policy form**: `tenant_id = nullif(current_setting('app.tenant_id', true), '')::uuid`. On a reused pooled connection the setting reverts to `''`, so the plain form raises a uuid syntax error; this form returns no rows for reads and fails writes on the NOT NULL tenant column. Both fail closed; this one matches proof A1 ("no tenant context returns nothing").

## Decision

Build the platform's own dispatcher (recorded as PADR-069 in `claude/05f_CRM_DECISIONS_STAGE17-.md`). pg-boss is a strong library and passed fencing, pause-by-group and transactional enqueue, but its single-role, cross-tenant job table conflicts with PADR-003/PADR-019 by construction, and its fairness is caps over FIFO. Borrowed ideas: heartbeat-renewed leases for long jobs, LISTEN/NOTIFY as a wake-up hint, a test clock.

These scripts are kept as the record. The product dispatcher and its tests (proof A3) live under `src/platform/work`.
