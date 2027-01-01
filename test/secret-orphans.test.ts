// M15 C1 review and re-audit: a `put` whose create AWS finishes after the deadline, or whose process stops before the row is
// written, leaves a secret nobody knows. The store removes it at once when it can; the daily check only REPORTS what is left (a
// count, never a name); the operator's command removes it after a look, with a recovery window. Nothing here ever touches a
// secret a row names, another tenant's, another deployment's, or anything when the catalogue has an unknown reference column.
// Real PostgreSQL 18, the AWS store over the local fake, made-up values and keys only.
import { randomUUID } from 'node:crypto';
import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { ORPHAN_MIN_AGE_MS, secretOrphans } from '../src/app/secret-orphans.ts';
import {
  KNOWN_SECRET_PURPOSES,
  liveSecretReferenceColumns,
  SECRET_MADE_ACTIONS,
  SECRET_REFERENCE_COLUMNS,
  secretReferenceCensus,
} from '../src/app/secret-references.ts';
import { secretStoreStartCheck } from '../src/app/secret-store-check.ts';
import { AD_CONNECTION_SECRET_PURPOSE } from '../src/modules/adresult/index.ts';
import { TestClock } from '../src/platform/clock/index.ts';
import type { TenantTx } from '../src/platform/db/index.ts';
import { uuidv7 } from '../src/platform/ids.ts';
import { createLogger } from '../src/platform/log/index.ts';
import { buildRuntime } from '../src/platform/runtime/index.ts';
import { AwsSecretStore, DEPLOYMENT_TAG, TENANT_TAG } from '../src/platform/secrets/aws.ts';
import { InMemorySecretStore, newSecretRef, SecretError } from '../src/platform/secrets/index.ts';
import {
  ensureSecretOrphanSweep,
  ORPHAN_GRACE_MS,
  SECRET_ORPHANS_KIND,
  secretOrphansKind,
} from '../src/platform/secrets/orphans.ts';
import { removeWebhookKey } from '../src/platform/webhooks/sweep.ts';
import { WorkerPool } from '../src/platform/work/index.ts';
import { insertConnection } from './support/ad-connection.ts';
import { createTestDb, makeTenant, type TestDb } from './support/db.ts';
import { FAKE_CREDENTIALS, FakeAws } from './support/fake-aws.ts';

const D = 'crm-test';
const DAY = 86_400_000;
const clock = new TestClock('2026-12-26T09:00:00Z');
const runtime = buildRuntime(clock);
const lines: Record<string, unknown>[] = [];
const logger = createLogger({
  clock,
  destination: { write: (l: string) => lines.push(JSON.parse(l)) > 0 } as never,
});
let t: TestDb;
let root: Awaited<ReturnType<TestDb['raw']>>;
let fake: FakeAws;
let store: AwsSecretStore;

beforeAll(async () => {
  process.env.AWS_EC2_METADATA_DISABLED = 'true';
  process.env.AWS_CONFIG_FILE = '/nonexistent/crm-test-aws-config';
  process.env.AWS_SHARED_CREDENTIALS_FILE = '/nonexistent/crm-test-aws-credentials';
  for (const k of [
    'AWS_PROFILE',
    'AWS_ACCESS_KEY_ID',
    'AWS_SECRET_ACCESS_KEY',
    'AWS_SESSION_TOKEN',
    'AWS_ENDPOINT_URL',
  ])
    delete process.env[k];
  t = await createTestDb();
  root = await t.raw('postgres');
  fake = await new FakeAws().start();
  fake.now = () => clock.now();
  store = new AwsSecretStore({
    region: 'ap-south-1',
    deployment: D,
    endpoint: fake.endpoint,
    credentials: FAKE_CREDENTIALS,
    timing: { callMs: 500, connectMs: 300, idleMs: 2_000, attempts: 1 },
  });
  runtime.registry.register(secretOrphansKind({ secrets: store, census: secretReferenceCensus, logger }));
}, 90_000);
afterAll(async () => {
  await fake?.stop();
  await t?.dispose();
});

/** The day's check for one tenant, run to its end in pool d. Answers the warn lines it wrote. */
async function report(tenantId: string): Promise<Record<string, unknown>[]> {
  lines.length = 0;
  await t.db.withTenant(tenantId, (tx) => ensureSecretOrphanSweep(tx, runtime.registry, clock, uuidv7()));
  for (let i = 0; i < 10; i++) {
    const done = await new WorkerPool(t.db, runtime.registry, clock, {
      pool: 'd',
      workerId: 'orphans',
      concurrency: 2,
    }).runOnce();
    if (done.length === 0) return lines.filter((l) => l.level === 'warn' && l.tenant_id === tenantId);
  }
  throw new Error('queue did not drain');
}
const command = (tenantId: string, deleteCount?: number) =>
  secretOrphans(
    { db: t.db, secrets: store, clock },
    { tenantId, operator: 'ops.handle', ticket: 'OPS-1501', correlationId: uuidv7(), deleteCount },
  );
const put = (tenantId: string, ref: string, createdAt: Date, deployment = D) =>
  fake.secrets.set(ref, {
    name: ref,
    value: 'synthetic',
    tags: [
      { Key: TENANT_TAG, Value: tenantId },
      { Key: DEPLOYMENT_TAG, Value: deployment },
    ],
    kmsKeyId: undefined,
    deleted: false,
    createdAt,
  });
const untouched = (ref: string) => fake.secrets.get(ref)?.deleted === false;
/** an audit entry of the business at a time of the test clock: id and time as the database would make them then */
const audited = (tenantId: string, at: Date, action: string, actorType = 'membership') =>
  root.query(
    `insert into platform.audit_log (tenant_id, id, at, actor_type, action, correlation_id)
     values ($1, uuidv7($2::timestamptz - clock_timestamp()), $2, $3, $4, gen_random_uuid())`,
    [tenantId, at, actorType, action],
  );
const WHATSAPP_CONNECT = 'integration.whatsapp.connect_requested';
const PAGE_CONNECT = 'integration.lead_ads.page_connect_requested';

/**
 * One row naming a fresh reference in each listed column (as root, triggers off for the two that need a route). A column added to
 * SECRET_REFERENCE_COLUMNS gets its line here; the test above fails until it has one.
 */
/** the operator a platform key row names (session_replication_role = replica skips the foreign key; any uuid will do) */
const PLATFORM_KEY_OPERATOR = '0193f1a0-0000-7000-8000-00000000f17a';

async function oneRowInEachColumn(tenantId: string): Promise<Record<string, string>> {
  const ref = () => newSecretRef('test');
  const r: Record<string, string> = {};
  const n = randomUUID().slice(0, 8);
  const rows: Record<string, (x: string) => [string, unknown[]]> = {
    'adresult.connection.secret_ref': () => ['', []], // insertConnection below
    'adresult.google_sign_in.secret_ref': (x) => [
      `insert into adresult.google_sign_in (tenant_id, id, state_hash, member_id, session_ref, expires_at, used_at, created_at, secret_ref)
       values ($1, $2, $3, $4, $3, now() + interval '5 minutes', now(), now(), $5)`,
      [tenantId, randomUUID(), Buffer.alloc(32, 7), randomUUID(), x],
    ],
    // M15-IX group C: a business's own AI key (the membership it names: any uuid, the foreign key is skipped)
    'ai.provider_key.secret_ref': (x) => [
      `insert into ai.provider_key (tenant_id, provider, secret_ref, key_last4, disclosure_accepted_by, disclosure_accepted_at,
         status, created_at, changed_at, changed_by)
       values ($1, 'openai', $2, 'wxyz', $3, now(), 'ok', now(), now(), $3)`,
      [tenantId, x, randomUUID()],
    ],
    'inbound.connection_request.secret_ref': (x) => [
      `insert into inbound.connection_request (tenant_id, kind, idempotency_key, secret_ref, provider_account_id, provider_channel_id, created_at, updated_at)
       values ($1, 'connect', $2, $3, 'acct', 'chan', now(), now())`,
      [tenantId, randomUUID(), x],
    ],
    'inbound.meta_page_connection.secret_ref': (x) => [
      `insert into inbound.meta_page_connection (tenant_id, route_id, page_id, page_name, secret_ref) values ($1, $2, $3, 'Synthetic', $4)`,
      [tenantId, randomUUID(), `1800${n.replace(/\D/g, '')}1`, x],
    ],
    'inbound.meta_page_request.secret_ref': (x) => [
      `insert into inbound.meta_page_request (tenant_id, kind, idempotency_key, secret_ref, page_id, page_name, created_at, updated_at)
       values ($1, 'connect', $2, $3, '18009', 'Synthetic', now(), now())`,
      [tenantId, randomUUID(), x],
    ],
    'inbound.whatsapp_connection.secret_ref': (x) => [
      `insert into inbound.whatsapp_connection (tenant_id, id, route_id, phone_number_id, display_phone, waba_id, provider, secret_ref,
         provider_account_id, provider_channel_id, webhook_token_digest)
       values ($1, $2, $3, $4, '+12025550100', 'waba', 'gallabox', $5, 'acc', $6, $7)`,
      [tenantId, randomUUID(), randomUUID(), `pn${n}`, x, `chan${n}`, '0'.repeat(56) + n],
    ],
    // M17-20: no business column (the platform's own keys); the operator row it names is made first
    'platform.platform_key.secret_ref': (x) => [
      `insert into platform.platform_key (name, secret_ref, created_at, changed_at, changed_by)
       values ($1, $2, now(), now(), $3)`,
      [`key_${n.replace(/[^a-z0-9]/g, 'a')}`, x, PLATFORM_KEY_OPERATOR],
    ],
    'platform.unite_connection.credential_ref': (x) => [
      `insert into platform.unite_connection (tenant_id, name, credential_ref) values ($1, $2, $3)`,
      [tenantId, `Unite ${n}`, x],
    ],
    'platform.webhook_key.secret_ref': (x) => [
      `insert into platform.webhook_key (tenant_id, id, signature_scheme, secret_ref, created_at, retire_at)
       values ($1, $2, 'v1', $3, now(), now())`,
      [tenantId, randomUUID(), x],
    ],
  };
  r['adresult.connection.secret_ref'] = (await insertConnection(root, tenantId, { status: 'active' }))
    .secretRef as string;
  await root.query('begin');
  await root.query("set local session_replication_role = 'replica'");
  for (const [column, make] of Object.entries(rows)) {
    if (column === 'adresult.connection.secret_ref') continue;
    const x =
      column === 'platform.webhook_key.secret_ref'
        ? newSecretRef('webhook_key')
        : column === 'adresult.google_sign_in.secret_ref'
          ? newSecretRef('google_ads_pick')
          : column === 'ai.provider_key.secret_ref'
            ? newSecretRef('ai_provider_key')
            : ref();
    const [text, values] = make(x);
    await root.query(text, values);
    r[column] = x;
  }
  await root.query('commit');
  return r;
}

describe('a put whose create lands after the deadline', () => {
  it('answers unavailable; the daily check counts the secret AWS made afterwards and never deletes it; the command removes it with a recovery window', async () => {
    const { tenantId } = await makeTenant(t.db, 'Orphan late create', 'AE');
    // the business's connection of today: this database is as new as its secrets
    await insertConnection(root, tenantId, { status: 'active', createdAt: clock.now() });
    await audited(tenantId, new Date(clock.now().getTime() + 3_600_000), WHATSAPP_CONNECT); // this database knows that day
    fake.fail('CreateSecret', 1, 1_000); // AWS answers after 1 s, and does create the secret
    const code = await store.put(tenantId, 'gallabox_keys', 'synthetic-pair').then(
      () => 'no error',
      (e: unknown) => (e instanceof SecretError ? e.code : String(e)),
    );
    expect(code).toBe('unavailable');
    expect(fake.count('DeleteSecret')).toBeGreaterThanOrEqual(1); // the try at once, too early here
    for (let i = 0; i < 60 && [...fake.secrets.values()].every((s) => s.tags[0]?.Value !== tenantId); i++)
      await new Promise((r) => setTimeout(r, 50));
    const orphan = [...fake.secrets.values()].find((s) => s.tags[0]?.Value === tenantId)?.name as string;
    expect(orphan).toBeDefined();

    expect(await report(tenantId)).toEqual([]); // too young yet
    clock.advance(25 * 3_600_000); // the next day's check; by then far older than the grace
    expect(25 * 3_600_000).toBeGreaterThan(ORPHAN_GRACE_MS);
    const said = await report(tenantId);
    expect(said.map((l) => [l.event, l.reason_code, l.count])).toEqual([
      ['secrets.orphans_found', 'secret_orphans_found', 1],
    ]);
    expect(JSON.stringify(said)).not.toContain('sec_');
    expect(untouched(orphan)).toBe(true); // a report only

    // the command: younger than 7 days is never removable
    expect(await command(tenantId)).toMatchObject({ outcome: 'listed', removable: [] });
    clock.advance(7 * DAY);
    expect(7 * DAY).toBe(ORPHAN_MIN_AGE_MS);
    const listed = await command(tenantId);
    expect(listed).toMatchObject({ outcome: 'listed', deleted: 0 });
    expect(listed.outcome === 'listed' && listed.removable.map((r) => r.ref)).toEqual([orphan]);
    expect(untouched(orphan)).toBe(true); // a list changes nothing
    expect(await command(tenantId, 2)).toEqual({
      outcome: 'refused',
      reason: 'count_mismatch',
      removable: 1,
    });
    expect(untouched(orphan)).toBe(true);
    expect(await command(tenantId, 1)).toMatchObject({ outcome: 'deleted', deleted: 1 });
    expect(fake.secrets.get(orphan)).toMatchObject({ deleted: true, recoveryDays: 7 });
    const entries = await root.query(
      "select action, data from platform.audit_log where tenant_id = $1 and action like 'secrets.orphans_%' order by id",
      [tenantId],
    );
    // one row before (what is planned), one after (what was really deleted)
    expect(entries.rows.map((r) => [r.action, r.data.count])).toEqual([
      ['secrets.orphans_removal_started', 1],
      ['secrets.orphans_removed', 1],
    ]);
    expect(entries.rows[0].data).toMatchObject({
      recovery_days: 7,
      operator: 'ops.handle',
      ticket: 'OPS-1501',
    });
    expect(entries.rows[1].data).toMatchObject({ planned: 1, operator: 'ops.handle', ticket: 'OPS-1501' });
    expect(JSON.stringify(entries.rows)).not.toContain('sec_');
  });
});

describe('a process that stopped between the create and its row', () => {
  it("the check counts and the command removes only the tenant's old secret of a known purpose that no row names", async () => {
    const { tenantId } = await makeTenant(t.db, 'Orphan stopped', 'AE');
    const { tenantId: other } = await makeTenant(t.db, 'Orphan other', 'AE');
    const old = new Date(clock.now().getTime() - 8 * DAY);
    const orphan = newSecretRef('meta_page_token');
    put(tenantId, orphan, old); // created, then the process stopped: no row names it
    await audited(tenantId, new Date(old.getTime() + 3_600_000), PAGE_CONNECT);
    const young = newSecretRef('meta_page_token');
    put(tenantId, young, new Date(clock.now().getTime() - DAY)); // counted, not yet removable
    const strange = newSecretRef('made_by_hand');
    put(tenantId, strange, old); // a purpose this program does not make
    const inUse = await insertConnection(root, tenantId, { status: 'active', createdAt: clock.now() });
    put(tenantId, inUse.secretRef as string, old);
    const theirs = newSecretRef('meta_page_token');
    put(other, theirs, old);
    const otherDeployment = newSecretRef('meta_page_token');
    put(tenantId, otherDeployment, old, 'crm-other'); // a restored copy's, or production's seen from a copy

    expect((await report(tenantId)).map((l) => [l.event, l.count])).toEqual([['secrets.orphans_found', 3]]);
    const r = await command(tenantId);
    expect(r).toMatchObject({ outcome: 'listed', unknownPurpose: 1 });
    expect(r.outcome === 'listed' && r.removable.map((x) => x.ref)).toEqual([orphan]);
    expect(await command(tenantId, 1)).toMatchObject({ outcome: 'deleted', deleted: 1 });
    expect(fake.secrets.get(orphan)?.deleted).toBe(true);
    for (const kept of [young, strange, inUse.secretRef as string, theirs, otherDeployment])
      expect(untouched(kept), kept.slice(0, 20)).toBe(true);
    // once a day: a second arm the same day queues nothing
    expect(
      await t.db.withTenant(tenantId, (tx) => ensureSecretOrphanSweep(tx, runtime.registry, clock, uuidv7())),
    ).toBe(false);
    const items = await root.query(
      'select state from platform.work_item where tenant_id = $1 and kind = $2',
      [tenantId, SECRET_ORPHANS_KIND],
    );
    expect(items.rows.map((x) => x.state)).toEqual(['done']);
  });

  it('a store that does not answer is an error that is tried again', async () => {
    const { tenantId } = await makeTenant(t.db, 'Orphan store down', 'AE');
    const orphan = newSecretRef('gallabox_keys');
    put(tenantId, orphan, new Date(clock.now().getTime() - 8 * DAY));
    fake.fail('ListSecrets', 1, { status: 500, code: 'InternalServiceError' });
    expect(await report(tenantId)).toEqual([]);
    expect(untouched(orphan)).toBe(true);
    const items = await root.query(
      'select state from platform.work_item where tenant_id = $1 and kind = $2',
      [tenantId, SECRET_ORPHANS_KIND],
    );
    expect(items.rows.map((x) => x.state)).toEqual(['ready']); // retried later
  });
});

describe('a copy restored from an older backup: decided per secret, from the audit entries of that day', () => {
  it('a copy with logins, system and operator rows in the 24 hours after a secret: kept and never deleted; a real orphan goes on', async () => {
    const { tenantId } = await makeTenant(t.db, 'Orphan restored copy', 'AE');
    const backupAt = new Date(clock.now().getTime() - 10 * DAY); // the copy knows nothing of the business after this
    const inHole = newSecretRef('meta_page_token'); // production made it after the backup; production's row names it
    const inHoleAt = new Date(clock.now().getTime() - 9 * DAY);
    put(tenantId, inHole, inHoleAt);
    // what the copy writes itself in that day: a login, a system row, an operator's restore step (even of a connect action)
    await audited(tenantId, new Date(inHoleAt.getTime() + 3_600_000), 'session.signed_in');
    await audited(tenantId, new Date(inHoleAt.getTime() + 2 * 3_600_000), 'tenant.restore_step', 'system');
    await audited(tenantId, new Date(inHoleAt.getTime() + 3 * 3_600_000), PAGE_CONNECT, 'operator');
    const real = newSecretRef('meta_page_token'); // made before the backup in a connect that then failed: a true orphan
    const realAt = new Date(backupAt.getTime() - 2 * DAY);
    put(tenantId, real, realAt);
    await audited(tenantId, new Date(realAt.getTime() + 3_600_000), PAGE_CONNECT, 'service_client');
    const listed = await command(tenantId);
    expect(listed).toMatchObject({ outcome: 'listed', keptUnknownDay: 1, unknownPurpose: 0 });
    expect(listed.outcome === 'listed' && listed.removable.map((r) => r.ref)).toEqual([real]);
    expect(await command(tenantId, 1)).toMatchObject({ outcome: 'deleted', deleted: 1, keptUnknownDay: 1 });
    expect(untouched(inHole)).toBe(true);
    expect(fake.secrets.get(real)).toMatchObject({ deleted: true, recoveryDays: 7 });
    const started = await root.query(
      "select data from platform.audit_log where tenant_id = $1 and action = 'secrets.orphans_removal_started'",
      [tenantId],
    );
    expect(started.rows[0].data).toMatchObject({ count: 1, unknown_day_kept: 1 });
  });

  it("a failed connect followed by a good one the same day: the failed one's secret is offered", async () => {
    const { tenantId } = await makeTenant(t.db, 'Orphan quiet business', 'AE');
    const madeAt = new Date(clock.now().getTime() - 40 * DAY); // nothing else has happened since
    const orphan = newSecretRef('gallabox_keys'); // the failed connect: its secret stayed, its audit row was rolled back
    put(tenantId, orphan, madeAt);
    await audited(tenantId, new Date(madeAt.getTime() + 5 * 3_600_000), WHATSAPP_CONNECT); // the good one
    const listed = await command(tenantId);
    expect(listed).toMatchObject({ outcome: 'listed', keptUnknownDay: 0 });
    expect(listed.outcome === 'listed' && listed.removable.map((r) => r.ref)).toEqual([orphan]);
    expect(await command(tenantId, 1)).toMatchObject({ outcome: 'deleted', deleted: 1 });
  });
});

describe('a Google pick (a row that lives 30 minutes; its secret is removed before the row empties)', () => {
  it('while the row names the secret it is no orphan; once removed, the start check passes over it', async () => {
    const { tenantId } = await makeTenant(t.db, 'Orphan google pick', 'AE');
    const pickRef = newSecretRef('google_ads_pick');
    const madeAt = new Date(clock.now().getTime() - 8 * DAY); // older than every limit, and its day is known
    put(tenantId, pickRef, madeAt);
    await audited(tenantId, new Date(madeAt.getTime() + 3_600_000), 'ad_result_connection.connected');
    const pickId = randomUUID();
    await root.query(
      `insert into adresult.google_sign_in (tenant_id, id, state_hash, member_id, session_ref, expires_at, used_at, created_at, secret_ref)
       values ($1, $2, $3, $4, $3, now() + interval '5 minutes', now(), now(), $5)`,
      [tenantId, pickId, Buffer.alloc(32, 9), randomUUID(), pickRef],
    );
    expect(await command(tenantId)).toMatchObject({ outcome: 'listed', removable: [], keptUnknownDay: 0 });
    expect(untouched(pickRef)).toBe(true);
    // the end of the pick: the secret first (gone), the reference after it; the start check skips a removed one and goes on
    const ours = (await insertConnection(root, tenantId, { status: 'active' })).secretRef as string;
    lines.length = 0;
    const r = await secretStoreStartCheck(
      t.db,
      {
        deployment: D,
        deploymentOf: async (ref: string) => (ref === ours ? D : undefined), // the pick's secret: not there any more
      },
      logger,
      { refs: 10_000 },
    );
    expect(r).toMatchObject({ ours: 1, others: 0 });
    expect(r.refuse).toBeUndefined();
    await root.query('update adresult.google_sign_in set secret_ref = null where id = $1', [pickId]);
  });
});

describe('a secret that exists with another deployment\'s or business\'s tag is never "already gone"', () => {
  it('the webhook key removal stops with the code and keeps its row', async () => {
    const { tenantId } = await makeTenant(t.db, 'Orphan foreign key', 'AE');
    const ref = newSecretRef('webhook_key');
    put(tenantId, ref, clock.now(), 'crm-other');
    const id = randomUUID();
    await root.query(
      `insert into platform.webhook_key (tenant_id, id, signature_scheme, secret_ref, created_at, retire_at)
       values ($1, $2, 'v1', $3, now(), now())`,
      [tenantId, id, ref],
    );
    const inTenant = <T>(fn: (tx: TenantTx) => Promise<T>) => t.db.withTenant(tenantId, fn);
    await expect(removeWebhookKey(store, { id, secret_ref: ref }, inTenant, tenantId)).rejects.toMatchObject({
      code: 'secret_of_other_deployment',
    });
    expect((await root.query('select 1 from platform.webhook_key where id = $1', [id])).rows).toHaveLength(1);
    expect(untouched(ref)).toBe(true);
    // the same with another business's secret (the memory store too)
    const { tenantId: other } = await makeTenant(t.db, 'Orphan foreign business', 'AE');
    const mem = new InMemorySecretStore();
    const theirs = await mem.put(other, 'webhook_key', 'synthetic');
    const id2 = randomUUID();
    await root.query(
      `insert into platform.webhook_key (tenant_id, id, signature_scheme, secret_ref, created_at, retire_at)
       values ($1, $2, 'v1', $3, now(), now())`,
      [tenantId, id2, theirs],
    );
    await expect(
      removeWebhookKey(mem, { id: id2, secret_ref: theirs }, inTenant, tenantId),
    ).rejects.toMatchObject({
      code: 'secret_of_other_business',
    });
    expect((await root.query('select 1 from platform.webhook_key where id = $1', [id2])).rows).toHaveLength(
      1,
    );
    expect(mem.size).toBe(1);
  });
});

describe('the start check of the deployment id', () => {
  const stub = (tags: Map<string, string | null>) => ({
    deployment: D,
    deploymentOf: async (ref: string) => tags.get(ref),
  });
  /** a reference in use of the business in the webhook-key column (the census reads every column) */
  const webhookKey = async (tenantId: string) => {
    const ref = newSecretRef('webhook_key');
    await root.query(
      `insert into platform.webhook_key (tenant_id, id, signature_scheme, secret_ref, created_at, retire_at)
       values ($1, $2, 'v1', $3, now(), now() + interval '30 days')`,
      [tenantId, randomUUID(), ref],
    );
    return ref;
  };
  it('refuses only when it finished and found 3 others and none of ours; one of ours anywhere starts; a mix alarms', async () => {
    const { tenantId } = await makeTenant(t.db, 'Orphan start check', 'AE');
    const a = (await insertConnection(root, tenantId, { status: 'active' })).secretRef as string;
    const b = (await insertConnection(root, tenantId, { status: 'active', platform: 'google' }))
      .secretRef as string;
    const c = await webhookKey(tenantId);
    const check = (tags: Map<string, string | null>) => {
      lines.length = 0;
      return secretStoreStartCheck(t.db, stub(tags), logger, { refs: 10_000 }); // earlier tests' businesses come first
    };
    const three = await check(
      new Map([
        [a, 'crm-other'],
        [b, 'crm-other'],
        [c, 'crm-other'],
      ]),
    );
    expect(three.refuse).toMatch(/CRM_DEPLOYMENT_ID/);
    expect(three.refuse).not.toContain('crm-other');
    expect(three).toMatchObject({ ours: 0, others: 3, incomplete: false });
    // two others and one of ours, in any order: starts
    for (const ours of [a, b, c]) {
      const tags = new Map([a, b, c].map((r) => [r, r === ours ? D : 'crm-other'] as [string, string]));
      const r = await check(tags);
      expect(r.refuse).toBeUndefined();
      expect(r.ours).toBe(1);
    }
    // references are looked at in their order: two odd ones (no tag) first, then ours
    const [first, second, last] = [a, b, c].sort() as [string, string, string];
    const mixed = await check(
      new Map([
        [first, null],
        [second, null],
        [last, D],
      ]),
    );
    expect(mixed).toMatchObject({ ours: 1, others: 2 });
    expect(mixed.refuse).toBeUndefined();
    expect(lines.filter((l) => l.event === 'secrets.deployment_mixed').map((l) => l.count)).toEqual([2]);
    expect((await check(new Map())).refuse).toBeUndefined();
  });

  it('three odd ones first and ours fourth: starts (only one of ours ends the look early)', async () => {
    const { tenantId } = await makeTenant(t.db, 'Orphan start fourth', 'AE');
    const refs = [
      (await insertConnection(root, tenantId, { status: 'active' })).secretRef as string,
      (await insertConnection(root, tenantId, { status: 'active', platform: 'google' })).secretRef as string,
      await webhookKey(tenantId),
      await webhookKey(tenantId),
    ].sort();
    lines.length = 0;
    const r = await secretStoreStartCheck(
      t.db,
      stub(new Map(refs.map((x, n) => [x, n < 3 ? null : D] as [string, string | null]))),
      logger,
      { refs: 10_000 },
    );
    expect(r).toMatchObject({ ours: 1, others: 3, incomplete: false });
    expect(r.refuse).toBeUndefined();
    expect(lines.filter((l) => l.event === 'secrets.deployment_mixed').map((l) => l.count)).toEqual([3]);
  });

  it('one odd secret alone (a damaged tag) starts and alarms', async () => {
    const { tenantId } = await makeTenant(t.db, 'Orphan start odd', 'AE');
    const a = (await insertConnection(root, tenantId, { status: 'active' })).secretRef as string;
    lines.length = 0;
    const r = await secretStoreStartCheck(t.db, stub(new Map([[a, null]])), logger, { refs: 10_000 });
    expect(r).toMatchObject({ ours: 0, others: 1, incomplete: false });
    expect(r.refuse).toBeUndefined();
    expect(lines.filter((l) => l.event === 'secrets.deployment_unconfirmed').map((l) => l.count)).toEqual([
      1,
    ]);
  });

  it('an "other" just before the time limit starts and alarms', async () => {
    const { tenantId } = await makeTenant(t.db, 'Orphan start late', 'AE');
    const mine = new Set([
      (await insertConnection(root, tenantId, { status: 'active' })).secretRef as string,
      await webhookKey(tenantId),
    ]);
    let answered = false;
    lines.length = 0;
    const r = await secretStoreStartCheck(
      t.db,
      {
        deployment: D,
        deploymentOf: async (ref: string) => {
          if (!mine.has(ref)) return undefined; // other businesses' of earlier tests: not there
          if (!answered) {
            answered = true;
            return 'crm-other';
          }
          return new Promise<never>(() => undefined); // the next one never answers
        },
      },
      logger,
      { timeoutMs: 300 },
    );
    expect(r).toMatchObject({ incomplete: true, ours: 0, others: 1 });
    expect(r.refuse).toBeUndefined();
    expect(lines.some((l) => l.event === 'secrets.deployment_unconfirmed')).toBe(true);
  });

  it('stops at its time limit and starts', async () => {
    const r = await secretStoreStartCheck(
      t.db,
      { deployment: D, deploymentOf: () => new Promise<never>(() => undefined) },
      logger,
      { timeoutMs: 200 },
    );
    expect(r).toMatchObject({ incomplete: true, ours: 0, others: 0 });
    expect(r.refuse).toBeUndefined();
  });
});

describe('a reference column this program does not know (an older version during a rolling deployment or a rollback)', () => {
  it('the check says secret_reference_unknown and counts nothing; the command refuses and deletes nothing', async () => {
    const { tenantId } = await makeTenant(t.db, 'Orphan unknown column', 'AE');
    const orphan = newSecretRef('gallabox_keys');
    put(tenantId, orphan, new Date(clock.now().getTime() - 8 * DAY));
    await root.query('create table public.orphan_probe (id int primary key, later_secret_ref text)');
    try {
      const deletesBefore = fake.count('DeleteSecret');
      const said = await report(tenantId);
      expect(said.map((l) => [l.event, l.reason_code, l.count])).toEqual([
        ['secrets.orphans_unknown_column', 'secret_reference_unknown', undefined],
      ]);
      expect(await command(tenantId)).toEqual({ outcome: 'refused', reason: 'secret_reference_unknown' });
      expect(await command(tenantId, 1)).toEqual({ outcome: 'refused', reason: 'secret_reference_unknown' });
      expect(untouched(orphan)).toBe(true);
      expect(fake.count('DeleteSecret')).toBe(deletesBefore);
    } finally {
      await root.query('drop table public.orphan_probe');
    }
  });
});

describe('every column that holds a secret reference is in the one list', () => {
  it('every purpose a secret is made with in src has its audit actions in the one list', () => {
    const files = readdirSync('src', { recursive: true, encoding: 'utf8' }).filter((f) => f.endsWith('.ts'));
    const made = new Set<string>(Object.values(AD_CONNECTION_SECRET_PURPOSE));
    for (const f of files) {
      const text = readFileSync(join('src', f), 'utf8');
      for (const m of text.matchAll(/PURPOSE\s*=\s*'([a-z][a-z0-9._]*)'/g)) made.add(m[1] as string);
      for (const m of text.matchAll(/\.put\([^,()]+,\s*'([a-z][a-z0-9._]*)'/g)) made.add(m[1] as string);
      for (const m of text.matchAll(/newSecretRef\('([a-z][a-z0-9._]*)'\)/g)) made.add(m[1] as string);
    }
    expect(made.size).toBeGreaterThanOrEqual(6);
    for (const p of made) expect([p, (SECRET_MADE_ACTIONS[p] ?? []).length > 0]).toEqual([p, true]);
    expect([...KNOWN_SECRET_PURPOSES].sort()).toEqual(Object.keys(SECRET_MADE_ACTIONS).sort());
  });

  it('the database has no text column of a secret or credential reference that the list leaves out, nor one with a sec_ check', async () => {
    const byName = await root.query(
      `select table_schema || '.' || table_name || '.' || column_name as c
         from information_schema.columns
        where table_schema not in ('pg_catalog', 'information_schema') and table_schema not like 'graphile%'
          and data_type in ('text', 'character varying')
          and column_name ~ '(secret|credential)'
          and table_name in (select table_name from information_schema.tables where table_type = 'BASE TABLE')`,
    );
    const byCheck = await root.query(
      `select n.nspname || '.' || c.relname || '.' || a.attname as c
         from pg_constraint k
         join pg_class c on c.oid = k.conrelid
         join pg_namespace n on n.oid = c.relnamespace
         join pg_attribute a on a.attrelid = c.oid and a.attnum = any(k.conkey)
        where k.contype = 'c' and pg_get_constraintdef(k.oid) ~ '\\^sec_'`,
    );
    const found = new Set([...byName.rows, ...byCheck.rows].map((r) => r.c as string));
    expect([...found].sort()).toEqual([...SECRET_REFERENCE_COLUMNS].sort());
    // every listed table has its creation time (the command's "database older than the secrets" reads it)
    for (const c of SECRET_REFERENCE_COLUMNS) {
      const [schema, table] = c.split('.');
      const times = await root.query(
        `select column_name from information_schema.columns where table_schema = $1 and table_name = $2
            and column_name = 'created_at'`,
        [schema, table],
      );
      expect(
        times.rows.map((x) => x.column_name),
        c,
      ).toEqual(['created_at']);
    }
    // and the census, as the application role, reads the same from the live catalogue
    const { tenantId } = await makeTenant(t.db, 'Orphan catalogue', 'AE');
    expect(await t.db.withTenant(tenantId, (tx) => liveSecretReferenceColumns(tx))).toEqual(
      [...SECRET_REFERENCE_COLUMNS].sort(),
    );
  });

  it("the census finds a reference in each of the listed columns, of the transaction's tenant only", async () => {
    const { tenantId } = await makeTenant(t.db, 'Orphan named', 'AE');
    const refs = await oneRowInEachColumn(tenantId);
    expect(Object.keys(refs).sort()).toEqual([...SECRET_REFERENCE_COLUMNS].sort());
    const stranger = newSecretRef('meta_events_token');
    const census = await t.db.withTenant(tenantId, (tx) =>
      secretReferenceCensus(tx, [...Object.values(refs), stranger, randomUUID()]),
    );
    expect(census).toEqual({ unknownColumns: false, named: new Set(Object.values(refs)) });
    const row = { secretRef: refs['adresult.connection.secret_ref'] };
    const { tenantId: other } = await makeTenant(t.db, 'Orphan named other', 'AE');
    expect(
      await t.db.withTenant(other, (tx) => secretReferenceCensus(tx, [row.secretRef as string])),
    ).toEqual({
      unknownColumns: false,
      named: new Set(),
    });
  });
});
