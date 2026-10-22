// Proof A1, API part (claude/14 section 2a; PADR-013, 019): another tenant's id answers exactly like an
// unknown id: same status, headers (apart from the date and the per-request correlation id) and body, and
// the same time within noise. Part of the A1 release gate.
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { uuidv7 } from '../../src/platform/ids.ts';
import { type ApiHarness, capture, makeSession, stable, startApi, withSession } from '../support/api.ts';
import { createTestDb, makeTenant, type TestDb } from '../support/db.ts';

let t: TestDb;
let api: ApiHarness;
let A: Awaited<ReturnType<typeof makeTenant>>;
let B: Awaited<ReturnType<typeof makeTenant>>;
let asA: { headers: Record<string, string> };

beforeAll(async () => {
  t = await createTestDb();
  api = await startApi(t.db);
  A = await makeTenant(t.db, 'Tenant A', 'AE');
  B = await makeTenant(t.db, 'Tenant B', 'IN');
  asA = withSession(await makeSession(t.db, A.tenantId, A.adminMembershipId as string, api.clock.now()));
});
afterAll(async () => {
  await api?.stop();
  await t?.dispose();
});

const location = (id: string) => `${api.base}/v1/locations/${id}`;

describe('A1 API: cross-tenant ids look unknown', () => {
  it("tenant B's Location id, an unknown id and a malformed id give byte-identical 404s to tenant A", async () => {
    const foreign = await capture(location(B.locationIds[0] as string), asA);
    const unknown = await capture(location(uuidv7()), asA);
    const malformed = await capture(location('not-an-id'), asA);
    expect(foreign.status).toBe(404);
    expect(stable(foreign)).toEqual(stable(unknown));
    expect(stable(malformed)).toEqual(stable(unknown));
    // nothing in the body echoes an id or names the other tenant
    expect(foreign.body).not.toContain(B.locationIds[0] as string);
    expect(foreign.body).not.toContain(B.tenantId);
  });

  it('the same id is readable by its own tenant (the control)', async () => {
    const own = await capture(location(A.locationIds[0] as string), asA);
    expect(own.status).toBe(200);
  });

  it("a list never contains another tenant's rows", async () => {
    const res = await capture(`${api.base}/v1/locations`, asA);
    expect(res.body).not.toContain(B.locationIds[0] as string);
  });

  it('the timing of a cross-tenant 404 matches an unknown id within noise', async () => {
    const time = async (url: string) => {
      const t0 = performance.now();
      await (await fetch(url, asA)).arrayBuffer();
      return performance.now() - t0;
    };
    const median = (xs: number[]) => [...xs].sort((a, b) => a - b)[Math.floor(xs.length / 2)] as number;
    const foreignUrl = location(B.locationIds[0] as string);
    const foreign: number[] = [];
    const unknown: number[] = [];
    for (let i = 0; i < 5; i++) await time(foreignUrl); // warm up
    for (let i = 0; i < 40; i++) {
      foreign.push(await time(foreignUrl));
      unknown.push(await time(location(uuidv7())));
    }
    // Both paths run the same single indexed select under row level security; a generous bound keeps this
    // from flaking while still catching a branch that does extra work (for example a second lookup).
    expect(Math.abs(median(foreign) - median(unknown))).toBeLessThan(5);
  });
});
