// Retention hold API (M1-08; PADR-029, 042, 013): place, release and list holds on a Contact over HTTP. Only
// retention.manage holders may change holds; a held Contact answers 404 to callers without retention_hold.view and
// is audited for holders; another tenant's Contact answers byte-identical to an unknown one. Synthetic data only.
import { readFileSync } from 'node:fs';
import { Ajv2020 } from 'ajv/dist/2020.js';
import addFormatsModule from 'ajv-formats';
import yaml from 'js-yaml';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
  registerContactPermissions,
  registerContactRoutes,
  registerMergeRoutes,
  registerRetentionRoutes,
} from '../src/modules/contact/index.ts';
import { TestClock } from '../src/platform/clock/index.ts';
import { feedSequencerKind } from '../src/platform/feed/index.ts';
import { idempotencyExpireKind } from '../src/platform/http/idempotency.ts';
import { uuidv7 } from '../src/platform/ids.ts';
import { platformPermissions } from '../src/platform/policy/index.ts';
import { WorkRegistry } from '../src/platform/work/index.ts';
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

let t: TestDb;
let api: ApiHarness;
let A: Awaited<ReturnType<typeof makeTenant>>;
let B: Awaited<ReturnType<typeof makeTenant>>;
let records: string; // retention.manage + retention_hold.view
let staffA: string; // contacts only
let managerNoView: string; // retention.manage without retention_hold.view
let cookieB: string;
const registry = new WorkRegistry();
const permissions = registerContactPermissions(platformPermissions());
const CONTACTS = ['locations.view', 'contacts.view', 'contacts.manage'];

const spec = yaml.load(readFileSync('api/openapi.yaml', 'utf8')) as {
  components: { schemas: Record<string, Record<string, unknown>> };
};
const addFormats = addFormatsModule as unknown as typeof addFormatsModule.default;
const ajv = addFormats(new Ajv2020({ strict: false }));
const validate = (name: string, value: unknown) =>
  ajv.compile({ ...spec.components.schemas[name], components: spec.components })(value);

async function member(tenantId: string, perms: string[]): Promise<string> {
  const identityId = uuidv7();
  await t.db.withPlatform(async (tx) => {
    await tx.db
      .insertInto('iam.identity')
      .values({ id: identityId, issuer: 'https://id.test.invalid/realms/crm', subject: `s-${identityId}` })
      .execute();
  });
  const membershipId = await t.db.withTenant(tenantId, async (tx) => {
    const row = await tx.db
      .insertInto('iam.membership')
      .values({ identity_id: identityId })
      .returning('id')
      .executeTakeFirstOrThrow();
    return row.id;
  });
  return makeSession(t.db, tenantId, membershipId, api.clock.now(), perms);
}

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
      registerRetentionRoutes(server.app, server.pipeline, { clock, registry });
    },
  });
  A = await makeTenant(t.db, 'Retention API A', 'AE');
  B = await makeTenant(t.db, 'Retention API B', 'IN');
  records = await makeSession(t.db, A.tenantId, A.adminMembershipId as string, api.clock.now(), [
    ...CONTACTS,
    'retention.manage',
    'retention_hold.view',
  ]);
  staffA = await member(A.tenantId, CONTACTS);
  managerNoView = await member(A.tenantId, [...CONTACTS, 'retention.manage']);
  cookieB = await makeSession(t.db, B.tenantId, B.adminMembershipId as string, api.clock.now(), [
    ...CONTACTS,
    'retention.manage',
    'retention_hold.view',
  ]);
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
const HOLD = { reason: 'legal_request', review_on: '2027-06-01' };

describe('retention holds over HTTP', () => {
  it('places, hides, audits, lists the history and releases', async () => {
    const id = await contact(staffA, A, 'Http Held');
    // staff without retention.manage cannot place one (403 before any lookup)
    expect((await post(staffA, `/v1/contacts/${id}/retention-hold`, HOLD)).status).toBe(403);

    const key = uuidv7();
    const placed = await post(records, `/v1/contacts/${id}/retention-hold`, HOLD, key);
    expect(placed.status).toBe(201);
    const body = await placed.json();
    expect(validate('ContactWritten', body)).toBe(true);
    const replay = await post(records, `/v1/contacts/${id}/retention-hold`, HOLD, key);
    expect(replay.headers.get('idempotent-replayed')).toBe('true');
    const twice = await post(records, `/v1/contacts/${id}/retention-hold`, HOLD);
    expect(twice.status).toBe(409);
    expect((await twice.json()).code).toBe('retention_hold_exists');

    // without retention_hold.view the held Contact is unknown: byte-identical to a random id
    const hidden = await capture(url(`/v1/contacts/${id}`), withSession(staffA));
    const unknown = await capture(url(`/v1/contacts/${uuidv7()}`), withSession(staffA));
    expect(hidden.status).toBe(404);
    expect(stable(hidden)).toEqual(stable(unknown));
    const list = await (await read(staffA, '/v1/contacts?limit=200')).json();
    expect(list.data.map((c: { id: string }) => c.id)).not.toContain(id);
    // a holder sees it, and the read is audited (ids only)
    expect((await read(records, `/v1/contacts/${id}`)).status).toBe(200);
    const audits = await t.db.withTenant(A.tenantId, (tx) =>
      tx.db
        .selectFrom('platform.audit_log')
        .select(['action', 'data'])
        .where('entity_id', '=', id)
        .where('action', 'in', ['contact.held_read', 'retention.hold_placed'])
        .execute(),
    );
    expect(audits.map((a) => a.action).sort()).toEqual(['contact.held_read', 'retention.hold_placed']);
    // a held Contact cannot be merged
    const other = await contact(staffA, A, 'Http Other');
    const merge = await post(records, '/v1/contact-merges', { loser_id: id, survivor_id: other });
    expect(merge.status).toBe(409);
    expect((await merge.json()).code).toBe('record_held');

    const released = await post(records, `/v1/contacts/${id}/retention-hold/release`, { reason: 'resolved' });
    expect(released.status).toBe(200);
    expect(await released.json()).toEqual({ id: body.id, version: 2 });
    const again = await post(records, `/v1/contacts/${id}/retention-hold/release`, { reason: 'resolved' });
    expect(again.status).toBe(409);
    expect((await again.json()).code).toBe('retention_hold_not_open');
    expect((await read(staffA, `/v1/contacts/${id}`)).status).toBe(200);

    const history = await read(records, `/v1/contacts/${id}/retention-holds`);
    const h = await history.json();
    expect(history.status).toBe(200);
    expect(h.data).toHaveLength(1);
    for (const item of h.data) expect(validate('RetentionHold', item)).toBe(true);
    expect(h.data[0]).toMatchObject({
      reason: 'legal_request',
      review_on: '2027-06-01',
      release_reason: 'resolved',
    });
  });

  it('refuses a free-text reason and a bad date', async () => {
    const id = await contact(staffA, A, 'Http Bad');
    expect(
      (
        await post(records, `/v1/contacts/${id}/retention-hold`, {
          reason: 'my lawyer said',
          review_on: '2027-01-01',
        })
      ).status,
    ).toBe(400);
    expect(
      (await post(records, `/v1/contacts/${id}/retention-hold`, { reason: 'other', review_on: '01/01/2027' }))
        .status,
    ).toBe(400);
    // an unknown field is dropped by the server's schema step (no column could hold it anyway)
    const extra = await post(records, `/v1/contacts/${id}/retention-hold`, {
      reason: 'other',
      review_on: '2027-01-01',
      note: 'Asha Rao asked',
    });
    expect(extra.status).toBe(201);
    const stored = await t.db.withTenant(A.tenantId, (tx) =>
      tx.db.selectFrom('platform.retention_hold').selectAll().where('record_id', '=', id).execute(),
    );
    expect(JSON.stringify(stored)).not.toContain('Asha');
  });

  it("another tenant's Contact answers like an unknown one on every hold route", async () => {
    const id = await contact(staffA, A, 'Http Foreign');
    for (const [method, path, body] of [
      ['POST', `/v1/contacts/${id}/retention-hold`, HOLD],
      ['POST', `/v1/contacts/${id}/retention-hold/release`, { reason: 'resolved' }],
      ['GET', `/v1/contacts/${id}/retention-holds`, undefined],
    ] as const) {
      const unknownPath = path.replace(id, uuidv7());
      const init = (_p: string) => ({
        method,
        ...withSession(
          cookieB,
          body ? { 'content-type': 'application/json', 'idempotency-key': uuidv7() } : {},
        ),
        ...(body ? { body: JSON.stringify(body) } : {}),
      });
      const foreign = await capture(url(path), init(path));
      const unknown = await capture(url(unknownPath), init(unknownPath));
      expect(foreign.status).toBe(404);
      expect(stable(foreign)).toEqual(stable(unknown));
      const malformed = await capture(url(path.replace(id, 'not-a-uuid')), init(path));
      expect(stable(malformed)).toEqual(stable(unknown));
    }
    // and A's Contact was not held by B's attempt
    expect((await read(staffA, `/v1/contacts/${id}`)).status).toBe(200);
  });

  it('deciding on holds needs retention_hold.view too: retention.manage alone is refused before any lookup', async () => {
    const id = await contact(staffA, A, 'Http Manager');
    expect((await post(managerNoView, `/v1/contacts/${id}/retention-hold`, HOLD)).status).toBe(403);
    expect((await read(managerNoView, `/v1/contacts/${id}/retention-holds`)).status).toBe(403);
    expect((await post(managerNoView, `/v1/contacts/${uuidv7()}/retention-hold`, HOLD)).status).toBe(403);
  });

  // M1-21: the hold history is keyed by a Contact, so a merged Contact answers 301 and an erased one 410
  it('GET /v1/contacts/{id}/retention-holds: merged answers 301 to the survivor (erased 410: test/m1-exit-contract.test.ts)', async () => {
    const loser = await contact(staffA, A, 'Http Holds Merged Away');
    const survivor = await contact(staffA, A, 'Http Holds Survivor');
    const p = await (
      await post(records, '/v1/contact-merges', { loser_id: loser, survivor_id: survivor })
    ).json();
    expect((await post(records, `/v1/contact-merges/${p.id}/confirm`)).status).toBe(200);
    const moved = await fetch(url(`/v1/contacts/${loser}/retention-holds`), {
      ...withSession(records),
      redirect: 'manual',
    });
    expect(moved.status).toBe(301);
    expect(moved.headers.get('location')).toBe(`/v1/contacts/${survivor}/retention-holds`);
    expect((await moved.json()).merged_into).toBe(survivor);
    expect((await read(records, `/v1/contacts/${survivor}/retention-holds`)).status).toBe(200);
  });

  it('a merged Contact does not reveal a held survivor (no redirect, no merged_into)', async () => {
    const loser = await contact(staffA, A, 'Http Merged Away');
    const survivor = await contact(staffA, A, 'Http Held Survivor');
    const p = await (
      await post(records, '/v1/contact-merges', { loser_id: loser, survivor_id: survivor })
    ).json();
    expect((await post(records, `/v1/contact-merges/${p.id}/confirm`)).status).toBe(200);
    expect((await read(staffA, `/v1/contacts/${loser}`)).status).toBe(301);
    expect((await post(records, `/v1/contacts/${survivor}/retention-hold`, HOLD)).status).toBe(201);

    const hidden = await capture(url(`/v1/contacts/${loser}`), withSession(staffA));
    const unknown = await capture(url(`/v1/contacts/${uuidv7()}`), withSession(staffA));
    expect(hidden.status).toBe(404);
    expect(stable(hidden)).toEqual(stable(unknown));
    const patch = await fetch(url(`/v1/contacts/${loser}`), {
      method: 'PATCH',
      ...withSession(staffA, {
        'content-type': 'application/json',
        'idempotency-key': uuidv7(),
        'if-match': '"1"',
      }),
      body: JSON.stringify({ name: 'Http Renamed' }),
    });
    const pb = await patch.json();
    expect(patch.status).toBe(409);
    expect(pb.code).toBe('record_merged');
    expect(pb.merged_into).toBeUndefined();
    // a holder still gets the redirect
    expect((await read(records, `/v1/contacts/${loser}`)).status).toBe(301);
  });

  // M1-21 (isolation audit): the 301 to a survivor is shown only to a caller who passes the same three permissions
  // in the survivor's Location; otherwise the merged Contact answers like an unknown one. (A caller without
  // retention_hold.view at all never gets that far: 403 before any lookup, covered above; so the reachable hidden
  // survivors are the ones in a Location where the caller lacks one of the three.)
  describe('GET /v1/contacts/{id}/retention-holds on a merged Contact: a survivor the caller cannot see is not revealed', () => {
    const NEEDED = ['contacts.view', 'retention.manage', 'retention_hold.view'];
    const merge = async (loser: string, survivor: string) => {
      const p = await (
        await post(records, '/v1/contact-merges', { loser_id: loser, survivor_id: survivor })
      ).json();
      expect((await post(records, `/v1/contact-merges/${p.id}/confirm`)).status).toBe(200);
    };
    const manual = (cookie: string) => ({ ...withSession(cookie), redirect: 'manual' as const });
    const noReveal = async (cookie: string, loser: string) => {
      const hidden = await capture(url(`/v1/contacts/${loser}/retention-holds`), manual(cookie));
      const unknown = await capture(url(`/v1/contacts/${uuidv7()}/retention-holds`), manual(cookie));
      expect(hidden.status).toBe(404);
      expect(stable(hidden)).toEqual(stable(unknown));
      expect(hidden.headers.map(([k]) => k)).not.toContain('location');
      expect(hidden.body).not.toContain('merged_into');
    };
    const scoped = async (grant: (actor: { kind: 'membership'; id: string }) => Promise<void>) => {
      const identityId = uuidv7();
      await t.db.withPlatform(async (tx) => {
        await tx.db
          .insertInto('iam.identity')
          .values({
            id: identityId,
            issuer: 'https://id.test.invalid/realms/crm',
            subject: `s-${identityId}`,
          })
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
      await grant({ kind: 'membership', id: membershipId });
      return makeSession(t.db, A.tenantId, membershipId, api.clock.now(), []);
    };

    it('a survivor in a Location where the caller lacks contacts.view, retention.manage or retention_hold.view: 404 like an unknown id; the same callers still get 301 to a survivor in their own Location', async () => {
      const loc2 = await t.db.withTenant(A.tenantId, (tx) =>
        tx.db
          .insertInto('platform.location')
          .values({
            name: 'Holds second place',
            country_code: 'AE',
            time_zone: 'Asia/Dubai',
            phone_country: 'AE',
          })
          .returning('id')
          .executeTakeFirstOrThrow(),
      );
      const here = A.locationIds[0] as string;
      const mk = async (name: string, locationId: string) => {
        const res = await post(records, '/v1/contacts', { name, location_id: locationId });
        expect(res.status).toBe(201);
        return (await res.json()).id as string;
      };
      const loserFar = await mk('Http Holds Loser Far', here);
      const survivorFar = await mk('Http Holds Survivor Far', loc2.id);
      const loserNear = await mk('Http Holds Loser Near', here);
      const survivorNear = await mk('Http Holds Survivor Near', here);
      await merge(loserFar, survivorFar);
      await merge(loserNear, survivorNear);

      // (a) every permission, but only in the first Location
      const onlyHere = await scoped((actor) => grantPermissions(t.db, A.tenantId, actor, NEEDED, here));
      // (b) contacts.view and retention.manage everywhere, retention_hold.view only in the first Location
      const holdsHere = await scoped(async (actor) => {
        await grantPermissions(t.db, A.tenantId, actor, ['contacts.view', 'retention.manage']);
        await grantPermissions(t.db, A.tenantId, actor, ['retention_hold.view'], here);
      });
      for (const cookie of [onlyHere, holdsHere]) {
        await noReveal(cookie, loserFar);
        const ok = await fetch(url(`/v1/contacts/${loserNear}/retention-holds`), manual(cookie));
        expect(ok.status).toBe(301);
        expect(ok.headers.get('location')).toBe(`/v1/contacts/${survivorNear}/retention-holds`);
        expect((await ok.json()).merged_into).toBe(survivorNear);
      }
      // control: a caller with every Location is sent to the far survivor
      const all = await fetch(url(`/v1/contacts/${loserFar}/retention-holds`), manual(records));
      expect(all.status).toBe(301);
      expect(all.headers.get('location')).toBe(`/v1/contacts/${survivorFar}/retention-holds`);
      // and a caller with no retention_hold.view anywhere is refused before the lookup, merged or not
      expect((await read(managerNoView, `/v1/contacts/${loserFar}/retention-holds`)).status).toBe(403);
    });
  });
});
