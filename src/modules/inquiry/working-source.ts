// "Working source", a ready-made choice field on leads (M16-08c step 4; PADR-004, 051, 101). An ordinary custom field (key
// `working_source`, normal, filterable, no right of its own) that staff and automations set like any other. Its options are
// the labels of the business's own source list when it is made (or, before the business has one, the list it will start
// with); the business edits them afterwards. It is not the first source: no report by first source reads it, and nothing
// here touches a lead.
//
//  * A field with that key, also an archived or purged one, means "done": a business that archived it never gets it back.
//    So does a field of the business's own named "Working source" under another key: it is not given a second one.
//  * A business that already has the most lead fields allowed gets nothing, and its administrators one notice with a fixed
//    key; the job is then not armed again (the limit counts archived fields too, so it never frees up).
//  * A new business gets it at set-up (`finishTenant`); one made before gets it from one work item
//    (`inquiry.working_source_setup`), armed by the worker's hourly check while it is due, like the tracking set-up.
//  * Safe twice and from two places at once: the one lock of the field definitions, then the checks.
//  * The id is the same in every business, so a move finds the exported field here and the target takes it (restore
//    sinks.ts); a restored business keeps its own.
//  * Origin `parameter_change`: audit rows only; no business event, no change-feed entry, no automation starts.
import { createHash } from 'node:crypto';
import { audit } from '../../platform/audit/index.ts';
import type { Clock } from '../../platform/clock/index.ts';
import { sql, type TenantTx } from '../../platform/db/index.ts';
import {
  type Actor,
  createFieldDefinition,
  lockFieldDefinitions,
  MAX_FIELDS_PER_ENTITY,
  MAX_OPTIONS,
} from '../../platform/fields/index.ts';
import { platformPermissions } from '../../platform/policy/index.ts';
import { lifecycleLock } from '../../platform/tenancy/lifecycle-lock.ts';
import { clearingStandingIn } from '../../platform/tenancy/suspension.ts';
import { enqueue, type WorkKind, type WorkRegistry } from '../../platform/work/index.ts';
import { DEFAULT_INQUIRY_TEMPLATE } from './commands.ts';

export const WORKING_SOURCE_KEY = 'working_source';
export const WORKING_SOURCE_LABEL = 'Working source';
export const WORKING_SOURCE_KIND = 'inquiry.working_source_setup';
/** the fixed code and key of the one notice when the business has no room for the field */
export const WORKING_SOURCE_LIMIT_NOTICE = 'inquiry.working_source_field_limit';
const ENTITY = 'inquiry';
const DEDUPE_KEY = 'working_source_setup';
const DAY_MS = 86_400_000;
/** labels as the business sees them: no case, no outer spaces */
const SAME_LABEL = WORKING_SOURCE_LABEL.toLowerCase();

/** The field's id, the same in every business: a UUID of version 8 (made by us) from SHA-256. */
export const WORKING_SOURCE_FIELD_ID = ((): string => {
  const h = createHash('sha256').update(`ready_made_field:${ENTITY}:${WORKING_SOURCE_KEY}`).digest('hex');
  const variant = ((Number.parseInt(h.charAt(16), 16) & 0x3) | 0x8).toString(16);
  return `${h.slice(0, 8)}-${h.slice(8, 12)}-8${h.slice(13, 16)}-${variant}${h.slice(17, 20)}-${h.slice(20, 32)}`;
})();

/** What a run found: the field made now, already there (or the business's own), or no room. */
export type WorkingSourceOutcome = 'added' | 'present' | 'field_limit';

/** The admin notice (the composition root injects the Task module's sink; this module cannot import it). */
export type WorkingSourceNotice = (
  tx: TenantTx,
  notice: { code: string; key: string; correlationId?: string },
) => Promise<void>;

/** The options: the business's own source labels in their order, without empty or repeated ones, at most MAX_OPTIONS. */
export function workingSourceOptions(labels: readonly string[]): { label: string }[] {
  const seen = new Set<string>();
  const out: { label: string }[] = [];
  for (const raw of labels) {
    const label = raw.trim();
    const same = label.toLowerCase();
    if (label === '' || seen.has(same)) continue;
    seen.add(same);
    out.push({ label });
    if (out.length === MAX_OPTIONS) break;
  }
  return out;
}

async function sourceLabels(tx: TenantTx): Promise<string[]> {
  const rows = await tx.db
    .selectFrom('inquiry.source')
    .select('label')
    .where('retired_at', 'is', null)
    .orderBy('id')
    .execute();
  return rows.map((r) => r.label);
}

/** Whether it is done (the key, or the business's own field of that name) and how many lead fields there are. */
async function standing(tx: TenantTx): Promise<{ done: boolean; count: number }> {
  const rows = await tx.db
    .selectFrom('platform.field_definition')
    .select(['key', 'label'])
    .where('entity_type', '=', ENTITY)
    .execute();
  const done = rows.some((r) => r.key === WORKING_SOURCE_KEY || r.label.trim().toLowerCase() === SAME_LABEL);
  return { done, count: rows.length };
}

/**
 * Make the field when the business has none; answers what it found. With no room, `notify` tells the administrators once
 * (the fixed key makes a repeat the same Task). The caller has checked the tenant may be written to (set-up or the job).
 */
export async function ensureWorkingSourceField(
  tx: TenantTx,
  clock: Clock,
  actor: Actor,
  notify?: WorkingSourceNotice,
): Promise<WorkingSourceOutcome> {
  await lockFieldDefinitions(tx, ENTITY);
  const s = await standing(tx);
  if (s.done) return 'present';
  if (s.count >= MAX_FIELDS_PER_ENTITY) {
    if (!notify) throw new Error('working source: the admin notice is not wired');
    await notify(tx, {
      code: WORKING_SOURCE_LIMIT_NOTICE,
      key: WORKING_SOURCE_LIMIT_NOTICE,
      correlationId: actor.correlationId,
    });
    await audit(tx, {
      ...actor,
      action: 'inquiry.working_source_not_added',
      data: { origin: 'parameter_change', reason: 'field_limit', count: s.count },
    });
    return 'field_limit';
  }
  const own = await sourceLabels(tx);
  const options = workingSourceOptions(own);
  const def = await createFieldDefinition(tx, clock, platformPermissions(), actor, {
    id: WORKING_SOURCE_FIELD_ID,
    entityType: ENTITY,
    key: WORKING_SOURCE_KEY,
    label: WORKING_SOURCE_LABEL,
    type: 'choice',
    permission: null,
    classification: 'normal',
    filterable: true,
    options:
      options.length > 0
        ? options
        : workingSourceOptions(DEFAULT_INQUIRY_TEMPLATE.sources.map((x) => x.label)),
  });
  await audit(tx, {
    ...actor,
    action: 'inquiry.working_source_added',
    entityType: 'field_definition',
    entityId: def.id,
    data: { origin: 'parameter_change', options: def.options.length },
  });
  return 'added';
}

/**
 * The worker's hourly call for each runnable tenant: arms the job while the business has no such field and has room for
 * it, or has never had a run that answered (so a full business gets its one notice, and then no more work items).
 */
export async function ensureWorkingSourceSetup(
  tx: TenantTx,
  registry: WorkRegistry,
  clock: Clock,
  correlationId: string,
): Promise<boolean> {
  const dayAgo = new Date(clock.now().getTime() - DAY_MS);
  const r = await sql<{ due: boolean }>`
    with f as (
      select count(*) as n,
             bool_or(key = ${WORKING_SOURCE_KEY} or lower(btrim(label)) = ${SAME_LABEL}) as done
        from platform.field_definition where entity_type = ${ENTITY}
    )
    select not coalesce(f.done, false)
       and (f.n < ${MAX_FIELDS_PER_ENTITY}
            or not exists (select 1 from platform.work_item where kind = ${WORKING_SOURCE_KIND} and state = 'done'))
       and not exists (select 1 from platform.work_item
                        where kind = ${WORKING_SOURCE_KIND} and state = 'dead' and claimed_at > ${dayAgo}) as due
      from f`.execute(tx.db);
  if (!r.rows[0]?.due) return false;
  await enqueue(tx, registry, clock, { kind: WORKING_SOURCE_KIND, correlationId, dedupeKey: DEDUPE_KEY });
  return true;
}

export function workingSourceSetupKind(deps: { clock: Clock; notifyAdmins?: WorkingSourceNotice }): WorkKind {
  return {
    name: WORKING_SOURCE_KIND,
    // one row in the tenant's own tables, no vendor call
    pool: 'd',
    priority: 3,
    orderingKey: 'none',
    expiry: { kind: 'never', reason: 'a late run makes the same field, or finds it there' },
    pause: { maintenance: 'hold', suspended: 'hold' },
    retry: { maxAttempts: 8, baseDelayMs: 30_000, maxDelayMs: 15 * 60_000 },
    leaseMs: 60_000,
    timeoutMs: 30_000,
    deadLetterOwner: 'platform_operations',
    handler: async (ctx) => {
      const { correlationId } = await ctx.details();
      const ran = await ctx.inTenant(async (tx) => {
        // a restore or a move holds this lock; maintenance, a moved-out or a leaving business: nothing
        await lifecycleLock(tx, ctx.item.tenantId, 'shared');
        if ((await clearingStandingIn(tx)) !== 'normal') return false;
        if (!(await ctx.stillClaimedIn(tx))) return true; // the pool records "fenced"
        await ensureWorkingSourceField(
          tx,
          deps.clock,
          { actorType: 'system', actorId: null, correlationId },
          deps.notifyAdmins,
        );
        await ctx.completeIn(tx);
        return true;
      });
      // the hourly check arms a fresh item once the business is open again
      return ran ? { status: 'done' } : { status: 'dropped', reason: 'tenant_paused' };
    },
  };
}
