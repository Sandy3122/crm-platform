// M6-07, independent review of 2026-12-03 (finding M3): the engine's notice port is what makes a breaker warning, a
// breaker trip and an allowance warning reach a PERSON. `test/workflow-loop-protection.test.ts` proves the port and
// the Task it makes, but it wires the port itself, so deleting the line in a real composition root would have failed
// no test. This file builds the three real roots and checks each one hands the engine a notice sink that writes the
// admin-alert Task, in the tenant, with the fixed code and nothing else.
// Real PostgreSQL (the roots need a database handle); nothing is started and nothing leaves the machine.
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { composeApi, composeRuntime } from '../src/app/compose.ts';
import { composeWorkerRuntime } from '../src/app/worker.ts';
import { TestClock } from '../src/platform/clock/index.ts';
import { type Config, loadConfig } from '../src/platform/config/index.ts';
import { sql } from '../src/platform/db/index.ts';
import { uuidv7 } from '../src/platform/ids.ts';
import { createLogger } from '../src/platform/log/index.ts';
import type { Runtime } from '../src/platform/runtime/index.ts';
import { LocalFileSecretStore } from '../src/platform/secrets/index.ts';
import { createTestDb, makeTenant, type TestDb } from './support/db.ts';

const clock = new TestClock('2032-05-02T08:00:00Z');
const config = (): Config =>
  loadConfig({ ...process.env, CRM_HTTP_PORT: '0', NODE_ENV: 'test' } as NodeJS.ProcessEnv);

let t: TestDb;
let secretsDir: string;
const roots: Record<string, Runtime> = {};
let closeApi: (() => Promise<void>) | undefined;

beforeAll(async () => {
  t = await createTestDb();
  secretsDir = mkdtempSync(join(tmpdir(), 'crm-m6-notice-'));
  const secrets = new LocalFileSecretStore(secretsDir, { NODE_ENV: 'test' });
  const logger = createLogger({ clock });
  const log = logger.with({ tenantId: 'platform', correlationId: 'm6-notice' });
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
  it('hands the workflow engine a notice sink (a breaker trip must reach a person)', () => {
    expect(typeof roots[name]?.notices.notify).toBe('function');
  });

  it('that sink writes ONE admin-alert Task in the tenant, titled with the notice code alone', async () => {
    const notify = roots[name]?.notices.notify;
    if (!notify) throw new Error('no notice sink');
    const tenant = await makeTenant(t.db, `notice-${name}`.toLowerCase());
    const notice = {
      code: 'automation.breaker_tripped',
      workflowId: uuidv7(),
      runId: uuidv7(),
      correlationId: uuidv7(),
      key: `wf_breaker_trip:${uuidv7()}`,
      data: { limit: 200, used: 200 },
    };
    // twice with the same key: the execution key makes a repeat find the Task that exists
    await t.db.withTenant(tenant.tenantId, (tx) => notify(tx, notice));
    await t.db.withTenant(tenant.tenantId, (tx) => notify(tx, notice));
    const tasks = await t.db.withTenant(
      tenant.tenantId,
      async (tx) =>
        (
          await sql<{
            type_code: string;
            title: string;
            location_id: string | null;
            workflow_run_id: string | null;
          }>`select type_code, title, location_id, workflow_run_id from task.task`.execute(tx.db)
        ).rows,
    );
    expect(tasks).toHaveLength(1);
    expect(tasks[0]?.type_code).toBe('admin_alert');
    // the fixed code only: no workflow name, no number, no message text (PADR-053)
    expect(tasks[0]?.title).toBe('automation.breaker_tripped');
    expect(tasks[0]?.location_id).toBeNull();
    // but the run is linked, so an administrator can reach the workflow from the Task
    expect(tasks[0]?.workflow_run_id).toBe(notice.runId);
  });
});
