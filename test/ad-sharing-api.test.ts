// M16-11a (part 1): the two routes of a person's "yes" or "no" to sharing results, GET and POST /v1/contacts/{id}/ad-sharing, through the
// contract (api/openapi.yaml). Written from the plan (.local/m16-plans/m16-11-12a-plan.md, 3.3) and the criteria of M16-11a.
//   * reading needs contacts.view, writing contacts.manage in the person's Location; another business's person, and a person in a
//     Location the caller cannot reach, answer like an unknown one (byte-identical 404) and the write changes nothing
//   * the answer: the state (none, no or yes), why (the person's own choice or an opt-out from marketing messages) and the history
//     of every record, newest first; a "yes" during an opt-out is kept and the state stays "no", with the reason
//   * a repeated Idempotency-Key replays and writes one record; the same key with another body is refused
//   * a "yes" and a "no" at the same moment, from two requests: the state is "no"
//   * no personal value (name, phone, e-mail) in a log line, the audit, the change feed or an event; the audit names the person's id
// Isolation: each business reads its own record and the other's is 404, so no case passes by seeing nothing.
// Real PostgreSQL 18. Synthetic data only; time from the TestClock.
import { readFileSync } from 'node:fs';
import { Ajv2020 } from 'ajv/dist/2020.js';
import addFormatsModule from 'ajv-formats';
import yaml from 'js-yaml';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { adSharingState } from '../src/modules/contact/ad-sharing.ts';
import {
  confirmMerge,
  placeContactHold,
  proposeMerge,
  registerContactPermissions,
  registerContactRoutes,
} from '../src/modules/contact/index.ts';
import { TestClock } from '../src/platform/clock/index.ts';
import { sql } from '../src/platform/db/index.ts';
import { feedSequencerKind } from '../src/platform/feed/index.ts';
import { idempotencyExpireKind } from '../src/platform/http/idempotency.ts';
import { uuidv7 } from '../src/platform/ids.ts';
import { platformPermissions } from '../src/platform/policy/index.ts';
import { WorkerPool, WorkRegistry } from '../src/platform/work/index.ts';
import { consent, ctxOf, MINUTE, person, type Rig, say } from './support/ad-sharing.ts';
import {
  type ApiHarness,
  capture,
  grantPermissions,
  makeSession,
  stable,
  startApi,
  withSession,
} from './support/api.ts';
import { createTestDb, makeTenant, type TestDb } from './support/db.ts';

declare global {
  interface Response {
    // biome-ignore lint/suspicious/noExplicitAny: test responses are read as loose JSON
    json(): Promise<any>;
  }
}
// biome-ignore lint/suspicious/noExplicitAny: loose JSON
type Json = any;

let t: TestDb;
let api: ApiHarness;
let A: Awaited<ReturnType<typeof makeTenant>>;
let B: Awaited<ReturnType<typeof makeTenant>>;
let secondLocation: string;
let cookieA: string;
let cookieB: string;
let rig: Rig;
const logLines: string[] = [];
const registry = new WorkRegistry();
const permissions = registerContactPermissions(platformPermissions());
const ALL = ['locations.view', 'contacts.view', 'contacts.manage'];

const spec = yaml.load(readFileSync('api/openapi.yaml', 'utf8')) as {
  paths: Record<string, Record<string, unknown>>;
  components: { schemas: Record<string, Record<string, unknown>> };
};
const addFormats = addFormatsModule as unknown as typeof addFormatsModule.default;
const ajv = addFormats(new Ajv2020({ strict: false }));

beforeAll(async () => {
  t = await createTestDb({ appPoolSize: 8 });
  const clock = new TestClock('2032-03-01T08:00:00Z');
  registry.register(idempotencyExpireKind(clock, () => registry));
  registry.register(feedSequencerKind(clock, () => registry));
  api = await startApi(t.db, clock, {
    registry,
    permissions,
    logSink: (l) => logLines.push(l),
    configure: (server) =>
      registerContactRoutes(server.app, server.pipeline, { clock, registry, permissions }),
  });
  A = await makeTenant(t.db, 'Ad sharing API A', 'AE');
  B = await makeTenant(t.db, 'Ad sharing API B', 'IN');
  secondLocation = await t.db.withTenant(A.tenantId, async (tx) => {
    const row = await tx.db
      .insertInto('platform.location')
      .values({ name: 'Second site', country_code: 'AE', time_zone: 'Asia/Dubai', phone_country: 'AE' })
      .returning('id')
      .executeTakeFirstOrThrow();
    return row.id;
  });
  cookieA = await makeSession(t.db, A.tenantId, A.adminMembershipId as string, api.clock.now(), ALL);
  cookieB = await makeSession(t.db, B.tenantId, B.adminMembershipId as string, api.clock.now(), ALL);
  rig = { t, clock: api.clock, registry };
}, 90_000);
afterAll(async () => {
  await api?.stop();
  await t?.dispose();
});

const url = (path: string) => `${api.base}${path}`;
const pathOf = (id: string) => `/v1/contacts/${id}/ad-sharing`;
const post = (cookie: string, id: string, body: unknown, key = uuidv7()) =>
  fetch(url(pathOf(id)), {
    method: 'POST',
    ...withSession(cookie, { 'content-type': 'application/json', 'idempotency-key': key }),
    body: JSON.stringify(body),
  });
const get = (cookie: string, id: string) => fetch(url(pathOf(id)), withSession(cookie));
const rows = async (tn: typeof A, id: string): Promise<{ choice: string; source: string }[]> =>
  t.db.withTenant(tn.tenantId, async (tx) => {
    const r = await sql<{ choice: string; source: string }>`select choice, source from contact.ad_sharing
      where contact_id = ${id} order by recorded_at, choice`.execute(tx.db);
    return r.rows;
  });
const ok = (status: number) => status >= 200 && status < 300;
/** A second Membership with its own session and these permissions (tenant-wide, or for one Location). */
async function makeOther(tn: typeof A, perms: string[], locationId?: string): Promise<string> {
  const identityId = await newIdentity();
  const membershipId = await t.db.withTenant(tn.tenantId, async (tx) => {
    const row = await tx.db
      .insertInto('iam.membership')
      .values({ identity_id: identityId })
      .returning('id')
      .executeTakeFirstOrThrow();
    return row.id;
  });
  if (locationId) {
    await grantPermissions(t.db, tn.tenantId, { kind: 'membership', id: membershipId }, perms, locationId);
    return makeSession(t.db, tn.tenantId, membershipId, api.clock.now(), []);
  }
  return makeSession(t.db, tn.tenantId, membershipId, api.clock.now(), perms);
}
async function newIdentity(): Promise<string> {
  const id = uuidv7();
  await t.db.withPlatform(async (tx) => {
    await tx.db
      .insertInto('iam.identity')
      .values({ id, issuer: 'https://id.test.invalid/realms/crm', subject: `s-${id}` })
      .execute();
  });
  return id;
}

describe('the contract', () => {
  it('the two routes are in api/openapi.yaml, and an answer is what the contract says', async () => {
    const path = spec.paths['/v1/contacts/{id}/ad-sharing'] as Record<string, Json> | undefined;
    expect(path, 'the path is in the contract').toBeDefined();
    expect(Object.keys(path ?? {}).sort()).toEqual(expect.arrayContaining(['get', 'post']));
    const p = await person(rig, A, 'Ad Api Contract');
    const posted = await post(cookieA, p.id, { choice: 'no' });
    expect(ok(posted.status), await posted.clone().text()).toBe(true);
    const body = await get(cookieA, p.id).then((r) => r.json());
    const ok200 = (path?.get as Json)?.responses?.['200']?.content?.['application/json']?.schema;
    expect(ok200, 'GET has a schema for 200').toBeDefined();
    const valid = ajv.compile({ ...ok200, components: spec.components });
    expect(valid(body), JSON.stringify(valid.errors)).toBe(true);
    expect(valid({ nonsense: true }), 'the validator can fail').toBe(false);
  });
});

describe('what the person says', () => {
  it('a person without a record: the state is none and the history is empty; a "no" makes it no, with the person as the reason, and a later "yes" yes; both are kept, newest first', async () => {
    const p = await person(rig, A, 'Ad Api Sequence');
    const first = await get(cookieA, p.id);
    expect(first.status).toBe(200);
    expect(await first.json()).toMatchObject({ state: 'none', history: [] });

    expect(ok((await post(cookieA, p.id, { choice: 'no' })).status)).toBe(true);
    const afterNo = await get(cookieA, p.id).then((r) => r.json());
    expect(afterNo).toMatchObject({ state: 'no', reason: 'own_choice' });
    expect(afterNo.history).toHaveLength(1);
    expect(afterNo.history[0]).toMatchObject({ choice: 'no', source: 'staff' });

    api.clock.advance(MINUTE);
    expect(ok((await post(cookieA, p.id, { choice: 'yes' })).status)).toBe(true);
    const afterYes = await get(cookieA, p.id).then((r) => r.json());
    expect(afterYes).toMatchObject({ state: 'yes', reason: 'own_choice' });
    expect(afterYes.history.map((h: Json) => h.choice)).toEqual(['yes', 'no']);
    expect(await rows(A, p.id)).toEqual([
      { choice: 'no', source: 'staff' },
      { choice: 'yes', source: 'staff' },
    ]);
  });

  it('an opt-out from marketing messages: the state is no and the reason says so; a "yes" by staff is kept in the history and the state stays no', async () => {
    const p = await person(rig, A, 'Ad Api Marketing', { phone: true });
    await consent(rig, A, {
      pointId: p.phoneId as string,
      contactId: p.id,
      channel: 'whatsapp',
      kind: 'opt_out',
    });
    const before = await get(cookieA, p.id).then((r) => r.json());
    expect(before).toMatchObject({ state: 'no', reason: 'marketing_opt_out', history: [] });
    api.clock.advance(MINUTE);
    expect(ok((await post(cookieA, p.id, { choice: 'yes' })).status)).toBe(true);
    const after = await get(cookieA, p.id).then((r) => r.json());
    expect(after).toMatchObject({ state: 'no', reason: 'marketing_opt_out' });
    expect(after.history.map((h: Json) => h.choice)).toEqual(['yes']);
  });

  it('a person under a retention hold is unknown (the same 404) to a caller who may not see holds; one who may is told that the hold is why', async () => {
    const held = await person(rig, A, 'Ad Api Held');
    await t.db.withTenant(A.tenantId, (tx) =>
      placeContactHold(ctxOf(rig, tx), held.id, { reason: 'dispute', reviewOn: '2040-01-01' }),
    );
    const hidden = await capture(url(pathOf(held.id)), withSession(cookieA));
    expect(hidden.status).toBe(404);
    expect(stable(hidden)).toEqual(stable(await capture(url(pathOf(uuidv7())), withSession(cookieA))));
    expect((await post(cookieA, held.id, { choice: 'yes' })).status).toBe(404);
    expect(await rows(A, held.id)).toEqual([]);
    const holder = await makeOther(A, [...ALL, 'retention_hold.view']);
    expect(await get(holder, held.id).then((r) => r.json())).toMatchObject({ state: 'no', reason: 'held' });
  });

  it('the history shows an unconfirmed "yes" of a form as confirmed: false, the state stays no, and a "yes" by staff then makes it yes', async () => {
    const p = await person(rig, A, 'Ad Api Unconfirmed');
    await say(rig, A, p.id, 'no', new Date(rig.clock.now().getTime() - 60_000));
    await say(rig, A, p.id, 'yes', new Date(rig.clock.now().getTime() - 30_000), {
      confirmed: false,
      source: 'webhook',
    });
    const read = await get(cookieA, p.id);
    expect(read.status).toBe(200);
    const body = (await read.json()) as {
      state: string;
      history: { choice: string; source: string; confirmed?: boolean }[];
    };
    expect(body.state).toBe('no');
    expect(body.history.map((h) => [h.choice, h.source, h.confirmed])).toEqual([
      ['yes', 'webhook', false],
      ['no', 'staff', true],
    ]);
    const posted = await post(cookieA, p.id, { choice: 'yes' });
    expect(ok(posted.status), await posted.clone().text()).toBe(true);
    const after = (await (await get(cookieA, p.id)).json()) as {
      state: string;
      history: { choice: string; confirmed?: boolean }[];
    };
    expect(after.state).toBe('yes');
    expect(after.history.map((h) => [h.choice, h.confirmed])).toEqual([
      ['yes', true],
      ['yes', false],
      ['no', true],
    ]);
  });

  it('a body that is not a clear "yes" or "no" is refused and nothing is written', async () => {
    const p = await person(rig, A, 'Ad Api Refused');
    for (const bad of [
      {},
      { choice: 'maybe' },
      { choice: '' },
      { choice: true },
      { choice: 'no', extra: 1 },
      [],
    ])
      expect((await post(cookieA, p.id, bad)).status, JSON.stringify(bad)).toBe(400);
    expect(await rows(A, p.id)).toEqual([]);
  });

  it('a person who does not exist is 404, and an Idempotency-Key is required (400 without it)', async () => {
    expect((await post(cookieA, uuidv7(), { choice: 'no' })).status).toBe(404);
    expect((await get(cookieA, uuidv7())).status).toBe(404);
    const p = await person(rig, A, 'Ad Api No Key');
    const missing = await fetch(url(pathOf(p.id)), {
      method: 'POST',
      ...withSession(cookieA, { 'content-type': 'application/json' }),
      body: JSON.stringify({ choice: 'no' }),
    });
    expect(missing.status).toBe(400);
    expect(await rows(A, p.id)).toEqual([]);
  });
});

describe('a repeat with the same Idempotency-Key', () => {
  it('replays the first answer and writes one record; the same key with another body is refused and writes nothing', async () => {
    const p = await person(rig, A, 'Ad Api Repeat');
    const key = uuidv7();
    const a = await post(cookieA, p.id, { choice: 'no' }, key);
    const b = await post(cookieA, p.id, { choice: 'no' }, key);
    expect(ok(a.status)).toBe(true);
    expect(b.status).toBe(a.status);
    expect(b.headers.get('idempotent-replayed')).toBe('true');
    expect(await b.text()).toBe(await a.text());
    expect(await rows(A, p.id)).toHaveLength(1);
    const other = await post(cookieA, p.id, { choice: 'yes' }, key);
    expect(other.status).toBe(422);
    expect(await rows(A, p.id)).toHaveLength(1);
  });

  it('the same key at the same moment from two requests writes one record (really concurrent, repeated)', async () => {
    for (let round = 0; round < 6; round++) {
      const p = await person(rig, A, `Ad Api Twin ${round}`);
      const key = uuidv7();
      const answers = await Promise.all([
        post(cookieA, p.id, { choice: 'no' }, key),
        post(cookieA, p.id, { choice: 'no' }, key),
      ]);
      for (const r of answers) expect([200, 201, 409]).toContain(r.status);
      expect(
        answers.some((r) => ok(r.status)),
        `round ${round}`,
      ).toBe(true);
      expect(await rows(A, p.id), `round ${round}`).toHaveLength(1);
    }
  });
});

describe('a "yes" and a "no" at the same moment', () => {
  it('two requests in the same second leave the state no, every time, and both are in the history', async () => {
    for (let round = 0; round < 10; round++) {
      const p = await person(rig, A, `Ad Api Race ${round}`);
      const answers = await Promise.all([
        post(cookieA, p.id, { choice: 'yes' }),
        post(cookieA, p.id, { choice: 'no' }),
      ]);
      for (const r of answers) expect(ok(r.status), `round ${round}`).toBe(true);
      const body = await get(cookieA, p.id).then((r) => r.json());
      expect(body.state, `round ${round}`).toBe('no');
      expect(body.history).toHaveLength(2);
    }
  });
});

describe('a "no" and a merge at the same moment', () => {
  it('a "no" that was accepted is never lost: the survivor is no; a "no" that came too late is refused, not written to the person who is gone (really concurrent, repeated)', async () => {
    let accepted = 0;
    let refused = 0;
    for (let round = 0; round < 12; round++) {
      const loser = await person(rig, A, `Ad Api Merge Loser ${round}`);
      const survivor = await person(rig, A, `Ad Api Merge Survivor ${round}`);
      const proposal = await t.db.withTenant(A.tenantId, (tx) =>
        proposeMerge(ctxOf(rig, tx), { loserId: loser.id, survivorId: survivor.id }),
      );
      const [res] = await Promise.all([
        post(cookieA, loser.id, { choice: 'no' }),
        t.db.withTenant(A.tenantId, (tx) => confirmMerge(ctxOf(rig, tx), proposal.id, {})),
      ]);
      expect(res.status, `round ${round}`).toBeLessThan(500);
      const state = await t.db.withTenant(A.tenantId, (tx) => adSharingState(tx, survivor.id));
      if (ok(res.status)) {
        accepted++;
        expect(state, `round ${round}: the accepted "no" is the survivor's`).toBe('no');
      } else {
        refused++;
        expect(
          await rows(A, survivor.id),
          `round ${round}: a refused "no" wrote nothing for the survivor`,
        ).toEqual([]);
      }
    }
    expect(accepted + refused).toBe(12);
  });
});

describe('permissions', () => {
  it('reading needs contacts.view and writing contacts.manage: a viewer reads and cannot write; a caller without contacts.view reads nothing', async () => {
    const p = await person(rig, A, 'Ad Api Permissions');
    await say(rig, A, p.id, 'no', api.clock.now());
    const viewer = await makeOther(A, ['locations.view', 'contacts.view']);
    const got = await get(viewer, p.id);
    expect(got.status).toBe(200);
    // whether the caller may record is in the `Allow` header, never in the closed body
    expect(got.headers.get('allow')).toBe('GET');
    expect(await got.json()).toMatchObject({ state: 'no' });
    const denied = await post(viewer, p.id, { choice: 'yes' });
    expect(denied.status).toBe(403);
    expect(await rows(A, p.id)).toHaveLength(1);
    const none = await makeOther(A, ['locations.view']);
    expect((await get(none, p.id)).status).toBe(403);
    expect((await post(none, p.id, { choice: 'yes' })).status).toBe(403);
    expect(await rows(A, p.id)).toHaveLength(1);
    // the one who may manage can
    const manager = await makeOther(A, ['locations.view', 'contacts.view', 'contacts.manage']);
    expect((await get(manager, p.id)).headers.get('allow')).toBe('GET, POST');
    const said = await post(manager, p.id, { choice: 'yes' });
    expect(ok(said.status)).toBe(true);
    // kept for replays: nothing in it depends on the rights of who asks
    expect(said.headers.get('allow')).toBeNull();
  });

  it('a user limited to one Location: a person of that Location works, a person elsewhere answers like an unknown one and nothing is written', async () => {
    const mine = await person(rig, A, 'Ad Api Site Two', { locationId: secondLocation });
    const elsewhere = await person(rig, A, 'Ad Api Site One');
    const scoped = await makeOther(A, ALL, secondLocation);
    expect(ok((await post(scoped, mine.id, { choice: 'no' })).status)).toBe(true);
    expect((await get(scoped, mine.id)).status).toBe(200);
    const hiddenGet = await capture(url(pathOf(elsewhere.id)), withSession(scoped));
    const unknownGet = await capture(url(pathOf(uuidv7())), withSession(scoped));
    expect(hiddenGet.status).toBe(404);
    expect(stable(hiddenGet)).toEqual(stable(unknownGet));
    const hiddenPost = await post(scoped, elsewhere.id, { choice: 'no' });
    expect(hiddenPost.status).toBe(404);
    expect(await rows(A, elsewhere.id)).toEqual([]);
  });
});

describe("isolation: another business's person", () => {
  it("A's person is 404 for B (byte-identical to an unknown id) on both routes, B's write changes nothing, and each business reads its own record", async () => {
    const mine = await person(rig, A, 'Ad Api Isolation A');
    const theirs = await person(rig, B, 'Ad Api Isolation B');
    expect(ok((await post(cookieA, mine.id, { choice: 'no' })).status)).toBe(true);
    expect(ok((await post(cookieB, theirs.id, { choice: 'yes' })).status)).toBe(true);
    // each reads its own: the answer is not empty
    expect((await get(cookieA, mine.id).then((r) => r.json())).state).toBe('no');
    expect((await get(cookieB, theirs.id).then((r) => r.json())).state).toBe('yes');

    const foreign = await capture(url(pathOf(mine.id)), withSession(cookieB));
    const unknown = await capture(url(pathOf(uuidv7())), withSession(cookieB));
    expect(foreign.status).toBe(404);
    expect(stable(foreign)).toEqual(stable(unknown));
    const back = await capture(url(pathOf(theirs.id)), withSession(cookieA));
    expect(back.status).toBe(404);
    expect(stable(back)).toEqual(stable(await capture(url(pathOf(uuidv7())), withSession(cookieA))));

    const write = await post(cookieB, mine.id, { choice: 'yes' });
    const unknownWrite = await post(cookieB, uuidv7(), { choice: 'yes' });
    expect(write.status).toBe(404);
    expect(unknownWrite.status).toBe(404);
    expect(await rows(A, mine.id)).toEqual([{ choice: 'no', source: 'staff' }]);
    expect(await rows(B, mine.id)).toEqual([]);
  });
});

describe('no personal value leaves the record', () => {
  it('the name, phone and e-mail of the person are in no log line, no audit row, no change-feed row and no event; the audit names the person by id', async () => {
    const S = { name: 'Zqvx Plantedname Adshare', mail: 'zqvx.adshare@example.invalid' };
    const p = await person(rig, A, S.name, { phone: '+971500889955', email: S.mail });
    await consent(rig, A, {
      pointId: p.phoneId as string,
      contactId: p.id,
      channel: 'whatsapp',
      kind: 'opt_in',
    });
    expect(ok((await post(cookieA, p.id, { choice: 'no' })).status)).toBe(true);
    api.clock.advance(MINUTE);
    expect(ok((await post(cookieA, p.id, { choice: 'yes' })).status)).toBe(true);
    const answer = await (await get(cookieA, p.id)).text();
    // the pool of the feed numbers its entries
    for (let i = 0; i < 6; i++)
      await new WorkerPool(t.db, registry, api.clock, {
        pool: 'd',
        workerId: 'ad-api',
        concurrency: 2,
      }).runOnce();
    const text = async (query: ReturnType<typeof sql>) =>
      t.db.withTenant(A.tenantId, async (tx) =>
        ((await query.execute(tx.db)).rows as { j: string }[]).map((r) => r.j).join('\n'),
      );
    // the feed's own transaction number (xid) is left out: on a much-used database it has 7 digits and reads like a phone number
    const feed = await text(sql`select (to_jsonb(c) - 'xid')::text as j from platform.change_entry c`);
    const audit = await text(sql`select to_jsonb(a)::text as j from platform.audit_log a`);
    const events = await text(sql`select to_jsonb(e)::text as j from platform.business_event e`);
    // planted: the audit knows the person and the two records
    expect(audit).toContain(p.id);
    expect(audit).toMatch(/ad_sharing_no/);
    expect(audit).toMatch(/ad_sharing_yes/);
    expect(logLines.length).toBeGreaterThan(0);
    expect(answer).toContain('"yes"');
    const planted = [S.name, S.mail, '971500889955', '500889955', 'Plantedname'];
    for (const [channel, body] of [
      ['log', logLines.join('\n')],
      ['audit', audit],
      ['feed', feed],
      ['events', events],
    ] as const)
      for (const secret of planted) expect(body, `${channel} holds ${secret}`).not.toContain(secret);
    // planted: the name is in the system, in the person's own record
    expect(await (await fetch(url(`/v1/contacts/${p.id}`), withSession(cookieA))).text()).toContain(S.name);
  });
});
