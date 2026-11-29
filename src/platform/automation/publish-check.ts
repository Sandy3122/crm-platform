// The publish-time escalation rule (PADR-051 `05d` 135, M6-08): a person can publish a workflow only if they hold the
// permissions its actions need. Checked again at every publish, by both publish paths (`publishWorkflow` and
// `publishDraft`), so a person whose rights shrank since the last publish cannot republish what they could once.
//
// Built here: the action-permission half. NOT built (M6-04): "and can read every field its conditions and templates
// reference" — the definition has no conditions or templates yet, so there is nothing to attach it to; M6-04's
// acceptance list carries it.
//
// Scope is tenant-wide on purpose: a run acts at every Location its trigger fires for, so a publisher who holds a
// permission at one Location only would gain reach they do not have. This reads 05d 135 strictly; it is a reading of
// the accepted rule, not a new decision.
import type { TenantTx } from '../db/index.ts';
import { ProblemError } from '../http/problems.ts';
import type { Access, Actor } from '../policy/index.ts';
import type { AutomationRegistry } from './registry.ts';

/** The distinct permissions the actions a definition uses declare, in a stable order. */
export function permissionsNeeded(
  definition: { steps: readonly { type: string; action?: string }[] },
  automation: AutomationRegistry,
): string[] {
  const needed = new Set<string>();
  const byName = new Map(automation.actions().map((a) => [a.name, a]));
  for (const step of definition.steps) {
    if (step.type !== 'action' || step.action === undefined) continue;
    // a step names an action KIND (engine.ts Step); every registered action of that kind contributes
    for (const a of byName.values()) if (a.kind === step.action) for (const p of a.permissions) needed.add(p);
  }
  return [...needed].sort();
}

/**
 * Operator support Memberships are read-only and cannot publish, pause, resume or archive (PADR-023, `05d` 136), even
 * if a role gave them the permission. Only a staff Membership acts on workflows. A service client is not an operator.
 */
export async function assertNotOperator(tx: TenantTx, actor: Actor): Promise<void> {
  if (actor.kind !== 'membership') return;
  const m = await tx.db
    .selectFrom('iam.membership')
    .select('kind')
    .where('id', '=', actor.id)
    .executeTakeFirst();
  // an unknown Membership (not visible in this tenant) is refused the same way: fail closed
  if (!m || m.kind === 'operator') throw new ProblemError('forbidden');
}

/**
 * Refuses with 403 `forbidden` unless the publisher holds every permission the workflow's actions need, tenant-wide.
 * The answer names no permission to the caller (the same 403 as any other forbidden). A refused publish writes no
 * audit row today (only a publish that happens is audited, `05d` 138); UI1 records the same gap for denied escalations.
 */
export async function assertPublisherMayPublish(
  tx: TenantTx,
  access: Access,
  actor: Actor,
  definition: { steps: readonly { type: string; action?: string }[] },
  automation: AutomationRegistry,
): Promise<void> {
  await assertNotOperator(tx, actor);
  for (const permission of permissionsNeeded(definition, automation)) {
    if (!(await access.can(permission))) throw new ProblemError('forbidden');
  }
}
