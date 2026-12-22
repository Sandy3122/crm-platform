// Retention holds on Contacts (M1-08; PADR-029, 042; 05e §2.3). The platform retention component keeps the hold
// and the ledger; this file adds what only the Contact module knows: the Contact row lock, the search flag, the
// change-feed entry with the Contact's version, who may see a held Contact, and which of a person's phones and
// e-mails are theirs alone (a shared family phone is never fingerprinted at erasure).
//
// Rules (tested in test/retention.test.ts and test/retention-api.test.ts):
//  * Placing or releasing a hold needs retention.manage in the Contact's Location. A merged Contact answers 409
//    record_merged, an erased one 410 record_erased.
//  * Placing a hold locks the Contact row first (a merge confirmation locks it too, so the two never cross), marks
//    the Contact's search rows held, and writes `removed_from_scope` to the change feed. Releasing clears the flag
//    and writes `updated`.
//  * A held Contact answers 404 to callers without retention_hold.view; for holders, every read is audited.
import type { FastifyInstance, FastifyRequest } from 'fastify';
import { audit } from '../../platform/audit/index.ts';
import type { Clock } from '../../platform/clock/index.ts';
import { sql, type TenantTx } from '../../platform/db/index.ts';
import { recordChange } from '../../platform/feed/index.ts';
import type { Pipeline, PipelineContext } from '../../platform/http/auth.ts';
import { PROBLEM_CONTENT_TYPE, ProblemError, problemBody } from '../../platform/http/problems.ts';
import { isUuid } from '../../platform/ids.ts';
import type { Grants } from '../../platform/policy/index.ts';
import {
  activeHold,
  HOLD_REASONS,
  type Hold,
  type HoldReason,
  type HoldReleaseReason,
  heldAmong,
  holdHistory,
  placeHold,
  RELEASE_REASONS,
  releaseHold,
} from '../../platform/retention/index.ts';
import { setHeld } from '../../platform/search/index.ts';
import type { WorkRegistry } from '../../platform/work/index.ts';
import { type Actor, type ContactCtx, type ContactRecord, erasedProblem, getContact } from './commands.ts';

const ENTITY = 'contact';
/** what the hold routes need, all in the Contact's Location (deciding on holds means seeing the held Contact) */
const NEEDED = ['retention.manage', 'retention_hold.view', 'contacts.view'] as const;

async function lockContact(
  tx: TenantTx,
  id: string,
  checkedLocationId: string | null | undefined,
): Promise<ContactRecord> {
  const r = isUuid(id)
    ? await tx.db
        .selectFrom('contact.contact')
        .select('id')
        .where('id', '=', id)
        .forUpdate()
        .executeTakeFirst()
    : undefined;
  if (!r) throw new ProblemError('not_found');
  const rec = (await getContact(tx, id)) as ContactRecord;
  // the permission was checked before the lock: a move to another Location in between voids it
  if (checkedLocationId !== undefined && rec.locationId !== checkedLocationId)
    throw new ProblemError('not_found');
  return rec;
}

const statusProblem = (rec: ContactRecord): ProblemError | undefined =>
  rec.status === 'merged'
    ? new ProblemError('record_merged')
    : rec.status === 'erased'
      ? new ProblemError('record_erased')
      : undefined;

/** Place a retention hold on an active Contact (the caller has checked retention.manage). */
export async function placeContactHold(
  c: ContactCtx,
  contactId: string,
  input: { reason: HoldReason; reviewOn: string },
  /** the Location the caller's permission was checked in; a Contact moved meanwhile answers like an unknown one */
  checkedLocationId?: string | null,
): Promise<Hold> {
  const rec = await lockContact(c.tx, contactId, checkedLocationId);
  const problem = statusProblem(rec);
  if (problem) throw problem;
  const hold = await placeHold(
    { tx: c.tx, clock: c.clock, actor: c.actor },
    { entityType: ENTITY, recordId: rec.id, reason: input.reason, reviewOn: input.reviewOn },
  );
  await setHeld(c.tx, c.clock, ENTITY, rec.id, true);
  await recordChange(c.tx, c.registry, c.clock, {
    entityType: ENTITY,
    entityId: rec.id,
    entityVersion: rec.version,
    op: 'removed_from_scope',
    origin: c.origin,
    correlationId: c.actor.correlationId,
  });
  return hold;
}

/** Release the open hold on a Contact (the caller has checked retention.manage). */
export async function releaseContactHold(
  c: ContactCtx,
  contactId: string,
  reason: HoldReleaseReason,
  /** the Location the caller's permission was checked in; a Contact moved meanwhile answers like an unknown one */
  checkedLocationId?: string | null,
): Promise<Hold> {
  const rec = await lockContact(c.tx, contactId, checkedLocationId);
  const problem = statusProblem(rec);
  if (problem) throw problem;
  const hold = await releaseHold(
    { tx: c.tx, clock: c.clock, actor: c.actor },
    { entityType: ENTITY, recordId: rec.id, reason },
  );
  await setHeld(c.tx, c.clock, ENTITY, rec.id, false);
  await recordChange(c.tx, c.registry, c.clock, {
    entityType: ENTITY,
    entityId: rec.id,
    entityVersion: rec.version,
    op: 'updated',
    origin: c.origin,
    correlationId: c.actor.correlationId,
  });
  return hold;
}

/**
 * The retention-hold rule, in one place. A Contact with no active hold passes. A held one:
 *  * `hidden` - left out for every caller, holders included (lists and report names: nothing there is audited);
 *  * `holders` - passes for a caller with retention_hold.view in its Location, nothing recorded;
 *  * `{ audit }` - as `holders`, and the holder's read is audited (ids only).
 */
export type HeldRule = 'hidden' | 'holders' | { audit: Actor };

export async function passesHold(
  tx: TenantTx,
  grants: Grants,
  rec: Pick<ContactRecord, 'id' | 'locationId'>,
  rule: HeldRule,
): Promise<boolean> {
  if (!(await activeHold(tx, ENTITY, rec.id))) return true;
  if (rule === 'hidden') return false;
  if (!grants.has('retention_hold.view', rec.locationId ?? undefined)) return false;
  if (rule !== 'holders')
    await audit(tx, { ...rule.audit, action: 'contact.held_read', entityType: ENTITY, entityId: rec.id });
  return true;
}

/** May this caller see the Contact as far as holds go? (true when it is not held, or the caller may see held ones) */
export async function heldVisibleTo(
  tx: TenantTx,
  grants: Grants,
  rec: Pick<ContactRecord, 'id' | 'locationId'>,
): Promise<boolean> {
  return passesHold(tx, grants, rec, 'holders');
}

/** Of these Contacts, the held ones the caller may NOT see (no retention_hold.view in the Contact's Location). */
export async function heldFrom(
  tx: TenantTx,
  recs: readonly Pick<ContactRecord, 'id' | 'locationId'>[],
  grantsOf: (rec: Pick<ContactRecord, 'id' | 'locationId'>) => Grants,
): Promise<Set<string>> {
  const held = await heldAmong(
    tx,
    ENTITY,
    recs.map((r) => r.id),
  );
  return new Set(
    recs
      .filter((r) => held.has(r.id) && !grantsOf(r).has('retention_hold.view', r.locationId ?? undefined))
      .map((r) => r.id),
  );
}

/**
 * The same by id, for the records of other modules that belong to a Contact (a Deal, a task, a thread): each one's own
 * GET hides it while its Contact is held from the caller.
 */
export async function contactsHeldFrom(
  tx: TenantTx,
  grants: Grants,
  contactIds: readonly (string | null)[],
): Promise<Set<string>> {
  const ids = [...new Set(contactIds.filter((id) => id !== null))];
  if (ids.length === 0) return new Set();
  const recs = await tx.db
    .selectFrom('contact.contact')
    .select(['id', 'location_id as locationId'])
    .where('id', 'in', ids)
    .execute();
  return heldFrom(tx, recs, () => grants);
}

/**
 * The gate every Contact read passes after its own visibility check: a held Contact is unknown (404) to a caller
 * without retention_hold.view in its Location; a holder's read is audited (ids only).
 */
export async function assertHeldVisible(
  tx: TenantTx,
  grants: Grants,
  rec: Pick<ContactRecord, 'id' | 'locationId'>,
  actor: Actor,
): Promise<void> {
  if (!(await passesHold(tx, grants, rec, { audit: actor }))) throw new ProblemError('not_found');
}

/**
 * The person's own phones and e-mails for the erasure fingerprint: the points linked to this Contact and to no
 * other active Contact. A family phone still used by the mother is left out, so erasing the child never blocks
 * re-importing her.
 */
export async function erasureFingerprintValues(
  tx: TenantTx,
  contactId: string,
): Promise<{ phones: string[]; emails: string[] }> {
  if (!isUuid(contactId)) return { phones: [], emails: [] };
  const r = await sql<{ kind: 'phone' | 'email'; value: string }>`
    select p.kind, p.value
      from contact.contact_point_link l
      join contact.contact_point p on p.tenant_id = l.tenant_id and p.id = l.contact_point_id
     where l.contact_id = ${contactId}
       and not exists (
             select 1 from contact.contact_point_link o
               join contact.contact k on k.tenant_id = o.tenant_id and k.id = o.contact_id
              where o.contact_point_id = p.id and o.contact_id <> ${contactId} and k.status = 'active')
     order by p.kind, p.value`.execute(tx.db);
  return {
    phones: r.rows.filter((x) => x.kind === 'phone').map((x) => x.value),
    emails: r.rows.filter((x) => x.kind === 'email').map((x) => x.value),
  };
}

// ---------------------------------------------------------------------------------------------------------
// Routes
// ---------------------------------------------------------------------------------------------------------

const writtenSchema = {
  type: 'object',
  required: ['id', 'version'],
  properties: { id: { type: 'string' }, version: { type: 'integer' } },
} as const;

const holdSchema = {
  type: 'object',
  required: ['id', 'reason', 'review_on', 'placed_at', 'released_at', 'release_reason', 'version'],
  properties: {
    id: { type: 'string' },
    reason: { type: 'string' },
    review_on: { type: 'string' },
    placed_at: { type: 'string' },
    released_at: { type: ['string', 'null'] },
    release_reason: { type: ['string', 'null'] },
    version: { type: 'integer' },
  },
} as const;

export interface RetentionRouteDeps {
  clock: Clock;
  registry: WorkRegistry;
}

export function registerRetentionRoutes(
  app: FastifyInstance,
  pipeline: Pipeline,
  deps: RetentionRouteDeps,
): void {
  const { clock, registry } = deps;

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
  });

  /**
   * The Contact, when the caller holds `permission` in its Location. The permission is checked anywhere first, so a
   * caller without it learns nothing (403); a Contact outside their scope answers like an unknown one (404).
   */
  async function subject(p: PipelineContext, id: string): Promise<ContactRecord> {
    const grants = await p.access.grants();
    if (!NEEDED.every((perm) => grants.hasAny(perm))) throw new ProblemError('forbidden');
    const rec = isUuid(id) ? await getContact(p.tx, id) : undefined;
    if (!rec || !NEEDED.every((perm) => grants.has(perm, rec.locationId ?? undefined)))
      throw new ProblemError('not_found');
    return rec;
  }

  app.post<{ Params: { id: string }; Body: { reason: HoldReason; review_on: string } }>(
    '/v1/contacts/:id/retention-hold',
    {
      schema: {
        body: {
          type: 'object',
          required: ['reason', 'review_on'],
          additionalProperties: false,
          properties: {
            reason: { type: 'string', enum: [...HOLD_REASONS] },
            review_on: { type: 'string', minLength: 10, maxLength: 10 },
          },
        },
        response: { 201: writtenSchema },
      },
    },
    async (req, reply) => {
      const r = await pipeline.runWrite(req, async (p) => {
        const rec = await subject(p, req.params.id);
        const hold = await placeContactHold(
          ctxOf(req, p),
          rec.id,
          { reason: req.body.reason, reviewOn: req.body.review_on },
          rec.locationId,
        );
        return { status: 201, body: { id: hold.id, version: hold.version } };
      });
      if (r.replayed) reply.header('idempotent-replayed', 'true');
      return reply.code(r.status).send(r.body);
    },
  );

  app.post<{ Params: { id: string }; Body: { reason: HoldReleaseReason } }>(
    '/v1/contacts/:id/retention-hold/release',
    {
      schema: {
        body: {
          type: 'object',
          required: ['reason'],
          additionalProperties: false,
          properties: { reason: { type: 'string', enum: [...RELEASE_REASONS] } },
        },
        response: { 200: writtenSchema },
      },
    },
    async (req, reply) => {
      const r = await pipeline.runWrite(req, async (p) => {
        const rec = await subject(p, req.params.id);
        const hold = await releaseContactHold(ctxOf(req, p), rec.id, req.body.reason, rec.locationId);
        return { status: 200, body: { id: hold.id, version: hold.version } };
      });
      if (r.replayed) reply.header('idempotent-replayed', 'true');
      return reply.code(r.status).send(r.body);
    },
  );

  app.get<{ Params: { id: string } }>(
    '/v1/contacts/:id/retention-holds',
    {
      schema: {
        response: {
          200: {
            type: 'object',
            required: ['data'],
            properties: { data: { type: 'array', items: holdSchema } },
          },
        },
      },
    },
    async (req, reply) => {
      const result = await pipeline.run(req, async (p) => {
        const rec = await subject(p, req.params.id);
        // keyed by a Contact: a merged one answers 301 to the survivor's history, an erased one 410 during the lag
        // (then 404), like every other list of a Contact (M1-21)
        if (rec.status === 'erased') throw await erasedProblem(p.tx, clock, rec.id);
        if (rec.status === 'merged') {
          const grants = await p.access.grants();
          const survivor = rec.mergedInto ? await getContact(p.tx, rec.mergedInto) : undefined;
          // a survivor the caller cannot see is not shown: the record answers like one outside their scope. NEEDED
          // includes retention_hold.view in the survivor's Location, which makes a held survivor safe here: do not
          // trim NEEDED without calling heldVisibleTo on the survivor instead.
          if (!survivor || !NEEDED.every((perm) => grants.has(perm, survivor.locationId ?? undefined)))
            throw new ProblemError('not_found');
          return { mergedInto: survivor.id };
        }
        const holds = await holdHistory(p.tx, ENTITY, rec.id);
        return {
          body: {
            data: holds.map((h) => ({
              id: h.id,
              reason: h.reason,
              review_on: h.reviewOn,
              placed_at: h.placedAt.toISOString(),
              released_at: h.releasedAt ? h.releasedAt.toISOString() : null,
              release_reason: h.releaseReason,
              version: h.version,
            })),
          },
        };
      });
      if ('mergedInto' in result)
        return reply
          .code(301)
          .header('location', `/v1/contacts/${result.mergedInto}/retention-holds`)
          .header('cache-control', 'no-store')
          .type(PROBLEM_CONTENT_TYPE)
          .send({ ...problemBody('record_merged', { merged_into: result.mergedInto }), status: 301 });
      return result.body;
    },
  );
}
