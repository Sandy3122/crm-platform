// The incoming webhook (M16-05 part 05b; PADR-037, 041, 043, 045, 101):
//
//   POST /v1/public/lead-sources/:id   any website builder, form tool or booking tool sends its leads here
//
// No token and no session: the random public id in the path SELECTS a lead source, and the sender PROVES itself with the
// source's secret, in a header (`X-Webhook-Secret` or `Authorization: Bearer`) or by a Standard Webhooks signature over the
// exact bytes (lead-source-proof.ts). No CORS headers: a secret must never be in a browser page. The tenant comes from the
// source (the router role's approved read), never from the body.
//
// Order (an onRequest hook does 1 to 4 before any body is read):
//   1 no proof header at all, or an id that cannot be ours: refused before any database read;
//   2 the source by its public id, through this copy's front door (lead-source-door.ts: a remembered id, a gate of one router
//     read at a time, unknown ids remembered); a business being moved answers 503;
//   3 in the tenant, through the door's small gate: the source's status, its working keys and the business's standing;
//   4 a header secret is checked now (the check cache of the secret store, which never hands out a value); a signature's
//     shape and time too. A body announced over the cap that is not proven yet is refused now;
//   5 the raw body, at most 64 KiB; a signature is checked now, over the exact bytes. Over the cap: 400 for a sender a header
//     secret proved (with a mark for staff), else the same 401 as any stranger;
//   6 proven and paused: 403 `paused`, nothing stored, a mark for staff. Else the source's own limit, spent only by proven
//     traffic (429 with Retry-After);
//   7 the body is read (outside any transaction), then ONE transaction (lead-source-accept.ts): the shared lifecycle lock, the
//     status read again, then a test, or the entry with its body, its processing item and the purge.
// Every refusal before the proof (no proof, wrong secret, unknown, malformed, removed, no working key, a stranger's copy, too
// large) is ONE identical 401, and spends the limits of unproven traffic (per address, and per address and id text, for an
// unknown id exactly as for a real one): once they are used up the answer is 429 instead. Only a request that fails its proof
// spends them, so strangers can never cost a proven delivery a 429 (B1). When the door's reads are full, or the secret store
// does not answer, the answer is 503 with Retry-After, never 401 and never 429.
// Answers: 202 `{status: accepted}` for a stored delivery, a duplicate and a test alike.
// Logs, metrics and audit hold ids and fixed codes only: never the public id, a header, a secret, an address or the body. The
// route's own rate limiter (composition root): a flood here cannot evict the sign-in or pipeline buckets.
import { createHash } from 'node:crypto';
import type { FastifyInstance, FastifyRequest } from 'fastify';
import type { Clock } from '../../platform/clock/index.ts';
import type { Database } from '../../platform/db/index.ts';
import { GateBusy } from '../../platform/http/concurrency-gate.ts';
import { PROBLEM_CONTENT_TYPE, ProblemError } from '../../platform/http/problems.ts';
import type { RateLimiter } from '../../platform/http/rate-limit.ts';
import type { IntakeCounter } from '../../platform/inbound/intake-count.ts';
import { acceptLeadSourceDelivery, readDelivery } from '../../platform/inbound/lead-source-accept.ts';
import { LeadSourceDoor, LookupsUsedUp } from '../../platform/inbound/lead-source-door.ts';
import {
  checkProof,
  claimUsableBeforeBody,
  isLeadSourcePublicId,
  type LeadSourceGate,
  type LeadSourceRefusalCode,
  type ProofClaim,
  proofClaimOf,
} from '../../platform/inbound/lead-source-proof.ts';
import { INBOUND_PROCESS_KIND } from '../../platform/inbound/process.ts';
import type { BoundLogger, MetricsRegistry } from '../../platform/log/index.ts';
import { SecretCheckCache, type SecretRef, type SecretStore } from '../../platform/secrets/index.ts';
import type { WorkRegistry } from '../../platform/work/index.ts';

export const PUBLIC_LEAD_SOURCE_PATH = '/v1/public/lead-sources/:id';
/** The body's cap: the bytes are stored as they came (inbound.hosted_submission allows 64 KiB). */
export const LEAD_SOURCE_BODY_LIMIT = 64 * 1024;
const ACCEPTED = { status: 'accepted' } as const;
/** a business that is being moved, a secret store that does not answer, a full door: try again in this many seconds */
const MOVING_RETRY_SECONDS = 60;
const STORE_RETRY_SECONDS = 10;
const BUSY_RETRY_SECONDS = 2;
/** what Fastify says of a body over the route's cap */
const TOO_LARGE = 'FST_ERR_CTP_BODY_TOO_LARGE';
/** every error of Fastify's body reading starts so (too large, a wrong length, a cut body, an unknown type) */
const BODY_ERROR = 'FST_ERR_CTP_';
/** the busy answer is said in the log at most this often by one copy (a count, never an id or an address) */
const BUSY_LOG_EVERY_MS = 60_000;

export interface PublicLeadSourceDeps {
  db: Database;
  log: BoundLogger;
  clock: Clock;
  /** the runtime's registry: `inbound.process_inbox` is registered there */
  registry: WorkRegistry;
  /** this route's own rate limiter */
  limiter: RateLimiter;
  metrics: MetricsRegistry;
  /** the secret store (absent: no secret can be checked, so a delivery to a source is 503) */
  secrets: SecretStore | undefined;
  /** M15-L2: the lead log's counts of refused deliveries (absent: none are counted) */
  intake?: IntakeCounter | undefined;
}

interface Resolved {
  readonly publicId: string;
  readonly tenantId: string;
  readonly gate: LeadSourceGate;
  readonly claim: ProofClaim;
  /** a header secret was proven before the body was read */
  readonly proven: boolean;
  readonly contentType: string | undefined;
}

const resolved = new WeakMap<FastifyRequest, Resolved>();
/** the id text of a request, for the limits of unproven traffic (a digest: no id is kept as it came) */
const idKeys = new WeakMap<FastifyRequest, string>();

/** The 403 of a proven delivery to a paused source: the route's own answer (its own schema in the contract). */
const PAUSED_BODY = {
  type: 'about:blank',
  title: 'The lead source is paused',
  status: 403,
  code: 'paused',
} as const;

const idKeyOf = (raw: unknown): string =>
  createHash('sha256')
    .update(typeof raw === 'string' ? raw : '')
    .digest('base64url')
    .slice(0, 22);

export function registerPublicLeadSourceRoutes(app: FastifyInstance, deps: PublicLeadSourceDeps): void {
  const { db, log, clock, registry, limiter, metrics, secrets } = deps;
  registry.get(INBOUND_PROCESS_KIND);
  const cache = secrets ? new SecretCheckCache<SecretRef>(secrets, clock) : undefined;
  const door = new LeadSourceDoor(db, limiter);
  // the cache's timer and values go with the server (R5)
  app.addHook('onClose', async () => cache?.close());
  // what became of deliveries, by a fixed code (never an id of a source: its count is the source's own business)
  const outcomes = metrics.counter('lead_source_deliveries_total', ['outcome']);

  const mark = (tenantId: string, sourceId: string, code: LeadSourceRefusalCode) => {
    // M15-L2: every refusal is counted for the lead log (in memory, written every 30 seconds)
    deps.intake?.add(tenantId, 'lead_source', sourceId, code);
    return door.mark(tenantId, sourceId, code, clock.now()).catch(() =>
      log.warn('inbound.lead_source_mark_failed', {
        ref_type: 'lead_source',
        ref_id: sourceId,
        reason_code: code,
      }),
    );
  };

  /** The one refusal of a request that did not prove itself: 401, or 429 once unproven traffic used up its limits. */
  const unproven = (req: FastifyRequest): never => {
    outcomes.inc({ outcome: 'unproven' });
    limiter.leadSourceUnproven(req.ip, idKeys.get(req) ?? idKeyOf(undefined));
    throw new ProblemError('unauthenticated');
  };
  const storeDown = (sourceId: string): never => {
    outcomes.inc({ outcome: 'store_down' });
    log.warn('inbound.lead_source_store_down', {
      ref_type: 'lead_source',
      ref_id: sourceId,
      status_code: 503,
    });
    throw new ProblemError('database_unavailable', undefined, STORE_RETRY_SECONDS);
  };
  const moving = (): never => {
    outcomes.inc({ outcome: 'moving' });
    throw new ProblemError('database_unavailable', undefined, MOVING_RETRY_SECONDS);
  };
  let busySince = 0;
  let busyLoggedAt = Number.NEGATIVE_INFINITY;
  const busy = (retryAfterSeconds = BUSY_RETRY_SECONDS): never => {
    outcomes.inc({ outcome: 'busy' });
    busySince += 1;
    const at = clock.now().getTime();
    if (at - busyLoggedAt >= BUSY_LOG_EVERY_MS) {
      log.warn('inbound.lead_source_busy', { count: busySince, status_code: 503 });
      busyLoggedAt = at;
      busySince = 0;
    }
    throw new ProblemError('database_unavailable', undefined, retryAfterSeconds);
  };

  void app.register(async (scope) => {
    // every content type is the tool's own: the bytes are kept as they came and read later (lead-source-body.ts)
    scope.removeAllContentTypeParsers();
    scope.addContentTypeParser(
      '*',
      { parseAs: 'buffer', bodyLimit: LEAD_SOURCE_BODY_LIMIT },
      (_r, body, done) => done(null, body),
    );

    // an error of reading the body: a sender a header secret proved hears 400 (as on every route; staff get a mark when it was
    // too large); any other is the same 401 as a stranger (N3). Every other error goes on to the server's handler.
    scope.setErrorHandler(async (err, req) => {
      // the route's own answers (401, 429, 503) are already decided
      if (err instanceof ProblemError) throw err;
      const code = (err as { code?: unknown }).code;
      const r = resolved.get(req);
      // Fastify's body errors (FST_ERR_CTP_*). A body that breaks off is answered by Fastify itself, outside this scope (R2)
      if (typeof code !== 'string' || !code.startsWith(BODY_ERROR)) throw err;
      // any error of reading the body before the sender is proven: the one 401 (N3)
      if (!r?.proven) return unproven(req);
      if (code === TOO_LARGE) {
        outcomes.inc({ outcome: 'too_large' });
        await mark(r.tenantId, r.gate.sourceId, 'too_large');
      }
      throw err;
    });

    scope.post(
      PUBLIC_LEAD_SOURCE_PATH,
      {
        bodyLimit: LEAD_SOURCE_BODY_LIMIT,
        // steps 1 to 4, before the body is read: a stranger's request never reaches the parser
        onRequest: async (req) => {
          const now = clock.now();
          const publicId = (req.params as { id?: unknown } | undefined)?.id;
          idKeys.set(req, idKeyOf(publicId));
          const claim = proofClaimOf(req.headers);
          if (claim.kind === 'none' || !isLeadSourcePublicId(publicId)) return unproven(req);
          let found: Awaited<ReturnType<LeadSourceDoor['resolve']>>;
          try {
            found = await door.resolve(publicId, now, req.ip);
          } catch (e) {
            if (e instanceof GateBusy) return busy();
            if (e instanceof LookupsUsedUp) return busy(e.retryAfterSeconds);
            throw e;
          }
          if (found.kind === 'unknown') return unproven(req);
          if (found.kind === 'moving') return moving();
          const { gate, tenantId } = found;
          if (gate.keys.length === 0) return unproven(req);
          if (!claimUsableBeforeBody(claim, now)) {
            await mark(tenantId, gate.sourceId, 'wrong_secret');
            return unproven(req);
          }
          let proven = false;
          if (claim.kind === 'secret') {
            if (!cache) return storeDown(gate.sourceId);
            const result = await checkProof(cache, gate.keys, claim, undefined, now, tenantId);
            if (result === 'store_down') return storeDown(gate.sourceId);
            if (result === 'wrong') {
              await mark(tenantId, gate.sourceId, 'wrong_secret');
              return unproven(req);
            }
            proven = true;
          }
          // the bytes are read as they are, whatever the tool says they are (the header is kept for the stored row)
          const contentType =
            typeof req.headers['content-type'] === 'string' ? req.headers['content-type'] : undefined;
          if (contentType !== undefined) req.headers['content-type'] = 'application/octet-stream';
          resolved.set(req, { publicId, tenantId, gate, claim, proven, contentType });
          // announced over the cap and not proven yet: the same 401 now, as for an unknown id (step 5 covers a body that grows)
          const announced = Number(req.headers['content-length']);
          if (!proven && Number.isFinite(announced) && announced > LEAD_SOURCE_BODY_LIMIT)
            return unproven(req);
        },
      },
      async (req, reply) => {
        const r = resolved.get(req);
        if (!r) throw new ProblemError('unauthenticated'); // cannot happen: the hook sets it or throws
        reply.header('cache-control', 'no-store');
        const body = Buffer.isBuffer(req.body) ? req.body : Buffer.alloc(0);
        const { gate, tenantId } = r;
        if (!r.proven) {
          if (!cache) return storeDown(gate.sourceId);
          const result = await checkProof(cache, gate.keys, r.claim, body, clock.now(), tenantId);
          if (result === 'store_down') return storeDown(gate.sourceId);
          if (result === 'wrong') {
            await mark(tenantId, gate.sourceId, 'wrong_secret');
            return unproven(req);
          }
        }
        const paused = async () => {
          outcomes.inc({ outcome: 'paused' });
          await mark(tenantId, gate.sourceId, 'paused');
          return reply.code(403).type(PROBLEM_CONTENT_TYPE).send(PAUSED_BODY);
        };
        if (gate.status === 'paused') return paused();
        try {
          limiter.leadSource(gate.sourceId, gate.ratePerMinute);
        } catch (e) {
          if (e instanceof ProblemError) {
            outcomes.inc({ outcome: 'rate_limited' });
            log.warn('inbound.lead_source_rate_limited', {
              ref_type: 'lead_source',
              ref_id: gate.sourceId,
              status_code: 429,
            });
          }
          throw e;
        }
        // read before the transaction: no lock waits on the parser
        const delivery = await readDelivery(body, r.contentType);
        const test = req.headers['x-webhook-test'];
        const signed = r.claim.kind === 'signature' ? r.claim.headers.id : undefined;
        const stored = await db.withTenant(tenantId, (tx) =>
          acceptLeadSourceDelivery(
            tx,
            { clock, registry, correlationId: String(req.id) },
            {
              sourceId: gate.sourceId,
              body,
              contentType: delivery.contentType,
              read: delivery.read,
              webhookId: signed,
              asTest: typeof test === 'string' && test.trim().toLowerCase() === 'true',
            },
          ),
        );
        if (stored.kind === 'moving' || stored.kind === 'gone') door.forget(r.publicId);
        if (stored.kind === 'moving') return moving();
        // removed since the first read: the same answer as an unknown source
        if (stored.kind === 'gone') return unproven(req);
        if (stored.kind === 'paused') return paused();
        outcomes.inc({
          outcome:
            stored.kind === 'tested'
              ? 'tested'
              : stored.duplicate
                ? 'duplicate'
                : stored.repeat
                  ? 'repeat_with_other_content'
                  : 'stored',
        });
        return reply.code(202).send(ACCEPTED);
      },
    );
  });
}
