// The Company module's permissions (PADR-007, 040). Registered on the catalogue the API and the roles use.
import type { PermissionCatalogue } from '../../platform/policy/index.ts';

export function registerCompanyPermissions(catalogue: PermissionCatalogue): PermissionCatalogue {
  catalogue.register({ key: 'companies.view', module: 'companies', description: 'See Companies' });
  catalogue.register({
    key: 'companies.manage',
    module: 'companies',
    description: 'Create and change Companies and link Contacts to them',
  });
  return catalogue;
}
