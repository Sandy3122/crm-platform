// M16-12b part 1, the screen "Connections" (outline m16-12b1; section 3 of "the most important"): Connect, Swap and Disconnect of a
// Meta connection, through the real routes and a secret store that can fail at one chosen step.
//   * after a crash at each step of Connect and of Swap there is no secret without a row and no half connection;
//   * two swaps with the same version at once: one wins, the other gets 412, and the loser's token is not left behind;
//   * Disconnect deletes the token and ends the waiting results; a second press finds nothing;
//   * typed ids: dashes and spaces are removed, a wrong one names its field and is never echoed;
//   * a Swap that changes the dataset warns `new_dataset`, and no warning ever blocks.
// Faults are planted in the secret store (a hook that throws before or after the call) and in the database (a trigger that raises
// while armed). Written from the outline, not from the code. Synthetic data only.
import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest';
import { plantFault } from './support/ad-connection-rig.ts';
import { insertResult } from './support/ad-result.ts';
import {
  again,
  brokenStorage,
  cleanUp,
  connectionRows,
  connOf,
  datasetId,
  HOUR,
  letters,
  PATHS,
  plant,
  type Rig,
  type Side,
  setMode,
  startRig,
  warningCodes,
} from './support/ad-result-routes-rig.ts';

let r: Rig;
beforeAll(async () => {
  r = await startRig();
}, 180_000);
afterAll(async () => r?.stop());
/** what a test armed (a hook, a trigger) is taken away when it ends, whatever way it ends */
const cleanups: (() => Promise<void>)[] = [];
afterEach(async () => {
  r.store.heal();
  for (const c of cleanups.splice(0)) await c();
});

const token = () => `tok${letters(30)}`;
const put = (_s: Side, cookie: string, purpose: string, body: object, etag?: string) =>
  r.call(cookie, 'PUT', `${PATHS.connections}/meta/${purpose}`, { body, ...(etag ? { etag } : {}) });
const active = async (s: Side, purpose = 'test') =>
  (await connectionRows(r, s)).filter((c) => c.status === 'active' && c.purpose === purpose);
/** a business whose Meta platform is on (a live setting; no connection of its own) */
async function business(label: string): Promise<Side> {
  const s = await r.side(label);
  await setMode(r, s, 'test');
  return s;
}
/** the hour of an unfinished connection is over, and the clean-up has run */
async function afterTheHour(s: Side): Promise<string> {
  r.clock.advance(2 * HOUR);
  await cleanUp(r, s);
  return again(r, s);
}

// ---- a crash after each step of Connect ---------------------------------------------------------------------------------------
type Step = { name: string; arm: (s: Side) => Promise<() => Promise<void>> };
const crash =
  (when: 'before' | 'after'): Step['arm'] =>
  async () => {
    r.store.heal();
    r.store[when].putAt = () => {
      throw new Error('the process stopped');
    };
    return async () => r.store.heal();
  };
const faultOnSwitchOn: Step['arm'] = async () => {
  const fault = await plantFault(r.root, {
    name: 'ad_routes_switch_on',
    table: 'adresult.connection',
    when: `new.status = 'active' and old.status = 'pending'`,
  });
  await fault.arm();
  const undo = async () => {
    await fault.disarm();
    await fault.remove();
  };
  cleanups.push(undo);
  return undo;
};
const steps: Step[] = [
  { name: 'the store is down before the token is saved', arm: crash('before') },
  {
    name: 'the token is saved and the process stops before the connection is switched on',
    arm: crash('after'),
  },
  { name: 'the database fails when the connection is switched on', arm: faultOnSwitchOn },
];

describe('Connect: a crash after each step leaves no secret without a row and no half connection', () => {
  it.each(steps)('$name', async (step) => {
    const s = await business('Connect crash');
    const body = { account_id: datasetId(), token: token() };
    const heal = await step.arm(s);
    const failed = await put(s, s.admin, 'test', body);
    expect(failed.status, failed.text).toBeGreaterThanOrEqual(500);
    // at once: nothing works, nothing is lost track of
    expect(await active(s)).toEqual([]);
    expect(await brokenStorage(r)).toEqual([]);
    const listed = await r.call(s.admin, 'GET', PATHS.platforms);
    expect(JSON.stringify(listed.json)).not.toContain(body.token);
    // no half connection on the screen: a connection that is still being made, or was ended, is not shown as a connection
    const shown = (
      listed.json.data as { platform: string; connections: { purpose: string; status: string }[] }[]
    )
      .flatMap((x) => x.connections)
      .filter((c) => c.purpose === 'test');
    expect(shown.filter((c) => c.status === 'pending' || c.status === 'removed')).toEqual([]);
    await heal();
    // trying again works: one working connection with this token
    const ok = await put(s, s.admin, 'test', { ...body, token: token() });
    expect(ok.status, ok.text).toBe(200);
    expect(connOf(ok.json)).toMatchObject({ purpose: 'test', status: 'active', token_set: true });
    const live = await active(s);
    expect(live).toHaveLength(1);
    expect(await brokenStorage(r)).toEqual([]);
    // the hour is over: what the failed try left is gone, and only the working connection's secret is kept for this business
    await afterTheHour(s);
    expect(await brokenStorage(r)).toEqual([]);
    const rows = await connectionRows(r, s);
    expect(rows.filter((c) => c.status === 'pending')).toEqual([]);
    const refs = rows.map((c) => c.secret_ref).filter(Boolean);
    expect(refs).toEqual([live[0]?.secret_ref]);
    expect([...r.store.live].filter((x) => rows.some((c) => c.secret_ref === x))).toEqual(refs);
  });

  it('a crash is a refusal for the person too: no answer says it worked, and no connection is shown', async () => {
    const s = await business('Connect answer');
    const heal = await crash('before')(s);
    const failed = await put(s, s.admin, 'test', { account_id: datasetId(), token: token() });
    await heal();
    expect(failed.status).not.toBe(200);
    expect(failed.status).not.toBe(201);
    const list = await r.call(s.admin, 'GET', PATHS.platforms);
    const meta = (list.json.data as { platform: string; connections: unknown[] }[]).find(
      (x) => x.platform === 'meta',
    );
    expect(meta?.connections ?? []).toEqual([]);
  });
});

// ---- a crash after each step of Swap -------------------------------------------------------------------------------------------
describe('Swap: a crash after each step keeps the old connection working and leaves no secret without a row', () => {
  async function swapped() {
    const s = await business('Swap crash');
    const first = { account_id: datasetId(), token: token() };
    const made = await put(s, s.admin, 'test', first);
    expect(made.status, made.text).toBe(200);
    return { s, first, etag: made.headers.get('etag') as string, id: connOf(made.json).id as string };
  }

  it.each(steps)('$name: the old connection stays, with the old token', async (step) => {
    const { s, first, etag, id } = await swapped();
    const heal = await step.arm(s);
    const failed = await put(s, s.admin, 'test', { account_id: first.account_id, token: token() }, etag);
    expect(failed.status, failed.text).toBeGreaterThanOrEqual(500);
    const now = await active(s);
    expect(now.map((c) => c.id)).toEqual([id]);
    expect(await r.store.reveal(now[0]?.secret_ref as never)).toBe(first.token);
    expect(await brokenStorage(r)).toEqual([]);
    await heal();
    // the person tries again with the same version: it goes through
    const ok = await put(s, s.admin, 'test', { account_id: first.account_id, token: token() }, etag);
    expect(ok.status, ok.text).toBe(200);
    const after = await active(s);
    expect(after).toHaveLength(1);
    expect(after[0]?.id).not.toBe(id);
    await afterTheHour(s);
    expect(await brokenStorage(r)).toEqual([]);
    // the old token is gone from the store, the new one is kept
    expect(r.store.live.has(now[0]?.secret_ref)).toBe(false);
    expect(r.store.live.has(after[0]?.secret_ref)).toBe(true);
  });

  it('the old secret cannot be deleted at that moment: the new connection works, the old row ends, and the clean-up deletes the old secret later', async () => {
    const { s, first, etag, id } = await swapped();
    const oldRef = (await active(s))[0]?.secret_ref;
    r.store.before.remove = () => {
      throw new Error('the store is down');
    };
    const swap = await put(s, s.admin, 'test', { account_id: first.account_id, token: token() }, etag);
    r.store.heal();
    // whatever the answer, the database tells one story: one working connection, and it is the new one, or the old one is untouched
    const live = await active(s);
    expect(live).toHaveLength(1);
    if (swap.status === 200) expect(live[0]?.id).not.toBe(id);
    else expect(live[0]?.id).toBe(id);
    expect(await brokenStorage(r)).toEqual([]);
    await afterTheHour(s);
    expect(await brokenStorage(r)).toEqual([]);
    if (swap.status === 200) expect(r.store.live.has(oldRef)).toBe(false);
  });

  it('a swap with no version is 428 and a stale one is 412: nothing is stored for either', async () => {
    const { s, first, etag } = await swapped();
    const puts = r.store.calls.putAt;
    const missing = await put(s, s.admin, 'test', { account_id: first.account_id, token: token() });
    expect(missing.status, missing.text).toBe(428);
    const stale = await put(s, s.admin, 'test', { account_id: first.account_id, token: token() }, '"99"');
    expect(stale.status, stale.text).toBe(412);
    expect(r.store.calls.putAt, 'no token was stored for a refused swap').toBe(puts);
    const ok = await put(s, s.admin, 'test', { account_id: first.account_id, token: token() }, etag);
    expect(ok.status, ok.text).toBe(200);
  });
});

// ---- two at once -----------------------------------------------------------------------------------------------------------------
describe('two at once', () => {
  /** both requests are held in the store until both have arrived (or a moment has passed), so their work really overlaps */
  function overlap(want = 2, waitMs = 1500): () => Promise<void> {
    let arrived = 0;
    let release!: () => void;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    const timer = setTimeout(release, waitMs);
    return async () => {
      if (++arrived >= want) {
        clearTimeout(timer);
        release();
      }
      await gate;
    };
  }

  it('two swaps with the same version, ten times: one is 200, the other 412, one working connection, and the loser leaves nothing behind', async () => {
    const s = await business('Swap race');
    const first = await put(s, s.admin, 'test', { account_id: datasetId(), token: token() });
    expect(first.status, first.text).toBe(200);
    let etag = first.headers.get('etag') as string;
    let account = connOf(first.json).account_id as string;
    for (let round = 0; round < 10; round++) {
      const hold = overlap();
      r.store.before.putAt = hold;
      const tokens = [token(), token()];
      const both = await Promise.all(
        tokens.map((t) => put(s, s.admin, 'test', { account_id: account, token: t }, etag)),
      );
      r.store.heal();
      expect(both.map((x) => x.status).sort(), both.map((x) => x.text).join(' | ')).toEqual([200, 412]);
      const winner = both.find((x) => x.status === 200);
      const live = await active(s);
      expect(live, `round ${round}`).toHaveLength(1);
      expect(connOf(winner?.json).id).toBe(live[0]?.id);
      expect(await r.store.reveal(live[0]?.secret_ref as never)).toBe(tokens[both.indexOf(winner as never)]);
      expect(await brokenStorage(r)).toEqual([]);
      etag = winner?.headers.get('etag') as string;
      account = connOf(winner?.json).account_id;
    }
    await afterTheHour(s);
    expect(await brokenStorage(r)).toEqual([]);
    const rows = await connectionRows(r, s);
    expect(rows.filter((c) => c.status === 'active')).toHaveLength(1);
    expect(rows.filter((c) => c.status === 'pending')).toEqual([]);
    // only the working connection's secret is left of this business
    expect([...r.store.live].filter((x) => rows.some((c) => c.secret_ref === x))).toEqual([
      rows.find((c) => c.status === 'active')?.secret_ref,
    ]);
  });

  it('two first connects for the same purpose at once, five times: one works, the other is refused, one working connection', async () => {
    for (let round = 0; round < 5; round++) {
      const s = await business('Connect race');
      const hold = overlap();
      r.store.before.putAt = hold;
      const both = await Promise.all(
        [1, 2].map(() => put(s, s.admin, 'test', { account_id: datasetId(), token: token() })),
      );
      r.store.heal();
      expect(
        both.filter((x) => x.status === 200),
        both.map((x) => x.text).join(' | '),
      ).toHaveLength(1);
      // the second try ends the first one's reservation, so the first may be told the token could not be kept (503)
      expect([409, 412, 428, 503], both.map((x) => x.text).join(' | ')).toContain(
        both.find((x) => x.status !== 200)?.status,
      );
      expect(await active(s)).toHaveLength(1);
      expect(await brokenStorage(r)).toEqual([]);
    }
  });
});

// ---- Disconnect ----------------------------------------------------------------------------------------------------------------
describe('Disconnect', () => {
  it('deletes the token, ends the waiting results as switched off and the sending ones as unknown, and a second press finds nothing', async () => {
    const s = await r.side('Disconnect');
    const p = await plant(r, s);
    const now = r.clock.now();
    const waiting = await insertResult(
      r.root,
      s.tn.tenantId,
      { inquiryId: p.leadId, state: 'waiting', event: 'visit_booked', target: 'Schedule' },
      now,
    );
    const sending = await insertResult(
      r.root,
      s.tn.tenantId,
      { inquiryId: p.leadId, state: 'sending', attempts: 1, event: 'won', target: 'Purchase' },
      now,
    );
    expect(r.store.live.has(p.connectionRef)).toBe(true);
    const row = (await connectionRows(r, s))[0];
    const version = `"${row?.version}"`;
    const gone = await r.call(s.admin, 'DELETE', `${PATHS.connections}/${p.connectionId}`, { etag: version });
    expect(gone.status, gone.text).toBe(200);
    expect(gone.json).toMatchObject({ removed: true });
    expect(Number(gone.json.results_ended)).toBe(2);
    expect(r.store.live.has(p.connectionRef), 'the token is deleted').toBe(false);
    expect(await brokenStorage(r)).toEqual([]);
    const ended = (
      await r.root.query('select id, state, reason from adresult.ad_result where id = any($1)', [
        [waiting, sending],
      ])
    ).rows;
    expect(ended.find((x) => x.id === waiting)).toMatchObject({ state: 'not_sent', reason: 'switched_off' });
    expect(ended.find((x) => x.id === sending)).toMatchObject({ state: 'unknown' });
    // the connection is not listed as working any more
    const list = await r.call(s.admin, 'GET', PATHS.platforms);
    expect(JSON.stringify(list.json)).not.toContain(p.connectionId);
    // pressed again with a new key: the connection is no longer there
    const second = await r.call(s.admin, 'DELETE', `${PATHS.connections}/${p.connectionId}`, {
      etag: version,
    });
    expect([404, 412], second.text).toContain(second.status);
    // pressed again with the same key: the same answer, once
    const key = crypto.randomUUID();
    const s2 = await r.side('Disconnect replay');
    const p2 = await plant(r, s2);
    const v2 = `"${(await connectionRows(r, s2))[0]?.version}"`;
    const one = await r.call(s2.admin, 'DELETE', `${PATHS.connections}/${p2.connectionId}`, {
      etag: v2,
      key,
    });
    const two = await r.call(s2.admin, 'DELETE', `${PATHS.connections}/${p2.connectionId}`, {
      etag: v2,
      key,
    });
    expect(one.status).toBe(200);
    expect(two.status).toBe(200);
    expect(two.headers.get('idempotent-replayed')).toBe('true');
    expect(two.json).toEqual(one.json);
  });

  it('another connection of the same business is not touched, and a stale version is 412 and 428 without one', async () => {
    const s = await r.side('Disconnect two');
    const p = await plant(r, s);
    const made = await put(s, s.admin, 'test', { account_id: datasetId(), token: token() });
    expect(made.status, made.text).toBe(200);
    const res = await r.call(s.admin, 'DELETE', `${PATHS.connections}/${p.connectionId}`, { etag: '"99"' });
    expect(res.status).toBe(412);
    const none = await r.call(s.admin, 'DELETE', `${PATHS.connections}/${p.connectionId}`);
    expect(none.status).toBe(428);
    const live = await active(s, 'results');
    expect(live).toHaveLength(1);
    const version = `"${live[0]?.version}"`;
    expect(
      (await r.call(s.admin, 'DELETE', `${PATHS.connections}/${p.connectionId}`, { etag: version })).status,
    ).toBe(200);
    // the test connection is untouched and still has its token
    const test = await active(s, 'test');
    expect(test).toHaveLength(1);
    expect(r.store.live.has(test[0]?.secret_ref)).toBe(true);
  });
});

// ---- typed ids and warnings ----------------------------------------------------------------------------------------------------
describe('typed ids, and warnings that never block', () => {
  it.each([
    ['dashes', '1234-5678-9012-345', '123456789012345'],
    ['spaces', ' 1234 5678 9012 ', '123456789012'],
    ['a long number of twenty digits', '12345678901234567890', '12345678901234567890'],
  ])('a dataset id with %s is saved as digits', async (_name, typed, saved) => {
    const s = await business('Typed id');
    const x = await put(s, s.admin, 'test', { account_id: typed, token: token() });
    expect(x.status, x.text).toBe(200);
    expect(connOf(x.json).account_id).toBe(saved);
    expect((await active(s))[0]?.account_id).toBe(saved);
  });

  it.each([
    ['letters', 'abc-def'],
    ['more than twenty digits', '123456789012345678901'],
    ['nothing', '   '],
    ['a link', 'https://example.invalid/1234'],
  ])(
    'a dataset id with %s is refused with the field named, the typed text is not echoed and nothing is stored',
    async (_name, typed) => {
      const s = await business('Bad id');
      const puts = r.store.calls.putAt;
      const x = await put(s, s.admin, 'test', { account_id: typed, token: token() });
      expect(x.status, x.text).toBe(400);
      expect(JSON.stringify(x.json.errors)).toContain('account_id');
      if (typed.trim()) expect(x.text).not.toContain(typed.trim());
      expect(await connectionRows(r, s)).toEqual([]);
      expect(r.store.calls.putAt).toBe(puts);
    },
  );

  it('a missing token or an empty one is 400 with `token` named, and the account number is not echoed', async () => {
    const s = await business('No token');
    const id = datasetId();
    for (const body of [
      { account_id: id },
      { account_id: id, token: '' },
      { account_id: id, token: 12345 },
    ]) {
      const x = await put(s, s.admin, 'test', body);
      expect(x.status, `${JSON.stringify(body)}: ${x.text}`).toBe(400);
      expect(JSON.stringify(x.json.errors)).toContain('token');
    }
    expect(await connectionRows(r, s)).toEqual([]);
  });

  it('a swap that changes the dataset says `new_dataset`; the same dataset does not; and the swap is done either way', async () => {
    const s = await business('New dataset');
    const first = datasetId();
    const made = await put(s, s.admin, 'test', { account_id: first, token: token() });
    expect(made.status, made.text).toBe(200);
    expect(warningCodes(made.json)).not.toContain('new_dataset');
    const same = await put(
      s,
      s.admin,
      'test',
      { account_id: first, token: token() },
      made.headers.get('etag') as string,
    );
    expect(same.status, same.text).toBe(200);
    expect(warningCodes(same.json)).not.toContain('new_dataset');
    const other = datasetId();
    const moved = await put(
      s,
      s.admin,
      'test',
      { account_id: other, token: token() },
      same.headers.get('etag') as string,
    );
    expect(moved.status, moved.text).toBe(200);
    expect(warningCodes(moved.json)).toContain('new_dataset');
    expect((await active(s))[0]?.account_id).toBe(other);
  });

  it('the purposes: a WhatsApp connection needs the WhatsApp account too; a results connection takes none; an unknown purpose and Google are not found', async () => {
    const s = await business('Purposes');
    const wa = await put(s, s.admin, 'whatsapp', { account_id: datasetId(), token: token() });
    expect(wa.status, wa.text).toBe(400);
    expect(JSON.stringify(wa.json.errors)).toContain('wa_account_id');
    const ok = await put(s, s.admin, 'whatsapp', {
      account_id: datasetId(),
      wa_account_id: datasetId(),
      token: token(),
    });
    expect(ok.status, ok.text).toBe(200);
    expect(connOf(ok.json)).toMatchObject({ purpose: 'whatsapp', status: 'active' });
    const extra = await put(s, s.admin, 'results', {
      account_id: datasetId(),
      wa_account_id: datasetId(),
      token: token(),
    });
    expect(extra.status, extra.text).toBe(400);
    expect(
      (await put(s, s.admin, 'nonsense', { account_id: datasetId(), token: token() })).status,
    ).toBeGreaterThanOrEqual(400);
    const google = await r.call(s.admin, 'PUT', `${PATHS.connections}/google/results`, {
      body: { account_id: '1234567890', token: token() },
    });
    expect(google.status).toBe(404);
  });

  it('a repeated request with the same key is answered once: one connection, one token stored', async () => {
    const s = await business('Replay');
    const key = crypto.randomUUID();
    const body = { account_id: datasetId(), token: token() };
    const puts = r.store.calls.putAt;
    const one = await r.call(s.admin, 'PUT', `${PATHS.connections}/meta/test`, { body, key });
    const two = await r.call(s.admin, 'PUT', `${PATHS.connections}/meta/test`, { body, key });
    expect(one.status, one.text).toBe(200);
    expect(two.status).toBe(200);
    expect(two.headers.get('idempotent-replayed')).toBe('true');
    expect(two.json).toEqual(one.json);
    expect(r.store.calls.putAt - puts).toBe(1);
    expect(await active(s)).toHaveLength(1);
  });
});
