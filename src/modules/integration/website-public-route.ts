// The tracking script's settings (M16-04; PADR-045, 101):
//
//   GET /v1/public/websites/:key/tracking   → { consent: 'immediate' | 'wait', values: [names], clicks: [names],
//                                               whatsapp?: { mode, numbers, site_id } }
//
// M15-S7 (PADR-105): `whatsapp` is there only when the website's mode is not `marked`, so a script that does not know it, and
// every website that never changed it, see the same answer as before. `site_id.pattern` is the checked pattern as JavaScript
// reads it; the storage name, the cookie name or the page variable is the business's setting, never a visitor's value.
//
// The script on a business's pages asks only for the names to keep and whether to wait for the visitor's consent. No token,
// no session: the public key in the path and the page's Origin are all there is, and the tenant comes from the key's website
// (the router role's approved read, websites.ts), never from the request. The request carries nothing about the visitor (the
// script sends no Referer and no cookie), and this route writes no row and no log line about one.
//
// Order, as the public form route:
//   0 a per-source limit BEFORE the key is read; that 429 has no CORS headers;
//   1 the key: unknown, malformed, held by two tenants without one that takes entries, another business's, or a paused
//     website answers one 404, byte-identical, with no CORS headers;
//   2 the Origin must equal one of the website's allowed origins exactly; a wrong or missing one answers the SAME 404;
//      only then the origin is echoed (never `*`) with Vary: Origin;
//   3 the limit per source and website: 429 with Retry-After. There is no website-wide refusal: key and origin are public,
//     so a few sources could drain such a bucket and lock every real visitor out;
//   4 the mode and the kept names, the same for every visitor of the website, so this process keeps them 60 s per tenant
//     and website (key from the one cache-key helper, PADR-020). Only a refresh reads the database, as the website's tenant
//     (its status read again there); a website-wide bucket guards those reads, and while it is empty the answer held is
//     given (never a 429). `values` are kept URL names, `clicks` kept click ids: two lists, because a click id is never a
//     URL value. Before the set-up job ran, the standard names answer.
// A pause is honoured at once: step 1 reads the status through the router on every request, the cache holds names and mode
// only. A change of mode or names reaches this route within 60 s, and a page within 60 s plus the browser's 10 minutes
// (`Cache-Control: private, max-age=600`).
// Errors are `no-store`. No preflight: a plain GET without own headers needs none.
// `last_seen_at` moves at most once an hour: an in-memory check per process first, so a page view opens no transaction
// for it, then a condition in the update, under the lifecycle lock only TRIED (no page view waits behind a move). A fault
// there never changes the answer.
// Nothing from the key, the origin or the address is ever logged, counted or audited.
import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import { cacheKey } from '../../platform/cache/index.ts';
import type { Clock } from '../../platform/clock/index.ts';
import type { Database, TenantTx } from '../../platform/db/index.ts';
import type { RateLimiter } from '../../platform/http/rate-limit.ts';
import {
  type ConsentMode,
  markWebsiteSeen,
  type PublicWebsite,
  readWebsiteTracking,
  WEBSITE_SEEN_EVERY_MS,
  type WhatsappMode,
  whatsappForScript,
} from '../../platform/inbound/websites.ts';
import type { BoundLogger, MetricsRegistry } from '../../platform/log/index.ts';
import type { FingerprintKeys } from '../../platform/retention/index.ts';
import { admitWebsite, websiteGone } from './website-admit.ts';
import { registerPublicWhatsappTapRoute } from './whatsapp-tap-route.ts';

export const PUBLIC_WEBSITE_TRACKING_PATH = '/v1/public/websites/:key/tracking';
/** a browser keeps the answer this long */
const CACHE_SECONDS = 600;
/** websites whose last write this process remembers; when full the memory starts again (the update's condition still holds) */
const SEEN_MEMORY_MAX = 10_000;
/** how long this process gives the same settings without reading them again */
export const WEBSITE_TRACKING_CACHE_MS = 60_000;
/** websites whose settings this process holds; when full the memory starts again */
const ANSWERS_MAX = 10_000;

/** The kept names of a business, split for the script (the inquiry module's keptTrackingNames, given in compose.ts). */
export type TrackingNames = (tx: TenantTx) => Promise<{ values: string[]; clicks: string[] }>;

export interface WebsiteTrackingAnswer {
  readonly consent: ConsentMode;
  readonly values: readonly string[];
  readonly clicks: readonly string[];
  /** M15-S7: only when the mode is not `marked` */
  readonly whatsapp?: {
    readonly mode: WhatsappMode;
    readonly numbers: readonly string[];
    readonly site_id: { readonly source: string; readonly name: string; readonly pattern: string } | null;
  };
}

export interface WebsiteTrackingDeps {
  db: Database;
  log: BoundLogger;
  clock: Clock;
  /** this route's own rate limiter (the pre-lookup source limit and the websites' limits); the tap route has buckets of its own in it */
  limiter: RateLimiter;
  /** the kept names, read in the website's tenant transaction (also what a WhatsApp tap keeps of a visit) */
  trackingNames: TrackingNames;
  /** accepted for the shape the public routes share; these routes count by fixed outcomes only (no metric may name a visitor) */
  metrics?: MetricsRegistry;
  /** M15-S7: the erasure fingerprint keys, under which a website's own visitor id is kept (the tap route) */
  fingerprintKeys?: FingerprintKeys | undefined;
}

export function registerPublicWebsiteRoutes(app: FastifyInstance, deps: WebsiteTrackingDeps): void {
  const { db, log, clock, limiter, trackingNames } = deps;
  /** tenant and website id (after a move two tenants hold one id) → when this process last wrote (or tried to write) its `last_seen_at`, in ms of the platform clock */
  const seen = new Map<string, number>();
  /** cache key (tenant and website) → the answer and when it was read, in ms of the platform clock */
  const held = new Map<string, { answer: WebsiteTrackingAnswer; at: number }>();

  /** Steps 0 to 2 (website-admit.ts, shared with the WhatsApp tap route) */
  const admit = (req: FastifyRequest, reply: FastifyReply): Promise<PublicWebsite> =>
    admitWebsite(db, limiter, 'website_tracking', req, reply);
  const gone = websiteGone;

  /** At most once an hour per website and process; a fault is said with ids and a code, the answer goes out anyway. */
  const noteSeen = async (site: PublicWebsite): Promise<void> => {
    const now = clock.now();
    const at = `${site.tenantId}:${site.websiteId}`;
    const last = seen.get(at);
    if (last !== undefined && now.getTime() - last < WEBSITE_SEEN_EVERY_MS) return;
    if (seen.size >= SEEN_MEMORY_MAX) seen.clear();
    seen.set(at, now.getTime());
    try {
      await db.withTenant(site.tenantId, (tx) => markWebsiteSeen(tx, now, site.websiteId));
    } catch {
      log.warn('inbound.website_seen_failed', { ref_type: 'website', ref_id: site.websiteId });
    }
  };

  // M16-06: the tap on the website's WhatsApp button, under the same admission, with buckets of its own
  registerPublicWhatsappTapRoute(app, deps);

  app.get(PUBLIC_WEBSITE_TRACKING_PATH, async (req, reply) => {
    const site = await admit(req, reply);
    limiter.websiteSource(site.websiteId, req.ip);
    const key = cacheKey({
      tenantId: site.tenantId,
      namespace: 'inbound.website_tracking',
      scope: 'tenant_shared',
      parts: { website: site.websiteId },
    });
    const now = clock.now().getTime();
    const hit = held.get(key);
    let answer = hit?.answer;
    // a refresh when nothing fresh is held; the guard only lets a stale answer stand, it never refuses the visitor
    if (!hit || (now - hit.at >= WEBSITE_TRACKING_CACHE_MS && limiter.websiteRead(site.websiteId))) {
      answer = await db.withTenant(site.tenantId, async (tx): Promise<WebsiteTrackingAnswer | undefined> => {
        const r = await readWebsiteTracking(tx, site.websiteId);
        if (r?.status !== 'active') return undefined;
        const kept = await trackingNames(tx);
        const wa = whatsappForScript(r.whatsapp);
        return {
          consent: r.consentMode,
          values: kept.values,
          clicks: kept.clicks,
          ...(wa.mode === 'marked'
            ? {}
            : { whatsapp: { mode: wa.mode, numbers: wa.numbers, site_id: wa.siteId } }),
        };
      });
      if (!answer) {
        held.delete(key);
        return gone(reply);
      }
      if (held.size >= ANSWERS_MAX) held.clear();
      held.set(key, { answer, at: now });
    }
    if (!answer) return gone(reply); // cannot happen: held or read above
    await noteSeen(site);
    return reply.code(200).header('cache-control', `private, max-age=${CACHE_SECONDS}`).send(answer);
  });
}
