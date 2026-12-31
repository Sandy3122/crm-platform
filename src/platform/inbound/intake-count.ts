// Counts of lead attempts that never got an inbox row (M15-L2; PADR-106): a website form's spam drops (`honeypot`, `too_fast`), its
// rate limit and `not_identified`, and an incoming webhook's refusals (`wrong_secret`, `paused`, `too_large`). Per owner, reason
// code and hour, in inbound.intake_count; ids, codes and counts only, never a value.
// A bot wave must not cost one database write per request: the counts are added up in memory per business and written every 30
// seconds (and when the server closes), one tenant transaction per business with one upsert per key. A crash loses at most the
// last 30 seconds of counts (accepted in PADR-106). Below schema 109 nothing is written. Each write also arms the business's
// hosted-answers purge, which deletes counts older than 90 days.
import type { Clock } from '../clock/index.ts';
import { type Database, sql } from '../db/index.ts';
import type { WorkRegistry } from '../work/index.ts';
import { scheduleHostedAnswersPurge } from './hosted-purge.ts';
import { leadLogReady } from './lead-outcome.ts';

export const INTAKE_FLUSH_MS = 30_000;
const HOUR_MS = 3_600_000;
/** at most this many keys are kept in memory per business between two writes (more are dropped: they are counts of a flood) */
const MAX_KEYS_PER_TENANT = 500;
const REASON = /^[a-z][a-z0-9_]{0,39}$/;
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export type IntakeOwnerKind = 'hosted_form' | 'lead_source';

export interface IntakeCounter {
  /** one refused or dropped attempt; never throws, never waits */
  add(tenantId: string, ownerKind: IntakeOwnerKind, ownerId: string, reason: string): void;
  /** writes what is held now (the timer and the close call it) */
  flush(): Promise<void>;
  /** stops the timer and writes what is held */
  close(): Promise<void>;
}

export function createIntakeCounter(deps: {
  db: Database;
  clock: Clock;
  registry?: WorkRegistry;
  /** told when a business's counts could not be written (its id only) */
  onError?: (tenantId: string) => void;
  /** default true; tests turn the timer off and call flush */
  timer?: boolean;
}): IntakeCounter {
  let held = new Map<string, Map<string, number>>();
  let flushing: Promise<void> = Promise.resolve();

  const writeTenant = async (tenantId: string, counts: Map<string, number>): Promise<void> => {
    await deps.db.withTenant(tenantId, async (tx) => {
      if (!(await leadLogReady(tx))) return;
      for (const [key, n] of counts) {
        const [kind, owner, reason, hour] = key.split('|') as [string, string, string, string];
        await sql`
          insert into inbound.intake_count (owner_kind, owner_id, reason, hour, count)
          values (${kind}, ${owner}::uuid, ${reason}, ${new Date(Number(hour))}, ${n})
          on conflict (tenant_id, owner_kind, owner_id, reason, hour)
          do update set count = inbound.intake_count.count + excluded.count`.execute(tx.db);
      }
      if (deps.registry) await scheduleHostedAnswersPurge(tx, deps.registry, deps.clock, 'intake-count');
    });
  };

  const flush = (): Promise<void> => {
    flushing = flushing.then(async () => {
      if (held.size === 0) return;
      const now = held;
      held = new Map();
      for (const [tenantId, counts] of now)
        try {
          await writeTenant(tenantId, counts);
        } catch {
          deps.onError?.(tenantId);
        }
    });
    return flushing;
  };

  const timer =
    deps.timer === false
      ? undefined
      : setInterval(() => {
          void flush();
        }, INTAKE_FLUSH_MS);
  timer?.unref();

  return {
    add(tenantId, ownerKind, ownerId, reason) {
      if (!UUID.test(tenantId) || !UUID.test(ownerId) || !REASON.test(reason)) return;
      const hour = Math.floor(deps.clock.now().getTime() / HOUR_MS) * HOUR_MS;
      const key = `${ownerKind}|${ownerId.toLowerCase()}|${reason}|${hour}`;
      let counts = held.get(tenantId);
      if (!counts) {
        counts = new Map();
        held.set(tenantId, counts);
      }
      const cur = counts.get(key);
      if (cur === undefined && counts.size >= MAX_KEYS_PER_TENANT) return;
      counts.set(key, (cur ?? 0) + 1);
    },
    flush,
    async close() {
      if (timer) clearInterval(timer);
      await flush();
    },
  };
}
