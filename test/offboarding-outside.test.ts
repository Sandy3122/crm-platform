// M11-14 follow-up (PADR-031 step 5, PADR-045, 048, 081): offboarding reaches the OUTSIDE messaging systems of a tenant,
// proven against the real adapters talking to the local fakes (AGENTS.md "Always test": anything an external system drives).
// Written from the runbook (docs/runbooks/offboard-tenant.md step 5) and the header of src/app/offboarding.ts:
//   - a Gallabox connection: the provider webhook is deleted at Gallabox, the routes are disconnected, the number's row
//     stays (released to the tenant, never deleted), the key pair is removed from the secret store;
//   - a Meta Page: the platform's app is unsubscribed from the Page, the route disconnected, the Page token deleted;
//   - a WhatsApp number on Meta Cloud (no adapter yet): its stored secret is removed, the provider webhook is a manual
//     step (the runbook says so; nothing is called at Meta);
//   - after the deletion nothing of the tenant is left; another tenant's connections, secrets, routes and the calls the
//     fakes saw for it are untouched; a run that stopped between "marked removed" and "secret deleted" finishes on re-run;
//   - M12-07: the secret of a setup that never finished goes before its request row; a moved clinic's number and Page,
//     connected again in its new tenant, are not touched by the deletion of the old one.
// Real PostgreSQL 18, the real work queue, the real files helper on a temporary folder, the real Gallabox client over
// local HTTP, the real Graph client (its host rewritten to the local fake: the offboarding options carry no base URL).
// Synthetic data only; nothing leaves the machine.
import { createHash, createHmac, randomBytes } from 'node:crypto';
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { offboardingOutsideSteps, webhookRemovedByHand } from '../src/app/offboarding.ts';
import { connectionDeps } from '../src/app/template-ports.ts';
import { registerTenantExport } from '../src/app/tenant-export.ts';
import { registerConversationPermissions } from '../src/modules/conversation/index.ts';
import { TestClock } from '../src/platform/clock/index.ts';
import type { TenantTx } from '../src/platform/db/index.ts';
import { createWebhookEgress } from '../src/platform/egress/index.ts';
import { EXPORT_FORMAT_VERSION, notExportedIn } from '../src/platform/export/index.ts';
import { createFiles, type Files } from '../src/platform/files/index.ts';
import { addStaffMember, type IdentityKeys } from '../src/platform/identity/index.ts';
import { connectRoute, createWhatsAppConnection } from '../src/platform/inbound/index.ts';
import { connectMetaPage, createPageResolver, type PageDeps } from '../src/platform/leadads/connection.ts';
import { graphLeadAdsFromSecret, registerLeadSweep, removeMetaPage } from '../src/platform/leadads/index.ts';
import {
  createPageRequest,
  PAGE_REQUEST_KIND,
  registerPageRequestKinds,
} from '../src/platform/leadads/requests.ts';
import { createLogger } from '../src/platform/log/index.ts';
import {
  type ConnectDeps,
  connectGallaboxStored,
  createConnectionRequest,
  registerConnectionRequestKind,
  registerMessagingKinds,
  removeConnection,
} from '../src/platform/messaging/index.ts';
import { createAccess, platformPermissions } from '../src/platform/policy/index.ts';
import { buildRuntime } from '../src/platform/runtime/index.ts';
import { newSecretRef, type SecretRef } from '../src/platform/secrets/index.ts';
import {
  confirmReceipt,
  deleteTenant,
  exportForOffboarding,
  freezeTenant,
  OffboardingRefused,
  type OutsideSystemStep,
  requestOffboarding,
} from '../src/platform/tenancy/offboarding.ts';
import { registerWebhookKeySweep } from '../src/platform/webhooks/index.ts';
import { WorkerPool } from '../src/platform/work/index.ts';
import { type ApiHarness, grantPermissions, makeSession, startApi, withSession } from './support/api.ts';
import { createTestDb, makeTenant, type TestDb } from './support/db.ts';
import { FAKE_ACCOUNT, FAKE_KEY, FAKE_SECRET, GallaboxFake } from './support/gallabox-fake.ts';
import { testKeys } from './support/identity.ts';
import { FAKE_APP_ID, FAKE_TOKEN, FAKE_VERSION, MetaGraphFake } from './support/meta-graph-fake.ts';
import { WatchedSecrets } from './support/secrets.ts';
import { registerClient } from './support/service-client.ts';

const BASE = 'https://crm.example.test';
const APP_SECRET = 'offboarding-outside-app-secret-synthetic';
const OPS = { operator: 'ops.handle', ticket: 'OPS-1414' };
const ADMIN = [
  'export.run',
  'health_data.view',
  'sensitive_data.view',
  'revenue.view',
  'conversations.view',
  'roles.manage',
];
const DAY = 86_400_000;
const POOLS = ['a', 'b', 'c', 'd', 'e'] as const;

/** A secret store whose next N `remove` calls of chosen references fail, as a store that goes down half way through a run. */
class FlakySecrets extends WatchedSecrets {
  readonly failNext = new Map<string, number>();
  /** the store does its work, but the answer never arrives (a timeout, a crash right after) */
  readonly removeThenFail = new Set<string>();
  /** M12-06c: how many times the call that removes everything of a tenant fails */
  failAll = 0;
  override async removeAllOf(tenantId: string): Promise<number> {
    if (this.failAll > 0) {
      this.failAll--;
      throw new Error(`secret store: no list, near ${this.refs(tenantId).join()}`);
    }
    return super.removeAllOf(tenantId);
  }
  /** runs right after a secret was removed, before the caller goes on */
  afterRemove: ((ref: string) => Promise<void>) | undefined;
  override async remove(ref: SecretRef): Promise<void> {
    if (this.removeThenFail.delete(ref)) {
      await super.remove(ref);
      throw new Error(`secret store: no answer for ${ref}`);
    }
    const left = this.failNext.get(ref) ?? 0;
    if (left > 0) {
      this.failNext.set(ref, left - 1);
      throw new Error('secret store unavailable (injected)');
    }
    await super.remove(ref);
    await this.afterRemove?.(ref);
  }
}

let t: TestDb;
let root: Awaited<ReturnType<TestDb['raw']>>;
let api: ApiHarness;
let dir: string;
let files: Files;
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
let lateWa: ConnectDeps | undefined;
let latePage: Partial<PageDeps> | undefined;
const alerts: { event: string; connectionId: string }[] = [];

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
  registerConnectionRequestKind(registry, {
    db: t.db,
    registry,
    clock,
    logger: createLogger({ clock, destination: { write: () => true } as never }),
    // set by the late-worker tests only: elsewhere this worker cannot reach the provider
    get connectDeps() {
      return lateWa;
    },
    displayPhoneOf: async () => '+971 4 000 7000',
  });
  registerPageRequestKinds(registry, {
    ...pageDeps(),
    get db() {
      return latePage?.db ?? t.db;
    },
    openChannel: (ref) => (latePage?.openChannel ?? pageDeps().openChannel)(ref),
    alert: (e) => alerts.push(e),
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
  files = createFiles({ dir, encryptionKey: randomBytes(32) });
  registerTenantExport(registry, { db: t.db, clock, files });
  api = await startApi(t.db, clock, {
    registry,
    permissions: registerConversationPermissions(platformPermissions()),
    files,
    webhooks: { appSecret: APP_SECRET },
    gallabox: { parkKey: APP_SECRET },
  });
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
    tenantId,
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
  const pageSecret = await secrets.put(tenantId, 'meta_page_token', FAKE_TOKEN);
  const page = await connectMetaPage(pageDeps(), tenantId, {
    secretRef: pageSecret,
    pageId,
    pageName: 'Synthetic Offboarding Page',
  });

  // Meta Cloud WhatsApp number (no adapter): a route, a connection and its stored secret
  const cloudPhoneId = `pn_offboard_${n}`;
  const cloudSecret = await secrets.put(tenantId, 'whatsapp_cloud_token', `synthetic-cloud-token-${n}`);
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
  const catalogue = registerConversationPermissions(platformPermissions());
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

/**
 * Steps 1-4 for a tenant (an admin downloads the manifest and sends its checksum); the clock moves to the wait's end. With
 * `workerStandsStill` a worker still holds work of the clinic: the export waits until it is given up as dead (M12-28).
 */
async function toStepFive(tenantId: string, workerStandsStill = false): Promise<void> {
  const m = await addStaffMember(t.db, keys, { tenantId, email: `outside-admin-${++seq}@example.invalid` });
  await grantPermissions(t.db, tenantId, { kind: 'membership', id: m.membershipId }, ADMIN);
  const actor = { tenantId, ...OPS, clock };
  await requestOffboarding(t.db, actor);
  await freezeTenant(t.db, actor);
  const { exportId } = await exportForOffboarding(t.db, {
    ...actor,
    adminMembershipId: m.membershipId,
    permissions: registerConversationPermissions(platformPermissions()),
    registry,
  });
  await drain();
  if (workerStandsStill) {
    const waiting = await root.query('select state, error_code from platform.tenant_export where id = $1', [
      exportId,
    ]);
    expect(waiting.rows).toEqual([{ state: 'queued', error_code: 'work_in_flight' }]);
    clock.advance(20 * 60_000); // its lease and the margin of 15 minutes
    await drain();
  }
  const cookie = await makeSession(t.db, tenantId, m.membershipId, clock.now(), ADMIN);
  const res = await fetch(`${api.base}/v1/exports/${exportId}/files/manifest.json`, {
    ...withSession(cookie),
    redirect: 'manual',
  });
  expect(res.status).toBe(200);
  const digest = createHash('sha256')
    .update(Buffer.from(await res.arrayBuffer()))
    .digest('hex');
  const { waitUntil } = await confirmReceipt(t.db, { ...actor, files, sha256: digest });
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
      secrets,
      outside: steps(),
      acceptNotExported: notExportedIn(EXPORT_FORMAT_VERSION).map((c) => c.code),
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

// =====================================================================================================================
// M12-07: the secret of a WhatsApp or Meta setup that never finished. Only its request row names it.
interface Pending {
  waSecret: string;
  waId: string;
  metaSecret: string;
  metaId: string;
}
async function seedWa(tenantId: string, secretRef?: string): Promise<{ id: string; ref: string }> {
  const ref =
    secretRef ??
    (await secrets.put(
      tenantId,
      'gallabox_keys',
      JSON.stringify({ apiKey: `pending-key-${++seq}`, apiSecret: 'x' }),
    ));
  const { id } = await t.db.withTenant(tenantId, (tx) =>
    createConnectionRequest(tx, registry, clock, {
      kind: 'connect',
      idempotencyKey: `wa-${++seq}`,
      secretRef: ref,
      accountId: FAKE_ACCOUNT,
      channelId: `chan-pending-${seq}`,
      correlationId: tenantId,
    }),
  );
  return { id, ref };
}
async function seedMeta(tenantId: string): Promise<{ id: string; ref: string }> {
  const ref = await secrets.put(tenantId, 'meta_page_token', `pending-page-token-${++seq}`);
  const { id } = await t.db.withTenant(tenantId, (tx) =>
    createPageRequest(tx, registry, clock, {
      kind: 'connect',
      idempotencyKey: `meta-${++seq}`,
      secretRef: ref,
      pageId: `9${seq}`,
      pageName: 'Synthetic Pending Page',
      correlationId: tenantId,
    }),
  );
  return { id, ref };
}
async function seedPending(tenantId: string): Promise<Pending> {
  const wa = await seedWa(tenantId);
  const page = await seedMeta(tenantId);
  return { waSecret: wa.ref, waId: wa.id, metaSecret: page.ref, metaId: page.id };
}
const request = async (table: 'connection_request' | 'meta_page_request', id: string) =>
  (await root.query(`select status, secret_ref from inbound.${table} where id = $1`, [id])).rows[0] as
    | { status: string; secret_ref: string | null }
    | undefined;
const stateOf = async (id: string) =>
  (await root.query('select state from platform.tenant where id = $1', [id])).rows[0].state as string;
const events = async (id: string) =>
  (
    await root.query(
      'select action, data from platform.tenant_offboarding_event where tenant_id = $1 order by id',
      [id],
    )
  ).rows as { action: string; data: Record<string, unknown> }[];
/** the refusal of a deletion: its code, the step it stopped at, and everything it says as text */
async function refusedAt(
  p: Promise<unknown>,
): Promise<{ code: string; system: string | undefined; text: string }> {
  try {
    await p;
  } catch (e) {
    if (e instanceof OffboardingRefused)
      return { code: e.code, system: e.system, text: `${e.stack} ${JSON.stringify(e)} ${String(e.cause)}` };
    throw e;
  }
  throw new Error('the deletion was not refused');
}
const tenantAt5 = async (label: string): Promise<string> => {
  const { tenantId } = await makeTenant(t.db, label, 'AE');
  await toStepFive(tenantId);
  return tenantId;
};
const del = (tenantId: string, outside: OutsideSystemStep[] = steps(), more: object = {}) =>
  deleteTenant(t.db, {
    tenantId,
    ...OPS,
    clock,
    files: filesHelper,
    secrets,
    outside,
    acceptNotExported: notExportedIn(EXPORT_FORMAT_VERSION).map((c) => c.code),
    ...more,
  });
const SETUP = { code: 'outside_failed', system: 'setup_requests' };

describe('M12-07: a setup that never finished leaves no secret behind', () => {
  it('a store that fails half way stops the deletion before any row goes; the second run finishes; another tenant keeps its request and secret', async () => {
    const { tenantId: a } = await makeTenant(t.db, 'Pending Alpha', 'AE');
    const { tenantId: b } = await makeTenant(t.db, 'Pending Beta', 'AE');
    const A = await seedPending(a);
    await toStepFive(a);
    const B = await seedPending(b); // after the workers ran: they would end the request of an open clinic
    // a half written file that no key names
    mkdirSync(join(dir, a, 'exports'), { recursive: true });
    writeFileSync(join(dir, a, 'exports', '.tmp-half'), 'x');

    secrets.failNext.set(A.metaSecret, 1);
    const first = await refusedAt(del(a));
    expect(first).toMatchObject(SETUP);
    // the first secret is gone and its row says so; the second is there and its row still names it
    expect(alive(A.waSecret)).toBe(false);
    expect(await request('connection_request', A.waId)).toEqual({ status: 'failed', secret_ref: null });
    expect(alive(A.metaSecret)).toBe(true);
    expect(await request('meta_page_request', A.metaId)).toEqual({
      status: 'pending',
      secret_ref: A.metaSecret,
    });
    expect(await stateOf(a)).toBe('offboarding');
    expect((await events(a)).map((e) => e.action)).not.toContain('offboarding.files_deleted');
    expect((await events(a)).at(-1)).toMatchObject({
      action: 'offboarding.outside_failed',
      data: { system: 'setup_requests' },
    });

    const report = await del(a);
    expect(report.outside).toMatchObject({ setup_requests: 1 });
    expect(alive(A.metaSecret)).toBe(false);
    expect(await request('connection_request', A.waId)).toBeUndefined();
    expect(await request('meta_page_request', A.metaId)).toBeUndefined();
    expect(await stateOf(a)).toBe('deleted');
    expect(existsSync(join(dir, a))).toBe(false);

    expect(alive(B.waSecret) && alive(B.metaSecret)).toBe(true);
    expect(await request('connection_request', B.waId)).toEqual({
      status: 'pending',
      secret_ref: B.waSecret,
    });
    expect(await request('meta_page_request', B.metaId)).toEqual({
      status: 'pending',
      secret_ref: B.metaSecret,
    });

    const said = `${first.text} ${JSON.stringify(report)} ${JSON.stringify(await events(a))} ${JSON.stringify(
      (await root.query('select * from platform.audit_log where tenant_id = any($1)', [[a, b]])).rows,
    )}`;
    for (const x of [
      A.waSecret,
      A.metaSecret,
      B.waSecret,
      B.metaSecret,
      'pending-key-',
      'pending-page-token-',
    ])
      expect(said).not.toContain(x);
  });

  it('a store that removed the secret but never answered, a crash in the tables, and a secret that was already gone: each second run finishes', async () => {
    const { tenantId: a } = await makeTenant(t.db, 'Pending Gamma', 'AE');
    const A = await seedPending(a);
    await toStepFive(a);
    secrets.removeThenFail.add(A.waSecret);
    const first = await refusedAt(del(a));
    expect(first).toMatchObject(SETUP);
    expect(first.text).not.toContain(A.waSecret);
    expect(JSON.stringify(await events(a))).not.toContain(A.waSecret);
    expect(alive(A.waSecret)).toBe(false);
    expect(await request('connection_request', A.waId)).toMatchObject({ status: 'pending' });
    await secrets.remove(A.metaSecret as SecretRef); // somebody removed it by hand
    await expect(del(a, steps(), { faultAfterTables: 30 })).rejects.toThrow('injected fault');
    // files that appear after the export row went are removed by the next run too
    await filesHelper.put(a, 'late/one.txt', Buffer.from('x'));
    expect((await del(a)).alreadyDeleted).toBe(false);
    expect(await stateOf(a)).toBe('deleted');
    expect(existsSync(join(dir, a))).toBe(false);
  });

  it('a half-made connection holds the same secret: the provider webhook goes first, with that secret; the setup step alone refuses', async () => {
    const s = await seedOutside((await makeTenant(t.db, 'Pending Delta', 'AE')).tenantId);
    const r = await seedWa(s.tenantId, s.gallaboxSecret);
    gallabox.requests.length = 0;
    await expect(stepByName('setup_requests').run(s.tenantId)).rejects.toThrow('holds the secret');
    expect(alive(s.gallaboxSecret)).toBe(true);
    expect(await request('connection_request', r.id)).toMatchObject({ status: 'pending' });
    for (const step of steps()) await step.run(s.tenantId);
    expect(gallaboxDeletes()).toEqual([s.webhookId]);
    expect(alive(s.gallaboxSecret)).toBe(false);
    expect(await request('connection_request', r.id)).toEqual({ status: 'failed', secret_ref: null });
  });

  it('a connection saved while its request is being ended is never left behind: the run is refused, the next one removes it', async () => {
    const a = await tenantAt5('Pending Theta');
    const r = await seedWa(a);
    let made = '';
    secrets.afterRemove = async (ref) => {
      secrets.afterRemove = undefined;
      made = await t.db.withConnector(a, async (tx) =>
        createWhatsAppConnection(tx, {
          routeId: await connectRoute(tx, 'gallabox', `digest-late-${seq}`),
          phoneNumberId: `pn_late_${seq}`,
          displayPhone: '+971 4 000 8000',
          wabaId: 'waba_late',
        }),
      );
      await root.query(
        `update inbound.whatsapp_connection set provider = 'gallabox', provider_account_id = $3, provider_channel_id = $4, secret_ref = $2, webhook_token_digest = repeat('ab', 32) where id = $1`,
        [made, ref, FAKE_ACCOUNT, `chan-late-${seq}`],
      );
    };
    expect(await refusedAt(del(a))).toMatchObject(SETUP);
    expect(await request('connection_request', r.id)).toMatchObject({ status: 'pending' });
    expect(await connStatus('whatsapp_connection', made)).toBe('active');
    expect(
      (await root.query('select secret_ref from inbound.whatsapp_connection where id = $1', [made])).rows[0]
        .secret_ref,
    ).toBe(r.ref);
    expect((await del(a)).outside).toMatchObject({ whatsapp: 1, setup_requests: 1 });
    expect(await stateOf(a)).toBe('deleted');
  });

  it('without a secret store a tenant with a pending setup is refused and one without passes', async () => {
    const { tenantId } = await makeTenant(t.db, 'Pending Epsilon', 'AE');
    const none = stepByName('setup_requests', { secrets: undefined });
    expect(await none.run(tenantId)).toBe(0);
    const p = await seedPending(tenantId);
    await expect(none.run(tenantId)).rejects.toThrow(/cannot be reached/);
    expect(await request('connection_request', p.waId)).toMatchObject({ status: 'pending' });
  });

  it('a request made while the deletion runs is never deleted with its secret: before the check, between check and delete, after its table', async () => {
    const a = await tenantAt5('Pending Zeta');
    // 1. after the outside steps
    let r: { id: string; ref: string } | undefined;
    const late: OutsideSystemStep = {
      system: 'test_late',
      run: async (id) => {
        r = await seedWa(id);
        return 0;
      },
    };
    expect(await refusedAt(del(a, [...steps(), late]))).toMatchObject(SETUP);
    expect(alive(r?.ref as string)).toBe(true);
    expect(await request('connection_request', r?.id as string)).toMatchObject({ secret_ref: r?.ref });

    // 2. the delete waits for a transaction that adds a request: the check has already passed
    const holder = await t.raw('postgres');
    const ref2 = await secrets.put(a, 'gallabox_keys', 'synthetic-between');
    const lock: OutsideSystemStep = {
      system: 'test_lock',
      run: async () => {
        await holder.query('begin');
        await holder.query('lock table inbound.connection_request in share mode');
        return 0;
      },
    };
    const running = refusedAt(del(a, [...steps(), lock]));
    for (let i = 0; ; i++) {
      const w = await root.query(
        `select 1 from pg_locks where not granted and relation = 'inbound.connection_request'::regclass`,
      );
      if (w.rows.length > 0) break;
      if (i > 400) throw new Error('the delete never waited');
      await new Promise((ok) => setTimeout(ok, 25));
    }
    expect(alive(r?.ref as string)).toBe(false); // this run removed the first one properly
    const INSERT = `insert into inbound.connection_request
        (tenant_id, kind, idempotency_key, secret_ref, provider_account_id, provider_channel_id, created_at, updated_at)`;
    await holder.query(`${INSERT} values ($1, 'connect', 'between', $2, 'acct', 'chan', now(), now())`, [
      a,
      ref2,
    ]);
    await holder.query('commit');
    expect(await running).toMatchObject(SETUP);
    expect(alive(ref2)).toBe(true);
    const kept = await root.query('select secret_ref from inbound.connection_request where tenant_id = $1', [
      a,
    ]);
    expect(kept.rows.map((x) => x.secret_ref)).toContain(ref2); // the delete was rolled back

    // 3. after the tables were emptied, before the tombstone
    const ref3 = await secrets.put(a, 'gallabox_keys', 'synthetic-after');
    await root.query(`create function public.late_request() returns trigger language plpgsql security definer as $$
      begin
        if new.action = 'offboarding.tables_deleted' then
          ${INSERT} values (new.tenant_id, 'connect', 'after', '${ref3}', 'acct', 'chan', now(), now());
        end if;
        return new;
      end $$`);
    await root.query(`create trigger late_request after insert on platform.tenant_offboarding_event
      for each row execute function public.late_request()`);
    try {
      expect(await refusedAt(del(a))).toMatchObject(SETUP);
    } finally {
      await root.query('drop trigger late_request on platform.tenant_offboarding_event');
      await root.query('drop function public.late_request()');
    }
    expect(alive(ref2)).toBe(false);
    expect(alive(ref3)).toBe(true);
    expect(await stateOf(a)).toBe('offboarding');

    await del(a);
    expect(alive(ref3)).toBe(false);
    expect(await stateOf(a)).toBe('deleted');
  }, 60_000);

  it('no files helper: refused with and without an export row, before anything is touched', async () => {
    const a = await tenantAt5('Pending Eta');
    const p = await seedPending(a);
    expect((await refusedAt(del(a, steps(), { files: undefined }))).code).toBe('files_unavailable');
    await root
      .query('delete from platform.tenant_export_file where tenant_id = $1', [a])
      .catch(() => undefined);
    await root.query('delete from platform.tenant_export where tenant_id = $1', [a]);
    expect((await refusedAt(del(a, steps(), { files: undefined }))).code).toBe('files_unavailable');
    expect(alive(p.waSecret) && alive(p.metaSecret)).toBe(true);
    expect((await filesHelper.list(a)).length).toBeGreaterThan(0);
  });
});

// =====================================================================================================================
describe('M12-07: deleting a moved-out clinic does not cut off its number and Page in the new tenant', () => {
  it.each([false, true])(
    'released, connected again in the target, then the source deleted with a crash and a second run (unsubscribe unconfirmed: %s)',
    async (unconfirmed) => {
      const src = await seedOutside((await makeTenant(t.db, 'Moved Source', 'AE')).tenantId);
      const { tenantId: to } = await makeTenant(t.db, 'Moved Target', 'AE');
      // the source is a moved-out clinic (the marks a finished move leaves; the target was opened since)
      await root.query(
        `update platform.tenant set mode = 'maintenance', maintenance_since = now(), moved_out_at = now(), moved_to = $2, moved_target_changes = 0 where id = $1`,
        [src.tenantId, to],
      );
      await root.query('update platform.tenant set move_source = $2, move_loaded_at = now() where id = $1', [
        to,
        src.tenantId,
      ]);
      // opened since: the database counts the changes of the mode itself
      for (const mode of ['maintenance', 'normal'])
        await root.query('update platform.tenant set mode = $2 where id = $1', [to, mode]);
      // released in the source, through the same functions the release command will use
      const deps = connectionDeps({
        db: t.db,
        clock,
        registry,
        secrets,
        publicBaseUrl: BASE,
        gallaboxBaseUrl: gallabox.baseUrl,
      });
      if (!deps) throw new Error('no connection deps');
      await removeConnection(deps, src.tenantId, src.gallaboxId);
      const pages = pageDeps();
      await removeMetaPage(
        unconfirmed
          ? {
              ...pages,
              openChannel: (ref) => ({
                ...pages.openChannel(ref),
                unsubscribePage: () => Promise.reject(new Error('Meta refused')),
              }),
            }
          : pages,
        src.tenantId,
        src.pageConnId,
      );
      expect(await connStatus('meta_page_connection', src.pageConnId)).toBe(
        unconfirmed ? 'unsubscribe_unconfirmed' : 'removed',
      );

      // the same number and the same Page, connected in the target
      gallabox.channelId = src.gallaboxChannel;
      const waSecret = await secrets.put(
        to,
        'gallabox_keys',
        JSON.stringify({ apiKey: FAKE_KEY, apiSecret: FAKE_SECRET }),
      );
      const wa = await connectGallaboxStored(deps, to, {
        secretRef: waSecret,
        accountId: FAKE_ACCOUNT,
        channelId: src.gallaboxChannel,
        displayPhone: '+971 4 000 9000',
      });
      const pageSecret = await secrets.put(to, 'meta_page_token', FAKE_TOKEN);
      const page = await connectMetaPage(pageDeps(), to, {
        secretRef: pageSecret,
        pageId: src.pageId,
        pageName: 'Synthetic Offboarding Page',
      });
      const webhookId = (
        await root.query('select provider_webhook_id as id from inbound.whatsapp_connection where id = $1', [
          wa.id,
        ])
      ).rows[0].id as string;
      expect(webhookId).not.toBe(src.webhookId);

      await toStepFive(src.tenantId);
      gallabox.requests.length = 0;
      meta.requests.length = 0;
      await expect(del(src.tenantId, steps(), { faultAfterTables: 20 })).rejects.toThrow('injected fault');
      await del(src.tenantId);
      expect(await stateOf(src.tenantId)).toBe('deleted');

      expect(gallaboxDeletes()).toEqual([]);
      expect(metaUnsubscribes()).toEqual([]);
      expect(gallabox.webhooks.has(webhookId)).toBe(true);
      expect(await subscribed(src.pageId)).toBe(true);
      expect(alive(waSecret) && alive(pageSecret)).toBe(true);
      expect(await connStatus('whatsapp_connection', wa.id)).toBe('active');
      expect(await connStatus('meta_page_connection', page.id)).toBe('active');

      // and it still receives: a message on the number and a lead on the Page land in the target
      const token = gallabox.webhooks.get(webhookId)?.requestUrl.split('/').pop();
      const n = ++seq;
      const message = await fetch(`${api.base}/webhooks/gallabox/${token}`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          id: `wamid.synthetic-target-${n}`,
          accountId: FAKE_ACCOUNT,
          channelId: src.gallaboxChannel,
          whatsapp: {
            from: '971500033007',
            type: 'text',
            text: { body: 'hello' },
            time: clock.now().toISOString(),
          },
        }),
      });
      expect(message.status).toBe(200);
      const lead = JSON.stringify({
        object: 'page',
        entry: [
          {
            id: src.pageId,
            changes: [{ field: 'leadgen', value: { leadgen_id: `7700${n}`, page_id: src.pageId } }],
          },
        ],
      });
      const leadRes = await fetch(`${api.base}/webhooks/meta`, {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          'x-hub-signature-256': `sha256=${createHmac('sha256', APP_SECRET).update(lead).digest('hex')}`,
        },
        body: lead,
      });
      expect(leadRes.status).toBe(200);
      const inbox = await root.query(
        'select system from inbound.inbox where tenant_id = $1 order by system',
        [to],
      );
      expect(inbox.rows.map((r) => r.system)).toEqual(['gallabox', 'meta_leadgen']);
    },
    60_000,
  );
});

// =====================================================================================================================
// M12-07: a connect worker that stood still past its lease. The worker is the real one, held inside its call to the provider
// (or just before it saves) and let go after the clinic was frozen or deleted, or after another worker took its claim.
describe('M12-07: a connect worker that comes back late', () => {
  const gate = () => {
    let open = () => {};
    let arrive = () => {};
    const opened = new Promise<void>((ok) => {
      open = ok;
    });
    const arrived = new Promise<void>((ok) => {
      arrive = ok;
    });
    return {
      open,
      arrived,
      stop: async () => {
        arrive();
        await opened;
      },
    };
  };
  const waDeps = (): ConnectDeps => {
    const deps = connectionDeps({
      db: t.db,
      clock,
      registry,
      secrets,
      publicBaseUrl: BASE,
      gallaboxBaseUrl: gallabox.baseUrl,
    });
    if (!deps) throw new Error('no connection deps');
    return { ...deps, alert: (e) => alerts.push(e) };
  };
  const pool = (workerId: string) =>
    new WorkerPool(t.db, registry, clock, {
      pool: 'a',
      workerId,
      concurrency: 1,
      holdsPermission: async () => true,
    });
  /** Starts the real worker on a fresh request and answers when it stands still. */
  async function startLate(
    kind: 'wa' | 'meta',
    tenantId: string,
    at: 'check' | 'save' | 'commit' | 'provider',
  ): Promise<{ requestId: string; ref: string; target: string; finish(): Promise<void> }> {
    lateWa = undefined;
    latePage = undefined;
    await drain(); // what other tests left due
    const g = gate();
    const n = ++seq;
    let requestId: string;
    let ref: string;
    let target: string;
    if (kind === 'wa') {
      target = `chan-late-worker-${n}`;
      gallabox.channelId = target;
      gallabox.clearTemplates();
      gallabox.addTemplate('hello_world', 'en', 'UTILITY', 'approved');
      ref = await secrets.put(
        tenantId,
        'gallabox_keys',
        JSON.stringify({ apiKey: FAKE_KEY, apiSecret: FAKE_SECRET }),
      );
      const base = waDeps();
      lateWa = {
        ...base,
        db: at === 'save' ? stopAtSave(g) : at === 'commit' ? dieAfterSave(g) : base.db,
        ...(at === 'commit' ? { secrets: dead } : {}),
        openChannel: (r, to) => {
          const c = base.openChannel(r, to);
          return {
            ...c,
            health: async () => {
              const h = await c.health();
              if (at === 'check') await g.stop();
              return h;
            },
            registerWebhook: async (x) => {
              const w = await c.registerWebhook(x); // the provider has it; the answer comes late
              if (at === 'provider') await g.stop();
              return w;
            },
          };
        },
      };
      requestId = (
        await t.db.withTenant(tenantId, (tx) =>
          createConnectionRequest(tx, registry, clock, {
            kind: 'connect',
            idempotencyKey: `late-${n}`,
            secretRef: ref,
            accountId: FAKE_ACCOUNT,
            channelId: target,
            correlationId: tenantId,
          }),
        )
      ).id;
    } else {
      target = `17700${String(n).padStart(3, '0')}`;
      meta.harness(graph()).seedForm({ pageId: target, formId: `2${target}` });
      ref = await secrets.put(tenantId, 'meta_page_token', FAKE_TOKEN);
      latePage = {
        db: at === 'save' ? stopAtSave(g) : at === 'commit' ? dieAfterSave(g) : t.db,
        openChannel: (r) => {
          const c = pageDeps().openChannel(r);
          return {
            ...c,
            checkLeadAccess: async (p) => {
              const ok = await c.checkLeadAccess(p);
              if (at === 'check') await g.stop();
              return ok;
            },
            subscribePage: async (p) => {
              await c.subscribePage(p);
              if (at === 'provider') await g.stop();
            },
          };
        },
      };
      requestId = (
        await t.db.withTenant(tenantId, (tx) =>
          createPageRequest(tx, registry, clock, {
            kind: 'connect',
            idempotencyKey: `late-${n}`,
            secretRef: ref,
            pageId: target,
            pageName: 'Synthetic Late Page',
            correlationId: tenantId,
          }),
        )
      ).id;
    }
    const running = pool('late').runOnce();
    await Promise.race([
      g.arrived,
      running.then(() => Promise.reject(new Error('the worker never stood still'))),
    ]);
    lateWa = undefined; // every other worker is an ordinary one
    latePage = undefined;
    return {
      requestId,
      ref,
      target,
      finish: async () => {
        g.open();
        await running;
      },
    };
  }
  /** The database of a worker that stands still after it was told to go on and before it saves the connection. */
  const stopAtSave = (g: ReturnType<typeof gate>) =>
    new Proxy(t.db, {
      get: (db, p) => {
        const v = Reflect.get(db, p, db);
        if (p === 'withConnector')
          return async (...a: Parameters<typeof db.withConnector>) => {
            await g.stop();
            return db.withConnector(...a);
          };
        return typeof v === 'function' ? v.bind(db) : v;
      },
    }) as typeof t.db;
  /** The database of a worker that stands still inside its saving transaction and dies right after the commit. */
  const dieAfterSave = (g: ReturnType<typeof gate>) => {
    let saved = false;
    const db: typeof t.db = new Proxy(t.db, {
      get: (target, p) => {
        const v = Reflect.get(target, p, target);
        if (typeof v !== 'function') return v;
        if (p !== 'withConnector')
          return (...a: unknown[]) => (saved ? Promise.reject(new Error('dead')) : v.apply(target, a));
        return async (tenantId: string, fn: (tx: TenantTx) => Promise<unknown>) => {
          if (saved) throw new Error('dead');
          const r = await target.withConnector(tenantId, async (tx) => {
            const made = await fn(tx);
            await g.stop();
            return made;
          });
          saved = true;
          return r;
        };
      },
    });
    return db;
  };
  /** The secret store of that worker: it removes nothing any more. */
  const dead = new Proxy(secrets, {
    get: (s, p) => {
      if (p === 'remove') return () => Promise.reject(new Error('dead'));
      const v = Reflect.get(s, p, s);
      return typeof v === 'function' ? v.bind(s) : v;
    },
  });
  const rowsOf = async (tenantId: string) =>
    (
      await root.query(
        `select status from inbound.whatsapp_connection where tenant_id = $1
         union all select status from inbound.meta_page_connection where tenant_id = $1`,
        [tenantId],
      )
    ).rows.map((r) => r.status as string);
  const active = async (label: string) => (await makeTenant(t.db, label, 'AE')).tenantId;
  const freeze = async (tenantId: string) => {
    await requestOffboarding(t.db, { tenantId, ...OPS, clock });
    await freezeTenant(t.db, { tenantId, ...OPS, clock });
  };

  it.each(['wa', 'meta'] as const)(
    '%s: the clinic was deleted before it saved: nothing is saved, nothing is made at the provider',
    async (kind) => {
      const a = await active('Late Alpha');
      const w = await startLate(kind, a, 'check');
      await toStepFive(a, true);
      await del(a);
      const hooks = gallabox.webhooks.size;
      await w.finish();
      expect(await rowsOf(a)).toEqual([]);
      expect(await routes(a)).toEqual([]);
      expect(gallabox.webhooks.size).toBe(hooks);
      if (kind === 'meta') expect(await subscribed(w.target)).toBe(false);
      expect(alive(w.ref)).toBe(false);
    },
  );

  // M12-06d: the question stands in the transaction that saves. Before, the row was saved, then marked removed, and stayed in
  // the deleted clinic for good.
  it.each(['wa', 'meta'] as const)(
    '%s: the clinic was deleted right before the save: no connection, no route, no secret, nothing at the provider',
    async (kind) => {
      const a = await active('Late Theta');
      const w = await startLate(kind, a, 'save');
      await toStepFive(a, true);
      await del(a);
      const hooks = gallabox.webhooks.size;
      await w.finish();
      expect(await rowsOf(a)).toEqual([]);
      expect(await routes(a)).toEqual([]);
      expect(gallabox.webhooks.size).toBe(hooks);
      if (kind === 'meta') expect(await subscribed(w.target)).toBe(false);
      expect(alive(w.ref)).toBe(false);
      expect(await stateOf(a)).toBe('deleted');
    },
  );

  it('its work was taken right before the save: wa saves nothing; meta leaves the token, and the next worker connects with it', async () => {
    const a = await active('Late Iota');
    const wa = await startLate('wa', a, 'save');
    clock.advance(3_600_000);
    lateWa = waDeps();
    await drain();
    lateWa = undefined;
    await wa.finish();
    expect(await rowsOf(a)).toEqual([]);
    expect(await routes(a)).toEqual([]);

    const page = await startLate('meta', a, 'save');
    // another worker holds the work and has not saved yet
    await root.query(
      `update platform.work_item set attempt = attempt + 1
        where id = (select work_item_id from inbound.meta_page_request where id = $1)`,
      [page.requestId],
    );
    await page.finish();
    expect(await rowsOf(a)).toEqual([]);
    expect(alive(page.ref)).toBe(true);
    clock.advance(3_600_000);
    await drain();
    expect(await request('meta_page_request', page.requestId)).toMatchObject({ status: 'done' });
    expect(await rowsOf(a)).toEqual(['active']);
  });

  /** Until somebody waits for a save that is under way, or `over` says that nobody will. */
  const waitingBehindSave = async (over: () => boolean) => {
    const waiting = async () =>
      (
        await root.query(`select 1 from pg_locks where locktype = 'advisory' and not granted
         and database = (select oid from pg_database where datname = current_database())`)
      ).rows.length > 0;
    for (let i = 0; i < 200 && !over() && !(await waiting()); i++)
      await new Promise((r) => setTimeout(r, 25));
  };

  it('meta: its work is given up between its look and its commit, then it dies: the clean-up waits for the save and undoes it', async () => {
    const a = await active('Late Lambda');
    const w = await startLate('meta', a, 'commit');
    const item = await root.query(
      `update platform.work_item set state = 'dead'
        where id = (select work_item_id from inbound.meta_page_request where id = $1) returning id`,
      [w.requestId],
    );
    // what the pool calls when it gives an item up; it answers nothing, so the end of the request is waited for
    registry.get(PAGE_REQUEST_KIND).onDeadLetter?.({ id: item.rows[0].id, tenantId: a } as never, 'timeout');
    const ended = async () => (await request('meta_page_request', w.requestId))?.status !== 'pending';
    let over = false;
    const watch = (async () => {
      for (let i = 0; i < 400 && !over; i++) {
        await new Promise((r) => setTimeout(r, 25));
        over = await ended();
      }
    })();
    await waitingBehindSave(() => over);
    await w.finish();
    await watch;
    expect(await request('meta_page_request', w.requestId)).toMatchObject({ status: 'failed' });
    expect(await rowsOf(a)).toEqual(['removed']); // not an active one without a token
    expect(alive(w.ref)).toBe(false);
  });

  it('wa: its work is taken between its look and its commit, then it dies: the next worker waits for the save and undoes it', async () => {
    const a = await active('Late Kappa');
    const w = await startLate('wa', a, 'commit');
    clock.advance(3_600_000);
    lateWa = waDeps();
    let over = false;
    const second = drain().then(() => {
      over = true;
    });
    // it stands behind the save; without the lock it would be over by now, with the keys gone
    await waitingBehindSave(() => over);
    await w.finish();
    await second;
    lateWa = undefined;
    expect(await rowsOf(a)).toEqual(['removed']); // not an active one without keys that blocks the number
    expect((await routes(a)).every((r) => r.status === 'disconnected')).toBe(true);
    expect(alive(w.ref)).toBe(false);
    expect(await request('connection_request', w.requestId)).toMatchObject({ status: 'failed' });
  });

  it('wa: it comes back to the save after the outside systems were done: nothing is saved, no webhook is made, the deletion is not stuck', async () => {
    const a = await active('Late Beta');
    const w = await startLate('wa', a, 'save');
    await toStepFive(a, true);
    const hooks = gallabox.webhooks.size;
    const late: OutsideSystemStep = {
      system: 'test_late_worker',
      run: async () => {
        await w.finish();
        return 0;
      },
    };
    await del(a, [...steps(), late]);
    expect(await stateOf(a)).toBe('deleted');
    expect(await rowsOf(a)).toEqual([]);
    expect(gallabox.webhooks.size).toBe(hooks);
    expect(alive(w.ref)).toBe(false);
  });

  it.each(['wa', 'meta'] as const)(
    '%s: the clinic was frozen while the provider was told: the webhook or subscription is taken back, and the deletion passes',
    async (kind) => {
      const a = await active('Late Gamma');
      const b = await seedOutside(await active('Late Gamma Other'));
      const before = gallabox.webhooks.size;
      const w = await startLate(kind, a, 'provider');
      if (kind === 'wa') expect(gallabox.webhooks.size).toBe(before + 1);
      else expect(await subscribed(w.target)).toBe(true);
      await freeze(a);
      await w.finish();
      expect(gallabox.webhooks.size).toBe(before);
      if (kind === 'meta') expect(await subscribed(w.target)).toBe(false);
      expect(await rowsOf(a)).toEqual(['removed']);
      expect(alive(w.ref)).toBe(false);
      expect((await routes(a)).every((r) => r.status === 'disconnected')).toBe(true);
      for (const step of steps()) await step.run(a);
      // another clinic keeps its own
      expect(gallabox.webhooks.has(b.webhookId) && (await subscribed(b.pageId))).toBe(true);
    },
  );

  it.each(['wa', 'meta'] as const)(
    '%s: the clinic was deleted while the provider was told: the keys are gone, so what is left there is reported by id',
    async (kind) => {
      const a = await active('Late Delta');
      const w = await startLate(kind, a, 'provider');
      const table = kind === 'wa' ? 'whatsapp_connection' : 'meta_page_connection';
      const id = (await root.query(`select id from inbound.${table} where tenant_id = $1`, [a])).rows[0].id;
      await toStepFive(a, true);
      await del(a);
      alerts.length = 0;
      await w.finish();
      expect(alerts).toEqual([
        {
          event: kind === 'wa' ? 'messaging.webhook_left_behind' : 'leadads.unsubscribe_unconfirmed',
          connectionId: id,
        },
      ]);
      expect(await rowsOf(a)).toEqual([]);
      expect(await stateOf(a)).toBe('deleted');
    },
  );

  it('meta: another worker took the claim and finished the connect: the late one takes nothing away', async () => {
    const a = await active('Late Epsilon');
    const w = await startLate('meta', a, 'provider');
    clock.advance(3_600_000);
    await drain();
    expect(await request('meta_page_request', w.requestId)).toMatchObject({ status: 'done' });
    await w.finish();
    expect(await rowsOf(a)).toEqual(['active']);
    expect(await subscribed(w.target)).toBe(true);
    expect(alive(w.ref)).toBe(true);
  });

  it('wa: another worker took the claim and ended the request: the late one saves nothing', async () => {
    const a = await active('Late Zeta');
    const w = await startLate('wa', a, 'check');
    const hooks = gallabox.webhooks.size;
    lateWa = waDeps(); // the second worker can reach the provider too
    clock.advance(3_600_000);
    await drain();
    lateWa = undefined;
    expect(await request('connection_request', w.requestId)).toMatchObject({ status: 'failed' });
    await w.finish();
    expect(await rowsOf(a)).toEqual([]);
    expect(gallabox.webhooks.size).toBe(hooks);
  });

  it('wa: a webhook recorded while the connection is being removed is removed with it', async () => {
    const a = await active('Late Eta');
    const before = gallabox.webhooks.size;
    const w = await startLate('wa', a, 'provider');
    const id = (await root.query('select id from inbound.whatsapp_connection where tenant_id = $1', [a]))
      .rows[0].id as string;
    const g = gate();
    const removing = removeConnection({ ...waDeps(), db: stopAtSave(g) }, a, id); // it read "no webhook"
    await g.arrived;
    await w.finish();
    expect(gallabox.webhooks.size).toBe(before + 1);
    g.open();
    await removing;
    expect(gallabox.webhooks.size).toBe(before);
    expect(await rowsOf(a)).toEqual(['removed']);
    expect(alive(w.ref)).toBe(false);
  });
});

// =====================================================================================================================
describe('M12-07: "webhook removed by hand" for one connection whose key pair is gone', () => {
  const byHand = (tenantId: string, connectionId: string, store: FlakySecrets | undefined = secrets) =>
    webhookRemovedByHand({ db: t.db, clock, secrets: store }, { tenantId, ...OPS, clock, connectionId });
  const recorded = async (tenantId: string) => ({
    events: (await events(tenantId)).filter((e) => e.action === 'offboarding.webhook_removed_by_hand'),
    audit: (
      await root.query(
        `select actor_type, entity_id, data from platform.audit_log where tenant_id = $1 and action = 'offboarding.webhook_removed_by_hand'`,
        [tenantId],
      )
    ).rows,
  });

  it('the deletion is stuck without it; with it the connection is released, both records are written, and the deletion finishes', async () => {
    const s = await seedOutside((await makeTenant(t.db, 'By Hand Alpha', 'AE')).tenantId);
    const other = await seedOutside((await makeTenant(t.db, 'By Hand Other', 'AE')).tenantId);
    await toStepFive(s.tenantId);
    await secrets.remove(s.gallaboxSecret as SecretRef);
    expect(await refusedAt(del(s.tenantId))).toMatchObject({ code: 'outside_failed', system: 'whatsapp' });
    gallabox.requests.length = 0;
    await byHand(s.tenantId, s.gallaboxId);
    expect(gallabox.requests).toEqual([]); // the provider is not asked
    expect(await connStatus('whatsapp_connection', s.gallaboxId)).toBe('removed');
    const r = await recorded(s.tenantId);
    expect(r.events.map((e) => e.data)).toEqual([{ connection_id: s.gallaboxId }]);
    expect(r.audit).toEqual([{ actor_type: 'operator', entity_id: s.gallaboxId, data: OPS }]);
    expect(JSON.stringify(r)).not.toContain(s.gallaboxSecret);
    expect((await refusedAt(byHand(s.tenantId, s.gallaboxId))).code).toBe('not_by_hand'); // said once
    await del(s.tenantId);
    expect(await stateOf(s.tenantId)).toBe('deleted');
    expect((await recorded(s.tenantId)).events).toHaveLength(1); // the record outlives the clinic
    expect(await connStatus('whatsapp_connection', other.gallaboxId)).toBe('active');
    expect(gallabox.webhooks.has(other.webhookId) && alive(other.gallaboxSecret)).toBe(true);
  });

  it('nothing is recorded when the connection was not released: it changed in between, or the ticket is no code', async () => {
    const s = await seedOutside((await makeTenant(t.db, 'By Hand Delta', 'AE')).tenantId);
    await toStepFive(s.tenantId);
    await secrets.remove(s.gallaboxSecret as SecretRef);
    expect((await refusedAt(del(s.tenantId))).system).toBe('whatsapp');
    await expect(
      webhookRemovedByHand(
        { db: t.db, clock, secrets },
        {
          tenantId: s.tenantId,
          operator: 'ops.handle',
          ticket: 'no code',
          clock,
          connectionId: s.gallaboxId,
        },
      ),
    ).rejects.toThrow('short codes');
    const racing = new FlakySecrets(); // holds no key pair; the webhook id changes while it is asked
    const reveal = racing.reveal.bind(racing);
    racing.reveal = async (ref) => {
      await root.query(
        `update inbound.whatsapp_connection set provider_webhook_id = 'wh-newer' where id = $1`,
        [s.gallaboxId],
      );
      return reveal(ref);
    };
    expect((await refusedAt(byHand(s.tenantId, s.gallaboxId, racing))).code).toBe('not_by_hand');
    expect(await connStatus('whatsapp_connection', s.gallaboxId)).toBe('active');
    expect(await recorded(s.tenantId)).toEqual({ events: [], audit: [] });
  });

  it('refused with nothing changed or recorded: keys still there, provider or store failing, no store, not in step 5, another clinic, an unknown id, no webhook', async () => {
    const s = await seedOutside((await makeTenant(t.db, 'By Hand Beta', 'AE')).tenantId);
    const other = await seedOutside((await makeTenant(t.db, 'By Hand Gamma', 'AE')).tenantId);
    const code = async (p: Promise<unknown>) => (await refusedAt(p)).code;
    await secrets.remove(other.gallaboxSecret as SecretRef);
    // an open clinic, and one that is frozen but whose deletion has not begun
    expect(await code(byHand(other.tenantId, other.gallaboxId))).toBe('out_of_order');
    await requestOffboarding(t.db, { tenantId: other.tenantId, ...OPS, clock });
    await freezeTenant(t.db, { tenantId: other.tenantId, ...OPS, clock });
    expect(await code(byHand(other.tenantId, other.gallaboxId))).toBe('out_of_order');

    await toStepFive(s.tenantId);
    expect(await code(byHand(s.tenantId, s.gallaboxId))).toBe('out_of_order'); // step 4
    gallabox.failAllWith = 500;
    try {
      expect(await refusedAt(del(s.tenantId))).toMatchObject({ code: 'outside_failed', system: 'whatsapp' });
      expect(await code(byHand(s.tenantId, s.gallaboxId))).toBe('not_by_hand'); // the provider merely fails
    } finally {
      gallabox.failAllWith = undefined;
    }
    const down = new FlakySecrets();
    down.reveal = async () => {
      throw new Error('secret store unavailable (injected)');
    };
    expect(await code(byHand(s.tenantId, s.gallaboxId, down))).toBe('not_by_hand');
    await expect(
      webhookRemovedByHand(
        { db: t.db, clock },
        { tenantId: s.tenantId, ...OPS, clock, connectionId: s.gallaboxId },
      ),
    ).rejects.toMatchObject({ code: 'not_by_hand' });
    for (const id of [other.gallaboxId, s.cloudId, s.pageConnId, s.tenantId, 'x'])
      expect(await code(byHand(s.tenantId, id)), id).toBe('not_by_hand');
    await secrets.remove(s.gallaboxSecret as SecretRef);
    await root.query('update inbound.whatsapp_connection set provider_webhook_id = null where id = $1', [
      s.gallaboxId,
    ]);
    expect(await code(byHand(s.tenantId, s.gallaboxId))).toBe('not_by_hand'); // the deletion needs no help here
    for (const x of [s, other]) {
      expect(await connStatus('whatsapp_connection', x.gallaboxId)).toBe('active');
      expect(await recorded(x.tenantId)).toEqual({ events: [], audit: [] });
    }
  });
});

// =====================================================================================================================
// M12-06c: what the store still holds when no row names it any more: removed last, just before the tombstone.
describe('M12-06c: after the deletion the store holds nothing of the clinic', () => {
  const STORE = { code: 'outside_failed', system: 'secret_store' };
  /** a secret of the clinic that no row names */
  const stray = async (tenantId: string): Promise<string> => {
    const ref = newSecretRef('webhook_key');
    await secrets.putAt(tenantId, ref, 'synthetic-stray');
    return ref;
  };
  const counted = async (id: string) =>
    (await events(id)).filter((e) => e.action === 'offboarding.secrets_removed').map((e) => e.data);

  it('a secret no row names goes too, another clinic keeps everything; counts only, never a reference', async () => {
    const a = await tenantAt5('Stray Alpha');
    const { tenantId: b } = await makeTenant(t.db, 'Stray Beta', 'AE');
    const refs = [await stray(a), await stray(a)];
    const pending = await seedMeta(a); // has a row: it goes with its own step and is not counted below
    const kept = [await stray(b), (await seedWa(b)).ref].sort();

    const report = await del(a);
    expect(await stateOf(a)).toBe('deleted');
    expect(secrets.refs(a)).toEqual([]);
    expect(alive(pending.ref)).toBe(false);
    expect(report).toMatchObject({ secretsWithoutRow: 2, outside: { setup_requests: 1 } });
    expect(await counted(a)).toEqual([{ secrets: 2 }]);
    expect(secrets.refs(b).sort()).toEqual(kept);
    const said = JSON.stringify([report, await events(a)]);
    for (const ref of refs) expect(said).not.toContain(ref);
    expect(said).not.toMatch(/sec_[a-z]/);
  }, 60_000);

  it('a store that fails at this last call: no tombstone, named as secret_store, nothing after it runs; the next run finishes', async () => {
    const a = await tenantAt5('Stray Gamma');
    const ref = await stray(a);
    secrets.failAll = 1;
    const refused = await refusedAt(del(a));
    expect(refused).toMatchObject(STORE);
    expect(refused.text).not.toContain(ref);
    expect(alive(ref)).toBe(true);
    expect(await stateOf(a)).toBe('offboarding');
    expect((await events(a)).at(-1)).toMatchObject({
      action: 'offboarding.outside_failed',
      data: { system: 'secret_store' },
    });
    expect((await del(a)).secretsWithoutRow).toBe(1);
    expect(await stateOf(a)).toBe('deleted');
    expect(secrets.refs(a)).toEqual([]);
  }, 60_000);

  it('a connection that came in late keeps its keys until its own step has used them', async () => {
    const a = await tenantAt5('Stray Delta');
    // a request that is written after the tables were emptied, just before the last look
    const ref = await secrets.put(a, 'gallabox_keys', 'synthetic-late');
    await root.query(`create function public.late_request_06c() returns trigger language plpgsql security definer as $$
      begin
        if new.action = 'offboarding.tables_deleted' then
          insert into inbound.connection_request
            (tenant_id, kind, idempotency_key, secret_ref, provider_account_id, provider_channel_id, created_at, updated_at)
          values (new.tenant_id, 'connect', 'late-06c', '${ref}', 'acct', 'chan', now(), now());
        end if;
        return new;
      end $$`);
    await root.query(`create trigger late_request_06c after insert on platform.tenant_offboarding_event
      for each row execute function public.late_request_06c()`);
    try {
      expect(await refusedAt(del(a))).toMatchObject(SETUP);
      expect(alive(ref)).toBe(true);
    } finally {
      await root.query('drop trigger late_request_06c on platform.tenant_offboarding_event');
      await root.query('drop function public.late_request_06c()');
    }
    await del(a);
    expect(alive(ref)).toBe(false);
  }, 60_000);

  it('without a secret store the deletion is refused and nothing was touched', async () => {
    const a = await tenantAt5('Stray Epsilon');
    const pending = await seedWa(a);
    const ref = await stray(a);
    const before = await events(a);
    expect((await refusedAt(del(a, steps(), { secrets: undefined }))).code).toBe('secrets_unavailable');
    expect(await request('connection_request', pending.id)).toEqual({
      status: 'pending',
      secret_ref: pending.ref,
    });
    expect([alive(pending.ref), alive(ref)]).toEqual([true, true]);
    expect(await events(a)).toEqual(before);
  }, 60_000);

  it('a secret that reached the store after the last call goes when the operator runs delete again', async () => {
    const a = await tenantAt5('Stray Zeta');
    await del(a);
    expect(await counted(a)).toEqual([{ secrets: 0 }]);
    const ref = await stray(a);
    expect((await refusedAt(del(a, steps(), { secrets: undefined }))).code).toBe('secrets_unavailable');
    secrets.failAll = 1;
    // the clinic is gone: this must not read like a deletion that is not finished
    expect(await refusedAt(del(a))).toMatchObject({ ...STORE, code: 'late_secrets_left' });
    expect(alive(ref)).toBe(true);
    expect(await del(a)).toMatchObject({ alreadyDeleted: true, secretsWithoutRow: 1 });
    expect(alive(ref)).toBe(false);
    expect(await del(a)).toMatchObject({ alreadyDeleted: true, secretsWithoutRow: 0 });
    expect(await counted(a)).toEqual([{ secrets: 0 }, { secrets: 1 }]); // a run that found nothing writes nothing
    expect(await stateOf(a)).toBe('deleted');
  }, 60_000);
});

// =====================================================================================================================
// M12-12b: the signing keys of webhook endpoints. Only their row names the secret; the step removes the secret, then the row.
describe('M12-12b: the deletion leaves no webhook signing key behind', () => {
  const KEYS = { code: 'outside_failed', system: 'webhook_keys' };
  const HOOKS = '/v1/webhook-endpoints';
  let hooks: ApiHarness;
  /** runs when a new key is on its way into the store: before it is there, or right after */
  let beforeStored: (() => Promise<unknown>) | undefined;
  let afterStored: (() => Promise<unknown>) | undefined;
  beforeAll(async () => {
    const put = secrets.putAt.bind(secrets);
    secrets.putAt = async (tenantId, ref, value) => {
      await beforeStored?.();
      await put(tenantId, ref, value);
      await afterStored?.();
    };
    registerWebhookKeySweep(registry, { clock, secrets });
    hooks = await startApi(t.db, clock, {
      registry,
      webhookEndpoints: {
        secrets,
        egress: createWebhookEgress({
          clock,
          testSeams: {
            resolver: () => ({
              resolve4: async () => ['93.184.215.14'],
              resolve6: async () => [],
              cancel: () => {},
            }),
          },
        }),
      },
    });
  });
  afterAll(async () => hooks?.stop());

  async function clinic(label: string) {
    const tenant = await makeTenant(t.db, label, 'AE');
    const client = await registerClient(t.db, tenant, { permissions: ['webhooks.manage'] });
    const add = async () =>
      fetch(`${hooks.base}${HOOKS}`, {
        method: 'POST',
        headers: {
          authorization: `Bearer ${await hooks.token({ tenantId: tenant.tenantId, clientId: client.clientId })}`,
          'idempotency-key': randomBytes(8).toString('hex'),
          'content-type': 'application/json',
        },
        body: JSON.stringify({
          name: 'Partner',
          url: 'https://hooks.example.com/in',
          subscriptions: [{ resource_type: 'contact', change_types: ['created'] }],
        }),
      });
    return { id: tenant.tenantId, add };
  }
  const refsOf = async (id: string) =>
    (
      await root.query('select secret_ref from platform.webhook_key where tenant_id = $1 order by id', [id])
    ).rows.map((r) => r.secret_ref as string);
  const rowsLeft = async (id: string) =>
    (
      await root.query(
        `select (select count(*) from platform.webhook_endpoint where tenant_id = $1)
              + (select count(*) from platform.webhook_subscription where tenant_id = $1)
              + (select count(*) from platform.webhook_delivery where tenant_id = $1)
              + (select count(*) from platform.webhook_key where tenant_id = $1) as n`,
        [id],
      )
    ).rows[0].n as string;
  const stored = () => [...secrets.live].filter((r) => r.startsWith('sec_webhook_key_'));

  it('a store that fails half way stops the deletion at its own step; the next run finishes; another clinic keeps its key', async () => {
    const a = await clinic('Hooks Alpha');
    const b = await clinic('Hooks Beta');
    for (const c of [a, a, b]) expect((await c.add()).status).toBe(201);
    const [one, two] = (await refsOf(a.id)) as [string, string];
    const [other] = (await refsOf(b.id)) as [string];
    // M12-06c: the store knows whose keys these are
    expect(secrets.refs(a.id).sort()).toEqual([one, two].sort());
    expect(secrets.refs(b.id)).toEqual([other]);
    await root.query(
      `insert into platform.webhook_delivery (tenant_id, id, endpoint_id, kind, next_attempt_at, created_at)
       select tenant_id, gen_random_uuid(), id, 'ping', $2, $2 from platform.webhook_endpoint where tenant_id = any($1)`,
      [[a.id, b.id], clock.now()],
    );
    await toStepFive(a.id);
    secrets.failNext.set(two, 1);
    const first = await refusedAt(del(a.id));
    expect(first).toMatchObject(KEYS);
    expect(first.text).not.toMatch(/sec_webhook_key/);
    expect([alive(one), alive(two)]).toEqual([false, true]);
    expect(await refsOf(a.id)).toEqual([two]);
    expect(await stateOf(a.id)).toBe('offboarding');

    // the secret goes, the answer is lost: the row stays and the run after it finds nothing in the store
    secrets.removeThenFail.add(two);
    expect(await refusedAt(del(a.id))).toMatchObject(KEYS);
    expect(await refsOf(a.id)).toEqual([two]);
    expect((await del(a.id)).outside).toMatchObject({ webhook_keys: 1 });
    expect(await stateOf(a.id)).toBe('deleted');
    expect(await rowsLeft(a.id)).toBe('0');
    expect(await rowsLeft(b.id)).toBe('4'); // endpoint, subscription, key and delivery
    expect([alive(one), alive(two), alive(other)]).toEqual([false, false, true]);
    expect(await refsOf(b.id)).toEqual([other]);
  }, 60_000);

  it('without a secret store it is refused, and a key row that comes in after the step is not deleted with its table', async () => {
    const a = await clinic('Hooks Gamma');
    expect((await a.add()).status).toBe(201);
    await toStepFive(a.id);
    await expect(stepByName('webhook_keys', { secrets: undefined }).run(a.id)).rejects.toThrow(
      /cannot be reached/,
    );
    const ref = `sec_webhook_key_${'a'.repeat(32)}`;
    const late: OutsideSystemStep = {
      system: 'test_late',
      run: async (id) => {
        await secrets.putAt(id, ref as SecretRef, 'synthetic');
        await root.query(
          `insert into platform.webhook_key (tenant_id, id, signature_scheme, secret_ref, created_at, retire_at)
           values ($1, gen_random_uuid(), 'v1', $2, now(), now())`,
          [id, ref],
        );
        return 0;
      },
    };
    expect(await refusedAt(del(a.id, [...steps(), late]))).toMatchObject(KEYS);
    expect(alive(ref)).toBe(true);
    await del(a.id);
    expect(alive(ref)).toBe(false);
    expect(await stateOf(a.id)).toBe('deleted');
  }, 60_000);

  it.each(['before', 'after'] as const)(
    'a key being made while the clinic is frozen and deleted (%s it is in the store) is not left behind',
    async (when) => {
      const a = await clinic(`Hooks Race ${when}`);
      const known = stored();
      const deletion = async () => {
        beforeStored = undefined;
        afterStored = undefined;
        await toStepFive(a.id);
        await del(a.id);
      };
      if (when === 'before') beforeStored = deletion;
      else afterStored = deletion;
      const answer = await a.add();
      expect(answer.status).toBeGreaterThanOrEqual(400);
      expect(await stateOf(a.id)).toBe('deleted');
      expect(stored()).toEqual(known);
      expect(await rowsLeft(a.id)).toBe('0');
    },
    60_000,
  );

  it('the freeze and a new key wait for each other: the one that comes second sees the first', async () => {
    const a = await clinic('Hooks Lock');
    const holder = await t.raw('postgres');
    await holder.query('begin');
    await holder.query(`select pg_advisory_xact_lock(hashtextextended('tenant-lifecycle:' || $1, 0))`, [
      a.id,
    ]);
    const adding = a.add(); // has read an active clinic, then waits for the lock
    for (let i = 0; ; i++) {
      const w = await root.query(`select 1 from pg_locks where not granted and locktype = 'advisory'
            and database = (select oid from pg_database where datname = current_database())`);
      if (w.rows.length > 0) break;
      if (i > 400) throw new Error('the request never waited');
      await new Promise((ok) => setTimeout(ok, 25));
    }
    await holder.query(`update platform.tenant set state = 'suspended' where id = $1`, [a.id]);
    await holder.query('commit');
    expect((await adding).status).toBe(403);
    expect(await refsOf(a.id)).toEqual([]);
  });

  it('a moved-out clinic: its keys go with it, the ones of its new tenant stay', async () => {
    const src = await clinic('Hooks Source');
    const to = await clinic('Hooks Target');
    for (const c of [src, to]) expect((await c.add()).status).toBe(201);
    const [old] = (await refsOf(src.id)) as [string];
    const [fresh] = (await refsOf(to.id)) as [string];
    await root.query(
      `update platform.tenant set mode = 'maintenance', maintenance_since = now(), moved_out_at = now(), moved_to = $2, moved_target_changes = 0 where id = $1`,
      [src.id, to.id],
    );
    await root.query('update platform.tenant set move_source = $2, move_loaded_at = now() where id = $1', [
      to.id,
      src.id,
    ]);
    for (const mode of ['maintenance', 'normal'])
      await root.query('update platform.tenant set mode = $2 where id = $1', [to.id, mode]);
    await toStepFive(src.id);
    await del(src.id);
    expect(await stateOf(src.id)).toBe('deleted');
    expect([alive(old), alive(fresh)]).toEqual([false, true]);
    expect(await refsOf(to.id)).toEqual([fresh]);
  }, 60_000);
});

// =====================================================================================================================
// M12-06c: a request that died between the store and its own clean-up left a secret that no row names.
