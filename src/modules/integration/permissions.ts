// The Integration module's permissions (PADR-007). Both are tenant-wide: a connection to an external booking system
// serves the whole tenant, and binding a Location hands that Location's bookings to the external system.
// `integrations.manage` is the platform's (src/platform/policy/catalogue.ts registers it); this module adds the
// read right next to it.
import type { PermissionCatalogue } from '../../platform/policy/index.ts';

export const INTEGRATIONS_VIEW = 'integrations.view';
export const INTEGRATIONS_MANAGE = 'integrations.manage';

export function registerIntegrationPermissions(catalogue: PermissionCatalogue): PermissionCatalogue {
  catalogue.register({
    key: INTEGRATIONS_VIEW,
    module: 'integration',
    description: 'See connections to external booking systems, their health, bound Locations and maps',
  });
  return catalogue;
}
