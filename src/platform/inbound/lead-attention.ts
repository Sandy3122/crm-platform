// Leads that need attention (M5 close note gap 2, owner item 4): a Meta lead or a website submission that has not
// become a Contact and an Inquiry some time after it arrived. Two kinds of stuck lead, both listed here:
//   * DEAD: processing gave up (no usable phone or e-mail, a Page disconnected before processing, a tenant with no
//     Location, ...): the work item is in the clinic's dead letters (`clinic_needs_attention`) with its error code;
//   * WAITING: processing holds the lead and asks again later (a Page whose token or permission is gone is asked
//     hourly, a failing vendor quick retries then hourly): never dead, so a dead-only list would miss it.
// The list reads the inbox entry (unprocessed, older than a grace period) and the entry's processing work item (the
// item's `ref_id` is the entry). It returns ids, codes and times only: never the answers, the stored payload, a name,
// a phone or an e-mail. A Meta lead id or a website submission id is a vendor or tenant id, so staff can look the lead
// up in Meta's Leads Center or their own website. Runs in the caller's tenant transaction (RLS).
// M16-05: the deliveries of an incoming webhook are leads too (B2): listed and counted with their entry id as the external id
// (the vendor id is a keyed hash, never shown); an entry kept for staff with the same id and other content is listed as
// `repeat_with_other_content`.
import { sql, type TenantTx } from '../db/index.ts';
import type { WorkState } from '../db/schema.ts';
import type { Logger, MetricsRegistry } from '../log/index.ts';

/** Normal processing takes seconds; an entry younger than this is not listed (it is on its way). */
export const ATTENTION_GRACE_MS = 15 * 60_000;
export const ATTENTION_PAGE = 100;
const PROCESS_KIND = 'inbound.process_inbox';

/** The systems whose entries are leads (M16-05: and the deliveries of an incoming webhook). */
export type LeadSystem = 'meta_leadgen' | 'hosted_form' | 'lead_webhook';
export const LEAD_SYSTEMS: readonly LeadSystem[] = ['meta_leadgen', 'hosted_form', 'lead_webhook'];
/** M16-05: a webhook entry stored for staff, not processed (the same id with other content): its reason */
const REPEAT_EVENT_TYPE = 'repeat_with_other_content';

export type AttentionStatus = 'needs_action' | 'waiting' | 'in_progress' | 'unknown';

export interface LeadAttentionItem {
  readonly inboxId: string;
  readonly system: LeadSystem;
  readonly routeId: string | null;
  readonly hostedFormId: string | null;
  /** M16-05: the incoming webhook it came through */
  readonly leadSourceId: string | null;
  /**
   * Meta's lead id, or the website's submission id (a hosted entry is stored as `<form id>:<submission id>`). For an incoming
   * webhook the entry's own id: its vendor id is a keyed hash and is never shown (M5).
   */
  readonly externalId: string;
  readonly arrivedBy: 'webhook' | 'sweep' | 'hosted_form';
  readonly receivedAt: Date;
  readonly status: AttentionStatus;
  /** the processing's last error code (an id-free code), null when it has none */
  readonly reason: string | null;
  /** when a waiting lead is tried again; null otherwise */
  readonly nextTryAt: Date | null;
  /**
   * M16-05: when the kept body (an incoming webhook's bytes, a website form's answers) was stored; null once it is gone (made
   * into records, or deleted at day 30). The purge deletes it HOSTED_ANSWERS_TTL_DAYS after this.
   */
  readonly bodyStoredAt: Date | null;
}

export interface LeadAttentionPage {
  readonly items: readonly LeadAttentionItem[];
  /** every stuck lead of the tenant, also beyond this page */
  readonly total: number;
}

function statusOf(state: WorkState | null): AttentionStatus {
  switch (state) {
    case 'dead':
      return 'needs_action';
    // the queue does not retry an unknown outcome by itself: a person must look (the inbox kind never makes one today)
    case 'outcome_unknown':
      return 'needs_action';
    case 'ready':
    case 'failed':
      return 'waiting';
    case 'claimed':
      return 'in_progress';
    default:
      // no processing item (it should not happen: it is enqueued with the entry), or a finished one on an entry that
      // is still unprocessed: listed, never hidden
      return 'unknown';
  }
}

function externalIdOf(system: string, vendorEventId: string, inboxId: string): string {
  if (system === 'lead_webhook') return inboxId;
  if (system !== 'hosted_form') return vendorEventId;
  const at = vendorEventId.indexOf(':');
  return at >= 0 ? vendorEventId.slice(at + 1) : vendorEventId;
}

type Row = {
  id: string;
  system: LeadSystem;
  route_id: string | null;
  hosted_form_id: string | null;
  lead_source_id: string | null;
  event_type: string;
  vendor_event_id: string;
  source: 'webhook' | 'sweep' | 'hosted_form';
  received_at: Date;
  state: WorkState | null;
  last_error_code: string | null;
  not_before: Date | null;
  body_stored_at: Date | null;
};

/**
 * The tenant's stuck leads, the dead ones first, then the oldest first (they waited longest). `now` comes from the
 * platform clock; an entry received after `now - ATTENTION_GRACE_MS` is not listed.
 */
/**
 * How many leads are stuck and when the oldest arrived: the same definition as the list (unprocessed, older than the grace
 * period), read from the partial index of unprocessed entries, with no work-item join. The list's `total` is this count.
 */
export async function countLeadsNeedingAttention(
  tx: TenantTx,
  now: Date,
  /** which systems count (default: every lead system; the staff route of M5 keeps its own two until its contract grows) */
  systems: readonly LeadSystem[] = LEAD_SYSTEMS,
): Promise<{ total: number; oldestReceivedAt: Date | null }> {
  const cutoff = new Date(now.getTime() - ATTENTION_GRACE_MS);
  const r = await sql<{ n: string; oldest: Date | null }>`
    select count(*)::text as n, min(received_at) as oldest
      from inbound.inbox
     where not processed
       and system in (${sql.join([...systems])})
       and received_at < ${cutoff}`.execute(tx.db);
  return {
    total: Number(r.rows[0]?.n ?? 0),
    oldestReceivedAt: r.rows[0]?.oldest ? new Date(r.rows[0].oldest) : null,
  };
}

export async function listLeadsNeedingAttention(
  tx: TenantTx,
  now: Date,
  /** `inboxId`: only that entry, by the same rules (M16-05: one stuck webhook lead read by staff); `total` is then 0 or 1 */
  opts: { limit?: number; systems?: readonly LeadSystem[]; inboxId?: string } = {},
): Promise<LeadAttentionPage> {
  const systems = opts.systems ?? LEAD_SYSTEMS;
  const limit = Math.min(Math.max(opts.limit ?? ATTENTION_PAGE, 1), ATTENTION_PAGE);
  const cutoff = new Date(now.getTime() - ATTENTION_GRACE_MS);
  // The unprocessed entries come from the partial index `inbox_unprocessed`; each one's latest processing item is found
  // in ONE pass over the tenant's inbox work items (isolation review M2: a lookup per entry read every work item of
  // the tenant once per stuck entry: 11 s on 300 entries and 20k items, 44 ms this way). A partial index on
  // (tenant_id, ref_id) for inbox items is the lasting fix, when the work-item table grows (owner list).
  const r = await sql<Row>`
    with stuck as (
      select i.id, i.system, i.route_id, i.hosted_form_id, i.lead_source_id, i.event_type, i.vendor_event_id, i.source,
             i.received_at, hs.created_at as body_stored_at
        from inbound.inbox i
        left join inbound.hosted_submission hs on hs.inbox_id = i.id
       where not i.processed
         and i.system in (${sql.join([...systems])})
         and i.received_at < ${cutoff}
         ${opts.inboxId === undefined ? sql`` : sql`and i.id = ${opts.inboxId}`}
    ),
    latest as (
      select distinct on (wi.ref_id) wi.ref_id, wi.state, wi.last_error_code, wi.not_before
        from platform.work_item wi
       where wi.kind = ${PROCESS_KIND}
         and wi.ref_type = 'inbox_entry'
         and wi.ref_id in (select id from stuck)
       order by wi.ref_id, wi.created_at desc
    )
    select s.*, w.state, w.last_error_code, w.not_before
      from stuck s
      left join latest w on w.ref_id = s.id
     order by (w.state in ('dead', 'outcome_unknown')) desc nulls last, s.received_at asc, s.id asc
     limit ${limit}`.execute(tx.db);
  const total =
    opts.inboxId === undefined ? (await countLeadsNeedingAttention(tx, now, systems)).total : r.rows.length;
  return {
    items: r.rows.map((x) => {
      // a repeat with other content has no processing item: it waits for staff, by its own reason
      const repeat = x.system === 'lead_webhook' && x.event_type === REPEAT_EVENT_TYPE && x.state === null;
      const status = repeat ? 'needs_action' : statusOf(x.state);
      return {
        inboxId: x.id,
        system: x.system,
        routeId: x.route_id,
        hostedFormId: x.hosted_form_id,
        leadSourceId: x.lead_source_id,
        externalId: externalIdOf(x.system, x.vendor_event_id, x.id),
        arrivedBy: x.source,
        receivedAt: x.received_at,
        status,
        reason: repeat ? REPEAT_EVENT_TYPE : x.last_error_code,
        nextTryAt: status === 'waiting' ? x.not_before : null,
        bodyStoredAt: x.body_stored_at,
      };
    }),
    total,
  };
}

/**
 * Said when an inbox entry's processing is committed as dead (`clinic_needs_attention`): the handler gave up, or its
 * retries ran out (a throw or a timeout). Every inbox entry is meant (a lead, a website submission, a WhatsApp message),
 * because each one in the dead letters needs a person; the list above shows the leads among them. A lead that waits
 * (asked again later) is not said: it is not dead, and the list shows it.
 */
export interface InboxDeadLetterAlert {
  deadLettered(info: { tenantId: string; workItemId: string; reason: string }): void;
}

/** The production alert: one event code on the tenant's log line and one counter; ids and a code only. */
export function inboxDeadLetterAlert(logger: Logger, metrics: MetricsRegistry): InboxDeadLetterAlert {
  const dead = metrics.counter('inbound_inbox_dead_letter_total');
  return {
    deadLettered({ tenantId, workItemId, reason }) {
      dead.inc();
      logger.with({ tenantId, correlationId: workItemId }).warn('inbound.inbox_dead_lettered', {
        ref_type: 'work_item',
        ref_id: workItemId,
        reason_code: reason,
      });
    },
  };
}
