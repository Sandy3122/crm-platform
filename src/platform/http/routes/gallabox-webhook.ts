// Gallabox webhook receiver (PADR-081 item 5; M4-03). `POST /webhooks/gallabox/:token`.
//
// Order matters and is the point of this file:
//   1 the path token is checked FIRST, in an onRequest hook, before the body is read: its SHA-256 digest is looked up in
//     the routing table. A wrong, unknown or rotated token answers one uniform 401, reads no body and stores nothing;
//   2 the body is read up to a fixed cap (WEBHOOK_BODY_CAP_BYTES) and only then parsed;
//   3 the connection and the tenant come from the token's route, never from the payload;
//   4 each event is checked for authenticity (account and channel, own message, listed template) before it is stored;
//     a status event for one of THIS connection's own attempts, to the same recipient, is applied at once through the
//     send path (never backwards; M4 review M1); a `failed` one also queues a reconcile read of the connection's
//     statuses (the verdict's `readBack` advice, honoured where the change matters most). In maintenance it is kept and applied
//     when that ends (M12-02d, inbound/delivery-notice.ts); the provider gets the same answer;
//   5 anything that fails a check, or that is not understood, is PARKED with keyed hashes only, never dropped;
//   6 a duplicate message id creates nothing; the answer is a fast 200 and the work happens later;
//   7 M15-S5: a connection still waiting for its first message (saved without the channel claim: no template proved the
//     channel) stores an accepted message but does not process it; after the commit the message, which came through
//     THIS connection's token with its account and channel ids, confirms the channel (`confirmChannelOnFirstMessage`),
//     and only then is what was stored processed. A refused claim keeps it waiting; the log line has codes only.
// Nothing from the body, the token or the ids is ever written to a log.
import type { FastifyInstance, FastifyRequest } from 'fastify';
import type { Clock } from '../../clock/index.ts';
import type { Database } from '../../db/index.ts';
import { applyDeliveryNotice, holdDeliveryNotice } from '../../inbound/delivery-notice.ts';
import { parkNotification, resolveRoute, storeInboxEntry } from '../../inbound/index.ts';
import { enqueueInboxProcessing, INBOUND_PROCESS_KIND } from '../../inbound/process.ts';
import { lockSender, senderOf } from '../../inbound/raw-messages.ts';
import type { BoundLogger } from '../../log/index.ts';
import {
  type ConnectionFacts,
  channelClaimedIn,
  checkInbound,
  confirmChannelOnFirstMessage,
  parkedEvent,
  parseGallaboxInbound,
  WEBHOOK_BODY_CAP_BYTES,
  webhookTokenDigest,
} from '../../messaging/index.ts';
import { parkedIdentifier } from '../../messaging/limits.ts';
import type { SendPath } from '../../messaging/send.ts';
import { hasMessagingChecks, scheduleTemplateSync } from '../../messaging/templates.ts';
import { lifecycleLock } from '../../tenancy/lifecycle-lock.ts';
import { tenantStandingIn } from '../../tenancy/suspension.ts';
import type { WorkRegistry } from '../../work/index.ts';
import { ProblemError } from '../problems.ts';
import type { RateLimiter } from '../rate-limit.ts';

export const GALLABOX_WEBHOOK_PATH = '/webhooks/gallabox/:token';
const sqlState = (e: unknown): string => {
  const code = (e as { code?: unknown } | null)?.code;
  return typeof code === 'string' && /^[0-9A-Z]{5}$/.test(code) ? code : 'error';
};
const MIN_KEY_LENGTH = 16;
const MAX_PAYLOAD_BYTES = 60_000; // the inbox payload limit is 64 KiB of stored bytes, not characters
const TOKEN_SHAPE = /^[A-Za-z0-9_-]{43}$/; // 256 bits, base64url: anything else cannot be one of ours

interface Resolved {
  readonly routeId: string;
  readonly tenantId: string;
  readonly digest: string;
}
const resolved = new WeakMap<FastifyRequest, Resolved>();

/** The send path's two delivery functions (the runtime's one send path; M4 review M1). */
export type DeliveryStatusPort = Pick<SendPath, 'matchesAttempt' | 'applyDeliveryStatus'>;

export function registerGallaboxWebhookRoute(
  app: FastifyInstance,
  deps: {
    db: Database;
    log: BoundLogger;
    clock: Clock;
    registry: WorkRegistry;
    limiter: RateLimiter;
    /** The platform's key for the hashes kept with a parked notification (at least 16 characters). */
    parkKey: string;
    /**
     * The send path's delivery functions: a status event for one of this connection's own attempts (same provider id,
     * same recipient) is applied at once (never backwards, a duplicate changes nothing). Absent: every status event is
     * parked and the reconcile reads statuses back, as before.
     */
    delivery?: DeliveryStatusPort;
  },
): void {
  const { db, log, clock, registry, limiter, parkKey, delivery } = deps;
  if (parkKey.length < MIN_KEY_LENGTH) throw new Error('gallabox webhook park key is missing or too short');
  registry.get(INBOUND_PROCESS_KIND);
  // a Template.Status event is a reason to read the templates back at once (M4-06); a registry without the connection
  // checks (they are registered at the composition root with their ports) keeps parking it, as before
  const syncOnTemplateEvent = hasMessagingChecks(registry);

  // A child scope, so the raw-body parser and the smaller cap apply to this route only.
  void app.register(async (scope) => {
    scope.addContentTypeParser(
      'application/json',
      { parseAs: 'buffer', bodyLimit: WEBHOOK_BODY_CAP_BYTES },
      (_r, body, done) => done(null, body),
    );

    // 1. the token, before any body is read
    scope.addHook('onRequest', async (req) => {
      const token = (req.params as { token?: unknown } | undefined)?.token;
      // a stranger's guesses cost a database read each: one bucket per source address, before the lookup
      limiter.preAuth(req.ip, 'gallabox_token');
      const digest =
        typeof token === 'string' && TOKEN_SHAPE.test(token) ? webhookTokenDigest(token) : undefined;
      const route = digest ? await db.withRouter((tx) => resolveRoute(tx, 'gallabox', digest)) : null;
      if (!route || !digest) {
        log.warn('inbound.webhook_rejected', { reason_code: 'bad_token', status_code: 401 });
        throw new ProblemError('unauthenticated');
      }
      resolved.set(req, { routeId: route.routeId, tenantId: route.tenantId, digest });
    });

    scope.post(GALLABOX_WEBHOOK_PATH, async (req, reply) => {
      reply.header('cache-control', 'no-store');
      const ctx = resolved.get(req);
      if (!ctx) throw new ProblemError('unauthenticated'); // cannot happen: the hook sets it or throws
      const raw = req.body;
      if (!Buffer.isBuffer(raw)) throw new ProblemError('bad_request');

      // one bucket per connection: a leaked token cannot spend another connection's share
      try {
        limiter.webhook(`gallabox:${ctx.routeId}`);
      } catch (e) {
        log.warn('inbound.webhook_rate_limited', { reason_code: 'rate_limited', status_code: 429 });
        throw e;
      }

      // 2. parse only now
      let body: unknown;
      try {
        body = JSON.parse(raw.toString('utf8'));
      } catch {
        throw new ProblemError('bad_request');
      }

      // 3 and 4. the connection from the route, then the per-event check
      const event = parseGallaboxInbound(body);
      let matched: string | undefined;
      const outcome = await db.withTenant(ctx.tenantId, async (tx) => {
        // first: a freeze waits for this event, or this event sees the freeze (M12-02d)
        await lifecycleLock(tx, ctx.tenantId, 'shared');
        const conn = await tx.db
          .selectFrom('inbound.whatsapp_connection')
          .select(['id', 'status', 'provider_account_id', 'provider_channel_id'])
          .where((eb) => eb.or([eb('route_id', '=', ctx.routeId), eb('previous_route_id', '=', ctx.routeId)]))
          .executeTakeFirst();
        if (!conn || conn.status === 'removed') return { kind: 'gone' as const };
        const facts: ConnectionFacts = {
          accountId: conn.provider_account_id ?? '',
          channelId: conn.provider_channel_id ?? '',
          // a status event must name one of this connection's own attempts, to the same recipient; without the send
          // path's port it is parked (the reconcile reads statuses back)
          hasMessage: async (providerMessageId) => {
            if (delivery === undefined) return false;
            matched = await delivery.matchesAttempt(tx, {
              connectionId: conn.id,
              providerMessageId,
              recipientDigits: event.kind === 'message_status' ? event.recipientDigits : undefined,
            });
            return matched !== undefined;
          },
          // a template event must name a template this connection has listed (the sync stores the provider's id)
          hasTemplate: async (providerTemplateId) =>
            syncOnTemplateEvent &&
            (await tx.db
              .selectFrom('inbound.whatsapp_template')
              .select('id')
              .where('connection_id', '=', conn.id)
              .where('provider_template_id', '=', providerTemplateId)
              .executeTakeFirst()) !== undefined,
        };
        const verdict = await checkInbound(event, facts);
        if (!verdict.accept) return { kind: 'park' as const, reason: verdict.reason };
        if (event.kind === 'template_status') {
          // never trusted as it stands (readBack): the sync reads the template list back, at once, and applies that
          await scheduleTemplateSync(tx, registry, clock, conn.id, req.id, clock.now());
          await tx.db
            .updateTable('inbound.whatsapp_connection')
            .set({ last_event_at: clock.now() })
            .where('id', '=', conn.id)
            .execute();
          return { kind: 'stored' as const, duplicate: false };
        }
        if (event.kind === 'message_status' && delivery && matched !== undefined) {
          // our own attempt to the same recipient: applied through the one send path, by the attempt's id and
          // connection (never moving backwards, a repeated or late event changes nothing), dated by the provider's time
          const notice = {
            attemptId: matched,
            connectionId: conn.id,
            providerMessageId: event.providerMessageId,
            status: event.status,
            failureCodes: event.failureCodes,
            at: event.at ?? clock.now(),
          };
          let duplicate = false;
          if ((await tenantStandingIn(tx)).maintenance) {
            const held = await holdDeliveryNotice(tx, clock, ctx.routeId, notice);
            duplicate = held.duplicate;
            // also of a paused connection: it is about a message of ours, and applying it asks the provider nothing
            if (!duplicate) await enqueueInboxProcessing(tx, registry, clock, held.id, req.id);
          } else await applyDeliveryNotice(tx, { registry, clock }, delivery, notice, req.id);
          await tx.db
            .updateTable('inbound.whatsapp_connection')
            .set({ last_event_at: clock.now() })
            .where('id', '=', conn.id)
            .execute();
          return { kind: 'stored' as const, duplicate };
        }
        if (event.kind !== 'message_received')
          return { kind: 'park' as const, reason: 'unrecognised' as const };

        const payload =
          Buffer.byteLength(JSON.stringify(body), 'utf8') > MAX_PAYLOAD_BYTES ? { oversize: true } : body;
        // an erasure of this sender running now either sees this message (and blanks it) or has finished before it
        const sender = senderOf(event);
        if (sender) await lockSender(tx, sender.key);
        const entry = await storeInboxEntry(tx, {
          routeId: ctx.routeId,
          system: 'gallabox',
          vendorEventId: event.providerMessageId,
          eventType: 'message',
          payload,
          receivedAt: clock.now(),
        });
        // the time WE received it (never the provider's), for the silence alert
        await tx.db
          .updateTable('inbound.whatsapp_connection')
          .set({ last_event_at: clock.now() })
          .where('id', '=', conn.id)
          .execute();
        // M15-S5: a connection waiting for its first message stores, and processes nothing until the claim is made
        const claimed = await channelClaimedIn(tx, conn.provider_channel_id ?? '');
        // a paused connection still stores; nothing is processed until it is resumed
        if (!entry.duplicate && conn.status === 'active' && claimed)
          await enqueueInboxProcessing(tx, registry, clock, entry.id, req.id);
        return {
          kind: 'stored' as const,
          duplicate: entry.duplicate,
          ...(claimed ? {} : { confirm: conn.id }),
        };
      });

      if (outcome.kind === 'gone') throw new ProblemError('unauthenticated');
      if (outcome.kind === 'stored' && 'confirm' in outcome && outcome.confirm !== undefined) {
        // after the commit (the claim is a crm_connector write, never inside the tenant transaction); a failure here
        // leaves the message stored and the connection waiting: the next message tries again
        const connectionId = outcome.confirm;
        try {
          const done = await confirmChannelOnFirstMessage(
            { db, clock, registry },
            ctx.tenantId,
            connectionId,
          );
          const line = { ref_type: 'whatsapp_connection', ref_id: connectionId, outcome: done };
          if (done === 'refused') log.warn('messaging.channel_confirm_refused', line);
          else if (done === 'claimed') log.info('messaging.channel_confirmed', line);
        } catch (e) {
          log.warn('messaging.channel_confirm_failed', {
            ref_type: 'whatsapp_connection',
            ref_id: connectionId,
            // a SQLSTATE only (never a message: it can quote a row)
            error_code: sqlState(e),
          });
        }
      }
      if (outcome.kind === 'park') {
        const p = parkedEvent(event, outcome.reason as Parameters<typeof parkedEvent>[1], parkKey);
        // a notification that carries no id of its own is identified by a keyed hash of its bytes
        const vendorEventId =
          p.messageIdHash ?? p.templateIdHash ?? parkedIdentifier(raw.toString('utf8'), parkKey);
        await db.withRouter((tx) =>
          parkNotification(tx, {
            system: 'gallabox',
            external_id: ctx.digest,
            vendor_event_id: vendorEventId,
          }),
        );
        // a status event for an id we do not know is expected now and then (it can arrive before our own record of
        // the send, and the reconcile reads statuses back later): info, so a flood of forged ones is still visible
        // without crying wolf; every other parked event stays a warning
        if (event.kind === 'message_status')
          log.info('inbound.webhook_parked', { reason_code: outcome.reason, count: 1 });
        else log.warn('inbound.webhook_parked', { reason_code: outcome.reason, count: 1 });
        return reply.code(200).send({});
      }
      log.info('inbound.webhook_accepted', { count: outcome.duplicate ? 0 : 1 });
      return reply.code(200).send({});
    });
  });
}
