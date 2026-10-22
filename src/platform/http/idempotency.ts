// Idempotency (PADR-013 Stage 06): the key row is inserted first, in the write's own transaction, and
// completed with the response in that same transaction. So a crash or error before commit leaves no key;
// the same key and request replays the stored response and runs nothing (no event, no work item); the same
// key with another request is 422; a duplicate that arrives while the first is running waits on the first
// row's lock for a short time and is then answered 409 with Retry-After. Records live 24 hours.
import { createHash } from 'node:crypto';
import type { Clock } from '../clock/index.ts';
import { sql, type TenantTx } from '../db/index.ts';
import { enqueue, type WorkKind, type WorkRegistry } from '../work/index.ts';
import { ProblemError } from './problems.ts';

export const IDEMPOTENCY_HEADER = 'idempotency-key';
export const IDEMPOTENCY_TTL_MS = 24 * 3_600_000;
export const IDEMPOTENCY_RETRY_AFTER_S = 1;
export const IDEMPOTENCY_EXPIRE_KIND = 'platform.idempotency_expire';
const KEY = /^[\x21-\x7e]{1,255}$/; // printable ASCII, no spaces

export interface StoredResponse<T> {
  status: number;
  body: T;
}

/** Same JSON value → same text, whatever the key order. */
function canonical(v: unknown): string {
  if (Array.isArray(v)) return `[${v.map(canonical).join(',')}]`;
  if (v && typeof v === 'object') {
    const o = v as Record<string, unknown>;
    return `{${Object.keys(o)
      .sort()
      .map((k) => `${JSON.stringify(k)}:${canonical(o[k])}`)
      .join(',')}}`;
  }
  return JSON.stringify(v) ?? 'null';
}

export function fingerprint(method: string, url: string, body: unknown): Buffer {
  return createHash('sha256')
    .update(`${method}\0${url}\0${canonical(body ?? null)}`)
    .digest();
}

export function readKey(header: string | string[] | undefined): string {
  if (typeof header !== 'string' || !KEY.test(header)) {
    throw new ProblemError('idempotency_key_required');
  }
  return header;
}

const isLockTimeout = (e: unknown) => (e as { code?: string })?.code === '55P03';

/**
 * Run `fn` once per (tenant, principal, key). Must be called inside the tenant transaction that `fn` writes in.
 */
export async function withIdempotency<T>(
  tx: TenantTx,
  clock: Clock,
  registry: WorkRegistry | undefined,
  args: { principalId: string; key: string; hash: Buffer; correlationId: string; lockTimeoutMs: number },
  fn: () => Promise<StoredResponse<T>>,
): Promise<StoredResponse<T> & { replayed: boolean }> {
  const now = clock.now();
  const expiresAt = new Date(now.getTime() + IDEMPOTENCY_TTL_MS);
  const { principalId, key, hash } = args;

  // An expired record counts as absent.
  await tx.db
    .deleteFrom('platform.idempotency_record')
    .where('principal_id', '=', principalId)
    .where('key', '=', key)
    .where('expires_at', '<=', now)
    .execute();

  let inserted: { key: string } | undefined;
  try {
    // A duplicate waits here on the first request's uncommitted row, for a short time only.
    await sql`select pg_catalog.set_config('lock_timeout', ${`${args.lockTimeoutMs}ms`}, true)`.execute(
      tx.db,
    );
    inserted = await tx.db
      .insertInto('platform.idempotency_record')
      .values({ principal_id: principalId, key, request_hash: hash, expires_at: expiresAt })
      .onConflict((oc) => oc.columns(['tenant_id', 'principal_id', 'key']).doNothing())
      .returning('key')
      .executeTakeFirst();
  } catch (e) {
    if (isLockTimeout(e)) throw new ProblemError('request_in_progress', undefined, IDEMPOTENCY_RETRY_AFTER_S);
    throw e;
  } finally {
    // the short timeout is for the key insert only, not for the handler's own work
    await sql`select pg_catalog.set_config('lock_timeout', '0', true)`.execute(tx.db).catch(() => undefined);
  }

  if (!inserted) {
    // the first request committed while we waited: replay it, or refuse a different request
    const existing = await tx.db
      .selectFrom('platform.idempotency_record')
      .select(['request_hash', 'response_status', 'response_body'])
      .where('principal_id', '=', principalId)
      .where('key', '=', key)
      .executeTakeFirst();
    if (!existing) throw new ProblemError('request_in_progress', undefined, IDEMPOTENCY_RETRY_AFTER_S);
    if (!Buffer.from(existing.request_hash).equals(hash)) throw new ProblemError('idempotency_key_reused');
    if (existing.response_status === null) {
      throw new ProblemError('request_in_progress', undefined, IDEMPOTENCY_RETRY_AFTER_S);
    }
    return { status: existing.response_status, body: existing.response_body as T, replayed: true };
  }

  // The stored body is replayed verbatim for 24 h: write handlers return identifiers and minimal fields,
  // never data shaped by a viewer's field visibility (audit note, S17-08).
  const result = await fn();
  await tx.db
    .updateTable('platform.idempotency_record')
    .set({ response_status: result.status, response_body: JSON.stringify(result.body) })
    .where('principal_id', '=', principalId)
    .where('key', '=', key)
    .execute();
  if (registry) {
    // one coalesced clean-up per tenant, due when the first record expires
    await enqueue(tx, registry, clock, {
      kind: IDEMPOTENCY_EXPIRE_KIND,
      correlationId: args.correlationId,
      dedupeKey: 'expire',
      notBefore: expiresAt,
    });
  }
  return { ...result, replayed: false };
}

const BATCH = 1000;
const MAX_BATCHES = 10;

/** Deletes expired records in batches, then schedules itself for the next expiry (nothing left → stops). */
export function idempotencyExpireKind(clock: Clock, registry: () => WorkRegistry): WorkKind {
  return {
    name: IDEMPOTENCY_EXPIRE_KIND,
    pool: 'd',
    priority: 3,
    orderingKey: 'none',
    expiry: {
      kind: 'never',
      reason: 'expired rows are also ignored on read; the clean-up only bounds table size',
    },
    pause: { maintenance: 'hold', suspended: 'hold' },
    retry: { maxAttempts: 10, baseDelayMs: 1000, maxDelayMs: 300_000 },
    leaseMs: 60_000,
    timeoutMs: 30_000,
    deadLetterOwner: 'platform_operations',
    handler: async (ctx) => {
      await ctx.inTenant(async (tx) => {
        const now = clock.now();
        for (let i = 0; i < MAX_BATCHES; i++) {
          const r = await sql<{ n: number }>`
            with gone as (
              delete from platform.idempotency_record
              where (principal_id, key) in (
                select principal_id, key from platform.idempotency_record where expires_at <= ${now} limit ${BATCH})
              returning 1)
            select count(*)::int as n from gone`.execute(tx.db);
          if ((r.rows[0]?.n ?? 0) < BATCH) break;
        }
        const next = await sql<{ at: Date | null }>`
          select min(expires_at) as at from platform.idempotency_record`.execute(tx.db);
        const at = next.rows[0]?.at;
        if (at) {
          await enqueue(tx, registry(), clock, {
            kind: IDEMPOTENCY_EXPIRE_KIND,
            correlationId: ctx.item.id,
            dedupeKey: 'expire',
            notBefore: new Date(Math.max(new Date(at).getTime(), now.getTime() + 1000)),
          });
        }
        await ctx.completeIn(tx);
      });
      return { status: 'done' };
    },
  };
}
