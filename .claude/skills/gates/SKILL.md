---
name: gates
description: Run every local release gate (lint, types, boundaries, repo rules, audit, migrations, catalog, tests and proofs, privacy scan) and summarise.
disable-model-invocation: true
---

The full run that decides a merge is GitHub's, on the pull request (owner, 2026-12-24). This command is optional.

Run `npm run ci` (PostgreSQL 18 must be running: `sh tools/local-postgres.sh` or `docker compose up -d`).

Report a table: gate, PASS/FAIL, time. For each failure: the first error lines and the most likely cause. Do not
fix anything unless asked; do not mark anything done. Remember that gitleaks, CodeQL and oasdiff run only in
GitHub Actions.
