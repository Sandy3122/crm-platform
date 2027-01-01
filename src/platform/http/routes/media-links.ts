// The short-lived media link route (PADR-111 points 2 and 3; M15-IX group B): `GET /v1/media-links/{token}`. A messaging provider
// (Gallabox) fetches a staff member's photo or file here to send it. No login: the token is the only authority.
//
// Order, and why:
//  1 the rate limit per source address, before any database work (a guess costs a bucket token);
//  2 the token's shape and the business it names (media-link.ts); anything else is the same 404;
//  3 inside THAT business's tenant transaction, one statement counts the fetch and gives the file's key and type; an unknown,
//    expired or used-up token, and a token whose business part was changed, find no row: the same 404;
//  4 the file through the one files helper (decrypted in memory), with the business of step 2; a missing file is the same 404.
// The answer: the stored type, `Cache-Control: no-store`, `X-Content-Type-Options: nosniff`, a sandbox CSP and no cookies. The
// token is never logged: the server's log lines carry the route pattern only, never the path.
import type { FastifyInstance } from 'fastify';
import type { Clock } from '../../clock/index.ts';
import type { Database } from '../../db/index.ts';
import { type Files, FilesError } from '../../files/index.ts';
import { MEDIA_LINK_PATH, redeemMediaLink, tenantOfMediaToken } from '../../messaging/media-link.ts';
import { ProblemError } from '../problems.ts';
import type { RateLimiter } from '../rate-limit.ts';

export function registerMediaLinkRoute(
  app: FastifyInstance,
  deps: { db: Database; clock: Clock; files: Files; limiter: RateLimiter },
): void {
  const { db, clock, files, limiter } = deps;
  app.get<{ Params: { token: string } }>(MEDIA_LINK_PATH, async (req, reply) => {
    reply.header('cache-control', 'no-store');
    limiter.preAuth(req.ip, 'media_link');
    const token = req.params.token;
    const tenantId = tenantOfMediaToken(token);
    if (tenantId === undefined) throw new ProblemError('not_found');
    const found = await db.withTenant(tenantId, (tx) => redeemMediaLink(tx, clock, token));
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
