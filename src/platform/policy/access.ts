// The one enforcement point (PADR-007, 040). The API, exports, search, list filters, saved views, dashboards,
// caches, templates and AI retrieval all ask this component; none of them reads roles itself.
import type { Clock } from '../clock/index.ts';
import type { TenantTx } from '../db/index.ts';
import { ProblemError } from '../http/problems.ts';
import type { PermissionCatalogue } from './catalogue.ts';
import { type Actor, type Grants, loadGrants } from './grants.ts';

export interface Access {
  /** The permission catalogue this Access answers from (a field catalogue is built on it, PADR-036). */
  readonly catalogue: PermissionCatalogue;
  grants(): Promise<Grants>;
  /** Throws 403 forbidden unless the caller holds the permission (for the Location, if one is given). */
  require(permission: string, locationId?: string): Promise<void>;
  can(permission: string, locationId?: string): Promise<boolean>;
}

export function createAccess(deps: {
  tx: TenantTx;
  catalogue: PermissionCatalogue;
  actor: Actor;
  clock: Clock;
}): Access {
  let loaded: Promise<Grants> | undefined;
  const grants = () => (loaded ??= loadGrants(deps.tx, deps.catalogue, deps.actor, deps.clock.now()));
  return {
    catalogue: deps.catalogue,
    grants,
    can: async (permission, locationId) => {
      if (!deps.catalogue.has(permission)) throw new Error(`unknown permission "${permission}"`);
      return (await grants()).has(permission, locationId);
    },
    require: async (permission, locationId) => {
      if (!deps.catalogue.has(permission)) throw new Error(`unknown permission "${permission}"`);
      if (!(await grants()).has(permission, locationId)) throw new ProblemError('forbidden');
    },
  };
}
