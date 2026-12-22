// M11-14 follow-up (PADR-031 step 5, PADR-045, 048, 081): offboarding reaches the OUTSIDE messaging systems of a tenant,
// proven against the real adapters talking to the local fakes (AGENTS.md "Always test": anything an external system drives).
// Written from the runbook (docs/runbooks/offboard-tenant.md step 5) and the header of src/app/offboarding.ts:
//   - a Gallabox connection: the provider webhook is deleted at Gallabox, the routes are disconnected, the number's row
//     stays (released to the tenant, never deleted), the key pair is removed from the secret store;
//   - a Meta Page: the platform's app is unsubscribed from the Page, the route disconnected, the Page token deleted;
//   - a WhatsApp number on Meta Cloud (no adapter yet): its stored secret is removed, the provider webhook is a manual
//     step (the runbook says so; nothing is called at Meta);
//   - after the deletion nothing of the tenant is left; another tenant's connections, secrets, routes and the calls the
//     fakes saw for it are untouched; a run that stopped between "marked removed" and "secret deleted" finishes on re-run.
// Real PostgreSQL 18, the real work queue, the real files helper on a temporary folder, the real Gallabox client over
// local HTTP, the real Graph client (its host rewritten to the local fake: the offboarding options carry no base URL).
// Synthetic data only; nothing leaves the machine.
import { createHash, randomBytes } from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { offboardingOutsideSteps } from '../src/app/offboarding.ts';
import { connectionDeps } from '../src/app/template-ports.ts';
import { registerTenantExport } from '../src/app/tenant-export.ts';
import { TestClock } from '../src/platform/clock/index.ts';
import { createFiles } from '../src/platform/files/index.ts';
import { addStaffMember, type IdentityKeys } from '../src/platform/identity/index.ts';
import { connectRoute, createWhatsAppConnection } from '../src/platform/inbound/index.ts';
import { connectMetaPage, createPageResolver, type PageDeps } from '../src/platform/leadads/connection.ts';
import { graphLeadAdsFromSecret, registerLeadSweep } from '../src/platform/leadads/index.ts';
import { connectGallaboxStored, registerMessagingKinds } from '../src/platform/messaging/index.ts';
import { createAccess, platformPermissions } from '../src/platform/policy/index.ts';
import { buildRuntime } from '../src/platform/runtime/index.ts';
import type { SecretRef } from '../src/platform/secrets/index.ts';
import {
  confirmReceipt,
  deleteTenant,
  exportForOffboarding,
  freezeTenant,
  requestOffboarding,
} from '../src/platform/tenancy/offboarding.ts';
import { WorkerPool } from '../src/platform/work/index.ts';
import { type ApiHarness, grantPermissions, makeSession, startApi, withSession } from './support/api.ts';
import { createTestDb, makeTenant, type TestDb } from './support/db.ts';
import { FAKE_ACCOUNT, FAKE_KEY, FAKE_SECRET, GallaboxFake } from './support/gallabox-fake.ts';
import { testKeys } from './support/identity.ts';
import { WatchedSecrets } from './support/leadads-page-rig.ts';
import { FAKE_APP_ID, FAKE_TOKEN, FAKE_VERSION, MetaGraphFake } from './support/meta-graph-fake.ts';

const BASE = 'https://crm.example.test';
const OPS = { operator: 'ops.handle', ticket: 'OPS-1414' };
const ADMIN = ['export.run', 'health_data.view', 'sensitive_data.view', 'revenue.view', 'roles.manage'];
const DAY = 86_400_000;
const POOLS = ['a', 'b', 'c', 'd', 'e'] as const;

/** A secret store whose next N `remove` calls of chosen references fail, as a store that goes down half way through a run. */
class FlakySecrets extends WatchedSecrets {
  readonly failNext = new Map<string, number>();
  override async remove(ref: SecretRef): Promise<void> {
    const left = this.failNext.get(ref) ?? 0;
    if (left > 0) {
      this.failNext.set(ref, left - 1);
      throw new Error('secret store unavailable (injected)');
    }
    return super.remove(ref);
  }
}

let t: TestDb;
let root: Awaited<ReturnType<TestDb['raw']>>;
let api: ApiHarness;
let dir: string;
let gallabox: GallaboxFake;
let meta: MetaGraphFake;
let realFetch: typeof fetch;
const clock = new TestClock('2026-12-22T09:00:00Z');
const keys: IdentityKeys = testKeys();
const runtime = buildRuntime(clock);
const registry = runtime.registry;
registerMessagingKinds(registry, { clock, alert: { silent: () => undefined, recovered: () => undefined } });
const secrets = new FlakySecrets();
let seq = 0;

const graph = () =>
  graphLeadAdsFromSecret(secrets, 'unused', {
    version: FAKE_VERSION,
    appId: FAKE_APP_ID,
    clock,
    baseUrl: meta.baseUrl,
  });
const pageDeps = (): PageDeps => ({
  db: t.db,
  secrets,
  clock,
  registry,
  openChannel: (ref) =>
    graphLeadAdsFromSecret(secrets, ref, {
      version: FAKE_VERSION,
      appId: FAKE_APP_ID,
      clock,
      baseUrl: meta.baseUrl,
    }),
});
const steps = (over: Partial<Parameters<typeof offboardingOutsideSteps>[0]> = {}) =>
  offboardingOutsideSteps({
    db: t.db,
    clock,
    registry,
    secrets,
    publicBaseUrl: BASE,
    gallaboxBaseUrl: gallabox.baseUrl,
    meta: { appId: FAKE_APP_ID, graphVersion: FAKE_VERSION },
    ...over,
  });
const stepByName = (name: string, over?: Parameters<typeof steps>[0]) => {
  const s = steps(over).find((x) => x.system === name);
  if (!s) throw new Error(`no step ${name}`);
  return s;
};

beforeAll(async () => {
  t = await createTestDb({ appPoolSize: 8 });
  root = await t.raw('postgres');
  // the sweep and the question read a Page connect queues need their kinds registered, as in the leadads rig
  registerLeadSweep(registry, {
    clock,
    resolve: createPageResolver({ db: t.db, openChannel: pageDeps().openChannel }),
  });
  dir = mkdtempSync(join(tmpdir(), 'crm-offboarding-outside-'));
  gallabox = new GallaboxFake();
  await gallabox.start();
  meta = new MetaGraphFake();
  await meta.start();
  // the Graph client of the offboarding step has no base URL option: its host is rewritten to the fake, any other
  // address is refused, so nothing can leave the machine
  realFetch = globalThis.fetch;
  globalThis.fetch = ((input: Parameters<typeof fetch>[0], init?: RequestInit) => {
    const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
    if (url.startsWith('https://graph.facebook.com'))
      return realFetch(url.replace('https://graph.facebook.com', meta.baseUrl), init);
    if (url.startsWith('http://127.0.0.1')) return realFetch(input, init);
    throw new Error(`blocked outside request: ${new URL(url).host}`);
  }) as typeof fetch;
  const files = createFiles({ dir, encryptionKey: randomBytes(32) });
  registerTenantExport(registry, { db: t.db, clock, files });
  api = await startApi(t.db, clock, { registry, permissions: platformPermissions(), files });
  filesHelper = files;
}, 120_000);
afterAll(async () => {
  globalThis.fetch = realFetch;
  await api?.stop();
  await gallabox?.stop();
  await meta?.stop();
  await t?.dispose();
  rmSync(dir, { recursive: true, force: true });
});
let filesHelper: ReturnType<typeof createFiles>;

// ---- seeding: one tenant's three outside connections ------------------------------------------------------------------
interface Seeded {
  tenantId: string;
  gallaboxId: string;
  gallaboxSecret: string;
  gallaboxChannel: string;
  webhookId: string;
  pageId: string;
  pageConnId: string;
  pageSecret: string;
  cloudId: string;
  cloudSecret: string;
  cloudPhoneId: string;
}

async function seedOutside(tenantId: string): Promise<Seeded> {
  const n = ++seq;
  // Gallabox: the key pair is stored, the real connect registers the webhook at the (fake) provider
  const gallaboxChannel = `chan-offboard-${n}`;
  // the fake serves the templates of one channel at a time (its health check is scoped to the channel): point it here
  gallabox.channelId = gallaboxChannel;
  gallabox.clearTemplates();
  gallabox.addTemplate('hello_world', 'en', 'UTILITY', 'approved');
  const gallaboxSecret = await secrets.put(
    'gallabox_keys',
    JSON.stringify({ apiKey: FAKE_KEY, apiSecret: FAKE_SECRET }),
  );
  const deps = connectionDeps({
    db: t.db,
    clock,
    registry,
    secrets,
    publicBaseUrl: BASE,
    gallaboxBaseUrl: gallabox.baseUrl,
  });
  if (!deps) throw new Error('no connection deps');
  const view = await connectGallaboxStored(deps, tenantId, {
    secretRef: gallaboxSecret,
    accountId: FAKE_ACCOUNT,
    channelId: gallaboxChannel,
    displayPhone: `+971 4 000 ${String(1000 + n)}`,
  });
  const row = await root.query(
    'select provider_webhook_id, route_id from inbound.whatsapp_connection where id = $1',
    [view.id],
  );
  const webhookId: string = row.rows[0].provider_webhook_id;
  expect(gallabox.webhooks.has(webhookId)).toBe(true);

  // Meta Page: a page the fake knows, a token for it, the real connect subscribes the app
  const pageId = `16500${String(n).padStart(3, '0')}`;
  meta.harness(graph()).seedForm({ pageId, formId: `2${pageId}` });
  const pageSecret = await secrets.put('meta_page_token', FAKE_TOKEN);
  const page = await connectMetaPage(pageDeps(), tenantId, {
    secretRef: pageSecret,
    pageId,
    pageName: 'Synthetic Offboarding Page',
  });

  // Meta Cloud WhatsApp number (no adapter): a route, a connection and its stored secret
  const cloudPhoneId = `pn_offboard_${n}`;
  const cloudSecret = await secrets.put('whatsapp_cloud_token', `synthetic-cloud-token-${n}`);
  const cloudId = await t.db.withConnector(tenantId, async (tx) =>
    createWhatsAppConnection(tx, {
      routeId: await connectRoute(tx, 'whatsapp', cloudPhoneId),
      phoneNumberId: cloudPhoneId,
      displayPhone: `+971 4 111 ${String(1000 + n)}`,
      wabaId: `waba_offboard_${n}`,
    }),
  );
  await root.query(`update inbound.whatsapp_connection set secret_ref = $2 where id = $1`, [
    cloudId,
    cloudSecret,
  ]);

  return {
    tenantId,
    gallaboxId: view.id,
    gallaboxSecret,
    gallaboxChannel,
    webhookId,
    pageId,
    pageConnId: page.id,
    pageSecret,
    cloudId,
    cloudSecret,
    cloudPhoneId,
  };
}

// ---- reading state -------------------------------------------------------------------------------------------------------
const alive = (ref: string) => secrets.live.has(ref);
const routes = async (tenantId: string) =>
  (
    await root.query(
      'select external_id, system, status from inbound.route where tenant_id = $1 order by external_id',
      [tenantId],
    )
  ).rows as { external_id: string; system: string; status: string }[];
const connStatus = async (table: 'whatsapp_connection' | 'meta_page_connection', id: string) =>
  (await root.query(`select status from inbound.${table} where id = $1`, [id])).rows[0]?.status as
    | string
    | undefined;
/** Does Meta (the fake) still list the platform's app on the Page? Asked through the wire, as a lead-ads check would. */
const subscribed = async (pageId: string): Promise<boolean> => {
  const res = await fetch(`${meta.baseUrl}/${FAKE_VERSION}/${pageId}/subscribed_apps`, {
    headers: { authorization: `Bearer ${FAKE_TOKEN}` },
  });
  const body = (await res.json()) as { data: { id: string }[] };
  return body.data.some((a) => a.id === FAKE_APP_ID);
};
const gallaboxDeletes = () =>
  gallabox.requests.filter((r) => r.method === 'DELETE').map((r) => r.url.replace('/devapi/webhooks/', ''));
const metaUnsubscribes = () =>
  meta.requests.filter((r) => r.method === 'DELETE').map((r) => new URL(r.url).pathname.split('/')[2] ?? '');

// ---- the full path to step 5 -------------------------------------------------------------------------------------------
async function drain(): Promise<void> {
  const catalogue = platformPermissions();
  for (let i = 0; i < 50; i++) {
    const rounds = await Promise.all(
      POOLS.map((pool) =>
        new WorkerPool(t.db, registry, clock, {
          pool,
          workerId: `offboarding-outside-${pool}`,
          concurrency: 4,
          holdsPermission: (tx, membershipId, permission, locationId) =>
            createAccess({ tx, catalogue, actor: { kind: 'membership', id: membershipId }, clock }).can(
              permission,
              locationId ?? undefined,
            ),
        }).runOnce(),
      ),
    );
    if (rounds.every((r) => r.length === 0)) return;
  }
  throw new Error('queue did not drain');
}

/** Steps 1-4 for a tenant (an admin downloads the manifest and sends its checksum); the clock moves to the wait's end. */
async function toStepFive(tenantId: string): Promise<void> {
  const m = await addStaffMember(t.db, keys, { tenantId, email: `outside-admin-${++seq}@example.invalid` });
  await grantPermissions(t.db, tenantId, { kind: 'membership', id: m.membershipId }, ADMIN);
  const actor = { tenantId, ...OPS, clock };
  await requestOffboarding(t.db, actor);
  await freezeTenant(t.db, actor);
  const { exportId } = await exportForOffboarding(t.db, {
    ...actor,
    adminMembershipId: m.membershipId,
    registry,
  });
  await drain();
  const cookie = await makeSession(t.db, tenantId, m.membershipId, clock.now(), ADMIN);
  const res = await fetch(`${api.base}/v1/exports/${exportId}/files/manifest.json`, {
    ...withSession(cookie),
    redirect: 'manual',
  });
  expect(res.status).toBe(200);
  const digest = createHash('sha256')
    .update(Buffer.from(await res.arrayBuffer()))
    .digest('hex');
  const { waitUntil } = await confirmReceipt(t.db, { ...actor, sha256: digest });
  clock.set(new Date(waitUntil.getTime() + DAY / 24));
}

// =====================================================================================================================
describe('step 5 removes the tenant at the outside messaging systems and nothing of another tenant', () => {
  let A: Seeded;
  let B: Seeded;
  let report: Awaited<ReturnType<typeof deleteTenant>>;

  beforeAll(async () => {
    A = await seedOutside((await makeTenant(t.db, 'Outside Alpha', 'AE')).tenantId);
    B = await seedOutside((await makeTenant(t.db, 'Outside Beta', 'AE')).tenantId);
    await toStepFive(A.tenantId);
  }, 180_000);

  it('the seeding is real for both tenants (so the later "nothing left" cannot be an empty fixture)', async () => {
    for (const s of [A, B]) {
      expect(alive(s.gallaboxSecret) && alive(s.pageSecret) && alive(s.cloudSecret)).toBe(true);
      expect(gallabox.webhooks.has(s.webhookId)).toBe(true);
      expect(await subscribed(s.pageId)).toBe(true);
      expect(await connStatus('whatsapp_connection', s.gallaboxId)).toBe('active');
      expect(await connStatus('meta_page_connection', s.pageConnId)).toBe('active');
      expect((await routes(s.tenantId)).length).toBeGreaterThanOrEqual(3);
    }
    expect(A.webhookId).not.toBe(B.webhookId);
  });

  it('deleting tenant A calls Gallabox to delete A webhook, unsubscribes A Page at Meta and deletes every secret of A', async () => {
    gallabox.requests.length = 0;
    meta.requests.length = 0;
    report = await deleteTenant(t.db, {
      tenantId: A.tenantId,
      ...OPS,
      clock,
      files: filesHelper,
      outside: steps(),
      acceptNotExported: true,
    });
    expect(report.alreadyDeleted).toBe(false);
    // the report counts what each outside system removed: two WhatsApp connections, one Page, no Unite credential
    expect(report.outside).toMatchObject({ whatsapp: 2, meta_pages: 1, unite: 0 });
    // Gallabox: exactly A's webhook was deleted, at the provider
    expect(gallaboxDeletes()).toEqual([A.webhookId]);
    expect(gallabox.webhooks.has(A.webhookId)).toBe(false);
    // Meta: exactly A's Page was unsubscribed, and it is gone from the Page
    expect(metaUnsubscribes()).toEqual([A.pageId]);
    expect(await subscribed(A.pageId)).toBe(false);
    // every secret of A is gone from the store
    for (const ref of [A.gallaboxSecret, A.pageSecret, A.cloudSecret]) expect(alive(ref), ref).toBe(false);
    // Meta Cloud is the by-hand case of the runbook: its secret goes, nothing is called at Meta for the number
    expect(meta.requests.filter((r) => r.url.includes(A.cloudPhoneId))).toEqual([]);
  });

  it('after step 5 no route and no connection row of A is left, and the tenant is a tombstone', async () => {
    expect(await routes(A.tenantId)).toEqual([]);
    for (const table of ['whatsapp_connection', 'meta_page_connection']) {
      const n = await root.query(`select count(*)::int as n from inbound.${table} where tenant_id = $1`, [
        A.tenantId,
      ]);
      expect(n.rows[0].n, table).toBe(0);
    }
    expect(
      (await root.query('select state from platform.tenant where id = $1', [A.tenantId])).rows[0].state,
    ).toBe('deleted');
  });

  it('isolation: tenant B keeps its connections, routes, secrets and webhook; the fakes saw no call for B', async () => {
    expect(gallabox.webhooks.has(B.webhookId)).toBe(true);
    expect(await subscribed(B.pageId)).toBe(true);
    expect(gallaboxDeletes()).not.toContain(B.webhookId);
    expect(metaUnsubscribes()).not.toContain(B.pageId);
    for (const ref of [B.gallaboxSecret, B.pageSecret, B.cloudSecret]) expect(alive(ref), ref).toBe(true);
    expect(await connStatus('whatsapp_connection', B.gallaboxId)).toBe('active');
    expect(await connStatus('whatsapp_connection', B.cloudId)).toBe('active');
    expect(await connStatus('meta_page_connection', B.pageConnId)).toBe('active');
    const bRoutes = await routes(B.tenantId);
    expect(bRoutes.length).toBeGreaterThanOrEqual(3);
    expect(bRoutes.every((r) => r.status === 'connected' || r.status === 'active')).toBe(true);
    // B can still read its own secrets through the store (a value, not just a reference)
    expect(await secrets.reveal(B.pageSecret as SecretRef)).toBe(FAKE_TOKEN);
  });

  it('a later webhook for the deleted A Page and number is parked: A routes no longer resolve, B routes still do', async () => {
    const resolve = async (system: string, external: string) =>
      (
        await root.query('select tenant_id from inbound.route where system = $1 and external_id = $2', [
          system,
          external,
        ])
      ).rows[0]?.tenant_id as string | undefined;
    expect(await resolve('meta_leadgen', A.pageId)).toBeUndefined();
    expect(await resolve('whatsapp', A.cloudPhoneId)).toBeUndefined();
    expect(await resolve('meta_leadgen', B.pageId)).toBe(B.tenantId);
    expect(await resolve('whatsapp', B.cloudPhoneId)).toBe(B.tenantId);
  });
});

// =====================================================================================================================
describe('the outside steps on their own: a number is released not deleted; a stopped run finishes on re-run', () => {
  it('Gallabox: the webhook is deleted at the provider, the routes are disconnected, the row and the number stay; Cloud keeps its row, loses its secret', async () => {
    const C = await seedOutside((await makeTenant(t.db, 'Outside Gamma', 'AE')).tenantId);
    gallabox.requests.length = 0;
    meta.requests.length = 0;

    expect(await stepByName('whatsapp').run(C.tenantId)).toBe(2);
    expect(await stepByName('meta_pages').run(C.tenantId)).toBe(1);

    expect(gallaboxDeletes()).toEqual([C.webhookId]);
    expect(gallabox.webhooks.has(C.webhookId)).toBe(false);
    // released to the tenant, not deleted: the row stays, marked removed, with its display number
    const g = await root.query(
      'select status, display_phone, route_id from inbound.whatsapp_connection where id = $1',
      [C.gallaboxId],
    );
    expect(g.rows[0].status).toBe('removed');
    expect(g.rows[0].display_phone).toContain('+971');
    const routeStatuses = Object.fromEntries(
      (await routes(C.tenantId)).map((r) => [r.external_id, r.status]),
    );
    expect(routeStatuses[C.gallaboxChannel]).toBe('disconnected');
    expect(routeStatuses[C.pageId]).toBe('disconnected');
    // the Page: unsubscribed, marked removed, the token gone
    expect(metaUnsubscribes()).toEqual([C.pageId]);
    expect(await connStatus('meta_page_connection', C.pageConnId)).toBe('removed');
    // the Cloud number: its row stays as it was (webhook by hand), its secret is gone
    expect(await connStatus('whatsapp_connection', C.cloudId)).toBe('active');
    for (const ref of [C.gallaboxSecret, C.pageSecret, C.cloudSecret]) expect(alive(ref), ref).toBe(false);

    // a run again changes nothing and fails nowhere
    await expect(stepByName('whatsapp').run(C.tenantId)).resolves.toBeGreaterThanOrEqual(0);
    await expect(stepByName('meta_pages').run(C.tenantId)).resolves.toBe(0);
    expect(gallaboxDeletes()).toEqual([C.webhookId]);
    expect(metaUnsubscribes()).toEqual([C.pageId]);
  });

  it('a crash between "marked removed" and the secret delete leaves an orphaned secret; the re-run removes it', async () => {
    const D = await seedOutside((await makeTenant(t.db, 'Outside Delta', 'AE')).tenantId);
    // the store goes down for the whole run: the Gallabox key pair fails at its removal (right after the row is marked
    // removed), the Page token at the adapter's removal and again at the step's own sweep of removed Pages
    secrets.failNext.set(D.gallaboxSecret, 1);
    secrets.failNext.set(D.pageSecret, 2);

    await stepByName('whatsapp')
      .run(D.tenantId)
      .catch(() => undefined);
    await stepByName('meta_pages')
      .run(D.tenantId)
      .catch(() => undefined);

    // the stopped run really left the state the crash leaves: marked removed, secret still in the store
    expect(await connStatus('whatsapp_connection', D.gallaboxId)).toBe('removed');
    expect(await connStatus('meta_page_connection', D.pageConnId)).toBe('removed');
    expect(alive(D.gallaboxSecret)).toBe(true);
    expect(alive(D.pageSecret)).toBe(true);
    expect(alive(D.cloudSecret)).toBe(true);

    // the re-run finishes: every orphan is removed, and the provider is not called a second time for the same webhook
    gallabox.requests.length = 0;
    meta.requests.length = 0;
    await stepByName('whatsapp').run(D.tenantId);
    await stepByName('meta_pages').run(D.tenantId);
    for (const ref of [D.gallaboxSecret, D.pageSecret, D.cloudSecret]) expect(alive(ref), ref).toBe(false);
    expect(gallaboxDeletes()).toEqual([]);
    expect(metaUnsubscribes()).toEqual([]);
    expect([...secrets.failNext.values()]).toEqual([0, 0]);
  });

  it('refused, not skipped: a tenant that has a connection while this process has no secret store or no Meta app fails the step; one with none passes', async () => {
    const E = await seedOutside((await makeTenant(t.db, 'Outside Epsilon', 'AE')).tenantId);
    const empty = (await makeTenant(t.db, 'Outside Zeta', 'AE')).tenantId;
    await expect(stepByName('whatsapp', { secrets: undefined }).run(E.tenantId)).rejects.toThrow(
      /cannot be reached/,
    );
    await expect(stepByName('meta_pages', { meta: undefined }).run(E.tenantId)).rejects.toThrow(
      /cannot be reached/,
    );
    // nothing was removed by the refused runs
    expect(alive(E.gallaboxSecret) && alive(E.pageSecret) && alive(E.cloudSecret)).toBe(true);
    expect(gallabox.webhooks.has(E.webhookId)).toBe(true);
    expect(await subscribed(E.pageId)).toBe(true);
    // a tenant with no outside connection needs no means
    expect(await stepByName('whatsapp', { secrets: undefined }).run(empty)).toBe(0);
    expect(await stepByName('meta_pages', { secrets: undefined, meta: undefined }).run(empty)).toBe(0);
  });
});
