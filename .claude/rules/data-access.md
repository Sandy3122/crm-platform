---
paths:
  - "src/**/*.ts"
---

# Data access and time (PADR-003, 019, 051, 068, 069)

- Run SQL only through `Database` from `src/platform/db`:
  - `withTenant(tenantId, fn)` for tenant data (the tenant comes from the session, token or work item — never from
    the record being requested);
  - `withPlatform(fn)` for platform tables only (tenant tables return nothing there);
  - `withDispatcher` and `withProvisioner` only inside `src/platform/work` and `src/platform/tenancy`.
- Do not import `pg` or `kysely` outside `src/platform/db` (re-exported: `sql`, `Insertable`, `Selectable`,
  `Updateable`). Do not open a transaction inside another (NestedTransactionError); pass the transaction instead.
  The one exception is `withProvisionerChecked` (PADR-103), allowed only in `src/platform/tenancy/billing.ts`.
- "Expected record not found" in a job is an error, not "nothing to do" (PADR-019).
- Business time comes from the injected `Clock` and is passed to SQL as a parameter (`${clock.now()}`), so tests run
  on `TestClock`. Database defaults (`created_at`) may use `now()`.
- IDs created in the application use `uuidv7()` from `src/platform/ids.ts`.
- Writes that matter to others record a change entry (`recordChange`) and, for origins that allow it, a business
  event (`EventBus.emit`) in the same transaction. Restore, migration, import and parameter_change never emit events.
- Read configuration only through `src/platform/config`.
