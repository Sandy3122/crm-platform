// Workflow engine (PADR-051, 009, 046, 05e §12.1). A workflow is a trigger (a business event type) and an ordered list
// of steps. The engine starts runs from events, sleeps on anchored waits, re-reads the record before every step and
// performs actions through an injected executor. Run history holds IDs, codes and times only.
//
// Rules built here, each with a test in test/proofs/a4-workflow.test.ts:
// - runs start only from business events; automation-origin events start a run only for a workflow published as
//   chained (`workflows.publish_chained`) and never beyond chain depth MAX_CHAIN_DEPTH;
// - one run per (workflow version, trigger event) and one waiting run per (workflow, record), both unique indexes;
// - the timer re-reads the record: an anchor that moved later puts the run back to sleep, a move earlier or later
//   made while it sleeps is applied by the event consumer in one transaction (work item not_before and run anchor);
// - a step whose deadline has passed is dropped and recorded, never run late;
// - a fixed wait and a wait for an event (M6-04d, test/workflow-waits.test.ts) count from the moment the run reached
//   them, stored once; the event and the timeout race under the run's row lock and exactly one moves the run on;
// - a sync-origin trigger waits out a grace hold (PADR-046) and exits when the record was rebooked meanwhile;
// - the execution key (run, step, anchor value) lets a retried step act once: the action log has it unique and the
//   executor receives it as the idempotency key towards the vendor;
// - a circuit breaker pauses a workflow that acts faster than its limit (soft: runs acting at the same moment can
//   overshoot it by the number in flight, never by the backlog; it guards against runaways, not exact quotas).
import { createHash } from 'node:crypto';
import { audit } from '../audit/index.ts';
import type { Clock } from '../clock/index.ts';
import { sql, type TenantTx } from '../db/index.ts';
import { consumeOnce, type EventBus } from '../events/index.ts';
import { ProblemError } from '../http/problems.ts';
import { uuidv7 } from '../ids.ts';
import { PLANS, type PlanLimits } from '../limits/index.ts';
import type { BoundLogger } from '../log/index.ts';
import type { Access, Actor } from '../policy/index.ts';
import { tenantStandingIn } from '../tenancy/suspension.ts';
import { enqueue, type WorkContext, type WorkKind, type WorkRegistry } from '../work/index.ts';
import {
  type ConditionStep,
  conditionShapeError,
  evaluateCondition,
  fieldAnchorValue,
  parseFieldRef,
} from './conditions.ts';
import { AUTOMATION_CAPS } from './limits.ts';
import { assertPublisherMayPublish } from './publish-check.ts';
import {
  ACTION_KINDS,
  type ActionKind,
  type ActionResult,
  type AutomationRegistry,
  BUILT_IN_GUARDS,
  type GuardStep,
} from './registry.ts';
import { armHistoryPrune, historyPruneKind, STEP_RETENTION_DAYS } from './retention.ts';
import {
  allStepsOf,
  assertSetupsPublishable,
  type ConditionVerdict,
  definitionFormatError,
  judgeSetup,
  needsSetups,
  type Setup,
  setupAfter,
  setupOfRun,
  setupsOf,
  stepCountOf,
} from './setups.ts';
import { AUTOMATION_ACTIONS, checkAutomationAllowance, periodOf, recordAutomationAction } from './usage.ts';

export const MAX_CHAIN_DEPTH = 3;
/** How soon a message step held by an open attention item looks again. */
const HELD_RECHECK_MS = 5 * 60_000;
/** The Contact module's guard for an open merge proposal: a hold, not an end (see the timer). */
const MERGE_GUARD = 'contact_not_merging';
const MERGE_BLOCKED = 'blocked_merge_pending';
/**
 * The run reason M16-08a1 wrote for an automation that needed Setups. Since M16-08a2 runs them, this code no longer writes
 * it; runs that carry it stay readable, and so do their words.
 */
export const NEEDS_SETUPS = 'blocked_needs_setups';
/** M16-08a2: a Setup whose conditions are not true ends with this reason, and the pass goes on to the next Setup. */
export const SETUP_NOT_MATCHED = 'setup_not_matched';
/**
 * M16-08a2: the notice (and log line) when the later Setups of a pass cannot start, and its reasons: the Setup to start is
 * not in the version the run is pinned to; the last attempt of a run's timer failed and the hand-on failed with it.
 */
export const SETUPS_NOT_STARTED = 'automation.setups_not_started';
/**
 * A Setup's condition that was not true (M16-08d B4). Its own code, not the step's `condition_false` ("so it stopped"):
 * with `any` the Setup may still go on, and either way the pass goes on to the next Setup. Rows written before keep theirs.
 */
export const SETUP_CONDITION_FALSE = 'setup_condition_false';
export const SETUP_NOT_FOUND = 'setup_not_found';
export const HAND_ON_FAILED = 'hand_on_failed';
/**
 * Step lines and end reasons of a reminder whose time passed while the business was closed (reminders.ts sets them). On a
 * run of the pass they also mark a reminder of a LATER Setup that had not started yet: its run passes that step (M16-08a2).
 */
export const REMINDER_TIME_PASSED = 'reminder_time_passed';
export const REMINDER_PASSED_AT_OPENING = 'reminder_passed_at_opening';
const PASSED_CODES: readonly string[] = [REMINDER_TIME_PASSED, REMINDER_PASSED_AT_OPENING];
/** The trigger the run's version starts from is not registered in this process (an operator tool built without it). */
export const TRIGGER_NOT_KNOWN = 'trigger_not_known';
/** How often the run of a Setup is tried again when the one in its way is gone by the time it is looked up. */
const SETUP_START_TRIES = 3;
/** Reason code of a run whose active definition cannot be read at all. */
export const UNREADABLE = 'blocked_unreadable';
/** How soon a step held by an exhausted plan allowance looks again (a new month, or a bigger plan, frees it). */
const ALLOWANCE_RECHECK_MS = 60 * 60_000;
/** Open sync attention kinds that hold a booking's message steps back: also an unknown outcome of a write to Unite. */
export const ATTENTION_HOLD_KINDS = ['missing', 'needs_attention', 'operation_unknown'] as const;

/** The minimum wait before an automation reacts to a cancellation that came from an external system (PADR-046). */
export const SYNC_CANCEL_GRACE_MS = 10 * 60_000;

export const WORKFLOW_EVENT_KIND = 'workflow.event';
export const WORKFLOW_TIMER_KIND = 'workflow.timer';
const HOUR = 3_600_000;
const DAY = 24 * HOUR;

/** The engine's own guards; modules add more through `AutomationRegistry.registerGuard` (A4 (a)). */
export type Guard = 'booking_active' | 'not_rebooked' | 'missing_in_external';
/**
 * The record fields a wait can be anchored on (M6-04d added the visit's end). M9-01 added two:
 * - `booking_attendee.attended_at`: when a seat of the run's visit was marked attended (the one attendee-status time
 *   that exists; for a group visit, the latest attended seat). Named after where the value lives; a booking trigger
 *   only. A visit with no attended seat has no such time: the run is blocked, never counted from now.
 * - a date field of the trigger's own record, by its catalogue id `<entity>.cf_<32 hex>` (the text a `field` condition
 *   uses): a `datetime` field, read from the typed field index with the condition's fail-closed rules.
 */
export type Anchor =
  | 'booking.starts_at'
  | 'booking.ends_at'
  | 'booking_attendee.attended_at'
  | `${string}.cf_${string}`;
export type Step =
  | { id: string; type: 'wait_anchor'; anchor: Anchor; offsetMs: number }
  /**
   * A fixed wait (M6-04d): `durationMs` after the moment the run reached this step. That moment is stored on the run
   * (`anchor_value`) the first time and reused at every wake-up, so a retried or moved timer never restarts the wait.
   */
  | { id: string; type: 'wait'; durationMs: number }
  /**
   * Wait until an event about the SAME record arrives (M6-04d), at most `timeoutMs` after the run reached this step.
   * The event moves the run on; at the timeout the run ends (`exit`) or goes on without it (`continue`). An event from
   * before the step was reached never wakes it. Cross-record waits ("a new booking for this Contact") are not this:
   * they are a condition read at wake-up.
   */
  | { id: string; type: 'wait_event'; event: string; timeoutMs: number; onTimeout: 'continue' | 'exit' }
  | {
      id: string;
      type: 'action';
      action: ActionKind;
      guards?: string[];
      params?: Record<string, string>;
      /**
       * This step's own `drop_after` (PADR-051 `05d` 99; A4 (d)): how long after the step became due (the end of the wait
       * before it, else the run's start) it is still worth running. After that it is dropped and recorded, never run
       * late. It can only shorten the run's own deadline (the visit for a reminder, the trigger's window for a
       * follow-up), never extend it. Absent: the run's deadline applies.
       */
      dropAfterMs?: number;
    }
  | ConditionStep;

/** What both forms of a definition carry next to their steps. */
interface DefinitionSettings {
  /** sync-origin triggers wait this long, then exit if the record was rebooked (PADR-046) */
  syncGraceMs?: number;
  /** event types the actions cause; used by the publish-time cycle check */
  emits?: string[];
  /**
   * M9-02 (A4 gap a, part 2): on a `<entity>.field_changed` trigger, start a run only when the update changed THIS
   * field (a catalogue id, `<entity>.cf_<32 hex>`, as a condition or an anchor names it). An update that changed only
   * other fields starts no run at all. Absent: every field change starts a run, as before.
   */
  triggerFilter?: { changedField: string };
}

/**
 * The old form: one ordered list of steps (read as one Setup without conditions, setups.ts). It stays valid for good and
 * a stored one is never rewritten.
 */
export interface WorkflowDefinition extends DefinitionSettings {
  steps: Step[];
}

/** The new form (M16-08a1, PADR-101): up to 10 Setups, each with a mode, its conditions and its steps. */
export interface SetupsDefinition extends DefinitionSettings {
  setups: Setup<Step>[];
}

/** A definition as it is stored or given, in either form. Only setups.ts reads its steps. */
export type StoredDefinition = WorkflowDefinition | SetupsDefinition;

export interface Breaker {
  /** fixed cap per hour: the limit for a workflow younger than 7 days, and the floor after that */
  fixedCapPerHour: number;
  /** after 7 days: this many times the highest hourly count of the previous 7 days */
  baselineMultiplier: number;
  /**
   * The soft limit as a fraction of the hard cap (`05e` §12.1 point 1). Crossing it warns the tenant admin and
   * platform operations once an hour and lets the action through; the hard cap pauses the workflow.
   */
  softFraction: number;
}
/** The numbers live in one file, `limits.ts`, and are platform-operations only (no tenant configuration). */
export const DEFAULT_BREAKER: Breaker = {
  fixedCapPerHour: AUTOMATION_CAPS.breakerFixedCapPerHour,
  baselineMultiplier: AUTOMATION_CAPS.breakerBaselineMultiplier,
  softFraction: AUTOMATION_CAPS.breakerSoftFraction,
};

export interface ActionRequest {
  /** pass to the vendor as its idempotency key: the same step on the same anchor is the same key */
  key: string;
  /** the step's id in the definition (ids only; never part of any message) */
  stepId: string;
  /**
   * When the step stops being worth running (its `drop_after`, see `Step.dropAfterMs`), or null when nothing limits it.
   * A pool-a action hands this to the work it enqueues, so the queue drops it instead of sending late.
   */
  dropAfter: Date | null;
  action: ActionKind;
  params: Record<string, string>;
  run: {
    id: string;
    workflowId: string;
    /** M16-08c: the version the run is pinned to (a stage set by an automation records it with the reason) */
    workflowVersion: number;
    /** M16-08c: the event that started the run: what an action's own event is caused by */
    triggerEventId: string;
    entityType: string;
    entityId: string;
    chainDepth: number;
    /** the trigger's correlation id: the action's feed entry and audit row carry it */
    correlationId: string;
  };
  /** the way an action reports its change: origin `automation`, depth one deeper, caused by the trigger event */
  emit(
    tx: TenantTx,
    e: { type: string; entityType: string; entityId: string; entityVersion: number },
  ): Promise<string>;
}
/** `'handed_off'`: the effect was queued in its own pool (an `ActionDef.pool` 'a' action); the step line says so. */
export type ActionExecutor = (tx: TenantTx, req: ActionRequest) => Promise<ActionResult>;

export interface EngineDeps {
  clock: Clock;
  registry: WorkRegistry;
  bus: EventBus;
  automation: AutomationRegistry;
  /** runs an action kind no module has registered an implementation for (`registerActionImpl`) */
  executor: ActionExecutor;
  breaker?: Breaker;
  /**
   * The tenant's plan limits (PADR-022, PADR-097). The runtime wires the database resolver (`limitsIn`, M11-02); the
   * plan 1 default is for unit tests that build an engine by hand. Read inside the run's own tenant transaction.
   */
  planFor?: (tx: TenantTx) => Promise<PlanLimits>;
  /** receives `automation.run_blocked` and `automation.breaker_tripped`; the audit entries are written either way */
  log?: BoundLogger;
  /**
   * How the engine tells PEOPLE what a log line and an audit row only record: a breaker warning or trip, and (in
   * `usage.ts`) the allowance warnings and hold. An injected port, because the platform engine must not import a
   * module (`.dependency-cruiser.cjs` platform-does-not-import-modules): the composition root wires it to the
   * admin-alert Task of `notify_staff`. Unwired (a test, a worker without the Task module), the audit row and the
   * log line are still written: a notice is never the only record.
   */
  notify?: EngineNotify;
  /**
   * M11-04 (PADR-022): an allowance level crossed (80, 95 or 100), so the composition root queues the e-mail notice to
   * the tenant's administrators in this same transaction (an outbox work item, never an inline send). Unwired (a test
   * that builds the engine by hand), the audit row, the log line and the Task are still written.
   */
  usageCrossed?: UsageCrossed;
}

/** One allowance level crossed: codes and numbers only. */
export interface UsageCrossing {
  limit: string;
  level: 80 | 95 | 100;
  /** the counter's month, yyyy-mm-01 (UTC) */
  period: string;
  correlationId: string;
}
export type UsageCrossed = (tx: TenantTx, crossing: UsageCrossing) => Promise<void>;

/** A notice to the tenant's administrators and platform operations. Ids, codes and counts only — never a name. */
export interface EngineNotice {
  /** a fixed code, the same one the log line uses */
  code: string;
  workflowId: string;
  /**
   * The run that raised the notice. The Task made from it links to this run, so an administrator can see WHICH
   * workflow warned or tripped instead of only that one did (independent review, 2026-12-03). An id: no personal
   * data travels with it.
   */
  runId: string;
  correlationId: string;
  /**
   * The notice's own idempotency key: the same key twice is the same notice, so a retried step, a second run
   * seeing the same trip, or a replayed work item never make a second Task. The caller chooses what makes it
   * unique (the hour for a repeating warning, the trip's time for a trip).
   */
  key: string;
  /**
   * Numbers and FIXED CODES only (a counter name, a level), never free text and never a value a tenant typed: a
   * notice crosses into the audit row and the log line, where PADR-053 allows no personal data. The notice port
   * stores none of it on the Task it makes (`engineNoticeTasks`): the Task carries the notice's code alone.
   */
  data: Record<string, number | string>;
}
export type EngineNotify = (tx: TenantTx, notice: EngineNotice) => Promise<void>;

interface RunRow {
  id: string;
  workflow_id: string;
  workflow_version: number;
  entity_type: string;
  entity_id: string;
  trigger_event_id: string;
  chain_depth: number;
  state: string;
  step_index: number;
  grace_pending: boolean;
  anchor_value: Date | null;
  deadline: Date | null;
  correlation_id: string;
  created_at: Date;
  origin: string;
  trigger_entity_version: string;
  /** M16-08a2: the run's Setup by its id; null = the first Setup (a run made before 000084) */
  setup_id: string | null;
  /** the Setup this run must still start; null = nothing to hand on */
  next_setup_id: string | null;
  setup_checked_at: Date | null;
}
interface WorkflowRow {
  id: string;
  trigger_event: string;
  definition: StoredDefinition;
  allow_chained: boolean;
  status: 'draft' | 'active' | 'paused' | 'archived';
  version: number;
  created_at: Date;
}
/** The one thing an in-flight step actually runs on: the version it was pinned to at run creation (PADR-051,
 *  M6-03) — never the workflow's current live definition, which may have moved on to a later version. */
interface WorkflowVersionRow {
  workflow_id: string;
  version: number;
  definition: StoredDefinition;
  trigger_event: string;
  allow_chained: boolean;
}
interface EventRow {
  id: string;
  type: string;
  /** small and coded (`EventInput.data`); the field-changed events carry `changedFields` */
  data: { changedFields?: unknown } | null;
  origin: string;
  entity_type: string;
  entity_id: string;
  correlation_id: string;
  chain_depth: number;
  entity_version: string;
}

const ISO = (d: Date) => d.toISOString();
/**
 * The seat states a handed-off message is still right for when the trigger does not say (A4 (i) neighbourhood): a
 * seat that is still coming, which is what a reminder or a confirmation needs. A trigger about a seat MOVING says
 * so itself, in its own `seatStates` (`TriggerDef`), because the message is then about that move: an attendance
 * corrected afterwards (attended, then no_show) must not get the review request, and a cancelled seat that was
 * booked again must not get the cancellation notice.
 */
const SEAT_STATES_BOOKED: readonly string[] = ['booked', 'confirmed'];
/** The day a notice belongs to, so a notice raised once a day has one key a day (UTC: the platform clock). */
export const DAY_KEY = (d: Date) => d.toISOString().slice(0, 10);

const GUARDS = BUILT_IN_GUARDS;
/** The anchors that are a time of the visit itself; any other anchor is a date field (`parseFieldRef`). */
const VISIT_ANCHORS: readonly string[] = [
  'booking.starts_at',
  'booking.ends_at',
  'booking_attendee.attended_at',
] satisfies Anchor[];
/** The visit's own times: a moved visit moves them, and the send path compares a handed-off step with them. */
const VISIT_TIMES: readonly string[] = ['booking.starts_at', 'booking.ends_at'] satisfies Anchor[];
/**
 * The events, besides `booking.rescheduled`, after which a sleeping anchored wait reads its anchor again (M9-01): a seat
 * marked attended (or put back) moves `booking_attendee.attended_at`, and `<entity>.field_changed` (published by the
 * owning module when a custom value really changed) moves a date-field anchor of that record. The engine hears them
 * because a trigger for each is registered (`src/app/workflow-triggers.ts`), like any trigger event.
 */
const ATTENDANCE_EVENTS: readonly string[] = [
  'attendance.attended',
  'attendance.no_show',
  'attendance.seat_cancelled',
];
/**
 * A fixed wait and an event wait's timeout: at least a minute, at most 60 days. Well inside the 90 days a run's step
 * lines are kept (`STEP_RETENTION_DAYS`), so the `wait_started` line an event is ordered against always exists while
 * the run waits (isolation review of M6-04d, finding 2).
 */
const MIN_WAIT_MS = 60_000;
const MAX_WAIT_MS = 60 * DAY;
const WAIT_ON_TIMEOUT: readonly string[] = ['continue', 'exit'];
/** The history line written when a run reaches an event wait; its database-made id orders it against events. */
const WAIT_STARTED = 'wait_started';
const CODE = /^[a-z][a-z0-9_.]{0,63}$/;
const NUMBER = /^[0-9]{1,6}$/;
/** A language tag as the provider writes it (`en`, `ar`, `en_US`); allowed only for the `language` param. */
const LANGUAGE = /^[a-z]{2,3}(_[A-Z]{2})?$/;
/** An id (never text): allowed only for the params that name a record by id (`ID_PARAMS`). */
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
/** The params that name a record by its id: a role, a tag, and (M16-08c) a person, a stage, a lost reason, a Location. */
const ID_PARAMS: readonly string[] = [
  'role_id',
  'tag_id',
  'membership_id',
  'stage_id',
  'lost_reason_id',
  'location_id',
];
/**
 * M16-08c: the params that may hold TYPED text: `value` of `change_field` and (part 2) its `path` (`{{lead....}}`), 1 to 200
 * characters, no control character. Whether a value fits the field (and, for text, that it does not look like a phone
 * number or an e-mail), and whether a path is one, needs the action, so its own checks judge it (`checkParams`,
 * `checkDraft`, `checkParamsLive`).
 */
const TYPED_PARAM = { action: 'change_field', keys: ['value', 'path'] as readonly string[] } as const;
// biome-ignore lint/suspicious/noControlCharactersInRegex: control characters are exactly what is refused
const CONTROL_CHARS = /[\u0000-\u001f\u007f-\u009f]/;
// the shape only (a value of spaces, a look-alike, a word for a number: the action's draft check answers `value_not_allowed`)
const typedParamOk = (v: string): boolean => v.length > 0 && [...v].length <= 200 && !CONTROL_CHARS.test(v);
/** M16-08c: how soon a step whose record was held by an erasure or a merge is tried again (`'busy'`). */
const BUSY_RETRY_MS = 5_000;
/** M16-08c: how long a step may stay busy before it fails into the normal retry and its alert. */
const BUSY_LIMIT_MS = 10 * 60_000;
/** The run-history line of a busy step; its time is when the step was first found busy. */
const BUSY_CODE = 'held_record_busy';
/** A step's own `drop_after`: at least a minute, at most the longest wait (a year). */
const MIN_STEP_DROP_MS = 60_000;
const MAX_STEP_DROP_MS = 365 * DAY;
/** The most steps one definition may have. Read by the catalogue route, so a screen can say the limit. */
export const MAX_STEPS = 20;

/**
 * The Setup a run walks (M16-08a2): the one its id names, or the first when it has none. A run without an id on a
 * definition that needs Setups was made by older code on a definition this one did not run then: it is not guessed, and the
 * timer dead-letters it (`definition_not_runnable`). Null too when the definition cannot be read or lost that Setup.
 */
const runSetup = (definition: StoredDefinition, setupId: string | null): Setup<Step> | null =>
  setupId === null && needsSetups(definition) ? null : setupOfRun<Step>(definition, setupId);

/** The steps of the run's own Setup; none when `runSetup` finds none, so a reader of a run finds nothing to move. */
const stepsOfRun = (definition: StoredDefinition, setupId: string | null): readonly Step[] =>
  runSetup(definition, setupId)?.steps ?? [];

const badDefinition = (field: string, code: string): never => {
  throw new ProblemError('bad_request', { errors: [{ field, code }] });
};

/** A step's id as `validateDefinition` wants it: a code (its being used once is judged with the whole definition). */
export const isStepId = (id: unknown): id is string => typeof id === 'string' && CODE.test(id);

/**
 * The definition is stored as jsonb, so every field is checked here: unknown keys are refused, and so is free text,
 * with one exception: a Setup's title (setups.ts), a name the business writes like the automation's own name, stored and
 * shown to staff only, never in logs, audit or run history. Params are short codes from the platform catalogue (a
 * template or event type), never message text or personal data.
 */
export function validateDefinition(
  d: StoredDefinition,
  triggerEvent: string,
  automation: AutomationRegistry,
): void {
  validateDefinitionFrame(d, triggerEvent, automation);
  const ids = new Set<string>();
  // every step and condition of every Setup is judged alike: a step in Setup 2 gets what a step of a straight one gets
  for (const s of allStepsOf<Step>(d)) {
    // a step of the older form that is not an object (`null`, a number) has no id: refused, not read as one (a 500)
    const shaped: unknown = s;
    if (typeof shaped !== 'object' || shaped === null || Array.isArray(shaped))
      badDefinition('steps.id', 'invalid');
    if (!isStepId(s.id) || ids.has(s.id)) badDefinition('steps.id', 'invalid');
    ids.add(s.id);
    validateStep(s, triggerEvent, automation);
  }
}

/**
 * The part of `validateDefinition` about the definition as a whole: the trigger, the form and its limits (setups.ts),
 * `syncGraceMs`, `emits` and `triggerFilter`. Throws the same 400 with the first error.
 */
export function validateDefinitionFrame(
  d: StoredDefinition,
  triggerEvent: string,
  automation: AutomationRegistry,
): void {
  const bad = badDefinition;
  if (!automation.triggers().some((t) => t.eventType === triggerEvent)) bad('trigger_event', 'unknown');
  if (typeof d !== 'object' || d === null || Array.isArray(d)) bad('definition', 'invalid');
  // the keys, the form (old `steps` or `setups`), the limits, the modes and the ids: setups.ts (M16-08a1)
  const format = definitionFormatError(d as unknown as Record<string, unknown>, MAX_STEPS);
  if (format) bad(format.field, format.code);
  if (
    d.syncGraceMs !== undefined &&
    !(Number.isInteger(d.syncGraceMs) && d.syncGraceMs >= 0 && d.syncGraceMs <= DAY)
  )
    bad('sync_grace_ms', 'invalid');
  if (
    d.emits !== undefined &&
    !(Array.isArray(d.emits) && d.emits.length <= 20 && d.emits.every((e) => CODE.test(e)))
  )
    bad('emits', 'invalid');
  if (d.triggerFilter !== undefined) {
    // M9-02: one field of the trigger's own record; whether it is there and readable needs the database
    // (`assertTriggerFilterPublishable`). Only a field-changed event says which fields changed.
    const f = d.triggerFilter as unknown;
    const ref =
      typeof f === 'object' && f !== null && !Array.isArray(f) && Object.keys(f).join() === 'changedField'
        ? (f as { changedField: unknown }).changedField
        : undefined;
    const field = typeof ref === 'string' ? parseFieldRef(ref) : null;
    if (!field) bad('triggerFilter.changedField', 'invalid');
    if (!triggerEvent.endsWith('.field_changed')) bad('triggerFilter', 'not_available');
    const triggerEntity = automation.triggers().find((x) => x.eventType === triggerEvent)?.entityType;
    if (field?.entityType !== triggerEntity) bad('triggerFilter.changedField', 'wrong_entity');
  }
}

/**
 * One step or condition of `validateDefinition`, on its own (its id is judged with the whole definition): the same 400
 * with the first error. Exported for the builder's check (check.ts), which judges every row apart.
 */
export function validateStep(s: Step, triggerEvent: string, automation: AutomationRegistry): void {
  const bad = badDefinition;
  if (s.type === 'wait_anchor') {
    const field =
      typeof s.anchor === 'string' && !VISIT_ANCHORS.includes(s.anchor) ? parseFieldRef(s.anchor) : null;
    if (typeof s.anchor !== 'string' || (!VISIT_ANCHORS.includes(s.anchor) && !field))
      bad('steps.anchor', 'unknown');
    // a date field of the trigger's own record (whether it is there, readable and a datetime needs the database:
    // `assertAnchorsPublishable`); the attended time only of a visit
    const triggerEntity = automation.triggers().find((x) => x.eventType === triggerEvent)?.entityType;
    if (field && field.entityType !== triggerEntity) bad('steps.anchor', 'wrong_entity');
    if (s.anchor === 'booking_attendee.attended_at' && triggerEntity !== 'booking')
      bad('steps.anchor', 'wrong_entity');
    if (!(Number.isInteger(s.offsetMs) && Math.abs(s.offsetMs) <= 365 * DAY))
      bad('steps.offset_ms', 'invalid');
  } else if (s.type === 'wait') {
    if (!(Number.isInteger(s.durationMs) && s.durationMs >= MIN_WAIT_MS && s.durationMs <= MAX_WAIT_MS))
      bad('steps.duration_ms', 'invalid');
  } else if (s.type === 'wait_event') {
    // same-record events only: a registered trigger event about the trigger's own record type, so the event's
    // entity id IS the run's record (and a module surely emits it, or it could not be a trigger)
    const triggerEntity = automation.triggers().find((x) => x.eventType === triggerEvent)?.entityType;
    const waited = automation.triggers().find((x) => x.eventType === s.event);
    if (typeof s.event !== 'string' || !waited || waited.entityType !== triggerEntity)
      bad('steps.event', 'unknown');
    if (!(Number.isInteger(s.timeoutMs) && s.timeoutMs >= MIN_WAIT_MS && s.timeoutMs <= MAX_WAIT_MS))
      bad('steps.timeout_ms', 'invalid');
    if (!WAIT_ON_TIMEOUT.includes(s.onTimeout)) bad('steps.on_timeout', 'invalid');
  } else if (s.type === 'action') {
    if (!(ACTION_KINDS as readonly string[]).includes(s.action)) bad('steps.action', 'unknown');
    // the catalogue is the registry: an action no module has registered cannot be used
    if (!automation.actions().some((a) => a.kind === s.action)) bad('steps.action', 'not_registered');
    // the shape first (M16-08d, audit): a list of codes and an object of values, so a wrong one is a 400, never a 500
    const guards: unknown = s.guards;
    if (guards != null && !(Array.isArray(guards) && guards.every((g) => typeof g === 'string')))
      bad('steps.guards', 'invalid');
    const params: unknown = s.params;
    if (params != null && (typeof params !== 'object' || Array.isArray(params)))
      bad('steps.params', 'invalid');
    if ((s.guards ?? []).some((g) => !GUARDS.includes(g) && !automation.guard(g)))
      bad('steps.guards', 'unknown');
    // a guard that judges only some actions (a message guard needs the step's template) is refused elsewhere
    if (
      (s.guards ?? []).some((g) => {
        const only = automation.guard(g)?.actions;
        return only !== undefined && !only.includes(s.action);
      })
    )
      bad('steps.guards', 'not_applicable');
    if (
      s.dropAfterMs !== undefined &&
      !(
        Number.isInteger(s.dropAfterMs) &&
        s.dropAfterMs >= MIN_STEP_DROP_MS &&
        s.dropAfterMs <= MAX_STEP_DROP_MS
      )
    )
      bad('steps.drop_after_ms', 'invalid');
    // a value is a code or a small whole number (`due_in_hours: '24'`), never free text
    for (const [k, v] of Object.entries(s.params ?? {}))
      if (
        !CODE.test(k) ||
        typeof v !== 'string' ||
        !(
          CODE.test(v) ||
          NUMBER.test(v) ||
          (k === 'language' && LANGUAGE.test(v)) ||
          (ID_PARAMS.includes(k) && UUID.test(v)) ||
          (s.action === TYPED_PARAM.action && TYPED_PARAM.keys.includes(k) && typedParamOk(v))
        )
      )
        bad('steps.params', 'invalid');
    // an action that only serves some record types is refused on a trigger about another one
    const triggerEntity = automation.triggers().find((x) => x.eventType === triggerEvent)?.entityType;
    for (const def of automation.actions().filter((a) => a.kind === s.action))
      if (def.entityTypes && triggerEntity !== undefined && !def.entityTypes.includes(triggerEntity))
        bad('steps.action', 'not_for_this_record');
    // what the action itself says a valid set of params is (which template, which category ...)
    for (const def of automation.actions().filter((a) => a.kind === s.action)) {
      const why = def.checkParams?.(s.params ?? {});
      if (why) bad('steps.params', why);
    }
  } else if (s.type === 'condition') {
    // the shape only; whether the field exists, is readable by the publisher and fits the operator needs the
    // database and is the publish check's job (publish-check.ts)
    const why = conditionShapeError(s as unknown as Record<string, unknown>);
    if (why) bad('steps.condition', why);
  } else bad('steps.type', 'unknown');
}

/** True when the chained workflows (existing plus the new one) can start each other in a loop. */
export function hasChainCycle(chained: { name: string; triggerEvent: string; emits: string[] }[]): boolean {
  const next = (w: { emits: string[] }) => chained.filter((x) => w.emits.includes(x.triggerEvent));
  const visiting = new Set<string>();
  const done = new Set<string>();
  const visit = (w: { name: string; emits: string[] }): boolean => {
    if (visiting.has(w.name)) return true;
    if (done.has(w.name)) return false;
    visiting.add(w.name);
    for (const n of next(w)) if (visit(n)) return true;
    visiting.delete(w.name);
    done.add(w.name);
    return false;
  };
  return chained.some((w) => visit(w));
}

/**
 * Refuses a chain cycle at publish and at resume (A4 point (e)). The workflows it compares against are the chained
 * ones that are active OR PAUSED: a paused workflow can be resumed by one click, so leaving it out would let a cycle
 * go live without ever being refused — publish W2 while W1 is paused, then resume W1 (independent review,
 * 2026-12-03). `exclude` leaves out the workflow being published itself, by id (a draft) or by name (a re-publish).
 */
export async function assertNoChainCycle(
  tx: TenantTx,
  automation: AutomationRegistry,
  self: { name: string; triggerEvent: string; definition: StoredDefinition },
  exclude: { id?: string; name?: string },
): Promise<void> {
  let q = tx.db
    .selectFrom('platform.workflow')
    .select(['name', 'trigger_event', 'definition'])
    .where('allow_chained', '=', true)
    .where('status', 'in', ['active', 'paused']);
  if (exclude.id !== undefined) q = q.where('id', '<>', exclude.id);
  if (exclude.name !== undefined) q = q.where('name', '<>', exclude.name);
  const others = await q.execute();
  const all = [
    ...others.map((w) => ({
      name: w.name,
      triggerEvent: w.trigger_event,
      emits: emittedEventsOf(w.definition as StoredDefinition, automation),
    })),
    { name: self.name, triggerEvent: self.triggerEvent, emits: emittedEventsOf(self.definition, automation) },
  ];
  if (hasChainCycle(all))
    throw new ProblemError('bad_request', { errors: [{ field: 'emits', code: 'cycle' }] });
}

/**
 * Every event type a workflow can cause: what its definition declares, plus what the REGISTERED actions of its
 * steps declare they emit (`ActionDef.emits`). A4 point (e): the cycle check must not trust the declared `emits`
 * alone, or a definition that leaves `emits` empty hides a loop between two workflows whose actions really do emit.
 */
export function emittedEventsOf(definition: StoredDefinition, automation: AutomationRegistry): string[] {
  const out = new Set<string>(definition.emits ?? []);
  for (const step of allStepsOf<Step>(definition)) {
    if (step.type !== 'action') continue;
    for (const e of automation.emitsOfKind(step.action)) out.add(e);
  }
  return [...out];
}

/**
 * The platform's own namespace for workflow names. The system workflow behind each standard message is named
 * `notification:<code>` (M6-12), and a name is unique per tenant, so a tenant workflow in this namespace would make
 * the switch-on of that standard message fail on the unique index - a database error, not an answer - and the
 * automations list would show two rows with the same name and no way to tell them apart.
 */
export const SYSTEM_WORKFLOW_NAME_PREFIX = 'notification:';

/** Refused where the name is chosen, which is where it can still be changed. Both doors that take a name call this. */
export function assertNameAllowed(name: string): void {
  if (name.trim().toLowerCase().startsWith(SYSTEM_WORKFLOW_NAME_PREFIX))
    throw new ProblemError('bad_request', { errors: [{ field: 'name', code: 'name_reserved' }] });
}

export async function publishWorkflow(
  tx: TenantTx,
  deps: {
    clock: Clock;
    access: Access;
    automation: AutomationRegistry;
    /** who publishes, for the audit entry */
    actor: Actor;
    correlationId: string;
  },
  input: { name: string; triggerEvent: string; definition: StoredDefinition; allowChained?: boolean },
): Promise<{ id: string }> {
  const chained = input.allowChained === true;
  // permission before validation, as publishDraft does: a person who may not publish gets a plain 403, not 400
  // detail about a definition they could not publish anyway (M6-08)
  await deps.access.require('workflows.publish');
  // a workflow that may start from another workflow's action needs its own permission (PADR-051 layer 1)
  if (chained) await deps.access.require('workflows.publish_chained');
  assertNameAllowed(input.name);
  validateDefinition(input.definition, input.triggerEvent, deps.automation);
  // the escalation rule (PADR-051 05d 135): the publisher holds every permission the actions need, tenant-wide
  await assertPublisherMayPublish(
    tx,
    deps.access,
    deps.actor,
    input.definition,
    deps.automation,
    input.triggerEvent,
  );
  if (chained) {
    await assertNoChainCycle(
      tx,
      deps.automation,
      { name: input.name, triggerEvent: input.triggerEvent, definition: input.definition },
      { name: input.name },
    );
  }
  // M16-08a1: last, so a definition that is wrong in another way is told that first
  assertSetupsPublishable(input.definition);
  try {
    const now = deps.clock.now();
    const serialized = JSON.stringify(input.definition);
    const r = await tx.db
      .insertInto('platform.workflow')
      .values({
        name: input.name,
        trigger_event: input.triggerEvent,
        definition: serialized,
        allow_chained: chained,
        created_at: now,
      })
      .returning('id')
      .executeTakeFirstOrThrow();
    // M6-03: the first version of a brand-new workflow is pinned the same way a republish will be — an
    // in-flight run always reads workflow_version, never the live workflow row, so this row must exist
    // before any run of this workflow can take a step (see the one read site this feeds, below in this file).
    await tx.db
      .insertInto('platform.workflow_version')
      .values({
        workflow_id: r.id,
        version: 1,
        definition: serialized,
        trigger_event: input.triggerEvent,
        allow_chained: chained,
        content_hash: createHash('sha256').update(serialized).digest('hex'),
        published_by: deps.actor.kind === 'membership' ? deps.actor.id : null,
        published_at: now,
      })
      .execute();
    // Publishing changes what the system sends on its own: it is on the record, with who did it (IDs and codes only).
    await audit(tx, {
      actorType: deps.actor.kind,
      actorId: deps.actor.id,
      action: 'workflow.published',
      entityType: 'workflow',
      entityId: r.id,
      correlationId: deps.correlationId,
      data: { trigger_event: input.triggerEvent, chained, steps: stepCountOf(input.definition) },
    });
    return { id: r.id };
  } catch (e) {
    if ((e as { code?: string })?.code === '23505')
      throw new ProblemError('bad_request', { errors: [{ field: 'name', code: 'duplicate' }] });
    throw e;
  }
}

export interface Engine {
  eventKind: WorkKind;
  timerKind: WorkKind;
  /**
   * Is the step that handed this send off (a pool-a action, PADR-082 point 6) still worth running, right before the
   * provider is called? `key` is the step's execution key. The timer checked the step's guards when it handed the send
   * off; pool a may run it much later (a held pool, a retry delay), by which time the visit may be cancelled, rebooked
   * or moved. False: the guards of the step no longer hold; the send is then dropped, never sent. `'held'`: the
   * booking is held by a sync attention item — the send waits and asks again, and its own `drop_after` stops it
   * being sent late. A key that is not a workflow step's answers true (the send is not a workflow's to judge).
   */
  stepStillValid(tx: TenantTx, key: string): Promise<boolean | 'visit_moved' | 'held'>;
  /**
   * The runs already waiting about this visit follow its times, as after `booking.rescheduled`, without any event: no run is
   * started or woken by it. For the restore's read of Unite (M12-02b): a visit moved EARLIER would otherwise be reminded at
   * the old time, which is too late.
   */
  followBooking(tx: TenantTx, bookingId: string, correlationId: string): Promise<void>;
  /**
   * M16-08a2: the run hands its pass on now, in the caller's transaction, as it would after its own tick: the Setup it
   * still owes is started (with its timer), once. For a caller that ends a run from outside and must not lose the Setups
   * after it (the restore's reminder step, reminders.ts `endReminderRuns`). Answers the run started, or null when the run
   * owes nothing, or the Setup could not start (then the reason is on the run and staff are told).
   */
  handOn: HandOn;
}
/** See `Engine.handOn`. */
export type HandOn = (tx: TenantTx, runId: string, now: Date) => Promise<string | null>;

export function createWorkflowEngine(deps: EngineDeps): Engine {
  const { clock, registry, bus, automation } = deps;
  const breaker = deps.breaker ?? DEFAULT_BREAKER;
  const planFor = deps.planFor ?? (async () => PLANS.plan1);
  registry.register(historyPruneKind(clock, () => registry, deps.log));

  /**
   * One line of the run's per-step history (ids and codes only, `05d` 113-118). A step can be looked at again (a held
   * step, a resumed run), so a line is written once per (run, step, code); the pruner removes them at 90 days.
   * `at` dates the line when it records something that happened at another moment than now (a wait's timeout).
   */
  const recordStep = async (
    tx: TenantTx,
    runId: string,
    stepId: string,
    code: string,
    at?: Date,
  ): Promise<boolean> => {
    const r = await sql`insert into platform.workflow_run_step (run_id, step_id, outcome_code, created_at)
              select ${runId}, ${stepId}, ${code}, ${at ?? clock.now()}
              where not exists (select 1 from platform.workflow_run_step
                                where run_id = ${runId} and step_id = ${stepId} and outcome_code = ${code})`.execute(
      tx.db,
    );
    return Number(r.numAffectedRows ?? 0) > 0; // false: this line was written before
  };
  /** the pruner looks at a tenant 90 days after something happened in it, then re-arms itself from the data */
  const armPrune = (tx: TenantTx, correlationId: string, now: Date) =>
    armHistoryPrune(tx, registry, clock, correlationId, new Date(now.getTime() + STEP_RETENTION_DAYS * DAY));

  const bookingOf = async (tx: TenantTx, id: string) => {
    const r = await sql<{
      starts_at: Date;
      ends_at: Date;
      status: 'booked' | 'cancelled';
      rebooked_booking_id: string | null;
      location_id: string;
    }>`select starts_at, ends_at, status, rebooked_booking_id, location_id from platform.booking where id = ${id}`.execute(
      tx.db,
    );
    const b = r.rows[0];
    if (!b) throw new Error('booking_not_found'); // a missing record is an error, not "nothing to do" (PADR-019)
    return {
      startsAt: new Date(b.starts_at),
      endsAt: new Date(b.ends_at),
      status: b.status,
      rebooked: b.rebooked_booking_id !== null,
      locationId: b.location_id,
    };
  };
  /** A visit time a wait is anchored on (`VISIT_TIMES`), from a booking already read. */
  const anchorField = (b: { startsAt: Date; endsAt: Date }, anchor: Anchor): Date =>
    anchor === 'booking.ends_at' ? b.endsAt : b.startsAt;
  /**
   * The value a wait is anchored on, for the run's own record, or why it cannot be read (`blocked_*`). The one reader
   * for the timer, the re-anchor and the deadline caps. A visit time comes from the booking (`booking` when the caller
   * has it, else read; a missing booking is an error as before); the attended time from the visit's seats; a date field
   * from the typed field index, with the field condition's rules (`fieldAnchorValue`).
   */
  const anchorOf = async (
    tx: TenantTx,
    run: { entity_type: string; entity_id: string },
    anchor: Anchor,
    booking?: { startsAt: Date; endsAt: Date },
  ): Promise<Date | { blocked: string }> => {
    if (VISIT_TIMES.includes(anchor))
      return anchorField(booking ?? (await bookingOf(tx, run.entity_id)), anchor);
    if (anchor === 'booking_attendee.attended_at') {
      // publish refuses this anchor on any other record type; never read seats by another record's id regardless
      if (run.entity_type !== 'booking') return { blocked: 'blocked_wrong_entity' };
      const r = await sql<{ at: Date | null }>`
        select max(attended_at) as at from platform.booking_attendee
         where booking_id = ${run.entity_id} and status = 'attended'`.execute(tx.db);
      const at = r.rows[0]?.at;
      return at ? new Date(at) : { blocked: 'blocked_anchor_empty' };
    }
    return fieldAnchorValue(tx, anchor, { entityType: run.entity_type, entityId: run.entity_id });
  };

  /**
   * The first guard of a step that no longer holds, or null when all do. A booking guard on a run without a booking
   * fails loudly (`booking_not_found`); a module guard missing at run time (not registered in this process) fails closed.
   * One function for the timer (before it acts) and for `stepStillValid` (just before pool a calls the provider).
   */
  const failedGuard = async (
    tx: TenantTx,
    entity: { type: string; id: string },
    guards: readonly string[],
    step?: GuardStep,
  ): Promise<string | null> => {
    // B1: a booking run reads its booking before every action as before (a missing one is an error); any other run (a
    // Contact, an Inquiry) reads one only when a guard of the step needs it, so it acts without one.
    const b =
      entity.type === 'booking' || guards.some((g) => g === 'booking_active' || g === 'not_rebooked')
        ? await bookingOf(tx, entity.id)
        : undefined;
    for (const g of guards) {
      const mod = GUARDS.includes(g) ? undefined : automation.guard(g);
      // `missing_in_external` (PADR-046) never ends a run: it HOLDS the step while an open sync attention item is on
      // the booking (the step waits and looks again). The hold itself is applied after the guards, by the timer and by
      // `stepStillValid`, for every message step on a booking and for any step that names this guard.
      const ok =
        g === 'booking_active'
          ? b?.status === 'booked'
          : g === 'not_rebooked'
            ? b !== undefined && !b.rebooked
            : g === 'missing_in_external'
              ? true
              : mod
                ? await mod.check(tx, entity, step)
                : false;
      if (!ok) return g;
    }
    return null;
  };
  /**
   * The guards a step of a run must pass: its trigger's own (they hold for every step of its runs) and the step's.
   * One list for the timer and for `stepStillValid`. `record_state` is the declaration-only label for "every step
   * re-reads the record" (never a runnable guard; a step naming it is refused at publish); any other name a process
   * does not know fails closed in `failedGuard`.
   */
  const guardsOf = (triggerEvent: string, stepGuards: readonly string[] | undefined): string[] => [
    ...new Set([
      ...(automation.triggers().find((x) => x.eventType === triggerEvent)?.guards ?? []).filter(
        (g) => g !== 'record_state',
      ),
      ...(stepGuards ?? []),
    ]),
  ];
  /** PADR-046: an open "missing" or "needs attention" item holds a booking that came from an external system. */
  const attentionHeld = async (tx: TenantTx, bookingId: string): Promise<boolean> =>
    (
      await sql`
        select 1 from platform.sync_attention_item
         where booking_id = ${bookingId} and state = 'open' and kind = any(${[...ATTENTION_HOLD_KINDS]}::text[])
         limit 1`.execute(tx.db)
    ).rows.length > 0;

  const finish = async (
    tx: TenantTx,
    runId: string,
    state: 'completed' | 'exited' | 'dropped' | 'blocked',
    reason: string | null,
  ) => {
    const now = clock.now();
    const r = await sql<{ correlation_id: string }>`
      update platform.workflow_run set state = ${state}, reason = ${reason}, updated_at = ${now}
      where id = ${runId} returning correlation_id`.execute(tx.db);
    if (r.rows[0]) await armPrune(tx, r.rows[0].correlation_id, now);
  };

  /**
   * Stops a run that cannot go on safely: state `blocked` with the reason code (`blocked_*`), the same as a chain
   * stopped at its depth. Fail closed, audited, logged, never read as empty (`05d` 90). Used for a condition that cannot
   * be judged and for an anchored wait whose anchor cannot be read (M9-01).
   */
  const blockRun = async (
    tx: TenantTx,
    run: RunRow,
    workflowId: string,
    stepId: string,
    reason: string,
    stepIndex: number,
    now: Date,
  ): Promise<void> => {
    await recordStep(tx, run.id, stepId, reason);
    await finish(tx, run.id, 'blocked', reason);
    await audit(tx, {
      actorType: 'automation',
      actorId: workflowId,
      action: 'workflow.run_blocked',
      entityType: 'workflow_run',
      entityId: run.id,
      correlationId: run.correlation_id,
      data: { reason, step: stepId },
    });
    deps.log?.warn('automation.run_blocked', { reason_code: reason, ref_id: workflowId, count: stepIndex });
    // M6-04's open half: a run that stopped because a condition could not be judged is a run that will never send
    // what the clinic set it up to send, so a PERSON has to know. A blocked condition is a SETUP problem, the same for
    // every run of that workflow, so the notice is raised once a DAY per workflow and reason, not once per run: a
    // workflow that blocks on every visit must not bury the front desk in Tasks. The reason code only: a step id is a
    // value a tenant typed.
    await deps.notify?.(tx, {
      code: 'automation.run_blocked',
      workflowId,
      runId: run.id,
      correlationId: run.correlation_id,
      key: `wf_run_blocked:${workflowId}:${reason}:${DAY_KEY(now)}`,
      data: { reason },
    });
  };

  const limitFor = async (tx: TenantTx, wf: WorkflowRow, now: Date): Promise<number> => {
    if (now.getTime() - new Date(wf.created_at).getTime() < AUTOMATION_CAPS.newWorkflowDays * DAY)
      return breaker.fixedCapPerHour;
    const r = await sql<{ top: number | null }>`
      select max(c)::int as top from (
        select count(*) as c from platform.workflow_action_log
        where workflow_id = ${wf.id} and created_at >= ${new Date(now.getTime() - 7 * DAY)}
          and created_at < ${new Date(now.getTime() - HOUR)}
        group by date_trunc('hour', created_at)) h`.execute(tx.db);
    return Math.max(breaker.fixedCapPerHour, breaker.baselineMultiplier * (r.rows[0]?.top ?? 0));
  };

  /**
   * When a waiting step stops being worth running. A wait that ends before the anchor (a reminder before a visit) is
   * useless once the anchor has passed; a wait that ends after it (a follow-up) gets the trigger's own expiry.
   */
  const deadlineFor = (anchor: Date, offsetMs: number, triggerEvent: string): Date =>
    offsetMs <= 0
      ? anchor
      : new Date(
          anchor.getTime() +
            offsetMs +
            (automation.triggers().find((t) => t.eventType === triggerEvent)?.expiry.dropAfterMs ?? DAY),
        );

  const expiryOf = (triggerEvent: string): number =>
    automation.triggers().find((t) => t.eventType === triggerEvent)?.expiry.dropAfterMs ?? DAY;

  /**
   * The deadline a fixed or event wait at step `i` gives the run: the wait's own end plus the trigger's expiry. It never
   * lengthens a deadline set by the last anchored wait before it when that wait ends at or before its anchor (a
   * reminder before a visit): such a run is useless once the visit has started, however long it waits after, so the
   * deadline is the smallest of the stored one, the wait's own and the anchor field's value as the record holds it
   * now (a visit moved earlier shortens it; one moved later never lengthens it - M6-04d change 4).
   */
  const waitDeadline = async (
    tx: TenantTx,
    run: RunRow,
    steps: readonly Step[],
    i: number,
    start: Date,
    lengthMs: number,
    triggerEvent: string,
  ): Promise<Date> => {
    const own = start.getTime() + lengthMs + expiryOf(triggerEvent);
    let last: Step | undefined;
    for (let k = i - 1; k >= 0 && last === undefined; k--)
      if (steps[k]?.type === 'wait_anchor') last = steps[k];
    if (last?.type !== 'wait_anchor' || last.offsetMs > 0) return new Date(own);
    const stored = (
      await sql<{
        deadline: Date | null;
      }>`select deadline from platform.workflow_run where id = ${run.id}`.execute(tx.db)
    ).rows[0]?.deadline;
    // an anchor that cannot be read now cuts nothing here; the stored deadline still holds
    const at = await anchorOf(tx, run, last.anchor);
    const visit = at instanceof Date ? at.getTime() : own;
    return new Date(Math.min(own, visit, stored ? new Date(stored).getTime() : own));
  };

  /**
   * A run past the last anchored wait before step `i`, where that wait ends at or before its anchor (a reminder before
   * a visit), is useless once the visit has started - also when the visit moved EARLIER while the run sat in a fixed
   * or event wait, or held a later step. Its deadline is cut to the anchor field as the record holds it now, never
   * lengthened (isolation review of M6-04d, finding 1); a step past it is then dropped and recorded, never sent. A
   * visit moved later is not followed here: the stored, earlier deadline stays (conservative).
   *
   * No notice is raised for a step dropped this way. The engine has no staff or owner notice for a dropped step at all
   * (an `expired` step is a history line and a `dropped` run, the same as A4 (d)); the only "visit moved" notice is
   * the send path's staff Task when `stepStillValid` answers `visit_moved` for a send already handed to pool a. A
   * notice for dropped steps would be a new notice code and is left to the task file (re-review of M6-04d, low 3).
   */
  const capToAnchor = async (
    tx: TenantTx,
    run: { id: string; entity_type: string; entity_id: string },
    steps: readonly Step[],
    i: number,
    booking?: { startsAt: Date; endsAt: Date },
  ): Promise<void> => {
    let last: Step | undefined;
    for (let k = i - 1; k >= 0 && last === undefined; k--)
      if (steps[k]?.type === 'wait_anchor') last = steps[k];
    if (last?.type !== 'wait_anchor' || last.offsetMs > 0) return;
    const visit = await anchorOf(tx, run, last.anchor, booking);
    if (!(visit instanceof Date)) return; // nothing to cut to: the stored deadline stays (conservative)
    await sql`update platform.workflow_run set deadline = ${visit}
               where id = ${run.id} and (deadline is null or deadline > ${visit})`.execute(tx.db);
  };

  /**
   * The run's PINNED definition (M6-03), for the consumer's reads: the version row, or the live row when the run is
   * pinned to the live version and no version row exists (a workflow published before M6-03, as in the timer). A run
   * pinned to an older version with no row is left to the timer, which dead-letters it.
   */
  const PINNED_FROM = sql`
      from platform.workflow_run r
      join platform.workflow w on w.id = r.workflow_id
      left join platform.workflow_version v on v.workflow_id = r.workflow_id and v.version = r.workflow_version`;
  const PINNED_OK = sql`(v.workflow_id is not null or w.version = r.workflow_version)`;
  const PINNED_DEFINITION = sql`(case when v.workflow_id is not null then v.definition else w.definition end)`;

  /** Move a sleeping run's timer to `due`; when the timer is being handled right now, add one for `due`. */
  const moveTimer = async (tx: TenantTx, runId: string, due: Date, correlationId: string): Promise<void> => {
    const moved = await sql`update platform.work_item set not_before = ${due}
              where tenant_id = platform.current_tenant_id() and kind = ${WORKFLOW_TIMER_KIND}
                and ref_id = ${runId} and state = 'ready'`.execute(tx.db);
    // the timer is being handled right now: it may put the run back to sleep for the old time, so add one for the
    // new time (no dedupe key: the old item returns to ready on its own). Whichever wakes first acts; the other
    // finds the run finished or re-reads the record and sleeps again.
    if (moved.numAffectedRows === 0n)
      await enqueue(tx, registry, clock, {
        kind: WORKFLOW_TIMER_KIND,
        correlationId,
        refType: 'workflow_run',
        refId: runId,
        notBefore: due,
      });
  };

  // ---- event consumer: re-anchor sleeping runs, then start runs -----------------------------------------------------
  async function reanchor(tx: TenantTx, ev: EventRow, now: Date): Promise<void> {
    // which anchors this event can move: a reschedule the visit's times, a seat's attendance the attended time, a
    // `<entity>.field_changed` the date fields of that record (M9-01). Any other event moves nothing.
    const moved = ev.type === 'booking.rescheduled';
    const attendance = ev.entity_type === 'booking' && ATTENDANCE_EVENTS.includes(ev.type);
    const fieldChanged = ev.type === `${ev.entity_type}.field_changed`;
    if (!moved && !attendance && !fieldChanged) return;
    // the run's own pinned version (M6-04d change 7), every run locked once, in id order
    const runs = await sql<RunRow & { definition: StoredDefinition; trigger_event: string }>`
      select r.*, ${PINNED_DEFINITION} as definition,
             (case when v.workflow_id is not null then v.trigger_event else w.trigger_event end) as trigger_event
      ${PINNED_FROM}
      where r.state = 'waiting' and r.entity_type = ${ev.entity_type} and r.entity_id = ${ev.entity_id} and ${PINNED_OK}
      order by r.id
      for update of r`.execute(tx.db);
    if (runs.rows.length === 0) return;
    const booking = moved ? await bookingOf(tx, ev.entity_id) : undefined;
    for (const run of runs.rows) {
      const steps = stepsOfRun(run.definition, run.setup_id);
      const step = steps[run.step_index];
      // A fixed or event wait (or a held step after one) counts from when it was reached and does not follow the
      // record; but a visit moved EARLIER still cuts the deadline of a run past a reminder before it.
      if (step?.type !== 'wait_anchor') {
        if (moved) await capToAnchor(tx, run, steps, run.step_index, booking);
        continue;
      }
      if (run.anchor_value === null) continue; // not reached yet: the timer reads the record when it gets there
      const follows =
        moved ||
        (attendance ? step.anchor === 'booking_attendee.attended_at' : !VISIT_ANCHORS.includes(step.anchor));
      if (!follows) continue;
      const anchor = await anchorOf(tx, run, step.anchor, booking);
      if (!(anchor instanceof Date)) {
        // cleared, archived or unreadable since the run went to sleep: the timer wakes NOW and blocks the run with
        // its named reason (one place blocks a run), so the old time never acts
        await moveTimer(tx, run.id, now, ev.correlation_id);
        continue;
      }
      const due = new Date(anchor.getTime() + step.offsetMs);
      await sql`update platform.workflow_run set anchor_value = ${anchor},
                deadline = ${deadlineFor(anchor, step.offsetMs, run.trigger_event)},
                updated_at = ${now} where id = ${run.id}`.execute(tx.db);
      await moveTimer(tx, run.id, due, ev.correlation_id);
    }
  }

  /**
   * An event about a run's own record wakes a run waiting for it (`wait_event`, M6-04d). Only when the event happened
   * after the run reached the step - compared on ONE clock, the database's: the event's id and the step's
   * `wait_started` line id are both `uuidv7()` made by the database at insert time, so a test clock (or a worker's
   * clock) far from the database's can never make an older event look newer - and before the step's timeout. The
   * run's row lock (taken here and by the timer) and its step index decide a race with the timeout: exactly one
   * of them moves the run on. An automation-made event wakes a run only when its workflow allows chained events, the
   * same rule as starting one.
   */
  async function wakeWaiters(tx: TenantTx, ev: EventRow, now: Date): Promise<void> {
    // Which runs of this record wait for this event is read from each run's pinned definition, in the run's own Setup,
    // through setups.ts (M16-08a1, M16-08a2), without a lock; only those runs are then locked, as the SQL filter on the
    // stored steps did before. Two queries per event whatever the number of runs; a record has at most one waiting run
    // per automation and Setup (workflow_run_one_active_setup), and an automation has at most ten Setups.
    const waiting = await sql<{
      id: string;
      step_index: number;
      setup_id: string | null;
      definition: StoredDefinition;
    }>`
      select r.id, r.step_index, r.setup_id, ${PINNED_DEFINITION} as definition
      ${PINNED_FROM}
      where r.state = 'waiting' and r.entity_id = ${ev.entity_id} and r.entity_type = ${ev.entity_type}
        and r.anchor_value is not null and ${PINNED_OK} and w.status <> 'archived'`.execute(tx.db);
    const ids = waiting.rows
      .filter((r) => {
        const step = stepsOfRun(r.definition, r.setup_id)[r.step_index];
        return step?.type === 'wait_event' && step.event === ev.type;
      })
      .map((r) => r.id);
    if (ids.length === 0) return;
    const runs = await sql<RunRow & { definition: StoredDefinition; allow_chained: boolean }>`
      select r.*, ${PINNED_DEFINITION} as definition,
             (case when v.workflow_id is not null then v.allow_chained else w.allow_chained end) as allow_chained
      ${PINNED_FROM}
      where r.id = any(${ids}::uuid[]) and r.state = 'waiting' and r.entity_id = ${ev.entity_id}
        and r.entity_type = ${ev.entity_type} and r.anchor_value is not null and ${PINNED_OK} and w.status <> 'archived'
      order by r.id
      for update of r`.execute(tx.db);
    for (const run of runs.rows) {
      // judged again under the lock: the run may have moved on between the two reads
      const step = stepsOfRun(run.definition, run.setup_id)[run.step_index];
      if (step?.type !== 'wait_event' || step.event !== ev.type || run.anchor_value === null) continue;
      if (ev.origin === 'automation' && (!run.allow_chained || ev.chain_depth > MAX_CHAIN_DEPTH)) continue;
      // the timeout has passed: the timer ends or continues the run, the late event changes nothing
      if (now.getTime() >= new Date(run.anchor_value).getTime() + step.timeoutMs) continue;
      const after = await sql`
        select 1 from platform.workflow_run_step
         where run_id = ${run.id} and step_id = ${step.id} and outcome_code = ${WAIT_STARTED}
           and id < ${ev.id}::uuid`.execute(tx.db);
      if (after.rows.length === 0) continue; // an event from before the step was reached
      await recordStep(tx, run.id, step.id, 'event_received');
      // the step is passed in this transaction: a second event, or the timer, finds the run on the next step
      // an automation-made event carries its chain on: what the run does next is one link deeper than it
      await sql`update platform.workflow_run set step_index = ${run.step_index + 1}, anchor_value = null,
                chain_depth = greatest(chain_depth, ${ev.chain_depth}), updated_at = ${now}
                where id = ${run.id}`.execute(tx.db);
      await moveTimer(tx, run.id, now, ev.correlation_id);
    }
  }

  /**
   * A run a workflow WOULD have started, stopped before its first step: on the run history as `blocked` with its reason,
   * logged and noticed once a day per workflow and reason, never silent. One row per (version, event), as for a run.
   */
  async function startBlocked(
    tx: TenantTx,
    wf: WorkflowRow,
    ev: EventRow,
    now: Date,
    reason: string,
    count: number,
    data: Record<string, number>,
  ): Promise<void> {
    const blocked = await sql<{ id: string }>`
      insert into platform.workflow_run
        (workflow_id, workflow_version, entity_type, entity_id, trigger_event_id, trigger_entity_version, origin,
         chain_depth, state, reason, correlation_id, created_at, updated_at)
      values (${wf.id}, ${wf.version}, ${ev.entity_type}, ${ev.entity_id}, ${ev.id}, ${ev.entity_version}, ${ev.origin},
              ${ev.chain_depth}, 'blocked', ${reason}, ${ev.correlation_id}, ${now}, ${now})
      on conflict do nothing
      returning id`.execute(tx.db);
    if (!blocked.rows[0]) return;
    await armPrune(tx, ev.correlation_id, now);
    deps.log?.warn('automation.run_blocked', { reason_code: reason, ref_id: wf.id, count });
    await deps.notify?.(tx, {
      code: 'automation.run_blocked',
      workflowId: wf.id,
      runId: blocked.rows[0].id,
      correlationId: ev.correlation_id,
      key: `wf_run_blocked:${wf.id}:${reason}:${DAY_KEY(now)}`,
      data: { reason, ...data },
    });
  }

  async function startRuns(tx: TenantTx, ev: EventRow, now: Date): Promise<void> {
    const wfs = await sql<WorkflowRow>`
      select id, trigger_event, definition, allow_chained, status, version, created_at from platform.workflow
      where trigger_event = ${ev.type} and status = 'active'
      order by id`.execute(tx.db);
    const trigger = automation.triggers().find((t) => t.eventType === ev.type);
    // A late event of a transition trigger starts nothing (PADR-051 `05d` 88, M6-05). "Late" = another event for the
    // same record already reports a higher record version. That is a lower bound of the record's real version (a write
    // that emits no event is invisible here), so it can miss some staleness but never skips a current event. The
    // compare is in SQL: the version is a bigint, and as text '10' < '9'. A `start` trigger is never skipped (its run
    // re-reads the record before every step), so a reminder survives consumer lag.
    // M16-08c: which newer events count. A trigger with `lateBy: 'same_type'` ("lead stage changed") is late only behind a
    // newer event of its own type, so "set the stage, then a field" loses no start. A field-changed automation with a
    // filter is late only behind a newer change of the SAME field, read from the events' changed fields (never from the
    // record version): before, a change of another field dropped its start without a trace.
    const skipsLate = trigger?.onLateEvent === 'skip' && wfs.rows.length > 0;
    const newerEvent = async (o: { sameType: boolean; field?: string }): Promise<boolean> =>
      (
        await sql<{ late: boolean }>`
          select exists (
            select 1 from platform.business_event
            where entity_type = ${ev.entity_type} and entity_id = ${ev.entity_id}
              and entity_version > ${ev.entity_version}::bigint
              and (${!o.sameType} or type = ${ev.type})
              and (${o.field === undefined} or data->'changedFields' @> ${JSON.stringify([o.field ?? ''])}::jsonb)
          ) as late`.execute(tx.db)
      ).rows[0]?.late === true;
    const byField = ev.type.endsWith('.field_changed');
    const lateLog = (count: number) =>
      deps.log?.info('automation.event_late', { reason_code: 'late_event', ref_id: ev.id, count });
    const late = skipsLate ? await newerEvent({ sameType: trigger?.lateBy === 'same_type' }) : false;
    if (late && !(byField && wfs.rows.some((wf) => wf.definition.triggerFilter !== undefined))) {
      lateLog(wfs.rows.length);
      return;
    }
    // M9-02: the fields this update changed (a field-changed event only); none for any other event
    const changed = Array.isArray(ev.data?.changedFields) ? (ev.data.changedFields as unknown[]) : [];
    // A field-changed event without the list (written by a copy older than schema 54, during a rolling deploy) starts
    // no filtered workflow: never silent, so the skip is logged once for the event.
    const filtered = wfs.rows.filter((wf) => wf.definition.triggerFilter !== undefined).length;
    if (ev.type.endsWith('.field_changed') && !Array.isArray(ev.data?.changedFields) && filtered > 0)
      deps.log?.warn('automation.filter_no_data', {
        reason_code: 'filter_no_data',
        ref_id: ev.id,
        count: filtered,
      });
    for (const wf of wfs.rows) {
      // The trigger filter: a workflow meant for one field starts nothing when the update left that field alone. No
      // run row at all (not exited, not blocked): for this workflow nothing happened.
      const only = wf.definition.triggerFilter?.changedField;
      if (only !== undefined && !changed.includes(only)) continue;
      // M16-08c: the late rule per automation (see above): a filtered one by its own field, the others as the event
      if (skipsLate && byField && only !== undefined) {
        // a newer change of the same field is a newer event: no newer event at all, nothing to ask
        if (late && (await newerEvent({ sameType: true, field: only }))) {
          lateLog(1);
          continue;
        }
      } else if (late) {
        lateLog(1);
        continue;
      }
      // The origin rule: an automation-made event starts only workflows published as chained. By design, no record.
      if (ev.origin === 'automation' && !wf.allow_chained) continue;
      // The depth limit is different: a workflow that WOULD have run is stopped, so the stop is on the run history
      // (state exited, reason chain_depth_exceeded) and logged, never silent.
      if (ev.origin === 'automation' && ev.chain_depth > MAX_CHAIN_DEPTH) {
        await startBlocked(tx, wf, ev, now, 'chain_depth_exceeded', ev.chain_depth, {
          depth: ev.chain_depth,
        });
        continue;
      }
      // A definition that cannot be read at all must not run: it fails closed the way a chain past its depth does - a run
      // row that is `blocked` from the start (no step, no message), the log line and the staff notice - and the other
      // automations of this event still start. The reason is a code: never a Setup's title.
      const first = setupsOf<Step>(wf.definition)[0];
      if (first === undefined) {
        await startBlocked(tx, wf, ev, now, UNREADABLE, 0, {});
        continue;
      }
      // PADR-046 (Stage 09 note): EVERY trigger of a sync-origin CANCELLATION waits out the grace hold, whatever the
      // workflow says: the clinic may be re-booking the patient in Unite (cancel and recreate); a workflow may lengthen
      // it, never shorten it
      const grace = graceOf(wf.definition, ev.origin, ev.type);
      // M16-08a2: the event starts the run of the FIRST Setup only (`startSetup`, which also says what happens when one of
      // the two uniqueness rules refuses it). That run, at its first pause or its end, starts the next Setup.
      const started = await startSetup(
        tx,
        {
          workflowId: wf.id,
          version: wf.version,
          definition: wf.definition,
          triggerEvent: ev.type,
          entityType: ev.entity_type,
          entityId: ev.entity_id,
          triggerEventId: ev.id,
          triggerEntityVersion: ev.entity_version,
          origin: ev.origin,
          chainDepth: ev.chain_depth,
          correlationId: ev.correlation_id,
          createdAt: now,
          grace,
        },
        first,
        now,
      );
      if (!started) continue; // refused: nothing more to do, and nothing lost (see `startSetup`)
      const runId = started.id;
      // M9-03 fast path: a run started by `booking.created` judges its trigger's own booking guards now, so a booking
      // cancelled or rebooked while its event waited in the queue ends the run at once and no wait is ever scheduled.
      // Only the built-in booking guards: a module guard may hold or act on failure, which only the timer does. Same
      // exit codes as the timer's guard check. A booking that cannot be found is not judged here: the run is made and
      // the timer fails it loudly at wake-up, as before, so the fast path never fails the event for every workflow.
      // Judged once for the event, for all Setups: the pass ends with this run (M16-08a2).
      if (ev.type === 'booking.created') {
        const failed = await failedGuard(
          tx,
          { type: ev.entity_type, id: ev.entity_id },
          guardsOf(ev.type, undefined).filter((g) => g === 'booking_active' || g === 'not_rebooked'),
        ).catch((e: unknown) => {
          if (e instanceof Error && e.message === 'booking_not_found') return null;
          throw e;
        });
        if (failed !== null) {
          await finish(tx, runId, 'exited', failed === 'not_rebooked' ? 'rebooked' : 'guard_failed');
          if (started.next !== null) await endPass(tx, runId);
          deps.log?.info('automation.run_exited_at_start', { reason_code: failed, ref_id: wf.id });
          continue;
        }
      }
      await queueRun(tx, runId, ev.correlation_id, new Date(now.getTime() + grace));
    }
  }

  /** The grace hold of a sync-origin trigger (PADR-046): the workflow's own, and at least SYNC_CANCEL_GRACE_MS for a cancel. */
  const graceOf = (definition: StoredDefinition, origin: string, triggerEvent: string): number =>
    origin === 'sync'
      ? Math.max(definition.syncGraceMs ?? 0, triggerEvent === 'booking.cancelled' ? SYNC_CANCEL_GRACE_MS : 0)
      : 0;

  /** The timer of a run, once per run (its dedupe key). */
  const queueRun = (tx: TenantTx, runId: string, correlationId: string, notBefore: Date) =>
    enqueue(tx, registry, clock, {
      kind: WORKFLOW_TIMER_KIND,
      correlationId,
      refType: 'workflow_run',
      refId: runId,
      notBefore,
      dedupeKey: `run:${runId}`,
    });

  /**
   * The steps an opening passed for this run's Setup before the run began (reminders.ts `passOverdueReminders` marks them
   * on an earlier run of the same pass, by step id): step id -> the mark's code and time.
   */
  const passedInPass = async (tx: TenantTx, run: RunRow): Promise<Map<string, { code: string; at: Date }>> =>
    new Map(
      (
        await sql<{ step_id: string; code: string; at: Date }>`
          select distinct on (s.step_id) s.step_id, s.outcome_code as code, s.created_at as at
            from platform.workflow_run_step s join platform.workflow_run r on r.id = s.run_id
           where r.workflow_id = ${run.workflow_id} and r.entity_type = ${run.entity_type}
             and r.entity_id = ${run.entity_id} and r.trigger_event_id = ${run.trigger_event_id} and r.id <> ${run.id}
             and s.outcome_code = any(${[...PASSED_CODES]}::text[])
           order by s.step_id, s.created_at`.execute(tx.db)
      ).rows.map((x) => [x.step_id, { code: x.code, at: new Date(x.at) }]),
    );

  /** The pass of this run goes no further: no later Setup is started by it. */
  const endPass = async (tx: TenantTx, runId: string): Promise<void> => {
    await sql`update platform.workflow_run set next_setup_id = null
              where id = ${runId} and next_setup_id is not null`.execute(tx.db);
  };

  /**
   * Inserts the run of one Setup: the only insert of an ordinary run (M16-08a2). `startRuns` calls it for the first Setup of
   * an event, `handOn` for the next one. The run carries its Setup's id and the id of the Setup after it, which it must
   * start at its first pause or its end. A later Setup's run copies the event's facts from the run before it, also its
   * start time: its deadline and every step's `drop_after` count from the event, so a held pass never sends late.
   *
   * Two unique indexes decide whether the run is made, and `on conflict do nothing` leans on both (isolation audit of M6,
   * 2026-12-04, finding L2; both per Setup since 000084, an empty Setup id counting as `setup_1`):
   *   workflow_run_start_once (tenant, workflow, version, event id, Setup)
   *     - the same business event delivered twice starts one run of each Setup, not two. This is the dedupe that makes the
   *       consumer safe to retry: the work queue may hand the same event over again after a crash or a lease that ran out.
   *       It is keyed on the event's own id, so it holds however late the second delivery is.
   *   workflow_run_one_active_setup (tenant, workflow, record, Setup) where state = 'waiting'
   *     - one live run of a Setup per record: a second event about the same booking does not start a second chase while
   *       the first is still waiting.
   * Both are per TENANT. The version is part of the first key on purpose: a re-published workflow is a new version with its
   * own runs, so an event delivered again after a re-publish would start a run on the new version - the second index then
   * refuses it while the first run is still waiting, which is the behaviour M6-05 wants (runs stay on their own version).
   *
   * When one refuses, the run in the way decides (decided with amendment 2 to PADR-101):
   *   - it has the same trigger event, whatever its version: the event came again, and the pass ends here;
   *   - it still has to hand on: its own pass will look at the later Setups, on the record as it is then, so this ends here;
   *   - it is another event's waiting run that has handed on already: this Setup is busy for the record, so the next one
   *     is tried;
   *   - it is gone by the time it is looked up: the same Setup is tried again (a few times, then it fails loudly).
   * Answers the run made, with the Setup it must still start, or null when none was made.
   */
  async function startSetup(
    tx: TenantTx,
    p: {
      workflowId: string;
      version: number;
      definition: StoredDefinition;
      triggerEvent: string;
      entityType: string;
      entityId: string;
      triggerEventId: string;
      triggerEntityVersion: string | number;
      origin: string;
      chainDepth: number;
      correlationId: string;
      createdAt: Date;
      grace: number;
    },
    setup: Setup<Step>,
    now: Date,
  ): Promise<{ id: string; next: string | null } | null> {
    // never a guessed window: a run whose deadline is not the trigger's own would drop a later Setup's step in silence
    const trigger = automation.triggers().find((t) => t.eventType === p.triggerEvent);
    if (!trigger) throw new Error(TRIGGER_NOT_KNOWN);
    const deadline = new Date(p.createdAt.getTime() + trigger.expiry.dropAfterMs + p.grace);
    let current: Setup<Step> | null = setup;
    let tries = 0;
    while (current !== null) {
      const next = setupAfter<Step>(p.definition, current.id)?.id ?? null;
      const ins = await sql<{ id: string }>`
        insert into platform.workflow_run
          (workflow_id, workflow_version, entity_type, entity_id, trigger_event_id, trigger_entity_version, origin,
           chain_depth, grace_pending, deadline, correlation_id, created_at, updated_at, setup_id, next_setup_id)
        values (${p.workflowId}, ${p.version}, ${p.entityType}, ${p.entityId}, ${p.triggerEventId}, ${p.triggerEntityVersion},
                ${p.origin}, ${p.chainDepth}, ${p.grace > 0}, ${deadline}, ${p.correlationId}, ${p.createdAt}, ${now},
                ${current.id}, ${next})
        on conflict do nothing
        returning id`.execute(tx.db);
      const id = ins.rows[0]?.id;
      if (id) {
        await armPrune(tx, p.correlationId, now);
        return { id, next };
      }
      const occupant = (
        await sql<{ trigger_event_id: string; next_setup_id: string | null }>`
          select trigger_event_id, next_setup_id from platform.workflow_run
           where workflow_id = ${p.workflowId} and coalesce(setup_id, 'setup_1') = ${current.id}
             and (trigger_event_id = ${p.triggerEventId} or (entity_id = ${p.entityId} and state = 'waiting'))
           order by (trigger_event_id = ${p.triggerEventId}) desc
           limit 1`.execute(tx.db)
      ).rows[0];
      if (!occupant) {
        tries++;
        if (tries >= SETUP_START_TRIES) throw new Error('setup_start_conflict');
        continue;
      }
      if (occupant.trigger_event_id === p.triggerEventId || occupant.next_setup_id !== null) return null;
      current = setupAfter<Step>(p.definition, current.id);
      tries = 0;
    }
    return null;
  }

  /**
   * The definition a run is pinned to (M6-03): its version's row, or the live row while the run is on the live version.
   * Null when nothing says any more what that version was.
   */
  const pinnedOf = async (
    tx: TenantTx,
    runId: string,
  ): Promise<{ definition: StoredDefinition; trigger_event: string } | null> =>
    (
      await sql<{ definition: StoredDefinition; trigger_event: string }>`
        select ${PINNED_DEFINITION} as definition,
               (case when v.workflow_id is not null then v.trigger_event else w.trigger_event end) as trigger_event
        ${PINNED_FROM}
        where r.id = ${runId} and ${PINNED_OK}`.execute(tx.db)
    ).rows[0] ?? null;

  /**
   * The later Setups of a run's pass do not start (M16-08a2): written on the run's history (the Setup's id and a code),
   * logged, and staff are told the way a run blocked at its start is (`startBlocked`): once a day per automation and
   * reason. Codes and ids only: never a Setup's title.
   */
  async function setupsNotStarted(
    tx: TenantTx,
    run: Pick<RunRow, 'id' | 'workflow_id' | 'correlation_id'>,
    setupId: string,
    reason: string,
    now: Date,
  ): Promise<void> {
    await recordStep(tx, run.id, setupId, reason, now);
    deps.log?.warn(SETUPS_NOT_STARTED, { reason_code: reason, ref_id: run.workflow_id });
    await deps.notify?.(tx, {
      code: SETUPS_NOT_STARTED,
      workflowId: run.workflow_id,
      runId: run.id,
      correlationId: run.correlation_id,
      key: `wf_setups_not_started:${run.workflow_id}:${reason}:${DAY_KEY(now)}`,
      data: { reason },
    });
  }

  /**
   * The run hands its pass on (M16-08a2): it takes the Setup it must still start (once: the update answers it to one
   * caller only) and starts that Setup's run in the same transaction, so a crash keeps both or neither. Called after a tick
   * that reached a wait, a hold or an end, and on a last failed attempt (the timer handler).
   */
  async function handOn(tx: TenantTx, run: RunRow, now: Date): Promise<string | null> {
    const taken = (
      await sql<{ next: string }>`
        update platform.workflow_run r set next_setup_id = null
          from (select id, next_setup_id from platform.workflow_run
                 where id = ${run.id} and next_setup_id is not null for update) prev
         where r.id = prev.id
        returning prev.next_setup_id as next`.execute(tx.db)
    ).rows[0]?.next;
    if (taken === undefined) return null;
    const pinned = await pinnedOf(tx, run.id);
    const setup = pinned ? setupOfRun<Step>(pinned.definition, taken) : null;
    if (!pinned || !setup) {
      // the version the run is pinned to is gone, or has no such Setup: nothing is guessed, and it is not silent
      await setupsNotStarted(tx, run, taken, SETUP_NOT_FOUND, now);
      return null;
    }
    if (!automation.triggers().some((t) => t.eventType === pinned.trigger_event)) {
      // a process without the trigger (or a trigger retired since the run began): said, never started on a guessed deadline
      await setupsNotStarted(tx, run, taken, TRIGGER_NOT_KNOWN, now);
      return null;
    }
    const grace = graceOf(pinned.definition, run.origin, pinned.trigger_event);
    const createdAt = new Date(run.created_at);
    const started = await startSetup(
      tx,
      {
        workflowId: run.workflow_id,
        version: run.workflow_version,
        definition: pinned.definition,
        triggerEvent: pinned.trigger_event,
        entityType: run.entity_type,
        entityId: run.entity_id,
        triggerEventId: run.trigger_event_id,
        triggerEntityVersion: run.trigger_entity_version,
        origin: run.origin,
        chainDepth: run.chain_depth,
        correlationId: run.correlation_id,
        createdAt,
        grace,
      },
      setup,
      now,
    );
    if (!started) return null;
    const holdEnds = new Date(createdAt.getTime() + grace);
    await queueRun(tx, started.id, run.correlation_id, holdEnds > now ? holdEnds : now);
    return started.id;
  }

  const eventKind: WorkKind = {
    name: WORKFLOW_EVENT_KIND,
    pool: 'b',
    priority: 1,
    orderingKey: 'none',
    expiry: { kind: 'never', reason: 'a business event must be seen by the engine, however late' },
    // PADR-098: runs while suspended; the engine then runs transactional steps only (tenant_suspended)
    pause: { maintenance: 'hold', suspended: 'run' },
    retry: { maxAttempts: 10, baseDelayMs: 1000, maxDelayMs: 60_000 },
    leaseMs: 60_000,
    timeoutMs: 20_000,
    deadLetterOwner: 'clinic_needs_attention',
    handler: async (ctx) => {
      const d = await ctx.details();
      if (d.refType !== 'business_event' || !d.refId) return { status: 'dead', errorCode: 'bad_work_item' };
      const eventId = d.refId;
      return ctx.inTenant(async (tx) => {
        const r = await sql<EventRow>`
          select id, type, origin, entity_type, entity_id, correlation_id, chain_depth, entity_version, data
          from platform.business_event where id = ${eventId}`.execute(tx.db);
        const ev = r.rows[0];
        if (!ev) return { status: 'dead' as const, errorCode: 'event_not_found' };
        const now = clock.now();
        await consumeOnce(tx, 'workflow', ev.id, async () => {
          await reanchor(tx, ev, now);
          await wakeWaiters(tx, ev, now);
          await startRuns(tx, ev, now);
        });
        await ctx.completeIn(tx);
        return { status: 'done' as const };
      });
    },
  };

  /**
   * What one look at a run ends with. `done`: the work item is completed in the same transaction, by the one place after the
   * tick. `passEnds`: the run stopped for a reason that is the whole pass's (the automation archived, a sync cancel
   * rebooked within its grace hold): no later Setup is started.
   */
  type TickOutcome =
    | { status: 'done'; passEnds?: true }
    /** `keepsPlace` (M16-08c, a busy record): the run did not reach a wait of its own, so nothing is handed on */
    | { status: 'reschedule'; notBefore: Date; keepsPlace?: true }
    | { status: 'dead'; errorCode: string };
  const DONE: TickOutcome = { status: 'done' };
  const PASS_ENDS: TickOutcome = { status: 'done', passEnds: true };

  /**
   * One look at a waiting run, its row locked by the caller: re-reads the workflow and the record, then walks the run's
   * steps until it waits, is held, or ends. It never completes the work item itself: the one place after it does.
   */
  async function tick(tx: TenantTx, run: RunRow, now: Date): Promise<TickOutcome> {
    if (run.state !== 'waiting') return DONE;
    // The workflow's own id and status (a pause stops in-flight runs regardless of version — a
    // workflow-level switch, PADR-051). The step itself runs on the version it was PINNED to at run
    // creation (run.workflow_version), never the workflow's current live definition: a republish must
    // not change what an in-flight run does (M6-03, the version-pinning criterion).
    const wr = await sql<
      WorkflowRow & { id: string } // the live row also carries this run's fallback (see below)
    >`
      select id, trigger_event, definition, allow_chained, status, version, created_at
      from platform.workflow where id = ${run.workflow_id}`.execute(tx.db);
    const wfRow = wr.rows[0];
    if (!wfRow) return { status: 'dead' as const, errorCode: 'workflow_not_found' };
    if (wfRow.status === 'paused') {
      // HOLD, never exit (PADR-051 `05d` 83): the run stays `waiting` and this tick ends without rescheduling, so
      // a held run is not a poll. `resumeWorkflow` wakes every waiting run of the workflow; each then re-reads
      // its record, drops a step whose deadline passed meanwhile (logged on the run) and sleeps again if it is
      // not due. Exiting here (the old behaviour) killed every scheduled reminder on any pause or breaker trip.
      return DONE;
    }
    // M6-03 (isolation-auditor, 2026-11-28): archive is terminal (no un-archive), so an archived
    // workflow's in-flight runs stop too, the same as paused — never left to keep sending. The full
    // "cancel in-flight" option (a deliberate choice at pause/republish time) is M6-05.
    if (wfRow.status === 'archived') {
      await finish(tx, run.id, 'exited', 'workflow_archived');
      return PASS_ENDS;
    }
    const vr = await sql<WorkflowVersionRow>`
      select workflow_id, version, definition, trigger_event, allow_chained
      from platform.workflow_version
      where workflow_id = ${run.workflow_id} and version = ${run.workflow_version}`.execute(tx.db);
    let pinned = vr.rows[0];
    if (!pinned) {
      // No workflow_version row for this run's pinned version. Two real causes, both legitimate, not
      // corruption: (a) a workflow published before M6-03 (migrations run as crm_owner under FORCE RLS
      // with no tenant context, so a migration-time backfill cannot see any rows to backfill — this is
      // a genuine platform constraint, not an oversight: migration-reviewer, 2026-11-28); (b) a rolling
      // deploy where an older copy's publishWorkflow (pre-M6-03) created a run with no version row. In
      // both cases, if the run is still pinned to exactly the workflow's CURRENT live version, the live
      // row IS that version's content (nothing has republished since), so it is correct, not a pinning
      // violation, to run the step from it. Only a run pinned to an OLDER version than the live one,
      // with no row to prove what that version was, is a genuine inconsistency — dead-letter only that.
      if (run.workflow_version !== wfRow.version)
        return { status: 'dead' as const, errorCode: 'workflow_version_not_found' };
      pinned = {
        workflow_id: wfRow.id,
        version: wfRow.version,
        definition: wfRow.definition,
        trigger_event: wfRow.trigger_event,
        allow_chained: wfRow.allow_chained,
      };
    }
    const wf = { id: wfRow.id, status: wfRow.status, created_at: wfRow.created_at, ...pinned };
    // M16-08a2: the run walks its own Setup (`runSetup`). One it cannot find takes no step and goes to the dead letters
    // loudly: never a guess at "the first Setup".
    const setup = runSetup(wf.definition, run.setup_id);
    if (setup === null) return { status: 'dead' as const, errorCode: 'definition_not_runnable' };
    const steps = setup.steps;
    let anchor = run.anchor_value ? new Date(run.anchor_value) : null;
    // M16-08a2: reminders of this Setup passed at an opening before its run began (only a later Setup can have them)
    const passed = setupsOf(wf.definition)[0]?.id === setup.id ? new Map() : await passedInPass(tx, run);

    if (run.grace_pending) {
      // PADR-046: the external system's cancel was held; a rebooking in the meantime means nobody cancelled
      if ((await bookingOf(tx, run.entity_id)).rebooked) {
        await finish(tx, run.id, 'exited', 'rebooked');
        return PASS_ENDS; // nobody cancelled: no Setup of this event has anything to do
      }
      await sql`update platform.workflow_run set grace_pending = false where id = ${run.id}`.execute(tx.db);
    }

    // A condition, of a condition step or of a Setup, judged on the record as it is now (`05d` 90): true, false, or
    // why it cannot be judged.
    const judge = (step: ConditionStep): Promise<ConditionVerdict> =>
      evaluateCondition(
        tx,
        step,
        { entityType: run.entity_type, entityId: run.entity_id },
        {
          clock,
          locationId: async () => {
            if (run.entity_type === 'booking') return (await bookingOf(tx, run.entity_id)).locationId;
            // M16-08b: office hours for another record type whose facts port names its Location (a lead)
            const facts = automation.recordFacts(run.entity_type);
            if (!facts?.locationFact) return null;
            const at = await facts.read(
              tx,
              { entityType: run.entity_type, entityId: run.entity_id },
              facts.locationFact,
            );
            return typeof at === 'string' ? at : null;
          },
          contactTags: automation.contactTags(),
          visits: automation.visits(),
          facts: automation.recordFacts(run.entity_type),
          people: automation.recordPeople(),
          // a booking run's people are the seats its trigger is about: a no-show or a cancellation run asks
          // about the person whose seat moved, not only the ones still coming
          seatStates:
            automation.triggers().find((t) => t.eventType === wf.trigger_event)?.seatStates ??
            SEAT_STATES_BOOKED,
        },
      );

    // M16-08a2: a Setup's conditions are judged ONCE, in the first look at its run, after the grace hold and before its
    // first step; never again (the Setup's own action may change the field). Every condition is judged: one that cannot
    // be read blocks the Setup, also with `any`; not true ends the run as `setup_not_matched`. Either way the pass goes on
    // to the next Setup. History lines carry the condition's id and a code, never a title.
    if (setup.conditions.length > 0 && run.setup_checked_at === null) {
      const verdicts: ConditionVerdict[] = [];
      for (const c of setup.conditions)
        verdicts.push(c.type === 'condition' ? await judge(c) : { blocked: UNREADABLE });
      const result = judgeSetup(setup.mode, verdicts);
      if (typeof result === 'object') {
        const at = verdicts.findIndex((v) => typeof v === 'object');
        await blockRun(tx, run, wf.id, setup.conditions[at]?.id ?? setup.id, result.blocked, 0, now);
        return DONE;
      }
      for (const [k, c] of setup.conditions.entries())
        await recordStep(tx, run.id, c.id, verdicts[k] === 'true' ? 'condition_true' : SETUP_CONDITION_FALSE);
      // judged: the time says so on the run, whether the Setup goes on or ends here
      await sql`update platform.workflow_run set setup_checked_at = ${now} where id = ${run.id}`.execute(
        tx.db,
      );
      if (result === 'no_match') {
        await finish(tx, run.id, 'exited', SETUP_NOT_MATCHED);
        return DONE;
      }
    }

    // When the step in hand became due: the end of the wait before it, else the start of the run. A step's own
    // `drop_after` counts from here, so a step held for hours (breaker, allowance, an open attention item) keeps
    // its original window instead of getting a fresh one at every look.
    // a sync-origin run waited out its grace hold first (PADR-046): the step's window starts when that ended
    const graceMs =
      run.origin === 'sync'
        ? Math.max(
            wf.definition.syncGraceMs ?? 0,
            wf.trigger_event === 'booking.cancelled' ? SYNC_CANCEL_GRACE_MS : 0,
          )
        : 0;
    let dueAt = new Date(new Date(run.created_at).getTime() + graceMs);
    // a run moved past an event wait (by its event, or by its timeout before a later step held it) resumes on the
    // step after it: that step became due when the wait ended, not when the run started (M6-04d change 6)
    const passedWait = run.step_index > 0 ? steps[run.step_index - 1] : undefined;
    if (passedWait?.type === 'wait_event') {
      const ended = await sql<{ created_at: Date }>`
        select created_at from platform.workflow_run_step
         where run_id = ${run.id} and step_id = ${passedWait.id}
           and outcome_code in ('event_received', 'wait_timeout')
         order by created_at limit 1`.execute(tx.db);
      if (ended.rows[0]) dueAt = new Date(ended.rows[0].created_at);
    }
    for (let i = run.step_index; i < steps.length; i++) {
      const step = steps[i] as Step;
      const mark = passed.get(step.id);
      // only for the time it was made for: the step became due (by the visit as it is now) before the mark was made. A visit
      // moved later since then has a new time ahead, and its reminder goes then
      if (mark && dueAt.getTime() <= mark.at.getTime()) {
        // its time passed while the business was closed and it was named then: never sent late, the run goes on after it
        await recordStep(tx, run.id, step.id, mark.code, mark.at);
        await sql`update platform.workflow_run set step_index = ${i + 1}, anchor_value = null, updated_at = ${now}
                  where id = ${run.id}`.execute(tx.db);
        anchor = null;
        continue;
      }
      if (step.type === 'wait_anchor') {
        // an anchor with no value or one that cannot be read (a date field cleared, archived or unreadable; a
        // visit nobody attended) blocks the run with its reason: never counted from now, never fired early
        const at = await anchorOf(tx, run, step.anchor);
        if (!(at instanceof Date)) {
          await blockRun(tx, run, wf.id, step.id, at.blocked, i, now);
          return DONE;
        }
        anchor = at;
        const due = new Date(anchor.getTime() + step.offsetMs);
        dueAt = due;
        await sql`update platform.workflow_run set step_index = ${i}, anchor_value = ${anchor},
                  deadline = ${deadlineFor(anchor, step.offsetMs, wf.trigger_event)}, updated_at = ${now}
                  where id = ${run.id}`.execute(tx.db);
        if (now < due) return { status: 'reschedule' as const, notBefore: due };
        await recordStep(tx, run.id, step.id, 'wait_over');
        continue;
      }
      if (step.type === 'wait' || step.type === 'wait_event') {
        // The moment the run reached this wait is stored the first time and reused at every wake-up (the run is
        // still on this step and the moment is set), so a retried, moved or extra timer never restarts the wait
        // and an extra wake-up never pushes a timeout out.
        const reached = run.step_index === i && run.anchor_value !== null;
        const start = reached ? new Date(run.anchor_value as Date) : now;
        const lengthMs = step.type === 'wait' ? step.durationMs : step.timeoutMs;
        const end = new Date(start.getTime() + lengthMs);
        const deadline = await waitDeadline(tx, run, steps, i, start, lengthMs, wf.trigger_event);
        await sql`update platform.workflow_run set step_index = ${i}, anchor_value = ${start},
                  deadline = ${deadline}, updated_at = ${now} where id = ${run.id}`.execute(tx.db);
        // the line's database-made id is what an event is ordered against (see `wakeWaiters`)
        if (step.type === 'wait_event' && !reached) await recordStep(tx, run.id, step.id, WAIT_STARTED);
        dueAt = end;
        if (now < end) return { status: 'reschedule' as const, notBefore: end };
        if (step.type === 'wait') {
          // the steps after it carry the wait's start in their execution key: the same on every wake-up
          anchor = start;
          await recordStep(tx, run.id, step.id, 'wait_over');
          continue;
        }
        // Before giving up: an event that committed after the step was reached but has not been consumed yet
        // (consumer lag; or an id made at insert, before a commit that landed around the step) is the event path,
        // not a timeout (isolation review of M6-04d, finding 3). Same record, same origin and chain rule as the
        // consumer; the window starts at the `wait_started` line. It is dated at the wait's start, the earliest it
        // can have arrived, so a later step's own `drop_after` is never lengthened by the lag.
        const pending = await sql<{ chain_depth: number }>`
          select e.chain_depth from platform.business_event e
           where e.entity_type = ${run.entity_type} and e.entity_id = ${run.entity_id} and e.type = ${step.event}
             and exists (
               select 1 from platform.workflow_run_step s
                where s.run_id = ${run.id} and s.step_id = ${step.id} and s.outcome_code = ${WAIT_STARTED}
                  and e.id > s.id
                  -- and before the timeout ended, on the same (database) clock: an event committed after it is
                  -- late, as the consumer would judge it, even when this timer runs late (re-review, medium 1)
                  and uuid_extract_timestamp(e.id)
                      < uuid_extract_timestamp(s.id) + ${step.timeoutMs}::bigint * interval '1 millisecond')
             and (e.origin <> 'automation' or (${wf.allow_chained} and e.chain_depth <= ${MAX_CHAIN_DEPTH}))
           order by e.id limit 1`.execute(tx.db);
        const arrived = pending.rows[0];
        if (arrived) {
          await recordStep(tx, run.id, step.id, 'event_received', start);
          run.chain_depth = Math.max(run.chain_depth, arrived.chain_depth);
          await sql`update platform.workflow_run set step_index = ${i + 1}, anchor_value = null,
                    chain_depth = ${run.chain_depth}, updated_at = ${now} where id = ${run.id}`.execute(
            tx.db,
          );
          anchor = null;
          dueAt = start;
          continue;
        }
        // the event did not come in time (it would have moved the run past this step under the same row lock)
        await recordStep(tx, run.id, step.id, 'wait_timeout', end);
        if (step.onTimeout === 'exit') {
          await finish(tx, run.id, 'exited', 'wait_timeout');
          return DONE;
        }
        // passed in this transaction: a late event finds the run on the next step and changes nothing
        await sql`update platform.workflow_run set step_index = ${i + 1}, anchor_value = null, updated_at = ${now}
                  where id = ${run.id}`.execute(tx.db);
        anchor = null; // the same key the steps after it get when the run resumes on them
        continue;
      }
      if (step.type === 'condition') {
        // A condition lets the run go on only while it is true. It never sends: a false one ends the run
        // (`condition_false`), and one that cannot be evaluated BLOCKS it: state `blocked` with the reason code
        // (`blocked_*`), the same as a chain stopped at its depth. Fail closed, audited, logged, never read as
        // empty (`05d` 90).
        const verdict = await judge(step);
        if (verdict === 'true') {
          await recordStep(tx, run.id, step.id, 'condition_true');
          continue;
        }
        if (verdict === 'false') {
          await recordStep(tx, run.id, step.id, 'condition_false');
          await finish(tx, run.id, 'exited', 'condition_false');
          return DONE;
        }
        await blockRun(tx, run, wf.id, step.id, verdict.blocked, i, now);
        return DONE;
      }
      // a visit moved earlier while the run waited (or held this step) is followed before the deadline is read
      if (run.entity_type === 'booking') await capToAnchor(tx, run, steps, i);
      const runDeadline = (
        await sql<{ deadline: Date | null }>`
        select deadline from platform.workflow_run where id = ${run.id}`.execute(tx.db)
      ).rows[0]?.deadline;
      // the step's own window can only shorten the run's deadline (A4 (d))
      const ownEnd = step.dropAfterMs !== undefined ? new Date(dueAt.getTime() + step.dropAfterMs) : null;
      const deadline =
        runDeadline && ownEnd
          ? new Date(Math.min(new Date(runDeadline).getTime(), ownEnd.getTime()))
          : runDeadline
            ? new Date(runDeadline)
            : ownEnd;
      // A run that was holding for a merge and reaches its deadline (also when the worker came back late) is
      // blocked with a notice, never dropped silently.
      const mergeBlock = async () => {
        await recordStep(tx, run.id, step.id, MERGE_BLOCKED);
        await finish(tx, run.id, 'blocked', MERGE_BLOCKED);
        deps.log?.warn('automation.run_blocked', { reason_code: MERGE_BLOCKED, ref_id: wf.id, count: i });
        await deps.notify?.(tx, {
          code: 'automation.run_blocked',
          workflowId: wf.id,
          runId: run.id,
          correlationId: run.correlation_id,
          // one notice per run: each held run is about its own Contact
          key: `wf_run_blocked:${run.id}:${MERGE_BLOCKED}`,
          data: { reason: MERGE_BLOCKED },
        });
        return DONE;
      };
      if (deadline && now >= deadline) {
        const heldForMerge = await sql`
          select 1 from platform.workflow_run_step
           where run_id = ${run.id} and step_id = ${step.id} and outcome_code = 'held_merge'`.execute(tx.db);
        if (heldForMerge.rows.length > 0) return mergeBlock();
        await recordStep(tx, run.id, step.id, 'expired');
        await finish(tx, run.id, 'dropped', 'expired');
        return DONE;
      }
      // M16-08f: the action's own window from when the step became due (a message about a lead: 24 hours). Past it this
      // step is `expired` and the run goes on, so a resumed automation never sends an old message.
      const windowMs = automation
        .actions()
        .filter((a) => a.kind === step.action)
        .map((a) => a.stepDropAfterMs?.(run.entity_type))
        .filter((ms): ms is number => ms !== undefined);
      if (windowMs.length > 0 && now.getTime() >= dueAt.getTime() + Math.min(...windowMs)) {
        await recordStep(tx, run.id, step.id, 'expired');
        deps.log?.info('automation.step_skipped', { reason_code: 'expired', ref_id: wf.id });
        continue;
      }
      const guardStep: GuardStep = { action: step.action, params: step.params ?? {} };
      const failed = await failedGuard(
        tx,
        { type: run.entity_type, id: run.entity_id },
        guardsOf(wf.trigger_event, step.guards),
        guardStep,
      );
      // An open merge proposal is not the end of the matter: it is resolved in days, and a run it ended would
      // silently lose the staff Task its workflow exists for. The run waits and looks again, like an attention
      // hold, until its deadline; still merging at the last look, it is blocked and staff get one notice.
      // Only an open proposal is worth waiting for: a Contact already merged away (or otherwise gone) is final,
      // and the run exits at once (the module's read-only `waitFor` answers which of the two it is).
      if (
        failed === MERGE_GUARD &&
        (await automation.guard(MERGE_GUARD)?.waitFor?.(tx, { type: run.entity_type, id: run.entity_id }))
      ) {
        const next = new Date(now.getTime() + HELD_RECHECK_MS);
        if (!deadline || next < deadline) {
          await recordStep(tx, run.id, step.id, 'held_merge');
          return { status: 'reschedule' as const, notBefore: next };
        }
        return mergeBlock();
      }
      if (failed !== null) {
        const mod = GUARDS.includes(failed) ? undefined : automation.guard(failed);
        const code = failed === 'not_rebooked' ? 'rebooked' : (mod?.failCode ?? 'guard_failed');
        await mod?.onFail?.(tx, {
          entity: { type: run.entity_type, id: run.entity_id },
          step: guardStep,
          key: `${run.id}|${step.id}|${anchor ? ISO(anchor) : '-'}`,
          run: { id: run.id, workflowId: wf.id, correlationId: run.correlation_id },
        });
        await recordStep(tx, run.id, step.id, code);
        // A message guard (one that judges only some actions) on a step that is NOT transactional skips that step
        // and the run goes on, exactly as the action itself skips a marketing message nobody consented to: a
        // missing marketing consent must not cost the patient every later reminder of the same run.
        // M16-08f: by the step's own purpose (an answer to a lead stops here too, so "set stage: contacted" after it
        // never runs as if the person was answered), not by the record's allowance rule
        const transactionalStep = automation
          .actions()
          .filter((a) => a.kind === step.action)
          .some((a) =>
            typeof a.transactional === 'function'
              ? a.transactional(step.params ?? {})
              : a.transactional === true,
          );
        if (mod?.actions !== undefined && !transactionalStep) {
          deps.log?.info('automation.step_skipped', { reason_code: code, ref_id: wf.id });
          continue;
        }
        await finish(tx, run.id, 'exited', code);
        return DONE;
      }
      // PADR-046 (absence handling): while an open "missing" or "needs attention" item holds a booking that came from
      // an external system, a MESSAGE step waits (the appointment may be gone in Unite, and the patient must not be
      // reminded of a visit nobody has confirmed). The run keeps its deadline: if nobody looks in time it expires.
      if (
        run.entity_type === 'booking' &&
        step.type === 'action' &&
        (step.action.startsWith('send_') || (step.guards ?? []).includes('missing_in_external'))
      ) {
        if (await attentionHeld(tx, run.entity_id)) {
          await recordStep(tx, run.id, step.id, 'held_attention');
          return { status: 'reschedule' as const, notBefore: new Date(now.getTime() + HELD_RECHECK_MS) };
        }
      }
      const key = `${run.id}|${step.id}|${anchor ? ISO(anchor) : '-'}`;
      const seen = await sql`select 1 from platform.workflow_action_log where execution_key = ${key}`.execute(
        tx.db,
      );
      if (seen.rows.length === 0) {
        const kindDefs = automation.actions().filter((a) => a.kind === step.action);
        // Patient safety first: a kind with ANY transactional action registered is never held, so a reminder cannot
        // be held (and then expire unsent) because a marketing action shares its kind. The send action (M6-10)
        // decides per template category; until then the budget still counts these, it just never stops them.
        const transactional = kindDefs.some((a) =>
          typeof a.transactional === 'function'
            ? a.transactional(step.params ?? {}, { entityType: run.entity_type })
            : a.transactional === true,
        );
        // PADR-098: while the tenant is suspended only transactional steps run (a reminder, a confirmation); any
        // other step is skipped with `tenant_suspended`, like a message guard on a non-transactional step, and the
        // run goes on to its next step (the send path re-checks the effective category itself). Checked BEFORE the
        // circuit breaker, so a skipped step never counts towards, trips or warns about it.
        if (!transactional && (await tenantStandingIn(tx)).suspended) {
          await recordStep(tx, run.id, step.id, 'tenant_suspended');
          deps.log?.info('automation.step_skipped', { reason_code: 'tenant_suspended', ref_id: wf.id });
          continue;
        }
        const used = await sql<{ n: number }>`
          select count(*)::int as n from platform.workflow_action_log
          where workflow_id = ${wf.id} and created_at > ${new Date(now.getTime() - HOUR)}`.execute(tx.db);
        const limit = await limitFor(tx, wf, now);
        if ((used.rows[0]?.n ?? 0) >= limit) {
          // Several runs can see the trip at once (the limit is soft): only the one that pauses it reports it.
          const paused = await sql<{ id: string }>`
            update platform.workflow set status = 'paused', pause_reason = 'circuit_breaker'
            where id = ${wf.id} and status = 'active' returning id`.execute(tx.db);
          if (paused.rows[0]) {
            await audit(tx, {
              actorType: 'automation',
              actorId: wf.id,
              action: 'workflow.breaker_tripped',
              entityType: 'workflow',
              entityId: wf.id,
              correlationId: run.correlation_id,
              data: { limit, used: used.rows[0]?.n ?? 0 },
            });
            deps.log?.warn('automation.breaker_tripped', {
              reason_code: 'circuit_breaker',
              ref_id: wf.id,
              count: used.rows[0]?.n ?? 0,
            });
            // the tenant admin and platform operations are told the workflow is paused (`05e` §12.1 point 1)
            await deps.notify?.(tx, {
              code: 'automation.breaker_tripped',
              workflowId: wf.id,
              runId: run.id,
              correlationId: run.correlation_id,
              // one notice per trip: only the run that paused the workflow gets here, and a replay of that
              // same step finds the Task already made
              key: `wf_breaker_trip:${wf.id}:${ISO(now)}`,
              data: { limit, used: used.rows[0]?.n ?? 0 },
            });
          }
          // HOLD this run too (M6-05): it stays `waiting`, exactly like the runs the pause finds. Exiting it here
          // lost its reminder for good; resume wakes it, it re-reads its record and goes if still valid in time.
          await recordStep(tx, run.id, step.id, 'held_breaker');
          return DONE;
        }
        // The SOFT limit (`05e` §12.1 point 1, M6-07): the action goes through, and the tenant admin and
        // platform operations are told BEFORE the hard cap pauses the workflow. The hourly count is a rolling
        // window and stays above the threshold once crossed, so `soft_warned_at` makes this once an hour
        // instead of once per action.
        const soft = Math.floor(limit * breaker.softFraction);
        if (soft > 0 && (used.rows[0]?.n ?? 0) >= soft) {
          const warned = await sql<{ id: string }>`
            update platform.workflow set soft_warned_at = ${now}
            where id = ${wf.id}
              and (soft_warned_at is null or soft_warned_at <= ${new Date(now.getTime() - HOUR)})
            returning id`.execute(tx.db);
          if (warned.rows[0]) {
            await audit(tx, {
              actorType: 'automation',
              actorId: wf.id,
              action: 'workflow.breaker_warning',
              entityType: 'workflow',
              entityId: wf.id,
              correlationId: run.correlation_id,
              data: { limit, soft, used: used.rows[0]?.n ?? 0 },
            });
            deps.log?.warn('automation.breaker_soft_limit', {
              reason_code: 'circuit_breaker_soft',
              ref_id: wf.id,
              count: used.rows[0]?.n ?? 0,
            });
            await deps.notify?.(tx, {
              code: 'automation.breaker_soft_limit',
              workflowId: wf.id,
              runId: run.id,
              correlationId: run.correlation_id,
              // at most one notice an hour, like the warning itself
              key: `wf_breaker_soft:${wf.id}:${ISO(new Date(Math.floor(now.getTime() / HOUR) * HOUR))}`,
              data: { limit, soft, used: used.rows[0]?.n ?? 0 },
            });
          }
        }
        // The plan allowance (PADR-022, M6-09). A transactional action (a reminder or a confirmation) is never
        // refused. Any other waits once the month's budget is used up AND its 7-day grace is over: the run keeps
        // its deadline, so it goes when the allowance returns (a new month, a bigger plan) before it expires, and
        // is dropped as `expired` when it does not. Held, never failed and never lost.
        const plan = await planFor(tx);
        const allowance = await checkAutomationAllowance(tx, plan, now, transactional);
        if (!allowance.ok) {
          // logged once per held step (the history line is written once), not at every hourly look
          if (await recordStep(tx, run.id, step.id, 'held_allowance'))
            deps.log?.warn('automation.allowance_held', {
              reason_code: 'allowance_exhausted',
              ref_id: wf.id,
              count: allowance.used,
            });
          return {
            status: 'reschedule' as const,
            notBefore: new Date(now.getTime() + ALLOWANCE_RECHECK_MS),
          };
        }
        // the owning module's implementation of the kind, else the engine's executor (B2). A pool-a action (an
        // external effect, A4 (g)) has NO fallback: with no implementation it would run inline here, in pool b, which
        // is exactly what its declaration forbids, so it fails loudly instead.
        const poolA = kindDefs.some((a) => a.pool === 'a');
        const impl = automation.actionImpl(step.action);
        if (poolA && !impl) throw new Error(`action ${step.action} runs in pool a and has no implementation`);
        const act = impl ?? deps.executor;
        // what the work in pool a may wait: the step's own deadline, and never longer than the action's own expiry
        // counted from now (a step with no wait before it would otherwise inherit the trigger's window, weeks)
        const actionEnd = new Date(
          now.getTime() + Math.min(...kindDefs.map((a) => a.expiry.dropAfterMs), 365 * DAY),
        );
        const handOffBy = deadline && deadline < actionEnd ? deadline : actionEnd;
        const outcome = await act(tx, {
          key,
          stepId: step.id,
          dropAfter: poolA ? handOffBy : deadline,
          action: step.action,
          params: step.params ?? {},
          run: {
            id: run.id,
            workflowId: wf.id,
            workflowVersion: run.workflow_version,
            triggerEventId: run.trigger_event_id,
            entityType: run.entity_type,
            entityId: run.entity_id,
            chainDepth: run.chain_depth,
            correlationId: run.correlation_id,
          },
          // What an action actually publishes is NOT checked against its declared `emits` here (independent
          // review, 2026-12-03). The declaration is a publish-time promise used by the cycle check; at run time
          // the chain-depth limit (3) and the breaker are what bound a chain, so an action that emitted an
          // undeclared event could lengthen a chain but never run away. Enforcing it here would also break the
          // A4 fixture, whose event comes from the step's own parameter.
          emit: (etx, e) =>
            bus.emit(etx, {
              type: e.type,
              origin: 'automation',
              entityType: e.entityType,
              entityId: e.entityId,
              entityVersion: e.entityVersion,
              correlationId: run.correlation_id,
              causationId: run.trigger_event_id,
              chainDepth: run.chain_depth + 1,
            }),
        });
        // the step did not act (a template that cannot be used, a consent that is missing): the run ends with the
        // action's code; nothing is logged as done and nothing counts against the allowance
        // M16-08c: the record is held by an erasure or a merge: nothing was written. The step keeps its PLACE (no later
        // Setup starts before it: a later Setup sees the changes made above it) and is looked at again in a few seconds.
        // Busy for longer than BUSY_LIMIT_MS: it fails like any error, so the normal retry, the dead letter and its
        // alert take over (and the last attempt hands on); nothing waits for ever in silence.
        // The time counts from the FIRST busy line of this run and step: a step that is reached again much later and is busy
        // again goes straight to the normal retry.
        if (outcome === 'busy') {
          await recordStep(tx, run.id, step.id, BUSY_CODE);
          const since = (
            await sql<{ at: Date }>`select created_at as at from platform.workflow_run_step
              where run_id = ${run.id} and step_id = ${step.id} and outcome_code = ${BUSY_CODE}`.execute(
              tx.db,
            )
          ).rows[0]?.at;
          if (since && now.getTime() - new Date(since).getTime() >= BUSY_LIMIT_MS)
            throw new Error('automation_record_busy');
          return {
            status: 'reschedule' as const,
            notBefore: new Date(now.getTime() + BUSY_RETRY_MS),
            keepsPlace: true as const,
          };
        }
        // M16-08c: a target that is gone (a retired stage, a person who left) blocks the Setup, as an unreadable condition
        // does: one notice a day per automation and reason, and the next Setup goes on (the timer hands on)
        if (typeof outcome === 'object' && outcome !== null && 'blocked' in outcome) {
          if (!CODE.test(outcome.blocked))
            throw new Error(`action ${step.action} returned a result that is not a code`);
          await blockRun(tx, run, wf.id, step.id, outcome.blocked, i, now);
          return DONE;
        }
        if (typeof outcome === 'object' && outcome !== null) {
          const skipped = 'skipped' in outcome;
          const code = skipped ? outcome.skipped : outcome.stopped;
          // run history and logs take codes only: an action that returns anything else is a bug, never free text
          if (!CODE.test(code)) throw new Error(`action ${step.action} returned a result that is not a code`);
          await recordStep(tx, run.id, step.id, code);
          deps.log?.info(skipped ? 'automation.step_skipped' : 'automation.step_stopped', {
            reason_code: code,
            ref_id: wf.id,
          });
          if (skipped) continue; // the run goes on to its next step
          await finish(tx, run.id, 'exited', code);
          return DONE;
        }
        await sql`insert into platform.workflow_action_log
                  (workflow_id, run_id, step_id, action, execution_key, created_at)
                  values (${wf.id}, ${run.id}, ${step.id}, ${step.action}, ${key}, ${now})`.execute(tx.db);
        if (poolA && outcome !== 'handed_off')
          throw new Error(`action ${step.action} runs in pool a and must hand its effect off`);
        // a pool-a action only QUEUED its effect (it may still be dropped or end unknown there): the line says so,
        // so run history never claims a message went out
        await recordStep(tx, run.id, step.id, outcome === 'handed_off' ? 'handed_off' : 'done');
        // counted in the action's own transaction; each warning level is raised once a month, by the action
        // that crosses it. The notice now reaches people too (M6-07 wired `notify` to the admin-alert Task),
        // which closes M6-09's open half: it was an audit row and a log line nobody sees.
        const crossed = await recordAutomationAction(tx, plan, now);
        if (crossed !== null) {
          await audit(tx, {
            actorType: 'automation',
            actorId: wf.id,
            action: 'usage.allowance_warning',
            entityType: 'workflow',
            entityId: wf.id,
            correlationId: run.correlation_id,
            data: { limit: 'automation_actions_month', level: crossed },
          });
          deps.log?.warn('automation.allowance_warning', {
            reason_code: `level_${crossed}`,
            ref_id: wf.id,
          });
          await deps.notify?.(tx, {
            code: 'automation.allowance_warning',
            workflowId: wf.id,
            runId: run.id,
            correlationId: run.correlation_id,
            // one notice per level per month: the same guard the audit row has
            key: `usage_allowance:${AUTOMATION_ACTIONS}:${periodOf(now)}:${crossed}`,
            data: { limit: AUTOMATION_ACTIONS, level: crossed },
          });
          // M11-04: and by e-mail, through the outbox work item queued in this transaction
          await deps.usageCrossed?.(tx, {
            limit: AUTOMATION_ACTIONS,
            level: crossed,
            period: periodOf(now),
            correlationId: run.correlation_id,
          });
        }
      } else {
        await recordStep(tx, run.id, step.id, 'already_done');
      }
    }
    await finish(tx, run.id, 'completed', null);
    return DONE;
  }

  // ---- timer: one work item per run, re-reads the record at wake-up ---------------------------------------------------
  const timerKind: WorkKind = {
    name: WORKFLOW_TIMER_KIND,
    pool: 'b',
    priority: 1,
    orderingKey: 'none',
    // the handler applies each run's deadline itself, so a late step is recorded as dropped, not silently lost
    expiry: { kind: 'never', reason: 'the handler drops an expired step and records it on the run' },
    // PADR-098: runs while suspended; the engine then runs transactional steps only (tenant_suspended)
    pause: { maintenance: 'hold', suspended: 'run' },
    retry: { maxAttempts: 10, baseDelayMs: 1000, maxDelayMs: 60_000 },
    leaseMs: 60_000,
    timeoutMs: 20_000,
    deadLetterOwner: 'clinic_needs_attention',
    handler: async (ctx) => {
      try {
        const d = await ctx.details();
        if (d.refType !== 'workflow_run' || !d.refId) return { status: 'dead', errorCode: 'bad_work_item' };
        const runId = d.refId;
        return await ctx.inTenant(async (tx) => {
          const now = clock.now();
          const rr =
            await sql<RunRow>`select * from platform.workflow_run where id = ${runId} for update`.execute(
              tx.db,
            );
          const run = rr.rows[0];
          if (!run) return { status: 'dead' as const, errorCode: 'run_not_found' };
          const outcome = await tick(tx, run, now);
          // the one place after a tick: what every look at a run ends with
          if (run.state === 'waiting' && run.next_setup_id !== null && outcome.status !== 'dead') {
            // M16-08a2: a run that reached a wait, a hold or an end starts the next Setup, in this transaction. Not when the
            // automation is paused or its breaker tripped (the run still waits and goes on in order after the resume),
            // and not when the whole pass ended (archived, rebooked within the grace hold).
            const after = (
              await sql<{
                state: string;
              }>`select state from platform.workflow_run where id = ${run.id}`.execute(tx.db)
            ).rows[0];
            if (outcome.status === 'done' && outcome.passEnds) await endPass(tx, run.id);
            else if (
              (outcome.status === 'reschedule' && !outcome.keepsPlace) ||
              (after !== undefined && after.state !== 'waiting')
            )
              await handOn(tx, run, now);
          }
          if (outcome.status === 'done') {
            await ctx.completeIn(tx);
            return { status: 'done' as const };
          }
          if (outcome.status === 'reschedule')
            return { status: 'reschedule' as const, notBefore: outcome.notBefore };
          return outcome;
        });
      } catch (e) {
        // M16-08a2: a Setup that fails on every attempt must not lose the Setups after it. On the LAST attempt the next
        // Setup is started in a transaction of its own, and the error goes on to the dead letters as before. Also after a
        // timeout and a failure before the tick (see `handOnAtLastAttempt`). A tick that returns `dead` hands nothing on:
        // its item stays with staff, who retry it, and the retry hands on.
        await handOnAtLastAttempt(ctx);
        throw e;
      }
    },
  };

  /**
   * The last-attempt hand-on of the timer (see its handler). It runs only once the tick's own transaction is over (the
   * handler is in its `catch`), and it is fenced by the item's row, locked here:
   *   - still claimed by this attempt, with this failure its last (the pool will record it dead), or
   *   - already recorded dead by the pool for this attempt: after a timeout the pool does not wait for the handler. No
   *     other attempt of this item runs then; a staff retry is a new attempt, and the hand-on itself is taken once (`handOn`).
   * The run is found from the item, so a failure before the tick (reading the item's details) is covered too. Never
   * throws: the handler's own error is what counts. When the hand-on fails as well, staff are told in a second try.
   */
  async function handOnAtLastAttempt(ctx: WorkContext): Promise<void> {
    let run: RunRow | undefined;
    try {
      await ctx.inTenant(async (tx) => {
        const item = (
          await sql<{
            state: string;
            attempt: number;
            failures: number;
            ref_type: string | null;
            ref_id: string | null;
          }>`
            select state, attempt, failures, ref_type, ref_id from platform.work_item
             where id = ${ctx.item.id} for update`.execute(tx.db)
        ).rows[0];
        if (!item || item.attempt !== ctx.item.attempt || item.ref_type !== 'workflow_run' || !item.ref_id)
          return;
        const last =
          (item.state === 'claimed' && item.failures + 1 >= timerKind.retry.maxAttempts) ||
          item.state === 'dead';
        if (!last) return;
        run = (
          await sql<RunRow>`select * from platform.workflow_run where id = ${item.ref_id} for update`.execute(
            tx.db,
          )
        ).rows[0];
        if (!run || run.state !== 'waiting' || run.next_setup_id === null) return;
        await handOn(tx, run, clock.now());
      });
    } catch {
      const stuck = run;
      if (!stuck?.next_setup_id) return;
      try {
        await ctx.inTenant((tx) =>
          setupsNotStarted(tx, stuck, stuck.next_setup_id as string, HAND_ON_FAILED, clock.now()),
        );
      } catch {
        deps.log?.warn(SETUPS_NOT_STARTED, { reason_code: HAND_ON_FAILED, ref_id: stuck.workflow_id });
      }
    }
  }

  const stepStillValid = async (tx: TenantTx, key: string): Promise<boolean | 'visit_moved' | 'held'> => {
    const [runId, stepId, anchorIso, attendeePart] = key.split('|');
    // a send for an attendee carries `<attendee id>@<the visit's start>`: the start the message was written for
    const [attendeeId, visitIso] = (attendeePart ?? '').split('@');
    if (!runId || !stepId || !anchorIso || !/^[0-9a-f-]{36}$/.test(runId)) return true; // not a workflow step's send
    const rr = await sql<RunRow>`select * from platform.workflow_run where id = ${runId}`.execute(tx.db);
    const run = rr.rows[0];
    // a key shaped like a workflow step's whose run is gone is not one to trust: fail closed, never send on a guess
    if (!run) return false;
    // the workflow's own switch (`05d` 100: "tenant and workflow pause" are guards before every action): an archived
    // workflow sends nothing more; a paused one holds what it already handed off
    const wf = (
      await sql<{
        status: string;
      }>`select status from platform.workflow where id = ${run.workflow_id}`.execute(tx.db)
    ).rows[0];
    if (!wf || wf.status === 'archived') return false;
    if (wf.status === 'paused') return 'held';
    const vr = await sql<{ definition: StoredDefinition; trigger_event: string }>`
      select definition, trigger_event from platform.workflow_version
       where workflow_id = ${run.workflow_id} and version = ${run.workflow_version}`.execute(tx.db);
    const live = vr.rows[0]
      ? undefined
      : (
          await sql<{ definition: StoredDefinition; trigger_event: string }>`
            select definition, trigger_event from platform.workflow where id = ${run.workflow_id}`.execute(
            tx.db,
          )
        ).rows[0];
    const pinnedDefinition = (vr.rows[0] ?? live)?.definition;
    // M16-08a2: the step and the wait before it inside the run's own Setup
    const allSteps = pinnedDefinition === undefined ? [] : stepsOfRun(pinnedDefinition, run.setup_id);
    const stepAt = allSteps.findIndex((x) => x.id === stepId);
    const step = allSteps[stepAt];
    if (!step || step.type !== 'action') return false;
    // the wait the key's anchor came from: the last wait before the step (M6-04d change 3)
    let lastWait: Step | undefined;
    for (let k = stepAt - 1; k >= 0 && lastWait === undefined; k--) {
      const w = allSteps[k];
      if (w?.type === 'wait_anchor' || w?.type === 'wait' || w?.type === 'wait_event') lastWait = w;
    }
    // the guards the timer checked when it handed the send off (the trigger's and the step's), again, right before
    // the call. NOT the message guards (those that judge only some actions: `consent`, `template_usable`): the send
    // path re-checks the template and the consent itself, per attendee, at this very moment, and fails LOUDLY (a staff
    // Task, an alert) where a guard here would only drop the send quietly as "no longer valid".
    const trigger = (vr.rows[0] ?? live)?.trigger_event ?? '';
    const deliveryGuards = guardsOf(trigger, step.guards).filter(
      (g) => automation.guard(g)?.actions === undefined,
    );
    const record = { type: run.entity_type, id: run.entity_id };
    const guardStep = { action: step.action, params: step.params ?? {} };
    const failedDelivery = await failedGuard(tx, record, deliveryGuards, guardStep);
    // M16-08f (05f §47 point 7): an open merge proposal HOLDS a queued message, for every record type: only when the merge
    // guard is the one failing guard and the proposal is still open; every other check below must still hold
    let mergeHeld = false;
    if (failedDelivery !== null) {
      if (failedDelivery !== MERGE_GUARD || !(await automation.guard(MERGE_GUARD)?.waitFor?.(tx, record)))
        return false;
      const rest = deliveryGuards.filter((g) => g !== MERGE_GUARD);
      if ((await failedGuard(tx, record, rest, guardStep)) !== null) return false;
      mergeHeld = true;
    }
    if (run.entity_type === 'booking' && attendeeId) {
      // One send per attendee, and only while the seat is still in the state THIS RUN IS ABOUT. The states a
      // message is still right for depend on what started the run: a reminder is wrong once the seat is gone, but
      // a review request is only ever right for a seat that attended, and a cancellation notice only for one that
      // was cancelled. A single list of "booked, confirmed" refused exactly the messages a patient is owed after
      // the visit, and the cancellation notice itself (found twice over by the M6-12 and M6-20 tests, 2026-12-04).
      const wanted =
        automation.triggers().find((t) => t.eventType === trigger)?.seatStates ?? SEAT_STATES_BOOKED;
      const at = await sql<{ status: string; cancel_reason_code: string | null }>`
        select status, cancel_reason_code from platform.booking_attendee
         where id = ${attendeeId} and booking_id = ${run.entity_id}`.execute(tx.db);
      const seat = at.rows[0]?.status;
      if (seat === undefined || !wanted.includes(seat)) return false;
      // M6-04a (PADR-027 Stage 06, 05b:275): the guard reads the ATTENDEE's reason. A seat whose person moved to
      // another booking (`rebooked`) gets no "you cancelled" message, even when the run itself goes on for the other
      // seats; `patient`, `clinic` and "not recorded" never stop a send. The run-level end stays on the booking's
      // own rebook link (`not_rebooked` above).
      // A code counts only on a cancelled seat: schema 47 has no status check yet, so an older release that put the
      // seat back may have left a stale one (migration review 2026-12-06).
      if (
        (step.guards ?? []).includes('not_rebooked') &&
        seat === 'cancelled' &&
        at.rows[0]?.cancel_reason_code === 'rebooked'
      )
        return false;
    }
    if (run.entity_type === 'booking') {
      // the anchor the step was made for (the visit time the wait counted from): a moved visit means the message is
      // about a time that no longer exists
      // and the start the words were written for (a step with no wait before it has no anchor in its key). A visit that
      // MOVED is not the same as one that was cancelled: the patient still comes, at a time this message does not say, and
      // the finished run will not remind them of the new one. The send path turns this answer into a staff Task.
      // The anchor is compared with the field its wait was anchored on (`booking.ends_at` for a follow-up after the
      // visit). After a fixed or event wait the key holds when that wait was reached, not a record field, so only the
      // visit start the words were written for is compared.
      const b = await bookingOf(tx, run.entity_id);
      const startsAt = ISO(b.startsAt);
      // Only a visit time is compared here: an attended time or a date field is not a time the message names.
      const anchorNow =
        lastWait?.type === 'wait_anchor'
          ? VISIT_TIMES.includes(lastWait.anchor)
            ? ISO(anchorField(b, lastWait.anchor))
            : undefined
          : lastWait === undefined
            ? startsAt
            : undefined;
      if (
        (anchorIso !== '-' && anchorNow !== undefined && anchorNow !== anchorIso) ||
        (visitIso !== undefined && startsAt !== visitIso)
      )
        return 'visit_moved';
      // A sync attention item on this booking HOLDS the send; it does not kill it (independent review of M6-06,
      // 2026-12-05). `false` here dropped the message for good, with no Task and no alert, and the run was already
      // `completed`, so nothing tried again: a transient `missing` from a Unite poll, or an `operation_unknown`
      // from one of our own writes, meant a patient silently never got their reminder. The timer treats the very
      // same hold as a wait (`held_attention`), so pool a does too: it waits 15 minutes and looks again, and the
      // item's own `drop_after` (the visit start) still stops it ever being sent late.
      if (await attentionHeld(tx, run.entity_id)) return 'held';
    }
    return mergeHeld ? 'held' : true;
  };

  const followBooking = async (tx: TenantTx, bookingId: string, correlationId: string): Promise<void> => {
    for (const type of ['booking.rescheduled', 'attendance.attended'])
      await reanchor(
        tx,
        {
          id: uuidv7(),
          type,
          origin: 'system',
          entity_type: 'booking',
          entity_id: bookingId,
          correlation_id: correlationId,
          chain_depth: 0,
          entity_version: '0',
          data: null,
        },
        clock.now(),
      );
  };

  registry.register(eventKind);
  registry.register(timerKind);
  const types = new Set(automation.triggers().map((t) => t.eventType));
  types.add('booking.rescheduled'); // sleeping runs follow a moved anchor even when no workflow starts on it
  const eventTypes = [...types];
  bus.subscribe({ consumer: 'workflow', eventTypes, kind: WORKFLOW_EVENT_KIND });
  // The runtime builds the engine before the composition root registers the modules' triggers: a trigger
  // registered later joins the same subscription (the bus reads the list when an event is emitted).
  automation.onTriggerRegistered((t) => {
    if (!eventTypes.includes(t.eventType)) eventTypes.push(t.eventType);
  });
  const handOnRun: HandOn = async (tx, runId, now) => {
    const run = (
      await sql<RunRow>`select * from platform.workflow_run where id = ${runId} for update`.execute(tx.db)
    ).rows[0];
    return run && run.next_setup_id !== null ? handOn(tx, run, now) : null;
  };

  return { eventKind, timerKind, stepStillValid, followBooking, handOn: handOnRun };
}
