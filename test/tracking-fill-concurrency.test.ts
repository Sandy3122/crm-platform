// M16-03b part 2 (PADR-005, 049): the fill of older leads when things go wrong or happen at the same time, over HTTP and the real
// worker pools on real PostgreSQL 18. Written from the task's criteria and the approved plan (.local/m16-plans/m16-03b-09-plan.md,
// "Filling older leads, without a migration" and the changes after the plan check, point 2). The ordinary behaviour (only empty
// fields, no event, the report) is in test/tracking-fill.test.ts. Synthetic data only; letters-only words.
//
// What it proves
//   * a batch that fails halfway (a write error injected by a trigger of the test database) changes none of its leads, is tried
//     again, and the run ends with every lead filled exactly once (version +1, one change-feed entry): none left out, none done twice
//   * an item that dies after its attempts shows as `stopped` with reason `failed`; starting again after a new preview finishes the
//     rest, and the leads already done are not done again
//   * a worker that is stopped like a killed process leaves its item to the next worker; nothing is done twice
//   * two workers at once (really concurrent, repeated) fill every lead once
//   * every batch compares the settings tag: a mapping changed (or deleted) meanwhile stops the run with `stopped` and reason
//     `settings_changed`, the rest of the leads are not filled by the old setting, the old tag is `preview_stale`, and a new preview
//     and start finishes without redoing the first batch
//   * a held lead is left alone, an erased person's lead gets no value back, and a lead of a merged person is filled once, as the
//     preview said (preview against result)
//   * an erasure at the very same moment as a batch (real concurrency, repeated): no deadlock (the item runs once, no retry), the
//     erased person's lead has no value afterwards and the others are filled
// Not covered: more than a few hundred leads (the batch size is the builder's, 200 in the plan), the 5,000-group cap of the list.
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { makeTenant } from './support/db.ts';
import {
  type Choice,
  choiceField,
  drain,
  type FillItem,
  fieldValue,
  fillItems,
  leadRow,
  letTimePass,
  makeLead,
  managerWith,
  PATHS,
  poolD,
  readPreview,
  readState,
  rowsOf,
  scalar,
} from './support/tracking-fill-rig.ts';
import { type Person, type Rig, startRig, type Tenant } from './support/tracking-routes-rig.ts';

declare global {
  interface Response {
    // biome-ignore lint/suspicious/noExplicitAny: test responses are read as loose JSON
    json(): Promise<any>;
  }
}

const LEADS = 250; // two batches of 200 and 50, whatever the builder's batch size is, as long as it is below 250

let rig: Rig;
let X: Tenant;
let F: Choice;
let boss: Person; // tracking.manage + lead rights + contacts.manage + retention rights
let xLeads: string[] = []; // oldest first
let feedBase = 0;
const post = (path: string, body: unknown = {}) => rig.send('POST', boss.cookie, path, body);
const problem = async (res: Response) => (await res.json()) as { code: string };

async function preview() {
  const res = await post(PATHS.preview, {});
  expect(res.status).toBe(200);
  return readPreview(await res.json());
}
async function stateOf() {
  const res = await rig.send('GET', boss.cookie, PATHS.fill);
  expect(res.status).toBe(200);
  return readState(await res.json());
}
async function startFill(tag: string) {
  const res = await post(PATHS.fill, { settings_tag: tag });
  expect(res.status, await res.clone().text()).toBe(202);
}
const mappingOf = async (tenantBoss: Person, pattern: string) => {
  const list = (await (await rig.send('GET', tenantBoss.cookie, '/v1/tracking/value-maps')).json()).data as {
    id: string;
    version: number;
    pattern: string;
  }[];
  return list.find((m) => m.pattern === pattern) as { id: string; version: number };
};
async function mapSpring(who: Person, f: Choice, pattern = 'spring') {
  const res = await rig.send('POST', who.cookie, '/v1/tracking/value-maps', {
    url_name: 'utm_campaign',
    field_id: f.id,
    option_id: f.options.Spring,
    match: 'starts_with',
    pattern,
  });
  expect(res.status).toBe(201);
}
/** all leads of the world back to "not filled, version 1", as a fixture */
async function reset() {
  const c = await rig.t.raw('postgres');
  await c.query(
    `update inquiry.inquiry set custom_values = custom_values - $2::text, version = 1 where tenant_id = $1`,
    [X.tenantId, F.id],
  );
  feedBase = await rawFeed();
}
const versions = async () =>
  rowsOf<{ id: string; version: number; filled: boolean }>(
    rig,
    `select id, version, (custom_values ? $2) as filled from inquiry.inquiry where tenant_id = $1 order by id`,
    [X.tenantId, F.id],
  );
const rawFeed = async () =>
  Number(
    await scalar(
      rig,
      `select count(*) as n from platform.change_entry where tenant_id = $1 and origin = 'parameter_change'`,
      [X.tenantId],
    ),
  );
/** change-feed entries of origin parameter_change since the last reset */
const fillFeed = async () => (await rawFeed()) - feedBase;
/** a fault in the database for one lead: its update fails, as a write error would */
async function breakWriteOf(inquiryId: string) {
  const c = await rig.t.raw('postgres');
  await c.query(`create or replace function public.fill_fault() returns trigger language plpgsql as
    $$ begin raise exception 'injected fill fault'; end $$`);
  await c.query(`drop trigger if exists fill_fault on inquiry.inquiry`);
  await c.query(
    `create trigger fill_fault before update on inquiry.inquiry for each row when (old.id = '${inquiryId}') execute function public.fill_fault()`,
  );
}
async function repairWrite() {
  const c = await rig.t.raw('postgres');
  await c.query(`drop trigger if exists fill_fault on inquiry.inquiry`);
}
const openItems = (items: FillItem[]) => items.filter((i) => i.state === 'ready' || i.state === 'claimed');

beforeAll(async () => {
  rig = await startRig();
  X = await makeTenant(rig.t.db, 'Fill concurrency', 'AE');
  boss = await managerWith(rig, X, [
    'inquiries.view',
    'contacts.view',
    'contacts.manage',
    'retention.manage',
    'retention_hold.view',
  ]);
  F = await choiceField(rig, X, 'campaign_group');
  await mapSpring(boss, F);
  const loc = X.locationIds[0] as string;
  const made: string[] = [];
  for (let i = 0; i < LEADS; i += 10) {
    const part = await Promise.all(
      Array.from({ length: Math.min(10, LEADS - i) }, () =>
        makeLead(rig, X, loc, { first: { utm_campaign: 'spring-sale' } }),
      ),
    );
    made.push(...part.map((p) => p.inquiryId));
  }
  xLeads = [...made].sort();
}, 300_000);
afterAll(async () => {
  await repairWrite().catch(() => undefined);
  await rig?.stop();
});

describe('a fill that is interrupted', () => {
  it('a batch that fails halfway changes none of its leads and is tried again; every lead is filled exactly once at the end, with no start by hand', async () => {
    await reset();
    const last = xLeads[xLeads.length - 1] as string; // by id, so in the last batch
    const p = await preview();
    expect(p.wouldFill).toBe(LEADS);
    await startFill(p.tag);
    await breakWriteOf(last);
    const pool = poolD(rig, 'crash-1');
    expect((await pool.runOnce()).length).toBe(1); // the first batch
    const afterFirst = await versions();
    const done = afterFirst.filter((v) => v.filled).length;
    expect(done).toBeGreaterThan(0);
    expect(done).toBeLessThan(LEADS);
    expect(await fillFeed()).toBe(done);
    // the next batch meets the fault: nothing of it is written, it is not lost, it is tried again
    await pool.runOnce().catch(() => undefined);
    const stuck = await versions();
    expect(stuck.filter((v) => v.filled).length, 'a failed batch writes nothing of itself').toBe(done);
    expect(stuck.filter((v) => v.version !== 1).length).toBe(done);
    const items = await fillItems(rig, X.tenantId);
    expect(openItems(items), 'the failed batch waits for its next attempt').toHaveLength(1);
    expect(openItems(items)[0]?.attempt).toBe(1);
    expect((await stateOf()).state).toBe('running');
    // the fault goes; the clock passes the retry; the worker goes on from where it was
    await repairWrite();
    await letTimePass(rig, X.tenantId);
    await drain(pool);
    const end = await versions();
    expect(end.filter((v) => !v.filled)).toEqual([]);
    expect(
      end.every((v) => v.version === 2),
      'every lead was written once: none twice, none skipped',
    ).toBe(true);
    expect(await fillFeed()).toBe(LEADS);
    expect((await stateOf()).state).toBe('idle');
    expect(openItems(await fillItems(rig, X.tenantId))).toEqual([]);
  });

  it('an item that dies shows as stopped with the reason failed; a new preview and start finish the rest, and the leads done before are not done again', async () => {
    await reset();
    const last = xLeads[xLeads.length - 1] as string;
    const p = await preview();
    await startFill(p.tag);
    await breakWriteOf(last);
    const pool = poolD(rig, 'crash-2');
    for (let i = 0; i < 12; i++) {
      await letTimePass(rig, X.tenantId);
      await pool.runOnce().catch(() => undefined);
    }
    const items = await fillItems(rig, X.tenantId);
    expect(openItems(items)).toEqual([]);
    expect(items.some((i) => i.state === 'dead' || i.state === 'failed')).toBe(true);
    const state = await stateOf();
    expect(state.state).toBe('stopped');
    expect(state.reason).toBe('failed');
    const partial = await versions();
    const done = partial.filter((v) => v.filled).length;
    expect(done).toBeGreaterThan(0);
    expect(done).toBeLessThan(LEADS);
    // repaired: starting again is safe, needs a new preview that counts only what is left
    await repairWrite();
    const second = await preview();
    expect(second.wouldFill).toBe(LEADS - done);
    await startFill(second.tag);
    await drain(pool);
    const end = await versions();
    expect(end.every((v) => v.filled && v.version === 2)).toBe(true);
    expect(await fillFeed()).toBe(LEADS);
    expect((await stateOf()).state).toBe('idle');
  });

  it('a worker stopped like a killed process leaves its item to the next worker; nothing is done twice and nothing is left out', async () => {
    await reset();
    const p = await preview();
    await startFill(p.tag);
    const dying = poolD(rig, 'killed');
    await dying.dispatchOnce(); // claims the item and starts it, nobody waits for it
    dying.abandon();
    await letTimePass(rig, X.tenantId); // the lease of the dead worker has run out
    const next = poolD(rig, 'taker');
    await drain(next);
    // what the dead worker was still doing may finish; the fence of the item keeps it from being counted twice
    await new Promise((r) => setTimeout(r, 300));
    await drain(next);
    const end = await versions();
    expect(end.filter((v) => !v.filled)).toEqual([]);
    expect(
      end.every((v) => v.version === 2),
      'each lead written once',
    ).toBe(true);
    expect(await fillFeed()).toBe(LEADS);
    expect(openItems(await fillItems(rig, X.tenantId))).toEqual([]);
  });
});

describe('two workers at once', () => {
  it('fill every lead once; repeated', async () => {
    for (let round = 0; round < 3; round++) {
      await reset();
      const known = new Set((await fillItems(rig, X.tenantId)).map((i) => i.id));
      const p = await preview();
      expect(p.wouldFill, `round ${round}`).toBe(LEADS);
      await startFill(p.tag);
      const w1 = poolD(rig, `w1-${round}`, 2);
      const w2 = poolD(rig, `w2-${round}`, 2);
      let idle = 0;
      for (let i = 0; i < 60 && idle < 2; i++) {
        const [a, b] = await Promise.all([w1.runOnce(), w2.runOnce()]);
        idle = a.length + b.length === 0 ? idle + 1 : 0;
      }
      const end = await versions();
      expect(
        end.filter((v) => !v.filled),
        `round ${round}`,
      ).toEqual([]);
      expect(
        end.every((v) => v.version === 2),
        `round ${round}: written once`,
      ).toBe(true);
      expect(await fillFeed(), `round ${round}`).toBe(LEADS);
      const items = (await fillItems(rig, X.tenantId)).filter((i) => !known.has(i.id));
      expect(items.length).toBeGreaterThan(0);
      expect(openItems(items)).toEqual([]);
      expect(
        items.every((i) => i.attempt <= 1),
        'no batch needed a second attempt',
      ).toBe(true);
      // never two at once for one business: the ordering key of every item is the same one
      expect(new Set(items.map((i) => i.ordering_key)).size).toBe(1);
    }
  });
});

describe('a mapping that changes while a fill runs', () => {
  it('a change after the first batch stops the run with settings_changed; the old tag is preview_stale; a new preview and start finish the rest', async () => {
    await reset();
    const p = await preview();
    await startFill(p.tag);
    const pool = poolD(rig, 'changed-1');
    await pool.runOnce(); // the first batch
    const first = (await versions()).filter((v) => v.filled).length;
    expect(first).toBeGreaterThan(0);
    expect(first).toBeLessThan(LEADS);
    const m = await mappingOf(boss, 'spring');
    const patched = await rig.send(
      'PATCH',
      boss.cookie,
      `/v1/tracking/value-maps/${m.id}`,
      { pattern: 'spring-' },
      { 'if-match': `"${m.version}"` },
    );
    expect(patched.status).toBe(200);
    await drain(pool);
    const state = await stateOf();
    expect(state.state).toBe('stopped');
    expect(state.reason).toBe('settings_changed');
    expect((await versions()).filter((v) => v.filled).length, 'no lead is filled by the old setting').toBe(
      first,
    );
    expect(openItems(await fillItems(rig, X.tenantId))).toEqual([]);
    // starting from the old preview is refused; a new one counts what is left and finishes it
    const stale = await post(PATHS.fill, { settings_tag: p.tag });
    expect(stale.status).toBe(409);
    expect((await problem(stale)).code).toBe('preview_stale');
    const fresh = await preview();
    expect(fresh.wouldFill).toBe(LEADS - first);
    await startFill(fresh.tag);
    await drain(pool);
    const end = await versions();
    expect(
      end.every((v) => v.filled && v.version === 2),
      'the first batch was not redone',
    ).toBe(true);
    expect((await stateOf()).state).toBe('idle');
    // put the setting back for the tests after
    const again = await mappingOf(boss, 'spring-');
    await rig.send(
      'PATCH',
      boss.cookie,
      `/v1/tracking/value-maps/${again.id}`,
      { pattern: 'spring' },
      { 'if-match': `"${again.version}"` },
    );
  });

  it('a mapping deleted after the start stops the run too, and fills nothing more', async () => {
    await reset();
    const p = await preview();
    await startFill(p.tag);
    const pool = poolD(rig, 'changed-2');
    await pool.runOnce();
    const first = (await versions()).filter((v) => v.filled).length;
    const m = await mappingOf(boss, 'spring');
    const del = await rig.send('DELETE', boss.cookie, `/v1/tracking/value-maps/${m.id}`, undefined, {
      'if-match': `"${m.version}"`,
    });
    expect(del.status).toBe(204);
    await drain(pool);
    const state = await stateOf();
    expect([state.state, state.reason]).toEqual(['stopped', 'settings_changed']);
    expect((await versions()).filter((v) => v.filled).length).toBe(first);
    // the mapping comes back (new id); the run can be started again
    await mapSpring(boss, F);
    const fresh = await preview();
    expect(fresh.wouldFill).toBe(LEADS - first);
    await startFill(fresh.tag);
    await drain(pool);
    expect((await versions()).every((v) => v.filled && v.version === 2)).toBe(true);
  });
});

describe('held, erased and merged leads', () => {
  it('a held lead is left alone, an erased person’s lead gets no value back, a merged person’s lead is filled once; the preview and the result agree', async () => {
    const t = await makeTenant(rig.t.db, 'Fill held erased merged', 'AE');
    const who = await managerWith(rig, t, [
      'inquiries.view',
      'contacts.view',
      'contacts.manage',
      'retention.manage',
      'retention_hold.view',
    ]);
    const f = await choiceField(rig, t, 'mix_group');
    await mapSpring(who, f);
    const loc = t.locationIds[0] as string;
    const L = {
      plain1: await makeLead(rig, t, loc, { first: { utm_campaign: 'spring-sale' } }),
      plain2: await makeLead(rig, t, loc, { first: { utm_campaign: 'spring-sale' } }),
      held: await makeLead(rig, t, loc, { first: { utm_campaign: 'spring-sale' } }),
      erased: await makeLead(rig, t, loc, { first: { utm_campaign: 'spring-sale' } }),
      loser: await makeLead(rig, t, loc, { first: { utm_campaign: 'spring-sale' } }),
      survivor: await makeLead(rig, t, loc, { noVisit: true }),
    };
    const send = (path: string, body: unknown = {}) => rig.send('POST', who.cookie, path, body);
    expect(
      (
        await send(`/v1/contacts/${L.held.contactId}/retention-hold`, {
          reason: 'dispute',
          review_on: '2027-06-01',
        })
      ).status,
    ).toBe(201);
    const p = await (async () => {
      const res = await send(PATHS.preview, {});
      expect(res.status).toBe(200);
      return readPreview(await res.json());
    })();
    expect(p.wouldFill).toBe(4); // held is left alone, the other four are counted (the erased one, not yet erased, too)
    // between the preview and the start: one person is erased, one is merged into another
    expect((await send(`/v1/contacts/${L.erased.contactId}/erasure`, {})).status).toBe(202);
    const merge = await send('/v1/contact-merges', {
      loser_id: L.loser.contactId,
      survivor_id: L.survivor.contactId,
    });
    expect(merge.status, await merge.clone().text()).toBe(201);
    expect((await send(`/v1/contact-merges/${(await merge.json()).id}/confirm`)).status).toBe(200);
    const before = Object.fromEntries(
      await Promise.all(
        Object.entries(L).map(async ([k, l]) => [k, await leadRow(rig, l.inquiryId)] as const),
      ),
    );
    // erasing and merging do not change a mapping, so the preview is still good
    const started = await send(PATHS.fill, { settings_tag: p.tag });
    expect(started.status, await started.clone().text()).toBe(202);
    await drain(poolD(rig, 'mix'));
    expect(await fieldValue(rig, L.plain1.inquiryId, f)).toBe(f.options.Spring);
    expect(await fieldValue(rig, L.plain2.inquiryId, f)).toBe(f.options.Spring);
    expect(
      await fieldValue(rig, L.loser.inquiryId, f),
      'a merged person’s lead, which now belongs to the survivor, is filled',
    ).toBe(f.options.Spring);
    expect(await fieldValue(rig, L.held.inquiryId, f), 'held: left alone').toBeNull();
    expect(
      await fieldValue(rig, L.erased.inquiryId, f),
      'no value comes back for an erased person',
    ).toBeNull();
    for (const k of ['held', 'erased'] as const) {
      const now = await leadRow(rig, L[k].inquiryId);
      expect(now.version, `${k} not touched`).toBe(before[k]?.version);
    }
    expect((await leadRow(rig, L.loser.inquiryId)).version).toBe((before.loser?.version ?? 0) + 1);
    // the result against the preview: the preview counted four, one of them was erased before the start
    const filled = Number(
      await scalar(
        rig,
        `select count(*) as n from inquiry.inquiry where tenant_id = $1 and custom_values ? $2`,
        [t.tenantId, f.id],
      ),
    );
    expect(filled).toBe(p.wouldFill - 1);
    expect(
      Number(
        await scalar(rig, `select count(*) as n from inquiry.touch_value where inquiry_id = $1`, [
          L.erased.inquiryId,
        ]),
      ),
    ).toBe(0);
    expect(
      (
        await (async () => {
          const r = await rig.send('GET', who.cookie, PATHS.fill);
          return readState(await r.json());
        })()
      ).state,
    ).toBe('idle');
  });
});

describe('an erasure at the same moment as a batch', () => {
  it('no deadlock and no value comes back: the item runs once without a retry, the erased person’s lead stays empty, the others are filled; repeated', async () => {
    const t = await makeTenant(rig.t.db, 'Fill erasure race', 'AE');
    const who = await managerWith(rig, t, [
      'inquiries.view',
      'contacts.view',
      'retention.manage',
      'retention_hold.view',
    ]);
    const f = await choiceField(rig, t, 'race_group');
    await mapSpring(who, f);
    const loc = t.locationIds[0] as string;
    const pool = poolD(rig, 'race');
    let seed = 7;
    const jitter = () => {
      seed = (seed * 1103515245 + 12345) % 2147483648;
      return seed % 12;
    };
    for (let round = 0; round < 6; round++) {
      const round_leads = await Promise.all(
        Array.from({ length: 24 }, () => makeLead(rig, t, loc, { first: { utm_campaign: 'spring-sale' } })),
      );
      const pre = await rig.send('POST', who.cookie, PATHS.preview, {});
      const p = readPreview(await pre.json());
      expect(p.wouldFill, `round ${round}`).toBe(24);
      expect((await rig.send('POST', who.cookie, PATHS.fill, { settings_tag: p.tag })).status).toBe(202);
      const doomed = round_leads.filter((_, i) => i % 4 === 0); // six of 24
      const [erasures] = await Promise.all([
        Promise.all(
          doomed.map(async (l) => {
            await new Promise((r) => setTimeout(r, jitter()));
            return rig.send('POST', who.cookie, `/v1/contacts/${l.contactId}/erasure`, {});
          }),
        ),
        (async () => {
          await new Promise((r) => setTimeout(r, jitter()));
          return pool.runOnce();
        })(),
      ]);
      await drain(pool);
      expect(
        erasures.map((e) => e.status),
        `round ${round}: erasures`,
      ).toEqual(doomed.map(() => 202));
      for (const l of doomed) {
        expect(await fieldValue(rig, l.inquiryId, f), `round ${round}: no value comes back`).toBeNull();
        expect(
          Number(
            await scalar(rig, `select count(*) as n from inquiry.touch_value where inquiry_id = $1`, [
              l.inquiryId,
            ]),
          ),
        ).toBe(0);
      }
      for (const l of round_leads.filter((l) => !doomed.includes(l)))
        expect(await fieldValue(rig, l.inquiryId, f), `round ${round}: the others are filled`).toBe(
          f.options.Spring,
        );
      const items = await fillItems(rig, t.tenantId);
      expect(openItems(items)).toEqual([]);
      expect(
        items.every((i) => i.state === 'done' && i.attempt <= 1 && i.last_error_code === null),
        `round ${round}: no retry, no error`,
      ).toBe(true);
      expect((await rig.send('GET', who.cookie, PATHS.fill).then((r) => r.json())).state).toBe('idle');
    }
    expect(rig.logged.filter((l) => /deadlock/i.test(l))).toEqual([]);
  }, 180_000);
});
