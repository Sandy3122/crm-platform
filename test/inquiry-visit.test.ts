// M16-02 (PADR-018, 029, 052, 101): the visit of a lead is stored with it. Written from the task's criteria and the approved
// plan (docs/build/TASKS-M16.md, M16-02) before the code exists. Real PostgreSQL 18; the real create command, erasure, merge
// and HTTP routes. What it proves: a visit keeps both touches and its click ids exactly; a lead without a visit is created as
// before; whatever breaks a limit is dropped and counted and never stops the lead; erasure leaves no trace (also the result
// seed); a merge keeps the visit with the lead; another business sees and deletes nothing; the application role can only EMPTY
// a click id; and no planted click id, visitor id or page reaches an API answer, a log line, the change feed, the audit log
// or an event. The 90-day deletion is in test/click-id-purge.test.ts. Synthetic data only.
//
// Assumptions the builder may need to know (all named in the report): a touch row stays when one of its fields is dropped;
// a touch without `at` takes the platform clock; each dropped item counts one, however many times `onDropped` is called.
import { randomBytes } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { companyErasureHook, registerCompanyPermissions } from '../src/modules/company/index.ts';
import {
  type ContactCtx,
  confirmMerge,
  contactErasureKind,
  createContact,
  eraseContact,
  proposeMerge,
  registerContactPermissions,
  registerContactRoutes,
} from '../src/modules/contact/index.ts';
import {
  createInquiry,
  getInquiry,
  hasLeadOfMetaLead,
  type InquiryCtx,
  inquiryErasureHook,
  inquiryMergeMover,
  registerInquiryPermissions,
  registerInquiryRoutes,
} from '../src/modules/inquiry/index.ts';
import { OTHER_CLICK_IDS, parseVisit, STANDARD_URL_VALUES } from '../src/modules/inquiry/visit.ts';
import { TestClock } from '../src/platform/clock/index.ts';
import { sql, type TenantTx } from '../src/platform/db/index.ts';
import { EventBus } from '../src/platform/events/index.ts';
import { feedSequencerKind } from '../src/platform/feed/index.ts';
import { idempotencyExpireKind } from '../src/platform/http/idempotency.ts';
import { uuidv7 } from '../src/platform/ids.ts';
import { Grants, platformPermissions } from '../src/platform/policy/index.ts';
import { fingerprintKeys } from '../src/platform/retention/index.ts';
import { WorkerPool, WorkRegistry } from '../src/platform/work/index.ts';
import { scanText } from '../tools/checks/privacy-scan.ts';
import type { SyntheticSet } from '../tools/checks/synthetic-pii.ts';
import { type ApiHarness, makeSession, startApi, withSession } from './support/api.ts';
import { createTestDb, makeTenant, type TestDb } from './support/db.ts';

type T = Awaited<ReturnType<typeof makeTenant>>;
let t: TestDb;
let api: ApiHarness;
let A: T;
let B: T;
let cookieA: string;
const logLines: string[] = [];
const clock = new TestClock('2026-12-10T08:00:00Z');
const registry = new WorkRegistry();
registry.register(feedSequencerKind(clock, () => registry));
const bus = new EventBus(registry, clock);
const keys = fingerprintKeys(randomBytes(32));
const staff = uuidv7();
const ALL = new Grants(
  ['locations.view', 'contacts.view', 'retention_hold.view', 'retention.manage', 'inquiries.view'].map(
    (permission) => ({ permission, scope: { type: 'tenant' as const } }),
  ),
);
const permissions = registerInquiryPermissions(
  registerCompanyPermissions(registerContactPermissions(platformPermissions())),
);

const ctx = (tx: TenantTx): InquiryCtx =>
  ({
    tx,
    clock,
    registry,
    bus,
    actor: { actorType: 'membership', actorId: staff, correlationId: uuidv7() },
    origin: 'user',
  }) as ContactCtx as InquiryCtx;
const run = <R>(tenant: T, fn: (c: InquiryCtx) => Promise<R>) =>
  t.db.withTenant(tenant.tenantId, (tx) => fn(ctx(tx)));
const q = <R = Record<string, unknown>>(tenant: T, query: ReturnType<typeof sql>) =>
  t.db.withTenant(tenant.tenantId, async (tx) => (await query.execute(tx.db)).rows as R[]);
const loc = (tenant: T) => tenant.locationIds[0] as string;
const get = (tenant: T, id: string) => t.db.withTenant(tenant.tenantId, (tx) => getInquiry(tx, id));
const pgCode = async (p: Promise<unknown>) => {
  try {
    await p;
    return 'ok';
  } catch (e) {
    return (e as { code?: string }).code ?? String(e);
  }
};

/** a person and a lead; `extra` is what createInquiry takes, including the new `visit` */
async function lead(tenant: T, name: string, extra: Record<string, unknown> = {}) {
  const p = await run(tenant, (c) => createContact(c as ContactCtx, { name, locationId: loc(tenant) }));
  const i = await run(tenant, (c) =>
    createInquiry(c, { contactId: p.id, locationId: loc(tenant), ...extra }),
  );
  return { p, i };
}
const touches = (tenant: T, id: string) =>
  q<{
    kind: string;
    visitor_id: string | null;
    page: string | null;
    referrer: string | null;
    touched_at: Date;
    captured_at: Date;
  }>(
    tenant,
    sql`select kind, visitor_id, page, referrer, touched_at, captured_at from inquiry.touch
        where inquiry_id = ${id} order by kind`,
  );
const valuesOf = async (tenant: T, id: string, kind: 'first' | 'latest') =>
  Object.fromEntries(
    (
      await q<{ name: string; value: string }>(
        tenant,
        sql`select name, value from inquiry.touch_value where inquiry_id = ${id} and kind = ${kind} order by name`,
      )
    ).map((r) => [r.name, r.value]),
  );
const CLICKS = ['gclid', 'gbraid', 'wbraid', 'fbclid', 'fbc', 'fbp'] as const;
const identifier = async (tenant: T, id: string) =>
  (
    await q<Record<string, string | Date | null>>(
      tenant,
      sql`select ctwa_clid, meta_lead_id, gclid, gbraid, wbraid, fbclid, fbc, fbp, clicked_at, result_seed
          from inquiry.first_touch_identifier where inquiry_id = ${id}`,
    )
  )[0];
const createdEvents = async (tenant: T, id: string) =>
  (
    await q<{ n: number }>(
      tenant,
      sql`select count(*)::int as n from platform.business_event where entity_id = ${id} and type = 'inquiry.created'`,
    )
  )[0]?.n;
const countOf = async (tenant: T, table: string, where = sql`true`) =>
  (await q<{ n: number }>(tenant, sql`select count(*)::int as n from ${sql.table(table)} where ${where}`))[0]
    ?.n as number;
/** counts what `onDropped` is told, however it is split over calls */
const drops = () => {
  const told: number[] = [];
  return { onDropped: (n: number) => told.push(n), total: () => told.reduce((a, n) => a + n, 0) };
};
const SEED = /^[0-9a-f]{64}$/;
/** the names a business keeps: every name of these values, lower-cased */
const keepAll = (values: Record<string, string>) => new Set(Object.keys(values).map((k) => k.toLowerCase()));

/** Every row of every table in the database, as text, that contains one of the needles (case-insensitive). */
async function scan(needles: string[]): Promise<Record<string, number>> {
  const c = await t.raw('postgres');
  const tables = (
    await c.query<{ name: string }>(
      `select format('%I.%I', n.nspname, c.relname) as name
         from pg_class c join pg_namespace n on n.oid = c.relnamespace
        where c.relkind in ('r', 'p') and n.nspname not in ('pg_catalog', 'information_schema', 'pg_toast')
        order by 1`,
    )
  ).rows;
  const hits: Record<string, number> = {};
  for (const { name } of tables) {
    const r = await c.query<{ n: string }>(
      `select count(*)::text as n from ${name} x where ${needles.map((_, i) => `strpos(lower(x::text), $${i + 1}) > 0`).join(' or ')}`,
      needles.map((n) => n.toLowerCase()),
    );
    if (Number(r.rows[0]?.n) > 0) hits[name] = Number(r.rows[0]?.n);
  }
  return hits;
}
const drainD = async () => {
  for (let i = 0; i < 50; i++)
    if (
      (
        await new WorkerPool(t.db, registry, clock, {
          pool: 'd',
          workerId: 'visit',
          concurrency: 2,
        }).runOnce()
      ).length === 0
    )
      return;
};

beforeAll(async () => {
  t = await createTestDb({ appPoolSize: 8 });
  registry.register(contactErasureKind(t.db));
  registry.register(idempotencyExpireKind(clock, () => registry));
  api = await startApi(t.db, clock, {
    registry,
    permissions,
    logSink: (l) => logLines.push(l),
    configure: (server) => {
      registerContactRoutes(server.app, server.pipeline, { clock, registry, permissions });
      registerInquiryRoutes(server.app, server.pipeline, { clock, registry, permissions, bus } as never);
    },
  });
  A = await makeTenant(t.db, 'Visit A', 'AE');
  B = await makeTenant(t.db, 'Visit B', 'IN');
  cookieA = await makeSession(t.db, A.tenantId, A.adminMembershipId as string, api.clock.now(), [
    'locations.view',
    'contacts.view',
    'contacts.manage',
    'inquiries.view',
    'inquiries.manage',
  ]);
});
afterAll(async () => {
  await api?.stop();
  await t?.dispose();
});

const VISITOR = 'v_8f2c1ad0e7';
const FIRST_AT = new Date('2026-12-01T09:30:00.250Z');
const LATEST_AT = new Date('2026-12-09T18:00:00.000Z');
const CLICK = {
  gclid: 'Cj0KCQ+iAZq/09==_Aa-Zz.%2B',
  gbraid: '0AAAAAplanted-GB_01',
  wbraid: 'CjkKCQ%3D%3Dmixed_Case',
  fbclid: 'IwAR0aBcD_eF-gH1',
  fbc: 'fb.1.1765000000123.IwAR0aBcD_eF-gH1',
  fbp: 'fb.1.1765000000456.1234567890',
};
const CLICKED_AT = new Date('2026-12-08T10:15:30.123Z');

describe('a lead keeps its visit', () => {
  it('stores both touches with their page, referrer, values and time, and the click ids exactly as they came', async () => {
    const { i } = await lead(A, 'Visit Keeper Ostrel', {
      sourceCategory: 'website',
      visit: {
        visitorId: VISITOR,
        first: {
          at: FIRST_AT,
          page: 'https://shop.example.com/summer/offer?utm_source=google&x=1#top',
          referrer: 'https://www.google.example.com/search?q=teeth',
          values: { UTM_Source: 'Google', utm_campaign: 'Summer Sale', utm_term: 'Dental Check-up' },
        },
        latest: {
          at: LATEST_AT,
          page: 'https://shop.example.com/book',
          referrer: 'https://shop.example.com/summer/offer',
          values: { utm_source: 'newsletter' },
        },
        clickIds: CLICK,
        clickedAt: CLICKED_AT,
      },
    });
    const rows = await touches(A, i.id);
    expect(rows.map((r) => r.kind)).toEqual(['first', 'latest']);
    expect(rows[0]).toMatchObject({
      visitor_id: VISITOR,
      page: 'https://shop.example.com/summer/offer',
      referrer: 'https://www.google.example.com/search',
    });
    expect(rows[1]).toMatchObject({
      visitor_id: VISITOR,
      page: 'https://shop.example.com/book',
      referrer: 'https://shop.example.com/summer/offer',
    });
    expect(rows.map((r) => r.touched_at.getTime())).toEqual([FIRST_AT.getTime(), LATEST_AT.getTime()]);
    for (const r of rows) expect(r.captured_at.getTime()).toBe(clock.now().getTime());
    // names are lower-cased, values kept as they came
    expect(await valuesOf(A, i.id, 'first')).toEqual({
      utm_source: 'Google',
      utm_campaign: 'Summer Sale',
      utm_term: 'Dental Check-up',
    });
    expect(await valuesOf(A, i.id, 'latest')).toEqual({ utm_source: 'newsletter' });
    // click ids: byte for byte, case kept, no decoding, no trimming; the click time to the millisecond
    const id = await identifier(A, i.id);
    for (const k of CLICKS) expect(id?.[k], k).toBe(CLICK[k]);
    expect(new Date(id?.clicked_at as Date).getTime()).toBe(CLICKED_AT.getTime());
    expect(await createdEvents(A, i.id)).toBe(1);
    expect(await get(A, i.id)).toMatchObject({ id: i.id });
  });

  it('a touch without a time takes the platform clock', async () => {
    const { i } = await lead(A, 'Visit No Time Ferrowin', {
      visit: {
        visitorId: VISITOR,
        first: { page: 'https://shop.example.com/a' },
        latest: { values: { utm_source: 'x' } },
      },
    });
    for (const r of await touches(A, i.id))
      expect(r.touched_at.getTime(), r.kind).toBe(clock.now().getTime());
  });

  it('a lead without a visit is created as before: the same answer, one event, no touch rows, and only a random seed on the identifier row', async () => {
    const { i } = await lead(A, 'Visit None Quillane', {
      sourceCategory: 'website',
      campaignId: 'cmp_plain_1',
    });
    const withVisit = await lead(A, 'Visit Some Quillane', {
      visit: { visitorId: VISITOR, first: { page: 'https://shop.example.com/x' } },
    });
    expect(i).toEqual(await get(A, i.id));
    expect(await createdEvents(A, i.id)).toBe(1);
    // the answer has the same shape with or without a visit, and shows nothing of it
    expect(Object.keys(withVisit.i).sort()).toEqual(Object.keys(i).sort());
    expect(Object.keys(i).join(' ')).not.toMatch(/seed|gclid|clicked|visitor|touchRows/i);
    expect(await touches(A, i.id)).toEqual([]);
    expect(await countOf(A, 'inquiry.touch_value', sql`inquiry_id = ${i.id}`)).toBe(0);
    const id = await identifier(A, i.id);
    expect(id?.result_seed).toMatch(SEED);
    for (const [k, v] of Object.entries(id ?? {})) if (k !== 'result_seed') expect(v, k).toBeNull();
    // the seed is random per lead and does not change
    const other = await identifier(A, withVisit.i.id);
    expect(other?.result_seed).toMatch(SEED);
    expect(other?.result_seed).not.toBe(id?.result_seed);
    // a lead with only a seed is no Meta lead: the Meta lead id is still what recognises one
    const recognised = (id: string) => t.db.withTenant(A.tenantId, (x) => hasLeadOfMetaLead(x, id));
    expect(await recognised('lead-that-never-came')).toBe(false);
    const meta = await lead(A, 'Visit Meta Recognised', { identifiers: { metaLeadId: 'lead77700321' } });
    expect(await recognised('lead77700321')).toBe(true);
    expect((await identifier(A, meta.i.id))?.result_seed).toMatch(SEED);
  });
});

describe('what breaks a limit is dropped and counted, and never stops the lead', () => {
  const long = (n: number, ch = 'a') => ch.repeat(n);
  const hostPath = (len: number) =>
    `https://shop.example.com/${long(len - 'https://shop.example.com/'.length)}`;
  const many = Object.fromEntries(Array.from({ length: 52 }, (_, n) => [`field_${n}`, `v${n}`]));
  // name 64 characters is the longest; value 500 the longest; 50 values the most
  const valueCases: {
    label: string;
    values: Record<string, string>;
    kept: Record<string, string>;
    dropped: number;
  }[] = [
    {
      label: 'a name that starts with a digit',
      values: { '1abc': 'x', ok_name: 'y' },
      kept: { ok_name: 'y' },
      dropped: 1,
    },
    {
      label: 'a name with a dash or a space',
      values: { 'utm-source': 'x', 'utm source': 'x', fine: 'y' },
      kept: { fine: 'y' },
      dropped: 2,
    },
    { label: 'an empty name', values: { '': 'x', fine: 'y' }, kept: { fine: 'y' }, dropped: 1 },
    {
      label: 'a name of 65 characters (64 stays)',
      values: { [long(65)]: 'x', [long(64)]: 'y' },
      kept: { [long(64)]: 'y' },
      dropped: 1,
    },
    {
      label: 'an upper-case name is lower-cased',
      values: { UTM_Medium: 'Email' },
      kept: { utm_medium: 'Email' },
      dropped: 0,
    },
    {
      label: 'an empty value',
      values: { utm_term: '', utm_source: 's' },
      kept: { utm_source: 's' },
      dropped: 1,
    },
    {
      label: 'a value of 501 characters (500 stays)',
      values: { big_ok: long(500), big_no: long(501) },
      kept: { big_ok: long(500) },
      dropped: 1,
    },
    {
      label: 'a control character in a value (bell, NUL, new line, tab)',
      values: { c_bell: 'a\u0007b', c_nul: 'a\u0000b', c_nl: 'a\nb', c_tab: 'a\tb', c_ok: 'plain text ü' },
      kept: { c_ok: 'plain text ü' },
      dropped: 4,
    },
    {
      label: 'a click id sent as a value',
      values: { gclid: 'x', fbclid: 'y', fbp: 'z', utm_source: 'google' },
      kept: { utm_source: 'google' },
      dropped: 3,
    },
    {
      label: 'a click id name in capitals sent as a value',
      values: { GBRAID: 'x', utm_source: 'google' },
      kept: { utm_source: 'google' },
      dropped: 1,
    },
  ];
  it('values: a name or value that breaks a limit is dropped and counted, the rest stays (each rule at its edge)', async () => {
    for (const { label, values, kept, dropped } of valueCases) {
      const d = drops();
      const { i } = await lead(A, 'Visit Limit Values', {
        visit: {
          visitorId: VISITOR,
          first: { at: FIRST_AT, page: 'https://shop.example.com/ok', values },
          // the business keeps every name of the case (the click-id names too: they are never kept)
          keep: keepAll(values),
          onDropped: d.onDropped,
        },
      });
      expect(await valuesOf(A, i.id, 'first'), label).toEqual(kept);
      expect(d.total(), label).toBe(dropped);
      expect(await createdEvents(A, i.id), label).toBe(1);
    }
  });

  it('values: at most 50 per touch (the 51st and 52nd are dropped and counted)', async () => {
    const d = drops();
    const { i } = await lead(A, 'Visit Limit Fifty', {
      visit: {
        visitorId: VISITOR,
        first: { at: FIRST_AT, values: many },
        keep: keepAll(many),
        onDropped: d.onDropped,
      },
    });
    expect(Object.keys(await valuesOf(A, i.id, 'first'))).toHaveLength(50);
    expect(d.total()).toBe(2);
    expect(await createdEvents(A, i.id)).toBe(1);
  });

  const addressCases: {
    label: string;
    page?: string;
    referrer?: string;
    page_is: string | null;
    referrer_is: string | null;
    dropped: number;
  }[] = [
    {
      label: 'a page that is not http or https',
      page: 'javascript:alert(1)',
      page_is: null,
      referrer_is: 'https://ref.example.com/r',
      dropped: 1,
    },
    {
      label: 'an ftp page',
      page: 'ftp://files.example.com/a',
      page_is: null,
      referrer_is: 'https://ref.example.com/r',
      dropped: 1,
    },
    {
      label: 'a page with a user name and password',
      page: 'https://user:secret@shop.example.com/a',
      page_is: null,
      referrer_is: 'https://ref.example.com/r',
      dropped: 1,
    },
    {
      label: 'a page of 501 characters',
      page: hostPath(501),
      page_is: null,
      referrer_is: 'https://ref.example.com/r',
      dropped: 1,
    },
    {
      label: 'a page of 500 characters is kept',
      page: hostPath(500),
      page_is: hostPath(500),
      referrer_is: 'https://ref.example.com/r',
      dropped: 0,
    },
    {
      label: 'a referrer that is not http or https',
      referrer: 'android-app://com.example.app',
      page_is: 'https://shop.example.com/p',
      referrer_is: null,
      dropped: 1,
    },
    {
      label: 'a referrer with a user name and password',
      referrer: 'https://u:p@ref.example.com/r',
      page_is: 'https://shop.example.com/p',
      referrer_is: null,
      dropped: 1,
    },
    {
      label: 'a referrer of 501 characters',
      referrer: hostPath(501),
      page_is: 'https://shop.example.com/p',
      referrer_is: null,
      dropped: 1,
    },
  ];
  it('addresses: a page or referrer that breaks a limit is dropped and counted, the rest of the touch stays', async () => {
    for (const { label, page, referrer, page_is, referrer_is, dropped } of addressCases) {
      const d = drops();
      const { i } = await lead(A, 'Visit Limit Address', {
        visit: {
          visitorId: VISITOR,
          first: {
            at: FIRST_AT,
            page: page ?? 'https://shop.example.com/p',
            referrer: referrer ?? 'https://ref.example.com/r',
            values: { utm_source: 'kept' },
          },
          onDropped: d.onDropped,
        },
      });
      const [first] = await touches(A, i.id);
      expect(first, label).toMatchObject({ page: page_is, referrer: referrer_is });
      expect(await valuesOf(A, i.id, 'first'), label).toEqual({ utm_source: 'kept' });
      expect(d.total(), label).toBe(dropped);
    }
  });

  it('click ids: 500 characters stay, 501 are dropped and counted, the others stay; nothing is changed', async () => {
    const d = drops();
    const { i } = await lead(A, 'Visit Limit Click', {
      visit: {
        visitorId: VISITOR,
        first: { at: FIRST_AT },
        clickIds: { gclid: long(500, 'G'), gbraid: long(501, 'B'), fbclid: CLICK.fbclid },
        onDropped: d.onDropped,
      },
    });
    const id = await identifier(A, i.id);
    expect([id?.gclid, id?.gbraid, id?.fbclid]).toEqual([long(500, 'G'), null, CLICK.fbclid]);
    expect(d.total()).toBe(1);
  });

  it('a visit that is wrong in every part still gives the lead, the event, and a count', async () => {
    const d = drops();
    const { i } = await lead(A, 'Visit Everything Wrong', {
      visit: {
        visitorId: VISITOR,
        first: {
          page: 'javascript:void(0)',
          referrer: 'ftp://x.example.com',
          values: { '9': 'x', gclid: 'y', ok: '' },
        },
        latest: { page: 'https://u:p@shop.example.com/', values: many },
        keep: new Set([...Object.keys(many), '9', 'gclid', 'ok']),
        clickIds: { gclid: long(501) },
        onDropped: d.onDropped,
      },
    });
    expect(i.id).toBeDefined();
    expect(await createdEvents(A, i.id)).toBe(1);
    expect(d.total()).toBe(1 + 1 + 3 + 1 + 2 + 1);
    expect(await get(A, i.id)).toMatchObject({ id: i.id });
  });

  it('a page is stored without its query and fragment, also when the query holds an e-mail address', async () => {
    const { i } = await lead(A, 'Visit Query Leak', {
      visit: {
        visitorId: VISITOR,
        first: {
          at: FIRST_AT,
          page: 'https://shop.example.com/quietfern-landing?email=queryleak@clinic-test.invalid&token=querysecretzq1#sectionzq2',
          referrer: 'https://www.google.example.com/search?q=queryleak%40clinic-test.invalid',
        },
      },
    });
    const [first] = await touches(A, i.id);
    expect(first).toMatchObject({
      page: 'https://shop.example.com/quietfern-landing',
      referrer: 'https://www.google.example.com/search',
    });
    expect(await scan(['queryleak', 'querysecretzq1', 'sectionzq2'])).toEqual({});
    // the scan is trusted because it finds what is stored
    expect(Object.keys(await scan(['quietfern-landing']))).toContain('inquiry.touch');
  });
});

describe('dates, kept names and cleaned paths', () => {
  const MIN = 60_000;
  const now = () => clock.now().getTime();
  const clickedOf = async (id: string) => (await identifier(A, id))?.clicked_at as Date | null | undefined;

  it('a date that the database cannot hold or that makes no sense is dropped and counted; the touch and the lead stay', async () => {
    const bad: [string, Date][] = [
      ['before 2000-01-01', new Date('1999-12-31T23:59:59.999Z')],
      ['Invalid Date', new Date('not a date')],
      ['more than 5 minutes ahead', new Date(now() + 5 * MIN + 1)],
      ['year 275000 (beyond the database)', new Date(8_000_000_000_000_000)],
    ];
    for (const [label, date] of bad) {
      const d = drops();
      const { i } = await lead(A, 'Visit Bad Dates', {
        visit: {
          visitorId: VISITOR,
          first: { at: date, page: 'https://shop.example.com/dates' },
          latest: { at: date, values: { utm_source: 'dates' } },
          clickIds: { gclid: 'GclidBadDate1' },
          clickedAt: date,
          onDropped: d.onDropped,
        },
      });
      const rows = await touches(A, i.id);
      expect(
        rows.map((r) => [r.kind, r.touched_at.getTime()]),
        label,
      ).toEqual([
        ['first', now()],
        ['latest', now()],
      ]);
      expect(rows[0]?.page, label).toBe('https://shop.example.com/dates');
      expect(d.total(), label).toBe(3);
      expect((await identifier(A, i.id))?.gclid, label).toBe('GclidBadDate1'); // the click id itself stays
      // the click time is not the bad one: nothing, or the moment the lead was stored
      const c = await clickedOf(i.id);
      expect(c === null || c?.getTime() === now(), label).toBe(true);
      expect(await createdEvents(A, i.id), label).toBe(1);
    }
  });

  it('the edges of a date are kept: 2000-01-01 exactly, and 5 minutes ahead exactly', async () => {
    const d = drops();
    const { i } = await lead(A, 'Visit Date Edges', {
      visit: {
        visitorId: VISITOR,
        first: { at: new Date('2000-01-01T00:00:00.000Z') },
        latest: { at: new Date(now() + 5 * MIN) },
        clickIds: { gclid: 'GclidEdge1' },
        clickedAt: new Date(now() + 5 * MIN),
        onDropped: d.onDropped,
      },
    });
    expect((await touches(A, i.id)).map((r) => r.touched_at.getTime())).toEqual([
      new Date('2000-01-01T00:00:00.000Z').getTime(),
      now() + 5 * MIN,
    ]);
    expect((await clickedOf(i.id))?.getTime()).toBe(now() + 5 * MIN);
    expect(d.total()).toBe(0);
  });

  const STANDARD = [
    'utm_source',
    'utm_medium',
    'utm_campaign',
    'utm_term',
    'utm_content',
    'utm_id',
    'utm_source_platform',
    'utm_creative_format',
    'utm_marketing_tactic',
  ];
  it('without `keep` only the nine standard names are stored; any other name is dropped with its content and counted', async () => {
    const standard = Object.fromEntries(STANDARD.map((n) => [n, `std ${n}`]));
    const other = {
      email: 'leakmailzq1@clinic-test.invalid',
      phone: 'leakphonezq2',
      token: 'leaktkzq3',
      msclkid: 'leakmsclkidzq4',
    };
    const d = drops();
    const { i } = await lead(A, 'Visit Standard Names', {
      visit: {
        visitorId: VISITOR,
        first: { at: FIRST_AT, values: { ...standard, ...other } },
        latest: { at: LATEST_AT, values: { UTM_Source: 'Upper' } },
        onDropped: d.onDropped,
      },
    });
    expect(await valuesOf(A, i.id, 'first')).toEqual(standard);
    expect(await valuesOf(A, i.id, 'latest')).toEqual({ utm_source: 'Upper' });
    expect(d.total()).toBe(4);
    expect(await scan(['leakmailzq1', 'leakphonezq2', 'leaktkzq3', 'leakmsclkidzq4'])).toEqual({});
  });

  it('with `keep` exactly those names are stored (also the standard ones only if listed); the seven click-id names never, even when listed', async () => {
    const d = drops();
    const { i } = await lead(A, 'Visit Kept Names', {
      visit: {
        visitorId: VISITOR,
        first: {
          at: FIRST_AT,
          values: {
            plan_code: 'gold',
            Region: 'ae',
            utm_source: 'google',
            gclid: 'x',
            fbp: 'y',
            ctwa_clid: 'z',
          },
        },
        keep: new Set(['plan_code', 'region', 'gclid', 'fbp', 'ctwa_clid']),
        onDropped: d.onDropped,
      },
    });
    expect(await valuesOf(A, i.id, 'first')).toEqual({ plan_code: 'gold', region: 'ae' });
    expect(d.total()).toBe(4); // utm_source (not listed) and the three click-id names
    // an empty `keep` keeps nothing
    const none = await lead(A, 'Visit Kept Nothing', {
      visit: {
        visitorId: VISITOR,
        first: { at: FIRST_AT, values: { utm_source: 'google' } },
        keep: new Set<string>(),
      },
    });
    expect(await valuesOf(A, none.i.id, 'first')).toEqual({});
  });

  const PATHS: [string, string][] = [
    ['/en/dental-implants-dubai/2026/offer', '/en/dental-implants-dubai/2026/offer'],
    ['/', '/'],
    ['/shop/;jsessionid=zzzparam/offer;x=1', '/shop/offer'],
    ['/a;b=1', '/a'],
    ['/contact/asha.rao@clinic-test.invalid/thanks', '/contact/-/thanks'],
    ['/u/asha.rao%40clinic-test.invalid/x', '/u/-/x'],
    ['/order/1234567/view', '/order/-/view'],
    ['/order/123456/view', '/order/123456/view'],
    ['/call/ref971500000123end/x', '/call/-/x'],
    ['/t/Zq9Xk2LmN4pR7sT1vW3yB5dF8gH0jK6c/x', '/t/-/x'],
    // 16 or more characters with upper and lower case are a token, whatever the length; all lower case under 32 is a word
    ['/t/Zq9Xk2LmN4pR7sT1vW3yB5dF8gH0jK6/x', '/t/-/x'],
    ['/t/abcdefghijklmnopqrstuvwxyzabcde/x', '/t/abcdefghijklmnopqrstuvwxyzabcde/x'],
    [
      '/p/summer-sale-dental-implants-dubai-offer-2026/x',
      '/p/summer-sale-dental-implants-dubai-offer-2026/x',
    ],
  ];
  // made-up tokens are built from parts at run time, so the secret scan of the repository has nothing to report
  const part = (...p: string[]) => p.join('');
  const UUID = part('3f2a9c1e', '-7b4d-', '4e8a', '-9c3f-', 'b1d2e5a6c7f8');
  const JWT = [
    part('eyJ', 'hbGciOiJIUzI1NiJ9'),
    part('eyJ', 'zdWIiOiJ0ZXN0In0'),
    part('c2ln', 'bmF0dXJl'),
  ].join('.');
  const BASE64URL = part('Ab3_Xy9Qk2', 'Lm_Pq7Rs1Tu');
  const KEY = `${part('sk', '_', 'test', '_')}${part('AbCdEfGh', 'IjKlMnOp')}`;
  const BECOMES_DASH = [
    'jane@localhost',
    'jane.doe%40example.com%ZZ', // cannot be decoded
    'jane%2540example.com', // encoded twice
    '+971%2050%20123%204567', // as a browser writes "+971 50 123 4567"
    '+971-50-123-4567',
    '050-123-4567',
    '(050)%20123%204567',
    '971.50.123.4567',
    UUID, // no 7 digits in a row
    JWT,
    BASE64URL,
    KEY,
  ];
  const STAYS = [
    'dental-implants-dubai',
    '2026-12-24-launch',
    'dentalimplants2026',
    'ThankYouForContactingUs',
    'CosmeticDentistry',
    'best-clinic-in-dubai-marina',
    'offer',
    '2026',
  ];
  const MORE: [string, string][] = [
    ...BECOMES_DASH.map((x): [string, string] => [`/w/${x}/x`, '/w/-/x']),
    ...STAYS.map((x): [string, string] => [`/w/${x}/x`, `/w/${x}/x`]),
    ['/shop/offer%3Bfbclid=abc', '/shop/offer'], // an encoded `;` starts parameters too
    ['/a%3Bfbclid=x/b', '/a/b'],
  ];
  it('a page and a referrer lose `;parameters`, and a path part with an e-mail address, 7 digits in a row or an opaque token becomes `-`', async () => {
    for (const [path, want] of [...PATHS, ...MORE]) {
      const { i } = await lead(A, 'Visit Clean Path', {
        visit: {
          visitorId: VISITOR,
          first: {
            at: FIRST_AT,
            page: `https://shop.example.com${path}`,
            referrer: `https://www.google.example.com${path}`,
          },
        },
      });
      const [first] = await touches(A, i.id);
      expect(first?.page, path).toBe(`https://shop.example.com${want}`);
      expect(first?.referrer, path).toBe(`https://www.google.example.com${want}`);
    }
    // nothing of the removed parts is left anywhere
    expect(
      await scan([
        'asha.rao',
        'zzzparam',
        'ref971500000123end',
        'jane@',
        'jane.doe',
        'jane%',
        '971%2050',
        'fbclid=abc',
        JWT,
        BASE64URL,
        KEY,
      ]),
    ).toEqual({});
  });
});

describe('erasure and merge', () => {
  it('erasing the person removes every touch, value, click id and the seed (a scan of every table finds none) and keeps the first touch', async () => {
    const needles = [
      'GclidErasePlantZq11',
      'FbpErasePlantZq12',
      'FbcErasePlantZq13',
      'CtwaErasePlantZq14',
      'VisitorErasePlantZq15',
      'erasepagequillzq16',
      'eraserefquillzq17',
      'EraseValueQuillZq18',
    ];
    const { p, i } = await lead(A, 'Vexmoor Quillane Visit', {
      sourceCategory: 'meta_ads',
      campaignId: 'cmp_visit_erase_1',
      identifiers: { ctwaClid: needles[3] as string, metaLeadId: 'lead88800123' },
      visit: {
        visitorId: needles[4],
        first: {
          at: FIRST_AT,
          page: 'https://shop.example.com/erasepagequillzq16',
          referrer: 'https://ref.example.com/eraserefquillzq17',
          values: { utm_campaign: needles[7] as string },
        },
        latest: { at: LATEST_AT, values: { utm_source: needles[7] as string } },
        clickIds: { gclid: needles[0], fbp: needles[1], fbc: needles[2] },
        clickedAt: CLICKED_AT,
      },
    });
    const seed = (await identifier(A, i.id))?.result_seed as string;
    expect(seed).toMatch(SEED);
    const before = await scan([...needles, seed]);
    // the scan is trusted because it finds the values first
    expect(Object.keys(before)).toEqual(
      expect.arrayContaining(['inquiry.touch', 'inquiry.touch_value', 'inquiry.first_touch_identifier']),
    );
    await run(A, (c) =>
      eraseContact(c as ContactCtx, p.id, {
        keys,
        grants: ALL,
        hooks: [companyErasureHook, inquiryErasureHook],
      }),
    );
    await drainD();
    expect(await scan([...needles, seed])).toEqual({});
    expect(await countOf(A, 'inquiry.touch', sql`inquiry_id = ${i.id}`)).toBe(0);
    expect(await countOf(A, 'inquiry.touch_value', sql`inquiry_id = ${i.id}`)).toBe(0);
    expect(await identifier(A, i.id)).toBeUndefined();
    expect(await get(A, i.id)).toMatchObject({
      firstTouch: { sourceCategory: 'meta_ads', campaignId: 'cmp_visit_erase_1' },
    });
  });

  it('a merge keeps the visit, the click ids and the seed with the lead, which now belongs to the survivor', async () => {
    const dup = await lead(A, 'Visit Merge Dup Ossel', {
      identifiers: { metaLeadId: 'lead88800456' },
      visit: {
        visitorId: VISITOR,
        first: { at: FIRST_AT, page: 'https://shop.example.com/m', values: { utm_source: 'merge' } },
        latest: { at: LATEST_AT, values: { utm_source: 'merge2' } },
        clickIds: CLICK,
        clickedAt: CLICKED_AT,
      },
    });
    const keep = await lead(A, 'Visit Merge Keep Ossel');
    const snap = async () =>
      q<{ j: string }>(
        A,
        sql`select (select coalesce(json_agg(row_to_json(x) order by x.kind), '[]'::json) from inquiry.touch x where inquiry_id = ${dup.i.id})::text
              || (select coalesce(json_agg(row_to_json(v) order by v.kind, v.name), '[]'::json) from inquiry.touch_value v where inquiry_id = ${dup.i.id})::text
              || (select row_to_json(f)::text from inquiry.first_touch_identifier f where inquiry_id = ${dup.i.id}) as j`,
      );
    const before = await snap();
    expect(before[0]?.j).toContain(CLICK.gclid);
    const prop = await run(A, (c) =>
      proposeMerge(c as ContactCtx, { loserId: dup.p.id, survivorId: keep.p.id }),
    );
    await run(A, (c) => confirmMerge(c as ContactCtx, prop.id, { movers: [inquiryMergeMover] }));
    expect(await snap()).toEqual(before);
    expect(await get(A, dup.i.id)).toMatchObject({ contactId: keep.p.id });
  });
});

describe('another business', () => {
  it("sees none of A's visit rows in any of the three tables, deletes none, cannot write onto A's lead, and has its own", async () => {
    const visit = (tag: string) => ({
      visitorId: `v_iso_${tag}`,
      first: { at: FIRST_AT, page: `https://shop.example.com/${tag}`, values: { utm_source: tag } },
      latest: { at: LATEST_AT, values: { utm_source: tag } },
      clickIds: { gclid: `GclidIso${tag}` },
    });
    const a = await lead(A, 'Visit Iso A', { visit: visit('a') });
    const b = await lead(B, 'Visit Iso B', { visit: visit('b') });
    const bare = await lead(B, 'Visit Iso B Bare'); // a lead of B with no visit: where B may write its own touch
    for (const table of ['inquiry.touch', 'inquiry.touch_value', 'inquiry.first_touch_identifier']) {
      expect(await countOf(B, table), `B's own rows in ${table}`).toBeGreaterThan(0);
      expect(await countOf(B, table, sql`tenant_id <> ${B.tenantId}`), `A's rows seen by B in ${table}`).toBe(
        0,
      );
      expect(await countOf(B, table, sql`inquiry_id = ${a.i.id}`), table).toBe(0);
      expect(
        await countOf(A, table, sql`inquiry_id = ${a.i.id}`),
        `A's own rows in ${table}`,
      ).toBeGreaterThan(0);
    }
    expect(await get(B, a.i.id)).toBeUndefined();
    expect(await get(B, b.i.id)).toMatchObject({ id: b.i.id });
    const gone = await t.db.withTenant(B.tenantId, async (x) => [
      (await sql`delete from inquiry.touch where inquiry_id = ${a.i.id} returning 1`.execute(x.db)).rows
        .length,
      (await sql`delete from inquiry.touch_value where inquiry_id = ${a.i.id} returning 1`.execute(x.db)).rows
        .length,
      (
        await sql`delete from inquiry.first_touch_identifier where inquiry_id = ${a.i.id} returning 1`.execute(
          x.db,
        )
      ).rows.length,
    ]);
    expect(gone).toEqual([0, 0, 0]);
    const stamp = clock.now();
    const put = (tenant: T, id: string) =>
      pgCode(
        q(
          tenant,
          sql`insert into inquiry.touch (inquiry_id, kind, visitor_id, page, referrer, touched_at, captured_at)
              values (${id}, 'first', 'v_x', 'https://example.com/x', 'https://example.com/y', ${stamp}, ${stamp})`,
        ),
      );
    expect(await put(B, bare.i.id)).toBe('ok'); // the same statement is fine on B's own lead ...
    expect(await put(B, a.i.id)).not.toBe('ok'); // ... and refused on A's
    expect(await countOf(A, 'inquiry.touch', sql`inquiry_id = ${a.i.id}`)).toBe(2);
    // erasing B's person leaves A's visit alone
    await run(B, (c) =>
      eraseContact(c as ContactCtx, b.p.id, { keys, grants: ALL, hooks: [inquiryErasureHook] }),
    );
    await drainD();
    expect(await countOf(B, 'inquiry.touch', sql`inquiry_id = ${b.i.id}`)).toBe(0);
    expect(await countOf(A, 'inquiry.touch', sql`inquiry_id = ${a.i.id}`)).toBe(2);
    expect((await identifier(A, a.i.id))?.gclid).toBe('GclidIsoa');
  });
});

describe('what the application role may do with a click id', () => {
  const REFUSED = (c: string) => expect(['ok', '42703', '42P01']).not.toContain(c);
  const upd = (id: string, set: ReturnType<typeof sql>) =>
    pgCode(q(A, sql`update inquiry.first_touch_identifier set ${set} where inquiry_id = ${id}`));

  it('can empty a click id (one, or all seven with the click time), can fill an empty place together with its click time, and cannot change one, fill one without its time, or touch the Meta lead id or the seed', async () => {
    const full = await lead(A, 'Visit Rights Full', {
      identifiers: { ctwaClid: 'ARAkRightsCtwa01', metaLeadId: 'lead88800789' },
      visit: { visitorId: VISITOR, first: { at: FIRST_AT }, clickIds: CLICK, clickedAt: CLICKED_AT },
    });
    const seed = (await identifier(A, full.i.id))?.result_seed;
    expect((await identifier(A, full.i.id))?.gclid).toBe(CLICK.gclid); // planted, so the refusals below mean something
    // changing is refused, every click id
    for (const col of [...CLICKS, 'ctwa_clid']) {
      REFUSED(await upd(full.i.id, sql`${sql.ref(col)} = 'other'`));
      expect((await identifier(A, full.i.id))?.[col as 'gclid'], col).toBe(
        col === 'ctwa_clid' ? 'ARAkRightsCtwa01' : CLICK[col as (typeof CLICKS)[number]],
      );
    }
    REFUSED(await upd(full.i.id, sql`clicked_at = ${new Date('2026-01-01T00:00:00Z')}`));
    expect(new Date((await identifier(A, full.i.id))?.clicked_at as Date).getTime()).toBe(
      CLICKED_AT.getTime(),
    );
    // the Meta lead id and the seed are not the application's to write at all
    expect(await upd(full.i.id, sql`meta_lead_id = 'x'`)).toBe('42501');
    expect(await upd(full.i.id, sql`result_seed = ${'f'.repeat(64)}`)).toBe('42501');
    // emptying is allowed: one, then everything
    expect(await upd(full.i.id, sql`gclid = null`)).toBe('ok');
    expect(await identifier(A, full.i.id)).toMatchObject({
      gclid: null,
      gbraid: CLICK.gbraid,
      fbp: CLICK.fbp,
    });
    expect(
      await upd(
        full.i.id,
        sql`gbraid = null, wbraid = null, fbclid = null, fbc = null, fbp = null, ctwa_clid = null, clicked_at = null`,
      ),
    ).toBe('ok');
    expect(await identifier(A, full.i.id)).toMatchObject({
      gclid: null,
      gbraid: null,
      wbraid: null,
      fbclid: null,
      fbc: null,
      fbp: null,
      ctwa_clid: null,
      clicked_at: null,
      meta_lead_id: 'lead88800789',
      result_seed: seed,
    });
    // an emptied place is filled again only together with its click time (the 90 days count from it); without it: refused
    REFUSED(await upd(full.i.id, sql`gclid = 'back'`));
    expect((await identifier(A, full.i.id))?.gclid).toBeNull();
    const BACK_AT = new Date('2026-12-10T08:00:00.000Z');
    expect(await upd(full.i.id, sql`gclid = 'back', clicked_at = ${BACK_AT}`)).toBe('ok');
    expect(await identifier(A, full.i.id)).toMatchObject({ gclid: 'back' });
    expect(new Date((await identifier(A, full.i.id))?.clicked_at as Date).getTime()).toBe(BACK_AT.getTime());
    // what was filled is not changed afterwards, neither the id nor its time
    REFUSED(await upd(full.i.id, sql`gclid = 'again'`));
    REFUSED(await upd(full.i.id, sql`clicked_at = ${new Date('2026-12-11T08:00:00.000Z')}`));
    expect((await identifier(A, full.i.id))?.gclid).toBe('back');
    // a place that was never filled, without a time: refused
    const bare = await lead(A, 'Visit Rights Bare', { identifiers: { metaLeadId: 'lead88800790' } });
    REFUSED(await upd(bare.i.id, sql`fbclid = 'filled'`));
    expect((await identifier(A, bare.i.id))?.fbclid ?? null).toBeNull();
    // a time alone, with no id behind it: refused
    REFUSED(await upd(bare.i.id, sql`clicked_at = ${BACK_AT}`));
    expect(await upd(bare.i.id, sql`fbclid = 'filled', clicked_at = ${BACK_AT}`)).toBe('ok');
  });

  it('cannot change a touch or a value, and the database itself refuses a page with a query or a fragment and a kind that is neither first nor latest', async () => {
    const withVisit = await lead(A, 'Visit Rights Rows', {
      visit: {
        visitorId: VISITOR,
        first: { at: FIRST_AT, page: 'https://shop.example.com/r', values: { utm_source: 'rows' } },
      },
    });
    expect(
      await pgCode(
        q(
          A,
          sql`update inquiry.touch set page = 'https://example.com/z' where inquiry_id = ${withVisit.i.id}`,
        ),
      ),
    ).toBe('42501');
    expect(
      await pgCode(
        q(A, sql`update inquiry.touch_value set value = 'z' where inquiry_id = ${withVisit.i.id}`),
      ),
    ).toBe('42501');
    expect(await valuesOf(A, withVisit.i.id, 'first')).toEqual({ utm_source: 'rows' });
    const bare = await lead(A, 'Visit Rights Bare');
    const stamp = clock.now();
    const put = (kind: string, page: string) =>
      pgCode(
        q(
          A,
          sql`insert into inquiry.touch (inquiry_id, kind, visitor_id, page, referrer, touched_at, captured_at)
              values (${bare.i.id}, ${kind}, 'v_x', ${page}, 'https://example.com/y', ${stamp}, ${stamp})`,
        ),
      );
    expect(await put('first', 'https://example.com/a?b=1')).toMatch(/^(23514|P0001)$/);
    expect(await put('first', 'https://example.com/a#frag')).toMatch(/^(23514|P0001)$/);
    expect(await put('third', 'https://example.com/a')).toMatch(/^(23514|P0001)$/);
    expect(await put('first', 'https://example.com/a')).toBe('ok'); // the same row without the fault is fine
  });
});

describe('no click id, visitor id or page leaves the database', () => {
  const S = {
    gclid: 'GclidPlantedQuillZq91',
    gbraid: 'GbraidPlantedQuillZq92',
    wbraid: 'WbraidPlantedQuillZq93',
    fbclid: 'FbclidPlantedQuillZq94',
    fbc: 'FbcPlantedQuillZq95',
    fbp: 'FbpPlantedQuillZq96',
    ctwa: 'CtwaPlantedQuillZq97',
    visitor: 'VisitorPlantedQuillZq98',
    page: 'pageplantedquillzq99',
    referrer: 'refplantedquillzq10',
    value: 'ValuePlantedQuillZq11',
    mail: 'queryleak@clinic-test.invalid',
  };
  // the e-mail address is caught by the scan's own pattern; as a "name" it would also match the test issuer's domain
  const { mail: _mail, ...planted } = S;
  const deny: SyntheticSet = {
    names: Object.values(planted),
    phones: [],
    emails: [],
    messages: [],
    searches: [],
  };
  const rowsText = async (query: ReturnType<typeof sql>) =>
    (await q<{ j: string }>(A, query)).map((r) => r.j).join('\n');

  it('is in no API answer of the lead routes, no log line, no change-feed row, no audit row and no event payload (privacy scan with planted values)', async () => {
    const { p, i } = await lead(A, 'Visit Privacy Lead', {
      sourceCategory: 'website',
      campaignId: 'cmp_privacy_1',
      identifiers: { ctwaClid: S.ctwa, metaLeadId: 'lead99900111' },
      visit: {
        visitorId: S.visitor,
        first: {
          at: FIRST_AT,
          page: `https://shop.example.com/${S.page}?mail=${S.mail}`,
          referrer: `https://ref.example.com/${S.referrer}`,
          values: { utm_campaign: S.value },
        },
        latest: { at: LATEST_AT, values: { utm_source: S.value } },
        clickIds: {
          gclid: S.gclid,
          gbraid: S.gbraid,
          wbraid: S.wbraid,
          fbclid: S.fbclid,
          fbc: S.fbc,
          fbp: S.fbp,
        },
        clickedAt: CLICKED_AT,
      },
    });
    expect((await identifier(A, i.id))?.gclid).toBe(S.gclid); // planted
    const read = async (path: string) => (await fetch(`${api.base}${path}`, withSession(cookieA))).text();
    const stages = JSON.parse(await read('/v1/inquiry-stages')).data as { key: string; id: string }[];
    const won = stages.find((s) => s.key === 'won')?.id;
    const moved = await fetch(`${api.base}/v1/inquiries/${i.id}/stage`, {
      method: 'POST',
      ...withSession(cookieA, { 'content-type': 'application/json', 'idempotency-key': uuidv7() }),
      body: JSON.stringify({ stage_id: won }),
    });
    expect(moved.status).toBe(200);
    const answers = [
      await read(`/v1/inquiries/${i.id}`),
      await read('/v1/inquiries?limit=200'),
      await read(`/v1/contacts/${p.id}/inquiries`),
      await read(`/v1/inquiries/${i.id}/stage-history`),
      await read(`/v1/inquiries/${i.id}`),
    ];
    expect(answers[0]).toContain('cmp_privacy_1'); // the lead is there to be read
    await drainD();
    // the feed's own transaction number (xid) is left out: on a much-used database it has 7 digits and reads like a phone number
    const feed = await rowsText(sql`select (to_jsonb(c) - 'xid')::text as j from platform.change_entry c`);
    const audit = await rowsText(sql`select to_jsonb(a)::text as j from platform.audit_log a`);
    const events = await rowsText(sql`select to_jsonb(e)::text as j from platform.business_event e`);
    expect(feed.length).toBeGreaterThan(0);
    expect(audit).toContain(i.id);
    expect(events).toContain(i.id);
    expect(logLines.length).toBeGreaterThan(0);
    const channels: [string, string][] = [
      ['answers', answers.join('\n')],
      ['log', logLines.join('\n')],
      ['feed', feed],
      ['audit', audit],
      ['events', events],
    ];
    for (const [name, text] of channels) {
      for (const secret of Object.values(S)) expect(text, `${name} holds ${secret}`).not.toContain(secret);
      expect(scanText('app-log', text, deny), name).toEqual([]);
    }
    // the scan is trusted because it fails on a planted value
    expect(scanText('app-log', JSON.stringify({ gclid: S.gclid }), deny).length).toBeGreaterThan(0);
  });
});

// M16-03a: the click ids of eleven other platforms (msclkid, ttclid, ...). A name of that list that the business keeps goes to
// inquiry.touch_click_id with its click time; it is never a UTM-style value of a touch. The 90-day deletion is in
// test/click-id-purge.test.ts, the tables' rows security in test/proofs/a1-m16-tracking.test.ts.
describe('click ids of other platforms', () => {
  const OTHER = 'inquiry.touch_click_id';
  const withOthers = (...names: string[]) => new Set([...STANDARD_URL_VALUES, ...names]);
  const stored = (tenant: T, id: string) =>
    q<{ name: string; value: string; clicked_at: Date }>(
      tenant,
      sql`select name, value, clicked_at from inquiry.touch_click_id where inquiry_id = ${id} order by name`,
    );
  const MS = 'MsclkidPlantedQuillZq21';

  it('a kept msclkid is only in touch_click_id, with the click time; the UTM values stay in their touch; an unlisted one is dropped and counted', async () => {
    const d = drops();
    const { i } = await lead(A, 'Visit Other Click Ferrowin', {
      visit: {
        visitorId: VISITOR,
        first: {
          at: FIRST_AT,
          values: { utm_source: 'bing', msclkid: MS, ttclid: 'TtclidNotKeptZq22' },
        },
        keep: withOthers('msclkid'),
        clickedAt: CLICKED_AT,
        onDropped: d.onDropped,
      },
    });
    expect(await stored(A, i.id)).toEqual([{ name: 'msclkid', value: MS, clicked_at: CLICKED_AT }]);
    expect(await valuesOf(A, i.id, 'first')).toEqual({ utm_source: 'bing' });
    expect(d.total()).toBe(1); // ttclid: not on the business's list
    expect(await scan(['TtclidNotKeptZq22'])).toEqual({});
    expect(await createdEvents(A, i.id)).toBe(1);
  });

  it('without a click time it takes the platform clock; the latest touch beats the first for the same name; one row per name', async () => {
    const { i } = await lead(A, 'Visit Other Latest Ossel', {
      visit: {
        visitorId: VISITOR,
        first: { at: FIRST_AT, values: { msclkid: 'ms-first-zq23', epik: 'ep-first-zq24' } },
        latest: { at: LATEST_AT, values: { msclkid: 'ms-latest-zq25' } },
        keep: withOthers('msclkid', 'epik'),
      },
    });
    const rows = await stored(A, i.id);
    expect(rows.map((r) => [r.name, r.value])).toEqual([
      ['epik', 'ep-first-zq24'],
      ['msclkid', 'ms-latest-zq25'],
    ]);
    for (const r of rows) expect(r.clicked_at.getTime()).toBe(clock.now().getTime());
    expect(await valuesOf(A, i.id, 'first')).toEqual({});
    expect(await valuesOf(A, i.id, 'latest')).toEqual({});
  });

  it('a name of the list given as a click id is stored too when the business keeps it, and every one of the eleven works', async () => {
    const all = Object.fromEntries(OTHER_CLICK_IDS.map((n) => [n, `val-${n}`]));
    const half = OTHER_CLICK_IDS.slice(0, 5);
    const { i } = await lead(A, 'Visit Other Eleven', {
      visit: {
        visitorId: VISITOR,
        first: { at: FIRST_AT, values: Object.fromEntries(half.map((n) => [n, all[n]])) },
        clickIds: Object.fromEntries(OTHER_CLICK_IDS.slice(5).map((n) => [n, all[n]])),
        keep: withOthers(...OTHER_CLICK_IDS),
        clickedAt: CLICKED_AT,
      },
    });
    expect((await stored(A, i.id)).map((r) => [r.name, r.value])).toEqual(
      Object.entries(all).sort(([x], [y]) => (x < y ? -1 : 1)),
    );
    expect(await valuesOf(A, i.id, 'first')).toEqual({});
  });

  it('a value of 500 characters stays and 501 or a control character is dropped and counted; the lead is created', async () => {
    const d = drops();
    const { i } = await lead(A, 'Visit Other Limits', {
      visit: {
        visitorId: VISITOR,
        first: {
          at: FIRST_AT,
          values: {
            msclkid: 'm'.repeat(500),
            ttclid: 't'.repeat(501),
            twclid: 'tw\u0007x',
            dclid: 'ok-dclid',
          },
        },
        keep: withOthers('msclkid', 'ttclid', 'twclid', 'dclid'),
        onDropped: d.onDropped,
      },
    });
    expect((await stored(A, i.id)).map((r) => r.name)).toEqual(['dclid', 'msclkid']);
    expect(d.total()).toBe(2);
    expect(await createdEvents(A, i.id)).toBe(1);
  });

  it('a lead that was not told any of them has no row, and keeps working as before', async () => {
    const { i } = await lead(A, 'Visit Other None', {
      visit: {
        visitorId: VISITOR,
        first: { at: FIRST_AT, values: { utm_source: 'x' } },
        keep: withOthers('msclkid'),
      },
    });
    expect(await stored(A, i.id)).toEqual([]);
    expect(await valuesOf(A, i.id, 'first')).toEqual({ utm_source: 'x' });
  });

  it('erasing the person removes it (a scan of every table finds none) and a merge keeps it with the lead', async () => {
    const needle = 'MsclkidEraseQuillZq26';
    const gone = await lead(A, 'Vexmoor Other Erase', {
      visit: {
        visitorId: VISITOR,
        first: { at: FIRST_AT, values: { msclkid: needle } },
        keep: withOthers('msclkid'),
      },
    });
    expect(Object.keys(await scan([needle]))).toContain(OTHER); // the scan is trusted: it finds the value first
    await run(A, (c) =>
      eraseContact(c as ContactCtx, gone.p.id, {
        keys,
        grants: ALL,
        hooks: [companyErasureHook, inquiryErasureHook],
      }),
    );
    await drainD();
    expect(await scan([needle])).toEqual({});
    expect(await stored(A, gone.i.id)).toEqual([]);

    const dup = await lead(A, 'Visit Other Merge Dup', {
      visit: {
        visitorId: VISITOR,
        first: { at: FIRST_AT, values: { epik: 'ep-merge-zq27' } },
        keep: withOthers('epik'),
        clickedAt: CLICKED_AT,
      },
    });
    const survivor = await lead(A, 'Visit Other Merge Keep');
    const before = await stored(A, dup.i.id);
    expect(before).toHaveLength(1);
    const prop = await run(A, (c) =>
      proposeMerge(c as ContactCtx, { loserId: dup.p.id, survivorId: survivor.p.id }),
    );
    await run(A, (c) => confirmMerge(c as ContactCtx, prop.id, { movers: [inquiryMergeMover] }));
    expect(await stored(A, dup.i.id)).toEqual(before);
  });

  it("another business sees none of A's, cannot delete them, and has its own", async () => {
    const a = await lead(A, 'Visit Other Iso A', {
      visit: {
        visitorId: VISITOR,
        first: { at: FIRST_AT, values: { sccid: 'sc-a-zq28' } },
        keep: withOthers('sccid'),
      },
    });
    const b = await lead(B, 'Visit Other Iso B', {
      visit: {
        visitorId: VISITOR,
        first: { at: FIRST_AT, values: { sccid: 'sc-b-zq29' } },
        keep: withOthers('sccid'),
      },
    });
    expect(await stored(B, b.i.id)).toHaveLength(1);
    expect(await countOf(B, OTHER, sql`inquiry_id = ${a.i.id}`)).toBe(0);
    expect(await countOf(B, OTHER, sql`tenant_id <> ${B.tenantId}`)).toBe(0);
    const removed = await t.db.withTenant(
      B.tenantId,
      async (x) =>
        (await sql`delete from inquiry.touch_click_id where inquiry_id = ${a.i.id} returning 1`.execute(x.db))
          .rows.length,
    );
    expect(removed).toBe(0);
    expect(await stored(A, a.i.id)).toHaveLength(1);
  });

  it('planted values are in no API answer, no log line, no change-feed row, no audit row and no event payload', async () => {
    const S = { ms: 'MsclkidLeakQuillZq31', tt: 'TtclidLeakQuillZq32', tag: 'LeakTagQuillZq33' };
    const deny: SyntheticSet = {
      names: Object.values(S),
      phones: [],
      emails: [],
      messages: [],
      searches: [],
    };
    const { p, i } = await lead(A, 'Visit Other Privacy Lead', {
      sourceCategory: 'website',
      campaignId: 'cmp_other_privacy_1',
      visit: {
        visitorId: VISITOR,
        first: { at: FIRST_AT, values: { utm_campaign: S.tag, msclkid: S.ms, ttclid: S.tt } },
        keep: withOthers('msclkid', 'ttclid'),
        clickedAt: CLICKED_AT,
      },
    });
    expect((await stored(A, i.id)).map((r) => r.value)).toEqual([S.ms, S.tt]); // planted
    const read = async (path: string) => (await fetch(`${api.base}${path}`, withSession(cookieA))).text();
    const answers = [
      await read(`/v1/inquiries/${i.id}`),
      await read('/v1/inquiries?limit=200'),
      await read(`/v1/contacts/${p.id}/inquiries`),
      await read(`/v1/inquiries/${i.id}/stage-history`),
    ];
    expect(answers[0]).toContain('cmp_other_privacy_1');
    await drainD();
    // the feed's own transaction number (xid) is left out: on a much-used database it has 7 digits and reads like a phone number
    const feed = (
      await q<{ j: string }>(A, sql`select (to_jsonb(c) - 'xid')::text as j from platform.change_entry c`)
    )
      .map((r) => r.j)
      .join('\n');
    const audit = (await q<{ j: string }>(A, sql`select to_jsonb(a)::text as j from platform.audit_log a`))
      .map((r) => r.j)
      .join('\n');
    const events = (
      await q<{ j: string }>(A, sql`select to_jsonb(e)::text as j from platform.business_event e`)
    )
      .map((r) => r.j)
      .join('\n');
    expect(events).toContain(i.id);
    for (const [name, text] of [
      ['answers', answers.join('\n')],
      ['log', logLines.join('\n')],
      ['feed', feed],
      ['audit', audit],
      ['events', events],
    ] as const) {
      for (const secret of Object.values(S)) expect(text, `${name} holds ${secret}`).not.toContain(secret);
      expect(scanText('app-log', text, deny), name).toEqual([]);
    }
    expect(scanText('app-log', JSON.stringify({ msclkid: S.ms }), deny).length).toBeGreaterThan(0);
  });
});

// M16-03a (isolation audit): the list of names a business has not yet chosen (the "names seen") is shown to staff and kept. A name that
// carries a phone number, a card number, an ID number or an e-mail address is personal data and must never be listed: a visitor may
// put anything into a link. All the names below are made up.
describe('names that hold personal data are never listed as unknown names', () => {
  const PERSONAL = [
    'tel_971_50_123_4567',
    'p_050_123_4567',
    'card_4111_1111_1111_1111',
    'aadhaar_1234_5678_9012',
    'jane_doe_gmail_com',
    'jane_doe_at_example_com',
  ];
  const ORDINARY = ['utm_source_platform', 'gad_campaignid', 'hsa_acc', 'ad_group_id', 'matchtype'];
  const unknownOf = (names: string[]) =>
    parseVisit(
      {
        visitorId: VISITOR,
        first: { at: FIRST_AT, values: Object.fromEntries(names.map((n) => [n, 'x'])) },
        keep: new Set<string>(),
      },
      clock.now(),
    );

  it.each([...PERSONAL.map((n) => [n, false] as const), ...ORDINARY.map((n) => [n, true] as const)])(
    '%s is listed: %s',
    (name, listed) => {
      const r = unknownOf([name]);
      expect(r.unknownNames, name).toEqual(listed ? [name] : []);
      expect(r.touches[0]?.values, `${name} is not stored either`).toEqual([]);
      expect(r.dropped, name).toBeGreaterThanOrEqual(1); // not kept: counted as dropped, whatever the list says
    },
  );

  it('in one visit only the ordinary names are listed, in the order they came; the personal ones are in no table', async () => {
    const mixed = PERSONAL.flatMap((p, i) => [p, ORDINARY[i % ORDINARY.length] as string]);
    expect(unknownOf(mixed).unknownNames).toEqual([...new Set(mixed.filter((n) => ORDINARY.includes(n)))]);
    await lead(A, 'Visit Unknown Names Quillane', {
      visit: {
        visitorId: VISITOR,
        first: { at: FIRST_AT, values: Object.fromEntries(mixed.map((n) => [n, 'x'])) },
        keep: new Set<string>(),
      },
    });
    expect(await scan(PERSONAL)).toEqual({});
  });
});
