// Notices to businesses (M17-22, PADR-102): our team writes a notice in the operator console; the CRM shows it as a banner to
// the businesses it is for; each staff member can dismiss it for themselves; optionally the admins of those businesses get
// it by e-mail, once per business.
//
// Who a notice is for is decided in ONE place for each reader, never from the request:
//  * the CRM read (`currentNotices`) runs in the session's own tenant transaction and matches each notice against THAT
//    tenant's own row (its country) and its own plan row, both under row level security, in one SQL statement; the
//    dismissals it reads are this tenant's (row level security) and this identity's (from the session);
//  * the console's audience count and the e-mail claim read each business's country and plan inside the business's own
//    tenant transaction too (no role that skips row level security; ids and states come from the dispatcher role).
// Notices are platform rows (platform.ops_notice, no tenant): plain text our team typed, a time window from the platform
// clock, and an audience of plan codes, country codes or business ids. No personal data anywhere: dismissals keep an
// identity id, mail claims a time. Ops writes go through the one activity-log helper (runPlatformAction).
import { audit } from '../audit/index.ts';
import type { Clock } from '../clock/index.ts';
import { type Database, type PlatformTx, sql, type TenantTx } from '../db/index.ts';
import { type IdentityKeys, staffSignInEmailsIn } from '../identity/index.ts';
import { isUuid, uuidv7 } from '../ids.ts';
import { packCountries } from '../locale/index.ts';
import type { Mailer } from '../mail/index.ts';
import { type OpsActor, runPlatformAction } from '../ops/activity.ts';
import { platformPermissions, tenantWideHolders } from '../policy/index.ts';
import { existingTenantIds, runnableTenantIds } from '../tenancy/index.ts';
import { enqueue, type WorkKind, type WorkRegistry } from '../work/index.ts';

export const NOTICE_MAIL_KIND = 'platform.notice_mail';
export const NOTICE_AUDIENCES = ['all', 'plan', 'country', 'businesses'] as const;
export type NoticeAudience = (typeof NOTICE_AUDIENCES)[number];
export type NoticeState = 'scheduled' | 'live' | 'ended';

export const TITLE_MAX = 120;
export const TEXT_MAX = 2000;
/** the most notices the console lists, newest first */
const LIST_MAX = 200;
/** the most notices one business shows at a time */
const SHOWN_MAX = 20;
/** businesses read at the same time for an audience count (each is one short transaction) */
const PARALLEL = 4;
const DAY_MS = 86_400_000;
/** who gets the e-mail: every holder of the admin permission, as the lifecycle notices (src/platform/tenancy/lifecycle.ts) */
const ADMIN_PERMISSION = 'roles.manage';

export interface AudienceInput {
  audience: NoticeAudience;
  planCodes?: readonly string[] | undefined;
  countryCodes?: readonly string[] | undefined;
  businessIds?: readonly string[] | undefined;
}

export interface NoticeInput extends AudienceInput {
  title: string;
  text: string;
  startsAt: Date;
  endsAt: Date;
  emailAdmins: boolean;
}

/** A notice as the console sees it. */
export interface OpsNotice {
  id: string;
  title: string;
  text: string;
  startsAt: string;
  endsAt: string;
  audience: NoticeAudience;
  planCodes: string[];
  countryCodes: string[];
  businessIds: string[];
  emailAdmins: boolean;
  state: NoticeState;
  createdAt: string;
  updatedAt: string;
  endedAt: string | null;
}

/** A notice as a business's staff see it: the words and the window, nothing about who else gets it. */
export interface ShownNotice {
  id: string;
  title: string;
  text: string;
  startsAt: string;
  endsAt: string;
}

/** A refused notice change: 422 with field codes, or 409 with one code (an ended notice). */
export class NoticeRefused extends Error {
  readonly kind: 'invalid' | 'conflict';
  readonly errors: { field: string; code: string }[];
  constructor(kind: 'invalid' | 'conflict', errors: { field: string; code: string }[]) {
    super(`notice refused: ${errors.map((e) => `${e.field}:${e.code}`).join(',')}`);
    this.kind = kind;
    this.errors = errors;
  }
  /** for the activity log: a refusal, with its first code */
  get refusalCode(): string {
    return this.kind === 'conflict' ? (this.errors[0]?.code ?? 'conflict') : 'validation_failed';
  }
}

// ---- checks ------------------------------------------------------------------------------------------------------------

/** an HTML tag, comment or doctype: the text is plain text only, shown and mailed as typed, never as markup */
const HTML = /<\s*\/?\s*[a-z!?][^>]*>/i;
// biome-ignore lint/suspicious/noControlCharactersInRegex: the point is to refuse control characters
const CONTROL_TITLE = /[\u0000-\u001f\u007f]/;
// biome-ignore lint/suspicious/noControlCharactersInRegex: new lines are allowed in the text, nothing else
const CONTROL_TEXT = /[\u0000-\u0009\u000b-\u001f\u007f]/;
const PLAN = /^[a-z0-9_]{1,32}$/;
const COUNTRY = /^[A-Z]{2}$/;

/** The text as stored: Windows and old Mac line ends become one new line; ends trimmed. */
export const normaliseText = (s: string): string => s.replace(/\r\n?/g, '\n').trim();

function checkWords(
  field: 'title' | 'text',
  value: string,
  max: number,
  errors: { field: string; code: string }[],
): void {
  if (value.length === 0) errors.push({ field, code: 'required' });
  else if (value.length > max) errors.push({ field, code: 'too_long' });
  else if ((field === 'title' ? CONTROL_TITLE : CONTROL_TEXT).test(value))
    errors.push({ field, code: 'control_characters' });
  else if (HTML.test(value)) errors.push({ field, code: 'html_not_allowed' });
}

const unique = <T>(xs: readonly T[] | undefined): T[] => [...new Set(xs ?? [])];

/** The lists of an audience, only the one it names, de-duplicated (what is stored). */
export function audienceLists(a: AudienceInput): {
  planCodes: string[];
  countryCodes: string[];
  businessIds: string[];
} {
  return {
    planCodes: a.audience === 'plan' ? unique(a.planCodes) : [],
    countryCodes: a.audience === 'country' ? unique(a.countryCodes).map((c) => c.toUpperCase()) : [],
    businessIds: a.audience === 'businesses' ? unique(a.businessIds).map((b) => b.toLowerCase()) : [],
  };
}

/** What the audience's codes and ids are checked against: the plan catalogue, the locale packs, the businesses that exist. */
export interface AudienceCatalogue {
  plans: ReadonlySet<string>;
  countries: ReadonlySet<string>;
  businesses: ReadonlySet<string>;
}

export async function audienceCatalogue(db: Database): Promise<AudienceCatalogue> {
  const plans = await db.withPlatform(async (tx) =>
    (await sql<{ code: string }>`select code from platform.plan`.execute(tx.db)).rows.map((r) => r.code),
  );
  return {
    plans: new Set(plans),
    countries: new Set(packCountries()),
    businesses: new Set(await existingTenantIds(db)),
  };
}

function checkAudience(
  a: AudienceInput,
  known: AudienceCatalogue,
  errors: { field: string; code: string }[],
): void {
  if (!(NOTICE_AUDIENCES as readonly string[]).includes(a.audience)) {
    errors.push({ field: 'audience', code: 'enum' });
    return;
  }
  const lists = audienceLists(a);
  const need = (field: string, list: string[], max: number, ok: (v: string) => boolean) => {
    if (list.length === 0) errors.push({ field, code: 'required' });
    else if (list.length > max) errors.push({ field, code: 'too_many' });
    else if (!list.every(ok)) errors.push({ field, code: 'unknown' });
  };
  if (a.audience === 'plan')
    need('planCodes', lists.planCodes, 50, (p) => PLAN.test(p) && known.plans.has(p));
  if (a.audience === 'country')
    need('countryCodes', lists.countryCodes, 250, (c) => COUNTRY.test(c) && known.countries.has(c));
  if (a.audience === 'businesses')
    need('businessIds', lists.businessIds, 500, (b) => isUuid(b) && known.businesses.has(b));
}

/**
 * Every problem of a notice, by field (empty: it may be saved). Plain text only (no HTML, no control characters), the end
 * after the start and still ahead (a notice that is over when it is saved would never show), and an audience whose codes
 * and ids exist.
 */
export function checkNotice(
  input: NoticeInput,
  known: AudienceCatalogue,
  now: Date,
): { field: string; code: string }[] {
  const errors: { field: string; code: string }[] = [];
  checkWords('title', input.title, TITLE_MAX, errors);
  checkWords('text', input.text, TEXT_MAX, errors);
  if (Number.isNaN(input.startsAt.getTime())) errors.push({ field: 'startsAt', code: 'format' });
  if (Number.isNaN(input.endsAt.getTime())) errors.push({ field: 'endsAt', code: 'format' });
  else if (input.endsAt.getTime() <= input.startsAt.getTime())
    errors.push({ field: 'endsAt', code: 'before_start' });
  else if (input.endsAt.getTime() <= now.getTime()) errors.push({ field: 'endsAt', code: 'in_past' });
  checkAudience(input, known, errors);
  return errors;
}

// ---- the console --------------------------------------------------------------------------------------------------------

interface NoticeRow {
  id: string;
  title: string;
  body: string;
  starts_at: Date;
  ends_at: Date;
  audience: NoticeAudience;
  plan_codes: string[];
  country_codes: string[];
  business_ids: string[];
  email_admins: boolean;
  created_at: Date;
  updated_at: Date;
  ended_at: Date | null;
}

export function stateOf(n: { startsAt: Date; endsAt: Date; endedAt: Date | null }, now: Date): NoticeState {
  if (n.endedAt !== null || n.endsAt.getTime() <= now.getTime()) return 'ended';
  return n.startsAt.getTime() > now.getTime() ? 'scheduled' : 'live';
}

const toOps = (r: NoticeRow, now: Date): OpsNotice => ({
  id: r.id,
  title: r.title,
  text: r.body,
  startsAt: new Date(r.starts_at).toISOString(),
  endsAt: new Date(r.ends_at).toISOString(),
  audience: r.audience,
  planCodes: r.plan_codes,
  countryCodes: r.country_codes,
  businessIds: r.business_ids,
  emailAdmins: r.email_admins,
  state: stateOf(
    {
      startsAt: new Date(r.starts_at),
      endsAt: new Date(r.ends_at),
      endedAt: r.ended_at ? new Date(r.ended_at) : null,
    },
    now,
  ),
  createdAt: new Date(r.created_at).toISOString(),
  updatedAt: new Date(r.updated_at).toISOString(),
  endedAt: r.ended_at ? new Date(r.ended_at).toISOString() : null,
});

const COLUMNS = sql`id, title, body, starts_at, ends_at, audience, plan_codes, country_codes, business_ids, email_admins,
                    created_at, updated_at, ended_at`;

/** The console's list: the newest notices first (at most 200), each with its state from the platform clock. */
export async function listNotices(db: Database, now: Date): Promise<OpsNotice[]> {
  return db.withPlatform(async (tx) =>
    (
      await sql<NoticeRow>`select ${COLUMNS} from platform.ops_notice
                            order by created_at desc, id desc limit ${LIST_MAX}`.execute(tx.db)
    ).rows.map((r) => toOps(r, now)),
  );
}

export async function getNotice(db: Database, id: string, now: Date): Promise<OpsNotice | null> {
  if (!isUuid(id)) return null;
  return db.withPlatform(async (tx) => {
    const r = (
      await sql<NoticeRow>`select ${COLUMNS} from platform.ops_notice where id = ${id}`.execute(tx.db)
    ).rows[0];
    return r ? toOps(r, now) : null;
  });
}

async function lockedNotice(tx: PlatformTx, id: string): Promise<NoticeRow | undefined> {
  return (
    await sql<NoticeRow>`select ${COLUMNS} from platform.ops_notice where id = ${id} for update`.execute(
      tx.db,
    )
  ).rows[0];
}

export interface NoticeWriteDeps {
  db: Database;
  clock: Clock;
  actor: OpsActor;
  reasonCode: string | null;
}

/** Makes a notice (checked first; refused: 422 with field codes). One activity row `notice.create` in the same transaction. */
export async function createNotice(deps: NoticeWriteDeps, input: NoticeInput): Promise<OpsNotice> {
  const now = deps.clock.now();
  const clean = { ...input, title: input.title.trim(), text: normaliseText(input.text) };
  const errors = checkNotice(clean, await audienceCatalogue(deps.db), now);
  const meta = { action: 'notice.create', reasonCode: deps.reasonCode };
  return runPlatformAction(deps.db, deps.clock, deps.actor, meta, async (tx) => {
    if (errors.length > 0) throw new NoticeRefused('invalid', errors);
    const lists = audienceLists(clean);
    const r = (
      await sql<NoticeRow>`
        insert into platform.ops_notice
          (id, title, body, starts_at, ends_at, audience, plan_codes, country_codes, business_ids, email_admins,
           created_at, created_by, updated_at, updated_by)
        values (${uuidv7()}, ${clean.title}, ${clean.text}, ${clean.startsAt}, ${clean.endsAt}, ${clean.audience},
                ${lists.planCodes}::text[], ${lists.countryCodes}::text[], ${lists.businessIds}::uuid[], ${clean.emailAdmins},
                ${now}, ${deps.actor.operatorId}, ${now}, ${deps.actor.operatorId})
        returning ${COLUMNS}`.execute(tx.db)
    ).rows[0] as NoticeRow;
    return toOps(r, now);
  });
}

/**
 * Changes a notice that has not ended (409 `notice_ended` once it has; 404 for an unknown id: null). Everything may change;
 * an e-mail already queued for a business is not sent again.
 */
export async function editNotice(
  deps: NoticeWriteDeps,
  id: string,
  input: NoticeInput,
): Promise<OpsNotice | null> {
  if (!isUuid(id)) return null;
  const now = deps.clock.now();
  const clean = { ...input, title: input.title.trim(), text: normaliseText(input.text) };
  const errors = checkNotice(clean, await audienceCatalogue(deps.db), now);
  const meta = { action: 'notice.edit', reasonCode: deps.reasonCode };
  return runPlatformAction(deps.db, deps.clock, deps.actor, meta, async (tx) => {
    const row = await lockedNotice(tx, id);
    if (!row) throw new NoticeRefused('conflict', [{ field: 'request', code: 'not_found' }]);
    if (toOps(row, now).state === 'ended')
      throw new NoticeRefused('conflict', [{ field: 'request', code: 'notice_ended' }]);
    if (errors.length > 0) throw new NoticeRefused('invalid', errors);
    const lists = audienceLists(clean);
    const r = (
      await sql<NoticeRow>`
        update platform.ops_notice
           set title = ${clean.title}, body = ${clean.text}, starts_at = ${clean.startsAt}, ends_at = ${clean.endsAt},
               audience = ${clean.audience}, plan_codes = ${lists.planCodes}::text[],
               country_codes = ${lists.countryCodes}::text[], business_ids = ${lists.businessIds}::uuid[],
               email_admins = ${clean.emailAdmins}, updated_at = ${now}, updated_by = ${deps.actor.operatorId}
         where id = ${id}
        returning ${COLUMNS}`.execute(tx.db)
    ).rows[0] as NoticeRow;
    return toOps(r, now);
  }).catch((e) => {
    if (e instanceof NoticeRefused && e.errors[0]?.code === 'not_found') return null;
    throw e;
  });
}

/** Ends a notice now (a scheduled one never shows). 409 `notice_ended` when it already ended; null for an unknown id. */
export async function endNotice(deps: NoticeWriteDeps, id: string): Promise<OpsNotice | null> {
  if (!isUuid(id)) return null;
  const now = deps.clock.now();
  const meta = { action: 'notice.end', reasonCode: deps.reasonCode };
  return runPlatformAction(deps.db, deps.clock, deps.actor, meta, async (tx) => {
    const row = await lockedNotice(tx, id);
    if (!row) throw new NoticeRefused('conflict', [{ field: 'request', code: 'not_found' }]);
    if (toOps(row, now).state === 'ended')
      throw new NoticeRefused('conflict', [{ field: 'request', code: 'notice_ended' }]);
    const r = (
      await sql<NoticeRow>`
        update platform.ops_notice set ended_at = ${now}, ended_by = ${deps.actor.operatorId},
               updated_at = ${now}, updated_by = ${deps.actor.operatorId}
         where id = ${id}
        returning ${COLUMNS}`.execute(tx.db)
    ).rows[0] as NoticeRow;
    return toOps(r, now);
  }).catch((e) => {
    if (e instanceof NoticeRefused && e.errors[0]?.code === 'not_found') return null;
    throw e;
  });
}

/** One business's own facts an audience is matched on, read inside its own tenant transaction (row level security). */
async function factsIn(tx: TenantTx): Promise<{ countryCode: string; planCode: string } | null> {
  const r = (
    await sql<{ country_code: string; plan_code: string | null }>`
      select t.country_code, (select plan_code from platform.tenant_plan) as plan_code
        from platform.tenant t where t.id = ${tx.tenantId}::uuid`.execute(tx.db)
  ).rows[0];
  return r ? { countryCode: r.country_code, planCode: r.plan_code ?? 'plan1' } : null;
}

const matches = (
  a: { audience: NoticeAudience; planCodes: string[]; countryCodes: string[]; businessIds: string[] },
  businessId: string,
  facts: { countryCode: string; planCode: string },
): boolean =>
  a.audience === 'all' ||
  (a.audience === 'plan' && a.planCodes.includes(facts.planCode)) ||
  (a.audience === 'country' && a.countryCodes.includes(facts.countryCode)) ||
  (a.audience === 'businesses' && a.businessIds.includes(businessId));

/**
 * How many businesses an audience reaches now: the businesses that run (active or suspended), and for plans and countries
 * each one's own plan and country, read inside its own tenant transaction. A business that cannot be read is counted apart
 * (never fails the count). Nothing is written.
 */
export async function audienceCount(
  db: Database,
  a: AudienceInput,
): Promise<{ businesses: number; unreadable: number }> {
  const lists = { audience: a.audience, ...audienceLists(a) };
  const ids = await runnableTenantIds(db);
  if (a.audience === 'all') return { businesses: ids.length, unreadable: 0 };
  if (a.audience === 'businesses') {
    const chosen = new Set(lists.businessIds);
    return { businesses: ids.filter((id) => chosen.has(id)).length, unreadable: 0 };
  }
  let businesses = 0;
  let unreadable = 0;
  for (let i = 0; i < ids.length; i += PARALLEL) {
    await Promise.all(
      ids.slice(i, i + PARALLEL).map(async (id) => {
        try {
          const facts = await db.withTenant(id, factsIn);
          if (facts && matches(lists, id, facts)) businesses++;
        } catch {
          unreadable++;
        }
      }),
    );
  }
  return { businesses, unreadable };
}

/**
 * The names of a notice's chosen businesses, for the console's edit form: each read inside that business's own tenant
 * transaction (row level security), four at a time. A business that is gone or cannot be read is left out (the form then
 * shows its id only). Names of businesses only; nothing about their customers.
 */
export async function businessNames(
  db: Database,
  ids: readonly string[],
): Promise<{ id: string; name: string }[]> {
  const out: { id: string; name: string }[] = [];
  const wanted = ids.filter(isUuid);
  for (let i = 0; i < wanted.length; i += PARALLEL) {
    await Promise.all(
      wanted.slice(i, i + PARALLEL).map(async (id) => {
        try {
          const r = await db.withTenant(
            id,
            async (tx) =>
              (
                await sql<{ name: string }>`select name from platform.tenant where id = ${id}::uuid`.execute(
                  tx.db,
                )
              ).rows[0],
          );
          if (r) out.push({ id, name: r.name });
        } catch {
          // left out: the form shows the id
        }
      }),
    );
  }
  const order = new Map(wanted.map((id, at) => [id, at]));
  return out.sort((a, b) => (order.get(a.id) ?? 0) - (order.get(b.id) ?? 0));
}

// ---- the CRM ------------------------------------------------------------------------------------------------------------

/**
 * The notices that match THIS tenant (the transaction's, from the session) and run now, minus the ones this identity
 * dismissed here. The match is one statement over the tenant's own row and plan row (row level security): nothing in the
 * request names a tenant, a plan or a country.
 */
function currentQuery(tx: TenantTx, now: Date, identityId: string, noticeId?: string) {
  return sql<{ id: string; title: string; body: string; starts_at: Date; ends_at: Date }>`
    select n.id, n.title, n.body, n.starts_at, n.ends_at
      from platform.ops_notice n
      cross join (select t.id, t.country_code,
                         coalesce((select p.plan_code from platform.tenant_plan p), 'plan1') as plan_code
                    from platform.tenant t where t.id = ${tx.tenantId}::uuid) me
     where n.ended_at is null and n.starts_at <= ${now} and n.ends_at > ${now}
       and (n.audience = 'all'
            or (n.audience = 'plan' and me.plan_code = any (n.plan_codes))
            or (n.audience = 'country' and me.country_code = any (n.country_codes))
            or (n.audience = 'businesses' and me.id = any (n.business_ids)))
       and not exists (select 1 from platform.ops_notice_dismissal d
                        where d.notice_id = n.id and d.identity_id = ${identityId}::uuid)
       ${noticeId ? sql`and n.id = ${noticeId}::uuid` : sql``}
     order by n.starts_at desc, n.id desc
     limit ${SHOWN_MAX}`;
}

export async function currentNotices(tx: TenantTx, identityId: string, now: Date): Promise<ShownNotice[]> {
  return (await currentQuery(tx, now, identityId).execute(tx.db)).rows.map((r) => ({
    id: r.id,
    title: r.title,
    text: r.body,
    startsAt: new Date(r.starts_at).toISOString(),
    endsAt: new Date(r.ends_at).toISOString(),
  }));
}

/**
 * This identity dismisses one notice in this business. Only a notice it is shown now can be dismissed: any other id (an
 * unknown one, another business's, a scheduled or ended one) answers false, which the route answers like an unknown
 * record. A second dismissal by the same person changes nothing (true). Another person's dismissal is never touched.
 */
export async function dismissNotice(
  tx: TenantTx,
  identityId: string,
  noticeId: string,
  now: Date,
): Promise<boolean> {
  if (!isUuid(noticeId)) return false;
  const already = (
    await sql`select 1 from platform.ops_notice_dismissal where notice_id = ${noticeId}::uuid and identity_id = ${identityId}::uuid`.execute(
      tx.db,
    )
  ).rows[0];
  if (already) return true;
  const shown = (await currentQuery(tx, now, identityId, noticeId).execute(tx.db)).rows[0];
  if (!shown) return false;
  await sql`insert into platform.ops_notice_dismissal (notice_id, identity_id, dismissed_at)
            values (${noticeId}::uuid, ${identityId}::uuid, ${now})
            on conflict do nothing`.execute(tx.db);
  return true;
}

// ---- the e-mail to admins -------------------------------------------------------------------------------------------------

/**
 * In one business's own transaction: for each running notice that asks for an e-mail and matches this business, claim it
 * (platform.ops_notice_mail, once per business per notice) and queue one mail item in the same transaction. A second run
 * finds the claim and queues nothing. Returns how many were queued.
 */
export async function armNoticeMails(
  tx: TenantTx,
  registry: WorkRegistry,
  clock: Clock,
  correlationId: string,
): Promise<number> {
  const now = clock.now();
  const due = (
    await sql<{ id: string }>`
      select n.id
        from platform.ops_notice n
        cross join (select t.id, t.country_code,
                           coalesce((select p.plan_code from platform.tenant_plan p), 'plan1') as plan_code
                      from platform.tenant t where t.id = ${tx.tenantId}::uuid) me
       where n.email_admins and n.ended_at is null and n.starts_at <= ${now} and n.ends_at > ${now}
         and (n.audience = 'all'
              or (n.audience = 'plan' and me.plan_code = any (n.plan_codes))
              or (n.audience = 'country' and me.country_code = any (n.country_codes))
              or (n.audience = 'businesses' and me.id = any (n.business_ids)))
         and not exists (select 1 from platform.ops_notice_mail m where m.notice_id = n.id)`.execute(tx.db)
  ).rows;
  let queued = 0;
  for (const n of due) {
    const claimed = (
      await sql`insert into platform.ops_notice_mail (notice_id, enqueued_at) values (${n.id}::uuid, ${now})
                on conflict do nothing returning notice_id`.execute(tx.db)
    ).rows[0];
    if (!claimed) continue;
    await enqueue(tx, registry, clock, {
      kind: NOTICE_MAIL_KIND,
      correlationId,
      refType: 'ops_notice',
      refId: n.id,
      dedupeKey: `notice:${n.id}`,
    });
    queued++;
  }
  return queued;
}

/**
 * Arms the e-mail of running notices in every business that runs, each in its own transaction (the worker's hourly sweep,
 * and the console right after a notice is saved). One business that fails never stops the others: it is reported to
 * `onError` (an id and the error) and tried again at the next sweep.
 */
export async function armNoticeMailsEverywhere(
  db: Database,
  registry: WorkRegistry,
  clock: Clock,
  onError: (businessId: string, e: unknown) => void,
): Promise<number> {
  let queued = 0;
  for (const id of await runnableTenantIds(db)) {
    try {
      queued += await db.withTenant(id, (tx) => armNoticeMails(tx, registry, clock, uuidv7()));
    } catch (e) {
      onError(id, e);
    }
  }
  return queued;
}

export interface NoticeMailDeps {
  clock: Clock;
  /** absent where it only queues (the API); an item that ran there would end dead `mail_not_configured` */
  mailer?: Mailer | undefined;
  keys?: IdentityKeys | undefined;
  /** the staff web app's origin (the mail links to it) */
  appOrigin?: string | undefined;
}

/**
 * The mail item: sends the notice to every admin of the business (addresses read at send time, never stored in the item).
 * When the notice ended or no longer matches this business, nothing is sent. A failed send is retried (an admin already
 * mailed may get it again: at least once, like every admin notice).
 */
export function noticeMailKind(deps: NoticeMailDeps): WorkKind {
  const catalogue = platformPermissions();
  return {
    name: NOTICE_MAIL_KIND,
    pool: 'd', // a mail server that hangs never takes a place from a customer's message (pool a)
    priority: 3,
    orderingKey: 'none',
    // a notice mailed days late says less than the banner the admins have seen meanwhile
    expiry: { kind: 'after', ms: 2 * DAY_MS },
    pause: { maintenance: 'hold', suspended: 'run' },
    retry: { maxAttempts: 5, baseDelayMs: 60_000, maxDelayMs: 3_600_000 },
    leaseMs: 180_000,
    timeoutMs: 120_000,
    deadLetterOwner: 'platform_operations',
    handler: async (ctx) => {
      const { mailer, keys } = deps;
      if (!mailer || !keys) return { status: 'dead', errorCode: 'mail_not_configured' };
      const d = await ctx.details();
      const noticeId = d.refId;
      if (!noticeId || !isUuid(noticeId)) return { status: 'dead', errorCode: 'bad_work_item' };
      const now = deps.clock.now();
      const prepared = await ctx.inTenant(async (tx) => {
        const n = (
          await sql<NoticeRow>`
            select ${COLUMNS} from platform.ops_notice where id = ${noticeId}::uuid`.execute(tx.db)
        ).rows[0];
        const facts = await factsIn(tx);
        const live =
          n &&
          facts &&
          n.ended_at === null &&
          // running now: a notice moved to start later after its mail was queued is skipped (a change is not sent again)
          new Date(n.starts_at).getTime() <= now.getTime() &&
          new Date(n.ends_at).getTime() > now.getTime() &&
          matches(
            {
              audience: n.audience,
              planCodes: n.plan_codes,
              countryCodes: n.country_codes,
              businessIds: n.business_ids,
            },
            tx.tenantId,
            facts,
          );
        if (!n || !live) return { skip: true as const, to: [] as string[], title: '', text: '' };
        const addresses = await staffSignInEmailsIn(
          tx,
          keys,
          await tenantWideHolders(tx, deps.clock, catalogue, ADMIN_PERMISSION),
        );
        return {
          skip: false as const,
          to: [...addresses.values()].filter((a): a is string => a !== null),
          title: n.title,
          text: n.body,
        };
      });
      // after the read transaction: a slow mail server never holds a database transaction
      const link = `${new URL(deps.appOrigin ?? 'https://app.example.invalid').origin}/`;
      if (!prepared.skip)
        for (const to of prepared.to) {
          ctx.signal.throwIfAborted();
          await mailer.sendAdminNotice({
            to,
            kind: 'platform_notice',
            facts: { title: prepared.title, text: prepared.text, link },
          });
        }
      return ctx.inTenant(async (tx) => {
        await audit(tx, {
          actorType: 'system',
          actorId: null,
          action: prepared.skip ? 'platform.notice_mail_skipped' : 'platform.notice_mailed',
          entityType: 'ops_notice',
          entityId: noticeId,
          correlationId: d.correlationId,
          data: { recipients: prepared.to.length },
        });
        await ctx.completeIn(tx);
        return { status: 'done' as const };
      });
    },
  };
}

/** Registers the mail item kind (the API only queues; the worker sends: it passes the mailer, keys and origin). */
export function registerNoticeMail(registry: WorkRegistry, deps: NoticeMailDeps): void {
  registry.register(noticeMailKind(deps));
}
