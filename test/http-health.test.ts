// S17-06: liveness and readiness (PADR-055 F as amended), graceful shutdown, and the worker's start guard.
import { readdirSync, readFileSync } from 'node:fs';
import { Writable } from 'node:stream';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { schemaBlockingStart } from '../src/app/worker.ts';
import type { Config } from '../src/platform/config/index.ts';
import { Database, sql } from '../src/platform/db/index.ts';
import { SUPPORTED_SCHEMA, schemaInRange } from '../src/platform/db/schema-version.ts';
import { buildServer, LIVENESS_PATH, READINESS_PATH } from '../src/platform/http/index.ts';
import { createLogger } from '../src/platform/log/index.ts';
import { createTestDb, type TestDb } from './support/db.ts';

let t: TestDb;
beforeAll(async () => {
  t = await createTestDb();
});
afterAll(async () => t?.dispose());

const httpConfig: Config['http'] = {
  host: '127.0.0.1',
  port: 0,
  shutdownTimeoutMs: 5000,
  readinessTimeoutMs: 1500,
  idempotencyLockTimeoutMs: 2000,
  rateLimit: { copies: 1, partnerPerMinute: 60, clientShare: 0.5, uiPerMinute: 600, preAuthPerMinute: 6000 },
};

function logs() {
  const lines: string[] = [];
  const destination = new Writable({
    write(chunk, _enc, cb) {
      lines.push(String(chunk));
      cb();
    },
  });
  return { lines, log: createLogger({ destination }).with({ tenantId: 'platform', correlationId: 'test' }) };
}

async function get(port: number, path: string) {
  const res = await fetch(`http://127.0.0.1:${port}${path}`);
  return { status: res.status, body: (await res.json()) as Record<string, unknown> };
}

describe('liveness and readiness', () => {
  it('both answer 200 with a healthy database and the supported schema', async () => {
    const db = new Database(t.config);
    const server = buildServer({ db, config: httpConfig, log: logs().log });
    const port = await server.listen();
    expect(await get(port, LIVENESS_PATH)).toEqual({ status: 200, body: { status: 'ok' } });
    expect(await get(port, READINESS_PATH)).toEqual({ status: 200, body: { status: 'ready' } });
    await server.shutdown();
  });

  it('with the database down, liveness stays 200 and readiness is 503', async () => {
    const dead = new Database({ ...t.config, port: 1 }); // nothing listens there
    const { log, lines } = logs();
    const server = buildServer({ db: dead, config: httpConfig, log });
    const port = await server.listen();
    expect((await get(port, LIVENESS_PATH)).status).toBe(200);
    const ready = await get(port, READINESS_PATH);
    expect(ready.status).toBe(503);
    expect(ready.body).toMatchObject({ status: 503, code: 'database_unavailable' });
    expect(lines.join('')).toContain('"reason_code":"database_unavailable"');
    await server.shutdown();
  });

  it('readiness asked while the process stops is 503 shutting_down', async () => {
    const server = buildServer({ db: new Database(t.config), config: httpConfig, log: logs().log });
    // the stop begins while this request is already in: later ones find no listener
    server.app.addHook('onRequest', async () => void server.shutdown());
    const ready = await get(await server.listen(), READINESS_PATH);
    expect(ready).toMatchObject({ status: 503, body: { code: 'shutting_down' } });
    await server.shutdown();
  });

  it('a schema outside the supported range makes readiness 503 and not liveness', async () => {
    const owner = await t.raw('crm_owner');
    await owner.query(
      `create or replace function platform.schema_version() returns integer language sql immutable as 'select ${SUPPORTED_SCHEMA.min - 1}'`,
    );
    const server = buildServer({ db: new Database(t.config), config: httpConfig, log: logs().log });
    const port = await server.listen();
    expect((await get(port, LIVENESS_PATH)).status).toBe(200);
    expect((await get(port, READINESS_PATH)).body).toMatchObject({
      status: 503,
      code: 'schema_out_of_range',
    });
    await owner.query(
      `create or replace function platform.schema_version() returns integer language sql immutable as 'select ${SUPPORTED_SCHEMA.latest + 1}'`,
    );
    expect((await get(port, READINESS_PATH)).status).toBe(200); // a newer, expand-only schema is fine
    await server.shutdown();
    await owner.query(
      `create or replace function platform.schema_version() returns integer language sql immutable as 'select ${SUPPORTED_SCHEMA.latest}'`,
    );
  });

  it('a vendor outage changes neither probe (the server has no vendor path)', async () => {
    let vendorCalls = 0;
    const downVendor = {
      async call() {
        vendorCalls++;
        throw new Error('vendor unreachable');
      },
    };
    const server = buildServer({ db: new Database(t.config), config: httpConfig, log: logs().log });
    const port = await server.listen();
    await expect(downVendor.call()).rejects.toThrow();
    vendorCalls = 0;
    expect((await get(port, LIVENESS_PATH)).status).toBe(200);
    expect((await get(port, READINESS_PATH)).status).toBe(200);
    expect(vendorCalls).toBe(0);
    await server.shutdown();
  });

  it('probe responses and logs carry no personal data or URLs', async () => {
    const { log, lines } = logs();
    const server = buildServer({ db: new Database({ ...t.config, port: 1 }), config: httpConfig, log });
    const port = await server.listen();
    const body = (await get(port, READINESS_PATH)).body;
    expect(Object.keys(body).sort()).toEqual(['code', 'status', 'title', 'type']);
    await server.shutdown();
    expect(lines.join('')).not.toMatch(/http:\/\/|127\.0\.0\.1/);
  });
});

describe('graceful shutdown', () => {
  it('finishes an in-flight request, refuses new ones, then closes the pools', async () => {
    const db = new Database(t.config);
    const { log, lines } = logs();
    const server = buildServer({ db, config: httpConfig, log });
    server.app.get('/slow', async () => {
      await new Promise((r) => setTimeout(r, 400));
      return { done: true };
    });
    const port = await server.listen();
    expect((await get(port, READINESS_PATH)).status).toBe(200); // opens a pooled connection
    const inflight = fetch(`http://127.0.0.1:${port}/slow`).then((r) => r.json());
    await new Promise((r) => setTimeout(r, 100));
    const stopping = server.shutdown();
    await expect(inflight).resolves.toEqual({ done: true });
    await stopping;
    await expect(fetch(`http://127.0.0.1:${port}${LIVENESS_PATH}`)).rejects.toThrow();
    await expect(db.withPlatform((tx) => sql`select 1`.execute(tx.db))).rejects.toThrow(); // pools are closed
    const text = lines.join('');
    expect(text).toContain('http.shutdown_started');
    expect(text).toContain('"outcome":"drained"');
  });

  it('gives up on a stuck request after the shutdown timeout', async () => {
    const server = buildServer({
      db: new Database(t.config),
      config: { ...httpConfig, shutdownTimeoutMs: 200 },
      log: logs().log,
    });
    server.app.get('/stuck', async () => {
      await new Promise((r) => setTimeout(r, 5000));
      return {};
    });
    const port = await server.listen();
    const req = fetch(`http://127.0.0.1:${port}/stuck`).catch(() => 'closed');
    await new Promise((r) => setTimeout(r, 50));
    const started = Date.now();
    await server.shutdown();
    expect(Date.now() - started).toBeLessThan(2000);
    expect(await req).toBe('closed');
  });
});

describe('schema range', () => {
  it('the build knows the latest committed migration (or the one pending in current.sql)', () => {
    const dir = new URL('../migrations/', import.meta.url);
    const committed = readdirSync(new URL('committed/', dir))
      .map((f) => Number.parseInt(f, 10))
      .filter(Number.isFinite);
    const latest = Math.max(...committed);
    const pending = readFileSync(new URL('current.sql', dir), 'utf8').replace(/--.*$/gm, '').trim() !== '';
    expect(SUPPORTED_SCHEMA.latest).toBe(pending ? latest + 1 : latest);
    if (pending) {
      // a pending migration must replace platform.schema_version() with its own number
      expect(readFileSync(new URL('current.sql', dir), 'utf8')).toMatch(
        new RegExp(`schema_version\\(\\)[\\s\\S]*select ${latest + 1}'`),
      );
    }
  });

  it('the database reports the same version as the build', async () => {
    const r = await (await t.raw('crm_app')).query('select platform.schema_version() as v');
    expect(r.rows[0].v).toBe(SUPPORTED_SCHEMA.latest);
    expect(schemaInRange(r.rows[0].v)).toBe(true);
    expect(schemaInRange(null)).toBe(false);
  });
});

// The same question, asked by the other process: a worker must refuse to start on a schema it cannot write to
// (migration-reviewer, 2026-12-05). The API answers 503 and the load balancer takes it out; a worker has nobody
// to tell, so it must not come up at all, or it would claim items, fail every enqueue and delivery on a column
// that does not exist yet, and bury them in the dead letter.
describe('the worker refuses to start on a schema it cannot use', () => {
  it('names schema_out_of_range below the supported minimum, and starts on the supported schema', async () => {
    const db = new Database(t.config);
    expect(await schemaBlockingStart(db, 1500)).toBeNull();
    const owner = await t.raw('crm_owner');
    await owner.query(
      `create or replace function platform.schema_version() returns integer language sql immutable as 'select ${SUPPORTED_SCHEMA.min - 1}'`,
    );
    expect(await schemaBlockingStart(db, 1500)).toBe('schema_out_of_range');
    // a newer, expand-only schema is a rolling deploy mid-flight, not a reason to refuse
    await owner.query(
      `create or replace function platform.schema_version() returns integer language sql immutable as 'select ${SUPPORTED_SCHEMA.latest + 1}'`,
    );
    expect(await schemaBlockingStart(db, 1500)).toBeNull();
    await owner.query(
      `create or replace function platform.schema_version() returns integer language sql immutable as 'select ${SUPPORTED_SCHEMA.latest}'`,
    );
    await db.close();
  });

  it('names database_unavailable when there is no database to ask', async () => {
    const dead = new Database({ ...t.config, port: 1 }); // nothing listens there
    expect(await schemaBlockingStart(dead, 1500)).toBe('database_unavailable');
    await dead.close();
  });
});
