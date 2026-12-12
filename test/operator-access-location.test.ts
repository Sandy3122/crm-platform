// M10-03: the tenant's optional "allowed operator access locations" list (PADR-023, 05e row 023). Written from the task's
// criteria and the approved plan (.orchestration/M10-03/03-plan.md) BEFORE the code exists.
//
// What a "location" is here: a SELF-DECLARED, UNVERIFIED label the operator types when asking for access (for example
// `ae`, `remote_apac`). It is a policy label, not a network check; a dishonest operator can type anything. These tests
// prove the policy (list on -> unlisted or absent label refused, nothing written; list off -> unchanged), never that the
// label is true.
//
// The interface these tests assume (from the plan; a name that must change is changed here with a reason):
//   - src/platform/security/operator-access-location.ts: validateEntry({ label }) -> { label }, validateSettings({ entries })
//     -> { entries }, MAX_ENTRIES (20), locationAllowedBy(list, label) (empty list = unrestricted), listOperatorAccessLocations(tx).
//     A bad value THROWS; the message names the rule or field code, never the value.
//   - requestOperatorAccess(db, { ..., requestedLocation? }) -> with a NON-EMPTY allow-list in the target tenant, an absent or
//     unlisted label throws OperatorAccessInputError (or a subclass), inside the same transaction, so NOTHING is stored:
//     zero rows in iam.operator_access_request and zero operator_access.requested audit rows. Issuer check stays first.
//   - iam.operator_access_request.requested_location (nullable text, CHECK ^[a-z][a-z0-9_]{0,63}$); GET
//     /v1/operator-access-requests carries it; the operator_access.requested audit row carries it.
//   - no new Problem code and no HTTP route for the request step (the refusal is a thrown error).
// Synthetic data only: invented labels, example.com / .invalid addresses.
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { TestClock } from '../src/platform/clock/index.ts';
import { sql } from '../src/platform/db/index.ts';
import * as identity from '../src/platform/identity/index.ts';
import { OperatorAccessInputError } from '../src/platform/identity/index.ts';
import * as loc from '../src/platform/security/operator-access-location.ts';
import { type ApiHarness, csrfOf, makeSession, startApi } from './support/api.ts';
import { createTestDb, makeTenant, type TestDb } from './support/db.ts';
import { addStaffMember, testKeys } from './support/identity.ts';

declare global {
  interface Response {
    // biome-ignore lint/suspicious/noExplicitAny: test responses are read as loose JSON
    json(): Promise<any>;
  }
}
type Tenant = Awaited<ReturnType<typeof makeTenant>>;
// biome-ignore lint/suspicious/noExplicitAny: loose JSON
type Json = any;

const clock = new TestClock('2026-12-14T08:00:00Z');
let t: TestDb;
let api: ApiHarness;
let seq = 0;
const newTenant = (country: 'AE' | 'IN' = 'AE') => makeTenant(t.db, `Operator location ${++seq}`, country);

beforeAll(async () => {
  t = await createTestDb();
  api = await startApi(t.db, clock);
}, 60_000);
afterAll(async () => {
  await api?.stop();
  await t?.dispose();
});

// ---------- helpers ----------

const requestFn = () => {
  const fn = (identity as Record<string, unknown>).requestOperatorAccess as (
    db: unknown,
    input: Record<string, unknown>,
  ) => Promise<{ id: string }>;
  expect(typeof fn, 'requestOperatorAccess is exported (M10-02)').toBe('function');
  return fn;
};

async function newOperatorIdentity(): Promise<string> {
  return t.db.withPlatform(async ({ db }) => {
    const row = await db
      .insertInto('iam.identity')
      .values({
        issuer: 'https://ops.example.invalid/realms/support',
        subject: `operator-${crypto.randomUUID()}`,
      })
      .returning('id')
      .executeTakeFirstOrThrow();
    return row.id;
  });
}

/** the tenant turns the allow-list on by listing labels (the table, not the route, so these tests stand on their own) */
async function listLabels(tenant: Tenant, labels: string[]) {
  for (const label of labels)
    await t.db.withTenant(tenant.tenantId, (tx) =>
      sql`insert into platform.tenant_operator_access_location (label, created_at)
          values (${label}, now())`.execute(tx.db),
    );
}

/** an operator's request through the ops-tool function; `requestedLocation` omitted when undefined */
function ask(tenant: Tenant, o: { identityId?: string; location?: string; issuers?: string[] } = {}) {
  return (async () => {
    const identityId = o.identityId ?? (await newOperatorIdentity());
    return requestFn()(t.db, {
      tenantId: tenant.tenantId,
      identityId,
      reasonCode: 'support_ticket',
      ticketCode: `TKT-${2000 + ++seq}`,
      ...(o.location === undefined ? {} : { requestedLocation: o.location }),
      ...(o.issuers === undefined ? {} : { operatorIssuers: o.issuers }),
    });
  })();
}

const requestRows = (tenant: Tenant) =>
  t.db.withTenant(tenant.tenantId, ({ db }) =>
    db
      .selectFrom('iam.operator_access_request' as never)
      .selectAll()
      .execute(),
  ) as Promise<Json[]>;
const requestedAudit = (tenant: Tenant) =>
  t.db.withTenant(tenant.tenantId, ({ db }) =>
    db
      .selectFrom('platform.audit_log')
      .selectAll()
      .where('action', '=', 'operator_access.requested')
      .execute(),
  ) as Promise<Json[]>;
/** what a refusal must leave behind: the same rows as before, in the request table and in the audit log */
const snapshot = async (tenant: Tenant) => ({
  requests: (await requestRows(tenant)).length,
  audits: (await requestedAudit(tenant)).length,
});

const caught = async (p: Promise<unknown>): Promise<Error> => {
  try {
    await p;
  } catch (e) {
    return e as Error;
  }
  throw new Error('expected the call to be refused, but it was accepted');
};

// ---------- the validator module (mirrors security/ip-allowlist.ts) ----------

describe('the location validator', () => {
  it('validateEntry returns the stored shape for a good label and refuses bad ones with field codes only, never the value', () => {
    expect(loc.validateEntry({ label: 'ae' })).toEqual({ label: 'ae' });
    expect(loc.validateEntry({ label: 'remote_apac' })).toEqual({ label: 'remote_apac' });
    for (const bad of [
      '',
      '   ',
      '1ae',
      'has space',
      'a-b',
      'x'.repeat(65),
      'zz_secret.place',
      42,
      null,
      undefined,
    ]) {
      let err: Error | undefined;
      try {
        loc.validateEntry({ label: bad });
      } catch (e) {
        err = e as Error;
      }
      expect(err, String(bad)).toBeInstanceOf(Error);
      if (typeof bad === 'string' && bad.trim()) expect(err?.message).not.toContain(bad);
    }
    expect(() => loc.validateEntry(null)).toThrow();
    expect(loc.validateEntry({ label: 'x'.repeat(64) }).label).toHaveLength(64); // the longest the table's CHECK allows
  });

  it('validateSettings: the whole list in stored shape; a duplicate is refused; MAX_ENTRIES is 20 and the 21st is refused', () => {
    expect(loc.MAX_ENTRIES).toBe(20);
    expect(loc.validateSettings({ entries: [{ label: 'ae' }, { label: 'in' }] })).toEqual({
      entries: [{ label: 'ae' }, { label: 'in' }],
    });
    expect(() => loc.validateSettings({ entries: [{ label: 'ae' }, { label: 'ae' }] })).toThrow();
    const make = (n: number) => ({ entries: Array.from({ length: n }, (_, i) => ({ label: `site_${i}` })) });
    expect(loc.validateSettings(make(20)).entries).toHaveLength(20);
    expect(() => loc.validateSettings(make(21))).toThrow();
    expect(() => loc.validateSettings({})).toThrow();
    expect(() => loc.validateSettings({ entries: 'ae' })).toThrow();
  });

  it('locationAllowedBy: an empty list allows anything (off by default); a non-empty list allows only its labels, and an absent label never', () => {
    expect(loc.locationAllowedBy([], 'anything')).toBe(true);
    expect(loc.locationAllowedBy([], undefined)).toBe(true);
    const list = [{ label: 'ae' }, { label: 'remote_apac' }];
    expect(loc.locationAllowedBy(list, 'ae')).toBe(true);
    expect(loc.locationAllowedBy(list, 'remote_apac')).toBe(true);
    // mutation: close misses are refused
    expect(loc.locationAllowedBy(list, 'in')).toBe(false);
    expect(loc.locationAllowedBy(list, 'AE')).toBe(false);
    expect(loc.locationAllowedBy(list, 'a')).toBe(false);
    expect(loc.locationAllowedBy(list, undefined)).toBe(false);
    expect(loc.locationAllowedBy(list, '')).toBe(false);
  });

  it('listOperatorAccessLocations reads only the current tenant, in a stable order', async () => {
    const A = await newTenant();
    const B = await newTenant();
    await listLabels(A, ['zz_a', 'aa_a']);
    await listLabels(B, ['bb_b']);
    const a = await t.db.withTenant(A.tenantId, ({ db }) => loc.listOperatorAccessLocations(db));
    const b = await t.db.withTenant(B.tenantId, ({ db }) => loc.listOperatorAccessLocations(db));
    expect(a.map((e) => e.label)).toEqual(['aa_a', 'zz_a']);
    expect(b.map((e) => e.label)).toEqual(['bb_b']);
  });
});

// ---------- the migration's own second net ----------

describe('the table checks the same label shape (second net)', () => {
  it('requested_location and the allow-list label refuse a bad shape (23514); a good one is accepted; existing rows keep a null', async () => {
    const A = await newTenant();
    const pg = await t.raw('postgres');
    const identityId = await newOperatorIdentity();
    const insertReq = (location: string | null) =>
      pg.query(
        `insert into iam.operator_access_request (tenant_id, requested_by, reason_code, ticket_code, requested_minutes, status, requested_location)
         values ($1, $2, 'support_ticket', 'TKT-7', 60, 'pending', $3)`,
        [A.tenantId, identityId, location],
      );
    for (const bad of ['Has Space', '1abc', 'a-b', 'x'.repeat(65), '']) {
      await expect(insertReq(bad), bad).rejects.toMatchObject({ code: '23514' });
    }
    await insertReq('remote_apac'); // mutation: a good one is accepted
    await insertReq(null); // and null (no location given) is accepted
    await expect(
      pg.query(
        `insert into platform.tenant_operator_access_location (tenant_id, label, created_at) values ($1, 'Bad Label', now())`,
        [A.tenantId],
      ),
    ).rejects.toMatchObject({ code: '23514' });
    await pg.query(
      `insert into platform.tenant_operator_access_location (tenant_id, label, created_at) values ($1, 'good_label', now())`,
      [A.tenantId],
    );
    await expect(
      pg.query(
        `insert into platform.tenant_operator_access_location (tenant_id, label, created_at) values ($1, 'good_label', now())`,
        [A.tenantId],
      ),
    ).rejects.toMatchObject({ code: '23505' }); // unique (tenant_id, label)
  });
});

// ---------- the request step ----------

describe('regression: the setting is off (empty allow-list)', () => {
  it('an empty allow-list has no effect: a request with no location, or with any valid label, is stored exactly as in M10-02', async () => {
    const A = await newTenant();
    const bare = await ask(A);
    const labelled = await ask(A, { location: 'anywhere_at_all' });
    const rows = await requestRows(A);
    const by = (id: string) => rows.find((r) => r.id === id);
    expect(by(bare.id)).toMatchObject({
      status: 'pending',
      requested_minutes: 120,
      requested_location: null,
    });
    expect(by(labelled.id)).toMatchObject({ status: 'pending', requested_location: 'anywhere_at_all' });
    expect((await requestedAudit(A)).length).toBe(2);
  });
});

describe('the setting is on: a request whose location is not listed is refused and nothing is written', () => {
  it('an unlisted label is refused with the input error, naming no value, and writes zero request rows and zero audit rows', async () => {
    const A = await newTenant();
    await listLabels(A, ['ae', 'remote_apac']);
    const before = await snapshot(A);
    const secret = 'zz_not_listed_place';
    const err = await caught(ask(A, { location: secret }));
    expect(err).toBeInstanceOf(OperatorAccessInputError);
    expect(err.message).not.toContain(secret);
    expect(await snapshot(A)).toEqual(before); // the rollback covers the request row AND the audit row
    expect(before).toEqual({ requests: 0, audits: 0 });
  });

  it('an ABSENT location is refused the same way, and writes nothing', async () => {
    const A = await newTenant();
    await listLabels(A, ['ae']);
    const before = await snapshot(A);
    const err = await caught(ask(A));
    expect(err).toBeInstanceOf(OperatorAccessInputError);
    expect(await snapshot(A)).toEqual(before);
  });

  it('a malformed label (not a code) is refused and writes nothing, whether or not the list is on', async () => {
    const A = await newTenant();
    const off = await newTenant();
    await listLabels(A, ['ae']);
    for (const [tenant, bad] of [
      [A, 'Has Space'],
      [A, 'AE'],
      [off, 'Has Space'],
      [off, '1abc'],
    ] as const) {
      const before = await snapshot(tenant);
      await expect(ask(tenant, { location: bad }), bad).rejects.toThrow();
      expect(await snapshot(tenant), bad).toEqual(before);
    }
  });

  it('a listed label succeeds normally: the row, the audit row and the GET list all carry requested_location', async () => {
    const A = await newTenant();
    await listLabels(A, ['ae', 'remote_apac']);
    const ok = await ask(A, { location: 'remote_apac' });
    const rows = await requestRows(A);
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({ id: ok.id, status: 'pending', requested_location: 'remote_apac' });
    const audits = await requestedAudit(A);
    expect(audits).toHaveLength(1);
    expect(audits[0]?.entity_id).toBe(ok.id);
    expect(audits[0]?.data).toMatchObject({ requested_location: 'remote_apac' });

    const cookie = await makeSession(t.db, A.tenantId, A.adminMembershipId as string, clock.now(), [
      'operator_access.manage',
    ]);
    const res = await fetch(`${api.base}/v1/operator-access-requests`, {
      headers: { cookie: `__Host-crm_session=${cookie}`, 'x-csrf-token': csrfOf(cookie) },
    });
    expect(res.status).toBe(200);
    const listed = (await res.json()).data as Json[];
    expect(listed.find((r) => r.id === ok.id)).toMatchObject({ requested_location: 'remote_apac' });
  });

  it('the GET list shows requested_location: null for a request made without one (the field is present, not dropped)', async () => {
    const A = await newTenant(); // list off
    const bare = await ask(A);
    const labelled = await ask(A, { location: 'ae' });
    const cookie = await makeSession(t.db, A.tenantId, A.adminMembershipId as string, clock.now(), [
      'operator_access.manage',
    ]);
    const res = await fetch(`${api.base}/v1/operator-access-requests`, {
      headers: { cookie: `__Host-crm_session=${cookie}`, 'x-csrf-token': csrfOf(cookie) },
    });
    const rows = (await res.json()).data as Json[];
    const nullRow = rows.find((r) => r.id === bare.id);
    expect(nullRow).toBeDefined();
    expect('requested_location' in (nullRow as object)).toBe(true);
    expect(nullRow.requested_location).toBeNull();
    expect(rows.find((r) => r.id === labelled.id)?.requested_location).toBe('ae');
  });

  it('removing the last entry turns the setting off again: the same request that was refused is now accepted', async () => {
    const A = await newTenant();
    await listLabels(A, ['ae']);
    await expect(ask(A, { location: 'in' })).rejects.toThrow();
    await t.db.withTenant(A.tenantId, (tx) =>
      sql`delete from platform.tenant_operator_access_location`.execute(tx.db),
    );
    const ok = await ask(A, { location: 'in' });
    expect((await requestRows(A)).map((r) => r.id)).toEqual([ok.id]);
  });
});

describe('the order of the refusals', () => {
  it('an unlisted issuer AND an unlisted location together give the issuer refusal (the issuer check stays first)', async () => {
    const A = await newTenant();
    await listLabels(A, ['ae']);
    const staff = await addStaffMember(t.db, testKeys(), {
      tenantId: A.tenantId,
      email: 'nurse@example.com',
    });
    const before = await snapshot(A);
    // reference messages: issuer wrong with a LISTED location, and issuer right with an UNLISTED location
    const issuerOnly = await caught(ask(A, { identityId: staff.identityId, location: 'ae' }));
    const locationOnly = await caught(ask(A, { location: 'in' }));
    const both = await caught(ask(A, { identityId: staff.identityId, location: 'in' }));
    expect(issuerOnly).toBeInstanceOf(OperatorAccessInputError);
    expect(locationOnly).toBeInstanceOf(OperatorAccessInputError);
    expect(issuerOnly.message).not.toBe(locationOnly.message); // the two refusals are distinguishable, so the next line means something
    expect(both.message).toBe(issuerOnly.message);
    expect(await snapshot(A)).toEqual(before);
  });
});

describe('isolation: the setting belongs to the target tenant', () => {
  it("tenant A's non-empty list has no effect on a request into tenant B, and B's own list is the one read (both tenants non-empty or controlled)", async () => {
    const A = await newTenant('AE');
    const B = await newTenant('IN');
    await listLabels(A, ['ae']);
    // B has no list: its request needs no location, and a label A would refuse is fine
    const bFree = await ask(B);
    const bOther = await ask(B, { location: 'somewhere_else' });
    expect((await requestRows(B)).map((r) => r.id).sort()).toEqual([bFree.id, bOther.id].sort());
    // control: the same unlabelled request into A IS refused, so A's list is really on
    await expect(ask(A)).rejects.toThrow();
    expect(await requestRows(A)).toHaveLength(0);
    // B turns its own list on: A's label does not count for B, B's does
    await listLabels(B, ['in']);
    await expect(ask(B, { location: 'ae' })).rejects.toThrow();
    const bListed = await ask(B, { location: 'in' });
    expect((await requestRows(B)).map((r) => r.id)).toContain(bListed.id);
    // and A still accepts its own label, refuses B's
    await ask(A, { location: 'ae' });
    await expect(ask(A, { location: 'in' })).rejects.toThrow();
  });
});

describe('the ops command', () => {
  it('there is still no HTTP route for the request step and no new Problem code is needed (the list route exists, POST on it is not found)', async () => {
    const A = await newTenant();
    const cookie = await makeSession(t.db, A.tenantId, A.adminMembershipId as string, clock.now(), [
      'operator_access.manage',
    ]);
    const res = await fetch(`${api.base}/v1/operator-access-requests`, {
      method: 'POST',
      headers: {
        cookie: `__Host-crm_session=${cookie}`,
        'x-csrf-token': csrfOf(cookie),
        'idempotency-key': crypto.randomUUID(),
        'content-type': 'application/json',
      },
      body: JSON.stringify({ reason_code: 'support_ticket', ticket_code: 'TKT-1', requested_location: 'ae' }),
    });
    expect([404, 405]).toContain(res.status);
  });
});
