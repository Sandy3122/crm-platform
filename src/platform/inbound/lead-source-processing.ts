// An incoming webhook delivery in the inbox becomes a Contact and a Lead (M16-05 part 05b; PADR-037, 052, 101), in ONE
// transaction with the lock on the entry and the completion, as a website form entry does (hosted-processing.ts).
//
//   * The stored bytes are read again (lead-source-body.ts) with the source's map of THIS moment; a body that cannot be read
//     goes dead as `payload_unreadable` and is listed for staff, its body kept until day 30.
//   * The same mapper as the forms (form-mapping.ts), with the business's map before the standard keys (a tool's top-level
//     `email` may be the account owner's) and the source's Location as the default.
//   * The visit (M16-03a): mapped paths (`visit` targets), and without a mapping any value named like a click id or a URL value
//     (`utm_*`); a mapped page address also gives the URL values and click ids of its query. The intake keeps only what the
//     business keeps (resolveVisit). No click id and no address with a query is ever an unmapped answer (the 90-day deletion
//     of click ids does not reach that table): they go into the visit or are dropped.
//   * A path mapped as consent counts only for true, "true", "yes", "on" or 1.
//   * The intake: channel `webhook`, the source's category (a source rule may change it), consent source `webhook`, the entry's
//     id as the lead's reference. No phone and no e-mail: dead as `lead_not_identified`, listed, body kept.
//   * From the third attempt the lead is made without its visit: a visit's fault never uses up the lead's retries.
//   * M16-08f F2a: a path mapped as "submitted at" dates the lead's first touch (never later than the arrival); without one, or
//     when it is missing or unreadable, the arrival does, as before.
// The values are personal data: nothing here logs a value; the one log line (a "submitted at" not used) has the source's id and a code.
import type { Clock } from '../clock/index.ts';
import type { TenantTx } from '../db/index.ts';
import type { BoundLogger } from '../log/index.ts';
import type { Outcome, WorkRegistry } from '../work/index.ts';
import { CLICK_ID_NAMES } from './click-ids.ts';
import { loadFormMap, recordUnmapped, withoutRestrictedValues } from './form-map-store.ts';
import {
  applyFormMap,
  type FormAnswer,
  type FormCheckbox,
  type FormMap,
  type VisitTarget,
} from './form-mapping.ts';
import { VISIT_LAST_ATTEMPT } from './hosted-processing.ts';
import { placementOf, recordLeadOutcome } from './lead-outcome.ts';
import { type BodyField, readLeadSourceBody } from './lead-source-body.ts';
import type { LeadIntakePort } from './port.ts';
import {
  cleanVisitAddress,
  dateText,
  type StoredTouch,
  type StoredVisit,
  toLeadVisit,
} from './visit-envelope.ts';

const URL_VALUE = /^utm_[a-z0-9_]{1,59}$/;
const VALUE_NAME = /^[a-z][a-z0-9_]{0,63}$/;
/** a value with a query (`?…=`), an absolute or a relative address alike */
const WITH_QUERY = /\?[^\s?=]*=/;
const CLICK_NAMES = [...CLICK_ID_NAMES].map((n) => n.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')).join('|');
/**
 * A click id anywhere in a value (any case): as a pair at the start or after `?`, `&`, `#`, `;` or a space (`gclid=`),
 * percent-encoded once or more (`gclid%3D`, `gclid%253D`, also after `%26` or `%3F`), or as the key of JSON text (`"gclid":`).
 */
const CLICK_PAIR = new RegExp(
  `(?:^|[?&#; ])(?:${CLICK_NAMES})=|(?:${CLICK_NAMES})%(?:25)*3d|"(?:${CLICK_NAMES})"\\s*:`,
  'i',
);
/** Whether a value may be kept as an unmapped answer: never one that may carry a click id (M2, N5; the 90-day deletion of
 * click ids does not reach that table). */
export const keepableUnmapped = (v: string): boolean => !WITH_QUERY.test(v) && !CLICK_PAIR.test(v);
const CONSENT_TRUE = new Set(['true', 'yes', 'on', '1']);
/** the names a list item names itself by (lead-source-body.ts) and the values they hold */
const PAIR = /\[(?:name|key|field|label)=((?:\\.|[^\]\\])*)\]\.(?:value|values|answer)(?:\[\])?$/;

/** The name a value is known by: the last step of its path, or the name of a pair (`answers[name=gclid].value`). */
export function leafName(path: string): string {
  const pair = PAIR.exec(path);
  const raw =
    pair?.[1] ??
    path
      .replace(/\[\]$/, '')
      .split(/(?<!\\)[.]/)
      .at(-1) ??
    '';
  return raw
    .replace(/\[[^\]]*\]$/, '')
    .replace(/\\(.)/g, '$1')
    .toLowerCase();
}

interface Split {
  answers: FormAnswer[];
  checkboxes: FormCheckbox[];
  visit: StoredVisit | undefined;
  /** M16-08f F2a: the raw value of the path mapped as "submitted at" (the first one), unread; undefined when none came */
  submittedAt?: string;
}

/** The fields of a body as answers for the mapper, with the visit and the consents taken out. */
export function splitDelivery(fields: readonly BodyField[], map: FormMap): Split {
  const answers: FormAnswer[] = [];
  const checkboxes: FormCheckbox[] = [];
  const touches: Record<
    'first' | 'latest',
    { at?: string; page?: string; referrer?: string; values: Record<string, string> }
  > = { first: { values: {} }, latest: { values: {} } };
  const clickIds: Record<string, string> = {};
  let visitorId: string | undefined;
  let clickedAt: string | undefined;
  let submittedAt: string | undefined;
  const setValue = (touch: 'first' | 'latest', name: string, v: string) => {
    if (!Object.hasOwn(touches[touch].values, name)) touches[touch].values[name] = v;
  };
  const setClick = (name: string, v: string) => {
    if (!Object.hasOwn(clickIds, name)) clickIds[name] = v;
  };
  const fromQuery = (touch: 'first' | 'latest', address: string) => {
    let u: URL;
    try {
      u = new URL(address.trim());
    } catch {
      return;
    }
    for (const [k, v] of u.searchParams) {
      const name = k.toLowerCase();
      if (v === '') continue;
      if (CLICK_ID_NAMES.has(name)) setClick(name, v);
      else if (VALUE_NAME.test(name)) setValue(touch, name, v);
    }
  };
  const toVisit = (t: VisitTarget, v: string) => {
    const touch = t.touch ?? 'first';
    switch (t.part) {
      case 'value':
        if (t.name) setValue(touch, t.name, v);
        return;
      case 'click_id':
        if (t.name) setClick(t.name, v);
        return;
      case 'page': {
        const page = cleanVisitAddress(v.trim());
        if (page && touches[touch].page === undefined) touches[touch].page = page;
        fromQuery(touch, v);
        return;
      }
      case 'referrer': {
        const ref = cleanVisitAddress(v.trim());
        if (ref && touches[touch].referrer === undefined) touches[touch].referrer = ref;
        return;
      }
      case 'visitor_id':
        visitorId ??= v;
        return;
      case 'clicked_at':
        clickedAt ??= v;
        return;
      // not a part of the visit: when the person sent it (read by the caller, `submittedAtOf`)
      case 'submitted_at':
        // a blank value of one mapped path never wins over a filled one of a later path
        if (v.trim() !== '') submittedAt ??= v;
        return;
    }
  };

  for (const f of fields) {
    const target = Object.hasOwn(map.fields, f.path) ? map.fields[f.path] : undefined;
    const consent = Object.hasOwn(map.consents, f.path) ? map.consents[f.path] : undefined;
    if (target?.kind === 'ignore') continue;
    const first = f.values[0];
    if (target?.kind === 'visit') {
      if (first !== undefined) toVisit(target, first);
      continue;
    }
    // a ticked box: a message consent, or (M16-11a) the person's "yes" or "no" to sharing results with ad platforms
    if (consent?.kind === 'consent' || consent?.kind === 'ad_sharing') {
      checkboxes.push({
        key: f.path,
        checked: first !== undefined && CONSENT_TRUE.has(first.trim().toLowerCase()),
      });
      continue;
    }
    if (target === undefined) {
      // without a mapping: a click id or a URL value goes into the visit, never into the unmapped answers
      const leaf = leafName(f.path);
      if (CLICK_ID_NAMES.has(leaf)) {
        if (first !== undefined) setClick(leaf, first);
        continue;
      }
      if (URL_VALUE.test(leaf)) {
        if (first !== undefined) setValue('first', leaf, first);
        continue;
      }
      // an address with a query may hold click ids: never kept as an unmapped answer
      const values = f.values.filter(keepableUnmapped);
      if (values.length > 0) answers.push({ key: f.path, values });
      continue;
    }
    answers.push({ key: f.path, values: [...f.values] });
  }

  const touchOf = (t: (typeof touches)['first']): StoredTouch | undefined => {
    const out = {
      ...(t.at ? { at: t.at } : {}),
      ...(t.page ? { page: t.page } : {}),
      ...(t.referrer ? { referrer: t.referrer } : {}),
      ...(Object.keys(t.values).length > 0 ? { values: t.values } : {}),
    };
    return Object.keys(out).length > 0 ? out : undefined;
  };
  const first = touchOf(touches.first);
  const latest = touchOf(touches.latest);
  const visit: StoredVisit = {
    ...(visitorId ? { visitor_id: visitorId } : {}),
    ...(first ? { first } : {}),
    ...(latest ? { latest } : {}),
    ...(Object.keys(clickIds).length > 0 ? { click_ids: clickIds } : {}),
    ...(clickedAt ? { clicked_at: clickedAt } : {}),
  };
  return {
    answers,
    checkboxes,
    visit: Object.keys(visit).length > 0 ? visit : undefined,
    ...(submittedAt !== undefined ? { submittedAt } : {}),
  };
}

/** Why the arrival time stands in for a mapped "submitted at": the label of the source's log line (a code, never the value). */
export type SubmittedAtFallback = 'missing' | 'unreadable' | 'no_zone' | 'after_arrival';

/** a date alone (`2026-12-26`): midnight UTC */
const DATE_ONLY = /^\d{4}-\d{2}-\d{2}$/;
/** a time of day in the text (`10:30`): then the zone must be said */
const HAS_TIME = /\d{1,2}:\d{2}/;
/**
 * the time of day directly followed by its zone, at the end: `Z`, `+04:00`, `+0400`, `+04`, `GMT`, `UTC` (with an offset after
 * them, as `GMT+0400`). Right after the time, so the day of a date (`-26`) is never taken for an offset.
 */
const TIME_WITH_ZONE =
  /\d{1,2}:\d{2}(?::\d{2}(?:[.,]\d+)?)?\s*(?:z|[+-]\d{2}(?::?\d{2})?|(?:gmt|utc)(?:\s*[+-]\d{2}(?::?\d{2})?)?)$/i;

/**
 * A mapped "submitted at" as an ISO time, or why it cannot be used. Readable: Unix time in seconds (10 digits) or milliseconds
 * (13 digits); a date alone (midnight UTC); a date and time WITH its zone. A date and time without a zone is not used
 * (`no_zone`): read in the server's zone it could make an old lead look new by hours. Only for "submitted at": the visit's
 * `clicked_at` keeps its own reading (visit-envelope.ts).
 */
export function readSubmittedAt(raw: string): { text: string } | { fallback: 'unreadable' | 'no_zone' } {
  const v = raw.trim();
  if (/^\d+$/.test(v)) {
    const ms = v.length === 10 ? Number(v) * 1000 : v.length === 13 ? Number(v) : undefined;
    const text = ms === undefined ? undefined : dateText(ms);
    return text === undefined ? { fallback: 'unreadable' } : { text };
  }
  const text = dateText(v);
  if (text === undefined) return { fallback: 'unreadable' };
  if (DATE_ONLY.test(v)) return { text };
  // a time of day without its zone, and any other form without a time (`26 Dec 2026`, read in the server's zone)
  if (!HAS_TIME.test(v) || !TIME_WITH_ZONE.test(v)) return { fallback: 'no_zone' };
  return { text };
}

/**
 * M16-08f F2a: when the person sent the request. The path the business mapped as "submitted at", read as a time
 * (`readSubmittedAt`) and never later than the entry's arrival (a tool's clock ahead of ours, or a made-up time, must not make an
 * old lead look new; the arrival is never later than now). Without a mapping: the arrival, as before (the source shows a warning,
 * `submitted_at_not_mapped`); the request counts as proven, as every webhook delivery did. A mapped path that is missing or cannot
 * be used: the arrival too, `fallback` says why, and the request is NOT proven fresh (`proven: false`: the lead gets no request
 * channel, so no automatic answer later). A time after the arrival: dated at the arrival, still proven.
 */
export function submittedAtOf(
  map: FormMap,
  raw: string | undefined,
  receivedAt: Date,
): { at: Date; proven: boolean; fallback?: SubmittedAtFallback } {
  const mapped = Object.values(map.fields).some((t) => t.kind === 'visit' && t.part === 'submitted_at');
  if (!mapped) return { at: receivedAt, proven: true };
  if (raw === undefined || raw.trim() === '') return { at: receivedAt, proven: false, fallback: 'missing' };
  const read = readSubmittedAt(raw);
  if ('fallback' in read) return { at: receivedAt, proven: false, fallback: read.fallback };
  const at = new Date(read.text);
  return at.getTime() > receivedAt.getTime()
    ? { at: receivedAt, proven: true, fallback: 'after_arrival' }
    : { at, proven: true };
}

/**
 * Runs one webhook entry inside the caller's locked transaction. Answers an outcome to stop with (dead letter), or undefined:
 * the caller marks the entry processed and completes the item in the same transaction.
 */
export async function processLeadWebhookEntry(
  tx: TenantTx,
  deps: {
    clock: Clock;
    registry: WorkRegistry;
    intake: LeadIntakePort;
    correlationId: string;
    /** the processing item's attempt (1 first); from the third the visit is left out */
    attempt?: number;
    /** M16-08f F2a: where a "submitted at" that could not be used is said (the source's id and a code, never the value) */
    log?: BoundLogger;
  },
  entry: { id: string; leadSourceId: string | null; receivedAt: Date },
): Promise<Outcome | undefined> {
  if (entry.leadSourceId === null) return { status: 'dead', errorCode: 'bad_webhook_entry' };
  const row = await tx.db
    .selectFrom('inbound.hosted_submission')
    .select(['raw_body', 'content_type'])
    .where('inbox_id', '=', entry.id)
    .executeTakeFirst();
  if (!row?.raw_body) return { status: 'dead', errorCode: 'payload_unreadable' };
  const source = await tx.db
    .selectFrom('inbound.lead_source')
    .select(['id', 'location_id', 'source_category'])
    .where('id', '=', entry.leadSourceId)
    .executeTakeFirst();
  // "record not found" is an error (PADR-019): a source is never deleted but with its business
  if (!source) return { status: 'dead', errorCode: 'lead_source_missing' };
  const body = await readLeadSourceBody(Buffer.from(row.raw_body), row.content_type);
  if (body.kind !== 'read') return { status: 'dead', errorCode: 'payload_unreadable' };

  const formSource = { leadSourceId: source.id };
  const map = await loadFormMap(tx, formSource, source.id, source.location_id);
  const split = splitDelivery(body.fields, map);
  const intake = applyFormMap(split.answers, split.checkboxes, map, { mapFirst: true });
  // M16-08f F2a: the mapped "submitted at", else the arrival; a mapped one that could not be used is said, without its value
  const submitted = submittedAtOf(map, split.submittedAt, entry.receivedAt);
  if (submitted.fallback)
    deps.log?.info('inbound.lead_submitted_at_fallback', {
      reason_code: submitted.fallback,
      ref_type: 'lead_source',
      ref_id: source.id,
    });
  // from the third attempt without the visit: a visit's fault never uses up the lead's retries
  const visit = (deps.attempt ?? 1) > VISIT_LAST_ATTEMPT ? undefined : toLeadVisit(split.visit);
  const result = await deps.intake.createLead({
    tx,
    registry: deps.registry,
    correlationId: deps.correlationId,
    intake,
    sourceCategory: source.source_category,
    channel: 'webhook',
    ...(visit ? { visit } : {}),
    attribution: { formId: null, adId: null, adsetId: null, campaignId: null, organic: false },
    leadRef: entry.id,
    consentSource: 'webhook',
    // never later than now (a stored time from a clock that ran ahead must not date the first touch in the future)
    submittedAt: new Date(Math.min(submitted.at.getTime(), deps.clock.now().getTime())),
    // a mapped "submitted at" that is missing or cannot be used: the lead is made, but not as a proven fresh request
    ...(submitted.proven ? {} : { requestNotProven: true }),
  });
  // kept for staff, never dropped: the whole transaction rolls back, so the body stays until the purge at day 30
  if (result.outcome === 'not_identified') return { status: 'dead', errorCode: 'lead_not_identified' };
  // the port says this of a Meta lead only
  if (result.outcome === 'already_here') throw new Error('unexpected_lead_outcome');
  // the values now live in records an erasure reaches, or were refused for an erased person: the body goes now
  await tx.db.deleteFrom('inbound.hosted_submission').where('inbox_id', '=', entry.id).execute();
  // M15-L1: the lead it made, whether the customer was new and where each field went (names only), for the lead log
  await recordLeadOutcome(tx, entry.id, {
    outcome: result.outcome,
    ...(result.outcome === 'created'
      ? {
          inquiryId: result.inquiryId,
          contactNew: result.newContact,
          placement: placementOf(map, split.answers, split.checkboxes, [
            ...intake.unmapped,
            ...(result.unmapped ?? []),
          ]),
        }
      : {}),
  });
  if (result.outcome !== 'erased')
    await recordUnmapped(tx, {
      source: formSource,
      formId: source.id,
      inboxId: entry.id,
      contactId: result.outcome === 'created' ? result.contactId : null,
      // a mapped value can come back unmapped too (an unknown option, an extra value): the same filter for every one
      unmapped:
        result.outcome === 'created'
          ? [...(await withoutRestrictedValues(tx, map, intake.unmapped)), ...(result.unmapped ?? [])].map(
              (u) => ({ ...u, values: u.values.filter(keepableUnmapped) }),
            )
          : intake.unmapped.map((u) => ({ ...u, values: [] })),
    });
  return undefined;
}
