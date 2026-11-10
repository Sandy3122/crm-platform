// The change feed (PADR-043, 05c:220-251): IDs, versions and codes only, never field values. One tenant-wide
// permission gates the whole feed; per-entity-type and per-record visibility is a later gap (same shape as the
// A6 drill-down gap), recorded in docs/status/PROOFS.md.
import type { FastifyInstance } from 'fastify';
import { readFeed } from '../../feed/index.ts';
import type { Pipeline } from '../auth.ts';
import { ProblemError } from '../problems.ts';

const DEFAULT_LIMIT = 50;
const MAX_LIMIT = 200;

const entrySchema = {
  type: 'object',
  required: ['resource_type', 'id', 'change_type', 'version', 'occurred_at', 'origin'],
  properties: {
    resource_type: { type: 'string' },
    id: { type: 'string' },
    change_type: { type: 'string' },
    version: { type: 'string' },
    occurred_at: { type: 'string' },
    origin: { type: 'string' },
  },
} as const;

const MAX_BIGINT = 9_223_372_036_854_775_807n;

function decodeCursor(cursor: string): bigint {
  const decoded = Buffer.from(cursor, 'base64url').toString('utf8');
  if (!/^[0-9]+$/.test(decoded) || BigInt(decoded) > MAX_BIGINT) {
    throw new ProblemError('bad_request', { errors: [{ field: 'cursor', code: 'invalid' }] });
  }
  return BigInt(decoded);
}

function encodeCursor(seq: string): string {
  return Buffer.from(seq, 'utf8').toString('base64url');
}

export function registerChangeFeedRoutes(app: FastifyInstance, pipeline: Pipeline): void {
  app.get<{ Querystring: { limit?: number; cursor?: string } }>(
    '/v1/changes',
    {
      schema: {
        querystring: {
          type: 'object',
          additionalProperties: false,
          properties: {
            limit: { type: 'integer', minimum: 1, maximum: MAX_LIMIT, default: DEFAULT_LIMIT },
            cursor: { type: 'string', minLength: 1, maxLength: 200 },
          },
        },
        response: {
          200: {
            type: 'object',
            required: ['data', 'next_cursor'],
            properties: {
              data: { type: 'array', items: entrySchema },
              next_cursor: { type: ['string', 'null'] },
            },
          },
        },
      },
    },
    async (req) => {
      const limit = req.query.limit ?? DEFAULT_LIMIT;
      return pipeline.run(req, async ({ tx, access }) => {
        const grants = await access.grants();
        if (!grants.hasAny('changes.view')) throw new ProblemError('forbidden');
        const after = req.query.cursor === undefined ? 0n : decodeCursor(req.query.cursor);
        const rows = await readFeed(tx, after, limit + 1);
        const page = rows.slice(0, limit);
        const last = page.at(-1);
        return {
          data: page.map((r) => ({
            resource_type: r.entity_type,
            id: r.entity_id,
            change_type: r.op,
            version: r.entity_version,
            occurred_at: new Date(r.occurred_at).toISOString(),
            origin: r.origin,
          })),
          next_cursor: rows.length > limit && last ? encodeCursor(last.seq) : null,
        };
      });
    },
  );
}
