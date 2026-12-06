// Contact API (M1-05; PADR-013, 036, 040): list, get, create, update. snake_case names, problem+json errors,
// Idempotency-Key on every create and update, field visibility through the one field catalogue, Location scope
// from the one permission point. Another tenant's id, an unknown id and a malformed id answer the same 404. A merged
// Contact answers 301 (read) or 409 `record_merged` (write); an erased one 410 `record_erased`.
import type { FastifyInstance, FastifyRequest } from 'fastify';
import { audit } from '../../platform/audit/index.ts';
import type { Clock } from '../../platform/clock/index.ts';
import type { EventBus } from '../../platform/events/index.ts';
import {
  catalogueFor,
  type FieldDefinition,
  FieldRejected,
  listFieldDefinitions,
} from '../../platform/fields/index.ts';
import type { Pipeline, PipelineContext } from '../../platform/http/auth.ts';
import { PROBLEM_CONTENT_TYPE, ProblemError, problemBody } from '../../platform/http/problems.ts';
import { isUuid } from '../../platform/ids.ts';
import {
  CONTACT_TIME_PREFERENCES,
  type ContactTimePreference,
  type ContactTimeRecord,
  getContactTimePreference,
  setContactTimePreference,
  tenantDefaultPreference,
} from '../../platform/messaging/contact-time.ts';
import {
  activeBreakGlassGrant,
  type BreakGlassAlert,
  claimUseAlert,
  type Grants,
  type PermissionCatalogue,
} from '../../platform/policy/index.ts';
import { treatedAmong, treatingScopeOf } from '../../platform/relationship/index.ts';
import type { WorkRegistry } from '../../platform/work/index.ts';
import {
  addContactPoint,
  type ContactChangeHook,
  type ContactCtx,
  type ContactPointView,
  type ContactRecord,
  createContact,
  getContact,
  listContactPointsFor,
  listContacts,
  lockContactShared,
  projectCustomValues,
  StaleVersion,
  erasedProblem as sharedErasedProblem,
  updateContact,
} from './commands.ts';
import { ordinaryReach } from './reach.ts';
import { minorStatus } from './relationships.ts';
import { assertHeldVisible, heldVisibleTo } from './retention.ts';

const DEFAULT_LIMIT = 50;

const pointSchema = {
  type: 'object',
  required: ['id', 'kind', 'value', 'display', 'primary', 'shared'],
  properties: {
    id: { type: 'string' },
    kind: { type: 'string' },
    value: { type: 'string' },
    display: { type: 'string' },
    primary: { type: 'boolean' },
    shared: { type: 'boolean' },
  },
} as const;

const contactSchema = {
  type: 'object',
  required: [
    'id',
    'name',
    'date_of_birth',
    'is_minor',
    'preferred_language',
    'location_id',
    'contact_points',
    'custom_fields',
    'version',
  ],
  properties: {
    id: { type: 'string' },
    name: { type: 'string' },
    date_of_birth: { type: ['string', 'null'] },
    is_minor: { type: ['boolean', 'null'] },
    preferred_language: { type: ['string', 'null'] },
    location_id: { type: ['string', 'null'] },
    contact_points: { type: 'array', items: pointSchema },
    custom_fields: { type: 'object', additionalProperties: true },
    version: { type: 'integer' },
  },
} as const;

/** What a write returns and the idempotency store keeps: identifiers only, never data shaped by a viewer's fields. */
const writtenSchema = {
  type: 'object',
  required: ['id', 'version'],
  properties: { id: { type: 'string' }, version: { type: 'integer' } },
} as const;

const fieldBody = {
  name: { type: 'string', minLength: 1, maxLength: 200 },
  date_of_birth: { type: ['string', 'null'], maxLength: 10 },
  preferred_language: { type: ['string', 'null'], maxLength: 20 },
  location_id: { type: ['string', 'null'], maxLength: 36 },
  custom_fields: { type: 'object', maxProperties: 100, additionalProperties: true },
} as const;

interface CreateBody {
  name: string;
  date_of_birth?: string | null;
  preferred_language?: string | null;
  location_id?: string | null;
  custom_fields?: Record<string, unknown>;
  contact_points?: { kind: 'phone' | 'email'; value: string; primary?: boolean }[];
}

interface UpdateBody {
  name?: string;
  date_of_birth?: string | null;
  preferred_language?: string | null;
  location_id?: string | null;
  custom_fields?: Record<string, unknown>;
}

const bad = (field: string, code: string): never => {
  throw new ProblemError('bad_request', { errors: [{ field, code }] });
};

function decodeCursor(cursor: string): string {
  const id = Buffer.from(cursor, 'base64url').toString('utf8');
  if (!isUuid(id)) return bad('cursor', 'invalid');
  return id;
}

export interface ContactRouteDeps {
  clock: Clock;
  registry: WorkRegistry;
  permissions: PermissionCatalogue;
  /** where a created Contact publishes `contact.created` (M6-22); without it, no event and no workflow run */
  bus?: EventBus;
  /** told (after commit) when a Contact is read through a break-glass grant; the composition root passes the real one */
  breakGlassAlert?: BreakGlassAlert;
  /** run in the update's transaction after a rename or a Location change (the Lead search rows, M8 gap 2) */
  changeHooks?: ContactChangeHook[];
}

export function registerContactRoutes(
  app: FastifyInstance,
  pipeline: Pipeline,
  deps: ContactRouteDeps,
): void {
  const { clock, registry, permissions, breakGlassAlert } = deps;

  const ctxOf = (req: FastifyRequest, p: PipelineContext): ContactCtx => ({
    tx: p.tx,
    clock,
    registry,
    actor: {
      actorType: p.principal.kind === 'membership' ? 'membership' : 'service_client',
      actorId: p.principal.id,
      correlationId: req.id,
    },
    origin: p.principal.kind === 'membership' ? 'user' : 'integration',
    ...(deps.bus ? { events: { bus: deps.bus } } : {}),
  });

  /**
   * `viewOf(record)` are the grants this record's fields are read with: the caller's own, plus - for a record the caller
   * treats (M2-08) - their treating-scope grants as if tenant-wide (the record is already known to be treated).
   */
  async function present(
    p: PipelineContext,
    defs: FieldDefinition[],
    records: ContactRecord[],
    viewOf?: (r: ContactRecord) => Grants,
  ): Promise<ReturnType<typeof one>[]> {
    const grants = await p.access.grants();
    const catalogue = await catalogueFor(p.tx, permissions, 'contact');
    const points = await listContactPointsFor(p.tx, records);
    const minors = await minorStatus(p.tx, clock, records);
    return records.map((r) =>
      one(
        r,
        points.get(r.id) ?? [],
        minors.get(r.id) ?? null,
        defs,
        projectCustomValues(defs, { grants: viewOf ? viewOf(r) : grants, catalogue }, r.customValues),
      ),
    );
  }

  function one(
    r: ContactRecord,
    points: ContactPointView[],
    isMinor: boolean | null,
    defs: FieldDefinition[],
    custom: Record<string, unknown>,
  ) {
    const byId = new Map(defs.map((d) => [d.id, d.key]));
    return {
      id: r.id,
      name: r.name,
      date_of_birth: r.dateOfBirth,
      // derived from date_of_birth: if a caller can ever be denied the date of birth, this must be omitted with it
      is_minor: isMinor,
      preferred_language: r.preferredLanguage,
      location_id: r.locationId,
      contact_points: points.map((x) => ({
        id: x.id,
        kind: x.kind,
        value: x.value,
        display: x.display,
        primary: x.isPrimary,
        shared: x.shared,
      })),
      custom_fields: Object.fromEntries(Object.entries(custom).map(([id, v]) => [byId.get(id) ?? id, v])),
      version: r.version,
    };
  }

  /** The caller's custom values by field key -> by definition id; an unknown key is refused without echoing it. */
  function customByDefinition(defs: FieldDefinition[], given: Record<string, unknown> | undefined) {
    const byKey = new Map(defs.map((d) => [d.key, d.id]));
    const out: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(given ?? {})) {
      const id = byKey.get(k);
      if (!id) return bad('custom_fields', 'unknown_key');
      out[id] = v;
    }
    return out;
  }

  const mapField = (e: unknown): never => {
    if (e instanceof FieldRejected) return bad('custom_fields', e.code);
    throw e;
  };

  /**
   * May the caller see this Contact, and through which door? A Location (or tenant) grant of `contacts.view`, or the
   * treating scope: the Contact has a valid relationship with a Resource linked to the caller's Membership (M2-08).
   * `treated` is true when the relationship holds, also when a Location grant already covers the Contact (the union).
   * A caller whose Membership has no linked Resource treats nobody: fail closed, the same answer as any other
   * Contact outside their reach.
   */
  async function reach(
    p: PipelineContext,
    rec: ContactRecord,
    /** a read of the one Contact itself may also go through a break-glass grant; a write or a survivor never does */
    opts: { read?: boolean } = {},
  ): Promise<{
    visible: boolean;
    treated: boolean;
    /** set only when the grant is the ONLY reason the caller may see this Contact */
    breakGlassGrantId?: string;
    /** the grants this record's FIELDS are read with */
    grants: Grants;
    /** the grants the retention-hold check uses (a break-glass read never lifts treating-scope rights there) */
    heldGrants: Grants;
  }> {
    const grants = await p.access.grants();
    const { byScope, treated } = await ordinaryReach(p.tx, clock, grants, p.principal, rec);
    if (byScope || treated) {
      const view = treated ? grants.asTreating() : grants;
      return { visible: true, treated, grants: view, heldGrants: view };
    }
    // the third door (M2-09): an unexpired, unrevoked break-glass grant for exactly this Contact. Its fields are read
    // with the caller's treating grants lifted, as for a patient they treat; the retention-hold check uses the plain
    // grants. The permission itself is checked at access time too: taking `break_glass.use` away closes every open grant.
    if (opts.read && p.principal.kind === 'membership' && grants.has('break_glass.use')) {
      const grant = await activeBreakGlassGrant(p.tx, p.principal.id, rec.id, clock.now());
      if (grant)
        return {
          visible: true,
          treated: false,
          breakGlassGrantId: grant.id,
          grants: grants.asTreating(),
          heldGrants: grants,
        };
    }
    return { visible: false, treated: false, grants, heldGrants: grants };
  }

  /** What the caller may do with this Contact; a Contact outside their scope answers like an unknown one. */
  async function visible(
    p: PipelineContext,
    id: string,
    correlationId: string,
    opts: { read?: boolean } = {},
  ): Promise<ContactRecord & { viewGrants: Grants; breakGlassGrantId?: string }> {
    const grants = await p.access.grants();
    if (!grants.hasAny('contacts.view') && !grants.hasTreating('contacts.view'))
      throw new ProblemError('forbidden');
    if (!isUuid(id)) throw new ProblemError('not_found');
    const rec = await getContact(p.tx, id);
    if (!rec) throw new ProblemError('not_found');
    const r = await reach(p, rec, opts);
    if (!r.visible) throw new ProblemError('not_found');
    await assertHeldVisible(p.tx, r.heldGrants, rec, {
      actorType: p.principal.kind === 'membership' ? 'membership' : 'service_client',
      actorId: p.principal.id,
      correlationId,
    });
    return {
      ...rec,
      viewGrants: r.grants,
      ...(r.breakGlassGrantId ? { breakGlassGrantId: r.breakGlassGrantId } : {}),
    };
  }

  /** The survivor's id is only shown when the caller may see the survivor too. */
  async function survivorFor(p: PipelineContext, rec: ContactRecord): Promise<string | undefined> {
    if (!rec.mergedInto) return undefined;
    const survivor = await getContact(p.tx, rec.mergedInto);
    if (!survivor) return undefined;
    const r = await reach(p, survivor);
    if (!r.visible) return undefined;
    // a held survivor is unknown to a caller without retention_hold.view: no redirect, no merged_into
    if (!(await heldVisibleTo(p.tx, r.heldGrants, survivor))) return undefined;
    return survivor.id;
  }

  async function assertActive(p: PipelineContext, rec: ContactRecord): Promise<void> {
    if (rec.status === 'merged') {
      const mergedInto = await survivorFor(p, rec);
      throw new ProblemError('record_merged', mergedInto ? { merged_into: mergedInto } : undefined);
    }
    if (rec.status === 'erased') throw await erasedProblem(p, rec);
  }

  /** 410 while the live ledger keeps the id (the erasure lag), then the id answers like an unknown one (PADR-029). */
  const erasedProblem = (p: PipelineContext, rec: ContactRecord): Promise<ProblemError> =>
    sharedErasedProblem(p.tx, clock, rec.id);

  app.get<{ Querystring: { limit?: number; cursor?: string; tag?: string; without_tag?: string } }>(
    '/v1/contacts',
    {
      schema: {
        querystring: {
          type: 'object',
          additionalProperties: false,
          properties: {
            limit: { type: 'integer', minimum: 1, maximum: 200, default: DEFAULT_LIMIT },
            cursor: { type: 'string', minLength: 1, maxLength: 200 },
            // the tag filter (PADR-086 point 8): the id only, never a label, so no tenant text goes in a URL. A tag
            // this tenant does not have answers like an empty list, the same as an id that does not exist.
            tag: { type: 'string', format: 'uuid' },
            without_tag: { type: 'string', format: 'uuid' },
          },
        },
        response: {
          200: {
            type: 'object',
            required: ['data', 'next_cursor'],
            properties: {
              data: { type: 'array', items: contactSchema },
              next_cursor: { type: ['string', 'null'] },
            },
          },
        },
      },
    },
    async (req) => {
      const limit = req.query.limit ?? DEFAULT_LIMIT;
      return pipeline.run(req, async (p) => {
        const grants = await p.access.grants();
        const scope = grants.locations('contacts.view');
        // the treating scope (M2-08): the Contacts of the Resources linked to this Membership, anywhere in the tenant
        const own = treatingScopeOf(grants, p.principal, 'contacts.view');
        const treating = own ? { membershipId: own.membershipId, now: clock.now() } : null;
        if (scope === 'none' && !treating) throw new ProblemError('forbidden');
        const after = req.query.cursor === undefined ? undefined : decodeCursor(req.query.cursor);
        const rows = await listContacts(p.tx, {
          ...(after ? { after } : {}),
          limit: limit + 1,
          locations: scope === 'all' ? 'all' : scope === 'none' ? [] : scope.locationIds,
          treating,
          ...(req.query.tag ? { tag: req.query.tag } : {}),
          ...(req.query.without_tag ? { withoutTag: req.query.without_tag } : {}),
        });
        const page = rows.slice(0, limit);
        const defs = await listFieldDefinitions(p.tx, 'contact');
        const last = page.at(-1);
        // fields: a Contact the caller treats is read with the treating grants too (the page's ids, one query)
        const treated = new Set<string>();
        if (own && page.length > 0)
          for (const id of await treatedAmong(
            p.tx,
            own.membershipId,
            page.map((c) => c.id),
            clock.now(),
          ))
            treated.add(id);
        const asTreating = grants.asTreating();
        return {
          data: await present(p, defs, page, (r) => (treated.has(r.id) ? asTreating : grants)),
          next_cursor: rows.length > limit && last ? Buffer.from(last.id).toString('base64url') : null,
        };
      });
    },
  );

  app.get<{ Params: { id: string } }>(
    '/v1/contacts/:id',
    { schema: { response: { 200: contactSchema } } },
    async (req, reply) => {
      const result = await pipeline.run(req, async (p) => {
        const rec = await visible(p, req.params.id, req.id, { read: true });
        // A read through a break-glass grant is audited EVERY time (ids only), and alerts at most once per interval. It
        // is written before the status answers below: a merged Contact that redirects is still a read of the grant. (An
        // answer that throws - an erased Contact, a survivor the caller cannot see - rolls the audit row back with it:
        // nothing about the person was returned.)
        let viaGrant: { grantId: string; alert: boolean } | undefined;
        if (rec.breakGlassGrantId) {
          await audit(p.tx, {
            actorType: 'membership',
            actorId: p.principal.id,
            action: 'contact.break_glass_read',
            entityType: 'contact',
            entityId: rec.id,
            correlationId: req.id,
            data: { grant_id: rec.breakGlassGrantId },
          });
          viaGrant = {
            grantId: rec.breakGlassGrantId,
            alert: await claimUseAlert(p.tx, rec.breakGlassGrantId, clock),
          };
        }
        const via = viaGrant ? { viaGrant, tenantId: p.tx.tenantId } : {};
        if (rec.status === 'erased') throw await erasedProblem(p, rec);
        if (rec.status === 'merged') {
          const mergedInto = await survivorFor(p, rec);
          // a survivor the caller cannot see is not shown: the record answers like one outside their scope
          if (!mergedInto) throw new ProblemError('not_found');
          return { mergedInto, ...via };
        }
        const defs = await listFieldDefinitions(p.tx, 'contact');
        const body = (await present(p, defs, [rec], () => rec.viewGrants))[0];
        return { body, version: rec.version, ...via };
      });
      // after the commit: a rolled-back read never alerts
      if ('viaGrant' in result && result.viaGrant?.alert)
        breakGlassAlert?.used({
          grantId: result.viaGrant.grantId,
          tenantId: result.tenantId,
          correlationId: String(req.id),
        });
      // a record opened through a grant is never kept by a browser or a proxy
      if ('viaGrant' in result && result.viaGrant) reply.header('cache-control', 'no-store');
      if ('mergedInto' in result) {
        // a redirect to the survivor; the body says why (the code is stable, the Location header is the way on)
        return reply
          .code(301)
          .header('location', `/v1/contacts/${result.mergedInto}`)
          .header('cache-control', 'no-store')
          .type(PROBLEM_CONTENT_TYPE)
          .send({ ...problemBody('record_merged', { merged_into: result.mergedInto }), status: 301 });
      }
      // the version is the strong ETag; send it back as If-Match on PATCH
      reply.header('etag', `"${result.version}"`);
      return result.body;
    },
  );

  app.post<{ Body: CreateBody }>(
    '/v1/contacts',
    {
      schema: {
        body: {
          type: 'object',
          required: ['name'],
          additionalProperties: false,
          properties: {
            ...fieldBody,
            contact_points: {
              type: 'array',
              maxItems: 20,
              items: {
                type: 'object',
                required: ['kind', 'value'],
                additionalProperties: false,
                properties: {
                  kind: { type: 'string', enum: ['phone', 'email'] },
                  value: { type: 'string', minLength: 1, maxLength: 320 },
                  primary: { type: 'boolean' },
                },
              },
            },
          },
        },
        response: { 201: writtenSchema },
      },
    },
    async (req, reply) => {
      const r = await pipeline.runWrite(req, async (p) => {
        const b = req.body;
        await p.access.require('contacts.manage', b.location_id ?? undefined);
        const defs = await listFieldDefinitions(p.tx, 'contact');
        const c = ctxOf(req, p);
        const grants = await p.access.grants();
        const catalogue = await catalogueFor(p.tx, permissions, 'contact');
        const changes = customByDefinition(defs, b.custom_fields);
        try {
          const rec = await createContact(c, {
            name: b.name,
            ...(b.date_of_birth ? { dateOfBirth: b.date_of_birth } : {}),
            ...(b.preferred_language ? { preferredLanguage: b.preferred_language } : {}),
            ...(b.location_id ? { locationId: b.location_id } : {}),
            ...(Object.keys(changes).length > 0 ? { custom: { changes, grants, catalogue } } : {}),
          });
          for (const pt of b.contact_points ?? []) {
            await addContactPoint(c, rec.id, {
              kind: pt.kind,
              value: pt.value,
              ...(pt.primary ? { primary: true } : {}),
            });
          }
          const fresh = (await getContact(p.tx, rec.id)) as ContactRecord;
          return { status: 201, body: { id: fresh.id, version: fresh.version } };
        } catch (e) {
          return mapField(e);
        }
      });
      if (r.replayed) reply.header('idempotent-replayed', 'true');
      return reply.code(r.status).header('location', `/v1/contacts/${r.body.id}`).send(r.body);
    },
  );

  app.patch<{ Params: { id: string }; Body: UpdateBody }>(
    '/v1/contacts/:id',
    {
      schema: {
        body: {
          type: 'object',
          additionalProperties: false,
          minProperties: 1,
          properties: { ...fieldBody },
        },
        response: { 200: writtenSchema },
      },
    },
    async (req, reply) => {
      let r: Awaited<ReturnType<typeof pipeline.runWrite<{ id: string; version: number }>>>;
      try {
        r = await pipeline.runWrite(req, async (p) => {
          const cur = await visible(p, req.params.id, req.id);
          await p.access.require('contacts.manage', cur.locationId ?? undefined);
          await assertActive(p, cur);
          // PADR-013: the version is a strong ETag and If-Match is required (428 when missing, 412 when stale)
          const match = /^"(\d{1,9})"$/.exec(String(req.headers['if-match'] ?? ''));
          if (!req.headers['if-match']) throw new ProblemError('precondition_required');
          if (!match) return bad('if-match', 'invalid');
          const b = req.body;
          if (b.location_id !== undefined)
            await p.access.require('contacts.manage', b.location_id ?? undefined);
          const defs = await listFieldDefinitions(p.tx, 'contact');
          const grants = await p.access.grants();
          const catalogue = await catalogueFor(p.tx, permissions, 'contact');
          const changes = customByDefinition(defs, b.custom_fields);
          try {
            await updateContact(
              ctxOf(req, p),
              cur.id,
              {
                ...(b.name !== undefined ? { name: b.name } : {}),
                ...(b.date_of_birth !== undefined ? { dateOfBirth: b.date_of_birth } : {}),
                ...(b.preferred_language !== undefined ? { preferredLanguage: b.preferred_language } : {}),
                ...(b.location_id !== undefined ? { locationId: b.location_id } : {}),
                ...(b.custom_fields ? { custom: { changes, grants, catalogue } } : {}),
                expectedVersion: Number(match[1]),
              },
              deps.changeHooks ? { changeHooks: deps.changeHooks } : {},
            );
            const fresh = (await getContact(p.tx, cur.id)) as ContactRecord;
            return { status: 200, body: { id: fresh.id, version: fresh.version } };
          } catch (e) {
            return mapField(e);
          }
        });
      } catch (e) {
        if (e instanceof StaleVersion) {
          return reply
            .code(412)
            .header('etag', `"${e.current}"`)
            .header('cache-control', 'no-store')
            .type(PROBLEM_CONTENT_TYPE)
            .send(problemBody('precondition_failed'));
        }
        throw e;
      }
      if (r.replayed) reply.header('idempotent-replayed', 'true');
      return reply.code(r.status).send(r.body);
    },
  );

  // ---- the contact-time preference (M4-10; PADR-035) ----------------------------------------------------------------
  // The window deferrable messages to this person wait for. Read with contacts.view (the same doors as the Contact),
  // written with contacts.manage in the Contact's Location. `preference` null = follows the tenant default.
  const contactTimeSchema = {
    type: 'object',
    required: ['contact_id', 'preference', 'effective', 'updated_at'],
    properties: {
      contact_id: { type: 'string' },
      preference: { type: ['string', 'null'] },
      effective: { type: 'string' },
      updated_at: { type: ['string', 'null'] },
    },
  } as const;
  const presentContactTime = async (p: PipelineContext, r: ContactTimeRecord) => ({
    contact_id: r.contactId,
    preference: r.preference ?? null,
    effective: r.preference ?? (await tenantDefaultPreference(p.tx)),
    updated_at: r.updatedAt ? new Date(r.updatedAt).toISOString() : null,
  });

  app.get<{ Params: { id: string } }>(
    '/v1/contacts/:id/contact-time',
    { schema: { response: { 200: contactTimeSchema } } },
    async (req, reply) => {
      const result = await pipeline.run(req, async (p) => {
        const rec = await visible(p, req.params.id, req.id);
        if (rec.status === 'erased') throw await erasedProblem(p, rec);
        if (rec.status === 'merged') {
          // as for the Contact itself: a redirect to the survivor's preference, or 404 when the survivor is not visible
          const mergedInto = await survivorFor(p, rec);
          if (!mergedInto) throw new ProblemError('not_found');
          return { mergedInto };
        }
        return { body: await presentContactTime(p, await getContactTimePreference(p.tx, rec.id)) };
      });
      if ('mergedInto' in result)
        return reply
          .code(301)
          .header('location', `/v1/contacts/${result.mergedInto}/contact-time`)
          .header('cache-control', 'no-store')
          .type(PROBLEM_CONTENT_TYPE)
          .send({ ...problemBody('record_merged', { merged_into: result.mergedInto }), status: 301 });
      return reply.header('cache-control', 'no-store').send(result.body);
    },
  );

  app.put<{ Params: { id: string }; Body: { preference: ContactTimePreference | null } }>(
    '/v1/contacts/:id/contact-time',
    {
      schema: {
        body: {
          type: 'object',
          required: ['preference'],
          additionalProperties: false,
          properties: { preference: { anyOf: [{ enum: [...CONTACT_TIME_PREFERENCES] }, { type: 'null' }] } },
        },
        response: { 200: contactTimeSchema },
      },
    },
    async (req, reply) => {
      const r = await pipeline.runWrite(req, async (p) => {
        const cur = await visible(p, req.params.id, req.id);
        await p.access.require('contacts.manage', cur.locationId ?? undefined);
        await assertActive(p, cur);
        // a share lock on the Contact until commit: an erasure or a merge (which lock it exclusively) waits for this
        // write, so a preference is never written for a Contact that is being erased or merged away
        await lockContactShared({ tx: p.tx, clock }, cur.id);
        const member = p.principal.kind === 'membership';
        const saved = await setContactTimePreference(
          p.tx,
          clock,
          cur.id,
          req.body.preference,
          member ? p.principal.id : null,
        );
        await audit(p.tx, {
          actorType: member ? 'membership' : 'service_client',
          actorId: p.principal.id,
          action: 'contact.contact_time_set',
          entityType: 'contact',
          entityId: cur.id,
          correlationId: req.id,
          data: { time_window: req.body.preference ?? 'default' },
        });
        return { status: 200, body: await presentContactTime(p, saved) };
      });
      if (r.replayed) reply.header('idempotent-replayed', 'true');
      return reply.code(r.status).header('cache-control', 'no-store').send(r.body);
    },
  );
}
