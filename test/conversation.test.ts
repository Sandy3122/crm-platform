// Conversation shell (M1-13; PADR-014 amendment E, 05a:401/406, 09:211/309/310): a thread on one channel, linked to a
// Contact ('resolved') or held for staff ('held_for_staff', explicit Location), with write-once first-touch codes and
// erasable identifiers apart; message stubs are a manual log (no sending); linking locks the Contact (erased and
// merged Contacts refused), a linked thread cannot be re-linked, an Inquiry must belong to the thread's Contact; a
// merge moves the threads; erasing a Contact deletes message bodies, provider ids and identifiers in every channel (a
// scan of every table finds none) and keeps the row 'detached' with its channel, status, Location and codes; a restore
// copy-back never re-links nor brings bodies back; the hook is idempotent; feed and audit carry ids and codes only.
// Synthetic data only.
//
// Written from the spec (scratchpad m1-13-spec.md) before the code. Assumed beyond the spec:
// - createConversation / updateConversation return the ConversationRecord ({ id, version, ... });
//   recordMessageStub returns the MessageStubRecord ({ id, ... });
// - firstTouch input in camelCase (sourceCategory, campaignId, adsetId, adId, formId, organic, waSourceType,
//   firstTouchAt as a Date), stored in conversation.first_touch as snake_case codes with first_touch_at an ISO string;
//   identifiers in camelCase (ctwaClid, metaLeadId, waSourceUrl, waHeadline, rawSourceValue);
// - a missing Location for an unlinked thread and a bad first-touch code throw `bad_request` (the inquiry.first_touch
//   pattern the spec names; `validation_failed` does not exist in src/platform/http/problems.ts);
// - listMessages(tx, conversationId, { limit, after? }) answers the stubs in sent order;
// - listConversations(tx, { locations, limit, contactId?, status?, identityState?, channel?, after? });
// - conversationErasureHook returns { conversations, message_bodies, identifiers } (rows touched; message_bodies = stubs
//   whose body was nulled), so the erasure audit carries cleared_conversations / cleared_message_bodies /
//   cleared_identifiers;
// - recording a message on a 'detached' thread (an erased person's) answers conversation_closed (as the contract says).
import { randomBytes } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
  type ContactCtx,
  type ContactSnapshotRow,
  confirmMerge,
  contactErasureKind,
  copyBackContacts,
  createContact,
  eraseContact,
  proposeMerge,
} from '../src/modules/contact/index.ts';
import {
  type ConversationCtx,
  conversationErasureHook,
  conversationMergeMover,
  createConversation,
  getConversation,
  listConversations,
  listConversationsOfContact,
  listMessages,
  recordMessageStub,
  StaleConversationVersion,
  updateConversation,
} from '../src/modules/conversation/index.ts';
import { createInquiry, ensureInquirySetup, type InquiryCtx } from '../src/modules/inquiry/index.ts';
import { TestClock } from '../src/platform/clock/index.ts';
import { sql, type TenantTx } from '../src/platform/db/index.ts';
import { feedSequencerKind } from '../src/platform/feed/index.ts';
import { ProblemError } from '../src/platform/http/problems.ts';
import { uuidv7 } from '../src/platform/ids.ts';
import { Grants } from '../src/platform/policy/index.ts';
import { fingerprintKeys } from '../src/platform/retention/index.ts';
import { WorkerPool, WorkRegistry } from '../src/platform/work/index.ts';
import { createTestDb, makeTenant, type TestDb } from './support/db.ts';

let t: TestDb;
let A: Awaited<ReturnType<typeof makeTenant>>;
let B: Awaited<ReturnType<typeof makeTenant>>;
type T = typeof A;
const HOUR = 3_600_000;
const CHANNELS = ['whatsapp', 'sms', 'email', 'voice', 'webchat', 'other'] as const;
const clock = new TestClock('2026-11-09T08:00:00Z');
const registry = new WorkRegistry();
registry.register(feedSequencerKind(clock, () => registry));
const keys = fingerprintKeys(randomBytes(32));
const staff = uuidv7();
const ALL = new Grants(
  [
    'locations.view',
    'contacts.view',
    'retention_hold.view',
    'retention.manage',
    'inquiries.view',
    'inquiries.manage',
    'conversations.view',
    'conversations.manage',
    'health_data.view',
  ].map((permission) => ({ permission, scope: { type: 'tenant' as const } })),
);

const ctx = (tx: TenantTx): ConversationCtx => ({
  tx,
  clock,
  registry,
  actor: { actorType: 'membership', actorId: staff, correlationId: uuidv7() },
  origin: 'user',
});
const run = <R>(tenant: T, fn: (c: ConversationCtx) => Promise<R>) =>
  t.db.withTenant(tenant.tenantId, (tx) => fn(ctx(tx)));
const q = <R = Record<string, unknown>>(tenant: T, query: ReturnType<typeof sql>) =>
  t.db.withTenant(tenant.tenantId, async (tx) => (await query.execute(tx.db)).rows as R[]);
const loc = (tenant: T) => tenant.locationIds[0] as string;
const person = (tenant: T, name: string, locationId = loc(tenant)) =>
  run(tenant, (c) => createContact(c as ContactCtx, { name, locationId }));
const inquiryOf = (tenant: T, contactId: string) =>
  run(tenant, (c) => createInquiry(c as InquiryCtx, { contactId, locationId: loc(tenant) }));
const erase = (tenant: T, id: string) =>
  run(tenant, (c) =>
    eraseContact(c as ContactCtx, id, { keys, grants: ALL, hooks: [conversationErasureHook] }),
  );
interface ConversationRow {
  id: string;
  channel: string;
  contact_id: string | null;
  identity_state: string;
  location_id: string;
  inquiry_id: string | null;
  first_touch: Record<string, unknown>;
  flagged_for_staff: boolean;
  status: string;
  version: number;
}
interface StubRow {
  id: string;
  conversation_id: string;
  direction: string;
  body: string | null;
  provider_message_id: string | null;
  sent_at: Date;
}
const row = async (tenant: T, id: string) =>
  (await q<ConversationRow>(tenant, sql`select * from conversation.conversation where id = ${id}`))[0];
const stubs = (tenant: T, conversationId: string) =>
  q<StubRow>(
    tenant,
    sql`select * from conversation.message_stub where conversation_id = ${conversationId} order by sent_at, id`,
  );
const code = async (p: Promise<unknown>) => {
  try {
    await p;
    return 'ok';
  } catch (e) {
    if (e instanceof StaleConversationVersion) return 'stale';
    if (e instanceof ProblemError) return e.code;
    throw e;
  }
};
/** the SQLSTATE of a refused statement */
const pgCode = async (p: Promise<unknown>) => {
  try {
    await p;
    return 'ok';
  } catch (e) {
    return (e as { code?: string }).code ?? String(e);
  }
};
const drainD = async () => {
  const pool = new WorkerPool(t.db, registry, clock, { pool: 'd', workerId: 'conv', concurrency: 2 });
  for (let i = 0; i < 50; i++) if ((await pool.runOnce()).length === 0) return;
};
const secondLocation = (tenant: T) =>
  t.db.withTenant(tenant.tenantId, async (tx) => {
    const r = await tx.db
      .insertInto('platform.location')
      .values({ name: `Annex ${uuidv7()}`, country_code: 'AE', time_zone: 'Asia/Dubai', phone_country: 'AE' })
      .returning('id')
      .executeTakeFirstOrThrow();
    return r.id;
  });

/** Every row of every table in the database, as text, that contains one of the needles (case-insensitive). */
async function scan(needles: string[]): Promise<Record<string, number>> {
  const c = await t.raw('postgres');
  const tables = (
    await c.query<{ name: string }>(
      `select format('%I.%I', n.nspname, c.relname) as name
         from pg_class c join pg_namespace n on n.oid = c.relnamespace
        where c.relkind in ('r', 'p') and n.nspname not in ('pg_catalog', 'information_schema', 'pg_toast')
        order by 1`,
    )
  ).rows;
  const hits: Record<string, number> = {};
  for (const { name } of tables) {
    const r = await c.query<{ n: string }>(
      `select count(*)::text as n from ${name} x where ${needles.map((_, i) => `strpos(lower(x::text), $${i + 1}) > 0`).join(' or ')}`,
      needles.map((n) => n.toLowerCase()),
    );
    if (Number(r.rows[0]?.n) > 0) hits[name] = Number(r.rows[0]?.n);
  }
  return hits;
}

beforeAll(async () => {
  t = await createTestDb({ appPoolSize: 8 });
  registry.register(contactErasureKind(t.db));
  A = await makeTenant(t.db, 'Conversation A', 'AE');
  B = await makeTenant(t.db, 'Conversation B', 'IN');
  await run(A, (c) => ensureInquirySetup(c as InquiryCtx));
  await run(B, (c) => ensureInquirySetup(c as InquiryCtx));
});
afterAll(async () => {
  await t?.dispose();
});

describe('creating a conversation', () => {
  it('with a Contact it is resolved and takes the Contact’s Location; feed and audit carry ids and codes only', async () => {
    const annex = await secondLocation(A);
    const p = await person(A, 'Thread Owner Quillabrand', annex);
    const conv = await run(A, (c) =>
      createConversation(c, {
        channel: 'whatsapp',
        contactId: p.id,
        firstTouch: { sourceCategory: 'whatsapp_ad', campaignId: 'cmp_771', adId: 'ad_42', organic: false },
        identifiers: { ctwaClid: 'ctwa-Brovindle-001', waHeadline: 'Whitening for Brovindle' },
      }),
    );
    expect(conv).toMatchObject({ id: conv.id, version: 1 });
    expect(await row(A, conv.id)).toMatchObject({
      channel: 'whatsapp',
      contact_id: p.id,
      identity_state: 'resolved',
      location_id: annex,
      inquiry_id: null,
      flagged_for_staff: false,
      status: 'open',
      version: 1,
    });
    expect((await row(A, conv.id))?.first_touch).toMatchObject({
      source_category: 'whatsapp_ad',
      campaign_id: 'cmp_771',
      ad_id: 'ad_42',
    });
    // identifiers live apart and never in the first-touch codes
    expect(JSON.stringify((await row(A, conv.id))?.first_touch)).not.toMatch(/Brovindle/);
    expect(
      await q(
        A,
        sql`select ctwa_clid from conversation.conversation_identifier where conversation_id = ${conv.id}`,
      ),
    ).toEqual([{ ctwa_clid: 'ctwa-Brovindle-001' }]);
    expect(await t.db.withTenant(A.tenantId, (tx) => getConversation(tx, conv.id))).toMatchObject({
      id: conv.id,
    });
    const ofContact = await t.db.withTenant(A.tenantId, (tx) =>
      listConversationsOfContact(tx, p.id, { locations: 'all', limit: 500 }),
    );
    expect(ofContact.map((x) => x.id)).toEqual([conv.id]);

    const feed = await q<{ entity_type: string; op: string }>(
      A,
      sql`select entity_type, op from platform.change_entry where entity_id = ${conv.id}`,
    );
    expect(feed).toEqual([{ entity_type: 'conversation', op: 'created' }]);
    const audit = await q<{ action: string }>(
      A,
      sql`select action from platform.audit_log where entity_id = ${conv.id}`,
    );
    expect(audit.map((a) => a.action)).toEqual(['conversation.created']);
    const all = await q(
      A,
      sql`select row_to_json(x)::text as j from platform.change_entry x where entity_id = ${conv.id}
          union all
          select row_to_json(y)::text from platform.audit_log y where entity_id = ${conv.id}`,
    );
    expect(JSON.stringify(all)).not.toMatch(/Brovindle|Quillabrand/);
  });

  it('without a Contact it is held for staff and needs an explicit Location (bad_request without one)', async () => {
    const held = await run(A, (c) => createConversation(c, { channel: 'sms', locationId: loc(A) }));
    expect(await row(A, held.id)).toMatchObject({
      contact_id: null,
      identity_state: 'held_for_staff',
      location_id: loc(A),
      status: 'open',
    });
    expect(await code(run(A, (c) => createConversation(c, { channel: 'sms' })))).toBe('bad_request');
    // an unknown Location is refused like a missing one
    expect(await code(run(A, (c) => createConversation(c, { channel: 'sms', locationId: uuidv7() })))).toBe(
      'bad_request',
    );
    const listed = await t.db.withTenant(A.tenantId, (tx) =>
      listConversations(tx, { locations: 'all', limit: 500, identityState: 'held_for_staff' }),
    );
    expect(listed.map((x) => x.id)).toContain(held.id);
    expect(listed.every((x) => (x as { identityState?: string }).identityState !== 'resolved')).toBe(true);
  });

  it('refuses a bad channel, a bad first-touch code, an over-long identifier, an erased, a merged or an unknown Contact', async () => {
    const before = (
      await q<{ n: number }>(A, sql`select count(*)::int as n from conversation.conversation`)
    )[0]?.n;
    expect(
      await code(run(A, (c) => createConversation(c, { channel: 'fax' as never, locationId: loc(A) }))),
    ).toBe('bad_request');
    for (const firstTouch of [
      { sourceCategory: 'Our Instagram Page' },
      { campaignId: 'campaign with spaces' },
      { waSourceType: 'x'.repeat(101) },
    ])
      expect(
        await code(
          run(A, (c) => createConversation(c, { channel: 'whatsapp', locationId: loc(A), firstTouch })),
        ),
        JSON.stringify(firstTouch),
      ).toBe('bad_request');
    expect(
      await code(
        run(A, (c) =>
          createConversation(c, {
            channel: 'whatsapp',
            locationId: loc(A),
            identifiers: { waHeadline: 'h'.repeat(501) },
          }),
        ),
      ),
    ).toBe('bad_request');
    const gone = await person(A, 'Create Erased Velmorrow');
    await erase(A, gone.id);
    expect(await code(run(A, (c) => createConversation(c, { channel: 'email', contactId: gone.id })))).toBe(
      'record_erased',
    );
    const dup = await person(A, 'Create Merge Dup Ostravel');
    const keep = await person(A, 'Create Merge Keep Ostravel');
    const m = await run(A, (c) => proposeMerge(c as ContactCtx, { loserId: dup.id, survivorId: keep.id }));
    await run(A, (c) => confirmMerge(c as ContactCtx, m.id, { movers: [conversationMergeMover] }));
    expect(await code(run(A, (c) => createConversation(c, { channel: 'email', contactId: dup.id })))).toBe(
      'record_merged',
    );
    expect(await code(run(A, (c) => createConversation(c, { channel: 'email', contactId: uuidv7() })))).toBe(
      'not_found',
    );
    const after = (
      await q<{ n: number }>(A, sql`select count(*)::int as n from conversation.conversation`)
    )[0]?.n;
    expect(after).toBe(before);
  });

  it('an Inquiry given at create must belong to the thread’s Contact (conversation_subject_mismatch)', async () => {
    const p = await person(A, 'Create Subject Owner');
    const other = await person(A, 'Create Subject Other');
    const own = await inquiryOf(A, p.id);
    const foreign = await inquiryOf(A, other.id);
    const ok = await run(A, (c) =>
      createConversation(c, { channel: 'voice', contactId: p.id, inquiryId: own.id }),
    );
    expect((await row(A, ok.id))?.inquiry_id).toBe(own.id);
    expect(
      await code(
        run(A, (c) => createConversation(c, { channel: 'voice', contactId: p.id, inquiryId: foreign.id })),
      ),
    ).toBe('conversation_subject_mismatch');
    // an unlinked thread cannot name an Inquiry at all
    expect(
      await code(
        run(A, (c) => createConversation(c, { channel: 'voice', locationId: loc(A), inquiryId: own.id })),
      ),
    ).toBe('conversation_subject_mismatch');
  });
});

describe('what the database itself refuses (each fails on purpose, each next to an accepted control)', () => {
  it('first touch, channel, ids and creation time are write-once for the application role (42501)', async () => {
    const p = await person(A, 'Write Once Owner');
    const conv = await run(A, (c) =>
      createConversation(c, {
        channel: 'webchat',
        contactId: p.id,
        firstTouch: { sourceCategory: 'website' },
      }),
    );
    const now = clock.now();
    // control: an updatable column is accepted
    expect(
      await pgCode(
        q(A, sql`update conversation.conversation set flagged_for_staff = true where id = ${conv.id}`),
      ),
    ).toBe('ok');
    const refused: [string, ReturnType<typeof sql>][] = [
      [
        'first_touch',
        sql`update conversation.conversation set first_touch = '{"source_category":"other"}'::jsonb where id = ${conv.id}`,
      ],
      ['channel', sql`update conversation.conversation set channel = 'sms' where id = ${conv.id}`],
      ['created_at', sql`update conversation.conversation set created_at = ${now} where id = ${conv.id}`],
      ['id', sql`update conversation.conversation set id = ${uuidv7()} where id = ${conv.id}`],
    ];
    for (const [name, stmt] of refused) expect(await pgCode(q(A, stmt)), name).toBe('42501');
    expect((await row(A, conv.id))?.first_touch).toMatchObject({ source_category: 'website' });
    expect((await row(A, conv.id))?.channel).toBe('webchat');
  });

  it('message stubs: only body and provider id are updatable, never deleted; identifiers are never updated', async () => {
    const conv = await run(A, (c) => createConversation(c, { channel: 'sms', locationId: loc(A) }));
    const m = await run(A, (c) => recordMessageStub(c, conv.id, { direction: 'inbound', body: 'stub text' }));
    await run(A, (c) =>
      createConversation(c, {
        channel: 'whatsapp',
        locationId: loc(A),
        identifiers: { ctwaClid: 'ctwa-write-once' },
      }),
    );
    const now = clock.now();
    expect(
      await pgCode(q(A, sql`update conversation.message_stub set body = null where id = ${m.id}`)),
      'control body',
    ).toBe('ok');
    // the erasure grant lets crm_app UPDATE body and provider_message_id, but only to CLEAR them: the guard trigger
    // (not a grant) refuses rewriting one value to another, so the grant can never be used to alter a message
    const guardConv = await run(A, (c) => createConversation(c, { channel: 'sms', locationId: loc(A) }));
    const m2 = await run(A, (c) =>
      recordMessageStub(c, guardConv.id, { direction: 'inbound', body: 'original text' }),
    );
    expect(
      await pgCode(q(A, sql`update conversation.message_stub set body = 'altered text' where id = ${m2.id}`)),
      'rewrite body (guard trigger)',
    ).toBe('23514');
    expect(
      await pgCode(
        q(A, sql`update conversation.message_stub set provider_message_id = 'new-id' where id = ${m2.id}`),
      ),
      'rewrite provider id with none set (guard trigger)',
    ).toBe('23514');
    expect((await stubs(A, guardConv.id)).find((s) => s.id === m2.id)?.body).toBe('original text');
    const refused: [string, ReturnType<typeof sql>][] = [
      ['direction', sql`update conversation.message_stub set direction = 'outbound' where id = ${m.id}`],
      ['sent_at', sql`update conversation.message_stub set sent_at = ${now} where id = ${m.id}`],
      [
        'conversation_id',
        sql`update conversation.message_stub set conversation_id = ${conv.id} where id = ${m.id}`,
      ],
      ['delete stub', sql`delete from conversation.message_stub where id = ${m.id}`],
      // the columns outside the granted ones (M16-06a grants the click id, its time, the ad address, headline, ad id and type)
      [
        'identifier meta lead id',
        sql`update conversation.conversation_identifier set meta_lead_id = 'x' where ctwa_clid = 'ctwa-write-once'`,
      ],
      [
        'identifier raw value',
        sql`update conversation.conversation_identifier set raw_source_value = 'x' where ctwa_clid = 'ctwa-write-once'`,
      ],
      [
        'identifier conversation id',
        sql`update conversation.conversation_identifier set conversation_id = ${conv.id} where ctwa_clid = 'ctwa-write-once'`,
      ],
    ];
    for (const [name, stmt] of refused) expect(await pgCode(q(A, stmt)), name).toBe('42501');
    // M16-06a: the click id may be emptied or filled, never changed to another value: the trigger refuses (23514), not the grant
    expect(
      await pgCode(
        q(
          A,
          sql`update conversation.conversation_identifier set ctwa_clid = 'x' where ctwa_clid = 'ctwa-write-once'`,
        ),
      ),
      'identifier update to another value',
    ).toBe('23514');
    expect(
      await pgCode(
        q(
          A,
          sql`update conversation.conversation_identifier set wa_headline = 'x' where ctwa_clid = 'ctwa-write-once'`,
        ),
      ),
      'an empty place is filled',
    ).toBe('ok');
    expect(
      await pgCode(
        q(
          A,
          sql`update conversation.conversation_identifier set wa_headline = 'y' where ctwa_clid = 'ctwa-write-once'`,
        ),
      ),
      'a filled place is not changed',
    ).toBe('23514');
    expect((await stubs(A, conv.id)).map((s) => s.direction)).toEqual(['inbound']);
  });

  it('check constraints: identity state matches the link, channel and direction enums, body length (23514)', async () => {
    const p = await person(A, 'Check Owner Ravenmoor');
    const now = clock.now();
    const insert = (cols: { contact_id: string | null; identity_state: string; channel?: string }) =>
      pgCode(
        q(
          A,
          sql`insert into conversation.conversation (channel, contact_id, identity_state, location_id, status, version, created_at, updated_at)
              values (${cols.channel ?? 'sms'}, ${cols.contact_id}, ${cols.identity_state}, ${loc(A)}, 'open', 1, ${now}, ${now})`,
        ),
      );
    expect(await insert({ contact_id: p.id, identity_state: 'resolved' })).toBe('ok');
    expect(await insert({ contact_id: null, identity_state: 'held_for_staff' })).toBe('ok');
    expect(await insert({ contact_id: null, identity_state: 'detached' })).toBe('ok');
    expect(await insert({ contact_id: null, identity_state: 'resolved' })).toBe('23514');
    expect(await insert({ contact_id: p.id, identity_state: 'held_for_staff' })).toBe('23514');
    expect(await insert({ contact_id: p.id, identity_state: 'detached' })).toBe('23514');
    expect(await insert({ contact_id: null, identity_state: 'unknown' })).toBe('23514');
    expect(await insert({ contact_id: null, identity_state: 'held_for_staff', channel: 'fax' })).toBe(
      '23514',
    );

    const conv = await run(A, (c) => createConversation(c, { channel: 'email', locationId: loc(A) }));
    const stub = (direction: string, body: string | null) =>
      pgCode(
        q(
          A,
          sql`insert into conversation.message_stub (conversation_id, direction, body, sent_at)
              values (${conv.id}, ${direction}, ${body}, ${now})`,
        ),
      );
    expect(await stub('inbound', 'y'.repeat(10_000))).toBe('ok');
    expect(await stub('inbound', 'y'.repeat(10_001))).toBe('23514');
    expect(await stub('sideways', null)).toBe('23514');
  });

  it('one provider message id makes one stub per tenant (23505); the same id in another tenant is accepted', async () => {
    const pid = `wamid.${uuidv7()}`;
    const ca = await run(A, (c) => createConversation(c, { channel: 'whatsapp', locationId: loc(A) }));
    const cb = await run(B, (c) => createConversation(c, { channel: 'whatsapp', locationId: loc(B) }));
    const now = clock.now();
    const ins = (tenant: T, convId: string) =>
      pgCode(
        q(
          tenant,
          sql`insert into conversation.message_stub (conversation_id, direction, provider_message_id, sent_at)
              values (${convId}, 'inbound', ${pid}, ${now})`,
        ),
      );
    expect(await ins(A, ca.id)).toBe('ok');
    expect(await ins(A, ca.id)).toBe('23505');
    expect(await ins(B, cb.id)).toBe('ok');
    // many stubs without a provider id are fine (the unique index is partial)
    for (let i = 0; i < 2; i++)
      expect(
        await pgCode(
          q(
            A,
            sql`insert into conversation.message_stub (conversation_id, direction, sent_at) values (${ca.id}, 'outbound', ${now})`,
          ),
        ),
      ).toBe('ok');
  });
});

describe('message stubs (a manual log, no sending)', () => {
  it('a repeated provider message id (a retried webhook) is a clean refusal, never a raw database error', async () => {
    const conv = await run(A, (c) => createConversation(c, { channel: 'whatsapp', locationId: loc(A) }));
    const pid = `wamid.${uuidv7()}`;
    await run(A, (c) => recordMessageStub(c, conv.id, { direction: 'inbound', providerMessageId: pid }));
    expect(
      await code(
        run(A, (c) => recordMessageStub(c, conv.id, { direction: 'inbound', providerMessageId: pid })),
      ),
    ).toBe('bad_request');
  });

  it('records inbound and outbound stubs with the given sent time; feed updated and audit carry ids and direction only', async () => {
    const p = await person(A, 'Stub Owner Pellicorne');
    const conv = await run(A, (c) => createConversation(c, { channel: 'whatsapp', contactId: p.id }));
    const sent = new Date(clock.now().getTime() - 2 * HOUR);
    const m1 = await run(A, (c) =>
      recordMessageStub(c, conv.id, {
        direction: 'inbound',
        body: 'My Zentravolt crown is loose',
        providerMessageId: 'wamid.stub-001',
        sentAt: sent,
      }),
    );
    const m2 = await run(A, (c) => recordMessageStub(c, conv.id, { direction: 'outbound' }));
    expect(m1.id).not.toBe(m2.id);
    const rows = await stubs(A, conv.id);
    expect(rows.map((r) => [r.id, r.direction, r.body, r.provider_message_id])).toEqual([
      [m1.id, 'inbound', 'My Zentravolt crown is loose', 'wamid.stub-001'],
      [m2.id, 'outbound', null, null],
    ]);
    expect(rows[0]?.sent_at.getTime()).toBe(sent.getTime());
    expect(rows[1]?.sent_at.getTime()).toBe(clock.now().getTime());
    const listed = await t.db.withTenant(A.tenantId, (tx) => listMessages(tx, conv.id, { limit: 50 }));
    expect(listed.map((x) => x.id)).toEqual([m1.id, m2.id]);

    const feed = await q<{ op: string }>(
      A,
      sql`select op from platform.change_entry where entity_id = ${conv.id} order by id`,
    );
    expect(feed.map((f) => f.op)).toEqual(['created', 'updated', 'updated']);
    const audit = await q<{ action: string }>(
      A,
      sql`select action from platform.audit_log where entity_id = ${conv.id} order by at, id`,
    );
    expect(audit.filter((a) => a.action === 'conversation.message_recorded')).toHaveLength(2);
    // the body is in the stub table only: never in the feed, the audit or anywhere else
    expect(await scan(['Zentravolt'])).toEqual({ 'conversation.message_stub': 1 });
  });

  it('a closed conversation refuses a new stub (conversation_closed); reopened it accepts one', async () => {
    const conv = await run(A, (c) => createConversation(c, { channel: 'email', locationId: loc(A) }));
    await run(A, (c) => updateConversation(c, conv.id, { status: 'closed' }));
    expect(
      await code(
        run(A, (c) => recordMessageStub(c, conv.id, { direction: 'inbound', body: 'Closed Ymberlotte' })),
      ),
    ).toBe('conversation_closed');
    expect(await stubs(A, conv.id)).toEqual([]);
    await run(A, (c) => updateConversation(c, conv.id, { status: 'open' }));
    expect(await code(run(A, (c) => recordMessageStub(c, conv.id, { direction: 'inbound' })))).toBe('ok');
  });

  it('refuses a body over 10 000 characters, a bad direction and an unknown conversation', async () => {
    const conv = await run(A, (c) => createConversation(c, { channel: 'sms', locationId: loc(A) }));
    expect(
      await code(
        run(A, (c) => recordMessageStub(c, conv.id, { direction: 'inbound', body: 'z'.repeat(10_001) })),
      ),
    ).toBe('bad_request');
    expect(await code(run(A, (c) => recordMessageStub(c, conv.id, { direction: 'sideways' as never })))).toBe(
      'bad_request',
    );
    expect(await code(run(A, (c) => recordMessageStub(c, uuidv7(), { direction: 'inbound' })))).toBe(
      'not_found',
    );
    expect(await code(run(A, (c) => recordMessageStub(c, 'not-a-uuid', { direction: 'inbound' })))).toBe(
      'not_found',
    );
    expect(await stubs(A, conv.id)).toEqual([]);
  });
});

describe('linking and changing a conversation', () => {
  it('a held thread is resolved by linking a Contact (Location follows the Contact); a second link is refused', async () => {
    const annex = await secondLocation(A);
    const p = await person(A, 'Link Owner Dravelin', annex);
    const other = await person(A, 'Link Other Dravelin');
    const conv = await run(A, (c) => createConversation(c, { channel: 'whatsapp', locationId: loc(A) }));
    const linked = await run(A, (c) =>
      updateConversation(c, conv.id, { contactId: p.id, expectedVersion: 1 }),
    );
    expect(linked.version).toBe(2);
    expect(await row(A, conv.id)).toMatchObject({
      contact_id: p.id,
      identity_state: 'resolved',
      location_id: annex,
      version: 2,
    });
    expect(await code(run(A, (c) => updateConversation(c, conv.id, { contactId: other.id })))).toBe(
      'conversation_already_linked',
    );
    // linking the same Contact again is also a re-link, not a silent success that bumps nothing
    expect(await code(run(A, (c) => updateConversation(c, conv.id, { contactId: p.id })))).toBe(
      'conversation_already_linked',
    );
    expect((await row(A, conv.id))?.contact_id).toBe(p.id);
    const audit = await q<{ action: string }>(
      A,
      sql`select action from platform.audit_log where entity_id = ${conv.id} order by at, id`,
    );
    expect(audit.map((a) => a.action)).toEqual(['conversation.created', 'conversation.updated']);
  });

  it('linking refuses an erased (410 shape), a merged or an unknown Contact and leaves the thread held', async () => {
    const conv = await run(A, (c) => createConversation(c, { channel: 'sms', locationId: loc(A) }));
    const gone = await person(A, 'Link Erased Halvane');
    await erase(A, gone.id);
    expect(await code(run(A, (c) => updateConversation(c, conv.id, { contactId: gone.id })))).toBe(
      'record_erased',
    );
    const dup = await person(A, 'Link Merge Dup');
    const keep = await person(A, 'Link Merge Keep');
    const m = await run(A, (c) => proposeMerge(c as ContactCtx, { loserId: dup.id, survivorId: keep.id }));
    await run(A, (c) => confirmMerge(c as ContactCtx, m.id, { movers: [conversationMergeMover] }));
    expect(await code(run(A, (c) => updateConversation(c, conv.id, { contactId: dup.id })))).toBe(
      'record_merged',
    );
    expect(await code(run(A, (c) => updateConversation(c, conv.id, { contactId: uuidv7() })))).toBe(
      'not_found',
    );
    expect(await row(A, conv.id)).toMatchObject({
      contact_id: null,
      identity_state: 'held_for_staff',
      version: 1,
    });
  });

  it('an Inquiry needs a resolved thread and the same Contact (conversation_subject_mismatch); it can be cleared', async () => {
    const p = await person(A, 'Inquiry Owner Morvath');
    const other = await person(A, 'Inquiry Other Morvath');
    const own = await inquiryOf(A, p.id);
    const foreign = await inquiryOf(A, other.id);
    const held = await run(A, (c) => createConversation(c, { channel: 'email', locationId: loc(A) }));
    expect(await code(run(A, (c) => updateConversation(c, held.id, { inquiryId: own.id })))).toBe(
      'conversation_subject_mismatch',
    );
    const conv = await run(A, (c) => createConversation(c, { channel: 'email', contactId: p.id }));
    expect(await code(run(A, (c) => updateConversation(c, conv.id, { inquiryId: foreign.id })))).toBe(
      'conversation_subject_mismatch',
    );
    await run(A, (c) => updateConversation(c, conv.id, { inquiryId: own.id }));
    expect((await row(A, conv.id))?.inquiry_id).toBe(own.id);
    await run(A, (c) => updateConversation(c, conv.id, { inquiryId: null }));
    expect((await row(A, conv.id))?.inquiry_id).toBeNull();
  });

  it('flag, close, move Location with a version; a stale version is refused (StaleConversationVersion)', async () => {
    const annex = await secondLocation(A);
    const conv = await run(A, (c) => createConversation(c, { channel: 'voice', locationId: loc(A) }));
    const flagged = await run(A, (c) =>
      updateConversation(c, conv.id, { flaggedForStaff: true, expectedVersion: 1 }),
    );
    expect(flagged.version).toBe(2);
    expect(
      await code(run(A, (c) => updateConversation(c, conv.id, { status: 'closed', expectedVersion: 1 }))),
    ).toBe('stale');
    await run(A, (c) =>
      updateConversation(c, conv.id, { locationId: annex, status: 'closed', expectedVersion: 2 }),
    );
    expect(await row(A, conv.id)).toMatchObject({
      flagged_for_staff: true,
      status: 'closed',
      location_id: annex,
      version: 3,
    });
    expect(await code(run(A, (c) => updateConversation(c, conv.id, { status: 'archived' as never })))).toBe(
      'bad_request',
    );
    const feed = await q<{ op: string }>(
      A,
      sql`select op from platform.change_entry where entity_id = ${conv.id} order by id`,
    );
    expect(feed.map((f) => f.op)).toEqual(['created', 'updated', 'updated']);
  });
});

describe('merge', () => {
  it('a merge moves the loser’s threads to the survivor, counts them, bumps the version; the state stays resolved', async () => {
    const dup = await person(A, 'Mover Dup Calvessa');
    const keep = await person(A, 'Mover Keep Calvessa');
    const c1 = await run(A, (c) => createConversation(c, { channel: 'whatsapp', contactId: dup.id }));
    const c2 = await run(A, (c) => createConversation(c, { channel: 'email', contactId: dup.id }));
    const c3 = await run(A, (c) => createConversation(c, { channel: 'sms', contactId: keep.id }));
    const m = await run(A, (c) => proposeMerge(c as ContactCtx, { loserId: dup.id, survivorId: keep.id }));
    const done = await run(A, (c) =>
      confirmMerge(c as ContactCtx, m.id, { movers: [conversationMergeMover] }),
    );
    expect(done.moved).toMatchObject({ conversations: 2 });
    for (const id of [c1.id, c2.id])
      expect(await row(A, id)).toMatchObject({ contact_id: keep.id, identity_state: 'resolved', version: 2 });
    expect(await row(A, c3.id)).toMatchObject({ contact_id: keep.id, version: 1 });
    expect(await q(A, sql`select id from conversation.conversation where contact_id = ${dup.id}`)).toEqual(
      [],
    );
    const feed = await q<{ op: string }>(
      A,
      sql`select op from platform.change_entry where entity_id = ${c1.id} order by id`,
    );
    expect(feed.map((f) => f.op)).toEqual(['created', 'updated']);
  });
});

describe('erasure (amendment E: the thread stays, the person leaves it)', () => {
  it('in every channel bodies, provider ids and identifiers are gone (scan of every table); the row stays detached with its codes', async () => {
    const p = await person(A, 'Erase Owner Thraxwell');
    const bystander = await person(A, 'Erase Bystander Thraxwell');
    const convs: string[] = [];
    for (const channel of CHANNELS) {
      const conv = await run(A, (c) =>
        createConversation(c, {
          channel,
          contactId: p.id,
          firstTouch: { sourceCategory: 'meta_ads', campaignId: `cmp_${channel}`, adsetId: 'set_9' },
          identifiers:
            channel === 'whatsapp'
              ? {
                  ctwaClid: 'clid-Vorquentis-01',
                  waHeadline: 'Vorquentis smile offer',
                  rawSourceValue: 'raw-Vorquentis',
                  metaLeadId: 'lead-Vorquentis',
                  waSourceUrl: 'https://ads.example.com/Vorquentis',
                }
              : undefined,
        }),
      );
      convs.push(conv.id);
      await run(A, (c) =>
        recordMessageStub(c, conv.id, {
          direction: 'inbound',
          body: `Gralmiphor ache via ${channel}`,
          providerMessageId: `pmid-Skarnwell-${channel}`,
        }),
      );
      await run(A, (c) =>
        recordMessageStub(c, conv.id, { direction: 'outbound', body: `Reply Gralmiphor ${channel}` }),
      );
    }
    await run(A, (c) =>
      updateConversation(c, convs[1] as string, { status: 'closed', flaggedForStaff: true }),
    );
    const kept = await run(A, (c) => createConversation(c, { channel: 'sms', contactId: bystander.id }));
    await run(A, (c) =>
      recordMessageStub(c, kept.id, { direction: 'inbound', body: 'Bystander Ellowmere text' }),
    );
    const before = new Map<string, { sent: number[]; direction: string[]; version: number }>();
    for (const id of convs) {
      const s = await stubs(A, id);
      before.set(id, {
        sent: s.map((x) => x.sent_at.getTime()),
        direction: s.map((x) => x.direction),
        version: (await row(A, id))?.version ?? 0,
      });
    }

    const needles = ['Gralmiphor', 'Skarnwell', 'Vorquentis'];
    // the scan is trusted because it finds every value first, and only in the conversation tables
    expect(await scan(needles)).toEqual({
      'conversation.message_stub': CHANNELS.length * 2,
      'conversation.conversation_identifier': 1,
    });

    await erase(A, p.id);
    await drainD();
    expect(await scan(needles)).toEqual({});
    for (const [i, id] of convs.entries()) {
      const r = await row(A, id);
      expect(r, CHANNELS[i]).toMatchObject({
        channel: CHANNELS[i],
        contact_id: null,
        identity_state: 'detached',
        location_id: loc(A),
        status: i === 1 ? 'closed' : 'open',
        flagged_for_staff: i === 1,
        version: (before.get(id)?.version ?? 0) + 1,
      });
      expect(r?.first_touch).toMatchObject({
        source_category: 'meta_ads',
        campaign_id: `cmp_${CHANNELS[i]}`,
      });
      const s = await stubs(A, id);
      expect(s.every((x) => x.body === null && x.provider_message_id === null)).toBe(true);
      expect({ sent: s.map((x) => x.sent_at.getTime()), direction: s.map((x) => x.direction) }).toEqual({
        sent: before.get(id)?.sent,
        direction: before.get(id)?.direction,
      });
      const feed = await q<{ op: string }>(
        A,
        sql`select op from platform.change_entry where entity_id = ${id} order by id`,
      );
      expect(feed.at(-1)?.op).toBe('updated');
    }
    expect(
      await q(
        A,
        sql`select 1 from conversation.conversation_identifier where conversation_id = any(${convs})`,
      ),
    ).toEqual([]);
    // another Contact's thread keeps its body
    expect((await stubs(A, kept.id))[0]?.body).toBe('Bystander Ellowmere text');
    expect((await row(A, kept.id))?.identity_state).toBe('resolved');
    const audit = await q<{ data: Record<string, number> }>(
      A,
      sql`select data from platform.audit_log where action = 'contact.erasure_hooks' and entity_id = ${p.id}`,
    );
    expect(audit[0]?.data).toMatchObject({
      cleared_conversations: CHANNELS.length,
      cleared_message_bodies: CHANNELS.length * 2,
      cleared_identifiers: 1,
    });

    // a detached thread is the clinic's record: it stays listed and readable
    expect(await t.db.withTenant(A.tenantId, (tx) => getConversation(tx, convs[0] as string))).toMatchObject({
      id: convs[0],
    });
    // the hook is idempotent: a second run finds nothing more to clear
    const again = await run(A, (c) => conversationErasureHook(c as ContactCtx, { erasedIds: [p.id] }));
    expect(Object.values(again).every((n) => n === 0)).toBe(true);
    expect(await scan(needles)).toEqual({});
  });

  it('a stub recorded on a detached thread is refused: nothing new lands on an erased person’s thread', async () => {
    const p = await person(A, 'Detached Owner Quorbel');
    const theirInquiry = await inquiryOf(A, p.id);
    const conv = await run(A, (c) =>
      createConversation(c, { channel: 'whatsapp', contactId: p.id, inquiryId: theirInquiry.id }),
    );
    await erase(A, p.id);
    expect((await row(A, conv.id))?.identity_state).toBe('detached');
    // the erased person's Inquiry id is also cleared: otherwise linking the thread to someone else would attach
    // the erased person's (anonymised) Inquiry to the new Contact's thread, defeating conversation_subject_mismatch
    expect((await row(A, conv.id))?.inquiry_id).toBeNull();
    expect(
      await code(
        run(A, (c) => recordMessageStub(c, conv.id, { direction: 'inbound', body: 'After Quorbel left' })),
      ),
    ).toBe('conversation_closed');
    expect(await stubs(A, conv.id)).toEqual([]);
    // a detached thread may be resolved again by linking another Contact (null -> value)
    const next = await person(A, 'Detached New Owner');
    await run(A, (c) => updateConversation(c, conv.id, { contactId: next.id }));
    expect(await row(A, conv.id)).toMatchObject({
      contact_id: next.id,
      identity_state: 'resolved',
      inquiry_id: null,
    });
  });

  it('a restore copy-back of the Contact never re-links the thread nor brings a body back', async () => {
    const rec = await person(A, 'Restorable Wendrapike');
    const conv = await run(A, (c) =>
      createConversation(c, {
        channel: 'email',
        contactId: rec.id,
        identifiers: { metaLeadId: 'lead-Wendrapike' },
      }),
    );
    await run(A, (c) =>
      recordMessageStub(c, conv.id, { direction: 'inbound', body: 'Wendrapike filling question' }),
    );
    const backup = (await t.db.withTenant(A.tenantId, (tx) =>
      tx.db.selectFrom('contact.contact').selectAll().where('id', '=', rec.id).execute(),
    )) as unknown as ContactSnapshotRow[];
    await erase(A, rec.id);
    await drainD();
    const c = await t.raw('postgres');
    await c.query(`delete from contact.contact_point_link where contact_id = $1`, [rec.id]);
    await c.query(`delete from contact.consent where contact_id = $1`, [rec.id]);
    await c.query(`delete from contact.contact where id = $1`, [rec.id]);
    expect(await run(A, (cx) => copyBackContacts(cx as ContactCtx, backup))).toEqual({
      copied: 0,
      skippedErased: 1,
      skippedLive: 0,
    });
    expect(await row(A, conv.id)).toMatchObject({ contact_id: null, identity_state: 'detached' });
    expect((await stubs(A, conv.id)).map((s) => s.body)).toEqual([null]);
    expect(await scan(['Wendrapike'])).toEqual({});
  });
});
