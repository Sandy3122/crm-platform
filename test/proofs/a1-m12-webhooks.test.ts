// Proof A1, the tables M12-12b adds: webhook endpoints, their subscriptions, keys and deliveries. Row level security forced
// with exactly the standard policy, tenant_id NOT NULL; each tenant sees only its own rows, nobody without a tenant context;
// a write that names another tenant, or another tenant's client or endpoint, is refused. Synthetic data only.
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { TestClock } from '../../src/platform/clock/index.ts';
import { sql } from '../../src/platform/db/index.ts';
import { uuidv7 } from '../../src/platform/ids.ts';
import { WEBHOOK_DELIVER_KIND } from '../../src/platform/webhooks/index.ts';
import { enqueue } from '../../src/platform/work/index.ts';
import { createTestDb, makeTenant, type TestDb } from '../support/db.ts';
import { registerClient } from '../support/service-client.ts';
import { Receiver, webhookRig } from '../support/webhook-rig.ts';

let t: TestDb;
let root: Awaited<ReturnType<TestDb['raw']>>;
const A = { id: '', client: '', endpoint: uuidv7() };
const B = { id: '', client: '', endpoint: uuidv7() };
type Side = typeof A;
const AT = `'2026-12-23T09:00:00Z'`;

/** A row of each table: `owner` is the tenant it names, `parent` whose client or endpoint it points at. */
const INSERTS: Record<string, (owner: Side, parent: Side, id?: string) => string> = {
  'platform.webhook_endpoint': (o, p, id = uuidv7()) =>
    `insert into platform.webhook_endpoint
       (tenant_id, id, service_client_id, name, url, host, signature_scheme, state_changed_at, created_at, updated_at)
     values ('${o.id}', '${id}', '${p.client}', 'n', 'https://a.example.com/', 'a.example.com', 'v2a', ${AT}, ${AT}, ${AT})`,
  'platform.webhook_subscription': (o, p, id = uuidv7()) =>
    `insert into platform.webhook_subscription (tenant_id, endpoint_id, resource_type, change_type)
     values ('${o.id}', '${p.endpoint}', 'contact', 'x_${id.replace(/[^a-f]/g, '')}')`,
  'platform.webhook_key': (o, p, id = uuidv7()) =>
    `insert into platform.webhook_key (tenant_id, id, endpoint_id, signature_scheme, secret_ref, created_at, retire_at)
     values ('${o.id}', '${id}', '${p.endpoint}', 'v1', 'sec_webhook_key_${id.replaceAll('-', '')}', ${AT}, ${AT})`,
  'platform.webhook_delivery': (o, p) =>
    `insert into platform.webhook_delivery (tenant_id, endpoint_id, kind, next_attempt_at, created_at)
     values ('${o.id}', '${p.endpoint}', 'ping', ${AT}, ${AT})`,
};
const TABLES = Object.keys(INSERTS);

const run = (tenantId: string, text: string) =>
  t.db.withTenant(tenantId, (tx) => sql.raw<{ n: number }>(text).execute(tx.db));
const sqlstate = (tenantId: string, text: string) =>
  run(tenantId, text).then(
    () => 'ok',
    (e: { code?: string }) => e.code ?? String(e),
  );

beforeAll(async () => {
  t = await createTestDb();
  root = await t.raw('postgres');
  for (const [s, name, country] of [
    [A, 'A1M12 Hooks One', 'AE'],
    [B, 'A1M12 Hooks Two', 'IN'],
  ] as const) {
    const tenant = await makeTenant(t.db, name, country);
    s.id = tenant.tenantId;
    s.client = (await registerClient(t.db, tenant)).id;
    for (const table of TABLES) await root.query(INSERTS[table]?.(s, s, s.endpoint) as string);
  }
}, 120_000);
afterAll(async () => t?.dispose());

it('the application may change only what really changes: not whose row it is, what it delivers, or which secret it names', async () => {
  const refused: Record<string, string[]> = {
    'platform.webhook_endpoint': ['tenant_id', 'id', 'service_client_id', 'signature_scheme', 'created_at'],
    'platform.webhook_delivery': ['tenant_id', 'id', 'endpoint_id', 'kind', 'change_entry_id', 'created_at'],
    'platform.webhook_key': ['tenant_id', 'id', 'signature_scheme', 'secret_ref', 'public_key', 'created_at'],
    'platform.webhook_subscription': ['tenant_id', 'endpoint_id', 'resource_type', 'change_type'],
  };
  for (const [table, columns] of Object.entries(refused))
    for (const c of columns)
      expect(await sqlstate(A.id, `update ${table} set ${c} = ${c}`), `${table}.${c}`).toBe('42501');
  // what M12-13 and M12-14 write: a claim, a result, a replay, the health of the endpoint; and a deletion
  for (const text of [
    `update platform.webhook_delivery set state = 'sending', attempts = attempts + 1, lease_until = ${AT}, last_attempt_at = ${AT}`,
    `update platform.webhook_delivery set state = 'dead', lease_until = null, finished_at = ${AT}, last_status = 500,
       last_error = 'http_error', last_duration_ms = 12`,
    `update platform.webhook_delivery set state = 'waiting', finished_at = null, next_attempt_at = ${AT}, replays = replays + 1`,
    `update platform.webhook_endpoint set state = 'failing', state_changed_at = ${AT}, consecutive_failures = 5,
       failing_since = ${AT}, last_success_at = ${AT}, slow_until = ${AT}, next_send_at = ${AT}`,
    `update platform.webhook_endpoint set name = 'n2', row_version = row_version + 1, updated_at = ${AT}`,
  ])
    expect(await sqlstate(A.id, text), text).toBe('ok');
});

describe.each(TABLES)('A1 coverage: %s', (table) => {
  it('row security forced, exactly the standard policy, tenant_id NOT NULL', async () => {
    const r = await root.query(
      `select c.relrowsecurity, c.relforcerowsecurity,
              (select array_agg(p.polname || ' ' || pg_get_expr(p.polqual, p.polrelid)) from pg_policy p
                where p.polrelid = c.oid) as policies,
              (select a.attnotnull from pg_attribute a where a.attrelid = c.oid and a.attname = 'tenant_id') as notnull
         from pg_class c where c.oid = to_regclass($1)`,
      [table],
    );
    expect(r.rows[0]).toEqual({
      relrowsecurity: true,
      relforcerowsecurity: true,
      policies: ['tenant_isolation (tenant_id = platform.current_tenant_id())'],
      notnull: true,
    });
  });

  it("a tenant sees and deletes only its own rows; one for another tenant or on another tenant's parent is refused", async () => {
    const insert = INSERTS[table] as (typeof INSERTS)[string];
    const count = `select count(*)::int as n from ${table}`;
    expect((await run(A.id, count)).rows[0]?.n).toBe(1);
    expect((await run(A.id, `${count} where tenant_id = '${B.id}'`)).rows[0]?.n).toBe(0);
    const none = await t.db.withPlatform((tx) => sql.raw<{ n: number }>(count).execute(tx.db));
    expect(none.rows[0]?.n).toBe(0);
    expect(await sqlstate(A.id, insert(B, B))).toBe('42501');
    expect(await sqlstate(A.id, insert(A, B))).toBe('23503');
    expect(await sqlstate(A.id, insert(A, A))).toBe('ok');
    await run(A.id, `delete from ${table} where tenant_id = '${B.id}'`);
    const b = await root.query(`${count} where tenant_id = $1`, [B.id]);
    expect(b.rows).toEqual([{ n: 1 }]);
  });
});

describe('A1: the delivery of webhooks (M12-13)', () => {
  const clock = new TestClock('2026-12-23T08:00:00Z');
  const [one, two] = [new Receiver(), new Receiver()];
  afterAll(() => {
    one.stop();
    two.stop();
  });

  it("a change goes only to its own clinic's endpoints; a work item that names another clinic's endpoint sends nothing", async () => {
    await Promise.all([one.start(), two.start()]);
    const rig = webhookRig(t, clock, [one, two]);
    const [a, b] = [await rig.side(), await rig.side()];
    const mine = await rig.endpoint(a, one);
    const theirs = await rig.endpoint(b, two);
    await rig.change(a);
    expect(await rig.deliveries(b.tenant, theirs.id)).toEqual([]);
    await t.db.withTenant(b.tenant.tenantId, (tx) =>
      enqueue(tx, rig.registry, clock, {
        kind: WEBHOOK_DELIVER_KIND,
        correlationId: uuidv7(),
        refType: 'webhook_endpoint',
        refId: mine.id,
        orderingKey: `webhook:${mine.id}:0`,
        notBefore: new Date(clock.now().getTime() - 1_000),
      }),
    );
    await rig.pool('c', { concurrency: 1 }).runOnce(); // the other clinic's item is the oldest
    expect(one.hits).toHaveLength(0);
    expect(await rig.deliveries(a.tenant, mine.id)).toMatchObject([{ state: 'waiting', attempts: 0 }]);
    await rig.drain('c');
    expect([one.hits.length, two.hits.length]).toEqual([1, 0]);
  });
});
