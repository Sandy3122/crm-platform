// "Working source", a ready-made choice field on leads (M16-08c step 4; PADR-004, 051, 101). An ordinary custom field (key
// `working_source`, normal, filterable, no right of its own) that staff and automations set like any other. Its options are
// the labels of the business's own source list when it is made (or, before it has one, the list it starts with); the
// business edits them afterwards. It is not the first source: no report by first source reads it, nothing here touches a lead.
//
//  * Only a business that has at least one lead gets it, from one work item (`inquiry.working_source_setup`) that the
//    worker's hourly check arms. Not at set-up: a move goes only into a new and empty business (restore/run.ts,
//    refuseUsedTarget: a lead there refuses the move), so the target never has the field before the load; after it the
//    business's own field is there, or the job makes one.
//  * "Done" is ONE rule (`workingSourceStanding`), used by the check and the job alike: a lead field with the key in any
//    status (archived ones too: a business that archived it never gets it back), or the business's own lead field with
//    that label, without regard to spaces and capitals.
//  * A business with the most lead fields allowed gets nothing and its administrators one notice (fixed key); that run ends
//    `dropped` with `field_limit`, and the check arms again only once it has room. After any other finished run nothing is
//    armed again.
//  * Safe twice and from two places at once: the one lock of the field definitions, then the checks.
//  * Origin `parameter_change`: audit rows only; no business event, no change-feed entry, no automation starts.
import { audit } from '../../platform/audit/index.ts';
import type { Clock } from '../../platform/clock/index.ts';
import type { TenantTx } from '../../platform/db/index.ts';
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
/** the reason a run that found no room ends with; the check arms again only once there is room */
const FULL = 'field_limit';
/** a label as the business sees it: every run of spaces, tabs and invisible signs is one space, none outside, no capitals */
const sameLabel = (label: string): string =>
  label
    .normalize('NFKC')
    .replace(/(?:\s|\u200b|\u200c|\u200d|\ufeff)+/gu, ' ')
    .trim()
    .toLowerCase();

/** What a run found: the field made now, already there (or the business's own), no room, or no lead yet. */
export type WorkingSourceOutcome = 'added' | 'present' | 'field_limit' | 'no_lead';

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

export interface WorkingSourceStanding {
  /** the business has at least one lead */
  hasLead: boolean;
  /** the field is there (the key, any status) or the business has its own of that name */
  done: boolean;
  /** lead fields, archived and purged ones included (the limit counts them all) */
  count: number;
}

/** The one rule for "due" and "done", read the same way by the hourly check and by the job. */
export async function workingSourceStanding(tx: TenantTx): Promise<WorkingSourceStanding> {
  const lead = await tx.db.selectFrom('inquiry.inquiry').select('id').limit(1).executeTakeFirst();
  const rows = await tx.db
    .selectFrom('platform.field_definition')
    .select(['key', 'label'])
    .where('entity_type', '=', ENTITY)
    .execute();
  const label = sameLabel(WORKING_SOURCE_LABEL);
  return {
    hasLead: lead !== undefined,
    done: rows.some((r) => r.key === WORKING_SOURCE_KEY || sameLabel(r.label) === label),
    count: rows.length,
  };
}

/**
 * Make the field when the business has none; answers what it found. With no room, `notify` tells the administrators once
 * (the fixed key makes a repeat the same Task). The caller (the job) has checked the tenant may be written to.
 */
export async function ensureWorkingSourceField(
  tx: TenantTx,
  clock: Clock,
  actor: Actor,
  notify?: WorkingSourceNotice,
): Promise<WorkingSourceOutcome> {
  await lockFieldDefinitions(tx, ENTITY);
  const s = await workingSourceStanding(tx);
  if (!s.hasLead) return 'no_lead';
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
      data: { origin: 'parameter_change', reason: FULL, count: s.count },
    });
    return 'field_limit';
  }
  const own = await sourceLabels(tx);
  const options = workingSourceOptions(own);
  const def = await createFieldDefinition(tx, clock, platformPermissions(), actor, {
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
 * The worker's hourly call for each runnable tenant: arms the job for a business with a lead and without the field, unless a
 * run has finished already (or found no room, and there is still none), or one died in the last day (platform operations
 * look at it first). A waiting item takes the new one's place (the dedupe key).
 */
export async function ensureWorkingSourceSetup(
  tx: TenantTx,
  registry: WorkRegistry,
  clock: Clock,
  correlationId: string,
): Promise<boolean> {
  const s = await workingSourceStanding(tx);
  if (!s.hasLead || s.done) return false;
  const dayAgo = new Date(clock.now().getTime() - DAY_MS);
  const runs = await tx.db
    .selectFrom('platform.work_item')
    .select(['state', 'last_error_code', 'claimed_at'])
    .where('kind', '=', WORKING_SOURCE_KIND)
    .where('state', 'in', ['done', 'dropped', 'dead'])
    .execute();
  if (runs.some((r) => r.state === 'done')) return false;
  if (
    s.count >= MAX_FIELDS_PER_ENTITY &&
    runs.some((r) => r.state === 'dropped' && r.last_error_code === FULL)
  )
    return false;
  if (runs.some((r) => r.state === 'dead' && r.claimed_at !== null && r.claimed_at > dayAgo)) return false;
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
      const ran = await ctx.inTenant(
        async (tx): Promise<'done' | 'tenant_paused' | 'no_lead' | typeof FULL> => {
          // a restore or a move holds this lock; maintenance, a moved-out or a leaving business: nothing
          await lifecycleLock(tx, ctx.item.tenantId, 'shared');
          if ((await clearingStandingIn(tx)) !== 'normal') return 'tenant_paused';
          if (!(await ctx.stillClaimedIn(tx))) return 'done'; // the pool records "fenced"
          const outcome = await ensureWorkingSourceField(
            tx,
            deps.clock,
            { actorType: 'system', actorId: null, correlationId },
            deps.notifyAdmins,
          );
          // no lead (any more) or no room: not a finished run, so the check can arm again (with room, for a full one); the
          // notice is written here and has a fixed key, so a second run makes the same Task
          if (outcome === 'no_lead' || outcome === FULL) return outcome;
          await ctx.completeIn(tx);
          return 'done';
        },
      );
      // paused or without a lead: the hourly check arms a fresh item once the business is open again or has a lead
      return ran === 'done' ? { status: 'done' } : { status: 'dropped', reason: ran };
    },
  };
}
