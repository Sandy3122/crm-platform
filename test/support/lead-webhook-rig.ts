// Shared rig for the M16-05 part 05b tests (the public route `POST /v1/public/lead-sources/{id}` and the processing of what it
// stores). Written from the approved plan (the three sections on top win) before the code; synthetic data only.
//
// One API server with the new public route and a real worker (the composed runtime). A business gets its sources through the
// REAL part-05a commands (reserve a key, store its secret, create the source, change it), so a delivery meets the same rows the
// staff routes of part 05c will make. The field map is written as the owner role (the store of part 05c does not exist yet).
//
// Names the rig ASSUMES from the plan (all of them are in this file, so a different name is a one-line change):
//   src/modules/integration/lead-source-public-route.ts  exports `registerPublicLeadSourceRoutes(app, deps)` with
//     deps = { db, log, clock, registry, limiter, metrics, secrets }     (`secrets` is the store; the 5-minute cache wraps it inside)
// Secret-looking values are made at run time (newWebhookKey), never written in the source, so the secret scanner stays quiet.
import { createHmac, randomBytes } from 'node:crypto';
import type { Client } from 'pg';
import { buildPermissionCatalogue, composeRuntime } from '../../src/app/compose.ts';
import { findContactsByPoint, getContact } from '../../src/modules/contact/index.ts';
import { listInquiriesOfContact } from '../../src/modules/inquiry/index.ts';
import { TestClock } from '../../src/platform/clock/index.ts';
import type { Database } from '../../src/platform/db/index.ts';
import { RateLimiter } from '../../src/platform/http/rate-limit.ts';
import { uuidv7 } from '../../src/platform/ids.ts';
import {
  changeLeadSource,
  createLeadSource,
  lockLeadSource,
  rotateLeadSourceKey,
} from '../../src/platform/inbound/lead-sources.ts';
import { createLogger, MetricsRegistry } from '../../src/platform/log/index.ts';
import {
  InMemorySecretStore,
  newSecretRef,
  SecretError,
  type SecretRef,
} from '../../src/platform/secrets/index.ts';
import { reserveKey } from '../../src/platform/webhooks/index.ts';
import { newWebhookKey, WEBHOOK_KEY_PURPOSE } from '../../src/platform/webhooks/keys.ts';
import { WorkerPool } from '../../src/platform/work/index.ts';
import { type ApiHarness, type Captured, capture, startApi } from './api.ts';
import { createTestDb, makeTenant, type TestDb } from './db.ts';
import { insertText } from './lead-source.ts';
import { recordLog } from './telemetry-capture.ts';

export type Tenant = Awaited<ReturnType<typeof makeTenant>>;
// biome-ignore lint/suspicious/noExplicitAny: loose JSON
export type Json = any;

export const HOUR = 3_600_000;
export const DAY = 24 * HOUR;
export const SIZE_LIMIT = 64 * 1024;

let phoneSeq = 0;
/** A fresh synthetic phone (the reserved test range the other API tests use). */
export const phoneAE = (): string => `+9715002${String(++phoneSeq).padStart(5, '0')}`;
let idSeq = 0;
/** A fresh vendor id for the chosen id field. */
export const eventId = (): string =>
  `evt_${String(++idSeq).padStart(5, '0')}_${randomBytes(4).toString('hex')}`;

/** The secret store of the rig: the real in-memory store that can be made to not answer (a store that is down throws, it never says "not found"). */
export class SwitchableSecrets extends InMemorySecretStore {
  down = false;
  reveals = 0;
  override async reveal(ref: SecretRef): Promise<string> {
    if (this.down) throw new Error('secret store did not answer');
    this.reveals += 1;
    return super.reveal(ref);
  }
}
export { SecretError };

export interface PoolStats {
  calls: number;
  inFlight: number;
  /** the most calls that were started and not yet finished at the same moment */
  max: number;
}
const newStats = (): PoolStats => ({ calls: 0, inFlight: 0, max: 0 });
export interface Stats {
  router: PoolStats;
  /** every tenant call of the route */
  tenant: PoolStats;
  /** the same, by tenant id */
  byTenant: Record<string, PoolStats>;
}

/** The route's own handle on the database: the same database, with every withRouter and withTenant call counted. */
function counted(db: Database, stats: Stats): Database {
  const wrap =
    (name: 'withRouter' | 'withTenant', st: (args: unknown[]) => PoolStats[]) =>
    (...args: unknown[]) => {
      const xs = st(args);
      for (const x of xs) {
        x.calls += 1;
        x.inFlight += 1;
        x.max = Math.max(x.max, x.inFlight);
      }
      return (db[name] as (...a: unknown[]) => Promise<unknown>).apply(db, args).finally(() => {
        for (const x of xs) x.inFlight -= 1;
      });
    };
  return new Proxy(db, {
    get(target, prop) {
      if (prop === 'withRouter') return wrap('withRouter', () => [stats.router]);
      if (prop === 'withTenant')
        return wrap('withTenant', (args) => {
          const id = String(args[0]);
          stats.byTenant[id] ??= newStats();
          return [stats.tenant, stats.byTenant[id] as PoolStats];
        });
      const v = Reflect.get(target, prop, target);
      return typeof v === 'function' ? v.bind(target) : v;
    },
  });
}

export interface SourceOptions {
  name?: string;
  status?: 'testing' | 'active' | 'paused';
  /** the path of the chosen id field */
  idPath?: string;
  category?: 'website' | 'referral' | 'other';
  /** deliveries per minute of the source */
  rate?: number;
  /** map the usual paths (default true) */
  mapped?: boolean;
}

export interface Source {
  tenant: Tenant;
  id: string;
  publicId: string;
  locationId: string;
  keyId: string;
  /** the first secret, as the tool is told it */
  secret: string;
}

export interface DeliverOptions {
  /** how the tool proves itself; default `header` (X-Webhook-Secret) */
  auth?: 'header' | 'bearer' | 'signed' | 'none';
  /** override the secret the tool sends (null: none) */
  secret?: string | null;
  /** override the content type (null: none). Default application/json */
  contentType?: string | null;
  ip?: string;
  /** signed: the webhook-id and the time the tool puts on the message */
  webhookId?: string;
  at?: Date;
  /** signed: a signature header the rig puts on top of whatever the auth is (a bad one) */
  badSignature?: boolean;
  headers?: Record<string, string>;
  /** the id in the address, when it is not the source's */
  publicId?: string;
}

export interface LeadWebhookRig {
  t: TestDb;
  clock: TestClock;
  api: ApiHarness;
  runtime: ReturnType<typeof composeRuntime>;
  pool: WorkerPool;
  metrics: MetricsRegistry;
  logLines: string[];
  secrets: SwitchableSecrets;
  A: Tenant;
  B: Tenant;
  /** a source of a business, with its first secret (made by the real commands) */
  addSource(tenant: Tenant, o?: SourceOptions): Promise<Source>;
  /** a new secret, as the staff route rotates it: the new one works at once, the old one 24 hours more */
  rotate(source: Source): Promise<string>;
  /** the usual paths of a tool's body, mapped (phone, name, e-mail, nested and flat) */
  mapUsual(source: Source): Promise<void>;
  /** POST /v1/public/lead-sources/{public id} */
  deliver(source: Source, body: Json | string | Buffer, o?: DeliverOptions): Promise<Captured>;
  /** the message headers a tool that signs puts on the exact bytes */
  signed(secret: string, body: Buffer | string, id: string, at: Date): Record<string, string>;
  drain(): Promise<void>;
  /** several rounds of "time passes, the worker runs" (retries, back-off) */
  settle(rounds?: number, stepMs?: number): Promise<void>;
  leadsOf(tenant: Tenant, phone: string): Promise<string[]>;
  firstTouchCategory(tenant: Tenant, phone: string): Promise<string | undefined>;
  locationOf(tenant: Tenant, phone: string): Promise<string | undefined>;
  /** the name of the contact with this phone */
  contactNameOf(tenant: Tenant, phone: string): Promise<string | undefined>;
  /** what the ROUTE asked of the database pools (counted at the route's own database handle): calls, and how many were open at once */
  stats: Stats;
  resetStats(): void;
  /** the stored entries of a source (as the owner role) */
  inbox(source: Source): Promise<
    {
      id: string;
      system: string;
      vendor_event_id: string;
      event_type: string;
      processed: boolean;
      lead_outcome: string | null;
      source: string;
    }[]
  >;
  /** the tables a delivery may write, for "refused, so nothing stored" */
  counts(): Promise<{ inbox: number; bodies: number; work: number }>;
  /** the bytes of the stored raw bodies of one business */
  rawBodies(
    tenant: Tenant,
  ): Promise<{ inbox_id: string; raw_body: Buffer | null; content_type: string | null }[]>;
  sourceRow(source: Source): Promise<Record<string, unknown>>;
  /** the planted strings that are in the text of the rows of the tables given, by table */
  scan(tables: string[], needles: string[]): Promise<Record<string, number>>;
  pg(): Promise<Client>;
  stop(): Promise<void>;
}

const toBytes = (body: Json | string | Buffer): Buffer =>
  Buffer.isBuffer(body) ? body : Buffer.from(typeof body === 'string' ? body : JSON.stringify(body));

/** The Standard Webhooks v1 headers: HMAC-SHA256 over `id.seconds.body` with the secret's bytes (the part after `whsec_`, base64). */
export function signedHeaders(
  secret: string,
  body: Buffer | string,
  id: string,
  at: Date,
): Record<string, string> {
  const seconds = Math.floor(at.getTime() / 1000);
  const key = Buffer.from(secret.slice('whsec_'.length), 'base64');
  const mac = createHmac('sha256', key)
    .update(`${id}.${seconds}.`)
    .update(typeof body === 'string' ? Buffer.from(body) : body)
    .digest('base64');
  return { 'webhook-id': id, 'webhook-timestamp': String(seconds), 'webhook-signature': `v1,${mac}` };
}

export async function startLeadWebhookRig(
  opts: { limiter?: (clock: TestClock) => RateLimiter; start?: string } = {},
): Promise<LeadWebhookRig> {
  const { registerPublicLeadSourceRoutes } = await import(
    '../../src/modules/integration/lead-source-public-route.ts'
  );
  const t = await createTestDb();
  const clock = new TestClock(opts.start ?? '2026-12-24T10:00:00Z');
  const runtime = composeRuntime(t.db, clock);
  const metrics = new MetricsRegistry();
  const logLines: string[] = [];
  const sink = (line: string) => {
    logLines.push(line);
    recordLog(line);
    return true;
  };
  const log = createLogger({ clock, destination: { write: sink } as never }).with({
    tenantId: 'platform',
    correlationId: 'lead-webhook-test',
  });
  const cfg = {
    copies: 1,
    partnerPerMinute: 100_000,
    clientShare: 0.5,
    uiPerMinute: 100_000,
    preAuthPerMinute: 100_000,
  };
  const limiter = opts.limiter
    ? opts.limiter(clock)
    : new RateLimiter(clock, { ...cfg, partnerPerMinute: 600, uiPerMinute: 6_000, preAuthPerMinute: 60_000 });
  const secrets = new SwitchableSecrets();
  const stats: Stats = { router: newStats(), tenant: newStats(), byTenant: {} };
  const api = await startApi(t.db, clock, {
    registry: runtime.registry,
    permissions: buildPermissionCatalogue(),
    rateLimit: cfg,
    trustProxyHops: 1,
    logSink: sink,
    configure: (s) => {
      registerPublicLeadSourceRoutes(s.app, {
        db: counted(t.db, stats),
        log,
        clock,
        registry: runtime.registry,
        limiter,
        metrics,
        secrets,
      } as never);
    },
  });
  const A = await makeTenant(t.db, 'Lead Webhook A', 'AE');
  const B = await makeTenant(t.db, 'Lead Webhook B', 'AE');
  const pool = new WorkerPool(t.db, runtime.registry, clock, {
    pool: 'b',
    workerId: 'm16-05b',
    concurrency: 1,
    random: () => 0,
  });
  const clients: Client[] = [];
  const deps = { clock, registry: runtime.registry };
  let ipSeq = 0;
  const freshIp = () => `100.64.${Math.floor(++ipSeq / 250) % 250}.${(ipSeq % 250) + 1}`;

  async function reservedKey(tenant: Tenant) {
    const key = newWebhookKey('v1');
    const ref = newSecretRef(WEBHOOK_KEY_PURPOSE);
    const id = await t.db.withTenant(tenant.tenantId, (tx) =>
      reserveKey(tx, deps, { scheme: 'v1', ref, publicKey: null }, uuidv7()),
    );
    await secrets.putAt(tenant.tenantId, ref, key.signingKey);
    return { id, secret: key.signingKey };
  }
  const actor = () => ({ kind: 'service_client' as const, id: uuidv7(), correlationId: uuidv7() });

  const rig: LeadWebhookRig = {
    t,
    clock,
    api,
    runtime,
    pool,
    metrics,
    logLines,
    secrets,
    stats,
    resetStats() {
      stats.router = newStats();
      stats.tenant = newStats();
      stats.byTenant = {};
    },
    A,
    B,
    async addSource(tenant, o = {}) {
      const k = await reservedKey(tenant);
      const locationId = tenant.locationIds[0] as string;
      const made = await t.db.withTenant(tenant.tenantId, (tx) =>
        createLeadSource(tx, deps, actor(), {
          name: o.name ?? `Synthetic tool ${++idSeq}`,
          locationId,
          keyId: k.id,
          ...(o.category ? { sourceCategory: o.category } : {}),
          ...(o.idPath ? { idPath: o.idPath } : {}),
          ...(o.rate ? { rateLimitPerMinute: o.rate } : {}),
        }),
      );
      const status = o.status ?? 'active';
      if (status !== 'testing')
        await t.db.withTenant(tenant.tenantId, async (tx) => {
          const cur = await lockLeadSource(tx, made.id, clock.now());
          if (cur) await changeLeadSource(tx, deps, actor(), cur, { status });
        });
      const source: Source = {
        tenant,
        id: made.id,
        publicId: made.public_id,
        locationId,
        keyId: k.id,
        secret: k.secret,
      };
      if (o.mapped !== false) await rig.mapUsual(source);
      return source;
    },
    async rotate(source) {
      const k = await reservedKey(source.tenant);
      await t.db.withTenant(source.tenant.tenantId, (tx) =>
        rotateLeadSourceKey(tx, deps, actor(), source.id, k.id),
      );
      return k.secret;
    },
    async mapUsual(source) {
      const c = await rig.pg();
      const rows: [string, string, Record<string, string>][] = [
        ['contact.phone', 'contact', { field: 'phone' }],
        ['contact.name', 'contact', { field: 'full_name' }],
        ['contact.email', 'contact', { field: 'email' }],
        ['phone', 'contact', { field: 'phone' }],
        ['name', 'contact', { field: 'full_name' }],
        ['email', 'contact', { field: 'email' }],
      ];
      for (const [fieldKey, kind, target] of rows)
        await c.query(
          insertText('inbound.form_field_map', {
            tenant_id: source.tenant.tenantId,
            id: uuidv7(),
            lead_source_id: source.id,
            form_id: source.id,
            field_key: fieldKey,
            kind,
            target,
          }),
        );
    },
    signed: signedHeaders,
    async deliver(source, body, o = {}) {
      const bytes = toBytes(body);
      const secret = o.secret === undefined ? source.secret : o.secret;
      const headers: Record<string, string> = { 'x-forwarded-for': o.ip ?? freshIp() };
      if (o.contentType !== null) headers['content-type'] = o.contentType ?? 'application/json';
      const auth = o.auth ?? 'header';
      if (secret !== null && auth === 'header') headers['x-webhook-secret'] = secret;
      if (secret !== null && auth === 'bearer') headers.authorization = `Bearer ${secret}`;
      if (secret !== null && auth === 'signed')
        Object.assign(headers, signedHeaders(secret, bytes, o.webhookId ?? uuidv7(), o.at ?? clock.now()));
      if (o.badSignature)
        Object.assign(headers, {
          'webhook-id': o.webhookId ?? uuidv7(),
          'webhook-timestamp': String(Math.floor((o.at ?? clock.now()).getTime() / 1000)),
          'webhook-signature': `v1,${randomBytes(32).toString('base64')}`,
        });
      Object.assign(headers, o.headers);
      return capture(
        `${api.base}/v1/public/lead-sources/${encodeURIComponent(o.publicId ?? source.publicId)}`,
        {
          method: 'POST',
          headers,
          body: new Uint8Array(bytes),
        },
      );
    },
    async drain() {
      for (let i = 0; i < 600; i += 1) if ((await pool.runOnce()).length === 0) return;
    },
    async settle(rounds = 14, stepMs = 20 * 60_000) {
      for (let i = 0; i < rounds; i += 1) {
        await rig.drain();
        clock.advance(stepMs);
      }
      await rig.drain();
    },
    async leadsOf(tenant, phone) {
      return t.db.withTenant(tenant.tenantId, async (tx) => {
        const ids: string[] = [];
        for (const contactId of await findContactsByPoint(tx, { kind: 'phone', value: phone }))
          for (const i of await listInquiriesOfContact(tx, contactId)) ids.push(i.id);
        return ids;
      });
    },
    async firstTouchCategory(tenant, phone) {
      return t.db.withTenant(tenant.tenantId, async (tx) => {
        const [contactId] = await findContactsByPoint(tx, { kind: 'phone', value: phone });
        if (contactId === undefined) return undefined;
        return (await listInquiriesOfContact(tx, contactId))[0]?.firstTouch.sourceCategory;
      });
    },
    async locationOf(tenant, phone) {
      return t.db.withTenant(tenant.tenantId, async (tx) => {
        const [contactId] = await findContactsByPoint(tx, { kind: 'phone', value: phone });
        if (contactId === undefined) return undefined;
        return (await listInquiriesOfContact(tx, contactId))[0]?.locationId;
      });
    },
    async contactNameOf(tenant, phone) {
      return t.db.withTenant(tenant.tenantId, async (tx) => {
        const [contactId] = await findContactsByPoint(tx, { kind: 'phone', value: phone });
        return contactId === undefined ? undefined : (await getContact(tx, contactId))?.name;
      });
    },
    async inbox(source) {
      const c = await rig.pg();
      return (
        await c.query(
          `select id, system, vendor_event_id, event_type, processed, lead_outcome, source
             from inbound.inbox where lead_source_id = $1 order by received_at, id`,
          [source.id],
        )
      ).rows;
    },
    async counts() {
      const c = await rig.pg();
      const n = async (table: string) =>
        Number((await c.query(`select count(*)::text as n from ${table}`)).rows[0].n);
      return {
        inbox: await n('inbound.inbox'),
        bodies: await n('inbound.hosted_submission'),
        work: await n('platform.work_item'),
      };
    },
    async rawBodies(tenant) {
      const c = await rig.pg();
      return (
        await c.query(
          'select inbox_id, raw_body, content_type from inbound.hosted_submission where tenant_id = $1 order by inbox_id',
          [tenant.tenantId],
        )
      ).rows;
    },
    async sourceRow(source) {
      const c = await rig.pg();
      return (
        await c.query('select * from inbound.lead_source where id = $1 and tenant_id = $2', [
          source.id,
          source.tenant.tenantId,
        ])
      ).rows[0];
    },
    async scan(tables, needles) {
      const c = await rig.pg();
      const hits: Record<string, number> = {};
      for (const name of tables) {
        const r = await c.query<{ n: string }>(
          `select count(*)::text as n from ${name} x where ${needles
            .map((_, i) => `strpos(lower(x::text), $${i + 1}) > 0`)
            .join(' or ')}`,
          needles.map((x) => x.toLowerCase()),
        );
        if (Number(r.rows[0]?.n) > 0) hits[name] = Number(r.rows[0]?.n);
      }
      return hits;
    },
    async pg() {
      const c = await t.raw('postgres');
      clients.push(c);
      return c;
    },
    async stop() {
      for (const c of clients) await c.end().catch(() => undefined);
      await api.stop();
      await t.dispose();
    },
  };
  return rig;
}

/** A tool's body: nested, with the contact under `contact`. */
export const toolBody = (over: Json = {}, phone: string = phoneAE()): Json => ({
  event: { id: eventId(), kind: 'form.completed' },
  contact: { name: 'Synthetic Tool Person', phone },
  ...over,
});

/** The planted markers of the privacy tests: made at run time, never written in the source. */
export const marker = (tag: string): string => `${tag}${randomBytes(5).toString('hex')}`;
