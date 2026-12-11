// The schema versions this build works with (PADR-055 F as amended, PADR-025). Readiness is true when the
// database's version is inside the range. A rolling deploy runs old and new copies on one schema, so a
// build accepts any version from `min` (oldest it works with) upward: expand/contract keeps older builds
// working on newer schemas. `latest` is the newest committed migration this build knows; a test keeps it
// in step with migrations/committed. Raise `min` only when this build needs a migration to have run.
// M6-04b reads platform.rv_contact_visit (schema 48); M7-15 reads platform.rv_field_value (schema 49).
// M9-08: the IP allow-list gate reads platform.tenant_ip_allowlist on every authenticated request (schema 50),
// so this build no longer works on schema 49.
// Pre-M9 hotfix: the worker writes the new erased_patient attention kind, which an older schema's CHECK
// constraint refuses (23514) — so this build needs the wider CHECK from schema 51.
// M9-10: `latest` moves to 52 because the deal.product migration is now the newest migration, not because
// anything reads the table yet (M9-11 adds the routes). `min` stays 51: a build on schema 51 still works.
// M9-11: `latest` moves to 53 (deal.product.version/updated_at, deal.deal.product_id, update grants). `min` stays 51:
// the new columns are additive, and only the new product routes and the Deal's product_id read them.
export const SUPPORTED_SCHEMA = { min: 51, latest: 53 } as const;

export function schemaInRange(version: number | null): boolean {
  return version !== null && version >= SUPPORTED_SCHEMA.min;
}
