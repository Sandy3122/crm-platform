// Operations watch of a Unite connection (PADR-046 health bullets; M3-10): one work item per connection, pool (b),
// every five minutes.
//   * absence of success: a bound Location whose NEAR window has had no complete snapshot for 30 minutes raises ONE
//     alert (not one per poll); when snapshots return, the alert clears;
//   * after a restore (M12-02b): a Location whose first, quiet polls have not all completed a day after the reopening;
//   * the daily contract check: the sandbox-style shape check of the endpoints the adapter relies on (clinics,
//     doctors, a tiny appointment window); a changed shape is an alert, an auth failure makes the connection unhealthy.
// Alerts carry ids and codes only (a log line with an allow-listed field set, and a counter): never a name, a PIN or a URL.
import type { Clock } from '../clock/index.ts';
import { sql, type TenantTx } from '../db/index.ts';
import { uuidv7 } from '../ids.ts';
import type { BoundLogger, Logger, MetricsRegistry } from '../log/index.ts';
import { enqueue, type Outcome, type Pool, type WorkKind, type WorkRegistry } from '../work/index.ts';
import { quietTooLong } from './after-restore.ts';
import { readBothLists, type UniteApi } from './api.ts';
import { UniteRequestError } from './http.ts';
import { PacerBusy, paced, type UniteConnectionRef, UniteNotConfigured } from './poll.ts';
import { type SyncSchedule, silenceLimitMs } from './schedule.ts';
import {
  UniteAuthError,
  UniteOversizedError,
  UnitePartialResponseError,
  UniteShapeError,
  UniteTimeoutError,
} from './simulator.ts';
import { localParts } from './windows.ts';

export const UNITE_WATCH_KIND = 'unite.watch';
export const WATCH_EVERY_MS = 5 * 60_000;
export const ABSENCE_AFTER_MS = 30 * 60_000;
export const CONTRACT_CHECK_EVERY_MS = 24 * 60 * 60_000;

export interface WatchAlerts {
  absenceOfSuccess(i: { tenantId: string; connectionId: string; locationId: string; minutes: number }): void;
  absenceCleared(i: { tenantId: string; connectionId: string; locationId: string }): void;
  contractCheck(i: { tenantId: string; connectionId: string; ok: boolean; code: string | null }): void;
  /** M12-02b: a Location is still corrected quietly a day after its restored clinic was reopened */
  quietTooLong(i: { tenantId: string; locationId: string; hours: number }): void;
}

export interface WatchDeps {
  clock: Clock;
  apiFor(conn: UniteConnectionRef, tenantId?: string): UniteApi | Promise<UniteApi>;
  alerts?: WatchAlerts;
  pacerGapMs?: number;
}

export function enqueueWatch(
  tx: TenantTx,
  registry: WorkRegistry,
  clock: Clock,
  connectionId: string,
  notBefore: Date = clock.now(),
): Promise<string | null> {
  return enqueue(tx, registry, clock, {
    kind: UNITE_WATCH_KIND,
    orderingKey: `unite:watch:${connectionId}`,
    dedupeKey: `${UNITE_WATCH_KIND}:${connectionId}`,
    refType: 'unite_connection',
    refId: connectionId,
    notBefore,
    correlationId: uuidv7(),
  });
}

/**
 * The worker's hourly call for each runnable tenant: an active connection with a bound Location and no watch waiting or running
 * gets it back. Its item adds up failures over months and can die, and a silent Unite would then go unnoticed. Answers how many.
 */
export async function ensureUniteWatches(
  tx: TenantTx,
  registry: WorkRegistry,
  clock: Clock,
): Promise<number> {
  const r = await sql<{ id: string }>`
    select c.id from platform.unite_connection c
     where c.state = 'active'
       and exists (select 1 from platform.location_booking_connection b
                    where b.unite_connection_id = c.id and b.state = 'active')
       and not exists (select 1 from platform.work_item w
                        where w.kind = ${UNITE_WATCH_KIND} and w.ref_id = c.id and w.state in ('ready', 'claimed'))
     order by c.id`.execute(tx.db);
  for (const { id } of r.rows) await enqueueWatch(tx, registry, clock, id);
  return r.rows.length;
}

/** The alerts as the platform logs and counts them: event codes, ids and short codes only (PADR-059). */
export function createUniteAlerts(o: { logger: Logger; metrics: MetricsRegistry }): WatchAlerts & {
  massAbsence: (i: {
    tenantId: string;
    connectionId: string;
    locationId: string;
    window: string;
    previous: number;
    missing: number;
  }) => void;
  windowFailed: (i: {
    tenantId: string;
    connectionId: string;
    locationId: string;
    window: string;
    code: string;
    failures: number;
  }) => void;
  erasureUnchecked: (i: { tenantId: string; connectionId: string; count: number }) => void;
} {
  const counter = o.metrics.counter('unite_alerts_total', ['kind']);
  const log = (tenantId: string): BoundLogger => o.logger.with({ tenantId, correlationId: uuidv7() });
  return {
    massAbsence: (i) => {
      counter.inc({ kind: 'mass_absence' });
      log(i.tenantId).warn('unite.mass_absence', {
        ref_type: 'unite_connection',
        ref_id: i.connectionId,
        count: i.missing,
      });
    },
    windowFailed: (i) => {
      counter.inc({ kind: i.code === 'auth' ? 'connection_unhealthy' : 'window_failed' });
      log(i.tenantId).warn(i.code === 'auth' ? 'unite.connection_unhealthy' : 'unite.window_failed', {
        ref_type: 'unite_connection',
        ref_id: i.connectionId,
        reason_code: i.code,
        count: i.failures,
      });
    },
    erasureUnchecked: (i) => {
      counter.inc({ kind: 'erasure_unchecked' });
      log(i.tenantId).error('unite.held_without_erasure_key', {
        ref_type: 'unite_connection',
        ref_id: i.connectionId,
        reason_code: 'fingerprint_key_missing',
        count: i.count,
      });
    },
    absenceOfSuccess: (i) => {
      counter.inc({ kind: 'absence_of_success' });
      log(i.tenantId).error('unite.absence_of_success', {
        ref_type: 'location',
        ref_id: i.locationId,
        count: i.minutes,
      });
    },
    absenceCleared: (i) => {
      counter.inc({ kind: 'absence_cleared' });
      log(i.tenantId).info('unite.absence_cleared', { ref_type: 'location', ref_id: i.locationId });
    },
    quietTooLong: (i) => {
      counter.inc({ kind: 'quiet_after_restore' });
      log(i.tenantId).error('unite.quiet_after_restore', {
        ref_type: 'location',
        ref_id: i.locationId,
        count: i.hours,
      });
    },
    contractCheck: (i) => {
      counter.inc({ kind: i.ok ? 'contract_ok' : 'contract_failed' });
      if (!i.ok)
        log(i.tenantId).error('unite.contract_check_failed', {
          ref_type: 'unite_connection',
          ref_id: i.connectionId,
          reason_code: i.code ?? 'unknown',
        });
    },
  };
}

const POOL: Pool = 'b';

export function uniteWatchKind(deps: WatchDeps): WorkKind {
  return {
    name: UNITE_WATCH_KIND,
    pool: POOL,
    priority: 2,
    orderingKey: 'required',
    expiry: { kind: 'never', reason: 'the watch looks at the current state: a late run is still right' },
    // PADR-098: the confirmation sweep keeps running while the tenant is suspended (Unite reads only)
    pause: { maintenance: 'hold', suspended: 'run' },
    retry: { maxAttempts: 10, baseDelayMs: 5_000, maxDelayMs: 5 * 60_000 },
    leaseMs: 120_000,
    timeoutMs: 90_000,
    deadLetterOwner: 'clinic_needs_attention',
    handler: async (ctx): Promise<Outcome> => {
      const d = await ctx.details();
      if (d.refType !== 'unite_connection' || !d.refId) return { status: 'dead', errorCode: 'bad_work_item' };
      const connectionId = d.refId;
      const now = deps.clock.now();
      const tenantId = ctx.item.tenantId;
      const next = (): Outcome => ({
        status: 'reschedule',
        notBefore: new Date(deps.clock.now().getTime() + WATCH_EVERY_MS),
      });

      const conn = await ctx.inTenant(
        async (tx) =>
          (
            await sql<{
              id: string;
              environment: 'sandbox' | 'production';
              credential_ref: string;
              state: string;
              health: string;
              last_contract_check_at: Date | null;
              sync_mode: SyncSchedule['mode'];
              sync_times: string[];
              sync_days: number[];
            }>`select id, environment, credential_ref, state, health, last_contract_check_at,
                      sync_mode, sync_times, sync_days
               from platform.unite_connection where id = ${connectionId}`.execute(tx.db)
          ).rows[0],
      );
      if (!conn) return { status: 'dead', errorCode: 'connection_not_found' };
      if (conn.state !== 'active') return { status: 'dropped', reason: 'disabled' };

      // 1. absence of success per bound Location (the near window is the one that must keep succeeding)
      const rows = await ctx.inTenant(
        async (tx) =>
          (
            await sql<{
              id: string;
              location_id: string;
              last_complete_at: Date | null;
              next_due_at: Date;
              success_alert_at: Date | null;
            }>`
            select w.id, w.location_id, w.last_complete_at, w.next_due_at, w.success_alert_at
              from platform.unite_window_state w
              join platform.location_booking_connection b
                on b.location_id = w.location_id and b.unite_connection_id = w.unite_connection_id and b.state = 'active'
             where w.unite_connection_id = ${connectionId} and w.window_kind = 'near'`.execute(tx.db)
          ).rows,
      );
      // How long without a complete snapshot is normal depends on the schedule: 30 minutes when the connection keeps in
      // step all day, the longest planned gap plus 30 minutes at set times, and never an alert when it is manual.
      const silenceLimit = silenceLimitMs(
        { mode: conn.sync_mode, times: conn.sync_times, days: conn.sync_days },
        ABSENCE_AFTER_MS,
      );
      // a paused or unhealthy connection is already shown as such: the absence alert is for a connection that should work
      if (conn.health === 'healthy' && silenceLimit !== null) {
        for (const w of rows) {
          // "since": the last complete snapshot, or (never had one) when the window first became due
          const since = new Date(w.last_complete_at ?? w.next_due_at);
          const silentMs = now.getTime() - since.getTime();
          if (silentMs >= silenceLimit && !w.success_alert_at) {
            await ctx.inTenant((tx) =>
              sql`update platform.unite_window_state set success_alert_at = ${now} where id = ${w.id}`.execute(
                tx.db,
              ),
            );
            deps.alerts?.absenceOfSuccess({
              tenantId,
              connectionId,
              locationId: w.location_id,
              minutes: Math.floor(silentMs / 60_000),
            });
          } else if (silentMs < silenceLimit && w.success_alert_at) {
            await ctx.inTenant((tx) =>
              sql`update platform.unite_window_state set success_alert_at = null where id = ${w.id}`.execute(
                tx.db,
              ),
            );
            deps.alerts?.absenceCleared({ tenantId, connectionId, locationId: w.location_id });
          }
        }
      }

      // a restored clinic: Locations whose first polls after the reopening have still not all completed (also while the
      // connection is paused or refused: nobody is told of a change until then)
      const quiet = await ctx.inTenant((tx) =>
        quietTooLong(
          tx,
          rows.map((w) => w.location_id),
          now,
        ),
      );
      for (const q of quiet) deps.alerts?.quietTooLong({ tenantId, ...q });

      // 2. the daily contract check (not while the connection is held: nothing is asked of Unite then)
      const due =
        !conn.last_contract_check_at ||
        now.getTime() - new Date(conn.last_contract_check_at).getTime() >= CONTRACT_CHECK_EVERY_MS;
      // (a manual connection is asked nothing until someone presses "Sync now": no daily check either)
      if (due && conn.health === 'healthy' && rows.length > 0 && conn.sync_mode !== 'manual') {
        const ref: UniteConnectionRef = {
          id: conn.id,
          environment: conn.environment,
          credentialRef: conn.credential_ref,
        };
        let api: UniteApi;
        try {
          const got = deps.apiFor(ref, tenantId);
          // never `await` a client itself: a proxied one would be taken for a promise
          api = got instanceof Promise ? await got : got;
        } catch (e) {
          if (e instanceof UniteNotConfigured) return next();
          throw e;
        }
        const clinic = await ctx.inTenant(
          async (tx) =>
            (
              await sql<{ external_clinic_id: string; time_zone: string }>`
              select b.external_clinic_id, l.time_zone from platform.location_booking_connection b
                join platform.location l on l.tenant_id = b.tenant_id and l.id = b.location_id
               where b.unite_connection_id = ${connectionId} and b.state = 'active' limit 1`.execute(tx.db)
            ).rows[0],
        );
        if (clinic) {
          const pace = { nextAt: 0 };
          const p = localParts(now, clinic.time_zone);
          let code: string | null = null;
          try {
            await paced(ctx, deps, conn.id, pace, () => api.getClinics());
            await paced(ctx, deps, conn.id, pace, () => api.getDoctors(clinic.external_clinic_id));
            // both lists: the check must see the shape of each (the cancelled list is a separate call)
            await readBothLists(
              api,
              clinic.external_clinic_id,
              `${p.date} 00:00`,
              `${p.date} 23:59`,
              (read) => paced(ctx, deps, conn.id, pace, read),
            );
          } catch (e) {
            if (e instanceof PacerBusy)
              return { status: 'reschedule', notBefore: new Date(deps.clock.now().getTime() + 1_000) };
            code =
              e instanceof UniteAuthError
                ? 'auth'
                : e instanceof UniteShapeError || e instanceof UnitePartialResponseError
                  ? 'shape'
                  : e instanceof UniteTimeoutError
                    ? 'timeout'
                    : e instanceof UniteOversizedError
                      ? 'oversized'
                      : e instanceof UniteRequestError
                        ? 'request_failed'
                        : null;
            if (code === null) throw e;
          }
          const at = deps.clock.now();
          await ctx.inTenant((tx) =>
            sql`update platform.unite_connection
                   set last_contract_check_at = ${at}, last_contract_check_ok = ${code === null},
                       health = case when ${code === 'auth'} then 'unhealthy' else health end,
                       version = version + 1, updated_at = ${at}
                 where id = ${connectionId}`.execute(tx.db),
          );
          deps.alerts?.contractCheck({ tenantId, connectionId, ok: code === null, code });
        }
      }
      return next();
    },
  };
}
