// The send path's ports (M4-07; PADR-035, 048, 081 items 4 and 6): the composition root's implementations, joining the
// one outbound send path (src/platform/messaging/send.ts) to the contact and task modules, the connection's Location
// map, the outbox table and the secret store. The API and the worker both call `registerSendPath`, so an item the API
// enqueues is a kind the worker runs with the same ports.
//
// Choices (where the plan was silent):
//  * consent: marketing with a Contact uses `canSendMarketing` (active Contact, no retention hold, an opted-in WhatsApp
//    point, and the send's point among them); with only a contact point, the point's marketing opt-in
//    (`effectiveConsent`, which ignores records of erased or merged Contacts; a hold is NOT seen without the Contact);
//    neither is no consent.
//    Transactional passes unless the platform's own opt-out flag (the Conversation's, set by STOP) is set or the
//    contact point has a WhatsApp transactional opt-out. A reply needs no consent (the send path does not ask).
//  * outbox: a small tenant table `inbound.message_outbox` (RLS, crm_app only), one row per attempt, deleted when the
//    provider call is over or the send is dropped. The recipient and the text are personal data the database already
//    holds for the Conversation; keeping them in a table keeps them out of the work item, the attempt row and any
//    log, and a tenant's erasure and backup rules cover them. `expires_at` lets a later sweep remove a row whose item
//    expired before it ran (not built yet).
//  * staff task: the existing `admin_alert` type (the task module's tenant-admin alert), one per failed attempt
//    (execution key), scoped to the send's Location, with the Booking when it still exists. Title is a fixed code.
//  * alert: an event code with ids and a counter, the Unite pattern (PADR-059).
//  * earliestSendTime: now (the contact-time preference is M4-10).
//  * the recipient hash key: derived from the platform's fingerprint root key with a fixed label, so the API and the
//    worker hash alike; with no root key configured (development), a random key per process.
import { createHmac } from 'node:crypto';
import { canSendMarketing, effectiveConsent } from '../modules/contact/index.ts';
import { ADMIN_ALERT_TASK_TYPE, createTask, type TaskCtx } from '../modules/task/index.ts';
import type { Clock } from '../platform/clock/index.ts';
import type { TenantTx } from '../platform/db/index.ts';
import { isUuid, uuidv7 } from '../platform/ids.ts';
import { getConversation } from '../platform/inbound/index.ts';
import type { Logger, MetricsRegistry } from '../platform/log/index.ts';
import { gallaboxChannelFromSecret } from '../platform/messaging/gallabox.ts';
import {
  createSendPath,
  type OutboxLoaded,
  type SendAlert,
  type SendDeps,
  type StaffTaskRequest,
  sendKind,
} from '../platform/messaging/send.ts';
import type { ContactRef, MessagingChannel, OutboundContent } from '../platform/messaging/types.ts';
import type { Runtime } from '../platform/runtime/index.ts';
import type { SecretStore } from '../platform/secrets/index.ts';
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

/** The key of the recipient hash, derived from the fingerprint root key (purpose-separated by its label). */
export function sendRecipientKey(fingerprintRootKey: Buffer | undefined): string | undefined {
  if (!fingerprintRootKey) return undefined;
  return createHmac('sha256', fingerprintRootKey).update('messaging.recipient_hash.v1').digest('hex');
}

export function createSendAlert(o: { logger: Logger; metrics: MetricsRegistry }): (a: SendAlert) => void {
  const counter = o.metrics.counter('messaging_send_alerts_total', ['kind']);
  return (a) => {
    counter.inc({ kind: a.event });
    const log = o.logger.with({ tenantId: a.tenantId, correlationId: uuidv7() });
    if (a.event === 'outcome_unknown')
      log.error('messaging.send_outcome_unknown', {
        ref_type: 'message_attempt',
        ref_id: a.attemptId,
        reason_code: 'outcome_unknown',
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
    category: 'transactional' | 'marketing';
    connectionId: string;
    senderKey: string;
  },
): Promise<boolean> {
  const point = a.contactPointId !== undefined && isUuid(a.contactPointId) ? a.contactPointId : undefined;
  if (a.category === 'marketing') {
    if (a.contactId !== undefined && isUuid(a.contactId)) {
      // the Contact's own decision: active, no retention hold, an opted-in WhatsApp point (PADR-042, 048)
      const d = await canSendMarketing(tx, a.contactId, 'whatsapp');
      if (!d.allowed) return false;
      return point === undefined || d.pointIds.includes(point);
    }
    if (point === undefined) return false;
    return (await effectiveConsent(tx, point, 'whatsapp', 'marketing')) === 'opt_in';
  }
  const conversation = await getConversation(tx, a.connectionId, a.senderKey);
  if (conversation?.optedOut) return false;
  if (point !== undefined && (await effectiveConsent(tx, point, 'whatsapp', 'transactional')) === 'opt_out')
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

function staffTaskPort(clock: Clock, registry: WorkRegistry) {
  return async (tx: TenantTx, a: StaffTaskRequest): Promise<void> => {
    const c: TaskCtx = {
      tx,
      clock,
      registry,
      actor: { actorType: 'system', actorId: null, correlationId: a.attemptId },
      origin: 'integration',
    };
    const input = {
      typeCode: ADMIN_ALERT_TASK_TYPE,
      title: 'whatsapp message failed',
      locationId: a.locationId,
      executionKey: `message_failed:${a.attemptId}`,
    };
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

/** The channel of a stored connection, from the secret store (the Gallabox client is the only reader of the secret). */
export function channelForPort(clock: Clock, secrets: SecretStore | undefined) {
  return async (connectionId: string, tx: TenantTx): Promise<MessagingChannel> => {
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
      { clock },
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
}

/** The real ports of the send path. */
export function createSendDeps(o: SendPortOptions): SendDeps {
  return {
    registry: o.registry,
    clock: o.clock,
    metrics: o.metrics,
    logger: o.logger,
    channelFor: channelForPort(o.clock, o.secrets),
    consent: { canSend },
    locations: {
      connectionForLocation: async (tx, locationId) =>
        (
          await tx.db
            .selectFrom('inbound.connection_location')
            .select('connection_id')
            .where('location_id', '=', locationId)
            .executeTakeFirst()
        )?.connection_id,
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
    },
    earliestSendTime: async (_contactPointId, now) => now,
    staffTask: staffTaskPort(o.clock, o.registry),
    alert: createSendAlert({ logger: o.logger, metrics: o.metrics }),
    ...(o.recipientKey !== undefined ? { recipientKey: o.recipientKey } : {}),
  };
}

/** Registers the send work kind and sets the runtime's send path (the API and the worker call this alike). */
export function registerSendPath(runtime: Runtime, o: Omit<SendPortOptions, 'registry'>): void {
  const deps = createSendDeps({ ...o, registry: runtime.registry });
  runtime.registry.register(sendKind(deps));
  runtime.messaging.send = createSendPath(deps);
}
