// Permission catalogue, field catalogue and the single enforcement point (S17-11, PADR-007, 036, 040).
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { cacheKey } from '../src/platform/cache/index.ts';
import { TestClock } from '../src/platform/clock/index.ts';
import { ProblemError } from '../src/platform/http/problems.ts';
import { addStaffMember } from '../src/platform/identity/index.ts';
import { uuidv7 } from '../src/platform/ids.ts';
import {
  addPermissionToRole,
  assignRole,
  createAccess,
  createRole,
  FieldCatalogue,
  Grants,
  PermissionCatalogue,
  platformPermissions,
  takeAwayDecision,
} from '../src/platform/policy/index.ts';
import {
  type ApiHarness,
  grantPermissions,
  grantTreatingPermissions,
  makeSession,
  startApi,
  withSession,
} from './support/api.ts';
import { createTestDb, makeTenant, type TestDb } from './support/db.ts';
import { testKeys } from './support/identity.ts';

let t: TestDb;
let A: Awaited<ReturnType<typeof makeTenant>>;
let B: Awaited<ReturnType<typeof makeTenant>>;
let locA2: string;
let api: ApiHarness;
const clock = new TestClock('2026-10-23T08:00:00Z');
const keys = testKeys();
const catalogue = platformPermissions();
let seq = 0;

async function member(tenantId: string) {
  return addStaffMember(t.db, keys, { tenantId, email: `policy-${++seq}.example@example.invalid` });
}
const asMember = (tenantId: string, id: string) =>
  t.db.withTenant(tenantId, async (tx) =>
    createAccess({ tx, catalogue, actor: { kind: 'membership', id }, clock }),
  );

beforeAll(async () => {
  t = await createTestDb();
  A = await makeTenant(t.db, 'Policy A', 'AE');
  B = await makeTenant(t.db, 'Policy B', 'IN');
  locA2 = await t.db.withTenant(A.tenantId, async ({ db }) => {
    const r = await db
      .insertInto('platform.location')
      .values({ name: 'Second', country_code: 'AE', time_zone: 'Asia/Dubai', phone_country: 'AE' })
      .returning('id')
      .executeTakeFirstOrThrow();
    return r.id;
  });
  api = await startApi(t.db, clock);
});
afterAll(async () => {
  await api?.stop();
  await t?.dispose();
});

describe('permission catalogue', () => {
  it('rejects a bad key and a clash, accepts the same definition twice', () => {
    const c = new PermissionCatalogue();
    expect(() => c.register({ key: 'nodot', module: 'x', description: 'd' })).toThrow();
    c.register({ key: 'x.view', module: 'x', description: 'd' });
    c.register({ key: 'x.view', module: 'x', description: 'd' });
    expect(() => c.register({ key: 'x.view', module: 'y', description: 'd' })).toThrow(/already registered/);
  });
});

describe('field catalogue', () => {
  const fields = new FieldCatalogue(catalogue);
  fields.register({
    id: 'contact.name',
    module: 'crm',
    entity: 'contact',
    type: 'text',
    label: 'Name',
    permission: 'locations.view',
    classification: 'normal',
  });
  fields.register({
    id: 'contact.note',
    module: 'crm',
    entity: 'contact',
    type: 'text',
    label: 'Note',
    permission: 'sensitive_data.view',
    classification: 'sensitive',
  });

  it('refuses a field with an unknown permission or the wrong tier permission', () => {
    expect(() =>
      fields.register({
        id: 'contact.x',
        module: 'crm',
        entity: 'contact',
        type: 'text',
        label: 'X',
        permission: 'nope.view',
        classification: 'normal',
      }),
    ).toThrow(/unknown permission/);
    expect(() =>
      fields.register({
        id: 'contact.y',
        module: 'crm',
        entity: 'contact',
        type: 'text',
        label: 'Y',
        permission: 'locations.view',
        classification: 'health',
      }),
    ).toThrow(/must be one of/);
    expect(() =>
      fields.register({
        id: 'other.z',
        module: 'crm',
        entity: 'contact',
        type: 'text',
        label: 'Z',
        permission: 'locations.view',
        classification: 'normal',
      }),
    ).toThrow(/entity/);
  });

  const reader = new Grants([{ permission: 'locations.view', scope: { type: 'tenant' } }]);
  it('omits unreadable fields (no nulls), and drops unknown ones', () => {
    const out = fields.project(reader, { 'contact.name': 'Asha', 'contact.note': 'x', 'contact.ghost': 1 });
    expect(out).toEqual({ 'contact.name': 'Asha' });
    expect('contact.note' in out).toBe(false);
  });

  it('a write is 403 field_not_permitted, a filter is 403 filter_not_permitted, never dropped', () => {
    expect(() => fields.assertWritable(reader, ['contact.note'])).toThrow(ProblemError);
    try {
      fields.assertWritable(reader, ['contact.name', 'contact.note']);
    } catch (e) {
      expect((e as ProblemError).code).toBe('field_not_permitted');
      expect((e as ProblemError).extra?.errors).toEqual([{ field: 'contact.note', code: 'not_permitted' }]);
    }
    try {
      fields.assertFilterable(reader, ['contact.note']);
    } catch (e) {
      expect((e as ProblemError).code).toBe('filter_not_permitted');
    }
    expect(() => fields.assertFilterable(reader, ['contact.name'])).not.toThrow();
  });

  it('fails closed on a missing or archived field and shows the viewer only their tiers', () => {
    expect(fields.canRead(reader, 'contact.missing')).toBe(false);
    fields.register({
      id: 'contact.old',
      module: 'crm',
      entity: 'contact',
      type: 'text',
      label: 'Old',
      permission: 'locations.view',
      classification: 'normal',
      archived: true,
    });
    expect(fields.canRead(reader, 'contact.old')).toBe(false);
    expect(fields.visibleTiers(reader)).toEqual(['normal']);
    const doctor = new Grants([{ permission: 'clinical_record.view', scope: { type: 'tenant' } }]);
    expect(fields.visibleTiers(doctor)).toEqual(['normal', 'health']);
  });
});

describe('grants and the enforcement point', () => {
  it('a Location grant covers that Location only; a tenant grant covers all', async () => {
    const m = await member(A.tenantId);
    await grantPermissions(
      t.db,
      A.tenantId,
      { kind: 'membership', id: m.membershipId },
      ['revenue.view'],
      A.locationIds[0],
    );
    const access = await asMember(A.tenantId, m.membershipId);
    const g = await t.db.withTenant(A.tenantId, async (tx) =>
      createAccess({ tx, catalogue, actor: { kind: 'membership', id: m.membershipId }, clock }).grants(),
    );
    expect(g.has('revenue.view', A.locationIds[0])).toBe(true);
    expect(g.has('revenue.view', locA2)).toBe(false);
    expect(g.has('revenue.view')).toBe(false); // a tenant-wide question needs a tenant-wide grant
    expect(g.locations('revenue.view')).toEqual({ locationIds: [A.locationIds[0]] });
    expect(g.locations('export.run')).toBe('none');
    expect(access).toBeDefined();
  });

  it('require throws forbidden; an expired assignment and a removed catalogue entry grant nothing', async () => {
    const m = await member(A.tenantId);
    await t.db.withTenant(A.tenantId, async ({ db }) => {
      const role = await db
        .insertInto('iam.role')
        .values({ name: `exp-${seq}` })
        .returning('id')
        .executeTakeFirstOrThrow();
      await db
        .insertInto('iam.role_permission')
        .values([
          { role_id: role.id, permission: 'export.run' },
          { role_id: role.id, permission: 'retired.thing' },
        ])
        .execute();
      await db
        .insertInto('iam.role_assignment')
        .values({
          role_id: role.id,
          membership_id: m.membershipId,
          scope_type: 'tenant',
          expires_at: new Date('2026-10-23T07:00:00Z'),
        })
        .execute();
    });
    const result = await t.db.withTenant(A.tenantId, async (tx) => {
      const access = createAccess({
        tx,
        catalogue,
        actor: { kind: 'membership', id: m.membershipId },
        clock,
      });
      return {
        canExport: await access.can('export.run'),
        err: await access.require('export.run').catch((e: unknown) => e),
      };
    });
    expect(result.canExport).toBe(false);
    expect((result.err as ProblemError).code).toBe('forbidden');
  });

  it('asking about a permission that is not in the catalogue is a programming error', async () => {
    const m = await member(A.tenantId);
    const access = await asMember(A.tenantId, m.membershipId);
    await expect(access.can('made.up')).rejects.toThrow(/unknown permission/);
  });
});

describe('escalation rule', () => {
  async function admin(permissions: string[]) {
    const m = await member(A.tenantId);
    await grantPermissions(t.db, A.tenantId, { kind: 'membership', id: m.membershipId }, permissions);
    return m.membershipId;
  }
  const run = <T>(actorId: string, fn: (c: Parameters<typeof createRole>[0]) => Promise<T>) =>
    t.db.withTenant(A.tenantId, async (tx) => {
      const actor = { kind: 'membership' as const, id: actorId };
      const actorGrants = await createAccess({ tx, catalogue, actor, clock }).grants();
      return fn({ tx, catalogue, actor, actorGrants, correlationId: uuidv7() });
    });
  const denials = () =>
    t.db.withTenant(A.tenantId, ({ db }) =>
      db
        .selectFrom('platform.audit_log')
        .select(['action', 'data'])
        .where('action', '=', 'access.escalation_denied')
        .execute(),
    );

  it('cannot create a role with a permission you lack; the denial is audited', async () => {
    const id = await admin(['roles.manage', 'locations.view']);
    const before = (await denials()).length;
    const ok = await run(id, (c) => createRole(c, `ok-${seq}`, ['locations.view']));
    expect(ok.ok).toBe(true);
    const bad = await run(id, (c) => createRole(c, `bad-${seq}`, ['locations.view', 'export.run']));
    expect(bad).toMatchObject({ ok: false, reason: 'escalation' });
    const after = await denials();
    expect(after.length).toBe(before + 1);
    expect(JSON.stringify(after.at(-1)?.data)).toContain('export.run');
  });

  it('without roles.manage nothing can be changed', async () => {
    const id = await admin(['locations.view']);
    expect(await run(id, (c) => createRole(c, `none-${seq}`, []))).toMatchObject({
      ok: false,
      reason: 'not_allowed',
    });
  });

  it('cannot assign a role to yourself, or add a permission to a role you hold', async () => {
    const id = await admin(['roles.manage', 'locations.view', 'export.run']);
    const created = await run(id, (c) => createRole(c, `r-${seq}`, ['locations.view']));
    const roleId = created.roleId as string;
    expect(
      await run(id, (c) => assignRole(c, { kind: 'membership', id }, roleId, { type: 'tenant' })),
    ).toMatchObject({ ok: false, reason: 'self_assign' });
    const other = await member(A.tenantId);
    expect(
      (
        await run(id, (c) =>
          assignRole(c, { kind: 'membership', id: other.membershipId }, roleId, { type: 'tenant' }),
        )
      ).ok,
    ).toBe(true);
    // the actor now also holds that role through someone else granting it: adding to it is self-escalation
    await t.db.withTenant(A.tenantId, ({ db }) =>
      db
        .insertInto('iam.role_assignment')
        .values({ role_id: roleId, membership_id: id, scope_type: 'tenant' })
        .execute(),
    );
    expect(await run(id, (c) => addPermissionToRole(c, roleId, 'export.run'))).toMatchObject({
      ok: false,
      reason: 'self_assign',
    });
  });

  it('a Location-scoped holder cannot hand out the permission tenant-wide', async () => {
    const m = await member(A.tenantId);
    await grantPermissions(t.db, A.tenantId, { kind: 'membership', id: m.membershipId }, [
      'roles.manage',
      'revenue.view',
    ]);
    const lim = await member(A.tenantId);
    // roles.manage is a tenant-wide permission; the revenue permission is held for one Location only
    await grantPermissions(t.db, A.tenantId, { kind: 'membership', id: lim.membershipId }, ['roles.manage']);
    await grantPermissions(
      t.db,
      A.tenantId,
      { kind: 'membership', id: lim.membershipId },
      ['revenue.view'],
      A.locationIds[0],
    );
    const other = await member(A.tenantId);
    const roleId = (await run(m.membershipId, (c) => createRole(c, `rev-${seq}`, ['revenue.view'])))
      .roleId as string;
    expect(
      await run(lim.membershipId, (c) =>
        assignRole(c, { kind: 'membership', id: other.membershipId }, roleId, { type: 'tenant' }),
      ),
    ).toMatchObject({ ok: false });
    expect(
      await run(lim.membershipId, (c) =>
        assignRole(c, { kind: 'membership', id: other.membershipId }, roleId, {
          type: 'location',
          locationId: locA2,
        }),
      ),
    ).toMatchObject({ ok: false });
    expect(
      (
        await run(lim.membershipId, (c) =>
          assignRole(c, { kind: 'membership', id: other.membershipId }, roleId, {
            type: 'location',
            locationId: A.locationIds[0] as string,
          }),
        )
      ).ok,
    ).toBe(true);
  });
});

describe('isolation: role tables', () => {
  it("another tenant's roles and assignments are invisible, and a cross-tenant link is refused", async () => {
    const m = await member(A.tenantId);
    await grantPermissions(t.db, A.tenantId, { kind: 'membership', id: m.membershipId }, ['export.run']);
    const seenByB = await t.db.withTenant(B.tenantId, async ({ db }) => ({
      roles: await db.selectFrom('iam.role').selectAll().where('name', 'like', 'test-%').execute(),
      perms: await db.selectFrom('iam.role_permission').selectAll().execute(),
      assigns: await db.selectFrom('iam.role_assignment').selectAll().execute(),
    }));
    expect(seenByB.roles).toHaveLength(0);
    expect(seenByB.perms).toHaveLength(0);
    expect(seenByB.assigns).toHaveLength(0);
    // tenant B tries to assign a role of tenant A's membership: the composite key refuses it
    const roleB = await t.db.withTenant(B.tenantId, ({ db }) =>
      db.insertInto('iam.role').values({ name: 'b-role' }).returning('id').executeTakeFirstOrThrow(),
    );
    await expect(
      t.db.withTenant(B.tenantId, ({ db }) =>
        db
          .insertInto('iam.role_assignment')
          .values({ role_id: roleB.id, membership_id: m.membershipId, scope_type: 'tenant' })
          .execute(),
      ),
    ).rejects.toThrow();
  });
});

describe('API: Locations go through the enforcement point', () => {
  const get = (path: string, cookie: string) => fetch(`${api.base}${path}`, withSession(cookie));

  it('no permission is 403; a Location-scoped viewer lists only theirs and gets 404 for the other', async () => {
    const none = await member(A.tenantId);
    const noneCookie = await makeSession(t.db, A.tenantId, none.membershipId, clock.now(), []);
    expect((await get('/v1/locations', noneCookie)).status).toBe(403);

    const one = await member(A.tenantId);
    await grantPermissions(
      t.db,
      A.tenantId,
      { kind: 'membership', id: one.membershipId },
      ['locations.view'],
      A.locationIds[0],
    );
    const cookie = await makeSession(t.db, A.tenantId, one.membershipId, clock.now(), []);
    const list = (await (await get('/v1/locations', cookie)).json()) as { data: { id: string }[] };
    expect(list.data.map((l) => l.id)).toEqual([A.locationIds[0]]);
    expect((await get(`/v1/locations/${A.locationIds[0]}`, cookie)).status).toBe(200);
    expect((await get(`/v1/locations/${locA2}`, cookie)).status).toBe(404);
  });
});

describe('the treating-doctor scope (M2-08)', () => {
  const treating = new Grants([{ permission: 'contacts.view', scope: { type: 'treating_doctor' } }]);
  const mixed = new Grants([
    { permission: 'contacts.view', scope: { type: 'treating_doctor' } },
    { permission: 'contacts.view', scope: { type: 'location', locationId: 'L1' } },
  ]);

  it('has(), hasAny() and locations() ignore it (default deny); only hasTreating() sees it', () => {
    expect(treating.has('contacts.view')).toBe(false);
    expect(treating.has('contacts.view', 'L1')).toBe(false);
    expect(treating.locations('contacts.view')).toBe('none');
    expect(treating.hasTreating('contacts.view')).toBe(true);
    expect(treating.hasTreating('deals.view')).toBe(false);
    // hasAny does not count it either: a route gated only by hasAny must not open to a scope it does not know
    expect(treating.hasAny('contacts.view')).toBe(false);
    // beside a Location grant, the Location answers are exactly the Location's
    expect(mixed.has('contacts.view', 'L1')).toBe(true);
    expect(mixed.has('contacts.view', 'L2')).toBe(false);
    expect(mixed.locations('contacts.view')).toEqual({ locationIds: ['L1'] });
  });

  it('a cache key tells a treating grant from a tenant-wide one; asTreating() is for one record only', () => {
    const tenant = new Grants([{ permission: 'contacts.view', scope: { type: 'tenant' } }]);
    expect(treating.fingerprint()).not.toBe(tenant.fingerprint());
    expect(treating.fingerprint()).toContain('treating');
    // two doctors with the same role reach different Contacts: their cache keys differ (owner = the Membership)
    const grantList = [{ permission: 'contacts.view', scope: { type: 'treating_doctor' as const } }];
    const one = new Grants(grantList, 'membership-one');
    const two = new Grants(grantList, 'membership-two');
    expect(one.fingerprint()).not.toBe(two.fingerprint());
    const tenantId = uuidv7();
    expect(cacheKey({ tenantId, namespace: 'x.y', scope: one })).not.toBe(
      cacheKey({ tenantId, namespace: 'x.y', scope: two }),
    );
    expect(new Grants(grantList, 'membership-one').fingerprint()).toBe(one.fingerprint());
    const lifted = new Grants([
      { permission: 'health_data.view', scope: { type: 'treating_doctor' } },
    ]).asTreating();
    expect(lifted.has('health_data.view')).toBe(true);
    // the original is untouched
    expect(treating.has('contacts.view')).toBe(false);
  });

  it('loadGrants reads an assignment in the scope as a treating grant, without a Location', async () => {
    const m = await member(A.tenantId);
    await grantTreatingPermissions(t.db, A.tenantId, { kind: 'membership', id: m.membershipId }, [
      'revenue.view',
    ]);
    const g = await t.db.withTenant(A.tenantId, (tx) =>
      createAccess({ tx, catalogue, actor: { kind: 'membership', id: m.membershipId }, clock }).grants(),
    );
    expect(g.hasTreating('revenue.view')).toBe(true);
    expect(g.has('revenue.view')).toBe(false);
    expect(g.locations('revenue.view')).toBe('none');
  });

  it('the database refuses a treating assignment that names a Location, and a scope that is not enforced', async () => {
    const m = await member(A.tenantId);
    const role = await t.db.withTenant(A.tenantId, ({ db }) =>
      db
        .insertInto('iam.role')
        .values({ name: `chk-${++seq}` })
        .returning('id')
        .executeTakeFirstOrThrow(),
    );
    const assign = (scope_type: string, location_id: string | null) =>
      t.db.withTenant(A.tenantId, ({ db }) =>
        db
          .insertInto('iam.role_assignment')
          .values({
            role_id: role.id,
            membership_id: m.membershipId,
            scope_type: scope_type as 'tenant',
            location_id,
          })
          .execute(),
      );
    await expect(assign('treating_doctor', A.locationIds[0] as string)).rejects.toMatchObject({
      code: '23514',
    });
    await expect(assign('break_glass', null)).rejects.toMatchObject({ code: '23514' });
    await expect(assign('treating_doctor', null)).resolves.toBeDefined();
  });

  describe('escalation', () => {
    const holder = async (permissions: string[], how: 'tenant' | 'treating') => {
      const m = await member(A.tenantId);
      const actor = { kind: 'membership' as const, id: m.membershipId };
      await grantPermissions(t.db, A.tenantId, actor, ['roles.manage']);
      if (how === 'tenant') await grantPermissions(t.db, A.tenantId, actor, permissions);
      else await grantTreatingPermissions(t.db, A.tenantId, actor, permissions);
      return m.membershipId;
    };
    const run = <T>(actorId: string, fn: (c: Parameters<typeof createRole>[0]) => Promise<T>) =>
      t.db.withTenant(A.tenantId, async (tx) => {
        const actor = { kind: 'membership' as const, id: actorId };
        const actorGrants = await createAccess({ tx, catalogue, actor, clock }).grants();
        return fn({ tx, catalogue, actor, actorGrants, correlationId: uuidv7() });
      });
    const roleWith = async (permission: string) => {
      const maker = await holder([permission], 'tenant');
      return (await run(maker, (c) => createRole(c, `esc-${++seq}`, [permission]))).roleId as string;
    };

    it('a tenant-wide holder may give treating scope; a treating holder may give treating scope only', async () => {
      const roleId = await roleWith('revenue.view');
      const target = { kind: 'membership' as const, id: (await member(A.tenantId)).membershipId };
      const tenantHolder = await holder(['revenue.view'], 'tenant');
      expect(
        await run(tenantHolder, (c) => assignRole(c, target, roleId, { type: 'treating_doctor' })),
      ).toEqual({
        ok: true,
      });
      const treatingHolder = await holder(['revenue.view'], 'treating');
      const t2 = { kind: 'membership' as const, id: (await member(A.tenantId)).membershipId };
      expect(
        await run(treatingHolder, (c) => assignRole(c, t2, roleId, { type: 'treating_doctor' })),
      ).toEqual({
        ok: true,
      });
      // treating is narrower than tenant-wide or one Location: a treating holder cannot give either
      const t3 = { kind: 'membership' as const, id: (await member(A.tenantId)).membershipId };
      expect(await run(treatingHolder, (c) => assignRole(c, t3, roleId, { type: 'tenant' }))).toMatchObject({
        ok: false,
        reason: 'escalation',
      });
      expect(
        await run(treatingHolder, (c) =>
          assignRole(c, t3, roleId, { type: 'location', locationId: A.locationIds[0] as string }),
        ),
      ).toMatchObject({ ok: false, reason: 'escalation' });
    });

    it('someone who does not hold the permission at all cannot give it in treating scope', async () => {
      const roleId = await roleWith('revenue.view');
      const nobody = await holder(['locations.view'], 'tenant');
      const target = { kind: 'membership' as const, id: (await member(A.tenantId)).membershipId };
      expect(
        await run(nobody, (c) => assignRole(c, target, roleId, { type: 'treating_doctor' })),
      ).toMatchObject({
        ok: false,
        reason: 'escalation',
      });
    });

    it('taking a treating assignment away needs the right to give it', async () => {
      const roleId = await roleWith('revenue.view');
      const target = { kind: 'membership' as const, id: (await member(A.tenantId)).membershipId };
      await t.db.withTenant(A.tenantId, ({ db }) =>
        db
          .insertInto('iam.role_assignment')
          .values({ role_id: roleId, membership_id: target.id, scope_type: 'treating_doctor' })
          .execute(),
      );
      const nobody = await holder(['locations.view'], 'tenant');
      const allowed = await holder(['revenue.view'], 'treating');
      expect(await run(nobody, (c) => takeAwayDecision(c, target, null, clock.now()))).toMatchObject({
        ok: false,
        reason: 'escalation',
      });
      expect(await run(allowed, (c) => takeAwayDecision(c, target, null, clock.now()))).toEqual({ ok: true });
      // keeping that very assignment means nothing is taken away
      expect(
        await run(nobody, (c) =>
          takeAwayDecision(c, target, [{ roleId, scope: { type: 'treating_doctor' } }], clock.now()),
        ),
      ).toEqual({ ok: true });
    });
  });
});
