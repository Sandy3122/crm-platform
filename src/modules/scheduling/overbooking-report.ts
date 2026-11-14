// GET /v1/reports/overbooking (M2-07; PADR-061, 05e:180, 05e:187): the overbooked slots and seats that still stand,
// with the reason given and who allowed each. Needs `reports.view`, per Location (with it for some Locations only, the
// report covers those). Built from the booking tables and the audit trail on every read, so it is always the truth and
// there is nothing to rebuild; a stored rollup comes only on a measured trigger (AGENTS.md: scale features wait for a
// measured need), and the nightly rollup rebuild has nothing of this report to repair.
//  - a `slot` row is a booking placed over a taken slot (an overbooked occupancy row that is still active);
//  - a `seat` row is an attendee beyond a session's capacity (not cancelled, on a booking that is not cancelled);
//  - `reason` is the staff-entered text given when overbooking; `allowed_by` is the actor of the audited write
//    (null if the audit row is gone, never invented);
//  - there is NO revenue anywhere in it: Scheduling Locations have no invoices, and a figure appears only with a
//    finance source (05e:187, `showsRevenue` in src/platform/booking/source.ts), which M2 does not have.
import type { FastifyInstance } from 'fastify';
import { sql } from '../../platform/db/index.ts';
import type { Pipeline } from '../../platform/http/auth.ts';
import { ProblemError } from '../../platform/http/problems.ts';
import { isUuid } from '../../platform/ids.ts';
import { getLocation, refuse } from './config.ts';

const REPORTS_VIEW = 'reports.view';
const MAX_DAYS = 62;
const WHEN = { type: 'string', minLength: 10, maxLength: 40 } as const;

function when(field: string, v: string): Date {
  const ms = Date.parse(v);
  if (Number.isNaN(ms) || !/(Z|[+-]\d{2}:\d{2})$/.test(v)) throw refuse(field, 'invalid_time');
  return new Date(ms);
}

interface Row {
  kind: 'slot' | 'seat';
  row_id: string;
  booking_id: string;
  location_id: string;
  resource_id: string | null;
  starts_at: Date;
  ends_at: Date;
  reason: string | null;
  actor_type: string | null;
  actor_id: string | null;
  allowed_at: Date | null;
}

export function registerOverbookingReport(app: FastifyInstance, pipeline: Pipeline): void {
  app.get<{ Querystring: { from: string; to: string; location_id?: string; limit?: number } }>(
    '/v1/reports/overbooking',
    {
      schema: {
        querystring: {
          type: 'object',
          required: ['from', 'to'],
          additionalProperties: false,
          properties: {
            from: WHEN,
            to: WHEN,
            location_id: { type: 'string', minLength: 1, maxLength: 64 },
            limit: { type: 'integer', minimum: 1, maximum: 500, default: 200 },
          },
        },
        response: {
          200: {
            type: 'object',
            required: ['data', 'truncated'],
            properties: {
              truncated: { type: 'boolean' },
              data: {
                type: 'array',
                items: {
                  type: 'object',
                  required: [
                    'kind',
                    'booking_id',
                    'location_id',
                    'resource_id',
                    'starts_at',
                    'ends_at',
                    'reason',
                    'allowed_by',
                    'allowed_at',
                  ],
                  properties: {
                    kind: { type: 'string' },
                    booking_id: { type: 'string' },
                    location_id: { type: 'string' },
                    resource_id: { type: ['string', 'null'] },
                    starts_at: { type: 'string' },
                    ends_at: { type: 'string' },
                    reason: { type: ['string', 'null'] },
                    allowed_by: {
                      type: ['object', 'null'],
                      properties: { actor_type: { type: 'string' }, actor_id: { type: ['string', 'null'] } },
                    },
                    allowed_at: { type: ['string', 'null'] },
                  },
                },
              },
            },
          },
        },
      },
    },
    async (req, reply) => {
      const q = req.query;
      const body = await pipeline.run(req, async (p) => {
        const scope = (await p.access.grants()).locations(REPORTS_VIEW);
        if (scope === 'none') throw new ProblemError('forbidden');
        const from = when('from', q.from);
        const to = when('to', q.to);
        if (to <= from) throw refuse('to', 'range_not_increasing');
        if ((to.getTime() - from.getTime()) / 86_400_000 > MAX_DAYS) throw refuse('to', 'range_too_long');
        let only: string[] | null = scope === 'all' ? null : scope.locationIds;
        if (q.location_id !== undefined) {
          if (
            !isUuid(q.location_id) ||
            !(await getLocation(p.tx, q.location_id)) ||
            !(await p.access.can(REPORTS_VIEW, q.location_id))
          )
            throw new ProblemError('not_found');
          only = [q.location_id];
        }
        const limit = q.limit ?? 200;
        const scopeSql = only === null ? sql`true` : sql`b.location_id = any(${only}::uuid[])`;
        const rows = (
          await sql<Row>`
          select u.*, w.actor_type, w.actor_id, w.at as allowed_at
          from (
            select 'slot' as kind, o.id as row_id, b.id as booking_id, b.location_id, br.resource_id,
                   b.starts_at, b.ends_at, o.overbook_reason as reason
            from platform.resource_occupancy o
            join platform.booking_resource br on br.id = o.booking_resource_id
            join platform.booking b on b.id = br.booking_id
            where o.kind = 'booking' and o.overbooked and o.active
              and b.starts_at < ${to} and b.ends_at > ${from} and ${scopeSql}
            union all
            select 'seat', a.id, b.id, b.location_id, null::uuid, b.starts_at, b.ends_at, a.overbook_reason
            from platform.booking_attendee a
            join platform.booking b on b.id = a.booking_id
            where a.overbooked and a.status <> 'cancelled' and b.status = 'booked'
              and b.starts_at < ${to} and b.ends_at > ${from} and ${scopeSql}
          ) u
          left join lateral (
            select l.actor_type, l.actor_id, l.at
            from platform.audit_log l
            where l.entity_type = 'booking' and l.entity_id = u.booking_id
              and l.data->>'overbooked' = 'true'
              and (l.action = 'booking.created'
                   or (u.kind = 'seat' and l.action = 'booking.attendee_added'
                       and l.data->>'attendee_id' = u.row_id::text))
            order by l.at desc
            limit 1
          ) w on true
          order by u.starts_at, u.row_id
          limit ${limit + 1}`.execute(p.tx.db)
        ).rows;
        const more = rows.length > limit;
        return {
          truncated: more,
          data: (more ? rows.slice(0, limit) : rows).map((r) => ({
            kind: r.kind,
            booking_id: r.booking_id,
            location_id: r.location_id,
            resource_id: r.resource_id,
            starts_at: new Date(r.starts_at).toISOString(),
            ends_at: new Date(r.ends_at).toISOString(),
            reason: r.reason,
            allowed_by: r.actor_type ? { actor_type: r.actor_type, actor_id: r.actor_id } : null,
            allowed_at: r.allowed_at ? new Date(r.allowed_at).toISOString() : null,
          })),
        };
      });
      return reply.header('cache-control', 'no-store').send(body);
    },
  );
}
