// Renewal reminders and the decision-due list (PADR-097 points 5 and 6, M11-06). Two work kinds:
//
// - `billing.renewal_sweep`, the per-tenant daily sweep: when the bundle that ends last (no later bundle recorded) ends
//   in 30, 7 or 1 days, ONE admin_alert Task and ONE e-mail item per (bundle, offset). The insert into
//   platform.billing_notice decides who sends (its primary key): two sweeps at once send a reminder once. A day the
//   sweep did not run is caught up inside the offset's window (day -30 missed: sent on -29 ... -8), never after the
//   next offset is reached, and never once the bundle has ended.
// - `billing.renewal_mail`, the outbox item of ONE reminder e-mail. Queued in the sweep's transaction; the handler
//   reads the recipients (staff holding billing.view tenant-wide) and their addresses at send time, so no address ever
//   sits in a work item. Its dedupe key is `<bundle id>:<offset>`: an id and a number.
//
// A bundle's end NEVER changes the tenant's state (PADR-097 point 6, PADR-031): with no later bundle the tenant is on
// the operator's decision-due list (`listDecisionDue`, tools/ops/decision-due.ts, and the worker's daily log line
// `billing.decision_due` with a count); suspension stays the operator command. Nothing here writes platform.tenant.
// M11-08: the list also names suspended tenants whose decision day (suspension + 30 days) has come.
import { audit } from '../audit/index.ts';
import type { Clock } from '../clock/index.ts';
import { type Database, sql, type TenantTx } from '../db/index.ts';
import { type IdentityKeys, staffSignInEmailsIn } from '../identity/index.ts';
import { isUuid, uuidv7 } from '../ids.ts';
import { createLogger } from '../log/index.ts';
import type { Mailer, RenewalNoticeKind } from '../mail/index.ts';
import { platformPermissions, tenantWideHolders } from '../policy/index.ts';
import { offboardingTenantIds, runnableTenantIds } from '../tenancy/index.ts';
import { SANDBOX_TENANT, tenantKindIn } from '../tenancy/outside.ts';
import { enqueue, type WorkKind, type WorkRegistry } from '../work/index.ts';
import { DAY_MS, dayOf, daysBetween, type EffectiveBundle, lastBundle } from './read.ts';

export const BILLING_RENEWAL_SWEEP_KIND = 'billing.renewal_sweep';
export const BILLING_RENEWAL_MAIL_KIND = 'billing.renewal_mail';
/** who is told: a staff Membership holding this tenant-wide (the Tenant admin role gets it through the sync) */
export const BILLING_VIEW = 'billing.view';
/** the code on the reminder's Task, audit row and log line */
export const BILLING_RENEWAL_DUE = 'billing.renewal_due';
/** PADR-097 point 5: the days before a bundle's end a reminder goes out (one platform setting), largest first */
export const RENEWAL_OFFSETS_DAYS = [30, 7, 1] as const;
type Offset = (typeof RENEWAL_OFFSETS_DAYS)[number];

const SWEEP_DEDUPE = 'daily';
const MAIL_KEY = /^([0-9a-f-]{36}):(30|7|1)$/;

/** Makes the admin_alert Task (the composition root injects the Task module's sink; the platform cannot import it). */
export type NotifyAdmins = (
  tx: TenantTx,
  notice: { code: string; key: string; data?: Record<string, number | string> },
) => Promise<void>;

export interface BillingDeps {
  clock: Clock;
  registry: () => WorkRegistry;
  /** absent (a process that only enqueues): a mail item that runs here ends dead `mail_not_configured` */
  mailer?: Mailer | undefined;
  /** the identity keys that open a recipient's stored address; absent: as for the mailer */
  keys?: IdentityKeys | undefined;
  /** the staff web app's origin; the reminder links to its billing page */
  appOrigin: string;
  notifyAdmins: NotifyAdmins;
}

/**
 * The reminder due today for this tenant, if any: the offset whose window holds today's days-left (days-left at most the
 * offset and more than the next smaller one), for the bundle that ends last. Null when that bundle ended already.
 */
export function offsetFor(daysLeft: number): Offset | null {
  if (daysLeft < 1) return null;
  for (let i = 0; i < RENEWAL_OFFSETS_DAYS.length; i++) {
    const o = RENEWAL_OFFSETS_DAYS[i] as Offset;
    const next = RENEWAL_OFFSETS_DAYS[i + 1] ?? 0;
    if (daysLeft <= o && daysLeft > next) return o;
  }
  return null;
}

async function dueReminder(
  tx: TenantTx,
  now: Date,
): Promise<{ bundle: EffectiveBundle; offset: Offset } | null> {
  const bundle = await lastBundle(tx);
  if (!bundle) return null;
  const offset = offsetFor(daysBetween(dayOf(now), bundle.ends_on));
  if (offset === null) return null;
  if ((await tenantKindIn(tx)) !== 'standard') return null; // M12-19: a partner's sandbox pays nothing
  const sent = await tx.db
    .selectFrom('platform.billing_notice')
    .select('offset_days')
    .where('bundle_id', '=', bundle.id)
    .where('offset_days', '=', offset)
    .executeTakeFirst();
  return sent ? null : { bundle, offset };
}

/** Asks for the tenant's renewal sweep at `notBefore` (default now); coalesced, the sooner time wins. */
export async function armBillingRenewalSweep(
  tx: TenantTx,
  registry: WorkRegistry,
  clock: Clock,
  correlationId: string,
  notBefore?: Date,
): Promise<void> {
  await enqueue(tx, registry, clock, {
    kind: BILLING_RENEWAL_SWEEP_KIND,
    correlationId,
    dedupeKey: SWEEP_DEDUPE,
    notBefore: notBefore ?? clock.now(),
    keepEarliest: true,
  });
}

/**
 * The worker's hourly call for each runnable tenant: arms the sweep only when a reminder is due today, so a tenant with
 * nothing to remind never gets a work item. Returns whether it armed.
 */
export async function ensureBillingRenewalSweep(
  tx: TenantTx,
  registry: WorkRegistry,
  clock: Clock,
  correlationId: string,
): Promise<boolean> {
  if (!(await dueReminder(tx, clock.now()))) return false;
  await armBillingRenewalSweep(tx, registry, clock, correlationId, clock.now());
  return true;
}

/** Whether this tenant's last bundle has ended with no later one recorded; ids and dates only. */
export async function decisionDueIn(
  tx: TenantTx,
  now: Date,
): Promise<{ bundleId: string; endedOn: string } | null> {
  const bundle = await lastBundle(tx);
  if (!bundle || bundle.ends_on > dayOf(now)) return null;
  if ((await tenantKindIn(tx)) !== 'standard') return null; // M12-19: nothing to renew in a partner's sandbox
  return { bundleId: bundle.id, endedOn: bundle.ends_on };
}

/** One tenant a person must decide about: a bundle ended with no renewal, a suspension reached its decision day, or both. */
export interface DecisionDue {
  tenantId: string;
  /** the bundle that ended with no later bundle recorded; null when the tenant is listed for its suspension only */
  bundleId: string | null;
  endedOn: string | null;
  /** M11-08 (PADR-031): the suspension's decision day (today or earlier); null when not listed for a suspension */
  decisionDueOn: string | null;
  /**
   * M17-12/13 (PADR-097 amendment 1 point 8): the oldest open payment matter (a failed automatic charge, an amount that did
   * not match, a payment twice...); null when none. It never changes the tenant's state.
   */
  paymentIssue: string | null;
}

/**
 * Why one tenant is decision-due (M17-06: the operator console reads it per business; listDecisionDue below lists them):
 * the bundle that ended with no renewal, and the suspension's decision day when it has come. Inside that tenant's own
 * transaction; ids, a state and dates only.
 */
export async function decisionDueOf(
  tx: TenantTx,
  tenantId: string,
  now: Date,
): Promise<{ bundle: { bundleId: string; endedOn: string } | null; suspension: string | null }> {
  const today = dayOf(now);
  const bundle = await decisionDueIn(tx, now);
  // the tenant's own row (row level security shows it only its own): ids, the state and a date
  const own = (
    await sql<{ state: string; due: string | null }>`
      select state, decision_due_on::text as due from platform.tenant where id = ${tenantId}`.execute(tx.db)
  ).rows[0];
  const suspension = own?.state === 'suspended' && own.due !== null && own.due <= today ? own.due : null;
  return { bundle, suspension };
}

/**
 * The operator's decision-due list: every runnable tenant (active or suspended) whose last bundle ended with no later
 * bundle recorded (a missing renewal or payment), and (M11-08) every suspended tenant whose decision day
 * (`platform.tenant.decision_due_on`, suspension + 30 days, moved by an extension) is today or earlier. A tenant with no
 * bundle and no due suspension is not listed. Reads only; the tenant's state is never changed here (suspension,
 * reactivation, extension and offboarding stay the PADR-031 operator commands: nothing happens by itself on day 30).
 */
export async function listDecisionDue(db: Database, clock: Clock): Promise<DecisionDue[]> {
  const now = clock.now();
  const log = createLogger({ clock });
  const out: DecisionDue[] = [];
  let failed = 0;
  // M17-12/13: open payment matters, read once (platform table, codes and ids only), oldest first
  const issues = new Map<string, string>();
  for (const r of await db.withPlatform((tx) =>
    tx.db
      .selectFrom('platform.payment_attention')
      .select(['business_id', 'reason'])
      .where('cleared_at', 'is', null)
      .orderBy('created_at')
      .orderBy('id')
      .execute(),
  ))
    if (!issues.has(r.business_id)) issues.set(r.business_id, r.reason);
  // each tenant on its own: one that cannot be read is logged (its id and an error code) and the rest are still listed
  for (const tenantId of await runnableTenantIds(db)) {
    try {
      const due = await db.withTenant(tenantId, (tx) => decisionDueOf(tx, tenantId, now));
      const paymentIssue = issues.get(tenantId) ?? null;
      if (due.bundle || due.suspension || paymentIssue)
        out.push({
          tenantId,
          bundleId: due.bundle?.bundleId ?? null,
          endedOn: due.bundle?.endedOn ?? null,
          decisionDueOn: due.suspension,
          paymentIssue,
        });
    } catch (e) {
      failed++;
      log
        .with({ tenantId, correlationId: uuidv7() })
        .warn('billing.decision_due_tenant_failed', { error_code: errorCode(e) });
    }
  }
  // M17-12/13: a business being offboarded is not runnable, but money that arrived for it still needs a person
  const listed = new Set(out.map((d) => d.tenantId));
  for (const tenantId of await offboardingTenantIds(db)) {
    const paymentIssue = issues.get(tenantId);
    if (paymentIssue && !listed.has(tenantId))
      out.push({ tenantId, bundleId: null, endedOn: null, decisionDueOn: null, paymentIssue });
  }
  if (failed > 0)
    log
      .with({ tenantId: 'platform', correlationId: uuidv7() })
      .warn('billing.decision_due_incomplete', { count: failed });
  return out;
}

const errorCode = (e: unknown): string => {
  const c = (e as { code?: unknown }).code;
  return typeof c === 'string' && /^[A-Za-z0-9_]{1,32}$/.test(c) ? c.toLowerCase() : 'unknown';
};

/** The two billing work kinds; the API (to enqueue) and the worker (to run) both register them. */
export function billingKinds(deps: BillingDeps): WorkKind[] {
  return [sweepKind(deps), mailKind(deps)];
}

function sweepKind(deps: BillingDeps): WorkKind {
  return {
    name: BILLING_RENEWAL_SWEEP_KIND,
    pool: 'd', // bulk housekeeping: a few bundle rows per tenant
    priority: 3,
    orderingKey: 'none',
    // a sweep that waited past its day is still right (it decides on the clock when it runs); a day later it is moot
    expiry: { kind: 'after', ms: DAY_MS },
    // a tenant in maintenance is not told now (the next armed sweep catches up inside the window); a suspended tenant
    // still hears that its bundle ends: the reminder is how it renews
    pause: { maintenance: 'hold', suspended: 'run' },
    retry: { maxAttempts: 5, baseDelayMs: 30_000, maxDelayMs: 3_600_000 },
    leaseMs: 120_000,
    timeoutMs: 60_000,
    deadLetterOwner: 'platform_operations',
    handler: async (ctx) => {
      const d = await ctx.details();
      return ctx.inTenant(async (tx) => {
        const now = deps.clock.now();
        const due = await dueReminder(tx, now);
        if (due) {
          const { bundle, offset } = due;
          // the insert decides who sends: a second sweep at the same moment waits on the key, then finds it taken
          const won = await tx.db
            .insertInto('platform.billing_notice')
            .values({ bundle_id: bundle.id, offset_days: offset, sent_on: dayOf(now) })
            .onConflict((oc) => oc.doNothing())
            .returning('offset_days')
            .executeTakeFirst();
          if (won) {
            await deps.notifyAdmins(tx, {
              code: BILLING_RENEWAL_DUE,
              key: `billing_renewal:${bundle.id}:${offset}`,
              data: { offset_days: offset, ends_on: bundle.ends_on },
            });
            await enqueue(tx, deps.registry(), deps.clock, {
              kind: BILLING_RENEWAL_MAIL_KIND,
              correlationId: d.correlationId,
              dedupeKey: `${bundle.id}:${offset}`,
            });
            // ids, a number and a date only (PADR-053)
            await audit(tx, {
              actorType: 'system',
              actorId: null,
              action: BILLING_RENEWAL_DUE,
              entityType: 'tenant_bundle',
              entityId: bundle.id,
              correlationId: d.correlationId,
              data: { offset_days: offset, ends_on: bundle.ends_on },
            });
          }
        }
        await ctx.completeIn(tx);
        return { status: 'done' as const };
      });
    },
  };
}

function mailKind(deps: BillingDeps): WorkKind {
  const catalogue = platformPermissions();
  return {
    name: BILLING_RENEWAL_MAIL_KIND,
    pool: 'a', // an external write (the mail provider); lowest priority so it never delays a patient's message
    priority: 3,
    orderingKey: 'none',
    // a reminder older than two days is stale: the next reminder (or the screen) says it better
    expiry: { kind: 'after', ms: 2 * DAY_MS },
    pause: { maintenance: 'hold', suspended: 'run' },
    retry: { maxAttempts: 5, baseDelayMs: 60_000, maxDelayMs: 3_600_000 },
    // the SMTP sender's own timeouts add up to 40 s per mail; a handful of administrators fits well inside
    leaseMs: 180_000,
    timeoutMs: 120_000,
    deadLetterOwner: 'platform_operations',
    handler: async (ctx) => {
      const { mailer, keys } = deps;
      if (!mailer || !keys) return { status: 'dead', errorCode: 'mail_not_configured' };
      // read first: details() opens its own transaction
      const { correlationId } = await ctx.details();
      const prepared = await ctx.inTenant(async (tx) => {
        const item = await tx.db
          .selectFrom('platform.work_item')
          .select('dedupe_key')
          .where('id', '=', ctx.item.id)
          .executeTakeFirst();
        const m = MAIL_KEY.exec(item?.dedupe_key ?? '');
        if (!m || !isUuid(m[1] as string)) return null;
        const bundleId = m[1] as string;
        const offset = Number(m[2]) as Offset;
        // a renewal recorded since the sweep (a later bundle, or this one replaced): nothing to remind any more
        const last = await lastBundle(tx);
        if (!last || last.id !== bundleId) return { skip: true as const, reason: 'renewed' };
        if ((await tenantKindIn(tx)) !== 'standard') return { skip: true as const, reason: SANDBOX_TENANT };
        const addresses = await staffSignInEmailsIn(
          tx,
          keys,
          await tenantWideHolders(tx, deps.clock, catalogue, BILLING_VIEW),
        );
        return {
          skip: false as const,
          kind: `renewal_${offset}` as RenewalNoticeKind,
          facts: {
            endsOn: last.ends_on,
            link: `${new URL(deps.appOrigin).origin}/settings/workspace/billing`,
          },
          to: [...addresses.values()].filter((a): a is string => a !== null),
        };
      });
      if (!prepared) return { status: 'dead', errorCode: 'bad_work_item' };
      if (!prepared.skip) {
        // after the read transaction: a slow mail server never holds a database transaction. A failure rejects with an
        // event code only; the item is retried (a recipient already mailed may get the reminder again: at least once)
        for (const to of prepared.to) {
          ctx.signal.throwIfAborted(); // timed out or given back at a stop (M15-B1): no further mail from this attempt
          await mailer.sendAdminNotice({
            to,
            kind: prepared.kind,
            facts: prepared.facts,
            businessId: ctx.item.tenantId,
          });
        }
      }
      return ctx.inTenant(async (tx) => {
        await audit(tx, {
          actorType: 'system',
          actorId: null,
          action: prepared.skip ? 'billing.renewal_mail_skipped' : 'billing.renewal_mailed',
          entityType: 'tenant_bundle',
          correlationId,
          data: prepared.skip
            ? { reason: prepared.reason }
            : { notice: prepared.kind, recipients: prepared.to.length },
        });
        await ctx.completeIn(tx);
        return { status: 'done' as const };
      });
    },
  };
}
