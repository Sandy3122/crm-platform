// The absence-of-traffic alert for a messaging connection (PADR-081 item 5; M4-03).
//
// A messaging provider can stop delivering without any error (a disabled webhook, a changed URL, a provider outage),
// and nothing recovers a patient's message we never received. So every active connection is checked once an hour:
// if nothing has arrived for longer than its window, one alert is raised; when traffic returns it is cleared. The
// decision is the pure `silenceAction` (inbound.ts); this file is the work kind that applies it.
//
// One work item per connection (`messaging_connection`, the connection id), re-armed by itself each hour. A removed
// connection ends its own chain. The alert carries an event code and the connection id, never a name or a number.
import type { Clock } from '../clock/index.ts';
import type { TenantTx } from '../db/index.ts';
import type { BoundLogger, MetricsRegistry } from '../log/index.ts';
import { enqueue, type WorkKind, type WorkRegistry } from '../work/index.ts';
import { DEFAULT_SILENCE_WINDOW_MS, type SilenceAction, silenceAction } from './inbound.ts';

export const MESSAGING_SILENCE_KIND = 'messaging.connection_silence_check';
export const SILENCE_CHECK_INTERVAL_MS = 3_600_000;

/** Told when a connection goes silent and when it comes back. IDs only. */
export interface SilenceAlert {
  silent(info: { connectionId: string }): void;
  recovered(info: { connectionId: string }): void;
}

/** The production alert: an event code, the connection id and a counter (PADR-059). */
export function createSilenceAlert(deps: { logger: BoundLogger; metrics: MetricsRegistry }): SilenceAlert {
  const silent = deps.metrics.counter('messaging_connection_silent_total');
  const recovered = deps.metrics.counter('messaging_connection_recovered_total');
  return {
    silent({ connectionId }) {
      silent.inc();
      deps.logger.warn('messaging.connection_silent', { ref_id: connectionId, reason_code: 'no_traffic' });
    },
    recovered({ connectionId }) {
      recovered.inc();
      deps.logger.info('messaging.connection_recovered', { ref_id: connectionId });
    },
  };
}

/** Start the hourly check for a connection. Call it where the connection is made, in the tenant's transaction. */
export async function scheduleSilenceCheck(
  tx: TenantTx,
  registry: WorkRegistry,
  clock: Clock,
  connectionId: string,
  correlationId: string,
  notBefore?: Date,
): Promise<void> {
  await enqueue(tx, registry, clock, {
    kind: MESSAGING_SILENCE_KIND,
    correlationId,
    refType: 'messaging_connection',
    refId: connectionId,
    dedupeKey: `silence:${connectionId}`,
    notBefore: notBefore ?? new Date(clock.now().getTime() + SILENCE_CHECK_INTERVAL_MS),
  });
}

export function connectionSilenceKind(
  clock: Clock,
  registry: () => WorkRegistry,
  alert: SilenceAlert,
  windowMs: number = DEFAULT_SILENCE_WINDOW_MS,
): WorkKind {
  return {
    name: MESSAGING_SILENCE_KIND,
    pool: 'b',
    priority: 2,
    orderingKey: 'none',
    expiry: { kind: 'never', reason: 'a late check is still right; the next one covers the same ground' },
    // PADR-098: silence handling keeps running while the tenant is suspended
    pause: { maintenance: 'hold', suspended: 'run' },
    retry: { maxAttempts: 8, baseDelayMs: 30_000, maxDelayMs: 900_000 },
    leaseMs: 120_000,
    timeoutMs: 60_000,
    deadLetterOwner: 'platform_operations',
    handler: async (ctx) => {
      const details = await ctx.details();
      if (details.refType !== 'messaging_connection' || !details.refId)
        return { status: 'dead', errorCode: 'bad_work_item' };
      const connectionId = details.refId;
      const decided: { action: SilenceAction } = { action: 'none' };

      const result = await ctx.inTenant(async (tx) => {
        const c = await tx.db
          .selectFrom('inbound.whatsapp_connection')
          .select(['status', 'created_at', 'last_event_at', 'silence_alert_open'])
          .where('id', '=', connectionId)
          .executeTakeFirst();
        // "record not found" is an error, not "nothing to do" (PADR-019)
        if (!c) return { status: 'dead' as const, errorCode: 'connection_missing' };
        // a removed connection ends its own chain
        if (c.status === 'removed') return { status: 'dropped' as const, reason: 'connection_removed' };

        const now = clock.now();
        // a paused connection is paused on purpose: no alert, but the check keeps going for when it is resumed
        if (c.status === 'active') {
          decided.action = silenceAction({
            // counted from the platform clock stamp (`last_event_at` starts at the time of connecting); the database's
            // own creation time is only a fallback for a row that has none
            connectedAt: c.last_event_at ?? c.created_at,
            lastEventAt: c.last_event_at ?? undefined,
            now,
            windowMs,
            alertOpen: c.silence_alert_open,
          });
          if (decided.action !== 'none')
            await tx.db
              .updateTable('inbound.whatsapp_connection')
              .set({ silence_alert_open: decided.action === 'raise' })
              .where('id', '=', connectionId)
              .execute();
        }
        await scheduleSilenceCheck(
          tx,
          registry(),
          clock,
          connectionId,
          ctx.item.id,
          new Date(now.getTime() + SILENCE_CHECK_INTERVAL_MS),
        );
        await ctx.completeIn(tx);
        return { status: 'done' as const };
      });
      // told only after the change is stored, so an alert never describes something that was rolled back
      if (result.status === 'done') {
        if (decided.action === 'raise') alert.silent({ connectionId });
        if (decided.action === 'clear') alert.recovered({ connectionId });
      }
      return result;
    },
  };
}

/** Register the messaging work kinds. The API enqueues them, the worker runs them (the same set in both). */
export function registerMessagingKinds(
  registry: WorkRegistry,
  opts: { clock: Clock; alert: SilenceAlert; silenceWindowMs?: number },
): void {
  registry.register(connectionSilenceKind(opts.clock, () => registry, opts.alert, opts.silenceWindowMs));
}
