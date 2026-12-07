// M4-07 outbound send path (PADR-035, 081 items 4 and 6, 048, 020, 031): categories, consent and the 24-hour window,
// the registry check before any call, the attempt record written `pending` before the Gallabox call, an unknown outcome
// never sent twice, the connection chosen from the Booking's Location only, delivery status that never moves backwards,
// opt-out that stops queued sends, deferral and drop, per-send counters, no personal data in logs.
// Written from the task's criteria and design decisions, before the code; it states the public API the builder meets:
//
//   src/platform/messaging/send.ts
//     SEND_KIND                          the work kind name (string)
//     createSendPath(deps) -> { requestSend(tx, req), applyDeliveryStatus(tx, ev) }
//     sendKind(deps) -> WorkKind         pool 'a'; registered by the caller in deps.registry
//   deps = { registry, clock, metrics, logger, channelFor, consent, locations, outbox, earliestSendTime, staffTask, alert }
//   (the fakes below define every port's exact shape; src/platform never imports a module)
//
// Synthetic data only: invented names, reserved phone range 97150000xxxx. Time comes from the TestClock.
// Not covered (see the report): the HTTP 422 mapping (no route yet), the booking going to needs_attention, the real Gallabox adapter's notification-mode body (tested in
// gallabox-client.test.ts), the contact-time preference itself (M4-10).
import { sql } from 'kysely';
import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest';
import { TestClock } from '../src/platform/clock/index.ts';
import {
  applyMetaCategory,
  connectRoute,
  createWhatsAppConnection,
  optOut,
  registerTemplate,
  updateTemplateStatus,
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
import { provisionTenant } from '../src/platform/tenancy/index.ts';
import { validateKind, WorkerPool, WorkRegistry } from '../src/platform/work/index.ts';
import { createTestDb, type TestDb } from './support/db.ts';
import { recordLog, recordMetrics } from './support/telemetry-capture.ts';

const HOUR = 3_600_000;
const clock = new TestClock('2026-11-21T09:00:00Z');

type Tx = Parameters<Parameters<TestDb['db']['withTenant']>[1]>[0];
type Category = 'reply' | 'transactional' | 'deferrable';
interface Req {
  category: Category;
  /** the Booking's Location (the scheduling module resolves it from the Booking before it calls) */
  locationId: string;
  bookingId?: string;
  contactPointId?: string;
  /** the contact's wa id on the connection: the key of the Conversation (window, opt-out) */
  senderKey: string;
  to: ContactRef;
  content: OutboundContent;
  notBefore?: Date;
  dropAfter?: Date;
}
type Refusal = 'consent_missing' | 'outside_window' | 'template_not_sendable' | 'no_connection' | 'opted_out';
type Result = { ok: true; attemptId: string } | { ok: false; code: Refusal };
interface SendPath {
  requestSend(tx: Tx, req: Req): Promise<Result>;
  applyDeliveryStatus(
    tx: Tx,
    ev: { providerMessageId: string; status: string; failureCodes: readonly number[]; at: Date },
  ): Promise<{ changed: boolean }>;
}

// ---- the test-side ports -------------------------------------------------------------------------------------------
const sims = new Map<string, SimulatedChannel>();
const channelCalls: string[] = [];
let channelWrap: ((connectionId: string, ch: MessagingChannel) => MessagingChannel) | undefined;
const consentGrants = new Set<string>();
const consentCalls: { category: string; connectionId: string; senderKey: string }[] = [];
let quietUntil: Date | undefined;
const earliestCalls: string[] = [];
const staffTasks: Record<string, unknown>[] = [];
const alerts: Record<string, unknown>[] = [];
const outboxMem = new Map<string, { to: ContactRef; content: OutboundContent }>();
const logLines: string[] = [];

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
  /** one channel per connection; a connection that is not in `sims` is unknown */
  channelFor: (connectionId: string): MessagingChannel => {
    channelCalls.push(connectionId);
    const s = sims.get(connectionId);
    if (!s) throw new Error('unknown connection');
    return channelWrap ? channelWrap(connectionId, s.channel) : s.channel;
  },
  /** the platform's own consent record; the category is the EFFECTIVE one ('marketing' for a deferrable send) */
  consent: {
    canSend: async (
      _tx: Tx,
      a: {
        contactPointId?: string;
        category: 'transactional' | 'marketing';
        connectionId: string;
        senderKey: string;
      },
    ) => {
      consentCalls.push({ category: a.category, connectionId: a.connectionId, senderKey: a.senderKey });
      return consentGrants.has(`${a.senderKey}|${a.category}`);
    },
  },
  /** reads the tenant table inbound.connection_location through the caller's transaction (RLS applies) */
  locations: {
    connectionForLocation: async (tx: Tx, locationId: string): Promise<string | undefined> => {
      const r = await sql<{ connection_id: string }>`
        select connection_id from inbound.connection_location where location_id = ${locationId}`.execute(
        tx.db,
      );
      return r.rows[0]?.connection_id;
    },
  },
  /** the recipient and the text never go into a work item or the attempt row; the caller's store keeps them */
  outbox: {
    keep: async (_tx: Tx, attemptId: string, p: { to: ContactRef; content: OutboundContent }) => {
      outboxMem.set(attemptId, p);
    },
    load: async (_tx: Tx, attemptId: string) => {
      const p = outboxMem.get(attemptId);
      if (!p) throw new Error('payload not found');
      return p;
    },
  },
  earliestSendTime: async (contactPointId: string | undefined, now: Date): Promise<Date> => {
    earliestCalls.push(contactPointId ?? 'none');
    return quietUntil && quietUntil.getTime() > now.getTime() ? quietUntil : now;
  },
  staffTask: async (_tx: Tx, a: Record<string, unknown>) => {
    staffTasks.push(a);
  },
  alert: (a: Record<string, unknown>) => {
    alerts.push(a);
  },
};

let t: TestDb;
let send: SendPath;
let pool: WorkerPool;
let sendKindName: string;
let nextPhone = 1000;

beforeAll(async () => {
  t = await createTestDb();
  const mod = await import('../src/platform/messaging/send.ts');
  const kind = mod.sendKind(deps);
  sendKindName = kind.name;
  deps.registry.register(kind);
  send = mod.createSendPath(deps) as unknown as SendPath;
  pool = new WorkerPool(t.db, deps.registry, clock, { pool: 'a', workerId: 'w-send', concurrency: 4 });
});
afterAll(async () => {
  recordMetrics(deps.metrics.snapshot());
  await t?.dispose();
});
afterEach(async () => {
  // items a test left queued must not fire in a later test when the shared clock moves
  const pg = await t.raw('postgres');
  await pg.query("update platform.work_item set state = 'dropped' where state in ('ready', 'claimed')");
  consentGrants.clear();
  consentCalls.length = 0;
  channelCalls.length = 0;
  channelWrap = undefined;
  quietUntil = undefined;
  earliestCalls.length = 0;
  staffTasks.length = 0;
  alerts.length = 0;
});

// ---- fixtures ------------------------------------------------------------------------------------------------------
interface World {
  tenantId: string;
  locA: string;
  locB: string;
  connA: string;
  connB: string;
  simA: SimulatedChannel;
  simB: SimulatedChannel;
  /** location with no connection */
  locNone: string;
  templates: { reminder: string; promo: string };
}

async function newWorld(label: string): Promise<World> {
  const tn = await provisionTenant(t.db, {
    name: label,
    countryCode: 'AE',
    locations: [
      { name: `${label} one`, countryCode: 'AE' },
      { name: `${label} two`, countryCode: 'AE' },
      { name: `${label} three`, countryCode: 'AE' },
    ],
    firstAdmin: { issuer: 'https://id.test.invalid/realms/crm', subject: `admin-of-${label}` },
  });
  const [locA, locB, locNone] = tn.locationIds as [string, string, string];
  const mk = async (n: string) => {
    const connId = await t.db.withConnector(tn.tenantId, async (tx) => {
      const routeId = await connectRoute(tx, 'gallabox', `digest-${label}-${n}`);
      return createWhatsAppConnection(tx, {
        routeId,
        phoneNumberId: `pn_${label}_${n}`.slice(0, 60),
        displayPhone: '+971500000000',
        wabaId: `waba_${label}_${n}`.slice(0, 60),
      });
    });
    const sim = createSimulatedChannel({ clock });
    sims.set(connId, sim);
    return { connId, sim };
  };
  const a = await mk('a');
  const b = await mk('b');
  const templates = await t.db.withTenant(tn.tenantId, async (tx) => {
    await sql`insert into inbound.connection_location (connection_id, location_id) values (${a.connId}, ${locA})`.execute(
      tx.db,
    );
    await sql`insert into inbound.connection_location (connection_id, location_id) values (${b.connId}, ${locB})`.execute(
      tx.db,
    );
    const reg = async (
      connId: string,
      name: string,
      meta: 'UTILITY' | 'MARKETING',
      platform: 'transactional' | 'marketing',
    ) => {
      for (const s of [a.sim, b.sim]) {
        s.controls.setTemplate({
          providerTemplateId: `tp_${name}`,
          name,
          language: 'en',
          category: meta,
          status: 'APPROVED',
        });
      }
      return registerTemplate(
        tx,
        {
          connection_id: connId,
          meta_status: 'APPROVED',
          template_name: name,
          language: 'en',
          meta_category: meta,
          platform_category: platform,
        },
        clock,
      );
    };
    const reminder = await reg(a.connId, 'appointment_reminder', 'UTILITY', 'transactional');
    const promo = await reg(a.connId, 'spring_checkup_offer', 'MARKETING', 'marketing');
    await reg(b.connId, 'appointment_reminder', 'UTILITY', 'transactional');
    await reg(b.connId, 'spring_checkup_offer', 'MARKETING', 'marketing');
    return { reminder, promo };
  });
  return {
    tenantId: tn.tenantId,
    locA,
    locB,
    locNone,
    connA: a.connId,
    connB: b.connId,
    simA: a.sim,
    simB: b.sim,
    templates,
  };
}

const person = () => {
  const digits = `97150000${nextPhone++}`;
  // the contact's key on the connection is the recipient's digits: requestSend refuses any other key (recipient_mismatch)
  return { digits, wa: digits };
};
const tmpl = (name = 'appointment_reminder'): OutboundContent => ({
  kind: 'template',
  templateName: name,
  language: 'en',
  bodyValues: { name: 'Test Person', time: '10:30' },
});
const text = (body = 'Your visit is confirmed, see you soon.'): OutboundContent => ({ kind: 'text', body });
function req(w: World, over: Partial<Req> = {}): Req {
  const p = person();
  return {
    category: 'transactional',
    locationId: w.locA,
    senderKey: p.wa,
    to: { kind: 'phone', digits: p.digits },
    content: tmpl(),
    ...over,
  };
}
const inTx = <R>(w: World, fn: (tx: Tx) => Promise<R>) => t.db.withTenant(w.tenantId, fn);
const request = (w: World, r: Req) => inTx(w, (tx) => send.requestSend(tx, r));
const ok = (r: Result): string => {
  if (!r.ok) throw new Error(`expected a send, got ${r.code}`);
  return r.attemptId;
};
const consent = (r: Req, category: 'transactional' | 'marketing') =>
  consentGrants.add(`${r.senderKey}|${category}`);

async function attempt(w: World, id: string) {
  return inTx(w, async (tx) => {
    const r = await sql<{
      status: string;
      connection_id: string;
      provider_message_id: string | null;
      recipient_hash: string;
      failure_codes: number[];
      category: string;
      attempt_no: number;
    }>`select status, connection_id, provider_message_id, recipient_hash, failure_codes, category, attempt_no
         from inbound.message_attempt where id = ${id}`.execute(tx.db);
    return r.rows[0];
  });
}
async function item(w: World, attemptId: string) {
  return inTx(w, async (tx) => {
    const r = await sql<{
      state: string;
      not_before: Date;
      drop_after: Date | null;
      last_error_code: string | null;
      kind: string;
    }>`
      select state, not_before, drop_after, last_error_code, kind from platform.work_item where ref_id = ${attemptId}`.execute(
      tx.db,
    );
    return r.rows[0];
  });
}
const counts = (w: World) =>
  inTx(w, async (tx) => {
    const a = await sql<{ n: string }>`select count(*)::text n from inbound.message_attempt`.execute(tx.db);
    const i = await sql<{
      n: string;
    }>`select count(*)::text n from platform.work_item where kind = ${sendKindName}`.execute(tx.db);
    return { attempts: Number(a.rows[0]?.n), items: Number(i.rows[0]?.n) };
  });
const drain = async () => {
  for (let i = 0; i < 5; i++) if ((await pool.runOnce()).length === 0) return;
};
const openWindow = (w: World, connId: string, wa: string) =>
  inTx(w, (tx) => upsertConversation(tx, connId, wa, clock));

// ====================================================================================================================
describe('M4-07 criterion: marketing without consent is refused with consent_missing; transactional and reply pass; free-form outside the window is refused', () => {
  it('marketing (deferrable) without consent is refused with consent_missing and nothing is written or sent', async () => {
    const w = await newWorld('Clinic Send 1');
    const r = req(w, { category: 'deferrable', content: tmpl('spring_checkup_offer') });
    expect(await request(w, r)).toEqual({ ok: false, code: 'consent_missing' });
    expect(await counts(w)).toEqual({ attempts: 0, items: 0 });
    await drain();
    expect(w.simA.controls.messages).toHaveLength(0);
    // the same request with consent recorded is accepted: the refusal is the consent, nothing else
    consent(r, 'marketing');
    const a = ok(await request(w, r));
    await drain();
    expect((await attempt(w, a))?.status).toBe('accepted');
    expect(w.simA.controls.messages).toHaveLength(1);
  });

  it('consent is checked on the effective category from the platform record: marketing consent does not cover a transactional template recategorised to marketing', async () => {
    const w = await newWorld('Clinic Send 1b');
    const r = req(w, { category: 'deferrable', content: tmpl('spring_checkup_offer') });
    consent(r, 'transactional'); // the wrong kind of consent
    expect(await request(w, r)).toEqual({ ok: false, code: 'consent_missing' });
    expect(consentCalls.at(-1)?.category).toBe('marketing');
  });

  it('transactional passes without any marketing consent, and a reply inside the 24-hour window passes', async () => {
    const w = await newWorld('Clinic Send 2');
    const r1 = req(w, { category: 'transactional' });
    consent(r1, 'transactional');
    ok(await request(w, r1));
    const r2 = req(w, { category: 'reply', content: text() });
    await openWindow(w, w.connA, r2.senderKey);
    ok(await request(w, r2));
    await drain();
    expect(w.simA.controls.messages).toHaveLength(2);
  });

  it('free-form text outside the 24-hour window is refused with outside_window; a template is allowed outside it', async () => {
    const w = await newWorld('Clinic Send 3');
    const noConversation = req(w, { category: 'reply', content: text() });
    expect(await request(w, noConversation)).toEqual({ ok: false, code: 'outside_window' });
    const late = req(w, { category: 'reply', content: text() });
    await openWindow(w, w.connA, late.senderKey);
    ok(await request(w, late));
    clock.advance(24 * HOUR + 60_000);
    expect(await request(w, { ...late })).toEqual({ ok: false, code: 'outside_window' });
    // a template is the way out of a closed window
    const tpl = req(w, { category: 'transactional', senderKey: late.senderKey, to: late.to });
    consent(tpl, 'transactional');
    ok(await request(w, tpl));
    expect(await counts(w)).toMatchObject({ attempts: 2 });
  });

  it('a Conversation that opted out refuses a marketing send with opted_out even when a consent row says yes', async () => {
    const w = await newWorld('Clinic Send 3b');
    const r = req(w, { category: 'deferrable', content: tmpl('spring_checkup_offer') });
    consent(r, 'marketing');
    await openWindow(w, w.connA, r.senderKey);
    await inTx(w, (tx) => optOut(tx, w.connA, r.senderKey, clock));
    expect(await request(w, r)).toEqual({ ok: false, code: 'opted_out' });
    expect(await counts(w)).toEqual({ attempts: 0, items: 0 });
  });
});

describe('M4-07 criterion: a template that is not sendable is refused before any call', () => {
  it('a PAUSED template is template_not_sendable; nothing is written and the simulator was never called', async () => {
    const w = await newWorld('Clinic Send 4');
    await inTx(w, (tx) => updateTemplateStatus(tx, w.templates.reminder, 'PAUSED', clock));
    const r = req(w);
    consent(r, 'transactional');
    expect(await request(w, r)).toEqual({ ok: false, code: 'template_not_sendable' });
    await drain();
    expect(w.simA.controls.messages).toHaveLength(0);
    expect(await counts(w)).toEqual({ attempts: 0, items: 0 });
    // mutation: back to APPROVED and the same request goes through
    await inTx(w, (tx) => updateTemplateStatus(tx, w.templates.reminder, 'APPROVED', clock));
    ok(await request(w, r));
  });

  it('a transactional template that Meta recategorised to marketing is refused for a transactional send', async () => {
    const w = await newWorld('Clinic Send 5');
    await inTx(w, (tx) => applyMetaCategory(tx, w.templates.reminder, 'MARKETING', clock));
    const r = req(w);
    consent(r, 'transactional');
    consent(r, 'marketing');
    expect(await request(w, r)).toEqual({ ok: false, code: 'template_not_sendable' });
    expect(w.simA.controls.messages).toHaveLength(0);
  });

  it('a template that is not in the registry (unknown name or language) is refused, never relabelled', async () => {
    const w = await newWorld('Clinic Send 6');
    const r = req(w);
    consent(r, 'transactional');
    expect(await request(w, { ...r, content: tmpl('invented_template') })).toEqual({
      ok: false,
      code: 'template_not_sendable',
    });
    expect(
      await request(w, {
        ...r,
        content: { ...(tmpl() as Extract<OutboundContent, { kind: 'template' }>), language: 'hi' },
      }),
    ).toEqual({ ok: false, code: 'template_not_sendable' });
    expect(w.simA.controls.messages).toHaveLength(0);
    expect(await counts(w)).toEqual({ attempts: 0, items: 0 });
  });
});

describe('M4-07 criterion: an unclear outcome is never sent twice by the platform', () => {
  it('the attempt is pending and committed before the call: a second connection sees it from inside the send', async () => {
    const w = await newWorld('Clinic Send 7');
    const pg = await t.raw('postgres');
    let seen: string | undefined;
    channelWrap = (_c, ch) => ({
      ...ch,
      send: async (rq) => {
        seen = (await pg.query('select status from inbound.message_attempt where id = $1', [rq.attemptId]))
          .rows[0]?.status;
        return ch.send(rq);
      },
    });
    const r = req(w);
    consent(r, 'transactional');
    const a = ok(await request(w, r));
    await drain();
    expect(seen).toBe('pending');
    expect((await attempt(w, a))?.status).toBe('accepted');
  });

  it('accepted stores the provider message id; recipient is kept only as a hash', async () => {
    const w = await newWorld('Clinic Send 8');
    const r = req(w);
    consent(r, 'transactional');
    const a = ok(await request(w, r));
    await drain();
    const row = await attempt(w, a);
    expect(row?.status).toBe('accepted');
    expect(row?.provider_message_id).toBe(w.simA.controls.messages[0]?.providerMessageId);
    expect(row?.recipient_hash).toBeTruthy();
    expect(row?.recipient_hash).not.toContain((r.to as { digits: string }).digits);
    expect((await item(w, a))?.state).toBe('done');
  });

  it('an unknown outcome leaves outcome_unknown, raises an alert, and a re-run of the work item does not call send again', async () => {
    const w = await newWorld('Clinic Send 9');
    const r = req(w);
    consent(r, 'transactional');
    const a = ok(await request(w, r));
    w.simA.controls.loseNextSend({ reached: true }); // the patient has it, the answer was lost
    await drain();
    expect(w.simA.controls.messages).toHaveLength(1);
    expect((await attempt(w, a))?.status).toBe('outcome_unknown');
    expect((await item(w, a))?.state).toBe('outcome_unknown');
    expect(alerts).toHaveLength(1);
    // the queue is made to run the same item again (as a lost lease or an operator retry would)
    const pg = await t.raw('postgres');
    for (let i = 0; i < 3; i++) {
      clock.advance(HOUR);
      await pg.query(
        "update platform.work_item set state = 'ready', not_before = $2, claimed_by = null, lease_until = null where ref_id = $1",
        [a, clock.now()],
      );
      await drain();
    }
    expect(w.simA.controls.messages).toHaveLength(1);
    expect((await attempt(w, a))?.status).toBe('outcome_unknown');
  });

  it('M6-12: a transactional message with an unknown outcome makes ONE staff Task; it is never sent again', async () => {
    const w = await newWorld('Clinic Send 9b');
    const r = req(w);
    consent(r, 'transactional');
    const a = ok(await request(w, r));
    w.simA.controls.loseNextSend({ reached: true });
    await drain();
    const mine = () => staffTasks.filter((x) => x.attemptId === a);
    expect(mine()).toEqual([
      expect.objectContaining({ reason: 'transactional_outcome_unknown', attemptId: a, locationId: w.locA }),
    ]);
    // a re-run of the same item (lost lease, operator retry) neither sends nor makes a second Task
    const pg = await t.raw('postgres');
    for (let i = 0; i < 2; i++) {
      clock.advance(HOUR);
      await pg.query(
        "update platform.work_item set state = 'ready', not_before = $2, claimed_by = null, lease_until = null where ref_id = $1",
        [a, clock.now()],
      );
      await drain();
    }
    expect(w.simA.controls.messages).toHaveLength(1);
    expect(mine()).toHaveLength(1);
    // the staff Task carries ids and a fixed reason only: no phone, name or message text
    expect(JSON.stringify(mine())).not.toContain(r.to.kind === 'phone' ? r.to.digits : 'x');
  });

  it('M6-12: a re-claim of a pending attempt (the worker died mid-call) makes ONE staff Task and never calls again', async () => {
    const w = await newWorld('Clinic Send 9d');
    const r = req(w);
    consent(r, 'transactional');
    const a = ok(await request(w, r));
    // step 1 committed (`pending`) and the worker died before recording the answer: its lease ran out, the item is ready
    const pg = await t.raw('postgres');
    await pg.query("update inbound.message_attempt set status = 'pending' where id = $1", [a]);
    await drain();
    const row = await attempt(w, a);
    expect(row?.status).toBe('outcome_unknown');
    expect(w.simA.controls.messages, 'the provider is not called on a re-claim').toHaveLength(0);
    const mine = () => staffTasks.filter((x) => x.attemptId === a);
    expect(mine()).toEqual([
      expect.objectContaining({ reason: 'transactional_outcome_unknown', attemptId: a, locationId: w.locA }),
    ]);
    const myAlerts = () => alerts.filter((x) => x.attemptId === a);
    expect(myAlerts()).toHaveLength(1);
    // more re-runs find it already unknown: no call, no second Task, no second alert
    for (let i = 0; i < 2; i++) {
      clock.advance(HOUR);
      await pg.query(
        "update platform.work_item set state = 'ready', not_before = $2, claimed_by = null, lease_until = null where ref_id = $1",
        [a, clock.now()],
      );
      await drain();
    }
    expect(w.simA.controls.messages).toHaveLength(0);
    expect(mine()).toHaveLength(1);
    expect(myAlerts()).toHaveLength(1);
  });

  it('M6-12: a marketing (deferrable) message with an unknown outcome makes no staff Task', async () => {
    const w = await newWorld('Clinic Send 9c');
    const r = req(w, { category: 'deferrable', content: tmpl('spring_checkup_offer') });
    consent(r, 'marketing');
    const a = ok(await request(w, r));
    w.simA.controls.loseNextSend({ reached: true });
    await drain();
    expect((await attempt(w, a))?.status).toBe('outcome_unknown');
    expect(staffTasks.filter((x) => x.attemptId === a)).toEqual([]);
  });

  it('a send that never left (unknown, not reached) is also not retried by the platform', async () => {
    const w = await newWorld('Clinic Send 10');
    const r = req(w);
    consent(r, 'transactional');
    const a = ok(await request(w, r));
    w.simA.controls.loseNextSend({ reached: false });
    await drain();
    for (let i = 0; i < 3; i++) {
      clock.advance(HOUR);
      await drain();
    }
    expect(w.simA.controls.messages).toHaveLength(0);
    expect((await attempt(w, a))?.status).toBe('outcome_unknown');
  });

  it('a provider refusal sets failed and is not sent again', async () => {
    const w = await newWorld('Clinic Send 11');
    const r = req(w);
    consent(r, 'transactional');
    const a = ok(await request(w, r));
    w.simA.controls.failNextSend('invalid_request');
    await drain();
    clock.advance(HOUR);
    await drain();
    expect((await attempt(w, a))?.status).toBe('failed');
    expect(w.simA.controls.messages).toHaveLength(0);
  });
});

describe('M4-07 criterion: delivery status never moves backwards and is deduplicated; a failed transactional message becomes one staff task', () => {
  async function accepted(w: World, category: Category = 'transactional') {
    const r = req(
      w,
      category === 'deferrable' ? { category, content: tmpl('spring_checkup_offer') } : { category },
    );
    consent(r, category === 'deferrable' ? 'marketing' : 'transactional');
    const a = ok(await request(w, r));
    await drain();
    const pmid = w.simA.controls.messages.at(-1)?.providerMessageId as string;
    return { a, pmid };
  }
  const apply = (w: World, pmid: string, status: string, failureCodes: number[] = []) =>
    inTx(w, (tx) =>
      send.applyDeliveryStatus(tx, { providerMessageId: pmid, status, failureCodes, at: clock.now() }),
    );

  it('"sent" after "read" does not move the state back; a duplicate event changes nothing', async () => {
    const w = await newWorld('Clinic Send 12');
    const { a, pmid } = await accepted(w);
    expect((await apply(w, pmid, 'delivered')).changed).toBe(true);
    expect((await apply(w, pmid, 'read')).changed).toBe(true);
    expect((await apply(w, pmid, 'sent')).changed).toBe(false);
    expect((await attempt(w, a))?.status).toBe('read');
    expect((await apply(w, pmid, 'read')).changed).toBe(false);
    expect((await attempt(w, a))?.status).toBe('read');
  });

  it('a late failed after delivered is ignored', async () => {
    const w = await newWorld('Clinic Send 13');
    const { a, pmid } = await accepted(w);
    await apply(w, pmid, 'delivered');
    expect((await apply(w, pmid, 'failed', [131026])).changed).toBe(false);
    expect((await attempt(w, a))?.status).toBe('delivered');
    expect(staffTasks).toHaveLength(0);
  });

  it('a failed transactional message becomes exactly one staff task, even when the failed event arrives twice', async () => {
    const w = await newWorld('Clinic Send 14');
    const { a, pmid } = await accepted(w);
    await apply(w, pmid, 'sent');
    await apply(w, pmid, 'failed', [131026]);
    await apply(w, pmid, 'failed', [131026]);
    const row = await attempt(w, a);
    expect(row?.status).toBe('failed');
    expect(row?.failure_codes).toEqual([131026]);
    expect(staffTasks).toHaveLength(1);
  });

  it('a failed marketing message is not a staff task (only transactional failures are)', async () => {
    const w = await newWorld('Clinic Send 15');
    const { a, pmid } = await accepted(w, 'deferrable');
    await apply(w, pmid, 'failed', [131049]);
    expect((await attempt(w, a))?.status).toBe('failed');
    expect(staffTasks).toHaveLength(0);
  });

  it('an event for a message id this tenant does not know changes nothing (and is not an error)', async () => {
    const w = await newWorld('Clinic Send 16');
    expect((await apply(w, 'unknown-provider-id', 'delivered')).changed).toBe(false);
  });
});

describe("M4-07 criterion: the connection comes from the Booking's Location only (isolation: a forged Location id)", () => {
  it('two Locations with two connections route each send to its own number', async () => {
    const w = await newWorld('Clinic Send 17');
    const ra = req(w, { locationId: w.locA });
    const rb = req(w, { locationId: w.locB });
    consent(ra, 'transactional');
    consent(rb, 'transactional');
    const a = ok(await request(w, ra));
    const b = ok(await request(w, rb));
    await drain();
    expect((await attempt(w, a))?.connection_id).toBe(w.connA);
    expect((await attempt(w, b))?.connection_id).toBe(w.connB);
    expect(w.simA.controls.messages).toHaveLength(1);
    expect(w.simB.controls.messages).toHaveLength(1);
  });

  it('a Location with no connection is no_connection: no fallback to another connection or number', async () => {
    const w = await newWorld('Clinic Send 18');
    const r = req(w, { locationId: w.locNone });
    consent(r, 'transactional');
    expect(await request(w, r)).toEqual({ ok: false, code: 'no_connection' });
    await drain();
    expect(w.simA.controls.messages).toHaveLength(0);
    expect(w.simB.controls.messages).toHaveLength(0);
    expect(await counts(w)).toEqual({ attempts: 0, items: 0 });
  });

  it("tenant A's Location id used by tenant B answers no_connection; tenant B still sends with its own connection", async () => {
    const wa = await newWorld('Clinic Send 19a');
    const wb = await newWorld('Clinic Send 19b');
    const forged = req(wb, { locationId: wa.locA });
    consent(forged, 'transactional');
    expect(await request(wb, forged)).toEqual({ ok: false, code: 'no_connection' });
    await drain();
    expect(wa.simA.controls.messages).toHaveLength(0);
    expect(channelCalls).not.toContain(wa.connA);
    expect(await counts(wb)).toEqual({ attempts: 0, items: 0 });
    // tenant B can see and use its own data, so the refusal above is not "nothing is visible"
    const own = req(wb, { locationId: wb.locA });
    consent(own, 'transactional');
    const a = ok(await request(wb, own));
    await drain();
    expect((await attempt(wb, a))?.connection_id).toBe(wb.connA);
    expect(wb.simA.controls.messages).toHaveLength(1);
  });
});

describe('M4-07 criterion: opt-out stops marketing at once, including sends already queued', () => {
  it('a queued deferrable send is dropped, not sent, when consent is withdrawn before it runs', async () => {
    const w = await newWorld('Clinic Send 20');
    const r = req(w, {
      category: 'deferrable',
      content: tmpl('spring_checkup_offer'),
      notBefore: new Date(clock.now().getTime() + 2 * HOUR),
      dropAfter: new Date(clock.now().getTime() + 48 * HOUR),
    });
    consent(r, 'marketing');
    const a = ok(await request(w, r));
    consentGrants.clear(); // the patient sends STOP: the platform record says no
    clock.advance(3 * HOUR);
    await drain();
    expect(w.simA.controls.messages).toHaveLength(0);
    expect((await item(w, a))?.state).toBe('dropped');
    expect((await attempt(w, a))?.status).toBe('failed');
  });

  it('a Conversation opt-out flag set after the request also drops the queued send', async () => {
    const w = await newWorld('Clinic Send 21');
    const r = req(w, {
      category: 'deferrable',
      content: tmpl('spring_checkup_offer'),
      notBefore: new Date(clock.now().getTime() + 2 * HOUR),
      dropAfter: new Date(clock.now().getTime() + 48 * HOUR),
    });
    consent(r, 'marketing');
    await openWindow(w, w.connA, r.senderKey);
    const a = ok(await request(w, r));
    await inTx(w, (tx) => optOut(tx, w.connA, r.senderKey, clock));
    clock.advance(3 * HOUR);
    await drain();
    expect(w.simA.controls.messages).toHaveLength(0);
    expect((await item(w, a))?.state).toBe('dropped');
  });

  it('control: the same queued send with consent kept is sent when due', async () => {
    const w = await newWorld('Clinic Send 22');
    const r = req(w, {
      category: 'deferrable',
      content: tmpl('spring_checkup_offer'),
      notBefore: new Date(clock.now().getTime() + 2 * HOUR),
      dropAfter: new Date(clock.now().getTime() + 48 * HOUR),
    });
    consent(r, 'marketing');
    ok(await request(w, r));
    await drain();
    expect(w.simA.controls.messages).toHaveLength(0); // not due yet
    clock.advance(3 * HOUR);
    await drain();
    expect(w.simA.controls.messages).toHaveLength(1);
  });
});

describe('M4-07 criterion: deferral, drop_after, reminders never deferred, notification mode', () => {
  it('a deferrable send is a work item whose not_before comes from earliestSendTime (quiet hours) and is sent only after it', async () => {
    const w = await newWorld('Clinic Send 23');
    quietUntil = new Date(clock.now().getTime() + 10 * HOUR);
    const dropAfter = new Date(clock.now().getTime() + 72 * HOUR);
    const r = req(w, {
      category: 'deferrable',
      content: tmpl('spring_checkup_offer'),
      contactPointId: undefined,
      dropAfter,
    });
    consent(r, 'marketing');
    const a = ok(await request(w, r));
    const it1 = await item(w, a);
    expect(it1?.not_before.getTime()).toBe(quietUntil.getTime());
    expect(it1?.drop_after?.getTime()).toBe(dropAfter.getTime());
    await drain();
    expect(w.simA.controls.messages).toHaveLength(0);
    clock.advance(10 * HOUR + 1000);
    await drain();
    expect(w.simA.controls.messages).toHaveLength(1);
  });

  it('a deferrable send past its drop_after is dropped, not sent', async () => {
    const w = await newWorld('Clinic Send 24');
    const r = req(w, {
      category: 'deferrable',
      content: tmpl('spring_checkup_offer'),
      notBefore: new Date(clock.now().getTime() + HOUR),
      dropAfter: new Date(clock.now().getTime() + 2 * HOUR),
    });
    consent(r, 'marketing');
    const a = ok(await request(w, r));
    clock.advance(3 * HOUR);
    await drain();
    expect(w.simA.controls.messages).toHaveLength(0);
    expect((await item(w, a))?.state).toBe('dropped');
  });

  it('a reminder for a booked appointment is transactional and never deferred, even in quiet hours', async () => {
    const w = await newWorld('Clinic Send 25');
    quietUntil = new Date(clock.now().getTime() + 10 * HOUR);
    const r = req(w, { category: 'transactional' });
    consent(r, 'transactional');
    const before = clock.now().getTime();
    const a = ok(await request(w, r));
    expect((await item(w, a))?.not_before.getTime()).toBeLessThanOrEqual(before);
    expect(earliestCalls).toHaveLength(0);
    await drain();
    expect(w.simA.controls.messages).toHaveLength(1);
  });

  it('a send uses notification mode: the request the provider receives carries no assignment or conversation context', async () => {
    const w = await newWorld('Clinic Send 26');
    const r = req(w);
    consent(r, 'transactional');
    ok(await request(w, r));
    await drain();
    const got = w.simA.controls.messages[0]?.request as unknown as Record<string, unknown>;
    // the simulator records the whole SendRequest: only these keys exist on it, so nothing can ask for an assignment
    expect(Object.keys(got).sort()).toEqual(['attemptId', 'content', 'to'].sort());
    expect(got.to).toEqual(r.to);
  });
});

describe("M4-07 isolation: tenant B cannot reach tenant A's attempts, connections or provider ids", () => {
  it("tenant A's worker never sends with tenant B's connection even if the attempt row names it", async () => {
    const wa = await newWorld('Clinic Send 27a');
    const wb = await newWorld('Clinic Send 27b');
    const r = req(wa);
    consent(r, 'transactional');
    const a = ok(await request(wa, r));
    // tamper as the owner: the composite foreign key on (tenant_id, connection_id) must REFUSE it, not just be ignored
    const pg = await t.raw('postgres');
    await expect(
      pg.query('update inbound.message_attempt set connection_id = $2 where id = $1', [a, wb.connB]),
    ).rejects.toThrow(/foreign key|violates/);
    await drain();
    expect(wb.simA.controls.messages).toHaveLength(0);
    expect(wb.simB.controls.messages).toHaveLength(0);
    expect(channelCalls).not.toContain(wb.connA);
    expect(channelCalls).not.toContain(wb.connB);
    // the ordinary send still goes through, with the right connection
    expect((await attempt(wa, a))?.status).toBe('accepted');
    expect((await attempt(wa, a))?.connection_id).toBe(wa.connA);
    expect(wa.simA.controls.messages).toHaveLength(1);
  });

  it('an attempt row and a status event of tenant A are unknown to tenant B; B sees its own rows', async () => {
    const wa = await newWorld('Clinic Send 28a');
    const wb = await newWorld('Clinic Send 28b');
    const ra = req(wa);
    const rb = req(wb);
    consent(ra, 'transactional');
    consent(rb, 'transactional');
    const a = ok(await request(wa, ra));
    const b = ok(await request(wb, rb));
    await drain();
    const pmidA = wa.simA.controls.messages[0]?.providerMessageId as string;
    expect(await attempt(wb, a)).toBeUndefined(); // RLS: tenant B reads tenant A's id as nothing
    expect((await attempt(wb, b))?.status).toBe('accepted'); // and its own is there
    const cross = await inTx(wb, (tx) =>
      send.applyDeliveryStatus(tx, {
        providerMessageId: pmidA,
        status: 'delivered',
        failureCodes: [],
        at: clock.now(),
      }),
    );
    expect(cross.changed).toBe(false);
    expect((await attempt(wa, a))?.status).toBe('accepted');
    // tenant A's connection mapping is invisible to tenant B too
    const seen = await inTx(wb, async (tx) => {
      const rows = await sql<{ n: string }>`select count(*)::text n from inbound.connection_location`.execute(
        tx.db,
      );
      return Number(rows.rows[0]?.n);
    });
    expect(seen).toBe(2);
  });
});

describe('M4-07 criterion: per-send counters exist for M6 caps; no cap is enforced here', () => {
  it('a counter per category and outcome is kept with codes only, and ten marketing sends to one person all go out', async () => {
    const w = await newWorld('Clinic Send 29');
    const p = person();
    for (let i = 0; i < 10; i++) {
      const r = req(w, {
        category: 'deferrable',
        content: tmpl('spring_checkup_offer'),
        senderKey: p.wa,
        to: { kind: 'phone', digits: p.digits },
      });
      consent(r, 'marketing');
      ok(await request(w, r));
    }
    await drain();
    await drain();
    expect(w.simA.controls.messages).toHaveLength(10);
    const snap = deps.metrics.snapshot();
    const m = snap.find((x) => x.name === 'messaging_send_total');
    expect(m?.type).toBe('counter');
    const series = m?.series.find(
      (s) => s.labels.includes('=deferrable') && s.labels.includes('outcome=accepted'),
    );
    expect((series?.value ?? 0) >= 10).toBe(true);
    for (const s of m?.series ?? []) expect(s.labels).not.toContain(p.digits);
  });
});

describe('M4-07 criterion: logs, alerts and errors carry no number, text, name or provider id', () => {
  it('a success, a refusal, a failed send and an unknown outcome leave no personal data in logs, alerts, tasks, errors or the attempt row', async () => {
    const w = await newWorld('Clinic Send 30');
    const marker = 'Marker Visit Sentence Zeta';
    const mk = (extra: Partial<Req> = {}) => {
      const r = req(w, { content: { kind: 'text', body: marker }, category: 'reply', ...extra });
      return r;
    };
    const rs = [mk(), mk(), mk()];
    for (const r of rs) await openWindow(w, w.connA, r.senderKey);
    const ids = [];
    for (const r of rs) ids.push(ok(await request(w, r)));
    w.simA.controls.failNextSend('invalid_request');
    await drain();
    w.simA.controls.loseNextSend({ reached: true });
    const more = mk();
    await openWindow(w, w.connA, more.senderKey);
    ids.push(ok(await request(w, more)));
    await drain();
    const refused = req(w, { category: 'deferrable', content: tmpl('spring_checkup_offer') });
    await request(w, refused);
    const ok2 = req(w, { content: tmpl() });
    consent(ok2, 'transactional');
    ids.push(ok(await request(w, ok2)));
    await drain();

    const bodies = [...rs, more, refused, ok2].flatMap((r) => [
      (r.to as { digits: string }).digits,
      r.senderKey,
    ]);
    const pmids = w.simA.controls.messages.map((m) => m.providerMessageId);
    const rows = await Promise.all(ids.map((i) => item(w, i)));
    const everything = [
      logLines.join('\n'),
      JSON.stringify(alerts),
      JSON.stringify(staffTasks),
      JSON.stringify(deps.metrics.snapshot()),
      JSON.stringify(rows.map((x) => x?.last_error_code)),
    ].join('\n');
    for (const secret of [marker, 'Test Person', ...pmids, ...bodies])
      expect(everything).not.toContain(secret);
    // the alert for the unknown outcome exists and carries ids/codes only
    expect(alerts.length).toBeGreaterThanOrEqual(1);
    const stored = await Promise.all(ids.map((i) => attempt(w, i)));
    for (const s of stored) for (const d of bodies) expect(s?.recipient_hash ?? '').not.toContain(d);
  });
});

describe('M4-07: the send work kind declares every field and passes validateKind', () => {
  it('declares pool, priority, ordering key, expiry, pause, retry, lease, timeout and dead-letter owner', async () => {
    const mod = await import('../src/platform/messaging/send.ts');
    const k = mod.sendKind(deps);
    expect(validateKind(k)).toEqual([]);
    expect(k.pool).toBe('a'); // external writes and transactional messaging
    for (const f of [
      'pool',
      'priority',
      'orderingKey',
      'expiry',
      'pause',
      'retry',
      'leaseMs',
      'timeoutMs',
      'deadLetterOwner',
      'handler',
    ]) {
      expect((k as unknown as Record<string, unknown>)[f], f).not.toBeUndefined();
    }
    expect(k.leaseMs).toBeGreaterThan(k.timeoutMs);
    expect(k.name).toBe(sendKindName);
  });
});
