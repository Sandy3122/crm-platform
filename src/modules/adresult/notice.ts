// M16-11b part 2 (plan 5.6; a copy of the form of platform/webhooks/notice.ts): telling a business about its ad results. An admin
// Task first (it is there also when the mail server is not), then an e-mail to everybody who holds `integrations.manage` for the
// whole business (until M16-12b adds `ad_results.manage`). Codes and ids only: never a rule's target, a stage, a field, a lead, a
// person or what a platform answered.
//
// Part 2 has one notice, `ad_results_rule_off`: a rule that is on names a stage that was retired or a value field that was removed,
// so it counts as switched off (rules.ts; the removal is never refused). The hourly check finds such rules and tells once per rule
// and rule version: a rule the business changes and that falls off again is told again.
// M16-12a adds two notices about a connection (ref `ad_result_connection`): `ad_results_access_expired` and `ad_results_blocked`,
// queued by the sender in the transaction that records the answer, at most once a day per connection and code (the key holds the
// UTC day). Still true when sent: the connection is active and its health still says so.
// M16-12a part 2b adds `ad_results_none_accepted` (ref the `results` connection; daily.ts `noneAcceptedCheck`): once per dry spell,
// the key holds the minute of the last accepted result (0: never). Still true when sent: live, the connection active and healthy,
// and nothing accepted since.
import { audit } from '../../platform/audit/index.ts';
import type { Clock } from '../../platform/clock/index.ts';
import { sql, type TenantTx } from '../../platform/db/index.ts';
import { type IdentityKeys, staffSignInEmailsIn } from '../../platform/identity/index.ts';
import type { AdResultNoticeKind, Mailer } from '../../platform/mail/index.ts';
import { type PermissionCatalogue, tenantWideHolders } from '../../platform/policy/index.ts';
import { enqueue, type WorkKind, type WorkRegistry } from '../../platform/work/index.ts';
import { getAdConnection } from './connections.ts';
import { getAdRule, listAdRules } from './rules.ts';

export const AD_RESULTS_NOTICE_KIND = 'ad_results.notice';
export const AD_RESULT_RULE_REF = 'ad_result_rule';
/** M16-12a: the ref of a notice about a connection */
export const AD_RESULT_CONNECTION_REF = 'ad_result_connection';
const DAY_MS = 86_400_000;
/** who is told, until M16-12b adds its own permission */
export const AD_RESULTS_NOTICE_PERMISSION = 'integrations.manage';
/** `<notice>:<rule id>:<rule version>`, or `<notice>:<connection id>:<UTC day number>` */
const KEY = /^(ad_results_[a-z_]+):([0-9a-f-]{36}):(\d{1,9})$/;

const keyOf = (code: AdResultNoticeKind, ruleId: string, version: number): string =>
  `${code}:${ruleId}:${version}`;

/** Queues a notice about a rule in the caller's transaction; the same notice for the same rule version is queued once. */
export async function queueAdResultNotice(
  tx: TenantTx,
  registry: WorkRegistry,
  clock: Clock,
  n: { code: AdResultNoticeKind; ruleId: string; version: number; correlationId: string },
): Promise<boolean> {
  const key = keyOf(n.code, n.ruleId, n.version);
  const told = await sql<{ told: boolean }>`
    select exists (select 1 from platform.work_item
                    where kind = ${AD_RESULTS_NOTICE_KIND} and dedupe_key = ${key}) as told`.execute(tx.db);
  if (told.rows[0]?.told) return false;
  await enqueue(tx, registry, clock, {
    kind: AD_RESULTS_NOTICE_KIND,
    correlationId: n.correlationId,
    refType: AD_RESULT_RULE_REF,
    refId: n.ruleId,
    dedupeKey: key,
  });
  return true;
}

/**
 * M16-12a: a notice about a connection (its access ended, or the platform blocks it), in the caller's transaction; at most once a
 * day per connection and code.
 */
export async function queueAdResultConnectionNotice(
  tx: TenantTx,
  registry: WorkRegistry,
  clock: Clock,
  n: {
    code: 'ad_results_access_expired' | 'ad_results_blocked' | 'ad_results_none_accepted';
    connectionId: string;
    correlationId: string;
    /** the last part of the key instead of the UTC day (`ad_results_none_accepted`: the minute of the last accepted result) */
    keyPart?: number | undefined;
  },
): Promise<boolean> {
  const day = n.keyPart ?? Math.floor(clock.now().getTime() / DAY_MS);
  const key = `${n.code}:${n.connectionId}:${day}`;
  const told = await sql<{ told: boolean }>`
    select exists (select 1 from platform.work_item
                    where kind = ${AD_RESULTS_NOTICE_KIND} and dedupe_key = ${key}) as told`.execute(tx.db);
  if (told.rows[0]?.told) return false;
  await enqueue(tx, registry, clock, {
    kind: AD_RESULTS_NOTICE_KIND,
    correlationId: n.correlationId,
    refType: AD_RESULT_CONNECTION_REF,
    refId: n.connectionId,
    dedupeKey: key,
  });
  return true;
}

/**
 * The hourly check: every rule that is on but counts as switched off (its stage retired, its value field gone) gets its notice,
 * once per rule version. Answers how many were queued.
 */
export async function ensureAdResultRuleNotices(
  tx: TenantTx,
  registry: WorkRegistry,
  clock: Clock,
  correlationId: string,
): Promise<number> {
  let queued = 0;
  for (const r of await listAdRules(tx))
    if (
      r.enabled &&
      !r.inForce &&
      (await queueAdResultNotice(tx, registry, clock, {
        code: 'ad_results_rule_off',
        ruleId: r.id,
        version: r.version,
        correlationId,
      }))
    )
      queued++;
  return queued;
}

export interface AdResultNoticeDeps {
  clock: Clock;
  catalogue: PermissionCatalogue;
  /** absent where the kind is only queued (the API) */
  mailer?: Mailer | undefined;
  keys?: IdentityKeys | undefined;
  appOrigin: string;
  /** the Task module's sink (src/app joins it) */
  notifyAdmins: (tx: TenantTx, notice: { code: string; key: string }) => Promise<void>;
}

/** Is the notice still true? A rule changed or switched back on since, or a connection healthy again or removed, is not told. */
async function stillTrue(tx: TenantTx, code: string, refId: string, version: number): Promise<boolean> {
  if (code === 'ad_results_access_expired' || code === 'ad_results_blocked') {
    const c = await getAdConnection(tx, refId);
    return (
      c !== undefined &&
      c.status === 'active' &&
      c.health === (code === 'ad_results_blocked' ? 'blocked' : 'access_expired')
    );
  }
  if (code === 'ad_results_none_accepted') {
    const c = await getAdConnection(tx, refId);
    if (!c || c.status !== 'active' || c.health !== 'ok') return false;
    const s = await tx.db
      .selectFrom('adresult.setting')
      .select(['mode', 'last_accepted_at'])
      .where('platform', '=', c.platform)
      .executeTakeFirst();
    return s?.mode === 'live' && acceptedMinute(s.last_accepted_at) === version;
  }
  if (code !== 'ad_results_rule_off') return false;
  const r = await getAdRule(tx, refId);
  return r !== undefined && r.version === version && r.enabled && !r.inForce;
}

/** The minute of the last accepted result in a notice key (0: never accepted). */
export const acceptedMinute = (at: Date | string | null | undefined): number =>
  at ? Math.floor(new Date(at).getTime() / 60_000) : 0;

export function adResultNoticeKind(deps: AdResultNoticeDeps): WorkKind {
  return {
    name: AD_RESULTS_NOTICE_KIND,
    pool: 'd', // a mail server that hangs must never take a place from a customer's message (pool a)
    priority: 3,
    orderingKey: 'none',
    expiry: { kind: 'never', reason: 'a rule that stopped stays stopped until somebody is told' },
    // nothing is written in maintenance; a suspended business's administrators can still sign in and read
    pause: { maintenance: 'hold', suspended: 'run' },
    retry: { maxAttempts: 8, baseDelayMs: 60_000, maxDelayMs: 3_600_000 },
    leaseMs: 180_000,
    timeoutMs: 120_000,
    deadLetterOwner: 'platform_operations',
    handler: async (ctx) => {
      const { refId: ruleId, refType, correlationId } = await ctx.details();
      const told = await ctx.inTenant(async (tx) => {
        const item = await tx.db
          .selectFrom('platform.work_item')
          .select('dedupe_key')
          .where('id', '=', ctx.item.id)
          .executeTakeFirst();
        const [key, code, keyRule, v] = KEY.exec(item?.dedupe_key ?? '') ?? [];
        if (!key || !code || !keyRule || !v || !ruleId || keyRule !== ruleId) return null;
        const before = await sql<{ told: boolean }>`
          select exists (select 1 from platform.work_item
                          where kind = ${AD_RESULTS_NOTICE_KIND} and dedupe_key = ${key} and id < ${ctx.item.id}
                            and state in ('ready', 'claimed', 'done')) as told`.execute(tx.db);
        if (before.rows[0]?.told) return 'before' as const;
        if (!(await stillTrue(tx, code, ruleId, Number(v)))) return 'over' as const;
        if (!(await ctx.stillClaimedIn(tx))) return 'before' as const; // the pool records "fenced"
        // the same key twice is the same Task, so a second attempt adds none
        await deps.notifyAdmins(tx, { code, key: `ad_results:${key}` });
        return { kind: code as AdResultNoticeKind, to: await recipients(tx, deps) };
      });
      if (told === null) return { status: 'dead', errorCode: 'bad_work_item' };
      if (told === 'before') return { status: 'dropped', reason: 'already_told' };
      if (told === 'over') return { status: 'dropped', reason: 'no_longer_true' };
      if (!deps.mailer) return { status: 'dead', errorCode: 'mail_not_configured' };
      // no transaction is open here; a failure is an event code, and who was already mailed may get it again
      const facts = { link: `${new URL(deps.appOrigin).origin}/` };
      for (const to of told.to) await deps.mailer.sendAdminNotice({ to, kind: told.kind, facts });
      return ctx.inTenant(async (tx) => {
        await audit(tx, {
          actorType: 'system',
          actorId: null,
          action:
            refType === AD_RESULT_CONNECTION_REF
              ? 'ad_result_connection.notice_mailed'
              : 'ad_result_rule.notice_mailed',
          entityType: refType === AD_RESULT_CONNECTION_REF ? AD_RESULT_CONNECTION_REF : AD_RESULT_RULE_REF,
          entityId: ruleId as string,
          correlationId,
          data: { notice: told.kind, recipients: told.to.length },
        });
        await ctx.completeIn(tx);
        return { status: 'done' as const };
      });
    },
  };
}

async function recipients(tx: TenantTx, deps: AdResultNoticeDeps): Promise<string[]> {
  if (!deps.keys) return [];
  const members = await tenantWideHolders(tx, deps.clock, deps.catalogue, AD_RESULTS_NOTICE_PERMISSION);
  const addresses = await staffSignInEmailsIn(tx, deps.keys, members);
  return [...new Set([...addresses.values()].filter((a): a is string => a !== null))];
}
