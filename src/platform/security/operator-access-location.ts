// The tenant's optional "allowed operator access locations" list (M10-03, PADR-023). Stored in
// platform.tenant_operator_access_location, one row per label. An empty list means unrestricted (off by default), the
// same convention as the IP allow-list.
//
// What a "location" is: a SELF-DECLARED, UNVERIFIED label the operator types when asking for access (for example `ae`
// or `remote_apac`, through tools/ops/request-operator-access.ts --location). It is a policy label, NOT a network
// control: there is no operator sign-in path that could see a real source address, and a dishonest operator can type
// anything. Never treat a stored label as proof of where anyone was.
//
// Every write passes through `validateEntry`, so a malformed label never reaches the table and the caller gets field
// codes; the table's CHECK is the second net. Error messages carry field codes only, never the label itself.
import type { Clock } from '../clock/index.ts';
import type { Tx } from '../db/index.ts';
import type { FieldError } from './ip-allowlist.ts';

export interface OperatorAccessLocationEntry {
  /** a short lower-case code: `ae`, `remote_apac` */
  label: string;
}

/** The tenant's editable values: the whole list. */
export interface OperatorAccessLocationSettings {
  entries: OperatorAccessLocationEntry[];
}

/** One stored entry with its id and creation time (the settings screen's row). */
export interface OperatorAccessLocationRow extends OperatorAccessLocationEntry {
  id: string;
  created_at: Date;
}

export class OperatorAccessLocationValidationError extends Error {
  readonly errors: FieldError[];
  constructor(errors: FieldError[]) {
    super(`invalid operator access location list: ${errors.map((e) => `${e.field}:${e.code}`).join(', ')}`);
    this.errors = errors;
  }
}

export const MAX_ENTRIES = 20;
/** the same shape the table checks (and iam.operator_access_request.reason_code): never a name or free text */
export const LOCATION_LABEL = /^[a-z][a-z0-9_]{0,63}$/;

/** Whether a value has the label shape (a short lower-case code). */
export function isLocationLabel(value: unknown): value is string {
  return typeof value === 'string' && LOCATION_LABEL.test(value);
}

function checkEntry(input: unknown, field: string, errors: FieldError[]): OperatorAccessLocationEntry | null {
  const e = (
    typeof input === 'object' && input !== null ? input : {}
  ) as Partial<OperatorAccessLocationEntry>;
  if (!isLocationLabel(e.label)) {
    errors.push({ field: `${field}label`, code: 'invalid' });
    return null;
  }
  return { label: e.label };
}

/** One entry in its exact stored shape, or throws OperatorAccessLocationValidationError listing every problem. */
export function validateEntry(input: unknown): OperatorAccessLocationEntry {
  const errors: FieldError[] = [];
  const entry = checkEntry(input, '', errors);
  if (errors.length > 0 || !entry) throw new OperatorAccessLocationValidationError(errors);
  return entry;
}

/** The whole list in its exact stored shape, or throws OperatorAccessLocationValidationError listing every problem. */
export function validateSettings(input: unknown): OperatorAccessLocationSettings {
  const errors: FieldError[] = [];
  const s = (
    typeof input === 'object' && input !== null ? input : {}
  ) as Partial<OperatorAccessLocationSettings>;
  if (!Array.isArray(s.entries) || s.entries.length > MAX_ENTRIES) {
    throw new OperatorAccessLocationValidationError([{ field: 'entries', code: 'invalid' }]);
  }
  const entries: OperatorAccessLocationEntry[] = [];
  const seen = new Set<string>();
  for (const [i, raw] of s.entries.entries()) {
    const entry = checkEntry(raw, `entries[${i}].`, errors);
    if (!entry) continue;
    if (seen.has(entry.label)) errors.push({ field: `entries[${i}].label`, code: 'duplicate' });
    seen.add(entry.label);
    entries.push(entry);
  }
  if (errors.length > 0) throw new OperatorAccessLocationValidationError(errors);
  return { entries };
}

/**
 * Whether a self-declared label passes this list: an empty list allows anything (off), a non-empty list allows only an
 * exact listed label, and never an absent one.
 */
export function locationAllowedBy(
  entries: readonly Pick<OperatorAccessLocationEntry, 'label'>[],
  label: string | undefined | null,
): boolean {
  if (entries.length === 0) return true;
  return typeof label === 'string' && entries.some((e) => e.label === label);
}

/** The current tenant's list, in a stable order. Empty means unrestricted. */
export async function listOperatorAccessLocations(tx: Tx): Promise<OperatorAccessLocationEntry[]> {
  const rows = await tx
    .selectFrom('platform.tenant_operator_access_location')
    .select('label')
    .orderBy('label')
    .execute();
  return rows.map((r) => ({ label: r.label }));
}

/** The current tenant's entries with their ids, in the same stable order as `listOperatorAccessLocations`. */
export async function listOperatorAccessLocationRows(tx: Tx): Promise<OperatorAccessLocationRow[]> {
  const rows = await tx
    .selectFrom('platform.tenant_operator_access_location')
    .select(['id', 'label', 'created_at'])
    .orderBy('label')
    .execute();
  return rows.map((r) => ({ ...r, created_at: new Date(r.created_at) }));
}

/**
 * Stores one already validated entry (from `validateEntry`). Returns the stored row, or null when the same label is
 * already listed; the stored row is then left as it is.
 */
export async function insertOperatorAccessLocation(
  tx: Tx,
  entry: OperatorAccessLocationEntry,
  clock: Clock,
): Promise<OperatorAccessLocationRow | null> {
  const row = await tx
    .insertInto('platform.tenant_operator_access_location')
    .values({ label: entry.label, created_at: clock.now() })
    .onConflict((oc) => oc.columns(['tenant_id', 'label']).doNothing())
    .returning(['id', 'label', 'created_at'])
    .executeTakeFirst();
  return row ? { ...row, created_at: new Date(row.created_at) } : null;
}

/** Removes one entry of the current tenant. False when no such entry is visible (unknown, or another tenant's). */
export async function removeOperatorAccessLocation(tx: Tx, id: string): Promise<boolean> {
  const result = await tx
    .deleteFrom('platform.tenant_operator_access_location')
    .where('id', '=', id)
    .executeTakeFirst();
  return Number(result.numDeletedRows) > 0;
}
