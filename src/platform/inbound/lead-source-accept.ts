// Storing a proven delivery of an incoming webhook (M16-05 part 05b; PADR-005, 037, 045, 101), inside the caller's ONE tenant
// transaction, after the route proved the sender (lead-source-proof.ts).
//
//   1 the shared lifecycle lock, and whether the business takes entries (a move that began since the router read: "moving");
//     the source's status is read again here: removed is "gone", paused is "paused";
//   2 a source in `testing`, or an active one asked with `X-Webhook-Test: true`, keeps a TEST: the names and types of the
//     fields (never a name that looks like an e-mail address or a phone number) and, only where the work kind that deletes them
//     after 24 hours is registered, their values. No inbox entry, no lead;
//   3 else the delivery goes to the inbox, byte for byte (`inbound.hosted_submission.raw_body`; the inbox payload stays `{}`),
//     with `inbound.process_inbox` queued and the 30-day purge of bodies armed, in this transaction (B3). Duplicates, first rule
//     that applies:
//       a. the chosen id field: `<source>:id:<HMAC-SHA256 of the value with the source's salt>` (never a plain hash: a business
//          may choose a phone number, M5). The unique index of the inbox decides, also when both arrive together. The same id
//          with OTHER content, or again after the 24 hours the first body's hash is kept (the content can no longer be
//          compared), is stored once per content but not processed and marked `repeat_with_other_content` (event type, B4),
//          for staff to make a lead of or dismiss: a wrongly chosen id field must not swallow leads silently. Storage is
//          bounded as for every delivery: the source's rate limit, 64 KiB, the body deleted at day 30;
//       b. the `webhook-id` of a signed delivery, keyed the same way; the same body within 24 hours is a duplicate too (a tool
//          that sends a message again with a new id);
//       c. the body within a sliding 24 hours: a transaction advisory lock on source and hash, then look, then insert (a fixed
//          window would let two copies through at its edge);
//   4 `last_received_at` at most once a minute, never raising `version` (B8).
// The body and its hash are personal data: nothing here logs, and no error carries a value.
import { createHmac, timingSafeEqual } from 'node:crypto';
import type { Clock } from '../clock/index.ts';
import { sql, type TenantTx } from '../db/index.ts';
import { uuidv7 } from '../ids.ts';
import type { WorkRegistry } from '../work/index.ts';
import { takesFormEntries } from './hosted-form-public.ts';
import { scheduleHostedAnswersPurge } from './hosted-purge.ts';
import { storeInboxEntry } from './index.ts';
import {
  type BodyField,
  type LeadSourceBody,
  readLeadSourceBody,
  storableContentType,
  valueAt,
} from './lead-source-body.ts';
import { looksPersonal } from './lead-source-names.ts';
import { scheduleTestValuesExpiry, testValuesKindRegistered } from './lead-source-test-kind.ts';
import { enqueueInboxProcessing, INBOUND_PROCESS_KIND } from './process.ts';

/** The event type of a delivery that becomes a lead, and of one kept for staff (B4). */
export const LEAD_WEBHOOK_EVENT_TYPE = 'lead.received';
export const REPEAT_EVENT_TYPE = 'repeat_with_other_content';
/** The body rule's window, and how long a body's hash is kept (the purge clears it after this). */
export const BODY_HASH_KEPT_MS = 24 * 3_600_000;
/** test_fields and test_values are each kept under this many bytes of JSON (the table allows 64 KiB) */
const TEST_JSON_MAX = 48 * 1024;
const MINUTE_MS = 60_000;

export type LeadSourceAcceptance =
  | {
      readonly kind: 'stored';
      readonly inboxId: string;
      readonly duplicate: boolean;
      readonly repeat: boolean;
    }
  | { readonly kind: 'tested' }
  | { readonly kind: 'paused' }
  /** removed since the router read: the same answer as an unknown source */
  | { readonly kind: 'gone' }
  /** the business is being moved since the router read */
  | { readonly kind: 'moving' };

export interface LeadSourceDelivery {
  readonly sourceId: string;
  readonly body: Buffer;
  /** the content type as it may be stored (`readDelivery`) */
  readonly contentType: string | null;
  /** the body as read, BEFORE the transaction (`readDelivery`): no lock is held while it is parsed */
  readonly read: LeadSourceBody;
  /** the `webhook-id` of a signed delivery */
  readonly webhookId: string | undefined;
  /** `X-Webhook-Test: true` */
  readonly asTest: boolean;
}

/** Cleans the content type and reads the body: called before the transaction, so no lock waits on the parser (L3). */
export async function readDelivery(
  body: Buffer,
  rawContentType: string | undefined,
): Promise<{ contentType: string | null; read: LeadSourceBody }> {
  const contentType = storableContentType(rawContentType);
  return { contentType, read: await readLeadSourceBody(body, contentType) };
}

const keyed = (salt: Buffer, kind: string, value: Uint8Array | string): Buffer =>
  createHmac('sha256', salt).update(`${kind}:`).update(value).digest();

const jsonBytes = (v: unknown): number => Buffer.byteLength(JSON.stringify(v), 'utf8');

/**
 * The names and types of a test, and its values, each under the cap; personal-looking names left out. How many were left out is
 * kept as a last item `{ hidden: n }` (a count only), so the settings can say so and staff can type such a path by hand (05c).
 */
export function testCapture(fields: readonly BodyField[]): {
  fields: ({ path: string; type: string } | { hidden: number })[];
  values: Record<string, string[]>;
} {
  const kept = fields.filter((f) => !looksPersonal(f.path));
  const hidden = fields.length - kept.length;
  const outFields: ({ path: string; type: string } | { hidden: number })[] = [];
  let fieldBytes = 2 + (hidden > 0 ? jsonBytes({ hidden }) + 1 : 0);
  for (const f of kept) {
    const item = { path: f.path, type: f.type };
    const n = jsonBytes(item) + 1;
    if (fieldBytes + n > TEST_JSON_MAX) break;
    fieldBytes += n;
    outFields.push(item);
  }
  if (hidden > 0) outFields.push({ hidden });
  const values: Record<string, string[]> = Object.create(null);
  let valueBytes = 2;
  for (const f of kept) {
    if (f.values.length === 0) continue;
    const n = jsonBytes(f.path) + jsonBytes(f.values) + 2;
    if (valueBytes + n > TEST_JSON_MAX) break;
    valueBytes += n;
    values[f.path] = [...f.values];
  }
  return { fields: outFields, values: { ...values } };
}

async function touchReceived(tx: TenantTx, sourceId: string, now: Date): Promise<void> {
  await tx.db
    .updateTable('inbound.lead_source')
    .set({ last_received_at: now })
    .where('id', '=', sourceId)
    .where((eb) =>
      eb.or([
        eb('last_received_at', 'is', null),
        eb('last_received_at', '<=', new Date(now.getTime() - MINUTE_MS)),
      ]),
    )
    .execute();
}

/** Whether an entry of this source holds the same body hash, received within the last 24 hours. */
async function sameBodyWithin(tx: TenantTx, sourceId: string, hash: Buffer, now: Date): Promise<boolean> {
  await sql`select pg_advisory_xact_lock(hashtextextended(${`lead-source-body:${sourceId}:${hash.toString('hex')}`}, 0))`.execute(
    tx.db,
  );
  const r = await tx.db
    .selectFrom('inbound.inbox')
    .select('id')
    .where('lead_source_id', '=', sourceId)
    .where('body_hash', '=', hash)
    .where('received_at', '>', new Date(now.getTime() - BODY_HASH_KEPT_MS))
    .limit(1)
    .executeTakeFirst();
  return r !== undefined;
}

export async function acceptLeadSourceDelivery(
  tx: TenantTx,
  deps: { clock: Clock; registry: WorkRegistry; correlationId: string },
  d: LeadSourceDelivery,
): Promise<LeadSourceAcceptance> {
  // the router read is outside this transaction: a move that began since then accepts nothing
  if (!(await takesFormEntries(tx))) return { kind: 'moving' };
  const source = await tx.db
    .selectFrom('inbound.lead_source')
    .select(['id', 'status', 'id_path', 'id_salt'])
    .where('id', '=', d.sourceId)
    .executeTakeFirst();
  if (!source || source.status === 'removed') return { kind: 'gone' };
  if (source.status === 'paused') return { kind: 'paused' };
  const now = deps.clock.now();
  const contentType = d.contentType;
  const body = d.read;
  await touchReceived(tx, source.id, now);

  if (source.status === 'testing' || d.asTest) {
    const capture = testCapture(body.kind === 'read' ? body.fields : []);
    // values only where something deletes them after 24 hours
    const withValues = testValuesKindRegistered(deps.registry);
    await tx.db
      .updateTable('inbound.lead_source')
      .set((eb) => ({
        test_fields: JSON.stringify(capture.fields),
        test_values: withValues ? JSON.stringify(capture.values) : null,
        test_at: now,
        tests_received: eb('tests_received', '+', 1),
      }))
      .where('id', '=', source.id)
      .execute();
    if (withValues)
      await scheduleTestValuesExpiry(tx, deps.registry, deps.clock, source.id, now, deps.correlationId);
    return { kind: 'tested' };
  }

  const salt = Buffer.from(source.id_salt);
  const bodyHash = keyed(salt, 'body', d.body);
  const hex = (b: Buffer) => b.toString('hex');
  const idValue = source.id_path ? valueAt(body, source.id_path) : undefined;
  const base = {
    leadSourceId: source.id,
    system: 'lead_webhook' as const,
    payload: {},
    source: 'webhook' as const,
    receivedAt: now,
    bodyHash,
  };

  let stored: { id: string; duplicate: boolean };
  let repeat = false;
  if (idValue !== undefined) {
    const idKey = keyed(salt, 'id', idValue);
    stored = await storeInboxEntry(tx, {
      ...base,
      vendorEventId: `${source.id}:id:${hex(idKey)}`,
      eventType: LEAD_WEBHOOK_EVENT_TYPE,
    });
    if (stored.duplicate) {
      const first = await tx.db
        .selectFrom('inbound.inbox')
        .select(['body_hash', 'received_at'])
        .where('id', '=', stored.id)
        .executeTakeFirst();
      const firstHash = first?.body_hash ? Buffer.from(first.body_hash) : null;
      // the 24 hours are the first entry's own, whether or not the purge has cleared its hash yet (L4)
      const within =
        first !== undefined && new Date(first.received_at).getTime() > now.getTime() - BODY_HASH_KEPT_MS;
      // a plain duplicate only when the content is the same, or cannot differ (no hash within the 24 hours). Other content, and
      // anything after 24 hours (nothing left to compare with), is kept for staff, never swallowed (B4): once per content
      const same =
        within &&
        (firstHash === null ||
          (firstHash.length === bodyHash.length && timingSafeEqual(firstHash, bodyHash)));
      if (first !== undefined && !same) {
        stored = await storeInboxEntry(tx, {
          ...base,
          vendorEventId: `${source.id}:rp:${hex(idKey)}:${hex(bodyHash)}`,
          eventType: REPEAT_EVENT_TYPE,
        });
        repeat = true;
      }
    }
  } else if (d.webhookId !== undefined) {
    if (await sameBodyWithin(tx, source.id, bodyHash, now)) return dup();
    stored = await storeInboxEntry(tx, {
      ...base,
      vendorEventId: `${source.id}:wh:${hex(keyed(salt, 'webhook', d.webhookId))}`,
      eventType: LEAD_WEBHOOK_EVENT_TYPE,
    });
  } else {
    if (await sameBodyWithin(tx, source.id, bodyHash, now)) return dup();
    stored = await storeInboxEntry(tx, {
      ...base,
      vendorEventId: `${source.id}:b:${uuidv7()}`,
      eventType: LEAD_WEBHOOK_EVENT_TYPE,
    });
  }
  if (stored.duplicate) return { kind: 'stored', inboxId: stored.id, duplicate: true, repeat };

  await tx.db
    .insertInto('inbound.hosted_submission')
    .values({
      inbox_id: stored.id,
      answers: null,
      raw_body: d.body,
      content_type: contentType,
      created_at: now,
    })
    .execute();
  // a repeat waits for staff ("Make a lead" or "Dismiss"); every other entry is processed now
  if (!repeat) await enqueueInboxProcessing(tx, deps.registry, deps.clock, stored.id, deps.correlationId);
  await scheduleHostedAnswersPurge(tx, deps.registry, deps.clock, deps.correlationId);
  return { kind: 'stored', inboxId: stored.id, duplicate: false, repeat };

  function dup(): LeadSourceAcceptance {
    return { kind: 'stored', inboxId: '', duplicate: true, repeat: false };
  }
}

/** What "Try again" did: queued now, already queued or running, or nothing to do (made into a lead or dismissed meanwhile). */
export type LeadWebhookQueueing = 'queued' | 'already_queued' | 'already_done' | 'body_deleted';

/**
 * Queues an unprocessed webhook entry again (the repeat that staff make a lead of; "Try again" of part 05c). The entry is locked,
 * so a double press queues one item; an entry already processed queues nothing, nor one with a live item, nor one whose body
 * is gone (the purge at day 30: processing could only go dead again). Null for an entry that is not a webhook entry of this
 * tenant. In the caller's tenant transaction.
 */
export async function queueLeadWebhookEntry(
  tx: TenantTx,
  deps: { clock: Clock; registry: WorkRegistry },
  inboxId: string,
  correlationId: string,
): Promise<LeadWebhookQueueing | null> {
  const entry = await tx.db
    .selectFrom('inbound.inbox')
    .select(['id', 'processed'])
    .where('id', '=', inboxId)
    .where('system', '=', 'lead_webhook')
    .forUpdate()
    .executeTakeFirst();
  if (!entry) return null;
  if (entry.processed) return 'already_done';
  const live = await tx.db
    .selectFrom('platform.work_item')
    .select('id')
    .where('kind', '=', INBOUND_PROCESS_KIND)
    .where('ref_type', '=', 'inbox_entry')
    .where('ref_id', '=', inboxId)
    .where('state', 'in', ['ready', 'claimed', 'failed'])
    .limit(1)
    .executeTakeFirst();
  if (live) return 'already_queued';
  const body = await tx.db
    .selectFrom('inbound.hosted_submission')
    .select('inbox_id')
    .where('inbox_id', '=', inboxId)
    .where('raw_body', 'is not', null)
    .executeTakeFirst();
  if (!body) return 'body_deleted';
  await enqueueInboxProcessing(tx, deps.registry, deps.clock, inboxId, correlationId);
  return 'queued';
}
