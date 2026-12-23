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
  storeHostedAnswers,
} from './hosted-processing.ts';
import { scheduleHostedAnswersPurge } from './hosted-purge.ts';
import { storeInboxEntry } from './index.ts';
import { isIdentified, leadIdentity } from './lead-identity.ts';
import { enqueueInboxProcessing } from './process.ts';

export type HostedAcceptance =
  | { readonly kind: 'not_identified' }
  | { readonly kind: 'stored'; readonly inboxId: string; readonly duplicate: boolean };

export async function acceptHostedSubmission(
  tx: TenantTx,
  deps: { clock: Clock; registry: WorkRegistry; correlationId: string },
  s: {
    hostedFormId: string;
    submissionId: string;
    answers: readonly FormAnswer[];
    checkboxes: readonly FormCheckbox[];
  },
): Promise<HostedAcceptance> {
  const map = await loadFormMap(tx, { hostedFormId: s.hostedFormId }, HOSTED_FORM_ID, null);
  // an accepted submission is never dropped later for a phone or an e-mail the sender could have been told about now
  if (!isIdentified(await leadIdentity(tx, applyFormMap(s.answers, s.checkboxes, map))))
    return { kind: 'not_identified' };
  const stored = await storeInboxEntry(tx, {
    hostedFormId: s.hostedFormId,
    system: 'hosted_form',
    vendorEventId: hostedVendorEventId(s.hostedFormId, s.submissionId),
    eventType: HOSTED_EVENT_TYPE,
    // the inbox keeps the submission id only (it is never rewritten); the answers go in their own row
    payload: { submission_id: s.submissionId },
    source: 'hosted_form',
    receivedAt: deps.clock.now(),
  });
  if (!stored.duplicate) {
    await storeHostedAnswers(
      tx,
      stored.id,
      hostedPayload({
        submissionId: s.submissionId,
        submittedAt: deps.clock.now(),
        answers: s.answers,
        checkboxes: s.checkboxes,
      }),
      deps.clock.now(),
    );
    await enqueueInboxProcessing(tx, deps.registry, deps.clock, stored.id, deps.correlationId);
    await scheduleHostedAnswersPurge(tx, deps.registry, deps.clock, deps.correlationId);
  }
  return { kind: 'stored', inboxId: stored.id, duplicate: stored.duplicate };
}
