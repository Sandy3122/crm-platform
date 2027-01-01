// What a lead attempt made, noted on its inbox entry (M15-L1; PADR-106): the outcome, the lead it made or joined, whether the
// customer was new, and the field NAMES that arrived with where each went. Written by the processing paths in the transaction that
// made the lead; the new columns only once the database holds schema 109 (leadLogReady), so the rolling deploy works on 108.
// Never a value: a name that looks personal is counted, not kept.
import { sql, type TenantTx } from '../db/index.ts';
import type { MapTarget } from './form-map-store.ts';
import type { FieldTarget, FormAnswer, FormCheckbox, FormMap, UnmappedAnswer } from './form-mapping.ts';
import { looksPersonal } from './lead-source-names.ts';

const MAX_PLACEMENT = 200;
const MAX_NAME = 200;
const MAX_PLACEMENT_BYTES = 15_000;

// ---- the schema gate ------------------------------------------------------------------------------------------------------

let ready = false;
/** Whether the database holds schema 109 (the new inbox columns and inbound.intake_count). Asked once until it answers yes. */
export async function leadLogReady(tx: TenantTx): Promise<boolean> {
  if (ready) return true;
  const r = await sql<{ v: number | null }>`select platform.schema_version() as v`.execute(tx.db);
  ready = (r.rows[0]?.v ?? 0) >= 109;
  return ready;
}

// ---- what an attempt made (L1) --------------------------------------------------------------------------------------------

/** One field that arrived: its name and where it went (never a value). */
export interface PlacedField {
  readonly name: string;
  /** `contact.<field>`, `inquiry_field:<key>`, `location`, `consent`, `ignored`, or `not_placed:<reason>` */
  readonly placedAs: string;
}
export interface Placement {
  readonly fields: readonly PlacedField[];
  /** names left out because they look like a phone number or an e-mail address */
  readonly hidden: number;
}

export function placedAsOf(t: MapTarget | FieldTarget | undefined): string | null {
  if (t === undefined) return null;
  switch (t.kind) {
    case 'contact':
      return `contact.${t.field}`;
    case 'inquiry_field':
      return `inquiry_field:${t.fieldKey}`;
    case 'ignore':
      return 'ignored';
    case 'location':
      return 'location';
    default:
      return 'consent';
  }
}

/**
 * The names of what arrived and where each went, through the map that was used. A name that looks personal is counted, never
 * kept; at most 200 names of at most 200 characters.
 */
export function placementOf(
  map: FormMap,
  answers: readonly FormAnswer[],
  checkboxes: readonly FormCheckbox[],
  unmapped: readonly UnmappedAnswer[],
): Placement {
  const notPlaced = new Map<string, string>();
  for (const u of unmapped) if (!notPlaced.has(u.fieldKey)) notPlaced.set(u.fieldKey, u.reason);
  const fields: PlacedField[] = [];
  let hidden = 0;
  const seen = new Set<string>();
  const add = (name: string, placed: string | null) => {
    if (seen.has(name)) return;
    seen.add(name);
    if (looksPersonal(name)) {
      hidden += 1;
      return;
    }
    if (fields.length >= MAX_PLACEMENT || name.length > MAX_NAME) return;
    const why = notPlaced.get(name);
    fields.push({
      name,
      placedAs: why !== undefined ? `not_placed:${why}` : (placed ?? 'not_placed:no_mapping'),
    });
  };
  for (const a of answers)
    add(a.key, Object.hasOwn(map.fields, a.key) ? placedAsOf(map.fields[a.key]) : null);
  for (const c of checkboxes)
    add(c.key, Object.hasOwn(map.consents, c.key) ? placedAsOf(map.consents[c.key]) : null);
  return { fields, hidden };
}

const placementJson = (p: Placement | undefined): string | null => {
  if (p === undefined) return null;
  const items: unknown[] = p.fields.map((f) => ({ n: f.name, p: f.placedAs }));
  if (p.hidden > 0) items.push({ h: p.hidden });
  let text = JSON.stringify(items);
  while (Buffer.byteLength(text) > MAX_PLACEMENT_BYTES && items.length > 1) {
    items.splice(items.length - 2, 1);
    text = JSON.stringify(items);
  }
  return text;
};

export function readPlacement(raw: unknown): Placement | null {
  if (!Array.isArray(raw)) return null;
  const fields: PlacedField[] = [];
  let hidden = 0;
  for (const x of raw) {
    if (typeof x !== 'object' || x === null) continue;
    const o = x as Record<string, unknown>;
    if (typeof o.n === 'string' && typeof o.p === 'string') fields.push({ name: o.n, placedAs: o.p });
    else if (typeof o.h === 'number') hidden += o.h;
  }
  return { fields, hidden };
}

export type RecordedOutcome = 'created' | 'erased' | 'already_here' | 'linked';

/**
 * Notes on the entry what it made, in the caller's transaction (the one that made the lead). On schema 108 only `lead_outcome`
 * of the old list is written (`already_here` and `linked` are not known there, and the new columns do not exist).
 */
export async function recordLeadOutcome(
  tx: TenantTx,
  inboxId: string,
  made: {
    outcome: RecordedOutcome;
    inquiryId?: string | null;
    contactNew?: boolean | null;
    placement?: Placement;
  },
): Promise<void> {
  const full = await leadLogReady(tx);
  if (!full && (made.outcome === 'already_here' || made.outcome === 'linked')) return;
  const linked = made.outcome !== 'erased';
  await tx.db
    .updateTable('inbound.inbox')
    .set({
      lead_outcome: made.outcome,
      ...(full
        ? {
            inquiry_id: linked ? (made.inquiryId ?? null) : null,
            contact_new: linked ? (made.contactNew ?? null) : null,
            placement: placementJson(made.placement),
          }
        : {}),
    })
    .where('id', '=', inboxId)
    .execute();
}

// ---- erasure (M15-L5a) ----------------------------------------------------------------------------------------------------

/**
 * An erased person's leads are no longer named by the log: the entries that made or joined one of them lose the lead and the
 * "new customer" mark, in the erasure's transaction (the Inquiry module's erasure hook calls this). The outcome and the field NAMES
 * stay (they say nothing about the person); the kept body was already deleted when the lead was made. Returns how many entries.
 * Nothing on schema 108 (the columns do not exist there).
 */
export async function clearLeadLogLinks(tx: TenantTx, inquiryIds: readonly string[]): Promise<number> {
  if (inquiryIds.length === 0 || !(await leadLogReady(tx))) return 0;
  const r = await tx.db
    .updateTable('inbound.inbox')
    .set({ inquiry_id: null, contact_new: null })
    .where('inquiry_id', 'in', [...inquiryIds])
    // the log's partial index holds every row with a lead (a lead is noted only with an outcome)
    .where('lead_outcome', 'is not', null)
    .executeTakeFirst();
  return Number(r.numUpdatedRows ?? 0n);
}
