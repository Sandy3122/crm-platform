// Conversation isolation and races (M1-13; PADR-003, 019, 020, 014 amendment E): tenant B sees none of A's
// conversation, identifier or message rows and sees its own; a write naming another tenant is refused by the policy;
// composite foreign keys refuse cross-tenant pointers (each next to the same statement accepted in A); the merge mover
// and the erasure hook touch only their tenant; B's commands on A's ids answer like unknown ones. Races (5 rounds
// each, each must fail if its lock is removed): linking a Contact vs its erasure never leaves a resolved thread on an
// erased Contact; logging a message vs the erasure leaves no body behind; two PATCHes with one expected version (one
// stale); a merge vs a link never leaves a thread on the merged-away Contact. Synthetic data only.
//
// Written from the spec (scratchpad m1-13-spec.md) before the code; assumptions as in test/conversation.test.ts.
import { randomBytes } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
  type ContactCtx,
  confirmMerge,
  contactErasureKind,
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
    'conversations.view',
    'conversations.manage',
    'health_data.view',
  ].map((permission) => ({ permission, scope: { type: 'tenant' as const } })),
);
const TABLES = [
  'conversation.conversation',
  'conversation.conversation_identifier',
  'conversation.message_stub',
] as const;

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
const person = (tenant: T, name: string) =>
  run(tenant, (c) => createContact(c as ContactCtx, { name, locationId: loc(tenant) }));
const erase = (tenant: T, id: string) =>
  run(tenant, (c) =>
    eraseContact(c as ContactCtx, id, { keys, grants: ALL, hooks: [conversationErasureHook] }),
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
const pgCode = async (p: Promise<unknown>) => {
  try {
    await p;
    return 'ok';
  } catch (e) {
    return (e as { code?: string }).code ?? String(e);
  }
};
const drainD = async () => {
  const pool = new WorkerPool(t.db, registry, clock, { pool: 'd', workerId: 'conv-iso', concurrency: 2 });
  for (let i = 0; i < 50; i++) if ((await pool.runOnce()).length === 0) return;
};
const snapshot = (tenant: T) =>
  Promise.all(
    TABLES.map((table) =>
      q(tenant, sql`select row_to_json(x)::text as j from ${sql.table(table)} x order by 1`),
    ),
  );

beforeAll(async () => {
  t = await createTestDb({ appPoolSize: 10 });
  registry.register(contactErasureKind(t.db));
  A = await makeTenant(t.db, 'Conversation Iso A', 'AE');
  B = await makeTenant(t.db, 'Conversation Iso B', 'IN');
  await run(A, (c) => ensureInquirySetup(c as InquiryCtx));
  await run(B, (c) => ensureInquirySetup(c as InquiryCtx));
});
afterAll(async () => {
  await t?.dispose();
});

describe('isolation', () => {
  it('tenant B sees none of A’s conversation rows in any table and sees its own', async () => {
    for (const tenant of [A, B]) {
      const p = await person(tenant, `Iso Thread Owner ${tenant === A ? 'A' : 'B'}`);
      const conv = await run(tenant, (c) =>
        createConversation(c, {
          channel: 'whatsapp',
          contactId: p.id,
          identifiers: { ctwaClid: `clid-${uuidv7()}` },
        }),
      );
      await run(tenant, (c) => recordMessageStub(c, conv.id, { direction: 'inbound', body: 'Iso body' }));
    }
    for (const table of TABLES) {
      const own = await q<{ n: number }>(B, sql`select count(*)::int as n from ${sql.table(table)}`);
      const foreign = await q<{ n: number }>(
        B,
        sql`select count(*)::int as n from ${sql.table(table)} where tenant_id <> ${B.tenantId}`,
      );
      expect(own[0]?.n, table).toBeGreaterThan(0);
      expect(foreign[0]?.n, table).toBe(0);
    }
  });

  it('B’s reads and commands on A’s ids answer like unknown ones; B’s own records answer', async () => {
    const pa = await person(A, 'Iso Cmd Owner A');
    const ia = await run(A, (c) => createInquiry(c as InquiryCtx, { contactId: pa.id, locationId: loc(A) }));
    const ca = await run(A, (c) =>
      createConversation(c, { channel: 'sms', contactId: pa.id, inquiryId: ia.id }),
    );
    await run(A, (c) => recordMessageStub(c, ca.id, { direction: 'inbound', body: 'Iso Fennwright body' }));
    const pb = await person(B, 'Iso Cmd Owner B');
    const cb = await run(B, (c) => createConversation(c, { channel: 'sms', contactId: pb.id }));
    const heldB = await run(B, (c) => createConversation(c, { channel: 'sms', locationId: loc(B) }));

    const readB = <R>(fn: (tx: TenantTx) => Promise<R>) => t.db.withTenant(B.tenantId, fn);
    expect(await readB((tx) => getConversation(tx, ca.id))).toBeUndefined();
    expect(await readB((tx) => getConversation(tx, cb.id))).toMatchObject({ id: cb.id });
    expect(
      await readB((tx) => listConversationsOfContact(tx, pa.id, { locations: 'all', limit: 500 })),
    ).toEqual([]);
    expect(
      (await readB((tx) => listConversationsOfContact(tx, pb.id, { locations: 'all', limit: 500 }))).map(
        (x) => x.id,
      ),
    ).toEqual([cb.id]);
    const listB = (await readB((tx) => listConversations(tx, { locations: 'all', limit: 500 }))).map(
      (x) => x.id,
    );
    expect(listB).toEqual(expect.arrayContaining([cb.id, heldB.id]));
    expect(listB).not.toContain(ca.id);
    const msgs = await readB((tx) => listMessages(tx, ca.id, { limit: 50 })).catch((e) =>
      e instanceof ProblemError ? e.code : Promise.reject(e),
    );
    expect(msgs === 'not_found' || (Array.isArray(msgs) && msgs.length === 0)).toBe(true);

    const attempts: [string, (id: string) => Promise<unknown>][] = [
      ['update', (id) => run(B, (c) => updateConversation(c, id, { flaggedForStaff: true }))],
      ['record', (id) => run(B, (c) => recordMessageStub(c, id, { direction: 'inbound', body: 'x' }))],
    ];
    for (const [name, attempt] of attempts) expect(await code(attempt(ca.id)), name).toBe('not_found');
    expect(await code(run(B, (c) => createConversation(c, { channel: 'sms', contactId: pa.id })))).toBe(
      'not_found',
    );
    expect(await code(run(B, (c) => updateConversation(c, heldB.id, { contactId: pa.id })))).toBe(
      'not_found',
    );
    // A's Inquiry and A's Location answer exactly like unknown ones
    const withInquiry = (inquiryId: string) =>
      code(run(B, (c) => createConversation(c, { channel: 'sms', contactId: pb.id, inquiryId })));
    expect(await withInquiry(ia.id)).toBe(await withInquiry(uuidv7()));
    expect(await withInquiry(ia.id)).not.toBe('ok');
    const withLocation = (locationId: string) =>
      code(run(B, (c) => createConversation(c, { channel: 'sms', locationId })));
    expect(await withLocation(loc(A))).toBe(await withLocation(uuidv7()));
    expect(await withLocation(loc(A))).not.toBe('ok');
    expect(
      (
        await q(A, sql`select version, flagged_for_staff from conversation.conversation where id = ${ca.id}`)
      )[0],
    ).toMatchObject({
      flagged_for_staff: false,
    });
    expect(
      await q(A, sql`select body from conversation.message_stub where conversation_id = ${ca.id}`),
    ).toEqual([{ body: 'Iso Fennwright body' }]);
  });

  it('a write for another tenant is refused by the policy in every table', async () => {
    const ca = await run(A, (c) => createConversation(c, { channel: 'email', locationId: loc(A) }));
    const now = clock.now();
    const stmts: [string, ReturnType<typeof sql>][] = [
      [
        'conversation',
        sql`insert into conversation.conversation (tenant_id, channel, identity_state, location_id, status, version, created_at, updated_at)
            values (${A.tenantId}, 'sms', 'held_for_staff', ${loc(A)}, 'open', 1, ${now}, ${now})`,
      ],
      [
        'identifier',
        sql`insert into conversation.conversation_identifier (tenant_id, conversation_id, ctwa_clid) values (${A.tenantId}, ${ca.id}, 'x')`,
      ],
      [
        'message_stub',
        sql`insert into conversation.message_stub (tenant_id, conversation_id, direction, sent_at) values (${A.tenantId}, ${ca.id}, 'inbound', ${now})`,
      ],
    ];
    for (const [name, stmt] of stmts) await expect(q(B, stmt), name).rejects.toThrow(/row-level security/);
  });

  it('composite keys refuse cross-tenant pointers, even written directly (each accepted in its own tenant)', async () => {
    const pa = await person(A, 'Key Thread A');
    const ia = await run(A, (c) => createInquiry(c as InquiryCtx, { contactId: pa.id, locationId: loc(A) }));
    const ca = await run(A, (c) => createConversation(c, { channel: 'voice', locationId: loc(A) }));
    const pb = await person(B, 'Key Thread B');
    const now = clock.now();
    const pointers = (where: T): [string, ReturnType<typeof sql>][] => [
      [
        'contact',
        sql`insert into conversation.conversation (channel, contact_id, identity_state, location_id, status, version, created_at, updated_at)
            values ('sms', ${pa.id}, 'resolved', ${loc(where)}, 'open', 1, ${now}, ${now})`,
      ],
      [
        'location',
        sql`insert into conversation.conversation (channel, identity_state, location_id, status, version, created_at, updated_at)
            values ('sms', 'held_for_staff', ${loc(A)}, 'open', 1, ${now}, ${now})`,
      ],
      [
        'inquiry',
        sql`insert into conversation.conversation (channel, contact_id, identity_state, location_id, inquiry_id, status, version, created_at, updated_at)
            values ('sms', ${where === A ? pa.id : pb.id}, 'resolved', ${loc(where)}, ${ia.id}, 'open', 1, ${now}, ${now})`,
      ],
      [
        'message_stub',
        sql`insert into conversation.message_stub (conversation_id, direction, sent_at) values (${ca.id}, 'inbound', ${now})`,
      ],
      [
        'identifier',
        sql`insert into conversation.conversation_identifier (conversation_id, wa_headline) values (${ca.id}, 'h')`,
      ],
    ];
    for (const [name, stmt] of pointers(B)) expect(await pgCode(q(B, stmt)), name).toBe('23503');
    for (const [name, stmt] of pointers(A)) expect(await pgCode(q(A, stmt)), `A ${name}`).toBe('ok');
  });

  it('a merge and an erasure in tenant A touch nothing in tenant B', async () => {
    const pb = await person(B, 'Untouched Thread B');
    const cb = await run(B, (c) =>
      createConversation(c, {
        channel: 'whatsapp',
        contactId: pb.id,
        identifiers: { waHeadline: 'Untouched Brennow' },
      }),
    );
    await run(B, (c) =>
      recordMessageStub(c, cb.id, { direction: 'inbound', body: 'Untouched Brennow body' }),
    );
    const bBefore = await snapshot(B);
    const dup = await person(A, 'Cross Thread Dup');
    const keep = await person(A, 'Cross Thread Keep');
    const ca = await run(A, (c) => createConversation(c, { channel: 'sms', contactId: dup.id }));
    await run(A, (c) => recordMessageStub(c, ca.id, { direction: 'inbound', body: 'Cross body' }));
    const m = await run(A, (c) => proposeMerge(c as ContactCtx, { loserId: dup.id, survivorId: keep.id }));
    await run(A, (c) => confirmMerge(c as ContactCtx, m.id, { movers: [conversationMergeMover] }));
    await erase(A, keep.id);
    await drainD();
    expect(
      (await q(A, sql`select identity_state from conversation.conversation where id = ${ca.id}`))[0],
    ).toEqual({
      identity_state: 'detached',
    });
    // the hook called in B's context with A's ids finds nothing
    const inB = await run(B, (c) =>
      conversationErasureHook(c as ContactCtx, { erasedIds: [keep.id, dup.id] }),
    );
    expect(Object.values(inB).every((n) => n === 0)).toBe(true);
    expect(await snapshot(B)).toEqual(bBefore);
  });
});

describe('races (5 rounds each; each fails if its lock is removed)', () => {
  it('linking a held thread to a Contact while the Contact is erased never leaves a resolved thread on the erased Contact', async () => {
    for (let round = 0; round < 5; round++) {
      const victim = await person(A, `Race Link Victim ${round}`);
      const conv = await run(A, (c) => createConversation(c, { channel: 'whatsapp', locationId: loc(A) }));
      const [linked, erased] = await Promise.all([
        code(run(A, (c) => updateConversation(c, conv.id, { contactId: victim.id }))),
        code(erase(A, victim.id)),
      ]);
      expect(erased).toBe('ok');
      expect(['ok', 'record_erased', 'not_found']).toContain(linked);
      const r = (
        await q<{ contact_id: string | null; identity_state: string }>(
          A,
          sql`select contact_id, identity_state from conversation.conversation where id = ${conv.id}`,
        )
      )[0];
      // either the link came first and the erasure detached it, or the link was refused and it stays held
      expect(r, `round ${round}`).toEqual(
        linked === 'ok'
          ? { contact_id: null, identity_state: 'detached' }
          : { contact_id: null, identity_state: 'held_for_staff' },
      );
      expect(
        await q(A, sql`select id from conversation.conversation where contact_id = ${victim.id}`),
      ).toEqual([]);
    }
  });

  it('creating a thread for a Contact while it is erased never leaves a resolved thread on it', async () => {
    for (let round = 0; round < 5; round++) {
      const victim = await person(A, `Race Create Victim ${round}`);
      const [made, erased] = await Promise.all([
        code(
          run(A, (c) =>
            createConversation(c, {
              channel: 'sms',
              contactId: victim.id,
              identifiers: { ctwaClid: `clid-race-${round}` },
            }),
          ),
        ),
        code(erase(A, victim.id)),
      ]);
      expect(erased).toBe('ok');
      expect(['ok', 'record_erased', 'not_found']).toContain(made);
      expect(
        await q(A, sql`select id from conversation.conversation where contact_id = ${victim.id}`),
      ).toEqual([]);
      expect(
        await q(
          A,
          sql`select 1 from conversation.conversation_identifier where ctwa_clid = ${`clid-race-${round}`}`,
        ),
      ).toEqual([]);
    }
  });

  it('logging a message while the thread’s Contact is erased leaves no body behind', async () => {
    for (let round = 0; round < 5; round++) {
      const victim = await person(A, `Race Body Victim ${round}`);
      const conv = await run(A, (c) => createConversation(c, { channel: 'whatsapp', contactId: victim.id }));
      const [logged, erased] = await Promise.all([
        code(
          run(A, (c) =>
            recordMessageStub(c, conv.id, {
              direction: 'inbound',
              body: `Zarnquill race body ${round}`,
              providerMessageId: `pmid-race-${uuidv7()}`,
            }),
          ),
        ),
        code(erase(A, victim.id)),
      ]);
      expect(erased).toBe('ok');
      // the message came first and its body was nulled, or it was refused on the detached thread
      expect(['ok', 'conversation_closed', 'record_erased', 'not_found']).toContain(logged);
      expect(
        await q(
          A,
          sql`select id from conversation.message_stub
              where conversation_id = ${conv.id} and (body is not null or provider_message_id is not null)`,
        ),
        `round ${round}`,
      ).toEqual([]);
    }
  });

  it('two changes with the same expected version: exactly one wins, the other is stale', async () => {
    for (let round = 0; round < 5; round++) {
      const conv = await run(A, (c) => createConversation(c, { channel: 'email', locationId: loc(A) }));
      const outcomes = await Promise.all([
        code(run(A, (c) => updateConversation(c, conv.id, { flaggedForStaff: true, expectedVersion: 1 }))),
        code(run(A, (c) => updateConversation(c, conv.id, { status: 'closed', expectedVersion: 1 }))),
      ]);
      expect(outcomes.sort(), `round ${round}`).toEqual(['ok', 'stale']);
      const r = (
        await q<{ version: number; flagged_for_staff: boolean; status: string }>(
          A,
          sql`select version, flagged_for_staff, status from conversation.conversation where id = ${conv.id}`,
        )
      )[0];
      expect(r?.version).toBe(2);
      // only one of the two changes landed
      expect(Number(r?.flagged_for_staff) + Number(r?.status === 'closed')).toBe(1);
    }
  });

  it('linking a thread to a Contact while it is merged away never leaves the thread on the loser', async () => {
    for (let round = 0; round < 5; round++) {
      const dup = await person(A, `Race Merge Link Dup ${round}`);
      const keep = await person(A, `Race Merge Link Keep ${round}`);
      const conv = await run(A, (c) => createConversation(c, { channel: 'sms', locationId: loc(A) }));
      const m = await run(A, (c) => proposeMerge(c as ContactCtx, { loserId: dup.id, survivorId: keep.id }));
      const [linked, merged] = await Promise.all([
        code(run(A, (c) => updateConversation(c, conv.id, { contactId: dup.id }))),
        code(run(A, (c) => confirmMerge(c as ContactCtx, m.id, { movers: [conversationMergeMover] }))),
      ]);
      expect(merged).toBe('ok');
      expect(['ok', 'record_merged']).toContain(linked);
      const r = (
        await q<{ contact_id: string | null; identity_state: string }>(
          A,
          sql`select contact_id, identity_state from conversation.conversation where id = ${conv.id}`,
        )
      )[0];
      expect(r, `round ${round}`).toEqual(
        linked === 'ok'
          ? { contact_id: keep.id, identity_state: 'resolved' }
          : { contact_id: null, identity_state: 'held_for_staff' },
      );
    }
  });
});
