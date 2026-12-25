// A tap on a business's WhatsApp button (M16-06; PADR-045, 101 amendment):
//
//   POST /v1/public/websites/:key/whatsapp-taps   body (text/plain, as JSON text): { "code": "XXXXX-XXXXX", "visit": { ... } }
//
// The tracking script made the code in the browser and put it in the WhatsApp message; it sends code and visit here with
// `keepalive` and never waits for the answer. `text/plain` needs no CORS preflight, so the request leaves before the page does.
// No token, no session, no cookie: the key and the page's Origin are all there is, and the tenant is the key's website's
// (website-admit.ts), never anything in the body.
//
// Order:
//   0-2 the admission of the settings route (website-admit.ts), with this route's own source bucket; one identical 404;
//   3 20 taps a minute per source and website (429 with Retry-After);
//   4 the body, at most 16 KiB, parsed as JSON text in this route's own scope (form-json.ts: a poisoned key outside the visit is
//     a 400, one inside it is removed). A broken body or code: 400;
//   5 in the website's tenant transaction: the business takes entries and the website is active (read again; else the same
//     404), the visit cleaned and only the names the business keeps left (visit-envelope.ts); then at most 600 stored a minute
//     per website and at most 20,000 codes waiting per website (a count this process keeps 60 s); the tap stored for 7 days,
//     never over another visitor's (`on conflict do nothing`).
// Stored, a code there already, nothing worth keeping, the minute's or the website's limit reached: the same 204, `no-store`. The
// answer never tells whether a code was known. A full website is said to the operators (ids and a code only).
// Nothing from the key, the origin, the address, the code or the visit is ever logged, counted or audited; the counter has a
// fixed outcome only.
import type { FastifyInstance, FastifyRequest } from 'fastify';
import { cacheKey } from '../../platform/cache/index.ts';
import type { Clock } from '../../platform/clock/index.ts';
import type { Database, TenantTx } from '../../platform/db/index.ts';
import { ProblemError } from '../../platform/http/problems.ts';
import type { RateLimiter } from '../../platform/http/rate-limit.ts';
import { parseFormJson } from '../../platform/inbound/form-json.ts';
import { takesFormEntries } from '../../platform/inbound/hosted-form-public.ts';
import { type KeptNames, keepChosenNames, readVisitEnvelope } from '../../platform/inbound/visit-envelope.ts';
import { type PublicWebsite, readWebsiteTracking } from '../../platform/inbound/websites.ts';
import {
  normalTapCode,
  storeWhatsappTap,
  tapCodeHash,
  waitingTaps,
} from '../../platform/inbound/whatsapp-taps.ts';
import type { BoundLogger, Counter, MetricsRegistry } from '../../platform/log/index.ts';
import { admitWebsite, websiteGone } from './website-admit.ts';

export const PUBLIC_WHATSAPP_TAP_PATH = '/v1/public/websites/:key/whatsapp-taps';
/** the body: a code and a visit of at most 8 KiB, with room to spare */
const BODY_LIMIT = 16 * 1024;
/** codes of one website that may wait for their message; above it nothing more is stored */
export const WHATSAPP_TAPS_WAITING_MAX = 20_000;
/** how long this process trusts its count of a website's waiting codes */
const COUNT_HELD_MS = 60_000;
/** websites whose count this process holds; when full the memory starts again */
const COUNTS_MAX = 10_000;

export interface WhatsappTapDeps {
  db: Database;
  log: BoundLogger;
  clock: Clock;
  /** the settings route's limiter: this route has buckets of its own in it */
  limiter: RateLimiter;
  /** the names the business keeps, read in the website's tenant transaction */
  trackingNames: (tx: TenantTx) => Promise<KeptNames>;
  metrics?: MetricsRegistry;
}

type Outcome = 'stored' | 'known' | 'empty' | 'limited' | 'full';

const counters = new WeakMap<MetricsRegistry, Counter>();
const tapCounter = (metrics: MetricsRegistry | undefined): ((o: Outcome) => void) => {
  if (!metrics) return () => undefined;
  let c = counters.get(metrics);
  if (!c) {
    c = metrics.counter('whatsapp_taps_total', ['outcome']);
    counters.set(metrics, c);
  }
  const counter = c;
  return (outcome) => counter.inc({ outcome });
};

const isObj = (v: unknown): v is Record<string, unknown> =>
  typeof v === 'object' && v !== null && !Array.isArray(v);

export function registerPublicWhatsappTapRoute(app: FastifyInstance, deps: WhatsappTapDeps): void {
  const { db, log, clock, limiter, trackingNames } = deps;
  const count = tapCounter(deps.metrics);
  const resolved = new WeakMap<FastifyRequest, PublicWebsite>();
  /** cache key (tenant and website) → the waiting codes this process last counted, and when (ms of the platform clock) */
  const waiting = new Map<string, { n: number; at: number }>();

  /** Whether the website holds its most codes; counted again at most every 60 s. A full website is said once a count. */
  const full = async (tx: TenantTx, site: PublicWebsite, key: string): Promise<boolean> => {
    const now = clock.now().getTime();
    const held = waiting.get(key);
    if (held && now - held.at < COUNT_HELD_MS) return held.n >= WHATSAPP_TAPS_WAITING_MAX;
    const n = await waitingTaps(tx, site.websiteId);
    if (waiting.size >= COUNTS_MAX) waiting.clear();
    waiting.set(key, { n, at: now });
    if (n >= WHATSAPP_TAPS_WAITING_MAX)
      log.error('inbound.whatsapp_taps_full', { ref_type: 'website', ref_id: site.websiteId, count: n });
    return n >= WHATSAPP_TAPS_WAITING_MAX;
  };

  const store = async (site: PublicWebsite, normal: string, raw: unknown): Promise<Outcome | 'gone'> =>
    db.withTenant(site.tenantId, async (tx) => {
      // the router read is outside this transaction: a business whose move began, or a website paused since, takes nothing
      if (!(await takesFormEntries(tx))) return 'gone';
      if ((await readWebsiteTracking(tx, site.websiteId))?.status !== 'active') return 'gone';
      const visit = keepChosenNames(readVisitEnvelope(raw).visit, await trackingNames(tx));
      if (!visit) return 'empty';
      const key = cacheKey({
        tenantId: site.tenantId,
        namespace: 'inbound.whatsapp_taps_waiting',
        scope: 'tenant_shared',
        parts: { website: site.websiteId },
      });
      if (await full(tx, site, key)) return 'full';
      if (!limiter.whatsappTapStore(site.websiteId)) return 'limited';
      const written = await storeWhatsappTap(tx, {
        websiteId: site.websiteId,
        codeHash: tapCodeHash(normal),
        visit,
        now: clock.now(),
      });
      const held = waiting.get(key);
      if (written && held) held.n++;
      return written ? 'stored' : 'known';
    });

  void app.register(async (scope) => {
    // the body is JSON sent as text/plain (no preflight); read in this scope only, under this route's own limit
    scope.removeContentTypeParser('text/plain');
    scope.addContentTypeParser(
      'text/plain',
      { parseAs: 'string', bodyLimit: BODY_LIMIT },
      (_req, text, done) => {
        try {
          done(null, parseFormJson(text as string));
        } catch (e) {
          done(e instanceof Error ? e : new Error('the body is not usable JSON'));
        }
      },
    );
    scope.post(
      PUBLIC_WHATSAPP_TAP_PATH,
      {
        bodyLimit: BODY_LIMIT,
        // before the body is read: a stranger's request never gets as far as the parser
        onRequest: async (req, reply) => {
          const site = await admitWebsite(db, limiter, 'whatsapp_tap', req, reply);
          limiter.whatsappTapSource(site.websiteId, req.ip);
          resolved.set(req, site);
        },
      },
      async (req, reply) => {
        const site = resolved.get(req);
        if (!site) throw new ProblemError('not_found'); // cannot happen: the hook sets it or throws
        reply.header('cache-control', 'no-store');
        const body = req.body;
        const normal = isObj(body) ? normalTapCode(body.code) : undefined;
        if (!isObj(body) || normal === undefined) throw new ProblemError('bad_request');
        const outcome = await store(site, normal, body.visit);
        if (outcome === 'gone') return websiteGone(reply);
        count(outcome);
        return reply.code(204).send();
      },
    );
  });
}
