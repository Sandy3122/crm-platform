// Relationships between Contacts (M1-06; PADR-028, 040). Types that change access (guardian_of,
// authorized_representative_of) are a fixed platform-defined set; spouse_of opens nothing.
//
// RULES (tested in test/contact-relationships.test.ts):
//  * A relationship opens access only while it is VERIFIED, not REVOKED, inside its validity window and, for
//    guardian_of, while the ward is UNDER the age of majority. The age of majority is read from the ward's
//    Location locale (the tenant's own setting, seeded from the country pack), never a literal; a ward with no
//    date of birth or no known age of majority gets no guardian (fail closed, PADR-028 risk).
//  * What it opens is limited by its scope: appointments, contact_details, health. The access is expressed as
//    ordinary Grants (`delegatedGrants`), so the one field catalogue and the one permission point decide what is
//    read; a limited representative cannot read a health field. It is worked out on every call, so a revoked
//    relationship stops access at the next request.
//  * Staff create and verify a relationship; nothing is granted before verification. Spouse and other adult
//    relationships grant nothing.
import type { Clock } from '../../platform/clock/index.ts';
import { sql, type TenantTx } from '../../platform/db/index.ts';
import { listFieldDefinitions } from '../../platform/fields/index.ts';
import { ProblemError } from '../../platform/http/problems.ts';
import { isUuid, uuidv7 } from '../../platform/ids.ts';
import { findPack, getLocationLocale } from '../../platform/locale/index.ts';
import { type FieldCatalogue, type Grant, Grants } from '../../platform/policy/index.ts';
import {
  type ContactCtx,
  type ContactRecord,
  getContact,
  logWrite,
  projectCustomValues,
} from './commands.ts';

export type RelationshipType = 'guardian_of' | 'authorized_representative_of' | 'spouse_of';
export type RelationshipScope = 'appointments' | 'contact_details' | 'health';
const SCOPES: RelationshipScope[] = ['appointments', 'contact_details', 'health'];

export interface RelationshipRecord {
  id: string;
  fromContactId: string;
  toContactId: string;
  type: RelationshipType;
  scope: RelationshipScope[];
  authorizationSource: string | null;
  authorizationRef: string | null;
  verifiedAt: Date | null;
  validFrom: Date | null;
  validUntil: Date | null;
  revokedAt: Date | null;
  revokeReason: string | null;
  createdBy: string | null;
  version: number;
}

export interface CreateRelationshipInput {
  /** the guardian, representative or spouse */
  fromContactId: string;
  /** the ward or the person represented */
  toContactId: string;
  type: RelationshipType;
  scope?: RelationshipScope[];
  /** a short code: "birth_certificate_sighted", "signed_form" */
  authorizationSource?: string;
  /** an id or code of the evidence, never text */
  authorizationRef?: string;
  validFrom?: Date;
  validUntil?: Date;
  createdBy?: string;
}

const bad = (field: string, code: string): never => {
  throw new ProblemError('bad_request', { errors: [{ field, code }] });
};

/** Whole years between a date of birth and a calendar day (both YYYY-MM-DD). */
export function ageOn(dateOfBirth: string, today: string): number {
  const [by, bm, bd] = dateOfBirth.split('-').map(Number) as [number, number, number];
  const [ty, tm, td] = today.split('-').map(Number) as [number, number, number];
  return ty - by - (tm < bm || (tm === bm && td < bd) ? 1 : 0);
}

/** The calendar day in an IANA time zone, from the platform clock. */
export function dayIn(clock: Clock, timeZone: string): string {
  return new Intl.DateTimeFormat('en-CA', {
    timeZone,
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
  }).format(clock.now());
}

/** A setting that is missing or not a sensible number means unknown, never "no limit" (fail closed). */
function validRules(majority: unknown, timeZone: unknown): { majority: number; timeZone: string } | null {
  if (typeof majority !== 'number' || !Number.isInteger(majority) || majority < 1 || majority > 30)
    return null;
  if (typeof timeZone !== 'string' || timeZone.length === 0) return null;
  return { majority, timeZone };
}

/** The age of majority and time zone of the ward's Location, or null when they cannot be known. */
async function wardRules(
  tx: TenantTx,
  locationId: string | null,
): Promise<{ majority: number; timeZone: string } | null> {
  if (!locationId) return null;
  const locale = await getLocationLocale(tx.db, locationId);
  if (locale) return validRules(locale.settings.ageOfMajority, locale.settings.timeZone);
  const loc = await tx.db
    .selectFrom('platform.location')
    .select(['country_code', 'time_zone'])
    .where('id', '=', locationId)
    .executeTakeFirst();
  const pack = loc ? findPack(loc.country_code) : undefined;
  return loc && pack ? validRules(pack.defaults.ageOfMajority, loc.time_zone) : null;
}

/**
 * Whether each Contact is under the age of majority of their own Location, on that Location's calendar day (M1-19).
 * `null` means unknown, never "adult": no date of birth, no Location, or no readable rules (fail closed, the same
 * rule the guardian check uses). One lookup per distinct Location, not per Contact.
 */
export async function minorStatus(
  tx: TenantTx,
  clock: Clock,
  contacts: { id: string; dateOfBirth: string | null; locationId: string | null }[],
): Promise<Map<string, boolean | null>> {
  const out = new Map<string, boolean | null>();
  const rulesByLocation = new Map<string, Awaited<ReturnType<typeof wardRules>>>();
  for (const c of contacts) {
    if (!c.dateOfBirth || !c.locationId) {
      out.set(c.id, null);
      continue;
    }
    if (!rulesByLocation.has(c.locationId))
      rulesByLocation.set(c.locationId, await wardRules(tx, c.locationId));
    const rules = rulesByLocation.get(c.locationId);
    out.set(c.id, rules ? ageOn(c.dateOfBirth, dayIn(clock, rules.timeZone)) < rules.majority : null);
  }
  return out;
}

interface Row {
  id: string;
  from_contact_id: string;
  to_contact_id: string;
  type: RelationshipType;
  scope: string[];
  authorization_source: string | null;
  authorization_ref: string | null;
  verified_at: Date | null;
  valid_from: Date | null;
  valid_until: Date | null;
  revoked_at: Date | null;
  revoke_reason: string | null;
  created_by: string | null;
  version: number;
}

const date = (d: Date | null) => (d === null ? null : new Date(d));
const toRecord = (r: Row): RelationshipRecord => ({
  id: r.id,
  fromContactId: r.from_contact_id,
  toContactId: r.to_contact_id,
  type: r.type,
  scope: r.scope as RelationshipScope[],
  authorizationSource: r.authorization_source,
  authorizationRef: r.authorization_ref,
  verifiedAt: date(r.verified_at),
  validFrom: date(r.valid_from),
  validUntil: date(r.valid_until),
  revokedAt: date(r.revoked_at),
  revokeReason: r.revoke_reason,
  createdBy: r.created_by,
  version: r.version,
});

export async function getRelationship(tx: TenantTx, id: string): Promise<RelationshipRecord | undefined> {
  if (!isUuid(id)) return undefined;
  const r = await tx.db
    .selectFrom('contact.relationship')
    .selectAll()
    .where('id', '=', id)
    .executeTakeFirst();
  return r ? toRecord(r as Row) : undefined;
}

export async function listRelationships(tx: TenantTx, contactId: string): Promise<RelationshipRecord[]> {
  if (!isUuid(contactId)) return [];
  const rows = await tx.db
    .selectFrom('contact.relationship')
    .selectAll()
    .where((eb) => eb.or([eb('from_contact_id', '=', contactId), eb('to_contact_id', '=', contactId)]))
    .orderBy('id')
    .execute();
  return rows.map((r) => toRecord(r as Row));
}

/** Creates an unverified relationship. A Contact of another tenant answers like an unknown one. */
export async function createRelationship(
  c: ContactCtx,
  i: CreateRelationshipInput,
): Promise<RelationshipRecord> {
  const scope = [...new Set(i.scope ?? [])];
  if (scope.some((s) => !SCOPES.includes(s))) bad('scope', 'invalid');
  if (i.type === 'spouse_of') {
    if (scope.length > 0) bad('scope', 'not_allowed');
  } else {
    if (scope.length === 0) bad('scope', 'required');
    if (!i.authorizationSource) bad('authorization_source', 'required');
  }
  if (i.authorizationSource && !/^[a-z][a-z0-9_.:-]{0,63}$/.test(i.authorizationSource))
    bad('authorization_source', 'invalid');
  if (i.authorizationRef && !/^[A-Za-z0-9_.:-]{1,64}$/.test(i.authorizationRef))
    bad('authorization_ref', 'invalid');
  if (i.createdBy !== undefined && !isUuid(i.createdBy)) bad('created_by', 'invalid');
  if (i.validFrom && i.validUntil && i.validUntil <= i.validFrom) bad('valid_until', 'invalid');
  if (i.fromContactId === i.toContactId) bad('to_contact_id', 'same_contact');
  const from = await getContact(c.tx, i.fromContactId);
  const to = await getContact(c.tx, i.toContactId);
  if (!from || !to) throw new ProblemError('not_found');
  if (from.status !== 'active' || to.status !== 'active') throw new ProblemError('not_found');
  if (i.type === 'guardian_of') {
    // the ward must be a minor today, by the ward's own Location rules; unknown means no guardian (fail closed)
    const rules = await wardRules(c.tx, to.locationId);
    if (!to.dateOfBirth || !rules) return bad('to_contact_id', 'ward_age_unknown');
    if (ageOn(to.dateOfBirth, dayIn(c.clock, rules.timeZone)) >= rules.majority)
      bad('to_contact_id', 'ward_is_adult');
  }
  const id = uuidv7();
  const now = c.clock.now();
  try {
    await c.tx.db
      .insertInto('contact.relationship')
      .values({
        id,
        from_contact_id: i.fromContactId,
        to_contact_id: i.toContactId,
        type: i.type,
        scope: sql`${scope}::text[]` as never,
        authorization_source: i.authorizationSource ?? null,
        authorization_ref: i.authorizationRef ?? null,
        valid_from: i.validFrom ?? null,
        valid_until: i.validUntil ?? null,
        created_by: i.createdBy ?? null,
        created_at: now,
        updated_at: now,
      })
      .execute();
  } catch (e) {
    if ((e as { code?: string }).code === '23505') return bad('type', 'already_exists');
    throw e;
  }
  await logWrite(c, `relationship.created`, 'relationship', id, 1, 'created');
  return (await getRelationship(c.tx, id)) as RelationshipRecord;
}

async function lockLive(c: ContactCtx, id: string): Promise<RelationshipRecord> {
  const r = isUuid(id)
    ? await c.tx.db
        .selectFrom('contact.relationship')
        .selectAll()
        .where('id', '=', id)
        .forUpdate()
        .executeTakeFirst()
    : undefined;
  if (!r) throw new ProblemError('not_found');
  return toRecord(r as Row);
}

/** Staff confirm they sighted the authorization. Nothing is granted before this. */
export async function verifyRelationship(
  c: ContactCtx,
  id: string,
  verifiedBy: string,
): Promise<RelationshipRecord> {
  if (!isUuid(verifiedBy)) bad('verified_by', 'invalid');
  // the verifier is the person acting, and not the person who recorded the relationship (two sets of eyes)
  if (c.actor.actorType === 'membership' && c.actor.actorId !== verifiedBy)
    bad('verified_by', 'not_the_actor');
  const cur = await lockLive(c, id);
  if (cur.revokedAt) bad('id', 'revoked');
  if (cur.createdBy !== null && cur.createdBy === verifiedBy) bad('verified_by', 'same_person');
  if (cur.type === 'spouse_of') bad('id', 'nothing_to_verify');
  if (cur.verifiedAt) return cur;
  await c.tx.db
    .updateTable('contact.relationship')
    .set({
      verified_at: c.clock.now(),
      verified_by: verifiedBy,
      version: cur.version + 1,
      updated_at: c.clock.now(),
    })
    .where('id', '=', id)
    .execute();
  await logWrite(c, 'relationship.verified', 'relationship', id, cur.version + 1, 'updated');
  return (await getRelationship(c.tx, id)) as RelationshipRecord;
}

/** Revokes for good (a new relationship is a new record). Access stops at the next request. */
export async function revokeRelationship(
  c: ContactCtx,
  id: string,
  input: { reason: string; revokedBy?: string },
): Promise<RelationshipRecord> {
  if (!/^[a-z][a-z0-9_.:-]{0,63}$/.test(input.reason)) bad('reason', 'invalid');
  if (input.revokedBy !== undefined && !isUuid(input.revokedBy)) bad('revoked_by', 'invalid');
  const cur = await lockLive(c, id);
  if (cur.revokedAt) return cur;
  await c.tx.db
    .updateTable('contact.relationship')
    .set({
      revoked_at: c.clock.now(),
      revoked_by: input.revokedBy ?? null,
      revoke_reason: input.reason,
      version: cur.version + 1,
      updated_at: c.clock.now(),
    })
    .where('id', '=', id)
    .execute();
  await logWrite(c, 'relationship.revoked', 'relationship', id, cur.version + 1, 'updated');
  return (await getRelationship(c.tx, id)) as RelationshipRecord;
}

export type AccessRefusal =
  | 'no_relationship'
  | 'not_verified'
  | 'revoked'
  | 'not_yet_valid'
  | 'expired'
  | 'ward_is_adult'
  | 'age_unknown'
  | 'ward_not_active';

export interface RelationshipAccess {
  allowed: boolean;
  /** the union of the scopes of every live relationship; empty when not allowed */
  scope: RelationshipScope[];
  /** why not, when several relationships fail: the one closest to granting */
  reason?: AccessRefusal;
}

const CLOSENESS: AccessRefusal[] = [
  'no_relationship',
  'ward_not_active',
  'revoked',
  'expired',
  'not_yet_valid',
  'age_unknown',
  'ward_is_adult',
  'not_verified',
];

/**
 * What `representativeContactId` may do for `wardContactId` right now. Worked out from the stored rows on every
 * call (nothing is cached), so a revocation, an expiry or a birthday takes effect at the next request.
 */
export async function relationshipAccess(
  tx: TenantTx,
  clock: Clock,
  q: { representativeContactId: string; wardContactId: string },
): Promise<RelationshipAccess> {
  const ward = await getContact(tx, q.wardContactId);
  const rep = await getContact(tx, q.representativeContactId);
  if (!ward || !rep || ward.status !== 'active' || rep.status !== 'active')
    return { allowed: false, scope: [], reason: ward && rep ? 'ward_not_active' : 'no_relationship' };
  const rows = (
    await tx.db
      .selectFrom('contact.relationship')
      .selectAll()
      .where('from_contact_id', '=', q.representativeContactId)
      .where('to_contact_id', '=', q.wardContactId)
      .where('type', '!=', 'spouse_of')
      .execute()
  ).map((r) => toRecord(r as Row));
  if (rows.length === 0) return { allowed: false, scope: [], reason: 'no_relationship' };
  const now = clock.now();
  const rules = await wardRules(tx, ward.locationId);
  const scope = new Set<RelationshipScope>();
  const refusals: AccessRefusal[] = [];
  for (const r of rows) {
    if (r.revokedAt) refusals.push('revoked');
    else if (!r.verifiedAt) refusals.push('not_verified');
    else if (r.validFrom && now < r.validFrom) refusals.push('not_yet_valid');
    else if (r.validUntil && now >= r.validUntil) refusals.push('expired');
    else if (r.type === 'guardian_of' && (!ward.dateOfBirth || !rules)) refusals.push('age_unknown');
    else if (
      r.type === 'guardian_of' &&
      ward.dateOfBirth &&
      rules &&
      ageOn(ward.dateOfBirth, dayIn(clock, rules.timeZone)) >= rules.majority
    )
      refusals.push('ward_is_adult');
    else for (const s of r.scope) scope.add(s);
  }
  if (scope.size > 0) return { allowed: true, scope: SCOPES.filter((s) => scope.has(s)) };
  const reason = refusals.sort((a, b) => CLOSENESS.indexOf(b) - CLOSENESS.indexOf(a))[0] ?? 'no_relationship';
  return { allowed: false, scope: [], reason };
}

const SCOPE_PERMISSION: Record<RelationshipScope, string> = {
  contact_details: 'contacts.view',
  health: 'health_data.view',
  appointments: 'appointments.act',
};

/**
 * What a representative may read about ONE ward. There is no way to get Grants out of this module: the access is
 * only usable through this function, which takes the ward's id itself, so it cannot be pointed at a list, a
 * search or another Contact. The name is shown whenever access is allowed; date of birth, language and Location
 * need `contact_details`; custom values go through the one field catalogue with the scope turned into ordinary
 * permissions (so a limited representative cannot read a health field).
 */
export async function readWardContact(
  tx: TenantTx,
  clock: Clock,
  q: { representativeContactId: string; wardContactId: string; catalogue: FieldCatalogue },
): Promise<{ access: RelationshipAccess; contact?: ContactRecord }> {
  const access = await relationshipAccess(tx, clock, q);
  if (!access.allowed) return { access };
  const ward = await getContact(tx, q.wardContactId);
  if (!ward) return { access: { allowed: false, scope: [], reason: 'ward_not_active' } };
  const grants = new Grants(
    access.scope.map((s) => ({
      permission: SCOPE_PERMISSION[s],
      scope: { type: 'tenant' } satisfies Grant['scope'],
    })),
  );
  const details = access.scope.includes('contact_details');
  const defs = await listFieldDefinitions(tx, 'contact');
  return {
    access,
    contact: {
      ...ward,
      dateOfBirth: details ? ward.dateOfBirth : null,
      preferredLanguage: details ? ward.preferredLanguage : null,
      locationId: details ? ward.locationId : null,
      customValues: projectCustomValues(defs, { grants, catalogue: q.catalogue }, ward.customValues),
    },
  };
}

/** Whether the live access includes a scope (for an appointment action by a representative). */
export const accessIncludes = (a: RelationshipAccess, s: RelationshipScope): boolean =>
  a.allowed && a.scope.includes(s);
