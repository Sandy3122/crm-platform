// Locations: read and list (the first resources; enough for the A1 API proof), and add one (M11-16, over the capped
// `createLocation` of M11-03). The tenant's row level security does the isolation: another tenant's id selects nothing,
// which answers exactly like an unknown id.
import { createHash } from 'node:crypto';
import type { FastifyInstance, FastifyRequest } from 'fastify';
import { audit } from '../../audit/index.ts';
import { type Clock, systemClock } from '../../clock/index.ts';
import type { Tx } from '../../db/index.ts';
import { isUuid } from '../../ids.ts';
import { findPack, isTimeZone, type LocaleSettings, packCountries } from '../../locale/index.ts';
import { createLocation } from '../../tenancy/locations.ts';
import type { Pipeline } from '../auth.ts';
import { PROBLEM_CONTENT_TYPE, ProblemError, problemBody } from '../problems.ts';

const DEFAULT_LIMIT = 50;

const locationSchema = {
  type: 'object',
  required: [
    'id',
    'name',
    'country_code',
    'time_zone',
    'phone_country',
    'format_locale',
    'currency',
    'age_of_majority',
    'created_at',
  ],
  properties: {
    id: { type: 'string' },
    name: { type: 'string' },
    country_code: { type: 'string' },
    time_zone: { type: 'string' },
    phone_country: { type: 'string' },
    format_locale: { type: ['string', 'null'] },
    currency: { type: ['string', 'null'] },
    age_of_majority: { type: ['integer', 'null'] },
    created_at: { type: 'string' },
  },
} as const;

interface LocationRow {
  id: string;
  name: string;
  country_code: string;
  time_zone: string;
  phone_country: string;
  settings: Partial<LocaleSettings> | null;
  created_at: Date;
}

/**
 * The Location's own locale values (M1-19): the format language, the currency and the age of majority, from its
 * locale settings (the pack's values, or what the tenant changed them to). A Location with no settings row gets its
 * country pack's values, the same fallback the guardian rules use, so the flag on a Contact and these numbers never
 * disagree. Null only when there is neither (a country with no pack).
 */
const present = ({ settings, ...r }: LocationRow) => {
  const values = settings ?? findPack(r.country_code)?.defaults ?? null;
  return {
    ...r,
    format_locale: values?.formatLocale ?? null,
    currency: values?.currency ?? null,
    age_of_majority: values?.ageOfMajority ?? null,
    created_at: new Date(r.created_at).toISOString(),
  };
};

/** The Location columns plus the settings JSON of its locale row (a Location without one has null settings). */
const locationSelect = (tx: Tx) =>
  tx
    .selectFrom('platform.location as loc')
    .leftJoin('platform.location_locale as ll', (j) =>
      j.onRef('ll.location_id', '=', 'loc.id').onRef('ll.tenant_id', '=', 'loc.tenant_id'),
    )
    .select([
      'loc.id',
      'loc.name',
      'loc.country_code',
      'loc.time_zone',
      'loc.phone_country',
      'loc.created_at',
      'll.settings',
    ]);

function decodeCursor(cursor: string): string {
  const id = Buffer.from(cursor, 'base64url').toString('utf8');
  if (!isUuid(id)) throw new ProblemError('bad_request', { errors: [{ field: 'cursor', code: 'invalid' }] });
  return id;
}

// `additionalProperties: false` would be silently stripped by Fastify's validator (removeAdditional); a schema that
// nothing matches refuses an unknown field with 400 instead
const NOTHING = { not: {} } as const;

/** A body that failed the schema: 400 with the schema's own paths and keywords, never what was sent. */
function invalid(err: Error & { validation?: { instancePath: string; keyword: string }[] }): ProblemError {
  return new ProblemError('bad_request', {
    errors: (err.validation ?? []).map((v) => ({
      field: v.instancePath.replace(/^\//, '') || 'request',
      code: v.keyword,
    })),
  });
}

/**
 * The ETag of a Location (M15-DEL1): a hash of the fields a PATCH may change and the ones it is checked against. The table
 * has no version column, and the representation is exactly these values, so a hash is a faithful strong ETag.
 */
const locationEtag = (r: Pick<LocationRow, 'id' | 'name' | 'country_code' | 'time_zone' | 'phone_country'>) =>
  `"${createHash('sha256')
    .update([r.id, r.name, r.country_code, r.time_zone, r.phone_country].join('\u0000'))
    .digest('base64url')
    .slice(0, 22)}"`;

function ifMatch(req: FastifyRequest): string {
  const raw = req.headers['if-match'];
  if (!raw) throw new ProblemError('precondition_required');
  return String(raw).replace(/^W\//, '');
}

/** The Location changed since the caller read it: 412 with the current ETag (thrown, so nothing is stored or written). */
class StaleLocation extends Error {
  readonly etag: string;
  constructor(etag: string) {
    super('stale');
    this.etag = etag;
  }
}

interface LocationPatchBody {
  name?: string;
  time_zone?: string;
}

interface LocationCreateBody {
  name: string;
  country_code: string;
  time_zone: string;
}

export function registerLocationRoutes(
  app: FastifyInstance,
  pipeline: Pipeline,
  clock: Clock = systemClock,
): void {
  app.get<{ Querystring: { limit?: number; cursor?: string } }>(
    '/v1/locations',
    {
      schema: {
        querystring: {
          type: 'object',
          additionalProperties: false,
          properties: {
            limit: { type: 'integer', minimum: 1, maximum: 200, default: DEFAULT_LIMIT },
            cursor: { type: 'string', minLength: 1, maxLength: 200 },
          },
        },
        response: {
          200: {
            type: 'object',
            required: ['data', 'next_cursor'],
            properties: {
              data: { type: 'array', items: locationSchema },
              next_cursor: { type: ['string', 'null'] },
            },
          },
        },
      },
    },
    async (req) => {
      const limit = req.query.limit ?? DEFAULT_LIMIT;
      return pipeline.run(req, async ({ tx, access }) => {
        const visible = (await access.grants()).locations('locations.view');
        if (visible === 'none') throw new ProblemError('forbidden');
        // decoded after authentication, so only a signed-in caller can tell a bad cursor from a good one
        const after = req.query.cursor === undefined ? undefined : decodeCursor(req.query.cursor);
        let q = locationSelect(tx.db)
          .orderBy('loc.id')
          .limit(limit + 1);
        if (after) q = q.where('loc.id', '>', after);
        if (visible !== 'all') q = q.where('loc.id', 'in', visible.locationIds);
        const rows = (await q.execute()) as LocationRow[];
        const page = rows.slice(0, limit);
        const last = page.at(-1);
        return {
          data: page.map(present),
          next_cursor: rows.length > limit && last ? Buffer.from(last.id).toString('base64url') : null,
        };
      });
    },
  );

  app.get<{ Params: { id: string } }>(
    '/v1/locations/:id',
    { schema: { response: { 200: locationSchema } } },
    async (req, reply) => {
      const row = await pipeline.run(req, async ({ tx, access }) => {
        const grants = await access.grants();
        if (!grants.hasAny('locations.view')) throw new ProblemError('forbidden');
        // A malformed id is just another unknown id: same 404, nothing to tell them apart.
        if (!isUuid(req.params.id)) throw new ProblemError('not_found');
        const found = (await locationSelect(tx.db).where('loc.id', '=', req.params.id).executeTakeFirst()) as
          | LocationRow
          | undefined;
        // a Location outside the caller's scope answers like an unknown one
        if (!found || !grants.has('locations.view', found.id)) throw new ProblemError('not_found');
        return found;
      });
      // M15-DEL1: the ETag a PATCH sends back in If-Match
      return reply.header('etag', locationEtag(row)).send(present(row));
    },
  );

  // Change a Location's name or time zone (M15-DEL1; PADR-107). Tenant-wide `locations.manage`, as adding one. JSON Merge
  // Patch with a required If-Match (428 without, 412 when stale). The country stays (its phone country and locale settings
  // came from it). A name another Location of the business has answers 400 errors[] name `taken`. The audit row names the
  // fields that changed, never their values.
  app.patch<{ Params: { id: string }; Body: LocationPatchBody }>(
    '/v1/locations/:id',
    {
      attachValidation: true,
      schema: {
        body: {
          type: 'object',
          additionalProperties: NOTHING,
          minProperties: 1,
          properties: {
            name: { type: 'string', minLength: 1, maxLength: 200 },
            time_zone: { type: 'string', minLength: 1, maxLength: 64 },
          },
        },
        response: { 200: locationSchema },
      },
    },
    async (req, reply) => {
      let r: Awaited<ReturnType<typeof pipeline.runWrite<Record<string, unknown>>>>;
      try {
        r = await pipeline.runWrite(req, async (p) => {
          await p.access.require('locations.manage');
          if (req.validationError) throw invalid(req.validationError);
          const id = req.params.id;
          if (!isUuid(id)) throw new ProblemError('not_found');
          const expected = ifMatch(req);
          const cur = await p.tx.db
            .selectFrom('platform.location')
            .select(['id', 'name', 'country_code', 'time_zone', 'phone_country'])
            .where('id', '=', id)
            .forUpdate()
            .executeTakeFirst();
          if (!cur) throw new ProblemError('not_found');
          const etag = locationEtag(cur);
          if (etag !== expected) throw new StaleLocation(etag);
          const changes: { name?: string; time_zone?: string } = {};
          if (req.body.name !== undefined) {
            const name = req.body.name.trim();
            if (name === '')
              throw new ProblemError('bad_request', { errors: [{ field: 'name', code: 'minLength' }] });
            if (name !== cur.name) {
              const taken = await p.tx.db
                .selectFrom('platform.location')
                .select('id')
                .where('name', '=', name)
                .where('id', '!=', id)
                .executeTakeFirst();
              if (taken)
                throw new ProblemError('bad_request', { errors: [{ field: 'name', code: 'taken' }] });
              changes.name = name;
            }
          }
          if (req.body.time_zone !== undefined && req.body.time_zone !== cur.time_zone) {
            if (!isTimeZone(req.body.time_zone))
              throw new ProblemError('bad_request', { errors: [{ field: 'time_zone', code: 'invalid' }] });
            changes.time_zone = req.body.time_zone;
          }
          if (Object.keys(changes).length > 0) {
            await p.tx.db.updateTable('platform.location').set(changes).where('id', '=', id).execute();
            await audit(p.tx, {
              actorType: p.principal.kind,
              actorId: p.principal.id,
              action: 'location.updated',
              entityType: 'location',
              entityId: id,
              correlationId: String(req.id),
              data: { fields: Object.keys(changes) },
            });
          }
          const row = (await locationSelect(p.tx.db)
            .where('loc.id', '=', id)
            .executeTakeFirstOrThrow()) as LocationRow;
          return { status: 200, body: { ...present(row), etag: locationEtag(row) } };
        });
      } catch (e) {
        if (!(e instanceof StaleLocation)) throw e;
        return reply
          .code(412)
          .header('cache-control', 'no-store')
          .header('etag', e.etag)
          .type(PROBLEM_CONTENT_TYPE)
          .send(problemBody('precondition_failed'));
      }
      if (r.replayed) reply.header('idempotent-replayed', 'true');
      const { etag, ...answer } = r.body as { etag: string } & Record<string, unknown>;
      return reply.code(200).header('cache-control', 'no-store').header('etag', etag).send(answer);
    },
  );
  // Add a Location (M11-16). Tenant-wide `locations.manage` only: a manager of one Location cannot add others. The
  // plan's cap is checked inside createLocation (403 plan_limit_reached, nothing created); suspension and maintenance
  // are refused by the pipeline before this runs. The audit row carries ids and the country code, never the name.
  app.post<{ Body: LocationCreateBody }>(
    '/v1/locations',
    {
      // the body is checked inside the pipeline, after the session, its CSRF token and the permission
      attachValidation: true,
      schema: {
        body: {
          type: 'object',
          required: ['name', 'country_code', 'time_zone'],
          additionalProperties: NOTHING,
          properties: {
            name: { type: 'string', minLength: 1, maxLength: 200 },
            country_code: { type: 'string', minLength: 2, maxLength: 2 },
            time_zone: { type: 'string', minLength: 1, maxLength: 64 },
          },
        },
        response: { 201: locationSchema },
      },
    },
    async (req, reply) => {
      const r = await pipeline.runWrite(req, async (p) => {
        await p.access.require('locations.manage');
        if (req.validationError) throw invalid(req.validationError);
        const name = req.body.name.trim();
        if (name === '')
          throw new ProblemError('bad_request', { errors: [{ field: 'name', code: 'minLength' }] });
        const countryCode = req.body.country_code;
        if (!packCountries().includes(countryCode))
          throw new ProblemError('bad_request', { errors: [{ field: 'country_code', code: 'unsupported' }] });
        if (!isTimeZone(req.body.time_zone))
          throw new ProblemError('bad_request', { errors: [{ field: 'time_zone', code: 'invalid' }] });
        const { id } = await createLocation(p.tx, { name, countryCode, timeZone: req.body.time_zone }, clock);
        await audit(p.tx, {
          actorType: p.principal.kind,
          actorId: p.principal.id,
          action: 'location.created',
          entityType: 'location',
          entityId: id,
          correlationId: String(req.id),
          data: { country_code: countryCode },
        });
        const row = (await locationSelect(p.tx.db)
          .where('loc.id', '=', id)
          .executeTakeFirstOrThrow()) as LocationRow;
        return { status: 201, body: present(row) };
      });
      if (r.replayed) reply.header('idempotent-replayed', 'true');
      return reply.code(r.status).header('cache-control', 'no-store').send(r.body);
    },
  );
}
