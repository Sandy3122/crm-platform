// Telling a person about a webhook endpoint (M12-13; PADR-050 "tenant admin notified"): an admin Task and an e-mail. The
// notice is queued in the transaction that decided it, so it cannot be lost and cannot hold that transaction up.
//
//  * `paused` and `disabled` are told every time; the others at most once a day per endpoint, so an endpoint that goes up and
//    down does not fill the task list. The day or the moment is in the item's key.
//  * The Task comes first: it is there also when the mail server is not.
//  * Told: everybody who holds `webhooks.manage` for the whole tenant, and by e-mail also the owner of the service client.
//  * The Task, the mail, the audit row and the log hold codes and ids only, never the endpoint's name or address.
import { audit } from '../audit/index.ts';
import type { Clock } from '../clock/index.ts';
import { sql, type TenantTx } from '../db/index.ts';
import { type IdentityKeys, isMembershipActive, staffSignInEmailsIn } from '../identity/index.ts';
import { uuidv7 } from '../ids.ts';
import type { Mailer, WebhookNoticeKind } from '../mail/index.ts';
import { type PermissionCatalogue, tenantWideHolders } from '../policy/index.ts';
import { enqueue, type WorkKind, type WorkRegistry } from '../work/index.ts';
import { WEBHOOK_ENDPOINT_REF } from './fan-out.ts';

export const WEBHOOK_NOTICE_KIND = 'webhook.notice';
const EVERY_TIME: ReadonlySet<WebhookNoticeKind> = new Set(['webhook_paused', 'webhook_disabled']);
/** `<notice>:<day or moment>:<unique>`; unique, so an item that is tried again never meets another one with its key */
const KEY = /^((webhook_[a-z_]+):[0-9TZ:.-]+):[0-9a-f-]{36}$/;

export type TellAdmins = (code: WebhookNoticeKind) => Promise<void>;

export async function queueWebhookNotice(
  tx: TenantTx,
  registry: WorkRegistry,
  clock: Clock,
  n: { code: WebhookNoticeKind; endpointId: string; correlationId: string },
): Promise<void> {
  const moment = clock.now().toISOString();
  await enqueue(tx, registry, clock, {
    kind: WEBHOOK_NOTICE_KIND,
    correlationId: n.correlationId,
    refType: WEBHOOK_ENDPOINT_REF,
    refId: n.endpointId,
    dedupeKey: `${n.code}:${EVERY_TIME.has(n.code) ? moment : moment.slice(0, 10)}:${uuidv7()}`,
  });
}

export interface WebhookNoticeDeps {
  clock: Clock;
  catalogue: PermissionCatalogue;
  /** absent where the kind is only queued (the API) */
  mailer?: Mailer | undefined;
  keys?: IdentityKeys | undefined;
  appOrigin: string;
  /** the Task module's sink; the platform cannot import it */
  notifyAdmins: (tx: TenantTx, notice: { code: string; key: string }) => Promise<void>;
}

export function webhookNoticeKind(deps: WebhookNoticeDeps): WorkKind {
  return {
    name: WEBHOOK_NOTICE_KIND,
    pool: 'd', // a mail server that hangs must never take a place from a patient's message (pool a)
    priority: 3,
    orderingKey: 'none',
    expiry: { kind: 'never', reason: 'an endpoint that stopped stays stopped until somebody is told' },
    // nothing is written in maintenance; a suspended tenant's administrators can still sign in and read
    pause: { maintenance: 'hold', suspended: 'run' },
    retry: { maxAttempts: 8, baseDelayMs: 60_000, maxDelayMs: 3_600_000 },
    leaseMs: 180_000,
    timeoutMs: 120_000,
    deadLetterOwner: 'platform_operations',
    handler: async (ctx) => {
      const { refId: endpointId, correlationId } = await ctx.details();
      const told = await ctx.inTenant(async (tx) => {
        const item = await tx.db
          .selectFrom('platform.work_item')
          .select('dedupe_key')
          .where('id', '=', ctx.item.id)
          .executeTakeFirst();
        const [, key, code] = KEY.exec(item?.dedupe_key ?? '') ?? [];
        if (!key || !code || !endpointId) return null;
        const before = await sql<{ told: boolean }>`
          select exists (select 1 from platform.work_item
                          where kind = ${WEBHOOK_NOTICE_KIND} and ref_id = ${endpointId} and id < ${ctx.item.id}
                            and starts_with(dedupe_key, ${`${key}:`}) and state in ('ready', 'claimed', 'done')) as told`.execute(
          tx.db,
        );
        if (before.rows[0]?.told) return 'before' as const;
        if (!(await ctx.stillClaimedIn(tx))) return 'before' as const; // the pool records "fenced"
        // the same key twice is the same Task, so a second attempt adds none
        await deps.notifyAdmins(tx, { code, key: `webhook:${endpointId}:${key}` });
        return { kind: code as WebhookNoticeKind, to: await recipients(tx, deps, endpointId) };
      });
      if (told === null) return { status: 'dead', errorCode: 'bad_work_item' };
      if (told === 'before') return { status: 'dropped', reason: 'already_told' };
      if (!deps.mailer) return { status: 'dead', errorCode: 'mail_not_configured' };
      // no transaction is open here; a failure is an event code, and who was already mailed may get it again
      const facts = { link: `${new URL(deps.appOrigin).origin}/` };
      for (const to of told.to) {
        ctx.signal.throwIfAborted(); // timed out or given back at a stop (M15-B1): no further mail from this attempt
        await deps.mailer.sendAdminNotice({ to, kind: told.kind, facts, businessId: ctx.item.tenantId });
      }
      return ctx.inTenant(async (tx) => {
        await audit(tx, {
          actorType: 'system',
          actorId: null,
          action: 'webhook_endpoint.notice_mailed',
          entityType: 'webhook_endpoint',
          entityId: endpointId as string,
          correlationId,
          data: { notice: told.kind, recipients: told.to.length },
        });
        await ctx.completeIn(tx);
        return { status: 'done' as const };
      });
    },
  };
}

async function recipients(tx: TenantTx, deps: WebhookNoticeDeps, endpointId: string): Promise<string[]> {
  if (!deps.keys) return [];
  const members = new Set(await tenantWideHolders(tx, deps.clock, deps.catalogue, 'webhooks.manage'));
  const owner = await tx.db
    .selectFrom('platform.webhook_endpoint as e')
    .innerJoin('iam.service_client as c', (j) =>
      j.onRef('c.tenant_id', '=', 'e.tenant_id').onRef('c.id', '=', 'e.service_client_id'),
    )
    .select('c.owner_membership_id as id')
    .where('e.id', '=', endpointId)
    .executeTakeFirst();
  if (owner?.id && (await isMembershipActive(tx, owner.id, deps.clock.now()))) members.add(owner.id);
  const addresses = await staffSignInEmailsIn(tx, deps.keys, [...members]);
  return [...new Set([...addresses.values()].filter((a): a is string => a !== null))];
}
