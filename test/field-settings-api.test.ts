// M10-06 (PADR-093): the per-tenant free-text classification default. Written from the approved plan
// (.orchestration/M10-06/03-plan.md) and PADR-093 BEFORE the code exists, over HTTP on real PostgreSQL 18.
//   - how a NEW custom field gets its classification (the resolver, tested through POST /v1/custom-field-definitions
//     and once directly through createFieldDefinition, the second place the plan calls it);
//   - GET and PATCH /v1/custom-field-settings (JSON Merge Patch, If-Match always required, behind custom_fields.manage);
//   - isolation between tenants, and "not retroactive".
// The table, constraints, grants and the provisioning default are in test/field-settings-migration.test.ts.
//
// Assumed beyond the plan (the builder writes these into api/openapi.yaml; change a name here only with the criterion's
// support):
//   - the settings routes need no `configure` call: they are built into buildServer like the custom-field routes;
//   - GET and PATCH answer { free_text_default, version } and an `etag` header (the quoted version: "0" when the tenant
//     has no row yet, "1" after the first write, +1 per real change); PATCH takes { free_text_default: 'normal'|'health' };
//   - the If-Match is compared BEFORE a no-op is recognised: a stale If-Match is 412 even when the body repeats the
//     current value (this is what makes the concurrent tests below deterministic: the loser of a race can never read
//     the winner's value and answer 200);
//   - a malformed body (null, an unknown value, an unknown member) is 400 bad_request; no new Problem code is used, so
//     the oasdiff gate in GitHub CI has nothing new to flag (the contract test below names the codes it relies on);
//   - the audit row is action `field_settings.free_text_default_changed`; its data holds the old and the new value as
//     codes; the member names inside `data` are the builder's choice, so this file checks values and the absence of
//     anything personal, not the member names;
//   - a tenant "without a row" is made here by deleting the provisioned row with the owner role (the application role
//     has no DELETE): that is the shape of every tenant that existed before this task.
// Synthetic data only.
import { readFileSync } from 'node:fs';
import yaml from 'js-yaml';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { TestClock } from '../src/platform/clock/index.ts';
import { sql } from '../src/platform/db/index.ts';
import { createFieldDefinition, FieldRejected } from '../src/platform/fields/index.ts';
import { idempotencyExpireKind } from '../src/platform/http/idempotency.ts';
import { PROBLEMS } from '../src/platform/http/problems.ts';
import { addStaffMember, type IdentityKeys } from '../src/platform/identity/index.ts';
import { uuidv7 } from '../src/platform/ids.ts';
import { platformPermissions } from '../src/platform/policy/index.ts';
import { WorkRegistry } from '../src/platform/work/index.ts';
import { type ApiHarness, makeSession, startApi, withSession } from './support/api.ts';
import { createTestDb, makeTenant, type TestDb } from './support/db.ts';
import { testKeys } from './support/identity.ts';

declare global {
  interface Response {
    // biome-ignore lint/suspicious/noExplicitAny: test responses are read as loose JSON
    json(): Promise<any>;
  }
}

type Tenant = Awaited<ReturnType<typeof makeTenant>>;
type Setting = 'normal' | 'health';
interface Def {
  id: string;
  key: string;
  field_type: string;
  classification: string;
  etag: string;
}
interface Member {
  cookie: string;
  id: string;
}
interface Ctx {
  tenant: Tenant;
  /** custom_fields.manage only */
  plain: Member;
  /** custom_fields.manage + health_data.view */
  clinician: Member;
  /** custom_fields.manage + sensitive_data.view */
  sensitive: Member;
  /** no custom_fields.manage */
  outsider: Member;
}

let t: TestDb;
let api: ApiHarness;
let keys: IdentityKeys;
let root: Awaited<ReturnType<TestDb['raw']>>;
const clock = new TestClock('2026-12-14T08:00:00Z');
const registry = new WorkRegistry();
const permissions = platformPermissions();
const actor = { actorType: 'system', actorId: null, correlationId: uuidv7() } as const;
const SETTINGS = '/v1/custom-field-settings';
const DEFS = '/v1/custom-field-definitions';
const CHANGED = 'field_settings.free_text_default_changed';

const spec = yaml.load(readFileSync('api/openapi.yaml', 'utf8')) as {
  paths: Record<string, Record<string, unknown>>;
};

beforeAll(async () => {
  t = await createTestDb();
  keys = testKeys();
  registry.register(idempotencyExpireKind(clock, () => registry));
  api = await startApi(t.db, clock, { registry, permissions });
  root = await t.raw('postgres');
}, 60_000);
afterAll(async () => {
  await api?.stop();
  await t?.dispose();
});

let seq = 0;
async function member(tenant: Tenant, perms: string[], label: string): Promise<Member> {
  const m = await addStaffMember(t.db, keys, {
    tenantId: tenant.tenantId,
    email: `${label}-${++seq}@example.invalid`,
  });
  return {
    id: m.membershipId,
    cookie: await makeSession(t.db, tenant.tenantId, m.membershipId, api.clock.now(), perms),
  };
}
/** a fresh tenant (default 'normal', as makeTenant leaves it) with the four kinds of caller */
async function fresh(name: string, country: 'AE' | 'IN' = 'AE'): Promise<Ctx> {
  const tenant = await makeTenant(t.db, `${name} ${++seq}`, country);
  const manage = ['custom_fields.manage', 'locations.view'];
  return {
    tenant,
    plain: await member(tenant, manage, 'plain'),
    clinician: await member(tenant, [...manage, 'health_data.view'], 'clinician'),
    sensitive: await member(tenant, [...manage, 'sensitive_data.view'], 'sensitive'),
    outsider: await member(tenant, ['locations.view'], 'outsider'),
  };
}
/** a tenant on a given default; `null` = no row at all (a tenant from before this task) */
async function tenantWith(name: string, value: Setting | null): Promise<Ctx> {
  const ctx = await fresh(name);
  if (value === null)
    await root.query(`delete from platform.field_settings where tenant_id = $1`, [ctx.tenant.tenantId]);
  else await setRow(ctx.tenant.tenantId, value);
  return ctx;
}
const setRow = (tenantId: string, value: Setting) =>
  t.db.withTenant(tenantId, async ({ db }) => {
    await sql`update platform.field_settings set free_text_default = ${value}`.execute(db);
  });
const rowOf = async (tenantId: string) =>
  (
    await root.query(`select free_text_default, version from platform.field_settings where tenant_id = $1`, [
      tenantId,
    ])
  ).rows[0] as { free_text_default: string; version: number } | undefined;
const auditRows = (tenantId: string) =>
  t.db.withTenant(
    tenantId,
    async ({ db }) =>
      (
        await sql<{ actor_id: string | null; data: unknown }>`
          select actor_id, data from platform.audit_log where action = ${CHANGED} order by id`.execute(db)
      ).rows,
  );
const defCount = async (tenantId: string) =>
  (
    await root.query(`select count(*)::int as n from platform.field_definition where tenant_id = $1`, [
      tenantId,
    ])
  ).rows[0].n as number;

const send = (
  method: string,
  cookie: string,
  path: string,
  body?: unknown,
  extra: Record<string, string> = {},
) =>
  fetch(`${api.base}${path}`, {
    method,
    ...withSession(cookie, {
      ...(body === undefined ? {} : { 'content-type': 'application/json' }),
      'idempotency-key': uuidv7(),
      ...extra,
    }),
    ...(body === undefined ? {} : { body: typeof body === 'string' ? body : JSON.stringify(body) }),
    redirect: 'manual',
  });
const getSettings = (m: Member) => send('GET', m.cookie, SETTINGS);
const patchSettings = (m: Member, body: unknown, ifMatch?: string) =>
  send('PATCH', m.cookie, SETTINGS, body, ifMatch === undefined ? {} : { 'if-match': ifMatch });
const createField = (m: Member, body: Record<string, unknown> = {}) =>
  send('POST', m.cookie, DEFS, {
    entity_type: 'contact',
    key: `f_${++seq}`,
    label: 'A field',
    field_type: 'text',
    ...body,
  });
const listFields = async (m: Member): Promise<Def[]> =>
  (await (await send('GET', m.cookie, `${DEFS}?entity_type=contact`)).json()).data;
/** a created field (asserts 201) */
const made = async (m: Member, body: Record<string, unknown> = {}): Promise<Def> => {
  const res = await createField(m, body);
  expect(res.status, JSON.stringify(await res.clone().json())).toBe(201);
  return res.json();
};

describe('the contract', () => {
  it('GET and PATCH /v1/custom-field-settings are in api/openapi.yaml, the PATCH with If-Match', () => {
    expect(spec.paths[SETTINGS]?.get, `GET ${SETTINGS}`).toBeDefined();
    expect(spec.paths[SETTINGS]?.patch, `PATCH ${SETTINGS}`).toBeDefined();
    expect(JSON.stringify(spec.paths[SETTINGS]?.patch)).toMatch(/If-Match/);
    expect(JSON.stringify(spec.paths[SETTINGS])).toContain('free_text_default');
  });

  it('no new Problem code: every refusal below is an existing one', () => {
    for (const code of ['forbidden', 'bad_request', 'precondition_required', 'precondition_failed'] as const)
      expect(PROBLEMS[code], code).toBeDefined();
  });
});

describe('a new field gets its classification (PADR-093 decisions 4 and 5), through the create route', () => {
  it('explicit health on a normal-default tenant is health', async () => {
    const c = await tenantWith('Explicit health', 'normal');
    const def = await made(c.clinician, { classification: 'health' });
    expect(def.classification).toBe('health');
  });

  it('explicit normal on a health-default tenant is normal, and needs no health permission', async () => {
    const c = await tenantWith('Explicit normal', 'health');
    const def = await made(c.plain, { classification: 'normal' });
    expect(def.classification).toBe('normal');
    expect(await listFields(c.plain)).toHaveLength(1); // visible to the caller without health_data.view
  });

  it('an explicit sensitive wins over a health default (the default never rewrites an explicit choice)', async () => {
    const c = await tenantWith('Explicit sensitive', 'health');
    expect((await made(c.sensitive, { classification: 'sensitive' })).classification).toBe('sensitive');
    // and it still needs its own tier permission, not the health one
    const refused = await createField(c.plain, { classification: 'sensitive' });
    expect(refused.status).toBe(403);
  });

  it('a text field with no classification on a health-default tenant is health', async () => {
    const c = await tenantWith('Default health', 'health');
    const def = await made(c.clinician);
    expect(def.classification).toBe('health');
    // the stored definition carries the health tier permission (the unchanged pairing)
    const row = await root.query(
      `select classification, permission from platform.field_definition where id = $1`,
      [def.id],
    );
    expect(row.rows[0]).toEqual({ classification: 'health', permission: 'health_data.view' });
  });

  it('the same text field is 403 without health_data.view, and nothing is stored (checked before any write)', async () => {
    const c = await tenantWith('Default health refused', 'health');
    const before = await defCount(c.tenant.tenantId);
    const res = await createField(c.plain);
    expect(res.status).toBe(403);
    expect((await res.json()).code).toBe('forbidden');
    expect(await defCount(c.tenant.tenantId)).toBe(before);
    // no silent fallback to normal: a caller who may define health fields gets 201 for the same body
    expect((await createField(c.clinician)).status).toBe(201);
  });

  it('a text field with no classification on a tenant with no settings row is normal (today, unchanged)', async () => {
    const c = await tenantWith('No settings row', null);
    expect(await rowOf(c.tenant.tenantId)).toBeUndefined();
    expect((await made(c.plain)).classification).toBe('normal');
  });

  it('a text field with no classification on a normal-default tenant is normal', async () => {
    const c = await tenantWith('Default normal', 'normal');
    expect((await made(c.plain)).classification).toBe('normal');
  });

  it('a number, choice, date or boolean field ignores a health default and is normal (any caller)', async () => {
    const c = await tenantWith('Non-text types', 'health');
    const bodies: Record<string, unknown>[] = [
      { field_type: 'number' },
      { field_type: 'choice', options: [{ label: 'Morning' }, { label: 'Evening' }] },
      { field_type: 'date' },
      { field_type: 'boolean' },
    ];
    for (const body of bodies) {
      const def = await made(c.plain, body); // `plain` has no health_data.view: it would be refused if the default reached it
      expect(def.classification, JSON.stringify(body)).toBe('normal');
    }
  });

  it('createFieldDefinition itself resolves the default: health with the tier permission, refused with a null permission', async () => {
    const c = await tenantWith('Direct call', 'health');
    const create = (permission: string | null, extra: Record<string, unknown> = {}) =>
      t.db.withTenant(c.tenant.tenantId, (tx) =>
        createFieldDefinition(tx, api.clock, permissions, actor, {
          entityType: 'contact',
          key: `direct_${++seq}`,
          label: 'Direct',
          type: 'text',
          permission,
          ...extra,
        } as Parameters<typeof createFieldDefinition>[4]),
      );
    expect((await create('health_data.view')).classification).toBe('health');
    // the pairing check runs on the RESOLVED value: a health default with a null permission is refused, not stored as normal
    await expect(create(null)).rejects.toBeInstanceOf(FieldRejected);
    expect((await create(null, { classification: 'normal' })).classification).toBe('normal'); // explicit wins
    expect((await create(null, { type: 'number' })).classification).toBe('normal'); // non-text ignores the default
  });
});

describe('not retroactive (PADR-093 decision 7)', () => {
  it('changing the setting changes only fields created afterwards, in both directions', async () => {
    const c = await tenantWith('Not retroactive', 'normal');
    const early = await made(c.clinician); // normal
    expect(early.classification).toBe('normal');

    expect((await patchSettings(c.plain, { free_text_default: 'health' }, '"1"')).status).toBe(200);
    const late = await made(c.clinician);
    expect(late.classification).toBe('health');
    expect((await listFields(c.clinician)).find((d) => d.id === early.id)?.classification).toBe('normal');

    expect((await patchSettings(c.plain, { free_text_default: 'normal' }, '"2"')).status).toBe(200);
    const after = await listFields(c.clinician);
    expect(after.find((d) => d.id === late.id)?.classification).toBe('health'); // stays health
    expect(after.find((d) => d.id === early.id)?.classification).toBe('normal');
    expect((await made(c.plain)).classification).toBe('normal');
    // stored rows too, not only what the list shows
    const stored = await root.query(
      `select id, classification from platform.field_definition where tenant_id = $1 order by id`,
      [c.tenant.tenantId],
    );
    expect(Object.fromEntries(stored.rows.map((r) => [r.id, r.classification]))).toMatchObject({
      [early.id]: 'normal',
      [late.id]: 'health',
    });
  });
});

describe('isolation between tenants', () => {
  it("tenant A's setting neither reaches tenant B's new fields nor shows in B's GET, and B can see its own", async () => {
    const a = await tenantWith('Isolation A', 'health');
    const b = await tenantWith('Isolation B', 'normal');
    // move A's version up so a leak would show as a number
    expect((await patchSettings(a.plain, { free_text_default: 'normal' }, '"1"')).status).toBe(200);
    expect((await patchSettings(a.plain, { free_text_default: 'health' }, '"2"')).status).toBe(200);

    const seenByA = await (await getSettings(a.plain)).json();
    const seenByB = await (await getSettings(b.plain)).json();
    expect(seenByA).toEqual({ free_text_default: 'health', version: 3 });
    expect(seenByB).toEqual({ free_text_default: 'normal', version: 1 }); // its own, not A's, and not "nothing"

    expect((await made(a.clinician)).classification).toBe('health');
    expect((await made(b.plain)).classification).toBe('normal'); // B's caller has no health permission and is not refused
  });

  it("B's PATCH changes B only: A's row, version and audit trail stay", async () => {
    const a = await tenantWith('Isolation write A', 'health');
    const b = await tenantWith('Isolation write B', 'normal');
    expect((await patchSettings(b.plain, { free_text_default: 'health' }, '"1"')).status).toBe(200);
    expect(await rowOf(a.tenant.tenantId)).toEqual({ free_text_default: 'health', version: 1 });
    expect(await rowOf(b.tenant.tenantId)).toEqual({ free_text_default: 'health', version: 2 });
    expect(await auditRows(a.tenant.tenantId)).toHaveLength(0);
    expect(await auditRows(b.tenant.tenantId)).toHaveLength(1); // and B really did change
  });

  it("a tenant with no row reads normal and version 0 even while another tenant's row is health at a higher version", async () => {
    const a = await tenantWith('Isolation row A', 'health');
    const z = await tenantWith('Isolation no row Z', null);
    expect(await (await getSettings(a.plain)).json()).toEqual({ free_text_default: 'health', version: 1 });
    expect(await (await getSettings(z.plain)).json()).toEqual({ free_text_default: 'normal', version: 0 });
  });
});

describe('GET /v1/custom-field-settings', () => {
  it('a tenant that never wrote a setting reads normal, version 0, ETag "0"', async () => {
    const c = await tenantWith('Get no row', null);
    const res = await getSettings(c.plain);
    expect(res.status).toBe(200);
    expect(res.headers.get('etag')).toBe('"0"');
    expect(await res.json()).toEqual({ free_text_default: 'normal', version: 0 });
    expect(await rowOf(c.tenant.tenantId)).toBeUndefined(); // a read writes nothing
  });

  it('a tenant with a setting reads it, with the ETag of its version', async () => {
    const c = await tenantWith('Get row', 'health');
    const res = await getSettings(c.plain);
    expect(res.status).toBe(200);
    expect(res.headers.get('etag')).toBe('"1"');
    expect(await res.json()).toEqual({ free_text_default: 'health', version: 1 });
  });

  it('a caller without custom_fields.manage is refused (403)', async () => {
    const c = await tenantWith('Get refused', 'health');
    const res = await getSettings(c.outsider);
    expect(res.status).toBe(403);
    expect((await res.json()).code).toBe('forbidden');
  });
});

describe('PATCH /v1/custom-field-settings', () => {
  it('the first write (If-Match "0") creates the row at version 1 and returns the new ETag', async () => {
    const c = await tenantWith('Patch first', null);
    const res = await patchSettings(c.plain, { free_text_default: 'health' }, '"0"');
    expect(res.status).toBe(200);
    expect(res.headers.get('etag')).toBe('"1"');
    expect(await res.json()).toEqual({ free_text_default: 'health', version: 1 });
    expect(await rowOf(c.tenant.tenantId)).toEqual({ free_text_default: 'health', version: 1 });
    expect(await (await getSettings(c.plain)).json()).toEqual({ free_text_default: 'health', version: 1 });
  });

  it('a later change (If-Match "N") raises the version by one and returns the new ETag', async () => {
    const c = await tenantWith('Patch later', 'normal');
    const res = await patchSettings(c.plain, { free_text_default: 'health' }, '"1"');
    expect(res.status).toBe(200);
    expect(res.headers.get('etag')).toBe('"2"');
    expect(await res.json()).toEqual({ free_text_default: 'health', version: 2 });
    expect(await rowOf(c.tenant.tenantId)).toEqual({ free_text_default: 'health', version: 2 });
    // the new ETag is the next If-Match
    expect((await patchSettings(c.plain, { free_text_default: 'normal' }, '"2"')).status).toBe(200);
  });

  it('a weak If-Match (W/"1") is accepted like the custom-field routes accept it', async () => {
    const c = await tenantWith('Patch etag forms', 'normal');
    expect((await patchSettings(c.plain, { free_text_default: 'health' }, 'W/"1"')).status).toBe(200);
  });

  it('a caller without custom_fields.manage is refused (403) and nothing changes', async () => {
    const c = await tenantWith('Patch refused', 'normal');
    const res = await patchSettings(c.outsider, { free_text_default: 'health' }, '"1"');
    expect(res.status).toBe(403);
    expect((await res.json()).code).toBe('forbidden');
    expect(await rowOf(c.tenant.tenantId)).toEqual({ free_text_default: 'normal', version: 1 });
    expect(await auditRows(c.tenant.tenantId)).toHaveLength(0);
  });

  it('a caller with custom_fields.manage but no health_data.view may set the default (no new permission, PADR-093 point 8)', async () => {
    const c = await tenantWith('Patch no health', 'normal');
    expect((await patchSettings(c.plain, { free_text_default: 'health' }, '"1"')).status).toBe(200);
  });

  it('without If-Match it is 428, also for the first write, and nothing changes', async () => {
    const none = await tenantWith('Patch 428 none', null);
    const some = await tenantWith('Patch 428 some', 'normal');
    for (const [c, row] of [
      [none, undefined],
      [some, { free_text_default: 'normal', version: 1 }],
    ] as const) {
      const res = await patchSettings(c.plain, { free_text_default: 'health' });
      expect(res.status).toBe(428);
      expect((await res.json()).code).toBe('precondition_required');
      expect(await rowOf(c.tenant.tenantId)).toEqual(row);
    }
  });

  it('a stale If-Match is 412 with the current ETag, and nothing changes', async () => {
    const c = await tenantWith('Patch 412', 'normal');
    expect((await patchSettings(c.plain, { free_text_default: 'health' }, '"1"')).status).toBe(200); // now version 2
    const stale = await patchSettings(c.plain, { free_text_default: 'normal' }, '"1"');
    expect(stale.status).toBe(412);
    expect(stale.headers.get('etag')).toBe('"2"');
    expect((await stale.json()).code).toBe('precondition_failed');
    expect(await rowOf(c.tenant.tenantId)).toEqual({ free_text_default: 'health', version: 2 });
    // a stale If-Match that repeats the CURRENT value is still 412 (If-Match is compared first)
    expect((await patchSettings(c.plain, { free_text_default: 'health' }, '"1"')).status).toBe(412);
  });

  it('If-Match "0" on a tenant that already has a row is 412 (the first-write form is not a bypass), and "5" on no row is 412', async () => {
    const some = await tenantWith('Patch 412 zero', 'normal');
    const res = await patchSettings(some.plain, { free_text_default: 'health' }, '"0"');
    expect(res.status).toBe(412);
    expect(res.headers.get('etag')).toBe('"1"');
    expect(await rowOf(some.tenant.tenantId)).toEqual({ free_text_default: 'normal', version: 1 });

    const none = await tenantWith('Patch 412 no row', null);
    expect((await patchSettings(none.plain, { free_text_default: 'health' }, '"5"')).status).toBe(412);
    expect(await rowOf(none.tenant.tenantId)).toBeUndefined();
  });

  it('a null body is 400, never a 500, and nothing changes', async () => {
    const c = await tenantWith('Patch null', 'normal');
    const res = await send('PATCH', c.plain.cookie, SETTINGS, 'null', { 'if-match': '"1"' });
    expect(res.status).toBe(400);
    expect((await res.json()).code).toBe('bad_request');
    expect(await rowOf(c.tenant.tenantId)).toEqual({ free_text_default: 'normal', version: 1 });
  });

  it('a value outside normal and health, a wrong type and an unknown member are 400 (mutation cases)', async () => {
    const c = await tenantWith('Patch bad bodies', 'normal');
    for (const body of [
      { free_text_default: 'sensitive' },
      { free_text_default: 'Health' },
      { free_text_default: '' },
      { free_text_default: null },
      { free_text_default: true },
      { free_text_default: 'health', version: 9 },
      { tenant_id: c.tenant.tenantId },
      ['health'],
    ]) {
      const res = await patchSettings(c.plain, body, '"1"');
      expect(res.status, JSON.stringify(body)).toBe(400);
    }
    expect(await rowOf(c.tenant.tenantId)).toEqual({ free_text_default: 'normal', version: 1 });
    expect(await auditRows(c.tenant.tenantId)).toHaveLength(0);
  });

  it('a no-op (same value, or an empty patch) is 200 with no version bump, the same ETag and no audit row', async () => {
    const c = await tenantWith('Patch no-op', 'health');
    for (const body of [{ free_text_default: 'health' }, {}]) {
      const res = await patchSettings(c.plain, body, '"1"');
      expect(res.status, JSON.stringify(body)).toBe(200);
      expect(res.headers.get('etag')).toBe('"1"');
      expect(await res.json()).toEqual({ free_text_default: 'health', version: 1 });
    }
    expect(await rowOf(c.tenant.tenantId)).toEqual({ free_text_default: 'health', version: 1 });
    expect(await auditRows(c.tenant.tenantId)).toHaveLength(0);
    // and a real change right after still audits and bumps (the no-op did not break the path)
    expect((await patchSettings(c.plain, { free_text_default: 'normal' }, '"1"')).status).toBe(200);
    expect(await auditRows(c.tenant.tenantId)).toHaveLength(1);
  });

  it('each real change writes exactly one audit row, with codes only: old and new value, the caller, nothing else', async () => {
    const c = await tenantWith('Patch audit', 'normal');
    expect((await patchSettings(c.plain, { free_text_default: 'health' }, '"1"')).status).toBe(200);
    let rows = await auditRows(c.tenant.tenantId);
    expect(rows).toHaveLength(1);
    expect(rows[0]?.actor_id).toBe(c.plain.id);
    const first = JSON.stringify(rows[0]?.data);
    expect(first).toContain('normal');
    expect(first).toContain('health');

    expect((await patchSettings(c.plain, { free_text_default: 'normal' }, '"2"')).status).toBe(200);
    rows = await auditRows(c.tenant.tenantId);
    expect(rows).toHaveLength(2);
    // the second row says health -> normal: the old and the new value in the opposite order
    const second = JSON.stringify(rows[1]?.data);
    expect(second.indexOf('health')).toBeLessThan(second.indexOf('normal'));
    expect(first.indexOf('normal')).toBeLessThan(first.indexOf('health'));
    for (const row of rows) {
      const text = JSON.stringify(row.data);
      expect(text).not.toContain('@'); // no e-mail, no name: values and ids only
      expect(text).not.toContain(c.plain.cookie);
    }
    // a refused change (stale) leaves no audit row behind
    expect((await patchSettings(c.plain, { free_text_default: 'health' }, '"1"')).status).toBe(412);
    expect(await auditRows(c.tenant.tenantId)).toHaveLength(2);
  });

  it('the first write also audits once (a row that did not exist before)', async () => {
    const c = await tenantWith('Patch audit first', null);
    expect((await patchSettings(c.plain, { free_text_default: 'health' }, '"0"')).status).toBe(200);
    expect(await auditRows(c.tenant.tenantId)).toHaveLength(1);
  });
});

describe('concurrent writes (really concurrent, repeated)', () => {
  const ROUNDS = 12;

  it('two first-ever PATCHes (both If-Match "0") at once: exactly one 200 and one 412, never a 500', async () => {
    for (let i = 0; i < ROUNDS; i++) {
      const c = await tenantWith(`Race first ${i}`, null);
      const [x, y] = await Promise.all([
        patchSettings(c.plain, { free_text_default: 'health' }, '"0"'),
        patchSettings(c.clinician, { free_text_default: 'health' }, '"0"'),
      ]);
      expect([x.status, y.status].sort(), `round ${i}`).toEqual([200, 412]);
      expect(await rowOf(c.tenant.tenantId), `round ${i}`).toEqual({
        free_text_default: 'health',
        version: 1,
      });
      expect(await auditRows(c.tenant.tenantId), `round ${i}`).toHaveLength(1); // the loser audits nothing
    }
  });

  it('two changes with the same If-Match "N" at once: exactly one 200 and one 412, the version rises by one', async () => {
    for (let i = 0; i < ROUNDS; i++) {
      const c = await tenantWith(`Race later ${i}`, 'normal');
      const [x, y] = await Promise.all([
        patchSettings(c.plain, { free_text_default: 'health' }, '"1"'),
        patchSettings(c.clinician, { free_text_default: 'health' }, '"1"'),
      ]);
      expect([x.status, y.status].sort(), `round ${i}`).toEqual([200, 412]);
      expect(await rowOf(c.tenant.tenantId), `round ${i}`).toEqual({
        free_text_default: 'health',
        version: 2,
      });
      expect(await auditRows(c.tenant.tenantId), `round ${i}`).toHaveLength(1);
    }
  });

  it('a change racing a field creation gives a consistent answer: the field is health or normal, never refused with a 500', async () => {
    for (let i = 0; i < 6; i++) {
      const c = await tenantWith(`Race create ${i}`, 'normal');
      const [p, created] = await Promise.all([
        patchSettings(c.plain, { free_text_default: 'health' }, '"1"'),
        createField(c.clinician, {}),
      ]);
      expect(p.status, `round ${i}`).toBe(200);
      expect(created.status, `round ${i}`).toBe(201);
      expect(['normal', 'health']).toContain((await created.json()).classification);
    }
  });
});
