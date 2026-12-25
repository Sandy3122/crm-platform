// M16-08c part 1, criterion "a lead moved to another Location is no longer seen by people without access there"
// (plan: CHANGES AFTER THE PLAN CHECK point 3). Through the HTTP route `GET /v1/inquiries/:id`, with an automation that
// really moved the lead (production wiring, worker pool). A person without access at the new Location gets the same
// answer as for an id that never existed (404); a person with access there, and a tenant-wide one, see it. The same
// test proves the other side: before the move the person at the old Location sees it, so "404" is not "sees nothing".
// Isolation: another tenant's session gets 404 for this lead and 200 for its own.
//
// Not covered: the other lead routes (list, stage, history), which share the Location check of the same read.
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { buildPermissionCatalogue } from '../src/app/compose.ts';
import { registerInquiryRoutes } from '../src/modules/inquiry/index.ts';
import { uuidv7 } from '../src/platform/ids.ts';
import { type ApiHarness, capture, makeSession, stable, startApi, withSession } from './support/api.ts';
import { type Lab, P, startLab, step, steps, type World, world } from './support/workflow-lead.ts';

let lab: Lab;
let api: ApiHarness;
beforeAll(async () => {
  lab = await startLab();
  const permissions = buildPermissionCatalogue();
  api = await startApi(lab.t.db, lab.clock, {
    registry: lab.api.registry,
    permissions,
    configure: (server) => {
      registerInquiryRoutes(server.app, server.pipeline, {
        clock: lab.clock,
        registry: lab.api.registry,
        permissions,
        bus: lab.api.bus,
      } as never);
    },
  });
}, 180_000);
afterAll(async () => {
  await api?.stop();
  await lab?.dispose();
});

/** a session of a person who holds `inquiries.view` at one Location only, or tenant-wide */
async function session(w: World, locationId?: string): Promise<string> {
  const person = await w.member(locationId ? ['inquiries.view'] : [], locationId);
  return makeSession(
    lab.t.db,
    w.tenant.tenantId,
    person.id,
    api.clock.now(),
    locationId ? [] : ['inquiries.view'],
  );
}
const get = (cookie: string, id: string) =>
  capture(`${api.base}/v1/inquiries/${id}`, { ...withSession(cookie), redirect: 'manual' });
const status = async (cookie: string, id: string) => (await get(cookie, id)).status;

describe('a lead an automation moved to another Location', () => {
  it('is 404 (like an unknown id) for people without access at the new Location, and visible to people with access there and to tenant-wide readers', async () => {
    const w = await world(lab, 'scope');
    const atOld = await session(w, w.loc1);
    const atNew = await session(w, w.loc2);
    const wide = await session(w);
    await w.publish(w.admin, steps(step('s1', 'change_location', P.location(w.loc2))));
    const lead = await w.lead(); // created at the first Location; the automation moves it when the worker reads the event
    // before the move: the person at the old Location sees it, the one at the new Location does not
    expect(await status(atOld, lead)).toBe(200);
    expect(await status(atNew, lead)).toBe(404);
    await w.drain();
    expect((await w.row(lead)).location_id).toBe(w.loc2);
    // after: the other way round, at once
    expect(await status(atNew, lead)).toBe(200);
    expect(await status(wide, lead)).toBe(200);
    const hidden = await get(atOld, lead);
    expect(hidden.status).toBe(404);
    expect(stable(hidden)).toEqual(stable(await get(atOld, uuidv7()))); // the same answer as for an id that never existed
  });

  it("is 404 for another tenant's session, which still sees its own lead (200)", async () => {
    const a = await world(lab, 'scope-a');
    const b = await world(lab, 'scope-b');
    const wideA = await session(a);
    const wideB = await session(b);
    await a.publish(a.admin, steps(step('s1', 'change_location', P.location(a.loc2))));
    const leadA = await a.lead();
    const leadB = await b.lead();
    await a.drain();
    expect(await status(wideA, leadA)).toBe(200);
    expect(await status(wideB, leadA)).toBe(404);
    expect(await status(wideB, leadB)).toBe(200);
  });
});
