// M16-12a part 2b: a sender turn held between its check (T1) and its last look (T2). The hold is the second read of the sharing answer,
// which T2 makes right before the request. While it holds, the test changes the world; `finish` lets the turn go on.
import { adSharingState } from '../../src/modules/contact/index.ts';
import type { AdPlatform } from '../../src/platform/adresults/index.ts';
import { connect, poolOf, rowOf, type SenderRig, type World } from './ad-sender.ts';

export const sleep = (ms: number) => new Promise((res) => setTimeout(res, ms));
export const gateOf = () => {
  let open!: () => void;
  const promise = new Promise<void>((res) => {
    open = res;
  });
  return { promise, open };
};

export async function pausedBeforeRequest(
  r: SenderRig,
  x: { w: World; platform: AdPlatform; rowId?: string | null | undefined },
  label: string,
): Promise<{ finish: () => Promise<void> }> {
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
  const finish = async () => {
    gate.open();
    // the turn goes on to its end before the pool is stopped (a stop signal in that moment would abort the request, not test it)
    for (let i = 0; i < 100 && x.rowId; i++) {
      if ((await rowOf(r, x.rowId)).state !== 'sending') break;
      await sleep(100);
    }
    await pool.stop();
    delete r.check.sharing;
  };
  await pool.dispatchOnce();
  try {
    await Promise.race([
      entered.promise,
      sleep(10_000).then(() => Promise.reject(new Error('the turn never got there'))),
    ]);
  } catch (e) {
    await finish();
    throw e;
  }
  return { finish };
}

/** waits for `work` while the turn is held; a work that is blocked by the turn (a lock) is a failure of the claim "no lock is held" */
export async function whileHeld<T>(
  p: { finish: () => Promise<void> },
  work: Promise<T>,
  what: string,
): Promise<T> {
  try {
    const done = await Promise.race([work.then((v) => ({ v })), sleep(8_000).then(() => null)]);
    if (!done)
      throw new Error(`${what} was blocked by the held turn (the turn holds a lock over the last look)`);
    return done.v;
  } catch (e) {
    await p.finish();
    throw e;
  }
}
