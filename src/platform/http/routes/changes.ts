// The change feed (PADR-043, 05c:220-251): IDs, versions and codes only, never field values. `changes.view` opens the
// feed; the entries of records the caller may not see are left out (`visibleEntries`, M12-11). A request reads at most
// `limit` entries of the feed, seen or not, so its work is bounded: a page can hold fewer entries than asked, or none, and
// the cursor still moves past everything it covered.
import type { FastifyInstance } from 'fastify';
import type { Clock } from '../../clock/index.ts';
import {
  CursorExpired,
  type FeedPosition,
  type FeedRules,
  readFeedPage,
  visibleEntries,
} from '../../feed/index.ts';
import type { BoundLogger } from '../../log/index.ts';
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
    merged_into: { type: ['string', 'null'] },
  },
} as const;

const MAX_BIGINT = 9_223_372_036_854_775_807n;

/** `<feed id>.<number>`. A number alone is a cursor from before feeds had an id: nobody can tell which feed gave it. */
function decodeCursor(cursor: string): FeedPosition {
  const decoded = Buffer.from(cursor, 'base64url').toString('utf8');
  const [, feedId, seq] = /^(?:([0-9a-f-]{36})\.)?([0-9]{1,30})$/.exec(decoded) ?? [];
  if (seq === undefined || BigInt(seq) > MAX_BIGINT) {
    throw new ProblemError('bad_request', { errors: [{ field: 'cursor', code: 'invalid' }] });
  }
  if (feedId === undefined) throw new CursorExpired();
  return { feedId, seq };
}

function encodeCursor(p: FeedPosition): string {
  return Buffer.from(`${p.feedId}.${p.seq}`, 'utf8').toString('base64url');
}

export function registerChangeFeedRoutes(
  app: FastifyInstance,
  pipeline: Pipeline,
  deps: { clock: Clock; log: BoundLogger; rules: Partial<FeedRules> },
): void {
  const { clock, log, rules } = deps;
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
            required: ['data', 'next_cursor', 'resume_cursor'],
            properties: {
              data: { type: 'array', items: entrySchema },
              next_cursor: { type: ['string', 'null'] },
              resume_cursor: { type: 'string' },
            },
          },
        },
      },
    },
    async (req) => {
      const limit = req.query.limit ?? DEFAULT_LIMIT;
      return pipeline.run(req, async ({ tx, access, principal }) => {
        const grants = await access.grants();
        if (!grants.hasAny('changes.view')) throw new ProblemError('forbidden');
        const after = req.query.cursor === undefined ? undefined : decodeCursor(req.query.cursor);
        const page = await readFeedPage(tx, after, limit);
        if (page.feedMissing) log.warn('feed.missing', { ref_type: 'tenant', ref_id: tx.tenantId });
        const seen = await visibleEntries(rules, tx, { clock, grants, principal }, page.entries);
        for (const type of seen.withoutRule)
          log.error('feed.type_without_rule', { ref_type: 'tenant', ref_id: tx.tenantId, reason_code: type });
        const resume = encodeCursor(page.resume);
        return {
          data: seen.entries.map((r) => ({
            resource_type: r.entity_type,
            id: r.entity_id,
            change_type: r.op,
            version: r.entity_version,
            occurred_at: new Date(r.occurred_at).toISOString(),
            origin: r.origin,
            // only a merge entry carries the field; one written before the column existed says null
            ...(r.op === 'merged' ? { merged_into: r.merged_into } : {}),
          })),
          next_cursor: page.hasMore ? resume : null,
          resume_cursor: resume,
        };
      });
    },
  );
}
