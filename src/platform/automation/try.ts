// "Try it" in the automation builder (M16-08e, server part; PADR-051, 070). A person picks a lead they may see and asks what
// would happen: which Setups fit, and for each that does not, which condition did not hold. It changes nothing, sends
// nothing and leaves no run, work item, event, notice or audit row: the request's transaction is made read-only before
// anything is read (`readOnlyFromHere`), so a write anywhere on this path fails loudly instead of happening.
//
// Rules:
//  * Staff only (a service client: 403), `workflows.manage` (as the check and the pickers), 20 tries a minute per person.
//  * The lead: the module's own rule for who sees it (`RecordTryPort` in registry.ts, wired by the composition root). Another tenant's, an
//    unknown, another Location's, a held (also for a holder: nothing here is audited) or an erased lead: the same 404.
//  * The conditions are judged by the engine's own function (judge.ts), on the lead as it is now, at the platform clock.
//  * A condition on a field or fact the person may not read or that was never there (`hiddenConditionIds`; an archived one
//    they hold the right of is judged and answers `blocked` before any value is read, as a run does), on the Contact's
//    tags when the tags route would refuse them, or on visits without `bookings.view` for the whole business: `not_shown`, never
//    judged, and its Setup is `not_shown` too (its result would tell the hidden answer).
//  * The answer holds ids, positions and codes: the Setup and condition ids the builder gave them, and the codes the run
//    history uses (`condition_true`, `setup_condition_false`, `setup_not_matched`, `blocked_*`); never a value of the lead
//    and never a Setup's title. What a try cannot tell is listed in `not_checked`.
//  * Leads only for now: an automation that starts from anything else is 400 `trigger_event` `not_supported`.
import type { Clock } from '../clock/index.ts';
import { readOnlyFromHere, type TenantTx } from '../db/index.ts';
import type { PipelineContext } from '../http/auth.ts';
import { ProblemError } from '../http/problems.ts';
import type { RateLimiter } from '../http/rate-limit.ts';
import { isUuid } from '../ids.ts';
import {
  SETUP_CONDITION_FALSE,
  SETUP_NOT_MATCHED,
  type Step,
  type StoredDefinition,
  validateDefinition,
} from './engine.ts';
import { type JudgeDeps, judgeCondition, UNREADABLE } from './judge.ts';
import { getWorkflow, hiddenConditionIds } from './reads.ts';
import type { AutomationRegistry, RecordSight } from './registry.ts';
import { type ConditionVerdict, judgeSetup, type Setup, setupsOf } from './setups.ts';

export interface TryDeps {
  clock: Clock;
  automation: AutomationRegistry;
  limiter?: RateLimiter;
}

export interface TryInput {
  workflowId: string;
  entityId: string;
  version?: 'draft' | 'published';
  /** the builder's unsaved work, judged with the trigger of the stored draft */
  definition?: unknown;
}

type Result = 'true' | 'false' | 'blocked' | 'not_shown';

export interface TryCondition {
  condition_id: string | null;
  position: number;
  result: Result;
  reason: string | null;
}

export interface TrySetup {
  setup_id: string;
  position: number;
  result: 'match' | 'no_match' | 'blocked' | 'not_shown';
  reason: string | null;
  conditions: TryCondition[];
  /** the steps a fitting Setup would take, by id and kind; empty for any other result */
  steps: { step_id: string | null; type: string; action: string | null }[];
}

export interface TryAnswer {
  version: 'draft' | number;
  trigger_event: string;
  judged_at: string;
  /** the definition cannot be read at all: the engine would block it (`blocked_unreadable`) */
  blocked: string | null;
  start_filter: { field: string; result: 'not_judged' } | null;
  setups: TrySetup[];
  not_checked: string[];
}

/** What a try cannot tell, always the same list; the screen words each code. */
export const NOT_CHECKED = [
  'messages_checked_when_it_runs',
  'changes_by_earlier_setups',
  'already_running',
  'step_guards',
] as const;

const bad = (field: string, code: string): never => {
  throw new ProblemError('bad_request', { errors: [{ field, code }] });
};

/** The history line of a judged condition (engine.ts, `tick`): a try says the same codes as the run history. */
const CONDITION_TRUE = 'condition_true';

const asResult = (v: ConditionVerdict): { result: Result; reason: string } =>
  typeof v === 'object'
    ? { result: 'blocked', reason: v.blocked }
    : { result: v, reason: v === 'true' ? CONDITION_TRUE : SETUP_CONDITION_FALSE };

/** The definition to try, its trigger and which version it is. */
async function definitionOf(
  p: PipelineContext,
  automation: AutomationRegistry,
  input: TryInput,
): Promise<{ definition: unknown; triggerEvent: string; version: 'draft' | number }> {
  const w = isUuid(input.workflowId) ? await getWorkflow(p.tx, input.workflowId) : undefined;
  if (!w) throw new ProblemError('not_found');
  if (input.definition !== undefined) {
    if (input.version === 'published') bad('definition', 'not_allowed');
    const triggerEvent = w.draft?.triggerEvent ?? w.triggerEvent;
    // the same check a save makes: unsaved work that could not be saved is not tried
    validateDefinition(input.definition as StoredDefinition, triggerEvent, automation);
    return { definition: input.definition, triggerEvent, version: 'draft' };
  }
  if (input.version !== 'published' && w.draft)
    return { definition: w.draft.definition, triggerEvent: w.draft.triggerEvent, version: 'draft' };
  if (w.definition === null) return bad('version', 'not_published');
  return { definition: w.definition, triggerEvent: w.triggerEvent, version: w.version };
}

export async function tryWorkflow(p: PipelineContext, deps: TryDeps, input: TryInput): Promise<TryAnswer> {
  const { automation, clock } = deps;
  if (p.principal.kind !== 'membership') throw new ProblemError('forbidden');
  // every try counts, also one that ends in a 404: guessing ids costs the same as guessing values
  deps.limiter?.workflowTry(p.principal.tenantId, p.principal.id);
  await readOnlyFromHere(p.tx);
  await p.access.require('workflows.manage');
  const { definition, triggerEvent, version } = await definitionOf(p, automation, input);
  const entityType = automation.triggers().find((t) => t.eventType === triggerEvent)?.entityType;
  const port = entityType ? automation.recordTry(entityType) : undefined;
  if (!entityType || !port) return bad('trigger_event', 'not_supported');
  const grants = await p.access.grants();
  const sight = isUuid(input.entityId)
    ? await port.sight(p.tx, { grants, principal: p.principal }, input.entityId)
    : null;
  if (!sight) throw new ProblemError('not_found');

  const filter = (definition as { triggerFilter?: { changedField?: unknown } } | null)?.triggerFilter
    ?.changedField;
  const answer: TryAnswer = {
    version,
    trigger_event: triggerEvent,
    judged_at: clock.now().toISOString(),
    blocked: null,
    start_filter: typeof filter === 'string' ? { field: filter, result: 'not_judged' } : null,
    setups: [],
    not_checked: [...NOT_CHECKED],
  };
  const setups = setupsOf<Step>(definition);
  if (setups.length === 0) {
    answer.blocked = UNREADABLE;
    return answer;
  }
  const hidden = await hiddenConditionIds(p.tx, p.access, automation, definition, new Map(), {
    archivedReadable: true,
  });
  const judgeDeps: JudgeDeps = {
    clock,
    automation,
    // leads only for now: no try judges a booking
    bookingLocation: () => Promise.reject(new Error('try_booking_not_supported')),
  };
  const record = { entityType, entityId: input.entityId };
  for (const [i, setup] of setups.entries())
    answer.setups.push(await trySetup(p.tx, judgeDeps, setup, i, { record, triggerEvent, hidden, sight }));
  return answer;
}

async function trySetup(
  tx: TenantTx,
  deps: JudgeDeps,
  setup: Setup<Step>,
  index: number,
  q: {
    record: { entityType: string; entityId: string };
    triggerEvent: string;
    hidden: ReadonlySet<string>;
    sight: RecordSight;
  },
): Promise<TrySetup> {
  const conditions: TryCondition[] = [];
  const verdicts: ConditionVerdict[] = [];
  let shut = false;
  for (const [k, c] of setup.conditions.entries()) {
    const at = { condition_id: typeof c.id === 'string' ? c.id : null, position: k + 1 };
    // as the engine: a row in a Setup's conditions that is no condition cannot be read
    if (c.type !== 'condition') {
      verdicts.push({ blocked: UNREADABLE });
      conditions.push({ ...at, result: 'blocked', reason: UNREADABLE });
      continue;
    }
    const notSeen =
      q.hidden.has(c.id) ||
      (c.kind === 'contact_tag' && !q.sight.contactTags) ||
      (c.kind === 'visit' && !q.sight.visits);
    if (notSeen) {
      shut = true;
      conditions.push({ ...at, result: 'not_shown', reason: null });
      continue;
    }
    const v = await judgeCondition(tx, deps, q.record, q.triggerEvent, c);
    verdicts.push(v);
    conditions.push({ ...at, ...asResult(v) });
  }
  const base = { setup_id: setup.id, position: index + 1, conditions };
  if (shut) return { ...base, result: 'not_shown', reason: null, steps: [] };
  // as the engine: a Setup without conditions is not judged and always runs, whatever its mode
  const result = setup.conditions.length === 0 ? 'match' : judgeSetup(setup.mode, verdicts);
  if (typeof result === 'object') return { ...base, result: 'blocked', reason: result.blocked, steps: [] };
  if (result === 'no_match') return { ...base, result: 'no_match', reason: SETUP_NOT_MATCHED, steps: [] };
  return {
    ...base,
    result: 'match',
    reason: null,
    steps: setup.steps.map((s) => ({
      step_id: typeof s.id === 'string' ? s.id : null,
      type: s.type,
      action: s.type === 'action' ? s.action : null,
    })),
  };
}
