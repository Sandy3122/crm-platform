// M16-08d, pull request B4: an automation with several Setups is PUBLISHED through the real HTTP routes, and then really run
// by the real worker, on PostgreSQL 18. Written from the outline (.local/m16-plans/m16-08d-b4-outline.md, DECIDED block first)
// and the task, not from the code. The engine's own Setup-by-Setup behaviour is proved in workflow-setups-run.test.ts with
// definitions stored below the application; THIS file proves it through publish, the way a business reaches it.
//
//   double message first (outline "Tests" 1 to 5)
//   1  two Setups, one event: each Setup acts once; the same event delivered again, also with its "seen" mark gone: no second act
//   2  two workers take the same event at the same moment (a second copy of its queue item), repeated: once per Setup
//   3  republish while Setup 1 waits: nothing done twice, the waiting run stays on its own version
//   4  pause, then resume: one act per Setup, nothing for the lead made while paused
//   5  Setup 1 fails on every attempt: Setup 2 still acts, once
//   more (the coordinator's list)
//   a  a Setup whose conditions are false hands on (the history says so), a true one acts
//   c  remove a Setup, publish, add it again the builder's way (a new id), publish: never refused; going back to the earlier
//      version is possible; an old id sent by hand with other steps is refused
//   d  pause while Setup 1 is waiting to be looked at: Setup 2 does not start; after the resume both act once
//   e  the circuit breaker counts every Setup of the automation together and pauses the whole automation
//   f  an automation with one Setup behaves exactly as the older form
//   and  a stored definition that cannot be read is still refused at publish; another business gets 404 and starts nothing
//
// Not covered here: the message send of a Setup under the hourly cap (workflow-several-setups-cap-api.test.ts), reminders set
// up again after a restore or a move (workflow-setups-move.test.ts), the words on the screen, the low gaps of 08a2 part 2.
// Synthetic data only; time from the TestClock.
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { WORKFLOW_EVENT_KIND } from '../src/platform/automation/engine.ts';
import { catalogueId } from '../src/platform/fields/index.ts';
import { uuidv7 } from '../src/platform/ids.ts';
import { WorkerPool } from '../src/platform/work/index.ts';
import {
  BUILDER,
  bootHttp,
  call,
  errorsOf,
  type Http,
  type Json,
  sessionFor,
} from './support/workflow-http.ts';
import { step, type World, world } from './support/workflow-lead.ts';

let h: Http;
beforeAll(async () => {
  h = await bootHttp();
}, 180_000);
afterAll(async () => {
  await h?.stop();
});

const TRIGGER = 'inquiry.created';
const MIN = 60_000;
const HOUR = 60 * MIN;
const unique = () =>
  uuidv7()
    .slice(-8)
    .replace(/\d/g, (d) => 'ghijklmnop'[Number(d)] as string);

// ---- definitions -------------------------------------------------------------------------------------------------------
const ref = (w: World, key: string) => catalogueId(w.field(key));
const setValue = (w: World, id: string, key: string, value: string) =>
  step(id, 'change_field', { field: ref(w, key), from: 'value', value });
const waitFor = (id: string, durationMs: number): Json => ({ id, type: 'wait', durationMs });
const setup = (id: string, mode: string, conditions: Json[], steps: Json[]): Json => ({
  id,
  title: '',
  mode,
  conditions,
  steps,
});
const stageIs = (id: string, stageId: string): Json => ({
  id,
  type: 'condition',
  kind: 'fact',
  fact: 'inquiry.stage',
  op: 'eq',
  value: stageId,
});
const S1 = 'setup_1';
const S2 = 'setup_a1b2c3d4e5f6';
const S3 = 'setup_k9m2x7q4w1z8';
/** two Setups with no conditions: Setup 1 fills note_a, Setup 2 fills note_b */
const two = (w: World): Json => ({
  setups: [
    setup(S1, 'none', [], [setValue(w, 'a1', 'note_a', 'one')]),
    setup(S2, 'none', [], [setValue(w, 'b1', 'note_b', 'two')]),
  ],
});

// ---- the real routes ---------------------------------------------------------------------------------------------------
async function business(label: string) {
  const w = await world(h.lab, label);
  return {
    w,
    cookie: await sessionFor(h, w, BUILDER),
    viewer: await sessionFor(h, w, ['workflows.view']),
  };
}
const make = async (cookie: string, definition: Json, trigger = TRIGGER) => {
  const a = await call(h, cookie, 'POST', '/v1/workflows', {
    name: `several ${unique()}`,
    trigger_event: trigger,
    definition,
  });
  expect(a.status, `create: ${a.text}`).toBe(201);
  return a.body.id as string;
};
const publish = (cookie: string, id: string) => call(h, cookie, 'POST', `/v1/workflows/${id}/publish`, {});
/** create and publish through HTTP; the automation is live after this */
async function publishNew(cookie: string, definition: Json, trigger = TRIGGER): Promise<string> {
  const id = await make(cookie, definition, trigger);
  const r = await publish(cookie, id);
  expect(r.status, `publish: ${r.text}`).toBe(200);
  return id;
}
const detail = (cookie: string, id: string) => call(h, cookie, 'GET', `/v1/workflows/${id}`);
/** a new draft over a live automation: the version is read first (a draft of Setups is replaced only so) */
async function saveDraft(cookie: string, id: string, definition: Json, trigger = TRIGGER) {
  const etag = (await detail(cookie, id)).etag ?? '';
  return call(
    h,
    cookie,
    'PUT',
    `/v1/workflows/${id}/draft`,
    { trigger_event: trigger, definition },
    { 'if-match': etag },
  );
}
const pause = (cookie: string, id: string) => call(h, cookie, 'POST', `/v1/workflows/${id}/pause`);
const resume = (cookie: string, id: string) => call(h, cookie, 'POST', `/v1/workflows/${id}/resume`);
/** the run list as staff read it */
async function history(cookie: string, id: string) {
  const r = await call(h, cookie, 'GET', `/v1/workflows/${id}/runs?limit=200`);
  expect(r.status, r.text).toBe(200);
  return (
    r.body.data as { id: string; setup_id: string | null; state: string; reason: string | null }[]
  ).sort((a, b) => (a.id < b.id ? -1 : 1));
}
/** `{ setup id: 'state:reason' }` as staff read it (one lead in the business) */
const bySetup = async (cookie: string, id: string) =>
  Object.fromEntries(
    (await history(cookie, id)).map((r) => [r.setup_id ?? 'null', `${r.state}:${r.reason ?? ''}`]),
  );

/** every step of the automation, once: `a1` and `b1` are the steps of `two` */
const eachOnce = async (w: World, wf: string, steps: string[], times = 1) => {
  for (const s of steps) expect(await w.done(wf, s), `step ${s}`).toBe(times);
};
const eventOf = async (w: World, leadId: string) => (await w.eventsOf(leadId, TRIGGER))[0]?.id as string;
const copyEventItem = (w: World, eventId: string) =>
  w.root.query(
    `insert into platform.work_item (tenant_id, kind, pool, priority, ordering_key, dedupe_key, runs_in_maintenance,
                                     runs_when_suspended, not_before, ref_type, ref_id, correlation_id)
     select tenant_id, kind, pool, priority, ordering_key, null, runs_in_maintenance, runs_when_suspended,
            not_before, ref_type, ref_id, correlation_id
       from platform.work_item where kind = $1 and ref_id = $2 limit 1`,
    [WORKFLOW_EVENT_KIND, eventId],
  );

// ====================================================================================================================
describe('one event, two published Setups: each acts once, however often the event comes', () => {
  it('publish two Setups over HTTP, make a lead: each Setup acts once; the same event delivered again, also with its "seen" mark gone, adds nothing', async () => {
    const { w, cookie, viewer } = await business('twice');
    const wf = await publishNew(cookie, two(w));
    const lead = await w.lead();
    await w.drain();
    expect((await w.runs(wf, lead)).map((r) => `${r.setup_id}:${r.state}`)).toEqual([
      `${S1}:completed`,
      `${S2}:completed`,
    ]);
    await eachOnce(w, wf, ['a1', 'b1']);
    expect(await w.value(lead, 'note_a')).toBe('one');
    expect(await w.value(lead, 'note_b')).toBe('two');
    // staff read the same two runs over HTTP, each by its Setup id
    expect(await bySetup(viewer, wf)).toEqual({ [S1]: 'completed:', [S2]: 'completed:' });

    const eventId = await eventOf(w, lead);
    for (const forgetSeen of [false, true]) {
      if (forgetSeen)
        await w.root.query(
          "delete from platform.processed_event where consumer = 'workflow' and event_id = $1",
          [eventId],
        );
      await w.root.query(
        'update platform.work_item set state = $3, finished_at = null, not_before = $2 where kind = $4 and ref_id = $1',
        [eventId, w.clock.now(), 'ready', WORKFLOW_EVENT_KIND],
      );
      await w.drain();
      expect((await w.runs(wf, lead)).length, `seen mark forgotten: ${forgetSeen}`).toBe(2);
      await eachOnce(w, wf, ['a1', 'b1']);
    }
  });

  it('two workers take the same event at the same moment (two copies of its queue item), repeated: one act per Setup each round', async () => {
    const { w, cookie } = await business('two-workers');
    const wf = await publishNew(cookie, two(w));
    for (let round = 1; round <= 4; round++) {
      const lead = await w.lead();
      await copyEventItem(w, await eventOf(w, lead));
      await w.drainTogether();
      expect(
        (await w.runs(wf, lead)).map((r) => r.setup_id),
        `round ${round}`,
      ).toEqual([S1, S2]);
      expect(await w.value(lead, 'note_a'), `round ${round}`).toBe('one');
    }
    // four leads, two Setups: eight acts and not one more
    await eachOnce(w, wf, ['a1', 'b1'], 4);
  });

  it('a republish while Setup 1 waits: nothing is done twice, and the waiting run finishes on the version it started with', async () => {
    const { w, cookie } = await business('republish');
    const v1: Json = {
      setups: [
        setup(S1, 'none', [], [waitFor('w1', 2 * HOUR), setValue(w, 'a1', 'note_a', 'one')]),
        setup(S2, 'none', [], [setValue(w, 'b1', 'note_b', 'two')]),
      ],
    };
    const wf = await publishNew(cookie, v1);
    const lead = await w.lead();
    await w.drain();
    expect((await w.runs(wf, lead)).map((r) => `${r.setup_id}:${r.state}`)).toEqual([
      `${S1}:waiting`,
      `${S2}:completed`,
    ]);
    await eachOnce(w, wf, ['b1']);
    // the business edits Setup 1 and publishes again while the first run still waits
    const v2: Json = {
      setups: [
        setup(
          S1,
          'none',
          [],
          [waitFor('w1', 2 * HOUR), setValue(w, 'a1', 'note_a', 'one'), setValue(w, 'a2', 'note_b', 'more')],
        ),
        setup(S2, 'none', [], [setValue(w, 'b1', 'note_b', 'two')]),
      ],
    };
    expect((await saveDraft(cookie, wf, v2)).status).toBe(204);
    const again = await publish(cookie, wf);
    expect(again.status, again.text).toBe(200);
    expect((await detail(cookie, wf)).body.version).toBe(2);
    w.clock.advance(3 * HOUR);
    await w.drain();
    // the old run acted once, with ITS steps (version 1: no a2); Setup 2 was not run again for the old event
    await eachOnce(w, wf, ['a1', 'b1']);
    expect(await w.done(wf, 'a2')).toBe(0);
    const old = await w.runs(wf, lead);
    expect(old.map((r) => `${r.setup_id}:${r.state}`)).toEqual([`${S1}:completed`, `${S2}:completed`]);
    expect(
      (
        await w.q<{ workflow_version: number }>(
          'select workflow_version from platform.workflow_run where tenant_id = $1 and workflow_id = $2 and entity_id = $3',
          [wf, lead],
        )
      ).map((r) => r.workflow_version),
    ).toEqual([1, 1]);
    // a new lead runs the new version
    const next = await w.lead();
    await w.drain();
    w.clock.advance(3 * HOUR);
    await w.drain();
    expect(await w.done(wf, 'a2')).toBe(1);
    expect(await w.value(next, 'note_b')).toBe('more');
  });

  it('pause, then resume: the lead made while paused starts nothing; after the resume a new lead gets one act per Setup', async () => {
    const { w, cookie } = await business('resume');
    const wf = await publishNew(cookie, two(w));
    expect((await pause(cookie, wf)).status).toBe(204);
    const while_ = await w.lead();
    await w.drain();
    expect(await w.runs(wf, while_), 'nothing starts while paused').toHaveLength(0);
    const r = await resume(cookie, wf);
    expect(r.status, r.text).toBe(200);
    expect((await detail(cookie, wf)).body.status).toBe('active');
    const lead = await w.lead();
    await w.drain();
    expect((await w.runs(wf, lead)).map((x) => `${x.setup_id}:${x.state}`)).toEqual([
      `${S1}:completed`,
      `${S2}:completed`,
    ]);
    await eachOnce(w, wf, ['a1', 'b1']);
  });

  it('Setup 1 fails on every attempt: Setup 2 still acts, once, and Setup 1 never acts', async () => {
    const { w, cookie } = await business('fails');
    const wf = await publishNew(cookie, {
      setups: [
        setup(S1, 'none', [], [setValue(w, 'a1', 'note_a', 'boom')]),
        setup(S2, 'none', [], [setValue(w, 'b1', 'note_b', 'two')]),
      ],
    });
    // the database refuses the one write Setup 1 makes, however often it is tried
    await w.root.query(`create function public.m16b4_boom() returns trigger language plpgsql as
      $f$ begin raise exception 'm16b4 planted failure'; end $f$`);
    await w.root.query(`create trigger m16b4_boom before update on inquiry.inquiry for each row
      when (new.custom_values::text like '%boom%') execute function public.m16b4_boom()`);
    try {
      const lead = await w.lead();
      for (let i = 0; i < 24; i++) {
        await w.drain();
        w.clock.advance(20 * MIN);
      }
      await w.drain();
      expect(await w.done(wf, 'a1'), 'Setup 1 never succeeded').toBe(0);
      expect(await w.done(wf, 'b1'), 'Setup 2 acted once').toBe(1);
      expect(await w.value(lead, 'note_b')).toBe('two');
      expect(await w.value(lead, 'note_a')).toBeUndefined();
      // more time passes and more retries are made: still once
      for (let i = 0; i < 4; i++) {
        w.clock.advance(HOUR);
        await w.drain();
      }
      expect(await w.done(wf, 'b1')).toBe(1);
    } finally {
      await w.root.query('drop trigger m16b4_boom on inquiry.inquiry');
      await w.root.query('drop function public.m16b4_boom()');
    }
  });
});

// ====================================================================================================================
describe('a Setup whose conditions are false hands on', () => {
  it('Setup 1 matches and acts; Setup 2 does not match and acts on nothing; Setup 3 still acts; staff see the reason on Setup 2 only', async () => {
    const { w, cookie } = await business('not-matched');
    const wf = await publishNew(cookie, {
      setups: [
        setup(S1, 'all', [stageIs('c1', w.stage('new'))], [setValue(w, 'a1', 'note_a', 'one')]),
        setup(S2, 'all', [stageIs('c2', w.stage('contacted'))], [setValue(w, 'b1', 'note_b', 'two')]),
        setup(S3, 'none', [], [setValue(w, 'c1s', 'note_b', 'three')]),
      ],
    });
    const lead = await w.lead();
    await w.drain();
    expect(await bySetup(cookie, wf)).toEqual({
      [S1]: 'completed:',
      [S2]: 'exited:setup_not_matched',
      [S3]: 'completed:',
    });
    await eachOnce(w, wf, ['a1', 'c1s']);
    expect(await w.done(wf, 'b1'), 'the Setup that did not match did nothing').toBe(0);
    expect(await w.value(lead, 'note_a')).toBe('one');
    expect(await w.value(lead, 'note_b')).toBe('three');
  });
});

// ====================================================================================================================
describe('what the history says of a Setup condition, and of a condition step that stops a run', () => {
  /** the codes of one run's lines, by row id, as staff read them over HTTP */
  async function codes(cookie: string, wf: string, setupId: string): Promise<Record<string, string>> {
    const run = (await history(cookie, wf)).find((r) => r.setup_id === setupId);
    const d = await call(h, cookie, 'GET', `/v1/workflows/${wf}/runs/${run?.id}`);
    expect(d.status, d.text).toBe(200);
    return Object.fromEntries(
      (d.body.steps as { step_id: string; outcome_code: string }[]).map((x) => [x.step_id, x.outcome_code]),
    );
  }
  it('mode "any": a false condition is recorded as `setup_condition_false` and the Setup goes on; mode "all": the false one is recorded so and the Setup does not match; a condition STEP that stops the run keeps `condition_false`', async () => {
    const { w, cookie } = await business('cond-codes');
    const wf = await publishNew(cookie, {
      setups: [
        setup(
          S1,
          'any',
          [stageIs('c1', w.stage('new')), stageIs('c2', w.stage('contacted'))],
          [setValue(w, 'a1', 'note_a', 'one')],
        ),
        setup(S2, 'all', [stageIs('c3', w.stage('contacted'))], [setValue(w, 'b1', 'note_b', 'two')]),
        setup(S3, 'none', [], [stageIs('k1', w.stage('contacted')), setValue(w, 'c1s', 'note_b', 'three')]),
      ],
    });
    await w.lead();
    await w.drain();
    expect(await bySetup(cookie, wf)).toEqual({
      [S1]: 'completed:',
      [S2]: 'exited:setup_not_matched',
      [S3]: 'exited:condition_false',
    });
    expect(
      await codes(cookie, wf, S1),
      '"any": the false one is a Setup condition, the true one is true',
    ).toMatchObject({
      c1: 'condition_true',
      c2: 'setup_condition_false',
    });
    expect(await codes(cookie, wf, S2)).toMatchObject({ c3: 'setup_condition_false' });
    expect(await codes(cookie, wf, S3), 'a step that really stops keeps its own code').toMatchObject({
      k1: 'condition_false',
    });
    await eachOnce(w, wf, ['a1']);
    expect(await w.done(wf, 'b1')).toBe(0);
    expect(await w.done(wf, 'c1s'), 'the condition step stopped its own Setup before the action').toBe(0);
  });
});

// ====================================================================================================================
describe('removing a Setup and adding it back: never refused by a normal click', () => {
  it('v1 has Setup 1 and 2; v2 drops Setup 2; v3 adds the same steps under a new id (the builder way): all publish. Going back to v1 as it was also publishes', async () => {
    const { w, cookie } = await business('readd');
    const original = two(w);
    const wf = await publishNew(cookie, original);
    const lead = await w.lead(); // a run of each Setup exists: the automation "still has runs" of Setup 2
    await w.drain();
    expect((await w.runs(wf, lead)).map((r) => r.setup_id)).toEqual([S1, S2]);

    const dropped: Json = { setups: [(original.setups as Json[])[0] as Json] };
    expect((await saveDraft(cookie, wf, dropped)).status).toBe(204);
    expect((await publish(cookie, wf)).status, 'v2: Setup 2 removed').toBe(200);

    const readded: Json = {
      setups: [
        (original.setups as Json[])[0] as Json,
        { ...((original.setups as Json[])[1] as Json), id: S3 },
      ],
    };
    expect((await saveDraft(cookie, wf, readded)).status).toBe(204);
    const v3 = await publish(cookie, wf);
    expect(v3.status, `v3: the same steps under a new id: ${v3.text}`).toBe(200);
    expect((await detail(cookie, wf)).body.version).toBe(3);

    // back to the first version exactly as it was (the same ids, the same steps): possible
    expect((await saveDraft(cookie, wf, original)).status).toBe(204);
    const back = await publish(cookie, wf);
    expect(back.status, `v4: back to the earlier version: ${back.text}`).toBe(200);
  });

  it('an old Setup id sent by hand with OTHER steps, after a later version dropped it, is refused (400 `setups.id` `reused`); nothing is published', async () => {
    const { w, cookie } = await business('reuse');
    const original = two(w);
    const wf = await publishNew(cookie, original);
    const lead = await w.lead();
    await w.drain();
    expect((await w.runs(wf, lead)).length).toBe(2);
    const dropped: Json = { setups: [(original.setups as Json[])[0] as Json] };
    expect((await saveDraft(cookie, wf, dropped)).status).toBe(204);
    expect((await publish(cookie, wf)).status).toBe(200);

    // by hand: Setup 2's old id comes back with other steps
    const clash: Json = {
      setups: [
        (original.setups as Json[])[0] as Json,
        setup(S2, 'none', [], [setValue(w, 'z1', 'note_b', 'different')]),
      ],
    };
    expect((await saveDraft(cookie, wf, clash)).status, 'the draft itself may be saved').toBe(204);
    const refused = await publish(cookie, wf);
    expect(refused.status, refused.text).toBe(400);
    expect(errorsOf(refused)[0], 'the Setups, by what is wrong: the id came back').toEqual({
      field: 'setups.id',
      code: 'reused',
    });
    const live = await detail(cookie, wf);
    expect(live.body.version, 'still version 2: nothing was published').toBe(2);
    expect(live.body.definition, 'and the live definition is the one with Setup 1 only').toEqual(dropped);
  });
});

// ====================================================================================================================
describe('pause while Setup 1 waits to be looked at: Setup 2 does not start', () => {
  it('the run of Setup 1 exists but has not run; a pause stops the hand-on; after the resume each Setup acts once', async () => {
    const { w, cookie } = await business('pause-middle');
    const wf = await publishNew(cookie, two(w));
    // one item at a time, until the event has made the run of Setup 1 and nothing has looked at it yet
    const lead = await w.lead();
    const one = new WorkerPool(w.t.db, w.lab.worker.registry, w.clock, {
      pool: 'b',
      workerId: 'd-one',
      concurrency: 1,
      inflightCapPerTenant: 8,
    });
    for (let i = 0; i < 40 && (await w.runs(wf, lead)).length === 0; i++) await one.runOnce();
    expect(
      (await w.runs(wf, lead)).map((r) => `${r.setup_id}:${r.state}`),
      'the run exists, not looked at',
    ).toEqual([`${S1}:waiting`]);
    expect((await pause(cookie, wf)).status).toBe(204);
    await w.drain();
    w.clock.advance(2 * HOUR);
    await w.drain();
    expect(
      (await w.runs(wf, lead)).map((r) => `${r.setup_id}:${r.state}`),
      'nothing acted and Setup 2 was not started',
    ).toEqual([`${S1}:waiting`]);
    expect(await w.done(wf, 'a1')).toBe(0);
    expect(await w.done(wf, 'b1')).toBe(0);
    const later = await sessionFor(h, w, BUILDER); // two hours on the test clock: the first session is idle
    expect((await resume(later, wf)).status).toBe(200);
    await w.drain();
    expect((await w.runs(wf, lead)).map((r) => `${r.setup_id}:${r.state}`)).toEqual([
      `${S1}:completed`,
      `${S2}:completed`,
    ]);
    await eachOnce(w, wf, ['a1', 'b1']);
  });
});

// ====================================================================================================================
describe('the circuit breaker counts every Setup of the automation together', () => {
  it('the second lead reaches the limit at Setup 3: the whole automation is paused, Setup 3 has not acted; after the resume it acts once', async () => {
    const { w, cookie } = await business('breaker');
    const wf = await publishNew(cookie, {
      setups: [
        setup(S1, 'none', [], [setValue(w, 'a1', 'note_a', 'one')]),
        setup(S2, 'none', [], [setValue(w, 'b1', 'note_b', 'two')]),
        setup(S3, 'none', [], [setValue(w, 'c1', 'note_b', 'three')]),
      ],
    });
    const first = await w.lead();
    await w.drain();
    await eachOnce(w, wf, ['a1', 'b1', 'c1']);
    // the hour already holds 198 acts of this automation (the limit of a new automation is 200): 3 + 195
    const run = (await w.runs(wf, first))[0];
    await w.root.query(
      `insert into platform.workflow_action_log (tenant_id, workflow_id, run_id, step_id, action, execution_key, created_at)
       select $1, $2, $3, 'filler', 'change_field', 'filler-' || g, $4 from generate_series(1, 195) g`,
      [w.tenant.tenantId, wf, run?.id, w.clock.now()],
    );
    const second = await w.lead();
    await w.drain();
    // Setup 1 and 2 of the second lead brought the count to 200: the third act is not made, and the automation is paused
    const d = (await detail(cookie, wf)).body;
    expect(d.status).toBe('paused');
    expect(
      (
        await w.q<{ pause_reason: string | null }>(
          'select pause_reason from platform.workflow where tenant_id = $1 and id = $2',
          [wf],
        )
      )[0]?.pause_reason,
    ).toBe('circuit_breaker');
    expect(await w.done(wf, 'c1'), 'Setup 3 of the second lead has not acted').toBe(1);
    expect((await w.runs(wf, second)).map((r) => `${r.setup_id}:${r.state}`)).toEqual([
      `${S1}:completed`,
      `${S2}:completed`,
      `${S3}:waiting`,
    ]);
    // no new lead starts anything while it is paused
    const third = await w.lead();
    await w.drain();
    expect(await w.runs(wf, third)).toHaveLength(0);
    // the hour is over, the business resumes: Setup 3 acts for the second lead, once; the third lead is not started late
    w.clock.advance(HOUR + MIN);
    const later = await sessionFor(h, w, BUILDER);
    expect((await resume(later, wf)).status).toBe(200);
    await w.drain();
    expect(await w.done(wf, 'c1')).toBe(2);
    expect((await w.runs(wf, second)).map((r) => r.state)).toEqual(['completed', 'completed', 'completed']);
    expect(await w.runs(wf, third), 'and the lead made while paused is not started late').toHaveLength(0);
  });
});

// ====================================================================================================================
describe('an automation with one Setup behaves exactly as before', () => {
  it('one Setup in the new form and the older `steps` form: the same runs, the same history lines, the same acts; nothing is handed on', async () => {
    const { w, cookie } = await business('one');
    const steps = [
      setValue(w, 'a1', 'note_a', 'one'),
      waitFor('w1', HOUR),
      setValue(w, 'a2', 'note_b', 'two'),
    ];
    const newForm = await publishNew(cookie, { setups: [setup(S1, 'none', [], steps)] });
    const oldForm = await publishNew(cookie, { steps });
    const lead = await w.lead();
    await w.drain();
    w.clock.advance(2 * HOUR);
    await w.drain();
    for (const wf of [newForm, oldForm]) {
      const runs = await w.runs(wf, lead);
      expect(
        runs.map((r) => r.state),
        'one run',
      ).toEqual(['completed']);
      expect(
        (
          await w.q<{ next_setup_id: string | null }>(
            'select next_setup_id from platform.workflow_run where tenant_id = $1 and workflow_id = $2',
            [wf],
          )
        ).map((r) => r.next_setup_id),
        'nothing to hand on',
      ).toEqual([null]);
      await eachOnce(w, wf, ['a1', 'a2']);
    }
    expect(await w.lines(newForm, lead)).toEqual(await w.lines(oldForm, lead));
  });
});

// ====================================================================================================================
describe('what is still refused, and who is kept out', () => {
  it('a stored definition that cannot be read is refused at publish (400), whoever asks; the automation stays a draft', async () => {
    const { w, cookie } = await business('unreadable');
    const id = await make(cookie, two(w));
    await w.root.query('update platform.workflow set draft_definition = $2::jsonb where id = $1', [
      id,
      JSON.stringify({ setups: 'not a list' }),
    ]);
    const r = await publish(cookie, id);
    expect(r.status, r.text).toBe(400);
    const d = (await detail(cookie, id)).body;
    expect(d.status).toBe('draft');
    expect(d.version).toBe(0);
    // control: the same call on a readable definition publishes
    expect((await publish(cookie, await make(cookie, two(w)))).status).toBe(200);
  });

  it("another business cannot publish this business's two-Setup draft (404), starts nothing of it, and its own two Setups work", async () => {
    const a = await business('iso-a');
    const b = await business('iso-b');
    const draftA = await make(a.cookie, two(a.w));
    const refused = await publish(b.cookie, draftA);
    expect(refused.status, refused.text).toBe(404);
    expect((await detail(a.cookie, draftA)).body.status, "A's draft is untouched").toBe('draft');
    const wfB = await publishNew(b.cookie, two(b.w));
    expect((await publish(a.cookie, draftA)).status).toBe(200);
    const leadB = await b.w.lead();
    await b.w.drain();
    expect((await b.w.runs(wfB, leadB)).length, "B's own two Setups run").toBe(2);
    // a lead of B starts nothing of A, and a lead of A runs only A's automation
    const leadA = await a.w.lead();
    await a.w.drain();
    expect((await a.w.runs(draftA, leadA)).length).toBe(2);
    expect(await a.w.runs(draftA, leadB), "B's lead is not in A's runs").toHaveLength(0);
  });
});
