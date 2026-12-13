// The tenant's sign-in policy (M10-04b; PADR-091 Future Migration Path 1, PADR-071 Decisions 5/6): GET and PUT
// /v1/sign-in-policy, both behind `sign_in_policy.manage` (Tenant admin only), checked BEFORE the body, so a caller without
// it learns nothing from it. PUT is for a signed-in Membership only: a service client (never held by the sign-in gate)
// answers 403 even with the permission. The model is `src/platform/security/sign-in-policy.ts`; enforcement is the pipeline's
// sign-in second-factor gate (auth.ts), which these routes are NOT exempt from: a tightened tenant is loosened only by a
// session that satisfies its policy.
// A tenant with no row reads ['email_otp']. PUT replaces the whole list; a value outside ('email_otp','totp','passkey'),
// a duplicate, an empty list, a list mixing email_otp with a stronger method, or (until M10-04c) any list naming passkey
// is 400 `bad_request` with field codes and nothing is written. Every accepted PUT writes the row and exactly one audit row (codes only), also when the list is
// unchanged: the configuration history records every decision (PADR-071 D6). Row level security keeps each tenant to its
// own row.
import type { FastifyInstance } from 'fastify';
import { audit } from '../../audit/index.ts';
import type { Clock } from '../../clock/index.ts';
import {
  readRequiredMethods,
  SignInPolicyValidationError,
  validateRequiredMethods,
  writeRequiredMethods,
} from '../../security/index.ts';
import type { Pipeline } from '../auth.ts';
import { ProblemError } from '../problems.ts';

const MANAGE = 'sign_in_policy.manage';
const BASE = '/v1/sign-in-policy';

// `additionalProperties: false` would be silently stripped by Fastify's validator (removeAdditional); a schema that
// nothing matches refuses an unknown field with 400 instead
const NOTHING = { not: {} } as const;

const policySchema = {
  type: 'object',
  required: ['required_methods'],
  properties: { required_methods: { type: 'array', items: { type: 'string' } } },
} as const;

/** A body that failed the schema: 400 with the schema's own paths and keywords, never what was sent. */
function invalid(err: Error & { validation?: { instancePath: string; keyword: string }[] }): ProblemError {
  return new ProblemError('bad_request', {
    errors: (err.validation ?? []).map((v) => ({
      field: v.instancePath.replace(/^\//, '') || 'request',
      code: v.keyword,
    })),
  });
}

export function registerSignInPolicyRoutes(
  app: FastifyInstance,
  deps: { pipeline: Pipeline; clock: Clock },
): void {
  const { pipeline, clock } = deps;

  app.get(BASE, { schema: { response: { 200: policySchema } } }, async (req, reply) => {
    const body = await pipeline.run(req, async (p) => {
      await p.access.require(MANAGE);
      return { required_methods: await readRequiredMethods(p.tx.db) };
    });
    return reply.header('cache-control', 'no-store').send(body);
  });

  app.put<{ Body: { required_methods: unknown } }>(
    BASE,
    {
      // checked inside the pipeline, after the session, its CSRF token and the permission
      attachValidation: true,
      schema: {
        body: {
          type: 'object',
          required: ['required_methods'],
          additionalProperties: NOTHING,
          // no `type` on the list, so the validator cannot coerce a string into a one-item array; the module checks it
          properties: { required_methods: {} },
        },
        response: { 200: policySchema },
      },
    },
    async (req, reply) => {
      const r = await pipeline.runWrite(req, async (p) => {
        await p.access.require(MANAGE);
        // a service client is never held by the sign-in gate, so it must not be the one to loosen (or set) the policy
        // that holds the tenant's admins: only a signed-in Membership changes it
        if (p.principal.kind !== 'membership') throw new ProblemError('forbidden');
        if (req.validationError) throw invalid(req.validationError);
        let next: ReturnType<typeof validateRequiredMethods>;
        try {
          next = validateRequiredMethods(req.body.required_methods);
        } catch (e) {
          if (e instanceof SignInPolicyValidationError)
            throw new ProblemError('bad_request', { errors: e.errors });
          throw e;
        }
        const previous = await readRequiredMethods(p.tx.db);
        await writeRequiredMethods(p.tx.db, next, p.principal.id, clock);
        await audit(p.tx, {
          actorType: p.principal.kind,
          actorId: p.principal.id,
          action: 'sign_in_policy.changed',
          entityType: 'sign_in_policy',
          correlationId: String(req.id),
          // codes only
          data: { previous, selected: next },
        });
        return { status: 200, body: { required_methods: next } };
      });
      if (r.replayed) reply.header('idempotent-replayed', 'true');
      return reply.code(r.status).header('cache-control', 'no-store').send(r.body);
    },
  );
}
