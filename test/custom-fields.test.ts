// Custom fields (M1-03, PADR-004, 036): definitions, validation, typed index (range, sort, per-tenant unique),
// field visibility and tenant isolation. Synthetic data only.
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { TestClock } from '../src/platform/clock/index.ts';
import {
  type Actor,
  applyFieldValues,
  archiveFieldDefinition,
  catalogueFor,
  catalogueId,
  createFieldDefinition,
  deleteFieldIndexRows,
  type FieldDefinition,
  FieldRejected,
  getFieldDefinition,
  queryFieldIndex,
  updateFieldDefinition,
} from '../src/platform/fields/index.ts';
import { ProblemError } from '../src/platform/http/problems.ts';
import { uuidv7 } from '../src/platform/ids.ts';
import { Grants, platformPermissions } from '../src/platform/policy/index.ts';
import { createTestDb, makeTenant, type TestDb } from './support/db.ts';

let t: TestDb;
let A: Awaited<ReturnType<typeof makeTenant>>;
let B: Awaited<ReturnType<typeof makeTenant>>;
const clock = new TestClock('2026-11-04T08:00:00Z');
const perms = platformPermissions();
const actor: Actor = { actorType: 'system', actorId: null, correlationId: uuidv7() };
const grant = (...p: string[]) =>
  new Grants(p.map((permission) => ({ permission, scope: { type: 'tenant' as const } })));
const staff = grant('locations.view');
const clinician = grant('locations.view', 'health_data.view');
const P = 'locations.view';

let age: FieldDefinition;
let since: FieldDefinition;
let code: FieldDefinition;
let note: FieldDefinition;
let tier: FieldDefinition;
let hiddenCode: FieldDefinition;
const r = { one: uuidv7(), two: uuidv7(), three: uuidv7(), four: uuidv7() };

const apply = (
  tenantId: string,
  recordId: string,
  changes: Record<string, unknown>,
  grants: Grants = clinician,
  extra: { current?: Record<string, unknown>; isCreate?: boolean; asExternalOwner?: string } = {},
) =>
  t.db.withTenant(tenantId, async (tx) =>
    applyFieldValues(tx, clock, {
      entityType: 'contact',
      recordId,
      current: extra.current ?? {},
      changes,
      grants,
      catalogue: await catalogueFor(tx, perms, 'contact'),
      ...extra,
    }),
  );

const query = (
  tenantId: string,
  q: Omit<Parameters<typeof queryFieldIndex>[1], 'catalogue' | 'entityType' | 'grants'>,
  grants = staff,
) =>
  t.db.withTenant(tenantId, async (tx) =>
    queryFieldIndex(tx, {
      entityType: 'contact',
      grants,
      catalogue: await catalogueFor(tx, perms, 'contact'),
      ...q,
    }),
  );

beforeAll(async () => {
  t = await createTestDb();
  A = await makeTenant(t.db, 'Fields A');
  B = await makeTenant(t.db, 'Fields B');
  await t.db.withTenant(A.tenantId, async (tx) => {
    const mk = (i: Parameters<typeof createFieldDefinition>[4]) =>
      createFieldDefinition(tx, clock, perms, actor, i);
    age = await mk({
      entityType: 'contact',
      key: 'age',
      label: 'Age',
      type: 'number',
      permission: P,
      filterable: true,
      validation: { min: 0, max: 130 },
    });
    since = await mk({
      entityType: 'contact',
      key: 'patient_since',
      label: 'Patient since',
      type: 'date',
      permission: P,
      filterable: true,
    });
    code = await mk({
      entityType: 'contact',
      key: 'member_no',
      label: 'Member number',
      type: 'text',
      permission: P,
      filterable: true,
      unique: true,
      validation: { maxLength: 20 },
    });
    note = await mk({
      entityType: 'contact',
      key: 'note',
      label: 'Note',
      type: 'text',
      permission: 'health_data.view',
      classification: 'health',
    });
    tier = await mk({
      entityType: 'contact',
      key: 'tier',
      label: 'Tier',
      type: 'choice',
      permission: P,
      filterable: true,
      options: [{ label: 'Gold' }, { label: 'Silver' }],
    });
    hiddenCode = await mk({
      entityType: 'contact',
      key: 'hidden_code',
      label: 'Hidden code',
      type: 'text',
      permission: 'health_data.view',
      classification: 'health',
      filterable: true,
      unique: true,
    });
  });
  await t.db.withTenant(B.tenantId, async (tx) => {
    await createFieldDefinition(tx, clock, perms, actor, {
      entityType: 'contact',
      key: 'member_no',
      label: 'Member number',
      type: 'text',
      permission: P,
      filterable: true,
      unique: true,
    });
  });
});

afterAll(async () => {
  await t.dispose();
});

describe('definitions', () => {
  it('stores ids and keys that never change, with option ids and tier defaults', async () => {
    expect(tier.options).toHaveLength(2);
    expect(tier.options[0]?.id).toMatch(/^[0-9a-f-]{36}$/);
    expect(age.searchable).toBe(false); // number
    expect(note.searchable).toBe(false); // health text: off by default
    expect(catalogueId(age)).toBe(`contact.cf_${age.id.replaceAll('-', '')}`);
  });

  it('refuses a key that is reused, a tier field with the wrong permission, and bad choice options', async () => {
    await t.db.withTenant(A.tenantId, async (tx) => {
      await expect(
        createFieldDefinition(tx, clock, perms, actor, {
          entityType: 'contact',
          key: 'age',
          label: 'Again',
          type: 'number',
          permission: P,
        }),
      ).rejects.toMatchObject({ code: 'invalid_definition' });
    });
    await t.db.withTenant(A.tenantId, async (tx) => {
      await expect(
        createFieldDefinition(tx, clock, perms, actor, {
          entityType: 'contact',
          key: 'x1',
          label: 'X',
          type: 'text',
          permission: P,
          classification: 'health',
        }),
      ).rejects.toMatchObject({ code: 'invalid_definition' });
      await expect(
        createFieldDefinition(tx, clock, perms, actor, {
          entityType: 'contact',
          key: 'x2',
          label: 'X',
          type: 'choice',
          permission: P,
        }),
      ).rejects.toMatchObject({ code: 'invalid_definition' });
      await expect(
        createFieldDefinition(tx, clock, perms, actor, {
          entityType: 'contact',
          key: 'x3',
          label: 'X',
          type: 'text',
          permission: P,
          erasureClass: 'keep_for_counts',
        }),
      ).rejects.toMatchObject({ code: 'invalid_definition' });
    });
  });

  it('adds and retires options but never removes them; a retired option is refused for new values', async () => {
    await t.db.withTenant(A.tenantId, async (tx) => {
      const goldId = tier.options[0]?.id as string;
      const u = await updateFieldDefinition(tx, clock, actor, tier.id, {
        addOptions: [{ label: 'Bronze' }],
        retireOptionIds: [goldId],
      });
      expect(u.options).toHaveLength(3);
      expect(u.options.find((o) => o.id === goldId)?.retired).toBe(true);
      expect(u.version).toBe(2);
    });
    await expect(apply(A.tenantId, r.one, { [tier.id]: tier.options[0]?.id })).rejects.toMatchObject({
      code: 'invalid_value',
    });
    await expect(apply(A.tenantId, r.one, { [tier.id]: tier.options[1]?.id })).resolves.toBeTruthy();
  });

  it('writes an audit row per change', async () => {
    const rows = await t.db.withTenant(A.tenantId, (tx) =>
      tx.db.selectFrom('platform.audit_log').select('action').where('entity_id', '=', age.id).execute(),
    );
    expect(rows.map((x) => x.action)).toContain('field_definition.created');
  });
});

describe('values and the typed index', () => {
  beforeAll(async () => {
    await apply(A.tenantId, r.one, { [age.id]: 31, [since.id]: '2024-03-01', [code.id]: 'M-100' });
    await apply(A.tenantId, r.two, { [age.id]: 7, [since.id]: '2025-01-15', [code.id]: 'M-200' });
    await apply(A.tenantId, r.three, { [age.id]: 64.5, [since.id]: '2023-12-31' });
    await apply(B.tenantId, r.four, { [(await tenantDef(B.tenantId, 'member_no')).id]: 'M-100' });
  });
  const tenantDef = (tenantId: string, key: string) =>
    t.db.withTenant(tenantId, async (tx) => {
      const row = await tx.db
        .selectFrom('platform.field_definition')
        .select('id')
        .where('key', '=', key)
        .executeTakeFirstOrThrow();
      return { id: row.id };
    });

  it('filters by a number range and sorts both ways', async () => {
    const range = await query(A.tenantId, { fieldId: age.id, gte: 10, lte: 70, sort: 'desc' });
    expect(range.map((x) => x.recordId)).toEqual([r.three, r.one]);
    const asc = await query(A.tenantId, { fieldId: age.id, sort: 'asc' });
    expect(asc.map((x) => x.recordId)).toEqual([r.two, r.one, r.three]);
  });

  it('filters and sorts dates', async () => {
    const rows = await query(A.tenantId, { fieldId: since.id, gte: '2024-01-01', sort: 'asc' });
    expect(rows.map((x) => x.recordId)).toEqual([r.one, r.two]);
  });

  it('refuses a duplicate unique value, allows the same record to keep it, and allows it in another tenant', async () => {
    await expect(apply(A.tenantId, r.three, { [code.id]: ' m-100 ' })).rejects.toMatchObject({
      code: 'duplicate_value',
      fieldId: code.id,
    });
    await expect(apply(A.tenantId, r.one, { [code.id]: 'M-100' })).resolves.toBeTruthy();
    // tenant B already holds M-100 (see beforeAll) without any clash
    const rows = await t.db.withTenant(B.tenantId, (tx) =>
      tx.db.selectFrom('platform.field_value_index').select('unique_key').execute(),
    );
    expect(rows).toHaveLength(1);
  });

  it('a duplicate error names only a definition id, never the value', async () => {
    const e = await apply(A.tenantId, r.three, { [code.id]: 'M-200' }).catch((x) => x);
    expect(e).toBeInstanceOf(FieldRejected);
    expect(JSON.stringify({ message: e.message, code: e.code, fieldId: e.fieldId })).not.toContain('M-200');
  });

  it('two writers racing for one unique value: one wins', async () => {
    const [x, y] = await Promise.allSettled([
      apply(A.tenantId, uuidv7(), { [code.id]: 'RACE-1' }),
      apply(A.tenantId, uuidv7(), { [code.id]: 'RACE-1' }),
    ]);
    expect([x.status, y.status].sort()).toEqual(['fulfilled', 'rejected']);
  });

  it('rejects wrong types, ranges, lengths and impossible dates', async () => {
    for (const changes of [
      { [age.id]: '31' },
      { [age.id]: 200 },
      { [age.id]: Number.NaN },
      { [code.id]: 'x'.repeat(21) },
      { [since.id]: '2024-02-31' },
      { [since.id]: '01/02/2024' },
    ]) {
      await expect(apply(A.tenantId, uuidv7(), changes)).rejects.toMatchObject({ code: 'invalid_value' });
    }
  });

  it('clears a value and its index row; erasure removes all rows of the record', async () => {
    const id = uuidv7();
    const stored = await apply(A.tenantId, id, { [age.id]: 50, [since.id]: '2020-05-05' });
    await apply(A.tenantId, id, { [age.id]: null }, clinician, { current: stored });
    const count = () =>
      t.db.withTenant(
        A.tenantId,
        async (tx) =>
          (
            await tx.db
              .selectFrom('platform.field_value_index')
              .select('field_id')
              .where('record_id', '=', id)
              .execute()
          ).length,
      );
    expect(await count()).toBe(1);
    await t.db.withTenant(A.tenantId, (tx) => deleteFieldIndexRows(tx, 'contact', id));
    expect(await count()).toBe(0);
  });

  it('keeps the other keys of the stored JSONB when one field changes', async () => {
    const out = await apply(A.tenantId, r.two, { [age.id]: 8 }, clinician, {
      current: { [since.id]: '2025-01-15', other: 1 },
    });
    expect(out).toEqual({ [since.id]: '2025-01-15', other: 1, [age.id]: 8 });
  });

  it('refuses required fields on create, but only those the writer can see', async () => {
    await t.db.withTenant(A.tenantId, async (tx) => {
      await createFieldDefinition(tx, clock, perms, actor, {
        entityType: 'contact',
        key: 'req_visible',
        label: 'R',
        type: 'text',
        permission: P,
        required: true,
      });
      await createFieldDefinition(tx, clock, perms, actor, {
        entityType: 'contact',
        key: 'req_health',
        label: 'H',
        type: 'text',
        permission: 'health_data.view',
        classification: 'health',
        required: true,
      });
    });
    await expect(apply(A.tenantId, uuidv7(), {}, staff, { isCreate: true })).rejects.toMatchObject({
      code: 'required',
    });
    const defs = await t.db.withTenant(A.tenantId, (tx) =>
      tx.db
        .selectFrom('platform.field_definition')
        .select(['id', 'key'])
        .where('key', 'in', ['req_visible'])
        .execute(),
    );
    const vis = defs[0]?.id as string;
    // a staff writer who cannot see the health field is not blocked by it
    await expect(
      apply(A.tenantId, uuidv7(), { [vis]: 'ok' }, staff, { isCreate: true }),
    ).resolves.toBeTruthy();
  });
});

describe('visibility (PADR-036)', () => {
  it('a viewer without permission cannot write, filter or sort a hidden field; errors name no value', async () => {
    await apply(A.tenantId, r.one, { [hiddenCode.id]: 'SECRET-9', [note.id]: 'synthetic note' });
    const w = await apply(A.tenantId, uuidv7(), { [hiddenCode.id]: 'SECRET-9' }, staff).catch((x) => x);
    expect(w).toBeInstanceOf(ProblemError);
    expect(w.code).toBe('field_not_permitted');
    // the duplicate is NOT reported to a viewer who cannot read the field
    expect(JSON.stringify(w.extra)).not.toContain('SECRET-9');
    const f = await query(A.tenantId, { fieldId: hiddenCode.id, eq: 'SECRET-9' }, staff).catch((x) => x);
    expect(f.code).toBe('filter_not_permitted');
    const s = await query(A.tenantId, { fieldId: hiddenCode.id, sort: 'asc' }, staff).catch((x) => x);
    expect(s.code).toBe('filter_not_permitted');
    const ok = await query(A.tenantId, { fieldId: hiddenCode.id, eq: 'SECRET-9' }, clinician);
    expect(ok.map((x) => x.recordId)).toEqual([r.one]);
  });

  it('the catalogue omits hidden definitions for a viewer without permission', async () => {
    const cat = await t.db.withTenant(A.tenantId, (tx) => catalogueFor(tx, perms, 'contact'));
    const stored = { [age.id]: 1, [note.id]: 'x' };
    const projected = cat.project(
      staff,
      Object.fromEntries(
        Object.entries(stored).map(([k, v]) => [k === age.id ? catalogueId(age) : catalogueId(note), v]),
      ),
    );
    expect(Object.keys(projected)).toEqual([catalogueId(age)]);
  });
});

describe('archive and external owners', () => {
  it('an archived field refuses writes and queries fail closed', async () => {
    const d = await t.db.withTenant(A.tenantId, async (tx) => {
      const x = await createFieldDefinition(tx, clock, perms, actor, {
        entityType: 'contact',
        key: 'old',
        label: 'Old',
        type: 'number',
        permission: P,
        filterable: true,
      });
      await archiveFieldDefinition(tx, clock, actor, x.id);
      return x;
    });
    await expect(apply(A.tenantId, uuidv7(), { [d.id]: 1 })).rejects.toMatchObject({
      code: 'field_archived',
    });
    const q = await query(A.tenantId, { fieldId: d.id }).catch((x) => x);
    expect(q.code).toBe('filter_not_permitted');
    // key is not reusable
    await t.db.withTenant(A.tenantId, async (tx) => {
      await expect(
        createFieldDefinition(tx, clock, perms, actor, {
          entityType: 'contact',
          key: 'old',
          label: 'Old',
          type: 'number',
          permission: P,
        }),
      ).rejects.toMatchObject({ code: 'invalid_definition' });
    });
  });

  it('a field owned by an external system is read-only except for its owner', async () => {
    const d = await t.db.withTenant(A.tenantId, (tx) =>
      createFieldDefinition(tx, clock, perms, actor, {
        entityType: 'contact',
        key: 'unite_pin',
        label: 'PIN',
        type: 'text',
        permission: P,
        externalOwner: 'unite',
      }),
    );
    const e = await apply(A.tenantId, uuidv7(), { [d.id]: 'P-1' }).catch((x) => x);
    expect(e.code).toBe('field_owned_by_external_system');
    await expect(
      apply(A.tenantId, uuidv7(), { [d.id]: 'P-1' }, clinician, { asExternalOwner: 'unite' }),
    ).resolves.toBeTruthy();
  });
});

describe('tenant isolation', () => {
  it("another tenant's definition id answers not found, like an unknown one", async () => {
    const other = await t.db.withTenant(A.tenantId, (tx) => getFieldDefinition(tx, code.id));
    expect(other).toBeDefined();
    const fromB = await t.db.withTenant(B.tenantId, (tx) => getFieldDefinition(tx, code.id));
    expect(fromB).toBeUndefined();
    const a = await query(B.tenantId, { fieldId: code.id }).catch((x) => x);
    const u = await query(B.tenantId, { fieldId: uuidv7() }).catch((x) => x);
    expect(a.code).toBe('not_found');
    expect(JSON.stringify(a.extra)).toBe(JSON.stringify(u.extra));
    await expect(apply(B.tenantId, uuidv7(), { [code.id]: 'z' })).rejects.toMatchObject({
      code: 'unknown_field',
    });
    await expect(
      t.db.withTenant(B.tenantId, (tx) => updateFieldDefinition(tx, clock, actor, code.id, { label: 'x' })),
    ).rejects.toMatchObject({ code: 'not_found' });
  });

  it('the index never crosses tenants; the app role has no delete on definitions', async () => {
    const rows = await t.db.withTenant(B.tenantId, (tx) =>
      tx.db.selectFrom('platform.field_value_index').select('record_id').execute(),
    );
    expect(rows.map((x) => x.record_id)).toEqual([r.four]);
    const c = await t.raw('crm_app');
    await expect(c.query('delete from platform.field_definition')).rejects.toThrow(/permission denied/);
    await expect(c.query(`update platform.field_definition set key = 'zz'`)).rejects.toThrow(
      /permission denied/,
    );
  });

  it('cannot insert an index row that points at another tenant’s definition', async () => {
    await expect(
      t.db.withTenant(B.tenantId, (tx) =>
        tx.db
          .insertInto('platform.field_value_index')
          .values({
            entity_type: 'contact',
            record_id: uuidv7(),
            field_id: code.id,
            value_text: 'x',
            value_number: null,
            value_bool: null,
            value_date: null,
            value_ts: null,
            unique_key: null,
            updated_at: clock.now(),
          })
          .execute(),
      ),
    ).rejects.toThrow(/foreign key/);
  });

  it('both tables have FORCE row level security and only the standard policy (A1 catalog)', async () => {
    const c = await t.raw('postgres');
    const res = await c.query(
      `select c.relname, c.relrowsecurity, c.relforcerowsecurity,
              (select array_agg(pg_get_expr(p.polqual, p.polrelid)) from pg_policy p where p.polrelid = c.oid) as policies
         from pg_class c where c.oid in ('platform.field_definition'::regclass, 'platform.field_value_index'::regclass)`,
    );
    expect(res.rows).toHaveLength(2);
    for (const row of res.rows) {
      expect(row.relrowsecurity).toBe(true);
      expect(row.relforcerowsecurity).toBe(true);
      expect(row.policies).toEqual(['(tenant_id = platform.current_tenant_id())']);
    }
  });

  it('the unique value is stored as a hash, never as the raw value', async () => {
    const rows = await t.db.withTenant(A.tenantId, (tx) =>
      tx.db
        .selectFrom('platform.field_value_index')
        .select('unique_key')
        .where('unique_key', 'is not', null)
        .execute(),
    );
    expect(rows.length).toBeGreaterThan(0);
    for (const x of rows) expect(x.unique_key).toMatch(/^[0-9a-f]{64}$/);
  });
});
