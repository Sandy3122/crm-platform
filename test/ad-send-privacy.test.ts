// M16-12a part 2a: what leaves, and what is written about it. Real worker, real PostgreSQL 18, a simulated platform that keeps every
// whole message it receives. Planted values (a name, a phone, an e-mail, a note, a click id, a token, an account number) are looked
// for where they must not be.
//   * the message is the closed one: exactly its keys (event id, target, time, ONE platform id, value and currency only when the rule has
//     them, consent only when the person said yes); never a name, a phone, an e-mail, a note, a stage name or one of our own ids
//   * the token is in the secret store and nowhere in the database; the account number is only in the connection row
//   * no work item, audit entry, Task, result row, notice mail or log line of the sender holds the name, phone, e-mail, note, click id,
//     token or account number: operations records and the product's own log line carry codes and ids only
// Not covered: the real adapters' own logs (M16-13a, M16-14a), the hashed phone and e-mail keys (part 2b).
import { Writable } from 'node:stream';
import type { Client } from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { adResultOps } from '../src/app/ad-results.ts';
import { addContactPoint } from '../src/modules/contact/index.ts';
import { TestClock } from '../src/platform/clock/index.ts';
import { createLogger, MetricsRegistry } from '../src/platform/log/index.ts';
import {
  admin,
  connect,
  counted,
  HOUR,
  MINUTE,
  ready,
  rowOf,
  type SenderRig,
  senderRig,
  settle,
  simOf,
  tick,
  until,
  word,
} from './support/ad-sender.ts';
import { ctxOf, email, phone, say } from './support/ad-sharing.ts';
import { createTestDb, type TestDb } from './support/db.ts';

const clock = new TestClock('2033-02-01T08:00:00Z');
let t: TestDb;
let root: Client;
let r: SenderRig;
const lines: string[] = [];
beforeAll(async () => {
  t = await createTestDb({ appPoolSize: 12 });
  root = await t.raw('postgres');
  r = senderRig(t, root, clock);
  const sink = new Writable({
    write(chunk, _enc, cb) {
      lines.push(String(chunk));
      cb();
    },
  });
  r.opsSink = adResultOps(createLogger({ clock, destination: sink }), new MetricsRegistry());
}, 120_000);
afterAll(async () => t?.dispose());

/** the tables the sender writes to or that it might leak into */
const SENDER_TABLES = [
  'adresult.ad_result',
  'adresult.setting',
  'adresult.rule',
  'adresult.connection',
  'platform.work_item',
  'platform.audit_log',
  'task.task',
];
async function hitsIn(needles: string[], tables: string[]): Promise<Record<string, number>> {
  const hits: Record<string, number> = {};
  for (const name of tables) {
    const q = await root.query(
      `select count(*)::int as n from ${name} x where ${needles.map((_, i) => `strpos(lower(x::text), $${i + 1}) > 0`).join(' or ')}`,
      needles.map((n) => n.toLowerCase()),
    );
    if (Number(q.rows[0].n) > 0) hits[name] = Number(q.rows[0].n);
  }
  return hits;
}

describe('the message and what is written about it', () => {
  it('the message has exactly its keys; the planted name, phone, e-mail, note, token and account number are in no row the sender writes, no mail and no log line; the click id is only where the lead keeps it', async () => {
    const x = await ready(r, 'privacy', { value: 250 });
    const boss = await admin(r, x.w, 'privacy');
    const sim = simOf(r, x.w, 'meta');
    // the person: a name, a phone, an e-mail and a note, and a "yes" to sharing
    const name = (await root.query('select name from contact.contact where id = $1', [x.contactId])).rows[0]
      .name as string;
    const tel = phone();
    const mail = email('plant');
    const note = `Note${word()}${word()}`;
    await t.db.withTenant(x.w.tn.tenantId, async (tx) => {
      await addContactPoint(ctxOf({ t, clock, registry: r.runtime.registry }, tx), x.contactId, {
        kind: 'phone',
        value: tel,
      });
      await addContactPoint(ctxOf({ t, clock, registry: r.runtime.registry }, tx), x.contactId, {
        kind: 'email',
        value: mail,
      });
    });
    await root.query(`update contact.contact set custom_values = $2::jsonb where id = $1`, [
      x.contactId,
      JSON.stringify({ planted_note: note }),
    ]);
    await say({ t, clock, registry: r.runtime.registry }, x.w.tn, x.contactId, 'yes');
    // a request without an answer, then one that is accepted; then access ends (a notice), then a missing sender (operations)
    sim.controls.will({ kind: 'lose' });
    const conn = await connect(r, x.w, 'meta');
    await until(r, async () => (await rowOf(r, x.rowId)).state === 'accepted', { stepMs: 20_000, max: 20 });
    expect(counted(sim, x)).toBe(1);
    const got = sim.controls.received();
    expect(got.length).toBeGreaterThanOrEqual(2);
    for (const m of got) {
      expect(Object.keys(m.message).sort(), 'the closed message').toEqual(
        ['consent', 'currency', 'eventId', 'eventTime', 'metaLeadId', 'target', 'value'].sort(),
      );
      expect(m.message).toMatchObject({
        consent: 'granted',
        currency: 'AED',
        value: 250,
        metaLeadId: x.clickId,
        target: x.target,
      });
      const text = JSON.stringify(m.message);
      for (const secret of [
        name,
        tel.replace('+', ''),
        mail,
        note,
        x.leadId,
        x.contactId,
        x.ruleId,
        x.w.tn.tenantId,
      ])
        expect(
          text.toLowerCase().includes(secret.toLowerCase()),
          `the message holds ${secret.slice(0, 6)}...`,
        ).toBe(false);
    }

    // access ends for another lead of the business: the notice; and a business with no sender: the operations record
    const y = await ready(r, 'privacy-2', { like: x });
    sim.controls.expireAccess('expired');
    await settle(r);
    await tick(r, 5 * MINUTE);
    r.senders = false;
    await tick(r, 3 * HOUR);
    r.senders = true;
    void conn;
    void y;

    const personal = [name, tel.replace('+', ''), mail, note];
    expect(await hitsIn(personal, SENDER_TABLES), 'no personal value in what the sender writes').toEqual({});
    expect(await hitsIn([x.clickId], SENDER_TABLES), 'the click id stays with the lead').toEqual({});
    expect(
      await hitsIn([conn.token], [...SENDER_TABLES, 'contact.contact', 'inquiry.first_touch_identifier']),
      'the token is only in the store',
    ).toEqual({});
    expect(
      await hitsIn(
        [conn.accountId],
        SENDER_TABLES.filter((n) => n !== 'adresult.connection'),
      ),
      'the account number is only in its connection row',
    ).toEqual({});
    expect([...r.secrets.given.values()]).toContain(conn.token);

    // what operations and the notices carry: codes and links
    const everything = JSON.stringify({ ops: r.ops, mails: r.mail.adminNotices }) + lines.join('\n');
    for (const secret of [...personal, x.clickId, conn.token, conn.accountId, x.eventId])
      expect(
        everything.toLowerCase().includes(secret.toLowerCase()),
        `a record holds ${secret.slice(0, 6)}...`,
      ).toBe(false);
    expect(r.ops.length, 'operations were told').toBeGreaterThan(0);
    expect(lines.length, "the product's log line was written").toBeGreaterThan(0);
    for (const line of lines) {
      const o = JSON.parse(line) as Record<string, unknown>;
      expect(o.event).toBe('ad_results.ops');
      expect(Object.keys(o).sort()).toEqual(
        ['correlation_id', 'event', 'level', 'ref_id', 'ref_type', 'reason_code', 'tenant_id', 'time'].sort(),
      );
    }
    const mails = r.mail.adminNotices.filter((m) => m.to === boss);
    expect(mails.length).toBeGreaterThanOrEqual(1);
    for (const m of mails) expect(Object.keys(m.facts)).toEqual(['link']);
  });

  it('a result without a value and without a "yes" has a smaller message: no value, no currency, no consent', async () => {
    const x = await ready(r, 'privacy-small');
    const sim = simOf(r, x.w, 'meta');
    await connect(r, x.w, 'meta');
    await settle(r);
    const m = sim.controls.received()[0]?.message;
    expect(Object.keys(m ?? {}).sort()).toEqual(['eventId', 'eventTime', 'metaLeadId', 'target']);
  });
});
