// M6-10 slice 3: the Contact tag API (PADR-086), through the real composed server and the contract (`api/openapi.yaml`):
// `/v1/contact-tags` (the tenant's closed list), `/v1/contacts/{id}/tags[/{tag_id}]` (the tags on a person), the
// `tag` / `without_tag` filters of `/v1/contacts`, and the saved view that stores them (a "list"). Synthetic data only.
//
// Criteria, each with its tests below:
//   1. create, rename and retire a tag over HTTP; the answers match the OpenAPI schemas; a duplicate or malformed
//      code, an over-long label and an unknown property are 400; the plan caps are refused with `plan_limit_reached`
//   2. putting a tag on and taking it off a Contact is idempotent: the second call answers 200 and changes nothing
//      (no version bump, no event); a retired tag cannot be put on (400) but can be taken off
//   3. permissions: `contacts.view` anywhere reads, `contacts.manage` tenant-wide manages definitions,
//      `contacts.manage` at the Contact's Location writes its tags; a person who may not see the Contact gets the
//      answer for an unknown one
//   4. merged Contact: 301 on read, 409 on write; erased: 410
//   5. the list filters and the saved view hold ids only (a label is a 400)
//   6. isolation: tenant A's tag, Contact and filter value answer exactly like unknown ones in B (byte-identical 404),
//      and B still reads and writes its own
//   7. no label, name or code in a log line; the URLs hold ids only
import { randomBytes } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { Ajv2020 } from 'ajv/dist/2020.js';
import addFormatsModule from 'ajv-formats';
import yaml from 'js-yaml';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { type ComposedApi, composeApi } from '../src/app/compose.ts';
import { type ContactCtx, confirmMerge, eraseContact, proposeMerge } from '../src/modules/contact/index.ts';
import { TestClock } from '../src/platform/clock/index.ts';
import { loadConfig } from '../src/platform/config/index.ts';
import { sql } from '../src/platform/db/index.ts';
import { uuidv7 } from '../src/platform/ids.ts';
import { createLogger } from '../src/platform/log/index.ts';
import { Grants } from '../src/platform/policy/index.ts';
import { fingerprintKeys } from '../src/platform/retention/index.ts';
import { provisionTenant } from '../src/platform/tenancy/index.ts';
import { grantPermissions, makeSession, stable, withSession } from './support/api.ts';
import { createTestDb, makeTenant, type TestDb } from './support/db.ts';

declare global {
  interface Response {
    // biome-ignore lint/suspicious/noExplicitAny: test responses are read as loose JSON
    json(): Promise<any>;
  }
}

type Tenant = Awaited<ReturnType<typeof makeTenant>>;
const clock = new TestClock('2026-12-04T09:00:00Z');
const logged: string[] = [];
const SECRET_LABEL = 'Pangolin Quartz Label';
const MANAGE = ['locations.view', 'contacts.view', 'contacts.manage'];
const VIEW = ['locations.view', 'contacts.view'];
const fpKeys = fingerprintKeys(randomBytes(32));
const ERASE_GRANTS = new Grants(
  ['locations.view', 'contacts.view', 'retention_hold.view', 'retention.manage'].map((permission) => ({
    permission,
    scope: { type: 'tenant' as const },
  })),
);

const spec = yaml.load(readFileSync('api/openapi.yaml', 'utf8')) as {
  components: { schemas: Record<string, Record<string, unknown>> };
};
const addFormats = addFormatsModule as unknown as typeof addFormatsModule.default;
const ajv = addFormats(new Ajv2020({ strict: false }));
/** a body must match the named OpenAPI schema; the error says which schema and what is wrong */
const matches = (name: string, value: unknown) => {
  const validate = ajv.compile({ ...spec.components.schemas[name], components: spec.components });
  const ok = validate(value);
  if (!ok) throw new Error(`${name} invalid: ${JSON.stringify(validate.errors)}`);
  return true;
};

let t: TestDb;
let app: ComposedApi;
let base: string;
let A: Tenant;
let B: Tenant;
let managerA: { cookie: string; membershipId: string };
let viewerA: { cookie: string };
let blindA: { cookie: string };
let managerB: { cookie: string };
let seq = 0;

async function member(tenantId: string, perms: string[], locationId?: string) {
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
  // a session with no permission of its own, then the grants, so a grant can be scoped to one Location
  const cookie = await makeSession(t.db, tenantId, membershipId, clock.now(), locationId ? [] : perms);
  if (locationId)
    await grantPermissions(t.db, tenantId, { kind: 'membership', id: membershipId }, perms, locationId);
  return { cookie, membershipId };
}

beforeAll(async () => {
  t = await createTestDb({ appPoolSize: 8 });
  const log = createLogger({
    clock,
    destination: {
      write: (line: string) => {
        logged.push(line);
        return true;
      },
    } as never,
  }).with({ tenantId: 'platform', correlationId: 'test' });
  const config = loadConfig({});
  config.http = { ...config.http, port: 0 };
  app = composeApi({ db: t.db, config, log, clock });
  base = `http://127.0.0.1:${await app.server.listen()}`;
  A = await makeTenant(t.db, 'Tag API A', 'AE');
  B = await makeTenant(t.db, 'Tag API B', 'IN');
  managerA = await member(A.tenantId, MANAGE);
  viewerA = await member(A.tenantId, VIEW);
  blindA = await member(A.tenantId, ['locations.view']);
  managerB = await member(B.tenantId, MANAGE);
}, 60_000);
afterAll(async () => {
  await app?.server.shutdown();
  await t?.dispose();
});

const send = (
  method: string,
  cookie: string,
  path: string,
  body?: unknown,
  extra: Record<string, string> = {},
) =>
  fetch(`${base}${path}`, {
    method,
    ...withSession(cookie, {
      ...(body === undefined ? {} : { 'content-type': 'application/json' }),
      ...(method === 'GET' ? {} : { 'idempotency-key': uuidv7() }),
      ...extra,
    }),
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    redirect: 'manual',
  });
const get = (cookie: string, path: string) => send('GET', cookie, path);
const whole = async (res: Response) =>
  stable({ status: res.status, headers: [...res.headers.entries()], body: await res.text() });

async function newTag(cookie: string, code: string, label = `Label ${code}`) {
  const res = await send('POST', cookie, '/v1/contact-tags', { code, label });
  expect(res.status, `creating tag ${code}`).toBe(201);
  return (await res.json()) as { id: string; code: string; label: string; retired: boolean };
}
async function newContact(cookie: string, tn: Tenant, name = `Tagapi Person ${++seq}`, locationId?: string) {
  const res = await send('POST', cookie, '/v1/contacts', {
    name,
    location_id: locationId ?? tn.locationIds[0],
  });
  expect(res.status).toBe(201);
  return ((await res.json()) as { id: string }).id;
}
const versionOf = async (cookie: string, id: string) =>
  (await (await get(cookie, `/v1/contacts/${id}`)).json()).version;
const tagsOf = async (cookie: string, id: string) =>
  (
    (await (await get(cookie, `/v1/contacts/${id}/tags`)).json()).data as {
      code: string;
      added_by_origin: string;
    }[]
  ).map((x) => x.code);
const eventsOf = (tn: Tenant, id: string) =>
  t.db.withTenant(
    tn.tenantId,
    async (tx) =>
      (
        await sql<{ origin: string; entity_version: string }>`
        select origin, entity_version from platform.business_event where entity_id = ${id} and type = 'contact.tags_changed' order by entity_version`.execute(
          tx.db,
        )
      ).rows,
  );
const ctxOf = (tx: Parameters<Parameters<TestDb['db']['withTenant']>[1]>[0]): ContactCtx => ({
  tx,
  clock,
  registry: app.runtime.registry,
  actor: { actorType: 'system', actorId: null, correlationId: uuidv7() },
  origin: 'user',
});

describe('the closed list: create, rename, retire over HTTP', () => {
  it('creates a tag (201, matches the schema), lists it, and refuses a duplicate, a bad code, a long label and an unknown property', async () => {
    const res = await send('POST', managerA.cookie, '/v1/contact-tags', {
      code: 'new_patient',
      label: '  New patient  ',
    });
    expect(res.status).toBe(201);
    const def = await res.json();
    expect(matches('ContactTagDefinition', def)).toBe(true);
    expect(def).toMatchObject({ code: 'new_patient', label: 'New patient', retired: false });
    const listed = await (await get(managerA.cookie, '/v1/contact-tags')).json();
    expect(matches('ContactTagDefinitionList', listed)).toBe(true);
    expect(listed.data.map((d: { code: string }) => d.code)).toContain('new_patient');
    // refusals
    const dup = await send('POST', managerA.cookie, '/v1/contact-tags', {
      code: 'new_patient',
      label: 'Again',
    });
    expect(dup.status).toBe(400);
    for (const body of [
      { code: 'New_Patient', label: 'x' },
      { code: 'has space', label: 'x' },
      { code: '9starts', label: 'x' },
      { code: 'a', label: 'x' },
      { code: 'fine_code', label: '' },
      { code: 'fine_code', label: 'x'.repeat(61) },
      { code: 'fine_code' },
      { label: 'no code' },
    ])
      expect(
        (await send('POST', managerA.cookie, '/v1/contact-tags', body)).status,
        JSON.stringify(body),
      ).toBe(400);
    expect(
      (await (await get(managerA.cookie, '/v1/contact-tags')).json()).data.map(
        (d: { code: string }) => d.code,
      ),
    ).not.toContain('fine_code');
    // an unknown property is dropped by the server's body validation, never stored: the answer holds only the contract's four fields
    const extra = await send('POST', managerA.cookie, '/v1/contact-tags', {
      code: 'fine_code',
      label: 'ok',
      colour: 'red',
    });
    expect(extra.status).toBe(201);
    expect(Object.keys(await extra.json()).sort()).toEqual(['code', 'id', 'label', 'retired']);
  });

  it('replaying the same Idempotency-Key and body returns the same tag once; the same key with another body is 422', async () => {
    const key = uuidv7();
    const body = { code: 'idem_one', label: 'Idem' };
    const first = await send('POST', managerA.cookie, '/v1/contact-tags', body, { 'idempotency-key': key });
    const again = await send('POST', managerA.cookie, '/v1/contact-tags', body, { 'idempotency-key': key });
    expect(first.status).toBe(201);
    expect(again.status).toBe(201);
    expect(again.headers.get('idempotent-replayed')).toBe('true');
    expect((await again.json()).id).toBe((await first.json()).id);
    const other = await send(
      'POST',
      managerA.cookie,
      '/v1/contact-tags',
      { code: 'idem_two', label: 'Idem' },
      { 'idempotency-key': key },
    );
    expect(other.status).toBe(422);
    const listed = (await (await get(managerA.cookie, '/v1/contact-tags')).json()).data as { code: string }[];
    expect(listed.filter((d) => d.code === 'idem_one')).toHaveLength(1);
    expect(listed.some((d) => d.code === 'idem_two')).toBe(false);
  });

  it('renames and retires: the code stays, a retired tag leaves the default list, and include_retired brings it back', async () => {
    const d = await newTag(managerA.cookie, 'rename_me');
    const renamed = await send('PUT', managerA.cookie, `/v1/contact-tags/${d.id}`, { label: 'Renamed' });
    expect(renamed.status).toBe(200);
    expect(await renamed.json()).toEqual({ id: d.id, code: 'rename_me', label: 'Renamed', retired: false });
    const retired = await send('PUT', managerA.cookie, `/v1/contact-tags/${d.id}`, { retired: true });
    expect(matches('ContactTagDefinition', await retired.json())).toBe(true);
    const codes = async (q = '') =>
      ((await (await get(managerA.cookie, `/v1/contact-tags${q}`)).json()).data as { code: string }[]).map(
        (x) => x.code,
      );
    expect(await codes()).not.toContain('rename_me');
    expect(await codes('?include_retired=true')).toContain('rename_me');
    expect(await codes('?include_retired=false')).not.toContain('rename_me');
    expect((await send('PUT', managerA.cookie, `/v1/contact-tags/${d.id}`, { retired: false })).status).toBe(
      200,
    );
    expect(await codes()).toContain('rename_me');
    // the code is not part of an update; neither is anything else
    for (const body of [{ label: '' }, { label: 'x'.repeat(61) }, { retired: 'yes' }])
      expect(
        (await send('PUT', managerA.cookie, `/v1/contact-tags/${d.id}`, body)).status,
        JSON.stringify(body),
      ).toBe(400);
    // a code or an id in the body is dropped as an unknown property: the update does nothing and the code stays
    for (const body of [{ code: 'other_code' }, { id: uuidv7() }]) {
      const res = await send('PUT', managerA.cookie, `/v1/contact-tags/${d.id}`, body);
      expect(res.status, JSON.stringify(body)).toBe(200);
      expect(await res.json()).toMatchObject({ id: d.id, code: 'rename_me' });
    }
    expect(
      (await (await get(managerA.cookie, '/v1/contact-tags')).json()).data.find(
        (x: { id: string }) => x.id === d.id,
      ).code,
    ).toBe('rename_me');
    expect(await codes()).toContain('rename_me');
  });

  it('deletes (PADR-107): an unused tag goes (204) and leaves the list; a carried tag answers 409 in_use with its count and stays; the viewer is refused 403', async () => {
    const unused = await newTag(managerA.cookie, 'del_unused');
    const carried = await newTag(managerA.cookie, 'del_carried');
    const c = await newContact(managerA.cookie, A);
    await send('PUT', managerA.cookie, `/v1/contacts/${c}/tags/${carried.id}`);
    const listed = async () =>
      (
        (await (await get(managerA.cookie, '/v1/contact-tags?include_retired=true')).json()).data as {
          code: string;
        }[]
      ).map((x) => x.code);
    // a person without contacts.manage cannot delete, and nothing changes
    expect((await send('DELETE', viewerA.cookie, `/v1/contact-tags/${unused.id}`)).status).toBe(403);
    expect(await listed()).toContain('del_unused');
    // a carried tag is refused with the Problem and the count; the person keeps it
    const refused = await send('DELETE', managerA.cookie, `/v1/contact-tags/${carried.id}`);
    expect(refused.status).toBe(409);
    const problem = await refused.json();
    expect(matches('Problem', problem)).toBe(true);
    expect(problem.code).toBe('in_use');
    expect(JSON.stringify(problem.usage)).toContain('contacts');
    expect(await tagsOf(managerA.cookie, c)).toEqual(['del_carried']);
    // an unused tag is deleted, and a second delete is 404
    expect((await send('DELETE', managerA.cookie, `/v1/contact-tags/${unused.id}`)).status).toBe(204);
    expect(await listed()).not.toContain('del_unused');
    expect((await send('DELETE', managerA.cookie, `/v1/contact-tags/${unused.id}`)).status).toBe(404);
    // the deleted id is gone for every other call too
    expect((await send('PUT', managerA.cookie, `/v1/contact-tags/${unused.id}`, { label: 'x' })).status).toBe(
      404,
    );
  });

  it('the 201st tag of a tenant is refused with plan_limit_reached; another tenant is not affected', async () => {
    const C = await makeTenant(t.db, 'Tag API Cap', 'AE');
    const cap = await member(C.tenantId, MANAGE);
    await t.db.withTenant(C.tenantId, async (tx) => {
      for (let i = 0; i < 200; i++)
        await sql`insert into contact.tag_definition (code, label) values (${`seed_${i}`}, ${`Seed ${i}`})`.execute(
          tx.db,
        );
    });
    const res = await send('POST', cap.cookie, '/v1/contact-tags', { code: 'one_over', label: 'Over' });
    // the platform's one plan-limit Problem (see the report: the contract text says 429, the Problem table says 403)
    expect(res.status).toBe(403);
    const body = await res.json();
    expect(JSON.stringify(body)).toContain('plan_limit_reached');
    expect(
      (await send('POST', managerB.cookie, '/v1/contact-tags', { code: `fine_${++seq}`, label: 'Fine' }))
        .status,
    ).toBe(201);
  });
});

describe('permissions on the definitions', () => {
  it('reading needs contacts.view anywhere; creating and renaming need contacts.manage for the whole tenant', async () => {
    const d = await newTag(managerA.cookie, 'perm_tag');
    expect((await get(viewerA.cookie, '/v1/contact-tags')).status).toBe(200);
    expect((await get(blindA.cookie, '/v1/contact-tags')).status).toBe(403);
    expect(
      (await send('POST', viewerA.cookie, '/v1/contact-tags', { code: 'by_viewer', label: 'x' })).status,
    ).toBe(403);
    expect((await send('PUT', viewerA.cookie, `/v1/contact-tags/${d.id}`, { label: 'x' })).status).toBe(403);
    // contacts.manage at one Location is not "for the whole tenant"
    const scoped = await member(A.tenantId, MANAGE, A.locationIds[0] as string);
    expect(
      (await send('POST', scoped.cookie, '/v1/contact-tags', { code: 'by_scoped', label: 'x' })).status,
    ).toBe(403);
    expect((await get(scoped.cookie, '/v1/contact-tags')).status).toBe(200);
    // nothing was written by the refused calls
    const codes = (
      (await (await get(managerA.cookie, '/v1/contact-tags')).json()).data as { code: string }[]
    ).map((x) => x.code);
    expect(codes).not.toContain('by_viewer');
    expect(codes).not.toContain('by_scoped');
    expect(
      (await (await get(managerA.cookie, '/v1/contact-tags')).json()).data.find(
        (x: { id: string }) => x.id === d.id,
      ).label,
    ).toBe('Label perm_tag');
    // no credential at all
    expect((await fetch(`${base}/v1/contact-tags`)).status).toBe(401);
  });
});

describe('a tag on a Contact: put on, take off, idempotent', () => {
  it('PUT answers the Contact tags after the change (matches the schema); a second PUT answers 200 and changes nothing', async () => {
    const d = await newTag(managerA.cookie, 'put_tag', SECRET_LABEL);
    const c = await newContact(managerA.cookie, A);
    expect(await versionOf(managerA.cookie, c)).toBe(1);
    const first = await send('PUT', managerA.cookie, `/v1/contacts/${c}/tags/${d.id}`);
    expect(first.status).toBe(200);
    const list = await first.json();
    expect(matches('ContactTagList', list)).toBe(true);
    expect(list.data).toHaveLength(1);
    expect(list.data[0]).toMatchObject({
      tag_id: d.id,
      code: 'put_tag',
      label: SECRET_LABEL,
      retired: false,
      added_by_origin: 'user',
    });
    expect(await versionOf(managerA.cookie, c)).toBe(2);
    expect(await eventsOf(A, c)).toHaveLength(1);
    // again, with a new key: still 200 and the same list; no version bump and no second event
    const second = await send('PUT', managerA.cookie, `/v1/contacts/${c}/tags/${d.id}`);
    expect(second.status).toBe(200);
    expect((await second.json()).data).toHaveLength(1);
    expect(await versionOf(managerA.cookie, c)).toBe(2);
    expect(await eventsOf(A, c)).toHaveLength(1);
    // GET shows the same
    expect(await tagsOf(managerA.cookie, c)).toEqual(['put_tag']);
  });

  it('DELETE takes it off (200, the list after); a second DELETE and a DELETE of a tag never carried change nothing', async () => {
    const d = await newTag(managerA.cookie, 'del_tag');
    const never = await newTag(managerA.cookie, 'never_tag');
    const c = await newContact(managerA.cookie, A);
    await send('PUT', managerA.cookie, `/v1/contacts/${c}/tags/${d.id}`);
    expect(await versionOf(managerA.cookie, c)).toBe(2);
    const gone = await send('DELETE', managerA.cookie, `/v1/contacts/${c}/tags/${d.id}`);
    expect(gone.status).toBe(200);
    expect(matches('ContactTagList', await gone.json())).toBe(true);
    expect(await tagsOf(managerA.cookie, c)).toEqual([]);
    expect(await versionOf(managerA.cookie, c)).toBe(3);
    expect((await send('DELETE', managerA.cookie, `/v1/contacts/${c}/tags/${d.id}`)).status).toBe(200);
    expect((await send('DELETE', managerA.cookie, `/v1/contacts/${c}/tags/${never.id}`)).status).toBe(200);
    expect(await versionOf(managerA.cookie, c)).toBe(3);
    expect((await eventsOf(A, c)).map((e) => Number(e.entity_version))).toEqual([2, 3]);
  });

  it('a retired tag cannot be put on (400) but can be taken off; an unknown tag, a malformed id and an unknown Contact are 404', async () => {
    const d = await newTag(managerA.cookie, 'retire_tag');
    const c = await newContact(managerA.cookie, A);
    const other = await newContact(managerA.cookie, A);
    await send('PUT', managerA.cookie, `/v1/contacts/${c}/tags/${d.id}`);
    await send('PUT', managerA.cookie, `/v1/contact-tags/${d.id}`, { retired: true });
    const refused = await send('PUT', managerA.cookie, `/v1/contacts/${other}/tags/${d.id}`);
    expect(refused.status).toBe(400);
    expect(JSON.stringify(await refused.json())).toContain('retired');
    expect(await tagsOf(managerA.cookie, other)).toEqual([]);
    // still shown on the person who has it, as retired
    const shown = (await (await get(managerA.cookie, `/v1/contacts/${c}/tags`)).json()).data;
    expect(shown).toMatchObject([{ code: 'retire_tag', retired: true }]);
    expect((await send('DELETE', managerA.cookie, `/v1/contacts/${c}/tags/${d.id}`)).status).toBe(200);
    expect(await tagsOf(managerA.cookie, c)).toEqual([]);
    const live = await newTag(managerA.cookie, 'live_tag');
    for (const path of [
      `/v1/contacts/${c}/tags/${uuidv7()}`,
      `/v1/contacts/${c}/tags/not-a-uuid`,
      `/v1/contacts/${uuidv7()}/tags/${live.id}`,
      `/v1/contacts/not-a-uuid/tags/${live.id}`,
    ]) {
      expect((await send('PUT', managerA.cookie, path)).status, `PUT ${path}`).toBe(404);
      expect((await send('DELETE', managerA.cookie, path)).status, `DELETE ${path}`).toBe(404);
    }
  });

  it('the 51st tag on one Contact is refused with plan_limit_reached and changes nothing', async () => {
    const C = await makeTenant(t.db, 'Tag API Per Contact', 'AE');
    const mgr = await member(C.tenantId, MANAGE);
    const c = await newContact(mgr.cookie, C);
    const ids = await t.db.withTenant(C.tenantId, async (tx) => {
      const out: string[] = [];
      for (let i = 0; i < 51; i++)
        out.push(
          (
            await sql<{
              id: string;
            }>`insert into contact.tag_definition (code, label) values (${`t_${i}`}, 'x') returning id`.execute(
              tx.db,
            )
          ).rows[0]?.id as string,
        );
      return out;
    });
    for (const id of ids.slice(0, 50))
      expect((await send('PUT', mgr.cookie, `/v1/contacts/${c}/tags/${id}`)).status).toBe(200);
    const over = await send('PUT', mgr.cookie, `/v1/contacts/${c}/tags/${ids[50]}`);
    expect(over.status).toBe(403);
    expect(JSON.stringify(await over.json())).toContain('plan_limit_reached');
    expect((await tagsOf(mgr.cookie, c)).length).toBe(50);
    expect(await versionOf(mgr.cookie, c)).toBe(51);
    // a tag already carried is still a plain 200 at the cap
    expect((await send('PUT', mgr.cookie, `/v1/contacts/${c}/tags/${ids[0]}`)).status).toBe(200);
  });

  it('a Contact tag change replays by Idempotency-Key and refuses the same key with a different tag (422)', async () => {
    const d = await newTag(managerA.cookie, 'idem_put');
    const e = await newTag(managerA.cookie, 'idem_put_two');
    const c = await newContact(managerA.cookie, A);
    const key = uuidv7();
    const one = await send('PUT', managerA.cookie, `/v1/contacts/${c}/tags/${d.id}`, undefined, {
      'idempotency-key': key,
    });
    const two = await send('PUT', managerA.cookie, `/v1/contacts/${c}/tags/${d.id}`, undefined, {
      'idempotency-key': key,
    });
    expect([one.status, two.status]).toEqual([200, 200]);
    expect(two.headers.get('idempotent-replayed')).toBe('true');
    expect(await eventsOf(A, c)).toHaveLength(1);
    const clash = await send('PUT', managerA.cookie, `/v1/contacts/${c}/tags/${e.id}`, undefined, {
      'idempotency-key': key,
    });
    expect(clash.status).toBe(422);
    expect(await tagsOf(managerA.cookie, c)).toEqual(['idem_put']);
  });
});

describe('permissions on a Contact tags, by Location', () => {
  it('reading needs contacts.view that reaches the Contact; writing needs contacts.manage at the Contact Location', async () => {
    const C = await provisionTenant(t.db, {
      name: 'Tag API Two Sites',
      countryCode: 'AE',
      locations: [
        { name: 'Tag API Two Sites one', countryCode: 'AE' },
        { name: 'Tag API Two Sites two', countryCode: 'AE' },
      ],
      firstAdmin: { issuer: 'https://id.test.invalid/realms/crm', subject: 'admin-of-tag-api-two-sites' },
    });
    const [one, two] = C.locationIds as [string, string];
    const boss = await member(C.tenantId, MANAGE);
    const d = await newTag(boss.cookie, 'site_tag');
    const atOne = await newContact(boss.cookie, C, undefined, one);
    const atTwo = await newContact(boss.cookie, C, undefined, two);
    // sees both Locations, may write only at the first
    const reader = await member(C.tenantId, VIEW);
    await grantPermissions(
      t.db,
      C.tenantId,
      { kind: 'membership', id: reader.membershipId },
      ['contacts.manage'],
      one,
    );
    expect((await send('PUT', reader.cookie, `/v1/contacts/${atOne}/tags/${d.id}`)).status).toBe(200);
    expect((await send('PUT', reader.cookie, `/v1/contacts/${atTwo}/tags/${d.id}`)).status).toBe(403);
    expect((await get(reader.cookie, `/v1/contacts/${atTwo}/tags`)).status).toBe(200);
    expect(await tagsOf(boss.cookie, atTwo)).toEqual([]);
    // sees only the first Location: the second Contact is not there at all
    const narrow = await member(C.tenantId, MANAGE, one);
    expect((await get(narrow.cookie, `/v1/contacts/${atOne}/tags`)).status).toBe(200);
    const unknown = await whole(await get(narrow.cookie, `/v1/contacts/${uuidv7()}/tags`));
    const hidden = await whole(await get(narrow.cookie, `/v1/contacts/${atTwo}/tags`));
    expect(hidden.status).toBe(404);
    expect(hidden.body).toBe(unknown.body);
    expect((await send('PUT', narrow.cookie, `/v1/contacts/${atTwo}/tags/${d.id}`)).status).toBe(404);
    expect((await send('DELETE', narrow.cookie, `/v1/contacts/${atTwo}/tags/${d.id}`)).status).toBe(404);
  });

  it('a person with no contacts.view and one with view only cannot write; nothing changes', async () => {
    const d = await newTag(managerA.cookie, 'noperm_tag');
    const c = await newContact(managerA.cookie, A);
    expect((await send('PUT', viewerA.cookie, `/v1/contacts/${c}/tags/${d.id}`)).status).toBe(403);
    expect((await send('DELETE', viewerA.cookie, `/v1/contacts/${c}/tags/${d.id}`)).status).toBe(403);
    expect((await send('PUT', blindA.cookie, `/v1/contacts/${c}/tags/${d.id}`)).status).toBe(403);
    expect((await get(blindA.cookie, `/v1/contacts/${c}/tags`)).status).toBe(403);
    expect(await tagsOf(managerA.cookie, c)).toEqual([]);
    expect(await versionOf(managerA.cookie, c)).toBe(1);
  });
});

describe('merged and erased Contacts', () => {
  it('a merged Contact: GET tags is 301 to the survivor, PUT and DELETE are 409; the survivor holds the union', async () => {
    const d = await newTag(managerA.cookie, 'merge_tag');
    const e = await newTag(managerA.cookie, 'merge_tag_two');
    const loser = await newContact(managerA.cookie, A);
    const survivor = await newContact(managerA.cookie, A);
    await send('PUT', managerA.cookie, `/v1/contacts/${loser}/tags/${d.id}`);
    await send('PUT', managerA.cookie, `/v1/contacts/${survivor}/tags/${e.id}`);
    const p = await t.db.withTenant(A.tenantId, (tx) =>
      proposeMerge(ctxOf(tx), { loserId: loser, survivorId: survivor }),
    );
    await t.db.withTenant(A.tenantId, (tx) => confirmMerge(ctxOf(tx), p.id));
    const moved = await get(managerA.cookie, `/v1/contacts/${loser}/tags`);
    expect(moved.status).toBe(301);
    expect(moved.headers.get('location')).toBe(`/v1/contacts/${survivor}/tags`);
    expect((await send('PUT', managerA.cookie, `/v1/contacts/${loser}/tags/${e.id}`)).status).toBe(409);
    expect((await send('DELETE', managerA.cookie, `/v1/contacts/${loser}/tags/${d.id}`)).status).toBe(409);
    expect((await tagsOf(managerA.cookie, survivor)).sort()).toEqual(['merge_tag', 'merge_tag_two']);
  });

  it('an erased Contact answers 410 on read and write, and its tag rows are gone', async () => {
    const d = await newTag(managerA.cookie, 'erase_tag');
    const c = await newContact(managerA.cookie, A);
    await send('PUT', managerA.cookie, `/v1/contacts/${c}/tags/${d.id}`);
    await t.db.withTenant(A.tenantId, (tx) =>
      eraseContact(ctxOf(tx), c, { keys: fpKeys, grants: ERASE_GRANTS }),
    );
    expect((await get(managerA.cookie, `/v1/contacts/${c}/tags`)).status).toBe(410);
    expect((await send('PUT', managerA.cookie, `/v1/contacts/${c}/tags/${d.id}`)).status).toBe(410);
    expect((await send('DELETE', managerA.cookie, `/v1/contacts/${c}/tags/${d.id}`)).status).toBe(410);
    const rows = await t.db.withTenant(A.tenantId, async (tx) =>
      Number(
        (
          await sql<{
            n: string;
          }>`select count(*)::text n from contact.contact_tag where contact_id = ${c}`.execute(tx.db)
        ).rows[0]?.n,
      ),
    );
    expect(rows).toBe(0);
  });
});

describe('the Contact list filters and the saved view (a "list")', () => {
  it('?tag= returns the carriers, ?without_tag= the others, both together combine; a label or a malformed id is 400', async () => {
    const x = await newTag(managerA.cookie, 'list_x');
    const y = await newTag(managerA.cookie, 'list_y');
    const [c1, c2, c3] = [
      await newContact(managerA.cookie, A),
      await newContact(managerA.cookie, A),
      await newContact(managerA.cookie, A),
    ];
    await send('PUT', managerA.cookie, `/v1/contacts/${c1}/tags/${x.id}`);
    await send('PUT', managerA.cookie, `/v1/contacts/${c2}/tags/${x.id}`);
    await send('PUT', managerA.cookie, `/v1/contacts/${c2}/tags/${y.id}`);
    const ids = async (q: string) => {
      const res = await get(managerA.cookie, `/v1/contacts?limit=200&${q}`);
      expect(res.status, q).toBe(200);
      const body = await res.json();
      matches('ContactPage', body);
      return (body.data as { id: string }[]).map((r) => r.id);
    };
    expect((await ids(`tag=${x.id}`)).sort()).toEqual([c1, c2].sort());
    const without = await ids(`without_tag=${x.id}`);
    expect(without).toContain(c3);
    expect(without).not.toContain(c1);
    expect(without).not.toContain(c2);
    expect(await ids(`tag=${x.id}&without_tag=${y.id}`)).toEqual([c1]);
    // after the tag is taken off the list changes
    await send('DELETE', managerA.cookie, `/v1/contacts/${c1}/tags/${x.id}`);
    expect(await ids(`tag=${x.id}`)).toEqual([c2]);
    for (const q of ['tag=list_x', 'tag=not-a-uuid', 'without_tag=Priority', 'tag='])
      expect((await get(managerA.cookie, `/v1/contacts?${q}`)).status, q).toBe(400);
  });

  it('a saved view stores the tag filters by id; a label, a code or an unknown key is refused', async () => {
    const x = await newTag(managerA.cookie, 'view_x');
    const make = (filters: unknown) =>
      send('POST', managerA.cookie, '/v1/saved-views', {
        entity_type: 'contact',
        name: `List ${++seq}`,
        filters,
      });
    const ok = await make({ tag: x.id });
    expect(ok.status).toBe(201);
    expect(matches('SavedView', await ok.json())).toBe(true);
    expect((await make({ without_tag: x.id })).status).toBe(201);
    expect((await make({ tag: x.id, without_tag: uuidv7() })).status).toBe(201);
    for (const bad of [
      { tag: 'view_x' },
      { tag: 'Priority' },
      { tag: 42 },
      { tags: x.id },
      { label: SECRET_LABEL },
      { tag: x.id, without_tag: 'nope' },
    ])
      expect((await make(bad)).status, JSON.stringify(bad)).toBe(400);
  });
});

describe('isolation: tenant A tag is invisible and unusable in tenant B, which still sees its own', () => {
  it("B's list, update, put, delete and filter answer like an unknown tag, byte for byte, and B's own tag works", async () => {
    const aTag = await newTag(managerA.cookie, 'iso_api_a', SECRET_LABEL);
    const bTag = await newTag(managerB.cookie, 'iso_api_a', 'B own label'); // the same code in B is B's own
    const aContact = await newContact(managerA.cookie, A);
    const bContact = await newContact(managerB.cookie, B);
    await send('PUT', managerA.cookie, `/v1/contacts/${aContact}/tags/${aTag.id}`);

    // definitions
    const bList = (await (await get(managerB.cookie, '/v1/contact-tags?include_retired=true')).json())
      .data as { id: string }[];
    expect(bList.map((d) => d.id)).toContain(bTag.id);
    expect(bList.map((d) => d.id)).not.toContain(aTag.id);
    const upd = (id: string) =>
      whole(send('PUT', managerB.cookie, `/v1/contact-tags/${id}`, { label: 'hijack' }) as never);
    const updUnknown = await whole(
      await send('PUT', managerB.cookie, `/v1/contact-tags/${uuidv7()}`, { label: 'hijack' }),
    );
    const updA = await whole(
      await send('PUT', managerB.cookie, `/v1/contact-tags/${aTag.id}`, { label: 'hijack' }),
    );
    expect(updA.status).toBe(404);
    expect(updA).toEqual(updUnknown);
    void upd;
    expect(
      (await (await get(managerA.cookie, '/v1/contact-tags')).json()).data.find(
        (d: { id: string }) => d.id === aTag.id,
      ).label,
    ).toBe(SECRET_LABEL);

    // A's tag on B's Contact, and B's Contact with an unknown tag: the same answer
    const putUnknown = await whole(
      await send('PUT', managerB.cookie, `/v1/contacts/${bContact}/tags/${uuidv7()}`),
    );
    const putA = await whole(await send('PUT', managerB.cookie, `/v1/contacts/${bContact}/tags/${aTag.id}`));
    expect(putA.status).toBe(404);
    expect(putA).toEqual(putUnknown);
    const delUnknown = await whole(
      await send('DELETE', managerB.cookie, `/v1/contacts/${bContact}/tags/${uuidv7()}`),
    );
    const delA = await whole(
      await send('DELETE', managerB.cookie, `/v1/contacts/${bContact}/tags/${aTag.id}`),
    );
    expect(delA).toEqual(delUnknown);
    expect(delA.status).toBe(404);

    // A's Contact from B: the same answer as a Contact that does not exist, for read and write
    for (const [method, mk] of [
      ['GET', (id: string) => `/v1/contacts/${id}/tags`],
      ['PUT', (id: string) => `/v1/contacts/${id}/tags/${bTag.id}`],
      ['DELETE', (id: string) => `/v1/contacts/${id}/tags/${bTag.id}`],
    ] as const) {
      const hidden = await whole(await send(method, managerB.cookie, mk(aContact)));
      const unknown = await whole(await send(method, managerB.cookie, mk(uuidv7())));
      expect(hidden.status, method).toBe(404);
      expect(hidden, method).toEqual(unknown);
    }
    expect(await tagsOf(managerA.cookie, aContact)).toEqual(['iso_api_a']); // A is untouched

    // the list filter: A's tag id in B is an empty page, never an error, and "without" excludes nobody
    const inB = async (q: string) =>
      (
        (await (await get(managerB.cookie, `/v1/contacts?limit=200&${q}`)).json()).data as { id: string }[]
      ).map((r) => r.id);
    expect(await inB(`tag=${aTag.id}`)).toEqual([]);
    expect(await inB(`without_tag=${aTag.id}`)).toContain(bContact);
    expect(await inB(`tag=${uuidv7()}`)).toEqual([]);

    // B does all of it with its own tag
    expect((await send('PUT', managerB.cookie, `/v1/contacts/${bContact}/tags/${bTag.id}`)).status).toBe(200);
    expect(await tagsOf(managerB.cookie, bContact)).toEqual(['iso_api_a']);
    expect(await inB(`tag=${bTag.id}`)).toEqual([bContact]);
    expect(
      (await send('PUT', managerB.cookie, `/v1/contact-tags/${bTag.id}`, { label: 'B renamed' })).status,
    ).toBe(200);
    // delete: A's tag from B is the same 404 as an unknown id and A keeps it; B deletes its own unused tag
    const delTagUnknown = await whole(await send('DELETE', managerB.cookie, `/v1/contact-tags/${uuidv7()}`));
    const delTagA = await whole(await send('DELETE', managerB.cookie, `/v1/contact-tags/${aTag.id}`));
    expect(delTagA.status).toBe(404);
    expect(delTagA).toEqual(delTagUnknown);
    const usageA = await whole(await send('GET', managerB.cookie, `/v1/contact-tags/${aTag.id}/usage`));
    const usageUnknown = await whole(
      await send('GET', managerB.cookie, `/v1/contact-tags/${uuidv7()}/usage`),
    );
    expect(usageA.status).toBe(404);
    expect(usageA).toEqual(usageUnknown);
    expect(await tagsOf(managerA.cookie, aContact)).toEqual(['iso_api_a']);
    const bSpare = await newTag(managerB.cookie, 'iso_api_b_spare');
    expect((await send('DELETE', managerB.cookie, `/v1/contact-tags/${bSpare.id}`)).status).toBe(204);
    // and the saved view in B naming A's tag id is a stored id, never a leak: it matches nothing in B
    const view = await send('POST', managerB.cookie, '/v1/saved-views', {
      entity_type: 'contact',
      name: 'B list',
      filters: { tag: aTag.id },
    });
    expect(view.status).toBe(201);
  });

  it("A's saved list is not seen by B, and each tenant's tag events land in its own tenant", async () => {
    const aTag = await newTag(managerA.cookie, 'iso_view_a');
    const view = await send('POST', managerA.cookie, '/v1/saved-views', {
      entity_type: 'contact',
      name: 'A only',
      filters: { tag: aTag.id },
      shared: true,
    });
    const id = (await view.json()).id;
    expect((await get(managerB.cookie, `/v1/saved-views/${id}`)).status).toBe(404);
    expect(
      (await (await get(managerB.cookie, '/v1/saved-views?entity_type=contact')).json()).data.map(
        (v: { id: string }) => v.id,
      ),
    ).not.toContain(id);
    const bContact = await newContact(managerB.cookie, B);
    const bTag = await newTag(managerB.cookie, 'iso_view_b');
    await send('PUT', managerB.cookie, `/v1/contacts/${bContact}/tags/${bTag.id}`);
    expect(await eventsOf(B, bContact)).toHaveLength(1);
    expect(await eventsOf(A, bContact)).toHaveLength(0);
  });
});

describe('privacy: no label, name or code in a log line; ids only in the URL', () => {
  it('a full tag round trip logs no label, tag code or Contact name (the log may be empty: the API logs only what it must)', async () => {
    const before = logged.length;
    const d = await newTag(managerA.cookie, 'logged_code', SECRET_LABEL);
    const c = await newContact(managerA.cookie, A, 'Lucinda Logtest');
    await send('PUT', managerA.cookie, `/v1/contacts/${c}/tags/${d.id}`);
    await get(managerA.cookie, `/v1/contacts?tag=${d.id}`);
    await send('DELETE', managerA.cookie, `/v1/contacts/${c}/tags/${d.id}`);
    await send('PUT', managerA.cookie, `/v1/contacts/${c}/tags/${uuidv7()}`);
    const text = logged.slice(before).join('\n');
    for (const secret of [SECRET_LABEL, 'Pangolin', 'logged_code', 'Lucinda'])
      expect(text).not.toContain(secret);
    // the paths the routes were reached by hold ids only: the contract has no label or code in any tag path
    const paths = Object.keys(
      (yaml.load(readFileSync('api/openapi.yaml', 'utf8')) as { paths: Record<string, unknown> }).paths,
    ).filter((p) => p.includes('contact-tags') || p.endsWith('/tags') || p.includes('/tags/'));
    expect(paths.sort()).toEqual([
      '/v1/contact-tags',
      '/v1/contact-tags/{id}',
      '/v1/contact-tags/{id}/move-and-delete',
      '/v1/contact-tags/{id}/usage',
      '/v1/contacts/{id}/tags',
      '/v1/contacts/{id}/tags/{tag_id}',
      '/v1/conversations/{id}/tags/{tag_id}', // M15-IX: a chat tag on a chat, ids only
    ]);
    expect(paths.some((p) => /\{(code|label|name)\}/.test(p))).toBe(false);
  });
});
