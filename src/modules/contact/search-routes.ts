// Search API (M3-01; PADR-013 Stage 11 note 05a:393, PADR-040, 053): POST /v1/search. The search text travels in
// the JSON body only (never the URL, never a log line); read-only, so no Idempotency-Key; at most 50 per page with
// an opaque cursor and no totals. Results are references to tell people apart: { id, name, location_id, date_of_birth, phone_last4 } (what the list shows the same caller). Contacts,
// and (M8-09) Companies and Leads through the presenters their modules register (`SearchEntity`, by name only);
// another entity type is 400 until its presenter exists. Candidates come from the one search layer
// with the caller's own reach (Location scope and the treating-doctor scope); each is then re-checked against the
// Contact itself, so a stale search row never shows an erased, merged or moved-away Contact.
import type { FastifyInstance, FastifyRequest } from 'fastify';
import type { Clock } from '../../platform/clock/index.ts';
import type { TenantTx } from '../../platform/db/index.ts';
import { catalogueFor, catalogueId } from '../../platform/fields/index.ts';
import type { Pipeline, PipelineContext, Principal } from '../../platform/http/auth.ts';
import { ProblemError } from '../../platform/http/problems.ts';
import type { RateLimiter } from '../../platform/http/rate-limit.ts';
import { isUuid } from '../../platform/ids.ts';
import type { Grants, LocationFilter, PermissionCatalogue } from '../../platform/policy/index.ts';
import { treatedAmong, treatingScopeOf } from '../../platform/relationship/index.ts';
import { heldAmong } from '../../platform/retention/index.ts';
import {
  type Candidate,
  findCandidates,
  MAX_PAGE,
  queryKindOf,
  type SearchQueryKind,
  SearchQueryRejected,
  type SearchTelemetry,
  type Viewer,
  viewerFor,
} from '../../platform/search/index.ts';
import { type ContactPointView, type ContactRecord, getContacts, listContactPointsFor } from './commands.ts';

interface SearchBody {
  entity_type: string;
  name?: string;
  phone?: string;
  external_ref?: string;
  /** the clinic (or other scope) the reference belongs to: the same PIN at two clinics is two people (PADR-015) */
  external_ref_scope?: string;
  /** words of searchable free text (custom fields flagged searchable, in the tiers the caller holds) */
  text?: string;
  /** a named-field filter: one custom field (its definition id) and the exact value (403 when the field is hidden) */
  field_id?: string;
  field_value?: string;
  limit?: number;
  cursor?: string;
}

export const resultSchema = {
  type: 'object',
  required: ['id', 'name', 'location_id', 'date_of_birth', 'phone_last4'],
  properties: {
    id: { type: 'string' },
    name: { type: 'string' },
    location_id: { type: ['string', 'null'] },
    date_of_birth: { type: ['string', 'null'] },
    phone_last4: { type: ['string', 'null'] },
    // M8-09, only on Company and Lead results (a Contact result is unchanged)
    entity_type: { type: 'string' },
    contact_id: { type: 'string' },
    stage_id: { type: 'string' },
    outcome: { type: 'string' },
  },
} as const;

export const bad = (field: string, code: string): never => {
  throw new ProblemError('bad_request', { errors: [{ field, code }] });
};

/** The search layer's refusal, as a fixed field and code; the text the caller sent is never echoed. */
export function rejected(e: SearchQueryRejected): never {
  switch (e.message) {
    case 'no search term':
      return bad('request', 'no_term');
    case 'name too short':
      return bad('name', 'too_short');
    case 'no name word':
      return bad('name', 'invalid');
    case 'phone too short':
      return bad('phone', 'too_short');
    case 'text too short':
      return bad('text', 'too_short');
    case 'bad cursor':
      return bad('cursor', 'invalid');
    default:
      return bad('request', 'invalid');
  }
}

/**
 * The cursor is opaque: the last candidate's rank and id (`<rank>:<id>`, base64url). Ranked pages (a name query) order
 * by rank, then id, so the cursor must carry both or pages would skip or repeat (M8-03).
 */
export function encodeCursor(c: { recordId: string; score: number }): string {
  return Buffer.from(`${c.score}:${c.recordId}`).toString('base64url');
}

export function decodeCursor(cursor: string): { recordId: string; score: number } {
  const raw = Buffer.from(cursor, 'base64url').toString('utf8');
  const at = raw.indexOf(':');
  const score = at < 0 ? 0 : Number(raw.slice(0, at));
  const recordId = at < 0 ? raw : raw.slice(at + 1);
  if (!isUuid(recordId) || !Number.isFinite(score) || score < 0) return bad('cursor', 'invalid');
  return { recordId, score };
}

/**
 * One result: the same two hints GET /v1/contacts shows this caller for this Contact (date_of_birth is returned there
 * unconditionally: if it ever becomes permission-gated there, gate it here the same way).
 */
export function searchResultOf(r: ContactRecord, pts: ContactPointView[]) {
  const phone = pts.find((x) => x.kind === 'phone' && x.isPrimary) ?? pts.find((x) => x.kind === 'phone');
  const last4 = phone ? phone.value.replace(/\D/g, '').slice(-4) : '';
  return {
    id: r.id,
    name: r.name,
    location_id: r.locationId,
    date_of_birth: r.dateOfBirth,
    phone_last4: last4.length > 0 ? last4 : null,
  };
}

/** The default phone countries of the tenant's Locations (M8-05): a local format is read with each of them. */
async function phoneCountriesOfTenant(tx: TenantTx): Promise<string[]> {
  const rows = await tx.db.selectFrom('platform.location').select('phone_country').distinct().execute();
  return rows.map((r) => r.phone_country).filter((c): c is string => typeof c === 'string' && c.length === 2);
}

/**
 * The re-check every search output runs (the result page and the autocomplete): each candidate against the Contact
 * itself, in candidate order. A stale row never shows an erased, merged, held or out-of-reach Contact (like the list's
 * `notHeld`: a held Contact is never returned, whatever the index row says).
 */
export async function visibleCandidates(
  tx: TenantTx,
  candidates: Candidate[],
  reach: { scope: LocationFilter; own: { membershipId: string } | null; now: Date },
): Promise<ContactRecord[]> {
  const { scope, own, now } = reach;
  const ids = candidates.map((c) => c.recordId);
  const records = new Map((await getContacts(tx, ids)).map((r) => [r.id, r]));
  const treated = new Set(own ? await treatedAmong(tx, own.membershipId, ids, now) : []);
  const held = await heldAmong(tx, 'contact', ids);
  const inScope = (locationId: string | null) =>
    scope === 'all' || (scope !== 'none' && locationId !== null && scope.locationIds.includes(locationId));
  const out: ContactRecord[] = [];
  for (const id of ids) {
    const r = records.get(id);
    if (r?.status !== 'active' || held.has(r.id)) continue;
    if (!inScope(r.locationId) && !treated.has(r.id)) continue;
    out.push(r);
  }
  return out;
}

/**
 * One search by the caller (M8-08): the per-user bucket of the one rate limiter, shared by every search route. A 429
 * `rate_limited` with Retry-After when the caller has used their searches for the minute; nobody else is slowed.
 */
export function spendSearch(limiter: RateLimiter | undefined, principal: Principal): void {
  limiter?.search(principal.tenantId, principal.id);
}

/**
 * EVERY search route runs its handler through this instead of `pipeline.run`, so both limits are taken in one
 * place and the concurrency slot is always given back (M8-12 review, medium M1):
 *  - the caller's per-minute bucket (`spendSearch`), charged first, so a caller who is out of searches never takes
 *    a slot;
 *  - one of the tenant's concurrent-search slots, released in a `finally` however the handler ends.
 *
 * A route that charged the bucket and forgot the slot would leave this copy's database pool unprotected; a route
 * that took a slot and forgot to release it would lock its whole tenant out of searching, one request at a time.
 * Neither can happen from here. The slot is taken INSIDE the pipeline, because the tenant is only known once the
 * caller is authenticated, and released outside it, after the transaction has ended.
 */
export async function runSearch<T>(
  pipeline: Pipeline,
  limiter: RateLimiter | undefined,
  req: FastifyRequest,
  fn: (ctx: PipelineContext) => Promise<T>,
): Promise<T> {
  let release: () => void = () => undefined;
  try {
    return await pipeline.run(req, async (ctx) => {
      release = beginSearch(limiter, ctx.principal);
      return fn(ctx);
    });
  } finally {
    release();
  }
}

/**
 * The start of one search: the per-minute bucket and one concurrent-search slot. Exported for `runSearch` and for
 * a test that drives the two limits directly; a route uses `runSearch`.
 */
export function beginSearch(limiter: RateLimiter | undefined, principal: Principal): () => void {
  spendSearch(limiter, principal); // the bucket first: a caller out of searches never takes a slot
  return limiter ? limiter.searchSlot(principal.tenantId) : () => undefined;
}

/** One result of POST /v1/search for another entity type: the SearchResult shape, the Contact fields null. */
export interface SearchHit {
  id: string;
  name: string;
  location_id: string | null;
  date_of_birth: null;
  phone_last4: null;
  entity_type: string;
  /** a Lead's Contact */
  contact_id?: string;
  stage_id?: string;
  outcome?: string;
}

/**
 * Another module's records in POST /v1/search (M8-09). The owning module builds it and the composition root passes it
 * in (this module never imports them). Search by `name` only for now.
 */
export interface SearchEntity {
  /** the `entity_type` value the caller sends, and the type of the module's search rows */
  entityType: string;
  /** the door of the type's own list route: false answers 403, not an empty page */
  mayView(grants: Grants): boolean;
  /** the reach the search layer applies inside its query */
  viewer(grants: Grants): Viewer;
  /** a second Location reach each row must meet inside the query (a Lead's Contact), when the type has one */
  alsoContactIn?(grants: Grants): LocationFilter;
  /** each candidate re-checked against the record (active, in reach, not held); kept in the candidates' order */
  present(tx: TenantTx, grants: Grants, ids: string[]): Promise<SearchHit[]>;
  /**
   * The type's held records in POST /v1/search/held (M8 gap 3), when it has any: the door (false answers 403), the
   * reach inside the query, the second reach (a Lead's Contact, where `retention_hold.view` is asked), and the re-check
   * (held, active, in reach); kept in the candidates' order.
   */
  held?: {
    mayView(grants: Grants): boolean;
    viewer(grants: Grants): Viewer;
    alsoContactIn?(grants: Grants): LocationFilter;
    present(tx: TenantTx, grants: Grants, ids: string[]): Promise<SearchHit[]>;
  };
}

/** At most this many candidate batches are read for one page (a guard against a caller whose reach hides nearly all). */
export const MAX_BATCHES = 40;

/** The whole page (all its batches) stops after this long: each batch has its own 5 s statement timeout, so 40 of them must not stack (milestone review M1). */
export const PAGE_BUDGET_MS = 4000;

/**
 * One page of SHOWN results (isolation audit H1). Candidates are checked after the query (the record itself decides:
 * erased, merged, held, out of reach), so a page of candidates may show fewer results, or none. The cursor is therefore
 * never the last candidate: batches are read until `limit + 1` results are shown or the candidates run out. A cursor is
 * built only from the last result that is shown, and only when one more is shown behind it; when the candidates run out
 * the cursor is null. A hidden record's id (or rank) never reaches the caller, and "more" is never claimed for records
 * the caller may not see.
 *
 * At the batch cap (`maxBatches`, default MAX_BATCHES) with the candidates not yet run out, the cursor is also null,
 * and `capped` is true: the page may then be short or empty, and results beyond the cap are not reachable. A cursor
 * made from the last candidate examined would name a record the caller may not see, which is what H1 closed, so the
 * cap costs completeness, never secrecy. The cap is counted in the telemetry (`search_page_cap_total`, by kind).
 *
 * The telemetry (one latency, one result range, from the number SHOWN) is recorded once around the whole page, not per
 * batch; `kind` is the query kind. A refused query (SearchQueryRejected, ProblemError) is not measured.
 */
export async function pageOfShown<T extends { id: string }>(opts: {
  limit: number;
  after: { recordId: string; score: number } | undefined;
  fetch: (after: { recordId: string; score: number } | undefined) => Promise<Candidate[]>;
  show: (candidates: Candidate[]) => Promise<T[]>;
  maxBatches?: number;
  /** the time budget for the whole page, measured with `clock` (or the telemetry clock) */
  budgetMs?: number;
  clock?: Clock;
  observe?: { telemetry: SearchTelemetry; kind: SearchQueryKind };
}): Promise<{ shown: T[]; next: { recordId: string; score: number } | null; capped: boolean }> {
  const { limit, observe } = opts;
  const maxBatches = opts.maxBatches ?? MAX_BATCHES;
  const budgetMs = opts.budgetMs ?? PAGE_BUDGET_MS;
  const timer = opts.clock ?? observe?.telemetry.clock;
  const started = timer ? timer.now().getTime() : 0;
  const elapsed = () => (timer ? timer.now().getTime() - started : 0);
  const kept: { item: T; cursor: { recordId: string; score: number } }[] = [];
  let after = opts.after;
  let finished = false;
  try {
    for (let batch = 0; batch < maxBatches; batch++) {
      if (batch > 0 && timer && elapsed() > budgetMs) break; // out of time: a short page, null cursor, counted as capped
      const candidates = await opts.fetch(after);
      if (candidates.length === 0) {
        finished = true;
        break;
      }
      const shown = new Map((await opts.show(candidates)).map((r) => [r.id, r]));
      for (const c of candidates) {
        const item = shown.get(c.recordId);
        if (item) kept.push({ item, cursor: { recordId: c.recordId, score: c.score } });
      }
      const last = candidates.at(-1) as Candidate;
      after = { recordId: last.recordId, score: last.score };
      if (kept.length > limit || candidates.length < MAX_PAGE) {
        finished = true; // a page is full with one more behind it, or the candidates ran out
        break;
      }
    }
  } catch (e) {
    if (observe && !(e instanceof SearchQueryRejected || e instanceof ProblemError))
      observe.telemetry.failed(
        observe.kind,
        elapsed(),
        (e as { code?: unknown } | null)?.code === '57014' ? 'timeout' : 'error',
      );
    throw e;
  }
  const page = kept.slice(0, limit);
  const lastShown = page.at(-1);
  const capped = !finished;
  if (observe) {
    observe.telemetry.done(observe.kind, elapsed(), page.length);
    if (capped) observe.telemetry.capped(observe.kind);
  }
  return {
    shown: page.map((k) => k.item),
    next: kept.length > limit && lastShown ? lastShown.cursor : null,
    capped,
  };
}

export interface SearchRouteDeps {
  clock: Clock;
  /** the permission catalogue the custom-field visibility is read with; without it every named-field filter is 403 */
  permissions?: PermissionCatalogue;
  /** the server's rate limiter (`server.limiter`): the per-user search bucket. The API always passes it (compose.ts) */
  limiter?: RateLimiter;
  /** search telemetry (latency, timeouts, result ranges per query kind); one instance shared by every search route */
  telemetry?: SearchTelemetry;
  /** the other entity types served (Companies, Leads); any type not here and not `contact` is 400 unsupported */
  entities?: SearchEntity[];
}

/** The terms only a Contact row carries; with another entity type they are 400 unsupported, never an empty page. */
const CONTACT_ONLY_TERMS = [
  'phone',
  'external_ref',
  'external_ref_scope',
  'text',
  'field_id',
  'field_value',
] as const;

export function registerContactSearchRoutes(
  app: FastifyInstance,
  pipeline: Pipeline,
  deps: SearchRouteDeps,
): void {
  const { clock } = deps;

  app.post<{ Body: SearchBody }>(
    '/v1/search',
    {
      schema: {
        body: {
          type: 'object',
          required: ['entity_type'],
          additionalProperties: false,
          properties: {
            entity_type: { type: 'string', minLength: 1, maxLength: 40 },
            name: { type: 'string', maxLength: 200 },
            phone: { type: 'string', maxLength: 40 },
            external_ref: { type: 'string', maxLength: 100 },
            external_ref_scope: { type: 'string', minLength: 1, maxLength: 100 },
            text: { type: 'string', maxLength: 200 },
            field_id: { type: 'string', minLength: 1, maxLength: 64 },
            field_value: { type: 'string', minLength: 1, maxLength: 200 },
            limit: { type: 'integer', minimum: 1, maximum: MAX_PAGE, default: MAX_PAGE },
            cursor: { type: 'string', minLength: 1, maxLength: 200 },
          },
        },
        response: {
          200: {
            type: 'object',
            required: ['data', 'next_cursor'],
            properties: {
              data: { type: 'array', items: resultSchema },
              next_cursor: { type: ['string', 'null'] },
            },
          },
        },
      },
    },
    async (req) => {
      const body = req.body;
      const limit = body.limit ?? MAX_PAGE;
      // inside the pipeline: an unauthenticated caller learns nothing from the body's checks
      return runSearch(pipeline, deps.limiter, req, async (p) => {
        // both limits are charged by runSearch: the per-minute bucket (a refused search counts too) and one of
        // the tenant's concurrent-search slots, released when this handler ends
        // Contacts, and the types whose module registered a presenter; the value is never echoed
        const entity = deps.entities?.find((e) => e.entityType === body.entity_type);
        if (body.entity_type !== 'contact' && !entity) bad('entity_type', 'unsupported');
        if (entity) {
          for (const term of CONTACT_ONLY_TERMS) if (body[term] !== undefined) bad(term, 'unsupported');
          const after = body.cursor === undefined ? undefined : decodeCursor(body.cursor);
          const grants = await p.access.grants();
          // the same door as the type's list: no grant is 403, not an empty page
          if (!entity.mayView(grants)) throw new ProblemError('forbidden');
          const viewer = entity.viewer(grants);
          const { shown, next } = await pageOfShown({
            limit,
            after,
            ...(deps.telemetry
              ? {
                  observe: {
                    telemetry: deps.telemetry,
                    kind: queryKindOf({ ...(body.name !== undefined ? { name: body.name } : {}) }),
                  },
                }
              : {}),
            fetch: async (cursor) => {
              try {
                return await findCandidates(p.tx, viewer, {
                  entityType: entity.entityType,
                  ...(body.name !== undefined ? { name: body.name } : {}),
                  limit: MAX_PAGE,
                  ...(entity.alsoContactIn ? { alsoContactIn: entity.alsoContactIn(grants) } : {}),
                  ...(cursor ? { after: { entityType: entity.entityType, ...cursor } } : {}),
                });
              } catch (e) {
                if (e instanceof SearchQueryRejected) rejected(e);
                throw e;
              }
            },
            show: (candidates) =>
              entity.present(
                p.tx,
                grants,
                candidates.map((c) => c.recordId),
              ),
          });
          return { data: shown, next_cursor: next ? encodeCursor(next) : null };
        }
        if ((body.field_id === undefined) !== (body.field_value === undefined))
          bad('field_id', 'pair_required');
        const after = body.cursor === undefined ? undefined : decodeCursor(body.cursor);
        const grants = await p.access.grants();
        const scope = grants.locations('contacts.view');
        const own = treatingScopeOf(grants, p.principal, 'contacts.view');
        const now = clock.now();
        // the same door as the Contact list: no Location and no treating scope is 403, not an empty page
        if (scope === 'none' && !own) throw new ProblemError('forbidden');
        // the field catalogue only when a named field is filtered: an unknown id, another tenant's field, an archived
        // field or one the caller may not read all fail closed (403 filter_not_permitted, never a silent empty page)
        const fields =
          body.field_id !== undefined && deps.permissions
            ? await catalogueFor(p.tx, deps.permissions, 'contact')
            : undefined;
        const viewer = viewerFor(
          grants,
          'contacts.view',
          fields,
          own ? { membershipId: own.membershipId, now } : undefined,
        );
        const query = {
          entityType: 'contact',
          ...(body.name !== undefined ? { name: body.name } : {}),
          ...(body.phone !== undefined
            ? {
                phoneSuffix: body.phone.replace(/\D/g, ''),
                rawPhone: body.phone,
                phoneCountries: await phoneCountriesOfTenant(p.tx),
              }
            : {}),
          ...(body.external_ref !== undefined
            ? {
                externalRef:
                  body.external_ref_scope === undefined
                    ? body.external_ref
                    : `${body.external_ref_scope}:${body.external_ref}`,
              }
            : {}),
          ...(body.text !== undefined ? { text: body.text } : {}),
          ...(body.field_id !== undefined && body.field_value !== undefined
            ? {
                namedFieldFilter: {
                  fieldId: isUuid(body.field_id)
                    ? catalogueId({ entityType: 'contact', id: body.field_id })
                    : 'contact.unknown_field',
                  value: body.field_value,
                },
              }
            : {}),
          limit: MAX_PAGE,
        };
        const { shown, next } = await pageOfShown({
          limit,
          after,
          ...(deps.telemetry ? { observe: { telemetry: deps.telemetry, kind: queryKindOf(query) } } : {}),
          fetch: async (cursor) => {
            try {
              return await findCandidates(p.tx, viewer, {
                ...query,
                ...(cursor ? { after: { entityType: 'contact', ...cursor } } : {}),
              });
            } catch (e) {
              if (e instanceof SearchQueryRejected) rejected(e);
              throw e;
            }
          },
          show: (candidates) => visibleCandidates(p.tx, candidates, { scope, own, now }),
        });
        const points = await listContactPointsFor(p.tx, shown);
        // the cursor is the last SHOWN result, and only when one more is shown behind it (never a hidden candidate)
        return {
          data: shown.map((r) => searchResultOf(r, points.get(r.id) ?? [])),
          next_cursor: next ? encodeCursor(next) : null,
        };
      });
    },
  );
}
