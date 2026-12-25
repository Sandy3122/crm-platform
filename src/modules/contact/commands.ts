// Contact commands. Each runs inside the caller's tenant transaction and writes, in that same transaction, the
// record, a change-feed entry (IDs and versions only) and an audit row (IDs and codes only). No name, phone or
// e-mail ever goes to the feed, the audit data or an error.
//
// Rules stated here (and tested in test/contact.test.ts):
//  * A phone is read in the Contact's Location country (or the country the caller passes) and stored as E.164; an
//    invalid number is refused. An e-mail is stored trimmed and lower case.
//  * One contact point row per value per tenant. "Shared" means more than one active Contact is linked to it; it
//    is worked out from the links, never stored.
//  * CONSENT IS PER CONTACT POINT, CHANNEL AND PURPOSE, and every Contact on a point counts on its own. For each
//    Contact that uses the point, the newest record decides (a record with no Contact, such as a STOP reply from
//    the number, is one more voice). The point is blocked for marketing while ANY of them is an opt-out: a family
//    phone must not receive what one member refused, and a different member's opt-in cannot cancel it - only the
//    same Contact's later opt-in (or a later number-level opt-in over a number-level opt-out) clears it. The point
//    is open only when nobody has opted out and someone has opted in. Every record is kept (append-only). On equal
//    times an opt-out wins. Marketing needs an effective opt-in; transactional messages are not blocked by this
//    table. A merged or erased Contact gets no marketing. (Fills the gap left open at PADR-035; recorded as an
//    owner-confirm item in TASKS-M1.)
import { type AuditInput, audit } from '../../platform/audit/index.ts';
import type { Clock } from '../../platform/clock/index.ts';
import { sql, type TenantTx } from '../../platform/db/index.ts';
import type { FeedOrigin } from '../../platform/db/schema.ts';
import { type EventBus, isEventOrigin } from '../../platform/events/index.ts';
import { recordChange } from '../../platform/feed/index.ts';
import {
  applyFieldValues,
  catalogueId,
  changedCustomFields,
  type FieldDefinition,
  listFieldDefinitions,
} from '../../platform/fields/index.ts';
import { ProblemError } from '../../platform/http/problems.ts';
import { isUuid, uuidv7 } from '../../platform/ids.ts';
import { formatPhone, normalizePhone } from '../../platform/locale/index.ts';
import type { FieldCatalogue, Grants } from '../../platform/policy/index.ts';
import { treatedContactIds } from '../../platform/relationship/index.ts';
import { activeHold, ledgerEntry, notHeld } from '../../platform/retention/index.ts';
import type { WorkRegistry } from '../../platform/work/index.ts';
import { appendAdSharing } from './ad-sharing-store.ts';
import { indexContact } from './search-index.ts';
import { carriesNotTag, carriesTag } from './tag-filter.ts';

/** Who is acting (the audit row's actor and correlation id). */
export type Actor = Pick<AuditInput, 'actorType' | 'actorId' | 'correlationId'>;

export interface ContactCtx {
  tx: TenantTx;
  clock: Clock;
  registry: WorkRegistry;
  /** who is acting; the correlation id ties the feed entry and the audit row together */
  actor: Actor;
  /** the change-feed origin; `import`, `restore` and the like never publish an event */
  origin: FeedOrigin;
  /**
   * Where a Contact command publishes the business event a workflow trigger can start from (M6-22; PADR-051 `05d`
   * 81-83), the same shape the booking commands use. Optional, so a caller that feeds no automation stays as it is;
   * an origin that never emits (`import`, `restore`, `migration`, `parameter_change`) writes the feed entry only.
   */
  events?: {
    bus: EventBus /** set only by automation actions: the run's chain depth */;
    chainDepth?: number;
  };
}

export interface ContactRecord {
  id: string;
  name: string;
  dateOfBirth: string | null;
  preferredLanguage: string | null;
  locationId: string | null;
  customValues: Record<string, unknown>;
  status: 'active' | 'merged' | 'erased';
  mergedInto: string | null;
  version: number;
}

export interface ContactPointView {
  id: string;
  kind: 'phone' | 'email';
  /** E.164 for a phone, lower case for an e-mail */
  value: string;
  /** a phone in the form people write it in the display country; the value itself for an e-mail */
  display: string;
  isPrimary: boolean;
  /**
   * More than one active Contact uses this point (derived), counted over the whole clinic: for the platform's own rules,
   * never for an answer to a caller. Answers use `pointsSharedInSight` (reach.ts), which counts only what the caller may see.
   */
  sharedInClinic: boolean;
}

/** A point as the page reads give it: without `shared`, which depends on who asks. */
export type ContactPointRow = Omit<ContactPointView, 'sharedInClinic'>;

export interface CustomFieldWrite {
  /** definition id -> value; null clears */
  changes: Record<string, unknown>;
  grants: Grants;
  catalogue: FieldCatalogue;
}

export interface CreateContactInput {
  name: string;
  dateOfBirth?: string;
  preferredLanguage?: string;
  locationId?: string;
  custom?: CustomFieldWrite;
}

export interface UpdateContactInput {
  name?: string;
  dateOfBirth?: string | null;
  preferredLanguage?: string | null;
  locationId?: string | null;
  custom?: CustomFieldWrite;
  /** refuse the change when the stored version is different (a lost update) */
  expectedVersion?: number;
}

/** The stored version is not the one the caller read (a lost update); `current` is the stored version. */
export class StaleVersion extends Error {
  readonly current: number;
  constructor(current: number) {
    super('stale_version');
    this.current = current;
  }
}

const bad = (field: string, code: string): never => {
  throw new ProblemError('bad_request', { errors: [{ field, code }] });
};

interface Row {
  id: string;
  name: string;
  date_of_birth: string | Date | null;
  preferred_language: string | null;
  location_id: string | null;
  custom_values: unknown;
  status: 'active' | 'merged' | 'erased';
  merged_into: string | null;
  version: number;
}

/** A PostgreSQL `date` arrives as a Date at LOCAL midnight, so its local parts (not UTC) are the stored day. */
const dateText = (d: string | Date | null): string | null => {
  if (d === null || typeof d === 'string') return d;
  const mm = String(d.getMonth() + 1).padStart(2, '0');
  const dd = String(d.getDate()).padStart(2, '0');
  return `${d.getFullYear()}-${mm}-${dd}`;
};

const toRecord = (r: Row): ContactRecord => ({
  id: r.id,
  name: r.name,
  dateOfBirth: dateText(r.date_of_birth),
  preferredLanguage: r.preferred_language,
  locationId: r.location_id,
  customValues: r.custom_values as Record<string, unknown>,
  status: r.status,
  mergedInto: r.merged_into,
  version: r.version,
});

const DATE = /^\d{4}-\d{2}-\d{2}$/;

function checkFields(i: {
  name?: string;
  dateOfBirth?: string | null;
  preferredLanguage?: string | null;
}): void {
  if (i.name !== undefined && (i.name.trim().length < 1 || i.name.length > 200)) bad('name', 'invalid');
  if (i.dateOfBirth) {
    const d = new Date(`${i.dateOfBirth}T00:00:00Z`);
    if (
      !DATE.test(i.dateOfBirth) ||
      Number.isNaN(d.getTime()) ||
      d.toISOString().slice(0, 10) !== i.dateOfBirth
    )
      bad('date_of_birth', 'invalid');
  }
  if (i.preferredLanguage && !/^[a-z]{2,3}(-[A-Za-z0-9]{2,8})*$/.test(i.preferredLanguage))
    bad('preferred_language', 'invalid');
}

async function assertLocation(tx: TenantTx, locationId: string | null | undefined): Promise<void> {
  if (!locationId) return;
  const ok = isUuid(locationId)
    ? await tx.db.selectFrom('platform.location').select('id').where('id', '=', locationId).executeTakeFirst()
    : undefined;
  // another tenant's Location and an unknown one are refused the same way
  if (!ok) bad('location_id', 'unknown');
}

export async function logWrite(
  c: ContactCtx,
  action: string,
  entityType: 'contact' | 'consent' | 'relationship',
  entityId: string,
  version: number,
  op: 'created' | 'updated',
): Promise<void> {
  await recordChange(c.tx, c.registry, c.clock, {
    entityType,
    entityId,
    entityVersion: version,
    op,
    origin: c.origin,
    correlationId: c.actor.correlationId,
  });
  await audit(c.tx, { ...c.actor, action, entityType, entityId, data: { version } });
}

/** Another tenant's id and an unknown id answer the same (RLS hides the other tenant's row). */
export async function getContact(tx: TenantTx, id: string): Promise<ContactRecord | undefined> {
  if (!isUuid(id)) return undefined;
  const r = await tx.db.selectFrom('contact.contact').selectAll().where('id', '=', id).executeTakeFirst();
  return r ? toRecord(r as Row) : undefined;
}

/** Several Contacts by id in one statement (any status; RLS hides another tenant's). Malformed ids are skipped. */
export async function getContacts(tx: TenantTx, ids: string[]): Promise<ContactRecord[]> {
  const wanted = ids.filter(isUuid);
  if (wanted.length === 0) return [];
  const rows = await tx.db.selectFrom('contact.contact').selectAll().where('id', 'in', wanted).execute();
  return rows.map((r) => toRecord(r as Row));
}

async function lockActive(tx: TenantTx, id: string): Promise<ContactRecord> {
  const r = isUuid(id)
    ? await tx.db
        .selectFrom('contact.contact')
        .selectAll()
        .where('id', '=', id)
        .forUpdate()
        .executeTakeFirst()
    : undefined;
  // a merged or erased Contact accepts no change here; the API maps it to 409 or 410 (M1-05)
  if (!r || r.status !== 'active') throw new ProblemError('not_found');
  return toRecord(r as Row);
}

/**
 * 410 while the live erasure ledger keeps the id (the erasure lag), then the id answers like an unknown one (PADR-029).
 * One answer for every route that meets an erased Contact, so no route keeps saying "this was a real person".
 */
export async function erasedProblem(tx: TenantTx, clock: Clock, id: string): Promise<ProblemError> {
  return (await ledgerEntry(tx, clock, 'contact', id))
    ? new ProblemError('record_erased')
    : new ProblemError('not_found');
}

/**
 * The answer for an id without a Contact row. A move copies the erasures but no row of an erased person (M12-02f), so the id answers
 * as it did in the old clinic, but only to who may see every Contact: the ledger knows no Location and no treating relationship.
 */
export const absentProblem = async (
  tx: TenantTx,
  clock: Clock,
  grants: Grants,
  id: string,
): Promise<ProblemError> =>
  grants.has('contacts.view') ? erasedProblem(tx, clock, id) : new ProblemError('not_found');

/** What a write to a Contact that is merged (409) or erased (410, then 404) answers; undefined for an active one. */
export async function inactiveProblem(
  tx: TenantTx,
  clock: Clock,
  rec: Pick<ContactRecord, 'id' | 'status'>,
): Promise<ProblemError | undefined> {
  if (rec.status === 'merged') return new ProblemError('record_merged');
  return rec.status === 'erased' ? erasedProblem(tx, clock, rec.id) : undefined;
}

/**
 * Lock a Contact row against erasure and merge (they take FOR UPDATE; this takes FOR SHARE and waits for them) and
 * check it is still active. Other modules call this before they write a record that points at a Contact, so a link
 * cannot be created after the erasure or merge looked for links and found none.
 * Unknown: not_found. Merged: record_merged. Erased: 410 during the lag, then not_found.
 */
export async function lockContactShared(
  c: Pick<ContactCtx, 'tx' | 'clock'>,
  id: string,
  /**
   * M16-08c: do not wait for an erasure or a merge that holds the Contact: PostgreSQL answers 55P03 at once and the
   * transaction must go back to a savepoint (the caller's). For a caller that holds another lock an erasure waits for (an
   * automation run), so the erasure never has to fail for it.
   */
  opts: { noWait?: boolean } = {},
): Promise<ContactRecord> {
  const lock = (id: string) => {
    const q = c.tx.db.selectFrom('contact.contact').selectAll().where('id', '=', id).forShare();
    return (opts.noWait ? q.noWait() : q).executeTakeFirst();
  };
  const r = isUuid(id) ? await lock(id) : undefined;
  if (!r) throw new ProblemError('not_found');
  if (r.status === 'merged') throw new ProblemError('record_merged');
  if (r.status === 'erased') throw await erasedProblem(c.tx, c.clock, id);
  return toRecord(r as Row);
}

/**
 * The Contact for a viewer: custom values are cut down to the fields the viewer may read (PADR-036), through the
 * field catalogue. Use this, not getContact, for anything that leaves the system (API, export, search).
 */
export async function readContact(
  tx: TenantTx,
  id: string,
  view: { grants: Grants; catalogue: FieldCatalogue },
): Promise<ContactRecord | undefined> {
  const rec = await getContact(tx, id);
  if (!rec) return undefined;
  const defs = await listFieldDefinitions(tx, 'contact');
  return { ...rec, customValues: projectCustomValues(defs, view, rec.customValues) };
}

/** Keeps only the custom values whose field the viewer may read (definition id -> value). */
export function projectCustomValues(
  defs: FieldDefinition[],
  view: { grants: Grants; catalogue: FieldCatalogue },
  values: Record<string, unknown>,
): Record<string, unknown> {
  const shown: Record<string, unknown> = {};
  for (const d of defs) {
    if (values[d.id] !== undefined && view.catalogue.canRead(view.grants, catalogueId(d)))
      shown[d.id] = values[d.id];
  }
  return shown;
}

export async function createContact(c: ContactCtx, input: CreateContactInput): Promise<ContactRecord> {
  checkFields(input);
  await assertLocation(c.tx, input.locationId);
  const id = uuidv7();
  const now = c.clock.now();
  const custom = input.custom
    ? await applyFieldValues(c.tx, c.clock, {
        entityType: 'contact',
        recordId: id,
        current: {},
        changes: input.custom.changes,
        grants: input.custom.grants,
        catalogue: input.custom.catalogue,
        isCreate: true,
      })
    : {};
  await c.tx.db
    .insertInto('contact.contact')
    .values({
      id,
      name: input.name.trim(),
      date_of_birth: input.dateOfBirth ?? null,
      preferred_language: input.preferredLanguage ?? null,
      location_id: input.locationId ?? null,
      custom_values: JSON.stringify(custom) as never,
      created_at: now,
      updated_at: now,
    })
    .execute();
  await indexContact(c.tx, c.clock, id);
  await logWrite(c, 'contact.created', 'contact', id, 1, 'created');
  // the trigger "a Contact was created" (M6-22). In the same transaction as the write, so a Contact that exists and a
  // run that was asked for are never out of step; an import or a restore writes the feed entry and no event.
  if (c.events && isEventOrigin(c.origin))
    await c.events.bus.emit(c.tx, {
      type: 'contact.created',
      origin: c.origin,
      entityType: 'contact',
      entityId: id,
      entityVersion: 1,
      correlationId: c.actor.correlationId,
      chainDepth: c.events.chainDepth ?? 0,
    });
  return (await getContact(c.tx, id)) as ContactRecord;
}

/**
 * Told, in the same transaction, after a Contact's name or Location changed (M8 gap 2): another module whose derived
 * rows carry the Contact's name or Location (the Lead's search row) rewrites them at once. Registered by the composition
 * root, as the merge movers and erasure hooks are: the Contact module never imports the modules that depend on it.
 */
export type ContactChangeHook = (c: ContactCtx, contactId: string) => Promise<void>;

export async function updateContact(
  c: ContactCtx,
  id: string,
  input: UpdateContactInput,
  opts: { changeHooks?: ContactChangeHook[] } = {},
): Promise<ContactRecord> {
  checkFields(input);
  const cur = await lockActive(c.tx, id);
  if (input.expectedVersion !== undefined && input.expectedVersion !== cur.version)
    throw new StaleVersion(cur.version);
  if (input.locationId !== undefined) await assertLocation(c.tx, input.locationId);
  const custom = input.custom
    ? await applyFieldValues(c.tx, c.clock, {
        entityType: 'contact',
        recordId: id,
        current: cur.customValues,
        changes: input.custom.changes,
        grants: input.custom.grants,
        catalogue: input.custom.catalogue,
      })
    : cur.customValues;
  const version = cur.version + 1;
  await c.tx.db
    .updateTable('contact.contact')
    .set({
      name: input.name !== undefined ? input.name.trim() : cur.name,
      date_of_birth: input.dateOfBirth !== undefined ? input.dateOfBirth : cur.dateOfBirth,
      preferred_language:
        input.preferredLanguage !== undefined ? input.preferredLanguage : cur.preferredLanguage,
      location_id: input.locationId !== undefined ? input.locationId : cur.locationId,
      custom_values: JSON.stringify(custom) as never,
      version,
      updated_at: c.clock.now(),
    })
    .where('id', '=', id)
    .execute();
  await indexContact(c.tx, c.clock, id);
  const renamed = input.name !== undefined && input.name.trim() !== cur.name;
  const moved = input.locationId !== undefined && input.locationId !== cur.locationId;
  if (renamed || moved) for (const hook of opts.changeHooks ?? []) await hook(c, id);
  await logWrite(c, 'contact.updated', 'contact', id, version, 'updated');
  // the trigger "a Contact was changed" (M6-04): ids and the new version only, never a name or a field value. In the
  // same transaction as the write; an import or a restore writes the feed entry and no event.
  if (c.events && isEventOrigin(c.origin))
    await c.events.bus.emit(c.tx, {
      type: 'contact.updated',
      origin: c.origin,
      entityType: 'contact',
      entityId: id,
      entityVersion: version,
      correlationId: c.actor.correlationId,
      chainDepth: c.events.chainDepth ?? 0,
    });
  // the trigger "a custom field changed" (M6-04f): only when a value really changed, with the same ids and version as
  // `contact.updated` (so neither is a late event to the other). One event per update, naming the changed fields by
  // catalogue id (M9-02, for a trigger filtered on one field); never a value or a field key.
  const changed = changedCustomFields(cur.customValues, custom);
  if (c.events && isEventOrigin(c.origin) && changed.length > 0)
    await c.events.bus.emit(c.tx, {
      type: 'contact.field_changed',
      origin: c.origin,
      entityType: 'contact',
      entityId: id,
      entityVersion: version,
      correlationId: c.actor.correlationId,
      chainDepth: c.events.chainDepth ?? 0,
      data: { changedFields: changed.map((f) => catalogueId({ entityType: 'contact', id: f })) },
    });
  return (await getContact(c.tx, id)) as ContactRecord;
}

// ---------------------------------------------------------------------------------------------------------
// Contact points

export interface AddContactPointInput {
  kind: 'phone' | 'email';
  /** as typed; a phone may be local ("050 123 4567") when the country can be found */
  value: string;
  /** default country for a phone; otherwise the phone country of the Contact's Location */
  phoneCountry?: string;
  primary?: boolean;
}

async function countryFor(
  tx: TenantTx,
  contact: ContactRecord,
  explicit?: string,
): Promise<string | undefined> {
  if (explicit) return explicit;
  if (!contact.locationId) return undefined;
  const loc = await tx.db
    .selectFrom('platform.location')
    .select('phone_country')
    .where('id', '=', contact.locationId)
    .executeTakeFirst();
  return loc?.phone_country;
}

function normalizeEmail(raw: string): string | null {
  const v = raw.trim().toLowerCase();
  return v.length <= 320 && /^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(v) ? v : null;
}

export async function addContactPoint(
  c: ContactCtx,
  contactId: string,
  input: AddContactPointInput,
): Promise<ContactPointView> {
  const contact = await lockActive(c.tx, contactId);
  let value: string | null;
  if (input.kind === 'phone') {
    const country = await countryFor(c.tx, contact, input.phoneCountry);
    // a number with a "+" and a country code can be read without a default country
    value =
      normalizePhone(input.value, country ?? (input.value.trim().startsWith('+') ? 'AE' : ''))?.e164 ?? null;
  } else {
    value = normalizeEmail(input.value);
  }
  if (value === null) return bad('value', input.kind === 'phone' ? 'invalid_phone' : 'invalid_email');
  const now = c.clock.now();
  // one row per value per tenant; the second Contact to add the same number links to the same row
  let point = await c.tx.db
    .selectFrom('contact.contact_point')
    .select('id')
    .where('kind', '=', input.kind)
    .where('value', '=', value)
    .executeTakeFirst();
  if (!point) {
    point = await c.tx.db
      .insertInto('contact.contact_point')
      .values({ id: uuidv7(), kind: input.kind, value, created_at: now })
      .onConflict((oc) => oc.columns(['tenant_id', 'kind', 'value']).doNothing())
      .returning('id')
      .executeTakeFirst();
    point ??= await c.tx.db
      .selectFrom('contact.contact_point')
      .select('id')
      .where('kind', '=', input.kind)
      .where('value', '=', value)
      .executeTakeFirstOrThrow();
  }
  if (input.primary) {
    await sql`update contact.contact_point_link set is_primary = false
              where contact_id = ${contactId} and contact_point_id in
                (select id from contact.contact_point where kind = ${input.kind})`.execute(c.tx.db);
  }
  await c.tx.db
    .insertInto('contact.contact_point_link')
    .values({
      contact_id: contactId,
      contact_point_id: point.id,
      is_primary: input.primary ?? false,
      created_at: now,
    })
    .onConflict((oc) => oc.columns(['tenant_id', 'contact_id', 'contact_point_id']).doNothing())
    .execute();
  if (input.primary) {
    await c.tx.db
      .updateTable('contact.contact_point_link')
      .set({ is_primary: true })
      .where('contact_id', '=', contactId)
      .where('contact_point_id', '=', point.id)
      .execute();
  }
  const version = await bumpVersion(c, contactId, contact.version);
  await indexContact(c.tx, c.clock, contactId);
  await logWrite(c, 'contact.contact_point_added', 'contact', contactId, version, 'updated');
  const views = await listContactPoints(c.tx, contactId, input.phoneCountry);
  return views.find((v) => v.id === point.id) as ContactPointView;
}

async function bumpVersion(c: ContactCtx, id: string, current: number): Promise<number> {
  const version = current + 1;
  await c.tx.db
    .updateTable('contact.contact')
    .set({ version, updated_at: c.clock.now() })
    .where('id', '=', id)
    .execute();
  return version;
}

/**
 * Unlinks the point from this Contact. The point row and its consent history stay (other Contacts may use it). M16-11a: a
 * marketing opt-out in force on the point (the number's own STOP, another person's on a shared number, the person's own) makes
 * the person's results "not shared" today; it would go with the link, so a "no" is recorded for the person first (source
 * `point_removed`, the point's id as evidence), in this transaction. An erasure unlinks in its own way and records nothing.
 */
export async function removeContactPoint(
  c: ContactCtx,
  contactId: string,
  contactPointId: string,
): Promise<void> {
  const contact = await lockActive(c.tx, contactId);
  if (!isUuid(contactPointId)) throw new ProblemError('not_found');
  await keepOptOutAsNo(c, contactId, contactPointId);
  const gone = await c.tx.db
    .deleteFrom('contact.contact_point_link')
    .where('contact_id', '=', contactId)
    .where('contact_point_id', '=', contactPointId)
    .returning('contact_point_id')
    .executeTakeFirst();
  if (!gone) throw new ProblemError('not_found');
  const version = await bumpVersion(c, contactId, contact.version);
  await indexContact(c.tx, c.clock, contactId);
  await logWrite(c, 'contact.contact_point_removed', 'contact', contactId, version, 'updated');
}

/** M16-11a: before a point leaves a person, an opt-out in force on it becomes the person's "no" to sharing results. */
async function keepOptOutAsNo(c: ContactCtx, contactId: string, contactPointId: string): Promise<void> {
  const point = await c.tx.db
    .selectFrom('contact.contact_point_link as l')
    .innerJoin('contact.contact_point as p', (j) =>
      j.onRef('p.id', '=', 'l.contact_point_id').onRef('p.tenant_id', '=', 'l.tenant_id'),
    )
    .select('p.kind')
    .where('l.contact_id', '=', contactId)
    .where('l.contact_point_id', '=', contactPointId)
    .executeTakeFirst();
  if (!point) return;
  const channels = (Object.keys(CHANNEL_KIND) as Channel[]).filter((ch) => CHANNEL_KIND[ch] === point.kind);
  // Only this person's own voice and the number's own (no person, as a STOP); never another person who shares the number.
  const r = await sql<{ kind: 'opt_in' | 'opt_out' }>`
    select kind from (
      select distinct on (co.channel, co.contact_id) co.kind
        from contact.consent co
       where co.contact_point_id = ${contactPointId} and co.channel = any(${channels}::text[]) and co.purpose = 'marketing'
         and (co.contact_id = ${contactId} or co.contact_id is null)
       order by co.channel, co.contact_id, co.recorded_at desc, co.kind desc, co.id desc
    ) newest
   where kind = 'opt_out'
   limit 1`.execute(c.tx.db);
  if (r.rows.length > 0)
    await appendAdSharing(c, {
      contactId,
      choice: 'no',
      source: 'point_removed',
      evidenceRef: contactPointId,
    });
}

/** The Contact's points. `displayCountry` decides how a phone is written (default: the Location's phone country). */
export async function listContactPoints(
  tx: TenantTx,
  contactId: string,
  displayCountry?: string,
): Promise<ContactPointView[]> {
  const contact = await getContact(tx, contactId);
  if (!contact) return [];
  const country = await countryFor(tx, contact, displayCountry);
  const rows = await tx.db
    .selectFrom('contact.contact_point_link as l')
    .innerJoin('contact.contact_point as p', (j) =>
      j.onRef('p.id', '=', 'l.contact_point_id').onRef('p.tenant_id', '=', 'l.tenant_id'),
    )
    .select([
      'p.id',
      'p.kind',
      'p.value',
      'l.is_primary',
      sql<number>`(select count(*) from contact.contact_point_link o
                    join contact.contact oc on oc.tenant_id = o.tenant_id and oc.id = o.contact_id
                   where o.contact_point_id = p.id and oc.status = 'active')::int`.as('users'),
    ])
    .where('l.contact_id', '=', contactId)
    .orderBy('p.id')
    .execute();
  return rows.map((r) => ({
    id: r.id,
    kind: r.kind,
    value: r.value,
    display: r.kind === 'phone' && country ? formatPhone(r.value, country) : r.value,
    isPrimary: r.is_primary,
    sharedInClinic: r.users > 1,
  }));
}

/** Every active Contact that uses this phone or e-mail (a shared point resolves to all of them). */
export async function findContactsByPoint(
  tx: TenantTx,
  q: { kind: 'phone' | 'email'; value: string; phoneCountry?: string },
): Promise<string[]> {
  const value =
    q.kind === 'phone' ? normalizePhone(q.value, q.phoneCountry ?? '')?.e164 : normalizeEmail(q.value);
  if (!value) return [];
  const rows = await tx.db
    .selectFrom('contact.contact_point as p')
    .innerJoin('contact.contact_point_link as l', (j) =>
      j.onRef('l.contact_point_id', '=', 'p.id').onRef('l.tenant_id', '=', 'p.tenant_id'),
    )
    .innerJoin('contact.contact as c', (j) =>
      j.onRef('c.id', '=', 'l.contact_id').onRef('c.tenant_id', '=', 'l.tenant_id'),
    )
    .select('c.id')
    .where('p.kind', '=', q.kind)
    .where('p.value', '=', value)
    .where('c.status', '=', 'active')
    .orderBy('c.id')
    .execute();
  return rows.map((r) => r.id);
}

/** One contact point by id: its kind and stored value (E.164 for a phone). Another tenant's id answers undefined. */
export async function getContactPoint(
  tx: TenantTx,
  id: string,
): Promise<{ id: string; kind: 'phone' | 'email'; value: string } | undefined> {
  if (!isUuid(id)) return undefined;
  return tx.db
    .selectFrom('contact.contact_point')
    .select(['id', 'kind', 'value'])
    .where('id', '=', id)
    .executeTakeFirst();
}

/** The id of the tenant's contact point with this phone number (E.164, already normalised), if one exists. */
export async function findPhonePointId(tx: TenantTx, e164: string): Promise<string | undefined> {
  if (!/^\+[1-9]\d{5,14}$/.test(e164)) return undefined;
  const r = await tx.db
    .selectFrom('contact.contact_point')
    .select('id')
    .where('kind', '=', 'phone')
    .where('value', '=', e164)
    .executeTakeFirst();
  return r?.id;
}

// ---------------------------------------------------------------------------------------------------------
// Consent

export type Channel = 'whatsapp' | 'sms' | 'email' | 'voice';
export type Purpose = 'marketing' | 'transactional';
export type ConsentState = 'opt_in' | 'opt_out' | 'none';

const CHANNEL_KIND: Record<Channel, 'phone' | 'email'> = {
  whatsapp: 'phone',
  sms: 'phone',
  voice: 'phone',
  email: 'email',
};

export interface RecordConsentInput {
  contactPointId: string;
  /** the Contact who gave or withdrew it, when known */
  contactId?: string;
  channel: Channel;
  purpose: Purpose;
  kind: 'opt_in' | 'opt_out';
  /** a short code: "form", "reply_stop", "staff", "import" */
  source: string;
  /** an id or code that proves it (a message id, a form submission id) */
  evidenceRef?: string;
  recordedBy?: string;
}

/** Appends a consent record. Never changes an earlier one. */
export async function recordConsent(c: ContactCtx, i: RecordConsentInput): Promise<{ id: string }> {
  if (!/^[a-z][a-z0-9_.:-]{0,63}$/.test(i.source)) bad('source', 'invalid');
  if (i.evidenceRef !== undefined && !/^[A-Za-z0-9_.:-]{1,64}$/.test(i.evidenceRef))
    bad('evidence_ref', 'invalid');
  const point = isUuid(i.contactPointId)
    ? await c.tx.db
        .selectFrom('contact.contact_point')
        .select(['id', 'kind'])
        .where('id', '=', i.contactPointId)
        .executeTakeFirst()
    : undefined;
  if (!point) throw new ProblemError('not_found');
  // a phone cannot consent to e-mail and the other way round
  if (point.kind !== CHANNEL_KIND[i.channel]) bad('channel', 'wrong_kind');
  if (i.recordedBy !== undefined && !isUuid(i.recordedBy)) bad('recorded_by', 'invalid');
  if (i.contactId !== undefined) {
    // the Contact must be active and must use this very point (a consent cannot be put on just any Contact)
    const linked = isUuid(i.contactId)
      ? await c.tx.db
          .selectFrom('contact.contact_point_link as l')
          .innerJoin('contact.contact as k', (j) =>
            j.onRef('k.id', '=', 'l.contact_id').onRef('k.tenant_id', '=', 'l.tenant_id'),
          )
          .select('k.id')
          .where('l.contact_id', '=', i.contactId)
          .where('l.contact_point_id', '=', i.contactPointId)
          .where('k.status', '=', 'active')
          .executeTakeFirst()
      : undefined;
    if (!linked) bad('contact_id', 'unknown');
  }
  const id = uuidv7();
  await c.tx.db
    .insertInto('contact.consent')
    .values({
      id,
      contact_point_id: i.contactPointId,
      contact_id: i.contactId ?? null,
      channel: i.channel,
      purpose: i.purpose,
      kind: i.kind,
      source: i.source,
      evidence_ref: i.evidenceRef ?? null,
      recorded_by: i.recordedBy ?? null,
      recorded_at: c.clock.now(),
    })
    .execute();
  await logWrite(c, `consent.${i.kind}`, 'consent', id, 1, 'created');
  return { id };
}

/**
 * The state of a point for a channel and purpose (rules at the top): `opt_out` while any voice on it is an opt-out,
 * else `opt_in` when some voice opted in, else `none`. A voice is a Contact that still uses the point and is
 * active, or the point itself (a record with no Contact).
 */
export async function effectiveConsent(
  tx: TenantTx,
  contactPointId: string,
  channel: Channel,
  purpose: Purpose,
): Promise<ConsentState> {
  return (await effectiveConsents(tx, [contactPointId], channel, purpose)).get(contactPointId) ?? 'none';
}

/** `effectiveConsent` of many points at once; a point nobody recorded anything about is missing. */
export async function effectiveConsents(
  tx: TenantTx,
  contactPointIds: readonly string[],
  channel: Channel,
  purpose: Purpose,
): Promise<Map<string, ConsentState>> {
  const ids = contactPointIds.filter(isUuid);
  const out = new Map<string, ConsentState>();
  if (ids.length === 0) return out;
  const r = await sql<{ id: string; kind: 'opt_in' | 'opt_out' }>`
    select id, kind from (
      select distinct on (co.contact_point_id, coalesce(co.contact_id, '00000000-0000-0000-0000-000000000000'::uuid))
             co.contact_point_id as id, co.kind
        from contact.consent co
       where co.contact_point_id = any(${ids}::uuid[]) and co.channel = ${channel} and co.purpose = ${purpose}
         and (co.contact_id is null or exists (
               select 1 from contact.contact_point_link l
                 join contact.contact k on k.tenant_id = l.tenant_id and k.id = l.contact_id
                where l.contact_point_id = co.contact_point_id and l.contact_id = co.contact_id
                  and k.status = 'active'))
       order by co.contact_point_id, coalesce(co.contact_id, '00000000-0000-0000-0000-000000000000'::uuid),
                co.recorded_at desc, co.kind desc, co.id desc
    ) newest`.execute(tx.db);
  // one opt-out decides, whatever the other voices say
  for (const { id, kind } of r.rows) if (kind === 'opt_out' || !out.has(id)) out.set(id, kind);
  return out;
}

export interface MarketingDecision {
  allowed: boolean;
  /** the points that may be used (effective opt-in) */
  pointIds: string[];
  /** why not, as a code */
  reason?: 'no_contact_point' | 'no_consent' | 'opted_out' | 'not_active' | 'held';
}

/**
 * May marketing go to this Contact on this channel? Yes only through a point whose newest marketing record is an
 * opt-in. An opt-out on a point blocks that point for every Contact sharing it (see the rules at the top).
 */
export async function canSendMarketing(
  tx: TenantTx,
  contactId: string,
  channel: Channel,
): Promise<MarketingDecision> {
  const contact = await getContact(tx, contactId);
  if (!contact || contact.status !== 'active') return { allowed: false, pointIds: [], reason: 'not_active' };
  // a retention hold stops marketing at once (PADR-042)
  if (await activeHold(tx, 'contact', contactId)) return { allowed: false, pointIds: [], reason: 'held' };
  const points = (await listContactPoints(tx, contactId)).filter((p) => p.kind === CHANNEL_KIND[channel]);
  if (points.length === 0) return { allowed: false, pointIds: [], reason: 'no_contact_point' };
  const allowed: string[] = [];
  let optedOut = false;
  for (const p of points) {
    const s = await effectiveConsent(tx, p.id, channel, 'marketing');
    if (s === 'opt_in') allowed.push(p.id);
    if (s === 'opt_out') optedOut = true;
  }
  if (allowed.length > 0) return { allowed: true, pointIds: allowed };
  return { allowed: false, pointIds: [], reason: optedOut ? 'opted_out' : 'no_consent' };
}

// ---------------------------------------------------------------------------------------------------------
// Lists (the API's page of Contacts)

/**
 * Active Contacts in id order after `after`, inside the Locations the viewer may see (`'all'` = tenant-wide).
 * Held Contacts are never in a normal list (PADR-029); retention_hold.view holders use the held-records search.
 */
/**
 * Contacts in id order. The caller's reach is part of the query: every Location it lists, plus (`treating`, M2-08) the
 * Contacts that the Resources linked to that Membership treat right now, anywhere in the tenant. Both are OR-ed inside
 * the one statement, never filtered afterwards. A caller with no Location and no `treating` gets nothing.
 */
export async function listContacts(
  tx: TenantTx,
  q: {
    after?: string;
    limit: number;
    locations: 'all' | string[];
    treating?: { membershipId: string; now: Date } | null;
    /** only Contacts that carry this tag (PADR-086 point 8: a saved view filtered by a tag IS a "list") */
    tag?: string;
    /** only Contacts that do NOT carry this tag */
    withoutTag?: string;
  },
): Promise<ContactRecord[]> {
  const locations = q.locations;
  const treating = q.treating ?? null;
  if (locations !== 'all' && locations.length === 0 && !treating) return [];
  let query = tx.db
    .selectFrom('contact.contact')
    .selectAll()
    .where('status', '=', 'active')
    .where(notHeld('contact', 'contact.contact.id'))
    .orderBy('id')
    .limit(q.limit);
  if (q.after) query = query.where('id', '>', q.after);
  // the tag tests go into this statement, next to the reach, so a page is never thinned out after it was counted
  if (q.tag) query = query.where(carriesTag(q.tag, 'contact.contact.id'));
  if (q.withoutTag) query = query.where(carriesNotTag(q.withoutTag, 'contact.contact.id'));
  if (locations !== 'all') query = query.where(inReach(tx, { locations, treating }, 'id', 'location_id'));
  return (await query.execute()).map((r) => toRecord(r as Row));
}

/** The caller's reach over Contacts: the Locations it lists (`'all'`: every one), and the Contacts it treats right now. */
export interface ContactReach {
  locations: 'all' | string[];
  treating: { membershipId: string; now: Date } | null;
}

/**
 * "This Contact is in the caller's reach" as a condition on a Contact's id and Location columns (names as the statement
 * knows them, such as `c.id`). The list and the `shared` hint both use it. It is the SQL form of `readableAmong` (reach.ts,
 * without break-glass): the rule exists twice, and `test/contact-reach-twice.test.ts` fails when only one of them changes.
 * Only for a reach that is not `'all'`.
 */
export function inReach(tx: TenantTx, reach: ContactReach, idColumn: string, locationColumn: string) {
  const parts = [
    ...(reach.locations !== 'all' && reach.locations.length > 0
      ? [sql<boolean>`${sql.ref(locationColumn)} = any(${reach.locations}::uuid[])`]
      : []),
    ...(reach.treating
      ? [
          sql<boolean>`${sql.ref(idColumn)} in ${treatedContactIds(tx, reach.treating.membershipId, reach.treating.now)}`,
        ]
      : []),
  ];
  return parts.length > 0 ? sql<boolean>`(${sql.join(parts, sql` or `)})` : sql<boolean>`false`;
}

/**
 * Of these Contacts' phones and e-mails, which does ANOTHER active Contact use that the caller may see (`inReach`, not on
 * hold)? Keys are `contactId:pointId`. One pass in SQL, each (Contact, point) stopping at its first match; only page-sized
 * results leave the database, however many Contacts share a number.
 */
export async function pointsUsedByOthersInReach(
  tx: TenantTx,
  reach: ContactReach,
  contactIds: readonly string[],
): Promise<Set<string>> {
  if (contactIds.length === 0) return new Set();
  const rows = await tx.db
    .selectFrom('contact.contact_point_link as l')
    .select(['l.contact_id', 'l.contact_point_id'])
    .where(sql<boolean>`l.contact_id = any(${[...contactIds]}::uuid[])`)
    .where((eb) =>
      eb.exists(
        eb
          .selectFrom('contact.contact_point_link as o')
          .innerJoin('contact.contact as c', (j) =>
            j.onRef('c.id', '=', 'o.contact_id').onRef('c.tenant_id', '=', 'o.tenant_id'),
          )
          .select(sql<number>`1`.as('one'))
          .whereRef('o.contact_point_id', '=', 'l.contact_point_id')
          .whereRef('o.contact_id', '<>', 'l.contact_id')
          .where('c.status', '=', 'active')
          .where(notHeld('contact', 'c.id'))
          .$if(reach.locations !== 'all', (q) => q.where(inReach(tx, reach, 'c.id', 'c.location_id'))),
      ),
    )
    .execute();
  return new Set(rows.map((r) => `${r.contact_id}:${r.contact_point_id}`));
}

/** The points of several Contacts at once, with each Contact's own Location country deciding the phone display. */
export async function listContactPointsFor(
  tx: TenantTx,
  contacts: ContactRecord[],
): Promise<Map<string, ContactPointRow[]>> {
  const out = new Map<string, ContactPointRow[]>(contacts.map((c) => [c.id, []]));
  if (contacts.length === 0) return out;
  const ids = contacts.map((c) => c.id);
  const countries = new Map(
    (await tx.db.selectFrom('platform.location').select(['id', 'phone_country']).execute()).map((l) => [
      l.id,
      l.phone_country,
    ]),
  );
  const rows = await tx.db
    .selectFrom('contact.contact_point_link as l')
    .innerJoin('contact.contact_point as p', (j) =>
      j.onRef('p.id', '=', 'l.contact_point_id').onRef('p.tenant_id', '=', 'l.tenant_id'),
    )
    .select(['l.contact_id', 'p.id', 'p.kind', 'p.value', 'l.is_primary'])
    .where('l.contact_id', 'in', ids)
    .orderBy('p.id')
    .execute();
  const byId = new Map(contacts.map((c) => [c.id, c]));
  for (const r of rows) {
    const loc = byId.get(r.contact_id)?.locationId;
    const country = loc ? countries.get(loc) : undefined;
    out.get(r.contact_id)?.push({
      id: r.id,
      kind: r.kind,
      value: r.value,
      display: r.kind === 'phone' && country ? formatPhone(r.value, country) : r.value,
      isPrimary: r.is_primary,
    });
  }
  return out;
}

/**
 * Stored custom values for the field-index backfill (M7-12b): the live Contacts (a merged or erased one has no index
 * rows) holding a value for one custom field, ids after `after` ascending, locked FOR SHARE (a write in flight is
 * waited for and its new value read). The platform's backfill reads stored values only through this; it never reads
 * this module's table.
 */
export async function contactFieldValues(
  tx: TenantTx,
  q: { fieldId: string; after: string | null; limit: number },
): Promise<{ id: string; values: unknown }[]> {
  let query = tx.db
    .selectFrom('contact.contact')
    .select(['id', 'custom_values as values'])
    .where(sql<boolean>`custom_values ? ${q.fieldId}`)
    .where('status', '=', 'active');
  if (q.after !== null) query = query.where('id', '>', q.after);
  return query.orderBy('id').limit(q.limit).forShare().execute();
}
