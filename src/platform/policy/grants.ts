// What a caller may do, read from role assignments inside the request's tenant transaction (RLS). The one
// place that turns roles and scopes into answers; everything else asks Grants or Access.
import type { TenantTx } from '../db/index.ts';
import type { PermissionCatalogue, ScopeType } from './catalogue.ts';

export interface Actor {
  kind: 'membership' | 'service_client';
  id: string;
}

export type GrantScope = { type: 'tenant' } | { type: 'location'; locationId: string };

export interface Grant {
  permission: string;
  scope: GrantScope;
}

/** Which Locations a list may cover for a permission: everything, a fixed set, or nothing. */
export type LocationFilter = 'all' | { locationIds: string[] } | 'none';

export class Grants {
  readonly #grants: Grant[];

  constructor(grants: Grant[]) {
    this.#grants = grants;
  }

  /** With a Location: a tenant-wide grant or a grant for that Location. Without: tenant-wide only. */
  has(permission: string, locationId?: string): boolean {
    return this.#grants.some(
      (g) =>
        g.permission === permission &&
        (g.scope.type === 'tenant' || (locationId !== undefined && g.scope.locationId === locationId)),
    );
  }

  /** The permission in any scope (for "may this person see the menu at all"). */
  hasAny(permission: string): boolean {
    return this.#grants.some((g) => g.permission === permission);
  }

  /** Applied inside list queries and search predicates, never after the fact. */
  locations(permission: string): LocationFilter {
    const mine = this.#grants.filter((g) => g.permission === permission);
    if (mine.some((g) => g.scope.type === 'tenant')) return 'all';
    const ids = [...new Set(mine.flatMap((g) => (g.scope.type === 'location' ? [g.scope.locationId] : [])))];
    return ids.length > 0 ? { locationIds: ids } : 'none';
  }

  /** Sorted, stable description of the scope, for cache keys (the cache-key helper hashes this). */
  fingerprint(): string {
    return this.#grants
      .map((g) => `${g.permission}@${g.scope.type === 'tenant' ? '*' : g.scope.locationId}`)
      .sort()
      .join(',');
  }
}

/** Loads the caller's live grants. A permission that is no longer in the catalogue grants nothing. */
export async function loadGrants(
  tx: TenantTx,
  catalogue: PermissionCatalogue,
  actor: Actor,
  now: Date,
): Promise<Grants> {
  const col = actor.kind === 'membership' ? 'a.membership_id' : 'a.service_client_id';
  const rows = await tx.db
    .selectFrom('iam.role_assignment as a')
    .innerJoin('iam.role_permission as rp', (j) =>
      j.onRef('rp.role_id', '=', 'a.role_id').onRef('rp.tenant_id', '=', 'a.tenant_id'),
    )
    .select(['rp.permission', 'a.scope_type', 'a.location_id'])
    .where(col, '=', actor.id)
    .where((eb) => eb.or([eb('a.expires_at', 'is', null), eb('a.expires_at', '>', now)]))
    .execute();
  const grants: Grant[] = [];
  for (const r of rows) {
    if (!catalogue.has(r.permission)) continue;
    const type = r.scope_type as ScopeType;
    if (type === 'tenant') grants.push({ permission: r.permission, scope: { type: 'tenant' } });
    else if (type === 'location' && r.location_id)
      grants.push({ permission: r.permission, scope: { type: 'location', locationId: r.location_id } });
    // any other scope type is not enforced yet: it grants nothing (fails closed)
  }
  return new Grants(grants);
}
