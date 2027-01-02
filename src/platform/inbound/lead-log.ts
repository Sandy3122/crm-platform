// The lead log (M15-L1 to L4; PADR-106, owner 2026-12-31): every attempt to bring in a lead, and what it made.
//
// The log is a read of what is already stored, no copy of any payload:
//   * the inbox rows of the lead systems (a website form, a server form, an incoming webhook, a Meta lead), and WhatsApp entries
//     that made or joined a lead (`lead_outcome` set), each with its latest processing item and its kept body;
//   * the hourly counts of attempts refused or dropped before an inbox row existed (inbound.intake_count, intake-count.ts).
// Schema 109 adds, on the inbox, the lead an attempt made (`inquiry_id`), whether the customer was new (`contact_new`) and the field
// NAMES that arrived with where each went (`placement`): written in the same update as `lead_outcome` (recordLeadOutcome), only
// once the database holds them (leadLogReady; the rolling deploy runs this build on 108 too).
// "Send again" and "Dismiss" work for the three lead systems: the entry is locked, so a double press queues one item.
// Nothing here logs. Rows hold ids, codes, counts and times; a value leaves only through the detail, field by field.
import { audit } from '../audit/index.ts';
import type { Clock } from '../clock/index.ts';
import { sql, type TenantTx } from '../db/index.ts';
import type { WorkState } from '../db/schema.ts';
import { ProblemError } from '../http/problems.ts';
import { isUuid } from '../ids.ts';
import { dropWaiting, type WorkRegistry } from '../work/index.ts';
import { CLICK_ID_NAMES } from './click-ids.ts';
import { HOSTED_FORM_ID, loadFormMap, writableInquiryFieldKeys } from './form-map-store.ts';
import { readHostedPayload, SERVER_FORM_EVENT_TYPE } from './hosted-processing.ts';
import { HOSTED_ANSWERS_TTL_DAYS } from './hosted-purge.ts';
import { leadLogReady, type PlacedField, placedAsOf, placementOf, readPlacement } from './lead-outcome.ts';
import { readStuckLeadFields } from './lead-sources.ts';
import { enqueueInboxProcessing, INBOUND_PROCESS_KIND } from './process.ts';
import { readVisitEnvelope } from './visit-envelope.ts';

const DAY_MS = 86_400_000;
/** History is kept and shown for this long (owner, 2026-12-31); the counts are purged after it. */
export const LEAD_LOG_DAYS = 90;
export const LEAD_LOG_DEFAULT_DAYS = 7;
export const LEAD_LOG_DEFAULT_LIMIT = 50;
export const LEAD_LOG_MAX_LIMIT = 100;
const REPEAT_EVENT_TYPE = 'repeat_with_other_content';
const LEAD_SYSTEMS = ['hosted_form', 'lead_webhook', 'meta_leadgen'] as const;

// ---- the read (L3) --------------------------------------------------------------------------------------------------------

export type LeadLogSourceKind =
  | 'website_form'
  | 'server_form'
  | 'incoming_webhook'
  | 'meta_lead_ad'
  | 'whatsapp';
export const LEAD_LOG_SOURCE_KINDS: readonly LeadLogSourceKind[] = [
  'website_form',
  'server_form',
  'incoming_webhook',
  'meta_lead_ad',
  'whatsapp',
];
export type LeadLogResult =
  | 'lead_made'
  | 'lead_linked'
  | 'processing'
  | 'waiting'
  | 'failed'
  | 'refused'
  | 'spam'
  | 'erased'
  | 'dismissed';
export const LEAD_LOG_RESULTS: readonly LeadLogResult[] = [
  'lead_made',
  'lead_linked',
  'processing',
  'waiting',
  'failed',
  'refused',
  'spam',
  'erased',
  'dismissed',
];
const ATTEMPT_RESULTS = new Set<LeadLogResult>([
  'lead_made',
  'lead_linked',
  'processing',
  'waiting',
  'failed',
  'erased',
  'dismissed',
]);
export type LeadLogStep = 'received' | 'matching' | 'creating' | 'mapping' | 'provider';

/** The counts' reasons that are spam drops; every other count is a refusal. */
const SPAM_REASONS = new Set(['honeypot', 'too_fast']);

/** Which step an error code belongs to (a fixed table; an unknown code is a fault while creating the lead). */
export function stepOf(code: string | null): LeadLogStep | null {
  if (code === null) return null;
  switch (code) {
    case 'payload_unreadable':
    case 'sender_unreadable':
    case 'inbox_entry_missing':
    case 'repeat_with_other_content':
      return 'received';
    case 'bad_form_entry':
    case 'lead_source_missing':
      return 'mapping';
    case 'route_disconnected':
    case 'connection_missing':
    case 'no_lead_wiring':
    case 'unknown_system':
      return 'provider';
    case 'lead_not_identified':
      return 'matching';
    default:
      return 'creating';
  }
}

/** A row of the log before the viewer's rights shape it (the module adds the lead link and the action flags). */
export interface LeadLogEntry {
  readonly id: string;
  readonly kind: 'attempt' | 'count';
  readonly at: Date;
  readonly source: { kind: LeadLogSourceKind; id: string | null; name: string | null };
  readonly result: LeadLogResult;
  readonly reason: string | null;
  readonly step: LeadLogStep | null;
  readonly count: number;
  /** the lead it made or joined (schema 109); the module shows it only to a viewer who may see the lead */
  readonly inquiryId: string | null;
  readonly customerNew: boolean | null;
  /** before the viewer's rights: whether the entry could be sent again or dismissed */
  readonly sendable: boolean;
  readonly dismissable: boolean;
}

export interface LeadLogQuery {
  sourceKind?: string | undefined;
  sourceId?: string | undefined;
  result?: string | undefined;
  from?: string | undefined;
  to?: string | undefined;
  cursor?: string | undefined;
  limit?: number | undefined;
}

const bad = (field: string, code = 'invalid'): never => {
  throw new ProblemError('bad_request', { errors: [{ field, code }] });
};

type AttemptPos = [string, string];
type CountPos = [string, string, string, string];
interface Cursor {
  a: AttemptPos | null;
  c: CountPos | null;
  /** a stream with nothing left */
  ad: boolean;
  cd: boolean;
  /** the window the first page used, so later pages read the same one */
  f: string;
  t: string;
}

const encodeCursor = (c: Cursor): string => Buffer.from(JSON.stringify(c), 'utf8').toString('base64url');
function decodeCursor(raw: string): Cursor {
  try {
    const c = JSON.parse(Buffer.from(raw, 'base64url').toString('utf8')) as Cursor;
    const okTime = (s: unknown) => typeof s === 'string' && !Number.isNaN(new Date(s).getTime());
    if (
      typeof c !== 'object' ||
      c === null ||
      typeof c.ad !== 'boolean' ||
      typeof c.cd !== 'boolean' ||
      !okTime(c.f) ||
      !okTime(c.t) ||
      (c.a !== null && !(Array.isArray(c.a) && okTime(c.a[0]) && isUuid(String(c.a[1])))) ||
      (c.c !== null &&
        !(
          Array.isArray(c.c) &&
          okTime(c.c[0]) &&
          (c.c[1] === 'hosted_form' || c.c[1] === 'lead_source') &&
          isUuid(String(c.c[2])) &&
          /^[a-z][a-z0-9_]{0,39}$/.test(String(c.c[3]))
        ))
    )
      throw new Error('cursor');
    return c;
  } catch {
    throw new ProblemError('cursor_expired');
  }
}

/** The opaque id of a count row: its key, readable only by this file. */
const countIdOf = (kind: string, owner: string, reason: string, hour: Date): string =>
  `c.${Buffer.from(`${kind}|${owner}|${reason}|${hour.toISOString()}`, 'utf8').toString('base64url')}`;
export const isCountId = (id: string): boolean => id.startsWith('c.');

type AttemptRow = {
  id: string;
  system: 'hosted_form' | 'lead_webhook' | 'meta_leadgen' | 'whatsapp' | 'gallabox';
  event_type: string;
  received_at: Date;
  hosted_form_id: string | null;
  lead_source_id: string | null;
  route_id: string | null;
  processed: boolean;
  processed_at: Date | null;
  lead_outcome: string | null;
  inquiry_id: string | null;
  contact_new: boolean | null;
  placement: unknown;
  source_name: string | null;
  state: WorkState | null;
  last_error_code: string | null;
  not_before: Date | null;
  body_stored_at: Date | null;
  body_kept: boolean;
  result: LeadLogResult;
};

const RESULT_SQL = sql`case
    when i.lead_outcome = 'created' then 'lead_made'
    when i.lead_outcome in ('already_here', 'linked') then 'lead_linked'
    when i.lead_outcome = 'erased' then 'erased'
    when i.lead_outcome = 'dismissed' then 'dismissed'
    when i.processed then 'lead_linked'
    when w.state in ('dead', 'outcome_unknown') then 'failed'
    when w.state = 'claimed' then 'processing'
    when w.state in ('ready', 'failed') then 'waiting'
    when i.system = 'lead_webhook' and i.event_type = ${REPEAT_EVENT_TYPE} then 'waiting'
    else 'processing'
  end`;

function sourceFilter(kind: LeadLogSourceKind | undefined) {
  switch (kind) {
    case undefined:
      return sql``;
    case 'website_form':
      return sql`and i.system = 'hosted_form' and i.event_type <> ${SERVER_FORM_EVENT_TYPE}`;
    case 'server_form':
      return sql`and i.system = 'hosted_form' and i.event_type = ${SERVER_FORM_EVENT_TYPE}`;
    case 'incoming_webhook':
      return sql`and i.system = 'lead_webhook'`;
    case 'meta_lead_ad':
      return sql`and i.system = 'meta_leadgen'`;
    case 'whatsapp':
      return sql`and i.system in ('whatsapp', 'gallabox')`;
  }
}

async function readAttempts(
  tx: TenantTx,
  f: {
    from: Date;
    to: Date;
    kind?: LeadLogSourceKind;
    sourceId?: string;
    result?: LeadLogResult;
    before?: AttemptPos | null;
    id?: string;
  },
  limit: number,
): Promise<AttemptRow[]> {
  const full = await leadLogReady(tx);
  const newColumns = full
    ? sql`i.inquiry_id, i.contact_new, i.placement`
    : sql`null::uuid as inquiry_id, null::boolean as contact_new, null::jsonb as placement`;
  const r = await sql<AttemptRow>`
    select * from (
      select i.id, i.system, i.event_type, i.received_at, i.hosted_form_id, i.lead_source_id, i.route_id, i.processed,
             i.processed_at, i.lead_outcome, ${newColumns}, ls.name as source_name, w.state, w.last_error_code, w.not_before,
             hs.created_at as body_stored_at,
             (hs.inbox_id is not null and (hs.answers is not null or hs.raw_body is not null)) as body_kept,
             ${RESULT_SQL} as result
        from inbound.inbox i
        left join inbound.lead_source ls on ls.tenant_id = i.tenant_id and ls.id = i.lead_source_id
        left join inbound.hosted_submission hs on hs.inbox_id = i.id
        left join lateral (
          select wi.state, wi.last_error_code, wi.not_before
            from platform.work_item wi
           where wi.tenant_id = i.tenant_id
             and wi.kind = ${INBOUND_PROCESS_KIND}
             and wi.ref_id = i.id
             and wi.ref_type = 'inbox_entry'
           order by wi.created_at desc
           limit 1
        ) w on true
       where (i.system in ('hosted_form', 'lead_webhook', 'meta_leadgen') or i.lead_outcome is not null)
         ${f.id !== undefined ? sql`and i.id = ${f.id}` : sql`and i.received_at >= ${f.from} and i.received_at < ${f.to}`}
         ${sourceFilter(f.kind)}
         ${f.sourceId !== undefined ? sql`and coalesce(i.hosted_form_id, i.lead_source_id, i.route_id) = ${f.sourceId}` : sql``}
         ${f.before ? sql`and (i.received_at, i.id) < (${new Date(f.before[0])}, ${f.before[1]}::uuid)` : sql``}
    ) x
     where true ${f.result !== undefined ? sql`and x.result = ${f.result}` : sql``}
     order by x.received_at desc, x.id desc
     limit ${limit}`.execute(tx.db);
  return r.rows;
}

type CountRow = {
  owner_kind: 'hosted_form' | 'lead_source';
  owner_id: string;
  reason: string;
  hour: Date;
  count: number;
  source_name: string | null;
};

async function readCounts(
  tx: TenantTx,
  f: {
    from: Date;
    to: Date;
    kind?: LeadLogSourceKind;
    sourceId?: string;
    result?: LeadLogResult;
    before?: CountPos | null;
  },
  limit: number,
): Promise<CountRow[]> {
  if (!(await leadLogReady(tx))) return [];
  if (f.result !== undefined && ATTEMPT_RESULTS.has(f.result)) return [];
  const owner =
    f.kind === undefined
      ? sql``
      : f.kind === 'website_form'
        ? sql`and c.owner_kind = 'hosted_form'`
        : f.kind === 'incoming_webhook'
          ? sql`and c.owner_kind = 'lead_source'`
          : undefined;
  if (owner === undefined) return [];
  const spam = [...SPAM_REASONS];
  const r = await sql<CountRow>`
    select c.owner_kind, c.owner_id, c.reason, c.hour, c.count, ls.name as source_name
      from inbound.intake_count c
      left join inbound.lead_source ls
        on c.owner_kind = 'lead_source' and ls.tenant_id = c.tenant_id and ls.id = c.owner_id
     where c.hour >= ${new Date(Math.floor(f.from.getTime() / 3_600_000) * 3_600_000)} and c.hour < ${f.to}
       ${owner}
       ${f.sourceId !== undefined ? sql`and c.owner_id = ${f.sourceId}` : sql``}
       ${f.result === 'spam' ? sql`and c.reason in (${sql.join(spam)})` : sql``}
       ${f.result === 'refused' ? sql`and c.reason not in (${sql.join(spam)})` : sql``}
       ${
         f.before
           ? sql`and (c.hour, c.owner_kind, c.owner_id, c.reason) < (${new Date(f.before[0])}, ${f.before[1]}, ${f.before[2]}::uuid, ${f.before[3]})`
           : sql``
       }
     order by c.hour desc, c.owner_kind desc, c.owner_id desc, c.reason desc
     limit ${limit}`.execute(tx.db);
  return r.rows;
}

function sourceOfAttempt(r: AttemptRow): LeadLogEntry['source'] {
  switch (r.system) {
    case 'hosted_form':
      return {
        kind: r.event_type === SERVER_FORM_EVENT_TYPE ? 'server_form' : 'website_form',
        id: r.hosted_form_id,
        name: null,
      };
    case 'lead_webhook':
      return { kind: 'incoming_webhook', id: r.lead_source_id, name: r.source_name };
    case 'meta_leadgen':
      return { kind: 'meta_lead_ad', id: r.route_id, name: null };
    default:
      return { kind: 'whatsapp', id: r.route_id, name: null };
  }
}

function attemptEntry(r: AttemptRow): LeadLogEntry {
  const repeat = r.system === 'lead_webhook' && r.event_type === REPEAT_EVENT_TYPE && r.state === null;
  const open = !r.processed && (LEAD_SYSTEMS as readonly string[]).includes(r.system);
  const live = r.state === 'ready' || r.state === 'claimed' || r.state === 'failed';
  const unfinished = r.result === 'failed' || r.result === 'waiting';
  const reason = repeat ? REPEAT_EVENT_TYPE : unfinished ? r.last_error_code : null;
  return {
    id: r.id,
    kind: 'attempt',
    at: new Date(r.received_at),
    source: sourceOfAttempt(r),
    result: r.result,
    reason,
    step: r.result === 'failed' || reason !== null ? (stepOf(reason) ?? 'creating') : null,
    count: 1,
    inquiryId: r.inquiry_id,
    customerNew: r.contact_new,
    sendable: open && !live && (r.system === 'meta_leadgen' || r.body_kept),
    dismissable: open,
  };
}

function countEntry(r: CountRow): LeadLogEntry {
  const hour = new Date(r.hour);
  return {
    id: countIdOf(r.owner_kind, r.owner_id, r.reason, hour),
    kind: 'count',
    at: hour,
    source: {
      kind: r.owner_kind === 'hosted_form' ? 'website_form' : 'incoming_webhook',
      id: r.owner_id,
      name: r.source_name,
    },
    result: SPAM_REASONS.has(r.reason) ? 'spam' : 'refused',
    reason: r.reason,
    step: 'received',
    count: r.count,
    inquiryId: null,
    customerNew: null,
    sendable: false,
    dismissable: false,
  };
}

/** One page of the log, newest first: the attempts and the counts merged by time. `now` is the platform clock's. */
export async function readLeadLog(
  tx: TenantTx,
  q: LeadLogQuery,
  now: Date,
): Promise<{ entries: LeadLogEntry[]; nextCursor: string | null }> {
  const kind = q.sourceKind as LeadLogSourceKind | undefined;
  if (kind !== undefined && !LEAD_LOG_SOURCE_KINDS.includes(kind)) bad('source_kind');
  const result = q.result as LeadLogResult | undefined;
  if (result !== undefined && !LEAD_LOG_RESULTS.includes(result)) bad('result');
  const sourceId = q.sourceId?.toLowerCase();
  if (sourceId !== undefined && !isUuid(sourceId)) bad('source_id');
  const limit = q.limit ?? LEAD_LOG_DEFAULT_LIMIT;
  if (!Number.isInteger(limit) || limit < 1 || limit > LEAD_LOG_MAX_LIMIT) bad('limit');
  const cursor = q.cursor !== undefined ? decodeCursor(q.cursor) : undefined;
  let from: Date;
  let to: Date;
  if (cursor) {
    from = new Date(cursor.f);
    to = new Date(cursor.t);
  } else {
    to = q.to !== undefined ? new Date(q.to) : now;
    if (Number.isNaN(to.getTime())) bad('to');
    from = q.from !== undefined ? new Date(q.from) : new Date(to.getTime() - LEAD_LOG_DEFAULT_DAYS * DAY_MS);
    if (Number.isNaN(from.getTime())) bad('from');
    if (from.getTime() > to.getTime()) bad('from', 'after_to');
    if (to.getTime() - from.getTime() > LEAD_LOG_DAYS * DAY_MS) bad('from', 'too_long');
  }
  const f = {
    from,
    to,
    ...(kind !== undefined ? { kind } : {}),
    ...(sourceId !== undefined ? { sourceId } : {}),
    ...(result !== undefined ? { result } : {}),
  };
  const skipAttempts = (cursor?.ad ?? false) || (result !== undefined && !ATTEMPT_RESULTS.has(result));
  const attempts = skipAttempts ? [] : await readAttempts(tx, { ...f, before: cursor?.a ?? null }, limit + 1);
  const counts = cursor?.cd ? [] : await readCounts(tx, { ...f, before: cursor?.c ?? null }, limit + 1);
  // merged newest first; on the same time an attempt comes before a count
  const page: LeadLogEntry[] = [];
  let ai = 0;
  let ci = 0;
  while (page.length < limit && (ai < attempts.length || ci < counts.length)) {
    const a = attempts[ai];
    const c = counts[ci];
    if (a && (!c || new Date(a.received_at).getTime() >= new Date(c.hour).getTime())) {
      page.push(attemptEntry(a));
      ai += 1;
    } else if (c) {
      page.push(countEntry(c));
      ci += 1;
    }
  }
  const moreA = ai < attempts.length;
  const moreC = ci < counts.length;
  if (!moreA && !moreC) return { entries: page, nextCursor: null };
  const lastA = ai > 0 ? attempts[ai - 1] : undefined;
  const lastC = ci > 0 ? counts[ci - 1] : undefined;
  const next: Cursor = {
    a: lastA ? [new Date(lastA.received_at).toISOString(), lastA.id] : (cursor?.a ?? null),
    c: lastC
      ? [new Date(lastC.hour).toISOString(), lastC.owner_kind, lastC.owner_id, lastC.reason]
      : (cursor?.c ?? null),
    ad: !moreA,
    cd: !moreC,
    f: from.toISOString(),
    t: to.toISOString(),
  };
  return { entries: page, nextCursor: encodeCursor(next) };
}

// ---- the detail (L3) ------------------------------------------------------------------------------------------------------

export interface LeadLogField {
  readonly name: string;
  readonly placedAs: string | null;
  readonly reason: string | null;
  readonly value: string | null;
}

export interface LeadLogAttribution {
  utm_source: string | null;
  utm_medium: string | null;
  utm_campaign: string | null;
  utm_term: string | null;
  utm_content: string | null;
  click_ids: string[];
  campaign_name: string | null;
  ad_set_name: string | null;
  ad_name: string | null;
  /** M15-L5c: the ids a made lead's first touch keeps; M15-S111: the three names above come with a Meta lead ad's lead from schema 111 */
  campaign_id: string | null;
  ad_set_id: string | null;
  ad_id: string | null;
}

export const NO_ATTRIBUTION: LeadLogAttribution = {
  utm_source: null,
  utm_medium: null,
  utm_campaign: null,
  utm_term: null,
  utm_content: null,
  click_ids: [],
  campaign_name: null,
  ad_set_name: null,
  ad_name: null,
  campaign_id: null,
  ad_set_id: null,
  ad_id: null,
};

export interface LeadLogDetail {
  readonly entry: LeadLogEntry;
  readonly timeline: { at: Date; step: string; code: string | null }[];
  readonly nextTryAt: Date | null;
  readonly bodyKeptUntil: Date | null;
  readonly fields: LeadLogField[];
  readonly hiddenFields: number;
  readonly valuesShown: boolean;
  /** from the kept body (a lead not made yet); a made lead's comes from the lead itself (the module) */
  readonly attribution: LeadLogAttribution;
}

const fieldOfPlaced = (p: PlacedField): LeadLogField =>
  p.placedAs.startsWith('not_placed:')
    ? { name: p.name, placedAs: null, reason: p.placedAs.slice('not_placed:'.length), value: null }
    : { name: p.name, placedAs: p.placedAs, reason: null, value: null };

/** A value is never shown for a restricted (health or sensitive) Inquiry field, nor for a name that may hold a click id. */
const restricted = (placedAs: string | null, name: string, writable: ReadonlySet<string>): boolean =>
  CLICK_ID_NAMES.has(name.toLowerCase()) ||
  (placedAs !== null &&
    placedAs.startsWith('inquiry_field:') &&
    !writable.has(placedAs.slice('inquiry_field:'.length)));

function attributionOfVisit(raw: unknown): LeadLogAttribution {
  const v = readVisitEnvelope(raw).visit;
  if (!v) return NO_ATTRIBUTION;
  const values = { ...(v.first?.values ?? {}), ...(v.latest?.values ?? {}) };
  const pick = (k: string) => (typeof values[k] === 'string' ? values[k] : null);
  return {
    ...NO_ATTRIBUTION,
    utm_source: pick('utm_source'),
    utm_medium: pick('utm_medium'),
    utm_campaign: pick('utm_campaign'),
    utm_term: pick('utm_term'),
    utm_content: pick('utm_content'),
    click_ids: Object.keys(v.click_ids ?? {}),
  };
}

/** One attempt with what happened and what arrived. Undefined for a count row, an unknown id or another tenant's (RLS). */
export async function readLeadLogEntry(
  tx: TenantTx,
  id: string,
  now: Date,
): Promise<LeadLogDetail | undefined> {
  if (!isUuid(id)) return undefined;
  const far = new Date(now.getTime() + DAY_MS);
  const [row] = await readAttempts(tx, { from: new Date(0), to: far, id }, 1);
  if (!row) return undefined;
  const entry = attemptEntry(row);
  const items = await tx.db
    .selectFrom('platform.work_item')
    .select(['state', 'last_error_code', 'created_at', 'finished_at', 'not_before'])
    .where('kind', '=', INBOUND_PROCESS_KIND)
    .where('ref_type', '=', 'inbox_entry')
    .where('ref_id', '=', row.id)
    .orderBy('created_at')
    .limit(20)
    .execute();
  const timeline: LeadLogDetail['timeline'] = [
    { at: new Date(row.received_at), step: 'received', code: null },
  ];
  for (const w of items) {
    timeline.push({ at: new Date(w.created_at), step: 'queued', code: null });
    if (w.finished_at !== null)
      timeline.push({
        at: new Date(w.finished_at),
        step: w.state === 'done' ? 'processed' : w.state === 'dropped' ? 'dropped' : 'failed',
        code: w.last_error_code,
      });
    else if (w.last_error_code !== null)
      timeline.push({ at: new Date(w.not_before), step: 'tried', code: w.last_error_code });
  }
  if (row.processed && row.processed_at !== null)
    timeline.push({ at: new Date(row.processed_at), step: 'done', code: row.lead_outcome });

  let fields: LeadLogField[] = [];
  let hidden = 0;
  let valuesShown = false;
  let attribution = NO_ATTRIBUTION;
  const placed = readPlacement(row.placement);
  if (placed) {
    fields = placed.fields.map(fieldOfPlaced);
    hidden = placed.hidden;
  } else if (row.body_kept && row.system === 'hosted_form' && row.hosted_form_id !== null) {
    const hs = await tx.db
      .selectFrom('inbound.hosted_submission')
      .select('answers')
      .where('inbox_id', '=', row.id)
      .executeTakeFirst();
    const read = readHostedPayload(hs?.answers);
    if (read) {
      const map = await loadFormMap(tx, { hostedFormId: row.hosted_form_id }, HOSTED_FORM_ID, null);
      const writable = await writableInquiryFieldKeys(tx);
      const p = placementOf(map, read.answers, read.checkboxes, []);
      const byName = new Map(read.answers.map((a) => [a.key, a.values]));
      fields = p.fields.map((f) => {
        const base = fieldOfPlaced(f);
        const values = byName.get(f.name);
        const show = values !== undefined && !restricted(base.placedAs, f.name, writable);
        return { ...base, value: show ? values.map((x) => String(x)).join(', ') : null };
      });
      hidden = p.hidden;
      valuesShown = true;
      attribution = attributionOfVisit(read.visit);
    }
  } else if (row.body_kept && row.system === 'lead_webhook') {
    const held = await readStuckLeadFields(
      tx,
      { inboxId: row.id, leadSourceId: row.lead_source_id },
      { withValues: true },
    );
    const writable = await writableInquiryFieldKeys(tx);
    fields = held.fields.map((f) => {
      const placedAs = f.mapping
        ? placedAsOf(f.mapping)
        : f.automatic === 'contact'
          ? 'contact'
          : f.automatic;
      const show = f.values !== null && !restricted(placedAs, f.path, writable);
      return {
        name: f.path,
        placedAs,
        reason: placedAs === null ? 'no_mapping' : null,
        value: show && f.values ? f.values.join(', ') : null,
      };
    });
    hidden = held.hidden;
    valuesShown = held.valuesShown;
  }
  return {
    entry,
    timeline,
    nextTryAt: entry.result === 'waiting' && row.not_before !== null ? new Date(row.not_before) : null,
    bodyKeptUntil:
      row.body_kept && row.body_stored_at !== null
        ? new Date(new Date(row.body_stored_at).getTime() + HOSTED_ANSWERS_TTL_DAYS * DAY_MS)
        : null,
    fields,
    hiddenFields: hidden,
    valuesShown,
    attribution,
  };
}

// ---- send again and dismiss (L4) ------------------------------------------------------------------------------------------

export interface LeadLogActor {
  readonly kind: 'membership' | 'service_client';
  readonly id: string;
  readonly correlationId: string;
}

export type SendAgainResult = 'queued' | 'already_live' | 'already_made' | 'body_gone' | 'not_allowed';
export type DismissResult = 'dismissed' | 'not_allowed';

const auditAs = (tx: TenantTx, actor: LeadLogActor, action: string, inboxId: string, system: string) =>
  audit(tx, {
    actorType: actor.kind,
    actorId: actor.id,
    action: `lead_log.${action}`,
    entityType: 'inbox_entry',
    entityId: inboxId,
    correlationId: actor.correlationId,
    data: { system },
  });

async function lockEntry(tx: TenantTx, id: string) {
  return tx.db
    .selectFrom('inbound.inbox')
    .select(['id', 'system', 'processed'])
    .where('id', '=', id)
    .forUpdate()
    .executeTakeFirst();
}

/**
 * "Send again": the entry is locked, so two presses queue one item. Undefined for an unknown id or another tenant's (RLS). A count
 * row is `not_allowed` (nothing was kept).
 */
export async function sendLeadLogEntryAgain(
  tx: TenantTx,
  deps: { clock: Clock; registry: WorkRegistry },
  actor: LeadLogActor,
  id: string,
): Promise<SendAgainResult | undefined> {
  if (isCountId(id)) return 'not_allowed';
  if (!isUuid(id)) return undefined;
  const entry = await lockEntry(tx, id);
  if (!entry) return undefined;
  if (!(LEAD_SYSTEMS as readonly string[]).includes(entry.system)) return 'not_allowed';
  if (entry.processed) return 'already_made';
  const live = await tx.db
    .selectFrom('platform.work_item')
    .select('id')
    .where('kind', '=', INBOUND_PROCESS_KIND)
    .where('ref_type', '=', 'inbox_entry')
    .where('ref_id', '=', id)
    .where('state', 'in', ['ready', 'claimed', 'failed'])
    .limit(1)
    .executeTakeFirst();
  if (live) return 'already_live';
  if (entry.system !== 'meta_leadgen') {
    const body = await tx.db
      .selectFrom('inbound.hosted_submission')
      .select('inbox_id')
      .where('inbox_id', '=', id)
      .where((eb) => eb.or([eb('answers', 'is not', null), eb('raw_body', 'is not', null)]))
      .executeTakeFirst();
    if (!body) return 'body_gone';
  }
  await enqueueInboxProcessing(tx, deps.registry, deps.clock, id, actor.correlationId);
  await auditAs(tx, actor, 'sent_again', id, entry.system);
  return 'queued';
}

/** "Dismiss": the entry is closed with `dismissed`, its body deleted now and a waiting item dropped. */
export async function dismissLeadLogEntry(
  tx: TenantTx,
  deps: { clock: Clock },
  actor: LeadLogActor,
  id: string,
): Promise<DismissResult | undefined> {
  if (isCountId(id)) return 'not_allowed';
  if (!isUuid(id)) return undefined;
  const entry = await lockEntry(tx, id);
  if (!entry) return undefined;
  if (!(LEAD_SYSTEMS as readonly string[]).includes(entry.system) || entry.processed) return 'not_allowed';
  const now = deps.clock.now();
  await tx.db.deleteFrom('inbound.hosted_submission').where('inbox_id', '=', id).execute();
  await tx.db
    .updateTable('inbound.inbox')
    .set({ processed: true, processed_at: now, lead_outcome: 'dismissed' })
    .where('id', '=', id)
    .execute();
  await dropWaiting(tx, deps.clock, { kind: INBOUND_PROCESS_KIND, dedupeKey: id, reason: 'dismissed' });
  await auditAs(tx, actor, 'dismissed', id, entry.system);
  return 'dismissed';
}
