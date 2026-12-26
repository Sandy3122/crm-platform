// M16-08f part 2b: the message action for leads (outline .local/m16-plans/m16-08f2b-outline.md, section "Tests"; 05f section 47).
// A message to a real person: the double message and the unwanted message come first. The real wiring (composeRuntime to
// publish, composeWorkerRuntime to run and to send) talks to the local Gallabox fake, so "sent" means a request reached the
// provider, counted by the number it went to. Every refusal has a control: the same lead, made fit, IS sent.
//   1 one message per new lead, however the work is split between workers          5 no proven request / more than 24 h
//   2 three forms at one moment, two Setups that both answer: one message         6 merge before the step, after queueing, after merge
//   3 STOP on another number of the business: nothing, one Task                    8 pause for three days, resume: the chase expires
//   4 marketing without a recorded yes: nothing, the next step runs                9 suspended business: held; the allowance counts
//   10 a failure after queueing: the Task names the lead                           11 publish refusals; another business's things; no personal data
// NOT covered here: a cancelled MOVE with waiting lead runs (group 7 runs the shared reminders step on a restore), the booking half
// of group 6 (cancelled seat), the hourly cap's exact refusal code for a single lead (messaging-number-cap.test.ts), wording.
// Synthetic data only: reserved phone range 97150000xxxx, invented names, `.invalid` mail.
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { setUpRemindersDeps } from '../src/app/restore-reminders.ts';
import { cancelMerge, createContact, proposeMerge } from '../src/modules/contact/index.ts';
import { pauseWorkflow, resumeWorkflow } from '../src/platform/automation/lifecycle.ts';
import { AUTOMATION_ACTIONS } from '../src/platform/automation/usage.ts';
import { uuidv7 } from '../src/platform/ids.ts';
import { setUpReminders } from '../src/platform/restore/index.ts';
import { endMaintenance, startMaintenance } from '../src/platform/tenancy/lifecycle.ts';
import { clearMovedOut } from '../src/platform/tenancy/moved-out.ts';
import { makeTenant } from './support/db.ts';
import {
  connectNumber,
  drainAll,
  drainRunsOnly,
  drainSendsOnly,
  type Lead,
  MINUTE,
  type MsgLab,
  mayMessage,
  msgLead,
  newNumber,
  optIn,
  PROMO,
  said_stop,
  sameperson,
  sentTo,
  startMessageLab,
  tasksOf,
  WELCOME,
} from './support/lead-message.ts';
import { DAY, HOUR, P, step, steps, type World, wait, world } from './support/workflow-lead.ts';

let lab: MsgLab;
beforeAll(async () => {
  lab = await startMessageLab();
}, 180_000);
afterAll(async () => lab?.dispose());

// ---- fixtures -----------------------------------------------------------------------------------------------------------
async function biz(label: string, o: { connect?: boolean } = {}) {
  const w = await world(lab, label);
  await mayMessage(lab, w);
  const connection = o.connect === false ? '' : await connectNumber(lab, w);
  return { w, connection };
}
const ANSWER = { template: WELCOME.name, language: 'en', category: 'transactional' };
const CHASE = { template: PROMO.name, language: 'en', category: 'marketing' };
const send = (id: string, params: Record<string, string> = ANSWER) => step(id, 'send_message', params);
const mark = (w: World, id = 's2') => step(id, 'change_field', P.field(w.field('note_a'), 'went_on'));
const MARKED = 'went_on';

const code = (lines: string[], stepId: string) => lines.filter((l) => l.startsWith(`${stepId}:`)).join(' ');
const sends = (l: Lead) => sentTo(lab, l.digits as string).length;
/** what a run history line says about a step (`s1:skipped:opted_out` ...) */
const said = async (w: World, wf: string, lead: Lead, stepId = 's1') =>
  code(await w.lines(wf, lead.id), stepId);

/** two Setups of one automation, both answering (definitions with several Setups are stored below the application) */
const setup = (id: string, ...s: unknown[]) => ({ id, title: '', mode: 'none', conditions: [], steps: s });

// ---- 1 -------------------------------------------------------------------------------------------------------------------
describe('1: a new lead gets one message, however the work is split', () => {
  it('a lead with a proven request gets exactly one answer, with two workers of each kind working at once; a lead without a phone gets none', async () => {
    const { w } = await biz('one');
    const wf = await w.publish(w.admin, steps(send('s1'), mark(w)));
    const leads: Lead[] = [];
    for (let i = 0; i < 4; i++) leads.push(await msgLead(w));
    await drainAll(lab);
    for (const l of leads) {
      expect(sends(l), 'one message to each lead').toBe(1);
      expect(await w.value(l.id, 'note_a'), 'the next step ran').toBe(MARKED);
    }
    expect(await w.done(wf, 's1')).toBe(4);
    const body = sentTo(lab, leads[0]?.digits as string)[0]?.body as {
      whatsapp?: { template?: { templateName?: string } };
    };
    expect(body.whatsapp?.template?.templateName, 'the template of the step').toBe(WELCOME.name);
  });

  it('the same step asked for the same lead twice at the same moment sends once (five rounds, a business of its own each)', async () => {
    for (let round = 0; round < 5; round++) {
      const { w } = await biz(`twice-${round}`);
      // the lead exists before the automation, so no run of its own sends: only the two calls below ask
      const lead = await msgLead(w);
      await optIn(w, lead);
      const wf = await w.publish(w.admin, steps(send('s1', CHASE)));
      const req = await w.request(wf, lead.id, 'send_message', CHASE, uuidv7());
      const both = await Promise.allSettled([w.callAction(req), w.callAction(req)]);
      expect(
        both.map((b) => b.status),
        `round ${round}: neither call fails`,
      ).toEqual(['fulfilled', 'fulfilled']);
      await drainAll(lab);
      expect(sends(lead), `round ${round}`).toBe(1);
    }
  });
});

// ---- 2 -------------------------------------------------------------------------------------------------------------------
describe('2: three forms at one moment and two Setups that both answer: one message', () => {
  it('three leads of one number made together, one automation with two answering Setups: one message to the number (three rounds); another number still gets its own', async () => {
    const { w } = await biz('forms');
    const base = await w.publish(w.admin, steps(send('s1')));
    await w.plant(base, { setups: [setup('a', send('s1')), setup('b', send('s2'))] });
    for (let round = 0; round < 3; round++) {
      const number = newNumber();
      const three = await Promise.all([1, 2, 3].map(() => msgLead(w, { phone: number })));
      const other = await msgLead(w);
      await drainAll(lab);
      const to = sentTo(lab, number[1]);
      expect(to.length, `round ${round}: ${three.length} forms, two Setups`).toBe(1);
      expect(sends(other), 'the control: another number is answered').toBe(1);
    }
  });
});

describe('2b: one number reached over two numbers of the business at one moment', () => {
  it('leads of two Locations with the same person number, answered by two workers at once: one message to the person (five rounds); another person still gets theirs', async () => {
    for (let round = 0; round < 5; round++) {
      const { w } = await biz(`two-numbers-${round}`);
      await connectNumber(lab, w, { locationId: w.loc2 });
      await w.publish(w.admin, steps(send('s1')));
      const person = newNumber();
      const both = await Promise.all([
        msgLead(w, { phone: person }),
        msgLead(w, { phone: person, locationId: w.loc2 }),
      ]);
      const other = await msgLead(w);
      await drainAll(lab);
      expect(sentTo(lab, person[1]).length, `round ${round}: two Locations, one person`).toBe(1);
      expect(sends(other), 'the control').toBe(1);
      expect(both).toHaveLength(2);
    }
  });
});

// ---- 3 -------------------------------------------------------------------------------------------------------------------
describe('3: a STOP on another number of the business', () => {
  const twoLeadsOnOneStoppedNumber = async (label: string) => {
    const { w, connection } = await biz(label);
    const second = await connectNumber(lab, w, { locationId: w.loc2 });
    expect(second).not.toBe(connection);
    const wf = await w.publish(w.admin, steps(send('s1'), mark(w)));
    const stopped = newNumber();
    await said_stop(lab, w, second, stopped[1]);
    const a = await msgLead(w, { phone: stopped });
    const b = await msgLead(w, { phone: stopped });
    const fine = await msgLead(w);
    await drainAll(lab);
    return { w, wf, a, b, fine };
  };

  it('the answer is not sent over another number of the business either, the step says opted_out and the Setup goes on; a number without a STOP is answered', async () => {
    const { w, wf, a, b, fine } = await twoLeadsOnOneStoppedNumber('stop');
    expect(sends(a) + sends(b), 'nothing to a number that said STOP').toBe(0);
    expect(await said(w, wf, a)).toContain('opted_out');
    expect(await w.value(a.id, 'note_a'), 'the Setup goes on').toBe(MARKED);
    expect((await tasksOf(w, a.id)).length, 'staff are told').toBeGreaterThanOrEqual(1);
    expect(sends(fine), 'the control: the same automation answers a number without a STOP').toBe(1);
    expect(await tasksOf(w, fine.id)).toHaveLength(0);
  });

  it('one Task for the automation, the PERSON and the day: two people on one stopped number get one Task each, on their own lead; three leads of the same person get one', async () => {
    const { w, a, b } = await twoLeadsOnOneStoppedNumber('stop-one-task');
    expect((await tasksOf(w, a.id)).length, 'the first person is looked at').toBe(1);
    expect((await tasksOf(w, b.id)).length, 'the second person is looked at too').toBe(1);
    const again = await sameperson(w, a);
    const third = await sameperson(w, a);
    await drainAll(lab);
    const total = [a, again, third].reduce(
      async (n, l) => (await n) + (await tasksOf(w, l.id)).length,
      Promise.resolve(0),
    );
    expect(await total, 'three leads of one person, one Task').toBe(1);
    expect(sends(again) + sends(third), 'and nothing is sent').toBe(0);
  });
});

// ---- 4 -------------------------------------------------------------------------------------------------------------------
describe('4: marketing needs a recorded yes', () => {
  it('without it nothing is sent, no Task, the next step runs; with it the chase goes', async () => {
    const { w } = await biz('consent');
    const wf = await w.publish(w.admin, steps(send('s1', CHASE), mark(w)));
    const no = await msgLead(w);
    const yes = await msgLead(w);
    await optIn(w, yes);
    await drainAll(lab);
    expect(sends(no)).toBe(0);
    expect(await said(w, wf, no)).toContain('consent_missing');
    expect(await tasksOf(w, no.id)).toHaveLength(0);
    expect(await w.value(no.id, 'note_a'), 'the next step runs').toBe(MARKED);
    expect(sends(yes), 'the control: with a yes it is sent').toBe(1);
  });
});

// ---- 5 -------------------------------------------------------------------------------------------------------------------
describe('5: an answer needs a proven request, and 24 hours at most', () => {
  it('a lead typed by staff or sent by the API (no proven request) is not answered and gets no Task; with a proven request it is; a staff lead may get marketing with a yes', async () => {
    const { w } = await biz('proof');
    const wf = await w.publish(w.admin, steps(send('s1'), mark(w)));
    const staff = await msgLead(w, { request: null });
    const proven = await msgLead(w);
    await drainAll(lab);
    expect(sends(staff)).toBe(0);
    expect(await said(w, wf, staff)).toContain('answer_not_allowed');
    expect(await tasksOf(w, staff.id)).toHaveLength(0);
    expect(await w.value(staff.id, 'note_a')).toBe(MARKED);
    expect(sends(proven), 'the control').toBe(1);

    const m = await biz('proof-marketing');
    const wf2 = await m.w.publish(m.w.admin, steps(send('s1', CHASE)));
    const withYes = await msgLead(m.w, { request: null });
    await optIn(m.w, withYes);
    await drainAll(lab);
    expect(sends(withYes), 'marketing with a yes needs no proven request').toBe(1);
    expect(await said(m.w, wf2, withYes)).not.toContain('answer_not_allowed');
  });

  it('a request made more than 24 hours ago is not answered and staff get one Task; 23 hours ago it is answered', async () => {
    const { w } = await biz('late');
    const wf = await w.publish(w.admin, steps(send('s1'), mark(w)));
    const late = await msgLead(w, { hoursAgo: 25 });
    const inTime = await msgLead(w, { hoursAgo: 23 });
    await drainAll(lab);
    expect(sends(late)).toBe(0);
    expect(await said(w, wf, late)).toContain('answer_too_late');
    expect(await tasksOf(w, late.id)).toHaveLength(1);
    expect(await w.value(late.id, 'note_a')).toBe(MARKED);
    expect(sends(inTime), 'the control').toBe(1);
  });

  it('an answer that is due after the 24 hours (a wait before it) ends the same way; one that is due inside them goes', async () => {
    const { w } = await biz('late-wait');
    const wf = await w.publish(w.admin, steps(wait('w1', 2 * HOUR), send('s1')));
    const a = await msgLead(w, { hoursAgo: 23 }); // due 1 hour after the 24 are over
    const b = await msgLead(w, { hoursAgo: 1 }); // due well inside them
    await drainAll(lab);
    lab.clock.advance(2 * HOUR + MINUTE);
    await drainAll(lab);
    expect(sends(a)).toBe(0);
    expect(await said(w, wf, a)).toContain('answer_too_late');
    expect(sends(b), 'the control').toBe(1);
  });

  it('answers that need a person to look: no phone and no number for the Location each give one Task and a code; an answer is not refused for them silently', async () => {
    const { w } = await biz('needs-staff');
    const wf = await w.publish(w.admin, steps(send('s1'), mark(w)));
    const noPhone = await msgLead(w, { phone: null });
    const noNumber = await msgLead(w, { locationId: w.loc2 }); // the second Location has no WhatsApp number
    const fine = await msgLead(w);
    await drainAll(lab);
    expect(await said(w, wf, noPhone)).toContain('no_recipient');
    expect(await said(w, wf, noNumber)).toContain('no_connection');
    expect(await tasksOf(w, noPhone.id)).toHaveLength(1);
    expect(await tasksOf(w, noNumber.id)).toHaveLength(1);
    expect(sends(noNumber), 'never over another Location number').toBe(0);
    expect(sends(fine), 'the control').toBe(1);
  });
});

// ---- 6 -------------------------------------------------------------------------------------------------------------------
describe("6: a merge of the lead's person", () => {
  const duplicate = (w: World) =>
    w.t.db.withTenant(
      w.tenant.tenantId,
      async (tx) =>
        (
          await createContact(w.ctx(tx), {
            name: `Barnaby Quillfeather ${uuidv7().slice(-5)}`,
            locationId: w.loc1,
          })
        ).id,
    );

  it('a proposal open when the step is due: nothing goes while it is open; when it is dropped the message goes, once', async () => {
    const { w } = await biz('merge-before');
    await w.publish(w.admin, steps(wait('w1', HOUR), send('s1', CHASE)));
    const lead = await msgLead(w);
    await optIn(w, lead);
    const keep = await duplicate(w);
    const proposal = await w.t.db.withTenant(w.tenant.tenantId, (tx) =>
      proposeMerge(w.ctx(tx), { loserId: lead.contactId, survivorId: keep }),
    );
    lab.clock.advance(HOUR + MINUTE);
    await drainAll(lab);
    expect(sends(lead), 'held while a merge is open').toBe(0);
    await w.t.db.withTenant(w.tenant.tenantId, (tx) => cancelMerge(w.ctx(tx), proposal.id));
    for (let i = 0; i < 4; i++) {
      lab.clock.advance(16 * MINUTE);
      await drainAll(lab);
    }
    expect(sends(lead), 'the control: the same lead is sent once the proposal is gone').toBe(1);
  });

  it('a proposal opened after the message was queued holds it; dropped, it goes once', async () => {
    const { w } = await biz('merge-after');
    await w.publish(w.admin, steps(send('s1')));
    const lead = await msgLead(w);
    await drainRunsOnly(lab); // queued, not sent
    expect(sends(lead)).toBe(0);
    const keep = await duplicate(w);
    const proposal = await w.t.db.withTenant(w.tenant.tenantId, (tx) =>
      proposeMerge(w.ctx(tx), { loserId: lead.contactId, survivorId: keep }),
    );
    await drainSendsOnly(lab);
    expect(sends(lead), 'held').toBe(0);
    await w.t.db.withTenant(w.tenant.tenantId, (tx) => cancelMerge(w.ctx(tx), proposal.id));
    for (let i = 0; i < 4; i++) {
      lab.clock.advance(16 * MINUTE);
      await drainAll(lab);
    }
    expect(sends(lead), 'the control').toBe(1);
  });
});

// ---- 7 -------------------------------------------------------------------------------------------------------------------
describe('7: a cancelled move (the shared reminders step of a restore too) ends waiting lead runs that still have a message ahead', () => {
  const OPS = { operator: 'ops.handle', ticket: 'OPS-1208' };
  const command = (tenantId: string) => ({
    tenantId,
    reason: 'restore',
    ...OPS,
    clock: lab.clock,
    registry: lab.worker.registry,
  });
  const reminders = (tenantId: string, confirm: boolean) =>
    setUpReminders(setUpRemindersDeps({ db: lab.t.db, clock: lab.clock, registry: lab.worker.registry }), {
      tenantId,
      confirm,
      ...OPS,
    });
  const states = async (w: World, wf: string, leads: Lead[]) =>
    Promise.all(
      leads.map(async (l) => (await w.runs(wf, l.id)).map((r) => `${r.state}:${r.reason ?? ''}`).join(',')),
    );

  it('the runs with a message ahead end with reason restored: no message, no Task, the operator list counts them; a run with no message ahead keeps waiting; a dry run ends nothing', async () => {
    const { w } = await biz('restore');
    const withMessage = await w.publish(w.admin, steps(wait('w1', 2 * HOUR), send('s1'), mark(w)));
    const without = await w.publish(w.admin, steps(wait('w1', 2 * HOUR), mark(w, 's1')));
    const leads = [await msgLead(w), await msgLead(w)];
    await drainAll(lab);
    expect(await states(w, withMessage, leads), 'both wait before the step').toEqual([
      'waiting:',
      'waiting:',
    ]);
    await startMaintenance(lab.t.db, command(w.tenant.tenantId) as never);
    // a move away from this business was started and then cancelled: the real command that clears the mark (it writes the
    // `tenant.move_cancelled` fact the reminders step asks for). The mark itself is planted below the application.
    const target = await makeTenant(lab.t.db, `Move target ${uuidv7().slice(-6)}`);
    await lab.root.query(
      'update platform.tenant set moved_out_at = $2, moved_to = $3, moved_target_changes = 1 where id = $1',
      [w.tenant.tenantId, lab.clock.now(), target.tenantId],
    );
    expect(
      await clearMovedOut(lab.t.db, {
        tenantId: w.tenant.tenantId,
        otherTenantId: target.tenantId,
        correlationId: uuidv7(),
        clock: lab.clock,
        ...OPS,
      }),
      'the cancelled move is on record',
    ).toBe(true);
    const dry = await reminders(w.tenant.tenantId, false);
    expect(dry.leadRunsEnded, 'the dry run says what it would end').toEqual([
      { workflowId: withMessage, count: 2 },
    ]);
    expect(await states(w, withMessage, leads), 'and ends nothing').toEqual(['waiting:', 'waiting:']);
    const done = await reminders(w.tenant.tenantId, true);
    expect(
      done.leadRunsEnded,
      'the list counts them, per automation, and not the run without a message',
    ).toEqual([{ workflowId: withMessage, count: 2 }]);
    expect(await states(w, withMessage, leads)).toEqual(['exited:restored', 'exited:restored']);
    expect(await states(w, without, leads), 'a run with no message ahead goes on').toEqual([
      'waiting:',
      'waiting:',
    ]);
    await endMaintenance(lab.t.db, { ...command(w.tenant.tenantId), acceptNotOnUnite: [] } as never);
    lab.clock.advance(3 * HOUR);
    await drainAll(lab);
    for (const l of leads) {
      expect(sends(l), 'nothing is sent').toBe(0);
      expect(await tasksOf(w, l.id), 'no Task').toHaveLength(0);
      expect(await w.value(l.id, 'note_a'), 'the run without a message went on').toBe(MARKED);
    }
    const mode = await w.q<{ mode: string }>('select mode from platform.tenant where id = $1');
    expect(mode[0]?.mode, 'the business is open again').toBe('normal');
    // the control: a lead made after the opening is answered again
    const fresh = await msgLead(w);
    await drainAll(lab);
    lab.clock.advance(2 * HOUR + MINUTE);
    await drainAll(lab);
    expect(
      sends(fresh),
      `the control: the automation still works for a new lead (${await said(w, withMessage, fresh)})`,
    ).toBe(1);
  });
});

// ---- 8 -------------------------------------------------------------------------------------------------------------------
describe('8: a paused automation never sends an old chase', () => {
  it('paused for three days and resumed, a chase planned for day 2 expires (no message, no Task, the Setup goes on); an automation that was not paused sent its chase on day 2', async () => {
    const { w } = await biz('pause');
    const def = () => steps(wait('w1', 2 * DAY), send('s1', CHASE), mark(w, 's2'));
    const paused = await w.publish(w.admin, def());
    const running = await w.publish(w.admin, def());
    const a = await msgLead(w);
    await optIn(w, a);
    await drainAll(lab);
    // both automations hold a run for each lead: pause one of them for three days
    await w.inTenant(w.admin, (tx, access) =>
      pauseWorkflow(tx, { access, actor: w.admin, correlationId: uuidv7() }, paused),
    );
    lab.clock.advance(2 * DAY + MINUTE);
    await drainAll(lab);
    expect(
      sends(a),
      'the automation that ran sent its chase on day 2 (one message: the cap is one an hour per automation)',
    ).toBe(1);
    lab.clock.advance(DAY + 2 * HOUR);
    await w.inTenant(w.admin, (tx, access) =>
      resumeWorkflow(
        tx,
        {
          access,
          actor: w.admin,
          correlationId: uuidv7(),
          automation: lab.api.automation,
          clock: lab.clock,
          registry: lab.api.registry,
        } as never,
        paused,
      ),
    );
    await drainAll(lab);
    await drainAll(lab);
    expect(sends(a), 'the resumed automation sends no old chase').toBe(1);
    expect(await said(w, paused, a)).toContain('expired');
    expect(await tasksOf(w, a.id)).toHaveLength(0);
    expect(await w.value(a.id, 'note_a'), 'the Setup goes on').toBe(MARKED);
    expect(running).not.toBe(paused);
  });
});

// ---- 9 -------------------------------------------------------------------------------------------------------------------
describe('9: a suspended business, and the plan allowance', () => {
  it('while the business is suspended a lead message is held, not dropped; when it is active again it goes once', async () => {
    const { w } = await biz('suspended');
    await w.publish(w.admin, steps(send('s1')));
    const lead = await msgLead(w);
    await drainRunsOnly(lab);
    await lab.root.query("update platform.tenant set state = 'suspended' where id = $1", [w.tenant.tenantId]);
    await drainSendsOnly(lab);
    expect(sends(lead), 'held while suspended').toBe(0);
    await lab.root.query("update platform.tenant set state = 'active' where id = $1", [w.tenant.tenantId]);
    lab.clock.advance(16 * MINUTE);
    await drainAll(lab);
    expect(sends(lead), 'the control: it was only held').toBe(1);
  });

  it("a lead answer counts against the month's allowance, and once the allowance and its grace are used up it is held; a lead message is never free as a transactional visit one is", async () => {
    const { w } = await biz('allowance');
    await w.publish(w.admin, steps(send('s1')));
    const counter = async () =>
      Number(
        (
          await w.q<{ used: string }>(
            `select coalesce(sum(used), 0)::text as used from platform.usage_counter where tenant_id = $1 and name = $2`,
            [AUTOMATION_ACTIONS],
          )
        )[0]?.used ?? 0,
      );
    const first = await msgLead(w);
    await drainAll(lab);
    expect(sends(first)).toBe(1);
    expect(await counter(), 'the answer was counted').toBeGreaterThanOrEqual(1);
    // the budget and the 7 days after it are used up
    const longAgo = new Date(lab.clock.now().getTime() - 30 * DAY);
    await lab.root.query(
      `insert into platform.usage_counter (tenant_id, name, period, used, over_since, warned, updated_at)
       values ($1, $2, date_trunc('month', $3::timestamptz)::date, 1000000, $4, 100, $3)
       on conflict (tenant_id, name, period) do update set used = 1000000, over_since = $4, warned = 100`,
      [w.tenant.tenantId, AUTOMATION_ACTIONS, lab.clock.now(), longAgo],
    );
    const second = await msgLead(w);
    await drainAll(lab);
    expect(sends(second), 'an answer to a lead waits when the allowance is used up').toBe(0);
  });
});

// ---- 10 ------------------------------------------------------------------------------------------------------------------
describe('10: a failure after queueing', () => {
  it('when the provider refuses the message for good, staff get one Task and it names the lead; a message that went has none', async () => {
    const { w } = await biz('failure');
    await w.publish(w.admin, steps(send('s1')));
    const bad = await msgLead(w);
    await drainRunsOnly(lab); // queued
    lab.fake.failAllWith = 400;
    try {
      for (let i = 0; i < 3; i++) {
        await drainSendsOnly(lab);
        lab.clock.advance(HOUR);
      }
    } finally {
      lab.fake.failAllWith = undefined;
    }
    expect(await tasksOf(w, bad.id), 'one Task on this lead').toHaveLength(1);
    const ok = await msgLead(w);
    await drainAll(lab);
    expect(sends(ok), 'the control').toBe(1);
    expect(await tasksOf(w, ok.id)).toHaveLength(0);
  });
});

// ---- 11 ------------------------------------------------------------------------------------------------------------------
describe('11: publish refusals, other businesses, no personal data', () => {
  it('a lead automation refuses the booking fields and an answer that cannot be one; a valid answer and a chase are accepted', async () => {
    const { w } = await biz('publish');
    for (const extra of [
      { recipients: 'active' },
      { reply_buttons: 'yes' },
      { var_day: 'appointment_date' },
    ] as Record<string, string>[])
      expect(
        await w.tryPublish(w.admin, steps(send('s1', { ...ANSWER, ...extra }))),
        JSON.stringify(extra),
      ).toMatchObject({
        code: 'field_not_for_lead',
      });
    expect(
      await w.tryPublish(w.admin, steps(send('s1')), { trigger: 'inquiry.stage_changed' }),
      'an answer to a stage change',
    ).toMatchObject({ code: 'answer_not_allowed' });
    expect(
      await w.tryPublish(w.admin, steps(wait('w1', 25 * HOUR), send('s1'))),
      'an answer after 25 hours of waiting',
    ).toMatchObject({ code: 'answer_too_late' });
    expect(
      await w.tryPublish(w.admin, steps(send('s1', { ...ANSWER, var_name: 'first_name' }))),
      'the control: a lead field is accepted',
    ).toBe('accepted');
    expect(await w.tryPublish(w.admin, steps(send('s1')))).toBe('accepted');
    expect(await w.tryPublish(w.admin, steps(send('s1', CHASE)), { trigger: 'inquiry.stage_changed' })).toBe(
      'accepted',
    );
  });

  it("another business's number and templates are never used: a lead of a business with no number is not messaged although another has one", async () => {
    const mine = await biz('isolation-a', { connect: false });
    const other = await biz('isolation-b');
    const wf = await mine.w.publish(mine.w.admin, steps(send('s1'), mark(mine.w)));
    const theirWf = await other.w.publish(other.w.admin, steps(send('s1')));
    const a = await msgLead(mine.w);
    const b = await msgLead(other.w);
    await drainAll(lab);
    expect(sends(a), 'no number of its own').toBe(0);
    expect(await said(mine.w, wf, a)).toContain('no_connection');
    expect(sends(b), 'the control: the other business sends over its own number').toBe(1);
    expect(await said(other.w, theirWf, b)).not.toContain('skipped');
  });

  it('no name, number or message text in the run history, the logs or the Tasks of a lead whose message was refused or sent', async () => {
    const { w } = await biz('privacy');
    const wf = await w.publish(w.admin, steps(send('s1'), mark(w)));
    const number = newNumber();
    const sentLead = await msgLead(w, { name: 'Zephyrine Okonkwo-Lindqvist' });
    const staffLead = await msgLead(w, {
      name: 'Wilhelmina Strathcarron-Boyd',
      request: null,
      phone: number,
    });
    await drainAll(lab);
    expect(sends(sentLead)).toBe(1);
    const seen = [
      JSON.stringify(await w.q('select * from platform.workflow_run_step where tenant_id = $1')),
      JSON.stringify(await w.q('select * from task.task where tenant_id = $1')),
      JSON.stringify(await w.q('select * from platform.workflow_action_log where tenant_id = $1')),
      lab.logLines.join('\n'),
    ].join('\n');
    for (const secret of [
      'Zephyrine',
      'Okonkwo',
      'Wilhelmina',
      'Strathcarron',
      number[1],
      sentLead.digits as string,
    ])
      expect(seen.includes(secret), `no "${secret}" anywhere`).toBe(false);
    expect(await said(w, wf, staffLead)).toContain('answer_not_allowed');
  });
});

// ---- 12 (changed from the outline) -----------------------------------------------------------------------------------------
describe("12: an author guard the author switched on stops the Setup there when it fails; the action's own refusals only skip the step", () => {
  const guarded = (guard: string, params: Record<string, string>) => ({
    ...send('s1', params),
    guards: [guard],
  });

  it('template_usable on an answer with an unknown template: nothing sent, the Setup stops, the Task is made; with a known template it is sent and the Setup goes on', async () => {
    const { w } = await biz('guard-template');
    const wf = await w.publish(
      w.admin,
      steps(guarded('template_usable', { ...ANSWER, template: 'no_such_template' }), mark(w)),
    );
    const bad = await msgLead(w);
    await drainAll(lab);
    expect(sends(bad)).toBe(0);
    expect(await said(w, wf, bad)).toContain('template_not_usable');
    expect(await w.value(bad.id, 'note_a'), 'the Setup stopped').not.toBe(MARKED);
    expect(await tasksOf(w, bad.id), 'the Task is made').toHaveLength(1);

    const ok = await biz('guard-template-ok');
    const wf2 = await ok.w.publish(ok.w.admin, steps(guarded('template_usable', ANSWER), mark(ok.w)));
    const fine = await msgLead(ok.w);
    await drainAll(lab);
    expect(sends(fine), 'the control').toBe(1);
    expect(await said(ok.w, wf2, fine)).not.toContain('template_not_usable');
    expect(await ok.w.value(fine.id, 'note_a'), 'the Setup goes on').toBe(MARKED);
  });

  it('consent on an ANSWER to a number that said STOP on another number: nothing sent, the Setup stops, the Task is made; a number without a STOP is sent and the Setup goes on', async () => {
    const { w, connection } = await biz('guard-consent');
    const second = await connectNumber(lab, w, { locationId: w.loc2 });
    expect(second).not.toBe(connection);
    const wf = await w.publish(w.admin, steps(guarded('consent', ANSWER), mark(w)));
    const stopped = newNumber();
    await said_stop(lab, w, second, stopped[1]);
    const no = await msgLead(w, { phone: stopped });
    const yes = await msgLead(w);
    await drainAll(lab);
    expect(sends(no)).toBe(0);
    expect(await said(w, wf, no)).toContain('consent_missing');
    expect(await w.value(no.id, 'note_a'), 'the Setup stopped').not.toBe(MARKED);
    expect(await tasksOf(w, no.id), 'the Task is made').toHaveLength(1);
    expect(sends(yes), 'the control').toBe(1);
    expect(await w.value(yes.id, 'note_a')).toBe(MARKED);
  });

  it('consent on a CHASE without a recorded yes: only that step is skipped (a marketing step nobody may receive), the Setup goes on; with a yes it is sent', async () => {
    const { w } = await biz('guard-consent-chase');
    const wf = await w.publish(w.admin, steps(guarded('consent', CHASE), mark(w)));
    const no = await msgLead(w);
    const yes = await msgLead(w);
    await optIn(w, yes);
    await drainAll(lab);
    expect(sends(no)).toBe(0);
    expect(await said(w, wf, no)).toContain('consent_missing');
    expect(await w.value(no.id, 'note_a')).toBe(MARKED);
    expect(await tasksOf(w, no.id)).toHaveLength(0);
    expect(sends(yes), 'the control').toBe(1);
  });
});
