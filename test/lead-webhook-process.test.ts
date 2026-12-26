// M16-05 part 05b, what happens to a delivery after the route stored it: duplicates, "a lead is never lost silently", the lead
// itself, the purge of bodies, the deletion of test values and the privacy of everything a delivery leaves behind. Real
// PostgreSQL 18, the real worker on the real work queue, the platform clock (TestClock). Written from the approved plan (the
// sections "CHANGES AFTER THE PLAN CHECK" and "DECIDED" win) before the code. Synthetic data only; secrets are made at run time.
//
// Criteria proved here:
//   * "The same delivery twice makes one lead, also when both arrive together": by the chosen id field, by the `webhook-id` of a
//     signed delivery, and by the body within a sliding 24 hours (also across midnight, and not after 24 hours); really
//     concurrent and repeated; different content with no shared id is never merged (control);
//   * the same id with OTHER content is stored but not made a lead, is marked `repeat_with_other_content` and is listed for staff;
//     the vendor id of such an entry is never returned and is never a plain hash of the value (M5), and differs per source;
//   * "A lead that cannot be read or has no phone and no e-mail is listed for staff, never lost silently" (unreadable body,
//     nobody to identify), and the staff list and count show webhook leads (B2); a NUL or half a character is repaired;
//   * the lead takes the source's Location and category; the raw body is deleted when the lead is made; a stuck body is kept until
//     day 30 and gone at day 30, armed by the receiving route itself (B3);
//   * the work kind that deletes the values of the last test: declared, runs while suspended, waits in maintenance, and the answer
//     hides the values after 24 hours even when the deletion is late (B5);
//   * nothing of a delivery (body, phone, e-mail, name, secret, public id, click id, address with a query) is in logs, metrics,
//     audit rows, work items or events, and no click id or address with a query is in the unmapped answers.
// Not covered: "Try again" and "Dismiss" and the "Make a lead" of a repeated id (05c); the repair of a map; the UTM/visit mapping
// (05c, test 10); the erasure of a person clearing test values; restore and move of a source (05a); the 30-day warning at day 23.
import { createHash, randomBytes } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import * as compose from '../src/app/compose.ts';
import { type ContactCtx, createContact, eraseContact } from '../src/modules/contact/index.ts';
import { uuidv7 } from '../src/platform/ids.ts';
import {
  countLeadsNeedingAttention,
  listLeadsNeedingAttention,
} from '../src/platform/inbound/lead-attention.ts';
import { lastLeadSourceTest } from '../src/platform/inbound/lead-sources.ts';
import { Grants } from '../src/platform/policy/index.ts';
import { fingerprintKeys } from '../src/platform/retention/index.ts';
import {
  DAY,
  eventId,
  HOUR,
  type Json,
  type LeadWebhookRig,
  marker,
  phoneAE,
  type Source,
  startLeadWebhookRig,
  toolBody,
} from './support/lead-webhook-rig.ts';

const MIN = 60_000;
let rig: LeadWebhookRig;
let pgq: (text: string, args?: unknown[]) => Promise<{ rows: Json[] }>;
const wrongSecret = () => `whsec_${randomBytes(32).toString('base64')}`;

beforeAll(async () => {
  rig = await startLeadWebhookRig();
  const c = await rig.pg();
  pgq = (text, args) => c.query(text, args);
}, 120_000);
afterAll(async () => rig?.stop());

const sha256Hex = (v: string) => createHash('sha256').update(v).digest('hex');
const sha256Url = (v: string) => createHash('sha256').update(v).digest('base64url');
const entriesOf = async (s: Source) => await rig.inbox(s);
/** the stuck list of a business as staff see it, `ATTENTION_GRACE_MS` after the entry came */
const stuck = (tenant: Source['tenant']) =>
  rig.t.db.withTenant(tenant.tenantId, async (tx) => ({
    page: await listLeadsNeedingAttention(tx, rig.clock.now()),
    count: await countLeadsNeedingAttention(tx, rig.clock.now()),
  }));

describe('the same delivery twice makes one lead (plan test 2)', () => {
  it('by the chosen id field: eight copies at the same moment, four rounds, each makes one entry and one lead', async () => {
    const s = await rig.addSource(rig.A, { idPath: 'event.id' });
    for (let round = 0; round < 4; round += 1) {
      const phone = phoneAE();
      const text = JSON.stringify(toolBody({}, phone));
      const answers = await Promise.all(Array.from({ length: 8 }, () => rig.deliver(s, text)));
      for (const r of answers) expect(r.status, r.body).toBe(202);
      await rig.drain();
      expect(await rig.leadsOf(rig.A, phone), `round ${round}`).toHaveLength(1);
    }
    expect(await entriesOf(s), 'one entry per round').toHaveLength(4);
  });

  it('by the webhook-id of a signed delivery (no id field chosen): the same id, eight copies, four rounds; another id with other content is another lead (control)', async () => {
    const s = await rig.addSource(rig.A);
    for (let round = 0; round < 4; round += 1) {
      const phone = phoneAE();
      const text = JSON.stringify(toolBody({}, phone));
      const id = uuidv7();
      const at = rig.clock.now();
      const answers = await Promise.all(
        Array.from({ length: 8 }, () => rig.deliver(s, text, { auth: 'signed', webhookId: id, at })),
      );
      for (const r of answers) expect(r.status, r.body).toBe(202);
      await rig.drain();
      expect(await rig.leadsOf(rig.A, phone), `round ${round}`).toHaveLength(1);
    }
    expect(await entriesOf(s)).toHaveLength(4);
    const other = phoneAE();
    expect((await rig.deliver(s, toolBody({}, other), { auth: 'signed' })).status).toBe(202);
    await rig.drain();
    expect(await rig.leadsOf(rig.A, other), 'a new message is a new lead').toHaveLength(1);
    expect(await entriesOf(s)).toHaveLength(5);
  });

  it('by the body within 24 hours (no id, no webhook-id): eight copies at once make one lead; other content is another lead', async () => {
    const s = await rig.addSource(rig.A);
    for (let round = 0; round < 4; round += 1) {
      const phone = phoneAE();
      const text = JSON.stringify(toolBody({}, phone));
      const answers = await Promise.all(Array.from({ length: 8 }, () => rig.deliver(s, text)));
      for (const r of answers) expect(r.status, r.body).toBe(202);
      await rig.drain();
      expect(await rig.leadsOf(rig.A, phone), `round ${round}`).toHaveLength(1);
    }
    expect(await entriesOf(s)).toHaveLength(4);
    // control: two different bodies are never merged
    const p1 = phoneAE();
    const p2 = phoneAE();
    await rig.deliver(s, toolBody({}, p1));
    await rig.deliver(s, toolBody({}, p2));
    await rig.drain();
    expect(await rig.leadsOf(rig.A, p1)).toHaveLength(1);
    expect(await rig.leadsOf(rig.A, p2)).toHaveLength(1);
  });

  it('by the body, across midnight: ten seconds apart over midnight is one entry; after 24 hours and a minute the same body is a new entry', async () => {
    const s = await rig.addSource(rig.A);
    const now = rig.clock.now().getTime();
    rig.clock.set(new Date(Math.floor(now / DAY) * DAY + DAY + DAY - 5_000)); // 23:59:55 a day on
    const text = JSON.stringify(toolBody({}, phoneAE()));
    const first = rig.clock.now();
    expect((await rig.deliver(s, text)).status).toBe(202);
    rig.clock.advance(10_000);
    expect(first.getUTCDate()).not.toBe(rig.clock.now().getUTCDate());
    expect((await rig.deliver(s, text)).status).toBe(202);
    expect(await entriesOf(s), 'across midnight').toHaveLength(1);
    rig.clock.set(new Date(first.getTime() + DAY + MIN));
    expect((await rig.deliver(s, text)).status).toBe(202);
    expect(await entriesOf(s), 'a day and a minute later').toHaveLength(2);
  });
});

describe('the same id with other content (plan test 3)', () => {
  it('is stored, answered 202, marked `repeat_with_other_content`, never made a lead by itself, and listed for staff; the first one stays the lead', async () => {
    const s = await rig.addSource(rig.A, { idPath: 'event.id' });
    const id = eventId();
    const first = phoneAE();
    const second = phoneAE();
    expect((await rig.deliver(s, toolBody({ event: { id } }, first))).status).toBe(202);
    const again = await rig.deliver(s, toolBody({ event: { id } }, second));
    expect(again.status, again.body).toBe(202);
    await rig.settle();
    expect(await rig.leadsOf(rig.A, first)).toHaveLength(1);
    expect(await rig.leadsOf(rig.A, second), 'the second is not a lead until staff say so').toHaveLength(0);
    const entries = await entriesOf(s);
    expect(entries).toHaveLength(2);
    const repeat = entries.find((e) => e.event_type === 'repeat_with_other_content');
    expect(repeat, 'the repeat is marked').toBeDefined();
    expect(repeat?.processed).toBe(false);
    const body = (await rig.rawBodies(rig.A)).find((x) => x.inbox_id === repeat?.id);
    expect(body?.raw_body?.toString('utf8'), 'its content is kept').toContain(second);
    const listed = await stuck(rig.A);
    expect(listed.page.items.map((i) => i.inboxId)).toContain(repeat?.id);
    expect(listed.count.total).toBe(listed.page.total);
  });

  it('once the first entry\u2019s body hash is cleared after 24 hours, the same id can no longer be compared: it is kept for staff as `repeat_with_other_content`, no second lead by itself (B4)', async () => {
    const s = await rig.addSource(rig.A, { idPath: 'event.id' });
    const id = eventId();
    const first = phoneAE();
    const later = phoneAE();
    expect((await rig.deliver(s, toolBody({ event: { id } }, first))).status).toBe(202);
    await rig.drain();
    expect(await rig.leadsOf(rig.A, first)).toHaveLength(1);
    const [entry] = await entriesOf(s);
    expect(
      (await pgq('select body_hash from inbound.inbox where id = $1', [entry?.id])).rows[0]?.body_hash,
      'set at first',
    ).not.toBeNull();
    rig.clock.advance(25 * HOUR);
    await rig.drain();
    await rig.drain();
    expect(
      (await pgq('select body_hash from inbound.inbox where id = $1', [entry?.id])).rows[0]?.body_hash,
      'cleared after 24 hours',
    ).toBeNull();
    const again = await rig.deliver(s, toolBody({ event: { id } }, later));
    expect(again.status, again.body).toBe(202);
    await rig.settle(2, MIN);
    const entries = await entriesOf(s);
    expect(entries, 'kept for staff').toHaveLength(2);
    expect(entries.some((e) => e.event_type === 'repeat_with_other_content')).toBe(true);
    expect(await rig.leadsOf(rig.A, later), 'no second lead').toHaveLength(0);
    expect(await rig.leadsOf(rig.A, first)).toHaveLength(1);
  });

  it('the vendor id is never returned and is never a plain hash of the value; two sources that get the same id value store different ids (a salt per source)', async () => {
    const one = await rig.addSource(rig.A, { idPath: 'event.id' });
    const two = await rig.addSource(rig.A, { idPath: 'event.id' });
    const id = eventId();
    await rig.deliver(one, toolBody({ event: { id } }));
    await rig.deliver(two, toolBody({ event: { id } }));
    const [e1] = await entriesOf(one);
    const [e2] = await entriesOf(two);
    expect(e1 && e2).toBeTruthy();
    for (const e of [e1, e2]) {
      const v = e?.vendor_event_id ?? '';
      expect(v).not.toContain(id);
      expect(v).not.toContain(sha256Hex(id));
      expect(v).not.toContain(sha256Url(id));
      expect(v, 'never the plain digest of the value').not.toBe(sha256Hex(id));
    }
    expect(e1?.vendor_event_id).not.toBe(e2?.vendor_event_id);
    // a stuck entry's listing never carries it either
    const phoneless = await rig.addSource(rig.A, { idPath: 'event.id' });
    const lost = eventId();
    await rig.deliver(phoneless, { event: { id: lost }, note: 'nobody to call' });
    await rig.settle();
    const [entry] = await entriesOf(phoneless);
    const listed = (await stuck(rig.A)).page.items.find((i) => i.inboxId === entry?.id);
    expect(listed, 'listed').toBeDefined();
    const text = JSON.stringify(listed);
    expect(text).not.toContain(lost);
    expect(text).not.toContain(sha256Hex(lost));
    expect(text).not.toContain(entry?.vendor_event_id ?? 'unreachable');
  });
});

describe('a lead is never lost silently, and the staff list shows webhook leads (B2)', () => {
  it('a body that cannot be read is stored (202), tried, dead as `payload_unreadable`, listed with its body kept; no lead', async () => {
    const s = await rig.addSource(rig.A);
    const r = await rig.deliver(s, '{"contact": {"phone": ', { contentType: 'application/json' });
    expect(r.status, r.body).toBe(202);
    await rig.settle();
    const [entry] = await entriesOf(s);
    expect(entry?.processed).toBe(false);
    const item = (await stuck(rig.A)).page.items.find((i) => i.inboxId === entry?.id);
    expect(item, 'listed').toBeDefined();
    expect(item?.system).toBe('lead_webhook');
    expect(item?.reason).toBe('payload_unreadable');
    expect(
      (await rig.rawBodies(rig.A)).some((x) => x.inbox_id === entry?.id),
      'the body is kept',
    ).toBe(true);
  });

  it('a body with no phone and no e-mail is stored, dead as `lead_not_identified`, listed and counted, with its body kept; business B\u2019s own stuck lead is in B\u2019s list only', async () => {
    const sa = await rig.addSource(rig.A);
    const sb = await rig.addSource(rig.B);
    expect((await rig.deliver(sa, { event: { id: eventId() }, note: 'nobody to call' })).status).toBe(202);
    expect((await rig.deliver(sb, { event: { id: eventId() }, note: 'nobody to call either' })).status).toBe(
      202,
    );
    await rig.settle();
    const [ea] = await entriesOf(sa);
    const [eb] = await entriesOf(sb);
    const la = await stuck(rig.A);
    const lb = await stuck(rig.B);
    const ia = la.page.items.find((i) => i.inboxId === ea?.id);
    expect(ia?.reason).toBe('lead_not_identified');
    expect(ia?.status).toBe('needs_action');
    expect(la.page.items.map((i) => i.inboxId)).not.toContain(eb?.id);
    expect(lb.page.items.map((i) => i.inboxId)).toContain(eb?.id);
    expect(lb.page.items.map((i) => i.inboxId)).not.toContain(ea?.id);
    expect(la.count.total).toBe(la.page.total);
    expect(la.count.total).toBeGreaterThan(0);
  });

  it('a NUL character and half of a character in a value do not lose the lead: it is made, with the value repaired', async () => {
    const s = await rig.addSource(rig.A);
    const phone = phoneAE();
    const text = `{"event":{"id":"${eventId()}"},"contact":{"phone":"${phone}","name":"Synthetic\\u0000 Name \\ud800 Here"}}`;
    const r = await rig.deliver(s, text);
    expect(r.status, r.body).toBe(202);
    await rig.settle(2, MIN);
    expect(await rig.leadsOf(rig.A, phone)).toHaveLength(1);
  });

  it('the lead takes the source\u2019s Location and category, is the source\u2019s business\u2019s, and its raw body is gone once it is made', async () => {
    const s = await rig.addSource(rig.A, { category: 'referral' });
    const phone = phoneAE();
    expect((await rig.deliver(s, toolBody({}, phone))).status).toBe(202);
    const [entry] = await entriesOf(s);
    expect(
      (await rig.rawBodies(rig.A)).some((x) => x.inbox_id === entry?.id),
      'held until it is processed',
    ).toBe(true);
    await rig.drain();
    expect(await rig.firstTouchCategory(rig.A, phone)).toBe('referral');
    expect(await rig.leadsOf(rig.B, phone), 'no other business has it').toHaveLength(0);
    const [done] = await entriesOf(s);
    expect(done).toMatchObject({ processed: true, lead_outcome: 'created' });
    expect(
      (await rig.rawBodies(rig.A)).some((x) => x.inbox_id === entry?.id),
      'gone when processed',
    ).toBe(false);
    expect(await rig.locationOf(rig.A, phone), 'the source\u2019s default Location').toBe(s.locationId);
  });
});

describe('what a delivery leaves behind is free of personal data and secrets (plan test 8)', () => {
  it('logs, metrics, audit rows, work items and events hold no body, phone, e-mail, name, secret, public id or click id, and no click id or address with a query is in the unmapped answers', async () => {
    const s = await rig.addSource(rig.A);
    const phone = phoneAE();
    const email = `${marker('mail')}@example.invalid`;
    const name = marker('Namey');
    const clickA = marker('ClickIdA');
    const clickB = marker('ClickIdB');
    const note = marker('NoteWord');
    const bad = wrongSecret();
    const paused = await rig.addSource(rig.A, { status: 'paused' });
    const testing = await rig.addSource(rig.A, { status: 'testing' });
    const body = {
      event: { id: eventId() },
      contact: { phone, email, name },
      landing: { page: `https://shop.example.com/p?gclid=${clickA}&utm_source=news` },
      gclid: clickB,
      note,
    };
    expect((await rig.deliver(s, body)).status).toBe(202);
    expect((await rig.deliver(s, body, { auth: 'signed' })).status).toBe(202);
    expect((await rig.deliver(s, body, { secret: bad })).status).toBe(401);
    expect(
      (await rig.deliver(s, body, { publicId: marker('Unknown').padEnd(32, 'q').slice(0, 32) })).status,
    ).toBe(401);
    expect((await rig.deliver(paused, body)).status).toBe(403);
    expect((await rig.deliver(testing, body)).status).toBe(202);
    expect((await rig.deliver(s, '{"broken": ', { contentType: 'application/json' })).status).toBe(202);
    await rig.settle();
    expect(
      await rig.leadsOf(rig.A, phone),
      'the lead was made, so the scan below looks at a real run',
    ).toHaveLength(1);

    const needles = [
      phone,
      email,
      name,
      clickA,
      clickB,
      note,
      s.secret,
      bad,
      s.publicId,
      paused.publicId,
      testing.publicId,
      paused.secret,
    ];
    const logs = rig.logLines.join('\n').toLowerCase();
    for (const n of needles)
      expect(logs.includes(n.toLowerCase()), `log line holds "${n.slice(0, 8)}..."`).toBe(false);
    const metrics = JSON.stringify(rig.metrics.snapshot()).toLowerCase();
    for (const n of needles)
      expect(metrics.includes(n.toLowerCase()), `metric holds "${n.slice(0, 8)}..."`).toBe(false);
    expect(
      await rig.scan(['platform.audit_log', 'platform.work_item', 'platform.business_event'], needles),
      'rows of audit, work items and events',
    ).toEqual({});

    const unmapped = (
      await pgq(
        'select field_key, raw_values::text as raw from inbound.unmapped_answer where lead_source_id = $1',
        [s.id],
      )
    ).rows;
    expect(
      unmapped.some((u) => u.field_key === 'note'),
      'control: an unmapped answer is recorded at all',
    ).toBe(true);
    for (const u of unmapped) {
      const row = JSON.stringify(u).toLowerCase();
      expect(row, 'a click id').not.toContain(clickA.toLowerCase());
      expect(row, 'a click id').not.toContain(clickB.toLowerCase());
      expect(row, 'an address with a query').not.toContain('shop.example.com/p?');
      expect(u.field_key, 'a click id name is a visit, never an unmapped answer').not.toBe('gclid');
    }
  });
});

describe('the purge of bodies (B3)', () => {
  it('a body that could not become a lead is kept until day 30 and gone after it; the receiving route armed the purge itself', async () => {
    const s = await rig.addSource(rig.B);
    expect((await rig.deliver(s, { event: { id: eventId() }, note: 'nobody to call' })).status).toBe(202);
    await rig.settle();
    const [entry] = await entriesOf(s);
    const held = async () => (await rig.rawBodies(rig.B)).some((x) => x.inbox_id === entry?.id);
    expect(entry?.processed).toBe(false);
    expect(await held()).toBe(true);
    rig.clock.advance(29 * DAY);
    await rig.drain();
    expect(await held(), 'day 29').toBe(true);
    rig.clock.advance(2 * DAY);
    await rig.drain();
    await rig.drain();
    expect(await held(), 'day 31').toBe(false);
    // the entry itself stays on record for staff; only its content went
    expect((await entriesOf(s)).map((e) => e.id)).toContain(entry?.id);
  });
});

describe('the values of the last test (B5)', () => {
  const kind = () =>
    rig.runtime.registry.all().filter((k) => /lead_source/.test(k.name) && /test|value/.test(k.name));

  it('the work kind that deletes them is declared: it runs while the business is suspended and waits in maintenance', () => {
    const found = kind();
    expect(
      found.map((k) => k.name),
      'a work kind for the test values of a lead source',
    ).toHaveLength(1);
    expect(found[0]?.pause.suspended).toBe('run');
    expect(found[0]?.pause.maintenance).toBe('hold');
  });

  async function tested(tenant: Source['tenant']) {
    const s = await rig.addSource(tenant, { status: 'testing' });
    const secretValue = marker('TestValue');
    const r = await rig.deliver(s, toolBody({ note: secretValue }));
    expect(r.status).toBe(202);
    const row = await rig.sourceRow(s);
    expect(JSON.stringify(row.test_values), 'kept for the mapping screen').toContain(secretValue);
    return { s, secretValue };
  }
  const values = async (s: Source) => (await rig.sourceRow(s)).test_values;

  it('after 24 hours the values are gone and the field names stay, also while the business is suspended', async () => {
    const { s, secretValue } = await tested(rig.A);
    const pg = await rig.pg();
    await pg.query(
      "update platform.tenant set state = 'suspended', suspended_at = $1, state_changed_at = $1 where id = $2",
      [rig.clock.now(), rig.A.tenantId],
    );
    try {
      rig.clock.advance(23 * HOUR);
      await rig.drain();
      expect(JSON.stringify(await values(s)), 'not yet at 23 hours').toContain(secretValue);
      rig.clock.advance(2 * HOUR);
      await rig.drain();
      expect(await values(s)).toBeNull();
      expect(JSON.stringify((await rig.sourceRow(s)).test_fields)).toContain('contact.phone');
    } finally {
      await pg.query(
        "update platform.tenant set state = 'active', suspended_at = null, state_changed_at = $1 where id = $2",
        [rig.clock.now(), rig.A.tenantId],
      );
    }
  });

  it('in maintenance the deletion waits, and the answer hides the values after 24 hours even though they are still stored; they go when maintenance ends', async () => {
    const { s, secretValue } = await tested(rig.B);
    const pg = await rig.pg();
    await pg.query(
      "update platform.tenant set mode = 'maintenance', maintenance_since = now() where id = $1",
      [rig.B.tenantId],
    );
    try {
      rig.clock.advance(25 * HOUR);
      await rig.drain();
      expect(JSON.stringify(await values(s)), 'held, still stored').toContain(secretValue);
      const shown = await rig.t.db.withTenant(rig.B.tenantId, (tx) =>
        lastLeadSourceTest(tx, s.id, rig.clock.now()),
      );
      expect(shown?.values, 'the answer hides them after 24 hours').toBeNull();
    } finally {
      await pg.query("update platform.tenant set mode = 'normal', maintenance_since = null where id = $1", [
        rig.B.tenantId,
      ]);
    }
    await rig.drain();
    await rig.drain();
    expect(await values(s)).toBeNull();
  });

  it('isolation: the deletion of one business\u2019s test values leaves another business\u2019s values (younger than 24 hours) as they are', async () => {
    const mine = await tested(rig.A);
    rig.clock.advance(20 * HOUR);
    const theirs = await tested(rig.B);
    rig.clock.advance(5 * HOUR); // mine: 25 hours, theirs: 5 hours
    await rig.drain();
    expect(await values(mine.s), 'older than 24 hours: gone').toBeNull();
    expect(JSON.stringify(await values(theirs.s)), 'the other business\u2019s younger values stay').toContain(
      theirs.secretValue,
    );
  });
  it('erasing a person clears the test values of every lead source of that business in the same transaction, and another business\u2019s values stay', async () => {
    const one = await tested(rig.A);
    const two = await tested(rig.A);
    const other = await tested(rig.B);
    const keys = fingerprintKeys(randomBytes(32));
    const grants = new Grants(
      ['locations.view', 'contacts.view', 'retention_hold.view', 'retention.manage'].map((permission) => ({
        permission,
        scope: { type: 'tenant' as const },
      })),
    );
    // the platform's own erasure hooks (compose.ts), among them the one for the test values (found by name, so a rename is not a red test)
    const hooks = Object.entries(compose)
      .filter(([name, v]) => typeof v === 'function' && /erasure.*hook$/i.test(name))
      .map(([, v]) => v as never);
    expect(
      Object.keys(compose).some((n) => /lead.?source/i.test(n) && /erasure/i.test(n)),
      'an erasure hook for the test values of lead sources is exported from compose.ts',
    ).toBe(true);
    await rig.t.db.withTenant(rig.A.tenantId, async (tx) => {
      const c: ContactCtx = {
        tx,
        clock: rig.clock,
        registry: rig.runtime.registry,
        actor: { actorType: 'membership', actorId: uuidv7(), correlationId: uuidv7() },
        origin: 'user',
      } as ContactCtx;
      const person = await createContact(c, {
        name: 'Synthetic Erased Person',
        locationId: rig.A.locationIds[0] as string,
      });
      await eraseContact(c, person.id, { keys, grants, hooks });
    });
    expect(await values(one.s), 'first source of the erased person\u2019s business').toBeNull();
    expect(await values(two.s), 'second source').toBeNull();
    expect(
      JSON.stringify((await rig.sourceRow(one.s)).test_fields),
      'the field names are not personal data',
    ).toContain('contact.phone');
    expect(JSON.stringify(await values(other.s)), 'another business keeps its values').toContain(
      other.secretValue,
    );
  });
});
