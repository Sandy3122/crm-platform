// WhatsApp threads, consents, contact times and send attempts in the tenant export and its restore (M12-04; PADR-030, 048).
//
// Consent and opt-outs: what the clinic has now stays. The one case where nobody knows which answer is later is a sender's row
// made again after a loss, under another id: then the opt-out wins, and the row is listed.
// Send attempts are history: none is queued, no work item and no outbox row is made. One that was not finished at the export
// ends here, and is listed. In a move the 24-hour window is closed: the new number never got the patient's message.
import { sql, type TenantTx } from '../db/index.ts';
import { type ExportSource, tableSource } from '../export/core.ts';
import { type RestoreAttention, type RestoreSink, sourceOf, tableSink } from '../restore/core.ts';
import { keepConnectionsAsHistory } from './connection.ts';
import { senderOfRow, threadOwners } from './export-threads.ts';
import { RECIPIENT_ERASED } from './send.ts';

/** The error code of an attempt that was still waiting in the export: it was not sent, and nothing sends it any more. */
export const RESTORED_UNSENT = 'restored_unsent';

/**
 * The numbers erased people had alone and no Contact uses, each with the time of its last erasure. It names no column of the exported row, so
 * PostgreSQL works it out once for a page: compared row by row, the time grew with the rows times the erasures. `offset 0` keeps the look-up
 * of each id apart, by its key: joined, or with `kind = 'phone'`, a database without statistics read all points for every erasure. So
 * e-mail addresses are in the list too, and match no key. A Contact's phone is always `+` and digits (check of contact.contact_point), a
 * WhatsApp key the same without the `+`.
 */
const ERASED_NUMBERS = sql`(select jsonb_object_agg(g.value, g.erased_at) from (
  select p.value, max(e.erased_at) as erased_at
    from platform.erasure_ledger e
   cross join lateral unnest(e.related_ids) as r(id)
   cross join lateral (
     select cp.value from contact.contact_point cp
      where cp.id = r.id
        and not exists (select 1 from contact.contact_point_link l where l.contact_point_id = r.id)
     offset 0) p
   where e.entity_type = 'contact'
   group by p.value) g)`;

/**
 * M12-02f: not the number of an erased person whose deletion job has not run yet. The erasure ends in its request, but these two tables are
 * keyed by the number and are emptied by that job, which waits in maintenance and in an offboarding. Left out is what the job
 * will delete: rows from before the erasure, of a number that was the person's alone and that no Contact uses again.
 */
const notErased = (since: string) => sql<boolean>`coalesce(${sql.ref(`t.${since}`)} > (${ERASED_NUMBERS}
  ->> ('+' || ltrim(t.contact_wa_id, '+')))::timestamptz, true)`;

export const messageExportSources: readonly ExportSource[] = [
  tableSource({
    entity: 'whatsapp_conversations',
    table: 'inbound.whatsapp_conversation',
    columns: [
      'id',
      'connection_id',
      'contact_wa_id',
      'sender_kind',
      'conversation_id',
      'last_inbound_at',
      'window_expires_at',
      'opted_out',
      'opted_out_at',
      'first_touch_referral',
      // M16-06a (format 12): when the first message was sent; an older export loads it as null (the click id then ages
      // from created_at)
      'first_touch_at',
      'automation_flagged_at',
      'automation_flag_code',
      'holding_reply_at',
      'created_at',
      'updated_at',
    ],
    where: notErased('created_at'),
  }),
  tableSource({
    entity: 'whatsapp_consents',
    table: 'inbound.whatsapp_consent',
    columns: ['id', 'connection_id', 'contact_wa_id', 'category', 'granted', 'evidence', 'recorded_at'],
    where: notErased('recorded_at'),
  }),
  tableSource({
    entity: 'contact_time_preferences',
    table: 'inbound.contact_time_preference',
    columns: ['contact_id', 'time_window', 'updated_by_membership', 'updated_at'],
    key: [{ column: 'contact_id', type: 'uuid' }],
    where: sql<boolean>`exists (select 1 from contact.contact c where c.id = t.contact_id and c.status <> 'erased')`,
  }),
  tableSource({
    entity: 'contact_time_windows',
    table: 'inbound.contact_time_window',
    columns: ['location_id', 'time_window', 'start_minute', 'end_minute', 'updated_at'],
    key: [
      { column: 'location_id', type: 'uuid' },
      { column: 'time_window', type: 'text' },
    ],
  }),
  tableSource({
    entity: 'message_attempts',
    table: 'inbound.message_attempt',
    columns: [
      'id',
      'connection_id',
      'location_id',
      'booking_id',
      'template_id',
      'workflow_id',
      'wa_conversation_id',
      'category',
      'status',
      'recipient_hash',
      'attempt_no',
      'failure_codes',
      'error_code',
      'idempotency_key',
      'drop_after',
      'status_at',
      'created_at',
      'updated_at',
    ],
  }),
];

const src = (entity: string) => sourceOf(messageExportSources, entity);
const CONNECTION = { column: 'connection_id', table: 'inbound.whatsapp_connection' };
const NAME_A_CONNECTION = ['whatsapp_conversations', 'whatsapp_consents', 'message_attempts'];

/** Before the first batch: every connection these rows name and that is not here gets its history row (connection.ts). */
const withHistory: NonNullable<RestoreSink['before']> = async (db, c) => {
  const { tenantId, exportRows, clock } = c;
  const named = new Set(
    NAME_A_CONNECTION.flatMap((e) => (exportRows.get(e) ?? []).map((r) => r.connection_id)),
  );
  await keepConnectionsAsHistory(
    db,
    clock,
    tenantId,
    (exportRows.get('whatsapp_connections') ?? [])
      .filter((x) => named.has(x.id))
      .map((x) => ({
        id: String(x.id),
        displayPhone: String(x.display_phone),
        createdAt: String(x.created_at),
      })),
    c,
  );
};

const conversations = tableSink(src('whatsapp_conversations'), {
  stage: 6,
  // one thread for each number of a connection: the thread that is here stays
  skipAnyConflict: true,
  requires: [CONNECTION],
});

const conversationSink: RestoreSink = {
  ...conversations,
  before: withHistory,
  // an opt-out is kept for a number in use again, also when the person it came from was erased: only the sender decides
  owners: (exportRows) => {
    const thread = threadOwners(exportRows);
    return (row) => ({
      people: row.opted_out === true ? [] : thread(row.conversation_id).people,
      senders: [senderOfRow(row)],
      at: row.opted_out === true ? row.opted_out_at : row.created_at,
      refusal: row.opted_out === true,
    });
  },
  async load(tx, rows, ctx) {
    // a thread that is not here, or that an erasure emptied, gets no number and no advert linked to it again
    const here = await sql<{ id: string }>`
      select id from conversation.conversation
       where identity_state <> 'detached'
         and id = any(${rows.flatMap((r) => r.conversation_id ?? [])}::uuid[])`.execute(tx.db);
    const threads = new Set(here.rows.map((t) => t.id));
    const closed = (at: unknown): unknown =>
      ctx.move && new Date(String(at)).getTime() > ctx.now.getTime() ? ctx.now.toISOString() : at;
    const loaded = await conversations.load(
      tx,
      rows.map((r) => ({
        ...r,
        window_expires_at: closed(r.window_expires_at),
        ...(threads.has(String(r.conversation_id))
          ? {}
          : { conversation_id: null, first_touch_referral: null, first_touch_at: null }),
      })),
      ctx,
    );
    const out = JSON.stringify(
      rows
        .filter((r) => r.opted_out === true)
        .map((r) => ({
          id: r.id,
          connection_id: r.connection_id,
          contact_wa_id: r.contact_wa_id,
          opted_out_at: r.opted_out_at,
        })),
    );
    // the sender has another row here, made after a loss: nobody knows which answer is later, so the "no" stays
    await sql`
      update inbound.whatsapp_conversation w
         set opted_out = true, opted_out_at = o.opted_out_at, updated_at = ${ctx.now}
        from jsonb_populate_recordset(null::inbound.whatsapp_conversation, ${out}::jsonb) o
       where w.connection_id = o.connection_id and w.contact_wa_id = o.contact_wa_id and w.id <> o.id
         and not w.opted_out`.execute(tx.db);
    // read back, so a second run after a stopped one says the same
    const kept = await sql<{ id: string }>`
      select w.id from inbound.whatsapp_conversation w
        join jsonb_populate_recordset(null::inbound.whatsapp_conversation, ${out}::jsonb) o
          on w.connection_id = o.connection_id and w.contact_wa_id = o.contact_wa_id and w.id <> o.id
         and w.opted_out_at = o.opted_out_at
       order by w.id`.execute(tx.db);
    const ids = kept.rows.map((k) => k.id);
    return {
      ...loaded,
      ...(ids.length > 0 ? { attention: { opt_out_kept: { count: ids.length, ids } } } : {}),
    };
  },
};

/** Dated answers, only added: the newest one decides, so an older "yes" from the export never beats a later "no". */
const consentSink: RestoreSink = {
  ...tableSink(src('whatsapp_consents'), { stage: 7, requires: [CONNECTION] }),
  before: withHistory,
  owners: () => (row) => ({
    people: [],
    // this table does not say which kind of sender it is, so a key of digits only is asked as both
    senders: [
      senderOfRow(row),
      ...(/^\d+$/.test(String(row.contact_wa_id)) ? [senderOfRow({ ...row, sender_kind: 'phone' })] : []),
    ],
    at: row.recorded_at,
    refusal: row.granted === false,
  }),
};

const attempts = tableSink(src('message_attempts'), {
  stage: 7,
  // same provider id or idempotency key: it is the same message, and the row here knows its later state
  skipAnyConflict: true,
  requires: [CONNECTION, { column: 'location_id', table: 'platform.location' }],
  erasedVia: {
    column: 'booking_id',
    entity: 'booking_attendees',
    parentColumn: 'booking_id',
    personColumn: 'contact_id',
    when: 'all',
  },
});

/** How an attempt of the export is stored: one that was not finished ends here, and nothing sends it. */
function ended(row: Record<string, unknown>): Record<string, unknown> {
  if (row.status === 'queued') return { ...row, status: 'failed', error_code: RESTORED_UNSENT };
  // the call to WhatsApp may have gone out: never called "not sent"
  if (row.status === 'pending')
    return {
      ...row,
      status: 'outcome_unknown',
      error_code: row.error_code === RECIPIENT_ERASED ? RECIPIENT_ERASED : 'send_outcome_unknown',
    };
  return row;
}

/** The unfinished attempts of the batch that a person must look at, as they are in the table now (or not loaded). */
async function unfinished(
  tx: TenantTx,
  rows: readonly Record<string, unknown>[],
): Promise<Record<string, RestoreAttention>> {
  const open = rows.filter((r) => r.status === 'queued' || r.status === 'pending');
  if (open.length === 0) return {};
  const list = JSON.stringify(open.map((r) => ({ id: r.id, booking_id: r.booking_id, status: r.status })));
  const r = await sql<{ id: string; status: string; booking_id: string | null; thread: string | null }>`
    select o.id, o.status, o.booking_id, w.conversation_id as thread
      from jsonb_populate_recordset(null::inbound.message_attempt, ${list}::jsonb) o
      left join inbound.message_attempt a on a.id = o.id
      left join inbound.whatsapp_conversation w on w.id = a.wa_conversation_id
     where a.id is null
        or (o.status = 'queued' and a.error_code = ${RESTORED_UNSENT})
        or (o.status = 'pending' and a.status = 'outcome_unknown')
     order by o.id`.execute(tx.db);
  const of = (status: string): RestoreAttention => {
    const ids = r.rows
      .filter((x) => x.status === status)
      .map(
        (x) =>
          `message ${x.id}${x.booking_id ? `  booking ${x.booking_id}` : ''}${x.thread ? `  conversation ${x.thread}` : ''}`,
      );
    return { count: ids.length, ids };
  };
  const [notSent, unknown] = [of('queued'), of('pending')];
  return {
    ...(notSent.count > 0 ? { messages_not_sent: notSent } : {}),
    ...(unknown.count > 0 ? { messages_outcome_unknown: unknown } : {}),
  };
}

const attemptSink: RestoreSink = {
  ...attempts,
  before: withHistory,
  owners: (exportRows) => {
    const thread = threadOwners(exportRows);
    const links = new Map((exportRows.get('whatsapp_conversations') ?? []).map((w) => [w.id as unknown, w]));
    return (row) => {
      const w = links.get(row.wa_conversation_id);
      return {
        people: w ? thread(w.conversation_id).people : [],
        senders: w ? [senderOfRow(w)] : [],
        at: row.created_at,
      };
    };
  },
  async load(tx, rows, ctx) {
    const known = await sql<{ id: string }>`
      select id from inbound.whatsapp_conversation
       where id = any(${rows.flatMap((r) => r.wa_conversation_id ?? [])}::uuid[])
      union all
      select id from inbound.whatsapp_template
       where id = any(${rows.flatMap((r) => r.template_id ?? [])}::uuid[])
      union all
      select id from platform.booking where id = any(${rows.flatMap((r) => r.booking_id ?? [])}::uuid[])
      union all
      select id from platform.workflow where id = any(${rows.flatMap((r) => r.workflow_id ?? [])}::uuid[])`.execute(
      tx.db,
    );
    const here = new Set(known.rows.map((k) => k.id));
    const loaded = await attempts.load(
      tx,
      rows.map((r) => ({
        ...ended(r),
        // an id of something that is not here is cleared, so nothing in this tenant points nowhere
        ...Object.fromEntries(
          ['wa_conversation_id', 'template_id', 'booking_id', 'workflow_id'].map((c) => [
            c,
            here.has(String(r[c])) ? r[c] : null,
          ]),
        ),
      })),
      ctx,
    );
    return { ...loaded, attention: await unfinished(tx, rows) };
  },
};

const preferences = tableSink(src('contact_time_preferences'), {
  stage: 3,
  erasedRefs: ['contact_id'],
  clearOnMove: ['updated_by_membership'],
  where: sql<boolean>`exists (select 1 from contact.contact p where p.id = r.contact_id and p.status <> 'erased')`,
});

const preferenceSink: RestoreSink = {
  ...preferences,
  async load(tx, rows, ctx) {
    // who set it is a detail: a staff member who is gone must not cost the patient the preference
    const here = await sql<{ id: string }>`
      select id from iam.membership
       where id = any(${rows.flatMap((r) => r.updated_by_membership ?? [])}::uuid[])`.execute(tx.db);
    const staff = new Set(here.rows.map((m) => m.id));
    return preferences.load(
      tx,
      rows.map((r) => ({
        ...r,
        updated_by_membership: staff.has(String(r.updated_by_membership)) ? r.updated_by_membership : null,
      })),
      ctx,
    );
  },
};

export const messageRestoreSinks: readonly RestoreSink[] = [
  conversationSink,
  consentSink,
  attemptSink,
  preferenceSink,
  tableSink(src('contact_time_windows'), {
    stage: 1,
    requires: [{ column: 'location_id', table: 'platform.location' }],
  }),
];
