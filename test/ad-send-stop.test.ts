// M16-12a part 2b: the emergency stop of one platform (tools/ops/ad-results-stop.ts) and its marker in `slow_until`. Real PostgreSQL 18,
// the real tool as a process, the real worker pool with the simulated platform.
//   * a dry run changes nothing and says what it would do; `--yes` stops every business (also one in maintenance), writes one audit
//     row per business with codes only, and no turn sends while it holds
//   * the marker is far in the future (+100 years platform-wide, +200 years for one business); no answer of the platform can shorten
//     it (a request already in the air that comes back busy keeps the stop)
//   * `--resume` of the platform clears only the platform-wide marker: a business stopped on its own stays stopped; rows go again
//   * another platform, another business (with --tenant) are untouched
//   * every writer of `slow_until` keeps the later time
// The tool's own arguments are those of the outline; a flag named differently turns these red for that reason.
// Not covered: the runbook text, the permission of whoever runs the tool (an operations host with the database settings).
import { spawnSync } from 'node:child_process';
import type { Client } from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { TestClock } from '../src/platform/clock/index.ts';
import {
  connect,
  DAY,
  HOUR,
  holdingSender,
  MINUTE,
  maintenance,
  poolOf,
  ready,
  rowOf,
  type SenderRig,
  senderRig,
  settle,
  simOf,
  tick,
} from './support/ad-sender.ts';
import { createTestDb, type TestDb } from './support/db.ts';
import { DB_PASSWORD } from './support/env.ts';

const clock = new TestClock('2033-12-05T08:00:00Z');
let t: TestDb;
let root: Client;
let r: SenderRig;
beforeAll(async () => {
  t = await createTestDb({ appPoolSize: 12 });
  root = await t.raw('postgres');
  r = senderRig(t, root, clock);
}, 120_000);
afterAll(async () => t?.dispose());

const YEAR = 365 * DAY;
const OPERATOR = 'oncall-one';
/** runs the tool; `--operator` is required, so it is added unless the test gives its own (or says `bare`) */
function tool(args: string[], o: { bare?: boolean } = {}) {
  const withOperator = o.bare || args.includes('--operator') ? args : [...args, '--operator', OPERATOR];
  const res = spawnSync(process.execPath, ['tools/ops/ad-results-stop.ts', ...withOperator], {
    cwd: process.cwd(),
    encoding: 'utf8',
    timeout: 90_000,
    env: {
      PATH: process.env.PATH ?? '',
      NODE_ENV: 'test',
      CRM_DB_HOST: t.config.host,
      CRM_DB_PORT: String(t.config.port),
      CRM_DB_NAME: t.name,
      CRM_DB_PASSWORD: DB_PASSWORD,
    },
  });
  return { code: res.status, out: `${res.stdout}\n${res.stderr}` };
}
const slowOf = async (tenantId: string, platform: 'meta' | 'google' = 'meta'): Promise<Date | null> =>
  (
    (
      await root.query('select slow_until from adresult.setting where tenant_id = $1 and platform = $2', [
        tenantId,
        platform,
      ])
    ).rows[0] as { slow_until: Date | null } | undefined
  )?.slow_until ?? null;
const stoppedFor = (d: Date | null, years: number) =>
  d !== null && d.getTime() - clock.now().getTime() > years * YEAR;
const auditOf = async (tenantId: string, action: string) =>
  (
    await root.query('select data from platform.audit_log where tenant_id = $1 and action = $2', [
      tenantId,
      action,
    ])
  ).rows as { data: Record<string, unknown> }[];

describe('the stop tool', () => {
  it('a dry run lists the businesses and changes nothing: no marker, no audit row, rows still go', async () => {
    const x = await ready(r, 'stop-dry');
    const res = tool(['--platform', 'meta', '--reason', 'incident']);
    expect(res.code, res.out).toBe(0);
    expect(res.out).toContain(x.w.tn.tenantId);
    expect(stoppedFor(await slowOf(x.w.tn.tenantId), 1)).toBe(false);
    expect(await auditOf(x.w.tn.tenantId, 'ad_result.ops_stopped')).toHaveLength(0);
    await connect(r, x.w, 'meta');
    await settle(r);
    expect((await rowOf(r, x.rowId)).state).toBe('accepted');
  });

  it('--yes stops every business of the platform, also one in maintenance; one audit row each with the reason code only; no turn sends', async () => {
    const a = await ready(r, 'stop-yes-a');
    const b = await ready(r, 'stop-yes-b');
    await connect(r, b.w, 'meta');
    await maintenance(r, b.w, true);
    const res = tool(['--platform', 'meta', '--reason', 'incident', '--yes']);
    expect(res.code, res.out).toBe(0);
    for (const x of [a, b]) {
      expect(stoppedFor(await slowOf(x.w.tn.tenantId), 50), 'about a hundred years').toBe(true);
      const audits = await auditOf(x.w.tn.tenantId, 'ad_result.ops_stopped');
      expect(audits).toHaveLength(1);
      expect(JSON.stringify(audits[0]?.data)).toMatch(/incident/);
      expect(JSON.stringify(audits[0]?.data), 'codes only').not.toMatch(/Lead[a-z]+/);
    }
    await connect(r, a.w, 'meta');
    await maintenance(r, b.w, false);
    await t.db.withTenant(b.w.tn.tenantId, async () => undefined);
    await tick(r, 3 * HOUR);
    for (const x of [a, b]) {
      expect(simOf(r, x.w, 'meta').controls.requests(), 'no turn sends while the stop holds').toBe(0);
      expect(await rowOf(r, x.rowId)).toMatchObject({
        state: 'waiting',
        attempts: 0,
        first_attempt_at: null,
      });
    }
  });

  it('another platform and (with --tenant) another business are untouched; a business stopped on its own gets the longer marker', async () => {
    const a = await ready(r, 'stop-one-a');
    const b = await ready(r, 'stop-one-b');
    const res = tool(['--platform', 'meta', '--tenant', a.w.tn.tenantId, '--reason', 'abuse', '--yes']);
    expect(res.code, res.out).toBe(0);
    expect(stoppedFor(await slowOf(a.w.tn.tenantId), 150), 'about two hundred years for one business').toBe(
      true,
    );
    expect(stoppedFor(await slowOf(b.w.tn.tenantId), 1), 'the other business').toBe(false);
    expect(
      stoppedFor(await slowOf(a.w.tn.tenantId, 'google'), 1),
      'the other platform of the same business',
    ).toBe(false);
    await connect(r, a.w, 'meta');
    await connect(r, b.w, 'meta');
    await tick(r, HOUR);
    expect((await rowOf(r, b.rowId)).state, 'the other business sends').toBe('accepted');
    expect((await rowOf(r, a.rowId)).state, 'the stopped business does not').toBe('waiting');
  });

  it('a request already in the air finishes and is recorded; a busy answer to it does not shorten the stop', async () => {
    const x = await ready(r, 'stop-air');
    const h = holdingSender(r, x.w, 'meta');
    const held = h.hold();
    await connect(r, x.w, 'meta');
    const pool = poolOf(r, 'c', 'stop-air');
    await pool.dispatchOnce();
    await Promise.race([
      held.entered,
      new Promise((_, no) => setTimeout(() => no(new Error('never left')), 10_000)),
    ]);
    const res = tool(['--platform', 'meta', '--reason', 'platform_request', '--yes']);
    expect(res.code, res.out).toBe(0);
    held.answer({ kind: 'busy', retryAt: null, taken: 'no' });
    await pool.stop();
    expect(
      stoppedFor(await slowOf(x.w.tn.tenantId), 50),
      'the answer of the platform cannot shorten an operations stop',
    ).toBe(true);
    await tick(r, 3 * HOUR);
    expect(simOf(r, x.w, 'meta').controls.requests()).toBe(0);
    expect(await rowOf(r, x.rowId)).toMatchObject({ state: 'waiting' });
  });

  it('--resume clears the platform-wide marker only: rows go again, a business stopped on its own stays stopped', async () => {
    const a = await ready(r, 'resume-a');
    const b = await ready(r, 'resume-b');
    expect(tool(['--platform', 'meta', '--reason', 'incident', '--yes']).code).toBe(0);
    expect(tool(['--platform', 'meta', '--tenant', b.w.tn.tenantId, '--reason', 'abuse', '--yes']).code).toBe(
      0,
    );
    await connect(r, a.w, 'meta');
    await connect(r, b.w, 'meta');
    await tick(r, HOUR);
    expect(simOf(r, a.w, 'meta').controls.requests()).toBe(0);
    const res = tool(['--platform', 'meta', '--reason', 'incident', '--resume']);
    expect(res.code, res.out).toBe(0);
    expect(stoppedFor(await slowOf(a.w.tn.tenantId), 1), 'the platform-wide marker is gone').toBe(false);
    expect(stoppedFor(await slowOf(b.w.tn.tenantId), 150), 'the business stop is still there').toBe(true);
    expect(await auditOf(a.w.tn.tenantId, 'ad_result.ops_resumed')).toHaveLength(1);
    await tick(r, HOUR);
    expect((await rowOf(r, a.rowId)).state, 'the senders were woken: rows go again').toBe('accepted');
    expect((await rowOf(r, b.rowId)).state).toBe('waiting');
    expect(
      await auditOf(b.w.tn.tenantId, 'ad_result.ops_resumed'),
      'nothing resumed for the one stopped on its own',
    ).toHaveLength(0);
  });

  it('a reason outside the closed list is refused and nothing changes', async () => {
    const x = await ready(r, 'stop-bad-reason');
    const res = tool(['--platform', 'meta', '--reason', 'because I said so', '--yes']);
    expect(res.code).not.toBe(0);
    expect(stoppedFor(await slowOf(x.w.tn.tenantId), 1)).toBe(false);
  });
});

describe('every writer of slow_until keeps the later time', () => {
  it('a busy answer (429) with a short retry cannot shorten a stop that is already set', async () => {
    const x = await ready(r, 'stop-greater');
    await root.query(`update adresult.setting set slow_until = $3 where tenant_id = $1 and platform = $2`, [
      x.w.tn.tenantId,
      'meta',
      new Date(clock.now().getTime() + 5 * HOUR),
    ]);
    // sender is not due before slow_until; make the row go through a request already in the air instead
    const h = holdingSender(r, x.w, 'meta');
    await root.query(
      `update adresult.setting set slow_until = null where tenant_id = $1 and platform = 'meta'`,
      [x.w.tn.tenantId],
    );
    const held = h.hold();
    await connect(r, x.w, 'meta');
    const pool = poolOf(r, 'c', 'stop-greater');
    await pool.dispatchOnce();
    await Promise.race([
      held.entered,
      new Promise((_, no) => setTimeout(() => no(new Error('never left')), 10_000)),
    ]);
    const later = new Date(clock.now().getTime() + 5 * HOUR);
    await root.query(`update adresult.setting set slow_until = $3 where tenant_id = $1 and platform = $2`, [
      x.w.tn.tenantId,
      'meta',
      later,
    ]);
    held.answer({ kind: 'busy', retryAt: new Date(clock.now().getTime() + MINUTE), taken: 'no' });
    await pool.stop();
    expect((await slowOf(x.w.tn.tenantId))?.getTime(), 'the later of the two').toBeGreaterThanOrEqual(
      later.getTime(),
    );
  });
});

describe('the operator of a stop', () => {
  it('--operator is required: without it the tool refuses, nothing changes, no audit row', async () => {
    const x = await ready(r, 'stop-op-missing');
    const res = tool(['--platform', 'meta', '--reason', 'incident', '--yes'], { bare: true });
    expect(res.code, res.out).toBe(2);
    expect(res.out).toMatch(/operator/);
    expect(stoppedFor(await slowOf(x.w.tn.tenantId), 1)).toBe(false);
    expect(await auditOf(x.w.tn.tenantId, 'ad_result.ops_stopped')).toHaveLength(0);
  });

  it.each(['someone@example.invalid', '@name', '', ' '])(
    'an operator that is an address or empty (%j) is refused: nothing changes, nothing is written',
    async (op) => {
      const x = await ready(r, 'stop-op-bad');
      const res = tool(['--platform', 'meta', '--reason', 'incident', '--yes', '--operator', op]);
      expect(res.code, res.out).toBe(2);
      expect(stoppedFor(await slowOf(x.w.tn.tenantId), 1)).toBe(false);
      expect(await auditOf(x.w.tn.tenantId, 'ad_result.ops_stopped')).toHaveLength(0);
      expect(res.out, 'the refused value is not echoed').not.toContain('someone@example.invalid');
    },
  );

  it('the operator code stands in the audit row of the stop and of the resume, with the reason code and nothing personal', async () => {
    const x = await ready(r, 'stop-op-audit');
    const stopped = tool(['--platform', 'meta', '--reason', 'abuse', '--yes', '--tenant', x.w.tn.tenantId]);
    expect(stopped.code, stopped.out).toBe(0);
    const rows = await auditOf(x.w.tn.tenantId, 'ad_result.ops_stopped');
    expect(rows).toHaveLength(1);
    expect(JSON.stringify(rows[0]?.data)).toContain(OPERATOR);
    expect(JSON.stringify(rows[0]?.data)).toContain('abuse');
    const resumed = tool([
      '--platform',
      'meta',
      '--reason',
      'abuse',
      '--resume',
      '--tenant',
      x.w.tn.tenantId,
    ]);
    expect(resumed.code, resumed.out).toBe(0);
    const back = await auditOf(x.w.tn.tenantId, 'ad_result.ops_resumed');
    expect(back).toHaveLength(1);
    expect(JSON.stringify(back[0]?.data)).toContain(OPERATOR);
    for (const row of [...rows, ...back])
      expect(JSON.stringify(row.data), 'codes only').not.toMatch(/@|Lead[a-z]+/);
  });
});
