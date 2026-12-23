// M12-18: the published reference tells the truth about who can call what. A service client with every right a client can be
// given calls every published route of the real composed API: a partner route never refuses it for being a client, and a route
// marked "(staff only)" always does. So a new staff route in a partner section fails here until it is marked or left out.
import { afterAll, beforeAll, expect, it } from 'vitest';
import { uuidv7 } from '../src/platform/ids.ts';
import { CLIENT_FORBIDDEN_PERMISSIONS } from '../src/platform/policy/catalogue.ts';
import { isPublished, isStaffRoute, operationsOf, readContract } from '../tools/api-docs/surface.ts';
import {
  asClient,
  fillPath,
  operations,
  paramsOf,
  sample,
  startWorld,
  type World,
} from './support/contract-world.ts';

let w: World;
/** the clinic's own record for this path; without one (a slot reservation) an unknown id, which is a 404 and not a refusal */
const recordOf = (path: string): Record<string, string> => {
  try {
    return paramsOf(w.A, path);
  } catch {
    return {};
  }
};
beforeAll(async () => {
  w = await startWorld();
  // the world's client holds everything; a real one can never be given these
  await w.root.query(
    `delete from iam.role_permission
      where permission = any($1) and tenant_id = $2
        and role_id in (select role_id from iam.role_assignment where service_client_id is not null)`,
    [CLIENT_FORBIDDEN_PERMISSIONS, w.A.tenantId],
  );
}, 180_000);
afterAll(async () => w?.stop());

it('a client can call every published route, except the ones marked for staff', async () => {
  const published = operationsOf(readContract()).filter(isPublished);
  const last = (method: string) => (method === 'GET' ? 0 : method === 'DELETE' ? 2 : 1);
  published.sort((a, b) => last(a.method.toUpperCase()) - last(b.method.toUpperCase()));
  const wrong: string[] = [];
  let staff = 0;
  for (const { name, path } of published) {
    const o = operations.find((x) => x.name === name);
    if (!o) throw new Error(`${name} is not in the contract world`);
    const unknown = Object.fromEntries(
      [...path.matchAll(/\{(\w+)\}/g)].map((m) => [m[1] as string, uuidv7()]),
    );
    const body = o.body && JSON.stringify(sample(o.body, { currency: 'AED' }));
    const res = await fetch(`${w.base}${fillPath(path, { ...unknown, ...recordOf(path) })}`, {
      method: o.method,
      redirect: 'manual',
      headers: {
        ...asClient(w.A),
        'idempotency-key': uuidv7(),
        'if-match': '"1"',
        ...(body ? { 'content-type': 'application/json' } : {}),
      },
      ...(body ? { body } : {}),
    });
    await res.arrayBuffer();
    if (isStaffRoute(name)) staff++;
    const right = isStaffRoute(name)
      ? res.status === 403
      : ![401, 403].includes(res.status) && res.status < 500;
    if (!right) wrong.push(`${name}: ${res.status}`);
  }
  expect(wrong).toEqual([]);
  expect(staff).toBe(9);
  expect(published.length).toBeGreaterThan(150);
}, 120_000);
