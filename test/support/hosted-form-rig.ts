// Shared rig for the M5-07 public hosted-form route tests (written before the code, from the task's criteria).
//
// The route is mounted the way the public Gallabox webhook route is: registered on the server's `app` before it listens,
// with its own dependencies and NO pipeline (no token, no session, no tenant in the request). The dependency shape the
// tests ASSUME for `registerPublicFormRoutes(app, deps)` (src/modules/integration/hosted-form-public-route.ts):
//
//   { db: Database, log: BoundLogger, clock: Clock, registry: WorkRegistry, limiter: RateLimiter, metrics: MetricsRegistry }
//
// The route module is loaded with a dynamic import, so a file that only needs the limiter can still run before it exists.
// Synthetic data only.
import { randomBytes } from 'node:crypto';
import { buildPermissionCatalogue, composeRuntime } from '../../src/app/compose.ts';
import { TestClock } from '../../src/platform/clock/index.ts';
import { RateLimiter } from '../../src/platform/http/rate-limit.ts';
import { HOSTED_FORM_ID, setFieldMapping } from '../../src/platform/inbound/form-map-store.ts';
import { createHostedForm } from '../../src/platform/inbound/index.ts';
import { createLogger, MetricsRegistry } from '../../src/platform/log/index.ts';
import type { Runtime } from '../../src/platform/runtime/index.ts';
import { WorkerPool } from '../../src/platform/work/index.ts';
import { type ApiHarness, type Captured, capture, startApi } from './api.ts';
import { createTestDb, makeTenant, type TestDb } from './db.ts';
import { recordLog } from './telemetry-capture.ts';

export type Tenant = Awaited<ReturnType<typeof makeTenant>>;
// biome-ignore lint/suspicious/noExplicitAny: loose JSON
export type Json = any;

export const ORIGIN_A = 'https://clinic-a.example.com';
export const ORIGIN_B = 'https://clinic-b.example.com';

export interface FormOptions {
  origins: string[];
  /** per form and per source per minute; high by default so a fixture's own requests never trip them */
  perForm?: number;
  perSource?: number;
}

export interface Rig {
  t: TestDb;
  clock: TestClock;
  api: ApiHarness;
  runtime: Runtime;
  pool: WorkerPool;
  limiter: RateLimiter;
  metrics: MetricsRegistry;
  /** every log line of the server and of the route's own logger */
  logLines: string[];
  A: Tenant;
  B: Tenant;
  stop(): Promise<void>;
  makeForm(tenant: Tenant, o: FormOptions): Promise<{ id: string; key: string }>;
  /** a form whose key is also used by another tenant's form (the ambiguity the router read must refuse) */
  makeFormWithKey(tenant: Tenant, key: string, o: FormOptions): Promise<string>;
  disable(tenant: Tenant, formId: string): Promise<void>;
  mapPhone(tenant: Tenant, formId: string, fieldKey: string): Promise<void>;
  /** POST /v1/public/forms/:key/submissions */
  send(key: string, body: Json, o?: { origin?: string; ip?: string }): Promise<Captured>;
  preflight(key: string, origin?: string): Promise<Captured>;
  drain(): Promise<void>;
  inbox(tenant: Tenant): Promise<
    {
      id: string;
      vendor_event_id: string;
      hosted_form_id: string | null;
      system: string;
      source: string;
      event_type: string;
      processed: boolean;
      payload: unknown;
    }[]
  >;
  answerRows(tenant: Tenant): Promise<{ inbox_id: string; answers: unknown }[]>;
  workItems(tenant: Tenant): Promise<{ id: string; kind: string; ref_id: string | null }[]>;
  /** what the route may store, for "refused and stored nothing" */
  counts(): Promise<Record<string, number>>;
}

const pathOf = (key: string) => `/v1/public/forms/${encodeURIComponent(key)}/submissions`;

let phoneSeq = 0;
/** A fresh synthetic phone in each tenant's country (the reserved test ranges the other API tests use). */
export const phoneAE = (): string => `+971500001${String(++phoneSeq).padStart(3, '0')}`;
export const phoneIN = (): string => `+91980001${String(++phoneSeq).padStart(4, '0')}`;
let subSeq = 0;
export const sid = (): string => `sub_${String(++subSeq).padStart(6, '0')}_${randomBytes(4).toString('hex')}`;

/** A body in the hosted-form contract (readHostedSubmission): id, fill time, honeypot, fields, boxes. */
export const goodBody = (over: Json = {}, phone: string = phoneAE()): Json => ({
  submission_id: sid(),
  elapsed_ms: 8_200,
  website: '',
  fields: { full_name: 'Synthetic Person Alpha', phone },
  consents: {},
  ...over,
});

export const header = (r: Captured, name: string): string | undefined =>
  r.headers.find(([k]) => k === name.toLowerCase())?.[1];
export const corsHeaders = (r: Captured): [string, string][] =>
  r.headers.filter(([k]) => k.startsWith('access-control-'));
export const varyTokens = (r: Captured): string[] =>
  (header(r, 'vary') ?? '').split(',').map((s) => s.trim().toLowerCase());

export async function startRig(
  opts: { makeLimiter?: (clock: TestClock, base: RateLimiter) => RateLimiter } = {},
): Promise<Rig> {
  const { registerPublicFormRoutes } = await import(
    '../../src/modules/integration/hosted-form-public-route.ts'
  );
  const t = await createTestDb();
  const clock = new TestClock('2026-11-26T10:00:00Z');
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
    correlationId: 'hosted-form-test',
  });
  const base = new RateLimiter(clock, {
    copies: 1,
    partnerPerMinute: 60,
    clientShare: 0.5,
    uiPerMinute: 600,
    preAuthPerMinute: 6_000,
  });
  const limiter = opts.makeLimiter ? opts.makeLimiter(clock, base) : base;
  const api = await startApi(t.db, clock, {
    registry: runtime.registry,
    permissions: buildPermissionCatalogue(),
    trustProxyHops: 1,
    logSink: (l) => logLines.push(l),
    configure: (s) =>
      registerPublicFormRoutes(s.app, { db: t.db, log, clock, registry: runtime.registry, limiter, metrics }),
  });
  const A = await makeTenant(t.db, 'Public Forms A', 'AE');
  const B = await makeTenant(t.db, 'Public Forms B', 'IN');
  const pool = new WorkerPool(t.db, runtime.registry, clock, {
    pool: 'b',
    workerId: 'm5-07',
    concurrency: 1,
  });

  const count = (tenant: Tenant, table: 'inbound.inbox' | 'inbound.hosted_submission') =>
    t.db.withTenant(tenant.tenantId, async (tx) =>
      Number(
        (
          await tx.db
            .selectFrom(table)
            .select((e) => e.fn.countAll().as('n'))
            .executeTakeFirstOrThrow()
        ).n,
      ),
    );

  const rig: Rig = {
    t,
    clock,
    api,
    runtime,
    pool,
    limiter,
    metrics,
    logLines,
    A,
    B,
    async stop() {
      await api.stop();
      await t.dispose();
    },
    async makeForm(tenant, o) {
      const key = randomBytes(24).toString('base64url');
      return { id: await rig.makeFormWithKey(tenant, key, o), key };
    },
    makeFormWithKey: (tenant, key, o) =>
      t.db.withTenant(tenant.tenantId, (tx) =>
        createHostedForm(tx, {
          formKey: key,
          allowedOrigins: o.origins,
          rateLimitPerMinute: o.perForm ?? 10_000,
          rateLimitPerSourcePerMinute: o.perSource ?? 1_000,
        }),
      ),
    disable: (tenant, formId) =>
      t.db.withTenant(tenant.tenantId, async (tx) => {
        await tx.db
          .updateTable('inbound.hosted_form')
          .set({ status: 'disabled' })
          .where('id', '=', formId)
          .execute();
      }),
    mapPhone: (tenant, formId, fieldKey) =>
      t.db.withTenant(tenant.tenantId, (tx) =>
        setFieldMapping(
          tx,
          { hostedFormId: formId },
          HOSTED_FORM_ID,
          fieldKey,
          { kind: 'contact', field: 'phone' },
          clock.now(),
        ),
      ),
    send: (key, body, o = {}) =>
      capture(`${api.base}${pathOf(key)}`, {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          ...(o.origin ? { origin: o.origin } : {}),
          ...(o.ip ? { 'x-forwarded-for': o.ip } : {}),
        },
        body: typeof body === 'string' ? body : JSON.stringify(body),
      }),
    preflight: (key, origin) =>
      capture(`${api.base}${pathOf(key)}`, {
        method: 'OPTIONS',
        headers: {
          ...(origin ? { origin } : {}),
          'access-control-request-method': 'POST',
          'access-control-request-headers': 'content-type',
        },
      }),
    async drain() {
      for (let i = 0; i < 50; i += 1) if ((await pool.runOnce()).length === 0) return;
    },
    inbox: (tenant) =>
      t.db.withTenant(tenant.tenantId, (tx) =>
        tx.db
          .selectFrom('inbound.inbox')
          .select([
            'id',
            'vendor_event_id',
            'hosted_form_id',
            'system',
            'source',
            'event_type',
            'processed',
            'payload',
          ])
          .execute(),
      ),
    answerRows: (tenant) =>
      t.db.withTenant(tenant.tenantId, (tx) =>
        tx.db.selectFrom('inbound.hosted_submission').select(['inbox_id', 'answers']).execute(),
      ),
    workItems: (tenant) =>
      t.db.withTenant(tenant.tenantId, (tx) =>
        tx.db
          .selectFrom('platform.work_item')
          .select(['id', 'kind', 'ref_id'])
          .where('kind', '=', 'inbound.process_inbox')
          .execute(),
      ),
    async counts() {
      return {
        inboxA: await count(A, 'inbound.inbox'),
        inboxB: await count(B, 'inbound.inbox'),
        answersA: await count(A, 'inbound.hosted_submission'),
        answersB: await count(B, 'inbound.hosted_submission'),
        workA: (await rig.workItems(A)).length,
        workB: (await rig.workItems(B)).length,
      };
    },
  };
  return rig;
}
