// M12-02e: the WhatsApp number, the Meta Page and the Unite connection of a moved clinic go from the old tenant to the new
// one. Written from the task's criteria (docs/build/TASKS-M12.md). Real PostgreSQL 18, the real export and move, the real
// Gallabox and Graph clients against the local fakes; nothing leaves the machine. Synthetic data only.
import { randomBytes } from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { connectUnite, moveConnectionDeps } from '../src/app/restore-connections.ts';
import { registerRestoreRebuildKinds, registerTenantExport } from '../src/app/tenant-export.ts';
import { type ContactCtx, createContact } from '../src/modules/contact/index.ts';
import { registerConversationPermissions } from '../src/modules/conversation/index.ts';
import { createInquiry, ensureInquirySetup } from '../src/modules/inquiry/index.ts';
import { bindLocation, createConnection } from '../src/modules/integration/connections.ts';
import { TestClock } from '../src/platform/clock/index.ts';
import type { TenantTx } from '../src/platform/db/index.ts';
import { requestExport } from '../src/platform/export/index.ts';
import { createFiles } from '../src/platform/files/index.ts';
import { addStaffMember } from '../src/platform/identity/index.ts';
import { uuidv7 } from '../src/platform/ids.ts';
import { connectRoute, storeInboxEntry } from '../src/platform/inbound/index.ts';
import {
  connectMetaPage,
  createPageResolver,
  type PageDeps,
  removeMetaPage,
} from '../src/platform/leadads/connection.ts';
import { GRAPH_BASE_URL } from '../src/platform/leadads/graph.ts';
import { createLogger } from '../src/platform/log/index.ts';
import { GALLABOX_BASE_URL } from '../src/platform/messaging/gallabox.ts';
import {
  type ConnectDeps,
  connectGallaboxStored,
  listSettingsTemplates,
  removeConnection,
  setConnectionPaused,
  setLocationConnection,
  setTemplatePlatformCategory,
} from '../src/platform/messaging/index.ts';
import { createAccess, platformPermissions } from '../src/platform/policy/index.ts';
import { confirmGap, connectTarget } from '../src/platform/restore/connect-target.ts';
import { cancelMove } from '../src/platform/restore/index.ts';
import { leadFates, leadsNotHere, openUntil } from '../src/platform/restore/leads-left.ts';
import { holdTarget, prepareKeys, releaseConnections } from '../src/platform/restore/release-connections.ts';
import type { SecretRef } from '../src/platform/secrets/index.ts';
import {
  type ConnectionGap,
  connectionGapIn,
  GAP_STARTED,
  recordGap,
} from '../src/platform/tenancy/connection-gap.ts';
import { entriesLeftAtOpening } from '../src/platform/tenancy/entries-left.ts';
import { acceptedLeftBehind, endMaintenance, startMaintenance } from '../src/platform/tenancy/lifecycle.ts';
import { claimMoveTarget, markMovedOut, moveMarkOf } from '../src/platform/tenancy/moved-out.ts';
import { WorkerPool } from '../src/platform/work/index.ts';
import { notHereLines, openBeforeLine } from '../tools/ops/lead-lines.ts';
import { grantPermissions } from './support/api.ts';
import { createTestDb, makeSandbox, makeTenant, type TestDb } from './support/db.ts';
import { FAKE_ACCOUNT, FAKE_KEY, FAKE_SECRET, GallaboxFake } from './support/gallabox-fake.ts';
import { testKeys } from './support/identity.ts';
import { FAKE_APP_ID, FAKE_TOKEN, FAKE_VERSION, MetaGraphFake } from './support/meta-graph-fake.ts';
import { moveEarlierExport as moveTenant, remindersDone } from './support/move.ts';
import { WatchedSecrets } from './support/secrets.ts';

const HOUR = 3_600_000;
const OPS = { operator: 'ops.handle', ticket: 'OPS-1205' };
const clock = new TestClock('2026-12-23T06:00:00Z');
const logged: string[] = [];
const logger = createLogger({
  clock,
  destination: {
    write: (line: string) => {
      logged.push(line);
      return true;
    },
  } as never,
});
const catalogue = registerConversationPermissions(platformPermissions());

/** A secret store a test can stop at one call. */
class StoppingSecrets extends WatchedSecrets {
  stopPut = false;
  stopRemove = false;
  override async putAt(tenantId: string, ref: SecretRef, value: string): Promise<void> {
    if (this.stopPut) {
      this.stopPut = false;
      throw new Error('stopped (injected)');
    }
    await super.putAt(tenantId, ref, value);
  }
  override async remove(ref: SecretRef): Promise<void> {
    if (this.stopRemove) {
      this.stopRemove = false;
      throw new Error('stopped (injected)');
    }
    await super.remove(ref);
  }
}

let t: TestDb;
let root: Awaited<ReturnType<TestDb['raw']>>;
let dir: string;
let files: ReturnType<typeof createFiles>;
let deps: ReturnType<typeof moveConnectionDeps>;
const gallabox = new GallaboxFake();
const meta = new MetaGraphFake();
const secrets = new StoppingSecrets();
let realFetch: typeof fetch;
let seq = 0;

beforeAll(async () => {
  t = await createTestDb({ appPoolSize: 8 });
  root = await t.raw('postgres');
  dir = mkdtempSync(join(tmpdir(), 'crm-move-connections-'));
  files = createFiles({ dir, encryptionKey: randomBytes(32) });
  await gallabox.start();
  await meta.start();
  // the worker kinds of the composed runtime carry the providers' own addresses: they are sent to the fakes, and any other
  // address is refused, so nothing can leave the machine
  realFetch = globalThis.fetch;
  globalThis.fetch = ((input: Parameters<typeof fetch>[0], init?: RequestInit) => {
    const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
    if (url.startsWith(GRAPH_BASE_URL)) return realFetch(url.replace(GRAPH_BASE_URL, meta.baseUrl), init);
    if (url.startsWith(GALLABOX_BASE_URL))
      return realFetch(url.replace(GALLABOX_BASE_URL, gallabox.baseUrl), init);
    if (url.startsWith('http://127.0.0.1')) return realFetch(input, init);
    throw new Error(`blocked outside request: ${new URL(url).host}`);
  }) as typeof fetch;
  deps = moveConnectionDeps({
    db: t.db,
    clock,
    logger,
    config: {
      http: { publicBaseUrl: 'https://crm.example.test' },
      meta: { appId: FAKE_APP_ID, graphVersion: FAKE_VERSION },
      unite: { sandboxUrl: undefined, productionUrl: undefined },
    } as never,
    secrets,
    files,
    gallaboxBaseUrl: gallabox.baseUrl,
    graphBaseUrl: meta.baseUrl,
  });
  registerTenantExport(deps.registry, { db: t.db, clock, files });
  registerRestoreRebuildKinds(deps.registry);
  if (deps.runtime.inbound.leads)
    deps.runtime.inbound.leads = {
      ...deps.runtime.inbound.leads,
      resolve: createPageResolver({ db: t.db, openChannel: (deps.pages as PageDeps).openChannel }),
    };
}, 90_000);
afterAll(async () => {
  globalThis.fetch = realFetch;
  await gallabox.stop();
  await meta.stop();
  await t?.dispose();
  rmSync(dir, { recursive: true, force: true });
});
beforeEach(async () => {
  gallabox.failAllWith = undefined;
  meta.harness(undefined as never).failAll(null);
  secrets.stopPut = false;
  secrets.stopRemove = false;
  await root.query("update platform.work_item set state = 'dropped' where state in ('ready', 'claimed')");
});

// ---- a clinic with a number, a Page and leads ---------------------------------------------------------------------------------
interface Clinic {
  tenantId: string;
  memberId: string;
  locationId: string;
  contactId: string;
  wa: string;
  channelId: string;
  page: string;
  pageId: string;
  formId: string;
}
const ctxOf = (tx: TenantTx): ContactCtx => ({
  tx,
  clock,
  registry: deps.registry,
  actor: { actorType: 'system', actorId: null, correlationId: uuidv7() },
  origin: 'user',
});
/** the fake serves one channel's templates at a time */
function serve(c: { channelId: string }, templates = ['reminder']): void {
  gallabox.channelId = c.channelId;
  gallabox.clearTemplates();
  for (const name of templates) gallabox.addTemplate(name, 'en', 'UTILITY', 'approved');
}
const connectWa = async (tenantId: string, channelId: string): Promise<string> =>
  (
    await connectGallaboxStored(deps.whatsapp as ConnectDeps, tenantId, {
      secretRef: await secrets.put(
        tenantId,
        'gallabox_keys',
        JSON.stringify({ apiKey: FAKE_KEY, apiSecret: FAKE_SECRET }),
      ),
      accountId: FAKE_ACCOUNT,
      channelId,
      displayPhone: '+971 4 000 1205',
    })
  ).id;
const connectPage = async (tenantId: string, pageId: string): Promise<string> =>
  (
    await connectMetaPage(deps.pages as PageDeps, tenantId, {
      secretRef: await secrets.put(tenantId, 'meta_page_token', FAKE_TOKEN),
      pageId,
      pageName: 'Synthetic Page',
    })
  ).id;

const EXPORT_PERMISSIONS = [
  'export.run',
  'conversations.view',
  'health_data.view',
  'sensitive_data.view',
  'revenue.view',
];
async function clinic(): Promise<Clinic> {
  const n = ++seq;
  const { tenantId } = await makeTenant(t.db, `Connections ${n}`, 'AE');
  const m = await addStaffMember(t.db, testKeys(), { tenantId, email: `conn-${n}@example.invalid` });
  await grantPermissions(t.db, tenantId, { kind: 'membership', id: m.membershipId }, EXPORT_PERMISSIONS);
  const channelId = `chan-move-${n}`;
  const pageId = `17700${String(n).padStart(3, '0')}`;
  const formId = `2${pageId}`;
  serve({ channelId });
  meta.harness(undefined as never).seedForm({ pageId, formId });
  const wa = await connectWa(tenantId, channelId);
  const page = await connectPage(tenantId, pageId);
  await drain(); // the first template sync
  const ids = await t.db.withTenant(tenantId, async (tx) => {
    const l = await tx.db.selectFrom('platform.location').select('id').executeTakeFirstOrThrow();
    await setLocationConnection(tx, l.id, wa);
    const [tpl] = await listSettingsTemplates(tx, wa);
    await setTemplatePlatformCategory(tx, deps.registry, clock, tpl?.id as string, 'transactional', uuidv7());
    await ensureInquirySetup(ctxOf(tx));
    const c = await createContact(ctxOf(tx), { name: `Synthetic ${n}`, locationId: l.id });
    // an old thread: a move brings it with a removed connection that only holds history, under the OLD connection's id (M12-04)
    await tx.db
      .insertInto('inbound.whatsapp_conversation')
      .values({
        connection_id: wa,
        contact_wa_id: `97150111${String(1000 + n)}`,
        last_inbound_at: clock.now(),
        window_expires_at: clock.now(),
        opted_out_at: null,
        first_touch_referral: null,
        conversation_id: null,
        updated_at: clock.now(),
      })
      .execute();
    return { locationId: l.id, contactId: c.id };
  });
  await drain();
  return { tenantId, memberId: m.membershipId, wa, channelId, page, pageId, formId, ...ids };
}
/** a lead as Meta holds it, made now */
async function seeded(c: Clinic): Promise<string> {
  const leadId = `9${String(++seq).padStart(9, '0')}`;
  meta.harness(undefined as never).seedLead({
    leadId,
    formId: c.formId,
    createdAt: clock.now(),
    adId: null,
    adsetId: null,
    campaignId: null,
    isOrganic: true,
    answers: [
      { key: 'full_name', values: [`Synthetic Lead ${seq}`] },
      { key: 'phone_number', values: [`+97150000${String(5000 + seq)}`] },
    ],
    consents: [],
  });
  return leadId;
}
/** a lead as Meta holds it and as the old clinic stored it; `made` = with its Inquiry */
async function lead(
  c: Clinic,
  o: { made: boolean; processed?: boolean; goneAtMeta?: boolean },
): Promise<string> {
  const leadId = o.goneAtMeta ? `9${String(++seq).padStart(9, '0')}` : await seeded(c);
  await t.db.withTenant(c.tenantId, async (tx) => {
    const r = await tx.db
      .selectFrom('inbound.route')
      .select('id')
      .where('external_id', '=', c.pageId)
      .where('status', '=', 'active')
      .executeTakeFirstOrThrow();
    const e = await storeInboxEntry(tx, {
      routeId: r.id,
      system: 'meta_leadgen',
      vendorEventId: leadId,
      eventType: 'leadgen',
      source: 'webhook',
      receivedAt: clock.now(),
    });
    if (o.made)
      await createInquiry(ctxOf(tx), {
        contactId: c.contactId,
        locationId: c.locationId,
        identifiers: { metaLeadId: leadId },
      });
    if (o.processed !== false)
      await tx.db
        .updateTable('inbound.inbox')
        .set({ processed: true, processed_at: clock.now(), lead_outcome: 'created' })
        .where('id', '=', e.id)
        .execute();
  });
  return leadId;
}
async function drain(): Promise<void> {
  for (let i = 0; i < 100; i++) {
    let n = 0;
    for (const pool of ['a', 'b', 'c', 'd', 'e'] as const)
      n += (
        await new WorkerPool(t.db, deps.registry, clock, {
          pool,
          workerId: `conn-${pool}`,
          concurrency: 4,
          holdsPermission: (tx, id, permission, locationId) =>
            createAccess({ tx, catalogue, actor: { kind: 'membership', id }, clock }).can(
              permission,
              locationId ?? undefined,
            ),
        }).runOnce()
      ).length;
    if (n === 0) return;
  }
  throw new Error('queue did not drain');
}
const command = (tenantId: string) => ({ tenantId, reason: 'move', ...OPS, clock, registry: deps.registry });
/** the reminders step is not what these tests are about: its record is written first */
const open = async (tenantId: string, acceptLeftBehind: string[] = [], acceptEntriesLeft = false) => {
  await remindersDone(t.db, clock, tenantId);
  return endMaintenance(t.db, {
    ...command(tenantId),
    acceptLeftBehind,
    acceptEntriesLeft,
    leadFates: leadFates({ db: t.db, leads: deps.leads }),
  });
};
/** the one list of the opening: vendor id (or `form`) -> what happens with it */
async function listed(from: string, to: string): Promise<[string, string][]> {
  const list = await entriesLeftAtOpening(t.db, to, clock.now(), leadFates({ db: t.db, leads: deps.leads }));
  const name = new Map(
    (
      await rows('select id, system, vendor_event_id as v from inbound.inbox where tenant_id = $1', [from])
    ).map((r) => [r.id, r.system === 'hosted_form' ? 'form' : r.v]),
  );
  return (list ?? []).map((e): [string, string] => [name.get(e.id), e.next]).sort();
}
async function takeExport(c: Clinic): Promise<string> {
  const { id } = await t.db.withTenant(c.tenantId, (tx) =>
    requestExport(
      tx,
      { registry: deps.registry, clock },
      { membershipId: c.memberId, correlationId: uuidv7() },
    ),
  );
  await drain();
  return id;
}
async function target(): Promise<string> {
  const { tenantId } = await makeTenant(t.db, `Connections target ${++seq}`, 'AE');
  await startMaintenance(t.db, command(tenantId));
  return tenantId;
}
const move = (from: string, exportId: string, to: string) =>
  moveTenant(
    { db: t.db, clock, registry: deps.registry, files },
    { fromTenantId: from, exportId, toTenantId: to, confirm: true, acceptWaiting: true, ...OPS },
  );
/** exported, closed and moved */
async function moved(c: Clinic): Promise<string> {
  const exportId = await takeExport(c);
  await startMaintenance(t.db, command(c.tenantId));
  const to = await target();
  await move(c.tenantId, exportId, to);
  return to;
}
const keysOf = (c: Clinic) => ({
  whatsapp: [{ id: c.wa, apiKey: FAKE_KEY, apiSecret: FAKE_SECRET }],
  pages: [{ id: c.page, token: FAKE_TOKEN }],
});
const step = (c: Clinic, to: string, confirm = true) => ({ from: c.tenantId, to, confirm, ...OPS });
const prepare = (c: Clinic, to: string, keys = keysOf(c), confirm = true) =>
  prepareKeys(deps, { ...step(c, to, confirm), keys });
const release = (
  c: Clinic,
  to: string,
  o: { side?: 'source' | 'target'; giveUp?: string[]; dry?: boolean } = {},
) => releaseConnections(deps, { ...step(c, to, !o.dry), side: o.side ?? 'source', giveUp: o.giveUp ?? [] });
const connect = (c: Clinic, to: string, o: { leave?: string[]; dry?: boolean } = {}) =>
  connectTarget(deps, { ...step(c, to, !o.dry), leave: o.leave ?? [] });
const confirm = (c: Clinic, to: string) => confirmGap(deps, step(c, to));
const codeOf = async (p: Promise<unknown>): Promise<string> => {
  try {
    await p;
    return 'ok';
  } catch (e) {
    const code = (e as { code?: unknown }).code;
    if (typeof code !== 'string') throw e;
    return code;
  }
};
const rows = async (q: string, p: unknown[] = []) => (await root.query(q, p)).rows;
const activeRoutes = (tenantId: string) =>
  rows(
    "select external_id from inbound.route where tenant_id = $1 and status = 'active' and system in ('gallabox_channel','meta_leadgen') order by 1",
    [tenantId],
  ).then((r) => r.map((x) => x.external_id));
/** everything outside a tenant holds: connections, routes, requests and the secrets that are alive */
async function outside(tenantId: string): Promise<string> {
  const wa = await rows('select * from inbound.whatsapp_connection where tenant_id = $1 order by id', [
    tenantId,
  ]);
  const pg = await rows('select * from inbound.meta_page_connection where tenant_id = $1 order by id', [
    tenantId,
  ]);
  const rt = await rows('select * from inbound.route where tenant_id = $1 order by id', [tenantId]);
  const alive = [...wa, ...pg].map((r) => secrets.live.has(r.secret_ref));
  return JSON.stringify([wa, pg, rt, alive]);
}
/** secrets named by nothing but ended or removed rows, and live rows without their secret */
async function strays(tenantId: string): Promise<string[]> {
  const live = await rows(
    `select secret_ref as r from inbound.whatsapp_connection where tenant_id = $1 and status <> 'removed'
     union all select secret_ref from inbound.meta_page_connection where tenant_id = $1 and status in ('active','paused')`,
    [tenantId],
  );
  const dead = await rows(
    `select secret_ref as r from inbound.whatsapp_connection where tenant_id = $1 and status = 'removed' and secret_ref is not null
     union all select secret_ref from inbound.meta_page_connection where tenant_id = $1 and status not in ('active','paused')
     union all select secret_ref from inbound.connection_request where tenant_id = $1 and status = 'pending'
     union all select secret_ref from inbound.meta_page_request where tenant_id = $1 and status = 'pending'`,
    [tenantId],
  );
  return [
    ...live.filter((x) => !secrets.live.has(x.r)).map(() => 'missing'),
    ...dead.filter((x) => secrets.live.has(x.r)).map(() => 'left'),
  ];
}
const livePage = async (tenantId: string): Promise<string | undefined> =>
  (
    await rows("select id from inbound.meta_page_connection where tenant_id = $1 and status = 'active'", [
      tenantId,
    ])
  )[0]?.id;
const deletes = () => gallabox.requests.filter((r) => r.method === 'DELETE').length;
const inbox = (tenantId: string) =>
  rows(
    "select vendor_event_id as id, processed, lead_outcome from inbound.inbox where tenant_id = $1 and system = 'meta_leadgen' order by vendor_event_id",
    [tenantId],
  );

// ====================================================================================================================
describe('the way through', () => {
  it('number, Page, Locations, template purposes and leads arrive in the new tenant; nobody else is touched; the clinic opens only after the gap is confirmed, sends nothing by it, and a lead of the gap arrives once', async () => {
    const other = await clinic();
    const c = await clinic();
    const old = await lead(c, { made: false, processed: false }); // never processed, too old for the first sweep
    clock.advance(60 * HOUR);
    const known = await lead(c, { made: true });
    const erased = await lead(c, { made: false });
    // M15-TPL: staff made the UTILITY reminder marketing (stricter than WhatsApp's); the move must keep that choice
    await root.query('set session_replication_role = replica');
    await root.query(
      "update inbound.whatsapp_template set platform_category = 'marketing' where tenant_id = $1",
      [c.tenantId],
    );
    await root.query('set session_replication_role = origin');
    const exportId = await takeExport(c);
    const late = await lead(c, { made: true }); // processed in the old clinic after the export
    const waiting = await lead(c, { made: false, processed: false }); // came, was never processed
    await root.query('set session_replication_role = replica');
    await root.query(
      `insert into inbound.inbox (tenant_id, system, hosted_form_id, vendor_event_id, event_type, source, payload, received_at)
       values ($1, 'hosted_form', $2, $3, 'submission', 'hosted_form', '{}', $4)`,
      [c.tenantId, uuidv7(), uuidv7(), clock.now()],
    );
    await root.query('set session_replication_role = origin');
    await startMaintenance(t.db, command(c.tenantId));
    const to = await target();
    await move(c.tenantId, exportId, to);
    // changed in the old clinic after the export: the export counts, not the live row
    await root.query('set session_replication_role = replica');
    await root.query(
      "update inbound.whatsapp_template set platform_category = 'transactional' where tenant_id = $1",
      [c.tenantId],
    );
    await root.query('set session_replication_role = origin');
    serve(c, ['reminder', 'brand_new']);
    const third = await outside(other.tenantId);
    const before = await outside(c.tenantId);
    const messages = gallabox.messages.size;

    const history = async () =>
      rows(
        'select id, status, secret_ref from inbound.whatsapp_connection where tenant_id = $1 and id = $2',
        [to, c.wa],
      );
    expect(await history()).toEqual([{ id: c.wa, status: 'removed', secret_ref: null }]);

    // the move alone released nothing, and dry runs write nothing
    expect(await activeRoutes(c.tenantId)).toEqual([c.pageId, c.channelId].sort());
    expect(await prepare(c, to, keysOf(c), false)).toMatchObject([{ keys: 'missing' }, { keys: 'missing' }]);
    expect(await codeOf(release(c, to, { dry: true }))).toBe('keys_missing');
    expect(await prepare(c, to)).toMatchObject([
      { id: c.wa, what: 'whatsapp', keys: 'checked' },
      { id: c.page, what: 'page', keys: 'checked' },
    ]);
    expect(secrets.refs(to)).toHaveLength(2); // M12-06c: stored for the new clinic, not for the old one
    expect(await release(c, to, { dry: true })).toMatchObject({ dryRun: true, gapStartedAt: null });
    expect(await outside(c.tenantId)).toBe(before);
    expect(await codeOf(connect(c, to))).toBe('nothing_released');

    const stored = await inbox(c.tenantId);
    clock.advance(1000);
    const gapStart = clock.now();
    expect(await release(c, to)).toMatchObject({
      complete: true,
      byHand: [],
      gapStartedAt: gapStart,
      connections: [{ outcome: 'released' }, { outcome: 'released' }],
    });
    expect(await activeRoutes(c.tenantId)).toEqual([]);
    expect(await strays(c.tenantId)).toEqual([]);
    expect(await inbox(c.tenantId)).toEqual(stored); // what waited still waits, unprocessed
    expect(await codeOf(open(to))).toBe('connection_gap_open');
    expect(await codeOf(confirm(c, to))).toBe('gap_not_ended');

    clock.advance(HOUR);
    const inGap = `8${known.slice(1)}`;
    meta.harness(undefined as never).seedLead({
      leadId: inGap,
      formId: c.formId,
      createdAt: clock.now(),
      adId: null,
      adsetId: null,
      campaignId: null,
      isOrganic: true,
      answers: [
        { key: 'full_name', values: ['Synthetic Gap'] },
        { key: 'phone_number', values: ['+971500009911'] },
      ],
      consents: [],
    });
    const r = await connect(c, to);
    expect(r).toMatchObject({
      complete: true,
      gapStartedAt: gapStart,
      gapEndedAt: clock.now(),
      open: { openBefore: new Date(gapStart.getTime() + 48 * HOUR), leadsFrom: null },
      whatsapp: [
        {
          id: c.wa,
          outcome: 'connected',
          locations: 1,
          purposesRead: true,
          withoutPurpose: ['brand_new (en)'],
        },
      ],
      pages: [
        {
          id: c.page,
          outcome: 'connected',
          leads: { marked: 1, toSweep: 2, maybeErased: 1, notComing: [expect.any(String)] },
        },
      ],
    });
    expect(await activeRoutes(to)).toEqual([c.pageId, c.channelId].sort());
    // what M12-02c looks for: an active sending connection for each Location the old number sent for
    expect(
      await rows(
        `select l.location_id as location, c.id, c.status from inbound.connection_location l
           join inbound.whatsapp_connection c on c.id = l.connection_id and c.tenant_id = l.tenant_id where l.tenant_id = $1`,
        [to],
      ),
    ).toEqual([{ location: c.locationId, id: r.whatsapp[0]?.connectionId, status: 'active' }]);
    expect(await strays(to)).toEqual([]);
    expect(
      await rows(
        `select t.template_name, t.platform_category, t.awaiting_platform_category as waits, t.meta_status, t.meta_category
           from inbound.whatsapp_template t join inbound.whatsapp_connection c on c.id = t.connection_id and c.tenant_id = t.tenant_id
          where t.tenant_id = $1 and c.status = 'active' order by 1`,
        [to],
      ),
    ).toEqual([
      // M15-TPL: no purpose in the export, so it took WhatsApp's category and is usable at once
      {
        template_name: 'brand_new',
        platform_category: 'transactional',
        waits: false,
        meta_status: 'APPROVED',
        meta_category: 'UTILITY',
      },
      {
        template_name: 'reminder',
        platform_category: 'marketing',
        waits: false,
        meta_status: 'APPROVED',
        meta_category: 'UTILITY',
      },
    ]);
    expect(await inbox(to)).toEqual([{ id: known, processed: true, lead_outcome: 'created' }]);

    expect(await history()).toEqual([{ id: c.wa, status: 'removed', secret_ref: null }]); // holds history, stays removed

    // again: nothing is connected, marked or released twice
    const webhooks = gallabox.webhooks.size;
    expect(await connect(c, to)).toMatchObject({ complete: true });
    expect(await release(c, to)).toMatchObject({ complete: true, connections: [] });
    expect(gallabox.webhooks.size).toBe(webhooks);
    expect(await inbox(to)).toHaveLength(1);

    expect(await codeOf(open(to))).toBe('connection_gap_open');
    await confirm(c, to);
    // one row per command in the new tenant, with who and how it ended, also for a refused one; none in the third clinic
    const steps = await rows(
      "select data from platform.audit_log where action = 'tenant.connection_step' and tenant_id = $1 order by id",
      [to],
    );
    expect(steps.map((x) => `${x.data.step} ${x.data.result}`)).toEqual([
      'prepare-keys done',
      'connect-target refused',
      'release-connections done',
      'confirm-gap refused',
      'connect-target done',
      'connect-target done',
      'release-connections done',
      'confirm-gap done',
    ]);
    expect(steps[1]?.data).toMatchObject({ code: 'nothing_released', ...OPS });
    expect(steps[2]?.data).toMatchObject({ ids: [c.wa, c.page], outcomes: ['released', 'released'] });
    expect(steps[4]?.data).toMatchObject({ n_lead_marks: 1, n_leads_to_sweep: 2, n_leads_not_coming: 1 });
    expect(await outside(other.tenantId)).toBe(third);
    // no key and no token in a log line, an audit row or a request row
    const written = [
      ...logged,
      ...(await rows('select data::text as x from platform.audit_log')).map((x) => x.x),
      ...(await rows('select r::text as x from inbound.connection_request r')).map((x) => x.x),
      ...(await rows('select r::text as x from inbound.meta_page_request r')).map((x) => x.x),
    ].join('\n');
    expect(written).toContain(OPS.ticket);
    for (const key of [FAKE_KEY, FAKE_SECRET, FAKE_TOKEN]) expect(written).not.toContain(key);
    // the one list: each entry once, with what happens to it. The lead the export brought is not in it; the first sweep's are only told
    expect(await listed(c.tenantId, to)).toEqual(
      [
        [old, 'by_hand'],
        ['form', 'by_hand'],
        [late, 'sweep'],
        [waiting, 'sweep'],
        [erased, 'maybe_erased'],
      ].sort(),
    );
    // the number and the Page are asked about first, then the entries; a refusal keeps no release away
    expect(await codeOf(open(to))).toBe('entries_left_behind');
    const begun =
      "select 1 from platform.audit_log where action = 'tenant.move_target_opening' and tenant_id = $1";
    expect(await rows(begun, [to])).toEqual([]);
    await open(to, [], true);
    const ended =
      "select data from platform.audit_log where action = 'tenant.maintenance_ended' and tenant_id = $1";
    expect(await rows(ended, [to])).toMatchObject([{ data: { entries_left_accepted: 2 } }]);
    for (let h = 0; h < 3; h++) {
      await drain();
      clock.advance(HOUR);
    }
    await drain();
    const made = await rows(
      'select meta_lead_id as id, count(*)::int as n from inquiry.first_touch_identifier where tenant_id = $1 group by 1',
      [to],
    );
    // the late, the waiting and the gap lead came by the sweep, once; the one the export brought was not made again, and the old one
    // did not come. The lead without an Inquiry comes back too: the open case of M12-02f
    expect(new Map(made.map((x) => [x.id, x.n]))).toEqual(
      new Map([known, late, waiting, inGap, erased].map((id) => [id, 1])),
    );
    expect(gallabox.messages.size).toBe(messages);
  }, 120_000);

  it('a paused number stays paused, and a connection given up is not connected and does not keep the clinic closed', async () => {
    const c = await clinic();
    await setConnectionPaused(deps.whatsapp as ConnectDeps, c.tenantId, c.wa, true);
    const to = await moved(c);
    serve(c);
    await prepare(c, to, { ...keysOf(c), pages: [] });
    expect(await codeOf(release(c, to, { giveUp: [uuidv7()] }))).toBe('unknown_connection');
    await release(c, to, { giveUp: [c.page] });
    const r = await connect(c, to);
    expect(r).toMatchObject({ complete: true, left: [c.page], pages: [] });
    expect(await activeRoutes(to)).toEqual([c.channelId]);
    expect(
      await rows(
        "select status from inbound.whatsapp_connection where tenant_id = $1 and status <> 'removed'",
        [to],
      ),
    ).toEqual([{ status: 'disabled' }]);
    expect(await codeOf(connect(c, to, { leave: [c.wa] }))).toBe('already_connected');
    await confirm(c, to);
    expect(await codeOf(open(to))).toBe('ok');
  }, 60_000);
});

describe('refused before anything is released', () => {
  it('not a finished move, a sandbox, keys that do not work, work in flight, an opened target, a cancelled move', async () => {
    const c = await clinic();
    const to = await target();
    expect(await codeOf(prepare(c, to))).toBe('not_moved');
    expect(await codeOf(release(c, to))).toBe('not_moved');
    const box = await makeSandbox(t.db, 'Connections sandbox');
    for (const run of [prepare, release, connect, confirm])
      expect(await codeOf(run(c, box.tenantId)), run.name).toBe('sandbox_tenant');
    expect(await codeOf(connectUnite(deps, { ...step(c, box.tenantId), keys: [], newKeys: false }))).toBe(
      'sandbox_tenant',
    );
    const exportId = await takeExport(c);
    await startMaintenance(t.db, command(c.tenantId));
    await move(c.tenantId, exportId, to);
    serve(c);
    const before = await outside(c.tenantId);
    const gone = deletes();
    // nobody ran the release: opened now, the new tenant could never get the number
    expect(await codeOf(open(to))).toBe('connections_not_released');

    // the load is not finished: the old clinic's runs and messages may not have been ended
    await root.query('set session_replication_role = replica');
    await root.query('update platform.tenant set move_loaded_at = null where id = $1', [to]);
    expect(await codeOf(release(c, to))).toBe('move_unfinished');
    expect(await codeOf(connect(c, to))).toBe('move_unfinished');
    expect(await codeOf(connectUnite(deps, { ...step(c, to), keys: [], newKeys: false }))).toBe(
      'move_unfinished',
    );
    await root.query('update platform.tenant set move_loaded_at = $1 where id = $2', [clock.now(), to]);

    // wrong keys: refused, removed again, and the row that named them is ended
    const bad = { ...keysOf(c), whatsapp: [{ id: c.wa, apiKey: 'wrong', apiSecret: 'wrong' }] };
    expect(await prepare(c, to, bad)).toMatchObject([{ keys: 'check_failed' }, { keys: 'checked' }]);
    expect(await codeOf(release(c, to))).toBe('keys_missing');
    await prepare(c, to);
    // good when stored, refused now
    gallabox.failAllWith = 401;
    expect(await codeOf(release(c, to))).toBe('keys_check_failed');
    gallabox.failAllWith = undefined;

    await root.query(
      `insert into platform.work_item (tenant_id, kind, pool, priority, state, not_before, claimed_by, lease_until, correlation_id)
       select tenant_id, kind, pool, priority, 'claimed', not_before, 'w', $2, correlation_id
         from platform.work_item where tenant_id = $1 limit 1`,
      [c.tenantId, new Date(clock.now().getTime() + HOUR)],
    );
    expect(await codeOf(release(c, to))).toBe('work_in_flight');
    expect(await codeOf(connect(c, to))).toBe('nothing_released'); // no gap was started by a refused release
    await root.query("update platform.work_item set state = 'dropped' where tenant_id = $1", [c.tenantId]);

    await root.query('update platform.tenant set mode_changes = mode_changes + 1 where id = $1', [to]);
    expect(await codeOf(release(c, to))).toBe('target_opened');
    await root.query('update platform.tenant set mode_changes = mode_changes - 1 where id = $1', [to]);
    await root.query('set session_replication_role = origin');

    expect(await codeOf(release(c, to, { side: 'target' }))).toBe('not_cancelled');
    await cancelMove(
      { db: t.db, clock },
      { fromTenantId: c.tenantId, toTenantId: to, confirm: true, ...OPS },
    );
    expect(await codeOf(release(c, to))).toBe('move_cancelled');
    expect(await outside(c.tenantId)).toBe(before);
    expect(deletes()).toBe(gone);
  }, 60_000);
});

describe('the new tenant opens only on a recorded fact', () => {
  /** the real database, with something that happens right before the n-th transaction of one kind */
  const rightBefore = (kind: 'withTenant' | 'withProvisioner', n: number, act: () => Promise<unknown>) => {
    let left = n;
    return new Proxy(t.db, {
      get: (db, key) => {
        const real = Reflect.get(db, key) as unknown;
        if (typeof real !== 'function') return real;
        if (key !== kind) return real.bind(db);
        return async (...args: unknown[]) => {
          if (--left === 0) await act();
          return real.apply(db, args);
        };
      },
    });
  };

  it('an old clinic without a number and a Page: the release records that, and only then it opens', async () => {
    const c = await clinic();
    await removeConnection(deps.whatsapp as ConnectDeps, c.tenantId, c.wa);
    await removeMetaPage(deps.pages as PageDeps, c.tenantId, c.page);
    const to = await moved(c);
    expect(await release(c, to, { dry: true })).toMatchObject({ connections: [], gapStartedAt: null });
    expect(await codeOf(open(to))).toBe('connections_not_released');
    expect(await release(c, to)).toMatchObject({ complete: true, connections: [], gapStartedAt: null });
    expect(await codeOf(open(to))).toBe('ok');
  }, 60_000);

  it('everything given up by name: it opens without a confirmation, once the operator also named what the old clinic still has; a release that starts while it opens is refused, and nothing is taken', async () => {
    const c = await clinic();
    const to = await moved(c);
    serve(c);
    const real = (deps.whatsapp as ConnectDeps).openChannel;
    (deps.whatsapp as ConnectDeps).openChannel = (ref, at) => ({
      ...real(ref, at),
      removeWebhook: async () => {
        throw new Error('provider down (injected)');
      },
    });
    try {
      expect(await release(c, to, { giveUp: [c.wa] }).catch((e) => e.code)).toBe('keys_missing'); // the Page is not given up
      expect(await release(c, to, { giveUp: [c.wa, c.page] })).toMatchObject({ complete: false });
    } finally {
      (deps.whatsapp as ConnectDeps).openChannel = real;
    }
    const held = await outside(c.tenantId);
    const gone = deletes();
    expect(await open(to).catch((e) => [e.code, [...e.ids].sort()])).toEqual([
      'given_up_still_connected',
      [c.wa, c.page].sort(),
    ]);
    expect(await codeOf(open(to, [c.wa]))).toBe('given_up_still_connected');
    expect(await acceptedLeftBehind(t.db, to, [c.wa, uuidv7()])).toEqual([c.wa]);
    let raced: string | undefined;
    // between the look at the gap and the write of the tenant row
    const db = rightBefore('withProvisioner', 7, async () => {
      raced = await codeOf(release(c, to, { giveUp: [c.wa, c.page] }));
    });
    expect(await codeOf(endMaintenance(db, { ...command(to), acceptLeftBehind: [c.wa, c.page] }))).toBe('ok');
    expect(
      await rows(
        "select data->'left_behind' as x from platform.audit_log where action = 'tenant.move_target_opening' and tenant_id = $1",
        [to],
      ),
    ).toEqual([{ x: [c.wa, c.page] }]);
    expect(raced).toBe('opening_begun');
    expect(await outside(c.tenantId)).toBe(held);
    expect(deletes()).toBe(gone);
  }, 60_000);

  it('a number on Meta Cloud, which the tool cannot release: refused with its id until it is given up by name, and it stays where it is', async () => {
    const c = await clinic();
    await removeMetaPage(deps.pages as PageDeps, c.tenantId, c.page);
    const to = await moved(c);
    await root.query('set session_replication_role = replica'); // no way of the platform makes one today
    await root.query(
      "update inbound.whatsapp_connection set provider = 'meta_cloud', phone_number_id = '1770001', waba_id = '1770002' where id = $1 and tenant_id = $2",
      [c.wa, c.tenantId],
    );
    await root.query('set session_replication_role = origin');
    const held = await outside(c.tenantId);
    expect(await release(c, to).catch((e) => [e.code, e.ids])).toEqual(['meta_cloud_number', [c.wa]]);
    expect(await codeOf(open(to))).toBe('connections_not_released');
    expect(await release(c, to, { giveUp: [c.wa] })).toMatchObject({ byHand: [c.wa] });
    expect(await outside(c.tenantId)).toBe(held);
    expect(await codeOf(open(to))).toBe('given_up_still_connected');
    expect(await codeOf(open(to, [c.wa]))).toBe('ok');
  }, 60_000);

  it('only the first opening is concerned: later maintenance of a moved clinic ends as in any clinic, also without a record of a release', async () => {
    const c = await clinic();
    const to = await moved(c);
    expect(await codeOf(open(to))).toBe('connections_not_released');
    // opened before there was such a rule: the tenant row alone, nothing recorded
    await t.db.withProvisioner(to, (tx) =>
      tx.db.updateTable('platform.tenant').set({ mode: 'normal' }).where('id', '=', to).execute(),
    );
    await startMaintenance(t.db, command(to));
    expect(await codeOf(open(to))).toBe('ok');
    expect(
      await rows(
        "select id from platform.audit_log where action = 'tenant.move_target_opening' and tenant_id = $1",
        [to],
      ),
    ).toEqual([]);
  }, 60_000);

  it('a release that starts after the first look and before the lock: the opening is refused', async () => {
    const c = await clinic();
    await removeConnection(deps.whatsapp as ConnectDeps, c.tenantId, c.wa);
    await removeMetaPage(deps.pages as PageDeps, c.tenantId, c.page);
    const to = await moved(c);
    await release(c, to); // recorded: nothing to release
    serve(c);
    // the start row as a release writes it, in its own transaction. (No way of the platform gives the closed clinic a number again.)
    const db = rightBefore('withTenant', 7, () =>
      t.db.withTenant(to, async (tx) => {
        await holdTarget(tx, c.tenantId);
        await recordGap(
          tx,
          GAP_STARTED,
          { ...OPS, source: c.tenantId, at: clock.now(), correlationId: uuidv7() },
          { whatsapp: [uuidv7()], pages: [], paused: [], left: [] },
        );
      }),
    );
    await remindersDone(t.db, clock, to);
    expect(await codeOf(endMaintenance(db, command(to)))).toBe('connection_gap_open');
    expect(await codeOf(open(to))).toBe('connection_gap_open');
  }, 60_000);
});

describe('stopped, failed or run twice', () => {
  it('release: a provider that fails: the number is not released here and the tool says so; a secret left behind goes with the next run; nothing is asked twice', async () => {
    const c = await clinic();
    const to = await moved(c);
    serve(c);
    await prepare(c, to);
    const real = (deps.whatsapp as ConnectDeps).openChannel;
    const start = deletes();
    (deps.whatsapp as ConnectDeps).openChannel = (ref, at) => ({
      ...real(ref, at),
      removeWebhook: async () => {
        throw new Error('provider down (injected)');
      },
    });
    try {
      expect(await release(c, to)).toMatchObject({
        complete: false,
        connections: [
          { id: c.wa, outcome: 'provider_failed' },
          { id: c.page, outcome: 'not_tried' },
        ],
      });
    } finally {
      (deps.whatsapp as ConnectDeps).openChannel = real;
    }
    expect(await activeRoutes(c.tenantId)).toEqual([c.pageId, c.channelId].sort());
    expect(await connect(c, to)).toMatchObject({
      complete: false,
      whatsapp: [{ outcome: 'still_in_old_clinic' }],
      pages: [{ outcome: 'still_in_old_clinic' }],
    });
    expect(await codeOf(open(to))).toBe('connection_gap_open');

    // removed at the provider and here, but the secret store stops
    secrets.stopRemove = true;
    await release(c, to).catch(() => undefined);
    await release(c, to);
    expect(await activeRoutes(c.tenantId)).toEqual([]);
    expect(await strays(c.tenantId)).toEqual([]);
    expect(deletes()).toBe(start + 1);
    expect(await connect(c, to)).toMatchObject({ complete: true });
  }, 60_000);

  it('prepare-keys: stopped between the row and the value, the next run cleans up; keys in use by another run are not taken away', async () => {
    const c = await clinic();
    const to = await moved(c);
    serve(c);
    secrets.stopPut = true;
    await expect(prepare(c, to)).rejects.toThrow('stopped');
    await prepare(c, to);
    const pending = () =>
      rows("select id from inbound.connection_request where tenant_id = $1 and status = 'pending'", [to]);
    expect(await pending()).toHaveLength(1);
    await release(c, to);
    // two runs at the same moment: one connects, the other must not delete the keys the connection lives on
    const both = await Promise.allSettled([connect(c, to), connect(c, to)]);
    expect(both.some((x) => x.status === 'fulfilled')).toBe(true);
    clock.advance(3 * 60_000);
    expect(await connect(c, to)).toMatchObject({ complete: true });
    expect(await pending()).toEqual([]);
    expect(await strays(to)).toEqual([]);
    expect(await activeRoutes(to)).toEqual([c.pageId, c.channelId].sort());
  }, 60_000);

  it('connect-target: stopped after the claim, before the webhook: undone and asked for keys, never a second webhook', async () => {
    const c = await clinic();
    const to = await moved(c);
    serve(c);
    await prepare(c, to);
    await release(c, to);
    const hooks = gallabox.webhooks.size;
    const digest = randomBytes(32).toString('hex');
    const [req] = await rows(
      "select secret_ref from inbound.connection_request where tenant_id = $1 and status = 'pending'",
      [to],
    );
    await t.db.withConnector(to, async (tx) => {
      await connectRoute(tx, 'gallabox_channel', c.channelId);
      const routeId = await connectRoute(tx, 'gallabox', digest);
      await tx.db
        .insertInto('inbound.whatsapp_connection')
        .values({
          route_id: routeId,
          provider: 'gallabox',
          display_phone: '+971 4 000 1205',
          provider_account_id: FAKE_ACCOUNT,
          provider_channel_id: c.channelId,
          webhook_token_digest: digest,
          secret_ref: req.secret_ref,
          last_event_at: clock.now(),
        })
        .execute();
    });
    expect(await connect(c, to)).toMatchObject({ complete: false, whatsapp: [{ outcome: 'keys_needed' }] });
    expect(await strays(to)).toEqual([]);
    expect(await prepare(c, to)).toMatchObject([{ keys: 'checked' }, { keys: 'connected' }]);
    expect(await connect(c, to)).toMatchObject({ complete: true });
    expect(gallabox.webhooks.size).toBe(hooks + 1);
  }, 60_000);

  it('connect-target: stopped after the number was connected and before the request was ended, and after the Page was claimed and before Meta was told: both are finished, once', async () => {
    const c = await clinic();
    const to = await moved(c);
    serve(c);
    await prepare(c, to);
    await release(c, to);
    const refIn = async (table: string) =>
      (
        await rows(`select secret_ref as r from ${table} where tenant_id = $1 and status = 'pending'`, [to])
      )[0]?.r;
    const wa = await connectGallaboxStored(deps.whatsapp as ConnectDeps, to, {
      secretRef: await refIn('inbound.connection_request'),
      accountId: FAKE_ACCOUNT,
      channelId: c.channelId,
      displayPhone: '+971 4 000 1205',
    });
    const token = await refIn('inbound.meta_page_request');
    const page = await t.db.withConnector(to, async (tx) => {
      const routeId = await connectRoute(tx, 'meta_leadgen', c.pageId);
      const row = await tx.db
        .insertInto('inbound.meta_page_connection')
        .values({
          route_id: routeId,
          page_id: c.pageId,
          page_name: 'Synthetic Page',
          secret_ref: token,
          connected_at: clock.now(),
        })
        .returning('id')
        .executeTakeFirstOrThrow();
      return row.id;
    });
    const channel = (deps.pages as PageDeps).openChannel(token);
    expect(await channel.pageSubscribed(c.pageId)).toBe(false);
    const hooks = gallabox.webhooks.size;
    expect(await connect(c, to)).toMatchObject({
      complete: true,
      whatsapp: [{ outcome: 'connected', connectionId: wa.id, locations: 1 }],
      pages: [{ outcome: 'connected', connectionId: page }],
    });
    expect(gallabox.webhooks.size).toBe(hooks);
    expect(await channel.pageSubscribed(c.pageId)).toBe(true);
    expect(await strays(to)).toEqual([]);
    expect(
      await rows(
        "select count(*)::int as n from platform.work_item where tenant_id = $1 and kind = 'inbound.sweep_leads' and state = 'ready'",
        [to],
      ),
    ).toEqual([{ n: 1 }]);
    for (const table of ['inbound.connection_request', 'inbound.meta_page_request'])
      expect(await refIn(table), table).toBeUndefined();
  }, 60_000);

  it('a Page another tenant claims after the release: leads made before its own connect never reach it', async () => {
    const c = await clinic();
    const old = await lead(c, { made: true });
    const to = await moved(c);
    serve(c);
    await release(c, to, { giveUp: [c.wa, c.page] });
    clock.advance(HOUR);
    const inGap = await seeded(c);
    const { tenantId: taker } = await makeTenant(t.db, `Page taker ${++seq}`, 'AE');
    clock.advance(HOUR);
    await connectPage(taker, c.pageId);
    clock.advance(HOUR);
    const theirs = await seeded(c);
    await drain();
    expect((await inbox(taker)).map((x) => x.id)).toEqual([theirs]);
    expect([old, inGap]).not.toContain(theirs);

    // that clinic gives the Page away: the next one gets what was made since, and nothing made while others had it
    await removeMetaPage(deps.pages as PageDeps, taker, (await livePage(taker)) as string);
    clock.advance(HOUR);
    const nobodys = await seeded(c);
    const { tenantId: next } = await makeTenant(t.db, `Page taker ${++seq}`, 'AE');
    clock.advance(HOUR);
    await connectPage(next, c.pageId);
    await drain();
    expect((await inbox(next)).map((x) => x.id)).toEqual([nobodys]);
  }, 60_000);

  it('a number another tenant took meanwhile is refused as unavailable and that tenant keeps it; after 48 hours leads that nothing brings are listed', async () => {
    const c = await clinic();
    await lead(c, { made: false, processed: false });
    const to = await moved(c);
    serve(c);
    await prepare(c, to);
    await release(c, to);
    const { tenantId: taker } = await makeTenant(t.db, `Taker ${++seq}`, 'AE');
    await connectWa(taker, c.channelId);
    const theirs = await outside(taker);
    clock.advance(50 * HOUR);
    const r = await connect(c, to);
    expect(r).toMatchObject({ complete: false, whatsapp: [{ outcome: 'channel_unavailable' }] });
    expect(r.pages[0]?.leads?.notComing).toHaveLength(1);
    expect(r.open.openBefore.getTime()).toBeLessThan(clock.now().getTime());
    expect(await outside(taker)).toBe(theirs);
    expect(await strays(to)).toEqual([]);
    // the way out that the runbook names: go on without this one, confirm, open
    expect(await codeOf(confirm(c, to))).not.toBe('ok');
    expect(await connect(c, to, { leave: [c.wa] })).toMatchObject({ complete: true });
    expect(await codeOf(open(to))).toBe('connection_gap_open');
    expect(await codeOf(confirm(c, to))).toBe('ok');
    expect(await codeOf(open(to))).toBe('entries_left_behind');
    expect(await codeOf(open(to, [], true))).toBe('ok');
    expect(await activeRoutes(to)).toEqual([c.pageId]);
    expect(await outside(taker)).toBe(theirs);
  }, 60_000);
});

describe('the first lead sweep after the opening', () => {
  it('runs late and fails twice: it still asks from 48 hours before the opening, once; what Meta no longer gives is named', async () => {
    const c = await clinic();
    const exportId = await takeExport(c);
    clock.advance(HOUR);
    const tooOld = await lead(c, { made: false, processed: false });
    clock.advance(1.5 * HOUR);
    const oldest = await lead(c, { made: false, processed: false });
    const lost = await lead(c, { made: false, processed: false, goneAtMeta: true });
    clock.advance(45 * HOUR);
    await startMaintenance(t.db, command(c.tenantId));
    const to = await target();
    await move(c.tenantId, exportId, to);
    serve(c);
    await prepare(c, to);
    await release(c, to);
    await connect(c, to);
    await confirm(c, to);
    clock.advance(2.5 * HOUR); // the oldest lead is 47.5 hours old
    expect(await listed(c.tenantId, to)).toEqual(
      [
        [tooOld, 'by_hand'],
        [oldest, 'sweep'],
        [lost, 'sweep'],
      ].sort(),
    );
    const check = () => leadsNotHere({ db: t.db, leads: deps.leads }, to);
    expect(await check()).toBeNull(); // not opened yet
    await open(to, [], true);
    const openedAt = clock.now();
    const asked = () =>
      meta.requests
        .map((r) => decodeURIComponent(r.url))
        .filter((u) => u.includes(c.formId) && u.includes('time_created'))
        .map((u) => Number(/"value":(\d+)/.exec(u)?.[1]) * 1000);
    const from = asked().length;
    clock.advance(HOUR); // no worker for an hour, then Meta does not answer
    meta.harness(undefined as never).failAll('unavailable');
    await drain();
    expect(await check()).toEqual({ openedAt, waiting: [c.pageId], missing: [] });
    meta.harness(undefined as never).failAll(null);
    // Meta answers, but the leads cannot be stored: that is no success either
    await root.query(
      `alter table inbound.inbox add constraint test_refuses check (vendor_event_id <> '${oldest}' or tenant_id <> '${to}')`,
    );
    clock.advance(20 * 60_000);
    await drain();
    expect(asked().length).toBeGreaterThan(from);
    expect(await inbox(to)).toEqual([]);
    expect(await check()).toMatchObject({ waiting: [c.pageId] });
    await root.query('alter table inbound.inbox drop constraint test_refuses');
    clock.advance(20 * 60_000);
    await drain();
    expect((await inbox(to)).map((x) => x.id)).toEqual([oldest]);
    expect(asked().slice(from)).toEqual(
      asked()
        .slice(from)
        .fill(openedAt.getTime() - 48 * HOUR),
    );
    const missing = await check();
    const [lostId] = (await rows('select id from inbound.inbox where vendor_event_id = $1', [lost])).map(
      (r) => r.id,
    );
    expect(missing).toMatchObject({ waiting: [], missing: [{ id: lostId }] });
    const words = notHereLines(missing).join('\n');
    expect(words).toContain(lostId);
    expect(words).not.toContain(lost);
    // from now on as always, and nothing comes twice
    const done = asked().length;
    clock.advance(HOUR);
    await drain();
    expect(asked().slice(done)).toEqual([clock.now().getTime() - 48 * HOUR]);
    expect((await inbox(to)).map((x) => x.id)).toEqual([oldest]);
  }, 90_000);
});

describe('after a cancelled move', () => {
  it('the new tenant gives back what it holds, and the old clinic connects the same number and Page again', async () => {
    const c = await clinic();
    const to = await moved(c);
    serve(c);
    await prepare(c, to);
    await release(c, to);
    await connect(c, to);
    clock.advance(HOUR);
    const inGap = await seeded(c);
    expect(
      await cancelMove(
        { db: t.db, clock },
        { fromTenantId: c.tenantId, toTenantId: to, confirm: true, ...OPS },
      ),
    ).toMatchObject({ releaseStarted: true });
    expect(await codeOf(connect(c, to))).toBe('move_cancelled');
    const freed = await release(c, to, { side: 'target' });
    expect(freed).toMatchObject({ complete: true, byHand: [] });
    // the new connections only: the removed one that holds the history (the old connection's id) is not one of them
    expect(freed.connections.map((x) => x.outcome)).toEqual(['released', 'released']);
    expect(freed.connections.map((x) => x.id)).not.toContain(c.wa);
    expect(await activeRoutes(to)).toEqual([]);
    expect(await strays(to)).toEqual([]);
    await connectWa(c.tenantId, c.channelId);
    await connectPage(c.tenantId, c.pageId);
    expect(await activeRoutes(c.tenantId)).toEqual([c.pageId, c.channelId].sort());
    expect(await codeOf(open(c.tenantId))).toBe('ok');
    await drain();
    expect((await inbox(c.tenantId)).map((x) => x.id)).toContain(inGap); // one clinic: its sweep looks back over the move
  }, 60_000);
});

describe('one clinic over several moves', () => {
  /** released and connected, with one lead that only the old clinic holds and one made while nobody had the Page */
  async function through(c: Clinic, to: string) {
    const waiting = await lead(c, { made: false, processed: false });
    await prepare(c, to);
    await release(c, to);
    clock.advance(HOUR);
    const inGap = await seeded(c);
    clock.advance(HOUR);
    const r = await connect(c, to);
    expect(r).toMatchObject({ complete: true, open: { leadsFrom: null } });
    return { r, waiting, inGap };
  }
  const arrivedOnce = async (to: string, ids: string[]) => {
    await drain();
    const got = (await inbox(to)).filter((x) => ids.includes(x.id));
    expect(got.map((x) => [x.id, x.processed])).toEqual([...ids].sort().map((id) => [id, true]));
  };

  it('a move that was cancelled after the connect and done again into a third tenant: the leads of the second gap arrive, as the tool said', async () => {
    const first = await clinic();
    const b = await moved(first);
    serve(first);
    const before = await through(first, b);
    await cancelMove(
      { db: t.db, clock },
      { fromTenantId: first.tenantId, toTenantId: b, confirm: true, ...OPS },
    );
    await release(first, b, { side: 'target' });
    await open(first.tenantId);
    const again = {
      ...first,
      wa: await connectWa(first.tenantId, first.channelId),
      page: await connectPage(first.tenantId, first.pageId),
    };
    await drain();
    const to = await moved(again);
    const { r, waiting, inGap } = await through(again, to);
    // the lead that waited since the cancelled move too: the old clinic never processed it
    expect(r.pages[0]?.leads).toMatchObject({ toSweep: 2, notComing: [] });
    await confirm(again, to);
    await open(to);
    await arrivedOnce(to, [before.waiting, waiting, inGap]);
  }, 90_000);

  it('a clinic that moved twice within two days: the leads of the second gap arrive', async () => {
    const z = await clinic();
    const a = await moved(z);
    serve(z);
    const { r } = await through(z, a);
    await confirm(z, a);
    await open(a);
    await drain();
    const m = await addStaffMember(t.db, testKeys(), {
      tenantId: a,
      email: `conn-again-${++seq}@example.invalid`,
    });
    await grantPermissions(t.db, a, { kind: 'membership', id: m.membershipId }, EXPORT_PERMISSIONS);
    const second: Clinic = {
      ...z,
      tenantId: a,
      memberId: m.membershipId,
      wa: r.whatsapp[0]?.connectionId as string,
      page: r.pages[0]?.connectionId as string,
    };
    const to = await moved(second);
    const next = await through(second, to);
    expect(next.r.pages[0]?.leads).toMatchObject({ toSweep: 1, notComing: [] });
    await confirm(second, to);
    await open(to);
    await arrivedOnce(to, [next.waiting, next.inGap]);
  }, 90_000);

  it('another clinic had the Page during the gap: its leads and older ones do not come, and the counts say so', async () => {
    const c = await clinic();
    const old = await lead(c, { made: false, processed: false });
    const to = await moved(c);
    serve(c);
    await prepare(c, to);
    await release(c, to);
    clock.advance(HOUR);
    const early = await seeded(c);
    const { tenantId: taker } = await makeTenant(t.db, `Page taker ${++seq}`, 'AE');
    const theirs = await connectPage(taker, c.pageId);
    clock.advance(HOUR);
    const foreign = await seeded(c);
    clock.advance(HOUR);
    await removeMetaPage(deps.pages as PageDeps, taker, theirs);
    const end = clock.now();
    clock.advance(HOUR);
    const late = await seeded(c);
    clock.advance(HOUR);
    const r = await connect(c, to);
    expect(r).toMatchObject({ complete: true, open: { leadsFrom: end } });
    expect(r.pages[0]?.leads).toMatchObject({ toSweep: 0, notComing: [expect.any(String)] });
    await confirm(c, to);
    expect(await listed(c.tenantId, to)).toEqual([[old, 'by_hand']]);
    await open(to, [], true);
    await arrivedOnce(to, [late]);
    const got = (await inbox(to)).map((x) => x.id);
    for (const id of [old, early, foreign]) expect(got).not.toContain(id);

    // had that clinic released the Page for a move of its own, its leads would still be its own: other words, and the own connect
    const { tenantId: takersNew } = await makeTenant(t.db, `Page taker ${++seq}`, 'AE');
    for (const id of [taker, takersNew]) await startMaintenance(t.db, command(id));
    const mark = { ...OPS, clock, correlationId: uuidv7() };
    await claimMoveTarget(t.db, { ...mark, tenantId: takersNew, otherTenantId: taker });
    const targetChanges = (await moveMarkOf(t.db, takersNew))?.modeChanges as number;
    await markMovedOut(t.db, { ...mark, tenantId: taker, otherTenantId: takersNew, targetChanges });
    const gap = (await t.db.withTenant(to, connectionGapIn)) as ConnectionGap;
    const until = await openUntil(t.db, to, gap);
    expect(until).toMatchObject({ otherInMove: true });
    expect(until.leadsFrom?.getTime()).toBeGreaterThan(end.getTime());
    const line = openBeforeLine(until, clock.now());
    expect(line).toContain('is itself being moved');
    expect(line).not.toContain('had a Page until');
  }, 90_000);
});

describe('the Unite connection', () => {
  it('is made under the same id with new keys and the same Locations, once; a run that stopped is finished; keys can be replaced', async () => {
    const c = await clinic();
    const oldRef = await secrets.put(
      c.tenantId,
      'unite_connection',
      JSON.stringify({ app_id: 'a', app_key: 'old' }),
    );
    const id = await t.db.withTenant(c.tenantId, async (tx) => {
      const conn = await createConnection(ctxOf(tx), {
        name: 'Unite',
        environment: 'sandbox',
        credentialRef: oldRef,
      });
      await bindLocation(ctxOf(tx), conn.id, { locationId: c.locationId, externalClinicId: '101' });
      return conn.id;
    });
    const to = await moved(c);
    const run = (keys: { id: string; app_id: string; app_key: string }[], newKeys = false, yes = true) =>
      connectUnite(deps, { ...step(c, to, yes), keys, newKeys });
    const key = { id, app_id: 'a', app_key: 'new' };
    const refOf = async (): Promise<SecretRef> =>
      (await rows('select credential_ref as r from platform.unite_connection where tenant_id = $1', [to]))[0]
        ?.r;
    expect(await run([key], false, false)).toMatchObject([{ connection: 'ready' }]);
    expect(await run([])).toMatchObject([{ connection: 'keys_needed' }]);
    expect(await refOf()).toBeUndefined();
    expect(await codeOf(run([{ ...key, id: uuidv7() }]))).toBe('unknown_connection');

    secrets.stopPut = true; // between the row and the value
    await expect(run([key])).rejects.toThrow('stopped');
    const done = [{ id, connection: 'connected', locations: [{ id: c.locationId, outcome: 'bound' }] }];
    // the row is there and names nothing: not "connected", and the next keys are stored without --new-keys
    expect(await run([], false, false)).toMatchObject([{ connection: 'keys_needed' }]);
    expect(await run([])).toMatchObject([{ connection: 'keys_needed' }]);
    expect(await run([key])).toEqual(done);
    expect(await refOf()).not.toBe(oldRef);
    expect(JSON.parse(await secrets.reveal(await refOf()))).toEqual({ app_id: 'a', app_key: 'new' });
    expect(await run([])).toMatchObject([
      { connection: 'connected', locations: [{ outcome: 'already_bound' }] },
    ]);
    await run([{ ...key, app_key: 'newer' }], true);
    expect(await secrets.reveal(await refOf())).toContain('newer');
    expect(JSON.parse(await secrets.reveal(oldRef))).toEqual({ app_id: 'a', app_key: 'old' });
    // M12-06c: each clinic's keys are its own, so deleting the old clinic leaves the new one's
    expect(secrets.refs(c.tenantId)).toContain(oldRef);
    expect(secrets.refs(to)).toEqual([await refOf()]);
    expect(
      await rows(
        'select id, fallback_service_id from platform.unite_connection where tenant_id = any($1) order by tenant_id',
        [[c.tenantId, to]],
      ),
    ).toMatchObject([{ id }, { id }]);
    expect(await rows('select type from platform.business_event where tenant_id = $1', [to])).toEqual([]);
  }, 60_000);

  it('its visits of the last 30 days hold a Location back until the same move has tied them to Unite; those that no move can tie do not, and are listed', async () => {
    const c = await clinic();
    const credentialRef = await secrets.put(c.tenantId, 'unite_connection', '{}');
    const conn = await t.db.withTenant(c.tenantId, async (tx) => {
      const made = await createConnection(ctxOf(tx), {
        name: 'Unite',
        environment: 'sandbox',
        credentialRef,
      });
      await bindLocation(ctxOf(tx), made.id, { locationId: c.locationId, externalClinicId: '101' });
      return made;
    });
    const { id: contactId } = await t.db.withTenant(c.tenantId, (tx) =>
      createContact(ctxOf(tx), { name: 'Synthetic visitor', locationId: c.locationId }),
    );
    const link = (id: string, appointment: string) =>
      root.query(
        `insert into platform.booking_external_link (tenant_id, booking_id, unite_connection_id, clinic_id, appointment_id, raw_start, raw_end, raw_status, fingerprint)
         values ($1, $2, $3, '101', $4, '2026-12-01 13:00', '2026-12-01 13:30', 'AAC', $4)`,
        [c.tenantId, id, conn.id, appointment],
      );
    /** three days ago */
    const visit = async (appointment: string | null, people: string[]) => {
      const id = uuidv7();
      const at = new Date(clock.now().getTime() - 3 * 86_400_000);
      await root.query(
        `insert into platform.booking (tenant_id, id, location_id, service_id, starts_at, ends_at, capacity, status)
         values ($1, $2, $3, $4, $5, $6, 2, 'booked')`,
        [c.tenantId, id, c.locationId, conn.fallback_service_id, at, new Date(at.getTime() + 1_800_000)],
      );
      for (const person of people)
        await root.query(
          `insert into platform.booking_attendee (tenant_id, booking_id, contact_id, status) values ($1, $2, $3, 'booked')`,
          [c.tenantId, id, person],
        );
      if (appointment) await link(id, appointment);
      return id;
    };
    const tied = await visit('7001', [contactId]);
    const never = {
      withoutAnybody: await visit('7002', []),
      linkedAfterTheExport: await visit(null, [contactId]),
    };
    const exportId = await takeExport(c);
    await link(never.linkedAfterTheExport, '7004');
    await startMaintenance(t.db, command(c.tenantId));
    const to = await target();
    await move(c.tenantId, exportId, to);
    const run = (withKeys = false) =>
      connectUnite(deps, {
        ...step(c, to),
        keys: withKeys ? [{ id: conn.id, app_id: 'a', app_key: 'new' }] : [],
        newKeys: false,
      });
    const answer = (outcome: string, visits: string[]) => [
      {
        id: conn.id,
        connection: 'connected',
        locations: [{ id: c.locationId, outcome, visits: visits.sort() }],
      },
    ];
    expect(await run(true)).toEqual(answer('live_bookings_exist', [tied]));
    expect(await run()).toEqual(answer('live_bookings_exist', [tied]));
    clock.advance(1000);
    await move(c.tenantId, exportId, to);
    const links = await rows('select booking_id from platform.booking_external_link where tenant_id = $1', [
      to,
    ]);
    expect(links).toEqual([{ booking_id: tied }]);
    expect(await run()).toEqual(answer('bound', Object.values(never)));
  }, 60_000);
});
