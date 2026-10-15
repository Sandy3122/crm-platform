---
paths:
  - "migrations/**"
  - "tools/db/**"
---

# Migrations (PADR-003, PADR-025, PADR-069)

- Write new SQL in `migrations/current.sql`; commit it with `npx graphile-migrate commit --message "..."` only
  after tests and the catalog check pass. Files in `migrations/committed/` are hash-protected and never edited.
- Expand/contract only: add first, backfill per tenant with verification, switch readers, remove later in a
  separate release. Never rename or drop a column that a running release still reads.
- Every new table with `tenant_id`: `tenant_id uuid not null default platform.current_tenant_id() references
  platform.tenant (id)`, then `call platform.protect_tenant_table('<schema>.<table>');`. Unique constraints include
  `tenant_id`. Grant only what `crm_app` needs; append-only tables get no UPDATE or DELETE.
- Never: disable RLS, remove FORCE, grant BYPASSRLS, create or alter roles, SECURITY DEFINER functions, tables in
  `public`, a policy other than the standard one without a recorded approval (then add it to the approved list in
  `tools/checks/db-catalog.ts`).
- Long operations: `--! no-transaction` for a single `create index concurrently`; batches for backfills.
- After every change: `npx graphile-migrate watch --once` then
  `CATALOG_DATABASE_URL=<superuser url to crm_dev> node tools/checks/db-catalog.ts`, then `npm test`.
- `current.sql` must be empty on main and on release tags (CI gate).
- Ask the `migration-reviewer` subagent to review before committing.
