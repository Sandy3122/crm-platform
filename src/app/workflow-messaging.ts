// The workflow `send_message` action (M6-10; PADR-035, 048, 051, 082 points 4 and 6). The composition root joins the
// workflow engine to the one outbound send path, the Scheduling record (the visit and its attendees) and the Contact
// module. The API registers the declaration (a workflow may name the action at publish); the worker registers the same
// declaration and the implementation.
//
// Readings (recorded in docs/build/TASKS-M6.md, M6-10; none changes an accepted decision):
//  * The workflow NEVER carries text. A step names a template by name and language (`template`, `language`), resolved
//    at run time on the connection that serves the visit's Location, and declares its purpose (`category`:
//    `transactional` or `marketing`). The template's own effective category must agree with the step's purpose: a
//    `transactional` step never sends a template that Meta or the platform classes as marketing (PADR-048), it never
//    relabels one.
//  * Template variables are filled only from a short list of platform-approved fields (`APPROVED_FIELDS`): the step
//    maps a variable to a field with `var_<variable>: <field>`. No other value can reach a message.
//  * One send per attendee of the visit (status booked or confirmed, active Contact, a phone contact point), each with
//    the key `<execution key>|<attendee id>`, so a retried step makes each send once. The step's single action-log row
//    and single allowance count are written by the engine, not here.
//  * A step that cannot act ends the run with a code (the engine's `stopped` result): `no_connection`,
//    `template_unknown`, `template_not_sendable`, `template_category_mismatch`, `no_location_locale`,
//    `no_recipient`, or the send path's own refusal (`consent_missing`, `opted_out`, ...). For a transactional step the
//    visit still needs its message, so a staff Task of type `deadline` is made for the visit (due 24 hours before it, or
//    now when that has passed), keyed by the step, once; a marketing step makes no Task (nothing is owed).
//  * Permission to publish: `conversations.manage`, the permission a person needs to write to a patient by hand
//    (`messages.send`, named as an example in `05d` 135, does not exist).
//  * M16-08f F2 (05f §47 points 1 to 7 and its addition of 2026-12-26): an automation about a LEAD may send a message too
//    (`leadSend`). To the lead's Contact as it is now, on the first usable phone, from the lead's Location only, filled from
//    `first_name` and `location_name` only. An "answer" (`category: transactional`) needs the start "new lead", a proven
//    request (`request_channel`, provenance `captured`) and less than 24 hours since it; everything else is marketing and
//    needs a recorded yes. Always under the strict rule of the send path (no booking): STOP on any number of the business,
//    one an hour per automation and number, 10 a day per number. A refusal skips the step and the Setup goes on; an answer
//    that cannot go gives staff one Task on the lead. The booking part below is unchanged.
//  * M16-08f F5: an automation about a CONTACT may send a MARKETING message, by the same code (`recordSend`): to the Contact
//    itself, from its own Location, or the business's only Location when it has one Location and the Contact names none
//    (two or more and none named: `no_location`, never another Location's number). No answer, no visit fields. A setup fault
//    the business can fix gives one Task per automation and day; consent, STOP and the caps give none.

import { getContact, listContactPoints } from '../modules/contact/index.ts';
import { type InquiryCtx, leadRequestOf } from '../modules/inquiry/index.ts';
import {
  ADMIN_ALERT_TASK_TYPE,
  createTask,
  DEADLINE_TASK_TYPE,
  type TaskCtx,
} from '../modules/task/index.ts';
import { type ActionRequest, DAY_KEY } from '../platform/automation/engine.ts';
import { HOUR_MS } from '../platform/automation/limits.ts';
import { liveWorkflowsWithAction } from '../platform/automation/reads.ts';
import type { ActionPublisher, ActionResult, AutomationRegistry } from '../platform/automation/registry.ts';
import type { Clock } from '../platform/clock/index.ts';
import { sql, type TenantTx } from '../platform/db/index.ts';
import { ProblemError } from '../platform/http/problems.ts';
import { changePayload, confirmPayload } from '../platform/inbound/booking-reply.ts';
import { canSendTemplate, getTemplate } from '../platform/inbound/index.ts';
import { getLocationLocale, localDateTime, unknownNameWord } from '../platform/locale/index.ts';
import { SEND_KIND, type SendNotes, type SendPath } from '../platform/messaging/send.ts';
import { notificationGate } from '../platform/notifications/index.ts';
import type { WorkRegistry } from '../platform/work/index.ts';
import { NEW_CONTACT_NAME } from './inbound-identity.ts';
import { NEW_LEAD_NAME } from './lead-intake.ts';
import { lockContactRun, lockLead } from './workflow-lead.ts';

const DAY = 86_400_000;
const DEADLINE_LEAD_MS = 24 * 3_600_000;

/** The only fields a message variable may be filled from (`05d` 132: the visit's time and Location, the Contact's first name). */
export const APPROVED_FIELDS = [
  'first_name',
  'appointment_date',
  'appointment_time',
  'location_name',
] as const;
export type ApprovedField = (typeof APPROVED_FIELDS)[number];
const FIELD = new Set<string>(APPROVED_FIELDS);
const VAR_PREFIX = 'var_';
const CATEGORIES = new Set(['transactional', 'marketing']);
/** M16-08f: the fields a message about a lead or a contact may be filled from (no visit: no date, no time) */
const LEAD_FIELDS = new Set<string>(['first_name', 'location_name']);
/** M16-08f (05f §47 point 1): an answer goes within 24 hours of the person's request */
const ANSWER_WINDOW_MS = 24 * 3_600_000;
/** the one start an answer may follow ("new lead") */
const ANSWER_TRIGGER = 'inquiry.created';
/**
 * A message step runs at most this long after it became due (05f §47 addition, points E and F): a lead's, and a booking's,
 * so a resumed automation or a long worker stop never sends "your visit is in 2 days" hours before the visit, or a review
 * request a week late. A reminder before a visit still ends at the visit's start (the run's deadline), whichever is first.
 */
const MESSAGE_STEP_WINDOW_MS = 24 * 3_600_000;
/**
 * What the `consent` guard of a lead step tells `checkSend`: an automated send (the strict STOP rule). `checkSend` reads
 * only that a workflow asks; it counts no cap and stores nothing, so no id is needed here.
 */
const STRICT_PROBE = 'automated_lead_guard';
/** M16-08f F5: the two starts one new person gets together (lead intake makes the Contact and the lead at once) */
const TWIN_STARTS: Readonly<Record<string, string>> = {
  'contact.created': 'inquiry.created',
  'inquiry.created': 'contact.created',
};
/** M16-08f F5: the refusals a business can fix in its own setup; a message about a contact gives one Task a day for them */
const SETUP_FAULTS: ReadonlySet<string> = new Set([
  'no_connection',
  'template_unknown',
  'template_not_sendable',
  'template_category_mismatch',
]);

/**
 * Which attendees a send reaches. `active` (the default) is the people a reminder or a confirmation is for.
 * `cancelled` is the one case where the news IS the cancellation (M6-12 row 5). `attended` is for what comes AFTER
 * the visit - a check-in, a review request, a recall (M6-14, T7 to T10): by then nobody is booked any more, so a
 * send looking for active attendees would find nobody and make a Task instead of writing to the patient.
 */
export const RECIPIENT_SETS = ['active', 'cancelled', 'attended'] as const;
export type RecipientSet = (typeof RECIPIENT_SETS)[number];
const RECIPIENT_STATUSES: Record<RecipientSet, string[]> = {
  active: ['booked', 'confirmed'],
  cancelled: ['cancelled'],
  attended: ['attended'],
};

/** The params of a `send_message` step, checked at publish. */
export function checkSendMessageParams(p: Readonly<Record<string, string>>): string | null {
  if (!p.template) return 'template_required';
  if (!p.language) return 'language_required';
  if (!p.category || !CATEGORIES.has(p.category)) return 'category_invalid';
  // Which attendees the send reaches (see RECIPIENT_SETS).
  if (p.recipients !== undefined && !(RECIPIENT_SETS as readonly string[]).includes(p.recipients))
    return 'recipients_invalid';
  // Confirm by reply (M6-13): `yes` puts a payload on the template's two quick-reply buttons ("Confirm" first,
  // "Need to change" second), so a tap comes back as a code this platform acts on. Off unless asked for, and only
  // for a transactional send: a marketing message never asks a patient to confirm a visit.
  if (p.reply_buttons !== undefined && p.reply_buttons !== 'yes') return 'reply_buttons_invalid';
  if (p.reply_buttons === 'yes' && p.category !== 'transactional') return 'reply_buttons_invalid';
  for (const [k, v] of Object.entries(p)) {
    if (['template', 'language', 'category', 'recipients', 'reply_buttons'].includes(k)) continue;
    if (!k.startsWith(VAR_PREFIX) || k.length === VAR_PREFIX.length) return 'param_unknown';
    if (!FIELD.has(v)) return 'field_not_approved';
  }
  return null;
}

/**
 * M16-08f: the publish rules of a message about a lead (the step's place: the start and the waits before it). An answer only
 * after "new lead" and only when the waits before it stay under 24 hours; no visit fields, no recipient set, no buttons.
 */
export async function checkSendMessageLive(
  _tx: TenantTx,
  p: Readonly<Record<string, string>>,
  publisher: ActionPublisher,
): Promise<string | null> {
  // F5: about a contact, marketing only (an answer exists only for a new lead); no attendees, no buttons, no visit fields
  if (publisher.entityType === 'contact') {
    if (p.category === 'transactional') return 'answer_not_allowed';
    if (p.recipients !== undefined || p.reply_buttons !== undefined) return 'field_not_for_contact';
    for (const [k, v] of Object.entries(p))
      if (k.startsWith(VAR_PREFIX) && !LEAD_FIELDS.has(v)) return 'field_not_for_contact';
    return null;
  }
  if (publisher.entityType !== 'inquiry') return null;
  if (p.recipients !== undefined || p.reply_buttons !== undefined) return 'field_not_for_lead';
  for (const [k, v] of Object.entries(p))
    if (k.startsWith(VAR_PREFIX) && !LEAD_FIELDS.has(v)) return 'field_not_for_lead';
  if (p.category === 'transactional') {
    if (publisher.triggerEvent !== undefined && publisher.triggerEvent !== ANSWER_TRIGGER)
      return 'answer_not_allowed';
    if ((publisher.waitBeforeMs ?? 0) >= ANSWER_WINDOW_MS) return 'answer_too_late';
  }
  return null;
}

export interface WorkflowMessagingDeps {
  clock: Clock;
  registry: WorkRegistry;
  /** read when a step runs: the runtime sets the send path once the composition root has registered it */
  sendPath: () => SendPath | undefined;
}

/** The declaration (API and worker) and, with `deps`, the implementation (worker; harmless in the API). */
export function registerWorkflowMessaging(
  automation: AutomationRegistry,
  deps: WorkflowMessagingDeps,
): AutomationRegistry {
  automation.registerAction({
    name: 'send_message',
    module: 'messaging',
    kind: 'send_message',
    // M16-08d B6: the template it names (by its code), for the "used by" warning
    usesOf: (p) => (p.template ? [{ kind: 'template', id: p.template }] : []),
    guards: ['record_state'],
    expiry: { dropAfterMs: DAY },
    idempotencyKey: 'run_step_anchor',
    writesVia: 'messaging',
    pool: 'a',
    workKind: SEND_KIND,
    permissions: ['conversations.manage'],
    // A4 (e): a send hands the message to the send path; the delivery states it writes are not business events,
    // so a sent message starts no workflow. A later `message.delivered` event belongs in this list.
    emits: [],
    noEmitReason: 'the send path records delivery states, not business events (M4-07, PADR-081)',
    // a step that declares itself transactional (a reminder, a confirmation) is never held by the allowance; the
    // template check below refuses a transactional step whose template is classed as marketing. M16-08f (05f §47
    // addition D): both exceptions are for a booking only; an answer to a lead counts and is not sent while suspended
    transactional: (params, record) =>
      params.category === 'transactional' && (record === undefined || record.entityType === 'booking'),
    checkParams: checkSendMessageParams,
    checkParamsLive: checkSendMessageLive,
    warningsOf: messageWarnings,
    // a message is worth sending only for 24 hours after its step became due (a resumed automation, a long worker stop):
    // every message about a lead or a contact, and a reminder or confirmation of a visit with no window of its own. A
    // marketing message about a visit keeps the business's own window (a review request: three days) and is held, not lost,
    // while the allowance is used up (M6-10)
    stepDropAfterMs: (entityType, step) =>
      entityType === 'inquiry' ||
      entityType === 'contact' ||
      (entityType === 'booking' && step.params.category === 'transactional' && step.dropAfterMs === undefined)
        ? MESSAGE_STEP_WINDOW_MS
        : undefined,
    entityTypes: ['booking', 'inquiry', 'contact'],
  });
  automation.registerActionImpl('send_message', sendMessageAction(deps));
  registerMessagingGuards(automation, deps);
  return automation;
}

/** The hourly rule of the send path: one automated marketing message an hour per automation and person (`AUTOMATION_CAPS`). */
const MARKETING_GAP_MS = HOUR_MS;

/**
 * What the builder says about a message step; codes only, never a block.
 *  - `first_name_may_be_unknown`: a lead or a contact with no name given gets the neutral word (05f §47 point 6), never "Lead".
 *  - `may_message_twice` (F5): a new lead makes its Contact too, so a "new contact" and a "new lead" automation that both
 *    message start for one person. One per other automation, by its id, to a person who may see automations; to anyone
 *    else once, without it.
 *  - `marketing_within_hour` (box 643): an earlier marketing message of this automation goes less than an hour before or
 *    after this one (two Setups that can both fit, or two steps of one Setup), so this one may be held by the hourly rule of
 *    the send path. Only when the time between them is known; `field` is the earlier row. The builder says the same.
 */
async function messageWarnings(
  tx: TenantTx,
  p: Readonly<Record<string, string>>,
  publisher: ActionPublisher,
): Promise<{ field: string; code: string }[]> {
  const out: { field: string; code: string }[] = [];
  if (
    (publisher.entityType === 'inquiry' || publisher.entityType === 'contact') &&
    Object.entries(p).some(([k, v]) => k.startsWith(VAR_PREFIX) && v === 'first_name')
  )
    out.push({ field: 'first_name', code: 'first_name_may_be_unknown' });
  if (p.category === 'marketing') {
    const near = publisher.earlier?.find(
      (e) => e.params.category === 'marketing' && e.gapMs < MARKETING_GAP_MS,
    );
    if (near) out.push({ field: near.rowId, code: 'marketing_within_hour' });
  }
  const twin = publisher.triggerEvent === undefined ? undefined : TWIN_STARTS[publisher.triggerEvent];
  if (twin === undefined) return out;
  const others = await liveWorkflowsWithAction(tx, twin, 'send_message');
  if (others.length === 0) return out;
  const named = await publisher.access.can('workflows.view');
  for (const id of named ? others : ['automation']) out.push({ field: id, code: 'may_message_twice' });
  return out;
}

/**
 * The message guards of the catalogue (M6-04; PADR-051 `05d` 100): `template_usable` and `consent`. A step names them
 * and the engine checks them when the step runs and again right before pool a calls the provider. They hold NO rule
 * of their own: `template_usable` is the action's own template resolution (`stepTemplate`), and `consent` asks the one
 * send path (`SendPath.checkSend`, the very checks `requestSend` makes). A failing guard ends the run with its code
 * and nothing is sent. They judge a `send_message` step only (the template and the purpose are its params).
 */
function registerMessagingGuards(automation: AutomationRegistry, deps: WorkflowMessagingDeps): void {
  automation.registerGuard({
    name: 'template_usable',
    module: 'messaging',
    failCode: 'template_not_usable',
    actions: ['send_message'],
    async check(tx, entity, step) {
      if (!step) return false; // fail closed: nothing to judge it on
      // M16-08f: a lead's template is the one of the lead's Location; a contact's, of the Location it is sent from (F5)
      if (entity.type === 'inquiry' || entity.type === 'contact') {
        const location =
          entity.type === 'inquiry'
            ? await leadLocationOf(tx, entity.id)
            : (await contactRecipientOf(tx, entity.id))?.locationId;
        return typeof location === 'string' && 'template' in (await stepTemplate(tx, location, step.params));
      }
      if (entity.type !== 'booking') return false;
      const booking = await bookingOf(tx, entity.id);
      return 'template' in (await stepTemplate(tx, booking.location_id, step.params));
    },
    // the visit still needs its transactional message: staff get the same one Task the action would have made
    async onFail(tx, a) {
      // M16-08f: an answer to a lead that cannot go: one Task on the lead, as the action makes
      if (a.entity.type === 'inquiry' && a.step.params.category === 'transactional') {
        await leadTask(deps, tx, a.entity.id, { key: a.key, reason: '', run: a.run });
        return;
      }
      if (a.entity.type !== 'booking' || a.step.params.category !== 'transactional') return;
      const booking = await bookingOf(tx, a.entity.id);
      await visitDeadlineTask(deps, tx, booking, { key: a.key, reason: '', run: a.run });
    },
  });
  automation.registerGuard({
    name: 'consent',
    module: 'messaging',
    failCode: 'consent_missing',
    actions: ['send_message'],
    async check(tx, entity, step) {
      const send = deps.sendPath();
      // loud, as the action is: a worker without the send path must retry, never record a false consent_missing
      if (!send) throw new Error('consent guard: no send path wired');
      if (!step) return false; // fail closed
      const { template, language, category } = step.params;
      if (!template || !language || !category) return false;
      // M16-08f: a lead's or a contact's one recipient, under the strict rule (a STOP on any number of the business counts)
      if (entity.type === 'inquiry' || entity.type === 'contact') {
        const who =
          entity.type === 'inquiry'
            ? await leadRecipientOf(tx, entity.id)
            : await contactRecipientOf(tx, entity.id);
        // nobody or no Location to ask about: the action skips with its own code (and tells staff where it must)
        if (!who || who.locationId === null) return true;
        const res = await send.checkSend(tx, {
          category: category === 'transactional' ? 'transactional' : 'deferrable',
          locationId: who.locationId,
          senderKey: who.digits,
          to: { kind: 'phone', digits: who.digits },
          contactId: who.contactId,
          contactPointId: who.pointId,
          content: { kind: 'template', templateName: template, language, bodyValues: {} },
          automationWorkflowId: STRICT_PROBE,
        });
        return res.ok || (res.code !== 'consent_missing' && res.code !== 'opted_out');
      }
      if (entity.type !== 'booking') return false;
      const booking = await bookingOf(tx, entity.id);
      const { recipients } = await recipientsOf(tx, entity.id, recipientSetOf(step.params.recipients));
      // nobody to ask about: the action ends the run `no_recipient` and tells staff; that is not a consent question
      if (recipients.length === 0) return true;
      for (const r of recipients) {
        const res = await send.checkSend(tx, {
          category: category === 'transactional' ? 'transactional' : 'deferrable',
          locationId: booking.location_id,
          senderKey: r.digits,
          to: { kind: 'phone', digits: r.digits },
          contactId: r.contactId,
          contactPointId: r.pointId,
          content: { kind: 'template', templateName: template, language, bodyValues: {} },
        });
        // one person who may be written to is enough (the send path still skips the others, one by one); a refusal
        // that is not about consent (a template, a connection) is for the action and the other guards to answer
        if (res.ok || (res.code !== 'consent_missing' && res.code !== 'opted_out')) return true;
      }
      return false; // every attendee refused on consent or opt-out: nothing would go
    },
    // one behaviour with the action: a transactional step nobody may receive still gets the visit's one staff Task
    async onFail(tx, a) {
      if (a.entity.type === 'inquiry' && a.step.params.category === 'transactional') {
        await leadTask(deps, tx, a.entity.id, { key: a.key, reason: '', run: a.run });
        return;
      }
      if (a.entity.type !== 'booking' || a.step.params.category !== 'transactional') return;
      const booking = await bookingOf(tx, a.entity.id);
      await visitDeadlineTask(deps, tx, booking, { key: a.key, reason: '', run: a.run });
    },
  });
}

async function bookingOf(tx: TenantTx, id: string) {
  const b = await tx.db
    .selectFrom('platform.booking')
    .select(['id', 'location_id', 'starts_at'])
    .where('id', '=', id)
    .executeTakeFirst();
  if (!b) throw new Error('booking_not_found'); // PADR-019: a missing record is an error
  return b;
}

const recipientSetOf = (asked: string | undefined): RecipientSet =>
  (RECIPIENT_SETS as readonly string[]).includes(asked ?? '') ? (asked as RecipientSet) : 'active';

/**
 * The template a `send_message` step names, on the connection that serves the Location, or the code it cannot be
 * used with. One function for the action, the `template_usable` guard and the reminders step
 * after a restore (src/app/restore-reminders.ts), so they can never disagree.
 */
export async function stepTemplate(
  tx: TenantTx,
  locationId: string,
  params: Readonly<Record<string, string>>,
): Promise<{ template: NonNullable<Awaited<ReturnType<typeof getTemplate>>> } | { code: string }> {
  const { template, language, category } = params;
  if (!template || !language || !category) return { code: 'template_unknown' };
  const connection = (
    await sql<{ connection_id: string }>`
      select connection_id from inbound.connection_location where location_id = ${locationId}`.execute(tx.db)
  ).rows[0]?.connection_id;
  if (!connection) return { code: 'no_connection' };
  const t = await getTemplate(tx, connection, template, language);
  if (!t) return { code: 'template_unknown' };
  if (!canSendTemplate(t).allowed) return { code: 'template_not_sendable' };
  // the step's purpose and the template's effective category must agree: never relabelled to get a message through
  if ((category === 'transactional') !== (t.effectiveCategory === 'transactional'))
    return { code: 'template_category_mismatch' };
  return { template: t };
}

/** The Location's zone and name, as a message about a visit tells them; null: one is missing, and no such message can go. */
export async function visitPlace(
  tx: TenantTx,
  locationId: string,
): Promise<{ timeZone: string; locationName: string } | null> {
  const locale = await getLocationLocale(tx.db, locationId);
  const row = await tx.db
    .selectFrom('platform.location')
    .select('name')
    .where('id', '=', locationId)
    .executeTakeFirst();
  return locale?.settings.timeZone && row?.name
    ? { timeZone: locale.settings.timeZone, locationName: row.name }
    : null;
}

/** The one staff Task a visit gets when its transactional message cannot be sent (keyed by the step, once per reason). */
async function visitDeadlineTask(
  deps: WorkflowMessagingDeps,
  tx: TenantTx,
  booking: { id: string; location_id: string; starts_at: Date | string },
  a: { key: string; reason: string; run: { id: string; workflowId: string; correlationId: string } },
): Promise<void> {
  const startsAt = new Date(booking.starts_at);
  const c: TaskCtx = {
    tx,
    clock: deps.clock,
    registry: deps.registry,
    actor: { actorType: 'automation', actorId: a.run.workflowId, correlationId: a.run.correlationId },
    origin: 'automation',
  };
  await createTask(c, {
    typeCode: DEADLINE_TASK_TYPE,
    title: 'visit message could not be sent: check the visit',
    bookingId: booking.id,
    locationId: booking.location_id,
    dueAt: new Date(Math.max(startsAt.getTime() - DEADLINE_LEAD_MS, deps.clock.now().getTime())),
    executionKey: `wf_blocked:${a.key}${a.reason}`,
    workflowRunId: a.run.id,
  });
}

interface Recipient {
  attendeeId: string;
  contactId: string;
  firstName: string;
  pointId: string;
  digits: string;
}

/** The attendees a send can go to, and how many an active attendee had to be skipped (no usable phone number). */
async function recipientsOf(
  tx: TenantTx,
  bookingId: string,
  which: RecipientSet = 'active',
): Promise<{ recipients: Recipient[]; unreachable: number }> {
  const statuses = RECIPIENT_STATUSES[which];
  const rows = await sql<{ id: string; contact_id: string }>`
    select id, contact_id from platform.booking_attendee
     where booking_id = ${bookingId} and status = any (${statuses}) order by id`.execute(tx.db);
  const out: Recipient[] = [];
  let unreachable = 0;
  for (const a of rows.rows) {
    const c = await getContact(tx, a.contact_id);
    if (!c || c.status !== 'active') continue; // merged and erased Contacts get nothing, and nobody is owed a Task
    const phone = await firstPhoneOf(tx, c.id);
    if (!phone) {
      unreachable++;
      continue;
    }
    out.push({
      attendeeId: a.id,
      contactId: c.id,
      firstName: c.name.trim().split(/\s+/)[0] ?? '',
      ...phone,
    });
  }
  return { recipients: out, unreachable };
}

/**
 * A Contact's first usable phone number, the primary point first (a landline or an opted-out second number must not hide a
 * good one). One rule for a visit's attendees and a lead's Contact. Null: none that WhatsApp can reach.
 */
async function firstPhoneOf(
  tx: TenantTx,
  contactId: string,
): Promise<{ pointId: string; digits: string } | null> {
  const point = (await listContactPoints(tx, contactId))
    .filter((p) => p.kind === 'phone')
    .sort((x, y) => Number(y.isPrimary) - Number(x.isPrimary))[0];
  const digits = point?.value.replace(/^\+/, '') ?? '';
  if (!point || !/^[1-9]\d{5,14}$/.test(digits)) return null;
  return { pointId: point.id, digits };
}

// ---- M16-08f F2: a message about a lead ----------------------------------------------------------------------------

/** The lead's Location; undefined: no such lead here. */
async function leadLocationOf(tx: TenantTx, inquiryId: string): Promise<string | undefined> {
  const r = await sql<{ location_id: string }>`
    select location_id from inquiry.inquiry where id = ${inquiryId}`.execute(tx.db);
  return r.rows[0]?.location_id;
}

/** The person a message about a lead or a contact goes to, and the Location it goes from (null: none it may go from). */
interface RecordRecipient {
  contactId: string;
  firstName: string;
  pointId: string;
  digits: string;
  locationId: string | null;
}

/** An active Contact with its first usable phone and the first word of a name someone gave; null: nobody to write to. */
async function personOf(
  tx: TenantTx,
  contactId: string,
): Promise<Omit<RecordRecipient, 'locationId'> | null> {
  const c = await getContact(tx, contactId);
  if (!c || c.status !== 'active') return null;
  const phone = await firstPhoneOf(tx, c.id);
  if (!phone) return null;
  const name = c.name.trim();
  // a name nobody gave is stored as "Lead" (a form) or "WhatsApp contact" (a chat): never sent as a first name
  const known = name !== '' && name !== NEW_LEAD_NAME && name !== NEW_CONTACT_NAME;
  return { contactId: c.id, firstName: known ? (name.split(/\s+/)[0] ?? '') : '', ...phone };
}

/** The lead's Contact as it is now (an active one) with its first usable phone, and the lead's Location. */
async function leadRecipientOf(tx: TenantTx, inquiryId: string): Promise<RecordRecipient | null> {
  const r = await sql<{ contact_id: string; location_id: string }>`
    select contact_id, location_id from inquiry.inquiry where id = ${inquiryId}`.execute(tx.db);
  const lead = r.rows[0];
  if (!lead) return null;
  const person = await personOf(tx, lead.contact_id);
  return person ? { ...person, locationId: lead.location_id } : null;
}

/**
 * The Location a message about a Contact goes from (F5, 05f §47 amendment of 2026-12-26): the Contact's own; with none named,
 * the business's only Location when it has exactly one (the sender and the quiet hours are then clear, and a small business
 * does not lose messages for a missing field); null with two or more: never another Location's number.
 */
async function contactLocationOf(tx: TenantTx, own: string | null): Promise<string | null> {
  if (own !== null) return own;
  const ids = await tx.db.selectFrom('platform.location').select('id').limit(2).execute();
  return ids.length === 1 ? (ids[0]?.id ?? null) : null;
}

/** The Contact itself (F5) with its first usable phone, and the Location a message about it goes from. */
async function contactRecipientOf(tx: TenantTx, contactId: string): Promise<RecordRecipient | null> {
  const c = await getContact(tx, contactId);
  if (!c) return null;
  const person = await personOf(tx, c.id);
  return person ? { ...person, locationId: await contactLocationOf(tx, c.locationId) } : null;
}

/**
 * F5: the one Task a message about a contact gives when the business's own setup refuses it (no connection, a template that is
 * missing, not approved or of the other category). One per automation, refusal and day, whatever the number of people; it names
 * nobody: the setup is the same for all of them.
 */
async function setupFaultTask(
  deps: WorkflowMessagingDeps,
  tx: TenantTx,
  locationId: string | null,
  code: string,
  run: { id: string; workflowId: string; correlationId: string },
): Promise<void> {
  const c: TaskCtx = {
    tx,
    clock: deps.clock,
    registry: deps.registry,
    actor: { actorType: 'automation', actorId: run.workflowId, correlationId: run.correlationId },
    origin: 'automation',
  };
  await createTask(c, {
    typeCode: ADMIN_ALERT_TASK_TYPE,
    title:
      'automatic messages to customers cannot be sent: check the automation template and WhatsApp connection',
    locationId,
    dueAt: deps.clock.now(),
    executionKey: `wf_setup:${run.workflowId}:${code}:${DAY_KEY(deps.clock.now())}`,
    workflowRunId: run.id,
    workflowId: run.workflowId,
  });
}

/** The one staff Task a lead gets when its answer cannot go: customer words, due now, on the lead and its Location. */
async function leadTask(
  deps: WorkflowMessagingDeps,
  tx: TenantTx,
  inquiryId: string,
  a: { key: string; reason: string; run: { id: string; workflowId: string; correlationId: string } },
): Promise<void> {
  const location = await leadLocationOf(tx, inquiryId);
  if (location === undefined) return; // the lead is gone: nobody to answer
  const c: TaskCtx = {
    tx,
    clock: deps.clock,
    registry: deps.registry,
    actor: { actorType: 'automation', actorId: a.run.workflowId, correlationId: a.run.correlationId },
    origin: 'automation',
  };
  await createTask(c, {
    typeCode: DEADLINE_TASK_TYPE,
    title: 'automatic answer to the customer could not be sent: answer them another way',
    inquiryId,
    locationId: location,
    dueAt: deps.clock.now(),
    // `key` is the step's own (once per step and reason), or a day key (once per automation, person and day)
    executionKey: a.key.startsWith('wf_cap:') ? a.key : `wf_blocked:${a.key}${a.reason}`,
    workflowRunId: a.run.id,
  });
}

/**
 * The lead and contact part of `send_message` (M16-08f F2, F5). Every check, in order, with the code the step is skipped with;
 * the Setup goes on after each (05f §47 point 5), except a record that is gone (the run stops) and one busy with an erasure or
 * a merge (the step waits). An answer to a lead that cannot go gives staff one Task; a marketing step gives none, except one a
 * day for a contact's setup fault (`SETUP_FAULTS`). One code for both: only who it goes to and from where differ.
 */
async function recordSend(
  deps: WorkflowMessagingDeps,
  send: SendPath,
  tx: TenantTx,
  req: ActionRequest,
): Promise<ActionResult> {
  const { template, language, category } = req.params;
  if (!template || !language || !category) throw new Error('send_message_bad_params'); // publish refused these
  const answer = category === 'transactional';
  const now = deps.clock.now();
  const c: InquiryCtx = {
    tx,
    clock: deps.clock,
    registry: deps.registry,
    actor: { actorType: 'automation', actorId: req.run.workflowId, correlationId: req.run.correlationId },
    origin: 'automation',
  };
  // 1-2: the lead or the Contact, locked without waiting: busy (an erasure, a merge) waits; gone stops the run
  const isLead = req.run.entityType === 'inquiry';
  const locked = isLead ? await lockLead(c, req) : await lockContactRun(c, req);
  if (locked === 'busy' || 'stopped' in locked) return locked;
  const record = {
    id: locked.id,
    locationId: isLead ? locked.locationId : await contactLocationOf(tx, locked.locationId),
  };
  const cannot = async (code: string, reason = ''): Promise<ActionResult> => {
    if (isLead && answer) await leadTask(deps, tx, record.id, { key: req.key, reason, run: req.run });
    if (!isLead && SETUP_FAULTS.has(code)) await setupFaultTask(deps, tx, record.locationId, code, req.run);
    return { skipped: code };
  };
  // F5: an answer exists only for a new lead (the publish refuses it for a contact; a definition planted below it lands here)
  if (answer && !isLead) return { skipped: 'answer_not_allowed' };

  // 3-5: an answer needs the start "new lead", a proven request and less than 24 hours since it (05f §47 addition B)
  let dropAfter = req.dropAfter ?? undefined;
  if (answer) {
    // the start of the version the run is pinned to (as the engine reads it), else the live one
    const trigger = (
      await sql<{ trigger_event: string }>`
        select coalesce(v.trigger_event, w.trigger_event) as trigger_event
          from platform.workflow_run r
          join platform.workflow w on w.id = r.workflow_id
          left join platform.workflow_version v on v.workflow_id = r.workflow_id and v.version = r.workflow_version
         where r.id = ${req.run.id}`.execute(tx.db)
    ).rows[0]?.trigger_event;
    const request = await leadRequestOf(tx, record.id);
    // no proven request (typed by staff, the public API, a load, an unusable "submitted at"): nothing is owed, no Task
    if (
      trigger !== ANSWER_TRIGGER ||
      !request ||
      request.channel === null ||
      request.provenance !== 'captured' ||
      request.firstTouchAt === null
    )
      return { skipped: 'answer_not_allowed' };
    // the earlier of the request and when the lead was stored: a time in the future never helps
    const requestAt = Math.min(request.firstTouchAt.getTime(), request.createdAt.getTime());
    if (now.getTime() - requestAt >= ANSWER_WINDOW_MS) return cannot('answer_too_late');
    // never sent more than 24 hours after the request, also when held (a merge proposal, a suspension): addition C
    const answerEnd = new Date(requestAt + ANSWER_WINDOW_MS);
    if (!dropAfter || answerEnd < dropAfter) dropAfter = answerEnd;
  }

  // 6: the Location it goes from (a contact without one, in a business with several: none), and its template, its category
  // agreeing (never relabelled)
  const locationId = record.locationId;
  if (locationId === null) return cannot('no_location');
  const resolved = await stepTemplate(tx, locationId, req.params);
  if ('code' in resolved) return cannot(resolved.code);
  // 7: the lead's Contact as it is now, or the Contact itself, on its first usable phone
  const who = isLead ? await leadRecipientOf(tx, record.id) : await contactRecipientOf(tx, record.id);
  if (!who) return cannot('no_recipient');
  const locationName = (
    await tx.db.selectFrom('platform.location').select('name').where('id', '=', locationId).executeTakeFirst()
  )?.name;
  if (!locationName) return cannot('no_location_locale');
  const bodyValues: Record<string, string> = {};
  for (const [k, v] of Object.entries(req.params)) {
    if (!k.startsWith(VAR_PREFIX)) continue;
    const variable = k.slice(VAR_PREFIX.length);
    if (v === 'first_name') bodyValues[variable] = who.firstName || unknownNameWord(language);
    else if (v === 'location_name') bodyValues[variable] = locationName;
    else throw new Error('send_message_bad_params'); // publish refused visit fields for a lead and a contact
  }

  // 8-15: the one send path, under the strict rule (no booking): connection, STOP anywhere, consent, hold, caps, window
  const notes: SendNotes = {};
  let res: Awaited<ReturnType<SendPath['requestSend']>>;
  try {
    res = await send.requestSend(
      tx,
      {
        category: answer ? 'transactional' : 'deferrable',
        locationId,
        contactId: who.contactId,
        contactPointId: who.pointId,
        senderKey: who.digits,
        to: { kind: 'phone', digits: who.digits },
        content: { kind: 'template', templateName: template, language, bodyValues },
        // one key per step, without the Contact: a merge cannot make a second one
        idempotencyKey: `${req.key}|${isLead ? 'lead' : 'contact'}`,
        automationWorkflowId: req.run.workflowId,
        ...(dropAfter ? { dropAfter } : {}),
        correlationId: req.run.correlationId,
      },
      notes,
    );
  } catch (e) {
    // the number is being erased right now: the step looks again in a few seconds
    if (e instanceof ProblemError && e.code === 'request_in_progress') return 'busy';
    throw e;
  }
  if (res.ok) return 'handed_off';
  // a marketing message nobody may receive is the normal case: nothing is owed
  if (res.code === 'consent_missing') return { skipped: res.code };
  // the hour of this automation is full: the person got its message less than an hour ago, no Task
  if (res.code === 'conversation_cap' && notes.cap !== 'day') return { skipped: res.code };
  // a STOP or a full day: one Task per automation, person and day, whatever the number of leads
  if (res.code === 'opted_out' || res.code === 'conversation_cap') {
    if (answer)
      await leadTask(deps, tx, record.id, {
        key: `wf_cap:${req.run.workflowId}:${who.contactId}:${DAY_KEY(now)}`,
        reason: '',
        run: req.run,
      });
    return { skipped: res.code };
  }
  return cannot(res.code);
}

function fieldValue(
  field: ApprovedField,
  r: Recipient,
  visit: { startsAt: Date; timeZone: string; locationName: string },
): string {
  if (field === 'first_name') return r.firstName;
  if (field === 'location_name') return visit.locationName;
  const t = localDateTime(visit.startsAt, visit.timeZone);
  const pad = (n: number) => String(n).padStart(2, '0');
  if (field === 'appointment_date') return `${t.year}-${pad(t.month)}-${pad(t.day)}`;
  return `${pad(Math.floor(t.minutes / 60))}:${pad(t.minutes % 60)}`;
}

export function sendMessageAction(deps: WorkflowMessagingDeps) {
  return async (tx: TenantTx, req: ActionRequest): Promise<ActionResult> => {
    const send = deps.sendPath();
    if (!send) throw new Error('send_message: no send path wired'); // loud: a worker without it must not skip silently
    if (req.run.entityType === 'inquiry' || req.run.entityType === 'contact')
      return recordSend(deps, send, tx, req);
    if (req.run.entityType !== 'booking') throw new Error('send_message_unsupported_record');
    const { template, language, category } = req.params;
    if (!template || !language || !category) throw new Error('send_message_bad_params'); // publish refused these
    const transactional = category === 'transactional';

    const booking = await tx.db
      .selectFrom('platform.booking')
      // the version travels on the confirm buttons, so a tap on a reminder for a visit that has since moved is
      // recognised as stale instead of confirming a time nobody told the patient about (M6-13)
      .select(['id', 'location_id', 'starts_at', 'version'])
      .where('id', '=', req.run.entityId)
      .executeTakeFirst();
    if (!booking) throw new Error('booking_not_found'); // PADR-019: a missing record is an error

    // M6-12: a notification type's own three rules, checked when the step RUNS. The type is on, its start time T has
    // passed, and the visit's Location is one the type sends for. `skipped`, never `stopped`: the tenant decided not
    // to send this one, so nobody is owed a Task; the line on the run's history says which rule it was. An ordinary
    // tenant workflow passes straight through.
    const gate = await notificationGate(
      tx,
      req.run.workflowId,
      { locationId: booking.location_id },
      deps.clock.now(),
    );
    if ('skipped' in gate) return { skipped: gate.skipped };

    // A transactional message (a reminder, a confirmation, a notice) is about a visit that has not started: it never goes
    // after the start, so a held or retrying queue drops it instead of telling a patient about a visit already under way.
    // A visit that has already started has nothing left to remind or confirm (and no Task is owed).
    const visitStart = new Date(booking.starts_at);
    if (transactional && visitStart.getTime() <= deps.clock.now().getTime())
      return { stopped: 'visit_passed' };
    const dropAfter =
      transactional && (!req.dropAfter || visitStart.getTime() < req.dropAfter.getTime())
        ? visitStart
        : req.dropAfter;
    // The visit still needs its message when a transactional step cannot send it: one staff Task, once per reason.
    const visitTask = (reason: string): Promise<void> =>
      visitDeadlineTask(deps, tx, booking, { key: req.key, reason, run: req.run });
    // A transactional step that cannot act ENDS the run (the visit owes its message, and staff are told). A marketing
    // step that cannot act is skipped and the run goes on: missing marketing consent is the normal case, and it must
    // not take a later reminder with it.
    const stop = async (code: string): Promise<ActionResult> => {
      if (!transactional) return { skipped: code };
      await visitTask('');
      return { stopped: code };
    };

    const resolved = await stepTemplate(tx, booking.location_id, req.params);
    if ('code' in resolved) return stop(resolved.code);

    const { recipients, unreachable } = await recipientsOf(
      tx,
      booking.id,
      recipientSetOf(req.params.recipients),
    );
    if (recipients.length === 0) return stop('no_recipient');

    // The visit's time is told in the Location's own zone. With no zone or no name there is no safe value to send:
    // never a guess (UTC would tell a Dubai patient the wrong hour), so the step stops and the visit gets its Task.
    const place = await visitPlace(tx, booking.location_id);
    if (!place) return stop('no_location_locale');
    const visit = { startsAt: new Date(booking.starts_at), ...place };
    // only a transactional send carries them (`checkSendMessageParams`), and a cancellation notice never does: there
    // is nothing left to confirm
    const replyButtons = req.params.reply_buttons === 'yes' && transactional;
    const mapping = Object.entries(req.params)
      .filter(([k]) => k.startsWith(VAR_PREFIX))
      .map(([k, v]) => [k.slice(VAR_PREFIX.length), v as ApprovedField] as const);

    let handedOff = 0;
    let firstRefusal: string | undefined;
    let notAPatientChoice = unreachable; // attendees nobody chose to skip: staff must hear of them
    for (const r of recipients) {
      const bodyValues: Record<string, string> = {};
      for (const [variable, field] of mapping) bodyValues[variable] = fieldValue(field, r, visit);
      const res = await send.requestSend(tx, {
        category: transactional ? 'transactional' : 'deferrable',
        locationId: booking.location_id,
        bookingId: booking.id,
        contactId: r.contactId,
        contactPointId: r.pointId,
        senderKey: r.digits,
        to: { kind: 'phone', digits: r.digits },
        content: {
          kind: 'template',
          templateName: template,
          language,
          bodyValues,
          ...(replyButtons
            ? {
                buttonPayloads: [
                  confirmPayload(r.attendeeId, booking.version),
                  changePayload(r.attendeeId, booking.version),
                ],
              }
            : {}),
        },
        // the visit's start travels in the key: a visit moved before pool a sends is caught even when the step had no
        // wait before it (and so no anchor in its key)
        idempotencyKey: `${req.key}|${r.attendeeId}@${new Date(booking.starts_at).toISOString()}`,
        // the per-conversation caps of `05e` §12.1 point 2 apply to automated sends only, so the send path must
        // know which workflow asked (M6-07). An id; the send path stores it and counts from it.
        automationWorkflowId: req.run.workflowId,
        // M16-08f: every message of this action is about the booking it was started by, so it keeps the booking rules
        // (PADR-088); a later action about a lead or a customer leaves this out and is under the strict rule
        aboutBooking: true,
        ...(dropAfter ? { dropAfter } : {}),
        correlationId: req.run.correlationId,
      });
      if (res.ok) handedOff++;
      else {
        firstRefusal ??= res.code;
        // a person's own opt-out or missing consent is their choice; anything else is ours to tell staff about
        if (res.code !== 'consent_missing' && res.code !== 'opted_out') notAPatientChoice++;
      }
    }
    // some attendees may be refused while others go: the step handed off what it could, and for a transactional step
    // a person skipped for a reason that is not their choice (no usable number ...) gets staff attention, once
    if (handedOff > 0) {
      if (transactional && notAPatientChoice > 0) await visitTask('|partial');
      return 'handed_off';
    }
    return stop(firstRefusal ?? 'no_recipient');
  };
}
