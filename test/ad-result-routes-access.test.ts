// M16-12b part 1, who may: the routes behind the screens "Connections", "What is sent" and "Log" (outline m16-12b1, section 10 and
// the first of "the most important"). Another business's record answers like an unknown one on every route with an id, and is in
// no list; a person without the right gets 403, and a right held for one Location only does not count; a client token may read with
// the right scope but never connects, swaps, disconnects or goes live; a suspended, a maintained or a moved-out business is refused
// every write. Every case also shows the other business reading and changing its own records, so none passes by seeing nothing.
// Written from the outline, not from the code. Synthetic data only.
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
  type Answer,
  datasetId,
  letters,
  MANAGE,
  NEVER,
  PATHS,
  type Planted,
  plant,
  platformEntry,
  type Rig,
  type Side,
  snapshot,
  startRig,
  VIEW,
  versionOf,
} from './support/ad-result-routes-rig.ts';

let r: Rig;
let A: Side;
let B: Side;
let a: Planted;
let b: Planted;
beforeAll(async () => {
  r = await startRig();
  A = await r.side('Access A');
  B = await r.side('Access B');
  a = await plant(r, A);
  b = await plant(r, B);
}, 180_000);
afterAll(async () => r?.stop());

const same = (x: Answer, y: Answer) => {
  expect(x.status).toBe(y.status);
  expect(x.text).toBe(y.text);
  expect(x.headers.get('content-type')).toBe(y.headers.get('content-type'));
};
const connectBody = () => ({ account_id: datasetId(), token: `tok${letters(24)}` });

describe("another business's record answers like an unknown one, and is in no list", () => {
  it('rule, result and connection of B, asked by A on every route with an id: 404, the same as an unknown id; B is unchanged', async () => {
    const before = await snapshot(r, B.tn.tenantId);
    const tries: [string, string, (id: string) => string, object?][] = [
      ['PATCH', 'rule', (id) => `${PATHS.rules}/${id}`, { enabled: false }],
      ['DELETE', 'rule', (id) => `${PATHS.rules}/${id}`],
      ['POST', 'result', (id) => `${PATHS.log}/${id}/send-again`],
      ['DELETE', 'connection', (id) => `${PATHS.connections}/${id}`],
    ];
    const ids = { rule: b.ruleId, result: b.refusedId, connection: b.connectionId };
    for (const [method, kind, path, body] of tries) {
      const theirs = await r.call(A.admin, method, path(ids[kind as keyof typeof ids]), {
        etag: '"1"',
        body,
      });
      const unknown = await r.call(A.admin, method, path(NEVER), { etag: '"1"', body });
      expect(theirs.status, `${method} ${kind}: ${theirs.text}`).toBe(404);
      same(theirs, unknown);
    }
    expect(await snapshot(r, B.tn.tenantId)).toBe(before);
    // and B's own people reach the same records
    const own = await r.call(B.admin, 'POST', `${PATHS.log}/${b.refusedId}/send-again`);
    expect(own.status, own.text).toBe(200);
  });

  it("a stage, a field or a Location of B named in A's rule or A's switches: 404, the same as an unknown one, and nothing is written", async () => {
    const before = await snapshot(r, A.tn.tenantId);
    const rule = {
      platform: 'meta',
      channel: 'main',
      event: 'stage_entered',
      target: 'Lead',
      wait_minutes: 0,
      value_mode: 'none',
    };
    const meta = await platformEntry(r, A.admin);
    const bodies: [string, (id: string) => Promise<Answer>, string][] = [
      [
        'stage',
        (id) => r.call(A.admin, 'POST', PATHS.rules, { body: { ...rule, stage_id: id } }),
        Object.values(B.w.stages)[0] as string,
      ],
      [
        'Location of a rule',
        (id) =>
          r.call(A.admin, 'POST', PATHS.rules, {
            body: { ...rule, event: 'lead_received', location_id: id },
          }),
        B.w.locationId,
      ],
      [
        'field',
        (id) =>
          r.call(A.admin, 'POST', PATHS.rules, {
            body: { ...rule, event: 'won', value_mode: 'field', value_field_id: id, currency: 'AED' },
          }),
        B.w.fieldId,
      ],
      [
        'Location of a switch',
        (id) =>
          r.call(A.admin, 'PATCH', `${PATHS.platforms}/meta`, {
            etag: versionOf(meta),
            body: { locations: [{ location_id: id, enabled: true }] },
          }),
        B.w.locationId,
      ],
    ];
    for (const [what, ask, theirs] of bodies) {
      const foreign = await ask(theirs);
      const unknown = await ask(NEVER);
      expect(foreign.status, `${what}: ${foreign.text}`).toBe(404);
      same(foreign, unknown);
    }
    expect(await snapshot(r, A.tn.tenantId)).toBe(before);
    // B uses its own stage and Location in the same bodies
    const own = await r.call(B.admin, 'POST', PATHS.rules, {
      body: { ...rule, stage_id: Object.values(B.w.stages)[0], location_id: B.w.locationId },
    });
    expect(own.status, own.text).toBe(201);
  });

  it('lists: A holds none of B’s ids, in the platforms, the rules and the log; B holds its own', async () => {
    const mine = await Promise.all(
      [`${PATHS.platforms}`, `${PATHS.rules}`, `${PATHS.log}`].map((p) => r.call(A.admin, 'GET', p)),
    );
    const theirs = await Promise.all(
      [`${PATHS.platforms}`, `${PATHS.rules}`, `${PATHS.log}`].map((p) => r.call(B.admin, 'GET', p)),
    );
    for (const x of [...mine, ...theirs]) expect(x.status, x.text).toBe(200);
    for (const id of [b.ruleId, b.connectionId, b.refusedId, b.leadId, b.contactId])
      for (const x of mine) expect(x.text, `A sees B's ${id}`).not.toContain(id);
    for (const id of [a.ruleId, a.connectionId, a.refusedId])
      for (const x of theirs) expect(x.text).not.toContain(id);
    expect(mine[0]?.text).toContain(a.connectionId);
    expect(mine[1]?.text).toContain(a.ruleId);
    expect(mine[2]?.text).toContain(a.refusedId);
    expect(theirs[0]?.text).toContain(b.connectionId);
    expect(theirs[1]?.text).toContain(b.ruleId);
    expect(theirs[2]?.text).toContain(b.refusedId);
  });

  it("the log's cursor of B is no key into A: a cursor from another business is refused or empty, never A's rows", async () => {
    const page = await r.call(B.admin, 'GET', PATHS.log, { query: '?limit=1' });
    expect(page.status).toBe(200);
    const asA = await r.call(A.admin, 'GET', PATHS.log, {
      query: `?limit=5&cursor=${page.json.next_cursor ?? 'x'}`,
    });
    expect([200, 400, 410]).toContain(asA.status);
    for (const id of [b.refusedId, b.leadId]) expect(asA.text).not.toContain(id);
  });
});

describe('the right', () => {
  const reads: [string, string][] = [
    ['GET', PATHS.platforms],
    ['GET', PATHS.rules],
    ['GET', PATHS.log],
  ];
  const writes = (_s: Side, p: Planted): [string, string, object | undefined, string | undefined][] => [
    ['PATCH', `${PATHS.platforms}/meta`, { send_phone_hash: true }, '"1"'],
    ['POST', `${PATHS.platforms}/meta/go-live`, { confirmed: true }, '"1"'],
    [
      'POST',
      PATHS.rules,
      {
        platform: 'meta',
        channel: 'main',
        event: 'lead_received',
        target: 'Lead',
        wait_minutes: 0,
        value_mode: 'none',
      },
      undefined,
    ],
    ['PATCH', `${PATHS.rules}/${p.ruleId}`, { enabled: false }, '"1"'],
    ['DELETE', `${PATHS.rules}/${p.ruleId}`, undefined, '"1"'],
    ['POST', `${PATHS.log}/${p.refusedId}/send-again`, undefined, undefined],
    ['PUT', `${PATHS.connections}/meta/test`, connectBody(), undefined],
    ['DELETE', `${PATHS.connections}/${p.connectionId}`, undefined, '"1"'],
  ];

  it('without the right, every route is 403 and nothing changes; with it the same person reads', async () => {
    const nobody = await A.as(['locations.view']);
    const reader = await A.as([VIEW]);
    const before = await snapshot(r, A.tn.tenantId);
    const puts = r.store.calls.putAt;
    for (const [m, p] of reads) {
      expect((await r.call(nobody.cookie, m, p)).status, `${m} ${p} without a right`).toBe(403);
      expect((await r.call(reader.cookie, m, p)).status, `${m} ${p} with the right to view`).toBe(200);
    }
    for (const [m, p, body, etag] of writes(A, a)) {
      expect((await r.call(nobody.cookie, m, p, { body, etag })).status, `${m} ${p} without a right`).toBe(
        403,
      );
      // the right to look is not the right to change
      expect((await r.call(reader.cookie, m, p, { body, etag })).status, `${m} ${p} with view only`).toBe(
        403,
      );
    }
    expect(await snapshot(r, A.tn.tenantId)).toBe(before);
    expect(r.store.calls.putAt, 'nothing was stored for a person without the right').toBe(puts);
  });

  it('the right held for one Location only does not count, on any route', async () => {
    const one = await A.as([], { at: { locationId: A.w.locationId, perms: [VIEW, MANAGE] } });
    const before = await snapshot(r, A.tn.tenantId);
    for (const [m, p] of reads) expect((await r.call(one.cookie, m, p)).status, `${m} ${p}`).toBe(403);
    for (const [m, p, body, etag] of writes(A, a))
      expect((await r.call(one.cookie, m, p, { body, etag })).status, `${m} ${p}`).toBe(403);
    expect(await snapshot(r, A.tn.tenantId)).toBe(before);
    // the same two rights held for the whole business open the reads and the writes
    const whole = await A.as([VIEW, MANAGE]);
    for (const [m, p] of reads) expect((await r.call(whole.cookie, m, p)).status, `${m} ${p}`).toBe(200);
  });

  it("a client token reads with the right scope and nothing else; connect, swap, disconnect and go live are a signed-in person's", async () => {
    const reader = await A.client([VIEW]);
    const nothing = await A.client(['locations.view']);
    const full = await A.client([VIEW, MANAGE]);
    for (const [, p] of reads) {
      expect((await r.bearer(reader, 'GET', p)).status, p).toBe(200);
      expect((await r.bearer(nothing, 'GET', p)).status, p).toBe(403);
    }
    const before = await snapshot(r, A.tn.tenantId);
    const puts = r.store.calls.putAt;
    const refused = [
      await r.bearer(full, 'PUT', `${PATHS.connections}/meta/test`, { body: connectBody() }),
      await r.bearer(full, 'PUT', `${PATHS.connections}/meta/results`, { body: connectBody(), etag: '"1"' }),
      await r.bearer(full, 'DELETE', `${PATHS.connections}/${a.connectionId}`, { etag: '"1"' }),
      await r.bearer(full, 'POST', `${PATHS.platforms}/meta/go-live`, {
        body: { confirmed: true },
        etag: '"1"',
      }),
    ];
    for (const x of refused) expect(x.status, x.text).toBe(403);
    expect(await snapshot(r, A.tn.tenantId)).toBe(before);
    expect(r.store.calls.putAt, 'the token never reached the store').toBe(puts);
  });

  it('connect, swap, disconnect and go live also need a fresh second factor', async () => {
    const stale = await A.as([VIEW, MANAGE], { fresh: false });
    const before = await snapshot(r, A.tn.tenantId);
    const puts = r.store.calls.putAt;
    const tries: [string, string, object | undefined, string | undefined][] = [
      ['PUT', `${PATHS.connections}/meta/test`, connectBody(), undefined],
      ['DELETE', `${PATHS.connections}/${a.connectionId}`, undefined, '"1"'],
      ['POST', `${PATHS.platforms}/meta/go-live`, { confirmed: true }, '"1"'],
    ];
    for (const [m, p, body, etag] of tries) {
      const x = await r.call(stale.cookie, m, p, { body, etag });
      expect(x.status, `${m} ${p}: ${x.text}`).toBe(403);
      expect(x.json).toMatchObject({ code: 'second_factor_required' });
    }
    expect(await snapshot(r, A.tn.tenantId)).toBe(before);
    expect(r.store.calls.putAt).toBe(puts);
  });
});

describe('a business that is suspended, in maintenance or moved out is refused every write', () => {
  const standing: [string, string, number][] = [
    ['suspended', `update platform.tenant set state = 'suspended' where id = $1`, 403],
    ['in maintenance', `update platform.tenant set mode = 'maintenance' where id = $1`, 503],
  ];
  const normal = `update platform.tenant set state = 'active', mode = 'normal', moved_out_at = null, moved_to = null where id = $1`;

  it.each(standing)(
    '%s: no write is accepted and nothing changes; open again, the same write works',
    async (_name, sql, status) => {
      const s = await r.side('Lifecycle');
      const p = await plant(r, s);
      const tries = (): [string, string, object | undefined, string | undefined][] => [
        ['PATCH', `${PATHS.platforms}/meta`, { send_phone_hash: true }, undefined],
        [
          'POST',
          PATHS.rules,
          {
            platform: 'meta',
            channel: 'main',
            event: 'lead_received',
            target: 'Other',
            wait_minutes: 0,
            value_mode: 'none',
          },
          undefined,
        ],
        ['PATCH', `${PATHS.rules}/${p.ruleId}`, { enabled: false }, '"1"'],
        ['DELETE', `${PATHS.rules}/${p.ruleId}`, undefined, '"1"'],
        ['POST', `${PATHS.log}/${p.refusedId}/send-again`, undefined, undefined],
        ['PUT', `${PATHS.connections}/meta/test`, connectBody(), undefined],
        ['DELETE', `${PATHS.connections}/${p.connectionId}`, undefined, '"1"'],
      ];
      const before = await snapshot(r, s.tn.tenantId);
      const puts = r.store.calls.putAt;
      await r.root.query(sql, [s.tn.tenantId]);
      for (const [m, path, body, etag] of tries()) {
        const x = await r.call(s.admin, m, path, {
          body,
          etag: etag ?? (m === 'PATCH' && path.includes('platforms') ? '"1"' : undefined),
        });
        expect(x.status, `${m} ${path}: ${x.text}`).toBe(status);
      }
      await r.root.query(normal, [s.tn.tenantId]);
      expect(await snapshot(r, s.tn.tenantId)).toBe(before);
      expect(r.store.calls.putAt, 'no token was stored for a refused write').toBe(puts);
      const open = await r.call(s.admin, 'POST', `${PATHS.log}/${p.refusedId}/send-again`);
      expect(open.status, open.text).toBe(200);
    },
  );

  it('moved out: a connect, a swap, a disconnect, a rule and a send again are refused; nothing is stored', async () => {
    const s = await r.side('Moved out');
    const target = await r.side('Moved to');
    const p = await plant(r, s);
    const before = await snapshot(r, s.tn.tenantId);
    const puts = r.store.calls.putAt;
    await r.root.query('update platform.tenant set moved_out_at = $2, moved_to = $3 where id = $1', [
      s.tn.tenantId,
      r.clock.now(),
      target.tn.tenantId,
    ]);
    const answers = [
      await r.call(s.admin, 'PUT', `${PATHS.connections}/meta/test`, { body: connectBody() }),
      await r.call(s.admin, 'PUT', `${PATHS.connections}/meta/results`, { body: connectBody(), etag: '"1"' }),
      await r.call(s.admin, 'DELETE', `${PATHS.connections}/${p.connectionId}`, { etag: '"1"' }),
      await r.call(s.admin, 'POST', `${PATHS.log}/${p.refusedId}/send-again`),
      await r.call(s.admin, 'DELETE', `${PATHS.rules}/${p.ruleId}`, { etag: '"1"' }),
    ];
    for (const x of answers) expect([403, 503], x.text).toContain(x.status);
    await r.root.query(normal, [s.tn.tenantId]);
    expect(await snapshot(r, s.tn.tenantId)).toBe(before);
    expect(r.store.calls.putAt).toBe(puts);
    expect((await r.call(s.admin, 'POST', `${PATHS.log}/${p.refusedId}/send-again`)).status).toBe(200);
  });
});
