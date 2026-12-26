// Repairs of the M16 final review, on the real worker and a simulated platform (test/support/ad-sender.ts):
//   * "Send again" on a refused result really sends it again (a WhatsApp ad lead and an old Meta lead result too), and a result
//     whose new request got no answer is never sent twice
//   * Google results the platform was still checking end when Google is switched off, also an answer that arrives after it
//   * a result counted live is not recorded "tested" after a switch to test; a taken answer that arrives after an account swap is
//     never asked through the new account
import type { Client } from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { sendAdResultAgain } from '../src/modules/adresult/index.ts';
import { TestClock } from '../src/platform/clock/index.ts';
import {
  connect,
  counted,
  depsOf,
  HOUR,
  holdingSender,
  MINUTE,
  mode,
  poolOf,
  type Ready,
  ready,
  rowOf,
  type SenderRig,
  senderRig,
  settle,
  simOf,
  tick,
  until,
} from './support/ad-sender.ts';
import { createTestDb, type TestDb } from './support/db.ts';

const clock = new TestClock('2032-09-01T08:00:00Z');
let t: TestDb;
let root: Client;
let r: SenderRig;
beforeAll(async () => {
  t = await createTestDb({ appPoolSize: 12 });
  root = await t.raw('postgres');
  r = senderRig(t, root, clock);
}, 120_000);
afterAll(async () => t?.dispose());

const again = (x: Ready) => {
  const d = depsOf(r, x.w);
  return d.run((tx) => sendAdResultAgain({ tx, clock, actor: d.actor, wake: d.wake }, x.rowId));
};

describe('Send again really sends', () => {
  it.each([
    ['a WhatsApp ad lead, at once', 'whatsapp' as const, MINUTE],
    ['a Meta lead result, 50 hours after its first try', 'meta' as const, 50 * HOUR],
  ])('%s', async (_name, kind, later) => {
    const x = await ready(r, `again-${kind}`, { kind });
    const sim = simOf(r, x.w, 'meta');
    sim.controls.will({ kind: 'refuse', code: 'E100' });
    await connect(r, x.w, 'meta', kind === 'whatsapp' ? 'whatsapp' : 'results');
    await settle(r);
    expect(await rowOf(r, x.rowId)).toMatchObject({ state: 'refused', provider_code: 'E100' });
    await tick(r, later);
    expect(await again(x)).toEqual({ changed: true });
    await settle(r);
    expect(sim.controls.requests()).toBe(2);
    expect(await rowOf(r, x.rowId)).toMatchObject({ state: 'accepted', attempts: 1 });
    expect(counted(sim, x)).toBe(1);
  });

  it('the new request gets no answer: a WhatsApp ad lead ends unknown, is not sent a third time and cannot be pressed again', async () => {
    const x = await ready(r, 'again-lost', { kind: 'whatsapp' });
    const sim = simOf(r, x.w, 'meta');
    sim.controls.will({ kind: 'refuse', code: 'E100' }, { kind: 'lose' });
    await connect(r, x.w, 'meta', 'whatsapp');
    await settle(r);
    await again(x);
    await settle(r);
    await tick(r, 3 * HOUR);
    expect(await rowOf(r, x.rowId)).toMatchObject({ state: 'unknown', reason: 'no_answer' });
    expect(sim.controls.requests()).toBe(2);
    await expect(again(x)).rejects.toMatchObject({ code: 'bad_request' });
  });
});

describe('Google results being checked', () => {
  const taken = async (label: string) => {
    const x = await ready(r, label, { kind: 'google' });
    const sim = simOf(r, x.w, 'google');
    sim.controls.will({ kind: 'take' });
    await connect(r, x.w, 'google');
    await settle(r);
    expect((await rowOf(r, x.rowId)).state).toBe('checking');
    return { x, sim };
  };

  it('end unknown (switched off) when Google is switched off', async () => {
    const { x } = await taken('off-checking');
    await mode(r, x.w, 'google', 'off');
    expect(await rowOf(r, x.rowId)).toMatchObject({
      state: 'unknown',
      reason: 'switched_off',
      next_attempt_at: null,
    });
  });

  it('an answer "taken" that arrives after the switch-off ends in the next turn', async () => {
    const x = await ready(r, 'off-in-flight', { kind: 'google' });
    const held = holdingSender(r, x.w, 'google').hold();
    await connect(r, x.w, 'google');
    const running = poolOf(r, 'c', 'off-in-flight').runOnce();
    await held.entered;
    await mode(r, x.w, 'google', 'off');
    held.answer({ kind: 'taken', requestId: 'sim-held-1' });
    await running;
    await until(r, async () => (await rowOf(r, x.rowId)).state === 'unknown', { stepMs: HOUR, max: 3 });
    expect(await rowOf(r, x.rowId)).toMatchObject({ state: 'unknown', reason: 'switched_off' });
  });

  it('a request sent live and confirmed after a switch to test is accepted, not tested', async () => {
    const { x, sim } = await taken('live-then-test');
    r.clock.advance(MINUTE);
    await mode(r, x.w, 'google', 'test');
    sim.controls.settleTaken();
    await until(r, async () => (await rowOf(r, x.rowId)).state !== 'checking', {
      stepMs: 30 * MINUTE,
      max: 6,
    });
    expect((await rowOf(r, x.rowId)).state).toBe('accepted');
  });

  it('a "taken" that arrives after a swap to another account is never asked through the new one', async () => {
    const x = await ready(r, 'swap-in-flight', { kind: 'google' });
    const h = holdingSender(r, x.w, 'google');
    const held = h.hold();
    await connect(r, x.w, 'google');
    const running = poolOf(r, 'c', 'swap-in-flight').runOnce();
    await held.entered;
    await connect(r, x.w, 'google'); // another customer id
    held.answer({ kind: 'taken', requestId: 'sim-held-2' });
    await running;
    expect(await rowOf(r, x.rowId)).toMatchObject({ state: 'unknown', reason: 'no_answer' });
  });
});
