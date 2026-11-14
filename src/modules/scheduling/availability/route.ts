// GET /v1/scheduling/availability (M2-05; PADR-061): free slots for one service at one Location over a range of local
// days, optionally for one resource. Needs `scheduling.view` for the Location (another tenant's Location, an unknown
// one and a malformed one answer the same 404, as does a Location the caller cannot see). The slots come from the one
// pure function (compute.ts) over data read the way the booking commands read it, so a slot offered is a slot the
// commands accept. Reservations count as occupied. A Location whose bookings are external (Unite) answers 422
// `field_owned_by_external_system`: slots from local configuration would not be bookable there. Read only: nothing is held. A page cap (`limit`, default 100,
// at most 500) says `truncated: true` when more exist; ask a narrower range for the rest.
import type { FastifyInstance } from 'fastify';
import { assertSchedulingOwns } from '../../../platform/booking/index.ts';
import type { Clock } from '../../../platform/clock/index.ts';
import type { Pipeline } from '../../../platform/http/auth.ts';
import { ProblemError } from '../../../platform/http/problems.ts';
import { isUuid } from '../../../platform/ids.ts';
import { getLocation, refuse } from '../config.ts';
import { SCHEDULING_VIEW } from '../permissions.ts';
import { computeAvailability } from './compute.ts';
import { loadAvailability } from './load.ts';

const MAX_DAYS = 62;
const DAY = { type: 'string', pattern: '^\\d{4}-\\d{2}-\\d{2}$' } as const;
const ID = { type: 'string', minLength: 1, maxLength: 64 } as const;

function checkDay(field: string, v: string): number {
  const ms = Date.parse(`${v}T00:00:00Z`);
  if (Number.isNaN(ms) || new Date(ms).toISOString().slice(0, 10) !== v) throw refuse(field, 'invalid_date');
  return ms;
}

export function registerAvailabilityRoute(
  app: FastifyInstance,
  pipeline: Pipeline,
  deps: { clock: Clock },
): void {
  app.get<{
    Querystring: {
      location_id: string;
      service_id: string;
      resource_id?: string;
      from: string;
      to: string;
      limit?: number;
    };
  }>(
    '/v1/scheduling/availability',
    {
      schema: {
        querystring: {
          type: 'object',
          required: ['location_id', 'service_id', 'from', 'to'],
          additionalProperties: false,
          properties: {
            location_id: ID,
            service_id: ID,
            resource_id: ID,
            from: DAY,
            to: DAY,
            limit: { type: 'integer', minimum: 1, maximum: 500, default: 100 },
          },
        },
        response: {
          200: {
            type: 'object',
            required: ['data', 'truncated'],
            properties: {
              data: {
                type: 'array',
                items: {
                  type: 'object',
                  required: ['resource_id', 'starts_at', 'ends_at'],
                  properties: {
                    resource_id: { type: 'string' },
                    starts_at: { type: 'string' },
                    ends_at: { type: 'string' },
                  },
                },
              },
              truncated: { type: 'boolean' },
            },
          },
        },
      },
    },
    async (req, reply) => {
      const q = req.query;
      const body = await pipeline.run(req, async (p) => {
        const grants = await p.access.grants();
        if (grants.locations(SCHEDULING_VIEW) === 'none') throw new ProblemError('forbidden');
        const notFound = (): never => {
          throw new ProblemError('not_found');
        };
        if (!isUuid(q.location_id) || !(await getLocation(p.tx, q.location_id))) return notFound();
        if (!grants.has(SCHEDULING_VIEW, q.location_id)) return notFound();
        // a Location whose bookings are kept elsewhere has no Scheduling slots: its local configuration may be stale
        await assertSchedulingOwns(p.tx, q.location_id);
        if (!isUuid(q.service_id)) return notFound();
        if (q.resource_id !== undefined && !isUuid(q.resource_id)) return notFound();
        const first = checkDay('from', q.from);
        const last = checkDay('to', q.to);
        if (last < first) throw refuse('to', 'range_not_increasing');
        if ((last - first) / 86_400_000 + 1 > MAX_DAYS) throw refuse('to', 'range_too_long');
        const loaded = await loadAvailability(p.tx, {
          locationId: q.location_id,
          serviceId: q.service_id,
          resourceId: q.resource_id,
          firstDay: q.from,
          lastDay: q.to,
          now: deps.clock.now(),
          maxSlots: q.limit ?? 100,
        });
        if (loaded.kind !== 'ok') return notFound();
        const result = computeAvailability(loaded.input);
        return {
          data: result.slots.map((s) => ({ resource_id: s.resourceId, starts_at: s.start, ends_at: s.end })),
          truncated: result.truncated,
        };
      });
      return reply.header('cache-control', 'no-store').send(body);
    },
  );
}
