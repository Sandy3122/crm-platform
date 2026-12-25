// M11-11 (PADR-030, 021, 022, 074): the tenant export. Written from the task's criteria (docs/build/TASKS-M11.md, M11-11)
// and the approved plan (.orchestration/M11-11/03-plan.md), BEFORE the migration or the code exist: every test is red until
// `platform.tenant_export`, the limit `exports_per_day`, the work kind `tenant.export`, `POST /v1/exports`,
// `GET /v1/exports/{id}` and `GET /v1/exports/{id}/files/{name}` exist. Real PostgreSQL 18, the real work pools, the real
// files helper on a temporary folder with a 32-byte key; HTTP through the real server; synthetic data only; time from the
// TestClock. The names these tests rely on are listed in .orchestration/M11-11/05-tests.md.
//
// Criteria (TASKS-M11.md, M11-11):
//   1. round trip: every manifest row count and sha256 match the files (stored and downloaded); every entity type present
//   2. the 11th export in a tenant day is refused 403 plan_limit_reached (field exports_per_day) and nothing is queued;
//      no service-client or webhook secret (nor a session, OTP or second-factor secret) is in any file
//   3. isolation: the files hold only the caller's tenant rows (second tenant seeded); another tenant's export id is 404
//   4. a suspended tenant's admin can export
//   plus the plan's own claims: the permission export.run at the route and again when the job runs (permission_revoked),
//   and the download only through the API.
// HTTP: the 403 plan_limit_reached, 403 forbidden, 403 tenant_suspended and 404 not_found Problems all exist already, so
// the tests expect no new Problem code. If the builder adds one, it must also go into api/openapi.yaml, and the oasdiff
// gate in GitHub CI (not run locally) will flag it.
// Not covered here: the screen, the production files adapter (M11-10 has none yet), a real bucket, an export larger than
// one page of rows (the page size is the builder's), restore from an export (M11-12/13).
import { createHash, randomBytes, randomUUID } from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { EXPORT_SOURCES, registerTenantExport, TENANT_EXPORT_KIND } from '../src/app/tenant-export.ts';
import { createCompany } from '../src/modules/company/index.ts';
import {
  addContactPoint,
  addContactTag,
  type ContactCtx,
  contactErasureKind,
  createContact,
  createRelationship,
  createTagDefinition,
  eraseContact,
  recordConsent,
} from '../src/modules/contact/index.ts';
import { registerConversationPermissions } from '../src/modules/conversation/index.ts';
import { TestClock } from '../src/platform/clock/index.ts';
import type { TenantTx } from '../src/platform/db/index.ts';
import { EXPORT_LATE_FILES_MS, type ExportManifest, exportIsWhole } from '../src/platform/export/index.ts';
import { createFiles, type Files } from '../src/platform/files/index.ts';
import { addStaffMember, type IdentityKeys } from '../src/platform/identity/index.ts';
import { uuidv7 } from '../src/platform/ids.ts';
import { connectRoute, createWhatsAppConnection } from '../src/platform/inbound/index.ts';
import { setTenantPlan } from '../src/platform/limits/admin.ts';
import { createAccess, Grants, platformPermissions } from '../src/platform/policy/index.ts';
import { fingerprintKeys } from '../src/platform/retention/index.ts';
import { buildRuntime } from '../src/platform/runtime/index.ts';
import { startMaintenance } from '../src/platform/tenancy/lifecycle.ts';
import { loadLock, tryLoadLock } from '../src/platform/tenancy/lifecycle-lock.ts';
import { WorkerPool } from '../src/platform/work/index.ts';
import {
  type ApiHarness,
  capture,
  grantPermissions,
  makeServiceClient,
  makeSession,
  stable,
  startApi,
  withSession,
} from './support/api.ts';
import { createTestDb, makeTenant, type TestDb } from './support/db.ts';
import { exportFileKey } from './support/export-files.ts';
import { testKeys } from './support/identity.ts';
import { keyOfClient } from './support/service-client-keys.ts';

type Tenant = Awaited<ReturnType<typeof makeTenant>>;
const DAY = 86_400_000;
const OPS = { operator: 'ops.handle', ticket: 'OPS-5011' };
const POOLS = ['a', 'b', 'c', 'd', 'e'] as const;
// a whole-tenant export carries every field, so it needs export.run AND every field-read right, tenant-wide (isolation review)
const FULL = ['export.run', 'health_data.view', 'sensitive_data.view', 'revenue.view', 'conversations.view'];
const ADMIN = [...FULL, 'roles.manage']; // roles.manage is an admin-tier permission (what a suspended tenant admits)
const EXPECTED_ENTITIES = [
  'contacts',
  'companies',
  'locations',
  'memberships',
  'roles',
  'service_clients',
  'whatsapp_connections',
];

interface Manifest {
  schema_version: string | number;
  generated_at: string;
  files: { name: string; rows: number; sha256: string }[];
}
interface ExportAnswer {
  id: string;
  state: string;
  error_code: string | null;
  manifest: Manifest | null;
}

let t: TestDb;
let root: Awaited<ReturnType<TestDb['raw']>>;
let api: ApiHarness;
let files: Files;
let dir: string;
let encryptionKey: Buffer;
const clock = new TestClock('2026-12-22T09:00:00Z'); // 13:00 in Dubai
const keys: IdentityKeys = testKeys();
const runtime = buildRuntime(clock);
const registry = runtime.registry;
const catalogue = registerConversationPermissions(platformPermissions());
let seq = 0;

beforeAll(async () => {
  t = await createTestDb({ appPoolSize: 8 });
  root = await t.raw('postgres');
  dir = mkdtempSync(join(tmpdir(), 'crm-export-test-'));
  encryptionKey = randomBytes(32);
  files = createFiles({ dir, encryptionKey });
  registry.register(contactErasureKind(t.db)); // the erased-contact test erases a person; the erasure runs as work
  registerTenantExport(registry, { db: t.db, clock, files });
  api = await startApi(t.db, clock, { registry, permissions: catalogue, files });
}, 90_000);
afterAll(async () => {
  await api?.stop();
  await t?.dispose();
  rmSync(dir, { recursive: true, force: true });
});

// ---- the world: a tenant with one record of each exportable entity type and one secret of each kind -------------------
interface World {
  tenant: Tenant;
  tenantId: string;
  tag: string;
  membershipId: string;
  identityId: string;
  perms: string[];
  contactIds: string[];
  contactNames: string[];
  companyNames: string[];
  clientId: string;
  displayPhone: string;
  secrets: string[]; // every secret value seeded, in every encoding it could be written in
  cookieNow(): Promise<string>;
}

const encodings = (b: Buffer): string[] => [b.toString('hex'), b.toString('base64'), b.toString('base64url')];

async function addMember(tenantId: string, label: string, perms: string[]) {
  const m = await addStaffMember(t.db, keys, { tenantId, email: `${label}-${++seq}@example.invalid` });
  const cookie = () => makeSession(t.db, tenantId, m.membershipId, clock.now(), perms);
  return { ...m, cookie };
}

async function world(label: string, o: { contacts?: number } = {}): Promise<World> {
  const tag = randomBytes(4).toString('hex').toUpperCase();
  const tenant = await makeTenant(t.db, `Export ${label} ${tag}`, 'AE');
  const tenantId = tenant.tenantId;
  const admin = await addMember(tenantId, `${label}-admin`, ADMIN);
  const cookie = await admin.cookie(); // the session whose token hash is seeded below
  const contactNames = Array.from({ length: o.contacts ?? 3 }, (_, i) => `Quillfeather ${tag} Contact ${i}`);
  const companyNames = [`Nightjar ${tag} Dental Supplies`, `Nightjar ${tag} Imaging`];
  const ctx = (tx: TenantTx): ContactCtx => ({
    tx,
    clock,
    registry,
    actor: { actorType: 'system', actorId: null, correlationId: uuidv7() },
    origin: 'user',
  });
  const contactIds: string[] = [];
  await t.db.withTenant(tenantId, async (tx) => {
    for (const name of contactNames)
      contactIds.push((await createContact(ctx(tx), { name, locationId: tenant.locationIds[0] })).id);
    for (const name of companyNames) await createCompany(ctx(tx), { name });
  });

  // the WhatsApp connection holds a webhook token digest and a secret reference
  const displayPhone = `+97150000${String(1000 + ++seq).slice(-4)}`;
  const webhookDigest = randomBytes(32).toString('hex');
  const secretRef = `secret-ref-${randomBytes(12).toString('hex')}`;
  const connectionId = await t.db.withConnector(tenantId, async (tx) =>
    createWhatsAppConnection(tx, {
      routeId: await connectRoute(tx, 'gallabox', `digest-export-${tag}-${uuidv7()}`),
      phoneNumberId: `pn_exp_${tag}`.toLowerCase(),
      displayPhone,
      wabaId: `waba_exp_${tag}`.toLowerCase(),
    }),
  );
  await root.query(
    'update inbound.whatsapp_connection set webhook_token_digest = $1, secret_ref = $2 where id = $3',
    [webhookDigest, secretRef, connectionId],
  );

  // a service client (its private key never reaches the server; its public key and id are configuration)
  const clientId = `svc-export-${tag.toLowerCase()}`;
  await makeServiceClient(t.db, tenantId, clientId, ['locations.view']);
  const privateKeyPart = keyOfClient(clientId)?.privateJwk.d ?? 'missing-private-key';

  // session material: the cookie's secret and the stored hash; the one-time sign-in code's hash; the TOTP secret
  const sessionSecret = cookie.split('.')[2] ?? 'missing-session-secret';
  const sessionHash = (
    await root.query('select token_hash from iam.session where membership_id = $1', [admin.membershipId])
  ).rows[0].token_hash as Buffer;
  const codeHash = randomBytes(32);
  await root.query(
    `insert into iam.login_challenge (email_hash, identity_id, code_hash, created_at, expires_at)
     values ($1, $2, $3, '2026-12-22T08:50:00Z', '2026-12-22T09:05:00Z')`,
    [randomBytes(32), admin.identityId, codeHash],
  );
  const totpSecret = randomBytes(48);
  await root.query(
    `insert into iam.identity_credential (identity_id, kind, status, secret_ciphertext)
     values ($1, 'totp', 'active', $2)`,
    [admin.identityId, totpSecret],
  );

  return {
    tenant,
    tenantId,
    tag,
    membershipId: admin.membershipId,
    identityId: admin.identityId,
    perms: ADMIN,
    contactIds,
    contactNames,
    companyNames,
    clientId,
    displayPhone,
    secrets: [
      webhookDigest,
      secretRef,
      privateKeyPart,
      sessionSecret,
      ...encodings(sessionHash),
      ...encodings(codeHash),
      ...encodings(totpSecret),
    ],
    cookieNow: () => makeSession(t.db, tenantId, admin.membershipId, clock.now(), ADMIN),
  };
}

// ---- requests and the worker ---------------------------------------------------------------------------------------
const postExport = (cookie: string, key: string = uuidv7()) =>
  fetch(`${api.base}/v1/exports`, {
    method: 'POST',
    ...withSession(cookie, { 'content-type': 'application/json', 'idempotency-key': key }),
    body: '{}',
    redirect: 'manual',
  });
const getExport = (cookie: string, id: string) =>
  fetch(`${api.base}/v1/exports/${id}`, { ...withSession(cookie), redirect: 'manual' });
const download = (cookie: string, id: string, name: string) =>
  fetch(`${api.base}/v1/exports/${id}/files/${name}`, { ...withSession(cookie), redirect: 'manual' });

/** the worker as the deployment wires it: the delivery fence asks the one permission enforcement point (worker.ts) */
async function drain(): Promise<void> {
  for (let i = 0; i < 50; i++) {
    const rounds = await Promise.all(
      POOLS.map((pool) =>
        new WorkerPool(t.db, registry, clock, {
          pool,
          workerId: `export-${pool}`,
          concurrency: 4,
          holdsPermission: (tx, membershipId, permission, locationId) =>
            createAccess({
              tx,
              catalogue,
              actor: { kind: 'membership', id: membershipId },
              clock,
            }).can(permission, locationId ?? undefined),
        }).runOnce(),
      ),
    );
    if (rounds.every((r) => r.length === 0)) return;
  }
  throw new Error('queue did not drain');
}

async function runExport(
  w: World,
  cookie?: string,
): Promise<{ id: string; cookie: string; answer: ExportAnswer }> {
  const c = cookie ?? (await w.cookieNow());
  const res = await postExport(c);
  expect(res.status).toBe(202);
  const { id } = (await res.json()) as { id: string };
  await drain();
  const got = await getExport(c, id);
  expect(got.status).toBe(200);
  const answer = (await got.json()) as ExportAnswer;
  expect(answer).toMatchObject({ id, state: 'done', error_code: null });
  return { id, cookie: c, answer };
}

const sha256 = (b: Buffer) => createHash('sha256').update(b).digest('hex');
const rowsOf = async (tenantId: string, where = 'true') =>
  Number(
    (
      await root.query(
        `select count(*)::int as n from platform.tenant_export where tenant_id = $1 and ${where}`,
        [tenantId],
      )
    ).rows[0].n,
  );
const queuedOf = async (tenantId: string) =>
  Number(
    (
      await root.query(
        'select count(*)::int as n from platform.work_item where tenant_id = $1 and kind = $2',
        [tenantId, TENANT_EXPORT_KIND],
      )
    ).rows[0].n,
  );
const setState = (tenantId: string, state: 'active' | 'suspended') =>
  state === 'suspended'
    ? root.query(
        "update platform.tenant set state = 'suspended', suspended_at = $1, state_changed_at = $1 where id = $2",
        [clock.now(), tenantId],
      )
    : root.query(
        "update platform.tenant set state = 'active', suspended_at = null, state_changed_at = $1 where id = $2",
        [clock.now(), tenantId],
      );

/** every stored file of an export, decrypted through the files helper, by name */
async function storedFiles(tenantId: string, id: string): Promise<Map<string, Buffer>> {
  const out = new Map<string, Buffer>();
  for (const key of await files.list(tenantId, `exports/${id}/`))
    out.set(key.slice(key.lastIndexOf('/') + 1), await files.get(tenantId, key));
  return out;
}

async function expectRefusal(res: Response, code: string, field?: string): Promise<void> {
  const body = (await res.json()) as { code?: string; errors?: { field: string }[] };
  expect({ status: res.status, code: body.code, field: body.errors?.[0]?.field }).toEqual({
    status: 403,
    code,
    field,
  });
}

// ====================================================================================================================
describe('criterion 1: round trip', () => {
  it('every manifest row count and sha256 matches the stored files and the downloaded bytes, and every entity type is present', async () => {
    const w = await world('roundtrip', { contacts: 3 });
    const { id, cookie, answer } = await runExport(w);
    const manifest = answer.manifest as Manifest;
    expect(manifest.schema_version).toBeDefined();
    expect(Number.isNaN(Date.parse(manifest.generated_at))).toBe(false);
    const byName = new Map(manifest.files.map((f) => [f.name, f]));
    for (const entity of EXPECTED_ENTITIES) expect(byName.has(`${entity}.jsonl`), entity).toBe(true);

    const stored = await storedFiles(w.tenantId, id);
    expect(stored.has('manifest.json')).toBe(true); // the manifest is a file of the export too
    expect(JSON.parse(stored.get('manifest.json')?.toString('utf8') ?? '')).toEqual(manifest);
    for (const f of manifest.files) {
      const bytes = stored.get(f.name);
      expect(bytes, f.name).toBeDefined();
      const content = bytes as Buffer;
      expect(sha256(content), `${f.name} sha256`).toBe(f.sha256);
      const lines = content
        .toString('utf8')
        .split('\n')
        .filter((l) => l.length > 0);
      expect(lines.length, `${f.name} rows`).toBe(f.rows);
      const ids = lines.map((l) => (JSON.parse(l) as { id?: string }).id).filter((v): v is string => !!v);
      expect(ids, `${f.name} stable UUID order`).toEqual([...ids].sort());
      // the same bytes through the API
      const res = await download(cookie, id, f.name);
      expect(res.status, f.name).toBe(200);
      const got = Buffer.from(await res.arrayBuffer());
      expect(sha256(got), `${f.name} downloaded`).toBe(f.sha256);
      // mutation: a single changed byte no longer matches the manifest (the check can fail)
      // (an entity type with no rows is an empty file: one added byte stands in for the changed one)
      const flipped = content.length > 0 ? Buffer.from(content) : Buffer.from([0]);
      if (content.length > 0) flipped[0] = (flipped[0] ?? 0) ^ 0xff;
      expect(sha256(flipped)).not.toBe(f.sha256);
    }
    // the rows are the seeded ones (3 contacts, 2 companies), none missing and none invented
    const contacts = (stored.get('contacts.jsonl') as Buffer).toString('utf8');
    expect(byName.get('contacts.jsonl')?.rows).toBe(3);
    for (const name of w.contactNames) expect(contacts).toContain(name);
    expect(byName.get('companies.jsonl')?.rows).toBe(2);
    expect(byName.get('locations.jsonl')?.rows).toBe(1);
  });
});

// ====================================================================================================================
describe('criterion 2: the daily limit', () => {
  it('the 11th export in a tenant day is refused 403 plan_limit_reached (exports_per_day) and nothing is queued; another tenant, a replay and the next day are not affected', async () => {
    const w = await world('cap');
    const other = await world('cap-other');
    const cookie = await w.cookieNow();
    const keysUsed = Array.from({ length: 10 }, () => uuidv7());
    const first = await postExport(cookie, keysUsed[0] as string);
    expect(first.status).toBe(202);
    const firstId = ((await first.json()) as { id: string }).id;
    const replay = await postExport(cookie, keysUsed[0] as string); // the same Idempotency-Key: the same answer, not a second export
    expect(replay.status).toBe(202);
    expect(((await replay.json()) as { id: string }).id).toBe(firstId);
    for (const key of keysUsed.slice(1)) expect((await postExport(cookie, key)).status).toBe(202); // 2nd..10th
    expect(await rowsOf(w.tenantId)).toBe(10);
    expect(await queuedOf(w.tenantId)).toBe(10);

    await expectRefusal(await postExport(cookie), 'plan_limit_reached', 'exports_per_day'); // the 11th
    expect(await rowsOf(w.tenantId)).toBe(10); // no row, and nothing queued
    expect(await queuedOf(w.tenantId)).toBe(10);

    // the other tenant has its own day count (so the refusal above was this tenant's own count)
    expect((await postExport(await other.cookieNow())).status).toBe(202);
    // the next tenant day starts again
    clock.advance(DAY);
    expect((await postExport(await w.cookieNow())).status).toBe(202);
    expect(await rowsOf(w.tenantId)).toBe(11);
  });

  it('the limit is read from the plan: a per-tenant override of 2 refuses the 3rd, and a value above the bound 100 is refused', async () => {
    const w = await world('cap-override');
    await setTenantPlan(t.db, {
      tenantId: w.tenantId,
      plan: 'plan1',
      overrides: { exports_per_day: 2 },
      actor: OPS,
      confirm: true,
      clock,
    });
    const cookie = await w.cookieNow();
    expect((await postExport(cookie)).status).toBe(202);
    expect((await postExport(cookie)).status).toBe(202);
    await expectRefusal(await postExport(cookie), 'plan_limit_reached', 'exports_per_day');
    expect(await rowsOf(w.tenantId)).toBe(2);
    await expect(
      setTenantPlan(t.db, {
        tenantId: w.tenantId,
        plan: 'plan1',
        overrides: { exports_per_day: 101 },
        actor: OPS,
        confirm: true,
        clock,
      }),
    ).rejects.toThrow();
  });

  it('14 requests at the same moment with 10 allowed: exactly 10 are accepted and 4 refused, every round (a per-tenant lock, not read-then-write)', async () => {
    for (let round = 0; round < 3; round++) {
      const w = await world(`race${round}`);
      const cookie = await w.cookieNow();
      const statuses = (await Promise.all(Array.from({ length: 14 }, () => postExport(cookie)))).map(
        (r) => r.status,
      );
      expect(
        statuses.filter((s) => s === 202),
        `round ${round}`,
      ).toHaveLength(10);
      expect(
        statuses.filter((s) => s === 403),
        `round ${round}`,
      ).toHaveLength(4);
      expect(await rowsOf(w.tenantId), `round ${round}`).toBe(10);
      expect(await queuedOf(w.tenantId), `round ${round}`).toBe(10);
    }
  });
});

// ====================================================================================================================
describe('criterion 2: no secret leaves the tenant in an export', () => {
  it('no service-client, webhook, session, sign-in code or second-factor secret appears in any file, though the records that carry them are exported', async () => {
    const w = await world('secrets');
    const { id } = await runExport(w);
    const stored = await storedFiles(w.tenantId, id);
    expect(stored.size).toBeGreaterThan(EXPECTED_ENTITIES.length);
    const all = [...stored.entries()].map(([name, b]) => [name, b.toString('utf8')] as const);

    // the scan is not vacuous: the records that HOLD the secrets are in the export, as configuration
    const text = (name: string) => all.find(([n]) => n === name)?.[1] ?? '';
    expect(text('whatsapp_connections.jsonl')).toContain(w.displayPhone);
    expect(text('service_clients.jsonl')).toContain(w.clientId);
    expect(text('memberships.jsonl').length).toBeGreaterThan(0);

    expect(w.secrets.length).toBeGreaterThanOrEqual(10);
    for (const [name, content] of all)
      for (const secret of w.secrets)
        expect(content.includes(secret), `${name} holds a seeded secret`).toBe(false);
    // and the columns that carry them are not exported by name either
    for (const [name, content] of all)
      for (const column of [
        'token_hash',
        'code_hash',
        'secret_ciphertext',
        'secret_ref',
        'credential_ref',
        'fresh_fingerprint',
        'webhook_token_digest',
        'private_jwk',
      ])
        expect(content.includes(column), `${name} names ${column}`).toBe(false);

    // mutation: the scan itself fails when a secret is present
    const poisoned = `${text('whatsapp_connections.jsonl')}\n{"x":"${w.secrets[0]}"}`;
    expect(w.secrets.some((s) => poisoned.includes(s))).toBe(true);
  });

  it('no source of the export has a column that sounds like a secret, except the hashes named here (M12-06b)', () => {
    const sounds = /secret|credential|fingerprint|digest|hash|token|password|private/;
    const found = EXPORT_SOURCES.flatMap((s) => {
      expect(s.columns, `${s.entity}: its columns are not listed`).toBeDefined();
      return (s.columns ?? []).filter((c) => sounds.test(c)).map((c) => `${s.entity}.${c}`);
    });
    // of an appointment as Unite gave it, keyed of a phone number, and of a workflow's own text: none opens anything.
    // The two ad_result_settings columns are on/off switches ("send the phone as a hash"), not a hash or a secret.
    expect(found.sort()).toEqual([
      'ad_result_settings.send_email_hash',
      'ad_result_settings.send_phone_hash',
      'booking_external_links.fingerprint',
      'message_attempts.recipient_hash',
      'workflow_versions.content_hash',
    ]);
  });
});

// ====================================================================================================================
describe('criterion 3: isolation', () => {
  it("the files hold only the caller's tenant rows, and another tenant's export id answers 404 on read and on download, byte for byte like an unknown id", async () => {
    const A = await world('iso-a', { contacts: 3 });
    const B = await world('iso-b', { contacts: 2 });
    const exportA = await runExport(A);
    const exportB = await runExport(B);

    const filesA = await storedFiles(A.tenantId, exportA.id);
    const filesB = await storedFiles(B.tenantId, exportB.id);
    const textA = [...filesA.values()].map((b) => b.toString('utf8')).join('\n');
    const textB = [...filesB.values()].map((b) => b.toString('utf8')).join('\n');
    // each holds its own (so neither can pass by being empty) ...
    for (const v of [...A.contactNames, ...A.companyNames, A.displayPhone, A.clientId, ...A.contactIds])
      expect(textA, 'A holds its own').toContain(v);
    for (const v of [...B.contactNames, ...B.companyNames, B.displayPhone, B.clientId, ...B.contactIds])
      expect(textB, 'B holds its own').toContain(v);
    // ... and none of the other's
    for (const v of [
      ...B.contactNames,
      ...B.companyNames,
      B.displayPhone,
      B.clientId,
      ...B.contactIds,
      B.tenantId,
    ])
      expect(textA.includes(v), `A's files hold B's ${v}`).toBe(false);
    for (const v of [
      ...A.contactNames,
      ...A.companyNames,
      A.displayPhone,
      A.clientId,
      ...A.contactIds,
      A.tenantId,
    ])
      expect(textB.includes(v), `B's files hold A's ${v}`).toBe(false);
    expect(
      (filesA.get('contacts.jsonl') as Buffer).toString('utf8').split('\n').filter(Boolean),
    ).toHaveLength(3);
    expect(
      (filesB.get('contacts.jsonl') as Buffer).toString('utf8').split('\n').filter(Boolean),
    ).toHaveLength(2);
    // the stored files sit under their own tenant only
    expect(await files.list(A.tenantId, `exports/${exportB.id}/`)).toEqual([]);
    expect(await files.list(B.tenantId, `exports/${exportA.id}/`)).toEqual([]);

    // B's export id, asked by A: the same bytes as an id that never existed
    const unknown = randomUUID();
    const ask = (path: string) =>
      capture(`${api.base}${path}`, { ...withSession(exportA.cookie), redirect: 'manual' });
    const unknownRead = stable(await ask(`/v1/exports/${unknown}`));
    expect(unknownRead.status).toBe(404);
    expect(stable(await ask(`/v1/exports/${exportB.id}`))).toEqual(unknownRead);
    const unknownFile = stable(await ask(`/v1/exports/${unknown}/files/contacts.jsonl`));
    expect(unknownFile.status).toBe(404);
    expect(stable(await ask(`/v1/exports/${exportB.id}/files/contacts.jsonl`))).toEqual(unknownFile);
    // B still reads and downloads its own, and A its own
    expect((await getExport(exportB.cookie, exportB.id)).status).toBe(200);
    expect((await download(exportB.cookie, exportB.id, 'contacts.jsonl')).status).toBe(200);
    expect((await download(exportA.cookie, exportA.id, 'contacts.jsonl')).status).toBe(200);
    // the other direction
    expect((await getExport(exportB.cookie, exportA.id)).status).toBe(404);
    expect((await download(exportB.cookie, exportA.id, 'contacts.jsonl')).status).toBe(404);
  });
});

// ====================================================================================================================
describe('permission export.run, at the route and again when the job runs (PADR-074)', () => {
  it('a caller without export.run is refused 403 and nothing is queued; the same person with it is accepted', async () => {
    const w = await world('perm');
    const reader = await addMember(w.tenantId, 'reader', ['contacts.view']);
    await expectRefusal(await postExport(await reader.cookie()), 'forbidden');
    expect(await rowsOf(w.tenantId)).toBe(0);
    expect(await queuedOf(w.tenantId)).toBe(0);
    const holder = await addMember(w.tenantId, 'holder', FULL); // control: the permission is the only difference
    expect((await postExport(await holder.cookie())).status).toBe(202);
    expect(await rowsOf(w.tenantId)).toBe(1);
  });

  it('in maintenance nobody can ask for an ordinary export: 503, and nothing is queued (M12-02d)', async () => {
    const w = await world('closed');
    const cookie = await (await addMember(w.tenantId, 'closed', FULL)).cookie();
    await startMaintenance(t.db, {
      tenantId: w.tenantId,
      reason: 'move',
      operator: 'ops.handle',
      ticket: 'OPS-1207',
      clock,
      registry,
    });
    expect((await postExport(cookie)).status).toBe(503);
    expect([await rowsOf(w.tenantId), await queuedOf(w.tenantId)]).toEqual([0, 0]);
  });

  it('two exports of one clinic that start together: neither waits for the other; a load still holds one back (M12-02d)', async () => {
    const w = await world('together');
    const cookie = await (await addMember(w.tenantId, 'together', FULL)).cookie();
    const state = async (id: string) =>
      (await root.query('select state from platform.tenant_export where id = $1', [id])).rows[0]?.state;
    const whileHeld = async (lock: (tx: TenantTx) => Promise<unknown>, work: () => Promise<unknown>) => {
      let taken = () => {};
      let release = () => {};
      const isTaken = new Promise<void>((r) => {
        taken = r;
      });
      const isReleased = new Promise<void>((r) => {
        release = r;
      });
      const holder = t.db.withTenant(w.tenantId, async (tx) => {
        await lock(tx);
        taken();
        await isReleased;
      });
      await isTaken;
      await work().finally(release);
      await holder;
    };
    const ask = async () => ((await (await postExport(cookie)).json()) as { id: string }).id;
    // the other export, stopped in the middle of its start
    const beside = await ask();
    await whileHeld(async (tx) => expect(await tryLoadLock(tx, w.tenantId)).toBe(true), drain);
    expect(await state(beside)).toBe('done');
    const behindALoad = await ask();
    await whileHeld((tx) => loadLock(tx, w.tenantId), drain);
    expect(await state(behindALoad)).toBe('queued');
  });

  it('a requester who loses export.run before the job runs: the job fails with permission_revoked and delivers no file; another requester keeps theirs', async () => {
    const w = await world('revoked');
    const leaver = await addMember(w.tenantId, 'leaver', FULL);
    const keeper = await addMember(w.tenantId, 'keeper', FULL);
    const leaverCookie = await leaver.cookie();
    const keeperCookie = await keeper.cookie();
    const leaverId = ((await (await postExport(leaverCookie)).json()) as { id: string }).id;
    const keeperRes = await postExport(keeperCookie);
    expect(keeperRes.status).toBe(202);
    const keeperId = ((await keeperRes.json()) as { id: string }).id;

    await root.query('delete from iam.role_assignment where membership_id = $1', [leaver.membershipId]);
    await drain();

    const state = async (id: string) =>
      (await root.query('select state, error_code from platform.tenant_export where id = $1', [id])).rows[0];
    expect(await state(leaverId)).toEqual({ state: 'failed', error_code: 'permission_revoked' });
    expect(await files.list(w.tenantId, `exports/${leaverId}/`)).toEqual([]); // nothing was delivered
    expect(await state(keeperId)).toEqual({ state: 'done', error_code: null }); // control: the same run delivered theirs
    expect((await files.list(w.tenantId, `exports/${keeperId}/`)).length).toBeGreaterThan(0);
  });
});

// ====================================================================================================================
describe('permissions: a whole-tenant export needs export.run and every field-read right, tenant-wide, by a staff session', () => {
  it('each of the five missing alone is 403 forbidden and nothing is queued; a Location-scoped grant and a service client are refused too', async () => {
    const w = await world('matrix');
    for (const missing of FULL) {
      const m = await addMember(
        w.tenantId,
        `without-${missing.replace('.', '-')}`,
        FULL.filter((p) => p !== missing),
      );
      await expectRefusal(await postExport(await m.cookie()), 'forbidden');
    }
    // all five, but only at one Location: not tenant-wide, so refused
    const scoped = await addMember(w.tenantId, 'scoped', []);
    await grantPermissions(
      t.db,
      w.tenantId,
      { kind: 'membership', id: scoped.membershipId },
      FULL,
      w.tenant.locationIds[0] as string,
    );
    await expectRefusal(await postExport(await scoped.cookie()), 'forbidden');
    // a service client with all five tenant-wide: refused (the result is handed to a person)
    const clientId = `svc-export-matrix-${++seq}`;
    await makeServiceClient(t.db, w.tenantId, clientId, FULL);
    const bearer = { authorization: `Bearer ${await api.token({ tenantId: w.tenantId, clientId })}` };
    const viaClient = await fetch(`${api.base}/v1/exports`, {
      method: 'POST',
      headers: { ...bearer, 'content-type': 'application/json', 'idempotency-key': uuidv7() },
      body: '{}',
    });
    expect(viaClient.status).toBe(403);
    expect(await rowsOf(w.tenantId)).toBe(0);
    expect(await queuedOf(w.tenantId)).toBe(0);

    // control: a person with exactly the five is accepted; the same service client is refused on read and on download of it
    const holder = await addMember(w.tenantId, 'matrix-holder', FULL);
    const { id } = await runExport(w, await holder.cookie());
    expect(await rowsOf(w.tenantId)).toBe(1);
    expect((await fetch(`${api.base}/v1/exports/${id}`, { headers: bearer })).status).toBe(403);
    expect(
      (await fetch(`${api.base}/v1/exports/${id}/files/contacts.jsonl`, { headers: bearer })).status,
    ).toBe(403);
    // a person without one field right cannot download what another person exported; one with all five can
    const partial = await addMember(w.tenantId, 'matrix-partial', FULL.slice(0, 4));
    expect((await download(await partial.cookie(), id, 'contacts.jsonl')).status).toBe(403);
    const full = await addMember(w.tenantId, 'matrix-full', FULL);
    expect((await download(await full.cookie(), id, 'contacts.jsonl')).status).toBe(200);
  });

  it('health_data.view taken away before the job runs: failed with permission_revoked and no file after the queue drains', async () => {
    const w = await world('revoke-field');
    const m = await addMember(w.tenantId, 'field-leaver', FULL);
    const res = await postExport(await m.cookie());
    expect(res.status).toBe(202);
    const { id } = (await res.json()) as { id: string };
    await root.query(
      `delete from iam.role_permission where permission = 'health_data.view'
         and role_id in (select role_id from iam.role_assignment where membership_id = $1)`,
      [m.membershipId],
    );
    await drain();
    const row = (await root.query('select state, error_code from platform.tenant_export where id = $1', [id]))
      .rows[0];
    expect(row).toEqual({ state: 'failed', error_code: 'permission_revoked' });
    expect(await files.list(w.tenantId, `exports/${id}/`)).toEqual([]);
  });
});

// ====================================================================================================================
describe('an erased person is not in the export (PADR-030)', () => {
  it("none of an erased contact's values or ids is in any file; a live contact, a shared number and a number-level consent still are", async () => {
    const w = await world('erased', { contacts: 1 });
    const live = w.contactIds[0] as string;
    const tag = w.tag;
    const num = (n: number) => `+97150777${String(1000 + n + ++seq).slice(-4)}`;
    const ownPhone = num(0);
    const sharedPhone = num(100);
    const ownEmail = `erased-${tag.toLowerCase()}@example.invalid`;
    const erasedName = `Zorblatt ${tag} Erasable`;
    const ctx = (tx: TenantTx): ContactCtx => ({
      tx,
      clock,
      registry,
      actor: { actorType: 'system', actorId: null, correlationId: uuidv7() },
      origin: 'user',
    });
    const ALL = new Grants(
      [
        'locations.view',
        'contacts.view',
        'retention_hold.view',
        'retention.manage',
        'health_data.view',
        'sensitive_data.view',
      ].map((permission) => ({ permission, scope: { type: 'tenant' as const } })),
    );
    const ids: string[] = [];
    let sharedPointId = '';
    const erasedId = await t.db.withTenant(w.tenantId, async (tx) => {
      const c = ctx(tx);
      const e = await createContact(c, { name: erasedName, locationId: w.tenant.locationIds[0] as string });
      const own = await addContactPoint(c, e.id, { kind: 'phone', value: ownPhone });
      const mail = await addContactPoint(c, e.id, { kind: 'email', value: ownEmail });
      const shared = await addContactPoint(c, live, { kind: 'phone', value: sharedPhone });
      await addContactPoint(c, e.id, { kind: 'phone', value: sharedPhone });
      sharedPointId = shared.id;
      const consent = await recordConsent(c, {
        contactPointId: own.id,
        contactId: e.id,
        channel: 'whatsapp',
        purpose: 'marketing',
        kind: 'opt_in',
        source: 'form',
      });
      await recordConsent(c, {
        contactPointId: shared.id,
        contactId: live,
        channel: 'whatsapp',
        purpose: 'marketing',
        kind: 'opt_in',
        source: 'form',
      });
      await recordConsent(c, {
        contactPointId: shared.id,
        contactId: e.id,
        channel: 'whatsapp',
        purpose: 'marketing',
        kind: 'opt_out',
        source: 'reply_stop',
      });
      const def = await createTagDefinition(c, { code: `vip_${tag.toLowerCase()}`, label: `Vip ${tag}` });
      await addContactTag(c, e.id, def.id);
      const rel = await createRelationship(c, { type: 'spouse_of', fromContactId: live, toContactId: e.id });
      ids.push(e.id, own.id, mail.id, consent.id, rel.id);
      return e.id;
    });
    await t.db.withTenant(w.tenantId, (tx) =>
      eraseContact(ctx(tx), erasedId, { keys: fingerprintKeys(randomBytes(32)), grants: ALL }),
    );

    const { id } = await runExport(w);
    const stored = await storedFiles(w.tenantId, id);
    const text = (name: string) => stored.get(name)?.toString('utf8') ?? '';
    // not vacuous: the live person, the shared number and the number-level objection the erasure left are exported
    expect(text('contacts.jsonl')).toContain(w.contactNames[0]);
    expect(text('contact_points.jsonl')).toContain(sharedPhone);
    const numberLevel = text('consents.jsonl')
      .split('\n')
      .filter(Boolean)
      .map((l) => JSON.parse(l) as { contact_id: string | null; contact_point_id: string; kind: string })
      .filter((c) => c.contact_id === null && c.contact_point_id === sharedPointId && c.kind === 'opt_out');
    expect(numberLevel.length).toBeGreaterThanOrEqual(1);

    const values = [erasedName, ownPhone, ownEmail];
    for (const [name, bytes] of stored) {
      const content = bytes.toString('utf8');
      // audit rows are append-only and carry ids, never personal data: that one file may name the erased id, no value
      const checked = name === 'audit_entries.jsonl' ? values : [...values, ...ids];
      for (const v of checked)
        expect(content.includes(v), `${name} holds an erased contact's ${v}`).toBe(false);
    }
    expect(text('relationships.jsonl')).not.toContain(erasedId);
  });
});

// ====================================================================================================================
describe('a stored file that was changed is never handed out', () => {
  it('a tampered file answers 500 and writes no download audit row; an untouched file of the same export still downloads', async () => {
    const w = await world('tamper');
    const { id, cookie } = await runExport(w);
    const key = await exportFileKey(files, w.tenantId, id, 'contacts.jsonl');
    const original = await files.get(w.tenantId, key);
    await files.delete(w.tenantId, key);
    await files.put(w.tenantId, key, Buffer.concat([original, Buffer.from('{"id":"forged"}\n')]));
    const auditRows = async () =>
      Number(
        (
          await root.query(
            `select count(*)::int as n from platform.audit_log where tenant_id = $1 and action = 'export.downloaded' and entity_id = $2`,
            [w.tenantId, id],
          )
        ).rows[0].n,
      );
    expect((await download(cookie, id, 'contacts.jsonl')).status).toBe(500);
    expect(await auditRows()).toBe(0);
    expect((await download(cookie, id, 'locations.jsonl')).status).toBe(200); // control: a good download IS audited
    expect(await auditRows()).toBe(1);
  });
});

// ====================================================================================================================
describe('an export that ends without being handed over leaves no files (PADR-074)', () => {
  it('an item that expired before it ran: the row is failed and its export folder is empty after the cleanup; another export of the tenant is untouched', async () => {
    const w = await world('dead');
    const cookie = await w.cookieNow();
    const idOf = async (res: Response) => ((await res.json()) as { id: string }).id;
    const dead = await idOf(await postExport(cookie));
    const good = await idOf(await postExport(cookie));
    await files.put(w.tenantId, `exports/${dead}/contacts.jsonl`, Buffer.from('partial\n')); // what a half-run left behind
    expect(await files.list(w.tenantId, `exports/${dead}/`)).toHaveLength(1);
    await root.query(
      'update platform.work_item set drop_after = $1 where tenant_id = $2 and kind = $3 and ref_id = $4',
      [new Date(clock.now().getTime() - 3_600_000), w.tenantId, TENANT_EXPORT_KIND, dead],
    );
    await drain();
    clock.advance(EXPORT_LATE_FILES_MS); // the last look
    await drain();
    const row = (id: string) =>
      root
        .query('select state, error_code from platform.tenant_export where id = $1', [id])
        .then((r) => r.rows[0]);
    expect((await row(dead)).state).toBe('failed');
    expect((await row(dead)).error_code).toBeTruthy();
    expect(await files.list(w.tenantId, `exports/${dead}/`)).toEqual([]);
    const cleanup = await root.query(
      'select state from platform.work_item where tenant_id = $1 and kind = $2 and ref_id = $3',
      [w.tenantId, 'tenant.export_cleanup', dead],
    );
    expect(cleanup.rows.map((r) => r.state)).toEqual(['done']);
    // control: the other export ran and kept its files (the cleanup is for a failed export only)
    expect((await row(good)).state).toBe('done');
    expect((await files.list(w.tenantId, `exports/${good}/`)).length).toBeGreaterThan(0);
  });

  // M12-22: the deletion follows the state the item really ends in, and only by the worker that holds the claim
  const seen = async (w: World, id: string) => ({
    ...(await root.query('select state, error_code from platform.tenant_export where id = $1', [id])).rows[0],
    files: (await files.list(w.tenantId, `exports/${id}/`)).length > 0,
    cleanups: (
      await root.query(
        "select state from platform.work_item where tenant_id = $1 and kind = 'tenant.export_cleanup' and ref_id = $2",
        [w.tenantId, id],
      )
    ).rows.map((r) => r.state),
  });
  const UNTOUCHED = { state: 'running', error_code: null, files: true, cleanups: [] };
  /** runs `hook` when the named file of the export has been written */
  const afterFile = (id: string, name: string, hook: (key: string) => Promise<void>) => {
    const put = files.put.bind(files);
    return vi.spyOn(files, 'put').mockImplementation(async (tenantId, key, body) => {
      await put(tenantId, key, body);
      if (key.startsWith(`exports/${id}/`) && key.endsWith(`/${name}`)) await hook(key);
    });
  };
  const requested = async (w: World) =>
    ((await (await postExport(await w.cookieNow())).json()) as { id: string }).id;

  it('retries: one with tries left deletes nothing; when the last fails the row is failed and the files go', async () => {
    const w = await world('retries');
    const id = await requested(w);
    const spy = afterFile(id, 'manifest.json', async () => {
      throw new Error('synthetic storage failure');
    });
    try {
      for (let tries = 1; tries < 5; tries++) {
        await drain();
        expect(await seen(w, id)).toEqual(UNTOUCHED);
        clock.advance(31 * 60_000);
      }
      await drain();
    } finally {
      spy.mockRestore();
    }
    expect(await seen(w, id)).toEqual({
      state: 'failed',
      error_code: 'not_delivered',
      files: false,
      cleanups: ['ready'], // it looks once more, below
    });
  });

  it('M12-05: a file finished by a worker that died before it could look, after the cleanup had been: the last look takes it', async () => {
    const w = await world('died');
    const other = await runExport(w);
    const id = await requested(w);
    await root.query(
      "update platform.work_item set drop_after = $2 where kind = 'tenant.export' and ref_id = $1",
      [id, new Date(clock.now().getTime() - 1)],
    );
    await drain();
    expect(await seen(w, id)).toMatchObject({ state: 'failed', files: false, cleanups: ['ready'] });
    await files.put(w.tenantId, `exports/${id}/${uuidv7()}/contacts.jsonl`, Buffer.from('late\n'));
    clock.advance(EXPORT_LATE_FILES_MS);
    await drain();
    expect(await seen(w, id)).toMatchObject({ files: false, cleanups: ['done'] });
    expect((await storedFiles(w.tenantId, other.id)).size).toBeGreaterThan(1); // another export keeps its files
  });

  it('M12-05: a stale run that finishes its file after another worker completed the export: every file still matches the manifest, and its own file goes', async () => {
    const w = await world('overtaken');
    const id = await requested(w);
    let winner: Promise<void> | undefined;
    let staleKey = '';
    const put = files.put.bind(files);
    const spy = vi.spyOn(files, 'put').mockImplementation(async (tenantId, key, body) => {
      if (!winner && key.startsWith(`exports/${id}/`) && key.endsWith('/contacts.jsonl')) {
        // this worker stands still here: its lease ends, another worker takes the item and completes the export
        staleKey = key;
        clock.advance(31 * 60_000);
        winner = drain();
        await winner;
        expect(await seen(w, id)).toMatchObject({ state: 'done' });
        await put(tenantId, key, Buffer.from('{"id":"written too late"}\n'));
        return;
      }
      await put(tenantId, key, body);
    });
    await drain().finally(() => spy.mockRestore());
    const row = (await root.query('select manifest from platform.tenant_export where id = $1', [id])).rows[0];
    const manifest = row.manifest as ExportManifest;
    expect(staleKey).not.toBe('');
    expect(staleKey).not.toContain(String(manifest.run));
    expect(await exportIsWhole(files, w.tenantId, id, manifest)).toBe(true);
    for (const f of manifest.files) {
      const res = await download(await w.cookieNow(), id, f.name);
      expect(sha256(Buffer.from(await res.arrayBuffer())), f.name).toBe(f.sha256);
    }
    // nothing of the stale run is left: what it wrote before went with the cleanup, the last file with the run itself
    const keys = await files.list(w.tenantId, `exports/${id}/`);
    expect(keys.filter((k) => !k.startsWith(`exports/${id}/${manifest.run}/`))).toEqual([]);
    expect(keys).toHaveLength(manifest.files.length + 1);
  });

  it('a worker that lost its claim deletes nothing, though its try would have been the last; the export still ends done', async () => {
    const w = await world('stale');
    const id = await requested(w);
    await root.query('update platform.work_item set failures = 4 where ref_id = $1', [id]);
    const spy = afterFile(id, 'manifest.json', async () => {
      await root.query('update platform.work_item set attempt = attempt + 1 where ref_id = $1', [id]); // another took over
      throw new Error('synthetic storage failure');
    });
    await drain().finally(() => spy.mockRestore());
    expect(await seen(w, id)).toEqual(UNTOUCHED);
    clock.advance(31 * 60_000); // that one's lease ends too
    await drain();
    expect(await seen(w, id)).toEqual({ state: 'done', error_code: null, files: true, cleanups: ['ready'] });
    clock.advance(EXPORT_LATE_FILES_MS);
    await drain();
    expect(await seen(w, id)).toEqual({ state: 'done', error_code: null, files: true, cleanups: ['done'] });
  });

  it('a file finished after its export failed and was cleaned up is removed by the late run itself', async () => {
    const w = await world('late');
    const id = await requested(w);
    const spy = afterFile(id, 'contacts.jsonl', async () => {
      await root.query("update platform.work_item set state = 'dead', lease_until = null where ref_id = $1", [
        id,
      ]);
      await root.query(
        "update platform.tenant_export set state = 'failed', finished_at = $2, error_code = 'not_delivered' where id = $1",
        [id, clock.now()],
      );
      for (const key of await files.list(w.tenantId, `exports/${id}/`))
        if (!key.endsWith('/contacts.jsonl')) await files.delete(w.tenantId, key);
    });
    await drain().finally(() => spy.mockRestore());
    expect(await seen(w, id)).toEqual({
      state: 'failed',
      error_code: 'not_delivered',
      files: false,
      cleanups: [],
    });
  });
});

// ====================================================================================================================
describe('criterion 4: a suspended tenant', () => {
  it('an admin of a suspended tenant can request, run and download an export; a non-admin holding export.run is refused tenant_suspended (and accepted once active)', async () => {
    const w = await world('susp');
    const staff = await addMember(w.tenantId, 'susp-staff', FULL); // not admin-tier
    await setState(w.tenantId, 'suspended');
    try {
      const { id, cookie, answer } = await runExport(w); // POST 202, the job runs while suspended, GET shows done
      expect(answer.manifest?.files.length).toBeGreaterThan(0);
      const res = await download(cookie, id, 'contacts.jsonl');
      expect(res.status).toBe(200);
      expect(await res.text()).toContain(w.contactNames[0]);
      const refused = await postExport(await staff.cookie());
      expect(refused.status).toBe(403);
      expect(((await refused.json()) as { code: string }).code).toBe('tenant_suspended');
    } finally {
      await setState(w.tenantId, 'active');
    }
    expect((await postExport(await staff.cookie())).status).toBe(202); // control: the suspension was the reason
  });
});

// ====================================================================================================================
describe('the download goes through the API only', () => {
  it('no answer carries a file path, the storage key or a link; a name outside the manifest is a 404 like any unknown name', async () => {
    const w = await world('dl');
    const { id, cookie } = await runExport(w);
    const url = (path: string) => `${api.base}${path}`;
    const init = { ...withSession(cookie), redirect: 'manual' as const };
    const answers = [
      await capture(url(`/v1/exports/${id}`), init),
      await capture(url(`/v1/exports/${id}/files/contacts.jsonl`), init),
    ];
    const forbidden = [dir, 'crm-export-test-', ...encodings(encryptionKey), 'https://', 's3://'];
    for (const a of answers) {
      expect(a.status).toBe(200);
      const haystack = `${a.body}\n${a.headers.map(([k, v]) => `${k}: ${v}`).join('\n')}`;
      for (const f of forbidden)
        expect(haystack.includes(f), `an answer holds ${f.slice(0, 24)}`).toBe(false);
      expect(a.headers.some(([k]) => k === 'location')).toBe(false);
    }
    // a POST answer too
    const posted = await capture(url('/v1/exports'), {
      method: 'POST',
      ...withSession(await w.cookieNow(), {
        'content-type': 'application/json',
        'idempotency-key': uuidv7(),
      }),
      body: '{}',
    });
    expect(posted.status).toBe(202);
    for (const f of forbidden)
      expect(`${posted.body}${JSON.stringify(posted.headers)}`.includes(f)).toBe(false);

    // names the manifest does not list answer the same 404 whatever they are (no path walking, no other export's files)
    const unknownName = stable(await capture(url(`/v1/exports/${id}/files/not-listed.jsonl`), init));
    expect(unknownName.status).toBe(404);
    for (const name of [
      '..%2F..%2Fmanifest.json',
      '%2e%2e%2f%2e%2e%2fetc%2fpasswd',
      `..%2F${randomUUID()}%2Fcontacts.jsonl`,
      'contacts.jsonl%2F..%2Fcontacts.jsonl',
    ])
      expect(stable(await capture(url(`/v1/exports/${id}/files/${name}`), init)), name).toEqual(unknownName);
    // control: a listed name works
    expect((await download(cookie, id, 'contacts.jsonl')).status).toBe(200);
  });
});
