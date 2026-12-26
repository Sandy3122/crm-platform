// M16-12a part 2b: what changes between the check (T1) and the request (T2) of a turn. The turn is held right before its last look; the
// test changes the world; the turn goes on. In every case nothing may leave that the new state forbids.
//   * phone or e-mail hashing switched OFF in that moment: no hash leaves, neither in a hash-only row (the row ends, no request) nor
//     as an extra next to a click id (the id goes, the hash does not). The key that stays on still goes.
//   * an operations stop in that moment, by the config value (a platform added to the process's list) and by the tool (a marker the
//     tool writes): no request leaves, no attempt is used; the row goes after the stop is lifted.
// Not covered: a turn that already made its request when the stop comes (the stop tests: a request in the air finishes and is recorded).
import { spawn } from 'node:child_process';
import type { Client } from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { setAdResultSwitches, wakeAdResultSender } from '../src/modules/adresult/index.ts';
import { TestClock } from '../src/platform/clock/index.ts';
import { keyed, sha256, VECTORS } from './support/ad-keys.ts';
import { pausedBeforeRequest, whileHeld } from './support/ad-paused.ts';
import {
  actx,
  HOUR,
  MINUTE,
  rowOf,
  type SenderRig,
  senderRig,
  settle,
  simOf,
  tick,
} from './support/ad-sender.ts';
import { createTestDb, type TestDb } from './support/db.ts';
import { DB_PASSWORD } from './support/env.ts';

const clock = new TestClock('2034-02-06T08:00:00Z');
let t: TestDb;
let root: Client;
let r: SenderRig;
beforeAll(async () => {
  t = await createTestDb({ appPoolSize: 12 });
  root = await t.raw('postgres');
  r = senderRig(t, root, clock);
}, 120_000);
afterAll(async () => t?.dispose());

const switches = (tenantId: string, patch: { phone?: boolean; email?: boolean }) =>
  t.db.withTenant(tenantId, (tx) =>
    setAdResultSwitches(actx(r, tx), 'meta', {
      ...(patch.phone !== undefined ? { sendPhoneHash: patch.phone } : {}),
      ...(patch.email !== undefined ? { sendEmailHash: patch.email } : {}),
    }),
  );
const requests = (x: { w: Parameters<typeof simOf>[1] }) => simOf(r, x.w, 'meta').controls.requests();
const lastMessage = (x: { w: Parameters<typeof simOf>[1] }) => {
  const m = simOf(r, x.w, 'meta').controls.received()[0];
  if (!m) throw new Error('no request left');
  return m.message as unknown as Record<string, unknown>;
};

/** the stop tool as an async process (the held turn must not be blocked by the test process) */
function toolAsync(args: string[]): Promise<{ code: number | null; out: string }> {
  return new Promise((resolve) => {
    const p = spawn(process.execPath, ['tools/ops/ad-results-stop.ts', ...args], {
      cwd: process.cwd(),
      env: {
        PATH: process.env.PATH ?? '',
        NODE_ENV: 'test',
        CRM_DB_HOST: t.config.host,
        CRM_DB_PORT: String(t.config.port),
        CRM_DB_NAME: t.name,
        CRM_DB_PASSWORD: DB_PASSWORD,
      },
    });
    let out = '';
    p.stdout.on('data', (d) => {
      out += String(d);
    });
    p.stderr.on('data', (d) => {
      out += String(d);
    });
    p.on('close', (code) => resolve({ code, out }));
  });
}

describe('hashing switched off between the check and the request', () => {
  it('a hash-only row: the phone switch goes off, no request leaves and the row ends no_click_id with its attempt given back', async () => {
    const x = await keyed(r, 'between-hash-only', { phone: true, switches: { phone: true } });
    const p = await pausedBeforeRequest(r, x, 'hash-only');
    try {
      await whileHeld(p, switches(x.w.tn.tenantId, { phone: false }), 'the switch');
    } finally {
      await p.finish();
    }
    expect(requests(x), 'nothing leaves').toBe(0);
    expect(await rowOf(r, x.rowId as string)).toMatchObject({
      state: 'not_sent',
      reason: 'no_click_id',
      attempts: 0,
      first_attempt_at: null,
    });
  });

  it('a click id with both hashes: the phone switch goes off, the id and the e-mail hash go, the phone hash does not', async () => {
    const x = await keyed(r, 'between-click-phone', {
      click: 'meta',
      phone: true,
      email: true,
      switches: { phone: true, email: true },
    });
    const p = await pausedBeforeRequest(r, x, 'click-phone');
    try {
      await whileHeld(p, switches(x.w.tn.tenantId, { phone: false }), 'the switch');
    } finally {
      await p.finish();
    }
    await settle(r);
    expect(requests(x)).toBe(1);
    const m = lastMessage(x);
    expect(m.metaLeadId).toMatch(/^\d+$/);
    expect(m, 'the phone hash is not sent').not.toHaveProperty('phoneSha256');
    expect(m.emailSha256, 'the e-mail switch stayed on').toBe(sha256(VECTORS.email));
    expect((await rowOf(r, x.rowId as string)).state).toBe('accepted');
  });

  it('a click id with both hashes: both switches go off, only the id goes', async () => {
    const x = await keyed(r, 'between-click-both', {
      click: 'meta',
      phone: true,
      email: true,
      switches: { phone: true, email: true },
    });
    const p = await pausedBeforeRequest(r, x, 'click-both');
    try {
      await whileHeld(p, switches(x.w.tn.tenantId, { phone: false, email: false }), 'the switches');
    } finally {
      await p.finish();
    }
    await settle(r);
    expect(requests(x)).toBe(1);
    const m = lastMessage(x);
    expect(m.metaLeadId).toMatch(/^\d+$/);
    expect(m).not.toHaveProperty('phoneSha256');
    expect(m).not.toHaveProperty('emailSha256');
  });
});

describe('an operations stop between the check and the request', () => {
  it('by the config value: no request, no attempt used; after the value is gone the row goes', async () => {
    const x = await keyed(r, 'between-config', { click: 'meta' });
    const p = await pausedBeforeRequest(r, x, 'config');
    r.stopped.push('meta');
    try {
      await p.finish();
      await settle(r);
      expect(requests(x), 'nothing leaves').toBe(0);
      expect(await rowOf(r, x.rowId as string)).toMatchObject({
        state: 'waiting',
        attempts: 0,
        first_attempt_at: null,
        last_attempt_at: null,
      });
      await tick(r, HOUR);
      expect(requests(x), 'still stopped an hour later').toBe(0);
    } finally {
      r.stopped.length = 0;
    }
    await t.db.withTenant(x.w.tn.tenantId, (tx) => wakeAdResultSender(tx, r.reg, clock, 'meta', clock.now()));
    await tick(r, 10 * MINUTE);
    expect((await rowOf(r, x.rowId as string)).state).toBe('accepted');
    expect(requests(x)).toBe(1);
  });

  it.each([
    ['the whole platform', ['--yes'], ['--resume']],
    ['this business only', ['--yes'], ['--resume']],
  ] as const)(
    'by the tool, for %s: no request, no attempt used; after --resume the row goes',
    async (what, stopArgs, resumeArgs) => {
      const x = await keyed(r, `between-tool-${what.replace(/\W/g, '')}`, { click: 'meta' });
      const p = await pausedBeforeRequest(r, x, 'tool');
      const scope = what === 'this business only' ? ['--tenant', x.w.tn.tenantId] : [];
      const base = ['--platform', 'meta', '--reason', 'incident', '--operator', 'oncall-one', ...scope];
      const stopped = await whileHeld(p, toolAsync([...base, ...stopArgs]), 'the stop tool');
      expect(stopped.code, stopped.out).toBe(0);
      await p.finish();
      await settle(r);
      expect(requests(x), 'nothing leaves').toBe(0);
      expect(await rowOf(r, x.rowId as string)).toMatchObject({
        state: 'waiting',
        attempts: 0,
        first_attempt_at: null,
      });
      await tick(r, HOUR);
      expect(requests(x), 'still stopped an hour later').toBe(0);
      const resumed = await toolAsync([...base, ...resumeArgs]);
      expect(resumed.code, resumed.out).toBe(0);
      await tick(r, 10 * MINUTE);
      expect((await rowOf(r, x.rowId as string)).state).toBe('accepted');
    },
  );
});
