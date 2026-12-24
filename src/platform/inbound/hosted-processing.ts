// A website form entry in the inbox becomes a Contact and an Inquiry (PADR-045 `05c` 299, PADR-037; M5-07, M5-08).
//
// The route (the hosted form route of M5-07 or the server-side `POST /v1/form-submissions` of M5-08) stores the
// answers as the entry's payload, keyed `<hosted_form_id>:<submission_id>`, and enqueues `inbound.process_inbox` in the
// same transaction. There is no vendor to read from, so processing runs in ONE transaction with the lock on the entry
// and the completion: the hosted form's map, the intake port (the modules), the unmapped answers, the entry marked done.
// The same rules as a Meta lead (lead-processing.ts): no Contact without a phone or an e-mail, nothing for an erased
// person, consent only from a mapped box, raw unmapped values only with a Contact.
// Nothing here logs; the answers live in the inbox payload and in this run only.
import type { Clock } from '../clock/index.ts';
import type { TenantTx } from '../db/index.ts';
import type { Outcome, WorkRegistry } from '../work/index.ts';
import { HOSTED_FORM_ID, loadFormMap, recordUnmapped, withoutRestrictedValues } from './form-map-store.ts';
import { applyFormMap, type FormAnswer, type FormCheckbox } from './form-mapping.ts';
import { readFormAnswers } from './hosted-submission.ts';
import type { LeadIntakePort } from './port.ts';

export const HOSTED_EVENT_TYPE = 'form.submitted';
const SUBMISSION_ID = /^[A-Za-z0-9_-]{8,100}$/;

export interface HostedEntry {
  readonly submissionId: string;
  /** when the route stored it (the platform clock): the first-touch time and the consent time */
  readonly submittedAt: Date;
  readonly answers: readonly FormAnswer[];
  readonly checkboxes: readonly FormCheckbox[];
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
  return { submissionId: p.submission_id, submittedAt, ...read };
}

/**
 * Runs one hosted-form entry inside the caller's locked transaction. Answers an outcome to stop with (dead letter),
 * or undefined: the caller marks the entry processed and completes the item in the same transaction.
 */
export async function processHostedEntry(
  tx: TenantTx,
  deps: { clock: Clock; registry: WorkRegistry; intake: LeadIntakePort; correlationId: string },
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
  const intake = applyFormMap(read.answers, read.checkboxes, map);
  const result = await deps.intake.createLead({
    tx,
    registry: deps.registry,
    correlationId: deps.correlationId,
    intake,
    sourceCategory: 'website',
    channel: 'website',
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
  await tx.db
    .updateTable('inbound.inbox')
    .set({ lead_outcome: result.outcome })
    .where('id', '=', entry.id)
    .execute();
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
