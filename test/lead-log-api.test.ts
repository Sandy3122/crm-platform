// M15-L3/L4: the Lead log routes (PADR-106), through the real composed API. Written from the task's rules, not from the code:
//   * another business's entry answers 404 on the detail and on send again, exactly like an unknown id, and is in no list;
//   * the list needs `integrations.view` (403 without); the two actions need `integrations.manage` (403 for a viewer, and
//     `can_send_again` / `can_dismiss` are false for that viewer);
//   * a website form that made a lead shows `lead_made` with its `lead_id`, and a field NAME that looks personal is not stored;
//   * send again pressed twice at once queues one work item; on a made lead it answers `already_made`.
// Every case also shows the other business (or the person with the right) getting its data, so none passes by seeing nothing.
// Real PostgreSQL 18, synthetic data only. Not covered here: dismiss, the filters and the cursor, the count rows, the detail's
// timeline and attribution.
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createHostedForm } from '../src/platform/inbound/index.ts';
import { placementOf } from '../src/platform/inbound/lead-outcome.ts';
import { WorkerPool } from '../src/platform/work/index.ts';
import { type Json, type Rig, type Side, startRig } from './support/ad-result-routes-rig.ts';
import { goodBody, ORIGIN_A, ORIGIN_B, phoneAE } from './support/hosted-form-rig.ts';

const LOG = '/v1/lead-log';
const NEVER = '0194c1de-0000-7000-8000-000000000000';
const PERSONAL_NAME = '971500001777'; // a field NAME that looks like a phone number (a form key cannot be one: see below)

let r: Rig;
let A: Side;
let B: Side;
let pool: WorkerPool;
let formA: { id: string; key: string };
let formB: { id: string; key: string };
let viewer: string;
let noView: string;

async function makeForm(s: Side, origin: string) {
  const key = `leadlog${Math.random().toString(36).slice(2)}${Date.now().toString(36)}`;
  const id = await r.t.db.withTenant(s.tn.tenantId, (tx) =>
    createHostedForm(tx, {
      formKey: key,
      allowedOrigins: [origin],
      rateLimitPerMinute: 10_000,
      rateLimitPerSourcePerMinute: 1_000,
    }),
  );
  return { id, key };
}
const drain = async () => {
  for (let i = 0; i < 50; i += 1) if ((await pool.runOnce()).length === 0) return;
};
/** a website-form submission; returns the inbox entry it made (the log's id) */
async function submit(s: Side, form: { id: string; key: string }, origin: string, fields: Json = {}) {
  const res = await fetch(`${r.base}/v1/public/forms/${encodeURIComponent(form.key)}/submissions`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', origin },
    body: JSON.stringify(
      goodBody({ fields: { full_name: 'Synthetic Lead Log', phone: phoneAE(), ...fields } }),
    ),
  });
  expect(res.status, await res.text()).toBe(202);
  const row = (
    await r.root.query(
      'select id from inbound.inbox where tenant_id = $1 and hosted_form_id = $2 order by received_at desc, id desc limit 1',
      [s.tn.tenantId, form.id],
    )
  ).rows[0];
  // the database stamps its own now(); the log's window is read from the clock of the test
  await r.root.query('update inbound.inbox set received_at = $2 where id = $1', [
    row.id,
    new Date(r.clock.now().getTime() - 60_000),
  ]);
  return row.id as string;
}
/** a submission whose try failed for good: stored, then its work item is dead */
async function failedEntry(s: Side, form: { id: string; key: string }, origin: string) {
  const id = await submit(s, form, origin);
  await r.root.query(
    `update platform.work_item set state = 'dead', finished_at = $2, last_error_code = 'lead_not_identified'
      where tenant_id = $1 and ref_id = $3 and kind = 'inbound.process_inbox'`,
    [s.tn.tenantId, r.clock.now(), id],
  );
  return id;
}
const liveItems = async (s: Side, id: string) =>
  (
    await r.root.query(
      `select count(*)::int as n from platform.work_item
        where tenant_id = $1 and ref_id = $2 and kind = 'inbound.process_inbox' and state in ('ready', 'claimed', 'failed')`,
      [s.tn.tenantId, id],
    )
  ).rows[0].n as number;

beforeAll(async () => {
  r = await startRig();
  A = await r.side('Lead log A');
  B = await r.side('Lead log B');
  pool = new WorkerPool(r.t.db, r.runtime.registry, r.clock, {
    pool: 'b',
    workerId: 'lead-log',
    concurrency: 1,
  });
  formA = await makeForm(A, ORIGIN_A);
  formB = await makeForm(B, ORIGIN_B);
  viewer = (await A.as(['integrations.view'])).cookie;
  noView = (await A.as(['locations.view'])).cookie;
}, 180_000);
afterAll(async () => r?.stop());

describe('another business', () => {
  it("B's entry answers 404 on the detail and on send again, like an unknown id; it is in no list of A; B reaches its own", async () => {
    const entryA = await failedEntry(A, formA, ORIGIN_A);
    const entryB = await failedEntry(B, formB, ORIGIN_B);
    const detail = await r.call(A.admin, 'GET', `${LOG}/${entryB}`);
    const unknown = await r.call(A.admin, 'GET', `${LOG}/${NEVER}`);
    expect(detail.status, detail.text).toBe(404);
    expect(unknown.status).toBe(404);
    expect(detail.json?.type).toBe(unknown.json?.type);
    const again = await r.call(A.admin, 'POST', `${LOG}/${entryB}/send-again`);
    expect(again.status, again.text).toBe(404);
    expect(await liveItems(B, entryB), "B's entry was not queued by A").toBe(0);

    const listA = await r.call(A.admin, 'GET', LOG);
    expect(listA.status, listA.text).toBe(200);
    const idsA = (listA.json.data as { id: string }[]).map((x) => x.id);
    expect(idsA).toContain(entryA);
    expect(idsA).not.toContain(entryB);
    const idsB = ((await r.call(B.admin, 'GET', LOG)).json.data as { id: string }[]).map((x) => x.id);
    expect(idsB).toContain(entryB);
    expect(idsB).not.toContain(entryA);
    expect((await r.call(B.admin, 'GET', `${LOG}/${entryB}`)).status).toBe(200);
    expect((await r.call(B.admin, 'POST', `${LOG}/${entryB}/send-again`)).status).toBe(200);
  });
});

describe('who may', () => {
  it('without integrations.view the list answers 403; with it, 200', async () => {
    const denied = await r.call(noView, 'GET', LOG);
    expect(denied.status, denied.text).toBe(403);
    expect((await r.call(viewer, 'GET', LOG)).status).toBe(200);
  });

  it('a viewer sees can_send_again and can_dismiss false and send again answers 403; the administrator sees both true', async () => {
    const id = await failedEntry(A, formA, ORIGIN_A);
    const asViewer = await r.call(viewer, 'GET', LOG);
    const mine = (asViewer.json.data as Json[]).find((x) => x.id === id);
    expect(mine, 'the viewer sees the entry').toBeDefined();
    expect(mine.can_send_again).toBe(false);
    expect(mine.can_dismiss).toBe(false);
    const press = await r.call(viewer, 'POST', `${LOG}/${id}/send-again`);
    expect(press.status, press.text).toBe(403);
    expect(await liveItems(A, id), 'nothing queued by the viewer').toBe(0);

    const asAdmin = (await r.call(A.admin, 'GET', LOG)).json.data as Json[];
    const theirs = asAdmin.find((x) => x.id === id);
    expect(theirs.can_send_again).toBe(true);
    expect(theirs.can_dismiss).toBe(true);
  });
});

describe('what a website form made', () => {
  it('a made lead shows lead_made with its lead_id and the names of its fields, never their values', async () => {
    const id = await submit(A, formA, ORIGIN_A, { topic: 'whitening' });
    await drain();
    const row = ((await r.call(A.admin, 'GET', LOG)).json.data as Json[]).find((x) => x.id === id);
    expect(row, 'the entry is in the log').toBeDefined();
    expect(row.result).toBe('lead_made');
    expect(row.lead_id).toEqual(expect.any(String));
    const stored = (await r.root.query('select placement::text as p from inbound.inbox where id = $1', [id]))
      .rows[0].p as string;
    expect(stored).toContain('topic');
    expect(stored).not.toContain('whitening');
  });

  it('a field name that looks like a phone number or an e-mail address is counted, not kept in the placement', () => {
    // a website form's key cannot be one (400, a key starts with a letter), so the rule is checked where the placement is made:
    // the same path serves the incoming webhook, whose field paths come from the sender
    const map = { fields: Object.create(null), consents: {}, defaultLocationId: null };
    const answers = [PERSONAL_NAME, 'ravi@example.com', 'topic'].map((key) => ({ key, values: ['x'] }));
    const p = placementOf(map, answers, [], []);
    expect(p.fields.map((f) => f.name)).toEqual(['topic']);
    expect(p.hidden).toBe(2);
    expect(JSON.stringify(p)).not.toContain(PERSONAL_NAME);
    expect(JSON.stringify(p)).not.toContain('ravi@');
  });
});

describe('send again', () => {
  it('two presses at once on a failed entry queue one work item (repeated)', async () => {
    for (let round = 0; round < 4; round += 1) {
      const id = await failedEntry(A, formA, ORIGIN_A);
      expect(await liveItems(A, id)).toBe(0);
      const both = await Promise.all([
        r.call(A.admin, 'POST', `${LOG}/${id}/send-again`),
        r.call(A.admin, 'POST', `${LOG}/${id}/send-again`),
      ]);
      for (const p of both) expect(p.status, p.text).toBe(200);
      expect(both.map((p) => p.json.result).sort()).toEqual(['already_live', 'queued']);
      expect(await liveItems(A, id), `round ${round}`).toBe(1);
    }
  });

  it('on a lead that was made it answers already_made and queues nothing', async () => {
    const id = await submit(A, formA, ORIGIN_A);
    await drain();
    const made = await r.call(A.admin, 'POST', `${LOG}/${id}/send-again`);
    expect(made.status, made.text).toBe(200);
    expect(made.json.result).toBe('already_made');
    expect(await liveItems(A, id)).toBe(0);
  });
});
