// The Stage 06 test list (05d:685) where it says "every": the points that hold for each route of api/openapi.yaml, on the
// real composed API (M12-17). The other points have their own tests: the table is in docs/build/TASKS-M12.md, M12-17.
// The routes come from the contract, so a new one is covered, or fails here, without anyone remembering it.
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { uuidv7 } from '../src/platform/ids.ts';
import { makeSession, withSession } from './support/api.ts';
import {
  asAdmin,
  deref,
  fillPath,
  type Operation,
  operations,
  paramsOf,
  sample,
  startWorld,
  type World,
} from './support/contract-world.ts';

// biome-ignore lint/suspicious/noExplicitAny: loose JSON
type Json = any;

let w: World;
beforeAll(async () => {
  w = await startWorld();
}, 180_000);
afterAll(async () => w?.stop());

/** a schema with its references written out, each one once per branch */
const expand = (n: Json, seen: string[] = []): Json => {
  if (typeof n !== 'object' || n === null) return n;
  if (typeof n.$ref === 'string') return seen.includes(n.$ref) ? {} : expand(deref(n), [...seen, n.$ref]);
  if (Array.isArray(n)) return n.map((x) => expand(x, seen));
  return Object.fromEntries(Object.entries(n).map(([k, v]) => [k, expand(v, seen)]));
};
const takes = (o: Operation, header: string) =>
  o.params.some((p) => p.in === 'header' && p.name.toLowerCase() === header);
const writes = operations.filter((o) => o.method !== 'GET');
const body = (o: Operation) =>
  o.body
    ? sample(o.body, {
        currency: 'AED',
        contact_id: paramsOf(w.A, '/v1/contacts/').id,
        membership_id: w.A.adminMembershipId,
      })
    : undefined;
const refusal = async (method: string, path: string, headers: Record<string, string>, body?: Json) => {
  const res = await fetch(`${w.base}${path}`, {
    method,
    redirect: 'manual',
    headers: {
      ...asAdmin(w.A),
      ...(body === undefined ? {} : { 'content-type': 'application/json' }),
      ...headers,
    },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  });
  const text = await res.text();
  return { status: res.status, code: text ? JSON.parse(text).code : undefined, text };
};
/** the path of a write: the record of clinic A where the world has one, else an id nobody has */
const pathOf = (o: Operation) => {
  let known: Record<string, string> = {};
  try {
    known = paramsOf(w.A, o.path);
  } catch {
    // no record behind this path: the header is asked for before the record is read
  }
  const ids = Object.fromEntries((o.path.match(/\{(\w+)\}/g) ?? []).map((p) => [p.slice(1, -1), uuidv7()]));
  return fillPath(o.path, { ...ids, ...known });
};

describe('writes', () => {
  // no key by contract: searches and previews change nothing, the sign-in steps are single-use by themselves, and a
  // website submission carries its own submission id
  const WITHOUT_KEY =
    /^POST \/v1\/(search|inquiries\/bulk\/preview|auth\/|signup\/|memberships\/invites$|oauth\/token$|public\/forms\/)/;

  it('every write that is not a search, a sign-in step or a website form declares Idempotency-Key', () => {
    const bare = writes.filter((o) => !takes(o, 'idempotency-key')).map((o) => o.name);
    expect(bare.filter((name) => !WITHOUT_KEY.test(name))).toEqual([]);
  });

  it('every write that declares the key is refused without it', async () => {
    const wrong: string[] = [];
    for (const o of writes.filter((x) => takes(x, 'idempotency-key'))) {
      const r = await refusal(o.method, pathOf(o), { 'if-match': '"1"' }, body(o));
      if (r.code !== 'idempotency_key_required') wrong.push(`${o.name}: ${r.status} ${r.text.slice(0, 160)}`);
    }
    expect(wrong).toEqual([]);
  });

  it('every write that declares If-Match is 428 without it and 412 with an old version', async () => {
    const wrong: string[] = [];
    // these answer another refusal first; their own 428 and 412: members-api, http-service-client-admin, conversation-api
    const ELSEWHERE = [
      'PATCH /v1/members/{id}',
      'POST /v1/service-clients/{id}/rotate-key',
      'PATCH /v1/conversations/{id}',
    ];
    const versioned = writes.filter((x) => takes(x, 'if-match') && !ELSEWHERE.includes(x.name));
    for (const o of versioned)
      for (const [headers, status] of [
        [{}, 428],
        [{ 'if-match': '"999"' }, 412],
      ] as const) {
        const key = { 'idempotency-key': uuidv7() };
        const r = await refusal(o.method, pathOf(o), { ...key, ...headers }, body(o));
        if (r.status !== status) wrong.push(`${o.name}: ${r.status} for ${status} ${r.text.slice(0, 160)}`);
      }
    expect(wrong).toEqual([]);
  });
});

describe('unreadable fields', () => {
  // the drill-down of the funnel is in test/reports-drilldown-api.test.ts
  const withFields = operations.filter(
    (o) =>
      o.method === 'GET' &&
      o.path !== '/v1/reports/funnel/cells' &&
      JSON.stringify(expand(o.ok)).includes('"custom_fields":'),
  );
  const SECRET = 'synthetic hidden value';

  it('every route that answers custom fields leaves an unreadable one out, never null', async () => {
    const path = (p: string) => paramsOf(w.A, p).id as string;
    const contact = path('/v1/contacts/');
    const records = {
      contact,
      company: path('/v1/companies/'),
      inquiry: path('/v1/inquiries/'),
      deal: path('/v1/deals/'),
    };
    const at = w.clock.now();
    for (const [type, id] of Object.entries(records)) {
      const table = `${type}.${type}`;
      const field = await w.root.query(
        `insert into platform.field_definition
           (tenant_id, entity_type, key, label, field_type, permission, created_at, updated_at)
         values ($1, $2, 'hidden_note', 'Hidden', 'text', 'sensitive_data.view', $3, $3) returning id`,
        [w.A.tenantId, type, at],
      );
      const set = await w.root.query(
        `update ${table} set custom_values = custom_values || jsonb_build_object($2::text, $3::text) where id = $1`,
        [id, field.rows[0].id, SECRET],
      );
      expect(set.rowCount, type).toBe(1);
    }
    const every = w.permissions.list().map((p) => p.key);
    const member = await w.root.query(
      `insert into iam.membership (tenant_id, identity_id, kind, status)
       select $1, id, 'staff', 'active' from iam.identity order by created_at desc limit 1 returning id`,
      [w.A.tenantId],
    );
    const without = await makeSession(
      w.t.db,
      w.A.tenantId,
      member.rows[0].id,
      at,
      every.filter((p) => p !== 'sensitive_data.view'),
    );
    expect(withFields.map((o) => o.path).length).toBeGreaterThanOrEqual(11);
    for (const o of withFields) {
      const url = `${w.base}${fillPath(o.path, o.path.includes('{') ? paramsOf(w.A, o.path) : {})}`;
      const seen = await fetch(url, { headers: asAdmin(w.A) });
      expect(await seen.text(), `${o.path} for a reader who may see it`).toContain(SECRET);
      const res = await fetch(url, withSession(without));
      const text = await res.text();
      expect(res.status, o.path).toBe(200);
      expect(text, o.path).not.toContain('hidden_note');
      expect(text, o.path).not.toContain(SECRET);
    }
  });
});
