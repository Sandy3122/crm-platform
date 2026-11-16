// Settings > Workspace > Roles (UI1-13). API: GET /v1/roles (`roles.manage`). A READ-ONLY matrix: every permission the
// product defines, grouped by module, against every role of this workspace, with a tick where the role holds it.
// Changing what a role holds is a later task; the platform defines the permissions and a workspace only combines them
// (PADR-007), so there is no box for a new permission and none for a per-field permission (PADR-040).
import { Check } from 'lucide-react';
import { useMemo } from 'react';
import { Badge } from '@/components/ui/badge';
import { Icon } from '@/components/ui/icon';
import { EmptyPlace } from '@/records/display';
import { RecordList } from '@/records/record-states';
import { useRoles } from '@/records/roles';
import { num, t } from '@/records/t';
import { SettingsPage } from './frame';

const capital = (word: string): string => word.charAt(0).toLocaleUpperCase() + word.slice(1);

export function Component() {
  const query = useRoles();
  const roles = query.data?.data ?? [];
  const catalogue = query.data?.catalogue ?? [];
  // module -> permissions, in the order the API lists them
  const modules = useMemo(() => {
    const out = new Map<string, typeof catalogue>();
    for (const p of catalogue) out.set(p.module, [...(out.get(p.module) ?? []), p]);
    return [...out.entries()];
  }, [catalogue]);
  const held = useMemo(
    () => new Map(roles.map((r) => [r.id, new Set(r.permissions.map((p) => p.key))])),
    [roles],
  );
  return (
    <SettingsPage
      title={t('settings.roles.title', 'Roles')}
      description={t(
        'settings.roles.description',
        'What each role can do. A person gets one or more roles, for the whole workspace or for one Location.',
      )}
      {...(query.status === 'success' ? { count: roles.length } : {})}
    >
      <RecordList
        query={query}
        isEmpty={roles.length === 0}
        padded={false}
        empty={
          <EmptyPlace
            icon={Check}
            iconName="Check"
            title={t('settings.roles.empty.title', 'No roles yet')}
            description={t('settings.roles.empty.description', 'Roles are set up with your workspace.')}
          />
        }
      >
        <div
          className="overflow-auto rounded-[var(--radius-panel)] border border-[var(--color-line)] bg-[var(--color-surface)]"
          style={{ maxBlockSize: '65svh' }}
        >
          <table
            aria-label={t('settings.roles.title', 'Roles')}
            className="w-full border-separate border-spacing-0 text-[length:var(--text-sm)]"
          >
            <thead>
              <tr>
                <th
                  scope="col"
                  className="sticky top-0 z-10 border-b border-[var(--color-line)] bg-[var(--color-surface)] px-3 py-2 text-start font-medium text-[var(--color-muted)]"
                >
                  {t('settings.roles.col.permission', 'Permission')}
                </th>
                {roles.map((r) => (
                  <th
                    key={r.id}
                    scope="col"
                    className="sticky top-0 z-10 border-b border-[var(--color-line)] bg-[var(--color-surface)] px-3 py-2 text-center font-medium text-[var(--color-ink)]"
                  >
                    <span className="block">{r.name}</span>
                    <Badge variant="secondary" className="mt-1 tabular-nums">
                      {t('settings.roles.members', '{count} people', { count: num(r.member_count) })}
                    </Badge>
                  </th>
                ))}
              </tr>
            </thead>
            {modules.map(([module, permissions]) => (
              <tbody key={module}>
                <tr>
                  <th
                    scope="colgroup"
                    colSpan={roles.length + 1}
                    className="bg-[color-mix(in_srgb,var(--color-canvas)_70%,var(--color-line))] px-3 py-1.5 text-start text-[length:var(--text-xs)] font-semibold tracking-wide text-[var(--color-muted)]"
                  >
                    {capital(module)}
                  </th>
                </tr>
                {permissions.map((p) => (
                  <tr key={p.key}>
                    <th
                      scope="row"
                      className="border-b border-[var(--color-line)] px-3 py-2 text-start font-normal text-[var(--color-ink)]"
                    >
                      <span className="block">{p.description}</span>
                      <span className="block text-[length:var(--text-xs)] text-[var(--color-muted)]">
                        {p.key}
                      </span>
                    </th>
                    {roles.map((r) => {
                      const has = held.get(r.id)?.has(p.key) ?? false;
                      return (
                        <td key={r.id} className="border-b border-[var(--color-line)] px-3 py-2 text-center">
                          {has ? (
                            <>
                              <Icon
                                icon={Check}
                                name="Check"
                                className="mx-auto size-4 text-[var(--color-success)]"
                              />
                              <span className="sr-only">{t('settings.roles.has', 'Allowed')}</span>
                            </>
                          ) : (
                            <span className="sr-only">{t('settings.roles.hasNot', 'Not allowed')}</span>
                          )}
                        </td>
                      );
                    })}
                  </tr>
                ))}
              </tbody>
            ))}
          </table>
        </div>
      </RecordList>
    </SettingsPage>
  );
}
