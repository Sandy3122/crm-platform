// M16-03b part 1: one rig for the tracking settings routes and the visit route (test/tracking-routes.test.ts,
// test/inquiry-visit-route.test.ts). The real composed server (`composeApi`: every route the app serves, nothing mounted by
// hand, so the tests do not depend on how the builder names a register function), on real PostgreSQL 18, with the log lines
// of the server collected. Synthetic data only.
import { type ComposedApi, composeApi } from '../../src/app/compose.ts';
import { TestClock } from '../../src/platform/clock/index.ts';
import { loadConfig } from '../../src/platform/config/index.ts';
import { uuidv7 } from '../../src/platform/ids.ts';
import { createLogger } from '../../src/platform/log/index.ts';
import { grantPermissions, makeSession, stable, withSession } from './api.ts';
import { createTestDb, type makeTenant, type TestDb } from './db.ts';

export type Tenant = Awaited<ReturnType<typeof makeTenant>>;
export interface Person {
  cookie: string;
  membershipId: string;
}

export interface Rig {
  t: TestDb;
  app: ComposedApi;
  base: string;
  clock: TestClock;
  /** every log line the server wrote */
  logged: string[];
  member(tenantId: string, perms: string[], locationId?: string): Promise<Person>;
  send(
    method: string,
    cookie: string,
    path: string,
    body?: unknown,
    extra?: Record<string, string>,
  ): Promise<Response>;
  /** a whole answer, status, headers and body, apart from the date and the correlation id */
  whole(res: Response): Promise<ReturnType<typeof stable>>;
  newLocation(tenantId: string, name: string): Promise<string>;
  stop(): Promise<void>;
}

export async function startRig(now = '2026-12-24T09:00:00Z'): Promise<Rig> {
  const clock = new TestClock(now);
  const logged: string[] = [];
  const t = await createTestDb({ appPoolSize: 8 });
  const log = createLogger({
    clock,
    destination: {
      write: (line: string) => {
        logged.push(line);
        return true;
      },
    } as never,
  }).with({ tenantId: 'platform', correlationId: 'test' });
  const config = loadConfig({});
  config.http = { ...config.http, port: 0 };
  const app = composeApi({ db: t.db, config, log, clock });
  const base = `http://127.0.0.1:${await app.server.listen()}`;

  const member = async (tenantId: string, perms: string[], locationId?: string): Promise<Person> => {
    const identityId = uuidv7();
    await t.db.withPlatform(async (tx) => {
      await tx.db
        .insertInto('iam.identity')
        .values({ id: identityId, issuer: 'https://id.test.invalid/realms/crm', subject: `s-${identityId}` })
        .execute();
    });
    const membershipId = await t.db.withTenant(tenantId, async (tx) => {
      const row = await tx.db
        .insertInto('iam.membership')
        .values({ identity_id: identityId })
        .returning('id')
        .executeTakeFirstOrThrow();
      return row.id;
    });
    // a session with no right of its own, then the grants, so a grant can be scoped to one Location
    const cookie = await makeSession(t.db, tenantId, membershipId, clock.now(), locationId ? [] : perms);
    if (locationId)
      await grantPermissions(t.db, tenantId, { kind: 'membership', id: membershipId }, perms, locationId);
    return { cookie, membershipId };
  };
  const send: Rig['send'] = (method, cookie, path, body, extra = {}) =>
    fetch(`${base}${path}`, {
      method,
      ...withSession(cookie, {
        ...(body === undefined ? {} : { 'content-type': 'application/json' }),
        ...(method === 'GET' ? {} : { 'idempotency-key': uuidv7() }),
        ...extra,
      }),
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
      redirect: 'manual',
    });
  return {
    t,
    app,
    base,
    clock,
    logged,
    member,
    send,
    whole: async (res) =>
      stable({ status: res.status, headers: [...res.headers.entries()], body: await res.text() }),
    newLocation: async (tenantId, name) =>
      (
        await t.db.withTenant(tenantId, (tx) =>
          tx.db
            .insertInto('platform.location')
            .values({ name, country_code: 'AE', time_zone: 'Asia/Dubai', phone_country: 'AE' })
            .returning('id')
            .executeTakeFirstOrThrow(),
        )
      ).id,
    stop: async () => {
      await app.server.shutdown();
      await t.dispose();
    },
  };
}

/** Every row of every table that holds one of the needles (case-insensitive), for the tables named; others are skipped. */
export async function rowsHolding(
  t: TestDb,
  needles: string[],
  only: (table: string) => boolean,
): Promise<Record<string, number>> {
  const c = await t.raw('postgres');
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
    if (!only(name)) continue;
    const r = await c.query<{ n: string }>(
      `select count(*)::text as n from ${name} x where ${needles.map((_, i) => `strpos(lower(x::text), $${i + 1}) > 0`).join(' or ')}`,
      needles.map((n) => n.toLowerCase()),
    );
    if (Number(r.rows[0]?.n) > 0) hits[name] = Number(r.rows[0]?.n);
  }
  return hits;
}
