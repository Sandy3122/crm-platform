// Staff act on a webhook lead that could not be made (M16-05 part 05c; PADR-037, 101): "Try again" and "Dismiss". The list and
// the count are lead-attention.ts with the one system `lead_webhook` (one query base, so the two always agree, and their sum with
// the list of Meta leads and website forms is the count of the staff queues).
//
//   * "Try again" queues `inbound.process_inbox` once more for the entry (lead-source-accept.ts `queueLeadWebhookEntry`): the
//     entry is locked, so pressing twice queues one item; an entry with a live item, one made into a lead or dismissed meanwhile,
//     or one whose body is gone (the purge at day 30) queues nothing and says why. The kept bytes are read again with the map
//     of that moment. The source may be paused or removed since: a delivery proven before still becomes a lead.
//   * "Dismiss" closes the entry with the outcome `dismissed` and deletes its body now (it would go at day 30 anyway): the
//     entry leaves the list, a waiting item is dropped, and a running one sees the entry closed when it gets its lock.
//   * Writes of a business in maintenance or suspended never reach here (the pipeline refuses them first).
// Audit rows: ids and codes only.
import { audit } from '../audit/index.ts';
import type { Clock } from '../clock/index.ts';
import type { TenantTx } from '../db/index.ts';
import { isUuid } from '../ids.ts';
import { dropWaiting, type WorkRegistry } from '../work/index.ts';
import { type LeadWebhookQueueing, queueLeadWebhookEntry, REPEAT_EVENT_TYPE } from './lead-source-accept.ts';
import type { LeadSourceActor } from './lead-sources.ts';
import { INBOUND_PROCESS_KIND } from './process.ts';

export type LeadWebhookAction = LeadWebhookQueueing | 'dismissed';

/** At most this many entries are queued again by one "Try all again" of a source. */
export const RETRY_FAILED_MAX = 100;

const auditAs = (
  tx: TenantTx,
  actor: LeadSourceActor,
  action: string,
  inboxId: string,
  sourceId: string | null,
) =>
  audit(tx, {
    actorType: actor.kind,
    actorId: actor.id,
    action: `lead_webhook.${action}`,
    entityType: 'inbox_entry',
    entityId: inboxId,
    correlationId: actor.correlationId,
    data: { lead_source_id: sourceId },
  });

async function sourceOf(tx: TenantTx, inboxId: string): Promise<string | null> {
  const r = await tx.db
    .selectFrom('inbound.inbox')
    .select('lead_source_id')
    .where('id', '=', inboxId)
    .executeTakeFirst();
  return r?.lead_source_id ?? null;
}

/** "Try again". Null for an id that is not a webhook entry of this tenant. */
export async function retryLeadWebhookEntry(
  tx: TenantTx,
  deps: { clock: Clock; registry: WorkRegistry },
  actor: LeadSourceActor,
  inboxId: string,
): Promise<LeadWebhookQueueing | null> {
  if (!isUuid(inboxId)) return null;
  const done = await queueLeadWebhookEntry(tx, deps, inboxId, actor.correlationId);
  if (done === 'queued') await auditAs(tx, actor, 'retried', inboxId, await sourceOf(tx, inboxId));
  return done;
}

/** "Dismiss". Null for an id that is not a webhook entry of this tenant. */
export async function dismissLeadWebhookEntry(
  tx: TenantTx,
  deps: { clock: Clock },
  actor: LeadSourceActor,
  inboxId: string,
): Promise<'dismissed' | 'already_done' | null> {
  if (!isUuid(inboxId)) return null;
  const entry = await tx.db
    .selectFrom('inbound.inbox')
    .select(['id', 'processed', 'lead_source_id'])
    .where('id', '=', inboxId)
    .where('system', '=', 'lead_webhook')
    .forUpdate()
    .executeTakeFirst();
  if (!entry) return null;
  if (entry.processed) return 'already_done';
  const now = deps.clock.now();
  await tx.db.deleteFrom('inbound.hosted_submission').where('inbox_id', '=', entry.id).execute();
  await tx.db
    .updateTable('inbound.inbox')
    .set({ processed: true, processed_at: now, lead_outcome: 'dismissed' })
    .where('id', '=', entry.id)
    .execute();
  await dropWaiting(tx, deps.clock, { kind: INBOUND_PROCESS_KIND, dedupeKey: entry.id, reason: 'dismissed' });
  await auditAs(tx, actor, 'dismissed', entry.id, entry.lead_source_id);
  return 'dismissed';
}

/**
 * "Try all again" after a repair of the map: every unprocessed entry of the source without a live item and with its body (not a
 * repeat with other content: that one waits for a person's choice), at
 * most RETRY_FAILED_MAX, oldest first. Answers how many were queued. The caller found the source in this tenant.
 */
export async function retryFailedOfSource(
  tx: TenantTx,
  deps: { clock: Clock; registry: WorkRegistry },
  actor: LeadSourceActor,
  sourceId: string,
): Promise<number> {
  const rows = await tx.db
    .selectFrom('inbound.inbox as i')
    .innerJoin('inbound.hosted_submission as hs', 'hs.inbox_id', 'i.id')
    .select('i.id')
    .where('i.lead_source_id', '=', sourceId)
    .where('i.system', '=', 'lead_webhook')
    .where('i.processed', '=', false)
    // the same id with other content waits for a person's own choice, one by one
    .where('i.event_type', '<>', REPEAT_EVENT_TYPE)
    .where(({ not, exists, selectFrom }) =>
      not(
        exists(
          selectFrom('platform.work_item as w')
            .select('w.id')
            .where('w.kind', '=', INBOUND_PROCESS_KIND)
            .where('w.ref_type', '=', 'inbox_entry')
            .whereRef('w.ref_id', '=', 'i.id')
            .where('w.state', 'in', ['ready', 'claimed', 'failed']),
        ),
      ),
    )
    .orderBy('i.received_at')
    .orderBy('i.id')
    .limit(RETRY_FAILED_MAX)
    .execute();
  let queued = 0;
  for (const r of rows)
    if ((await queueLeadWebhookEntry(tx, deps, r.id, actor.correlationId)) === 'queued') {
      queued += 1;
      await auditAs(tx, actor, 'retried', r.id, sourceId);
    }
  return queued;
}
