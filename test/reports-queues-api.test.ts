// GET /v1/reports/queues (M7-06; PADR-052 dashboard 1): what waits for a person, in every queue the viewer may open:
// the Unite sync's attention queue by kind, leads that need attention, unmapped form answers, threads held because the
// sender is unknown, dead work items by owner, and import review (not built yet). A queue the viewer may not open is
// absent; a count is of what the viewer may open; ids, counts and times only; two tenants. Real PostgreSQL over HTTP.
// Synthetic data only.
import { readFileSync } from 'node:fs';
import { Ajv2020 } from 'ajv/dist/2020.js';
import addFormatsModule from 'ajv-formats';
import yaml from 'js-yaml';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { type ContactCtx, createContact } from '../src/modules/contact/index.ts';
import {
  type ConversationCtx,
  createConversation,
  registerConversationPermissions,
  unresolvedIdentityQueue,
} from '../src/modules/conversation/index.ts';
import { registerIntegrationPermissions } from '../src/modules/integration/index.ts';
import { TestClock } from '../src/platform/clock/index.ts';
import { feedSequencerKind } from '../src/platform/feed/index.ts';
import { idempotencyExpireKind } from '../src/platform/http/idempotency.ts';
import { addStaffMember, type IdentityKeys } from '../src/platform/identity/index.ts';
import { uuidv7 } from '../src/platform/ids.ts';
import { platformPermissions } from '../src/platform/policy/index.ts';
import { type WorkKind, WorkRegistry } from '../src/platform/work/index.ts';
import { type ApiHarness, grantPermissions, makeSession, startApi, withSession } from './support/api.ts';
import { createTestDb, makeTenant, type TestDb } from './support/db.ts';
import { testKeys } from './support/identity.ts';

// biome-ignore lint/suspicious/noExplicitAny: test responses are read as loose JSON
type Json = any;
type Tenant = Awaited<ReturnType<typeof makeTenant>>;

let t: TestDb;
let api: ApiHarness;
let A: Tenant;
let B: Tenant;
let C: Tenant; // nothing waiting anywhere
let keys: IdentityKeys;
let loc1: string;
let loc2: string;
const clock = new TestClock('2026-11-20T09:00:00Z');
const registry = new WorkRegistry();
const permissions = registerIntegrationPermissions(registerConversationPermissions(platformPermissions()));

const spec = yaml.load(readFileSync('api/openapi.yaml', 'utf8')) as {
  components: { schemas: Record<string, Record<string, unknown>> };
};
const addFormats = addFormatsModule as unknown as typeof addFormatsModule.default;
const ajv = addFormats(new Ajv2020({ strict: false }));
const validate = (name: string, value: unknown) => {
  const v = ajv.compile({ ...(spec.components.schemas[name] as object), components: spec.components });
  if (!v(value)) throw new Error(`${name}: ${JSON.stringify(v.errors)}`);
};

const deadKind = (name: string, owner: WorkKind['deadLetterOwner']): WorkKind => ({
  name,
  pool: 'd',
  priority: 3,
  orderingKey: 'none',
  expiry: { kind: 'never', reason: 'a test kind' },
  pause: { maintenance: 'hold', suspended: 'hold' },
  retry: { maxAttempts: 1, baseDelayMs: 1000, maxDelayMs: 1000 },
  leaseMs: 60_000,
  timeoutMs: 30_000,
  deadLetterOwner: owner,
  handler: async () => ({ kind: 'done' }) as never,
});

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

const ctx = (tx: ConversationCtx['tx']): ConversationCtx => ({
  tx,
  clock,
  registry,
  actor: { actorType: 'membership', actorId: uuidv7(), correlationId: uuidv7() },
  origin: 'user',
});

async function seedAttention(tenant: Tenant, locationId: string, rows: { kind: string; at: string }[]) {
  const pg = await t.raw('postgres');
  try {
    const conn = await pg.query(
      `insert into platform.unite_connection (tenant_id, name, credential_ref) values ($1, $2, 'ref') returning id`,
      [tenant.tenantId, `Queue link ${++seq}`],
    );
    for (const r of rows)
      await pg.query(
        `insert into platform.sync_attention_item (tenant_id, unite_connection_id, location_id, kind, appointment_id, created_at, updated_at)
         values ($1, $2, $3, $4, $5, $6, $6)`,
        [tenant.tenantId, conn.rows[0].id, locationId, r.kind, `appt-${++seq}`, r.at],
      );
  } finally {
    await pg.end();
  }
}

async function seedDead(tenant: Tenant, kind: string, state: string, n: number, finishedAt: string) {
  const pg = await t.raw('postgres');
  try {
    for (let i = 0; i < n; i++)
      await pg.query(
        `insert into platform.work_item (tenant_id, kind, pool, priority, not_before, state, correlation_id, finished_at, last_error_code)
         values ($1, $2, 'd', 3, now(), $3, $4, $5, 'seed_error')`,
        [tenant.tenantId, kind, state, uuidv7(), finishedAt],
      );
  } finally {
    await pg.end();
  }
}

beforeAll(async () => {
  t = await createTestDb();
  keys = testKeys();
  registry.register(idempotencyExpireKind(clock, () => registry));
  registry.register(feedSequencerKind(clock, () => registry));
  registry.register(deadKind('test.dead_clinic', 'clinic_needs_attention'));
  registry.register(deadKind('test.dead_admin', 'tenant_admin'));
  api = await startApi(t.db, clock, {
    registry,
    permissions,
    reports: { queueSources: [unresolvedIdentityQueue] },
  });
  A = await makeTenant(t.db, 'Queues A', 'AE');
  B = await makeTenant(t.db, 'Queues B', 'AE');
  C = await makeTenant(t.db, 'Queues C', 'AE');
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
  // the Unite sync's attention queue: first Location 3 needs_attention + 1 missing, second Location 1 needs_attention
  // and a kind that is not one of the three named
  await seedAttention(A, loc1, [
    { kind: 'needs_attention', at: '2026-11-10T08:00:00Z' },
    { kind: 'needs_attention', at: '2026-11-12T08:00:00Z' },
    { kind: 'needs_attention', at: '2026-11-13T08:00:00Z' },
    { kind: 'missing', at: '2026-11-11T08:00:00Z' },
  ]);
  await seedAttention(A, loc2, [
    { kind: 'needs_attention', at: '2026-11-05T08:00:00Z' },
    { kind: 'no_pin', at: '2026-11-06T08:00:00Z' },
  ]);
  await seedAttention(B, B.locationIds[0] as string, [{ kind: 'missing', at: '2026-11-01T08:00:00Z' }]);
  // dead items: one owner each, a dead one and an unknown outcome, and one of a kind this build does not know
  await seedDead(A, 'test.dead_clinic', 'dead', 2, '2026-11-14T08:00:00Z');
  await seedDead(A, 'test.dead_admin', 'outcome_unknown', 1, '2026-11-15T08:00:00Z');
  await seedDead(A, 'platform.idempotency_expire', 'dead', 1, '2026-11-16T08:00:00Z');
  await seedDead(A, 'test.never_registered', 'dead', 1, '2026-11-17T08:00:00Z');
  await seedDead(A, 'test.dead_clinic', 'done', 5, '2026-11-18T08:00:00Z'); // finished fine: not a dead item
  await seedDead(B, 'test.dead_clinic', 'dead', 7, '2026-11-10T08:00:00Z');
  // unmapped answers (the foreign keys are skipped: the rows stand for answers of some form)
  const pg = await t.raw('postgres');
  try {
    await pg.query(`set session_replication_role = replica`);
    for (let i = 0; i < 3; i++)
      await pg.query(
        `insert into inbound.unmapped_answer (tenant_id, route_id, form_id, field_key, reason, inbox_id, created_at)
         values ($1, $2, 'form1', $3, 'no_mapping', $4, $5)`,
        [A.tenantId, uuidv7(), `field_${i}`, uuidv7(), `2026-11-1${i + 1}T08:00:00Z`],
      );
  } finally {
    await pg.end();
  }
  // leads that never became a Contact and an Inquiry: unprocessed entries older than the grace period (two in A, one in B)
  const stuck = await t.raw('postgres');
  try {
    await stuck.query(`set session_replication_role = replica`);
    for (const [tenant, at] of [
      [A, '2026-11-12T08:00:00Z'],
      [A, '2026-11-14T08:00:00Z'],
      [B, '2026-11-01T08:00:00Z'],
    ] as const)
      await stuck.query(
        `insert into inbound.inbox (tenant_id, route_id, system, vendor_event_id, event_type, received_at)
         values ($1, $2, 'meta_leadgen', $3, 'leadgen', $4)`,
        [tenant.tenantId, uuidv7(), `lead-${++seq}`, at],
      );
    // a fresh one (inside the grace period) and a processed one are not stuck
    await stuck.query(
      `insert into inbound.inbox (tenant_id, route_id, system, vendor_event_id, event_type, received_at)
       values ($1, $2, 'meta_leadgen', 'lead-fresh', 'leadgen', '2026-11-20T08:55:00Z')`,
      [A.tenantId, uuidv7()],
    );
    await stuck.query(
      `insert into inbound.inbox (tenant_id, route_id, system, vendor_event_id, event_type, received_at, processed, processed_at)
       values ($1, $2, 'meta_leadgen', 'lead-done', 'leadgen', '2026-11-02T08:00:00Z', true, '2026-11-02T08:01:00Z')`,
      [A.tenantId, uuidv7()],
    );
  } finally {
    await stuck.end();
  }
  // threads held for staff because nobody is known: two at the first Location, one at the second, one resolved
  await t.db.withTenant(A.tenantId, async (tx) => {
    await createConversation(ctx(tx), { channel: 'whatsapp', locationId: loc1 });
    await createConversation(ctx(tx), { channel: 'whatsapp', locationId: loc1 });
    await createConversation(ctx(tx), { channel: 'whatsapp', locationId: loc2 });
    const c = await createContact(ctx(tx) as ContactCtx, { name: 'Queue Person', locationId: loc1 });
    await createConversation(ctx(tx), { channel: 'whatsapp', contactId: c.id });
  });

  const all = ['reports.view', 'integrations.view', 'conversations.view'];
  await member(A.tenantId, 'viewer', all);
  await member(A.tenantId, 'reports-only', ['reports.view']);
  await member(A.tenantId, 'loc2-viewer', [], { id: loc2, perms: all });
  await member(A.tenantId, 'nobody', ['contacts.view']);
  await member(A.tenantId, 'admin', [...all, 'integrations.manage']);
  await member(B.tenantId, 'viewer-b', all);
  await member(C.tenantId, 'viewer-c', all);
});
afterAll(async () => {
  await api?.stop();
  await t?.dispose();
});

const get = (who: string) =>
  fetch(`${api.base}/v1/reports/queues`, { ...withSession(people[who] as string) });
const queues = async (who: string): Promise<Json> => {
  const res = await get(who);
  const text = await res.text();
  expect(res.status, text).toBe(200);
  expect(res.headers.get('cache-control')).toBe('private, no-store');
  const body = JSON.parse(text);
  validate('QueuesReport', body);
  return body;
};
const q = (body: Json, key: string) => body.data.find((x: Json) => x.key === key);

describe('GET /v1/reports/queues', () => {
  it('counts the sync attention queue by kind, the oldest age and where the list opens', async () => {
    const r = await queues('viewer');
    expect(r.data_as_of).toBe(clock.now().toISOString());
    expect(q(r, 'needs_attention')).toEqual({
      key: 'needs_attention',
      status: 'ok',
      count: 4,
      capped: false,
      oldest_at: '2026-11-05T08:00:00.000Z',
      path: '/v1/integrations/unite/attention?state=open&kind=needs_attention',
    });
    expect(q(r, 'missing')).toMatchObject({ count: 1, oldest_at: '2026-11-11T08:00:00.000Z' });
    expect(q(r, 'possible_rebooking')).toMatchObject({ count: 0, oldest_at: null });
    expect(q(r, 'sync_other')).toMatchObject({
      count: 1,
      path: '/v1/integrations/unite/attention?state=open',
    });
  });

  it('shows the sync queues only with integrations.view for the whole tenant, as their list needs; threads by Location', async () => {
    // integrations.view at the second Location only is not enough for a list that needs it tenant-wide
    const r = await queues('loc2-viewer');
    expect(q(r, 'needs_attention')).toBeUndefined();
    expect(q(r, 'lead_attention')).toBeUndefined();
    expect(q(r, 'dead_clinic_needs_attention')).toBeUndefined();
    // the inbox's own rule is by Location: one held thread at the second Location
    expect(q(r, 'unresolved_identity')).toMatchObject({ count: 1, path: '/v1/conversations?held=true' });
  });

  it('counts leads that never became a Contact and an Inquiry (older than the grace period, unprocessed)', async () => {
    const r = await queues('viewer');
    expect(q(r, 'lead_attention')).toEqual({
      key: 'lead_attention',
      status: 'ok',
      count: 2,
      capped: false,
      oldest_at: '2026-11-12T08:00:00.000Z',
      path: '/v1/integrations/lead-attention',
    });
  });

  it('counts threads held because nobody is known, not the resolved ones', async () => {
    const r = await queues('viewer');
    expect(q(r, 'unresolved_identity')).toMatchObject({ status: 'ok', count: 3, capped: false });
  });

  it('counts unmapped answers across forms, and leaves out a path (each form has its own list)', async () => {
    expect(q(await queues('viewer'), 'unmapped_answers')).toEqual({
      key: 'unmapped_answers',
      status: 'ok',
      count: 3,
      capped: false,
      oldest_at: '2026-11-11T08:00:00.000Z',
      path: null,
    });
  });

  it("counts dead items by who owns the dead letter: the clinic's with integrations.view, the administrator's with integrations.manage, never the platform's", async () => {
    const r = await queues('viewer');
    expect(q(r, 'dead_clinic_needs_attention')).toMatchObject({
      count: 2,
      oldest_at: '2026-11-14T08:00:00.000Z',
    });
    expect(q(r, 'dead_tenant_admin')).toBeUndefined(); // needs integrations.manage
    const admin = await queues('admin');
    expect(q(admin, 'dead_tenant_admin')).toMatchObject({ count: 1, oldest_at: '2026-11-15T08:00:00.000Z' }); // an unknown outcome counts
    // the platform's own dead letters and a kind this build does not know are in nobody's tenant answer
    for (const body of [r, admin]) expect(JSON.stringify(body)).not.toMatch(/platform_operations/);
    expect(q(admin, 'dead_clinic_needs_attention')?.count).toBe(2);
  });

  it('says import review is not available yet, never an empty list', async () => {
    expect(q(await queues('viewer'), 'import_review')).toEqual({
      key: 'import_review',
      status: 'not_available',
      count: null,
      capped: false,
      oldest_at: null,
      path: null,
    });
  });

  it('shows a queue only to someone who may open it: absent, never a zero', async () => {
    const r = await queues('reports-only');
    expect(r.data.map((x: Json) => x.key)).toEqual(['import_review']);
    expect(q(r, 'needs_attention')).toBeUndefined();
    expect(q(r, 'unresolved_identity')).toBeUndefined();
    // a viewer who may open the sync queue but not the inbox sees the one and not the other
    await member(A.tenantId, 'sync-only', ['reports.view', 'integrations.view']);
    const s = await queues('sync-only');
    expect(q(s, 'needs_attention')).toBeDefined();
    expect(q(s, 'unresolved_identity')).toBeUndefined();
  });

  it('with nothing waiting anywhere, every queue says zero and import review says it is not available', async () => {
    const r = await queues('viewer-c');
    for (const x of r.data.filter((y: Json) => y.status === 'ok')) {
      expect({ key: x.key, count: x.count, oldest: x.oldest_at }).toEqual({
        key: x.key,
        count: 0,
        oldest: null,
      });
    }
    expect(r.data.map((x: Json) => x.key)).toEqual([
      'needs_attention',
      'missing',
      'possible_rebooking',
      'sync_other',
      'lead_attention',
      'unmapped_answers',
      'dead_clinic_needs_attention',
      'import_review', // the platform's own sources come first, then each module's
      'unresolved_identity',
    ]);
  });

  it('needs reports.view', async () => {
    expect((await get('nobody')).status).toBe(403);
    expect((await fetch(`${api.base}/v1/reports/queues`)).status).toBe(401);
  });

  it("never counts another tenant's items, in either direction", async () => {
    const b = await queues('viewer-b');
    expect(q(b, 'missing')?.count).toBe(1);
    expect(q(b, 'needs_attention')?.count).toBe(0);
    expect(q(b, 'dead_clinic_needs_attention')?.count).toBe(7);
    expect(q(b, 'unmapped_answers')?.count).toBe(0);
    expect(q(b, 'lead_attention')).toMatchObject({ count: 1, oldest_at: '2026-11-01T08:00:00.000Z' });
    expect(q(b, 'unresolved_identity')?.count).toBe(0);
    expect(q(await queues('viewer'), 'dead_clinic_needs_attention')?.count).toBe(2);
  });

  it('carries ids, counts and times only: no payload, no error text, no names', async () => {
    const text = JSON.stringify(await queues('viewer'));
    expect(text).not.toMatch(/seed_error|Queue Person|appt-|form1|field_/);
  });
});
