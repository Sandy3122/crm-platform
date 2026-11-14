// Contact merge API (M1-07; PADR-013, 029): propose, read, confirm, cancel over HTTP. The old id answers 301 on
// read and 409 on write; another tenant's Contacts and merge requests answer like unknown ones (404); the responses
// match the OpenAPI schemas. Synthetic data only.
import { readFileSync } from 'node:fs';
import { Ajv2020 } from 'ajv/dist/2020.js';
import addFormatsModule from 'ajv-formats';
import yaml from 'js-yaml';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
  registerContactPermissions,
  registerContactRoutes,
  registerMergeRoutes,
} from '../src/modules/contact/index.ts';
import { TestClock } from '../src/platform/clock/index.ts';
import { feedSequencerKind } from '../src/platform/feed/index.ts';
import { idempotencyExpireKind } from '../src/platform/http/idempotency.ts';
import { uuidv7 } from '../src/platform/ids.ts';
import { platformPermissions } from '../src/platform/policy/index.ts';
import { WorkRegistry } from '../src/platform/work/index.ts';
import { type ApiHarness, makeSession, stable, startApi, withSession } from './support/api.ts';
import { createTestDb, makeTenant, type TestDb } from './support/db.ts';

declare global {
  interface Response {
    // biome-ignore lint/suspicious/noExplicitAny: test responses are read as loose JSON
    json(): Promise<any>;
  }
}

let t: TestDb;
let api: ApiHarness;
let A: Awaited<ReturnType<typeof makeTenant>>;
let B: Awaited<ReturnType<typeof makeTenant>>;
let cookieA: string;
let cookieB: string;
let viewerA: string;
const registry = new WorkRegistry();
const permissions = registerContactPermissions(platformPermissions());
const ALL = ['locations.view', 'contacts.view', 'contacts.manage'];

const spec = yaml.load(readFileSync('api/openapi.yaml', 'utf8')) as {
  components: { schemas: Record<string, Record<string, unknown>> };
};
const addFormats = addFormatsModule as unknown as typeof addFormatsModule.default;
const ajv = addFormats(new Ajv2020({ strict: false }));
const validate = (name: string, value: unknown) =>
  ajv.compile({ ...spec.components.schemas[name], components: spec.components })(value);

beforeAll(async () => {
  t = await createTestDb();
  const clock = new TestClock('2026-11-06T08:00:00Z');
  registry.register(idempotencyExpireKind(clock, () => registry));
  registry.register(feedSequencerKind(clock, () => registry));
  api = await startApi(t.db, clock, {
    registry,
    permissions,
    configure: (server) => {
      registerContactRoutes(server.app, server.pipeline, { clock, registry, permissions });
      registerMergeRoutes(server.app, server.pipeline, { clock, registry });
    },
  });
  A = await makeTenant(t.db, 'Merge API A', 'AE');
  B = await makeTenant(t.db, 'Merge API B', 'IN');
  cookieA = await makeSession(t.db, A.tenantId, A.adminMembershipId as string, api.clock.now(), ALL);
  cookieB = await makeSession(t.db, B.tenantId, B.adminMembershipId as string, api.clock.now(), ALL);
  viewerA = await makeViewer();
});
afterAll(async () => {
  await api?.stop();
  await t?.dispose();
});

const url = (path: string) => `${api.base}${path}`;
const post = (cookie: string, path: string, body: unknown = {}, key = uuidv7()) =>
  fetch(url(path), {
    method: 'POST',
    ...withSession(cookie, { 'content-type': 'application/json', 'idempotency-key': key }),
    body: JSON.stringify(body),
  });
const read = (cookie: string, path: string) =>
  fetch(url(path), { ...withSession(cookie), redirect: 'manual' });
const contact = async (cookie: string, tenant: typeof A, name: string) => {
  const res = await post(cookie, '/v1/contacts', { name, location_id: tenant.locationIds[0] });
  expect(res.status).toBe(201);
  return (await res.json()).id as string;
};

describe('merge over HTTP', () => {
  it('proposes, confirms, and the old id then answers 301 on read and 409 on write', async () => {
    const loser = await contact(cookieA, A, 'Http Dup');
    const survivor = await contact(cookieA, A, 'Http Keep');
    const proposed = await post(cookieA, '/v1/contact-merges', { loser_id: loser, survivor_id: survivor });
    expect(proposed.status).toBe(201);
    const p = await proposed.json();
    expect(validate('ContactWritten', p)).toBe(true);
    expect(proposed.headers.get('location')).toBe(`/v1/contact-merges/${p.id}`);
    // nothing moved yet
    expect((await read(cookieA, `/v1/contacts/${loser}`)).status).toBe(200);

    const got = await read(cookieA, `/v1/contact-merges/${p.id}`);
    const body = await got.json();
    expect(validate('ContactMerge', body)).toBe(true);
    expect(body).toMatchObject({ status: 'proposed', loser_id: loser, survivor_id: survivor, moved: null });

    const key = uuidv7();
    const confirmed = await post(cookieA, `/v1/contact-merges/${p.id}/confirm`, {}, key);
    expect(confirmed.status).toBe(200);
    const replay = await post(cookieA, `/v1/contact-merges/${p.id}/confirm`, {}, key);
    expect(replay.headers.get('idempotent-replayed')).toBe('true');
    const again = await post(cookieA, `/v1/contact-merges/${p.id}/confirm`);
    expect(again.status).toBe(409);
    expect((await again.json()).code).toBe('merge_not_open');

    const old = await read(cookieA, `/v1/contacts/${loser}`);
    expect(old.status).toBe(301);
    expect(old.headers.get('location')).toBe(`/v1/contacts/${survivor}`);
    const patch = await fetch(url(`/v1/contacts/${loser}`), {
      method: 'PATCH',
      ...withSession(cookieA, {
        'content-type': 'application/json',
        'idempotency-key': uuidv7(),
        'if-match': '"1"',
      }),
      body: JSON.stringify({ name: 'x' }),
    });
    expect(patch.status).toBe(409);
    expect((await patch.json()).code).toBe('record_merged');
    // the old id is gone from the list
    const list = await (await read(cookieA, '/v1/contacts?limit=200')).json();
    expect(list.data.map((c: { id: string }) => c.id)).not.toContain(loser);
    const record = await (await read(cookieA, `/v1/contact-merges/${p.id}`)).json();
    expect(record).toMatchObject({ status: 'confirmed', moved: { contact_points: 0 } });
    // a merged Contact cannot be proposed again
    const third = await contact(cookieA, A, 'Http Third');
    const stale = await post(cookieA, '/v1/contact-merges', { loser_id: loser, survivor_id: third });
    expect(stale.status).toBe(409);
    expect((await stale.json()).code).toBe('record_merged');
  });

  it('cancels, and refuses a second open proposal for the same loser', async () => {
    const loser = await contact(cookieA, A, 'Cancel Dup');
    const survivor = await contact(cookieA, A, 'Cancel Keep');
    const p = await (
      await post(cookieA, '/v1/contact-merges', { loser_id: loser, survivor_id: survivor })
    ).json();
    const dup = await post(cookieA, '/v1/contact-merges', { loser_id: loser, survivor_id: survivor });
    expect(dup.status).toBe(409);
    expect((await dup.json()).code).toBe('merge_already_proposed');
    expect((await post(cookieA, `/v1/contact-merges/${p.id}/cancel`)).status).toBe(200);
    expect((await read(cookieA, `/v1/contacts/${loser}`)).status).toBe(200);
  });

  it('needs contacts.manage to propose or confirm; a viewer may read the request', async () => {
    const loser = await contact(cookieA, A, 'Perm Dup');
    const survivor = await contact(cookieA, A, 'Perm Keep');
    expect(
      (await post(viewerA, '/v1/contact-merges', { loser_id: loser, survivor_id: survivor })).status,
    ).toBe(403);
    const p = await (
      await post(cookieA, '/v1/contact-merges', { loser_id: loser, survivor_id: survivor })
    ).json();
    const seen = await read(viewerA, `/v1/contact-merges/${p.id}`);
    expect(seen.status).toBe(200);
    expect((await seen.json()).moved).toBeNull(); // the counts are for those who may manage both Contacts
    expect((await post(viewerA, `/v1/contact-merges/${p.id}/confirm`)).status).toBe(403);
  });

  it("another tenant's Contacts and merge requests answer like unknown ones (byte-identical 404)", async () => {
    const mine = await contact(cookieA, A, 'Iso Mine');
    const theirs = await contact(cookieB, B, 'Iso Theirs');
    const other = await post(cookieA, '/v1/contact-merges', { loser_id: mine, survivor_id: theirs });
    const unknown = await post(cookieA, '/v1/contact-merges', { loser_id: mine, survivor_id: uuidv7() });
    const malformed = await post(cookieA, '/v1/contact-merges', { loser_id: mine, survivor_id: 'nope' });
    expect([other.status, unknown.status, malformed.status]).toEqual([404, 404, 404]);
    // the whole answer: status, headers (apart from Date and X-Correlation-Id) and body
    const whole = async (res: Response) =>
      stable({ status: res.status, headers: [...res.headers.entries()], body: await res.text() });
    const wholeUnknown = await whole(unknown);
    expect(await whole(other)).toEqual(wholeUnknown);
    // a malformed id in the body is a schema refusal only if the route says so; today it answers the same 404
    expect(await whole(malformed)).toEqual(wholeUnknown);

    const keep = await contact(cookieA, A, 'Iso Keep');
    const p = await (await post(cookieA, '/v1/contact-merges', { loser_id: mine, survivor_id: keep })).json();
    // the control: tenant B proposes, reads and cancels a merge of its own Contacts on the same routes
    const b1 = await contact(cookieB, B, 'Iso B One');
    const b2 = await contact(cookieB, B, 'Iso B Two');
    const ownProposal = await post(cookieB, '/v1/contact-merges', { loser_id: b1, survivor_id: b2 });
    expect(ownProposal.status).toBe(201);
    const ownId = (await ownProposal.json()).id as string;
    expect((await read(cookieB, `/v1/contact-merges/${ownId}`)).status).toBe(200);
    // foreign, unknown and malformed ids answer byte-identically (status, headers and body) on read, confirm and cancel
    const same = async (make: (id: string) => Promise<Response>) => {
      const answers = [];
      for (const id of [p.id, uuidv7(), 'not-an-id']) {
        const res = await make(id);
        expect(res.status).toBe(404);
        answers.push(await whole(res));
      }
      expect(answers[0]).toEqual(answers[1]);
      expect(answers[2]).toEqual(answers[1]);
    };
    await same((id) => read(cookieB, `/v1/contact-merges/${id}`));
    await same((id) => post(cookieB, `/v1/contact-merges/${id}/confirm`));
    await same((id) => post(cookieB, `/v1/contact-merges/${id}/cancel`));
    expect((await post(cookieB, `/v1/contact-merges/${ownId}/cancel`)).status).toBe(200);
    // a foreign Contact as the loser is refused the same way
    expect((await post(cookieA, '/v1/contact-merges', { loser_id: theirs, survivor_id: mine })).status).toBe(
      404,
    );
    const still = await (await read(cookieA, `/v1/contact-merges/${p.id}`)).json();
    expect(still.status).toBe('proposed');
  });
});

/** A second Membership (its own identity) that may only view Contacts. */
async function makeViewer(): Promise<string> {
  const identityId = uuidv7();
  await t.db.withPlatform(async (tx) => {
    await tx.db
      .insertInto('iam.identity')
      .values({ id: identityId, issuer: 'https://id.test.invalid/realms/crm', subject: `s-${identityId}` })
      .execute();
  });
  const membershipId = await t.db.withTenant(A.tenantId, async (tx) => {
    const row = await tx.db
      .insertInto('iam.membership')
      .values({ identity_id: identityId })
      .returning('id')
      .executeTakeFirstOrThrow();
    return row.id;
  });
  return makeSession(t.db, A.tenantId, membershipId, api.clock.now(), ['locations.view', 'contacts.view']);
}
