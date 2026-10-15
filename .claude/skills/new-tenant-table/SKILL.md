---
name: new-tenant-table
description: Add a tenant-owned table the safe way — migration with RLS, grants, types, isolation test and catalog check.
disable-model-invocation: true
argument-hint: "<schema.table> <owning module> <purpose>"
arguments: [table, module, purpose]
---

Add the tenant table $table owned by module $module ($purpose).

1. Confirm the module owns this data (PADR-016) and that it is not a vertical attribute that belongs in a
   vertical extension (PADR-026) or a tenant custom field (PADR-004). Say which of the five layers it is.
2. In `migrations/current.sql`:
   ```sql
   create table <schema>.<table> (
     tenant_id uuid not null default platform.current_tenant_id() references platform.tenant (id),
     id uuid primary key default uuidv7(),
     ...,
     created_at timestamptz not null default now()
   );
   call platform.protect_tenant_table('<schema>.<table>');
   grant select, insert, update on <schema>.<table> to crm_app;   -- only what is needed
   ```
   Unique constraints include `tenant_id`. Classify each column (normal / sensitive / health) for the field
   catalogue (PADR-036). No personal data in defaults.
3. Add the table to `src/platform/db/schema.ts` (or the generated types).
4. Add isolation cases to `test/proofs/a1-tenant-isolation.test.ts` (or the module's proof): another tenant cannot
   read, update or insert; no-context returns nothing.
5. Run `npx graphile-migrate watch --once`, the catalog check, `npm test`, then ask `isolation-auditor` and
   `migration-reviewer` to review. Commit the migration only when all pass.
