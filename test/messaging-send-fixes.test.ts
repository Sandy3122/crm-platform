// M4-07 fix pass: one test per review/audit finding on the outbound send path (PADR-035, 048, 081 items 4 and 6).
// Written from the decisions, not from the code; every `it` must FAIL on the code as it was reviewed and pass after the
// fix. Real PostgreSQL 18 and the TestClock. Two kinds of ports are used on purpose:
//   * "fake consent" mode: the real outbox, Location map, work queue; consent, staff task and alert are test fakes that
//     record what they were asked (the test-side ports of test/messaging-send.test.ts);
//   * "real consent" mode: the REAL consent port of src/app/send-ports.ts on the REAL contact module (like
//     test/inbound-processing.test.ts and test/erasure.test.ts), only the provider channel is the simulator.
//
// The public interface this file states for the builder (src/platform/messaging/send.ts):
//   SEND_SWEEP_KIND = 'messaging.send_sweep'
//   sendSweepKind(deps) -> WorkKind          the cleanup sweep, registered wherever sendKind(deps) is registered
//   scheduleSendSweep(tx, deps, at?) -> Promise<void>
//                                            enqueues ONE sweep item for the tenant of `tx`, dedupeKey
//                                            `send_sweep:<tenantId>`, not_before `at` (default now + 1 hour); a second
//                                            call while one is ready changes nothing
//   OutboundSend gains `idempotencyKey?: string`; SendResult ok gains `duplicate?: true`; SendRefusal gains
//   `recipient_mismatch`; SendAlert gains `correlationId`.
// Migration: inbound.message_attempt.idempotency_key text null + unique (tenant_id, idempotency_key) where not null.
//
// Synthetic data only: invented names, reserved phone range 97150000xxxx. Time from the TestClock.
// Not covered: the HTTP mapping of the new refusal code (no route yet; when it gets one, a new Problem code trips the
// oasdiff gate in GitHub CI), a crash between the call and the record, the contact-time preference (M4-10).
import { randomBytes } from 'node:crypto';
import { sql } from 'kysely';
import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest';
import { createSendAlert, createSendDeps, registerSendPath } from '../src/app/send-ports.ts';
import {
  addContactPoint,
  type ContactCtx,
  confirmMerge,
  contactErasureKind,
  createContact,
  eraseContact,
  proposeMerge,
  recordConsent,
} from '../src/modules/contact/index.ts';
import { TestClock } from '../src/platform/clock/index.ts';
import { feedSequencerKind } from '../src/platform/feed/index.ts';
import { uuidv7 } from '../src/platform/ids.ts';
import {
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
import { Grants } from '../src/platform/policy/index.ts';
import { fingerprintKeys, placeHold } from '../src/platform/retention/index.ts';
import { provisionTenant } from '../src/platform/tenancy/index.ts';
import { validateKind, WorkerPool, type WorkKind, WorkRegistry } from '../src/platform/work/index.ts';
import { createTestDb, type TestDb } from './support/db.ts';

const HOUR = 3_600_000;
const MIN = 60_000;
const SWEEP = 'messaging.send_sweep';
const clock = new TestClock('2026-11-21T09:00:00Z');

type Tx = Parameters<Parameters<TestDb['db']['withTenant']>[1]>[0];
type Category = 'reply' | 'transactional' | 'deferrable';
interface Req {
  category: Category;
  locationId: string;
  bookingId?: string;
  contactPointId?: string;
  contactId?: string;
  senderKey: string;
  to: ContactRef;
  content: OutboundContent;
  notBefore?: Date;
  dropAfter?: Date;
  correlationId?: string;
  idempotencyKey?: string;
}
type Result = { ok: true; attemptId: string; duplicate?: boolean } | { ok: false; code: string };
interface SendPath {
  requestSend(tx: Tx, req: Req): Promise<Result>;
}
interface SendModule {
  SEND_KIND: string;
  SEND_SWEEP_KIND?: string;
  createSendPath(deps: unknown): SendPath;
  sendKind(deps: unknown): WorkKind;
  sendSweepKind?: (deps: unknown) => WorkKind;
  scheduleSendSweep?: (tx: Tx, deps: unknown, at?: Date) => Promise<void>;
}

// ---- the test-side ports -------------------------------------------------------------------------------------------
const sims = new Map<string, SimulatedChannel>();
const channelCalls: string[] = [];
const consentGrants = new Set<string>();
let useRealConsent = false;
const staffTasks: Record<string, unknown>[] = [];
const alerts: Record<string, unknown>[] = [];
const registry = new WorkRegistry();
const metrics = new MetricsRegistry();
const logger = createLogger({ clock, destination: { write: () => true } as never });
const RECIPIENT_KEY = 'fixes-test-recipient-key-0123456789';

let t: TestDb;
let cleanupPg: Awaited<ReturnType<TestDb['raw']>>;
let mod: SendModule;
let send: SendPath;
let real: ReturnType<typeof createSendDeps>;
let deps: Record<string, unknown>;
let pools: WorkerPool[];
let nextPhone = 3000;
const staff = uuidv7();
const keys = fingerprintKeys(randomBytes(32));
const ALL = new Grants(
  ['locations.view', 'contacts.view', 'retention_hold.view', 'retention.manage', 'health_data.view'].map(
    (permission) => ({ permission, scope: { type: 'tenant' as const } }),
  ),
);

beforeAll(async () => {
  t = await createTestDb();
  cleanupPg = await t.raw('postgres'); // one connection reused by afterEach, not one per test
  registry.register(feedSequencerKind(clock, () => registry));
  registry.register(contactErasureKind(t.db));
  real = createSendDeps({ clock, registry, logger, metrics, recipientKey: RECIPIENT_KEY });
  deps = {
    registry,
    clock,
    metrics,
    logger,
    recipientKey: RECIPIENT_KEY,
    channelFor: (connectionId: string): MessagingChannel => {
      channelCalls.push(connectionId);
      const s = sims.get(connectionId);
      if (!s) throw new Error('unknown connection');
      return s.channel;
    },
    consent: {
      canSend: async (tx: Tx, a: { category: string; senderKey: string; contactPointId?: string }) =>
        useRealConsent
          ? (real.consent.canSend as (tx: Tx, a: unknown) => Promise<boolean>)(tx, a)
          : consentGrants.has(`${a.senderKey}|${a.category}`),
    },
    locations: real.locations,
    outbox: real.outbox,
    earliestSendTime: async (_p: string | undefined, now: Date) => now,
    staffTask: async (_tx: Tx, a: Record<string, unknown>) => {
      staffTasks.push(a);
    },
    alert: (a: Record<string, unknown>) => {
      alerts.push(a);
    },
  };
  mod = (await import('../src/platform/messaging/send.ts')) as unknown as SendModule;
  registry.register(mod.sendKind(deps));
  if (typeof mod.sendSweepKind === 'function') registry.register(mod.sendSweepKind(deps));
  send = mod.createSendPath(deps);
  pools = (['a', 'b', 'c', 'd'] as const).map(
    (pool) => new WorkerPool(t.db, registry, clock, { pool, workerId: `w-fix-${pool}`, concurrency: 4 }),
  );
});
afterAll(async () => {
  await t?.dispose();
});
afterEach(async () => {
  await cleanupPg.query(
    "update platform.work_item set state = 'dropped' where state in ('ready', 'claimed')",
  );
  consentGrants.clear();
  useRealConsent = false;
  channelCalls.length = 0;
  staffTasks.length = 0;
  alerts.length = 0;
});

// ---- fixtures ------------------------------------------------------------------------------------------------------
interface World {
  tenantId: string;
  locA: string;
  locB: string;
  locNone: string;
  connA: string;
  connB: string;
  simA: SimulatedChannel;
  simB: SimulatedChannel;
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
      for (const s of [a.sim, b.sim])
        s.controls.setTemplate({
          providerTemplateId: `tp_${name}`,
          name,
          language: 'en',
          category: meta,
          status: 'APPROVED',
        });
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

/** the contact's key on the connection IS the recipient key: the digits */
const person = () => {
  const digits = `97150000${nextPhone++}`;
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
const openWindow = (w: World, connId: string, wa: string) =>
  inTx(w, (tx) => upsertConversation(tx, connId, wa, clock));
const drain = async () => {
  for (let i = 0; i < 5; i++) {
    let n = 0;
    for (const p of pools) n += (await p.runOnce()).length;
    if (n === 0) return;
  }
};
const msgs = (w: World) => w.simA.controls.messages.length + w.simB.controls.messages.length;

async function attempt(w: World, id: string) {
  return inTx(w, async (tx) => {
    const r = await sql<{
      status: string;
      connection_id: string;
      error_code: string | null;
    }>`select status, connection_id, error_code
         from inbound.message_attempt where id = ${id}`.execute(tx.db);
    return r.rows[0];
  });
}
async function item(w: World, attemptId: string) {
  return inTx(w, async (tx) => {
    const r = await sql<{ state: string; kind: string }>`
      select state, kind from platform.work_item where ref_id = ${attemptId}`.execute(tx.db);
    return r.rows[0];
  });
}
const outboxRows = async (attemptId: string) => {
  const pg = await t.raw('postgres');
  return Number(
    (await pg.query('select count(*)::int n from inbound.message_outbox where attempt_id = $1', [attemptId]))
      .rows[0]?.n,
  );
};
const sweepItems = (w: World) =>
  inTx(w, async (tx) => {
    const r = await sql<{ state: string; dedupe_key: string | null; not_before: Date }>`
      select state, dedupe_key, not_before from platform.work_item where kind = ${SWEEP} order by created_at`.execute(
      tx.db,
    );
    return r.rows;
  });
const readySweeps = async (w: World) => (await sweepItems(w)).filter((x) => x.state === 'ready');
const sendItems = (w: World) =>
  inTx(w, async (tx) => {
    const r = await sql<{ n: string }>`
      select count(*)::text n from platform.work_item where kind = ${mod.SEND_KIND}`.execute(tx.db);
    return Number(r.rows[0]?.n);
  });
const attemptCount = (w: World) =>
  inTx(w, async (tx) =>
    Number(
      (await sql<{ n: string }>`select count(*)::text n from inbound.message_attempt`.execute(tx.db)).rows[0]
        ?.n,
    ),
  );
const needSweep = () => {
  if (typeof mod.sendSweepKind !== 'function' || mod.SEND_SWEEP_KIND !== SWEEP)
    throw new Error('src/platform/messaging/send.ts must export SEND_SWEEP_KIND and sendSweepKind(deps)');
};

// contact-module fixtures (real consent mode)
const cctx = (tx: Tx, actorId = staff): ContactCtx => ({
  tx,
  clock,
  registry,
  actor: { actorType: 'membership', actorId, correlationId: uuidv7() },
  origin: 'user',
});
const crun = <R>(w: World, fn: (c: ContactCtx) => Promise<R>) =>
  t.db.withTenant(w.tenantId, (tx) => fn(cctx(tx)));
async function mkContact(w: World, name: string, phones: string[]) {
  return crun(w, async (c) => {
    const k = await createContact(c, { name, locationId: w.locA });
    const points: string[] = [];
    for (const d of phones)
      points.push((await addContactPoint(c, k.id, { kind: 'phone', value: `+${d}` })).id);
    return { id: k.id, points };
  });
}
const consentRecord = (
  w: World,
  contactId: string,
  pointId: string,
  purpose: 'marketing' | 'transactional',
  kind: 'opt_in' | 'opt_out',
) =>
  crun(w, (c) =>
    recordConsent(c, {
      contactPointId: pointId,
      contactId,
      channel: 'whatsapp',
      purpose,
      kind,
      source: kind === 'opt_out' ? 'reply_stop' : 'form',
    }),
  );

// ====================================================================================================================
describe('finding 1: the recipient is tied to what is checked (recipient_mismatch)', () => {
  it('a phone send whose senderKey is not the digits of `to` is refused recipient_mismatch, nothing written or sent', async () => {
    const w = await newWorld('Fix Mismatch 1');
    const r = req(w);
    consent(r, 'transactional');
    expect(await request(w, { ...r, senderKey: 'someone-else-key' })).toEqual({
      ok: false,
      code: 'recipient_mismatch',
    });
    expect(await attemptCount(w)).toBe(0);
    expect(await sendItems(w)).toBe(0);
    // control: the same request with the matching key goes through (the refusal was the key, nothing else)
    ok(await request(w, r));
    await drain();
    expect(msgs(w)).toBe(1);
  });

  it('a mismatch is refused even when consent exists for the other key and the checks would pass', async () => {
    const w = await newWorld('Fix Mismatch 2');
    const mine = req(w);
    const other = person();
    consent(mine, 'transactional');
    consentGrants.add(`${other.wa}|transactional`);
    // `to` is mine, the checked key is somebody else's, who HAS consent
    expect(await request(w, { ...mine, senderKey: other.wa })).toEqual({
      ok: false,
      code: 'recipient_mismatch',
    });
    expect(msgs(w)).toBe(0);
  });

  it('a provider_user recipient must use the provider id as its key', async () => {
    const w = await newWorld('Fix Mismatch 3');
    const base = req(w, { to: { kind: 'provider_user', id: 'pu_fixes_0001' }, senderKey: 'pu_fixes_0001' });
    consent(base, 'transactional');
    ok(await request(w, base));
    expect(await request(w, { ...base, senderKey: 'pu_fixes_9999' })).toEqual({
      ok: false,
      code: 'recipient_mismatch',
    });
    // the digits of some phone are not a provider id either
    expect(await request(w, { ...base, senderKey: person().digits })).toEqual({
      ok: false,
      code: 'recipient_mismatch',
    });
  });

  it('real consent: a Contact with two WhatsApp points, opted in on P1 only: a marketing send to P2 is consent_missing, to P1 passes', async () => {
    useRealConsent = true;
    const w = await newWorld('Fix Mismatch 4');
    const d1 = person().digits;
    const d2 = person().digits;
    const k = await mkContact(w, 'Fixture Two Points', [d1, d2]);
    const [p1, p2] = k.points as [string, string];
    await consentRecord(w, k.id, p1, 'marketing', 'opt_in');
    const to2 = req(w, {
      category: 'deferrable',
      content: tmpl('spring_checkup_offer'),
      contactId: k.id,
      senderKey: d2,
      to: { kind: 'phone', digits: d2 },
    });
    expect(await request(w, to2)).toEqual({ ok: false, code: 'consent_missing' });
    expect(await attemptCount(w)).toBe(0);
    const to1 = { ...to2, senderKey: d1, to: { kind: 'phone', digits: d1 } as ContactRef };
    ok(await request(w, to1));
    await drain();
    expect(msgs(w)).toBe(1);
    // by point id: P2 alone is not opted in; P1 is
    const byPoint2 = { ...to2, contactId: undefined, contactPointId: p2 };
    expect(await request(w, byPoint2)).toEqual({ ok: false, code: 'consent_missing' });
    ok(await request(w, { ...to1, contactId: undefined, contactPointId: p1 }));
  });

  it('real consent: a contactPointId whose number differs from `to` is recipient_mismatch (with and without a contactId)', async () => {
    useRealConsent = true;
    const w = await newWorld('Fix Mismatch 5');
    const d1 = person().digits;
    const d2 = person().digits;
    const k = await mkContact(w, 'Fixture Pointed', [d1, d2]);
    const [p1] = k.points as [string, string];
    await consentRecord(w, k.id, p1, 'marketing', 'opt_in');
    const base = req(w, {
      category: 'deferrable',
      content: tmpl('spring_checkup_offer'),
      senderKey: d2,
      to: { kind: 'phone', digits: d2 },
    });
    // P1 is opted in, the number being messaged is P2's
    expect(await request(w, { ...base, contactPointId: p1 })).toEqual({
      ok: false,
      code: 'recipient_mismatch',
    });
    expect(await request(w, { ...base, contactPointId: p1, contactId: k.id })).toEqual({
      ok: false,
      code: 'recipient_mismatch',
    });
    expect(await attemptCount(w)).toBe(0);
    // control: the matching point and number pass
    ok(await request(w, { ...base, senderKey: d1, to: { kind: 'phone', digits: d1 }, contactPointId: p1 }));
  });
});

// ====================================================================================================================
describe('finding 2: run-time failures are not silent and leave nothing behind', () => {
  type Reason = 'no_connection' | 'template_not_sendable' | 'payload_incomplete';
  async function queued(w: World, category: Category, reason: Reason) {
    let r: Req;
    if (category === 'transactional') {
      r = req(w);
      consent(r, 'transactional');
    } else if (category === 'deferrable') {
      r = req(w, { category, content: tmpl('spring_checkup_offer') });
      consent(r, 'marketing');
    } else {
      r = req(w, { category, content: reason === 'template_not_sendable' ? tmpl() : text() });
      consent(r, 'transactional'); // a template reply needs the transactional answer (finding 3)
      await openWindow(w, w.connA, r.senderKey);
    }
    const a = ok(await request(w, r));
    const pg = await t.raw('postgres');
    if (reason === 'no_connection')
      await pg.query("update inbound.whatsapp_connection set status = 'removed' where id = $1", [w.connA]);
    else if (reason === 'template_not_sendable')
      await inTx(w, (tx) =>
        updateTemplateStatus(
          tx,
          category === 'deferrable' ? w.templates.promo : w.templates.reminder,
          'PAUSED',
          clock,
        ),
      );
    else
      await pg.query(
        "update inbound.message_outbox set payload = payload - 'senderKey' where attempt_id = $1",
        [a],
      );
    return a;
  }
  const cases: [Category, Reason][] = [
    ['transactional', 'no_connection'],
    ['transactional', 'template_not_sendable'],
    ['transactional', 'payload_incomplete'],
    ['deferrable', 'no_connection'],
    ['deferrable', 'template_not_sendable'],
    ['deferrable', 'payload_incomplete'],
    ['reply', 'no_connection'],
    ['reply', 'template_not_sendable'],
    ['reply', 'payload_incomplete'],
  ];
  for (const [category, reason] of cases) {
    const task = category === 'transactional' ? 'one staff task and one alert' : 'an alert and no staff task';
    it(`${category} send ended at run time by ${reason}: attempt failed, ${task}, outbox row deleted, nothing sent`, async () => {
      const w = await newWorld(`Fix Runtime ${category} ${reason}`.slice(0, 40));
      const a = await queued(w, category, reason);
      expect(await outboxRows(a)).toBe(1);
      await drain();
      expect(msgs(w)).toBe(0);
      const row = await attempt(w, a);
      expect(row?.status).toBe('failed');
      expect(row?.error_code).toBe(reason);
      expect(alerts).toHaveLength(1);
      expect(alerts[0]?.attemptId).toBe(a);
      expect(staffTasks).toHaveLength(category === 'transactional' ? 1 : 0);
      if (category === 'transactional') expect(staffTasks[0]?.attemptId).toBe(a);
      expect(await outboxRows(a)).toBe(0);
    });
  }
});

// ====================================================================================================================
describe('finding 2b: the cleanup sweep (messaging.send_sweep)', () => {
  /** one hour and a minute at a time, until `done` holds (at most `max` hours): the sweep is hourly */
  async function hours(done: () => Promise<boolean>, max = 4) {
    for (let i = 0; i < max; i++) {
      clock.advance(HOUR + MIN);
      await drain();
      if (await done()) return;
    }
  }
  const failedExpired = (w: World, id: string) => async () => (await attempt(w, id))?.status === 'failed';

  it('the sweep kind is registered with sendKind, declares every field and passes validateKind', () => {
    needSweep();
    const k = registry.get(SWEEP);
    expect(validateKind(k)).toEqual([]);
    expect(k.name).toBe('messaging.send_sweep');
    expect(k.leaseMs).toBeGreaterThan(k.timeoutMs);
  });

  it('requestSend arms one sweep item per tenant with dedupeKey send_sweep:<tenantId>, however many sends follow', async () => {
    needSweep();
    const w = await newWorld('Fix Sweep Arm 1');
    const other = await newWorld('Fix Sweep Arm 2');
    for (let i = 0; i < 3; i++) {
      const r = req(w);
      consent(r, 'transactional');
      ok(await request(w, r));
    }
    const ro = req(other);
    consent(ro, 'transactional');
    ok(await request(other, ro));
    const mine = await readySweeps(w);
    expect(mine).toHaveLength(1);
    expect(mine[0]?.dedupe_key).toBe(`send_sweep:${w.tenantId}`);
    const theirs = await readySweeps(other);
    expect(theirs).toHaveLength(1);
    expect(theirs[0]?.dedupe_key).toBe(`send_sweep:${other.tenantId}`);
    // hourly: the first run is about an hour away
    const wait = (mine[0]?.not_before.getTime() ?? 0) - clock.now().getTime();
    expect(wait).toBeGreaterThanOrEqual(50 * MIN);
    expect(wait).toBeLessThanOrEqual(70 * MIN);
  });

  it('scheduleSendSweep is idempotent while one is ready', async () => {
    needSweep();
    const w = await newWorld('Fix Sweep Arm 3');
    const schedule = mod.scheduleSendSweep;
    if (!schedule) throw new Error('send.ts must export scheduleSendSweep(tx, deps, at?)');
    await inTx(w, async (tx) => {
      await schedule(tx, deps);
      await schedule(tx, deps);
    });
    expect(await readySweeps(w)).toHaveLength(1);
  });

  it('an item dropped at drop_after before it ran leaves the attempt failed `expired`, the outbox row gone, a staff task for a transactional one only', async () => {
    needSweep();
    const w = await newWorld('Fix Sweep Drop');
    const tr = req(w, { dropAfter: new Date(clock.now().getTime() + HOUR) });
    consent(tr, 'transactional');
    const mk = req(w, {
      category: 'deferrable',
      content: tmpl('spring_checkup_offer'),
      notBefore: new Date(clock.now().getTime() + 30 * MIN),
      dropAfter: new Date(clock.now().getTime() + HOUR),
    });
    consent(mk, 'marketing');
    // both are made impossible to run before drop_after: the pool is not asked until the time has passed
    const a = ok(await request(w, tr));
    const b = ok(await request(w, mk));
    expect(await outboxRows(a)).toBe(1);
    clock.advance(HOUR + MIN); // past drop_after: the pool drops both items without running the handler
    await hours(async () => (await failedExpired(w, a)()) && (await failedExpired(w, b)()), 3);
    expect(msgs(w)).toBe(0);
    expect((await item(w, a))?.state).toBe('dropped');
    for (const id of [a, b]) {
      const row = await attempt(w, id);
      expect(row?.status).toBe('failed');
      expect(row?.error_code).toBe('expired');
      expect(await outboxRows(id)).toBe(0);
    }
    expect(staffTasks.map((x) => x.attemptId)).toEqual([a]);
  });

  it('a dead-lettered item (five retryable refusals in a row) is cleaned the same way', async () => {
    needSweep();
    const w = await newWorld('Fix Sweep Dead 1');
    const r = req(w);
    consent(r, 'transactional');
    const a = ok(await request(w, r));
    for (let i = 0; i < 5; i++) {
      w.simA.controls.failNextSend('unavailable');
      await drain();
      clock.advance(20 * MIN);
    }
    expect((await item(w, a))?.state).toBe('dead');
    await hours(failedExpired(w, a));
    const row = await attempt(w, a);
    expect(row?.status).toBe('failed');
    expect(row?.error_code).toBe('expired');
    expect(await outboxRows(a)).toBe(0);
    expect(staffTasks.map((x) => x.attemptId)).toEqual([a]);
    expect(msgs(w)).toBe(0);
  });

  it('a dead-lettered item after a thrown port error (outbox_missing) is cleaned the same way; a marketing one raises no staff task', async () => {
    needSweep();
    const w = await newWorld('Fix Sweep Dead 2');
    const r = req(w, { category: 'deferrable', content: tmpl('spring_checkup_offer') });
    consent(r, 'marketing');
    const a = ok(await request(w, r));
    const pg = await t.raw('postgres');
    await pg.query('delete from inbound.message_outbox where attempt_id = $1', [a]);
    for (let i = 0; i < 6; i++) {
      await drain();
      clock.advance(20 * MIN);
    }
    expect((await item(w, a))?.state).toBe('dead');
    await hours(failedExpired(w, a));
    const row = await attempt(w, a);
    expect(row?.status).toBe('failed');
    expect(row?.error_code).toBe('expired');
    expect(staffTasks).toHaveLength(0);
  });

  it('an attempt whose work item is gone and that is older than drop_after + 1 hour is also expired', async () => {
    needSweep();
    const w = await newWorld('Fix Sweep Grace');
    const r = req(w, { dropAfter: new Date(clock.now().getTime() + HOUR) });
    consent(r, 'transactional');
    const a = ok(await request(w, r));
    const pg = await t.raw('postgres');
    await pg.query('delete from platform.work_item where ref_id = $1', [a]);
    await hours(failedExpired(w, a), 4);
    expect((await attempt(w, a))?.error_code).toBe('expired');
    expect(await outboxRows(a)).toBe(0);
  });

  it('negative: the sweep never touches an attempt that is pending, accepted or outcome_unknown, nor a queued one with a live item', async () => {
    needSweep();
    const w = await newWorld('Fix Sweep Never');
    const pg = await t.raw('postgres');
    const mkAttempt = async () => {
      const r = req(w);
      consent(r, 'transactional');
      return ok(await request(w, r));
    };
    const pending = await mkAttempt();
    const accepted = await mkAttempt();
    const unknown = await mkAttempt();
    const live = await mkAttempt();
    await pg.query("update inbound.message_attempt set status = 'pending' where id = $1", [pending]);
    await pg.query("update inbound.message_attempt set status = 'accepted' where id = $1", [accepted]);
    await pg.query("update inbound.message_attempt set status = 'outcome_unknown' where id = $1", [unknown]);
    // the three non-queued ones have dead or dropped items; the live one keeps a ready item far in the future
    await pg.query("update platform.work_item set state = 'dead' where ref_id = any($1::uuid[])", [
      [pending, accepted, unknown],
    ]);
    await pg.query('update platform.work_item set not_before = $2, drop_after = $3 where ref_id = $1', [
      live,
      new Date(clock.now().getTime() + 30 * HOUR),
      new Date(clock.now().getTime() + 40 * HOUR),
    ]);
    for (let i = 0; i < 4; i++) {
      clock.advance(HOUR + MIN);
      await drain();
    }
    const ranSweeps = (await sweepItems(w)).filter((x) => x.state === 'done');
    expect(ranSweeps.length).toBeGreaterThanOrEqual(1); // the sweep did run, so "untouched" means something
    expect((await attempt(w, pending))?.status).toBe('pending');
    expect((await attempt(w, accepted))?.status).toBe('accepted');
    expect((await attempt(w, unknown))?.status).toBe('outcome_unknown');
    expect((await attempt(w, live))?.status).toBe('queued');
    expect((await item(w, live))?.state).toBe('ready');
    expect(staffTasks).toHaveLength(0);
  });

  it('the chain re-arms while a queued attempt remains and ends when none is queued or pending', async () => {
    needSweep();
    const w = await newWorld('Fix Sweep Chain');
    const r = req(w, {
      category: 'deferrable',
      content: tmpl('spring_checkup_offer'),
      notBefore: new Date(clock.now().getTime() + 3 * HOUR),
      dropAfter: new Date(clock.now().getTime() + 48 * HOUR),
    });
    consent(r, 'marketing');
    const a = ok(await request(w, r));
    clock.advance(HOUR + MIN);
    await drain();
    expect((await attempt(w, a))?.status).toBe('queued');
    const rearmed = await readySweeps(w);
    expect(rearmed).toHaveLength(1);
    const wait = (rearmed[0]?.not_before.getTime() ?? 0) - clock.now().getTime();
    expect(wait).toBeGreaterThanOrEqual(50 * MIN);
    expect(wait).toBeLessThanOrEqual(70 * MIN);
    // the send goes out at +3h; a sweep or two later the chain has ended and no sweep item is left ready
    for (let i = 0; i < 4 && (await readySweeps(w)).length > 0; i++) {
      clock.advance(HOUR + MIN);
      await drain();
    }
    expect(msgs(w)).toBe(1);
    expect((await attempt(w, a))?.status).toBe('accepted');
    expect(await readySweeps(w)).toHaveLength(0);
    // and a new send starts the chain again
    const r2 = req(w);
    consent(r2, 'transactional');
    ok(await request(w, r2));
    expect(await readySweeps(w)).toHaveLength(1);
  });
});

// ====================================================================================================================
describe('finding 3: a reply with a template gets the same consent and opt-out checks as a transactional send', () => {
  it('a reply with a template and no transactional consent is refused consent_missing; with it, and a reply with text, pass', async () => {
    const w = await newWorld('Fix Reply 1');
    const r = req(w, { category: 'reply', content: tmpl() });
    await openWindow(w, w.connA, r.senderKey);
    expect(await request(w, r)).toEqual({ ok: false, code: 'consent_missing' });
    expect(await attemptCount(w)).toBe(0);
    consent(r, 'transactional');
    ok(await request(w, r));
    // unchanged: a reply with free text inside the window needs no consent
    const free = req(w, { category: 'reply', content: text() });
    await openWindow(w, w.connA, free.senderKey);
    ok(await request(w, free));
    await drain();
    expect(msgs(w)).toBe(2);
  });

  it('a reply with a marketing-category template in an opted-out Conversation is refused opted_out, even with consent', async () => {
    const w = await newWorld('Fix Reply 2');
    const r = req(w, { category: 'reply', content: tmpl('spring_checkup_offer') });
    consent(r, 'marketing');
    consent(r, 'transactional');
    await openWindow(w, w.connA, r.senderKey);
    await inTx(w, (tx) => optOut(tx, w.connA, r.senderKey, clock));
    expect(await request(w, r)).toEqual({ ok: false, code: 'opted_out' });
    expect(await attemptCount(w)).toBe(0);
  });

  it('a reply with a template is re-checked when it runs: consent withdrawn before the run drops it', async () => {
    const w = await newWorld('Fix Reply 3');
    const r = req(w, { category: 'reply', content: tmpl() });
    await openWindow(w, w.connA, r.senderKey);
    consent(r, 'transactional');
    const a = ok(await request(w, r));
    consentGrants.clear();
    await drain();
    expect(msgs(w)).toBe(0);
    expect((await attempt(w, a))?.status).toBe('failed');
  });
});

// ====================================================================================================================
describe('finding 4: a marketing opt-out (STOP) blocks marketing only; transactional and replies still go (PADR-048)', () => {
  async function stopped(label: string) {
    useRealConsent = true;
    const w = await newWorld(label);
    const d = person().digits;
    const k = await mkContact(w, 'Fixture After Stop', [d]);
    const point = k.points[0] as string;
    await consentRecord(w, k.id, point, 'marketing', 'opt_in');
    await openWindow(w, w.connA, d);
    // what M4-05 records for STOP: the Conversation flag and a point-level marketing opt-out record
    await inTx(w, (tx) => optOut(tx, w.connA, d, clock));
    await consentRecord(w, k.id, point, 'marketing', 'opt_out');
    const base = (over: Partial<Req>): Req => ({
      category: 'transactional',
      locationId: w.locA,
      senderKey: d,
      to: { kind: 'phone', digits: d },
      content: tmpl(),
      contactId: k.id,
      contactPointId: point,
      ...over,
    });
    return { w, d, k, point, base };
  }

  it('after STOP a marketing send is refused opted_out', async () => {
    const { w, base } = await stopped('Fix Stop 1');
    expect(await request(w, base({ category: 'deferrable', content: tmpl('spring_checkup_offer') }))).toEqual(
      {
        ok: false,
        code: 'opted_out',
      },
    );
  });

  it('after STOP a transactional reminder and a reply with a template are still sent', async () => {
    const { w, base } = await stopped('Fix Stop 2');
    const a = ok(await request(w, base({})));
    const b = ok(await request(w, base({ category: 'reply' })));
    await drain();
    expect((await attempt(w, a))?.status).toBe('accepted');
    expect((await attempt(w, b))?.status).toBe('accepted');
    expect(msgs(w)).toBe(2);
  });

  it('a reminder queued before STOP is still sent when it runs', async () => {
    useRealConsent = true;
    const w = await newWorld('Fix Stop 3');
    const d = person().digits;
    const k = await mkContact(w, 'Fixture Before Stop', [d]);
    const point = k.points[0] as string;
    await openWindow(w, w.connA, d);
    const a = ok(
      await request(w, {
        category: 'transactional',
        locationId: w.locA,
        senderKey: d,
        to: { kind: 'phone', digits: d },
        content: tmpl(),
        contactId: k.id,
        contactPointId: point,
      }),
    );
    await inTx(w, (tx) => optOut(tx, w.connA, d, clock));
    await consentRecord(w, k.id, point, 'marketing', 'opt_out');
    await drain();
    expect((await attempt(w, a))?.status).toBe('accepted');
    expect(msgs(w)).toBe(1);
  });

  it('negative: an explicit transactional opt-out record on the contact point refuses a transactional send and a template reply', async () => {
    const { w, k, point, base } = await stopped('Fix Stop 4');
    ok(await request(w, base({}))); // allowed before the explicit transactional opt-out
    await consentRecord(w, k.id, point, 'transactional', 'opt_out');
    for (const category of ['transactional', 'reply'] as const) {
      const r = await request(w, base({ category }));
      expect(r.ok).toBe(false);
      expect(['consent_missing', 'opted_out']).toContain((r as { code: string }).code);
    }
  });
});

// ====================================================================================================================
describe('finding 5: erased, merged and held Contacts get nothing', () => {
  async function contactSend(w: World, k: { id: string; points: string[] }, d: string, category: Category) {
    const r: Req = {
      category,
      locationId: w.locA,
      senderKey: d,
      to: { kind: 'phone', digits: d },
      content:
        category === 'reply' ? text() : category === 'deferrable' ? tmpl('spring_checkup_offer') : tmpl(),
      contactId: k.id,
      contactPointId: k.points[0] as string,
    };
    if (category === 'reply') await openWindow(w, w.connA, d);
    return ok(await request(w, r));
  }
  async function dropped(w: World, a: string) {
    await drain();
    expect(msgs(w)).toBe(0);
    expect((await attempt(w, a))?.status).toBe('failed');
    expect((await item(w, a))?.state).toBe('dropped');
    expect(await outboxRows(a)).toBe(0);
  }
  async function activeControl(w: World, category: 'transactional' | 'deferrable') {
    const d = person().digits;
    const k = await mkContact(w, `Fixture Active ${category}`, [d]);
    await consentRecord(w, k.id, k.points[0] as string, 'marketing', 'opt_in');
    const before = msgs(w);
    await contactSend(w, k, d, category);
    await drain();
    expect(msgs(w)).toBe(before + 1);
  }

  for (const category of ['transactional', 'deferrable', 'reply'] as const) {
    it(`${category}: a message queued for a Contact who is then erased is dropped when it runs, nothing sent; an active Contact still gets theirs`, async () => {
      useRealConsent = true;
      const w = await newWorld(`Fix Erase ${category}`);
      const d = person().digits;
      const k = await mkContact(w, 'Fixture Erased Person', [d]);
      await consentRecord(w, k.id, k.points[0] as string, 'marketing', 'opt_in');
      const a = await contactSend(w, k, d, category);
      await crun(w, (c) => eraseContact(c, k.id, { keys, grants: ALL }));
      await dropped(w, a);
      // the erased person's attempt row keeps the keyed hash only: the number is not in it
      const pg = await t.raw('postgres');
      const hit = await pg.query(
        'select count(*)::int n from inbound.message_attempt where recipient_hash like $1',
        [`%${d}%`],
      );
      expect(hit.rows[0]?.n).toBe(0);
      if (category !== 'reply') await activeControl(w, category);
    });
  }

  it('a transactional reminder queued for a Contact who is then merged away is dropped when it runs', async () => {
    useRealConsent = true;
    const w = await newWorld('Fix Merge Away');
    const d = person().digits;
    const loser = await mkContact(w, 'Fixture Duplicate', [d]);
    const survivor = await mkContact(w, 'Fixture Survivor', []);
    const a = await contactSend(w, loser, d, 'transactional');
    const p = await crun(w, (c) => proposeMerge(c, { loserId: loser.id, survivorId: survivor.id }));
    await t.db.withTenant(w.tenantId, (tx) => confirmMerge(cctx(tx, uuidv7()), p.id));
    await dropped(w, a);
  });

  it('a transactional reminder and a reply for a Contact who is then placed on a retention hold are dropped when they run', async () => {
    useRealConsent = true;
    const w = await newWorld('Fix Hold');
    const d = person().digits;
    const k = await mkContact(w, 'Fixture Held Person', [d]);
    const tr = await contactSend(w, k, d, 'transactional');
    const re = await contactSend(w, k, d, 'reply');
    await t.db.withTenant(w.tenantId, (tx) =>
      placeHold(
        { tx, clock, actor: { actorType: 'membership', actorId: staff, correlationId: uuidv7() } },
        { entityType: 'contact', recordId: k.id, reason: 'dispute', reviewOn: '2026-12-31' },
      ),
    );
    await dropped(w, tr);
    expect((await attempt(w, re))?.status).toBe('failed');
    expect(await outboxRows(re)).toBe(0);
    expect(msgs(w)).toBe(0);
  });
});

// ====================================================================================================================
describe('finding 6: a duplicate requestSend (idempotencyKey) returns the same attempt and sends once', () => {
  it('the same key twice: same attemptId with duplicate:true, one attempt, one work item, one message even when both are run', async () => {
    const w = await newWorld('Fix Idem 1');
    const r = req(w, { idempotencyKey: 'reminder-booking-0001' });
    consent(r, 'transactional');
    const first = await request(w, r);
    const a = ok(first);
    expect(await request(w, r)).toEqual({ ok: true, attemptId: a, duplicate: true });
    expect(await attemptCount(w)).toBe(1);
    expect(await sendItems(w)).toBe(1);
    await drain();
    await drain();
    expect(msgs(w)).toBe(1);
  });

  it('two different keys send two messages', async () => {
    const w = await newWorld('Fix Idem 2');
    const r = req(w);
    consent(r, 'transactional');
    const a = ok(await request(w, { ...r, idempotencyKey: 'key-one' }));
    const b = ok(await request(w, { ...r, idempotencyKey: 'key-two' }));
    expect(a).not.toBe(b);
    await drain();
    expect(msgs(w)).toBe(2);
  });

  it('no key: two calls are two sends (the key is optional and changes nothing without it)', async () => {
    const w = await newWorld('Fix Idem 3');
    const r = req(w);
    consent(r, 'transactional');
    expect(ok(await request(w, r))).not.toBe(ok(await request(w, r)));
  });

  it('the same key in another tenant is independent', async () => {
    const wa = await newWorld('Fix Idem 4a');
    const wb = await newWorld('Fix Idem 4b');
    const ra = req(wa, { idempotencyKey: 'shared-key' });
    const rb = req(wb, { idempotencyKey: 'shared-key' });
    consent(ra, 'transactional');
    consent(rb, 'transactional');
    const a = await request(wa, ra);
    const b = await request(wb, rb);
    expect(a).toEqual({ ok: true, attemptId: ok(a) });
    expect(b).toEqual({ ok: true, attemptId: ok(b) });
    expect(ok(a)).not.toBe(ok(b));
    await drain();
    expect(msgs(wa)).toBe(1);
    expect(msgs(wb)).toBe(1);
  });

  it('really concurrent duplicates (repeated): both callers get the same attempt, exactly one is flagged duplicate, one message goes out', async () => {
    const w = await newWorld('Fix Idem 5');
    for (let i = 0; i < 5; i++) {
      const r = req(w, { idempotencyKey: `concurrent-${i}` });
      consent(r, 'transactional');
      const [x, y] = await Promise.all([request(w, r), request(w, r)]);
      expect(ok(x)).toBe(ok(y));
      expect([x, y].filter((z) => z.ok && z.duplicate === true)).toHaveLength(1);
    }
    expect(await attemptCount(w)).toBe(5);
    expect(await sendItems(w)).toBe(5);
    await drain();
    await drain();
    expect(msgs(w)).toBe(5);
  });

  it('the column is nullable text with a unique index that includes tenant_id and only covers non-null keys', async () => {
    const pg = await t.raw('postgres');
    const col = await pg.query(
      "select is_nullable, data_type from information_schema.columns where table_schema = 'inbound' and table_name = 'message_attempt' and column_name = 'idempotency_key'",
    );
    expect(col.rows).toEqual([{ is_nullable: 'YES', data_type: 'text' }]);
    const idx = await pg.query(
      "select indexdef from pg_indexes where schemaname = 'inbound' and tablename = 'message_attempt' and indexdef ilike '%idempotency_key%'",
    );
    expect(idx.rows).toHaveLength(1);
    const def = String(idx.rows[0]?.indexdef);
    expect(def).toMatch(/UNIQUE/i);
    expect(def).toMatch(/\(tenant_id, idempotency_key\)/);
    expect(def).toMatch(/WHERE .*idempotency_key IS NOT NULL/i);
  });
});

// ====================================================================================================================
describe('A1 for the M4 messaging tables', () => {
  type Pg = Awaited<ReturnType<TestDb['raw']>>;
  async function asTenant<R>(tenantId: string, fn: (c: Pg) => Promise<R>): Promise<R> {
    const c = await t.raw('crm_app');
    await c.query('begin');
    try {
      await c.query("select pg_catalog.set_config('app.tenant_id', $1, true)", [tenantId]);
      return await fn(c);
    } finally {
      await c.query('rollback').catch(() => undefined);
    }
  }
  let A: World;
  let B: World;
  let aAttempt: string;
  let bAttempt: string;
  beforeAll(async () => {
    A = await newWorld('Fix A1 tenant A');
    B = await newWorld('Fix A1 tenant B');
    const ra = req(A);
    const rb = req(B);
    consent(ra, 'transactional');
    consent(rb, 'transactional');
    aAttempt = ok(await request(A, ra)); // left queued: attempt row and outbox row both exist
    bAttempt = ok(await request(B, rb));
  });
  const tables = ['inbound.message_attempt', 'inbound.message_outbox', 'inbound.connection_location'];

  it("tenant B selects none of tenant A's rows in any of the three tables, and sees its own (through the app and a raw crm_app connection)", async () => {
    for (const tn of tables) {
      const countFor = (w: World) =>
        inTx(w, async (tx) =>
          Number(
            (await sql<{ n: string }>`select count(*)::text n from ${sql.table(tn)}`.execute(tx.db)).rows[0]
              ?.n,
          ),
        );
      const expected = tn === 'inbound.connection_location' ? 2 : 1;
      expect(await countFor(A), tn).toBe(expected);
      expect(await countFor(B), tn).toBe(expected);
      const rawB = await asTenant(B.tenantId, async (c) => (await c.query(`select * from ${tn}`)).rows);
      expect(rawB, tn).toHaveLength(expected);
      for (const row of rawB) expect(row.tenant_id).toBe(B.tenantId);
    }
    expect(await attempt(B, aAttempt)).toBeUndefined();
    expect((await attempt(B, bAttempt))?.status).toBe('queued');
    const rawOutbox = await asTenant(
      B.tenantId,
      async (c) =>
        (await c.query('select attempt_id from inbound.message_outbox where attempt_id = $1', [aAttempt]))
          .rows,
    );
    expect(rawOutbox).toEqual([]);
  });

  it("tenant B cannot insert a row naming tenant A's connection or Location (composite foreign keys); its own are accepted", async () => {
    const ins = (c: Pg, conn: string, loc: string) =>
      c.query('insert into inbound.connection_location (connection_id, location_id) values ($1, $2)', [
        conn,
        loc,
      ]);
    await expect(asTenant(B.tenantId, (c) => ins(c, A.connA, B.locNone))).rejects.toThrow(
      /foreign key|violates/,
    );
    await expect(asTenant(B.tenantId, (c) => ins(c, B.connA, A.locNone))).rejects.toThrow(
      /foreign key|violates/,
    );
    await expect(asTenant(B.tenantId, (c) => ins(c, B.connA, B.locNone))).resolves.toBeDefined();
    const insAttempt = (c: Pg, conn: string) =>
      c.query(
        `insert into inbound.message_attempt (id, connection_id, category, recipient_hash, created_at, updated_at)
         values ($1, $2, 'transactional', repeat('a', 32), now(), now())`,
        [uuidv7(), conn],
      );
    await expect(asTenant(B.tenantId, (c) => insAttempt(c, A.connA))).rejects.toThrow(/foreign key|violates/);
    await expect(asTenant(B.tenantId, (c) => insAttempt(c, B.connA))).resolves.toBeDefined();
    // a row for tenant A written under tenant B's context is refused by the policy, not stored
    await expect(
      asTenant(B.tenantId, (c) =>
        c.query(
          `insert into inbound.connection_location (tenant_id, connection_id, location_id) values ($1, $2, $3)`,
          [A.tenantId, A.connA, A.locNone],
        ),
      ),
    ).rejects.toThrow();
  });

  it("tenant B cannot update or delete tenant A's rows; its own can be updated; A's rows are unchanged afterwards", async () => {
    const upd = await asTenant(B.tenantId, (c) =>
      c.query("update inbound.message_attempt set status = 'failed' where id = $1", [aAttempt]),
    );
    expect(upd.rowCount).toBe(0);
    const delOutbox = await asTenant(B.tenantId, (c) =>
      c.query('delete from inbound.message_outbox where attempt_id = $1', [aAttempt]),
    );
    expect(delOutbox.rowCount).toBe(0);
    // connection_location: crm_app has no update or delete at all, so it is refused for both tenants
    await expect(
      asTenant(B.tenantId, (c) =>
        c.query('delete from inbound.connection_location where location_id = $1', [A.locA]),
      ),
    ).rejects.toThrow(/permission denied|0/);
    await expect(
      asTenant(B.tenantId, (c) =>
        c.query('update inbound.connection_location set location_id = location_id'),
      ),
    ).rejects.toThrow(/permission denied/);
    // control: B's own attempt can be updated
    const own = await asTenant(B.tenantId, (c) =>
      c.query("update inbound.message_attempt set status = 'failed' where id = $1", [bAttempt]),
    );
    expect(own.rowCount).toBe(1);
    expect((await attempt(A, aAttempt))?.status).toBe('queued');
    expect(await outboxRows(aAttempt)).toBe(1);
    expect(
      await inTx(
        A,
        async (tx) => (await sql`select 1 from inbound.connection_location`.execute(tx.db)).rows.length,
      ),
    ).toBe(2);
  });

  it('connection_id of an attempt is not updatable by crm_app, even in its own tenant; status still is', async () => {
    await expect(
      asTenant(A.tenantId, (c) =>
        c.query('update inbound.message_attempt set connection_id = $2 where id = $1', [aAttempt, A.connB]),
      ),
    ).rejects.toThrow(/permission denied/);
    const okUpdate = await asTenant(A.tenantId, (c) =>
      c.query("update inbound.message_attempt set status = 'failed' where id = $1", [aAttempt]),
    );
    expect(okUpdate.rowCount).toBe(1);
  });
});

// ====================================================================================================================
describe('finding 8: fail closed in production', () => {
  const opts = () => ({ clock, logger, metrics: new MetricsRegistry() });
  const stubRuntime = () => ({ registry: new WorkRegistry(), messaging: {} }) as never;
  async function withEnv<R>(nodeEnv: string, fn: () => R | Promise<R>): Promise<R> {
    const prev = process.env.NODE_ENV;
    const prevKey = process.env.CRM_ERASURE_FINGERPRINT_KEY;
    process.env.NODE_ENV = nodeEnv;
    delete process.env.CRM_ERASURE_FINGERPRINT_KEY;
    try {
      return await fn();
    } finally {
      process.env.NODE_ENV = prev;
      if (prevKey !== undefined) process.env.CRM_ERASURE_FINGERPRINT_KEY = prevKey;
    }
  }

  it('registerSendPath with NODE_ENV production and no recipient key throws at wiring time and registers nothing', async () => {
    const rt = stubRuntime() as unknown as { registry: WorkRegistry; messaging: { send?: unknown } };
    await withEnv('production', () => {
      expect(() => registerSendPath(rt as never, opts())).toThrow();
    });
    expect(rt.messaging.send).toBeUndefined();
    expect(() => rt.registry.get(mod.SEND_KIND)).toThrow();
  });

  it('production with a recipient key works (the refusal was the missing key)', async () => {
    const rt = stubRuntime() as unknown as { registry: WorkRegistry; messaging: { send?: unknown } };
    await withEnv('production', () => {
      registerSendPath(rt as never, { ...opts(), recipientKey: RECIPIENT_KEY });
    });
    expect(rt.messaging.send).toBeDefined();
    expect(rt.registry.get(mod.SEND_KIND).name).toBe(mod.SEND_KIND);
  });

  it('development and test work with the random fallback, and the sweep kind is registered next to the send kind', async () => {
    for (const env of ['development', 'test']) {
      const rt = stubRuntime() as unknown as { registry: WorkRegistry; messaging: { send?: unknown } };
      await withEnv(env, () => {
        registerSendPath(rt as never, opts());
      });
      expect(rt.messaging.send, env).toBeDefined();
      expect(rt.registry.get(mod.SEND_KIND).name).toBe(mod.SEND_KIND);
      expect(rt.registry.get(SWEEP).name).toBe(SWEEP);
    }
  });
});

// ====================================================================================================================
describe('finding 9: the alert keeps the work item correlation id', () => {
  it('the alert the handler raises for an unknown outcome carries the correlation id the send was requested with', async () => {
    const w = await newWorld('Fix Corr 1');
    const correlationId = uuidv7();
    const r = req(w, { correlationId });
    consent(r, 'transactional');
    ok(await request(w, r));
    w.simA.controls.loseNextSend({ reached: true });
    await drain();
    expect(alerts).toHaveLength(1);
    expect(alerts[0]?.correlationId).toBe(correlationId);
  });

  it('the alert for a run-time failure carries it too; without an explicit id it is the attempt id (the item default)', async () => {
    const w = await newWorld('Fix Corr 2');
    const r = req(w);
    consent(r, 'transactional');
    const a = ok(await request(w, r));
    await (await t.raw('postgres')).query(
      "update inbound.whatsapp_connection set status = 'removed' where id = $1",
      [w.connA],
    );
    await drain();
    expect(alerts).toHaveLength(1);
    expect(alerts[0]?.correlationId).toBe(a);
  });

  it('the real alert helper logs the correlation id it is given, not a fresh one', () => {
    const lines: string[] = [];
    const lg = createLogger({
      clock,
      destination: {
        write: (l: string) => {
          lines.push(l);
          return true;
        },
      } as never,
    });
    const raise = createSendAlert({ logger: lg, metrics: new MetricsRegistry() });
    const correlationId = uuidv7();
    raise({
      event: 'outcome_unknown',
      tenantId: uuidv7(),
      attemptId: uuidv7(),
      connectionId: uuidv7(),
      locationId: null,
      bookingId: null,
      correlationId,
    } as never);
    expect(lines.join('\n')).toContain(correlationId);
  });
});
