// The Deal module's permissions (PADR-007, 040). Registered on the catalogue the API and the roles use. Both are
// checked per Location (the Deal's own). `deals.manage` also covers a Deal's parties and subject links (R-004
// follow-up note, Q3): the party rows belong to the Deal.
import type { PermissionCatalogue } from '../../platform/policy/index.ts';

export function registerDealPermissions(catalogue: PermissionCatalogue): PermissionCatalogue {
  catalogue.register({
    key: 'deals.view',
    module: 'deals',
    description: 'See Deals, their parties and subjects',
  });
  catalogue.register({
    key: 'deals.manage',
    module: 'deals',
    description: 'Create, change, close and reopen Deals and change their parties and subjects',
  });
  return catalogue;
}
