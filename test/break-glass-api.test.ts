// Break-glass access (M2-09; PADR-007, 033, 040): time-limited, reasoned, audited access to ONE Contact the caller does not
// treat. Over HTTP on real PostgreSQL. A grant needs a reason code and a note, opens exactly that Contact's record
// (never a list, a search or another Contact), ends at expires_at (compared at access time, TestClock) or when revoked,
// and every read through it is audited and alerts (at most once per grant per 10 minutes). The note is staff free text:
// it is scanned for in the answers, the idempotency store, the audit rows, the change feed and the log lines.
// Synthetic data only. Sessions last an hour idle, so a test that moves the clock makes a fresh session afterwards.
import { randomBytes } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { Ajv2020 } from 'ajv/dist/2020.js';
import addFormatsModule from 'ajv-formats';
import yaml from 'js-yaml';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { getContact } from '../src/modules/contact/commands.ts';
import {
  type ContactCtx,
  confirmMerge,
  contactErasureKind,
  createContact,
  eraseContact,
  placeContactHold,
  proposeMerge,
  registerBreakGlassRoutes,
  registerContactPermissions,
  registerContactRoutes,
} from '../src/modules/contact/index.ts';
import { contactReadable } from '../src/modules/contact/reach.ts';
import { createBooking } from '../src/platform/booking/index.ts';
import { TestClock } from '../src/platform/clock/index.ts';
import type { TenantTx } from '../src/platform/db/index.ts';
import { feedSequencerKind } from '../src/platform/feed/index.ts';
import { idempotencyExpireKind } from '../src/platform/http/idempotency.ts';
import { PROBLEMS } from '../src/platform/http/problems.ts';
import { addStaffMember, type IdentityKeys } from '../src/platform/identity/index.ts';
import { uuidv7 } from '../src/platform/ids.ts';
import { createLogger, MetricsRegistry } from '../src/platform/log/index.ts';
import {
  BREAK_GLASS_ALERT_INTERVAL_MS,
  breakGlassAlert,
  createAccess,
  Grants,
  platformPermissions,
  scrubBreakGlassGrantsOfContacts,
} from '../src/platform/policy/index.ts';
import { deleteServiceRelationshipsOfContacts } from '../src/platform/relationship/index.ts';
import { fingerprintKeys } from '../src/platform/retention/index.ts';
import { findCandidates, viewerFor, writeSearchRow } from '../src/platform/search/index.ts';
import { WorkRegistry } from '../src/platform/work/index.ts';
import {
  type ApiHarness,
  capture,
  grantPermissions,
  grantTreatingPermissions,
  makeServiceClient,
  makeSession,
  stable,
  startApi,
  withSession,
} from './support/api.ts';
import { createTestDb, makeTenant, type TestDb } from './support/db.ts';
import { testEvents } from './support/events.ts';
import { testKeys } from './support/identity.ts';

declare global {
  interface Response {
    // biome-ignore lint/suspicious/noExplicitAny: test responses are read as loose JSON
    json(): Promise<any>;
  }
}
type Tenant = Awaited<ReturnType<typeof makeTenant>>;
// biome-ignore lint/suspicious/noExplicitAny: loose JSON
type Json = any;

const clock = new TestClock('2026-11-13T08:00:00Z');
const registry = new WorkRegistry();
const permissions = registerContactPermissions(platformPermissions());
const idKeys: IdentityKeys = testKeys();
const fpKeys = fingerprintKeys(randomBytes(32));
const MIN = 60_000;
const staffId = uuidv7();
const NOTE = 'zebra-marker-note: patient collapsed in the corridor';
const NOTE_WORD = 'zebra-marker-note';
const NAME_MARK = 'Quillon';
const ERASER = new Grants(
  ['locations.view', 'contacts.view', 'retention_hold.view', 'retention.manage'].map((permission) => ({
    permission,
    scope: { type: 'tenant' as const },
  })),
);

const spec = yaml.load(readFileSync('api/openapi.yaml', 'utf8')) as {
  components: { schemas: Record<string, Record<string, unknown>> };
};
const addFormats = addFormatsModule as unknown as typeof addFormatsModule.default;
const ajv = addFormats(new Ajv2020({ strict: false }));
const validate = (name: string, value: unknown) => {
  const v = ajv.compile({ ...(spec.components.schemas[name] as object), components: spec.components });
  if (!v(value)) throw new Error(`${name}: ${JSON.stringify(v.errors)} for ${JSON.stringify(value)}`);
};

let t: TestDb;
let api: ApiHarness;
let A: Tenant;
let B: Tenant;
let locA1: string;
let svcA: string;
let seq = 0;
/** what src/app/compose.ts runs at the end of an erasure for the two tables of this task */
const eraseHook = async (c: ContactCtx, e: { erasedIds: string[] }) => ({
  service_relationships: await deleteServiceRelationshipsOfContacts(c.tx, e.erasedIds),
  break_glass_grants: await scrubBreakGlassGrantsOfContacts(c.tx, e.erasedIds, c.clock),
});
const lines: string[] = [];
const ids: Record<string, string> = {};
interface Person {
  membershipId: string;
  cookie: string;
}
const people: Record<string, Person> = {};

const ctx = (tx: TenantTx): ContactCtx => ({
  tx,
  clock,
  registry,
  actor: { actorType: 'membership', actorId: staffId, correlationId: uuidv7() },
  origin: 'user',
});
const inTenant = <R>(tenant: Tenant, fn: (tx: TenantTx) => Promise<R>) =>
  t.db.withTenant(tenant.tenantId, fn);
const patient = (tenant: Tenant, name: string, locationId: string) =>
  inTenant(tenant, (tx) => createContact(ctx(tx), { name, locationId })).then((c) => c.id);

async function staff(
  tenant: Tenant,
  label: string,
  how: { tenantWide?: string[]; treating?: string[] },
): Promise<Person> {
  const m = await addStaffMember(t.db, idKeys, {
    tenantId: tenant.tenantId,
    email: `${label}-${++seq}@example.invalid`,
  });
  const cookie = await makeSession(
    t.db,
    tenant.tenantId,
    m.membershipId,
    api.clock.now(),
    how.tenantWide ?? [],
  );
  if (how.treating)
    await grantTreatingPermissions(
      t.db,
      tenant.tenantId,
      { kind: 'membership', id: m.membershipId },
      how.treating,
    );
  return { membershipId: m.membershipId, cookie };
}
const fresh = (tenant: Tenant, who: string) =>
  makeSession(t.db, tenant.tenantId, people[who]?.membershipId as string, api.clock.now(), []);

const call = (
  method: string,
  cookie: string,
  path: string,
  body?: unknown,
  extra: Record<string, string> = {},
) =>
  fetch(`${api.base}${path}`, {
    method,
    ...withSession(cookie, {
      ...(body === undefined ? {} : { 'content-type': 'application/json' }),
      'idempotency-key': uuidv7(),
      ...extra,
    }),
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    redirect: 'manual',
  });
const open = (cookie: string, body: Json, extra: Record<string, string> = {}) =>
  call('POST', cookie, '/v1/break-glass', body, extra);
const goodBody = (contactId: string, extra: Json = {}) => ({
  contact_id: contactId,
  reason_code: 'emergency',
  note: NOTE,
  ...extra,
});
const detail = (cookie: string, id: string) => call('GET', cookie, `/v1/contacts/${id}`);
const problem = async (res: Response, code: keyof typeof PROBLEMS) => {
  const body = await res.json();
  expect({ status: res.status, code: body.code }).toEqual({ status: PROBLEMS[code].status, code });
  return body as { errors?: { field: string; code: string }[] };
};
const grantRows = () =>
  inTenant(A, ({ db }) =>
    db
      .selectFrom('iam.break_glass_grant')
      .select(['id', 'membership_id', 'contact_id', 'reason_code', 'note', 'expires_at', 'revoked_at'])
      .orderBy('id')
      .execute(),
  );
const auditRows = (action: string) =>
  inTenant(A, ({ db }) =>
    db
      .selectFrom('platform.audit_log')
      .select(['actor_id', 'entity_type', 'entity_id', 'data'])
      .where('action', '=', action)
      .orderBy('id')
      .execute(),
  );
const events = (code: string) => lines.map((l) => JSON.parse(l) as Json).filter((l) => l.event === code);

beforeAll(async () => {
  t = await createTestDb();
  registry.register(idempotencyExpireKind(clock, () => registry));
  registry.register(feedSequencerKind(clock, () => registry));
  registry.register(contactErasureKind(t.db));
  const logger = createLogger({
    clock,
    destination: {
      write: (l: string) => {
        lines.push(l);
        return true;
      },
    } as never,
  });
  const alert = breakGlassAlert(logger, new MetricsRegistry());
  api = await startApi(t.db, clock, {
    registry,
    permissions,
    configure: (server) => {
      registerContactRoutes(server.app, server.pipeline, {
        clock,
        registry,
        permissions,
        breakGlassAlert: alert,
      });
      registerBreakGlassRoutes(server.app, server.pipeline, { clock, alert });
    },
  });
  A = await makeTenant(t.db, 'Glass A', 'AE');
  B = await makeTenant(t.db, 'Glass B', 'IN');
  locA1 = A.locationIds[0] as string;
  svcA = await inTenant(A, async ({ db }) => {
    const s = await db
      .insertInto('platform.booking_service')
      .values({ name: 'Consult', duration_minutes: 30 })
      .returning('id')
      .executeTakeFirstOrThrow();
    return s.id;
  });

  people.doc = await staff(A, 'doc', { tenantWide: ['break_glass.use'], treating: ['contacts.view'] });
  people.docNoPerm = await staff(A, 'docnoperm', { treating: ['contacts.view'] });
  people.noContacts = await staff(A, 'nocontacts', { tenantWide: ['break_glass.use'] });
  people.reception = await staff(A, 'reception', { tenantWide: ['contacts.view', 'break_glass.use'] });
  people.other = await staff(A, 'other', { tenantWide: ['break_glass.use'], treating: ['contacts.view'] });
  people.rolesAdmin = await staff(A, 'rolesadmin', { tenantWide: ['roles.manage'] });
  people.plain = await staff(A, 'plain', { tenantWide: ['locations.view'] });
  people.holdDoc = await staff(A, 'holddoc', {
    tenantWide: ['break_glass.use'],
    treating: ['contacts.view', 'retention_hold.view'],
  });
  people.permLoss = await staff(A, 'permloss', {
    tenantWide: ['break_glass.use'],
    treating: ['contacts.view'],
  });
  people.docB = await staff(B, 'docb', { tenantWide: ['break_glass.use'], treating: ['contacts.view'] });

  const linked = (tenant: Tenant, name: string, membershipId: string) =>
    inTenant(
      tenant,
      async ({ db }) =>
        (
          await db
            .insertInto('platform.bookable_resource')
            .values({ name, membership_id: membershipId })
            .returning('id')
            .executeTakeFirstOrThrow()
        ).id,
    );
  const rDoc = await linked(A, 'Dr Glass', people.doc?.membershipId as string);
  await linked(A, 'Dr Other', people.other?.membershipId as string);
  await linked(B, 'Dr Bee', people.docB?.membershipId as string);

  ids.treated = await patient(A, `${NAME_MARK} Treated`, locA1);
  ids.target = await patient(A, `${NAME_MARK} Target`, locA1);
  ids.target2 = await patient(A, `${NAME_MARK} Target Two`, locA1);
  ids.target3 = await patient(A, `${NAME_MARK} Target Three`, locA1);
  ids.target4 = await patient(A, `${NAME_MARK} Target Four`, locA1);
  ids.target5 = await patient(A, `${NAME_MARK} Target Five`, locA1);
  ids.loser = await patient(A, `${NAME_MARK} Loser`, locA1);
  ids.survivor = await patient(A, `${NAME_MARK} Survivor`, locA1);
  ids.erased = await patient(A, `${NAME_MARK} Erased`, locA1);
  ids.held = await patient(A, `${NAME_MARK} Held`, locA1);
  ids.heldLater = await patient(A, `${NAME_MARK} Held Later`, locA1);
  ids.loser2 = await patient(A, `${NAME_MARK} Loser Two`, locA1);
  ids.surv2 = await patient(A, `${NAME_MARK} Survivor Two`, locA1);
  ids.loser3 = await patient(A, `${NAME_MARK} Loser Three`, locA1);
  ids.permTarget = await patient(A, `${NAME_MARK} Perm Target`, locA1);
  ids.scrub = await patient(A, `${NAME_MARK} Scrub`, locA1);
  ids.bee = await patient(B, 'Bee Patient', B.locationIds[0] as string);
  await inTenant(A, (tx) =>
    createBooking(
      tx,
      {
        clock,
        access: createAccess({
          tx,
          catalogue: platformPermissions(),
          actor: { kind: 'membership', id: staffId },
          clock,
        }),
        events: testEvents(),
      },
      {
        locationId: locA1,
        serviceId: svcA,
        startsAt: new Date('2026-12-01T09:00:00Z'),
        resourceIds: [rDoc],
        contactIds: [ids.treated as string],
      },
    ),
  );
  const prop = await inTenant(A, (tx) =>
    proposeMerge(ctx(tx), { loserId: ids.loser as string, survivorId: ids.survivor as string }),
  );
  await inTenant(A, (tx) =>
    confirmMerge({ ...ctx(tx), actor: { ...ctx(tx).actor, actorId: uuidv7() } }, prop.id, {}),
  );
  await inTenant(A, (tx) =>
    placeContactHold(ctx(tx), ids.held as string, { reason: 'dispute', reviewOn: '2027-01-01' }),
  );
  const hook = eraseHook;
  await inTenant(A, (tx) =>
    eraseContact(ctx(tx), ids.erased as string, { keys: fpKeys, grants: ERASER, hooks: [hook] }),
  );
});
afterAll(async () => {
  await api?.stop();
  await t?.dispose();
});

describe('opening a grant needs a reason and the right', () => {
  it('without a reason code or a note it is 400 and nothing is stored; so is a note of spaces, or a bad time', async () => {
    const doc = people.doc?.cookie as string;
    const before = (await grantRows()).length;
    for (const body of [
      { contact_id: ids.target },
      { contact_id: ids.target, reason_code: 'emergency' },
      { contact_id: ids.target, note: NOTE },
      { contact_id: ids.target, reason_code: 'whim', note: NOTE },
      { contact_id: ids.target, reason_code: 'emergency', note: '' },
      { contact_id: ids.target, reason_code: 'emergency', note: '   ' },
      { contact_id: ids.target, reason_code: 'emergency', note: 'x'.repeat(301) },
      goodBody(ids.target as string, { minutes: 0 }),
      goodBody(ids.target as string, { minutes: 241 }),
      goodBody(ids.target as string, { surprise: true }),
    ])
      await problem(await open(doc, body), 'bad_request');
    expect((await grantRows()).length).toBe(before);
    expect(events('break_glass.granted')).toHaveLength(0);
  });

  it('needs break_glass.use (403, the same whatever the body) and some contacts.view', async () => {
    const noPerm = people.docNoPerm?.cookie as string;
    await problem(await open(noPerm, goodBody(ids.target as string)), 'forbidden');
    await problem(await open(noPerm, { junk: 1 }), 'forbidden');
    await problem(await open(people.plain?.cookie as string, goodBody(ids.target as string)), 'forbidden');
    // holds break_glass.use but may not see Contacts at all
    await problem(
      await open(people.noContacts?.cookie as string, goodBody(ids.target as string)),
      'forbidden',
    );
    expect((await grantRows()).length).toBe(0);
  });

  it('a Contact of another tenant, an unknown, a malformed, a merged-away and an erased id are ONE 404', async () => {
    const doc = people.doc?.cookie as string;
    const probe = (contact_id: string) =>
      capture(`${api.base}/v1/break-glass`, {
        method: 'POST',
        ...withSession(doc, { 'content-type': 'application/json', 'idempotency-key': uuidv7() }),
        body: JSON.stringify(goodBody(contact_id)),
      });
    const unknown = await probe(uuidv7());
    expect(unknown.status).toBe(404);
    for (const id of [ids.bee, 'not-a-uuid', ids.loser, ids.erased] as string[]) {
      const c = await probe(id);
      expect(c.status, id).toBe(404);
      expect(stable(c), id).toEqual(stable(unknown));
    }
    expect((await grantRows()).length).toBe(0);
  });

  it('a Contact the caller can already see changes nothing: 200 created false, no grant, no alert', async () => {
    const treated = await open(people.doc?.cookie as string, goodBody(ids.treated as string));
    expect(treated.status).toBe(200);
    const body = await treated.json();
    validate('BreakGlassResult', body);
    expect(body).toEqual({ created: false, grant: null });
    const byScope = await open(people.reception?.cookie as string, goodBody(ids.target as string));
    expect(byScope.status).toBe(200);
    expect((await byScope.json()).created).toBe(false);
    expect(await grantRows()).toHaveLength(0);
    expect(events('break_glass.granted')).toHaveLength(0);
  });
});

describe('a grant opens exactly one Contact, is audited, alerts and hides the note', () => {
  let grantId: string;
  let key: string;
  let cookie: string;

  it('opens the Contact: 201 with the grant, one audit row of ids and codes, one alert', async () => {
    cookie = people.doc?.cookie as string;
    // before: not treated, so the same 404 as an unknown id
    const unknown = await capture(`${api.base}/v1/contacts/${uuidv7()}`, withSession(cookie));
    const before = await capture(`${api.base}/v1/contacts/${ids.target}`, withSession(cookie));
    expect(before.status).toBe(404);
    expect(stable(before)).toEqual(stable(unknown));

    key = uuidv7();
    const res = await open(cookie, goodBody(ids.target as string, { minutes: 30 }), {
      'idempotency-key': key,
    });
    expect(res.status).toBe(201);
    const body = await res.json();
    validate('BreakGlassResult', body);
    expect(body.created).toBe(true);
    expect(body.grant).toMatchObject({ contact_id: ids.target, reason_code: 'emergency' });
    expect(JSON.stringify(body)).not.toContain(NOTE_WORD);
    grantId = body.grant.id;
    expect(new Date(body.grant.expires_at).getTime()).toBe(clock.now().getTime() + 30 * MIN);

    const granted = await auditRows('break_glass.granted');
    expect(granted).toHaveLength(1);
    expect(granted[0]).toMatchObject({
      actor_id: people.doc?.membershipId,
      entity_type: 'contact',
      entity_id: ids.target,
    });
    expect(granted[0]?.data).toEqual({
      grant_id: grantId,
      reason_code: 'emergency',
      expires_at: body.grant.expires_at,
    });
    expect(events('break_glass.granted')).toHaveLength(1);
    // the line carries the REQUEST's tenant and a correlation id, so an operator can find the grant and its audit rows
    expect(events('break_glass.granted')[0]).toMatchObject({ tenant_id: A.tenantId });
    expect(events('break_glass.granted')[0].correlation_id).toMatch(/^[0-9a-f-]{36}$/);
    expect(events('break_glass.granted')[0]).toMatchObject({
      ref_type: 'break_glass_grant',
      ref_id: grantId,
      reason_code: 'emergency',
    });
    // the note is in the grant row and nowhere else
    expect((await grantRows())[0]?.note).toBe(NOTE);
  });

  it('the same Idempotency-Key replays the answer: no second grant, no second alert, still no note', async () => {
    const res = await open(cookie, goodBody(ids.target as string, { minutes: 30 }), {
      'idempotency-key': key,
    });
    expect(res.status).toBe(201);
    expect(res.headers.get('idempotent-replayed')).toBe('true');
    expect((await res.json()).grant.id).toBe(grantId);
    expect(await grantRows()).toHaveLength(1);
    expect(events('break_glass.granted')).toHaveLength(1);
  });

  it('asking again while a grant is open answers 200 with that grant (no second grant)', async () => {
    const res = await open(cookie, goodBody(ids.target as string));
    expect(res.status).toBe(200);
    const body = await res.json();
    expect(body.created).toBe(false);
    expect(body.grant.id).toBe(grantId);
    expect(await grantRows()).toHaveLength(1);
  });

  it('gives that Contact and nothing else: not another Contact, not the list, not search, not a change', async () => {
    const ok = await detail(cookie, ids.target as string);
    expect(ok.status).toBe(200);
    validate('Contact', await ok.json());
    const unknown = await capture(`${api.base}/v1/contacts/${uuidv7()}`, withSession(cookie));
    for (const other of [ids.target2, ids.target3, ids.loser, ids.bee] as string[]) {
      const c = await capture(`${api.base}/v1/contacts/${other}`, withSession(cookie));
      expect(c.status, other).toBe(404);
      expect(stable(c), other).toEqual(stable(unknown));
    }
    const list = await (await call('GET', cookie, '/v1/contacts?limit=200')).json();
    expect(list.data.map((c: Json) => c.id)).toEqual([ids.treated]);
    // search: the platform layer never offers it
    await inTenant(A, (tx) =>
      writeSearchRow(tx, clock, {
        entityType: 'contact',
        recordId: ids.target as string,
        tier: 'normal',
        nameKeys: [`${NAME_MARK} Target`],
        locationIds: [locA1],
      }),
    );
    const found = await inTenant(A, async (tx) => {
      const grants = await createAccess({
        tx,
        catalogue: permissions,
        actor: { kind: 'membership', id: people.doc?.membershipId as string },
        clock,
      }).grants();
      return findCandidates(
        tx,
        viewerFor(grants, 'contacts.view', undefined, {
          membershipId: people.doc?.membershipId as string,
          now: clock.now(),
        }),
        { name: NAME_MARK },
      );
    });
    // search: the doctor finds the Contact they TREAT (indexed when it was created), and never the granted one
    expect(found.map((r) => r.recordId)).toEqual([ids.treated as string]);
    expect(found.map((r) => r.recordId)).not.toContain(ids.target as string);
    // a grant is for reading: a change is refused
    const patch = await call(
      'PATCH',
      cookie,
      `/v1/contacts/${ids.target}`,
      { name: 'Changed' },
      { 'if-match': '"1"' },
    );
    const unknownPatch = await capture(`${api.base}/v1/contacts/${uuidv7()}`, {
      method: 'PATCH',
      ...withSession(cookie, {
        'content-type': 'application/json',
        'idempotency-key': uuidv7(),
        'if-match': '"1"',
      }),
      body: JSON.stringify({ name: 'Changed' }),
    });
    expect(patch.status).toBe(404);
    expect(unknownPatch.status).toBe(404);
    // another person with the same permission has no grant for it
    const otherOnTarget = await capture(
      `${api.base}/v1/contacts/${ids.target}`,
      withSession(people.other?.cookie as string),
    );
    expect(otherOnTarget.status).toBe(404);
  });

  it('every read through the grant is audited; the alert goes out at most once per 10 minutes', async () => {
    const before = (await auditRows('contact.break_glass_read')).length;
    const alertsBefore = events('break_glass.used').length;
    for (let i = 0; i < 3; i++) expect((await detail(cookie, ids.target as string)).status).toBe(200);
    const reads = await auditRows('contact.break_glass_read');
    expect(reads.length - before).toBe(3);
    for (const r of reads.slice(before))
      expect(r).toMatchObject({
        actor_id: people.doc?.membershipId,
        entity_type: 'contact',
        entity_id: ids.target,
        data: { grant_id: grantId },
      });
    expect(events('break_glass.used').length - alertsBefore).toBeLessThanOrEqual(1);
    const firstWindow = events('break_glass.used').length;
    expect(firstWindow).toBeGreaterThanOrEqual(1);
    // a read of the Contact the doctor treats is an ordinary read: no audit row, no alert
    await detail(cookie, ids.treated as string);
    expect((await auditRows('contact.break_glass_read')).length).toBe(reads.length);
    // inside the interval: more reads, no new alert
    clock.advance(BREAK_GLASS_ALERT_INTERVAL_MS - 2 * MIN);
    cookie = await fresh(A, 'doc');
    await detail(cookie, ids.target as string);
    expect(events('break_glass.used').length).toBe(firstWindow);
    // past the interval: the alert goes out again, and the read is audited like every other
    clock.advance(3 * MIN);
    cookie = await fresh(A, 'doc');
    await detail(cookie, ids.target as string);
    expect(events('break_glass.used').length).toBe(firstWindow + 1);
    expect((await auditRows('contact.break_glass_read')).length).toBe(reads.length + 2);
    expect(events('break_glass.used').every((e) => e.ref_id === grantId && e.tenant_id === A.tenantId)).toBe(
      true,
    );
    // a record opened through a grant is never kept by a browser or proxy
    const viaGrant = await detail(cookie, ids.target as string);
    expect(viaGrant.headers.get('cache-control')).toBe('no-store');
  });

  it('the note and the person appear in no answer, audit row, feed entry, idempotency record or log line', async () => {
    const audits = await inTenant(A, ({ db }) => db.selectFrom('platform.audit_log').selectAll().execute());
    const feed = await inTenant(A, ({ db }) => db.selectFrom('platform.change_entry').selectAll().execute());
    const stored = await inTenant(A, ({ db }) =>
      db.selectFrom('platform.idempotency_record').selectAll().execute(),
    );
    const listing = await (await call('GET', cookie, '/v1/break-glass')).text();
    for (const [what, blob] of [
      ['audit', JSON.stringify(audits)],
      ['feed', JSON.stringify(feed)],
      ['idempotency', JSON.stringify(stored)],
      ['list', listing],
      ['logs', lines.join('\n')],
    ] as const) {
      expect(blob, what).not.toContain(NOTE_WORD);
      expect(blob, what).not.toContain('collapsed');
      expect(blob, what).not.toContain(NAME_MARK);
    }
  });

  it('lists the caller own live grants, without the note and without anyone else grants', async () => {
    const res = await call('GET', cookie, '/v1/break-glass');
    expect(res.status).toBe(200);
    const body = await res.json();
    validate('BreakGlassList', body);
    expect(body.data.map((g: Json) => g.id)).toEqual([grantId]);
    expect(Object.keys(body.data[0]).sort()).toEqual(['contact_id', 'expires_at', 'id', 'reason_code']);
    const others = await (await call('GET', people.other?.cookie as string, '/v1/break-glass')).json();
    expect(others.data).toEqual([]);
    await problem(await call('GET', people.docNoPerm?.cookie as string, '/v1/break-glass'), 'forbidden');
  });
});

describe('expiry and early end', () => {
  it('after expires_at the Contact is a 404 again and the grant is gone from the list', async () => {
    const cookie = people.other?.cookie as string;
    const res = await open(cookie, goodBody(ids.target2 as string, { minutes: 10 }));
    expect(res.status).toBe(201);
    expect((await detail(cookie, ids.target2 as string)).status).toBe(200);
    clock.advance(10 * MIN - 1);
    expect((await detail(cookie, ids.target2 as string)).status).toBe(200); // the last millisecond
    clock.advance(1); // expires_at is not after now any more
    const gone = await detail(cookie, ids.target2 as string);
    const unknown = await capture(`${api.base}/v1/contacts/${uuidv7()}`, withSession(cookie));
    expect(gone.status).toBe(404);
    expect(stable(await capture(`${api.base}/v1/contacts/${ids.target2}`, withSession(cookie)))).toEqual(
      stable(unknown),
    );
    const list = await (await call('GET', cookie, '/v1/break-glass')).json();
    expect(list.data.map((g: Json) => g.contact_id)).not.toContain(ids.target2);
    // a new grant can be opened for it, with a reason again
    expect((await open(cookie, goodBody(ids.target2 as string, { reason_code: 'referral' }))).status).toBe(
      201,
    );
  });

  it('the grantee ends a grant early; a holder of roles.manage may too; anyone else gets the same 404 as an unknown id', async () => {
    const cookie = people.other?.cookie as string;
    const made = await (await open(cookie, goodBody(ids.target3 as string))).json();
    const id = made.grant.id;
    const stranger = await capture(`${api.base}/v1/break-glass/${id}/revoke`, {
      method: 'POST',
      ...withSession(people.docNoPerm?.cookie as string, { 'idempotency-key': uuidv7() }),
    });
    const unknown = await capture(`${api.base}/v1/break-glass/${uuidv7()}/revoke`, {
      method: 'POST',
      ...withSession(people.docNoPerm?.cookie as string, { 'idempotency-key': uuidv7() }),
    });
    expect(stranger.status).toBe(404);
    expect(stable(stranger)).toEqual(stable(unknown));
    expect((await detail(cookie, ids.target3 as string)).status).toBe(200);
    const done = await call('POST', cookie, `/v1/break-glass/${id}/revoke`);
    expect(done.status).toBe(200);
    validate('BreakGlassGrant', await done.json());
    expect((await detail(cookie, ids.target3 as string)).status).toBe(404);
    // twice changes nothing and writes no second audit row
    expect((await call('POST', cookie, `/v1/break-glass/${id}/revoke`)).status).toBe(200);
    expect(
      (await auditRows('break_glass.revoked')).filter((r) => (r.data as Json).grant_id === id),
    ).toHaveLength(1);
    // the revoked grant is no longer listed
    expect(
      (await (await call('GET', cookie, '/v1/break-glass')).json()).data.map((g: Json) => g.id),
    ).not.toContain(id);

    const second = await (await open(cookie, goodBody(ids.target4 as string))).json();
    const byAdmin = await call(
      'POST',
      people.rolesAdmin?.cookie as string,
      `/v1/break-glass/${second.grant.id}/revoke`,
    );
    expect(byAdmin.status).toBe(200);
    expect((await detail(cookie, ids.target4 as string)).status).toBe(404);
  });

  it('another tenant sees none of it: its doctor cannot open or read tenant A Contacts, and A grants are invisible to B', async () => {
    const docB = people.docB?.cookie as string;
    const res = await capture(`${api.base}/v1/break-glass`, {
      method: 'POST',
      ...withSession(docB, { 'content-type': 'application/json', 'idempotency-key': uuidv7() }),
      body: JSON.stringify(goodBody(ids.target5 as string)),
    });
    const unknown = await capture(`${api.base}/v1/break-glass`, {
      method: 'POST',
      ...withSession(docB, { 'content-type': 'application/json', 'idempotency-key': uuidv7() }),
      body: JSON.stringify(goodBody(uuidv7())),
    });
    expect(res.status).toBe(404);
    expect(stable(res)).toEqual(stable(unknown));
    expect((await (await call('GET', docB, '/v1/break-glass')).json()).data).toEqual([]);
    const rowsInB = await inTenant(B, ({ db }) =>
      db.selectFrom('iam.break_glass_grant').select('id').execute(),
    );
    expect(rowsInB).toEqual([]);
  });
});

describe('the table', () => {
  it('the application role may only revoke a grant or note an alert: no other column, no delete', async () => {
    const [row] = await grantRows();
    expect(row).toBeDefined();
    for (const set of [
      { expires_at: new Date('2099-01-01T00:00:00Z') },
      { contact_id: uuidv7() },
      { reason_code: 'other' as const },
    ])
      await expect(
        inTenant(A, async ({ db }) => {
          await db
            .updateTable('iam.break_glass_grant')
            .set(set)
            .where('id', '=', row?.id as string)
            .execute();
        }),
      ).rejects.toMatchObject({ code: '42501' });
    await expect(
      inTenant(A, async ({ db }) => {
        await db.deleteFrom('iam.break_glass_grant').execute();
      }),
    ).rejects.toMatchObject({ code: '42501' });
  });

  it('refuses a Membership of another tenant, an empty or long note, a bad reason and an end before the start', async () => {
    const insert = (v: Json) =>
      inTenant(A, async ({ db }) => {
        await db
          .insertInto('iam.break_glass_grant')
          .values({
            membership_id: people.doc?.membershipId as string,
            contact_id: ids.target as string,
            reason_code: 'other',
            note: 'ok',
            created_at: new Date('2026-11-13T08:00:00Z'),
            expires_at: new Date('2026-11-13T09:00:00Z'),
            ...v,
          })
          .execute();
      });
    await expect(insert({ membership_id: people.docB?.membershipId })).rejects.toMatchObject({
      code: '23503',
    });
    await expect(insert({ note: '' })).rejects.toMatchObject({ code: '23514' });
    await expect(insert({ note: 'x'.repeat(301) })).rejects.toMatchObject({ code: '23514' });
    await expect(insert({ reason_code: 'whim' })).rejects.toMatchObject({ code: '23514' });
    await expect(insert({ expires_at: new Date('2026-11-13T07:00:00Z') })).rejects.toMatchObject({
      code: '23514',
    });
    await expect(insert({})).resolves.toBeUndefined();
  });
});

describe('what the design promised and the audits asked for', () => {
  it('taking break_glass.use away closes the open grants at once', async () => {
    const cookie = people.permLoss?.cookie as string;
    expect((await open(cookie, goodBody(ids.permTarget as string))).status).toBe(201);
    expect((await detail(cookie, ids.permTarget as string)).status).toBe(200);
    await inTenant(A, async ({ db }) => {
      await db
        .deleteFrom('iam.role_permission')
        .where('permission', '=', 'break_glass.use')
        .where(
          'role_id',
          'in',
          db
            .selectFrom('iam.role_assignment')
            .select('role_id')
            .where('membership_id', '=', people.permLoss?.membershipId as string),
        )
        .execute();
    });
    const unknown = await capture(`${api.base}/v1/contacts/${uuidv7()}`, withSession(cookie));
    const closed = await capture(`${api.base}/v1/contacts/${ids.permTarget}`, withSession(cookie));
    expect(closed.status).toBe(404);
    expect(stable(closed)).toEqual(stable(unknown));
  });

  // M10-21 (owner decision 2026-12-21): the Doctor role is usually given at the treating-doctor or a Location scope
  // (PADR-033), and break_glass.use counts in any scope; before, only a tenant-wide grant counted and such a doctor was
  // refused while the role switch showed Emergency access on.
  it('a doctor holding break_glass.use only at the treating scope opens one; taking it away closes it again', async () => {
    const doc = await staff(A, 'treatonly', { treating: ['contacts.view', 'break_glass.use'] });
    const target = await patient(A, `${NAME_MARK} Treat Scope`, locA1);
    expect((await detail(doc.cookie, target)).status).toBe(404);
    expect((await open(doc.cookie, goodBody(target))).status).toBe(201);
    expect((await detail(doc.cookie, target)).status).toBe(200);
    const list = await call('GET', doc.cookie, '/v1/break-glass');
    expect(list.status).toBe(200);
    expect((await list.json()).data.map((g: Json) => g.contact_id)).toContain(target);
    await inTenant(A, ({ db }) =>
      db
        .deleteFrom('iam.role_permission')
        .where('permission', '=', 'break_glass.use')
        .where(
          'role_id',
          'in',
          db
            .selectFrom('iam.role_assignment')
            .select('role_id')
            .where('membership_id', '=', doc.membershipId),
        )
        .execute(),
    );
    expect((await detail(doc.cookie, target)).status).toBe(404);
    expect((await open(doc.cookie, goodBody(target))).status).toBe(403);
  });

  it('a doctor holding break_glass.use only at a Location opens one from another Location', async () => {
    const locA2 = await inTenant(
      A,
      async ({ db }) =>
        (
          await db
            .insertInto('platform.location')
            .values({
              name: 'Glass A second',
              country_code: 'AE',
              time_zone: 'Asia/Dubai',
              phone_country: 'AE',
            })
            .returning('id')
            .executeTakeFirstOrThrow()
        ).id,
    );
    const m = await addStaffMember(t.db, idKeys, {
      tenantId: A.tenantId,
      email: `locdoc-${++seq}@example.invalid`,
    });
    await grantPermissions(
      t.db,
      A.tenantId,
      { kind: 'membership', id: m.membershipId },
      ['contacts.view', 'contacts.manage', 'break_glass.use', 'health_data.view', 'clinical_record.view'],
      locA2,
    );
    const cookie = await makeSession(t.db, A.tenantId, m.membershipId, api.clock.now(), []);
    const target = await patient(A, `${NAME_MARK} Other Location`, locA1);
    expect((await detail(cookie, target)).status).toBe(404);
    expect((await open(cookie, goodBody(target))).status).toBe(201);
    expect((await detail(cookie, target)).status).toBe(200);
    // the fields of that one patient are read with the doctor's tiers counted for it (review N1), and only the tiers: a
    // Location-scoped write permission stays at its Location
    const view = await inTenant(A, async (tx) => {
      const grants = await createAccess({
        tx,
        catalogue: permissions,
        actor: { kind: 'membership', id: m.membershipId },
        clock: api.clock,
      }).grants();
      const rec = await getContact(tx, target);
      if (!rec) throw new Error('the target must exist');
      const r = await contactReadable(
        tx,
        api.clock,
        grants,
        { kind: 'membership', id: m.membershipId },
        rec,
        {
          breakGlass: true,
          held: 'holders',
        },
      );
      return r?.grants;
    });
    expect(view?.has('health_data.view', locA1)).toBe(true);
    expect(view?.has('clinical_record.view', locA1)).toBe(true);
    expect(view?.has('contacts.manage', locA1)).toBe(false);
  });

  it('a held Contact is the same 404 to open, and a hold placed after the grant closes it for a caller without retention_hold.view', async () => {
    const doc = people.other?.cookie as string;
    const probe = (contact_id: string) =>
      capture(`${api.base}/v1/break-glass`, {
        method: 'POST',
        ...withSession(doc, { 'content-type': 'application/json', 'idempotency-key': uuidv7() }),
        body: JSON.stringify(goodBody(contact_id)),
      });
    const unknown = await probe(uuidv7());
    const held = await probe(ids.held as string);
    expect(held.status).toBe(404);
    expect(stable(held)).toEqual(stable(unknown));
    // a grant opened first, a hold placed after
    const hold = people.holdDoc?.cookie as string;
    expect((await open(hold, goodBody(ids.heldLater as string))).status).toBe(201);
    expect((await detail(hold, ids.heldLater as string)).status).toBe(200);
    await inTenant(A, (tx) =>
      placeContactHold(ctx(tx), ids.heldLater as string, { reason: 'dispute', reviewOn: '2027-01-01' }),
    );
    // holdDoc holds retention_hold.view only as a treating doctor; the patient is not treated, so the hold still hides it
    const after = await capture(`${api.base}/v1/contacts/${ids.heldLater}`, withSession(hold));
    const unknownGet = await capture(`${api.base}/v1/contacts/${uuidv7()}`, withSession(hold));
    expect(after.status).toBe(404);
    expect(stable(after)).toEqual(stable(unknownGet));
  });

  it('a Contact merged after the grant: 404 when the survivor is out of reach, a redirect (still audited) when it is in reach', async () => {
    const cookie = people.doc?.cookie as string;
    expect((await open(cookie, goodBody(ids.loser2 as string))).status).toBe(201);
    expect((await open(cookie, goodBody(ids.loser3 as string))).status).toBe(201);
    const mergeInto = async (loserId: string, survivorId: string) => {
      const prop = await inTenant(A, (tx) => proposeMerge(ctx(tx), { loserId, survivorId }));
      await inTenant(A, (tx) =>
        confirmMerge({ ...ctx(tx), actor: { ...ctx(tx).actor, actorId: uuidv7() } }, prop.id, {}),
      );
    };
    await mergeInto(ids.loser2 as string, ids.surv2 as string); // the survivor is nobody's: out of reach
    await mergeInto(ids.loser3 as string, ids.treated as string); // the survivor is Dr Glass's patient: in reach
    const manual = (id: string) =>
      capture(`${api.base}/v1/contacts/${id}`, { ...withSession(cookie), redirect: 'manual' });
    const unknown = await manual(uuidv7());
    const out = await manual(ids.loser2 as string);
    expect(out.status).toBe(404);
    expect(stable(out)).toEqual(stable(unknown));
    const readsBefore = (await auditRows('contact.break_glass_read')).length;
    const inReach = await manual(ids.loser3 as string);
    expect(inReach.status).toBe(301);
    expect((await auditRows('contact.break_glass_read')).length).toBe(readsBefore + 1);
  });

  it('a service client can neither open nor list grants: 403', async () => {
    await makeServiceClient(t.db, A.tenantId, 'svc-glass', ['break_glass.use', 'contacts.view']);
    const token = await api.token({ tenantId: A.tenantId, clientId: 'svc-glass' });
    const headers = {
      authorization: `Bearer ${token}`,
      'content-type': 'application/json',
      'idempotency-key': uuidv7(),
    };
    const post = await fetch(`${api.base}/v1/break-glass`, {
      method: 'POST',
      headers,
      body: JSON.stringify(goodBody(ids.target4 as string)),
    });
    expect(post.status).toBe(403);
    const list = await fetch(`${api.base}/v1/break-glass`, { headers: { authorization: `Bearer ${token}` } });
    expect(list.status).toBe(403);
  });

  it('erasure scrubs the note, ends the grants and keeps the rows (ids, codes, times)', async () => {
    const cookie = people.doc?.cookie as string;
    const made = await (await open(cookie, goodBody(ids.scrub as string))).json();
    const before = (await grantRows()).find((g) => g.id === made.grant.id);
    expect(before?.note).toBe(NOTE);
    await inTenant(A, (tx) =>
      eraseContact(ctx(tx), ids.scrub as string, { keys: fpKeys, grants: ERASER, hooks: [eraseHook] }),
    );
    const after = (await grantRows()).find((g) => g.id === made.grant.id);
    expect(after?.note).toBe('erased');
    expect(after?.revoked_at).not.toBeNull();
    expect(after?.contact_id).toBe(ids.scrub);
    expect(JSON.stringify((await grantRows()).filter((g) => g.contact_id === ids.scrub))).not.toContain(
      NOTE_WORD,
    );
    expect((await detail(cookie, ids.scrub as string)).status).toBe(404);
  });
});
