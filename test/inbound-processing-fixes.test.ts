// M4-05 review fixes for inbound processing (PADR-014, 028, 035, 048, 052). One test per fix, each written to fail
// against the code as it was before the fix. Real PostgreSQL, TestClock, worker pool 'b'. Synthetic data only
// (reserved phone range 9715000001xx..9715000009xx, example.invalid / example.com addresses).
//
// Not covered here: a real Gallabox call; the raw inbox payload keeps whatever the vendor sent (the "stored nowhere"
// check for an unsafe referral address covers the platform row, the staff thread and its identifiers, not that copy).
import { randomBytes } from 'node:crypto';
import { sql } from 'kysely';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createInboundIdentity } from '../src/app/inbound-identity.ts';
import {
  addContactPoint,
  type ContactCtx,
  canSendMarketing,
  contactErasureKind,
  createContact,
  eraseContact,
  findContactsByPoint,
  getContact,
  listContactPoints,
  recordConsent,
} from '../src/modules/contact/index.ts';
import { getConversation } from '../src/modules/conversation/index.ts';
import { TestClock } from '../src/platform/clock/index.ts';
import { EventBus } from '../src/platform/events/index.ts';
import { feedSequencerKind } from '../src/platform/feed/index.ts';
import { uuidv7 } from '../src/platform/ids.ts';
import {
  connectRoute,
  createWhatsAppConnection,
  isOptedOut,
  isWindowOpen,
  storeInboxEntry,
} from '../src/platform/inbound/index.ts';
import type { InboundIdentityPort } from '../src/platform/inbound/port.ts';
import { enqueueInboxProcessing, inboundProcessKind } from '../src/platform/inbound/process.ts';
import { Grants } from '../src/platform/policy/index.ts';
import { fingerprintKeys } from '../src/platform/retention/index.ts';
import { WorkerPool, WorkRegistry } from '../src/platform/work/index.ts';
import { createTestDb, makeTenant, type TestDb } from './support/db.ts';

const clock = new TestClock('2026-11-21T09:00:00Z');
const HOUR = 3_600_000;
const MIN = 60_000;
const registry = new WorkRegistry();
registry.register(feedSequencerKind(clock, () => registry));
const bus = new EventBus(registry, clock);
const keys = fingerprintKeys(randomBytes(32));
const ALL = new Grants(
  ['locations.view', 'contacts.view', 'retention_hold.view', 'retention.manage', 'health_data.view'].map(
    (permission) => ({ permission, scope: { type: 'tenant' as const } }),
  ),
);

let t: TestDb;
let pool: WorkerPool;
let erasurePool: WorkerPool;

type Tenant = Awaited<ReturnType<typeof makeTenant>> & { routeId: string; connId: string };
type Tx = Parameters<Parameters<TestDb['db']['withTenant']>[1]>[0];

beforeAll(async () => {
  t = await createTestDb();
  const port: InboundIdentityPort = createInboundIdentity({ clock });
  registry.register(inboundProcessKind(clock, { port: () => port, bus: () => bus }));
  registry.register(contactErasureKind(t.db));
  pool = new WorkerPool(t.db, registry, clock, { pool: 'b', workerId: 'w-inbound-fixes', concurrency: 2 });
  erasurePool = new WorkerPool(t.db, registry, clock, {
    pool: 'd',
    workerId: 'w-erase-fixes',
    concurrency: 2,
  });
});
afterAll(async () => t?.dispose());

let seq = 0;
async function newTenant(label: string): Promise<Tenant> {
  const tn = await makeTenant(t.db, label, 'AE');
  const n = `${++seq}-${uuidv7()}`;
  const ids = await t.db.withConnector(tn.tenantId, async (tx) => {
    const routeId = await connectRoute(tx, 'gallabox', `digest-${n}`);
    const connId = await createWhatsAppConnection(tx, {
      routeId,
      phoneNumberId: `pn_${n}`.slice(0, 60),
      displayPhone: '+971500000000',
      wabaId: `waba_${n}`.slice(0, 60),
    });
    return { routeId, connId };
  });
  return { ...tn, ...ids };
}

const ctx = (tx: Tx): ContactCtx => ({
  tx,
  clock,
  registry,
  actor: { actorType: 'system', actorId: null, correlationId: uuidv7() },
  origin: 'user',
});
const run = <R>(tn: Tenant, fn: (c: ContactCtx) => Promise<R>) =>
  t.db.withTenant(tn.tenantId, (tx) => fn(ctx(tx)));

const e164 = (digits: string) => `+${digits}`;
const person = (tn: Tenant, name: string, digits?: string) =>
  run(tn, async (c) => {
    const k = await createContact(c, { name, locationId: tn.locationIds[0] as string });
    if (digits) await addContactPoint(c, k.id, { kind: 'phone', value: e164(digits) });
    return k;
  });
const pointOf = (tn: Tenant, contactId: string) =>
  t.db.withTenant(tn.tenantId, async (tx) => (await listContactPoints(tx, contactId))[0]?.id as string);
const optIn = (tn: Tenant, contactId: string, pointId: string) =>
  run(tn, (c) =>
    recordConsent(c, {
      contactPointId: pointId,
      contactId,
      channel: 'whatsapp',
      purpose: 'marketing',
      kind: 'opt_in',
      source: 'form',
    }),
  );
const marketingAllowed = async (tn: Tenant, contactId: string) =>
  (await run(tn, (c) => canSendMarketing(c.tx, contactId, 'whatsapp'))).allowed;

interface Msg {
  /** what the sender field holds, exactly as the vendor wrote it */
  from: string;
  text?: string;
  name?: string;
  referral?: Record<string, unknown>;
  /** the payload time (ISO with zone); the clock's now when omitted */
  at?: Date;
  /** replaces the text part of `whatsapp` (type and its body), for buttons and interactive replies */
  wa?: Record<string, unknown>;
}
let msgSeq = 0;
const bodyOf = (m: Msg) => ({
  id: `wamid.synthetic-fix-${++msgSeq}-${randomBytes(4).toString('hex')}`,
  accountId: 'acct-synthetic',
  channelId: 'chan-synthetic',
  whatsapp: {
    from: m.from,
    time: (m.at ?? clock.now()).toISOString(),
    ...(m.wa ?? { type: 'text', text: { body: m.text ?? 'hello there' } }),
    ...(m.referral ? { referral: m.referral } : {}),
  },
  ...(m.name ? { contact: { name: m.name } } : {}),
});
const send = (tn: Tenant, m: Msg) =>
  t.db.withTenant(tn.tenantId, async (tx) => {
    const body = bodyOf(m);
    const r = await storeInboxEntry(tx, {
      routeId: tn.routeId,
      system: 'gallabox',
      vendorEventId: body.id,
      eventType: 'message',
      payload: body,
    });
    await enqueueInboxProcessing(tx, registry, clock, r.id, uuidv7());
    return r.id;
  });
const drain = async (p: WorkerPool = pool) => {
  for (let i = 0; i < 30; i++) if ((await p.runOnce()).length === 0) return;
};
const receive = async (tn: Tenant, m: Msg) => {
  const id = await send(tn, m);
  await drain();
  return id;
};

const contactsOn = (tn: Tenant, digits: string) =>
  t.db.withTenant(tn.tenantId, (tx) => findContactsByPoint(tx, { kind: 'phone', value: e164(digits) }));
const waRow = async (tn: Tenant, key: string) =>
  (
    await t.db.withTenant(tn.tenantId, (tx) =>
      tx.db
        .selectFrom('inbound.whatsapp_conversation')
        .selectAll()
        .where('connection_id', '=', tn.connId)
        .where('contact_wa_id', '=', key)
        .execute(),
    )
  )[0];
// biome-ignore lint/suspicious/noExplicitAny: the new columns are not in the generated types yet
const extra = (r: unknown) => r as any as { conversation_id: string | null; sender_kind: string };
const conv = (tn: Tenant, id: string) => t.db.withTenant(tn.tenantId, (tx) => getConversation(tx, id));
const contactName = (tn: Tenant, id: string) =>
  t.db.withTenant(tn.tenantId, async (tx) => (await getContact(tx, id))?.name);
const workStates = (tn: Tenant, inboxId: string) =>
  t.db.withTenant(tn.tenantId, async (tx) => {
    const r = await sql<{ state: string; last_error_code: string | null }>`
      select state, last_error_code from platform.work_item
       where kind = 'inbound.process_inbox' and ref_id = ${inboxId}::uuid order by created_at`.execute(tx.db);
    return r.rows;
  });
const rawQuery = async (text: string, params: unknown[] = []) => {
  const raw = await t.raw('postgres');
  try {
    return (await raw.query(text, params)).rows;
  } finally {
    await raw.end();
  }
};

// ---------------------------------------------------------------------------------------------------------------
describe('(1) the 24-hour window runs from the patient message time', () => {
  it('a message sent at 09:00 and processed at 12:00 has its window end at 09:00 + 24 h, closed 1 min after that', async () => {
    const tn = await newTenant('Fix window time');
    const from = '971500000201';
    const sentAt = new Date(clock.now().getTime());
    await send(tn, { from, at: sentAt });
    clock.advance(3 * HOUR); // the worker gets to it three hours later
    await drain();
    const row = await waRow(tn, from);
    expect(row).toBeDefined();
    expect(row?.last_inbound_at.getTime()).toBe(sentAt.getTime());
    // fails before the fix: the end was processing time + 24 h = sentAt + 27 h
    expect(row?.window_expires_at.getTime()).toBe(sentAt.getTime() + 24 * HOUR);
    const afterEnd = new TestClock(new Date(sentAt.getTime() + 24 * HOUR + MIN).toISOString());
    expect(isWindowOpen(row?.window_expires_at as Date, afterEnd)).toBe(false);
    const beforeEnd = new TestClock(new Date(sentAt.getTime() + 24 * HOUR - MIN).toISOString());
    expect(isWindowOpen(row?.window_expires_at as Date, beforeEnd)).toBe(true);
  });

  it('a message time in the future is not believed: the window runs from now', async () => {
    const tn = await newTenant('Fix window future');
    const from = '971500000202';
    const now = new Date(clock.now().getTime());
    await receive(tn, { from, at: new Date(now.getTime() + 5 * HOUR) });
    const row = await waRow(tn, from);
    expect(row?.window_expires_at.getTime()).toBe(now.getTime() + 24 * HOUR);
    expect(row?.last_inbound_at.getTime()).toBe(now.getTime());
  });

  it('a later message is never moved backwards by an older one processed after it', async () => {
    const tn = await newTenant('Fix window order');
    const from = '971500000203';
    clock.advance(4 * HOUR);
    const now = clock.now().getTime();
    const newer = new Date(now - HOUR);
    const older = new Date(now - 3 * HOUR);
    await receive(tn, { from, at: newer });
    await receive(tn, { from, at: older }); // processed second, sent first
    const row = await waRow(tn, from);
    expect(row?.window_expires_at.getTime()).toBe(newer.getTime() + 24 * HOUR);
    expect(row?.last_inbound_at.getTime()).toBe(newer.getTime());
  });
});

// ---------------------------------------------------------------------------------------------------------------
// The brief said "STOP 09:00 + START 09:05, reversed, still opted out"; by the patient's own clock the START is the
// last word there, so the pair ends OPTED IN in either order. The case that ends opted out is the pair the other way
// round (START 09:00, STOP 09:05). Both pairs are tested in both orders.
describe('(2) consent is dated by the message, not by the processing order', () => {
  const stopFirst = [
    ['in order', false],
    ['reversed', true],
  ] as const;

  it.each(stopFirst)(
    'STOP sent 09:00 then START sent 09:05, processed %s: the patient last said START, so marketing is allowed',
    async (_label, reversed) => {
      const tn = await newTenant('Fix consent start-last');
      const from = '971500000211';
      const k = await person(tn, 'Dated Synthetic', from);
      clock.advance(10 * MIN);
      const t0 = clock.now().getTime() - 10 * MIN;
      const sentAt = { STOP: new Date(t0), START: new Date(t0 + 5 * MIN) };
      const order = reversed ? (['START', 'STOP'] as const) : (['STOP', 'START'] as const);
      for (const word of order) await receive(tn, { from, text: word, at: sentAt[word] });
      // fails before the fix on the reversed run: the record was dated by processing time, so the late STOP won
      expect(await marketingAllowed(tn, k.id)).toBe(true);
      expect(await t.db.withTenant(tn.tenantId, (tx) => isOptedOut(tx, tn.connId, from))).toBe(false);
    },
  );

  it.each(stopFirst)(
    'START sent 09:00 then STOP sent 09:05, processed %s: the patient last said STOP, so marketing is refused',
    async (_label, reversed) => {
      const tn = await newTenant('Fix consent stop-last');
      const from = '971500000212';
      const k = await person(tn, 'Dated Synthetic', from);
      clock.advance(10 * MIN);
      const t0 = clock.now().getTime() - 10 * MIN;
      const sentAt = { START: new Date(t0), STOP: new Date(t0 + 5 * MIN) };
      const order = reversed ? (['STOP', 'START'] as const) : (['START', 'STOP'] as const);
      for (const word of order) await receive(tn, { from, text: word, at: sentAt[word] });
      // fails before the fix on the reversed run: the late START (processed last) would flip the number back in
      expect(await marketingAllowed(tn, k.id)).toBe(false);
      expect(await t.db.withTenant(tn.tenantId, (tx) => isOptedOut(tx, tn.connId, from))).toBe(true);
    },
  );
});

// ---------------------------------------------------------------------------------------------------------------
describe('(3) a number written with separators is read as a phone', () => {
  it.each([
    ['971-50-000-0221', '971500000221'],
    ['+971 (50) 000.0222', '971500000222'],
  ])('%j creates a Contact on the phone, sender_kind phone, keyed by the digits', async (written, digits) => {
    const tn = await newTenant('Fix phone format new');
    await receive(tn, { from: written, name: 'Format Synthetic' });
    const row = await waRow(tn, digits);
    expect(row, 'the platform row is keyed by the digits, not by the text as written').toBeDefined();
    expect(extra(row).sender_kind).toBe('phone');
    const ids = await contactsOn(tn, digits);
    expect(ids).toHaveLength(1);
    expect(await contactName(tn, ids[0] as string)).toBe('Format Synthetic');
    expect(await waRow(tn, written)).toBeUndefined();
  });

  it('attaches to the existing Contact on that number (and tenant B, with its own Contact, is untouched)', async () => {
    const A = await newTenant('Fix phone format attach A');
    const B = await newTenant('Fix phone format attach B');
    const known = await person(A, 'Known Format Synthetic', '971500000223');
    const other = await person(B, 'Other Format Synthetic', '971500000223');
    await receive(A, { from: '+971 (50) 000.0223' });
    expect(await contactsOn(A, '971500000223')).toEqual([known.id]);
    expect(await conv(A, extra(await waRow(A, '971500000223')).conversation_id as string)).toMatchObject({
      contactId: known.id,
    });
    expect(await contactsOn(B, '971500000223')).toEqual([other.id]);
    expect(await waRow(B, '971500000223')).toBeUndefined();
  });

  it('mutation: a provider user id with letters is still NOT read as a phone', async () => {
    const tn = await newTenant('Fix phone format provider id');
    await receive(tn, { from: 'AE.1349120865530999' });
    expect(extra(await waRow(tn, 'AE.1349120865530999')).sender_kind).toBe('provider_user');
  });
});

// ---------------------------------------------------------------------------------------------------------------
describe('(4) opt-out words', () => {
  async function optedOutBy(m: Omit<Msg, 'from'>, digits: string) {
    const tn = await newTenant('Fix keyword');
    const k = await person(tn, 'Keyword Synthetic', digits);
    await optIn(tn, k.id, await pointOf(tn, k.id));
    clock.advance(MIN);
    expect(await marketingAllowed(tn, k.id)).toBe(true);
    await receive(tn, { from: digits, ...m });
    return {
      allowed: await marketingAllowed(tn, k.id),
      flag: await t.db.withTenant(tn.tenantId, (tx) => isOptedOut(tx, tn.connId, digits)),
    };
  }

  it.each([['STOP!'], ['Stop.'], ['  stop  '], ['UNSUBSCRIBE!!']])('the text %j opts out', async (text) => {
    expect(await optedOutBy({ text }, '971500000231')).toEqual({ allowed: false, flag: true });
  });

  it.each([
    ['a quick-reply button', { type: 'button', button: { text: 'STOP' } }],
    [
      'an interactive button reply',
      { type: 'interactive', interactive: { button_reply: { title: 'Stop' } } },
    ],
    ['an interactive list reply', { type: 'interactive', interactive: { list_reply: { title: 'Stop' } } }],
  ])('%s with the word stop opts out', async (_l, wa) => {
    expect(await optedOutBy({ wa }, '971500000232')).toEqual({ allowed: false, flag: true });
  });

  it.each([['cancel'], ['end'], ['stop texting me about the offer']])(
    'mutation: %j is NOT an opt-out (clinics use cancel and end for appointments; a sentence is for staff)',
    async (text) => {
      expect(await optedOutBy({ text }, '971500000233')).toEqual({ allowed: true, flag: false });
    },
  );

  it('mutation: a button that says something else is NOT an opt-out', async () => {
    expect(await optedOutBy({ wa: { type: 'button', button: { text: 'Confirm' } } }, '971500000234')).toEqual(
      {
        allowed: true,
        flag: false,
      },
    );
  });
});

// ---------------------------------------------------------------------------------------------------------------
describe('(5) a staff thread that has gone does not block the sender', () => {
  it('a second message after the thread is deleted makes a new thread, replaces the link and finishes the item', async () => {
    const tn = await newTenant('Fix thread gone');
    const from = '971500000241';
    await receive(tn, { from, name: 'Gone Synthetic' });
    const oldId = extra(await waRow(tn, from)).conversation_id as string;
    expect(oldId).toBeTruthy();
    const [contactId] = await contactsOn(tn, from);
    // the thread is gone for good (the platform row has no foreign key on it)
    for (const table of ['message_stub', 'conversation_identifier'])
      await rawQuery(`delete from conversation.${table} where conversation_id = $1`, [oldId]);
    await rawQuery('delete from conversation.conversation where id = $1', [oldId]);
    expect(await conv(tn, oldId)).toBeUndefined();

    clock.advance(MIN);
    const second = await receive(tn, { from });
    const row = await waRow(tn, from);
    const newId = extra(row).conversation_id as string;
    expect(newId).toBeTruthy();
    expect(newId).not.toBe(oldId);
    expect(await conv(tn, newId)).toMatchObject({ contactId, identityState: 'resolved' });
    expect(await workStates(tn, second)).toEqual([{ state: 'done', last_error_code: null }]);
    expect(await contactsOn(tn, from)).toEqual([contactId]); // no second Contact for the same person
  });

  it('after an erasure of the Contact the next message from that number is processed (item done, a thread linked)', async () => {
    const tn = await newTenant('Fix thread erased');
    const from = '971500000242';
    await receive(tn, { from, name: 'Erased Synthetic' });
    const [contactId] = await contactsOn(tn, from);
    await run(tn, (c) => eraseContact(c, contactId as string, { keys, grants: ALL }));
    await drain(erasurePool);
    clock.advance(MIN);
    const second = await receive(tn, { from });
    expect(await workStates(tn, second)).toEqual([{ state: 'done', last_error_code: null }]);
    const linked = extra(await waRow(tn, from)).conversation_id as string;
    expect(await conv(tn, linked)).toBeDefined();
  });
});

// ---------------------------------------------------------------------------------------------------------------
const BAD = {
  bidi: String.fromCodePoint(0x202e),
  zwsp: String.fromCodePoint(0x200b),
  c1: String.fromCodePoint(0x85),
  lsep: String.fromCodePoint(0x2028),
};
const BAD_RE = new RegExp(`[${Object.values(BAD).join('')}]`);
describe('(6) a profile name is stored cleaned', () => {
  it.each([
    ['bidi override U+202E', `Noor${BAD.bidi}Synthetic`],
    ['zero-width space U+200B', `Noor${BAD.zwsp}Synthetic`],
    ['C1 control U+0085', `Noor${BAD.c1}Synthetic`],
    ['line separator U+2028', `Noor${BAD.lsep}Synthetic`],
  ])('%s is removed from the Contact name', async (_l, name) => {
    const tn = await newTenant('Fix name chars');
    const digits = `97150000025${(seq % 8) + 1}`;
    await receive(tn, { from: digits, name });
    const [id] = await contactsOn(tn, digits);
    const stored = (await contactName(tn, id as string)) as string;
    expect(stored).not.toMatch(BAD_RE);
    expect(stored).toContain('Noor');
    expect(stored).toContain('Synthetic');
  });

  it.each([['=HYPERLINK("x")'], ['+1+1'], ['@x'], ['-2+3'], ['  =cmd']])(
    'a leading formula character in %j is not stored',
    async (name) => {
      const tn = await newTenant('Fix name formula');
      const digits = `97150000026${(seq % 8) + 1}`;
      await receive(tn, { from: digits, name });
      const [id] = await contactsOn(tn, digits);
      const stored = (await contactName(tn, id as string)) as string;
      expect(stored).not.toMatch(/^[=+\-@\s]/);
      expect(stored.length).toBeGreaterThan(0);
    },
  );
});

// ---------------------------------------------------------------------------------------------------------------
describe('(7) the referral is first touch on the staff thread of a new sender', () => {
  const identifiersOf = (tn: Tenant, conversationId: string) =>
    t.db.withTenant(tn.tenantId, async (tx) => {
      const r = await sql<{
        ctwa_clid: string | null;
        wa_source_url: string | null;
        wa_headline: string | null;
      }>`select ctwa_clid, wa_source_url, wa_headline from conversation.conversation_identifier
          where conversation_id = ${conversationId}::uuid`.execute(tx.db);
      return r.rows;
    });
  const dump = (tn: Tenant) =>
    t.db.withTenant(tn.tenantId, async (tx) => {
      const out: string[] = [];
      for (const table of [
        'conversation.conversation',
        'conversation.conversation_identifier',
        'inbound.whatsapp_conversation',
      ])
        out.push(
          ...(await sql<{ r: string }>`select x::text as r from ${sql.raw(table)} x`.execute(tx.db)).rows.map(
            (x) => x.r,
          ),
        );
      return out.join('\n');
    });

  it('code-shaped source type and id become first-touch codes; click id, address and headline go to the identifiers', async () => {
    const tn = await newTenant('Fix referral');
    const from = '971500000271';
    await receive(tn, {
      from,
      name: 'Referral Synthetic',
      referral: {
        source_type: 'ad',
        source_id: 'ad-synthetic-120001',
        ctwa_clid: 'clid-synthetic-abc',
        source_url: 'https://example.com/ads/whitening',
        headline: 'Whitening offer',
      },
    });
    const convId = extra(await waRow(tn, from)).conversation_id as string;
    const c = await conv(tn, convId);
    expect(c?.firstTouch).toMatchObject({ waSourceType: 'ad', adId: 'ad-synthetic-120001' });
    expect(await identifiersOf(tn, convId)).toEqual([
      {
        ctwa_clid: 'clid-synthetic-abc',
        wa_source_url: 'https://example.com/ads/whitening',
        wa_headline: 'Whitening offer',
      },
    ]);
  });

  it('an ad address, click id or headline longer than the thread takes is left out; the message is never lost (M16-06)', async () => {
    const tn = await newTenant('Fix referral too long');
    const from = '971500000275';
    const id = await receive(tn, {
      from,
      referral: {
        source_type: 'ad',
        source_id: 'ad-synthetic-long',
        ctwa_clid: `clid-${'x'.repeat(895)}`,
        source_url: `https://example.com/ads/${'y'.repeat(1900)}`,
        headline: 'Short headline',
      },
    });
    expect(await workStates(tn, id)).toEqual([{ state: 'done', last_error_code: null }]);
    const convId = extra(await waRow(tn, from)).conversation_id as string;
    expect((await conv(tn, convId))?.firstTouch.adId).toBe('ad-synthetic-long');
    expect(await identifiersOf(tn, convId)).toEqual([
      { ctwa_clid: null, wa_source_url: null, wa_headline: 'Short headline' },
    ]);
  });

  it('isolation: tenant B has its own thread without that first touch, and sees nothing of A', async () => {
    const A = await newTenant('Fix referral iso A');
    const B = await newTenant('Fix referral iso B');
    const from = '971500000272';
    await receive(A, {
      from,
      referral: { source_type: 'ad', source_id: 'ad-iso-a', ctwa_clid: 'clid-iso-a' },
    });
    await receive(B, { from }); // same number, no referral
    const aConv = extra(await waRow(A, from)).conversation_id as string;
    const bConv = extra(await waRow(B, from)).conversation_id as string;
    expect(bConv).not.toBe(aConv);
    expect((await conv(B, bConv))?.firstTouch.adId).toBeUndefined();
    expect(await identifiersOf(B, bConv)).toEqual([]);
    expect(await conv(B, aConv)).toBeUndefined();
    expect(await identifiersOf(B, aConv)).toEqual([]);
    expect((await conv(A, aConv))?.firstTouch.adId).toBe('ad-iso-a');
  });

  it('mutation: a source id that is not code-shaped is left out of the first touch, never cut; the message is still processed', async () => {
    const tn = await newTenant('Fix referral not code');
    const from = '971500000273';
    const id = await receive(tn, {
      from,
      referral: { source_type: 'ad', source_id: 'an ad id with spaces and <tags>', ctwa_clid: 'clid-x-1' },
    });
    const convId = extra(await waRow(tn, from)).conversation_id as string;
    const c = await conv(tn, convId);
    expect(c?.firstTouch.adId).toBeUndefined();
    expect(c?.firstTouch.waSourceType).toBe('ad');
    expect((await identifiersOf(tn, convId))[0]?.ctwa_clid).toBe('clid-x-1');
    expect(await workStates(tn, id)).toEqual([{ state: 'done', last_error_code: null }]);
  });

  it('mutation: a javascript: source address is stored nowhere (platform row, thread, identifiers)', async () => {
    const tn = await newTenant('Fix referral js url');
    const from = '971500000274';
    await receive(tn, {
      from,
      referral: {
        source_type: 'ad',
        source_id: 'ad-js-1',
        source_url: 'javascript:alert(1)',
        ctwa_clid: 'clid-js-1',
      },
    });
    const convId = extra(await waRow(tn, from)).conversation_id as string;
    const text = await dump(tn);
    expect(text).not.toContain('javascript');
    expect(text).not.toContain('alert(1)');
    expect(await identifiersOf(tn, convId)).toEqual([
      { ctwa_clid: 'clid-js-1', wa_source_url: null, wa_headline: null },
    ]);
    expect(text).toContain('ad-js-1'); // the dump does see this tenant's data, so "not found" above means something
  });
});
