// M16-05 part 05a: the secret of a lead source runs through the SAME key code as the outgoing webhooks (platform.webhook_key: reserve,
// bind, rotate, sweep, 24-hour overlap). Criterion of the task: "A new secret works at once and the old one for 24 hours more", plus
// the plan's "stop the old one now" and "deleting leaves no secret". Real PostgreSQL 18, the real sweep on the real work queue, the
// in-memory secret store, the TestClock. Written before the code, from the plan.
//
// ASSUMED INTERFACE (the plan names the file, `src/platform/inbound/lead-sources.ts`, but not the signatures; they follow
// `src/platform/webhooks/endpoints.ts`, where reserveKey, rotateKey, endOverlap and deleteEndpoint live today). If the builder
// names them differently, only the four wrappers under "the commands" below change:
//   createLeadSource(tx, deps, actor, { name, locationId, keyId })      the reserved key becomes current; status `testing`
//   rotateLeadSourceKey(tx, deps, actor, sourceId, keyId)               the reserved key becomes current, the old one ends in 24 hours
//   endLeadSourceOverlap(tx, deps, actor, sourceId)                     the old key ends now
//   removeLeadSource(tx, deps, actor, sourceId)                         status `removed`, every key ends now
// `reserveKey` and `reservationStands` are the existing ones, unchanged.
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { TestClock } from '../src/platform/clock/index.ts';
import { addStaffMember } from '../src/platform/identity/index.ts';
import { uuidv7 } from '../src/platform/ids.ts';
import * as leadSources from '../src/platform/inbound/lead-sources.ts';
import {
  InMemorySecretStore,
  isStored,
  newSecretRef,
  type SecretRef,
  type SecretStore,
} from '../src/platform/secrets/index.ts';
import { registerWebhookKeySweep, reservationStands, reserveKey } from '../src/platform/webhooks/index.ts';
import { newWebhookKey, WEBHOOK_KEY_OVERLAP_MS, WEBHOOK_KEY_PURPOSE } from '../src/platform/webhooks/keys.ts';
import { WorkerPool, WorkRegistry } from '../src/platform/work/index.ts';
import { createTestDb, makeTenant, type TestDb } from './support/db.ts';
import { testKeys } from './support/identity.ts';
import { keyText } from './support/lead-source.ts';
import { registerClient } from './support/service-client.ts';

const HOUR = 3_600_000;
const clock = new TestClock('2026-12-24T09:00:00Z');
const store: SecretStore = new InMemorySecretStore();
const registry = new WorkRegistry();
registerWebhookKeySweep(registry, { clock, secrets: store });
const deps = { clock, registry };
let t: TestDb;
let root: Awaited<ReturnType<TestDb['raw']>>;
let seq = 0;

interface Side {
  tenant: Awaited<ReturnType<typeof makeTenant>>;
  tenantId: string;
  loc: string;
  actor: { kind: 'membership'; id: string; correlationId: string };
}

beforeAll(async () => {
  t = await createTestDb();
  root = await t.raw('postgres');
}, 120_000);
afterAll(async () => t?.dispose());

async function side(): Promise<Side> {
  const tenant = await makeTenant(t.db, `Lead source keys ${++seq}`, 'AE');
  const m = await addStaffMember(t.db, testKeys(), {
    tenantId: tenant.tenantId,
    email: `keys-${seq}@example.invalid`,
  });
  return {
    tenant,
    tenantId: tenant.tenantId,
    loc: tenant.locationIds[0] as string,
    actor: { kind: 'membership', id: m.membershipId, correlationId: uuidv7() },
  };
}

/** A key as the routes make it: a row first (committed), then the secret under the reference the row names. */
async function reserved(s: Side) {
  const key = newWebhookKey('v1');
  const ref = newSecretRef(WEBHOOK_KEY_PURPOSE);
  const id = await t.db.withTenant(s.tenantId, (tx) =>
    reserveKey(tx, deps, { scheme: 'v1', ref, publicKey: null }, s.actor.correlationId),
  );
  await store.putAt(s.tenantId, ref, key.signingKey);
  expect(await t.db.withTenant(s.tenantId, (tx) => reservationStands(tx, id))).toBe(true);
  return { id, ref, value: key.signingKey };
}

// ---- the commands (the only lines that name the new module) ---------------------------------------------------------------
async function create(s: Side, name = `Source ${++seq}`) {
  const k = await reserved(s);
  await t.db.withTenant(s.tenantId, (tx) =>
    leadSources.createLeadSource(tx, deps, s.actor, { name, locationId: s.loc, keyId: k.id }),
  );
  const row = (
    await root.query(
      'select id, public_id, status from inbound.lead_source where tenant_id = $1 and name = $2',
      [s.tenantId, name],
    )
  ).rows[0] as { id: string; public_id: string; status: string };
  return { ...row, key: k };
}
async function rotate(s: Side, sourceId: string) {
  const k = await reserved(s);
  await t.db.withTenant(s.tenantId, (tx) =>
    leadSources.rotateLeadSourceKey(tx, deps, s.actor, sourceId, k.id),
  );
  return k;
}
const stopOld = (s: Side, sourceId: string) =>
  t.db.withTenant(s.tenantId, (tx) => leadSources.endLeadSourceOverlap(tx, deps, s.actor, sourceId));
const remove = (s: Side, sourceId: string) =>
  t.db.withTenant(s.tenantId, (tx) => leadSources.removeLeadSource(tx, deps, s.actor, sourceId));

// ---- what the tests look at -----------------------------------------------------------------------------------------------
const keyRows = async (sourceId: string) =>
  (
    await root.query(
      `select id, secret_ref, retire_at from platform.webhook_key where lead_source_id = $1 order by created_at, id`,
      [sourceId],
    )
  ).rows as { id: string; secret_ref: string; retire_at: Date | null }[];
/** the keys that sign for the source at the platform clock's now: the same test the sweep and the signer use */
const live = async (sourceId: string) =>
  (await keyRows(sourceId)).filter(
    (k) => k.retire_at === null || k.retire_at.getTime() > clock.now().getTime(),
  );
const held = (ref: string) => isStored(store, ref as SecretRef);
async function sweep() {
  const pool = new WorkerPool(t.db, registry, clock, {
    pool: 'b',
    workerId: 'lead-source-sweep',
    concurrency: 1,
    random: () => 0.99,
  });
  for (let i = 0; i < 20; i++) if ((await pool.runOnce()).length === 0) return;
}

/**
 * The control: an outgoing webhook endpoint with its own current v2a key and secret, in the same business. Whatever a source does
 * (rotate, stop the old key, be removed, be swept) must leave this key row, its end (none) and its secret as they are.
 */
async function outgoing(s: Side) {
  const client = await registerClient(t.db, s.tenant);
  const endpoint = uuidv7();
  const at = "'2026-12-24T09:00:00Z'";
  await root.query(
    `insert into platform.webhook_endpoint
       (tenant_id, id, service_client_id, name, url, host, signature_scheme, state_changed_at, created_at, updated_at)
     values ('${s.tenantId}', '${endpoint}', '${client.id}', 'control', 'https://control.example.com/', 'control.example.com', 'v2a', ${at}, ${at}, ${at})`,
  );
  const key = newWebhookKey('v2a');
  const id = uuidv7();
  const ref = `sec_webhook_key_${id.replaceAll('-', '')}`;
  await root.query(
    keyText(s.tenantId, { id, endpoint, scheme: 'v2a', publicKey: key.publicKey, retireAt: null }),
  );
  await store.putAt(s.tenantId, ref as SecretRef, key.signingKey);
  return { id, ref };
}
/** the control key is as it was: its row, current (no end), and its secret in the store */
async function controlStands(c: { id: string; ref: string }) {
  const row = await root.query('select retire_at, endpoint_id from platform.webhook_key where id = $1', [
    c.id,
  ]);
  expect(row.rows, 'the key of the outgoing endpoint').toHaveLength(1);
  expect(row.rows[0].retire_at).toBeNull();
  expect(row.rows[0].endpoint_id).not.toBeNull();
  expect(await held(c.ref), 'the secret of the outgoing endpoint').toBe(true);
}

describe('a new lead source and its first secret', () => {
  it('starts in testing with one current v1 key whose secret is in the store, and the row names no secret value', async () => {
    const s = await side();
    const src = await create(s);
    expect(src.status).toBe('testing');
    expect(src.public_id).toMatch(/^[A-Za-z0-9_-]{32}$/);
    const rows = await keyRows(src.id);
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({ id: src.key.id, retire_at: null });
    expect(await held(src.key.ref)).toBe(true);
    const scheme = await root.query(
      'select signature_scheme, public_key, endpoint_id from platform.webhook_key where id = $1',
      [src.key.id],
    );
    expect(scheme.rows[0]).toEqual({ signature_scheme: 'v1', public_key: null, endpoint_id: null });
  });

  it('two sources have each their own salt for the duplicate key (the plan: a random salt per source, never a plain hash)', async () => {
    const s = await side();
    const [one, two] = [await create(s), await create(s)];
    const cols = (
      await root.query(
        `select column_name from information_schema.columns
          where table_schema = 'inbound' and table_name = 'lead_source' and column_name ilike '%salt%'`,
      )
    ).rows as { column_name: string }[];
    expect(cols.length, 'inbound.lead_source needs a column named like *salt*').toBeGreaterThanOrEqual(1);
    const col = cols[0]?.column_name as string;
    const vals = (
      await root.query(`select ${col}::text as v from inbound.lead_source where id = any($1)`, [
        [one.id, two.id],
      ])
    ).rows.map((r: { v: string | null }) => r.v);
    expect(vals.every((v) => v !== null && v.length >= 16)).toBe(true);
    expect(new Set(vals).size).toBe(2);
  });
});

describe('a new secret works at once, the old one for 24 hours more', () => {
  it('both sign at the moment of the rotation, the old one until its 24 hours are over, then it and its secret are gone; the new one stays', async () => {
    const s = await side();
    const control = await outgoing(s);
    const src = await create(s);
    const start = clock.now().getTime();
    const fresh = await rotate(s, src.id);
    const rows = await keyRows(src.id);
    expect(rows.map((k) => k.id)).toEqual([src.key.id, fresh.id]);
    expect(rows[0]?.retire_at?.getTime()).toBe(start + WEBHOOK_KEY_OVERLAP_MS);
    expect(rows[1]?.retire_at).toBeNull();
    expect((await live(src.id)).map((k) => k.id).sort()).toEqual([src.key.id, fresh.id].sort());

    clock.advance(24 * HOUR - 1000);
    await sweep();
    expect(await held(src.key.ref)).toBe(true);
    expect((await live(src.id)).map((k) => k.id)).toContain(src.key.id);
    clock.advance(1000);
    expect((await live(src.id)).map((k) => k.id)).toEqual([fresh.id]); // over at that moment, swept or not
    await sweep();
    expect(await held(src.key.ref)).toBe(false);
    expect(await held(fresh.ref)).toBe(true);
    expect((await keyRows(src.id)).map((k) => k.id)).toEqual([fresh.id]);
    await controlStands(control);
  });

  it('"stop the old one now" ends it at once, without waiting for the clock; the next rotation is free again', async () => {
    const s = await side();
    const control = await outgoing(s);
    const src = await create(s);
    const fresh = await rotate(s, src.id);
    expect(await live(src.id)).toHaveLength(2);
    await stopOld(s, src.id);
    expect((await live(src.id)).map((k) => k.id)).toEqual([fresh.id]);
    await sweep();
    expect(await held(src.key.ref)).toBe(false);
    expect(await held(fresh.ref)).toBe(true);
    const third = await rotate(s, src.id);
    expect((await live(src.id)).map((k) => k.id).sort()).toEqual([fresh.id, third.id].sort());
    // with no old key to stop, stopping changes nothing
    await stopOld(s, src.id);
    await stopOld(s, src.id);
    expect((await live(src.id)).map((k) => k.id)).toEqual([third.id]);
    await sweep();
    await controlStands(control);
  });

  it('no second rotation while the replaced key is still valid (two old keys would be two secrets that may have leaked); stopping the old one frees it', async () => {
    const s = await side();
    const src = await create(s);
    const first = await rotate(s, src.id);
    const before = await keyRows(src.id);
    await expect(rotate(s, src.id)).rejects.toThrow();
    // the refused rotation changed nothing that signs: the same two keys, the old one still ending at 24 hours
    expect((await live(src.id)).map((k) => k.id).sort()).toEqual([src.key.id, first.id].sort());
    expect((await keyRows(src.id)).filter((k) => k.retire_at !== null).map((k) => k.id)).toEqual(
      before.filter((k) => k.retire_at !== null).map((k) => k.id),
    );
    await stopOld(s, src.id);
    await expect(rotate(s, src.id)).resolves.toBeDefined();
  });

  it('a replaced key of one source is swept alone: another source\u2019s key and its secret stay', async () => {
    const s = await side();
    const a = await create(s);
    const b = await create(s);
    await rotate(s, a.id);
    clock.advance(24 * HOUR + 1000);
    await sweep();
    // only the replaced key of A went; B is untouched (its one key has no end)
    expect(await held(a.key.ref)).toBe(false);
    expect((await live(b.id)).map((k) => k.id)).toEqual([b.key.id]);
    expect(await held(b.key.ref)).toBe(true);
  });
});

describe('isolation: another business\u2019s source and its keys', () => {
  it('a rotation, a stop and a removal named by tenant A for tenant B\u2019s source change nothing in B; tenant B can do the same to its own source', async () => {
    const a = await side();
    const b = await side();
    const mine = await create(a);
    const theirs = await create(b);
    const attempt = async (fn: () => Promise<unknown>) => {
      await fn().catch(() => undefined); // a refusal may be an error or "not found": the state tells which
    };
    const before = await keyRows(theirs.id);
    const stray = await reserved(a);
    await attempt(() =>
      t.db.withTenant(a.tenantId, (tx) =>
        leadSources.rotateLeadSourceKey(tx, deps, a.actor, theirs.id, stray.id),
      ),
    );
    await attempt(() => stopOld(a, theirs.id));
    await attempt(() => remove(a, theirs.id));
    expect(await keyRows(theirs.id)).toEqual(before);
    expect(
      (await root.query('select status from inbound.lead_source where id = $1', [theirs.id])).rows[0].status,
    ).toBe('testing');
    expect((await live(theirs.id)).map((k) => k.id)).toEqual([theirs.key.id]);
    // A's own source and key are as they were, and the stray reserved key names no source of anyone
    expect((await live(mine.id)).map((k) => k.id)).toEqual([mine.key.id]);
    expect(
      (await root.query('select lead_source_id from platform.webhook_key where id = $1', [stray.id])).rows[0]
        .lead_source_id,
    ).toBeNull();
    // control: B, the owner, may
    const fresh = await rotate(b, theirs.id);
    expect((await live(theirs.id)).map((k) => k.id).sort()).toEqual([theirs.key.id, fresh.id].sort());
  });
});

describe('removing a source', () => {
  it('ends every key at once (also a replaced one), and the sweep leaves no key row and no secret; the other source keeps its own', async () => {
    const s = await side();
    const control = await outgoing(s);
    const gone = await create(s);
    const stays = await create(s);
    const fresh = await rotate(s, gone.id);
    await remove(s, gone.id);
    expect(await live(gone.id)).toEqual([]);
    expect(
      (await root.query('select status from inbound.lead_source where id = $1', [gone.id])).rows[0].status,
    ).toBe('removed');
    await sweep();
    expect(await keyRows(gone.id)).toEqual([]);
    expect([await held(gone.key.ref), await held(fresh.ref)]).toEqual([false, false]);
    expect((await live(stays.id)).map((k) => k.id)).toEqual([stays.key.id]);
    expect(await held(stays.key.ref)).toBe(true);
    await controlStands(control);
  });
});

describe('what is written down', () => {
  it('no secret value, secret reference or public id is in an audit entry, and no secret value is in any table; each step left an entry', async () => {
    const s = await side();
    const src = await create(s);
    const fresh = await rotate(s, src.id);
    await stopOld(s, src.id);
    const audit = (
      await root.query(
        `select action, data::text as data, entity_id::text as entity_id from platform.audit_log
          where tenant_id = $1 and (action like '%lead_source%' or entity_type like '%lead_source%') order by id`,
        [s.tenantId],
      )
    ).rows as { action: string; data: string; entity_id: string }[];
    expect(audit.length, JSON.stringify(audit.map((a) => a.action))).toBeGreaterThanOrEqual(3);
    const text = JSON.stringify(audit);
    for (const secret of [src.key.value, fresh.value, src.key.ref, fresh.ref, src.public_id])
      expect(text, 'the audit log').not.toContain(secret);
    // the whole database: the secret value is nowhere (the store holds it); the references are only in webhook_key
    const tables = (
      await root.query(
        `select format('%I.%I', schemaname, tablename) as name from pg_tables
          where schemaname not in ('pg_catalog', 'information_schema')`,
      )
    ).rows as { name: string }[];
    for (const { name } of tables) {
      const all = (await root.query(`select coalesce(string_agg(x::text, E'\\n'), '') as v from ${name} x`))
        .rows[0].v as string;
      expect(all.includes(src.key.value), name).toBe(false);
      expect(all.includes(fresh.value), name).toBe(false);
    }
  });

  it('an unused reserved key for a source that never got saved is swept after its hour, with its secret (no secret without a row)', async () => {
    const s = await side();
    const stray = await reserved(s);
    clock.advance(HOUR + 1000);
    await sweep();
    expect(await held(stray.ref)).toBe(false);
    expect((await root.query('select 1 from platform.webhook_key where id = $1', [stray.id])).rows).toEqual(
      [],
    );
  });
});
