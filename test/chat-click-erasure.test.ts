// M16-06a: erasing a person removes the visit joined to their chat (plan .local/m16-plans/m16-06-plan.md, section 4 "Life cycle of the data":
// `conversationErasureHook` deletes the row of conversation.conversation_visit, with the identifier row it already deletes).
// Proven: after the erasure no table of the business holds the person's click ids or visitor id; another person's chat of the same
// business and a chat of another business keep their visit (the same statement is accepted for them); the hook called in another
// business with this business's ids deletes nothing. Real PostgreSQL 18; the real erasure path of the Contact module.
// Synthetic data only.
import { randomBytes } from 'node:crypto';
import type { Client } from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createMessageErasure } from '../src/app/message-erasure.ts';
import {
  addContactPoint,
  type ContactCtx,
  contactErasureKind,
  createContact,
  eraseContact,
} from '../src/modules/contact/index.ts';
import { conversationErasureHook } from '../src/modules/conversation/index.ts';
import { TestClock } from '../src/platform/clock/index.ts';
import type { TenantTx } from '../src/platform/db/index.ts';
import { feedSequencerKind } from '../src/platform/feed/index.ts';
import { uuidv7 } from '../src/platform/ids.ts';
import { Grants } from '../src/platform/policy/index.ts';
import { fingerprintKeys } from '../src/platform/retention/index.ts';
import { WorkerPool, WorkRegistry } from '../src/platform/work/index.ts';
import { connection, identifierOf, newChat, referralOf, type Tenant, visitOf } from './support/chat-click.ts';
import { createTestDb, makeTenant, type TestDb } from './support/db.ts';

const clock = new TestClock('2032-03-01T08:00:00Z');
const registry = new WorkRegistry();
registry.register(feedSequencerKind(clock, () => registry));
const keys = fingerprintKeys(randomBytes(32));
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
let t: TestDb;
let pg: Client;
let A: Tenant;
let B: Tenant;

const ctx = (tx: TenantTx): ContactCtx => ({
  tx,
  clock,
  registry,
  actor: { actorType: 'membership', actorId: uuidv7(), correlationId: uuidv7() },
  origin: 'user',
});
const person = (tn: Tenant, name: string) =>
  t.db.withTenant(tn.tenantId, (tx) =>
    createContact(ctx(tx), { name, locationId: tn.locationIds[0] as string }),
  );
const erase = (tn: Tenant, id: string) =>
  t.db.withTenant(tn.tenantId, (tx) =>
    eraseContact(ctx(tx), id, { keys, grants: ALL, hooks: [conversationErasureHook] }),
  );
const drain = async () => {
  const pool = new WorkerPool(t.db, registry, clock, {
    pool: 'd',
    workerId: 'chat-click-erasure',
    concurrency: 2,
  });
  for (let i = 0; i < 50; i++) if ((await pool.runOnce()).length === 0) return;
};
/** the tables of this business that hold one of the words anywhere in a row */
async function scan(tenantId: string, words: string[]): Promise<string[]> {
  const tables = await pg.query<{ name: string }>(
    `select format('%I.%I', table_schema, table_name) as name from information_schema.columns
      where column_name = 'tenant_id' and table_schema not in ('pg_catalog', 'information_schema') group by 1 order by 1`,
  );
  const hits: string[] = [];
  for (const { name } of tables.rows) {
    const r = await pg.query(
      `select 1 from ${name} x where tenant_id = $1 and exists (select 1 from unnest($2::text[]) w where strpos(x::text, w) > 0) limit 1`,
      [tenantId, words],
    );
    if (r.rowCount) hits.push(name);
  }
  return hits;
}

beforeAll(async () => {
  t = await createTestDb({ appPoolSize: 6 });
  pg = await t.raw('postgres');
  registry.register(contactErasureKind(t.db));
  A = await makeTenant(t.db, 'Chat click erasure A', 'AE');
  B = await makeTenant(t.db, 'Chat click erasure B', 'IN');
}, 90_000);
afterAll(async () => t?.dispose());

describe('erasing a person', () => {
  it("removes the visit of their chat with its click ids and visitor id; another person's chat, a held chat and another business keep theirs", async () => {
    const victim = await person(A, 'Erasure Quillmore');
    const bystander = await person(A, 'Erasure Bystander');
    const elsewhere = await person(B, 'Erasure Elsewhere');
    const mark = (who: string) => ({
      visit: { visitor_id: `v_${who}_marker`, first: { page: `https://shop.example.com/${who}-offer` } },
      clickIds: { gclid: `Gclid${who}Marker`, fbclid: `Fbclid${who}Marker` },
    });
    const chat = (tn: Tenant, contactId: string | undefined, who: string) =>
      newChat(pg, tn, {
        createdAt: new Date(clock.now().getTime() - 3_600_000),
        ...(contactId ? { contactId } : {}),
        ctwaClid: `Ctwa${who}Marker`,
        clickedAt: new Date(clock.now().getTime() - 3_600_000),
        visit: { ...mark(who), clickedAt: new Date(clock.now().getTime() - 3_600_000) },
      });
    const victimChat = await chat(A, victim.id, 'victim');
    const victimSecond = await chat(A, victim.id, 'victimtwo'); // a person may have several chats
    const bystanderChat = await chat(A, bystander.id, 'bystander');
    const heldChat = await chat(A, undefined, 'held');
    const otherChat = await chat(B, elsewhere.id, 'elsewhere');
    // planted: every chat has its visit, and a scan finds the victim's words
    for (const id of [victimChat, victimSecond, bystanderChat, heldChat, otherChat])
      expect(await visitOf(pg, id), id).toBeDefined();
    expect(await scan(A.tenantId, ['v_victim_marker', 'GclidvictimMarker'])).toContain(
      'conversation.conversation_visit',
    );

    await erase(A, victim.id);
    await drain();

    for (const id of [victimChat, victimSecond]) {
      expect(await visitOf(pg, id), 'the visit of an erased person').toBeUndefined();
      expect(await identifierOf(pg, id)).toBeUndefined();
    }
    // no table holds what the visit said: the visitor id, the click ids, the address of the page
    expect(
      await scan(A.tenantId, [
        'v_victim_marker',
        'v_victimtwo_marker',
        'GclidvictimMarker',
        'FbclidvictimMarker',
        'CtwavictimMarker',
        'victim-offer',
      ]),
    ).toEqual([]);
    // the others keep their visit untouched
    expect((await visitOf(pg, bystanderChat))?.click_ids).toEqual(mark('bystander').clickIds);
    expect((await visitOf(pg, heldChat))?.visit).toEqual(mark('held').visit);
    expect((await visitOf(pg, otherChat))?.click_ids).toEqual(mark('elsewhere').clickIds);
    expect(await scan(A.tenantId, ['v_bystander_marker'])).toContain('conversation.conversation_visit');
    // the chat itself stays as the erasure leaves a thread: detached
    expect(
      (await pg.query('select identity_state from conversation.conversation where id = $1', [victimChat]))
        .rows[0].identity_state,
    ).toBe('detached');
  });

  it("the hook called in another business with this business's ids finds nothing and deletes nothing", async () => {
    const mine = await person(A, 'Erasure Hook Mine');
    const theirs = await person(B, 'Erasure Hook Theirs');
    const chatA = await newChat(pg, A, { createdAt: clock.now(), contactId: mine.id, visit: {} });
    const chatB = await newChat(pg, B, { createdAt: clock.now(), contactId: theirs.id, visit: {} });
    const inB = await t.db.withTenant(B.tenantId, (tx) =>
      conversationErasureHook(ctx(tx), { erasedIds: [mine.id] } as never),
    );
    expect(Object.values(inB).every((n) => n === 0)).toBe(true);
    expect(await visitOf(pg, chatA)).toBeDefined();
    expect(await visitOf(pg, chatB)).toBeDefined();
    // the same call in the business that owns the person deletes the visit (so the call above found nothing for a reason)
    const inA0 = await t.db.withTenant(A.tenantId, (tx) =>
      conversationErasureHook(ctx(tx), { erasedIds: [mine.id] } as never),
    );
    expect(Object.values(inA0).some((n) => typeof n === 'number' && n > 0)).toBe(true);
    expect(await visitOf(pg, chatA)).toBeUndefined();
    expect(await visitOf(pg, chatB)).toBeDefined();
    // and in A, with the ids of B's person only: nothing changes
    const chatA2 = await newChat(pg, A, {
      createdAt: clock.now(),
      contactId: (await person(A, 'Erasure Hook Second')).id,
      visit: {},
    });
    const inA = await t.db.withTenant(A.tenantId, (tx) =>
      conversationErasureHook(ctx(tx), { erasedIds: [theirs.id] } as never),
    );
    expect(Object.values(inA).every((n) => n === 0)).toBe(true);
    expect(await visitOf(pg, chatA2)).toBeDefined();
  });
});

// M16-06a repair C3: the first message of a sender keeps the ad's click id in inbound.whatsapp_conversation.first_touch_referral.
// Erasing the person empties it in the SAME request that deletes the thread's identifiers (the request's own transaction:
// checked right after eraseContact returns, before any worker has run), with its time first_touch_at.
describe("erasing a person empties the sender row's first referral in the same request", () => {
  const SENT = new Date('2032-02-20T10:00:00Z');
  const referral = (who: string) => ({
    ctwa_clid: `Ctwa${who}Sender`,
    source_url: `https://ads.example.com/${who}-sender`,
    headline: `Headline ${who} sender`,
    source_type: 'ad',
  });
  const senderOf = async (chat: string) =>
    (
      await pg.query(
        `select first_touch_referral, first_touch_at, sender_kind from inbound.whatsapp_conversation where conversation_id = $1`,
        [chat],
      )
    ).rows[0] as
      | { first_touch_referral: unknown; first_touch_at: Date | null; sender_kind: string }
      | undefined;
  const eraseWithMessages = (tn: Tenant, id: string) =>
    t.db.withTenant(tn.tenantId, (tx) =>
      eraseContact(ctx(tx), id, {
        keys,
        messages: createMessageErasure(keys),
        grants: ALL,
        hooks: [conversationErasureHook],
      }),
    );

  it("a phone sender and a provider-user sender of the erased person lose their referral and its time; a bystander's and another business's rows keep theirs", async () => {
    const victim = await person(A, 'Sender Erasure Victim');
    const bystander = await person(A, 'Sender Erasure Bystander');
    const elsewhere = await person(B, 'Sender Erasure Elsewhere');
    const connA = await connection(t, A.tenantId);
    const connB = await connection(t, B.tenantId);
    const mk = (
      tn: Tenant,
      conn: string,
      contactId: string,
      who: string,
      o: { waId: string; kind?: 'phone' | 'provider_user' },
    ) =>
      newChat(pg, tn, {
        createdAt: new Date(SENT.getTime() + 60_000),
        contactId,
        ctwaClid: `Ctwa${who}Thread`,
        clickedAt: SENT,
        sender: { connectionId: conn, referral: referral(who), firstTouchAt: SENT, ...o },
      });
    const phoneChat = await mk(A, connA, victim.id, 'phoneVictim', { waId: '971500066911' });
    const providerChat = await mk(A, connA, victim.id, 'providerVictim', {
      waId: 'provider-user-sender-9001',
      kind: 'provider_user',
    });
    const bystanderChat = await mk(A, connA, bystander.id, 'bystander', { waId: '971500066913' });
    // the same number and the same referral in another business
    const elsewhereChat = await mk(B, connB, elsewhere.id, 'phoneVictim', { waId: '971500066911' });
    // planted: every row holds its referral and time, so the checks below mean something
    for (const c of [phoneChat, providerChat, bystanderChat, elsewhereChat]) {
      expect((await senderOf(c))?.first_touch_referral, c).not.toBeNull();
      expect((await senderOf(c))?.first_touch_at, c).toEqual(SENT);
    }
    expect((await senderOf(providerChat))?.sender_kind).toBe('provider_user');

    await eraseWithMessages(A, victim.id);
    // no worker has run: what is checked was done by the request itself
    for (const c of [phoneChat, providerChat])
      expect(await senderOf(c), `the sender row of an erased person ${c}`).toMatchObject({
        first_touch_referral: null,
        first_touch_at: null,
      });
    expect(
      await scan(A.tenantId, ['CtwaphoneVictimSender', 'CtwaproviderVictimSender', 'phoneVictim-sender']),
    ).toEqual([]);
    // the bystander's and the other business's rows are what they were
    expect(await referralOf(pg, bystanderChat)).toEqual(referral('bystander'));
    expect((await senderOf(bystanderChat))?.first_touch_at).toEqual(SENT);
    expect(await referralOf(pg, elsewhereChat)).toEqual(referral('phoneVictim'));
    expect((await senderOf(elsewhereChat))?.first_touch_at).toEqual(SENT);
    // and after the workers have run the same holds
    await drain();
    expect(await referralOf(pg, bystanderChat)).toEqual(referral('bystander'));
    expect(await referralOf(pg, elsewhereChat)).toEqual(referral('phoneVictim'));
  });

  it("a number that another Contact still uses: the row linked to the erased thread is emptied too and stays; the other Contact's own thread, its identifier and its sender row are untouched", async () => {
    const victim = await person(A, 'Shared Number Victim');
    const keeper = await person(A, 'Shared Number Keeper');
    const connA = await connection(t, A.tenantId);
    const shared = '971500066921';
    await t.db.withTenant(A.tenantId, (tx) =>
      addContactPoint(ctx(tx), keeper.id, { kind: 'phone', value: `+${shared}` }),
    );
    const sharedChat = await newChat(pg, A, {
      createdAt: new Date(SENT.getTime() + 60_000),
      contactId: victim.id,
      sender: { connectionId: connA, referral: referral('shared'), firstTouchAt: SENT, waId: shared },
    });
    const aloneChat = await newChat(pg, A, {
      createdAt: new Date(SENT.getTime() + 60_000),
      contactId: victim.id,
      sender: { connectionId: connA, referral: referral('alone'), firstTouchAt: SENT, waId: '971500066922' },
    });
    // the other Contact's own thread, with its own sender row and its own click id
    const keeperChat = await newChat(pg, A, {
      createdAt: new Date(SENT.getTime() + 60_000),
      contactId: keeper.id,
      ctwaClid: 'CtwaKeeperThread',
      clickedAt: SENT,
      sender: { connectionId: connA, referral: referral('keeper'), firstTouchAt: SENT, waId: '971500066923' },
    });
    await eraseWithMessages(A, victim.id);
    // the row linked to the erased thread: emptied (referral and time), though another Contact uses the number; the row stays
    expect(await senderOf(sharedChat)).toMatchObject({ first_touch_referral: null, first_touch_at: null });
    expect(
      (
        await pg.query(
          'select count(*)::int as n from inbound.whatsapp_conversation where tenant_id = $1 and contact_wa_id = $2',
          [A.tenantId, shared],
        )
      ).rows[0].n,
    ).toBe(1);
    // the number nobody else uses: emptied as well
    expect(await senderOf(aloneChat)).toMatchObject({ first_touch_referral: null, first_touch_at: null });
    // the other Contact's thread and its sender row: untouched (planted, so this is not an empty read)
    expect(await referralOf(pg, keeperChat)).toEqual(referral('keeper'));
    expect((await senderOf(keeperChat))?.first_touch_at).toEqual(SENT);
    expect(await identifierOf(pg, keeperChat)).toMatchObject({
      ctwa_clid: 'CtwaKeeperThread',
      clicked_at: SENT,
    });
  });
});
