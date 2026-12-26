// Trigger and action registry (PADR-051, 009). Platform-defined catalogues that core and vertical modules
// register in code; a tenant picks from them, it cannot add one. CI (test/registries.test.ts) checks that
// every trigger and action declares a guard, an expiry and an idempotency key, that triggers come only from
// business events (never restore, migration, import or parameter_change), and that there is NO export action
// and NO HTTP action.
import type { TenantTx } from '../db/index.ts';
import type { Grants } from '../policy/index.ts';
import type { WorkRegistry } from '../work/index.ts';
import type {
  ContactTagPort,
  RecordFactsPort,
  RecordPeoplePort,
  RecordUse,
  VisitPort,
} from './conditions.ts';

export const NON_EVENT_ORIGINS = ['restore', 'migration', 'import', 'parameter_change'] as const;

/** Actions the engine may run. Anything else is not in the catalogue (no `export`, no `http`). */
export const ACTION_KINDS = [
  'create_task',
  'assign',
  'change_stage',
  'change_field',
  // M16-08c: a lead's Location, set by an automation
  'change_location',
  'send_message',
  'notify_staff',
  'tag_or_list',
  'exit',
] as const;
export type ActionKind = (typeof ACTION_KINDS)[number];

export interface Expiry {
  /** a queued step is dropped after this long (derives from the purpose, e.g. a reminder after the visit) */
  dropAfterMs: number;
}

export interface TriggerDef {
  name: string;
  module: string;
  /** the business event type that starts it */
  eventType: string;
  /**
   * The kind of record the event is about (`booking`, `contact`, `inquiry` ...). Required: a condition names a field of
   * a record, and the field catalogue it is checked against (at publish, and when the run reads its value) is the
   * trigger's own record type, never a type the workflow author picks.
   */
  entityType: string;
  /** conditions checked again when the step runs (consent, status, time window ...) */
  guards: string[];
  /**
   * For a trigger about a BOOKING: which seat states a message handed off by one of its runs is still right for,
   * checked again just before the provider is called. Left out means the default - a seat that is still coming
   * (`booked`, `confirmed`) - which is what a reminder or a confirmation needs. A trigger about a seat MOVING
   * declares the state its own move left behind, because the message is about that move: a review request is only
   * ever right for a seat that attended, and a cancellation notice only for one that was cancelled. The engine used
   * to hold this as a map of event types, which put the decision in the engine instead of with the trigger's author
   * (independent review of M6, 2026-12-04, finding L6).
   */
  seatStates?: readonly string[];
  expiry: Expiry;
  /** how the step key is built; the engine passes (run, step, anchor) as the idempotency key */
  idempotencyKey: 'run_step_anchor';
  /**
   * What the consumer does with an event of this type that arrives AFTER a newer event for the same record (PADR-051
   * `05d` 88: "a late or repeated event cannot start a run on stale data"). Required, so each trigger's author decides:
   * - `skip`: a transition trigger ("stage changed to X", "time changed", "attendee status changed"). The record has
   *   moved on, so starting a run on the old transition would act on stale data.
   * - `start`: a trigger that creates a thing to look after ("booking created"). Starting is right even when late,
   *   because a run re-reads the record before every step and never uses the event body; skipping would lose the
   *   reminder whenever the record changed before the consumer caught up.
   * Narrows the literal "a late event starts nothing" so reminders survive consumer lag (recorded, M6-05).
   */
  onLateEvent: 'skip' | 'start';
  /**
   * M16-08c: which newer events make a `skip` event late. Left out: any newer event of the record (the rule since M6-05).
   * `same_type`: only a newer event of the same type ("lead stage changed": a field set right after the move must not drop
   * the start). A field-changed trigger with a filter needs no declaration: only a newer change of the SAME field makes its
   * event late, read from the events' changed fields (engine.ts `startRuns`).
   */
  lateBy?: 'same_type';
}

export interface ActionDef {
  name: string;
  module: string;
  kind: ActionKind;
  guards: string[];
  expiry: Expiry;
  idempotencyKey: 'run_step_anchor';
  /** actions write through the owning module with origin `automation` */
  writesVia: string;
  /**
   * Permissions a person must hold, tenant-wide, to publish a workflow that uses this action (PADR-051 `05d` 135,
   * the escalation rule). Required: an action either names them or says in `noPermissionReason` why it needs none,
   * so a new action cannot slip in with no declared reach. Every name must be in the permission catalogue:
   * `test/task-automation.test.ts` checks the actions `registerTaskAutomation` adds; an action whose permission is
   * missing from the catalogue makes `Access.can` throw at the first publish (loud, never silently allowed).
   */
  permissions: readonly string[];
  noPermissionReason?: string;
  /**
   * The event types this action can cause, as the publish-time cycle check must see them (A4 point (e), PADR-051
   * `05d` 107-109). Required, like `permissions`: an action either names its events or says in `noEmitReason` why it
   * causes none, so a new action cannot quietly open a loop that `hasChainCycle` cannot see. The check unions these
   * with the `emits` the definition declares, so leaving a definition's `emits` empty no longer hides a cycle.
   * Where several registered actions share one kind, a step is credited with the events of all of them (the
   * cautious reading, as for `permissions`).
   */
  emits: readonly string[];
  noEmitReason?: string;
  /**
   * A notification the patient or staff depend on (a booking reminder or confirmation): it never stops when the
   * plan's monthly allowance is used up (PADR-022). Anything not marked is held once the budget and its grace are
   * over. A step whose kind has any transactional action registered is never held (patient safety over exact quotas).
   */
  transactional?:
    | boolean
    | ((params: Readonly<Record<string, string>>, record?: { entityType: string }) => boolean);
  /**
   * M16-08f: how long after it became due a step of this action is still worth running, by the run's record type and the
   * step itself (a message about a lead: 24 hours). Past it the step is `expired` on the run and the run goes on to its next step,
   * so resuming a paused automation never sends an old message. It only shortens the run's own deadline. Absent or
   * undefined for a record type: the run's deadline and the step's own `dropAfterMs` apply, as before.
   */
  stepDropAfterMs?: (
    entityType: string,
    step: { params: Readonly<Record<string, string>>; dropAfterMs?: number | undefined },
  ) => number | undefined;
  /**
   * The record types of the trigger this action can serve (`booking`, `contact` ...). A workflow whose trigger is about
   * another record type is refused at publish, instead of publishing fine and failing on every run. Absent: any.
   */
  entityTypes?: readonly string[];
  /**
   * Checks the params of a step that names this action, at publish. Returns a short code for the first problem, or null.
   * An action whose params decide what it does (which template, which category) declares what a valid set looks like,
   * so a tenant cannot publish a step the action would later refuse for every run.
   */
  checkParams?: (params: Readonly<Record<string, string>>) => string | null;
  /**
   * A publish check the database must answer (does this tag exist, is it retired): `checkParams` is synchronous and
   * sees the params alone. Called by the publish paths, which already run inside the publisher's transaction, so an
   * action can refuse a step naming a record the tenant does not have. Returns a short code, or null when it is fine.
   */
  checkParamsLive?: (
    tx: TenantTx,
    params: Readonly<Record<string, string>>,
    publisher: ActionPublisher,
  ) => Promise<string | null>;
  /**
   * M16-08c: checked when a DRAFT is saved, before any right is asked: what a definition may hold at all (a typed value
   * that looks like a person's phone number or e-mail is refused already in a draft). A short code, or null.
   */
  checkDraft?: (
    tx: TenantTx,
    params: Readonly<Record<string, string>>,
    publisher: ActionPublisher,
  ) => Promise<string | null>;
  /**
   * M16-08c: what the editor should be told about a step that may still be published (a unique field, a value that
   * may not fit): codes only. Returned with the publish answer and the detail; never a refusal.
   */
  warningsOf?: (
    tx: TenantTx,
    params: Readonly<Record<string, string>>,
    publisher: ActionPublisher,
  ) => Promise<{ field: string; code: string }[]>;
  /**
   * Where the step's effect runs (PADR-051 `05d` 96, PADR-082 point 6; A4 (g)). Required, so a new action cannot slip in
   * with no declared place:
   * - `'a'`: an external effect (a message, a write to an outside system). The due timer does NOT call the provider: the
   *   action's implementation hands the work to the named `workKind`, a registered work kind of pool a, inside the
   *   timer's transaction, with the step's execution key as the idempotency key and the step's deadline as its
   *   `drop_after`. The implementation returns `'handed_off'`; the step's history line says so, never "sent".
   * - `'b'`: an internal effect (a Task, a field change) that is idempotent on the execution key inside the owning
   *   module's own transaction (PADR-082 point 5): it runs inline in the timer, which is pool b.
   */
  pool: ActionPool;
  /** pool `'a'` only: the registered work kind (of pool a) the implementation enqueues */
  workKind?: string;
  /**
   * M16-08d B6: the records a step of this action names in its params (a stage, a field and an option, a tag, a template, a
   * URL name in a path), for the "used by" warning before one is retired. Optional: an action without it names nothing.
   */
  usesOf?: (params: Readonly<Record<string, string>>) => readonly RecordUse[];
}
export type ActionPool = 'a' | 'b';

/**
 * Who publishes (or saves the draft), for the live checks of an action (M16-08c): the person's field grants and the field
 * catalogue, through the ONE permission and field-visibility point (`Access`). Typed loosely here, so the registry does
 * not import the policy module; `publish-check.ts` passes the real `Access`.
 */
export interface ActionPublisher {
  // biome-ignore lint/suspicious/noExplicitAny: the Access type lives in the policy module
  access: any;
  /** the record type of the trigger the definition starts from */
  entityType: string | undefined;
  /** M16-08f: the trigger's event type, where the publish knows it */
  triggerEvent?: string;
  /**
   * M16-08f: the longest time the waits before this step in its Setup can add up to (Infinity: a wait anchored on a
   * record field). Given by the publish for a whole definition; absent when one row is checked alone.
   */
  waitBeforeMs?: number;
  /**
   * M16-08f (box 643): the earlier steps of the SAME action in this definition that can run within a known time of this
   * one: in the same Setup, or in another Setup that can fit the same record (Setups start together: the next one starts
   * at the first pause of the one before). `gapMs` is how far apart the two are; a step after a wait for an event, or
   * counted from another date, is not listed (its time is not known). Given by `placedWarnings` only.
   */
  earlier?: readonly { rowId: string; params: Readonly<Record<string, string>>; gapMs: number }[];
}

/** One value of a record a "set a field" step may copy (M16-08c part 2): never a value, only where to find one. */
export interface RecordPath {
  /** as a step holds it, `{{lead....}}` */
  path: string;
  label: string;
  group: string;
  type: string;
}

/**
 * The paths of a record type for the editor's picker (M16-08c part 2), for THIS viewer (their `Access`, typed loosely as in
 * `ActionPublisher`). Registered by the composition root; left out, the list is empty. The action itself reads a path
 * through its module, after the record is locked.
 */
export interface RecordPathsPort {
  entityType: string;
  paths: (tx: TenantTx, viewer: ActionPublisher['access']) => Promise<readonly RecordPath[]>;
}

/** What one reader may see of one record beyond the record itself, for "try it" (M16-08e). */
export interface RecordSight {
  /** may see the tags of the record's Contact (the tags route's rule) */
  contactTags: boolean;
  /** may see the Contact's bookings in every Location (the `visit` condition reads them all) */
  visits: boolean;
}

/**
 * A starting example (M16-08d B6): a whole definition a business copies into a new automation, which stays a draft (off)
 * until it publishes. It names no record of a business (no person, stage, template or tag id): what the business must pick is
 * listed in `needs` (a row and the param it must fill), so the publish check refuses at that row until it is filled. `key` is a
 * code; the screen gives the words.
 */
export interface WorkflowExample {
  key: string;
  entityType: string;
  triggerEvent: string;
  definition: Record<string, unknown>;
  needs: readonly { setupId: string; rowId: string; field: string }[];
}

/**
 * A module's answer to "may this reader try an automation with this record" (M16-08e, try.ts), registered by the composition
 * root in the API, because the platform may not import a module. Null: the record is not seen (404). Left out for a record
 * type, no automation that starts from it can be tried.
 */
export interface RecordTryPort {
  entityType: string;
  sight: (
    tx: TenantTx,
    viewer: { grants: Grants; principal: { kind: 'membership' | 'service_client'; id: string } },
    id: string,
  ) => Promise<RecordSight | null>;
}

/**
 * The guards the ENGINE itself implements, which every step may name without a module registering anything. They
 * live here, beside the registered ones, because two places that list guards drift apart: `validateDefinition`
 * refused a guard the catalogue route offered, and the builder's guard picker showed guards no step could use.
 */
export const BUILT_IN_GUARDS: readonly string[] = ['booking_active', 'not_rebooked', 'missing_in_external'];

/** The step a guard is judged for: its action and its params (codes only, checked at publish). */
export interface GuardStep {
  action: string;
  params: Readonly<Record<string, string>>;
}

/**
 * A guard a module adds to the catalogue (A4 (a)): checked again just before a step's action runs, inside the run's
 * transaction (by the timer, and again by `stepStillValid` right before pool a calls the provider). `true` lets the
 * step run; `false` exits the run with `failCode` (default `guard_failed`) and nothing is done. The engine passes the
 * run's own record (for example a booking) and the step; the guard reads what it needs through its module.
 */
export interface GuardDef {
  name: string;
  module: string;
  /** the run's end reason and the step line when this guard fails (a code; default `guard_failed`) */
  failCode?: string;
  /** the actions this guard can judge (a message guard needs the step's template); absent: any. Checked at publish. */
  actions?: readonly string[];
  check(tx: TenantTx, entity: { type: string; id: string }, step?: GuardStep): Promise<boolean>;
  /**
   * Called once by the timer after this guard failed a step, in the same transaction, before the run ends: a guard
   * that stops a message the visit is owed tells staff here, exactly as the action itself would have.
   */
  onFail?(
    tx: TenantTx,
    a: {
      entity: { type: string; id: string };
      step: GuardStep;
      key: string;
      run: { id: string; workflowId: string; correlationId: string };
    },
  ): Promise<void>;
  /**
   * Read-only, asked only after `check` failed: `true` when the failure is temporary and worth waiting for (for
   * example only an open merge proposal blocks the record), `false` when it is final. Left out, a failure is final.
   */
  waitFor?(tx: TenantTx, entity: { type: string; id: string }): Promise<boolean>;
}

/**
 * How an action kind is carried out (B2): the owning module registers it at the composition root, in the API and the
 * worker alike. The engine looks it up when a step runs; a kind with no implementation goes to the engine's own
 * executor (in production one that fails loudly, so nothing is silently skipped). The request is the engine's
 * `ActionRequest` (engine.ts), typed loosely here so the registry does not import the engine.
 */
// biome-ignore lint/suspicious/noExplicitAny: the request type lives in engine.ts, which imports this file
export type ActionImpl<Req = any> = (tx: TenantTx, req: Req) => Promise<ActionResult>;
/**
 * What an action reports. Nothing (the effect is done), `'handed_off'` (a pool-a action queued it), or `{ stopped }`:
 * the step did NOT act and the run ends with that code (a template that cannot be used, a consent that is missing). A
 * stopped step writes no action-log row and counts nothing against the allowance; its code is ids-and-codes only.
 * `{ skipped }` is the same for a step the workflow can do without (a marketing message nobody consented to): the line
 * is written and the run goes on to its next step, so a later reminder is not lost with it.
 * M16-08c: `{ blocked }` - the step cannot act because its target is gone (a retired stage, a person who left, a field that
 * is no longer ordinary): the run is BLOCKED with this code, as a condition that cannot be read blocks it - one notice a
 * day to the administrators, the next Setup goes on. Codes only (`blocked_*`).
 * M16-08c: `'busy'` - the record is held by an erasure or a merge right now. The action wrote nothing (it went back to its
 * savepoint) and the step is tried again in a few seconds, with no attempt counted: an erasure never has to wait for, or
 * fail because of, a run that holds its own row while it waits for the Contact.
 */
export type ActionResult =
  // biome-ignore lint/suspicious/noConfusingVoidType: an implementation that returns nothing has done its effect
  void | 'handed_off' | 'busy' | { stopped: string } | { skipped: string } | { blocked: string };

export class AutomationRegistry {
  readonly #triggers = new Map<string, TriggerDef>();
  readonly #actions = new Map<string, ActionDef>();
  readonly #guards = new Map<string, GuardDef>();
  readonly #impls = new Map<ActionKind, ActionImpl>();
  readonly #triggerListeners: ((def: TriggerDef) => void)[] = [];
  #contactTags: ContactTagPort | undefined;
  #visits: VisitPort | undefined;
  readonly #facts = new Map<string, RecordFactsPort>();
  #people: RecordPeoplePort | undefined;
  readonly #paths = new Map<string, RecordPathsPort>();
  readonly #tries = new Map<string, RecordTryPort>();
  readonly #examples: WorkflowExample[] = [];

  /**
   * The Contact module's answer to "does this person carry tag X" (PADR-086 point 7), for the `contact_tag` condition.
   * Registered by the composition root, because the platform engine may not import a module. Left out (a worker
   * without the Contact module, a test), every `contact_tag` condition blocks instead of being guessed.
   */
  registerContactTags(port: ContactTagPort): this {
    if (this.#contactTags) throw new Error('the contact-tag port is already registered');
    this.#contactTags = port;
    return this;
  }

  contactTags(): ContactTagPort | undefined {
    return this.#contactTags;
  }

  /**
   * The answer to "what do this person's visits say" (M6-04b), for the `visit` condition, read from the published view
   * `platform.rv_contact_visit`. Registered by the composition root; left out, every `visit` condition blocks.
   */
  registerVisits(port: VisitPort): this {
    if (this.#visits) throw new Error('the visit port is already registered');
    this.#visits = port;
    return this;
  }

  visits(): VisitPort | undefined {
    return this.#visits;
  }

  /**
   * A module's facts about its record type (M16-08b), for the `fact` condition: one port per record type. Registered by
   * the composition root in the API and the worker; left out, every `fact` condition blocks and none can be published.
   */
  registerRecordFacts(port: RecordFactsPort): this {
    if (!/^[a-z][a-z0-9_]*$/.test(port.entityType))
      throw new Error(`record facts need a record type, not "${port.entityType}"`);
    if (this.#facts.has(port.entityType))
      throw new Error(`the facts of "${port.entityType}" are already registered`);
    this.#facts.set(port.entityType, port);
    return this;
  }

  /**
   * Which Contacts a run is about (M16-08b, point B), for the erasure check before every condition. Registered by the
   * composition root in the API and the worker; left out, each condition kind keeps only its own check.
   */
  registerRecordPeople(port: RecordPeoplePort): this {
    if (this.#people) throw new Error('the record-people port is already registered');
    this.#people = port;
    return this;
  }

  recordPeople(): RecordPeoplePort | undefined {
    return this.#people;
  }

  /** M16-08c part 2: the paths of a record type a "set a field" step may copy; one port per record type. */
  registerRecordPaths(port: RecordPathsPort): this {
    if (!/^[a-z][a-z0-9_]*$/.test(port.entityType))
      throw new Error(`record paths need a record type, not "${port.entityType}"`);
    if (this.#paths.has(port.entityType))
      throw new Error(`the paths of "${port.entityType}" are already registered`);
    this.#paths.set(port.entityType, port);
    return this;
  }

  recordPaths(entityType: string): RecordPathsPort | undefined {
    return this.#paths.get(entityType);
  }

  /** M16-08e: who may try an automation with a record of this type ("try it"); one port per record type, API only. */
  registerRecordTry(port: RecordTryPort): this {
    if (this.#tries.has(port.entityType))
      throw new Error(`the try of "${port.entityType}" is already registered`);
    this.#tries.set(port.entityType, port);
    return this;
  }

  recordTry(entityType: string): RecordTryPort | undefined {
    return this.#tries.get(entityType);
  }

  /**
   * M16-08d B6: starting examples a business may copy into a new automation (off until it publishes). Declared by the module
   * that owns the facts they name (the platform may not import a module); a key may be registered once.
   */
  registerExamples(examples: readonly WorkflowExample[]): this {
    for (const e of examples) {
      if (this.#examples.some((x) => x.key === e.key))
        throw new Error(`the example "${e.key}" is already registered`);
      this.#examples.push(e);
    }
    return this;
  }

  examples(): readonly WorkflowExample[] {
    return this.#examples;
  }

  recordFacts(entityType: string): RecordFactsPort | undefined {
    return this.#facts.get(entityType);
  }

  /** Every registered facts port, sorted by record type (the list of condition fields). */
  allRecordFacts(): RecordFactsPort[] {
    return [...this.#facts.values()].sort((a, b) => a.entityType.localeCompare(b.entityType));
  }

  /**
   * Called for every trigger registered from now on. The engine is built with the runtime, before the composition
   * root registers the modules' triggers; it listens here so a later trigger's events still reach it.
   */
  onTriggerRegistered(fn: (def: TriggerDef) => void): this {
    this.#triggerListeners.push(fn);
    return this;
  }

  /** One implementation per action kind; a second registration is a wiring mistake and throws. */
  registerActionImpl(kind: ActionKind, impl: ActionImpl): this {
    if (!(ACTION_KINDS as readonly string[]).includes(kind))
      throw new Error(`action kind "${kind}" is not in the catalogue`);
    if (this.#impls.has(kind)) throw new Error(`action kind "${kind}" already has an implementation`);
    this.#impls.set(kind, impl);
    return this;
  }

  actionImpl(kind: ActionKind): ActionImpl | undefined {
    return this.#impls.get(kind);
  }

  registerGuard(def: GuardDef): this {
    if (!/^[a-z][a-z0-9_.]*$/.test(def.name)) throw new Error(`guard name "${def.name}" must be a code`);
    if (!def.module) throw new Error(`guard "${def.name}" needs an owning module`);
    if (def.failCode !== undefined && !/^[a-z][a-z0-9_]{0,63}$/.test(def.failCode))
      throw new Error(`guard "${def.name}" fail code must be a code`);
    if (BUILT_IN_GUARDS.includes(def.name)) throw new Error(`guard "${def.name}" is the engine's own`);
    if (this.#guards.has(def.name)) throw new Error(`guard "${def.name}" is already registered`);
    this.#guards.set(def.name, def);
    return this;
  }

  guard(name: string): GuardDef | undefined {
    return this.#guards.get(name);
  }

  /** Every guard a step may name: the engine's own, plus the ones modules registered. Sorted, for the catalogue. */
  guardNames(): string[] {
    return [...new Set([...BUILT_IN_GUARDS, ...this.#guards.keys()])].sort();
  }

  registerTrigger(def: TriggerDef): this {
    validateTrigger(def);
    if (this.#triggers.has(def.name)) throw new Error(`trigger "${def.name}" is already registered`);
    this.#triggers.set(def.name, def);
    for (const fn of this.#triggerListeners) fn(def);
    return this;
  }

  registerAction(def: ActionDef): this {
    validateAction(def);
    if (this.#actions.has(def.name)) throw new Error(`action "${def.name}" is already registered`);
    // implementations are keyed by kind, so every action of a kind runs in the same place
    const other = [...this.#actions.values()].find((x) => x.kind === def.kind && x.pool !== def.pool);
    if (other)
      throw new Error(
        `action "${def.name}" declares pool ${def.pool} but "${other.name}" of the same kind declares ${other.pool}`,
      );
    this.#actions.set(def.name, def);
    return this;
  }

  triggers(): TriggerDef[] {
    return [...this.#triggers.values()];
  }
  actions(): ActionDef[] {
    return [...this.#actions.values()];
  }

  /**
   * Every event type a step of this kind can cause: the union over every registered action of the kind. Used by the
   * publish-time cycle check (A4 (e)); an unregistered kind contributes nothing, and `validateDefinition` has
   * already refused a step whose kind nothing implements.
   */
  emitsOfKind(kind: string): string[] {
    const out = new Set<string>();
    for (const a of this.#actions.values()) if (a.kind === kind) for (const e of a.emits) out.add(e);
    return [...out];
  }
}

function validateCommon(
  kind: string,
  d: { name: string; module: string; guards: string[]; expiry: Expiry; idempotencyKey: string },
) {
  if (!/^[a-z][a-z0-9_.]*$/.test(d.name)) throw new Error(`${kind} name "${d.name}" must be a code`);
  if (!d.module) throw new Error(`${kind} "${d.name}" needs an owning module`);
  if (d.guards.length === 0) throw new Error(`${kind} "${d.name}" must declare at least one guard`);
  if (!(d.expiry?.dropAfterMs > 0)) throw new Error(`${kind} "${d.name}" must declare an expiry`);
  if (d.idempotencyKey !== 'run_step_anchor')
    throw new Error(`${kind} "${d.name}" must declare its idempotency key`);
}

export function validateTrigger(d: TriggerDef): void {
  validateCommon('trigger', d);
  if (!/^[a-z][a-z0-9_]*$/.test(d.entityType ?? ''))
    throw new Error(`trigger "${d.name}" must declare the entityType of the record its event is about`);
  if (d.onLateEvent !== 'skip' && d.onLateEvent !== 'start')
    throw new Error(`trigger "${d.name}" must declare onLateEvent: 'skip' or 'start'`);
  if (d.lateBy !== undefined && (d.lateBy !== 'same_type' || d.onLateEvent !== 'skip'))
    throw new Error(`trigger "${d.name}": lateBy 'same_type' belongs to a trigger that skips late events`);
  if (NON_EVENT_ORIGINS.some((o) => d.eventType.startsWith(`${o}.`) || d.eventType === o)) {
    throw new Error(`trigger "${d.name}" cannot start from a ${d.eventType} event`);
  }
}

export function validateAction(d: ActionDef): void {
  validateCommon('action', d);
  if (!(ACTION_KINDS as readonly string[]).includes(d.kind)) {
    throw new Error(
      `action "${d.name}" has kind "${d.kind}", which is not in the action catalogue (no export, no HTTP)`,
    );
  }
  if (!d.writesVia) throw new Error(`action "${d.name}" must name the owning module it writes through`);
  if (d.pool !== 'a' && d.pool !== 'b')
    throw new Error(
      `action "${d.name}" must declare its pool: 'a' (hands off an external effect) or 'b' (inline)`,
    );
  if (d.pool === 'a' && !/^[a-z][a-z0-9_.]*$/.test(d.workKind ?? ''))
    throw new Error(
      `action "${d.name}" runs in pool a: name the work kind it hands the effect to (workKind)`,
    );
  if (d.pool === 'b' && d.workKind !== undefined)
    throw new Error(`action "${d.name}" runs inline (pool b) and must not name a workKind`);
  if (!Array.isArray(d.permissions))
    throw new Error(`action "${d.name}" must declare the permissions a publisher needs (or why none)`);
  if (d.permissions.length === 0 && (d.noPermissionReason ?? '').trim().length < 10)
    throw new Error(`action "${d.name}" declares no permission: say why in noPermissionReason`);
  if (d.permissions.some((x) => !/^[a-z][a-z0-9_]*\.[a-z][a-z0-9_]*$/.test(x)))
    throw new Error(`action "${d.name}" has a malformed permission name`);
  if (!Array.isArray(d.emits))
    throw new Error(
      `action "${d.name}" must declare the event types it can cause (or why none, in noEmitReason)`,
    );
  if (d.emits.length === 0 && (d.noEmitReason ?? '').trim().length < 10)
    throw new Error(`action "${d.name}" declares no event: say why in noEmitReason`);
  if (d.emits.some((x) => !/^[a-z][a-z0-9_]*\.[a-z][a-z0-9_]*$/.test(x)))
    throw new Error(`action "${d.name}" has a malformed event type in emits`);
}

/**
 * The wiring check for A4 (g): every pool `'a'` action names a work kind that is registered and really is pool a, so a
 * step declared as "external" can never end up running inline in the timer's pool. Called by the composition roots
 * after the modules registered their kinds, and by the tests. Returns the problems (empty when it holds).
 */
export function checkActionPools(automation: AutomationRegistry, work: WorkRegistry): string[] {
  const problems: string[] = [];
  const kinds = new Map(work.all().map((k) => [k.name, k]));
  for (const a of automation.actions()) {
    if (a.pool !== 'a') continue;
    const k = kinds.get(a.workKind ?? '');
    if (!k) problems.push(`action ${a.name}: work kind "${a.workKind}" is not registered`);
    else if (k.pool !== 'a')
      problems.push(`action ${a.name}: work kind "${a.workKind}" runs in pool ${k.pool}, not a`);
  }
  return problems;
}

/** `checkActionPools`, as a startup refusal: the process does not start with a miswired external action. */
export function assertActionPools(automation: AutomationRegistry, work: WorkRegistry): void {
  const problems = checkActionPools(automation, work);
  if (problems.length > 0) throw new Error(`action pools are miswired: ${problems.join('; ')}`);
}
