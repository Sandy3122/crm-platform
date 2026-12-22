// Self-serve signup (M11-15; PADR-021, 060, 071). Public routes, no session: the options (countries and the hosting
// country), the code request and the code check that provisions the clinic and signs its admin in. Login-CSRF guarded
// like the sign-in routes (JSON bodies only). Personal data travels in bodies only, never in a URL or a log line.
// Answers: start is 202 {} whether the address is known or not; every refusal at verify is the same 401.
import type { FastifyInstance } from 'fastify';
import type { Clock } from '../../clock/index.ts';
import type { Database } from '../../db/index.ts';
import { InvalidEmail } from '../../identity/index.ts';
import { InvalidClinicName, type SignupService } from '../../identity/signup.ts';
import type { Pipeline } from '../auth.ts';
import { ProblemError } from '../problems.ts';
import { type RateLimiter, sourceKey } from '../rate-limit.ts';
import { requireJson, startSession } from './auth.ts';

const email = { type: 'string', minLength: 3, maxLength: 254 } as const;
const clinicName = { type: 'string', minLength: 1, maxLength: 120 } as const;
const country = { type: 'string', pattern: '^[A-Z]{2}$' } as const;

const notOffered = () =>
  new ProblemError('bad_request', { errors: [{ field: 'country', code: 'not_offered' }] });
const badClinicName = () =>
  new ProblemError('bad_request', { errors: [{ field: 'clinic_name', code: 'format' }] });

export function registerSignupRoutes(
  app: FastifyInstance,
  deps: { db: Database; clock: Clock; pipeline: Pipeline; signup: SignupService; limiter: RateLimiter },
): void {
  const { signup, limiter } = deps;

  app.get('/v1/signup/options', async (req, reply) => {
    limiter.preAuth(req.ip, 'signup'); // the public routes share one bucket per client address, before any work
    const o = signup.options();
    return reply
      .code(200)
      .header('cache-control', 'no-store')
      .send({ countries: o.countries, hosting_country: o.hostingCountry });
  });

  app.post<{ Body: { email: string; clinic_name: string; country: string } }>(
    '/v1/signup/start',
    {
      preValidation: requireJson,
      schema: {
        body: {
          type: 'object',
          required: ['email', 'clinic_name', 'country'],
          additionalProperties: false,
          properties: { email, clinic_name: clinicName, country },
        },
      },
    },
    async (req, reply) => {
      reply.header('cache-control', 'no-store');
      limiter.preAuth(req.ip, 'signup');
      let r: Awaited<ReturnType<SignupService['start']>>;
      try {
        r = await signup.start({
          email: req.body.email,
          clinicName: req.body.clinic_name,
          country: req.body.country,
          source: sourceKey(req.ip),
        });
      } catch (e) {
        if (e instanceof InvalidEmail)
          throw new ProblemError('bad_request', { errors: [{ field: 'email', code: 'format' }] });
        if (e instanceof InvalidClinicName) throw badClinicName();
        throw e;
      }
      if (r.status === 'not_offered') throw notOffered();
      if (r.status === 'rate_limited') throw new ProblemError('rate_limited', undefined, r.retryAfterSeconds);
      return reply.code(202).send({});
    },
  );

  app.post<{ Body: { email: string; code: string; clinic_name: string; country: string } }>(
    '/v1/signup/verify',
    {
      preValidation: requireJson,
      schema: {
        body: {
          type: 'object',
          required: ['email', 'code', 'clinic_name', 'country'],
          additionalProperties: false,
          properties: {
            email,
            code: { type: 'string', pattern: '^[0-9]{6}$' },
            clinic_name: clinicName,
            country,
          },
        },
      },
    },
    async (req, reply) => {
      reply.header('cache-control', 'no-store');
      limiter.preAuth(req.ip, 'signup');
      let r: Awaited<ReturnType<SignupService['verify']>>;
      try {
        r = await signup.verify({
          email: req.body.email,
          code: req.body.code,
          clinicName: req.body.clinic_name,
          country: req.body.country,
          source: sourceKey(req.ip),
          correlationId: req.id,
        });
      } catch (e) {
        if (e instanceof InvalidClinicName) throw badClinicName();
        throw e;
      }
      if (r.status === 'not_offered') throw notOffered();
      if (r.status === 'rate_limited') throw new ProblemError('rate_limited', undefined, r.retryAfterSeconds);
      if (r.status === 'refused') throw new ProblemError('unauthenticated');
      return startSession(reply, deps, {
        tenantId: r.tenantId,
        identityId: r.identityId,
        correlationId: req.id,
      });
    },
  );
}
