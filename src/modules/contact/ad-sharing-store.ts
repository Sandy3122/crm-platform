// The one write of contact.ad_sharing (M16-11a), shared by the commands of ad-sharing.ts and by commands.ts (a phone or e-mail
// that leaves a person), which ad-sharing.ts itself imports. Every write of a person's choice takes the same transaction lock
// first, so a check of the person's answer and the write after it cannot be crossed by another write of a choice.
// A "no" is dated the later of now and the person's newest record (it is the newest record even if a clock ran ahead; on equal
// times a "no" wins); a "yes" is dated when it was said, never later than now, so a "no" recorded meanwhile still wins.
// An UNCONFIRMED row (a form's "yes" for a person whose answer was "no") never counts. Every reader that decides reads the rows
// through `countedChoices` (a query) or `COUNTED_CHOICES` (a statement part) below, never the table itself; only the history
// shown to staff, the export and the erasure see every row.
import { type AuditInput, audit } from '../../platform/audit/index.ts';
import type { Clock } from '../../platform/clock/index.ts';
import { sql, type TenantTx } from '../../platform/db/index.ts';
import { uuidv7 } from '../../platform/ids.ts';

export interface AdSharingWriteCtx {
  tx: TenantTx;
  clock: Clock;
  actor: Pick<AuditInput, 'actorType' | 'actorId' | 'correlationId'>;
}

/** The rows that count, as a query to go on from (`select`, `where`, `orderBy`). */
export const countedChoices = (tx: TenantTx) =>
  tx.db.selectFrom('contact.ad_sharing').where('confirmed', '=', true);

/** The same rows as a part of a statement: `from ${COUNTED_CHOICES} a`. */
export const COUNTED_CHOICES = sql`(select * from contact.ad_sharing where confirmed)`;

/** Until commit: one writer of a person's choice at a time (the Contact row locks are taken by the callers). */
export async function lockAdSharing(tx: TenantTx, contactId: string): Promise<void> {
  await sql`select pg_advisory_xact_lock(hashtextextended(${`ad-sharing:${tx.tenantId}:${contactId}`}, 0))`.execute(
    tx.db,
  );
}

/** Appends a row; null: an unconfirmed "yes" of the same delivery (source and evidence) is there already. */
export async function appendAdSharing(
  c: AdSharingWriteCtx,
  i: {
    contactId: string;
    choice: 'yes' | 'no';
    source: string;
    evidenceRef?: string | null;
    recordedBy?: string | null;
    /** when the person said it (a form's own time); only for a "yes" */
    saidAt?: Date;
    /** false: a "yes" kept for staff that does not count (only a "yes") */
    confirmed?: boolean;
  },
): Promise<string | null> {
  await lockAdSharing(c.tx, i.contactId);
  const confirmed = i.choice === 'no' || i.confirmed !== false;
  if (!confirmed) {
    // One per delivery: a repeat of the same delivery (source and evidence) writes no second one. And one per source while it
    // waits: a "yes" of the same source with no counted record written after it (ids are uuidv7, in the order of writing).
    const evidence = i.evidenceRef ?? null;
    const kept = await sql<{ id: string }>`
      select u.id from contact.ad_sharing u
       where u.contact_id = ${i.contactId} and not u.confirmed and u.source = ${i.source}
         and ((${evidence}::text is not null and u.evidence_ref = ${evidence})
              or not exists (select 1 from ${COUNTED_CHOICES} k where k.contact_id = u.contact_id and k.id > u.id))
       limit 1`.execute(c.tx.db);
    if (kept.rows.length > 0) return null;
  }
  const now = c.clock.now();
  let at = i.saidAt !== undefined && i.saidAt < now ? i.saidAt : now;
  if (i.choice === 'no') {
    const last = await countedChoices(c.tx)
      .select(sql<Date | null>`max(recorded_at)`.as('at'))
      .where('contact_id', '=', i.contactId)
      .executeTakeFirst();
    const lastAt = last?.at ? new Date(last.at) : null;
    at = lastAt && lastAt > now ? lastAt : now;
  }
  const id = uuidv7();
  await c.tx.db
    .insertInto('contact.ad_sharing')
    .values({
      id,
      contact_id: i.contactId,
      choice: i.choice,
      source: i.source,
      evidence_ref: i.evidenceRef ?? null,
      recorded_by: i.recordedBy ?? null,
      recorded_at: at,
      confirmed,
    })
    .execute();
  await audit(c.tx, {
    ...c.actor,
    action: confirmed ? `contact.ad_sharing_${i.choice}` : 'contact.ad_sharing_yes_unconfirmed',
    entityType: 'contact',
    entityId: i.contactId,
    data: { record_id: id, source: i.source },
  });
  return id;
}
