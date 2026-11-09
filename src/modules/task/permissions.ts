// The Task module's permissions (PADR-007, 040). Registered on the catalogue the API and the roles use. Both are
// checked per Location (the task's own); a tenant-wide task (no Location) needs a tenant-wide grant.
import type { PermissionCatalogue } from '../../platform/policy/index.ts';

export function registerTaskPermissions(catalogue: PermissionCatalogue): PermissionCatalogue {
  catalogue.register({ key: 'tasks.view', module: 'tasks', description: 'See tasks' });
  catalogue.register({
    key: 'tasks.manage',
    module: 'tasks',
    description: 'Create, change, complete, reopen and cancel tasks',
  });
  return catalogue;
}
