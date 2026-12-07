// M7-15, the last two open parts: the published custom-field read view `platform.rv_field_value` (PADR-034 Stage 04
// note, PADR-085 point 6) and ad NAMES read from Meta at report time for GET /v1/reports/attribution (PADR-052 05d
// 222-226; never stored). Risk-sized: the view under row-level security and its grant; names from the simulator, a Meta
// failure that still answers 200 with ids, one tenant's cached names never reaching another, and the ETag still
// validating. The breakdown's switch to the view is covered by test/reports-breakdown-api.test.ts, unchanged.
// Real PostgreSQL over HTTP; the lead ads simulator for Meta. Synthetic data only.
import { readFileSync } from 'node:fs';
import { Ajv2020 } from 'ajv/dist/2020.js';
import addFormatsModule from 'ajv-formats';
import yaml from 'js-yaml';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { TestClock } from '../src/platform/clock/index.ts';
import { sql } from '../src/platform/db/index.ts';
import { createFieldDefinition } from '../src/platform/fields/index.ts';
import { addStaffMember } from '../src/platform/identity/index.ts';
import { uuidv7 } from '../src/platform/ids.ts';
import { connectRoute } from '../src/platform/inbound/index.ts';
import {
  createGraphLeadAds,
  createSimulatedLeadAds,
  createTenantAdChannel,
  type LeadAdsChannel,
  tenantHasActivePage,
} from '../src/platform/leadads/index.ts';
import { platformPermissions } from '../src/platform/policy/index.ts';
import {
  type AdNameLookup,
  createAdNameLookup,
  INQUIRY_ATTRIBUTION,
  PUBLISHED_VIEWS,
} from '../src/platform/reporting/index.ts';
import { type ApiHarness, makeSession, startApi, withSession } from './support/api.ts';
import { createTestDb, makeTenant, type TestDb } from './support/db.ts';
import { testKeys } from './support/identity.ts';

// biome-ignore lint/suspicious/noExplicitAny: test responses are read as loose JSON
type Json = any;
type Tenant = Awaited<ReturnType<typeof makeTenant>>;

const clock = new TestClock('2026-11-20T09:00:00Z');
const JUNE = '2026-06-01';
const ATTR = `/v1/reports/attribution?from=${JUNE}&to=${JUNE}`;
let t: TestDb;
let api: ApiHarness;
let A: Tenant;
let B: Tenant;
let C: Tenant; // no Meta connection at all
let lookup: AdNameLookup;
const sessions: Record<string, string> = {};

// one simulated Meta per tenant; the channel is opened by the secret reference of the tenant's own connection row
const simA = createSimulatedLeadAds({ clock });
const simB = createSimulatedLeadAds({ clock });
const byRef = new Map<string, LeadAdsChannel>();
const tenantAdChannel = () =>
  createTenantAdChannel({
    db: t.db,
    openChannel: (ref) => {
      const c = byRef.get(ref);
      if (!c) throw new Error('unknown reference');
      return c;
    },
  });

const spec = yaml.load(readFileSync('api/openapi.yaml', 'utf8')) as {
  components: { schemas: Record<string, Record<string, unknown>> };
};
const addFormats = addFormatsModule as unknown as typeof addFormatsModule.default;
const ajv = addFormats(new Ajv2020({ strict: false }));
const validate = (name: string, value: unknown) => {
  const v = ajv.compile({ ...(spec.components.schemas[name] as object), components: spec.components });
  if (!v(value)) throw new Error(`${name}: ${JSON.stringify(v.errors)}`);
};

let seq = 0;
async function connectPage(tn: Tenant, channel: LeadAdsChannel) {
  const page = `17500${String(++seq).padStart(2, '0')}`;
  const ref = `sec_meta_page_token_${String(++seq).padStart(32, '0')}`;
  byRef.set(ref, channel);
  await t.db.withConnector(tn.tenantId, async (tx) => {
    const id = await connectRoute(tx, 'meta_leadgen', page);
    await sql`insert into inbound.meta_page_connection (route_id, page_id, page_name, secret_ref, status)
              values (${id}, ${page}, 'Synthetic names page', ${ref}, 'active')`.execute(tx.db);
  });
}

async function putAttribution(tn: Tenant, dimension: string) {
  await t.db.withTenant(tn.tenantId, async ({ db }) => {
    await db
      .insertInto('platform.rollup')
      .values({
        kind: INQUIRY_ATTRIBUTION.name,
        definition_version: INQUIRY_ATTRIBUTION.definitionVersion,
        period: JUNE,
        location_id: tn.locationIds[0] as string,
        dimension,
        values: JSON.stringify({
          activity: { inquiries: 3, booked: 2, attended: 1 },
          cohort: { inquiries: 3, booked: 2, attended: 1 },
        }),
        data_as_of: new Date('2026-11-19T06:00:00Z'),
      })
      .execute();
  });
}

beforeAll(async () => {
  t = await createTestDb();
  A = await makeTenant(t.db, 'Names A', 'AE');
  B = await makeTenant(t.db, 'Names B', 'IN');
  C = await makeTenant(t.db, 'Names C', 'AE');
  await connectPage(A, simA.channel);
  await connectPage(B, simB.channel);
  // the same ad id in two tenants, named differently by each tenant's Meta
  simA.controls.setAdName('900111', 'Synthetic spring whitening');
  simA.controls.setAdName('900222', 'Synthetic aligner promo');
  simB.controls.setAdName('900111', 'Synthetic tenant B ad');
  for (const tn of [A, B, C]) await putAttribution(tn, '700/800/900111');
  await putAttribution(A, '700/800/900222');
  await putAttribution(A, '700/800/900333'); // Meta does not know this one

  lookup = createAdNameLookup({ sourceFor: tenantAdChannel(), connected: tenantHasActivePage, clock });
  api = await startApi(t.db, clock, { reports: { adNames: lookup } });
  const keys = testKeys();
  for (const [label, tn] of [
    ['a', A],
    ['b', B],
    ['c', C],
  ] as const) {
    const m = await addStaffMember(t.db, keys, {
      tenantId: tn.tenantId,
      email: `names-${label}@example.invalid`,
    });
    sessions[label] = await makeSession(t.db, tn.tenantId, m.membershipId, clock.now(), ['reports.view']);
  }
}, 60_000);
afterAll(async () => {
  await api?.stop();
  await t?.dispose();
});

const get = (who: string, headers: Record<string, string> = {}) =>
  fetch(`${api.base}${ATTR}`, { ...withSession(sessions[who] as string, headers) });
const nameOf = (body: Json, adId: string) => body.data.find((r: Json) => r.ad_id === adId)?.ad_name;

describe('platform.rv_field_value: the published custom-field read view', () => {
  it('is published, and shows only the own tenant: option ids and typed values, never free text', async () => {
    expect(PUBLISHED_VIEWS as readonly string[]).toContain('platform.rv_field_value');
    const actor = { actorType: 'system' as const, actorId: null, correlationId: uuidv7() };
    const perms = platformPermissions();
    const seed = (tn: Tenant) =>
      t.db.withTenant(tn.tenantId, async (tx) => {
        const choice = await createFieldDefinition(tx, clock, perms, actor, {
          entityType: 'inquiry',
          permission: null,
          key: 'interest',
          label: 'Interest',
          type: 'choice',
          filterable: true,
          options: [{ label: 'Implants' }],
        });
        const yes = await createFieldDefinition(tx, clock, perms, actor, {
          entityType: 'inquiry',
          permission: null,
          key: 'recall_ok',
          label: 'Recall ok',
          type: 'boolean',
          filterable: true,
        });
        const text = await createFieldDefinition(tx, clock, perms, actor, {
          entityType: 'inquiry',
          permission: null,
          key: 'note_text',
          label: 'Note',
          type: 'text',
          filterable: true,
        });
        const born = await createFieldDefinition(tx, clock, perms, actor, {
          entityType: 'inquiry',
          permission: null,
          key: 'born_on',
          label: 'Born on',
          type: 'date',
          filterable: true,
        });
        const record = uuidv7();
        const option = choice.options[0]?.id as string;
        await sql`insert into platform.field_value_index (entity_type, record_id, field_id, value_text, updated_at)
                  values ('inquiry', ${record}, ${choice.id}, ${option}, ${clock.now()}),
                         ('inquiry', ${record}, ${text.id}, 'synthetic free text', ${clock.now()})`.execute(
          tx.db,
        );
        await sql`insert into platform.field_value_index (entity_type, record_id, field_id, value_bool, updated_at)
                  values ('inquiry', ${record}, ${yes.id}, true, ${clock.now()})`.execute(tx.db);
        await sql`insert into platform.field_value_index (entity_type, record_id, field_id, value_date, updated_at)
                  values ('inquiry', ${record}, ${born.id}, '1990-04-17', ${clock.now()})`.execute(tx.db);
        return { record, option, choice: choice.id, yes: yes.id };
      });
    const a = await seed(A);
    const b = await seed(B);
    const rows = await t.db.withTenant(A.tenantId, (tx) =>
      sql<Json>`select * from platform.rv_field_value order by field_type`.execute(tx.db),
    );
    expect(rows.rows.map((r: Json) => r.tenant_id)).toEqual([A.tenantId, A.tenantId]);
    // what a consumer must check comes with the value: the field's permission and whether it is filterable
    expect(
      rows.rows.map((r: Json) => [
        r.field_type,
        r.record_id,
        r.option_id,
        r.value_bool,
        r.permission,
        r.filterable,
        r.status,
        r.classification,
      ]),
    ).toEqual([
      ['boolean', a.record, null, true, 'record_access', true, 'active', 'normal'],
      ['choice', a.record, a.option, null, 'record_access', true, 'active', 'normal'],
    ]);
    for (const col of ['value_date', 'value_number', 'value_ts'])
      expect(rows.rows[0]).not.toHaveProperty(col);
    // neither free text nor a date (a date of birth is personal data) is published
    expect(JSON.stringify(rows.rows)).not.toContain('synthetic free text');
    expect(JSON.stringify(rows.rows)).not.toContain('1990');
    expect(JSON.stringify(rows.rows)).not.toContain(b.record);
    // no tenant context: a tenant table answers nothing, so the view does too
    const none = await t.db.withPlatform((tx) =>
      sql<{ n: number }>`select count(*)::int as n from platform.rv_field_value`.execute(tx.db),
    );
    expect(none.rows[0]?.n).toBe(0);
  });

  it('runs as the caller (security_invoker) and the application role may only read it', async () => {
    const r = await t.db.withPlatform((tx) =>
      sql<Json>`select c.reloptions,
                  has_table_privilege('crm_app', 'platform.rv_field_value', 'SELECT') as sel,
                  has_table_privilege('crm_app', 'platform.rv_field_value', 'INSERT') as ins,
                  has_table_privilege('crm_app', 'platform.rv_field_value', 'UPDATE') as upd,
                  has_table_privilege('crm_app', 'platform.rv_field_value', 'DELETE') as del
                from pg_catalog.pg_class c where c.oid = 'platform.rv_field_value'::regclass`.execute(tx.db),
    );
    expect(r.rows[0]).toMatchObject({ sel: true, ins: false, upd: false, del: false });
    expect(r.rows[0].reloptions).toContain('security_invoker=true');
  });
});

describe('ad names from Meta at read time', () => {
  it('the report carries the names the simulator gives, null for an ad Meta does not name, and validates', async () => {
    const res = await get('a');
    const body = await res.json();
    expect(res.status).toBe(200);
    validate('AttributionReport', body);
    expect(nameOf(body, '900111')).toBe('Synthetic spring whitening');
    expect(nameOf(body, '900222')).toBe('Synthetic aligner promo');
    expect(nameOf(body, '900333')).toBeNull();
    expect(body.ad_names_unavailable).toBeUndefined();
    // names are read, never stored: no rollup row holds one
    const stored = await t.db.withTenant(A.tenantId, (tx) =>
      sql<{ v: string }>`select values::text as v from platform.rollup`.execute(tx.db),
    );
    expect(JSON.stringify(stored.rows)).not.toContain('Synthetic spring');
  });

  it('the ETag still validates: a repeat answers 304 and does not ask Meta again', async () => {
    const first = await get('a');
    const tag = first.headers.get('etag');
    expect(tag).toBeTruthy();
    await first.text();
    const before = simA.controls.calls();
    const again = await get('a', { 'if-none-match': tag as string });
    expect(again.status).toBe(304);
    expect(simA.controls.calls()).toBe(before);
  });

  it("tenant A's cached names never reach tenant B or a tenant with no Meta connection", async () => {
    // A's names are cached by now; B's Meta names the same id differently, C has no connection
    const b = await (await get('b')).json();
    expect(nameOf(b, '900111')).toBe('Synthetic tenant B ad');
    const c = await (await get('c')).json();
    expect(nameOf(c, '900111')).toBeNull();
    expect(c.ad_names_unavailable).toBeUndefined(); // no connection is not a failure
    // and A still gets its own, from the cache (no new call)
    const before = simA.controls.calls();
    expect(nameOf(await (await get('a')).json(), '900111')).toBe('Synthetic spring whitening');
    expect(simA.controls.calls()).toBe(before);
  });

  it('a Meta failure answers 200 with ids and no ETag, then Meta is not asked again during the pause', async () => {
    lookup.forgetTenant(A.tenantId);
    simA.controls.failAll('unavailable');
    try {
      const res = await get('a');
      const body = await res.json();
      expect(res.status).toBe(200);
      validate('AttributionReport', body);
      expect(body.ad_names_unavailable).toBe(true);
      expect(body.data.map((r: Json) => r.ad_id).sort()).toEqual(['900111', '900222', '900333']);
      expect(body.data.every((r: Json) => r.ad_name === null)).toBe(true);
      expect(res.headers.get('etag')).toBeNull();
    } finally {
      simA.controls.failAll(null);
    }
    // within the pause the tenant's reads do not ask Meta at all (page views must not eat the lead-intake budget)
    const before = simA.controls.calls();
    const paused = await (await get('a')).json();
    expect(paused.ad_names_unavailable).toBe(true);
    expect(simA.controls.calls()).toBe(before);
    // tenant B is not paused by A's failure
    expect(nameOf(await (await get('b')).json(), '900111')).toBe('Synthetic tenant B ad');
    // after the pause the next read names the ads again
    clock.advance(91_000);
    expect(nameOf(await (await get('a')).json(), '900111')).toBe('Synthetic spring whitening');
  });

  it('a slow Meta is not waited for past the deadline', async () => {
    const seen: (Date | undefined)[] = [];
    const slow = createAdNameLookup({
      clock,
      deadlineMs: 50,
      connected: async () => true,
      sourceFor: async () => ({
        adNames: (_ids, o) => {
          seen.push(o?.deadline);
          return new Promise<Map<string, string>>(() => undefined);
        },
      }),
    });
    const started = Date.now();
    const out = await slow(A.tenantId, ['900111']);
    expect(out).toEqual({ names: new Map(), unavailable: true });
    expect(Date.now() - started).toBeLessThan(2_000);
    // the deadline is handed to Meta's client, so its request stops too
    expect(seen[0]?.getTime()).toBe(clock.now().getTime() + 50);
  });

  it('Graph: a refused multi-id read falls back to one call per id; a provider-wide failure does not', async () => {
    const urls: string[] = [];
    const answer = (status: number, body: unknown) =>
      new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });
    const graph = (batchStatus: number) =>
      createGraphLeadAds({
        version: 'v27.0',
        appId: '7770001',
        clock,
        token: async () => 'EAAsynthetic-names-token-0001',
        fetch: (async (input: URL | string) => {
          const url = new URL(String(input));
          urls.push(url.pathname + url.search);
          if (url.searchParams.has('ids'))
            return answer(batchStatus, { error: { code: batchStatus === 500 ? 2 : 100 } });
          if (url.pathname.endsWith('/900111'))
            return answer(200, { id: '900111', name: 'Synthetic one by one' });
          return answer(400, { error: { code: 100, error_subcode: 33 } }); // not ours
        }) as typeof fetch,
      });
    const names = await graph(400).adNames(['900111', '900999']);
    expect([...names]).toEqual([['900111', 'Synthetic one by one']]);
    expect(urls.filter((u) => !u.includes('ids='))).toHaveLength(2);
    urls.length = 0;
    await expect(graph(500).adNames(['900111', '900999'])).rejects.toMatchObject({ code: 'unavailable' });
    expect(urls).toHaveLength(1); // no per-id retry when Meta itself is down
  });

  it('Graph: a token refused for ads stops at the first call, and the report has no names', async () => {
    let calls = 0;
    let tokenReads = 0;
    const graph = createGraphLeadAds({
      version: 'v27.0',
      appId: '7770001',
      clock,
      token: async () => {
        tokenReads += 1;
        return 'EAAsynthetic-names-token-0002';
      },
      fetch: (async () => {
        calls += 1;
        return new Response(JSON.stringify({ error: { code: 200 } }), {
          status: 403,
          headers: { 'content-type': 'application/json' },
        });
      }) as unknown as typeof fetch,
    });
    const refused = createAdNameLookup({
      clock,
      connected: async () => true,
      sourceFor: async () => graph,
    });
    const ids = Array.from({ length: 120 }, (_, i) => `91${String(i).padStart(4, '0')}`);
    expect(await refused(A.tenantId, ids)).toEqual({ names: new Map(), unavailable: true });
    expect(calls).toBe(1); // the first of three batches, and no call per id
    expect(tokenReads).toBe(1);
  });
});
