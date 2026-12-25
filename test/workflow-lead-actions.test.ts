// M16-08c part 1: automation actions that change the lead (set a field with a chosen or typed value, set the stage, set the
// Location, assign a named person). Written before the code, from the task criteria, the plan (m16-08c-plan.md, its two
// top sections win) and section 10 of it, not from the implementation. Real PostgreSQL; the production wiring on both sides
// (`composeRuntime` publishes, `composeWorkerRuntime` runs); synthetic data only.
//
// Criteria and where each is proved (task: docs/build/TASKS-M16.md, M16-08c):
//   "each action writes once when its step is repeated, and the lead's history says automation"  -> `writes once`
//   "a person who left, a retired stage or a closed Location blocks the Setup and tells ..."      -> `blocked`
//   "a change by an automation starts no other automation unless published with the chain right" -> `chains`
//   "name, phone, e-mail, consent, sensitive and health fields cannot be set"                     -> `fields that cannot be set`
//   at publish the person must hold every right used (and again at resume)                       -> `rights`
//   isolation: a target of another tenant is refused at publish and again at run time            -> `isolation`
//   plan: staff work is not undone; a won or lost lead is left alone; a unique clash does not break the run; an
//   automation's field, stage or Location change is no activity, an assignment is                 -> `staff`, `closed`, `unique`, `activity`
//
// What these tests assume about the code (named in the plan; each is one line in `test/support/workflow-lead.ts`, `P`):
//   params `{ field, from: 'value', value }`, `{ stage_id, lost_reason_id?, if_closed? }`, `{ location_id }`,
//   `{ membership_id, if_assigned? }`; action kinds `change_field`, `change_stage`, `change_location`, `assign`;
//   block codes `blocked_stage`, `blocked_lost_reason`, `blocked_location`, `blocked_person`, `blocked_target_field`;
//   step codes `record_closed`, `value_duplicate`, `field_filled`, `value_does_not_fit`; refusal codes `unknown_field`,
//   `field_not_allowed`, `field_external`, `value_not_allowed`.
//
// NOT covered here (said so, not hidden): paths (part 2), "Working source" (part 3), the editor and its words (UI), a
// merged or erased lead (`stopped: record_gone`), the erasure lock order, the table of `fitValue`, a closed lead with
// `change_field` (the plan gives `if_closed` to the stage action only), the notice's wording, the oasdiff / contract test.
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { pauseWorkflow, resumeWorkflow } from '../src/platform/automation/lifecycle.ts';
import { uuidv7 } from '../src/platform/ids.ts';
import { grantPermissions } from './support/api.ts';
import {
  type Actor,
  DAY,
  FULL,
  HOUR,
  type Lab,
  P,
  startLab,
  step,
  steps,
  type World,
  wait,
  world,
} from './support/workflow-lead.ts';

let lab: Lab;
beforeAll(async () => {
  lab = await startLab();
}, 180_000);
afterAll(async () => lab?.dispose());

/** publish `definition` on lead creation, make one lead, let the worker run it */
async function runOnce(w: World, definition: ReturnType<typeof steps>) {
  const wf = await w.publish(w.admin, definition);
  const lead = await w.lead();
  await w.drain();
  return { wf, lead };
}
const SECRET = 'Quillon Marrowfast Plinth'; // a typed value: it must reach no history, audit, event, notice or log line
const resumeDeps = (access: never, actor: Actor) => ({
  access,
  actor,
  correlationId: uuidv7(),
  automation: lab.api.automation,
  clock: lab.clock,
  registry: lab.api.registry,
});
const deadItems = (w: World) =>
  w.q<{ n: number }>(
    `select count(*)::int as n from platform.work_item where tenant_id = $1 and state = 'dead'`,
  );

// ---- writes once, history says automation ---------------------------------------------------------------------------------
describe('each action writes once when its step is repeated, and the history says "automation"', () => {
  it('set a lead field: written, the line says done, audit and event say automation, and the value is in no history', async () => {
    const w = await world(lab, 'field');
    const { wf, lead } = await runOnce(
      w,
      steps(step('s1', 'change_field', P.field(w.field('note_a'), SECRET))),
    );
    expect(await w.value(lead, 'note_a')).toBe(SECRET);
    expect(await w.lines(wf, lead)).toEqual(['s1:done']);
    expect(await w.done(wf, 's1')).toBe(1);
    const changes = (await w.auditOf(lead)).filter((a) => a.action !== 'inquiry.created');
    expect(changes.length).toBeGreaterThan(0);
    for (const a of changes) expect(a.actor_type).toBe('automation');
    const ev = await w.eventsOf(lead, 'inquiry.field_changed');
    expect(ev).toHaveLength(1);
    expect(ev[0]?.origin).toBe('automation');
    for (const table of [
      'platform.workflow_run_step',
      'platform.audit_log',
      'platform.business_event',
      'task.task',
    ]) {
      const hit = await w.q<{ n: number }>(
        `select count(*)::int as n from ${table} x where x.tenant_id = $1 and row_to_json(x)::text like $2`,
        [`%${SECRET}%`],
      );
      expect(hit[0]?.n, table).toBe(0);
    }
    expect(lab.logLines.filter((l) => l.includes(SECRET))).toEqual([]);
  });

  it('set the stage to a won stage: the reason is "automation" with the automation and its version; history row, audit and event say automation', async () => {
    const w = await world(lab, 'stage');
    const { wf, lead } = await runOnce(w, steps(step('s1', 'change_stage', P.stage(w.stage('won')))));
    const row = await w.row(lead);
    expect(row.stage_key).toBe('won');
    expect(row.outcome).toBe('won');
    expect(row.outcome_reason).toBe('automation'); // today moveStage always writes `explicit`
    expect(row.outcome_workflow_id).toBe(wf);
    expect(row.outcome_workflow_version).toBe(1);
    expect((await w.stageChanges(lead)).map((c) => c.origin)).toEqual(['automation']);
    expect((await w.eventsOf(lead, 'inquiry.stage_changed')).map((e) => e.origin)).toEqual(['automation']);
    const audit = (await w.auditOf(lead)).filter((a) => a.action === 'inquiry.stage_changed');
    expect(audit.map((a) => a.actor_type)).toEqual(['automation']);
  });

  it('set the stage to a lost stage with a reason: the reason is kept; without one the publish is refused', async () => {
    const w = await world(lab, 'lost');
    expect(await w.tryPublish(w.admin, steps(step('s1', 'change_stage', P.stage(w.stage('lost')))))).not.toBe(
      'accepted',
    );
    const { lead } = await runOnce(
      w,
      steps(step('s1', 'change_stage', P.stage(w.stage('lost'), { lost_reason_id: w.reason('price') }))),
    );
    const row = await w.row(lead);
    expect(row.stage_key).toBe('lost');
    expect(row.lost_reason_id).toBe(w.reason('price'));
    expect(row.outcome_reason).toBe('automation');
  });

  it('set the Location and assign a named person: both land, and the audit rows say automation', async () => {
    const w = await world(lab, 'loc-person');
    const person = await w.member(['inquiries.view', 'locations.view']);
    const { lead } = await runOnce(
      w,
      steps(step('s1', 'change_location', P.location(w.loc2)), step('s2', 'assign', P.person(person.id))),
    );
    const row = await w.row(lead);
    expect(row.location_id).toBe(w.loc2);
    expect(row.assignee_membership_id).toBe(person.id);
    for (const a of (await w.auditOf(lead)).filter((x) => x.action !== 'inquiry.created'))
      expect(a.actor_type).toBe('automation');
  });

  const repeats: [string, (w: World) => Record<string, string>][] = [
    ['change_field', (w) => P.field(w.field('note_a'), 'once')],
    ['change_stage', (w) => P.stage(w.stage('contacted'))],
    ['change_location', (w) => P.location(w.loc2)],
  ];
  for (const [kind, params] of repeats)
    it(`${kind}: the same step key called twice, and twice at the same moment, changes the lead once (one version step, one audit row)`, async () => {
      const w = await world(lab, `repeat-${kind}`);
      const wf = await w.publish(w.admin, steps(step('s1', kind, params(w))));
      for (let round = 0; round < 3; round++) {
        const lead = await w.lead(); // not drained: the published automation itself has not touched this lead
        const before = await w.row(lead);
        const req = await w.request(wf, lead, kind, params(w));
        await Promise.all([w.callAction(req), w.callAction(req)]);
        await w.callAction(req); // and once more, later
        expect((await w.row(lead)).version, `round ${round}`).toBe(before.version + 1);
        const changed = (await w.auditOf(lead)).filter((a) => a.action !== 'inquiry.created');
        expect(changed, `round ${round}`).toHaveLength(1);
        expect(changed[0]?.actor_type).toBe('automation');
      }
    });

  it('assign to a named person: the same step key repeated at the same moment assigns once', async () => {
    const w = await world(lab, 'repeat-assign');
    const person = await w.member(['inquiries.view', 'locations.view']);
    const wf = await w.publish(w.admin, steps(step('s1', 'assign', P.person(person.id))));
    for (let round = 0; round < 3; round++) {
      const lead = await w.lead();
      const before = await w.row(lead);
      const req = await w.request(wf, lead, 'assign', P.person(person.id));
      await Promise.all([w.callAction(req), w.callAction(req)]);
      const after = await w.row(lead);
      expect(after.assignee_membership_id).toBe(person.id);
      expect(after.version).toBe(before.version + 1);
    }
  });

  it('a crash before the commit leaves nothing; the retry then changes the lead once', async () => {
    const w = await world(lab, 'crash');
    const wf = await w.publish(w.admin, steps(step('s1', 'change_stage', P.stage(w.stage('contacted')))));
    const lead = await w.lead();
    const before = await w.row(lead);
    const req = await w.request(wf, lead, 'change_stage', P.stage(w.stage('contacted')));
    const impl = lab.worker.automation.actionImpl('change_stage');
    expect(impl).toBeDefined();
    await expect(
      w.t.db.withTenant(w.tenant.tenantId, async (tx) => {
        await impl?.(tx, req);
        throw new Error('crash before commit');
      }),
    ).rejects.toThrow('crash before commit');
    expect(await w.row(lead)).toMatchObject({ stage_key: 'new', version: before.version });
    expect(await w.stageChanges(lead)).toEqual([]);
    await w.callAction(req);
    await w.callAction(req);
    expect((await w.row(lead)).stage_key).toBe('contacted');
    expect(await w.stageChanges(lead)).toHaveLength(1);
  });

  it('two workers at the same moment: every lead is changed once and every step is logged once', async () => {
    const w = await world(lab, 'two-workers');
    const wf = await w.publish(w.admin, steps(step('s1', 'change_stage', P.stage(w.stage('contacted')))));
    const leads: string[] = [];
    for (let i = 0; i < 4; i++) leads.push(await w.lead());
    await w.drainTogether();
    for (const id of leads) {
      expect((await w.row(id)).stage_key).toBe('contacted');
      expect(await w.stageChanges(id)).toHaveLength(1);
      expect(await w.lines(wf, id)).toEqual(['s1:done']);
    }
    expect(await w.done(wf, 's1')).toBe(4);
  });
});

// ---- staff work is not undone ---------------------------------------------------------------------------------------------
describe('staff work is not undone by a held run', () => {
  it('stage set, the run waits, staff move the lead, the run goes on: the staff stage stays and the stage is set once', async () => {
    const w = await world(lab, 'staff');
    const wf = await w.publish(
      w.admin,
      steps(
        step('s1', 'change_stage', P.stage(w.stage('contacted'))),
        wait('w1', HOUR),
        step('s2', 'change_field', P.field(w.field('note_a'), 'later')),
      ),
    );
    const lead = await w.lead();
    await w.drain();
    expect((await w.row(lead)).stage_key).toBe('contacted');
    await w.move(lead, 'booked'); // staff, while the run waits
    lab.clock.advance(HOUR + 60_000);
    await w.drain();
    expect((await w.row(lead)).stage_key).toBe('booked');
    expect(await w.value(lead, 'note_a')).toBe('later');
    expect((await w.stageChanges(lead)).map((c) => c.origin)).toEqual(['automation', 'user']);
    expect(await w.done(wf, 's1')).toBe(1);
  });
});

// ---- closed leads ---------------------------------------------------------------------------------------------------------
describe('a won or lost lead is left alone unless chosen', () => {
  it('"set the stage" leaves a won lead (record_closed) by default and moves it when the step says so', async () => {
    const w = await world(lab, 'closed');
    const stay = await w.publish(w.admin, steps(step('s1', 'change_stage', P.stage(w.stage('contacted')))));
    const won = await w.lead();
    await w.move(won, 'won'); // before the worker reads the created event
    const lost = await w.lead();
    await w.move(lost, 'lost', 'price');
    await w.drain();
    expect((await w.row(won)).stage_key).toBe('won');
    expect((await w.row(lost)).stage_key).toBe('lost');
    expect(await w.lines(stay, won)).toEqual(['s1:record_closed']);
    expect(await w.lines(stay, lost)).toEqual(['s1:record_closed']);
    expect(await w.done(stay)).toBe(0);

    const w2 = await world(lab, 'closed-move');
    const move = await w2.publish(
      w2.admin,
      steps(step('s1', 'change_stage', P.stage(w2.stage('contacted'), { if_closed: 'move' }))),
    );
    const leadB = await w2.lead();
    await w2.move(leadB, 'won');
    await w2.drain();
    expect((await w2.row(leadB)).stage_key).toBe('contacted');
    expect(await w2.lines(move, leadB)).toEqual(['s1:done']);
  });
});

// ---- the unique clash ----------------------------------------------------------------------------------------------------
describe('a clash on a unique field does not break the run', () => {
  it('the value is used by another lead: the step says value_duplicate and the run goes on to its next step', async () => {
    const w = await world(lab, 'unique');
    const code = await w.newField('code_u', { unique: true });
    const first = await w.lead();
    await w.write(first, [[code, 'DUP-1']]);
    const wf = await w.publish(
      w.admin,
      steps(
        step('s1', 'change_field', P.field(code, 'DUP-1')),
        step('s2', 'change_field', P.field(w.field('note_a'), 'after')),
      ),
    );
    const second = await w.lead();
    await w.drain();
    expect(await w.lines(wf, second)).toEqual(['s1:value_duplicate', 's2:done']);
    expect(await w.value(second, 'note_a')).toBe('after');
    expect(await w.value(second, 'code_u')).toBeUndefined();
    expect(await w.value(first, 'code_u')).toBe('DUP-1');
    expect((await deadItems(w))[0]?.n).toBe(0);
  });

  for (let round = 0; round < 3; round++)
    it(`two leads race for one unique value (round ${round + 1}): one gets it, the other run goes on to its next step`, async () => {
      const w = await world(lab, `unique-race-${round}`);
      const code = await w.newField('code_u', { unique: true });
      const wf = await w.publish(
        w.admin,
        steps(
          step('s1', 'change_field', P.field(code, `RACE-${round}`)),
          step('s2', 'change_field', P.field(w.field('note_a'), 'after')),
        ),
      );
      const [a, b] = [await w.lead(), await w.lead()];
      await w.drainTogether();
      const values = [await w.value(a, 'code_u'), await w.value(b, 'code_u')];
      expect(values.filter((v) => v === `RACE-${round}`)).toHaveLength(1);
      const lines = [...(await w.lines(wf, a)), ...(await w.lines(wf, b))].sort();
      expect(lines).toEqual(['s1:done', 's1:value_duplicate', 's2:done', 's2:done']);
      expect((await deadItems(w))[0]?.n).toBe(0);
    });
});

// ---- value rules at run time --------------------------------------------------------------------------------------------
describe('values at run time', () => {
  it('a filled field is replaced by default and kept when the step says "keep" (field_filled)', async () => {
    const w = await world(lab, 'filled');
    await w.publish(w.admin, steps(step('s1', 'change_field', P.field(w.field('note_a'), 'new value'))));
    const lead = await w.lead();
    await w.write(lead, [[w.field('note_a'), 'old value']]);
    await w.drain();
    expect(await w.value(lead, 'note_a')).toBe('new value');

    const w2 = await world(lab, 'filled-keep');
    const keep = await w2.publish(
      w2.admin,
      steps(step('s1', 'change_field', P.field(w2.field('note_b'), 'second', { if_filled: 'keep' }))),
    );
    const lead2 = await w2.lead();
    await w2.write(lead2, [[w2.field('note_b'), 'mine']]);
    await w2.drain();
    expect(await w2.value(lead2, 'note_b')).toBe('mine');
    expect(await w2.lines(keep, lead2)).toEqual(['s1:field_filled']);
  });

  it('a value that does not fit the field (planted in a stored definition) is skipped with value_does_not_fit; nothing is cut or guessed', async () => {
    const w = await world(lab, 'fit');
    const num = await w.newField('amount', { type: 'number' });
    const wf = await w.publish(w.admin, steps(step('s1', 'change_field', P.field(w.field('note_a'), 'x'))));
    await w.plant(
      wf,
      steps(
        step('s1', 'change_field', P.field(num, 'twelve')),
        step('s2', 'change_field', P.field(w.field('note_b'), 'y')),
      ),
    );
    const lead = await w.lead();
    await w.drain();
    expect(await w.lines(wf, lead)).toEqual(['s1:value_does_not_fit', 's2:done']);
    expect(await w.value(lead, 'amount')).toBeUndefined();
  });
});

// ---- activity ------------------------------------------------------------------------------------------------------------
describe('what counts as activity', () => {
  it("an automation's field, stage and Location change leave last_activity_at alone", async () => {
    const w = await world(lab, 'activity-no');
    await w.publish(
      w.admin,
      steps(
        step('s1', 'change_field', P.field(w.field('note_a'), 'a')),
        step('s2', 'change_stage', P.stage(w.stage('contacted'))),
        step('s3', 'change_location', P.location(w.loc2)),
      ),
    );
    const lead = await w.lead();
    const before = await w.row(lead);
    lab.clock.advance(2 * DAY);
    await w.drain();
    const after = await w.row(lead);
    expect(after.stage_key).toBe('contacted');
    expect(after.location_id).toBe(w.loc2);
    expect(after.last_activity_at.getTime()).toBe(before.last_activity_at.getTime());
  });

  it('an assignment counts as activity, to a named person', async () => {
    const w = await world(lab, 'activity-named');
    const person = await w.member(['inquiries.view', 'locations.view']);
    await w.publish(w.admin, steps(step('s1', 'assign', P.person(person.id))));
    const lead = await w.lead();
    const before = await w.row(lead);
    lab.clock.advance(2 * DAY);
    await w.drain();
    const after = await w.row(lead);
    expect(after.assignee_membership_id).toBe(person.id);
    expect(after.last_activity_at.getTime()).toBeGreaterThan(before.last_activity_at.getTime());
  });

  it('an assignment by role counts as activity too (whatever made it)', async () => {
    const w = await world(lab, 'activity-role');
    const role = (
      await w.root.query('insert into iam.role (tenant_id, name) values ($1, $2) returning id', [
        w.tenant.tenantId,
        `reception-${uuidv7().slice(-6)}`,
      ])
    ).rows[0].id as string;
    const reception = await w.member(['inquiries.view', 'locations.view']);
    await w.root.query(
      `insert into iam.role_assignment (tenant_id, membership_id, role_id, scope_type) values ($1, $2, $3, 'tenant')`,
      [w.tenant.tenantId, reception.id, role],
    );
    await w.publish(w.admin, steps(step('s1', 'assign', { role_id: role })));
    const lead = await w.lead();
    const before = await w.row(lead);
    lab.clock.advance(2 * DAY);
    await w.drain();
    const after = await w.row(lead);
    expect(after.assignee_membership_id).toBe(reception.id);
    expect(after.last_activity_at.getTime()).toBeGreaterThan(before.last_activity_at.getTime());
  });
});

// ---- blocked ------------------------------------------------------------------------------------------------------------
describe('a target that is gone blocks the Setup, with one notice a day, and the lead is not touched', () => {
  type Case = {
    name: string;
    code: string;
    build: (w: World) => Promise<{ kind: string; params: Record<string, string> }>;
    spoil: (w: World, params: Record<string, string>) => Promise<unknown>;
  };
  const cases: Case[] = [
    {
      name: 'a retired stage',
      code: 'blocked_stage',
      build: async (w) => ({ kind: 'change_stage', params: P.stage(w.stage('contacted')) }),
      spoil: (w) =>
        w.root.query('update inquiry.stage set retired_at = now() where id = $1', [w.stage('contacted')]),
    },
    {
      name: 'a retired lost reason',
      code: 'blocked_lost_reason',
      build: async (w) => ({
        kind: 'change_stage',
        params: P.stage(w.stage('lost'), { lost_reason_id: w.reason('other') }),
      }),
      spoil: (w) =>
        w.root.query('update inquiry.lost_reason set retired_at = now() where id = $1', [w.reason('other')]),
    },
    {
      name: 'a Location that is gone',
      code: 'blocked_location',
      build: async (w) => ({ kind: 'change_location', params: P.location(w.loc2) }),
      spoil: (w) => w.root.query('delete from platform.location where id = $1', [w.loc2]),
    },
    {
      name: 'a person who left',
      code: 'blocked_person',
      build: async (w) => {
        const p = await w.member(['inquiries.view', 'locations.view']);
        return { kind: 'assign', params: P.person(p.id) };
      },
      spoil: (w, params) =>
        w.root.query("update iam.membership set status = 'removed' where id = $1", [params.membership_id]),
    },
    {
      name: 'an archived field',
      code: 'blocked_target_field',
      build: async (w) => ({ kind: 'change_field', params: P.field(w.field('note_a'), 'x') }),
      spoil: (w) =>
        w.root.query("update platform.field_definition set status = 'archived' where id = $1", [
          w.field('note_a').id,
        ]),
    },
  ];
  for (const c of cases)
    it(`${c.name}: the run is blocked with ${c.code}, ONE notice goes to the administrators' Task list for two leads on one day, the leads stay as they were`, async () => {
      const w = await world(lab, c.code);
      const { kind, params } = await c.build(w);
      const wf = await w.publish(w.admin, steps(step('s1', kind, params)));
      await c.spoil(w, params);
      const first = await w.lead();
      const second = await w.lead();
      const before = [await w.row(first), await w.row(second)];
      await w.drain();
      for (const id of [first, second]) {
        const runs = await w.runs(wf, id);
        expect(runs).toHaveLength(1);
        expect(runs[0]).toMatchObject({ state: 'blocked', reason: c.code });
      }
      expect(await w.notices(wf)).toBe(1);
      expect(await w.done(wf)).toBe(0);
      const after = [await w.row(first), await w.row(second)];
      for (const i of [0, 1]) {
        expect(after[i]?.version).toBe(before[i]?.version);
        expect(after[i]?.stage_key).toBe(before[i]?.stage_key);
        expect(after[i]?.location_id).toBe(before[i]?.location_id);
        expect(after[i]?.assignee_membership_id).toBe(before[i]?.assignee_membership_id);
      }
    });

  it('a person who left: Setup 1 blocks with its notice and Setup 2 still runs', async () => {
    const w = await world(lab, 'person-two-setups');
    const p = await w.member(['inquiries.view', 'locations.view']);
    const wf = await w.publish(w.admin, steps(step('s1', 'assign', P.person(p.id))));
    const setup = (id: string, s: unknown[]) => ({ id, title: '', mode: 'none', conditions: [], steps: s });
    // several Setups cannot be published yet (the gate is closed until 08d): stored below the application, as 08a2 does
    await w.plant(wf, {
      setups: [
        setup('one', [step('s1', 'assign', P.person(p.id))]),
        setup('two', [step('s2', 'change_field', P.field(w.field('note_a'), 'second setup'))]),
      ],
    });
    await w.root.query("update iam.membership set status = 'removed' where id = $1", [p.id]);
    const lead = await w.lead();
    await w.drain();
    const runs = await w.runs(wf, lead);
    expect(runs.find((r) => r.setup_id === 'one')).toMatchObject({
      state: 'blocked',
      reason: 'blocked_person',
    });
    expect(runs.find((r) => r.setup_id === 'two')?.state).not.toBe('blocked');
    expect(await w.value(lead, 'note_a')).toBe('second setup');
    expect(await w.notices(wf)).toBe(1);
  });

  it('a field that became sensitive after publishing blocks the run and nothing is written', async () => {
    const w = await world(lab, 'became-sensitive');
    const f = await w.newField('later_sens');
    const wf = await w.publish(w.admin, steps(step('s1', 'change_field', P.field(f, 'x'))));
    await w.root.query(
      "update platform.field_definition set classification = 'sensitive', permission = 'sensitive_data.view' where id = $1",
      [f.id],
    );
    const lead = await w.lead();
    await w.drain();
    expect(await w.runs(wf, lead)).toMatchObject([{ state: 'blocked', reason: 'blocked_target_field' }]);
    expect(await w.value(lead, 'later_sens')).toBeUndefined();
  });
});

// ---- fields that cannot be set ----------------------------------------------------------------------------------------
describe('fields that cannot be set', () => {
  it('name, phone, e-mail, consent and the built-in fields cannot be named; an ordinary custom field can (the refusals are not blanket)', async () => {
    const w = await world(lab, 'builtin');
    for (const name of [
      'inquiry.name',
      'contact.name',
      'inquiry.phone',
      'contact.phone',
      'inquiry.email',
      'contact.email',
      'inquiry.consent',
      'contact.consent',
      'inquiry.first_source',
      'inquiry.notes',
    ])
      expect(
        await w.tryPublish(
          w.admin,
          steps(step('s1', 'change_field', { field: name, from: 'value', value: 'x' })),
        ),
        name,
      ).not.toBe('accepted');
    expect(
      await w.tryPublish(w.admin, steps(step('s1', 'change_field', P.field(w.field('note_a'), 'x')))),
    ).toBe('accepted');
  });

  it('a sensitive or health field the publisher can read is field_not_allowed; one they cannot read is unknown_field; an external one is field_external', async () => {
    const w = await world(lab, 'classes');
    const sens = await w.newField('sens', { classification: 'sensitive', permission: 'sensitive_data.view' });
    const health = await w.newField('health', { classification: 'health', permission: 'health_data.view' });
    const external = await w.newField('ext', { externalOwner: 'unite' });
    const required = await w.newField('req', { required: true });
    const reader = await w.member([...FULL, 'sensitive_data.view', 'health_data.view']);
    const code = async (actor: Actor, f: typeof sens) => {
      const r = await w.tryPublish(actor, steps(step('s1', 'change_field', P.field(f, 'x'))));
      return r === 'accepted' ? r : r.code;
    };
    expect(await code(reader, sens)).toBe('field_not_allowed');
    expect(await code(reader, health)).toBe('field_not_allowed');
    expect(await code(w.admin, sens)).toBe('unknown_field'); // the admin cannot read it: it answers like a missing field
    expect(await code(w.admin, health)).toBe('unknown_field');
    expect(await code(w.admin, external)).toBe('field_external');
    expect(await code(w.admin, required)).toBe('accepted'); // required is allowed; the action never empties a field
  });

  it('a typed value that looks like an e-mail address or a phone number is refused with value_not_allowed; an ordinary word is accepted', async () => {
    const w = await world(lab, 'typed');
    for (const v of ['ottoline@example.invalid', '+971 50 555 0100', '   '])
      expect(
        await w.tryPublish(w.admin, steps(step('s1', 'change_field', P.field(w.field('note_a'), v)))),
        v,
      ).toMatchObject({ code: 'value_not_allowed' });
    expect(
      await w.tryPublish(w.admin, steps(step('s1', 'change_field', P.field(w.field('note_a'), 'implants')))),
    ).toBe('accepted');
  });
});

// ---- rights --------------------------------------------------------------------------------------------------------------
describe('the publisher must hold every right used, at publish and at resume', () => {
  it('without inquiries.manage each of the four actions is refused at publish; with it, accepted', async () => {
    const w = await world(lab, 'rights-publish');
    const person = await w.member(['inquiries.view']);
    const weak = await w.member(['workflows.manage', 'workflows.publish', 'tasks.manage', 'locations.view']);
    const kinds: [string, Record<string, string>][] = [
      ['change_field', P.field(w.field('note_a'), 'x')],
      ['change_stage', P.stage(w.stage('contacted'))],
      ['change_location', P.location(w.loc2)],
      ['assign', P.person(person.id)],
    ];
    for (const [kind, params] of kinds) {
      expect(await w.tryPublish(weak, steps(step('s1', kind, params))), kind).toMatchObject({
        code: 'forbidden',
      });
      expect(await w.tryPublish(w.admin, steps(step('s1', kind, params))), kind).toBe('accepted');
    }
  });

  it('a publisher without inquiries.manage cannot resume a paused automation; with the right, they can', async () => {
    const w = await world(lab, 'rights-resume');
    const wf = await w.publish(w.admin, steps(step('s1', 'change_stage', P.stage(w.stage('contacted')))));
    await w.inTenant(w.admin, (tx, access) =>
      pauseWorkflow(tx, { access, actor: w.admin, correlationId: uuidv7() }, wf),
    );
    const resumer = await w.member(['workflows.publish']);
    const resume = () =>
      w.inTenant(resumer, (tx, access) => resumeWorkflow(tx, resumeDeps(access as never, resumer), wf));
    await expect(resume()).rejects.toMatchObject({ code: 'forbidden' });
    expect(
      (
        await w.q<{ status: string }>(
          'select status from platform.workflow where tenant_id = $1 and id = $2',
          [wf],
        )
      )[0]?.status,
    ).toBe('paused');
    await grantPermissions(w.t.db, w.tenant.tenantId, resumer, ['inquiries.manage']);
    await expect(resume()).resolves.toBeDefined();
  });

  it('a field with a special right: allowed for a publisher who holds it (the run writes it), refused for one who does not, refused again once the right is taken away, and not resumable', async () => {
    const w = await world(lab, 'rights-field');
    const special = await w.newField('vip_note', { permission: 'contacts.view' });
    const holder = await w.member([...FULL, 'contacts.view']);
    const def = steps(step('s1', 'change_field', P.field(special, 'gold')));
    expect(await w.tryPublish(w.admin, def)).toMatchObject({ code: 'unknown_field' }); // the admin cannot read it
    const wf = await w.publish(holder, def);
    const lead = await w.lead();
    await w.drain();
    expect(await w.value(lead, 'vip_note')).toBe('gold'); // the run got exactly that one right for that one write
    await w.inTenant(holder, (tx, access) =>
      pauseWorkflow(tx, { access, actor: holder, correlationId: uuidv7() }, wf),
    );
    await w.root.query('delete from iam.role_assignment where tenant_id = $1 and membership_id = $2', [
      w.tenant.tenantId,
      holder.id,
    ]);
    await grantPermissions(w.t.db, w.tenant.tenantId, holder, FULL);
    expect(await w.tryPublish(holder, def)).toMatchObject({ code: 'unknown_field' });
    await expect(
      w.inTenant(holder, (tx, access) => resumeWorkflow(tx, resumeDeps(access as never, holder), wf)),
    ).rejects.toBeDefined();
  });
});

// ---- chains ---------------------------------------------------------------------------------------------------------------
describe('a change by an automation starts another automation only if that one was published with the chain right', () => {
  const notify = steps(step('s1', 'notify_staff', { notice: 'changed_alert' }));
  it('"stage changed" without the right never starts from the automation\'s move; with the right it starts once, one level deeper', async () => {
    const w = await world(lab, 'chain');
    const mover = await w.publish(w.admin, steps(step('s1', 'change_stage', P.stage(w.stage('contacted')))));
    const plain = await w.publish(w.admin, notify, { trigger: 'inquiry.stage_changed' });
    expect(
      await w.tryPublish(w.admin, notify, { trigger: 'inquiry.stage_changed', chained: true }),
    ).toMatchObject({
      code: 'forbidden',
    });
    const chainer = await w.member([...FULL, 'workflows.publish_chained']);
    const chained = await w.publish(chainer, notify, { trigger: 'inquiry.stage_changed', chained: true });
    const lead = await w.lead();
    await w.drain();
    expect((await w.row(lead)).stage_key).toBe('contacted');
    expect(await w.runs(mover, lead)).toHaveLength(1);
    expect(await w.runs(plain, lead)).toEqual([]);
    const c = await w.runs(chained, lead);
    expect(c).toHaveLength(1);
    expect(c[0]?.chain_depth).toBe(1);
  });

  it('"set the stage, then set a field" still starts the chained "stage changed" automation exactly once', async () => {
    const w = await world(lab, 'chain-two');
    const chainer = await w.member([...FULL, 'workflows.publish_chained']);
    const chained = await w.publish(chainer, notify, { trigger: 'inquiry.stage_changed', chained: true });
    await w.publish(
      w.admin,
      steps(
        step('s1', 'change_stage', P.stage(w.stage('contacted'))),
        step('s2', 'change_field', P.field(w.field('note_a'), 'x')),
      ),
    );
    const lead = await w.lead();
    await w.drain();
    expect(await w.value(lead, 'note_a')).toBe('x');
    expect(await w.runs(chained, lead)).toHaveLength(1);
  });

  it('a chained "stage changed" automation that itself sets the stage is refused at publish (a loop)', async () => {
    const w = await world(lab, 'chain-loop');
    const chainer = await w.member([...FULL, 'workflows.publish_chained']);
    // refused for the loop itself (the action declares that it publishes "stage changed"), not for anything else
    expect(
      await w.tryPublish(chainer, steps(step('s1', 'change_stage', P.stage(w.stage('booked')))), {
        trigger: 'inquiry.stage_changed',
        chained: true,
      }),
    ).toEqual({ field: 'emits', code: 'cycle' });
  });
});

// ---- isolation ------------------------------------------------------------------------------------------------------------
describe("isolation: another tenant's target is refused at publish and again at run time", () => {
  it("a field, stage, lost reason, Location and person of tenant A named by tenant B are refused exactly like ids that never existed; B's own are accepted", async () => {
    const a = await world(lab, 'iso-a');
    const b = await world(lab, 'iso-b');
    const personA = await a.member(['inquiries.view']);
    const personB = await b.member(['inquiries.view']);
    const never = uuidv7();
    type Ids = { field: string; stage: string; reason: string; location: string; person: string };
    const fieldId = (w: World) => `inquiry.cf_${w.field('note_a').id.replaceAll('-', '')}`;
    const own: Ids = {
      field: fieldId(b),
      stage: b.stage('contacted'),
      reason: b.reason('price'),
      location: b.loc2,
      person: personB.id,
    };
    const foreign: Ids = {
      field: fieldId(a),
      stage: a.stage('contacted'),
      reason: a.reason('price'),
      location: a.loc2,
      person: personA.id,
    };
    const unknown: Ids = {
      field: `inquiry.cf_${never.replaceAll('-', '')}`,
      stage: never,
      reason: never,
      location: never,
      person: never,
    };
    const make: [string, (ids: Ids) => [string, Record<string, string>]][] = [
      ['field', (id) => ['change_field', { field: id.field, from: 'value', value: 'x' }]],
      ['stage', (id) => ['change_stage', P.stage(id.stage)]],
      ['lost reason', (id) => ['change_stage', P.stage(b.stage('lost'), { lost_reason_id: id.reason })]],
      ['location', (id) => ['change_location', P.location(id.location)]],
      ['person', (id) => ['assign', P.person(id.person)]],
    ];
    for (const [name, fn] of make) {
      const attempt = (ids: Ids) => {
        const [kind, params] = fn(ids);
        return b.tryPublish(b.admin, steps(step('s1', kind, params)));
      };
      const fromA = await attempt(foreign);
      expect(fromA, name).not.toBe('accepted');
      expect(fromA, `${name}: A's id answers like an id that never existed`).toEqual(await attempt(unknown));
      expect(await attempt(own), `${name}: B's own`).toBe('accepted');
    }
  });

  it("planted in a stored definition, another tenant's stage, Location, person and field block the run and change nothing in either tenant", async () => {
    const a = await world(lab, 'iso-run-a');
    const b = await world(lab, 'iso-run-b');
    const personA = await a.member(['inquiries.view']);
    const personB = await b.member(['inquiries.view']);
    const plants: [string, string, Record<string, string>, Record<string, string>, string][] = [
      [
        'change_stage',
        'stage',
        P.stage(b.stage('contacted')),
        P.stage(a.stage('contacted')),
        'blocked_stage',
      ],
      ['change_location', 'location', P.location(b.loc2), P.location(a.loc2), 'blocked_location'],
      ['assign', 'person', P.person(personB.id), P.person(personA.id), 'blocked_person'],
      [
        'change_field',
        'field',
        P.field(b.field('note_a'), 'x'),
        P.field(a.field('note_a'), 'x'),
        'blocked_target_field',
      ],
    ];
    for (const [kind, name, ownParams, foreignParams, code] of plants) {
      const wf = await b.publish(b.admin, steps(step('s1', kind, ownParams)));
      await b.plant(wf, steps(step('s1', kind, foreignParams)));
      const leadB = await b.lead();
      const leadA = await a.lead(); // A has no automation: its lead must stay as it is
      const beforeA = await a.row(leadA);
      const beforeB = await b.row(leadB);
      await b.drain();
      await a.drain();
      expect(await b.runs(wf, leadB), name).toMatchObject([{ state: 'blocked', reason: code }]);
      const afterB = await b.row(leadB);
      expect(
        {
          v: afterB.version,
          s: afterB.stage_key,
          l: afterB.location_id,
          p: afterB.assignee_membership_id,
          c: afterB.custom_values,
        },
        name,
      ).toEqual({
        v: beforeB.version,
        s: beforeB.stage_key,
        l: beforeB.location_id,
        p: beforeB.assignee_membership_id,
        c: beforeB.custom_values,
      });
      const afterA = await a.row(leadA);
      expect({ v: afterA.version, s: afterA.stage_key, c: afterA.custom_values }, name).toEqual({
        v: beforeA.version,
        s: beforeA.stage_key,
        c: beforeA.custom_values,
      });
      await b.root.query("update platform.workflow set status = 'archived' where id = $1", [wf]); // out of the way of the next round
    }
    // B's own automation does work: the blocks above are not B being unable to act at all
    const ok = await b.publish(b.admin, steps(step('s1', 'change_stage', P.stage(b.stage('booked')))));
    const leadOk = await b.lead();
    await b.drain();
    expect((await b.row(leadOk)).stage_key).toBe('booked');
    expect(await b.runs(ok, leadOk)).toHaveLength(1);
  });
});
