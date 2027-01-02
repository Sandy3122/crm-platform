// Inbound pipeline (PADR-045, PADR-048): routing, inbox, WhatsApp, hosted forms.
import { createHmac, timingSafeEqual } from 'node:crypto';
import type { Clock } from '../clock/index.ts';
import type { Insertable, RouterTx, Selectable, TenantTx, Tx } from '../db/index.ts';
import { sql } from '../db/index.ts';
import type {
  InboundRouteTable,
  ParkedNotificationTable,
  WhatsAppConsentTable,
  WhatsAppTemplateTable,
} from '../db/schema.ts';
import { shapeFromParams, type TemplateShape } from '../messaging/template-shape.ts';

// ---------------------------------------------------------------------------
// Signature verification (criterion a)
// ---------------------------------------------------------------------------

export function verifySignature(secret: string, payload: string | Buffer, receivedHex: string): boolean {
  const expected = createHmac('sha256', secret).update(payload).digest('hex');
  if (!/^[0-9a-fA-F]{64}$/.test(receivedHex)) return false;
  return timingSafeEqual(Buffer.from(expected, 'hex'), Buffer.from(receivedHex, 'hex'));
}

// ---------------------------------------------------------------------------
// Route resolution (criterion b, c)
// ---------------------------------------------------------------------------

export interface ResolvedRoute {
  routeId: string;
  tenantId: string;
  system: string;
}

export async function resolveRoute(
  tx: RouterTx,
  system: InboundRouteTable['system'],
  externalId: string,
): Promise<ResolvedRoute | null> {
  const row = await tx.db
    .selectFrom('inbound.route')
    .select(['id', 'tenant_id', 'system'])
    .where('system', '=', system)
    .where('external_id', '=', externalId)
    .where('status', '=', 'active')
    .executeTakeFirst();
  return row ? { routeId: row.id, tenantId: row.tenant_id, system: row.system } : null;
}

/**
 * M15-S5: the active ownership claims (`gallabox_channel` routes) of these Gallabox channel ids, as channel id -> the
 * claiming tenant. THE one query for "who holds channel X" (review L-5). In a tenant transaction RLS shows only that
 * tenant's own claims; through the router (`withRouter`) it shows every tenant's, for the platform's own checks only.
 */
export async function activeChannelClaims(
  tx: { readonly db: Tx },
  channelIds: readonly string[],
): Promise<Map<string, { routeId: string; tenantId: string }>> {
  const ids = channelIds.filter((c) => c.length > 0);
  if (ids.length === 0) return new Map();
  const rows = await tx.db
    .selectFrom('inbound.route')
    .select(['id', 'tenant_id', 'external_id'])
    .where('system', '=', 'gallabox_channel')
    .where('status', '=', 'active')
    .where('external_id', 'in', ids)
    .execute();
  return new Map(rows.map((r) => [r.external_id, { routeId: r.id, tenantId: r.tenant_id }]));
}

/** The active claim of one channel id (activeChannelClaims), or undefined. */
export async function activeChannelClaim(
  tx: { readonly db: Tx },
  channelId: string,
): Promise<{ routeId: string; tenantId: string } | undefined> {
  return (await activeChannelClaims(tx, [channelId])).get(channelId);
}

/** The other tenants that have, or ever had, this Page or number: ids only, for the platform's own checks, never shown. */
export async function otherHolders(
  tx: RouterTx,
  system: InboundRouteTable['system'],
  externalId: string,
  tenantId: string,
): Promise<string[]> {
  const rows = await tx.db
    .selectFrom('inbound.route')
    .select('tenant_id')
    .distinct()
    .where('system', '=', system)
    .where('external_id', '=', externalId)
    .where('tenant_id', '<>', tenantId)
    .execute();
  return rows.map((r) => r.tenant_id);
}

export async function parkNotification(
  tx: RouterTx,
  data: Insertable<ParkedNotificationTable>,
): Promise<string> {
  // A vendor retry of the same event parks nothing new.
  const inserted = await tx.db
    .insertInto('inbound.parked_notification')
    .values(data)
    .onConflict((oc) => oc.columns(['system', 'vendor_event_id']).doNothing())
    .returning('id')
    .executeTakeFirst();
  if (inserted) return inserted.id;
  const existing = await tx.db
    .selectFrom('inbound.parked_notification')
    .select('id')
    .where('system', '=', data.system)
    .where('vendor_event_id', '=', data.vendor_event_id)
    .executeTakeFirstOrThrow();
  return existing.id;
}

// ---------------------------------------------------------------------------
// Route management (criterion c — global uniqueness)
// ---------------------------------------------------------------------------

/**
 * Writes a route. Call it only from the vendor sign-in callback, after the vendor has proved the admin controls
 * the Page or number (PADR-045): the database lets the app create a route but never change what it points at.
 * A duplicate-key error means another tenant holds it; answer with the neutral message, never the error text.
 */
export async function connectRoute(
  tx: TenantTx,
  system: InboundRouteTable['system'],
  externalId: string,
): Promise<string> {
  const row = await tx.db
    .insertInto('inbound.route')
    .values({ system, external_id: externalId })
    .returning('id')
    .executeTakeFirstOrThrow();
  return row.id;
}

export async function disconnectRoute(tx: TenantTx, routeId: string, clock: Clock): Promise<void> {
  await tx.db
    .updateTable('inbound.route')
    .set({ status: 'disconnected', disconnected_at: clock.now() })
    .where('id', '=', routeId)
    .where('status', '=', 'active') // a second call (retried callback) changes nothing
    .execute();
}

// ---------------------------------------------------------------------------
// Inbox storage with dedup (criterion d)
// ---------------------------------------------------------------------------

export interface InboxEntry {
  /** Exactly one of routeId, hostedFormId and leadSourceId (M16-05: an incoming webhook, system `lead_webhook`). */
  routeId?: string;
  hostedFormId?: string;
  leadSourceId?: string;
  /** M16-05: the keyed hash of a webhook delivery's body (the duplicate rule within 24 hours); cleared by the purge */
  bodyHash?: Buffer;
  system: 'meta_leadgen' | 'whatsapp' | 'gallabox' | 'hosted_form' | 'lead_webhook';
  vendorEventId: string;
  eventType: string;
  payload?: unknown;
  source?: 'webhook' | 'sweep' | 'hosted_form';
  /** when it arrived, by the platform clock (the 30-day clearing counts from it); absent = the database's time */
  receivedAt?: Date;
}

export async function storeInboxEntry(
  tx: TenantTx,
  entry: InboxEntry,
): Promise<{ id: string; duplicate: boolean }> {
  const result = await tx.db
    .insertInto('inbound.inbox')
    .values({
      route_id: entry.routeId ?? null,
      hosted_form_id: entry.hostedFormId ?? null,
      ...(entry.leadSourceId ? { lead_source_id: entry.leadSourceId } : {}),
      ...(entry.bodyHash ? { body_hash: entry.bodyHash } : {}),
      system: entry.system,
      vendor_event_id: entry.vendorEventId,
      event_type: entry.eventType,
      payload: entry.payload ? JSON.stringify(entry.payload) : '{}',
      source: entry.source ?? 'webhook',
      ...(entry.receivedAt ? { received_at: entry.receivedAt } : {}),
    })
    .onConflict((oc) => oc.columns(['tenant_id', 'system', 'vendor_event_id']).doNothing())
    .returning('id')
    .executeTakeFirst();
  if (result) return { id: result.id, duplicate: false };
  const existing = await tx.db
    .selectFrom('inbound.inbox')
    .select('id')
    .where('system', '=', entry.system)
    .where('vendor_event_id', '=', entry.vendorEventId)
    .executeTakeFirstOrThrow();
  return { id: existing.id, duplicate: true };
}

// ---------------------------------------------------------------------------
// Sweep: recover lost webhooks (criterion e)
// ---------------------------------------------------------------------------

export async function sweepParkedNotifications(
  tx: RouterTx,
): Promise<Array<{ id: string; system: string; externalId: string; vendorEventId: string }>> {
  const rows = await tx.db
    .selectFrom('inbound.parked_notification')
    .select(['id', 'system', 'external_id', 'vendor_event_id'])
    .where('resolved', '=', false)
    .execute();
  return rows.map((r) => ({
    id: r.id,
    system: r.system,
    externalId: r.external_id,
    vendorEventId: r.vendor_event_id,
  }));
}

export async function markParkedResolved(tx: RouterTx, id: string, clock: Clock): Promise<void> {
  await tx.db
    .updateTable('inbound.parked_notification')
    .set({ resolved: true, resolved_at: clock.now() })
    .where('id', '=', id)
    .execute();
}

// ---------------------------------------------------------------------------
// Paused tenant — inbox still stores (criterion f): storing needs no tenant-state check. Processing is the
// work kind in ./process.ts, which is held while the tenant is suspended or in maintenance.
// ---------------------------------------------------------------------------

// ---------------------------------------------------------------------------
// Hosted forms (criterion g)
// ---------------------------------------------------------------------------

export interface HostedFormConfig {
  allowedOrigins: string[];
  rateLimitPerMinute: number;
  rateLimitPerSourcePerMinute: number;
}

export async function getHostedForm(
  tx: TenantTx,
  formKey: string,
): Promise<(HostedFormConfig & { id: string }) | null> {
  const row = await tx.db
    .selectFrom('inbound.hosted_form')
    .select(['id', 'allowed_origins', 'rate_limit_per_minute', 'rate_limit_per_source_per_minute'])
    .where('form_key', '=', formKey)
    .where('status', '=', 'active')
    .executeTakeFirst();
  if (!row) return null;
  return {
    id: row.id,
    allowedOrigins: row.allowed_origins,
    rateLimitPerMinute: row.rate_limit_per_minute,
    rateLimitPerSourcePerMinute: row.rate_limit_per_source_per_minute,
  };
}

export function validateHostedFormOrigin(config: HostedFormConfig, origin: string): boolean {
  // No allowed origin means no website may post (the database also refuses a form without one).
  return config.allowedOrigins.includes(origin);
}

// ---------------------------------------------------------------------------
// WhatsApp template effective category (criterion h, i)
// ---------------------------------------------------------------------------

export async function getTemplate(
  tx: TenantTx,
  connectionId: string,
  templateName: string,
  language: string,
): Promise<{ id: string; effectiveCategory: string; platformCategory: string; metaStatus: string } | null> {
  const row = await tx.db
    .selectFrom('inbound.whatsapp_template')
    .select(['id', 'effective_category', 'platform_category', 'meta_status'])
    .where('connection_id', '=', connectionId)
    .where('template_name', '=', templateName)
    .where('language', '=', language)
    .executeTakeFirst();
  if (!row) return null;
  return {
    id: row.id,
    effectiveCategory: row.effective_category,
    platformCategory: row.platform_category,
    metaStatus: row.meta_status,
  };
}

/**
 * A template that Meta paused, disabled or re-categorized blocks only its own sends (PADR-048). Re-categorized
 * means Meta's category made the effective category stricter than the one the platform intended (a reminder
 * template Meta now calls MARKETING): that send is held, never relabelled to get it through.
 */
export function canSendTemplate(template: {
  effectiveCategory: string;
  metaStatus: string;
  platformCategory: string;
}): {
  allowed: boolean;
  reason?: string;
} {
  if (template.metaStatus !== 'APPROVED') {
    return { allowed: false, reason: `template status is ${template.metaStatus}` };
  }
  if (template.platformCategory === 'transactional' && template.effectiveCategory === 'marketing') {
    return { allowed: false, reason: 'template re-categorized to marketing by Meta' };
  }
  return { allowed: true };
}

/**
 * Records the category Meta reports for a template (from the template sync or a Meta notification). The
 * effective category is recomputed by the database. `becameStricter` tells the caller to hold the affected
 * sends; creating the staff tasks and the one admin alert needs the task model (not built yet, see PROOFS.md A10).
 */
export async function applyMetaCategory(
  tx: TenantTx,
  templateId: string,
  metaCategory: Selectable<WhatsAppTemplateTable>['meta_category'],
  clock: Clock,
): Promise<{ changed: boolean; becameStricter: boolean }> {
  const before = await tx.db
    .selectFrom('inbound.whatsapp_template')
    .select(['meta_category', 'effective_category'])
    .where('id', '=', templateId)
    .forUpdate() // two notifications at once must not both (or neither) report the change
    .executeTakeFirst();
  // "record not found" is an error, not "nothing to do" (PADR-019)
  if (!before) throw new Error('template not found');
  if (before.meta_category === metaCategory) return { changed: false, becameStricter: false };
  const after = await tx.db
    .updateTable('inbound.whatsapp_template')
    .set({ meta_category: metaCategory, updated_at: clock.now() })
    .where('id', '=', templateId)
    .returning('effective_category')
    .executeTakeFirstOrThrow();
  return {
    changed: true,
    becameStricter: before.effective_category === 'transactional' && after.effective_category === 'marketing',
  };
}

// ---------------------------------------------------------------------------
// WhatsApp consent (criterion i, k)
// ---------------------------------------------------------------------------

export async function checkConsent(
  tx: TenantTx,
  connectionId: string,
  contactWaId: string,
  category: 'transactional' | 'marketing',
): Promise<boolean> {
  const row = await tx.db
    .selectFrom('inbound.whatsapp_consent')
    .select(['granted'])
    .where('connection_id', '=', connectionId)
    .where('contact_wa_id', '=', contactWaId)
    .where('category', '=', category)
    .orderBy('recorded_at', 'desc')
    .orderBy('id', 'desc')
    .executeTakeFirst();
  if (!(row?.granted ?? false)) return false;
  // An opt-out stops marketing at once, even if no revocation row was written (criterion k).
  if (category === 'marketing' && (await saidStop(tx, connectionId, contactWaId))) return false;
  return true;
}

export async function recordConsent(
  tx: TenantTx,
  data: Omit<Insertable<WhatsAppConsentTable>, 'tenant_id' | 'id' | 'recorded_at'>,
): Promise<string> {
  const row = await tx.db
    .insertInto('inbound.whatsapp_consent')
    .values(data)
    .returning('id')
    .executeTakeFirstOrThrow();
  return row.id;
}

// ---------------------------------------------------------------------------
// WhatsApp conversation window (criterion j, k, l)
// ---------------------------------------------------------------------------

export async function upsertConversation(
  tx: TenantTx,
  connectionId: string,
  contactWaId: string,
  clock: Clock,
  referral?: unknown,
  opts: { senderKind?: 'phone' | 'provider_user'; at?: Date } = {},
): Promise<{
  id: string;
  windowExpiresAt: Date;
  isNew: boolean;
  conversationId: string | null;
  senderKind: 'phone' | 'provider_user';
}> {
  const now = clock.now();
  // The window runs from the patient's last message, as Meta counts it (PADR-035, 048), not from when we got to
  // processing it: a message held in a maintenance pause must not open a window that is already closed at the provider.
  // A time in the future is not believed, and a later message is never moved backwards by an earlier one.
  const sent = opts.at !== undefined && opts.at.getTime() < now.getTime() ? opts.at : now;
  const windowEnd = new Date(sent.getTime() + 24 * 60 * 60 * 1000);

  // One statement: two webhooks at once cannot collide (a unique-key error would carry the phone number).
  // The first touch is written once, with the sender's first message; a later message never changes it.
  const row = await tx.db
    .insertInto('inbound.whatsapp_conversation')
    .values({
      connection_id: connectionId,
      contact_wa_id: contactWaId,
      sender_kind: opts.senderKind ?? 'phone',
      last_inbound_at: sent,
      window_expires_at: windowEnd,
      created_at: now,
      updated_at: now,
      first_touch_referral: referral ? JSON.stringify(referral) : null,
      // M16-06a: the click id of the referral ages from when the message was sent, not from when it was processed
      first_touch_at: referral ? sent : null,
    })
    .onConflict((oc) =>
      oc.columns(['tenant_id', 'connection_id', 'contact_wa_id']).doUpdateSet({
        last_inbound_at: sql`greatest(${sql.ref('inbound.whatsapp_conversation.last_inbound_at')}, ${sent})`,
        window_expires_at: sql`greatest(${sql.ref('inbound.whatsapp_conversation.window_expires_at')}, ${windowEnd})`,
        updated_at: now,
      }),
    )
    .returning([
      'id',
      'window_expires_at',
      'conversation_id',
      'sender_kind',
      sql<boolean>`(xmax = 0)`.as('inserted'),
    ])
    .executeTakeFirstOrThrow();
  return {
    id: row.id,
    windowExpiresAt: row.window_expires_at,
    isNew: row.inserted,
    conversationId: row.conversation_id,
    senderKind: row.sender_kind,
  };
}

/** Links the platform row to its staff thread (set once; a later call with another id changes nothing). */
export async function linkConversation(
  tx: TenantTx,
  rowId: string,
  conversationId: string,
  opts: { replace?: boolean } = {},
): Promise<void> {
  // set once; `replace` is only for a link whose staff thread has gone (an erased or merged Contact), see the processor
  let q = tx.db
    .updateTable('inbound.whatsapp_conversation')
    .set({ conversation_id: conversationId })
    .where('id', '=', rowId);
  if (!opts.replace) q = q.where('conversation_id', 'is', null);
  await q.execute();
}

export function isWindowOpen(windowExpiresAt: Date, clock: Clock): boolean {
  return clock.now().getTime() < windowExpiresAt.getTime();
}

export async function optOut(
  tx: TenantTx,
  connectionId: string,
  contactWaId: string,
  clock: Clock,
): Promise<void> {
  const now = clock.now();
  await tx.db
    .updateTable('inbound.whatsapp_conversation')
    .set({ opted_out: true, opted_out_at: now, updated_at: now })
    .where('connection_id', '=', connectionId)
    .where('contact_wa_id', '=', contactWaId)
    .execute();
}

/** The threads of a sender on this connection, and on the tenant's removed ones: a clinic's old numbers (M12-04). */
const hereOrRemoved = (connectionId: string) =>
  sql<boolean>`connection_id in (
    select c.id from inbound.whatsapp_connection c where c.id = ${connectionId} or c.status = 'removed')`;

/**
 * Did this sender say STOP to the clinic: on this connection, or on one that was removed? A clinic that connects again (the
 * same number or another one, also after a move) gets a new connection, and a STOP must outlive the old one (M12-04).
 */
export async function saidStop(tx: TenantTx, connectionId: string, contactWaId: string): Promise<boolean> {
  const row = await tx.db
    .selectFrom('inbound.whatsapp_conversation')
    .select('id')
    .where(hereOrRemoved(connectionId))
    .where('contact_wa_id', '=', contactWaId)
    .where('opted_out', '=', true)
    .limit(1)
    .executeTakeFirst();
  return row !== undefined;
}

/**
 * Did this sender say STOP to ANY number of this business (M16-08f, the audit)? Every conversation of the business with
 * this sender, on every connection (removed ones too); row level security keeps it inside the business. For an automated
 * message that is not about a booking only (`send.ts`, `stopForAll`), and for the holding reply; marketing and booking
 * messages keep `saidStop`, per connection.
 *
 * The simple form: any conversation of this sender that is opted out stops it. The rows carry when a STOP came
 * (`opted_out_at`) but not when a START came (`clearOptOut` clears the date), so "the newest keyword over all numbers
 * wins" cannot be read from them: a START lifts the STOP only on the number it was sent to, and a sender who said STOP to
 * two numbers must say START to both. Read by the unique index (tenant_id, connection_id, contact_wa_id): PostgreSQL 18
 * skips over the few connection ids of a business (skip scan; EXPLAIN shows contact_wa_id in the index condition).
 */
export async function saidStopAnywhere(tx: TenantTx, contactWaId: string): Promise<boolean> {
  const row = await tx.db
    .selectFrom('inbound.whatsapp_conversation')
    .select('id')
    .where('contact_wa_id', '=', contactWaId)
    .where('opted_out', '=', true)
    .limit(1)
    .executeTakeFirst();
  return row !== undefined;
}

/**
 * An opt-in keyword after an opt-out: the flag follows the newest keyword (the consent records themselves are kept). On the
 * removed connections too, or the old STOP would hold for ever.
 */
export async function clearOptOut(
  tx: TenantTx,
  connectionId: string,
  contactWaId: string,
  clock: Clock,
): Promise<void> {
  await tx.db
    .updateTable('inbound.whatsapp_conversation')
    .set({ opted_out: false, opted_out_at: null, updated_at: clock.now() })
    .where(hereOrRemoved(connectionId))
    .where('contact_wa_id', '=', contactWaId)
    .where('opted_out', '=', true)
    .execute();
}

export async function isOptedOut(tx: TenantTx, connectionId: string, contactWaId: string): Promise<boolean> {
  const row = await tx.db
    .selectFrom('inbound.whatsapp_conversation')
    .select('opted_out')
    .where('connection_id', '=', connectionId)
    .where('contact_wa_id', '=', contactWaId)
    .executeTakeFirst();
  return row?.opted_out ?? false;
}

export async function getConversation(
  tx: TenantTx,
  connectionId: string,
  contactWaId: string,
): Promise<{
  id: string;
  windowExpiresAt: Date;
  optedOut: boolean;
  firstTouchReferral: unknown | null;
} | null> {
  const row = await tx.db
    .selectFrom('inbound.whatsapp_conversation')
    .select(['id', 'window_expires_at', 'opted_out', 'first_touch_referral'])
    .where('connection_id', '=', connectionId)
    .where('contact_wa_id', '=', contactWaId)
    .executeTakeFirst();
  if (!row) return null;
  return {
    id: row.id,
    windowExpiresAt: row.window_expires_at,
    optedOut: row.opted_out,
    firstTouchReferral: row.first_touch_referral,
  };
}

/** The WhatsApp side of a staff thread, for the inbox (M4-08). `contactWaId` is personal: never logged or returned. */
export interface ThreadChannel {
  conversationId: string;
  connectionId: string;
  contactWaId: string;
  senderKind: 'phone' | 'provider_user';
  windowExpiresAt: Date;
  optedOut: boolean;
}

/**
 * The platform rows linked to these staff threads (one query for a page). A thread linked from more than one row (two
 * connections) answers the row whose window ends last.
 */
export async function threadChannelsOf(
  tx: TenantTx,
  conversationIds: readonly string[],
): Promise<Map<string, ThreadChannel>> {
  const out = new Map<string, ThreadChannel>();
  if (conversationIds.length === 0) return out;
  const rows = await tx.db
    .selectFrom('inbound.whatsapp_conversation')
    .select([
      'conversation_id',
      'connection_id',
      'contact_wa_id',
      'sender_kind',
      'window_expires_at',
      'opted_out',
    ])
    .where('conversation_id', 'in', [...conversationIds])
    .orderBy('window_expires_at', 'desc')
    .orderBy('id', 'desc')
    .execute();
  for (const r of rows) {
    if (r.conversation_id === null || out.has(r.conversation_id)) continue;
    out.set(r.conversation_id, {
      conversationId: r.conversation_id,
      connectionId: r.connection_id,
      contactWaId: r.contact_wa_id,
      senderKind: r.sender_kind,
      windowExpiresAt: r.window_expires_at,
      optedOut: r.opted_out,
    });
  }
  // a STOP said on a removed connection holds here too (as `saidStop` decides it for a send)
  const open = [...out.values()].filter((c) => !c.optedOut);
  if (open.length > 0) {
    const r = await sql<{ contact_wa_id: string }>`
      select w.contact_wa_id from inbound.whatsapp_conversation w
        join inbound.whatsapp_connection c on c.id = w.connection_id
       where c.status = 'removed' and w.opted_out and w.contact_wa_id = any(${open.map((c) => c.contactWaId)})`.execute(
      tx.db,
    );
    const stopped = new Set(r.rows.map((x) => x.contact_wa_id));
    for (const c of open) if (stopped.has(c.contactWaId)) c.optedOut = true;
  }
  return out;
}

/**
 * The templates of a connection that may be sent now (approved, not made stricter by Meta), by name and language, each
 * with its body and named variables once the template sync has read them (M15-TPL-SEND; absent before).
 */
export async function sendableTemplates(
  tx: TenantTx,
  connectionId: string,
): Promise<
  { name: string; language: string; category: string; metaCategory: string; shape?: TemplateShape }[]
> {
  const rows = await tx.db
    .selectFrom('inbound.whatsapp_template')
    .select([
      'template_name',
      'language',
      'effective_category',
      'platform_category',
      'meta_status',
      'meta_category',
      'params',
    ])
    .where('connection_id', '=', connectionId)
    .orderBy('template_name')
    .orderBy('language')
    .execute();
  return rows
    .filter(
      (r) =>
        canSendTemplate({
          effectiveCategory: r.effective_category,
          metaStatus: r.meta_status,
          platformCategory: r.platform_category,
        }).allowed,
    )
    .map((r) => {
      const shape = shapeFromParams(r.params);
      return {
        name: r.template_name,
        language: r.language,
        category: r.effective_category,
        metaCategory: r.meta_category,
        ...(shape ? { shape } : {}),
      };
    });
}

/**
 * M15-TPL-SEND: the body and named variables of ONE template that may be sent now on the connection; undefined when it
 * is unknown, not sendable (the send path then refuses it with its own code) or not read by the sync yet.
 */
export async function sendableTemplateShape(
  tx: TenantTx,
  connectionId: string,
  templateName: string,
  language: string,
): Promise<TemplateShape | undefined> {
  const r = await tx.db
    .selectFrom('inbound.whatsapp_template')
    .select(['effective_category', 'platform_category', 'meta_status', 'params'])
    .where('connection_id', '=', connectionId)
    .where('template_name', '=', templateName)
    .where('language', '=', language)
    .executeTakeFirst();
  if (!r) return undefined;
  const allowed = canSendTemplate({
    effectiveCategory: r.effective_category,
    metaStatus: r.meta_status,
    platformCategory: r.platform_category,
  }).allowed;
  return allowed ? shapeFromParams(r.params) : undefined;
}

// ---------------------------------------------------------------------------
// WhatsApp connection management
// ---------------------------------------------------------------------------

export async function createWhatsAppConnection(
  tx: TenantTx,
  data: { routeId: string; phoneNumberId: string; displayPhone: string; wabaId: string },
): Promise<string> {
  const row = await tx.db
    .insertInto('inbound.whatsapp_connection')
    .values({
      route_id: data.routeId,
      phone_number_id: data.phoneNumberId,
      display_phone: data.displayPhone,
      waba_id: data.wabaId,
    })
    .returning('id')
    .executeTakeFirstOrThrow();
  return row.id;
}

export async function registerTemplate(
  tx: TenantTx,
  data: Omit<
    Insertable<WhatsAppTemplateTable>,
    'tenant_id' | 'id' | 'effective_category' | 'created_at' | 'updated_at'
  >,
  clock: Clock,
): Promise<string> {
  const now = clock.now();
  const row = await tx.db
    .insertInto('inbound.whatsapp_template')
    .values({ ...data, created_at: now, updated_at: now })
    .returning('id')
    .executeTakeFirstOrThrow();
  return row.id;
}

/**
 * M15-TPL (owner, 2027-01-01: "whatever templates got approved we should be able to use it"): the platform category a
 * template takes from WhatsApp's own category when nobody chose one. UTILITY and AUTHENTICATION are transactional;
 * MARKETING, and anything else, is marketing (the stricter). The effective category stays the stricter of the two.
 */
export const platformCategoryFor = (metaCategory: string): 'transactional' | 'marketing' =>
  metaCategory === 'UTILITY' || metaCategory === 'AUTHENTICATION' ? 'transactional' : 'marketing';

/**
 * The one write of a template's platform category; the awaiting flag is cleared in the same update. The template sync
 * settles only a template that still awaits one (`onlyAwaiting`, the default), so it never overwrites a staff choice.
 * Staff may change it on any template at any time (M15-TPL-E, owner 2027-01-01; the database trigger keeps only the
 * rule that the flag never goes back to true). The effective category stays the database's stricter of this and
 * Meta's, so a template Meta calls MARKETING is never sent as transactional. False when no row was written (with
 * `onlyAwaiting`: another writer settled it first).
 */
export async function settleTemplateCategory(
  tx: TenantTx,
  templateId: string,
  category: 'transactional' | 'marketing',
  clock: Clock,
  { onlyAwaiting = true }: { onlyAwaiting?: boolean } = {},
): Promise<boolean> {
  let q = tx.db
    .updateTable('inbound.whatsapp_template')
    .set({ platform_category: category, awaiting_platform_category: false, updated_at: clock.now() })
    .where('id', '=', templateId);
  if (onlyAwaiting) q = q.where('awaiting_platform_category', '=', true);
  const r = await q.executeTakeFirst();
  return r.numUpdatedRows > 0n;
}

export async function updateTemplateStatus(
  tx: TenantTx,
  templateId: string,
  metaStatus: Selectable<WhatsAppTemplateTable>['meta_status'],
  clock: Clock,
): Promise<void> {
  await tx.db
    .updateTable('inbound.whatsapp_template')
    .set({ meta_status: metaStatus, updated_at: clock.now() })
    .where('id', '=', templateId)
    .execute();
}

// ---------------------------------------------------------------------------
// Hosted form management
// ---------------------------------------------------------------------------

export async function createHostedForm(
  tx: TenantTx,
  data: {
    formKey: string;
    allowedOrigins: string[];
    rateLimitPerMinute?: number;
    rateLimitPerSourcePerMinute?: number;
  },
): Promise<string> {
  const row = await tx.db
    .insertInto('inbound.hosted_form')
    .values({
      form_key: data.formKey,
      allowed_origins: data.allowedOrigins,
      rate_limit_per_minute: data.rateLimitPerMinute ?? 60,
      rate_limit_per_source_per_minute: data.rateLimitPerSourcePerMinute ?? 10,
    })
    .returning('id')
    .executeTakeFirstOrThrow();
  return row.id;
}
