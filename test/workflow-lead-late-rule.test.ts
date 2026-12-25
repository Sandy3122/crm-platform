// M16-08c part 1: the start "lead stage changed" and the repaired late rule for "field changed" (plan: CHANGES AFTER THE PLAN
// CHECK point 2; DECIDED point 2). Written before the code, from the criteria and the plan, not from the implementation.
//
// The fault today (test 1 is the first): a "field changed" automation with a filter loses its start when ANOTHER field (or
// any other event) changes right after, because the late rule drops an event when any newer event of the record exists.
// The rule to hold afterwards:
//   * "field changed" with a filter: only a newer change of the SAME field (read from the event's changed fields, never
//     from the record version) makes the event late. A newer event of another type, or a change of another field, does not.
//   * "stage changed": only a newer STAGE event makes it late (`lateBy: 'same_type'`).
// Real PostgreSQL, the production wiring on both sides, events written first and read by the worker afterwards, so that
// "older event followed by a newer one" really happens. Synthetic data only.
//
// Not covered: the inactivity close starting "stage changed" (origin system); an unfiltered "field changed" automation (the
// plan does not change it, so no test pins it); a late event arriving through a real consumer lag (the same rows are made by
// writing first and reading after).
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { catalogueId } from '../src/platform/fields/index.ts';
import { type Lab, startLab, step, steps, world } from './support/workflow-lead.ts';

let lab: Lab;
beforeAll(async () => {
  lab = await startLab();
}, 180_000);
afterAll(async () => lab?.dispose());

const notify = steps(step('s1', 'notify_staff', { notice: 'changed_alert' }));

async function fieldWorld(label: string) {
  const w = await world(lab, label, { fields: false });
  const score = await w.newField('score', { type: 'number' });
  const visits = await w.newField('visits', { type: 'number' });
  return { w, score, visits };
}
const filtered = (f: { id: string }) =>
  ({
    triggerFilter: { changedField: catalogueId({ entityType: 'inquiry', id: f.id }) },
    steps: [step('s1', 'notify_staff', { notice: 'changed_alert' })],
  }) as unknown as ReturnType<typeof steps>;

describe('field changed with a filter: a newer change of ANOTHER field no longer drops the start', () => {
  it('TODAYS FAULT: score changes, visits changes right after, the worker reads both: the filter on score still starts exactly once', async () => {
    const { w, score, visits } = await fieldWorld('late-fault');
    const onScore = await w.publish(w.admin, filtered(score), { trigger: 'inquiry.field_changed' });
    const lead = await w.lead();
    await w.drain(); // the created event is read: no automation is on it
    await w.write(lead, [[score, 7]]);
    await w.write(lead, [[visits, 3]]); // a newer event, another field, before the worker has read the first
    await w.drain();
    expect(await w.runs(onScore, lead)).toHaveLength(1);
    await w.drain(); // reading again starts nothing more
    expect(await w.runs(onScore, lead)).toHaveLength(1);
  });

  it('an older change of the SAME field is skipped: two writes of score before the worker reads, one run (from the newer one)', async () => {
    const { w, score } = await fieldWorld('late-same');
    const onScore = await w.publish(w.admin, filtered(score), { trigger: 'inquiry.field_changed' });
    const lead = await w.lead();
    await w.drain();
    await w.write(lead, [[score, 1]]);
    await w.write(lead, [[score, 2]]);
    const events = await w.eventsOf(lead, 'inquiry.field_changed');
    expect(events).toHaveLength(2);
    await w.drain();
    const runs = await w.runs(onScore, lead);
    expect(runs).toHaveLength(1);
    expect(runs[0]?.trigger_event_id).toBe(events[1]?.id); // the newer event started it, the older was late
  });

  it('an older change followed only by ANOTHER TYPE of event (a stage move) still starts exactly once', async () => {
    const { w, score } = await fieldWorld('late-type');
    const onScore = await w.publish(w.admin, filtered(score), { trigger: 'inquiry.field_changed' });
    const lead = await w.lead();
    await w.drain();
    await w.write(lead, [[score, 5]]);
    await w.move(lead, 'contacted');
    await w.drain();
    expect(await w.runs(onScore, lead)).toHaveLength(1);
  });

  it('the older event changed score and visits, the newer one only visits: the score filter starts once, the visits filter only from the newer', async () => {
    const { w, score, visits } = await fieldWorld('late-two');
    const onScore = await w.publish(w.admin, filtered(score), { trigger: 'inquiry.field_changed' });
    const onVisits = await w.publish(w.admin, filtered(visits), { trigger: 'inquiry.field_changed' });
    const lead = await w.lead();
    await w.drain();
    await w.write(lead, [
      [score, 1],
      [visits, 1],
    ]);
    await w.write(lead, [[visits, 2]]);
    const events = await w.eventsOf(lead, 'inquiry.field_changed');
    await w.drain();
    expect(await w.runs(onScore, lead)).toHaveLength(1); // nothing newer changed score
    const v = await w.runs(onVisits, lead);
    expect(v).toHaveLength(1); // the older visits change is late, the newer one is not
    expect(v[0]?.trigger_event_id).toBe(events[1]?.id);
  });

  it('a filter on a field nobody changed still starts nothing (the filter itself is not weakened)', async () => {
    const { w, score, visits } = await fieldWorld('late-quiet');
    const onScore = await w.publish(w.admin, filtered(score), { trigger: 'inquiry.field_changed' });
    const lead = await w.lead();
    await w.drain();
    await w.write(lead, [[visits, 9]]);
    await w.move(lead, 'contacted');
    await w.drain();
    expect(await w.runs(onScore, lead)).toEqual([]);
  });

  it("another tenant's change never starts this tenant's filtered automation, and this tenant's own change does", async () => {
    const a = await fieldWorld('late-iso-a');
    const b = await fieldWorld('late-iso-b');
    const onA = await a.w.publish(a.w.admin, filtered(a.score), { trigger: 'inquiry.field_changed' });
    const onB = await b.w.publish(b.w.admin, filtered(b.score), { trigger: 'inquiry.field_changed' });
    const leadA = await a.w.lead();
    const leadB = await b.w.lead();
    await a.w.drain();
    await a.w.write(leadA, [[a.score, 1]]);
    await a.w.write(leadA, [[a.visits, 1]]);
    await a.w.drain();
    expect(await a.w.runs(onA, leadA)).toHaveLength(1);
    expect(await b.w.runs(onB)).toEqual([]);
    await b.w.write(leadB, [[b.score, 1]]);
    await b.w.drain();
    expect(await b.w.runs(onB, leadB)).toHaveLength(1); // B sees its own: the empty result above is not blindness
  });
});

describe('"lead stage changed" as a start', () => {
  it('a stage move starts the automation once; a field change alone does not', async () => {
    const { w, score } = await fieldWorld('stage-start');
    const wf = await w.publish(w.admin, notify, { trigger: 'inquiry.stage_changed' });
    const lead = await w.lead();
    await w.drain();
    await w.write(lead, [[score, 3]]);
    await w.drain();
    expect(await w.runs(wf, lead)).toEqual([]);
    await w.move(lead, 'contacted');
    await w.drain();
    expect(await w.runs(wf, lead)).toHaveLength(1);
    await w.drain();
    expect(await w.runs(wf, lead)).toHaveLength(1);
  });

  it('two stage moves before the worker reads: the older event is late (one run, from the newer move)', async () => {
    const { w } = await fieldWorld('stage-late');
    const wf = await w.publish(w.admin, notify, { trigger: 'inquiry.stage_changed' });
    const lead = await w.lead();
    await w.drain();
    await w.move(lead, 'contacted');
    await w.move(lead, 'booked');
    const events = await w.eventsOf(lead, 'inquiry.stage_changed');
    expect(events).toHaveLength(2);
    await w.drain();
    const runs = await w.runs(wf, lead);
    expect(runs).toHaveLength(1);
    expect(runs[0]?.trigger_event_id).toBe(events[1]?.id);
  });

  it('a stage move followed only by a field change (another type) starts exactly once: "set stage, then set field" loses nothing', async () => {
    const { w, score } = await fieldWorld('stage-field');
    const wf = await w.publish(w.admin, notify, { trigger: 'inquiry.stage_changed' });
    const lead = await w.lead();
    await w.drain();
    await w.move(lead, 'contacted');
    await w.write(lead, [[score, 4]]);
    await w.drain();
    expect(await w.runs(wf, lead)).toHaveLength(1);
  });

  it("another tenant's stage move never starts this tenant's automation, and this tenant's own move does", async () => {
    const a = await fieldWorld('stage-iso-a');
    const b = await fieldWorld('stage-iso-b');
    const onA = await a.w.publish(a.w.admin, notify, { trigger: 'inquiry.stage_changed' });
    const onB = await b.w.publish(b.w.admin, notify, { trigger: 'inquiry.stage_changed' });
    const leadA = await a.w.lead();
    const leadB = await b.w.lead();
    await a.w.drain();
    await a.w.move(leadA, 'contacted');
    await a.w.drain();
    expect(await a.w.runs(onA, leadA)).toHaveLength(1);
    expect(await b.w.runs(onB)).toEqual([]);
    await b.w.move(leadB, 'contacted');
    await b.w.drain();
    expect(await b.w.runs(onB, leadB)).toHaveLength(1);
  });
});
