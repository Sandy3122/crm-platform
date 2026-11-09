// The schema versions this build works with (PADR-055 F as amended, PADR-025). Readiness is true when the
// database's version is inside the range. A rolling deploy runs old and new copies on one schema, so a
// build accepts any version from `min` (oldest it works with) upward: expand/contract keeps older builds
// working on newer schemas. `latest` is the newest committed migration this build knows; a test keeps it
// in step with migrations/committed. Raise `min` only when this build needs a migration to have run.
export const SUPPORTED_SCHEMA = { min: 25, latest: 25 } as const;

export function schemaInRange(version: number | null): boolean {
  return version !== null && version >= SUPPORTED_SCHEMA.min;
}
