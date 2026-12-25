// Erasure of a Contact (M1-09; PADR-029, 042; 05e §2.3; owner decision 2026-11-06 for the erasure role).
//
// Two steps, both idempotent:
//  1. The decision, in the request's own transaction as crm_app (`eraseContact`): the person and every Contact
//     merged into them (merges can chain) are locked in id order, refused while any is held, and get a ledger entry
//     with the fingerprints of the phones and e-mails that were theirs alone. In the same transaction the identifying
//     data crm_app may change goes: name, date of birth, language and custom values (only "keep for counts" fields
//     stay), contact-point links, search rows, typed-index rows; relationships are revoked (`erased`); open merge
//     proposals are superseded; the feed gets `erased` (ids only). The erasure name sweep runs here, holding the names
//     only in memory, and returns a review list of other records' ids. No business event is emitted. Their raw incoming
//     WhatsApp messages are blanked and their queued messages ended here too (M12-21, `MessageErasurePort`).
//  2. The work (`contact.erasure`, crm_eraser): deletes what crm_app may never delete - the person's consent records, their
//     choices on sharing results with ad platforms (M16-11a) and the contact points nobody uses any more (with their consent
//     records). It refuses an id that is not in the ledger. A retry repeats the same deletes harmlessly, so success is
//     returned without completeIn (the effect runs under another role, in another transaction).
//
// The objection is kept (PADR-042, 05e 120): on a phone or e-mail the person shared with someone who stays, an opt-out
// of theirs becomes a number-level opt-out (source `erasure`), so the family phone still gets no marketing; on their
// own points the fingerprint blocks re-import, and marketing always needs a fresh opt-in. Restores skip ledgered ids
// (`copyBackContacts`), and the search rebuild indexes only live Contacts (`rebuildContactSearch`).
import type { FastifyInstance, FastifyRequest } from 'fastify';
import { audit } from '../../platform/audit/index.ts';
import { exitRunsOfRecord } from '../../platform/automation/records.ts';
import type { Clock } from '../../platform/clock/index.ts';
import { type Database, sql, type TenantTx } from '../../platform/db/index.ts';
import { recordChange } from '../../platform/feed/index.ts';
import { deleteFieldIndexRows, listFieldDefinitions } from '../../platform/fields/index.ts';
import type { Pipeline, PipelineContext } from '../../platform/http/auth.ts';
import { ProblemError } from '../../platform/http/problems.ts';
import { isUuid } from '../../platform/ids.ts';
import type { Grants } from '../../platform/policy/index.ts';
import {
  CONTACT_ERASURE_KIND,
  erasedAmong,
  type FingerprintKeys,
  heldAmong,
  ledgerEntry,
  recordErasure,
} from '../../platform/retention/index.ts';
import { deleteSearchRows, nameSweepReview, viewerFor } from '../../platform/search/index.ts';
import { enqueue, type WorkKind, type WorkRegistry } from '../../platform/work/index.ts';
import { absentProblem, type ContactCtx, getContact } from './commands.ts';
import { deleteExternalRefs } from './external-ref.ts';
import { indexContact } from './search-index.ts';
import { deleteContactTags } from './tags.ts';

export { CONTACT_ERASURE_KIND };
/** what an erased Contact's name becomes (the row stays as the tombstone the 410 answers from) */
export const ERASED_NAME = 'Erased';

/**
 * Another module's part of an erasure (its records about the Contact: Company links, tasks, conversations ...), run
 * in the erasure transaction after the Contact's own steps. Registered at the composition root, never by the
 * platform. Returns counts by kind (audit data), never ids of other people.
 */
export type ErasureHook = (c: ContactCtx, e: { erasedIds: string[] }) => Promise<Record<string, number>>;

/**
 * The person's raw and queued WhatsApp messages (M12-21), kept by the platform and joined here by the composition root
 * (src/app/message-erasure.ts). `lock` runs BEFORE the Contacts are locked: it waits for a message of theirs that is
 * being handled and keeps new ones out until the erasure is over (processing takes its lock before the Contact's, so
 * the order must be the same here). `clear` runs in the same transaction, before the hooks detach the threads.
 */
export interface MessageErasurePort {
  /** which of these numbers have a live WhatsApp thread that is not one of these Contacts' */
  usedByOthers(tx: TenantTx, e: { contactIds: string[]; phones: string[] }): Promise<Set<string>>;
  lock(tx: TenantTx, e: { contactIds: string[]; ownPhones: string[] }): Promise<void>;
  clear(
    c: ContactCtx,
    e: { erasedIds: string[]; ownPhones: string[]; ownPointIds: string[] },
  ): Promise<Record<string, number>>;
}

export interface ErasureResult {
  /** the erased Contacts: the one asked for first, then the ones merged into it */
  erasedIds: string[];
  /** other records whose text may mention the person, for a retention.manage holder to review (never edited) */
  reviewRecordIds: { recordId: string; entityType: string }[];
  /** the review list was cut at one page: more records may mention the person (never silently dropped) */
  reviewTruncated: boolean;
  /**
   * The eraser cannot see every row the name sweep could have matched (M8-12 review, medium M2): they lack a tier
   * permission, or they are scoped to some Locations. The list is incomplete FOR THEM and somebody with the wider
   * reach should look too. Derived from the eraser's own grants only, so it reveals no hidden mention - and it says
   * nothing about whether one exists. The erasure itself is complete either way: the person's own stored data is
   * gone; this is about free text in OTHER records, which nothing edits automatically.
   */
  reviewLimited: boolean;
}

/** The Contact and every Contact merged into it, at any depth. */
async function withMergedAway(tx: TenantTx, id: string): Promise<string[]> {
  const r = await sql<{ id: string }>`
    with recursive chain(id) as (
      select ${id}::uuid
      union
      select k.id from contact.contact k join chain on k.merged_into = chain.id
    ) select id from chain`.execute(tx.db);
  return r.rows.map((x) => x.id);
}

type LockedRow = {
  id: string;
  name: string;
  status: 'active' | 'merged' | 'erased';
  version: number;
  location_id: string | null;
  custom_values: unknown;
};

/**
 * Lock the person and every Contact merged into them, in id order, and check the set did not change while waiting:
 * a merge that commits during the wait adds a duplicate we have not locked, so the set is read again and the
 * locking repeated (the locks already held stay). Gives up with a retryable 409 after a few rounds.
 */
async function lockChain(tx: TenantTx, firstId: string): Promise<{ ids: string[]; locked: LockedRow[] }> {
  for (let round = 0; round < 5; round++) {
    const ids = await withMergedAway(tx, firstId);
    const locked = (await tx.db
      .selectFrom('contact.contact')
      .select(['id', 'name', 'status', 'version', 'location_id', 'custom_values'])
      .where('id', 'in', ids)
      .orderBy('id')
      .forUpdate()
      .execute()) as LockedRow[];
    const again = new Set(await withMergedAway(tx, firstId));
    if (again.size === ids.length && ids.every((i) => again.has(i))) return { ids, locked };
  }
  throw new ProblemError('request_in_progress', undefined, 1);
}

/** One lock per contact point, in id order, so two people sharing a number who are erased at once run one by one. */
async function lockPoints(tx: TenantTx, ids: string[]): Promise<void> {
  const r = await sql<{ id: string }>`
    select contact_point_id as id from contact.contact_point_link where contact_id = any(${ids}::uuid[])
    union
    select contact_point_id from contact.consent where contact_id = any(${ids}::uuid[])
    order by 1`.execute(tx.db);
  for (const { id } of r.rows)
    await sql`select pg_advisory_xact_lock(hashtextextended(${`erasure-point:${tx.tenantId}:${id}`}, 0))`.execute(
      tx.db,
    );
}

/** What these Contacts used: linked points and every point they ever gave consent on; `shared` = somebody else stays on it. */
async function pointsUsedBy(
  tx: TenantTx,
  ids: string[],
  messages: MessageErasurePort | undefined,
): Promise<
  {
    contact_id: string;
    point_id: string;
    kind: 'phone' | 'email';
    value: string;
    linked: boolean;
    shared: boolean;
  }[]
> {
  const others = async (phones: string[]) =>
    messages && phones.length > 0
      ? messages.usedByOthers(tx, { contactIds: ids, phones })
      : new Set<string>();
  const r = await sql<{
    contact_id: string;
    point_id: string;
    kind: 'phone' | 'email';
    value: string;
    linked: boolean;
    shared: boolean;
  }>`
    select x.contact_id, p.id as point_id, p.kind, p.value,
           exists (select 1 from contact.contact_point_link l
                    where l.contact_point_id = p.id and l.contact_id = any(${ids}::uuid[])) as linked,
           exists (select 1 from contact.contact_point_link o
                     join contact.contact k on k.tenant_id = o.tenant_id and k.id = o.contact_id
                    where o.contact_point_id = p.id and k.status = 'active' and not (o.contact_id = any(${ids}::uuid[])))
             as shared
      from (select contact_id, contact_point_id from contact.contact_point_link where contact_id = any(${ids}::uuid[])
            union
            select contact_id, contact_point_id from contact.consent where contact_id = any(${ids}::uuid[])) x
      join contact.contact_point p on p.id = x.contact_point_id
     order by p.id`.execute(tx.db);
  // a number they only gave a consent on (no longer theirs) that somebody else writes from now is shared too, also when
  // that somebody is not a Contact yet (a thread held for staff)
  const theirs = await others(
    r.rows.filter((p) => p.kind === 'phone' && !p.linked && !p.shared).map((p) => p.value),
  );
  return r.rows.map((p) => (!p.linked && theirs.has(p.value) ? { ...p, shared: true } : p));
}

const ownPhonesOf = (points: { kind: string; value: string; shared: boolean }[]): string[] => [
  ...new Set(points.filter((p) => p.kind === 'phone' && !p.shared).map((p) => p.value)),
];

/**
 * Decide and start the erasure of an active Contact (the caller checked retention.manage and visibility).
 * 409 record_merged for a merged id (erase the survivor), 410 record_erased when already erased, 409 record_held
 * while it or a Contact merged into it is held.
 */
export async function eraseContact(
  c: ContactCtx,
  contactId: string,
  opts: {
    keys: FingerprintKeys | undefined;
    grants: Grants;
    /** the Location the caller's permission was checked in; a Contact moved meanwhile answers like an unknown one */
    checkedLocationId?: string | null;
    /** the other modules' parts of the erasure */
    hooks?: ErasureHook[];
    /** raw and queued WhatsApp messages (M12-21); production always sets it (src/app/compose.ts) */
    messages?: MessageErasurePort;
  },
): Promise<ErasureResult> {
  const first = await getContact(c.tx, contactId);
  if (!first) throw new ProblemError('not_found');
  if (first.status === 'merged') throw new ProblemError('record_merged');
  if (first.status === 'erased')
    throw (await ledgerEntry(c.tx, c.clock, 'contact', first.id))
      ? new ProblemError('record_erased')
      : new ProblemError('not_found');

  // the senders first, then the Contacts (see MessageErasurePort); read again below, once everything is locked
  if (opts.messages) {
    const contactIds = await withMergedAway(c.tx, first.id);
    const ownPhones = ownPhonesOf(await pointsUsedBy(c.tx, contactIds, opts.messages));
    await opts.messages.lock(c.tx, { contactIds, ownPhones });
  }
  // lock the person and their merged-away duplicates in id order (the order merge and holds use)
  const { ids, locked } = await lockChain(c.tx, first.id);
  const target = locked.find((r) => r.id === first.id);
  if (!target || target.status !== 'active') throw new ProblemError('not_found');
  if (opts.checkedLocationId !== undefined && target.location_id !== opts.checkedLocationId)
    throw new ProblemError('not_found');
  if ((await heldAmong(c.tx, 'contact', ids)).size > 0) throw new ProblemError('record_held');
  await lockPoints(c.tx, ids);

  // what the person used: linked points and every point they ever gave consent on
  const points = await pointsUsedBy(c.tx, ids, opts.messages);
  const relRows = await c.tx.db
    .selectFrom('contact.relationship')
    .select(['id', 'version', 'revoked_at'])
    .where((w) => w.or([w('from_contact_id', 'in', ids), w('to_contact_id', 'in', ids)]))
    .execute();

  // the erasure name sweep: names in memory only; the review list never includes the erased records themselves
  const names = locked.map((r) => r.name).filter((n) => n !== ERASED_NAME);
  // a Lead's row only repeats its Contact's name (its Contact's own row is in the list), so Leads are left out
  const swept = await nameSweepReview(c.tx, viewerFor(opts.grants, 'contacts.view'), names, {
    excludeEntityTypes: ['inquiry'],
    // the erased Contacts' own rows (the person and the merged-away duplicates) are left out in SQL: they would use
    // up slots of the 50 and are not "other records"
    excludeRecords: { entityType: 'contact', recordIds: ids },
  });
  const reviewRecordIds = swept.records;

  // the objection survives on shared points: the person's newest marketing opt-out there becomes number-level
  const now = c.clock.now();
  const sharedPoints = [...new Set(points.filter((p) => p.shared).map((p) => p.point_id))];
  if (sharedPoints.length > 0) {
    const outs = await sql<{ contact_point_id: string; channel: string }>`
      select distinct n.contact_point_id, n.channel from (
        select distinct on (co.contact_id, co.contact_point_id, co.channel)
               co.contact_point_id, co.channel, co.kind
          from contact.consent co
         where co.contact_id = any(${ids}::uuid[]) and co.contact_point_id = any(${sharedPoints}::uuid[])
           and co.purpose = 'marketing'
         order by co.contact_id, co.contact_point_id, co.channel, co.recorded_at desc, co.kind desc, co.id desc
      ) n where n.kind = 'opt_out'`.execute(c.tx.db);
    if (outs.rows.length > 0)
      await c.tx.db
        .insertInto('contact.consent')
        .values(
          outs.rows.map((o) => ({
            contact_point_id: o.contact_point_id,
            contact_id: null,
            channel: o.channel as 'whatsapp',
            purpose: 'marketing' as const,
            kind: 'opt_out' as const,
            source: 'erasure',
            recorded_by: c.actor.actorId,
            recorded_at: now,
          })),
        )
        .execute();
  }

  // the ledger, with fingerprints of the values that were the person's alone
  const own = points.filter((p) => !p.shared);
  for (const id of ids) {
    // only the person's own points: a shared point survives with the people who still use it
    const mine = points.filter((p) => p.contact_id === id && !p.shared);
    await recordErasure({ tx: c.tx, clock: c.clock, actor: c.actor }, opts.keys, {
      entityType: 'contact',
      recordId: id,
      relatedIds: [...mine.map((p) => p.point_id), ...relRows.map((r) => r.id)],
      ...(id === first.id
        ? {
            phones: [...new Set(own.filter((p) => p.kind === 'phone').map((p) => p.value))],
            emails: [...new Set(own.filter((p) => p.kind === 'email').map((p) => p.value))],
          }
        : {}),
    });
  }

  // anonymize: identifying fields go; source-like data for counts stays (Location, "keep for counts" fields)
  const keep = new Set(
    (await listFieldDefinitions(c.tx, 'contact'))
      .filter((d) => d.erasureClass === 'keep_for_counts')
      .map((d) => d.id),
  );
  for (const r of locked) {
    const values = (r.custom_values ?? {}) as Record<string, unknown>;
    const kept = Object.fromEntries(Object.entries(values).filter(([k]) => keep.has(k)));
    await c.tx.db
      .updateTable('contact.contact')
      .set({
        name: ERASED_NAME,
        date_of_birth: null,
        preferred_language: null,
        custom_values: JSON.stringify(kept) as never,
        status: 'erased',
        // a merged-away duplicate loses its pointer: both are erased, and the ledger keeps both ids
        merged_into: null,
        version: r.version + 1,
        updated_at: now,
      })
      .where('id', '=', r.id)
      .execute();
    await deleteSearchRows(c.tx, 'contact', r.id);
    await deleteFieldIndexRows(c.tx, 'contact', r.id);
    await exitRunsOfRecord(c.tx, c.clock, 'contact', r.id, 'record_erased'); // 05d 117
    await deleteExternalRefs(c.tx, [r.id]);
    await recordChange(c.tx, c.registry, c.clock, {
      entityType: 'contact',
      entityId: r.id,
      entityVersion: r.version + 1,
      op: 'erased',
      origin: c.origin,
      correlationId: c.actor.correlationId,
    });
    await audit(c.tx, { ...c.actor, action: 'contact.erased', entityType: 'contact', entityId: r.id });
    await enqueue(c.tx, c.registry, c.clock, {
      kind: CONTACT_ERASURE_KIND,
      correlationId: c.actor.correlationId,
      refType: 'contact',
      refId: r.id,
    });
  }
  await c.tx.db.deleteFrom('contact.contact_point_link').where('contact_id', 'in', ids).execute();
  // the person's tags go with them (PADR-086 point 6); the tenant's tag DEFINITIONS stay, they are configuration
  await deleteContactTags(c.tx, ids);
  for (const rel of relRows.filter((x) => x.revoked_at === null)) {
    const done = await c.tx.db
      .updateTable('contact.relationship')
      .set((eb) => ({
        revoked_at: now,
        revoked_by: null,
        revoke_reason: 'erased',
        version: eb('version', '+', 1),
        updated_at: now,
      }))
      .where('id', '=', rel.id)
      .where('revoked_at', 'is', null)
      .returning('version')
      .executeTakeFirst();
    if (!done) continue; // revoked by someone else meanwhile
    await recordChange(c.tx, c.registry, c.clock, {
      entityType: 'relationship',
      entityId: rel.id,
      entityVersion: done.version,
      op: 'updated',
      origin: c.origin,
      correlationId: c.actor.correlationId,
    });
  }
  const superseded = await c.tx.db
    .updateTable('contact.merge_request')
    .set((eb) => ({
      status: 'superseded',
      decided_by: null,
      decided_at: now,
      version: eb('version', '+', 1),
    }))
    .where('status', '=', 'proposed')
    .where((w) => w.or([w('loser_id', 'in', ids), w('survivor_id', 'in', ids)]))
    .returning(['id', 'version'])
    .execute();
  for (const m of superseded)
    await audit(c.tx, {
      ...c.actor,
      action: 'contact.merge_superseded',
      entityType: 'merge_request',
      entityId: m.id,
      data: { version: m.version },
    });

  const erasedIds = [first.id, ...ids.filter((i) => i !== first.id).sort()];
  const cleared: Record<string, number> = {};
  const add = (counts: Record<string, number>) => {
    for (const [kind, n] of Object.entries(counts)) cleared[kind] = (cleared[kind] ?? 0) + n;
  };
  if (opts.messages)
    add(
      await opts.messages.clear(c, {
        erasedIds,
        ownPhones: ownPhonesOf(own),
        ownPointIds: [...new Set(own.map((p) => p.point_id))],
      }),
    );
  for (const hook of opts.hooks ?? []) add(await hook(c, { erasedIds }));
  if (Object.keys(cleared).length > 0)
    await audit(c.tx, {
      ...c.actor,
      action: 'contact.erasure_hooks',
      entityType: 'contact',
      entityId: first.id,
      data: Object.fromEntries(Object.entries(cleared).map(([k, n]) => [`cleared_${k}`, n])),
    });
  return { erasedIds, reviewRecordIds, reviewTruncated: swept.truncated, reviewLimited: swept.limited };
}

/** What the erasure role deletes for one erased Contact (idempotent). Exported for tests. */
export async function clearErasedContact(
  db: Database,
  tenantId: string,
  contactId: string,
): Promise<'done' | 'not_in_ledger'> {
  if (!isUuid(contactId)) return 'not_in_ledger';
  return db.withEraser(tenantId, async (tx) => {
    const entry = await tx.db
      .selectFrom('platform.erasure_ledger')
      .select('related_ids')
      .where('entity_type', '=', 'contact')
      .where('record_id', '=', contactId)
      .executeTakeFirst();
    if (!entry) return 'not_in_ledger';
    // only the erased person's own consent records: other people's records on the same number are append-only
    await tx.db.deleteFrom('contact.consent').where('contact_id', '=', contactId).execute();
    // their "yes" or "no" to sharing results with ad platforms (M16-11a): an erased person is never shared anyway
    await tx.db.deleteFrom('contact.ad_sharing').where('contact_id', '=', contactId).execute();
    if (entry.related_ids.length > 0) {
      const unused = sql<boolean>`not exists (select 1 from contact.contact_point_link l where l.contact_point_id = ${sql.ref('contact.contact_point.id')})`;
      const gone = await tx.db
        .selectFrom('contact.contact_point')
        .select(['id', 'kind', 'value'])
        .where('id', 'in', entry.related_ids)
        .where(unused)
        .execute();
      // the number leaves the inbound WhatsApp tables too (they are keyed by the number, not the Contact)
      const waIds = [
        ...new Set(
          gone
            .filter((g) => g.kind === 'phone')
            .flatMap((g) => [g.value.replace(/\D/g, ''), g.value.replace(/[^\d+]/g, '')]),
        ),
      ].filter((w) => w.length > 0);
      if (waIds.length > 0) {
        await tx.db.deleteFrom('inbound.whatsapp_consent').where('contact_wa_id', 'in', waIds).execute();
        await tx.db.deleteFrom('inbound.whatsapp_conversation').where('contact_wa_id', 'in', waIds).execute();
      }
      // a point stays while any consent record (another person's, or the number-level objection) is on it
      const noConsent = sql<boolean>`not exists (select 1 from contact.consent o where o.contact_point_id = ${sql.ref('contact.contact_point.id')})`;
      await tx.db
        .deleteFrom('contact.contact_point')
        .where('id', 'in', gone.map((g) => g.id).concat(['00000000-0000-0000-0000-000000000000']))
        .where(unused)
        .where(noConsent)
        .execute();
    }
    return 'done';
  });
}

/**
 * The erasure work (PADR-049 declarations). Pool d (bulk). It never expires and runs while the tenant is suspended:
 * the tenant decided the erasure, and stopping it would keep a person's data the tenant chose to remove. It holds in
 * maintenance (restores and migrations run then). No Membership re-check: the decision is already in the ledger, and
 * removing the staff member who decided it must not cancel it. Emits no business events.
 */
export function contactErasureKind(db: Database): WorkKind {
  return {
    name: CONTACT_ERASURE_KIND,
    pool: 'd',
    priority: 1,
    orderingKey: 'none',
    expiry: {
      kind: 'never',
      reason: 'a decided erasure must finish; dropping it would keep data the tenant erased',
    },
    pause: { maintenance: 'hold', suspended: 'run' },
    retry: { maxAttempts: 10, baseDelayMs: 30_000, maxDelayMs: 3_600_000 },
    leaseMs: 120_000,
    timeoutMs: 60_000,
    deadLetterOwner: 'platform_operations',
    handler: async (ctx) => {
      const d = await ctx.details();
      if (d.refType !== 'contact' || !d.refId)
        return { status: 'dead', errorCode: 'erasure_without_contact' };
      const r = await clearErasedContact(db, ctx.item.tenantId, d.refId);
      if (r === 'not_in_ledger') return { status: 'dead', errorCode: 'erasure_not_in_ledger' };
      return { status: 'done' };
    },
  };
}

// ---------------------------------------------------------------------------------------------------------
// Restore copy-back and search rebuild (PADR-021 step 4, PADR-029, A7)
// ---------------------------------------------------------------------------------------------------------

/** A Contact row as a restored copy holds it. */
export interface ContactSnapshotRow {
  id: string;
  name: string;
  date_of_birth: string | Date | null;
  preferred_language: string | null;
  location_id: string | null;
  custom_values: unknown;
  status: 'active' | 'merged' | 'erased';
  merged_into: string | null;
  version: number;
  created_at: Date;
  updated_at: Date;
}

/**
 * Copy Contacts back from a restored copy into the live database: rows already live are left alone, and any id in
 * the LIVE erasure ledger is skipped (the restored copy's own ledger is never read). Returns the counts only.
 */
export async function copyBackContacts(
  c: ContactCtx,
  rows: ContactSnapshotRow[],
): Promise<{ copied: number; skippedErased: number; skippedLive: number }> {
  const erased = await erasedAmong(
    c.tx,
    rows.flatMap((r) => [r.id, ...(r.merged_into ? [r.merged_into] : [])]),
  );
  let copied = 0;
  let skippedErased = 0;
  let skippedLive = 0;
  for (const r of rows) {
    if (erased.has(r.id) || (r.merged_into && erased.has(r.merged_into))) {
      skippedErased++;
      continue;
    }
    const ins = await c.tx.db
      .insertInto('contact.contact')
      .values({
        id: r.id,
        name: r.name,
        date_of_birth: r.date_of_birth as never,
        preferred_language: r.preferred_language,
        location_id: r.location_id,
        custom_values: JSON.stringify(r.custom_values ?? {}) as never,
        status: r.status,
        merged_into: r.merged_into,
        version: r.version,
        created_at: r.created_at,
        updated_at: r.updated_at,
      })
      .onConflict((oc) => oc.columns(['tenant_id', 'id']).doNothing())
      .returning('id')
      .executeTakeFirst();
    if (!ins) {
      skippedLive++;
      continue;
    }
    copied++;
    await recordChange(c.tx, c.registry, c.clock, {
      entityType: 'contact',
      entityId: r.id,
      entityVersion: r.version,
      op: 'created',
      origin: 'restore',
      correlationId: c.actor.correlationId,
    });
  }
  // a restore emits no business events (PADR-005)
  return { copied, skippedErased, skippedLive };
}

/**
 * Rebuild the Contacts' search rows from the live database (search is derived data): only active Contacts are
 * indexed, held ones flagged held; erased and merged ones are never indexed. Returns how many were written.
 */
export async function rebuildContactSearch(tx: TenantTx, clock: Clock): Promise<number> {
  await tx.db.deleteFrom('platform.search_entry').where('entity_type', '=', 'contact').execute();
  const rows = await tx.db
    .selectFrom('contact.contact')
    .select('id')
    .where('status', '=', 'active')
    .orderBy('id')
    .execute();
  const erased = await erasedAmong(
    tx,
    rows.map((r) => r.id),
  );
  let n = 0;
  for (const r of rows) {
    if (erased.has(r.id)) continue; // a live row an older copy-back let through is still never indexed
    // the one writer every Contact change uses: name, phone, External References (the Unite PIN), Location, held flag
    await indexContact(tx, clock, r.id);
    n++;
  }
  return n;
}

// ---------------------------------------------------------------------------------------------------------
// Route
// ---------------------------------------------------------------------------------------------------------

export interface ErasureRouteDeps {
  clock: Clock;
  registry: WorkRegistry;
  keys: FingerprintKeys | undefined;
  /** the other modules' parts of an erasure (Company links, tasks, conversations ...) */
  hooks?: ErasureHook[];
  /** raw and queued WhatsApp messages (M12-21) */
  messages?: MessageErasurePort;
}

/** what deciding an erasure needs, all in the Contact's Location */
const NEEDED = ['retention.manage', 'retention_hold.view', 'contacts.view'] as const;

export function registerErasureRoutes(
  app: FastifyInstance,
  pipeline: Pipeline,
  deps: ErasureRouteDeps,
): void {
  const ctxOf = (req: FastifyRequest, p: PipelineContext): ContactCtx => ({
    tx: p.tx,
    clock: deps.clock,
    registry: deps.registry,
    actor: {
      actorType: p.principal.kind === 'membership' ? 'membership' : 'service_client',
      actorId: p.principal.id,
      correlationId: req.id,
    },
    origin: p.principal.kind === 'membership' ? 'user' : 'integration',
  });

  app.post<{ Params: { id: string } }>(
    '/v1/contacts/:id/erasure',
    {
      schema: {
        response: {
          202: {
            type: 'object',
            required: ['erased_ids', 'review_record_ids'],
            properties: {
              erased_ids: { type: 'array', items: { type: 'string' } },
              review_truncated: { type: 'boolean' },
              review_limited: { type: 'boolean' },
              review_record_ids: {
                type: 'array',
                items: {
                  type: 'object',
                  required: ['entity_type', 'record_id'],
                  properties: { entity_type: { type: 'string' }, record_id: { type: 'string' } },
                },
              },
            },
          },
        },
      },
    },
    async (req, reply) => {
      const r = await pipeline.runWrite(req, async (p) => {
        const grants = await p.access.grants();
        if (!NEEDED.every((perm) => grants.hasAny(perm))) throw new ProblemError('forbidden');
        const rec = isUuid(req.params.id) ? await getContact(p.tx, req.params.id) : undefined;
        if (!rec && isUuid(req.params.id) && NEEDED.every((perm) => grants.has(perm)))
          throw await absentProblem(p.tx, deps.clock, grants, req.params.id);
        if (!rec || !NEEDED.every((perm) => grants.has(perm, rec.locationId ?? undefined)))
          throw new ProblemError('not_found');
        const done = await eraseContact(ctxOf(req, p), rec.id, {
          keys: deps.keys,
          grants,
          checkedLocationId: rec.locationId,
          ...(deps.hooks ? { hooks: deps.hooks } : {}),
          ...(deps.messages ? { messages: deps.messages } : {}),
        });
        return {
          status: 202,
          body: {
            erased_ids: done.erasedIds,
            review_record_ids: done.reviewRecordIds.map((x) => ({
              entity_type: x.entityType,
              record_id: x.recordId,
            })),
            review_truncated: done.reviewTruncated,
            review_limited: done.reviewLimited,
          },
        };
      });
      if (r.replayed) reply.header('idempotent-replayed', 'true');
      return reply.code(r.status).send(r.body);
    },
  );
}
