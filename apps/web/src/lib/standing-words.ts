// The words for a workspace's standing (M11-16). They live here, not in api/errors.ts, so the shared state components
// (components/patterns/states.tsx) do not pull the API client into every bundle that reuses them (the operator
// console, M17-05). api/errors.ts re-exports them for the CRM's own callers.
import { i18n } from '@lingui/core';

const t = (id: string, message: string, values?: Record<string, unknown>) => i18n._(id, values, { message });

/** The one set of words for a suspended workspace: the bar, a refused change and the session check use it (M11-16). */
export const suspendedWords = (): string =>
  t(
    'api.problem.suspended',
    'This workspace is suspended. You can read and export your data; changes are turned off. Ask your platform operator to reactivate it.',
  );

/** The one set of words for maintenance: the bar and a refused change (503 tenant_maintenance) use it (M11-16). */
export const maintenanceWords = (): string =>
  t('api.problem.maintenance', 'Maintenance in progress. You can read; changes are paused until it ends.');
