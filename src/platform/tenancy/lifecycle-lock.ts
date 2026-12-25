// The lifecycle lock in its own small file, so code the lifecycle commands themselves depend on can take it too.
import { setTimeout as sleep } from 'node:timers/promises';
import { sql, type TenantTx } from '../db/index.ts';

/** How long a command waits for the lock alone. Every new write of the clinic waits behind it, so this is short (M12-02d). */
const WAIT_ALONE_MS = 2000;
/** between the two tries: the writes that waited behind the first one go through */
const PAUSE_MS = 1000;

/** The wait for the exclusive lifecycle lock ran out (55P03). The caller's transaction is lost: nothing of it was written. */
export class LifecycleLockBusy extends Error {
  readonly code = '55P03';
  constructor() {
    super('the lifecycle lock is held by other work of this tenant');
    this.name = 'LifecycleLockBusy';
  }
}

/**
 * The per-tenant lifecycle lock, held to the end of the caller's transaction (M11-12). A lifecycle command takes it
 * exclusive before it changes the state or mode; the restore tool takes it shared in every batch and in its marker
 * transaction, then re-reads state and mode. So maintenance cannot end (nor the tenant be suspended) while a restore batch
 * writes, and a batch never writes after a change it did not see. M12-02d: a write request takes it shared too (http/auth.ts).
 *
 * Exclusive waits WAIT_ALONE_MS at most, then `LifecycleLockBusy`: whoever asks for it shared meanwhile stands behind it. Order
 * where one transaction takes several: the load lock, this one, any other advisory lock, then rows. One exception: the connect-save key
 * (connect-guard.ts) may be taken after request rows, because no holder of it ever waits for those rows.
 */
export async function lifecycleLock(
  tx: TenantTx,
  tenantId: string,
  mode: 'exclusive' | 'shared',
): Promise<void> {
  const key = sql`hashtextextended(${`tenant-lifecycle:${tenantId}`}, 0)`;
  if (mode === 'shared') {
    await sql`select pg_advisory_xact_lock_shared(${key})`.execute(tx.db);
    return;
  }
  const before = await sql<{ v: string }>`select current_setting('lock_timeout') as v`.execute(tx.db);
  const limit = (v: string) => sql`select pg_catalog.set_config('lock_timeout', ${v}, true)`.execute(tx.db);
  await limit(`${WAIT_ALONE_MS}ms`);
  try {
    await sql`select pg_advisory_xact_lock(${key})`.execute(tx.db);
  } catch (e) {
    if ((e as { code?: unknown }).code === '55P03') throw new LifecycleLockBusy();
    throw e;
  }
  await limit(before.rows[0]?.v ?? '0');
}

/**
 * The lifecycle lock shared, without waiting; false when a lifecycle command holds it or waits for it. For a write that may
 * simply be skipped (M16-04: a website's `last_seen_at`; M16-03b: rows the code can also show without them), so that no page
 * view ever waits behind a move.
 */
export async function tryLifecycleLockShared(tx: TenantTx, tenantId: string): Promise<boolean> {
  const key = sql`hashtextextended(${`tenant-lifecycle:${tenantId}`}, 0)`;
  const r = await sql<{ got: boolean }>`select pg_try_advisory_xact_lock_shared(${key}) as got`.execute(
    tx.db,
  );
  return r.rows[0]?.got === true;
}

const loadKey = (tenantId: string) => sql`hashtextextended(${`tenant-load:${tenantId}`}, 0)`;

/**
 * The load lock of a tenant (M12-02g): the batches of two loads into it take turns, and (M12-02d) an export of it starts between
 * two batches or not at all. Always the first lock of a transaction, so whoever waits for it holds nothing another could want.
 */
export async function loadLock(tx: TenantTx, tenantId: string): Promise<void> {
  await sql`select pg_advisory_xact_lock(${loadKey(tenantId)})`.execute(tx.db);
}

/** For the start of an export: shared, so two exports of a clinic never wait for each other, and without waiting; false: a load holds it. */
export async function tryLoadLock(tx: TenantTx, tenantId: string): Promise<boolean> {
  const r = await sql<{
    got: boolean;
  }>`select pg_try_advisory_xact_lock_shared(${loadKey(tenantId)}) as got`.execute(tx.db);
  return r.rows[0]?.got === true;
}

/**
 * Around one whole transaction that takes the lock exclusive: when its wait ran out, once more after a pause, in a new transaction.
 * The second `LifecycleLockBusy` goes to the caller, which gives it its own name (`waited_too_long`).
 */
export async function withSecondTry<T>(transaction: () => Promise<T>): Promise<T> {
  try {
    return await transaction();
  } catch (e) {
    if (!(e instanceof LifecycleLockBusy)) throw e;
  }
  await sleep(PAUSE_MS);
  return transaction();
}
