// Rig for the M16-05 part 05c tests: the staff routes of the incoming webhooks (`/v1/integrations/lead-sources`) and of the stuck
// leads (`/v1/integrations/lead-attention/{inbox_id}`), on the REAL composed API (so the builder's own wiring is what runs), with
// real PostgreSQL 18, the real worker and the platform clock (TestClock). Two businesses; staff with exactly the permissions a
// case needs. The tool's deliveries go through the real public route, so "the lead is there" is proved end to end.
// Synthetic data only; secrets are made by the product at run time and only ever read from an answer.
import { generateKeyPairSync, randomBytes } from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { Client } from 'pg';
import { composeApi } from '../../src/app/compose.ts';
import { findContactsByPoint, getContact } from '../../src/modules/contact/index.ts';
import { listInquiriesOfContact } from '../../src/modules/inquiry/index.ts';
import { TestClock } from '../../src/platform/clock/index.ts';
import { loadConfig } from '../../src/platform/config/index.ts';
import { sql } from '../../src/platform/db/index.ts';
import type { ApiServer } from '../../src/platform/http/server.ts';
import { addStaffMember, type IdentityKeys } from '../../src/platform/identity/index.ts';
import { uuidv7 } from '../../src/platform/ids.ts';
import { connectRoute } from '../../src/platform/inbound/index.ts';
import { createLogger } from '../../src/platform/log/index.ts';
import type { Runtime } from '../../src/platform/runtime/index.ts';
import { InMemorySecretStore } from '../../src/platform/secrets/index.ts';
import { WorkerPool } from '../../src/platform/work/index.ts';
import { grantPermissions, makeSession, withSession } from './api.ts';
import { createTestDb, makeTenant, type TestDb } from './db.ts';
import { testKeys } from './identity.ts';
import { recordLog } from './telemetry-capture.ts';

export type Tenant = Awaited<ReturnType<typeof makeTenant>>;
// biome-ignore lint/suspicious/noExplicitAny: loose JSON
export type Json = any;

export const BASE = '/v1/integrations/lead-sources';
export const ATTENTION = '/v1/integrations/lead-attention';
export const HOUR = 3_600_000;
export const DAY = 24 * HOUR;
/** the secret as the product shows it (`whsec_` and 32 random bytes in base64); read only from answers, never written down */
export const SECRET_SHAPE = /whsec_[A-Za-z0-9+/]{43}=/g;

let phoneSeq = 0;
/** A fresh synthetic phone (the reserved test range the other API tests use). */
export const phoneAE = (): string => `+9715003${String(++phoneSeq).padStart(5, '0')}`;
let idSeq = 0;
export const eventId = (): string =>
  `evt_${String(++idSeq).padStart(5, '0')}_${randomBytes(4).toString('hex')}`;
/** A planted marker that cannot be guessed and is never written in the source. */
export const marker = (tag: string): string => `${tag}${randomBytes(5).toString('hex')}`;

export interface Who {
  cookie: string;
  tenant: Tenant;
  membershipId?: string;
}
export interface Answer {
  status: number;
  /** parsed JSON, or null when the answer has no body */
  json: Json;
  text: string;
  headers: Headers;
}

export interface StaffRig {
  t: TestDb;
  clock: TestClock;
  base: string;
  runtime: Runtime;
  pool: WorkerPool;
  server: ApiServer;
  A: Tenant;
  B: Tenant;
  /** `integrations.view`, `integrations.manage`, `contacts.view`, second factor fresh */
  managerA: Who;
  managerB: Who;
  /** `integrations.view` and `contacts.view` only */
  viewerA: Who;
  /** `integrations.view` only: reads names, never a person's values */
  viewOnlyA: Who;
  /** `integrations.view`, `integrations.manage` and `contacts.view`, all three at ONE Location only (not the whole business) */
  oneLocationA: Who;
  /** view and manage for the whole business, `contacts.view` at one Location only */
  contactsAtOneA: Who;
  /** neither of the integrations permissions */
  nobodyA: Who;
  /** `integrations.view` + `integrations.manage` but no `contacts.view` */
  noContactsA: Who;
  logLines: string[];
  /** the owner role: rows as they are in the tables */
  pg: Client;
  call(
    who: Who | null,
    method: string,
    path: string,
    o?: { body?: unknown; key?: string | null; etag?: string | null; headers?: Record<string, string> },
  ): Promise<Answer>;
  /** a write the way staff do it: Idempotency-Key and, when `etag` is given, If-Match */
  /** time passes: the clock moves and every staff session is kept alive (a person who is still working), second factor fresh */
  advance(ms: number): Promise<void>;
  drain(): Promise<void>;
  settle(rounds?: number, stepMs?: number): Promise<void>;
  /** a delivery of the tool through the real public route */
  deliver(
    publicId: string,
    secret: string | null,
    body: unknown,
    o?: { headers?: Record<string, string>; contentType?: string },
  ): Promise<{ status: number; text: string }>;
  leadsOf(tenant: Tenant, phone: string): Promise<string[]>;
  firstTouchOf(
    tenant: Tenant,
    phone: string,
  ): Promise<{ sourceCategory: string; locationId: string; visit: Json } | undefined>;
  /** the rows of the tables that tell what a delivery stored */
  /** the visit of one lead: its touches and URL values */
  visitOf(
    tenant: Tenant,
    inquiryId: string,
  ): Promise<{
    touches: { kind: string; page: string | null; referrer: string | null }[];
    values: { kind: string; name: string; value: string }[];
  }>;
  contactNameOf(tenant: Tenant, phone: string): Promise<string | undefined>;
  /** the planted strings that are in the text of the rows of every table of the database, by table (as the owner role) */
  scanAll(needles: string[]): Promise<Record<string, number>>;
  /** a Meta lead entry that is stuck (older than the grace period), to have a list of another system next to the webhook's */
  metaEntry(tenant: Tenant): Promise<string>;
  /** the stored raw bodies of one business */
  rawBodies(tenant: Tenant): Promise<{ inbox_id: string; raw_body: Buffer | null }[]>;
  inbox(sourceId: string): Promise<
    {
      id: string;
      system: string;
      processed: boolean;
      lead_outcome: string | null;
      event_type: string;
    }[]
  >;
  workItemsOf(inboxId: string): Promise<{ id: string; state: string; last_error_code: string | null }[]>;
  publicIdOf(sourceId: string): Promise<string>;
  sourceRow(sourceId: string): Promise<Record<string, unknown>>;
  auditRows(tenant: Tenant, actionLike: string): Promise<{ action: string; entity_id: string; data: Json }[]>;
  stop(): Promise<void>;
}

export async function startStaffRig(): Promise<StaffRig> {
  const t = await createTestDb({ appPoolSize: 8 });
  const dir = mkdtempSync(join(tmpdir(), 'crm-lead-source-'));
  const clock = new TestClock('2026-12-24T10:00:00Z');
  const logLines: string[] = [];
  const logger = createLogger({
    clock,
    destination: {
      write: (l: string) => {
        logLines.push(l);
        recordLog(l);
        return true;
      },
    } as never,
  });
  const keys: IdentityKeys = testKeys();
  const loaded = loadConfig({
    ...process.env,
    CRM_HTTP_PORT: '0',
    CRM_META_APP_SECRET: 'synthetic-app-secret-0001',
    CRM_META_VERIFY_TOKEN: 'synthetic-verify-token-0001',
  } as NodeJS.ProcessEnv);
  const many = { copies: 1, partnerPerMinute: 1e6, clientShare: 1, uiPerMinute: 1e6, preAuthPerMinute: 1e6 };
  const signingKey = generateKeyPairSync('ec', { namedCurve: 'P-256' }).privateKey.export({ format: 'jwk' });
  const { server, runtime } = composeApi({
    db: t.db,
    clock,
    logger,
    log: logger.with({ tenantId: 'platform', correlationId: 'lead-source-staff-test' }),
    config: {
      ...loaded,
      identity: keys,
      http: { ...loaded.http, rateLimit: many, webhookParkKey: 'p'.repeat(48) },
      serviceTokens: {
        issuer: 'https://id.test.invalid',
        audience: 'crm-api',
        endpointUrl: 'https://api.test.invalid/v1/oauth/token',
        signingKey: signingKey as never,
        signingKid: 'lead-source-staff-key-1',
      },
    },
    secrets: new InMemorySecretStore(),
    mailer: { send: async () => undefined } as never,
    identity: {} as never,
    signup: {} as never,
  });
  const base = `http://127.0.0.1:${await server.listen()}`;
  const pg = await t.raw('postgres');
  const A = await makeTenant(t.db, 'Lead Source Staff A', 'AE');
  const B = await makeTenant(t.db, 'Lead Source Staff B', 'AE');
  const pool = new WorkerPool(t.db, runtime.registry, clock, {
    pool: 'b',
    workerId: 'm16-05c',
    concurrency: 1,
    random: () => 0,
  });

  let seq = 0;
  async function staff(tenant: Tenant, permissions: string[]): Promise<Who> {
    const m = await addStaffMember(t.db, keys, {
      tenantId: tenant.tenantId,
      email: `lead-source-${++seq}@example.invalid`,
    });
    const cookie = await makeSession(t.db, tenant.tenantId, m.membershipId, clock.now(), permissions);
    // a second factor verified just now, in case a route asks for one (a secret is made like an outgoing webhook's)
    await pg.query(
      `update iam.session set second_factor_verified_at = $2, second_factor_kind = 'totp'
        where tenant_id = $1 and membership_id = $3`,
      [tenant.tenantId, clock.now(), m.membershipId],
    );
    return { cookie, tenant, membershipId: m.membershipId };
  }
  /** a person whose permissions are given as (permission list, Location or null for the whole business) */
  async function staffScoped(tenant: Tenant, grants: [string[], string | null][]): Promise<Who> {
    const w = await staff(tenant, []);
    const m = w.membershipId as string;
    for (const [perms, loc] of grants)
      await grantPermissions(t.db, tenant.tenantId, { kind: 'membership', id: m }, perms, loc ?? undefined);
    return w;
  }
  const ALL = ['integrations.view', 'integrations.manage', 'contacts.view', 'reports.view'];
  const managerA = await staff(A, ALL);
  const managerB = await staff(B, ALL);
  const viewerA = await staff(A, ['integrations.view', 'contacts.view']);
  const viewOnlyA = await staff(A, ['integrations.view']);
  const nobodyA = await staff(A, ['locations.view']);
  const oneLocationA = await staffScoped(A, [
    [['integrations.view', 'integrations.manage', 'contacts.view'], A.locationIds[0] as string],
  ]);
  const contactsAtOneA = await staffScoped(A, [
    [['integrations.view', 'integrations.manage'], null],
    [['contacts.view'], A.locationIds[0] as string],
  ]);
  const noContactsA = await staff(A, ['integrations.view', 'integrations.manage']);

  const rig: StaffRig = {
    t,
    clock,
    base,
    runtime,
    pool,
    server,
    A,
    B,
    managerA,
    managerB,
    viewerA,
    viewOnlyA,
    oneLocationA,
    contactsAtOneA,
    nobodyA,
    noContactsA,
    logLines,
    pg,
    async call(who, method, path, o = {}) {
      const headers: Record<string, string> = { ...(who ? withSession(who.cookie).headers : {}) };
      if (o.body !== undefined) headers['content-type'] = 'application/json';
      if (method !== 'GET' && o.key !== null) headers['idempotency-key'] = o.key ?? crypto.randomUUID();
      if (o.etag) headers['if-match'] = o.etag;
      Object.assign(headers, o.headers);
      const res = await fetch(`${base}${path}`, {
        method,
        headers,
        redirect: 'manual',
        ...(o.body === undefined
          ? {}
          : { body: typeof o.body === 'string' ? o.body : JSON.stringify(o.body) }),
      });
      const text = await res.text();
      let json: Json = null;
      try {
        json = text ? JSON.parse(text) : null;
      } catch {
        json = null;
      }
      return { status: res.status, json, text, headers: res.headers };
    },
    async drain() {
      for (let i = 0; i < 600; i += 1) if ((await pool.runOnce()).length === 0) return;
    },
    async advance(ms) {
      clock.advance(ms);
      await pg.query(
        `update iam.session set authenticated_at = $1, last_seen_at = $1, second_factor_verified_at = $1,
                ended_at = null, end_reason = null where tenant_id in ($2, $3)`,
        [clock.now(), A.tenantId, B.tenantId],
      );
    },
    async settle(rounds = 14, stepMs = 20 * 60_000) {
      for (let i = 0; i < rounds; i += 1) {
        await rig.drain();
        await rig.advance(stepMs);
      }
      await rig.drain();
    },
    async deliver(publicId, secret, body, o = {}) {
      const headers: Record<string, string> = {
        'content-type': o.contentType ?? 'application/json',
        'x-forwarded-for': `100.64.${Math.floor(Math.random() * 250)}.${Math.floor(Math.random() * 250) + 1}`,
      };
      if (secret !== null) headers['x-webhook-secret'] = secret;
      Object.assign(headers, o.headers);
      const res = await fetch(`${base}/v1/public/lead-sources/${encodeURIComponent(publicId)}`, {
        method: 'POST',
        headers,
        body: typeof body === 'string' ? body : JSON.stringify(body),
      });
      return { status: res.status, text: await res.text() };
    },
    async leadsOf(tenant, phone) {
      return t.db.withTenant(tenant.tenantId, async (tx) => {
        const ids: string[] = [];
        for (const contactId of await findContactsByPoint(tx, { kind: 'phone', value: phone }))
          for (const i of await listInquiriesOfContact(tx, contactId)) ids.push(i.id);
        return ids;
      });
    },
    async firstTouchOf(tenant, phone) {
      return t.db.withTenant(tenant.tenantId, async (tx) => {
        const [contactId] = await findContactsByPoint(tx, { kind: 'phone', value: phone });
        if (contactId === undefined) return undefined;
        const inquiry = (await listInquiriesOfContact(tx, contactId))[0];
        if (!inquiry) return undefined;
        return {
          sourceCategory: inquiry.firstTouch.sourceCategory,
          locationId: inquiry.locationId,
          visit: inquiry.firstTouch,
        };
      });
    },
    async visitOf(tenant, inquiryId) {
      return t.db.withTenant(tenant.tenantId, async (tx) => {
        const rows = async <R>(q: ReturnType<typeof sql>) => (await q.execute(tx.db)).rows as R[];
        return {
          touches: await rows(
            sql`select kind, page, referrer from inquiry.touch where inquiry_id = ${inquiryId} order by kind`,
          ),
          values: await rows(
            sql`select kind, name, value from inquiry.touch_value where inquiry_id = ${inquiryId} order by kind, name`,
          ),
        };
      });
    },
    async contactNameOf(tenant, phone) {
      return t.db.withTenant(tenant.tenantId, async (tx) => {
        const [contactId] = await findContactsByPoint(tx, { kind: 'phone', value: phone });
        return contactId === undefined ? undefined : (await getContact(tx, contactId))?.name;
      });
    },
    async scanAll(needles) {
      const tables = (
        await pg.query(
          `select table_schema || '.' || table_name as name from information_schema.tables
            where table_type = 'BASE TABLE' and table_schema not in ('pg_catalog', 'information_schema')`,
        )
      ).rows as { name: string }[];
      const hits: Record<string, number> = {};
      for (const { name } of tables) {
        const r = await pg.query<{ n: string }>(
          `select count(*)::text as n from ${name} x where ${needles
            .map((_, i) => `strpos(lower(x::text), $${i + 1}) > 0`)
            .join(' or ')}`,
          needles.map((x) => x.toLowerCase()),
        );
        if (Number(r.rows[0]?.n) > 0) hits[name] = Number(r.rows[0]?.n);
      }
      return hits;
    },
    async metaEntry(tenant) {
      const routeId = await t.db.withConnector(tenant.tenantId, (tx) =>
        connectRoute(tx, 'meta_leadgen', `1730${randomBytes(4).readUInt32BE(0)}`),
      );
      const id = uuidv7();
      await pg.query(
        `insert into inbound.inbox (tenant_id, id, route_id, system, vendor_event_id, event_type, received_at)
         values ($1, $2, $3, 'meta_leadgen', $4, 'leadgen', $5)`,
        [
          tenant.tenantId,
          id,
          routeId,
          `9430${randomBytes(4).readUInt32BE(0)}`,
          new Date(clock.now().getTime() - HOUR),
        ],
      );
      return id;
    },
    async rawBodies(tenant) {
      return (
        await pg.query(
          'select inbox_id, raw_body from inbound.hosted_submission where tenant_id = $1 order by inbox_id',
          [tenant.tenantId],
        )
      ).rows;
    },
    async inbox(sourceId) {
      return (
        await pg.query(
          `select id, system, processed, lead_outcome, event_type from inbound.inbox
            where lead_source_id = $1 order by received_at, id`,
          [sourceId],
        )
      ).rows;
    },
    async workItemsOf(inboxId) {
      return (
        await pg.query(
          `select id, state, last_error_code from platform.work_item
            where kind = 'inbound.process_inbox' and ref_id = $1 order by created_at, id`,
          [inboxId],
        )
      ).rows;
    },
    async sourceRow(sourceId) {
      return (await pg.query('select * from inbound.lead_source where id = $1', [sourceId])).rows[0];
    },
    async publicIdOf(sourceId) {
      return (await pg.query('select public_id from inbound.lead_source where id = $1', [sourceId])).rows[0]
        .public_id;
    },
    async auditRows(tenant, actionLike) {
      return (
        await pg.query(
          'select action, entity_id::text as entity_id, data from platform.audit_log where tenant_id = $1 and action like $2 order by at, id',
          [tenant.tenantId, actionLike],
        )
      ).rows;
    },
    async stop() {
      await server.shutdown();
      await t.dispose();
      rmSync(dir, { recursive: true, force: true });
    },
  };
  return rig;
}

/** The secrets in a text: every `whsec_` value. */
export const secretsIn = (text: string): string[] => text.match(SECRET_SHAPE) ?? [];
