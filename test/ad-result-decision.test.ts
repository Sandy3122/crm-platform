// M16-11b part 2 (plan 4.3): the pure part of "an event fills the record": from the facts of a lead, one rule, the settings and the
// moments that matter, which row is asked for. No database: every fact is given. The same rules are proven end to end through the
// event bus in test/ad-result-consumer.test.ts; this file is the table of edges (the start of a rule, which moment counts, what a
// row that ended `corrected` may open again for).
import { describe, expect, it } from 'vitest';
import {
  type AdResultDecisionInput,
  type AdResultSetting,
  type AdRule,
  decideAdResult,
  reopenEntries,
  startOf,
} from '../src/modules/adresult/index.ts';
import type { InquiryResultFacts } from '../src/modules/inquiry/index.ts';

const MIN = 60_000;
const at = (m: number) => new Date(Date.UTC(2032, 5, 1, 8, 0, 0) + m * MIN);
const NOW = at(1000);

const setting = (o: Partial<AdResultSetting> = {}): AdResultSetting => ({
  platform: 'meta',
  mode: 'live',
  liveSince: at(0),
  testSince: null,
  automationStages: false,
  sendPhoneHash: false,
  sendEmailHash: false,
  sendWebsiteLeads: false,
  slowUntil: null,
  nextSendAt: null,
  lastAcceptedAt: null,
  version: 1,
  ...o,
});
const rule = (o: Partial<AdRule> = {}): AdRule => ({
  id: 'r1',
  platform: 'meta',
  channel: 'main',
  locationId: null,
  event: 'won',
  stageId: null,
  target: 'Purchase',
  waitMinutes: 60,
  valueMode: 'none',
  valueAmount: null,
  valueFieldId: null,
  currency: null,
  enabled: true,
  onSince: at(0),
  version: 1,
  createdAt: at(0),
  updatedAt: at(0),
  warnings: [],
  inForce: true,
  ...o,
});
const ids = (o: object) => ({
  gclid: null,
  gbraid: null,
  wbraid: null,
  fbclid: null,
  fbc: null,
  ctwaClid: null,
  metaLeadId: null,
  clickedAt: null,
  waClickedAt: null,
  ...o,
});
const facts = (o: Partial<InquiryResultFacts> = {}): InquiryResultFacts => ({
  inquiryId: 'lead1',
  contactId: 'person1',
  locationId: 'loc1',
  stageId: 'won',
  outcome: 'won',
  createdAt: at(10),
  provenance: 'captured',
  clickIds: ids({ metaLeadId: 'ml1' }),
  stageEntries: [
    { toStageId: 'new', outcome: 'open', origin: 'created', changedAt: at(10) },
    { toStageId: 'won', outcome: 'won', origin: 'user', changedAt: at(100) },
  ] as InquiryResultFacts['stageEntries'],
  links: [],
  ...o,
});
const input = (o: Partial<AdResultDecisionInput> = {}): AdResultDecisionInput => ({
  now: NOW,
  facts: facts(),
  visits: [],
  rule: rule(),
  setting: setting(),
  location: { changedAt: null },
  lastRestoreAt: null,
  ...o,
});
const dueOf = (d: ReturnType<typeof decideAdResult>): Date | null | undefined =>
  d && 'nextAttemptAt' in d ? d.nextAttemptAt : undefined;
const entry = (toStageId: string, outcome: 'open' | 'won' | 'lost', origin: string, m: number) => ({
  toStageId,
  outcome,
  origin,
  changedAt: at(m),
});

describe('the start of a rule: the latest of going live, the rule, the Location and the last restore', () => {
  it('each of the four can be the latest; off has none; test mode counts from the moment test was switched on', () => {
    const base = {
      setting: setting({ liveSince: at(10) }),
      rule: rule({ onSince: at(20) }),
      location: { changedAt: at(30) },
      lastRestoreAt: at(40),
    };
    expect(startOf(base)).toEqual(at(40));
    expect(startOf({ ...base, lastRestoreAt: at(5) })).toEqual(at(30));
    expect(startOf({ ...base, lastRestoreAt: null, location: { changedAt: null } })).toEqual(at(20));
    expect(
      startOf({ ...base, rule: rule({ onSince: null }), lastRestoreAt: null, location: { changedAt: null } }),
    ).toEqual(at(10));
    expect(startOf({ ...base, setting: setting({ mode: 'off', liveSince: null }) })).toBeNull();
    expect(
      startOf({ ...base, setting: setting({ mode: 'test', liveSince: null, testSince: at(50) }) }),
    ).toEqual(at(50));
  });
});

describe('which row a rule asks for', () => {
  it('won: the row is waiting from the moment of the win, due after the waiting time, never before now', () => {
    const d = decideAdResult(input({ now: at(120) }));
    expect(d).toMatchObject({
      state: 'waiting',
      occurredAt: at(100),
      nextAttemptAt: at(160),
      target: 'Purchase',
      ruleId: 'r1',
    });
    // the waiting time is over: due now, not in the past
    expect(dueOf(decideAdResult(input({ now: at(500) })))).toEqual(at(500));
    // test mode has no waiting time
    expect(
      dueOf(
        decideAdResult(
          input({ now: at(120), setting: setting({ mode: 'test', liveSince: null, testSince: at(0) }) }),
        ),
      ),
    ).toEqual(at(120));
  });

  it('no row when the event did not happen, when the platform is off, or for an origin that never counts', () => {
    expect(
      decideAdResult(
        input({ facts: facts({ stageEntries: [entry('new', 'open', 'created', 10)] as never }) }),
      ),
    ).toBeNull();
    expect(decideAdResult(input({ setting: setting({ mode: 'off', liveSince: null }) }))).toBeNull();
    for (const origin of ['import', 'restore', 'migration', 'parameter_change'])
      expect(
        decideAdResult(
          input({
            facts: facts({
              stageEntries: [entry('new', 'open', 'created', 10), entry('won', 'won', origin, 100)] as never,
            }),
          }),
        ),
        origin,
      ).toBeNull();
    expect(decideAdResult(input({ rule: rule({ event: 'visit_attended' }) }))).toBeNull();
    expect(decideAdResult(input({ rule: rule({ event: 'visit_booked' }) }))).toBeNull();
  });

  it('lead received counts from the creation; a stage rule counts for its own stage only', () => {
    expect(decideAdResult(input({ rule: rule({ event: 'lead_received' }) }))).toMatchObject({
      state: 'waiting',
      occurredAt: at(10),
    });
    const s = (stageId: string) =>
      decideAdResult(
        input({
          facts: facts({
            stageEntries: [
              entry('new', 'open', 'created', 10),
              entry('contacted', 'open', 'user', 50),
            ] as never,
          }),
          rule: rule({ event: 'stage_entered', stageId, waitMinutes: 0 }),
        }),
      );
    expect(s('contacted')).toMatchObject({ state: 'waiting', occurredAt: at(50), stageId: 'contacted' });
    expect(s('booked')).toBeNull();
  });

  it('visits: the first link; the first attended linked visit, never later than now; an unlinked or unattended seat is nothing', () => {
    const linked = facts({
      links: [
        { attendeeId: 'a', linkedAt: at(70) },
        { attendeeId: 'b', linkedAt: at(90) },
      ],
    });
    expect(
      decideAdResult(
        input({
          facts: linked,
          visits: [
            { attendeeId: 'a', active: true, attended: false, attendedAt: null },
            { attendeeId: 'b', active: true, attended: false, attendedAt: null },
          ],
          rule: rule({ event: 'visit_booked', waitMinutes: 0 }),
        }),
      ),
    ).toMatchObject({
      occurredAt: at(70),
    });
    // only a seat that is still held counts: the first seat was cancelled, so the booked visit is the second
    const heldB = [
      { attendeeId: 'a', active: false, attended: false, attendedAt: null },
      { attendeeId: 'b', active: true, attended: false, attendedAt: null },
    ];
    const booked = (visits: typeof heldB) =>
      decideAdResult(input({ facts: linked, visits, rule: rule({ event: 'visit_booked', waitMinutes: 0 }) }));
    expect(booked(heldB)).toMatchObject({ occurredAt: at(90) });
    expect(booked(heldB.map((x) => ({ ...x, active: false })))).toBeNull();
    const v = (attendeeId: string, attendedAt: Date | null) => ({
      attendeeId,
      active: true,
      attended: attendedAt !== null,
      attendedAt,
    });
    const vis = (visits: ReturnType<typeof v>[]) =>
      decideAdResult(
        input({ facts: linked, visits, rule: rule({ event: 'visit_attended', waitMinutes: 0 }) }),
      );
    expect(vis([v('a', null), v('b', at(300))])).toMatchObject({ occurredAt: at(300) });
    expect(vis([v('b', at(300)), v('a', at(200))])?.occurredAt, 'the first one that was attended').toEqual(
      at(200),
    );
    expect(vis([v('zzz', at(200))]), 'a seat of nobody the lead is linked to').toBeNull();
    expect(vis([v('a', null)])).toBeNull();
    expect(vis([v('a', at(5000))])?.occurredAt, 'an attended time in the future counts as now').toEqual(NOW);
  });
});

describe('what must not count', () => {
  it('before the start: before_live, restored when a restore came after it, also when it happened again since', () => {
    expect(decideAdResult(input({ setting: setting({ liveSince: at(500) }) }))).toMatchObject({
      state: 'not_sent',
      reason: 'before_live',
      occurredAt: at(100),
    });
    expect(decideAdResult(input({ rule: rule({ onSince: at(500) }) }))).toMatchObject({
      reason: 'before_live',
    });
    expect(decideAdResult(input({ location: { changedAt: at(500) } }))).toMatchObject({
      reason: 'before_live',
    });
    expect(decideAdResult(input({ lastRestoreAt: at(500) }))).toMatchObject({
      state: 'not_sent',
      reason: 'restored',
    });
    // exactly at the start counts
    expect(decideAdResult(input({ setting: setting({ liveSince: at(100) }) }))?.state).toBe('waiting');
    // the lead was in the stage before the start and entered it again after: still before
    const again = facts({
      stageEntries: [
        entry('new', 'open', 'created', 10),
        entry('won', 'won', 'user', 100),
        entry('won', 'won', 'user', 700),
      ] as never,
    });
    expect(decideAdResult(input({ facts: again, setting: setting({ liveSince: at(500) }) }))).toMatchObject({
      reason: 'before_live',
    });
  });

  it('a lead that is not captured is imported, whatever else is true', () => {
    for (const p of ['imported:other_crm', 'imported:x'])
      expect(decideAdResult(input({ facts: facts({ provenance: p }) }))).toMatchObject({
        state: 'not_sent',
        reason: 'imported',
      });
    expect(
      decideAdResult(input({ facts: facts({ provenance: null }) }))?.state,
      'no provenance row is read as captured',
    ).toBe('waiting');
  });

  it('a stage an automation set counts only when the business switched that on; a later move of a person counts', () => {
    const auto = facts({
      stageEntries: [entry('new', 'open', 'created', 10), entry('won', 'won', 'automation', 100)] as never,
    });
    expect(decideAdResult(input({ facts: auto }))).toMatchObject({
      state: 'not_sent',
      reason: 'automation_stage',
    });
    expect(decideAdResult(input({ facts: auto, setting: setting({ automationStages: true }) }))?.state).toBe(
      'waiting',
    );
    const later = facts({
      stageEntries: [
        entry('new', 'open', 'created', 10),
        entry('won', 'won', 'automation', 100),
        entry('contacted', 'open', 'user', 200),
        entry('won', 'won', 'user', 300),
      ] as never,
    });
    expect(decideAdResult(input({ facts: later }))).toMatchObject({ state: 'waiting', occurredAt: at(300) });
  });
});

describe('a row that ended corrected opens again only for what happened after it', () => {
  const mistake = facts({
    stageEntries: [
      entry('new', 'open', 'created', 10),
      entry('won', 'won', 'user', 100),
      entry('contacted', 'open', 'user', 150),
      entry('won', 'won', 'user', 900),
    ] as never,
  });
  it('the real win after the correction is the moment; the mistaken one is not used again', () => {
    expect(decideAdResult(input({ facts: mistake, now: at(910), reopenEntries: [3] }))).toMatchObject({
      state: 'waiting',
      occurredAt: at(900),
      nextAttemptAt: at(960),
    });
    // nothing since the correction: nothing to write
    expect(decideAdResult(input({ facts: facts(), reopenEntries: [] }))).toBeNull();
    // without a correction the first win is the moment (the row is kept as it is)
    expect(decideAdResult(input({ facts: mistake, now: at(910) }))).toMatchObject({ occurredAt: at(100) });
  });
});

describe('a lead with nothing to send it by', () => {
  it("ends no_click_id at once, with the time of the event, and no waiting time; an id for the rule's way makes it waiting", () => {
    const none = decideAdResult(input({ facts: facts({ clickIds: ids({}) }) }));
    expect(none).toMatchObject({ state: 'not_sent', reason: 'no_click_id', occurredAt: at(100) });
    expect(dueOf(none), 'no sender turn to wake').toBeUndefined();
    expect(decideAdResult(input({ facts: facts({ clickIds: null }) }))).toMatchObject({
      reason: 'no_click_id',
    });
    // an id of another way is no id for this rule
    const g = (o: object) =>
      decideAdResult(
        input({
          facts: facts({ clickIds: ids(o) }),
          rule: rule({ platform: 'google' }),
          setting: setting({ platform: 'google' }),
        }),
      );
    expect(g({ gclid: 'x' })?.state).toBe('waiting');
    expect(g({ metaLeadId: 'ml' })).toMatchObject({ reason: 'no_click_id' });
    const wa = (o: object) =>
      decideAdResult(input({ facts: facts({ clickIds: ids(o) }), rule: rule({ channel: 'whatsapp' }) }));
    expect(wa({ ctwaClid: 'w' })?.state).toBe('waiting');
    expect(wa({ metaLeadId: 'ml' }), 'a WhatsApp rule is not sent by a lead ads id').toMatchObject({
      reason: 'no_click_id',
    });
    // what ended earlier for another reason keeps that reason
    expect(
      decideAdResult(input({ facts: facts({ clickIds: ids({}), provenance: 'imported:x' }) })),
    ).toMatchObject({ reason: 'imported' });
    expect(
      decideAdResult(
        input({ facts: facts({ clickIds: ids({}) }), setting: setting({ liveSince: at(500) }) }),
      ),
    ).toMatchObject({ reason: 'before_live' });
  });
});

describe('which entries may open a corrected result', () => {
  const won = (...e: ReturnType<typeof entry>[]) => ({
    stageEntries: [entry('new', 'open', 'created', 10), ...e] as never,
  });
  it('won: the entries after the last move out of a win up to the end (position 0 is the first stage); also one 300 ms before the end', () => {
    const f = won(
      entry('won', 'won', 'user', 100),
      entry('contacted', 'open', 'user', 150),
      entry('won', 'won', 'user', 999),
    );
    expect(reopenEntries(f, { event: 'won' }, at(1000))).toEqual([3]);
    const late = won(entry('won', 'won', 'user', 100), entry('contacted', 'open', 'user', 1500));
    expect(reopenEntries(late, { event: 'won' }, at(1000))).toEqual([]);
    expect(reopenEntries(won(entry('contacted', 'open', 'user', 50)), { event: 'won' }, at(1000))).toEqual(
      [],
    );
  });
  it('the same millisecond: a real win with the changed_at of the move back is after it by position (R1b), the mistaken one is not', () => {
    const f = won(
      entry('won', 'won', 'user', 100),
      entry('contacted', 'open', 'user', 150),
      entry('won', 'won', 'user', 150),
    );
    expect(reopenEntries(f, { event: 'won' }, at(1000))).toEqual([3]);
    const d = decideAdResult(input({ facts: facts(f as never), now: at(1000), reopenEntries: [3] }));
    expect(d).toMatchObject({ state: 'waiting', occurredAt: at(150) });
  });
  it('visit events have no limit (null): their moments come only from what is true now', () => {
    const f = won(entry('won', 'won', 'user', 100));
    expect(reopenEntries(f, { event: 'visit_booked' }, at(1000))).toBeNull();
    expect(reopenEntries(f, { event: 'visit_attended' }, at(1000))).toBeNull();
  });
  it('a stage rule: the move out of its stage; the real entry after it opens, the old entry does not', () => {
    const f = won(
      entry('booked', 'open', 'user', 100),
      entry('contacted', 'open', 'user', 200),
      entry('booked', 'open', 'user', 700),
    );
    const rl = { event: 'stage_entered' as const, stageId: 'booked' };
    expect(reopenEntries(f, rl, at(800))).toEqual([3]);
    const d = decideAdResult(
      input({
        facts: facts(f as never),
        rule: rule({ ...rl, waitMinutes: 0 }),
        now: at(800),
        reopenEntries: [3],
      }),
    );
    expect(d).toMatchObject({ state: 'waiting', occurredAt: at(700) });
    expect(
      decideAdResult(
        input({ facts: facts(f as never), rule: rule({ ...rl }), now: at(800), reopenEntries: [] }),
      ),
    ).toBeNull();
  });
});
