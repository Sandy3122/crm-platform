// The Contact's search row (PADR-040, 053): derived data written in the SAME transaction as every change that can
// alter what search matches (name, Location, phone). The held flag always comes from the hold table (the truth), never
// from an earlier search row: a Contact held while it had no row (made before indexing, or restored) stays hidden.
// Erased and merged Contacts are never indexed. One row per tier (M8-06): normal always, sensitive and health only when
// the Contact has searchable content of that tier, so a viewer without the tier never matches, counts or ranks by it.
import type { Clock } from '../../platform/clock/index.ts';
import type { TenantTx } from '../../platform/db/index.ts';
import { catalogueId, type FieldDefinition, listFieldDefinitions } from '../../platform/fields/index.ts';
import type { Classification } from '../../platform/policy/index.ts';
import { heldAmong } from '../../platform/retention/index.ts';
import {
  deleteSearchRows,
  deleteSearchTier,
  protectedText,
  setHeld,
  writeSearchRow,
} from '../../platform/search/index.ts';

/** The phone a search row carries: the primary one first, then the oldest point. E.164. */
export async function primaryPhoneOf(tx: TenantTx, contactId: string): Promise<string | undefined> {
  const phone = await tx.db
    .selectFrom('contact.contact_point_link as l')
    .innerJoin('contact.contact_point as p', (j) =>
      j.onRef('p.id', '=', 'l.contact_point_id').onRef('p.tenant_id', '=', 'l.tenant_id'),
    )
    .select('p.value')
    .where('l.contact_id', '=', contactId)
    .where('p.kind', '=', 'phone')
    .orderBy('l.is_primary', 'desc')
    .orderBy('p.id')
    .executeTakeFirst();
  return phone?.value;
}

/**
 * The searchable custom-field content of one Contact, per tier (M8-06; PADR-036): only active text fields flagged
 * `searchable` (the default is on for normal text, off for sensitive and health; an admin may switch it). A field with
 * a visibility permission other than its tier's is never put in the free text (a word of it would find the record for a viewer who may
 * not read the field); it is reachable only through a named-field filter, which checks that permission (403).
 */
/** The permissions a field of each tier may use; a field with another permission stays out of the free text. */
const TIER_TEXT_PERMISSIONS: Record<Classification, (string | null)[]> = {
  normal: [null],
  sensitive: ['sensitive_data.view'],
  health: ['health_data.view', 'clinical_record.view'],
};

export function searchableContent(
  defs: FieldDefinition[],
  custom: Record<string, unknown>,
): Map<Classification, { text: string[]; fieldValues: Record<string, string> }> {
  const out = new Map<Classification, { text: string[]; fieldValues: Record<string, string> }>();
  for (const d of defs) {
    if (d.status !== 'active' || !d.searchable || d.type !== 'text') continue;
    const v = custom[d.id];
    if (typeof v !== 'string' || v.trim().length === 0) continue;
    const tier = out.get(d.classification) ?? { text: [], fieldValues: {} };
    tier.fieldValues[catalogueId(d)] = v;
    // a word of a sensitive or health field is stored under the field's permission (`protectedText`): the health
    // tier opens to two permissions, so only a viewer holding this field's permission matches it (review H1). A field
    // with a permission outside its tier's list stays out of the free text (named filter only).
    if (TIER_TEXT_PERMISSIONS[d.classification].includes(d.permission))
      tier.text.push(protectedText(d.permission, v));
    out.set(d.classification, tier);
  }
  return out;
}

const TIERS: Classification[] = ['normal', 'sensitive', 'health'];

/** Write (or remove) the Contact's search rows from the rows as they are now in this transaction. */
export async function indexContact(tx: TenantTx, clock: Clock, contactId: string): Promise<void> {
  const c = await tx.db
    .selectFrom('contact.contact')
    .select(['id', 'name', 'location_id', 'status', 'custom_values'])
    .where('id', '=', contactId)
    // FOR SHARE: a rebuild never writes back the row of a Contact an erasure or merge is changing at this moment
    .forShare()
    .executeTakeFirst();
  if (!c || c.status !== 'active') {
    await deleteSearchRows(tx, 'contact', contactId);
    return;
  }
  const phone = await primaryPhoneOf(tx, contactId);
  // External References staff may type (the Unite PIN): the plain value finds a person at any clinic, the scoped form
  // (`clinic:value`) finds the one at a clinic (PADR-015 Stage 11: the same PIN at two clinics is two people)
  const refs = await tx.db
    .selectFrom('contact.external_ref')
    .select(['scope', 'value'])
    .where('contact_id', '=', contactId)
    .execute();
  const externalRefs = [
    ...new Set(refs.flatMap((r) => (r.scope ? [r.value, `${r.scope}:${r.value}`] : [r.value]))),
  ];
  const content = searchableContent(
    await listFieldDefinitions(tx, 'contact'),
    (c.custom_values ?? {}) as Record<string, unknown>,
  );
  for (const tier of TIERS) {
    const own = content.get(tier);
    // the normal row always exists (name, phone, references); a higher tier only when it has searchable content.
    // Every row carries the name, so a holder of the tier can combine a name with a word of that tier.
    if (tier !== 'normal' && !own) {
      await deleteSearchTier(tx, 'contact', contactId, tier);
      continue;
    }
    await writeSearchRow(tx, clock, {
      entityType: 'contact',
      recordId: contactId,
      tier,
      nameKeys: [c.name],
      ...(own && own.text.length > 0 ? { text: own.text.join(' ') } : {}),
      ...(own ? { fieldValues: own.fieldValues } : {}),
      ...(tier === 'normal' && externalRefs.length > 0 ? { externalRefs } : {}),
      ...(tier === 'normal' && phone ? { phone } : {}),
      ...(c.location_id ? { locationIds: [c.location_id] } : {}),
    });
  }
  // search_entry.held mirrors platform.retention_hold; held rows are excluded from every result
  await setHeld(
    tx,
    clock,
    'contact',
    contactId,
    (await heldAmong(tx, 'contact', [contactId])).has(contactId),
  );
}
