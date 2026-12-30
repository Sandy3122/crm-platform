// M15-S5 (owner, 2026-12-30): the Gallabox connect check tells its failures apart, and zero templates is not a failure.
// The real Gallabox client over the local fake (test/support/gallabox-fake.ts), and the real connect on PostgreSQL 18.
// Synthetic keys and ids only; nothing is called outside 127.0.0.1.
//   * wrong keys (401/403) -> keys_refused; an account or channel Gallabox does not know (404), or keys that see only
//     another channel's templates -> not_found; Gallabox not reachable (5xx, dropped connection) -> provider_failed;
//     in every failure nothing is kept (no secret, no webhook).
//   * keys that work on an account with no template connect (the owner's rule: warn, never block); a template without
//     channelId or accountId belongs to the account asked; a malformed entry is skipped, never a crash.
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { TestClock } from '../src/platform/clock/index.ts';
import {
  type ConnectDeps,
  ConnectionError,
  type ConnectionErrorCode,
  connectGallabox,
  createGallaboxChannel,
  registerMessagingKinds,
} from '../src/platform/messaging/index.ts';
import { buildRuntime } from '../src/platform/runtime/index.ts';
import { createTestDb, makeTenant, type TestDb } from './support/db.ts';
import { FAKE_ACCOUNT, FAKE_CHANNEL, FAKE_KEY, FAKE_SECRET, GallaboxFake } from './support/gallabox-fake.ts';
import { WatchedSecrets } from './support/secrets.ts';

const clock = new TestClock('2026-12-30T08:00:00Z');
const registry = buildRuntime(new TestClock()).registry;
registerMessagingKinds(registry, { clock, alert: { silent: () => undefined, recovered: () => undefined } });

let t: TestDb;
let A: Awaited<ReturnType<typeof makeTenant>>;
let fake: GallaboxFake;
beforeAll(async () => {
  t = await createTestDb();
  A = await makeTenant(t.db, 'Business Alpha', 'AE');
});
afterAll(async () => t?.dispose());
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

  it('connects keys that work on an account with no template, and reads templates without channel or account ids', async () => {
    fake.clearTemplates();
    const secrets = new WatchedSecrets();
    const d = deps(secrets);
    const view = await connectGallabox(d, A.tenantId, request({ channelId: 'chan-no-templates' }));
    expect(view.status).toBe('active');
    expect(fake.webhooks.size).toBe(1);

    // Gallabox's documented template object has no channelId or accountId: it belongs to the account asked
    const ch = d.channelFromCredentials({
      apiKey: FAKE_KEY,
      apiSecret: FAKE_SECRET,
      accountId: FAKE_ACCOUNT,
      channelId: FAKE_CHANNEL,
    });
    const realChannel = fake.channelId;
    fake.channelId = undefined as unknown as string; // the entry is written without channelId
    fake.addTemplate('booking_note', 'en', 'UTILITY', 'approved');
    fake.channelId = realChannel;
    fake.addTemplate('', 'en', 'UTILITY', 'approved'); // malformed (no name): skipped, never a crash
    const listed = await ch.listTemplates();
    expect(listed.map((x) => x.name)).toEqual(['booking_note']);
    expect((await ch.health()).ok).toBe(true);
  });
});
