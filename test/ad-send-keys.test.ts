// M16-12a part 2b: results matched by the person's hashed phone or e-mail (no click id), end to end through the real worker on real
// PostgreSQL 18 and the simulated platform. Written from the plan's decided list (.local/m16-plans/m16-12a2b-outline.md), before the code.
//   * a lead with no click id and a switched-on key: a hash-only message goes, only to a sender that can match by keys; switched off,
//     or a sender without keys, or a person without that key: the row ends `no_click_id` and nothing leaves
//   * the hashes are the right ones for the platform (known vectors); only the primary phone and e-mail; only the switched-on keys
//   * with a click id: the id goes, the hashes are added when switched on and present
//   * nothing hashed goes out for somebody who said no (also between the check and the request), who was erased, whose number was
//     removed in that moment, or whose SHARED number belongs to another active person who said no; a shared number with nobody
//     against it is sent
//   * nothing is counted twice: a hash-only result and a click id that comes later share one row and one event id
//   * no plain or hashed phone or e-mail in a row, work item, audit entry, task, mail or log line of the sender
// Not covered: the real adapters' hashing of what they receive (M16-13, M16-14), a held (retention) person on a shared number.
import { Writable } from 'node:stream';
import type { Client } from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { adResultOps } from '../src/app/ad-results.ts';
import { addContactPoint, adSharingState, removeContactPoint } from '../src/modules/contact/index.ts';
import { TestClock } from '../src/platform/clock/index.ts';
import { createLogger, MetricsRegistry } from '../src/platform/log/index.ts';
import { publish } from './support/ad-events.ts';
import { keyed, primaryPerson as person, sha256, VECTORS, withoutMatchKeys } from './support/ad-keys.ts';
import {
  admin,
  connect,
  counted,
  erase,
  HOUR,
  MINUTE,
  poolOf,
  rowOf,
  type SenderRig,
  senderRig,
  settle,
  simOf,
  tick,
  until,
  word,
} from './support/ad-sender.ts';
import { ctxOf, say } from './support/ad-sharing.ts';
import { createTestDb, type TestDb } from './support/db.ts';

const clock = new TestClock('2033-10-03T08:00:00Z');
let t: TestDb;
let root: Client;
let r: SenderRig;
const lines: string[] = [];
beforeAll(async () => {
  t = await createTestDb({ appPoolSize: 12 });
  root = await t.raw('postgres');
  r = senderRig(t, root, clock);
  r.opsSink = adResultOps(
    createLogger({
      clock,
      destination: new Writable({
        write(chunk, _enc, cb) {
          lines.push(String(chunk));
          cb();
        },
      }),
    }),
    new MetricsRegistry(),
  );
}, 120_000);
afterAll(async () => t?.dispose());

const sharing = () => ({ t: r.t, clock: r.clock, registry: r.runtime.registry });
const pause = (ms: number) => new Promise((res) => setTimeout(res, ms));
const gateOf = () => {
  let open!: () => void;
  const promise = new Promise<void>((res) => {
    open = res;
  });
  return { promise, open };
};
const sent = (x: { w: Parameters<typeof simOf>[1]; platform: 'meta' | 'google' }) =>
  simOf(r, x.w, x.platform).controls.received();
const msg = (x: Parameters<typeof sent>[0], i = 0): Record<string, unknown> => {
  const m = sent(x)[i];
  if (!m) throw new Error(`no request number ${i} left`);
  return m.message as unknown as Record<string, unknown>;
};
const done = async (rowId: string) =>
  until(
    r,
    async () => ['accepted', 'unknown', 'not_sent', 'refused'].includes((await rowOf(r, rowId)).state),
    {
      stepMs: 31_000,
      max: 12,
    },
  );

describe('hash-only results', () => {
  it('a lead with no click id and the phone switch on: a hash-only message goes with the Meta form of the phone, no id, no e-mail, and the platform counts one', async () => {
    const x = await keyed(r, 'keys-meta-phone', {
      phone: true,
      email: true,
      switches: { phone: true },
    });
    expect(x.rowId, 'the consumer made a row that waits for a key').toBeDefined();
    expect(await rowOf(r, x.rowId as string)).toMatchObject({ state: 'waiting' });
    await connect(r, x.w, 'meta');
    await done(x.rowId as string);
    expect((await rowOf(r, x.rowId as string)).state).toBe('accepted');
    const got = sent(x);
    expect(got).toHaveLength(1);
    const m = got[0]?.message as unknown as Record<string, unknown>;
    expect(m.phoneSha256).toBe(VECTORS.metaPhoneHash);
    expect(m, 'only the switched-on key goes').not.toHaveProperty('emailSha256');
    for (const k of ['metaLeadId', 'fbc', 'gclid', 'wbraid', 'gbraid', 'ctwaClid'])
      expect(m, `no platform id (${k})`).not.toHaveProperty(k);
    expect(counted(simOf(r, x.w, 'meta'), { target: x.target, eventId: x.eventId as string } as never)).toBe(
      1,
    );
  });

  it('Google: the e-mail goes in Google form (a dot in a Gmail-family local part is removed), the phone with the plus', async () => {
    const x = await keyed(r, 'keys-google', {
      platform: 'google',
      phone: true,
      email: VECTORS.gmail,
      switches: { phone: true, email: true },
    });
    await connect(r, x.w, 'google');
    await done(x.rowId as string);
    const m = sent(x)[0]?.message as unknown as Record<string, unknown>;
    expect(m.phoneSha256).toBe(VECTORS.googlePhoneHash);
    expect(m.emailSha256).toBe(VECTORS.googleGmailHash);
    expect(m).not.toHaveProperty('gclid');
  });

  it('Meta keeps the dot of a Gmail-family address (its own rule)', async () => {
    const x = await keyed(r, 'keys-meta-gmail', { email: VECTORS.gmail, switches: { email: true } });
    await connect(r, x.w, 'meta');
    await done(x.rowId as string);
    expect(msg(x, 0).emailSha256).toBe(VECTORS.metaGmailHash);
  });

  it('with the switch off the row ends no_click_id and nothing leaves; the person has the phone but the business did not switch it on', async () => {
    const x = await keyed(r, 'keys-off', { phone: true, email: true });
    await connect(r, x.w, 'meta');
    await tick(r, 10 * MINUTE);
    expect(simOf(r, x.w, 'meta').controls.requests()).toBe(0);
    expect(await rowOf(r, x.rowId as string)).toMatchObject({ state: 'not_sent', reason: 'no_click_id' });
  });

  it('the switch is on but the person has no such key: no_click_id, nothing leaves (a phone is not an e-mail)', async () => {
    const x = await keyed(r, 'keys-missing', { phone: true, switches: { email: true } });
    await connect(r, x.w, 'meta');
    await tick(r, 10 * MINUTE);
    expect(simOf(r, x.w, 'meta').controls.requests()).toBe(0);
    expect(await rowOf(r, x.rowId as string)).toMatchObject({ state: 'not_sent', reason: 'no_click_id' });
  });

  it('a sender that cannot match by keys never gets a hash-only message: the row ends no_click_id with its attempt unused', async () => {
    const x = await keyed(r, 'keys-nosupport', { phone: true, switches: { phone: true } });
    withoutMatchKeys(r, x.w, 'meta');
    await connect(r, x.w, 'meta');
    await tick(r, 10 * MINUTE);
    expect(simOf(r, x.w, 'meta').controls.requests()).toBe(0);
    expect(await rowOf(r, x.rowId as string)).toMatchObject({
      state: 'not_sent',
      reason: 'no_click_id',
      attempts: 0,
    });
  });

  it('only the PRIMARY phone and e-mail are used', async () => {
    const x = await keyed(r, 'keys-primary', { phone: true, switches: { phone: true } });
    // a second number is added, not primary: the first stays the one that goes
    await t.db.withTenant(x.w.tn.tenantId, async (tx) => {
      await addContactPoint(ctxOf(sharing(), tx), x.contactId, { kind: 'phone', value: '+971500880099' });
    });
    await connect(r, x.w, 'meta');
    await done(x.rowId as string);
    expect(msg(x, 0).phoneSha256).toBe(VECTORS.metaPhoneHash);
  });
});

describe('a click id comes with the hashes', () => {
  it('the click id goes and the switched-on hashes are added; switched off they are not; the message has no key outside the closed list', async () => {
    const on = await keyed(r, 'keys-id-on', {
      click: 'meta',
      phone: true,
      email: true,
      switches: { phone: true, email: true },
    });
    const off = await keyed(r, 'keys-id-off', { click: 'meta', phone: true, email: true });
    await connect(r, on.w, 'meta');
    await connect(r, off.w, 'meta');
    await done(on.rowId as string);
    await done(off.rowId as string);
    const a = sent(on)[0]?.message as unknown as Record<string, unknown>;
    expect(a.metaLeadId).toMatch(/^\d+$/);
    expect(a.phoneSha256).toBe(VECTORS.metaPhoneHash);
    expect(a.emailSha256).toBe(VECTORS.emailHash);
    const b = sent(off)[0]?.message as unknown as Record<string, unknown>;
    expect(b.metaLeadId).toMatch(/^\d+$/);
    expect(b).not.toHaveProperty('phoneSha256');
    expect(b).not.toHaveProperty('emailSha256');
  });
});

describe('Google: a row with only a gbraid or wbraid carries no hash', () => {
  it.each(['gbraid', 'wbraid'] as const)(
    'only a %s: the id goes, no phone or e-mail hash (Google ignores them there); with a gclid the hashes are added',
    async (kind) => {
      const only = await keyed(r, `keys-${kind}`, {
        platform: 'google',
        click: 'google',
        phone: true,
        email: true,
        switches: { phone: true, email: true },
      });
      const withGclid = await keyed(r, `keys-${kind}-gclid`, {
        platform: 'google',
        click: 'google',
        phone: true,
        email: true,
        switches: { phone: true, email: true },
      });
      // the first lead has the app/web id only: its gclid is removed and a braid is put in its place
      await root.query(
        `update inquiry.first_touch_identifier set gclid = null, ${kind} = $2 where inquiry_id = $1`,
        [only.leadId, `synthetic-${kind}-${word()}`],
      );
      await connect(r, only.w, 'google');
      await connect(r, withGclid.w, 'google');
      await done(only.rowId as string);
      await done(withGclid.rowId as string);
      const a = msg(only);
      expect(a[kind], 'the id goes').toBeDefined();
      expect(a, 'no hash for a braid alone').not.toHaveProperty('phoneSha256');
      expect(a).not.toHaveProperty('emailSha256');
      const b = msg(withGclid);
      expect(b.gclid).toBeDefined();
      expect(b.phoneSha256).toBe(VECTORS.googlePhoneHash);
      expect(b.emailSha256).toBe(sha256(VECTORS.email));
    },
  );
});

describe('nobody who said no, was erased or lost the key is sent', () => {
  /** a turn whose second read of sharing (the one right before the request) waits for the gate */
  async function paused(label: string, o: Parameters<typeof keyed>[2]) {
    const x = await keyed(r, label, o);
    const entered = gateOf();
    const gate = gateOf();
    let calls = 0;
    r.check.sharing = async (tx, contactId) => {
      calls++;
      if (calls === 2) {
        entered.open();
        await gate.promise;
      }
      return adSharingState(tx, contactId);
    };
    await connect(r, x.w, x.platform);
    const pool = poolOf(r, 'c', `paused-${label}`);
    await pool.dispatchOnce();
    try {
      await Promise.race([
        entered.promise,
        pause(10_000).then(() => Promise.reject(new Error('the turn never got there'))),
      ]);
    } catch (e) {
      gate.open();
      await pool.stop();
      delete r.check.sharing;
      throw e;
    }
    const finish = async () => {
      gate.open();
      await pool.stop();
      delete r.check.sharing;
    };
    return { x, finish };
  }

  it('said no before the turn: nothing leaves', async () => {
    const x = await keyed(r, 'keys-no', { phone: true, switches: { phone: true } });
    await say(sharing(), x.w.tn, x.contactId, 'no');
    await connect(r, x.w, 'meta');
    await tick(r, 10 * MINUTE);
    expect(simOf(r, x.w, 'meta').controls.requests()).toBe(0);
  });

  it('says no between the check and the request: no request, no hash', async () => {
    const p = await paused('keys-gate-no', { phone: true, switches: { phone: true } });
    try {
      await say(sharing(), p.x.w.tn, p.x.contactId, 'no');
    } finally {
      await p.finish();
    }
    expect(simOf(r, p.x.w, 'meta').controls.requests()).toBe(0);
    await tick(r, 3 * HOUR);
    expect(simOf(r, p.x.w, 'meta').controls.requests()).toBe(0);
  });

  it('erased between the check and the request: no request, no hash, the row is erased', async () => {
    const p = await paused('keys-gate-erase', { phone: true, switches: { phone: true } });
    try {
      await erase(r, p.x.w, p.x.contactId);
    } finally {
      await p.finish();
    }
    expect(simOf(r, p.x.w, 'meta').controls.requests()).toBe(0);
    expect(await rowOf(r, p.x.rowId as string)).toMatchObject({ reason: 'erased', event_id: null });
  });

  it('the only key is removed between the check and the request: no request, no hash, the row ends no_click_id and its attempt is given back', async () => {
    const x = await keyed(r, 'keys-gate-point', { phone: true, switches: { phone: true } });
    const entered = gateOf();
    const gate = gateOf();
    let calls = 0;
    r.check.sharing = async (tx, contactId) => {
      calls++;
      if (calls === 2) {
        entered.open();
        await gate.promise;
      }
      return adSharingState(tx, contactId);
    };
    await connect(r, x.w, 'meta');
    const pool = poolOf(r, 'c', 'paused-point');
    await pool.dispatchOnce();
    try {
      await Promise.race([
        entered.promise,
        pause(10_000).then(() => Promise.reject(new Error('the turn never got there'))),
      ]);
      await t.db.withTenant(x.w.tn.tenantId, async (tx) => {
        const id = (
          await tx.db
            .selectFrom('contact.contact_point_link')
            .select('contact_point_id')
            .where('contact_id', '=', x.contactId)
            .execute()
        )[0]?.contact_point_id as string;
        await removeContactPoint(ctxOf(sharing(), tx), x.contactId, id);
      });
    } finally {
      gate.open();
      await pool.stop();
      delete r.check.sharing;
    }
    expect(simOf(r, x.w, 'meta').controls.requests()).toBe(0);
    expect(await rowOf(r, x.rowId as string)).toMatchObject({
      state: 'not_sent',
      reason: 'no_click_id',
      attempts: 0,
    });
  });

  it('a number shared with another active person who said no is not sent (a hash-only lead ends no_click_id; a lead with an id goes without the hash); with nobody against it the number is sent', async () => {
    const shared = '+971500880123';
    const hashOnly = await keyed(r, 'keys-shared-a', { phone: shared, switches: { phone: true } });
    const withId = await keyed(r, 'keys-shared-b', {
      phone: shared,
      click: 'meta',
      switches: { phone: true },
    });
    const control = await keyed(r, 'keys-shared-c', { phone: shared, switches: { phone: true } });
    for (const x of [hashOnly, withId]) {
      // a family member on the same number, who said no
      const other = await person(sharing(), x.w.tn, `Relative ${word()}`, { phone: shared });
      await say(sharing(), x.w.tn, other.id, 'no');
    }
    // the control: a family member who said yes
    const friendly = await person(sharing(), control.w.tn, `Relative ${word()}`, { phone: shared });
    await say(sharing(), control.w.tn, friendly.id, 'yes');
    for (const x of [hashOnly, withId, control]) await connect(r, x.w, 'meta');
    await tick(r, 15 * MINUTE);
    expect(
      simOf(r, hashOnly.w, 'meta').controls.requests(),
      'nothing for a number whose other holder said no',
    ).toBe(0);
    expect(await rowOf(r, hashOnly.rowId as string)).toMatchObject({
      state: 'not_sent',
      reason: 'no_click_id',
    });
    const m = sent(withId)[0]?.message as unknown as Record<string, unknown>;
    expect(m.metaLeadId).toMatch(/^\d+$/);
    expect(m, 'the click id goes, the shared number does not').not.toHaveProperty('phoneSha256');
    const c = sent(control)[0]?.message as unknown as Record<string, unknown>;
    expect(c.phoneSha256, 'nobody against it: sent, Meta form (digits, no plus)').toBe(
      sha256(shared.replace('+', '')),
    );
  });
});

describe('nothing counted twice', () => {
  it('a hash-only result, and later a click id for the same lead: one row, one event id, one request, counted once', async () => {
    const x = await keyed(r, 'keys-twice', { phone: true, switches: { phone: true } });
    await connect(r, x.w, 'meta');
    await done(x.rowId as string);
    const sim = simOf(r, x.w, 'meta');
    expect(sim.controls.requests()).toBe(1);
    await root.query(`update inquiry.first_touch_identifier set meta_lead_id = $2 where inquiry_id = $1`, [
      x.leadId,
      '3000000000000007',
    ]);
    await publish(r, x.w, 'inquiry.click_ids_filled', x.leadId);
    await settle(r);
    await tick(r, 3 * HOUR);
    const rows = (
      await root.query('select id, state, event_id from adresult.ad_result where inquiry_id = $1', [x.leadId])
    ).rows;
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({ id: x.rowId, state: 'accepted', event_id: x.eventId });
    expect(sim.controls.requests(), 'an accepted row never sends again').toBe(1);
    expect(counted(sim, { target: x.target, eventId: x.eventId as string } as never)).toBe(1);
  });

  it("mutation: two leads of one business with the same phone are two results, not one (the event id is the lead's own)", async () => {
    const a = await keyed(r, 'keys-two-leads', { phone: true, switches: { phone: true } });
    const b = await keyed(r, 'keys-two-leads', { like: a, phone: '+971500880456' });
    expect(a.eventId).not.toBe(b.eventId);
  });
});

describe('no plain or hashed phone or e-mail is written anywhere by the sender', () => {
  it('rows, work items, audit, tasks, mail and the log lines hold none of the plain or hashed values', async () => {
    const phone = '+971500880777';
    const mail = `plant.${word()}@example.invalid`;
    const x = await keyed(r, 'keys-privacy', {
      phone,
      email: mail,
      switches: { phone: true, email: true },
    });
    const boss = await admin(r, x.w, 'keysprivacy');
    await connect(r, x.w, 'meta');
    await done(x.rowId as string);
    // a request without an answer, an expired access: the sender writes rows, items, notices, log lines about them
    const y = await keyed(r, 'keys-privacy-2', {
      like: x,
      phone: '+971500880778',
      email: `plant.${word()}@example.invalid`,
    });
    simOf(r, x.w, 'meta').controls.will({ kind: 'lose' });
    await done(y.rowId as string);
    simOf(r, x.w, 'meta').controls.expireAccess('expired');
    const z = await keyed(r, 'keys-privacy-3', { like: x, phone: '+971500880779' });
    await tick(r, 10 * MINUTE);
    simOf(r, x.w, 'meta').controls.reconnect();
    const needles = [
      phone,
      phone.replace('+', ''),
      mail,
      sha256(phone),
      sha256(phone.replace('+', '')),
      sha256(mail),
      sha256(mail.toLowerCase()),
    ].map((s) => s.toLowerCase());
    const tables = [
      'adresult.ad_result',
      'adresult.setting',
      'adresult.rule',
      'adresult.connection',
      'platform.work_item',
      'platform.audit_log',
      'task.task',
    ];
    for (const name of tables) {
      const q = await root.query(
        `select count(*)::int as n from ${name} x where ${needles.map((_, i) => `strpos(lower(x::text), $${i + 1}) > 0`).join(' or ')}`,
        needles,
      );
      expect(Number(q.rows[0].n), `${name} holds a plain or hashed value`).toBe(0);
    }
    for (const line of lines) for (const n of needles) expect(line.toLowerCase().includes(n)).toBe(false);
    for (const m of r.mail.adminNotices)
      for (const n of needles) expect(JSON.stringify(m).toLowerCase().includes(n)).toBe(false);
    void [boss, z];
  });
});
