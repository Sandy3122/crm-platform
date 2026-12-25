// M16-06a repair C2: the 90 days of a chat's WhatsApp click count from the message's OWN time (the time the sender's message was
// SENT, capped at now), not from the day we processed it (plan .local/m16-plans/m16-06a-repairs.md, C2).
//   a) the sent time goes into conversation.conversation_identifier.clicked_at of the thread the message opens
//   b) inbound.whatsapp_conversation.first_touch_at gets the same time, written with the referral
//   c) the deletion counts from coalesce(first_touch_at, created_at) for the referral, and from clicked_at for the thread
// Everything goes through the real inbox processor and the worker's own hourly check; the platform clock is in 2032.
// A message sent 10 days before it is processed is emptied 90 days after it was SENT, on both rows; one sent at processing time is not.
// Real PostgreSQL 18, synthetic data only.
import { randomBytes } from 'node:crypto';
import type { Client } from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createInboundIdentity } from '../src/app/inbound-identity.ts';
import { composeWorkerRuntime, startHourlySweeps } from '../src/app/worker.ts';
import { TestClock } from '../src/platform/clock/index.ts';
import { loadConfig } from '../src/platform/config/index.ts';
import { EventBus } from '../src/platform/events/index.ts';
import { feedSequencerKind } from '../src/platform/feed/index.ts';
import { uuidv7 } from '../src/platform/ids.ts';
import { connectRoute, createWhatsAppConnection, storeInboxEntry } from '../src/platform/inbound/index.ts';
import { enqueueInboxProcessing, inboundProcessKind } from '../src/platform/inbound/process.ts';
import { createLogger } from '../src/platform/log/index.ts';
import { platformPermissions } from '../src/platform/policy/index.ts';
import { WorkerPool, WorkRegistry } from '../src/platform/work/index.ts';
import { DAY, HOUR, identifierOf, newChat, referralOf } from './support/chat-click.ts';
import { createTestDb, makeTenant, type TestDb } from './support/db.ts';

const CHAT_KIND = 'conversation.purge_click_ids';
const clock = new TestClock('2032-03-01T08:00:00Z');
const T0 = clock.now();
const processing = new WorkRegistry();
processing.register(feedSequencerKind(clock, () => processing));
const bus = new EventBus(processing, clock);
let t: TestDb;
let pg: Client;
let purgeRegistry: ReturnType<typeof composeWorkerRuntime>['registry'];
let seq = 0;

beforeAll(async () => {
  t = await createTestDb({ appPoolSize: 8 });
  pg = await t.raw('postgres');
  processing.register(
    inboundProcessKind(clock, { port: () => createInboundIdentity({ clock }), bus: () => bus }),
  );
  const logger = createLogger({ clock, destination: { write: () => true } as never });
  purgeRegistry = composeWorkerRuntime({
    config: loadConfig({ ...process.env, CRM_HTTP_PORT: '0' }),
    db: t.db,
    clock,
    logger,
  }).registry;
}, 90_000);
afterAll(async () => t?.dispose());

type Tenant = Awaited<ReturnType<typeof makeTenant>> & { routeId: string; connId: string };
async function newTenant(label: string): Promise<Tenant> {
  const tn = await makeTenant(t.db, label, 'AE');
  const n = `${++seq}-${uuidv7()}`;
  const ids = await t.db.withConnector(tn.tenantId, async (tx) => ({
    routeId: await connectRoute(tx, 'gallabox', `digest-sent-${n}`),
  }));
  const connId = await t.db.withConnector(tn.tenantId, (tx) =>
    createWhatsAppConnection(tx, {
      routeId: ids.routeId,
      phoneNumberId: `pn_sent_${n}`.slice(0, 60),
      displayPhone: '+971500000000',
      wabaId: `waba_sent_${n}`.slice(0, 60),
    }),
  );
  return { ...tn, ...ids, connId };
}

/** a message of a new sender with an ad referral, sent at `at` and processed now */
async function receive(tn: Tenant, from: string, at: Date, who: string): Promise<void> {
  const body = {
    id: `wamid.synthetic-sent-${++seq}-${randomBytes(4).toString('hex')}`,
    accountId: 'acct-synthetic',
    channelId: 'chan-synthetic',
    whatsapp: {
      from,
      time: at.toISOString(),
      type: 'text',
      text: { body: 'hello there' },
      referral: {
        source_type: 'ad',
        source_id: `ad-sent-${who}`,
        ctwa_clid: `Ctwa${who}Sent`,
        source_url: `https://example.com/ads/${who}`,
        headline: `Headline ${who}`,
      },
    },
    contact: { name: `Sent Synthetic ${who}` },
  };
  await t.db.withTenant(tn.tenantId, async (tx) => {
    const r = await storeInboxEntry(tx, {
      routeId: tn.routeId,
      system: 'gallabox',
      vendorEventId: body.id,
      eventType: 'message',
      payload: body,
    });
    await enqueueInboxProcessing(tx, processing, clock, r.id, uuidv7());
  });
  const pool = new WorkerPool(t.db, processing, clock, {
    pool: 'b',
    workerId: 'w-sent-time',
    concurrency: 2,
  });
  for (let i = 0; i < 30; i++) if ((await pool.runOnce()).length === 0) return;
}
const rowOf = async (tn: Tenant, from: string) =>
  (
    await pg.query(
      `select conversation_id, first_touch_referral, first_touch_at, created_at from inbound.whatsapp_conversation
        where tenant_id = $1 and contact_wa_id = $2`,
      [tn.tenantId, from],
    )
  ).rows[0] as {
    conversation_id: string;
    first_touch_referral: Record<string, unknown> | null;
    first_touch_at: Date | null;
    created_at: Date;
  };

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
async function until(what: string, check: () => Promise<boolean>, ms = 20_000): Promise<void> {
  const end = Date.now() + ms;
  for (;;) {
    if (await check()) return;
    if (Date.now() > end) throw new Error(`never happened: ${what}`);
    await sleep(40);
  }
}
/** the worker's hourly check arms the deletion; then what is due runs */
async function armAndRun(tenantId: string): Promise<void> {
  const log = createLogger({ clock, destination: { write: () => true } as never });
  const timer = startHourlySweeps({
    db: t.db,
    registry: purgeRegistry,
    catalogue: platformPermissions(),
    clock,
    log: log.with({ tenantId: 'platform', correlationId: 'chat-click-sent-time' }),
    baseLog: log,
  });
  try {
    await until(
      'the chat deletion is armed',
      async () =>
        (
          await pg.query(
            "select count(*)::int as n from platform.work_item where tenant_id = $1 and kind = $2 and state in ('ready','claimed','done')",
            [tenantId, CHAT_KIND],
          )
        ).rows[0].n > 0,
    );
  } finally {
    clearInterval(timer);
  }
  await sleep(150);
  const pool = registryPool();
  for (let i = 0; i < 40; i++) {
    const done = await new WorkerPool(t.db, purgeRegistry, clock, {
      pool,
      workerId: 'chat-click-sent-time-purge',
      concurrency: 2,
      random: () => 0,
    }).runOnce();
    if (done.length === 0) return;
  }
}
const registryPool = () => purgeRegistry.get(CHAT_KIND).pool;

describe('the 90 days of a chat click count from the message sent, not from its processing', () => {
  it('a message sent 10 days before it is processed: the thread and the sender row hold the SENT time, and both are emptied 90 days after it was sent', async () => {
    const tn = await newTenant('Sent time');
    const old = '971500066931';
    const fresh = '971500066932';
    const SENT = new Date(T0.getTime() - 10 * DAY);
    await receive(tn, old, SENT, 'Old');
    await receive(tn, fresh, T0, 'Fresh'); // sent when it is processed: the control
    const oldRow = await rowOf(tn, old);
    const freshRow = await rowOf(tn, fresh);
    // (a) and (b): the message's own time, on both rows, not the day of processing
    expect((await identifierOf(pg, oldRow.conversation_id))?.clicked_at).toEqual(SENT);
    expect(oldRow.first_touch_at).toEqual(SENT);
    expect(oldRow.created_at.getTime()).toBeGreaterThanOrEqual(T0.getTime() - HOUR); // processed now
    expect((await identifierOf(pg, freshRow.conversation_id))?.clicked_at).toEqual(T0);
    expect(freshRow.first_touch_at).toEqual(T0);
    expect(oldRow.first_touch_referral).toMatchObject({ ctwa_clid: 'CtwaOldSent' });

    // 90 days after the old message was SENT, 80 days after it was processed
    clock.set(new Date(SENT.getTime() + 90 * DAY));
    await armAndRun(tn.tenantId);
    const gone = await identifierOf(pg, oldRow.conversation_id);
    expect(gone, 'the thread of the old message').toMatchObject({ ctwa_clid: null, clicked_at: null });
    const referral = await referralOf(pg, oldRow.conversation_id);
    expect(referral, 'the sender row of the old message').not.toHaveProperty('ctwa_clid');
    expect(referral).toMatchObject({ headline: 'Headline Old' }); // the ad's own data stays
    expect((await rowOf(tn, old)).first_touch_at).toEqual(SENT);
    // the control, sent 80 days ago, is untouched on both rows
    expect(await identifierOf(pg, freshRow.conversation_id)).toMatchObject({ ctwa_clid: 'CtwaFreshSent' });
    expect(await referralOf(pg, freshRow.conversation_id)).toMatchObject({ ctwa_clid: 'CtwaFreshSent' });
  });

  it('the sender row counts from first_touch_at when it has one, from its own creation when it has none (older rows)', async () => {
    const tn = await newTenant('Sent time planted');
    const now = clock.now();
    const referral = (who: string) => ({
      ctwa_clid: `Ctwa${who}Plant`,
      source_url: `https://example.com/ads/${who}`,
      source_type: 'ad',
    });
    const mk = (who: string, created: Date, firstTouchAt: Date | null) =>
      newChat(pg, tn, {
        createdAt: now,
        ctwaClid: null,
        clickedAt: null,
        waSourceUrl: null,
        waHeadline: null,
        sender: { connectionId: tn.connId, referral: referral(who), createdAt: created, firstTouchAt },
      });
    // made 5 days ago, but the message was sent 100 days ago: due
    const sentLong = await mk(
      'SentLong',
      new Date(now.getTime() - 5 * DAY),
      new Date(now.getTime() - 100 * DAY),
    );
    // made 100 days ago, but its message time says 5 days ago: not due (the time is what counts, not the creation)
    const madeLong = await mk(
      'MadeLong',
      new Date(now.getTime() - 100 * DAY),
      new Date(now.getTime() - 5 * DAY),
    );
    // no time stored: the creation counts, 100 days ago: due
    const noTime = await mk('NoTime', new Date(now.getTime() - 100 * DAY), null);
    // no time stored, made 5 days ago: not due
    const noTimeYoung = await mk('NoTimeYoung', new Date(now.getTime() - 5 * DAY), null);
    // one more thread whose own click is old, so the business is armed for sure
    await newChat(pg, tn, {
      createdAt: new Date(now.getTime() - 100 * DAY),
      clickedAt: new Date(now.getTime() - 100 * DAY),
    });
    await armAndRun(tn.tenantId);
    expect(await referralOf(pg, sentLong)).not.toHaveProperty('ctwa_clid');
    expect(await referralOf(pg, noTime)).not.toHaveProperty('ctwa_clid');
    expect(await referralOf(pg, madeLong)).toMatchObject({ ctwa_clid: 'CtwaMadeLongPlant' });
    expect(await referralOf(pg, noTimeYoung)).toMatchObject({ ctwa_clid: 'CtwaNoTimeYoungPlant' });
  });
});
