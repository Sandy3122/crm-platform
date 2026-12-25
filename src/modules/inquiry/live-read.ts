// The guards of a live report read at the time of asking (M7-12, M16-09; PADR-052, 085): the custom-field breakdown and the
// campaign report share them. One live report per user at a time (a second one asked while the first runs is refused, never
// queued; the lock key stays `breakdown:` so both reports share it), a limit per statement, a validator that is a hash of the
// answer, and a read stopped at the limit answered as the retryable "Service not ready". Codes and ids only, never a value.
import { createHash } from 'node:crypto';
import type { FastifyReply, FastifyRequest } from 'fastify';
import { cacheKey } from '../../platform/cache/index.ts';
import { sql } from '../../platform/db/index.ts';
import type { PipelineContext } from '../../platform/http/auth.ts';
import { ProblemError } from '../../platform/http/problems.ts';
import type { Grants } from '../../platform/policy/index.ts';
import { reportEtag } from '../../platform/reporting/index.ts';

/** a conditional read whose validator still matches: 304, no body */
export const NOT_MODIFIED = Symbol('not-modified');

/** The limit per statement, as PostgreSQL takes it: capped at 10 s, so an option can only ever lower it. */
export function liveReadTimeout(ms: number | undefined): string {
  return `${Math.min(10_000, Math.max(1, Math.floor(ms ?? 10_000)))}ms`;
}

/**
 * Takes the one-per-user lock (held to the end of this transaction, keyed by tenant and user ids only; 429 when another live
 * report of the same user runs) and sets the limit per statement, local to this transaction (PostgreSQL applies it to each
 * statement, PADR-085), with JIT off. Call it first in the transaction, before the candidate query.
 */
export async function startLiveRead(p: PipelineContext, timeout: string): Promise<void> {
  const key = `breakdown:${p.principal.tenantId}:${p.principal.id}`;
  const lock = await sql<{ ok: boolean }>`
    select pg_catalog.pg_try_advisory_xact_lock(pg_catalog.hashtextextended(${key}, 0)) as ok`.execute(
    p.tx.db,
  );
  if (!lock.rows[0]?.ok) throw new ProblemError('rate_limited', undefined, 2);
  await sql`select pg_catalog.set_config('statement_timeout', ${timeout}, true)`.execute(p.tx.db);
  // no JIT compilation for this transaction: on these reads it costs more than it saves (0.7 to 0.9 s of 2.7 to 3.4 s for 36
  // months of 100,000 leads, measured in the M16-09 migration review)
  await sql`select pg_catalog.set_config('jit', 'off', true)`.execute(p.tx.db);
}

/** A read stopped at the statement limit (57014) is the retryable "Service not ready", never a 500 (no new code). */
export async function stoppedAs503<T>(fn: () => Promise<T>): Promise<T> {
  try {
    return await fn();
  } catch (e) {
    if ((e as { code?: unknown } | null)?.code === '57014')
      throw new ProblemError('database_unavailable', undefined, 5);
    throw e;
  }
}

/**
 * The validator (PADR-052 cache key through the one helper): tenant, the viewer's effective scope (permissions and
 * Locations), the request's parts and, as the data watermark, a hash of the answer itself (everything but `data_as_of`). A
 * live read has no rollup to watermark, so the counts are computed every time; a repeat saves the transfer, not the read.
 * Nothing personal is in it: the parts are hashed, the ETag is a hash of the key. Sets the header; NOT_MODIFIED when the
 * caller's `If-None-Match` still matches.
 */
export function liveAnswer<B extends { data_as_of: string }>(
  req: FastifyRequest,
  reply: FastifyReply,
  p: PipelineContext,
  scope: Grants,
  namespace: string,
  parts: Record<string, string>,
  body: B,
): B | typeof NOT_MODIFIED {
  const { data_as_of: _asOf, ...rest } = body;
  const tag = reportEtag(
    cacheKey({
      tenantId: p.principal.tenantId,
      namespace,
      scope,
      parts: { ...parts, watermark: createHash('sha256').update(JSON.stringify(rest)).digest('base64url') },
    }),
  );
  reply.header('etag', tag);
  return req.headers['if-none-match'] === tag ? NOT_MODIFIED : body;
}
