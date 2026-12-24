// M5-04 isolation audit, finding (b) and low items 1 and 2: a connect that got past its claim and then stopped (a crash,
// a lost lease, a timeout, an error after the work was done) is FINISHED by the next attempt, idempotently, never left
// "done" without its subscription, sweep and question read; a timed-out attempt stops before the claim; an undo that
// cannot be written raises an alert; a reconnect repairs a Page whose sweep chain ended. Real PostgreSQL, the simulated
// Meta. Synthetic data only.
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { sql } from '../src/platform/db/index.ts';
import { uuidv7 } from '../src/platform/ids.ts';
import { connectRoute } from '../src/platform/inbound/index.ts';
import { endSweep, INBOUND_SWEEP_KIND } from '../src/platform/inbound/sweep.ts';
import {
  connectMetaPage,
  type MetaPageError,
  reconnectMetaPage,
  removeMetaPage,
} from '../src/platform/leadads/connection.ts';
import { READ_FORM_QUESTIONS_KIND } from '../src/platform/leadads/index.ts';
import { createPageRequest, PAGE_REQUEST_KIND, pageRequestKind } from '../src/platform/leadads/requests.ts';
import type { WorkContext } from '../src/platform/work/index.ts';
import { createTestDb, makeTenant, type TestDb } from './support/db.ts';
import { makePageRig, type PageRig, type Sim } from './support/leadads-page-rig.ts';

type Tenant = Awaited<ReturnType<typeof makeTenant>>;

let t: TestDb;
let A: Tenant;
let rig: PageRig;
let pageSeq = 0;
const nextPage = () => `16900${String(++pageSeq).padStart(2, '0')}`;

beforeAll(async () => {
  t = await createTestDb();
  rig = makePageRig(t.db);
  rig.registerRequestKind();
  A = await makeTenant(t.db, 'Page Reconcile A', 'AE');
}, 60_000);
afterAll(async () => {
  await t?.dispose();
});

/** A Meta that knows the Page; `pageSubscribed` answers false without calling Meta, so `failNext` hits the subscribe. */
function metaFor(pageId: string): Sim {
  const sim = rig.sim();
  sim.controls.addForm({ pageId, formId: `2${pageId}` });
  return {
    controls: sim.controls,
    channel: { ...sim.channel, pageSubscribed: async (p) => sim.controls.isSubscribed(p) },
  };
}
const alive = (ref: string) =>
  rig.secrets.reveal(ref as never).then(
    () => true,
    () => false,
  );
const ask = (tn: Tenant, secretRef: string, pageId: string) =>
  t.db.withTenant(
    tn.tenantId,
    async (tx) =>
      (
        await createPageRequest(tx, rig.registry, rig.clock, {
          kind: 'connect',
          idempotencyKey: uuidv7(),
          correlationId: uuidv7(),
          secretRef,
          pageId,
          pageName: 'Synthetic Reconcile Page',
        })
      ).id,
  );
const request = (tn: Tenant, id: string) =>
  t.db.withTenant(tn.tenantId, (tx) =>
    tx.db
      .selectFrom('inbound.meta_page_request')
      .select(['status', 'error_code', 'connection_id', 'secret_ref'])
      .where('id', '=', id)
      .executeTakeFirstOrThrow(),
  );
const items = (tn: Tenant, kind: string, routeId: string) =>
  t.db.withTenant(tn.tenantId, (tx) =>
    tx.db
      .selectFrom('platform.work_item')
      .select('state')
      .where('kind', '=', kind)
      .where('ref_id', '=', routeId)
      .execute(),
  );
const connection = (tn: Tenant, id: string) =>
  t.db.withTenant(tn.tenantId, (tx) =>
    tx.db
      .selectFrom('inbound.meta_page_connection')
      .select(['status', 'secret_ref', 'route_id'])
      .where('id', '=', id)
      .executeTakeFirstOrThrow(),
  );
/** What a crash right after the claim leaves: the route and an active connection holding the token, nothing else. */
async function claimOnly(tn: Tenant, pageId: string, ref: string) {
  return t.db.withConnector(tn.tenantId, async (tx) => {
    const routeId = await connectRoute(tx, 'meta_leadgen', pageId);
    const r = await sql<{
      id: string;
    }>`insert into inbound.meta_page_connection (route_id, page_id, page_name, secret_ref)
              values (${routeId}, ${pageId}, 'Synthetic Reconcile Page', ${ref}) returning id`.execute(tx.db);
    return { routeId, connectionId: r.rows[0]?.id as string };
  });
}
/** A context for one attempt of the request's item, as the pool would give it. */
function ctxFor(
  tn: Tenant,
  requestId: string,
  attempt: number,
  signal = new AbortController().signal,
): WorkContext {
  return {
    item: {
      id: uuidv7(),
      tenantId: tn.tenantId,
      kind: PAGE_REQUEST_KIND,
      attempt,
      orderingKey: `leadads_page:${requestId}`,
      dropAfter: null,
      notBefore: rig.clock.now(),
    },
    clock: rig.clock,
    signal,
    details: async () => ({
      refType: 'meta_page_request',
      refId: requestId,
      membershipId: null,
      correlationId: uuidv7(),
    }),
    inTenant: (fn) => t.db.withTenant(tn.tenantId, fn),
    completeIn: async () => undefined,
    deliverIn: async (_tx, deliver) => {
      await deliver();
    },
    stillClaimedIn: async () => true,
    claimSeenIn: async () => true,
    stopping: new AbortController().signal,
    heartbeat: async () => true,
  };
}

/** A connected Page and a request to give it a new token. */
async function reconnecting() {
  const pageId = nextPage();
  const sim = metaFor(pageId);
  const { ref } = await rig.token(sim);
  const view = await connectMetaPage(rig.deps, A.tenantId, { secretRef: ref, pageId, pageName: 'Synthetic' });
  const next = await rig.token(sim);
  const { id } = await t.db.withTenant(A.tenantId, (tx) =>
    createPageRequest(tx, rig.registry, rig.clock, {
      kind: 'reconnect',
      idempotencyKey: uuidv7(),
      correlationId: uuidv7(),
      secretRef: next.ref,
      connectionId: view.id,
    }),
  );
  return { pageId, sim, view, next, id };
}
/** A worker that stands still at this call to Meta while `then` happens. */
function during(call: 'checkLeadAccess' | 'subscribePage', then: () => Promise<void>): PageRig['deps'] {
  return {
    ...rig.deps,
    openChannel: (ref) => {
      const c = rig.deps.openChannel(ref);
      const late = async (pageId: string) => {
        await then();
        return c[call](pageId);
      };
      return { ...c, [call]: late };
    },
  };
}

describe('a connect that stopped after its claim is finished, not marked done half-made', () => {
  it('crash after the claim: the next run subscribes, schedules the sweep and the question read, then ends done', async () => {
    const pageId = nextPage();
    const sim = metaFor(pageId);
    const { ref } = await rig.token(sim);
    const id = await ask(A, ref, pageId);
    const claim = await claimOnly(A, pageId, ref);
    expect(sim.controls.isSubscribed(pageId)).toBe(false);

    // the first retry: Meta refuses the subscribe once; the request stays pending, the claim is kept
    sim.controls.failNext('unavailable');
    const first = await pageRequestKind(rig.deps).handler(ctxFor(A, id, 2));
    expect(first.status).toBe('retry');
    expect(await request(A, id)).toMatchObject({ status: 'pending' });
    expect((await connection(A, claim.connectionId)).status).toBe('active');
    expect(await alive(ref)).toBe(true);

    // the next one finishes it
    const second = await pageRequestKind(rig.deps).handler(ctxFor(A, id, 3));
    expect(second.status).toBe('done');
    expect(await request(A, id)).toMatchObject({
      status: 'done',
      error_code: null,
      connection_id: claim.connectionId,
      secret_ref: null,
    });
    expect(sim.controls.isSubscribed(pageId)).toBe(true);
    expect((await items(A, INBOUND_SWEEP_KIND, claim.routeId)).map((i) => i.state)).toEqual(['ready']);
    expect((await items(A, READ_FORM_QUESTIONS_KIND, claim.routeId)).map((i) => i.state)).toEqual(['ready']);
    expect(await alive(ref)).toBe(true);
  });

  it('finishing twice is harmless: one sweep chain, one question read', async () => {
    const pageId = nextPage();
    const sim = metaFor(pageId);
    const { ref } = await rig.token(sim);
    const claim = await claimOnly(A, pageId, ref);
    for (const _ of [1, 2]) {
      const id = await ask(A, ref, pageId);
      expect((await pageRequestKind(rig.deps).handler(ctxFor(A, id, 2))).status).toBe('done');
    }
    expect((await items(A, INBOUND_SWEEP_KIND, claim.routeId)).map((i) => i.state)).toEqual(['ready']);
    expect((await items(A, READ_FORM_QUESTIONS_KIND, claim.routeId)).map((i) => i.state)).toEqual(['ready']);
  });

  it('on the last attempt a claim that cannot be finished is undone: removed, token deleted, failed provider_failed', async () => {
    const pageId = nextPage();
    const sim = metaFor(pageId);
    const { ref } = await rig.token(sim);
    const id = await ask(A, ref, pageId);
    const claim = await claimOnly(A, pageId, ref);
    sim.controls.failAll('unavailable');
    const last = pageRequestKind(rig.deps);
    await last.handler(ctxFor(A, id, last.retry.maxAttempts));
    sim.controls.failAll(null);
    expect(await request(A, id)).toMatchObject({
      status: 'failed',
      error_code: 'provider_failed',
      secret_ref: null,
    });
    expect(['removed', 'unsubscribe_unconfirmed']).toContain(
      (await connection(A, claim.connectionId)).status,
    );
    expect(await alive(ref)).toBe(false);
  });

  it('an attempt that overlapped and won the claim: the refused run finishes that connection and keeps its token', async () => {
    const pageId = nextPage();
    const base = metaFor(pageId);
    let claimed: { connectionId: string; routeId: string } | undefined;
    let ref = '';
    // the other attempt claims the Page while this one checks lead access
    const racing: Sim = {
      controls: base.controls,
      channel: {
        ...base.channel,
        checkLeadAccess: async (p) => {
          claimed ??= await claimOnly(A, pageId, ref);
          return base.channel.checkLeadAccess(p);
        },
      },
    };
    ref = (await rig.token(racing)).ref;
    const id = await ask(A, ref, pageId);
    expect((await pageRequestKind(rig.deps).handler(ctxFor(A, id, 1))).status).toBe('done');
    expect(await request(A, id)).toMatchObject({ status: 'done', connection_id: claimed?.connectionId });
    expect(await alive(ref)).toBe(true);
    expect(base.controls.isSubscribed(pageId)).toBe(true);
  });

  it('an unexpected error after a successful connect (last attempt) records done with the connection, not failed', async () => {
    const pageId = nextPage();
    const sim = metaFor(pageId);
    const { ref } = await rig.token(sim);
    const id = await ask(A, ref, pageId);
    // the database fails on the read of the view at the very end of the connect (after the claim, the second look at the tenant and the tenant step)
    let claimed = false;
    let afterClaim = 0;
    const db = new Proxy(t.db, {
      get: (target, p) => {
        if (p === 'withConnector')
          return (...a: Parameters<typeof target.withConnector>) => {
            claimed = true;
            return target.withConnector(...a);
          };
        if (p === 'withTenant')
          return (...a: Parameters<typeof target.withTenant>) =>
            claimed && ++afterClaim === 3
              ? Promise.reject(new Error('synthetic database failure'))
              : target.withTenant(...a);
        return Reflect.get(target, p, target);
      },
    }) as typeof t.db;
    const kind = pageRequestKind({ ...rig.deps, db });
    await kind.handler(ctxFor(A, id, kind.retry.maxAttempts));
    const r = await request(A, id);
    expect(r).toMatchObject({ status: 'done', error_code: null });
    expect((await connection(A, r.connection_id as string)).status).toBe('active');
    expect(await alive(ref)).toBe(true);
  });
});

describe('a timed-out attempt stops (ctx.signal)', () => {
  it('aborted before the claim: nothing claimed, the token kept, the request pending; the next attempt connects', async () => {
    const pageId = nextPage();
    const sim = metaFor(pageId);
    const { ref } = await rig.token(sim);
    const id = await ask(A, ref, pageId);
    const ac = new AbortController();
    // the item's time runs out while Meta is asked
    const slow: Sim = {
      controls: sim.controls,
      channel: {
        ...sim.channel,
        checkLeadAccess: async (p) => {
          ac.abort(new Error('timeout'));
          return sim.channel.checkLeadAccess(p);
        },
      },
    };
    rig.byToken.set(await rig.secrets.reveal(ref as never), slow);
    const out = await pageRequestKind(rig.deps).handler(ctxFor(A, id, 1, ac.signal));
    expect(out.status).toBe('retry');
    expect(await request(A, id)).toMatchObject({ status: 'pending' });
    expect(await alive(ref)).toBe(true);
    const routes = await t.db.withTenant(A.tenantId, (tx) =>
      tx.db.selectFrom('inbound.route').select('id').where('external_id', '=', pageId).execute(),
    );
    expect(routes).toEqual([]);

    rig.byToken.set(await rig.secrets.reveal(ref as never), sim);
    expect((await pageRequestKind(rig.deps).handler(ctxFor(A, id, 2))).status).toBe('done');
    expect(await request(A, id)).toMatchObject({ status: 'done' });
    expect(sim.controls.isSubscribed(pageId)).toBe(true);
  });
});

describe('low items', () => {
  it('an undo that cannot be written raises leadads.release_failed (ids only)', async () => {
    const pageId = nextPage();
    const sim = rig.sim();
    sim.controls.addForm({ pageId, formId: `2${pageId}` });
    const failing: Sim = {
      controls: sim.controls,
      channel: {
        ...sim.channel,
        subscribePage: async () => {
          throw new Error('synthetic');
        },
      },
    };
    const { ref, value } = await rig.token(failing);
    let connectorCalls = 0;
    const db = new Proxy(t.db, {
      get: (target, p) =>
        p === 'withConnector'
          ? (...a: Parameters<typeof target.withConnector>) =>
              ++connectorCalls === 2 ? Promise.reject(new Error('synthetic')) : target.withConnector(...a)
          : p === 'withTenant'
            ? target.withTenant.bind(target)
            : Reflect.get(target, p, target),
    }) as typeof t.db;
    const before = rig.alerts.length;
    const code = await connectMetaPage({ ...rig.deps, db }, A.tenantId, {
      secretRef: ref,
      pageId,
      pageName: 'Synthetic Reconcile Page',
    }).then(
      () => 'no error',
      (e: unknown) => (e as MetaPageError).code,
    );
    expect(code).toBe('provider_failed');
    const raised = rig.alerts.slice(before);
    expect(raised).toHaveLength(1);
    expect(raised[0]?.event).toBe('leadads.release_failed');
    expect(JSON.stringify(raised)).not.toContain(value);
    expect(JSON.stringify(raised)).not.toContain(pageId);
  });

  it('a reconnect schedules the sweep of a Page whose chain ended', async () => {
    const pageId = nextPage();
    const sim = metaFor(pageId);
    const { ref } = await rig.token(sim);
    const view = await connectMetaPage(rig.deps, A.tenantId, {
      secretRef: ref,
      pageId,
      pageName: 'Synthetic',
    });
    await t.db.withTenant(A.tenantId, (tx) => endSweep(tx, rig.clock, view.routeId));
    expect((await items(A, INBOUND_SWEEP_KIND, view.routeId)).map((i) => i.state)).toEqual(['dropped']);
    const next = await rig.token(sim);
    await reconnectMetaPage(rig.deps, A.tenantId, view.id, next.ref);
    expect((await items(A, INBOUND_SWEEP_KIND, view.routeId)).map((i) => i.state).sort()).toEqual([
      'dropped',
      'ready',
    ]);
    // and a second reconnect does not start a second chain
    const again = await rig.token(sim);
    await reconnectMetaPage(rig.deps, A.tenantId, view.id, again.ref);
    expect(
      (await items(A, INBOUND_SWEEP_KIND, view.routeId)).filter((i) => i.state === 'ready'),
    ).toHaveLength(1);
  });

  it('a reconnect that saved its token and died, then meets a short fault at Meta: the connection keeps that token', async () => {
    const { sim, view, next, id } = await reconnecting();
    // the first attempt did all its work; the process died before it could end the request
    await reconnectMetaPage(rig.deps, A.tenantId, view.id, next.ref);
    expect((await connection(A, view.id)).secret_ref).toBe(next.ref);
    expect(await request(A, id)).toMatchObject({ status: 'pending' });

    sim.controls.failNext('unavailable');
    await pageRequestKind(rig.deps).handler(ctxFor(A, id, 2));
    expect((await connection(A, view.id)).secret_ref).toBe(next.ref);
    expect(await alive(next.ref)).toBe(true); // without it nobody reads the leads of this Page
  });

  it('a reconnect that lost its work while it was at Meta never puts its older token over a newer one', async () => {
    const { sim, view, next, id } = await reconnecting();
    const newer = await rig.token(sim);
    let mine = true;
    const handler = pageRequestKind(
      during('subscribePage', async () => {
        mine = false; // it stood still too long: other workers ended its request and ran the next reconnect
        await reconnectMetaPage(rig.deps, A.tenantId, view.id, newer.ref);
      }),
    ).handler;
    await handler({ ...ctxFor(A, id, 1), stillClaimedIn: async () => mine, claimSeenIn: async () => mine });
    expect((await connection(A, view.id)).secret_ref).toBe(newer.ref);
    expect(await alive(newer.ref)).toBe(true);
    expect(await alive(next.ref)).toBe(true); // the worker that has the request now decides about it
  });

  it('a newer token saved right before the save of an older reconnect stays, and the older token goes', async () => {
    const { sim, view, next, id } = await reconnecting();
    const newer = await rig.token(sim);
    let saves = 0;
    // the last question is answered already: only the save itself can notice
    const db = new Proxy(t.db, {
      get: (target, p) => {
        const v = Reflect.get(target, p, target);
        if (p !== 'withConnector') return typeof v === 'function' ? v.bind(target) : v;
        return async (...a: Parameters<typeof t.db.withConnector>) => {
          if (++saves === 1) await reconnectMetaPage(rig.deps, A.tenantId, view.id, newer.ref);
          return target.withConnector(...a);
        };
      },
    }) as typeof t.db;
    await pageRequestKind({ ...rig.deps, db }).handler(ctxFor(A, id, 1));
    expect((await connection(A, view.id)).secret_ref).toBe(newer.ref);
    expect(await alive(newer.ref)).toBe(true);
    expect(await alive(next.ref)).toBe(false);
    expect(await request(A, id)).toMatchObject({ status: 'failed', error_code: 'provider_failed' });
  });

  it.each([
    ['checkLeadAccess', 'before Meta is told: not subscribed, not saved', 0],
    ['subscribePage', 'while Meta is told: not saved', 1],
  ] as const)('a clinic suspended during %s of a reconnect, %s', async (at, _what, subscribes) => {
    const { view, next, id } = await reconnecting();
    const old = (await connection(A, view.id)).secret_ref;
    const root = await t.raw('postgres');
    const state = (s: string) =>
      root.query('update platform.tenant set state = $2 where id = $1', [A.tenantId, s]);
    let told = 0;
    const deps = during(at, async () => {
      await state('suspended');
    });
    try {
      await pageRequestKind({
        ...deps,
        openChannel: (ref) => {
          const c = deps.openChannel(ref);
          return {
            ...c,
            subscribePage: async (p) => {
              told++;
              return c.subscribePage(p);
            },
          };
        },
      }).handler(ctxFor(A, id, 1));
    } finally {
      await state('active');
      await root.end();
    }
    expect(told).toBe(subscribes);
    expect((await connection(A, view.id)).secret_ref).toBe(old);
    expect(await alive(old as string)).toBe(true);
    expect(await alive(next.ref)).toBe(false);
    expect(await request(A, id)).toMatchObject({ status: 'failed', error_code: 'provider_failed' });
  });

  it.each(['checkLeadAccess', 'subscribePage'] as const)(
    'a Page removed during %s of a reconnect: not subscribed again, or it is said that it is',
    async (at) => {
      const { sim, pageId, view, next, id } = await reconnecting();
      const before = rig.alerts.length;
      await pageRequestKind(
        during(at, async () => {
          await removeMetaPage(rig.deps, A.tenantId, view.id);
        }),
      ).handler(ctxFor(A, id, 1));
      expect(await request(A, id)).toMatchObject({ status: 'failed', error_code: 'not_found' });
      expect(await alive(next.ref)).toBe(false);
      expect(sim.controls.isSubscribed(pageId)).toBe(at === 'subscribePage');
      expect(rig.alerts.slice(before)).toEqual(
        at === 'subscribePage' ? [{ event: 'leadads.unsubscribe_unconfirmed', connectionId: view.id }] : [],
      );
    },
  );
});
