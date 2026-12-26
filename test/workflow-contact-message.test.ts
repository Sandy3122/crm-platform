// M16-08f F4 and F5: the example "Answer a new lead", and `send_message` in an automation about a CONTACT (marketing only).
// Written from the approved outline (.local/m16-plans/m16-08f4-5-outline.md) and the owner's change of 2026-12-26 (`05f` §47
// amendment line): a Contact without a Location gets no message ONLY when the business has two or more Locations; with exactly
// one, that one is used. Real PostgreSQL and the production declarations (`composeRuntime` publishes, `composeWorkerRuntime`
// registers); the action is called directly with a recording send path, because the strict rule itself (STOP on any number,
// the hourly and daily counts by number, quiet hours) is the send path's and is proved in test/messaging-number-cap.test.ts:
// here we prove the action asks for that rule (an automated send without a booking) and maps its answers. Synthetic data only
// (reserved range 97150000xxxx, invented names, .invalid).
//
//   publish: an answer, recipients and visit fields are refused for a contact; first name and Location name publish
//   who and where: the Contact itself, its own Location, filled from first name and Location name, strict rule, one key
//   the owner's change: no Location + one Location -> that one; no Location + two -> `no_location`, nothing sent, no Task
//   merged away or erased -> the run stops (`record_gone`); held by an erasure or a merge -> `busy`, nothing sent
//   a Task: one per automation and day for a setup fault; none for consent, STOP or a full count
//   the warning `may_message_twice`: never a block; the other automation named only to a person who may see automations
//   a message step about a contact is worth sending for 24 hours only; another business's Contact is never read
//   F4: the example opens unsaved until its template and language are picked, then saves and publishes
//
// Restore and merge with the real send path and the provider fake (last describe): a restore or a cancelled move ends waiting
// contact runs that still have a message ahead; a merge while a run waits sends one message at most, to the survivor, only with
// the survivor's own yes.
//
// NOT covered here (said so): the guards `consent` and `template_usable` named by an
// author on a contact step, the screen words.
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { setUpRemindersDeps } from '../src/app/restore-reminders.ts';
import { sendMessageAction } from '../src/app/workflow-messaging.ts';
import { addContactPoint, confirmMerge, createContact, proposeMerge } from '../src/modules/contact/index.ts';
import { LEAD_EXAMPLES } from '../src/modules/inquiry/workflow-examples.ts';
import type { ActionRequest, WorkflowDefinition } from '../src/platform/automation/engine.ts';
import { definitionWarnings } from '../src/platform/automation/publish-check.ts';
import { sql } from '../src/platform/db/index.ts';
import { uuidv7 } from '../src/platform/ids.ts';
import { connectRoute, createWhatsAppConnection, registerTemplate } from '../src/platform/inbound/index.ts';
import type { OutboundSend, SendPath } from '../src/platform/messaging/send.ts';
import { setUpReminders } from '../src/platform/restore/index.ts';
import { endMaintenance, startMaintenance } from '../src/platform/tenancy/lifecycle.ts';
import { clearMovedOut } from '../src/platform/tenancy/moved-out.ts';
import { grantPermissions } from './support/api.ts';
import { makeTenant } from './support/db.ts';
import {
  connectNumber,
  drainAll,
  MINUTE,
  type MsgLab,
  optIn,
  PROMO,
  sentTo,
  startMessageLab,
} from './support/lead-message.ts';
import {
  DAY,
  FULL,
  HOUR,
  type Lab,
  outcome,
  startLab,
  step,
  steps,
  type World,
  world,
} from './support/workflow-lead.ts';

let lab: Lab;
beforeAll(async () => {
  lab = await startLab('2026-12-26T09:00:00Z');
}, 180_000);
afterAll(async () => lab?.dispose());

const PERMS = [...FULL, 'conversations.manage', 'contacts.view', 'contacts.manage', 'workflows.view'];
const MARKETING = { template: 'spring_offer', language: 'en', category: 'marketing' } as const;
const NAME_SECRET = 'Quillon'; // the first name of the Contact: it may reach the request only, never a Task or a log line

/** A send path that records what the action asks for and answers what the test says. */
function recorder() {
  const asked: OutboundSend[] = [];
  let answer: Awaited<ReturnType<SendPath['requestSend']>> = { ok: true } as never;
  let note: 'day' | undefined;
  const path = {
    requestSend: async (_tx: unknown, req: OutboundSend, notes?: { cap?: 'hour' | 'day' }) => {
      asked.push(req);
      if (notes && note) notes.cap = note;
      return answer;
    },
    checkSend: async () => ({ ok: true }),
  } as unknown as SendPath;
  return {
    asked,
    path,
    answer(a: { ok: true } | { ok: false; code: string }, cap?: 'day') {
      answer = a as never;
      note = cap;
    },
  };
}

interface ContactWorld {
  w: World;
  send: ReturnType<typeof recorder>;
  wf: string;
}

/** A business with two Locations (loc1 has WhatsApp and the marketing template; loc2 has no connection). */
async function contactWorld(label: string, o: { oneLocation?: boolean } = {}): Promise<ContactWorld> {
  const w = await world(lab, `cm-${label}`, { fields: false });
  await grantPermissions(lab.t.db, w.tenant.tenantId, w.admin, PERMS);
  if (o.oneLocation) await w.root.query('delete from platform.location where id = $1', [w.loc2]);
  const connection = await lab.t.db.withConnector(w.tenant.tenantId, async (tx) => {
    const routeId = await connectRoute(tx, 'gallabox', `digest-cm-${label}-${uuidv7().slice(-6)}`);
    return createWhatsAppConnection(tx, {
      routeId,
      phoneNumberId: `pn_cm_${label}`.slice(0, 60),
      displayPhone: '+971500000000',
      wabaId: `waba_cm_${label}`.slice(0, 60),
    });
  });
  await lab.t.db.withTenant(w.tenant.tenantId, async (tx) => {
    await sql`insert into inbound.connection_location (connection_id, location_id)
              values (${connection}, ${w.loc1})`.execute(tx.db);
    await registerTemplate(
      tx,
      {
        connection_id: connection,
        meta_status: 'APPROVED',
        template_name: MARKETING.template,
        language: 'en',
        meta_category: 'MARKETING',
        platform_category: 'marketing',
      },
      lab.clock,
    );
  });
  const wf = await w.publish(
    w.admin,
    steps(step('s1', 'send_message', { ...MARKETING, var_1: 'first_name', var_2: 'location_name' })),
    { trigger: 'contact.created' },
  );
  return { w, send: recorder(), wf };
}

let phone = 4100;
/** A Contact with a phone, at `locationId` (or none: `null`). */
function contact(w: World, locationId: string | null): Promise<string> {
  return w.t.db.withTenant(w.tenant.tenantId, async (tx) => {
    const c = await createContact(w.ctx(tx), {
      name: `${NAME_SECRET} Marrowfast-Plinth`,
      ...(locationId ? { locationId } : {}),
    });
    await addContactPoint(w.ctx(tx), c.id, { kind: 'phone', value: `+97150000${++phone}`, primary: true });
    return c.id;
  });
}

/** A request as the engine builds it for a run about a Contact. */
function request(wf: string, contactId: string, params: Record<string, string>): ActionRequest {
  return {
    key: uuidv7(),
    stepId: 's1',
    dropAfter: null,
    action: 'send_message',
    params,
    run: {
      id: uuidv7(),
      workflowId: wf,
      workflowVersion: 1,
      triggerEventId: uuidv7(),
      entityType: 'contact',
      entityId: contactId,
      chainDepth: 0,
      correlationId: uuidv7(),
    },
    emit: async () => undefined,
  } as unknown as ActionRequest;
}

const PARAMS = { ...MARKETING, var_1: 'first_name', var_2: 'location_name' };
function run(
  cw: ContactWorld,
  contactId: string,
  params: Record<string, string> = PARAMS,
  tenantId?: string,
) {
  const act = sendMessageAction({
    clock: lab.clock,
    registry: lab.worker.registry,
    sendPath: () => cw.send.path,
  });
  return cw.w.t.db.withTenant(tenantId ?? cw.w.tenant.tenantId, (tx) =>
    act(tx, request(cw.wf, contactId, params)),
  );
}
const setupTasks = (cw: ContactWorld) =>
  cw.w.q<{ n: number }>(
    'select count(*)::int as n from task.task where tenant_id = $1 and execution_key like $2',
    [`wf_setup:${cw.wf}:%`],
  );
const allTasks = (cw: ContactWorld) =>
  cw.w.q<{ n: number }>('select count(*)::int as n from task.task where tenant_id = $1');

// ---- publish -------------------------------------------------------------------------------------------------------------
describe('publish: a message about a contact is marketing, filled from the first name and the Location name only', () => {
  it('an answer, a recipient set and a visit field are refused; first name and Location name publish', async () => {
    const { w } = await contactWorld('publish');
    const on = { trigger: 'contact.created' };
    const tryOne = (params: Record<string, string>) =>
      w.tryPublish(w.admin, steps(step('s1', 'send_message', params)), on);
    expect(await tryOne({ ...MARKETING, category: 'transactional' })).toMatchObject({
      code: 'answer_not_allowed',
    });
    expect(await tryOne({ ...MARKETING, recipients: 'active' })).toMatchObject({
      code: 'field_not_for_contact',
    });
    expect(await tryOne({ ...MARKETING, var_1: 'appointment_date' })).toMatchObject({
      code: 'field_not_for_contact',
    });
    expect(await tryOne({ ...MARKETING, var_1: 'first_name', var_2: 'location_name' })).toBe('accepted');
  });
});

// ---- who and where -------------------------------------------------------------------------------------------------------
describe('who it goes to and from where', () => {
  it('to the Contact itself, from its own Location, filled from first name and Location name, under the strict rule', async () => {
    const cw = await contactWorld('own');
    const id = await contact(cw.w, cw.w.loc1);
    expect(await run(cw, id)).toBe('handed_off');
    expect(cw.send.asked).toHaveLength(1);
    const req = cw.send.asked[0] as OutboundSend & { bookingId?: string; idempotencyKey: string };
    const locName = (
      await cw.w.q<{ name: string }>('select name from platform.location where tenant_id = $1 and id = $2', [
        cw.w.loc1,
      ])
    )[0]?.name;
    expect(req).toMatchObject({
      category: 'deferrable',
      locationId: cw.w.loc1,
      contactId: id,
      automationWorkflowId: cw.wf, // an automated send ...
      content: {
        kind: 'template',
        templateName: MARKETING.template,
        bodyValues: { 1: NAME_SECRET, 2: locName },
      },
    });
    expect(req.bookingId).toBeUndefined(); // ... without a booking: the strict rule of the send path
    expect(req.idempotencyKey.endsWith('|contact')).toBe(true);
    expect(lab.logLines.filter((l) => l.includes(NAME_SECRET))).toEqual([]);
  });

  it("the owner's change: a Contact without a Location, in a business with ONE Location, is sent from that Location", async () => {
    const cw = await contactWorld('one-loc', { oneLocation: true });
    const id = await contact(cw.w, null);
    expect(await run(cw, id)).toBe('handed_off');
    expect(cw.send.asked.map((r) => r.locationId)).toEqual([cw.w.loc1]);
  });

  it('a Contact without a Location, in a business with TWO Locations: `no_location`, nothing asked, no Task', async () => {
    const cw = await contactWorld('two-loc');
    const id = await contact(cw.w, null);
    expect(await run(cw, id)).toEqual({ skipped: 'no_location' });
    expect(cw.send.asked).toHaveLength(0);
    expect((await allTasks(cw))[0]?.n).toBe(0);
  });

  it('an answer planted below the publish on a contact is skipped (`answer_not_allowed`), nothing asked', async () => {
    const cw = await contactWorld('planted');
    const id = await contact(cw.w, cw.w.loc1);
    expect(await run(cw, id, { ...PARAMS, category: 'transactional' })).toEqual({
      skipped: 'answer_not_allowed',
    });
    expect(cw.send.asked).toHaveLength(0);
  });
});

// ---- merged, erased, busy, another business ------------------------------------------------------------------------------
describe('a Contact merged away, erased, busy, or of another business', () => {
  it('merged away or erased before the step: the run stops (`record_gone`) and nothing is asked', async () => {
    const cw = await contactWorld('gone');
    const merged = await contact(cw.w, cw.w.loc1);
    const survivor = await contact(cw.w, cw.w.loc1);
    await cw.w.root.query("update contact.contact set status = 'merged', merged_into = $2 where id = $1", [
      merged,
      survivor,
    ]);
    expect(await run(cw, merged)).toEqual({ stopped: 'record_gone' });
    const erased = await contact(cw.w, cw.w.loc1);
    await cw.w.root.query("update contact.contact set status = 'erased' where id = $1", [erased]);
    expect(await run(cw, erased)).toEqual({ stopped: 'record_gone' });
    expect(cw.send.asked).toHaveLength(0);
  });

  it('held by an erasure or a merge (a lock on the Contact): `busy`, nothing asked, and the step can go once it is free', async () => {
    const cw = await contactWorld('busy');
    const id = await contact(cw.w, cw.w.loc1);
    const holder = await lab.t.raw('postgres');
    try {
      await holder.query('begin');
      await holder.query('select 1 from contact.contact where id = $1 for update', [id]);
      expect(await run(cw, id)).toBe('busy');
      expect(cw.send.asked).toHaveLength(0);
      await holder.query('rollback');
    } finally {
      await holder.end();
    }
    expect(await run(cw, id)).toBe('handed_off');
  });

  it("isolation: a run in one business naming another business's Contact reads nothing and sends nothing", async () => {
    const a = await contactWorld('iso-a');
    const b = await contactWorld('iso-b');
    const theirs = await contact(b.w, b.w.loc1);
    expect(await run(a, theirs)).toEqual({ stopped: 'record_gone' });
    expect(a.send.asked).toHaveLength(0);
  });
});

// ---- Tasks ---------------------------------------------------------------------------------------------------------------
describe('a Task only for a setup fault the business can fix, once per automation and day', () => {
  it('no connection at the Location: skipped, ONE Task for two people that day, another the next day; it names nobody', async () => {
    const cw = await contactWorld('fault');
    const one = await contact(cw.w, cw.w.loc2); // loc2 has no WhatsApp connection
    const two = await contact(cw.w, cw.w.loc2);
    expect(await run(cw, one)).toEqual({ skipped: 'no_connection' });
    expect(await run(cw, two)).toEqual({ skipped: 'no_connection' });
    expect((await setupTasks(cw))[0]?.n).toBe(1);
    const task = (
      await cw.w.q<{
        contact_id: string | null;
        inquiry_id: string | null;
        title: string;
        workflow_id: string;
      }>(
        'select contact_id, inquiry_id, title, workflow_id from task.task where tenant_id = $1 and execution_key like $2',
        [`wf_setup:${cw.wf}:%`],
      )
    )[0];
    expect(task).toMatchObject({ contact_id: null, inquiry_id: null, workflow_id: cw.wf });
    expect(task?.title).not.toContain(NAME_SECRET);
    lab.clock.advance(DAY);
    expect(await run(cw, one)).toEqual({ skipped: 'no_connection' });
    expect((await setupTasks(cw))[0]?.n).toBe(2);
    expect(cw.send.asked).toHaveLength(0);
  });

  it("no marketing yes, a STOP, a full hour or a full day: skipped with the send path's code and no Task", async () => {
    const cw = await contactWorld('no-task');
    const id = await contact(cw.w, cw.w.loc1);
    for (const [code, cap] of [
      ['consent_missing'],
      ['opted_out'],
      ['conversation_cap'],
      ['conversation_cap', 'day'],
    ] as const) {
      cw.send.answer({ ok: false, code }, cap);
      expect(await run(cw, id)).toEqual({ skipped: code });
    }
    expect((await allTasks(cw))[0]?.n).toBe(0);
  });
});

// ---- the warning ---------------------------------------------------------------------------------------------------------
describe('the warning `may_message_twice`: a new lead also starts the "new contact" automation', () => {
  it('named to a person who may see automations, unnamed to anyone else, and the publish is never blocked', async () => {
    const { w } = await contactWorld('twice');
    const lead = await w.publish(w.admin, steps(step('s1', 'send_message', MARKETING)), {
      trigger: 'inquiry.created',
    });
    const def = steps(step('s1', 'send_message', MARKETING)) as WorkflowDefinition;
    const warn = (actor = w.admin) =>
      w.inTenant(actor, (tx, access) =>
        definitionWarnings(tx, access, def, lab.api.automation, 'contact.created'),
      );
    // the contact automation of the world sends too, so it is named in its turn from the lead side
    expect(await warn()).toContainEqual({ step_id: 's1', field: lead, code: 'may_message_twice' });
    const blind = await w.member(['workflows.publish', 'conversations.manage']);
    const theirs = (await warn(blind)).filter((x) => x.code === 'may_message_twice');
    expect(theirs).toEqual([{ step_id: 's1', field: 'automation', code: 'may_message_twice' }]);
    expect(await w.tryPublish(w.admin, def, { trigger: 'contact.created' })).toBe('accepted');
    const fromLead = await w.inTenant(w.admin, (tx, access) =>
      definitionWarnings(tx, access, def, lab.api.automation, 'inquiry.created'),
    );
    expect(fromLead.filter((x) => x.code === 'may_message_twice').length).toBeGreaterThan(0);
  });
});

// ---- box 643 --------------------------------------------------------------------------------------------------------------
describe('the warning `marketing_within_hour`: two marketing messages of one automation less than an hour apart', () => {
  const setup = (id: string, rows: unknown[], conditions: unknown[] = []) => ({
    id,
    title: '',
    mode: conditions.length > 0 ? 'all' : 'none',
    conditions,
    steps: rows,
  });
  const wait = (id: string, durationMs: number) => ({ id, type: 'wait', durationMs });
  const twoSetups = (gapMs: number) =>
    ({
      setups: [
        setup('setup_1', [step('m1', 'send_message', MARKETING)]),
        setup('setup_2', [wait('w2', gapMs), step('m2', 'send_message', MARKETING)]),
      ],
    }) as unknown as WorkflowDefinition;
  const oneSetup = (gapMs: number) =>
    ({
      setups: [
        setup('setup_1', [
          step('m1', 'send_message', MARKETING),
          wait('w1', gapMs),
          step('m2', 'send_message', MARKETING),
        ]),
      ],
    }) as unknown as WorkflowDefinition;
  const within = async (w: ContactWorld['w'], def: WorkflowDefinition) =>
    (
      await w.inTenant(w.admin, (tx, access) =>
        definitionWarnings(tx, access, def, lab.api.automation, 'contact.created'),
      )
    ).filter((x) => x.code === 'marketing_within_hour');

  it('two Setups 30 minutes apart, and two steps of one Setup 59 minutes apart, warn at the later one; the publish is never refused', async () => {
    const { w } = await contactWorld('within-hour');
    expect(await within(w, twoSetups(30 * MINUTE))).toEqual([
      { step_id: 'm2', field: 'm1', code: 'marketing_within_hour' },
    ]);
    expect(await within(w, oneSetup(59 * MINUTE))).toEqual([
      { step_id: 'm2', field: 'm1', code: 'marketing_within_hour' },
    ]);
    expect(await w.tryPublish(w.admin, twoSetups(30 * MINUTE), { trigger: 'contact.created' })).toBe(
      'accepted',
    );
  });

  it('two hours apart, after a wait for an event (time not known), or in two Setups that can never both fit: no warning', async () => {
    const { w } = await contactWorld('two-hours');
    expect(await within(w, twoSetups(2 * HOUR))).toEqual([]);
    expect(await within(w, oneSetup(2 * HOUR))).toEqual([]);
    const unknownWait = {
      setups: [
        setup('setup_1', [
          step('m1', 'send_message', MARKETING),
          {
            id: 'we',
            type: 'wait_event',
            event: 'contact.updated',
            timeoutMs: 30 * MINUTE,
            onTimeout: 'continue',
          },
          step('m2', 'send_message', MARKETING),
        ]),
      ],
    } as unknown as WorkflowDefinition;
    expect(await within(w, unknownWait)).toEqual([]);
    const source = (id: string, value: string) => ({
      id,
      type: 'condition',
      kind: 'fact',
      fact: 'contact.source',
      op: 'eq',
      value,
    });
    const apart = {
      setups: [
        setup('setup_1', [step('m1', 'send_message', MARKETING)], [source('c1', 'google')]),
        setup('setup_2', [step('m2', 'send_message', MARKETING)], [source('c2', 'facebook')]),
      ],
    } as unknown as WorkflowDefinition;
    expect(await within(w, apart)).toEqual([]);
  });
});

// ---- 24 hours --------------------------------------------------------------------------------------------------------------
describe('a message step about a contact', () => {
  it('is worth sending for 24 hours after it became due, as one about a lead or a booking', () => {
    const def = lab.worker.automation.actions().find((a) => a.kind === 'send_message');
    expect(def?.stepDropAfterMs?.('contact', { params: {} })).toBe(24 * HOUR);
    expect(def?.entityTypes).toContain('contact');
  });
});

// ---- F4 ------------------------------------------------------------------------------------------------------------------
describe('F4: the example "Answer a new lead"', () => {
  const example = LEAD_EXAMPLES.find((e) => e.key === 'answer_new_lead');

  it('needs its template and language: the save refuses the copy as it is', async () => {
    expect(example?.needs).toEqual([
      { setupId: 'setup_1', rowId: 's1', field: 'template' },
      { setupId: 'setup_1', rowId: 's1', field: 'language' },
    ]);
    const { w } = await contactWorld('ex-empty');
    const refused = await outcome(w.draft(w.admin, example?.definition as unknown as WorkflowDefinition));
    // an empty param is refused by the save itself, before the template is judged: the copy cannot be kept as it is
    expect(refused).not.toBe('accepted');
    expect(refused).toMatchObject({ field: 'steps.params', code: 'invalid' });
  });

  it('with a template and a language picked, it saves as a draft (off) and publishes as it is', async () => {
    const { w } = await contactWorld('ex-filled');
    const copy = structuredClone(example?.definition) as {
      setups: { steps: { params: Record<string, string> }[] }[];
    };
    const params = copy.setups[0]?.steps[0]?.params as Record<string, string>;
    params.template = 'new_lead_answer';
    params.language = 'en';
    const id = await w.draft(w.admin, copy as unknown as WorkflowDefinition, {
      trigger: example?.triggerEvent,
    });
    expect(
      (
        await w.q<{ status: string }>(
          'select status from platform.workflow where tenant_id = $1 and id = $2',
          [id],
        )
      )[0]?.status,
    ).toBe('draft');
    expect(await outcome(w.republish(w.admin, id))).toBe('accepted');
  });
});

// ---- restore, cancelled move and merge while a contact run waits (the real send path, the provider fake) -------------------------
describe('a contact run that waits before its message: a restore, a cancelled move and a merge', () => {
  let mlab: MsgLab;
  beforeAll(async () => {
    mlab = await startMessageLab('2026-12-26T09:00:00Z');
  }, 180_000);
  afterAll(async () => mlab?.dispose());

  const OPS = { operator: 'ops.handle', ticket: 'OPS-1209' };
  const PROMO_PARAMS = {
    template: PROMO.name,
    language: 'en',
    category: 'marketing',
    var_name: 'first_name',
  };
  const waitingWorld = async (label: string) => {
    const w = await world(mlab, `cm-wait-${label}`, { fields: false });
    await grantPermissions(mlab.t.db, w.tenant.tenantId, w.admin, PERMS);
    await connectNumber(mlab, w);
    const wf = await w.publish(
      w.admin,
      steps({ id: 'w1', type: 'wait', durationMs: 2 * HOUR }, step('s1', 'send_message', PROMO_PARAMS)),
      { trigger: 'contact.created' },
    );
    return { w, wf };
  };
  const person = async (w: World, o: { yes?: boolean } = {}) => {
    const id = await w.t.db.withTenant(w.tenant.tenantId, async (tx) => {
      const c = await createContact(w.ctx(tx), {
        name: `${NAME_SECRET} Marrowfast-Plinth`,
        locationId: w.loc1,
      });
      await addContactPoint(w.ctx(tx), c.id, { kind: 'phone', value: `+97150000${++phone}`, primary: true });
      return c.id;
    });
    const number = `97150000${phone}`;
    const lead = { id, contactId: id, pointId: null, digits: number };
    if (o.yes !== false) await optIn(w, lead);
    return lead;
  };
  const states = (w: World, wf: string, id: string) =>
    w.runs(wf, id).then((r) => r.map((x) => `${x.state}:${x.reason ?? ''}`).join(','));
  const reminders = (tenantId: string, confirm: boolean) =>
    setUpReminders(setUpRemindersDeps({ db: mlab.t.db, clock: mlab.clock, registry: mlab.worker.registry }), {
      tenantId,
      confirm,
      ...OPS,
    });
  const command = (tenantId: string) =>
    ({ tenantId, reason: 'restore', ...OPS, clock: mlab.clock, registry: mlab.worker.registry }) as Record<
      string,
      unknown
    > &
      Parameters<typeof startMaintenance>[1];

  it('after a cancelled move the reminders step ends the waiting run (dry run first), nothing is ever sent and the operator list counts it; without that step the same contact is sent once', async () => {
    const control = await waitingWorld('control');
    const c0 = await person(control.w);
    const { w, wf } = await waitingWorld('restore');
    const c1 = await person(w);
    await drainAll(mlab);
    expect(await states(w, wf, c1.id), 'the run waits before its message').toBe('waiting:');

    await startMaintenance(mlab.t.db, command(w.tenant.tenantId));
    const target = await makeTenant(mlab.t.db, `Move target ${uuidv7().slice(-6)}`);
    await mlab.root.query(
      'update platform.tenant set moved_out_at = $2, moved_to = $3, moved_target_changes = 1 where id = $1',
      [w.tenant.tenantId, mlab.clock.now(), target.tenantId],
    );
    expect(
      await clearMovedOut(mlab.t.db, {
        tenantId: w.tenant.tenantId,
        otherTenantId: target.tenantId,
        correlationId: uuidv7(),
        clock: mlab.clock,
        ...OPS,
      }),
    ).toBe(true);
    const dry = await reminders(w.tenant.tenantId, false);
    expect(dry.leadRunsEnded, 'the dry run says what it would end').toEqual([{ workflowId: wf, count: 1 }]);
    expect(await states(w, wf, c1.id), 'and ends nothing').toBe('waiting:');
    const done = await reminders(w.tenant.tenantId, true);
    expect(done.leadRunsEnded, 'the operator list counts it').toEqual([{ workflowId: wf, count: 1 }]);
    expect(await states(w, wf, c1.id)).toBe('exited:restored');
    await endMaintenance(mlab.t.db, { ...command(w.tenant.tenantId), acceptNotOnUnite: [] });

    mlab.clock.advance(3 * HOUR + MINUTE);
    await drainAll(mlab);
    expect(sentTo(mlab, c1.digits as string), 'nothing is ever sent after the step').toHaveLength(0);
    expect(await w.q('select 1 from task.task where tenant_id = $1'), 'and no Task').toHaveLength(0);
    expect(sentTo(mlab, c0.digits as string), 'the control: without the step it is sent once').toHaveLength(
      1,
    );
  });

  it("a merge while the run waits: one message at most, to the person who remains and only with THAT person's yes; the merged-away run stops", async () => {
    const { w, wf } = await waitingWorld('merge');
    const lost = await person(w); // a yes of its own
    const kept = await person(w); // the survivor, with its own yes
    const noYesLost = await person(w);
    const noYesKept = await person(w, { yes: false });
    await drainAll(mlab);
    const merge = (loser: string, survivor: string) =>
      w.t.db.withTenant(w.tenant.tenantId, async (tx) => {
        const p = await proposeMerge(w.ctx(tx), { loserId: loser, survivorId: survivor });
        await confirmMerge(w.ctx(tx), p.id);
      });
    await merge(lost.contactId, kept.contactId);
    await merge(noYesLost.contactId, noYesKept.contactId);
    mlab.clock.advance(2 * HOUR + MINUTE);
    await drainAll(mlab);
    expect(sentTo(mlab, kept.digits as string), 'the survivor with its yes is written to once').toHaveLength(
      1,
    );
    expect(
      sentTo(mlab, lost.digits as string),
      'the merged-away person has no message of its own',
    ).toHaveLength(0);
    expect(
      sentTo(mlab, noYesKept.digits as string).length + sentTo(mlab, noYesLost.digits as string).length,
      'the survivor without a yes gets nothing, whatever the merged-away person had said',
    ).toBe(0);
    expect(await states(w, wf, lost.contactId), 'the merged-away run stops').toMatch(/^exited/);
  });
});
