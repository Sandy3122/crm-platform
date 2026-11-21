// M4-08 message history (decision A): the inbox processor writes every inbound message on its staff thread, through a
// new method on the identity port. Written from the task's decisions, before the code. The contract this file states:
//
//   src/platform/inbound/port.ts        InboundIdentityPort gains
//     recordMessage(req: InboundCall & { conversationId: string; body: string | null;
//                                        providerMessageId: string; sentAt: Date }): Promise<void>
//       - runs INSIDE the processing transaction; one conversation.message_stub row, direction 'inbound'
//       - body only for a text message; null for every other message type
//       - idempotent on (tenant, provider message id): a second call with the same id adds nothing and does not throw
//       - a conversation of another tenant (or an unknown id) is refused (throws) and writes nothing
//   src/app/inbound-identity.ts         implements it with the conversation module (`recordMessageStub`)
//   src/platform/inbound/process.ts     calls it for every processed Gallabox message, with the provider's message id
//                                       and the patient's message time (`sentAt`), after the thread is resolved
//
// Synthetic data only (reserved phone range 9715000xxxxx, example.invalid). Time comes from the TestClock.
// Decisions this file asserts beyond the task text (flagged in the report):
//  * an inbound message on a resolved (closed) thread is still recorded and its entry is not dead-lettered;
//  * a text longer than the column allows (10 000 characters) never poisons the entry: it is processed, and the stored
//    body is either absent or within the limit.
import { randomBytes } from 'node:crypto';
import { sql } from 'kysely';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createInboundIdentity } from '../src/app/inbound-identity.ts';
import { addContactPoint, type ContactCtx, createContact } from '../src/modules/contact/index.ts';
import { getConversation, listMessages, updateConversation } from '../src/modules/conversation/index.ts';
import { TestClock } from '../src/platform/clock/index.ts';
import { EventBus } from '../src/platform/events/index.ts';
import { feedSequencerKind } from '../src/platform/feed/index.ts';
import { uuidv7 } from '../src/platform/ids.ts';
import { connectRoute, createWhatsAppConnection, storeInboxEntry } from '../src/platform/inbound/index.ts';
import type { InboundIdentityPort } from '../src/platform/inbound/port.ts';
import { enqueueInboxProcessing, inboundProcessKind } from '../src/platform/inbound/process.ts';
import { WorkerPool, WorkRegistry } from '../src/platform/work/index.ts';
import { createTestDb, makeTenant, type TestDb } from './support/db.ts';

const clock = new TestClock('2026-11-21T09:00:00Z');
const MIN = 60_000;
const registry = new WorkRegistry();
registry.register(feedSequencerKind(clock, () => registry));
const bus = new EventBus(registry, clock);

type Tx = Parameters<Parameters<TestDb['db']['withTenant']>[1]>[0];
type Tenant = Awaited<ReturnType<typeof makeTenant>> & { routeId: string; connId: string };

let t: TestDb;
let port: InboundIdentityPort;
let pool: WorkerPool;

beforeAll(async () => {
  t = await createTestDb();
  port = createInboundIdentity({ clock });
  registry.register(inboundProcessKind(clock, { port: () => port, bus: () => bus }));
  pool = new WorkerPool(t.db, registry, clock, { pool: 'b', workerId: 'w-history', concurrency: 2 });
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
const person = (tn: Tenant, name: string, digits: string) =>
  t.db.withTenant(tn.tenantId, async (tx) => {
    const c = ctx(tx);
    const k = await createContact(c, { name, locationId: tn.locationIds[0] as string });
    await addContactPoint(c, k.id, { kind: 'phone', value: `+${digits}` });
    return k;
  });

let phoneSeq = 500000;
const nextDigits = () => `971500${phoneSeq++}`;

interface Msg {
  from: string;
  /** a text message when `type` is absent */
  text?: string;
  type?: 'image' | 'text';
  id?: string;
  /** the patient's own message time */
  at?: Date;
}
let msgSeq = 0;
const bodyOf = (m: Msg) => ({
  id: m.id ?? `wamid.history-${++msgSeq}-${randomBytes(4).toString('hex')}`,
  accountId: 'acct-synthetic',
  channelId: 'chan-synthetic',
  whatsapp: {
    from: m.from,
    type: m.type ?? 'text',
    ...(m.type === 'image'
      ? { image: { id: 'media-synthetic', mime_type: 'image/jpeg' } }
      : { text: { body: m.text ?? 'hello there' } }),
    time: (m.at ?? clock.now()).toISOString(),
  },
});
const store = (tn: Tenant, m: Msg) =>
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
    return { inboxId: r.id, providerMessageId: body.id };
  });
const drain = async () => {
  for (let i = 0; i < 30; i++) if ((await pool.runOnce()).length === 0) return;
};
const receive = async (tn: Tenant, m: Msg) => {
  const r = await store(tn, m);
  await drain();
  return r;
};
const threadOf = (tn: Tenant, digits: string) =>
  t.db.withTenant(tn.tenantId, async (tx) => {
    const r = await sql<{ conversation_id: string | null }>`
      select conversation_id from inbound.whatsapp_conversation where contact_wa_id = ${digits}`.execute(
      tx.db,
    );
    return r.rows[0]?.conversation_id as string;
  });
const messages = (tn: Tenant, conversationId: string) =>
  t.db.withTenant(tn.tenantId, (tx) => listMessages(tx, conversationId, { limit: 100 }));
const processed = (tn: Tenant, inboxId: string) =>
  t.db.withTenant(
    tn.tenantId,
    async (tx) =>
      (
        await tx.db
          .selectFrom('inbound.inbox')
          .select('processed')
          .where('id', '=', inboxId)
          .executeTakeFirstOrThrow()
      ).processed,
  );
const recordDirect = (
  tn: Tenant,
  over: Partial<Parameters<InboundIdentityPort['recordMessage']>[0]> & { conversationId: string },
) =>
  t.db.withTenant(tn.tenantId, (tx) =>
    port.recordMessage({
      tx,
      registry,
      correlationId: uuidv7(),
      body: 'direct text',
      providerMessageId: `wamid.direct-${uuidv7()}`,
      sentAt: clock.now(),
      ...over,
    }),
  );

describe('M4-08 message history: the processor records every inbound message on its thread', () => {
  it('an inbound text message appears on its thread with its body, the provider id and the patient time', async () => {
    const tn = await newTenant('History text');
    const from = nextDigits();
    const at = new Date(clock.now().getTime() - 7 * MIN);
    const sent = await receive(tn, { from, text: 'Need a cleaning on Monday', at });
    expect(await processed(tn, sent.inboxId)).toBe(true);
    const rows = await messages(tn, await threadOf(tn, from));
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({
      direction: 'inbound',
      body: 'Need a cleaning on Monday',
      providerMessageId: sent.providerMessageId,
    });
    // the patient's time, not the processing time
    expect(rows[0]?.sentAt.toISOString()).toBe(at.toISOString());
  });

  it('several messages of one sender land on the same thread, in the order of the patient times', async () => {
    const tn = await newTenant('History order');
    const from = nextDigits();
    const now = clock.now().getTime();
    await receive(tn, { from, text: 'second', at: new Date(now - 5 * MIN) });
    await receive(tn, { from, text: 'third', at: new Date(now - 2 * MIN) });
    const thread = await threadOf(tn, from);
    const rows = await messages(tn, thread);
    expect(rows.map((r) => r.body)).toEqual(['second', 'third']);
    const count = await t.db.withTenant(tn.tenantId, async (tx) =>
      Number(
        (await sql<{ n: string }>`select count(*)::text n from conversation.conversation`.execute(tx.db))
          .rows[0]?.n,
      ),
    );
    expect(count).toBe(1);
  });

  it('a message that is not text is recorded with no body', async () => {
    const tn = await newTenant('History image');
    const from = nextDigits();
    await receive(tn, { from, type: 'image' });
    const rows = await messages(tn, await threadOf(tn, from));
    expect(rows).toHaveLength(1);
    expect(rows[0]?.direction).toBe('inbound');
    expect(rows[0]?.body).toBeNull();
  });

  it('a message on a thread held for staff is recorded on that held thread', async () => {
    const tn = await newTenant('History held');
    const from = nextDigits();
    await person(tn, 'Held Person One', from);
    await person(tn, 'Held Person Two', from);
    await receive(tn, { from, text: 'which of us are you?' });
    const thread = await threadOf(tn, from);
    const c = await t.db.withTenant(tn.tenantId, (tx) => getConversation(tx, thread));
    expect(c?.identityState).toBe('held_for_staff');
    expect(c?.contactId).toBeNull();
    const rows = await messages(tn, thread);
    expect(rows.map((r) => r.body)).toEqual(['which of us are you?']);
  });

  it('a retried entry adds no second message and still completes', async () => {
    const tn = await newTenant('History retry');
    const from = nextDigits();
    const sent = await receive(tn, { from, text: 'only once' });
    const thread = await threadOf(tn, from);
    expect(await messages(tn, thread)).toHaveLength(1);
    // the entry is processed again as after a crash before the completion was committed
    const pg = await t.raw('postgres');
    await pg.query('update inbound.inbox set processed = false, processed_at = null where id = $1', [
      sent.inboxId,
    ]);
    await t.db.withTenant(tn.tenantId, (tx) =>
      enqueueInboxProcessing(tx, registry, clock, sent.inboxId, uuidv7()),
    );
    await drain();
    expect(await processed(tn, sent.inboxId), 'the retry finished, it did not dead-letter').toBe(true);
    expect(await messages(tn, thread)).toHaveLength(1);
  });

  it('an inbound message on a resolved thread is still recorded and its entry is not dead-lettered', async () => {
    const tn = await newTenant('History closed');
    const from = nextDigits();
    await receive(tn, { from, text: 'first' });
    const thread = await threadOf(tn, from);
    await t.db.withTenant(tn.tenantId, async (tx) => {
      const cur = await getConversation(tx, thread);
      await updateConversation({ ...ctx(tx) }, thread, {
        status: 'closed',
        expectedVersion: cur?.version as number,
      });
    });
    const later = await receive(tn, { from, text: 'second, after it was resolved' });
    expect(await processed(tn, later.inboxId)).toBe(true);
    expect((await messages(tn, thread)).map((r) => r.body)).toEqual([
      'first',
      'second, after it was resolved',
    ]);
  });

  it('a very long text does not poison the entry: it is processed and the stored body is absent or within the limit', async () => {
    const tn = await newTenant('History long');
    const from = nextDigits();
    const sent = await receive(tn, { from, text: 'x'.repeat(12_000) });
    expect(await processed(tn, sent.inboxId)).toBe(true);
    const rows = await messages(tn, await threadOf(tn, from));
    expect(rows).toHaveLength(1);
    const stored = rows[0]?.body ?? null;
    expect(stored === null || stored.length <= 10_000).toBe(true);
  });
});

describe('M4-08 identity port recordMessage', () => {
  it('records one message; a second call with the same provider id adds nothing and does not throw', async () => {
    const tn = await newTenant('Port record');
    const from = nextDigits();
    await receive(tn, { from, text: 'seed' });
    const thread = await threadOf(tn, from);
    const id = `wamid.port-${uuidv7()}`;
    await recordDirect(tn, { conversationId: thread, providerMessageId: id, body: 'direct one' });
    await recordDirect(tn, { conversationId: thread, providerMessageId: id, body: 'direct one' });
    const rows = (await messages(tn, thread)).filter((r) => r.providerMessageId === id);
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({ direction: 'inbound', body: 'direct one' });
  });

  it('null body is stored as no body', async () => {
    const tn = await newTenant('Port null body');
    const from = nextDigits();
    await receive(tn, { from, text: 'seed' });
    const thread = await threadOf(tn, from);
    const id = `wamid.port-${uuidv7()}`;
    await recordDirect(tn, { conversationId: thread, providerMessageId: id, body: null });
    const row = (await messages(tn, thread)).find((r) => r.providerMessageId === id);
    expect(row?.body).toBeNull();
  });

  it("isolation: tenant B cannot record on tenant A's thread (refused, nothing written); tenant B can on its own", async () => {
    const A = await newTenant('Port iso A');
    const B = await newTenant('Port iso B');
    const fromA = nextDigits();
    const fromB = nextDigits();
    await receive(A, { from: fromA, text: 'a thread' });
    await receive(B, { from: fromB, text: 'b thread' });
    const threadA = await threadOf(A, fromA);
    const threadB = await threadOf(B, fromB);
    const before = (await messages(A, threadA)).length;
    // the call runs in B's tenant transaction but names A's thread
    await expect(
      recordDirect(B, {
        conversationId: threadA,
        providerMessageId: 'wamid.cross-tenant',
        body: 'must not land',
      }),
    ).rejects.toBeDefined();
    expect(await messages(A, threadA)).toHaveLength(before);
    expect((await messages(B, threadB)).map((r) => r.providerMessageId)).not.toContain('wamid.cross-tenant');
    // control: B on its own thread works, so the refusal above is not "the method cannot record anything"
    await recordDirect(B, { conversationId: threadB, providerMessageId: 'wamid.own-tenant', body: 'fine' });
    expect((await messages(B, threadB)).map((r) => r.providerMessageId)).toContain('wamid.own-tenant');
  });

  it('message text never reaches the change feed, the business events, the audit log or the work items', async () => {
    const tn = await newTenant('Port privacy');
    const from = nextDigits();
    const needle = `Quartz-needle-${randomBytes(4).toString('hex')}`;
    await receive(tn, { from, text: `please call about ${needle}` });
    const hits = await t.db.withTenant(tn.tenantId, async (tx) => {
      const out: Record<string, number> = {};
      for (const table of [
        'platform.change_entry',
        'platform.business_event',
        'platform.audit_log',
        'platform.work_item',
      ]) {
        const r = await sql<{ n: string }>`select count(*)::text n from ${sql.table(table)} x
           where strpos(lower(x::text), ${needle.toLowerCase()}) > 0`.execute(tx.db);
        out[table] = Number(r.rows[0]?.n);
      }
      return out;
    });
    expect(hits).toEqual({
      'platform.change_entry': 0,
      'platform.business_event': 0,
      'platform.audit_log': 0,
      'platform.work_item': 0,
    });
    // control: the text is in the message table, so the scan above could have found it
    const rows = await messages(tn, await threadOf(tn, from));
    expect(rows[0]?.body).toContain(needle);
  });
});
