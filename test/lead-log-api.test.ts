// M15-L3/L4: the Lead log routes (PADR-106), through the real composed API. Written from the task's rules, not from the code:
//   * another business's entry answers 404 on the detail and on send again, exactly like an unknown id, and is in no list;
//   * the list needs `integrations.view` (403 without); the two actions need `integrations.manage` (403 for a viewer, and
//     `can_send_again` / `can_dismiss` are false for that viewer);
//   * a website form that made a lead shows `lead_made` with its `lead_id`, and a field NAME that looks personal is not stored;
//   * send again pressed twice at once queues one work item; on a made lead it answers `already_made`.
// Every case also shows the other business (or the person with the right) getting its data, so none passes by seeing nothing.
// M15-L6 adds: the search route (POST, the text in the body) keeps another business's entries out and answers 403 without the
// right; the search text is never in the address or the API's log; a WhatsApp message's text shows only to a viewer who may read
// message bodies, and a secret in it never shows.
// Real PostgreSQL 18, synthetic data only. Not covered here: dismiss, the filters and the cursor, the count rows, the detail's
// timeline and attribution.
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createHostedForm } from '../src/platform/inbound/index.ts';
import { placementOf } from '../src/platform/inbound/lead-outcome.ts';
import { WorkerPool } from '../src/platform/work/index.ts';
import { type Json, type Rig, type Side, startRig } from './support/ad-result-routes-rig.ts';
import { goodBody, ORIGIN_A, ORIGIN_B, phoneAE } from './support/hosted-form-rig.ts';

const LOG = '/v1/lead-log';
const SEARCH = '/v1/lead-log/search';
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
/** a website-form submission with the visit the page sends beside it (raw, as the browser read it) */
async function submitWithVisit(s: Side, form: { id: string; key: string }, origin: string, visit: Json) {
  const res = await fetch(`${r.base}/v1/public/forms/${encodeURIComponent(form.key)}/submissions`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', origin },
    body: JSON.stringify({
      ...goodBody({ fields: { full_name: 'Synthetic Visit Person', phone: phoneAE() } }),
      visit,
    }),
  });
  expect(res.status, await res.text()).toBe(202);
  const row = (
    await r.root.query(
      'select id from inbound.inbox where tenant_id = $1 and hosted_form_id = $2 order by received_at desc, id desc limit 1',
      [s.tn.tenantId, form.id],
    )
  ).rows[0];
  await r.root.query('update inbound.inbox set received_at = $2 where id = $1', [
    row.id,
    new Date(r.clock.now().getTime() - 60_000),
  ]);
  return row.id as string;
}
/** a WhatsApp message of a business, as the inbox keeps it (root: the test plants it) */
async function whatsappEntry(s: Side, payload: Json) {
  const route = (
    await r.root.query(
      `insert into inbound.route (tenant_id, system, external_id, status) values ($1, 'gallabox', $2, 'active') returning id`,
      [s.tn.tenantId, `syn-leadlog-${crypto.randomUUID()}`],
    )
  ).rows[0].id as string;
  const at = new Date(r.clock.now().getTime() - 60_000);
  return (
    await r.root.query(
      `insert into inbound.inbox (tenant_id, system, event_type, route_id, vendor_event_id, payload, processed, processed_at, received_at)
       values ($1, 'gallabox', 'message', $2, $3, $4, true, $5, $5) returning id`,
      [s.tn.tenantId, route, `syn-msg-${crypto.randomUUID()}`, JSON.stringify(payload), at],
    )
  ).rows[0].id as string;
}
/** a website tracking visit of a business, still waiting for its chat (root: the test plants it) */
async function siteVisit(s: Side, visit: Json) {
  const site = (
    await r.root.query(
      `insert into inbound.website (tenant_id, name, public_key, allowed_origins) values ($1, 'Synthetic site', $2, $3) returning id`,
      [s.tn.tenantId, crypto.randomUUID().replaceAll('-', ''), ['https://lp.example.com']],
    )
  ).rows[0].id as string;
  const at = new Date(r.clock.now().getTime() - 60_000);
  return (
    await r.root.query(
      `insert into inbound.whatsapp_site_visit (tenant_id, website_id, id_hash, visit, created_at, expires_at)
       values ($1, $2, sha256(gen_random_uuid()::text::bytea), $3, $4, $5) returning id`,
      [s.tn.tenantId, site, JSON.stringify(visit), at, new Date(at.getTime() + 6 * 86_400_000)],
    )
  ).rows[0].id as string;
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

describe('search (M15-L6)', () => {
  it("finds A's entry by its form id; B's form id finds nothing for A; B finds its own; 403 without integrations.view", async () => {
    const entryA = await failedEntry(A, formA, ORIGIN_A);
    const entryB = await failedEntry(B, formB, ORIGIN_B);
    const found = await r.call(A.admin, 'POST', SEARCH, { body: { q: formA.id } });
    expect(found.status, found.text).toBe(200);
    expect((found.json.data as Json[]).map((x) => x.id)).toContain(entryA);
    const other = await r.call(A.admin, 'POST', SEARCH, { body: { q: formB.id } });
    expect(other.status, other.text).toBe(200);
    expect((other.json.data as Json[]).map((x) => x.id)).not.toContain(entryB);
    expect(other.json.data).toEqual([]);
    const own = await r.call(B.admin, 'POST', SEARCH, { body: { q: formB.id } });
    expect((own.json.data as Json[]).map((x) => x.id)).toContain(entryB);

    const denied = await r.call(noView, 'POST', SEARCH, { body: { q: formA.id } });
    expect(denied.status, denied.text).toBe(403);
    expect((await r.call(viewer, 'POST', SEARCH, { body: { q: formA.id } })).status).toBe(200);
  });

  it('the search text is never in the address or in the log, and the answer is not kept by a cache', async () => {
    const marker = `zq${Math.random().toString(36).slice(2, 10)}campaign`;
    const before = r.logs.length;
    const res = await r.call(A.admin, 'POST', SEARCH, { body: { q: marker } });
    expect(res.status, res.text).toBe(200);
    expect(res.headers.get('cache-control')).toContain('no-store');
    // the text is in the body (the route is a POST, fixed address), and nothing the API wrote holds it
    expect(r.logs.slice(before).join('\n')).not.toContain(marker);
    expect(r.logs.join('\n')).not.toContain(marker);
    // and the list never reads a search text from its address: one put there changes nothing
    const plain = ((await r.call(A.admin, 'GET', LOG)).json.data as Json[]).map((x) => x.id);
    const viaQuery = await r.call(A.admin, 'GET', LOG, { query: `?q=${NEVER}` });
    expect(viaQuery.status).toBe(200);
    expect(plain.length).toBeGreaterThan(0);
    expect((viaQuery.json.data as Json[]).map((x) => x.id)).toEqual(plain);
  });
});

describe('a WhatsApp message (M15-L6)', () => {
  it('its text shows only to a viewer who may read message bodies; a token in it never shows', async () => {
    const text = 'Synthetic question about opening hours';
    const id = await whatsappEntry(A, {
      whatsapp: { type: 'text', text: { body: text }, from: '971500009876' },
      api_token: 'tok-synthetic-secret',
      session: 'eyJhbGciOiJIUzI1NiJ9.synthetic',
    });

    const listed = ((await r.call(viewer, 'GET', LOG)).json.data as Json[]).find((x) => x.id === id);
    expect(listed, 'every incoming item is listed, a WhatsApp message too').toBeDefined();
    expect(listed.result).toBe('no_lead');

    const hidden = await r.call(viewer, 'GET', `${LOG}/${id}`);
    expect(hidden.status, hidden.text).toBe(200);
    expect(hidden.json.payload.state).toBe('hidden');
    expect(hidden.text).not.toContain(text);
    expect(hidden.text).not.toContain('tok-synthetic-secret');

    const reader = (await A.as(['integrations.view', 'health_data.view'])).cookie;
    const shown = await r.call(reader, 'GET', `${LOG}/${id}`);
    expect(shown.status, shown.text).toBe(200);
    expect(shown.json.payload.state).toBe('shown');
    expect(shown.text).toContain(text);
    expect(shown.text).not.toContain('tok-synthetic-secret');
    expect(shown.text).not.toContain('eyJhbGciOiJIUzI1NiJ9');
    // the person's number shows only to a viewer who may see contacts
    expect(shown.text).not.toContain('971500009876');
    const withContacts = (await A.as(['integrations.view', 'health_data.view', 'contacts.view'])).cookie;
    expect((await r.call(withContacts, 'GET', `${LOG}/${id}`)).text).toContain('971500009876');
  });

  it('contacts.view at one Location does not show the people of a message, which has no Location', async () => {
    const id = await whatsappEntry(A, {
      whatsapp: {
        type: 'text',
        text: { body: 'Synthetic hello' },
        from: '971500004321',
        wa_id: '971500004321',
      },
    });
    const oneLocation = (
      await A.as(['integrations.view', 'health_data.view'], {
        at: { locationId: A.w.locationId, perms: ['contacts.view'] },
      })
    ).cookie;
    const seen = await r.call(oneLocation, 'GET', `${LOG}/${id}`);
    expect(seen.status, seen.text).toBe(200);
    expect(seen.json.payload.state).toBe('shown');
    expect(seen.text).toContain('Synthetic hello');
    expect(seen.text).not.toContain('971500004321');
  });
});

describe('another business, every type (M15-L6)', () => {
  it("B's website tracking visit and WhatsApp message answer 404 to A, like an unknown id; B reaches both", async () => {
    const visitB = await siteVisit(B, {
      first: { page: 'https://lp.example.com/offer', values: { utm_source: 'google' } },
    });
    const chatB = await whatsappEntry(B, { whatsapp: { type: 'text', text: { body: 'Synthetic hello' } } });
    for (const id of [visitB, chatB]) {
      const theirs = await r.call(A.admin, 'GET', `${LOG}/${id}`);
      expect(theirs.status, theirs.text).toBe(404);
      expect(theirs.json?.type).toBe((await r.call(A.admin, 'GET', `${LOG}/${NEVER}`)).json?.type);
      expect((await r.call(B.admin, 'GET', `${LOG}/${id}`)).status).toBe(200);
    }
    const idsA = ((await r.call(A.admin, 'GET', LOG)).json.data as Json[]).map((x) => x.id);
    expect(idsA).not.toContain(visitB);
    expect(idsA).not.toContain(chatB);
  });
});

describe('what a web address carried (M15-L6, H1)', () => {
  it('a form visit with a click id and an e-mail in its address never shows either, in the detail or through search', async () => {
    const id = await submitWithVisit(A, formA, ORIGIN_A, {
      first: {
        at: new Date(r.clock.now().getTime() - 3_600_000).toISOString(),
        page: `${ORIGIN_A}/offer?email=leak.person%40example.com&token=resetcode123`,
        referrer: 'https://search.example.com/?q=leak.person%40example.com',
        values: {
          utm_source: 'synthsource',
          utm_campaign: 'synthspring',
          email: 'leak.person@example.com',
          gclid: 'Cj0SyntheticClick',
        },
      },
      click_ids: { gclid: 'Cj0SyntheticClick' },
    });
    const d = await r.call(A.admin, 'GET', `${LOG}/${id}`);
    expect(d.status, d.text).toBe(200);
    expect(d.json.payload.state).toBe('shown');
    for (const secret of ['leak.person', 'Cj0SyntheticClick', 'resetcode123'])
      expect(d.text, secret).not.toContain(secret);
    expect(d.text).toContain('synthsource');
    expect(d.json.payload.masked).toBeGreaterThan(0);
    const list = ((await r.call(A.admin, 'GET', LOG)).json.data as Json[]).find((x) => x.id === id);
    expect(JSON.stringify(list)).not.toContain('leak.person');

    for (const q of ['leak.person@example.com', 'Cj0SyntheticClick', 'resetcode123']) {
      const found = await r.call(A.admin, 'POST', SEARCH, { body: { q } });
      expect(found.status, found.text).toBe(200);
      expect(
        (found.json.data as Json[]).map((x) => x.id),
        q,
      ).not.toContain(id);
    }
    const byUtm = await r.call(A.admin, 'POST', SEARCH, { body: { q: 'synthspring' } });
    expect((byUtm.json.data as Json[]).map((x) => x.id)).toContain(id);
  });
});

describe('search by a person (M15-L6)', () => {
  it('a phone number finds the entry for a viewer who may see the person, not for one who may not', async () => {
    const phone = phoneAE();
    const res = await fetch(`${r.base}/v1/public/forms/${encodeURIComponent(formA.key)}/submissions`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', origin: ORIGIN_A },
      body: JSON.stringify(goodBody({ fields: { full_name: 'Synthetic Phone Person', phone } }, phone)),
    });
    expect(res.status, await res.text()).toBe(202);
    await drain();
    const id = (
      await r.root.query(
        'select id from inbound.inbox where tenant_id = $1 and hosted_form_id = $2 order by received_at desc, id desc limit 1',
        [A.tn.tenantId, formA.id],
      )
    ).rows[0].id as string;
    await r.root.query('update inbound.inbox set received_at = $2 where id = $1', [
      id,
      new Date(r.clock.now().getTime() - 60_000),
    ]);
    const q = phone.replace(/\D/g, '').slice(-9);
    const admin = await r.call(A.admin, 'POST', SEARCH, { body: { q } });
    expect(admin.status, admin.text).toBe(200);
    expect((admin.json.data as Json[]).map((x) => x.id)).toContain(id);
    const blind = await r.call(viewer, 'POST', SEARCH, { body: { q } });
    expect(blind.status, blind.text).toBe(200);
    expect((blind.json.data as Json[]).map((x) => x.id)).not.toContain(id);
  });

  it('a held person is never found by their phone number, not even by an admin', async () => {
    const phone = phoneAE();
    const res = await fetch(`${r.base}/v1/public/forms/${encodeURIComponent(formA.key)}/submissions`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', origin: ORIGIN_A },
      body: JSON.stringify(goodBody({ fields: { full_name: 'Synthetic Held Person', phone } }, phone)),
    });
    expect(res.status, await res.text()).toBe(202);
    await drain();
    const made = (
      await r.root.query(
        `select i.id, q.contact_id from inbound.inbox i join inquiry.inquiry q
           on q.tenant_id = i.tenant_id and q.id = i.inquiry_id
          where i.tenant_id = $1 and i.hosted_form_id = $2 order by i.received_at desc, i.id desc limit 1`,
        [A.tn.tenantId, formA.id],
      )
    ).rows[0] as { id: string; contact_id: string };
    await r.root.query('update inbound.inbox set received_at = $2 where id = $1', [
      made.id,
      new Date(r.clock.now().getTime() - 60_000),
    ]);
    const q = phone.replace(/\D/g, '').slice(-9);
    const before = await r.call(A.admin, 'POST', SEARCH, { body: { q } });
    expect((before.json.data as Json[]).map((x) => x.id)).toContain(made.id);
    // the hold, as the tenant's own hold machinery leaves it: the hold row and the search rows that follow it
    await r.root.query(
      `insert into platform.retention_hold (tenant_id, entity_type, record_id, reason, review_on, placed_at)
       values ($1, 'contact', $2, 'legal_request', '2031-01-01', $3)`,
      [A.tn.tenantId, made.contact_id, r.clock.now()],
    );
    await r.root.query(
      `update platform.search_entry set held = true
        where tenant_id = $1 and (record_id = $2 or record_id in (select id from inquiry.inquiry where contact_id = $2))`,
      [A.tn.tenantId, made.contact_id],
    );
    const after = await r.call(A.admin, 'POST', SEARCH, { body: { q } });
    expect(after.status, after.text).toBe(200);
    expect((after.json.data as Json[]).map((x) => x.id)).not.toContain(made.id);
  });
});
