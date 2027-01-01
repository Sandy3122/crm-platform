// The send path's ports (M4-07; PADR-035, 048, 081 items 4 and 6): the composition root's implementations, joining the
// one outbound send path (src/platform/messaging/send.ts) to the contact and task modules, the connection's Location
// map, the outbox table and the secret store. The API and the worker both call `registerSendPath`, so an item the API
// enqueues is a kind the worker runs with the same ports.
//
// Choices (where the plan was silent):
//  * consent, always on the contact point whose number IS the recipient (`to`):
//    - a named Contact must be active and not on a retention hold, for every category (an erased, merged-away or held
//      Contact gets nothing, not even a reminder or a reply);
//    - a named contact point must have the recipient's number, and when a Contact is named too it must be one of the
//      Contact's points; with only a Contact, its point with that number is used; otherwise `recipient_mismatch`;
//    - marketing: with a Contact, `canSendMarketing` (an opted-in WhatsApp point) AND the recipient's point among the
//      opted-in ones (consent on one number does not cover another); with only a point, its marketing opt-in
//      (`effectiveConsent`, which ignores records of erased or merged Contacts; a hold is NOT seen without the
//      Contact); neither is no consent;
//    - transactional (and a reply with a template): refused only by an explicit WhatsApp transactional opt-out on the
//      recipient's point (with no ids given, the tenant's point with that number). A STOP is a marketing opt-out
//      (PADR-048): it does not stop reminders, so the Conversation's opt-out flag is not read here;
//    - `none` (a free-text reply that names its Contact or point): only the two checks above.
//  * outbox: a small tenant table `inbound.message_outbox` (RLS, crm_app only), one row per attempt, deleted when the
//    provider call is over or the send is dropped. The recipient and the text are personal data the database already
//    holds for the Conversation; keeping them in a table keeps them out of the work item, the attempt row and any
//    log. An erasure deletes the person's rows in its own transaction, as crm_app (M12-21, message-erasure.ts;
//    `crm_eraser` has no access to this table). Otherwise a row is bounded by time: the send path deletes the row when the attempt ends (sent, failed, unknown), and the
//    sweep (`messaging.send_sweep`) deletes the row of an attempt whose item never ran and every row past its
//    `expires_at` (the attempt's drop time, at most 7 days when none is given). Backups keep a row until they age out.
//  * staff task: the existing `admin_alert` type (the task module's tenant-admin alert), one per failed attempt
//    (execution key), scoped to the send's Location, with the Booking when it still exists. Title is a fixed code.
//  * alert: an event code with ids and a counter, the Unite pattern (PADR-059).
//  * earliestSendTime (M4-10, PADR-035): deferrable sends only (the send path never asks for a reply or a transactional
//    one). The preferences of every active Contact of the recipient's contact point (or the named Contact), each
//    without one of its own taking the tenant default, then the most restrictive window among them at the send's
//    Location, in its time zone (src/platform/messaging/contact-time.ts says which window wins).
//  * the recipient hash key: derived from the platform's fingerprint root key with a fixed label, so the API and the
//    worker hash alike; with no root key configured (development), a random key per process.
import { createHmac } from 'node:crypto';
import {
  activeContactsForSend,
  canSendMarketing,
  effectiveConsent,
  findPhonePointId,
  getContact,
  getContactPoint,
  listContactPoints,
} from '../modules/contact/index.ts';
import {
  ADMIN_ALERT_TASK_TYPE,
  createTask,
  DEADLINE_TASK_TYPE,
  type TaskCtx,
} from '../modules/task/index.ts';
import type { Clock } from '../platform/clock/index.ts';
import { isProductionEnv } from '../platform/config/index.ts';
import { type Database, sql, type TenantTx } from '../platform/db/index.ts';
import { isUuid } from '../platform/ids.ts';
import { activeChannelClaim } from '../platform/inbound/index.ts';
import type { Logger, MetricsRegistry } from '../platform/log/index.ts';
import {
  earliestByPreference,
  preferencesOf,
  tenantDefaultPreference,
} from '../platform/messaging/contact-time.ts';
import { gallaboxChannelFromSecret } from '../platform/messaging/gallabox.ts';
import { mintMediaLink } from '../platform/messaging/media-link.ts';
import {
  type ConsentCategory,
  createSendPath,
  type OutboxLoaded,
  type SendAlert,
  type SendDeps,
  type StaffTaskRequest,
  sendKind,
  sendMediaKind,
  sendSweepKind,
} from '../platform/messaging/send.ts';
import type { ContactRef, MessagingChannel, OutboundContent } from '../platform/messaging/types.ts';
import { activeHold } from '../platform/retention/index.ts';
import type { Runtime } from '../platform/runtime/index.ts';
import type { SecretStore } from '../platform/secrets/index.ts';
import { requireOutside } from '../platform/tenancy/outside.ts';
import type { WorkRegistry } from '../platform/work/index.ts';

/** A fixed code, never a value. */
class SendPortError extends Error {
  readonly code: string;
  constructor(code: string) {
    super(code);
    this.name = 'SendPortError';
    this.code = code;
  }
}

const OUTBOX_DEFAULT_MS = 7 * 24 * 3_600_000;

/**
 * The platform key of the recipient hash, derived from the fingerprint root key (purpose-separated by its label). The send path
 * derives one key per business from it (M12-06b-F2), so equal numbers in two businesses give different codes.
 */
export function sendRecipientKey(fingerprintRootKey: Buffer | undefined): string | undefined {
  if (!fingerprintRootKey) return undefined;
  return createHmac('sha256', fingerprintRootKey).update('messaging.recipient_hash.v1').digest('hex');
}

export function createSendAlert(o: { logger: Logger; metrics: MetricsRegistry }): (a: SendAlert) => void {
  const counter = o.metrics.counter('messaging_send_alerts_total', ['kind']);
  return (a) => {
    counter.inc({ kind: a.event });
    // the work item's correlation id (or the request's), so the alert joins the item's other log lines
    const log = o.logger.with({ tenantId: a.tenantId, correlationId: a.correlationId });
    if (a.event === 'outcome_unknown')
      log.error('messaging.send_outcome_unknown', {
        ref_type: 'message_attempt',
        ref_id: a.attemptId,
        reason_code: 'outcome_unknown',
      });
    else if (a.event === 'send_failed')
      log.warn('messaging.send_failed', {
        ref_type: 'message_attempt',
        ref_id: a.attemptId,
        reason_code: a.reasonCode ?? 'send_failed',
      });
    else
      log.warn('messaging.send_no_connection', {
        ref_type: 'location',
        ref_id: a.locationId,
        reason_code: 'no_connection',
      });
  };
}

async function canSend(
  tx: TenantTx,
  a: {
    contactPointId?: string;
    contactId?: string;
    category: ConsentCategory;
    connectionId: string;
    senderKey: string;
    to?: ContactRef;
  },
): Promise<boolean | 'recipient_mismatch'> {
  const contactId = a.contactId;
  if (contactId !== undefined) {
    // the Contact may be messaged at all: active (not erased, not merged away) and not held (PADR-042)
    if (!isUuid(contactId)) return false;
    const k = await getContact(tx, contactId);
    if (k?.status !== 'active') return false;
    if (await activeHold(tx, 'contact', contactId)) return false;
  }
  // the recipient's number (E.164); a provider user has none, so no point can be tied to it
  const e164 = a.to?.kind === 'phone' ? `+${a.to.digits}` : undefined;
  // the point the send is checked on: the one whose number is the recipient
  let point: string | undefined;
  if (a.contactPointId !== undefined) {
    const p = isUuid(a.contactPointId) ? await getContactPoint(tx, a.contactPointId) : undefined;
    if (p?.kind !== 'phone' || e164 === undefined || p.value !== e164) return 'recipient_mismatch';
    if (contactId !== undefined && !(await listContactPoints(tx, contactId)).some((x) => x.id === p.id))
      return 'recipient_mismatch';
    point = p.id;
  } else if (contactId !== undefined && e164 !== undefined) {
    const mine = (await listContactPoints(tx, contactId)).find((x) => x.kind === 'phone' && x.value === e164);
    if (!mine) return 'recipient_mismatch';
    point = mine.id;
  }
  if (a.category === 'none') return true;
  if (a.category === 'marketing') {
    if (point === undefined) return false;
    if (contactId !== undefined) {
      // the Contact's own decision (an opted-in WhatsApp point), and the recipient's point is one of the opted-in ones
      const d = await canSendMarketing(tx, contactId, 'whatsapp');
      return d.allowed && d.pointIds.includes(point);
    }
    return (await effectiveConsent(tx, point, 'whatsapp', 'marketing')) === 'opt_in';
  }
  // transactional: refused only by an explicit transactional opt-out on the recipient's point
  const checked = point ?? (e164 !== undefined ? await findPhonePointId(tx, e164) : undefined);
  if (
    checked !== undefined &&
    (await effectiveConsent(tx, checked, 'whatsapp', 'transactional')) === 'opt_out'
  )
    return false;
  return true;
}

const isObj = (v: unknown): v is Record<string, unknown> => typeof v === 'object' && v !== null;

function parsePayload(raw: unknown): OutboxLoaded {
  const p = typeof raw === 'string' ? (JSON.parse(raw) as unknown) : raw;
  if (!isObj(p) || !isObj(p.to) || !isObj(p.content)) throw new SendPortError('outbox_invalid');
  return {
    to: p.to as ContactRef,
    content: p.content as OutboundContent,
    ...(typeof p.senderKey === 'string' ? { senderKey: p.senderKey } : {}),
    ...(typeof p.contactPointId === 'string' ? { contactPointId: p.contactPointId } : {}),
    ...(typeof p.contactId === 'string' ? { contactId: p.contactId } : {}),
  };
}

/**
 * The queued sends to an erased person (M12-21): rows that name one of the Contacts, one of the points that were theirs
 * alone, or a sender key that was. Attempt ids only; the payload is never returned.
 */
export async function outboxAttemptsTo(
  tx: TenantTx,
  p: { contactIds: readonly string[]; pointIds: readonly string[]; keys: readonly string[] },
): Promise<string[]> {
  const r = await sql<{ attempt_id: string }>`
    select attempt_id from inbound.message_outbox
     where payload ->> 'contactId' = any(${[...p.contactIds]}::text[])
        or payload ->> 'contactPointId' = any(${[...p.pointIds]}::text[])
        or payload ->> 'senderKey' = any(${[...p.keys]}::text[])
        or payload #>> '{to,digits}' = any(${[...p.keys]}::text[])`.execute(tx.db);
  return r.rows.map((x) => x.attempt_id);
}

export async function deleteOutboxRows(tx: TenantTx, attemptIds: readonly string[]): Promise<void> {
  if (attemptIds.length > 0)
    await tx.db
      .deleteFrom('inbound.message_outbox')
      .where('attempt_id', 'in', [...attemptIds])
      .execute();
}

export function staffTaskPort(clock: Clock, registry: WorkRegistry) {
  return async (tx: TenantTx, a: StaffTaskRequest): Promise<void> => {
    const c: TaskCtx = {
      tx,
      clock,
      registry,
      actor: { actorType: 'system', actorId: null, correlationId: a.attemptId },
      origin: 'integration',
    };
    if (a.reason === 'visit_moved' && a.bookingId !== null) {
      // The visit still happens, at another time than the queued message says, and the finished workflow run will not
      // remind the patient of the new one: one `deadline` Task per visit and new time (a group visit is ONE Task),
      // due 24 hours before the new start or now (PADR-082 point 4.3: a Task carrying the booking's deadline).
      const b = await tx.db
        .selectFrom('platform.booking')
        .select(['id', 'starts_at'])
        .where('id', '=', a.bookingId)
        .executeTakeFirst();
      if (b) {
        const startsAt = new Date(b.starts_at);
        await createTask(c, {
          typeCode: DEADLINE_TASK_TYPE,
          title: 'visit moved: tell the patient the new time',
          locationId: a.locationId,
          bookingId: b.id,
          dueAt: new Date(Math.max(startsAt.getTime() - 24 * 3_600_000, clock.now().getTime())),
          executionKey: `visit_moved:${b.id}:${startsAt.toISOString()}`,
        });
        return;
      }
    }
    // an unknown outcome is not a failure: the message may be with the patient, and it is never sent again, so the
    // Task asks a person to check rather than to resend (one Task per attempt, by its execution key)
    const unknown = a.reason === 'transactional_outcome_unknown';
    const input = {
      typeCode: ADMIN_ALERT_TASK_TYPE,
      title: unknown
        ? 'whatsapp message may not have arrived: check with the patient'
        : 'whatsapp message failed',
      locationId: a.locationId,
      executionKey: `${unknown ? 'message_unknown' : 'message_failed'}:${a.attemptId}`,
    };
    if (a.bookingId === null) {
      // M16-08f: a message of an automation about a lead names no booking. The lead is found through the run that asked
      // for it: the run id leads the attempt's key, and the run row says which record it is about (never an id cut out
      // of the key for the record itself). One Task on the lead, in its Location, so staff know whom to answer.
      const lead = await leadOfAttempt(tx, a.attemptId);
      if (lead) {
        await createTask(c, {
          ...input,
          typeCode: DEADLINE_TASK_TYPE,
          title: unknown
            ? 'whatsapp message to the customer may not have arrived: check with them'
            : 'whatsapp message to the customer failed: answer them another way',
          inquiryId: lead.id,
          locationId: lead.locationId,
          dueAt: clock.now(),
        });
        return;
      }
    }
    if (a.bookingId !== null) {
      // the Booking is checked before anything is written, so a removed Booking leaves the transaction usable
      const exists = await tx.db
        .selectFrom('platform.booking')
        .select('id')
        .where('id', '=', a.bookingId)
        .executeTakeFirst();
      if (exists) {
        await createTask(c, { ...input, bookingId: a.bookingId });
        return;
      }
    }
    await createTask(c, input);
  };
}

/** The lead an automated send was asked for, through the run named by the attempt's key; undefined: none (or gone). */
async function leadOfAttempt(
  tx: TenantTx,
  attemptId: string,
): Promise<{ id: string; locationId: string } | undefined> {
  const key = (
    await sql<{ idempotency_key: string | null }>`
      select idempotency_key from inbound.message_attempt
       where id = ${attemptId} and workflow_id is not null and booking_id is null`.execute(tx.db)
  ).rows[0]?.idempotency_key;
  // a workflow step's key starts with its run id; anything else is not one (checked before it is used as a uuid)
  const runId = key?.split('|')[0];
  if (runId === undefined || !isUuid(runId)) return undefined;
  const r = await sql<{ id: string; location_id: string }>`
    select i.id, i.location_id
      from platform.workflow_run r
      join inquiry.inquiry i on i.id = r.entity_id
     where r.id = ${runId}::uuid and r.entity_type = 'inquiry'`.execute(tx.db);
  const row = r.rows[0];
  return row ? { id: row.id, locationId: row.location_id } : undefined;
}

/** The channel of a stored connection, from the secret store (the Gallabox client is the only reader of the secret). */
export function channelForPort(clock: Clock, secrets: SecretStore | undefined, gallaboxBaseUrl?: string) {
  return async (connectionId: string, tx: TenantTx): Promise<MessagingChannel> => {
    // M12-19: never in a partner's sandbox, whatever connection row is there. Every work kind that comes here has dropped its
    // item before (`sandbox_tenant`: outsideKind, and runSend for a send); this stops a caller that forgot
    await requireOutside(tx);
    const c = await tx.db
      .selectFrom('inbound.whatsapp_connection')
      .select(['provider', 'status', 'secret_ref', 'provider_account_id', 'provider_channel_id'])
      .where('id', '=', connectionId)
      .executeTakeFirst();
    if (!c || c.status === 'removed') throw new SendPortError('connection_not_found');
    if (
      c.provider !== 'gallabox' ||
      !secrets ||
      !c.secret_ref ||
      !c.provider_account_id ||
      !c.provider_channel_id
    )
      throw new SendPortError('no_channel');
    return gallaboxChannelFromSecret(
      secrets,
      c.secret_ref,
      { accountId: c.provider_account_id, channelId: c.provider_channel_id },
      { clock, ...(gallaboxBaseUrl ? { baseUrl: gallaboxBaseUrl } : {}) },
      tx.tenantId,
    );
  };
}

export interface SendPortOptions {
  clock: Clock;
  registry: WorkRegistry;
  logger: Logger;
  metrics: MetricsRegistry;
  secrets?: SecretStore;
  recipientKey?: string;
  /** the Gallabox base address (tests: the local fake); absent = Gallabox itself */
  gallaboxBaseUrl?: string;
  /** the workflow engine's check of a handed-off step, right before the call (see `SendDeps.stepStillValid`) */
  stepStillValid?: SendDeps['stepStillValid'];
  /** M15-S5: the database, for the router's read of a channel claim (`SendDeps.channelHeldElsewhere`); absent = not asked */
  db?: Database;
  /**
   * M15-IX group B (PADR-111): the platform's public https address (config `http.publicBaseUrl`), the start of the short-lived
   * link a provider fetches a staff file through. Absent (or no `mediaLinkKey`): a file send fails `media_link_unavailable` before
   * the call.
   */
  publicBaseUrl?: string;
  /** M15-IX group B: the media links' server key (`mediaLinkKey` of the files encryption key); absent: no links are made */
  mediaLinkKey?: Buffer;
}

/** The real ports of the send path. */
export function createSendDeps(o: SendPortOptions): SendDeps {
  return {
    registry: o.registry,
    clock: o.clock,
    metrics: o.metrics,
    logger: o.logger,
    channelFor: channelForPort(o.clock, o.secrets, o.gallaboxBaseUrl),
    consent: { canSend },
    locations: {
      connectionForLocation: async (tx, locationId) =>
        (
          await tx.db
            .selectFrom('inbound.connection_location')
            .select('connection_id')
            .where('location_id', '=', locationId)
            .executeTakeFirst()
        )?.connection_id ?? undefined,
    },
    outbox: {
      keep: async (tx, attemptId, p) => {
        const { expiresAt, ...payload } = p;
        await tx.db
          .insertInto('inbound.message_outbox')
          .values({
            attempt_id: attemptId,
            payload: JSON.stringify(payload),
            expires_at: expiresAt ?? new Date(o.clock.now().getTime() + OUTBOX_DEFAULT_MS),
          })
          .execute();
      },
      load: async (tx, attemptId) => {
        const r = await tx.db
          .selectFrom('inbound.message_outbox')
          .select('payload')
          .where('attempt_id', '=', attemptId)
          .executeTakeFirst();
        // "expected record not found" is an error (PADR-019)
        if (!r) throw new SendPortError('outbox_missing');
        return parsePayload(r.payload);
      },
      discard: async (tx, attemptId) => {
        await tx.db.deleteFrom('inbound.message_outbox').where('attempt_id', '=', attemptId).execute();
      },
      purgeExpired: async (tx, now, limit) => {
        // Through the attempt's lock: a row whose attempt an erasure (or a send) holds is left to it. The sweep holds
        // other attempts and must not wait here (M12-21).
        const due = await sql<{ id: string }>`
          select a.id from inbound.message_outbox o
            join inbound.message_attempt a on a.id = o.attempt_id
           where o.expires_at <= ${now}
           order by o.expires_at
           limit ${limit}
             for update of a skip locked`.execute(tx.db);
        if (due.rows.length === 0) return 0;
        const gone = await tx.db
          .deleteFrom('inbound.message_outbox')
          .where(
            'attempt_id',
            'in',
            due.rows.map((r) => r.id),
          )
          .returning('attempt_id')
          .execute();
        return gone.length;
      },
    },
    earliestSendTime: async (contactPointId, now, tx, at) => {
      // no transaction or Location given (a narrower caller): nothing to read, not deferred
      if (!tx || !at || !isUuid(at.locationId)) return now;
      const pointId = contactPointId !== undefined && isUuid(contactPointId) ? contactPointId : undefined;
      const contactId = at.contactId !== undefined && isUuid(at.contactId) ? at.contactId : undefined;
      const ids = await activeContactsForSend(tx, {
        ...(pointId !== undefined ? { contactPointId: pointId } : {}),
        ...(contactId !== undefined ? { contactId } : {}),
      });
      const own = await preferencesOf(tx, ids);
      const fallback = await tenantDefaultPreference(tx);
      // a Contact without a preference of their own follows the tenant default; no active Contact found: the default
      const prefs = own.length === 0 ? [fallback] : own.map((p) => p ?? fallback);
      return earliestByPreference(tx, { locationId: at.locationId, prefs, now });
    },
    staffTask: staffTaskPort(o.clock, o.registry),
    alert: createSendAlert({ logger: o.logger, metrics: o.metrics }),
    ...(o.recipientKey !== undefined ? { recipientKey: o.recipientKey } : {}),
    ...(o.stepStillValid !== undefined ? { stepStillValid: o.stepStillValid } : {}),
    ...(o.db !== undefined ? { channelHeldElsewhere: channelHeldElsewherePort(o.db) } : {}),
    ...(o.publicBaseUrl !== undefined && o.mediaLinkKey !== undefined
      ? { mediaLinks: mediaLinksPort(o.clock, o.publicBaseUrl.replace(/\/+$/, ''), o.mediaLinkKey) }
      : {}),
  };
}

/** M15-IX group B (PADR-111): the one media link helper, in the send item's transaction. */
const mediaLinksPort = (clock: Clock, baseUrl: string, key: Buffer): NonNullable<SendDeps['mediaLinks']> => ({
  mint: (tx, a) => mintMediaLink(tx, clock, { fileKey: a.fileKey, mime: a.mime, baseUrl, key }),
});

/** M15-S5: another tenant holds the channel's active claim; the router's own transaction, through the one claim helper. */
const channelHeldElsewherePort =
  (db: Database) =>
  async (tenantId: string, channelId: string): Promise<boolean> => {
    const holder = await db.withRouter((tx) => activeChannelClaim(tx, channelId));
    return holder !== undefined && holder.tenantId !== tenantId;
  };

/**
 * Registers the send work kind and its cleanup sweep and sets the runtime's send path (the API and the worker call this
 * alike). In production a recipient key is required: the random per-process fallback would give the API and the worker
 * different hashes, so it is refused before anything is registered (development and tests keep the fallback).
 */
export function registerSendPath(runtime: Runtime, o: Omit<SendPortOptions, 'registry'>): SendDeps {
  if (o.recipientKey === undefined && isProductionEnv())
    throw new SendPortError('recipient_key_required_in_production');
  const deps = createSendDeps({
    ...o,
    registry: runtime.registry,
    // a workflow step's send is judged by the engine that handed it off (a visit cancelled or moved while it waited)
    stepStillValid: (tx, a) => runtime.workflow.stepStillValid(tx, a.idempotencyKey),
  });
  runtime.registry.register(sendKind(deps));
  runtime.registry.register(sendMediaKind(deps));
  runtime.registry.register(sendSweepKind(deps));
  runtime.messaging.send = createSendPath(deps);
  return deps; // callers ignore it; the wiring test reads it
}
