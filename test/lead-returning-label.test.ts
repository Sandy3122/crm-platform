// M15-S7 (PADR-105, owner-requested 2026-12-30; audit L5): a lead's New / Returning label on inquiry.first_touch_identifier.
// It is written with the lead and may afterwards only be emptied (a trigger, every role), and the erasure of the earlier lead
// it names empties `same_visitor_lead_id`, so no lead keeps pointing at an erased one. Real PostgreSQL 18, the real erasure;
// synthetic data only. Writing the label from a chat or a form is S7-4's (its tests are there).
import { randomBytes } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { eraseContact } from '../src/modules/contact/index.ts';
import { inquiryErasureHook } from '../src/modules/inquiry/index.ts';
import { uuidv7 } from '../src/platform/ids.ts';
import { Grants } from '../src/platform/policy/index.ts';
import { fingerprintKeys } from '../src/platform/retention/index.ts';
import { keepingWorld, leadWith } from './support/lead-visit.ts';
import { type Lab, startLab, type World } from './support/workflow-lead.ts';

let lab: Lab;
beforeAll(async () => {
  lab = await startLab('2026-12-30T09:00:00Z');
}, 180_000);
afterAll(async () => lab?.dispose());

const keys = fingerprintKeys(randomBytes(32));
const ERASE = new Grants(
  [
    'contacts.erase',
    'retention_hold.view',
    'retention.manage',
    'health_data.view',
    'sensitive_data.view',
  ].map((permission) => ({ permission, scope: { type: 'tenant' as const } })),
);

/** the label as the lead was made with it (an insert: the trigger only guards updates) */
async function labelled(w: World, id: string, kind: string, earlier: string | null): Promise<void> {
  await w.root.query('delete from inquiry.first_touch_identifier where tenant_id = $1 and inquiry_id = $2', [
    w.tenant.tenantId,
    id,
  ]);
  await w.root.query(
    `insert into inquiry.first_touch_identifier (tenant_id, inquiry_id, returning_kind, same_visitor_lead_id)
     values ($1, $2, $3, $4)`,
    [w.tenant.tenantId, id, kind, earlier],
  );
}
const labelOf = async (w: World, id: string) =>
  (
    await w.q<{ kind: string | null; earlier: string | null }>(
      `select returning_kind as kind, same_visitor_lead_id as earlier from inquiry.first_touch_identifier
        where tenant_id = $1 and inquiry_id = $2`,
      [id],
    )
  )[0];

describe('the New / Returning label', () => {
  it('may only be emptied after the lead is made, for every role', async () => {
    const w = await keepingWorld(lab, 'label-empty-only');
    const earlier = await leadWith(w);
    const lead = await leadWith(w);
    await labelled(w, lead.id, 'same_visitor', earlier.id);
    const set = (sql: string, v: unknown) =>
      w.root.query(
        `update inquiry.first_touch_identifier set ${sql} where tenant_id = $1 and inquiry_id = $2`,
        [w.tenant.tenantId, lead.id, v],
      );
    await expect(set('same_visitor_lead_id = $3', uuidv7())).rejects.toThrow(/only be emptied/);
    await expect(set('returning_kind = $3', 'new')).rejects.toThrow(/only be emptied/);
    expect(await labelOf(w, lead.id)).toEqual({ kind: 'same_visitor', earlier: earlier.id });
    await set('same_visitor_lead_id = $3', null);
    expect(await labelOf(w, lead.id)).toEqual({ kind: 'same_visitor', earlier: null });
  }, 120_000);

  it('the erasure of the earlier lead empties the pointer to it, and only that one', async () => {
    const w = await keepingWorld(lab, 'label-erasure');
    const gone = await leadWith(w);
    const kept = await leadWith(w);
    const pointsAtGone = await leadWith(w);
    const pointsAtKept = await leadWith(w);
    await labelled(w, pointsAtGone.id, 'same_visitor', gone.id);
    await labelled(w, pointsAtKept.id, 'same_visitor', kept.id);
    await w.t.db.withTenant(w.tenant.tenantId, (tx) =>
      eraseContact(w.ctx(tx), gone.contactId, { keys, grants: ERASE, hooks: [inquiryErasureHook] }),
    );
    expect(await labelOf(w, pointsAtGone.id)).toEqual({ kind: 'same_visitor', earlier: null });
    // the control: a label naming a lead that was not erased keeps it
    expect(await labelOf(w, pointsAtKept.id)).toEqual({ kind: 'same_visitor', earlier: kept.id });
  }, 120_000);
});
