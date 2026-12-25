// M16-12a: no personal data or token in the METRICS of the sender (the counters and their labels), next to the log, audit and row
// checks of ad-send-privacy.test.ts. Real worker, real PostgreSQL 18. The work-queue counters and the sender's own fault counter are
// attached the way the worker attaches them, a business with planted values (a name, a phone, an e-mail, a note, a click id, a token,
// an account number) goes through a send, a lost answer, a refusal, an expired access, a block, an error of the sender and a missing
// sender, and then EVERY series of every metric is read: its name, its label names and each label value.
// Not covered: a metrics exporter to a vendor (a later decision; `snapshot()` is its seam), the real adapters' own counters.
import { Writable } from 'node:stream';
import type { Client } from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { adResultOps } from '../src/app/ad-results.ts';
import { TestClock } from '../src/platform/clock/index.ts';
import { CODE_VALUE, METRIC_LABELS } from '../src/platform/log/fields.ts';
import { createLogger, MetricsRegistry } from '../src/platform/log/index.ts';
import { workMetrics } from '../src/platform/work/telemetry.ts';
import {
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
  throwingAfterArrival,
  tick,
  until,
  word,
} from './support/ad-sender.ts';
import { createTestDb, type TestDb } from './support/db.ts';

const clock = new TestClock('2033-09-01T08:00:00Z');
let t: TestDb;
let root: Client;
let r: SenderRig;
const metrics = new MetricsRegistry();
const lines: string[] = [];
beforeAll(async () => {
  t = await createTestDb({ appPoolSize: 12 });
  root = await t.raw('postgres');
  r = senderRig(t, root, clock);
  const wm = workMetrics(metrics, r.reg, clock);
  r.poolOptions = { onOutcome: wm.onOutcome, onMerged: wm.onMerged, onLeftToLease: wm.onLeftToLease };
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
    metrics,
  );
}, 120_000);
afterAll(async () => t?.dispose());

describe('the counters of the sender', () => {
  it('every series of every metric has allowed label names and code-shaped values, and no planted name, phone, e-mail, note, click id, token, account number or id of ours is in any of them', async () => {
    const x = await ready(r, 'metrics', { value: 99 });
    const name = (await root.query('select name from contact.contact where id = $1', [x.contactId])).rows[0]
      .name as string;
    const tel = `+9715${String(Math.floor(Math.random() * 1e8)).padStart(8, '0')}`;
    const note = `Note${word()}${word()}`;
    await root.query(`update contact.contact set custom_values = $2::jsonb where id = $1`, [
      x.contactId,
      JSON.stringify({ planted_note: note, planted_phone: tel }),
    ]);
    const sim = simOf(r, x.w, 'meta');
    // a lost answer, then accepted
    sim.controls.will({ kind: 'lose' });
    const conn = await connect(r, x.w, 'meta');
    await until(r, async () => (await rowOf(r, x.rowId)).state === 'accepted', { stepMs: 20_000, max: 20 });
    expect(counted(sim, x)).toBe(1);
    // a refusal with a provider code, an expired access, a block, an error of the sender after the platform took the event
    const a = await ready(r, 'metrics-a', { like: x });
    sim.controls.will({ kind: 'refuse', code: 'bad_value' });
    await settle(r);
    await tick(r, 10 * MINUTE);
    const b = await ready(r, 'metrics-b', { like: x });
    sim.controls.expireAccess('expired');
    await tick(r, 10 * MINUTE);
    sim.controls.reconnect();
    await connect(r, x.w, 'meta');
    const c = await ready(r, 'metrics-c', { like: x });
    throwingAfterArrival(r, x.w, 'meta');
    await tick(r, 3 * HOUR);
    sim.controls.block(true);
    const d = await ready(r, 'metrics-d', { like: x });
    await tick(r, 3 * HOUR);
    // a business with no sender: the operations record
    r.senders = false;
    try {
      const e = await ready(r, 'metrics-nosender');
      await connect(r, e.w, 'meta');
      await tick(r, 10 * MINUTE);
    } finally {
      r.senders = true;
    }
    void [a, b, c, d];

    const snapshot = metrics.snapshot();
    const names = snapshot.map((m) => m.name);
    expect(names, 'the work-queue outcome counter was written').toContain('work_outcome_total');
    expect(names, 'the sender fault counter was written').toContain('ad_result_sender_faults_total');
    const series = snapshot.flatMap((m) => m.series.map((s) => ({ metric: m.name, labels: s.labels })));
    expect(series.length).toBeGreaterThan(3);
    expect(
      snapshot
        .find((m) => m.name === 'work_outcome_total')
        ?.series.some((s) => s.labels.includes('kind=ad_results.send')),
    ).toBe(true);

    const everything = JSON.stringify(snapshot).toLowerCase();
    const planted = [
      name,
      tel,
      tel.replace('+', ''),
      note,
      x.clickId,
      x.eventId,
      x.leadId,
      x.contactId,
      x.ruleId,
      x.rowId,
      x.target,
      x.w.tn.tenantId,
      conn.token,
      conn.accountId,
      'bad_value', // the provider's own refusal code is a row value, never a label
    ];
    for (const secret of planted)
      expect(everything.includes(secret.toLowerCase()), `a metric holds ${secret.slice(0, 8)}...`).toBe(
        false,
      );

    for (const s of series) {
      for (const pair of s.labels.split(',').filter((p) => p !== '')) {
        const [label, value] = pair.split('=') as [string, string];
        expect(METRIC_LABELS as readonly string[], `${s.metric}: label ${label}`).toContain(label);
        expect(value, `${s.metric}: ${label} is a code, never a value that was refused as one`).not.toBe(
          'invalid',
        );
        expect(CODE_VALUE.test(value), `${s.metric}: ${label}=${value}`).toBe(true);
        expect(value, `${s.metric}: ${label} holds no id`).not.toMatch(/[0-9a-f]{8}-[0-9a-f]{4}-/);
      }
    }
    // the operations record is counted by its code only, for each fault the test made
    const faults =
      snapshot.find((m) => m.name === 'ad_result_sender_faults_total')?.series.map((s) => s.labels) ?? [];
    expect(faults.length).toBeGreaterThan(0);
    for (const f of faults)
      expect(f).toMatch(
        /^kind=(no_sender|no_connection|invalid_message|not_supported|unusable|no_check|our_error|sender_died)$/,
      );
    // and the log line next to it carries codes only
    for (const line of lines) {
      const text = line.toLowerCase();
      for (const secret of planted.slice(0, 8)) expect(text.includes(secret.toLowerCase())).toBe(false);
    }
  });

  it('mutation: a label that is not on the list cannot be made, and a personal value as a label value is replaced, not kept', () => {
    const m = new MetricsRegistry();
    expect(() => m.counter('x_total', ['phone' as never])).toThrow(/not allowed/);
    expect(() => m.counter('y_total', ['contact_name' as never])).toThrow(/not allowed/);
    const c = m.counter('z_total', ['kind']);
    c.inc({ kind: '+971500000000' });
    c.inc({ kind: 'Some Person Name' });
    const labels = m.snapshot()[0]?.series.map((s) => s.labels);
    expect(labels).toEqual(['kind=invalid']);
    void MINUTE;
  });
});
