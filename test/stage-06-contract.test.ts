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
/** a Membership of clinic A with no role yet, for a person of the other clinic */
const newMember = async (world: World): Promise<string> => {
  const r = await world.root.query(
    `insert into iam.membership (tenant_id, identity_id, kind, status)
     select $1, i.id, 'staff', 'active' from iam.identity i
      where not exists (select 1 from iam.membership m where m.tenant_id = $1 and m.identity_id = i.id)
      limit 1 returning id`,
    [world.A.tenantId],
  );
  return r.rows[0].id;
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
  // website submission carries its own submission id; an incoming webhook (any outside tool, which cannot send our header) knows a
  // repeat by the webhook-id, the chosen id field or the body (lead-webhook-process.test.ts);
  // the preview of "also fill older leads" (M16-03b) stores nothing, like the bulk preview;
  // a tap on a website's WhatsApp button is a browser beacon, and its code is stored once (whatsapp-tap-route.test.ts)
  const WITHOUT_KEY =
    /^POST \/v1\/(search|conversations\/search$|lead-log\/search$|inquiries\/bulk\/preview|tracking\/fill\/preview$|tracking\/websites\/pattern-check$|auth\/|signup\/|memberships\/invites$|oauth\/token$|public\/forms\/|public\/lead-sources\/|public\/websites\/\{key\}\/whatsapp-taps$|workflows\/\{id\}\/try$|ad-results\/connections\/google\/sign-in$)|^PUT \/v1\/ad-results\/connections\/google\/account$|^DELETE \/v1\/ad-results\/connections\/google\/pick$|^POST \/v1\/conversations\/\{id\}\/ai\/(summary|reply-draft|assist)$|^PUT \/v1\/ai\/keys\/\{provider\}$/;
  // M15-L6: `POST /v1/lead-log/search` is a search of the Lead log: the text travels in the body and nothing is stored
  // M15-IX: `POST /v1/conversations/search` is a search, as `/v1/search`: the words travel in the body and nothing is stored
  // M15-S7: `POST /v1/tracking/websites/pattern-check` is the test box of a pattern: a read that stores, audits and logs nothing
  // M16-14a: `POST /v1/ad-results/connections/google/sign-in` is a sign-in step: its state is single-use, and a stored answer would keep the state for a day
  // M16-14c: saving the picked Google account repeats into a newer version (412) and cancelling a pick twice changes nothing; a stored
  // answer would hold account names for a day (test/ad-google-lists.test.ts)
  // M16-08e: `POST /v1/workflows/{id}/try` has no key on purpose: a try changes nothing, like a preview (db-read-only.test.ts)
  // M15-IX group C: the inbox's AI actions (summary, reply draft, assist) store nothing but the AI log, and a stored answer would
  // keep the AI's text for a day; saving an AI key has none either, as the stored fingerprint of the body would be one of the key
  // (saving the same key again is harmless: the same reference, the same row)

  it('every write that is not a search, a sign-in step, a website form, an incoming webhook or a WhatsApp tap declares Idempotency-Key', () => {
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
      // M16-08d: the version is optional here (a save without it works as before), and the body is judged first; its 412 (stale,
      // two at once, after a rename or a publish) and its no-version case are in test/workflow-builder-api.test.ts
      'PUT /v1/workflows/{id}/draft',
      // the same for a publish (after the independent review): optional, without it the stored draft goes live as before; its
      // 412 (stale, a save or a rename while it runs) and its no-version case are in test/workflow-publish-version.test.ts
      'POST /v1/workflows/{id}/publish',
      // M16-14a: the version is optional on the first Google sign-in (none shown) and judged after the Google client check; its 428, 412 and
      // first-sign-in cases are in test/ad-google-sign-in.test.ts
      'POST /v1/ad-results/connections/google/sign-in',
      // M16-14c: here the Google lists are off, so the route is unknown (404); its 428 and 412 are in test/ad-google-lists.test.ts
      'PUT /v1/ad-results/connections/google/account',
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

describe('the routes of the automation builder (M16-08d B1) are in the contract, so every check above covers them', () => {
  const find = (name: string) => operations.find((o) => o.name === name);
  const header = (o: Operation | undefined, name: string) =>
    o?.params.find((p) => p.in === 'header' && p.name.toLowerCase() === name);

  it('PATCH rename, POST check, GET draft and GET choices exist; each write takes the idempotency key; the rename needs a version and the draft save may send one', () => {
    for (const name of [
      'PATCH /v1/workflows/{id}',
      'POST /v1/workflow-checks',
      'GET /v1/workflows/{id}/draft',
      'GET /v1/workflow-choices',
    ])
      expect(find(name), `${name} is not in api/openapi.yaml`).toBeDefined();
    for (const name of [
      'PATCH /v1/workflows/{id}',
      'POST /v1/workflow-checks',
      'PUT /v1/workflows/{id}/draft',
    ])
      expect(header(find(name), 'idempotency-key'), `${name} declares the key`).toBeDefined();
    expect(header(find('PATCH /v1/workflows/{id}'), 'if-match')?.required, 'a rename needs the version').toBe(
      true,
    );
    expect(
      header(find('PUT /v1/workflows/{id}/draft'), 'if-match'),
      'a draft save may send it',
    ).toBeDefined();
    expect(header(find('PUT /v1/workflows/{id}/draft'), 'if-match')?.required ?? false).toBe(false);
  });
});

describe('the routes of the automation builder (M16-08d B6) are in the contract, so every check above covers them', () => {
  const find = (name: string) => operations.find((o) => o.name === name);
  const param = (o: Operation | undefined, name: string) =>
    o?.params.find((p) => p.in === 'query' && p.name === name);

  it('the run list takes an optional setup_id; the examples, "used by" and the Task automation are GET routes that need no key', () => {
    for (const name of [
      'GET /v1/workflow-examples',
      'GET /v1/workflow-uses',
      'GET /v1/tasks/{id}/automation',
    ])
      expect(find(name), `${name} is not in api/openapi.yaml`).toBeDefined();
    expect(param(find('GET /v1/workflows/{id}/runs'), 'setup_id'), 'the filter by Setup').toBeDefined();
    expect(param(find('GET /v1/workflows/{id}/runs'), 'setup_id')?.required ?? false).toBe(false);
    for (const name of ['kind', 'id'])
      expect(param(find('GET /v1/workflow-uses'), name)?.required, `"used by" needs ${name}`).toBe(true);
  });
});

describe('merge patch', () => {
  it('cannot remove the phones and e-mails of a Contact: only their own action does', async () => {
    const path = `/v1/contacts/${paramsOf(w.A, '/v1/contacts/').id}`;
    const read = async () => {
      const res = await fetch(`${w.base}${path}`, { headers: asAdmin(w.A) });
      return { etag: res.headers.get('etag') as string, points: ((await res.json()) as Json).contact_points };
    };
    const before = await read();
    expect(before.points.length).toBeGreaterThan(0);
    for (const contact_points of [null, []]) {
      const headers = { 'idempotency-key': uuidv7(), 'if-match': (await read()).etag };
      const r = await refusal('PATCH', path, headers, { name: 'Synthetic Patched', contact_points });
      expect(r.status, r.text).toBe(200); // the name is taken, the unknown property is not
      expect((await read()).points).toEqual(before.points);
    }
  });
});

describe('unreadable fields', () => {
  // the drill-down of the funnel is in test/reports-drilldown-api.test.ts
  const withFields = operations.filter(
    (o) =>
      o.method === 'GET' &&
      o.path !== '/v1/reports/funnel/cells' &&
      o.ok !== undefined && // a route that answers a file (the media of a message) has no JSON body to carry fields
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
    const without = await makeSession(
      w.t.db,
      w.A.tenantId,
      await newMember(w),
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

describe('a merged and an erased Contact, on every route below /v1/contacts/{id}', () => {
  const routes = operations.filter((o) => o.path.startsWith('/v1/contacts/{id}'));
  const reads = routes.filter((o) => o.method === 'GET');
  let survivor = '';
  let merged = '';
  let erased = '';
  let request = ''; // a merge request that names the erased Contact

  const call = async (o: Operation, id: string, headers = asAdmin(w.A)) => {
    const path = fillPath(o.path, { ...paramsOf(w.A, '/v1/contacts/'), id });
    const send = body(o);
    const res = await fetch(`${w.base}${path}`, {
      method: o.method,
      redirect: 'manual',
      headers: {
        ...headers,
        'content-type': 'application/json',
        'idempotency-key': uuidv7(),
        ...(takes(o, 'if-match') ? { 'if-match': '"1"' } : {}),
      },
      ...(o.method === 'GET' ? {} : { body: JSON.stringify(send ?? {}) }),
    });
    const text = await res.text();
    return {
      name: o.name,
      status: res.status,
      code: text ? JSON.parse(text).code : undefined,
      location: res.headers.get('location') ?? '',
      text,
    };
  };
  const post = async (path: string, status: number, json: Json = {}) => {
    const r = await refusal('POST', path, { 'idempotency-key': uuidv7() }, json);
    expect(r.status, r.text).toBe(status);
    return JSON.parse(r.text);
  };
  const others = (results: Awaited<ReturnType<typeof call>>[], status: number, code?: string) =>
    results
      .filter((r) => r.status !== status || r.code !== code)
      .map((r) => `${r.name}: ${r.status} ${r.code}`);

  beforeAll(async () => {
    const location_id = paramsOf(w.A, '/v1/locations/').id;
    const make = async (name: string) => (await post('/v1/contacts', 201, { name, location_id })).id;
    survivor = await make('Synthetic Survivor');
    merged = await make('Synthetic Loser');
    erased = await make('Synthetic Erased');
    const m = await post('/v1/contact-merges', 201, { loser_id: merged, survivor_id: survivor });
    await post(`/v1/contact-merges/${m.id}/confirm`, 200);
    request = (await post('/v1/contact-merges', 201, { loser_id: erased, survivor_id: survivor })).id;
    await post(`/v1/contacts/${erased}/erasure`, 202);
  });

  it('merged: a read is a 301 to the survivor, a write is a 409 and leaves the survivor as it was', async () => {
    const survivorNow = async () =>
      (await Promise.all(reads.map((o) => call(o, survivor)))).map((r) => r.text);
    const before = await survivorNow();
    const read = await Promise.all(reads.map((o) => call(o, merged)));
    expect(read.filter((r) => r.status !== 301 || !r.location.includes(survivor))).toEqual([]);
    const written = [];
    for (const o of routes.filter((x) => x.method !== 'GET')) written.push(await call(o, merged));
    expect(others(written, 409, 'record_merged')).toEqual([]);
    expect(await survivorNow()).toEqual(before);
  });

  it('erased: a read and a write are a 410 while the ledger holds the id, then the 404 of an unknown id', async () => {
    const during = [];
    for (const o of routes) during.push(await call(o, erased));
    expect(others(during, 410, 'record_erased')).toEqual([]);

    const readRequest = (id: string, headers: Record<string, string>) =>
      fetch(`${w.base}/v1/contact-merges/${id}`, { headers });
    expect((await readRequest(request, asAdmin(w.A))).status).toBe(200);

    w.clock.advance(36 * 86_400_000);
    const at = w.clock.now();
    const every = w.permissions.list().map((p) => p.key);
    const admin = await makeSession(w.t.db, w.A.tenantId, w.A.adminMembershipId, at, every);
    // may see Contacts and change none: a 403 for the erased id next to a 404 for an unknown one would tell them apart
    const viewer = await makeSession(w.t.db, w.A.tenantId, await newMember(w), at, ['contacts.view']);
    await w.root.query('update iam.session set second_factor_verified_at = $1, second_factor_kind = $2', [
      at,
      'totp',
    ]);
    for (const [who, session] of Object.entries({ admin, viewer })) {
      const headers = withSession(session).headers;
      const answers = async (id: string) => {
        const out = [];
        for (const o of routes) out.push(await call(o, id, headers));
        const merge = await fetch(`${w.base}/v1/contact-merges`, {
          method: 'POST',
          headers: { ...headers, 'content-type': 'application/json', 'idempotency-key': uuidv7() },
          body: JSON.stringify({ loser_id: id, survivor_id: survivor }),
        });
        out.push({ name: 'POST /v1/contact-merges', status: merge.status, text: await merge.text() });
        return out.map(({ name, status, text }) => ({ name, status, text }));
      };
      const after = await answers(erased);
      expect(after, who).toEqual(await answers(uuidv7()));
      if (who === 'admin') expect(after.filter((r) => r.status !== 404)).toEqual([]);
      const gone = await readRequest(request, headers);
      const unknown = await readRequest(uuidv7(), headers);
      expect([gone.status, await gone.text()], who).toEqual([404, await unknown.text()]);
    }
  });
});
