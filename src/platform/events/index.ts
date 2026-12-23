// Outbox: thin business events (PADR-005, PADR-016). An event and one work item per subscribed
// consumer are inserted in the business transaction; consumers are idempotent by event ID.
// Restore, migration, import and parameter_change are not event origins: their writes produce change
// entries only (PADR-016 Stage 08), so automations, messages and webhooks never react to them.
import type { Clock } from '../clock/index.ts';
import { sql, type TenantTx } from '../db/index.ts';
import type { Origin } from '../db/schema.ts';
import { enqueue, type WorkRegistry } from '../work/index.ts';

const EVENT_ORIGINS: ReadonlySet<string> = new Set<Origin>([
  'user',
  'integration',
  'automation',
  'assistant',
  'sync',
  'system',
]);

/**
 * Whether a write of this origin may publish a business event. `restore`, `migration`, `import` and
 * `parameter_change` never do (PADR-016 Stage 08), so a module that writes for several origins asks here instead of
 * repeating the list or letting `emit` throw.
 */
export function isEventOrigin(origin: string): origin is Origin {
  return EVENT_ORIGINS.has(origin);
}

export interface EventInput {
  type: string;
  origin: Origin;
  entityType: string;
  entityId: string;
  entityVersion: number | bigint;
  correlationId: string;
  causationId?: string;
  chainDepth?: number;
  /**
   * Small and coded (M9-02): ids and codes only, never free text, a value or personal data (the event is thin,
   * PADR-005). Only the field-changed events use it: the catalogue ids (`<entity>.cf_<32 hex>`) of the fields the
   * update changed. Narrow on purpose: a new key is a deliberate type change, checked against that rule.
   */
  data?: { changedFields?: string[] };
}

export interface Subscription {
  consumer: string; // stable name, used in processed_event
  eventTypes: string[];
  kind: string; // the work kind that runs this consumer
}

export class EventBus {
  readonly #subs: Subscription[] = [];
  readonly registry: WorkRegistry;
  readonly clock: Clock;
  constructor(registry: WorkRegistry, clock: Clock) {
    this.registry = registry;
    this.clock = clock;
  }

  subscribe(s: Subscription): void {
    if (this.#subs.some((x) => x.consumer === s.consumer))
      throw new Error(`consumer ${s.consumer} subscribed twice`);
    this.registry.get(s.kind); // must be a registered kind
    this.#subs.push(s);
  }

  /** Insert the event and its consumer work items in the caller's transaction. */
  async emit(tx: TenantTx, e: EventInput): Promise<string> {
    if (!EVENT_ORIGINS.has(e.origin)) throw new Error(`origin ${e.origin} never emits business events`);
    const r = await tx.db
      .insertInto('platform.business_event')
      .values({
        type: e.type,
        origin: e.origin,
        entity_type: e.entityType,
        entity_id: e.entityId,
        entity_version: e.entityVersion,
        correlation_id: e.correlationId,
        causation_id: e.causationId ?? null,
        chain_depth: e.chainDepth ?? 0,
        // left out when absent, so the column keeps its null default
        data: e.data === undefined ? undefined : JSON.stringify(e.data),
      })
      .returning('id')
      .executeTakeFirstOrThrow();
    for (const s of this.#subs.filter((x) => x.eventTypes.includes(e.type))) {
      await enqueue(tx, this.registry, this.clock, {
        kind: s.kind,
        correlationId: e.correlationId,
        refType: 'business_event',
        refId: r.id,
      });
    }
    return r.id;
  }
}

/** Run a consumer's effect once per event: the processed-event record commits with the effect. */
export async function consumeOnce(
  tx: TenantTx,
  consumer: string,
  eventId: string,
  effect: () => Promise<void>,
): Promise<boolean> {
  const r =
    await sql`insert into platform.processed_event (consumer, event_id) values (${consumer}, ${eventId})
                      on conflict do nothing`.execute(tx.db);
  if (r.numAffectedRows !== 1n) return false;
  await effect();
  return true;
}
