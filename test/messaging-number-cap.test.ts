// M16-08f part F1: the message limit for automated sends that are NOT about a booking (the send path itself:
// `requestSend` and the worker's send; PADR-088 as amended, the plan's DECIDED points 1 and 7).
//   - counted by the person's hashed NUMBER, also when no chat exists yet: one an hour per automation and number,
//     10 a day per number over every automation and category; a FAILED attempt does not count, `outcome_unknown` does;
//   - a caller that does not say what the send is about gets this strict rule;
//   - a number that said STOP gets nothing that is not about a booking, in any category, at the request AND when the
//     send runs; a failed read of the opt-out sends nothing and is tried again;
//   - booking messages behave exactly as before (two visits on one number in an hour, a reminder after a STOP);
//   - another business's sends to the same number do not count and its STOP does not reach over;
//   - no number, name or text in a log line or a flag.
// The count is SOFT on purpose (two requests at the very same moment can both pass): no test here claims otherwise.
// Synthetic data only: reserved phone range 97150000xxxx, names invented. Time from the TestClock.
import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest';
import { TestClock } from '../src/platform/clock/index.ts';
import { sql, type TenantTx } from '../src/platform/db/index.ts';
import { uuidv7 } from '../src/platform/ids.ts';
import {
  clearOptOut,
  connectRoute,
  createWhatsAppConnection,
  optOut,
  registerTemplate,
  upsertConversation,
} from '../src/platform/inbound/index.ts';
import { createLogger, MetricsRegistry } from '../src/platform/log/index.ts';
import {
  type ContactRef,
  createSimulatedChannel,
  type MessagingChannel,
  type OutboundContent,
  type SimulatedChannel,
} from '../src/platform/messaging/index.ts';
import {
  createSendPath,
  type OutboundSend,
  type SendDeps,
  SendError,
  sendKind,
} from '../src/platform/messaging/send.ts';
import { provisionTenant } from '../src/platform/tenancy/index.ts';
import { WorkerPool, WorkRegistry } from '../src/platform/work/index.ts';
import { createTestDb, type TestDb } from './support/db.ts';
import { recordLog, recordMetrics } from './support/telemetry-capture.ts';

const MIN = 60_000;
const HOUR = 60 * MIN;
const DAY = 24 * HOUR;
const clock = new TestClock('2026-11-21T09:00:00Z');

// ---- the one place that says "this send is about a booking" (the builder names the option at the top of the changed
// function in send.ts). Every other send in this file says nothing, which is the strict rule. ----------------------------

// ---- test-side ports (the consent port grants what a test lists; everything else is the real send path) --------------
const sims = new Map<string, SimulatedChannel>();
const logLines: string[] = [];
const consentGrants = new Set<string>();
const outboxMem = new Map<string, { to: ContactRef; content: OutboundContent }>();
const deps = {
  registry: new WorkRegistry(),
  clock,
  metrics: new MetricsRegistry(),
  logger: createLogger({
    clock,
    destination: {
      write: (line: string) => {
        logLines.push(line);
        recordLog(line);
        return true;
      },
    } as never,
  }),
  recipientKey: 'm16-08f1-test-key-not-a-secret',
  channelFor: (connectionId: string): MessagingChannel => {
    const s = sims.get(connectionId);
    if (!s) throw new Error('unknown connection');
    return s.channel;
  },
  consent: {
    canSend: async (_tx: TenantTx, a: { category: string; senderKey: string }) =>
      consentGrants.has(`${a.senderKey}|${a.category}`),
  },
  locations: {
    connectionForLocation: async (tx: TenantTx, locationId: string) =>
      (
        await sql<{ connection_id: string }>`
          select connection_id from inbound.connection_location where location_id = ${locationId}`.execute(
          tx.db,
        )
      ).rows[0]?.connection_id,
  },
  outbox: {
    keep: async (_tx: TenantTx, attemptId: string, p: { to: ContactRef; content: OutboundContent }) => {
      outboxMem.set(attemptId, p);
    },
    load: async (_tx: TenantTx, attemptId: string) => {
      const p = outboxMem.get(attemptId);
      if (!p) throw new Error('payload not found');
      return p;
    },
  },
  earliestSendTime: async (_p: string | undefined, now: Date) => now,
  staffTask: async () => undefined,
  alert: () => undefined,
} as unknown as SendDeps;
const send = createSendPath(deps);
deps.registry.register(sendKind(deps));

let t: TestDb;
let pool: WorkerPool;
let phone = 7000;

beforeAll(async () => {
  t = await createTestDb({ appPoolSize: 6 });
  pool = new WorkerPool(t.db, deps.registry, clock, { pool: 'a', workerId: 'm16f1', concurrency: 4 });
}, 60_000);
afterAll(async () => {
  recordMetrics(deps.metrics.snapshot());
  await t?.dispose();
});
afterEach(async () => {
  const pg = await t.raw('postgres');
  // a test that cut a permission must give it back, whatever happened
  await pg.query('grant select on inbound.whatsapp_conversation to crm_app');
  await pg.query("update platform.work_item set state = 'dropped' where state in ('ready', 'claimed')");
  consentGrants.clear();
});

// ---- fixtures -------------------------------------------------------------------------------------------------------
interface World {
  tenantId: string;
  locationId: string;
  connectionId: string;
  sim: SimulatedChannel;
  /** only with `{ twoNumbers: true }`: a second Location of the same business, with its own WhatsApp number */
  second?: World;
}
async function connectLocation(
  tenantId: string,
  label: string,
  locationId: string,
  displayPhone: string,
): Promise<World> {
  const connectionId = await t.db.withConnector(tenantId, async (tx) => {
    const routeId = await connectRoute(tx, 'gallabox', `digest-${label}`);
    return createWhatsAppConnection(tx, {
      routeId,
      phoneNumberId: `pn_${label}`.slice(0, 60),
      displayPhone,
      wabaId: `waba_${label}`.slice(0, 60),
    });
  });
  const sim = createSimulatedChannel({ clock });
  sims.set(connectionId, sim);
  await t.db.withTenant(tenantId, async (tx) => {
    await sql`insert into inbound.connection_location (connection_id, location_id)
              values (${connectionId}, ${locationId})`.execute(tx.db);
    for (const [name, meta, platform] of [
      ['appointment_reminder', 'UTILITY', 'transactional'],
      ['spring_checkup_offer', 'MARKETING', 'marketing'],
    ] as const) {
      sim.controls.setTemplate({
        providerTemplateId: `tp_${name}`,
        name,
        language: 'en',
        category: meta,
        status: 'APPROVED',
      });
      await registerTemplate(
        tx,
        {
          connection_id: connectionId,
          meta_status: 'APPROVED',
          template_name: name,
          language: 'en',
          meta_category: meta,
          platform_category: platform,
        },
        clock,
      );
    }
  });
  return { tenantId, locationId, connectionId, sim };
}
async function world(label: string, o: { twoNumbers?: boolean } = {}): Promise<World> {
  const tn = await provisionTenant(t.db, {
    name: label,
    countryCode: 'AE',
    locations: [
      { name: `${label} one`, countryCode: 'AE' },
      ...(o.twoNumbers ? [{ name: `${label} two`, countryCode: 'AE' }] : []),
    ],
    firstAdmin: { issuer: 'https://id.test.invalid/realms/crm', subject: `admin-of-${label}` },
  });
  const first = await connectLocation(
    tn.tenantId,
    `${label}-1`,
    tn.locationIds[0] as string,
    '+971500000000',
  );
  if (!o.twoNumbers) return first;
  const second = await connectLocation(
    tn.tenantId,
    `${label}-2`,
    tn.locationIds[1] as string,
    '+971500000001',
  );
  return { ...first, second };
}

/** a real booking of this business (the send path asks for it when a send says it is about a booking) */
const bookings = new Map<string, string>();
async function bookingOf(w: World): Promise<Partial<OutboundSend>> {
  const known = bookings.get(w.tenantId);
  if (known !== undefined) return { aboutBooking: true, bookingId: known };
  const id = await t.db.withTenant(w.tenantId, async (tx) => {
    const svc = await tx.db
      .insertInto('platform.booking_service')
      .values({ name: 'Check-up', duration_minutes: 30, group_capacity: 4 })
      .returning('id')
      .executeTakeFirstOrThrow();
    const starts = new Date(clock.now().getTime() + DAY);
    return (
      await tx.db
        .insertInto('platform.booking')
        .values({
          location_id: w.locationId,
          service_id: svc.id,
          starts_at: starts,
          ends_at: new Date(starts.getTime() + 30 * MIN),
          capacity: 4,
          updated_at: clock.now(),
        })
        .returning('id')
        .executeTakeFirstOrThrow()
    ).id;
  });
  bookings.set(w.tenantId, id);
  return { aboutBooking: true, bookingId: id };
}

/** a fresh number; its consent (a yes for both kinds) is on record unless a test says otherwise */
const number = (): string => {
  const digits = `97150000${phone++}`;
  consentGrants.add(`${digits}|transactional`);
  consentGrants.add(`${digits}|marketing`);
  consentGrants.add(`${digits}|none`);
  return digits;
};

type Kind = 'answer' | 'marketing' | 'reply';
const BODY_NAME = 'Okapi Quartz'; // a name that must never be in a log line or a flag
function ask(
  w: World,
  digits: string,
  o: { kind?: Kind; workflow?: string; extra?: Partial<OutboundSend>; key?: string } = {},
) {
  const kind = o.kind ?? 'answer';
  const base: Pick<OutboundSend, 'category' | 'content'> =
    kind === 'marketing'
      ? {
          category: 'deferrable',
          content: {
            kind: 'template',
            templateName: 'spring_checkup_offer',
            language: 'en',
            bodyValues: { name: BODY_NAME },
          },
        }
      : kind === 'reply'
        ? { category: 'reply', content: { kind: 'text', body: `Hello ${BODY_NAME}, thank you for writing` } }
        : {
            category: 'transactional',
            content: {
              kind: 'template',
              templateName: 'appointment_reminder',
              language: 'en',
              bodyValues: { name: BODY_NAME },
            },
          };
  return t.db.withTenant(w.tenantId, (tx) =>
    send.requestSend(tx, {
      ...base,
      locationId: w.locationId,
      senderKey: digits,
      to: { kind: 'phone', digits },
      idempotencyKey: o.key ?? `k-${uuidv7()}`,
      correlationId: uuidv7(),
      automationWorkflowId: o.workflow ?? uuidv7(),
      ...o.extra,
    }),
  );
}
const refused = { ok: false, code: 'conversation_cap' } as const;
const okResult = expect.objectContaining({ ok: true });

const drain = async () => {
  for (let i = 0; i < 8; i++) if ((await pool.runOnce()).length === 0) return;
};
const attemptRows = (w: World) =>
  t.db.withTenant(
    w.tenantId,
    async (tx) =>
      (
        await sql<{ status: string; error_code: string | null }>`
          select status, error_code from inbound.message_attempt order by created_at, id`.execute(tx.db)
      ).rows,
  );
const chat = (w: World, digits: string) =>
  t.db.withTenant(w.tenantId, (tx) => upsertConversation(tx, w.connectionId, digits, clock));
const stop = async (w: World, digits: string) => {
  await chat(w, digits); // a STOP arrives as a message, so the thread exists
  await t.db.withTenant(w.tenantId, (tx) => optOut(tx, w.connectionId, digits, clock));
};

// ====================================================================================================================
describe('a number without a chat: one an hour per automation, ten a day per number', () => {
  it('the second send of one automation within the hour is refused; another automation goes; after the hour it goes', async () => {
    const w = await world('M16F1 hour');
    const x = number();
    const wf = uuidv7();
    expect(await ask(w, x, { workflow: wf })).toEqual(okResult);
    clock.advance(59 * MIN);
    expect(await ask(w, x, { workflow: wf }), 'the same automation, 59 minutes later').toEqual(refused);
    // the rule is per automation: another one reaches the same number at once (the control: the refusal is not a blanket)
    expect(await ask(w, x, { workflow: uuidv7() })).toEqual(okResult);
    // and per number: the same automation reaches another number
    expect(await ask(w, number(), { workflow: wf })).toEqual(okResult);
    clock.advance(2 * MIN); // 61 minutes after the first
    expect(await ask(w, x, { workflow: wf }), 'the hour is over').toEqual(okResult);
    // a refused request leaves nothing behind: 4 sends were let through, 1 was refused
    expect(await attemptRows(w)).toHaveLength(4);
  });

  it('the hourly rule holds for a marketing send too, and one hour counts both kinds of one automation', async () => {
    const w = await world('M16F1 hour kinds');
    const x = number();
    const wf = uuidv7();
    expect(await ask(w, x, { workflow: wf, kind: 'answer' })).toEqual(okResult);
    expect(await ask(w, x, { workflow: wf, kind: 'marketing' })).toEqual(refused);
    expect(await ask(w, x, { workflow: wf, kind: 'answer' })).toEqual(refused);
  });

  it('the 11th send of a day to one number is refused, over several automations and both categories; another number and the next day are free', async () => {
    const w = await world('M16F1 day');
    const x = number();
    for (let i = 0; i < 10; i++)
      expect(await ask(w, x, { kind: i % 2 === 0 ? 'answer' : 'marketing' }), `send ${i + 1}`).toEqual(
        okResult,
      );
    expect(await ask(w, x), 'the 11th, a new automation').toEqual(refused);
    expect(await ask(w, x, { kind: 'marketing' }), 'the 11th, marketing').toEqual(refused);
    expect(await ask(w, number()), 'another number is not affected').toEqual(okResult);
    clock.advance(DAY + MIN);
    expect(await ask(w, x), 'a day later').toEqual(okResult);
  });

  it('a send that FAILED does not count; one with an unknown outcome does', async () => {
    const w = await world('M16F1 outcomes');
    // hourly: the first attempt fails (the person never got it), so the same automation may try again
    const x = number();
    const wf = uuidv7();
    expect(await ask(w, x, { workflow: wf })).toEqual(okResult);
    w.sim.controls.failNextSend('invalid_request');
    await drain();
    expect((await attemptRows(w)).map((r) => r.status)).toEqual(['failed']);
    expect(await ask(w, x, { workflow: wf }), 'after a failed attempt').toEqual(okResult);
    // the second one is lost on the way: the provider may have taken it, so it counts
    w.sim.controls.loseNextSend({ reached: true });
    await drain();
    expect((await attemptRows(w)).map((r) => r.status).sort()).toEqual(['failed', 'outcome_unknown']);
    expect(await ask(w, x, { workflow: wf }), 'after an unknown outcome').toEqual(refused);

    // daily: ten requests, one of them fails: nine count, so exactly one more goes
    const y = number();
    for (let i = 0; i < 10; i++) expect(await ask(w, y), `y${i + 1}`).toEqual(okResult);
    w.sim.controls.failNextSend('invalid_request');
    await drain();
    expect(await ask(w, y), 'the tenth that counts').toEqual(okResult);
    expect(await ask(w, y), 'the eleventh').toEqual(refused);
    // daily, the other way: ten requests, one is lost on the way, all ten count
    const z = number();
    for (let i = 0; i < 10; i++) expect(await ask(w, z), `z${i + 1}`).toEqual(okResult);
    w.sim.controls.loseNextSend({ reached: true });
    await drain();
    expect(await ask(w, z), 'ten counted, one of them unknown').toEqual(refused);
  });

  it('a caller that does not say what the send is about gets the strict rule (the same request is capped, with no option)', async () => {
    const w = await world('M16F1 strict');
    const x = number();
    const wf = uuidv7();
    // no bookingId, no option: exactly what an older caller sends
    expect(await ask(w, x, { workflow: wf })).toEqual(okResult);
    expect(await ask(w, x, { workflow: wf })).toEqual(refused);
    // a booking id alone does not say "this is about the booking": it never wins the booking rules. The builder may refuse
    // such a call as a programming error or put it under the strict rule; what must never happen is that both go.
    const y = number();
    const wf2 = uuidv7();
    const tryIt = () =>
      ask(w, y, { workflow: wf2, extra: { bookingId: uuidv7() } }).then(
        (r) => (r.ok ? 'sent' : r.code),
        () => 'programming_error',
      );
    const first = await tryIt();
    const second = await tryIt();
    expect([first, second], 'a booking id without the option is never exempt').not.toEqual(['sent', 'sent']);
    // and a request that says "about a booking" with no booking is no way round the rule either
    const z = number();
    const bare = () =>
      ask(w, z, { workflow: wf2, extra: { aboutBooking: true } }).then(
        (r) => (r.ok ? 'sent' : r.code),
        () => 'programming_error',
      );
    expect([await bare(), await bare()]).not.toEqual(['sent', 'sent']);
  });

  it('a number WITH a chat is counted too (the same number, the same limit)', async () => {
    const w = await world('M16F1 chat');
    const x = number();
    await chat(w, x);
    const wf = uuidv7();
    expect(await ask(w, x, { workflow: wf })).toEqual(okResult);
    expect(await ask(w, x, { workflow: wf })).toEqual(refused);
  });
});

// ====================================================================================================================
describe('STOP: a number that said STOP gets nothing that is not about a booking', () => {
  it.each(['answer', 'marketing', 'reply'] as const)(
    'a %s to a number that said STOP is refused (opted_out) and nothing is written or sent',
    async (kind) => {
      const w = await world(`M16F1 stop ${kind}`);
      const x = number();
      const free = number();
      await stop(w, x);
      expect(await ask(w, x, { kind })).toEqual({ ok: false, code: 'opted_out' });
      expect(await attemptRows(w)).toHaveLength(0);
      await drain();
      expect(w.sim.controls.messages).toHaveLength(0);
      // the control: the same kind of send to a number that did not say STOP goes (a reply needs its open window)
      if (kind === 'reply') await chat(w, free);
      expect(await ask(w, free, { kind })).toEqual(okResult);
    },
  );

  it('STOP between the request and the send stops a message that is not about a booking; the same STOP does not stop a booking message', async () => {
    const w = await world('M16F1 stop between');
    const x = number();
    const answer = await ask(w, x); // queued: checked once, the worker has not run yet
    expect(answer).toEqual(okResult);
    const y = number();
    const reminder = await ask(w, y, { extra: await bookingOf(w) });
    expect(reminder).toEqual(okResult);
    // the same STOP, to the same two kinds of message
    await stop(w, x);
    await stop(w, y);
    await drain();
    const rows = await attemptRows(w);
    expect(rows.map((r) => r.status).sort()).toEqual(['accepted', 'failed']);
    expect(rows.find((r) => r.status === 'failed')?.error_code).toBe('opted_out');
    expect(w.sim.controls.messages, 'only the booking message left').toHaveLength(1);
  });

  it('a STOP and a booking message to the same number: the reminder goes at the request and at the send', async () => {
    const w = await world('M16F1 stop booking');
    const x = number();
    await stop(w, x);
    const r = await ask(w, x, { extra: await bookingOf(w) });
    expect(r).toEqual(okResult);
    await drain();
    expect(w.sim.controls.messages).toHaveLength(1);
    expect((await attemptRows(w)).map((a) => a.status)).toEqual(['accepted']);
    // a STOP of marketing does not stop a reminder either, as before: a marketing send is the one that is refused
    expect(await ask(w, x, { kind: 'marketing', extra: await bookingOf(w) })).toEqual({
      ok: false,
      code: 'opted_out',
    });
  });

  it('a failed read of the opt-out sends nothing and is tried again; with a STOP behind it, the retry sends nothing either', async () => {
    const w = await world('M16F1 read fails');
    const pg = await t.raw('postgres');
    const x = number();
    const s = number();
    expect(await ask(w, x)).toEqual(okResult); // a number that did not say STOP
    // the second number said STOP AFTER its message was queued (the request saw no STOP)
    const stopped = await ask(w, s);
    expect(stopped).toEqual(okResult);
    await stop(w, s);
    // the read of the chat table fails for the worker for a while
    await pg.query('revoke select on inbound.whatsapp_conversation from crm_app');
    await drain();
    expect(w.sim.controls.messages, 'nothing is sent while the opt-out cannot be read').toHaveLength(0);
    expect(
      (await attemptRows(w)).map((r) => r.status),
      'nothing is given up',
    ).toEqual(['queued', 'queued']);
    // the read works again; the items are tried again after their retry delay
    await pg.query('grant select on inbound.whatsapp_conversation to crm_app');
    for (let i = 0; i < 4 && w.sim.controls.messages.length < 1; i++) {
      clock.advance(HOUR);
      await drain();
    }
    expect(w.sim.controls.messages, 'the number without a STOP is sent on the retry').toHaveLength(1);
    const rows = await attemptRows(w);
    expect(rows.map((r) => r.status).sort()).toEqual(['accepted', 'failed']);
    expect(rows.find((r) => r.status === 'failed')?.error_code).toBe('opted_out');
  });
});

// ====================================================================================================================
describe('booking messages behave exactly as before', () => {
  it('two visits on one number in the same hour, one automation: both go, and no number limit stops a booking message', async () => {
    const w = await world('M16F1 booking');
    const x = number();
    const wf = uuidv7();
    for (let i = 0; i < 12; i++)
      expect(await ask(w, x, { workflow: wf, extra: await bookingOf(w) }), `visit message ${i + 1}`).toEqual(
        okResult,
      );
  });

  it('with a chat, a booking message keeps the per-conversation daily cap of before (10 a day, no hourly rule)', async () => {
    const w = await world('M16F1 booking chat');
    const x = number();
    await chat(w, x);
    const wf = uuidv7();
    for (let i = 0; i < 10; i++)
      expect(await ask(w, x, { workflow: wf, extra: await bookingOf(w) }), `visit message ${i + 1}`).toEqual(
        okResult,
      );
    expect(await ask(w, x, { workflow: wf, extra: await bookingOf(w) })).toEqual(refused);
  });
});

describe('the chat count of a booking message counts booking messages only', () => {
  it('ten lead messages in a chat, then a booking reminder still goes; and ten booking messages in a chat still stop the 11th', async () => {
    const w = await world('M16F1 chat mix');
    const x = number();
    await chat(w, x);
    // ten automated messages that are not about a booking, ten different automations (so no hourly rule bites)
    for (let i = 0; i < 10; i++) expect(await ask(w, x), `lead message ${i + 1}`).toEqual(okResult);
    expect(await ask(w, x), 'the 11th lead message').toEqual(refused);
    // the visit's reminder is not stopped by them
    expect(await ask(w, x, { extra: await bookingOf(w) }), 'the reminder after ten lead messages').toEqual(
      okResult,
    );
    // the other way round, on another number with a chat: ten booking messages fill the chat's day for booking messages
    const y = number();
    await chat(w, y);
    const wf = uuidv7();
    for (let i = 0; i < 10; i++)
      expect(await ask(w, y, { workflow: wf, extra: await bookingOf(w) }), `booking ${i + 1}`).toEqual(
        okResult,
      );
    expect(await ask(w, y, { workflow: wf, extra: await bookingOf(w) }), 'the 11th booking message').toEqual(
      refused,
    );
    // and a lead message to that number is stopped too: the day per number counts everything
    expect(await ask(w, y), 'a lead message after ten booking messages').toEqual(refused);
  });
});

// ====================================================================================================================
describe('isolation: another business never counts and its STOP never reaches over', () => {
  it("another business's sends to the same number do not count; the business's own count still works", async () => {
    const a = await world('M16F1 iso a');
    const b = await world('M16F1 iso b');
    const x = number();
    const wf = uuidv7(); // the same automation id in both: the count must look at the business, not only the id
    // business B is at its daily limit and its hourly limit for this number
    for (let i = 0; i < 10; i++)
      expect(await ask(b, x, { workflow: i === 0 ? wf : uuidv7() })).toEqual(okResult);
    expect(await ask(b, x, { workflow: wf })).toEqual(refused);
    // business A has sent nothing to this number: it goes, and then A's own hourly rule stops A
    expect(await ask(a, x, { workflow: wf })).toEqual(okResult);
    expect(await ask(a, x, { workflow: wf })).toEqual(refused);
    expect(await attemptRows(a)).toHaveLength(1);
    expect(await attemptRows(b)).toHaveLength(10);
  });

  it("another business's STOP does not stop this business, and this business's STOP does not stop the other", async () => {
    const a = await world('M16F1 stop iso a');
    const b = await world('M16F1 stop iso b');
    const x = number();
    await stop(b, x);
    expect(await ask(b, x), 'B: its own STOP works').toEqual({ ok: false, code: 'opted_out' });
    expect(await ask(a, x), "A: B's STOP does not reach over").toEqual(okResult);
    const y = number();
    await stop(a, y);
    expect(await ask(a, y), 'A: its own STOP works').toEqual({ ok: false, code: 'opted_out' });
    expect(await ask(b, y), "B: A's STOP does not reach over").toEqual(okResult);
    await drain();
    expect(a.sim.controls.messages).toHaveLength(1);
    expect(b.sim.controls.messages).toHaveLength(1);
  });
});

// ====================================================================================================================
describe('a business with two WhatsApp numbers: a STOP to one is a STOP for the person', () => {
  const ask2 = (w: World, d: string, o: Parameters<typeof ask>[2] = {}) => ask(w.second as World, d, o);

  it('STOP to number 1: a send that is not about a booking from number 2 is refused at the request; a booking message and a send to another person go', async () => {
    const w = await world('M16F1 two stop', { twoNumbers: true });
    const x = number();
    const other = number();
    await stop(w, x); // the STOP arrived on number 1
    expect(await ask(w, x), 'number 1: its own STOP').toEqual({ ok: false, code: 'opted_out' });
    expect(await ask2(w, x), 'number 2: the same person said STOP').toEqual({ ok: false, code: 'opted_out' });
    expect(await ask2(w, x, { kind: 'marketing' }), 'number 2, marketing without a booking').toEqual({
      ok: false,
      code: 'opted_out',
    });
    expect(await attemptRows(w)).toHaveLength(0);
    // controls: nothing else is stopped
    expect(await ask2(w, other), 'another person from number 2').toEqual(okResult);
    const visit = await bookingOf(w.second as World);
    expect(await ask2(w, x, { extra: visit }), 'a booking message from number 2').toEqual(okResult);
    await drain();
    expect((w.second as World).sim.controls.messages).toHaveLength(2);
    expect(w.sim.controls.messages).toHaveLength(0);
  });

  it('STOP to number 1 between the request and the send: the queued send from number 2 is not sent; a queued booking message is', async () => {
    const w = await world('M16F1 two stop between', { twoNumbers: true });
    const x = number();
    const y = number();
    expect(await ask2(w, x), 'queued, nothing has run yet').toEqual(okResult);
    expect(await ask2(w, y, { extra: await bookingOf(w.second as World) }), 'a booking message').toEqual(
      okResult,
    );
    await stop(w, x);
    await stop(w, y);
    await drain();
    const rows = await attemptRows(w);
    expect(rows.map((r) => r.status).sort()).toEqual(['accepted', 'failed']);
    expect(rows.find((r) => r.status === 'failed')?.error_code).toBe('opted_out');
    expect((w.second as World).sim.controls.messages, 'only the booking message left').toHaveLength(1);
  });

  it('a START later lets the person be written to again from either number', async () => {
    const w = await world('M16F1 two start', { twoNumbers: true });
    const x = number();
    await stop(w, x);
    expect(await ask2(w, x)).toEqual({ ok: false, code: 'opted_out' });
    // the START arrives on number 1 (or number 2): the opt-out follows the newest keyword, on every number of the business
    await t.db.withTenant(w.tenantId, (tx) => clearOptOut(tx, w.connectionId, x, clock));
    expect(await ask2(w, x), 'from number 2 after START').toEqual(okResult);
    expect(await ask(w, number()), 'a control: number 1 and another person').toEqual(okResult);
  });

  it('a person who said STOP to both numbers needs a START on both (the form built: a START lifts the STOP of the number it was sent to)', async () => {
    const w = await world('M16F1 two start both', { twoNumbers: true });
    const x = number();
    await stop(w, x);
    await t.db.withTenant(w.tenantId, async (tx) => {
      await upsertConversation(tx, (w.second as World).connectionId, x, clock);
      await optOut(tx, (w.second as World).connectionId, x, clock);
    });
    await t.db.withTenant(w.tenantId, (tx) => clearOptOut(tx, w.connectionId, x, clock));
    expect(await ask(w, x), 'START on number 1 only: still stopped by number 2').toEqual({
      ok: false,
      code: 'opted_out',
    });
    await t.db.withTenant(w.tenantId, (tx) => clearOptOut(tx, (w.second as World).connectionId, x, clock));
    expect(await ask(w, x), 'START on both').toEqual(okResult);
  });

  it("another business's STOP for the same person does not reach this business, with or without two numbers", async () => {
    const a = await world('M16F1 two iso a', { twoNumbers: true });
    const b = await world('M16F1 two iso b', { twoNumbers: true });
    const x = number();
    await stop(a, x);
    expect(await ask2(a, x), 'A: stopped on both numbers').toEqual({ ok: false, code: 'opted_out' });
    expect(await ask(b, x), 'B number 1: not stopped').toEqual(okResult);
    expect(await ask2(b, x, { workflow: uuidv7() }), 'B number 2: not stopped').toEqual(okResult);
    const y = number();
    await stop(b, y);
    expect(await ask(a, y), "A: B's STOP does not reach over").toEqual(okResult);
    expect(await ask2(a, y)).toEqual(okResult);
  });
});

// ====================================================================================================================
describe('a send that says it is about a booking must name a real booking of this business', () => {
  const attempt = (w: World, booking: string) =>
    ask(w, number(), { extra: { aboutBooking: true, bookingId: booking } }).then(
      (r) => ({ error: undefined as string | undefined, r }),
      (e) => ({ error: e instanceof SendError ? e.code : `other:${String(e)}`, r: undefined }),
    );

  it('an invented booking id and the booking of another business are SendError unknown_booking, and nothing is written', async () => {
    const a = await world('M16F1 booking a');
    const b = await world('M16F1 booking b');
    const ofB = (await bookingOf(b)).bookingId as string;
    const ofA = (await bookingOf(a)).bookingId as string;
    const invented = await attempt(a, uuidv7());
    expect(invented.error).toBe('unknown_booking');
    const foreign = await attempt(a, ofB);
    expect(foreign.error, "B's booking, asked for by A").toBe('unknown_booking');
    expect(await attemptRows(a)).toHaveLength(0);
    const queued = await t.db.withTenant(a.tenantId, async (tx) =>
      Number(
        (
          await sql<{
            n: string;
          }>`select count(*)::text n from platform.work_item where kind = 'messaging.send'`.execute(tx.db)
        ).rows[0]?.n,
      ),
    );
    expect(queued).toBe(0);
    // the controls: A's own booking goes, and so does B's own
    expect((await attempt(a, ofA)).r).toEqual(okResult);
    expect((await attempt(b, ofB)).r).toEqual(okResult);
    // and a refused invention does not leave the booking rules behind: STOP and the number limit still hold afterwards
    const x = number();
    await stop(a, x);
    expect(
      await ask(a, x, { extra: { aboutBooking: true, bookingId: uuidv7() } }).catch(() => 'refused'),
    ).toBe('refused');
  });
});

// ====================================================================================================================
describe('no number, name or text in a log line or a flag', () => {
  it('refusals and sends leave no number, no name and no message text in the log, the flag or the attempt', async () => {
    const w = await world('M16F1 privacy');
    const x = number();
    const stopped = number();
    const wf = uuidv7();
    await chat(w, x); // a chat, so that a flag can be set
    await ask(w, x, { workflow: wf });
    const second = await ask(w, x, { workflow: wf }); // refused by the hourly rule: the log and the flag speak
    expect(second).toEqual(refused);
    await stop(w, stopped);
    await ask(w, stopped); // refused by the STOP
    await ask(w, number(), { workflow: wf, kind: 'reply' }); // refused: no open window
    await drain();
    // everything a person could read back later
    const flags = await t.db.withTenant(
      w.tenantId,
      async (tx) =>
        (
          await sql<{ row: string }>`
            select to_json(c)::text as row from inbound.whatsapp_conversation c`.execute(tx.db)
        ).rows,
    );
    const attempts = await t.db.withTenant(
      w.tenantId,
      async (tx) =>
        (
          await sql<{ row: string }>`
            select to_json(m)::text as row from inbound.message_attempt m`.execute(tx.db)
        ).rows,
    );
    expect(logLines.length).toBeGreaterThan(0);
    for (const line of logLines) {
      for (const secret of [x, stopped, BODY_NAME, 'thank you for writing'])
        expect(line, `a log line holds "${secret}"`).not.toContain(secret);
    }
    // the flag columns: a fixed code and a time. (The conversation row itself holds the number as its key by design;
    // only the flag columns are read here.)
    const flagCols = await t.db.withTenant(
      w.tenantId,
      async (tx) =>
        (
          await sql<{ code: string | null }>`
            select automation_flag_code as code from inbound.whatsapp_conversation`.execute(tx.db)
        ).rows,
    );
    for (const f of flagCols) expect(f.code === null || /^[a-z_]+$/.test(f.code)).toBe(true);
    expect(
      flagCols.some((f) => f.code !== null),
      'the refused send flagged the chat with a fixed code',
    ).toBe(true);
    expect(flags.length).toBeGreaterThan(0);
    for (const row of attempts)
      for (const secret of [x, stopped, BODY_NAME])
        expect(row.row, 'an attempt row holds the number or a name').not.toContain(secret);
  });
});
