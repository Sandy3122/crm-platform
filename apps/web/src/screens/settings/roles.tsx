// Team > Roles (UI1-13; create, edit and delete since M15-DEL-UI3, PADR-107). API: GET /v1/roles (`roles.manage`),
// POST /v1/roles, PATCH /v1/roles/{id} and the shared Delete dialog. First the roles, each with Edit and Delete (the
// built-in Tenant admin role has neither); then the matrix: every permission the product defines, grouped by module,
// against every role, with a tick where the role holds it. The platform defines the permissions and a workspace only
// combines them (PADR-007), so there is no box for a new permission and none for a per-field permission (PADR-040).
// Delete moves the holders to another role; the last-admin rule is said before, and the server's refusal after.
import { Check, Pencil, Plus, Trash2 } from 'lucide-react';
import { type RefObject, useMemo, useRef, useState } from 'react';
import type { components } from '@/api/schema.gen';
import { RecordSection } from '@/components/patterns/record-page';
import { Badge } from '@/components/ui/badge';
import { Button } from '@/components/ui/button';
import { Icon } from '@/components/ui/icon';
import { Skeleton } from '@/components/ui/skeleton';
import { toast } from '@/components/ui/toast';
import { DeleteDialog } from '@/records/delete-dialog';
import { EmptyPlace } from '@/records/display';
import { FormSheet } from '@/records/form-sheet';
import { RecordList } from '@/records/record-states';
import { useMyAssignments, useRoles } from '@/records/roles';
import { t } from '@/records/t';
import { SettingsPage } from './frame';
import { permissionArea } from './permission-words';
import { RoleForm } from './role-editor';
import { settingDeletion } from './setting-delete';

type Role = components['schemas']['Role'];
type RoleList = components['schemas']['RoleList'];

/** the permissions that keep a workspace manageable (the API's last-admin rule) */
const ADMIN_KEYS = ['roles.manage', 'members.manage'];

function Waiting() {
  return (
    <div className="flex flex-col gap-3 p-6" role="status">
      <span className="sr-only">
        {t('settings.roles.form.reading', 'Checking which permissions you hold…')}
      </span>
      <Skeleton className="h-[var(--row-height)] w-full" />
      <Skeleton className="h-40 w-full" />
    </div>
  );
}

function RoleDelete({
  role,
  roles,
  focusAfter,
}: {
  role: Role;
  roles: readonly Role[];
  focusAfter: RefObject<HTMLButtonElement | null>;
}) {
  const [open, setOpen] = useState(false);
  const calls = settingDeletion('roles');
  const admin = role.permissions.some((p) => ADMIN_KEYS.includes(p.key));
  return (
    <>
      <Button
        variant="ghost"
        size="sm"
        onPress={() => setOpen(true)}
        aria-label={t('settings.roles.delete.named', 'Delete {name}', { name: role.name })}
      >
        <Icon icon={Trash2} name="Trash2" className="size-4" />
        {t('settings.roles.delete', 'Delete')}
      </Button>
      <DeleteDialog
        open={open}
        onClose={() => setOpen(false)}
        name={role.name}
        thing={t('settings.roles.thing', 'role')}
        resource="roles"
        usage={{ key: ['roles', role.id], load: () => calls.usage(role.id) }}
        remove={(h) => calls.remove(role.id, h)}
        move={{
          label: t('settings.roles.delete.to', 'Give its holders this role instead'),
          options: roles
            .filter((r) => r.id !== role.id && !r.for_programs)
            .map((r) => ({ id: r.id, label: r.name })),
          send: (to, _extra, h) => calls.move(role.id, to, h),
        }}
        warnings={[
          ...(admin
            ? [
                t(
                  'settings.roles.delete.lastAdmin',
                  'This role lets people manage staff or roles. At least one person must still be able to do both for the whole workspace, or the delete is refused.',
                ),
              ]
            : []),
          t(
            'settings.roles.delete.scope',
            'Each holder gets the new role in the same place (whole workspace or one Location). You can only give a role you could give by hand.',
          ),
        ]}
        fallbackFocus={() => focusAfter.current}
      />
    </>
  );
}

function RoleRows({
  list,
  onEdit,
  focusAfter,
}: {
  list: RoleList;
  onEdit: (id: string) => void;
  focusAfter: RefObject<HTMLButtonElement | null>;
}) {
  return (
    <ul className="flex flex-col divide-y divide-[var(--color-line)]">
      {list.data.map((role) => (
        <li key={role.id} className="flex flex-wrap items-center justify-between gap-2 py-2">
          <span className="flex min-w-0 flex-wrap items-center gap-2">
            <span className="break-words font-medium text-[var(--color-ink)]">{role.name}</span>
            <Badge variant="secondary" className="tabular-nums">
              {t('settings.roles.members', '{count, plural, one {# person} other {# people}}', {
                count: role.member_count,
              })}
            </Badge>
            {role.is_system ? (
              <Badge variant="outline">{t('settings.roles.builtIn', 'Built in')}</Badge>
            ) : null}
          </span>
          {role.is_system ? (
            <span className="text-[length:var(--text-sm)] text-[var(--color-muted)]">
              {t('settings.roles.builtIn.note', 'Cannot be changed or deleted')}
            </span>
          ) : (
            <span className="flex items-center gap-1">
              <Button
                variant="ghost"
                size="sm"
                onPress={() => onEdit(role.id)}
                aria-label={t('settings.roles.edit.named', 'Edit {name}', { name: role.name })}
              >
                <Icon icon={Pencil} name="Pencil" className="size-4" />
                {t('settings.roles.edit', 'Edit')}
              </Button>
              <RoleDelete role={role} roles={list.data} focusAfter={focusAfter} />
            </span>
          )}
        </li>
      ))}
    </ul>
  );
}

export function Component() {
  const query = useRoles();
  const mine = useMyAssignments(query.status === 'success');
  const roles = query.data?.data ?? [];
  const [creating, setCreating] = useState(false);
  const [editingId, setEditingId] = useState<string | null>(null);
  const editing = roles.find((r) => r.id === editingId && !r.is_system);
  const addRef = useRef<HTMLButtonElement>(null);
  const add = t('settings.roles.add', 'Add role');
  // the editor waits for the caller's own access, so the checklist does not change under the person's hand
  const ready = query.data && mine.status !== 'pending';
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
      actions={
        query.status === 'success' ? (
          <Button ref={addRef} onPress={() => setCreating(true)}>
            <Icon icon={Plus} name="Plus" className="size-4" />
            {add}
          </Button>
        ) : undefined
      }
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
        <div className="flex flex-col gap-6">
          {query.data ? (
            <RecordSection
              title={t('settings.roles.list.title', 'Roles in this workspace')}
              description={t(
                'settings.roles.list.description',
                'Add a role for a job, then give it to people under People.',
              )}
            >
              <RoleRows list={query.data} onEdit={setEditingId} focusAfter={addRef} />
            </RecordSection>
          ) : null}
          <h2 className="text-[length:var(--text-sm)] font-semibold text-[var(--color-ink)]">
            {t('settings.roles.matrix.title', 'What each role can do')}
          </h2>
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
                        {t('settings.roles.members', '{count, plural, one {# person} other {# people}}', {
                          count: r.member_count,
                        })}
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
                      {permissionArea(module)}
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
                          <td
                            key={r.id}
                            className="border-b border-[var(--color-line)] px-3 py-2 text-center"
                          >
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
        </div>
      </RecordList>
      <FormSheet
        open={creating}
        onClose={() => setCreating(false)}
        title={add}
        description={t(
          'settings.roles.create.description',
          'Name the role and tick what it can do. Give it to people under People.',
        )}
        fields={3}
      >
        {ready && query.data ? (
          <RoleForm
            list={query.data}
            mine={mine.data ?? null}
            onClose={() => setCreating(false)}
            onSaved={() => {
              setCreating(false);
              toast(t('settings.roles.created', 'Role created'));
            }}
          />
        ) : (
          <Waiting />
        )}
      </FormSheet>
      <FormSheet
        open={editing !== undefined}
        onClose={() => setEditingId(null)}
        title={t('settings.roles.edit.title', 'Edit role')}
        description={t(
          'settings.roles.edit.description',
          'A change applies to everyone who holds this role, at their next request.',
        )}
        fields={3}
      >
        {ready && query.data && editing ? (
          <RoleForm
            role={editing}
            list={query.data}
            mine={mine.data ?? null}
            onClose={() => setEditingId(null)}
            onSaved={() => {
              setEditingId(null);
              toast(t('settings.roles.saved', 'Role saved'));
            }}
          />
        ) : (
          <Waiting />
        )}
      </FormSheet>
    </SettingsPage>
  );
}
