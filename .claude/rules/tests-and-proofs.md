---
paths:
  - "test/**"
  - "tools/checks/**"
---

# Tests and proofs (PADR-057)

- Database tests run on real PostgreSQL 18 — never a mock or another database. Each test file uses
  `createTestDb()` (its own clone of the migrated template) and `makeTenant()`.
- Synthetic data only. Use invented names and reserved test domains (`.invalid`, `example.com`) and phone ranges;
  never copy anything from a real clinic.
- Proofs A1–A11 (`test/proofs/`) are release gates and stay as regression tests. Each proof file names its pass
  criteria from claude/14 §2(a). A proof is PASS only when every criterion has a passing test; record partial
  coverage honestly in `docs/status/PROOFS.md`.
- A check is trusted only after it has failed on purpose: every new rule in `tools/checks/` gets mutation cases
  (break the thing, expect the named failure). Role attributes are tested on throwaway roles, never by altering
  shared roles while other files run in parallel.
- Concurrency claims (ordering, fairness, fencing, late commit) need tests that actually run concurrently and are
  repeated to rule out luck.
- Changes to `tools/checks/**` weaken or strengthen release gates: they need the owner's approval.
