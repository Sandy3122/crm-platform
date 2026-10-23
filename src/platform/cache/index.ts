// Cache-key helper (PADR-020): the only way to build a cache key. It cannot make a key without a tenant, and a
// key for tenant data also carries the viewer's effective scope (permissions and Locations), so a manager's
// result is never served to a receptionist. Variable parts are hashed: no name, phone or search text can end
// up in a key, a log line or a cache dump. Nothing is cached across tenants; there is no search-result cache.
import { createHash } from 'node:crypto';
import { isUuid } from '../ids.ts';
import type { Grants } from '../policy/index.ts';

const NAMESPACE = /^[a-z][a-z0-9_.]{0,63}$/;
const digest = (s: string) => createHash('sha256').update(s).digest('base64url').slice(0, 22);

export interface CacheKeyInput {
  tenantId: string;
  /** what is cached, e.g. `reporting.rollup`; a code, never data */
  namespace: string;
  /** the viewer's access; required, so a scope-free key for tenant data cannot be built by accident */
  scope: Grants | 'tenant_shared';
  /** filters, definition versions, watermarks: hashed, order of keys does not matter */
  parts?: Record<string, string | number | boolean | null>;
}

export function cacheKey(input: CacheKeyInput): string {
  if (!isUuid(input.tenantId)) throw new Error('a cache key needs a tenant id');
  if (!NAMESPACE.test(input.namespace)) throw new Error('cache namespace must be a short code');
  const scope = input.scope === 'tenant_shared' ? 'shared' : digest(input.scope.fingerprint());
  const parts = Object.entries(input.parts ?? {}).sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));
  return `t:${input.tenantId}:${input.namespace}:${scope}:${digest(JSON.stringify(parts))}`;
}

/** Prefix for dropping every key of one tenant (tenant switch, offboarding, restore). */
export function tenantPrefix(tenantId: string): string {
  if (!isUuid(tenantId)) throw new Error('a cache prefix needs a tenant id');
  return `t:${tenantId}:`;
}
