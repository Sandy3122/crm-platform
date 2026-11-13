// The Scheduling module's permissions (PADR-007, 061). `scheduling.overbook` stays where it is: the platform owns it
// (src/platform/policy/catalogue.ts) because the booking commands in src/platform/booking check it. Both permissions
// here are checked per Location where the record has one (a Location's hours, closures and rules; a resource fixed to
// a Location); services, resource types and a person who works at several Locations are tenant-wide.
import type { PermissionCatalogue } from '../../platform/policy/index.ts';

export const SCHEDULING_VIEW = 'scheduling.view';
export const SCHEDULING_MANAGE = 'scheduling.manage';

export function registerSchedulingPermissions(catalogue: PermissionCatalogue): PermissionCatalogue {
  catalogue.register({
    key: SCHEDULING_VIEW,
    module: 'scheduling',
    description: 'See services, resources, working hours, closures, time off and booking rules',
  });
  catalogue.register({
    key: SCHEDULING_MANAGE,
    module: 'scheduling',
    description: 'Change services, resources, working hours, closures, time off and booking rules',
  });
  return catalogue;
}
