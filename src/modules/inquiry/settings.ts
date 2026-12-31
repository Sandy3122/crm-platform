// Inquiry settings (M1-11a): the tenant's stages, lost reasons and sources, and the Referrer list. Configuration, not
// code: a tenant adds, renames, reorders and retires entries; keys are codes and never reused. A stage's category
// never changes (the database grants no update on it): a past outcome cannot move by editing the list. Every change
// writes an audit row (ids and codes only) in the same transaction.
import { audit } from '../../platform/audit/index.ts';
import type { TenantTx } from '../../platform/db/index.ts';
import type { SourceCategory } from '../../platform/db/schema.ts';
import { ProblemError } from '../../platform/http/problems.ts';
import { isUuid } from '../../platform/ids.ts';
import { type InquiryCtx, type Outcome, SOURCE_CATEGORIES, StaleInquiryVersion } from './commands.ts';

const KEY = /^[a-z][a-z0-9_]{0,63}$/;

const bad = (field: string, code: string): never => {
  throw new ProblemError('bad_request', { errors: [{ field, code }] });
};

/** A refused insert or update becomes a 400 that names the field, never the value. */
async function guarded<T>(field: string, fn: () => Promise<T>): Promise<T> {
  try {
    return await fn();
  } catch (e) {
    const code = (e as { code?: string }).code;
    if (code === '23505') return bad(field, 'taken');
    if (code === '23514') return bad(field, 'invalid');
    throw e;
  }
}

const checkVersion = (expected: number | undefined, current: number) => {
  if (expected !== undefined && expected !== current) throw new StaleInquiryVersion(current);
};

export interface StageRecord {
  id: string;
  key: string;
  label: string;
  category: Outcome;
  position: number;
  isInitial: boolean;
  isInactivityTarget: boolean;
  /** M16-09: counts as qualified in the campaign report (the business's setting; none is marked at first) */
  countsAsQualified: boolean;
  retiredAt: Date | null;
  version: number;
}

export async function listStages(tx: TenantTx): Promise<StageRecord[]> {
  const rows = await tx.db
    .selectFrom('inquiry.stage')
    .selectAll()
    .orderBy('position')
    .orderBy('key')
    .execute();
  return rows.map((r) => ({
    id: r.id,
    key: r.key,
    label: r.label,
    category: r.category,
    position: r.position,
    isInitial: r.is_initial,
    isInactivityTarget: r.is_inactivity_target,
    countsAsQualified: r.counts_as_qualified,
    retiredAt: r.retired_at,
    version: r.version,
  }));
}

/** M16-09: the stages marked "counts as qualified", retired ones included (a retired stage keeps its mark), by position. */
export async function listQualifiedStageIds(tx: TenantTx): Promise<string[]> {
  return (await listStages(tx)).filter((s) => s.countsAsQualified).map((s) => s.id);
}

export async function getStage(tx: TenantTx, id: string): Promise<StageRecord | undefined> {
  return (await listStages(tx)).find((s) => isUuid(id) && s.id === id);
}

export async function createStage(
  c: InquiryCtx,
  input: {
    key: string;
    label: string;
    category: Outcome;
    position?: number;
    isInitial?: boolean;
    isInactivityTarget?: boolean;
    countsAsQualified?: boolean;
  },
): Promise<{ id: string; version: number }> {
  if (!KEY.test(input.key)) bad('key', 'invalid');
  const now = c.clock.now();
  // one initial stage and one inactivity target: a new one takes the flag over
  if (input.isInitial) await c.tx.db.updateTable('inquiry.stage').set({ is_initial: false }).execute();
  if (input.isInactivityTarget)
    await c.tx.db.updateTable('inquiry.stage').set({ is_inactivity_target: false }).execute();
  const r = await guarded('key', () =>
    c.tx.db
      .insertInto('inquiry.stage')
      .values({
        key: input.key,
        label: input.label,
        category: input.category,
        position: input.position ?? 0,
        is_initial: input.isInitial === true,
        is_inactivity_target: input.isInactivityTarget === true,
        counts_as_qualified: input.countsAsQualified === true,
        created_at: now,
        updated_at: now,
      })
      .returning(['id', 'version'])
      .executeTakeFirstOrThrow(),
  );
  await audit(c.tx, {
    ...c.actor,
    action: 'inquiry_stage.created',
    entityType: 'inquiry_stage',
    entityId: r.id,
    // a yes or no, the business's setting: it changes what the campaign report counts as qualified, past months too
    data: { counts_as_qualified: input.countsAsQualified === true },
  });
  return r;
}

export async function updateStage(
  c: InquiryCtx,
  id: string,
  input: {
    label?: string;
    position?: number;
    isInitial?: boolean;
    isInactivityTarget?: boolean;
    countsAsQualified?: boolean;
    retired?: boolean;
    category?: string;
    expectedVersion?: number;
  },
): Promise<{ id: string; version: number }> {
  const cur = isUuid(id)
    ? await c.tx.db
        .selectFrom('inquiry.stage')
        .selectAll()
        .where('id', '=', id)
        .forUpdate()
        .executeTakeFirst()
    : undefined;
  if (!cur) throw new ProblemError('not_found');
  checkVersion(input.expectedVersion, cur.version);
  if (input.category !== undefined && input.category !== cur.category)
    throw new ProblemError('stage_category_immutable');
  // there is always exactly one initial stage: it moves by setting it on another stage, never by clearing it
  if (input.isInitial === false && cur.is_initial) bad('is_initial', 'one_initial_required');
  if (input.retired === true && (input.isInitial ?? cur.is_initial)) bad('retired', 'initial_stage');
  // a retired stage cannot become the initial one (new Inquiries would start in a stage nobody can move to)
  const staysRetired = input.retired ?? cur.retired_at !== null;
  if (input.isInitial === true && staysRetired) throw new ProblemError('retired_stage_not_initial');
  const now = c.clock.now();
  if (input.isInitial === true && !cur.is_initial)
    await c.tx.db.updateTable('inquiry.stage').set({ is_initial: false }).where('id', '<>', cur.id).execute();
  if (input.isInactivityTarget === true && !cur.is_inactivity_target)
    await c.tx.db
      .updateTable('inquiry.stage')
      .set({ is_inactivity_target: false })
      .where('id', '<>', cur.id)
      .execute();
  const version = cur.version + 1;
  await guarded('stage', () =>
    c.tx.db
      .updateTable('inquiry.stage')
      .set({
        label: input.label ?? cur.label,
        position: input.position ?? cur.position,
        is_initial: input.isInitial ?? cur.is_initial,
        is_inactivity_target: input.isInactivityTarget ?? cur.is_inactivity_target,
        // a retired stage keeps (and may change) its mark: past numbers do not drop when a stage is tidied away
        counts_as_qualified: input.countsAsQualified ?? cur.counts_as_qualified,
        retired_at:
          input.retired === undefined ? cur.retired_at : input.retired ? (cur.retired_at ?? now) : null,
        version,
        updated_at: now,
      })
      .where('id', '=', cur.id)
      .execute(),
  );
  await audit(c.tx, {
    ...c.actor,
    action: 'inquiry_stage.updated',
    entityType: 'inquiry_stage',
    entityId: cur.id,
    data: {
      version,
      // only when the mark changed: the yes or no it has now (it changes past numbers of the campaign report)
      ...(input.countsAsQualified !== undefined && input.countsAsQualified !== cur.counts_as_qualified
        ? { counts_as_qualified: input.countsAsQualified }
        : {}),
    },
  });
  return { id: cur.id, version };
}

export interface LostReasonRecord {
  id: string;
  key: string;
  label: string;
  retiredAt: Date | null;
  version: number;
}

export async function listLostReasons(tx: TenantTx): Promise<LostReasonRecord[]> {
  const rows = await tx.db.selectFrom('inquiry.lost_reason').selectAll().orderBy('key').execute();
  return rows.map((r) => ({
    id: r.id,
    key: r.key,
    label: r.label,
    retiredAt: r.retired_at,
    version: r.version,
  }));
}

export async function createLostReason(
  c: InquiryCtx,
  input: { key: string; label: string },
): Promise<{ id: string; version: number }> {
  // "inactivity" is the automatic close's own reason
  if (!KEY.test(input.key) || input.key === 'inactivity') bad('key', 'invalid');
  const r = await guarded('key', () =>
    c.tx.db
      .insertInto('inquiry.lost_reason')
      .values({ key: input.key, label: input.label, created_at: c.clock.now() })
      .returning(['id', 'version'])
      .executeTakeFirstOrThrow(),
  );
  await audit(c.tx, {
    ...c.actor,
    action: 'inquiry_lost_reason.created',
    entityType: 'inquiry_lost_reason',
    entityId: r.id,
  });
  return r;
}

export async function updateLostReason(
  c: InquiryCtx,
  id: string,
  input: { label?: string; retired?: boolean; expectedVersion?: number },
): Promise<{ id: string; version: number }> {
  const cur = isUuid(id)
    ? await c.tx.db
        .selectFrom('inquiry.lost_reason')
        .selectAll()
        .where('id', '=', id)
        .forUpdate()
        .executeTakeFirst()
    : undefined;
  if (!cur) throw new ProblemError('not_found');
  checkVersion(input.expectedVersion, cur.version);
  const version = cur.version + 1;
  const now = c.clock.now();
  await c.tx.db
    .updateTable('inquiry.lost_reason')
    .set({
      label: input.label ?? cur.label,
      retired_at:
        input.retired === undefined ? cur.retired_at : input.retired ? (cur.retired_at ?? now) : null,
      version,
    })
    .where('id', '=', cur.id)
    .execute();
  await audit(c.tx, {
    ...c.actor,
    action: 'inquiry_lost_reason.updated',
    entityType: 'inquiry_lost_reason',
    entityId: cur.id,
    data: { version },
  });
  return { id: cur.id, version };
}

export interface SourceRecord {
  id: string;
  key: string;
  label: string;
  category: SourceCategory;
  retiredAt: Date | null;
  version: number;
}

export async function listSources(tx: TenantTx): Promise<SourceRecord[]> {
  const rows = await tx.db.selectFrom('inquiry.source').selectAll().orderBy('key').execute();
  return rows.map((r) => ({
    id: r.id,
    key: r.key,
    label: r.label,
    category: r.category,
    retiredAt: r.retired_at,
    version: r.version,
  }));
}

export async function createSource(
  c: InquiryCtx,
  input: { key: string; label: string; category: string },
): Promise<{ id: string; version: number }> {
  if (!KEY.test(input.key)) bad('key', 'invalid');
  if (!SOURCE_CATEGORIES.includes(input.category as SourceCategory)) bad('category', 'invalid');
  const r = await guarded('key', () =>
    c.tx.db
      .insertInto('inquiry.source')
      .values({
        key: input.key,
        label: input.label,
        category: input.category as SourceCategory,
        created_at: c.clock.now(),
      })
      .returning(['id', 'version'])
      .executeTakeFirstOrThrow(),
  );
  await audit(c.tx, {
    ...c.actor,
    action: 'inquiry_source.created',
    entityType: 'inquiry_source',
    entityId: r.id,
  });
  return r;
}

export async function updateSource(
  c: InquiryCtx,
  id: string,
  input: { label?: string; retired?: boolean; expectedVersion?: number },
): Promise<{ id: string; version: number }> {
  const cur = isUuid(id)
    ? await c.tx.db
        .selectFrom('inquiry.source')
        .selectAll()
        .where('id', '=', id)
        .forUpdate()
        .executeTakeFirst()
    : undefined;
  if (!cur) throw new ProblemError('not_found');
  checkVersion(input.expectedVersion, cur.version);
  const version = cur.version + 1;
  const now = c.clock.now();
  await c.tx.db
    .updateTable('inquiry.source')
    .set({
      label: input.label ?? cur.label,
      retired_at:
        input.retired === undefined ? cur.retired_at : input.retired ? (cur.retired_at ?? now) : null,
      version,
    })
    .where('id', '=', cur.id)
    .execute();
  await audit(c.tx, {
    ...c.actor,
    action: 'inquiry_source.updated',
    entityType: 'inquiry_source',
    entityId: cur.id,
    data: { version },
  });
  return { id: cur.id, version };
}

export interface ReferrerRecord {
  id: string;
  contactId: string | null;
  companyId: string | null;
  status: 'active' | 'retired';
  version: number;
}

export async function listReferrers(
  tx: TenantTx,
  page: { after?: string; limit: number },
): Promise<ReferrerRecord[]> {
  let q = tx.db.selectFrom('inquiry.referrer').selectAll().orderBy('id').limit(page.limit);
  if (page.after) q = q.where('id', '>', page.after);
  return (await q.execute()).map((r) => ({
    id: r.id,
    contactId: r.contact_id,
    companyId: r.company_id,
    status: r.status,
    version: r.version,
  }));
}

export async function getReferrer(tx: TenantTx, id: string): Promise<ReferrerRecord | undefined> {
  if (!isUuid(id)) return undefined;
  const r = await tx.db.selectFrom('inquiry.referrer').selectAll().where('id', '=', id).executeTakeFirst();
  return r
    ? { id: r.id, contactId: r.contact_id, companyId: r.company_id, status: r.status, version: r.version }
    : undefined;
}

/** Retire a Referrer (it gets no new credit; past credit stays) or make it active again. */
export async function setReferrerStatus(
  c: InquiryCtx,
  id: string,
  input: { status: 'active' | 'retired'; expectedVersion?: number },
): Promise<{ id: string; version: number }> {
  const cur = isUuid(id)
    ? await c.tx.db
        .selectFrom('inquiry.referrer')
        .selectAll()
        .where('id', '=', id)
        .forUpdate()
        .executeTakeFirst()
    : undefined;
  if (!cur) throw new ProblemError('not_found');
  checkVersion(input.expectedVersion, cur.version);
  const version = cur.version + 1;
  await c.tx.db
    .updateTable('inquiry.referrer')
    .set({ status: input.status, version })
    .where('id', '=', cur.id)
    .execute();
  await audit(c.tx, {
    ...c.actor,
    action: 'referrer.updated',
    entityType: 'referrer',
    entityId: cur.id,
    data: { version, status: input.status },
  });
  return { id: cur.id, version };
}

export interface StageChangeRecord {
  id: string;
  fromStageId: string | null;
  /** null once the stage was deleted (PADR-107): the labels then keep the names */
  toStageId: string | null;
  fromStageLabel: string | null;
  toStageLabel: string | null;
  lostReasonLabel: string | null;
  outcome: Outcome;
  outcomeReason: 'explicit' | 'inactivity' | 'automation' | null;
  lostReasonId: string | null;
  origin: string;
  changedAt: Date;
}

/** The stage moves of one Inquiry, oldest first. */
export async function listStageHistory(tx: TenantTx, inquiryId: string): Promise<StageChangeRecord[]> {
  if (!isUuid(inquiryId)) return [];
  const rows = await tx.db
    .selectFrom('inquiry.stage_change')
    .selectAll()
    .where('inquiry_id', '=', inquiryId)
    .orderBy('changed_at')
    .orderBy('id')
    .execute();
  return rows.map((r) => ({
    id: r.id,
    fromStageId: r.from_stage_id,
    toStageId: r.to_stage_id,
    fromStageLabel: r.from_stage_label,
    toStageLabel: r.to_stage_label,
    lostReasonLabel: r.lost_reason_label,
    outcome: r.outcome,
    outcomeReason: r.outcome_reason,
    lostReasonId: r.lost_reason_id,
    origin: r.origin,
    changedAt: r.changed_at,
  }));
}
