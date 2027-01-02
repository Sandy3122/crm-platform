// M15-IX group C (PADR-110 points 7 to 11, PADR-054 A to F): the AI's automatic reply to a customer, the work kind
// `conversation.ai_auto_reply`, end to end on real PostgreSQL: a customer's WhatsApp text through the real inbound processor,
// the item queued in that transaction, the one AI gateway with a fake provider (never a live vendor), the ONE send path with the
// simulated provider channel. What is tested (AGENTS.md "always test": a message that reaches a customer, or the decision NOT to
// send one): the happy path (the reply marked "Sent by AI", the disclosure in front, the provider given the chat as data); every
// refusal path (off, assigned, the hours, the 24-hour window, opt-out, a switch turned off, the hand-off words and the urgent
// words with their holding reply once, the hand-off standing until a person writes, the caps, a vendor failure and a validator
// hit: fail closed); the other business untouched; no message text in the AI log rows, the work items, the audit rows or the
// logs. Synthetic data only (reserved phones 97150002xxxx, example.invalid).
import { randomBytes } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createInboundIdentity } from '../src/app/inbound-identity.ts';
import { createSendDeps } from '../src/app/send-ports.ts';
import { addContactPoint, createContact } from '../src/modules/contact/index.ts';
import {
  AI_AUTO_REPLY_KIND,
  aiAutoReplyKind,
  aiReplyOrderingKey,
  type ConversationCtx,
  recordMessageStub,
} from '../src/modules/conversation/index.ts';
import {
  AiGatewayError,
  type CompleteRequest,
  createAiService,
  memoryAiPlatformSwitches,
  type ProviderAdapter,
  saveAiJob,
  saveAiKey,
  saveAiSettings,
} from '../src/platform/ai/index.ts';
import type { AiSettingsPatch } from '../src/platform/ai/store.ts';
import { TestClock } from '../src/platform/clock/index.ts';
import { sql } from '../src/platform/db/index.ts';
import { EventBus } from '../src/platform/events/index.ts';
import { feedSequencerKind } from '../src/platform/feed/index.ts';
import { addStaffMember } from '../src/platform/identity/index.ts';
import { uuidv7 } from '../src/platform/ids.ts';
import { connectRoute, createWhatsAppConnection, storeInboxEntry } from '../src/platform/inbound/index.ts';
import { enqueueInboxProcessing, inboundProcessKind } from '../src/platform/inbound/process.ts';
import { aiDisclosurePrefix, aiHoldingReplyText } from '../src/platform/locale/index.ts';
import { createLogger, MetricsRegistry } from '../src/platform/log/index.ts';
import { createSimulatedChannel, type SimulatedChannel } from '../src/platform/messaging/index.ts';
import { createSendPath, sendKind } from '../src/platform/messaging/send.ts';
import { placeHold } from '../src/platform/retention/index.ts';
import { InMemorySecretStore } from '../src/platform/secrets/index.ts';
import { enqueue, WorkerPool, WorkRegistry } from '../src/platform/work/index.ts';
import { createTestDb, makeTenant, type TestDb } from './support/db.ts';
import { testKeys } from './support/identity.ts';
import { recordLog } from './support/telemetry-capture.ts';

type Tx = Parameters<Parameters<TestDb['db']['withTenant']>[1]>[0];

const clock = new TestClock('2027-01-04T07:00:00Z'); // a Monday, 11:00 in Dubai
const MIN = 60_000;
const HOUR = 60 * MIN;
const registry = new WorkRegistry();
const bus = new EventBus(registry, clock);
const KEY = ['synthetic', 'openai', 'Feijoa', '12121212efgh'].join('-');
const ANSWER = 'Synthetic AI answer Jackfruit';

// the fake provider: what it answers next, and every request it was given
const asked: CompleteRequest[] = [];
let next: { text: string } | { fail: AiGatewayError } = { text: ANSWER };
const fakeVendor: ProviderAdapter = {
  provider: 'openai',
  async listModels() {
    return [{ id: 'test-model-1' }];
  },
  async complete(_key, req) {
    asked.push(req);
    if ('fail' in next) throw next.fail;
    return { text: next.text, usage: { in: 200, out: 20 }, stopReason: 'end' };
  },
};

let t: TestDb;
const secrets = new InMemorySecretStore();
const switches = memoryAiPlatformSwitches({ platformOn: true, providers: { openai: true } });
const sims = new Map<string, SimulatedChannel>();
const logLines: string[] = [];
/** the customers' words and the AI's answers: none may be in a log line or a row that is not the chat's own message */
const needles = new Set<string>([ANSWER]);
let inboxPool: WorkerPool;
let aiPool: WorkerPool;
let sendPool: WorkerPool;

beforeAll(async () => {
  t = await createTestDb({ appPoolSize: 10 });
  const logger = createLogger({
    clock,
    destination: {
      write: (line: string) => {
        logLines.push(line);
        recordLog(line);
        return true;
      },
    } as never,
  });
  const port = createInboundIdentity({ clock });
  registry.register(feedSequencerKind(clock, () => registry));
  registry.register(inboundProcessKind(clock, { port: () => port, bus: () => bus }));
  const sendDeps = {
    ...createSendDeps({ clock, registry, logger, metrics: new MetricsRegistry() }),
    channelFor: (connectionId: string) => {
      const s = sims.get(connectionId);
      if (!s) throw new Error('unknown connection');
      return s.channel;
    },
  };
  registry.register(sendKind(sendDeps));
  const sendPath = createSendPath(sendDeps);
  const ai = createAiService({
    db: t.db,
    clock,
    secrets,
    logger,
    switches,
    adapters: { openai: fakeVendor },
  });
  registry.register(
    aiAutoReplyKind({ clock, registry: () => registry, ai: () => ai, sendPath: () => sendPath, logger }),
  );
  inboxPool = new WorkerPool(t.db, registry, clock, { pool: 'b', workerId: 'w-ai-in', concurrency: 1 });
  aiPool = new WorkerPool(t.db, registry, clock, { pool: 'e', workerId: 'w-ai', concurrency: 1 });
  sendPool = new WorkerPool(t.db, registry, clock, { pool: 'a', workerId: 'w-ai-out', concurrency: 1 });
}, 60_000);
afterAll(async () => {
  await t?.dispose();
});

// ---- worlds --------------------------------------------------------------------------------------------------------
interface World {
  tenantId: string;
  routeId: string;
  connId: string;
  loc1: string;
  sim: SimulatedChannel;
  staffId: string;
}
let seq = 0;
const actorOf = (w: World) => ({ membershipId: w.staffId, at: clock.now(), correlationId: uuidv7() });
const setAi = (w: World, patch: AiSettingsPatch) =>
  t.db.withTenant(w.tenantId, (tx) => saveAiSettings(tx, patch, actorOf(w)));

async function world(label: string, on = true): Promise<World> {
  const tn = await makeTenant(t.db, `${label} ${++seq}`, 'AE');
  const n = `${seq}-${uuidv7()}`;
  const loc1 = tn.locationIds[0] as string;
  const ids = await t.db.withConnector(tn.tenantId, async (tx) => {
    const routeId = await connectRoute(tx, 'gallabox', `digest-ai-${n}`);
    const connId = await createWhatsAppConnection(tx, {
      routeId,
      phoneNumberId: `pn_${n}`.slice(0, 60),
      displayPhone: '+971500000000',
      wabaId: `waba_${n}`.slice(0, 60),
    });
    return { routeId, connId };
  });
  await t.db.withTenant(tn.tenantId, async (tx) => {
    await sql`insert into inbound.connection_location (connection_id, location_id)
              values (${ids.connId}, ${loc1})`.execute(tx.db);
  });
  const sim = createSimulatedChannel({ clock });
  sims.set(ids.connId, sim);
  const m = await addStaffMember(t.db, testKeys(), {
    tenantId: tn.tenantId,
    email: `ai-auto-${seq}@example.invalid`,
  });
  const w = { tenantId: tn.tenantId, ...ids, loc1, sim, staffId: m.membershipId };
  if (on) {
    await setAi(w, { aiEnabled: true, autoReplyEnabled: true });
    await t.db.withTenant(w.tenantId, (tx) =>
      saveAiJob(
        tx,
        'auto_reply',
        { provider: 'openai', model: 'test-model-1', enabled: true, modelListed: true },
        actorOf(w),
      ),
    );
    await saveAiKey((fn) => t.db.withTenant(w.tenantId, fn), secrets, {
      tenantId: w.tenantId,
      provider: 'openai',
      value: KEY,
      ...actorOf(w),
      check: { status: 'ok', code: null },
    });
  }
  return w;
}

// ---- the customer writes, the queue runs -----------------------------------------------------------------------------
let phoneSeq = 1000;
const nextDigits = () => {
  const d = `97150002${phoneSeq++}`;
  needles.add(d);
  return d;
};
const drain = async (p: WorkerPool) => {
  for (let i = 0; i < 40; i++) if ((await p.runOnce()).length === 0) return;
};
/** a customer's text, through the real processor (its time: a minute ago unless given) */
async function customer(w: World, from: string, text: string, at?: Date): Promise<string> {
  needles.add(text);
  await t.db.withTenant(w.tenantId, async (tx) => {
    const body = {
      id: `wamid.ai-${++seq}-${randomBytes(4).toString('hex')}`,
      accountId: 'acct-synthetic',
      channelId: 'chan-synthetic',
      whatsapp: {
        from,
        type: 'text',
        text: { body: text },
        time: (at ?? new Date(clock.now().getTime() - MIN)).toISOString(),
      },
    };
    const r = await storeInboxEntry(tx, {
      routeId: w.routeId,
      system: 'gallabox',
      vendorEventId: body.id,
      eventType: 'message',
      payload: body,
    });
    await enqueueInboxProcessing(tx, registry, clock, r.id, uuidv7());
  });
  await drain(inboxPool);
  return chatOf(w, from);
}
const chatOf = (w: World, digits: string) =>
  t.db.withTenant(w.tenantId, async (tx) => {
    const r = await sql<{ conversation_id: string }>`
      select conversation_id from inbound.whatsapp_conversation where contact_wa_id = ${digits}`.execute(
      tx.db,
    );
    return r.rows[0]?.conversation_id as string;
  });
/** the AI pool, then the send pool; the clock moves on so the next message is a later one */
async function run(): Promise<void> {
  await drain(aiPool);
  await drain(sendPool);
  clock.advance(10 * MIN);
}

let root: Awaited<ReturnType<TestDb['raw']>>;
const q = async <T = Record<string, unknown>>(text: string, params: unknown[]) =>
  (await root.query(text, params)).rows as T[];
const aiMessages = (chat: string) =>
  q<{ body: string; sent_by_ai: boolean }>(
    `select body, sent_by_ai from conversation.message_stub
      where conversation_id = $1 and direction = 'outbound' order by created_at, id`,
    [chat],
  );
const outcomes = async (chat: string) =>
  (
    await q<{ outcome: string }>(
      `select outcome from ai.reply_log where conversation_id = $1 and job = 'auto_reply' order by at, id`,
      [chat],
    )
  ).map((r) => r.outcome);
const queued = async (tenantId: string) =>
  (
    await q(`select id from platform.work_item where tenant_id = $1 and kind = $2`, [
      tenantId,
      AI_AUTO_REPLY_KIND,
    ])
  ).length;
const sentTo = (w: World, digits: string) =>
  w.sim.controls.messages.filter((m) => JSON.stringify(m.request).includes(digits));
const staffWrites = (w: World, chat: string, body: string) =>
  t.db.withTenant(w.tenantId, (tx: Tx) => {
    const c: ConversationCtx = {
      tx,
      clock,
      registry,
      actor: { actorType: 'membership', actorId: w.staffId, correlationId: uuidv7() },
      origin: 'user',
    };
    return recordMessageStub(c, chat, { direction: 'outbound', body });
  });

let A: World;
let B: World;
beforeAll(async () => {
  root = await t.raw('postgres');
  A = await world('Auto A');
  B = await world('Auto B', false);
}, 60_000);
afterAll(async () => {
  await root?.end();
});

const HOLDING = aiHoldingReplyText(undefined);
const PREFIX = aiDisclosurePrefix(undefined);

describe('the reply', () => {
  it('answers the customer through the one send path, marked "Sent by AI", with the disclosure in front; the other business is untouched', async () => {
    const from = nextDigits();
    const text = 'Synthetic question Tamarind: are you open on Saturday?';
    const chat = await customer(A, from, text);
    expect(await queued(A.tenantId)).toBe(1);
    const before = asked.length;
    await run();
    // the provider got the business's rules and the chat as data between markers, never the key or the phone
    const req = asked[before] as CompleteRequest;
    expect(asked.length).toBe(before + 1);
    expect(JSON.stringify(req.messages)).toContain(text);
    expect(JSON.stringify(req)).not.toContain(from);
    expect(await aiMessages(chat)).toEqual([{ body: `${PREFIX}${ANSWER}`, sent_by_ai: true }]);
    expect(sentTo(A, from)).toHaveLength(1);
    expect(JSON.stringify(sentTo(A, from)[0]?.request)).toContain(ANSWER);
    expect(await outcomes(chat)).toEqual(['sent']);
    const [row] = await q('select * from ai.reply_log where conversation_id = $1', [chat]);
    expect(row).toMatchObject({ provider: 'openai', model: 'test-model-1', tokens_in: 200, tokens_out: 20 });

    // business B has no AI set up: nothing queued, nothing asked, nothing sent
    const bFrom = nextDigits();
    const bChat = await customer(B, bFrom, 'Synthetic question Tamarind for B');
    await run();
    expect(await queued(B.tenantId)).toBe(0);
    expect(await aiMessages(bChat)).toEqual([]);
    expect(await q('select * from ai.reply_log where tenant_id = $1', [B.tenantId])).toEqual([]);
    expect(asked.length).toBe(before + 1);
  });

  it('the business own disclosure words, or none when it turned the disclosure off', async () => {
    await setAi(A, { disclosureText: 'Synthetic assistant of A:' });
    const from = nextDigits();
    const chat = await customer(A, from, 'Synthetic question Sapodilla');
    await run();
    expect((await aiMessages(chat))[0]?.body).toBe(`Synthetic assistant of A: ${ANSWER}`);
    await setAi(A, { disclosure: false, disclosureText: null });
    const from2 = nextDigits();
    const chat2 = await customer(A, from2, 'Synthetic question Soursop');
    await run();
    expect((await aiMessages(chat2))[0]?.body).toBe(ANSWER);
    await setAi(A, { disclosure: true });
  });
});

describe('when it does not reply', () => {
  it('off, or the chat has a person: nothing is queued; turned off or assigned after queueing: nothing is sent', async () => {
    const W = await world('Auto off');
    await setAi(W, { autoReplyEnabled: false });
    const from = nextDigits();
    const chat = await customer(W, from, 'Synthetic question Rambai one');
    expect(await queued(W.tenantId)).toBe(0);
    await setAi(W, { autoReplyEnabled: true });
    await q('update conversation.conversation set assignee_membership_id = $2 where id = $1', [
      chat,
      W.staffId,
    ]);
    clock.advance(MIN);
    await customer(W, from, 'Synthetic question Rambai two');
    expect(await queued(W.tenantId)).toBe(0);

    // queued, then the business turns it off before it runs
    const from2 = nextDigits();
    const chat2 = await customer(W, from2, 'Synthetic question Rambai three');
    expect(await queued(W.tenantId)).toBe(1);
    await setAi(W, { autoReplyEnabled: false });
    await run();
    expect(await outcomes(chat2)).toEqual(['skip_off']);
    // queued, then a person takes the chat before it runs
    await setAi(W, { autoReplyEnabled: true });
    const from3 = nextDigits();
    const chat3 = await customer(W, from3, 'Synthetic question Rambai four');
    await q('update conversation.conversation set assignee_membership_id = $2 where id = $1', [
      chat3,
      W.staffId,
    ]);
    await run();
    expect(await outcomes(chat3)).toEqual(['skip_assigned']);
    // "always": an assigned chat is answered too
    await setAi(W, { autoReplyWhen: 'always' });
    clock.advance(MIN);
    await customer(W, from3, 'Synthetic question Rambai five');
    await run();
    expect(await outcomes(chat3)).toEqual(['skip_assigned', 'sent']);
    for (const c of [chat, chat2]) expect(await aiMessages(c)).toEqual([]);
    expect(sentTo(W, from)).toEqual([]);
    expect(sentTo(W, from2)).toEqual([]);
  });

  it('outside the hours, outside the 24-hour window, after a STOP, or with a switch off: nothing is sent', async () => {
    const W = await world('Auto rules');
    // the hours: 11:00 Monday in Dubai is outside 13:00 to 17:00
    await setAi(W, { hoursMode: 'within', hoursStart: 13 * 60, hoursEnd: 17 * 60 });
    const f1 = nextDigits();
    const c1 = await customer(W, f1, 'Synthetic question Bilimbi one');
    await run();
    expect(await outcomes(c1)).toEqual(['skip_hours']);
    await setAi(W, { hoursMode: 'outside' });
    clock.advance(MIN);
    await customer(W, f1, 'Synthetic question Bilimbi two');
    await run();
    expect(await outcomes(c1)).toEqual(['skip_hours', 'sent']);
    await setAi(W, { hoursMode: 'always' });

    // the window: the customer's message is 25 hours old
    const f2 = nextDigits();
    const c2 = await customer(
      W,
      f2,
      'Synthetic question Bilimbi three',
      new Date(clock.now().getTime() - 25 * HOUR),
    );
    await run();
    expect(await outcomes(c2)).toEqual(['handoff_outside_window']);
    expect(await aiMessages(c2)).toEqual([]);

    // a STOP: no reply and no holding reply
    const f3 = nextDigits();
    const c3 = await customer(W, f3, 'STOP');
    await run();
    expect((await outcomes(c3))[0]).toMatch(/^no_reply_(stop_keyword|opted_out)$/);
    expect(await aiMessages(c3)).toEqual([]);

    // the operator's switch: nothing at all, no hand-off; back on, the next message is answered
    const f4 = nextDigits();
    switches.set('platform', false);
    let c4: string;
    const before = asked.length;
    try {
      c4 = await customer(W, f4, 'Synthetic question Bilimbi four');
      await run();
    } finally {
      switches.set('platform', true);
    }
    expect(await outcomes(c4)).toEqual(['platform_off']);
    expect(asked.length).toBe(before);
    await customer(W, f4, 'Synthetic question Bilimbi five');
    await run();
    expect(await outcomes(c4)).toEqual(['platform_off', 'sent']);
    for (const [f, n] of [
      [f2, 0],
      [f3, 0],
      [f4, 1],
    ] as const)
      expect(sentTo(W, f), f).toHaveLength(n);
  });
});

describe('the hand-off', () => {
  it('asking for a person: the holding reply once; AI stays quiet until a person of the business writes', async () => {
    const W = await world('Auto handoff');
    const from = nextDigits();
    const chat = await customer(W, from, 'Synthetic: I want to talk to a person please');
    await run();
    expect(await outcomes(chat)).toEqual(['handoff_asked_for_person']);
    expect(await aiMessages(chat)).toEqual([{ body: `${PREFIX}${HOLDING}`, sent_by_ai: true }]);
    const before = asked.length;
    await customer(W, from, 'Synthetic: hello? Longan');
    await run();
    expect(await outcomes(chat)).toEqual(['handoff_asked_for_person', 'skip_handed_off']);
    expect(asked.length).toBe(before);
    // a person writes; the next message is the AI's again
    await staffWrites(W, chat, 'Synthetic staff words Longan');
    clock.advance(MIN);
    await customer(W, from, 'Synthetic: thank you, one more question Longan');
    await run();
    expect((await outcomes(chat)).at(-1)).toBe('sent');
    expect(sentTo(W, from)).toHaveLength(2); // the holding reply and the answer (the staff words were only logged)
  });

  it('urgent words: the emergency reply with the country number; a vendor failure or a validator hit: the holding reply, never the answer', async () => {
    const W = await world('Auto urgent');
    const f1 = nextDigits();
    const c1 = await customer(W, f1, 'Synthetic: this is an emergency Mangosteen');
    await run();
    expect(await outcomes(c1)).toEqual(['handoff_urgent']);
    const [urgent] = await aiMessages(c1);
    expect(urgent?.sent_by_ai).toBe(true);
    expect(urgent?.body).toContain('If this is an emergency, please call 999 now.');

    next = { fail: new AiGatewayError('quota_exhausted') };
    const f2 = nextDigits();
    const c2 = await customer(W, f2, 'Synthetic question Salak');
    await run();
    expect(await outcomes(c2)).toEqual(['handoff_quota_exhausted']);
    expect(await aiMessages(c2)).toEqual([{ body: `${PREFIX}${HOLDING}`, sent_by_ai: true }]);

    // the answer carries a link the business did not allow
    next = { text: 'Synthetic answer, see https://evil.example/offer Cempedak' };
    needles.add('evil.example');
    const f3 = nextDigits();
    const c3 = await customer(W, f3, 'Synthetic question Cempedak');
    await run();
    next = { text: ANSWER };
    expect(await outcomes(c3)).toEqual(['handoff_validator']);
    expect(await aiMessages(c3)).toEqual([{ body: `${PREFIX}${HOLDING}`, sent_by_ai: true }]);
    expect(JSON.stringify(sentTo(W, f3))).not.toContain('evil.example');
  });

  it('the caps: past the replies per hour, the holding reply and the hand-off', async () => {
    const W = await world('Auto caps');
    await setAi(W, { replyCapPerHour: 1 });
    const from = nextDigits();
    const chat = await customer(W, from, 'Synthetic question Marang one');
    await run();
    await customer(W, from, 'Synthetic question Marang two');
    await run();
    expect(await outcomes(chat)).toEqual(['sent', 'handoff_reply_cap']);
    expect((await aiMessages(chat)).map((m) => m.body)).toEqual([
      `${PREFIX}${ANSWER}`,
      `${PREFIX}${HOLDING}`,
    ]);
  });
});

describe('the audit fixes (M15-IX group C review)', () => {
  it('a retention hold on the customer: nothing goes to the vendor and nothing is sent', async () => {
    const W = await world('Auto hold');
    const from = nextDigits();
    const chat = await customer(W, from, 'Synthetic question Duku held');
    const contactId = (
      await q<{ contact_id: string }>('select contact_id from conversation.conversation where id = $1', [
        chat,
      ])
    )[0]?.contact_id as string;
    await t.db.withTenant(W.tenantId, (tx) =>
      placeHold(
        { tx, clock, actor: { actorType: 'system', actorId: null, correlationId: uuidv7() } },
        { entityType: 'contact', recordId: contactId, reason: 'dispute', reviewOn: '2027-12-31' },
      ),
    );
    const before = asked.length;
    await run();
    expect(await outcomes(chat)).toEqual(['skip_held']);
    expect(asked.length).toBe(before);
    expect(await aiMessages(chat)).toEqual([]);
    expect(sentTo(W, from)).toEqual([]);
  });

  it('the business limit per minute and the day cap hand the chat to staff before any model call', async () => {
    const W = await world('Auto limit');
    switches.setAutoReplyPerMinute(1);
    try {
      const f1 = nextDigits();
      const f2 = nextDigits();
      const c1 = await customer(W, f1, 'Synthetic question Keppel one');
      const c2 = await customer(W, f2, 'Synthetic question Keppel two');
      const before = asked.length;
      await run(); // both items in the same minute, one after the other
      expect(asked.length).toBe(before + 1);
      expect(await outcomes(c1)).toEqual(['sent']);
      expect(await outcomes(c2)).toEqual(['handoff_business_rate']);
      expect(await aiMessages(c2)).toEqual([{ body: `${PREFIX}${HOLDING}`, sent_by_ai: true }]);
    } finally {
      switches.setAutoReplyPerMinute(30);
    }
    await setAi(W, { replyCapPerDay: 1 });
    const f3 = nextDigits();
    const c3 = await customer(W, f3, 'Synthetic question Keppel three');
    await run();
    const before = asked.length;
    await customer(W, f3, 'Synthetic question Keppel four');
    await run();
    expect(await outcomes(c3)).toEqual(['sent', 'handoff_day_cap']);
    expect(asked.length).toBe(before);
  });

  it('a number two customers share gets no reply and no holding reply', async () => {
    const W = await world('Auto shared');
    const digits = nextDigits();
    await t.db.withTenant(W.tenantId, async (tx) => {
      const c = {
        tx,
        clock,
        registry,
        actor: { actorType: 'system' as const, actorId: null, correlationId: uuidv7() },
        origin: 'user' as const,
      };
      for (const name of ['Shared Number One', 'Shared Number Two']) {
        const k = await createContact(c, { name, locationId: W.loc1 });
        await addContactPoint(c, k.id, { kind: 'phone', value: `+${digits}` });
      }
    });
    const chat = await customer(W, digits, 'Synthetic question Rukam shared');
    const before = asked.length;
    await run();
    expect(await outcomes(chat)).toEqual(['handoff_contact_point_not_resolved']);
    expect(asked.length).toBe(before);
    expect(await aiMessages(chat)).toEqual([]);
    expect(sentTo(W, digits)).toEqual([]);
  });

  it("an item naming another business's chat ends dead, with no vendor call and nothing written", async () => {
    const fromB = nextDigits();
    const bChat = await customer(B, fromB, 'Synthetic question Kundong of B');
    await run();
    const before = asked.length;
    const itemId = await t.db.withTenant(A.tenantId, (tx) =>
      enqueue(tx, registry, clock, {
        kind: AI_AUTO_REPLY_KIND,
        correlationId: uuidv7(),
        refType: 'conversation',
        refId: bChat,
        orderingKey: aiReplyOrderingKey(bChat),
      }),
    );
    await run();
    const [item] = await q<{ state: string; last_error_code: string }>(
      'select state, last_error_code from platform.work_item where id = $1',
      [itemId],
    );
    expect(item).toEqual({ state: 'dead', last_error_code: 'conversation_missing' });
    expect(asked.length).toBe(before);
    expect(await outcomes(bChat)).toEqual([]);
    expect(await aiMessages(bChat)).toEqual([]);
  });
});

describe('no text where it does not belong', () => {
  it('no customer text, answer or phone in the AI log rows, the work items, the audit rows or the log lines', async () => {
    const stored = JSON.stringify([
      await q('select * from ai.reply_log', []),
      await q(
        'select kind, ref_type, ref_id, ordering_key, dedupe_key, last_error_code from platform.work_item where kind = $1',
        [AI_AUTO_REPLY_KIND],
      ),
      await q(`select action, data from platform.audit_log where action like 'ai.%'`, []),
    ]);
    const logs = logLines.join('\n');
    expect(logs).toContain('conversation.ai_auto_reply');
    for (const n of needles) {
      expect(stored, n).not.toContain(n);
      expect(logs, n).not.toContain(n);
    }
    expect(logs).not.toContain(KEY);
  });
});
