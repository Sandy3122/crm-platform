// M8-08: autocomplete, the per-user search rate and the search telemetry (PADR-036, 053, 022 owner row 4, A7, A11).
// - POST /v1/search/suggest names only Contacts the caller may see: never a held, erased, out-of-scope or other-tenant
//   Contact, never a word of a free-text field (in any tier), and a name only from the Contact record itself.
// - 60 searches a minute per user across /v1/search and /v1/search/suggest: the 61st is 429 `rate_limited` with
//   Retry-After; another user of the same tenant is unaffected; the bucket refills with the platform clock.
// - Telemetry per query kind (latency, timeouts, result ranges) with labels from a fixed list: no search text in
//   metrics or logs; a mutation case shows an off-list value never reaches a label.
// Synthetic data only.
import { readFileSync } from 'node:fs';
import { Ajv2020 } from 'ajv/dist/2020.js';
import addFormatsModule from 'ajv-formats';
import yaml from 'js-yaml';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
  placeContactHold,
  rebuildContactSearch,
  registerContactHeldSearchRoutes,
  registerContactPermissions,
  registerContactRoutes,
  registerContactSearchRoutes,
  registerContactSuggestRoutes,
} from '../src/modules/contact/index.ts';
import { TestClock } from '../src/platform/clock/index.ts';
import { feedSequencerKind } from '../src/platform/feed/index.ts';
import { idempotencyExpireKind } from '../src/platform/http/idempotency.ts';
import { uuidv7 } from '../src/platform/ids.ts';
import { MetricsRegistry } from '../src/platform/log/index.ts';
import { platformPermissions } from '../src/platform/policy/index.ts';
import {
  allowedLabel,
  RESULT_RANGES,
  resultRange,
  SEARCH_QUERY_KINDS,
  type SearchQueryKind,
  type SearchTelemetry,
  searchTelemetry,
  writeSearchRow,
} from '../src/platform/search/index.ts';
import { WorkRegistry } from '../src/platform/work/index.ts';
import { SYNTHETIC } from '../tools/checks/synthetic-pii.ts';
import { type ApiHarness, grantPermissions, makeSession, startApi, withSession } from './support/api.ts';
import { createTestDb, makeTenant, type TestDb } from './support/db.ts';
import { recordMetrics } from './support/telemetry-capture.ts';

declare global {
  interface Response {
    // biome-ignore lint/suspicious/noExplicitAny: test responses are read as loose JSON
    json(): Promise<any>;
  }
}

let t: TestDb;
let api: ApiHarness;
let A: Awaited<ReturnType<typeof makeTenant>>;
let B: Awaited<ReturnType<typeof makeTenant>>;
let admin: string;
let adminB: string;
let loc2: string;
let metrics: MetricsRegistry;
let telemetry: SearchTelemetry;
const registry = new WorkRegistry();
const permissions = registerContactPermissions(platformPermissions());
const ALL = ['locations.view', 'contacts.view', 'contacts.manage'];
const HOLDER = [...ALL, 'retention_hold.view'];
const logLines: string[] = [];
const ids: Record<string, string> = {};

const spec = yaml.load(readFileSync('api/openapi.yaml', 'utf8')) as {
  components: { schemas: Record<string, Record<string, unknown>> };
};
const addFormats = addFormatsModule as unknown as typeof addFormatsModule.default;
const ajv = addFormats(new Ajv2020({ strict: false }));
const validate = (name: string, value: unknown) =>
  ajv.compile({ ...spec.components.schemas[name], components: spec.components })(value);

const url = (path: string) => `${api.base}${path}`;
const post = (cookie: string, path: string, body: unknown) =>
  fetch(url(path), {
    method: 'POST',
    ...withSession(cookie, { 'content-type': 'application/json' }),
    body: JSON.stringify(body),
  });
const suggest = (cookie: string, prefix: string, extra: Record<string, unknown> = {}) =>
  post(cookie, '/v1/search/suggest', { entity_type: 'contact', prefix, ...extra });
const suggested = async (cookie: string, prefix: string): Promise<string[]> => {
  const res = await suggest(cookie, prefix);
  expect(res.status).toBe(200);
  const json = await res.json();
  expect(validate('SuggestPage', json)).toBe(true);
  return json.data.map((s: { name: string }) => s.name).sort();
};
const createContact = async (cookie: string, body: Record<string, unknown>): Promise<string> => {
  const res = await fetch(url('/v1/contacts'), {
    method: 'POST',
    ...withSession(cookie, { 'content-type': 'application/json', 'idempotency-key': uuidv7() }),
    body: JSON.stringify(body),
  });
  expect(res.status).toBe(201);
  return (await res.json()).id as string;
};

/** A new Membership of the tenant with its own session (its own search bucket). */
async function member(tenantId: string, perms: string[], locationId?: string): Promise<string> {
  const identityId = uuidv7();
  await t.db.withPlatform(async (tx) => {
    await tx.db
      .insertInto('iam.identity')
      .values({ id: identityId, issuer: 'https://id.test.invalid/realms/crm', subject: `s-${identityId}` })
      .execute();
  });
  const membershipId = await t.db.withTenant(tenantId, async (tx) => {
    const row = await tx.db
      .insertInto('iam.membership')
      .values({ identity_id: identityId })
      .returning('id')
      .executeTakeFirstOrThrow();
    return row.id;
  });
  if (locationId) {
    await grantPermissions(t.db, tenantId, { kind: 'membership', id: membershipId }, perms, locationId);
    return makeSession(t.db, tenantId, membershipId, api.clock.now(), []);
  }
  return makeSession(t.db, tenantId, membershipId, api.clock.now(), perms);
}

beforeAll(async () => {
  t = await createTestDb();
  const clock = new TestClock('2026-11-16T08:00:00Z');
  metrics = new MetricsRegistry();
  telemetry = searchTelemetry(metrics, clock);
  registry.register(idempotencyExpireKind(clock, () => registry));
  registry.register(feedSequencerKind(clock, () => registry));
  api = await startApi(t.db, clock, {
    registry,
    permissions,
    logSink: (line) => logLines.push(line),
    configure: (server) => {
      registerContactRoutes(server.app, server.pipeline, { clock, registry, permissions });
      const deps = { clock, limiter: server.limiter, telemetry };
      registerContactSearchRoutes(server.app, server.pipeline, { ...deps, permissions });
      registerContactSuggestRoutes(server.app, server.pipeline, deps);
      // the held search shares the ONE telemetry too (M8-12 review, low): it recorded none, so a held search
      // that was slow, timed out or stopped at the batch cap left no trace in any metric
      registerContactHeldSearchRoutes(server.app, server.pipeline, deps);
    },
  });
  A = await makeTenant(t.db, 'Suggest A', 'AE');
  B = await makeTenant(t.db, 'Suggest B', 'IN');
  loc2 = (
    await t.db.withTenant(A.tenantId, (tx) =>
      tx.db
        .insertInto('platform.location')
        .values({ name: 'Second place', country_code: 'AE', time_zone: 'Asia/Dubai', phone_country: 'AE' })
        .returning('id')
        .executeTakeFirstOrThrow(),
    )
  ).id;
  admin = await makeSession(t.db, A.tenantId, A.adminMembershipId as string, api.clock.now(), ALL);
  adminB = await makeSession(t.db, B.tenantId, B.adminMembershipId as string, api.clock.now(), ALL);
  const loc1 = A.locationIds[0] as string;
  ids.one = await createContact(admin, { name: 'Sugravel Ondine', location_id: loc1 });
  ids.two = await createContact(admin, { name: 'Sugravel Tamberly', location_id: loc1 });
  ids.held = await createContact(admin, { name: 'Sugravel Heldwyn', location_id: loc1 });
  ids.erased = await createContact(admin, { name: 'Sugravel Gonewell', location_id: loc1 });
  ids.away = await createContact(admin, { name: 'Sugravel Farplace', location_id: loc2 });
  ids.bOnly = await createContact(adminB, { name: 'Sugravel Otherten', location_id: B.locationIds[0] });
  ids.healthy = await createContact(admin, { name: 'Plainora Vastel', location_id: loc1 });
  await t.db.withTenant(A.tenantId, async (tx) => {
    await rebuildContactSearch(tx, api.clock);
    // free text in a readable tier and in the health tier, and a health-tier row whose keys carry a word that is not
    // the Contact's name: a suggestion must never be built from any of them
    await writeSearchRow(tx, api.clock, {
      entityType: 'contact',
      recordId: ids.healthy as string,
      tier: 'normal',
      nameKeys: ['Plainora Vastel'],
      text: 'Freewordia normal note',
      locationIds: [loc1],
    });
    await writeSearchRow(tx, api.clock, {
      entityType: 'contact',
      recordId: ids.healthy as string,
      tier: 'health',
      nameKeys: ['Plainora Vastel', 'Hiddenquill'],
      text: 'Quorvelith diagnosis',
      locationIds: [loc1],
    });
    await placeContactHold(
      {
        tx,
        clock: api.clock,
        registry,
        actor: {
          actorType: 'membership' as const,
          actorId: A.adminMembershipId as string,
          correlationId: uuidv7(),
        },
        origin: 'user' as const,
      },
      ids.held as string,
      { reason: 'other', reviewOn: '2027-01-01' },
    );
    // erased behind the index's back: its search row stays (stale)
    await tx.db
      .updateTable('contact.contact')
      .set({ status: 'erased' })
      .where('id', '=', ids.erased as string)
      .execute();
  });
  await t.db.withTenant(B.tenantId, (tx) => rebuildContactSearch(tx, api.clock));
});
afterAll(async () => {
  await api?.stop();
  await t?.dispose();
});

describe('suggest', () => {
  it('names only visible Contacts: never held, erased, out-of-scope or another tenant', async () => {
    // a Location-scoped receptionist (only the main Location)
    const scoped = await member(A.tenantId, ['contacts.view'], A.locationIds[0]);
    expect(await suggested(admin, 'sugr')).toEqual([
      'Sugravel Farplace',
      'Sugravel Ondine',
      'Sugravel Tamberly',
    ]);
    expect(await suggested(scoped, 'sugr')).toEqual(['Sugravel Ondine', 'Sugravel Tamberly']);
    expect(await suggested(adminB, 'sugr')).toEqual(['Sugravel Otherten']);
  });

  it('never a word of free text (any tier) or of a hidden tier; the name comes from the Contact record', async () => {
    const health = await member(A.tenantId, [...ALL, 'health_data.view']);
    for (const cookie of [admin, health]) {
      expect(await suggested(cookie, 'freeword')).toEqual([]);
      expect(await suggested(cookie, 'quorvel')).toEqual([]);
    }
    // the hidden key finds nothing for a viewer without the health tier
    expect(await suggested(admin, 'hiddenq')).toEqual([]);
    // for a holder of the tier the key matches its own row, and still only the record's name is shown
    const shown = await suggested(health, 'hiddenq');
    expect(shown).toEqual(['Plainora Vastel']);
    expect(JSON.stringify(shown).toLowerCase()).not.toContain('hiddenquill');
  });

  it('at most 10, a 1-character prefix and another entity type are 400 with fixed codes, nothing echoed', async () => {
    const res = await suggest(admin, 'sugr', { limit: 11 });
    expect(res.status).toBe(400);
    const short = await suggest(admin, 's');
    expect(short.status).toBe(400);
    const other = await post(admin, '/v1/search/suggest', { entity_type: 'company', prefix: 'sugravel' });
    expect(other.status).toBe(400);
    const text = await other.text();
    expect(text).not.toContain('sugravel');
    expect(JSON.parse(text).errors).toEqual([{ field: 'entity_type', code: 'unsupported' }]);
  });

  it('without contacts.view the answer is 403', async () => {
    const nobody = await member(A.tenantId, ['locations.view']);
    expect((await suggest(nobody, 'sugr')).status).toBe(403);
  });
});

describe('per-user search rate', () => {
  it('the 61st search in a minute by one user is 429 with Retry-After; another user passes; time refills it', async () => {
    const first = await member(A.tenantId, ALL);
    const second = await member(A.tenantId, ALL);
    // 60 across both routes, one at a time
    for (let i = 0; i < 60; i++) {
      const res =
        i % 2 === 0
          ? await post(first, '/v1/search', { entity_type: 'contact', name: 'sugravel' })
          : await suggest(first, 'sugr');
      expect(res.status, `search ${i + 1}`).toBe(200);
    }
    const over = await post(first, '/v1/search', { entity_type: 'contact', name: 'sugravel' });
    expect(over.status).toBe(429);
    expect((await over.json()).code).toBe('rate_limited');
    expect(Number(over.headers.get('retry-after'))).toBeGreaterThanOrEqual(1);
    expect((await suggest(first, 'sugr')).status).toBe(429);
    // another user of the same tenant is not slowed
    expect((await post(second, '/v1/search', { entity_type: 'contact', name: 'sugravel' })).status).toBe(200);
    expect((await suggest(second, 'sugr')).status).toBe(200);
    // the platform clock refills the bucket
    api.clock.advance(61_000);
    expect((await suggest(first, 'sugr')).status).toBe(200);
  });
});

describe('telemetry', () => {
  it('records latency and result ranges per kind; no search text in metrics or logs', async () => {
    const text = SYNTHETIC.searches[0] as string;
    const user = await member(A.tenantId, ALL);
    // free text together with a name (the name leads the kind): nothing matches the words
    const withText = await post(user, '/v1/search', { entity_type: 'contact', name: 'sugravel', text });
    expect(withText.status).toBe(200);
    expect((await withText.json()).data).toEqual([]);
    expect((await post(user, '/v1/search', { entity_type: 'contact', phone: '0501234567' })).status).toBe(
      200,
    );
    expect((await post(user, '/v1/search', { entity_type: 'contact', name: 'sugravel' })).status).toBe(200);
    expect((await suggest(user, 'sugr')).status).toBe(200);
    const snap = metrics.snapshot();
    recordMetrics(snap); // the privacy scan (A11) reads it after the run
    const all = JSON.stringify(snap).toLowerCase();
    for (const needle of [text, ...text.split(' ').filter((w) => w.length > 2), 'sugravel', 'sugr'])
      expect(all).not.toContain(needle.toLowerCase());
    expect(logLines.join('\n').toLowerCase()).not.toContain(text.toLowerCase());
    const results = snap.find((m) => m.name === 'search_results_total');
    const labels = (results?.series ?? []).map((s) => s.labels);
    expect(labels).toContain('kind=name,result=0');
    expect(labels).toContain('kind=phone,result=0');
    expect(labels).toContain('kind=suggest,result=1-9');
    expect(labels).toContain('kind=name,result=1-9');
    for (const s of snap.flatMap((m) => m.series))
      for (const pair of s.labels.split(',').filter((p) => p.length > 0)) {
        const [name, value] = pair.split('=') as [string, string];
        const list: readonly string[] =
          name === 'kind'
            ? SEARCH_QUERY_KINDS
            : name === 'result'
              ? RESULT_RANGES
              : ['ok', 'timeout', 'error'];
        expect(list, `${name}=${value}`).toContain(value);
      }
    expect(snap.find((m) => m.name === 'search_latency_ms')?.series.length).toBeGreaterThan(0);
  });

  it('the held search records under its own `held` kind, with no search text in the metric', async () => {
    const holder = await member(A.tenantId, HOLDER);
    const res = await post(holder, '/v1/search/held', { entity_type: 'contact', name: 'sugravel' });
    expect(res.status).toBe(200);
    // the one held Contact of this tenant, so the range is 1-9 and not 0: the metric follows a real result
    expect((await res.json()).data.map((c: { id: string }) => c.id)).toEqual([ids.held]);
    const snap = metrics.snapshot();
    const labels = (snap.find((m) => m.name === 'search_results_total')?.series ?? []).map((s) => s.labels);
    expect(labels).toContain('kind=held,result=1-9');
    expect((snap.find((m) => m.name === 'search_latency_ms')?.series ?? []).map((s) => s.labels)).toContain(
      'kind=held,outcome=ok',
    );
    // `held` is a fixed code, so it is a real label and not folded into `other`
    expect(SEARCH_QUERY_KINDS).toContain('held');
    expect(JSON.stringify(snap).toLowerCase()).not.toContain('sugravel');
  });

  it('result ranges: 0, 1-9, 10-49, 50', () => {
    expect([0, 1, 9, 10, 49, 50].map(resultRange)).toEqual(['0', '1-9', '1-9', '10-49', '10-49', '50']);
  });

  it('mutation: an off-list value that looks like a code never becomes a label; the allow-list refuses new names', () => {
    const reg = new MetricsRegistry();
    const tel = searchTelemetry(reg, new TestClock());
    // a lower-case name passes the label-value pattern, so only the fixed list keeps it out
    tel.done('zarafina' as SearchQueryKind, 5, 3);
    tel.failed('qorvex' as SearchQueryKind, 5, 'timeout');
    const out = JSON.stringify(reg.snapshot());
    expect(out).not.toContain('zarafina');
    expect(out).not.toContain('qorvex');
    expect(out).toContain('kind=other');
    expect(allowedLabel(SEARCH_QUERY_KINDS, 'name')).toBe('name');
    expect(allowedLabel(SEARCH_QUERY_KINDS, 'zarafina')).toBe('other');
    // a label name outside the platform allow-list cannot be defined at all
    expect(() => new MetricsRegistry().counter('search_text_total', ['query' as unknown as 'kind'])).toThrow(
      /not allowed/,
    );
    // a statement timeout is counted per kind
    const timeouts = reg.snapshot().find((m) => m.name === 'search_timeout_total');
    expect(timeouts?.series).toEqual([{ labels: 'kind=other', value: 1 }]);
  });
});
