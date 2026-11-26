// M5-04 isolation audit, finding (a): a Page request whose work item can never run (dropped because the requester's
// Membership was removed, dead-lettered, gone) must not stay pending for ever with its token in the secret store. The
// hourly request sweep (`leadads.page_request_sweep`, pool b) and the request kind's dead-letter hook end it as failed
// `provider_failed` and delete the token unless a live connection holds it. Real PostgreSQL. Synthetic data only.
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { uuidv7 } from '../src/platform/ids.ts';
import { connectMetaPage } from '../src/platform/leadads/connection.ts';
import {
  createPageRequest,
  endRequestOfDeadItem,
  PAGE_REQUEST_STALE_MS,
  PAGE_REQUEST_SWEEP_INTERVAL_MS,
  PAGE_REQUEST_SWEEP_KIND,
  pageRequestKind,
  pageRequestSweepKind,
} from '../src/platform/leadads/requests.ts';
import { validateKind, WorkerPool } from '../src/platform/work/index.ts';
import { createTestDb, makeTenant, type TestDb } from './support/db.ts';
import { makePageRig, type PageRig } from './support/leadads-page-rig.ts';

type Tenant = Awaited<ReturnType<typeof makeTenant>>;

let t: TestDb;
let A: Tenant;
let B: Tenant;
let rig: PageRig;
let poolB: WorkerPool;
let pageSeq = 0;
const nextPage = () => `16950${String(++pageSeq).padStart(2, '0')}`;

beforeAll(async () => {
  t = await createTestDb();
  rig = makePageRig(t.db);
  rig.registerRequestKind();
  rig.registry.register(pageRequestSweepKind(rig.deps));
  // only pool b runs here: the request items (pool a) are left alone, as when no worker can run them
  poolB = new WorkerPool(t.db, rig.registry, rig.clock, {
    pool: 'b',
    workerId: 'w-request-sweep',
    concurrency: 4,
  });
  A = await makeTenant(t.db, 'Page Sweep A', 'AE');
  B = await makeTenant(t.db, 'Page Sweep B', 'IN');
}, 60_000);
afterAll(async () => {
  await t?.dispose();
});

const alive = (ref: string) =>
  rig.secrets.reveal(ref as never).then(
    () => true,
    () => false,
  );
async function tokenRef(): Promise<{ ref: string; pageId: string }> {
  const pageId = nextPage();
  const sim = rig.sim();
  sim.controls.addForm({ pageId, formId: `2${pageId}` });
  return { ref: (await rig.token(sim)).ref, pageId };
}
async function ask(tn: Tenant, ref: string, pageId: string): Promise<{ id: string; itemId: string }> {
  return t.db.withTenant(tn.tenantId, async (tx) => {
    const v = await createPageRequest(tx, rig.registry, rig.clock, {
      kind: 'connect',
      idempotencyKey: uuidv7(),
      correlationId: uuidv7(),
      secretRef: ref,
      pageId,
      pageName: 'Synthetic Sweep Page',
    });
    const r = await tx.db
      .selectFrom('inbound.meta_page_request')
      .select('work_item_id')
      .where('id', '=', v.id)
      .executeTakeFirstOrThrow();
    return { id: v.id, itemId: r.work_item_id as string };
  });
}
const request = (tn: Tenant, id: string) =>
  t.db.withTenant(tn.tenantId, (tx) =>
    tx.db
      .selectFrom('inbound.meta_page_request')
      .select(['status', 'error_code', 'secret_ref'])
      .where('id', '=', id)
      .executeTakeFirstOrThrow(),
  );
/** What the pool leaves when an item can no longer run: dropped (a removed Membership), dead, or gone. */
async function setItem(itemId: string, state: 'dropped' | 'dead' | 'done' | 'gone') {
  const raw = await t.raw('postgres');
  try {
    if (state === 'gone') await raw.query('delete from platform.work_item where id = $1', [itemId]);
    else await raw.query('update platform.work_item set state = $1 where id = $2', [state, itemId]);
  } finally {
    await raw.end();
  }
}
const sweeps = (tn: Tenant) =>
  t.db.withTenant(tn.tenantId, (tx) =>
    tx.db
      .selectFrom('platform.work_item')
      .select(['state', 'not_before'])
      .where('kind', '=', PAGE_REQUEST_SWEEP_KIND)
      .execute(),
  );
async function runPoolB() {
  for (let i = 0; i < 6; i++) if ((await poolB.runOnce()).length === 0) return;
}

describe('the kind', () => {
  it('declares every field, pool b, a lease longer than its timeout, a dead-letter owner', () => {
    const k = pageRequestSweepKind(rig.deps);
    expect(validateKind(k)).toEqual([]);
    expect(k.pool).toBe('b');
    expect(k.leaseMs).toBeGreaterThan(k.timeoutMs);
    expect(k.deadLetterOwner).toBeTruthy();
  });

  it('a request arms one sweep for its tenant, an interval from now (coalesced)', async () => {
    const tn = await makeTenant(t.db, 'Page Sweep Arm', 'AE');
    const a = await tokenRef();
    const b = await tokenRef();
    await ask(tn, a.ref, a.pageId);
    await ask(tn, b.ref, b.pageId);
    const s = await sweeps(tn);
    expect(s).toHaveLength(1);
    expect(new Date(s[0]?.not_before as unknown as string).getTime()).toBe(
      rig.clock.now().getTime() + PAGE_REQUEST_SWEEP_INTERVAL_MS,
    );
  });
});

describe('the sweep ends what can never run', () => {
  it('dropped, dead, finished and missing items: failed provider_failed, the token deleted; a young one and a ready one wait', async () => {
    const stale: { id: string; ref: string }[] = [];
    for (const state of ['dropped', 'dead', 'done', 'gone'] as const) {
      const tok = await tokenRef();
      const r = await ask(A, tok.ref, tok.pageId);
      await setItem(r.itemId, state);
      stale.push({ id: r.id, ref: tok.ref });
    }
    // still runnable: its item is ready (only pool a would run it); the sweep never touches it
    const readyTok = await tokenRef();
    const ready = await ask(A, readyTok.ref, readyTok.pageId);
    rig.clock.advance(PAGE_REQUEST_SWEEP_INTERVAL_MS - 10 * 60_000);
    // made 10 minutes before the sweep runs: younger than 30 minutes, its dropped item is not yet the sweep's
    const youngTok = await tokenRef();
    const young = await ask(A, youngTok.ref, youngTok.pageId);
    await setItem(young.itemId, 'dropped');
    rig.clock.advance(10 * 60_000 + 1);

    await runPoolB();
    for (const s of stale) {
      expect(await request(A, s.id)).toEqual({
        status: 'failed',
        error_code: 'provider_failed',
        secret_ref: null,
      });
      expect(await alive(s.ref)).toBe(false);
    }
    expect((await request(A, ready.id)).status).toBe('pending');
    expect(await alive(readyTok.ref)).toBe(true);
    expect((await request(A, young.id)).status).toBe('pending');
    expect(await alive(youngTok.ref)).toBe(true);
    expect(PAGE_REQUEST_STALE_MS).toBe(30 * 60_000);
    // requests are still pending: the sweep armed itself again
    expect((await sweeps(A)).filter((s) => s.state === 'ready')).toHaveLength(1);

    // an hour later the young one is the sweep's too
    rig.clock.advance(PAGE_REQUEST_SWEEP_INTERVAL_MS);
    await runPoolB();
    expect(await request(A, young.id)).toMatchObject({ status: 'failed', error_code: 'provider_failed' });
    expect(await alive(youngTok.ref)).toBe(false);
  });

  it('a token a live connection holds is kept when its request is ended', async () => {
    const tok = await tokenRef();
    // an earlier attempt connected the Page with this token, then its item died before the request was ended
    await connectMetaPage(rig.deps, A.tenantId, {
      secretRef: tok.ref,
      pageId: tok.pageId,
      pageName: 'Synthetic',
    });
    const r = await ask(A, tok.ref, tok.pageId);
    await setItem(r.itemId, 'dead');
    rig.clock.advance(PAGE_REQUEST_SWEEP_INTERVAL_MS + 1);
    await runPoolB();
    expect(await request(A, r.id)).toMatchObject({ status: 'failed', error_code: 'provider_failed' });
    expect(await alive(tok.ref)).toBe(true);
  });

  it("isolation: tenant B's sweep never ends tenant A's requests; A's own sweep does", async () => {
    const aTok = await tokenRef();
    const a = await ask(A, aTok.ref, aTok.pageId);
    await setItem(a.itemId, 'dropped');
    const bTok = await tokenRef();
    const b = await ask(B, bTok.ref, bTok.pageId);
    await setItem(b.itemId, 'dropped');
    // A's sweep is held back: only B's runs
    const raw = await t.raw('postgres');
    try {
      await raw.query(
        `update platform.work_item set not_before = not_before + interval '1 day'
          where kind = $1 and tenant_id = $2 and state = 'ready'`,
        [PAGE_REQUEST_SWEEP_KIND, A.tenantId],
      );
    } finally {
      await raw.end();
    }
    rig.clock.advance(PAGE_REQUEST_SWEEP_INTERVAL_MS + 1);
    await runPoolB();
    expect((await request(B, b.id)).status).toBe('failed');
    expect(await alive(bTok.ref)).toBe(false);
    expect((await request(A, a.id)).status).toBe('pending');
    expect(await alive(aTok.ref)).toBe(true);
    rig.clock.advance(24 * 3_600_000);
    await runPoolB();
    expect((await request(A, a.id)).status).toBe('failed');
  });
});

describe('the dead-letter hook ends the request at once', () => {
  it('in the item tenant only: another tenant changes nothing; the owner ends failed and the token goes', async () => {
    const tok = await tokenRef();
    const r = await ask(A, tok.ref, tok.pageId);
    expect(await endRequestOfDeadItem(rig.deps, B.tenantId, r.itemId)).toBe(false);
    expect((await request(A, r.id)).status).toBe('pending');
    expect(await alive(tok.ref)).toBe(true);
    expect(await endRequestOfDeadItem(rig.deps, A.tenantId, r.itemId)).toBe(true);
    expect(await request(A, r.id)).toEqual({
      status: 'failed',
      error_code: 'provider_failed',
      secret_ref: null,
    });
    expect(await alive(tok.ref)).toBe(false);
    // a second call (an ended request) does nothing
    expect(await endRequestOfDeadItem(rig.deps, A.tenantId, r.itemId)).toBe(false);
  });

  it('the kind declares the hook, and calling it ends the request', async () => {
    const tok = await tokenRef();
    const r = await ask(A, tok.ref, tok.pageId);
    const kind = pageRequestKind(rig.deps);
    expect(kind.onDeadLetter).toBeTypeOf('function');
    kind.onDeadLetter?.(
      {
        id: r.itemId,
        tenantId: A.tenantId,
        kind: kind.name,
        attempt: 3,
        orderingKey: null,
        dropAfter: null,
        notBefore: rig.clock.now(),
      },
      'timeout',
    );
    for (let i = 0; i < 50 && (await request(A, r.id)).status === 'pending'; i++)
      await new Promise((res) => setTimeout(res, 20));
    expect(await request(A, r.id)).toMatchObject({ status: 'failed', error_code: 'provider_failed' });
    expect(await alive(tok.ref)).toBe(false);
  });
});
