// M5 milestone review (2026-11-28), medium M1: the exit demo (test/m5-simulated-day.test.ts) wires its runtime by hand, so
// it would stay green if a REAL composition root lost a line. This file builds the three real roots and checks the two
// things the demo found missing once (defect D1: the Page's default Location was never read) and the retention purge
// (close-note gap 6) in each of them:
//   * `composeRuntime`, `composeApi` and `composeWorkerRuntime` all give lead processing the Page's default-Location
//     reader (`pageDefaultLocation`), and a Meta lead resolver of their own;
//   * the API and the worker both register the answers purge (the API arms it, the worker runs it) with a dead-letter
//     hook, so the chain cannot end while answers remain;
//   * the worker registers the Page request kinds and the lead sweep the demo drives.
// Real PostgreSQL (the composition needs a database handle); nothing is started and nothing leaves the machine.
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { composeApi, composeRuntime } from '../src/app/compose.ts';
import { composeWorkerRuntime } from '../src/app/worker.ts';
import { TestClock } from '../src/platform/clock/index.ts';
import { type Config, loadConfig } from '../src/platform/config/index.ts';
import { HOSTED_ANSWERS_PURGE_KIND } from '../src/platform/inbound/hosted-purge.ts';
import { INBOUND_SWEEP_KIND } from '../src/platform/inbound/sweep.ts';
import { pageDefaultLocation } from '../src/platform/leadads/index.ts';
import { createLogger } from '../src/platform/log/index.ts';
import type { Runtime } from '../src/platform/runtime/index.ts';
import { LocalFileSecretStore } from '../src/platform/secrets/index.ts';
import { createTestDb, type TestDb } from './support/db.ts';

const clock = new TestClock('2032-03-01T08:00:00Z');
const config = (): Config =>
  loadConfig({ ...process.env, CRM_HTTP_PORT: '0', NODE_ENV: 'test' } as NodeJS.ProcessEnv);

let t: TestDb;
let secretsDir: string;
const roots: Record<string, Runtime> = {};
let closeApi: (() => Promise<void>) | undefined;

beforeAll(async () => {
  t = await createTestDb();
  secretsDir = mkdtempSync(join(tmpdir(), 'crm-m5-composition-'));
  const secrets = new LocalFileSecretStore(secretsDir, { NODE_ENV: 'test' });
  const logger = createLogger({ clock });
  const log = logger.with({ tenantId: 'platform', correlationId: 'm5-composition' });
  roots.composeRuntime = composeRuntime(t.db, clock);
  const api = composeApi({ db: t.db, config: config(), log, logger, clock, secrets });
  roots.composeApi = api.runtime;
  closeApi = () => api.server.shutdown();
  roots.composeWorkerRuntime = composeWorkerRuntime({ config: config(), db: t.db, clock, logger, secrets });
}, 120_000);

afterAll(async () => {
  await closeApi?.();
  await t?.dispose();
  if (secretsDir) rmSync(secretsDir, { recursive: true, force: true });
});

describe.each(['composeRuntime', 'composeApi', 'composeWorkerRuntime'])('%s', (name) => {
  it("gives lead processing the Page's default-Location reader and a lead resolver", () => {
    const leads = roots[name]?.inbound.leads;
    expect(leads).toBeDefined();
    expect(leads?.defaultLocation).toBe(pageDefaultLocation);
    expect(typeof leads?.resolve).toBe('function');
    expect(typeof leads?.intake).toBe('object');
  });

  it('registers the answers purge with a dead-letter hook (the chain must not end while answers remain)', () => {
    const kind = roots[name]?.registry.get(HOSTED_ANSWERS_PURGE_KIND);
    expect(kind?.pool).toBe('b');
    expect(typeof kind?.onDeadLetter).toBe('function');
  });
});

describe('the worker runs what the API arms', () => {
  it('registers the lead sweep and every Page request kind', () => {
    const names = roots.composeWorkerRuntime?.registry.all().map((k) => k.name) ?? [];
    expect(names).toContain(INBOUND_SWEEP_KIND);
    expect(names).toContain('leadads.page_request');
    expect(names).toContain(HOSTED_ANSWERS_PURGE_KIND);
  });
});
