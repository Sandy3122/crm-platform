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
import { publisherRemovedNotices } from '../src/app/publisher-removed.ts';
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

// M6-08's open half (built 2026-12-04): removing a Membership leaves the automations that person published
// RUNNING - the engine acts as the system, not as them - but the tenant's administrators have to be told, because
// the publish escalation rule is checked again at every resume and a workflow nobody present published can no
// longer be resumed. The member route calls this port inside the removal's own transaction.
describe('M6-08: a removed publisher is said to the administrators', () => {
  const HASH = '0'.repeat(64);
  const seed = async (
    tenantId: string,
    publishedBy: string | null,
    status: 'active' | 'paused' | 'archived',
  ): Promise<string> =>
    t.db.withTenant(tenantId, async (tx) => {
      const wf = await sql<{ id: string }>`
        insert into platform.workflow (name, trigger_event, definition, allow_chained, status, version, created_at)
        values (${`wf-${uuidv7()}`}, 'booking.created', ${'{"steps":[]}'}::jsonb, false, ${status}, 1, ${clock.now()})
        returning id`.execute(tx.db);
      const id = wf.rows[0]?.id as string;
      await sql`
        insert into platform.workflow_version
          (workflow_id, version, definition, trigger_event, allow_chained, content_hash, published_by, published_at)
        values (${id}, 1, ${'{"steps":[]}'}::jsonb, 'booking.created', false, ${HASH}, ${publishedBy}, ${clock.now()})`.execute(
        tx.db,
      );
      return id;
    });
  const titles = (tenantId: string) =>
    t.db.withTenant(
      tenantId,
      async (tx) =>
        (
          await sql<{ title: string; type_code: string; execution_key: string | null }>`
          select title, type_code, execution_key from task.task order by execution_key`.execute(tx.db)
        ).rows,
    );

  it.each(['composeRuntime', 'composeApi'])('%s hands over a publisher-removed sink', (name) => {
    // deleting the line in the composition root would otherwise fail no test, which is how M6-08's half stayed open
    expect(typeof roots[name]?.notices.publisherRemoved).toBe('function');
  });

  it('makes one admin-alert Task per live automation that person published, and none for anyone else', async () => {
    const notice = roots.composeApi?.notices.publisherRemoved;
    if (!notice) throw new Error('no publisher-removed sink');
    const tenant = await makeTenant(t.db, 'notice-publisher-gone');
    const other = await makeTenant(t.db, 'notice-publisher-gone-b');
    const gone = uuidv7();
    const stays = uuidv7();
    const live = await seed(tenant.tenantId, gone, 'active');
    const held = await seed(tenant.tenantId, gone, 'paused');
    await seed(tenant.tenantId, gone, 'archived'); // archived: nothing runs, so nobody needs telling
    await seed(tenant.tenantId, stays, 'active'); // published by someone who is still here
    await seed(tenant.tenantId, null, 'active'); // seeded by the platform, no publisher
    await seed(other.tenantId, gone, 'active'); // the same id in another tenant is another tenant's business

    await t.db.withTenant(tenant.tenantId, (tx) =>
      notice(tx, { membershipId: gone, correlationId: uuidv7() }),
    );
    const rows = await titles(tenant.tenantId);
    expect(rows).toHaveLength(2);
    // the fixed code alone: no name of the person, no name of the workflow (PADR-053)
    expect(rows.map((r) => r.title)).toEqual([
      'automation.publisher_removed',
      'automation.publisher_removed',
    ]);
    expect(rows.every((r) => r.type_code === 'admin_alert')).toBe(true);
    expect(rows.map((r) => r.execution_key).sort()).toEqual(
      [`wf_publisher_gone:${live}:${gone}`, `wf_publisher_gone:${held}:${gone}`].sort(),
    );
    // the other tenant was not touched
    expect(await titles(other.tenantId)).toHaveLength(0);
    // WHICH automation, on the record an administrator can follow: the Task carries a fixed code and no name, so the
    // workflow id is in the audit trail beside that workflow's own publish (isolation audit 2026-12-04, finding L3)
    const trail = await t.db.withTenant(
      tenant.tenantId,
      async (tx) =>
        (
          await sql<{ entity_id: string; entity_type: string; data: Record<string, unknown> }>`
          select entity_id, entity_type, data from platform.audit_log
           where action = 'automation.publisher_removed' order by entity_id`.execute(tx.db)
        ).rows,
    );
    expect(trail.map((r) => r.entity_id).sort()).toEqual([live, held].sort());
    expect(trail.every((r) => r.entity_type === 'workflow')).toBe(true);
    expect(trail.every((r) => r.data?.membership_id === gone)).toBe(true);
    // the other tenant has none of it
    expect(
      await t.db.withTenant(
        other.tenantId,
        async (tx) =>
          (
            await sql<{ n: string }>`select count(*)::text n from platform.audit_log
                                      where action = 'automation.publisher_removed'`.execute(tx.db)
          ).rows[0]?.n,
      ),
    ).toBe('0');

    // the same removal applied again is the same notice: one Task per workflow, not two
    await t.db.withTenant(tenant.tenantId, (tx) =>
      notice(tx, { membershipId: gone, correlationId: uuidv7() }),
    );
    expect(await titles(tenant.tenantId)).toHaveLength(2);
  });
});
