// The operator console's view of businesses (M17-06, PADR-102 point 8): platform data and counts only. Never a customer, a
// message, a field value or a person's address: the answer types below list every field, and each is a code, a date, a
// number or the business's own name.
//
// How it reads across businesses without a role that skips row level security: the ids and states of all businesses come
// from the dispatcher role (the one role that may see every tenant's id and state, as listDecisionDue does); each business's
// facts are then read inside its OWN tenant transaction (`withTenant`), where row level security shows only that business:
// its tenant row, its plan row, two counts (staff seats as the cap check counts them, Locations), its last bundle and the
// decision-due rule of src/platform/billing. The list pages FIRST: without a filter that needs a business's own data, one
// page of ids comes from the dispatcher (state and a whole id narrowed in SQL) and only that page's businesses are opened.
// A filter on plan, country, decision-due or a name part has to look inside each business: it walks the ids newest first,
// a chunk at a time, and stops as soon as the page is full and one more match shows there is a next page (the total is
// then unknown: null); one request opens at most MAX_OPENED businesses, then answers `more`. A business that cannot be
// read never fails the list: it comes back as an "unreadable" row (id, state, mode) and the route logs its id and error
// code. A read function across businesses would need a change to the
// release gate (tools/checks/db-catalog.ts forbids SECURITY DEFINER functions): the owner's decision, not taken here.
import { decisionDueOf } from '../billing/index.ts';
import { effectiveBundles } from '../billing/read.ts';
import type { Database } from '../db/index.ts';
import { sql } from '../db/index.ts';
import { countStaffSeats } from '../identity/seats.ts';
import { isUuid } from '../ids.ts';
import { limitsIn } from '../limits/resolver.ts';
import { findPack, packCountries } from '../locale/index.ts';
import { businessIdPage, tenantStateOf } from '../tenancy/index.ts';

export const BUSINESS_STATES = ['provisioning', 'active', 'suspended', 'offboarding', 'deleted'] as const;
export type BusinessState = (typeof BUSINESS_STATES)[number];

/** One row of the list: the business's own facts and counts. */
export interface BusinessRow {
  readable: true;
  id: string;
  name: string;
  countryCode: string;
  state: BusinessState;
  mode: 'normal' | 'maintenance';
  /** a customer's business, or a test business with made-up data (`create-sandbox`) */
  kind: 'standard' | 'sandbox';
  planCode: string;
  staffSeatsUsed: number;
  locationsUsed: number;
  /** the day the last counting bundle ends (yyyy-mm-dd); null when none was recorded */
  bundleEndsOn: string | null;
  decisionDue: boolean;
  createdAt: string;
}

/** The business page: the row's facts plus limits, dates and the bundle. */
export interface BusinessFacts extends BusinessRow {
  staffSeatLimit: number;
  locationLimit: number;
  stateChangedAt: string;
  suspendedAt: string | null;
  decisionDueOn: string | null;
  maintenanceSince: string | null;
  bundle: {
    startsOn: string;
    endsOn: string;
    termMonths: number;
    paymentState: 'recorded_paid' | 'recorded_unpaid';
  } | null;
  /** why it is decision-due: the bundle end with no renewal and/or the suspension's decision day */
  decisionDueReasons: ('bundle_ended' | 'suspension_due')[];
}

/** One recent ops action on the business (codes and ids only). */
export interface BusinessAction {
  at: string;
  action: string;
  result: 'attempted' | 'done' | 'refused' | 'failed' | 'preview';
  resultCode: string | null;
  operatorId: string;
  operatorRole: 'owner' | 'support' | 'billing';
  reasonCode: string | null;
  ticket: string | null;
}

export interface BusinessFilter {
  state?: BusinessState | undefined;
  plan?: string | undefined;
  country?: string | undefined;
  decisionDue?: boolean | undefined;
  /** part of the business name (any case), or the whole business id */
  q?: string | undefined;
  page?: number | undefined;
  pageSize?: number | undefined;
}

/** A business whose facts could not be read just now: what the dispatcher knows of it, never a failed list. */
export interface UnreadableRow {
  readable: false;
  id: string;
  state: BusinessState;
  mode: 'normal' | 'maintenance';
}

export interface BusinessPage {
  items: (BusinessRow | UnreadableRow)[];
  /** null when a filter that looks inside each business stopped early (the page is full and there is more) */
  total: number | null;
  /** there is a next page */
  more: boolean;
  page: number;
  pageSize: number;
  /** for the route's log only, never sent: the ids that could not be read and their error codes */
  unreadable: { id: string; code: string }[];
}

export const DEFAULT_PAGE_SIZE = 25;
export const MAX_PAGE_SIZE = 100;
/** businesses read at the same time (each is one short transaction on the application pool) */
const PARALLEL = 4;

const iso = (d: Date | string | null): string | null => (d === null ? null : new Date(d).toISOString());
const day = (d: Date | string | null): string | null =>
  d === null ? null : typeof d === 'string' ? d.slice(0, 10) : d.toISOString().slice(0, 10);

/** One business's facts, inside its own tenant transaction (row level security: this business only). */
async function readFacts(db: Database, businessId: string, now: Date): Promise<BusinessFacts | null> {
  return db.withTenant(businessId, async (tx) => {
    const t = (
      await sql<{
        name: string;
        country_code: string;
        state: BusinessState;
        mode: 'normal' | 'maintenance';
        kind: 'standard' | 'sandbox';
        created_at: Date;
        state_changed_at: Date;
        suspended_at: Date | null;
        decision_due_on: string | null;
        maintenance_since: Date | null;
        plan_code: string | null;
        locations: string;
      }>`
        select t.name, t.country_code, t.state, t.mode, t.kind, t.created_at, t.state_changed_at, t.suspended_at,
               t.decision_due_on::text as decision_due_on, t.maintenance_since,
               (select plan_code from platform.tenant_plan) as plan_code,
               (select count(*) from platform.location)::text as locations
          from platform.tenant t
         where t.id = ${businessId}`.execute(tx.db)
    ).rows[0];
    if (!t) return null;
    const limits = await limitsIn(tx);
    const bundles = await effectiveBundles(tx);
    const last = bundles[0] ?? null;
    const due = await decisionDueOf(tx, businessId, now);
    const reasons: BusinessFacts['decisionDueReasons'] = [];
    if (due.bundle) reasons.push('bundle_ended');
    if (due.suspension) reasons.push('suspension_due');
    return {
      readable: true,
      id: businessId,
      name: t.name,
      countryCode: t.country_code,
      state: t.state,
      mode: t.mode,
      kind: t.kind,
      planCode: t.plan_code ?? 'plan1',
      staffSeatsUsed: await countStaffSeats(tx, now),
      locationsUsed: Number(t.locations),
      bundleEndsOn: last?.ends_on ?? null,
      decisionDue: reasons.length > 0,
      createdAt: new Date(t.created_at).toISOString(),
      staffSeatLimit: limits.staff,
      locationLimit: limits.locations,
      stateChangedAt: new Date(t.state_changed_at).toISOString(),
      suspendedAt: iso(t.suspended_at),
      decisionDueOn: day(t.decision_due_on),
      maintenanceSince: iso(t.maintenance_since),
      bundle: last
        ? {
            startsOn: last.starts_on,
            endsOn: last.ends_on,
            termMonths: last.term_months,
            paymentState: last.payment_state,
          }
        : null,
      decisionDueReasons: reasons,
    };
  });
}

const toRow = (f: BusinessFacts): BusinessRow => ({
  readable: true,
  id: f.id,
  name: f.name,
  countryCode: f.countryCode,
  state: f.state,
  mode: f.mode,
  kind: f.kind,
  planCode: f.planCode,
  staffSeatsUsed: f.staffSeatsUsed,
  locationsUsed: f.locationsUsed,
  bundleEndsOn: f.bundleEndsOn,
  decisionDue: f.decisionDue,
  createdAt: f.createdAt,
});

/** Runs `fn` over `items`, at most `n` at a time, keeping the order. */
async function mapLimited<T, R>(items: readonly T[], n: number, fn: (item: T) => Promise<R>): Promise<R[]> {
  const out: R[] = new Array(items.length);
  let next = 0;
  const worker = async () => {
    while (next < items.length) {
      const i = next++;
      out[i] = await fn(items[i] as T);
    }
  };
  await Promise.all(Array.from({ length: Math.min(n, items.length) }, worker));
  return out;
}

type Read = { facts: BusinessFacts | null } | { error: string };

/** One business read, its failure caught (an error code only: never a message that could carry data). */
async function tryRead(db: Database, id: string, now: Date): Promise<Read> {
  try {
    return { facts: await readFacts(db, id, now) };
  } catch (e) {
    const code = (e as { code?: unknown }).code;
    return { error: typeof code === 'string' && /^[A-Za-z0-9_]{1,40}$/.test(code) ? code : 'read_failed' };
  }
}

/** Businesses read per chunk while a filter looks inside each one. */
const SCAN_CHUNK = 20;
/** The most businesses one list request opens; past it the answer says there is more (`more`, total unknown). */
export const MAX_OPENED = 500;

/** The list of businesses, filtered, searched and paged on the server; the newest id first. */
export async function listBusinesses(db: Database, now: Date, filter: BusinessFilter): Promise<BusinessPage> {
  const page = Math.max(1, Math.trunc(filter.page ?? 1));
  const pageSize = Math.min(MAX_PAGE_SIZE, Math.max(1, Math.trunc(filter.pageSize ?? DEFAULT_PAGE_SIZE)));
  const q = filter.q?.trim() ?? '';
  const id = q && isUuid(q.toLowerCase()) ? q.toLowerCase() : undefined;
  const needle = q && !id ? q.toLocaleLowerCase() : '';
  const unreadable: BusinessPage['unreadable'] = [];
  const insideOnly = filter.plan || filter.country || filter.decisionDue !== undefined || needle;

  if (!insideOnly) {
    // page first: only this page's businesses are opened
    const { rows, total } = await businessIdPage(db, {
      state: filter.state,
      id,
      offset: (page - 1) * pageSize,
      limit: pageSize,
    });
    const reads = await mapLimited(rows, PARALLEL, (r) => tryRead(db, r.id, now));
    const items: BusinessPage['items'] = [];
    reads.forEach((read, i) => {
      const r = rows[i] as (typeof rows)[number];
      if ('error' in read) {
        unreadable.push({ id: r.id, code: read.error });
        items.push({ readable: false, id: r.id, state: r.state as BusinessState, mode: r.mode as 'normal' });
      } else if (read.facts) items.push(toRow(read.facts));
    });
    return { items, total, more: page * pageSize < total, page, pageSize, unreadable };
  }

  // a filter that needs each business's own data: walk newest first, stop once the page is full and one more matches
  const matches = (f: BusinessFacts) =>
    (!filter.plan || f.planCode === filter.plan) &&
    (!filter.country || f.countryCode === filter.country) &&
    (filter.decisionDue === undefined || f.decisionDue === filter.decisionDue) &&
    (!needle || f.name.toLocaleLowerCase().includes(needle));
  const want = page * pageSize + 1;
  const found: BusinessRow[] = [];
  let capped = false;
  for (let offset = 0; found.length < want; offset += SCAN_CHUNK) {
    if (offset >= MAX_OPENED) {
      capped = true;
      break;
    }
    const { rows } = await businessIdPage(db, { state: filter.state, id, offset, limit: SCAN_CHUNK });
    const reads = await mapLimited(rows, PARALLEL, (r) => tryRead(db, r.id, now));
    reads.forEach((read, i) => {
      if ('error' in read) unreadable.push({ id: (rows[i] as (typeof rows)[number]).id, code: read.error });
      else if (read.facts && matches(read.facts) && found.length < want) found.push(toRow(read.facts));
    });
    if (rows.length < SCAN_CHUNK) break;
  }
  const more = found.length === want || capped;
  return {
    items: found.slice((page - 1) * pageSize, page * pageSize),
    total: more ? null : found.length,
    more,
    page,
    pageSize,
    unreadable,
  };
}

/** One business's page facts, or null for an id that is not a business (or not a uuid: the same answer). */
export async function businessFacts(
  db: Database,
  businessId: string,
  now: Date,
): Promise<BusinessFacts | null> {
  if (!isUuid(businessId)) return null;
  if ((await tenantStateOf(db, businessId)) === null) return null;
  return readFacts(db, businessId, now);
}

/** The newest ops actions on one business, from our activity log (codes and ids only). */
export async function recentBusinessActions(
  db: Database,
  businessId: string,
  limit = 20,
): Promise<BusinessAction[]> {
  const rows = await db.withPlatform(({ db: tx }) =>
    tx
      .selectFrom('platform.operator_action')
      .select([
        'at',
        'action',
        'result',
        'result_code',
        'operator_id',
        'operator_role',
        'reason_code',
        'ticket',
      ])
      .where('business_id', '=', businessId)
      .orderBy('at', 'desc')
      .orderBy('id', 'desc')
      .limit(limit)
      .execute(),
  );
  return rows.map((r) => ({
    at: new Date(r.at).toISOString(),
    action: r.action,
    result: r.result,
    resultCode: r.result_code,
    operatorId: r.operator_id,
    operatorRole: r.operator_role,
    reasonCode: r.reason_code,
    ticket: r.ticket,
  }));
}

/** What the filters and the "New business" form offer: countries with a pack (and its defaults) and the plan codes. */
export async function businessOptions(db: Database): Promise<{
  countries: { code: string; timeZone: string; currency: string }[];
  plans: string[];
  startingPlan: string;
}> {
  const plans = await db.withPlatform(({ db: tx }) =>
    tx.selectFrom('platform.plan').select('code').orderBy('code').execute(),
  );
  return {
    countries: packCountries().flatMap((code) => {
      const pack = findPack(code);
      return pack ? [{ code, timeZone: pack.defaults.timeZone, currency: pack.defaults.currency }] : [];
    }),
    plans: plans.map((p) => p.code),
    startingPlan: 'plan1',
  };
}
