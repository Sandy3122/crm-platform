// Server-side website forms (M5-08; PADR-044, 045 `05c` 299, PADR-013): `POST /v1/form-submissions`. A clinic's
// website server (a service client of the tenant, never a browser) sends a form entry with the hosted form's key, its
// own submission id, the answers and the ticked boxes. The entry goes into the same inbox as every inbound lead and is
// processed by the same path with the hosted form's map (src/platform/inbound/hosted-processing.ts): source `website`,
// consent only from a mapped box.
//
// Rules:
//   * Only a service client holding `forms.submit` (403 for anyone else, a person's session included). The permission
//     is checked before the body (403 either way), then the body (400), then the form (404).
//   * The form is looked up by its key inside the token's tenant (RLS): another tenant's key, an unknown key and a
//     disabled form answer the same 404. The key travels in the body, never in the URL.
//   * Idempotency-Key is required (PADR-013): the same key and body replay the stored answer and store nothing; the
//     same key with another body is 422 `idempotency_key_reused`. Independently of the key, the inbox keeps one entry
//     per form and submission id (`<hosted_form_id>:<submission_id>`): a resubmission creates nothing and answers the
//     same 202.
//   * A submission that gives no phone and no e-mail under the form's map is refused (400 `not_identified`): it could
//     never become a Contact, and the website's server can say so to its user.
//   * The answers are personal data: nothing here logs them; the audit row and the work item hold ids only.

import type { FastifyInstance, FastifyRequest } from 'fastify';
import { audit } from '../../platform/audit/index.ts';
import type { Clock } from '../../platform/clock/index.ts';
import type { Pipeline } from '../../platform/http/auth.ts';
import { ProblemError } from '../../platform/http/problems.ts';
import { HOSTED_FORM_ID, loadFormMap } from '../../platform/inbound/form-map-store.ts';
import { applyFormMap } from '../../platform/inbound/form-mapping.ts';
import {
  HOSTED_EVENT_TYPE,
  hostedPayload,
  hostedVendorEventId,
  storeHostedAnswers,
} from '../../platform/inbound/hosted-processing.ts';
import { readFormAnswers } from '../../platform/inbound/hosted-submission.ts';
import { getHostedForm, storeInboxEntry } from '../../platform/inbound/index.ts';
import { isIdentified, leadIdentity } from '../../platform/inbound/lead-identity.ts';
import { enqueueInboxProcessing } from '../../platform/inbound/process.ts';
import type { WorkRegistry } from '../../platform/work/index.ts';
import { FORMS_SUBMIT } from './permissions.ts';

const PATH = '/v1/form-submissions';
/**
 * The inbox payload may hold 64 KiB (a database check); the stored payload is the body's answers plus two short
 * fields, so the body is kept well under that.
 */
const BODY_LIMIT = 48 * 1024;
const NOTHING = { not: {} } as const;

const refuse = (field: string, code: string): ProblemError =>
  new ProblemError('bad_request', { errors: [{ field, code }] });

function invalid(err: Error & { validation?: { instancePath: string; keyword: string }[] }): ProblemError {
  return new ProblemError('bad_request', {
    errors: (err.validation ?? []).map((v) => ({
      field: v.instancePath.replace(/^\//, '') || 'request',
      code: v.keyword,
    })),
  });
}

export interface FormSubmissionDeps {
  clock: Clock;
  /** the runtime's registry: `inbound.process_inbox` is registered there */
  registry: WorkRegistry;
}

interface Body {
  form_key: string;
  submission_id: string;
  fields: Record<string, unknown>;
  consents?: Record<string, unknown>;
}

export function registerFormSubmissionRoute(
  app: FastifyInstance,
  pipeline: Pipeline,
  deps: FormSubmissionDeps,
): void {
  const { clock, registry } = deps;
  app.post<{ Body: Body }>(
    PATH,
    {
      bodyLimit: BODY_LIMIT,
      attachValidation: true,
      schema: {
        body: {
          type: 'object',
          required: ['form_key', 'submission_id', 'fields'],
          additionalProperties: NOTHING,
          properties: {
            form_key: { type: 'string', minLength: 1, maxLength: 100 },
            // the consent record keeps it as evidence (64 characters at most there)
            submission_id: { type: 'string', pattern: '^[A-Za-z0-9_-]{8,64}$' },
            fields: { type: 'object' },
            consents: { type: 'object' },
          },
        },
        response: {
          202: {
            type: 'object',
            required: ['submission_id', 'status'],
            properties: { submission_id: { type: 'string' }, status: { type: 'string' } },
          },
        },
      },
    },
    async (req: FastifyRequest<{ Body: Body }>, reply) => {
      const r = await pipeline.runWrite(req, async (p) => {
        if (p.principal.kind !== 'service_client') throw new ProblemError('forbidden');
        await p.access.require(FORMS_SUBMIT);
        if (req.validationError) throw invalid(req.validationError);
        const b = req.body;
        const read = readFormAnswers(b.fields, b.consents);
        if (!read) throw refuse('fields', 'invalid');
        const form = (await getHostedForm(p.tx, b.form_key)) ?? null;
        if (!form) throw new ProblemError('not_found');
        const map = await loadFormMap(p.tx, { hostedFormId: form.id }, HOSTED_FORM_ID, null);
        // the exact rule processing applies (lead-identity.ts): an accepted submission is never dropped later for a
        // phone or an e-mail the sender could have been told about now
        if (!isIdentified(await leadIdentity(p.tx, applyFormMap(read.answers, read.checkboxes, map))))
          throw refuse('fields', 'not_identified');
        const stored = await storeInboxEntry(p.tx, {
          hostedFormId: form.id,
          system: 'hosted_form',
          vendorEventId: hostedVendorEventId(form.id, b.submission_id),
          eventType: HOSTED_EVENT_TYPE,
          // the inbox keeps the submission id only (it is never rewritten); the answers go in their own row
          payload: { submission_id: b.submission_id },
          source: 'hosted_form',
        });
        if (!stored.duplicate) {
          await storeHostedAnswers(
            p.tx,
            stored.id,
            hostedPayload({ submissionId: b.submission_id, submittedAt: clock.now(), ...read }),
          );
          await enqueueInboxProcessing(p.tx, registry, clock, stored.id, String(req.id));
        }
        await audit(p.tx, {
          actorType: 'service_client',
          actorId: p.principal.id,
          correlationId: String(req.id),
          action: 'integration.form_submission.received',
          entityType: 'hosted_form',
          entityId: form.id,
          data: { inbox_id: stored.id, duplicate: stored.duplicate },
        });
        return { status: 202, body: { submission_id: b.submission_id, status: 'accepted' } };
      });
      if (r.replayed) reply.header('idempotent-replayed', 'true');
      return reply.code(r.status).header('cache-control', 'no-store').send(r.body);
    },
  );
}
