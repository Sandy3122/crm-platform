// M16-07 part A3a: GET /v1/tracking/fields, the choice fields a mapping ("meaning of a value") may set, over HTTP on real
// PostgreSQL 18 through the real composed server. Two cases: it works (a field with its active options, nothing else), and the
// wrong caller gets nothing (no right, another business, a field the caller may not read, a field a mapping would refuse).
// Synthetic data only.
import { readFileSync } from 'node:fs';
import { Ajv2020 } from 'ajv/dist/2020.js';
import addFormatsModule from 'ajv-formats';
import yaml from 'js-yaml';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createFieldDefinition, updateFieldDefinition } from '../src/platform/fields/index.ts';
import { uuidv7 } from '../src/platform/ids.ts';
import { makeTenant } from './support/db.ts';
import { type Person, type Rig, startRig, type Tenant } from './support/tracking-routes-rig.ts';

declare global {
  interface Response {
    // biome-ignore lint/suspicious/noExplicitAny: test responses are read as loose JSON
    json(): Promise<any>;
  }
}

const spec = yaml.load(readFileSync('api/openapi.yaml', 'utf8')) as {
  components: { schemas: Record<string, Record<string, unknown>> };
};
const addFormats = addFormatsModule as unknown as typeof addFormatsModule.default;
const ajv = addFormats(new Ajv2020({ strict: false }));

let rig: Rig;
let A: Tenant;
let B: Tenant;
let admin: Person;
let adminB: Person;
let nobody: Person;
let sensitiveAdmin: Person;
const actor = { actorType: 'system' as const, actorId: null, correlationId: uuidv7() };

async function choice(tenant: Tenant, key: string, more: Record<string, unknown> = {}) {
  return rig.t.db.withTenant(tenant.tenantId, (tx) =>
    createFieldDefinition(tx, rig.clock, rig.app.permissions, actor, {
      entityType: 'inquiry',
      key,
      label: `Field ${key}`,
      type: 'choice',
      permission: null,
      filterable: true,
      options: [{ label: 'Spring' }, { label: 'Summer' }],
      ...more,
    }),
  );
}
const fieldsOf = async (who: Person) => {
  const res = await rig.send('GET', who.cookie, '/v1/tracking/fields');
  expect(res.status).toBe(200);
  return (await res.json()) as {
    data: { id: string; label: string; options: { id: string; label: string }[] }[];
  };
};

beforeAll(async () => {
  rig = await startRig();
  A = await makeTenant(rig.t.db, 'Tracking fields A', 'AE');
  B = await makeTenant(rig.t.db, 'Tracking fields B', 'IN');
  admin = await rig.member(A.tenantId, ['locations.view', 'tracking.manage']);
  adminB = await rig.member(B.tenantId, ['locations.view', 'tracking.manage']);
  nobody = await rig.member(A.tenantId, ['locations.view']);
  // a colleague who may manage tracking AND holds the right the guarded field asks for
  sensitiveAdmin = await rig.member(A.tenantId, ['locations.view', 'tracking.manage', 'sensitive_data.view']);
}, 90_000);
afterAll(async () => rig?.stop());

describe('GET /v1/tracking/fields', () => {
  it('lists the choice fields a mapping may set, each with its active options, and nothing a mapping would refuse', async () => {
    const plain = await choice(A, 'product_line');
    const retired = plain.options.find((o) => o.label === 'Summer')?.id as string;
    await rig.t.db.withTenant(A.tenantId, (tx) =>
      updateFieldDefinition(tx, rig.clock, actor, plain.id, {
        retireOptionIds: [retired],
      }),
    );
    await choice(A, 'not_filterable', { filterable: false });
    await choice(A, 'text_like', { type: 'text', options: undefined });

    const body = await fieldsOf(admin);
    const validate = ajv.compile({
      ...spec.components.schemas.TrackingFieldList,
      components: spec.components,
    });
    expect(validate(body), JSON.stringify(validate.errors)).toBe(true);
    expect(body.data.map((f) => f.id)).toEqual([plain.id]);
    expect(body.data[0]?.label).toBe('Field product_line');
    expect(body.data[0]?.options.map((o) => o.label)).toEqual(['Spring']);
    // the id and the option id are what a mapping takes
    const made = await rig.send('POST', admin.cookie, '/v1/tracking/url-values', { name: 'utm_line' });
    expect(made.status).toBe(201);
    const map = await rig.send('POST', admin.cookie, '/v1/tracking/value-maps', {
      url_name: 'utm_line',
      field_id: body.data[0]?.id,
      option_id: body.data[0]?.options[0]?.id,
      match: 'exact',
      pattern: 'spring',
    });
    expect(map.status).toBe(201);
  });

  it('gives nothing to the wrong caller: no right, another business, a field with a right of its own', async () => {
    const own = await choice(A, 'guarded_line');
    const other = await choice(B, 'other_business_line');
    const hidden = await choice(A, 'hidden_line');
    const root = await rig.t.raw('postgres');
    await root.query(
      `update platform.field_definition set permission = 'sensitive_data.view', classification = 'sensitive' where id = $1`,
      [hidden.id],
    );

    // no right: 403, and the body says nothing of any field
    const refused = await rig.send('GET', nobody.cookie, '/v1/tracking/fields');
    expect(refused.status).toBe(403);
    const refusedText = await refused.text();
    for (const id of [own.id, other.id, hidden.id]) expect(refusedText).not.toContain(id);

    // each business reads only its own fields; the field with a right of its own is in nobody's list
    const a = await fieldsOf(admin);
    expect(a.data.map((f) => f.id)).toContain(own.id);
    expect(JSON.stringify(a)).not.toContain(other.id);
    expect(JSON.stringify(a)).not.toContain(hidden.id);
    // not even for a person of the same business who holds that right: a web address never sets a restricted field
    const holder = await fieldsOf(sensitiveAdmin);
    expect(holder.data.map((f) => f.id)).toContain(own.id);
    expect(JSON.stringify(holder)).not.toContain(hidden.id);
    const b = await fieldsOf(adminB);
    expect(b.data.map((f) => f.id)).toEqual([other.id]);
  });
});
