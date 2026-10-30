// Meta webhook receiver (PADR-045). Order matters: the signature is checked over the exact raw bytes BEFORE
// anything is parsed or stored; an invalid one answers 401 and writes nothing. A valid one is routed by Page or
// phone-number id: an unknown id is parked with identifiers only, a known one is stored in that tenant's inbox
// (paused tenants too: processing waits, acceptance never does). The answer is a fast 200; the work happens later.
import type { FastifyInstance } from 'fastify';
import type { Clock } from '../../clock/index.ts';
import type { Database } from '../../db/index.ts';
import { parkNotification, resolveRoute, storeInboxEntry, verifySignature } from '../../inbound/index.ts';
import { enqueueInboxProcessing } from '../../inbound/process.ts';
import type { BoundLogger } from '../../log/index.ts';
import type { WorkRegistry } from '../../work/index.ts';
import { ProblemError } from '../problems.ts';

export const META_WEBHOOK_PATH = '/webhooks/meta';
const MAX_BODY_BYTES = 1_048_576;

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
  return events;
}

export function registerWebhookRoutes(
  app: FastifyInstance,
  deps: { db: Database; log: BoundLogger; clock: Clock; registry?: WorkRegistry; appSecret: string },
): void {
  const { db, log, clock, registry, appSecret } = deps;
  // A child scope, so the raw-body parser applies to webhooks only and never to /v1.
  void app.register(async (scope) => {
    scope.addContentTypeParser(
      'application/json',
      { parseAs: 'buffer', bodyLimit: MAX_BODY_BYTES },
      (_r, body, done) => done(null, body),
    );

    scope.post(META_WEBHOOK_PATH, async (req, reply) => {
      reply.header('cache-control', 'no-store');
      const raw = req.body as Buffer;
      const header = req.headers['x-hub-signature-256'];
      const hex = typeof header === 'string' && header.startsWith('sha256=') ? header.slice(7) : '';
      if (!verifySignature(appSecret, raw, hex)) {
        // nothing from the body is logged or stored
        log.warn('inbound.webhook_rejected', { reason_code: 'bad_signature', status_code: 401 });
        throw new ProblemError('unauthenticated');
      }
      let body: unknown;
      try {
        body = JSON.parse(raw.toString('utf8'));
      } catch {
        throw new ProblemError('bad_request');
      }
      let stored = 0;
      let parked = 0;
      for (const ev of extractEvents(body)) {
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
          });
          // processing is a work item in the same transaction; a vendor retry (duplicate) adds none
          if (registry && !entry.duplicate)
            await enqueueInboxProcessing(tx, registry, clock, entry.id, req.id);
        });
        stored++;
      }
      if (parked > 0) log.warn('inbound.webhook_parked', { count: parked });
      log.info('inbound.webhook_accepted', { count: stored });
      return reply.code(200).send({});
    });
  });
}
