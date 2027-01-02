// Team > Field visibility (M10-07, PADR-040). API: GET /v1/roles and POST /v1/roles/{id}/field-visibility
// (both `roles.manage`). One row per role, one column per field-visibility permission (the three the platform
// defines: sensitive data, health data, clinical record), a box where the role meets the permission. A box flips at
// once; if the server refuses, it flips back and the screen says why. The Tenant admin role is locked for everyone
// (the API says so with `is_system`), so its boxes are read-only (still reachable by keyboard, announced as read-only
// and tied to the note that says why); they show what the role really holds. A box with a change on its way ignores
// further clicks but stays focusable, so a keyboard user never loses their place. Changing any other permission of
// a role is a later task: this screen only handles these three and, since M10-21, emergency access (`break_glass.use`);
// the platform decides what each one means.
import { Lock, ShieldCheck } from 'lucide-react';
import { useMemo, useState } from 'react';
import { ApiError, isForbidden, problemMessage } from '@/api/errors';
import { Badge } from '@/components/ui/badge';
import { Checkbox } from '@/components/ui/checkbox';
import { Icon } from '@/components/ui/icon';
import { EmptyPlace } from '@/records/display';
import { RecordList } from '@/records/record-states';
import { type FieldVisibilityPermission, useRoles, useSetFieldVisibility } from '@/records/roles';
import { t } from '@/records/t';
import { SettingsPage } from './frame';

const COLUMNS: { key: FieldVisibilityPermission; label: () => string }[] = [
  { key: 'sensitive_data.view', label: () => t('settings.fieldVisibility.col.sensitive', 'Sensitive data') },
  { key: 'health_data.view', label: () => t('settings.fieldVisibility.col.health', 'Health data') },
  { key: 'clinical_record.view', label: () => t('settings.fieldVisibility.col.clinical', 'Clinical record') },
  // M10-21 (PADR-033): open one patient the role does not otherwise see, for a short time, with a reason; audited
  { key: 'break_glass.use', label: () => t('settings.fieldVisibility.col.breakGlass', 'Emergency access') },
];

const cellKey = (roleId: string, permission: string) => `${roleId}:${permission}`;

export function Component() {
  const query = useRoles();
  const change = useSetFieldVisibility();
  const roles = query.data?.data ?? [];
  const catalogue = query.data?.catalogue ?? [];
  // boxes with a change on its way (they wait for the answer), and the last refusal in words
  const [busy, setBusy] = useState<ReadonlySet<string>>(new Set());
  const [failure, setFailure] = useState<string | null>(null);
  const held = useMemo(
    () => new Map(roles.map((r) => [r.id, new Set(r.permissions.map((p) => p.key))])),
    [roles],
  );
  const describe = (key: string) => catalogue.find((p) => p.key === key)?.description;

  const toggle = (
    roleId: string,
    roleName: string,
    permission: FieldVisibilityPermission,
    granted: boolean,
  ) => {
    const cell = cellKey(roleId, permission);
    if (busy.has(cell)) return;
    setFailure(null);
    setBusy((all) => new Set(all).add(cell));
    change.mutate(
      { roleId, permission, granted },
      {
        onError: (error) => {
          const label = COLUMNS.find((c) => c.key === permission)?.label() ?? permission;
          setFailure(
            t('settings.fieldVisibility.failed', 'Could not change {permission} for {role}. {reason}', {
              permission: label,
              role: roleName,
              reason:
                error instanceof ApiError
                  ? isForbidden(error)
                    ? t(
                        'settings.fieldVisibility.notAllowed',
                        'You can only give or take away access you have yourself, and you cannot change a role you hold.',
                      )
                    : problemMessage(error)
                  : t('settings.fieldVisibility.offline', 'Check your connection and try again.'),
            }),
          );
        },
        onSettled: () =>
          setBusy((all) => {
            const next = new Set(all);
            next.delete(cell);
            return next;
          }),
      },
    );
  };

  return (
    <SettingsPage
      title={t('settings.fieldVisibility.title', 'Field visibility')}
      description={t(
        'settings.fieldVisibility.description',
        'Which roles can see sensitive data, health data and the clinical record, and which can use emergency access. Changes apply as soon as they are saved; taking emergency access away also ends access already in use.',
      )}
      {...(query.status === 'success' ? { count: roles.length } : {})}
    >
      <RecordList
        query={query}
        isEmpty={roles.length === 0}
        padded={false}
        empty={
          <EmptyPlace
            icon={ShieldCheck}
            iconName="ShieldCheck"
            title={t('settings.fieldVisibility.empty.title', 'No roles yet')}
            description={t(
              'settings.fieldVisibility.empty.description',
              'Roles are set up with your workspace.',
            )}
          />
        }
      >
        {failure ? (
          <p
            role="alert"
            className="rounded-[var(--radius-control)] border border-[var(--color-danger)] bg-[var(--color-surface)] px-3 py-2 text-[length:var(--text-sm)] text-[var(--color-danger)]"
          >
            {failure}
          </p>
        ) : null}
        {/* a scroll area a keyboard can reach: four columns may not fit a narrow screen (as TableRegion in reports) */}
        <section
          // biome-ignore lint/a11y/noNoninteractiveTabindex: a scrollable region must be keyboard-focusable (WCAG 2.1.1)
          tabIndex={0}
          aria-label={t('settings.fieldVisibility.title', 'Field visibility')}
          className="overflow-auto rounded-[var(--radius-panel)] border border-[var(--color-line)] bg-[var(--color-surface)] outline-none focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-[color:var(--color-focus)]"
        >
          <table
            aria-label={t('settings.fieldVisibility.title', 'Field visibility')}
            className="w-full border-separate border-spacing-0 text-[length:var(--text-sm)]"
          >
            <thead>
              <tr>
                <th
                  scope="col"
                  className="border-b border-[var(--color-line)] px-3 py-2 text-start font-medium text-[var(--color-muted)]"
                >
                  {t('settings.fieldVisibility.col.role', 'Role')}
                </th>
                {COLUMNS.map((c) => (
                  <th
                    key={c.key}
                    scope="col"
                    className="border-b border-[var(--color-line)] px-3 py-2 text-center font-medium text-[var(--color-ink)]"
                  >
                    <span className="block">{c.label()}</span>
                    {describe(c.key) ? (
                      <span className="block text-[length:var(--text-xs)] font-normal text-[var(--color-muted)]">
                        {describe(c.key)}
                      </span>
                    ) : null}
                  </th>
                ))}
              </tr>
            </thead>
            <tbody>
              {roles.map((r) => (
                <tr key={r.id}>
                  <th
                    scope="row"
                    className="border-b border-[var(--color-line)] px-3 py-2 text-start font-normal text-[var(--color-ink)]"
                  >
                    <span className="flex flex-wrap items-center gap-2">
                      <span className="font-medium">{r.name}</span>
                      <Badge variant="secondary" className="tabular-nums">
                        {t('settings.roles.members', '{count, plural, one {# person} other {# people}}', {
                          count: r.member_count,
                        })}
                      </Badge>
                    </span>
                    {r.is_system ? (
                      <span
                        id={`field-visibility-locked-${r.id}`}
                        className="mt-1 flex items-center gap-1 text-[length:var(--text-xs)] text-[var(--color-muted)]"
                      >
                        <Icon icon={Lock} name="Lock" className="size-3 shrink-0" />
                        {t(
                          'settings.fieldVisibility.locked',
                          'Tenant admin always has every permission. It cannot be changed.',
                        )}
                      </span>
                    ) : null}
                  </th>
                  {COLUMNS.map((c) => {
                    const label = c.label();
                    return (
                      <td key={c.key} className="border-b border-[var(--color-line)] px-3 py-2 text-center">
                        <span className="flex justify-center">
                          <Checkbox
                            aria-label={t('settings.fieldVisibility.box', '{permission} for {role}', {
                              permission: label,
                              role: r.name,
                            })}
                            isSelected={held.get(r.id)?.has(c.key) ?? false}
                            isReadOnly={r.is_system}
                            {...(r.is_system
                              ? { 'aria-describedby': `field-visibility-locked-${r.id}` }
                              : {})}
                            className="data-[readonly]:cursor-not-allowed data-[readonly]:opacity-70"
                            onChange={(on) => toggle(r.id, r.name, c.key, on)}
                          />
                        </span>
                      </td>
                    );
                  })}
                </tr>
              ))}
            </tbody>
          </table>
        </section>
      </RecordList>
    </SettingsPage>
  );
}
