// M4-10: the work kind behind the WhatsApp settings writes (`messaging.connection_request`), on real PostgreSQL.
//
// Criteria (src/platform/messaging/settings.ts):
//   * the kind declares every field (pool a, ordering key, expiry, pause, retry, lease > timeout, dead-letter owner);
//   * a connect claimed again (attempt > 1) never calls the provider again: when a live connection holds the request's
//     secret the request is `done` with it, otherwise `failed` with `provider_failed` and the secret is removed;
//   * an unexpected error of a pause is retried while attempts remain, and ends `failed` with `provider_failed` on the
//     last one, so no request stays `pending`;
//   * a request of another tenant is never found (dead `request_missing`), and an ended one is not run again.
// Synthetic data only.
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { TestClock } from '../src/platform/clock/index.ts';
import { uuidv7 } from '../src/platform/ids.ts';
import { createLogger } from '../src/platform/log/index.ts';
import {
  CONNECTION_REQUEST_KIND,
  type ConnectDeps,
  connectGallabox,
  connectionRequestKind,
  connectionRequestSweepKind,
  consentMirrorKind,
  createSimulatedChannel,
  getConnection,
  registerMessagingKinds,
} from '../src/platform/messaging/index.ts';
import { InMemorySecretStore, type SecretRef } from '../src/platform/secrets/index.ts';
import { enqueue, validateKind, type WorkContext, WorkRegistry } from '../src/platform/work/index.ts';
import { createTestDb, makeTenant, type TestDb } from './support/db.ts';

type Tenant = Awaited<ReturnType<typeof makeTenant>>;

const clock = new TestClock('2026-11-21T08:00:00Z');
const registry = new WorkRegistry();
const secrets = new InMemorySecretStore();
let t: TestDb;
let A: Tenant;
let B: Tenant;
let providerCalls = 0;
let pauseThrows = false;

const sim = createSimulatedChannel({ clock });
const connectDeps = (): ConnectDeps => ({
  db: t.db,
  secrets,
  clock,
  registry,
  callbackBase: 'https://crm.example.test',
  channelFromCredentials: () => sim.channel,
  openChannel: () => {
    providerCalls++;
    return sim.channel;
  },
});
const kindDeps = () => ({
  db: pauseThrows
    ? (new Proxy(t.db, {
        get: (target, p) =>
          p === 'withConnector'
            ? () => Promise.reject(new Error('synthetic database failure'))
            : Reflect.get(target, p, target),
      }) as typeof t.db)
    : t.db,
  registry,
  clock,
  logger: createLogger({ clock, destination: { write: () => true } as never }),
  connectDeps: connectDeps(),
  displayPhoneOf: async () => '+971 4 555 0111',
});
const kind = () => connectionRequestKind(kindDeps());

/** A context for one claimed attempt; the effects are real (tenant transactions on the test database). */
function ctx(tenant: Tenant, requestId: string, attempt: number, itemId: string = uuidv7()): WorkContext {
  return {
    item: {
      id: itemId,
      tenantId: tenant.tenantId,
      kind: CONNECTION_REQUEST_KIND,
      attempt,
      orderingKey: `messaging_connection:${requestId}`,
      dropAfter: null,
      notBefore: clock.now(),
    },
    clock,
    signal: new AbortController().signal,
    stopping: new AbortController().signal,
    details: async () => ({
      refType: 'connection_request',
      refId: requestId,
      membershipId: null,
      correlationId: uuidv7(),
    }),
    inTenant: (fn) => t.db.withTenant(tenant.tenantId, fn),
    completeIn: async () => undefined,
    deliverIn: async (_tx, deliver) => {
      await deliver();
    },
    stillClaimedIn: async () => true,
    claimSeenIn: async () => true,
    heartbeat: async () => true,
  };
}

async function request(
  tenant: Tenant,
  a: { kind: 'connect' | 'pause'; secretRef?: string; connectionId?: string },
): Promise<string> {
  return t.db.withTenant(
    tenant.tenantId,
    async (tx) =>
      (
        await tx.db
          .insertInto('inbound.connection_request')
          .values({
            kind: a.kind,
            idempotency_key: uuidv7(),
            secret_ref: a.secretRef ?? null,
            connection_id: a.connectionId ?? null,
            provider_account_id: a.kind === 'connect' ? 'acct-rk-1' : null,
            provider_channel_id: a.kind === 'connect' ? `chan-rk-${uuidv7().slice(-6)}` : null,
            created_at: clock.now(),
            updated_at: clock.now(),
          })
          .returning('id')
          .executeTakeFirstOrThrow()
      ).id,
  );
}
const row = (tenant: Tenant, id: string) =>
  t.db.withTenant(tenant.tenantId, (tx) =>
    tx.db
      .selectFrom('inbound.connection_request')
      .select(['status', 'error_code', 'connection_id', 'secret_ref'])
      .where('id', '=', id)
      .executeTakeFirstOrThrow(),
  );
const alive = async (ref: string) =>
  secrets.reveal(ref as SecretRef).then(
    () => true,
    () => false,
  );

/** The item of a last try: the pool counts tries in the item's `failures` (two failed tries before this one). */
async function lastTry(tenant: Tenant, id: string): Promise<string> {
  const itemId = await t.db.withTenant(tenant.tenantId, async (tx) => {
    const r = new WorkRegistry();
    r.register(kind());
    return (await enqueue(tx, r, clock, {
      kind: CONNECTION_REQUEST_KIND,
      correlationId: uuidv7(),
      refType: 'connection_request',
      refId: id,
      orderingKey: `messaging_connection:last-${id}`,
    })) as string;
  });
  const root = await t.raw('postgres');
  try {
    await root.query("update platform.work_item set failures = 2, state = 'dropped' where id = $1", [itemId]);
  } finally {
    await root.end();
  }
  return itemId;
}

beforeAll(async () => {
  t = await createTestDb();
  registerMessagingKinds(registry, { clock, alert: { silent: () => undefined, recovered: () => undefined } });
  A = await makeTenant(t.db, 'Request Kind A', 'AE');
  B = await makeTenant(t.db, 'Request Kind B', 'AE');
}, 60_000);
afterAll(async () => {
  await t?.dispose();
});

describe('messaging.connection_request', () => {
  it('declares every field of a work kind, in pool a, with an ordering key and a lease longer than its timeout', () => {
    const k = kind();
    expect(validateKind(k)).toEqual([]);
    expect(k).toMatchObject({ pool: 'a', orderingKey: 'required', deadLetterOwner: 'platform_operations' });
    expect(k.leaseMs).toBeGreaterThan(k.timeoutMs);
  });

  it('a connect claimed again with no connection holding its secret: failed provider_failed, secret removed, no call', async () => {
    const ref = await secrets.put(
      A.tenantId,
      'gallabox_keys',
      JSON.stringify({ apiKey: 'k', apiSecret: 's' }),
    );
    const id = await request(A, { kind: 'connect', secretRef: ref });
    providerCalls = 0;
    expect(await kind().handler(ctx(A, id, 2))).toEqual({ status: 'done' });
    expect(await row(A, id)).toEqual({
      status: 'failed',
      error_code: 'provider_failed',
      connection_id: null,
      secret_ref: null,
    });
    expect(providerCalls).toBe(0);
    expect(await alive(ref)).toBe(false);
  });

  it('a connect claimed again after the earlier run connected: done with that connection, its secret kept', async () => {
    const view = await connectGallabox(connectDeps(), A.tenantId, {
      accountId: 'acct-rk-2',
      channelId: 'chan-rk-held',
      apiKey: 'rk-key-synthetic',
      apiSecret: 'rk-secret-synthetic',
      displayPhone: '+971 4 555 0112',
    });
    const ref = await t.db.withTenant(A.tenantId, (tx) =>
      tx.db
        .selectFrom('inbound.whatsapp_connection')
        .select('secret_ref')
        .where('id', '=', view.id)
        .executeTakeFirstOrThrow(),
    );
    const id = await request(A, { kind: 'connect', secretRef: ref.secret_ref as string });
    providerCalls = 0;
    await kind().handler(ctx(A, id, 2));
    expect(await row(A, id)).toEqual({
      status: 'done',
      error_code: null,
      connection_id: view.id,
      secret_ref: null,
    });
    expect(providerCalls).toBe(0);
    expect(await alive(ref.secret_ref as string)).toBe(true);
  });

  // the first run connected the number and died before its request ended; the next run may do nothing more itself
  it.each([
    ['the requester lost the right to manage integrations', 'not_found'],
    ['this worker cannot reach the provider, on the last attempt', null],
  ] as const)('a connection that works keeps its keys when %s', async (why, code) => {
    const view = await connectGallabox(connectDeps(), A.tenantId, {
      accountId: 'acct-rk-3',
      channelId: `chan-rk-keep-${code ?? 'last'}`,
      apiKey: 'rk-key-synthetic',
      apiSecret: 'rk-secret-synthetic',
      displayPhone: '+971 4 555 0113',
    });
    const { secret_ref } = await t.db.withTenant(A.tenantId, (tx) =>
      tx.db
        .selectFrom('inbound.whatsapp_connection')
        .select('secret_ref')
        .where('id', '=', view.id)
        .executeTakeFirstOrThrow(),
    );
    const ref = secret_ref as string;
    const id = await request(A, { kind: 'connect', secretRef: ref });
    if (code === 'not_found') {
      const raw = await t.raw('postgres');
      await raw.query(
        `with m as (update iam.membership set status = 'removed' where tenant_id = $1 returning id)
         update inbound.connection_request set requested_by_membership = (select id from m limit 1) where id = $2`,
        [A.tenantId, id],
      );
      await raw.end();
      await kind().handler(ctx(A, id, 2));
    } else {
      const k = connectionRequestKind({
        ...kindDeps(),
        connectDeps: undefined,
        removeSecret: (r) => secrets.remove(r as SecretRef),
      });
      await k.handler(ctx(A, id, 2, await lastTry(A, id)));
    }
    expect(await alive(ref), why).toBe(true);
    expect((await getConnection(t.db, A.tenantId, view.id))?.status).toBe('active');
    expect(await row(A, id)).toMatchObject(
      code === null ? { status: 'done', connection_id: view.id } : { status: 'failed', error_code: code },
    );
  });

  it('a connect claimed again whose earlier run claimed but never registered the webhook: the claim is released, failed', async () => {
    const view = await connectGallabox(connectDeps(), A.tenantId, {
      accountId: 'acct-rk-5',
      channelId: 'chan-rk-halfway',
      apiKey: 'rk-key-synthetic',
      apiSecret: 'rk-secret-synthetic',
      displayPhone: '+971 4 555 0115',
    });
    // model the crash between the claim and the webhook: no provider webhook id on the connection
    const root = await t.raw('postgres');
    await root.query('update inbound.whatsapp_connection set provider_webhook_id = null where id = $1', [
      view.id,
    ]);
    const ref = (
      await root.query<{ secret_ref: string }>(
        'select secret_ref from inbound.whatsapp_connection where id = $1',
        [view.id],
      )
    ).rows[0]?.secret_ref as string;
    const id = await request(A, { kind: 'connect', secretRef: ref });
    providerCalls = 0;
    await kind().handler(ctx(A, id, 2));
    expect(await row(A, id)).toMatchObject({
      status: 'failed',
      error_code: 'provider_failed',
      secret_ref: null,
    });
    const status = (
      await root.query<{ status: string }>('select status from inbound.whatsapp_connection where id = $1', [
        view.id,
      ])
    ).rows[0]?.status;
    expect(status).toBe('removed');
    expect(await alive(ref)).toBe(false);
  });

  it('an unexpected error of a pause is retried while attempts remain, and failed on the last one', async () => {
    const view = await connectGallabox(connectDeps(), A.tenantId, {
      accountId: 'acct-rk-3',
      channelId: 'chan-rk-pause',
      apiKey: 'rk-key-synthetic',
      apiSecret: 'rk-secret-synthetic',
      displayPhone: '+971 4 555 0113',
    });
    const id = await request(A, { kind: 'pause', connectionId: view.id });
    pauseThrows = true;
    try {
      const first = await kind().handler(ctx(A, id, 1));
      expect(first).toMatchObject({ status: 'retry' });
      expect((await row(A, id)).status).toBe('pending');
      const last = await kind().handler(ctx(A, id, 1, await lastTry(A, id)));
      expect(last).toEqual({ status: 'done' });
      expect(await row(A, id)).toMatchObject({ status: 'failed', error_code: 'provider_failed' });
    } finally {
      pauseThrows = false;
    }
  });

  it("another tenant's request is never found; an ended request is not run again", async () => {
    const view = await connectGallabox(connectDeps(), A.tenantId, {
      accountId: 'acct-rk-4',
      channelId: 'chan-rk-iso',
      apiKey: 'rk-key-synthetic',
      apiSecret: 'rk-secret-synthetic',
      displayPhone: '+971 4 555 0114',
    });
    const id = await request(A, { kind: 'pause', connectionId: view.id });
    expect(await kind().handler(ctx(B, id, 1))).toEqual({ status: 'dead', errorCode: 'request_missing' });
    expect((await row(A, id)).status).toBe('pending');
    expect(await kind().handler(ctx(A, id, 1))).toEqual({ status: 'done' });
    expect((await row(A, id)).status).toBe('done');
    const status = async () =>
      (
        await t.db.withTenant(A.tenantId, (tx) =>
          tx.db
            .selectFrom('inbound.whatsapp_connection')
            .select('status')
            .where('id', '=', view.id)
            .executeTakeFirstOrThrow(),
        )
      ).status;
    expect(await status()).toBe('disabled');
    // a second run of the ended request is not run again: it only completes its item
    expect(await kind().handler(ctx(A, id, 1))).toEqual({ status: 'done' });
    expect((await row(A, id)).status).toBe('done');
  });
});

describe('review: the request sweep never removes a secret a live connection holds (L6)', () => {
  it('a pending request whose item was dropped is failed, but the secret of the connection it made stays', async () => {
    const view = await connectGallabox(connectDeps(), A.tenantId, {
      accountId: 'acct-rk-sweep',
      channelId: 'chan-rk-sweep',
      apiKey: 'rk-key-synthetic',
      apiSecret: 'rk-secret-synthetic',
      displayPhone: '+971 4 555 0116',
    });
    const root = await t.raw('postgres');
    const ref = (
      await root.query<{ secret_ref: string }>(
        'select secret_ref from inbound.whatsapp_connection where id = $1',
        [view.id],
      )
    ).rows[0]?.secret_ref as string;
    // a request naming that secret, whose work item never ran (for example its requester was removed)
    const id = await request(A, { kind: 'connect', secretRef: ref });
    const sweepRegistry = new WorkRegistry();
    const sweep = connectionRequestSweepKind({
      db: t.db,
      registry: sweepRegistry,
      clock,
      logger: createLogger({ clock, destination: { write: () => true } as never }),
      connectDeps: connectDeps(),
      displayPhoneOf: async () => undefined,
    });
    sweepRegistry.register(sweep);
    const sweepCtx: WorkContext = {
      ...ctx(A, id, 1),
      details: async () => ({ refType: null, refId: null, membershipId: null, correlationId: uuidv7() }),
    };
    expect(await sweep.handler(sweepCtx)).toEqual({ status: 'done' });
    expect(await row(A, id)).toMatchObject({
      status: 'failed',
      error_code: 'provider_failed',
      secret_ref: null,
    });
    expect(await alive(ref)).toBe(true);
    // control: a request whose secret no connection holds loses it
    const lone = await secrets.put(
      A.tenantId,
      'gallabox_keys',
      JSON.stringify({ apiKey: 'k', apiSecret: 's' }),
    );
    const id2 = await request(A, { kind: 'connect', secretRef: lone });
    await sweep.handler({ ...sweepCtx, item: { ...sweepCtx.item, id: uuidv7() } });
    expect((await row(A, id2)).status).toBe('failed');
    expect(await alive(lone)).toBe(false);
  });
});

describe('review: the consent mirror (M2, L3)', () => {
  const mirrorLogs: string[] = [];
  let channelCalls = 0;
  const mirror = () =>
    consentMirrorKind({
      clock,
      logger: createLogger({
        clock,
        destination: {
          write: (l: string) => {
            mirrorLogs.push(l);
            return true;
          },
        } as never,
      }),
      channelFor: () => {
        channelCalls++;
        return sim.channel;
      },
    });

  it('declares every field, one at a time per conversation row (ordering key required)', () => {
    const k = mirror();
    expect(validateKind(k)).toEqual([]);
    expect(k).toMatchObject({ pool: 'a', orderingKey: 'required', retry: { maxAttempts: 1 } });
  });

  it("a tenant A item naming tenant B's conversation row ends no_phone_sender: no provider call, ids and codes only", async () => {
    const view = await connectGallabox(connectDeps(), B.tenantId, {
      accountId: 'acct-rk-b',
      channelId: 'chan-rk-b',
      apiKey: 'rk-key-synthetic',
      apiSecret: 'rk-secret-synthetic',
      displayPhone: '+971 4 555 0117',
    });
    const digits = '971500000177';
    const bRow = await t.db.withTenant(B.tenantId, (tx) =>
      tx.db
        .insertInto('inbound.whatsapp_conversation')
        .values({
          connection_id: view.id,
          contact_wa_id: digits,
          last_inbound_at: clock.now(),
          window_expires_at: new Date(clock.now().getTime() + 24 * 3_600_000),
          opted_out: true,
          opted_out_at: clock.now(),
          updated_at: clock.now(),
        })
        .returning('id')
        .executeTakeFirstOrThrow(),
    );
    channelCalls = 0;
    const flags = () => sim.controls.consentOf({ kind: 'phone', digits });
    const aCtx: WorkContext = {
      ...ctx(A, bRow.id, 1),
      details: async () => ({
        refType: 'whatsapp_conversation',
        refId: bRow.id,
        membershipId: null,
        correlationId: uuidv7(),
      }),
    };
    expect(await mirror().handler(aCtx)).toEqual({ status: 'done' });
    expect(channelCalls).toBe(0);
    expect(flags()).toBeUndefined();
    const line = mirrorLogs.find((l) => l.includes('messaging.consent_mirror_skipped'));
    expect(line).toBeDefined();
    expect(line).toContain('no_phone_sender');
    for (const l of mirrorLogs) expect(l).not.toContain(digits);
    // control: tenant B's own item mirrors (one channel call)
    const bCtx: WorkContext = {
      ...aCtx,
      item: { ...aCtx.item, tenantId: B.tenantId },
      inTenant: (fn) => t.db.withTenant(B.tenantId, fn),
    };
    await mirror().handler(bCtx);
    expect(channelCalls).toBe(1);
    expect(flags()).toEqual({ message: true, marketing: false });
  });
});
