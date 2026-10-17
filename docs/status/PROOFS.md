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
| A5 | Change-feed late commit | 2026-10-17 | **FAIL** (first run) | First run (`npm run ci`, PostgreSQL 18.4): 4 of 7 tests pass (restore/migration origins never become business events; no personal data in entries; sequencer runs while paused; outbox commit/rollback and consumers once). 3 fail: (1) late commit — the test stops at ~10 s when PostgreSQL ends the slow transaction (`25P03` idle-in-transaction timeout; the pool sets 10 s in `src/platform/db/index.ts`), so the waiting logic or the timeout in the test is wrong; (2) concurrent writers — 51 entries, but the numbering differs from what the test expects; (3) cursor expiry — `purged_through_seq` is 10 where 4 is expected. After the failures the clean-up hook timed out (120 s) because connections were left open. | S17-01: find the cause in the code or the test (never weaken a criterion), then five green runs in a row | `test/proofs/a5-change-feed.test.ts` |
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
