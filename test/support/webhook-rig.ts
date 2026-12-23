// For the webhook delivery tests (M12-13): local receivers over real HTTP, endpoints with real keys, and the work kinds as the
// worker registers them, with its rules and permissions. Synthetic data only.
import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { buildPermissionCatalogue } from '../../src/app/compose.ts';
import { registerWebhookDelivery } from '../../src/app/webhook-delivery.ts';
import { type ContactCtx, createContact } from '../../src/modules/contact/index.ts';
import type { TestClock } from '../../src/platform/clock/index.ts';
import { sql, type TenantTx } from '../../src/platform/db/index.ts';
import { createWebhookEgress } from '../../src/platform/egress/index.ts';
import { FEED_SEQUENCE_KIND, recordChanges } from '../../src/platform/feed/index.ts';
import { uuidv7 } from '../../src/platform/ids.ts';
import { createLogger, MetricsRegistry } from '../../src/platform/log/index.ts';
import { buildRuntime, POOL_CONCURRENCY, TENANT_CAP } from '../../src/platform/runtime/index.ts';
import { InMemorySecretStore, newSecretRef } from '../../src/platform/secrets/index.ts';
import { newWebhookKey, webhookDeliveryAlert } from '../../src/platform/webhooks/index.ts';
import { type Pool, WorkerPool } from '../../src/platform/work/index.ts';
import { makeTenant, type TestDb } from './db.ts';
import { OutboxMailer, testKeys } from './identity.ts';
import { type Client, registerClient, type Tenant } from './service-client.ts';

export interface Hit {
  headers: Record<string, string>;
  body: string;
  data: { id: string; change_type: string; merged_into?: string | null };
}
export type Answer = { status: number; headers?: Record<string, string>; afterMs?: number };

/** A partner's server. `answer` may be changed at any time; `mostOpen` is the highest number of requests at the same moment. */
export class Receiver {
  readonly hits: Hit[] = [];
  answer: (hit: Hit, n: number) => Answer | Promise<Answer> = () => ({ status: 204 });
  mostOpen = 0;
  #open = 0;
  #server: Server | undefined;
  origin = '';
  get url() {
    return `${this.origin}/in/pathtoken?k=querytoken`;
  }
  async start(): Promise<this> {
    this.#server = createServer((req, res) => {
      this.mostOpen = Math.max(this.mostOpen, ++this.#open);
      res.on('close', () => this.#open--);
      const parts: Buffer[] = [];
      req.on('data', (c: Buffer) => parts.push(c));
      req.on('end', async () => {
        const body = Buffer.concat(parts).toString();
        const hit = { headers: req.headers as Record<string, string>, body, data: JSON.parse(body).data };
        const a = await this.answer(hit, this.hits.push(hit));
        if (a.afterMs) await new Promise((r) => setTimeout(r, a.afterMs));
        res.writeHead(a.status, a.headers).end('receiver words');
      });
    });
    await new Promise<void>((r) => this.#server?.listen(0, '127.0.0.1', r));
    this.origin = `http://127.0.0.1:${(this.#server.address() as AddressInfo).port}`;
    return this;
  }
  stop() {
    this.#server?.closeAllConnections();
    this.#server?.close();
  }
}

/** `dns`: what a host name leads to in this rig; without it the real resolver is asked. */
export function webhookRig(
  t: TestDb,
  clock: TestClock,
  receivers: Receiver[],
  dns?: Record<string, string[]>,
) {
  const testSeams = {
    resolver: () => ({
      resolve4: async (host: string) => dns?.[host] ?? [],
      resolve6: async () => [],
      cancel: () => {},
    }),
  };
  const secrets = new InMemorySecretStore();
  const mailer = new OutboxMailer();
  const identityKeys = testKeys();
  const logs: string[] = [];
  const logger = createLogger({ clock, destination: { write: (l: string) => logs.push(l) } as never });
  const { registry } = buildRuntime(clock);
  const catalogue = buildPermissionCatalogue();
  registerWebhookDelivery(registry, {
    clock,
    catalogue,
    sender: {
      egress: createWebhookEgress({
        clock,
        localReceivers: receivers.map((r) => r.origin),
        ...(dns ? { testSeams } : {}),
      }),
      secrets,
    },
    alert: webhookDeliveryAlert(logger, new MetricsRegistry()),
    mailer,
    keys: identityKeys,
  });
  // as `startWorkers` makes them; only pool c is used with its real size, the others are not what these tests are about
  const pool = (letter: Pool, more: { concurrency?: number; pollMs?: number } = {}) =>
    new WorkerPool(t.db, registry, clock, {
      pool: letter,
      workerId: uuidv7(),
      concurrency: letter === 'c' ? POOL_CONCURRENCY.c : 8,
      ...(TENANT_CAP[letter] ? { inflightCapPerTenant: TENANT_CAP[letter] } : {}),
      ...more,
    });
  const pools = { b: pool('b'), c: pool('c'), d: pool('d') };
  let seq = 0;

  const contactCtx = (tx: TenantTx, tenant: Tenant): ContactCtx => ({
    tx,
    clock,
    registry,
    actor: { actorType: 'membership', actorId: tenant.adminMembershipId as string, correlationId: uuidv7() },
    origin: 'user',
  });
  const rig = {
    secrets,
    mailer,
    identityKeys,
    logs,
    registry,
    pool,
    async side(permissions = ['changes.view', 'contacts.view'], made?: Tenant) {
      const tenant = made ?? (await makeTenant(t.db, `Hooks ${++seq} ${uuidv7().slice(-6)}`, 'AE'));
      const client = await registerClient(t.db, tenant, { permissions });
      const contactId = await rig.contact(tenant);
      await rig.number(tenant); // before any endpoint exists: no delivery for it
      return { tenant, client, contactId };
    },
    contact: (tenant: Tenant, locationId?: string) =>
      t.db.withTenant(tenant.tenantId, async (tx) => {
        const c = await createContact(contactCtx(tx, tenant), {
          name: `Person ${++seq}`,
          ...(locationId ? { locationId } : {}),
        });
        return c.id;
      }),
    /** `n` changes of one record, numbered and handed out; nothing is sent yet */
    async change(
      s: { tenant: Tenant; contactId: string },
      n = 1,
      more: Partial<Parameters<typeof recordChanges>[3][number]> = {},
    ) {
      await t.db.withTenant(s.tenant.tenantId, (tx) =>
        recordChanges(
          tx,
          registry,
          clock,
          Array.from({ length: n }, (_, i) => ({
            entityType: 'contact' as const,
            entityId: s.contactId,
            entityVersion: i + 2,
            op: 'updated' as const,
            origin: 'user' as const,
            ...more,
          })),
          uuidv7(),
        ),
      );
      await rig.number(s.tenant);
    },
    /** until every entry has its number: a transaction of another test file, on the same server, can hold that up for a moment */
    async number(tenant: Tenant) {
      for (let i = 0; i < 400; i++) {
        await rig.drain('b');
        const [left] = await rig.q<{ n: number }>(
          tenant,
          sql`select count(*)::int as n from platform.change_entry where seq is null`,
        );
        if (left?.n === 0) return;
        await new Promise((r) => setTimeout(r, 25));
        await rig.q(
          tenant,
          sql`update platform.work_item set not_before = ${clock.now()} where kind = ${FEED_SEQUENCE_KIND} and state = 'ready'`,
        );
      }
      throw new Error('entries are still waiting for a number');
    },
    /** claims until nothing is due at the clock's time */
    async drain(letter: 'b' | 'c' | 'd') {
      for (let i = 0; i < 100; i++) if ((await pools[letter].runOnce()).length === 0) return;
      throw new Error(`pool ${letter} never came to rest`);
    },
    ...endpointsOf(t, clock, secrets),
  };
  return rig;
}

function endpointsOf(t: TestDb, clock: TestClock, secrets: InMemorySecretStore) {
  const q = async <R>(tenant: Tenant, build: ReturnType<typeof sql<R>>) =>
    (await t.db.withTenant(tenant.tenantId, (tx) => build.execute(tx.db))).rows;
  const addKey = async (tenant: Tenant, endpointId: string, retireAt: Date | null = null) => {
    const key = newWebhookKey('v2a');
    const ref = newSecretRef('webhook_key');
    await secrets.putAt(tenant.tenantId, ref, key.signingKey);
    await q(
      tenant,
      sql`insert into platform.webhook_key (id, endpoint_id, signature_scheme, secret_ref, public_key, created_at, retire_at)
          values (${uuidv7()}, ${endpointId}, 'v2a', ${ref}, ${key.publicKey}, ${clock.now()}, ${retireAt})`,
    );
    return { ref, publicKey: key.publicKey as string };
  };
  return {
    q,
    addKey,
    /** as the routes save one: subscribed to created, updated, merged and erased Contacts */
    async endpoint(s: { tenant: Tenant; client: Client }, receiver: Receiver) {
      const id = uuidv7();
      await q(
        s.tenant,
        sql`insert into platform.webhook_endpoint
              (id, service_client_id, name, url, host, signature_scheme, state_changed_at, created_at, updated_at)
            values (${id}, ${s.client.id}, 'n', ${receiver.url}, '127.0.0.1', 'v2a', ${clock.now()}, ${clock.now()}, ${clock.now()})`,
      );
      await q(
        s.tenant,
        sql`insert into platform.webhook_subscription (endpoint_id, resource_type, change_type)
            select ${id}, 'contact', c from unnest(array['created', 'updated', 'merged', 'erased']) c`,
      );
      return { id, ...(await addKey(s.tenant, id)) };
    },
    health: async (tenant: Tenant, id: string) => {
      const rows = await q<{ state: string; failures: number; slow_until: Date | null }>(
        tenant,
        sql`select state, consecutive_failures as failures, slow_until from platform.webhook_endpoint where id = ${id}`,
      );
      return rows[0];
    },
    deliveries: (tenant: Tenant, id: string) =>
      q<{
        id: string;
        state: string;
        attempts: number;
        status: number | null;
        error: string | null;
        next: Date;
      }>(
        tenant,
        // in the order of the feed
        sql`select d.id, d.state, d.attempts, d.last_status as status, d.last_error as error, d.next_attempt_at as next
              from platform.webhook_delivery d left join platform.change_entry c on c.id = d.change_entry_id
             where d.endpoint_id = ${id} order by c.seq, d.id`,
      ),
  };
}
