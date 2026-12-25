// M16-06a: the deletions of the WhatsApp click (plan .local/m16-plans/m16-06-plan.md, section 3 "Deletions" and the changes after the plan check).
//   conversation.purge_click_ids  a chat's click id and click time (conversation_identifier), the click ids of the visit on the chat
//                                 (conversation_visit.click_ids) and the `ctwa_clid` key inside the sender's first ad data
//                                 (inbound.whatsapp_conversation.first_touch_referral): 90 days after their click, each by its own
//                                 time; exactly 90 days is due; without a click time the chat's own start counts. Ad address, ad headline,
//                                 Meta lead id and raw value stay (they go with the person). Rows another transaction holds are skipped,
//                                 never waited for.
//   inbound.purge_whatsapp_taps   unused codes with their visit, 7 days after the tap; armed by the hourly check at most an hour late
//   inquiry.purge_click_ids       (M16-02, changed): the lead's WhatsApp click id goes at ITS OWN time (wa_clicked_at), not the website click's
// Both new kinds: a suspended business is cleared, one in maintenance waits and catches up, a business that moved out is cleared,
// an ordinary business that is offboarding is not. One business's run never touches another's. The arming goes through the
// worker's own hourly check (startHourlySweeps), so a kind nobody arms fails here. Logs and work items hold no click id.
// Real PostgreSQL, the platform clock in 2032. Synthetic data only.
import { randomBytes } from 'node:crypto';
import type { Client } from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { composeWorkerRuntime, startHourlySweeps } from '../src/app/worker.ts';
import {
  type ContactCtx,
  contactErasureKind,
  createContact,
  eraseContact,
} from '../src/modules/contact/index.ts';
import { conversationErasureHook } from '../src/modules/conversation/index.ts';
import { createInquiry, type InquiryCtx } from '../src/modules/inquiry/index.ts';
import { TestClock } from '../src/platform/clock/index.ts';
import { loadConfig } from '../src/platform/config/index.ts';
import type { TenantTx } from '../src/platform/db/index.ts';
import { uuidv7 } from '../src/platform/ids.ts';
import { createLogger } from '../src/platform/log/index.ts';
import { Grants, platformPermissions } from '../src/platform/policy/index.ts';
import { fingerprintKeys } from '../src/platform/retention/index.ts';
import { WorkerPool } from '../src/platform/work/index.ts';
import {
  connection,
  DAY,
  HOUR,
  identifierOf,
  newChat,
  newTap,
  newWebsite,
  referralOf,
  type Tenant,
  tapCount,
  visitOf,
} from './support/chat-click.ts';
import { createTestDb, makeTenant, type TestDb } from './support/db.ts';

const CHAT_KIND = 'conversation.purge_click_ids';
const TAP_KIND = 'inbound.purge_whatsapp_taps';
const LEAD_KIND = 'inquiry.purge_click_ids';
const clock = new TestClock('2032-03-01T08:00:00Z');
const lines: string[] = [];
let t: TestDb;
let pg: Client;
let registry: ReturnType<typeof composeWorkerRuntime>['registry'];
let seq = 0;

beforeAll(async () => {
  t = await createTestDb({ appPoolSize: 8 });
  pg = await t.raw('postgres');
  const logger = createLogger({ clock, destination: { write: (l: string) => lines.push(l) > 0 } as never });
  registry = composeWorkerRuntime({
    config: loadConfig({ ...process.env, CRM_HTTP_PORT: '0' }),
    db: t.db,
    clock,
    logger,
  }).registry;
}, 90_000);
afterAll(async () => t?.dispose());

const tenant = (label: string): Promise<Tenant> =>
  makeTenant(t.db, `Chat click purge ${label} ${++seq}`, 'AE');
const ago = (ms: number) => new Date(clock.now().getTime() - ms);
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

async function until(what: string, check: () => Promise<boolean>, ms = 20_000): Promise<void> {
  const end = Date.now() + ms;
  for (;;) {
    if (await check()) return;
    if (Date.now() > end) throw new Error(`never happened: ${what}`);
    await sleep(40);
  }
}
const itemsOf = async (tenantId: string, kind: string, states = ['ready', 'claimed', 'done']) =>
  (
    await pg.query(
      'select count(*)::int as n from platform.work_item where tenant_id = $1 and kind = $2 and state = any($3)',
      [tenantId, kind, states],
    )
  ).rows[0].n as number;

/** the worker's hourly check, once (the first round starts at once); answers when `wanted` is true */
async function sweep(wanted: () => Promise<boolean>, what: string): Promise<void> {
  const timer = startHourlySweeps({
    db: t.db,
    registry,
    catalogue: platformPermissions(),
    clock,
    log: createLogger({ clock, destination: { write: (l: string) => lines.push(l) > 0 } as never }).with({
      tenantId: 'platform',
      correlationId: 'chat-click-test',
    }),
    baseLog: createLogger({ clock, destination: { write: (l: string) => lines.push(l) > 0 } as never }),
  });
  try {
    await until(what, wanted);
  } finally {
    clearInterval(timer);
  }
}
/** the pools the three kinds run in */
const pools = () =>
  [...new Set([CHAT_KIND, TAP_KIND, LEAD_KIND].map((k) => registry.get(k).pool))] as (
    | 'a'
    | 'b'
    | 'c'
    | 'd'
    | 'e'
  )[];
async function drain(which: readonly ('a' | 'b' | 'c' | 'd' | 'e')[] = pools()): Promise<void> {
  for (let i = 0; i < 40; i++) {
    let n = 0;
    for (const pool of which)
      n += (
        await new WorkerPool(t.db, registry, clock, {
          pool,
          workerId: `chat-click-${pool}`,
          concurrency: 2,
          random: () => 0,
        }).runOnce()
      ).length;
    if (n === 0) return;
  }
}
/** arm by the hourly check (waits for the item of `tenantId` and `kind`), then run what is due now */
async function armAndRun(tenantId: string, kind: string): Promise<void> {
  await sweep(async () => (await itemsOf(tenantId, kind)) > 0, `${kind} armed for ${tenantId}`);
  await sleep(150); // the rest of the round (other businesses, other checks) settles
  await drain();
}

describe('a chat click id is emptied 90 days after the click', () => {
  it('each part by its own clock: the chat identifier by the chat click, the visit by its click, the sender first ad data by the day the row was made; 90 days exactly is due, a millisecond short is not', async () => {
    const a = await tenant('chat');
    const connectionId = await connection(t, a.tenantId);
    const referral = {
      ctwa_clid: 'CtwaRefOld',
      source_url: 'https://ads.example.com/r',
      headline: 'Referral headline',
      source_type: 'ad',
    };
    const chats: Record<string, string> = {};
    // every part of the chat is `age` old
    const plant = async (name: string, age: number) => {
      chats[name] = await newChat(pg, a, {
        createdAt: ago(age),
        ctwaClid: `CtwaChat${name}${++seq}`,
        clickedAt: ago(age),
        metaLeadId: `lead-${name}-${seq}`,
        rawSourceValue: `raw-${name}`,
        visit: {
          clickIds: { gclid: `GclidVisit${name}${seq}`, fbclid: `FbclidVisit${name}${seq}` },
          clickedAt: ago(age),
        },
        sender: { connectionId, referral },
      });
    };
    await plant('old', 91 * DAY);
    await plant('edge', 90 * DAY);
    await plant('nearly', 90 * DAY - 1);
    await plant('young', 10 * DAY);
    // the parts have their own clocks: a young chat click with an old visit click, and the reverse
    chats.oldVisit = await newChat(pg, a, {
      createdAt: ago(5 * DAY),
      clickedAt: ago(5 * DAY),
      visit: { clickIds: { gclid: 'GclidOldVisit' }, clickedAt: ago(100 * DAY) },
    });
    chats.oldIdentifier = await newChat(pg, a, {
      createdAt: ago(100 * DAY),
      clickedAt: ago(100 * DAY),
      visit: { clickIds: { gclid: 'GclidYoungVisit' }, clickedAt: ago(5 * DAY) },
    });
    chats.oldReferral = await newChat(pg, a, {
      createdAt: ago(5 * DAY),
      clickedAt: ago(5 * DAY),
      sender: { connectionId, referral, createdAt: ago(100 * DAY) },
    });
    const keep = async (id: string) => ({
      identifier: await identifierOf(pg, id),
      visit: await visitOf(pg, id),
      referral: await referralOf(pg, id),
    });
    const before = {
      old: await keep(chats.old as string),
      edge: await keep(chats.edge as string),
      young: await keep(chats.young as string),
      nearly: await keep(chats.nearly as string),
    };
    expect(before.young.identifier?.ctwa_clid).toMatch(/^CtwaChatyoung/); // planted
    expect(before.young.visit?.click_ids).not.toBeNull();
    expect(before.old.referral).toEqual(referral);

    await armAndRun(a.tenantId, CHAT_KIND);

    for (const name of ['old', 'edge'] as const) {
      const x = await keep(chats[name] as string);
      expect(x.identifier, name).toMatchObject({ ctwa_clid: null, clicked_at: null });
      // the ad address and headline, the Meta lead id and the raw value stay: they go with the person
      expect(x.identifier, name).toMatchObject({
        wa_source_url: before[name].identifier?.wa_source_url,
        wa_headline: before[name].identifier?.wa_headline,
        meta_lead_id: before[name].identifier?.meta_lead_id,
        raw_source_value: before[name].identifier?.raw_source_value,
      });
      expect(x.identifier?.meta_lead_id, name).toMatch(/^lead-/);
      // the click ids of the visit are emptied; the visit itself (visitor, pages, URL values) stays
      expect(x.visit?.click_ids, name).toBeNull();
      expect(x.visit?.visit, name).toEqual(before[name].visit?.visit);
      // the click id key leaves the first ad data; everything else in it stays
      expect(x.referral, name).toEqual({
        source_url: referral.source_url,
        headline: referral.headline,
        source_type: 'ad',
      });
    }
    // a millisecond short and young ones: untouched
    expect(await keep(chats.nearly as string)).toEqual(before.nearly);
    expect(await keep(chats.young as string)).toEqual(before.young);
    // the clocks are separate
    expect((await visitOf(pg, chats.oldVisit as string))?.click_ids).toBeNull();
    expect(await identifierOf(pg, chats.oldVisit as string)).toMatchObject({
      ctwa_clid: expect.stringMatching(/^CtwaChat/),
    });
    expect((await identifierOf(pg, chats.oldIdentifier as string))?.ctwa_clid).toBeNull();
    expect((await visitOf(pg, chats.oldIdentifier as string))?.click_ids).toEqual({
      gclid: 'GclidYoungVisit',
    });
    expect(await referralOf(pg, chats.oldReferral as string)).toEqual({
      source_url: referral.source_url,
      headline: referral.headline,
      source_type: 'ad',
    });
    expect((await identifierOf(pg, chats.oldReferral as string))?.ctwa_clid).toMatch(/^CtwaChat/);

    // the day after, the one a millisecond short is due as well; the young one is not
    clock.advance(DAY + 60_000);
    await sweep(
      async () => (await itemsOf(a.tenantId, CHAT_KIND, ['ready', 'claimed'])) > 0,
      'armed the next day',
    );
    await sleep(150);
    await drain();
    expect((await identifierOf(pg, chats.nearly as string))?.ctwa_clid).toBeNull();
    expect((await visitOf(pg, chats.nearly as string))?.click_ids).toBeNull();
    expect((await identifierOf(pg, chats.young as string))?.ctwa_clid).toMatch(/^CtwaChat/);
  }, 120_000);

  it("without a click time the days count from the chat's own start (a chat from an older export): the old and the exact one are emptied, the recent one stays, then it is due", async () => {
    const a = await tenant('no click time');
    const stale = await newChat(pg, a, {
      createdAt: ago(100 * DAY),
      clickedAt: null,
      ctwaClid: 'CtwaUntimedOld',
      visit: { clickIds: null, clickedAt: null },
    });
    const edge = await newChat(pg, a, {
      createdAt: ago(90 * DAY),
      clickedAt: null,
      ctwaClid: 'CtwaUntimedEdge',
    });
    const recent = await newChat(pg, a, {
      createdAt: ago(80 * DAY),
      clickedAt: null,
      ctwaClid: 'CtwaUntimedRecent',
    });
    await armAndRun(a.tenantId, CHAT_KIND);
    expect((await identifierOf(pg, stale))?.ctwa_clid).toBeNull();
    expect((await identifierOf(pg, edge))?.ctwa_clid).toBeNull();
    expect((await identifierOf(pg, recent))?.ctwa_clid).toBe('CtwaUntimedRecent'); // 80 days
    // a visit with no click ids and no time is not a click: it stays as it is
    expect((await visitOf(pg, stale))?.visit).toMatchObject({ visitor_id: expect.any(String) });
    // it ages out 90 days after it began, not before
    clock.advance(11 * DAY); // the recent one is 91 days old now; the hourly check arms it
    await sweep(
      async () => (await itemsOf(a.tenantId, CHAT_KIND, ['ready', 'claimed'])) > 0,
      'armed the next day',
    );
    await sleep(150);
    await drain();
    expect((await identifierOf(pg, recent))?.ctwa_clid).toBeNull();
  }, 120_000);

  it("one business's run never touches another's, and the other is cleared by its own run", async () => {
    const a = await tenant('own');
    const b = await tenant('other');
    const mine = await newChat(pg, a, {
      createdAt: ago(100 * DAY),
      clickedAt: ago(100 * DAY),
      ctwaClid: 'CtwaMine',
      visit: { clickedAt: ago(100 * DAY) },
    });
    const theirs = await newChat(pg, b, {
      createdAt: ago(100 * DAY),
      clickedAt: ago(100 * DAY),
      ctwaClid: 'CtwaTheirs',
      visit: { clickedAt: ago(100 * DAY) },
    });
    // the tenant of the run decides what it sees (row level security): a run of A in the same database leaves B's rows to B's run
    await sweep(
      async () => (await itemsOf(a.tenantId, CHAT_KIND)) > 0 && (await itemsOf(b.tenantId, CHAT_KIND)) > 0,
      'armed both',
    );
    await sleep(150);
    const heldItem = await pg.query(
      `update platform.work_item set not_before = $2 where tenant_id = $1 and kind = $3 and state = 'ready' returning id`,
      [b.tenantId, new Date(clock.now().getTime() + HOUR), CHAT_KIND],
    );
    expect(heldItem.rowCount).toBeGreaterThan(0); // B's item waits: only A's runs
    await drain();
    expect((await identifierOf(pg, mine))?.ctwa_clid).toBeNull();
    expect((await visitOf(pg, mine))?.click_ids).toBeNull();
    expect((await identifierOf(pg, theirs))?.ctwa_clid).toBe('CtwaTheirs');
    expect((await visitOf(pg, theirs))?.click_ids).not.toBeNull();
    clock.advance(HOUR + 1000);
    await drain();
    expect((await identifierOf(pg, theirs))?.ctwa_clid).toBeNull();
    expect((await visitOf(pg, theirs))?.click_ids).toBeNull();
  }, 120_000);

  it.each([1, 2, 3])(
    'a row another transaction holds is skipped, never waited for; the rest is emptied, and the skipped one in the next run (round %i)',
    async () => {
      const a = await tenant('locked');
      const connectionId = await connection(t, a.tenantId);
      const referral = { ctwa_clid: 'CtwaLockedRef', source_url: 'https://ads.example.com/l' };
      const mk = (name: string) =>
        newChat(pg, a, {
          createdAt: ago(100 * DAY),
          clickedAt: ago(100 * DAY),
          ctwaClid: `CtwaLocked${name}`,
          visit: { clickIds: { gclid: `GclidLocked${name}` }, clickedAt: ago(100 * DAY) },
          sender: { connectionId, referral },
        });
      const held = await mk('held');
      const free = await mk('free');
      // an erasure or a merge holds the rows `for update`: a purge that waits for them could wait in a circle
      const holder = await t.raw('postgres');
      await holder.query('begin');
      await holder.query(
        'select 1 from conversation.conversation_identifier where conversation_id = $1 for update',
        [held],
      );
      await holder.query(
        'select 1 from conversation.conversation_visit where conversation_id = $1 for update',
        [held],
      );
      await holder.query(
        'select 1 from inbound.whatsapp_conversation where conversation_id = $1 for update',
        [held],
      );
      try {
        const started = Date.now();
        await armAndRun(a.tenantId, CHAT_KIND);
        expect(Date.now() - started, 'the run waited for a locked row').toBeLessThan(15_000);
        expect((await identifierOf(pg, free))?.ctwa_clid).toBeNull();
        expect((await visitOf(pg, free))?.click_ids).toBeNull();
        expect(await referralOf(pg, free)).toEqual({ source_url: 'https://ads.example.com/l' });
        expect((await identifierOf(pg, held))?.ctwa_clid).toBe('CtwaLockedheld');
        expect((await visitOf(pg, held))?.click_ids).toEqual({ gclid: 'GclidLockedheld' });
        expect(await referralOf(pg, held)).toEqual(referral);
      } finally {
        await holder.query('rollback');
      }
      // a skipped row comes back: the run says there may be more, so it is not left until the next day
      clock.advance(10 * 60_000);
      await drain();
      expect((await identifierOf(pg, held))?.ctwa_clid).toBeNull();
      expect((await visitOf(pg, held))?.click_ids).toBeNull();
      expect(await referralOf(pg, held)).toEqual({ source_url: 'https://ads.example.com/l' });
    },
    120_000,
  );

  it('the kind is declared as the lead kind is: pool, held in maintenance, run while suspended, a moved-out business by item, a dead-letter owner and an expiry', () => {
    for (const name of [CHAT_KIND, TAP_KIND]) {
      const kind = registry.get(name);
      expect(kind, name).toMatchObject({
        name,
        pause: { maintenance: 'hold', suspended: 'run', movedOutByItem: true },
      });
      expect(kind.deadLetterOwner, name).toBeTruthy();
      expect(kind.expiry, name).toBeDefined();
    }
  });
});

describe('the lead keeps its WhatsApp click id until the WhatsApp click is 90 days old (M16-02 changed)', () => {
  async function lead(tn: Tenant): Promise<string> {
    const ctx = (tx: TenantTx): InquiryCtx =>
      ({
        tx,
        clock,
        registry,
        actor: { actorType: 'system', actorId: null, correlationId: uuidv7() },
        origin: 'user',
      }) as unknown as ContactCtx as InquiryCtx;
    return t.db.withTenant(tn.tenantId, async (tx) => {
      const p = await createContact(ctx(tx) as ContactCtx, {
        name: `Own clock lead ${++seq}`,
        locationId: tn.locationIds[0] as string,
      });
      return (
        await createInquiry(ctx(tx), { contactId: p.id, locationId: tn.locationIds[0] as string } as never)
      ).id;
    });
  }
  /** a lead with a website click (gclid, `clicked_at`) and a WhatsApp click (ctwa_clid, `wa_clicked_at`) of their own ages */
  async function plantLead(
    tn: Tenant,
    o: {
      website: number | null;
      whatsapp: number | null;
      whatsappTimeless?: boolean;
      capturedDaysAgo?: number;
    },
  ) {
    const id = await lead(tn);
    await pg.query('set session_replication_role = replica'); // plant the way an export or the later filling leaves the row
    await pg.query(
      `update inquiry.first_touch_identifier set
         gclid = $2, clicked_at = $3, ctwa_clid = $4, wa_clicked_at = $5 where inquiry_id = $1`,
      [
        id,
        o.website === null ? null : `GclidOwn${++seq}`,
        o.website === null ? null : ago(o.website),
        o.whatsapp === null ? null : `CtwaOwn${seq}`,
        o.whatsapp === null || o.whatsappTimeless ? null : ago(o.whatsapp),
      ],
    );
    if (o.capturedDaysAgo !== undefined)
      await pg.query('update inquiry.first_touch set captured_at = $2 where inquiry_id = $1', [
        id,
        ago(o.capturedDaysAgo * DAY),
      ]);
    await pg.query('set session_replication_role = default');
    return id;
  }
  const state = async (id: string) =>
    (
      await pg.query(
        'select gclid is not null as web, clicked_at is not null as web_time, ctwa_clid is not null as wa, wa_clicked_at is not null as wa_time from inquiry.first_touch_identifier where inquiry_id = $1',
        [id],
      )
    ).rows[0];

  it('a lead with two click times loses each id at its own time; exactly 90 days is due; a millisecond short is not', async () => {
    const a = await tenant('two clocks');
    const oldWebsite = await plantLead(a, { website: 91 * DAY, whatsapp: 10 * DAY });
    const oldWhatsApp = await plantLead(a, { website: 10 * DAY, whatsapp: 91 * DAY });
    const edge = await plantLead(a, { website: 10 * DAY, whatsapp: 90 * DAY });
    const nearly = await plantLead(a, { website: 10 * DAY, whatsapp: 90 * DAY - 1 });
    const bothOld = await plantLead(a, { website: 95 * DAY, whatsapp: 92 * DAY });
    expect(await state(oldWebsite)).toEqual({ web: true, web_time: true, wa: true, wa_time: true }); // planted
    await armAndRun(a.tenantId, LEAD_KIND);
    // the website click is old: its ids go, the young WhatsApp click stays (before the change one `clicked_at` took both)
    expect(await state(oldWebsite)).toEqual({ web: false, web_time: false, wa: true, wa_time: true });
    // the WhatsApp click is old: its id goes, the young website click stays
    expect(await state(oldWhatsApp)).toEqual({ web: true, web_time: true, wa: false, wa_time: false });
    expect(await state(edge)).toEqual({ web: true, web_time: true, wa: false, wa_time: false });
    expect(await state(nearly)).toEqual({ web: true, web_time: true, wa: true, wa_time: true });
    expect(await state(bothOld)).toEqual({ web: false, web_time: false, wa: false, wa_time: false });
    // the day after
    clock.advance(DAY + 60_000);
    await sweep(
      async () => (await itemsOf(a.tenantId, LEAD_KIND, ['ready', 'claimed'])) > 0,
      'armed the next day',
    );
    await sleep(150);
    await drain();
    expect(await state(nearly)).toEqual({ web: true, web_time: true, wa: false, wa_time: false });
    expect(await state(oldWebsite)).toEqual({ web: false, web_time: false, wa: true, wa_time: true }); // 11 days old: still young
  }, 120_000);

  it('an older lead with the WhatsApp click id and no WhatsApp time keeps the old rule: the lead click time counts; a lead whose WhatsApp time is young is not caught by the first-touch rule', async () => {
    const a = await tenant('older rows');
    // before this change: one `clicked_at` for the lot, no `wa_clicked_at`
    const older = await plantLead(a, { website: 100 * DAY, whatsapp: 100 * DAY, whatsappTimeless: true });
    expect(await state(older)).toEqual({ web: true, web_time: true, wa: true, wa_time: false });
    // the first touch is old, no website click time, but the WhatsApp click is young: the "no click time" arm must not take it
    const young = await plantLead(a, { website: null, whatsapp: 5 * DAY, capturedDaysAgo: 100 });
    expect(await state(young)).toEqual({ web: false, web_time: false, wa: true, wa_time: true });
    await armAndRun(a.tenantId, LEAD_KIND);
    expect(await state(older)).toEqual({ web: false, web_time: false, wa: false, wa_time: false });
    expect(await state(young)).toEqual({ web: false, web_time: false, wa: true, wa_time: true });
  }, 120_000);
});

describe('unused codes are deleted after 7 days', () => {
  it('an expired code goes with its visit, a code that is still valid stays; another business is not touched by a run it did not get', async () => {
    const a = await tenant('taps');
    const b = await tenant('taps other');
    const siteA = await newWebsite(pg, a.tenantId);
    const siteB = await newWebsite(pg, b.tenantId);
    const gone = await newTap(pg, a.tenantId, {
      websiteId: siteA,
      createdAt: ago(7 * DAY + HOUR),
      expiresAt: ago(HOUR),
    });
    await newTap(pg, a.tenantId, { websiteId: siteA, createdAt: ago(7 * DAY + 1000), expiresAt: ago(1000) });
    const valid = await newTap(pg, a.tenantId, {
      websiteId: siteA,
      createdAt: ago(6 * DAY),
      expiresAt: new Date(clock.now().getTime() + DAY),
    });
    const lastMinute = await newTap(pg, a.tenantId, {
      websiteId: siteA,
      createdAt: ago(7 * DAY - 60_000),
      expiresAt: new Date(clock.now().getTime() + 60_000),
    });
    const theirs = await newTap(pg, b.tenantId, {
      websiteId: siteB,
      createdAt: ago(8 * DAY),
      expiresAt: ago(DAY),
    });
    expect(await tapCount(pg, a.tenantId)).toBe(4);
    // only A's item runs: B's waits an hour (what a run does is decided by the business it belongs to)
    await sweep(
      async () => (await itemsOf(a.tenantId, TAP_KIND)) > 0 && (await itemsOf(b.tenantId, TAP_KIND)) > 0,
      'armed both',
    );
    await sleep(150);
    await pg.query(
      `update platform.work_item set not_before = $2 where tenant_id = $1 and kind = $3 and state = 'ready'`,
      [b.tenantId, new Date(clock.now().getTime() + HOUR), TAP_KIND],
    );
    await drain();
    const left = async (tn: Tenant) =>
      (
        await pg.query('select code_hash from inbound.whatsapp_tap where tenant_id = $1', [tn.tenantId])
      ).rows.map((r) => (r.code_hash as Buffer).toString('hex'));
    expect((await left(a)).sort()).toEqual(
      [valid.hash.toString('hex'), lastMinute.hash.toString('hex')].sort(),
    );
    expect(await left(b)).toEqual([theirs.hash.toString('hex')]); // not A's run
    clock.advance(HOUR + 1000);
    await drain();
    expect(await left(b)).toEqual([]); // its own run
    // in each run nothing was said about what a code was
    for (const l of lines) for (const x of [gone, valid, theirs]) expect(l).not.toContain(x.code);
  }, 120_000);

  it('armed by the hourly check at most an hour late, also twice on one day (no once-a-day rule); a full batch comes back in minutes', async () => {
    const a = await tenant('taps hourly');
    const site = await newWebsite(pg, a.tenantId);
    await newTap(pg, a.tenantId, { websiteId: site, createdAt: ago(8 * DAY), expiresAt: ago(DAY) });
    await armAndRun(a.tenantId, TAP_KIND);
    expect(await tapCount(pg, a.tenantId)).toBe(0);
    // an hour later more codes have expired the same day: the next hourly check arms again
    const late = await newTap(pg, a.tenantId, {
      websiteId: site,
      createdAt: ago(7 * DAY),
      expiresAt: ago(0),
    });
    clock.advance(HOUR);
    const before = await itemsOf(a.tenantId, TAP_KIND, ['ready', 'claimed', 'done']);
    await sweep(
      async () => (await itemsOf(a.tenantId, TAP_KIND, ['ready', 'claimed', 'done'])) > before,
      'armed the second time',
    );
    await sleep(150);
    await drain();
    expect(await tapCount(pg, a.tenantId)).toBe(0);
    expect(late.hash.length).toBe(32);
    // a full batch (1,000) comes back in minutes
    await pg.query(
      `insert into inbound.whatsapp_tap (tenant_id, code_hash, website_id, visit, created_at, expires_at)
       select $1, sha256(convert_to('BULK-' || g, 'UTF8')), $2, '{"visitor_id":"v_bulk"}'::jsonb, $3, $4 from generate_series(1, 1003) g`,
      [a.tenantId, site, ago(8 * DAY), ago(DAY)],
    );
    clock.advance(HOUR);
    const before2 = await itemsOf(a.tenantId, TAP_KIND, ['ready', 'claimed', 'done']);
    await sweep(
      async () => (await itemsOf(a.tenantId, TAP_KIND, ['ready', 'claimed', 'done'])) > before2,
      'armed the third time',
    );
    await sleep(150);
    await drain();
    expect(await tapCount(pg, a.tenantId)).toBe(3);
    clock.advance(10 * 60_000);
    await drain();
    expect(await tapCount(pg, a.tenantId)).toBe(0);
  }, 120_000);

  it('arms nothing for a business with nothing due', async () => {
    const quiet = await tenant('quiet');
    const busy = await tenant('busy'); // after the quiet one: its item is armed when the quiet one has been checked
    await newChat(pg, quiet, { createdAt: ago(3 * DAY), clickedAt: ago(3 * DAY) });
    await newTap(pg, quiet.tenantId, {
      websiteId: await newWebsite(pg, quiet.tenantId),
      createdAt: ago(DAY),
    });
    await newChat(pg, busy, { createdAt: ago(100 * DAY), clickedAt: ago(100 * DAY) });
    await newTap(pg, busy.tenantId, {
      websiteId: await newWebsite(pg, busy.tenantId),
      createdAt: ago(8 * DAY),
      expiresAt: ago(DAY),
    });
    await sweep(
      async () =>
        (await itemsOf(busy.tenantId, CHAT_KIND)) > 0 && (await itemsOf(busy.tenantId, TAP_KIND)) > 0,
      'busy armed',
    );
    await sleep(150);
    expect(await itemsOf(quiet.tenantId, CHAT_KIND, ['ready', 'claimed', 'done', 'dead'])).toBe(0);
    expect(await itemsOf(quiet.tenantId, TAP_KIND, ['ready', 'claimed', 'done', 'dead'])).toBe(0);
  }, 120_000);
});

describe('a suspended business, one in maintenance, one that moved out, one that is offboarding', () => {
  const set = async (id: string, what: string) =>
    expect((await pg.query(`update platform.tenant set ${what} where id = $1`, [id])).rowCount).toBe(1);
  const MAINTENANCE = "mode = 'maintenance', maintenance_since = now()";
  const MOVED = `moved_out_at = now(), moved_to = '${uuidv7()}'`;
  const FROZEN = "state = 'offboarding', mode = 'normal', maintenance_since = null, offboarding_step = 2";

  async function due(tn: Tenant) {
    const site = await newWebsite(pg, tn.tenantId);
    await newTap(pg, tn.tenantId, { websiteId: site, createdAt: ago(9 * DAY), expiresAt: ago(2 * DAY) });
    const chat = await newChat(pg, tn, {
      createdAt: ago(100 * DAY),
      clickedAt: ago(100 * DAY),
      ctwaClid: `CtwaPause${++seq}`,
      visit: { clickedAt: ago(100 * DAY) },
    });
    return chat;
  }
  const cleared = async (tn: Tenant, chat: string) =>
    (await tapCount(pg, tn.tenantId)) === 0 &&
    (await identifierOf(pg, chat))?.ctwa_clid === null &&
    (await visitOf(pg, chat))?.click_ids === null;
  const intact = async (tn: Tenant, chat: string) =>
    (await tapCount(pg, tn.tenantId)) === 1 &&
    (await identifierOf(pg, chat))?.ctwa_clid !== null &&
    (await visitOf(pg, chat))?.click_ids !== null;

  it('is cleared while suspended and waits in maintenance, then catches up; a moved-out business is cleared in maintenance and while offboarding; an ordinary one in either state is not touched', async () => {
    const suspended = await tenant('suspended');
    const maintenance = await tenant('maintenance');
    const moved = await tenant('moved');
    const leaving = await tenant('moved leaving');
    const ordinary = await tenant('ordinary maintenance');
    const offboarding = await tenant('ordinary offboarding');
    const all = { suspended, maintenance, moved, leaving, ordinary, offboarding };
    const chats: Record<string, string> = {};
    for (const [name, tn] of Object.entries(all)) chats[name] = await due(tn);
    await set(suspended.tenantId, "state = 'suspended'");
    await set(maintenance.tenantId, MAINTENANCE);
    await set(moved.tenantId, `${MAINTENANCE}, ${MOVED}`);
    await set(leaving.tenantId, `${FROZEN}, ${MOVED}`);
    await set(ordinary.tenantId, MAINTENANCE);
    await set(offboarding.tenantId, FROZEN);
    // maintenance and the ordinary offboarding are armed (or not) as the lead kind is; wait for the ones that must run
    await sweep(
      async () =>
        (await itemsOf(suspended.tenantId, CHAT_KIND)) > 0 &&
        (await itemsOf(moved.tenantId, CHAT_KIND)) > 0 &&
        (await itemsOf(leaving.tenantId, CHAT_KIND)) > 0 &&
        (await itemsOf(suspended.tenantId, TAP_KIND)) > 0 &&
        (await itemsOf(moved.tenantId, TAP_KIND)) > 0 &&
        (await itemsOf(leaving.tenantId, TAP_KIND)) > 0,
      'armed for the businesses that must run',
    );
    await sleep(250);
    await drain();
    for (const name of ['suspended', 'moved', 'leaving'] as const)
      expect(await cleared(all[name], chats[name] as string), name).toBe(true);
    for (const name of ['maintenance', 'ordinary', 'offboarding'] as const)
      expect(await intact(all[name], chats[name] as string), name).toBe(true);
    // the maintenance ends: what waited is done in the next runs
    await set(maintenance.tenantId, "mode = 'normal', maintenance_since = null");
    clock.advance(DAY);
    await sweep(
      async () => (await itemsOf(maintenance.tenantId, CHAT_KIND, ['ready', 'claimed', 'done'])) > 0,
      'armed after the maintenance',
    );
    await sleep(250);
    await drain();
    expect(await cleared(maintenance, chats.maintenance as string)).toBe(true);
    // the ordinary business in maintenance and the one offboarding keep what they have (an offboarding deletes the tenant as a whole)
    expect(await intact(offboarding, chats.offboarding as string)).toBe(true);
  }, 180_000);
});

describe('the deletion and an erasure of the same chat at the same time', () => {
  const KEYS = fingerprintKeys(randomBytes(32));
  const ALL = new Grants(
    [
      'locations.view',
      'contacts.view',
      'retention_hold.view',
      'retention.manage',
      'conversations.view',
      'conversations.manage',
      'health_data.view',
    ].map((permission) => ({ permission, scope: { type: 'tenant' as const } })),
  );
  it('never waits in a circle and loses neither: both end, nothing of the person is left, no item is dead (8 rounds)', async () => {
    try {
      registry.register(contactErasureKind(t.db));
    } catch {
      // the worker composition has it
    }
    const ctxOf = (tx: TenantTx): ContactCtx =>
      ({
        tx,
        clock,
        registry,
        actor: { actorType: 'system', actorId: null, correlationId: uuidv7() },
        origin: 'user',
      }) as ContactCtx;
    for (let round = 0; round < 8; round++) {
      const a = await tenant(`race ${round}`);
      const connectionId = await connection(t, a.tenantId);
      const person = await t.db.withTenant(
        a.tenantId,
        async (tx) =>
          (
            await createContact(ctxOf(tx), {
              name: `Race Person ${round}`,
              locationId: a.locationIds[0] as string,
            })
          ).id,
      );
      const chat = await newChat(pg, a, {
        createdAt: ago(100 * DAY),
        clickedAt: ago(100 * DAY),
        contactId: person,
        visit: { clickIds: { gclid: `GclidRace${round}` }, clickedAt: ago(100 * DAY) },
        sender: {
          connectionId,
          referral: { ctwa_clid: `CtwaRace${round}`, source_url: 'https://ads.example.com/race' },
        },
      });
      // the deletion is armed first; then it runs and the erasure starts at the same moment, on connections of their own
      await sweep(async () => (await itemsOf(a.tenantId, CHAT_KIND)) > 0, `armed ${round}`);
      await sleep(100);
      const [erased, ran] = await Promise.allSettled([
        t.db.withTenant(a.tenantId, (tx) =>
          eraseContact(ctxOf(tx), person, { keys: KEYS, grants: ALL, hooks: [conversationErasureHook] }),
        ),
        drain(),
      ]);
      expect(erased.status, `round ${round}: the erasure`).toBe('fulfilled');
      expect(ran.status, `round ${round}: the deletion`).toBe('fulfilled');
      await drain(['a', 'b', 'c', 'd', 'e']);
      // nothing of the person: the erasure won it, or the deletion emptied the click ids first and the erasure removed the rest
      expect(await visitOf(pg, chat), `round ${round} visit`).toBeUndefined();
      expect(await identifierOf(pg, chat), `round ${round} identifier`).toBeUndefined();
      expect(await itemsOf(a.tenantId, CHAT_KIND, ['dead', 'failed']), `round ${round} dead item`).toBe(0);
      expect(
        (
          await pg.query(
            `select count(*)::int as n from platform.work_item where tenant_id = $1 and state in ('dead', 'failed')`,
            [a.tenantId],
          )
        ).rows[0].n,
        `round ${round} any dead item`,
      ).toBe(0);
    }
  }, 240_000);
});

describe('what is written down when it runs', () => {
  it('no click id, address, visitor id or code is in a log line or a work item of the three kinds', async () => {
    const a = await tenant('privacy');
    const connectionId = await connection(t, a.tenantId);
    const secrets = [
      `CtwaPrivacy${++seq}`,
      `GclidPrivacy${seq}`,
      `FbclidPrivacy${seq}`,
      'https://ads.example.com/private-offer',
    ];
    await newChat(pg, a, {
      createdAt: ago(100 * DAY),
      clickedAt: ago(100 * DAY),
      ctwaClid: secrets[0] as string,
      waSourceUrl: secrets[3] as string,
      visit: {
        clickIds: { gclid: secrets[1] as string, fbclid: secrets[2] as string },
        clickedAt: ago(100 * DAY),
      },
      sender: {
        connectionId,
        referral: { ctwa_clid: secrets[0] as string, source_url: secrets[3] as string },
      },
    });
    const tap = await newTap(pg, a.tenantId, {
      websiteId: await newWebsite(pg, a.tenantId),
      createdAt: ago(8 * DAY),
      expiresAt: ago(DAY),
    });
    await armAndRun(a.tenantId, CHAT_KIND);
    await until('taps deleted', async () => {
      await drain();
      return (await tapCount(pg, a.tenantId)) === 0;
    });
    const items = (
      await pg.query(
        `select to_jsonb(w)::text as j from platform.work_item w where tenant_id = $1 and kind = any($2)`,
        [a.tenantId, [CHAT_KIND, TAP_KIND]],
      )
    ).rows.map((r) => r.j as string);
    expect(items.length).toBeGreaterThan(0);
    for (const text of [...items, ...lines])
      for (const s of [...secrets, tap.code, tap.hash.toString('hex')]) expect(text).not.toContain(s);
    // counts are said (a run that emptied something leaves a count, never a value)
    expect(await tapCount(pg, a.tenantId)).toBe(0);
  }, 120_000);
});
