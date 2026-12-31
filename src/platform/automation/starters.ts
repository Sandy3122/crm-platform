// The starter automations, seeded as DRAFTS (M6-14; PADR-051, 037, 048, Q-044; the T table at claude/14:236-253).
//
// What a clinic gets on its first day is a shelf of drafts, not a running system. Nothing here is published, nothing
// sends, nothing writes to a patient: an administrator opens each one, puts their own approved template and their own
// timing in it, and publishes it under the section 5 rules. That is deliberate - a message to a patient is the
// clinic's word, never ours - and it is also what makes seeding safe to repeat.
//
// Which of the ten are here. T3 (booking confirmation) and T4 (reminders) are NOT: they are the platform's
// notification types (M6-12), because "exactly one sender per type" has to be something the platform can promise.
// T10(b), the one-off campaign to a saved view, is out by PADR-064 (no campaign feature). That leaves eight.
//
// Reduced forms, and why each one is reduced (claude/14:252 names the gaps; none of these changes a decision):
//  * T1 and T2 are about an Inquiry. When they were seeded `send_message` wrote only to a visit's attendees, so the first
//    reply and the chase are a Task and a notice to staff, not a message. Since M16-08f a lead automation may send the
//    answer itself (the example "Answer a new lead", src/modules/inquiry/workflow-examples.ts); these drafts stay as they
//    are, so a business that already has them is not changed. The business-hours condition is a booking condition
//    (publish-check.ts), so T1 carries none.
//  * Assignment is left out of T1: `assign` names a role by id, and a brand-new tenant has no role but its admin's.
//    The clinic adds the step when it has a front-desk role, which is also when it knows who should get the enquiry.
//  * `booking.starts_at` is the only anchor, so "24 hours after the visit ENDS" is seeded as 24 hours after it
//    starts. A clinic that wants it exactly can move the offset.
//  * "No upcoming booking", "no visit since" and "not rebooked yet" are related-record conditions, which the
//    catalogue has not got (gap 6b). So T5, T8 and T10 always act, and the Task they make says to check first.
//  * T10's "add to the lapsed list" needs a tag, and a tag is the tenant's own (PADR-086). The clinic creates the
//    tag and adds the one step.
// Every placeholder template name below is a CODE, not a message: no draft holds text, and the only patient fields a
// draft names are the four approved ones (`05d` 132).

import type { Clock } from '../clock/index.ts';
import { sql, type TenantTx } from '../db/index.ts';
import { validateDefinition, type WorkflowDefinition } from './engine.ts';
import type { AutomationRegistry } from './registry.ts';

const HOUR = 3_600_000;
const DAY = 86_400_000;

/** Every seeded workflow's name begins with this, so staff and a later seed can both tell them apart at a glance. */
export const STARTER_PREFIX = 'Starter: ';

export interface StarterWorkflow {
  /** the row in the T table this draft stands for */
  readonly template: 'T1' | 'T2' | 'T5' | 'T6' | 'T7' | 'T8' | 'T9' | 'T10';
  readonly name: string;
  readonly triggerEvent: string;
  readonly definition: WorkflowDefinition;
}

/** A template name a clinic replaces with its own approved one. A code, never a message. */
const say = (code: string) => ({ template: code, language: 'en' });
/** The four approved patient fields, as the variables a template usually wants (`05d` 132). */
const VISIT_VARS = {
  var_name: 'first_name',
  var_date: 'appointment_date',
  var_time: 'appointment_time',
  var_place: 'location_name',
} as const;

export const STARTER_WORKFLOWS: readonly StarterWorkflow[] = [
  {
    template: 'T1',
    name: `${STARTER_PREFIX}answer a new enquiry`,
    triggerEvent: 'inquiry.created',
    definition: {
      steps: [
        {
          id: 'first_reply',
          type: 'action',
          action: 'create_task',
          params: { type_code: 'first_reply', due_in_hours: '1' },
        },
        { id: 'tell_staff', type: 'action', action: 'notify_staff', params: { notice: 'new_enquiry' } },
      ],
    },
  },
  {
    template: 'T2',
    name: `${STARTER_PREFIX}chase an enquiry nobody answered`,
    triggerEvent: 'inquiry.created',
    definition: {
      steps: [
        {
          id: 'call_them',
          type: 'action',
          action: 'create_task',
          params: { type_code: 'call_enquirer', due_in_hours: '24' },
        },
        {
          id: 'try_again',
          type: 'action',
          action: 'create_task',
          params: { type_code: 'enquiry_follow_up', due_in_hours: '48' },
        },
        {
          id: 'tell_staff',
          type: 'action',
          action: 'notify_staff',
          params: { notice: 'enquiry_unanswered' },
        },
      ],
    },
  },
  {
    template: 'T5',
    name: `${STARTER_PREFIX}call to rebook after a missed visit`,
    triggerEvent: 'attendance.no_show',
    definition: {
      steps: [
        // two hours after the visit should have started: long enough that a late patient is not chased
        { id: 'wait', type: 'wait_anchor', anchor: 'booking.starts_at', offsetMs: 2 * HOUR },
        {
          id: 'rebook_call',
          type: 'action',
          action: 'create_task',
          guards: ['not_rebooked'],
          params: { type_code: 'rebook_call', due_in_working_days: '1' },
        },
      ],
    },
  },
  {
    template: 'T6',
    name: `${STARTER_PREFIX}put a cancelled visit back on the list`,
    // `booking.cancelled`, not `attendance.seat_cancelled`. The plan calls the trigger "attendee cancelled,
    // settled (grace hold applied)" (claude/14 §5.1 T6), and `booking.cancelled` is the event that carries that
    // grace hold (`SYNC_CANCEL_GRACE_MS`), so a cancel-and-recreate that Unite sends as two moves is not read as a
    // cancellation. It is also the only event a Unite cancellation can produce: Unite's one cancel status, CVI,
    // cancels the attendee and the booking together, so the CRM emits `booking.cancelled` and deliberately does
    // NOT also say a seat was given up. On T6's old trigger the first customer's cancellations started nothing.
    // `attendance.seat_cancelled` keeps its meaning - one person taken out of a visit that still goes ahead - and
    // has no starter automation; a multi-attendee booking is not in the first customer's setup (independent review
    // of M6, 2026-12-04, finding H5).
    triggerEvent: 'booking.cancelled',
    definition: {
      steps: [
        {
          id: 'to_rebook',
          type: 'action',
          action: 'create_task',
          // `not_rebooked`: a cancel-and-recreate is a move, not a cancellation (PADR-046), and a moved visit
          // needs no rebooking call
          guards: ['not_rebooked'],
          params: { type_code: 'to_rebook', due_in_working_days: '1' },
        },
      ],
    },
  },
  {
    template: 'T7',
    name: `${STARTER_PREFIX}check in after a treatment`,
    triggerEvent: 'attendance.attended',
    definition: {
      steps: [
        { id: 'wait', type: 'wait_anchor', anchor: 'booking.starts_at', offsetMs: DAY },
        {
          id: 'check_in',
          type: 'action',
          action: 'send_message',
          guards: ['contact_not_held'],
          params: {
            ...say('post_treatment_check_in'),
            category: 'marketing',
            recipients: 'attended',
            var_name: VISIT_VARS.var_name,
          },
        },
      ],
    },
  },
  {
    template: 'T8',
    name: `${STARTER_PREFIX}recall for the next check-up`,
    triggerEvent: 'attendance.attended',
    definition: {
      steps: [
        // six months after the visit, the usual check-up interval
        { id: 'wait', type: 'wait_anchor', anchor: 'booking.starts_at', offsetMs: 182 * DAY },
        {
          id: 'recall',
          type: 'action',
          action: 'send_message',
          guards: ['contact_marketing_allowed'],
          params: {
            ...say('recall'),
            category: 'marketing',
            recipients: 'attended',
            var_name: VISIT_VARS.var_name,
          },
        },
        // a fortnight later, if nobody has booked, a person calls
        { id: 'wait_again', type: 'wait_anchor', anchor: 'booking.starts_at', offsetMs: 196 * DAY },
        {
          id: 'recall_call',
          type: 'action',
          action: 'create_task',
          params: { type_code: 'recall_call', due_in_working_days: '2' },
        },
      ],
    },
  },
  {
    template: 'T9',
    name: `${STARTER_PREFIX}ask for a review`,
    triggerEvent: 'attendance.attended',
    definition: {
      steps: [
        { id: 'wait', type: 'wait_anchor', anchor: 'booking.starts_at', offsetMs: 2 * HOUR },
        {
          id: 'ask',
          type: 'action',
          action: 'send_message',
          guards: ['contact_marketing_allowed'],
          params: {
            ...say('review_request'),
            category: 'marketing',
            recipients: 'attended',
            var_name: VISIT_VARS.var_name,
          },
        },
      ],
    },
  },
  {
    template: 'T10',
    name: `${STARTER_PREFIX}reach a patient who has not been back`,
    triggerEvent: 'attendance.attended',
    definition: {
      steps: [
        // a year after the last visit (365 days is the longest wait a step may name)
        { id: 'wait', type: 'wait_anchor', anchor: 'booking.starts_at', offsetMs: 365 * DAY },
        {
          id: 'reach_out',
          type: 'action',
          action: 'send_message',
          guards: ['contact_marketing_allowed'],
          params: {
            ...say('reactivation'),
            category: 'marketing',
            recipients: 'attended',
            var_name: VISIT_VARS.var_name,
          },
        },
      ],
    },
  },
];

/**
 * Seeds the starter drafts for ONE tenant, inside the caller's tenant transaction. Safe to run again: a draft whose
 * name is already there is left exactly as it is, so a clinic that has edited one never loses its work (the name is
 * unique per tenant, which is also what makes two seeds racing harmless), and one the business deleted is not made again.
 *
 * Every definition is validated against the live catalogue before it is stored, with the same call a person's draft
 * goes through (`validateDefinition`): a starter that the catalogue cannot express fails loudly here rather than
 * turning up in a clinic's list as something that can never be published.
 *
 * Answers how many drafts it wrote.
 */
export async function seedStarterWorkflows(
  tx: TenantTx,
  deps: { clock: Clock; automation: AutomationRegistry },
  starters: readonly StarterWorkflow[] = STARTER_WORKFLOWS,
): Promise<number> {
  const now = deps.clock.now();
  let written = 0;
  for (const s of starters) {
    validateDefinition(s.definition, s.triggerEvent, deps.automation);
    // M15-DEL1 (PADR-107): a starter the business deleted stays deleted (its delete's audit row names the template code)
    const deleted = await sql`
      select 1 from platform.audit_log
       where action = 'workflow.deleted' and entity_type = 'workflow' and data ->> 'starter_template' = ${s.template}
       limit 1`.execute(tx.db);
    if (deleted.rows.length > 0) continue;
    const r = await sql<{ id: string }>`
      insert into platform.workflow
        (name, trigger_event, definition, allow_chained, status, version,
         draft_definition, draft_trigger_event, draft_allow_chained, draft_updated_at, created_at)
      values (${s.name}, ${s.triggerEvent}, ${'{"steps":[]}'}, false, 'draft', 0,
              ${JSON.stringify(s.definition)}, ${s.triggerEvent}, false, ${now}, ${now})
      on conflict do nothing
      returning id`.execute(tx.db);
    if (r.rows[0]) written++;
  }
  return written;
}
