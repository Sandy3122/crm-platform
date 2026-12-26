// M16-13a part 2: the product's Meta sender end to end. Real worker pools on real PostgreSQL 18, the product's own wiring
// (`registerAdResults` with `metaAdSenders`: the account of every turn read from the database in that business, the token revealed
// from the secret store at each send) and the fake of Meta (meta-events-fake.ts) in place of the network. Written from the outline
// and the criteria of TASKS-M16 (M16-13a), not from the code.
//   * the event goes to the dataset of the business's own connection with its own token, in the body and never in an address
//   * no request while the business's mode is off or the platform is stopped by operations
//   * two businesses at once: each dataset gets only its own business's events, with its own token; one's removal leaves the other
//   * a Swap or a Disconnect while a turn is held before its request: nothing leaves with the old token
//   * test mode counts only in the test dataset; with no test connection (or only a test connection when live) nothing is sent
//   * a restored business sends nothing
//   * the token, the lead id, the hashes, Meta's own words and the raw answer are in no table, mail or log line the sender writes
//   * a token Meta refuses stops the connection (`access_expired`), says so once, and a new token is the one used afterwards
//   * a result with only hashes goes as the plan's hash-only event and never to a WhatsApp connection
//   * the account is read and the request made with no transaction open
// Not covered: the real network (never reached: the fake fails the test on any other host), Google, the screen's words, the first
// real answer of Meta to a hash-only event (accepted by inference, see the outline).
import type { Client } from 'pg';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import {
  connectAdPlatform,
  endOpenAfterRestore,
  setAdResultSwitches,
  switchOffAfterRestore,
} from '../src/modules/adresult/index.ts';
import { addContactPoint } from '../src/modules/contact/index.ts';
import { TestClock } from '../src/platform/clock/index.ts';
import { letters } from './support/ad-connection.ts';
import { keyed, sha256, VECTORS } from './support/ad-keys.ts';
import { productRig } from './support/ad-meta-product.ts';
import { pausedBeforeRequest, whileHeld } from './support/ad-paused.ts';
import {
  actx,
  admin,
  business,
  depsOf,
  disconnect,
  HOUR,
  idleInTransaction,
  MINUTE,
  mode,
  type Ready,
  ready,
  rowOf,
  type SenderRig,
  settle,
  tick,
  until,
} from './support/ad-sender.ts';
import { ctxOf, say } from './support/ad-sharing.ts';
import { createTestDb, type TestDb } from './support/db.ts';
import {
  DATASETS,
  errorReply,
  META_TEXT,
  META_TRACE,
  type MetaFake,
  metaFake,
  watchOutput,
} from './support/meta-events-fake.ts';

const clock = new TestClock('2036-06-01T08:00:00Z');
let t: TestDb;
let root: Client;
let r: SenderRig;
/** the same wiring with the check dependencies a turn held before its request needs */
let heldRig: SenderRig;
let fake: MetaFake;
beforeAll(async () => {
  t = await createTestDb({ appPoolSize: 12 });
  root = await t.raw('postgres');
  r = productRig(t, root, clock, () => fake);
  heldRig = productRig(t, root, clock, () => fake, { held: true });
}, 120_000);
afterAll(async () => t?.dispose());
beforeEach(() => {
  fake = metaFake(clock);
});
afterEach(() => {
  fake.assertClean();
  fake.uninstall();
});

const token = () => `tok${letters(30)}`;
const dataset = (() => {
  let n = 600_000_000_000_100;
  return () => String(++n);
})();
/** a Meta connection of the business with its own token in the store (the product's own steps; it wakes the sender) */
async function plug(
  x: Pick<Ready, 'w'>,
  purpose: 'results' | 'test' | 'whatsapp',
  accountId: string,
  tok = token(),
  rig: SenderRig = r,
) {
  const c = await connectAdPlatform(
    depsOf(rig, x.w),
    { platform: 'meta', purpose, accountId, ...(purpose === 'whatsapp' ? { waAccountId: dataset() } : {}) },
    tok,
  );
  return { id: c.id, token: tok, accountId };
}
const goesOut = (x: Pick<Ready, 'rowId'>, rig: SenderRig = r) =>
  until(rig, async () => (await rowOf(rig, x.rowId)).state === 'accepted', { stepMs: 31_000, max: 12 });
/** the event requests that reached the fake: dataset, the token field, the target and the event id */
const events = () =>
  fake.calls
    .filter((c) => c.method === 'POST' && /\/events$/.test(c.url.split('?')[0] ?? ''))
    .map((c) => {
      const form = new URLSearchParams(c.body ?? '');
      const ev = (JSON.parse(form.get('data') ?? '[]') as Record<string, unknown>[])[0] ?? {};
      return {
        url: c.url,
        dataset: /\/(\d+)\/events/.exec(c.url)?.[1] ?? '',
        token: form.get('access_token') ?? '',
        target: String(ev.event_name),
        eventId: String(ev.event_id),
        body: c.body ?? '',
      };
    });

describe('one connection, one dataset, one token', () => {
  it('the event goes to the business’s own dataset with its own token in the body only, once, with no transaction open at the moment of the request', async () => {
    const x = await ready(r, 'own-dataset');
    const c = await plug(x, 'results', DATASETS.results);
    fake.will({ kind: 'hang' });
    const running = settle(r);
    for (let i = 0; i < 100 && fake.hanging() === 0; i++) await new Promise((res) => setTimeout(res, 50));
    expect(fake.hanging(), 'the request reached Meta').toBe(1);
    // the account read, the token reveal and the request are all outside a transaction: nothing sits idle in one while Meta is asked
    await new Promise((res) => setTimeout(res, 700));
    expect(await idleInTransaction(r), 'a transaction was held open during the call').toBe(0);
    fake.release();
    await running;
    await goesOut(x);
    const sent = events();
    expect(sent).toHaveLength(1);
    expect(sent[0]).toMatchObject({
      dataset: DATASETS.results,
      token: c.token,
      target: x.target,
      eventId: x.eventId,
    });
    expect(sent[0]?.url, 'the token is never in an address').not.toContain(c.token);
    expect(fake.counted(x.target, x.eventId)).toBe(1);
  });
});

describe('nothing is sent while the business or the platform switch is off', () => {
  it('a business whose mode is off sends nothing, however long it waits; a live business next to it does', async () => {
    const off = await ready(r, 'mode-off');
    const live = await ready(r, 'mode-on');
    await mode(r, off.w, 'meta', 'off');
    const offConn = await plug(off, 'results', dataset());
    const liveConn = await plug(live, 'results', dataset());
    await goesOut(live);
    await tick(r, 3 * HOUR);
    expect(
      events().map((e) => e.token),
      'only the live business was asked',
    ).toEqual([liveConn.token]);
    expect(events().some((e) => e.token === offConn.token)).toBe(false);
    expect((await rowOf(r, off.rowId)).state).not.toBe('accepted');
  });

  it('a platform stopped by operations sends nothing for any business; when it is let go again the waiting result goes', async () => {
    const x = await ready(r, 'platform-stop');
    r.stopped.push('meta');
    try {
      await plug(x, 'results', dataset());
      await tick(r, 2 * HOUR);
      expect(events(), 'nothing left while Meta is stopped').toHaveLength(0);
      expect((await rowOf(r, x.rowId)).state).not.toBe('accepted');
    } finally {
      r.stopped.length = 0;
    }
    await plug(x, 'results', dataset());
    await goesOut(x);
    expect(events()).toHaveLength(1);
  });
});

describe('two businesses never mix their connection, dataset or token', () => {
  it('each dataset only gets its own business’s events with its own token; removing one business’s connection leaves the other sending', async () => {
    const a = await ready(r, 'mix-a');
    const b = await ready(r, 'mix-b');
    const c = await ready(r, 'mix-c');
    const ca = await plug(a, 'results', '600000000000201');
    const cb = await plug(b, 'results', '600000000000202');
    const cc = await plug(c, 'results', '600000000000203');
    await disconnect(r, c.w, cc.id);
    await goesOut(a);
    await goesOut(b);
    await tick(r, 2 * HOUR);
    const got = events();
    expect(got).toHaveLength(2);
    const pair = (d: string) => got.find((e) => e.dataset === d);
    expect(pair('600000000000201')).toMatchObject({ token: ca.token, target: a.target, eventId: a.eventId });
    expect(pair('600000000000202')).toMatchObject({ token: cb.token, target: b.target, eventId: b.eventId });
    expect(
      got.some((e) => e.dataset === '600000000000203' || e.token === cc.token),
      'the disconnected one',
    ).toBe(false);
    // no body holds the other business's token
    expect(pair('600000000000201')?.body).not.toContain(cb.token);
    expect(pair('600000000000202')?.body).not.toContain(ca.token);
  });
});

describe('a Swap or a Disconnect while a turn is held before its request', () => {
  it('a Disconnect: nothing goes out with the old token', async () => {
    const x = await ready(heldRig, 'held-disconnect');
    const held = await pausedBeforeRequest(heldRig, { ...x, platform: 'meta' }, 'disconnect');
    const old = (
      await root.query(
        `select id, secret_ref from adresult.connection where tenant_id = $1 and status = 'active'`,
        [x.w.tn.tenantId],
      )
    ).rows[0] as { id: string; secret_ref: string };
    const oldToken = await heldRig.secrets.reveal(old.secret_ref as never);
    await whileHeld(held, disconnect(heldRig, x.w, old.id), 'Disconnect');
    await held.finish();
    await tick(heldRig, 3 * HOUR);
    expect(events().filter((e) => e.token === oldToken)).toEqual([]);
    expect(fake.calls.map((c) => c.body ?? '').join('\n')).not.toContain(oldToken);
    expect((await rowOf(heldRig, x.rowId)).state).not.toBe('accepted');
  });

  it('a Swap: the old token is never used; a request, if any, carries the new token and the new dataset', async () => {
    const x = await ready(heldRig, 'held-swap');
    const held = await pausedBeforeRequest(heldRig, { ...x, platform: 'meta' }, 'swap');
    const old = (
      await root.query(
        `select id, secret_ref, account_id from adresult.connection where tenant_id = $1 and status = 'active'`,
        [x.w.tn.tenantId],
      )
    ).rows[0] as { id: string; secret_ref: string; account_id: string };
    const oldToken = await heldRig.secrets.reveal(old.secret_ref as never);
    const fresh = await whileHeld(held, plug(x, 'results', dataset(), token(), heldRig), 'Swap');
    await held.finish();
    await goesOut(x, heldRig).catch(() => undefined);
    await tick(heldRig, HOUR);
    for (const e of events()) {
      expect(e.token, 'the old token is never sent').not.toBe(oldToken);
      expect(e.dataset, 'the old dataset is never asked').not.toBe(old.account_id);
      expect(e.token).toBe(fresh.token);
    }
    expect(fake.calls.map((c) => `${c.url}\n${c.body ?? ''}`).join('\n')).not.toContain(oldToken);
  });
});

describe('test mode never counts as live', () => {
  it('in test mode the event goes to the test dataset only: the live dataset counts nothing', async () => {
    const w = await business(r, 'test-mode');
    await mode(r, w, 'meta', 'test');
    clock.advance(MINUTE);
    const x = await ready(r, 'test-mode', { w });
    const live = await plug(x, 'results', DATASETS.results);
    const test = await plug(x, 'test', DATASETS.test);
    await goesOut(x).catch(() => undefined);
    await tick(r, HOUR);
    const got = events();
    expect(got.length).toBeGreaterThan(0);
    for (const e of got) {
      expect(e.dataset).toBe(DATASETS.test);
      expect(e.token).toBe(test.token);
      expect(e.token).not.toBe(live.token);
    }
    expect(fake.counted(x.target, x.eventId, 'live')).toBe(0);
    expect(fake.counted(x.target, x.eventId, 'test')).toBe(1);
  });

  it('in test mode with only a live connection nothing is sent; live with only a test connection nothing is sent', async () => {
    const wa = await business(r, 'test-mode-no-test-conn');
    await mode(r, wa, 'meta', 'test');
    clock.advance(MINUTE);
    const a = await ready(r, 'test-mode-no-test-conn', { w: wa });
    await plug(a, 'results', DATASETS.results);
    const b = await ready(r, 'live-only-test-conn');
    await plug(b, 'test', DATASETS.test);
    await tick(r, 3 * HOUR);
    expect(events(), 'no request at all').toHaveLength(0);
    expect(fake.counted(a.target, a.eventId, 'live')).toBe(0);
    expect(fake.counted(b.target, b.eventId, 'live')).toBe(0);
  });
});

describe('a restored business sends nothing', () => {
  it('after a restore its waiting results end and no request leaves, with a live connection and the sender woken; another business still sends', async () => {
    const x = await ready(r, 'restored');
    const other = await ready(r, 'not-restored');
    const c = await plug(x, 'results', dataset());
    const now = clock.now();
    await root.query('update platform.tenant set last_restore_at = $2 where id = $1', [x.w.tn.tenantId, now]);
    await t.db.withTenant(x.w.tn.tenantId, async (tx) => {
      await switchOffAfterRestore(tx, now);
      await endOpenAfterRestore(tx, now);
    });
    clock.advance(MINUTE);
    const oc = await plug(other, 'results', dataset());
    await goesOut(other);
    await tick(r, 3 * HOUR);
    expect(events().map((e) => e.token)).toEqual([oc.token]);
    expect(events().some((e) => e.token === c.token)).toBe(false);
    expect((await rowOf(r, x.rowId)).state).not.toBe('accepted');
  });
});

describe('nothing personal is kept or logged', () => {
  it('the token, the lead id, the hashes, Meta’s words and its trace id are in no table, mail or log line; they ARE in the one request that needs them', async () => {
    const watch = watchOutput();
    try {
      const x = await ready(r, 'privacy', { value: 250 });
      const boss = await admin(r, x.w, 'privacy');
      const tel = VECTORS.phone;
      const mail = VECTORS.email;
      await t.db.withTenant(x.w.tn.tenantId, async (tx) => {
        const c = ctxOf({ t, clock, registry: r.runtime.registry }, tx);
        await addContactPoint(c, x.contactId, { kind: 'phone', value: tel, primary: true });
        await addContactPoint(c, x.contactId, { kind: 'email', value: mail, primary: true });
      });
      await t.db.withTenant(x.w.tn.tenantId, (tx) =>
        setAdResultSwitches(actx(r, tx), 'meta', { sendPhoneHash: true, sendEmailHash: true }),
      );
      await say({ t, clock, registry: r.runtime.registry }, x.w.tn, x.contactId, 'yes');
      // the first answer is lost; the second is refused with Meta's own words; then access ends for the business
      fake.will({ kind: 'lose' }, errorReply(400, 100));
      const c = await plug(x, 'results', DATASETS.results);
      await until(r, async () => fake.requests() >= 2, { stepMs: 31_000, max: 10 });
      fake.expireAccess('expired');
      const y = await ready(r, 'privacy-2', { like: x });
      await tick(r, 10 * MINUTE);
      await tick(r, 10 * MINUTE);
      expect(fake.requests()).toBeGreaterThanOrEqual(3);
      const needles = [
        c.token,
        x.clickId,
        sha256(tel.replace('+', '')),
        sha256(mail),
        VECTORS.metaPhoneHash,
        VECTORS.emailHash,
        META_TEXT,
        META_TRACE,
        y.eventId,
        x.eventId,
      ];
      // the request itself holds what it must (a control: the search below can find these things)
      const body = fake.calls.map((k) => k.body ?? '').join('\n');
      expect(body).toContain(c.token);
      expect(body).toContain(x.clickId);
      expect(body).toContain(VECTORS.metaPhoneHash);
      // and nowhere else
      const tables = [
        'adresult.ad_result',
        'adresult.setting',
        'adresult.rule',
        'adresult.connection',
        'platform.work_item',
        'platform.audit_log',
        'task.task',
      ];
      for (const name of tables)
        for (const [i, needle] of needles.entries()) {
          if (name === 'adresult.ad_result' && (needle === x.eventId || needle === y.eventId)) continue; // the id is the row's own
          if (name === 'platform.work_item' && (needle === x.eventId || needle === y.eventId)) continue;
          const q = await root.query(
            `select count(*)::int as n from ${name} z where strpos(lower(z::text), $1) > 0`,
            [needle.toLowerCase()],
          );
          expect(Number(q.rows[0].n), `${name} holds secret ${i}`).toBe(0);
        }
      const outside = JSON.stringify([r.mail.adminNotices, r.mail.sent, r.ops]) + watch.text();
      for (const needle of needles.slice(0, 8))
        expect(
          outside.toLowerCase().includes(needle.toLowerCase()),
          `output holds ${needle.slice(0, 8)}`,
        ).toBe(false);
      expect(boss).toContain('@');
    } finally {
      watch.stop();
    }
  });
});

describe('a token Meta refuses stops the connection and says so', () => {
  it('health access_expired with its code, the people with the right told once, no loop; a new token is the one used afterwards', async () => {
    const x = await ready(r, 'refused-token');
    const boss = await admin(r, x.w, 'refused');
    fake.expireAccess('expired');
    const first = await plug(x, 'results', DATASETS.results);
    await settle(r);
    expect(fake.requests()).toBe(1);
    const row = await rowOf(r, x.rowId);
    expect(row.state, 'the result waits').toBe('waiting');
    const conn = (
      await root.query('select health, health_code, status from adresult.connection where id = $1', [
        first.id,
      ])
    ).rows[0] as { health: string; health_code: string | null; status: string };
    expect(conn.health).toBe('access_expired');
    expect(conn.health_code).toBe('expired');
    // the notice is queued a few seconds ahead (the product's own jitter): a short wait, no more requests
    await tick(r, 2 * MINUTE);
    expect(
      r.mail.adminNotices.filter((m) => m.to === boss && m.kind === 'ad_results_access_expired'),
    ).toHaveLength(1);
    for (let i = 0; i < 6; i++) await tick(r, HOUR);
    expect(fake.requests(), 'an expired connection is not tried again and again').toBe(1);
    expect(
      r.mail.adminNotices.filter((m) => m.to === boss && m.kind === 'ad_results_access_expired'),
      'told once',
    ).toHaveLength(1);
    // a new token on the same dataset: that one is used, the old one never again
    fake.reconnect();
    const second = await plug(x, 'results', DATASETS.results);
    await goesOut(x);
    const sent = events();
    expect(sent[0]?.token).toBe(first.token);
    expect(sent.at(-1)?.token).toBe(second.token);
    expect(sent.filter((e) => e.token === first.token)).toHaveLength(1);
    expect(fake.counted(x.target, x.eventId)).toBe(1);
  });

  it('a blocked dataset: health blocked, the people told, the event not counted', async () => {
    const x = await ready(r, 'blocked-dataset');
    const boss = await admin(r, x.w, 'blocked');
    fake.block(true);
    const c = await plug(x, 'results', DATASETS.results);
    await settle(r);
    const conn = (await root.query('select health from adresult.connection where id = $1', [c.id]))
      .rows[0] as {
      health: string;
    };
    expect(conn.health).toBe('blocked');
    await tick(r, 2 * MINUTE);
    expect(r.mail.adminNotices.filter((m) => m.to === boss && m.kind.includes('blocked'))).toHaveLength(1);
    expect(fake.counted(x.target, x.eventId)).toBe(0);
  });
});

describe('a result with only hashes', () => {
  it('goes as the hash-only event: its own keys, the two hashes, no CRM payload; accepted once', async () => {
    const k = await keyed(r, 'hash-only', {
      platform: 'meta',
      phone: true,
      email: true,
      switches: { phone: true, email: true },
      click: 'none',
    });
    await say({ t, clock, registry: r.runtime.registry }, k.w.tn, k.contactId, 'yes');
    const c = await plug(k, 'results', DATASETS.results);
    await goesOut({ rowId: k.rowId as string });
    const ev = fake.lastEvent();
    expect(Object.keys(ev).sort()).toEqual([
      'action_source',
      'event_id',
      'event_name',
      'event_time',
      'user_data',
    ]);
    expect(ev).toMatchObject({ action_source: 'system_generated', event_name: k.target });
    expect(ev.user_data).toEqual({ em: VECTORS.emailHash, ph: VECTORS.metaPhoneHash });
    const form = fake.lastForm();
    expect(form?.get('access_token')).toBe(c.token);
    expect(JSON.stringify(ev)).not.toMatch(/lead_event_source|event_source|lead_id/);
    expect(fake.counted(k.target, String(ev.event_id))).toBe(1);
  });

  it('never goes to a WhatsApp connection: no request is made', async () => {
    const k = await keyed(r, 'hash-only-wa', {
      platform: 'meta',
      phone: true,
      email: true,
      switches: { phone: true, email: true },
      click: 'none',
    });
    await say({ t, clock, registry: r.runtime.registry }, k.w.tn, k.contactId, 'yes');
    await root.query(`update adresult.ad_result set channel = 'whatsapp' where id = $1`, [k.rowId]);
    await plug(k, 'whatsapp', DATASETS.whatsapp);
    await tick(r, 3 * HOUR);
    expect(fake.requests(), 'no request to a WhatsApp dataset').toBe(0);
    expect((await rowOf(r, k.rowId as string)).state).not.toBe('accepted');
  });
});
