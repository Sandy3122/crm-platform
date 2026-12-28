// The work kinds of online payments (PADR-097 amendment 1, M17-12/13; PADR-049 attributes declared on each):
//
//  * billing.provider_call: every call TO a provider (make a payment link, make a renewal subscription, cancel one). The
//    provider is asked only while it is switched on; Stripe calls carry an idempotency key from our row id and a Razorpay link
//    is looked up by our reference first, so a retry never makes a second one. A Razorpay subscription has no such key: an
//    answer that never came ends the row `failed` (outcome_unknown) for a person to look at, never a second subscription.
//  * billing.provider_event: records ONE stored callback through the manual adapter's own functions: a link payment with
//    recordBundlePayment (the invoice was issued with the bundle), a renewal charge with recordBundle (the next bundle and
//    its invoice, one number sequence). The recorder is `<provider>:<payment id>`, so a retry finds what it already wrote and
//    one payment is recorded once. A wrong amount, a payment twice, a charge after a cancel or a failed charge goes on the
//    decision-due list (platform.payment_attention). The business's state is never touched (PADR-097 point 8, PADR-031).
//  * billing.payment_failed_mail: the e-mail to the business's billing administrators that an automatic charge failed (the
//    product name and a link only, PADR-094).
import { audit } from '../audit/index.ts';
import type { Clock } from '../clock/index.ts';
import { type Database, sql, type TenantTx } from '../db/index.ts';
import { type IdentityKeys, staffSignInEmailsIn } from '../identity/index.ts';
import { isUuid, uuidv7 } from '../ids.ts';
import { createLogger } from '../log/index.ts';
import type { Mailer } from '../mail/index.ts';
import { platformPermissions, tenantWideHolders } from '../policy/index.ts';
import type { SecretStore } from '../secrets/index.ts';
import { enqueue, type Outcome, type WorkContext, type WorkKind, type WorkRegistry } from '../work/index.ts';
import { PROVIDER_RECORDER, RecordBundleRefused, recordBundle, recordBundlePayment } from './admin.ts';
import { PAYMENT_FAILED_MAIL_KIND, PROVIDER_CALL_KIND, PROVIDER_EVENT_KIND } from './online.ts';
import { type OnlineProviderClient, type PaymentProviderName, ProviderCallError } from './provider-http.ts';
import { providerApiKeys } from './provider-keys.ts';
import { createRazorpayClient } from './razorpay.ts';
import { DAY_MS, dayOf, lastBundle } from './read.ts';
import { BILLING_VIEW } from './renewal.ts';
import { createStripeClient } from './stripe.ts';

export const CHARGE_FAILED = 'billing.charge_failed';
/** the offboarding outside step that cancels automatic renewals at the provider (src/app/offboarding.ts) */
export const PAYMENT_SUBSCRIPTIONS = 'payment_subscriptions';
export const ONLINE_PAYMENT_RECORDED = 'billing.online_payment_recorded';
const CALL_ATTEMPTS = 6;
/** the words on the provider's page (no business name, no amount in the text: the provider shows the amount) */
const DESCRIPTION = 'Subscription';

export interface OnlineDeps {
  db: Database;
  clock: Clock;
  registry: () => WorkRegistry;
  /** absent (no store wired): a provider call ends dead `keys_missing` */
  secrets?: SecretStore | undefined;
  /** tests pass a mock; production the global fetch */
  fetch?: typeof fetch | undefined;
  /** tests only: a local stub's address */
  baseUrls?: { razorpay?: string; stripe?: string } | undefined;
  /** absent (the API process): a mail item that runs there ends dead `mail_not_configured` */
  mailer?: Mailer | undefined;
  keys?: IdentityKeys | undefined;
  /** the staff web app's origin; the failed-charge mail links to its billing page */
  appOrigin: string;
}

export function onlinePaymentKinds(deps: OnlineDeps): WorkKind[] {
  return [callKind(deps), eventKind(deps), failedMailKind(deps)];
}

type ClientDeps = Pick<OnlineDeps, 'db' | 'secrets' | 'fetch' | 'baseUrls'>;

function clientFor(deps: ClientDeps, provider: PaymentProviderName): OnlineProviderClient | null {
  const { db, secrets } = deps;
  if (!secrets) return null;
  const common = { ...(deps.fetch ? { fetch: deps.fetch } : {}) };
  return provider === 'razorpay'
    ? createRazorpayClient({
        credentials: () => providerApiKeys(db, secrets, 'razorpay'),
        ...common,
        ...(deps.baseUrls?.razorpay ? { baseUrl: deps.baseUrls.razorpay } : {}),
      })
    : createStripeClient({
        credentials: () => providerApiKeys(db, secrets, 'stripe'),
        ...common,
        ...(deps.baseUrls?.stripe ? { baseUrl: deps.baseUrls.stripe } : {}),
      });
}

const providerOn = async (tx: TenantTx, provider: PaymentProviderName): Promise<boolean> =>
  (
    await tx.db
      .selectFrom('platform.payment_provider_setting')
      .select('enabled')
      .where('provider', '=', provider)
      .executeTakeFirst()
  )?.enabled === true;

// ---------------------------------------------------------------------------------------------------------------------------

function callKind(deps: OnlineDeps): WorkKind {
  const log = createLogger({ clock: deps.clock });
  return {
    name: PROVIDER_CALL_KIND,
    pool: 'd', // an external write: a provider that hangs never takes a place from a customer's message (pool a)
    priority: 2,
    orderingKey: 'none',
    // an operator waits for the link: a day later the click is stale (the row ends failed, the operator asks again)
    expiry: { kind: 'after', ms: DAY_MS },
    // a suspended business may pay (that is how it comes back); in maintenance it waits
    pause: { maintenance: 'hold', suspended: 'run' },
    retry: { maxAttempts: CALL_ATTEMPTS, baseDelayMs: 15_000, maxDelayMs: 900_000 },
    leaseMs: 120_000,
    timeoutMs: 60_000,
    deadLetterOwner: 'platform_operations',
    // retries ran out on an error that is not the provider's (the database, a bug): the row must not read "being made" for
    // ever, so the operator can ask again (an expired item is handled by the request itself: see requestPaymentLink)
    onDeadLetter: (item, errorCode) => {
      void endRowOfDeadCall(deps, item.tenantId, item.id).catch(() =>
        log
          .with({ tenantId: item.tenantId, correlationId: item.id })
          .warn('billing.provider_call_dead_unmarked', { error_code: errorCode }),
      );
    },
    handler: async (ctx) => {
      const d = await ctx.details();
      if (!d.refId || !isUuid(d.refId)) return { status: 'dead', errorCode: 'bad_work_item' };
      const id = d.refId;
      const lastTry = ctx.item.attempt >= CALL_ATTEMPTS;
      try {
        if (d.refType === 'payment_link') return await makeLink(deps, ctx, id, lastTry);
        if (d.refType === 'payment_subscription') return await makeSubscription(deps, ctx, id, lastTry);
        if (d.refType === 'payment_subscription_cancel')
          return await cancelSubscription(deps, ctx, id, lastTry);
        if (d.refType === 'payment_subscription_late_cancel')
          return await lateCancelSubscription(deps, ctx, id, lastTry);
        return { status: 'dead', errorCode: 'bad_work_item' };
      } catch (e) {
        // a code only: never the provider's answer, the key or an amount
        log
          .with({ tenantId: ctx.item.tenantId, correlationId: d.correlationId })
          .warn('billing.provider_call_failed', {
            error_code: e instanceof ProviderCallError ? e.code : 'unknown',
          });
        throw e;
      }
    },
  };
}

/** A dead provider call: its row ends `failed` (a link or a page never made) or carries the code (a cancel that stopped). */
async function endRowOfDeadCall(deps: OnlineDeps, tenantId: string, workItemId: string): Promise<void> {
  const now = deps.clock.now();
  await deps.db.withTenant(tenantId, async (tx) => {
    const item = await tx.db
      .selectFrom('platform.work_item')
      .select(['ref_type', 'ref_id'])
      .where('id', '=', workItemId)
      .executeTakeFirst();
    const refId = item?.ref_id;
    if (!refId || !isUuid(refId)) return;
    if (item.ref_type === 'payment_link')
      await tx.db
        .updateTable('platform.payment_link')
        .set({ state: 'failed', failure_code: 'call_dead', updated_at: now })
        .where('business_id', '=', tx.tenantId)
        .where('id', '=', refId)
        .where('state', '=', 'requested')
        .execute();
    else if (item.ref_type === 'payment_subscription')
      await tx.db
        .updateTable('platform.payment_subscription')
        .set({ state: 'failed', failure_code: 'call_dead', updated_at: now })
        .where('business_id', '=', tx.tenantId)
        .where('id', '=', refId)
        .where('state', '=', 'requested')
        .execute();
    else if (
      item.ref_type === 'payment_subscription_cancel' ||
      item.ref_type === 'payment_subscription_late_cancel'
    )
      await tx.db
        .updateTable('platform.payment_subscription')
        .set({ failure_code: 'cancel_dead', updated_at: now })
        .where('business_id', '=', tx.tenantId)
        .where('id', '=', refId)
        .execute();
  });
}

/** How a failed call ends: retried while it may help and attempts are left, else written on the row. */
function verdict(
  e: unknown,
  opts: { idempotent: boolean; lastTry: boolean },
): { retry: boolean; code: string } {
  const code = e instanceof ProviderCallError ? e.code : 'unknown';
  const retryable = code === 'unavailable' || (code === 'outcome_unknown' && opts.idempotent);
  if (!(e instanceof ProviderCallError)) throw e; // a programming or database error: the queue's own retry
  return { retry: retryable && !opts.lastTry, code: code === 'unavailable' ? 'provider_unavailable' : code };
}

async function makeLink(deps: OnlineDeps, ctx: WorkContext, id: string, lastTry: boolean): Promise<Outcome> {
  const row = await ctx.inTenant(async (tx) => {
    const r = await tx.db
      .selectFrom('platform.payment_link')
      .selectAll()
      .where('business_id', '=', tx.tenantId)
      .where('id', '=', id)
      .executeTakeFirst();
    return r ? { ...r, on: await providerOn(tx, r.provider) } : undefined;
  });
  const end = (set: {
    state: 'open' | 'failed';
    failure_code?: string;
    provider_link_id?: string;
    url?: string;
  }) =>
    ctx.inTenant(async (tx) => {
      await tx.db
        .updateTable('platform.payment_link')
        .set({ ...set, updated_at: deps.clock.now() })
        .where('business_id', '=', tx.tenantId)
        .where('id', '=', id)
        .where('state', '=', 'requested')
        .execute();
      await ctx.completeIn(tx);
      return { status: 'done' } as const;
    });
  if (row?.state !== 'requested')
    return ctx.inTenant(async (tx) => (await ctx.completeIn(tx), { status: 'done' }));
  // switched off since it was asked for: nothing calls the provider
  if (!row.on) return end({ state: 'failed', failure_code: 'provider_off' });
  const client = clientFor(deps, row.provider);
  if (!client) return end({ state: 'failed', failure_code: 'keys_missing' });
  try {
    const made = await client.createLink({
      ourId: id,
      amountMinor: Number(row.amount_minor),
      currency: row.currency,
      description: DESCRIPTION,
    });
    return end({ state: 'open', provider_link_id: made.linkId, url: made.url });
  } catch (e) {
    // a Stripe write carries an idempotency key and a Razorpay link is looked up by our reference first: both may retry
    const v = verdict(e, { idempotent: true, lastTry });
    if (v.retry) return { status: 'retry', errorCode: v.code };
    return end({ state: 'failed', failure_code: v.code });
  }
}

async function makeSubscription(
  deps: OnlineDeps,
  ctx: WorkContext,
  id: string,
  lastTry: boolean,
): Promise<Outcome> {
  const row = await ctx.inTenant(async (tx) => {
    const r = await tx.db
      .selectFrom('platform.payment_subscription')
      .selectAll()
      .where('business_id', '=', tx.tenantId)
      .where('id', '=', id)
      .executeTakeFirst();
    return r ? { ...r, on: await providerOn(tx, r.provider) } : undefined;
  });
  const end = (set: {
    state: 'awaiting_customer' | 'failed';
    failure_code?: string;
    provider_link_id?: string;
    provider_subscription_id?: string;
    url?: string;
  }) =>
    ctx.inTenant(async (tx) => {
      await tx.db
        .updateTable('platform.payment_subscription')
        .set({ ...set, updated_at: deps.clock.now() })
        .where('business_id', '=', tx.tenantId)
        .where('id', '=', id)
        .where('state', '=', 'requested')
        .execute();
      await ctx.completeIn(tx);
      return { status: 'done' } as const;
    });
  // cancelled before it was made: nothing to make
  if (row?.state !== 'requested')
    return ctx.inTenant(async (tx) => (await ctx.completeIn(tx), { status: 'done' }));
  if (!row.on) return end({ state: 'failed', failure_code: 'provider_off' });
  const client = clientFor(deps, row.provider);
  if (!client) return end({ state: 'failed', failure_code: 'keys_missing' });
  try {
    const made = await client.createSubscription({
      ourId: id,
      termMonths: row.term_months,
      amountMinor: Number(row.amount_minor),
      currency: row.currency,
      description: DESCRIPTION,
    });
    return end({
      state: 'awaiting_customer',
      url: made.url,
      ...(made.linkId ? { provider_link_id: made.linkId } : {}),
      ...(made.subscriptionId ? { provider_subscription_id: made.subscriptionId } : {}),
    });
  } catch (e) {
    const v = verdict(e, { idempotent: row.provider === 'stripe', lastTry });
    if (v.retry) return { status: 'retry', errorCode: v.code };
    return end({ state: 'failed', failure_code: v.code });
  }
}

async function cancelSubscription(
  deps: OnlineDeps,
  ctx: WorkContext,
  id: string,
  lastTry: boolean,
): Promise<Outcome> {
  const row = await ctx.inTenant((tx) =>
    tx.db
      .selectFrom('platform.payment_subscription')
      .selectAll()
      .where('business_id', '=', tx.tenantId)
      .where('id', '=', id)
      .executeTakeFirst(),
  );
  const done = (failure?: string) =>
    ctx.inTenant(async (tx) => {
      const now = deps.clock.now();
      await tx.db
        .updateTable('platform.payment_subscription')
        .set(
          failure
            ? { failure_code: failure, updated_at: now }
            : { state: 'cancelled', cancelled_at: now, updated_at: now, failure_code: null },
        )
        .where('business_id', '=', tx.tenantId)
        .where('id', '=', id)
        .where('state', '=', 'cancel_requested')
        .execute();
      await ctx.completeIn(tx);
      return { status: 'done' } as const;
    });
  if (row?.state !== 'cancel_requested')
    return ctx.inTenant(async (tx) => (await ctx.completeIn(tx), { status: 'done' }));
  // never made at the provider (cancelled while still requested): nothing to call
  if (!row.provider_subscription_id && !row.provider_link_id) return done();
  // a cancel is always allowed, with the provider switched off too: stopping a charge must never wait
  const client = clientFor(deps, row.provider);
  if (!client) return done('keys_missing');
  try {
    if (row.provider_subscription_id) await client.cancelSubscription(row.provider_subscription_id);
    else if (row.provider_link_id) await client.deactivateLink(row.provider_link_id);
    return done();
  } catch (e) {
    // already gone at the provider: cancelled is what we wanted
    if (e instanceof ProviderCallError && e.code === 'not_found') return done();
    const v = verdict(e, { idempotent: true, lastTry });
    if (v.retry) return { status: 'retry', errorCode: v.code };
    return done(v.code === 'rejected' ? 'cancel_refused' : v.code);
  }
}

/**
 * The business agreed at the provider after renewal was switched off (or after its row had failed): the subscription is
 * cancelled at the provider; our row keeps its state (cancelled or failed), a cancel still waiting ends cancelled.
 */
async function lateCancelSubscription(
  deps: OnlineDeps,
  ctx: WorkContext,
  id: string,
  lastTry: boolean,
): Promise<Outcome> {
  const row = await ctx.inTenant((tx) =>
    tx.db
      .selectFrom('platform.payment_subscription')
      .selectAll()
      .where('business_id', '=', tx.tenantId)
      .where('id', '=', id)
      .executeTakeFirst(),
  );
  const done = (failure?: string) =>
    ctx.inTenant(async (tx) => {
      const now = deps.clock.now();
      if (failure)
        await tx.db
          .updateTable('platform.payment_subscription')
          .set({ failure_code: failure, updated_at: now })
          .where('business_id', '=', tx.tenantId)
          .where('id', '=', id)
          .execute();
      else {
        await tx.db
          .updateTable('platform.payment_subscription')
          .set({ failure_code: null, updated_at: now })
          .where('business_id', '=', tx.tenantId)
          .where('id', '=', id)
          .execute();
        await tx.db
          .updateTable('platform.payment_subscription')
          .set({ state: 'cancelled', cancelled_at: now, updated_at: now })
          .where('business_id', '=', tx.tenantId)
          .where('id', '=', id)
          .where('state', '=', 'cancel_requested')
          .execute();
      }
      await ctx.completeIn(tx);
      return { status: 'done' } as const;
    });
  if (!row?.provider_subscription_id || !['cancel_requested', 'cancelled', 'failed'].includes(row.state))
    return ctx.inTenant(async (tx) => (await ctx.completeIn(tx), { status: 'done' }));
  const client = clientFor(deps, row.provider);
  if (!client) return done('keys_missing');
  try {
    await client.cancelSubscription(row.provider_subscription_id);
    return done();
  } catch (e) {
    if (e instanceof ProviderCallError && e.code === 'not_found') return done();
    const v = verdict(e, { idempotent: true, lastTry });
    if (v.retry) return { status: 'retry', errorCode: v.code };
    return done(v.code === 'rejected' ? 'cancel_refused' : v.code);
  }
}

/**
 * Offboarding (PADR-031; src/app/offboarding.ts, and at the freeze in tools/ops/offboard-tenant.ts): every renewal of the
 * business that the provider may still charge is cancelled there NOW, not through the queue, and our row ends cancelled.
 * A provider that cannot be reached throws, so the offboarding step stops (`outside_failed`) rather than leave a charge
 * running. Safe to run again: a cancelled row is not listed. Answers how many it cancelled.
 */
export async function endAutoRenewalNow(
  deps: ClientDeps & { clock: Clock },
  tenantId: string,
): Promise<number> {
  if (!isUuid(tenantId)) return 0;
  // live rows, and rows whose cancel at the provider was never confirmed (it failed, died, or came late after a bind)
  const rows = await deps.db.withTenant(tenantId, (tx) =>
    tx.db
      .selectFrom('platform.payment_subscription')
      .select(['id', 'provider', 'state', 'provider_subscription_id', 'provider_link_id'])
      .where('business_id', '=', tenantId)
      .where((w) =>
        w.or([
          w('state', 'in', LIVE_STATES),
          w.and([w('provider_subscription_id', 'is not', null), w('failure_code', 'in', CANCEL_UNCONFIRMED)]),
        ]),
      )
      .execute(),
  );
  for (const row of rows) {
    if (row.provider_subscription_id || row.provider_link_id) {
      const client = clientFor(deps, row.provider);
      if (!client) throw new ProviderCallError('auth_failed');
      try {
        if (row.provider_subscription_id) await client.cancelSubscription(row.provider_subscription_id);
        else if (row.provider_link_id) await client.deactivateLink(row.provider_link_id);
      } catch (e) {
        if (!(e instanceof ProviderCallError && e.code === 'not_found')) throw e;
      }
    }
    // only after the provider confirmed (or never had it): the row says offboarding ended it
    const now = deps.clock.now();
    await deps.db.withTenant(tenantId, async (tx) => {
      await tx.db
        .updateTable('platform.payment_subscription')
        .set({ state: 'cancelled', cancelled_at: now })
        .where('business_id', '=', tx.tenantId)
        .where('id', '=', row.id)
        .where('state', '<>', 'cancelled')
        .execute();
      await tx.db
        .updateTable('platform.payment_subscription')
        .set({ failure_code: 'offboarding', updated_at: now })
        .where('business_id', '=', tx.tenantId)
        .where('id', '=', row.id)
        .execute();
    });
  }
  return rows.length;
}

const LIVE_STATES = ['requested', 'awaiting_customer', 'active', 'past_due', 'cancel_requested'] as const;
/** failure codes a cancel at the provider can end with: the subscription may still charge */
const CANCEL_UNCONFIRMED = [
  'cancel_dead',
  'cancel_refused',
  'keys_missing',
  'outcome_unknown',
  'provider_unavailable',
  'auth_failed',
  'bad_answer',
  'unknown',
];

// ---------------------------------------------------------------------------------------------------------------------------

interface EventRow {
  id: string;
  provider: PaymentProviderName;
  kind: string;
  payment_id: string | null;
  provider_subscription_id: string | null;
  amount_minor: string | null;
  currency: string | null;
  processed_at: Date | null;
  link_id: string | null;
  subscription_id: string | null;
  received_at: Date;
}

function eventKind(deps: OnlineDeps): WorkKind {
  return {
    name: PROVIDER_EVENT_KIND,
    pool: 'b', // the database only
    priority: 1,
    orderingKey: 'none',
    // money that arrived must be recorded however late
    expiry: {
      kind: 'never',
      reason: 'a payment the provider confirmed is recorded however late; nothing else records it',
    },
    // a suspended business that pays is recorded (that is how it comes back); in maintenance it waits (no write during a move)
    pause: { maintenance: 'hold', suspended: 'run' },
    retry: { maxAttempts: 10, baseDelayMs: 30_000, maxDelayMs: 3_600_000 },
    leaseMs: 120_000,
    timeoutMs: 60_000,
    deadLetterOwner: 'platform_operations',
    handler: async (ctx) => {
      const d = await ctx.details();
      if (!d.refId || !isUuid(d.refId)) return { status: 'dead', errorCode: 'bad_work_item' };
      const ev = await ctx.inTenant(async (tx) => {
        const r = await sql<EventRow>`
          select id, provider, kind, payment_id, provider_subscription_id, amount_minor::text as amount_minor, currency,
                 processed_at, link_id, subscription_id, received_at
            from platform.payment_provider_event
           where id = ${d.refId} and business_id = ${tx.tenantId}::uuid`.execute(tx.db);
        return r.rows[0];
      });
      if (!ev) return { status: 'dead', errorCode: 'bad_work_item' };
      if (ev.processed_at) return ctx.inTenant(async (tx) => (await ctx.completeIn(tx), { status: 'done' }));
      if (ev.kind === 'link_paid') return linkPaid(deps, ctx, ev, d.correlationId);
      if (ev.kind === 'charge_paid') return chargePaid(deps, ctx, ev, d.correlationId);
      if (ev.kind === 'charge_failed') return chargeFailed(deps, ctx, ev, d.correlationId);
      return subscriptionChange(deps, ctx, ev);
    },
  };
}

/** The recorder written on the bundle or payment row: the provider and its payment id (a short code, as the table checks). */
const recorderOf = (ev: EventRow): string | null =>
  ev.payment_id && /^[A-Za-z0-9_]{1,50}$/.test(ev.payment_id) ? `${ev.provider}:${ev.payment_id}` : null;

const AUTO_TICKET = 'auto';
const pgCode = (e: unknown): unknown =>
  (e as { code?: unknown })?.code ?? (e as { cause?: { code?: unknown } })?.cause?.code;

async function finish(
  deps: OnlineDeps,
  ctx: WorkContext,
  ev: EventRow,
  outcome: string,
  extra?: (tx: TenantTx) => Promise<void>,
): Promise<Outcome> {
  return ctx.inTenant(async (tx) => {
    if (extra) await extra(tx);
    await tx.db
      .updateTable('platform.payment_provider_event')
      .set({ outcome, processed_at: deps.clock.now() })
      .where('id', '=', ev.id)
      .where('processed_at', 'is', null)
      .execute();
    await ctx.completeIn(tx);
    return { status: 'done' } as const;
  });
}

const attention = async (
  tx: TenantTx,
  now: Date,
  ev: EventRow,
  reason: 'charge_failed' | 'amount_mismatch' | 'paid_twice' | 'charge_after_cancel' | 'bundle_changed',
): Promise<void> => {
  await tx.db
    .insertInto('platform.payment_attention')
    .values({
      id: uuidv7(),
      business_id: tx.tenantId,
      reason,
      provider: ev.provider,
      event_id: ev.id,
      subscription_id: ev.subscription_id,
      link_id: ev.link_id,
      created_at: now,
    })
    .execute();
};

async function linkPaid(
  deps: OnlineDeps,
  ctx: WorkContext,
  ev: EventRow,
  correlationId: string,
): Promise<Outcome> {
  const now = deps.clock.now();
  const link = await ctx.inTenant((tx) =>
    tx.db
      .selectFrom('platform.payment_link')
      .selectAll()
      .where('id', '=', ev.link_id ?? '')
      .where('business_id', '=', tx.tenantId)
      .executeTakeFirst(),
  );
  const recorder = recorderOf(ev);
  if (!link || !recorder) return finish(deps, ctx, ev, 'bad_event');
  const markLink = (state: 'paid' | 'mismatch') => async (tx: TenantTx) => {
    await tx.db
      .updateTable('platform.payment_link')
      .set({ state, payment_id: ev.payment_id, paid_at: now, updated_at: now })
      .where('business_id', '=', tx.tenantId)
      .where('id', '=', link.id)
      .where('state', 'in', ['open', 'requested', 'failed', 'cancelled'])
      .execute();
  };
  if (link.state === 'paid' || link.state === 'mismatch')
    // a second payment event for a link already settled (a provider sends payment and order events): money twice only when
    // it names another payment
    return link.payment_id === ev.payment_id
      ? finish(deps, ctx, ev, 'already_recorded')
      : finish(deps, ctx, ev, 'paid_twice', async (tx) => {
          await attention(tx, now, ev, 'paid_twice');
        });
  if (Number(ev.amount_minor) !== Number(link.amount_minor) || ev.currency !== link.currency)
    return finish(deps, ctx, ev, 'amount_mismatch', async (tx) => {
      await markLink('mismatch')(tx);
      await attention(tx, now, ev, 'amount_mismatch');
    });
  try {
    await recordBundlePayment(deps.db, {
      tenantId: ctx.item.tenantId,
      bundleId: link.bundle_id,
      actor: { operator: recorder, ticket: AUTO_TICKET },
      recorder: PROVIDER_RECORDER,
      confirm: true,
      clock: deps.clock,
    });
  } catch (e) {
    if (!(e instanceof RecordBundleRefused)) throw e;
    if (e.code === 'already_paid') {
      // written by an earlier attempt of this item: done; paid by hand (or another link) meanwhile: money twice
      const mine = await ctx.inTenant(
        async (tx) =>
          (
            await sql<{ n: string }>`select count(*)::text as n from platform.tenant_bundle_payment
                                    where bundle_id = ${link.bundle_id} and recorded_by = ${recorder}`.execute(
              tx.db,
            )
          ).rows[0]?.n !== '0',
      );
      if (!mine)
        return finish(deps, ctx, ev, 'paid_twice', async (tx) => {
          await markLink('paid')(tx);
          await attention(tx, now, ev, 'paid_twice');
        });
    } else {
      // the bundle was replaced or the business left: the money arrived, a person decides
      return finish(deps, ctx, ev, 'bundle_changed', async (tx) => {
        await markLink('paid')(tx);
        await attention(tx, now, ev, 'bundle_changed');
      });
    }
  }
  return finish(deps, ctx, ev, 'recorded', async (tx) => {
    await markLink('paid')(tx);
    await audit(tx, {
      actorType: 'system',
      actorId: null,
      action: ONLINE_PAYMENT_RECORDED,
      entityType: 'tenant_bundle',
      entityId: link.bundle_id,
      correlationId,
      data: { provider: ev.provider, link_id: link.id },
    });
  });
}

async function chargePaid(
  deps: OnlineDeps,
  ctx: WorkContext,
  ev: EventRow,
  correlationId: string,
): Promise<Outcome> {
  const now = deps.clock.now();
  const sub = await ctx.inTenant((tx) =>
    tx.db
      .selectFrom('platform.payment_subscription')
      .selectAll()
      .where('id', '=', ev.subscription_id ?? '')
      .where('business_id', '=', tx.tenantId)
      .executeTakeFirst(),
  );
  const recorder = recorderOf(ev);
  if (!sub || !recorder) return finish(deps, ctx, ev, 'bad_event');
  // switched off: a charge reported after the cancel is never a renewal (a person decides: usually a refund)
  if (sub.state === 'cancel_requested' || sub.state === 'cancelled')
    return finish(deps, ctx, ev, 'charge_after_cancel', async (tx) => {
      await attention(tx, now, ev, 'charge_after_cancel');
    });
  if (Number(ev.amount_minor) !== Number(sub.amount_minor) || ev.currency !== sub.currency)
    return finish(deps, ctx, ev, 'amount_mismatch', async (tx) => {
      await attention(tx, now, ev, 'amount_mismatch');
    });
  // written by an earlier attempt of this item: the recorder names this payment
  const recorded = await ctx.inTenant(async (tx) => {
    const r = await sql<{ n: string }>`select count(*)::text as n from platform.tenant_bundle
                                        where recorded_by = ${recorder}`.execute(tx.db);
    return {
      already: r.rows[0]?.n !== '0',
      last: await lastBundle(tx),
    };
  });
  // already written (an earlier attempt of this item, the only event that can carry this payment): nothing more is done, so a
  // late or repeated charge never re-activates a subscription or clears a newer failure
  if (recorded.already) return finish(deps, ctx, ev, 'already_recorded');
  {
    // the next term starts when the current one ends, or today when none runs
    const today = dayOf(now);
    const startsOn = recorded.last && recorded.last.ends_on > today ? recorded.last.ends_on : today;
    try {
      await recordBundle(deps.db, {
        tenantId: ctx.item.tenantId,
        termMonths: sub.term_months,
        startsOn,
        amountMinor: Number(ev.amount_minor),
        currency: sub.currency,
        paid: true,
        actor: { operator: recorder, ticket: AUTO_TICKET },
        recorder: PROVIDER_RECORDER,
        confirm: true,
        clock: deps.clock,
      });
    } catch (e) {
      // the same payment written at the same moment by another worker (the database refuses the second, unique recorder)
      if (pgCode(e) === '23505') return finish(deps, ctx, ev, 'already_recorded');
      if (!(e instanceof RecordBundleRefused)) throw e;
      return finish(deps, ctx, ev, 'bundle_changed', async (tx) => {
        await attention(tx, now, ev, 'bundle_changed');
      });
    }
  }
  return finish(deps, ctx, ev, 'recorded', async (tx) => {
    // a charge that went through settles the failures of this subscription reported BEFORE it, never a newer one
    await sql`
      update platform.payment_attention a
         set cleared_at = ${now}, clear_code = 'charge_paid'
       where a.subscription_id = ${sub.id} and a.reason = 'charge_failed' and a.cleared_at is null
         and exists (select 1 from platform.payment_provider_event f
                      where f.id = a.event_id and f.received_at < ${ev.received_at})`.execute(tx.db);
    const stillFailing = await tx.db
      .selectFrom('platform.payment_attention')
      .select('id')
      .where('subscription_id', '=', sub.id)
      .where('reason', '=', 'charge_failed')
      .where('cleared_at', 'is', null)
      .executeTakeFirst();
    await tx.db
      .updateTable('platform.payment_subscription')
      .set({ ...(stillFailing ? {} : { state: 'active' as const }), last_charged_at: now, updated_at: now })
      .where('business_id', '=', tx.tenantId)
      .where('id', '=', sub.id)
      .where('state', 'in', ['requested', 'awaiting_customer', 'active', 'past_due'])
      .execute();
    await audit(tx, {
      actorType: 'system',
      actorId: null,
      action: ONLINE_PAYMENT_RECORDED,
      entityType: 'payment_subscription',
      entityId: sub.id,
      correlationId,
      data: { provider: ev.provider, subscription_id: sub.id },
    });
  });
}

async function chargeFailed(
  deps: OnlineDeps,
  ctx: WorkContext,
  ev: EventRow,
  correlationId: string,
): Promise<Outcome> {
  const now = deps.clock.now();
  return finish(deps, ctx, ev, 'charge_failed', async (tx) => {
    const sub = await tx.db
      .selectFrom('platform.payment_subscription')
      .select(['id', 'state'])
      .where('id', '=', ev.subscription_id ?? '')
      .where('business_id', '=', tx.tenantId)
      .executeTakeFirst();
    if (!sub) return;
    // renewal switched off: a failed charge is nothing to decide and no e-mail goes out
    if (sub.state === 'cancel_requested' || sub.state === 'cancelled' || sub.state === 'failed') return;
    // a failure reported before a charge that was recorded since is settled already
    const newerCharge = await sql<{ id: string }>`
      select id from platform.payment_provider_event
       where subscription_id = ${sub.id} and kind = 'charge_paid' and outcome = 'recorded'
         and received_at > ${ev.received_at}
       limit 1`.execute(tx.db);
    if (newerCharge.rows.length > 0) return;
    // one open entry (and one e-mail) per subscription until a charge goes through or a person clears it
    const open = await tx.db
      .selectFrom('platform.payment_attention')
      .select('id')
      .where('subscription_id', '=', sub.id)
      .where('reason', '=', 'charge_failed')
      .where('cleared_at', 'is', null)
      .executeTakeFirst();
    if (sub.state === 'active' || sub.state === 'awaiting_customer')
      await tx.db
        .updateTable('platform.payment_subscription')
        .set({ state: 'past_due', updated_at: now })
        .where('business_id', '=', tx.tenantId)
        .where('id', '=', sub.id)
        .execute();
    if (open) return;
    const attentionId = uuidv7();
    await tx.db
      .insertInto('platform.payment_attention')
      .values({
        id: attentionId,
        business_id: tx.tenantId,
        reason: 'charge_failed',
        provider: ev.provider,
        event_id: ev.id,
        subscription_id: sub.id,
        created_at: now,
      })
      .execute();
    await enqueue(tx, deps.registry(), deps.clock, {
      kind: PAYMENT_FAILED_MAIL_KIND,
      correlationId,
      refType: 'payment_attention',
      refId: attentionId,
      dedupeKey: `failed:${attentionId}`,
    });
    // ids only; the business's state is not touched here or anywhere in billing
    await audit(tx, {
      actorType: 'system',
      actorId: null,
      action: CHARGE_FAILED,
      entityType: 'payment_subscription',
      entityId: sub.id,
      correlationId,
      data: { provider: ev.provider, subscription_id: sub.id },
    });
  });
}

async function subscriptionChange(deps: OnlineDeps, ctx: WorkContext, ev: EventRow): Promise<Outcome> {
  const now = deps.clock.now();
  return finish(deps, ctx, ev, ev.kind === 'subscription_ended' ? 'ended' : 'noted', async (tx) => {
    if (!ev.subscription_id) return;
    if (ev.kind === 'subscription_ended')
      await tx.db
        .updateTable('platform.payment_subscription')
        .set({ state: 'cancelled', cancelled_at: now, updated_at: now })
        .where('business_id', '=', tx.tenantId)
        .where('id', '=', ev.subscription_id)
        .where('state', '<>', 'cancelled')
        .execute();
    else if (ev.kind === 'subscription_active')
      await tx.db
        .updateTable('platform.payment_subscription')
        .set({ state: 'active', updated_at: now })
        .where('business_id', '=', tx.tenantId)
        .where('id', '=', ev.subscription_id)
        .where('state', 'in', ['requested', 'awaiting_customer'])
        .execute();
    // subscription_bound: the id was written when the callback was accepted
  });
}

// ---------------------------------------------------------------------------------------------------------------------------

function failedMailKind(deps: OnlineDeps): WorkKind {
  const catalogue = platformPermissions();
  return {
    name: PAYMENT_FAILED_MAIL_KIND,
    pool: 'd', // a mail server that hangs must never take a place from a customer's message (pool a)
    priority: 3,
    orderingKey: 'none',
    expiry: { kind: 'after', ms: 2 * DAY_MS },
    pause: { maintenance: 'hold', suspended: 'run' },
    retry: { maxAttempts: 5, baseDelayMs: 60_000, maxDelayMs: 3_600_000 },
    leaseMs: 180_000,
    timeoutMs: 120_000,
    deadLetterOwner: 'platform_operations',
    handler: async (ctx) => {
      const { mailer, keys } = deps;
      if (!mailer || !keys) return { status: 'dead', errorCode: 'mail_not_configured' };
      const d = await ctx.details();
      const attentionId = d.refId;
      if (!attentionId || !isUuid(attentionId)) return { status: 'dead', errorCode: 'bad_work_item' };
      const prepared = await ctx.inTenant(async (tx) => {
        const open = await tx.db
          .selectFrom('platform.payment_attention as a')
          .leftJoin('platform.payment_subscription as s', 's.id', 'a.subscription_id')
          .select(['a.id', 's.state'])
          .where('a.id', '=', attentionId)
          .where('a.business_id', '=', tx.tenantId)
          .where('a.cleared_at', 'is', null)
          .executeTakeFirst();
        // cleared meanwhile, or renewal switched off since: no e-mail
        if (!open || open.state === 'cancel_requested' || open.state === 'cancelled')
          return { skip: true as const, to: [] as string[] };
        const addresses = await staffSignInEmailsIn(
          tx,
          keys,
          await tenantWideHolders(tx, deps.clock, catalogue, BILLING_VIEW),
        );
        return {
          skip: false as const,
          to: [...addresses.values()].filter((a): a is string => a !== null),
        };
      });
      const link = `${new URL(deps.appOrigin).origin}/settings/workspace/billing`;
      if (!prepared.skip)
        for (const to of prepared.to) {
          ctx.signal.throwIfAborted();
          await mailer.sendAdminNotice({ to, kind: 'payment_failed', facts: { link } });
        }
      return ctx.inTenant(async (tx) => {
        await audit(tx, {
          actorType: 'system',
          actorId: null,
          action: prepared.skip ? 'billing.payment_failed_mail_skipped' : 'billing.payment_failed_mailed',
          entityType: 'payment_attention',
          entityId: attentionId,
          correlationId: d.correlationId,
          data: { recipients: prepared.to.length },
        });
        await ctx.completeIn(tx);
        return { status: 'done' as const };
      });
    },
  };
}
