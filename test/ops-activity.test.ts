// M17-04 (PADR-102 point 7): the one activity-log helper of ops actions. What must hold:
//   - a platform action and its log row are saved together or not at all (one transaction);
//   - an action inside one business writes its 'attempted' row first; when that row cannot be written the action does not
//     run; the result row follows with the same correlation id; a refusal or failure is logged as such.
// Synthetic data only.
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { TestClock } from '../src/platform/clock/index.ts';
import { sql } from '../src/platform/db/index.ts';
import {
  disableOperator,
  OpsLogUnavailable,
  runBusinessAction,
  runPlatformAction,
} from '../src/platform/ops/index.ts';
import { createTestDb, makeTenant, type TestDb } from './support/db.ts';
import { testKeys } from './support/identity.ts';
import { makeOperator } from './support/ops.ts';

const keys = testKeys();
const clock = new TestClock('2026-12-26T14:00:00Z');
let t: TestDb;
let actor: { operatorId: string; role: 'owner' };

const rows = async (action: string) => {
  const root = await t.raw('postgres');
  return (
    await root.query(
      `select result, result_code, business_id, correlation_id from platform.operator_action
        where action = $1 order by at, id`,
      [action],
    )
  ).rows;
};
const stateOf = async (id: string) => {
  const root = await t.raw('postgres');
  return (await root.query('select state from platform.operator where id = $1', [id])).rows[0].state;
};

beforeAll(async () => {
  t = await createTestDb();
  const owner = await makeOperator(t.db, keys, {
    email: 'activity.owner@ops.example.invalid',
    role: 'owner',
    at: clock.now(),
  });
  actor = { operatorId: owner.operatorId, role: 'owner' };
}, 180_000);
afterAll(async () => {
  await t?.dispose();
});

describe('platform actions', () => {
  it('the action and its done row commit together', async () => {
    const other = await makeOperator(t.db, keys, {
      email: 'activity.target@ops.example.invalid',
      role: 'support',
      at: clock.now(),
    });
    await runPlatformAction(
      t.db,
      clock,
      actor,
      { action: 'operator.disable', reasonCode: 'left_team' },
      (tx) => disableOperator(tx, other.operatorId, clock.now()),
    );
    expect(await stateOf(other.operatorId)).toBe('disabled');
    expect(await rows('operator.disable')).toEqual([
      { result: 'done', result_code: null, business_id: null, correlation_id: expect.any(String) },
    ]);
  });

  it('when the log row cannot be written, the action is not kept either', async () => {
    const other = await makeOperator(t.db, keys, {
      email: 'activity.kept@ops.example.invalid',
      role: 'support',
      at: clock.now(),
    });
    await expect(
      runPlatformAction(t.db, clock, actor, { action: 'operator.disable', reasonCode: 'Not A Code!' }, (tx) =>
        disableOperator(tx, other.operatorId, clock.now()),
      ),
    ).rejects.toThrow();
    expect(await stateOf(other.operatorId)).toBe('active');
  });

  it('a refusal thrown by the action is rolled back and logged as refused with its code', async () => {
    const refusal = Object.assign(new Error('last owner'), { refusalCode: 'last_owner' });
    await expect(
      runPlatformAction(
        t.db,
        clock,
        actor,
        { action: 'operator.role_change', reasonCode: 'promotion' },
        async () => {
          throw refusal;
        },
      ),
    ).rejects.toBe(refusal);
    const failure = new Error('database fell over with a long message');
    await expect(
      runPlatformAction(
        t.db,
        clock,
        actor,
        { action: 'operator.role_change', reasonCode: 'promotion' },
        async () => {
          throw failure;
        },
      ),
    ).rejects.toBe(failure);
    expect((await rows('operator.role_change')).map((r) => [r.result, r.result_code])).toEqual([
      ['refused', 'last_owner'],
      ['failed', 'error'],
    ]);
  });
});

describe('actions inside one business', () => {
  it('attempted first, then done, with one correlation id; the work runs in that business', async () => {
    const tenant = await makeTenant(t.db, 'Activity Business');
    const seen = await runBusinessAction(
      t.db,
      clock,
      actor,
      {
        action: 'staff.ip_allowlist_clear',
        businessId: tenant.tenantId,
        reasonCode: 'locked_out',
        ticket: 'OPS-7',
      },
      async (tx) =>
        (await sql<{ id: string }>`select platform.current_tenant_id()::text as id`.execute(tx.db)).rows[0]
          ?.id,
    );
    expect(seen).toBe(tenant.tenantId);
    const r = await rows('staff.ip_allowlist_clear');
    expect(r.map((x) => x.result)).toEqual(['attempted', 'done']);
    expect(r.every((x) => x.business_id === tenant.tenantId)).toBe(true);
    expect(r[0].correlation_id).toBe(r[1].correlation_id);
  });

  it('when the attempted row cannot be written, the action does not run', async () => {
    const tenant = await makeTenant(t.db, 'Activity Unlogged');
    let ran = false;
    await expect(
      runBusinessAction(
        t.db,
        clock,
        actor,
        { action: 'staff.second_factor_reset', businessId: tenant.tenantId, reasonCode: 'Free Text Here' },
        async () => {
          ran = true;
        },
      ),
    ).rejects.toBeInstanceOf(OpsLogUnavailable);
    expect(ran).toBe(false);
    expect(await rows('staff.second_factor_reset')).toEqual([]);
  });

  it('a refusal inside the business is logged after the attempted row', async () => {
    const tenant = await makeTenant(t.db, 'Activity Refused');
    await expect(
      runBusinessAction(
        t.db,
        clock,
        actor,
        { action: 'support_access.request', businessId: tenant.tenantId, reasonCode: 'help_needed' },
        async () => {
          throw Object.assign(new Error('no such person'), { refusalCode: 'not_found' });
        },
      ),
    ).rejects.toThrow('no such person');
    expect((await rows('support_access.request')).map((r) => [r.result, r.result_code])).toEqual([
      ['attempted', null],
      ['refused', 'not_found'],
    ]);
  });
});
