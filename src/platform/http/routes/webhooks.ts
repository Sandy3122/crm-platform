// Meta webhook receiver (PADR-045). Order matters: the signature is checked over the exact raw bytes BEFORE
// anything is parsed or stored; an invalid one answers 401 and writes nothing. A valid one is routed by Page or
// phone-number id: an unknown id is parked with identifiers only, a known one is stored in that tenant's inbox
// (paused tenants too: processing waits, acceptance never does). The answer is a fast 200; the work happens later.
import { createHash, timingSafeEqual } from 'node:crypto';
import type { FastifyInstance } from 'fastify';
import type { Clock } from '../../clock/index.ts';
import type { Database } from '../../db/index.ts';
import { parkNotification, resolveRoute, storeInboxEntry, verifySignature } from '../../inbound/index.ts';
import { enqueueInboxProcessing, INBOUND_PROCESS_KIND } from '../../inbound/process.ts';
import type { BoundLogger } from '../../log/index.ts';
import type { WorkRegistry } from '../../work/index.ts';
import { ProblemError } from '../problems.ts';
import type { RateLimiter } from '../rate-limit.ts';

export const META_WEBHOOK_PATH = '/webhooks/meta';
const MAX_BODY_BYTES = 1_048_576;
const MIN_SECRET_LENGTH = 16;
const MAX_ID_LENGTH = 255; // the database limit on external and vendor event ids
const MAX_PAYLOAD_CHARS = 60_000; // the inbox payload limit is 64 KiB
/** Meta's handshake challenge is an integer (docs/status/META-LEADADS-FACTS.md section 2). */
const CHALLENGE = /^[0-9]{1,64}$/;

/** Constant-time comparison of the verify token (both sides hashed, so the lengths never differ). */
export function verifyTokenMatches(expected: string, given: unknown): boolean {
  if (typeof given !== 'string' || given.length === 0 || given.length > 512) return false;
  const a = createHash('sha256').update(expected, 'utf8').digest();
  const b = createHash('sha256').update(given, 'utf8').digest();
  return timingSafeEqual(a, b);
}
/** Events accepted from one request; more is refused before anything is stored (not checked against Meta's batch size: owner question). */
export const MAX_EVENTS_PER_REQUEST = 2_000;

type System = 'meta_leadgen' | 'whatsapp';

export interface WebhookEvent {
  system: System;
  externalId: string;
  vendorEventId: string;
  eventType: string;
  payload: unknown;
}

const isObj = (v: unknown): v is Record<string, unknown> => typeof v === 'object' && v !== null;
const str = (v: unknown): string | undefined => (typeof v === 'string' && v !== '' ? v : undefined);

/** Turns a Meta notification body into routable events. Unknown shapes give no events (never an error). */
export function extractEvents(body: unknown): WebhookEvent[] {
  if (!isObj(body) || !Array.isArray(body.entry)) return [];
  const events: WebhookEvent[] = [];
  for (const entry of body.entry) {
    if (!isObj(entry) || !Array.isArray(entry.changes)) continue;
    for (const change of entry.changes) {
      if (!isObj(change) || !isObj(change.value)) continue;
      const value = change.value;
      if (change.field === 'leadgen') {
        const pageId = str(value.page_id) ?? str(entry.id);
        const leadId = str(value.leadgen_id);
        if (pageId && leadId)
          events.push({
            system: 'meta_leadgen',
            externalId: pageId,
            vendorEventId: leadId,
            eventType: 'leadgen',
            payload: value,
          });
      } else if (change.field === 'messages') {
        const phoneId = isObj(value.metadata) ? str(value.metadata.phone_number_id) : undefined;
        if (!phoneId) continue;
        // Before this source is ever enabled: storing one of these must take the sender lock first (raw-messages.ts), or
        // a message can arrive in the middle of an erasure of its sender and stay (M12-21).
        for (const m of Array.isArray(value.messages) ? value.messages : []) {
          const id = isObj(m) ? str(m.id) : undefined;
          if (id)
            events.push({
              system: 'whatsapp',
              externalId: phoneId,
              vendorEventId: id,
              eventType: 'message',
              payload: m,
            });
        }
        for (const s of Array.isArray(value.statuses) ? value.statuses : []) {
          const id = isObj(s) ? str(s.id) : undefined;
          const status = isObj(s) ? str(s.status) : undefined;
          if (id && status)
            events.push({
              system: 'whatsapp',
              externalId: phoneId,
              vendorEventId: `${id}:${status}`,
              eventType: 'status',
              payload: s,
            });
        }
      }
    }
  }
  return events.map(boundEvent).filter((e): e is WebhookEvent => e !== null);
}

/** One bad event must not fail the whole batch: ids that cannot be stored are dropped, a huge payload is replaced. */
function boundEvent(ev: WebhookEvent): WebhookEvent | null {
  if (ev.externalId.length > MAX_ID_LENGTH || ev.vendorEventId.length > MAX_ID_LENGTH) return null;
  const size = JSON.stringify(ev.payload).length;
  return size > MAX_PAYLOAD_CHARS ? { ...ev, payload: { oversize: true } } : ev;
}

export function registerWebhookRoutes(
  app: FastifyInstance,
  deps: {
    db: Database;
    log: BoundLogger;
    clock: Clock;
    registry: WorkRegistry;
    appSecret: string;
    /** The subscription handshake's token (M5-03); absent = `GET /webhooks/meta` is not served. */
    verifyToken?: string;
    limiter: RateLimiter;
  },
): void {
  const { db, log, clock, registry, appSecret, limiter, verifyToken } = deps;
  if (verifyToken !== undefined && verifyToken.length < MIN_SECRET_LENGTH)
    throw new Error('webhook verify token is too short');
  // An empty or short secret would let anyone forge a signature; a missing kind would store and never process.
  if (appSecret.length < MIN_SECRET_LENGTH) throw new Error('webhook app secret is missing or too short');
  registry.get(INBOUND_PROCESS_KIND);
  // A child scope, so the raw-body parser applies to webhooks only and never to /v1.
  void app.register(async (scope) => {
    scope.addContentTypeParser(
      'application/json',
      { parseAs: 'buffer', bodyLimit: MAX_BODY_BYTES },
      (_r, body, done) => done(null, body),
    );

    // The subscription handshake (M5-03): Meta sends hub.mode=subscribe, the verify token set in the App Dashboard and
    // an integer challenge, and expects the challenge back. A wrong token is 403 and nothing is stored or echoed.
    if (verifyToken !== undefined)
      scope.get(META_WEBHOOK_PATH, async (req, reply) => {
        reply.header('cache-control', 'no-store');
        // unauthenticated by design (Meta's protocol): limited per address so failures cannot flood the logs
        limiter.preAuth(req.ip, 'meta-verify');
        const q = (req.query ?? {}) as Record<string, unknown>;
        const challenge = q['hub.challenge'];
        if (
          q['hub.mode'] !== 'subscribe' ||
          typeof challenge !== 'string' ||
          !CHALLENGE.test(challenge) ||
          !verifyTokenMatches(verifyToken, q['hub.verify_token'])
        ) {
          log.warn('inbound.webhook_rejected', { reason_code: 'bad_verify_token', status_code: 403 });
          throw new ProblemError('forbidden');
        }
        log.info('inbound.webhook_verified', {});
        return reply.code(200).type('text/plain').send(challenge);
      });

    scope.post(META_WEBHOOK_PATH, async (req, reply) => {
      reply.header('cache-control', 'no-store');
      const raw = req.body;
      const header = req.headers['x-hub-signature-256'];
      const hex = typeof header === 'string' && header.startsWith('sha256=') ? header.slice(7) : '';
      if (!Buffer.isBuffer(raw) || !verifySignature(appSecret, raw, hex)) {
        // nothing from the body is logged or stored
        log.warn('inbound.webhook_rejected', { reason_code: 'bad_signature', status_code: 401 });
        throw new ProblemError('unauthenticated');
      }
      // Only signed traffic reaches the limiter, so a stranger cannot spend the vendor's tokens. A trip is an alert.
      try {
        limiter.webhook(req.ip);
      } catch (e) {
        log.warn('inbound.webhook_rate_limited', { reason_code: 'rate_limited', status_code: 429 });
        throw e;
      }
      let body: unknown;
      try {
        body = JSON.parse((raw as Buffer).toString('utf8'));
      } catch {
        throw new ProblemError('bad_request');
      }
      let stored = 0;
      let parked = 0;
      let skipped = 0;
      const events = extractEvents(body);
      if (events.length > MAX_EVENTS_PER_REQUEST) {
        log.warn('inbound.webhook_rejected', {
          reason_code: 'too_many_events',
          status_code: 400,
          count: events.length,
        });
        throw new ProblemError('bad_request');
      }
      for (const ev of events) {
        try {
          const route = await db.withRouter((tx) => resolveRoute(tx, ev.system, ev.externalId));
          if (!route) {
            await db.withRouter((tx) =>
              parkNotification(tx, {
                system: ev.system,
                external_id: ev.externalId,
                vendor_event_id: ev.vendorEventId,
              }),
            );
            parked++;
            continue;
          }
          await db.withTenant(route.tenantId, async (tx) => {
            const entry = await storeInboxEntry(tx, {
              routeId: route.routeId,
              system: ev.system,
              vendorEventId: ev.vendorEventId,
              eventType: ev.eventType,
              payload: ev.payload,
              receivedAt: clock.now(),
            });
            // processing is a work item in the same transaction; a vendor retry (duplicate) adds none
            if (!entry.duplicate) await enqueueInboxProcessing(tx, registry, clock, entry.id, req.id);
          });
          stored++;
        } catch (e) {
          // A value the database refuses (data or constraint error) would fail on every Meta retry and hold back
          // other tenants' events in the batch: count it and go on. Anything else (database down) is a 500 so
          // Meta retries the whole batch.
          const code = (e as { code?: unknown }).code;
          if (typeof code === 'string' && /^2[23]/.test(code)) skipped++;
          else throw e;
        }
      }
      if (skipped > 0) log.warn('inbound.webhook_event_skipped', { count: skipped });
      if (parked > 0) log.warn('inbound.webhook_parked', { count: parked });
      log.info('inbound.webhook_accepted', { count: stored });
      return reply.code(200).send({});
    });
  });
}
