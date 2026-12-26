// The admin's Page requests (M5-04; as M4-10 does for WhatsApp, src/platform/messaging/settings.ts).
//
// Connect, reconnect, pause, resume and remove need the crm_connector role and Meta calls, and the HTTP pipeline keeps
// one tenant transaction open for the whole request (a second one is a NestedTransactionError). So they are
// asynchronous: the route checks the permission and the input, puts a token into the secret store, writes one
// `inbound.meta_page_request` row (`pending`) and queues one work item in the request's own transaction. The work kind
// below runs the command of src/platform/leadads/connection.ts OUTSIDE any transaction and ends the row `done` or
// `failed` with one fixed code; the row's secret reference is cleared when it ends.
//
// The work kind `leadads.page_request` (pool a: an external write):
//   1. a tenant transaction reads the request (another tenant's id is missing: dead `request_missing`, nothing is
//      called); a request that already ended completes the item and nothing else;
//   2. a connect whose token a live connection already holds (an earlier attempt got past the claim: a crash, a lost
//      lease or a timeout) is FINISHED, not run again: subscribe if Meta says it is not, the sweep, the question read
//      and the map copy, each safe to repeat; only then `done`. Otherwise the connect runs; a run that stops on the
//      item's time (`ctx.signal`) does nothing more and leaves the rest to the next attempt;
//   3. the command runs outside any transaction (its own connector and tenant transactions);
//   4. a second tenant transaction records the result, fenced by the claim, and completes the item.
// Every kind may run again after an unexpected error (each is safe to repeat); after the last attempt the request is
// `failed` `provider_failed`. A request whose item can never run (dropped because the requester's Membership was
// removed, dead-lettered, gone) is ended by the dead-letter hook at once, or by the hourly request sweep below, so no
// request stays `pending` for ever and no token stays behind (unless a live connection holds it).
// Work items, logs and request rows carry ids and fixed codes only: no token, no secret reference, no Meta text.
import type { Clock } from '../clock/index.ts';
import { sql, type TenantTx } from '../db/index.ts';
import type { MetaPageRequestTable } from '../db/schema.ts';
import { isUuid, uuidv7 } from '../ids.ts';
import type { Logger } from '../log/index.ts';
import { MOVE_REQUEST_KEY, MOVE_REQUEST_LEASE_MS, type MoveRequest } from '../messaging/settings.ts';
import { createAccess, platformPermissions } from '../policy/index.ts';
import { savesDoneIn } from '../tenancy/connect-guard.ts';
import { outsideKind } from '../tenancy/outside.ts';
import { enqueue, type WorkContext, type WorkKind, type WorkRegistry } from '../work/index.ts';
import {
  connectMetaPage,
  finishMetaPageConnect,
  MetaPageAborted,
  MetaPageError,
  type MetaPageErrorCode,
  type PageDeps,
  reconnectMetaPage,
  removeMetaPage,
  setMetaPagePaused,
} from './connection.ts';

export const PAGE_REQUEST_KIND = 'leadads.page_request';
export const PAGE_REQUEST_SWEEP_KIND = 'leadads.page_request_sweep';
/** How often the request sweep runs while a request of the tenant is pending. */
export const PAGE_REQUEST_SWEEP_INTERVAL_MS = 3_600_000;
/** A pending request younger than this is never the sweep's (its item may simply not have run yet). */
export const PAGE_REQUEST_STALE_MS = 30 * 60_000;
const SWEEP_BATCH = 100;
export const PAGE_REQUEST_KINDS = ['connect', 'reconnect', 'pause', 'resume', 'remove'] as const;
export type PageRequestKind = (typeof PAGE_REQUEST_KINDS)[number];
/** The secret store's purpose code of a Page token. */
export const META_PAGE_TOKEN_PURPOSE = 'meta_page_token';
const REQUEST_MAX_ATTEMPTS = 3;
const INTEGRATIONS_MANAGE = 'integrations.manage';

export interface PageRequestView {
  readonly id: string;
  readonly kind: PageRequestKind;
  readonly connectionId: string | null;
  readonly status: 'pending' | 'done' | 'failed';
  readonly errorCode: MetaPageErrorCode | null;
  readonly createdAt: Date;
  readonly updatedAt: Date;
  readonly completedAt: Date | null;
}

const REQUEST_COLUMNS = [
  'id',
  'kind',
  'connection_id',
  'status',
  'error_code',
  'created_at',
  'updated_at',
  'completed_at',
] as const;

type RequestRow = {
  id: string;
  kind: MetaPageRequestTable['kind'];
  connection_id: string | null;
  status: 'pending' | 'done' | 'failed';
  error_code: MetaPageErrorCode | null;
  created_at: unknown;
  updated_at: unknown;
  completed_at: unknown;
};

const date = (v: unknown): Date => new Date(v as string | Date);
const requestView = (r: RequestRow): PageRequestView => ({
  id: r.id,
  kind: r.kind,
  connectionId: r.connection_id,
  status: r.status,
  errorCode: r.error_code,
  createdAt: date(r.created_at),
  updatedAt: date(r.updated_at),
  completedAt: r.completed_at === null ? null : date(r.completed_at),
});

/** The caller's Idempotency-Key was already used for another Page request of this tenant. */
export class PageRequestKeyUsed extends Error {
  constructor() {
    super('page request: idempotency key already used');
    this.name = 'PageRequestKeyUsed';
  }
}

export interface NewPageRequest {
  readonly kind: PageRequestKind;
  readonly idempotencyKey: string;
  readonly correlationId: string;
  /** every kind but connect names its connection */
  readonly connectionId?: string;
  /** connect and reconnect: the Page token the route has just put into the secret store */
  readonly secretRef?: string;
  /** connect only */
  readonly pageId?: string;
  readonly pageName?: string;
  readonly defaultLocationId?: string;
  /** a person's request: the work re-checks the Membership before it runs (PADR-039) */
  readonly membershipId?: string;
}

/** Writes the `pending` request and queues its one work item, in the caller's (the route's) transaction. */
export async function createPageRequest(
  tx: TenantTx,
  registry: WorkRegistry,
  clock: Clock,
  input: NewPageRequest,
): Promise<PageRequestView> {
  const now = clock.now();
  let row: RequestRow;
  try {
    row = (await tx.db
      .insertInto('inbound.meta_page_request')
      .values({
        kind: input.kind,
        connection_id: input.connectionId ?? null,
        idempotency_key: input.idempotencyKey,
        secret_ref: input.secretRef ?? null,
        page_id: input.pageId ?? null,
        page_name: input.pageName ?? null,
        default_location_id: input.defaultLocationId ?? null,
        requested_by_membership: input.membershipId ?? null,
        created_at: now,
        updated_at: now,
      })
      .returning([...REQUEST_COLUMNS])
      .executeTakeFirstOrThrow()) as RequestRow;
  } catch (e) {
    if ((e as { code?: string; constraint?: string } | null)?.code === '23505')
      throw new PageRequestKeyUsed();
    throw e;
  }
  const itemId = await enqueue(tx, registry, clock, {
    kind: PAGE_REQUEST_KIND,
    correlationId: input.correlationId,
    refType: 'meta_page_request',
    refId: row.id,
    // one at a time per connection, in the order asked (a pause and a resume never overtake each other)
    orderingKey: `leadads_page:${input.connectionId ?? row.id}`,
    notBefore: now,
    ...(input.membershipId !== undefined ? { membershipId: input.membershipId } : {}),
  });
  if (itemId !== null)
    await tx.db
      .updateTable('inbound.meta_page_request')
      .set({ work_item_id: itemId })
      .where('id', '=', row.id)
      .execute();
  // the tenant's request sweep (coalesced: one waiting at most): ends this request if its item can never run
  await schedulePageRequestSweep(tx, registry, clock, input.correlationId);
  return requestView(row);
}

/** One request of this tenant, or undefined (another tenant's, an unknown and a malformed id answer the same). */
export async function getPageRequest(tx: TenantTx, id: string): Promise<PageRequestView | undefined> {
  if (!isUuid(id)) return undefined;
  const r = await tx.db
    .selectFrom('inbound.meta_page_request')
    .select([...REQUEST_COLUMNS])
    .where('id', '=', id)
    .executeTakeFirst();
  return r ? requestView(r as RequestRow) : undefined;
}

// ---------------------------------------------------------------------------------------------------------------------
// The work kind

/** What the kind runs with: the Page commands' dependencies, and an optional logger for the done and error lines. */
export type PageRequestDeps = PageDeps & { readonly logger?: Logger };

type Result = { status: 'done'; connectionId?: string } | { status: 'failed'; code: MetaPageErrorCode };
const failed = (code: MetaPageErrorCode): Result => ({ status: 'failed', code });

async function stillPermitted(clock: Clock, tx: TenantTx, membershipId: string | null): Promise<boolean> {
  if (membershipId === null) return true; // a service client's request: its token was checked at the route
  const access = createAccess({
    tx,
    catalogue: platformPermissions(),
    actor: { kind: 'membership', id: membershipId },
    clock,
  });
  return access.can(INTEGRATIONS_MANAGE);
}

/** Whether this run is the item's last try (by claims, or by recorded failures). */
async function isLastTry(ctx: WorkContext): Promise<boolean> {
  if (ctx.item.attempt >= REQUEST_MAX_ATTEMPTS) return true;
  const r = await ctx.inTenant((tx) =>
    tx.db
      .selectFrom('platform.work_item')
      .select('failures')
      .where('id', '=', ctx.item.id)
      .executeTakeFirst(),
  );
  return (r?.failures ?? 0) + 1 >= REQUEST_MAX_ATTEMPTS;
}

export function pageRequestKind(deps: PageRequestDeps): WorkKind {
  const log = (tenantId: string, correlationId: string) => deps.logger?.with({ tenantId, correlationId });
  const drop = (ref: string | null, tenantId: string) =>
    ref === null
      ? Promise.resolve()
      : deps.secrets
          .remove(ref as Parameters<PageDeps['secrets']['remove']>[0], tenantId)
          .catch(() => undefined);
  return {
    name: PAGE_REQUEST_KIND,
    pool: 'a', // an external write: Meta's subscription and the routing table
    priority: 1, // staff wait for it on the screen
    orderingKey: 'required', // one at a time per connection, in the order asked
    expiry: {
      kind: 'never',
      reason: 'every request must end done or failed; the screen waits for it and a late run is still right',
    },
    pause: { maintenance: 'hold', suspended: 'hold' },
    retry: { maxAttempts: REQUEST_MAX_ATTEMPTS, baseDelayMs: 30_000, maxDelayMs: 300_000 },
    leaseMs: 240_000,
    timeoutMs: 180_000,
    deadLetterOwner: 'platform_operations',
    // a dead item ends its request at once (failed provider_failed, the token deleted unless a connection holds it):
    // the screen does not wait for the hourly sweep. A connect that died after its claim (a timeout on the last
    // attempt) is undone first, as the last-try path of runConnect does. A hook that cannot do its work says so.
    onDeadLetter: (item) => {
      void undoAndEndRequestOfDeadItem(deps, item.tenantId, item.id).catch(() =>
        log(item.tenantId, item.id)?.warn('leadads.page_request_dead_letter_failed', {
          work_item_id: item.id,
          error_code: 'dead_letter_hook_failed',
        }),
      );
    },
    handler: async (ctx) => {
      const details = await ctx.details();
      if (details.refType !== 'meta_page_request' || !isUuid(details.refId))
        return { status: 'dead', errorCode: 'bad_work_item' };
      const requestId = details.refId;
      const tenantId = ctx.item.tenantId;
      const correlationId = details.correlationId;

      const loaded = await ctx.inTenant(async (tx) => {
        const r = await tx.db
          .selectFrom('inbound.meta_page_request')
          .selectAll()
          .where('id', '=', requestId)
          .executeTakeFirst();
        if (r && r.status !== 'pending') {
          await ctx.completeIn(tx);
          return 'ended' as const;
        }
        return r
          ? { row: r, permitted: await stillPermitted(deps.clock, tx, r.requested_by_membership) }
          : undefined;
      });
      // "record not found" is an error (PADR-019): another tenant's request id lands here too, and nothing is called
      if (loaded === undefined) return { status: 'dead', errorCode: 'request_missing' };
      if (loaded === 'ended') return { status: 'done' };
      const req = loaded.row;

      let result: Result;
      try {
        if (!loaded.permitted) {
          // the requester lost integrations.manage since asking: nothing is done (the token goes below)
          result = failed('not_found');
        } else if (req.kind === 'connect') {
          result = await runConnect(deps, ctx, tenantId, req);
        } else {
          result = await run(deps, ctx, tenantId, req);
        }
      } catch (e) {
        // the item's time ran out: the pool has already recorded the attempt; the next one finishes or runs again
        if (e instanceof MetaPageAborted) return { status: 'retry', errorCode: 'timeout' };
        // an unexpected error (a database or secret store failure): every kind is safe to repeat (a connect that got
        // past its claim is finished by the next attempt), until the last attempt
        const last = await isLastTry(ctx);
        log(tenantId, correlationId)?.warn('leadads.page_request_error', {
          ref_type: 'meta_page_request',
          ref_id: requestId,
          error_code: 'unexpected',
        });
        if (!last) return { status: 'retry', errorCode: 'unexpected' };
        // a connect whose claim exists is the connection's, not a failure (its token stays with it)
        const held =
          req.kind === 'connect' && req.secret_ref !== null ? await heldBy(ctx, req.secret_ref) : undefined;
        result = held ? { status: 'done', connectionId: held } : failed('provider_failed');
      }
      // a failed request keeps no token behind (the commands delete theirs; this covers every other path), but never
      // one a live connection holds (a command that did its work and failed only afterwards)
      if (result.status === 'failed' && req.secret_ref !== null && !(await heldBy(ctx, req.secret_ref)))
        await drop(req.secret_ref, tenantId);

      await ctx.inTenant(async (tx) => {
        if (!(await ctx.stillClaimedIn(tx))) return; // the pool records "fenced"
        await endRequest(tx, deps.clock, requestId, result);
        await ctx.completeIn(tx);
      });
      log(tenantId, correlationId)?.info('leadads.page_request_done', {
        ref_type: 'meta_page_request',
        ref_id: requestId,
        reason_code: result.status === 'failed' ? result.code : `${req.kind}_done`,
      });
      return { status: 'done' };
    },
  };
}

/** Ends a pending request once (the update names `pending`); the secret reference is cleared. */
async function endRequest(tx: TenantTx, clock: Clock, requestId: string, result: Result): Promise<void> {
  const now = clock.now();
  await tx.db
    .updateTable('inbound.meta_page_request')
    .set({
      status: result.status,
      error_code: result.status === 'failed' ? result.code : null,
      ...(result.status === 'done' && result.connectionId !== undefined
        ? { connection_id: result.connectionId }
        : {}),
      secret_ref: null,
      updated_at: now,
      completed_at: now,
    })
    .where('id', '=', requestId)
    .where('status', '=', 'pending')
    .execute();
}

/** The live connection (active or paused) that holds this secret reference, if any. */
async function heldBy(ctx: WorkContext, secretRef: string): Promise<string | undefined> {
  return ctx.inTenant((tx) => heldIn(tx, secretRef));
}
async function heldIn(tx: TenantTx, secretRef: string): Promise<string | undefined> {
  const r = await tx.db
    .selectFrom('inbound.meta_page_connection')
    .select('id')
    .where('secret_ref', '=', secretRef)
    .where('status', 'in', ['active', 'paused'])
    .executeTakeFirst();
  return r?.id;
}

/**
 * A connect. A live connection holding the request's token means an earlier attempt got past the claim: it is finished
 * (each step safe to repeat), never claimed again. Otherwise the connect runs; if it is refused but a connection now
 * holds the token (an attempt that overlapped this one won the claim), that connection is finished instead.
 */
async function runConnect(
  deps: PageDeps,
  ctx: WorkContext,
  tenantId: string,
  req: {
    secret_ref: string | null;
    page_id: string | null;
    page_name: string | null;
    default_location_id: string | null;
  },
): Promise<Result> {
  if (req.secret_ref === null || req.page_id === null || req.page_name === null)
    return failed('invalid_input');
  const secretRef = req.secret_ref;
  let held = await heldBy(ctx, secretRef);
  if (held === undefined) {
    try {
      const view = await connectMetaPage(
        deps,
        tenantId,
        {
          secretRef,
          pageId: req.page_id,
          pageName: req.page_name,
          defaultLocationId: req.default_location_id,
        },
        { signal: ctx.signal, claim: ctx },
      );
      return { status: 'done', connectionId: view.id };
    } catch (e) {
      if (!(e instanceof MetaPageError)) throw e;
      held = await heldBy(ctx, secretRef);
      if (held === undefined) return failed(e.code);
    }
  }
  try {
    await finishMetaPageConnect(deps, tenantId, held, {
      signal: ctx.signal,
      claim: ctx,
    });
    return { status: 'done', connectionId: held };
  } catch (e) {
    if (e instanceof MetaPageAborted) throw e;
    // the claim stays while attempts remain (the next one finishes it); on the last one it is undone (the Page is
    // removed, its token deleted) so staff connect again
    if (!(await isLastTry(ctx))) throw e instanceof MetaPageError ? new Error('finish_failed') : e;
    await removeMetaPage(deps, tenantId, held).catch(() => undefined);
    return failed(e instanceof MetaPageError ? e.code : 'provider_failed');
  }
}

/** One request through the Page commands, outside any transaction. A MetaPageError is a result, not an error. */
async function run(
  deps: PageDeps,
  ctx: WorkContext,
  tenantId: string,
  req: {
    kind: PageRequestKind;
    connection_id: string | null;
    secret_ref: string | null;
    page_id: string | null;
    page_name: string | null;
    default_location_id: string | null;
  },
): Promise<Result> {
  try {
    switch (req.kind) {
      case 'connect':
        return failed('invalid_input'); // a connect goes through runConnect
      case 'reconnect':
        if (req.connection_id === null) return failed('not_found');
        if (req.secret_ref === null) return failed('invalid_input');
        await reconnectMetaPage(deps, tenantId, req.connection_id, req.secret_ref, { claim: ctx });
        return { status: 'done' };
      case 'pause':
      case 'resume':
        if (req.connection_id === null) return failed('not_found');
        await setMetaPagePaused(deps, tenantId, req.connection_id, req.kind === 'pause');
        return { status: 'done' };
      case 'remove':
        if (req.connection_id === null) return failed('not_found');
        await removeMetaPage(deps, tenantId, req.connection_id);
        return { status: 'done' };
    }
  } catch (e) {
    if (e instanceof MetaPageError) return failed(e.code);
    throw e;
  }
}

// ---------------------------------------------------------------------------------------------------------------------
// Ending requests whose item can never run: the dead-letter hook and the request sweep (M5-04 isolation audit)

/**
 * Ends the pending request of a dead work item (the item's tenant, by the item id): `failed` `provider_failed`, and
 * after the commit its token is deleted unless a live connection holds it. Answers whether a request was ended.
 */
export async function endRequestOfDeadItem(
  deps: Pick<PageDeps, 'db' | 'clock' | 'secrets'>,
  tenantId: string,
  itemId: string,
): Promise<boolean> {
  if (!isUuid(itemId)) return false;
  const ref = await deps.db.withTenant(tenantId, async (tx) => {
    const r = await tx.db
      .selectFrom('inbound.meta_page_request')
      .select(['id', 'secret_ref'])
      .where('work_item_id', '=', itemId)
      .where('status', '=', 'pending')
      .forUpdate()
      .executeTakeFirst();
    if (!r) return undefined;
    await endRequest(tx, deps.clock, r.id, failed('provider_failed'));
    await savesDoneIn(tx, itemId); // its worker may be saving right now
    return {
      ref: r.secret_ref,
      keep: r.secret_ref !== null && (await heldIn(tx, r.secret_ref)) !== undefined,
    };
  });
  if (!ref) return false;
  // after the commit: a rolled-back end never deletes a token a request still names
  if (ref.ref !== null && !ref.keep) await removeSecret(deps, ref.ref, tenantId);
  return true;
}

/**
 * The request kind's dead-letter hook (M5-04 low L1). A pending CONNECT whose token a live connection holds got past
 * its claim and then died (a timeout on the last attempt): the connection is undone as the last-try path of runConnect
 * does (`removeMetaPage`: unsubscribe tried, route disconnected, token deleted; a dead token ends
 * `unsubscribe_unconfirmed` with its alert). Only then the request ends failed `provider_failed`. A reconnect never
 * removes its connection (its new token may already be the connection's). An undo that fails is said (ids and a code
 * only) and the request is still ended (its token stays with the live connection); any other failure is thrown to the
 * caller, which says it.
 */
async function undoAndEndRequestOfDeadItem(
  deps: PageRequestDeps,
  tenantId: string,
  itemId: string,
): Promise<boolean> {
  if (!isUuid(itemId)) return false;
  const held = await deps.db.withTenant(tenantId, async (tx) => {
    const r = await tx.db
      .selectFrom('inbound.meta_page_request')
      .select(['kind', 'secret_ref'])
      .where('work_item_id', '=', itemId)
      .where('status', '=', 'pending')
      .executeTakeFirst();
    if (r?.kind !== 'connect' || r.secret_ref === null) return undefined;
    await savesDoneIn(tx, itemId); // its worker may be saving right now: that connection is undone too
    return heldIn(tx, r.secret_ref);
  });
  if (held !== undefined) {
    try {
      await removeMetaPage(deps, tenantId, held);
    } catch {
      deps.logger?.with({ tenantId, correlationId: itemId }).warn('leadads.page_request_undo_failed', {
        work_item_id: itemId,
        ref_type: 'meta_page_connection',
        ref_id: held,
        error_code: 'undo_failed',
      });
    }
  }
  return endRequestOfDeadItem(deps, tenantId, itemId);
}

const removeSecret = (deps: Pick<PageDeps, 'secrets'>, ref: string, tenantId: string) =>
  deps.secrets.remove(ref as Parameters<PageDeps['secrets']['remove']>[0], tenantId).catch(() => undefined);

/**
 * One item per tenant, armed when a request is made and re-armed hourly by itself while a request of the tenant is
 * pending. It ends every pending request older than 30 minutes whose work item can no longer run (missing, dropped,
 * dead or finished without ending the request) as `failed` `provider_failed`, clears its token reference and, after the
 * commit, deletes the token unless a live connection holds it. A request whose item is ready or claimed is the request
 * kind's, never the sweep's.
 */
export function pageRequestSweepKind(deps: PageRequestDeps): WorkKind {
  return {
    name: PAGE_REQUEST_SWEEP_KIND,
    // housekeeping, not a Meta call; not pool a, so a run sees the request items that pool already dropped
    pool: 'b',
    priority: 3,
    orderingKey: 'none',
    expiry: {
      kind: 'never',
      reason: 'a late sweep still ends the same requests; ending the chain early would leave them pending',
    },
    pause: { maintenance: 'hold', suspended: 'hold' },
    retry: { maxAttempts: 8, baseDelayMs: 30_000, maxDelayMs: 15 * 60_000 },
    leaseMs: 120_000,
    timeoutMs: 60_000,
    deadLetterOwner: 'platform_operations',
    // the chain must not end while requests may be pending (M5-04 low L3): say it, and arm a fresh sweep in the same
    // tenant (an interval from now); a failed re-arm is said too (ids and a code only, never the error text)
    onDeadLetter: (item, errorCode) => {
      const say = deps.logger?.with({ tenantId: item.tenantId, correlationId: item.id });
      void deps.db
        .withTenant(item.tenantId, (tx) => schedulePageRequestSweep(tx, deps.registry, deps.clock, item.id))
        .then(
          () =>
            say?.warn('leadads.page_request_sweep_rearmed', {
              work_item_id: item.id,
              error_code: errorCode,
            }),
          () =>
            say?.warn('leadads.page_request_sweep_rearm_failed', {
              work_item_id: item.id,
              error_code: 'rearm_failed',
            }),
        );
    },
    handler: async (ctx) => {
      const d = await ctx.details();
      const refs: string[] = [];
      let ended = 0;
      await ctx.inTenant(async (tx): Promise<void> => {
        if (!(await ctx.stillClaimedIn(tx))) return; // the pool records "fenced"
        const cutoff = new Date(deps.clock.now().getTime() - PAGE_REQUEST_STALE_MS);
        const rows = await sql<{ id: string; secret_ref: string | null; work_item_id: string | null }>`
          select r.id, r.secret_ref, r.work_item_id
            from inbound.meta_page_request r
            left join platform.work_item w on w.id = r.work_item_id
           where r.status = 'pending'
             and r.created_at < ${cutoff}
             and (w.id is null or w.state not in ('ready', 'claimed'))
           order by r.created_at
           limit ${SWEEP_BATCH}
           for update of r skip locked`.execute(tx.db);
        for (const r of rows.rows) {
          await endRequest(tx, deps.clock, r.id, failed('provider_failed'));
          ended++;
          if (r.work_item_id !== null) await savesDoneIn(tx, r.work_item_id); // its worker may be saving right now
          // a token a live connection holds is that connection's: never deleted here
          if (r.secret_ref !== null && (await heldIn(tx, r.secret_ref)) === undefined)
            refs.push(r.secret_ref);
        }
        const left = await tx.db
          .selectFrom('inbound.meta_page_request')
          .select('id')
          .where('status', '=', 'pending')
          .limit(1)
          .executeTakeFirst();
        if (left) await schedulePageRequestSweep(tx, deps.registry, deps.clock, d.correlationId);
        await ctx.completeIn(tx);
      });
      // after the commit: a rolled-back sweep never deletes a token a request still names
      for (const ref of refs) await removeSecret(deps, ref, ctx.item.tenantId);
      if (ended > 0)
        deps.logger
          ?.with({ tenantId: ctx.item.tenantId, correlationId: d.correlationId })
          .info('leadads.page_request_swept', {
            ref_type: 'meta_page_request',
            count: ended,
            reason_code: 'item_not_runnable',
          });
      return { status: 'done' };
    },
  };
}

/** The tenant's one waiting request sweep (coalesced), an interval from now; nothing where the kind is not registered. */
export async function schedulePageRequestSweep(
  tx: TenantTx,
  registry: WorkRegistry,
  clock: Clock,
  correlationId: string,
): Promise<void> {
  if (!registry.all().some((k) => k.name === PAGE_REQUEST_SWEEP_KIND)) return;
  await enqueue(tx, registry, clock, {
    kind: PAGE_REQUEST_SWEEP_KIND,
    correlationId,
    dedupeKey: 'page_request_sweep',
    notBefore: new Date(clock.now().getTime() + PAGE_REQUEST_SWEEP_INTERVAL_MS),
  });
}

// ---------------------------------------------------------------------------------------------------------------------
// Offboarding (M12-07): the Page tokens that only a pending request names

/** The tenant's requests that still name a token. `live`: an active or paused connection holds the same one. */
export async function pageRequestSecrets(
  tx: TenantTx,
): Promise<{ id: string; secretRef: string; live: boolean }[]> {
  const r = await sql<{ id: string; ref: string; live: boolean }>`
    select r.id, r.secret_ref as ref,
           exists (select 1 from inbound.meta_page_connection c
                    where c.status in ('active', 'paused') and c.secret_ref = r.secret_ref) as live
      from inbound.meta_page_request r
     where r.secret_ref is not null
     order by r.id`.execute(tx.db);
  return r.rows.map((x) => ({ id: x.id, secretRef: x.ref, live: x.live }));
}

/** Ends such a request once its token is gone, so the row says so: failed, no token named. */
export const endPageRequestWithoutSecret = (tx: TenantTx, clock: Clock, id: string): Promise<void> =>
  endRequest(tx, clock, id, failed('provider_failed'));

// ---------------------------------------------------------------------------------------------------------------------
// The move of a clinic (M12-02e): as src/platform/messaging/settings.ts does for WhatsApp

/** The pending `move:` Page requests of this tenant, and the done ones whose connection is still live. */
export async function movePageRequestsIn(tx: TenantTx): Promise<MoveRequest[]> {
  const rows = await tx.db
    .selectFrom('inbound.meta_page_request as r')
    .leftJoin('inbound.meta_page_connection as c', (j) =>
      j.onRef('c.id', '=', 'r.connection_id').on('c.status', 'in', ['active', 'paused']),
    )
    .select(['r.id', 'r.idempotency_key', 'r.secret_ref', 'r.status', 'c.id as live_id'])
    .where('r.kind', '=', 'connect')
    .where('r.idempotency_key', 'like', 'move:%')
    .where('r.status', '<>', 'failed')
    .orderBy('r.id')
    .execute();
  return rows.flatMap((r) => {
    const sourceId = MOVE_REQUEST_KEY.exec(r.idempotency_key)?.[1];
    if (!sourceId || (r.status === 'done' && r.live_id === null)) return [];
    return [{ id: r.id, sourceId, secretRef: r.secret_ref, connectionId: r.live_id }];
  });
}

/** Writes the pending request that names a Page token about to be stored; the caller commits it before it stores the token. */
export async function openMovePageRequest(
  tx: TenantTx,
  registry: WorkRegistry,
  clock: Clock,
  i: { sourceId: string; secretRef: string; pageId: string; pageName: string; correlationId: string },
): Promise<string> {
  const now = clock.now();
  const r = await tx.db
    .insertInto('inbound.meta_page_request')
    .values({
      kind: 'connect',
      idempotency_key: `move:${i.sourceId}:${uuidv7()}`,
      secret_ref: i.secretRef,
      page_id: i.pageId,
      page_name: i.pageName,
      created_at: now,
      updated_at: now,
    })
    .returning('id')
    .executeTakeFirstOrThrow();
  await schedulePageRequestSweep(tx, registry, clock, i.correlationId);
  return r.id;
}

/**
 * Takes a pending request for one run of the operator command. False: another run has it now. Without this, a second run would
 * fail to claim the same number or Page, and delete the secret the first run's connection lives on.
 */
export async function takeMovePageRequest(tx: TenantTx, clock: Clock, id: string): Promise<boolean> {
  const now = clock.now();
  const r = await tx.db
    .updateTable('inbound.meta_page_request')
    // later than created_at, which means "never taken", also when both happen at one clock time
    .set({ updated_at: new Date(now.getTime() + 1) })
    .where('id', '=', id)
    .where('status', '=', 'pending')
    .where((eb) =>
      eb.or([
        eb('updated_at', '=', eb.ref('created_at')),
        eb('updated_at', '<', new Date(now.getTime() - MOVE_REQUEST_LEASE_MS)),
      ]),
    )
    .returning('id')
    .executeTakeFirst();
  return r !== undefined;
}

/** The request led to this connection, which now owns the token. */
export const endMovePageRequestDone = (tx: TenantTx, clock: Clock, id: string, connectionId: string) =>
  endRequest(tx, clock, id, { status: 'done', connectionId });

/** Registers the request kind and its sweep (the composition root: the API enqueues them, the worker runs them). */
export function registerPageRequestKinds(registry: WorkRegistry, deps: PageRequestDeps): void {
  registry.register(outsideKind(pageRequestKind(deps))); // M12-19: never in a sandbox
  registry.register(pageRequestSweepKind(deps));
}
