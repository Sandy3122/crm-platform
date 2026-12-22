// M5-04 open lows L1 to L3 (isolation audit): (L1) a connect whose item dies by timeout on its last attempt after the
// claim is undone by the dead-letter hook (unsubscribe, route disconnected, token deleted) before the request ends
// failed; a reconnect's dead item never removes its connection; a failing hook is said (ids and a code only).
// (L2) the connect's step-4 failure path keeps a token a live connection still holds (the undo could not be written).
// (L3) the request sweep's dead item re-arms a fresh sweep in its own tenant, and a failed re-arm is said.
// Real PostgreSQL, the simulated Meta. Synthetic data only.
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { Database } from '../src/platform/db/index.ts';
import { uuidv7 } from '../src/platform/ids.ts';
import {
  connectMetaPage,
  type MetaPageError,
  reconnectMetaPage,
} from '../src/platform/leadads/connection.ts';
import {
  createPageRequest,
  PAGE_REQUEST_SWEEP_KIND,
  type PageRequestKind,
  pageRequestKind,
  pageRequestSweepKind,
} from '../src/platform/leadads/requests.ts';
import type { Logger } from '../src/platform/log/index.ts';
import { type ClaimedItem, WorkerPool } from '../src/platform/work/index.ts';
import { createTestDb, makeTenant, type TestDb } from './support/db.ts';
import { makePageRig, type PageRig, type Sim } from './support/leadads-page-rig.ts';

type Tenant = Awaited<ReturnType<typeof makeTenant>>;
type Line = { level: string; code: string; ctx: unknown; fields: unknown };

let t: TestDb;
let A: Tenant;
let B: Tenant;
let rig: PageRig;
let pageSeq = 0;
const nextPage = () => `16970${String(++pageSeq).padStart(2, '0')}`;

/** A logger that keeps every line, to check what the hooks say (and that no token or Page id is in it). */
function capturingLogger(): { logger: Logger; lines: Line[] } {
  const lines: Line[] = [];
  const bound = (ctx: unknown) => ({
    debug: (code: string, fields?: unknown) => lines.push({ level: 'debug', code, ctx, fields }),
    info: (code: string, fields?: unknown) => lines.push({ level: 'info', code, ctx, fields }),
    warn: (code: string, fields?: unknown) => lines.push({ level: 'warn', code, ctx, fields }),
    error: (code: string, fields?: unknown) => lines.push({ level: 'error', code, ctx, fields }),
  });
  return { logger: { with: (ctx) => bound(ctx) } as Logger, lines };
}

beforeAll(async () => {
  t = await createTestDb();
  rig = makePageRig(t.db);
  rig.registerRequestKind();
  rig.registry.register(pageRequestSweepKind(rig.deps));
  A = await makeTenant(t.db, 'Page Lows A', 'AE');
  B = await makeTenant(t.db, 'Page Lows B', 'IN');
}, 60_000);
afterAll(async () => {
  await t?.dispose();
});

const alive = (r: PageRig, ref: string) =>
  r.secrets.reveal(ref as never).then(
    () => true,
    () => false,
  );
function metaFor(r: PageRig, pageId: string): Sim {
  const sim = r.sim();
  sim.controls.addForm({ pageId, formId: `2${pageId}` });
  return sim;
}
async function ask(
  r: PageRig,
  tn: Tenant,
  input: { kind: PageRequestKind; secretRef: string; pageId?: string; connectionId?: string },
): Promise<{ id: string; itemId: string }> {
  return t.db.withTenant(tn.tenantId, async (tx) => {
    const v = await createPageRequest(tx, r.registry, r.clock, {
      kind: input.kind,
      idempotencyKey: uuidv7(),
      correlationId: uuidv7(),
      secretRef: input.secretRef,
      ...(input.pageId !== undefined ? { pageId: input.pageId, pageName: 'Synthetic Lows Page' } : {}),
      ...(input.connectionId !== undefined ? { connectionId: input.connectionId } : {}),
    });
    const row = await tx.db
      .selectFrom('inbound.meta_page_request')
      .select('work_item_id')
      .where('id', '=', v.id)
      .executeTakeFirstOrThrow();
    return { id: v.id, itemId: row.work_item_id as string };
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
const connectionsOfPage = (tn: Tenant, pageId: string) =>
  t.db.withTenant(tn.tenantId, (tx) =>
    tx.db
      .selectFrom('inbound.meta_page_connection as c')
      .innerJoin('inbound.route as r', 'r.id', 'c.route_id')
      .select(['c.id', 'c.status', 'c.secret_ref', 'r.status as route_status'])
      .where('c.page_id', '=', pageId)
      .execute(),
  );
const connection = (tn: Tenant, id: string) =>
  t.db.withTenant(tn.tenantId, (tx) =>
    tx.db
      .selectFrom('inbound.meta_page_connection')
      .select(['status', 'secret_ref'])
      .where('id', '=', id)
      .executeTakeFirstOrThrow(),
  );
async function rawQuery(text: string, values: unknown[]): Promise<void> {
  const raw = await t.raw('postgres');
  try {
    await raw.query(text, values);
  } finally {
    await raw.end();
  }
}
async function until(check: () => Promise<boolean>, ms = 5_000): Promise<void> {
  const end = Date.now() + ms;
  while (!(await check()) && Date.now() < end) await new Promise((res) => setTimeout(res, 25));
}
const itemOf = (tn: Tenant, id: string, kind: string): ClaimedItem => ({
  id,
  tenantId: tn.tenantId,
  kind,
  attempt: 3,
  orderingKey: null,
  dropAfter: null,
  notBefore: rig.clock.now(),
});
/** A database whose every tenant transaction fails (a hook's own write cannot be made). */
const failingTenantDb = (db: Database): Database =>
  new Proxy(db, {
    get: (target, p) =>
      p === 'withTenant'
        ? () => Promise.reject(new Error('synthetic database failure'))
        : Reflect.get(target, p, target),
  }) as Database;

describe('L1: a connect whose item dies by timeout on its last attempt after the claim', () => {
  it('the hook undoes the claim (unsubscribed, route disconnected, token deleted), then the request ends failed; another tenant is untouched', async () => {
    // a rig of its own: the request kind with a short timeout, run by a real pool a
    const short = makePageRig(t.db);
    const timed = pageRequestKind(short.deps);
    short.registry.register({ ...timed, timeoutMs: 300, leaseMs: 10_000 });
    const poolA = new WorkerPool(t.db, short.registry, short.clock, {
      pool: 'a',
      workerId: 'w-page-lows-a',
      concurrency: 1,
    });

    // tenant B: a working connection and a pending request of its own, which must not change
    const bPage = nextPage();
    const bSim = metaFor(short, bPage);
    const bTok = await short.token(bSim);
    const bView = await connectMetaPage(short.deps, B.tenantId, {
      secretRef: bTok.ref,
      pageId: bPage,
      pageName: 'Synthetic Lows Page',
    });
    const bOther = await short.token(metaFor(short, nextPage()));
    const bReq = await ask(short, B, { kind: 'connect', secretRef: bOther.ref, pageId: nextPage() });
    await rawQuery(`update platform.work_item set not_before = not_before + interval '1 day' where id = $1`, [
      bReq.itemId,
    ]);

    // tenant A: the claim is made, then Meta's subscribe never answers: the item's time runs out
    const pageId = nextPage();
    const base = metaFor(short, pageId);
    const hanging: Sim = {
      controls: base.controls,
      channel: { ...base.channel, subscribePage: () => new Promise<void>(() => undefined) },
    };
    const { ref } = await short.token(hanging);
    const r = await ask(short, A, { kind: 'connect', secretRef: ref, pageId });
    // two attempts already failed: this run is the last one
    await rawQuery('update platform.work_item set failures = 2 where id = $1', [r.itemId]);

    await poolA.runOnce();
    await until(async () => (await request(A, r.id)).status !== 'pending');

    expect(await request(A, r.id)).toEqual({
      status: 'failed',
      error_code: 'provider_failed',
      secret_ref: null,
    });
    const conns = await connectionsOfPage(A, pageId);
    expect(conns).toHaveLength(1);
    expect(conns[0]).toMatchObject({ status: 'removed', route_status: 'disconnected' });
    expect(await alive(short, ref)).toBe(false);
    expect(base.controls.isSubscribed(pageId)).toBe(false);

    // tenant B: its connection, its token, its subscription and its pending request are as they were
    expect(await connection(B, bView.id)).toMatchObject({ status: 'active', secret_ref: bTok.ref });
    expect(await alive(short, bTok.ref)).toBe(true);
    expect(bSim.controls.isSubscribed(bPage)).toBe(true);
    expect((await request(B, bReq.id)).status).toBe('pending');
    expect(await alive(short, bOther.ref)).toBe(true);
  });

  it("the hook called with another tenant's id changes nothing", async () => {
    const pageId = nextPage();
    const sim = metaFor(rig, pageId);
    const { ref } = await rig.token(sim);
    const view = await connectMetaPage(rig.deps, A.tenantId, {
      secretRef: ref,
      pageId,
      pageName: 'Synthetic Lows Page',
    });
    const r = await ask(rig, A, { kind: 'connect', secretRef: ref, pageId });
    const kind = pageRequestKind(rig.deps);
    kind.onDeadLetter?.(itemOf(B, r.itemId, kind.name), 'timeout');
    await new Promise((res) => setTimeout(res, 300));
    expect((await request(A, r.id)).status).toBe('pending');
    expect(await connection(A, view.id)).toMatchObject({ status: 'active', secret_ref: ref });
    expect(await alive(rig, ref)).toBe(true);
    expect(sim.controls.isSubscribed(pageId)).toBe(true);
  });

  it('a reconnect whose item dies never removes its connection (the new token stays with it)', async () => {
    const pageId = nextPage();
    const sim = metaFor(rig, pageId);
    const first = await rig.token(sim);
    const view = await connectMetaPage(rig.deps, A.tenantId, {
      secretRef: first.ref,
      pageId,
      pageName: 'Synthetic Lows Page',
    });
    const second = await rig.token(sim);
    const r = await ask(rig, A, { kind: 'reconnect', secretRef: second.ref, connectionId: view.id });
    // the reconnect did its work (the token was swapped), then its item died before the request ended
    await reconnectMetaPage(rig.deps, A.tenantId, view.id, second.ref);
    const kind = pageRequestKind(rig.deps);
    kind.onDeadLetter?.(itemOf(A, r.itemId, kind.name), 'timeout');
    await until(async () => (await request(A, r.id)).status !== 'pending');
    expect(await request(A, r.id)).toMatchObject({ status: 'failed', error_code: 'provider_failed' });
    expect(await connection(A, view.id)).toMatchObject({ status: 'active', secret_ref: second.ref });
    expect(await alive(rig, second.ref)).toBe(true);
    expect(sim.controls.isSubscribed(pageId)).toBe(true);
  });

  it('a hook that cannot do its work says so on the operations log (ids and a code only)', async () => {
    const pageId = nextPage();
    const { ref, value } = await rig.token(metaFor(rig, pageId));
    const r = await ask(rig, A, { kind: 'connect', secretRef: ref, pageId });
    const { logger, lines } = capturingLogger();
    const kind = pageRequestKind({ ...rig.deps, db: failingTenantDb(t.db), logger });
    kind.onDeadLetter?.(itemOf(A, r.itemId, kind.name), 'timeout');
    await until(async () => lines.some((l) => l.level === 'warn'));
    const warned = lines.filter((l) => l.level === 'warn');
    expect(warned).toHaveLength(1);
    expect(warned[0]?.code).toBe('leadads.page_request_dead_letter_failed');
    expect(warned[0]?.fields).toEqual({ work_item_id: r.itemId, error_code: 'dead_letter_hook_failed' });
    expect(warned[0]?.ctx).toMatchObject({ tenantId: A.tenantId });
    const said = JSON.stringify(lines);
    expect(said).not.toContain(value);
    expect(said).not.toContain(ref);
    expect(said).not.toContain(pageId);
    expect(said).not.toContain('synthetic database failure');
  });
});

describe('L2: the connect step-4 failure keeps a token a live connection still holds', () => {
  const failingSubscribe = (sim: Sim): Sim => ({
    controls: sim.controls,
    channel: {
      ...sim.channel,
      subscribePage: async () => {
        throw new Error('synthetic');
      },
    },
  });

  it('release fails: the connection still holds the token, so it stays', async () => {
    const pageId = nextPage();
    const { ref } = await rig.token(failingSubscribe(metaFor(rig, pageId)));
    let connectorCalls = 0;
    // the claim (first connector transaction) works; the undo (second) cannot be written
    const db = new Proxy(t.db, {
      get: (target, p) =>
        p === 'withConnector'
          ? (...a: Parameters<typeof target.withConnector>) =>
              ++connectorCalls === 2 ? Promise.reject(new Error('synthetic')) : target.withConnector(...a)
          : p === 'withTenant'
            ? target.withTenant.bind(target)
            : Reflect.get(target, p, target),
    }) as Database;
    const code = await connectMetaPage({ ...rig.deps, db }, A.tenantId, {
      secretRef: ref,
      pageId,
      pageName: 'Synthetic Lows Page',
    }).then(
      () => 'no error',
      (e: unknown) => (e as MetaPageError).code,
    );
    expect(code).toBe('provider_failed');
    const conns = await connectionsOfPage(A, pageId);
    expect(conns).toHaveLength(1);
    expect(conns[0]).toMatchObject({ status: 'active', secret_ref: ref });
    expect(await alive(rig, ref)).toBe(true);
  });

  it('release works: no connection holds the token, so it is deleted', async () => {
    const pageId = nextPage();
    const { ref } = await rig.token(failingSubscribe(metaFor(rig, pageId)));
    const code = await connectMetaPage(rig.deps, A.tenantId, {
      secretRef: ref,
      pageId,
      pageName: 'Synthetic Lows Page',
    }).then(
      () => 'no error',
      (e: unknown) => (e as MetaPageError).code,
    );
    expect(code).toBe('provider_failed');
    const conns = await connectionsOfPage(A, pageId);
    expect(conns).toHaveLength(1);
    expect(conns[0]?.status).toBe('removed');
    expect(await alive(rig, ref)).toBe(false);
  });
});

describe('L3: a request sweep whose item dies re-arms a fresh sweep', () => {
  const sweeps = (tn: Tenant) =>
    t.db.withTenant(tn.tenantId, (tx) =>
      tx.db
        .selectFrom('platform.work_item')
        .select(['id', 'state'])
        .where('kind', '=', PAGE_REQUEST_SWEEP_KIND)
        .execute(),
    );

  it('declares the hook; a dead sweep item leaves a ready sweep in the same tenant and not in another', async () => {
    const C = await makeTenant(t.db, 'Page Lows C', 'AE');
    const D = await makeTenant(t.db, 'Page Lows D', 'IN');
    const pageId = nextPage();
    const { ref } = await rig.token(metaFor(rig, pageId));
    await ask(rig, C, { kind: 'connect', secretRef: ref, pageId });
    const armed = await sweeps(C);
    expect(armed).toHaveLength(1);
    const sweepId = armed[0]?.id as string;
    await rawQuery(`update platform.work_item set state = 'dead' where id = $1`, [sweepId]);

    const { logger, lines } = capturingLogger();
    const kind = pageRequestSweepKind({ ...rig.deps, logger });
    expect(kind.onDeadLetter).toBeTypeOf('function');
    kind.onDeadLetter?.(itemOf(C, sweepId, kind.name), 'timeout');
    await until(async () => (await sweeps(C)).some((s) => s.state === 'ready'));

    const after = await sweeps(C);
    expect(after.filter((s) => s.state === 'ready')).toHaveLength(1);
    expect(after.find((s) => s.state === 'ready')?.id).not.toBe(sweepId);
    expect(await sweeps(D)).toEqual([]);
    const said = lines.filter((l) => l.code === 'leadads.page_request_sweep_rearmed');
    expect(said).toHaveLength(1);
    expect(said[0]?.fields).toEqual({ work_item_id: sweepId, error_code: 'timeout' });
  });

  it('a re-arm that fails is said on the operations log (ids and a code only)', async () => {
    const C = await makeTenant(t.db, 'Page Lows E', 'AE');
    const { logger, lines } = capturingLogger();
    const kind = pageRequestSweepKind({ ...rig.deps, db: failingTenantDb(t.db), logger });
    const deadId = uuidv7();
    kind.onDeadLetter?.(itemOf(C, deadId, kind.name), 'timeout');
    await until(async () => lines.some((l) => l.code === 'leadads.page_request_sweep_rearm_failed'));
    const failed = lines.filter((l) => l.code === 'leadads.page_request_sweep_rearm_failed');
    expect(failed).toHaveLength(1);
    expect(failed[0]?.level).toBe('warn');
    expect(failed[0]?.fields).toEqual({ work_item_id: deadId, error_code: 'rearm_failed' });
    expect(JSON.stringify(lines)).not.toContain('synthetic database failure');
    expect(await sweeps(C)).toEqual([]);
  });
});
