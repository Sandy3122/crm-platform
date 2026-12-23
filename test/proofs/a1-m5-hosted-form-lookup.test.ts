// Proof A1 and A10 (c), M5-07: the public hosted-form key lookup (`lookupHostedFormByKey`, src/platform/inbound/
// hosted-form-public.ts) is the one place a request without a tenant finds a tenant, through the router role and the
// approved read of migration 000040 (id, tenant_id, form_key, status, allowed_origins and the two rate limits, across
// tenants). PADR-003, 019, 045; the 000040 audit condition: a form key is unique only inside one tenant, so a key that
// matches more than one form answers like an unknown key. Written before the code, from the criteria.
//
//   1. each tenant's own form is found with the right tenant id, form id and settings (so the test cannot pass by
//      finding nothing); unknown keys, other letter cases and empty keys find nothing;
//   2. a key in TWO tenants is undefined whichever tenant asks and whichever form is active or disabled: never a pick;
//   3. the lookup reads through the router role only;
//   4. the router role itself (raw connection, outside the helper) reads the approved columns across tenants and
//      nothing else: no other column of the form, no answers, no inbox payload, no contact data, and it cannot write.
// The router's column list is also pinned by the db catalog check (tools/checks/db-catalog.ts, with mutation cases in
// a1-tenant-isolation). Synthetic data only.
import { randomBytes } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { Database } from '../../src/platform/db/index.ts';
import { uuidv7 } from '../../src/platform/ids.ts';
import { createHostedForm } from '../../src/platform/inbound/index.ts';
import { createTestDb, makeTenant, type TestDb } from '../support/db.ts';

type Tenant = Awaited<ReturnType<typeof makeTenant>>;
let t: TestDb;
let A: Tenant;
let B: Tenant;
const keyA = randomBytes(24).toString('base64url');
const keyB = randomBytes(24).toString('base64url');
let formA: string;
let formB: string;

// the module does not exist before the code: a dynamic import keeps the raw-role tests running on their own
const lookup = async (db: Database, key: string) =>
  (await import('../../src/platform/inbound/hosted-form-public.ts')).lookupHostedFormByKey(db, key);

const form = (tenant: Tenant, key: string, o: { origins: string[]; perForm?: number; perSource?: number }) =>
  t.db.withTenant(tenant.tenantId, (tx) =>
    createHostedForm(tx, {
      formKey: key,
      allowedOrigins: o.origins,
      ...(o.perForm !== undefined ? { rateLimitPerMinute: o.perForm } : {}),
      ...(o.perSource !== undefined ? { rateLimitPerSourcePerMinute: o.perSource } : {}),
    }),
  );
const disable = (tenant: Tenant, id: string) =>
  t.db.withTenant(tenant.tenantId, async (tx) => {
    await tx.db.updateTable('inbound.hosted_form').set({ status: 'disabled' }).where('id', '=', id).execute();
  });

beforeAll(async () => {
  t = await createTestDb();
  A = await makeTenant(t.db, 'Lookup A', 'AE');
  B = await makeTenant(t.db, 'Lookup B', 'IN');
  formA = await form(A, keyA, {
    origins: ['https://a1.example.com', 'https://a2.example.com'],
    perForm: 120,
    perSource: 7,
  });
  formB = await form(B, keyB, { origins: ['https://b1.example.com'], perForm: 33, perSource: 4 });
  // a stored answer, so the "cannot read answers" checks have something to refuse
  await t.db.withTenant(A.tenantId, async (tx) => {
    const e = await tx.db
      .insertInto('inbound.inbox')
      .values({
        hosted_form_id: formA,
        system: 'hosted_form',
        vendor_event_id: `${formA}:sub_lookup_0001`,
        event_type: 'form.submitted',
        source: 'hosted_form',
        payload: JSON.stringify({ submission_id: 'sub_lookup_0001' }),
      })
      .returning('id')
      .executeTakeFirstOrThrow();
    await tx.db
      .insertInto('inbound.hosted_submission')
      .values({
        inbox_id: e.id,
        answers: JSON.stringify({ fields: { full_name: ['Synthetic Lookup Person'] } }),
      })
      .execute();
  });
}, 60_000);
afterAll(async () => t?.dispose());

describe('A1: the lookup finds a form by its key, across tenants, and tells which tenant owns it', () => {
  it("each tenant's own form is found with its tenant id, form id and settings", async () => {
    expect(await lookup(t.db, keyA)).toEqual({
      tenantId: A.tenantId,
      formId: formA,
      status: 'active',
      allowedOrigins: ['https://a1.example.com', 'https://a2.example.com'],
      ratePerMinute: 120,
      ratePerSource: 7,
    });
    expect(await lookup(t.db, keyB)).toEqual({
      tenantId: B.tenantId,
      formId: formB,
      status: 'active',
      allowedOrigins: ['https://b1.example.com'],
      ratePerMinute: 33,
      ratePerSource: 4,
    });
  });

  it('a disabled form is still found, with its status (the route answers it like an unknown key)', async () => {
    const key = randomBytes(24).toString('base64url');
    const id = await form(A, key, { origins: ['https://off.example.com'] });
    await disable(A, id);
    expect(await lookup(t.db, key)).toMatchObject({ tenantId: A.tenantId, formId: id, status: 'disabled' });
  });

  it('an unknown key, another letter case, a key with a space and an empty key find nothing', async () => {
    const swapped = keyA.replace(/[a-z]/i, (c) =>
      c === c.toLowerCase() ? c.toUpperCase() : c.toLowerCase(),
    );
    expect(swapped).not.toBe(keyA);
    for (const key of [`unknown-${uuidv7()}`, swapped, `${keyA} `, '', '%', "' or true --"])
      expect(await lookup(t.db, key), JSON.stringify(key)).toBeUndefined();
  });
});

describe('A1: a key that matches more than one form is undefined (the 000040 audit condition)', () => {
  it('the same key in two tenants answers undefined, never one of them', async () => {
    const key = randomBytes(24).toString('base64url');
    const fa = await form(A, key, { origins: ['https://one.example.com'] });
    // control: with one form the key is found, and it is tenant A's
    expect(await lookup(t.db, key)).toMatchObject({ tenantId: A.tenantId, formId: fa });
    const fb = await form(B, key, { origins: ['https://two.example.com'] });
    expect(fb).not.toBe(fa);
    expect(await lookup(t.db, key)).toBeUndefined();
    // and the tenants' own other keys are untouched by it
    expect(await lookup(t.db, keyA)).toMatchObject({ tenantId: A.tenantId });
    expect(await lookup(t.db, keyB)).toMatchObject({ tenantId: B.tenantId });
  });

  it('a disabled duplicate still makes the key ambiguous (a disabled row matches the key too)', async () => {
    const key = randomBytes(24).toString('base64url');
    await form(A, key, { origins: ['https://one.example.com'] });
    const fb = await form(B, key, { origins: ['https://two.example.com'] });
    await disable(B, fb);
    expect(await lookup(t.db, key)).toBeUndefined();
  });

  it('one key in three tenants is undefined as well', async () => {
    const key = randomBytes(24).toString('base64url');
    await form(A, key, { origins: ['https://one.example.com'] });
    await form(B, key, { origins: ['https://two.example.com'] });
    const c = await makeTenant(t.db, 'Lookup C', 'AE');
    await form(c, key, { origins: ['https://three.example.com'] });
    expect(await lookup(t.db, key)).toBeUndefined();
  });
});

describe('A1: the lookup reads through the router role only', () => {
  it('with every other role pointed at nothing, the lookup still answers', async () => {
    const broken = { user: 'crm_nobody', password: 'wrong', poolSize: 1 };
    const only = new Database({
      ...t.config,
      app: broken,
      dispatcher: broken,
      provisioner: broken,
      eraser: broken,
      connector: broken,
      deleter: broken,
      identityRemover: broken,
    });
    try {
      expect(await lookup(only, keyB)).toMatchObject({ tenantId: B.tenantId, formId: formB });
    } finally {
      await only.close();
    }
  });
});

describe('A1: the router role itself reads the approved columns and nothing else', () => {
  it("across tenants it sees the approved columns of both tenants' forms (control)", async () => {
    const c = await t.raw('crm_router');
    const rows = await c.query(
      `select tenant_id, id, form_key, status, allowed_origins, rate_limit_per_minute, rate_limit_per_source_per_minute
         from inbound.hosted_form where id = any($1)`,
      [[formA, formB]],
    );
    expect(rows.rows.map((r: { tenant_id: string }) => r.tenant_id).sort()).toEqual(
      [A.tenantId, B.tenantId].sort(),
    );
  });

  it.each([
    ['a column outside the approved list', 'select created_at from inbound.hosted_form'],
    ['every column (select *)', 'select * from inbound.hosted_form'],
    ['the stored answers', 'select answers from inbound.hosted_submission'],
    ['the answers table as a whole', 'select * from inbound.hosted_submission'],
    ['an inbox payload', 'select payload from inbound.inbox'],
    ['a contact', 'select * from contact.contact'],
    ['the unmapped answers', 'select raw_values from inbound.unmapped_answer'],
  ])('cannot read %s (permission denied)', async (_name, sqlText) => {
    const c = await t.raw('crm_router');
    await expect(c.query(sqlText)).rejects.toMatchObject({ code: '42501' });
  });

  it.each([
    [
      'insert',
      `insert into inbound.hosted_form (tenant_id, form_key, allowed_origins) values ('${uuidv7()}', 'k', '{}')`,
    ],
    ['update', `update inbound.hosted_form set status = 'disabled'`],
    ['update of a key', `update inbound.hosted_form set form_key = 'hijack'`],
    ['delete', 'delete from inbound.hosted_form'],
    [
      'insert of an answer',
      `insert into inbound.hosted_submission (tenant_id, inbox_id, answers) values ('${uuidv7()}', '${uuidv7()}', '{}')`,
    ],
  ])('cannot write: %s', async (_name, sqlText) => {
    const c = await t.raw('crm_router');
    await expect(c.query(sqlText)).rejects.toMatchObject({ code: '42501' });
  });

  it('what a failed attempt left behind: nothing changed', async () => {
    const found = await lookup(t.db, keyA);
    expect(found).toMatchObject({ status: 'active', formId: formA });
    // tenant B holds other forms by now (the shared-key blocks above add some): check what the attempts could have
    // touched, not the whole list: keyB is still there and active, no key was rewritten, no form 'k' was inserted
    const forms = await t.db.withTenant(B.tenantId, (tx) =>
      tx.db.selectFrom('inbound.hosted_form').select(['form_key', 'status']).execute(),
    );
    expect(forms.find((f) => f.form_key === keyB)).toMatchObject({ status: 'active' });
    expect(forms.some((f) => f.form_key === 'hijack' || f.form_key === 'k')).toBe(false);
    expect(forms.every((f) => f.status === 'active' || f.status === 'disabled')).toBe(true);
  });
});
