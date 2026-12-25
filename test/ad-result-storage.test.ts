// M16-11b part 1: the rules of the four tables of schema `adresult`, as the database holds them (plan section 4.2). Storage only:
// the consumer, the checks before sending and the sender are 11b-2 and 12a.
//   * one row per lead, platform and target (and channel), unique in the database: two workers at the same moment, the same event
//     twice, and a rule removed and added again leave one row; two rules with one target are allowed
//   * the checks of a row: a lease exactly while `sending`, a finishing time exactly for the final states, a reason exactly for
//     `refused`, `not_sent` and `unknown`; the waiting time 0 to 8,640 minutes; the target 1 to 200 characters without control
//     characters; a stage rule needs its stage; the mode and its going-live moment agree; one setting per business and platform
//   * the answer of the platform is fenced by a column that only goes up (`turn`)
// Each rule has a case that fails on purpose (a value the database must refuse). Real PostgreSQL 18, synthetic data.
import { randomUUID } from 'node:crypto';
import type { Client } from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { composeRuntime } from '../src/app/compose.ts';
import { adResultEventId, putAdResult } from '../src/modules/adresult/index.ts';
import { TestClock } from '../src/platform/clock/index.ts';
import { sql } from '../src/platform/db/index.ts';
import type { WorkRegistry } from '../src/platform/work/index.ts';
import {
  CHECK,
  hex64,
  insertResult,
  insertRule,
  insertSetting,
  lead,
  MINUTE,
  pgCode,
  UNIQUE,
  type World,
  world,
} from './support/ad-result.ts';
import { createTestDb, makeTenant, type TestDb } from './support/db.ts';

const clock = new TestClock('2032-03-01T08:00:00Z');
let t: TestDb;
let pg: Client;
let registry: WorkRegistry;
let W: World;

beforeAll(async () => {
  t = await createTestDb({ appPoolSize: 8 });
  pg = await t.raw('postgres');
  registry = composeRuntime(t.db, clock).registry;
  W = await world(t, pg, clock, registry, await makeTenant(t.db, 'Ad result storage', 'AE'));
}, 120_000);
afterAll(async () => t?.dispose());

const newLead = async () => (await lead(t, clock, registry, W)).id;
const app = <R = Record<string, unknown>>(query: ReturnType<typeof sql>) =>
  t.db.withTenant(W.tn.tenantId, async (tx) => (await query.execute(tx.db)).rows as R[]);
const count = async (inquiryId: string, target?: string) =>
  (
    await pg.query(
      `select count(*)::int as n from adresult.ad_result where inquiry_id = $1 and ($2::text is null or target = $2)`,
      [inquiryId, target ?? null],
    )
  ).rows[0].n as number;
/** the statement a worker uses to make the row: one row or nothing, never an error and never two */
const makeRow = (inquiryId: string, target = 'Lead', platform = 'meta') =>
  app(
    sql`insert into adresult.ad_result (inquiry_id, platform, channel, target, event, occurred_at, event_id, state, next_attempt_at)
        values (${inquiryId}, ${platform}, 'main', ${target}, 'lead_received', ${clock.now()}, ${hex64()}, 'waiting', ${clock.now()})
        on conflict do nothing returning id`,
  );

describe('one row per lead, platform and target (the channel is no part of the key)', () => {
  it('a second row for the same lead, platform and target is refused by the database; another target, another platform or another lead is accepted', async () => {
    const id = await newLead();
    await insertResult(pg, W.tn.tenantId, { inquiryId: id, target: 'Lead' });
    expect(await pgCode(insertResult(pg, W.tn.tenantId, { inquiryId: id, target: 'Lead' }))).toBe(UNIQUE);
    expect(
      await pgCode(
        insertResult(pg, W.tn.tenantId, {
          inquiryId: id,
          target: 'Lead',
          eventId: null,
          state: 'not_sent',
          reason: 'erased',
        }),
      ),
    ).toBe(UNIQUE);
    expect(await pgCode(insertResult(pg, W.tn.tenantId, { inquiryId: id, target: 'Schedule' }))).toBe('ok');
    expect(
      await pgCode(insertResult(pg, W.tn.tenantId, { inquiryId: id, target: 'Lead', platform: 'google' })),
    ).toBe('ok');
    expect(
      await pgCode(insertResult(pg, W.tn.tenantId, { inquiryId: await newLead(), target: 'Lead' })),
    ).toBe('ok');
    // case matters in a target: it is the platform's own name
    expect(await pgCode(insertResult(pg, W.tn.tenantId, { inquiryId: id, target: 'lead' }))).toBe('ok');
    expect(await count(id)).toBe(4);
  });

  it('two workers at the same moment, and the same event twice, leave one row (really concurrent, repeated)', async () => {
    for (let round = 0; round < 12; round++) {
      const id = await newLead();
      const made = await Promise.all(Array.from({ length: 4 }, () => makeRow(id, 'Purchase')));
      expect(made.flat(), `round ${round}: exactly one worker made the row`).toHaveLength(1);
      expect(await count(id), `round ${round}`).toBe(1);
      // the same event again, later
      expect(await makeRow(id, 'Purchase')).toHaveLength(0);
      expect(await count(id)).toBe(1);
    }
  });

  it('a rule removed and added again, or two rules with the same target, leave one row for the lead', async () => {
    const id = await newLead();
    const first = await insertRule(pg, W.tn.tenantId, { target: 'Purchase', event: 'won' });
    // two rules with one target: no unique key on the target
    const second = await insertRule(pg, W.tn.tenantId, { target: 'Purchase', event: 'won' });
    expect(first).not.toBe(second);
    expect(await makeRow(id, 'Purchase')).toHaveLength(1);
    // the rule goes (the application role may delete a rule) and comes back: a new id, the same target
    for (const rule of [first, second])
      expect(await app(sql`delete from adresult.rule where id = ${rule} returning 1`)).toHaveLength(1);
    const again = await insertRule(pg, W.tn.tenantId, { target: 'Purchase', event: 'won' });
    expect(again).not.toBe(first);
    expect(await makeRow(id, 'Purchase')).toHaveLength(0);
    expect(await count(id, 'Purchase')).toBe(1);
    // the row has no foreign key to the rule: it stays and keeps its (now unknown) rule id
    const kept = await insertResult(pg, W.tn.tenantId, {
      inquiryId: await newLead(),
      target: 'Purchase',
      ruleId: first,
    });
    expect(
      (await pg.query('select rule_id from adresult.ad_result where id = $1', [kept])).rows[0].rule_id,
    ).toBe(first);
  });

  it('the channel is no part of the key: the same lead, platform and target on the other channel is refused as a second row, and a channel that is not main or whatsapp is refused', async () => {
    const id = await newLead();
    await insertResult(pg, W.tn.tenantId, { inquiryId: id, target: 'Lead', channel: 'main' });
    for (const channel of ['main', 'whatsapp'] as const)
      expect(
        await pgCode(insertResult(pg, W.tn.tenantId, { inquiryId: id, target: 'Lead', channel })),
        channel,
      ).toBe(UNIQUE);
    expect(
      await pgCode(
        insertResult(pg, W.tn.tenantId, { inquiryId: id, target: 'Other', channel: 'sms' as never }),
      ),
    ).toBe(CHECK);
    expect(await count(id, 'Lead')).toBe(1);
  });
});

describe('one row for main and WhatsApp: the newer channel wins before the first attempt, and after it nothing changes', () => {
  const put = (inquiryId: string, channel: 'main' | 'whatsapp', o: Record<string, unknown> = {}) =>
    t.db.withTenant(W.tn.tenantId, (tx) =>
      putAdResult(tx, clock.now(), {
        inquiryId,
        platform: 'meta',
        channel,
        target: 'Lead',
        event: 'lead_received',
        occurredAt: clock.now(),
        eventId: hex64(),
        state: 'waiting',
        nextAttemptAt: new Date(clock.now().getTime() + 60 * MINUTE),
        ...o,
      } as never),
    );
  const rowsOf = async (inquiryId: string) =>
    (
      await pg.query(
        'select id, channel, state, reason, event_id, first_attempt_at from adresult.ad_result where inquiry_id = $1',
        [inquiryId],
      )
    ).rows;

  it('main then WhatsApp, and WhatsApp then main, give one row each time; the newer channel wins; the id of the row and its event id stay', async () => {
    for (const [first, second] of [
      ['main', 'whatsapp'],
      ['whatsapp', 'main'],
    ] as const) {
      const id = await newLead();
      const seed = (
        await pg.query(
          'select result_seed from inquiry.first_touch_identifier where inquiry_id = $1 and result_seed is not null limit 1',
          [id],
        )
      ).rows[0]?.result_seed as string | undefined;
      expect(seed, 'planted: the lead has a result seed').toBeDefined();
      // by the plan the event id is made of the seed, the platform and the target, not of the channel
      const eventId = adResultEventId(seed as string, 'meta', 'Lead') as string;
      const one = await put(id, first, { eventId });
      expect(one.outcome).toBe('created');
      clock.advance(MINUTE);
      const two = await put(id, second, { eventId });
      expect(two.id, `${first} then ${second}: the same row`).toBe(one.id);
      expect(two.outcome).not.toBe('created');
      expect(await rowsOf(id), `${first} then ${second}`).toMatchObject([
        { id: one.id, channel: second, state: 'waiting', event_id: eventId },
      ]);
    }
  });

  it('the same two arriving at the same moment still leave one row (really concurrent, repeated)', async () => {
    for (let round = 0; round < 10; round++) {
      const id = await newLead();
      const made = await Promise.all(
        (['main', 'whatsapp', 'main', 'whatsapp'] as const).map((channel) => put(id, channel)),
      );
      expect(
        made.filter((m) => m.outcome === 'created'),
        `round ${round}`,
      ).toHaveLength(1);
      expect(new Set(made.map((m) => m.id)).size).toBe(1);
      expect(await rowsOf(id), `round ${round}`).toHaveLength(1);
    }
  });

  it('after the first attempt nothing changes: the channel stays, whatever comes later', async () => {
    const id = await newLead();
    const one = await put(id, 'main');
    await pg.query(
      `update adresult.ad_result set state = 'checking', first_attempt_at = $2, attempts = 1, request_id = 'req-x', next_attempt_at = $2 where id = $1`,
      [one.id, clock.now()],
    );
    const before = await rowsOf(id);
    const two = await put(id, 'whatsapp');
    expect(two).toMatchObject({ id: one.id, outcome: 'kept', state: 'checking' });
    expect(await rowsOf(id)).toEqual(before);
    expect(before[0].channel).toBe('main');
  });

  it('the newer channel brings its own rule and event, and a way that cannot send never takes a waiting row', async () => {
    const id = await newLead();
    const [mainRule, chatRule] = [randomUUID(), randomUUID()];
    const one = await put(id, 'main', { ruleId: mainRule });
    const refused = await put(id, 'whatsapp', { ruleId: chatRule, state: 'not_sent', reason: 'no_click_id' });
    expect(refused).toMatchObject({ id: one.id, outcome: 'kept', state: 'waiting' });
    const read = async () =>
      (
        await pg.query('select channel, event, rule_id, state from adresult.ad_result where id = $1', [
          one.id,
        ])
      ).rows[0];
    expect(await read()).toEqual({
      channel: 'main',
      event: 'lead_received',
      rule_id: mainRule,
      state: 'waiting',
    });
    const taken = await put(id, 'whatsapp', { ruleId: chatRule, event: 'visit_booked' });
    expect(taken).toMatchObject({ id: one.id, outcome: 'channel_changed', state: 'waiting' });
    expect(await read()).toEqual({
      channel: 'whatsapp',
      event: 'visit_booked',
      rule_id: chatRule,
      state: 'waiting',
    });
  });

  it('a row that never left us and ended corrected opens again on the channel of the new event', async () => {
    const id = await newLead();
    const one = await put(id, 'main');
    await pg.query(
      `update adresult.ad_result set state = 'not_sent', reason = 'corrected', finished_at = $2, next_attempt_at = null where id = $1`,
      [one.id, clock.now()],
    );
    // a decision for the same moment as the end is the old one and never opens it (11b part 2: only what is after the end opens a corrected row)
    expect(await put(id, 'whatsapp')).toMatchObject({ id: one.id, outcome: 'kept', state: 'not_sent' });
    clock.advance(MINUTE);
    const two = await put(id, 'whatsapp');
    expect(two).toMatchObject({ id: one.id, outcome: 'reopened', state: 'waiting' });
    expect(await rowsOf(id)).toMatchObject([{ channel: 'whatsapp', state: 'waiting', reason: null }]);
  });
});

describe('the checks of a send record', () => {
  const base = (id: string, t2: string) => ({ inquiryId: id, target: t2 });
  it('a lease exists exactly while the row is sending', async () => {
    const id = await newLead();
    const lease = new Date(clock.now().getTime() + 5 * MINUTE);
    expect(
      await pgCode(
        insertResult(pg, W.tn.tenantId, { ...base(id, 'a1'), state: 'sending', leaseUntil: null }),
      ),
    ).toBe(CHECK);
    expect(
      await pgCode(
        insertResult(pg, W.tn.tenantId, { ...base(id, 'a2'), state: 'waiting', leaseUntil: lease }),
      ),
    ).toBe(CHECK);
    expect(
      await pgCode(
        insertResult(pg, W.tn.tenantId, { ...base(id, 'a3'), state: 'checking', leaseUntil: lease }),
      ),
    ).toBe(CHECK);
    expect(
      await pgCode(
        insertResult(pg, W.tn.tenantId, { ...base(id, 'a4'), state: 'sending', leaseUntil: lease }),
      ),
    ).toBe('ok');
    expect(await pgCode(insertResult(pg, W.tn.tenantId, { ...base(id, 'a5'), state: 'checking' }))).toBe(
      'ok',
    );
  });

  it('a finishing time exists exactly for the final states', async () => {
    const id = await newLead();
    const at = clock.now();
    let n = 0;
    for (const state of ['accepted', 'tested', 'refused', 'not_sent', 'unknown'] as const) {
      expect(
        await pgCode(insertResult(pg, W.tn.tenantId, { ...base(id, `f${n++}`), state, finishedAt: null })),
        `${state} without a finishing time`,
      ).toBe(CHECK);
      expect(
        await pgCode(insertResult(pg, W.tn.tenantId, { ...base(id, `f${n++}`), state, finishedAt: at })),
        state,
      ).toBe('ok');
    }
    for (const state of ['waiting', 'sending', 'checking'] as const)
      expect(
        await pgCode(insertResult(pg, W.tn.tenantId, { ...base(id, `f${n++}`), state, finishedAt: at })),
        `${state} with one`,
      ).toBe(CHECK);
  });

  it('a reason exists exactly for refused, not_sent and unknown', async () => {
    const id = await newLead();
    let n = 0;
    for (const state of ['refused', 'not_sent', 'unknown'] as const) {
      expect(
        await pgCode(insertResult(pg, W.tn.tenantId, { ...base(id, `r${n++}`), state, reason: null })),
        `${state} without a reason`,
      ).toBe(CHECK);
      expect(
        await pgCode(insertResult(pg, W.tn.tenantId, { ...base(id, `r${n++}`), state, reason: 'opted_out' })),
        state,
      ).toBe('ok');
    }
    for (const state of ['waiting', 'accepted', 'tested', 'checking'] as const)
      expect(
        await pgCode(insertResult(pg, W.tn.tenantId, { ...base(id, `r${n++}`), state, reason: 'opted_out' })),
        `${state} with a reason`,
      ).toBe(CHECK);
  });

  it('the state, the correction and the event id take only what the plan lists', async () => {
    const id = await newLead();
    expect(
      await pgCode(
        insertResult(pg, W.tn.tenantId, {
          ...base(id, 'v1'),
          state: 'done' as never,
          finishedAt: clock.now(),
        }),
      ),
    ).toBe(CHECK);
    expect(
      await pgCode(insertResult(pg, W.tn.tenantId, { ...base(id, 'v2'), correction: 'later' as never })),
    ).toBe(CHECK);
    for (const correction of ['due', 'sent', 'failed'] as const)
      expect(
        await pgCode(insertResult(pg, W.tn.tenantId, { ...base(id, `c${correction}`), correction })),
        correction,
      ).toBe('ok');
    // 64 hex, or empty after an erasure: nothing else
    for (const bad of ['xyz', 'A'.repeat(64), 'a'.repeat(63), 'a'.repeat(65)])
      expect(
        await pgCode(
          insertResult(pg, W.tn.tenantId, { ...base(id, `e${bad.length}${bad[0]}`), eventId: bad }),
        ),
        bad,
      ).toBe(CHECK);
    expect(
      await pgCode(
        insertResult(pg, W.tn.tenantId, {
          ...base(id, 'e-null'),
          eventId: null,
          state: 'not_sent',
          reason: 'erased',
        }),
      ),
    ).toBe('ok');
  });

  it('a row that is waiting, sending or checking has an event id: the database refuses one without it; a row that ended may have none', async () => {
    const id = await newLead();
    let n = 0;
    for (const state of ['waiting', 'sending', 'checking'] as const)
      expect(
        await pgCode(insertResult(pg, W.tn.tenantId, { ...base(id, `n${n++}`), state, eventId: null })),
        `${state} without an event id`,
      ).toBe(CHECK);
    for (const [state, reason] of [
      ['not_sent', 'erased'],
      ['unknown', 'erased'],
      ['refused', 'platform_refused'],
    ] as const)
      expect(
        await pgCode(
          insertResult(pg, W.tn.tenantId, { ...base(id, `n${n++}`), state, reason, eventId: null }),
        ),
        `${state} without an event id`,
      ).toBe('ok');
    // emptying the id of an open row is refused too, and so is opening a row that has none
    const open = await insertResult(pg, W.tn.tenantId, { ...base(id, 'n-open'), state: 'waiting' });
    expect(await pgCode(app(sql`update adresult.ad_result set event_id = null where id = ${open}`))).toBe(
      CHECK,
    );
    const erased = await insertResult(pg, W.tn.tenantId, {
      ...base(id, 'n-erased'),
      state: 'not_sent',
      reason: 'corrected',
      eventId: null,
    });
    expect(
      await pgCode(
        app(sql`update adresult.ad_result
                   set state = 'waiting', reason = null, finished_at = null, next_attempt_at = ${clock.now()}
                 where id = ${erased}`),
      ),
    ).toBe(CHECK);
  });
});

describe('the checks of a rule and of the settings', () => {
  it('the waiting time is 0 to 8,640 minutes (6 days): both ends in, one beyond each end out', async () => {
    for (const [minutes, outcome] of [
      [0, 'ok'],
      [8640, 'ok'],
      [-1, CHECK],
      [8641, CHECK],
    ] as const)
      expect(
        await pgCode(insertRule(pg, W.tn.tenantId, { waitMinutes: minutes, target: `Wait ${minutes}` })),
        String(minutes),
      ).toBe(outcome);
    // default 1,440 when the application role leaves it out
    const [row] = await app<{ wait_minutes: number }>(
      sql`insert into adresult.rule (platform, event, target) values ('meta', 'lead_received', 'Default wait') returning wait_minutes`,
    );
    expect(row?.wait_minutes).toBe(1440);
  });

  it('a target is 1 to 200 characters without control characters; the case is kept', async () => {
    for (const [target, outcome] of [
      ['L', 'ok'],
      ['x'.repeat(200), 'ok'],
      ['Customer/Conversion Action', 'ok'],
      ['', CHECK],
      ['x'.repeat(201), CHECK],
      ['Lead\nPurchase', CHECK],
      ['Lead\u0007', CHECK],
      ['Lead\t', CHECK],
      [' Lead', CHECK],
      ['Lead ', CHECK],
    ] as const)
      expect(await pgCode(insertRule(pg, W.tn.tenantId, { target })), JSON.stringify(target)).toBe(outcome);
    const [row] = await app<{ target: string }>(
      sql`select target from adresult.rule where target = 'Customer/Conversion Action'`,
    );
    expect(row?.target).toBe('Customer/Conversion Action');
  });

  it('a stage rule needs its stage; the other events take none or any; the platform, event and value mode are the listed ones', async () => {
    expect(
      await pgCode(insertRule(pg, W.tn.tenantId, { event: 'stage_entered', stageId: null, target: 'S1' })),
    ).toBe(CHECK);
    expect(
      await pgCode(
        insertRule(pg, W.tn.tenantId, {
          event: 'stage_entered',
          stageId: W.stages.contacted as string,
          target: 'S2',
        }),
      ),
    ).toBe('ok');
    for (const event of ['lead_received', 'visit_booked', 'visit_attended', 'won'] as const)
      expect(await pgCode(insertRule(pg, W.tn.tenantId, { event, target: `E ${event}` })), event).toBe('ok');
    expect(await pgCode(insertRule(pg, W.tn.tenantId, { event: 'lead_sold' as never, target: 'S3' }))).toBe(
      CHECK,
    );
    expect(await pgCode(insertRule(pg, W.tn.tenantId, { platform: 'tiktok' as never, target: 'S4' }))).toBe(
      CHECK,
    );
    expect(await pgCode(insertRule(pg, W.tn.tenantId, { valueMode: 'formula' as never, target: 'S5' }))).toBe(
      CHECK,
    );
    expect(
      await pgCode(
        insertRule(pg, W.tn.tenantId, {
          valueMode: 'fixed',
          valueAmount: '120.50',
          currency: 'AED',
          target: 'S6',
        }),
      ),
    ).toBe('ok');
    expect(
      await pgCode(
        insertRule(pg, W.tn.tenantId, {
          valueMode: 'field',
          valueFieldId: W.fieldId,
          currency: 'AED',
          target: 'S7',
        }),
      ),
    ).toBe('ok');
  });

  it('a setting: the mode is off, test or live, and the going-live moment is there exactly when it is live; one row per business and platform', async () => {
    const tn = await makeTenant(t.db, 'Ad result storage settings', 'AE');
    const id = tn.tenantId;
    const now = clock.now();
    expect(await pgCode(insertSetting(pg, id, { platform: 'meta', mode: 'live', liveSince: null }))).toBe(
      CHECK,
    );
    expect(await pgCode(insertSetting(pg, id, { platform: 'meta', mode: 'off', liveSince: now }))).toBe(
      CHECK,
    );
    expect(await pgCode(insertSetting(pg, id, { platform: 'meta', mode: 'test', liveSince: now }))).toBe(
      CHECK,
    );
    expect(await pgCode(insertSetting(pg, id, { platform: 'meta', mode: 'paused' as never }))).toBe(CHECK);
    expect(await pgCode(insertSetting(pg, id, { platform: 'meta', mode: 'live', liveSince: now }))).toBe(
      'ok',
    );
    expect(await pgCode(insertSetting(pg, id, { platform: 'meta', mode: 'off' }))).toBe(UNIQUE);
    expect(await pgCode(insertSetting(pg, id, { platform: 'google', mode: 'off' }))).toBe('ok');
    // the application role writes the default row the way the commands do: everything off
    const tn2 = await makeTenant(t.db, 'Ad result storage settings two', 'AE');
    const [row] = await t.db.withTenant(
      tn2.tenantId,
      async (tx) =>
        (
          await sql<
            Record<string, unknown>
          >`insert into adresult.setting (platform) values ('meta') returning mode, live_since, automation_stages, send_phone_hash, send_email_hash`.execute(
            tx.db,
          )
        ).rows,
    );
    expect(row).toMatchObject({
      mode: 'off',
      live_since: null,
      automation_stages: false,
      send_phone_hash: false,
      send_email_hash: false,
    });
  });

  it('a Location switch is one row per platform and Location; no row means on', async () => {
    const tn = await makeTenant(t.db, 'Ad result storage switch', 'AE');
    const loc = tn.locationIds[0] as string;
    const put = () =>
      pg.query(
        `insert into adresult.location_switch (tenant_id, platform, location_id, enabled, changed_at) values ($1, 'meta', $2, false, $3)`,
        [tn.tenantId, loc, clock.now()],
      );
    expect(
      (
        await pg.query('select count(*)::int as n from adresult.location_switch where tenant_id = $1', [
          tn.tenantId,
        ])
      ).rows[0].n,
    ).toBe(0);
    expect(await pgCode(put())).toBe('ok');
    expect(await pgCode(put())).toBe(UNIQUE);
    expect(
      await pgCode(
        pg.query(`update adresult.location_switch set platform = 'tiktok' where tenant_id = $1`, [
          tn.tenantId,
        ]),
      ),
    ).toBe(CHECK);
  });
});

describe('the answer of the platform is fenced by a column that only goes up', () => {
  it('turn starts at 0; of several workers that name turn 0 only one takes it, and a late answer that names the old turn changes nothing', async () => {
    const id = await newLead();
    const row = await insertResult(pg, W.tn.tenantId, { inquiryId: id, target: 'Fence', state: 'waiting' });
    const turnOf = async () =>
      (await pg.query('select turn::int as turn from adresult.ad_result where id = $1', [row])).rows[0]
        .turn as number;
    expect(await turnOf()).toBe(0);
    // two workers claim the same row at the same moment: each says "turn 0 -> 1"; only one wins
    const claims = await Promise.all(
      Array.from({ length: 4 }, () =>
        app(
          sql`update adresult.ad_result set turn = turn + 1, state = 'sending', lease_until = ${new Date(clock.now().getTime() + 5 * MINUTE)}
              where id = ${row} and turn = 0 and state = 'waiting' returning turn`,
        ),
      ),
    );
    expect(claims.flat(), 'exactly one worker took the turn').toHaveLength(1);
    expect(await turnOf()).toBe(1);
    // a late answer of the first worker names turn 0: it changes nothing
    expect(
      await app(
        sql`update adresult.ad_result set state = 'accepted', lease_until = null, finished_at = now() where id = ${row} and turn = 0 returning 1`,
      ),
    ).toHaveLength(0);
    // giving an attempt back never gives the turn back: `attempts` can go down, `turn` cannot
    await app(sql`update adresult.ad_result set attempts = 5 where id = ${row}`);
    await app(sql`update adresult.ad_result set attempts = attempts - 1 where id = ${row}`);
    expect(await turnOf(), 'the turn is not given back with the attempt').toBe(1);
  });
});

describe('what the database keeps from changing under a send', () => {
  const row = async (o: Record<string, unknown> = {}) => {
    const id = await insertResult(pg, W.tn.tenantId, {
      inquiryId: await newLead(),
      target: 'Guard',
      ...o,
    } as never);
    return id;
  };
  it('the turn only goes up: lowering it is refused, raising it or keeping it is accepted', async () => {
    const id = await row();
    expect(await pgCode(app(sql`update adresult.ad_result set turn = 3 where id = ${id}`))).toBe('ok');
    expect(await pgCode(app(sql`update adresult.ad_result set turn = 2 where id = ${id}`))).toBe(CHECK);
    expect(await pgCode(app(sql`update adresult.ad_result set turn = 3 where id = ${id}`))).toBe('ok');
    expect((await pg.query('select turn from adresult.ad_result where id = $1', [id])).rows[0].turn).toBe(3);
  });

  it('the first attempt is never changed, and after it the channel is fixed', async () => {
    const first = new Date(clock.now().getTime() - 5 * MINUTE);
    const id = await row({ firstAttemptAt: first, state: 'checking', nextAttemptAt: clock.now() });
    expect(
      await pgCode(
        app(sql`update adresult.ad_result set first_attempt_at = ${clock.now()} where id = ${id}`),
      ),
    ).toBe(CHECK);
    expect(
      await pgCode(app(sql`update adresult.ad_result set first_attempt_at = null where id = ${id}`)),
    ).toBe(CHECK);
    expect(await pgCode(app(sql`update adresult.ad_result set channel = 'whatsapp' where id = ${id}`))).toBe(
      CHECK,
    );
    // before any attempt the channel may still be chosen
    const fresh = await row();
    expect(
      await pgCode(app(sql`update adresult.ad_result set channel = 'whatsapp' where id = ${fresh}`)),
    ).toBe('ok');
  });

  it('the event id is only ever emptied: changing it to another one is refused, emptying it is accepted (on a row that ended)', async () => {
    const id = await row({ state: 'not_sent', reason: 'erased' });
    expect(await pgCode(app(sql`update adresult.ad_result set event_id = ${hex64()} where id = ${id}`))).toBe(
      CHECK,
    );
    expect(await pgCode(app(sql`update adresult.ad_result set event_id = null where id = ${id}`))).toBe('ok');
    expect(
      (await pg.query('select event_id from adresult.ad_result where id = $1', [id])).rows[0].event_id,
    ).toBeNull();
  });
});

describe('a row that was tried and ended: two ways out (refused, tested), none for the rest', () => {
  const ENDED = [
    ['accepted', null],
    ['tested', null],
    ['refused', 'platform_refused'],
    ['not_sent', 'corrected'],
    ['unknown', 'no_answer'],
  ] as const;
  const tried = async (state: string, reason: string | null) =>
    insertResult(pg, W.tn.tenantId, {
      inquiryId: await newLead(),
      target: 'Tried',
      state,
      reason,
      attempts: 1,
      firstAttemptAt: new Date(clock.now().getTime() - 10 * MINUTE),
      requestId: 'req-tried',
      providerCode: 'P1',
      valueSent: '10.00',
      currencySent: 'AED',
      correction: 'due',
    } as never);
  /** the statement that moves a row to `state`, as complete as the table's own checks need (so only the guard can refuse it) */
  const to = (id: string, state: string, reason: string | null = null) => {
    const later = new Date(clock.now().getTime() + 5 * MINUTE);
    const open = ['waiting', 'sending', 'checking'].includes(state);
    return sql`update adresult.ad_result
                  set state = ${state}, reason = ${reason},
                      finished_at = ${open ? null : clock.now()},
                      next_attempt_at = ${state === 'waiting' || state === 'checking' ? later : null},
                      lease_until = ${state === 'sending' ? later : null}
                where id = ${id}`;
  };
  const REASON: Record<string, string | null> = {
    refused: 'platform_blocked',
    not_sent: 'switched_off',
    unknown: 'no_answer',
  };
  const state = async (id: string) =>
    (
      await pg.query(
        'select state, reason, channel, first_attempt_at from adresult.ad_result where id = $1',
        [id],
      )
    ).rows[0];

  it('accepted, unknown and not_sent never change again: to no other state, with another reason or with another finishing time, as the application and as the owner', async () => {
    for (const [from, reason] of ENDED.filter(([f]) => ['accepted', 'unknown', 'not_sent'].includes(f))) {
      const id = await tried(from, reason);
      const was = await state(id);
      for (const target of [
        'waiting',
        'sending',
        'checking',
        'accepted',
        'tested',
        'refused',
        'not_sent',
        'unknown',
      ]) {
        if (target === from) continue;
        expect(await pgCode(app(to(id, target, REASON[target] ?? null))), `${from} -> ${target}`).toBe(CHECK);
      }
      // the same state with another reason or another finishing time is a change too
      if (reason !== null)
        expect(
          await pgCode(app(sql`update adresult.ad_result set reason = 'restored' where id = ${id}`)),
          `${from}: another reason`,
        ).toBe(CHECK);
      expect(
        await pgCode(
          app(
            sql`update adresult.ad_result set finished_at = finished_at + interval '1 minute' where id = ${id}`,
          ),
        ),
        `${from}: another finishing time`,
      ).toBe(CHECK);
      expect(
        await pgCode(
          pg.query(
            `update adresult.ad_result set state = 'waiting', reason = null, finished_at = null, next_attempt_at = now() where id = $1`,
            [id],
          ),
        ),
        `${from} -> waiting (owner)`,
      ).toBe(CHECK);
      expect(await state(id), from).toEqual(was);
    }
  });

  it('refused and tested open again, to waiting only, with the same row and id; to any other state, or with another reason or finishing time, they are refused', async () => {
    for (const [from, reason] of ENDED.filter(([f]) => ['refused', 'tested'].includes(f))) {
      const id = await tried(from, reason);
      const was = await state(id);
      for (const target of ['sending', 'checking', 'accepted', 'tested', 'refused', 'not_sent', 'unknown']) {
        if (target === from) continue;
        expect(await pgCode(app(to(id, target, REASON[target] ?? null))), `${from} -> ${target}`).toBe(CHECK);
      }
      expect(
        await pgCode(
          app(
            sql`update adresult.ad_result set finished_at = finished_at + interval '1 minute' where id = ${id}`,
          ),
        ),
        `${from}: another finishing time`,
      ).toBe(CHECK);
      if (from === 'refused')
        expect(
          await pgCode(app(sql`update adresult.ad_result set reason = 'platform_blocked' where id = ${id}`)),
          'refused with another reason',
        ).toBe(CHECK);
      expect(await state(id), `${from}: nothing changed so far`).toEqual(was);
      // the way out: back to waiting, the row and its id stay
      expect(await pgCode(app(to(id, 'waiting'))), `${from} -> waiting`).toBe('ok');
      const after = await state(id);
      expect(after.state).toBe('waiting');
      expect(after.reason).toBeNull();
      expect(after.channel, 'the channel stays').toBe(was.channel);
      expect(new Date(after.first_attempt_at).getTime(), 'the first attempt stays').toBe(
        new Date(was.first_attempt_at).getTime(),
      );
      expect(
        (await pg.query('select count(*)::int as n from adresult.ad_result where id = $1', [id])).rows[0].n,
        'the same row',
      ).toBe(1);
      // and on that row the channel and the first attempt stay fixed
      expect(
        await pgCode(app(sql`update adresult.ad_result set channel = 'whatsapp' where id = ${id}`)),
        `${from}: channel`,
      ).toBe(CHECK);
      expect(
        await pgCode(app(sql`update adresult.ad_result set first_attempt_at = null where id = ${id}`)),
        `${from}: first attempt`,
      ).toBe(CHECK);
    }
  });

  it('each final state: the ids can still be emptied and the correction changed (what an erasure and a restore do)', async () => {
    for (const [state, reason] of ENDED) {
      const id = await tried(state, reason);
      expect(
        await pgCode(
          app(sql`update adresult.ad_result
                     set event_id = null, request_id = null, provider_code = null, value_sent = null, currency_sent = null,
                         correction = null
                   where id = ${id}`),
        ),
        state,
      ).toBe('ok');
      const [r] = (await pg.query('select * from adresult.ad_result where id = $1', [id])).rows;
      expect(
        [r.event_id, r.request_id, r.provider_code, r.value_sent, r.currency_sent, r.correction],
        state,
      ).toEqual([null, null, null, null, null, null]);
      expect(r.state).toBe(state);
    }
    const id = await tried('accepted', null);
    expect(await pgCode(app(sql`update adresult.ad_result set correction = 'failed' where id = ${id}`))).toBe(
      'ok',
    );
  });

  it('a row that was never tried and ended with a reason that may open again can open (the rule is about a row that left us)', async () => {
    const id = await insertResult(pg, W.tn.tenantId, {
      inquiryId: await newLead(),
      target: 'Never',
      state: 'not_sent',
      reason: 'corrected',
    });
    expect(
      await pgCode(
        app(sql`update adresult.ad_result
                   set state = 'waiting', reason = null, finished_at = null, next_attempt_at = ${clock.now()}
                 where id = ${id}`),
      ),
    ).toBe('ok');
  });
});

describe('writing the row (putAdResult): once, and open again only where nothing ever left us', () => {
  const key = async (inquiryId: string, target = 'Purchase') =>
    (
      await pg.query(
        `select id, state, reason, event_id, occurred_at, next_attempt_at, finished_at from adresult.ad_result where inquiry_id = $1 and target = $2`,
        [inquiryId, target],
      )
    ).rows;
  const put = (inquiryId: string, o: Record<string, unknown> = {}) =>
    t.db.withTenant(W.tn.tenantId, (tx) =>
      putAdResult(tx, clock.now(), {
        inquiryId,
        platform: 'meta',
        channel: 'main',
        target: 'Purchase',
        event: 'won',
        occurredAt: clock.now(),
        eventId: hex64(),
        state: 'waiting',
        nextAttemptAt: new Date(clock.now().getTime() + 60 * MINUTE),
        ...o,
      } as never),
    );

  it('four workers with the same event at the same moment: one creates the row and the others see it (really concurrent, repeated)', async () => {
    for (let round = 0; round < 12; round++) {
      const id = await newLead();
      const outcomes = await Promise.all(Array.from({ length: 4 }, () => put(id)));
      expect(outcomes.map((o) => o.outcome).sort(), `round ${round}`).toEqual([
        'created',
        'kept',
        'kept',
        'kept',
      ]);
      expect(new Set(outcomes.map((o) => o.id)).size).toBe(1);
      expect(await key(id)).toHaveLength(1);
    }
  });

  it('won by mistake, moved back, then really won: the row that never left us opens again, once, and the id stays', async () => {
    const id = await newLead();
    const mistaken = clock.now();
    const first = await put(id, { occurredAt: mistaken });
    expect(first.outcome).toBe('created');
    const eventId = (await key(id))[0].event_id;
    // the read before sending found the lead back in its old stage: the row ended `corrected`, nothing sent
    await pg.query(
      `update adresult.ad_result set state = 'not_sent', reason = 'corrected', finished_at = $2, next_attempt_at = null where id = $1`,
      [first.id, clock.now()],
    );
    clock.advance(MINUTE);
    const real = clock.now();
    const again = await put(id, { occurredAt: real, nextAttemptAt: new Date(real.getTime() + 60 * MINUTE) });
    expect(again).toMatchObject({ id: first.id, outcome: 'reopened', state: 'waiting' });
    const [r] = await key(id);
    expect(r).toMatchObject({ state: 'waiting', reason: null, event_id: eventId, finished_at: null });
    expect(new Date(r.occurred_at).getTime(), 'it counts from the real event').toBe(real.getTime());
    // a third time: the row is waiting now, so it stays
    expect((await put(id)).outcome).toBe('kept');
    expect(await key(id)).toHaveLength(1);
  });

  it('every other row stays as it is: before go live, opted out, accepted, refused, waiting, and a corrected row that was tried once', async () => {
    const stays: [string, Record<string, unknown>][] = [
      ['before live', { state: 'not_sent', reason: 'before_live' }],
      ['opted out', { state: 'not_sent', reason: 'opted_out' }],
      ['switched off', { state: 'not_sent', reason: 'switched_off' }],
      ['accepted', { state: 'accepted', attempts: 1, firstAttemptAt: clock.now() }],
      ['refused', { state: 'refused', reason: 'platform_refused', attempts: 1, firstAttemptAt: clock.now() }],
      ['waiting', { state: 'waiting' }],
      [
        'corrected but tried',
        { state: 'not_sent', reason: 'corrected', attempts: 1, firstAttemptAt: clock.now() },
      ],
    ];
    for (const [name, planted] of stays) {
      const id = await newLead();
      const rowId = await insertResult(pg, W.tn.tenantId, {
        inquiryId: id,
        target: 'Purchase',
        ...planted,
      } as never);
      const before = await key(id);
      const out = await put(id);
      expect(out, name).toMatchObject({ id: rowId, outcome: 'kept' });
      expect(await key(id), `${name} is untouched`).toEqual(before);
    }
    // and those that may open again, each of the three reasons
    for (const reason of ['corrected', 'automation_stage', 'no_click_id'] as const) {
      const id = await newLead();
      const rowId = await insertResult(pg, W.tn.tenantId, {
        inquiryId: id,
        target: 'Purchase',
        state: 'not_sent',
        reason,
      });
      expect(await put(id), reason).toMatchObject({ id: rowId, outcome: 'reopened', state: 'waiting' });
    }
  });
});
