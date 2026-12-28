// The one data-access entry point (PADR-003, PADR-019, PADR-068, PADR-069).
// - Every statement runs inside a transaction opened here; pools and the query builder never leave
//   this folder (dependency-cruiser rule db-driver-only-in-platform-db).
// - Tenant context is set with set_config(..., true) — SET LOCAL semantics — inside the transaction,
//   so it ends with the transaction and never stays on a pooled connection. Plain SET is banned.
// - Transactions do not nest, except withProvisionerChecked (PADR-103). A finished transaction cannot be used again: Kysely refuses
//   ("Transaction is already committed"); test/proofs/a1 keeps that pinned as a regression test.
import { AsyncLocalStorage } from 'node:async_hooks';
import { Kysely, PostgresDialect, sql, type Transaction } from 'kysely';
import pg from 'pg';
import type { Config, DbRoleConfig } from '../config/index.ts';
import { isUuid } from '../ids.ts';
import { insideSavepoint } from './savepoint.ts';
import type { DB } from './schema.ts';

export type { Insertable, RawBuilder, Selectable, Updateable } from 'kysely';
export { withSavepoint } from './savepoint.ts';
export type { DB } from './schema.ts';
export { sql };
export type Tx = Transaction<DB>;

/** A transaction bound to one tenant. Tenant tables show only that tenant's rows. */
export interface TenantTx {
  readonly tenantId: string;
  readonly db: Tx;
}
/** A transaction with no tenant context: only platform tables; tenant tables return nothing. */
export interface PlatformTx {
  readonly db: Tx;
}
/** The dispatcher's narrow cross-tenant view (PADR-019): scheduling and claim columns only. */
export interface DispatcherTx {
  readonly db: Tx;
}
/** The router's view (PADR-045): reads only the routing table and parks unroutable notifications. */
export interface RouterTx {
  readonly db: Tx;
}
/** The erasure role's view (PADR-029): inside one tenant, deletes an erased person's consent and contact points. */
export interface EraserTx {
  readonly tenantId: string;
  readonly db: Tx;
}

/**
 * The deletion role's view (PADR-031 step 5, M11-14): inside one offboarded tenant's context, deletes that tenant's rows.
 * DELETE only: it reads no tenant column.
 */
export interface DeleterTx {
  readonly tenantId: string;
  readonly db: Tx;
}

export type Isolation = 'read committed' | 'repeatable read' | 'serializable';
export interface TxOptions {
  isolation?: Isolation;
  statementTimeoutMs?: number;
}

export class NestedTransactionError extends Error {
  constructor() {
    super('a database transaction is already open in this unit of work; pass the transaction instead');
  }
}

/**
 * M17-23 (PADR-103): the check of withProvisionerChecked did not finish within the statement timeout (an application-pool
 * connection included); the write was rolled back and nothing was written. Safe to try again.
 */
export class ProvisionerCheckTimeout extends Error {
  readonly code = 'provisioner_check_timeout';
  constructor() {
    super('the check before a provisioning write did not finish in time; nothing was written');
  }
}

/** M12-09: this process was not given the role that removes sign-ins (every process but the operator's tool). */
export class IdentityRemoverUnavailable extends Error {
  readonly code = 'identity_remover_unavailable';
  constructor() {
    super('identity_remover_unavailable: this process has no access to the role crm_identity_remover');
  }
}

/**
 * A deadlock (40P01) or serialization failure (40001): PostgreSQL rolled the whole transaction back, so the same
 * request may simply run again. The HTTP error handler answers these 503 with Retry-After instead of 500.
 */
export function isRetryableConflict(e: unknown): boolean {
  if (typeof e !== 'object' || e === null) return false;
  const code = (e as { code?: unknown }).code;
  return code === '40P01' || code === '40001';
}

const openTransaction = new AsyncLocalStorage<true>();

/** `readOnlyFromHere` was called inside `withSavepoint`, where a rollback of the savepoint would lift it again. */
export class ReadOnlyInsideSavepointError extends Error {
  constructor() {
    super('read-only must start in the transaction itself, not inside a savepoint');
  }
}

/**
 * From here to the end of this transaction nothing can be written (M16-08e, "try it"). PostgreSQL then refuses every
 * INSERT, UPDATE, DELETE, MERGE, nextval, row lock, NOTIFY and DDL (SQLSTATE 25006), so a write fails loudly and the whole
 * transaction rolls back. It cannot be undone: once a query has run, PostgreSQL refuses to go back to read-write (25001),
 * also through `set_config`. The one way it could be lifted is a rollback of a savepoint it was set inside, so it is
 * refused there. Called after sign-in, which may stamp the session's "last seen" time in the same transaction.
 */
export async function readOnlyFromHere(tx: { db: Tx }): Promise<void> {
  if (insideSavepoint()) throw new ReadOnlyInsideSavepointError();
  const r = await sql<{ mode: string }>`
    select pg_catalog.set_config('transaction_read_only', 'on', true) as mode`.execute(tx.db);
  if (r.rows[0]?.mode !== 'on') throw new Error('transaction_not_read_only');
}

/**
 * No just-in-time compilation for the dispatcher (M12-24). It runs short queries over the whole work queue, every second and
 * in every pool. After a backlog PostgreSQL estimates the claim as very expensive and compiles it on every run, which takes far
 * longer than the query, until the table's statistics are renewed. It is sent when a connection opens, so test it before PgBouncer or
 * RDS Proxy is put in between: PgBouncer refuses or drops `options` unless it is configured for it.
 */
const DISPATCHER_OPTIONS = '-c jit=off';

function makePool(cfg: Config['db'], role: DbRoleConfig, name: string, options?: string): Kysely<DB> {
  const pool = new pg.Pool({
    host: cfg.host,
    port: cfg.port,
    database: cfg.database,
    user: role.user,
    password: role.password,
    max: role.poolSize,
    application_name: `crm:${name}`,
    ...(options ? { options } : {}),
    statement_timeout: cfg.statementTimeoutMs,
    idle_in_transaction_session_timeout: Math.max(cfg.statementTimeoutMs * 2, 10_000),
  });
  // PostgreSQL can end an idle connection at any time (failover, restart, administrator shutdown, a dropped
  // database). Without a listener the pool's 'error' event is an uncaught exception that stops the process. The pool
  // discards the broken client by itself and the next query opens a new one; readiness reports a database that stays
  // away. Nothing from the error is logged here: its text can name the database and the role.
  pool.on('error', () => undefined);
  return new Kysely<DB>({ dialect: new PostgresDialect({ pool }) });
}

async function run<T>(
  db: Kysely<DB>,
  opts: TxOptions | undefined,
  body: (trx: Tx) => Promise<T>,
): Promise<T> {
  if (openTransaction.getStore()) throw new NestedTransactionError();
  return openTransaction.run(true, () => {
    let builder = db.transaction();
    if (opts?.isolation) builder = builder.setIsolationLevel(opts.isolation);
    return builder.execute(async (trx) => {
      if (opts?.statementTimeoutMs !== undefined) {
        await sql`select pg_catalog.set_config('statement_timeout', ${String(opts.statementTimeoutMs)}, true)`.execute(
          trx,
        );
      }
      return body(trx);
    });
  });
}

export class Database {
  readonly #app: Kysely<DB>;
  readonly #dispatcher: Kysely<DB>;
  readonly #provisioner: Kysely<DB>;
  readonly #router: Kysely<DB>;
  readonly #eraser: Kysely<DB>;
  readonly #connector: Kysely<DB>;
  readonly #deleter: Kysely<DB>;
  readonly #identityRemover: Kysely<DB> | undefined;
  /** the longest withProvisionerChecked waits for its check (connection included): the statement timeout */
  readonly #checkWaitMs: number;

  /** `identityRemover`: only the operator's tool gives it (config `identityRemoverRole`); without it that pool does not exist. */
  constructor(cfg: Config['db'], opts: { identityRemover?: DbRoleConfig | undefined } = {}) {
    this.#app = makePool(cfg, cfg.app, 'app');
    this.#checkWaitMs = cfg.statementTimeoutMs;
    this.#dispatcher = makePool(cfg, cfg.dispatcher, 'dispatcher', DISPATCHER_OPTIONS);
    this.#provisioner = makePool(cfg, cfg.provisioner, 'provisioner');
    this.#router = makePool(cfg, cfg.router, 'router');
    this.#eraser = makePool(cfg, cfg.eraser, 'eraser');
    this.#connector = makePool(cfg, cfg.connector, 'connector');
    this.#deleter = makePool(cfg, cfg.deleter, 'deleter');
    this.#identityRemover = opts.identityRemover
      ? makePool(cfg, opts.identityRemover, 'identity-remover')
      : undefined;
  }

  /** BEGIN → tenant context (local to this transaction) → fn → COMMIT; ROLLBACK on error. */
  withTenant<T>(tenantId: string, fn: (tx: TenantTx) => Promise<T>, opts?: TxOptions): Promise<T> {
    if (!isUuid(tenantId)) return Promise.reject(new Error('tenant id must be a uuid'));
    return run(this.#app, opts, async (trx) => {
      await sql`select pg_catalog.set_config('app.tenant_id', ${tenantId}, true)`.execute(trx);
      return fn({ tenantId, db: trx });
    });
  }

  /** Application role without tenant context: platform tables only (identity lookup and the like). */
  withPlatform<T>(fn: (tx: PlatformTx) => Promise<T>, opts?: TxOptions): Promise<T> {
    return run(this.#app, opts, (trx) => fn({ db: trx }));
  }

  /** Dispatcher role (crm_dispatcher): discovery and claims only. */
  withDispatcher<T>(fn: (tx: DispatcherTx) => Promise<T>, opts?: TxOptions): Promise<T> {
    return run(this.#dispatcher, opts, (trx) => fn({ db: trx }));
  }

  /** Provisioning role: creates a tenant's first rows inside that tenant's context; cannot read them. */
  withProvisioner<T>(tenantId: string, fn: (tx: TenantTx) => Promise<T>): Promise<T> {
    if (!isUuid(tenantId)) return Promise.reject(new Error('tenant id must be a uuid'));
    return run(this.#provisioner, undefined, async (trx) => {
      await sql`select pg_catalog.set_config('app.tenant_id', ${tenantId}, true)`.execute(trx);
      return fn({ tenantId, db: trx });
    });
  }

  /**
   * A provisioning write that has to be checked first, by readers the provisioning role is not (it may insert the tenant's
   * billing rows but never read them). In this order: the write transaction opens, `lockKey` is taken as an advisory lock
   * until it ends (so writers with the same key, in any process, go one at a time), THEN `check` reads as the tenant on the
   * application pool while the lock is held, read-only, and only then `write` runs and the write commits. A refusal thrown by
   * `check` rolls the write back; nothing was written.
   *
   * THE ONLY NESTED TRANSACTION (PADR-103, accepted by the owner 2026-12-27): `check` runs in a second transaction while the
   * write transaction is open. Allowed here only because that one is read-only and on a DIFFERENT pool and connection, so it
   * cannot see or change the open write and cannot wait for it (only writers take the lock). Every other path keeps the rule:
   * one transaction per unit of work (NestedTransactionError).
   *
   * The check is bounded (M17-23): it must finish within the statement timeout, waiting for an application-pool connection
   * included. Otherwise the write is rolled back with ProvisionerCheckTimeout and nothing is written; a full application
   * pool cannot leave the provisioning session open until the server ends it (idle_in_transaction_session_timeout). A check
   * that gets its connection later only reads, and its outcome is dropped.
   */
  withProvisionerChecked<C, T>(
    tenantId: string,
    lockKey: string,
    check: (tx: TenantTx) => Promise<C>,
    write: (tx: TenantTx, checked: C) => Promise<T>,
  ): Promise<T> {
    if (!isUuid(tenantId)) return Promise.reject(new Error('tenant id must be a uuid'));
    return run(this.#provisioner, undefined, async (trx) => {
      await sql`select pg_catalog.set_config('app.tenant_id', ${tenantId}, true)`.execute(trx);
      await sql`select pg_advisory_xact_lock(hashtextextended(${lockKey}, 0))`.execute(trx);
      let timedOut = false;
      let timer: NodeJS.Timeout | undefined;
      const inner = openTransaction.exit(() =>
        run(this.#app, undefined, async (read) => {
          if (timedOut) throw new ProvisionerCheckTimeout();
          await sql`select pg_catalog.set_config('app.tenant_id', ${tenantId}, true)`.execute(read);
          await readOnlyFromHere({ db: read });
          return check({ tenantId, db: read });
        }),
      );
      const bound = new Promise<never>((_, reject) => {
        timer = setTimeout(() => {
          timedOut = true;
          reject(new ProvisionerCheckTimeout());
        }, this.#checkWaitMs);
      });
      // the loser of the race settles later; its outcome is dropped (never an unhandled rejection)
      inner.catch(() => undefined);
      bound.catch(() => undefined);
      let checked: C;
      try {
        checked = await Promise.race([inner, bound]);
      } finally {
        clearTimeout(timer);
      }
      return write({ tenantId, db: trx }, checked);
    });
  }

  /** Router role (crm_router): reads the routing table, parks unroutable notifications (PADR-045). */
  withRouter<T>(fn: (tx: RouterTx) => Promise<T>, opts?: TxOptions): Promise<T> {
    return run(this.#router, opts, (trx) => fn({ db: trx }));
  }

  /**
   * Erasure role (crm_eraser) inside one tenant's context. Only the erasure work calls it (repo rule
   * eraser-only-in-erasure); its grants are the short list in tools/checks/db-catalog.ts.
   */
  withEraser<T>(tenantId: string, fn: (tx: EraserTx) => Promise<T>, opts?: TxOptions): Promise<T> {
    if (!isUuid(tenantId)) return Promise.reject(new Error('tenant id must be a uuid'));
    return run(this.#eraser, opts, async (trx) => {
      await sql`select pg_catalog.set_config('app.tenant_id', ${tenantId}, true)`.execute(trx);
      return fn({ tenantId, db: trx });
    });
  }

  /**
   * Connection-setup role (crm_connector): the only role that writes the routing table and the messaging connection
   * (PADR-081, 05f 514). Inside the tenant's own context. Only the connect-WhatsApp command uses it (repo rule
   * connector-only-in-connection-setup); its grants are the short list in tools/checks/db-catalog.ts.
   */
  withConnector<T>(tenantId: string, fn: (tx: TenantTx) => Promise<T>, opts?: TxOptions): Promise<T> {
    if (!isUuid(tenantId)) return Promise.reject(new Error('tenant id must be a uuid'));
    return run(this.#connector, opts, async (trx) => {
      await sql`select pg_catalog.set_config('app.tenant_id', ${tenantId}, true)`.execute(trx);
      return fn({ tenantId, db: trx });
    });
  }

  /**
   * Deletion role (crm_deleter) inside one tenant's context (PADR-031 step 5, M11-14). Only the offboarding tool's
   * deletion step calls it (src/platform/tenancy/offboarding.ts); its grants are DELETE on the tenant tables a deleted
   * tenant does not keep (migration of M11-14).
   */
  withDeleter<T>(tenantId: string, fn: (tx: DeleterTx) => Promise<T>, opts?: TxOptions): Promise<T> {
    if (!isUuid(tenantId)) return Promise.reject(new Error('tenant id must be a uuid'));
    return run(this.#deleter, opts, async (trx) => {
      await sql`select pg_catalog.set_config('app.tenant_id', ${tenantId}, true)`.execute(trx);
      return fn({ tenantId, db: trx });
    });
  }

  /**
   * The role that removes unused sign-ins (crm_identity_remover), in one deleted tenant's context (M12-09). Only
   * src/platform/tenancy/unused-identities.ts calls it (test/identity-remover-callers.test.ts); its grants are the short list
   * in tools/checks/db-catalog.ts. The API and the workers have no pool for it: there it fails (IdentityRemoverUnavailable).
   */
  withIdentityRemover<T>(tenantId: string, fn: (tx: DeleterTx) => Promise<T>): Promise<T> {
    if (!isUuid(tenantId)) return Promise.reject(new Error('tenant id must be a uuid'));
    const pool = this.#identityRemover;
    if (!pool) return Promise.reject(new IdentityRemoverUnavailable());
    return run(pool, undefined, async (trx) => {
      await sql`select pg_catalog.set_config('app.tenant_id', ${tenantId}, true)`.execute(trx);
      return fn({ tenantId, db: trx });
    });
  }

  async close(): Promise<void> {
    await Promise.all([
      this.#identityRemover?.destroy(),
      this.#deleter.destroy(),
      this.#eraser.destroy(),
      this.#connector.destroy(),
      this.#app.destroy(),
      this.#dispatcher.destroy(),
      this.#provisioner.destroy(),
      this.#router.destroy(),
    ]);
  }
}
