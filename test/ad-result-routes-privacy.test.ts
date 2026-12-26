// M16-12b part 1, what an answer, a log line, an audit entry, an error text or a stored Idempotency record may hold (outline m16-12b1,
// section 2 of "the most important", PADR-003, the privacy rules of AGENTS.md). Never the token, its reference, an event id, a request
// id, a click id, a platform lead id, a name, a phone or an e-mail. The lead's id and the value sent appear only for a viewer who may
// see that lead: `inquiries.view` in its Location with the person not under a hold (or `retention_hold.view` in the person's
// Location), and `revenue.view` for the value. The log has no filter by lead or person.
// Every planted string is found first (so the scan can fail), and the same viewer who sees nothing is shown next to one who does.
// Written from the outline, not from the code. Synthetic data only.
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { addContactPoint, placeContactHold, releaseContactHold } from '../src/modules/contact/index.ts';
import { scanTables } from './support/ad-connection-rig.ts';
import { hex64, insertResult, lead } from './support/ad-result.ts';
import {
  datasetId,
  letters,
  PATHS,
  type Planted,
  plant,
  type Rig,
  type Side,
  startRig,
  VIEW,
  warningCodes,
} from './support/ad-result-routes-rig.ts';
import { ctxOf, email as makeEmail, phone as makePhone } from './support/ad-sharing.ts';

let r: Rig;
let S: Side;
let p: Planted;
/** everything planted that must never be in an answer, a log line or an audit entry (the name and the contact points are private data) */
let private_: Record<string, string>;
let name: string;
let valueResult: string;
let second: { rowId: string; leadId: string };
beforeAll(async () => {
  r = await startRig();
  S = await r.side('Privacy');
  p = await plant(r, S, { result: { eventId: hex64(), requestId: `rq${letters(24)}` } });
  const rig = { t: r.t, clock: r.clock, registry: r.runtime.registry };
  const phone = makePhone();
  const mail = makeEmail('priv');
  await r.t.db.withTenant(S.tn.tenantId, async (tx) => {
    await addContactPoint(ctxOf(rig, tx), p.contactId, { kind: 'phone', value: phone });
    await addContactPoint(ctxOf(rig, tx), p.contactId, { kind: 'email', value: mail });
  });
  const clicks = {
    ctwa: `ctwa${letters(20)}`,
    meta: `ml${letters(20)}`,
    fb: `fb${letters(20)}`,
    g: `gc${letters(20)}`,
  };
  await r.root.query(
    `update inquiry.first_touch_identifier set ctwa_clid = $2, meta_lead_id = $3, fbclid = $4, gclid = $5, clicked_at = $6, wa_clicked_at = $6 where inquiry_id = $1`,
    [p.leadId, clicks.ctwa, clicks.meta, clicks.fb, clicks.g, r.clock.now()],
  );
  name = (await r.root.query('select name from contact.contact where id = $1', [p.contactId])).rows[0].name;
  const row = (
    await r.root.query('select event_id, request_id from adresult.ad_result where id = $1', [p.refusedId])
  ).rows[0];
  // a second result of the same lead that was accepted with a value
  valueResult = await insertResult(
    r.root,
    S.tn.tenantId,
    {
      inquiryId: p.leadId,
      state: 'accepted',
      event: 'won',
      target: 'Purchase',
      valueSent: '150.00',
      currencySent: 'AED',
      attempts: 1,
      requestId: `rq${letters(24)}`,
    },
    r.clock.now(),
  );
  const other = await lead(r.t, r.clock, r.runtime.registry, S.w);
  second = {
    leadId: other.id,
    rowId: await insertResult(
      r.root,
      S.tn.tenantId,
      { inquiryId: other.id, state: 'accepted', attempts: 1 },
      r.clock.now(),
    ),
  };
  private_ = {
    name,
    phone,
    mail,
    ...clicks,
    eventId: row.event_id,
    requestId: row.request_id,
    valueRequestId: (
      await r.root.query('select request_id from adresult.ad_result where id = $1', [valueResult])
    ).rows[0].request_id,
    secondEventId: (
      await r.root.query('select event_id from adresult.ad_result where id = $1', [second.rowId])
    ).rows[0].event_id,
  };
}, 180_000);
afterAll(async () => r?.stop());

const rule = {
  platform: 'meta',
  channel: 'main',
  event: 'lead_received',
  target: 'Lead',
  wait_minutes: 0,
  value_mode: 'none',
};
const hits = (text: string, needles: Record<string, string>) =>
  Object.entries(needles)
    .filter(([, v]) => v && text.toLowerCase().includes(v.toLowerCase()))
    .map(([k]) => k);

describe('nothing private is in an answer, a log line, an audit entry, an error text or an Idempotency record', () => {
  it('through every route: the planted values are in the database (so the scan can fail) and in no answer, log line, audit row, stored answer or table of the token', async () => {
    const tokenOne = `one${letters(32)}`;
    const tokenTwo = `two${letters(32)}`;
    const typed = `${datasetId().slice(0, 6)}-${datasetId().slice(0, 6)}`; // a dashed number is accepted
    const texts: string[] = [];
    const take = async <T extends { text: string; headers: Headers }>(x: Promise<T>): Promise<T> => {
      const a = await x;
      texts.push(a.text, JSON.stringify([...a.headers.entries()]));
      return a;
    };
    // the planted values are really there: the lead holds them, as does the result
    const held = JSON.stringify(
      (
        await r.root.query('select to_jsonb(x)::text as j from adresult.ad_result x where tenant_id = $1', [
          S.tn.tenantId,
        ])
      ).rows,
    );
    expect(held).toContain(private_.eventId);
    expect(
      (await r.root.query('select 1 from contact.contact_point where value = $1', [private_.phone])).rowCount,
    ).toBeGreaterThan(0);

    // reads
    for (const path of [
      PATHS.platforms,
      PATHS.rules,
      PATHS.log,
      `${PATHS.log}?state=refused`,
      `${PATHS.log}?limit=1`,
    ])
      expect((await take(r.call(S.admin, 'GET', path))).status, path).toBe(200);
    // writes: switches, a rule, send again, a first connect, a swap, go live, a disconnect
    const platform = await take(r.call(S.admin, 'GET', PATHS.platforms));
    const setting = (platform.json.data as { platform: string; version: number }[]).find(
      (x) => x.platform === 'meta',
    );
    const patch = await take(
      r.call(S.admin, 'PATCH', `${PATHS.platforms}/meta`, {
        etag: `"${setting?.version ?? 1}"`,
        body: { send_phone_hash: true, locations: [{ location_id: S.w.locationId, enabled: true }] },
      }),
    );
    expect(patch.status, patch.text).toBe(200);
    expect((await take(r.call(S.admin, 'POST', PATHS.rules, { body: rule }))).status).toBe(201);
    const again = await take(r.call(S.admin, 'POST', `${PATHS.log}/${p.refusedId}/send-again`));
    expect(again.status, again.text).toBe(200);
    const first = await take(
      r.call(S.admin, 'PUT', `${PATHS.connections}/meta/test`, {
        body: { account_id: typed.replace(/\D/g, '').slice(0, 12), token: tokenOne },
      }),
    );
    expect(first.status, first.text).toBe(200);
    const swap = await take(
      r.call(S.admin, 'PUT', `${PATHS.connections}/meta/test`, {
        etag: first.headers.get('etag') as string,
        body: { account_id: datasetId(), token: tokenTwo },
      }),
    );
    expect(swap.status, swap.text).toBe(200);
    // errors: a bad number, a missing token, an unknown rule, a stale version, a missing version
    const dashed = `bad-${letters(8)}-id`;
    const bad = await take(
      r.call(S.admin, 'PUT', `${PATHS.connections}/meta/results`, {
        body: { account_id: dashed, token: tokenOne },
      }),
    );
    expect(bad.status, bad.text).toBe(400);
    expect(JSON.stringify(bad.json.errors)).toContain('account_id');
    expect(
      (
        await take(
          r.call(S.admin, 'PUT', `${PATHS.connections}/meta/results`, { body: { account_id: datasetId() } }),
        )
      ).status,
    ).toBe(400);
    expect(
      (
        await take(
          r.call(S.admin, 'PATCH', `${PATHS.rules}/${p.ruleId}`, { etag: '"99"', body: { enabled: false } }),
        )
      ).status,
    ).toBe(412);
    expect(
      (await take(r.call(S.admin, 'PATCH', `${PATHS.rules}/${p.ruleId}`, { body: { enabled: false } })))
        .status,
    ).toBe(428);
    const gone = await take(
      r.call(S.admin, 'DELETE', `${PATHS.connections}/${swap.json.id ?? swap.json.connection?.id}`, {
        etag: swap.headers.get('etag') as string,
      }),
    );
    expect(gone.status, gone.text).toBe(200);
    // the typed text of the bad number is the one thing that may be in no answer: it is never echoed
    const answers = texts.join('\n');
    expect(
      answers.includes(bad.text),
      'the list holds the error answer itself, so an echo in it would be seen',
    ).toBe(true);
    expect(answers.includes(dashed), 'an error echoes the typed id').toBe(false);

    const watched = { ...private_, tokenOne, tokenTwo, token: p.token, ref: p.connectionRef };
    expect(hits(answers, watched), 'answers').toEqual([]);
    expect(hits(r.logs.join('\n'), watched), 'log lines').toEqual([]);
    const audit = (
      await r.root.query('select to_jsonb(x)::text as j from platform.audit_log x where tenant_id = $1', [
        S.tn.tenantId,
      ])
    ).rows
      .map((x: { j: string }) => x.j)
      .join('\n');
    expect(audit).toContain('ad_result.send_again');
    expect(hits(audit, watched), 'audit').toEqual([]);
    const stored = (
      await r.root.query(
        'select to_jsonb(x)::text as j from platform.idempotency_record x where tenant_id = $1',
        [S.tn.tenantId],
      )
    ).rows
      .map((x: { j: string }) => x.j)
      .join('\n');
    expect(stored.length, 'the Idempotency store has the answers').toBeGreaterThan(0);
    expect(
      hits(stored, { tokenOne, tokenTwo, token: p.token, ref: p.connectionRef, ...private_ }),
      'idempotency',
    ).toEqual([]);
    // the tokens were stored where only a store holds them, and in no table at all
    expect([...r.store.given.values()]).toEqual(expect.arrayContaining([tokenOne, tokenTwo]));
    expect(await scanTables(r.root, [tokenOne, tokenTwo, p.token])).toEqual({});
    // a reference is allowed in the one table of connections and nowhere else
    expect(await scanTables(r.root, [p.connectionRef], ['adresult.connection'])).toEqual({});
  });
});

describe('the lead and the value of a log row, for each viewer', () => {
  const who = async (perms: string[], at?: { locationId: string; perms: string[] }) =>
    (await S.as([VIEW, ...perms], at ? { at } : {})).cookie;
  const rowsOf = async (cookie: string) => {
    const x = await r.call(cookie, 'GET', PATHS.log, { query: '?limit=100' });
    expect(x.status, x.text).toBe(200);
    return x.json.data as {
      id: string;
      lead_id: string | null;
      value_sent: string | number | null;
      currency_sent: string | null;
    }[];
  };
  const row = (rows: Awaited<ReturnType<typeof rowsOf>>, id: string) => {
    const found = rows.find((x) => x.id === id);
    expect(found, `row ${id} is in the log`).toBeDefined();
    return found as Awaited<ReturnType<typeof rowsOf>>[number];
  };

  it('with the right to view only: every row, no lead and no value; the same rows and counts as the administrator', async () => {
    const plain = await rowsOf(await who([]));
    const admin = await rowsOf(S.admin);
    expect(plain.map((x) => x.id)).toEqual(admin.map((x) => x.id));
    expect(plain.length).toBeGreaterThanOrEqual(3);
    for (const x of plain) {
      expect(x.lead_id, 'no lead').toBeNull();
      expect(x.value_sent ?? null).toBeNull();
      expect(x.currency_sent ?? null).toBeNull();
    }
    expect(row(admin, p.refusedId).lead_id).toBe(p.leadId);
    expect(Number(row(admin, valueResult).value_sent)).toBe(150);
    expect(row(admin, valueResult).currency_sent).toBe('AED');
    // what it sees holds no private value
    const text = JSON.stringify(plain);
    expect(hits(text, private_)).toEqual([]);
    expect(text).not.toContain(p.leadId);
  });

  it('the lead appears with inquiries.view in its Location, not with the right at another Location; the value with revenue.view in its Location', async () => {
    const leads = await rowsOf(await who(['inquiries.view']));
    expect(row(leads, p.refusedId).lead_id).toBe(p.leadId);
    expect(row(leads, second.rowId).lead_id).toBe(second.leadId);
    expect(row(leads, valueResult).value_sent ?? null).toBeNull();

    const elsewhere = await rowsOf(
      await who([], { locationId: S.w.location2, perms: ['inquiries.view', 'revenue.view'] }),
    );
    for (const x of elsewhere) {
      expect(x.lead_id, 'a right at another Location').toBeNull();
      expect(x.value_sent ?? null).toBeNull();
    }
    const here = await rowsOf(
      await who([], { locationId: S.w.locationId, perms: ['inquiries.view', 'revenue.view'] }),
    );
    expect(row(here, p.refusedId).lead_id).toBe(p.leadId);
    expect(Number(row(here, valueResult).value_sent)).toBe(150);
    expect(row(here, valueResult).currency_sent).toBe('AED');
    const money = await rowsOf(await who(['inquiries.view', 'revenue.view']));
    expect(Number(row(money, valueResult).value_sent)).toBe(150);
  });

  it('a person under a hold: the lead is hidden from inquiries.view alone, shown with retention_hold.view in the person’s Location, hidden again with it at another Location; released, shown to all', async () => {
    const rig = { t: r.t, clock: r.clock, registry: r.runtime.registry };
    const mine = await who(['inquiries.view']);
    const holder = await who(['inquiries.view', 'retention_hold.view']);
    const holderElsewhere = await who(['inquiries.view'], {
      locationId: S.w.location2,
      perms: ['retention_hold.view'],
    });
    await r.t.db.withTenant(S.tn.tenantId, (tx) =>
      placeContactHold(ctxOf(rig, tx), p.contactId, { reason: 'dispute', reviewOn: '2040-01-01' }),
    );
    expect(row(await rowsOf(mine), p.refusedId).lead_id, 'under a hold').toBeNull();
    expect(
      row(await rowsOf(holderElsewhere), p.refusedId).lead_id,
      'the right to see holds at another Location',
    ).toBeNull();
    expect(row(await rowsOf(holder), p.refusedId).lead_id).toBe(p.leadId);
    // the row stays and the other lead of the business is unaffected
    expect(row(await rowsOf(mine), second.rowId).lead_id).toBe(second.leadId);
    expect((await rowsOf(mine)).length).toBe((await rowsOf(S.admin)).length);
    await r.t.db.withTenant(S.tn.tenantId, (tx) =>
      releaseContactHold(ctxOf(rig, tx), p.contactId, 'resolved'),
    );
    expect(row(await rowsOf(mine), p.refusedId).lead_id).toBe(p.leadId);
  });

  it('there is no filter by lead or person: a filter named so changes nothing, or is refused', async () => {
    const all = await rowsOf(S.admin);
    expect(new Set(all.map((x) => x.id)).size).toBeGreaterThan(1);
    for (const q of [
      `lead_id=${p.leadId}`,
      `inquiry_id=${p.leadId}`,
      `contact_id=${p.contactId}`,
      `q=${encodeURIComponent(name)}`,
    ]) {
      const x = await r.call(S.admin, 'GET', PATHS.log, { query: `?${q}&limit=100` });
      if (x.status === 200) expect((x.json.data as unknown[]).length, q).toBe(all.length);
      else expect(x.status, q).toBe(400);
    }
  });

  it('the counts of waiting and checking are the same for a person who may only view, and for the administrator', async () => {
    // two open rows (one waiting, one checking) of leads this person may not see
    await insertResult(
      r.root,
      S.tn.tenantId,
      { inquiryId: second.leadId, state: 'waiting', event: 'visit_booked', target: 'Schedule' },
      r.clock.now(),
    );
    await insertResult(
      r.root,
      S.tn.tenantId,
      { inquiryId: second.leadId, state: 'checking', attempts: 1, event: 'won', target: 'Purchase' },
      r.clock.now(),
    );
    const plain = await r.call(await who([]), 'GET', PATHS.platforms);
    const admin = await r.call(S.admin, 'GET', PATHS.platforms);
    expect(plain.status).toBe(200);
    const counts = (x: { json: { data: { platform: string; waiting: number; checking: number }[] } }) =>
      JSON.stringify(x.json.data.map((d) => [d.platform, d.waiting, d.checking]));
    expect(counts(admin)).toContain('["meta",');
    expect(
      admin.json.data.find((d: { platform: string }) => d.platform === 'meta').waiting,
    ).toBeGreaterThanOrEqual(1);
    expect(counts(plain)).toBe(counts(admin));
    expect(warningCodes(plain.json)).toEqual(warningCodes(admin.json));
  });
});
