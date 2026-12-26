// M16-11b part 2: a rule that is on but counts as switched off (its stage was retired, its value field archived) is told to the
// business once per rule version: one admin Task and one e-mail to everybody who holds `ad_results.manage` for the whole
// business. The hourly check queues it (`ensureAdResultRuleNotices`), the work kind `ad_results.notice` (pool d) sends it.
//   * once per rule version, again for a new version, never for a rule that is fixed, removed or switched off by the business
//   * only the business's own administrators get the mail; the mail and the Task carry codes and a link, never a name
//   * another business: its rules are not seen, its administrators are not mailed
// Real PostgreSQL 18, synthetic data, time from the TestClock.
import type { Client } from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { buildPermissionCatalogue } from '../src/app/compose.ts';
import {
  AD_RESULTS_NOTICE_KIND,
  adResultNoticeKind,
  ensureAdResultRuleNotices,
  listAdRules,
  removeAdRule,
  updateAdRule,
} from '../src/modules/adresult/index.ts';
import { updateStage } from '../src/modules/inquiry/index.ts';
import { adminAlertTasks } from '../src/modules/task/index.ts';
import { TestClock } from '../src/platform/clock/index.ts';
import { sql } from '../src/platform/db/index.ts';
import { archiveFieldDefinition } from '../src/platform/fields/index.ts';
import { addStaffMember, type IdentityKeys } from '../src/platform/identity/index.ts';
import { uuidv7 } from '../src/platform/ids.ts';
import { buildRuntime } from '../src/platform/runtime/index.ts';
import { WorkerPool } from '../src/platform/work/index.ts';
import {
  actx,
  asTenant,
  business,
  ictx,
  MINUTE,
  rig as makeRig,
  type Rig,
  rule,
  type World,
  word,
} from './support/ad-events.ts';
import { grantPermissions } from './support/api.ts';
import { createTestDb, type TestDb } from './support/db.ts';
import { OutboxMailer, testKeys } from './support/identity.ts';

const clock = new TestClock('2032-08-01T08:00:00Z');
let t: TestDb;
let root: Client;
let r: Rig;
let keys: IdentityKeys;
const mail = new OutboxMailer();
const registry = buildRuntime(clock).registry;

beforeAll(async () => {
  t = await createTestDb({ appPoolSize: 6 });
  root = await t.raw('postgres');
  r = makeRig(t, root, clock);
  keys = testKeys();
  registry.register(
    adResultNoticeKind({
      clock,
      catalogue: buildPermissionCatalogue(),
      mailer: mail,
      keys,
      appOrigin: 'https://app.example.invalid',
      notifyAdmins: adminAlertTasks({ clock, registry }),
    }),
  );
}, 120_000);
afterAll(async () => t?.dispose());

interface Firm {
  w: World;
  admins: string[];
  bystander: string;
  /** holds integrations.manage (who was told before M16-12b) but not ad_results.manage */
  integrationsOnly: string;
  stageLabel: string;
  target: string;
}
let n = 0;
/** a business with two administrators (ad_results.manage), one person with only integrations.manage and one member without either */
async function firm(label: string): Promise<Firm> {
  const w = await business(r, label);
  const make = async (who: string, perms: string[]) => {
    const email = `${label.toLowerCase()}-${who}-${++n}@example.invalid`;
    const m = await addStaffMember(t.db, keys, { tenantId: w.tn.tenantId, email });
    await grantPermissions(t.db, w.tn.tenantId, { kind: 'membership', id: m.membershipId }, perms);
    return email;
  };
  return {
    w,
    admins: [await make('admin1', ['ad_results.manage']), await make('admin2', ['ad_results.manage'])],
    integrationsOnly: await make('integrations', ['integrations.manage', 'integrations.view']),
    bystander: await make('bystander', ['locations.view']),
    stageLabel: `Stage ${word()}${word()}`,
    target: `Target ${word()}${word()}`,
  };
}
const retire = (f: Firm, key = 'booked') =>
  t.db.withTenant(f.w.tn.tenantId, async (tx) => {
    await updateStage(ictx(r, tx), f.w.stages[key] as string, { label: f.stageLabel });
    await updateStage(ictx(r, tx), f.w.stages[key] as string, { retired: true });
  });
const hourly = (f: Firm) =>
  asTenant(r, f.w, (tx) => ensureAdResultRuleNotices(tx, registry, clock, uuidv7()));
async function runNotices(): Promise<void> {
  for (let i = 0; i < 6; i++) {
    const got = await new WorkerPool(t.db, registry, clock, {
      pool: 'd',
      workerId: 'notice',
      concurrency: 2,
    }).runOnce();
    if (got.length === 0) return;
  }
}
const mailsOf = (f: Firm) =>
  mail.adminNotices.filter((m) => [...f.admins, f.bystander, f.integrationsOnly].includes(m.to));
const tasks = async (f: Firm): Promise<number> =>
  t.db.withTenant(f.w.tn.tenantId, async (tx) =>
    Number(
      (
        await sql<{
          n: string;
        }>`select count(*) as n from task.task where title like 'ad_results_rule_off%'`.execute(tx.db)
      ).rows[0]?.n,
    ),
  );
const items = async (f: Firm) =>
  (
    await root.query(
      `select state, last_error_code from platform.work_item where tenant_id = $1 and kind = $2 order by id`,
      [f.w.tn.tenantId, AD_RESULTS_NOTICE_KIND],
    )
  ).rows as { state: string; last_error_code: string | null }[];

describe('the notice for a rule that counts as switched off', () => {
  it('a retired stage: one Task and one mail to each administrator, none to a member without the permission and none to a person with only integrations.manage; the second hourly check queues nothing', async () => {
    const f = await firm('retired');
    const ru = await rule(r, f.w, {
      event: 'stage_entered',
      stageId: f.w.stages.booked as string,
      target: f.target,
    });
    expect(await hourly(f), 'a healthy rule is not told').toBe(0);
    await retire(f);
    expect(await hourly(f)).toBe(1);
    expect(await hourly(f), 'once per rule version').toBe(0);
    await runNotices();
    expect(await hourly(f), 'also after it was told').toBe(0);
    expect(
      mailsOf(f)
        .map((m) => m.to)
        .sort(),
    ).toEqual([...f.admins].sort());
    for (const m of mailsOf(f)) {
      expect(m.kind).toBe('ad_results_rule_off');
      expect(Object.keys(m.facts), 'a link and nothing else').toEqual(['link']);
      expect(String((m.facts as { link: string }).link)).toMatch(/^https:\/\/app\.example\.invalid\/$/);
    }
    expect(await tasks(f)).toBe(1);
    expect((await items(f)).every((x) => x.state === 'done')).toBe(true);
    // no name of the rule, the stage or the target anywhere that the notice wrote
    const text =
      JSON.stringify(mailsOf(f)) +
      JSON.stringify(
        (await root.query(`select to_jsonb(x) as j from task.task x where tenant_id = $1`, [f.w.tn.tenantId]))
          .rows,
      ) +
      JSON.stringify(
        (
          await root.query(
            `select to_jsonb(x) as j from platform.audit_log x where tenant_id = $1 and action like 'ad_result_rule.notice%'`,
            [f.w.tn.tenantId],
          )
        ).rows,
      ) +
      JSON.stringify(
        (
          await root.query(
            `select to_jsonb(x) as j from platform.work_item x where tenant_id = $1 and kind = $2`,
            [f.w.tn.tenantId, AD_RESULTS_NOTICE_KIND],
          )
        ).rows,
      );
    expect(text.includes(f.target), 'the target').toBe(false);
    expect(text.includes(f.stageLabel), 'the stage name').toBe(false);
    expect(text.includes(ru.id) === true, 'the rule id is allowed in the work item and the audit').toBe(true);
    const audits = (
      await root.query(
        `select data from platform.audit_log where tenant_id = $1 and action = 'ad_result_rule.notice_mailed'`,
        [f.w.tn.tenantId],
      )
    ).rows;
    expect(audits).toHaveLength(1);
    expect(audits[0].data).toEqual({ notice: 'ad_results_rule_off', recipients: 2 });
  });

  it('an archived value field tells the same; a change of the rule that still counts as off is told again, once', async () => {
    const f = await firm('field');
    const ru = await rule(r, f.w, {
      event: 'won',
      target: f.target,
      valueMode: 'field',
      valueFieldId: f.w.fieldId,
      currency: 'AED',
    });
    await t.db.withTenant(f.w.tn.tenantId, (tx) =>
      archiveFieldDefinition(
        tx,
        clock,
        { actorType: 'system', actorId: null, correlationId: uuidv7() },
        f.w.fieldId,
      ),
    );
    expect(await hourly(f)).toBe(1);
    await runNotices();
    expect(mailsOf(f)).toHaveLength(2);
    // the business changes the rule (a new version) and it is still off: told again
    clock.advance(MINUTE);
    await asTenant(r, f.w, (tx) => updateAdRule(actx(r, tx), ru.id, { waitMinutes: 15 }));
    expect(await hourly(f)).toBe(1);
    expect(await hourly(f)).toBe(0);
    await runNotices();
    expect(mailsOf(f)).toHaveLength(4);
    expect(await tasks(f), 'the Task of a new version is a new Task').toBe(2);
  });

  it('a rule fixed after the hourly check and before the mail is not told; a disabled rule and a removed rule are never queued', async () => {
    const f = await firm('fixed');
    const a = await rule(r, f.w, {
      event: 'stage_entered',
      stageId: f.w.stages.booked as string,
      target: f.target,
    });
    await retire(f);
    expect(await hourly(f)).toBe(1);
    // fixed before the mail goes: another stage
    await asTenant(r, f.w, (tx) =>
      updateAdRule(actx(r, tx), a.id, { stageId: f.w.stages.contacted as string }),
    );
    await runNotices();
    expect(mailsOf(f)).toEqual([]);
    expect(await tasks(f)).toBe(0);
    expect(
      (await items(f)).map((x) => x.state),
      'dropped, not failed',
    ).toEqual(['dropped']);
    expect((await items(f))[0]?.last_error_code).toBe('no_longer_true');

    const g = await firm('disabled');
    const d = await rule(r, g.w, {
      event: 'stage_entered',
      stageId: g.w.stages.booked as string,
      target: g.target,
      enabled: false,
    });
    await retire(g);
    expect(await hourly(g), 'the business switched it off itself').toBe(0);
    // a removal of a rule that counts as off goes through, and nothing is told for it any more
    const rules = await asTenant(r, g.w, (tx) => listAdRules(tx));
    expect(rules.map((x) => x.id)).toContain(d.id);
    await asTenant(r, g.w, (tx) => removeAdRule(actx(r, tx), d.id));
    expect(await hourly(g)).toBe(0);
  });

  it('another business: its rules are not seen by this business, its administrators are not mailed, and its own broken rule is its own notice', async () => {
    const a = await firm('isoA');
    const b = await firm('isoB');
    await rule(r, a.w, { event: 'stage_entered', stageId: a.w.stages.booked as string, target: a.target });
    await rule(r, b.w, { event: 'stage_entered', stageId: b.w.stages.booked as string, target: b.target });
    await retire(a);
    expect(await hourly(b), "A's broken rule is not B's: B's healthy rule queues nothing").toBe(0);
    expect(await hourly(a)).toBe(1);
    await runNotices();
    expect(mailsOf(a)).toHaveLength(2);
    expect(mailsOf(b), "B's administrators hear nothing about A").toHaveLength(0);
    // now B breaks its own: B is told, A is not told again
    await retire(b);
    expect(await hourly(b)).toBe(1);
    await runNotices();
    expect(
      mailsOf(b)
        .map((m) => m.to)
        .sort(),
    ).toEqual([...b.admins].sort());
    expect(mailsOf(a)).toHaveLength(2);
    expect(await tasks(a)).toBe(1);
    expect(await tasks(b)).toBe(1);
  });

  it('an hour check on a business with no rules or only healthy ones queues nothing and writes nothing', async () => {
    const f = await firm('quiet');
    const before = (
      await root.query('select count(*)::int as n from platform.work_item where tenant_id = $1', [
        f.w.tn.tenantId,
      ])
    ).rows[0].n;
    expect(await hourly(f)).toBe(0);
    await rule(r, f.w, { event: 'lead_received', target: f.target });
    expect(await hourly(f)).toBe(0);
    expect(
      (
        await root.query('select count(*)::int as n from platform.work_item where tenant_id = $1', [
          f.w.tn.tenantId,
        ])
      ).rows[0].n,
    ).toBe(before);
  });
});
