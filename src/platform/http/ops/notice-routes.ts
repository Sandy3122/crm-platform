// The operator console's notices (M17-22, PADR-102), contract api/ops-openapi.yaml (tag Notices). Owner and support (policy
// `notice.read`, `notice.write`). Every route goes through router.route: the session, CSRF on writes and the one permission
// point run first. Making, changing and ending a notice write one activity-log row each in the same platform transaction
// (src/platform/notices through runPlatformAction); the list, one notice and the audience count are reads (no row).
// A notice that asks for the admins' e-mail is armed by the worker's hourly sweep, once per business (the claim row).
import {
  type AudienceInput,
  audienceCount,
  businessNames,
  createNotice,
  editNotice,
  endNotice,
  getNotice,
  listNotices,
  NOTICE_AUDIENCES,
  type NoticeInput,
  NoticeRefused,
  TEXT_MAX,
  TITLE_MAX,
} from '../../notices/index.ts';
import { type OpsContext, OpsProblem, type OpsRouter, type OpsRoutes } from './router.ts';

const idParams = {
  type: 'object',
  required: ['noticeId'],
  properties: { noticeId: { type: 'string', maxLength: 64 } },
} as const;

const audienceProps = {
  audience: { type: 'string', enum: [...NOTICE_AUDIENCES] },
  planCodes: {
    type: 'array',
    maxItems: 50,
    items: { type: 'string', pattern: '^[a-z0-9_]{1,32}$' },
  },
  countryCodes: { type: 'array', maxItems: 250, items: { type: 'string', pattern: '^[A-Z]{2}$' } },
  businessIds: { type: 'array', maxItems: 500, items: { type: 'string', maxLength: 64 } },
} as const;

const noticeBody = {
  type: 'object',
  required: ['title', 'text', 'startsAt', 'endsAt', 'audience', 'reason'],
  additionalProperties: false,
  properties: {
    // the lengths are checked again after trimming, with field codes the console turns into words
    title: { type: 'string', maxLength: TITLE_MAX + 20 },
    text: { type: 'string', maxLength: TEXT_MAX + 200 },
    startsAt: { type: 'string', format: 'date-time' },
    endsAt: { type: 'string', format: 'date-time' },
    ...audienceProps,
    emailAdmins: { type: 'boolean' },
    reason: { type: 'string', maxLength: 64 },
  },
} as const;

interface NoticeBody {
  title: string;
  text: string;
  startsAt: string;
  endsAt: string;
  audience: NoticeInput['audience'];
  planCodes?: string[];
  countryCodes?: string[];
  businessIds?: string[];
  emailAdmins?: boolean;
  reason: string;
}

const inputOf = (b: NoticeBody): NoticeInput => ({
  title: b.title,
  text: b.text,
  startsAt: new Date(b.startsAt),
  endsAt: new Date(b.endsAt),
  audience: b.audience,
  planCodes: b.planCodes,
  countryCodes: b.countryCodes,
  businessIds: b.businessIds,
  emailAdmins: b.emailAdmins === true,
});

/** The notice id of the address; 404 when it is not a uuid (the same answer as an unknown notice). */
const noticeIdOf = (params: unknown): string =>
  String((params as { noticeId?: unknown }).noticeId ?? '').toLowerCase();

/** A refusal of src/platform/notices as the ops answer: 422 with field codes, 409 with one code. */
function refusal(e: unknown): never {
  if (e instanceof NoticeRefused)
    throw new OpsProblem(e.kind === 'invalid' ? 'validation_failed' : 'conflict', { errors: e.errors });
  throw e;
}

// The admins' e-mail is queued by the worker's hourly sweep (`armNoticeMails` per business), never in a save request: a
// save never walks every business. A notice's e-mail therefore goes out within about an hour of its start.
export function opsNoticeRoutes(): OpsRoutes {
  return (router: OpsRouter) => {
    const { db, clock } = router.deps;
    const writeDeps = (ctx: OpsContext) => ({ db, clock, actor: ctx.actor, reasonCode: ctx.reason });

    router.route<never>('GET', '/notices', 'notice.read', {}, async (_req, reply) =>
      reply.send({ items: await listNotices(db, clock.now()) }),
    );

    router.route<never>(
      'GET',
      '/notices/:noticeId',
      'notice.read',
      { schema: { params: idParams } },
      async (req, reply) => {
        const notice = await getNotice(db, noticeIdOf(req.params), clock.now());
        if (!notice) throw new OpsProblem('not_found');
        // the chosen businesses' names, for the edit form (businesses' names only, never their customers)
        return reply.send({ notice, businessNames: await businessNames(db, notice.businessIds) });
      },
    );

    // a read with a body (the chosen businesses' ids can be many): how many businesses the audience reaches now
    router.route<AudienceInput>(
      'POST',
      '/notices/audience-count',
      'notice.read',
      {
        schema: {
          body: {
            type: 'object',
            required: ['audience'],
            additionalProperties: false,
            properties: audienceProps,
          },
        },
      },
      async (req, reply) => reply.send(await audienceCount(db, req.body)),
    );

    router.route<NoticeBody>(
      'POST',
      '/notices',
      'notice.write',
      { schema: { body: noticeBody } },
      async (req, reply, ctx) => {
        const notice = await createNotice(writeDeps(ctx), inputOf(req.body)).catch(refusal);
        return reply.code(201).send({ notice });
      },
    );

    router.route<NoticeBody>(
      'POST',
      '/notices/:noticeId',
      'notice.write',
      { schema: { params: idParams, body: noticeBody } },
      async (req, reply, ctx) => {
        const notice = await editNotice(writeDeps(ctx), noticeIdOf(req.params), inputOf(req.body)).catch(
          refusal,
        );
        if (!notice) throw new OpsProblem('not_found');
        return reply.send({ notice });
      },
    );

    router.route<{ reason: string }>(
      'POST',
      '/notices/:noticeId/end',
      'notice.write',
      {
        schema: {
          params: idParams,
          body: {
            type: 'object',
            required: ['reason'],
            additionalProperties: false,
            properties: { reason: { type: 'string', maxLength: 64 } },
          },
        },
      },
      async (req, reply, ctx) => {
        const notice = await endNotice(writeDeps(ctx), noticeIdOf(req.params)).catch(refusal);
        if (!notice) throw new OpsProblem('not_found');
        return reply.send({ notice });
      },
    );
  };
}
