// M17-23 (isolation audit of the whole milestone; 05f section 49, PADR-102 point 11): an operator's read-only windows in the
// CRM end when what allowed them goes away, not only at disable and sign-out:
//   - an owner with an open founder look who is moved to support: the look's next request is refused (the role change ends
//     the views, and the view check itself reads the CURRENT role: a look is owner-only);
//   - an authenticator reset by another owner (and the break-glass command) ends every open view of that operator.
// Synthetic data only.
import type pg from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { TestClock } from '../src/platform/clock/index.ts';
import { VIEW_ROLES } from '../src/platform/ops/handoff.ts';
import {
  admitView,
  changeOperatorRole,
  exchangeHandoff,
  openLook,
  resetOperatorSecondFactor,
  startLook,
} from '../src/platform/ops/index.ts';
import { OPS_ACTIONS } from '../src/platform/ops/policy.ts';
import { createTestDb, makeTenant, type TestDb } from './support/db.ts';
import { testKeys } from './support/identity.ts';
import { makeOperator } from './support/ops.ts';

const keys = testKeys();
const clock = new TestClock('2026-12-27T09:00:00Z');
let t: TestDb;
let businessId = '';
let n = 0;
let root: pg.Client;

beforeAll(async () => {
  t = await createTestDb();
  businessId = (await makeTenant(t.db, 'Viewends Studio', 'AE')).tenantId;
  root = await t.raw('postgres');
  // another active owner, so a demotion is not refused as the last owner
  await makeOperator(t.db, keys, {
    email: 'owner.keeper@ops.example.invalid',
    role: 'owner',
    at: clock.now(),
  });
}, 120_000);
afterAll(async () => t?.dispose());

/** a new owner with a look of the business opened in the CRM; answers the view secret */
async function ownerWithOpenLook(): Promise<{ operatorId: string; secret: string }> {
  const op = await makeOperator(t.db, keys, {
    email: `owner.viewends${++n}@ops.example.invalid`,
    role: 'owner',
    at: clock.now(),
  });
  const look = await startLook(t.db, clock, {
    businessId,
    operatorId: op.operatorId,
    identityId: op.identityId,
    minutes: 60,
    reasonCode: 'audit_check',
    ticket: 'OPS-7',
  });
  const { code } = await openLook(t.db, keys, clock, {
    businessId,
    lookId: look.id,
    operatorId: op.operatorId,
  });
  const view = await exchangeHandoff(t.db, keys, { code, now: clock.now(), correlationId: 'c-viewends' });
  if (!view) throw new Error('the hand-off was refused');
  return { operatorId: op.operatorId, secret: view.secret };
}
const admit = (secret: string) =>
  admitView(t.db, keys, {
    businessId,
    secret,
    method: 'GET',
    route: '/v1/locations',
    params: {},
    now: clock.now(),
  });
const openViews = async (operatorId: string) =>
  Number(
    (
      await root.query(
        'select count(*)::int n from platform.operator_handoff where operator_id = $1 and ended_at is null',
        [operatorId],
      )
    ).rows[0].n,
  );

describe("an operator's CRM windows end with what allowed them", () => {
  it("the view check's roles are the policy table's", () => {
    expect([...VIEW_ROLES.look]).toEqual([...OPS_ACTIONS['founder_look.open'].roles]);
    expect([...VIEW_ROLES.support]).toEqual([...OPS_ACTIONS['support_access.open'].roles]);
  });

  it('an owner moved to support: the look is refused at its next request', async () => {
    const { operatorId, secret } = await ownerWithOpenLook();
    expect(await admit(secret)).not.toBeNull();
    expect(await t.db.withPlatform((tx) => changeOperatorRole(tx, operatorId, 'support', clock.now()))).toBe(
      true,
    );
    expect(await admit(secret)).toBeNull();
    expect(await openViews(operatorId)).toBe(0);
  });

  it('defence in depth: a role changed without ending the views (a missed end) still refuses the look', async () => {
    const { operatorId, secret } = await ownerWithOpenLook();
    expect(await admit(secret)).not.toBeNull();
    await root.query(`update platform.operator set role = 'billing' where id = $1`, [operatorId]);
    expect(await openViews(operatorId)).toBe(1);
    expect(await admit(secret)).toBeNull();
  });

  it('an authenticator reset by another owner ends every open view of that operator', async () => {
    const { operatorId, secret } = await ownerWithOpenLook();
    const other = await makeOperator(t.db, keys, {
      email: 'owner.resetter@ops.example.invalid',
      role: 'owner',
      at: clock.now(),
    });
    expect(await openViews(operatorId)).toBe(1);
    await t.db.withPlatform((tx) =>
      resetOperatorSecondFactor(tx, { operatorId, byOperatorId: other.operatorId }, clock.now()),
    );
    expect(await openViews(operatorId)).toBe(0);
    expect(await admit(secret)).toBeNull();
  });
});
