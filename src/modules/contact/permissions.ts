// The Contact module's permissions (PADR-007, 040). Registered on the catalogue the API and the roles use.
import type { PermissionCatalogue } from '../../platform/policy/index.ts';

export function registerContactPermissions(catalogue: PermissionCatalogue): PermissionCatalogue {
  catalogue.register({ key: 'contacts.view', module: 'contacts', description: 'See Contacts' });
  catalogue.register({
    key: 'contacts.manage',
    module: 'contacts',
    description: 'Create and change Contacts and their contact points',
  });
  return catalogue;
}
