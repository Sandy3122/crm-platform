// Automatic sharing of new chats (M15-IX group A, IX-2; owner decisions 2027-01-01). A rule per Location: `off`, or
// `round_robin` among the people who may see the Location (optionally only one team's members) and are available.
//
//  * Queued in the SAME transaction that records a NEW thread's first inbound message (commands.ts, recordInboundMessage): one
//    `conversation.auto_assign` item per thread (ordering key and dedupe key = the thread id; ids only in the item).
//  * The item never overrides a person's choice: a thread that has a person when the item runs is left alone. It reads the rule
//    when it runs, so a rule switched off meanwhile shares nothing.
//  * The turn: the rule of workflow-assign.ts ("assigned longest ago goes first"), read from conversation.auto_assign_turn
//    (one row per person and Location, written with each assignment; the audit row `conversation.auto_assigned` stays the
//    record): a person never picked goes before anyone, then the one picked longest ago, ties to fewer turns and then the
//    lower id. One pick at a time per Location (an advisory lock), and the thread is locked and read
//    again under it, so two items can never both take a thread or the same turn.
//  * Who may take a turn: an active staff Membership (never an operator) in good standing (isMembershipActive, locked), with
//    `conversations.view` at the thread's Location (asked of the one permission point), available (no row = available), and
//    with a team rule a member of that team. Nobody: the thread stays unassigned and a metric counts it (no personal data).
//  * The write is fenced by the attempt: the assignment and completeIn are in one transaction, so a worker that lost its claim
//    rolls its assignment back.

import { audit } from '../../platform/audit/index.ts';
import type { Clock } from '../../platform/clock/index.ts';
import { sql, type TenantTx } from '../../platform/db/index.ts';
import type { AutoAssignMode } from '../../platform/db/schema.ts';
import { ProblemError } from '../../platform/http/problems.ts';
import { isMembershipActive } from '../../platform/identity/index.ts';
import { isUuid } from '../../platform/ids.ts';
import type { Logger, MetricsRegistry } from '../../platform/log/index.ts';
import { loadGrants, type PermissionCatalogue } from '../../platform/policy/index.ts';
import type { Outcome, WorkKind, WorkRegistry } from '../../platform/work/index.ts';
import { AUTO_ASSIGN_KIND } from './auto-assign-queue.ts';
import { type ConversationCtx, log } from './commands.ts';

export { AUTO_ASSIGN_KIND, autoAssignRegistered, enqueueAutoAssign } from './auto-assign-queue.ts';
export const AUTO_ASSIGN_AUDIT_ACTION = 'conversation.auto_assigned';
const DAY_MS = 86_400_000;

export interface AutoAssignAlert {
  /** a new chat nobody could take (ids and a code only) */
  noAssignee(info: { tenantId: string; workItemId: string }): void;
}

export function autoAssignAlert(logger: Logger, metrics: MetricsRegistry): AutoAssignAlert {
  const none = metrics.counter('conversation_auto_assign_no_assignee_total');
  return {
    noAssignee({ tenantId, workItemId }) {
      none.inc();
      logger.with({ tenantId, correlationId: workItemId }).info('conversation.auto_assign_no_assignee', {
        ref_type: 'work_item',
        ref_id: workItemId,
        reason_code: 'no_assignee',
      });
    },
  };
}

// ---- rules and availability -----------------------------------------------------------------------------------------------------

export interface AutoAssignRule {
  locationId: string;
  mode: AutoAssignMode;
  teamId: string | null;
}

/** Every Location of the business with its rule (a Location with none is `off`), in Location id order. */
export async function listAutoAssignRules(tx: TenantTx): Promise<AutoAssignRule[]> {
  const locations = await tx.db.selectFrom('platform.location').select('id').orderBy('id').execute();
  const rules = await tx.db.selectFrom('conversation.auto_assign_rule').selectAll().execute();
  const by = new Map(rules.map((r) => [r.location_id, r]));
  return locations.map((l) => {
    const r = by.get(l.id);
    return { locationId: l.id, mode: r?.mode ?? 'off', teamId: r?.team_id ?? null };
  });
}

/** Sets a Location's rule. Another business's Location or team is unknown (404). */
export async function setAutoAssignRule(
  c: ConversationCtx,
  locationId: string,
  input: { mode: unknown; teamId: unknown },
): Promise<AutoAssignRule> {
  if (input.mode !== 'off' && input.mode !== 'round_robin')
    throw new ProblemError('bad_request', { errors: [{ field: 'mode', code: 'invalid' }] });
  const mode = input.mode as AutoAssignMode;
  const teamId = input.teamId ?? null;
  if (teamId !== null && typeof teamId !== 'string')
    throw new ProblemError('bad_request', { errors: [{ field: 'team_id', code: 'invalid' }] });
  const loc = isUuid(locationId)
    ? await c.tx.db
        .selectFrom('platform.location')
        .select('id')
        .where('id', '=', locationId)
        .executeTakeFirst()
    : undefined;
  if (!loc) throw new ProblemError('not_found');
  if (teamId !== null) {
    const team = isUuid(teamId)
      ? await c.tx.db
          .selectFrom('conversation.team')
          .select('id')
          .where('id', '=', teamId)
          .forShare()
          .executeTakeFirst()
      : undefined;
    if (!team) throw new ProblemError('not_found');
  }
  const now = c.clock.now();
  await c.tx.db
    .insertInto('conversation.auto_assign_rule')
    .values({ location_id: loc.id, mode, team_id: teamId, updated_at: now })
    .onConflict((oc) =>
      oc.columns(['tenant_id', 'location_id']).doUpdateSet({ mode, team_id: teamId, updated_at: now }),
    )
    .execute();
  await audit(c.tx, {
    ...c.actor,
    action: 'inbox.auto_assign_set',
    entityType: 'location',
    entityId: loc.id,
    data: { mode, ...(teamId !== null ? { team_id: teamId } : {}) },
  });
  return { locationId: loc.id, mode, teamId };
}

/** A person's switch (no row = available). */
export async function availabilityOf(tx: TenantTx, membershipId: string): Promise<boolean> {
  if (!isUuid(membershipId)) return true;
  const r = await tx.db
    .selectFrom('conversation.agent_availability')
    .select('available')
    .where('membership_id', '=', membershipId)
    .executeTakeFirst();
  return r?.available ?? true;
}

/** Every recorded switch of the business (people without a row are available). */
export async function listAvailability(tx: TenantTx): Promise<Map<string, boolean>> {
  const rows = await tx.db
    .selectFrom('conversation.agent_availability')
    .select(['membership_id', 'available'])
    .execute();
  return new Map(rows.map((r) => [r.membership_id, r.available]));
}

/** Sets a person's switch. An unknown, inactive, operator or other business's Membership answers not_found. */
export async function setAvailability(
  c: ConversationCtx,
  membershipId: string,
  available: boolean,
): Promise<void> {
  const m = isUuid(membershipId)
    ? await c.tx.db
        .selectFrom('iam.membership')
        .select('id')
        .where('id', '=', membershipId)
        .where('status', '=', 'active')
        .where('kind', '=', 'staff')
        .executeTakeFirst()
    : undefined;
  if (!m) throw new ProblemError('not_found');
  const now = c.clock.now();
  await c.tx.db
    .insertInto('conversation.agent_availability')
    .values({ membership_id: m.id, available, updated_at: now })
    .onConflict((oc) =>
      oc.columns(['tenant_id', 'membership_id']).doUpdateSet({ available, updated_at: now }),
    )
    .execute();
}

// ---- the turn -------------------------------------------------------------------------------------------------------------------

/**
 * The people who may take a turn at this Location, in turn order (before the per-person checks): never picked here first, then
 * the one whose last turn is the oldest, ties to fewer turns and then the lower id. Read from conversation.auto_assign_turn (one
 * small row per person and Location), never from the audit log.
 */
async function turnOrder(tx: TenantTx, locationId: string, teamId: string | null): Promise<string[]> {
  const rows = await sql<{ membership_id: string }>`
    select m.id as membership_id
      from iam.membership m
      left join conversation.auto_assign_turn t on t.membership_id = m.id and t.location_id = ${locationId}::uuid
     where m.status = 'active' and m.kind = 'staff'
       and not exists (select 1 from conversation.agent_availability a
                        where a.membership_id = m.id and a.available = false)
       and (${teamId}::uuid is null or exists (select 1 from conversation.team_member tm
                                                where tm.membership_id = m.id and tm.team_id = ${teamId}::uuid))
     order by t.last_at asc nulls first, coalesce(t.turns, 0) asc, m.id asc`.execute(tx.db);
  return rows.rows.map((r) => r.membership_id);
}

/** Records a person's turn at a Location, in the assignment's transaction (under the per-Location lock). */
async function recordTurn(tx: TenantTx, locationId: string, membershipId: string, at: Date): Promise<void> {
  await sql`
    insert into conversation.auto_assign_turn (location_id, membership_id, last_at, turns)
    values (${locationId}::uuid, ${membershipId}::uuid, ${at}, 1)
    on conflict (tenant_id, location_id, membership_id)
    do update set last_at = excluded.last_at, turns = conversation.auto_assign_turn.turns + 1`.execute(tx.db);
}

export type AutoAssignResult =
  | { assigned: string }
  | { skipped: 'already_assigned' | 'rule_off' | 'closed' | 'detached' }
  | { stopped: 'no_assignee' };

/**
 * Shares one thread (the work item's body, also called by tests). Runs inside the item's tenant transaction; the caller
 * completes the item in the same transaction.
 */
export async function autoAssignConversation(
  c: ConversationCtx,
  permissions: PermissionCatalogue,
  conversationId: string,
): Promise<AutoAssignResult> {
  const first = await c.tx.db
    .selectFrom('conversation.conversation')
    .select(['location_id'])
    .where('id', '=', conversationId)
    .executeTakeFirst();
  // PADR-019: the thread of a queued item must exist
  if (!first) throw new Error('conversation_not_found');
  // one pick at a time per Location: two items must not take the same turn
  await sql`select pg_advisory_xact_lock(hashtextextended(platform.current_tenant_id()::text || ':chat-assign:' || ${first.location_id}, 0))`.execute(
    c.tx.db,
  );
  const cur = await c.tx.db
    .selectFrom('conversation.conversation')
    .select([
      'id',
      'location_id',
      'assignee_membership_id',
      'assignee_team_id',
      'status',
      'identity_state',
      'version',
    ])
    .where('id', '=', conversationId)
    .forUpdate()
    .executeTakeFirstOrThrow();
  if (cur.assignee_membership_id !== null) return { skipped: 'already_assigned' };
  if (cur.status !== 'open') return { skipped: 'closed' };
  if (cur.identity_state === 'detached') return { skipped: 'detached' };
  const rule = await c.tx.db
    .selectFrom('conversation.auto_assign_rule')
    .select(['mode', 'team_id'])
    .where('location_id', '=', cur.location_id)
    .executeTakeFirst();
  if (rule?.mode !== 'round_robin') return { skipped: 'rule_off' };
  // a chat given to a team by hand takes its turns in that team; else the rule's team, or everybody
  const teamId = cur.assignee_team_id ?? rule.team_id;
  const now = c.clock.now();
  let next: string | undefined;
  for (const candidate of await turnOrder(c.tx, cur.location_id, teamId)) {
    if (!(await isMembershipActive(c.tx, candidate, now, { lock: true }))) continue;
    const grants = await loadGrants(c.tx, permissions, { kind: 'membership', id: candidate }, now);
    if (!grants.has('conversations.view', cur.location_id)) continue;
    next = candidate;
    break;
  }
  if (!next) return { stopped: 'no_assignee' };
  const version = cur.version + 1;
  await c.tx.db
    .updateTable('conversation.conversation')
    .set({ assignee_membership_id: next, assignee_team_id: teamId, version, updated_at: now })
    .where('id', '=', cur.id)
    .execute();
  await recordTurn(c.tx, cur.location_id, next, now);
  await log(c, AUTO_ASSIGN_AUDIT_ACTION, cur.id, version, 'updated', {
    membership_id: next,
    location_id: cur.location_id,
    ...(teamId !== null ? { team_id: teamId } : {}),
  });
  return { assigned: next };
}

const dead = (errorCode: string): Outcome => ({ status: 'dead', errorCode });

export function autoAssignKind(deps: {
  clock: Clock;
  /** the registry the kind is in (the feed entry of the assignment is queued through it) */
  registry: () => WorkRegistry;
  /** the one permission point's catalogue: who may see the Location */
  permissions: PermissionCatalogue | undefined;
  alert?: AutoAssignAlert | undefined;
}): WorkKind {
  return {
    name: AUTO_ASSIGN_KIND,
    // pool b, with the inbox processing that queued it
    pool: 'b',
    priority: 1,
    orderingKey: 'required',
    // a chat not shared within a day is left where staff already find it (Unassigned)
    expiry: { kind: 'after', ms: DAY_MS },
    pause: { maintenance: 'hold', suspended: 'hold' },
    retry: { maxAttempts: 5, baseDelayMs: 5_000, maxDelayMs: 120_000 },
    leaseMs: 60_000,
    timeoutMs: 30_000,
    deadLetterOwner: 'platform_operations',
    handler: async (ctx) => {
      const d = await ctx.details();
      if (d.refType !== 'conversation' || !d.refId || !isUuid(d.refId)) return dead('bad_work_item');
      const permissions = deps.permissions;
      if (!permissions) return dead('permissions_missing');
      const conversationId = d.refId;
      const result = await ctx.inTenant(async (tx) => {
        const found = await tx.db
          .selectFrom('conversation.conversation')
          .select('id')
          .where('id', '=', conversationId)
          .executeTakeFirst();
        if (!found) return 'missing' as const;
        const r = await autoAssignConversation(
          {
            tx,
            clock: deps.clock,
            registry: deps.registry(),
            actor: { actorType: 'system', actorId: null, correlationId: d.correlationId },
            origin: 'automation',
          },
          permissions,
          conversationId,
        );
        await ctx.completeIn(tx);
        return r;
      });
      if (result === 'missing') return dead('conversation_missing');
      if ('stopped' in result)
        deps.alert?.noAssignee({ tenantId: ctx.item.tenantId, workItemId: ctx.item.id });
      return { status: 'done' };
    },
  };
}
