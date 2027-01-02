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
//   * M16-04: an optional `visit` (what the tracking script's getVisit() gave the website). The schema takes anything
//     there, so a wrong visit is never a 400: it is cleaned apart (visit-envelope.ts), left out and counted when broken or
//     too large. The body may be 16 KiB larger for it; without the visit it keeps today's 48 KiB.
//   * The answers are personal data: nothing here logs them; the audit row and the work item hold ids only.

import type { FastifyInstance, FastifyRequest } from 'fastify';
import { audit } from '../../platform/audit/index.ts';
import type { Clock } from '../../platform/clock/index.ts';
import type { Pipeline } from '../../platform/http/auth.ts';
import { ProblemError } from '../../platform/http/problems.ts';
import { formJsonParser } from '../../platform/inbound/form-json.ts';
import { acceptHostedSubmission } from '../../platform/inbound/hosted-accept.ts';
import { readFormAnswers } from '../../platform/inbound/hosted-submission.ts';
import { getHostedForm } from '../../platform/inbound/index.ts';
import {
  bytesWithoutVisit,
  readVisitEnvelope,
  VISIT_ALLOWANCE_BYTES,
  visitDropCounter,
} from '../../platform/inbound/visit-envelope.ts';
import type { MetricsRegistry } from '../../platform/log/index.ts';
import type { WorkRegistry } from '../../platform/work/index.ts';
import { FORMS_SUBMIT } from './permissions.ts';

const PATH = '/v1/form-submissions';
/**
 * The inbox payload may hold 64 KiB (a database check); the stored payload is the body's answers plus two short
 * fields, so the body is kept well under that.
 */
const ANSWERS_LIMIT = 48 * 1024;
/** the answers' cap plus the room for a visit (M16-04) */
const BODY_LIMIT = ANSWERS_LIMIT + VISIT_ALLOWANCE_BYTES;
/** anything: a visit is cleaned apart and never makes a 400 */
const ANYTHING = {} as const;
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
  /** M16-04: where a visit left out is counted (`tracking_visit_dropped_total`, a code only); absent: not counted */
  metrics?: MetricsRegistry;
}

const isRecord = (v: unknown): v is Record<string, unknown> =>
  typeof v === 'object' && v !== null && !Array.isArray(v);

interface Body {
  form_key: string;
  submission_id: string;
  fields: Record<string, unknown>;
  consents?: Record<string, unknown>;
  visit?: unknown;
}

export function registerFormSubmissionRoute(
  app: FastifyInstance,
  pipeline: Pipeline,
  deps: FormSubmissionDeps,
): void {
  const { clock, registry, metrics } = deps;
  const visitDropped = metrics ? visitDropCounter(metrics) : undefined;
  // M16-04: the form's own JSON parser (form-json.ts: a poisoned key inside `visit` is removed, never a 400), in its own scope
  const mount = (scope: FastifyInstance): void => {
    scope.post<{ Body: Body }>(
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
              visit: ANYTHING,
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
        // the visit's room is its own: the rest of the body answers as before (Fastify's 413, which is a 400, before any check)
        if (bytesWithoutVisit(req.body) > ANSWERS_LIMIT) throw new ProblemError('bad_request');
        // the visit is read here and taken out of the body BEFORE the Idempotency-Key's fingerprint: a deeply nested visit
        // cannot break the fingerprint (a 500 that loses the lead), and a retry with the same key whose visit differs a
        // little is the same request (the visit is an extra, never part of what the key protects)
        const visit = readVisitEnvelope(isRecord(req.body) ? req.body.visit : undefined);
        if (isRecord(req.body)) delete req.body.visit;
        const r = await pipeline.runWrite(req, async (p) => {
          if (p.principal.kind !== 'service_client') throw new ProblemError('forbidden');
          await p.access.require(FORMS_SUBMIT);
          if (req.validationError) throw invalid(req.validationError);
          const b = req.body;
          const read = readFormAnswers(b.fields, b.consents);
          if (!read) throw refuse('fields', 'invalid');
          const form = (await getHostedForm(p.tx, b.form_key)) ?? null;
          if (!form) throw new ProblemError('not_found');
          if (visit.dropped > 0) visitDropped?.(visit.outcome ?? 'item', visit.dropped);
          // the one acceptance path, shared with the public hosted-form route (hosted-accept.ts)
          const stored = await acceptHostedSubmission(
            p.tx,
            {
              clock,
              registry,
              correlationId: String(req.id),
              server: true,
              ...(visitDropped ? { onVisitDropped: visitDropped } : {}),
            },
            { hostedFormId: form.id, submissionId: b.submission_id, ...read, visit: visit.visit },
          );
          if (stored.kind === 'not_identified') throw refuse('fields', 'not_identified');
          await audit(p.tx, {
            actorType: 'service_client',
            actorId: p.principal.id,
            correlationId: String(req.id),
            action: 'integration.form_submission.received',
            entityType: 'hosted_form',
            entityId: form.id,
            data: { inbox_id: stored.inboxId, duplicate: stored.duplicate },
          });
          return { status: 202, body: { submission_id: b.submission_id, status: 'accepted' } };
        });
        if (r.replayed) reply.header('idempotent-replayed', 'true');
        return reply.code(r.status).header('cache-control', 'no-store').send(r.body);
      },
    );
  };
  void app.register(async (scope) => {
    scope.addContentTypeParser(
      'application/json',
      { parseAs: 'string', bodyLimit: BODY_LIMIT },
      formJsonParser,
    );
    mount(scope);
  });
}
