// Accepting one website form submission (M5-07 public hosted form, M5-08 `POST /v1/form-submissions`): the ONE path
// both routes use, inside the caller's tenant transaction (PADR-045 `05c` 299, PADR-005).
//
//   1 the form's map must identify a person (a phone or an e-mail, the exact rule processing applies): otherwise the
//     route answers 400 `not_identified` and nothing is stored;
//   2 the inbox keeps one entry per form and submission id (`<hosted_form_id>:<submission_id>`, holding the submission
//     id only); a resubmission or a concurrent double post finds the entry and stores nothing new;
//   3 a new entry keeps its answers apart (`inbound.hosted_submission`) and queues `inbound.process_inbox` in the same
//     transaction, and arms the tenant's answers purge (hosted-purge.ts: answers that never became a Contact are
//     deleted 30 days after they were stored).
// M16-04: a visit is an extra. Answers named like a click id are stored as they came and taken into the visit at
// processing, with the map of that moment (hosted-processing.ts); the visit is stored beside the answers only when both fit the database's limit, else it is left out and counted. Nothing
// of a visit changes whether a form is accepted.
// The answers are personal data: nothing here logs.
import type { Clock } from '../clock/index.ts';
import type { TenantTx } from '../db/index.ts';
import type { WorkRegistry } from '../work/index.ts';
import { HOSTED_FORM_ID, loadFormMap } from './form-map-store.ts';
import { applyFormMap, type FormAnswer, type FormCheckbox } from './form-mapping.ts';
import {
  HOSTED_EVENT_TYPE,
  hostedPayload,
  hostedVendorEventId,
  SERVER_FORM_EVENT_TYPE,
  storeHostedAnswers,
} from './hosted-processing.ts';
import { scheduleHostedAnswersPurge } from './hosted-purge.ts';
import { storeInboxEntry } from './index.ts';
import { isIdentified, leadIdentity } from './lead-identity.ts';
import { enqueueInboxProcessing } from './process.ts';
import { jsonBytes, type StoredVisit, type VisitDropOutcome } from './visit-envelope.ts';

/** The database's limit on a stored answers row (000039: pg_column_size(answers) <= 65536). */
const ANSWERS_ROW_MAX = 65_536;
/** answers and visit together as JSON at most this: `jsonb` takes somewhat more room than the text, so a margin is kept */
export const ANSWERS_WITH_VISIT_MAX_BYTES = ANSWERS_ROW_MAX - 8 * 1024;

export type HostedAcceptance =
  | { readonly kind: 'not_identified' }
  | { readonly kind: 'stored'; readonly inboxId: string; readonly duplicate: boolean };

export async function acceptHostedSubmission(
  tx: TenantTx,
  deps: {
    clock: Clock;
    registry: WorkRegistry;
    correlationId: string;
    /** M16-04: told when a visit or part of it was left out (a code and a count, never a value) */
    onVisitDropped?: (outcome: VisitDropOutcome, count: number) => void;
    /** M15-L2: sent by a server (`POST /v1/form-submissions`), not a browser: its own event type, for the lead log */
    server?: boolean;
  },
  input: {
    hostedFormId: string;
    submissionId: string;
    answers: readonly FormAnswer[];
    checkboxes: readonly FormCheckbox[];
    /** M16-04: the visit that came with the form, already cleaned (readVisitEnvelope) */
    visit?: StoredVisit | undefined;
  },
): Promise<HostedAcceptance> {
  const dropped = (outcome: VisitDropOutcome, count: number) => {
    if (count > 0) deps.onVisitDropped?.(outcome, count);
  };
  const s = input;
  const map = await loadFormMap(tx, { hostedFormId: s.hostedFormId }, HOSTED_FORM_ID, null);
  // an accepted submission is never dropped later for a phone or an e-mail the sender could have been told about now
  if (!isIdentified(await leadIdentity(tx, applyFormMap(s.answers, s.checkboxes, map))))
    return { kind: 'not_identified' };
  const stored = await storeInboxEntry(tx, {
    hostedFormId: s.hostedFormId,
    system: 'hosted_form',
    vendorEventId: hostedVendorEventId(s.hostedFormId, s.submissionId),
    eventType: deps.server === true ? SERVER_FORM_EVENT_TYPE : HOSTED_EVENT_TYPE,
    // the inbox keeps the submission id only (it is never rewritten); the answers go in their own row
    payload: { submission_id: s.submissionId },
    source: 'hosted_form',
    receivedAt: deps.clock.now(),
  });
  if (!stored.duplicate) {
    const entry = {
      submissionId: s.submissionId,
      submittedAt: deps.clock.now(),
      answers: s.answers,
      checkboxes: s.checkboxes,
    };
    let payload = hostedPayload(s.visit ? { ...entry, visit: s.visit } : entry);
    // the answers keep the room they have today: a visit that would not fit beside them is left out
    if (s.visit && jsonBytes(payload) > ANSWERS_WITH_VISIT_MAX_BYTES) {
      payload = hostedPayload(entry);
      dropped('no_room', 1);
    }
    await storeHostedAnswers(tx, stored.id, payload, deps.clock.now());
    await enqueueInboxProcessing(tx, deps.registry, deps.clock, stored.id, deps.correlationId);
    await scheduleHostedAnswersPurge(tx, deps.registry, deps.clock, deps.correlationId);
  }
  return { kind: 'stored', inboxId: stored.id, duplicate: stored.duplicate };
}
