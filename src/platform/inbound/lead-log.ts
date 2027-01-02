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
import { DELIVERY_NOTICE } from './event-types.ts';
import { HOSTED_FORM_ID, loadFormMap, writableInquiryFieldKeys } from './form-map-store.ts';
import type { FormMap } from './form-mapping.ts';
import { readHostedPayload, SERVER_FORM_EVENT_TYPE } from './hosted-processing.ts';
import { HOSTED_ANSWERS_TTL_DAYS } from './hosted-purge.ts';
import { leadLogReady, type PlacedField, placedAsOf, placementOf, readPlacement } from './lead-outcome.ts';
import { readLeadSourceBody } from './lead-source-body.ts';
import { looksPersonal } from './lead-source-names.ts';
import { keepableUnmapped, splitDelivery } from './lead-source-processing.ts';
import { readStuckLeadFields } from './lead-sources.ts';
import { enqueueInboxProcessing, INBOUND_PROCESS_KIND } from './process.ts';
import { isErasedPayload } from './raw-messages.ts';
import { RAW_MESSAGE_TTL_DAYS } from './raw-purge.ts';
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
  | 'whatsapp'
  | 'website_tracking';
export const LEAD_LOG_SOURCE_KINDS: readonly LeadLogSourceKind[] = [
  'website_form',
  'server_form',
  'incoming_webhook',
  'meta_lead_ad',
  'whatsapp',
  'website_tracking',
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
  | 'dismissed'
  | 'no_lead';
export const LEAD_LOG_RESULTS: readonly LeadLogResult[] = [
  'no_lead',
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
  'no_lead',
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
  /** M15-L6: the one-line summary, ids and names of the business's own things only (never a value of what arrived) */
  readonly brief: LeadLogBrief;
  /** M15-L6: where it came from, read from a body still kept (a lead not made yet); a made lead's comes from the lead (the module) */
  readonly tracking: LeadLogAttribution | null;
  /** M15-L6: the processing item (its id is the "job id" staff can quote) */
  readonly workId: string | null;
}

export interface LeadLogBrief {
  /** a website form's landing page, from its kept visit (cleaned when stored: no query, no personal path part) */
  readonly landingPage: string | null;
  /** a Meta lead's Page (the name the business connected), form id and lead id */
  readonly metaPage: string | null;
  readonly metaFormId: string | null;
  readonly externalRef: string | null;
  /** a WhatsApp entry's kind (`message`, `status`, `other`) and a delivery notice's status word */
  readonly event: 'message' | 'status' | 'other' | null;
  readonly noticeStatus: string | null;
  /** the names of the fields that arrived, never a value; a name that looks like a phone number or an e-mail is left out */
  readonly fieldNames: readonly string[] | null;
  /** the HTTP status we answered the sender with (fixed per door: what the route answers an entry it kept or a refusal) */
  readonly httpStatus: number | null;
}

/** What each door answers an entry it keeps (the public routes: forms and webhooks 202, Meta and WhatsApp 200, a visit 204). */
const STORED_STATUS: Record<AttemptRow['system'], number> = {
  hosted_form: 202,
  lead_webhook: 202,
  meta_leadgen: 200,
  whatsapp: 200,
  gallabox: 200,
  site_visit: 204,
};
/** What the door answered a refusal it counted (the spam drops are answered as if kept, so a bot learns nothing). */
const REFUSAL_STATUS: Record<string, number> = {
  honeypot: 202,
  too_fast: 202,
  not_identified: 400,
  wrong_secret: 401,
  paused: 403,
  too_large: 413,
  rate_limited: 429,
};

const fieldNamesOf = (names: readonly (string | null)[] | null): string[] | null => {
  if (!names) return null;
  const out = names.filter((n): n is string => typeof n === 'string' && n !== '' && !looksPersonal(n));
  return out.length > 0 ? out : null;
};

export interface LeadLogQuery {
  /**
   * M15-L6: a search. `text` matches what is not personal (a source or Page name, a Meta lead, form or ad id, the URL values and
   * landing page of a kept visit); `leadIds` are the leads the caller already found for this viewer (a phone, a name, a campaign
   * of a made lead: the route finds them through the one search layer and the lead's own visibility). Never logged.
   */
  search?: { text: string; leadIds: readonly string[] } | undefined;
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
  /** `site_visit`: a website's tracking visit waiting for its WhatsApp chat (inbound.whatsapp_site_visit, M15-L6) */
  system: 'hosted_form' | 'lead_webhook' | 'meta_leadgen' | 'whatsapp' | 'gallabox' | 'site_visit';
  event_type: string | null;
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
  /** M15-L6: what the list says of it without a personal value */
  vendor_event_id: string | null;
  meta_form_id: string | null;
  /** a WhatsApp delivery notice's status word (sent, delivered, read, failed) */
  notice_status: string | null;
  /** the names of the fields that arrived (never a value) */
  field_names: string[] | null;
  page_name: string | null;
  /** the visit kept beside a website form's answers (already cleaned when it was stored) */
  visit: unknown;
  work_id: string | null;
};

const RESULT_SQL = sql`case
    when i.lead_outcome = 'created' then 'lead_made'
    when i.lead_outcome in ('already_here', 'linked') then 'lead_linked'
    when i.lead_outcome = 'erased' then 'erased'
    when i.lead_outcome = 'dismissed' then 'dismissed'
    when i.processed and i.system in ('whatsapp', 'gallabox') then 'no_lead'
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
    case 'website_tracking':
      return sql`and false`;
  }
}

/** The five UTM names: the only web address values a search reads and the detail shows (H1 of the M15-L6 isolation audit). */
const UTM_NAMES = ['utm_source', 'utm_medium', 'utm_campaign', 'utm_term', 'utm_content'] as const;

/**
 * A search over a kept visit (`visit` is the visit's jsonb): only the UTM values of its first and latest touch, and its pages
 * without their query or fragment. Never the other values of a web address (a click id, an `email=`, a reset code).
 */
function visitSearch(visit: ReturnType<typeof sql>, pat: string) {
  const parts = ['first', 'latest'].flatMap((touch) => [
    ...UTM_NAMES.map((n) => sql`(${visit} #>> ${`{${touch},values,${n}}`}) ilike ${pat}`),
    sql`split_part(split_part(${visit} #>> ${`{${touch},page}`}, '?', 1), '#', 1) ilike ${pat}`,
  ]);
  return sql.join(parts, sql` or `);
}

/** `%`, `_` and `\\` typed by a person match themselves. */
const likeOf = (text: string): string => `%${text.replace(/[\\%_]/g, (c) => `\\${c}`)}%`;

type AttemptFilter = {
  from: Date;
  to: Date;
  kind?: LeadLogSourceKind;
  sourceId?: string;
  result?: LeadLogResult;
  before?: AttemptPos | null;
  id?: string;
  search?: { text: string; leadIds: readonly string[] };
  /** a tracking visit is read only while it is kept (`expires_at`), even before the clean-up removes it */
  now?: Date;
};

/** What a search matches of an attempt (M15-L6): never a value of what arrived, only ids, names of sources and kept URL values. */
function searchFilter(search: AttemptFilter['search'], full: boolean) {
  if (search === undefined) return sql``;
  const pat = likeOf(search.text);
  const exact = search.text.toLowerCase();
  const leads = search.leadIds.filter(isUuid);
  return sql`and (
        ${full && leads.length > 0 ? sql`i.inquiry_id = any(${leads}::uuid[]) or` : sql``}
        ls.name ilike ${pat}
        or mp.page_name ilike ${pat}
        or coalesce(i.hosted_form_id, i.lead_source_id, i.route_id)::text = ${exact}
        or (i.system = 'meta_leadgen' and (i.vendor_event_id ilike ${pat} or i.payload ->> 'form_id' ilike ${pat}
            or i.payload ->> 'ad_id' ilike ${pat} or i.payload ->> 'adgroup_id' ilike ${pat}))
        or ${visitSearch(sql`(hs.answers -> 'visit')`, pat)})`;
}

async function attemptsInner(tx: TenantTx, f: AttemptFilter) {
  const full = await leadLogReady(tx);
  const newColumns = full
    ? sql`i.inquiry_id, i.contact_new, i.placement`
    : sql`null::uuid as inquiry_id, null::boolean as contact_new, null::jsonb as placement`;
  return sql`
      select i.id, i.system, i.event_type, i.received_at, i.hosted_form_id, i.lead_source_id, i.route_id, i.processed,
             i.processed_at, i.lead_outcome, ${newColumns}, ls.name as source_name, w.state, w.last_error_code, w.not_before,
             w.id as work_id, i.vendor_event_id,
             case when i.system = 'meta_leadgen' then i.payload ->> 'form_id' end as meta_form_id,
             case when i.event_type = ${DELIVERY_NOTICE} then left(i.payload #>> '{delivery_notice,status}', 40) end
               as notice_status,
             case when i.system = 'hosted_form' and jsonb_typeof(hs.answers -> 'fields') = 'object'
                  then (select array_agg(left(k.key, 80)) from (select key from jsonb_object_keys(hs.answers -> 'fields') key
                        limit 20) k)
                  ${
                    full
                      ? sql`when jsonb_typeof(i.placement) = 'array'
                  then (select array_agg(left(a.e ->> 'n', 80) order by a.n) from jsonb_array_elements(i.placement)
                        with ordinality a(e, n) where a.n <= 20 and a.e ? 'n')`
                      : sql``
                  }
             end as field_names,
             mp.page_name,
             case when i.system = 'hosted_form' then hs.answers -> 'visit' end as visit,
             hs.created_at as body_stored_at,
             (hs.inbox_id is not null and (hs.answers is not null or hs.raw_body is not null)) as body_kept,
             ${RESULT_SQL} as result
        from inbound.inbox i
        left join inbound.lead_source ls on ls.tenant_id = i.tenant_id and ls.id = i.lead_source_id
        left join inbound.hosted_submission hs on hs.inbox_id = i.id
        left join lateral (
          select c.page_name
            from inbound.meta_page_connection c
           where i.system = 'meta_leadgen' and c.tenant_id = i.tenant_id and c.route_id = i.route_id
           order by c.connected_at desc
           limit 1
        ) mp on true
        left join lateral (
          select wi.id, wi.state, wi.last_error_code, wi.not_before
            from platform.work_item wi
           where wi.tenant_id = i.tenant_id
             and wi.kind = ${INBOUND_PROCESS_KIND}
             and wi.ref_id = i.id
             and wi.ref_type = 'inbox_entry'
           order by wi.created_at desc
           limit 1
        ) w on true
       where true
         ${f.id !== undefined ? sql`and i.id = ${f.id}` : sql`and i.received_at >= ${f.from} and i.received_at < ${f.to}`}
         ${sourceFilter(f.kind)}
         ${f.sourceId !== undefined ? sql`and coalesce(i.hosted_form_id, i.lead_source_id, i.route_id) = ${f.sourceId}` : sql``}
         ${searchFilter(f.search, full)}
         ${f.before ? sql`and (i.received_at, i.id) < (${new Date(f.before[0])}, ${f.before[1]}::uuid)` : sql``}
      ${siteVisits(f)}`;
}

/**
 * M15-L6: a website's tracking visits still waiting for their WhatsApp chat (kept at most 7 days; a chat that carries the id
 * takes its visit and the row goes). Only the website's name and the cleaned visit: never the visitor id (only its keyed
 * fingerprint is kept, and it is not read here).
 */
function siteVisits(f: AttemptFilter) {
  if (f.kind !== undefined && f.kind !== 'website_tracking') return sql``;
  const pat = f.search ? likeOf(f.search.text) : null;
  return sql`
    union all
      select v.id, 'site_visit'::text, null::text, v.created_at, null::uuid, null::uuid, v.website_id, false,
             null::timestamptz, null::text, null::uuid, null::boolean, null::jsonb, ws.name, null::text, null::text,
             null::timestamptz, null::uuid, null::text, null::text, null::text, null::text[], null::text,
             v.visit, v.created_at, true, 'no_lead'::text
        from inbound.whatsapp_site_visit v
        left join inbound.website ws on ws.tenant_id = v.tenant_id and ws.id = v.website_id
       where true
         ${f.id !== undefined ? sql`and v.id = ${f.id}` : sql`and v.created_at >= ${f.from} and v.created_at < ${f.to}`}
         ${f.sourceId !== undefined ? sql`and v.website_id = ${f.sourceId}` : sql``}
         ${f.now !== undefined ? sql`and v.expires_at > ${f.now}` : sql``}
         ${
           pat !== null
             ? sql`and (ws.name ilike ${pat} or v.website_id::text = ${f.search?.text.toLowerCase() ?? ''}
                   or ${visitSearch(sql`v.visit`, pat)})`
             : sql``
         }
         ${f.before ? sql`and (v.created_at, v.id) < (${new Date(f.before[0])}, ${f.before[1]}::uuid)` : sql``}`;
}

async function readAttempts(tx: TenantTx, f: AttemptFilter, limit: number): Promise<AttemptRow[]> {
  const r = await sql<AttemptRow>`
    select * from (${await attemptsInner(tx, f)}) x
     where true ${f.result !== undefined ? sql`and x.result = ${f.result}` : sql``}
     order by x.received_at desc, x.id desc
     limit ${limit}`.execute(tx.db);
  return r.rows;
}

/**
 * The total stops counting here (L5 of the M15-L6 isolation audit): a busy business does not pay for a full count on every open.
 * A total above it means "more than 10,000".
 */
export const LEAD_LOG_TOTAL_CAP = 10_000;

/** How many attempts the filter holds (M15-L6, the first page only): one count over the same read, at most the cap plus one. */
async function countAttempts(tx: TenantTx, f: AttemptFilter): Promise<number> {
  const r = await sql<{ n: string }>`
    select count(*)::text as n from (
      select 1 from (${await attemptsInner(tx, f)}) x
       where true ${f.result !== undefined ? sql`and x.result = ${f.result}` : sql``}
       limit ${LEAD_LOG_TOTAL_CAP + 1}) c`.execute(tx.db);
  return Number(r.rows[0]?.n ?? 0);
}

type CountRow = {
  owner_kind: 'hosted_form' | 'lead_source';
  owner_id: string;
  reason: string;
  hour: Date;
  count: number;
  source_name: string | null;
};

type CountFilter = {
  from: Date;
  to: Date;
  kind?: LeadLogSourceKind;
  sourceId?: string;
  result?: LeadLogResult;
  before?: CountPos | null;
  /** M15-L6: a search reads attempts only (a count row holds nothing a search could match) */
  searching?: boolean;
};

/** The conditions of the count rows, or undefined when the filter can hold none. */
async function countsWhere(tx: TenantTx, f: CountFilter) {
  if (f.searching) return undefined;
  if (!(await leadLogReady(tx))) return undefined;
  if (f.result !== undefined && ATTEMPT_RESULTS.has(f.result)) return undefined;
  const owner =
    f.kind === undefined
      ? sql``
      : f.kind === 'website_form'
        ? sql`and c.owner_kind = 'hosted_form'`
        : f.kind === 'incoming_webhook'
          ? sql`and c.owner_kind = 'lead_source'`
          : undefined;
  if (owner === undefined) return undefined;
  const spam = [...SPAM_REASONS];
  return sql`c.hour >= ${new Date(Math.floor(f.from.getTime() / 3_600_000) * 3_600_000)} and c.hour < ${f.to}
       ${owner}
       ${f.sourceId !== undefined ? sql`and c.owner_id = ${f.sourceId}` : sql``}
       ${f.result === 'spam' ? sql`and c.reason in (${sql.join(spam)})` : sql``}
       ${f.result === 'refused' ? sql`and c.reason not in (${sql.join(spam)})` : sql``}`;
}

async function readCounts(tx: TenantTx, f: CountFilter, limit: number): Promise<CountRow[]> {
  const where = await countsWhere(tx, f);
  if (where === undefined) return [];
  const r = await sql<CountRow>`
    select c.owner_kind, c.owner_id, c.reason, c.hour, c.count, ls.name as source_name
      from inbound.intake_count c
      left join inbound.lead_source ls
        on c.owner_kind = 'lead_source' and ls.tenant_id = c.tenant_id and ls.id = c.owner_id
     where ${where}
       ${
         f.before
           ? sql`and (c.hour, c.owner_kind, c.owner_id, c.reason) < (${new Date(f.before[0])}, ${f.before[1]}, ${f.before[2]}::uuid, ${f.before[3]})`
           : sql``
       }
     order by c.hour desc, c.owner_kind desc, c.owner_id desc, c.reason desc
     limit ${limit}`.execute(tx.db);
  return r.rows;
}

/** How many count rows the filter holds (M15-L6): each is one entry of the list; its own count says how many it stands for. */
async function countRows(tx: TenantTx, f: CountFilter): Promise<number> {
  const where = await countsWhere(tx, f);
  if (where === undefined) return 0;
  const r = await sql<{ n: string }>`
    select count(*)::text as n from (
      select 1 from inbound.intake_count c where ${where} limit ${LEAD_LOG_TOTAL_CAP + 1}) c`.execute(tx.db);
  return Number(r.rows[0]?.n ?? 0);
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
    case 'site_visit':
      return { kind: 'website_tracking', id: r.route_id, name: r.source_name };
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
    brief: {
      landingPage: r.system === 'hosted_form' || r.system === 'site_visit' ? pageOfVisit(r.visit) : null,
      metaPage: r.system === 'meta_leadgen' ? r.page_name : null,
      metaFormId: r.system === 'meta_leadgen' ? textOrNull(r.meta_form_id) : null,
      externalRef: r.system === 'meta_leadgen' ? textOrNull(r.vendor_event_id) : null,
      event:
        r.system === 'whatsapp' || r.system === 'gallabox'
          ? r.event_type === DELIVERY_NOTICE || /status/i.test(r.event_type ?? '')
            ? 'status'
            : r.event_type === 'message' || /message/i.test(r.event_type ?? '')
              ? 'message'
              : 'other'
          : null,
      noticeStatus: r.notice_status && /^[a-z_]{1,40}$/.test(r.notice_status) ? r.notice_status : null,
      fieldNames: fieldNamesOf(r.field_names),
      httpStatus: STORED_STATUS[r.system] ?? null,
    },
    // a body is kept only until the lead is made (then the lead holds it); a website form's visit is read here, a webhook's later
    tracking:
      (r.system === 'hosted_form' && !r.processed) || r.system === 'site_visit'
        ? r.visit
          ? attributionOfVisit(r.visit)
          : null
        : null,
    workId: r.work_id,
  };
}

const textOrNull = (v: unknown): string | null =>
  typeof v === 'string' && v !== '' ? v.slice(0, 200) : null;

/** The landing page of a kept visit: the first touch's, else the latest's. */
function pageOfVisit(raw: unknown): string | null {
  const v = readVisitEnvelope(raw).visit;
  return pageOnly(v?.first?.page) ?? pageOnly(v?.latest?.page);
}

/** A web address as the log shows it: its origin and path only, never its query or fragment (they may carry an e-mail, a click id or a code). */
function pageOnly(u: string | null | undefined): string | null {
  if (typeof u !== 'string' || u === '') return null;
  try {
    const x = new URL(u);
    if (x.protocol !== 'http:' && x.protocol !== 'https:') return null;
    return `${x.origin}${x.pathname}`;
  } catch {
    return null;
  }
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
    brief: {
      landingPage: null,
      metaPage: null,
      metaFormId: null,
      externalRef: null,
      event: null,
      noticeStatus: null,
      fieldNames: null,
      httpStatus: REFUSAL_STATUS[r.reason] ?? null,
    },
    tracking: null,
    workId: null,
  };
}

/**
 * Where a kept incoming-webhook delivery came from (M15-L6): the body read again with the source's map as it is now, the visit
 * taken out exactly as processing takes it (splitDelivery). Undefined when nothing is kept or it cannot be read.
 */
async function webhookTracking(
  tx: TenantTx,
  rows: readonly { id: string; lead_source_id: string | null }[],
): Promise<Map<string, { tracking: LeadLogAttribution | null; names: string[] | null }>> {
  const out = new Map<string, { tracking: LeadLogAttribution | null; names: string[] | null }>();
  const wanted = rows.filter((r) => r.lead_source_id !== null);
  if (wanted.length === 0) return out;
  const bodies = await tx.db
    .selectFrom('inbound.hosted_submission')
    .select(['inbox_id', 'raw_body', 'content_type'])
    .where(
      'inbox_id',
      'in',
      wanted.map((r) => r.id),
    )
    .execute();
  const maps = new Map<string, FormMap>();
  for (const b of bodies) {
    if (!b.raw_body) continue;
    const sourceId = wanted.find((r) => r.id === b.inbox_id)?.lead_source_id;
    if (!sourceId) continue;
    const read = await readLeadSourceBody(Buffer.from(b.raw_body), b.content_type);
    if (read.kind !== 'read') continue;
    let map = maps.get(sourceId);
    if (!map) {
      map = await loadFormMap(tx, { leadSourceId: sourceId }, sourceId, null);
      maps.set(sourceId, map);
    }
    const visit = splitDelivery(read.fields, map).visit;
    out.set(b.inbox_id, {
      tracking: visit ? attributionOfVisit(visit) : null,
      names: fieldNamesOf(read.fields.slice(0, 20).map((f) => f.path)),
    });
  }
  return out;
}

/** The entries of a page with the webhook bodies' tracking and field names filled in. */
async function withWebhookTracking(tx: TenantTx, rows: readonly AttemptRow[]): Promise<LeadLogEntry[]> {
  const kept = rows.filter((r) => r.system === 'lead_webhook' && !r.processed && r.body_kept);
  const read = await webhookTracking(tx, kept);
  return rows.map((r) => {
    const e = attemptEntry(r);
    const t = read.get(r.id);
    return t ? { ...e, tracking: t.tracking ?? e.tracking, brief: { ...e.brief, fieldNames: t.names } } : e;
  });
}

/**
 * The filter codes of a read checked (400 `bad_request` naming the field): the type, the result, the source id, the page size
 * and the cursor. A search runs this before it looks for any person (M15-L6), so a bad filter spends no search.
 */
export function checkLeadLogQuery(
  q: Pick<LeadLogQuery, 'sourceKind' | 'result' | 'sourceId' | 'limit' | 'cursor'>,
): {
  kind: LeadLogSourceKind | undefined;
  result: LeadLogResult | undefined;
  sourceId: string | undefined;
  limit: number;
  cursor: Cursor | undefined;
} {
  const kind = q.sourceKind as LeadLogSourceKind | undefined;
  if (kind !== undefined && !LEAD_LOG_SOURCE_KINDS.includes(kind)) bad('source_kind');
  const result = q.result as LeadLogResult | undefined;
  if (result !== undefined && !LEAD_LOG_RESULTS.includes(result)) bad('result');
  const sourceId = q.sourceId?.toLowerCase();
  if (sourceId !== undefined && !isUuid(sourceId)) bad('source_id');
  const limit = q.limit ?? LEAD_LOG_DEFAULT_LIMIT;
  if (!Number.isInteger(limit) || limit < 1 || limit > LEAD_LOG_MAX_LIMIT) bad('limit');
  const cursor = q.cursor !== undefined ? decodeCursor(q.cursor) : undefined;
  return { kind, result, sourceId, limit, cursor };
}

/** One page of the log, newest first: the attempts and the counts merged by time. `now` is the platform clock's. */
export async function readLeadLog(
  tx: TenantTx,
  q: LeadLogQuery,
  now: Date,
): Promise<{ entries: LeadLogEntry[]; nextCursor: string | null; total: number | null }> {
  const { kind, result, sourceId, limit, cursor } = checkLeadLogQuery(q);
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
    now,
    ...(kind !== undefined ? { kind } : {}),
    ...(sourceId !== undefined ? { sourceId } : {}),
    ...(result !== undefined ? { result } : {}),
  };
  const search = q.search ? { text: q.search.text.trim(), leadIds: q.search.leadIds } : undefined;
  if (search !== undefined && (search.text.length < 2 || search.text.length > 100)) bad('q');
  const af = search !== undefined ? { ...f, search } : f;
  const cf = search !== undefined ? { ...f, searching: true } : f;
  const skipAttempts = (cursor?.ad ?? false) || (result !== undefined && !ATTEMPT_RESULTS.has(result));
  const attempts = skipAttempts
    ? []
    : await readAttempts(tx, { ...af, before: cursor?.a ?? null }, limit + 1);
  const counts = cursor?.cd ? [] : await readCounts(tx, { ...cf, before: cursor?.c ?? null }, limit + 1);
  // the first page says how many rows (entries) the filter holds, a count row being one; capped; later pages do not count again
  const total =
    cursor !== undefined
      ? null
      : Math.min(
          LEAD_LOG_TOTAL_CAP + 1,
          (skipAttempts ? 0 : await countAttempts(tx, af)) + (await countRows(tx, cf)),
        );
  // merged newest first; on the same time an attempt comes before a count
  const page: LeadLogEntry[] = [];
  const taken: AttemptRow[] = [];
  let ai = 0;
  let ci = 0;
  while (page.length < limit && (ai < attempts.length || ci < counts.length)) {
    const a = attempts[ai];
    const c = counts[ci];
    if (a && (!c || new Date(a.received_at).getTime() >= new Date(c.hour).getTime())) {
      page.push(attemptEntry(a));
      taken.push(a);
      ai += 1;
    } else if (c) {
      page.push(countEntry(c));
      ci += 1;
    }
  }
  const moreA = ai < attempts.length;
  const moreC = ci < counts.length;
  // the webhook bodies still kept are read once for the page (their visit), in page order
  const filled = new Map((await withWebhookTracking(tx, taken)).map((e) => [e.id, e]));
  const entries = page.map((e) => (e.kind === 'attempt' ? (filled.get(e.id) ?? e) : e));
  if (!moreA && !moreC) return { entries, nextCursor: null, total };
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
  return { entries, nextCursor: encodeCursor(next), total };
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
  /** M15-L6: the page the visit landed on and the site it came from (kept without query or personal path parts) */
  landing_page: string | null;
  referrer: string | null;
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
  landing_page: null,
  referrer: null,
};

export interface LeadLogStepRow {
  at: Date;
  step: string;
  code: string | null;
  /** M15-L6: the processing item ("job") a step belongs to, and how many tries it had by then */
  jobId?: string | null;
  tries?: number | null;
}

/** M15-L6: what arrived, as far as it is still kept, for the "What arrived" view. */
export interface LeadLogPayload {
  /**
   * `shown`: `data` holds it, value by value under the log's rules; `hidden`: kept, but this viewer may not see it (a WhatsApp
   * message needs the message-body permission); `gone`: no longer kept (moved onto the lead when it was made, or deleted at day
   * 30); `erased`: removed because the person was erased (or, for a WhatsApp message, its 30 days passed); `none`: nothing is kept
   * for this kind of entry.
   */
  readonly state: 'shown' | 'hidden' | 'gone' | 'erased' | 'none';
  readonly data: unknown;
  /** how many values `data` shows as HIDDEN_VALUE, and how many names were left out (they look like a phone or an e-mail) */
  readonly masked: number;
}

/** The text a value that is not shown has in `data`; the screen says what it means. */
export const HIDDEN_VALUE = '[hidden]';

export interface LeadLogDetail {
  readonly entry: LeadLogEntry;
  readonly timeline: LeadLogStepRow[];
  readonly nextTryAt: Date | null;
  readonly bodyKeptUntil: Date | null;
  readonly fields: LeadLogField[];
  readonly hiddenFields: number;
  readonly valuesShown: boolean;
  /** from the kept body (a lead not made yet); a made lead's comes from the lead itself (the module) */
  readonly attribution: LeadLogAttribution;
  readonly payload: LeadLogPayload;
}

const fieldOfPlaced = (p: PlacedField): LeadLogField =>
  p.placedAs.startsWith('not_placed:')
    ? { name: p.name, placedAs: null, reason: p.placedAs.slice('not_placed:'.length), value: null }
    : { name: p.name, placedAs: p.placedAs, reason: null, value: null };

/**
 * A value is never shown for a restricted (health or sensitive) Inquiry field, nor for a name that may hold a click id, nor (M15-L6)
 * for a key that names a secret. A value that itself carries a click id (an address with `gclid=`) is hidden by `shownValue`.
 */
const restricted = (placedAs: string | null, name: string, writable: ReadonlySet<string>): boolean =>
  CLICK_ID_NAMES.has(name.toLowerCase()) ||
  secretName(name) ||
  (placedAs !== null &&
    placedAs.startsWith('inquiry_field:') &&
    !writable.has(placedAs.slice('inquiry_field:'.length)));

function attributionOfVisit(raw: unknown): LeadLogAttribution {
  const v = readVisitEnvelope(raw).visit;
  if (!v) return NO_ATTRIBUTION;
  // the first touch names the campaign that brought the person (as the lead keeps it, leadAttributionOf); the latest fills a gap
  const values = { ...(v.latest?.values ?? {}), ...(v.first?.values ?? {}) };
  // the same rule as the detail's visit (shownVisit): a value that may carry a click id or looks like a secret is never shown
  const pick = (k: string) => {
    const x = values[k];
    return typeof x === 'string' && keepableUnmapped(x) && !SECRET_VALUE.test(x) ? x : null;
  };
  return {
    ...NO_ATTRIBUTION,
    landing_page: pageOnly(v.first?.page) ?? pageOnly(v.latest?.page),
    referrer: pageOnly(v.first?.referrer) ?? pageOnly(v.latest?.referrer),
    utm_source: pick('utm_source'),
    utm_medium: pick('utm_medium'),
    utm_campaign: pick('utm_campaign'),
    utm_term: pick('utm_term'),
    utm_content: pick('utm_content'),
    click_ids: Object.keys(v.click_ids ?? {}),
  };
}

/** A key that names a secret: its value is never shown (a tool may send its own token with a lead). */
const SECRET_NAME =
  /secret|token|signature|passw|passcode|credential|authori[sz]ation|api[-_]?key|access[-_]?key|private[-_]?key|hmac|cookie|session|(^|[^a-z])(sig|key|auth|pass|pwd|bearer|jwt|otp|pin|nonce)([^a-z]|$)/i;
/**
 * A key that names a secret, also when the words are joined in camelCase (`appKey`, `authKey`, `pinCode`, `APIKey`): the
 * name is tested as it came and with its camelCase words split by `_`.
 */
const secretName = (name: string): boolean =>
  SECRET_NAME.test(name) ||
  SECRET_NAME.test(name.replace(/([A-Z]+)([A-Z][a-z])/g, '$1_$2').replace(/([a-z0-9])([A-Z])/g, '$1_$2'));
/** A value shaped like a secret, whatever its key is called: a JSON web token, a secret key, a bearer header. */
const SECRET_VALUE = /^\s*(?:eyJ[A-Za-z0-9_-]{8,}|sk_[A-Za-z0-9_]{8,}|bearer\s+\S)/i;
/** A link: `https://…`, any `scheme://…`, or a protocol-relative `//host/…` (a signed media link, a reset link). */
const LINK = /^\s*(?:[a-z][a-z0-9+.-]*:)?\/\//i;
/** the values of a value list joined, or null when any of them may carry a click id or looks like a secret */
const shownValue = (values: readonly string[]): string | null =>
  values.every((v) => keepableUnmapped(v) && !SECRET_VALUE.test(v)) ? values.join(', ') : null;

const PAYLOAD_DEPTH = 8;
const PAYLOAD_ITEMS = 50;
const PAYLOAD_TEXT = 2_000;

/** What a WhatsApp message or notice shows (M3 of the M15-L6 isolation audit): an allow-list, never a deny-list. */
const MESSAGE_SHOWN = new Set([
  'type',
  'timestamp',
  'body',
  'caption',
  'mime_type',
  'mimetype',
  'status',
  'code',
  'error_code',
  'title',
  'message',
  'details',
  'category',
  'event',
  'event_type',
  'direction',
]);
/** The person's own phone numbers and name: shown only to a viewer who may see contacts. */
const MESSAGE_PERSON = new Set([
  'from',
  'to',
  'wa_id',
  'recipient_id',
  'phone',
  'phone_number',
  'name',
  'profile_name',
]);

/**
 * A WhatsApp message as it came (only for a viewer who may read message bodies): only the names worth showing (type, time, text,
 * caption, file type, status, error codes), the person's numbers and name only with `contacts`; every other value, a link, a value
 * shaped like a secret, and whatever is cut (too deep, too many items) is hidden and counted. Objects and lists are walked.
 */
function sanitizedMessage(
  v: unknown,
  depth: number,
  m: { masked: number },
  contacts: boolean,
  key = '',
): unknown {
  if (v !== null && typeof v === 'object') {
    if (depth > PAYLOAD_DEPTH) {
      m.masked += 1;
      return HIDDEN_VALUE;
    }
    const all = Array.isArray(v) ? v : Object.entries(v);
    if (all.length > PAYLOAD_ITEMS) m.masked += all.length - PAYLOAD_ITEMS;
    if (Array.isArray(v))
      return v.slice(0, PAYLOAD_ITEMS).map((x) => sanitizedMessage(x, depth + 1, m, contacts, key));
    const out: Record<string, unknown> = {};
    for (const [k, x] of Object.entries(v).slice(0, PAYLOAD_ITEMS))
      out[k] = sanitizedMessage(x, depth + 1, m, contacts, k.toLowerCase());
    return out;
  }
  if (v === null || v === undefined) return v;
  const shownKey = MESSAGE_SHOWN.has(key) || (contacts && MESSAGE_PERSON.has(key));
  if (typeof v === 'string') {
    if (!shownKey || LINK.test(v) || SECRET_VALUE.test(v)) {
      m.masked += 1;
      return HIDDEN_VALUE;
    }
    return v.length > PAYLOAD_TEXT ? `${v.slice(0, PAYLOAD_TEXT)}…` : v;
  }
  if (!shownKey) {
    m.masked += 1;
    return HIDDEN_VALUE;
  }
  return v;
}

/** A Meta lead's notice holds ids only (the answers are read from Meta): its plain ids and times, nothing else. */
function metaNotice(v: unknown): Record<string, unknown> | undefined {
  if (v === null || typeof v !== 'object' || Array.isArray(v)) return undefined;
  const out: Record<string, unknown> = {};
  for (const [k, x] of Object.entries(v))
    if (
      /^[a-z_]{1,40}$/.test(k) &&
      (typeof x === 'number' || (typeof x === 'string' && /^[0-9]{1,40}$/.test(x)))
    )
      out[k] = x;
  return out;
}

/** A value list as it shows in `data`: one value alone, several as a list. */
const shown = (values: readonly string[]): unknown => (values.length === 1 ? values[0] : [...values]);

/**
 * The visit kept beside a form or a tracking visit, as the detail shows it (H1 of the M15-L6 isolation audit): of each touch its
 * time, its pages without query or fragment and its UTM values; every other web address value, the visitor ids, the WhatsApp
 * reference and every click id are hidden and counted.
 */
function shownVisit(raw: unknown, m: { masked: number }): unknown {
  const v = readVisitEnvelope(raw).visit;
  if (!v) return undefined;
  const hide = (x: unknown) => {
    if (x === undefined) return undefined;
    m.masked += 1;
    return HIDDEN_VALUE;
  };
  const page = (u: string | undefined) => {
    if (u === undefined) return undefined;
    const clean = pageOnly(u);
    if (clean !== u) m.masked += 1;
    return clean ?? HIDDEN_VALUE;
  };
  const touch = (t: typeof v.first) => {
    if (!t) return undefined;
    const values: Record<string, string> = {};
    for (const [name, value] of Object.entries(t.values ?? {})) {
      const n = name.toLowerCase();
      if (
        (UTM_NAMES as readonly string[]).includes(n) &&
        !CLICK_ID_NAMES.has(n) &&
        typeof value === 'string' &&
        keepableUnmapped(value) &&
        !SECRET_VALUE.test(value)
      )
        values[name] = value;
      else values[name] = hide(value) as string;
    }
    return {
      ...(t.at !== undefined ? { at: t.at } : {}),
      ...(t.page !== undefined ? { page: page(t.page) } : {}),
      ...(t.referrer !== undefined ? { referrer: page(t.referrer) } : {}),
      ...(Object.keys(values).length > 0 ? { values } : {}),
    };
  };
  const first = touch(v.first);
  const latest = touch(v.latest);
  return {
    ...(v.visitor_id ? { visitor_id: hide(v.visitor_id) } : {}),
    ...(v.site_visitor_id ? { site_visitor_id: hide(v.site_visitor_id) } : {}),
    ...(v.whatsapp_ref ? { whatsapp_ref: hide(v.whatsapp_ref) } : {}),
    ...(first ? { first } : {}),
    ...(latest ? { latest } : {}),
    ...(v.click_ids
      ? { click_ids: Object.fromEntries(Object.keys(v.click_ids).map((k) => [k, hide(k)])) }
      : {}),
    ...(v.clicked_at ? { clicked_at: v.clicked_at } : {}),
  };
}

export interface LeadLogEntryOptions {
  /** the viewer may read message bodies at every Location (MESSAGE_BODY_PERMISSIONS): only then a WhatsApp message shows */
  readonly messageBodies: boolean;
  /** the viewer may see contacts: only then a WhatsApp message shows the person's numbers and name */
  readonly contacts?: boolean;
}

/** One attempt with what happened and what arrived. Undefined for a count row, an unknown id or another tenant's (RLS). */
export async function readLeadLogEntry(
  tx: TenantTx,
  id: string,
  now: Date,
  opts: LeadLogEntryOptions = { messageBodies: false },
): Promise<LeadLogDetail | undefined> {
  if (!isUuid(id)) return undefined;
  const far = new Date(now.getTime() + DAY_MS);
  const [row] = await readAttempts(tx, { from: new Date(0), to: far, id, now }, 1);
  if (!row) return undefined;
  const entry = attemptEntry(row);
  const items = await tx.db
    .selectFrom('platform.work_item')
    .select([
      'id',
      'state',
      'attempt',
      'failures',
      'last_error_code',
      'created_at',
      'claimed_at',
      'finished_at',
      'not_before',
    ])
    .where('kind', '=', INBOUND_PROCESS_KIND)
    .where('ref_type', '=', 'inbox_entry')
    .where('ref_id', '=', row.id)
    .orderBy('created_at')
    .limit(20)
    .execute();
  // the real rows only: the entry, each processing item and what its last try did (a try's history is not kept, its count is)
  const timeline: LeadLogStepRow[] = [{ at: new Date(row.received_at), step: 'received', code: null }];
  for (const w of items) {
    timeline.push({ at: new Date(w.created_at), step: 'queued', code: null, jobId: w.id, tries: null });
    // a dead item may have no finish time: it stopped trying at its last claim
    const stopped = w.state === 'dead' || w.state === 'outcome_unknown';
    if (w.finished_at !== null || stopped)
      timeline.push({
        at: new Date(w.finished_at ?? w.claimed_at ?? w.created_at),
        step: w.state === 'done' ? 'processed' : w.state === 'dropped' ? 'dropped' : 'failed',
        code: w.last_error_code,
        jobId: w.id,
        tries: w.attempt,
      });
    else if (w.state === 'claimed')
      timeline.push({
        at: new Date(w.claimed_at ?? w.created_at),
        step: 'running',
        code: null,
        jobId: w.id,
        tries: w.attempt,
      });
    else if (w.last_error_code !== null)
      timeline.push({
        at: new Date(w.claimed_at ?? w.created_at),
        step: 'tried',
        code: w.last_error_code,
        jobId: w.id,
        tries: w.attempt,
      });
  }
  if (row.processed && row.processed_at !== null)
    timeline.push({ at: new Date(row.processed_at), step: 'done', code: row.lead_outcome });

  let fields: LeadLogField[] = [];
  let hidden = 0;
  let valuesShown = false;
  let attribution = NO_ATTRIBUTION;
  let payload: LeadLogPayload = { state: 'none', data: null, masked: 0 };
  let visitKeptUntil: Date | null = null;
  const placed = readPlacement(row.placement);
  if (placed) {
    fields = placed.fields.map(fieldOfPlaced);
    hidden = placed.hidden;
  }
  // a made lead's body is shown by the lead (to a viewer who may see it), never here (L3 of the M15-L6 isolation audit)
  if (row.body_kept && !placed && row.system === 'hosted_form' && row.hosted_form_id !== null) {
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
      const byName = new Map(read.answers.map((a) => [a.key, a.values.map((x) => String(x))]));
      const shownOf = new Map<string, string | null>();
      const built = p.fields.map((f) => {
        const base = fieldOfPlaced(f);
        const values = byName.get(f.name);
        const value =
          values !== undefined && !restricted(base.placedAs, f.name, writable) ? shownValue(values) : null;
        shownOf.set(f.name, value);
        return { ...base, value };
      });
      if (!placed) {
        fields = built;
        hidden = p.hidden;
        valuesShown = true;
      }
      attribution = attributionOfVisit(read.visit);
      const m = { masked: p.hidden };
      const shownFields: Record<string, unknown> = {};
      for (const a of read.answers) {
        if (!shownOf.has(a.key)) continue; // a name that looks personal: left out, counted
        const v = shownOf.get(a.key);
        if (v === null || v === undefined) {
          m.masked += 1;
          shownFields[a.key] = HIDDEN_VALUE;
        } else shownFields[a.key] = shown(a.values.map((x) => String(x)));
      }
      const visit = read.visit !== undefined ? shownVisit(read.visit, m) : undefined;
      payload = {
        state: 'shown',
        masked: m.masked,
        data: {
          submission_id: read.submissionId,
          submitted_at: read.submittedAt.toISOString(),
          fields: shownFields,
          consents: Object.fromEntries(read.checkboxes.map((c) => [c.key, c.checked])),
          ...(visit !== undefined ? { visit } : {}),
        },
      };
    }
  } else if (row.body_kept && !placed && row.system === 'lead_webhook') {
    const held = await readStuckLeadFields(
      tx,
      { inboxId: row.id, leadSourceId: row.lead_source_id },
      { withValues: true },
    );
    const writable = await writableInquiryFieldKeys(tx);
    const built = held.fields.map((f) => {
      const placedAs = f.mapping
        ? placedAsOf(f.mapping)
        : f.automatic === 'contact'
          ? 'contact'
          : f.automatic;
      const value =
        f.values !== null && !restricted(placedAs, f.path, writable) ? shownValue(f.values) : null;
      return {
        name: f.path,
        placedAs,
        reason: placedAs === null ? 'no_mapping' : null,
        value,
        values: f.values,
      };
    });
    if (!placed) {
      fields = built.map(({ values: _, ...f }) => f);
      hidden = held.hidden;
      valuesShown = held.valuesShown;
    }
    const tracking = await webhookTracking(tx, [{ id: row.id, lead_source_id: row.lead_source_id }]);
    attribution = tracking.get(row.id)?.tracking ?? NO_ATTRIBUTION;
    if (held.body === 'kept') {
      let masked = held.hidden;
      const data: Record<string, unknown> = {};
      for (const f of built) {
        if (f.value === null) {
          masked += 1;
          data[f.name] = HIDDEN_VALUE;
        } else data[f.name] = shown(f.values ?? []);
      }
      payload = { state: 'shown', masked, data };
    } else if (held.body === 'unreadable') payload = { state: 'none', data: null, masked: 0 };
  } else if (row.system === 'site_visit') {
    attribution = attributionOfVisit(row.visit);
    const kept = await tx.db
      .selectFrom('inbound.whatsapp_site_visit')
      .select('expires_at')
      .where('id', '=', row.id)
      .executeTakeFirst();
    visitKeptUntil = kept ? new Date(kept.expires_at) : null;
    const m = { masked: 0 };
    const visit = shownVisit(row.visit, m);
    payload = visit !== undefined ? { state: 'shown', data: { visit }, masked: m.masked } : payload;
  } else if (row.system === 'meta_leadgen') {
    const r = await tx.db
      .selectFrom('inbound.inbox')
      .select('payload')
      .where('id', '=', row.id)
      .executeTakeFirst();
    const notice = metaNotice(r?.payload);
    payload = notice ? { state: 'shown', data: notice, masked: 0 } : payload;
  } else if (row.system === 'whatsapp' || row.system === 'gallabox') {
    const r = await tx.db
      .selectFrom('inbound.inbox')
      .select('payload')
      .where('id', '=', row.id)
      .executeTakeFirst();
    if (isErasedPayload(r?.payload)) payload = { state: 'erased', data: null, masked: 0 };
    else if (!opts.messageBodies) payload = { state: 'hidden', data: null, masked: 0 };
    else {
      const m = { masked: 0 };
      payload = {
        state: 'shown',
        data: sanitizedMessage(r?.payload ?? null, 0, m, opts.contacts ?? false),
        masked: m.masked,
      };
    }
  }
  if (payload.state === 'none' && (row.system === 'hosted_form' || row.system === 'lead_webhook'))
    payload = {
      state: row.lead_outcome === 'erased' ? 'erased' : row.body_stored_at === null ? 'gone' : 'none',
      data: null,
      masked: 0,
    };
  return {
    entry,
    timeline,
    nextTryAt: entry.result === 'waiting' && row.not_before !== null ? new Date(row.not_before) : null,
    bodyKeptUntil:
      row.system === 'site_visit'
        ? visitKeptUntil
        : row.body_kept && row.body_stored_at !== null
          ? new Date(new Date(row.body_stored_at).getTime() + HOSTED_ANSWERS_TTL_DAYS * DAY_MS)
          : (row.system === 'whatsapp' || row.system === 'gallabox') && payload.state !== 'erased'
            ? new Date(new Date(row.received_at).getTime() + RAW_MESSAGE_TTL_DAYS * DAY_MS)
            : null,
    fields,
    hiddenFields: hidden,
    valuesShown,
    attribution,
    payload,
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
