// Referrer names in GET /v1/reports/referrals (M7-CLOSE owner item 7). A name is given only to a viewer the Contact
// module lets read that referrer's Contact (Location scope, treating, the retention hold; active Contacts only); everyone
// else gets no `referrer_name` field at all, never null. Another tenant's referrer is never named, and the validator
// never lets one viewer's names stand for another's, or an old name stand after a rename. Real PostgreSQL over HTTP.
// Synthetic data only.
import { randomBytes } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { Ajv2020 } from 'ajv/dist/2020.js';
import addFormatsModule from 'ajv-formats';
import yaml from 'js-yaml';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
  type ContactCtx,
  createContact,
  eraseContact,
  registerContactKinds,
  registerContactPermissions,
  updateContact,
} from '../src/modules/contact/index.ts';
import {
  createInquiry,
  createReferrer,
  type InquiryCtx,
  readableReferrerNames,
  registerInquiryPermissions,
  setReferrer,
} from '../src/modules/inquiry/index.ts';
import { TestClock } from '../src/platform/clock/index.ts';
import { sql, type TenantTx } from '../src/platform/db/index.ts';
import { EventBus } from '../src/platform/events/index.ts';
import { feedSequencerKind } from '../src/platform/feed/index.ts';
import { idempotencyExpireKind } from '../src/platform/http/idempotency.ts';
import { addStaffMember, type IdentityKeys } from '../src/platform/identity/index.ts';
import { uuidv7 } from '../src/platform/ids.ts';
import { Grants, platformPermissions } from '../src/platform/policy/index.ts';
import { REFERRAL_COUNTS, referralCountsImpl } from '../src/platform/reporting/index.ts';
import { fingerprintKeys } from '../src/platform/retention/index.ts';
import { WorkRegistry } from '../src/platform/work/index.ts';
import { type ApiHarness, grantPermissions, makeSession, startApi, withSession } from './support/api.ts';
import { createTestDb, makeTenant, type TestDb } from './support/db.ts';
import { testKeys } from './support/identity.ts';

// biome-ignore lint/suspicious/noExplicitAny: test responses are read as loose JSON
type Json = any;

let t: TestDb;
let api: ApiHarness;
let A: Awaited<ReturnType<typeof makeTenant>>;
let B: Awaited<ReturnType<typeof makeTenant>>;
let keys: IdentityKeys;
let loc1: string;
let loc2: string;
let rA: string; // A's referrer, a Contact at loc1
let rAContact: string;
let rGone: string; // A's referrer whose Contact is erased
let rB: string; // B's referrer
const clock = new TestClock('2026-11-20T09:00:00Z');
const registry = new WorkRegistry();
const bus = new EventBus(registry, clock);
const JUNE = '2026-06-01';
// the Contact and Inquiry permissions must be in the catalogue, or a grant of them grants nothing
const permissions = registerInquiryPermissions(registerContactPermissions(platformPermissions()));
const NAME_A = 'Amira Referrer Synthetic';
const NAME_GONE = 'Gone Referrer Synthetic';
const NAME_B = 'Bharat Referrer Synthetic';
const ALL = new Grants(
  ['contacts.view', 'retention_hold.view', 'retention.manage'].map((permission) => ({
    permission,
    scope: { type: 'tenant' as const },
  })),
);

const spec = yaml.load(readFileSync('api/openapi.yaml', 'utf8')) as {
  components: { schemas: Record<string, Record<string, unknown>> };
};
const addFormats = addFormatsModule as unknown as typeof addFormatsModule.default;
const ajv = addFormats(new Ajv2020({ strict: false }));
const validate = (value: unknown) => {
  const v = ajv.compile({
    ...(spec.components.schemas.ReferralReport as object),
    components: spec.components,
  });
  if (!v(value)) throw new Error(`ReferralReport: ${JSON.stringify(v.errors)}`);
};

const people: Record<string, string> = {};
let seq = 0;
async function member(
  tenantId: string,
  label: string,
  tenantWide: string[],
  atLocation?: { id: string; perms: string[] },
) {
  const m = await addStaffMember(t.db, keys, { tenantId, email: `${label}-${++seq}@example.invalid` });
  if (atLocation)
    await grantPermissions(
      t.db,
      tenantId,
      { kind: 'membership', id: m.membershipId },
      atLocation.perms,
      atLocation.id,
    );
  people[label] = await makeSession(t.db, tenantId, m.membershipId, api.clock.now(), tenantWide);
}

const ctx = (tx: TenantTx, at: Date = clock.now()): InquiryCtx =>
  ({
    tx,
    clock: new TestClock(at),
    registry,
    bus,
    actor: { actorType: 'membership', actorId: uuidv7(), correlationId: uuidv7() },
    origin: 'user',
  }) as ContactCtx as InquiryCtx;

const MAY = new Date('2026-05-01T08:00:00Z');
async function referrer(tenantId: string, locationId: string, name: string) {
  return t.db.withTenant(tenantId, async (tx) => {
    const p = await createContact(ctx(tx, MAY) as ContactCtx, { name, locationId });
    return { contactId: p.id, id: (await createReferrer(ctx(tx, MAY), { contactId: p.id })).id };
  });
}

async function inquiryIn(tenantId: string, locationId: string, referrerId: string): Promise<void> {
  const at = new Date('2026-06-05T08:00:00Z');
  await t.db.withTenant(tenantId, async (tx) => {
    const p = await createContact(ctx(tx, at) as ContactCtx, { name: `Lead Person ${++seq}`, locationId });
    const i = await createInquiry(ctx(tx, at), { contactId: p.id, locationId, patientKind: 'new' });
    await setReferrer(ctx(tx, at), i.id, { referrerId });
  });
}

async function recomputeAll(tenantId: string): Promise<void> {
  await t.db.withTenant(tenantId, async (tx) => {
    for (const key of await referralCountsImpl.allKeys(tx)) {
      const values = await referralCountsImpl.compute(tx, key);
      await sql`insert into platform.rollup (kind, definition_version, period, location_id, dimension, "values", data_as_of)
        values (${REFERRAL_COUNTS.name}, ${REFERRAL_COUNTS.definitionVersion}, ${key.period}::date, ${key.locationId},
                ${key.dimension}, ${JSON.stringify(values)}::jsonb, ${new Date('2026-11-19T06:00:00Z')})
        on conflict (tenant_id, kind, definition_version, period, location_id, dimension)
        do update set "values" = excluded."values", data_as_of = excluded.data_as_of`.execute(tx.db);
    }
  });
}

beforeAll(async () => {
  t = await createTestDb();
  keys = testKeys();
  registry.register(idempotencyExpireKind(clock, () => registry));
  registry.register(feedSequencerKind(clock, () => registry));
  registerContactKinds(registry, t.db);
  // wired as src/app/compose.ts wires it: the Contact module's own check decides
  api = await startApi(t.db, clock, {
    registry,
    permissions,
    reports: {
      referrerNames: async (p, ids) =>
        readableReferrerNames(p.tx, clock, await p.access.grants(), p.principal, ids),
    },
  });
  A = await makeTenant(t.db, 'Referrer Names A', 'AE');
  B = await makeTenant(t.db, 'Referrer Names B', 'IN');
  loc1 = A.locationIds[0] as string;
  await t.db.withTenant(A.tenantId, async ({ db }) => {
    loc2 = (
      await db
        .insertInto('platform.location')
        .values({ name: 'Second', country_code: 'AE', time_zone: 'Asia/Dubai', phone_country: 'AE' })
        .returning('id')
        .executeTakeFirstOrThrow()
    ).id;
  });
  const a = await referrer(A.tenantId, loc1, NAME_A);
  rA = a.id;
  rAContact = a.contactId;
  const gone = await referrer(A.tenantId, loc1, NAME_GONE);
  rGone = gone.id;
  rB = (await referrer(B.tenantId, B.locationIds[0] as string, NAME_B)).id;
  await inquiryIn(A.tenantId, loc1, rA);
  await inquiryIn(A.tenantId, loc2, rA);
  await inquiryIn(A.tenantId, loc1, rGone);
  await inquiryIn(B.tenantId, B.locationIds[0] as string, rB);
  // the second referrer's Contact is erased after its credit was given: the credit stays, the name goes
  await t.db.withTenant(A.tenantId, (tx) =>
    eraseContact(ctx(tx) as ContactCtx, gone.contactId, {
      keys: fingerprintKeys(randomBytes(32)),
      grants: ALL,
    }),
  );
  await recomputeAll(A.tenantId);
  await recomputeAll(B.tenantId);

  await member(A.tenantId, 'reader', ['referral_report.view', 'contacts.view']);
  await member(A.tenantId, 'blind', ['referral_report.view']);
  // reads the whole report, but Contacts only at loc2: the referrer's Contact is at loc1
  await member(A.tenantId, 'loc2-contacts', ['referral_report.view'], { id: loc2, perms: ['contacts.view'] });
  await member(B.tenantId, 'reader-b', ['referral_report.view', 'contacts.view']);
});
afterAll(async () => {
  await api?.stop();
  await t?.dispose();
});

const get = (who: string, headers: Record<string, string> = {}) =>
  fetch(`${api.base}/v1/reports/referrals?month=${JUNE}`, { ...withSession(people[who] as string, headers) });
const report = async (who: string): Promise<{ body: Json; text: string; etag: string }> => {
  const res = await get(who);
  const text = await res.text();
  expect(res.status, text).toBe(200);
  const body = JSON.parse(text);
  validate(body);
  return { body, text, etag: res.headers.get('etag') as string };
};
const row = (body: Json, id: string) => body.data.find((r: Json) => r.referrer_id === id);

describe('referrer names in the referral report', () => {
  it('a viewer who may read the Contact sees the name; an erased Contact has none', async () => {
    const { body } = await report('reader');
    expect(row(body, rA)).toMatchObject({ referrer_id: rA, referrer_name: NAME_A, enquiries: { new: 2 } });
    // the erased referrer keeps its count, without a name
    expect(row(body, rGone)).toMatchObject({ referrer_id: rGone, enquiries: { new: 1 } });
    expect(row(body, rGone)).not.toHaveProperty('referrer_name');
  });

  it('a viewer who may not read the Contact gets no referrer_name field and no name text, with the same numbers', async () => {
    const named = (await report('reader')).body;
    for (const who of ['blind', 'loc2-contacts']) {
      const { body, text } = await report(who);
      for (const r of body.data) expect(r).not.toHaveProperty('referrer_name');
      expect(text).not.toContain(NAME_A);
      expect(text).not.toContain(NAME_GONE);
      expect(body.data).toEqual(named.data.map(({ referrer_name: _, ...r }: Json) => r));
    }
  });

  it("another tenant's referrer is never named, in the report or by its id", async () => {
    const a = await report('reader');
    expect(a.text).not.toContain(NAME_B);
    expect(a.text).not.toContain(rB);
    const b = await report('reader-b');
    expect(row(b.body, rB)).toMatchObject({ referrer_name: NAME_B });
    expect(b.text).not.toContain(NAME_A);
    // asked directly with A's referrer id, from B's tenant and with every Contact right: nothing
    const names = await t.db.withTenant(B.tenantId, (tx) =>
      readableReferrerNames(tx, clock, ALL, { kind: 'membership', id: uuidv7() }, [rA, rB]),
    );
    expect([...names]).toEqual([[rB, NAME_B]]);
  });

  it("the ETag never serves one viewer's names to another, nor an old name after a rename", async () => {
    const reader = await report('reader');
    const blind = await report('blind');
    expect(blind.etag).not.toBe(reader.etag);
    // the reader's validator from a viewer who may not read the Contact: a full answer, without the name
    const cross = await get('blind', { 'if-none-match': reader.etag });
    expect(cross.status).toBe(200);
    expect(await cross.text()).not.toContain(NAME_A);
    // unchanged: 304 for the same viewer
    expect((await get('reader', { 'if-none-match': reader.etag })).status).toBe(304);
    // a rename moves the validator, so the old name is not kept as current
    await t.db.withTenant(A.tenantId, (tx) =>
      updateContact(ctx(tx) as ContactCtx, rAContact, { name: `${NAME_A} Renamed` }),
    );
    const again = await get('reader', { 'if-none-match': reader.etag });
    expect(again.status).toBe(200);
    expect(row(await again.json(), rA).referrer_name).toBe(`${NAME_A} Renamed`);
  });
});
