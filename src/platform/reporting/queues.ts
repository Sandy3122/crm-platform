// Operational queues (M7-06; PADR-052 dashboard order, item 1: lists, not rollups; needed on day one): one answer that says,
// for the signed-in viewer, how many items wait in each queue a person must work, how long the oldest has waited, and
// where the list opens. Every queue is a SOURCE: the platform's own (sync attention, leads that need attention, unmapped
// answers, dead items by owner, import review) and any a module registers (a module owns its tables, so it counts them
// itself and the platform never reads them). A source returns nothing for a viewer who may not open that queue, so the
// queue is absent, never a zero. Counts are the number of items the viewer may open: a source applies the same record
// rules as its list. Ids, counts and times only. Read live on the primary: "data as of" is the moment of the read.
import { sql, type TenantTx } from '../db/index.ts';
import type { WorkState } from '../db/schema.ts';
import { countLeadsNeedingAttention } from '../inbound/lead-attention.ts';
import type { Access } from '../policy/index.ts';
import type { WorkRegistry } from '../work/index.ts';

export interface QueueEntry {
  /** a code: what the queue is */
  key: string;
  /** `not_available`: the queue does not exist yet (import review arrives with import tooling), never a fake empty list */
  status: 'ok' | 'not_available';
  count: number | null;
  /** true when the count stopped at a cap: there are at least this many */
  capped: boolean;
  /** when the oldest waiting item arrived or was last touched; null with no items */
  oldestAt: Date | null;
  /** the API path that opens the list (null when no cross-list exists) */
  path: string | null;
}

export interface QueueContext {
  now: Date;
  registry?: WorkRegistry | undefined;
}

export interface QueueSource {
  /** a code; unique among the sources of a server */
  key: string;
  /** the queues of this source the viewer may open (an empty array when none) */
  read(tx: TenantTx, access: Access, ctx: QueueContext): Promise<QueueEntry[]>;
}

const ok = (
  key: string,
  count: number,
  oldestAt: Date | null,
  path: string | null,
  capped = false,
): QueueEntry => ({
  key,
  status: 'ok',
  count,
  capped,
  oldestAt,
  path,
});

const INTEGRATIONS_VIEW = 'integrations.view';
const INTEGRATIONS_MANAGE = 'integrations.manage';
const ATTENTION_LIST = '/v1/integrations/unite/attention?state=open';
const NAMED_ATTENTION = ['needs_attention', 'missing', 'possible_rebooking'] as const;

/** True when the viewer holds the permission for the whole tenant (no Location): how the lists behind these queues gate. */
const tenantWide = async (access: Access, permission: string): Promise<boolean> =>
  (await access.grants()).has(permission);

/**
 * The Unite sync's attention queue: the three kinds the clinic works daily, and every other open kind together. The list
 * it points to needs `integrations.view` for the whole tenant, so the queue does too: a count is never shown for a list the
 * viewer could not open.
 */
export const syncAttentionQueues: QueueSource = {
  key: 'sync_attention',
  async read(tx, access) {
    if (!(await tenantWide(access, INTEGRATIONS_VIEW))) return [];
    const rows = await sql<{ kind: string; n: number; oldest: Date }>`
      select kind, count(*)::int as n, min(created_at) as oldest
      from platform.sync_attention_item where state = 'open' group by kind`.execute(tx.db);
    const tally = new Map<string, { n: number; oldest: Date | null }>();
    for (const r of rows.rows) {
      const key = (NAMED_ATTENTION as readonly string[]).includes(r.kind) ? r.kind : 'sync_other';
      const t = tally.get(key) ?? { n: 0, oldest: null };
      t.n += r.n;
      const at = new Date(r.oldest);
      if (!t.oldest || at < t.oldest) t.oldest = at;
      tally.set(key, t);
    }
    const out: QueueEntry[] = [];
    for (const key of [...NAMED_ATTENTION, 'sync_other']) {
      const t = tally.get(key);
      out.push(
        ok(
          key,
          t?.n ?? 0,
          t?.oldest ?? null,
          key === 'sync_other' ? ATTENTION_LIST : `${ATTENTION_LIST}&kind=${key}`,
        ),
      );
    }
    return out;
  },
};

/** Meta leads and website submissions that have not become a Contact and an Inquiry (tenant-wide, as its list is). */
export const leadAttentionQueue: QueueSource = {
  key: 'lead_attention',
  async read(tx, access, ctx) {
    if (!(await tenantWide(access, INTEGRATIONS_VIEW))) return [];
    const c = await countLeadsNeedingAttention(tx, ctx.now);
    return [ok('lead_attention', c.total, c.oldestReceivedAt, '/v1/integrations/lead-attention')];
  },
};

/** Form answers no field mapping takes (counted across every form; the samples stay in each form's own list). */
export const unmappedAnswersQueue: QueueSource = {
  key: 'unmapped_answers',
  async read(tx, access) {
    if (!(await tenantWide(access, INTEGRATIONS_VIEW))) return [];
    const r = await sql<{ n: number; oldest: Date | null }>`
      select count(*)::int as n, min(created_at) as oldest from inbound.unmapped_answer`.execute(tx.db);
    const x = r.rows[0];
    return [ok('unmapped_answers', x?.n ?? 0, x?.oldest ? new Date(x.oldest) : null, null)];
  },
};

const DEAD_STATES: WorkState[] = ['dead', 'outcome_unknown'];

/**
 * Work items that gave up or whose outcome is unknown, counted by who owns the dead letter, for the owners a tenant can
 * work: the clinic's (`integrations.view`) and the tenant administrator's (`integrations.manage`). The platform's own
 * dead letters, and items of a kind this build does not know, are the platform's to look at and are never in a tenant's
 * answer. No payload; no id is ever listed; the kind never leaves the server.
 */
export const deadItemsQueues: QueueSource = {
  key: 'dead_items',
  async read(tx, access, ctx) {
    if (!(await tenantWide(access, INTEGRATIONS_VIEW))) return [];
    const mayAdmin = await tenantWide(access, INTEGRATIONS_MANAGE);
    const r = await sql<{ kind: string; n: number; oldest: Date | null }>`
      select kind, count(*)::int as n, min(coalesce(finished_at, created_at)) as oldest from platform.work_item
      where state = any(${DEAD_STATES}::text[]) group by kind`.execute(tx.db);
    const byOwner = new Map<string, { n: number; oldest: Date | null }>([
      ['clinic_needs_attention', { n: 0, oldest: null }],
      ['tenant_admin', { n: 0, oldest: null }],
    ]);
    for (const x of r.rows) {
      let owner: string | undefined;
      try {
        owner = ctx.registry?.get(x.kind).deadLetterOwner;
      } catch {
        owner = undefined; // a kind this build does not know
      }
      const t = owner ? byOwner.get(owner) : undefined;
      if (!t) continue; // the platform's own, or unknown: not a tenant's to work
      t.n += x.n;
      if (x.oldest) {
        const at = new Date(x.oldest);
        if (!t.oldest || at < t.oldest) t.oldest = at;
      }
    }
    const clinic = byOwner.get('clinic_needs_attention');
    const admin = byOwner.get('tenant_admin');
    const out = [ok('dead_clinic_needs_attention', clinic?.n ?? 0, clinic?.oldest ?? null, null)];
    if (mayAdmin) out.push(ok('dead_tenant_admin', admin?.n ?? 0, admin?.oldest ?? null, null));
    return out;
  },
};

/** The import review queue arrives with import tooling (M12): said plainly, not shown as an empty list. */
export const importReviewQueue: QueueSource = {
  key: 'import_review',
  async read(_tx, access) {
    if (!(await access.grants()).hasAny('reports.view')) return [];
    return [
      {
        key: 'import_review',
        status: 'not_available',
        count: null,
        capped: false,
        oldestAt: null,
        path: null,
      },
    ];
  },
};

/** The platform's own queue sources, in the order the dashboard shows them. */
export const PLATFORM_QUEUE_SOURCES: QueueSource[] = [
  syncAttentionQueues,
  leadAttentionQueue,
  unmappedAnswersQueue,
  deadItemsQueues,
  importReviewQueue,
];

/** Every queue the viewer may open, from the platform's sources and the modules'. Two sources with one key are a startup error. */
export async function readQueues(
  tx: TenantTx,
  access: Access,
  sources: QueueSource[],
  ctx: QueueContext,
): Promise<QueueEntry[]> {
  const seen = new Set<string>();
  for (const s of sources) {
    if (seen.has(s.key)) throw new Error(`queue source "${s.key}" is registered twice`);
    seen.add(s.key);
  }
  const out: QueueEntry[] = [];
  for (const s of sources) out.push(...(await s.read(tx, access, ctx)));
  return out;
}
