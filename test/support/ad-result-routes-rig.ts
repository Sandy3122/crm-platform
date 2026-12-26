// M16-12b part 1: a rig for the tests of the ad-result routes (Connections, What is sent, Log). It starts the REAL composed API
// (src/app/compose.ts: the routes are registered there, so no registration name is assumed here), with a secret store that can be
// made to fail at one step, and builds businesses with people of every kind of right. Synthetic data only; time from the TestClock.
//
// Names this file ASSUMES about the wire (from .local/m16-plans/m16-12b1-outline.md; this file only, so a different name is a one-line
// change): the paths and the right names `ad_results.view` / `ad_results.manage`, the body of PATCH platforms
// (`switches`, `locations: [{id, on}]`, `mode`), `confirmed` of go-live, the fields of a rule, of a connection and of a log row, `warnings`
// as codes (a string, or an object with `code`), `token_set` instead of a reference, and problems as `errors: [{field, code}]`.
import { generateKeyPairSync, randomBytes } from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type pg from 'pg';
import { expect } from 'vitest';
import { composeApi } from '../../src/app/compose.ts';
import { cleanUpAdConnections } from '../../src/modules/adresult/connections.ts';
import { TestClock } from '../../src/platform/clock/index.ts';
import { loadConfig } from '../../src/platform/config/index.ts';
import { ProblemError } from '../../src/platform/http/problems.ts';
import type { ApiServer } from '../../src/platform/http/server.ts';
import { addStaffMember, type IdentityKeys } from '../../src/platform/identity/index.ts';
import { createLogger } from '../../src/platform/log/index.ts';
import type { PermissionCatalogue } from '../../src/platform/policy/index.ts';
import type { Runtime } from '../../src/platform/runtime/index.ts';
import { insertConnection } from './ad-connection.ts';
import { SpyStore } from './ad-connection-rig.ts';
import type { Rig as EventsRig } from './ad-events.ts';
import {
  insertResult,
  insertRule,
  insertSetting,
  lead,
  type ResultRow,
  type RuleRow,
  type World,
  world,
} from './ad-result.ts';
import { grantPermissions, makeSession, withSession } from './api.ts';
import { createTestDb, makeTenant, type TestDb } from './db.ts';
import { FAKE_CLIENT_ID, FAKE_CLIENT_SECRET } from './google-oauth-fake.ts';
import { testKeys } from './identity.ts';
import { makeCookieSecondFactorFresh } from './second-factor.ts';
import { postToken, registerClient, tokenForm } from './service-client.ts';

// biome-ignore lint/suspicious/noExplicitAny: loose JSON
export type Json = any;
/** the public address a Google sign-in returns to (config `http.publicBaseUrl`) */
export const GOOGLE_PUBLIC_BASE = 'https://crm.example.com';
export const MINUTE = 60_000;
export const HOUR = 3_600_000;
export const DAY = 86_400_000;
export const VIEW = 'ad_results.view';
export const MANAGE = 'ad_results.manage';
export const PATHS = {
  platforms: '/v1/ad-results/platforms',
  rules: '/v1/ad-results/rules',
  log: '/v1/ad-results',
  connections: '/v1/ad-results/connections',
} as const;
/** an id nobody has */
export const NEVER = '0194c1de-0000-7000-8000-000000000000';

/** made-up secrets: letters only (a long mixed string trips the secret scan) */
export const letters = (n: number): string =>
  Array.from(randomBytes(n), (b) => 'abcdefghijklmnopqrstuvwxyz'.charAt(b % 26)).join('');
/** a Meta dataset id of fifteen digits, new each time */
let seq = 0;
export const datasetId = (): string =>
  `7${String(++seq + Math.floor(Math.random() * 1e6)).padStart(13, '0')}`;

export interface Answer {
  status: number;
  text: string;
  json: Json;
  headers: Headers;
}
export interface Send {
  body?: unknown;
  key?: string;
  /** the version, as the ETag of an earlier answer gave it (quoted) */
  etag?: string;
  query?: string;
}

export interface Person {
  /** a session cookie */
  cookie: string;
  membershipId: string;
}

export interface Side {
  tn: Awaited<ReturnType<typeof makeTenant>>;
  w: World;
  /** every right, second factor fresh */
  admin: string;
  /** every right */
  every: string[];
  /** the rights, one person each (a new Membership of the business) */
  as(perms: string[], o?: { at?: { locationId: string; perms: string[] }; fresh?: boolean }): Promise<Person>;
  /** a service client with these rights: its bearer token */
  client(perms: string[]): Promise<string>;
}

export interface Rig {
  t: TestDb;
  root: pg.Client;
  base: string;
  clock: TestClock;
  store: SpyStore;
  /** a test may run something just before each write's transaction starts (the one place a step between two passes can be planted) */
  hooks: { beforeWrite?: () => Promise<void> };
  logs: string[];
  server: ApiServer;
  runtime: Runtime;
  permissions: PermissionCatalogue;
  keys: IdentityKeys;
  side(label: string, o?: { country?: 'AE' | 'IN' }): Promise<Side>;
  call(cookie: string, method: string, path: string, o?: Send): Promise<Answer>;
  bearer(token: string, method: string, path: string, o?: Send): Promise<Answer>;
  stop(): Promise<void>;
}

/** an unexpected 500 says why, from the API's own log, in the test output (never part of an answer that a test compares) */
let tell: ((status: number) => void) | undefined;
async function answer(res: Response): Promise<Answer> {
  tell?.(res.status);
  const text = await res.text();
  let json: Json = null;
  try {
    json = text ? JSON.parse(text) : null;
  } catch {
    json = null;
  }
  return { status: res.status, text, json, headers: res.headers };
}
const headersOf = (method: string, o: Send) => ({
  ...(method === 'GET' ? {} : { 'idempotency-key': o.key ?? crypto.randomUUID() }),
  ...(o.etag === undefined ? {} : { 'if-match': o.etag }),
  ...(o.body === undefined ? {} : { 'content-type': 'application/json' }),
});

/**
 * `google`: the API has a Google sign-in client (M16-14a part 2: config `googleOAuth` and a public base address, so the return address is
 * `https://crm.example.com/oauth/google/callback`). The client takes the global `fetch` of the moment it is made, so a test installs its
 * router (support/ad-google-product.ts) BEFORE this call. `production`: the API is composed as production composes it (config.production, with a secret store): the routes then get Meta's
 * token check (M16-13a part 2). The test must make the check reach the fake (support/ad-meta-product.ts), never the network.
 */
/** `lists` (M16-14c): also config `googleAdsLists` ("Pick from a list"), with `google`; outside production the reading simulator. */
export async function startRig(
  o: {
    production?: boolean;
    google?: boolean;
    lists?: boolean;
    /** false: no simulator, as in production */
    simulator?: boolean;
    /** how many API copies share the limits (config `http.rateLimit.copies`): many copies make the lists' day share small */
    copies?: number;
  } = {},
): Promise<Rig> {
  const t = await createTestDb({ appPoolSize: 12 });
  const dir = mkdtempSync(join(tmpdir(), 'crm-ad-routes-'));
  const clock = new TestClock('2032-03-01T08:00:00Z');
  const root = await t.raw('postgres');
  const logs: string[] = [];
  const logger = createLogger({ clock, destination: { write: (l: string) => logs.push(l) > 0 } as never });
  const keys = testKeys();
  const store = new SpyStore();
  const loaded = loadConfig({
    ...process.env,
    CRM_HTTP_PORT: '0',
    CRM_META_APP_SECRET: 'synthetic-app-secret-0001',
    CRM_META_VERIFY_TOKEN: 'synthetic-verify-token-0001',
  } as NodeJS.ProcessEnv);
  const many = { copies: 1, partnerPerMinute: 1e6, clientShare: 1, uiPerMinute: 1e6, preAuthPerMinute: 1e6 };
  const signingKey = generateKeyPairSync('ec', { namedCurve: 'P-256' }).privateKey.export({ format: 'jwk' });
  const { server, runtime, permissions } = composeApi({
    db: t.db,
    clock,
    logger,
    log: logger.with({ tenantId: 'platform', correlationId: 'test' }),
    config: {
      ...loaded,
      ...(o.production
        ? { production: true, webauthn: { origin: 'https://app.example.invalid', rpId: 'example.invalid' } }
        : {}),
      ...(o.google
        ? {
            googleOAuth: { clientId: FAKE_CLIENT_ID, clientSecret: () => FAKE_CLIENT_SECRET },
            ...(o.lists ? { googleAdsLists: true } : {}),
          }
        : {}),
      ...(o.simulator === false ? { adResultsSimulator: undefined } : {}),
      identity: keys,
      http: {
        ...loaded.http,
        rateLimit: { ...many, copies: o.copies ?? 1 },
        webhookParkKey: 'p'.repeat(48),
        ...(o.google ? { publicBaseUrl: GOOGLE_PUBLIC_BASE } : {}),
      },
      files: { root: join(dir, 'files'), encryptionKey: randomBytes(32) },
      serviceTokens: {
        issuer: 'https://id.test.invalid',
        audience: 'crm-api',
        endpointUrl: 'https://api.test.invalid/v1/oauth/token',
        signingKey: signingKey as never,
        signingKid: 'ad-routes-key-1',
      },
    },
    secrets: store,
    mailer: { send: async () => undefined } as never,
    identity: {} as never,
    signup: {} as never,
  });
  // an error that is not a Problem is printed with its cause (the API's own log hides it on purpose), so a red test says why
  const hooks: Rig['hooks'] = {};
  for (const name of ['run', 'runWrite'] as const) {
    const original = server.pipeline[name].bind(server.pipeline) as (...a: unknown[]) => Promise<unknown>;
    (server.pipeline as unknown as Record<string, unknown>)[name] = async (...a: unknown[]) => {
      try {
        if (name === 'runWrite') await hooks.beforeWrite?.();
        return await original(...a);
      } catch (e) {
        if (
          !(e instanceof ProblemError) &&
          !(e instanceof Error && e.message.includes('the token is stored first'))
        )
          console.error(`pipeline.${name} threw:`, e);
        throw e;
      }
    };
  }
  const base = `http://127.0.0.1:${await server.listen()}`;
  let n = 0;
  tell = (status) => {
    if (status === 500) console.error('API 500, last log lines:', logs.slice(-3).join('\n').slice(0, 1500));
  };

  const call: Rig['call'] = async (cookie, method, path, o = {}) =>
    answer(
      await fetch(`${base}${path}${o.query ?? ''}`, {
        method,
        redirect: 'manual',
        ...withSession(cookie, headersOf(method, o)),
        ...(o.body === undefined ? {} : { body: JSON.stringify(o.body) }),
      }),
    );
  const bearer: Rig['bearer'] = async (token, method, path, o = {}) =>
    answer(
      await fetch(`${base}${path}${o.query ?? ''}`, {
        method,
        redirect: 'manual',
        headers: { authorization: `Bearer ${token}`, ...headersOf(method, o) },
        ...(o.body === undefined ? {} : { body: JSON.stringify(o.body) }),
      }),
    );

  const side: Rig['side'] = async (label, opts = {}) => {
    const tn = await makeTenant(t.db, `${label} ${++n}`, opts.country ?? 'AE');
    const w = await world(t, root, clock, runtime.registry, tn);
    const every = permissions.list().map((p) => p.key);
    const admin = await makeSession(t.db, tn.tenantId, tn.adminMembershipId as string, clock.now(), every);
    await makeCookieSecondFactorFresh(t, admin, clock.now());
    return {
      tn,
      w,
      admin,
      every,
      async as(perms, o = {}) {
        const m = await addStaffMember(t.db, keys, {
          tenantId: tn.tenantId,
          email: `ad-routes-${++n}@example.invalid`,
        });
        const cookie = await makeSession(
          t.db,
          tn.tenantId,
          m.membershipId,
          clock.now(),
          perms.length ? perms : ['locations.view'],
        );
        if (o.at)
          await grantPermissions(
            t.db,
            tn.tenantId,
            { kind: 'membership', id: m.membershipId },
            o.at.perms,
            o.at.locationId,
          );
        if (o.fresh !== false) await makeCookieSecondFactorFresh(t, cookie, clock.now());
        return { cookie, membershipId: m.membershipId };
      },
      async client(perms) {
        const c = await registerClient(t.db, tn, { permissions: perms });
        const granted = await postToken({ base }, tokenForm(c, clock.now()));
        expect(granted.status).toBe(200);
        return ((await granted.json()) as { access_token: string }).access_token;
      },
    };
  };

  return {
    t,
    root,
    base,
    clock,
    store,
    hooks,
    logs,
    server,
    runtime,
    permissions,
    keys,
    side,
    call,
    bearer,
    async stop() {
      await server.shutdown();
      await t.dispose();
      rmSync(dir, { recursive: true, force: true });
    },
  };
}

// ---- reading what an answer says ---------------------------------------------------------------------------------------------
/** the codes of `warnings`: a code, or an object that holds one */
export const warningCodes = (body: Json): string[] =>
  ((body?.warnings ?? []) as Json[]).map((x) => (typeof x === 'string' ? x : String(x.code)));
/** the problems of a 400: `field:code` */
export const problems = (body: Json): string[] =>
  ((body?.errors ?? []) as { field: string; code: string }[]).map((e) => `${e.field}:${e.code}`);
/** every string a person could be named by, found in a text */
export const holds = (text: string, needles: Iterable<string>): string[] =>
  [...needles].filter((x) => x && text.includes(x));

// ---- planting rows (as the database owner: the rows are exact; the routes are what is tested) ------------------------------------
export interface Planted {
  ruleId: string;
  connectionId: string;
  connectionRef: string;
  /** the token behind the connection in the store */
  token: string;
  refusedId: string;
  leadId: string;
  contactId: string;
}
/** a rule, a working Meta connection with its token in the store, a lead and a refused result of that lead, all of this business */
export async function plant(
  r: Rig,
  s: Side,
  o: {
    rule?: RuleRow;
    result?: Partial<ResultRow>;
    mode?: 'off' | 'test' | 'live';
    withConnection?: boolean;
  } = {},
): Promise<Planted> {
  const now = r.clock.now();
  if (o.withConnection !== false) await setMode(r, s, o.mode ?? 'live');
  const rule = {
    event: 'lead_received' as const,
    target: `Lead${letters(4)}`,
    onSince: new Date(now.getTime() - HOUR),
    ...o.rule,
  };
  const ruleId = await insertRule(r.root, s.tn.tenantId, rule, now);
  await switchOn(r, s);
  // a business has one working connection per purpose: a second fixture of the same business has none of its own
  const row =
    o.withConnection === false
      ? { id: '', secretRef: '' }
      : await insertConnection(r.root, s.tn.tenantId, {
          platform: 'meta',
          purpose: 'results',
          status: 'active',
        });
  const token = o.withConnection === false ? '' : `tok${letters(30)}`;
  if (o.withConnection !== false) await r.store.putAt(s.tn.tenantId, row.secretRef as never, token);
  const l = await lead(r.t, r.clock, r.runtime.registry, s.w);
  // the lead came from a Meta lead ad (the id a result is sent by)
  await r.root.query('update inquiry.first_touch_identifier set meta_lead_id = $2 where inquiry_id = $1', [
    l.id,
    `ml${letters(24)}`,
  ]);
  const refusedId = await insertResult(
    r.root,
    s.tn.tenantId,
    {
      inquiryId: l.id,
      ruleId,
      // the result is of the rule: the same event, way and target, so the check before sending finds it
      event: rule.event,
      target: rule.target,
      ...(rule.channel ? { channel: rule.channel } : {}),
      state: 'refused',
      reason: 'platform_refused',
      providerCode: 'E100',
      attempts: 1,
      firstAttemptAt: new Date(now.getTime() - 5 * MINUTE),
      occurredAt: new Date(now.getTime() - 10 * MINUTE),
      ...o.result,
    },
    now,
  );
  return {
    ruleId,
    connectionId: row.id,
    connectionRef: row.secretRef as string,
    token,
    refusedId,
    leadId: l.id,
    contactId: l.contactId,
  };
}

/** the platform's setting of Meta, as the owner writes it (one row per business and platform) */
export async function setMode(
  r: Rig,
  s: Side,
  mode: 'off' | 'test' | 'live',
  platform: 'meta' | 'google' = 'meta',
) {
  await r.root.query('delete from adresult.setting where tenant_id = $1 and platform = $2', [
    s.tn.tenantId,
    platform,
  ]);
  // on for an hour already, so that what happened in that hour counts
  const since = new Date(r.clock.now().getTime() - HOUR);
  await insertSetting(
    r.root,
    s.tn.tenantId,
    {
      platform,
      mode,
      ...(mode === 'live' ? { liveSince: since } : mode === 'test' ? { testSince: since } : {}),
    },
    r.clock.now(),
  );
}

/** the rows of a table of a business (as the database owner) */
export const rows = async (r: Rig, table: string, tenantId: string, where = 'true'): Promise<Json[]> =>
  (await r.root.query(`select * from ${table} where tenant_id = $1 and ${where} order by 1, 2`, [tenantId]))
    .rows;

/** every row of every table of a business, as text: the whole of what a business keeps, to compare before and after */
export async function snapshot(r: Rig, tenantId: string): Promise<string> {
  const tables = [
    'adresult.setting',
    'adresult.location_switch',
    'adresult.rule',
    'adresult.ad_result',
    'adresult.connection',
  ];
  const out: Json[] = [];
  for (const t of tables) {
    const found = await r.root
      .query(`select to_jsonb(x)::text as j from ${t} x where tenant_id = $1 order by 1`, [tenantId])
      .catch(() => ({ rows: [] as { j: string }[] }));
    out.push(found.rows.map((x: { j: string }) => x.j));
  }
  return JSON.stringify(out);
}

/** a connection answer: flat, or under `connection` */
export const connOf = (json: Json): Json => json?.connection ?? json;

/** the hourly clean-up of one business, as the worker runs it (the secret store is the rig's) */
export const cleanUp = (r: Rig, s: Side) =>
  cleanUpAdConnections({
    run: (fn) => r.t.db.withTenant(s.tn.tenantId, fn),
    clock: r.clock,
    secrets: r.store,
  });

/** a new session of a person with every right after the clock has moved on (an old session ends) */
export const again = async (_r: Rig, s: Side): Promise<string> => (await s.as(s.every)).cookie;

/** the connection rows of a business, oldest first */
export const connectionRows = async (r: Rig, s: Side): Promise<Json[]> =>
  (
    await r.root.query('select * from adresult.connection where tenant_id = $1 order by created_at, id', [
      s.tn.tenantId,
    ])
  ).rows;

/** every reference any row of any business names */
export const namedRefs = async (r: Rig): Promise<Set<string>> =>
  new Set(
    (await r.root.query('select secret_ref from adresult.connection where secret_ref is not null')).rows.map(
      (x: { secret_ref: string }) => x.secret_ref,
    ),
  );

/**
 * The two things a crash must never leave: a secret that no row names, and a working connection whose secret is gone.
 * Returns what is wrong, so a test can say it in one `toEqual([])`.
 */
export async function brokenStorage(r: Rig): Promise<string[]> {
  const named = await namedRefs(r);
  const wrong: string[] = [];
  for (const ref of r.store.live) if (!named.has(ref)) wrong.push('a secret no row names');
  const active = (await r.root.query(`select secret_ref from adresult.connection where status = 'active'`))
    .rows;
  for (const x of active)
    if (!r.store.live.has(x.secret_ref)) wrong.push('an active connection without its secret');
  return wrong;
}

/** the business's first Location is on for a platform (the way a business switches it on) */
export const switchOn = (r: Rig, s: Side, platform: 'meta' | 'google' = 'meta') =>
  r.root.query(
    `insert into adresult.location_switch (tenant_id, platform, location_id, enabled, changed_at) values ($1, $3, $2, true, $4)
     on conflict (tenant_id, platform, location_id) do update set enabled = true`,
    [s.tn.tenantId, s.w.locationId, platform, r.clock.now()],
  );

/** the rig of the lead tests (test/support/ad-events.ts) on this API's own runtime: the same work queue and consumers */
export const eventsRig = (r: Rig): EventsRig => ({
  t: r.t,
  root: r.root,
  clock: r.clock,
  runtime: r.runtime as never,
});

/** one platform's entry of the platforms answer */
export async function platformEntry(
  r: Rig,
  cookie: string,
  platform: 'meta' | 'google' = 'meta',
): Promise<Json> {
  const x = await r.call(cookie, 'GET', PATHS.platforms);
  expect(x.status, x.text).toBe(200);
  const entry = (x.json.data as Json[]).find((e) => e.platform === platform);
  expect(entry, `the platforms answer names ${platform}`).toBeDefined();
  return entry;
}
/** the If-Match of a platform's setting as the screen read it */
export const versionOf = (entry: Json): string => `"${entry.version}"`;
