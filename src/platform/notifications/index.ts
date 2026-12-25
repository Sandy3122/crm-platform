// Notification types and the message cutover (M6-12; PADR-062, 046, 047, owner items 3 and 10).
//
// The five booking notifications - confirmation, reminder, same-day reminder, reschedule notice, cancellation notice
// - are PLATFORM-defined, not free tenant workflows. A tenant edits the wording (an approved template), the timing
// within the platform's bounds and the Locations. It never edits the trigger, and it cannot add a sixth type. Each
// one runs on the workflow engine as a PROTECTED system workflow: the row carries `system_type`, and the ordinary
// workflow edit, publish, pause and archive routes refuse it, so the only way to change one is through here.
//
// The cutover, in the order an admin does it (PADR-062):
//  1. Set the wording and the timing (`setNotificationConfig`).
//  2. Confirm that the OLD sender of that type is off - Unite, or the front desk doing it by hand. Recorded with who
//     and when, because "exactly one sender per type" (Q-016) is a decision somebody makes, not an assumption.
//  3. Look at the impact: how many messages fall due in the next 7 days, and how many visits are within a day of T.
//  4. Switch on with a start time T. Nothing is sent before T. A template Meta classes as marketing is refused: a
//     reminder is transactional, and sending it under a marketing template is how a number gets blocked.
//  5. At T, run the previewed backfill once: it arms the reminder for future bookings that already exist, so visits
//     booked before the cutover are not missed. Running it again arms nothing more.
//  6. For 14 days, watch the daily send counts and the "the patient got this twice" flags staff raise.
//  7. Rollback = switch off. The list then says which bookings had a message fall due while the type was off.

import { audit } from '../audit/index.ts';
import { type Step, SYSTEM_WORKFLOW_NAME_PREFIX } from '../automation/engine.ts';
import {
  armReminderPrune,
  comingAttendees,
  dueOf,
  givenToAPerson,
  judgeSent,
  reminderShape,
  reminderTriggerId,
  runsOfBookings,
  sendEvidence,
  slotTakenAmong,
  startReminderRun,
} from '../automation/reminders.ts';
import { OLD_FORM_SETUP_ID, setupsOf, singleSetupSteps } from '../automation/setups.ts';
import type { Clock } from '../clock/index.ts';
import { sql, type TenantTx } from '../db/index.ts';
import { ProblemError } from '../http/problems.ts';
import type { Access, Actor } from '../policy/index.ts';
import type { WorkRegistry } from '../work/index.ts';

const MINUTE = 60_000;
const DAY = 86_400_000;
/** How far ahead the impact screen looks (PADR-062: "bookings affected in the next 7 days"). */
export const IMPACT_DAYS = 7;
/** How long the duplicate watch runs after a cutover. */
export const DUPLICATE_WATCH_DAYS = 14;

export type NotificationTypeCode =
  | 'booking_confirmation'
  | 'reminder'
  | 'same_day_reminder'
  | 'reschedule_notice'
  | 'cancellation_notice';

export interface NotificationTypeDef {
  code: NotificationTypeCode;
  /** the business event that starts it; a tenant can never change this */
  triggerEvent: string;
  /** whether the send waits for the visit's start time (a reminder) or goes out at once (a notice) */
  anchored: boolean;
  /** what the tenant may set `offsetMinutes` to, in minutes from the visit's start (negative = before it) */
  offsetBounds: { min: number; max: number };
  defaultOffsetMinutes: number;
  /**
   * Which attendees the message reaches. The cancellation notice is the one type that writes to CANCELLED attendees:
   * they were cancelled before the notice goes out, so a send looking for active ones would find nobody and make a
   * Task instead of telling the patient (M6-10 slice 1 note).
   */
  recipients: 'active' | 'cancelled';
  /** the guards the generated step carries */
  guards: string[];
}

/** The P list (PADR-062). Platform data: the same five types for every tenant, in the order an admin meets them. */
export const NOTIFICATION_TYPES: readonly NotificationTypeDef[] = [
  {
    code: 'booking_confirmation',
    triggerEvent: 'booking.created',
    anchored: false,
    offsetBounds: { min: 0, max: 0 },
    defaultOffsetMinutes: 0,
    recipients: 'active',
    // a confirmation is only worth sending while the visit is live and was not replaced
    guards: ['booking_active', 'not_rebooked'],
  },
  {
    code: 'reminder',
    triggerEvent: 'booking.created',
    anchored: true,
    // a week before at the earliest, an hour before at the latest
    offsetBounds: { min: -7 * 24 * 60, max: -60 },
    defaultOffsetMinutes: -24 * 60,
    recipients: 'active',
    guards: ['booking_active', 'not_rebooked'],
  },
  {
    code: 'same_day_reminder',
    triggerEvent: 'booking.created',
    anchored: true,
    // the same day: twelve hours before at the earliest, half an hour before at the latest
    offsetBounds: { min: -12 * 60, max: -30 },
    defaultOffsetMinutes: -3 * 60,
    recipients: 'active',
    guards: ['booking_active', 'not_rebooked'],
  },
  {
    code: 'reschedule_notice',
    triggerEvent: 'booking.rescheduled',
    anchored: false,
    offsetBounds: { min: 0, max: 0 },
    defaultOffsetMinutes: 0,
    recipients: 'active',
    guards: ['booking_active', 'not_rebooked'],
  },
  {
    code: 'cancellation_notice',
    triggerEvent: 'booking.cancelled',
    anchored: false,
    offsetBounds: { min: 0, max: 0 },
    defaultOffsetMinutes: 0,
    recipients: 'cancelled',
    // NOT `booking_active`: this type is about a visit that is no longer active. `not_rebooked` stays, because a
    // cancel-and-recreate is a move, not a cancellation (PADR-046): the reschedule notice tells that story instead.
    guards: ['not_rebooked'],
  },
];

export const typeDef = (code: string): NotificationTypeDef | undefined =>
  NOTIFICATION_TYPES.find((t) => t.code === code);

export interface NotificationTypeState {
  code: NotificationTypeCode;
  enabled: boolean;
  startAt: Date | null;
  oldSenderOffAt: Date | null;
  oldSenderOffBy: string | null;
  templateName: string | null;
  templateLanguage: string | null;
  offsetMinutes: number;
  workflowId: string | null;
  backfillArmedAt: Date | null;
  backfillArmedRuns: number | null;
  switchedOffAt: Date | null;
  version: number;
  /** empty = every Location of the tenant */
  locationIds: string[];
}

export interface NotificationCtx {
  tx: TenantTx;
  clock: Clock;
  access: Access;
  actor: Actor;
  correlationId: string;
}

// annotated on the variable, not only on the arrow: that is what lets TypeScript see a `bad(...)` statement as the
// end of the path, so the line after it knows the value it checked is there
const bad: (field: string, code: string) => never = (field, code) => {
  throw new ProblemError('bad_request', { errors: [{ field, code }] });
};

const asDate = (v: Date | string | null): Date | null => (v === null ? null : new Date(v));

/** Every type with its current state, in the platform's order. A type nobody has touched reads as off and empty. */
export async function listNotificationTypes(tx: TenantTx): Promise<NotificationTypeState[]> {
  const rows = await tx.db.selectFrom('platform.notification_type').selectAll().execute();
  const locations = await tx.db.selectFrom('platform.notification_type_location').selectAll().execute();
  const byCode = new Map(rows.map((r) => [r.type_code, r]));
  return NOTIFICATION_TYPES.map((def) => {
    const r = byCode.get(def.code);
    return {
      code: def.code,
      enabled: r?.enabled === true,
      startAt: asDate(r?.start_at ?? null),
      oldSenderOffAt: asDate(r?.old_sender_off_at ?? null),
      oldSenderOffBy: r?.old_sender_off_by ?? null,
      templateName: r?.template_name ?? null,
      templateLanguage: r?.template_language ?? null,
      offsetMinutes: r?.offset_minutes ?? def.defaultOffsetMinutes,
      workflowId: r?.workflow_id ?? null,
      backfillArmedAt: asDate(r?.backfill_armed_at ?? null),
      backfillArmedRuns: r?.backfill_armed_runs ?? null,
      switchedOffAt: asDate(r?.switched_off_at ?? null),
      version: r?.version ?? 0,
      locationIds: locations
        .filter((l) => l.type_code === def.code)
        .map((l) => l.location_id)
        .sort(),
    };
  });
}

export async function getNotificationType(
  tx: TenantTx,
  code: string,
): Promise<NotificationTypeState | undefined> {
  if (!typeDef(code)) return undefined;
  return (await listNotificationTypes(tx)).find((t) => t.code === code);
}

/** Creates the row the first time a type is configured, so every later write is a plain update. */
async function ensureRow(c: NotificationCtx, def: NotificationTypeDef): Promise<void> {
  const now = c.clock.now();
  await sql`
    insert into platform.notification_type (type_code, offset_minutes, created_at, updated_at)
    values (${def.code}, ${def.defaultOffsetMinutes}, ${now}, ${now})
    on conflict (tenant_id, type_code) do nothing`.execute(c.tx.db);
}

/**
 * The wording, the timing and the Locations. Needs `workflows.manage`, like editing any other workflow's draft. A
 * type that is already on keeps sending while this changes: the next run reads the new definition.
 */
export async function setNotificationConfig(
  c: NotificationCtx,
  code: string,
  input: {
    templateName?: string;
    templateLanguage?: string;
    offsetMinutes?: number;
    /** the whole list, replaced; empty means every Location */
    locationIds?: string[];
  },
): Promise<NotificationTypeState> {
  await c.access.require('workflows.manage');
  const def = typeDef(code);
  if (!def) throw new ProblemError('not_found');
  if (input.offsetMinutes !== undefined) {
    const { min, max } = def.offsetBounds;
    if (!Number.isInteger(input.offsetMinutes) || input.offsetMinutes < min || input.offsetMinutes > max)
      bad('offset_minutes', 'out_of_bounds');
  }
  if (input.templateName !== undefined && !/^[a-z0-9_]{1,200}$/.test(input.templateName))
    bad('template_name', 'invalid');
  if (input.templateLanguage !== undefined && !/^[a-z]{2}(_[A-Z]{2})?$/.test(input.templateLanguage))
    bad('template_language', 'invalid');
  await ensureRow(c, def);
  // A type that is already ON is a live sender. Changing its wording or its timing decides what reaches patients
  // next, so it is the same act as switching it on and needs the same permission; `workflows.manage` alone is for a
  // type that is still off. The row is locked first, as the switch-on does, so a change and a switch-on at the same
  // moment cannot write two different live definitions (independent review of M6, 2026-12-04, finding M5).
  await sql`select 1 from platform.notification_type where type_code = ${def.code} for update`.execute(
    c.tx.db,
  );
  if ((await getNotificationType(c.tx, def.code))?.enabled) await c.access.require('workflows.publish');
  const now = c.clock.now();
  await c.tx.db
    .updateTable('platform.notification_type')
    .set({
      ...(input.templateName !== undefined ? { template_name: input.templateName } : {}),
      ...(input.templateLanguage !== undefined ? { template_language: input.templateLanguage } : {}),
      ...(input.offsetMinutes !== undefined ? { offset_minutes: input.offsetMinutes } : {}),
      updated_at: now,
    })
    .where('type_code', '=', def.code)
    .execute();
  if (input.locationIds !== undefined) {
    const wanted = [...new Set(input.locationIds)];
    for (const id of wanted) {
      const l = await c.tx.db
        .selectFrom('platform.location')
        .select('id')
        .where('id', '=', id)
        .executeTakeFirst();
      // another tenant's Location, or one that does not exist: the same answer, so the error never confirms one
      if (!l) bad('location_ids', 'unknown_location');
    }
    await c.tx.db
      .deleteFrom('platform.notification_type_location')
      .where('type_code', '=', def.code)
      .execute();
    for (const id of wanted)
      await c.tx.db
        .insertInto('platform.notification_type_location')
        .values({ type_code: def.code, location_id: id })
        .execute();
  }
  // the live definition follows the configuration at once, so a type already on sends the new wording next time
  const state = (await getNotificationType(c.tx, def.code)) as NotificationTypeState;
  if (state.enabled && state.workflowId) {
    // the new wording has to pass the same template checks as the switch-on, or a change could put a marketing or
    // unapproved template in front of patients without ever going near `switchNotificationOn`
    if (!state.templateName || !state.templateLanguage) bad('template_name', 'required');
    await assertTemplateUsable(c, state.templateName, state.templateLanguage, state.locationIds);
    await writeSystemWorkflow(c, def, state);
  }
  await audit(c.tx, {
    actorType: c.actor.kind,
    actorId: c.actor.id,
    action: 'notification_type.configured',
    entityType: 'notification_type',
    correlationId: c.correlationId,
    data: {
      type_code: def.code,
      offset_minutes: state.offsetMinutes,
      locations: state.locationIds.length,
    },
  });
  return state;
}

/**
 * The admin's recorded confirmation that the old sender of this type is off (PADR-062, Q-016). Kept separate from the
 * switch on purpose: it is a statement about the world outside this system, made by a named person at a known time,
 * and the switch simply refuses to work without it.
 */
export async function confirmOldSenderOff(c: NotificationCtx, code: string): Promise<NotificationTypeState> {
  await c.access.require('workflows.publish');
  const def = typeDef(code);
  if (!def) throw new ProblemError('not_found');
  await ensureRow(c, def);
  const now = c.clock.now();
  await c.tx.db
    .updateTable('platform.notification_type')
    .set({
      old_sender_off_at: now,
      old_sender_off_by: c.actor.kind === 'membership' ? c.actor.id : null,
      updated_at: now,
    })
    .where('type_code', '=', def.code)
    .execute();
  await audit(c.tx, {
    actorType: c.actor.kind,
    actorId: c.actor.id,
    action: 'notification_type.old_sender_confirmed_off',
    entityType: 'notification_type',
    correlationId: c.correlationId,
    data: { type_code: def.code },
  });
  return (await getNotificationType(c.tx, def.code)) as NotificationTypeState;
}

/** The steps a type runs, built by the platform from the type and the tenant's wording and timing. */
/** the one send step of every system workflow */
const SEND_STEP = 'send';

export function definitionOf(
  def: NotificationTypeDef,
  state: Pick<NotificationTypeState, 'templateName' | 'templateLanguage' | 'offsetMinutes'>,
): { steps: unknown[] } {
  const send = {
    id: SEND_STEP,
    type: 'action' as const,
    action: 'send_message' as const,
    guards: def.guards,
    params: {
      template: state.templateName ?? '',
      language: state.templateLanguage ?? '',
      // every notification type is transactional (PADR-035/048): it is about a visit the patient asked for
      category: 'transactional',
      ...(def.recipients === 'cancelled' ? { recipients: 'cancelled' } : {}),
    },
  };
  if (!def.anchored) return { steps: [send] };
  return {
    steps: [
      {
        id: 'wait',
        type: 'wait_anchor',
        anchor: 'booking.starts_at',
        offsetMs: state.offsetMinutes * MINUTE,
      },
      send,
    ],
  };
}

/** Writes (or rewrites) the protected system workflow and its immutable version row. */
/**
 * The row behind one standard message. The name is in the platform's reserved namespace, so no tenant can take it
 * from here on; a workflow created BEFORE the namespace was reserved still can, and then the unique index refuses
 * this insert. That answer names the field, so the clinic is told to rename their own workflow - a bare 23505 would
 * reach them as a server error and leave the standard message off with no reason given.
 */
async function insertSystemWorkflow(
  c: NotificationCtx,
  def: NotificationTypeDef,
  definition: string,
  version: number,
  now: Date,
): Promise<string> {
  try {
    const r = await c.tx.db
      .insertInto('platform.workflow')
      .values({
        // the name is the type's code: a system workflow is never named by a person, so no tenant text goes in
        name: `${SYSTEM_WORKFLOW_NAME_PREFIX}${def.code}`,
        trigger_event: def.triggerEvent,
        definition,
        allow_chained: false,
        status: 'active',
        version,
        system_type: def.code,
        created_at: now,
      })
      .returning('id')
      .executeTakeFirstOrThrow();
    return r.id;
  } catch (e) {
    // the NAME constraint only. `platform.workflow` also has a partial unique index on (tenant_id, system_type), and
    // answering "a workflow of that name exists" for that one would send the clinic looking for a workflow it cannot
    // see; anything else is a real fault and must not be dressed up as an answer.
    const err = e as { code?: string; constraint?: string };
    if (err?.code === '23505' && err.constraint === 'workflow_tenant_id_name_key')
      throw new ProblemError('bad_request', { errors: [{ field: 'name', code: 'name_in_use' }] });
    throw e;
  }
}

async function writeSystemWorkflow(
  c: NotificationCtx,
  def: NotificationTypeDef,
  state: NotificationTypeState,
): Promise<string> {
  const now = c.clock.now();
  const definition = JSON.stringify(definitionOf(def, state));
  const existing = state.workflowId
    ? await c.tx.db
        .selectFrom('platform.workflow')
        .select(['id', 'version'])
        .where('id', '=', state.workflowId)
        .executeTakeFirst()
    : undefined;
  const version = (existing?.version ?? 0) + 1;
  const workflowId = existing?.id ?? (await insertSystemWorkflow(c, def, definition, version, now));
  if (existing)
    await c.tx.db
      .updateTable('platform.workflow')
      .set({
        definition,
        trigger_event: def.triggerEvent,
        status: 'active',
        pause_reason: null,
        version,
      })
      .where('id', '=', workflowId)
      .execute();
  await sql`
    insert into platform.workflow_version
      (workflow_id, version, definition, trigger_event, allow_chained, content_hash, published_by, published_at)
    values (${workflowId}, ${version}, ${definition}::jsonb, ${def.triggerEvent}, false,
            encode(sha256(${definition}::bytea), 'hex'),
            ${c.actor.kind === 'membership' ? c.actor.id : null}, ${now})
    on conflict do nothing`.execute(c.tx.db);
  if (state.workflowId !== workflowId)
    await c.tx.db
      .updateTable('platform.notification_type')
      .set({ workflow_id: workflowId, updated_at: now })
      .where('type_code', '=', def.code)
      .execute();
  return workflowId;
}

/**
 * The template a notification type sends under must be usable before a single patient can be reached by it: known,
 * classed transactional, classified, and APPROVED by Meta. Checked at the switch-on AND on every change to a type
 * that is already on, because that change rewrites the live definition (independent review of M6, 2026-12-04,
 * finding M5). One place, so the two paths cannot drift.
 */
async function assertTemplateUsable(
  c: NotificationCtx,
  name: string,
  language: string,
  locationIds: readonly string[],
): Promise<void> {
  // A template belongs to ONE connection: `inbound.whatsapp_template` is unique per tenant, connection, name and
  // language, so the same name can be approved on one WhatsApp number and refused on another. A type sends through
  // the connection of each Location it covers, and the send path looks the template up BY that connection. A check
  // against "some row with that name" could therefore pass on a connection the type never sends through, and the
  // clinic would switch the type on while every send on the other number was refused (isolation audit of M6,
  // 2026-12-04, finding L1). Every connection the type can reach has to hold a usable template.
  let q = c.tx.db.selectFrom('inbound.connection_location').select('connection_id').distinct();
  // an empty Location list means every Location of the tenant
  if (locationIds.length > 0) q = q.where('location_id', 'in', [...locationIds]);
  const connections = (await q.execute()).map((r) => r.connection_id);
  const rows = await c.tx.db
    .selectFrom('inbound.whatsapp_template')
    .select(['connection_id', 'effective_category', 'meta_status', 'awaiting_platform_category'])
    .where('template_name', '=', name)
    .where('language', '=', language)
    .execute();
  // With no connection yet there is nothing to send through at all; the type's own steps then end with
  // `no_connection` and staff get the visit's Task. The wording is still checked against the rows that exist, so an
  // administrator cannot name a template nobody has.
  const toCheck =
    connections.length === 0
      ? rows.slice(0, 1)
      : connections.map((id) => rows.find((r) => r.connection_id === id));
  if (toCheck.length === 0) bad('template_name', 'unknown_template');
  for (const template of toCheck) {
    if (!template) bad('template_name', 'unknown_template');
    // a marketing-classed template blocks the switch (PADR-062): a reminder sent as marketing is how a number gets
    // blocked, and Meta's category wins when it is the stricter one (PADR-035/048)
    if (template?.effective_category !== 'transactional') bad('template_name', 'template_is_marketing');
    if (template?.awaiting_platform_category === true) bad('template_name', 'template_not_classified');
    // and Meta must have APPROVED it (PADR-062, M6-12 criterion: "an approved, visit-category template"). A
    // template still pending review cannot be sent: the provider refuses it, so the clinic would switch the type
    // on, believe the patients are being told, and find out only from the 14-day report.
    if (template?.meta_status !== 'APPROVED') bad('template_name', 'template_not_approved');
  }
}

/**
 * Switch a type on from `startAt`. Refuses unless the wording is set, the old sender was confirmed off and the
 * template is not one Meta classes as marketing. Nothing is sent before T: the workflow's own steps check it.
 */
export async function switchNotificationOn(
  c: NotificationCtx,
  code: string,
  input: { startAt: Date },
): Promise<NotificationTypeState> {
  await c.access.require('workflows.publish');
  const def = typeDef(code);
  if (!def) throw new ProblemError('not_found');
  // The type's own row is locked first (isolation audit, 2026-12-04). Two switch-ons of the same type at the same
  // moment - a double click, or two administrators - would both read `workflowId = null` and both insert the system
  // workflow; the second would then be refused by the unique index with an answer about a name the clinic cannot see.
  // The lock makes the second call wait and find the workflow the first one made.
  await sql`select 1 from platform.notification_type where type_code = ${def.code} for update`.execute(
    c.tx.db,
  );
  const state = await getNotificationType(c.tx, def.code);
  if (!state) throw new ProblemError('not_found');
  if (!state.templateName || !state.templateLanguage) bad('template_name', 'required');
  if (!state.oldSenderOffAt) bad('old_sender_off_at', 'required');
  await assertTemplateUsable(c, state.templateName, state.templateLanguage, state.locationIds);
  const now = c.clock.now();
  const workflowId = await writeSystemWorkflow(c, def, state);
  await c.tx.db
    .updateTable('platform.notification_type')
    .set({
      enabled: true,
      start_at: input.startAt,
      switched_off_at: null,
      workflow_id: workflowId,
      version: state.version + 1,
      updated_at: now,
    })
    .where('type_code', '=', def.code)
    .execute();
  await audit(c.tx, {
    actorType: c.actor.kind,
    actorId: c.actor.id,
    action: 'notification_type.switched_on',
    entityType: 'notification_type',
    entityId: workflowId,
    correlationId: c.correlationId,
    data: { type_code: def.code, start_at: input.startAt.toISOString() },
  });
  return (await getNotificationType(c.tx, def.code)) as NotificationTypeState;
}

/** Rollback (PADR-062): the type stops sending at once and the time it went off is kept for the rollback list. */
export async function switchNotificationOff(
  c: NotificationCtx,
  code: string,
): Promise<NotificationTypeState> {
  await c.access.require('workflows.publish');
  const def = typeDef(code);
  if (!def) throw new ProblemError('not_found');
  const state = await getNotificationType(c.tx, def.code);
  if (!state?.enabled) throw new ProblemError('not_found');
  const now = c.clock.now();
  await c.tx.db
    .updateTable('platform.notification_type')
    .set({ enabled: false, switched_off_at: now, version: state.version + 1, updated_at: now })
    .where('type_code', '=', def.code)
    .execute();
  if (state.workflowId) {
    // pause, never archive: the switch is meant to be reversible, and archiving is final
    await c.tx.db
      .updateTable('platform.workflow')
      .set({ status: 'paused', pause_reason: 'notification_type_off' })
      .where('id', '=', state.workflowId)
      .execute();
  }
  await audit(c.tx, {
    actorType: c.actor.kind,
    actorId: c.actor.id,
    action: 'notification_type.switched_off',
    entityType: 'notification_type',
    ...(state.workflowId ? { entityId: state.workflowId } : {}),
    correlationId: c.correlationId,
    data: { type_code: def.code },
  });
  return (await getNotificationType(c.tx, def.code)) as NotificationTypeState;
}

// ---------------------------------------------------------------------------------------------------------------
// The gate every send of a system workflow passes
// ---------------------------------------------------------------------------------------------------------------

export type NotificationGate = { send: true } | { skipped: string };

/**
 * Whether this send may go out now. Called by the send action for EVERY run, and it answers `send` at once for an
 * ordinary tenant workflow. For a notification type it is the one place that holds the three cutover rules:
 * the type is on, T has passed, and the visit's Location is one the type sends for.
 *
 * It is checked when the step RUNS, not when the run starts: a reminder armed days ago must not go out if the admin
 * switched the type off in the meantime, and one armed before T must wait for T.
 */
export async function notificationGate(
  tx: TenantTx,
  workflowId: string,
  booking: { locationId: string },
  now: Date,
): Promise<NotificationGate> {
  const wf = await tx.db
    .selectFrom('platform.workflow')
    .select('system_type')
    .where('id', '=', workflowId)
    .executeTakeFirst();
  const code = wf?.system_type;
  if (!code) return { send: true }; // an ordinary workflow: nothing here applies to it
  const row = await tx.db
    .selectFrom('platform.notification_type')
    .select(['enabled', 'start_at'])
    .where('type_code', '=', code)
    .executeTakeFirst();
  // a system workflow whose type is gone or off sends nothing, and says why on the run's history
  if (row?.enabled !== true) return { skipped: 'notification_type_off' };
  if (row.start_at === null || now < new Date(row.start_at)) return { skipped: 'before_start_time' };
  const locations = await tx.db
    .selectFrom('platform.notification_type_location')
    .select('location_id')
    .where('type_code', '=', code)
    .execute();
  // no row at all = every Location of the tenant
  if (locations.length > 0 && !locations.some((l) => l.location_id === booking.locationId))
    return { skipped: 'location_not_in_type' };
  return { send: true };
}

/** The same rule for every type at once: `off`, or from when and where it sends (no Location = everywhere). */
export async function notificationCoverage(
  tx: TenantTx,
): Promise<Map<string, 'off' | { startAt: Date; locationIds: string[] }>> {
  const types = await tx.db
    .selectFrom('platform.notification_type')
    .select(['type_code', 'enabled', 'start_at'])
    .execute();
  const at = await tx.db
    .selectFrom('platform.notification_type_location')
    .select(['type_code', 'location_id'])
    .execute();
  return new Map(
    types.map((t) => [
      t.type_code,
      t.enabled && t.start_at !== null
        ? {
            startAt: new Date(t.start_at),
            locationIds: at.filter((l) => l.type_code === t.type_code).map((l) => l.location_id),
          }
        : ('off' as const),
    ]),
  );
}

// ---------------------------------------------------------------------------------------------------------------
// The impact screen, the backfill, the send report, the duplicate watch and the rollback list
// ---------------------------------------------------------------------------------------------------------------

/** When a type's message for a visit falls due: the visit's start plus the type's offset (negative = before). */
const dueAt = (startsAt: Date, offsetMinutes: number): Date =>
  new Date(startsAt.getTime() + offsetMinutes * MINUTE);

interface BookingDue {
  bookingId: string;
  locationId: string;
  startsAt: Date;
  attendees: number;
}

/**
 * Live bookings of this type's Locations whose message falls due inside a window. One query, with the Locations and
 * the attendee count in it: the impact screen, the backfill and the rollback list all ask the same question of
 * different windows, so they ask it in one place.
 */
async function bookingsDueBetween(
  tx: TenantTx,
  code: string,
  offsetMinutes: number,
  from: Date,
  to: Date,
): Promise<BookingDue[]> {
  const rows = await sql<{
    id: string;
    location_id: string;
    starts_at: Date;
    attendees: number;
  }>`
    select b.id, b.location_id, b.starts_at,
           (select count(*)::int from platform.booking_attendee a
             where a.booking_id = b.id and a.status in ('booked', 'confirmed')) as attendees
      from platform.booking b
     where b.status = 'booked'
       and b.rebooked_booking_id is null
       and b.starts_at + make_interval(mins => ${offsetMinutes}) between ${from} and ${to}
       and (not exists (select 1 from platform.notification_type_location l where l.type_code = ${code})
            or exists (select 1 from platform.notification_type_location l
                        where l.type_code = ${code} and l.location_id = b.location_id))
     order by b.starts_at, b.id`.execute(tx.db);
  return rows.rows
    .filter((r) => r.attendees > 0)
    .map((r) => ({
      bookingId: r.id,
      locationId: r.location_id,
      startsAt: new Date(r.starts_at),
      attendees: r.attendees,
    }));
}

export interface NotificationImpact {
  code: NotificationTypeCode;
  /** messages that would fall due in the next 7 days, and the people they would reach */
  dueBookings: number;
  dueRecipients: number;
  /** visits within a day of T: the ones where a cutover is most likely to double up with the old sender */
  bookingsNearStart: number;
  startAt: Date | null;
}

/** The impact screen (PADR-062): what switching this type on would mean in the next 7 days. */
export async function notificationImpact(
  tx: TenantTx,
  code: string,
  now: Date,
  startAt?: Date,
): Promise<NotificationImpact> {
  const def = typeDef(code);
  const state = await getNotificationType(tx, code);
  if (!def || !state) throw new ProblemError('not_found');
  const from = startAt ?? state.startAt ?? now;
  const due = await bookingsDueBetween(
    tx,
    def.code,
    state.offsetMinutes,
    from,
    new Date(from.getTime() + IMPACT_DAYS * DAY),
  );
  const near = await bookingsDueBetween(
    tx,
    def.code,
    0,
    new Date(from.getTime() - DAY),
    new Date(from.getTime() + DAY),
  );
  return {
    code: def.code,
    dueBookings: due.length,
    dueRecipients: due.reduce((n, b) => n + b.attendees, 0),
    bookingsNearStart: near.length,
    startAt: state.startAt,
  };
}

interface Armable {
  toArm: (BookingDue & { triggerId: string })[];
  /** visits a backfill must not remind: already told, given to a person, or their time belongs to somebody else (M12-02c) */
  leftOut: number;
}

/**
 * Which of the due bookings the backfill arms: the preview and the backfill ask here, so the preview equals what is armed.
 * Not those that have a waiting run of this workflow (a booking made after the switch started its own), nor those armed before.
 * After a restore or a move a visit may have been reminded already, or a person tells the patient: not those either.
 */
async function armable(
  tx: TenantTx,
  workflowId: string | null,
  rows: readonly BookingDue[],
): Promise<Armable> {
  if (rows.length === 0) return { toArm: [], leftOut: 0 };
  const ids = rows.map((b) => b.bookingId);
  const [taken, byHand] = [await slotTakenAmong(tx, ids), await givenToAPerson(tx, 'by_hand')];
  const evidence = workflowId ? await sendEvidence(tx, ids) : new Map();
  const attendees = await comingAttendees(tx, ids);
  const runsOf = new Map<string, Awaited<ReturnType<typeof runsOfBookings>>>();
  for (const r of workflowId ? await runsOfBookings(tx, ids) : [])
    if (r.workflowId === workflowId) runsOf.set(r.bookingId, [...(runsOf.get(r.bookingId) ?? []), r]);
  const out: Armable = { toArm: [], leftOut: 0 };
  for (const b of rows) {
    const runs = runsOf.get(b.bookingId) ?? [];
    if (runs.some((r) => r.state === 'waiting')) continue;
    const triggerId = reminderTriggerId(tx.tenantId, workflowId ?? '', b.bookingId, runs);
    if (runs.some((r) => r.triggerId === triggerId)) continue;
    const told = judgeSent(
      evidence,
      {
        workflowId: workflowId ?? '',
        bookingId: b.bookingId,
        stepId: SEND_STEP,
        startsAt: b.startsAt,
        attendeeIds: (attendees.get(b.bookingId) ?? []).map((a) => a.id),
      },
      [SEND_STEP],
    );
    if (taken.has(b.bookingId) || byHand.has(b.bookingId) || told) out.leftOut++;
    else out.toArm.push({ ...b, triggerId });
  }
  return out;
}

export interface BackfillPreview {
  code: NotificationTypeCode;
  /** the bookings a backfill would arm, and the people they would reach */
  bookings: number;
  recipients: number;
  /** already armed: a second backfill arms nothing more */
  armedAt: Date | null;
}

/**
 * What the backfill would arm: the FUTURE bookings that already exist whose message has not fallen due yet. Only an
 * anchored type has anything to arm - a confirmation or a notice is about something that already happened, and
 * sending it now for an old booking would be news about nothing (PADR-063: pre-go-live visits never trigger recall).
 */
export async function backfillPreview(tx: TenantTx, code: string, now: Date): Promise<BackfillPreview> {
  const def = typeDef(code);
  const state = await getNotificationType(tx, code);
  if (!def || !state) throw new ProblemError('not_found');
  if (!def.anchored) return { code: def.code, bookings: 0, recipients: 0, armedAt: state.backfillArmedAt };
  const from = state.startAt ?? now;
  const rows = await bookingsDueBetween(
    tx,
    def.code,
    state.offsetMinutes,
    // from T (or now, whichever is later) to the end of what a booking rule allows: a visit a year out is still armed
    from > now ? from : now,
    new Date(now.getTime() + 365 * DAY),
  );
  const { toArm } = await armable(tx, state.workflowId, rows);
  return {
    code: def.code,
    bookings: toArm.length,
    recipients: toArm.reduce((n, b) => n + b.attendees, 0),
    armedAt: state.backfillArmedAt,
  };
}

/**
 * Arms the type for the future bookings that already exist - once (PADR-062: "an explicit, previewed backfill that
 * creates runs once"). It writes the same rows a trigger event would: a waiting run per booking and a timer work
 * item for it, so the reminder follows exactly the same path as one armed by a new booking.
 *
 * There is no event behind a backfill, so the run's `trigger_event_id` is the BOOKING's own id, or, when a restore or a move
 * ended runs of it, an id made from them (`reminderTriggerId`). The column has no foreign key to the event table, and the run's
 * unique key is (workflow, version, trigger id), which is then exactly "arm each booking once": a second backfill, or a re-run
 * after a crash, inserts nothing and arms nothing.
 */
export async function armBackfill(
  c: NotificationCtx,
  code: string,
  opts: { registry: WorkRegistry },
): Promise<{ armed: number; alreadyArmedAt: Date | null }> {
  await c.access.require('workflows.publish');
  const def = typeDef(code);
  if (!def) throw new ProblemError('not_found');
  const state = await getNotificationType(c.tx, def.code);
  if (!state?.enabled || !state.workflowId) throw new ProblemError('not_found');
  // the one backfill: a second call is not an error, it just arms nothing (so a retry is safe)
  if (state.backfillArmedAt) return { armed: 0, alreadyArmedAt: state.backfillArmedAt };
  const now = c.clock.now();
  const preview = await backfillPreview(c.tx, def.code, now);
  let armed = 0;
  let leftOut = 0;
  if (def.anchored) {
    const from = state.startAt && state.startAt > now ? state.startAt : now;
    const rows = await bookingsDueBetween(
      c.tx,
      def.code,
      state.offsetMinutes,
      from,
      new Date(now.getTime() + 365 * DAY),
    );
    const workflow = await c.tx.db
      .selectFrom('platform.workflow')
      .select(['version', 'definition'])
      .where('id', '=', state.workflowId)
      .executeTakeFirstOrThrow();
    const reminder = reminderShape(singleSetupSteps<Step>(workflow.definition)).steps[0];
    if (!reminder) throw new Error('a system reminder without its wait');
    const found = await armable(c.tx, state.workflowId, rows);
    leftOut = found.leftOut;
    const deps = { registry: opts.registry, clock: c.clock, correlationId: c.correlationId };
    for (const b of found.toArm) {
      const run = await startReminderRun(c.tx, deps, {
        workflowId: state.workflowId,
        version: workflow.version,
        setupId: setupsOf(workflow.definition)[0]?.id ?? OLD_FORM_SETUP_ID, // one Setup (`singleSetupSteps` above)
        bookingId: b.bookingId,
        triggerId: b.triggerId,
        waitIndex: reminder.waitIndex,
        startsAt: b.startsAt,
        due: dueOf(b.startsAt, reminder.offsetMs),
      });
      if (run) armed++; // null: the booking got its own waiting run a moment ago
    }
    if (armed > 0) await armReminderPrune(c.tx, deps);
  }
  await c.tx.db
    .updateTable('platform.notification_type')
    .set({ backfill_armed_at: now, backfill_armed_runs: armed, updated_at: now })
    .where('type_code', '=', def.code)
    .execute();
  await audit(c.tx, {
    actorType: c.actor.kind,
    actorId: c.actor.id,
    action: 'notification_type.backfill_armed',
    entityType: 'notification_type',
    correlationId: c.correlationId,
    data: { type_code: def.code, armed, previewed: preview.bookings, left_out: leftOut },
  });
  return { armed, alreadyArmedAt: null };
}

export interface SendReportDay {
  /** YYYY-MM-DD in UTC; the cutover screen reads days, not hours */
  day: string;
  sends: number;
}

/**
 * Sends per day for one type, for the duplicate watch (PADR-062: 14 days after a cutover). Counted from the action
 * log, which has one row per action that was actually performed, so a retry is one send here as it was one send to
 * the patient.
 */
export async function notificationSendReport(
  tx: TenantTx,
  code: string,
  now: Date,
  days = DUPLICATE_WATCH_DAYS,
): Promise<SendReportDay[]> {
  const state = await getNotificationType(tx, code);
  if (!state) throw new ProblemError('not_found');
  if (!state.workflowId) return [];
  const since = new Date(now.getTime() - days * DAY);
  const rows = await sql<{ day: string; sends: number }>`
    select to_char(created_at at time zone 'UTC', 'YYYY-MM-DD') as day, count(*)::int as sends
      from platform.workflow_action_log
     where workflow_id = ${state.workflowId} and created_at >= ${since}
     group by 1 order by 1`.execute(tx.db);
  return rows.rows.map((r) => ({ day: r.day, sends: r.sends }));
}

/** Staff say "the patient got this twice" on a thread. One flag per type per thread; ids and a time only. */
export async function flagNotificationDuplicate(
  c: NotificationCtx,
  code: string,
  conversationId: string,
): Promise<void> {
  await c.access.require('conversations.manage');
  if (!typeDef(code)) throw new ProblemError('not_found');
  const thread = await c.tx.db
    .selectFrom('inbound.whatsapp_conversation')
    .select('id')
    .where('id', '=', conversationId)
    .executeTakeFirst();
  // another tenant's thread and one that does not exist answer the same way
  if (!thread) throw new ProblemError('not_found');
  await sql`
    insert into platform.notification_duplicate_flag (type_code, conversation_id, flagged_by, flagged_at)
    values (${code}, ${conversationId}, ${c.actor.kind === 'membership' ? c.actor.id : null}, ${c.clock.now()})
    on conflict (tenant_id, type_code, conversation_id) do nothing`.execute(c.tx.db);
  await audit(c.tx, {
    actorType: c.actor.kind,
    actorId: c.actor.id,
    action: 'notification_type.duplicate_flagged',
    entityType: 'notification_type',
    correlationId: c.correlationId,
    data: { type_code: code },
  });
}

/** How many "got this twice" flags each type has, for the admin's cutover screen. */
export async function duplicateFlagCounts(tx: TenantTx): Promise<Record<string, number>> {
  const rows = await sql<{ type_code: string; n: number }>`
    select type_code, count(*)::int as n from platform.notification_duplicate_flag group by 1`.execute(tx.db);
  const out: Record<string, number> = {};
  for (const t of NOTIFICATION_TYPES) out[t.code] = 0;
  for (const r of rows.rows) out[r.type_code] = r.n;
  return out;
}

export interface RollbackLine {
  bookingId: string;
  locationId: string;
  startsAt: Date;
  dueAt: Date;
}

/**
 * Rollback (PADR-062): the bookings whose message fell due while the type was off. Everything between the moment it
 * was switched off and now, minus the ones that were sent anyway (a run that was already in flight). Staff use this
 * to decide what to tell people by hand, so it names bookings, not people.
 */
export async function notificationRollbackList(
  tx: TenantTx,
  code: string,
  now: Date,
  limit = 200,
): Promise<RollbackLine[]> {
  const def = typeDef(code);
  const state = await getNotificationType(tx, code);
  if (!def || !state) throw new ProblemError('not_found');
  if (!state.switchedOffAt) return [];
  const due = await bookingsDueBetween(tx, def.code, state.offsetMinutes, state.switchedOffAt, now);
  if (due.length === 0) return [];
  const sent = state.workflowId
    ? await sql<{ entity_id: string }>`
        select distinct r.entity_id
          from platform.workflow_action_log l join platform.workflow_run r on r.id = l.run_id
         where l.workflow_id = ${state.workflowId} and l.created_at >= ${state.switchedOffAt}`.execute(tx.db)
    : { rows: [] as { entity_id: string }[] };
  const already = new Set(sent.rows.map((r) => r.entity_id));
  return due
    .filter((b) => !already.has(b.bookingId))
    .slice(0, limit)
    .map((b) => ({
      bookingId: b.bookingId,
      locationId: b.locationId,
      startsAt: b.startsAt,
      dueAt: dueAt(b.startsAt, state.offsetMinutes),
    }));
}
