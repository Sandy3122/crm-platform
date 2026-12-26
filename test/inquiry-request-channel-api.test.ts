// M16-08f F2a, the other side of `inquiry.first_touch.request_channel` (the three ways in are in test/inquiry-request-channel.test.ts):
// a lead made by staff, or through the public API, or written the way every writer did before this change, has NO way in (null),
// so it can never get an automatic answer without a yes. Written from the two top blocks of .local/m16-plans/m16-08f2-outline.md.
//   staff by hand -> null; public API (a service client's token) -> null, also when the body names the field (refused 400, nothing
//   made, nothing changed); an update naming it is refused too; a lead made by a command that names no way in -> null
//   the Inquiry answers do not show the column (no field of the contract for it yet: a follow-up of the outline)
//   a merge keeps each lead's own value; an erasure leaves the row's value alone (it names no person)
// Real PostgreSQL 18, the real routes and the real merge and erasure. Synthetic data only; time from the TestClock.
// Not covered: export, restore and move (test/restore-forms-history.test.ts, the group comparison holds every column).
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
  companyErasureHook,
  companyMergeMover,
  registerCompanyPermissions,
  registerCompanyRoutes,
} from '../src/modules/company/index.ts';
import {
  contactErasureKind,
  registerContactPermissions,
  registerContactRoutes,
  registerErasureRoutes,
  registerMergeRoutes,
  registerRetentionRoutes,
} from '../src/modules/contact/index.ts';
import {
  createInquiry,
  type InquiryCtx,
  inquiryErasureHook,
  makeInquiryMergeMover,
  registerInquiryPermissions,
  registerInquiryRoutes,
} from '../src/modules/inquiry/index.ts';
import { TestClock } from '../src/platform/clock/index.ts';
import { EventBus } from '../src/platform/events/index.ts';
import { feedSequencerKind } from '../src/platform/feed/index.ts';
import { idempotencyExpireKind } from '../src/platform/http/idempotency.ts';
import { uuidv7 } from '../src/platform/ids.ts';
import { platformPermissions } from '../src/platform/policy/index.ts';
import {
  createReporting,
  createReportingRegistry,
  type Reporting,
  reportingImpls,
} from '../src/platform/reporting/index.ts';
import { WorkerPool, WorkRegistry } from '../src/platform/work/index.ts';
import { type ApiHarness, makeServiceClient, makeSession, startApi, withSession } from './support/api.ts';
import { createTestDb, makeTenant, type TestDb } from './support/db.ts';

let t: TestDb;
let api: ApiHarness;
let A: Awaited<ReturnType<typeof makeTenant>>;
let B: Awaited<ReturnType<typeof makeTenant>>;
let manager: string;
let cookieB: string;
let owner: Awaited<ReturnType<TestDb['raw']>>;
let reporting: Reporting;
const clock = new TestClock('2026-12-26T08:00:00Z');
const registry = new WorkRegistry();
const bus = new EventBus(registry, clock);
const permissions = registerInquiryPermissions(
  registerCompanyPermissions(registerContactPermissions(platformPermissions())),
);
const ALL = [
  'locations.view',
  'contacts.view',
  'contacts.manage',
  'retention.manage',
  'retention_hold.view',
  'companies.view',
  'companies.manage',
  'inquiries.view',
  'inquiries.manage',
  'inquiry_settings.manage',
];
const API_CLIENT = 'svc-request-channel';

beforeAll(async () => {
  t = await createTestDb();
  owner = await t.raw('postgres');
  registry.register(idempotencyExpireKind(clock, () => registry));
  registry.register(feedSequencerKind(clock, () => registry));
  registry.register(contactErasureKind(t.db));
  reporting = createReporting({
    clock,
    registry,
    bus,
    rollups: createReportingRegistry(),
    impls: reportingImpls,
  });
  api = await startApi(t.db, clock, {
    registry,
    permissions,
    configure: (server) => {
      registerContactRoutes(server.app, server.pipeline, { clock, registry, permissions });
      registerMergeRoutes(server.app, server.pipeline, {
        clock,
        registry,
        mergeMovers: [companyMergeMover, makeInquiryMergeMover({ bus, reporting })],
      });
      registerRetentionRoutes(server.app, server.pipeline, { clock, registry });
      registerErasureRoutes(server.app, server.pipeline, {
        clock,
        registry,
        keys: undefined,
        hooks: [companyErasureHook, inquiryErasureHook],
        bus,
        reporting,
      } as never);
      registerCompanyRoutes(server.app, server.pipeline, { clock, registry, permissions });
      registerInquiryRoutes(server.app, server.pipeline, {
        clock,
        registry,
        permissions,
        bus,
        reporting,
      } as never);
    },
  });
  A = await makeTenant(t.db, 'Request Channel API A', 'AE');
  B = await makeTenant(t.db, 'Request Channel API B', 'IN');
  manager = await makeSession(t.db, A.tenantId, A.adminMembershipId as string, api.clock.now(), ALL);
  cookieB = await makeSession(t.db, B.tenantId, B.adminMembershipId as string, api.clock.now(), ALL);
  await makeServiceClient(t.db, A.tenantId, API_CLIENT, [
    'locations.view',
    'contacts.view',
    'inquiries.manage',
  ]);
}, 120_000);
afterAll(async () => {
  await api?.stop();
  await t?.dispose();
});

const url = (path: string) => `${api.base}${path}`;
const send = (
  method: string,
  cookie: string,
  path: string,
  body?: unknown,
  extra: Record<string, string> = {},
) =>
  fetch(url(path), {
    method,
    ...withSession(cookie, {
      ...(body === undefined ? {} : { 'content-type': 'application/json' }),
      'idempotency-key': uuidv7(),
      ...extra,
    }),
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    redirect: 'manual',
  });
const post = (cookie: string, path: string, body: unknown = {}) => send('POST', cookie, path, body);
/** the public API: a service client's bearer token, no session */
async function viaApi(path: string, body: unknown, method = 'POST') {
  const token = await api.token({ tenantId: A.tenantId, clientId: API_CLIENT });
  return fetch(url(path), {
    method,
    headers: {
      authorization: `Bearer ${token}`,
      'content-type': 'application/json',
      'idempotency-key': uuidv7(),
    },
    body: JSON.stringify(body),
  });
}
async function contact(name: string, tenant = A, cookie = manager): Promise<string> {
  const res = await post(cookie, '/v1/contacts', { name, location_id: tenant.locationIds[0] });
  expect(res.status).toBe(201);
  return ((await res.json()) as { id: string }).id;
}
/** the stored value, read as the owner role (rows as they are); `undefined`: there is no row */
async function stored(inquiryId: string): Promise<string | null | undefined> {
  const r = await owner.query('select request_channel from inquiry.first_touch where inquiry_id = $1', [
    inquiryId,
  ]);
  return r.rows.length === 0 ? undefined : (r.rows[0].request_channel as string | null);
}
const leadsOf = async (contactId: string): Promise<string[]> =>
  (
    await owner.query('select id from inquiry.inquiry where contact_id = $1 order by id', [contactId])
  ).rows.map((r: { id: string }) => r.id);
const drain = async () => {
  const pool = new WorkerPool(t.db, registry, clock, { pool: 'b', workerId: 'rc', concurrency: 2 });
  for (let i = 0; i < 40; i += 1) if ((await pool.runOnce()).length === 0) return;
};

describe('a lead that did not come in by the lead path has no way in', () => {
  it('typed by staff: null; control: the lead is there as a captured one, and the column can be read (it is not "no such row")', async () => {
    const p = await contact('Synthetic Staff Typed');
    const res = await post(manager, '/v1/inquiries', { contact_id: p, location_id: A.locationIds[0] });
    expect(res.status).toBe(201);
    const id = ((await res.json()) as { id: string }).id;
    expect(await stored(id)).toBeNull();
    const row = (await owner.query('select provenance from inquiry.first_touch where inquiry_id = $1', [id]))
      .rows[0];
    expect(
      row.provenance,
      'control: the row is there and captured: null is the way in, not a missing row',
    ).toBe('captured');
  });

  it('through the public API: null, also when the body names the field (ignored or refused, never stored)', async () => {
    const p = await contact('Synthetic Api Typed');
    const made = await viaApi('/v1/inquiries', { contact_id: p, location_id: A.locationIds[0] });
    expect(made.status, await made.clone().text()).toBe(201);
    const id = ((await made.json()) as { id: string }).id;
    expect(await stored(id)).toBeNull();

    // a partner who names the way in, by any spelling and in any place of the body: the field is not one of the contract's, so it
    // is ignored (this server drops unknown body fields) or refused (400); either way no lead of it has a way in
    const q = await contact('Synthetic Api Names It');
    const named = [
      { request_channel: 'website' },
      { request_channel: 'webhook' },
      { request_channel: 'meta_form' },
      { request_channel: null },
      { requestChannel: 'website' },
      { first_touch: { request_channel: 'website' } },
      { provenance: 'captured', request_channel: 'website', first_touch_at: '2026-12-26T07:59:00Z' },
    ];
    for (const sneaky of named) {
      const res = await viaApi('/v1/inquiries', {
        contact_id: q,
        location_id: A.locationIds[0],
        ...sneaky,
      });
      expect([201, 400], JSON.stringify(sneaky)).toContain(res.status);
    }
    // the same by a staff session
    const staff = await post(manager, '/v1/inquiries', {
      contact_id: q,
      location_id: A.locationIds[0],
      request_channel: 'website',
    });
    expect([201, 400]).toContain(staff.status);
    const made2 = await leadsOf(q);
    for (const lead of made2) expect(await stored(lead), 'no lead a caller made has a way in').toBeNull();
    expect(
      made2.length,
      'control: a field the contract knows is read and a lead is made (so null is not "nothing was made")',
    ).toBeGreaterThan(0);
    // control: without the field the same caller and the same body make the lead, and it has no way in
    const fine = await viaApi('/v1/inquiries', {
      contact_id: q,
      location_id: A.locationIds[0],
      provenance: 'imported:old_crm',
      first_touch_at: '2026-12-01T00:00:00Z',
    });
    expect(fine.status, await fine.clone().text()).toBe(201);
    for (const lead of await leadsOf(q)) expect(await stored(lead)).toBeNull();
  });

  it('an update cannot put it either: PATCH naming it is refused and the lead is as it was', async () => {
    const p = await contact('Synthetic Patch Target');
    const id = (
      (await (
        await post(manager, '/v1/inquiries', { contact_id: p, location_id: A.locationIds[0] })
      ).json()) as {
        id: string;
      }
    ).id;
    for (const body of [{ request_channel: 'website' }, { first_touch: { request_channel: 'website' } }]) {
      const res = await send('PATCH', manager, `/v1/inquiries/${id}`, body, { 'if-match': '"1"' });
      expect(res.status, JSON.stringify(body)).toBe(400);
    }
    expect(await stored(id)).toBeNull();
    // control: a field that can be changed still can
    const ok = await send(
      'PATCH',
      manager,
      `/v1/inquiries/${id}`,
      { assignee_membership_id: A.adminMembershipId },
      { 'if-match': '"1"' },
    );
    expect(ok.status).toBe(200);
  });

  it('a lead made by the module command with no way in named reads null (an old writer, a restore of an older export)', async () => {
    const p = await contact('Synthetic Command Typed');
    const id = await t.db.withTenant(A.tenantId, async (tx) => {
      const ctx: InquiryCtx = {
        tx,
        clock,
        registry,
        actor: { actorType: 'system', actorId: null, correlationId: uuidv7() },
        origin: 'user',
        bus,
        reporting,
      } as never;
      return (await createInquiry(ctx, { contactId: p, locationId: A.locationIds[0] as string })).id;
    });
    expect(await stored(id)).toBeNull();
  });

  it('the Inquiry answers do not show the column, one or in a list (no field of the contract for it yet)', async () => {
    const p = await contact('Synthetic Not Shown');
    const id = (
      (await (
        await post(manager, '/v1/inquiries', { contact_id: p, location_id: A.locationIds[0] })
      ).json()) as {
        id: string;
      }
    ).id;
    await owner.query("update inquiry.first_touch set request_channel = 'website' where inquiry_id = $1", [
      id,
    ]);
    const one = await (
      await fetch(url(`/v1/inquiries/${id}`), { ...withSession(manager), redirect: 'manual' })
    ).text();
    const list = await (
      await fetch(url(`/v1/contacts/${p}/inquiries`), { ...withSession(manager), redirect: 'manual' })
    ).text();
    expect(one).not.toContain('request_channel');
    expect(list).not.toContain('request_channel');
    // control: the answers do show the first touch they have always shown
    expect(JSON.parse(one).first_touch).toMatchObject({ provenance: 'captured' });
  });
});

describe('a merge and an erasure', () => {
  it('a merge moves both leads to the survivor and each keeps its own way in (also an old one that is null)', async () => {
    const loser = await contact('Synthetic Merge Loser');
    const keep = await contact('Synthetic Merge Keeper');
    const [a, b] = [loser, keep].map(async (c) => {
      const res = await post(manager, '/v1/inquiries', { contact_id: c, location_id: A.locationIds[0] });
      return ((await res.json()) as { id: string }).id;
    }) as [Promise<string>, Promise<string>];
    const [onLoser, onKeeper] = [await a, await b];
    const third = (
      (await (
        await post(manager, '/v1/inquiries', { contact_id: loser, location_id: A.locationIds[0] })
      ).json()) as {
        id: string;
      }
    ).id;
    // as the lead path leaves them: a website one and a webhook one; the third is an old one (null)
    await owner.query("update inquiry.first_touch set request_channel = 'website' where inquiry_id = $1", [
      onLoser,
    ]);
    await owner.query("update inquiry.first_touch set request_channel = 'webhook' where inquiry_id = $1", [
      onKeeper,
    ]);
    const prop = (await (
      await post(manager, '/v1/contact-merges', { loser_id: loser, survivor_id: keep })
    ).json()) as { id: string };
    expect((await post(manager, `/v1/contact-merges/${prop.id}/confirm`)).status).toBe(200);
    await drain();
    expect((await leadsOf(keep)).sort(), 'all three leads are the survivor\u2019s now').toEqual(
      [onLoser, onKeeper, third].sort(),
    );
    expect(await leadsOf(loser)).toEqual([]);
    expect(await stored(onLoser)).toBe('website');
    expect(await stored(onKeeper)).toBe('webhook');
    expect(await stored(third)).toBeNull();
  });

  it('an erasure of the person leaves the value of the lead alone (a way in names nobody); another person\u2019s lead is as it was', async () => {
    const gone = await contact('Synthetic Erased Person');
    const stays = await contact('Synthetic Staying Person');
    const goneLead = (
      (await (
        await post(manager, '/v1/inquiries', { contact_id: gone, location_id: A.locationIds[0] })
      ).json()) as { id: string }
    ).id;
    const stayLead = (
      (await (
        await post(manager, '/v1/inquiries', { contact_id: stays, location_id: A.locationIds[0] })
      ).json()) as { id: string }
    ).id;
    await owner.query(
      "update inquiry.first_touch set request_channel = 'webhook' where inquiry_id = any($1)",
      [[goneLead, stayLead]],
    );
    expect((await post(manager, `/v1/contacts/${gone}/erasure`)).status).toBe(202);
    await drain();
    expect(
      (await owner.query('select status from contact.contact where id = $1', [gone])).rows[0].status,
      'control: the person is erased',
    ).toBe('erased');
    expect(await stored(goneLead), 'the row is still there with its value').toBe('webhook');
    expect(await stored(stayLead)).toBe('webhook');
  });
});

describe('isolation: the other business and the API', () => {
  it('the other business cannot read or change the lead of this one (404), and its own lead is read; nothing it sends names a column of ours', async () => {
    const p = await contact('Synthetic Isolation A');
    const idA = (
      (await (
        await post(manager, '/v1/inquiries', { contact_id: p, location_id: A.locationIds[0] })
      ).json()) as { id: string }
    ).id;
    const q = await contact('Synthetic Isolation B', B, cookieB);
    const idB = (
      (await (
        await post(cookieB, '/v1/inquiries', { contact_id: q, location_id: B.locationIds[0] })
      ).json()) as { id: string }
    ).id;
    const read = (cookie: string, id: string) =>
      fetch(url(`/v1/inquiries/${id}`), { ...withSession(cookie), redirect: 'manual' });
    expect((await read(cookieB, idA)).status, "B on A's lead").toBe(404);
    expect((await read(cookieB, idB)).status, 'B on its own lead (control)').toBe(200);
    expect((await read(manager, idA)).status, 'A on its own lead (control)').toBe(200);
    const patch = await send(
      'PATCH',
      cookieB,
      `/v1/inquiries/${idA}`,
      { request_channel: 'website' },
      { 'if-match': '"1"' },
    );
    expect([400, 404], 'a write on the other business\u2019s lead').toContain(patch.status);
    expect(await stored(idA)).toBeNull();
  });
});
