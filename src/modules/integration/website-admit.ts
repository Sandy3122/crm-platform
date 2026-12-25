// The admission of the public website routes (M16-04 settings, M16-06 WhatsApp taps; PADR-045, 101), shared so both answer a
// stranger exactly alike:
//   0 a per-source limit BEFORE the key is read (each route its own bucket); that 429 has no CORS headers;
//   1 the key: unknown, malformed, held by two tenants without one that takes entries, another business's, or a paused website
//     answers one 404, byte-identical, with no CORS headers;
//   2 the Origin must equal one of the website's allowed origins exactly; a wrong or missing one answers the SAME 404; only then
//     the origin is echoed (never `*`) with Vary: Origin.
// The tenant is the key's website's (router read, websites.ts), never anything the request says.
// Nothing from the key, the origin or the address is ever logged, counted or audited.
import type { FastifyReply, FastifyRequest } from 'fastify';
import type { Database } from '../../platform/db/index.ts';
import { ProblemError } from '../../platform/http/problems.ts';
import { type RateLimiter, sourceKey } from '../../platform/http/rate-limit.ts';
import { openWebsiteByKey, type PublicWebsite } from '../../platform/inbound/websites.ts';

const MAX_KEY_LENGTH = 100;

/** Steps 0 to 2: the website and the Origin, or the one 404 an unknown key gets. `bucket` names the route's own source limit. */
export async function admitWebsite(
  db: Database,
  limiter: RateLimiter,
  bucket: string,
  req: FastifyRequest,
  reply: FastifyReply,
): Promise<PublicWebsite> {
  limiter.preAuth(sourceKey(req.ip), bucket);
  const key = (req.params as { key?: unknown } | undefined)?.key;
  const origin = req.headers.origin;
  const site =
    typeof key === 'string' && key.length <= MAX_KEY_LENGTH ? await openWebsiteByKey(db, key) : undefined;
  if (site?.status !== 'active' || typeof origin !== 'string' || !site.allowedOrigins.includes(origin))
    throw new ProblemError('not_found');
  reply.header('access-control-allow-origin', origin);
  reply.header('vary', 'Origin');
  return site;
}

/** The same 404 as an unknown key: the CORS headers set by `admitWebsite` go. */
export function websiteGone(reply: FastifyReply): never {
  reply.removeHeader('access-control-allow-origin');
  reply.removeHeader('vary');
  throw new ProblemError('not_found');
}
