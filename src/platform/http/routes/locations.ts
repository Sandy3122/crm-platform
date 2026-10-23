// Locations: read and list (the first resources; enough for the A1 API proof). The tenant's row level
// security does the isolation: another tenant's id selects nothing, which answers exactly like an unknown id.
import type { FastifyInstance } from 'fastify';
import { isUuid } from '../../ids.ts';
import type { Pipeline } from '../auth.ts';
import { ProblemError } from '../problems.ts';

const DEFAULT_LIMIT = 50;

const locationSchema = {
  type: 'object',
  required: ['id', 'name', 'country_code', 'time_zone', 'phone_country', 'created_at'],
  properties: {
    id: { type: 'string' },
    name: { type: 'string' },
    country_code: { type: 'string' },
    time_zone: { type: 'string' },
    phone_country: { type: 'string' },
    created_at: { type: 'string' },
  },
} as const;

interface LocationRow {
  id: string;
  name: string;
  country_code: string;
  time_zone: string;
  phone_country: string;
  created_at: Date;
}

const present = (r: LocationRow) => ({ ...r, created_at: new Date(r.created_at).toISOString() });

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
        let q = tx.db
          .selectFrom('platform.location')
          .select(['id', 'name', 'country_code', 'time_zone', 'phone_country', 'created_at'])
          .orderBy('id')
          .limit(limit + 1);
        if (after) q = q.where('id', '>', after);
        if (visible !== 'all') q = q.where('id', 'in', visible.locationIds);
        const rows = await q.execute();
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
        const row = await tx.db
          .selectFrom('platform.location')
          .select(['id', 'name', 'country_code', 'time_zone', 'phone_country', 'created_at'])
          .where('id', '=', req.params.id)
          .executeTakeFirst();
        // a Location outside the caller's scope answers like an unknown one
        if (!row || !grants.has('locations.view', row.id)) throw new ProblemError('not_found');
        return present(row);
      }),
  );
}
