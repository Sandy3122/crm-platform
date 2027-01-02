// The public hosted form (M5-07; PADR-045 `05c` 299, `05f` §7.1 item 17, CR-081):
//
//   POST    /v1/public/forms/:form_key/submissions   the embed snippet on a clinic's own page posts here
//   OPTIONS /v1/public/forms/:form_key/submissions   the browser's CORS preflight
//
// No token, no session, no pipeline: the key in the path and the page's Origin are the only credentials, and the
// tenant comes from the key's form (the router role's approved read, hosted-form-public.ts), never from the body.
//
// Order matters and is the point of this file (an onRequest hook does 0 to 3 before any body is read):
//   0 a per-source limit BEFORE the key is read (as the Gallabox receiver): a stranger's guesses cost no router read
//      once the source is over it; that 429 has no CORS headers (the origin is not checked yet);
//   1 the key: unknown, ambiguous (in two tenants) or disabled answers one 404, byte-identical, with no CORS headers;
//   2 the Origin must equal one of the form's allowed origins exactly; a bad or missing one answers the SAME 404;
//      only now are CORS headers set (the origin echoed, never `*`, with Vary: Origin), so the page's JavaScript can
//      also read a 429 or a 400;
//   3 the limits from the form's own settings (per form, and per source address by `req.ip`, IPv6 by /64): a limited
//      request answers 429 with Retry-After and stores nothing;
//   4 the body, under the route's own 64 KiB limit: the honeypot and the fill time come first, and a caught bot gets
//      exactly the accepted answer (counted per form and reason, ids only); a body outside the contract is 400;
//   5 in ONE transaction of the form's tenant, the acceptance path shared with POST /v1/form-submissions
//      (hosted-accept.ts), after the form's status is read again by id there (a form disabled, or a clinic whose move
//      began, since the router read answers the unknown key's 404): not identified is 400, a resubmission or a concurrent double post stores
//      nothing new.
// M16-04: the body may carry a `visit` (the tracking script's record). It is read apart and is an extra: the route allows
// 16 KiB more for it while the rest of the body keeps today's 64 KiB, and a visit that is broken or too large is left out
// and counted (`tracking_visit_dropped_total`), never a 400 and never a lost lead.
// The route owns its rate limiter (composition root): a flood of rotating sources here cannot evict the sign-in or
// pipeline buckets of the server's limiter.
// Nothing from the body, the key, the origin or the address is ever logged, counted or audited.
import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import type { Clock } from '../../platform/clock/index.ts';
import type { Database } from '../../platform/db/index.ts';
import { ProblemError } from '../../platform/http/problems.ts';
import { type RateLimiter, sourceKey } from '../../platform/http/rate-limit.ts';
import { formJsonParser } from '../../platform/inbound/form-json.ts';
import { acceptHostedSubmission } from '../../platform/inbound/hosted-accept.ts';
import {
  openHostedFormByKey,
  type PublicHostedForm,
  takesFormEntries,
} from '../../platform/inbound/hosted-form-public.ts';
import { readHostedSubmission } from '../../platform/inbound/hosted-submission.ts';
import type { IntakeCounter } from '../../platform/inbound/intake-count.ts';
import { INBOUND_PROCESS_KIND } from '../../platform/inbound/process.ts';
import {
  bytesWithoutVisit,
  VISIT_ALLOWANCE_BYTES,
  visitDropCounter,
} from '../../platform/inbound/visit-envelope.ts';
import type { BoundLogger, MetricsRegistry } from '../../platform/log/index.ts';
import type { WorkRegistry } from '../../platform/work/index.ts';

export const PUBLIC_FORM_PATH = '/v1/public/forms/:form_key/submissions';
/** Today's cap of the body without its visit; the stored answers stay under the inbox's 64 KiB check. */
const ANSWERS_LIMIT = 64 * 1024;
/** The route's own cap (not Fastify's 1 MiB default): the answers' cap plus the room for a visit (M16-04). */
const BODY_LIMIT = ANSWERS_LIMIT + VISIT_ALLOWANCE_BYTES;
const MAX_KEY_LENGTH = 100;
const PREFLIGHT_MAX_AGE_SECONDS = '600';
/** The one answer of an accepted and of a dropped submission: it names nothing. */
const ACCEPTED = { status: 'accepted' } as const;

export interface PublicFormDeps {
  db: Database;
  log: BoundLogger;
  clock: Clock;
  /** the runtime's registry: `inbound.process_inbox` is registered there */
  registry: WorkRegistry;
  /** this route's own rate limiter (the pre-lookup source limit and the forms' limits) */
  limiter: RateLimiter;
  metrics: MetricsRegistry;
  /** M15-L2: the lead log's counts of dropped and refused submissions (absent: none are counted) */
  intake?: IntakeCounter | undefined;
}

const resolved = new WeakMap<FastifyRequest, PublicHostedForm>();

export function registerPublicFormRoutes(app: FastifyInstance, deps: PublicFormDeps): void {
  const { db, log, clock, registry, limiter, metrics } = deps;
  registry.get(INBOUND_PROCESS_KIND);
  // a broken page (or a bot wave) is seen, not silent: drops per form and fixed reason
  const drops = metrics.counter('hosted_form_drops_total', ['form_id', 'outcome']);
  // M16-04: a visit left out (broken, too large, no room) is counted by a code, shared with POST /v1/form-submissions
  const visitDropped = visitDropCounter(metrics);

  /** Steps 1 and 2: the form and the Origin, or the one 404 an unknown key gets. */
  const admit = async (req: FastifyRequest, reply: FastifyReply): Promise<PublicHostedForm> => {
    // before any database work: one bucket per source (IPv6 by /64) for every key, known or not
    limiter.preAuth(sourceKey(req.ip), 'hosted_form');
    const key = (req.params as { form_key?: unknown } | undefined)?.form_key;
    const origin = req.headers.origin;
    const form =
      typeof key === 'string' && key.length <= MAX_KEY_LENGTH
        ? await openHostedFormByKey(db, key)
        : undefined;
    if (form?.status !== 'active' || typeof origin !== 'string' || !form.allowedOrigins.includes(origin))
      throw new ProblemError('not_found');
    reply.header('access-control-allow-origin', origin);
    reply.header('vary', 'Origin');
    return form;
  };

  // M16-04: the form's own JSON parser (form-json.ts: a poisoned key inside `visit` is removed, never a 400), in its own scope
  const mount = (scope: FastifyInstance): void => {
    scope.options(PUBLIC_FORM_PATH, async (req, reply) => {
      await admit(req, reply);
      return reply
        .code(204)
        .header('access-control-allow-methods', 'POST')
        .header('access-control-allow-headers', 'content-type')
        .header('access-control-max-age', PREFLIGHT_MAX_AGE_SECONDS)
        .header('cache-control', 'no-store')
        .send();
    });

    scope.post(
      PUBLIC_FORM_PATH,
      {
        bodyLimit: BODY_LIMIT,
        // before the body is read: a stranger's request never gets as far as the parser
        onRequest: async (req, reply) => {
          const form = await admit(req, reply);
          try {
            limiter.hostedForm(form.formId, form.ratePerMinute, req.ip, form.ratePerSource);
          } catch (e) {
            if (e instanceof ProblemError) {
              deps.intake?.add(form.tenantId, 'hosted_form', form.formId, 'rate_limited');
              log.warn('inbound.hosted_form_rate_limited', {
                ref_type: 'hosted_form',
                ref_id: form.formId,
                status_code: 429,
              });
            }
            throw e;
          }
          resolved.set(req, form);
        },
      },
      async (req, reply) => {
        const form = resolved.get(req);
        if (!form) throw new ProblemError('not_found'); // cannot happen: the hook sets it or throws
        reply.header('cache-control', 'no-store');
        // the visit's room is its own: the rest of the body answers as it did before a visit existed (Fastify's 413 is a 400)
        if (bytesWithoutVisit(req.body) > ANSWERS_LIMIT) throw new ProblemError('bad_request');
        const read = readHostedSubmission(req.body);
        if (read.kind === 'invalid') throw new ProblemError('bad_request');
        if (read.kind === 'drop') {
          drops.inc({ form_id: form.formId, outcome: read.reason });
          deps.intake?.add(form.tenantId, 'hosted_form', form.formId, read.reason);
          return reply.code(202).send(ACCEPTED);
        }
        visitDropped(read.visitRead.outcome ?? 'item', read.visitRead.dropped);
        const stored = await db.withTenant(form.tenantId, async (tx) => {
          // the router read is outside this transaction: a clinic whose move began since then (M12-05), or a form disabled
          // since then, accepts nothing
          if (!(await takesFormEntries(tx))) return { kind: 'gone' } as const;
          const now = await tx.db
            .selectFrom('inbound.hosted_form')
            .select('status')
            .where('id', '=', form.formId)
            .executeTakeFirst();
          if (now?.status !== 'active') return { kind: 'gone' } as const;
          return acceptHostedSubmission(
            tx,
            {
              clock,
              registry,
              correlationId: String(req.id),
              onVisitDropped: visitDropped,
            },
            {
              hostedFormId: form.formId,
              submissionId: read.submissionId,
              answers: read.answers,
              checkboxes: read.checkboxes,
              visit: read.visit,
            },
          );
        });
        if (stored.kind === 'gone') {
          // the same answer as an unknown key: no CORS headers
          reply.removeHeader('access-control-allow-origin');
          reply.removeHeader('vary');
          throw new ProblemError('not_found');
        }
        if (stored.kind === 'not_identified') {
          deps.intake?.add(form.tenantId, 'hosted_form', form.formId, 'not_identified');
          throw new ProblemError('bad_request', { errors: [{ field: 'fields', code: 'not_identified' }] });
        }
        return reply.code(202).send(ACCEPTED);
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
