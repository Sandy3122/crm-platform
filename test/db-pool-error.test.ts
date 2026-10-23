// An idle connection that PostgreSQL ends (failover, restart, administrator shutdown) must not stop the process:
// the pool drops the broken client and the next query works. Without an 'error' listener on the pool this
// file ends with an uncaught exception.
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { sql } from '../src/platform/db/index.ts';
import { createTestDb, type TestDb } from './support/db.ts';

let t: TestDb;
beforeAll(async () => {
  t = await createTestDb();
});
afterAll(async () => t?.dispose());

describe('database pool', () => {
  it('survives PostgreSQL ending its idle connections, and the next query opens a new one', async () => {
    // fill the pool with idle connections
    await Promise.all(
      Array.from({ length: 4 }, () => t.db.withPlatform((tx) => sql`select pg_sleep(0.05)`.execute(tx.db))),
    );
    const admin = await t.raw('postgres');
    const ended = await admin.query(
      `select count(pg_terminate_backend(pid))::int as n from pg_stat_activity
       where datname = $1 and usename in ('crm_app', 'crm_dispatcher', 'crm_provisioner') and pid <> pg_backend_pid()`,
      [t.name],
    );
    expect(ended.rows[0].n).toBeGreaterThan(0);
    await new Promise((r) => setTimeout(r, 200)); // the 'error' events arrive here
    const r = await t.db.withPlatform((tx) => sql<{ ok: number }>`select 1 as ok`.execute(tx.db));
    expect(r.rows[0]?.ok).toBe(1);
  });
});
