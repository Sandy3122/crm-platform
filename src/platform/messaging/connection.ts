// Connecting a tenant's WhatsApp number through a messaging provider (PADR-081 items 2, 3, 5 and 9; M4-03).
//
// This is the only code that opens a crm_connector transaction (repo rule connector-only-in-connection-setup): the one
// role that may write the routing table and the messaging connection. It never reveals a stored secret: a channel for
// a new connection is built from the credentials in hand, a channel for an existing one comes from the caller's
// `openChannel` (the provider client, which is the only reader of the secret store besides the Unite client).
//
// Order of a connect, chosen so a failure at any step leaves nothing behind that a patient or another tenant could use:
//   1 the keys are checked with one provider call (`health`), nothing is stored yet;
//   2 the key pair goes into the secret store as ONE secret;
//   3 the claim: route and connection in one connector transaction (a channel another tenant holds is refused with the
//     same answer as any other unavailable channel, so the refusal never says whose it is);
//   4 the webhook is registered at the provider with the new token in its URL;
//   5 the provider's webhook id is recorded.
// A failure after step 2 undoes what was done (secret removed, claim released), then reports one fixed code.
//
// M15-S5. The owner first chose "connect, confirm on first message" (2026-12-30); a review showed a message can be forged,
// so it was redesigned, and the owner confirmed this design on 2026-12-31. The proof that keys own a channel is a template
// that NAMES the channel, read with those keys; a message never counts as proof. Keys that work but see no such template
// are saved WITHOUT the channel claim (the `gallabox_channel` route of step 3): the connection waits for a template and
// its card warns. A waiting connect never blocks another business's channel and the connect itself never answers
// `channel_unavailable` for another tenant. The claim is made out of band by `claimProvenChannel`, called by the periodic
// template sync and health check when they see the proof with the connection's OWN keys. A claim another business holds
// is refused quietly and the card looks the same as one not tried yet. Accepted leftover (owner, 2026-12-31): a business
// that already knows another business's opaque channel id can tell that the channel is held on this platform (its
// messages for it are parked and its sends fail `no_connection`); it can never claim, block or read it. Messages of a
// waiting connection are otherwise processed in its own tenant as usual. "Waiting" is the absence of the tenant's active
// channel claim: no new column.
import type { Clock } from '../clock/index.ts';
import { type Database, sql, type TenantTx } from '../db/index.ts';
import { uuidv7 } from '../ids.ts';
import { activeChannelClaim, connectRoute, disconnectRoute } from '../inbound/index.ts';
import { enqueueInboxProcessing } from '../inbound/process.ts';
import type { Logger } from '../log/index.ts';
import { SecretError, type SecretStore } from '../secrets/index.ts';
import {
  type ConnectClaim,
  type ConnectStanding,
  connectStandingIn,
  goneForGoodIn,
  savingStandingIn,
} from '../tenancy/connect-guard.ts';
import type { WorkRegistry } from '../work/index.ts';
import { isMessagingError } from './errors.ts';
import { newWebhookToken, webhookTokenDigest } from './inbound.ts';
import { scheduleSilenceCheck } from './silence.ts';
import { scheduleConnectionChecks } from './templates.ts';
import type { GallaboxRegion, MessagingChannel } from './types.ts';
import { isGallaboxRegion, WEBHOOK_EVENTS } from './types.ts';

export type ConnectionErrorCode =
  | 'invalid_input' // a field is missing or the wrong shape
  | 'keys_refused' // the provider did not accept the key pair
  | 'channel_unavailable' // the channel is already connected (here or to another tenant): one answer for both
  | 'provider_failed' // the provider could not be reached on the keys check (M15-S5), or could not register the webhook
  // no such connection in this tenant (another tenant's id answers the same); on a connect (M15-S5): the provider does not
  // know the account or the channel, or the keys see only another channel's or account's templates
  | 'not_found';

export class ConnectionError extends Error {
  readonly code: ConnectionErrorCode;
  constructor(code: ConnectionErrorCode) {
    super(`connection: ${code}`);
    this.name = 'ConnectionError';
    this.code = code;
  }
}

export interface ConnectDeps {
  readonly db: Database;
  readonly secrets: SecretStore;
  readonly clock: Clock;
  /** The work registry: resuming a connection queues the processing of what was stored while it was paused. */
  readonly registry: WorkRegistry;
  /** The public base URL of this platform, without a trailing slash (for example `https://api.example.test`). */
  readonly callbackBase: string;
  /** A channel built from credentials in hand (a connect). */
  channelFromCredentials(creds: {
    apiKey: string;
    apiSecret: string;
    accountId: string;
    channelId: string;
    /** M15-S8: `ae` adds Gallabox's `x-region: AE` header to every call; absent is `default` */
    region?: GallaboxRegion;
  }): MessagingChannel;
  /** A channel for a stored connection, from its secret reference (the provider client reads the secret). */
  openChannel(
    secretRef: string,
    target: { accountId: string; channelId: string },
    /** the business: its key pair must carry that business's tag (M15); every caller in src gives it */
    tenantId?: string,
  ): MessagingChannel;
  /** An operations alert (event code and id only): a webhook of an undone connect or rotation that the provider still has. */
  alert?(e: ConnectionAlertEvent, tenantId: string): void;
}

export interface ConnectionAlertEvent {
  readonly event: 'messaging.webhook_left_behind';
  readonly connectionId: string;
}

/** The production alert: one event code on the tenant's log line, the connection id only. */
export const connectionAlert =
  (logger: Logger): NonNullable<ConnectDeps['alert']> =>
  (e, tenantId) =>
    logger
      .with({ tenantId, correlationId: e.connectionId })
      .warn(e.event, { ref_type: 'whatsapp_connection', ref_id: e.connectionId });

export interface ConnectRequest {
  readonly accountId: string;
  readonly channelId: string;
  readonly apiKey: string;
  readonly apiSecret: string;
  /** The number as the clinic shows it; for display only. */
  readonly displayPhone: string;
  /** M15-S8: the Gallabox servers the account is on; absent is `default` */
  readonly region?: GallaboxRegion;
}

/** What a list or a connect returns: nothing secret, no token, no key, no secret reference. */
export interface ConnectionView {
  readonly id: string;
  readonly provider: 'gallabox';
  readonly status: 'active' | 'disabled' | 'removed';
  readonly displayPhone: string;
  readonly accountId: string;
  readonly channelId: string;
  readonly lastEventAt: Date | undefined;
  readonly createdAt: Date;
}

const ID = /^[A-Za-z0-9_-]{1,255}$/;
const isUniqueViolation = (e: unknown): boolean => (e as { code?: string } | null)?.code === '23505';

function validate(req: ConnectRequest): void {
  const ok =
    ID.test(req.accountId) &&
    ID.test(req.channelId) &&
    typeof req.apiKey === 'string' &&
    req.apiKey.length > 0 &&
    req.apiKey.length <= 500 &&
    typeof req.apiSecret === 'string' &&
    req.apiSecret.length > 0 &&
    req.apiSecret.length <= 500 &&
    typeof req.displayPhone === 'string' &&
    req.displayPhone.length > 0 &&
    req.displayPhone.length <= 50 &&
    (req.region === undefined || isGallaboxRegion(req.region));
  if (!ok) throw new ConnectionError('invalid_input');
}

const callbackUrl = (base: string, token: string): string => `${base}/webhooks/gallabox/${token}`;

/**
 * Step 1 of a connect, the keys check (M15-S5): the provider's three failures are three codes, so the business is told
 * what to fix: wrong keys (`keys_refused`), an account or channel the provider does not know or that is not these keys'
 * (`not_found`), the provider not reachable (`provider_failed`, try again). An adapter that gives no cause stays
 * `keys_refused`, as before. Keys that work on an account with no template at all are NOT a failure (the owner's rule:
 * warn and let the business go on): the connect goes on WITHOUT the channel claim (`wait`), see the head of this file.
 */
async function checkKeys(channel: MessagingChannel): Promise<'claim' | 'wait'> {
  const health = await channel.health();
  if (health.ok) return 'claim';
  if (health.problem === 'no_templates') return 'wait';
  if (health.problem === 'not_found') throw new ConnectionError('not_found');
  if (health.problem === 'unavailable') throw new ConnectionError('provider_failed');
  throw new ConnectionError('keys_refused');
}

/**
 * One tenant and one channel at a time (review L-2): the same-tenant duplicate check and the claim of a channel run under
 * this transaction lock, so two connects (or a connect and a claim) of the same channel cannot both pass the check.
 */
async function lockTenantChannel(tx: TenantTx, channelId: string): Promise<void> {
  await sql`select pg_advisory_xact_lock(hashtextextended(${`gallabox_channel:${tx.tenantId}:${channelId}`}, 0))`.execute(
    tx.db,
  );
}

/**
 * M15-S5 (review item 5): a connect of a channel the tenant already has a live connection to. When the tenant holds that
 * channel's claim, `claimed` (the connect is refused, as before). Otherwise those connections only wait for their template
 * proof, and the new connect will replace them: their ids, locked for the caller's transaction (under the
 * tenant-and-channel lock). Nothing is changed here: they are removed only once the new connection is fully registered
 * (`replaceAfterConnect`, review L-1), so a connect that fails leaves them as they were.
 */
async function waitingToReplace(tx: TenantTx, channelId: string): Promise<string[] | 'claimed'> {
  const live = await tx.db
    .selectFrom('inbound.whatsapp_connection')
    .select('id')
    .where('provider', '=', 'gallabox')
    .where('provider_channel_id', '=', channelId)
    .where('status', '<>', 'removed')
    .forUpdate()
    .execute();
  if (live.length === 0) return [];
  if ((await activeChannelClaim(tx, channelId)) !== undefined) return 'claimed';
  return live.map((c) => c.id);
}

/**
 * After a connect is fully registered: each connection it replaces is removed as a disconnect does (routes, then the row,
 * under the tenant-and-channel lock), except that the tenant's channel claim stays for the new connection. What it left
 * unprocessed is queued again; the processing hands it to the live connection of the channel (review L-2). Its webhook is
 * taken back and its secret deleted, best effort: a webhook left behind only reaches a disconnected route. Never thrown.
 */
async function replaceAfterConnect(
  deps: ConnectDeps,
  tenantId: string,
  ids: readonly string[],
): Promise<void> {
  for (const id of ids) {
    try {
      let stored = await deps.db.withTenant(tenantId, (tx) => loadStored(tx, id));
      if (!stored) continue;
      const routes = await deps.db.withTenant(tenantId, async (tx) => {
        const r = await tx.db
          .selectFrom('inbound.whatsapp_connection')
          .select(['route_id', 'previous_route_id'])
          .where('id', '=', id)
          .executeTakeFirst();
        return [r?.route_id, r?.previous_route_id].filter((x): x is string => !!x);
      });
      if (!(await markRemoved(deps, tenantId, id, stored, true))) {
        // its webhook id changed meanwhile: once more with the row as it is now
        stored = await deps.db.withTenant(tenantId, (tx) => loadStored(tx, id));
        if (!stored || !(await markRemoved(deps, tenantId, id, stored, true))) continue;
      }
      const removed = stored;
      await deps.db.withTenant(tenantId, async (tx) => {
        if (routes.length === 0) return;
        const left = await tx.db
          .selectFrom('inbound.inbox')
          .select('id')
          .where('route_id', 'in', routes)
          .where('processed', '=', false)
          .execute();
        for (const e of left) await enqueueInboxProcessing(tx, deps.registry, deps.clock, e.id, id);
      });
      if (removed.webhookId !== null)
        await deps
          .openChannel(
            removed.secretRef,
            { accountId: removed.accountId, channelId: removed.channelId },
            tenantId,
          )
          .removeWebhook(removed.webhookId)
          .catch(() => undefined);
      await deps.secrets
        .remove(removed.secretRef as Parameters<SecretStore['remove']>[0], tenantId)
        .catch(() => undefined);
    } catch {
      // the new connection stands; the old one stays waiting and the business can remove it by hand
    }
  }
}

/** Whether this tenant already has a live Gallabox connection to the channel (its own rows only, RLS). */
async function liveConnectionOf(tx: TenantTx, channelId: string, except?: string): Promise<boolean> {
  let q = tx.db
    .selectFrom('inbound.whatsapp_connection')
    .select('id')
    .where('provider', '=', 'gallabox')
    .where('provider_channel_id', '=', channelId)
    .where('status', '<>', 'removed');
  if (except !== undefined) q = q.where('id', '<>', except);
  return (await q.executeTakeFirst()) !== undefined;
}

/** Connect a Gallabox channel to a tenant. Returns the view of the new connection. */
export async function connectGallabox(
  deps: ConnectDeps,
  tenantId: string,
  req: ConnectRequest,
): Promise<ConnectionView> {
  validate(req);

  // 1. the keys, checked once; nothing is stored yet
  const channel = deps.channelFromCredentials({
    apiKey: req.apiKey,
    apiSecret: req.apiSecret,
    accountId: req.accountId,
    channelId: req.channelId,
    region: req.region ?? 'default',
  });
  const claimNow = (await checkKeys(channel)) === 'claim';

  // 2. the key pair goes into the secret store as one secret; only its reference is kept
  const secretRef = await deps.secrets.put(
    tenantId,
    'gallabox_keys',
    JSON.stringify({ apiKey: req.apiKey, apiSecret: req.apiSecret, region: req.region ?? 'default' }),
  );

  return claimAndRegister(deps, tenantId, channel, secretRef, req, undefined, claimNow);
}

/** A connect whose key pair the caller (the settings route, M4-10) has already put into the secret store. */
export interface StoredConnectRequest {
  readonly secretRef: string;
  readonly accountId: string;
  readonly channelId: string;
  readonly displayPhone: string;
}

/**
 * Connect a Gallabox channel from a key pair already in the secret store (the asynchronous connect of M4-10: the route
 * stores the pair, the worker runs this outside any request transaction). The check channel is opened from the stored
 * reference (the provider client is the only reader of the secret); the keys check (`health`) is scoped to the
 * channel and the account, so keys that work but do not own the channel are refused before anything is claimed
 * (M4-03 audit, item 1). The secret becomes the connection's; on any failure it is removed.
 */
export async function connectGallaboxStored(
  deps: ConnectDeps,
  tenantId: string,
  req: StoredConnectRequest,
  opts: { claim?: ConnectClaim } = {},
): Promise<ConnectionView> {
  const removeSecret = () =>
    deps.secrets
      .remove(req.secretRef as Parameters<SecretStore['remove']>[0], tenantId)
      .catch(() => undefined);
  const ok =
    ID.test(req.accountId) &&
    ID.test(req.channelId) &&
    typeof req.displayPhone === 'string' &&
    req.displayPhone.length > 0 &&
    req.displayPhone.length <= 50;
  if (!ok) {
    await removeSecret();
    throw new ConnectionError('invalid_input');
  }
  let channel: MessagingChannel;
  let claimNow: boolean;
  try {
    channel = deps.openChannel(
      req.secretRef,
      { accountId: req.accountId, channelId: req.channelId },
      tenantId,
    );
    claimNow = (await checkKeys(channel)) === 'claim';
  } catch (e) {
    await removeSecret();
    // the keys check's own codes (keys_refused, not_found, provider_failed) go on as they are; anything else before the
    // claim (a channel that cannot be opened, an unexpected error) is one fixed code
    throw e instanceof ConnectionError ? e : new ConnectionError('provider_failed');
  }
  return claimAndRegister(
    deps,
    tenantId,
    channel,
    req.secretRef,
    { accountId: req.accountId, channelId: req.channelId, displayPhone: req.displayPhone },
    opts.claim,
    claimNow,
  );
}

/**
 * Steps 3 to 6 of a connect, shared by both entry points: the secret is stored, the keys were checked. Under the
 * tenant-and-channel lock, a second live connection of the same tenant to a channel it holds is refused, and one that only
 * waits for its template proof is replaced once the new one is registered (`replaceAfterConnect`). `claimChannel` false
 * (M15-S5, no template names the channel): the channel route is NOT claimed, so the answer never depends on another tenant.
 */
async function claimAndRegister(
  deps: ConnectDeps,
  tenantId: string,
  channel: MessagingChannel,
  secretRef: string,
  req: { accountId: string; channelId: string; displayPhone: string },
  work?: ConnectClaim,
  claimChannel = true,
): Promise<ConnectionView> {
  const token = newWebhookToken();
  const digest = webhookTokenDigest(token);
  const goOn = (standing: ConnectStanding) => {
    if (standing !== 'ok') throw new ConnectionError('provider_failed');
  };

  // 3. the claim
  let claim: { connectionId: string; routeId: string; replaced: string[] };
  try {
    claim = await deps.db.withConnector(tenantId, async (tx) => {
      // first and in here, so nothing is ever saved into a clinic that was closed meanwhile (M12-06d)
      goOn(await savingStandingIn(tx, work));
      // a second live connection of THIS tenant to a channel it holds is refused; one that only waits for its template
      // proof is replaced (its own data: nothing about another tenant)
      await lockTenantChannel(tx, req.channelId);
      const replaced = await waitingToReplace(tx, req.channelId);
      if (replaced === 'claimed') throw new ConnectionError('channel_unavailable');
      // the channel claim: a channel another tenant holds clashes here, and only here (never for a waiting connect)
      if (claimChannel) await connectRoute(tx, 'gallabox_channel', req.channelId);
      const routeId = await connectRoute(tx, 'gallabox', digest);
      const row = await tx.db
        .insertInto('inbound.whatsapp_connection')
        .values({
          route_id: routeId,
          provider: 'gallabox',
          display_phone: req.displayPhone,
          provider_account_id: req.accountId,
          provider_channel_id: req.channelId,
          webhook_token_digest: digest,
          secret_ref: secretRef,
          // counted from the platform clock: a new connection is not silent before its first window has passed
          last_event_at: deps.clock.now(),
        })
        .returning('id')
        .executeTakeFirstOrThrow();
      return { connectionId: row.id, routeId, replaced };
    });
  } catch (e) {
    await deps.secrets
      .remove(secretRef as Parameters<SecretStore['remove']>[0], tenantId)
      .catch(() => undefined);
    if (isUniqueViolation(e)) throw new ConnectionError('channel_unavailable');
    // a value the database refuses (class 22 or 23): one fixed code, never the database's own message, which can quote a row
    if (/^2[23]/.test((e as { code?: string } | null)?.code ?? ''))
      throw new ConnectionError('invalid_input');
    throw e;
  }

  // 4 to 6. the webhook, its id, the hourly silence check and the connection checks. A failure at any of them undoes
  // everything, including a webhook the provider has already registered.
  let registeredWebhookId: string | undefined;
  try {
    // asked again now that the connection is saved: what changed while it was saved ends here, before any webhook exists
    goOn(await deps.db.withTenant(tenantId, (tx) => connectStandingIn(tx, work?.stillClaimedIn)));
    const { providerWebhookId } = await channel.registerWebhook({
      callbackUrl: callbackUrl(deps.callbackBase, token),
      events: WEBHOOK_EVENTS,
    });
    registeredWebhookId = providerWebhookId;
    // no question here: this only updates a row, and the deletion of a clinic closed by now needs the id to find the webhook,
    // should this worker die before it takes it back
    await deps.db.withConnector(tenantId, (tx) =>
      tx.db
        .updateTable('inbound.whatsapp_connection')
        .set({ provider_webhook_id: providerWebhookId })
        .where('id', '=', claim.connectionId)
        .execute(),
    );
    await deps.db.withTenant(tenantId, async (tx) => {
      // a claim lost only now changes nothing: the worker that took it finds a finished connection (reconcileConnect),
      // or has removed it, and then this worker removes its webhook below
      if ((await connectStandingIn(tx, work?.stillClaimedIn)) === 'tenant_closed')
        throw new ConnectionError('provider_failed');
      if (!(await loadStored(tx, claim.connectionId))) throw new ConnectionError('not_found');
      const correlationId = uuidv7();
      await scheduleSilenceCheck(tx, deps.registry, deps.clock, claim.connectionId, correlationId);
      // the template sync (at once), the health check and the reconcile (M4-06), where this registry runs them
      await scheduleConnectionChecks(tx, deps.registry, deps.clock, claim.connectionId, correlationId);
    });
  } catch {
    if (registeredWebhookId !== undefined)
      await takeWebhookBack(deps, tenantId, claim.connectionId, channel, registeredWebhookId);
    // only a claim this connect made is released: a waiting connect never drops anybody's claim (review L-2)
    await release(deps, tenantId, claim, secretRef, claimChannel ? req.channelId : undefined);
    throw new ConnectionError('provider_failed');
  }
  // only now, with the new connection fully registered, the waiting ones it replaces go (review L-1)
  await replaceAfterConnect(deps, tenantId, claim.replaced);

  const view = await getConnection(deps.db, tenantId, claim.connectionId);
  if (!view) throw new ConnectionError('not_found');
  return view;
}

/**
 * Undo a claim: the route is disconnected, the connection is marked removed, the secret is deleted. `claimedChannel`: the
 * channel id whose claim THIS connect made; undefined for a waiting connect, which leaves every channel claim alone.
 */
async function release(
  deps: ConnectDeps,
  tenantId: string,
  claim: { connectionId: string; routeId: string },
  secretRef: string,
  claimedChannel: string | undefined,
): Promise<void> {
  await deps.db
    .withConnector(tenantId, async (tx) => {
      await disconnectRoute(tx, claim.routeId, deps.clock);
      if (claimedChannel !== undefined) await disconnectChannelRoute(tx, claimedChannel, deps.clock);
      await tx.db
        .updateTable('inbound.whatsapp_connection')
        .set({ status: 'removed' })
        .where('id', '=', claim.connectionId)
        .execute();
    })
    .catch(() => undefined);
  await deps.secrets
    .remove(secretRef as Parameters<SecretStore['remove']>[0], tenantId)
    .catch(() => undefined);
}

/** Release the channel route of a connection (this tenant's own, by the tenant context), so the channel is free again. */
async function disconnectChannelRoute(tx: TenantTx, channelId: string, clock: Clock): Promise<void> {
  const r = await activeChannelClaim(tx, channelId);
  if (r) await disconnectRoute(tx, r.routeId, clock);
}

const VIEW_COLUMNS = [
  'id',
  'provider',
  'status',
  'display_phone',
  'provider_account_id',
  'provider_channel_id',
  'last_event_at',
  'created_at',
] as const;

type Row = {
  id: string;
  provider: 'meta_cloud' | 'gallabox';
  status: 'active' | 'disabled' | 'removed';
  display_phone: string;
  provider_account_id: string | null;
  provider_channel_id: string | null;
  last_event_at: Date | null;
  created_at: Date;
};

function view(r: Row): ConnectionView {
  return {
    id: r.id,
    provider: 'gallabox',
    status: r.status,
    displayPhone: r.display_phone,
    accountId: r.provider_account_id ?? '',
    channelId: r.provider_channel_id ?? '',
    lastEventAt: r.last_event_at ?? undefined,
    createdAt: r.created_at,
  };
}

/** One connection of this tenant, or undefined. Another tenant's id selects nothing: it answers like an unknown one. */
export async function getConnection(
  db: Database,
  tenantId: string,
  connectionId: string,
): Promise<ConnectionView | undefined> {
  const r = await db.withTenant(tenantId, (tx) =>
    tx.db
      .selectFrom('inbound.whatsapp_connection')
      .select([...VIEW_COLUMNS])
      .where('id', '=', connectionId)
      .where('provider', '=', 'gallabox')
      .executeTakeFirst(),
  );
  return r ? view(r as Row) : undefined;
}

/** This tenant's Gallabox connections that are not removed. */
export async function listConnections(db: Database, tenantId: string): Promise<ConnectionView[]> {
  const rows = await db.withTenant(tenantId, (tx) =>
    tx.db
      .selectFrom('inbound.whatsapp_connection')
      .select([...VIEW_COLUMNS])
      .where('provider', '=', 'gallabox')
      .where('status', '<>', 'removed')
      .orderBy('created_at')
      .execute(),
  );
  return rows.map((r) => view(r as Row));
}

/** The facts the removal and the rotation need; read as the application role, inside the tenant. */
async function loadStored(
  tx: TenantTx,
  connectionId: string,
): Promise<
  | {
      routeId: string;
      secretRef: string;
      webhookId: string | null;
      status: string;
      channelId: string;
      accountId: string;
    }
  | undefined
> {
  const r = await tx.db
    .selectFrom('inbound.whatsapp_connection')
    .select([
      'route_id',
      'secret_ref',
      'provider_webhook_id',
      'status',
      'provider_channel_id',
      'provider_account_id',
    ])
    .where('id', '=', connectionId)
    .where('provider', '=', 'gallabox')
    .executeTakeFirst();
  if (!r || r.secret_ref === null || r.status === 'removed') return undefined;
  return {
    routeId: r.route_id,
    secretRef: r.secret_ref,
    webhookId: r.provider_webhook_id,
    status: r.status,
    channelId: r.provider_channel_id ?? '',
    accountId: r.provider_account_id ?? '',
  };
}

/**
 * Lock the connection row for the rest of the transaction and check it is still the one the caller loaded: a
 * rotation racing a removal, or two rotations at once, queue behind each other instead of leaving an orphan route.
 */
async function lockConnection(
  tx: TenantTx,
  connectionId: string,
  routeId: string,
): Promise<{ webhookId: string | null; previousRouteId: string | null }> {
  const row = await tx.db
    .selectFrom('inbound.whatsapp_connection')
    .select(['route_id', 'previous_route_id', 'status', 'provider_webhook_id'])
    .where('id', '=', connectionId)
    .forUpdate()
    .executeTakeFirst();
  if (!row || row.status === 'removed' || row.route_id !== routeId) throw new ConnectionError('not_found');
  return { webhookId: row.provider_webhook_id, previousRouteId: row.previous_route_id };
}

/**
 * Pause or resume a connection. A paused connection still stores events; it does not process them. On resume,
 * everything stored while it was paused is queued for processing (a provider's redelivery would count as a duplicate
 * and so never queue it again).
 */
export async function setConnectionPaused(
  deps: Pick<ConnectDeps, 'db' | 'registry' | 'clock'>,
  tenantId: string,
  connectionId: string,
  paused: boolean,
): Promise<void> {
  const stored = await deps.db.withTenant(tenantId, (tx) => loadStored(tx, connectionId));
  if (!stored) throw new ConnectionError('not_found');
  // the status guard: a removal that lands between the read above and this update is never turned into a pause or
  // a resume; it answers like an unknown connection
  const updated = await deps.db.withConnector(tenantId, (tx) =>
    tx.db
      .updateTable('inbound.whatsapp_connection')
      .set({ status: paused ? 'disabled' : 'active' })
      .where('id', '=', connectionId)
      .where('status', '<>', 'removed')
      .executeTakeFirst(),
  );
  if (updated.numUpdatedRows !== 1n) throw new ConnectionError('not_found');
  if (paused) return;
  await deps.db.withTenant(tenantId, async (tx) => {
    // what arrived while paused, on the current route and on the one of a rotation in progress
    const routes = (await tx.db
      .selectFrom('inbound.whatsapp_connection')
      .select(['route_id', 'previous_route_id'])
      .where('id', '=', connectionId)
      .executeTakeFirst()) ?? { route_id: stored.routeId, previous_route_id: null };
    const waiting = await tx.db
      .selectFrom('inbound.inbox')
      .select('id')
      .where(
        'route_id',
        'in',
        [routes.route_id, routes.previous_route_id].filter((r): r is string => r !== null),
      )
      .where('processed', '=', false)
      .execute();
    for (const e of waiting) await enqueueInboxProcessing(tx, deps.registry, deps.clock, e.id, connectionId);
  });
}

/** What a claim attempt did (M15-S5): an id-free code for the caller's log line and counter. */
export type ChannelClaimOutcome = 'claimed' | 'already_claimed' | 'refused' | 'gone';

/**
 * M15-S5: claim the channel of a connection that waits for its proof. Called ONLY by the template sync and the health
 * check, right after they read, with the connection's OWN keys, a template that names this channel (`health().ok`);
 * never from anything a webhook says. Under the tenant-and-channel lock: a removed connection, or another live connection
 * of the tenant to the channel, is `gone`; a claim this tenant holds is `already_claimed`. A claim another tenant holds
 * is `refused`, and nothing changes: the connection keeps waiting and its card looks the same as one not tried yet (the
 * "held here" hint through parked messages and refused sends is the leftover the owner accepted, see the head of the file).
 */
export async function claimProvenChannel(
  deps: Pick<ConnectDeps, 'db'>,
  tenantId: string,
  connectionId: string,
): Promise<ChannelClaimOutcome> {
  try {
    return await deps.db.withConnector(tenantId, async (tx): Promise<ChannelClaimOutcome> => {
      const c = await tx.db
        .selectFrom('inbound.whatsapp_connection')
        .select(['provider_channel_id'])
        .where('id', '=', connectionId)
        .where('provider', '=', 'gallabox')
        .where('status', '<>', 'removed')
        .executeTakeFirst();
      const channelId = c?.provider_channel_id;
      if (!channelId) return 'gone';
      await lockTenantChannel(tx, channelId);
      // read again under the lock (review M-2): a removal takes the same lock, so one that finished meanwhile is seen here
      const now = await tx.db
        .selectFrom('inbound.whatsapp_connection')
        .select(['status', 'provider_channel_id'])
        .where('id', '=', connectionId)
        .forUpdate()
        .executeTakeFirst();
      if (!now || now.status === 'removed' || now.provider_channel_id !== channelId) return 'gone';
      if (await activeChannelClaim(tx, channelId)) return 'already_claimed';
      if (await liveConnectionOf(tx, channelId, connectionId)) return 'gone';
      await connectRoute(tx, 'gallabox_channel', channelId);
      return 'claimed';
    });
  } catch (e) {
    if (isUniqueViolation(e)) return 'refused';
    throw e;
  }
}

/**
 * Rotate the webhook token. The new route is claimed and the connection answers to BOTH routes (the old one is kept in
 * `previous_route_id`), the provider's webhook is moved to the new URL, and only then is the old route disconnected, so
 * no event is refused in between. If the provider refuses, the new route is released and the old token stays. (If the
 * provider applied the change but the answer was lost, the reconcile of M4-06 puts the webhook right.) A webhook the
 * provider no longer knows (`not_found`: deleted in the provider's own screen) is replaced by a new one for the new
 * token, and its id is stored.
 */
export async function rotateWebhookToken(
  deps: ConnectDeps,
  tenantId: string,
  connectionId: string,
): Promise<void> {
  const stored = await deps.db.withTenant(tenantId, (tx) => loadStored(tx, connectionId));
  if (!stored || stored.webhookId === null) throw new ConnectionError('not_found');
  const channel = deps.openChannel(
    stored.secretRef,
    {
      accountId: stored.accountId,
      channelId: stored.channelId,
    },
    tenantId,
  );

  const token = newWebhookToken();
  const digest = webhookTokenDigest(token);
  const next = await deps.db.withConnector(tenantId, async (tx) => {
    await lockConnection(tx, connectionId, stored.routeId);
    const routeId = await connectRoute(tx, 'gallabox', digest);
    await tx.db
      .updateTable('inbound.whatsapp_connection')
      .set({ route_id: routeId, previous_route_id: stored.routeId, webhook_token_digest: digest })
      .where('id', '=', connectionId)
      .execute();
    return routeId;
  });

  const registration = { callbackUrl: callbackUrl(deps.callbackBase, token), events: WEBHOOK_EVENTS };
  let webhookId = stored.webhookId;
  try {
    try {
      await channel.reRegisterWebhook(stored.webhookId, registration);
    } catch (e) {
      // the provider no longer knows our webhook (deleted in its own screen): a new one is registered for the new
      // token and its id is stored below. Any other provider error is not a deleted webhook: the old token stays.
      if (!isMessagingError(e) || e.code !== 'not_found') throw e;
      webhookId = await registerInstead(deps, tenantId, connectionId, channel, registration);
    }
  } catch {
    // back to the old token: the connection points at the old route again, the new route is released
    await deps.db
      .withConnector(tenantId, async (tx) => {
        const old = await tx.db
          .selectFrom('inbound.route')
          .select(['external_id'])
          .where('id', '=', stored.routeId)
          .executeTakeFirstOrThrow();
        await tx.db
          .updateTable('inbound.whatsapp_connection')
          .set({ route_id: stored.routeId, previous_route_id: null, webhook_token_digest: old.external_id })
          .where('id', '=', connectionId)
          .execute();
        await disconnectRoute(tx, next, deps.clock);
      })
      .catch(() => undefined);
    throw new ConnectionError('provider_failed');
  }

  await deps.db.withConnector(tenantId, async (tx) => {
    await disconnectRoute(tx, stored.routeId, deps.clock);
    await tx.db
      .updateTable('inbound.whatsapp_connection')
      .set({ previous_route_id: null, provider_webhook_id: webhookId })
      .where('id', '=', connectionId)
      .execute();
  });
}

/**
 * The new webhook of a rotation, instead of one the provider no longer knows (M12-28). It may be unknown because the clinic was closed or
 * moved and its webhook was just removed, so this asks before the new one is made, and again once its id is saved (from then on a
 * removal finds it). A clinic that is gone for good, or a removed connection, keeps none: it is taken back, and if the provider does not take it
 * back, the alert names the connection. A suspended clinic keeps it: without it, its customers' messages would be lost.
 */
async function registerInstead(
  deps: ConnectDeps,
  tenantId: string,
  connectionId: string,
  channel: MessagingChannel,
  registration: { callbackUrl: string; events: typeof WEBHOOK_EVENTS },
): Promise<string> {
  const stillWanted = () =>
    deps.db.withTenant(tenantId, async (tx) => {
      if ((await goneForGoodIn(tx)) || !(await loadStored(tx, connectionId)))
        throw new ConnectionError('provider_failed');
    });
  await stillWanted();
  const { providerWebhookId } = await channel.registerWebhook(registration);
  try {
    await deps.db.withConnector(tenantId, (tx) =>
      tx.db
        .updateTable('inbound.whatsapp_connection')
        .set({ provider_webhook_id: providerWebhookId })
        .where('id', '=', connectionId)
        .execute(),
    );
    await stillWanted();
  } catch (e) {
    await takeWebhookBack(deps, tenantId, connectionId, channel, providerWebhookId);
    throw e;
  }
  return providerWebhookId;
}

/** Removes a webhook that must not stay; one the provider keeps is told to operations, never passed over in silence. */
async function takeWebhookBack(
  deps: ConnectDeps,
  tenantId: string,
  connectionId: string,
  channel: MessagingChannel,
  webhookId: string,
): Promise<void> {
  await channel.removeWebhook(webhookId).catch((e: unknown) => {
    if ((e as { code?: string } | null)?.code !== 'not_found')
      deps.alert?.({ event: 'messaging.webhook_left_behind', connectionId }, tenantId);
  });
}

/**
 * Remove a connection for good (offboarding, PADR-031): the provider's webhook is deleted, the routes are released,
 * the connection is marked removed and the secret is deleted. A webhook the provider no longer knows is fine.
 */
export async function removeConnection(
  deps: ConnectDeps,
  tenantId: string,
  connectionId: string,
): Promise<void> {
  const stored = await deps.db.withTenant(tenantId, (tx) => loadStored(tx, connectionId));
  if (!stored) throw new ConnectionError('not_found');
  if (stored.webhookId !== null) {
    try {
      await deps
        .openChannel(stored.secretRef, { accountId: stored.accountId, channelId: stored.channelId }, tenantId)
        .removeWebhook(stored.webhookId);
    } catch (e) {
      if ((e as { code?: string } | null)?.code !== 'not_found') throw new ConnectionError('provider_failed');
    }
  }
  const marked = await markRemoved(deps, tenantId, connectionId, stored);
  // a connect recorded its webhook since the row was read: removed again, now with that webhook
  if (!marked) return removeConnection(deps, tenantId, connectionId);
  try {
    await deps.secrets.remove(stored.secretRef as Parameters<SecretStore['remove']>[0], tenantId);
  } catch (e) {
    // already gone: what this step is for (a stopped run, or somebody removed it by hand). Another deployment's or business's
    // secret is not gone: thrown with its code (the row is already `removed`; the operator sees the code)
    if (!(e instanceof SecretError && e.code === 'not_found')) throw e;
  }
}

/**
 * The routes are released and the row is `removed`; false when its webhook id is no longer the one that was read. Under
 * the tenant-and-channel lock, as a claim is (review M-2): a claim racing this removal either comes first and is released
 * here, or comes after and sees the removal. The tenant's channel claim is released only when no other live connection of
 * the tenant uses the channel: removing one never strips a live sibling's claim. `replaced` (a waiting connection a
 * reconnect replaced): the claim always stays for the new connection, and the row keeps the route of a rotation in
 * progress, so what arrived there still finds it (and through it the live connection of the channel, `connectionOf`).
 */
async function markRemoved(
  deps: Pick<ConnectDeps, 'db' | 'clock'>,
  tenantId: string,
  connectionId: string,
  stored: { routeId: string; channelId: string; webhookId: string | null },
  replaced = false,
): Promise<boolean> {
  return deps.db.withConnector(tenantId, async (tx) => {
    if (stored.channelId) await lockTenantChannel(tx, stored.channelId);
    const now = await lockConnection(tx, connectionId, stored.routeId);
    if (now.webhookId !== stored.webhookId) return false;
    await disconnectRoute(tx, stored.routeId, deps.clock);
    // in the middle of a rotation the old route is still connected too
    if (now.previousRouteId !== null) await disconnectRoute(tx, now.previousRouteId, deps.clock);
    if (!replaced && !(await liveConnectionOf(tx, stored.channelId, connectionId)))
      await disconnectChannelRoute(tx, stored.channelId, deps.clock);
    await tx.db
      .updateTable('inbound.whatsapp_connection')
      .set(replaced ? { status: 'removed' } : { status: 'removed', previous_route_id: null })
      .where('id', '=', connectionId)
      .execute();
    return true;
  });
}

/**
 * The way out of a removal that can never finish (M12-07, offboarding only): the webhook is still named, but its key pair is
 * gone, so the provider cannot be asked. An operator has removed the webhook in the provider's own screen. `record` writes
 * who said so, only once the connection really is removed (another role writes it, so in a transaction of its own right after:
 * if that one fails, this throws and the operator is told). False, and nothing is changed or recorded, unless this tenant has such a live connection
 * with a webhook and `secretMissing` says its key pair is really gone (it throws when the store cannot tell).
 */
export async function removeConnectionByHand(
  deps: Pick<ConnectDeps, 'db' | 'clock'>,
  tenantId: string,
  connectionId: string,
  o: { secretMissing(secretRef: string): Promise<boolean>; record(): Promise<void> },
): Promise<boolean> {
  const stored = await deps.db.withTenant(tenantId, (tx) => loadStored(tx, connectionId));
  if (!stored || stored.webhookId === null || !(await o.secretMissing(stored.secretRef))) return false;
  if (!(await markRemoved(deps, tenantId, connectionId, stored))) return false;
  await o.record();
  return true;
}

/** Stands where a connection that only holds history would have the provider's number and account ids. */
export const HISTORY_ONLY = 'history';

/**
 * M12-04: the old threads, consents and send attempts of a loaded export each name their WhatsApp connection, and a
 * connection itself is never restored. So each one that is not here gets a row that only holds the history: the same id,
 * `removed` (the database never lets that change), no key and no id of the provider, and a disconnected route of its own.
 * It cannot send, receive or be switched on, and it holds no number or channel that a real connection could want.
 * `meta_cloud` only because that shape needs no reference to a secret.
 *
 * Under the locks of the load: two loads take turns, and maintenance cannot end while this writes. The connector role
 * cannot read the tenant's state, so the check is the transaction right before. Between the two the maintenance can still
 * end; then the next batch is refused, and these rows stay, as after any load that stopped.
 */
export async function keepConnectionsAsHistory(
  db: Database,
  clock: Clock,
  tenantId: string,
  connections: readonly { id: string; displayPhone: string; createdAt: string }[],
  load: { stillAllowed(): Promise<void>; lock(tx: TenantTx): Promise<void> },
): Promise<void> {
  if (connections.length === 0) return;
  await load.stillAllowed();
  await db.withConnector(tenantId, async (tx) => {
    await load.lock(tx);
    const here = await tx.db.selectFrom('inbound.whatsapp_connection').select('id').execute();
    const known = new Set(here.map((r) => r.id));
    for (const c of connections) {
      if (known.has(c.id)) continue;
      const route = await tx.db
        .insertInto('inbound.route')
        .values({
          system: 'whatsapp',
          external_id: `history:${tenantId}:${c.id}`,
          status: 'disconnected',
          disconnected_at: clock.now(),
        })
        .returning('id')
        .executeTakeFirstOrThrow();
      await tx.db
        .insertInto('inbound.whatsapp_connection')
        .values({
          id: c.id,
          route_id: route.id,
          provider: 'meta_cloud',
          phone_number_id: HISTORY_ONLY,
          waba_id: HISTORY_ONLY,
          display_phone: c.displayPhone,
          status: 'removed',
          created_at: new Date(c.createdAt),
        })
        .execute();
    }
  });
}
