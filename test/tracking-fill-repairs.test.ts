// M16-03b part 2, the audit's repairs (PADR-005, 049, 052): who may start a fill, and what a batch does when the world changes
// between the moment it READS its page of leads and the moment it LOCKS a lead. Real PostgreSQL 18, real worker pool, real HTTP.
//
// How the gap is made deterministic (no luck of timing): a "sentinel" lead is the first one of the batch, and its Contact row is
// held FOR UPDATE by the test, so the batch has read its page and then stands still at its first lock. While it stands there the
// test does the real thing through the API (a merge, an erasure, a person's write) and commits it; then the lock is released and
// the batch goes on with a page that is no longer true.
//
// What it proves
//   * a person with `tracking.manage` but `inquiries.view` for one Location only, or not at all, is 403 on preview and on start,
//     with nothing about leads in the answer and no run made; the person with `inquiries.view` everywhere is not refused
//   * a lead moved to the survivor by a merge between the read and the lock is filled in the end, exactly once (version +1, one
//     change-feed entry), whether the batch retries or goes on
//   * an erasure in the same gap: no value comes back, no feed entry for the erased person's lead
//   * a person who writes the same field in the same gap keeps their value; the run does not overwrite it
// Not covered here: a real restoreTenant with an open fill (see the report: the restore helpers need a second world).
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { type ContactCtx, confirmMerge } from '../src/modules/contact/index.ts';
import { makeInquiryMergeMover } from '../src/modules/inquiry/index.ts';
import { uuidv7 } from '../src/platform/ids.ts';
import { makeTenant } from './support/db.ts';
import {
  type Choice,
  choiceField,
  drain,
  fieldValue,
  fillItems,
  leadRow,
  letTimePass,
  makeLead,
  managerWith,
  PATHS,
  poolD,
  readPreview,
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

let rig: Rig;
const send = (who: Person, path: string, body: unknown = {}, extra?: Record<string, string>) =>
  rig.send('POST', who.cookie, path, body, extra);

interface World {
  t: Tenant;
  boss: Person;
  editor: Person;
  f: Choice;
}
let seq = 0;
async function world(label: string): Promise<World> {
  const t = await makeTenant(rig.t.db, `Fill repairs ${label} ${++seq}`, 'AE');
  const boss = await managerWith(rig, t, [
    'inquiries.view',
    'contacts.view',
    'contacts.manage',
    'retention.manage',
    'retention_hold.view',
  ]);
  const editor = await rig.member(t.tenantId, [
    'locations.view',
    'contacts.view',
    'inquiries.view',
    'inquiries.manage',
  ]);
  const f = await choiceField(rig, t, 'repair_group');
  const res = await send(boss, '/v1/tracking/value-maps', {
    url_name: 'utm_campaign',
    field_id: f.id,
    option_id: f.options.Spring,
    match: 'starts_with',
    pattern: 'spring',
  });
  expect(res.status).toBe(201);
  return { t, boss, editor, f };
}
const spring = (w: World, noVisit = false) =>
  makeLead(
    rig,
    w.t,
    w.t.locationIds[0] as string,
    noVisit ? { noVisit: true } : { first: { utm_campaign: 'spring-sale' } },
  );
const previewOf = async (who: Person) => {
  const res = await send(who, PATHS.preview, {});
  expect(res.status).toBe(200);
  return readPreview(await res.json());
};
const startOf = async (who: Person, tag: string) => {
  const res = await send(who, PATHS.fill, { settings_tag: tag });
  expect(res.status, await res.clone().text()).toBe(202);
};
const fillEntries = async (w: World, inquiryId: string) =>
  Number(
    await scalar(
      rig,
      `select count(*) as n from platform.change_entry
        where tenant_id = $1 and entity_type = 'inquiry' and entity_id = $2 and origin = 'parameter_change'`,
      [w.t.tenantId, inquiryId],
    ),
  );

/** is any backend of this test database waiting for a lock? */
const someoneWaits = async () =>
  Number(
    await scalar(
      rig,
      `select count(*) as n from pg_stat_activity where datname = $1 and wait_event_type = 'Lock'`,
      [rig.t.name],
    ),
  ) > 0;

/**
 * Runs one batch of the fill with the Contact of `sentinelContactId` held, waits until the batch stands still at a lock, runs
 * `during` (the world changes and commits), then lets the batch go and finishes it.
 */
async function batchWithGap(w: World, sentinelContactId: string, during: () => Promise<void>) {
  const holder = await rig.t.raw('postgres');
  await holder.query('begin');
  await holder.query('select 1 from contact.contact where id = $1 for update', [sentinelContactId]);
  const pool = poolD(rig, `gap-${++seq}`);
  const running = pool.runOnce();
  let waited = 0;
  while (!(await someoneWaits())) {
    if (++waited > 200) throw new Error('the batch never reached its first lock');
    await new Promise((r) => setTimeout(r, 25));
  }
  try {
    await during();
  } finally {
    await holder.query('commit');
  }
  await running.catch(() => undefined);
  // whatever the batch did (went on, or failed and waits for its retry), the run is carried to its end
  for (let i = 0; i < 6; i++) {
    await letTimePass(rig, w.t.tenantId);
    await drain(pool);
  }
}

beforeAll(async () => {
  rig = await startRig();
}, 120_000);
afterAll(async () => rig?.stop());

describe('who may start a fill: inquiries.view for every Location', () => {
  it('a person with tracking.manage and inquiries.view for one Location only, or none, is 403 on the preview and on the start, with nothing about leads in the answer', async () => {
    const w = await world('rights');
    await spring(w);
    await spring(w);
    const oneLocation = await managerWith(rig, w.t, [], {
      id: w.t.locationIds[0] as string,
      perms: ['inquiries.view', 'contacts.view'],
    });
    const noLeads = await managerWith(rig, w.t, []);
    const good = await previewOf(w.boss); // the person who may: counts the leads, and the tag is good
    expect(good.wouldFill).toBe(2);
    for (const who of [oneLocation, noLeads]) {
      const pre = await send(who, PATHS.preview, {});
      expect(pre.status).toBe(403);
      const text = await pre.text();
      for (const word of ['would_fill', 'leads_scanned', 'settings_tag', 'field_id'])
        expect(text).not.toContain(word);
      const run = await send(who, PATHS.fill, { settings_tag: good.tag });
      expect(run.status).toBe(403);
      expect(await run.text()).not.toContain('would_fill');
    }
    expect(await fillItems(rig, w.t.tenantId), 'nothing was started for a person who may not').toEqual([]);
    // the same person is not refused for what they may do: the state of the run, and the settings routes
    expect((await rig.send('GET', oneLocation.cookie, PATHS.fill)).status).toBeLessThan(500);
    // and the person with the right everywhere starts it
    await startOf(w.boss, good.tag);
    await drain(poolD(rig, 'rights'));
    expect(await fillItems(rig, w.t.tenantId)).not.toEqual([]);
  });
});

describe('a batch whose page is no longer true when it locks a lead', () => {
  it('a lead moved to the survivor by a merge between the read and the lock is filled in the end, exactly once', async () => {
    const w = await world('merge');
    const loser = await spring(w);
    const survivor = await spring(w, true);
    const p = await previewOf(w.boss);
    expect(p.wouldFill).toBe(1);
    const proposed = await send(w.boss, '/v1/contact-merges', {
      loser_id: loser.contactId,
      survivor_id: survivor.contactId,
    });
    expect(proposed.status, await proposed.clone().text()).toBe(201);
    const mergeId = (await proposed.json()).id as string;
    await startOf(w.boss, p.tag);
    const pool = poolD(rig, 'merge-gap');
    let versionAfterMerge = 0;
    let merged!: () => void;
    let release!: () => void;
    const mergeDone = new Promise<void>((r) => {
      merged = r;
    });
    const hold = new Promise<void>((r) => {
      release = r;
    });
    const mergeTx = rig.t.db.withTenant(w.t.tenantId, async (tx) => {
      await confirmMerge(
        {
          tx,
          clock: rig.clock,
          registry: rig.app.runtime.registry,
          bus: rig.app.runtime.bus,
          actor: { actorType: 'membership', actorId: w.boss.membershipId, correlationId: uuidv7() },
          origin: 'user',
        } as unknown as ContactCtx,
        mergeId,
        {
          movers: [makeInquiryMergeMover({ reporting: rig.app.runtime.reporting, bus: rig.app.runtime.bus })],
        },
      );
      versionAfterMerge = (
        await tx.db
          .selectFrom('inquiry.inquiry')
          .select('version')
          .where('id', '=', loser.inquiryId)
          .executeTakeFirstOrThrow()
      ).version;
      merged();
      await hold; // the merge stays uncommitted until the test lets it go
    });
    await mergeDone;
    const running = pool.runOnce(); // started outside the merge's unit of work: a worker is its own process
    try {
      let waited = 0;
      while (!(await someoneWaits())) {
        if (++waited > 200) throw new Error('the batch never reached the lock of the Contact');
        await new Promise((r) => setTimeout(r, 25));
      }
    } finally {
      release();
    }
    await mergeTx;
    await running.catch(() => undefined);
    expect(
      await scalar(rig, 'select count(*) as n from inquiry.inquiry where id = $1 and contact_id = $2', [
        loser.inquiryId,
        survivor.contactId,
      ]),
      'the lead now belongs to the survivor',
    ).toBe('1');
    // whatever the batch did (went on, or failed and waits for its retry), the run is carried to its end
    for (let i = 0; i < 6; i++) {
      await letTimePass(rig, w.t.tenantId);
      await drain(pool);
    }
    expect(await fieldValue(rig, loser.inquiryId, w.f), 'the moved lead is filled in the end').toBe(
      w.f.options.Spring,
    );
    const now = await leadRow(rig, loser.inquiryId);
    expect(now.version, 'exactly once: the merge’s version and one more').toBe(versionAfterMerge + 1);
    expect(await fillEntries(w, loser.inquiryId)).toBe(1);
    expect((await rig.send('GET', w.boss.cookie, PATHS.fill).then((r) => r.json())).state).toBe('idle');
    expect(
      (await fillItems(rig, w.t.tenantId)).filter((i) => i.state === 'ready' || i.state === 'claimed'),
    ).toEqual([]);
  });

  it('an erasure between the read and the lock: nothing comes back for the erased person, and no entry says it was filled', async () => {
    const w = await world('erase');
    const sentinel = await spring(w);
    const doomed = await spring(w);
    const p = await previewOf(w.boss);
    expect(p.wouldFill).toBe(2);
    await startOf(w.boss, p.tag);
    await batchWithGap(w, sentinel.contactId, async () => {
      const gone = await send(w.boss, `/v1/contacts/${doomed.contactId}/erasure`, {});
      expect(gone.status, await gone.clone().text()).toBe(202);
    });
    expect(await fieldValue(rig, doomed.inquiryId, w.f), 'no value comes back').toBeNull();
    expect(await fillEntries(w, doomed.inquiryId), 'the run never wrote to the erased person’s lead').toBe(0);
    expect(
      await scalar(rig, 'select count(*) as n from inquiry.touch_value where inquiry_id = $1', [
        doomed.inquiryId,
      ]),
    ).toBe('0');
    expect(await fieldValue(rig, sentinel.inquiryId, w.f), 'the others are filled').toBe(w.f.options.Spring);
    expect((await rig.send('GET', w.boss.cookie, PATHS.fill).then((r) => r.json())).state).toBe('idle');
  });

  it('a person who writes the same field in the same gap keeps their value; the run does not overwrite it', async () => {
    const w = await world('person');
    const sentinel = await spring(w);
    const target = await spring(w);
    const p = await previewOf(w.boss);
    expect(p.wouldFill).toBe(2);
    await startOf(w.boss, p.tag);
    await batchWithGap(w, sentinel.contactId, async () => {
      const got = await rig.send('GET', w.editor.cookie, `/v1/inquiries/${target.inquiryId}`);
      expect(got.status).toBe(200);
      const wrote = await rig.send(
        'PATCH',
        w.editor.cookie,
        `/v1/inquiries/${target.inquiryId}`,
        { custom_fields: { repair_group: w.f.options.Summer } },
        { 'if-match': got.headers.get('etag') as string },
      );
      expect(wrote.status, await wrote.clone().text()).toBe(200);
    });
    expect(await fieldValue(rig, target.inquiryId, w.f), 'the person’s value stays').toBe(w.f.options.Summer);
    expect(await fillEntries(w, target.inquiryId), 'the run wrote nothing to it').toBe(0);
    expect(await fieldValue(rig, sentinel.inquiryId, w.f)).toBe(w.f.options.Spring);
    const rows = await rowsOf<{ version: number }>(rig, 'select version from inquiry.inquiry where id = $1', [
      target.inquiryId,
    ]);
    expect(rows[0]?.version).toBe(2); // the person's one change, nothing of the run
  });
});
