// Shared rig for the M16-04a tests (the tracking settings route and the visit on both form routes). Written from the task's
// criteria and the approved plan, before the code; synthetic data only.
//
// One API server with three routes: the public hosted form, `POST /v1/form-submissions`, and the new public settings route
// `GET /v1/public/websites/:key/tracking`. A real worker (the composed runtime) turns entries into leads.
//
// Names the rig ASSUMES from the plan (every one is in this file only, so a different name is a one-line change):
//   src/modules/integration/website-public-route.ts  exports `registerPublicWebsiteRoutes(app, deps)` with
//     deps = { db, log, clock, limiter, metrics, trackingNames }
//     `trackingNames(tx)` answers `{ values: string[]; clicks: string[] }` (the kept names), given by compose.ts
//   `registerFormSubmissionRoute(app, pipeline, { clock, registry, metrics })`: `metrics` is the only new dependency
import { randomBytes } from 'node:crypto';
import type { Client } from 'pg';
import { buildPermissionCatalogue, composeRuntime } from '../../src/app/compose.ts';
import { findContactsByPoint } from '../../src/modules/contact/index.ts';
import { listInquiriesOfContact } from '../../src/modules/inquiry/index.ts';
import { keptTrackingNames, loadTracking } from '../../src/modules/inquiry/tracking.ts';
import { registerFormSubmissionRoute } from '../../src/modules/integration/index.ts';
import { TestClock } from '../../src/platform/clock/index.ts';
import { sql, type TenantTx } from '../../src/platform/db/index.ts';
import { RateLimiter } from '../../src/platform/http/rate-limit.ts';
import { uuidv7 } from '../../src/platform/ids.ts';
import { HOSTED_FORM_ID, setFieldMapping } from '../../src/platform/inbound/form-map-store.ts';
import { createHostedForm } from '../../src/platform/inbound/index.ts';
import { addWebsite, type ConsentMode, type WebsiteView } from '../../src/platform/inbound/websites.ts';
import { createLogger, MetricsRegistry } from '../../src/platform/log/index.ts';
import { WorkerPool } from '../../src/platform/work/index.ts';
import { type ApiHarness, type Captured, capture, makeServiceClient, startApi } from './api.ts';
import { createTestDb, makeTenant, type TestDb } from './db.ts';
import { ORIGIN_A, ORIGIN_B, phoneAE, sid } from './hosted-form-rig.ts';
import { recordLog } from './telemetry-capture.ts';

export { ORIGIN_A, ORIGIN_B, phoneAE, sid };
export type Tenant = Awaited<ReturnType<typeof makeTenant>>;
// biome-ignore lint/suspicious/noExplicitAny: loose JSON
export type Json = any;

export const BODY_LIMIT_PUBLIC = 64 * 1024;
export const BODY_LIMIT_API = 48 * 1024;

export interface TrackingRig {
  t: TestDb;
  clock: TestClock;
  api: ApiHarness;
  runtime: ReturnType<typeof composeRuntime>;
  pool: WorkerPool;
  metrics: MetricsRegistry;
  logLines: string[];
  A: Tenant;
  B: Tenant;
  tokenA: string;
  tokenB: string;
  /** a new website of a business, with a key made by the platform */
  addSite(
    tenant: Tenant,
    o?: { origins?: string[]; consent?: ConsentMode; name?: string },
  ): Promise<WebsiteView>;
  /** a hosted form of a business (the phone and e-mail are found by their usual names) */
  addForm(tenant: Tenant, origins?: string[]): Promise<{ id: string; key: string }>;
  mapField(tenant: Tenant, formId: string, key: string, field: 'phone'): Promise<void>;
  /** GET /v1/public/websites/:key/tracking */
  tracking(
    key: string,
    o?: { origin?: string; ip?: string; referer?: string; cookie?: string },
  ): Promise<Captured>;
  /** POST /v1/public/forms/:key/submissions with a body given as an object or as exact JSON text */
  sendPublic(
    key: string,
    body: Json | string,
    o?: { origin?: string; ip?: string; referer?: string },
  ): Promise<Captured>;
  /** POST /v1/form-submissions with a service client's token */
  sendApi(tenant: 'A' | 'B', body: Json | string, idempotencyKey?: string): Promise<Captured>;
  /** run the worker until nothing is due (the clock does not move) */
  drain(): Promise<void>;
  leadOf(tenant: Tenant, phone: string): Promise<string | undefined>;
  /** every lead (inquiry) of the person with this phone */
  leadsOf(tenant: Tenant, phone: string): Promise<string[]>;
  /** the limiter of the settings route */
  limiter: RateLimiter;
  /** the tables a visit lands in, for one lead */
  visitOf(
    tenant: Tenant,
    inquiryId: string,
  ): Promise<{
    touches: { kind: string; visitor_id: string | null; page: string | null; referrer: string | null }[];
    values: { kind: string; name: string; value: string }[];
    identifier: Record<string, string | null> | undefined;
    other: { name: string; value: string }[];
  }>;
  inboxPayloads(tenant: Tenant): Promise<unknown[]>;
  unmapped(tenant: Tenant): Promise<{ field_key: string; raw_values: string[] }[]>;
  answerRows(tenant: Tenant): Promise<{ inbox_id: string; answers: Json }[]>;
  /** the planted strings that are in every text and json column of every table, by table (as the postgres role) */
  scan(needles: string[]): Promise<Record<string, number>>;
  /** a raw client of the postgres role (closed by stop) */
  pg(): Promise<Client>;
  stop(): Promise<void>;
}

const trackingCtx = (tx: TenantTx, clock: TestClock) => ({
  tx,
  clock,
  actor: { actorType: 'system' as const, actorId: null, correlationId: uuidv7() },
});

export { trackingCtx };

export async function startTrackingRig(
  opts: { limiter?: (clock: TestClock) => RateLimiter } = {},
): Promise<TrackingRig> {
  const { registerPublicFormRoutes } = await import(
    '../../src/modules/integration/hosted-form-public-route.ts'
  );
  const { registerPublicWebsiteRoutes } = await import(
    '../../src/modules/integration/website-public-route.ts'
  );
  const t = await createTestDb();
  const clock = new TestClock('2026-12-24T10:00:00Z');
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
    correlationId: 'tracking-test',
  });
  const cfg = {
    copies: 1,
    partnerPerMinute: 100_000,
    clientShare: 0.5,
    uiPerMinute: 100_000,
    preAuthPerMinute: 100_000,
  };
  const base = () =>
    new RateLimiter(clock, { ...cfg, partnerPerMinute: 60, uiPerMinute: 600, preAuthPerMinute: 6_000 });
  const limiter = opts.limiter ? opts.limiter(clock) : base();
  const api = await startApi(t.db, clock, {
    registry: runtime.registry,
    permissions: buildPermissionCatalogue(),
    rateLimit: cfg,
    trustProxyHops: 1,
    logSink: (l) => {
      logLines.push(l);
      recordLog(l);
    },
    configure: (s) => {
      registerPublicFormRoutes(s.app, {
        db: t.db,
        log,
        clock,
        registry: runtime.registry,
        limiter: base(),
        metrics,
      });
      registerFormSubmissionRoute(s.app, s.pipeline, { clock, registry: runtime.registry, metrics } as never);
      registerPublicWebsiteRoutes(s.app, {
        db: t.db,
        log,
        clock,
        limiter,
        metrics,
        trackingNames: (tx: TenantTx) => loadTracking(tx).then(keptTrackingNames),
      } as never);
    },
  });
  const A = await makeTenant(t.db, 'Tracking Routes A', 'AE');
  const B = await makeTenant(t.db, 'Tracking Routes B', 'IN');
  await makeServiceClient(t.db, A.tenantId, 'tracking-site-a', ['forms.submit']);
  await makeServiceClient(t.db, B.tenantId, 'tracking-site-b', ['forms.submit']);
  const tokenA = await api.token({ tenantId: A.tenantId, clientId: 'tracking-site-a' });
  const tokenB = await api.token({ tenantId: B.tenantId, clientId: 'tracking-site-b' });
  const pool = new WorkerPool(t.db, runtime.registry, clock, {
    pool: 'b',
    workerId: 'm16-04a',
    concurrency: 1,
  });
  const clients: Client[] = [];

  const rig: TrackingRig = {
    t,
    clock,
    api,
    runtime,
    pool,
    metrics,
    logLines,
    A,
    B,
    tokenA,
    tokenB,
    addSite: (tenant, o = {}) =>
      t.db.withTenant(tenant.tenantId, (tx) =>
        addWebsite(trackingCtx(tx, clock), {
          name: o.name ?? 'Synthetic Site',
          allowedOrigins: o.origins ?? [tenant === A ? ORIGIN_A : ORIGIN_B],
          ...(o.consent ? { consentMode: o.consent } : {}),
        }),
      ),
    async addForm(tenant, origins) {
      const key = randomBytes(24).toString('base64url');
      const id = await t.db.withTenant(tenant.tenantId, (tx) =>
        createHostedForm(tx, {
          formKey: key,
          allowedOrigins: origins ?? [tenant === A ? ORIGIN_A : ORIGIN_B],
          rateLimitPerMinute: 10_000,
          rateLimitPerSourcePerMinute: 10_000,
        }),
      );
      return { id, key };
    },
    mapField: (tenant, formId, key, field) =>
      t.db.withTenant(tenant.tenantId, (tx) =>
        setFieldMapping(
          tx,
          { hostedFormId: formId },
          HOSTED_FORM_ID,
          key,
          { kind: 'contact', field },
          clock.now(),
        ),
      ),
    tracking: (key, o = {}) =>
      capture(`${api.base}/v1/public/websites/${encodeURIComponent(key)}/tracking`, {
        method: 'GET',
        headers: {
          ...(o.origin ? { origin: o.origin } : {}),
          ...(o.ip ? { 'x-forwarded-for': o.ip } : {}),
          ...(o.referer ? { referer: o.referer } : {}),
          ...(o.cookie ? { cookie: o.cookie } : {}),
        },
      }),
    sendPublic: (key, body, o = {}) =>
      capture(`${api.base}/v1/public/forms/${encodeURIComponent(key)}/submissions`, {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          ...(o.origin ? { origin: o.origin } : {}),
          ...(o.ip ? { 'x-forwarded-for': o.ip } : {}),
          ...(o.referer ? { referer: o.referer } : {}),
        },
        body: typeof body === 'string' ? body : JSON.stringify(body),
      }),
    sendApi: (tenant, body, idempotencyKey) =>
      capture(`${api.base}/v1/form-submissions`, {
        method: 'POST',
        headers: {
          authorization: `Bearer ${tenant === 'A' ? tokenA : tokenB}`,
          'content-type': 'application/json',
          'idempotency-key': idempotencyKey ?? uuidv7(),
        },
        body: typeof body === 'string' ? body : JSON.stringify(body),
      }),
    async drain() {
      for (let i = 0; i < 50; i += 1) if ((await pool.runOnce()).length === 0) return;
    },
    async leadOf(tenant, phone) {
      return t.db.withTenant(tenant.tenantId, async (tx) => {
        const [contactId] = await findContactsByPoint(tx, { kind: 'phone', value: phone });
        if (contactId === undefined) return undefined;
        return (await listInquiriesOfContact(tx, contactId))[0]?.id;
      });
    },
    async leadsOf(tenant, phone) {
      return t.db.withTenant(tenant.tenantId, async (tx) => {
        const ids: string[] = [];
        for (const contactId of await findContactsByPoint(tx, { kind: 'phone', value: phone }))
          for (const i of await listInquiriesOfContact(tx, contactId)) ids.push(i.id);
        return ids;
      });
    },
    limiter,
    visitOf: (tenant, inquiryId) =>
      t.db.withTenant(tenant.tenantId, async (tx) => {
        const rows = async <R>(q: ReturnType<typeof sql>) => (await q.execute(tx.db)).rows as R[];
        return {
          touches: await rows(
            sql`select kind, visitor_id, page, referrer from inquiry.touch where inquiry_id = ${inquiryId} order by kind`,
          ),
          values: await rows(
            sql`select kind, name, value from inquiry.touch_value where inquiry_id = ${inquiryId} order by kind, name`,
          ),
          identifier: (
            await rows<Record<string, string | null>>(
              sql`select gclid, gbraid, wbraid, fbclid, fbc, fbp from inquiry.first_touch_identifier where inquiry_id = ${inquiryId}`,
            )
          )[0],
          other: await rows(
            sql`select name, value from inquiry.touch_click_id where inquiry_id = ${inquiryId} order by name`,
          ),
        };
      }),
    inboxPayloads: (tenant) =>
      t.db.withTenant(tenant.tenantId, async (tx) =>
        (await tx.db.selectFrom('inbound.inbox').select('payload').execute()).map((r) => r.payload),
      ),
    unmapped: (tenant) =>
      t.db.withTenant(
        tenant.tenantId,
        async (tx) =>
          (
            await sql`select field_key, raw_values from inbound.unmapped_answer order by field_key`.execute(
              tx.db,
            )
          ).rows as {
            field_key: string;
            raw_values: string[];
          }[],
      ),
    answerRows: (tenant) =>
      t.db.withTenant(tenant.tenantId, (tx) =>
        tx.db.selectFrom('inbound.hosted_submission').select(['inbox_id', 'answers']).execute(),
      ),
    async pg() {
      const c = await t.raw('postgres');
      clients.push(c);
      return c;
    },
    async scan(needles) {
      const c = await rig.pg();
      const tables = (
        await c.query<{ name: string }>(
          `select format('%I.%I', n.nspname, c.relname) as name
             from pg_class c join pg_namespace n on n.oid = c.relnamespace
            where c.relkind in ('r', 'p') and n.nspname not in ('pg_catalog', 'information_schema', 'pg_toast')
            order by 1`,
        )
      ).rows;
      const hits: Record<string, number> = {};
      for (const { name } of tables) {
        const r = await c.query<{ n: string }>(
          `select count(*)::text as n from ${name} x where ${needles
            .map((_, i) => `strpos(lower(x::text), $${i + 1}) > 0`)
            .join(' or ')}`,
          needles.map((n) => n.toLowerCase()),
        );
        if (Number(r.rows[0]?.n) > 0) hits[name] = Number(r.rows[0]?.n);
      }
      return hits;
    },
    async stop() {
      for (const c of clients) await c.end().catch(() => undefined);
      await api.stop();
      await t.dispose();
    },
  };
  return rig;
}

/** The same visit the script sends, in the wire shape of the plan (snake_case), with times relative to the rig's clock. */
export function goodVisit(clock: TestClock, over: Json = {}): Json {
  const ago = (ms: number) => new Date(clock.now().getTime() - ms).toISOString();
  return {
    visitor_id: 'v_track_0001',
    first: {
      at: ago(86_400_000),
      page: 'https://shop.example.com/offer',
      referrer: 'https://search.example.com/',
      values: { utm_source: 'google', utm_campaign: 'spring_smile' },
    },
    latest: {
      at: ago(3_600_000),
      page: 'https://shop.example.com/book',
      values: { utm_source: 'newsletter' },
    },
    click_ids: { gclid: 'GclidTrackOneQuill' },
    clicked_at: ago(86_400_000),
    ...over,
  };
}

/** A body of the public form contract with a phone the default names find. */
export const publicBody = (over: Json = {}, phone: string = phoneAE()): Json => ({
  submission_id: sid(),
  elapsed_ms: 8_200,
  website: '',
  fields: { full_name: 'Synthetic Tracking Person', phone },
  consents: {},
  ...over,
});

/** A body of `POST /v1/form-submissions`. */
export const apiBody = (formKey: string, over: Json = {}, phone: string = phoneAE()): Json => ({
  form_key: formKey,
  submission_id: sid(),
  fields: { full_name: 'Synthetic Tracking Person', phone },
  consents: {},
  ...over,
});

/** The JSON text of a body, with the markers replaced by the escapes JSON allows but PostgreSQL's jsonb refuses. */
export const BAD = { NUL: '@@NUL@@', LONE: '@@LONE@@' } as const;
export const wire = (body: Json): string =>
  JSON.stringify(body).replaceAll(BAD.NUL, '\\u0000').replaceAll(BAD.LONE, '\\ud800');

/** The body's size in bytes, as the server counts it. */
export const bytesOf = (body: Json): number =>
  Buffer.byteLength(typeof body === 'string' ? body : JSON.stringify(body));

/** A body whose `fields` carry notes of 1,900 characters plus one pad (under 2,000, the value cap), so the JSON is exactly `target` bytes. */
export function fitted(make: (notes: number, pad: number) => Json, target: number): Json {
  let k = 0;
  while (bytesOf(make(k + 1, 0)) <= target) k += 1;
  const pad = target - bytesOf(make(k, 0));
  const body = make(k, pad);
  if (bytesOf(body) !== target) throw new Error(`could not fit a body to ${target} bytes`);
  return body;
}
export const noteFields = (notes: number, pad: number, phone: string): Record<string, string> => ({
  phone,
  ...Object.fromEntries(
    Array.from({ length: notes }, (_, i) => [`note_${String(i).padStart(2, '0')}`, 'x'.repeat(1_900)]),
  ),
  pad: 'y'.repeat(pad),
});
