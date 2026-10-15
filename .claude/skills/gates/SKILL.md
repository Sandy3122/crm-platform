---
name: gates
description: Run every local release gate (lint, types, boundaries, repo rules, audit, migrations, catalog, tests and proofs, region guard, privacy scan) and summarise.
disable-model-invocation: true
---

Run `npm run ci` (PostgreSQL 18 must be running: `sh tools/local-postgres.sh` or `docker compose up -d`).

Report a table: gate, PASS/FAIL, time. For each failure: the first error lines and the most likely cause. Do not
fix anything unless asked; do not mark anything done. Remember that gitleaks, CodeQL and oasdiff run only in
GitHub Actions.
