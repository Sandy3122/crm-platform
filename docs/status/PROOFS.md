# Proof results (claude/14 section 2)

Source of the pass criteria: `docs/knowledge/claude/14_CRM_LAUNCH_BUILD_PLAN.md` §2. Copy each new row to Project
Knowledge `claude/06b_CRM_ASSESSMENT_STAGE15-.md` ("Proof results") with `/sync-knowledge`.
Results: PASS (every criterion has a passing test), PARTIAL (some criteria proven, the rest listed), FAIL, NOT RUN.

## List (a) — local and CI on PostgreSQL 18

| # | Proof | Date | Result | Covered | Missing | Evidence |
|---|---|---|---|---|---|---|
| A1 | Tenant-isolation suite | 2026-10-16 | PARTIAL | Roles (catalog + runtime: no BYPASSRLS, no ownership, no TRUNCATE/ALTER/DELETE on audit, dispatcher claim columns only, provisioner cannot read); policies on every tenant table (ENABLE, FORCE, standard form), new table without them fails (14 schema mutations + 3 role mutations caught); plain SET banned (repo rules, 10 mutations); pool alternation of two tenants on one connection with an error and rollback midway; no-context returns nothing; cross-tenant write rejected; finished transaction refused; nested transaction refused | API: other tenant's ID → 404 byte-identical to unknown (needs the HTTP layer); coverage for routes, background items, webhooks, search, exports, rollups, feed, AI retrieval grows with each feature | `npx vitest run test/proofs/a1-tenant-isolation.test.ts` → 38 passed |
| A2 | Identity and revocation | — | NOT RUN | — | All (needs sessions, Keycloak in CI, HTTP pipeline) | — |
| A3 | Work queue | 2026-10-16 | PASS (platform level) | Crash after the external call → reclaimed item reconciles, one appointment, one confirmation; fencing (expired lease cannot record, its effects roll back); ordering keys (cancel + reschedule never together, FIFO, 4 pools); fairness (P0 ~20–40 ms and same-class ~0.7 s behind 10,000 items and 40 busy tenants; target < 30 s); bulkhead (slow kind times out in pool c, pool a sends < 500 ms); drop_after drops; retries and dead letters; pause by maintenance and suspension; registry declarations checked; pools claim only registered kinds | Product-level re-runs: Unite operations (M3), webhook endpoint marked failing after 15 s (M11, PADR-050) | `npx vitest run test/proofs/a3-work-queue.test.ts` → 12 passed; stable over 5 runs |
| A4 | Workflow on a controllable clock | — | NOT RUN | — | All | — |
| A5 | Change-feed late commit | 2026-10-21 | PASS (platform level) | Late commit delivered with no gap (T2's entry waits behind open T1, numbered 1,2 in order after T1 commits); 60 concurrent writers (every 7th rolled back) numbered once, 1..n, no gap or duplicate; restore- and migration-origin entries appear in the feed and never become business events; entries hold IDs, versions and codes only; expired cursor → `cursor_expired` and a read from the purge point continues at the next entry; sequencer runs while the tenant is in maintenance, through the work queue; outbox events and consumer items commit or roll back with the change, consumers run once. | The HTTP 410 mapping (S17-07). | S17-01, 2026-10-21, PostgreSQL 18: 7 of 7 tests; 5 consecutive green runs of the file and 5 of the full `npm run ci` (only the known dependency-audit gate red). Three causes, all in code or test set-up, no criterion weakened: (1) `recordChange` enqueued the sequencer with a dedupe key, and a unique-index conflict waits for the other transaction, so every writer of a tenant waited for the first uncommitted writer (T2 waited for T1, T1 waited for T2: the 10 s `25P03`). Writers now enqueue with no key and the sequencer coalesces ready duplicates before numbering. (2) and (3) `readFeed` selected `seq::text` and ordered by `seq`, which PostgreSQL resolves to the text output column: order 1,10,11,…,2. Now ordered by `c.seq`. This would have mis-ordered the feed for clients past entry 9. The test now waits for the watermark to drain (it is cluster-wide by design) instead of calling `sequence` a fixed number of times. | `test/proofs/a5-change-feed.test.ts`, `src/platform/feed/index.ts` |
| A6 | Reporting, primary-read mode | — | NOT RUN | — | All | — |
| A7 | Search | — | NOT RUN | — | All | — |
| A8 | Double-booking constraint | — | NOT RUN | — | All | — |
| A9 | Unite simulator scenarios | — | NOT RUN | — | All | — |
| A10 | Inbound pipeline | — | NOT RUN | — | All | — |
| A11 | Telemetry privacy test | — | NOT RUN | — | All (after the Observability check) | — |

Other gates run locally on 2026-10-16: catalog check OK; repo rules OK; boundaries (5 rules, each shown to catch a
deliberate violation); AI region guard offline tests (policy logic OK, self-test OK, SCP 1,485 characters).
GitHub Actions has not run yet (no repository, Q-054).

## List (b) — needs the AWS accounts

B1–B13: NOT RUN (no AWS accounts yet).
