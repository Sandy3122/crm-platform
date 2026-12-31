// The role editor (M15-DEL-UI3): a name and a checklist of permissions grouped by area. API: POST /v1/roles and PATCH
// /v1/roles/{id} (`If-Match` with the role's etag), both `roles.manage`. The checklist offers what the caller holds for the
// whole workspace (role-rules.ts); a permission the role has that the caller does not hold stays ticked and locked. A role
// the caller holds itself keeps what it can do: only its name may change (the API's mirror rule). Each area is a fieldset
// with its legend, so a screen reader hears the area before each box.
import { Lock } from 'lucide-react';
import { useMemo, useState } from 'react';
import { api } from '@/api/client';
import type { ApiError } from '@/api/errors';
import type { components } from '@/api/schema.gen';
import { FormField } from '@/components/patterns/form-pattern';
import { Checkbox } from '@/components/ui/checkbox';
import { Icon } from '@/components/ui/icon';
import { Input } from '@/components/ui/input';
import { FieldErrorText } from '@/records/form-fields';
import { SheetForm } from '@/records/form-sheet';
import { num, t } from '@/records/t';
import { useWrite } from '@/records/write';
import { heldForWorkspace, permissionGroups, roleChange } from './role-rules';

type Role = components['schemas']['Role'];
type RoleList = components['schemas']['RoleList'];
type Assignment = components['schemas']['MemberRoleAssignment'];

const QUIET = 'text-[length:var(--text-sm)] text-[var(--color-muted)]';
const capital = (word: string): string => word.charAt(0).toLocaleUpperCase() + word.slice(1);

export function RoleForm({
  role,
  list,
  mine,
  onClose,
  onSaved,
}: {
  /** the role to edit; left out to create one */
  role?: Role;
  list: RoleList;
  /** the caller's own assignments; null when they could not be read */
  mine: readonly Assignment[] | null;
  onClose: () => void;
  onSaved: () => void;
}) {
  const roleHas = useMemo(() => new Set(role?.permissions.map((p) => p.key) ?? []), [role]);
  const held = useMemo(() => (mine ? heldForWorkspace(mine, list.data) : null), [mine, list.data]);
  const holdsIt = role !== undefined && (mine?.some((a) => a.role_id === role.id) ?? false);
  const groups = useMemo(
    () => permissionGroups(list.catalogue, held, roleHas),
    [list.catalogue, held, roleHas],
  );
  const [name, setName] = useState(role?.name ?? '');
  const [chosen, setChosen] = useState<Set<string>>(() => new Set(roleHas));
  const [problems, setProblems] = useState<{ name?: string; nothing?: string }>({});
  const write = useWrite<{ name?: string; permissions?: string[] }, Role>({
    resource: 'roles',
    ...(role ? { recordId: role.id, etag: role.etag ? `"${role.etag}"` : null } : {}),
    deferRefresh: true,
    place: (field) => (field === 'name' || field === 'permissions' ? field : null),
    fieldWords: (field, code) =>
      field === 'name' && code === 'already_exists'
        ? t('settings.roles.form.nameTaken', 'Another role already has this name.')
        : null,
    messageFor: (error: ApiError) =>
      error.status === 403
        ? t(
            'settings.roles.form.forbidden',
            'You can only give or take away permissions you hold for the whole workspace, and you cannot change a role you hold yourself.',
          )
        : error.code === 'built_in'
          ? t('settings.roles.form.builtIn', 'This role is built in, so it cannot be changed.')
          : null,
    send: (body, h) =>
      role
        ? api().PATCH('/v1/roles/{id}', {
            params: {
              path: { id: role.id },
              header: { 'If-Match': h.ifMatch ?? '', 'Idempotency-Key': h.idempotencyKey },
            },
            body,
          })
        : api().POST('/v1/roles', {
            params: { header: { 'Idempotency-Key': h.idempotencyKey } },
            body: { name: body.name ?? '', permissions: body.permissions ?? [] },
          }),
  });
  const toggle = (key: string, on: boolean) => {
    setChosen((s) => {
      const next = new Set(s);
      if (on) next.add(key);
      else next.delete(key);
      return next;
    });
    setProblems((p) => ({ ...p, nothing: undefined }));
  };
  const submit = async () => {
    const trimmed = name.trim();
    if (!trimmed) {
      setProblems({ name: t('settings.roles.form.nameRequired', 'Enter a name for the role.') });
      return;
    }
    const body = roleChange(role ? { name: role.name, permissions: roleHas } : null, trimmed, chosen);
    if (Object.keys(body).length === 0) {
      setProblems({ nothing: t('form.nothingChanged', 'Nothing has changed yet. Change a field first.') });
      return;
    }
    setProblems({});
    if (await write.submit(body)) onSaved();
  };
  const permissionError = write.errors.fieldErrors.permissions?.join(' ');
  return (
    <SheetForm
      write={{ ...write, message: write.message ?? problems.nothing ?? null }}
      submitLabel={role ? t('form.save', 'Save changes') : t('settings.roles.form.create', 'Create role')}
      pendingLabel={role ? t('form.saving', 'Saving…') : t('settings.roles.form.creating', 'Creating…')}
      onSubmit={() => void submit()}
      onCancel={onClose}
      onReload={() => void write.refresh().then(() => write.reload())}
    >
      <FormField
        name="name"
        label={t('settings.roles.form.name', 'Name')}
        value={name}
        onChange={(v) => {
          setName(v);
          setProblems({});
        }}
        error={problems.name}
        autoFocus
        isRequired
        validationBehavior="aria"
      >
        <Input maxLength={100} />
      </FormField>
      <div className="flex flex-col gap-1">
        <p className="text-[length:var(--text-sm)] font-medium text-[var(--color-ink)]">
          {t('settings.roles.form.permissions', 'What this role can do')}
        </p>
        <p className={QUIET} aria-live="polite">
          {t(
            'settings.roles.form.count',
            '{count, plural, one {# permission chosen} other {# permissions chosen}}',
            {
              count: chosen.size,
            },
          )}
        </p>
        {holdsIt ? (
          <p className={QUIET}>
            {t(
              'settings.roles.form.ownRole',
              'You hold this role yourself, so you cannot change what it can do. You can rename it, or ask another admin.',
            )}
          </p>
        ) : held === null ? (
          <p className={QUIET}>
            {t(
              'settings.roles.form.unknownHeld',
              'Every permission is listed: we could not check which ones you hold. You can only give the ones you hold for the whole workspace.',
            )}
          </p>
        ) : (
          <p className={QUIET}>
            {t(
              'settings.roles.form.onlyHeld',
              'Only the permissions you hold for the whole workspace are listed. A locked one is on this role, but you do not hold it, so it stays as it is.',
            )}
          </p>
        )}
        {permissionError ? <FieldErrorText>{permissionError}</FieldErrorText> : null}
      </div>
      <div className="flex flex-col gap-4">
        {groups.map((group) => (
          <fieldset
            key={group.module}
            className="m-0 flex min-w-0 flex-col gap-2 rounded-[var(--radius-control)] border border-[var(--color-line)] p-3"
          >
            <legend className="px-1 text-[length:var(--text-xs)] font-semibold tracking-wide text-[var(--color-muted)]">
              {capital(group.module)}
              <span className="sr-only">
                {' '}
                {t('settings.roles.form.groupCount', '({count} listed)', { count: num(group.items.length) })}
              </span>
            </legend>
            {group.items.map((item) => (
              <Checkbox
                key={item.key}
                name="permissions"
                value={item.key}
                isSelected={chosen.has(item.key)}
                isDisabled={item.locked || holdsIt}
                onChange={(on) => toggle(item.key, on)}
                className="items-start"
              >
                <span className="flex min-w-0 flex-col">
                  <span className="flex items-center gap-1 text-[length:var(--text-sm)]">
                    {item.description}
                    {item.locked ? (
                      <>
                        <Icon icon={Lock} name="Lock" className="size-3 text-[var(--color-muted)]" />
                        <span className="sr-only">
                          {t(
                            'settings.roles.form.locked',
                            'You do not hold this, so it cannot be changed here.',
                          )}
                        </span>
                      </>
                    ) : null}
                  </span>
                  <span
                    dir="ltr"
                    className="text-start text-[length:var(--text-xs)] text-[var(--color-muted)]"
                  >
                    {item.key}
                  </span>
                </span>
              </Checkbox>
            ))}
          </fieldset>
        ))}
      </div>
    </SheetForm>
  );
}
