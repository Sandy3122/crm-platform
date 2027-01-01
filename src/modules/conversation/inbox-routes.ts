// The staff inbox's assignment routes (M15-IX group A; owner decisions 2027-01-01, PADR-109 being drafted): teams and their
// members, a person's pins, the folder counts, the business's chat tags and the tags on a chat, the message-preview switch,
// the automatic sharing per Location and a person's "available" switch. Registered by registerConversationRoutes, with its
// thread visibility helpers, so a thread is seen and changed exactly as everywhere else in this module.
//
//  * Managing teams, chat tags, automatic sharing and the preview needs `inbox.manage` for the whole business (business
//    configuration, not one Location's). Reading teams and chat tags needs `conversations.view` somewhere (the assign menu and
//    the tag picker draw them). Adding a tag to a chat needs `conversations.manage` at its Location; pinning is a person's
//    own and needs only that they see the chat.
//  * Who a chat can be given to (`GET /v1/conversations/{id}/assignable`, the "Assign to…" and "Share with a team…" pickers):
//    needs what assigning needs, `conversations.manage` at the chat's Location (not `members.manage`). It lists only the people
//    who may see that Location (the one permission point) and the teams with one of them: ids, a person's sign-in address as
//    the name shown (read after the transaction, no-store, never logged) and team names.
//  * Ids only in paths; names and labels travel in the body and are never logged. Another business's team, tag, Location or
//    person answers 404 like an unknown one. Every write takes Idempotency-Key. Below schema 114: 503 schema_out_of_range.
import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import { audit } from '../../platform/audit/index.ts';
import type { Clock } from '../../platform/clock/index.ts';
import type { Pipeline, PipelineContext } from '../../platform/http/auth.ts';
import { ProblemError } from '../../platform/http/problems.ts';
import {
  availabilityOf,
  listAutoAssignRules,
  listAvailability,
  setAutoAssignRule,
  setAvailability,
} from './auto-assign.ts';
import type { AssigneeCheck, ConversationCtx, ConversationRecord } from './commands.ts';
import {
  addConversationTag,
  addTeamMember,
  assignableFor,
  type ChatTagRecord,
  COUNT_CAP,
  createChatTag,
  createTeam,
  deleteTeam,
  folderCounts,
  getTeam,
  listChatTags,
  listTeams,
  pinConversation,
  previewOn,
  removeConversationTag,
  removeTeamMember,
  renameTeam,
  setPreview,
  type TeamRecord,
  tagsOf,
  unpinConversation,
  updateChatTag,
} from './inbox.ts';
import { inboxReady, requireInbox } from './ready.ts';

export const MANAGE = 'inbox.manage';

export interface InboxRouteHelpers {
  clock: Clock;
  ctxOf: (req: FastifyRequest, p: PipelineContext) => ConversationCtx;
  visible: (p: PipelineContext, req: FastifyRequest, id: string) => Promise<ConversationRecord>;
  locationsOf: (p: PipelineContext) => Promise<'all' | string[]>;
  /** the thread as `visible`, and `conversations.manage` at its Location (403 without) */
  manageable: (p: PipelineContext, req: FastifyRequest, id: string) => Promise<ConversationRecord>;
  /** the assign route's check: may this Membership see threads of this Location */
  mayViewIn: (tx: PipelineContext['tx']) => AssigneeCheck;
  staffEmails?: (tenantId: string, membershipIds: readonly string[]) => Promise<Map<string, string | null>>;
}

const iso = (d: Date) => d.toISOString();

const teamSchema = {
  type: 'object',
  required: ['id', 'name', 'version', 'member_ids', 'created_at', 'updated_at'],
  properties: {
    id: { type: 'string' },
    name: { type: 'string' },
    version: { type: 'integer' },
    member_ids: { type: 'array', items: { type: 'string' } },
    created_at: { type: 'string' },
    updated_at: { type: 'string' },
  },
} as const;
const listOf = (items: object) =>
  ({ type: 'object', required: ['data'], properties: { data: { type: 'array', items } } }) as const;

const tagSchema = {
  type: 'object',
  required: ['id', 'label', 'retired'],
  properties: { id: { type: 'string' }, label: { type: 'string' }, retired: { type: 'boolean' } },
} as const;

const countsSchema = {
  type: 'object',
  required: ['unassigned', 'mine', 'mentions', 'pinned', 'open', 'resolved', 'cap'],
  properties: {
    unassigned: { type: 'integer' },
    mine: { type: 'integer' },
    mentions: { type: 'integer' },
    pinned: { type: 'integer' },
    open: { type: 'integer' },
    resolved: { type: 'integer' },
    cap: { type: 'integer' },
  },
} as const;

const ruleSchema = {
  type: 'object',
  required: ['location_id', 'mode', 'team_id'],
  properties: {
    location_id: { type: 'string' },
    mode: { type: 'string' },
    team_id: { type: ['string', 'null'] },
  },
} as const;

const settingsSchema = {
  type: 'object',
  required: ['message_preview', 'auto_assign'],
  properties: {
    message_preview: { type: 'boolean' },
    auto_assign: { type: 'array', items: ruleSchema },
  },
} as const;

const availabilitySchema = {
  type: 'object',
  required: ['membership_id', 'available'],
  properties: {
    membership_id: { type: 'string' },
    available: { type: 'boolean' },
    display_name: { type: ['string', 'null'] },
  },
} as const;

/** A schema nothing matches: an unknown body field is 400 instead of being stripped. */
const NOTHING = { not: {} } as const;
const NAME = { type: 'string', minLength: 1, maxLength: 60 } as const;

const assignableSchema = {
  type: 'object',
  required: ['people', 'teams'],
  properties: {
    people: {
      type: 'array',
      items: {
        type: 'object',
        required: ['id', 'display_name'],
        properties: { id: { type: 'string' }, display_name: { type: ['string', 'null'] } },
      },
    },
    teams: {
      type: 'array',
      items: {
        type: 'object',
        required: ['id', 'name'],
        properties: { id: { type: 'string' }, name: { type: 'string' } },
      },
    },
    truncated: { type: 'boolean' },
  },
} as const;

const presentTeam = (t: TeamRecord) => ({
  id: t.id,
  name: t.name,
  version: t.version,
  member_ids: t.memberIds,
  created_at: iso(t.createdAt),
  updated_at: iso(t.updatedAt),
});
const presentTag = (t: ChatTagRecord) => ({ id: t.id, label: t.label, retired: t.retired });

export function registerInboxRoutes(app: FastifyInstance, pipeline: Pipeline, h: InboxRouteHelpers): void {
  const { clock, ctxOf } = h;
  const send = (reply: FastifyReply, r: { status: number; body: unknown; replayed?: boolean }) => {
    if (r.replayed) reply.header('idempotent-replayed', 'true');
    reply.header('cache-control', 'no-store').code(r.status);
    return r.status === 204 ? reply.send() : reply.send(r.body);
  };
  /** a reader of the inbox: `conversations.view` somewhere, or the business's inbox manager */
  const reader = async (p: PipelineContext) => {
    const g = await p.access.grants();
    if (!g.hasAny('conversations.view') && !g.has(MANAGE)) throw new ProblemError('forbidden');
  };
  const memberOf = (p: PipelineContext) => (p.principal.kind === 'membership' ? p.principal.id : null);

  // ---- who a chat can be given to ---------------------------------------------------------------------------------------------

  app.get<{ Params: { id: string } }>(
    '/v1/conversations/:id/assignable',
    { schema: { response: { 200: assignableSchema } } },
    async (req, reply) => {
      const { tenantId, staff, people, teams, truncated } = await pipeline.run(req, async (p) => {
        const cur = await h.manageable(p, req, req.params.id);
        // below schema 114 there are no teams yet: the people only
        const found = await assignableFor(p.tx, cur.locationId, h.mayViewIn(p.tx), await inboxReady(p.tx));
        return { tenantId: p.principal.tenantId, staff: p.principal.kind === 'membership', ...found };
      });
      // after the tenant transaction (the identity helper opens its own); the addresses go into this body only, and only
      // to a staff member: a service client (an API integration) gets the ids, never a person's e-mail address
      const names =
        staff && h.staffEmails ? await h.staffEmails(tenantId, people) : new Map<string, string | null>();
      return reply.header('cache-control', 'no-store').send({
        people: people.map((id) => ({ id, display_name: names.get(id) ?? null })),
        teams,
        truncated,
      });
    },
  );

  // ---- teams --------------------------------------------------------------------------------------------------------------

  app.get('/v1/teams', { schema: { response: { 200: listOf(teamSchema) } } }, async (req, reply) => {
    const body = await pipeline.run(req, async (p) => {
      await reader(p);
      await requireInbox(p.tx);
      return { data: (await listTeams(p.tx)).map(presentTeam) };
    });
    return reply.header('cache-control', 'no-store').send(body);
  });

  app.post<{ Body: { name: string } }>(
    '/v1/teams',
    {
      schema: {
        body: {
          type: 'object',
          required: ['name'],
          additionalProperties: NOTHING,
          properties: { name: NAME },
        },
        response: { 201: teamSchema },
      },
    },
    async (req, reply) =>
      send(
        reply,
        await pipeline.runWrite(req, async (p) => {
          await p.access.require(MANAGE);
          await requireInbox(p.tx);
          return { status: 201, body: presentTeam(await createTeam(ctxOf(req, p), req.body)) };
        }),
      ),
  );

  app.put<{ Params: { id: string }; Body: { name: string } }>(
    '/v1/teams/:id',
    {
      schema: {
        body: {
          type: 'object',
          required: ['name'],
          additionalProperties: NOTHING,
          properties: { name: NAME },
        },
        response: { 200: teamSchema },
      },
    },
    async (req, reply) =>
      send(
        reply,
        await pipeline.runWrite(req, async (p) => {
          await p.access.require(MANAGE);
          await requireInbox(p.tx);
          return { status: 200, body: presentTeam(await renameTeam(ctxOf(req, p), req.params.id, req.body)) };
        }),
      ),
  );

  app.delete<{ Params: { id: string } }>('/v1/teams/:id', async (req, reply) =>
    send(
      reply,
      await pipeline.runWrite(req, async (p) => {
        await p.access.require(MANAGE);
        await requireInbox(p.tx);
        await deleteTeam(ctxOf(req, p), req.params.id);
        return { status: 204, body: null };
      }),
    ),
  );

  type MemberParams = { Params: { id: string; membership_id: string } };
  const member =
    (op: 'add' | 'remove') => async (req: FastifyRequest<MemberParams>, reply: FastifyReply<MemberParams>) =>
      send(
        reply,
        await pipeline.runWrite(req, async (p) => {
          await p.access.require(MANAGE);
          await requireInbox(p.tx);
          const c = ctxOf(req, p);
          if (op === 'add') await addTeamMember(c, req.params.id, req.params.membership_id);
          else await removeTeamMember(c, req.params.id, req.params.membership_id);
          return { status: 200, body: presentTeam((await getTeam(p.tx, req.params.id)) as TeamRecord) };
        }),
      );
  app.put<MemberParams>(
    '/v1/teams/:id/members/:membership_id',
    { schema: { response: { 200: teamSchema } } },
    member('add'),
  );
  app.delete<MemberParams>(
    '/v1/teams/:id/members/:membership_id',
    { schema: { response: { 200: teamSchema } } },
    member('remove'),
  );

  // ---- pins and counts ----------------------------------------------------------------------------------------------------

  type Id = { Params: { id: string } };
  const pin = (op: 'pin' | 'unpin') => async (req: FastifyRequest<Id>, reply: FastifyReply<Id>) =>
    send(
      reply,
      await pipeline.runWrite(req, async (p) => {
        // a person's own: a service client has no pins
        const me = memberOf(p);
        if (me === null) throw new ProblemError('forbidden');
        const rec = await h.visible(p, req, req.params.id);
        await requireInbox(p.tx);
        if (op === 'pin') await pinConversation(p.tx, clock, me, rec.id);
        else await unpinConversation(p.tx, me, rec.id);
        return { status: 204, body: null };
      }),
    );
  app.put<Id>('/v1/conversations/:id/pin', pin('pin'));
  app.delete<Id>('/v1/conversations/:id/pin', pin('unpin'));

  app.get('/v1/conversations/counts', { schema: { response: { 200: countsSchema } } }, async (req, reply) => {
    const body = await pipeline.run(req, async (p) => {
      const grants = await p.access.grants();
      if (!grants.hasAny('conversations.view')) throw new ProblemError('forbidden');
      await requireInbox(p.tx);
      const counts = await folderCounts(p.tx, {
        locations: await h.locationsOf(p),
        membershipId: memberOf(p),
        // a held Contact's chats count only for a person who may see every held Contact
        heldVisible: grants.has('retention_hold.view'),
      });
      return { ...counts, cap: COUNT_CAP };
    });
    return reply.header('cache-control', 'no-store').send(body);
  });

  // ---- chat tags ----------------------------------------------------------------------------------------------------------

  app.get(
    '/v1/conversation-tags',
    { schema: { response: { 200: listOf(tagSchema) } } },
    async (req, reply) => {
      const body = await pipeline.run(req, async (p) => {
        await reader(p);
        await requireInbox(p.tx);
        return { data: (await listChatTags(p.tx)).map(presentTag) };
      });
      return reply.header('cache-control', 'no-store').send(body);
    },
  );

  app.post<{ Body: { label: string } }>(
    '/v1/conversation-tags',
    {
      schema: {
        body: {
          type: 'object',
          required: ['label'],
          additionalProperties: NOTHING,
          properties: { label: NAME },
        },
        response: { 201: tagSchema },
      },
    },
    async (req, reply) =>
      send(
        reply,
        await pipeline.runWrite(req, async (p) => {
          await p.access.require(MANAGE);
          await requireInbox(p.tx);
          return { status: 201, body: presentTag(await createChatTag(ctxOf(req, p), req.body)) };
        }),
      ),
  );

  app.put<{ Params: { id: string }; Body: { label?: string; retired?: boolean } }>(
    '/v1/conversation-tags/:id',
    {
      schema: {
        body: {
          type: 'object',
          additionalProperties: NOTHING,
          properties: { label: NAME, retired: { type: 'boolean' } },
        },
        response: { 200: tagSchema },
      },
    },
    async (req, reply) =>
      send(
        reply,
        await pipeline.runWrite(req, async (p) => {
          await p.access.require(MANAGE);
          await requireInbox(p.tx);
          return {
            status: 200,
            body: presentTag(await updateChatTag(ctxOf(req, p), req.params.id, req.body)),
          };
        }),
      ),
  );

  type TagParams = { Params: { id: string; tag_id: string } };
  const tagChange =
    (op: 'add' | 'remove') => async (req: FastifyRequest<TagParams>, reply: FastifyReply<TagParams>) =>
      send(
        reply,
        await pipeline.runWrite(req, async (p) => {
          const rec = await h.visible(p, req, req.params.id);
          await p.access.require('conversations.manage', rec.locationId);
          await requireInbox(p.tx);
          const c = ctxOf(req, p);
          if (op === 'add') await addConversationTag(c, rec.id, req.params.tag_id);
          else await removeConversationTag(c, rec.id, req.params.tag_id);
          return { status: 200, body: { data: (await tagsOf(p.tx, [rec.id])).get(rec.id) ?? [] } };
        }),
      );
  const tagIdsSchema = {
    type: 'object',
    required: ['data'],
    properties: { data: { type: 'array', items: { type: 'string' } } },
  } as const;
  app.put<TagParams>(
    '/v1/conversations/:id/tags/:tag_id',
    { schema: { response: { 200: tagIdsSchema } } },
    tagChange('add'),
  );
  app.delete<TagParams>(
    '/v1/conversations/:id/tags/:tag_id',
    { schema: { response: { 200: tagIdsSchema } } },
    tagChange('remove'),
  );

  // ---- settings: the preview and the automatic sharing ----------------------------------------------------------------------

  const settingsOf = async (p: PipelineContext) => ({
    message_preview: await previewOn(p.tx),
    auto_assign: (await listAutoAssignRules(p.tx)).map((r) => ({
      location_id: r.locationId,
      mode: r.mode,
      team_id: r.teamId,
    })),
  });

  app.get('/v1/inbox/settings', { schema: { response: { 200: settingsSchema } } }, async (req, reply) => {
    const body = await pipeline.run(req, async (p) => {
      await p.access.require(MANAGE);
      await requireInbox(p.tx);
      return settingsOf(p);
    });
    return reply.header('cache-control', 'no-store').send(body);
  });

  app.put<{ Body: { message_preview: boolean } }>(
    '/v1/inbox/settings/message-preview',
    {
      schema: {
        body: {
          type: 'object',
          required: ['message_preview'],
          additionalProperties: NOTHING,
          properties: { message_preview: { type: 'boolean' } },
        },
        response: { 200: settingsSchema },
      },
    },
    async (req, reply) =>
      send(
        reply,
        await pipeline.runWrite(req, async (p) => {
          await p.access.require(MANAGE);
          await requireInbox(p.tx);
          const v = await setPreview(p.tx, clock, req.body.message_preview, memberOf(p));
          await audit(p.tx, {
            ...ctxOf(req, p).actor,
            action: 'inbox.message_preview_set',
            entityType: 'parameter',
            data: { message_preview: req.body.message_preview, version: v.version },
          });
          return { status: 200, body: await settingsOf(p) };
        }),
      ),
  );

  app.put<{ Params: { location_id: string }; Body: { mode: string; team_id?: string | null } }>(
    '/v1/inbox/auto-assign/:location_id',
    {
      schema: {
        body: {
          type: 'object',
          required: ['mode'],
          additionalProperties: NOTHING,
          properties: {
            mode: { type: 'string', enum: ['off', 'round_robin'] },
            team_id: { type: ['string', 'null'], maxLength: 200 },
          },
        },
        response: { 200: ruleSchema },
      },
    },
    async (req, reply) =>
      send(
        reply,
        await pipeline.runWrite(req, async (p) => {
          await p.access.require(MANAGE);
          await requireInbox(p.tx);
          const r = await setAutoAssignRule(ctxOf(req, p), req.params.location_id, {
            mode: req.body.mode,
            teamId: req.body.team_id ?? null,
          });
          return { status: 200, body: { location_id: r.locationId, mode: r.mode, team_id: r.teamId } };
        }),
      ),
  );

  // ---- a person's "available" switch ----------------------------------------------------------------------------------------

  /**
   * The inbox manager sees every recorded switch; anyone else only their own. People not listed are available. Each row
   * carries the person's sign-in address (`display_name`) for a staff caller, null for a service client.
   */
  app.get(
    '/v1/inbox/availability',
    { schema: { response: { 200: listOf(availabilitySchema) } } },
    async (req, reply) => {
      const { tenantId, staff, rows } = await pipeline.run(req, async (p) => {
        await reader(p);
        await requireInbox(p.tx);
        const base = { tenantId: p.principal.tenantId, staff: p.principal.kind === 'membership' };
        if (await p.access.can(MANAGE)) {
          const all = await listAvailability(p.tx);
          return {
            ...base,
            rows: [...all].map(([membership_id, available]) => ({ membership_id, available })),
          };
        }
        const me = memberOf(p);
        return {
          ...base,
          rows: me === null ? [] : [{ membership_id: me, available: await availabilityOf(p.tx, me) }],
        };
      });
      // as the assignable read: after the tenant transaction, a person's sign-in address for a staff caller only; a service
      // client (an API integration) gets null, never an e-mail address
      const names =
        staff && h.staffEmails && rows.length > 0
          ? await h.staffEmails(
              tenantId,
              rows.map((r) => r.membership_id),
            )
          : new Map<string, string | null>();
      return reply.header('cache-control', 'no-store').send({
        data: rows.map((r) => ({ ...r, display_name: names.get(r.membership_id) ?? null })),
      });
    },
  );

  app.put<{ Params: { membership_id: string }; Body: { available: boolean } }>(
    '/v1/inbox/availability/:membership_id',
    {
      schema: {
        body: {
          type: 'object',
          required: ['available'],
          additionalProperties: NOTHING,
          properties: { available: { type: 'boolean' } },
        },
        response: { 200: availabilitySchema },
      },
    },
    async (req, reply) =>
      send(
        reply,
        await pipeline.runWrite(req, async (p) => {
          const own = memberOf(p) === req.params.membership_id;
          // one's own switch with the inbox; anyone else's only as the inbox manager
          if (own) await reader(p);
          else await p.access.require(MANAGE);
          await requireInbox(p.tx);
          await setAvailability(ctxOf(req, p), req.params.membership_id, req.body.available);
          return {
            status: 200,
            body: { membership_id: req.params.membership_id, available: req.body.available },
          };
        }),
      ),
  );
}
