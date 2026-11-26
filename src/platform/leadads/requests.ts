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
//   2. a connect claimed again (`attempt > 1`) is not run again: a live connection holding the request's secret is the
//      earlier run's success (`done`); otherwise the secret is deleted and the request is `failed` `provider_failed`;
//   3. the command runs outside any transaction (its own connector and tenant transactions);
//   4. a second tenant transaction records the result, fenced by the claim, and completes the item.
// Reconnect, pause, resume and remove may run again after an unexpected error (each is safe to repeat); after the last
// attempt the request is `failed` `provider_failed`, so no request stays `pending` for ever.
// Work items, logs and request rows carry ids and fixed codes only: no token, no secret reference, no Meta text.
import type { Clock } from '../clock/index.ts';
import type { TenantTx } from '../db/index.ts';
import type { MetaPageRequestTable } from '../db/schema.ts';
import { isUuid } from '../ids.ts';
import type { Logger } from '../log/index.ts';
import { createAccess, platformPermissions } from '../policy/index.ts';
import { enqueue, type WorkContext, type WorkKind, type WorkRegistry } from '../work/index.ts';
import {
  connectMetaPage,
  MetaPageError,
  type MetaPageErrorCode,
  type PageDeps,
  reconnectMetaPage,
  removeMetaPage,
  setMetaPagePaused,
} from './connection.ts';

export const PAGE_REQUEST_KIND = 'leadads.page_request';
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
  const drop = (ref: string | null) =>
    ref === null
      ? Promise.resolve()
      : deps.secrets.remove(ref as Parameters<PageDeps['secrets']['remove']>[0]).catch(() => undefined);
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
      if (!loaded.permitted) {
        // the requester lost integrations.manage since asking: nothing is done, and a stored token goes
        result = failed('not_found');
        await drop(req.secret_ref);
      } else if (req.kind === 'connect' && ctx.item.attempt > 1) {
        result = await reconcileConnect(ctx, req.secret_ref, drop);
      } else {
        try {
          result = await run(deps, tenantId, req);
        } catch {
          // an unexpected error (a database or secret store failure): a connect is never run again (it deleted its
          // secret already); the others are safe to repeat, until the last attempt
          const last = req.kind === 'connect' || (await isLastTry(ctx));
          log(tenantId, correlationId)?.warn('leadads.page_request_error', {
            ref_type: 'meta_page_request',
            ref_id: requestId,
            error_code: 'unexpected',
          });
          if (!last) return { status: 'retry', errorCode: 'unexpected' };
          result = failed('provider_failed');
        }
      }
      // a failed request keeps no token behind (the commands delete theirs; this covers every other path), but never
      // one a live connection holds (a command that did its work and failed only afterwards)
      if (result.status === 'failed' && req.secret_ref !== null && !(await heldBy(ctx, req.secret_ref)))
        await drop(req.secret_ref);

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
  const r = await ctx.inTenant((tx) =>
    tx.db
      .selectFrom('inbound.meta_page_connection')
      .select('id')
      .where('secret_ref', '=', secretRef)
      .where('status', 'in', ['active', 'paused'])
      .executeTakeFirst(),
  );
  return r?.id;
}

/**
 * A connect claimed again: it is not run again. A live connection holding the request's secret is the earlier run's
 * success. Otherwise the secret is deleted and the request fails, so staff connect again.
 */
async function reconcileConnect(
  ctx: WorkContext,
  secretRef: string | null,
  drop: (ref: string | null) => Promise<void>,
): Promise<Result> {
  if (secretRef === null) return failed('provider_failed');
  const held = await heldBy(ctx, secretRef);
  if (held) return { status: 'done', connectionId: held };
  await drop(secretRef);
  return failed('provider_failed');
}

/** One request through the Page commands, outside any transaction. A MetaPageError is a result, not an error. */
async function run(
  deps: PageDeps,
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
      case 'connect': {
        if (req.secret_ref === null || req.page_id === null || req.page_name === null)
          return failed('invalid_input');
        const view = await connectMetaPage(deps, tenantId, {
          secretRef: req.secret_ref,
          pageId: req.page_id,
          pageName: req.page_name,
          defaultLocationId: req.default_location_id,
        });
        return { status: 'done', connectionId: view.id };
      }
      case 'reconnect':
        if (req.connection_id === null) return failed('not_found');
        if (req.secret_ref === null) return failed('invalid_input');
        await reconnectMetaPage(deps, tenantId, req.connection_id, req.secret_ref);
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
