// Connecting a tenant's Facebook Page for lead ads (PADR-045 `05c` 294, `05f` §7.1 item 15; M5-04).
//
// This is the second file allowed to open a crm_connector transaction (repo rule connector-only-in-connection-setup):
// the one role that may write the routing table and the Page connection. It never reveals a stored secret: the channel
// for a token comes from the caller's `openChannel` (the Graph client, the only reader of the Page token).
//
// No live Meta call happens here that the platform did not ask for: the Facebook Login callback (code exchange, listing
// the user's Pages) is the web client's step; this takes a Page id, a Page name and a stored Page token.
//
// Order of a connect, chosen so a failure at any step leaves nothing behind that a patient or another tenant could use:
//   1 the input is checked (and the default Location is this tenant's), before any call to Meta;
//   2 the stored token must read this Page's LEADS (`checkLeadAccess`); nothing is claimed yet;
//   3 the claim: route and connection in one connector transaction (a Page another tenant holds is refused with the
//     same answer as an unknown Page, so the refusal never says whose it is: A10 c);
//   4 the Page is subscribed to the app, then the hourly sweep, the form-question read and the copy of the form maps
//     of an earlier route of the same Page are written in one tenant transaction.
// A failure at any step deletes the token from the secret store; a failure after the claim also undoes the claim
// (route disconnected, connection `removed`). Every failure is ONE fixed code, never a database or Meta message.
import type { Clock } from '../clock/index.ts';
import type { Database, TenantTx } from '../db/index.ts';
import { isUuid, uuidv7 } from '../ids.ts';
import { copyFieldMappingsFromEarlierRoute } from '../inbound/form-map-store.ts';
import { connectRoute, disconnectRoute } from '../inbound/index.ts';
import { endSweep, ensureSweep } from '../inbound/sweep.ts';
import type { Logger } from '../log/index.ts';
import type { SecretStore } from '../secrets/index.ts';
import { type ConnectClaim, type ConnectStanding, connectStandingIn } from '../tenancy/connect-guard.ts';
import { requireOutside, tenantKindIn } from '../tenancy/outside.ts';
import type { WorkRegistry } from '../work/index.ts';
import { LeadAdsError } from './errors.ts';
import { enqueueQuestionRead } from './questions.ts';
import type { LeadAdsChannel, LeadAdsResolver } from './types.ts';

export type MetaPageErrorCode =
  | 'invalid_input' // a field is missing or the wrong shape, or the default Location is not this tenant's
  | 'token_refused' // Meta did not accept the Page token
  | 'no_lead_access' // the token can read the Page but not its leads (Leads Access Manager)
  | 'page_unavailable' // an unknown Page, a Page this token cannot see, or a Page already connected: one answer
  | 'provider_failed' // Meta could not be reached or did not do what was asked
  | 'not_found'; // no such live connection in this tenant (another tenant's id answers the same)

export const META_PAGE_ERRORS: readonly MetaPageErrorCode[] = [
  'invalid_input',
  'token_refused',
  'no_lead_access',
  'page_unavailable',
  'provider_failed',
  'not_found',
];

export class MetaPageError extends Error {
  readonly code: MetaPageErrorCode;
  constructor(code: MetaPageErrorCode) {
    super(`meta page: ${code}`);
    this.name = 'MetaPageError';
    this.code = code;
  }
}

/**
 * An operations alert (ids of the connection only): Meta could not confirm a remove, or the undo of a failed connect
 * could not be written (the claim may still be held: an operator must look).
 */
export interface PageAlertEvent {
  readonly event: 'leadads.unsubscribe_unconfirmed' | 'leadads.release_failed';
  readonly connectionId: string;
}

/**
 * A connect stopped because its work item's time ran out (`signal`): nothing more is done and nothing is undone. Before
 * the claim the token is kept for the next attempt; after it, the next attempt finishes the connect (`finishMetaPageConnect`).
 */
export class MetaPageAborted extends Error {
  constructor() {
    super('meta page: aborted');
    this.name = 'MetaPageAborted';
  }
}

export interface PageDeps {
  readonly db: Database;
  readonly secrets: SecretStore;
  readonly clock: Clock;
  /** the work registry: a connect queues the hourly sweep and the form-question read */
  readonly registry: WorkRegistry;
  /** a channel for a stored Page token, from its secret reference (the Graph client reads the secret) */
  openChannel(secretRef: string): LeadAdsChannel;
  /** an operations alert (event code and ids only); the tenant is passed for the log line */
  alert?(e: PageAlertEvent, tenantId?: string): void;
}

/** The production alert: one event code on the tenant's log line, the connection id only. */
export function pageAlert(logger: Logger): (e: PageAlertEvent, tenantId?: string) => void {
  return (e, tenantId) =>
    logger
      .with({ tenantId: tenantId ?? 'platform', correlationId: e.connectionId })
      .warn(e.event, { ref_type: 'meta_page_connection', ref_id: e.connectionId });
}

export interface PageConnectRequest {
  /** the Page token, already put into the secret store by the caller (purpose `meta_page_token`) */
  readonly secretRef: string;
  readonly pageId: string;
  readonly pageName: string;
  readonly defaultLocationId?: string | null;
}

export type PageStatus = 'active' | 'paused' | 'removed' | 'unsubscribe_unconfirmed';

/** What a list or a command returns: no token, no secret reference, no text from Meta beyond the Page name. */
export interface PageView {
  readonly id: string;
  readonly routeId: string;
  readonly pageId: string;
  readonly pageName: string;
  readonly status: PageStatus;
  readonly health: 'ok' | 'token_rejected' | 'no_lead_access';
  readonly defaultLocationId: string | null;
  readonly lastSuccessAt: Date | null;
  readonly connectedAt: Date;
}

const PAGE_ID = /^[0-9]{1,64}$/;
const LIVE: readonly PageStatus[] = ['active', 'paused'];
const isUniqueViolation = (e: unknown): boolean => (e as { code?: string } | null)?.code === '23505';
const isDataError = (e: unknown): boolean => /^2[23]/.test((e as { code?: string } | null)?.code ?? '');
type Ref = Parameters<SecretStore['remove']>[0];

const dropSecret = (deps: Pick<PageDeps, 'secrets'>, ref: string): Promise<void> =>
  deps.secrets.remove(ref as Ref).catch(() => undefined);

/** The live connection (active or paused) of this tenant that holds this secret reference, if any. */
export async function connectionHolding(
  db: Database,
  tenantId: string,
  secretRef: string,
): Promise<string | undefined> {
  const r = await db.withTenant(tenantId, (tx) =>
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
 * Deletes a token unless a live connection holds it: a connect retried while an earlier attempt of the same request
 * claimed the Page with this token must never delete that connection's token. A failed check keeps the token (an
 * orphan secret is a smaller harm than a connection without its token).
 */
async function dropUnlessHeld(deps: PageDeps, tenantId: string, ref: string): Promise<void> {
  const held = await connectionHolding(deps.db, tenantId, ref).then(
    (id) => id !== undefined,
    () => true,
  );
  if (!held) await dropSecret(deps, ref);
}

/** A failure from Meta (or from reading the token) as one fixed code; nothing of the error is kept. */
function fromMeta(e: unknown): MetaPageError {
  if (e instanceof MetaPageError) return e;
  if (e instanceof LeadAdsError) {
    if (e.code === 'auth_failed') return new MetaPageError('token_refused');
    if (e.code === 'not_found') return new MetaPageError('page_unavailable');
    if (e.code === 'permission_missing') return new MetaPageError('no_lead_access');
  }
  return new MetaPageError('provider_failed');
}

/** The token must read this Page's leads; false is `no_lead_access`, any failure its fixed code. */
async function checkAccess(channel: LeadAdsChannel, pageId: string): Promise<void> {
  let ok: boolean;
  try {
    ok = await channel.checkLeadAccess(pageId);
  } catch (e) {
    throw fromMeta(e);
  }
  if (!ok) throw new MetaPageError('no_lead_access');
}

// ---------------------------------------------------------------------------------------------------------------------
// Reads

const VIEW_COLUMNS = [
  'id',
  'route_id',
  'page_id',
  'page_name',
  'status',
  'health',
  'default_location_id',
  'last_success_at',
  'connected_at',
] as const;

type Row = {
  id: string;
  route_id: string;
  page_id: string;
  page_name: string;
  status: PageStatus;
  health: PageView['health'];
  default_location_id: string | null;
  last_success_at: unknown;
  connected_at: unknown;
};

const toView = (r: Row): PageView => ({
  id: r.id,
  routeId: r.route_id,
  pageId: r.page_id,
  pageName: r.page_name,
  status: r.status,
  health: r.health,
  defaultLocationId: r.default_location_id,
  lastSuccessAt: r.last_success_at === null ? null : new Date(r.last_success_at as string | Date),
  connectedAt: new Date(r.connected_at as string | Date),
});

/** One connection of this tenant (any status), or undefined; another tenant's id selects nothing (RLS). */
export async function getMetaPageIn(tx: TenantTx, connectionId: string): Promise<PageView | undefined> {
  if (!isUuid(connectionId)) return undefined;
  const r = await tx.db
    .selectFrom('inbound.meta_page_connection')
    .select([...VIEW_COLUMNS])
    .where('id', '=', connectionId)
    .executeTakeFirst();
  return r ? toView(r as Row) : undefined;
}

/** This tenant's live connections (active or paused), oldest first. */
export async function listMetaPagesIn(tx: TenantTx): Promise<PageView[]> {
  const rows = await tx.db
    .selectFrom('inbound.meta_page_connection')
    .select([...VIEW_COLUMNS])
    .where('status', 'in', [...LIVE])
    .orderBy('id')
    .execute();
  return rows.map((r) => toView(r as Row));
}

export const getMetaPage = (db: Database, tenantId: string, connectionId: string) =>
  db.withTenant(tenantId, (tx) => getMetaPageIn(tx, connectionId));

export const listMetaPages = (db: Database, tenantId: string) =>
  db.withTenant(tenantId, (tx) => listMetaPagesIn(tx));

/**
 * The admin's default Location for the Page's leads (a bookkeeping column crm_app may write). Answers the new view, or
 * undefined when no live connection of this tenant has the id. The caller checks the Location is this tenant's.
 */
export async function setMetaPageDefaultLocation(
  tx: TenantTx,
  connectionId: string,
  locationId: string | null,
): Promise<PageView | undefined> {
  if (!isUuid(connectionId)) return undefined;
  const r = await tx.db
    .updateTable('inbound.meta_page_connection')
    .set({ default_location_id: locationId })
    .where('id', '=', connectionId)
    .where('status', 'in', [...LIVE])
    .returning([...VIEW_COLUMNS])
    .executeTakeFirst();
  return r ? toView(r as Row) : undefined;
}

/** The facts a reconnect, a pause or a remove needs, read as the application role inside the tenant. */
async function loadLive(
  db: Database,
  tenantId: string,
  connectionId: string,
): Promise<{ routeId: string; pageId: string; secretRef: string } | undefined> {
  return isUuid(connectionId) ? db.withTenant(tenantId, (tx) => liveIn(tx, connectionId)) : undefined;
}
async function liveIn(
  tx: TenantTx,
  connectionId: string,
): Promise<{ routeId: string; pageId: string; secretRef: string } | undefined> {
  const r = await tx.db
    .selectFrom('inbound.meta_page_connection')
    .select(['route_id', 'page_id', 'secret_ref', 'status'])
    .where('id', '=', connectionId)
    .executeTakeFirst();
  if (!r || !LIVE.includes(r.status as PageStatus)) return undefined;
  return { routeId: r.route_id, pageId: r.page_id, secretRef: r.secret_ref };
}

/** Locks the row for the rest of the connector transaction and checks it is still live and on the same route. */
async function lockLive(tx: TenantTx, connectionId: string, routeId: string): Promise<{ secretRef: string }> {
  const row = await tx.db
    .selectFrom('inbound.meta_page_connection')
    .select(['route_id', 'status', 'secret_ref'])
    .where('id', '=', connectionId)
    .forUpdate()
    .executeTakeFirst();
  if (!row || !LIVE.includes(row.status as PageStatus) || row.route_id !== routeId)
    throw new MetaPageError('not_found');
  return { secretRef: row.secret_ref };
}

async function viewOrNotFound(db: Database, tenantId: string, id: string): Promise<PageView> {
  const v = await getMetaPage(db, tenantId, id);
  if (!v) throw new MetaPageError('not_found');
  return v;
}

// ---------------------------------------------------------------------------------------------------------------------
// Commands

/** Connect a Page from a token already in the secret store. The secret becomes the connection's; on any failure it goes. */
export async function connectMetaPage(
  deps: PageDeps,
  tenantId: string,
  req: PageConnectRequest,
  opts: { signal?: AbortSignal; claim?: ConnectClaim } = {},
): Promise<PageView> {
  const { secretRef } = req;
  const fail = async (e: MetaPageError): Promise<never> => {
    await dropUnlessHeld(deps, tenantId, secretRef);
    throw e;
  };
  const stopIfAborted = () => {
    if (opts.signal?.aborted) throw new MetaPageAborted();
  };

  // 1. the input, before any call to Meta
  const location = req.defaultLocationId ?? null;
  const ok =
    typeof secretRef === 'string' &&
    secretRef.length > 0 &&
    secretRef.length <= 200 &&
    typeof req.pageId === 'string' &&
    PAGE_ID.test(req.pageId) &&
    typeof req.pageName === 'string' &&
    req.pageName.length > 0 &&
    req.pageName.length <= 200 &&
    (location === null || isUuid(location));
  if (!ok) return fail(new MetaPageError('invalid_input'));
  if (location !== null) {
    // a tenant's Location is the tenant's own: another tenant's id is invisible here (RLS)
    const mine = await deps.db
      .withTenant(tenantId, (tx) =>
        tx.db.selectFrom('platform.location').select('id').where('id', '=', location).executeTakeFirst(),
      )
      .catch(() => undefined);
    if (!mine) return fail(new MetaPageError('invalid_input'));
  }

  // 2. the token must read this Page's leads; nothing is claimed yet
  let channel: LeadAdsChannel;
  try {
    channel = deps.openChannel(secretRef);
    await checkAccess(channel, req.pageId);
  } catch (e) {
    return fail(fromMeta(e));
  }

  // 3. the claim (not after the work item's time ran out: a later attempt may already be running; not for a worker that
  // lost its claim, whose successor finishes the connect; not in a tenant that was closed meanwhile)
  stopIfAborted();
  const standing = () =>
    deps.db.withTenant(tenantId, (tx) => connectStandingIn(tx, opts.claim?.stillClaimedIn));
  const before = await standing();
  if (before === 'claim_lost') throw new MetaPageAborted();
  if (before === 'tenant_closed') return fail(new MetaPageError('provider_failed'));
  let claim: { connectionId: string; routeId: string };
  try {
    claim = await deps.db.withConnector(tenantId, async (tx) => {
      // a Page routed to any tenant (this one included) clashes here, and only here
      const routeId = await connectRoute(tx, 'meta_leadgen', req.pageId);
      // condition (iv) of the 000040 review: the connection's Page id is its route's external id
      const route = await tx.db
        .selectFrom('inbound.route')
        .select('external_id')
        .where('id', '=', routeId)
        .executeTakeFirstOrThrow();
      if (route.external_id !== req.pageId) throw new MetaPageError('invalid_input');
      const row = await tx.db
        .insertInto('inbound.meta_page_connection')
        .values({
          route_id: routeId,
          page_id: route.external_id,
          page_name: req.pageName,
          secret_ref: secretRef,
          default_location_id: location,
          // condition (iii): from the platform clock, never the database's now()
          connected_at: deps.clock.now(),
        })
        .returning('id')
        .executeTakeFirstOrThrow();
      return { connectionId: row.id, routeId };
    });
  } catch (e) {
    if (e instanceof MetaPageError) return fail(e);
    if (isUniqueViolation(e)) return fail(new MetaPageError('page_unavailable'));
    // a value the database refuses: one fixed code, never the database's own message, which can quote a row
    if (isDataError(e)) return fail(new MetaPageError('invalid_input'));
    await dropUnlessHeld(deps, tenantId, secretRef);
    throw e;
  }
  // after the claim, a timed-out attempt stops: the next attempt finds the claim and finishes it
  stopIfAborted();

  // 4. the subscription, the sweep, the question read and the copy of earlier maps. A failure undoes everything.
  let subscribed = false;
  try {
    const after = await standing();
    if (after === 'claim_lost') throw new MetaPageAborted();
    if (after === 'tenant_closed') throw new MetaPageError('provider_failed');
    await channel.subscribePage(req.pageId);
    subscribed = true;
    await deps.db.withTenant(tenantId, async (tx) => {
      const now = await connectStandingIn(tx, opts.claim?.stillClaimedIn);
      if ((await liveIn(tx, claim.connectionId)) === undefined) throw new PageGone();
      if (now === 'claim_lost') throw new MetaPageAborted();
      if (now === 'tenant_closed') throw new MetaPageError('provider_failed');
      const correlationId = uuidv7();
      await ensureSweep(tx, deps.registry, deps.clock, claim.routeId, correlationId);
      await enqueueQuestionRead(tx, deps.registry, deps.clock, claim.routeId, correlationId);
      // a remove-then-connect makes a new route: the maps of the earlier route of this Page are copied to it
      await copyFieldMappingsFromEarlierRoute(
        tx,
        { routeId: claim.routeId, pageId: req.pageId },
        deps.clock.now(),
      );
    });
  } catch (e) {
    if (e instanceof MetaPageAborted) throw e; // the worker that took the claim finishes it
    const left = () =>
      deps.alert?.({ event: 'leadads.unsubscribe_unconfirmed', connectionId: claim.connectionId }, tenantId);
    // the subscription belongs to the Page, not to a connection: once this one was removed the Page may be another
    // clinic's already, so nothing is taken away from it here; it is said instead
    if (e instanceof PageGone) left();
    else if (subscribed) await channel.unsubscribePage(req.pageId).catch(left);
    if (!(e instanceof PageGone)) await release(deps, tenantId, claim);
    // a release that could not be written leaves the connection live with this token: it is never deleted then
    await dropUnlessHeld(deps, tenantId, secretRef);
    throw new MetaPageError('provider_failed');
  }

  return viewOrNotFound(deps.db, tenantId, claim.connectionId);
}

/** The connection of this very connect was removed while Meta was being told. */
class PageGone extends Error {}

/** Undo a claim: the route is disconnected and the connection is marked removed (the secret is the caller's to drop). */
async function release(
  deps: PageDeps,
  tenantId: string,
  claim: { connectionId: string; routeId: string },
): Promise<void> {
  await deps.db
    .withConnector(tenantId, async (tx) => {
      await disconnectRoute(tx, claim.routeId, deps.clock);
      await tx.db
        .updateTable('inbound.meta_page_connection')
        .set({ status: 'removed', removed_at: deps.clock.now() })
        .where('id', '=', claim.connectionId)
        .execute();
    })
    .catch(() =>
      deps.alert?.({ event: 'leadads.release_failed', connectionId: claim.connectionId }, tenantId),
    );
}

/**
 * Finishes a connect whose claim exists (the route and the connection were written, then the attempt stopped: a
 * crash, a lost lease or a timeout). Every step is safe to repeat: the Page is subscribed if Meta says it is not, the
 * hourly sweep is scheduled unless one is waiting or running, the form-question read is queued (coalesced), and the
 * maps of an earlier route are copied (existing rows are kept). A failure is one fixed code; nothing is undone here.
 */
export async function finishMetaPageConnect(
  deps: PageDeps,
  tenantId: string,
  connectionId: string,
  opts: { signal?: AbortSignal; claim?: ConnectClaim } = {},
): Promise<PageView> {
  if (opts.signal?.aborted) throw new MetaPageAborted();
  const goOn = (standing: ConnectStanding) => {
    if (standing === 'claim_lost') throw new MetaPageAborted();
    if (standing === 'tenant_closed') throw new MetaPageError('provider_failed');
  };
  goOn(await deps.db.withTenant(tenantId, (tx) => connectStandingIn(tx, opts.claim?.stillClaimedIn)));
  const stored = await loadLive(deps.db, tenantId, connectionId);
  if (!stored) throw new MetaPageError('not_found');
  const channel = deps.openChannel(stored.secretRef);
  try {
    const subscribed = await channel.pageSubscribed(stored.pageId).catch(() => false);
    if (!subscribed) await channel.subscribePage(stored.pageId);
  } catch (e) {
    throw fromMeta(e);
  }
  if (opts.signal?.aborted) throw new MetaPageAborted();
  await deps.db.withTenant(tenantId, async (tx) => {
    const standing = await connectStandingIn(tx, opts.claim?.stillClaimedIn);
    if ((await liveIn(tx, connectionId)) === undefined) {
      // removed while Meta was being told (see PageGone): said, never unsubscribed from here
      deps.alert?.({ event: 'leadads.unsubscribe_unconfirmed', connectionId }, tenantId);
      throw new MetaPageError('not_found');
    }
    goOn(standing);
    const correlationId = uuidv7();
    await ensureSweep(tx, deps.registry, deps.clock, stored.routeId, correlationId);
    await enqueueQuestionRead(tx, deps.registry, deps.clock, stored.routeId, correlationId);
    await copyFieldMappingsFromEarlierRoute(
      tx,
      { routeId: stored.routeId, pageId: stored.pageId },
      deps.clock.now(),
    );
  });
  return viewOrNotFound(deps.db, tenantId, connectionId);
}

/**
 * A new Page token for a live connection: the same route and the same connection keep working. The new token is
 * checked (lead access on this connection's Page) and the Page subscribed with it before anything changes; then the
 * secret reference is swapped and the old secret deleted. On any failure the new secret is deleted and nothing changed,
 * unless the connection already holds it: an earlier attempt saved it and stopped before its request ended.
 */
export async function reconnectMetaPage(
  deps: PageDeps,
  tenantId: string,
  connectionId: string,
  secretRef: string,
  opts: { claim?: ConnectClaim } = {},
): Promise<PageView> {
  const fail = async (e: MetaPageError): Promise<never> => {
    await dropUnlessHeld(deps, tenantId, secretRef);
    throw e;
  };
  if (typeof secretRef !== 'string' || secretRef.length === 0 || secretRef.length > 200)
    return fail(new MetaPageError('invalid_input'));
  const leftSubscribed = () =>
    deps.alert?.({ event: 'leadads.unsubscribe_unconfirmed', connectionId }, tenantId);
  const stored = await loadLive(deps.db, tenantId, connectionId);
  if (!stored) return fail(new MetaPageError('not_found'));
  // asked before Meta is told and before the token is saved: the worker may have stood still at Meta
  const mayGoOn = () =>
    deps.db.withTenant(tenantId, async (tx) => {
      const standing = await connectStandingIn(tx, opts.claim?.stillClaimedIn);
      if ((await liveIn(tx, connectionId)) === undefined) throw new MetaPageError('not_found');
      if (standing === 'claim_lost') throw new MetaPageAborted(); // the token is left to the worker that took the claim
      if (standing === 'tenant_closed') throw new MetaPageError('provider_failed');
    });
  let subscribed = false;
  try {
    const channel = deps.openChannel(secretRef);
    await checkAccess(channel, stored.pageId);
    await mayGoOn();
    await channel.subscribePage(stored.pageId); // repeating it is harmless
    subscribed = true;
    await mayGoOn();
  } catch (e) {
    if (e instanceof MetaPageAborted) throw e;
    // removed while Meta was being told (see PageGone): said, never unsubscribed from here
    if (subscribed && e instanceof MetaPageError && e.code === 'not_found') leftSubscribed();
    return fail(fromMeta(e));
  }
  let replaced: string;
  try {
    replaced = await deps.db.withConnector(tenantId, async (tx) => {
      const held = await lockLive(tx, connectionId, stored.routeId);
      const updated = await tx.db
        .updateTable('inbound.meta_page_connection')
        // the new token passed the lead access check above: the Page is healthy again (the sweep stamps the next read)
        .set({ secret_ref: secretRef, health: 'ok' })
        .where('id', '=', connectionId)
        // only over the token this reconnect started from (or its own, saved by an earlier attempt): never over a newer one
        .where('secret_ref', 'in', [stored.secretRef, secretRef])
        .executeTakeFirst();
      if (updated.numUpdatedRows !== 1n) throw new MetaPageError('provider_failed');
      return held.secretRef;
    });
  } catch (e) {
    if (e instanceof MetaPageError) {
      if (e.code === 'not_found') leftSubscribed();
      return fail(e);
    }
    await dropUnlessHeld(deps, tenantId, secretRef);
    throw e;
  }
  if (replaced !== secretRef) await dropSecret(deps, replaced);
  // a reconnect also repairs a Page whose sweep chain ended (it is scheduled unless one is waiting or running); a clinic closed
  // since the save gets no new work
  await deps.db
    .withTenant(tenantId, async (tx) => {
      if ((await connectStandingIn(tx, undefined)) !== 'ok') return;
      await ensureSweep(tx, deps.registry, deps.clock, stored.routeId, uuidv7());
    })
    .catch(() => undefined);
  return viewOrNotFound(deps.db, tenantId, connectionId);
}

/**
 * Pause or resume a live connection. The route keeps routing (the webhook still stores leads), but the resolver
 * answers only an ACTIVE connection, so nothing reads leads while it is paused: processing and the sweep wait (A10 f).
 * Meta's subscription and the token are not touched.
 */
export async function setMetaPagePaused(
  deps: PageDeps,
  tenantId: string,
  connectionId: string,
  paused: boolean,
): Promise<PageView> {
  if (!isUuid(connectionId)) throw new MetaPageError('not_found');
  const updated = await deps.db.withConnector(tenantId, (tx) =>
    tx.db
      .updateTable('inbound.meta_page_connection')
      .set({ status: paused ? 'paused' : 'active' })
      .where('id', '=', connectionId)
      .where('status', 'in', [...LIVE])
      .executeTakeFirst(),
  );
  if (updated.numUpdatedRows !== 1n) throw new MetaPageError('not_found');
  return viewOrNotFound(deps.db, tenantId, connectionId);
}

/**
 * Remove a connection for good: Meta's subscription is removed, then in one connector transaction the route is
 * disconnected (the webhook stops routing, the sweep drops itself) and the row is `removed`; the token is deleted.
 * If Meta refuses the unsubscribe (a dead or revoked token) the Page is still stopped here and the token deleted, the
 * row says `unsubscribe_unconfirmed` (Meta may still deliver) and one operations alert is raised (ids only).
 */
export async function removeMetaPage(
  deps: PageDeps,
  tenantId: string,
  connectionId: string,
): Promise<PageView> {
  const stored = await loadLive(deps.db, tenantId, connectionId);
  if (!stored) throw new MetaPageError('not_found');
  let confirmed: boolean;
  try {
    await deps.openChannel(stored.secretRef).unsubscribePage(stored.pageId);
    confirmed = true;
  } catch {
    confirmed = false;
  }
  await deps.db.withConnector(tenantId, async (tx) => {
    await lockLive(tx, connectionId, stored.routeId);
    await disconnectRoute(tx, stored.routeId, deps.clock);
    await tx.db
      .updateTable('inbound.meta_page_connection')
      .set({ status: confirmed ? 'removed' : 'unsubscribe_unconfirmed', removed_at: deps.clock.now() })
      .where('id', '=', connectionId)
      .execute();
  });
  // the sweep ends: its waiting item is dropped now (crm_connector has no rights on the work queue: a tenant
  // transaction). If this fails the item drops itself on its next run, since the route is disconnected.
  await deps.db.withTenant(tenantId, (tx) => endSweep(tx, deps.clock, stored.routeId)).catch(() => undefined);
  await dropSecret(deps, stored.secretRef);
  if (!confirmed) deps.alert?.({ event: 'leadads.unsubscribe_unconfirmed', connectionId }, tenantId);
  return viewOrNotFound(deps.db, tenantId, connectionId);
}

// ---------------------------------------------------------------------------------------------------------------------
// Processing's default Location and the sweep's read health (M5 exit demo D1, D2)

/**
 * The admin's default Location for the leads of one route: its live connection's (active or paused), never a removed
 * one's. Read in the caller's tenant transaction, so another tenant's route answers null (RLS). A Location this tenant
 * no longer has is not a risk here: lead intake checks a mapped Location exists in the tenant and else uses the first.
 */
export async function pageDefaultLocation(tx: TenantTx, routeId: string): Promise<string | null> {
  if (!isUuid(routeId)) return null;
  const r = await tx.db
    .selectFrom('inbound.meta_page_connection')
    .select('default_location_id')
    .where('route_id', '=', routeId)
    .where('status', 'in', [...LIVE])
    .executeTakeFirst();
  return r?.default_location_id ?? null;
}

/**
 * A successful read of the Page's leads: `last_success_at` is the platform clock's time (a parameter, never the
 * database's now()) and `health` is 'ok'. Only the route's ACTIVE connection is written (a paused one keeps its state).
 * Two bookkeeping columns crm_app may write, in the work item's tenant transaction.
 */
export async function recordPageRead(tx: TenantTx, routeId: string, at: Date): Promise<void> {
  if (!isUuid(routeId)) return;
  await tx.db
    .updateTable('inbound.meta_page_connection')
    .set({ health: 'ok', last_success_at: at })
    .where('route_id', '=', routeId)
    .where('status', '=', 'active')
    // a late attempt of an older run never moves the stamp backwards (isolation audit 2026-11-28, low 1)
    .where((eb) => eb.or([eb('last_success_at', 'is', null), eb('last_success_at', '<', at)]))
    .execute();
}

/**
 * A failed read: a refused token is 'token_rejected', a missing lead permission 'no_lead_access'. Any other failure
 * (rate limit, outage, not found, the run's budget) says nothing about the token and changes nothing.
 */
export async function recordPageReadFailure(tx: TenantTx, routeId: string, error: unknown): Promise<void> {
  if (!isUuid(routeId) || !(error instanceof LeadAdsError)) return;
  const health: PageView['health'] | undefined =
    error.code === 'auth_failed'
      ? 'token_rejected'
      : error.code === 'permission_missing'
        ? 'no_lead_access'
        : undefined;
  if (!health) return;
  await tx.db
    .updateTable('inbound.meta_page_connection')
    .set({ health })
    .where('route_id', '=', routeId)
    .where('status', '=', 'active')
    .execute();
}

// ---------------------------------------------------------------------------------------------------------------------
// The sweep's and processing's resolver (conditions (a) of the M5-02 and M5-03 reviews)

/**
 * The channel of the ACTIVE connection behind one routed Page: read with `withTenant(tenantId)` (the work item's
 * tenant) joined by the route id, the secret reference taken from that row only, the row's Page id checked against
 * the route's. Nothing is cached (no key by Page id alone). Anything else is `LeadAdsError('auth_failed')`.
 */
export function createPageResolver(deps: {
  db: Database;
  openChannel(secretRef: string): LeadAdsChannel;
}): LeadAdsResolver {
  return async ({ tenantId, routeId, pageExternalId }) => {
    if (!isUuid(routeId) || typeof pageExternalId !== 'string' || !PAGE_ID.test(pageExternalId))
      throw new LeadAdsError('auth_failed');
    const row = await deps.db.withTenant(tenantId, async (tx) => {
      await requireOutside(tx); // M12-19: never in a partner's sandbox
      return tx.db
        .selectFrom('inbound.meta_page_connection as c')
        .innerJoin('inbound.route as r', 'r.id', 'c.route_id')
        .select(['c.secret_ref', 'c.page_id', 'r.external_id'])
        .where('c.route_id', '=', routeId)
        .where('c.status', '=', 'active')
        .where('r.status', '=', 'active')
        .where('r.system', '=', 'meta_leadgen')
        .executeTakeFirst();
    });
    if (!row || row.page_id !== pageExternalId || row.external_id !== pageExternalId)
      throw new LeadAdsError('auth_failed');
    return deps.openChannel(row.secret_ref);
  };
}

/**
 * M12-05: the lead-form questions, field maps and unmapped answers of a loaded export each name a route, and a Page
 * connection is never restored. So each route that is not here gets one that only holds the history: disconnected (the
 * database never lets that change), with the real Page id, by which a later connect of the Page finds the field maps.
 * Under the locks of the load, as keepConnectionsAsHistory (messaging/connection.ts) explains.
 */
export async function keepPageRoutesAsHistory(
  db: Database,
  clock: Clock,
  tenantId: string,
  /** `id` as in the export, `historyId` for the row made here */
  routes: readonly {
    id: string;
    historyId: string;
    pageId: string;
    connectedAt: Date;
    endedAt: Date | null;
  }[],
  load: { stillAllowed(): Promise<void>; lock(tx: TenantTx): Promise<void> },
): Promise<void> {
  if (routes.length === 0) return;
  await load.stillAllowed();
  await db.withConnector(tenantId, async (tx) => {
    await load.lock(tx);
    const rows = await tx.db.selectFrom('inbound.route').select('id').execute();
    const here = new Set(rows.map((r) => r.id as string));
    for (const r of routes) {
      if (here.has(r.id) || here.has(r.historyId)) continue;
      await tx.db
        .insertInto('inbound.route')
        .values({
          id: r.historyId,
          system: 'meta_leadgen',
          external_id: r.pageId,
          status: 'disconnected',
          connected_at: r.connectedAt,
          disconnected_at: r.endedAt ?? clock.now(),
        })
        .execute();
    }
  });
}

/** Whether the transaction's tenant has an ACTIVE Page connection (M7-15: part of the attribution report's ETag). */
export async function tenantHasActivePage(tx: TenantTx): Promise<boolean> {
  const row = await tx.db
    .selectFrom('inbound.meta_page_connection as c')
    .innerJoin('inbound.route as r', 'r.id', 'c.route_id')
    .select('c.route_id')
    .where('c.status', '=', 'active')
    .where('r.status', '=', 'active')
    .where('r.system', '=', 'meta_leadgen')
    .limit(1)
    .executeTakeFirst();
  return row !== undefined;
}

/**
 * The channel a tenant's ad NAMES are read through at report time (M7-15): the channel of one ACTIVE Page connection
 * of that tenant (the oldest, so the choice is stable), opened from that row's own secret reference. The tenant is the
 * caller's (the session's), never taken from an ad id. null when the tenant has no active Page: the report then has
 * no names to show, and that is not a failure. Ad names are not personal data, but nothing here logs them.
 */
export function createTenantAdChannel(deps: {
  db: Database;
  openChannel(secretRef: string): LeadAdsChannel;
}): (tenantId: string) => Promise<LeadAdsChannel | null> {
  return async (tenantId) => {
    if (!isUuid(tenantId)) return null;
    const row = await deps.db.withTenant(tenantId, async (tx) => {
      if ((await tenantKindIn(tx)) !== 'standard') return undefined; // M12-19: a sandbox has no Page to ask
      return tx.db
        .selectFrom('inbound.meta_page_connection as c')
        .innerJoin('inbound.route as r', 'r.id', 'c.route_id')
        .select(['c.secret_ref'])
        .where('c.status', '=', 'active')
        .where('r.status', '=', 'active')
        .where('r.system', '=', 'meta_leadgen')
        .orderBy('c.created_at')
        .orderBy('c.route_id')
        .limit(1)
        .executeTakeFirst();
    });
    return row ? deps.openChannel(row.secret_ref) : null;
  };
}
