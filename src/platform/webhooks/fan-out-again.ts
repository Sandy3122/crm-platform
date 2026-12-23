// The fan-out of a range that failed while it was numbered (M12-13): tried again until it works, at most an hour apart; one
// that ended in the dead letters is queued again by the worker's hourly pass (`requeueFanOuts`). Doing it twice makes one delivery (unique key). Entries purged meanwhile make none.
import type { Clock } from '../clock/index.ts';
import { sql, type TenantTx } from '../db/index.ts';
import { enqueue, type WorkKind, type WorkRegistry } from '../work/index.ts';
import type { WebhookDeliveryAlert } from './alert.ts';
import { fanOutChanges, WEBHOOK_FAN_OUT_KIND } from './fan-out.ts';

const KEY = /^(\d+):(\d+):([a-z0-9_]+)$/;

export function webhookFanOutKind(deps: {
  clock: Clock;
  registry: () => WorkRegistry;
  alert?: WebhookDeliveryAlert | undefined;
}): WorkKind {
  const { clock, registry, alert } = deps;
  return {
    name: WEBHOOK_FAN_OUT_KIND,
    pool: 'b', // as the numbering: the database only
    priority: 2,
    orderingKey: 'none',
    expiry: { kind: 'never', reason: 'the entries of the range still owe their deliveries' },
    pause: { maintenance: 'run', suspended: 'run', besideExport: 'harmless' }, // as the numbering; the deliveries themselves wait
    retry: { maxAttempts: 50, baseDelayMs: 5_000, maxDelayMs: 3_600_000 }, // about 40 hours
    leaseMs: 60_000,
    timeoutMs: 30_000,
    deadLetterOwner: 'platform_operations',
    onDeadLetter: (item, errorCode) =>
      alert?.fanOutFailed({ tenantId: item.tenantId, workItemId: item.id, errorCode, dead: true }),
    handler: async (ctx) => {
      const key = await ctx.inTenant((tx) =>
        tx.db
          .selectFrom('platform.work_item')
          .select('dedupe_key')
          .where('id', '=', ctx.item.id)
          .executeTakeFirst(),
      );
      const [, after, through, errorCode] = KEY.exec(key?.dedupe_key ?? '') ?? [];
      if (!after || !through || !errorCode) return { status: 'dead', errorCode: 'bad_work_item' };
      if (ctx.item.attempt === 1)
        alert?.fanOutFailed({ tenantId: ctx.item.tenantId, workItemId: ctx.item.id, errorCode, dead: false });
      await ctx.inTenant(async (tx) => {
        const range = { after: BigInt(after), through: BigInt(through) };
        await fanOutChanges(tx, registry(), clock, range, ctx.item.id);
        await ctx.completeIn(tx);
      });
      return { status: 'done' };
    },
  };
}

/** Queues each dead range once more, unless that was done already. Answers how many. */
export async function requeueFanOuts(
  tx: TenantTx,
  registry: WorkRegistry,
  clock: Clock,
  correlationId: string,
): Promise<number> {
  const r = await sql<{ dedupe_key: string }>`
    select w.dedupe_key from platform.work_item w
     where w.kind = ${WEBHOOK_FAN_OUT_KIND} and w.state = 'dead' and w.dedupe_key ~ ${KEY.source}
       and not exists (select 1 from platform.work_item n
                        where n.kind = w.kind and n.dedupe_key = w.dedupe_key and n.id > w.id)`.execute(
    tx.db,
  );
  for (const { dedupe_key } of r.rows)
    await enqueue(tx, registry, clock, { kind: WEBHOOK_FAN_OUT_KIND, correlationId, dedupeKey: dedupe_key });
  return r.rows.length;
}
