// Held-records search and the erasure review list (M8-07; PADR-042, 029, 053). POST /v1/search/held finds a held
// Contact only for a `retention_hold.view` holder, writes exactly one `search.held_read` audit row per call with the
// result count and never the search text; the ordinary POST /v1/search never returns a held Contact; another tenant's
// held Contact never appears. The erasure name sweep also lists records whose free text mentions the erased name
// (not only their name keys), never the erased record, never another tenant's. Synthetic data only.
import { randomBytes } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { Ajv2020 } from 'ajv/dist/2020.js';
import addFormatsModule from 'ajv-formats';
import yaml from 'js-yaml';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
  type ContactCtx,
  contactErasureKind,
  createContact,
  eraseContact,
  placeContactHold,
  registerContactHeldSearchRoutes,
  registerContactPermissions,
  registerContactRoutes,
  registerContactSearchRoutes,
  releaseContactHold,
} from '../src/modules/contact/index.ts';
import { TestClock } from '../src/platform/clock/index.ts';
import { sql } from '../src/platform/db/index.ts';
import { feedSequencerKind } from '../src/platform/feed/index.ts';
import { idempotencyExpireKind } from '../src/platform/http/idempotency.ts';
import { uuidv7 } from '../src/platform/ids.ts';
import { Grants, platformPermissions } from '../src/platform/policy/index.ts';
import { fingerprintKeys } from '../src/platform/retention/index.ts';
import {
  nameSweep,
  nameSweepReview,
  protectedText,
  viewerFor,
  writeSearchRow,
} from '../src/platform/search/index.ts';
import { WorkRegistry } from '../src/platform/work/index.ts';
import {
  type ApiHarness,
  grantPermissions,
  makeServiceClient,
  makeSession,
  startApi,
  withSession,
} from './support/api.ts';
import { createTestDb, makeTenant, type TestDb } from './support/db.ts';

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
let holderA: string;
let plainA: string;
let holderB: string;
const registry: WorkRegistry = new WorkRegistry();
const permissions = registerContactPermissions(platformPermissions());
const BASE = ['locations.view', 'contacts.view', 'contacts.manage'];
const HOLDER = [...BASE, 'retention_hold.view'];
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
const newContact = async (cookie: string, body: Record<string, unknown>): Promise<string> => {
  const res = await fetch(url('/v1/contacts'), {
    method: 'POST',
    ...withSession(cookie, { 'content-type': 'application/json', 'idempotency-key': uuidv7() }),
    body: JSON.stringify(body),
  });
  expect(res.status).toBe(201);
  return (await res.json()).id as string;
};
const post = (cookie: string, path: string, body: unknown) =>
  fetch(url(path), {
    method: 'POST',
    ...withSession(cookie, { 'content-type': 'application/json' }),
    body: JSON.stringify(body),
  });
const names = (json: { data: { name: string }[] }) => json.data.map((c) => c.name).sort();
const held = async (cookie: string, name: string) =>
  names(await (await post(cookie, '/v1/search/held', { entity_type: 'contact', name })).json());
const ordinary = async (cookie: string, name: string) =>
  names(await (await post(cookie, '/v1/search', { entity_type: 'contact', name })).json());

type Tx = Parameters<Parameters<TestDb['db']['withTenant']>[1]>[0];
const ctxOf = (tx: Tx, actorId: string): ContactCtx => ({
  tx,
  clock: api.clock,
  registry,
  actor: { actorType: 'membership', actorId, correlationId: uuidv7() },
  origin: 'user',
});
const hold = (tenantId: string, actorId: string, id: string) =>
  t.db.withTenant(tenantId, (tx) =>
    placeContactHold(ctxOf(tx, actorId), id, { reason: 'other', reviewOn: '2027-01-01' }),
  );
const heldAudits = (tenantId: string) =>
  t.db.withTenant(
    tenantId,
    async (tx) =>
      (
        await sql<{ action: string; actor_id: string; data: Record<string, unknown> }>`
          select action, actor_id, data from platform.audit_log where action = 'search.held_read'
          order by id`.execute(tx.db)
      ).rows,
  );

beforeAll(async () => {
  t = await createTestDb();
  const clock = new TestClock('2026-11-16T08:00:00Z');
  registry.register(idempotencyExpireKind(clock, () => registry));
  registry.register(feedSequencerKind(clock, () => registry));
  registry.register(contactErasureKind(t.db));
  api = await startApi(t.db, clock, {
    registry,
    permissions,
    logSink: (line) => logLines.push(line),
    configure: (server) => {
      registerContactRoutes(server.app, server.pipeline, { clock, registry, permissions });
      registerContactSearchRoutes(server.app, server.pipeline, { clock });
      registerContactHeldSearchRoutes(server.app, server.pipeline, { clock });
    },
  });
  A = await makeTenant(t.db, 'Held search A', 'AE');
  B = await makeTenant(t.db, 'Held search B', 'IN');
  holderA = await makeSession(t.db, A.tenantId, A.adminMembershipId as string, api.clock.now(), HOLDER);
  holderB = await makeSession(t.db, B.tenantId, B.adminMembershipId as string, api.clock.now(), HOLDER);
  plainA = await memberWith(BASE);
  ids.held = await newContact(holderA, {
    name: 'Heldora Quillfen',
    location_id: A.locationIds[0],
    contact_points: [{ kind: 'phone', value: '050 765 4321', primary: true }],
  });
  ids.free = await newContact(holderA, { name: 'Heldora Openfield', location_id: A.locationIds[0] });
  ids.heldB = await newContact(holderB, { name: 'Heldora Quillfen', location_id: B.locationIds[0] });
  await hold(A.tenantId, A.adminMembershipId as string, ids.held);
  await hold(B.tenantId, B.adminMembershipId as string, ids.heldB);
});
afterAll(async () => {
  await api?.stop();
  await t?.dispose();
});

describe('POST /v1/search/held', () => {
  it('a retention_hold.view holder finds the held Contact, and only held ones, in the contract shape', async () => {
    const res = await post(holderA, '/v1/search/held', { entity_type: 'contact', name: 'heldora' });
    expect(res.status).toBe(200);
    const json = await res.json();
    expect(validate('SearchResultPage', json)).toBe(true);
    expect(json).toEqual({
      data: [
        {
          id: ids.held,
          name: 'Heldora Quillfen',
          location_id: A.locationIds[0],
          date_of_birth: null,
          phone_last4: '4321',
        },
      ],
      next_cursor: null,
    });
  });

  it('the ordinary search never returns the held Contact, even for a holder', async () => {
    expect(await ordinary(holderA, 'heldora')).toEqual(['Heldora Openfield']);
    expect(await ordinary(plainA, 'heldora')).toEqual(['Heldora Openfield']);
  });

  it('is 403 forbidden without retention_hold.view, and writes no audit row', async () => {
    const before = (await heldAudits(A.tenantId)).length;
    const res = await post(plainA, '/v1/search/held', { entity_type: 'contact', name: 'heldora' });
    expect(res.status).toBe(403);
    expect((await res.json()).code).toBe('forbidden');
    expect(await heldAudits(A.tenantId)).toHaveLength(before);
  });

  // M8 gap 5: a Location-scoped `retention_hold.view` holder and a service client were refused outright
  describe('Location-scoped holders and service clients (M8 gap 5)', () => {
    let loc2: string;
    let farside: string;
    beforeAll(async () => {
      loc2 = (
        await t.db.withTenant(A.tenantId, (tx) =>
          tx.db
            .insertInto('platform.location')
            .values({ name: 'Far side', country_code: 'AE', time_zone: 'Asia/Dubai', phone_country: 'AE' })
            .returning('id')
            .executeTakeFirstOrThrow(),
        )
      ).id;
      farside = await newContact(holderA, { name: 'Heldora Farside', location_id: loc2 });
      await hold(A.tenantId, A.adminMembershipId as string, farside);
    });

    it('a holder in one Location finds the held Contact there and never one held at another Location', async () => {
      const loc1 = A.locationIds[0] as string;
      const scoped = await memberWith([], [{ locationId: loc1, perms: HOLDER }]);
      // contacts.view everywhere, but retention_hold.view only at loc1: the held reach is loc1 alone
      const mixed = await memberWith(BASE, [{ locationId: loc1, perms: ['retention_hold.view'] }]);
      const before = (await heldAudits(A.tenantId)).length;
      for (const cookie of [scoped, mixed]) {
        const res = await post(cookie, '/v1/search/held', { entity_type: 'contact', name: 'heldora' });
        expect(res.status).toBe(200);
        expect((await res.json()).data.map((r: { id: string }) => r.id)).toEqual([ids.held]);
      }
      // the tenant-wide holder still sees both
      expect(await held(holderA, 'heldora')).toEqual(['Heldora Farside', 'Heldora Quillfen']);
      const audits = (await heldAudits(A.tenantId)).slice(before);
      expect(audits.slice(0, 2).map((a) => a.data)).toEqual([{ results: 1 }, { results: 1 }]);
    });

    it('a holder at the other Location only, without contacts.view there, finds nothing held', async () => {
      const loc1 = A.locationIds[0] as string;
      // contacts.view at loc1, retention_hold.view at loc2: no Location has both
      const split = await memberWith(
        [],
        [
          { locationId: loc1, perms: BASE },
          { locationId: loc2, perms: ['retention_hold.view'] },
        ],
      );
      const res = await post(split, '/v1/search/held', { entity_type: 'contact', name: 'heldora' });
      expect(res.status).toBe(200);
      expect((await res.json()).data).toEqual([]);
      // the request is still checked first: an empty reach does not turn a bad name into a 200
      const short = await post(split, '/v1/search/held', { entity_type: 'contact', name: 'h' });
      expect(short.status).toBe(400);
      expect((await short.json()).errors).toEqual([{ field: 'name', code: 'too_short' }]);
    });

    it('a held Contact with no Location is found only with both permissions tenant-wide', async () => {
      const loc1 = A.locationIds[0] as string;
      const nowhere = await newContact(holderA, { name: 'Heldora Nowhereby' });
      await hold(A.tenantId, A.adminMembershipId as string, nowhere);
      const scoped = await memberWith([], [{ locationId: loc1, perms: HOLDER }]);
      const mixed = await memberWith(BASE, [{ locationId: loc1, perms: ['retention_hold.view'] }]);
      for (const cookie of [scoped, mixed]) {
        const res = await post(cookie, '/v1/search/held', { entity_type: 'contact', name: 'nowhereby' });
        expect(res.status).toBe(200);
        expect((await res.json()).data).toEqual([]);
      }
      expect(await held(holderA, 'nowhereby')).toEqual(['Heldora Nowhereby']);
    });

    it('a service client with retention_hold.view finds held Contacts, audited under the service client', async () => {
      await makeServiceClient(t.db, A.tenantId, 'svc-held', HOLDER);
      const token = await api.token({ tenantId: A.tenantId, clientId: 'svc-held' });
      const res = await fetch(url('/v1/search/held'), {
        method: 'POST',
        headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' },
        body: JSON.stringify({ entity_type: 'contact', name: 'quillfen' }),
      });
      expect(res.status).toBe(200);
      expect((await res.json()).data.map((r: { id: string }) => r.id)).toEqual([ids.held]);
      const last = await t.db.withTenant(
        A.tenantId,
        async (tx) =>
          (
            await sql<{ actor_type: string; data: Record<string, unknown> }>`
            select actor_type, data from platform.audit_log where action = 'search.held_read'
            order by id desc limit 1`.execute(tx.db)
          ).rows[0],
      );
      expect(last).toEqual({ actor_type: 'service_client', data: { results: 1 } });
    });

    it('a service client without retention_hold.view is still 403 and writes no audit row', async () => {
      await makeServiceClient(t.db, A.tenantId, 'svc-plain', BASE);
      const token = await api.token({ tenantId: A.tenantId, clientId: 'svc-plain' });
      const before = (await heldAudits(A.tenantId)).length;
      const res = await fetch(url('/v1/search/held'), {
        method: 'POST',
        headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' },
        body: JSON.stringify({ entity_type: 'contact', name: 'quillfen' }),
      });
      expect(res.status).toBe(403);
      expect(await heldAudits(A.tenantId)).toHaveLength(before);
    });
  });

  it('the audit count is what was shown after the re-check, not what the index offered (isolation audit L1)', async () => {
    const stale = await newContact(holderA, { name: 'Stalehold Verrin', location_id: A.locationIds[0] });
    // an index row that still says held although the Contact has no hold
    await t.db.withTenant(A.tenantId, (tx) =>
      sql`update platform.search_entry set held = true where record_id = ${stale}`.execute(tx.db),
    );
    const before = (await heldAudits(A.tenantId)).length;
    const res = await post(holderA, '/v1/search/held', {
      entity_type: 'contact',
      name: 'stalehold',
      limit: 1,
    });
    const json = await res.json();
    expect(json).toEqual({ data: [], next_cursor: null });
    const after = await heldAudits(A.tenantId);
    expect(after).toHaveLength(before + 1);
    expect(after.at(-1)?.data).toEqual({ results: 0 });
  });

  it('writes exactly one search.held_read row per call, with the result count and no search text', async () => {
    const before = await heldAudits(A.tenantId);
    expect(await held(holderA, 'quillfen')).toEqual(['Heldora Quillfen']);
    const after = await heldAudits(A.tenantId);
    expect(after).toHaveLength(before.length + 1);
    const row = after.at(-1);
    expect(row).toMatchObject({ actor_id: A.adminMembershipId, data: { results: 1 } });
    expect(JSON.stringify(row)).not.toMatch(/quillfen|heldora/i);
    // a search that finds nothing is audited too
    expect(await held(holderA, 'nobodyhere')).toEqual([]);
    const third = await heldAudits(A.tenantId);
    expect(third).toHaveLength(before.length + 2);
    expect(third.at(-1)?.data).toEqual({ results: 0 });
    // and the search text never reaches a log line
    expect(logLines.join('\n')).not.toMatch(/quillfen|nobodyhere/i);
  });

  it("another tenant's held Contact never appears; each tenant's holder sees only its own", async () => {
    const a = await (
      await post(holderA, '/v1/search/held', { entity_type: 'contact', name: 'quillfen' })
    ).json();
    expect(a.data.map((r: { id: string }) => r.id)).toEqual([ids.held]);
    const b = await (
      await post(holderB, '/v1/search/held', { entity_type: 'contact', name: 'quillfen' })
    ).json();
    expect(b.data.map((r: { id: string }) => r.id)).toEqual([ids.heldB]);
    expect(await heldAudits(B.tenantId)).toHaveLength(1);
  });

  it('a released hold leaves the held search and returns to the ordinary one', async () => {
    const id = await newContact(holderA, { name: 'Releasa Moorvane', location_id: A.locationIds[0] });
    await hold(A.tenantId, A.adminMembershipId as string, id);
    expect(await held(holderA, 'releasa')).toEqual(['Releasa Moorvane']);
    await t.db.withTenant(A.tenantId, (tx) =>
      releaseContactHold(ctxOf(tx, A.adminMembershipId as string), id, 'resolved'),
    );
    expect(await held(holderA, 'releasa')).toEqual([]);
    expect(await ordinary(holderA, 'releasa')).toEqual(['Releasa Moorvane']);
  });

  it('a stale index row that says held, with no open hold, is filtered by the route itself', async () => {
    const id = await newContact(holderA, { name: 'Stalemark Pendry', location_id: A.locationIds[0] });
    await t.db.withTenant(A.tenantId, (tx) =>
      tx.db.updateTable('platform.search_entry').set({ held: true }).where('record_id', '=', id).execute(),
    );
    expect(await held(holderA, 'stalemark')).toEqual([]);
  });

  it('refusals carry a fixed field and code and never echo the text', async () => {
    const short = await post(holderA, '/v1/search/held', { entity_type: 'contact', name: 'q' });
    expect(short.status).toBe(400);
    const body = await short.json();
    expect(body.errors).toEqual([{ field: 'name', code: 'too_short' }]);
    const other = await post(holderA, '/v1/search/held', { entity_type: 'zebrafind', name: 'heldora' });
    expect(other.status).toBe(400);
    expect(JSON.stringify(await other.json())).not.toMatch(/zebrafind|heldora/);
    const noName = await post(holderA, '/v1/search/held', { entity_type: 'contact' });
    expect(noName.status).toBe(400);
  });
});

describe('the erasure review list', () => {
  const keys = fingerprintKeys(randomBytes(32));
  const grants = new Grants(
    ['locations.view', 'contacts.view', 'retention_hold.view', 'retention.manage'].map((permission) => ({
      permission,
      scope: { type: 'tenant' as const },
    })),
  );

  it('lists a record whose free text mentions the erased name, never the erased record or another tenant', async () => {
    const loc = A.locationIds[0] as string;
    const target = await t.db.withTenant(A.tenantId, (tx) =>
      createContact(ctxOf(tx, A.adminMembershipId as string), { name: 'Tarvinia Bexley', locationId: loc }),
    );
    const note = uuidv7();
    const unrelated = uuidv7();
    const particleOnly = uuidv7();
    const otherTenant = uuidv7();
    await t.db.withTenant(A.tenantId, async (tx) => {
      // only the free text names the person; the record's own name is someone else
      await writeSearchRow(tx, api.clock, {
        entityType: 'note',
        recordId: note,
        tier: 'normal',
        nameKeys: ['Visit summary'],
        text: 'Referred by Tarvinia last spring',
        locationIds: [loc],
      });
      await writeSearchRow(tx, api.clock, {
        entityType: 'note',
        recordId: unrelated,
        tier: 'normal',
        nameKeys: ['Visit summary'],
        text: 'No mention of anyone here',
        locationIds: [loc],
      });
      await writeSearchRow(tx, api.clock, {
        entityType: 'note',
        recordId: particleOnly,
        tier: 'normal',
        nameKeys: ['Visit summary'],
        text: 'al bin abu',
        locationIds: [loc],
      });
    });
    await t.db.withTenant(B.tenantId, (tx) =>
      writeSearchRow(tx, api.clock, {
        entityType: 'note',
        recordId: otherTenant,
        tier: 'normal',
        nameKeys: ['Visit summary'],
        text: 'Referred by Tarvinia Bexley',
        locationIds: [B.locationIds[0] as string],
      }),
    );
    const done = await t.db.withTenant(A.tenantId, (tx) =>
      eraseContact(ctxOf(tx, A.adminMembershipId as string), target.id, { keys, grants }),
    );
    expect(done.reviewRecordIds).toEqual([{ recordId: note, entityType: 'note' }]);
    expect(done.reviewTruncated).toBe(false);
    // the sweep only lists: the note's row is unchanged
    const row = await t.db.withTenant(A.tenantId, (tx) =>
      tx.db
        .selectFrom('platform.search_entry')
        .select('trigram_text')
        .where('record_id', '=', note)
        .executeTakeFirstOrThrow(),
    );
    expect(row.trigram_text).toBe('referred by tarvinia last spring');
    // the person is not found afterwards
    expect(await ordinary(holderA, 'tarvinia')).toEqual([]);
    // the other tenant's sweep sees its own note, never tenant A's
    const inB = await t.db.withTenant(B.tenantId, (tx) =>
      nameSweep(tx, viewerFor(grants, 'contacts.view'), ['Tarvinia Bexley']),
    );
    expect(inB).toEqual([{ recordId: otherTenant, entityType: 'note' }]);
  });
});

describe('the erasure name sweep reads protected words only with the permission (isolation audit M1)', () => {
  const grantsOf = (...perms: string[]) =>
    new Grants(
      ['locations.view', 'contacts.view', 'retention_hold.view', ...perms].map((permission) => ({
        permission,
        scope: { type: 'tenant' as const },
      })),
    );
  const loc = () => A.locationIds[0] as string;
  const sweep = (g: Grants, names: string[]) =>
    t.db.withTenant(A.tenantId, (tx) => nameSweepReview(tx, viewerFor(g, 'contacts.view'), names));
  const note = async (text: string, tier: 'normal' | 'health' = 'health') => {
    const id = uuidv7();
    await t.db.withTenant(A.tenantId, (tx) =>
      writeSearchRow(tx, api.clock, {
        entityType: 'note',
        recordId: id,
        tier,
        nameKeys: ['Visit summary'],
        text,
        locationIds: [loc()],
      }),
    );
    return id;
  };

  it('a clinical-only note that mentions the name is not listed for an eraser without clinical_record.view', async () => {
    const clinical = await note(protectedText('clinical_record.view', 'Quentavia Marsh seen on Tuesday'));
    const health = await note(protectedText('health_data.view', 'Quentavia Marsh allergy'));
    const plain = await note('Quentavia Marsh referred by a friend', 'normal');
    const onlyHealth = await sweep(grantsOf('health_data.view'), ['Quentavia Marsh']);
    const ids = onlyHealth.records.map((r) => r.recordId);
    expect(ids).toContain(health);
    expect(ids).toContain(plain);
    expect(ids).not.toContain(clinical);
    const both = await sweep(grantsOf('health_data.view', 'clinical_record.view'), ['Quentavia Marsh']);
    expect(both.records.map((r) => r.recordId)).toContain(clinical);
  });

  it('a short name word does not match inside a permission tag ("li" in "clinical")', async () => {
    const tagged = await note(protectedText('clinical_record.view', 'wound dressing changed'));
    const found = await sweep(grantsOf('health_data.view'), ['Li Zorvenna']);
    expect(found.records.map((r) => r.recordId)).not.toContain(tagged);
  });

  it('says the list is incomplete FOR THIS READER when a tier is out of their reach (M8-12 review M2)', async () => {
    // The gap this closes: the sweep silently left out protected text the eraser may not read, so a narrow eraser
    // saw a short list and had no way to know it was short. The answer now says so - from the reader's own grants
    // alone, so it never reveals that a hidden mention exists.
    const narrow = await sweep(grantsOf('health_data.view'), ['Quentavia Marsh']);
    expect(narrow.limited).toBe(true); // no clinical_record.view, so clinical text cannot be read
    const noSensitive = await sweep(grantsOf('health_data.view', 'clinical_record.view'), [
      'Quentavia Marsh',
    ]);
    expect(noSensitive.limited).toBe(true); // still no sensitive_data.view
    const full = await sweep(grantsOf('health_data.view', 'clinical_record.view', 'sensitive_data.view'), [
      'Quentavia Marsh',
    ]);
    expect(full.limited).toBe(false);
    // it is about the reader, not about the data: the same full reader asking about a name nobody mentions is not
    // "limited" either, so the flag can never be read as "something is hidden here"
    const nothing = await sweep(grantsOf('health_data.view', 'clinical_record.view', 'sensitive_data.view'), [
      'Nobodius Vanterre',
    ]);
    expect({ limited: nothing.limited, records: nothing.records }).toEqual({ limited: false, records: [] });
  });

  it('all three tiers open is NOT a complete list: the health tier opens on either health permission', async () => {
    // Found by the isolation audit of 2026-12-05 (medium M-1), and it is the same "silently short list" the whole
    // notice exists to prevent. `visibleTiers` opens the health tier on health_data.view OR clinical_record.view,
    // but each health word is STORED under one of them, so an eraser holding sensitive + health_data has all three
    // tiers and used to be told the list was complete, while every clinical note that named the person was left
    // out of it without a word. The tier count is the wrong question; the permissions the words are stored under
    // are the right one.
    const clinical = await note(protectedText('clinical_record.view', 'Quentavia Marsh seen on Tuesday'));
    const healthNote = await note(protectedText('health_data.view', 'Quentavia Marsh allergy'));

    const noClinical = await sweep(grantsOf('sensitive_data.view', 'health_data.view'), ['Quentavia Marsh']);
    expect(noClinical.records.map((r) => r.recordId)).not.toContain(clinical); // cannot read it
    expect(noClinical.limited).toBe(true); // and is told so

    // the mirror case: the other health permission, missing the first
    const noHealth = await sweep(grantsOf('sensitive_data.view', 'clinical_record.view'), [
      'Quentavia Marsh',
    ]);
    expect(noHealth.records.map((r) => r.recordId)).not.toContain(healthNote);
    expect(noHealth.limited).toBe(true);

    // and the full set is still the only one told the list is complete
    const full = await sweep(grantsOf('sensitive_data.view', 'health_data.view', 'clinical_record.view'), [
      'Quentavia Marsh',
    ]);
    expect(full.records.map((r) => r.recordId)).toEqual(expect.arrayContaining([clinical, healthNote]));
    expect(full.limited).toBe(false);
  });

  it('a Location-scoped eraser is told the same, because records at other Locations are out of reach', async () => {
    const scoped = new Grants([
      { permission: 'retention_hold.view', scope: { type: 'tenant' as const } },
      { permission: 'sensitive_data.view', scope: { type: 'tenant' as const } },
      { permission: 'health_data.view', scope: { type: 'tenant' as const } },
      { permission: 'clinical_record.view', scope: { type: 'tenant' as const } },
      { permission: 'contacts.view', scope: { type: 'location' as const, locationId: loc() } },
    ]);
    const out = await t.db.withTenant(A.tenantId, (tx) =>
      nameSweepReview(tx, viewerFor(scoped, 'contacts.view'), ['Quentavia Marsh']),
    );
    expect(out.limited).toBe(true);
  });

  it('says so when the list was cut at the page size instead of stopping silently', async () => {
    for (let n = 0; n < 51; n++) await note('Brevendra Salk came in', 'normal');
    const big = await sweep(grantsOf(), ['Brevendra Salk']);
    expect(big.records).toHaveLength(50);
    expect(big.truncated).toBe(true);
    const small = await sweep(grantsOf(), ['Quentavia Marsh']);
    expect(small.truncated).toBe(false);
  });
});

describe('the erasure review list does not spend its slots on the erased chain itself (isolation audit L-a)', () => {
  const keys = fingerprintKeys(randomBytes(32));
  const grants = new Grants(
    ['locations.view', 'contacts.view', 'retention_hold.view', 'retention.manage'].map((permission) => ({
      permission,
      scope: { type: 'tenant' as const },
    })),
  );

  it('the erased Contact leaves all 50 slots to other records', async () => {
    const loc = A.locationIds[0] as string;
    // the erased Contacts are created first, so their ids sort first and would take the first slots
    const target = await t.db.withTenant(A.tenantId, (tx) =>
      createContact(ctxOf(tx, A.adminMembershipId as string), { name: 'Zandrevik Holm', locationId: loc }),
    );
    const notes: string[] = [];
    await t.db.withTenant(A.tenantId, async (tx) => {
      for (let n = 0; n < 50; n++) {
        const id = uuidv7();
        notes.push(id);
        await writeSearchRow(tx, api.clock, {
          entityType: 'note',
          recordId: id,
          tier: 'normal',
          nameKeys: ['Visit summary'],
          text: 'Referred by Zandrevik last spring',
          locationIds: [loc],
        });
      }
    });
    const done = await t.db.withTenant(A.tenantId, (tx) =>
      eraseContact(ctxOf(tx, A.adminMembershipId as string), target.id, { keys, grants }),
    );
    expect(done.reviewRecordIds.map((r) => r.recordId).sort()).toEqual([...notes].sort());
    expect(done.reviewTruncated).toBe(false);
  });
});

/** a Membership whose grants are tenant-wide (`perms`) and/or in given Locations (`at`) */
async function memberWith(
  perms: string[],
  at: { locationId: string; perms: string[] }[] = [],
): Promise<string> {
  const identityId = uuidv7();
  await t.db.withPlatform(async (tx) => {
    await tx.db
      .insertInto('iam.identity')
      .values({ id: identityId, issuer: 'https://id.test.invalid/realms/crm', subject: `s-${identityId}` })
      .execute();
  });
  const membershipId = await t.db.withTenant(A.tenantId, async (tx) => {
    const row = await tx.db
      .insertInto('iam.membership')
      .values({ identity_id: identityId })
      .returning('id')
      .executeTakeFirstOrThrow();
    return row.id;
  });
  for (const g of at)
    await grantPermissions(t.db, A.tenantId, { kind: 'membership', id: membershipId }, g.perms, g.locationId);
  return makeSession(t.db, A.tenantId, membershipId, api.clock.now(), perms);
}
