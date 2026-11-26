// M5-04: connecting, reconnecting, pausing and removing a Meta Page (src/platform/leadads/connection.ts) on real
// PostgreSQL, with the simulated Meta channel (no call leaves the machine). Synthetic data only.
//
// Criteria (TASKS-M5.md M5-04 and its design block):
//   * a second tenant connecting a routed Page is refused with the same answer as an unknown Page (A10 c);
//   * connect order: lead access first, then the claim (route + connection), then subscribe, sweep and question read; a
//     failure after the claim undoes everything;
//   * reconnect keeps the route and the connection and swaps the token; remove unsubscribes, deletes the token, ends the
//     sweep and the route stops routing; remove with a dead token still stops everything and alerts once;
//   * a removed connection stays removed; remove-then-connect makes a new route and COPIES the form maps;
//   * a paused connection and a suspended tenant still store leads; processing waits (A10 f).
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { listFieldMappings, setFieldMapping } from '../src/platform/inbound/form-map-store.ts';
import { resolveRoute, storeInboxEntry } from '../src/platform/inbound/index.ts';
import { INBOUND_SWEEP_KIND } from '../src/platform/inbound/sweep.ts';
import {
  connectMetaPage,
  createPageResolver,
  getMetaPage,
  listMetaPages,
  MetaPageError,
  reconnectMetaPage,
  removeMetaPage,
  setMetaPagePaused,
} from '../src/platform/leadads/connection.ts';
import { LeadAdsError, READ_FORM_QUESTIONS_KIND } from '../src/platform/leadads/index.ts';
import { createTestDb, makeTenant, type TestDb } from './support/db.ts';
import { lead } from './support/leadads-contract.ts';
import { counted, makePageRig, type PageRig, type Sim } from './support/leadads-page-rig.ts';

type Tenant = Awaited<ReturnType<typeof makeTenant>>;

let t: TestDb;
let A: Tenant;
let B: Tenant;
let rig: PageRig;
let pageSeq = 0;
const nextPage = () => `16400${String(++pageSeq).padStart(2, '0')}`;

beforeAll(async () => {
  t = await createTestDb();
  rig = makePageRig(t.db);
  A = await makeTenant(t.db, 'Page Connect A', 'AE');
  B = await makeTenant(t.db, 'Page Connect B', 'IN');
}, 60_000);
afterAll(async () => {
  await t?.dispose();
});

/** A Meta that knows this Page (with a form, so a lead access check has something to read), and a token for it. */
async function metaWith(pageId: string): Promise<{ sim: Sim; ref: string; value: string }> {
  const sim = rig.sim();
  sim.controls.addForm({ pageId, formId: `2${pageId}` });
  const { ref, value } = await rig.token(sim);
  return { sim, ref, value };
}
const request = (pageId: string, secretRef: string, over: Record<string, unknown> = {}) => ({
  secretRef,
  pageId,
  pageName: 'Synthetic Clinic Page',
  ...over,
});
const codeOf = async (p: Promise<unknown>): Promise<string> => {
  try {
    await p;
    return 'no error';
  } catch (e) {
    if (e instanceof MetaPageError) return e.code;
    throw e;
  }
};
const routesOf = (tn: Tenant) =>
  t.db.withTenant(tn.tenantId, (tx) =>
    tx.db.selectFrom('inbound.route').select(['id', 'external_id', 'status', 'system']).execute(),
  );
const connectionRows = (tn: Tenant) =>
  t.db.withTenant(tn.tenantId, (tx) =>
    tx.db.selectFrom('inbound.meta_page_connection').selectAll().execute(),
  );
const rowOf = async (tn: Tenant, id: string) =>
  (await connectionRows(tn)).find((r) => r.id === id) ?? Promise.reject(new Error('no such row'));
const itemsOf = (tn: Tenant, kind: string, routeId: string) =>
  t.db.withTenant(tn.tenantId, (tx) =>
    tx.db
      .selectFrom('platform.work_item')
      .select(['state', 'last_error_code'])
      .where('kind', '=', kind)
      .where('ref_id', '=', routeId)
      .execute(),
  );
const inboxOf = (tn: Tenant) =>
  t.db.withTenant(tn.tenantId, (tx) =>
    tx.db
      .selectFrom('inbound.inbox')
      .select('vendor_event_id')
      .where('system', '=', 'meta_leadgen')
      .execute(),
  );
const routed = (page: string) => t.db.withRouter((tx) => resolveRoute(tx, 'meta_leadgen', page));
const alive = async (ref: string) =>
  rig.secrets.reveal(ref as never).then(
    () => true,
    () => false,
  );

/** Connects a Page for a tenant with a healthy Meta; returns what later steps need. */
async function connected(tn: Tenant, pageId = nextPage()) {
  const meta = await metaWith(pageId);
  const view = await connectMetaPage(rig.deps, tn.tenantId, request(pageId, meta.ref));
  return { ...meta, pageId, view };
}

describe('connect: the happy path and what it leaves', () => {
  it('subscribes the Page, creates route and connection (Page id = route external id, connected_at = platform clock), queues the sweep and the question read', async () => {
    rig.clock.advance(7 * 60_000);
    const pageId = nextPage();
    const meta = await metaWith(pageId);
    const view = await connectMetaPage(
      rig.deps,
      A.tenantId,
      request(pageId, meta.ref, { defaultLocationId: A.locationIds[0] }),
    );

    expect(meta.sim.controls.isSubscribed(pageId)).toBe(true);
    expect(view).toMatchObject({
      pageId,
      pageName: 'Synthetic Clinic Page',
      status: 'active',
      health: 'ok',
      defaultLocationId: A.locationIds[0],
    });
    expect(view.connectedAt.getTime()).toBe(rig.clock.now().getTime());

    const route = (await routesOf(A)).find((r) => r.external_id === pageId);
    expect(route).toMatchObject({ system: 'meta_leadgen', status: 'active' });
    const row = await rowOf(A, view.id);
    expect(row.route_id).toBe(route?.id);
    expect(row.page_id).toBe(route?.external_id);
    expect(row.secret_ref).toBe(meta.ref);
    expect(new Date(row.connected_at as unknown as string).getTime()).toBe(rig.clock.now().getTime());
    expect(view.routeId).toBe(route?.id);

    // the hourly sweep and the read of the form's questions are queued for THIS route
    const routeId = route?.id as string;
    expect((await itemsOf(A, INBOUND_SWEEP_KIND, routeId)).map((i) => i.state)).toEqual(['ready']);
    expect((await itemsOf(A, READ_FORM_QUESTIONS_KIND, routeId)).map((i) => i.state)).toEqual(['ready']);

    // the secret store keeps the token under the connection's reference
    expect(await alive(meta.ref)).toBe(true);
    expect(await getMetaPage(t.db, A.tenantId, view.id)).toEqual(view);
    expect((await listMetaPages(t.db, A.tenantId)).map((p) => p.id)).toContain(view.id);
  });

  it('the view holds no token, no secret reference and no text from Meta', async () => {
    const c = await connected(A);
    const allowed = new Set([
      'id',
      'routeId',
      'pageId',
      'pageName',
      'status',
      'health',
      'defaultLocationId',
      'lastSuccessAt',
      'connectedAt',
    ]);
    for (const k of Object.keys(c.view)) expect(allowed.has(k), `unexpected field ${k}`).toBe(true);
    const text = JSON.stringify(c.view);
    expect(text).not.toContain(c.value);
    expect(text).not.toContain(c.ref);
    expect(text).not.toContain('sec_');
  });

  it("isolation: tenant B does not see tenant A's connection, and sees its own", async () => {
    const a = await connected(A);
    const b = await connected(B);
    expect((await listMetaPages(t.db, B.tenantId)).map((p) => p.id)).toContain(b.view.id);
    expect((await listMetaPages(t.db, B.tenantId)).map((p) => p.id)).not.toContain(a.view.id);
    expect((await listMetaPages(t.db, A.tenantId)).map((p) => p.id)).not.toContain(b.view.id);
    expect(await getMetaPage(t.db, B.tenantId, a.view.id)).toBeUndefined(); // answers like an unknown id
    expect(await getMetaPage(t.db, B.tenantId, b.view.id)).toEqual(b.view);
    expect(await getMetaPage(t.db, A.tenantId, '019a0000-0000-7000-8000-000000000000')).toBeUndefined();
  });
});

describe('connect: refusals leave nothing behind', () => {
  it('checks lead access first: a Page whose token has no lead access is no_lead_access, nothing stored, no route left, secret deleted', async () => {
    const pageId = nextPage();
    const meta = await metaWith(pageId);
    meta.sim.controls.revokeAccess(pageId);
    const routesBefore = (await routesOf(A)).length;
    const rowsBefore = (await connectionRows(A)).length;
    expect(await codeOf(connectMetaPage(rig.deps, A.tenantId, request(pageId, meta.ref)))).toBe(
      'no_lead_access',
    );
    expect((await routesOf(A)).length).toBe(routesBefore);
    expect((await connectionRows(A)).length).toBe(rowsBefore);
    expect(await routed(pageId)).toBeNull();
    expect(meta.sim.controls.isSubscribed(pageId)).toBe(false);
    expect(await alive(meta.ref)).toBe(false);
    expect(rig.secrets.live.has(meta.ref)).toBe(false);
  });

  it('an unknown Page, a Page routed to ANOTHER tenant and a Page this token cannot see give one code and one message (A10 c)', async () => {
    // tenant A holds a Page
    const held = await connected(A);
    const heldRoute = await routed(held.pageId);
    expect(heldRoute?.tenantId).toBe(A.tenantId);

    // (1) tenant B has a valid token for the SAME Page (at Meta the subscription belongs to the Page and the app, not to
    // the token: B's token goes to the same simulated Meta), and asks to connect it
    const bCounted = counted(held.sim);
    const bTok = await rig.token(bCounted.sim);
    const bMeta = { ref: bTok.ref };
    const other = await connectMetaPage(rig.deps, B.tenantId, request(held.pageId, bMeta.ref)).then(
      () => undefined,
      (e: unknown) => e as MetaPageError,
    );
    // (2) a Page that exists nowhere
    const unknownSim = rig.sim();
    const unknownTok = await rig.token(unknownSim);
    const unknown = await connectMetaPage(rig.deps, B.tenantId, request('1649999', unknownTok.ref)).then(
      () => undefined,
      (e: unknown) => e as MetaPageError,
    );
    // (3) a Page that exists, but not for this token
    const seenElsewhere = nextPage();
    const meta3 = rig.sim();
    meta3.controls.addForm({ pageId: nextPage(), formId: '2649998' }); // this token sees another Page only
    const tok3 = await rig.token(meta3);
    const invisible = await connectMetaPage(rig.deps, B.tenantId, request(seenElsewhere, tok3.ref)).then(
      () => undefined,
      (e: unknown) => e as MetaPageError,
    );

    for (const e of [other, unknown, invisible]) {
      expect(e, 'the connect must be refused').toBeInstanceOf(MetaPageError);
      expect(e?.code).toBe('page_unavailable');
    }
    expect(new Set([other?.message, unknown?.message, invisible?.message]).size).toBe(1);
    // never says whose it is
    expect(other?.message).not.toContain(A.tenantId);
    expect(other?.message).not.toContain(held.pageId);

    // the refusals cleaned up: B's secrets are gone, B has no route and no connection for them
    for (const ref of [bMeta.ref, unknownTok.ref, tok3.ref]) expect(await alive(ref)).toBe(false);
    expect((await routesOf(B)).map((r) => r.external_id)).not.toContain(held.pageId);
    // B's refused connect made no subscribe and no unsubscribe call: A's Page is still subscribed, by A's connection
    expect(bCounted.calls).toEqual({ subscribe: 0, unsubscribe: 0 });

    // tenant A's connection is untouched: still routed to A, still active, its token alive, still subscribed
    expect(await routed(held.pageId)).toEqual(heldRoute);
    expect(await getMetaPage(t.db, A.tenantId, held.view.id)).toMatchObject({ status: 'active' });
    expect(await alive(held.ref)).toBe(true);
    expect(held.sim.controls.isSubscribed(held.pageId)).toBe(true);
  });

  it('the same tenant connecting an active Page again is refused as page_unavailable and keeps the first connection', async () => {
    const first = await connected(A);
    const again = await metaWith(first.pageId);
    expect(await codeOf(connectMetaPage(rig.deps, A.tenantId, request(first.pageId, again.ref)))).toBe(
      'page_unavailable',
    );
    expect(await alive(again.ref)).toBe(false);
    expect(await alive(first.ref)).toBe(true);
    expect((await connectionRows(A)).filter((r) => r.page_id === first.pageId)).toHaveLength(1);
  });

  it('a refused token is token_refused and a provider outage is provider_failed; both delete the secret and store nothing', async () => {
    for (const [fail, code] of [
      ['auth_failed', 'token_refused'],
      ['unavailable', 'provider_failed'],
    ] as const) {
      const pageId = nextPage();
      const meta = await metaWith(pageId);
      meta.sim.controls.failAll(fail);
      const rows = (await connectionRows(A)).length;
      expect(await codeOf(connectMetaPage(rig.deps, A.tenantId, request(pageId, meta.ref)))).toBe(code);
      expect(await alive(meta.ref)).toBe(false);
      expect((await connectionRows(A)).length).toBe(rows);
      expect(await routed(pageId)).toBeNull();
    }
  });

  it('bad input is invalid_input before any call to Meta, and the secret is deleted', async () => {
    const pageId = nextPage();
    for (const bad of [
      { pageId: 'not-a-page-id' },
      { pageId: '' },
      { pageName: '' },
      { pageName: 'x'.repeat(201) },
      { defaultLocationId: 'not-a-uuid' },
    ]) {
      const meta = await metaWith(pageId);
      expect(await codeOf(connectMetaPage(rig.deps, A.tenantId, request(pageId, meta.ref, bad)))).toBe(
        'invalid_input',
      );
      expect(meta.sim.controls.calls()).toBe(0);
      expect(await alive(meta.ref)).toBe(false);
    }
    expect(await routed(pageId)).toBeNull();
  });

  it("a default Location of another tenant is refused and leaves nothing (a tenant's Location is the tenant's own)", async () => {
    const pageId = nextPage();
    const meta = await metaWith(pageId);
    const code = await codeOf(
      connectMetaPage(
        rig.deps,
        A.tenantId,
        request(pageId, meta.ref, { defaultLocationId: B.locationIds[0] }),
      ),
    );
    expect(['invalid_input', 'not_found']).toContain(code);
    expect(await routed(pageId)).toBeNull();
    expect(await alive(meta.ref)).toBe(false);
  });

  it('a subscribe that fails after the claim undoes everything: route disconnected, connection removed, secret deleted, the Page free again', async () => {
    const pageId = nextPage();
    const sim = rig.sim();
    sim.controls.addForm({ pageId, formId: `2${pageId}` });
    // only subscribePage fails: the lead access check before the claim passes
    const failing = {
      channel: {
        ...sim.channel,
        subscribePage: async () => {
          throw new LeadAdsError('unavailable');
        },
      },
      controls: sim.controls,
    };
    const { ref } = await rig.token(failing);
    expect(await codeOf(connectMetaPage(rig.deps, A.tenantId, request(pageId, ref)))).toBe('provider_failed');

    const route = (await routesOf(A)).find((r) => r.external_id === pageId);
    expect(route?.status).toBe('disconnected');
    const row = (await connectionRows(A)).find((r) => r.page_id === pageId);
    expect(row).toMatchObject({ status: 'removed' });
    expect(row?.removed_at).not.toBeNull();
    expect(await alive(ref)).toBe(false);
    expect(sim.controls.isSubscribed(pageId)).toBe(false);
    expect(await routed(pageId)).toBeNull();
    // no sweep was scheduled for the undone route
    expect(await itemsOf(A, INBOUND_SWEEP_KIND, route?.id as string)).toEqual([]);

    // and the same Page connects afterwards (the claim was released; a new route is made)
    const retry = await metaWith(pageId);
    const view = await connectMetaPage(rig.deps, A.tenantId, request(pageId, retry.ref));
    expect(view.status).toBe('active');
    expect(view.routeId).not.toBe(route?.id);
  });

  it('two tenants connecting the same Page at the same moment: exactly one wins, every time; the loser keeps nothing', async () => {
    for (let i = 0; i < 6; i++) {
      const pageId = nextPage();
      // one Meta, two tokens (the subscription belongs to the Page): the loser must not touch it
      const shared = rig.sim();
      shared.controls.addForm({ pageId, formId: `2${pageId}` });
      const ca = counted(shared);
      const cb = counted(shared);
      const ma = { ...(await rig.token(ca.sim)), calls: ca.calls };
      const mb = { ...(await rig.token(cb.sim)), calls: cb.calls };
      const results = await Promise.allSettled([
        connectMetaPage(rig.deps, A.tenantId, request(pageId, ma.ref)),
        connectMetaPage(rig.deps, B.tenantId, request(pageId, mb.ref)),
      ]);
      const won = results.filter((r) => r.status === 'fulfilled');
      const lost = results.filter((r) => r.status === 'rejected');
      expect(won, `round ${i}`).toHaveLength(1);
      expect(lost, `round ${i}`).toHaveLength(1);
      expect(((lost[0] as PromiseRejectedResult).reason as MetaPageError).code).toBe('page_unavailable');
      const winnerIsA = results[0]?.status === 'fulfilled';
      const [winMeta, loseMeta] = winnerIsA ? [ma, mb] : [mb, ma];
      expect(await alive(winMeta.ref)).toBe(true);
      expect(await alive(loseMeta.ref)).toBe(false);
      expect((await routed(pageId))?.tenantId).toBe(winnerIsA ? A.tenantId : B.tenantId);
      expect(shared.controls.isSubscribed(pageId)).toBe(true);
      expect(loseMeta.calls).toEqual({ subscribe: 0, unsubscribe: 0 });
      expect(winMeta.calls).toEqual({ subscribe: 1, unsubscribe: 0 });
    }
  });
});

describe('reconnect', () => {
  it('keeps the same route and the same connection, swaps the secret and deletes the old one', async () => {
    const c = await connected(A);
    const before = await rowOf(A, c.view.id);
    const next = await metaWith(c.pageId);
    const view = await reconnectMetaPage(rig.deps, A.tenantId, c.view.id, next.ref);
    expect(view.id).toBe(c.view.id);
    expect(view.routeId).toBe(c.view.routeId);
    expect(view.status).toBe('active');
    const after = await rowOf(A, c.view.id);
    expect(after.route_id).toBe(before.route_id);
    expect(after.secret_ref).toBe(next.ref);
    expect(await alive(c.ref)).toBe(false);
    expect(await alive(next.ref)).toBe(true);
    expect((await routed(c.pageId))?.routeId).toBe(c.view.routeId);
    expect((await connectionRows(A)).filter((r) => r.page_id === c.pageId)).toHaveLength(1);
  });

  it('a bad new token changes nothing: the old secret stays, the new one is deleted', async () => {
    const c = await connected(A);
    const before = await rowOf(A, c.view.id);
    // (1) a token Meta refuses
    const refusing = await metaWith(c.pageId);
    refusing.sim.controls.failAll('auth_failed');
    expect(await codeOf(reconnectMetaPage(rig.deps, A.tenantId, c.view.id, refusing.ref))).toBe(
      'token_refused',
    );
    // (2) a token with no lead access to this Page
    const noLeads = await metaWith(c.pageId);
    noLeads.sim.controls.revokeAccess(c.pageId);
    expect(await codeOf(reconnectMetaPage(rig.deps, A.tenantId, c.view.id, noLeads.ref))).toBe(
      'no_lead_access',
    );
    // (3) a token for another Page
    const other = await metaWith(nextPage());
    expect(await codeOf(reconnectMetaPage(rig.deps, A.tenantId, c.view.id, other.ref))).toBe(
      'page_unavailable',
    );
    const after = await rowOf(A, c.view.id);
    expect(after).toEqual(before);
    expect(await alive(c.ref)).toBe(true);
    for (const m of [refusing, noLeads, other]) expect(await alive(m.ref)).toBe(false);
  });

  it("another tenant's connection id is not_found; the caller's token is deleted; the owner's connection is untouched; B can reconnect its own", async () => {
    const a = await connected(A);
    const b = await connected(B);
    const probe = await metaWith(a.pageId);
    expect(await codeOf(reconnectMetaPage(rig.deps, B.tenantId, a.view.id, probe.ref))).toBe('not_found');
    expect(await alive(probe.ref)).toBe(false);
    expect((await rowOf(A, a.view.id)).secret_ref).toBe(a.ref);
    const own = await metaWith(b.pageId);
    expect((await reconnectMetaPage(rig.deps, B.tenantId, b.view.id, own.ref)).id).toBe(b.view.id);
  });
});

describe('pause and resume: the route keeps routing, leads are stored and wait', () => {
  it('pause flips the status, keeps the route active, stores a webhook entry, and the resolver refuses; resume undoes it', async () => {
    const c = await connected(A);
    const resolve = createPageResolver({ db: t.db, openChannel: rig.deps.openChannel });
    const arg = { tenantId: A.tenantId, routeId: c.view.routeId, pageExternalId: c.pageId };
    await expect(resolve(arg)).resolves.toBeDefined(); // active: resolves

    const paused = await setMetaPagePaused(rig.deps, A.tenantId, c.view.id, true);
    expect(paused.status).toBe('paused');
    expect((await rowOf(A, c.view.id)).status).toBe('paused');
    // the webhook still finds the route (a disconnected route would park the notification instead)
    expect(await routed(c.pageId)).toMatchObject({ tenantId: A.tenantId, routeId: c.view.routeId });
    const stored = await t.db.withTenant(A.tenantId, (tx) =>
      storeInboxEntry(tx, {
        routeId: c.view.routeId,
        system: 'meta_leadgen',
        vendorEventId: `evt-paused-${c.pageId}`,
        eventType: 'leadgen',
      }),
    );
    expect(stored.duplicate).toBe(false);
    // ... but nothing may read leads for it while paused
    await expect(resolve(arg)).rejects.toMatchObject({ code: 'auth_failed' });

    const resumed = await setMetaPagePaused(rig.deps, A.tenantId, c.view.id, false);
    expect(resumed.status).toBe('active');
    await expect(resolve(arg)).resolves.toBeDefined();
    // pausing never touched the token or Meta's subscription
    expect(await alive(c.ref)).toBe(true);
    expect(c.sim.controls.isSubscribed(c.pageId)).toBe(true);
  });

  it("another tenant's connection is not_found for pause and resume and is left as it was; B pauses its own", async () => {
    const a = await connected(A);
    const b = await connected(B);
    expect(await codeOf(setMetaPagePaused(rig.deps, B.tenantId, a.view.id, true))).toBe('not_found');
    expect(await codeOf(setMetaPagePaused(rig.deps, B.tenantId, a.view.id, false))).toBe('not_found');
    expect((await rowOf(A, a.view.id)).status).toBe('active');
    expect((await setMetaPagePaused(rig.deps, B.tenantId, b.view.id, true)).status).toBe('paused');
  });

  it('a removed connection cannot be paused or resumed', async () => {
    const c = await connected(A);
    await removeMetaPage(rig.deps, A.tenantId, c.view.id);
    expect(await codeOf(setMetaPagePaused(rig.deps, A.tenantId, c.view.id, true))).toBe('not_found');
    expect(await codeOf(setMetaPagePaused(rig.deps, A.tenantId, c.view.id, false))).toBe('not_found');
    expect((await rowOf(A, c.view.id)).status).toBe('removed');
  });
});

describe('remove', () => {
  it('unsubscribes, disconnects the route, deletes the token and ends the sweep; the route stops routing', async () => {
    const c = await connected(A);
    expect(c.sim.controls.isSubscribed(c.pageId)).toBe(true);
    const alertsBefore = rig.alerts.length;
    const view = await removeMetaPage(rig.deps, A.tenantId, c.view.id);

    expect(view.status).toBe('removed');
    expect(c.sim.controls.isSubscribed(c.pageId)).toBe(false);
    expect(await routed(c.pageId)).toBeNull(); // the webhook no longer routes it
    expect((await routesOf(A)).find((r) => r.id === c.view.routeId)?.status).toBe('disconnected');
    expect(await alive(c.ref)).toBe(false);
    const row = await rowOf(A, c.view.id);
    expect(row.status).toBe('removed');
    expect(row.removed_at).not.toBeNull();
    expect(new Date(row.removed_at as unknown as string).getTime()).toBe(rig.clock.now().getTime());
    expect(rig.alerts.length).toBe(alertsBefore); // a clean remove raises no alert
    expect((await listMetaPages(t.db, A.tenantId)).map((p) => p.id)).not.toContain(c.view.id);

    // the sweep ends: the queued item is dropped, nothing new is scheduled, and a lead made later is never swept
    c.sim.controls.addLead({ ...lead(`9${c.pageId}1`, `2${c.pageId}`, 0), createdAt: rig.clock.now() });
    const opened = rig.opened.length;
    await rig.drain();
    expect(await itemsOf(A, INBOUND_SWEEP_KIND, c.view.routeId)).toEqual([
      { state: 'dropped', last_error_code: 'route_not_sweepable' },
    ]);
    expect((await inboxOf(A)).map((i) => i.vendor_event_id)).not.toContain(`9${c.pageId}1`);
    expect(rig.opened.slice(opened)).not.toContain(c.ref); // no channel was opened for the removed Page's token
  });

  it('with a DEAD token: the route is still disconnected and the token deleted; status unsubscribe_unconfirmed with removed_at; one alert, ids only', async () => {
    const c = await connected(A);
    c.sim.controls.failAll('auth_failed'); // the token died: unsubscribe throws
    const alertsBefore = rig.alerts.length;
    const view = await removeMetaPage(rig.deps, A.tenantId, c.view.id);

    expect(view.status).toBe('unsubscribe_unconfirmed');
    expect(await routed(c.pageId)).toBeNull();
    expect((await routesOf(A)).find((r) => r.id === c.view.routeId)?.status).toBe('disconnected');
    expect(await alive(c.ref)).toBe(false);
    const row = await rowOf(A, c.view.id);
    expect(row.status).toBe('unsubscribe_unconfirmed');
    expect(row.removed_at).not.toBeNull();
    // Meta may still deliver: we did not manage to unsubscribe
    c.sim.controls.failAll(null);
    expect(c.sim.controls.isSubscribed(c.pageId)).toBe(true);

    const raised = rig.alerts.slice(alertsBefore);
    expect(raised).toEqual([{ event: 'leadads.unsubscribe_unconfirmed', connectionId: c.view.id }]);
    expect(JSON.stringify(raised)).not.toContain(c.value);
    expect(JSON.stringify(raised)).not.toContain(c.pageId); // ids of the connection only
  });

  it('a removed connection cannot be reconnected (not_found), nor one whose unsubscribe was not confirmed; the new token is deleted', async () => {
    const clean = await connected(A);
    await removeMetaPage(rig.deps, A.tenantId, clean.view.id);
    const dead = await connected(A);
    dead.sim.controls.failAll('auth_failed');
    await removeMetaPage(rig.deps, A.tenantId, dead.view.id);
    for (const c of [clean, dead]) {
      const next = await metaWith(c.pageId);
      expect(await codeOf(reconnectMetaPage(rig.deps, A.tenantId, c.view.id, next.ref))).toBe('not_found');
      expect(await alive(next.ref)).toBe(false);
      expect(['removed', 'unsubscribe_unconfirmed']).toContain((await rowOf(A, c.view.id)).status);
    }
    // the database says the same: a removed row cannot be switched back on, even by the setup role
    await expect(
      t.db.withConnector(A.tenantId, async (tx) => {
        await tx.db
          .updateTable('inbound.meta_page_connection')
          .set({ status: 'active', removed_at: null })
          .where('id', '=', clean.view.id)
          .execute();
      }),
    ).rejects.toThrow();
  });

  it("another tenant's connection id is not_found and nothing of the owner's changes; B removes its own", async () => {
    const a = await connected(A);
    const b = await connected(B);
    expect(await codeOf(removeMetaPage(rig.deps, B.tenantId, a.view.id))).toBe('not_found');
    expect((await rowOf(A, a.view.id)).status).toBe('active');
    expect(await alive(a.ref)).toBe(true);
    expect(a.sim.controls.isSubscribed(a.pageId)).toBe(true);
    expect((await routed(a.pageId))?.tenantId).toBe(A.tenantId);
    expect((await removeMetaPage(rig.deps, B.tenantId, b.view.id)).status).toBe('removed');
  });
});

describe('remove, then connect the same Page again', () => {
  const MAP = { kind: 'contact', field: 'full_name' } as const;
  const FORM = (pageId: string) => `2${pageId}`;

  async function withMaps(tn: Tenant, routeId: string, pageId: string) {
    await t.db.withTenant(tn.tenantId, async (tx) => {
      await setFieldMapping(tx, { routeId }, FORM(pageId), 'full_name', MAP, rig.clock.now());
      await setFieldMapping(tx, { routeId }, FORM(pageId), 'tooth_ache', { kind: 'ignore' }, rig.clock.now());
    });
  }
  const mapsOf = (tn: Tenant, routeId: string, pageId: string) =>
    t.db.withTenant(tn.tenantId, async (tx) =>
      (await listFieldMappings(tx, { routeId }, FORM(pageId))).map((m) => [m.fieldKey, m.target]),
    );

  it('makes a NEW route and COPIES the form maps of the old route to it; the old route and its maps stay', async () => {
    const c = await connected(A);
    await withMaps(A, c.view.routeId, c.pageId);
    await removeMetaPage(rig.deps, A.tenantId, c.view.id);

    const again = await metaWith(c.pageId);
    const view = await connectMetaPage(rig.deps, A.tenantId, request(c.pageId, again.ref));
    expect(view.status).toBe('active');
    expect(view.id).not.toBe(c.view.id);
    expect(view.routeId).not.toBe(c.view.routeId);
    expect((await routed(c.pageId))?.routeId).toBe(view.routeId);

    const expected = [
      ['full_name', { kind: 'contact', field: 'full_name' }],
      ['tooth_ache', { kind: 'ignore' }],
    ];
    expect(await mapsOf(A, view.routeId, c.pageId)).toEqual(expected);
    expect(await mapsOf(A, c.view.routeId, c.pageId)).toEqual(expected); // the old route keeps its own
    // a copy, not a shared row: changing one does not change the other
    await t.db.withTenant(A.tenantId, (tx) =>
      setFieldMapping(
        tx,
        { routeId: view.routeId },
        FORM(c.pageId),
        'full_name',
        { kind: 'ignore' },
        rig.clock.now(),
      ),
    );
    expect((await mapsOf(A, c.view.routeId, c.pageId)).find(([k]) => k === 'full_name')?.[1]).toEqual({
      kind: 'contact',
      field: 'full_name',
    });
  });

  it('after a remove with a dead token the same Page connects again with a new route and the maps are copied too', async () => {
    const c = await connected(A);
    await withMaps(A, c.view.routeId, c.pageId);
    c.sim.controls.failAll('auth_failed');
    await removeMetaPage(rig.deps, A.tenantId, c.view.id);
    const again = await metaWith(c.pageId);
    const view = await connectMetaPage(rig.deps, A.tenantId, request(c.pageId, again.ref));
    expect(view.routeId).not.toBe(c.view.routeId);
    expect((await mapsOf(A, view.routeId, c.pageId)).map(([k]) => k)).toEqual(['full_name', 'tooth_ache']);
  });

  it("isolation: another tenant connecting a Page that A removed gets a new route and NONE of A's maps; A's maps are untouched", async () => {
    const c = await connected(A);
    await withMaps(A, c.view.routeId, c.pageId);
    await removeMetaPage(rig.deps, A.tenantId, c.view.id);

    const bMeta = await metaWith(c.pageId);
    const view = await connectMetaPage(rig.deps, B.tenantId, request(c.pageId, bMeta.ref));
    expect((await routed(c.pageId))?.tenantId).toBe(B.tenantId);
    expect(await mapsOf(B, view.routeId, c.pageId)).toEqual([]);
    expect((await mapsOf(A, c.view.routeId, c.pageId)).length).toBe(2);
    // and B can use its own maps (so an empty answer above is not "cannot see")
    await t.db.withTenant(B.tenantId, (tx) =>
      setFieldMapping(tx, { routeId: view.routeId }, FORM(c.pageId), 'full_name', MAP, rig.clock.now()),
    );
    expect((await mapsOf(B, view.routeId, c.pageId)).length).toBe(1);
  });

  it('a Page with no earlier route copies nothing (and does not fail)', async () => {
    const c = await connected(A);
    expect(await mapsOf(A, c.view.routeId, c.pageId)).toEqual([]);
  });
});

describe('A10 (f) on a Meta Page: a suspended tenant still stores leads, processing waits', () => {
  // The platform proof (test/proofs/a10-pause-and-optout.test.ts) covers the webhook storing and the inbox processing
  // item being held on a bare route. This is the Meta-Page variant: a Page connected by the product command, its hourly
  // sweep held while the tenant is suspended, and its route still routing.
  const setState = async (tenantId: string, state: 'active' | 'suspended') => {
    const raw = await t.raw('postgres');
    try {
      await raw.query('update platform.tenant set state = $1, state_changed_at = now() where id = $2', [
        state,
        tenantId,
      ]);
    } finally {
      await raw.end();
    }
  };

  it('the route keeps routing and the inbox stores; the sweep is held until the pause ends, then it runs once', async () => {
    const tn = await makeTenant(t.db, 'Page Suspended', 'AE');
    const c = await connected(tn);
    c.sim.controls.addLead({ ...lead(`9${c.pageId}2`, `2${c.pageId}`, 0), createdAt: rig.clock.now() });
    await setState(tn.tenantId, 'suspended');
    try {
      expect(await routed(c.pageId)).toMatchObject({ tenantId: tn.tenantId });
      const stored = await t.db.withTenant(tn.tenantId, (tx) =>
        storeInboxEntry(tx, {
          routeId: c.view.routeId,
          system: 'meta_leadgen',
          vendorEventId: `evt-suspended-${c.pageId}`,
          eventType: 'leadgen',
        }),
      );
      expect(stored.duplicate).toBe(false);
      await rig.drain();
      expect((await itemsOf(tn, INBOUND_SWEEP_KIND, c.view.routeId)).map((i) => i.state)).toEqual(['ready']);
      expect((await inboxOf(tn)).map((i) => i.vendor_event_id)).not.toContain(`9${c.pageId}2`);
    } finally {
      await setState(tn.tenantId, 'active');
    }
    await rig.drain();
    expect((await inboxOf(tn)).map((i) => i.vendor_event_id)).toContain(`9${c.pageId}2`);
  });
});
