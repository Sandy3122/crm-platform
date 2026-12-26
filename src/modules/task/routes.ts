// Task API (M1-12; PADR-013, 014, 040): tasks, their state changes and the tasks of a Contact. snake_case names,
// problem+json errors, Idempotency-Key on every create and action, If-Match on PATCH. Writes answer {id, version}
// only, so the idempotency store never holds a title.
//
// Visibility: a task is seen with `tasks.view` in its Location (a task without a Location needs a tenant-wide grant)
// AND, when it names a Contact, that Contact visible as far as holds go (a held Contact's task is unknown without
// `retention_hold.view`; a holder's read is audited `task.held_read`). Another tenant's id, an unknown id, a malformed
// id and a task outside the caller's scope answer the same 404. Title and completion note are never filters.
import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import { audit } from '../../platform/audit/index.ts';
import { getWorkflow } from '../../platform/automation/reads.ts';
import type { Clock } from '../../platform/clock/index.ts';
import type { EventBus } from '../../platform/events/index.ts';
import type { Pipeline, PipelineContext } from '../../platform/http/auth.ts';
import { PROBLEM_CONTENT_TYPE, ProblemError, problemBody } from '../../platform/http/problems.ts';
import { isUuid } from '../../platform/ids.ts';
import type { PermissionCatalogue } from '../../platform/policy/index.ts';
import { activeHold } from '../../platform/retention/index.ts';
import type { WorkRegistry } from '../../platform/work/index.ts';
import {
  assertHeldVisible,
  type ContactRecord,
  erasedProblem,
  getContact,
  heldVisibleTo,
} from '../contact/index.ts';
import {
  cancelTask,
  completeTask,
  createTask,
  getTask,
  listTasks,
  reopenTask,
  StaleTaskVersion,
  type TaskCtx,
  type TaskRecord,
  taskWorkflowOf,
  updateTask,
} from './commands.ts';

const DEFAULT_LIMIT = 50;
const ID = { type: 'string', maxLength: 200 } as const;
const NULL_ID = { type: ['string', 'null'], maxLength: 200 } as const;
const TYPE = { type: 'string', pattern: '^[a-z][a-z0-9_.:-]{0,63}$' } as const;
const PAGING = {
  limit: { type: 'integer', minimum: 1, maximum: 200, default: DEFAULT_LIMIT },
  cursor: { type: 'string', minLength: 1, maxLength: 200 },
} as const;
const STATES = ['open', 'done', 'cancelled'] as const;
type State = (typeof STATES)[number];

const taskSchema = {
  type: 'object',
  required: ['id', 'type_code', 'state', 'origin', 'version', 'created_at', 'updated_at'],
  properties: {
    id: { type: 'string' },
    type_code: { type: 'string' },
    title: { type: ['string', 'null'] },
    state: { type: 'string' },
    location_id: { type: ['string', 'null'] },
    contact_id: { type: ['string', 'null'] },
    inquiry_id: { type: ['string', 'null'] },
    booking_id: { type: ['string', 'null'] },
    assignee_membership_id: { type: ['string', 'null'] },
    due_at: { type: ['string', 'null'] },
    origin: { type: 'string' },
    workflow_run_id: { type: ['string', 'null'] },
    completion_note: { type: ['string', 'null'] },
    done_at: { type: ['string', 'null'] },
    done_by: { type: ['string', 'null'] },
    cancelled_at: { type: ['string', 'null'] },
    version: { type: 'integer' },
    created_at: { type: 'string' },
    updated_at: { type: 'string' },
  },
} as const;

const pageOf = (items: object) =>
  ({
    type: 'object',
    required: ['data', 'next_cursor'],
    properties: { data: { type: 'array', items }, next_cursor: { type: ['string', 'null'] } },
  }) as const;

const writtenSchema = {
  type: 'object',
  required: ['id', 'version'],
  properties: { id: { type: 'string' }, version: { type: 'integer' } },
} as const;

const versionBody = {
  type: 'object',
  additionalProperties: false,
  properties: { expected_version: { type: 'integer', minimum: 1 } },
} as const;

const bad = (field: string, code: string): never => {
  throw new ProblemError('bad_request', { errors: [{ field, code }] });
};

function decodeCursor(cursor: string): string {
  const id = Buffer.from(cursor, 'base64url').toString('utf8');
  if (!isUuid(id)) return bad('cursor', 'invalid');
  return id;
}
const encodeCursor = (id: string) => Buffer.from(id).toString('base64url');

/** PADR-013: the version is a strong ETag and If-Match is required (428 when missing). */
function ifMatch(req: FastifyRequest): number {
  if (!req.headers['if-match']) throw new ProblemError('precondition_required');
  const m = /^"(\d{1,9})"$/.exec(String(req.headers['if-match']));
  if (!m) return bad('if-match', 'invalid');
  return Number(m[1]);
}

/** A stale write: 412 with the current version as the ETag. */
async function staleAs412<T>(reply: FastifyReply, fn: () => Promise<T>): Promise<T | FastifyReply> {
  try {
    return await fn();
  } catch (e) {
    if (e instanceof StaleTaskVersion)
      return reply
        .code(412)
        .header('etag', `"${e.current}"`)
        .header('cache-control', 'no-store')
        .type(PROBLEM_CONTENT_TYPE)
        .send(problemBody('precondition_failed'));
    throw e;
  }
}

const iso = (d: Date | null) => (d ? new Date(d).toISOString() : null);

function dateOf(field: string, v: string | null | undefined): Date | null | undefined {
  if (v === undefined || v === null) return v;
  const d = new Date(v);
  if (Number.isNaN(d.getTime())) return bad(field, 'invalid');
  return d;
}

const present = (r: TaskRecord) => ({
  id: r.id,
  type_code: r.typeCode,
  title: r.title,
  state: r.state,
  location_id: r.locationId,
  contact_id: r.contactId,
  inquiry_id: r.inquiryId,
  booking_id: r.bookingId,
  assignee_membership_id: r.assigneeMembershipId,
  due_at: iso(r.dueAt),
  origin: r.origin,
  workflow_run_id: r.workflowRunId,
  completion_note: r.completionNote,
  done_at: iso(r.doneAt),
  done_by: r.doneBy,
  cancelled_at: iso(r.cancelledAt),
  version: r.version,
  created_at: iso(r.createdAt),
  updated_at: iso(r.updatedAt),
});

export interface TaskRouteDeps {
  clock: Clock;
  registry: WorkRegistry;
  permissions: PermissionCatalogue;
  /** where a created or completed Task publishes its event (M6-04); without it, no event and no workflow run */
  bus?: EventBus;
}

export function registerTaskRoutes(app: FastifyInstance, pipeline: Pipeline, deps: TaskRouteDeps): void {
  const { clock, registry } = deps;

  const actorOf = (req: FastifyRequest, p: PipelineContext) => ({
    actorType: p.principal.kind === 'membership' ? ('membership' as const) : ('service_client' as const),
    actorId: p.principal.id,
    correlationId: req.id,
  });

  const ctxOf = (req: FastifyRequest, p: PipelineContext): TaskCtx => ({
    tx: p.tx,
    clock,
    registry,
    actor: actorOf(req, p),
    origin: p.principal.kind === 'membership' ? 'user' : 'integration',
    ...(deps.bus ? { events: { bus: deps.bus } } : {}),
  });

  /** A task the caller may see; anything else answers like an unknown one. A holder's read is audited. */
  async function visible(p: PipelineContext, req: FastifyRequest, id: string): Promise<TaskRecord> {
    const grants = await p.access.grants();
    if (!grants.hasAny('tasks.view')) throw new ProblemError('forbidden');
    const rec = await getTask(p.tx, id);
    if (!rec || !grants.has('tasks.view', rec.locationId ?? undefined)) throw new ProblemError('not_found');
    if (rec.contactId !== null && (await activeHold(p.tx, 'contact', rec.contactId))) {
      const contact = await getContact(p.tx, rec.contactId);
      if (!grants.has('retention_hold.view', contact?.locationId ?? undefined))
        throw new ProblemError('not_found');
      await audit(p.tx, {
        ...actorOf(req, p),
        action: 'task.held_read',
        entityType: 'task',
        entityId: rec.id,
      });
    }
    return rec;
  }

  /** A list that showed a held Contact's tasks to a holder: one audit row per held Contact, ids and count only. */
  async function auditHeldList(p: PipelineContext, req: FastifyRequest, n: number, contactId: string) {
    if (n === 0) return;
    await audit(p.tx, {
      ...actorOf(req, p),
      action: 'task.held_read',
      entityType: 'contact',
      entityId: contactId,
      data: { count: n },
    });
  }

  /** For a list: the tasks whose Contact the caller may see (held ones are left out without retention_hold.view). */
  async function seeable(p: PipelineContext, req: FastifyRequest, rows: TaskRecord[]): Promise<TaskRecord[]> {
    const grants = await p.access.grants();
    const out: TaskRecord[] = [];
    const contacts = new Map<string, ContactRecord | undefined>();
    const held = new Map<string, number>();
    for (const r of rows) {
      if (r.contactId === null) {
        out.push(r);
        continue;
      }
      if (!contacts.has(r.contactId)) contacts.set(r.contactId, await getContact(p.tx, r.contactId));
      const c = contacts.get(r.contactId);
      if (!c || !(await heldVisibleTo(p.tx, grants, c))) continue;
      if (await activeHold(p.tx, 'contact', c.id)) held.set(c.id, (held.get(c.id) ?? 0) + 1);
      out.push(r);
    }
    for (const [contactId, n] of held) await auditHeldList(p, req, n, contactId);
    return out;
  }

  const locationsOf = async (p: PipelineContext): Promise<'all' | string[]> => {
    const f = (await p.access.grants()).locations('tasks.view');
    return f === 'all' ? 'all' : f === 'none' ? [] : f.locationIds;
  };

  /**
   * A Contact the caller may see: outside their Location scope or held for them it is 404 like an unknown one (a
   * holder's read is audited); merged and erased are reported to the caller to decide.
   */
  async function contactSeen(p: PipelineContext, req: FastifyRequest, id: string): Promise<ContactRecord> {
    const grants = await p.access.grants();
    if (!grants.hasAny('contacts.view')) throw new ProblemError('forbidden');
    const rec = isUuid(id) ? await getContact(p.tx, id) : undefined;
    if (!rec || !grants.has('contacts.view', rec.locationId ?? undefined))
      throw new ProblemError('not_found');
    await assertHeldVisible(p.tx, grants, rec, actorOf(req, p));
    return rec;
  }
  /** For a write: an active Contact (merged 409, erased 410 during the lag, then 404). */
  async function activeContact(p: PipelineContext, req: FastifyRequest, id: string): Promise<ContactRecord> {
    const rec = await contactSeen(p, req, id);
    if (rec.status === 'merged') throw new ProblemError('record_merged');
    if (rec.status === 'erased') throw await erasedProblem(p.tx, clock, rec.id);
    return rec;
  }

  /** An Inquiry the caller may see (inquiries.view in its Location); its Contact is checked like any other. */
  async function inquirySeen(p: PipelineContext, id: string): Promise<{ contactId: string }> {
    const grants = await p.access.grants();
    const r = isUuid(id)
      ? await p.tx.db
          .selectFrom('inquiry.inquiry')
          .select(['contact_id', 'location_id'])
          .where('id', '=', id)
          .executeTakeFirst()
      : undefined;
    if (!r || !grants.has('inquiries.view', r.location_id)) throw new ProblemError('not_found');
    return { contactId: r.contact_id };
  }

  const reply200 = (reply: FastifyReply, r: { status: number; body: unknown; replayed?: boolean }) => {
    if (r.replayed) reply.header('idempotent-replayed', 'true');
    return reply.code(r.status).send(r.body);
  };

  // ---- tasks --------------------------------------------------------------------------------------------------------

  app.get<{
    Querystring: {
      limit?: number;
      cursor?: string;
      assignee?: string;
      state?: State;
      due_before?: string;
      contact_id?: string;
    };
  }>(
    '/v1/tasks',
    {
      schema: {
        querystring: {
          type: 'object',
          additionalProperties: false,
          properties: {
            ...PAGING,
            assignee: ID,
            state: { type: 'string', enum: STATES },
            due_before: { type: 'string', format: 'date-time' },
            contact_id: ID,
          },
        },
        response: { 200: pageOf(taskSchema) },
      },
    },
    async (req) =>
      pipeline.run(req, async (p) => {
        if (!(await p.access.grants()).hasAny('tasks.view')) throw new ProblemError('forbidden');
        const limit = req.query.limit ?? DEFAULT_LIMIT;
        const after = req.query.cursor === undefined ? undefined : decodeCursor(req.query.cursor);
        const qy = req.query;
        const dueBefore = dateOf('due_before', qy.due_before);
        const rows = await listTasks(p.tx, {
          limit: limit + 1,
          locations: await locationsOf(p),
          ...(after ? { after } : {}),
          ...(qy.assignee ? { assignee: qy.assignee } : {}),
          ...(qy.state ? { state: qy.state } : {}),
          ...(dueBefore ? { dueBefore } : {}),
          ...(qy.contact_id ? { contactId: qy.contact_id } : {}),
        });
        const page = rows.slice(0, limit);
        const last = page.at(-1);
        return {
          data: (await seeable(p, req, page)).map(present),
          next_cursor: rows.length > limit && last ? encodeCursor(last.id) : null,
        };
      }),
  );

  interface CreateBody {
    type_code?: string;
    title?: string;
    contact_id?: string;
    inquiry_id?: string;
    location_id?: string | null;
    assignee_membership_id?: string | null;
    due_at?: string | null;
  }
  app.post<{ Body: CreateBody }>(
    '/v1/tasks',
    {
      schema: {
        body: {
          type: 'object',
          additionalProperties: false,
          properties: {
            type_code: TYPE,
            title: { type: 'string', maxLength: 200 },
            contact_id: ID,
            inquiry_id: ID,
            location_id: NULL_ID,
            assignee_membership_id: NULL_ID,
            due_at: { type: ['string', 'null'], format: 'date-time' },
          },
        },
        response: { 201: writtenSchema },
      },
    },
    async (req, reply) => {
      const r = await pipeline.runWrite(req, async (p) => {
        const b = req.body ?? {};
        const grants = await p.access.grants();
        if (!grants.hasAny('tasks.manage')) throw new ProblemError('forbidden');
        // the subject first: an Inquiry the caller may see brings its Contact, which must be visible and active
        const inq = b.inquiry_id !== undefined ? await inquirySeen(p, b.inquiry_id) : undefined;
        const contactId = b.contact_id ?? inq?.contactId;
        const contact = contactId !== undefined ? await activeContact(p, req, contactId) : undefined;
        if (inq && contact && inq.contactId !== contact.id) throw new ProblemError('task_subject_mismatch');
        const locationId = b.location_id !== undefined ? b.location_id : (contact?.locationId ?? null);
        await p.access.require('tasks.manage', locationId ?? undefined);
        const dueAt = dateOf('due_at', b.due_at);
        const rec = await createTask(ctxOf(req, p), {
          typeCode: b.type_code ?? 'manual',
          ...(b.title !== undefined ? { title: b.title } : {}),
          ...(contact ? { contactId: contact.id } : {}),
          ...(b.inquiry_id !== undefined ? { inquiryId: b.inquiry_id } : {}),
          locationId,
          ...(b.assignee_membership_id !== undefined
            ? { assigneeMembershipId: b.assignee_membership_id }
            : {}),
          ...(dueAt !== undefined ? { dueAt } : {}),
        });
        return { status: 201, body: { id: rec.id, version: rec.version } };
      });
      if (r.replayed) reply.header('idempotent-replayed', 'true');
      return reply.code(r.status).header('location', `/v1/tasks/${r.body.id}`).send(r.body);
    },
  );

  app.get<{ Params: { id: string } }>(
    '/v1/tasks/:id',
    { schema: { response: { 200: taskSchema } } },
    async (req, reply) =>
      pipeline.run(req, async (p) => {
        const rec = await visible(p, req, req.params.id);
        reply.header('etag', `"${rec.version}"`);
        return present(rec);
      }),
  );

  // M16-08d B6: the automation a Task is about (an admin Task of the engine, the restore notice about new visits). The Task
  // schema is closed, so this is its own route. The Task must be visible by the Task rule AND the caller may see automations
  // (`workflows.view`, for the whole business); a Task without one, another tenant's, or a caller without the right: one 404.
  app.get<{ Params: { id: string } }>(
    '/v1/tasks/:id/automation',
    {
      schema: {
        response: {
          200: {
            type: 'object',
            required: ['workflow_id', 'name', 'status'],
            properties: {
              workflow_id: { type: 'string' },
              name: { type: 'string' },
              status: { type: 'string' },
            },
          },
        },
      },
    },
    async (req, reply) => {
      const body = await pipeline.run(req, async (p) => {
        const rec = await visible(p, req, req.params.id);
        if (!(await p.access.grants()).has('workflows.view')) throw new ProblemError('not_found');
        const workflowId = await taskWorkflowOf(p.tx, rec.id);
        const w = workflowId ? await getWorkflow(p.tx, workflowId) : undefined;
        if (!w) throw new ProblemError('not_found');
        return { workflow_id: w.id, name: w.name, status: w.status };
      });
      return reply.header('cache-control', 'no-store').send(body);
    },
  );

  app.patch<{
    Params: { id: string };
    Body: {
      title?: string | null;
      location_id?: string | null;
      assignee_membership_id?: string | null;
      due_at?: string | null;
    };
  }>(
    '/v1/tasks/:id',
    {
      schema: {
        body: {
          type: 'object',
          additionalProperties: false,
          minProperties: 1,
          properties: {
            title: { type: ['string', 'null'], maxLength: 200 },
            location_id: NULL_ID,
            assignee_membership_id: NULL_ID,
            due_at: { type: ['string', 'null'], format: 'date-time' },
          },
        },
        response: { 200: writtenSchema },
      },
    },
    async (req, reply) =>
      staleAs412(reply, async () => {
        const r = await pipeline.runWrite(req, async (p) => {
          const cur = await visible(p, req, req.params.id);
          await p.access.require('tasks.manage', cur.locationId ?? undefined);
          const expectedVersion = ifMatch(req);
          const b = req.body;
          if (Object.keys(b).length === 0) bad('body', 'no_writable_field');
          // moving it to another Location (or making it tenant-wide) needs the right there too
          if (b.location_id !== undefined && b.location_id !== cur.locationId)
            await p.access.require('tasks.manage', b.location_id ?? undefined);
          const dueAt = dateOf('due_at', b.due_at);
          const rec = await updateTask(ctxOf(req, p), cur.id, {
            ...(b.title !== undefined ? { title: b.title } : {}),
            ...(b.location_id !== undefined ? { locationId: b.location_id } : {}),
            ...(b.assignee_membership_id !== undefined
              ? { assigneeMembershipId: b.assignee_membership_id }
              : {}),
            ...(dueAt !== undefined ? { dueAt } : {}),
            expectedVersion,
          });
          return { status: 200, body: { id: rec.id, version: rec.version } };
        });
        return reply200(reply, r);
      }),
  );

  app.post<{ Params: { id: string }; Body: { note?: string; expected_version?: number } }>(
    '/v1/tasks/:id/complete',
    {
      schema: {
        body: {
          type: 'object',
          additionalProperties: false,
          properties: {
            note: { type: 'string', maxLength: 500 },
            expected_version: { type: 'integer', minimum: 1 },
          },
        },
        response: { 200: writtenSchema },
      },
    },
    async (req, reply) =>
      staleAs412(reply, async () => {
        const r = await pipeline.runWrite(req, async (p) => {
          const cur = await visible(p, req, req.params.id);
          await p.access.require('tasks.manage', cur.locationId ?? undefined);
          const b = req.body ?? {};
          const rec = await completeTask(ctxOf(req, p), cur.id, {
            ...(b.note !== undefined ? { note: b.note } : {}),
            ...(b.expected_version !== undefined ? { expectedVersion: b.expected_version } : {}),
          });
          return { status: 200, body: { id: rec.id, version: rec.version } };
        });
        return reply200(reply, r);
      }),
  );

  for (const [action, command] of [
    ['reopen', reopenTask],
    ['cancel', cancelTask],
  ] as const)
    app.post<{ Params: { id: string }; Body: { expected_version?: number } }>(
      `/v1/tasks/:id/${action}`,
      { schema: { body: versionBody, response: { 200: writtenSchema } } },
      async (req, reply) =>
        staleAs412(reply, async () => {
          const r = await pipeline.runWrite(req, async (p) => {
            const cur = await visible(p, req, req.params.id);
            await p.access.require('tasks.manage', cur.locationId ?? undefined);
            const b = req.body ?? {};
            const rec = await command(
              ctxOf(req, p),
              cur.id,
              b.expected_version !== undefined ? { expectedVersion: b.expected_version } : {},
            );
            return { status: 200, body: { id: rec.id, version: rec.version } };
          });
          return reply200(reply, r);
        }),
    );

  // The tasks of a Contact: merged answers 301 to the survivor's list, erased 410 during the lag, then 404.
  app.get<{ Params: { id: string }; Querystring: { limit?: number; cursor?: string; state?: State } }>(
    '/v1/contacts/:id/tasks',
    {
      schema: {
        querystring: {
          type: 'object',
          additionalProperties: false,
          properties: { ...PAGING, state: { type: 'string', enum: STATES } },
        },
        response: { 200: pageOf(taskSchema) },
      },
    },
    async (req, reply) => {
      const result = await pipeline.run(req, async (p) => {
        const grants = await p.access.grants();
        if (!grants.hasAny('tasks.view')) throw new ProblemError('forbidden');
        const rec = await contactSeen(p, req, req.params.id);
        if (rec.status === 'erased') throw await erasedProblem(p.tx, clock, rec.id);
        if (rec.status === 'merged') {
          const survivor = rec.mergedInto ? await getContact(p.tx, rec.mergedInto) : undefined;
          // a survivor the caller cannot see is not shown: the record answers like one outside their scope
          if (
            !survivor ||
            !grants.has('contacts.view', survivor.locationId ?? undefined) ||
            !(await heldVisibleTo(p.tx, grants, survivor))
          )
            throw new ProblemError('not_found');
          return { mergedInto: survivor.id };
        }
        const limit = req.query.limit ?? DEFAULT_LIMIT;
        const after = req.query.cursor === undefined ? undefined : decodeCursor(req.query.cursor);
        const rows = await listTasks(p.tx, {
          limit: limit + 1,
          locations: await locationsOf(p),
          contactId: rec.id,
          ...(req.query.state ? { state: req.query.state } : {}),
          ...(after ? { after } : {}),
        });
        const page = rows.slice(0, limit);
        const last = page.at(-1);
        // contactSeen already refused a held Contact to anyone without retention_hold.view
        if (await activeHold(p.tx, 'contact', rec.id)) await auditHeldList(p, req, page.length, rec.id);
        return {
          body: {
            data: page.map(present),
            next_cursor: rows.length > limit && last ? encodeCursor(last.id) : null,
          },
        };
      });
      if ('mergedInto' in result)
        return reply
          .code(301)
          .header('location', `/v1/contacts/${result.mergedInto}/tasks`)
          .header('cache-control', 'no-store')
          .type(PROBLEM_CONTENT_TYPE)
          .send({ ...problemBody('record_merged', { merged_into: result.mergedInto }), status: 301 });
      return result.body;
    },
  );
}
