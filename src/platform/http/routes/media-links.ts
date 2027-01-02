// The short-lived media link route (PADR-111 points 2 and 3; M15-IX group B): `GET /v1/media-links/{token}`. A messaging provider
// (Gallabox) fetches a staff member's photo or file here to send it. No login: the token is the only authority.
//
// Order, and why:
//  1 the media link rate limit per source address (its own bucket, lower than the pre-auth one), before any database work;
//  2 the token's shape, its tag (HMAC with the server key) and the business it names (media-link.ts); a forged or changed token
//    is refused here, before any database work; anything else is the same 404;
//  3 inside THAT business's tenant transaction: a database below schema 115 and a business that is not active (suspended,
//    offboarding) answer the same 404, without counting a fetch; then one statement counts the fetch and gives the file's key
//    and type; an unknown, expired or used-up token finds no row: the same 404;
//  4 the file through the one files helper (decrypted in memory), with the business of step 2; a missing file is the same 404.
// GET only: no HEAD route (`exposeHeadRoute: false`), so a HEAD answers 404 and never uses up a fetch.
// The answer: the stored type, `Cache-Control: no-store`, `X-Content-Type-Options: nosniff`, a sandbox CSP and no cookies. The
// token is never logged: the server's log lines carry the route pattern only, never the path.
import type { FastifyInstance } from 'fastify';
import type { Clock } from '../../clock/index.ts';
import type { Database } from '../../db/index.ts';
import { type Files, FilesError } from '../../files/index.ts';
import {
  businessServes,
  MEDIA_LINK_PATH,
  mediaLinksReady,
  redeemMediaLink,
  tenantOfMediaToken,
} from '../../messaging/media-link.ts';
import { ProblemError } from '../problems.ts';
import type { RateLimiter } from '../rate-limit.ts';

export function registerMediaLinkRoute(
  app: FastifyInstance,
  deps: { db: Database; clock: Clock; files: Files; limiter: RateLimiter; key: Buffer },
): void {
  const { db, clock, files, limiter, key } = deps;
  app.get<{ Params: { token: string } }>(MEDIA_LINK_PATH, { exposeHeadRoute: false }, async (req, reply) => {
    reply.header('cache-control', 'no-store');
    limiter.mediaLink(req.ip);
    const token = req.params.token;
    const tenantId = tenantOfMediaToken(token, key);
    if (tenantId === undefined) throw new ProblemError('not_found');
    const found = await db.withTenant(tenantId, async (tx) => {
      if (!(await mediaLinksReady(tx)) || !(await businessServes(tx))) return undefined;
      return redeemMediaLink(tx, clock, token);
    });
    if (!found) throw new ProblemError('not_found');
    let bytes: Buffer;
    try {
      bytes = await files.get(tenantId, found.fileKey);
    } catch (e) {
      if (e instanceof FilesError && (e.code === 'not_found' || e.code === 'invalid_key'))
        throw new ProblemError('not_found');
      throw new ProblemError('internal_error');
    }
    return reply
      .header('content-type', found.mime)
      .header('x-content-type-options', 'nosniff')
      .header('content-security-policy', "default-src 'none'; sandbox")
      .header('content-disposition', 'attachment')
      .header('referrer-policy', 'no-referrer')
      .send(bytes);
  });
}
