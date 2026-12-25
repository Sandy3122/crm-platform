// M16-05 part 05c, the webhook leads that could not be made: the staff list and its count, "Try again", "Try all again" and
// "Dismiss". Real PostgreSQL 18, the real composed API, the real worker on the real work queue, the platform clock (TestClock).
// Written from the task's criteria, the approved plan and the changes after its check, not from the code. Synthetic data only.
//
// Criteria proved here:
//   * "A lead that cannot be read or has no phone and no e-mail is listed for staff, never lost silently": the list of webhook
//     leads and its count agree in every state (stuck for good, waiting, running, unknown outcome, a repeat with other content), and
//     with the list of Meta and website leads they make the count of the staff queues; nothing of another business is in either;
//   * "Try again" after a repair of the map makes exactly one lead: pressed twice, and pressed many times at the same moment, also
//     with different Idempotency-Keys; it never makes a lead from nothing (no repair, no lead); a lead made meanwhile, a body
//     already deleted at day 30 and a removed source never make a second lead and never a 5xx;
//   * "Dismiss" takes the entry off the list, deletes its body, is audited with ids only, and works only in the own business;
//     "Try again" and "Dismiss" at the same moment end in exactly one of the two, never both;
//   * "Try all again" after a repair queues every stuck entry of the source once, not the repeats that wait for a person's choice;
//   * "Try again" and "Dismiss" are for webhook leads only (Meta and website leads answer 404 and are not changed), another
//     business's entry answers 404 and is not changed, and without `integrations.manage` they are 403.
// Not covered: the wording of reasons; the screens; the day-23 warning; Meta and website leads' own retry (a follow-up).
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { uuidv7 } from '../src/platform/ids.ts';
import {
  ATTENTION,
  BASE,
  DAY,
  eventId,
  type Json,
  marker,
  phoneAE,
  type StaffRig,
  startStaffRig,
  type Who,
} from './support/lead-source-staff-rig.ts';

const LIST = `${ATTENTION}/webhook-leads`;
const MIN = 60_000;
let rig: StaffRig;
let seq = 0;

beforeAll(async () => {
  rig = await startStaffRig();
}, 180_000);
afterAll(async () => rig?.stop());

interface Made {
  id: string;
  publicId: string;
  secret: string;
}
const etagOf = async (who: Who, id: string) =>
  (await rig.call(who, 'GET', `${BASE}/${id}`)).headers.get('etag') as string;
const contact = (path: string, field: string) => ({ path, kind: 'contact', target: { field } });
const usual = [contact('contact.phone', 'phone'), contact('contact.name', 'full_name')];
const putMap = async (who: Who, id: string, mappings: Json[]) =>
  rig.call(who, 'PUT', `${BASE}/${id}/field-map`, { body: { mappings }, etag: await etagOf(who, id) });
/** an ACTIVE source whose map does not know the path the tool uses for the phone (`lead.mobile`), so its leads get stuck */
async function broken(who: Who, over: Json = {}): Promise<Made> {
  const r = await rig.call(who, 'POST', BASE, {
    body: { name: `Stuck tool ${++seq}`, location_id: who.tenant.locationIds[0], ...over },
  });
  expect(r.status, r.text).toBe(201);
  const m = { id: r.json.source.id, publicId: r.json.source.public_id, secret: r.json.secret };
  expect((await putMap(who, m.id, [contact('contact.name', 'full_name')])).status).toBe(200);
  const on = await rig.call(who, 'PATCH', `${BASE}/${m.id}`, {
    body: { status: 'active' },
    etag: await etagOf(who, m.id),
  });
  expect(on.status, on.text).toBe(200);
  return m;
}
const repair = async (who: Who, m: Made) => {
  const r = await putMap(who, m.id, [...usual, contact('lead.mobile', 'phone')]);
  expect(r.status, r.text).toBe(200);
};
const stuckBody = (phone = phoneAE(), over: Json = {}) => ({
  event: { id: eventId() },
  lead: { mobile: phone },
  contact: { name: 'Synthetic Stuck Person' },
  ...over,
});
const send = (m: Made, b: unknown) => rig.deliver(m.publicId, m.secret, b);
/** a delivery that gets stuck: stored, tried, given up (no phone, no e-mail); the clock is past the grace period afterwards */
async function stick(
  m: Made,
  phone = phoneAE(),
  over: Json = {},
): Promise<{ inboxId: string; phone: string }> {
  const before = (await rig.inbox(m.id)).map((e) => e.id);
  const r = await send(m, stuckBody(phone, over));
  expect(r.status, r.text).toBe(202);
  await rig.settle(2);
  const entry = (await rig.inbox(m.id)).find((e) => !before.includes(e.id));
  expect(entry, 'the delivery was stored').toBeDefined();
  expect(entry?.processed).toBe(false);
  return { inboxId: (entry as { id: string }).id, phone };
}
const listed = async (who: Who) => {
  const r = await rig.call(who, 'GET', LIST);
  expect(r.status, r.text).toBe(200);
  return r.json as { data: Json[]; total: number };
};
const ids = async (who: Who) => (await listed(who)).data.map((x) => x.inbox_id as string);
const retry = (who: Who, id: string, key?: string) =>
  rig.call(who, 'POST', `${ATTENTION}/${id}/retry`, key ? { key } : {});
const dismiss = (who: Who, id: string) => rig.call(who, 'POST', `${ATTENTION}/${id}/dismiss`);
const items = async (inboxId: string) => (await rig.workItemsOf(inboxId)).length;
const leads = (phone: string, tenant = rig.A) => rig.leadsOf(tenant, phone);

describe('the list and its count of webhook leads', () => {
  it('agree in every state, make with the Meta and website list the count of the staff queues, and hold nothing of another business', async () => {
    const mA = await broken(rig.managerA);
    const mB = await broken(rig.managerB);
    const first = await stick(mA);
    const second = await stick(mA);
    // a repeat with other content (the same id, new content) waits for a person's choice
    const withId = await (async () => {
      const r = await rig.call(rig.managerA, 'POST', BASE, {
        body: { name: 'With id', location_id: rig.A.locationIds[0], id_path: 'event.id' },
      });
      const m = { id: r.json.source.id, publicId: r.json.source.public_id, secret: r.json.secret };
      await putMap(rig.managerA, m.id, [...usual, contact('lead.mobile', 'phone')]);
      await rig.call(rig.managerA, 'PATCH', `${BASE}/${m.id}`, {
        body: { status: 'active' },
        etag: await etagOf(rig.managerA, m.id),
      });
      return m;
    })();
    const sameId = eventId();
    expect((await send(withId, stuckBody(phoneAE(), { event: { id: sameId } }))).status).toBe(202);
    expect((await send(withId, stuckBody(phoneAE(), { event: { id: sameId } }))).status).toBe(202);
    await rig.settle(2);
    const repeat = (await rig.inbox(withId.id)).find((e) => e.event_type === 'repeat_with_other_content');
    expect(repeat, 'the repeat is stored for staff').toBeDefined();
    const meta = await rig.metaEntry(rig.A);
    const onB = await stick(mB, phoneAE());

    const queue = async (who: Who) =>
      (await rig.call(who, 'GET', '/v1/reports/queues')).json.data.find(
        (q: Json) => q.key === 'lead_attention',
      )?.count;
    const agree = async (who: Who, expectTotal: number, label: string) => {
      const w = await listed(who);
      const old = (await rig.call(who, 'GET', ATTENTION)).json;
      expect(w.total, `${label}: the count is the list`).toBe(w.data.length);
      expect(w.total, `${label}`).toBe(expectTotal);
      expect(
        await queue(who),
        `${label}: with the Meta and website list it is the count of the staff queues`,
      ).toBe(w.total + old.total);
      return w;
    };
    const a1 = await agree(rig.managerA, 3, 'stuck for good and a repeat');
    const byId = new Map(a1.data.map((x) => [x.inbox_id as string, x]));
    expect(byId.get(first.inboxId)).toMatchObject({ status: 'needs_action', lead_source_id: mA.id });
    expect(byId.get(first.inboxId)?.reason, 'processing gave up: its code').toBe('lead_not_identified');
    expect(byId.get(repeat?.id as string)).toMatchObject({
      status: 'needs_action',
      reason: 'repeat_with_other_content',
    });
    expect(byId.get(first.inboxId)?.kept_until, 'the day its body goes is shown').toEqual(expect.any(String));
    expect([...byId.keys()], 'the Meta lead is in the other list').not.toContain(meta);
    expect((await rig.call(rig.managerA, 'GET', ATTENTION)).json.data.map((x: Json) => x.inbox_id)).toContain(
      meta,
    );

    // the same entry in every state the queue can leave it in: the list and the count move together
    const setState = (id: string, state: string, notBefore: Date | null) =>
      rig.pg.query(
        `update platform.work_item set state = $2, not_before = coalesce($3, not_before)
          where kind = 'inbound.process_inbox' and ref_id = $1`,
        [id, state, notBefore],
      );
    for (const [state, status] of [
      ['failed', 'waiting'],
      ['ready', 'waiting'],
      ['claimed', 'in_progress'],
      ['outcome_unknown', 'needs_action'],
    ] as const) {
      await setState(second.inboxId, state, new Date(rig.clock.now().getTime() + 90 * MIN));
      const w = await agree(rig.managerA, 3, `an entry in the state ${state}`);
      const item = w.data.find((x) => x.inbox_id === second.inboxId);
      expect(item?.status, state).toBe(status);
      expect(item?.next_try_at !== null, `${state}: a waiting lead has its next try`).toBe(
        status === 'waiting',
      );
    }
    // after the others are closed by staff, the count falls with the list
    expect((await dismiss(rig.managerA, first.inboxId)).status).toBe(200);
    await agree(rig.managerA, 2, 'one dismissed');
    expect((await dismiss(rig.managerA, repeat?.id as string)).status).toBe(200);
    await agree(rig.managerA, 1, 'the repeat dismissed');

    // another business: its own list and count, none of A's (and it is not empty, so the check can fail)
    const b = await agree(rig.managerB, 1, 'the other business');
    expect(b.data.map((x) => x.inbox_id)).toEqual([onB.inboxId]);
    expect(JSON.stringify(b)).not.toContain(second.inboxId);
    expect(JSON.stringify(await listed(rig.managerA))).not.toContain(onB.inboxId);
    // no personal data in either list
    for (const text of [JSON.stringify(a1), JSON.stringify(b)]) {
      expect(text).not.toContain(first.phone);
      expect(text).not.toContain('Synthetic Stuck Person');
    }
  });
});

describe('"Try again"', () => {
  it('without a repair it makes no lead; after the repair exactly one, also pressed twice; then it is done', async () => {
    const m = await broken(rig.managerA);
    const e = await stick(m);
    const open = await retry(rig.managerA, e.inboxId);
    expect(open.status, open.text).toBe(200);
    expect(open.json).toMatchObject({ inbox_id: e.inboxId, result: 'queued' });
    await rig.drain();
    expect(await leads(e.phone), 'nothing to identify: it never makes a lead from nothing').toHaveLength(0);
    expect(await ids(rig.managerA), 'and it is still listed').toContain(e.inboxId);

    await repair(rig.managerA, m);
    const itemsBefore = await items(e.inboxId);
    const key = crypto.randomUUID();
    const one = await retry(rig.managerA, e.inboxId, key);
    expect(one.json.result).toBe('queued');
    const replay = await retry(rig.managerA, e.inboxId, key);
    expect(replay.headers.get('idempotent-replayed'), 'the same press twice is the same answer').toBe('true');
    expect(replay.json).toEqual(one.json);
    expect(await items(e.inboxId), 'one new item').toBe(itemsBefore + 1);
    await rig.drain();
    expect(await leads(e.phone), 'exactly one lead').toHaveLength(1);
    expect((await rig.inbox(m.id)).find((x) => x.id === e.inboxId)).toMatchObject({
      processed: true,
      lead_outcome: 'created',
    });
    expect(await ids(rig.managerA), 'it left the list').not.toContain(e.inboxId);

    const late = await retry(rig.managerA, e.inboxId);
    expect(late.status, late.text).toBe(200);
    expect(late.json.result, 'a lead made meanwhile: nothing more').toBe('already_done');
    await rig.drain();
    expect(await leads(e.phone), 'still one').toHaveLength(1);
    expect(await items(e.inboxId)).toBe(itemsBefore + 1);
  });

  it('pressed many times at the same moment, with different keys, on many entries, repeated: one lead each, one new item each', async () => {
    for (let round = 0; round < 2; round += 1) {
      const m = await broken(rig.managerA);
      const entries = [];
      for (let i = 0; i < 4; i += 1) entries.push(await stick(m));
      await repair(rig.managerA, m);
      const before = await Promise.all(entries.map((e) => items(e.inboxId)));
      const answers = await Promise.all(
        entries.flatMap((e) => Array.from({ length: 6 }, () => retry(rig.managerA, e.inboxId))),
      );
      for (const a of answers) {
        expect(a.status, `round ${round}: ${a.text}`).toBe(200);
        expect(['queued', 'already_queued', 'already_done']).toContain(a.json.result);
      }
      expect(answers.filter((a) => a.json.result === 'queued').length, 'one press queued per entry').toBe(
        entries.length,
      );
      await rig.drain();
      for (const [i, e] of entries.entries()) {
        expect(await leads(e.phone), `round ${round}: one lead for entry ${i}`).toHaveLength(1);
        expect(await items(e.inboxId), `round ${round}: one new item for entry ${i}`).toBe(
          (before[i] as number) + 1,
        );
      }
      expect((await rig.inbox(m.id)).every((x) => x.processed)).toBe(true);
    }
  });

  it('a body deleted at day 30 cannot be tried again: refused, no lead, no new item, still listed, and "Dismiss" still closes it', async () => {
    const m = await broken(rig.managerA);
    const e = await stick(m);
    await repair(rig.managerA, m);
    await rig.advance(31 * DAY);
    await rig.drain();
    await rig.drain();
    expect(
      (await rig.rawBodies(rig.A)).some((b) => b.inbox_id === e.inboxId),
      'the purge deleted the body',
    ).toBe(false);
    const before = await items(e.inboxId);
    const r = await retry(rig.managerA, e.inboxId);
    expect(r.status, 'a clear refusal, not a failure').toBe(400);
    await rig.drain();
    expect(await leads(e.phone)).toHaveLength(0);
    expect(await items(e.inboxId)).toBe(before);
    const row = await listed(rig.managerA);
    expect(
      row.data.find((x) => x.inbox_id === e.inboxId),
      'still on the list',
    ).toBeDefined();
    expect(row.data.find((x) => x.inbox_id === e.inboxId)?.kept_until, 'with no body left').toBeNull();
    expect((await dismiss(rig.managerA, e.inboxId)).status).toBe(200);
    expect(await ids(rig.managerA)).not.toContain(e.inboxId);
  });

  it('a removed source: the delivery proven before is made into one lead or stays listed, never twice, never lost, never a failure; "Try all again" answers like an unknown source', async () => {
    const m = await broken(rig.managerA);
    const e = await stick(m);
    await repair(rig.managerA, m);
    const gone = await rig.call(rig.managerA, 'DELETE', `${BASE}/${m.id}`, {
      etag: await etagOf(rig.managerA, m.id),
    });
    expect(gone.status, gone.text).toBe(204);
    expect(await ids(rig.managerA), 'the stuck lead outlives its source').toContain(e.inboxId);
    const r = await retry(rig.managerA, e.inboxId);
    expect(r.status, r.text).toBeLessThan(500);
    await rig.drain();
    const made = (await leads(e.phone)).length;
    expect(made, 'at most one lead').toBeLessThanOrEqual(1);
    const stillListed = (await ids(rig.managerA)).includes(e.inboxId);
    expect(made === 1 || stillListed, 'a lead, or still on the list: never silently lost').toBe(true);
    expect(made === 1 && stillListed, 'not both').toBe(false);
    await retry(rig.managerA, e.inboxId);
    await rig.drain();
    expect(await leads(e.phone), 'a second press adds none').toHaveLength(made);
    const all = await rig.call(rig.managerA, 'POST', `${BASE}/${m.id}/retry-failed`);
    expect(all.status).toBe(404);
  });
});

describe('"Try all again" after a repair', () => {
  it('queues every stuck entry of the source once, not the repeat that waits for a choice; again it queues none', async () => {
    const m = await broken(rig.managerA, { id_path: 'event.id' });
    const entries = [await stick(m), await stick(m), await stick(m)];
    // a repeat: the same id as a stuck one, other content
    await repair(rig.managerA, m);
    const phoneOfRepeat = phoneAE();
    // the first entry's id is not known to the test: send a repeat of a fresh id
    const sameId = eventId();
    expect((await send(m, stuckBody(phoneAE(), { event: { id: sameId } }))).status).toBe(202);
    await rig.settle(1);
    expect((await send(m, stuckBody(phoneOfRepeat, { event: { id: sameId } }))).status).toBe(202);
    await rig.settle(1);
    const repeat = (await rig.inbox(m.id)).find((e) => e.event_type === 'repeat_with_other_content');
    expect(repeat, 'a repeat waits for a person').toBeDefined();
    const beforeRepeat = await ids(rig.managerA);
    expect(beforeRepeat).toContain(repeat?.id);

    const r = await rig.call(rig.managerA, 'POST', `${BASE}/${m.id}/retry-failed`);
    expect(r.status, r.text).toBe(200);
    expect(r.json.queued, 'the three stuck ones').toBe(entries.length);
    await rig.drain();
    for (const e of entries) expect(await leads(e.phone), 'one lead each').toHaveLength(1);
    expect(await leads(phoneOfRepeat), 'the repeat was not made a lead').toHaveLength(0);
    expect(await ids(rig.managerA)).toContain(repeat?.id);
    const again = await rig.call(rig.managerA, 'POST', `${BASE}/${m.id}/retry-failed`);
    expect(again.json.queued, 'nothing left to queue').toBe(0);
    // the repeat itself is made a lead by a person's choice: one by one
    const one = await retry(rig.managerA, repeat?.id as string);
    expect(one.json.result).toBe('queued');
    await rig.drain();
    expect(await leads(phoneOfRepeat), 'a person\u2019s "Try again" makes it a lead').toHaveLength(1);
  });
});

describe('"Dismiss"', () => {
  it('takes the entry off the list, deletes its body, closes it with its outcome, audits with ids only; a second press and a "Try again" after it change nothing', async () => {
    const m = await broken(rig.managerA);
    const mark = marker('Body');
    const e = await stick(m, phoneAE(), { note: mark });
    expect(
      (await rig.rawBodies(rig.A)).some((b) => b.inbox_id === e.inboxId),
      'control: the body is kept',
    ).toBe(true);
    const r = await dismiss(rig.managerA, e.inboxId);
    expect(r.status, r.text).toBe(200);
    expect(r.json).toMatchObject({ inbox_id: e.inboxId, result: 'dismissed' });
    expect(await ids(rig.managerA)).not.toContain(e.inboxId);
    expect(
      (await rig.rawBodies(rig.A)).some((b) => b.inbox_id === e.inboxId),
      'its body is gone',
    ).toBe(false);
    expect((await rig.inbox(m.id)).find((x) => x.id === e.inboxId)).toMatchObject({
      processed: true,
      lead_outcome: 'dismissed',
    });
    const rows = (await rig.auditRows(rig.A, 'lead_webhook.%')).filter((a) => a.entity_id === e.inboxId);
    expect(rows.map((a) => a.action)).toEqual(['lead_webhook.dismissed']);
    expect(JSON.stringify(rows), 'ids and codes only').not.toContain(e.phone);
    expect(JSON.stringify(rows)).not.toContain(mark);

    expect((await dismiss(rig.managerA, e.inboxId)).json.result, 'a second press').toBe('already_done');
    await repair(rig.managerA, m);
    expect((await retry(rig.managerA, e.inboxId)).json.result).toBe('already_done');
    await rig.drain();
    expect(await leads(e.phone), 'a dismissed lead is never made').toHaveLength(0);
    expect(await rig.scanAll([mark]), 'its content is nowhere').toEqual({});
  });

  it('"Try again" and "Dismiss" at the same moment end in exactly one of the two, never both, repeated', async () => {
    const m = await broken(rig.managerA);
    const entries = [];
    for (let i = 0; i < 6; i += 1) entries.push(await stick(m));
    await repair(rig.managerA, m);
    const answers = await Promise.all(
      entries.flatMap((e) => [
        retry(rig.managerA, e.inboxId),
        dismiss(rig.managerA, e.inboxId),
        retry(rig.managerA, e.inboxId),
      ]),
    );
    for (const a of answers) expect(a.status, a.text).toBe(200);
    await rig.settle(2);
    const state = await rig.inbox(m.id);
    for (const e of entries) {
      const row = state.find((x) => x.id === e.inboxId);
      const made = (await leads(e.phone)).length;
      expect(row?.processed, 'closed one way or the other').toBe(true);
      expect(
        made + (row?.lead_outcome === 'dismissed' ? 1 : 0),
        'a lead or a dismissal, not both and not neither',
      ).toBe(1);
      expect(row?.lead_outcome).toBe(made === 1 ? 'created' : 'dismissed');
    }
    const left = await ids(rig.managerA);
    for (const e of entries) expect(left, 'closed entries are off the list').not.toContain(e.inboxId);
  });
});

describe('who may', () => {
  it('another business\u2019s entry answers like an unknown one and is not changed; each business works on its own; Meta and website leads are not for these buttons', async () => {
    const mA = await broken(rig.managerA);
    const mB = await broken(rig.managerB);
    const own = await stick(mA);
    const theirs = await stick(mB, phoneAE());
    const meta = await rig.metaEntry(rig.A);
    await repair(rig.managerB, mB);
    const beforeItems = await items(own.inboxId);
    const code = (r: { status: number; json: Json }) => ({ status: r.status, code: r.json?.code });
    for (const [action, call] of [
      ['retry', (who: Who, id: string) => retry(who, id)],
      ['dismiss', (who: Who, id: string) => dismiss(who, id)],
    ] as const) {
      const foreign = await call(rig.managerB, own.inboxId);
      const unknown = await call(rig.managerB, uuidv7());
      expect(foreign.status, `${action}: ${foreign.text}`).toBe(404);
      expect(code(foreign)).toEqual(code(unknown));
      const metaTry = await call(rig.managerA, meta);
      expect(metaTry.status, `${action} of a Meta lead`).toBe(404);
      expect((await call(rig.managerA, 'not-an-id')).status).toBe(404);
    }
    expect((await rig.inbox(mA.id)).find((x) => x.id === own.inboxId)?.processed).toBe(false);
    expect(await items(own.inboxId)).toBe(beforeItems);
    expect(
      (await rig.pg.query('select processed from inbound.inbox where id = $1', [meta])).rows[0].processed,
      'the Meta lead is as it was',
    ).toBe(false);
    expect(await ids(rig.managerA)).toContain(own.inboxId);
    // control: the other business retries its own and gets its lead
    expect((await retry(rig.managerB, theirs.inboxId)).json.result).toBe('queued');
    await rig.drain();
    expect(await leads(theirs.phone, rig.B), 'B made its lead').toHaveLength(1);
    expect(await leads(theirs.phone, rig.A), 'and nobody else has it').toHaveLength(0);
    // "Try all again" of another business's source: 404, nothing queued
    const all = await rig.call(rig.managerB, 'POST', `${BASE}/${mA.id}/retry-failed`);
    expect(all.status).toBe(404);
    expect(await items(own.inboxId)).toBe(beforeItems);
  });

  it('a viewer reads the list and gets 403 on "Try again", "Dismiss" and "Try all again"; without integrations.view even the list is 403; nothing changes', async () => {
    const m = await broken(rig.managerA);
    const e = await stick(m);
    for (const who of [rig.viewerA, rig.viewOnlyA]) {
      expect((await rig.call(who, 'GET', LIST)).status, 'a viewer reads the list').toBe(200);
      expect((await ids(who)).includes(e.inboxId)).toBe(true);
      expect((await retry(who, e.inboxId)).status).toBe(403);
      expect((await dismiss(who, e.inboxId)).status).toBe(403);
      expect((await rig.call(who, 'POST', `${BASE}/${m.id}/retry-failed`)).status).toBe(403);
    }
    expect((await rig.call(rig.nobodyA, 'GET', LIST)).status).toBe(403);
    expect((await rig.call(rig.nobodyA, 'GET', `${ATTENTION}/${e.inboxId}`)).status).toBe(403);
    expect((await retry(rig.nobodyA, e.inboxId)).status).toBe(403);
    expect((await dismiss(rig.nobodyA, e.inboxId)).status).toBe(403);
    expect((await rig.inbox(m.id)).find((x) => x.id === e.inboxId)?.processed).toBe(false);
    expect(await ids(rig.managerA)).toContain(e.inboxId);
  });
});

describe('reading one stuck lead', () => {
  const one = (who: Who, id: string) => rig.call(who, 'GET', `${ATTENTION}/${id}`);

  it('shows its fields, types, reason and the day its body goes; the values only to who may read Contacts; a deleted body says so; another business, a Meta lead and a malformed id are 404; nothing in the logs', async () => {
    const m = await broken(rig.managerA);
    const mark = marker('Stuckvalue');
    const phone = phoneAE();
    const e = await stick(m, phone, { note: mark });
    const withValues = await one(rig.managerA, e.inboxId);
    expect(withValues.status, withValues.text).toBe(200);
    expect(withValues.text, 'the field names').toContain('lead.mobile');
    expect(withValues.text, 'the reason').toContain('lead_not_identified');
    expect(withValues.text, 'a reader of Contacts sees the values').toContain(mark);
    expect(withValues.text).toContain(phone);
    expect(withValues.text, 'the day its body goes').toMatch(/kept_until"\s*:\s*"20/);
    for (const who of [rig.viewOnlyA, rig.noContactsA]) {
      const names = await one(who, e.inboxId);
      expect(names.status, names.text).toBe(200);
      expect(names.text, 'the names without the values').toContain('lead.mobile');
      expect(names.text).not.toContain(mark);
      expect(names.text).not.toContain(phone);
    }
    // not for another business, a Meta lead, an unknown or a malformed id: the same answer
    const unknown = await one(rig.managerA, uuidv7());
    expect(unknown.status).toBe(404);
    for (const [who, id] of [
      [rig.managerB, e.inboxId],
      [rig.managerA, await rig.metaEntry(rig.A)],
      [rig.managerA, 'not-an-id'],
    ] as const) {
      const r = await one(who, id);
      expect(r.status, r.text).toBe(404);
      expect(r.json?.code).toBe(unknown.json?.code);
    }
    // control: the other business reads its own
    const mB = await broken(rig.managerB);
    const own = await stick(mB, phoneAE());
    expect((await one(rig.managerB, own.inboxId)).status).toBe(200);
    expect((await one(rig.managerA, own.inboxId)).status, 'and A does not').toBe(404);

    // nothing of it in the logs
    const logs = rig.logLines.join('\n').toLowerCase();
    for (const n of [mark, phone]) expect(logs.includes(n.toLowerCase())).toBe(false);

    // the body is deleted at day 30: it says so, shows no values and the entry is still readable
    await rig.advance(31 * DAY);
    await rig.drain();
    await rig.drain();
    const gone = await one(rig.managerA, e.inboxId);
    expect(gone.status, gone.text).toBe(200);
    expect(gone.text, 'it says the body is gone').toMatch(/delet|gone/i);
    expect(gone.text).not.toContain(mark);
    expect(gone.text).not.toContain(phone);
  });
});

describe('a person limited to one Location (audit point L3)', () => {
  it('view, manage and contacts.view at ONE Location only: 403 on the list of sources, one source, a change, the stuck list, one stuck lead, "Try again" and "Dismiss"; nothing changes', async () => {
    const m = await broken(rig.managerA);
    const e = await stick(m);
    const who = rig.oneLocationA;
    const before = (await rig.call(rig.managerA, 'GET', `${BASE}/${m.id}`)).json;
    const calls: [string, string, Json?][] = [
      ['GET', BASE],
      ['GET', `${BASE}/${m.id}`],
      ['PATCH', `${BASE}/${m.id}`, { name: 'Taken by a branch person' }],
      ['GET', LIST],
      ['GET', `${ATTENTION}/${e.inboxId}`],
      ['POST', `${ATTENTION}/${e.inboxId}/retry`],
      ['POST', `${ATTENTION}/${e.inboxId}/dismiss`],
    ];
    for (const [method, path, payload] of calls) {
      const r = await rig.call(who, method, path, {
        ...(payload === undefined ? {} : { body: payload }),
        etag: `"${before.version}"`,
      });
      expect(r.status, `${method} ${path}: ${r.text}`).toBe(403);
    }
    await repair(rig.managerA, m);
    await rig.drain();
    const after = (await rig.call(rig.managerA, 'GET', `${BASE}/${m.id}`)).json;
    expect(after.name, 'not renamed').toBe(before.name);
    expect(
      (await rig.inbox(m.id)).find((x) => x.id === e.inboxId)?.processed,
      'not dismissed, not retried',
    ).toBe(false);
    expect(await items(e.inboxId), 'no new item').toBe(1);
    // control: the reads answer a person of the whole business
    for (const path of [BASE, `${BASE}/${m.id}`, LIST, `${ATTENTION}/${e.inboxId}`])
      expect((await rig.call(rig.managerA, 'GET', path)).status, `control ${path}`).toBe(200);
  });

  it('view and manage for the whole business but contacts.view at one Location only: names and no values, in the last test and in a stuck lead', async () => {
    const who = rig.contactsAtOneA;
    const m = await broken(rig.managerA);
    const mark = marker('Scoped');
    const phone = phoneAE();
    const e = await stick(m, phone, { note: mark });
    const stuck = await rig.call(who, 'GET', `${ATTENTION}/${e.inboxId}`);
    expect(stuck.status, stuck.text).toBe(200);
    expect(stuck.text, 'the names').toContain('lead.mobile');
    expect(stuck.text).not.toContain(mark);
    expect(stuck.text).not.toContain(phone);
    // the last test of a source in testing
    const t = await rig.call(rig.managerA, 'POST', BASE, {
      body: { name: 'Scoped test', location_id: rig.A.locationIds[0] },
    });
    const test = { id: t.json.source.id, publicId: t.json.source.public_id, secret: t.json.secret };
    const tmark = marker('Tested');
    expect((await send(test, { event: { id: eventId() }, note: tmark })).status).toBe(202);
    const seen = await rig.call(rig.managerA, 'GET', `${BASE}/${test.id}/last-test`);
    expect(seen.text, 'control: a reader of every Contact sees the value').toContain(tmark);
    const names = await rig.call(who, 'GET', `${BASE}/${test.id}/last-test`);
    expect(names.status, names.text).toBe(200);
    expect(names.text, 'the names').toContain('note');
    expect(names.text).not.toContain(tmark);
    expect(names.json.values_shown).toBe(false);
  });
});

describe('what the buttons leave behind', () => {
  it('logs, audit rows, work items and events hold no body, phone, name, secret or public id', async () => {
    const m = await broken(rig.managerA);
    const mark = marker('Hidden');
    const e = await stick(m, phoneAE(), { note: mark });
    await retry(rig.managerA, e.inboxId);
    await repair(rig.managerA, m);
    await retry(rig.managerA, e.inboxId);
    await rig.drain();
    const other = await broken(rig.managerA);
    const second = await stick(other, phoneAE(), { note: mark });
    await dismiss(rig.managerA, second.inboxId);
    const needles = [e.phone, second.phone, mark, m.secret, m.publicId, 'Synthetic Stuck Person'];
    const logs = rig.logLines.join('\n').toLowerCase();
    for (const n of needles)
      expect(logs.includes(n.toLowerCase()), `log line holds "${n.slice(0, 8)}..."`).toBe(false);
    const hits = await rig.scanAll([e.phone, mark, m.secret]);
    for (const table of [
      'platform.audit_log',
      'platform.work_item',
      'platform.business_event',
      'platform.idempotency_record',
    ])
      expect(hits[table], `${table} holds personal data or a secret`).toBeUndefined();
    expect(
      (await leads(e.phone)).length,
      'control: the lead was made, so the scan looked at a real run',
    ).toBe(1);
  });
});
