// A stateful mock of the IP allow-list management API for the M9-09 screen spec. Synthetic addresses only (RFC 5737
// documentation ranges). It behaves like the contract the tests assume (see the header of settings-ip-restrictions.spec.ts):
// the server owns the lock-out rule, so a write that would leave the caller outside a non-empty list is a 409 `ip_lockout`
// unless it carries `acknowledge_lockout: true` (body on POST, query on DELETE). A screen that checks the caller's address
// itself before sending still passes: the tests never count the requests that carried no acknowledgement.
import { byMethod, type Sent, recordWrites } from '../fixtures';
import { fieldProblem } from './forms';
import { type Answer, json, refuse } from './synthetic';

export const PAGE = '/settings/account/ip-restrictions';
/** the address the (mocked) server sees the signed-in person at */
export const CALLER = '203.0.113.9';
export const OWN_RANGE = '203.0.113.0/24'; // contains CALLER
export const OTHER_RANGE = '198.51.100.0/24'; // does not
export const THIRD_RANGE = '192.0.2.0/24'; // does not

export interface Entry {
  id: string;
  cidr: string;
  label: string | null;
  created_at: string;
}

export const entryId = (n: number): string => `01900000-0000-7000-8000-e1${String(n).padStart(10, '0')}`;
export const entry = (n: number, cidr: string, label: string | null = null): Entry => ({
  id: entryId(n),
  cidr,
  label,
  created_at: '2030-01-01T00:00:00.000Z',
});

function v4(text: string): number {
  const p = text.split('.').map(Number);
  return (((p[0] ?? 0) << 24) | ((p[1] ?? 0) << 16) | ((p[2] ?? 0) << 8) | (p[3] ?? 0)) >>> 0;
}
export function contains(cidr: string, address: string): boolean {
  const [base = '', bits = '32'] = cidr.split('/');
  const mask = Number(bits) === 0 ? 0 : (0xffffffff << (32 - Number(bits))) >>> 0;
  return ((v4(base) & mask) >>> 0) === ((v4(address) & mask) >>> 0);
}
/** would the list leave the caller out? (an empty list is unrestricted, so never) */
export const excludesCaller = (list: Entry[]): boolean =>
  list.length > 0 && !list.some((e) => contains(e.cidr, CALLER));

const VALID = /^(\d{1,3}\.){3}\d{1,3}\/\d{1,2}$/;

export interface IpWorld {
  entries: Entry[];
  /** the collection route (GET list, POST add) and the item route (DELETE), for mockApi */
  collection: Answer & { sent: Sent[] };
  item: Answer & { sent: Sent[] };
  /** every DELETE's query string, in order */
  deleteQueries: string[];
  /** every POST body that carried the acknowledgement */
  acknowledgedPosts: () => Sent[];
  acknowledgedDeletes: () => string[];
  routes: Record<string, Answer>;
}

export function ipWorld(initial: Entry[] = []): IpWorld {
  const entries = [...initial];
  const deleteQueries: string[] = [];
  let next = 100;
  const collection = recordWrites(
    byMethod({
      GET: (route) => json({ data: entries, caller_ip: CALLER })(route),
      POST: async (route) => {
        const body = route.request().postDataJSON() as { cidr?: string; label?: string; acknowledge_lockout?: boolean };
        const cidr = (body.cidr ?? '').trim();
        if (!VALID.test(cidr)) return fieldProblem(400, [{ field: 'cidr', code: 'invalid' }])(route);
        const added = { ...entry(next++, cidr, body.label ?? null) };
        if (excludesCaller([...entries, added]) && body.acknowledge_lockout !== true)
          return refuse(409, 'ip_lockout', 'This list would lock you out.')(route);
        entries.push(added);
        return json(added, 201)(route);
      },
    }),
  );
  const item = recordWrites(
    byMethod({
      DELETE: async (route) => {
        const url = new URL(route.request().url());
        deleteQueries.push(url.search);
        const at = entries.findIndex((e) => url.pathname.endsWith(`/${e.id}`));
        if (at < 0) return refuse(404, 'not_found', 'Not found')(route);
        const after = entries.filter((_, i) => i !== at);
        if (excludesCaller(after) && url.searchParams.get('acknowledge_lockout') !== 'true')
          return refuse(409, 'ip_lockout', 'This list would lock you out.')(route);
        entries.splice(at, 1);
        return route.fulfill({ status: 204 });
      },
    }),
  );
  return {
    entries,
    collection,
    item,
    deleteQueries,
    acknowledgedPosts: () =>
      collection.sent.filter((s) => (s.body as { acknowledge_lockout?: boolean } | undefined)?.acknowledge_lockout === true),
    acknowledgedDeletes: () => deleteQueries.filter((q) => new URLSearchParams(q).get('acknowledge_lockout') === 'true'),
    routes: { '/v1/security/ip-allowlist': collection, '/v1/security/ip-allowlist/:id': item },
  };
}
