// M5-04: the work kind behind the Page admin requests (`leadads.page_request`, src/platform/leadads/requests.ts) on
// real PostgreSQL with the simulated Meta. The route handler stores the token, writes one request row and queues one
// work item in its tenant transaction (`createPageRequest`); the worker runs the command and ends the row `done` or
// `failed` with ONE fixed code, and the row never keeps the token or the secret reference once it ended.
// Synthetic data only.
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { sql } from '../src/platform/db/index.ts';
import { uuidv7 } from '../src/platform/ids.ts';
import { createPageRequest, PAGE_REQUEST_KIND, pageRequestKind } from '../src/platform/leadads/requests.ts';
import { validateKind, type WorkContext } from '../src/platform/work/index.ts';
import { createTestDb, makeTenant, type TestDb } from './support/db.ts';
import { counted, makePageRig, type PageRig, type Sim } from './support/leadads-page-rig.ts';

type Tenant = Awaited<ReturnType<typeof makeTenant>>;
type Kind = 'connect' | 'reconnect' | 'pause' | 'resume' | 'remove';

let t: TestDb;
let A: Tenant;
let B: Tenant;
let rig: PageRig;
let pageSeq = 0;
const nextPage = () => `16700${String(++pageSeq).padStart(2, '0')}`;

beforeAll(async () => {
  t = await createTestDb();
  rig = makePageRig(t.db);
  rig.registerRequestKind();
  A = await makeTenant(t.db, 'Page Requests A', 'AE');
  B = await makeTenant(t.db, 'Page Requests B', 'IN');
}, 60_000);
afterAll(async () => {
  await t?.dispose();
});

async function metaWith(pageId: string): Promise<{ sim: Sim; ref: string; value: string }> {
  const sim = rig.sim();
  sim.controls.addForm({ pageId, formId: `2${pageId}` });
  const { ref, value } = await rig.token(sim);
  return { sim, ref, value };
}

/** What a route handler does: one request row (pending) and one queued work item, in the caller's transaction. */
async function ask(
  tn: Tenant,
  a: { kind: Kind; connectionId?: string; secretRef?: string; pageId?: string; key?: string },
): Promise<string> {
  const view = await t.db.withTenant(tn.tenantId, (tx) =>
    createPageRequest(tx, rig.registry, rig.clock, {
      kind: a.kind,
      idempotencyKey: a.key ?? uuidv7(),
      correlationId: uuidv7(),
      ...(a.connectionId ? { connectionId: a.connectionId } : {}),
      ...(a.secretRef ? { secretRef: a.secretRef } : {}),
      ...(a.pageId ? { pageId: a.pageId, pageName: 'Synthetic Request Page' } : {}),
    }),
  );
  return view.id;
}
const row = (tn: Tenant, id: string) =>
  t.db.withTenant(tn.tenantId, (tx) =>
    tx.db
      .selectFrom('inbound.meta_page_request')
      .select([
        'status',
        'error_code',
        'connection_id',
        'secret_ref',
        'completed_at',
        'page_id',
        'work_item_id',
      ])
      .where('id', '=', id)
      .executeTakeFirstOrThrow(),
  );
const workFor = (tn: Tenant, requestId: string) =>
  t.db.withTenant(tn.tenantId, (tx) =>
    tx.db
      .selectFrom('platform.work_item')
      .select(['id', 'kind', 'ref_type', 'state', 'pool'])
      .where('ref_id', '=', requestId)
      .execute(),
  );
const alive = async (ref: string) =>
  rig.secrets.reveal(ref as never).then(
    () => true,
    () => false,
  );
async function connectedPage(tn: Tenant) {
  const pageId = nextPage();
  const meta = await metaWith(pageId);
  const id = await ask(tn, { kind: 'connect', secretRef: meta.ref, pageId });
  await rig.drain();
  const r = await row(tn, id);
  return { ...meta, pageId, requestId: id, connectionId: r.connection_id as string };
}
const connectionStatus = (tn: Tenant, id: string) =>
  t.db.withTenant(
    tn.tenantId,
    async (tx) =>
      await tx.db
        .selectFrom('inbound.meta_page_connection')
        .select(['status', 'secret_ref'])
        .where('id', '=', id)
        .executeTakeFirstOrThrow(),
  );

describe('the kind', () => {
  it('declares every field of a work kind, in pool a, with a lease longer than its timeout and a dead-letter owner', () => {
    const k = pageRequestKind(rig.deps);
    expect(k.name).toBe(PAGE_REQUEST_KIND);
    expect(PAGE_REQUEST_KIND).toBe('leadads.page_request');
    expect(validateKind(k)).toEqual([]);
    expect(k.pool).toBe('a');
    expect(k.leaseMs).toBeGreaterThan(k.timeoutMs);
    expect(k.deadLetterOwner).toBeTruthy();
  });

  it('a request is one row (pending) and one work item of this kind, pool a, referring to the request', async () => {
    const pageId = nextPage();
    const meta = await metaWith(pageId);
    const id = await ask(A, { kind: 'connect', secretRef: meta.ref, pageId });
    expect(await row(A, id)).toMatchObject({
      status: 'pending',
      error_code: null,
      connection_id: null,
      secret_ref: meta.ref,
      completed_at: null,
    });
    const items = await workFor(A, id);
    expect(items).toHaveLength(1);
    expect(items[0]).toMatchObject({
      kind: PAGE_REQUEST_KIND,
      ref_type: 'meta_page_request',
      pool: 'a',
      state: 'ready',
    });
    // the token itself is nowhere in the row or the item
    const text = JSON.stringify([await row(A, id), items]);
    expect(text).not.toContain(meta.value);
    await rig.drain();
  });
});

describe('connect', () => {
  it('running the work item connects the Page: done, the connection named, the secret reference cleared from the request, the token kept for the connection', async () => {
    const pageId = nextPage();
    const meta = await metaWith(pageId);
    const id = await ask(A, { kind: 'connect', secretRef: meta.ref, pageId });
    await rig.drain();
    const r = await row(A, id);
    expect(r).toMatchObject({ status: 'done', error_code: null, secret_ref: null, page_id: pageId });
    expect(r.completed_at).not.toBeNull();
    expect(r.connection_id).toMatch(/^[0-9a-f-]{36}$/);
    expect(await connectionStatus(A, r.connection_id as string)).toEqual({
      status: 'active',
      secret_ref: meta.ref,
    });
    expect(await alive(meta.ref)).toBe(true);
    expect(meta.sim.controls.isSubscribed(pageId)).toBe(true);
    expect((await workFor(A, id)).map((w) => w.state)).toEqual(['done']);
  });

  const refusals: [string, (s: Sim, p: string) => void, 'unknown' | undefined][] = [
    ['token_refused', (s) => s.controls.failAll('auth_failed'), undefined],
    ['no_lead_access', (s, p) => s.controls.revokeAccess(p), undefined],
    ['provider_failed', (s) => s.controls.failAll('unavailable'), undefined],
    ['page_unavailable', (_s, p) => void p, 'unknown'],
  ];
  it.each(refusals)(
    'a refused connect ends failed with the fixed code %s, no connection, the secret deleted',
    async (code, arrange, mode) => {
      const pageId = nextPage();
      const meta = await metaWith(pageId);
      // an unknown Page: this token's Meta does not know it
      const asked = mode === 'unknown' ? nextPage() : pageId;
      arrange(meta.sim, pageId);
      const id = await ask(A, { kind: 'connect', secretRef: meta.ref, pageId: asked });
      await rig.drain();
      expect(await row(A, id)).toMatchObject({
        status: 'failed',
        error_code: code,
        connection_id: null,
        secret_ref: null,
      });
      expect(await alive(meta.ref)).toBe(false);
      const connections = await t.db.withTenant(A.tenantId, (tx) =>
        tx.db
          .selectFrom('inbound.meta_page_connection')
          .select('page_id')
          .where('page_id', '=', asked)
          .execute(),
      );
      expect(connections).toEqual([]);
    },
  );

  it("a Page routed to another tenant ends failed page_unavailable, the same as an unknown Page; the other tenant's connection is untouched (A10 c)", async () => {
    const held = await connectedPage(A);
    // one Meta, a second token: the subscription belongs to the Page, so B's cleanup must not touch it
    const bCounted = counted(held.sim);
    const bMeta = await rig.token(bCounted.sim);
    const id = await ask(B, { kind: 'connect', secretRef: bMeta.ref, pageId: held.pageId });
    await rig.drain();
    expect(await row(B, id)).toMatchObject({
      status: 'failed',
      error_code: 'page_unavailable',
      secret_ref: null,
    });
    expect(await alive(bMeta.ref)).toBe(false);
    expect(bCounted.calls).toEqual({ subscribe: 0, unsubscribe: 0 });
    expect(await connectionStatus(A, held.connectionId)).toMatchObject({ status: 'active' });
    expect(await alive(held.ref)).toBe(true);
    expect(held.sim.controls.isSubscribed(held.pageId)).toBe(true);
  });
});

describe('pause, resume, reconnect, remove', () => {
  it('pause then resume flip the connection; both requests end done', async () => {
    const c = await connectedPage(A);
    const p = await ask(A, { kind: 'pause', connectionId: c.connectionId });
    await rig.drain();
    expect(await row(A, p)).toMatchObject({
      status: 'done',
      error_code: null,
      connection_id: c.connectionId,
    });
    expect((await connectionStatus(A, c.connectionId)).status).toBe('paused');
    const r = await ask(A, { kind: 'resume', connectionId: c.connectionId });
    await rig.drain();
    expect(await row(A, r)).toMatchObject({ status: 'done' });
    expect((await connectionStatus(A, c.connectionId)).status).toBe('active');
  });

  it('reconnect swaps the token: done, the new reference on the connection, the old secret gone, the request holds no reference', async () => {
    const c = await connectedPage(A);
    const next = await metaWith(c.pageId);
    const id = await ask(A, { kind: 'reconnect', connectionId: c.connectionId, secretRef: next.ref });
    await rig.drain();
    expect(await row(A, id)).toMatchObject({
      status: 'done',
      secret_ref: null,
      connection_id: c.connectionId,
    });
    expect((await connectionStatus(A, c.connectionId)).secret_ref).toBe(next.ref);
    expect(await alive(c.ref)).toBe(false);
    expect(await alive(next.ref)).toBe(true);
  });

  it('a reconnect with a bad token ends failed token_refused: nothing changed, the new secret deleted', async () => {
    const c = await connectedPage(A);
    const next = await metaWith(c.pageId);
    next.sim.controls.failAll('auth_failed');
    const id = await ask(A, { kind: 'reconnect', connectionId: c.connectionId, secretRef: next.ref });
    await rig.drain();
    expect(await row(A, id)).toMatchObject({
      status: 'failed',
      error_code: 'token_refused',
      secret_ref: null,
    });
    expect((await connectionStatus(A, c.connectionId)).secret_ref).toBe(c.ref);
    expect(await alive(c.ref)).toBe(true);
    expect(await alive(next.ref)).toBe(false);
  });

  it('remove ends done: unsubscribed, token deleted, status removed; a later request for the removed connection ends failed not_found and deletes its new secret', async () => {
    const c = await connectedPage(A);
    const id = await ask(A, { kind: 'remove', connectionId: c.connectionId });
    await rig.drain();
    expect(await row(A, id)).toMatchObject({ status: 'done' });
    expect((await connectionStatus(A, c.connectionId)).status).toBe('removed');
    expect(c.sim.controls.isSubscribed(c.pageId)).toBe(false);
    expect(await alive(c.ref)).toBe(false);

    const next = await metaWith(c.pageId);
    const again = await ask(A, { kind: 'reconnect', connectionId: c.connectionId, secretRef: next.ref });
    await rig.drain();
    expect(await row(A, again)).toMatchObject({
      status: 'failed',
      error_code: 'not_found',
      secret_ref: null,
    });
    expect(await alive(next.ref)).toBe(false);
    expect((await connectionStatus(A, c.connectionId)).status).toBe('removed');
  });

  it('a remove with a dead token still ends done: unsubscribe_unconfirmed, one alert', async () => {
    const c = await connectedPage(A);
    c.sim.controls.failAll('auth_failed');
    const alerts = rig.alerts.length;
    const id = await ask(A, { kind: 'remove', connectionId: c.connectionId });
    await rig.drain();
    expect(await row(A, id)).toMatchObject({ status: 'done', error_code: null });
    expect((await connectionStatus(A, c.connectionId)).status).toBe('unsubscribe_unconfirmed');
    expect(rig.alerts.slice(alerts)).toEqual([
      { event: 'leadads.unsubscribe_unconfirmed', connectionId: c.connectionId },
    ]);
  });
});

describe('isolation', () => {
  it("a request naming another tenant's connection cannot be written at all (the database refuses it); B's own request works", async () => {
    const a = await connectedPage(A);
    const b = await connectedPage(B);
    const before = await t.db.withTenant(B.tenantId, async (tx) =>
      Number(
        (await sql<{ n: string }>`select count(*)::text as n from inbound.meta_page_request`.execute(tx.db))
          .rows[0]?.n,
      ),
    );
    await expect(ask(B, { kind: 'pause', connectionId: a.connectionId })).rejects.toThrow(
      /foreign key|not.?found/i,
    );
    const after = await t.db.withTenant(B.tenantId, async (tx) =>
      Number(
        (await sql<{ n: string }>`select count(*)::text as n from inbound.meta_page_request`.execute(tx.db))
          .rows[0]?.n,
      ),
    );
    expect(after).toBe(before); // nothing was written, no work item queued for it
    expect((await connectionStatus(A, a.connectionId)).status).toBe('active');
    const own = await ask(B, { kind: 'pause', connectionId: b.connectionId });
    await rig.drain();
    expect(await row(B, own)).toMatchObject({ status: 'done' });
    expect((await connectionStatus(B, b.connectionId)).status).toBe('paused');
  });

  it("a work item whose request id belongs to another tenant is never run for it: dead, and the owner's request is untouched", async () => {
    const pageId = nextPage();
    const meta = await metaWith(pageId);
    const id = await ask(A, { kind: 'connect', secretRef: meta.ref, pageId });
    const kind = pageRequestKind(rig.deps);
    const ctx: WorkContext = {
      item: {
        id: uuidv7(),
        tenantId: B.tenantId,
        kind: PAGE_REQUEST_KIND,
        attempt: 1,
        orderingKey: `leadads_page:${id}`,
        dropAfter: null,
        notBefore: rig.clock.now(),
      },
      clock: rig.clock,
      signal: new AbortController().signal,
      stopping: new AbortController().signal,
      details: async () => ({
        refType: 'meta_page_request',
        refId: id,
        membershipId: null,
        correlationId: uuidv7(),
      }),
      inTenant: (fn) => t.db.withTenant(B.tenantId, fn),
      completeIn: async () => undefined,
      deliverIn: async (_tx, deliver) => {
        await deliver();
      },
      stillClaimedIn: async () => true,
      claimSeenIn: async () => true,
      heartbeat: async () => true,
    };
    const result = await kind.handler(ctx);
    expect(result.status).toBe('dead');
    expect(meta.sim.controls.calls()).toBe(0); // no call to Meta for a request of another tenant
    expect(await row(A, id)).toMatchObject({ status: 'pending' });
    await rig.drain(); // the real item for A still runs normally
    expect(await row(A, id)).toMatchObject({ status: 'done' });
  });
});

describe('no request stays pending', () => {
  it('an unexpected error is retried while attempts remain, and on the last attempt the request ends failed provider_failed with its secret deleted', async () => {
    const c = await connectedPage(A);
    const id = await ask(A, { kind: 'pause', connectionId: c.connectionId });
    // the connector fails for this run (a database outage): a Proxy over the database
    const broken = {
      ...rig.deps,
      db: new Proxy(t.db, {
        get: (target, p) =>
          p === 'withConnector'
            ? () => Promise.reject(new Error('synthetic database failure'))
            : Reflect.get(target, p, target),
      }) as typeof t.db,
    };
    const kind = pageRequestKind(broken);
    const attempt = (n: number): WorkContext => ({
      item: {
        id: uuidv7(),
        tenantId: A.tenantId,
        kind: PAGE_REQUEST_KIND,
        attempt: n,
        orderingKey: `leadads_page:${c.connectionId}`,
        dropAfter: null,
        notBefore: rig.clock.now(),
      },
      clock: rig.clock,
      signal: new AbortController().signal,
      stopping: new AbortController().signal,
      details: async () => ({
        refType: 'meta_page_request',
        refId: id,
        membershipId: null,
        correlationId: uuidv7(),
      }),
      inTenant: (fn) => t.db.withTenant(A.tenantId, fn),
      completeIn: async () => undefined,
      deliverIn: async (_tx, deliver) => {
        await deliver();
      },
      stillClaimedIn: async () => true,
      claimSeenIn: async () => true,
      heartbeat: async () => true,
    });
    await kind.handler(attempt(1));
    expect((await row(A, id)).status).toBe('pending'); // another attempt will come
    await kind.handler(attempt(kind.retry.maxAttempts));
    expect(await row(A, id)).toMatchObject({
      status: 'failed',
      error_code: 'provider_failed',
      secret_ref: null,
    });
    expect((await connectionStatus(A, c.connectionId)).status).toBe('active'); // the pause never happened
  });
});
