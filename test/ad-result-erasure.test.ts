// M16-11b part 1: the erasure of a person and the send record (plan section 6, "Erasure").
//   * the person's `waiting` rows stop: `not_sent` with the reason `erased`; `sending` and `checking` rows become `unknown` with
//     the reason `erased`; nothing of theirs is due after that, so nothing goes later
//   * for every row of the person, finished ones too: the event id, the request id, the provider code, the value and its currency
//     and the correction are emptied; the row stays, for counts
//   * the count of results that were already sent goes into the audit of the erasure, as a number
//   * another person's rows in the same business, and another business's rows, are not touched
//   * the audit and the log of the erasure hold no event id, no request id, no name
//   * a second run changes nothing
// Real PostgreSQL 18, the real erasure with the hooks in the order the plan names (Inquiry, then ad results). Synthetic data only.
import type { Client } from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { composeRuntime } from '../src/app/compose.ts';
import { adResultErasureHook, putAdResult } from '../src/modules/adresult/index.ts';
import { type ContactCtx, eraseContact } from '../src/modules/contact/index.ts';
import { inquiryErasureHook } from '../src/modules/inquiry/index.ts';
import { TestClock } from '../src/platform/clock/index.ts';
import { uuidv7 } from '../src/platform/ids.ts';
import { Grants } from '../src/platform/policy/index.ts';
import { fingerprintKeys } from '../src/platform/retention/index.ts';
import { WorkerPool, type WorkRegistry } from '../src/platform/work/index.ts';
import { hex64, insertResult, insertRule, lead, MINUTE, type World, world } from './support/ad-result.ts';
import { createTestDb, makeTenant, type TestDb } from './support/db.ts';

const clock = new TestClock('2032-03-01T08:00:00Z');
const KEYS = fingerprintKeys(Buffer.alloc(32, 9));
const ALL = new Grants(
  [
    'contacts.erase',
    'retention_hold.view',
    'retention.manage',
    'health_data.view',
    'sensitive_data.view',
  ].map((permission) => ({ permission, scope: { type: 'tenant' as const } })),
);
let t: TestDb;
let pg: Client;
let registry: WorkRegistry;
let W: World;
let V: World;

beforeAll(async () => {
  t = await createTestDb({ appPoolSize: 8 });
  pg = await t.raw('postgres');
  registry = composeRuntime(t.db, clock).registry;
  W = await world(t, pg, clock, registry, await makeTenant(t.db, 'Ad result erasure A', 'AE'));
  V = await world(t, pg, clock, registry, await makeTenant(t.db, 'Ad result erasure B', 'IN'));
}, 120_000);
afterAll(async () => t?.dispose());

const at = (m: number) => new Date(clock.now().getTime() + m * MINUTE);
const ctx = (tx: Parameters<Parameters<TestDb['db']['withTenant']>[1]>[0]) =>
  ({
    tx,
    clock,
    registry,
    actor: { actorType: 'system', actorId: null, correlationId: uuidv7() },
    origin: 'user',
  }) as ContactCtx;
const erase = (w: World, contactId: string) =>
  t.db.withTenant(w.tn.tenantId, (tx) =>
    eraseContact(ctx(tx), contactId, {
      keys: KEYS,
      grants: ALL,
      hooks: [inquiryErasureHook, adResultErasureHook],
    }),
  );
async function drain() {
  for (let i = 0; i < 30; i++) {
    let n = 0;
    for (const pool of ['a', 'b', 'c', 'd', 'e'] as const)
      n += (
        await new WorkerPool(t.db, registry, clock, {
          pool,
          workerId: `erase-${pool}`,
          concurrency: 2,
        }).runOnce()
      ).length;
    if (n === 0) return;
  }
}
const rows = async (leadIds: string[]) =>
  (
    await pg.query(
      `select id, state, reason, event_id, request_id, provider_code, value_sent, currency_sent, correction, next_attempt_at,
              lease_until, finished_at
         from adresult.ad_result where inquiry_id = any($1::uuid[]) order by target`,
      [leadIds],
    )
  ).rows as Record<string, unknown>[];

/** a person with a lead and one row per target (more than one row on one lead), planted with every id the plan names */
async function person(w: World, states: Record<string, Record<string, unknown>>) {
  const l = await lead(t, clock, registry, w);
  const rule = await insertRule(pg, w.tn.tenantId, { target: 'Lead' });
  let n = 0;
  for (const [target, o] of Object.entries(states))
    await insertResult(
      pg,
      w.tn.tenantId,
      {
        inquiryId: l.id,
        target,
        ruleId: rule,
        eventId: `${String(++n)}${'f0'.repeat(32)}`.slice(0, 64),
        occurredAt: at(-60),
        ...o,
      } as never,
      at(-50),
    );
  return l;
}
const SENT = {
  requestId: 'req-planted',
  providerCode: 'P1',
  valueSent: '99.00',
  currencySent: 'AED',
  correction: 'sent',
  attempts: 1,
  firstAttemptAt: at(-40),
};

describe('an erased person: waiting stops, the ids are gone, the row stays', () => {
  it('waiting rows end as not_sent / erased, sending and checking as unknown / erased, and every id, the value and the correction of every row of the person are empty; the rows stay', async () => {
    const p = await person(W, {
      Waiting: { state: 'waiting', nextAttemptAt: at(30) },
      Sending: {
        state: 'sending',
        leaseUntil: at(5),
        requestId: 'req-sending',
        attempts: 1,
        firstAttemptAt: at(-1),
      },
      Checking: {
        state: 'checking',
        nextAttemptAt: at(60),
        requestId: 'req-checking',
        attempts: 1,
        firstAttemptAt: at(-20),
      },
      Accepted: { state: 'accepted', ...SENT },
      Refused: {
        state: 'refused',
        reason: 'platform_refused',
        providerCode: 'E100',
        attempts: 1,
        firstAttemptAt: at(-40),
      },
      NotSent: { state: 'not_sent', reason: 'before_live' },
    });
    const before = await rows([p.id]);
    expect(before).toHaveLength(6);
    expect(
      before.every((r) => r.event_id !== null),
      'planted: every row has an id',
    ).toBe(true);
    await erase(W, p.contactId);
    await drain();
    const after = new Map((await rows([p.id])).map((r) => [r.id as string, r]));
    expect(after.size, 'the rows stay, for counts').toBe(6);
    const byState = (name: string) => after.get(before.find((r) => r.state === name)?.id as string);
    expect(byState('waiting')).toMatchObject({ state: 'not_sent', reason: 'erased', next_attempt_at: null });
    expect(byState('waiting')?.finished_at).not.toBeNull();
    for (const r of before.filter((x) => x.state === 'sending' || x.state === 'checking'))
      expect(after.get(r.id as string), String(r.state)).toMatchObject({
        state: 'unknown',
        reason: 'erased',
        lease_until: null,
        next_attempt_at: null,
      });
    // sent rows stay what they were (they cannot be taken back), without ids or value
    expect(after.get(before.find((r) => r.state === 'accepted')?.id as string)).toMatchObject({
      state: 'accepted',
    });
    expect(after.get(before.find((r) => r.state === 'refused')?.id as string)).toMatchObject({
      state: 'refused',
      reason: 'platform_refused',
    });
    expect(after.get(before.find((r) => r.state === 'not_sent')?.id as string)).toMatchObject({
      state: 'not_sent',
      reason: 'before_live',
    });
    for (const r of after.values())
      expect(
        [r.event_id, r.request_id, r.provider_code, r.value_sent, r.currency_sent, r.correction],
        `${String(r.state)} has no id, value or correction left`,
      ).toEqual([null, null, null, null, null, null]);
    // nothing of the person is due: nothing goes later
    expect(
      [...after.values()].filter((r) => ['waiting', 'sending', 'checking'].includes(String(r.state))),
    ).toEqual([]);
    expect([...after.values()].filter((r) => r.next_attempt_at !== null || r.lease_until !== null)).toEqual(
      [],
    );
    // a second run of the hook changes nothing
    const snapshot = await rows([p.id]);
    await t.db.withTenant(W.tn.tenantId, (tx) => adResultErasureHook(ctx(tx), { erasedIds: [p.contactId] }));
    expect(await rows([p.id])).toEqual(snapshot);
  });

  it("another person's rows in the same business and another business's rows stay exactly as they were, with their ids", async () => {
    const gone = await person(W, { Lead: { state: 'waiting', nextAttemptAt: at(30) } });
    const bystander = await person(W, {
      Lead: { state: 'waiting', nextAttemptAt: at(30) },
      Purchase: { state: 'accepted', ...SENT },
    });
    const stranger = await person(V, { Lead: { state: 'waiting', nextAttemptAt: at(30) } });
    const [b0, s0] = [await rows([bystander.id]), await rows([stranger.id])];
    expect(b0.every((r) => r.event_id !== null) && s0.every((r) => r.event_id !== null), 'planted').toBe(
      true,
    );
    await erase(W, gone.contactId);
    await drain();
    expect(await rows([bystander.id])).toEqual(b0);
    expect(await rows([stranger.id])).toEqual(s0);
    expect((await rows([gone.id]))[0]).toMatchObject({ state: 'not_sent', reason: 'erased', event_id: null });
  });

  it('a person with several leads: the rows of every lead of the person go, and a person who was merged into them too', async () => {
    const first = await person(W, { Lead: { state: 'waiting', nextAttemptAt: at(30) } });
    // a second lead of the same person
    const second = await t.db.withTenant(W.tn.tenantId, async (tx) => {
      const { createInquiry } = await import('../src/modules/inquiry/index.ts');
      return (await createInquiry(ctx(tx) as never, { contactId: first.contactId, locationId: W.locationId }))
        .id as string;
    });
    await insertResult(
      pg,
      W.tn.tenantId,
      { inquiryId: second, target: 'Lead', state: 'waiting', nextAttemptAt: at(30), eventId: 'e'.repeat(64) },
      at(-5),
    );
    await erase(W, first.contactId);
    await drain();
    for (const r of await rows([first.id, second]))
      expect(r).toMatchObject({ state: 'not_sent', reason: 'erased', event_id: null });
  });
});

describe('the count of results that were already sent', () => {
  it('goes into the audit of the erasure as a number: two accepted results and one waiting give 2; a person with nothing sent gives none', async () => {
    const sent = await person(W, {
      A: { state: 'accepted', ...SENT },
      B: { state: 'accepted', ...SENT },
      C: { state: 'waiting', nextAttemptAt: at(30) },
    });
    const none = await person(W, { A: { state: 'waiting', nextAttemptAt: at(30) } });
    const audit = async (contactId: string) =>
      (
        await pg.query(
          `select data from platform.audit_log where tenant_id = $1 and action = 'contact.erasure_hooks' and entity_id = $2`,
          [W.tn.tenantId, contactId],
        )
      ).rows.map((r) => r.data as Record<string, unknown>);
    await erase(W, sent.contactId);
    await erase(W, none.contactId);
    const [a] = await audit(sent.contactId);
    const key = Object.keys(a ?? {}).find((k) => k.endsWith('ad_results_already_sent'));
    expect(key, 'the count is in the audit of the erasure').toBeDefined();
    expect(a?.[key as string]).toBe(2);
    const [b] = await audit(none.contactId);
    const keyB = Object.keys(b ?? {}).find((k) => k.endsWith('ad_results_already_sent'));
    expect(keyB === undefined || b?.[keyB] === 0, 'nothing was sent for this person').toBe(true);
  });

  it('the audit of the erasure holds no event id, no request id and no value', async () => {
    const p = await person(W, { Lead: { state: 'accepted', ...SENT, requestId: 'req-leak-check-zzz' } });
    const planted = String((await rows([p.id]))[0]?.event_id);
    await erase(W, p.contactId);
    const text = JSON.stringify(
      (await pg.query('select action, data from platform.audit_log where tenant_id = $1', [W.tn.tenantId]))
        .rows,
    );
    expect(planted).toMatch(/^[0-9a-f]{64}$/);
    expect(text).not.toContain(planted);
    expect(text).not.toContain('req-leak-check-zzz');
  });
});

// ---------------------------------------------------------------------------------------------------------------------
// The late writer: the consumer read the seed of the lead, the person was erased, and only then it writes its row
// ---------------------------------------------------------------------------------------------------------------------
const seedOf = async (leadId: string) =>
  (
    await pg.query(
      'select result_seed from inquiry.first_touch_identifier where inquiry_id = $1 and result_seed is not null limit 1',
      [leadId],
    )
  ).rows[0]?.result_seed as string | undefined;
const put = (w: World, inquiryId: string, o: Record<string, unknown> = {}) =>
  t.db.withTenant(w.tn.tenantId, (tx) =>
    putAdResult(tx, clock.now(), {
      inquiryId,
      platform: 'meta',
      channel: 'main',
      target: 'Late',
      event: 'lead_received',
      occurredAt: clock.now(),
      eventId: hex64(),
      state: 'waiting',
      nextAttemptAt: at(60),
      ...o,
    } as never),
  );
const gate = () => {
  let open: () => void = () => {};
  const promise = new Promise<void>((resolve) => {
    open = resolve;
  });
  return { promise, open };
};
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
/** a deadlock or a lock that never ends must show as a failure, not as a hang */
const within = <T>(p: Promise<T>, what: string, ms = 30_000): Promise<T> =>
  Promise.race([
    p,
    new Promise<T>((_, no) =>
      setTimeout(() => no(new Error(`${what}: no end within ${ms} ms (deadlock?)`)), ms),
    ),
  ]);
const ended = (r: Record<string, unknown> | undefined) => {
  expect(r, 'the row stays, for counts').toBeDefined();
  expect([r?.state, r?.reason]).toEqual(['not_sent', 'erased']);
  expect([
    r?.event_id ?? null,
    r?.request_id ?? null,
    r?.next_attempt_at ?? null,
    r?.lease_until ?? null,
  ]).toEqual([null, null, null, null]);
};

describe('a writer that comes late: the person is erased after the seed was read', () => {
  it('seed read, erasure done, then the row is written: it is not_sent / erased with no event id, and nothing is due', async () => {
    const l = await lead(t, clock, registry, W);
    const seed = await seedOf(l.id);
    expect(seed, 'planted: the lead has a seed before the erasure').toBeDefined();
    await erase(W, l.contactId);
    expect(await seedOf(l.id), 'the erasure took the seed').toBeUndefined();
    const written = await put(W, l.id, { eventId: hex64() /* what the stale seed gave */ });
    expect(written.outcome).toBe('created');
    const [r] = await rows([l.id]);
    ended(r);
    expect(r?.finished_at).not.toBeNull();
    // the same for a second late write, and for a row the writer tries to make waiting again
    expect((await put(W, l.id)).outcome).toBe('kept');
    ended((await rows([l.id]))[0]);
  });

  it('a row that ended without ever being tried and would open again (corrected) does not open for an erased person', async () => {
    const p = await person(W, { Late: { state: 'not_sent', reason: 'corrected' } });
    await erase(W, p.contactId);
    const before = (await rows([p.id]))[0];
    expect(before?.event_id, 'the erasure emptied the id').toBeNull();
    const out = await put(W, p.id);
    expect(out.id).toBe(before?.id);
    const after = (await rows([p.id]))[0];
    expect(after?.state, 'not opened').not.toBe('waiting');
    expect(after?.event_id ?? null).toBeNull();
    expect(after?.next_attempt_at ?? null).toBeNull();
    expect(await rows([p.id])).toHaveLength(1);
  });

  it('an erasure in one business does not touch the writer of another: that lead is written as usual, with its event id', async () => {
    const mine = await lead(t, clock, registry, V);
    const other = await lead(t, clock, registry, W);
    await erase(W, other.contactId);
    await put(V, mine.id);
    const [r] = await rows([mine.id]);
    expect([r?.state, r?.reason ?? null], "another business's lead writes as usual").toEqual([
      'waiting',
      null,
    ]);
    expect(r?.event_id).toMatch(/^[0-9a-f]{64}$/);
  });

  it('both orders, with the transactions held open against each other: the writer first, then the erasure; the erasure first, then the writer; no deadlock and the same end', async () => {
    for (let round = 0; round < 3; round++) {
      // the writer holds its transaction open, the erasure comes in the meantime
      const a = await lead(t, clock, registry, W);
      const wrote = gate();
      const release = gate();
      const writer = t.db.withTenant(W.tn.tenantId, async (tx) => {
        await putAdResult(tx, clock.now(), {
          inquiryId: a.id,
          platform: 'meta',
          channel: 'main',
          target: 'Held',
          event: 'lead_received',
          occurredAt: clock.now(),
          eventId: hex64(),
          state: 'waiting',
          nextAttemptAt: at(60),
        } as never);
        wrote.open();
        await release.promise;
      });
      await within(wrote.promise, 'writer first: the write');
      const erasing = erase(W, a.contactId);
      await sleep(400);
      release.open();
      await within(Promise.all([writer, erasing]), 'writer first');
      await drain();
      ended((await rows([a.id]))[0]);

      // the erasure holds its transaction open, the writer comes in the meantime
      const b = await lead(t, clock, registry, W);
      const erased = gate();
      const letGo = gate();
      const eraser = t.db.withTenant(W.tn.tenantId, async (tx) => {
        await eraseContact(ctx(tx), b.contactId, {
          keys: KEYS,
          grants: ALL,
          hooks: [inquiryErasureHook, adResultErasureHook],
        });
        erased.open();
        await letGo.promise;
      });
      await within(erased.promise, 'erasure first: the erasure');
      const late = put(W, b.id, { target: 'Held' });
      await sleep(400);
      letGo.open();
      await within(Promise.all([eraser, late]), 'erasure first');
      await drain();
      ended((await rows([b.id]))[0]);
      expect(await rows([b.id])).toHaveLength(1);
    }
  });

  it('truly at the same time, repeated: whichever is first, the row ends not_sent / erased with no id, and nothing deadlocks', async () => {
    for (let round = 0; round < 12; round++) {
      const l = await lead(t, clock, registry, W);
      await within(Promise.all([put(W, l.id, { target: 'Race' }), erase(W, l.contactId)]), `round ${round}`);
      await drain();
      const all = await rows([l.id]);
      expect(all, `round ${round}: one row`).toHaveLength(1);
      ended(all[0]);
    }
  });
});
