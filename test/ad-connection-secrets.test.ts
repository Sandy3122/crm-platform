// M16 C0: the ORDER in which a connection's token is kept, swapped and removed, and that a secret never outlives the row that names it
// (plan m16-12b-14, change 2; the model is test/webhook-endpoints.test.ts). The store is the real in-memory store with hooks, so a crash
// or a store that is down is played at exactly one step. Real PostgreSQL 18, synthetic data (tokens and ids are random letters or digits).
//   * connect: reserve a pending row (committed), keep the token, check the row again, swap in one transaction; the old token is deleted
//     afterwards. A swap that fails halfway keeps the old connection working, with its token
//   * no orphan: a crash after the reservation, after the token was kept, during the removal; a store that cannot delete: the row names
//     the secret until the store said it is gone, and the hourly check ends it (an hour old pending rows too)
//   * the row vanishes between keeping the token and the swap: the token is removed again and nothing is connected
//   * two connects at the same moment leave one working connection and no secret that no row names (repeated)
//   * the token is in no table of the database, no log and no error; the reference only in the connection's own row
//   * another business: its connection answers like an unknown one; the hourly check of one business never touches another's secret
//   * removing the results connection switches the platform off and ends what waits, never the other channel's rows
// Not covered: the routes and the screens (12b); the calls to Meta or Google (13a, 14a); the real AWS store (a go-live item).
import type { Client } from 'pg';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { composeRuntime } from '../src/app/compose.ts';
import {
  AD_CONNECTION_PENDING_MS,
  AD_CONNECTION_STORE_DEADLINE_MS,
  type AdConnectionInput,
  AdConnectionNotStored,
  activateAdConnection,
  activeAdConnection,
  cleanUpAdConnections,
  connectAdPlatform,
  disconnectAdPlatform,
  endEveryAdConnection,
  forgetAdConnectionSecrets,
  getAdConnection,
  getAdResultSetting,
  listAdConnections,
  removeAdConnection,
  reserveAdConnection,
  storeAdConnectionToken,
} from '../src/modules/adresult/index.ts';
import { TestClock } from '../src/platform/clock/index.ts';
import type { TenantTx } from '../src/platform/db/index.ts';
import { uuidv7 } from '../src/platform/ids.ts';
import type { SecretRef } from '../src/platform/secrets/index.ts';
import { connectionsOf, datasetId, insertConnection, letters, MINUTE } from './support/ad-connection.ts';
import { plantFault, SpyStore, scanTables } from './support/ad-connection-rig.ts';
import { insertResult, insertSetting, lead, type World, world } from './support/ad-result.ts';
import { createTestDb, makeTenant, type TestDb } from './support/db.ts';

const clock = new TestClock('2032-03-01T08:00:00Z');
let t: TestDb;
let pg: Client;
let W: World;
let X: { tenantId: string };
let store: SpyStore;

beforeAll(async () => {
  t = await createTestDb({ appPoolSize: 12 });
  pg = await t.raw('postgres');
  const registry = composeRuntime(t.db, clock).registry;
  W = await world(t, pg, clock, registry, await makeTenant(t.db, 'Ad connection secrets A', 'AE'));
  X = await makeTenant(t.db, 'Ad connection secrets X', 'IN');
}, 120_000);
afterAll(async () => t?.dispose());

// every case starts from a business with no connection and a whole store
beforeEach(async () => {
  store = new SpyStore();
  await pg.query('delete from adresult.connection');
  await pg.query('delete from adresult.ad_result');
  await pg.query('delete from adresult.setting');
});

const tenantId = () => W.tn.tenantId;
const depsFor = (tid: string, secrets: SpyStore = store) => ({
  tenantId: tid,
  run: <T>(fn: (tx: TenantTx) => Promise<T>) => t.db.withTenant(tid, fn),
  secrets,
  clock,
  actor: { actorType: 'system' as const, actorId: null, correlationId: uuidv7() },
});
const deps = () => depsFor(tenantId());
const ctx = (tx: TenantTx) => ({ tx, clock, actor: deps().actor });
const input = (over: Partial<AdConnectionInput> = {}): AdConnectionInput => ({
  platform: 'meta',
  purpose: 'results',
  accountId: datasetId(),
  ...over,
});
const token = () => `tok${letters(30)}`;
const rows = () => connectionsOf(pg, tenantId());
const live = <T extends { status: string }>(r: T[]) => r.filter((x) => x.status === 'active');
/** every reference some row of the database names */
const named = async () =>
  new Set(
    (await pg.query('select secret_ref from adresult.connection where secret_ref is not null')).rows.map(
      (r) => r.secret_ref as string,
    ),
  );
const fails = (what: string) => () => Promise.reject(new Error(what));

describe('connecting: reserve, keep the token, check, swap, forget the old token', () => {
  it('a first connection ends active, its token is in the store under the reference its row names, and the readers never show the reference', async () => {
    const tok = token();
    const c = await connectAdPlatform(deps(), input(), tok);
    expect(c.status).toBe('active');
    expect(c.health).toBe('ok');
    expect(c.hasSecret).toBe(true);
    const [row] = await rows();
    expect(row?.status).toBe('active');
    expect(store.live).toEqual(new Set([row?.secret_ref]));
    expect(store.given.get(row?.secret_ref as string)).toBe(tok);
    // the readers: the reference and the token are in no answer; the sender's one has the reference, the token itself never
    const listed = await t.db.withTenant(tenantId(), (tx) => listAdConnections(tx));
    const got = await t.db.withTenant(tenantId(), (tx) => getAdConnection(tx, c.id));
    for (const answer of [JSON.stringify(listed), JSON.stringify(got), JSON.stringify(c)]) {
      expect(answer).not.toContain(row?.secret_ref as string);
      expect(answer).not.toContain(tok);
      expect(answer).not.toContain('secret_ref');
    }
    const active = await t.db.withTenant(tenantId(), (tx) => activeAdConnection(tx, 'meta', 'results'));
    expect(active?.secretRef).toBe(row?.secret_ref);
    expect(JSON.stringify(active)).not.toContain(tok);
    // a connection that is not working is not offered to the sender
    expect(
      await t.db.withTenant(tenantId(), (tx) => activeAdConnection(tx, 'google', 'results')),
    ).toBeUndefined();
  });

  it('a second connection replaces the first: the old row is removed, its token deleted from the store and its reference emptied; one working connection remains', async () => {
    const first = await connectAdPlatform(deps(), input(), token());
    const [firstRow] = await rows();
    const oldRef = firstRow?.secret_ref as string;
    const second = await connectAdPlatform(deps(), input({ accountId: datasetId() }), token());
    expect(second.id).not.toBe(first.id);
    const all = await rows();
    expect(live(all).map((r) => r.id)).toEqual([second.id]);
    const old = all.find((r) => r.id === first.id);
    expect(old?.status).toBe('removed');
    expect(old?.secret_ref, 'the reference is emptied after the store said the token is gone').toBeNull();
    expect(store.live.has(oldRef), 'the old token is deleted').toBe(false);
    expect(store.live).toEqual(new Set([live(all)[0]?.secret_ref]));
  });

  it('a swap that fails halfway keeps the old connection working with its token; nothing is connected; the unfinished row is ended by the hourly check', async () => {
    const tok = token();
    const first = await connectAdPlatform(deps(), input(), tok);
    const [before] = await rows();
    const fault = await plantFault(pg, {
      name: 'swap',
      table: 'adresult.connection',
      when: "new.status = 'active' and old.status = 'pending'",
    });
    try {
      await fault.arm();
      await expect(
        connectAdPlatform(deps(), input({ accountId: datasetId() }), token()),
      ).rejects.toBeTruthy();
    } finally {
      await fault.disarm();
      await fault.remove();
    }
    const after = await rows();
    expect(
      live(after).map((r) => r.id),
      'the old one still works',
    ).toEqual([first.id]);
    expect(after.find((r) => r.id === first.id)?.secret_ref).toBe(before?.secret_ref);
    expect(await store.reveal(before?.secret_ref as SecretRef), 'with its own token').toBe(tok);
    const unfinished = after.filter((r) => r.status === 'pending');
    expect(unfinished, 'the new one waits, naming its secret').toHaveLength(1);
    expect(store.live.has(unfinished[0]?.secret_ref as string)).toBe(true);
    // an hour later the hourly check ends it, deletes its token first and then empties the reference; the old one is untouched
    clock.advance(AD_CONNECTION_PENDING_MS + MINUTE);
    await cleanUpAdConnections(deps());
    const last = await rows();
    expect(last.find((r) => r.id === unfinished[0]?.id)).toMatchObject({
      status: 'removed',
      secret_ref: null,
    });
    expect(live(last).map((r) => r.id)).toEqual([first.id]);
    expect(store.live).toEqual(new Set([before?.secret_ref]));
  });

  it('the token cannot be kept: nothing is connected, the old connection stays, and the error names neither the token nor the reference', async () => {
    const tok = token();
    const first = await connectAdPlatform(deps(), input(), token());
    store.before.putAt = fails('store down');
    let error: unknown;
    await connectAdPlatform(deps(), input({ accountId: datasetId() }), tok).catch((e) => {
      error = e;
    });
    expect(error).toBeInstanceOf(AdConnectionNotStored);
    const text = `${(error as Error).message} ${(error as Error).stack ?? ''} ${JSON.stringify(error)}`;
    expect(text).not.toContain(tok);
    expect(text).not.toMatch(/sec_[a-z_]+_[0-9a-f]{32}/);
    expect(live(await rows()).map((r) => r.id)).toEqual([first.id]);
  });
});

describe('no orphan: a secret never outlives the row that names it', () => {
  it('a crash after the reservation: the row names a reference and the store holds nothing; before the hour nothing changes, after it the row ends', async () => {
    const reserved = await t.db.withTenant(tenantId(), (tx) => reserveAdConnection(ctx(tx), input()));
    expect(store.live.size).toBe(0);
    await cleanUpAdConnections(deps());
    expect((await rows())[0], 'a connection being made is left alone for an hour').toMatchObject({
      status: 'pending',
    });
    clock.advance(AD_CONNECTION_PENDING_MS + MINUTE);
    const out = await cleanUpAdConnections(deps());
    expect(out.pendingEnded).toBe(1);
    // the store has nothing: "not found" counts as gone, the reference is emptied
    expect((await rows())[0]).toMatchObject({ id: reserved.id, status: 'removed', secret_ref: null });
  });

  it('a crash after the token was kept, before the swap: the secret is named by the pending row, and the hourly check deletes it, then ends the row', async () => {
    const reserved = await t.db.withTenant(tenantId(), (tx) => reserveAdConnection(ctx(tx), input()));
    await store.putAt(tenantId(), reserved.secretRef, token());
    expect(store.live.has(reserved.secretRef)).toBe(true);
    expect((await named()).has(reserved.secretRef), 'a row names it').toBe(true);
    clock.advance(AD_CONNECTION_PENDING_MS + MINUTE);
    await cleanUpAdConnections(deps());
    expect(store.live.has(reserved.secretRef)).toBe(false);
    expect((await rows())[0]).toMatchObject({ status: 'removed', secret_ref: null });
  });

  it('a crash during the removal, and a store that cannot delete: the row stays removed and keeps its reference until the store says it is gone; the hourly check tries again', async () => {
    const c = await connectAdPlatform(deps(), input(), token());
    const [row] = await rows();
    const ref = row?.secret_ref as string;
    store.before.remove = fails('store down');
    const out = await disconnectAdPlatform(deps(), c.id);
    expect(out.removed).toBe(true);
    expect(await rows(), 'removed, still naming the secret').toMatchObject([
      { status: 'removed', secret_ref: ref },
    ]);
    expect(store.live.has(ref), 'the token is still in the store').toBe(true);
    expect(
      await t.db.withTenant(tenantId(), (tx) => activeAdConnection(tx, 'meta', 'results')),
      'nothing sends with it',
    ).toBeUndefined();
    // the hourly check: the store is still down: the reference stays, the check says so, and the next one tries again
    await expect(cleanUpAdConnections(deps())).rejects.toBeTruthy();
    expect((await rows())[0]?.secret_ref).toBe(ref);
    expect(store.calls.remove).toBeGreaterThanOrEqual(2);
    // the store is back
    store.heal();
    const done = await cleanUpAdConnections(deps());
    expect(done.secretsRemoved).toBe(1);
    expect(store.live.size).toBe(0);
    expect((await rows())[0]).toMatchObject({ status: 'removed', secret_ref: null });
    // and a second run finds nothing
    expect((await cleanUpAdConnections(deps())).secretsRemoved).toBe(0);
  });

  it('a token already gone from the store counts as gone: the reference is emptied and the check does not fail', async () => {
    await insertConnection(pg, tenantId(), { platform: 'google', status: 'removed' });
    const out = await cleanUpAdConnections(deps());
    expect(out.secretsRemoved).toBe(1);
    expect((await rows())[0]?.secret_ref).toBeNull();
  });

  it('a store that fails at the deletion of a replaced token: the new connection still works, and the old token goes at the next hourly check', async () => {
    await connectAdPlatform(deps(), input(), token());
    const [firstRow] = await rows();
    const oldRef = firstRow?.secret_ref as string;
    store.before.remove = fails('store down');
    const second = await connectAdPlatform(deps(), input({ accountId: datasetId() }), token());
    expect(second.status).toBe('active');
    expect(live(await rows()).map((r) => r.id)).toEqual([second.id]);
    expect(store.live.has(oldRef)).toBe(true);
    expect((await rows()).find((r) => r.status === 'removed')?.secret_ref).toBe(oldRef);
    store.heal();
    await cleanUpAdConnections(deps());
    expect(store.live.has(oldRef)).toBe(false);
    expect((await rows()).find((r) => r.status === 'removed')?.secret_ref).toBeNull();
    expect(live(await rows())).toHaveLength(1);
  });

  it('the row vanishes between keeping the token and the swap: the token is removed again, nothing is connected, and the error is the one for a token that was not kept', async () => {
    const reserved = await t.db.withTenant(tenantId(), (tx) => reserveAdConnection(ctx(tx), input()));
    // the row is ended by another try (it is `removed`), and a deleted row is the same case
    store.after.putAt = async () => {
      await pg.query(`update adresult.connection set status = 'removed' where id = $1`, [reserved.id]);
    };
    await expect(storeAdConnectionToken(deps(), reserved, token())).rejects.toBeInstanceOf(
      AdConnectionNotStored,
    );
    expect(store.live.has(reserved.secretRef), 'no secret without a live reservation').toBe(false);
    expect(live(await rows())).toHaveLength(0);
    // the row deleted outright (the clean-up or an operator): the same
    store.heal();
    const second = await t.db.withTenant(tenantId(), (tx) => reserveAdConnection(ctx(tx), input()));
    store.after.putAt = async () => {
      await pg.query('delete from adresult.connection where id = $1', [second.id]);
    };
    await expect(storeAdConnectionToken(deps(), second, token())).rejects.toBeInstanceOf(
      AdConnectionNotStored,
    );
    expect(store.live.size, 'the store holds nothing').toBe(0);
    expect(live(await rows())).toHaveLength(0);
  });

  it('and when that second removal also fails, the reference is still named by a row that the hourly check ends', async () => {
    const reserved = await t.db.withTenant(tenantId(), (tx) => reserveAdConnection(ctx(tx), input()));
    store.after.putAt = async () => {
      await pg.query(`update adresult.connection set status = 'removed' where id = $1`, [reserved.id]);
      store.before.remove = fails('store down');
    };
    await expect(storeAdConnectionToken(deps(), reserved, token())).rejects.toBeInstanceOf(
      AdConnectionNotStored,
    );
    expect(store.live.has(reserved.secretRef)).toBe(true);
    expect((await named()).has(reserved.secretRef), 'a row still names it').toBe(true);
    store.heal();
    // the hour of the save is not over: a late token may still land, so the check deletes the secret again and again but keeps the
    // reference; after the hour the reference is emptied
    await cleanUpAdConnections(deps());
    expect(store.live.size, 'the secret is deleted at the first run').toBe(0);
    expect(
      (await rows())[0]?.secret_ref,
      'a never-active row keeps its reference until its hour is over',
    ).toBe(reserved.secretRef);
    clock.advance(AD_CONNECTION_PENDING_MS + MINUTE);
    await cleanUpAdConnections(deps());
    expect(store.live.size).toBe(0);
    expect((await rows())[0]?.secret_ref).toBeNull();
  });

  it('a connection removed or made again while its own reservation waits: only a connection being made can become active', async () => {
    const reserved = await t.db.withTenant(tenantId(), (tx) => reserveAdConnection(ctx(tx), input()));
    await pg.query(`update adresult.connection set status = 'removed' where id = $1`, [reserved.id]);
    await expect(
      t.db.withTenant(tenantId(), (tx) => activateAdConnection(ctx(tx), reserved.id)),
    ).rejects.toBeTruthy();
    expect(live(await rows())).toHaveLength(0);
  });

  it('every connect and remove leaves one working connection at most, and every secret of the store named by a row after the clean-up (two connects at the same moment, repeated)', async () => {
    for (let round = 0; round < 8; round++) {
      await pg.query('delete from adresult.connection');
      store = new SpyStore();
      // one working connection first, so a swap happens in every round
      await connectAdPlatform(deps(), input(), token());
      const results = await Promise.allSettled([
        connectAdPlatform(deps(), input({ accountId: datasetId() }), token()),
        connectAdPlatform(deps(), input({ accountId: datasetId() }), token()),
      ]);
      expect(
        results.some((r) => r.status === 'fulfilled'),
        `round ${round}: one of the two connected`,
      ).toBe(true);
      for (const r of results)
        if (r.status === 'rejected')
          expect(String(r.reason), `round ${round}: refused with a plain error`).not.toMatch(
            /sec_[a-z_]+_[0-9a-f]{32}/,
          );
      const all = await rows();
      expect(live(all), `round ${round}: one working connection`).toHaveLength(1);
      clock.advance(AD_CONNECTION_PENDING_MS + MINUTE);
      await cleanUpAdConnections(deps());
      const after = await rows();
      expect(live(after), `round ${round}`).toHaveLength(1);
      // no orphan: the store holds exactly the working connection's token, and no reference is named that the store has not
      expect(store.live, `round ${round}: nothing left in the store that no working row names`).toEqual(
        new Set([live(after)[0]?.secret_ref]),
      );
      for (const r of after.filter((x) => x.status !== 'active'))
        expect(r.secret_ref, `round ${round}: a removed row has no reference left`).toBeNull();
    }
  });
});

describe('the token and its reference stay where they belong', () => {
  it('the token is in no table of the database, no log, no audit row, no change-feed entry, no event and no work item; the reference is only in the connection row', async () => {
    const tok = token();
    const old = token();
    const lines: string[] = [];
    await connectAdPlatform(deps(), input(), old);
    const first = (await rows())[0]?.secret_ref as string;
    const c = await connectAdPlatform(deps(), input({ accountId: datasetId() }), tok);
    await disconnectAdPlatform(deps(), c.id);
    const [last] = await rows();
    // the reference of the removed one is gone; scan for the token, the old one and the references that ever existed
    const refs = [...store.given.keys(), first];
    const tableHits = await scanTables(pg, [tok, old]);
    expect(tableHits, 'a token is in no table').toEqual({});
    const refHits = await scanTables(pg, refs, ['adresult.connection']);
    expect(refHits, 'a reference is only in the connection row').toEqual({});
    expect(lines.join('\n')).not.toContain(tok);
    // the audit rows and the feed hold ids and codes only; the connect and the removal wrote them (so the scan can see)
    const audit = (await pg.query('select to_jsonb(a)::text as j from platform.audit_log a')).rows
      .map((r) => r.j)
      .join('\n');
    expect(audit, 'the connect and the removal are audited').toContain('ad_result_connection');
    for (const needle of [tok, old, ...refs, last?.account_id ?? ''])
      expect(audit, needle).not.toContain(needle);
    const feed = (await pg.query("select (to_jsonb(c) - 'xid')::text as j from platform.change_entry c")).rows
      .map((r) => r.j)
      .join('\n');
    for (const needle of [tok, old, ...refs]) expect(feed, needle).not.toContain(needle);
  });

  it('the answer of a refused call names no account number, reference or token', async () => {
    const tok = token();
    const bad = '12-34';
    let error: unknown;
    await connectAdPlatform(deps(), input({ accountId: bad }), tok).catch((e) => {
      error = e;
    });
    expect(error).toBeTruthy();
    const text = JSON.stringify(error, Object.getOwnPropertyNames(error as object));
    expect(text).not.toContain(tok);
    expect(text).not.toContain(bad);
    expect(store.calls.putAt, 'nothing was kept for a refused input').toBe(0);
    expect(await rows()).toHaveLength(0);
  });
});

describe('another business', () => {
  it("its connection answers like an unknown one, a removal by the other business changes nothing, and the hourly check of one business never deletes another's secret", async () => {
    const c = await connectAdPlatform(deps(), input(), token());
    const [row] = await rows();
    const theirs = await connectAdPlatform(depsFor(X.tenantId), input(), token());
    expect(
      await t.db.withTenant(X.tenantId, (tx) => getAdConnection(tx, c.id)),
      'unknown to the other business',
    ).toBeUndefined();
    expect(await t.db.withTenant(tenantId(), (tx) => getAdConnection(tx, c.id))).toBeDefined();
    expect(await t.db.withTenant(tenantId(), (tx) => getAdConnection(tx, theirs.id))).toBeUndefined();
    await expect(
      t.db.withTenant(X.tenantId, (tx) => removeAdConnection({ tx, clock, actor: deps().actor }, c.id)),
    ).rejects.toMatchObject({ code: 'not_found' });
    expect((await rows()).find((r) => r.id === c.id)).toMatchObject({
      status: 'active',
      secret_ref: row?.secret_ref,
    });
    // the other business's clean-up (an hour later, with its own removed row) leaves this business's secret and rows alone
    await insertConnection(pg, X.tenantId, { platform: 'google', status: 'removed' });
    clock.advance(AD_CONNECTION_PENDING_MS + MINUTE);
    const out = await forgetAdConnectionSecrets(depsFor(X.tenantId));
    expect(out.secretsRemoved).toBe(1);
    expect(store.live.has(row?.secret_ref as string)).toBe(true);
    expect((await rows()).find((r) => r.id === c.id)?.status).toBe('active');
    expect(store.live.size).toBe(2);
    const x = (
      await pg.query(
        'select status, secret_ref from adresult.connection where tenant_id = $1 order by created_at',
        [X.tenantId],
      )
    ).rows;
    expect(x.filter((r) => r.status === 'active')).toHaveLength(1);
    expect(x.filter((r) => r.secret_ref !== null).length).toBe(1);
    // and another business's list never holds this one's row
    const listed = await t.db.withTenant(X.tenantId, (tx) => listAdConnections(tx, { withRemoved: true }));
    expect(listed.map((r) => r.id)).not.toContain(c.id);
    expect(listed.length).toBeGreaterThan(0);
  });
});

describe('removing a connection ends what depends on it', () => {
  it('removing the results connection switches the platform off and ends the waiting and the checking rows (not_sent and unknown, switched_off) of its channel; the other channel and platform are untouched', async () => {
    await insertSetting(pg, tenantId(), { platform: 'meta', mode: 'live' });
    const c = await connectAdPlatform(deps(), input(), token());
    const lead1 = (await lead(t, clock, composeRuntime(t.db, clock).registry, W)).id;
    const waiting = await insertResult(pg, tenantId(), {
      inquiryId: lead1,
      target: 'Lead',
      state: 'waiting',
    });
    const checking = await insertResult(pg, tenantId(), {
      inquiryId: lead1,
      target: 'Purchase',
      state: 'checking',
      eventId: 'a'.repeat(64),
    });
    const whatsapp = await insertResult(pg, tenantId(), {
      inquiryId: lead1,
      target: 'LeadSubmitted',
      channel: 'whatsapp',
      state: 'waiting',
    });
    const google = await insertResult(pg, tenantId(), {
      inquiryId: lead1,
      target: 'Lead',
      platform: 'google',
      state: 'waiting',
    });
    const accepted = await insertResult(pg, tenantId(), {
      inquiryId: lead1,
      target: 'Won',
      state: 'accepted',
      eventId: 'b'.repeat(64),
    });
    const out = await t.db.withTenant(tenantId(), (tx) => removeAdConnection(ctx(tx), c.id));
    expect(out).toMatchObject({ removed: true, resultsEnded: 2 });
    const state = async (id: string) =>
      (await pg.query('select state, reason from adresult.ad_result where id = $1', [id])).rows[0];
    expect(await state(waiting)).toEqual({ state: 'not_sent', reason: 'switched_off' });
    expect(await state(checking)).toEqual({ state: 'unknown', reason: 'switched_off' });
    expect((await state(whatsapp)).state, 'the other channel keeps waiting').toBe('waiting');
    expect((await state(google)).state, 'the other platform keeps waiting').toBe('waiting');
    expect((await state(accepted)).state, 'a finished row is as it was').toBe('accepted');
    const setting = await t.db.withTenant(tenantId(), (tx) => getAdResultSetting(tx, 'meta'));
    expect(setting.mode).toBe('off');
    expect(setting.liveSince).toBeNull();
    // a second removal changes nothing
    expect(await t.db.withTenant(tenantId(), (tx) => removeAdConnection(ctx(tx), c.id))).toMatchObject({
      removed: false,
      resultsEnded: 0,
    });
  });

  it('removing the WhatsApp connection ends the WhatsApp rows only and leaves the platform mode alone', async () => {
    await insertSetting(pg, tenantId(), { platform: 'meta', mode: 'live' });
    const wa = await connectAdPlatform(
      deps(),
      input({ purpose: 'whatsapp', waAccountId: datasetId() }),
      token(),
    );
    const lead1 = (await lead(t, clock, composeRuntime(t.db, clock).registry, W)).id;
    const main = await insertResult(pg, tenantId(), { inquiryId: lead1, target: 'Lead', state: 'waiting' });
    const wRow = await insertResult(pg, tenantId(), {
      inquiryId: lead1,
      target: 'LeadSubmitted',
      channel: 'whatsapp',
      state: 'waiting',
    });
    await t.db.withTenant(tenantId(), (tx) => removeAdConnection(ctx(tx), wa.id));
    const st = async (id: string) =>
      (await pg.query('select state from adresult.ad_result where id = $1', [id])).rows[0].state;
    expect(await st(wRow)).toBe('not_sent');
    expect(await st(main)).toBe('waiting');
    expect((await t.db.withTenant(tenantId(), (tx) => getAdResultSetting(tx, 'meta'))).mode).toBe('live');
  });
});

describe('a save that is slower than the others (in flight)', () => {
  /** save A has reserved a row and its token is held on the way into the store; `release` lets it land */
  async function heldSave() {
    let release!: () => void;
    const gate = new Promise<void>((r) => {
      release = r;
    });
    let held: string | undefined;
    let enter!: () => void;
    const reached = new Promise<void>((r) => {
      enter = r;
    });
    store.before.putAt = async (ref) => {
      if (held !== undefined) return;
      held = ref;
      enter();
      await gate;
    };
    const tokenA = token();
    const saveA = connectAdPlatform(deps(), input({ accountId: datasetId() }), tokenA);
    saveA.catch(() => undefined);
    await reached;
    return { release, saveA, tokenA, ref: () => held as string };
  }

  it('save A reserved and is held; save B stores, swaps and forgets; A lands and its own removal fails: a row still names the secret, B works, and the hourly run after the window removes it', async () => {
    for (const round of [0, 1, 2]) {
      store = new SpyStore();
      await pg.query('delete from adresult.connection');
      const a = await heldSave();
      const tokB = token();
      const b = await connectAdPlatform(deps(), input({ accountId: datasetId() }), tokB);
      expect(b.status, `round ${round}`).toBe('active');
      // A's token lands now; the store cannot delete it again (a second removal that fails)
      if (round !== 1)
        store.before.remove = (ref) =>
          ref === a.ref() ? Promise.reject(new Error('store down')) : undefined;
      store.after.putAt = undefined;
      a.release();
      await expect(a.saveA, `round ${round}: A does not end connected`).rejects.toBeTruthy();
      const after = await rows();
      expect(
        live(after).map((r) => r.id),
        `round ${round}: B is the working connection`,
      ).toEqual([b.id]);
      const bRef = live(after)[0]?.secret_ref as string;
      expect(store.given.get(bRef), `round ${round}: B's token is whole`).toBe(tokB);
      expect(store.live.has(bRef)).toBe(true);
      if (round !== 1) {
        // the store holds A's token and some row names it, so a later run can find it
        expect(store.live.has(a.ref()), `round ${round}: the secret is still there`).toBe(true);
        expect((await named()).has(a.ref()), `round ${round}: and a row names it`).toBe(true);
      } else expect(store.live.has(a.ref()), 'removed again when it could be').toBe(false);
      // after the window the hourly run removes it, whatever happened
      store.heal();
      clock.advance(AD_CONNECTION_PENDING_MS + MINUTE);
      await cleanUpAdConnections(deps());
      expect(store.live, `round ${round}: only B's token is left`).toEqual(new Set([bRef]));
      expect(await named(), `round ${round}: and only B's row names one`).toEqual(new Set([bRef]));
    }
  });

  it('a putAt that takes longer than its deadline: the save gives up (nothing connected, the old one stays), the token lands late, and the hourly checks remove it, also when the store is down for the first of them', async () => {
    for (const storeDownFirst of [false, true]) {
      store = new SpyStore();
      await pg.query('delete from adresult.connection');
      const old = await connectAdPlatform(deps(), input(), token());
      const oldRef = (await rows())[0]?.secret_ref as string;
      // the deadline of one putAt is one minute of real time: the timer of exactly that length is made short, no other is touched
      const realSetTimeout = globalThis.setTimeout;
      globalThis.setTimeout = ((fn: () => void, ms?: number, ...rest: unknown[]) =>
        (realSetTimeout as (...a: unknown[]) => unknown)(
          fn,
          ms === AD_CONNECTION_STORE_DEADLINE_MS ? 20 : ms,
          ...rest,
        )) as typeof setTimeout;
      let a: Awaited<ReturnType<typeof heldSave>>;
      try {
        a = await heldSave();
        await expect(a.saveA, 'the save gives up at its deadline').rejects.toBeInstanceOf(
          AdConnectionNotStored,
        );
      } finally {
        globalThis.setTimeout = realSetTimeout;
      }
      expect(
        store.calls.remove,
        'the save tried to remove the secret when it gave up',
      ).toBeGreaterThanOrEqual(1);
      expect(
        live(await rows()).map((r) => r.id),
        'the old connection still works',
      ).toEqual([old.id]);
      expect(store.live, 'the late token has not landed yet').toEqual(new Set([oldRef]));
      a.release();
      await new Promise((r) => setTimeout(r, 50));
      expect(store.live.has(a.ref()), 'the token landed late').toBe(true);
      expect((await named()).has(a.ref()), 'and its pending row still names it').toBe(true);
      if (storeDownFirst)
        store.before.remove = (ref) =>
          ref === a.ref() ? Promise.reject(new Error('store down')) : undefined;
      clock.advance(AD_CONNECTION_PENDING_MS + MINUTE);
      if (storeDownFirst) {
        await expect(cleanUpAdConnections(deps())).rejects.toBeTruthy();
        expect(store.live.has(a.ref())).toBe(true);
        expect((await named()).has(a.ref()), 'still named: the next hour finds it').toBe(true);
        store.heal();
      }
      await cleanUpAdConnections(deps());
      expect(
        store.live,
        `storeDownFirst ${storeDownFirst}: only the working connection's token is left`,
      ).toEqual(new Set([oldRef]));
      expect(await named()).toEqual(new Set([oldRef]));
      expect(live(await rows()).map((r) => r.id)).toEqual([old.id]);
    }
  });

  it('the hourly clean-up and the offboarding step at the same moment, repeated: no token is left, no reference is named, and neither run fails on the other', async () => {
    for (let round = 0; round < 8; round++) {
      store = new SpyStore();
      await pg.query('delete from adresult.connection');
      const put = async (o: Parameters<typeof insertConnection>[2]) => {
        const row = await insertConnection(pg, tenantId(), o);
        if (row.secretRef) await store.putAt(tenantId(), row.secretRef as SecretRef, token());
      };
      await put({ platform: 'meta', purpose: 'results', status: 'active' });
      await put({ platform: 'meta', purpose: 'test', status: 'removed' });
      await put({ platform: 'google', purpose: 'results', status: 'removed' });
      await put({
        platform: 'meta',
        purpose: 'whatsapp',
        status: 'pending',
        createdAt: new Date(clock.now().getTime() - 2 * AD_CONNECTION_PENDING_MS),
      });
      const outcome = await Promise.allSettled([cleanUpAdConnections(deps()), endEveryAdConnection(deps())]);
      for (const o of outcome)
        expect(o.status, `round ${round}: ${o.status === 'rejected' ? String(o.reason) : ''}`).toBe(
          'fulfilled',
        );
      // each run may have left something for the other: one more of each ends it
      await endEveryAdConnection(deps());
      expect(store.live.size, `round ${round}: no token left`).toBe(0);
      expect(await named(), `round ${round}`).toEqual(new Set());
    }
  });
});

describe('removing a connection while a send is in the air', () => {
  it('a row being sent ends unknown with no lease; a waiting row that was tried ends unknown, one never tried ends not_sent; the others are as they were', async () => {
    await insertSetting(pg, tenantId(), { platform: 'meta', mode: 'live' });
    const c = await connectAdPlatform(deps(), input(), token());
    const lead1 = (await lead(t, clock, composeRuntime(t.db, clock).registry, W)).id;
    const at = (m: number) => new Date(clock.now().getTime() + m * MINUTE);
    const sending = await insertResult(pg, tenantId(), {
      inquiryId: lead1,
      target: 'Lead',
      state: 'sending',
      attempts: 1,
      firstAttemptAt: at(-1),
      requestId: 'req-synthetic-send',
      leaseUntil: at(5),
    });
    const tried = await insertResult(pg, tenantId(), {
      inquiryId: lead1,
      target: 'Contacted',
      state: 'waiting',
      attempts: 2,
      firstAttemptAt: at(-30),
      nextAttemptAt: at(10),
    });
    const fresh = await insertResult(pg, tenantId(), {
      inquiryId: lead1,
      target: 'Won',
      state: 'waiting',
      nextAttemptAt: at(10),
    });
    const done = await insertResult(pg, tenantId(), {
      inquiryId: lead1,
      target: 'Purchase',
      state: 'accepted',
      attempts: 1,
      firstAttemptAt: at(-60),
    });
    await t.db.withTenant(tenantId(), (tx) => removeAdConnection(ctx(tx), c.id));
    const st = async (id: string) =>
      (
        await pg.query(
          'select state, reason, lease_until, next_attempt_at, finished_at from adresult.ad_result where id = $1',
          [id],
        )
      ).rows[0];
    for (const [name, id] of [
      ['sending', sending],
      ['tried', tried],
    ] as const) {
      const r = await st(id);
      expect([r.state, r.reason], name).toEqual(['unknown', 'switched_off']);
      expect([r.lease_until, r.next_attempt_at], `${name}: no lease, nothing due`).toEqual([null, null]);
      expect(r.finished_at, name).not.toBeNull();
    }
    const f = await st(fresh);
    expect([f.state, f.reason, f.next_attempt_at]).toEqual(['not_sent', 'switched_off', null]);
    expect((await st(done)).state).toBe('accepted');
  });
});
