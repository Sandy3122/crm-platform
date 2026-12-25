// M16-11b part 2: the two work kinds of the ad results are in every composition root that needs them, valid by the one rule
// (`validateKind`), with the declarations the plan gives, and the consumer is subscribed to exactly the seven events of a lead
// and its visits. Nothing is started and nothing leaves the machine.
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { composeApi, composeRuntime } from '../src/app/compose.ts';
import { composeWorkerRuntime } from '../src/app/worker.ts';
import {
  AD_RESULTS_EVENT_KIND,
  AD_RESULTS_EVENT_TYPES,
  AD_RESULTS_NOTICE_KIND,
} from '../src/modules/adresult/index.ts';
import { TestClock } from '../src/platform/clock/index.ts';
import { type Config, loadConfig } from '../src/platform/config/index.ts';
import { uuidv7 } from '../src/platform/ids.ts';
import { createLogger } from '../src/platform/log/index.ts';
import type { Runtime } from '../src/platform/runtime/index.ts';
import { LocalFileSecretStore } from '../src/platform/secrets/index.ts';
import { validateKind } from '../src/platform/work/index.ts';
import { createTestDb, makeTenant, type TestDb } from './support/db.ts';

const clock = new TestClock('2032-09-01T08:00:00Z');
const config = (): Config =>
  loadConfig({ ...process.env, CRM_HTTP_PORT: '0', NODE_ENV: 'test' } as NodeJS.ProcessEnv);

let t: TestDb;
let secretsDir: string;
const roots: Record<string, Runtime> = {};
let closeApi: (() => Promise<void>) | undefined;

beforeAll(async () => {
  t = await createTestDb();
  secretsDir = mkdtempSync(join(tmpdir(), 'crm-ad-registration-'));
  const secrets = new LocalFileSecretStore(secretsDir, { NODE_ENV: 'test' });
  const logger = createLogger({ clock });
  const log = logger.with({ tenantId: 'platform', correlationId: 'ad-registration' });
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
  it('registers both kinds, valid, with the declarations of the plan', () => {
    const reg = (roots[name] as Runtime).registry;
    const event = reg.get(AD_RESULTS_EVENT_KIND);
    const notice = reg.get(AD_RESULTS_NOTICE_KIND);
    expect(validateKind(event)).toEqual([]);
    expect(validateKind(notice)).toEqual([]);
    expect(event).toMatchObject({
      pool: 'b',
      priority: 2,
      expiry: { kind: 'never' },
      pause: { maintenance: 'hold', suspended: 'hold' },
      deadLetterOwner: 'platform_operations',
    });
    expect(event.retry.maxAttempts).toBe(10);
    expect(notice).toMatchObject({
      pool: 'd',
      expiry: { kind: 'never' },
      pause: { maintenance: 'hold' },
      deadLetterOwner: 'platform_operations',
    });
    // a kind with no declaration for a pause, an owner or a lease would be refused by validateKind; these two are never dropped by age
    for (const k of [event, notice]) expect(k.leaseMs).toBeGreaterThan(k.timeoutMs);
  });

  it('is subscribed to the seven events, and to no other', async () => {
    const rt = roots[name] as Runtime;
    const tn = await makeTenant(t.db, `Ad registration ${name}`, 'AE');
    const queued = async (type: string): Promise<number> =>
      t.db.withTenant(tn.tenantId, async (tx) => {
        const id = await rt.bus.emit(tx, {
          type,
          origin: 'user',
          entityType: 'inquiry',
          entityId: uuidv7(),
          entityVersion: 1,
          correlationId: uuidv7(),
        });
        const r = await tx.db
          .selectFrom('platform.work_item')
          .select('id')
          .where('kind', '=', AD_RESULTS_EVENT_KIND)
          .where('ref_id', '=', id)
          .execute();
        return r.length;
      });
    expect([...AD_RESULTS_EVENT_TYPES].sort()).toEqual(
      [
        'attendance.attended',
        'attendance.changed',
        'booking.cancelled',
        'inquiry.click_ids_filled',
        'inquiry.created',
        'inquiry.linked',
        'inquiry.stage_changed',
      ].sort(),
    );
    for (const type of AD_RESULTS_EVENT_TYPES) expect(await queued(type), type).toBe(1);
    for (const other of [
      'inquiry.updated',
      'contact.created',
      'conversation.message_received',
      'booking.created',
    ])
      expect(await queued(other), other).toBe(0);
  });
});
