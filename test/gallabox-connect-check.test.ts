// M15-S5 (owner, 2026-12-30): the Gallabox connect check tells its failures apart, and zero templates is not a failure.
// The real Gallabox client over the local fake (test/support/gallabox-fake.ts), and the real connect on PostgreSQL 18.
// Synthetic keys and ids only; nothing is called outside 127.0.0.1.
//   * wrong keys (401/403) -> keys_refused; an account or channel Gallabox does not know (404), or keys that see only
//     another channel's templates -> not_found; Gallabox not reachable (5xx, dropped connection) -> provider_failed;
//     in every failure nothing is kept (no secret, no webhook).
//   * keys whose templates (top-level or in the nested channel record) name another channel cannot claim it; keys on an
//     account with no template are saved WITHOUT the channel claim, and claim it only when the first matching message
//     arrives through that connection's own token (owner's choice 2026-12-30: "connect, confirm on first message"); a
//     claim another business holds is never taken and never told; a malformed entry is skipped, never a crash.
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { TestClock } from '../src/platform/clock/index.ts';
import { GALLABOX_WEBHOOK_PATH } from '../src/platform/http/routes/gallabox-webhook.ts';
import {
  type ConnectDeps,
  ConnectionError,
  type ConnectionErrorCode,
  connectGallabox,
  createGallaboxChannel,
  registerMessagingKinds,
} from '../src/platform/messaging/index.ts';
import { buildRuntime } from '../src/platform/runtime/index.ts';
import { type ApiHarness, startApi } from './support/api.ts';
import { createTestDb, makeTenant, type TestDb } from './support/db.ts';
import { FAKE_ACCOUNT, FAKE_CHANNEL, FAKE_KEY, FAKE_SECRET, GallaboxFake } from './support/gallabox-fake.ts';
import { WatchedSecrets } from './support/secrets.ts';

const clock = new TestClock('2026-12-30T08:00:00Z');
const registry = buildRuntime(new TestClock()).registry;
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

  it('cannot claim a foreign channel with keys that see another channel or no template; claims only on a matching first message', async () => {
    const secrets = new WatchedSecrets();
    const d = deps(secrets);
    // business B connects its channel the normal way (its account lists a template of that channel): B holds the claim
    await connectGallabox(d, B.tenantId, request());
    expect(await claims(B.tenantId)).toEqual([FAKE_CHANNEL]);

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

    // no template at all: A's connect to B's channel is saved, waiting; B's claim is untouched and nothing tells A of it
    fake.clearTemplates();
    const onB = await connectGallabox(d, A.tenantId, request());
    const tokenOnB = lastToken();
    expect(onB.status).toBe('active');
    expect(await claims(A.tenantId)).toEqual([]);
    expect(await claims(B.tenantId)).toEqual([FAKE_CHANNEL]);
    // and A's own channel, also with no template: waiting too
    const waiting = await connectGallabox(d, A.tenantId, request({ channelId: 'chan-wait-1' }));
    const tokenWaiting = lastToken();
    expect(waiting.status).toBe('active');
    expect(await claims(A.tenantId)).toEqual([]);

    // a message through the right token but naming another channel proves nothing: parked, still no claim
    expect((await post(tokenWaiting, message('chan-other-9', 'gb-wait-0'))).status).toBe(200);
    expect(await claims(A.tenantId)).toEqual([]);
    // the first matching message through the connection's own token confirms the channel, and is then processed
    expect((await post(tokenWaiting, message('chan-wait-1', 'gb-wait-1'))).status).toBe(200);
    expect(await claims(A.tenantId)).toEqual(['chan-wait-1']);
    expect(await queued(A.tenantId)).toBe(1);

    // a matching message on A's connection to B's channel cannot take B's claim: A keeps waiting, nothing is processed
    expect((await post(tokenOnB, message(FAKE_CHANNEL, 'gb-onb-1'))).status).toBe(200);
    expect(await claims(A.tenantId)).toEqual(['chan-wait-1']);
    expect(await claims(B.tenantId)).toEqual([FAKE_CHANNEL]);
    expect(await queued(A.tenantId)).toBe(1);
  });
});
