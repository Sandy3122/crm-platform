import { describe, expect, it } from 'vitest';
import { cacheKey, tenantPrefix } from '../src/platform/cache/index.ts';
import { uuidv7 } from '../src/platform/ids.ts';
import { Grants } from '../src/platform/policy/index.ts';

const T1 = uuidv7();
const T2 = uuidv7();
const manager = new Grants([{ permission: 'revenue.view', scope: { type: 'tenant' } }]);
const desk = new Grants([{ permission: 'locations.view', scope: { type: 'tenant' } }]);

describe('cache keys', () => {
  it('cannot be built without a tenant, or with a bad namespace', () => {
    expect(() => cacheKey({ tenantId: '', namespace: 'x.y', scope: manager })).toThrow(/tenant/);
    expect(() => cacheKey({ tenantId: 'not-a-uuid', namespace: 'x.y', scope: manager })).toThrow();
    expect(() => cacheKey({ tenantId: T1, namespace: 'Has Space', scope: manager })).toThrow(/namespace/);
  });
  it('differs by tenant and by scope: a manager result is not served to the desk', () => {
    const base = { namespace: 'reporting.rollup', parts: { period: '2026-10' } };
    const a = cacheKey({ tenantId: T1, scope: manager, ...base });
    expect(cacheKey({ tenantId: T2, scope: manager, ...base })).not.toBe(a);
    expect(cacheKey({ tenantId: T1, scope: desk, ...base })).not.toBe(a);
    expect(cacheKey({ tenantId: T1, scope: manager, ...base })).toBe(a);
  });
  it('part order does not matter, values do, and no raw value appears in the key', () => {
    const k1 = cacheKey({ tenantId: T1, namespace: 'a.b', scope: desk, parts: { q: 'Asha Rao', v: 3 } });
    const k2 = cacheKey({ tenantId: T1, namespace: 'a.b', scope: desk, parts: { v: 3, q: 'Asha Rao' } });
    const k3 = cacheKey({ tenantId: T1, namespace: 'a.b', scope: desk, parts: { v: 4, q: 'Asha Rao' } });
    expect(k1).toBe(k2);
    expect(k1).not.toBe(k3);
    expect(k1).not.toContain('Asha');
  });
  it('every key of a tenant starts with its prefix and no other tenant key does', () => {
    expect(
      cacheKey({ tenantId: T1, namespace: 'a.b', scope: 'tenant_shared' }).startsWith(tenantPrefix(T1)),
    ).toBe(true);
    expect(
      cacheKey({ tenantId: T2, namespace: 'a.b', scope: 'tenant_shared' }).startsWith(tenantPrefix(T1)),
    ).toBe(false);
  });
});
