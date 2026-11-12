// Locations: read and list (the first resources; enough for the A1 API proof). The tenant's row level
// security does the isolation: another tenant's id selects nothing, which answers exactly like an unknown id.
import type { FastifyInstance } from 'fastify';
import type { Tx } from '../../db/index.ts';
import { isUuid } from '../../ids.ts';
import { findPack, type LocaleSettings } from '../../locale/index.ts';
import type { Pipeline } from '../auth.ts';
import { ProblemError } from '../problems.ts';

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

export function registerLocationRoutes(app: FastifyInstance, pipeline: Pipeline): void {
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
    async (req) =>
      pipeline.run(req, async ({ tx, access }) => {
        const grants = await access.grants();
        if (!grants.hasAny('locations.view')) throw new ProblemError('forbidden');
        // A malformed id is just another unknown id: same 404, nothing to tell them apart.
        if (!isUuid(req.params.id)) throw new ProblemError('not_found');
        const row = (await locationSelect(tx.db).where('loc.id', '=', req.params.id).executeTakeFirst()) as
          | LocationRow
          | undefined;
        // a Location outside the caller's scope answers like an unknown one
        if (!row || !grants.has('locations.view', row.id)) throw new ProblemError('not_found');
        return present(row);
      }),
  );
}
