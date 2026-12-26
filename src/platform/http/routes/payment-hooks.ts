// The payment providers' callbacks (PADR-097 amendment 1 point 7, 05f §51; M17-12/13): `POST /ops-hooks/razorpay` and
// `POST /ops-hooks/stripe`, served on the PUBLIC API address like the other provider webhooks (outside the ops address and its
// address limit); the signature is the gate. Order matters, as in the Meta receiver (webhooks.ts):
//   1 the signature is checked over the exact raw bytes BEFORE anything is parsed or stored (Razorpay X-Razorpay-Signature;
//     Stripe Stripe-Signature with its 5-minute tolerance); a wrong, missing or stale one answers 401 and stores nothing;
//   2 only signed traffic reaches the rate limiter;
//   3 the event is stored once per provider event id and the business comes from OUR link or subscription row
//     (billing/online.ts acceptProviderEvent); a duplicate or an event we do not act on answers 200 and does nothing more;
//   4 a Stripe charge that arrives before the event naming its subscription answers 503 (nothing stored): Stripe sends it again.
// Nothing from the body, the headers or the ids is written to a log.
import type { FastifyInstance } from 'fastify';
import {
  acceptProviderEvent,
  type PaymentProviderName,
  type ProviderEvent,
  parseRazorpayEvent,
  parseStripeEvent,
  providerHookSecret,
  verifyRazorpaySignature,
  verifyStripeSignature,
} from '../../billing/index.ts';
import type { Clock } from '../../clock/index.ts';
import type { Database } from '../../db/index.ts';
import type { BoundLogger } from '../../log/index.ts';
import type { SecretStore } from '../../secrets/index.ts';
import type { WorkRegistry } from '../../work/index.ts';
import { ProblemError } from '../problems.ts';
import type { RateLimiter } from '../rate-limit.ts';

export const RAZORPAY_HOOK_PATH = '/ops-hooks/razorpay';
export const STRIPE_HOOK_PATH = '/ops-hooks/stripe';
const MAX_BODY_BYTES = 1_048_576;

export function registerPaymentHookRoutes(
  app: FastifyInstance,
  deps: {
    db: Database;
    secrets: SecretStore;
    log: BoundLogger;
    clock: Clock;
    registry: WorkRegistry;
    limiter: RateLimiter;
  },
): void {
  const { db, secrets, log, clock, registry, limiter } = deps;
  // a missing kind would store events that are never processed
  registry.get('billing.provider_event');

  // A child scope, so the raw-body parser applies to these two routes only and never to /v1.
  void app.register(async (scope) => {
    scope.addContentTypeParser(
      'application/json',
      { parseAs: 'buffer', bodyLimit: MAX_BODY_BYTES },
      (_r, body, done) => done(null, body),
    );

    const handle =
      (provider: PaymentProviderName) =>
      async (
        req: { body: unknown; headers: Record<string, string | string[] | undefined>; ip: string },
        reply: { header(k: string, v: string): unknown; code(n: number): { send(b: unknown): unknown } },
      ) => {
        reply.header('cache-control', 'no-store');
        const raw = req.body;
        const secret = await providerHookSecret(db, secrets, provider, clock);
        const signed =
          Buffer.isBuffer(raw) &&
          secret !== null &&
          (provider === 'razorpay'
            ? verifyRazorpaySignature(raw, req.headers['x-razorpay-signature'], secret)
            : verifyStripeSignature(raw, req.headers['stripe-signature'], secret, clock.now()));
        if (!signed) {
          log.warn('billing.provider_hook_rejected', {
            ref_type: provider,
            reason_code: 'bad_signature',
            status_code: 401,
          });
          throw new ProblemError('unauthenticated');
        }
        try {
          limiter.webhook(req.ip);
        } catch (e) {
          log.warn('billing.provider_hook_rate_limited', {
            ref_type: provider,
            reason_code: 'rate_limited',
            status_code: 429,
          });
          throw e;
        }
        let body: unknown;
        try {
          body = JSON.parse((raw as Buffer).toString('utf8'));
        } catch {
          throw new ProblemError('bad_request');
        }
        const ev: ProviderEvent | null =
          provider === 'razorpay'
            ? parseRazorpayEvent(body, req.headers['x-razorpay-event-id'])
            : parseStripeEvent(body);
        if (!ev) {
          log.info('billing.provider_hook_ignored', { ref_type: provider });
          return reply.code(200).send({});
        }
        const answer = await acceptProviderEvent(db, registry, clock, ev);
        log.info('billing.provider_hook_accepted', { ref_type: provider, outcome: answer });
        // not yet: a plain 503 (no problem code: these routes are not part of the published API), Stripe sends it again
        if (answer === 'not_yet') return reply.code(503).send({});
        return reply.code(200).send({});
      };

    scope.post(RAZORPAY_HOOK_PATH, handle('razorpay'));
    scope.post(STRIPE_HOOK_PATH, handle('stripe'));
  });
}
