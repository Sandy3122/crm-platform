// Saved views API (M1-15; PADR-036:52, 004:164, 053:296-297): a name and a filter spec only, never
// materialized rows. A private view is seen only by its owner; a shared one is seen by anyone in the tenant but
// always runs under the VIEWER's own permissions and field visibility when its filters are used against the
// list route it names -- never the creator's. Isolation per tenant and per user. Synthetic data only.
import { readFileSync } from 'node:fs';
import { Ajv2020 } from 'ajv/dist/2020.js';
import addFormatsModule from 'ajv-formats';
import yaml from 'js-yaml';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { registerContactPermissions, registerContactRoutes } from '../src/modules/contact/index.ts';
import { registerInquiryPermissions, registerInquiryRoutes } from '../src/modules/inquiry/index.ts';
import { TestClock } from '../src/platform/clock/index.ts';
import { feedSequencerKind } from '../src/platform/feed/index.ts';
import { type Actor, createFieldDefinition } from '../src/platform/fields/index.ts';
import { idempotencyExpireKind } from '../src/platform/http/idempotency.ts';
import { uuidv7 } from '../src/platform/ids.ts';
import { platformPermissions } from '../src/platform/policy/index.ts';
import { registerSavedViewRoutes, type SavedViewSchemas } from '../src/platform/views/index.ts';
import { WorkRegistry } from '../src/platform/work/index.ts';
import { type ApiHarness, capture, makeSession, stable, startApi, withSession } from './support/api.ts';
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
const clock = new TestClock('2026-11-09T08:00:00Z');
const registry = new WorkRegistry();
const permissions = registerInquiryPermissions(registerContactPermissions(platformPermissions()));
const CONTACTS = ['locations.view', 'contacts.view', 'contacts.manage'];
const INQUIRIES = ['inquiries.view', 'inquiries.manage'];
const SCHEMAS: SavedViewSchemas = {
  contact: { viewPermission: 'contacts.view', keys: {} },
  company: { viewPermission: 'companies.view', keys: {} },
  inquiry: { viewPermission: 'inquiries.view', keys: { outcome: ['open', 'won', 'lost'] } },
  task: { viewPermission: 'tasks.view', keys: {} },
  deal: { viewPermission: 'deals.view', keys: {} },
  conversation: { viewPermission: 'conversations.view', keys: {} },
};

const spec = yaml.load(readFileSync('api/openapi.yaml', 'utf8')) as {
  components: { schemas: Record<string, Record<string, unknown>> };
};
const addFormats = addFormatsModule as unknown as typeof addFormatsModule.default;
const ajv = addFormats(new Ajv2020({ strict: false }));
const validate = (name: string, value: unknown) => {
  const ok = ajv.compile({ ...spec.components.schemas[name], components: spec.components })(value);
  if (!ok) throw new Error(`${name} invalid`);
};

async function member(tenantId: string, perms: string[]): Promise<{ cookie: string; membershipId: string }> {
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
  return { cookie: await makeSession(t.db, tenantId, membershipId, api.clock.now(), perms), membershipId };
}

beforeAll(async () => {
  t = await createTestDb();
  registry.register(idempotencyExpireKind(clock, () => registry));
  registry.register(feedSequencerKind(clock, () => registry));
  api = await startApi(t.db, clock, {
    registry,
    permissions,
    configure: (server) => {
      registerContactRoutes(server.app, server.pipeline, { clock, registry, permissions });
      registerInquiryRoutes(server.app, server.pipeline, { clock, registry, permissions } as never);
      registerSavedViewRoutes(server.app, server.pipeline, { clock, permissions, schemas: SCHEMAS });
    },
  });
  A = await makeTenant(t.db, 'Saved Views A', 'AE');
  B = await makeTenant(t.db, 'Saved Views B', 'IN');
});
afterAll(async () => {
  await api?.stop();
  await t?.dispose();
});

const url = (path: string) => `${api.base}${path}`;
const send = (
  method: string,
  cookie: string,
  path: string,
  body?: unknown,
  extra: Record<string, string> = {},
) =>
  fetch(url(path), {
    method,
    ...withSession(cookie, {
      ...(body === undefined ? {} : { 'content-type': 'application/json' }),
      'idempotency-key': uuidv7(),
      ...extra,
    }),
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    redirect: 'manual',
  });
const post = (cookie: string, path: string, body: unknown = {}) => send('POST', cookie, path, body);
/** the whole answer to a write: status, headers (apart from Date and X-Correlation-Id) and body */
const whole = async (res: Response) =>
  stable({ status: res.status, headers: [...res.headers.entries()], body: await res.text() });
/** a PATCH and a DELETE of a view id must answer a hidden, unknown and malformed id byte-identically */
async function sameWrites(cookie: string, hiddenId: string) {
  for (const [method, body] of [
    ['PATCH', { name: 'Hijacked' }],
    ['DELETE', undefined],
  ] as const) {
    const go = (id: string) => send(method, cookie, `/v1/saved-views/${id}`, body, { 'if-match': '"1"' });
    const hidden = await whole(await go(hiddenId));
    const unknown = await whole(await go(uuidv7()));
    const malformed = await whole(await go('not-a-uuid'));
    expect(hidden.status, method).toBe(404);
    expect(hidden, method).toEqual(unknown);
    expect(malformed, method).toEqual(unknown);
  }
}
const read = (cookie: string, path: string) =>
  fetch(url(path), { ...withSession(cookie), redirect: 'manual' });

describe('create, read, isolation (tenant and user)', () => {
  it('a private view is seen only by its owner; a cross-tenant or unknown id answers the same 404', async () => {
    const owner = await member(A.tenantId, [...CONTACTS, ...INQUIRIES]);
    const other = await member(A.tenantId, [...CONTACTS, ...INQUIRIES]);
    const cookieB = (await member(B.tenantId, [...CONTACTS, ...INQUIRIES])).cookie;

    const created = await post(owner.cookie, '/v1/saved-views', {
      entity_type: 'inquiry',
      name: 'My open leads',
      filters: { outcome: 'open' },
    });
    expect(created.status).toBe(201);
    const view = await created.json();
    validate('SavedView', view);
    expect(view).toMatchObject({
      entity_type: 'inquiry',
      owner_member_id: owner.membershipId,
      name: 'My open leads',
      filters: { outcome: 'open' },
      shared: false,
      version: 1,
    });

    const seenByOwner = await read(owner.cookie, `/v1/saved-views/${view.id}`);
    expect(seenByOwner.status).toBe(200);
    expect(seenByOwner.headers.get('etag')).toBe('"1"');

    const hiddenFromOther = await capture(url(`/v1/saved-views/${view.id}`), withSession(other.cookie));
    const unknown = await capture(url(`/v1/saved-views/${uuidv7()}`), withSession(other.cookie));
    const malformed = await capture(url('/v1/saved-views/not-a-uuid'), withSession(other.cookie));
    expect(hiddenFromOther.status).toBe(404);
    expect(stable(hiddenFromOther)).toEqual(stable(unknown));
    expect(stable(malformed)).toEqual(stable(unknown));

    // another tenant: byte-identical 404, and the list never includes it
    const crossTenant = await capture(url(`/v1/saved-views/${view.id}`), withSession(cookieB));
    expect(stable(crossTenant)).toEqual(stable(unknown));
    const listB = await (await read(cookieB, '/v1/saved-views?entity_type=inquiry')).json();
    expect(listB.data).toEqual([]);

    const listOwner = await (await read(owner.cookie, '/v1/saved-views?entity_type=inquiry')).json();
    expect(listOwner.data.map((v: { id: string }) => v.id)).toContain(view.id);
    const listOther = await (await read(other.cookie, '/v1/saved-views?entity_type=inquiry')).json();
    expect(listOther.data.map((v: { id: string }) => v.id)).not.toContain(view.id);
  });

  it('sharing makes it visible to another user in the tenant, but only the owner can change or delete it', async () => {
    const owner = await member(A.tenantId, [...CONTACTS, ...INQUIRIES]);
    const other = await member(A.tenantId, [...CONTACTS, ...INQUIRIES]);
    const created = await post(owner.cookie, '/v1/saved-views', {
      entity_type: 'inquiry',
      name: 'Team queue',
      filters: { outcome: 'open' },
    });
    const view = await created.json();

    expect((await read(other.cookie, `/v1/saved-views/${view.id}`)).status).toBe(404);

    const shared = await send(
      'PATCH',
      owner.cookie,
      `/v1/saved-views/${view.id}`,
      { shared: true },
      { 'if-match': '"1"' },
    );
    expect(shared.status).toBe(200);
    const sharedView = await shared.json();
    expect(sharedView).toMatchObject({ shared: true, version: 2 });

    const nowVisible = await read(other.cookie, `/v1/saved-views/${view.id}`);
    expect(nowVisible.status).toBe(200);
    expect(await nowVisible.json()).toMatchObject({ id: view.id, filters: { outcome: 'open' } });

    // a non-owner cannot change or delete a shared view: it answers like an unknown one, never 403
    const otherPatch = await send(
      'PATCH',
      other.cookie,
      `/v1/saved-views/${view.id}`,
      { name: 'Hijacked' },
      { 'if-match': '"2"' },
    );
    expect(otherPatch.status).toBe(404);
    const otherDelete = await send('DELETE', other.cookie, `/v1/saved-views/${view.id}`);
    expect(otherDelete.status).toBe(404);
    await sameWrites(other.cookie, view.id);

    // stale If-Match: 412 with the current ETag; missing If-Match: 428
    const stale = await send(
      'PATCH',
      owner.cookie,
      `/v1/saved-views/${view.id}`,
      { name: 'x' },
      { 'if-match': '"1"' },
    );
    expect(stale.status).toBe(412);
    expect(stale.headers.get('etag')).toBe('"2"');
    expect((await send('PATCH', owner.cookie, `/v1/saved-views/${view.id}`, { name: 'x' })).status).toBe(428);

    const deleted = await send('DELETE', owner.cookie, `/v1/saved-views/${view.id}`);
    expect(deleted.status).toBe(200);
    expect(await deleted.json()).toEqual({ id: view.id });
    expect((await read(owner.cookie, `/v1/saved-views/${view.id}`)).status).toBe(404);
  });

  it("another tenant's saved view cannot be read, changed or deleted, and listing or creating needs that entity's own view permission", async () => {
    const owner = await member(A.tenantId, [...CONTACTS, ...INQUIRIES]);
    const created = await post(owner.cookie, '/v1/saved-views', {
      entity_type: 'inquiry',
      name: 'Cross-tenant target',
      filters: { outcome: 'open' },
      shared: true,
    });
    const view = await created.json();
    const cookieB = (await member(B.tenantId, [...CONTACTS, ...INQUIRIES])).cookie;

    expect((await read(cookieB, `/v1/saved-views/${view.id}`)).status).toBe(404);
    const patchB = await send(
      'PATCH',
      cookieB,
      `/v1/saved-views/${view.id}`,
      { name: 'Hijacked from B' },
      { 'if-match': '"1"' },
    );
    expect(patchB.status).toBe(404);
    expect((await send('DELETE', cookieB, `/v1/saved-views/${view.id}`)).status).toBe(404);
    await sameWrites(cookieB, view.id);
    // the control: tenant B changes and removes a view of its own on the same routes
    const own = await (
      await post(cookieB, '/v1/saved-views', {
        entity_type: 'inquiry',
        name: 'B own',
        filters: { outcome: 'open' },
      })
    ).json();
    expect(
      (
        await send(
          'PATCH',
          cookieB,
          `/v1/saved-views/${own.id}`,
          { name: 'B renamed' },
          { 'if-match': '"1"' },
        )
      ).status,
    ).toBe(200);
    expect((await send('DELETE', cookieB, `/v1/saved-views/${own.id}`)).status).toBe(200);
    // the view in A is untouched
    expect((await read(owner.cookie, `/v1/saved-views/${view.id}`)).status).toBe(200);

    // no inquiries.view at all: forbidden to list or create for that entity type, not merely an empty list
    const noPermission = await member(A.tenantId, CONTACTS);
    expect((await read(noPermission.cookie, '/v1/saved-views?entity_type=inquiry')).status).toBe(403);
    expect(
      (
        await post(noPermission.cookie, '/v1/saved-views', {
          entity_type: 'inquiry',
          name: 'Should be refused',
        })
      ).status,
    ).toBe(403);
  });
});

describe('duplicate name (unique per owner, entity type)', () => {
  it('is a 400, never a raw constraint-violation 500', async () => {
    const owner = await member(A.tenantId, [...CONTACTS, ...INQUIRIES]);
    const first = await post(owner.cookie, '/v1/saved-views', {
      entity_type: 'inquiry',
      name: 'Same name',
      filters: { outcome: 'open' },
    });
    expect(first.status).toBe(201);
    const second = await post(owner.cookie, '/v1/saved-views', {
      entity_type: 'inquiry',
      name: 'Same name',
      filters: { outcome: 'won' },
    });
    expect(second.status).toBe(400);
  });
});

describe('field validation at save time (PADR-004:165, fail closed)', () => {
  it('an unknown or non-filterable field_id is refused at save time, never a silently narrowed view', async () => {
    const owner = await member(A.tenantId, [...CONTACTS, ...INQUIRIES]);
    const unknown = await post(owner.cookie, '/v1/saved-views', {
      entity_type: 'inquiry',
      name: 'Bad field',
      filters: { field_id: uuidv7(), eq: 'x' },
    });
    expect(unknown.status).toBe(400);

    const actor: Actor = { actorType: 'system', actorId: null, correlationId: uuidv7() };
    const notFilterable = await t.db.withTenant(A.tenantId, (tx) =>
      createFieldDefinition(tx, clock, permissions, actor, {
        entityType: 'inquiry',
        key: 'note_only',
        label: 'Note only',
        type: 'text',
        permission: 'inquiries.view',
        filterable: false,
      }),
    );
    const refused = await post(owner.cookie, '/v1/saved-views', {
      entity_type: 'inquiry',
      name: 'Bad field 2',
      filters: { field_id: notFilterable.id, eq: 'x' },
    });
    expect(refused.status).toBe(400);
  });

  it('a saved field_id filter is never looser than what the list route will actually run', async () => {
    const owner = await member(A.tenantId, [...CONTACTS, ...INQUIRIES]);
    const actor: Actor = { actorType: 'system', actorId: null, correlationId: uuidv7() };
    const def = await t.db.withTenant(A.tenantId, (tx) =>
      createFieldDefinition(tx, clock, permissions, actor, {
        entityType: 'inquiry',
        key: 'band',
        label: 'Band',
        type: 'choice',
        permission: 'inquiries.view',
        filterable: true,
        options: [{ label: 'A' }, { label: 'B' }],
      }),
    );
    const bandId = def.options[0]?.id as string;
    // field_id with no operator at all: the route would refuse this (bad_request), so saving it is refused too
    expect(
      (
        await post(owner.cookie, '/v1/saved-views', {
          entity_type: 'inquiry',
          name: 'No op',
          filters: { field_id: def.id },
        })
      ).status,
    ).toBe(400);
    // field_id combined with a built-in key: the route refuses this combination too
    expect(
      (
        await post(owner.cookie, '/v1/saved-views', {
          entity_type: 'inquiry',
          name: 'Mixed',
          filters: { field_id: def.id, eq: bandId, outcome: 'open' },
        })
      ).status,
    ).toBe(400);
    // gte/lte on a choice field: no ordering over option ids means anything
    expect(
      (
        await post(owner.cookie, '/v1/saved-views', {
          entity_type: 'inquiry',
          name: 'Ordered choice',
          filters: { field_id: def.id, gte: bandId },
        })
      ).status,
    ).toBe(400);
  });
});

describe("shared view runs under the viewer's own permissions (criterion 1)", () => {
  it("a view shared by one user is executed with the viewing user's own permitted rows and fields, never the creator's, and is hidden from a viewer who cannot read its field", async () => {
    const actor: Actor = { actorType: 'system', actorId: null, correlationId: uuidv7() };
    const def = await t.db.withTenant(A.tenantId, (tx) =>
      createFieldDefinition(tx, clock, permissions, actor, {
        entityType: 'inquiry',
        key: 'triage',
        label: 'Triage',
        type: 'choice',
        permission: 'health_data.view',
        classification: 'health',
        filterable: true,
        options: [{ label: 'Red' }, { label: 'Green' }],
      }),
    );
    const red = def.options.find((o) => o.label === 'Red')?.id as string;
    const creator = await member(A.tenantId, [...CONTACTS, ...INQUIRIES, 'health_data.view']);
    const seer = await member(A.tenantId, [...CONTACTS, 'inquiries.view', 'health_data.view']);
    const blind = await member(A.tenantId, [...CONTACTS, 'inquiries.view']);

    const contactRes = await post(creator.cookie, '/v1/contacts', {
      name: 'Saved View Lead Pelennor',
      location_id: A.locationIds[0],
    });
    const contactId = (await contactRes.json()).id as string;
    const inqRes = await post(creator.cookie, '/v1/inquiries', {
      contact_id: contactId,
      location_id: A.locationIds[0],
      custom_fields: { triage: red },
    });
    const inquiryId = (await inqRes.json()).id as string;

    const view = await (
      await post(creator.cookie, '/v1/saved-views', {
        entity_type: 'inquiry',
        name: 'Red triage',
        filters: { field_id: def.id, eq: red },
        shared: true,
      })
    ).json();

    // the creator stored the filter spec; the SEER runs it with their own permission and sees it
    const stored = await (await read(seer.cookie, `/v1/saved-views/${view.id}`)).json();
    const run = async (cookie: string) =>
      read(cookie, `/v1/inquiries?field_id=${stored.filters.field_id}&eq=${stored.filters.eq}`);

    const bySeer = await (await run(seer.cookie)).json();
    expect(bySeer.data.map((i: { id: string }) => i.id)).toEqual([inquiryId]);
    const listBySeer = await (await read(seer.cookie, '/v1/saved-views?entity_type=inquiry')).json();
    expect(listBySeer.data.map((v: { id: string }) => v.id)).toContain(view.id);

    // BLIND has inquiries.view but not health_data.view: the shared view is hidden from them entirely (never
    // a 403 or a redacted filter, either of which would still confirm the field exists to them)
    expect((await read(blind.cookie, `/v1/saved-views/${view.id}`)).status).toBe(404);
    const listByBlind = await (await read(blind.cookie, '/v1/saved-views?entity_type=inquiry')).json();
    expect(listByBlind.data.map((v: { id: string }) => v.id)).not.toContain(view.id);
    // and running the filter directly (as if BLIND had somehow learned it) is refused, never silently emptied
    const byBlind = await run(blind.cookie);
    expect(byBlind.status).toBe(403);
    expect((await byBlind.json()).code).toBe('filter_not_permitted');
  });
});
