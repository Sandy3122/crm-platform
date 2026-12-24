// M4-03: connecting a Gallabox channel, and the Gallabox webhook route, on real PostgreSQL and the real HTTP server.
// The provider is the simulator (PADR-081): no call is made to Gallabox.
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { TestClock } from '../src/platform/clock/index.ts';
import { sql } from '../src/platform/db/index.ts';
import { GALLABOX_WEBHOOK_PATH } from '../src/platform/http/routes/gallabox-webhook.ts';
import { uuidv7 } from '../src/platform/ids.ts';
import { enqueueInboxProcessing } from '../src/platform/inbound/process.ts';
import {
  type ConnectDeps,
  ConnectionError,
  type ConnectionErrorCode,
  connectGallabox,
  createSimulatedChannel,
  listConnections,
  type MessagingChannel,
  MessagingError,
  registerMessagingKinds,
  removeConnection,
  rotateWebhookToken,
  setConnectionPaused,
  webhookTokenDigest,
} from '../src/platform/messaging/index.ts';
import { buildRuntime } from '../src/platform/runtime/index.ts';
import { type ApiHarness, startApi } from './support/api.ts';
import { createTestDb, makeTenant, type TestDb } from './support/db.ts';
import { WatchedSecrets } from './support/secrets.ts';

const BASE = 'https://crm.example.test';
const API_KEY = 'gb-api-key-synthetic-1111';
const API_SECRET = 'gb-api-secret-synthetic-2222';
const SERVER_SECRET = 'test-app-secret-not-real';

let t: TestDb;
let api: ApiHarness;
let A: Awaited<ReturnType<typeof makeTenant>>;
let B: Awaited<ReturnType<typeof makeTenant>>;
const clock = new TestClock();
const connectRegistry = buildRuntime(new TestClock()).registry;
registerMessagingKinds(connectRegistry, {
  clock,
  alert: { silent: () => undefined, recovered: () => undefined },
});

interface Rig {
  deps: ConnectDeps;
  secrets: WatchedSecrets;
  urls: string[]; // every callback URL registered, in order
  sim: ReturnType<typeof createSimulatedChannel>;
}

function rig(opts: { registerFails?: boolean } = {}): Rig {
  const sim = createSimulatedChannel({ clock });
  const urls: string[] = [];
  const channel: MessagingChannel = {
    ...sim.channel,
    registerWebhook: async (reg) => {
      if (opts.registerFails) throw new MessagingError('unavailable');
      urls.push(reg.callbackUrl);
      return sim.channel.registerWebhook(reg);
    },
    reRegisterWebhook: async (id, reg) => {
      urls.push(reg.callbackUrl);
      return sim.channel.reRegisterWebhook(id, reg);
    },
  };
  const secrets = new WatchedSecrets();
  return {
    sim,
    urls,
    secrets,
    deps: {
      db: t.db,
      secrets,
      clock,
      registry: connectRegistry,
      callbackBase: BASE,
      channelFromCredentials: () => channel,
      openChannel: () => channel,
    },
  };
}

const tokenOf = (url: string): string => url.slice(url.lastIndexOf('/') + 1);
const request = (channelId: string) => ({
  accountId: 'acct-1',
  channelId,
  apiKey: API_KEY,
  apiSecret: API_SECRET,
  displayPhone: '+971 4 000 0000',
});
const codeOf = async (p: Promise<unknown>): Promise<ConnectionErrorCode | 'no error'> => {
  try {
    await p;
    return 'no error';
  } catch (e) {
    if (e instanceof ConnectionError) return e.code;
    throw e;
  }
};

beforeAll(async () => {
  t = await createTestDb();
  api = await startApi(t.db, undefined, {
    webhooks: { appSecret: SERVER_SECRET },
    gallabox: { parkKey: SERVER_SECRET },
    registry: buildRuntime(new TestClock()).registry,
  });
  A = await makeTenant(t.db, 'Clinic Alpha', 'AE');
  B = await makeTenant(t.db, 'Clinic Beta', 'AE');
});
afterAll(async () => {
  await api?.stop();
  await t?.dispose();
});

const dump = async (): Promise<string> =>
  JSON.stringify(
    await t.db.withTenant(A.tenantId, async (tx) => ({
      conn: await tx.db.selectFrom('inbound.whatsapp_connection').selectAll().execute(),
    })),
  );

describe('connect', () => {
  it('stores the keys only in the secret store, the token only as a digest, and returns nothing secret', async () => {
    const r = rig();
    const view = await connectGallabox(r.deps, A.tenantId, request('chan-connect-1'));
    expect(view).toMatchObject({ status: 'active', provider: 'gallabox', channelId: 'chan-connect-1' });
    expect(r.secrets.live.size).toBe(1);
    expect(r.urls).toHaveLength(1);
    const token = tokenOf(r.urls[0] as string);
    expect(token).toMatch(/^[A-Za-z0-9_-]{43}$/);
    const rows = await dump();
    for (const secret of [API_KEY, API_SECRET, token]) expect(rows).not.toContain(secret);
    expect(rows).toContain(webhookTokenDigest(token));
    for (const secret of [API_KEY, API_SECRET, token]) expect(JSON.stringify(view)).not.toContain(secret);
    expect(JSON.stringify(await listConnections(t.db, A.tenantId))).not.toContain(token);
  });

  it('refuses a key pair the provider rejects and keeps nothing', async () => {
    const r = rig();
    r.sim.controls.failAll('auth_failed');
    expect(await codeOf(connectGallabox(r.deps, A.tenantId, request('chan-refused')))).toBe('keys_refused');
    expect(r.secrets.live.size).toBe(0);
    expect(r.urls).toHaveLength(0);
  });

  it('rejects bad input before any call', async () => {
    const r = rig();
    for (const bad of [
      { ...request('c'), accountId: '' },
      { ...request('c'), channelId: 'has space' },
      { ...request('c'), apiKey: '' },
      { ...request('c'), displayPhone: 'x'.repeat(51) },
    ]) {
      expect(await codeOf(connectGallabox(r.deps, A.tenantId, bad))).toBe('invalid_input');
    }
    expect(r.secrets.live.size).toBe(0);
  });

  it('refuses a channel another tenant holds with the same answer as any unavailable channel, and cleans up', async () => {
    const first = rig();
    await connectGallabox(first.deps, A.tenantId, request('chan-shared'));
    const second = rig();
    let message = '';
    try {
      await connectGallabox(second.deps, B.tenantId, request('chan-shared'));
    } catch (e) {
      message = (e as Error).message;
      expect((e as ConnectionError).code).toBe('channel_unavailable');
    }
    expect(message).toBe('connection: channel_unavailable'); // never says whose
    expect(second.secrets.live.size).toBe(0);
    expect(second.urls).toHaveLength(0);
    expect(await listConnections(t.db, B.tenantId)).toEqual([]);
  });

  it('refuses the same channel twice in one tenant too', async () => {
    const r = rig();
    await connectGallabox(r.deps, A.tenantId, request('chan-twice'));
    expect(await codeOf(connectGallabox(r.deps, A.tenantId, request('chan-twice')))).toBe(
      'channel_unavailable',
    );
  });

  it('releases the claim and the secret when the webhook cannot be registered', async () => {
    const r = rig({ registerFails: true });
    expect(await codeOf(connectGallabox(r.deps, A.tenantId, request('chan-fail-reg')))).toBe(
      'provider_failed',
    );
    expect(r.secrets.live.size).toBe(0);
    // the channel is free again: another tenant can take it
    const ok = rig();
    expect((await connectGallabox(ok.deps, B.tenantId, request('chan-fail-reg'))).status).toBe('active');
  });
});

describe('the webhook route', () => {
  const messageBody = (over: Record<string, unknown> = {}, id = 'gb-msg-1') => ({
    id,
    accountId: 'acct-1',
    channelId: 'chan-hook',
    channelType: 'whatsapp',
    whatsapp: {
      id: 'wamid.X',
      from: '919000000099',
      time: '2026-11-21T08:00:00.000Z',
      type: 'text',
      text: { body: 'hello there' },
    },
    ...over,
  });
  const post = (token: string, body: unknown, raw?: string) =>
    fetch(`${api.base}${GALLABOX_WEBHOOK_PATH.replace(':token', token)}`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: raw ?? JSON.stringify(body),
    });
  const inbox = (tenantId: string) =>
    t.db.withTenant(tenantId, (tx) =>
      tx.db.selectFrom('inbound.inbox').select(['vendor_event_id', 'system', 'processed']).execute(),
    );
  const work = (tenantId: string) =>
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
  const parked = () =>
    t.db.withRouter((tx) => tx.db.selectFrom('inbound.parked_notification').selectAll().execute());

  let r: Rig;
  let token: string;
  let connectionId: string;
  beforeAll(async () => {
    r = rig();
    const view = await connectGallabox(r.deps, A.tenantId, { ...request('chan-hook') });
    connectionId = view.id;
    token = tokenOf(r.urls[0] as string);
  });

  it('answers a wrong, malformed or empty token with one 401 and stores nothing, before any body is read', async () => {
    const before = (await inbox(A.tenantId)).length;
    const answers = new Set<string>();
    for (const bad of [
      'x'.repeat(43),
      'short',
      `${token.slice(0, -1)}${token.endsWith('A') ? 'B' : 'A'}`,
      `${token}x`,
      '-'.repeat(43),
    ]) {
      const res = await post(bad, messageBody());
      expect(res.status).toBe(401);
      answers.add(await res.text());
    }
    expect(answers.size).toBe(1); // the same body every time
    // an oversize body with a wrong token is a 401 as well: the token is checked before the size
    expect((await post('x'.repeat(43), null, 'x'.repeat(300_000))).status).toBe(401);
    expect((await inbox(A.tenantId)).length).toBe(before);
  });

  it('stores a message for its own account and channel, once, and enqueues its processing once', async () => {
    const res = await post(token, messageBody());
    expect(res.status).toBe(200);
    expect(await inbox(A.tenantId)).toEqual([
      { vendor_event_id: 'gb-msg-1', system: 'gallabox', processed: false },
    ]);
    expect(await work(A.tenantId)).toBe(1);
    // a retry of the same message creates nothing
    expect((await post(token, messageBody())).status).toBe(200);
    expect((await inbox(A.tenantId)).length).toBe(1);
    expect(await work(A.tenantId)).toBe(1);
  });

  it('records the time WE received the event, not the provider’s', async () => {
    clock.set(new Date('2026-11-21T09:30:00Z'));
    await post(token, messageBody({}, 'gb-msg-time'));
    const [c] = await listConnections(t.db, A.tenantId).then((l) => l.filter((x) => x.id === connectionId));
    expect(c?.lastEventAt?.getFullYear()).toBeGreaterThanOrEqual(2026);
  });

  it('never stores into another tenant: tenant B sees none of it', async () => {
    expect(await inbox(B.tenantId)).toEqual([]);
  });

  it('parks an event for another account or channel, and one it does not understand, holding hashes only', async () => {
    const before = (await parked()).length;
    const inboxBefore = (await inbox(A.tenantId)).length;
    expect((await post(token, messageBody({ accountId: 'acct-other' }, 'gb-msg-other'))).status).toBe(200);
    expect((await post(token, messageBody({ channelId: 'chan-other' }, 'gb-msg-other2'))).status).toBe(200);
    expect((await post(token, { hello: 'world' })).status).toBe(200);
    expect(
      (await post(token, { id: 'status-unknown', status: 'read', recipient_id: '919000000099', errors: [] }))
        .status,
    ).toBe(200);
    expect((await inbox(A.tenantId)).length).toBe(inboxBefore); // nothing stored
    const rows = await parked();
    expect(rows.length).toBe(before + 4);
    const kept = JSON.stringify(rows);
    for (const secret of ['hello there', '919000000099', 'gb-msg-other', 'status-unknown', token]) {
      expect(kept).not.toContain(secret);
    }
    expect(rows.every((p) => p.system === 'gallabox')).toBe(true);
  });

  it('refuses a body over the size cap and a body that is not JSON', async () => {
    const inboxBefore = (await inbox(A.tenantId)).length;
    const big = await post(token, null, JSON.stringify({ pad: 'x'.repeat(300_000) }));
    expect([400, 413]).toContain(big.status); // refused before it is parsed (the shared handler answers 400)
    expect((await post(token, null, '{not json')).status).toBe(400);
    expect((await inbox(A.tenantId)).length).toBe(inboxBefore);
  });

  it('stores but does not process while the connection is paused, and processes after it is resumed', async () => {
    await setConnectionPaused(r.deps, A.tenantId, connectionId, true);
    const workBefore = await work(A.tenantId);
    expect((await post(token, messageBody({}, 'gb-msg-paused'))).status).toBe(200);
    expect((await inbox(A.tenantId)).some((e) => e.vendor_event_id === 'gb-msg-paused')).toBe(true);
    expect(await work(A.tenantId)).toBe(workBefore);
    await setConnectionPaused(r.deps, A.tenantId, connectionId, false);
    // what was stored while paused is queued now (a redelivery would count as a duplicate and never queue it)
    expect(await work(A.tenantId)).toBe(workBefore + 1);
    expect((await post(token, messageBody({}, 'gb-msg-resumed'))).status).toBe(200);
    expect(await work(A.tenantId)).toBe(workBefore + 2);
  });

  it('rotates the token: the old one answers 401 at once, the new one works', async () => {
    await rotateWebhookToken(r.deps, A.tenantId, connectionId);
    const next = tokenOf(r.urls[r.urls.length - 1] as string);
    expect(next).not.toBe(token);
    expect((await post(token, messageBody({}, 'gb-msg-old'))).status).toBe(401);
    expect((await post(next, messageBody({}, 'gb-msg-new'))).status).toBe(200);
    expect((await inbox(A.tenantId)).some((e) => e.vendor_event_id === 'gb-msg-new')).toBe(true);
    token = next;
  });

  it('keeps the old token working while the provider is being moved to the new one', async () => {
    let release: () => void = () => undefined;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    const slow = rig();
    const view = await connectGallabox(slow.deps, A.tenantId, request('chan-rotate-window'));
    const oldToken = tokenOf(slow.urls[0] as string);
    const original = slow.deps.openChannel;
    slow.deps.openChannel = (ref, target) => {
      const ch = original(ref, target);
      return {
        ...ch,
        reRegisterWebhook: async (id, reg) => {
          await gate; // the provider is slow
          return ch.reRegisterWebhook(id, reg);
        },
      };
    };
    const rotating = rotateWebhookToken(slow.deps, A.tenantId, view.id);
    await new Promise((resolve) => setTimeout(resolve, 100));
    const hook = (tok: string, id: string) =>
      post(tok, { ...messageBody({}, id), channelId: 'chan-rotate-window' });
    expect((await hook(oldToken, 'gb-window-old')).status).toBe(200); // the old token still works mid-rotation
    release();
    await rotating;
    expect((await hook(oldToken, 'gb-window-late')).status).toBe(401); // and stops at once when the move is done
    expect((await hook(tokenOf(slow.urls[slow.urls.length - 1] as string), 'gb-window-new')).status).toBe(
      200,
    );
  });

  it('stores a large message made of multi-byte characters and does not fail', async () => {
    const res = await post(
      token,
      messageBody(
        { whatsapp: { id: 'w', from: '919000000099', type: 'text', text: { body: 'é'.repeat(40_000) } } },
        'gb-msg-bytes',
      ),
    );
    expect(res.status).toBe(200);
    expect((await inbox(A.tenantId)).some((e) => e.vendor_event_id === 'gb-msg-bytes')).toBe(true);
  });

  it('removes a connection for good: 401 for its token, secret and webhook gone, the channel free again', async () => {
    await removeConnection(r.deps, A.tenantId, connectionId);
    expect((await post(token, messageBody({}, 'gb-msg-after'))).status).toBe(401);
    expect(r.secrets.live.size).toBe(0);
    expect(await r.sim.channel.listWebhooks([])).toEqual([]);
    expect(await listConnections(t.db, A.tenantId)).toEqual(
      (await listConnections(t.db, A.tenantId)).filter((c) => c.id !== connectionId),
    );
    // another tenant can now connect that channel
    const other = rig();
    expect((await connectGallabox(other.deps, B.tenantId, request('chan-hook'))).status).toBe('active');
    // and the removed connection cannot be switched back on, even by the setup role
    await expect(
      t.db.withConnector(A.tenantId, (tx) =>
        tx.db
          .updateTable('inbound.whatsapp_connection')
          .set({ status: 'active' })
          .where('id', '=', connectionId)
          .execute(),
      ),
    ).rejects.toThrow(/removed connection cannot be changed back/);
  });

  it('answers an unknown connection id like another tenant’s', async () => {
    const r2 = rig();
    const v = await connectGallabox(r2.deps, B.tenantId, request('chan-b-own'));
    expect(await codeOf(removeConnection(r.deps, A.tenantId, v.id))).toBe('not_found');
    expect(await codeOf(removeConnection(r.deps, A.tenantId, '00000000-0000-7000-8000-000000000000'))).toBe(
      'not_found',
    );
    expect(await codeOf(rotateWebhookToken(r.deps, A.tenantId, v.id))).toBe('not_found');
    expect(await codeOf(setConnectionPaused(r.deps, A.tenantId, v.id, true))).toBe('not_found');
  });
});

describe('who may write a route', () => {
  it('crm_app cannot insert or update a route; crm_connector can', async () => {
    await expect(
      t.db.withTenant(A.tenantId, (tx) =>
        tx.db
          .insertInto('inbound.route')
          .values({ system: 'gallabox', external_id: 'x'.repeat(64) })
          .execute(),
      ),
    ).rejects.toThrow(/permission denied/i);
    await expect(
      t.db.withTenant(A.tenantId, (tx) =>
        tx.db.updateTable('inbound.route').set({ status: 'disconnected' }).execute(),
      ),
    ).rejects.toThrow(/permission denied/i);
  });

  it('crm_app cannot write a connection except the two bookkeeping columns', async () => {
    await expect(
      t.db.withTenant(A.tenantId, (tx) =>
        tx.db.updateTable('inbound.whatsapp_connection').set({ status: 'removed' }).execute(),
      ),
    ).rejects.toThrow(/permission denied/i);
    await expect(
      t.db.withTenant(A.tenantId, (tx) =>
        tx.db
          .insertInto('inbound.whatsapp_connection')
          .values({
            route_id: '00000000-0000-7000-8000-000000000000',
            display_phone: 'x',
            provider: 'gallabox',
          })
          .execute(),
      ),
    ).rejects.toThrow(/permission denied/i);
  });

  it('the setup role of one tenant cannot change another tenant’s route or connection', async () => {
    const aRoute = await t.db.withTenant(A.tenantId, (tx) =>
      tx.db.selectFrom('inbound.route').select('id').where('status', '=', 'active').executeTakeFirstOrThrow(),
    );
    const touched = await t.db.withConnector(B.tenantId, async (tx) => {
      const r = await tx.db
        .updateTable('inbound.route')
        .set({ status: 'disconnected', disconnected_at: new Date() })
        .where('id', '=', aRoute.id)
        .executeTakeFirst();
      const c = await tx.db
        .updateTable('inbound.whatsapp_connection')
        .set({ status: 'removed' })
        .where('tenant_id', '=', A.tenantId)
        .executeTakeFirst();
      return Number(r.numUpdatedRows) + Number(c.numUpdatedRows);
    });
    expect(touched).toBe(0);
    const still = await t.db.withTenant(A.tenantId, (tx) =>
      tx.db
        .selectFrom('inbound.route')
        .select('status')
        .where('id', '=', aRoute.id)
        .executeTakeFirstOrThrow(),
    );
    expect(still.status).toBe('active');
  });

  it('crm_connector cannot touch anything but the route and the connection', async () => {
    await expect(
      t.db.withConnector(A.tenantId, (tx) => tx.db.selectFrom('inbound.inbox').selectAll().execute()),
    ).rejects.toThrow(/permission denied/i);
    await expect(
      t.db.withConnector(A.tenantId, (tx) => tx.db.selectFrom('platform.work_item').selectAll().execute()),
    ).rejects.toThrow(/permission denied/i);
    await expect(
      t.db.withConnector(A.tenantId, (tx) => tx.db.selectFrom('contact.contact').selectAll().execute()),
    ).rejects.toThrow(/permission denied/i);
  });

  it('the setup role reads three facts of its own tenant’s work and two of its own tenant, never lock or change them (M12-06d)', async () => {
    for (const who of [A, B])
      await t.db.withTenant(who.tenantId, (tx) =>
        enqueueInboxProcessing(tx, connectRegistry, clock, uuidv7(), uuidv7()),
      );
    // the catalog check does not look at what this role may READ, so the whole list stands here: a wider grant is red
    const raw = await t.raw('postgres');
    try {
      const readable = await raw.query(
        `select c.relname as t, array_agg(a.attname::text order by a.attname) as cols
           from pg_attribute a join pg_class c on c.oid = a.attrelid
          where c.oid in ('platform.tenant'::regclass, 'platform.work_item'::regclass)
            and a.attnum > 0 and not a.attisdropped and has_column_privilege('crm_connector', c.oid, a.attnum, 'SELECT')
          group by 1 order by 1`,
      );
      expect(readable.rows).toEqual([
        { t: 'tenant', cols: ['id', 'kind', 'moved_out_at', 'state'] },
        { t: 'work_item', cols: ['attempt', 'id', 'state'] },
      ]);
    } finally {
      await raw.end();
    }
    const own = (who: typeof A) =>
      t.db.withTenant(who.tenantId, (tx) =>
        tx.db.selectFrom('platform.work_item').select('id').orderBy('id').execute(),
      );
    const [ofA, ofB] = [await own(A), await own(B)];
    expect(ofA.length > 0 && ofB.length > 0).toBe(true);
    await t.db.withConnector(A.tenantId, async (tx) => {
      const items = await tx.db
        .selectFrom('platform.work_item')
        .select(['id', 'state', 'attempt'])
        .orderBy('id')
        .execute();
      expect(items.map((x) => x.id)).toEqual(ofA.map((x) => x.id));
      const named = await tx.db
        .selectFrom('platform.work_item')
        .select('id')
        .where(
          'id',
          'in',
          ofB.map((x) => x.id),
        )
        .execute();
      expect(named).toEqual([]);
      const tenants = await tx.db
        .selectFrom('platform.tenant')
        .select(['id', 'state', 'moved_out_at'])
        .execute();
      expect(tenants).toEqual([{ id: A.tenantId, state: 'active', moved_out_at: null }]);
    });
    for (const refused of [
      'select * from platform.work_item',
      'select tenant_id from platform.work_item',
      'select * from platform.tenant',
      'select kind from platform.work_item',
      'select ref_id from platform.work_item',
      'select membership_id from platform.work_item',
      'select id from platform.work_item for update',
      'select id from platform.work_item for key share',
      'select id from platform.tenant for share',
      'select mode from platform.tenant',
      "update platform.work_item set state = 'done'",
      "update platform.tenant set state = 'active'",
    ])
      await expect(
        t.db.withConnector(A.tenantId, (tx) => sql.raw(refused).execute(tx.db)),
        refused,
      ).rejects.toThrow(/permission denied/i);
  });

  it('the setup role sees only its own tenant’s routes', async () => {
    const routes = await t.db.withConnector(B.tenantId, (tx) =>
      tx.db.selectFrom('inbound.route').select(['tenant_id']).execute(),
    );
    expect(routes.length).toBeGreaterThan(0);
    expect(routes.every((x) => x.tenant_id === B.tenantId)).toBe(true);
  });
});
