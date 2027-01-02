// A website form entry in the inbox becomes a Contact and an Inquiry (PADR-045 `05c` 299, PADR-037; M5-07, M5-08).
//
// The route (the hosted form route of M5-07 or the server-side `POST /v1/form-submissions` of M5-08) stores the
// answers as the entry's payload, keyed `<hosted_form_id>:<submission_id>`, and enqueues `inbound.process_inbox` in the
// same transaction. There is no vendor to read from, so processing runs in ONE transaction with the lock on the entry
// and the completion: the hosted form's map, the intake port (the modules), the unmapped answers, the entry marked done.
// The same rules as a Meta lead (lead-processing.ts): no Contact without a phone or an e-mail, nothing for an erased
// person, consent only from a mapped box, raw unmapped values only with a Contact.
// M16-04: a visit that came with the form is stored beside the answers (`visit`, never in `fields`) and passed to the
// intake with the channel `website`; it is deleted with the answers. From the third attempt of the work item the lead is
// made without it, so a fault while a visit is used cannot use up the lead's retries.
// Nothing here logs; the answers live in the inbox payload and in this run only.
import type { Clock } from '../clock/index.ts';
import type { TenantTx } from '../db/index.ts';
import type { Outcome, WorkRegistry } from '../work/index.ts';
import { HOSTED_FORM_ID, loadFormMap, recordUnmapped, withoutRestrictedValues } from './form-map-store.ts';
import { applyFormMap, type FormAnswer, type FormCheckbox } from './form-mapping.ts';
import { readFormAnswers } from './hosted-submission.ts';
import { placementOf, recordLeadOutcome } from './lead-outcome.ts';
import type { LeadIntakePort } from './port.ts';
import { moveClickAnswers, readVisitEnvelope, type StoredVisit, toLeadVisit } from './visit-envelope.ts';

export const HOSTED_EVENT_TYPE = 'form.submitted';
/** M15-L2 (PADR-106): a server-side `POST /v1/form-submissions`, told apart in the lead log; processing never reads the event type */
export const SERVER_FORM_EVENT_TYPE = 'form.submitted.server';
const SUBMISSION_ID = /^[A-Za-z0-9_-]{8,100}$/;
/** from this attempt of the processing item on, the lead is made without its visit */
export const VISIT_LAST_ATTEMPT = 2;

export interface HostedEntry {
  readonly submissionId: string;
  /** when the route stored it (the platform clock): the first-touch time and the consent time */
  readonly submittedAt: Date;
  readonly answers: readonly FormAnswer[];
  readonly checkboxes: readonly FormCheckbox[];
  /** M16-04: the visit, cleaned (visit-envelope.ts); stored beside the answers, never in them */
  readonly visit?: StoredVisit;
}

/** The inbox key of a submission: one entry per form and submission id (a resubmission stores nothing). */
export const hostedVendorEventId = (hostedFormId: string, submissionId: string): string =>
  `${hostedFormId}:${submissionId}`;

/** The payload a route stores: the body's own shape, so processing reads it with the same parser and caps. */
export function hostedPayload(e: HostedEntry): Record<string, unknown> {
  return {
    submission_id: e.submissionId,
    submitted_at: e.submittedAt.toISOString(),
    fields: Object.fromEntries(e.answers.map((a) => [a.key, [...a.values]])),
    consents: Object.fromEntries(e.checkboxes.map((c) => [c.key, c.checked])),
    ...(e.visit !== undefined ? { visit: e.visit } : {}),
  };
}

/** Keeps a submission's answers apart from the inbox (block 13e), in the transaction that stored the entry. */
export async function storeHostedAnswers(
  tx: TenantTx,
  inboxId: string,
  answers: Record<string, unknown>,
  /** the platform clock's time: the 30-day purge counts from it, so storage and retention use one clock */
  storedAt?: Date,
): Promise<void> {
  await tx.db
    .insertInto('inbound.hosted_submission')
    .values({
      inbox_id: inboxId,
      answers: JSON.stringify(answers),
      ...(storedAt ? { created_at: storedAt } : {}),
    })
    .execute();
}

/** The stored payload read back, or undefined when it is not ours (the entry goes to the dead letters). */
export function readHostedPayload(payload: unknown): HostedEntry | undefined {
  if (typeof payload !== 'object' || payload === null || Array.isArray(payload)) return undefined;
  const p = payload as Record<string, unknown>;
  if (typeof p.submission_id !== 'string' || !SUBMISSION_ID.test(p.submission_id)) return undefined;
  if (typeof p.submitted_at !== 'string') return undefined;
  const submittedAt = new Date(p.submitted_at);
  if (Number.isNaN(submittedAt.getTime())) return undefined;
  const read = readFormAnswers(p.fields, p.consents);
  if (!read) return undefined;
  // the visit is read again when it is used (toLeadVisit); a broken one is no visit, never an unreadable entry
  const visit = typeof p.visit === 'object' && p.visit !== null ? (p.visit as StoredVisit) : undefined;
  return { submissionId: p.submission_id, submittedAt, ...read, ...(visit ? { visit } : {}) };
}

/**
 * Runs one hosted-form entry inside the caller's locked transaction. Answers an outcome to stop with (dead letter),
 * or undefined: the caller marks the entry processed and completes the item in the same transaction.
 */
export async function processHostedEntry(
  tx: TenantTx,
  deps: {
    clock: Clock;
    registry: WorkRegistry;
    intake: LeadIntakePort;
    correlationId: string;
    /** the processing item's attempt (1 first); from the third the visit is left out */
    attempt?: number;
  },
  entry: { id: string; hostedFormId: string | null; payload: unknown },
): Promise<Outcome | undefined> {
  if (entry.hostedFormId === null) return { status: 'dead', errorCode: 'bad_form_entry' };
  const row = await tx.db
    .selectFrom('inbound.hosted_submission')
    .select(['answers'])
    .where('inbox_id', '=', entry.id)
    .executeTakeFirst();
  const read = readHostedPayload(row?.answers);
  if (!read) return { status: 'dead', errorCode: 'payload_unreadable' };
  const source = { hostedFormId: entry.hostedFormId };
  const map = await loadFormMap(tx, source, HOSTED_FORM_ID, null);
  // an answer named like a click id: one the map names keeps working as an answer and goes into the visit too; any other
  // is taken out of the answers (into the visit, or dropped), so no click id waits in the unmapped answers
  const named = (key: string) => Object.hasOwn(map.fields, key) && map.fields[key]?.kind !== 'ignore';
  const clicks = moveClickAnswers(read.answers, readVisitEnvelope(read.visit).visit, named);
  const intake = applyFormMap(clicks.answers, read.checkboxes, map);
  // from the third attempt without the visit (the moved click ids with it): a visit's fault never uses up the lead's retries
  const visit = (deps.attempt ?? 1) > VISIT_LAST_ATTEMPT ? undefined : toLeadVisit(clicks.visit);
  const result = await deps.intake.createLead({
    tx,
    registry: deps.registry,
    correlationId: deps.correlationId,
    intake,
    sourceCategory: 'website',
    channel: 'website',
    ...(visit ? { visit } : {}),
    attribution: { formId: null, adId: null, adsetId: null, campaignId: null, organic: false },
    leadRef: read.submissionId,
    consentSource: 'website_form',
    // never later than now (a stored time from a clock that ran ahead must not date the first touch in the future)
    submittedAt: new Date(Math.min(read.submittedAt.getTime(), deps.clock.now().getTime())),
  });
  // an accepted submission the intake cannot identify (a map changed since submit): kept for staff, never dropped; the
  // whole transaction rolls back, so the payload stays (isolation review M1) until the answers purge deletes it 30 days
  // after it was stored (hosted-purge.ts); a retry after that goes dead with `payload_unreadable`
  if (result.outcome === 'not_identified') return { status: 'dead', errorCode: 'lead_not_identified' };
  // the port says this of a Meta lead only
  if (result.outcome === 'already_here') throw new Error('unexpected_lead_outcome');
  // The answers now live in records an erasure reaches (the Contact, the Inquiry, the unmapped answers with their
  // Contact) or were refused for an erased person: the separate copy goes in the same transaction (review M3, H1).
  await tx.db.deleteFrom('inbound.hosted_submission').where('inbox_id', '=', entry.id).execute();
  // counted on the entry (ids and a code only, isolation review M3)
  // M15-L1: the lead it made, whether the customer was new and where each field went (names only), for the lead log
  await recordLeadOutcome(tx, entry.id, {
    outcome: result.outcome,
    ...(result.outcome === 'created'
      ? {
          inquiryId: result.inquiryId,
          contactNew: result.newContact,
          placement: placementOf(map, clicks.answers, read.checkboxes, [
            ...intake.unmapped,
            ...(result.unmapped ?? []),
          ]),
        }
      : {}),
  });
  // as for a Meta lead: raw values only with a Contact; an erased person's submission keeps nothing
  if (result.outcome !== 'erased')
    await recordUnmapped(tx, {
      source,
      formId: HOSTED_FORM_ID,
      inboxId: entry.id,
      contactId: result.outcome === 'created' ? result.contactId : null,
      unmapped:
        result.outcome === 'created'
          ? [
              // the mapper's entries are keyed by the question (checked against the map); the intake's own are
              // already safe (it lists a field it may not fill without the value)
              ...(await withoutRestrictedValues(tx, map, intake.unmapped)),
              ...(result.unmapped ?? []),
            ]
          : intake.unmapped.map((u) => ({ ...u, values: [] })),
    });
  return undefined;
}
