// The usage notices to a tenant's administrators (M11-04; PADR-022: "notices at 80 / 95 % once, daily at 100 % until
// resolved, in app and by e-mail"; PADR-094 mail content). Two work kinds:
//
// - `usage.notice_mail`, the outbox item of ONE e-mail notice (80, 95 or a day's 100). Queued in the business
//   transaction that decided it, never sent inline: the handler reads the recipients and their addresses at send time,
//   so no address ever sits in a work item. Its identity (limit, month, level, day) is its dedupe key: codes and dates.
// - `usage.daily_notice`, the per-tenant sweep: every counter of this month at 100 % that is still at or over its
//   limit gets ONE admin_alert Task and ONE e-mail notice per UTC day. `last_notice_on` is set by a conditional update
//   in the same transaction, so two sweeps at once send a day's notice once. It stops by itself when the counter drops
//   below the limit (a raised plan or override) or the month turns (the new month's counter is not at 100 %).
//
// The 100 % crossing does not mail by itself: it arms the sweep due now, which sends day one's notice at once. The
// engine's own Task at the crossing (`automation.allowance_warning`) and the sweep's day-one Task share one execution
// key, so day one has one Task, not two. Scheduling: the worker arms the sweep every hour for each tenant that has a
// notice due today (`ensureUsageDailyNotice`); no self re-arming, so a sweep never runs on a day nobody asked for it.
import { audit } from '../audit/index.ts';
import type { Clock } from '../clock/index.ts';
import { sql, type TenantTx } from '../db/index.ts';
import { type IdentityKeys, staffSignInEmailsIn } from '../identity/index.ts';
import { GRACE_DAYS, LIMITS, type LimitName } from '../limits/index.ts';
import { limitsIn } from '../limits/resolver.ts';
import type { AdminNoticeKind, Mailer } from '../mail/index.ts';
import { createAccess, platformPermissions } from '../policy/index.ts';
import { enqueue, type WorkKind, type WorkRegistry } from '../work/index.ts';
import { AUTOMATION_ACTIONS, periodOf } from './usage.ts';

export const USAGE_DAILY_NOTICE_KIND = 'usage.daily_notice';
export const USAGE_NOTICE_MAIL_KIND = 'usage.notice_mail';
/** who is told: a staff Membership holding this tenant-wide (the Tenant admin role gets it through the sync) */
export const USAGE_VIEW = 'usage.view';
/** the code on the daily notice's Task, audit row and log line */
export const USAGE_LIMIT_REACHED = 'usage.limit_reached';

const DAY_MS = 86_400_000;
const DAILY_DEDUPE = 'daily';
/** `<limit>:<yyyy-mm-01>:<80|95|100>[:<yyyy-mm-dd>]`: the mail item's identity, codes and dates only */
const MAIL_KEY = /^([a-z][a-z0-9_]{2,63}):(\d{4}-\d{2}-01):(80|95|100)(?::(\d{4}-\d{2}-\d{2}))?$/;
const ALLOWANCES = (Object.keys(LIMITS) as LimitName[]).filter((n) => LIMITS[n].kind === 'allowance');

/** The UTC calendar day of `now`, yyyy-mm-dd. */
export const dayOf = (now: Date): string => now.toISOString().slice(0, 10);

/** Makes the admin_alert Task (the composition root injects the Task module's sink; the platform cannot import it). */
export type NotifyAdmins = (
  tx: TenantTx,
  notice: { code: string; key: string; data?: Record<string, number | string> },
) => Promise<void>;

export interface UsageNoticeDeps {
  clock: Clock;
  registry: () => WorkRegistry;
  /** absent (a process that only enqueues): a mail item that runs here ends dead `mail_not_configured` */
  mailer?: Mailer | undefined;
  /** the identity keys that open a recipient's stored address; absent: as for the mailer */
  keys?: IdentityKeys | undefined;
  /** the staff web app's origin; the notice links to its usage page */
  appOrigin: string;
  notifyAdmins: NotifyAdmins;
}

/**
 * What the engine calls in the action's own transaction when an allowance level is newly crossed: 80 and 95 queue
 * their e-mail item; 100 arms the daily sweep due now (it sends day one's notice and every later day's).
 */
export async function enqueueUsageLevelMail(
  tx: TenantTx,
  registry: WorkRegistry,
  clock: Clock,
  n: { level: 80 | 95 | 100; correlationId: string; limit?: LimitName },
): Promise<void> {
  if (n.level === 100) {
    await armUsageDailyNotice(tx, registry, clock, n.correlationId, clock.now());
    return;
  }
  const limit = n.limit ?? AUTOMATION_ACTIONS;
  await enqueue(tx, registry, clock, {
    kind: USAGE_NOTICE_MAIL_KIND,
    correlationId: n.correlationId,
    dedupeKey: `${limit}:${periodOf(clock.now())}:${n.level}`,
  });
}

/** Asks for the tenant's daily sweep at `notBefore` (default now); coalesced, the sooner time wins. */
export async function armUsageDailyNotice(
  tx: TenantTx,
  registry: WorkRegistry,
  clock: Clock,
  correlationId: string,
  notBefore?: Date,
): Promise<void> {
  await enqueue(tx, registry, clock, {
    kind: USAGE_DAILY_NOTICE_KIND,
    correlationId,
    dedupeKey: DAILY_DEDUPE,
    notBefore: notBefore ?? clock.now(),
    keepEarliest: true,
  });
}

/** Counters of this month at 100 % whose notice of today has not gone yet (the worker's hourly question). */
async function dueToday(tx: TenantTx, now: Date) {
  const r = await sql<{ name: string; used: string; over_since: Date | null }>`
    select name, used::text as used, over_since from platform.usage_counter
     where period = ${periodOf(now)}::date and warned = 100
       and (last_notice_on is null or last_notice_on < ${dayOf(now)}::date)`.execute(tx.db);
  const limits = await limitsIn(tx);
  return r.rows.filter(
    (row) => (ALLOWANCES as string[]).includes(row.name) && Number(row.used) >= limits[row.name as LimitName],
  );
}

/**
 * The worker's hourly call for each runnable tenant: arms the sweep only when a notice is due today, so a tenant under
 * its limits never gets a work item. Returns whether it armed.
 */
export async function ensureUsageDailyNotice(
  tx: TenantTx,
  registry: WorkRegistry,
  clock: Clock,
  correlationId: string,
): Promise<boolean> {
  if ((await dueToday(tx, clock.now())).length === 0) return false;
  await armUsageDailyNotice(tx, registry, clock, correlationId, clock.now());
  return true;
}

/** The two usage work kinds; the API (to enqueue) and the worker (to run) both register them. */
export function usageNoticeKinds(deps: UsageNoticeDeps): WorkKind[] {
  return [dailyNoticeKind(deps), noticeMailKind(deps)];
}

function dailyNoticeKind(deps: UsageNoticeDeps): WorkKind {
  return {
    name: USAGE_DAILY_NOTICE_KIND,
    pool: 'd', // bulk housekeeping: a few counter rows per tenant
    priority: 3,
    orderingKey: 'none',
    // a sweep that waited past its day is still right (it decides on the clock when it runs); a day later it is moot
    expiry: { kind: 'after', ms: DAY_MS },
    // a suspended tenant or one in maintenance is not nagged; the next armed sweep after it resumes tells it
    pause: { maintenance: 'hold', suspended: 'hold' },
    retry: { maxAttempts: 5, baseDelayMs: 30_000, maxDelayMs: 3_600_000 },
    leaseMs: 120_000,
    timeoutMs: 60_000,
    deadLetterOwner: 'platform_operations',
    handler: async (ctx) => {
      const d = await ctx.details();
      return ctx.inTenant(async (tx) => {
        const now = deps.clock.now();
        const today = dayOf(now);
        const period = periodOf(now);
        for (const row of await dueToday(tx, now)) {
          // the conditional update decides who sends today's notice: a second sweep at the same moment waits on the
          // row, then finds the day already set and sends nothing
          const won = await sql`
            update platform.usage_counter set last_notice_on = ${today}::date
             where name = ${row.name} and period = ${period}::date
               and (last_notice_on is null or last_notice_on < ${today}::date)
            returning 1`.execute(tx.db);
          if (won.rows.length === 0) continue;
          // day one shares the key of the engine's own Task at the crossing, so that day has one Task
          const firstDay = row.over_since !== null && dayOf(new Date(row.over_since)) === today;
          await deps.notifyAdmins(tx, {
            code: USAGE_LIMIT_REACHED,
            key: `usage_allowance:${row.name}:${period}:100${firstDay ? '' : `:${today}`}`,
            data: { limit: row.name, level: 100 },
          });
          await enqueue(tx, deps.registry(), deps.clock, {
            kind: USAGE_NOTICE_MAIL_KIND,
            correlationId: d.correlationId,
            dedupeKey: `${row.name}:${period}:100:${today}`,
          });
          // codes, numbers and a date only (PADR-053)
          await audit(tx, {
            actorType: 'system',
            actorId: null,
            action: USAGE_LIMIT_REACHED,
            entityType: 'usage_counter',
            correlationId: d.correlationId,
            data: { limit: row.name, level: 100, day: today },
          });
        }
        await ctx.completeIn(tx);
        return { status: 'done' as const };
      });
    },
  };
}

function noticeMailKind(deps: UsageNoticeDeps): WorkKind {
  const catalogue = platformPermissions();
  return {
    name: USAGE_NOTICE_MAIL_KIND,
    pool: 'a', // an external write (the mail provider); lowest priority so it never delays a patient's message
    priority: 3,
    orderingKey: 'none',
    // a usage notice older than a day is stale: the next day's notice (or the screen) says it better
    expiry: { kind: 'after', ms: DAY_MS },
    pause: { maintenance: 'hold', suspended: 'hold' },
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
        if (!m) return null;
        const [, limit, period, levelText] = m as unknown as [string, string, string, string];
        const level = Number(levelText) as 80 | 95 | 100;
        const counter = await sql<{ over_since: Date | null }>`
          select over_since from platform.usage_counter
           where name = ${limit} and period = ${period}::date`.execute(tx.db);
        const overSince = counter.rows[0]?.over_since;
        const graceEndsOn =
          level === 100 && overSince
            ? dayOf(new Date(new Date(overSince).getTime() + GRACE_DAYS * DAY_MS))
            : undefined;
        const addresses = await staffSignInEmailsIn(tx, keys, await usageViewers(tx, deps.clock, catalogue));
        return {
          kind: `usage_${level}` as AdminNoticeKind,
          facts: {
            limit,
            percent: level,
            ...(graceEndsOn ? { graceEndsOn } : {}),
            link: `${new URL(deps.appOrigin).origin}/settings/usage`,
          },
          to: [...addresses.values()].filter((a): a is string => a !== null),
        };
      });
      if (!prepared) return { status: 'dead', errorCode: 'bad_work_item' };
      // after the read transaction: a slow mail server never holds a database transaction. A failure rejects with an
      // event code only; the item is retried (a recipient already mailed may get the notice again: at least once)
      for (const to of prepared.to)
        await mailer.sendAdminNotice({ to, kind: prepared.kind, facts: prepared.facts });
      return ctx.inTenant(async (tx) => {
        await audit(tx, {
          actorType: 'system',
          actorId: null,
          action: 'usage.notice_mailed',
          entityType: 'usage_counter',
          correlationId,
          data: { notice: prepared.kind, limit: prepared.facts.limit, recipients: prepared.to.length },
        });
        await ctx.completeIn(tx);
        return { status: 'done' as const };
      });
    },
  };
}

/**
 * The staff Memberships told about usage: active, unexpired, holding `usage.view` tenant-wide. A cheap query narrows the
 * candidates; the one enforcement point (createAccess) decides for each, so a grant the policy would not honour never
 * receives a notice.
 */
async function usageViewers(
  tx: TenantTx,
  clock: Clock,
  catalogue: ReturnType<typeof platformPermissions>,
): Promise<string[]> {
  const now = clock.now();
  const r = await sql<{ id: string }>`
    select distinct m.id
      from iam.membership m
      join iam.role_assignment a on a.membership_id = m.id and a.tenant_id = m.tenant_id
      join iam.role_permission p on p.role_id = a.role_id and p.tenant_id = a.tenant_id
     where m.kind = 'staff' and m.status = 'active' and m.removed_at is null
       and (m.expires_at is null or m.expires_at > ${now})
       and a.scope_type = 'tenant' and (a.expires_at is null or a.expires_at > ${now})
       and p.permission = ${USAGE_VIEW}
     order by m.id`.execute(tx.db);
  const out: string[] = [];
  for (const { id } of r.rows) {
    const access = createAccess({ tx, catalogue, actor: { kind: 'membership', id }, clock });
    if (await access.can(USAGE_VIEW)) out.push(id);
  }
  return out;
}
