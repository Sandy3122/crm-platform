// Online payments with Razorpay and Stripe (PADR-097 amendment 1, 05f §51; M17-12 payment links, M17-13 automatic renewal):
// the functions the ops routes (/ops/v1, M17-04's policy and activity log around them) and the provider callbacks call.
//
//  * Off until an owner switches a provider on (point 2): no link and no subscription is asked for while it is off; the
//    manual adapter (admin.ts) is untouched either way.
//  * Which provider (point 4): the owner's choice for the business, else by the bundle's currency: INR -> razorpay, else stripe.
//  * Every provider call goes through the work queue (point 1, online-work.ts): asking for a link writes OUR row first, then a
//    work item makes it at the provider. A callback finds the business from that row by the provider's id, never from the
//    payload (point 7); the amount and currency are checked against the row.
//  * Each accepted callback is stored once per provider and event id, and its work item records the payment through the same
//    functions the manual adapter uses (recordBundlePayment, recordBundle): one invoice number sequence, add-only.
//  * Anything that is not a clean payment (a failed charge, a wrong amount, a payment twice) goes on the decision-due list
//    (platform.payment_attention); nothing here ever changes a business's state (point 8, PADR-031).
// No card data: provider ids, amounts, currencies, states and times only.
import type { Clock } from '../clock/index.ts';
import { type Database, sql, type TenantTx } from '../db/index.ts';
import type { PaymentAttentionReason, PaymentEventKind } from '../db/schema.ts';
import { isUuid, uuidv7 } from '../ids.ts';
import type { SecretStore } from '../secrets/index.ts';
import { tenantStateOf } from '../tenancy/index.ts';
import { enqueue, type WorkRegistry } from '../work/index.ts';
import { BUNDLE_TERMS } from './admin.ts';
import { isPaymentProvider, type PaymentProviderName, type ProviderEvent } from './provider-http.ts';
import { providerKeysStored } from './provider-keys.ts';

export const PROVIDER_CALL_KIND = 'billing.provider_call';
export const PROVIDER_EVENT_KIND = 'billing.provider_event';
export const PAYMENT_FAILED_MAIL_KIND = 'billing.payment_failed_mail';

/** the states in which a business can be billed (as admin.ts); a business leaving or gone answers unknown_business */
const BILLABLE_STATES = ['provisioning', 'active', 'suspended'];

export type OnlinePaymentRefusal =
  | 'unknown_business'
  | 'unknown_bundle'
  | 'already_paid'
  | 'already_replaced'
  | 'nothing_to_pay'
  | 'provider_off'
  | 'keys_missing'
  | 'link_open'
  | 'renewal_on'
  | 'renewal_off'
  | 'bad_term'
  | 'bad_amount'
  | 'bad_currency'
  | 'bad_provider'
  | 'unknown_attention';

export class OnlinePaymentRefused extends Error {
  readonly code: OnlinePaymentRefusal;
  constructor(code: OnlinePaymentRefusal) {
    super(`online payment refused: ${code}`);
    this.name = 'OnlinePaymentRefused';
    this.code = code;
  }
}

const CODE = /^[a-z][a-z0-9_]{0,63}$/;
const operatorOf = (id: string | null | undefined): string | null => (id && isUuid(id) ? id : null);

async function requireBillable(db: Database, tenantId: string): Promise<void> {
  if (!isUuid(tenantId)) throw new OnlinePaymentRefused('unknown_business');
  const state = await tenantStateOf(db, tenantId);
  if (state === null || !BILLABLE_STATES.includes(state)) throw new OnlinePaymentRefused('unknown_business');
}

// ---------------------------------------------------------------------------------------------------------------------------
// Platform settings: the switch per provider (owner, step-up and reason are the ops route's), never a key in the answer.

export interface ProviderSetting {
  provider: PaymentProviderName;
  enabled: boolean;
  mode: 'test' | 'live';
  /** both references are set; whether the values are really there is `providerKeysStored` */
  keysEntered: boolean;
  changedAt: string | null;
}

export async function providerSettings(db: Database): Promise<ProviderSetting[]> {
  const rows = await db.withPlatform((tx) =>
    tx.db
      .selectFrom('platform.payment_provider_setting')
      .select(['provider', 'enabled', 'mode', 'api_key_ref', 'hook_key_ref', 'changed_at'])
      .execute(),
  );
  return (['razorpay', 'stripe'] as const).map((provider) => {
    const r = rows.find((x) => x.provider === provider);
    return {
      provider,
      enabled: r?.enabled === true,
      mode: r?.mode ?? 'test',
      keysEntered: !!(r?.api_key_ref && r.hook_key_ref),
      changedAt: r ? r.changed_at.toISOString() : null,
    };
  });
}

/** Switches a provider on or off. On needs both keys in the store (`keys_missing`); off always works. */
export async function setProviderEnabled(
  db: Database,
  secrets: SecretStore,
  clock: Clock,
  input: { provider: PaymentProviderName; enabled: boolean; operatorId?: string | null | undefined },
): Promise<{ changed: boolean }> {
  if (!isPaymentProvider(input.provider)) throw new OnlinePaymentRefused('bad_provider');
  if (input.enabled && !(await providerKeysStored(db, secrets, input.provider)))
    throw new OnlinePaymentRefused('keys_missing');
  return db.withPlatform(async (tx) => {
    const r = await tx.db
      .updateTable('platform.payment_provider_setting')
      .set({ enabled: input.enabled, changed_at: clock.now(), changed_by: operatorOf(input.operatorId) })
      .where('provider', '=', input.provider)
      .where('enabled', '<>', input.enabled)
      .executeTakeFirst();
    // no row yet = never had keys = off already
    return { changed: Number(r.numUpdatedRows) > 0 };
  });
}

async function providerOn(tx: TenantTx, provider: PaymentProviderName): Promise<boolean> {
  const r = await tx.db
    .selectFrom('platform.payment_provider_setting')
    .select('enabled')
    .where('provider', '=', provider)
    .executeTakeFirst();
  return r?.enabled === true;
}

// ---------------------------------------------------------------------------------------------------------------------------
// Which provider for which business (point 4)

export const defaultProviderFor = (currency: string): PaymentProviderName =>
  currency === 'INR' ? 'razorpay' : 'stripe';

/** The owner's choice for one business (a reason and the log entry are the ops route's). */
export async function setBusinessProvider(
  db: Database,
  clock: Clock,
  input: { tenantId: string; provider: PaymentProviderName; operatorId?: string | null | undefined },
): Promise<void> {
  if (!isPaymentProvider(input.provider)) throw new OnlinePaymentRefused('bad_provider');
  await requireBillable(db, input.tenantId);
  const now = clock.now();
  const by = operatorOf(input.operatorId);
  await db.withPlatform((tx) =>
    tx.db
      .insertInto('platform.business_payment_provider')
      .values({ business_id: input.tenantId, provider: input.provider, changed_at: now, changed_by: by })
      .onConflict((oc) =>
        oc.column('business_id').doUpdateSet({ provider: input.provider, changed_at: now, changed_by: by }),
      )
      .execute(),
  );
}

/** The provider for this business and currency: the owner's choice, else INR -> razorpay, else stripe. */
export async function providerForBusiness(
  db: Database,
  tenantId: string,
  currency: string,
): Promise<{ provider: PaymentProviderName; chosen: boolean }> {
  const row = isUuid(tenantId)
    ? await db.withPlatform((tx) =>
        tx.db
          .selectFrom('platform.business_payment_provider')
          .select('provider')
          .where('business_id', '=', tenantId)
          .executeTakeFirst(),
      )
    : undefined;
  return row
    ? { provider: row.provider, chosen: true }
    : { provider: defaultProviderFor(currency), chosen: false };
}

// ---------------------------------------------------------------------------------------------------------------------------
// Payment links (M17-12)

export interface PaymentLinkView {
  id: string;
  bundleId: string;
  provider: PaymentProviderName;
  state: 'requested' | 'open' | 'paid' | 'mismatch' | 'failed' | 'cancelled';
  url: string | null;
  amountMinor: number;
  currency: string;
  failureCode: string | null;
  createdAt: string;
  paidAt: string | null;
}

/**
 * Asks for a hosted payment link for a bundle recorded unpaid (the amount and currency of its invoice). Writes OUR row and
 * the work item that makes the link at the provider, in one transaction; the answer is `requested` and the link appears on
 * the row when the provider answered. Refused: business or bundle unknown (another business's bundle too), paid, replaced,
 * zero amount, provider off, a link already being made or open for the bundle.
 */
export async function requestPaymentLink(
  db: Database,
  registry: WorkRegistry,
  clock: Clock,
  input: { tenantId: string; bundleId: string; operatorId?: string | null | undefined },
): Promise<{ linkId: string; provider: PaymentProviderName; state: 'requested' }> {
  const { tenantId, bundleId } = input;
  await requireBillable(db, tenantId);
  if (!isUuid(bundleId)) throw new OnlinePaymentRefused('unknown_bundle');
  // read as the business (row level security): another business's bundle is simply not there
  const bundle = await db.withTenant(tenantId, async (tx) => {
    const r = await sql<{
      payment_state: string;
      replaced: boolean;
      paid: boolean;
      amount_minor: string | null;
      currency: string | null;
    }>`
      select b.payment_state,
             exists (select 1 from platform.tenant_bundle r where r.replaces_id = b.id) as replaced,
             exists (select 1 from platform.tenant_bundle_payment p where p.bundle_id = b.id) as paid,
             i.amount_minor::text as amount_minor, i.currency
        from platform.tenant_bundle b
        left join platform.tenant_invoice i on i.bundle_id = b.id
       where b.id = ${bundleId}`.execute(tx.db);
    return r.rows[0];
  });
  if (!bundle || bundle.payment_state === 'void' || bundle.currency === null)
    throw new OnlinePaymentRefused('unknown_bundle');
  if (bundle.replaced) throw new OnlinePaymentRefused('already_replaced');
  if (bundle.paid || bundle.payment_state === 'recorded_paid') throw new OnlinePaymentRefused('already_paid');
  const amountMinor = Number(bundle.amount_minor);
  if (!Number.isSafeInteger(amountMinor) || amountMinor <= 0)
    throw new OnlinePaymentRefused('nothing_to_pay');
  const currency = bundle.currency;
  const { provider } = await providerForBusiness(db, tenantId, currency);
  const linkId = uuidv7();
  const now = clock.now();
  try {
    await db.withTenant(tenantId, async (tx) => {
      if (!(await providerOn(tx, provider))) throw new OnlinePaymentRefused('provider_off');
      await tx.db
        .insertInto('platform.payment_link')
        .values({
          id: linkId,
          business_id: tenantId,
          bundle_id: bundleId,
          provider,
          amount_minor: amountMinor,
          currency,
          created_at: now,
          created_by: operatorOf(input.operatorId),
          updated_at: now,
        })
        .execute();
      await enqueue(tx, registry, clock, {
        kind: PROVIDER_CALL_KIND,
        correlationId: uuidv7(),
        refType: 'payment_link',
        refId: linkId,
        dedupeKey: `link:${linkId}`,
      });
    });
  } catch (e) {
    if ((e as { code?: unknown }).code === '23505') throw new OnlinePaymentRefused('link_open');
    throw e;
  }
  return { linkId, provider, state: 'requested' };
}

/** The business's payment links, the newest first (ids, states, amounts and the hosted page only). */
export async function paymentLinksOf(db: Database, tenantId: string): Promise<PaymentLinkView[]> {
  if (!isUuid(tenantId)) return [];
  const rows = await db.withPlatform((tx) =>
    tx.db
      .selectFrom('platform.payment_link')
      .selectAll()
      .where('business_id', '=', tenantId)
      .orderBy('created_at', 'desc')
      .orderBy('id', 'desc')
      .execute(),
  );
  return rows.map((r) => ({
    id: r.id,
    bundleId: r.bundle_id,
    provider: r.provider,
    state: r.state,
    url: r.url,
    amountMinor: Number(r.amount_minor),
    currency: r.currency,
    failureCode: r.failure_code,
    createdAt: r.created_at.toISOString(),
    paidAt: r.paid_at ? r.paid_at.toISOString() : null,
  }));
}

// ---------------------------------------------------------------------------------------------------------------------------
// Automatic renewal (M17-13): optional per business, off by default

const LIVE = ['requested', 'awaiting_customer', 'active', 'past_due', 'cancel_requested'] as const;

export interface AutoRenewalView {
  id: string;
  provider: PaymentProviderName;
  state:
    | 'requested'
    | 'awaiting_customer'
    | 'active'
    | 'past_due'
    | 'cancel_requested'
    | 'cancelled'
    | 'failed';
  termMonths: number;
  amountMinor: number;
  currency: string;
  /** the provider's page where the business agrees (until it has) */
  url: string | null;
  failureCode: string | null;
  lastChargedAt: string | null;
  cancelledAt: string | null;
}

/**
 * Switches automatic renewal on for a business: OUR subscription row and the work item that makes the provider's page where
 * the business agrees. Each successful charge then records the next bundle and its invoice. Refused: provider off, renewal
 * already on, a term other than 3, 6 or 12 months, a bad amount or currency.
 */
export async function startAutoRenewal(
  db: Database,
  registry: WorkRegistry,
  clock: Clock,
  input: {
    tenantId: string;
    termMonths: number;
    amountMinor: number;
    currency: string;
    operatorId?: string | null | undefined;
  },
): Promise<{ subscriptionId: string; provider: PaymentProviderName; state: 'requested' }> {
  const { tenantId, termMonths, amountMinor, currency } = input;
  if (!(BUNDLE_TERMS as readonly number[]).includes(termMonths)) throw new OnlinePaymentRefused('bad_term');
  if (!Number.isSafeInteger(amountMinor) || amountMinor <= 0) throw new OnlinePaymentRefused('bad_amount');
  if (typeof currency !== 'string' || !/^[A-Z]{3}$/.test(currency))
    throw new OnlinePaymentRefused('bad_currency');
  await requireBillable(db, tenantId);
  const { provider } = await providerForBusiness(db, tenantId, currency);
  const id = uuidv7();
  const now = clock.now();
  try {
    await db.withTenant(tenantId, async (tx) => {
      if (!(await providerOn(tx, provider))) throw new OnlinePaymentRefused('provider_off');
      await tx.db
        .insertInto('platform.payment_subscription')
        .values({
          id,
          business_id: tenantId,
          provider,
          term_months: termMonths,
          amount_minor: amountMinor,
          currency,
          created_at: now,
          created_by: operatorOf(input.operatorId),
          updated_at: now,
        })
        .execute();
      await enqueue(tx, registry, clock, {
        kind: PROVIDER_CALL_KIND,
        correlationId: uuidv7(),
        refType: 'payment_subscription',
        refId: id,
        dedupeKey: `subscription:${id}`,
      });
    });
  } catch (e) {
    if ((e as { code?: unknown }).code === '23505') throw new OnlinePaymentRefused('renewal_on');
    throw e;
  }
  return { subscriptionId: id, provider, state: 'requested' };
}

/**
 * Switches automatic renewal off (an owner in the panel, or the business, M17-14): the row reads `cancel_requested` at once
 * (a charge reported after this is never recorded as a renewal: it goes on the decision-due list) and a work item cancels the
 * subscription at the provider, so no further charge is made. Works with the provider off too.
 */
export async function stopAutoRenewal(
  db: Database,
  registry: WorkRegistry,
  clock: Clock,
  input: { tenantId: string; operatorId?: string | null | undefined },
): Promise<{ subscriptionId: string; state: 'cancel_requested' }> {
  if (!isUuid(input.tenantId)) throw new OnlinePaymentRefused('renewal_off');
  return db.withTenant(input.tenantId, async (tx) => {
    const live = await tx.db
      .selectFrom('platform.payment_subscription')
      .select(['id', 'state'])
      .where('business_id', '=', input.tenantId)
      .where('state', 'in', LIVE)
      .forUpdate()
      .executeTakeFirst();
    if (!live) throw new OnlinePaymentRefused('renewal_off');
    if (live.state !== 'cancel_requested') {
      await tx.db
        .updateTable('platform.payment_subscription')
        .set({ state: 'cancel_requested', updated_at: clock.now() })
        .where('id', '=', live.id)
        .execute();
      await enqueue(tx, registry, clock, {
        kind: PROVIDER_CALL_KIND,
        correlationId: uuidv7(),
        refType: 'payment_subscription_cancel',
        refId: live.id,
        dedupeKey: `cancel:${live.id}`,
      });
    }
    return { subscriptionId: live.id, state: 'cancel_requested' as const };
  });
}

/** The business's renewal: the live subscription, else the last one; null when it never had one. */
export async function autoRenewalOf(db: Database, tenantId: string): Promise<AutoRenewalView | null> {
  if (!isUuid(tenantId)) return null;
  const rows = await db.withPlatform((tx) =>
    tx.db
      .selectFrom('platform.payment_subscription')
      .selectAll()
      .where('business_id', '=', tenantId)
      .orderBy('created_at', 'desc')
      .orderBy('id', 'desc')
      .execute(),
  );
  const r = rows.find((x) => (LIVE as readonly string[]).includes(x.state)) ?? rows[0];
  if (!r) return null;
  return {
    id: r.id,
    provider: r.provider,
    state: r.state,
    termMonths: r.term_months,
    amountMinor: Number(r.amount_minor),
    currency: r.currency,
    url: r.url,
    failureCode: r.failure_code,
    lastChargedAt: r.last_charged_at ? r.last_charged_at.toISOString() : null,
    cancelledAt: r.cancelled_at ? r.cancelled_at.toISOString() : null,
  };
}

// ---------------------------------------------------------------------------------------------------------------------------
// Provider callbacks (point 7): the route has checked the signature on the raw body BEFORE calling this.

export type AcceptAnswer = 'stored' | 'duplicate' | 'unmatched' | 'not_yet';

/**
 * Stores a verified callback once and queues its work item. The business comes ONLY from our link or subscription row,
 * matched by the provider's object id; a payload naming another business, bundle or row of ours changes nothing.
 *  - `stored`: new, matched; its work item records the payment (or the failure) later.
 *  - `duplicate`: this provider event id was stored before: nothing more happens.
 *  - `unmatched`: no row of ours has that object id: stored once with no business, nothing is recorded.
 *  - `not_yet`: a Stripe charge for a subscription whose id we have not been told yet (its checkout event comes later);
 *    nothing is stored, the route answers 503 and Stripe sends it again.
 */
export async function acceptProviderEvent(
  db: Database,
  registry: WorkRegistry,
  clock: Clock,
  ev: ProviderEvent,
): Promise<AcceptAnswer> {
  const match = await db.withPlatform(async (tx) => {
    if (ev.kind === 'link_paid' && ev.linkId) {
      const link = await tx.db
        .selectFrom('platform.payment_link')
        .select(['id', 'business_id'])
        .where('provider', '=', ev.provider)
        .where('provider_link_id', '=', ev.linkId)
        .executeTakeFirst();
      return link ? { businessId: link.business_id, linkId: link.id, subscriptionId: null } : null;
    }
    const q = tx.db
      .selectFrom('platform.payment_subscription')
      .select(['id', 'business_id', 'state', 'provider_subscription_id'])
      .where('provider', '=', ev.provider);
    const sub =
      ev.kind === 'subscription_bound' && ev.linkId
        ? await q.where('provider_link_id', '=', ev.linkId).executeTakeFirst()
        : ev.subscriptionId
          ? await q.where('provider_subscription_id', '=', ev.subscriptionId).executeTakeFirst()
          : undefined;
    if (sub) return { businessId: sub.business_id, linkId: null, subscriptionId: sub.id };
    return null;
  });

  if (!match) {
    // Stripe can send the first invoice before the checkout event that tells us the subscription's id: when the metadata
    // names one of OUR rows still waiting for its id, answer "not yet" so Stripe retries. The metadata only delays; it
    // never decides the business.
    if (
      ev.provider === 'stripe' &&
      (ev.kind === 'charge_paid' || ev.kind === 'charge_failed') &&
      isUuid(ev.ourSubscriptionHint)
    ) {
      const waiting = await db.withPlatform((tx) =>
        tx.db
          .selectFrom('platform.payment_subscription')
          .select('id')
          .where('id', '=', ev.ourSubscriptionHint as string)
          .where('provider', '=', 'stripe')
          .where('provider_subscription_id', 'is', null)
          .where('state', 'in', ['requested', 'awaiting_customer'])
          .executeTakeFirst(),
      );
      if (waiting) return 'not_yet';
    }
    const now = clock.now();
    const stored = await db.withPlatform((tx) =>
      tx.db
        .insertInto('platform.payment_provider_event')
        .values({ ...eventRow(ev, now), outcome: 'unmatched', processed_at: now })
        .onConflict((oc) => oc.constraint('payment_provider_event_once').doNothing())
        .returning('id')
        .executeTakeFirst(),
    );
    return stored ? 'unmatched' : 'duplicate';
  }

  return db.withTenant(match.businessId, async (tx) => {
    const now = clock.now();
    const stored = await tx.db
      .insertInto('platform.payment_provider_event')
      .values({
        ...eventRow(ev, now),
        business_id: match.businessId,
        link_id: match.linkId,
        subscription_id: match.subscriptionId,
      })
      .onConflict((oc) => oc.constraint('payment_provider_event_once').doNothing())
      .returning('id')
      .executeTakeFirst();
    if (!stored) return 'duplicate' as const;
    // Stripe tells us the subscription's id with the checkout event: written on OUR row (found by our link id) at once,
    // so the invoices that follow find it
    if (ev.kind === 'subscription_bound' && match.subscriptionId && ev.subscriptionId)
      await tx.db
        .updateTable('platform.payment_subscription')
        .set({ provider_subscription_id: ev.subscriptionId, state: 'active', updated_at: now })
        .where('id', '=', match.subscriptionId)
        .where('provider_subscription_id', 'is', null)
        .where('state', 'in', ['requested', 'awaiting_customer'])
        .execute();
    await enqueue(tx, registry, clock, {
      kind: PROVIDER_EVENT_KIND,
      correlationId: uuidv7(),
      refType: 'payment_provider_event',
      refId: stored.id,
      dedupeKey: `event:${stored.id}`,
    });
    return 'stored' as const;
  });
}

function eventRow(ev: ProviderEvent, now: Date) {
  return {
    id: uuidv7(),
    provider: ev.provider,
    event_id: ev.eventId,
    event_type: ev.type,
    kind: ev.kind as PaymentEventKind,
    received_at: now,
    payment_id: ev.paymentId ?? null,
    provider_subscription_id: ev.subscriptionId ?? null,
    amount_minor: ev.amountMinor ?? null,
    currency: ev.currency ?? null,
  };
}

// ---------------------------------------------------------------------------------------------------------------------------
// The decision-due list's payment half (point 8)

export interface PaymentAttentionView {
  id: string;
  businessId: string;
  reason: PaymentAttentionReason;
  provider: PaymentProviderName;
  createdAt: string;
}

/** Open payment matters, the oldest first; for one business or all. */
export async function openPaymentAttention(
  db: Database,
  filter: { tenantId?: string } = {},
): Promise<PaymentAttentionView[]> {
  if (filter.tenantId !== undefined && !isUuid(filter.tenantId)) return [];
  const rows = await db.withPlatform((tx) => {
    let q = tx.db
      .selectFrom('platform.payment_attention')
      .select(['id', 'business_id', 'reason', 'provider', 'created_at'])
      .where('cleared_at', 'is', null);
    if (filter.tenantId) q = q.where('business_id', '=', filter.tenantId);
    return q.orderBy('created_at').orderBy('id').execute();
  });
  return rows.map((r) => ({
    id: r.id,
    businessId: r.business_id,
    reason: r.reason,
    provider: r.provider,
    createdAt: r.created_at.toISOString(),
  }));
}

/** An owner or billing operator has dealt with it (refunded, recorded by hand...): cleared with a code, never deleted. */
export async function clearPaymentAttention(
  db: Database,
  clock: Clock,
  input: { attentionId: string; code: string; operatorId?: string | null | undefined },
): Promise<void> {
  if (!isUuid(input.attentionId) || !CODE.test(input.code))
    throw new OnlinePaymentRefused('unknown_attention');
  const r = await db.withPlatform((tx) =>
    tx.db
      .updateTable('platform.payment_attention')
      .set({ cleared_at: clock.now(), cleared_by: operatorOf(input.operatorId), clear_code: input.code })
      .where('id', '=', input.attentionId)
      .where('cleared_at', 'is', null)
      .executeTakeFirst(),
  );
  if (Number(r.numUpdatedRows) === 0) throw new OnlinePaymentRefused('unknown_attention');
}
