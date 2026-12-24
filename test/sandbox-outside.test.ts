// M12-19: a partner's sandbox never reaches Unite, WhatsApp or Meta. Layer 2 (the database refuses the connection rows) and
// layer 1 (src/platform/tenancy/outside.ts), each proven with the other one out of the way. Synthetic data only.
import { readdirSync, readFileSync } from 'node:fs';
import type pg from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { composeRuntime } from '../src/app/compose.ts';
import { registerLeadAdsPagePorts } from '../src/app/leadads-ports.ts';
import { channelForPort } from '../src/app/send-ports.ts';
import { createCheckDeps } from '../src/app/template-ports.ts';
import { TestClock } from '../src/platform/clock/index.ts';
import { sql, type TenantTx } from '../src/platform/db/index.ts';
import { uuidv7 } from '../src/platform/ids.ts';
import { connectRoute } from '../src/platform/inbound/index.ts';
import { createPageResolver, createTenantAdChannel } from '../src/platform/leadads/connection.ts';
import type { LeadAdsChannel } from '../src/platform/leadads/index.ts';
import { createLogger, MetricsRegistry } from '../src/platform/log/index.ts';
import { InMemorySecretStore } from '../src/platform/secrets/index.ts';
import { outsideKind } from '../src/platform/tenancy/outside.ts';
import { claim, enqueue, type WorkContext } from '../src/platform/work/index.ts';
import { createTestDb, makeSandbox, makeTenant, type TestDb } from './support/db.ts';

const clock = new TestClock('2026-12-23T08:00:00Z');
let t: TestDb;
let root: pg.Client;
let clinic: string;
let sandbox: string;
let n = 0;

beforeAll(async () => {
  t = await createTestDb();
  root = await t.raw('postgres');
  clinic = (await makeTenant(t.db, 'Outside clinic')).tenantId;
  sandbox = (await makeSandbox(t.db, 'Outside sandbox')).tenantId;
}, 60_000);
afterAll(async () => {
  await t?.dispose();
});

const secretRef = () => `sec_test_${String(++n).padStart(32, '0')}`;
const digest = () => String(++n).padStart(64, '0');
const whatsapp = (tx: Pick<TenantTx, 'db'>, route: string) =>
  sql<{ id: string }>`insert into inbound.whatsapp_connection
      (route_id, phone_number_id, display_phone, waba_id, provider, secret_ref, provider_account_id, provider_channel_id,
       webhook_token_digest)
    values (${route}, ${`pn${++n}`}, '+12025550100', ${`waba${n}`}, 'gallabox', ${secretRef()}, 'acc', ${`chan${n}`}, ${digest()})
    returning id`.execute(tx.db);
const page = (tx: Pick<TenantTx, 'db'>, route: string, pageId: string) =>
  sql`insert into inbound.meta_page_connection (route_id, page_id, page_name, secret_ref)
      values (${route}, ${pageId}, 'Synthetic page', ${secretRef()})`.execute(tx.db);
const unite = (tx: Pick<TenantTx, 'db'>) =>
  sql`insert into platform.unite_connection (name, credential_ref) values (${`Unite ${++n}`}, ${secretRef()})`.execute(
    tx.db,
  );

/** Routes and connection rows in the tenant with every trigger off, as if the second layer were not there. */
async function forceRows(tenantId: string) {
  const pageId = `1700${++n}`;
  const ids = { wa: uuidv7(), pageRoute: uuidv7(), waRoute: uuidv7() };
  await root.query('begin');
  await root.query("set local session_replication_role = 'replica'");
  await root.query(
    `insert into inbound.route (tenant_id, id, system, external_id) values ($1, $2, 'meta_leadgen', $3), ($1, $4, 'gallabox', $5)`,
    [tenantId, ids.pageRoute, pageId, ids.waRoute, `gb${n}`],
  );
  await root.query(
    `insert into inbound.meta_page_connection (tenant_id, route_id, page_id, page_name, secret_ref) values ($1, $2, $3, 'Synthetic', $4)`,
    [tenantId, ids.pageRoute, pageId, secretRef()],
  );
  await root.query(
    `insert into inbound.whatsapp_connection (tenant_id, id, route_id, phone_number_id, display_phone, waba_id, provider, secret_ref,
       provider_account_id, provider_channel_id, webhook_token_digest)
     values ($1, $2, $3, $4, '+12025550100', 'waba', 'gallabox', $5, 'acc', 'chan', $6)`,
    [tenantId, ids.wa, ids.waRoute, `pn${n}`, secretRef(), digest()],
  );
  await root.query('commit');
  return { ...ids, pageId };
}

describe('the database', () => {
  it('never lets the kind change, in either direction, for any role', async () => {
    for (const [id, to] of [
      [sandbox, 'standard'],
      [clinic, 'sandbox'],
    ] as const) {
      const change = `update platform.tenant set kind = '${to}' where id = '${id}'`;
      await expect(root.query(change)).rejects.toMatchObject({
        code: '23514',
        constraint: 'tenant_kind_frozen',
      });
      for (const run of [
        (q: string) => t.db.withTenant(id, (tx) => sql.raw(q).execute(tx.db)),
        (q: string) => t.db.withProvisioner(id, (tx) => sql.raw(q).execute(tx.db)),
      ])
        await expect(run(change)).rejects.toMatchObject({ code: '42501' });
    }
    const r = await root.query('select kind from platform.tenant where id = any($1) order by kind', [
      [clinic, sandbox],
    ]);
    expect(r.rows.map((x) => x.kind)).toEqual(['sandbox', 'standard']);
  });

  it('refuses a route and a WhatsApp, Meta and Unite connection in a sandbox, and takes each in a clinic', async () => {
    const no = { code: '23514', constraint: 'sandbox_no_outside' };
    // a route forced in first, so each connection is refused by its own trigger and not for a missing route
    const forced = await forceRows(sandbox);
    await root.query('delete from inbound.meta_page_connection where tenant_id = $1', [sandbox]);
    await root.query('delete from inbound.whatsapp_connection where tenant_id = $1', [sandbox]);
    const c = <T>(id: string, fn: (tx: TenantTx) => Promise<T>) =>
      t.db.withConnector(id, (tx) => fn(tx as TenantTx));
    await expect(c(sandbox, (tx) => connectRoute(tx, 'gallabox', 'gb-x'))).rejects.toMatchObject(no);
    await expect(c(sandbox, (tx) => whatsapp(tx, forced.waRoute))).rejects.toMatchObject(no);
    await expect(c(sandbox, (tx) => page(tx, forced.pageRoute, forced.pageId))).rejects.toMatchObject(no);
    await expect(t.db.withTenant(sandbox, unite)).rejects.toMatchObject(no);
    // the requests, as the role that writes them: the worker calls the provider before any connection row exists
    const request = (tx: TenantTx) =>
      sql`insert into inbound.connection_request (kind, idempotency_key, secret_ref, provider_account_id, provider_channel_id, created_at,
            updated_at)
          values ('connect', ${uuidv7()}, ${secretRef()}, 'acc', 'chan', now(), now())`.execute(tx.db);
    const pageRequest = (tx: TenantTx) =>
      sql`insert into inbound.meta_page_request (kind, idempotency_key, secret_ref, page_id, page_name, created_at, updated_at)
          values ('connect', ${uuidv7()}, ${secretRef()}, '18009', 'Synthetic', now(), now())`.execute(tx.db);
    for (const write of [request, pageRequest]) {
      await expect(t.db.withTenant(sandbox, write)).rejects.toMatchObject(no);
      await t.db.withTenant(clinic, write);
    }

    await c(clinic, async (tx) => whatsapp(tx, await connectRoute(tx, 'gallabox', 'gb-y')));
    await c(clinic, async (tx) => page(tx, await connectRoute(tx, 'meta_leadgen', '18001'), '18001'));
    await t.db.withTenant(clinic, unite);
  });
});

describe('the code, with connection rows forced in as if the database had not refused them', () => {
  const logger = createLogger({ clock, destination: { write: () => true } as never });
  /** a work context whose tenant transactions are real; only what a handler asks before its first call */
  const ctx = (tenantId: string, inTenant?: WorkContext['inTenant']) =>
    ({
      item: {
        id: uuidv7(),
        tenantId,
        kind: 'x',
        attempt: 1,
        orderingKey: null,
        dropAfter: null,
        notBefore: clock.now(),
      },
      clock,
      signal: new AbortController().signal,
      inTenant: inTenant ?? ((fn) => t.db.withTenant(tenantId, fn)),
    }) as unknown as WorkContext;
  /** a tenant transaction in which every later read fails, as when the database has a problem */
  const failing =
    (tenantId: string): WorkContext['inTenant'] =>
    (fn) =>
      t.db.withTenant(tenantId, async (tx) => {
        await sql`select 1 / 0`.execute(tx.db).catch(() => undefined);
        return fn(tx);
      });

  it('opens no WhatsApp or Meta channel in a sandbox, and does in a clinic', async () => {
    const [s, c] = [await forceRows(sandbox), await forceRows(clinic)];
    const secrets = new InMemorySecretStore();
    const whatsappFor = channelForPort(clock, secrets);
    const opened: string[] = [];
    const openChannel = (ref: string) => {
      opened.push(ref);
      return {} as LeadAdsChannel;
    };
    const resolve = createPageResolver({ db: t.db, openChannel });
    const adChannel = createTenantAdChannel({ db: t.db, openChannel });
    const lead = (id: string, r: typeof s) =>
      resolve({ tenantId: id, routeId: r.pageRoute, pageExternalId: r.pageId });
    const { rotate } = createCheckDeps({
      db: t.db,
      clock,
      registry: composeRuntime(t.db, clock).registry,
      logger,
      metrics: new MetricsRegistry(),
      secrets,
      publicBaseUrl: 'https://crm.example.invalid',
      send: () => undefined as never,
    });
    const no = { code: 'sandbox_tenant' };
    await expect(t.db.withTenant(sandbox, (tx) => whatsappFor(s.wa, tx))).rejects.toMatchObject(no);
    await expect(lead(sandbox, s)).rejects.toMatchObject(no);
    await expect(rotate({ tenantId: sandbox, connectionId: s.wa })).rejects.toMatchObject(no);
    expect(await adChannel(sandbox)).toBeNull();
    expect(opened).toEqual([]);

    await expect(t.db.withTenant(clinic, (tx) => whatsappFor(c.wa, tx))).resolves.toBeDefined();
    await lead(clinic, c);
    expect(await adChannel(clinic)).not.toBeNull();
    expect(opened).toHaveLength(2);
  });

  it('drops every work kind that calls Unite or a provider, both connection requests too, before its handler', async () => {
    const { registry } = composeRuntime(t.db, clock);
    registerLeadAdsPagePorts(registry, { db: t.db, clock, logger, meta: undefined, secrets: undefined });
    const names = [
      'unite.poll',
      'unite.write',
      'unite.watch',
      'messaging.connection_request',
      'messaging.consent_mirror',
      'messaging.template_sync',
      'messaging.connection_health_check',
      'messaging.connection_reconcile',
      'messaging.connection_rotate',
      'leadads.page_request',
    ];
    for (const name of names)
      expect(await registry.get(name).handler(ctx(sandbox)), name).toEqual({
        status: 'dropped',
        reason: 'sandbox_tenant',
      });
  });

  it('drops a queued send, with its text gone and no staff task, and a failed read leaves it queued', async () => {
    const { registry } = composeRuntime(t.db, clock);
    const send = registry.get('messaging.send');
    const { wa } = await forceRows(sandbox);
    const attempt = uuidv7();
    await t.db.withTenant(sandbox, async (tx) => {
      await sql`insert into inbound.message_attempt (id, connection_id, recipient_hash, category, status, created_at, updated_at)
                values (${attempt}, ${wa}, ${'0'.repeat(32)}, 'transactional', 'queued', now(), now())`.execute(
        tx.db,
      );
      await sql`insert into inbound.message_outbox (attempt_id, payload, expires_at) values (${attempt}, '{}', now())`.execute(
        tx.db,
      );
      await enqueue(tx, registry, clock, {
        kind: send.name,
        correlationId: uuidv7(),
        refType: 'message_attempt',
        refId: attempt,
        dropAfter: new Date(clock.now().getTime() + 3_600_000),
        runsWhenSuspended: true,
      });
    });
    // the job as a worker holds it: the send path asks for its row, and an item without one counts as held (M12-28)
    const [claimed] = await claim(t.db, {
      pool: send.pool,
      workerId: 'sandbox-outside',
      batch: 1,
      perTenantPerRound: 1,
      inflightCapPerTenant: 1,
      leaseMsByKind: new Map([[send.name, send.leaseMs]]),
      defaultLeaseMs: 60_000,
      now: clock.now(),
    });
    expect(claimed).toMatchObject({ tenantId: sandbox, kind: send.name });
    const left = () =>
      t.db.withTenant(
        sandbox,
        async (tx) =>
          (
            await sql`select (select status || '/' || coalesce(error_code, '') from inbound.message_attempt where id = ${attempt}) as attempt,
                           (select count(*)::int from inbound.message_outbox) as texts,
                           (select count(*)::int from task.task) as tasks`.execute(tx.db)
          ).rows[0],
      );
    const item = (inTenant?: WorkContext['inTenant']) => ({
      ...ctx(sandbox, inTenant),
      item: claimed as NonNullable<typeof claimed>,
      stillClaimedIn: async () => true,
      claimSeenIn: async () => true,
      details: async () => ({
        refType: 'message_attempt',
        refId: attempt,
        membershipId: null,
        correlationId: uuidv7(),
      }),
    });
    await expect(send.handler(item(failing(sandbox)))).rejects.toThrow();
    expect(await left()).toEqual({ attempt: 'queued/', texts: 1, tasks: 0 });
    expect(await send.handler(item())).toEqual({ status: 'dropped', reason: 'sandbox_tenant' });
    expect(await left()).toEqual({ attempt: 'failed/sandbox_tenant', texts: 0, tasks: 0 });
  });

  it('a kind that cannot be read stops the item with the database’s own error, never as a drop', async () => {
    let ran = 0;
    const base = composeRuntime(t.db, clock).registry.get('unite.poll');
    const kind = outsideKind({
      ...base,
      handler: async () => {
        ran++;
        return { status: 'done' };
      },
    });
    // thrown: the worker retries the item (and at last dead-letters it with an alert), so nothing is lost silently
    await expect(kind.handler(ctx(clinic, failing(clinic)))).rejects.toMatchObject({ code: '25P02' });
    await expect(kind.handler(ctx(uuidv7()))).rejects.toMatchObject({ code: 'tenant_kind_unknown' });
    expect(ran).toBe(0);
    expect(await kind.handler(ctx(clinic))).toEqual({ status: 'done' });
    expect(ran).toBe(1);
  });

  // A new caller of a vendor client must be added here with its check, so none is forgotten (PADR-044)
  it('every file that builds a client of Unite, Gallabox or Meta is known, and asks first', () => {
    const builds =
      /\b(createUniteHttpApi|gallaboxChannelFromSecret|createGallaboxChannel|graphLeadAdsFromSecret|createGraphLeadAds)\(/;
    const files = readdirSync('src', { recursive: true, encoding: 'utf8' })
      .filter((f) => f.endsWith('.ts'))
      .filter((f) => builds.test(readFileSync(`src/${f}`, 'utf8').replace(/^\s*\/\/.*$/gm, '')))
      .sort();
    expect(files).toEqual([
      'app/leadads-ports.ts', // used by the Page resolver, the ad names and the Page request kind (all tested above)
      'app/offboarding.ts', // only disconnects; a sandbox has nothing to disconnect
      // M12-02e, operator only: each step refuses a sandbox on either side first (move-connections.test.ts)
      'app/restore-connections.ts',
      'app/send-ports.ts',
      'app/template-ports.ts',
      'modules/integration/unite-kinds.ts',
      'platform/leadads/graph.ts', // the clients themselves
      'platform/messaging/gallabox.ts',
      'platform/unite/http.ts',
    ]);
  });
});
