// M15-S5 (owner, 2026-12-30): the Gallabox connect check tells its failures apart, and zero templates is not a failure.
// The real Gallabox client over the local fake (test/support/gallabox-fake.ts), and the real connect on PostgreSQL 18.
// Synthetic keys and ids only; nothing is called outside 127.0.0.1.
//   * wrong keys (401/403) -> keys_refused; an account or channel Gallabox does not know (404), or keys that see only
//     another channel's templates -> not_found; Gallabox not reachable (5xx, dropped connection) -> provider_failed;
//     in every failure nothing is kept (no secret, no webhook).
//   * keys whose templates (top-level or in the nested channel record) name another channel cannot claim it; keys that
//     see no template naming the channel are saved WITHOUT the channel claim (waiting for a template). The proof is a
//     template naming the channel read with the connection's OWN keys, by the health check (or the template sync); a
//     message never counts as proof, so a forged message claims nothing and changes nothing on the card. Once another
//     business holds the channel, a waiting connection's messages for it are dropped, and its card looks the same.
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { createInboundIdentity } from '../src/app/inbound-identity.ts';
import { createSendDeps } from '../src/app/send-ports.ts';
import { TestClock } from '../src/platform/clock/index.ts';
import type { TenantTx } from '../src/platform/db/index.ts';
import { feedSequencerKind } from '../src/platform/feed/index.ts';
import { GALLABOX_WEBHOOK_PATH } from '../src/platform/http/routes/gallabox-webhook.ts';
import { uuidv7 } from '../src/platform/ids.ts';
import { registerTemplate } from '../src/platform/inbound/index.ts';
import { createLogger, MetricsRegistry } from '../src/platform/log/index.ts';
import {
  type ConnectDeps,
  ConnectionError,
  type ConnectionErrorCode,
  claimProvenChannel,
  connectGallabox,
  createGallaboxChannel,
  healthKind,
  listSettingsConnections,
  type MessagingCheckDeps,
  MessagingError,
  parkedEvent,
  parseGallaboxInbound,
  registerMessagingKinds,
  removeConnection,
  scheduleHealthCheck,
  scheduleTemplateSync,
  setConnectionPaused,
  templateSyncKind,
} from '../src/platform/messaging/index.ts';
import { createSendPath, type SendDeps, sendKind } from '../src/platform/messaging/send.ts';
import { buildRuntime } from '../src/platform/runtime/index.ts';
import { WorkerPool, WorkRegistry } from '../src/platform/work/index.ts';
import { type ApiHarness, startApi } from './support/api.ts';
import { createTestDb, makeTenant, type TestDb } from './support/db.ts';
import { FAKE_ACCOUNT, FAKE_CHANNEL, FAKE_KEY, FAKE_SECRET, GallaboxFake } from './support/gallabox-fake.ts';
import { WatchedSecrets } from './support/secrets.ts';

const clock = new TestClock('2026-12-30T08:00:00Z');
const runtime = buildRuntime(new TestClock());
const registry = runtime.registry;
registerMessagingKinds(registry, { clock, alert: { silent: () => undefined, recovered: () => undefined } });

const PARK_KEY = 'test-park-key-not-real-0001';
let t: TestDb;
let api: ApiHarness;
let A: Awaited<ReturnType<typeof makeTenant>>;
let B: Awaited<ReturnType<typeof makeTenant>>;
let fake: GallaboxFake;
beforeAll(async () => {
  t = await createTestDb();
  api = await startApi(t.db, undefined, {
    webhooks: { appSecret: PARK_KEY },
    gallabox: { parkKey: PARK_KEY },
    registry: buildRuntime(new TestClock()).registry,
  });
  A = await makeTenant(t.db, 'Business Alpha', 'AE');
  B = await makeTenant(t.db, 'Business Beta', 'AE');
});
afterAll(async () => {
  await api?.stop();
  await t?.dispose();
});

/** the channel ids this business holds a claim of (its own rows only, RLS) */
const claims = (tenantId: string) =>
  t.db.withTenant(tenantId, async (tx) =>
    (
      await tx.db
        .selectFrom('inbound.route')
        .select('external_id')
        .where('system', '=', 'gallabox_channel')
        .where('status', '=', 'active')
        .orderBy('external_id')
        .execute()
    ).map((r) => r.external_id),
  );
/** inbox processing items queued for this business */
const queued = (tenantId: string) =>
  t.db.withTenant(tenantId, async (tx) =>
    Number(
      (
        await tx.db
          .selectFrom('platform.work_item')
          .select((e) => e.fn.countAll().as('n'))
          .where('ref_type', '=', 'inbox_entry')
          .executeTakeFirstOrThrow()
      ).n,
    ),
  );
/** inbox entries stored for this business */
const stored = (tenantId: string) =>
  t.db.withTenant(tenantId, async (tx) =>
    Number(
      (
        await tx.db
          .selectFrom('inbound.inbox')
          .select((e) => e.fn.countAll().as('n'))
          .executeTakeFirstOrThrow()
      ).n,
    ),
  );
/** what the settings card of this connection says about waiting, and its status */
const card = async (tenantId: string, id: string) => {
  const c = (await t.db.withTenant(tenantId, listSettingsConnections)).find((x) => x.id === id);
  return { status: c?.status, waitingForTemplate: c?.waitingForTemplate };
};
/** the path token of the webhook registered last at the fake */
const lastToken = (): string => {
  const url = [...fake.webhooks.values()].at(-1)?.requestUrl ?? '';
  return url.slice(url.lastIndexOf('/') + 1);
};
const message = (channelId: string, id: string) => ({
  id,
  accountId: FAKE_ACCOUNT,
  channelId,
  channelType: 'whatsapp',
  whatsapp: {
    id: `wamid.${id}`,
    from: '971500000077',
    time: '2026-12-30T08:00:00.000Z',
    type: 'text',
    text: { body: 'Synthetic hello' },
  },
});
const post = (token: string, body: unknown) =>
  fetch(`${api.base}${GALLABOX_WEBHOOK_PATH.replace(':token', token)}`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(body),
  });
beforeEach(async () => {
  fake = new GallaboxFake();
  await fake.start();
});
afterEach(async () => fake.stop());

function deps(secrets: WatchedSecrets): ConnectDeps {
  const channel = (c: { apiKey: string; apiSecret: string; accountId: string; channelId: string }) =>
    createGallaboxChannel({
      accountId: c.accountId,
      channelId: c.channelId,
      credentials: async () => ({ apiKey: c.apiKey, apiSecret: c.apiSecret }),
      clock,
      baseUrl: fake.baseUrl,
      timeoutMs: 2000,
    });
  return {
    db: t.db,
    secrets,
    clock,
    registry,
    callbackBase: 'https://crm.example.test',
    channelFromCredentials: channel,
    openChannel: (_ref, target) => channel({ apiKey: FAKE_KEY, apiSecret: FAKE_SECRET, ...target }),
  };
}
const request = (over: Partial<{ apiSecret: string; channelId: string }> = {}) => ({
  accountId: FAKE_ACCOUNT,
  channelId: over.channelId ?? FAKE_CHANNEL,
  apiKey: FAKE_KEY,
  apiSecret: over.apiSecret ?? FAKE_SECRET,
  displayPhone: '+971 4 000 0000',
});
/** The real health check and template sync over the fake, with the connection's own ids, and the real claim port (pool b). */
const checks = new WorkRegistry();
/** what the checks paused and alerted */
const checkPauses: string[] = [];
const checkAlerts: unknown[] = [];
const checkDeps = () =>
  ({
    registry: checks,
    clock,
    metrics: new MetricsRegistry(),
    logger: createLogger({ clock, destination: { write: () => true } as never }),
    channelFor: async (connectionId: string, tx: TenantTx) => {
      const c = await tx.db
        .selectFrom('inbound.whatsapp_connection')
        .select(['provider_account_id', 'provider_channel_id'])
        .where('id', '=', connectionId)
        .executeTakeFirstOrThrow();
      return createGallaboxChannel({
        accountId: c.provider_account_id ?? '',
        channelId: c.provider_channel_id ?? '',
        credentials: async () => ({ apiKey: FAKE_KEY, apiSecret: FAKE_SECRET }),
        clock,
        baseUrl: fake.baseUrl,
        timeoutMs: 2000,
      });
    },
    tasks: { deadlineTasks: async () => undefined },
    affectedBookings: async () => [],
    ownCallbackUrls: async () => [],
    pauseConnection: async (a: { connectionId: string }) => {
      checkPauses.push(a.connectionId);
    },
    claimChannel: ({ tenantId, connectionId }: { tenantId: string; connectionId: string }) =>
      claimProvenChannel({ db: t.db }, tenantId, connectionId),
    alert: (a: unknown) => {
      checkAlerts.push(a);
    },
  }) as unknown as MessagingCheckDeps;
checks.register(healthKind(checkDeps()));
checks.register(templateSyncKind(checkDeps()));
/** one health check (or template sync) of the connection, now */
async function healthCheck(
  tenantId: string,
  connectionId: string,
  which: 'health' | 'sync' = 'health',
): Promise<void> {
  const schedule = which === 'health' ? scheduleHealthCheck : scheduleTemplateSync;
  await t.db.withTenant(tenantId, (tx) => schedule(tx, checks, clock, connectionId, uuidv7(), clock.now()));
  const pool = new WorkerPool(t.db, checks, clock, { pool: 'b', workerId: 'w-check', concurrency: 1 });
  for (let i = 0; i < 4; i++) if ((await pool.runOnce()).length === 0) break;
  // the check re-arms itself: the next one never runs in a later step of the test
  await (await t.raw('postgres')).query(
    `update platform.work_item set state = 'dropped' where ref_id = '${connectionId}' and state in ('ready', 'claimed')`,
  );
}

const codeOf = async (p: Promise<unknown>): Promise<ConnectionErrorCode | 'no error'> =>
  p.then(
    () => 'no error' as const,
    (e: unknown) => {
      if (e instanceof ConnectionError) return e.code;
      throw e;
    },
  );

describe('the Gallabox connect check (M15-S5)', () => {
  it('tells wrong keys, an unknown account or channel, and an unreachable Gallabox apart, and keeps nothing', async () => {
    const secrets = new WatchedSecrets();
    const d = deps(secrets);
    // wrong keys: 401
    expect(
      await codeOf(connectGallabox(d, A.tenantId, request({ apiSecret: 'wrong-secret-synthetic' }))),
    ).toBe('keys_refused');
    // the account path is not the keys' account: 404
    fake.accountId = 'acct-someone-else';
    expect(await codeOf(connectGallabox(d, A.tenantId, request()))).toBe('not_found');
    fake.accountId = FAKE_ACCOUNT;
    // the keys work, but every template names another channel: this channel is not the keys' channel
    expect(await codeOf(connectGallabox(d, A.tenantId, request({ channelId: 'chan-not-this-one' })))).toBe(
      'not_found',
    );
    // Gallabox not reachable: a server error, then a dropped connection
    fake.failAllWith = 503;
    expect(await codeOf(connectGallabox(d, A.tenantId, request()))).toBe('provider_failed');
    fake.failAllWith = 'drop';
    expect(await codeOf(connectGallabox(d, A.tenantId, request()))).toBe('provider_failed');
    fake.failAllWith = undefined;
    expect(secrets.live.size).toBe(0);
    expect(fake.webhooks.size).toBe(0);
  });

  it('cannot claim a foreign channel with keys that see another channel; a malformed entry is skipped', async () => {
    const secrets = new WatchedSecrets();
    const d = deps(secrets);
    // H1: a template with no top-level channelId still names its channel in the nested channel record: another channel
    fake.clearTemplates();
    const own = fake.channelId;
    fake.channelId = undefined as unknown as string; // written without the top-level channelId
    fake.addTemplate('nested_only', 'en', 'UTILITY', 'approved');
    fake.channelId = own; // the nested record names FAKE_CHANNEL
    expect(await codeOf(connectGallabox(d, A.tenantId, request({ channelId: 'chan-foreign-1' })))).toBe(
      'not_found',
    );
    fake.addTemplate('', 'en', 'UTILITY', 'approved'); // malformed (no name): skipped, never a crash
    expect(
      (await d.channelFromCredentials({ ...request(), channelId: FAKE_CHANNEL }).listTemplates()).map(
        (x) => x.name,
      ),
    ).toEqual(['nested_only']);
    expect(await claims(A.tenantId)).toEqual([]);
  });

  it('a forged message never claims a channel; the real owner connects later; then the forger gets nothing of it', async () => {
    const secrets = new WatchedSecrets();
    const d = deps(secrets);
    // A connects to B's channel id with keys that see no template: saved, waiting, no claim
    fake.clearTemplates();
    const onB = await connectGallabox(d, A.tenantId, request());
    const tokenA = lastToken();
    expect(await claims(A.tenantId)).toEqual([]);
    const before = await card(A.tenantId, onB.id);
    expect(before).toEqual({ status: 'active', waitingForTemplate: true });

    // a message A forges through its own token, naming the channel: kept and processed in A, but it proves nothing
    expect((await post(tokenA, message(FAKE_CHANNEL, 'gb-forged-1'))).status).toBe(200);
    expect(await claims(A.tenantId)).toEqual([]);
    expect(await card(A.tenantId, onB.id)).toEqual(before);
    expect(await stored(A.tenantId)).toBe(1);
    expect(await queued(A.tenantId)).toBe(1);

    // B, the real owner, connects later with a template naming the channel: it succeeds and holds the claim
    fake.addTemplate('hello_world', 'en', 'UTILITY', 'approved');
    await connectGallabox(d, B.tenantId, request());
    expect(await claims(B.tenantId)).toEqual([FAKE_CHANNEL]);

    // A's messages for B's channel are now parked (wrong_channel), never stored in A
    expect((await post(tokenA, message(FAKE_CHANNEL, 'gb-forged-2'))).status).toBe(200);
    expect(await stored(A.tenantId)).toBe(1);
    expect(await queued(A.tenantId)).toBe(1);
    // ... and parked as `wrong_channel`, under the keyed hash of its message id only (review L-4)
    const hash = parkedEvent(
      parseGallaboxInbound(message(FAKE_CHANNEL, 'gb-forged-2')),
      'wrong_channel',
      PARK_KEY,
    ).messageIdHash;
    expect(hash).toBeTruthy();
    const parked = await (await t.raw('postgres')).query(
      "select count(*)::int as n from inbound.parked_notification where system = 'gallabox' and vendor_event_id = $1",
      [hash],
    );
    expect(parked.rows[0].n).toBe(1);

    // A's own health check now sees the template too (same account): the claim is refused quietly, and A's card is
    // the same as before it was tried
    await healthCheck(A.tenantId, onB.id);
    expect(await claims(A.tenantId)).toEqual([]);
    expect(await claims(B.tenantId)).toEqual([FAKE_CHANNEL]);
    expect(await card(A.tenantId, onB.id)).toEqual(before);
  });

  it('the health check claims a waiting channel once a template naming it is seen with its own keys', async () => {
    const secrets = new WatchedSecrets();
    const d = deps(secrets);
    fake.clearTemplates();
    const waiting = await connectGallabox(d, A.tenantId, request({ channelId: 'chan-wait-1' }));
    expect(await card(A.tenantId, waiting.id)).toEqual({ status: 'active', waitingForTemplate: true });
    // still no template: the check claims nothing
    await healthCheck(A.tenantId, waiting.id);
    expect(await claims(A.tenantId)).not.toContain('chan-wait-1');
    // the business adds an approved template in Gallabox; it names the channel
    fake.channelId = 'chan-wait-1';
    fake.addTemplate('welcome', 'en', 'UTILITY', 'approved');
    await healthCheck(A.tenantId, waiting.id);
    expect(await claims(A.tenantId)).toContain('chan-wait-1');
    expect(await card(A.tenantId, waiting.id)).toEqual({ status: 'active', waitingForTemplate: false });
  });

  it('the template sync claims a waiting channel once a template naming it is seen with its own keys', async () => {
    const d = deps(new WatchedSecrets());
    fake.clearTemplates();
    fake.channelId = 'chan-sync-1';
    const waiting = await connectGallabox(d, A.tenantId, request({ channelId: 'chan-sync-1' }));
    await healthCheck(A.tenantId, waiting.id, 'sync');
    expect(await claims(A.tenantId)).not.toContain('chan-sync-1');
    fake.addTemplate('welcome', 'en', 'UTILITY', 'approved');
    await healthCheck(A.tenantId, waiting.id, 'sync');
    expect(await claims(A.tenantId)).toContain('chan-sync-1');
    expect(await card(A.tenantId, waiting.id)).toEqual({ status: 'active', waitingForTemplate: false });
  });

  it('a waiting connection cannot send once another business holds its channel', async () => {
    const d = deps(new WatchedSecrets());
    fake.clearTemplates();
    fake.channelId = 'chan-send-1';
    const onB = await connectGallabox(d, A.tenantId, request({ channelId: 'chan-send-1' }));
    fake.addTemplate('hello_world', 'en', 'UTILITY', 'approved');
    await connectGallabox(d, B.tenantId, request({ channelId: 'chan-send-1' }));
    expect(await claims(B.tenantId)).toContain('chan-send-1');
    expect(await card(A.tenantId, onB.id)).toEqual({ status: 'active', waitingForTemplate: true });

    // the real send path and its real router port; the provider call is a recorder
    const sends = new WorkRegistry();
    sends.register(feedSequencerKind(clock, () => sends));
    const called: string[] = [];
    const sendDeps: SendDeps = {
      ...createSendDeps({
        db: t.db,
        clock,
        registry: sends,
        logger: createLogger({ clock, destination: { write: () => true } as never }),
        metrics: new MetricsRegistry(),
      }),
      channelFor: () =>
        ({
          capabilities: {},
          send: async () => {
            called.push('send');
            return { providerMessageId: 'pm-synthetic-1', acceptedAt: clock.now() };
          },
        }) as never,
      consent: { canSend: async () => true },
      locations: { connectionForLocation: async () => onB.id },
      earliestSendTime: async (_p, now) => now,
      staffTask: async () => undefined,
      alert: () => undefined,
    };
    sends.register(sendKind(sendDeps));
    const path = createSendPath(sendDeps);
    const r = await t.db.withTenant(A.tenantId, async (tx) => {
      await registerTemplate(
        tx,
        {
          connection_id: onB.id,
          meta_status: 'APPROVED',
          template_name: 'hello_world',
          language: 'en',
          meta_category: 'UTILITY',
          platform_category: 'transactional',
        },
        clock,
      );
      return path.requestSend(tx, {
        category: 'transactional',
        locationId: A.locationIds[0] as string,
        senderKey: '971500000088',
        to: { kind: 'phone', digits: '971500000088' },
        content: { kind: 'template', templateName: 'hello_world', language: 'en', bodyValues: {} },
      } as never);
    });
    if (!r.ok) throw new Error(`send refused at request: ${r.code}`);
    const pool = new WorkerPool(t.db, sends, clock, { pool: 'a', workerId: 'w-send', concurrency: 1 });
    for (let i = 0; i < 4; i++) if ((await pool.runOnce()).length === 0) break;
    expect(called).toEqual([]);
    const attempt = await t.db.withTenant(A.tenantId, (tx) =>
      tx.db
        .selectFrom('inbound.message_attempt')
        .select(['status', 'error_code'])
        .where('id', '=', r.attemptId)
        .executeTakeFirstOrThrow(),
    );
    expect(attempt).toEqual({ status: 'failed', error_code: 'no_connection' });
  });

  it('connecting the same channel again replaces the waiting connection; a claimed one still refuses', async () => {
    const secrets = new WatchedSecrets();
    const d = deps(secrets);
    fake.clearTemplates();
    fake.channelId = 'chan-re-1';
    const first = await connectGallabox(d, A.tenantId, request({ channelId: 'chan-re-1' }));
    expect(await card(A.tenantId, first.id)).toEqual({ status: 'active', waitingForTemplate: true });
    // again, now with a template naming the channel: the waiting one is removed, its webhook and secret are gone
    fake.addTemplate('welcome', 'en', 'UTILITY', 'approved');
    const second = await connectGallabox(d, A.tenantId, request({ channelId: 'chan-re-1' }));
    expect(second.id).not.toBe(first.id);
    expect(await claims(A.tenantId)).toContain('chan-re-1');
    expect((await t.db.withTenant(A.tenantId, listSettingsConnections)).map((c) => c.id)).toContain(
      second.id,
    );
    expect((await t.db.withTenant(A.tenantId, listSettingsConnections)).map((c) => c.id)).not.toContain(
      first.id,
    );
    expect(fake.webhooks.size).toBe(1);
    expect(secrets.live.size).toBe(1);
    // a third connect while the claimed connection is live: refused, as before
    expect(await codeOf(connectGallabox(d, A.tenantId, request({ channelId: 'chan-re-1' })))).toBe(
      'channel_unavailable',
    );
  });

  it('H-1: a waiting connection whose templates name no channel is never paused or alerted, however many checks run', async () => {
    const d = deps(new WatchedSecrets());
    fake.clearTemplates();
    fake.channelId = undefined as unknown as string; // the listed templates, and their nested record, name no channel
    fake.addTemplate('welcome', 'en', 'UTILITY', 'approved');
    fake.addTemplate('reminder', 'en', 'UTILITY', 'approved');
    const waiting = await connectGallabox(d, A.tenantId, request({ channelId: 'chan-unnamed-1' }));
    checkPauses.length = 0;
    checkAlerts.length = 0;
    // the sync stores the templates with their provider ids: that is no proof
    await healthCheck(A.tenantId, waiting.id, 'sync');
    for (let i = 0; i < 5; i++) await healthCheck(A.tenantId, waiting.id);
    expect(checkPauses).toEqual([]);
    expect(checkAlerts).toEqual([]);
    expect(await claims(A.tenantId)).not.toContain('chan-unnamed-1');
    expect(await card(A.tenantId, waiting.id)).toEqual({ status: 'active', waitingForTemplate: true });
  });

  it("M-2: a removal that lands between a claim's first read and its claim is seen: no orphan claim", async () => {
    const d = deps(new WatchedSecrets());
    fake.clearTemplates();
    fake.channelId = 'chan-race-1';
    const waiting = await connectGallabox(d, A.tenantId, request({ channelId: 'chan-race-1' }));
    // hold the tenant-and-channel lock from a second session, so the claim stops right after its first read
    const holder = await t.raw('postgres');
    const key = `gallabox_channel:${A.tenantId}:chan-race-1`;
    await holder.query('select pg_advisory_lock(hashtextextended($1, 0))', [key]);
    const claim = claimProvenChannel({ db: t.db }, A.tenantId, waiting.id);
    for (let i = 0; i < 200; i++) {
      const w = await holder.query(
        "select count(*)::int as n from pg_locks where locktype = 'advisory' and not granted",
      );
      if (w.rows[0].n > 0) break;
      await new Promise((r) => setTimeout(r, 10));
    }
    // the removal lands now (as markRemoved writes it), while the claim waits
    await holder.query("update inbound.whatsapp_connection set status = 'removed' where id = $1", [
      waiting.id,
    ]);
    await holder.query('select pg_advisory_unlock(hashtextextended($1, 0))', [key]);
    expect(await claim).toBe('gone');
    expect(await claims(A.tenantId)).not.toContain('chan-race-1');
  });

  it("L-2: a replaced waiting connection's unprocessed message is processed on the new connection", async () => {
    const d = deps(new WatchedSecrets());
    fake.clearTemplates();
    fake.channelId = 'chan-move-1';
    const first = await connectGallabox(d, A.tenantId, request({ channelId: 'chan-move-1' }));
    const tokenFirst = lastToken();
    // paused, so what arrives is stored and not processed
    await setConnectionPaused(d, A.tenantId, first.id, true);
    expect((await post(tokenFirst, message('chan-move-1', 'gb-move-1'))).status).toBe(200);
    // the business connects the number again, now with a template naming it: the waiting one is replaced
    fake.addTemplate('welcome', 'en', 'UTILITY', 'approved');
    const second = await connectGallabox(d, A.tenantId, request({ channelId: 'chan-move-1' }));
    // the inbox entry is processed by the runtime's inbound identity port
    runtime.inbound.port = createInboundIdentity({ clock });
    const pool = new WorkerPool(t.db, registry, clock, { pool: 'b', workerId: 'w-inbox', concurrency: 1 });
    for (let i = 0; i < 6; i++) if ((await pool.runOnce()).length === 0) break;
    const conv = await t.db.withTenant(A.tenantId, (tx) =>
      tx.db
        .selectFrom('inbound.whatsapp_conversation')
        .select('connection_id')
        .where('connection_id', 'in', [first.id, second.id])
        .execute(),
    );
    expect(conv.map((c) => c.connection_id)).toEqual([second.id]);
  });

  it('L-1: a reconnect whose webhook registration fails leaves the waiting connection live and waiting', async () => {
    const d = deps(new WatchedSecrets());
    fake.clearTemplates();
    fake.channelId = 'chan-fail-1';
    const first = await connectGallabox(d, A.tenantId, request({ channelId: 'chan-fail-1' }));
    fake.addTemplate('welcome', 'en', 'UTILITY', 'approved');
    const failing: ConnectDeps = {
      ...d,
      channelFromCredentials: (c) => ({
        ...d.channelFromCredentials(c),
        registerWebhook: async () => {
          throw new MessagingError('unavailable');
        },
      }),
    };
    expect(await codeOf(connectGallabox(failing, A.tenantId, request({ channelId: 'chan-fail-1' })))).toBe(
      'provider_failed',
    );
    expect(await card(A.tenantId, first.id)).toEqual({ status: 'active', waitingForTemplate: true });
    expect(await claims(A.tenantId)).not.toContain('chan-fail-1');
  });

  it('removing one connection never strips the channel claim a live sibling uses', async () => {
    const d = deps(new WatchedSecrets());
    fake.clearTemplates();
    fake.channelId = 'chan-sib-1';
    fake.addTemplate('welcome', 'en', 'UTILITY', 'approved');
    const holderConn = await connectGallabox(d, A.tenantId, request({ channelId: 'chan-sib-1' }));
    expect(await claims(A.tenantId)).toContain('chan-sib-1');
    // a sibling on the same channel (as for a moment during a replace), made on another channel and moved over
    fake.clearTemplates();
    fake.channelId = 'chan-sib-2';
    const sibling = await connectGallabox(d, A.tenantId, request({ channelId: 'chan-sib-2' }));
    await (await t.raw('postgres')).query(
      "update inbound.whatsapp_connection set provider_channel_id = 'chan-sib-1' where id = $1",
      [sibling.id],
    );
    await removeConnection(d, A.tenantId, sibling.id);
    expect(await claims(A.tenantId)).toContain('chan-sib-1');
    expect(await card(A.tenantId, holderConn.id)).toEqual({ status: 'active', waitingForTemplate: false });
  });
});
