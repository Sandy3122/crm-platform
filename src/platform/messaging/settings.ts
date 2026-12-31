// The WhatsApp settings of a tenant (M4-10; PADR-081 items 2, 3 and 9, PADR-035, 048, 031).
//
// The admin writes of a connection (connect, pause, resume, rotate the webhook token, remove) need the crm_connector
// role and provider calls, and the HTTP pipeline keeps one tenant transaction open for the whole request (a second
// one is a NestedTransactionError). So they are asynchronous, as the erasure is: the route checks the permission and
// the input, writes one `inbound.connection_request` row (`pending`) and queues one work item in the request's own
// transaction; the work kind below runs the connection service OUTSIDE any transaction and records `done` or `failed`
// with one fixed code. The reads (connections with their health, requests, checklist, Location map, templates) run in
// the request's transaction under RLS: another tenant's ids select nothing.
//
// The work kind `messaging.connection_request` (pool a: an external write):
//   1. a tenant transaction reads the request (another tenant's id is missing: dead `request_missing`); a request that
//      already ended completes the item and nothing else;
//   2. a connect claimed again (`attempt > 1`) is never called again: the provider's webhook registration is not
//      idempotent. If a live connection holds the request's secret, the earlier run got that far and the request is
//      `done` with it; otherwise it is `failed` with `provider_failed` and the secret is removed;
//   3. the connection service runs outside any transaction (its own connector and tenant transactions);
//   4. a second tenant transaction records the result, fenced by the claim, and completes the item.
// Pause, resume, rotate and remove may run again after an unexpected error (each is safe to repeat); after the last
// attempt the request is `failed` with `provider_failed`, so no request stays `pending` for ever.
// Work items, logs and request rows carry ids and fixed codes only: no key, secret, number, URL or token.
import type { Clock } from '../clock/index.ts';
import { type Database, sql, type TenantTx } from '../db/index.ts';
import type { ChecklistItem, ConnectionRequestTable } from '../db/schema.ts';
import { isUuid, uuidv7 } from '../ids.ts';
import { activeChannelClaims } from '../inbound/index.ts';
import type { Logger } from '../log/index.ts';
import { createAccess, platformPermissions } from '../policy/index.ts';
import { type ConnectClaim, savesDoneIn } from '../tenancy/connect-guard.ts';
import { outsideKind } from '../tenancy/outside.ts';
import { enqueue, type Outcome, type WorkContext, type WorkKind, type WorkRegistry } from '../work/index.ts';
import {
  type ConnectDeps,
  ConnectionError,
  type ConnectionErrorCode,
  connectGallaboxStored,
  removeConnection,
  rotateWebhookToken,
  setConnectionPaused,
} from './connection.ts';
import { hasMessagingChecks, scheduleTemplateSync } from './templates.ts';

export const CONNECTION_REQUEST_KIND = 'messaging.connection_request';
export const CONNECTION_REQUEST_KINDS = ['connect', 'pause', 'resume', 'rotate', 'remove'] as const;
export type ConnectionRequestKind = (typeof CONNECTION_REQUEST_KINDS)[number];
export const CONNECTION_REQUEST_ERRORS: readonly ConnectionErrorCode[] = [
  'keys_refused',
  'channel_unavailable',
  'provider_failed',
  'invalid_input',
  'not_found',
];
/** The secret store's purpose code of a Gallabox key pair (the connection service uses the same). */
export const GALLABOX_SECRET_PURPOSE = 'gallabox_keys';
/** The Gallabox settings that must be off for the number (PADR-081 item 9; facts file section 11). */
export const CHECKLIST_ITEMS: readonly ChecklistItem[] = [
  'bots',
  'auto_reply',
  'welcome_message',
  'away_message',
  're_engagement',
  'working_hours',
  'assignment_rules',
  'agent_inbox',
  'opt_in_out_update',
  'opt_in_out_reply',
];

const REQUEST_MAX_ATTEMPTS = 3;
export const CONNECTION_REQUEST_SWEEP_KIND = 'messaging.connection_request_sweep';
/** How often the request sweep runs while a request of the tenant is pending. */
export const REQUEST_SWEEP_INTERVAL_MS = 3_600_000;
const SWEEP_BATCH = 100;

// ---------------------------------------------------------------------------------------------------------------------
// Requests

export interface ConnectionRequestView {
  readonly id: string;
  readonly kind: ConnectionRequestKind;
  readonly connectionId: string | null;
  readonly status: 'pending' | 'done' | 'failed';
  readonly errorCode: ConnectionErrorCode | null;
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
  kind: ConnectionRequestTable['kind'];
  connection_id: string | null;
  status: 'pending' | 'done' | 'failed';
  error_code: ConnectionErrorCode | null;
  created_at: Date;
  updated_at: Date;
  completed_at: Date | null;
};

const requestView = (r: RequestRow): ConnectionRequestView => ({
  id: r.id,
  kind: r.kind,
  connectionId: r.connection_id,
  status: r.status,
  errorCode: r.error_code,
  createdAt: r.created_at,
  updatedAt: r.updated_at,
  completedAt: r.completed_at,
});

/** The caller's Idempotency-Key was already used for another request of this tenant. */
export class RequestKeyUsed extends Error {
  constructor() {
    super('connection request: idempotency key already used');
    this.name = 'RequestKeyUsed';
  }
}

export interface NewConnectionRequest {
  readonly kind: ConnectionRequestKind;
  readonly connectionId?: string;
  readonly idempotencyKey: string;
  /** a connect only: the key pair the route has just put into the secret store */
  readonly secretRef?: string;
  readonly accountId?: string;
  readonly channelId?: string;
  /** a person's request: the work queue re-checks the Membership before it runs (PADR-039) */
  readonly membershipId?: string;
  readonly correlationId: string;
}

/** Writes the `pending` request and queues its one work item, in the caller's (the route's) transaction. */
export async function createConnectionRequest(
  tx: TenantTx,
  registry: WorkRegistry,
  clock: Clock,
  input: NewConnectionRequest,
): Promise<ConnectionRequestView> {
  const now = clock.now();
  let row: RequestRow;
  try {
    row = (await tx.db
      .insertInto('inbound.connection_request')
      .values({
        // the id is the database's uuidv7() (ordered by real insertion time): the list and "latest request" read
        // newest first by id, and two requests in the same platform-clock millisecond keep their order
        kind: input.kind,
        connection_id: input.connectionId ?? null,
        idempotency_key: input.idempotencyKey,
        secret_ref: input.secretRef ?? null,
        provider_account_id: input.accountId ?? null,
        provider_channel_id: input.channelId ?? null,
        requested_by_membership: input.membershipId ?? null,
        created_at: now,
        updated_at: now,
      })
      .returning([...REQUEST_COLUMNS])
      .executeTakeFirstOrThrow()) as RequestRow;
  } catch (e) {
    if ((e as { code?: string } | null)?.code === '23505') throw new RequestKeyUsed();
    throw e;
  }
  const itemId = await enqueue(tx, registry, clock, {
    kind: CONNECTION_REQUEST_KIND,
    correlationId: input.correlationId,
    refType: 'connection_request',
    refId: row.id,
    // one at a time per connection, in the order asked (a pause and a resume never overtake each other)
    orderingKey: `messaging_connection:${input.connectionId ?? row.id}`,
    notBefore: now,
    ...(input.membershipId !== undefined ? { membershipId: input.membershipId } : {}),
  });
  // the sweep finds the item by its id (no foreign key: finished work items are pruned)
  if (itemId !== null)
    await tx.db
      .updateTable('inbound.connection_request')
      .set({ work_item_id: itemId })
      .where('id', '=', row.id)
      .execute();
  // the tenant's request sweep: ends this request if its item can never run (a removed Membership, a dead letter)
  await scheduleRequestSweep(tx, registry, clock, input.correlationId);
  return requestView(row);
}

/** One request of this tenant, or undefined (another tenant's id answers the same). */
export async function getConnectionRequest(
  tx: TenantTx,
  id: string,
): Promise<ConnectionRequestView | undefined> {
  if (!isUuid(id)) return undefined;
  const r = await tx.db
    .selectFrom('inbound.connection_request')
    .select([...REQUEST_COLUMNS])
    .where('id', '=', id)
    .executeTakeFirst();
  return r ? requestView(r as RequestRow) : undefined;
}

/** The newest requests first (of one connection when given); a page of `limit`, `before` a request id. */
export async function listConnectionRequests(
  tx: TenantTx,
  o: { connectionId?: string; limit: number; before?: string },
): Promise<ConnectionRequestView[]> {
  let q = tx.db.selectFrom('inbound.connection_request').select([...REQUEST_COLUMNS]);
  if (o.connectionId !== undefined) q = q.where('connection_id', '=', o.connectionId);
  if (o.before !== undefined) q = q.where('id', '<', o.before);
  const rows = await q.orderBy('id', 'desc').limit(o.limit).execute();
  return rows.map((r) => requestView(r as RequestRow));
}

// ---------------------------------------------------------------------------------------------------------------------
// Connections, with health, Locations and the checklist

export interface SettingsConnection {
  readonly id: string;
  readonly provider: 'gallabox';
  readonly status: 'active' | 'disabled' | 'removed';
  readonly displayPhone: string;
  readonly accountId: string;
  readonly channelId: string;
  readonly lastEventAt: Date | null;
  readonly createdAt: Date;
  readonly health: {
    readonly qualityRating: 'high' | 'medium' | 'low' | null;
    readonly tier: string | null;
    readonly broadcastLimit: number | null;
    readonly unhealthy: boolean;
    readonly needsRotation: boolean;
    readonly lastCheckedAt: Date | null;
  } | null;
  readonly locationIds: readonly string[];
  readonly checklistConfirmed: number;
  readonly checklistTotal: number;
  /**
   * M15-S5: saved without the channel claim: no template naming the channel has been read with its own keys yet, OR the
   * claim was refused. The two look the same on purpose on the card (the owner's accepted leftover: connection.ts head). Not removed, and this tenant
   * holds no active claim of its channel.
   */
  readonly waitingForTemplate: boolean;
}

async function settingsRows(tx: TenantTx, where: { id?: string; includeRemoved: boolean }) {
  let q = tx.db
    .selectFrom('inbound.whatsapp_connection as c')
    .leftJoin('inbound.connection_health as h', 'h.connection_id', 'c.id')
    .select([
      'c.id',
      'c.status',
      'c.display_phone',
      'c.provider_account_id',
      'c.provider_channel_id',
      'c.last_event_at',
      'c.created_at',
      'h.connection_id as h_id',
      'h.quality_rating',
      'h.tier',
      'h.broadcast_limit',
      'h.unhealthy',
      'h.needs_rotation',
      'h.last_checked_at',
    ])
    .where('c.provider', '=', 'gallabox');
  if (where.id !== undefined) q = q.where('c.id', '=', where.id);
  if (!where.includeRemoved) q = q.where('c.status', '<>', 'removed');
  const rows = await q.orderBy('c.created_at').orderBy('c.id').execute();
  if (rows.length === 0) return [];
  const ids = rows.map((r) => r.id);
  const locs = await tx.db
    .selectFrom('inbound.connection_location')
    .select(['connection_id', 'location_id'])
    .where('connection_id', 'in', ids)
    .orderBy('location_id')
    .execute();
  const checks = await tx.db
    .selectFrom('inbound.connection_checklist')
    .select(['connection_id', 'item'])
    .where('connection_id', 'in', ids)
    .execute();
  // this tenant's own claims only (RLS): another tenant's claim of the same channel id is never seen here
  const claimed = await activeChannelClaims(
    tx,
    rows.map((r) => r.provider_channel_id ?? ''),
  );
  return rows.map(
    (r): SettingsConnection => ({
      id: r.id,
      provider: 'gallabox',
      status: r.status,
      displayPhone: r.display_phone,
      accountId: r.provider_account_id ?? '',
      channelId: r.provider_channel_id ?? '',
      lastEventAt: r.last_event_at ?? null,
      createdAt: r.created_at,
      health:
        r.h_id === null
          ? null
          : {
              qualityRating: r.quality_rating ?? null,
              tier: r.tier ?? null,
              broadcastLimit: r.broadcast_limit ?? null,
              unhealthy: r.unhealthy ?? false,
              needsRotation: r.needs_rotation ?? false,
              lastCheckedAt: r.last_checked_at ?? null,
            },
      locationIds: locs.filter((l) => l.connection_id === r.id).map((l) => l.location_id),
      checklistConfirmed: checks.filter((c) => c.connection_id === r.id).length,
      checklistTotal: CHECKLIST_ITEMS.length,
      waitingForTemplate: r.status !== 'removed' && !claimed.has(r.provider_channel_id ?? ''),
    }),
  );
}

/** This tenant's Gallabox connections that are not removed, oldest first. */
export const listSettingsConnections = (tx: TenantTx): Promise<SettingsConnection[]> =>
  settingsRows(tx, { includeRemoved: false });

/** One connection of this tenant (a removed one too: the screen shows that a removal finished), or undefined. */
export async function getSettingsConnection(
  tx: TenantTx,
  id: string,
): Promise<SettingsConnection | undefined> {
  if (!isUuid(id)) return undefined;
  return (await settingsRows(tx, { id, includeRemoved: true }))[0];
}

/** The connection row, locked, when it is a live Gallabox connection of this tenant. */
export async function lockLiveConnection(
  tx: TenantTx,
  id: string,
): Promise<{ id: string; status: 'active' | 'disabled'; hasWebhook: boolean } | undefined> {
  if (!isUuid(id)) return undefined;
  const r = await tx.db
    .selectFrom('inbound.whatsapp_connection')
    .select(['id', 'status', 'provider_webhook_id'])
    .where('id', '=', id)
    .where('provider', '=', 'gallabox')
    .forUpdate()
    .executeTakeFirst();
  if (!r || r.status === 'removed') return undefined;
  return { id: r.id, status: r.status, hasWebhook: r.provider_webhook_id !== null };
}

/**
 * M15-S8: the secret reference of each of these connections of this tenant (RLS), for reading or changing the Gallabox
 * region stored with the key pair. Never part of a response; another tenant's id selects nothing.
 */
export async function connectionSecretRefs(
  tx: TenantTx,
  ids: readonly string[],
): Promise<Map<string, string>> {
  const valid = ids.filter((id) => isUuid(id));
  if (valid.length === 0) return new Map();
  const rows = await tx.db
    .selectFrom('inbound.whatsapp_connection')
    .select(['id', 'secret_ref'])
    .where('id', 'in', valid)
    .where('provider', '=', 'gallabox')
    .execute();
  return new Map(rows.flatMap((r) => (r.secret_ref ? [[r.id, r.secret_ref] as const] : [])));
}

// ---------------------------------------------------------------------------------------------------------------------
// The checklist (PADR-081 item 9)

export interface ChecklistEntry {
  readonly item: ChecklistItem;
  readonly confirmed: boolean;
  readonly confirmedBy: string | null;
  readonly confirmedAt: Date | null;
}

export async function getChecklist(tx: TenantTx, connectionId: string): Promise<ChecklistEntry[]> {
  const rows = await tx.db
    .selectFrom('inbound.connection_checklist')
    .select(['item', 'confirmed_by_membership', 'confirmed_at'])
    .where('connection_id', '=', connectionId)
    .execute();
  const by = new Map(rows.map((r) => [r.item, r]));
  return CHECKLIST_ITEMS.map((item) => {
    const r = by.get(item);
    return {
      item,
      confirmed: r !== undefined,
      confirmedBy: r?.confirmed_by_membership ?? null,
      confirmedAt: r?.confirmed_at ?? null,
    };
  });
}

/** Confirm (insert, the first confirmation's who and when stay) or withdraw (delete) one item. */
export async function setChecklistItem(
  tx: TenantTx,
  clock: Clock,
  connectionId: string,
  item: ChecklistItem,
  confirmed: boolean,
  membershipId: string | null,
): Promise<void> {
  if (confirmed)
    await tx.db
      .insertInto('inbound.connection_checklist')
      .values({
        connection_id: connectionId,
        item,
        confirmed_by_membership: membershipId,
        confirmed_at: clock.now(),
      })
      .onConflict((oc) => oc.columns(['tenant_id', 'connection_id', 'item']).doNothing())
      .execute();
  else
    await tx.db
      .deleteFrom('inbound.connection_checklist')
      .where('connection_id', '=', connectionId)
      .where('item', '=', item)
      .execute();
}

// ---------------------------------------------------------------------------------------------------------------------
// Which connection sends for a Location

export interface LocationLink {
  readonly locationId: string;
  readonly connectionId: string;
  readonly createdAt: Date;
}

export async function listLocationLinks(tx: TenantTx, connectionId?: string): Promise<LocationLink[]> {
  let q = tx.db
    .selectFrom('inbound.connection_location')
    .select(['location_id', 'connection_id', 'created_at'])
    .where('connection_id', 'is not', null);
  if (connectionId !== undefined) q = q.where('connection_id', '=', connectionId);
  const rows = await q.orderBy('location_id').execute();
  return rows.map((r) => ({
    locationId: r.location_id,
    connectionId: r.connection_id as string,
    createdAt: r.created_at,
  }));
}

/** The Location sends from this connection from now on (replacing any other). */
export async function setLocationConnection(
  tx: TenantTx,
  locationId: string,
  connectionId: string,
): Promise<LocationLink> {
  // one row per Location; crm_app may change only its connection (never delete it or move it to another Location)
  const r = await tx.db
    .insertInto('inbound.connection_location')
    .values({ location_id: locationId, connection_id: connectionId })
    .onConflict((oc) => oc.columns(['tenant_id', 'location_id']).doUpdateSet({ connection_id: connectionId }))
    .returning(['location_id', 'created_at'])
    .executeTakeFirstOrThrow();
  return { locationId: r.location_id, connectionId, createdAt: r.created_at };
}

/** The Location sends from no connection (its row keeps no connection); true when it had one. */
export async function unsetLocationConnection(tx: TenantTx, locationId: string): Promise<boolean> {
  const r = await tx.db
    .updateTable('inbound.connection_location')
    .set({ connection_id: null })
    .where('location_id', '=', locationId)
    .where('connection_id', 'is not', null)
    .executeTakeFirst();
  return r.numUpdatedRows > 0n;
}

// ---------------------------------------------------------------------------------------------------------------------
// Templates

export type TemplateBlockedReason =
  | 'awaiting_platform_category'
  | 'not_approved'
  | 'recategorized_to_marketing'
  | null;

export interface SettingsTemplate {
  readonly id: string;
  readonly connectionId: string;
  readonly name: string;
  readonly language: string;
  readonly platformCategory: 'transactional' | 'marketing';
  readonly providerCategory: 'UTILITY' | 'MARKETING' | 'AUTHENTICATION';
  readonly effectiveCategory: 'transactional' | 'marketing';
  readonly status: 'APPROVED' | 'PAUSED' | 'DISABLED' | 'REJECTED' | 'PENDING';
  readonly awaitingPlatformCategory: boolean;
  readonly blockedReason: TemplateBlockedReason;
  /** sends of this template still waiting (`queued`) or in flight (`pending`) */
  readonly openSends: number;
  /** distinct Bookings with such a send */
  readonly affectedBookings: number;
  readonly lastSyncedAt: Date | null;
  readonly updatedAt: Date;
}

const blockedReason = (t: {
  awaiting_platform_category: boolean;
  meta_status: string;
  platform_category: string;
  effective_category: string;
}): TemplateBlockedReason => {
  if (t.awaiting_platform_category) return 'awaiting_platform_category';
  if (t.meta_status !== 'APPROVED') return 'not_approved';
  if (t.platform_category === 'transactional' && t.effective_category === 'marketing')
    return 'recategorized_to_marketing';
  return null;
};

async function templateRows(tx: TenantTx, where: { connectionId?: string; id?: string }) {
  let q = tx.db.selectFrom('inbound.whatsapp_template as t').select([
    't.id',
    't.connection_id',
    't.template_name',
    't.language',
    't.platform_category',
    't.meta_category',
    't.effective_category',
    't.meta_status',
    't.awaiting_platform_category',
    't.last_synced_at',
    't.updated_at',
    (eb) =>
      eb
        .selectFrom('inbound.message_attempt as m')
        .select((e) => e.fn.countAll<string>().as('n'))
        .whereRef('m.template_id', '=', 't.id')
        .where('m.status', 'in', ['queued', 'pending'])
        .as('open_sends'),
    (eb) =>
      eb
        .selectFrom('inbound.message_attempt as m')
        .select((e) => e.fn.count<string>('m.booking_id').distinct().as('n'))
        .whereRef('m.template_id', '=', 't.id')
        .where('m.status', 'in', ['queued', 'pending'])
        .as('affected_bookings'),
  ]);
  if (where.connectionId !== undefined) q = q.where('t.connection_id', '=', where.connectionId);
  if (where.id !== undefined) q = q.where('t.id', '=', where.id);
  const rows = await q.orderBy('t.template_name').orderBy('t.language').orderBy('t.id').execute();
  return rows.map(
    (r): SettingsTemplate => ({
      id: r.id,
      connectionId: r.connection_id,
      name: r.template_name,
      language: r.language,
      platformCategory: r.platform_category,
      providerCategory: r.meta_category,
      effectiveCategory: r.effective_category,
      status: r.meta_status,
      awaitingPlatformCategory: r.awaiting_platform_category,
      blockedReason: blockedReason(r),
      openSends: Number(r.open_sends ?? 0),
      affectedBookings: Number(r.affected_bookings ?? 0),
      lastSyncedAt: r.last_synced_at ?? null,
      updatedAt: r.updated_at,
    }),
  );
}

export const listSettingsTemplates = (tx: TenantTx, connectionId: string): Promise<SettingsTemplate[]> =>
  templateRows(tx, { connectionId });

export async function getSettingsTemplate(tx: TenantTx, id: string): Promise<SettingsTemplate | undefined> {
  if (!isUuid(id)) return undefined;
  return (await templateRows(tx, { id }))[0];
}

/**
 * Staff set the platform category of a template the sync registered blocked (the staff action of PADR-081 item 7):
 * only while it awaits its category (a template the provider has categorized is never relabelled here: PADR-035's
 * misclassification risk; a database trigger holds the same rule). The flag is cleared in the same update, so the next
 * template sync writes the provider's real status and category onto it (until then it stays as the sync registered
 * it: DISABLED, never sendable); the sync is queued at once where this registry runs it. The row is locked and the
 * update names the flag, so of two staff at once exactly one wins and the other gets `not_awaiting`. Undefined when
 * the template is not this tenant's.
 */
export async function setTemplatePlatformCategory(
  tx: TenantTx,
  registry: WorkRegistry,
  clock: Clock,
  id: string,
  category: 'transactional' | 'marketing',
  correlationId: string,
): Promise<SettingsTemplate | 'not_awaiting' | undefined> {
  if (!isUuid(id)) return undefined;
  const row = await tx.db
    .selectFrom('inbound.whatsapp_template')
    .select(['id', 'connection_id'])
    .where('id', '=', id)
    .forUpdate()
    .executeTakeFirst();
  if (!row) return undefined;
  const changed = await tx.db
    .updateTable('inbound.whatsapp_template')
    .set({ platform_category: category, awaiting_platform_category: false, updated_at: clock.now() })
    .where('id', '=', id)
    .where('awaiting_platform_category', '=', true)
    .executeTakeFirst();
  if (changed.numUpdatedRows === 0n) return 'not_awaiting';
  if (hasMessagingChecks(registry))
    await scheduleTemplateSync(tx, registry, clock, row.connection_id, correlationId, clock.now());
  return getSettingsTemplate(tx, id);
}

// ---------------------------------------------------------------------------------------------------------------------
// The work kind

export interface ConnectionRequestDeps {
  readonly db: Database;
  readonly registry: WorkRegistry;
  readonly clock: Clock;
  readonly logger: Logger;
  /** The connection service's dependencies; undefined when this process cannot reach the provider. */
  readonly connectDeps: ConnectDeps | undefined;
  /** The number to display that a connect stored beside its key pair (the provider client reads the secret). */
  displayPhoneOf(secretRef: string, tenantId: string): Promise<string | undefined>;
  /** Deletes a stored secret (a connect that cannot run, a request the sweep ends), so no pair stays behind. */
  removeSecret?(secretRef: string, tenantId: string): Promise<void>;
}

type Result = { status: 'done'; connectionId?: string } | { status: 'failed'; code: ConnectionErrorCode };

const failed = (code: ConnectionErrorCode): Result => ({ status: 'failed', code });

/** Removes a secret through whichever handle this process has; a failure is left for the operator (logged). */
async function dropSecret(deps: ConnectionRequestDeps, ref: string, tenantId: string): Promise<boolean> {
  try {
    if (deps.removeSecret) await deps.removeSecret(ref, tenantId);
    else if (deps.connectDeps)
      await deps.connectDeps.secrets.remove(ref as Parameters<ConnectDeps['secrets']['remove']>[0], tenantId);
    else return false;
    return true;
  } catch {
    return false;
  }
}

/** The requester may still manage integrations (PADR-039: user-started work re-checks before the effect). */
async function stillPermitted(deps: ConnectionRequestDeps, tx: TenantTx, membershipId: string | null) {
  if (membershipId === null) return true; // a service client's request: its token was checked at the route
  const access = createAccess({
    tx,
    catalogue: platformPermissions(),
    actor: { kind: 'membership', id: membershipId },
    clock: deps.clock,
  });
  return access.can(INTEGRATIONS_MANAGE);
}
const INTEGRATIONS_MANAGE = 'integrations.manage';

export function connectionRequestKind(deps: ConnectionRequestDeps): WorkKind {
  const log = (tenantId: string, correlationId: string) => deps.logger.with({ tenantId, correlationId });
  return {
    name: CONNECTION_REQUEST_KIND,
    pool: 'a', // an external write: the provider's webhook and the routing table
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
      if (details.refType !== 'connection_request' || !isUuid(details.refId))
        return { status: 'dead', errorCode: 'bad_work_item' };
      const requestId = details.refId;
      const tenantId = ctx.item.tenantId;
      const correlationId = details.correlationId;

      const loaded = await ctx.inTenant(async (tx) => {
        const r = await tx.db
          .selectFrom('inbound.connection_request')
          .selectAll()
          .where('id', '=', requestId)
          .executeTakeFirst();
        if (r && r.status !== 'pending') {
          await ctx.completeIn(tx);
          return 'ended' as const;
        }
        return r
          ? { row: r, permitted: await stillPermitted(deps, tx, r.requested_by_membership) }
          : undefined;
      });
      if (loaded === undefined) return { status: 'dead', errorCode: 'request_missing' };
      if (loaded === 'ended') return { status: 'done' };
      const req = loaded.row;

      let result: Result;
      if (!loaded.permitted) {
        // the requester lost integrations.manage since asking: nothing is done; the answer is the one for a
        // connection they cannot reach, and a connect's pair goes, unless an earlier run made a connection that uses it
        if (req.secret_ref !== null) await reconcileConnect(deps, ctx, tenantId, req.secret_ref);
        result = failed('not_found');
      } else if (req.kind !== 'pause' && req.kind !== 'resume' && deps.connectDeps === undefined) {
        // this worker cannot reach the provider for a connection (no public base URL or no secret store): a
        // configuration fault, not the request's. Loud, and the key pair is kept while attempts remain (a worker
        // started with the configuration takes the retry); only the last attempt ends it and removes the pair, unless an
        // earlier run made a connection that uses it.
        const last = await isLastTry(ctx);
        log(tenantId, correlationId).warn('messaging.connection_deps_unavailable', {
          ref_type: 'connection_request',
          ref_id: requestId,
          reason_code: last ? 'request_failed' : 'retry_later',
        });
        if (!last) return { status: 'retry', errorCode: 'connection_deps_unavailable' };
        result = await reconcileConnect(deps, ctx, tenantId, req.secret_ref);
      } else if (req.kind === 'connect' && ctx.item.attempt > 1) {
        result = await reconcileConnect(deps, ctx, tenantId, req.secret_ref);
      } else {
        try {
          result = await run(deps, tenantId, req, ctx);
        } catch {
          // an unexpected error (a database or secret store failure): a connect is never run again; the others are
          // safe to repeat, until the last attempt
          const last = req.kind === 'connect' || (await isLastTry(ctx));
          log(tenantId, correlationId).warn('messaging.connection_request_error', {
            ref_type: 'connection_request',
            ref_id: requestId,
            error_code: 'unexpected',
          });
          if (!last) return { status: 'retry', errorCode: 'unexpected' };
          result = failed('provider_failed');
        }
      }

      await ctx.inTenant(async (tx) => {
        if (!(await ctx.stillClaimedIn(tx))) return; // the pool records "fenced"
        await endRequest(tx, deps.clock, requestId, result);
        const now = deps.clock.now();
        if (result.status === 'done' && req.connection_id !== null) {
          if (req.kind === 'remove')
            // a removed connection sends for no Location
            await tx.db
              .updateTable('inbound.connection_location')
              .set({ connection_id: null })
              .where('connection_id', '=', req.connection_id)
              .execute();
          if (req.kind === 'rotate')
            await tx.db
              .updateTable('inbound.connection_health')
              .set({ needs_rotation: false, updated_at: now })
              .where('connection_id', '=', req.connection_id)
              .execute();
        }
        await ctx.completeIn(tx);
      });
      log(tenantId, correlationId).info('messaging.connection_request_done', {
        ref_type: 'connection_request',
        ref_id: requestId,
        reason_code: result.status === 'failed' ? result.code : `${req.kind}_done`,
      });
      return { status: 'done' } satisfies Outcome;
    },
  };
}

/**
 * Whether this run is the item's last try: the pool counts tries in `failures` (a `retry` adds one and dead-letters the
 * item at `maxAttempts`); `attempt` counts claims after a lost lease, not tries.
 */
async function isLastTry(ctx: WorkContext): Promise<boolean> {
  const r = await ctx.inTenant((tx) =>
    tx.db
      .selectFrom('platform.work_item')
      .select('failures')
      .where('id', '=', ctx.item.id)
      .executeTakeFirst(),
  );
  return (r?.failures ?? 0) + 1 >= REQUEST_MAX_ATTEMPTS;
}

/** Ends a pending request once (the update names `pending`); the secret reference is cleared. */
async function endRequest(tx: TenantTx, clock: Clock, requestId: string, result: Result): Promise<boolean> {
  const now = clock.now();
  const r = await tx.db
    .updateTable('inbound.connection_request')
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
    .executeTakeFirst();
  return r.numUpdatedRows === 1n;
}

/**
 * A connect claimed again: the provider is never asked to connect twice. A live connection holding the request's
 * secret WITH its webhook registered is the earlier run's success (`done`). One without a webhook is a half-made claim:
 * it is released (routes disconnected, connection removed, secret deleted) and the request fails `provider_failed`, so
 * staff connect again. No connection: the secret is removed and the request fails.
 */
async function reconcileConnect(
  deps: ConnectionRequestDeps,
  ctx: WorkContext,
  tenantId: string,
  secretRef: string | null,
): Promise<Result> {
  if (secretRef === null) return failed('provider_failed');
  const held = await ctx.inTenant(async (tx) => {
    // the earlier worker may be saving right now: its connection must be seen before its keys are removed below
    await savesDoneIn(tx, ctx.item.id);
    return tx.db
      .selectFrom('inbound.whatsapp_connection')
      .select(['id', 'provider_webhook_id'])
      .where('secret_ref', '=', secretRef)
      .where('status', '<>', 'removed')
      .executeTakeFirst();
  });
  if (held && held.provider_webhook_id !== null) return { status: 'done', connectionId: held.id };
  if (held) {
    try {
      // also deletes the secret; without a way to the provider the keys stay, because removing its webhook needs them
      if (deps.connectDeps) await removeConnection(deps.connectDeps, tenantId, held.id);
    } catch {
      // left for the operator: the claim stays, the request still fails (logged by the caller's done line)
    }
    return failed('provider_failed');
  }
  await dropSecret(deps, secretRef, tenantId);
  return failed('provider_failed');
}

/** One request through the connection service, outside any transaction. A ConnectionError is a result, not an error. */
async function run(
  deps: ConnectionRequestDeps,
  tenantId: string,
  req: {
    kind: ConnectionRequestKind;
    connection_id: string | null;
    secret_ref: string | null;
    provider_account_id: string | null;
    provider_channel_id: string | null;
  },
  claim: ConnectClaim,
): Promise<Result> {
  const c = deps.connectDeps;
  try {
    switch (req.kind) {
      case 'connect': {
        if (!c) {
          // nothing can be done here: the stored pair must not stay behind
          if (req.secret_ref !== null) await dropSecret(deps, req.secret_ref, tenantId);
          return failed('provider_failed');
        }
        if (req.secret_ref === null || !req.provider_account_id || !req.provider_channel_id)
          return failed('invalid_input');
        const displayPhone = await deps.displayPhoneOf(req.secret_ref, tenantId);
        const view = await connectGallaboxStored(
          c,
          tenantId,
          {
            secretRef: req.secret_ref,
            accountId: req.provider_account_id,
            channelId: req.provider_channel_id,
            displayPhone: displayPhone ?? '',
          },
          { claim },
        );
        return { status: 'done', connectionId: view.id };
      }
      case 'pause':
      case 'resume':
        if (req.connection_id === null) return failed('not_found');
        await setConnectionPaused(deps, tenantId, req.connection_id, req.kind === 'pause');
        return { status: 'done' };
      case 'rotate':
        if (!c) return failed('provider_failed');
        if (req.connection_id === null) return failed('not_found');
        await rotateWebhookToken(c, tenantId, req.connection_id);
        return { status: 'done' };
      case 'remove':
        if (!c) return failed('provider_failed');
        if (req.connection_id === null) return failed('not_found');
        await removeConnection(c, tenantId, req.connection_id);
        return { status: 'done' };
    }
  } catch (e) {
    if (e instanceof ConnectionError) return failed(e.code);
    throw e;
  }
}

// ---------------------------------------------------------------------------------------------------------------------
// The request sweep (M4-10 review M2)

/**
 * One item per tenant, armed when a request is made and re-armed hourly by itself while a request of the tenant is
 * pending. It ends every pending request whose work item can no longer run (dropped: the requester's Membership was
 * removed, or the item expired; dead-lettered; finished without ending the request; or gone) as `failed` with
 * `provider_failed`, clears its secret reference and, after the commit, removes the secret. A request whose item is
 * ready or claimed is the request kind's, never the sweep's.
 */
export function connectionRequestSweepKind(deps: ConnectionRequestDeps): WorkKind {
  return {
    name: CONNECTION_REQUEST_SWEEP_KIND,
    // housekeeping, not a provider call; not pool a, so a run sees the request items that pool already dropped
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
    handler: async (ctx) => {
      const d = await ctx.details();
      const refs: string[] = [];
      let ended = 0;
      await ctx.inTenant(async (tx): Promise<void> => {
        if (!(await ctx.stillClaimedIn(tx))) return; // the pool records "fenced"
        const rows = await sql<{ id: string; secret_ref: string | null; work_item_id: string | null }>`
          select r.id, r.secret_ref, r.work_item_id
            from inbound.connection_request r
            left join platform.work_item w on w.id = r.work_item_id
           where r.status = 'pending'
             and (w.id is null or w.state not in ('ready', 'claimed'))
           order by r.id
           limit ${SWEEP_BATCH}
           for update of r skip locked`.execute(tx.db);
        const endedRefs: string[] = [];
        for (const r of rows.rows) {
          if (await endRequest(tx, deps.clock, r.id, failed('provider_failed'))) {
            ended++;
            if (r.secret_ref !== null) endedRefs.push(r.secret_ref);
            if (r.work_item_id !== null) await savesDoneIn(tx, r.work_item_id); // its worker may be saving right now
          }
        }
        // a secret a live connection holds is that connection's (an earlier run got as far as the claim): never
        // removed here, as reconcileConnect does (M4 review L6)
        if (endedRefs.length > 0) {
          const held = await tx.db
            .selectFrom('inbound.whatsapp_connection')
            .select('secret_ref')
            .where('secret_ref', 'in', endedRefs)
            .where('status', '<>', 'removed')
            .execute();
          const keep = new Set(held.map((h) => h.secret_ref));
          for (const ref of endedRefs) if (!keep.has(ref)) refs.push(ref);
        }
        const left = await tx.db
          .selectFrom('inbound.connection_request')
          .select('id')
          .where('status', '=', 'pending')
          .limit(1)
          .executeTakeFirst();
        if (left) await scheduleRequestSweep(tx, deps.registry, deps.clock, d.correlationId);
        await ctx.completeIn(tx);
      });
      // after the commit: a rolled-back sweep never removes a secret a request still holds
      for (const ref of refs) await dropSecret(deps, ref, ctx.item.tenantId);
      if (ended > 0)
        deps.logger
          .with({ tenantId: ctx.item.tenantId, correlationId: d.correlationId })
          .info('messaging.connection_request_swept', {
            ref_type: 'connection_request',
            count: ended,
            reason_code: 'item_not_runnable',
          });
      return { status: 'done' };
    },
  };
}

/** The tenant's one waiting sweep (coalesced), an interval from now. */
async function scheduleRequestSweep(
  tx: TenantTx,
  registry: WorkRegistry,
  clock: Clock,
  correlationId: string,
): Promise<void> {
  if (!registry.all().some((k) => k.name === CONNECTION_REQUEST_SWEEP_KIND)) return;
  await enqueue(tx, registry, clock, {
    kind: CONNECTION_REQUEST_SWEEP_KIND,
    correlationId,
    dedupeKey: 'connection_request_sweep',
    notBefore: new Date(clock.now().getTime() + REQUEST_SWEEP_INTERVAL_MS),
  });
}

// ---------------------------------------------------------------------------------------------------------------------
// Offboarding (M12-07): the secrets that only a pending request names

/** The tenant's requests that still name a secret. `live`: a connection that is not removed holds the same one. */
export async function requestSecrets(
  tx: TenantTx,
): Promise<{ id: string; secretRef: string; live: boolean }[]> {
  const r = await sql<{ id: string; ref: string; live: boolean }>`
    select r.id, r.secret_ref as ref,
           exists (select 1 from inbound.whatsapp_connection c
                    where c.provider = 'gallabox' and c.status <> 'removed' and c.secret_ref = r.secret_ref) as live
      from inbound.connection_request r
     where r.secret_ref is not null
     order by r.id`.execute(tx.db);
  return r.rows.map((x) => ({ id: x.id, secretRef: x.ref, live: x.live }));
}

/** Ends such a request once its secret is gone, so the row says so: failed, no secret named. */
export const endRequestWithoutSecret = (tx: TenantTx, clock: Clock, id: string): Promise<boolean> =>
  endRequest(tx, clock, id, failed('provider_failed'));

// ---------------------------------------------------------------------------------------------------------------------
// The move of a clinic (M12-02e): an operator's connect of the target tenant, without a route, a work item or a person

/** An operator's connect request; its key names the source's connection, so a stopped command finds it again. */
export interface MoveRequest {
  id: string;
  /** the connection of the source tenant this one replaces */
  sourceId: string;
  /** null once the request ended */
  secretRef: string | null;
  /** the live connection made from it, if any */
  connectionId: string | null;
}
export const MOVE_REQUEST_KEY = /^move:([0-9a-f-]{36}):/;

/** The pending `move:` requests of this tenant, and the done ones whose connection is still live. */
export async function moveRequestsIn(tx: TenantTx): Promise<MoveRequest[]> {
  const rows = await tx.db
    .selectFrom('inbound.connection_request as r')
    .leftJoin('inbound.whatsapp_connection as c', (j) =>
      j.onRef('c.id', '=', 'r.connection_id').on('c.status', '<>', 'removed'),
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

/**
 * Writes the pending request that names a secret about to be stored, and arms the sweep that ends it should nobody finish it.
 * The caller commits this before it stores the secret, so no secret is ever left without a row that names it.
 */
export async function openMoveRequest(
  tx: TenantTx,
  registry: WorkRegistry,
  clock: Clock,
  i: { sourceId: string; secretRef: string; accountId: string; channelId: string; correlationId: string },
): Promise<string> {
  const now = clock.now();
  const r = await tx.db
    .insertInto('inbound.connection_request')
    .values({
      kind: 'connect',
      idempotency_key: `move:${i.sourceId}:${uuidv7()}`,
      secret_ref: i.secretRef,
      provider_account_id: i.accountId,
      provider_channel_id: i.channelId,
      created_at: now,
      updated_at: now,
    })
    .returning('id')
    .executeTakeFirstOrThrow();
  await scheduleRequestSweep(tx, registry, clock, i.correlationId);
  return r.id;
}

/** How long one run of the operator command has a request for itself; a run that stopped holds it no longer than this. */
export const MOVE_REQUEST_LEASE_MS = 2 * 60_000;
/**
 * Takes a pending request for one run of the operator command. False: another run has it now. Without this, a second run would
 * fail to claim the same number or Page, and delete the secret the first run's connection lives on.
 */
export async function takeMoveRequest(tx: TenantTx, clock: Clock, id: string): Promise<boolean> {
  const now = clock.now();
  const r = await tx.db
    .updateTable('inbound.connection_request')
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

/** The request led to this connection, which now owns the secret. */
export const endMoveRequestDone = (tx: TenantTx, clock: Clock, id: string, connectionId: string) =>
  endRequest(tx, clock, id, { status: 'done', connectionId });

/** Register the request kind and its sweep (the composition root: the API enqueues them, the worker runs them). */
export function registerConnectionRequestKind(registry: WorkRegistry, deps: ConnectionRequestDeps): void {
  registry.register(outsideKind(connectionRequestKind(deps))); // M12-19: never in a sandbox
  registry.register(connectionRequestSweepKind(deps));
}

/** Throws when the request kind or its sweep is not registered (the API and the worker both check at start). */
export function assertConnectionRequestKindRegistered(registry: WorkRegistry): void {
  const names = new Set(registry.all().map((k) => k.name));
  const missing = [CONNECTION_REQUEST_KIND, CONNECTION_REQUEST_SWEEP_KIND].filter((n) => !names.has(n));
  if (missing.length > 0) throw new Error(`messaging work kinds not registered: ${missing.join(', ')}`);
}
