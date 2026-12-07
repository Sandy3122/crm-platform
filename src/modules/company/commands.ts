// Company commands (M1-10; PADR-014, 017, 030). A Company is an organization the tenant deals with. Each command runs
// inside the caller's tenant transaction and writes, in that same transaction, the record, a change-feed entry (ids
// and versions only) and an audit row (ids and codes only). No name goes to the feed, the audit data or an error.
//
// Rules (tested in test/company.test.ts):
//  * A Company is tenant-wide (no Location). "Delete" is a status: archived Companies stay, accept no new links and
//    are left out of the default list (PADR-029: no general soft delete column, a status on a record is not one).
//  * A Contact can belong to several Companies, once to each, with an optional role CODE.
//  * Merging two Contacts moves the loser's links to the survivor (a Company both belonged to keeps one link);
//    erasing a Contact removes its links. Both are registered by the composition root (`companyMergeMover`,
//    `companyErasureHook`), as the platform never imports a module.
//  * Only active, visible Contacts can be linked; a merged one answers 409 and an erased one 410 in the route.
//  * The search row (M8-09, `indexCompany`) is written in the same transaction as every create and update.
import { audit } from '../../platform/audit/index.ts';
import { sql, type TenantTx } from '../../platform/db/index.ts';
import { recordChange } from '../../platform/feed/index.ts';
import { applyFieldValues } from '../../platform/fields/index.ts';
import { ProblemError } from '../../platform/http/problems.ts';
import { isUuid, uuidv7 } from '../../platform/ids.ts';
import type { FieldCatalogue, Grants } from '../../platform/policy/index.ts';
import { type ContactCtx, type ErasureHook, lockContactShared, type MergeMover } from '../contact/index.ts';
import { indexCompany } from './search-index.ts';

/** Same shape as the Contact module's context, so one transaction context serves both modules' commands. */
export type CompanyCtx = ContactCtx;

export interface CompanyRecord {
  id: string;
  name: string;
  customValues: Record<string, unknown>;
  status: 'active' | 'archived';
  version: number;
}

export interface CompanyLink {
  companyId: string;
  contactId: string;
  role: string | null;
}

export class StaleCompanyVersion extends Error {
  readonly current: number;
  constructor(current: number) {
    super('stale_version');
    this.current = current;
  }
}

export interface CompanyCustomWrite {
  /** definition id -> value; null clears */
  changes: Record<string, unknown>;
  grants: Grants;
  catalogue: FieldCatalogue;
}

const bad = (field: string, code: string): never => {
  throw new ProblemError('bad_request', { errors: [{ field, code }] });
};

const ROLE = /^[a-z][a-z0-9_.:-]{0,63}$/;

interface Row {
  id: string;
  name: string;
  custom_values: unknown;
  status: 'active' | 'archived';
  version: number;
}

const toRecord = (r: Row): CompanyRecord => ({
  id: r.id,
  name: r.name,
  customValues: r.custom_values as Record<string, unknown>,
  status: r.status,
  version: r.version,
});

async function log(
  c: CompanyCtx,
  action: string,
  entityType: 'company',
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

/** Another tenant's id, an unknown id and a malformed id are the same: undefined (RLS hides the other tenant's row). */
export async function getCompany(tx: TenantTx, id: string): Promise<CompanyRecord | undefined> {
  if (!isUuid(id)) return undefined;
  const r = await tx.db.selectFrom('company.company').selectAll().where('id', '=', id).executeTakeFirst();
  return r ? toRecord(r as Row) : undefined;
}

/**
 * Lock a Company row against a concurrent archive (FOR SHARE) and check it is still active. Other modules call this
 * before they write a record that points at a Company (an Inquiry Referrer). Unknown: not_found; archived:
 * company_archived.
 */
export async function lockCompanyShared(c: Pick<CompanyCtx, 'tx'>, id: string): Promise<CompanyRecord> {
  const r = isUuid(id)
    ? await c.tx.db
        .selectFrom('company.company')
        .selectAll()
        .where('id', '=', id)
        .forShare()
        .executeTakeFirst()
    : undefined;
  if (!r) throw new ProblemError('not_found');
  if (r.status !== 'active') throw new ProblemError('company_archived');
  return toRecord(r as Row);
}

export async function createCompany(
  c: CompanyCtx,
  input: { name: string; custom?: CompanyCustomWrite },
): Promise<CompanyRecord> {
  const name = input.name.trim();
  if (name.length < 1 || name.length > 200) bad('name', 'invalid');
  const id = uuidv7();
  const now = c.clock.now();
  const custom = input.custom
    ? await applyFieldValues(c.tx, c.clock, {
        entityType: 'company',
        recordId: id,
        current: {},
        changes: input.custom.changes,
        grants: input.custom.grants,
        catalogue: input.custom.catalogue,
        isCreate: true,
      })
    : {};
  await c.tx.db
    .insertInto('company.company')
    .values({ id, name, custom_values: JSON.stringify(custom) as never, created_at: now, updated_at: now })
    .execute();
  await indexCompany(c.tx, c.clock, id);
  await log(c, 'company.created', 'company', id, 1, 'created');
  return (await getCompany(c.tx, id)) as CompanyRecord;
}

export interface UpdateCompanyInput {
  name?: string;
  custom?: CompanyCustomWrite;
  /** archive or restore; an archived Company accepts no new links */
  archived?: boolean;
  /** refuse the change when the stored version is different (a lost update) */
  expectedVersion?: number;
}

export async function updateCompany(
  c: CompanyCtx,
  id: string,
  input: UpdateCompanyInput,
): Promise<CompanyRecord> {
  if (input.name !== undefined && (input.name.trim().length < 1 || input.name.length > 200))
    bad('name', 'invalid');
  const cur = isUuid(id)
    ? await c.tx.db
        .selectFrom('company.company')
        .selectAll()
        .where('id', '=', id)
        .forUpdate()
        .executeTakeFirst()
    : undefined;
  if (!cur) throw new ProblemError('not_found');
  if (input.expectedVersion !== undefined && input.expectedVersion !== cur.version)
    throw new StaleCompanyVersion(cur.version);
  const custom = input.custom
    ? await applyFieldValues(c.tx, c.clock, {
        entityType: 'company',
        recordId: id,
        current: cur.custom_values as Record<string, unknown>,
        changes: input.custom.changes,
        grants: input.custom.grants,
        catalogue: input.custom.catalogue,
        isCreate: false,
      })
    : (cur.custom_values as Record<string, unknown>);
  await c.tx.db
    .updateTable('company.company')
    .set({
      name: input.name !== undefined ? input.name.trim() : cur.name,
      custom_values: JSON.stringify(custom) as never,
      status: input.archived === undefined ? cur.status : input.archived ? 'archived' : 'active',
      version: cur.version + 1,
      updated_at: c.clock.now(),
    })
    .where('id', '=', id)
    .execute();
  // a rename, an archive (the row goes) or a restore (it comes back), in the same transaction
  await indexCompany(c.tx, c.clock, id);
  await log(c, 'company.updated', 'company', id, cur.version + 1, 'updated');
  return (await getCompany(c.tx, id)) as CompanyRecord;
}

/** Companies in id order after `after`; archived ones only when asked. */
export async function listCompanies(
  tx: TenantTx,
  q: { after?: string; limit: number; includeArchived?: boolean },
): Promise<CompanyRecord[]> {
  let query = tx.db.selectFrom('company.company').selectAll().orderBy('id').limit(q.limit);
  if (!q.includeArchived) query = query.where('status', '=', 'active');
  if (q.after) query = query.where('id', '>', q.after);
  return (await query.execute()).map((r) => toRecord(r as Row));
}

/** Link a Contact to a Company (or change the role of an existing link). The caller checked the Contact is visible. */
export async function linkContact(
  c: CompanyCtx,
  companyId: string,
  contactId: string,
  role: string | null,
): Promise<CompanyLink> {
  if (role !== null && !ROLE.test(role)) bad('role', 'invalid');
  const co = isUuid(companyId)
    ? await c.tx.db
        .selectFrom('company.company')
        .select(['id', 'status'])
        .where('id', '=', companyId)
        .forUpdate()
        .executeTakeFirst()
    : undefined;
  if (!co) throw new ProblemError('not_found');
  if (co.status !== 'active') throw new ProblemError('company_archived');
  // Lock the Contact against a concurrent erasure or merge and check it is still active: they look for links under
  // their own lock, so a link created after that look would survive them.
  await lockContactShared(c, contactId);
  await c.tx.db
    .insertInto('company.company_contact')
    .values({ company_id: companyId, contact_id: contactId, role, created_at: c.clock.now() })
    .onConflict((oc) => oc.columns(['tenant_id', 'company_id', 'contact_id']).doUpdateSet({ role }))
    .execute();
  await audit(c.tx, {
    ...c.actor,
    action: 'company.contact_linked',
    entityType: 'company',
    entityId: companyId,
    data: { contact_id: contactId },
  });
  return { companyId, contactId, role };
}

/** Remove the link; false when there was none. */
export async function unlinkContact(c: CompanyCtx, companyId: string, contactId: string): Promise<boolean> {
  if (!isUuid(companyId) || !isUuid(contactId)) return false;
  const gone = await c.tx.db
    .deleteFrom('company.company_contact')
    .where('company_id', '=', companyId)
    .where('contact_id', '=', contactId)
    .returning('contact_id')
    .execute();
  if (gone.length === 0) return false;
  await audit(c.tx, {
    ...c.actor,
    action: 'company.contact_unlinked',
    entityType: 'company',
    entityId: companyId,
    data: { contact_id: contactId },
  });
  return true;
}

/** A page of the links of a Company in Contact id order (the route cuts it down to the Contacts the caller may see). */
export async function listCompanyLinks(
  tx: TenantTx,
  companyId: string,
  page: { after?: string; limit?: number } = {},
): Promise<CompanyLink[]> {
  if (!isUuid(companyId)) return [];
  let q = tx.db
    .selectFrom('company.company_contact')
    .select(['company_id', 'contact_id', 'role'])
    .where('company_id', '=', companyId)
    .orderBy('contact_id')
    .limit(page.limit ?? 500);
  if (page.after) q = q.where('contact_id', '>', page.after);
  const rows = await q.execute();
  return rows.map((r) => ({ companyId: r.company_id, contactId: r.contact_id, role: r.role }));
}

/** The Companies one Contact belongs to (archived ones included: the link still exists). */
export async function listCompaniesOfContact(tx: TenantTx, contactId: string): Promise<CompanyRecord[]> {
  if (!isUuid(contactId)) return [];
  const rows = await tx.db
    .selectFrom('company.company_contact as l')
    .innerJoin('company.company as co', (j) =>
      j.onRef('co.id', '=', 'l.company_id').onRef('co.tenant_id', '=', 'l.tenant_id'),
    )
    .selectAll('co')
    .where('l.contact_id', '=', contactId)
    .orderBy('co.id')
    .execute();
  return rows.map((r) => toRecord(r as Row));
}

/**
 * The Company module's part of a Contact merge: the loser's links move to the survivor; a Company both belonged to
 * keeps the survivor's link (and its role). Registered at the composition root with the other merge movers.
 */
export const companyMergeMover: MergeMover = async (c, m) => {
  const moved = await sql<{ n: string }>`
    with mine as (
      delete from company.company_contact where contact_id = ${m.loserId} returning company_id, role, created_at
    ), put as (
      insert into company.company_contact (company_id, contact_id, role, created_at)
      select company_id, ${m.survivorId}::uuid, role, created_at from mine
      on conflict (tenant_id, company_id, contact_id) do nothing
      returning 1
    ) select count(*)::text as n from mine`.execute(c.tx.db);
  const n = Number(moved.rows[0]?.n ?? 0);
  return { company_links: n };
};

/** The Company module's part of an erasure: the erased Contacts' links go (the Company itself stays). */
export const companyErasureHook: ErasureHook = async (c, e) => {
  const gone = await c.tx.db
    .deleteFrom('company.company_contact')
    .where('contact_id', 'in', e.erasedIds)
    .returning('company_id')
    .execute();
  return { company_links: gone.length };
};

/**
 * Stored custom values for the field-index backfill (M7-12b): the Companies, archived ones too (their rows stay)
 * holding a value for one custom field, ids after `after` ascending, locked FOR SHARE (a write in flight is waited for
 * and its new value read). The platform's backfill reads stored values only through this; it never reads this module's
 * table.
 */
export async function companyFieldValues(
  tx: TenantTx,
  q: { fieldId: string; after: string | null; limit: number },
): Promise<{ id: string; values: unknown }[]> {
  let query = tx.db
    .selectFrom('company.company')
    .select(['id', 'custom_values as values'])
    .where(sql<boolean>`custom_values ? ${q.fieldId}`);
  if (q.after !== null) query = query.where('id', '>', q.after);
  return query.orderBy('id').limit(q.limit).forShare().execute();
}
