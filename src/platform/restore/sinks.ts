// The platform's own entity types the restore loads in part 1 (M11-12): configuration by stable id (PADR-030:
// "configuration and resources are referenced by stable ID"). Built from the export sources, so the columns are the
// exported ones. Not loaded in part 1: Memberships, role assignments and service clients (the identity and the keys
// never travel; a person is invited again), WhatsApp connections (their secrets never travel), booking setup, bookings
// and the audit history (M11-13).
import { platformExportSources } from '../export/sources.ts';
import { type RestoreSink, sourceOf, tableSink } from './core.ts';

const src = (entity: string) => sourceOf(platformExportSources, entity);

export const platformRestoreSinks: readonly RestoreSink[] = [
  tableSink(src('locations'), { stage: 0 }),
  tableSink(src('custom_field_definitions'), { stage: 0 }),
  // a role whose name (or the one system role, "Tenant admin") already exists in the target stays the target's own; the
  // source role's permissions then have no role and are counted as missing references, never attached to another role
  tableSink(src('roles'), { stage: 0, skipAnyConflict: true }),
  tableSink(src('role_permissions'), { stage: 1, requires: [{ column: 'role_id', table: 'iam.role' }] }),
];
