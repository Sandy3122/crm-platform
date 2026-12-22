// M4-05 inbound processing (PADR-014, 028, 031, 048, 052): a stored Gallabox message becomes a Conversation and an
// identity decision, with the referral, opt-out, window and event effects, all in one transaction with the completion.
// Written from the task's criteria and design decisions, before the code. Synthetic data only (reserved phone range
// 9715000000xx, example.invalid addresses). Time comes from the TestClock.
//
// Not covered here (see the report): the holding reply for a suspended tenant (moved to M4-07), the first touch on the
// staff Conversation itself (only the platform row is asserted), a real Gallabox call.
import { randomBytes } from 'node:crypto';
import { sql } from 'kysely';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { createInboundIdentity } from '../src/app/inbound-identity.ts';
import {
  addContactPoint,
  type ContactCtx,
  canSendMarketing,
  contactErasureKind,
  createContact,
  effectiveConsent,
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
import { createLogger } from '../src/platform/log/index.ts';
import { Grants } from '../src/platform/policy/index.ts';
import { fingerprintKeys, isErasedValue } from '../src/platform/retention/index.ts';
import { WorkerPool, WorkRegistry } from '../src/platform/work/index.ts';
import { createTestDb, makeTenant, type TestDb } from './support/db.ts';

const clock = new TestClock('2026-11-21T09:00:00Z');
const HOUR = 3_600_000;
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
let realPort: InboundIdentityPort;
/** what the processor sees through the wiring; a test sets it to undefined or to a wrapper and restores it */
let activePort: InboundIdentityPort | undefined;
let pool: WorkerPool;
let erasurePool: WorkerPool;

type Tenant = Awaited<ReturnType<typeof makeTenant>> & { routeId: string; connId: string };
type Tx = Parameters<Parameters<TestDb['db']['withTenant']>[1]>[0];

beforeAll(async () => {
  t = await createTestDb();
  realPort = createInboundIdentity({ clock });
  activePort = realPort;
  registry.register(inboundProcessKind(clock, { port: () => activePort, bus: () => bus }));
  registry.register(contactErasureKind(t.db));
  pool = new WorkerPool(t.db, registry, clock, { pool: 'b', workerId: 'w-inbound', concurrency: 2 });
  erasurePool = new WorkerPool(t.db, registry, clock, { pool: 'd', workerId: 'w-erase', concurrency: 2 });
});
afterAll(async () => t?.dispose());

let seq = 0;
async function newTenant(label: string, country: 'AE' | 'IN' = 'AE'): Promise<Tenant> {
  const tn = await makeTenant(t.db, label, country);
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

const ctx = (tx: Tx, origin: 'user' | 'integration' = 'user'): ContactCtx => ({
  tx,
  clock,
  registry,
  actor: { actorType: 'system', actorId: null, correlationId: uuidv7() },
  origin,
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
const withPoint = (tn: Tenant, contactId: string, digits: string) =>
  run(tn, (c) => addContactPoint(c, contactId, { kind: 'phone', value: e164(digits) }));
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

interface Msg {
  from: string;
  text?: string;
  name?: string;
  referral?: Record<string, unknown>;
  id?: string;
}
let msgSeq = 0;
/** the Gallabox Message.Received body as the parser reads it (M4-02) */
const bodyOf = (m: Msg) => ({
  id: m.id ?? `wamid.synthetic-${++msgSeq}-${randomBytes(4).toString('hex')}`,
  accountId: 'acct-synthetic',
  channelId: 'chan-synthetic',
  whatsapp: {
    from: m.from,
    type: 'text',
    text: { body: m.text ?? 'hello there' },
    time: clock.now().toISOString(),
    ...(m.referral ? { referral: m.referral } : {}),
  },
  ...(m.name ? { contact: { name: m.name } } : {}),
});
/** store the entry and enqueue its processing in one transaction, as the webhook does */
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
  let n = 0;
  for (let i = 0; i < 30; i++) {
    const got = await p.runOnce();
    if (got.length === 0) return n;
    n += got.filter((x) => (x as { kind?: string }).kind === 'inbound.process_inbox').length;
  }
  return n;
};
const receive = async (tn: Tenant, m: Msg) => {
  const id = await send(tn, m);
  await drain();
  return id;
};

const contactsOn = (tn: Tenant, digits: string) =>
  t.db.withTenant(tn.tenantId, (tx) => findContactsByPoint(tx, { kind: 'phone', value: e164(digits) }));
const contactCount = (tn: Tenant) =>
  t.db.withTenant(tn.tenantId, async (tx) =>
    Number(
      (await sql<{ n: string }>`select count(*)::text n from contact.contact`.execute(tx.db)).rows[0]?.n,
    ),
  );
const convCount = (tn: Tenant) =>
  t.db.withTenant(tn.tenantId, async (tx) =>
    Number(
      (await sql<{ n: string }>`select count(*)::text n from conversation.conversation`.execute(tx.db))
        .rows[0]?.n,
    ),
  );
const waRows = (tn: Tenant) =>
  t.db.withTenant(tn.tenantId, (tx) =>
    tx.db
      .selectFrom('inbound.whatsapp_conversation')
      .selectAll()
      .where('connection_id', '=', tn.connId)
      .orderBy('created_at')
      .orderBy('id')
      .execute(),
  );
const waRow = async (tn: Tenant, wa: string) => (await waRows(tn)).find((r) => r.contact_wa_id === wa);
// biome-ignore lint/suspicious/noExplicitAny: the new columns (000039) are not in the generated types yet
const extra = (r: unknown) => r as any as { conversation_id: string | null; sender_kind: string };
const conv = (tn: Tenant, id: string) => t.db.withTenant(tn.tenantId, (tx) => getConversation(tx, id));
const inboxState = (tn: Tenant, id: string) =>
  t.db.withTenant(tn.tenantId, (tx) =>
    tx.db
      .selectFrom('inbound.inbox')
      .select(['processed', 'processed_at', 'payload'])
      .where('id', '=', id)
      .executeTakeFirstOrThrow(),
  );
const consentRows = (tn: Tenant, pointId: string) =>
  t.db.withTenant(tn.tenantId, (tx) =>
    tx.db
      .selectFrom('contact.consent')
      .select(['kind', 'contact_id', 'source'])
      .where('contact_point_id', '=', pointId)
      .orderBy('recorded_at')
      .orderBy('id')
      .execute(),
  );
const events = (tn: Tenant) =>
  t.db.withTenant(tn.tenantId, (tx) =>
    tx.db
      .selectFrom('platform.business_event')
      .selectAll()
      .where('type', '=', 'message.received')
      .orderBy('created_at')
      .execute(),
  );
const workState = (tn: Tenant, inboxId: string) =>
  t.db.withTenant(tn.tenantId, async (tx) => {
    const r = await sql<{ state: string; last_error_code: string | null }>`
      select state, last_error_code from platform.work_item
       where kind = 'inbound.process_inbox' and ref_id = ${inboxId}::uuid order by created_at desc`.execute(
      tx.db,
    );
    return r.rows;
  });
const setTenant = async (id: string, state: string, mode: string) => {
  const raw = await t.raw('postgres');
  await raw.query(
    'update platform.tenant set state = $1, mode = $2, state_changed_at = now() where id = $3',
    [state, mode, id],
  );
  await raw.end();
};

const TABLES = [
  'platform.business_event',
  'platform.work_item',
  'platform.audit_log',
  'platform.change_entry',
] as const;
const snapshot = (tn: Tenant) =>
  t.db.withTenant(tn.tenantId, async (tx) => {
    const out: Record<string, string[]> = {};
    for (const table of TABLES)
      out[table] = (
        await sql<{ r: string }>`select x::text as r from ${sql.raw(table)} x`.execute(tx.db)
      ).rows.map((x) => x.r);
    return out;
  });
/** rows of the four tables that appeared (or changed) after `before` */
const newRows = async (tn: Tenant, before: Record<string, string[]>) => {
  const after = await snapshot(tn);
  return TABLES.flatMap((tbl) => {
    const seen = new Set(before[tbl]);
    return (after[tbl] ?? []).filter((r) => !seen.has(r));
  });
};
const mentions = (rows: string[], needle: string) =>
  rows.some((r) => r.toLowerCase().includes(needle.toLowerCase()));

/** A port that fails once: before its Nth call or after it returned (the effect then written in the transaction). */
function failOnce(
  real: InboundIdentityPort,
  when: 'before' | 'after',
  nth: number,
  message = 'port failed',
): InboundIdentityPort {
  let calls = 0;
  let thrown = false;
  return new Proxy(real, {
    get(target, prop) {
      const v = Reflect.get(target, prop, target);
      if (typeof v !== 'function') return v;
      return async (...args: unknown[]) => {
        calls++;
        const mine = calls === nth && !thrown;
        if (mine && when === 'before') {
          thrown = true;
          throw new Error(message);
        }
        const out = await v.apply(target, args);
        if (mine && when === 'after') {
          thrown = true;
          throw new Error(message);
        }
        return out;
      };
    },
  });
}

describe('(a) a message from a new number', () => {
  it('creates one Contact (origin integration), one phone point, one Conversation and one platform row with a 24 h window', async () => {
    const tn = await newTenant('Inbound new number');
    const from = '971500000011';
    const sentAt = clock.now();
    await receive(tn, { from, name: 'Noor Synthetic' });

    const ids = await contactsOn(tn, from);
    expect(ids).toHaveLength(1);
    const contactId = ids[0] as string;
    expect((await t.db.withTenant(tn.tenantId, (tx) => getContact(tx, contactId)))?.name).toBe(
      'Noor Synthetic',
    );
    const points = await t.db.withTenant(tn.tenantId, (tx) => listContactPoints(tx, contactId));
    expect(points.map((p) => [p.kind, p.value])).toEqual([['phone', e164(from)]]);
    const feed = await t.db.withTenant(tn.tenantId, (tx) =>
      tx.db
        .selectFrom('platform.change_entry')
        .select(['op', 'origin'])
        .where('entity_type', '=', 'contact')
        .where('entity_id', '=', contactId)
        .execute(),
    );
    // creating the Contact and adding its phone point write `created` then `updated`, as the contact route does
    expect(feed).toEqual([
      { op: 'created', origin: 'integration' },
      { op: 'updated', origin: 'integration' },
    ]);

    expect(await convCount(tn)).toBe(1);
    const row = await waRow(tn, from);
    expect(row).toBeDefined();
    const convId = extra(row).conversation_id as string;
    expect(convId).toBeTruthy();
    expect(extra(row).sender_kind).toBe('phone');
    expect(await conv(tn, convId)).toMatchObject({
      channel: 'whatsapp',
      identityState: 'resolved',
      contactId,
    });
    expect(row?.window_expires_at.getTime()).toBe(sentAt.getTime() + 24 * HOUR);
    expect(row?.last_inbound_at.getTime()).toBe(sentAt.getTime());
  });

  it('a profile name is optional: without one the Contact is named "WhatsApp contact"', async () => {
    const tn = await newTenant('Inbound no name');
    await receive(tn, { from: '971500000012' });
    const [id] = await contactsOn(tn, '971500000012');
    expect((await t.db.withTenant(tn.tenantId, (tx) => getContact(tx, id as string)))?.name).toBe(
      'WhatsApp contact',
    );
  });

  it('a second message from the same number adds nothing new and moves the window forward', async () => {
    const tn = await newTenant('Inbound second message');
    const from = '971500000013';
    await receive(tn, { from, name: 'Second Synthetic' });
    const first = await waRow(tn, from);
    const [contactId] = await contactsOn(tn, from);
    clock.advance(2 * HOUR);
    await receive(tn, { from, name: 'Second Synthetic' });
    expect(await contactsOn(tn, from)).toEqual([contactId]);
    expect(await convCount(tn)).toBe(1);
    expect(await waRows(tn)).toHaveLength(1);
    const second = await waRow(tn, from);
    expect(second?.id).toBe(first?.id);
    expect(extra(second).conversation_id).toBe(extra(first).conversation_id);
    expect(second?.window_expires_at.getTime()).toBe(
      (first?.window_expires_at.getTime() as number) + 2 * HOUR,
    );
    expect(await events(tn)).toHaveLength(2); // one event per new entry, not per Contact
  });
});

describe('(b) identity: attach, hold, never guess', () => {
  it('exactly one existing Contact on the number attaches: no new Contact', async () => {
    const tn = await newTenant('Inbound attach');
    const from = '971500000021';
    const known = await person(tn, 'Known Synthetic', from);
    await receive(tn, { from, name: 'Different Profile Name' });
    expect(await contactsOn(tn, from)).toEqual([known.id]);
    expect(await contactCount(tn)).toBe(1);
    const convId = extra(await waRow(tn, from)).conversation_id as string;
    expect(await conv(tn, convId)).toMatchObject({ contactId: known.id, identityState: 'resolved' });
    // the existing Contact is not renamed by the provider's profile name
    expect((await t.db.withTenant(tn.tenantId, (tx) => getContact(tx, known.id)))?.name).toBe(
      'Known Synthetic',
    );
  });

  it('a number shared by a mother and a child is held: no Contact, flagged for staff, no candidate id anywhere', async () => {
    const tn = await newTenant('Inbound shared hold');
    const from = '971500000022';
    const mother = await person(tn, 'Mother Synthetic', from);
    const child = await person(tn, 'Child Synthetic');
    await withPoint(tn, child.id, from);
    expect((await contactsOn(tn, from)).sort()).toEqual([mother.id, child.id].sort());
    await drain(); // the feed sequencer numbers the set-up's own entries first, so they are not counted as new
    const before = await snapshot(tn);

    const inboxId = await receive(tn, { from, name: 'Mother Synthetic', text: 'shared-line-marker-5521' });

    const convId = extra(await waRow(tn, from)).conversation_id as string;
    expect(convId).toBeTruthy();
    const c = await conv(tn, convId);
    expect(c).toMatchObject({ contactId: null, identityState: 'held_for_staff', flaggedForStaff: true });
    expect(await contactCount(tn)).toBe(2); // nobody created, nobody attached
    const rows = await newRows(tn, before);
    for (const cand of [mother.id, child.id]) {
      expect(mentions(rows, cand), `candidate ${cand} in work item, event, audit or feed`).toBe(false);
      expect(JSON.stringify((await inboxState(tn, inboxId)).payload)).not.toContain(cand);
    }
    const ev = await events(tn);
    expect(ev).toHaveLength(1);
    for (const cand of [mother.id, child.id]) expect(JSON.stringify(ev)).not.toContain(cand);
    // the hold is the answer, not a failure: the item finished
    expect((await inboxState(tn, inboxId)).processed).toBe(true);
  });

  it('a sender with no phone is held, keyed by the provider id with sender_kind provider_user, and nothing is guessed', async () => {
    const tn = await newTenant('Inbound no phone');
    const providerId = 'AE.1349120865530274';
    await person(tn, 'Bystander Synthetic', '971500000023');
    const contactsBefore = await contactCount(tn);
    await receive(tn, { from: providerId, name: 'Bystander Synthetic' });
    const row = await waRow(tn, providerId);
    expect(row).toBeDefined();
    expect(extra(row).sender_kind).toBe('provider_user');
    expect(await conv(tn, extra(row).conversation_id as string)).toMatchObject({
      contactId: null,
      identityState: 'held_for_staff',
      flaggedForStaff: true,
    });
    expect(await contactCount(tn)).toBe(contactsBefore); // no Contact created, none attached by name
    const phonePoints = await t.db.withTenant(tn.tenantId, async (tx) =>
      Number(
        (await sql<{ n: string }>`select count(*)::text n from contact.contact_point`.execute(tx.db)).rows[0]
          ?.n,
      ),
    );
    expect(phonePoints).toBe(1); // only the bystander's own number from the setup
  });

  it("isolation: tenant B's Contact on the same number is never attached for tenant A, and B still sees its own", async () => {
    const A = await newTenant('Inbound iso A');
    const B = await newTenant('Inbound iso B', 'IN');
    const from = '971500000024';
    const inB = await person(B, 'Beta Only Synthetic', from);
    // A has nobody on the number; B has one
    await receive(A, { from, name: 'Alpha New Synthetic' });
    const aIds = await contactsOn(A, from);
    expect(aIds).toHaveLength(1);
    expect(aIds).not.toContain(inB.id);
    expect(await t.db.withTenant(A.tenantId, (tx) => getContact(tx, inB.id))).toBeUndefined();
    expect(await convCount(B)).toBe(0);
    // and the other way round: B's message attaches to B's own Contact, A's Contact is untouched
    await receive(B, { from });
    const bConv = await conv(B, extra(await waRow(B, from)).conversation_id as string);
    expect(bConv).toMatchObject({ contactId: inB.id, identityState: 'resolved' });
    expect(await convCount(A)).toBe(1);
    expect(await contactsOn(B, from)).toEqual([inB.id]);
  });
});

describe('(c) the click-to-WhatsApp referral is first touch, once', () => {
  it('is stored from the first message that carries one and never overwritten by a later one', async () => {
    const tn = await newTenant('Inbound referral');
    const from = '971500000031';
    await receive(tn, { from, referral: { source_id: 'ad-synthetic', headline: 'x' } });
    const first = await waRow(tn, from);
    expect(JSON.stringify(first?.first_touch_referral)).toContain('ad-synthetic');
    clock.advance(HOUR);
    await receive(tn, { from, referral: { source_id: 'ad-other-synthetic', headline: 'y' } });
    const later = await waRow(tn, from);
    expect(JSON.stringify(later?.first_touch_referral)).toContain('ad-synthetic');
    expect(JSON.stringify(later?.first_touch_referral)).not.toContain('ad-other-synthetic');
  });

  it('a payload without a referral leaves first touch empty', async () => {
    const tn = await newTenant('Inbound no referral');
    await receive(tn, { from: '971500000032' });
    expect((await waRow(tn, '971500000032'))?.first_touch_referral).toBeNull();
  });
});

describe('(d) opt-out and opt-in keywords', () => {
  it.each([['STOP'], [' stop '], ['Unsubscribe']])(
    'the message %j opts out at once: marketing is refused, the record is appended',
    async (word) => {
      const tn = await newTenant('Inbound optout');
      const from = '971500000041';
      const k = await person(tn, 'Optout Synthetic', from);
      const point = await pointOf(tn, k.id);
      await optIn(tn, k.id, point);
      clock.advance(60_000);
      expect((await run(tn, (c) => canSendMarketing(c.tx, k.id, 'whatsapp'))).allowed).toBe(true);

      await receive(tn, { from, text: word });

      const d = await run(tn, (c) => canSendMarketing(c.tx, k.id, 'whatsapp'));
      expect(d).toMatchObject({ allowed: false, reason: 'opted_out' });
      expect(
        await t.db.withTenant(tn.tenantId, (tx) => effectiveConsent(tx, point, 'whatsapp', 'marketing')),
      ).toBe('opt_out');
      expect((await consentRows(tn, point)).map((r) => r.kind)).toEqual(['opt_in', 'opt_out']);
      expect(await t.db.withTenant(tn.tenantId, (tx) => isOptedOut(tx, tn.connId, from))).toBe(true);
    },
  );

  it('START opts back in as a NEW record: the opt-out record still exists', async () => {
    const tn = await newTenant('Inbound optin');
    const from = '971500000042';
    const k = await person(tn, 'Optin Synthetic', from);
    const point = await pointOf(tn, k.id);
    await optIn(tn, k.id, point);
    clock.advance(60_000);
    await receive(tn, { from, text: 'STOP' });
    clock.advance(60_000); // a tie in time would let the opt-out win: the opt-in must be later
    await receive(tn, { from, text: 'START' });
    expect((await consentRows(tn, point)).map((r) => r.kind)).toEqual(['opt_in', 'opt_out', 'opt_in']);
    expect(
      await t.db.withTenant(tn.tenantId, (tx) => effectiveConsent(tx, point, 'whatsapp', 'marketing')),
    ).toBe('opt_in');
    expect((await run(tn, (c) => canSendMarketing(c.tx, k.id, 'whatsapp'))).allowed).toBe(true);
  });

  it.each([['please stop calling about the stopover'], ['Stopping by tomorrow'], ['I did not unsubscribe']])(
    'mutation: the sentence %j is not a keyword (nothing recorded, marketing stays allowed)',
    async (text) => {
      const tn = await newTenant('Inbound not keyword');
      const from = '971500000043';
      const k = await person(tn, 'Sentence Synthetic', from);
      const point = await pointOf(tn, k.id);
      await optIn(tn, k.id, point);
      await receive(tn, { from, text });
      expect((await consentRows(tn, point)).map((r) => r.kind)).toEqual(['opt_in']);
      expect((await run(tn, (c) => canSendMarketing(c.tx, k.id, 'whatsapp'))).allowed).toBe(true);
      expect(await t.db.withTenant(tn.tenantId, (tx) => isOptedOut(tx, tn.connId, from))).toBe(false);
    },
  );

  it('a STOP on a shared number stops every Contact on it (and the message is still held)', async () => {
    const tn = await newTenant('Inbound shared stop');
    const from = '971500000044';
    const mother = await person(tn, 'Stop Mother', from);
    const child = await person(tn, 'Stop Child');
    await withPoint(tn, child.id, from);
    const point = await pointOf(tn, mother.id);
    await optIn(tn, mother.id, point);
    await optIn(tn, child.id, point);
    clock.advance(60_000);
    expect((await run(tn, (c) => canSendMarketing(c.tx, child.id, 'whatsapp'))).allowed).toBe(true);
    await receive(tn, { from, text: 'STOP' });
    for (const id of [mother.id, child.id])
      expect((await run(tn, (c) => canSendMarketing(c.tx, id, 'whatsapp'))).allowed).toBe(false);
    expect(await conv(tn, extra(await waRow(tn, from)).conversation_id as string)).toMatchObject({
      contactId: null,
      identityState: 'held_for_staff',
    });
  });

  it("isolation: a STOP in tenant A leaves tenant B's consent on the same number untouched", async () => {
    const A = await newTenant('Inbound stop iso A');
    const B = await newTenant('Inbound stop iso B');
    const from = '971500000045';
    const a = await person(A, 'Stop Alpha', from);
    const b = await person(B, 'Stop Beta', from);
    await optIn(A, a.id, await pointOf(A, a.id));
    await optIn(B, b.id, await pointOf(B, b.id));
    clock.advance(60_000);
    await receive(A, { from, text: 'STOP' });
    expect((await run(A, (c) => canSendMarketing(c.tx, a.id, 'whatsapp'))).allowed).toBe(false);
    expect((await run(B, (c) => canSendMarketing(c.tx, b.id, 'whatsapp'))).allowed).toBe(true);
  });

  it('the opt-out survives an erasure of the Contact', async () => {
    const tn = await newTenant('Inbound erasure');
    const from = '971500000046';
    const k = await person(tn, 'Erase Synthetic', from);
    const point = await pointOf(tn, k.id);
    await optIn(tn, k.id, point);
    clock.advance(60_000);
    await receive(tn, { from, text: 'STOP' });
    await run(tn, (c) => eraseContact(c, k.id, { keys, grants: ALL }));
    await drain(erasurePool);
    expect(await t.db.withTenant(tn.tenantId, (tx) => isErasedValue(tx, keys, 'phone', e164(from)))).toBe(
      true,
    );
    expect((await consentRows(tn, point)).some((r) => r.kind === 'opt_out')).toBe(true);
  });
});

describe('(e) the 24-hour window', () => {
  it('is open within 24 h of the last inbound message and closed after, and a new message reopens it', async () => {
    const tn = await newTenant('Inbound window');
    const from = '971500000051';
    await receive(tn, { from });
    const open = async () => isWindowOpen((await waRow(tn, from))?.window_expires_at as Date, clock);
    expect(await open()).toBe(true);
    clock.advance(23 * HOUR + 59 * 60_000);
    expect(await open()).toBe(true);
    clock.advance(2 * 60_000);
    expect(await open()).toBe(false);
    await receive(tn, { from });
    expect(await open()).toBe(true);
  });
});

describe('(f) message.received', () => {
  it('is emitted once per new entry with ids only, origin integration; no personal data in any record or log', async () => {
    const tn = await newTenant('Inbound event');
    const from = '971500000061';
    const name = 'Zainab Eventsynthetic';
    const text = 'private-text-marker-8841';
    const before = await snapshot(tn);
    const inboxId = await receive(tn, { from, name, text });
    const ev = await events(tn);
    expect(ev).toHaveLength(1);
    expect(ev[0]).toMatchObject({ type: 'message.received', origin: 'integration' });
    const convId = extra(await waRow(tn, from)).conversation_id as string;
    expect([convId, inboxId]).toContain(ev[0]?.entity_id);

    const rows = await newRows(tn, before);
    expect(rows.length).toBeGreaterThan(0);
    for (const needle of [from, name, 'Eventsynthetic', text, 'private-text']) {
      expect(mentions(rows, needle), `"${needle}" found in event, work item, audit or feed rows`).toBe(false);
    }
    // the same entry arriving again (a vendor retry) is a duplicate: no second event
    const vid = bodyId(await inboxState(tn, inboxId)); // read before the transaction: one transaction at a time
    await t.db.withTenant(tn.tenantId, async (tx) => {
      const dup = await storeInboxEntry(tx, {
        routeId: tn.routeId,
        system: 'gallabox',
        vendorEventId: vid,
        eventType: 'message',
        payload: {},
      });
      expect(dup.duplicate).toBe(true);
    });
    expect(await events(tn)).toHaveLength(1);
  });
});
const bodyId = (s: { payload: unknown }) => (s.payload as { id: string }).id;

describe('(h) idempotence and atomicity', () => {
  it('processing the same entry twice changes nothing the second time', async () => {
    const tn = await newTenant('Inbound idempotent');
    const from = '971500000071';
    const inboxId = await receive(tn, { from, name: 'Twice Synthetic' });
    const snap = async () => ({
      contacts: await contactCount(tn),
      convs: await convCount(tn),
      wa: JSON.stringify(await waRows(tn)),
      events: (await events(tn)).length,
      consent: await t.db.withTenant(tn.tenantId, async (tx) =>
        Number(
          (await sql<{ n: string }>`select count(*)::text n from contact.consent`.execute(tx.db)).rows[0]?.n,
        ),
      ),
    });
    const first = await snap();
    clock.advance(HOUR);
    await t.db.withTenant(tn.tenantId, (tx) =>
      enqueueInboxProcessing(tx, registry, clock, inboxId, uuidv7()),
    );
    expect(await drain()).toBe(1); // the second item really ran
    expect(await snap()).toEqual(first); // including the window row (updated_at, window end)
  });

  it.each([1, 2, 3, 4])(
    'a port failure after call %i leaves no half state, and the retry completes it',
    async (nth) => {
      const tn = await newTenant('Inbound atomic');
      const from = `97150000008${nth}`;
      activePort = failOnce(realPort, 'after', nth);
      try {
        const inboxId = await send(tn, { from, name: 'Atomic Synthetic' });
        await drain();
        // whatever happened, the three records exist together or not at all
        const c = (await contactsOn(tn, from)).length;
        expect([c, await convCount(tn), (await waRows(tn)).length, (await events(tn)).length]).toEqual([
          c,
          c,
          c,
          c,
        ]);
        if (c === 0) {
          expect((await inboxState(tn, inboxId)).processed).toBe(false);
          expect((await workState(tn, inboxId)).map((w) => w.state)).toEqual(['ready']); // retrying, not dead
          clock.advance(5 * 60_000);
          await drain();
        }
        expect(await contactsOn(tn, from)).toHaveLength(1);
        expect(await convCount(tn)).toBe(1);
        expect(await waRows(tn)).toHaveLength(1);
        expect(await events(tn)).toHaveLength(1);
        expect((await inboxState(tn, inboxId)).processed).toBe(true);
      } finally {
        activePort = realPort;
      }
    },
  );

  it('a Gallabox entry with no identity port ends dead with no_identity_port, and nothing is created', async () => {
    const tn = await newTenant('Inbound no port');
    activePort = undefined;
    try {
      const inboxId = await send(tn, { from: '971500000075' });
      await drain();
      expect(await workState(tn, inboxId)).toEqual([{ state: 'dead', last_error_code: 'no_identity_port' }]);
      expect(await contactCount(tn)).toBe(0);
      expect((await inboxState(tn, inboxId)).processed).toBe(false);
    } finally {
      activePort = realPort;
    }
  });

  it('other systems keep their behaviour: a Meta lead entry is marked processed, port or no port', async () => {
    const tn = await newTenant('Inbound meta unchanged');
    const routeId = await t.db.withConnector(tn.tenantId, (tx) =>
      connectRoute(tx, 'meta_leadgen', `page-${uuidv7()}`),
    );
    activePort = undefined;
    try {
      const id = await t.db.withTenant(tn.tenantId, async (tx) => {
        const r = await storeInboxEntry(tx, {
          routeId,
          system: 'meta_leadgen',
          vendorEventId: `lead-${uuidv7()}`,
          eventType: 'leadgen',
          payload: { leadgen_id: 'synthetic' },
        });
        await enqueueInboxProcessing(tx, registry, clock, r.id, uuidv7());
        return r.id;
      });
      await drain();
      expect((await inboxState(tn, id)).processed).toBe(true);
      expect(await contactCount(tn)).toBe(0);
    } finally {
      activePort = realPort;
    }
  });
});

describe('(i) a paused tenant', () => {
  // M11-07 (PADR-098 point 1): maintenance holds the item; a SUSPENDED tenant's item runs (STOP, booking replies and the
  // holding reply must work), without starting an automation (no message.received event).
  it('a maintenance tenant: nothing is processed while paused, it runs once when the pause ends', async () => {
    const tn = await newTenant('Inbound maintenance');
    const from = '971500000091';
    await setTenant(tn.tenantId, 'active', 'maintenance');
    try {
      const inboxId = await send(tn, { from, name: 'Paused Synthetic' });
      expect(await drain()).toBe(0);
      expect((await inboxState(tn, inboxId)).processed).toBe(false);
      expect(await contactCount(tn)).toBe(0);
      expect(await convCount(tn)).toBe(0);
      await setTenant(tn.tenantId, 'active', 'normal');
      expect(await drain()).toBe(1);
      expect((await inboxState(tn, inboxId)).processed).toBe(true);
      expect(await contactsOn(tn, from)).toHaveLength(1);
      expect(await drain()).toBe(0);
    } finally {
      await setTenant(tn.tenantId, 'active', 'normal');
    }
  });

  it('a suspended tenant: the item is processed at once (STOP applied), once, and no message.received event is made', async () => {
    const tn = await newTenant('Inbound suspended');
    const from = '971500000092';
    await setTenant(tn.tenantId, 'suspended', 'normal');
    try {
      const inboxId = await send(tn, { from, name: 'Suspended Synthetic', text: 'STOP' });
      expect(await drain()).toBe(1); // a held item would give 0
      expect((await inboxState(tn, inboxId)).processed).toBe(true);
      expect(await contactsOn(tn, from)).toHaveLength(1);
      expect(await convCount(tn)).toBe(1);
      expect(await t.db.withTenant(tn.tenantId, (x) => isOptedOut(x, tn.connId, from))).toBe(true);
      expect(await events(tn)).toHaveLength(0); // nothing that starts an automation
      expect(await drain()).toBe(0);
      // control: the same message once active is a normal one with its event
      await setTenant(tn.tenantId, 'active', 'normal');
      await receive(tn, { from: '971500000093', name: 'Active Synthetic' });
      expect(await events(tn)).toHaveLength(1);
    } finally {
      await setTenant(tn.tenantId, 'active', 'normal');
    }
  });
});

describe('(j) the exit criterion', () => {
  it('from storeInboxEntry to processed within one minute of platform-clock time', async () => {
    const tn = await newTenant('Inbound exit');
    const from = '971500000101';
    const storedAt = clock.now();
    const inboxId = await send(tn, { from, name: 'Exit Synthetic' });
    clock.advance(30_000); // the worker's polling delay
    await drain();
    const s = await inboxState(tn, inboxId);
    expect(s.processed).toBe(true);
    expect((s.processed_at as Date).getTime() - storedAt.getTime()).toBeLessThanOrEqual(60_000);
    expect(await contactsOn(tn, from)).toHaveLength(1);
    expect(await events(tn)).toHaveLength(1);
  });
});

describe('(k) nothing personal in logs or errors', () => {
  const personal = [
    '971500000111',
    '+971500000111',
    'Logline Synthetic',
    'text-marker-in-log-9917',
    'AE.9917synthetic',
  ];
  const captured: string[] = [];
  const spies: Array<ReturnType<typeof vi.spyOn>> = [];
  const capture = () => {
    for (const stream of [process.stdout, process.stderr]) {
      spies.push(
        vi.spyOn(stream, 'write').mockImplementation(((chunk: unknown) => {
          captured.push(String(chunk));
          return true;
        }) as never),
      );
    }
    for (const m of ['log', 'info', 'warn', 'error', 'debug'] as const)
      spies.push(
        vi
          .spyOn(console, m)
          .mockImplementation((...a: unknown[]) => void captured.push(a.map(String).join(' '))),
      );
  };
  const release = () => {
    for (const s of spies.splice(0)) s.mockRestore();
  };

  it('the capture itself works (a canary line is seen)', () => {
    capture();
    createLogger().with({ tenantId: uuidv7(), correlationId: uuidv7() }).info('test.canary');
    release();
    expect(captured.join('')).toContain('test.canary');
    captured.length = 0;
  });

  it('a happy path and a failing path write no text, number, name or provider id to any log line, work item or error code', async () => {
    const tn = await newTenant('Inbound logs');
    const before = await snapshot(tn);
    capture();
    let failedItem: string;
    try {
      await receive(tn, { from: '971500000111', name: 'Logline Synthetic', text: 'text-marker-in-log-9917' });
      await receive(tn, {
        from: 'AE.9917synthetic',
        name: 'Logline Synthetic',
        text: 'text-marker-in-log-9917',
      });
      activePort = failOnce(
        realPort,
        'before',
        1,
        'failed for +971500000111 Logline Synthetic text-marker-in-log-9917 AE.9917synthetic',
      );
      clock.advance(HOUR);
      failedItem = await send(tn, { from: '971500000111', text: 'text-marker-in-log-9917' });
      await drain();
      expect((await workState(tn, failedItem)).map((w) => w.state)).toEqual(['ready']); // the failure path really ran
    } finally {
      activePort = realPort;
      release();
    }
    const lines = captured.splice(0);
    for (const needle of personal) {
      expect(
        lines.some((l) => l.includes(needle)),
        `"${needle}" in a log line`,
      ).toBe(false);
    }
    const rows = await newRows(tn, before);
    for (const needle of personal.slice(0, 4))
      expect(mentions(rows, needle), `"${needle}" in a record`).toBe(false);
    const errs = await t.db.withTenant(
      tn.tenantId,
      async (tx) =>
        (
          await sql<{
            e: string | null;
          }>`select last_error_code e from platform.work_item where last_error_code is not null`.execute(
            tx.db,
          )
        ).rows,
    );
    for (const r of errs) for (const needle of personal) expect(r.e ?? '').not.toContain(needle);
  });
});
