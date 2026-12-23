// The role rows shared by the Team role editor and the invite form (M10-13b): one role and one place per row, "Add a
// role", "Remove this role". Both screens use this one component and the one rule in team-rules.ts, so neither can
// save a row the admin did not place (owner decision Q2: a new row has no place, and no place is never guessed).
import { Plus, Trash2 } from 'lucide-react';
import { Button } from '@/components/ui/button';
import { Icon } from '@/components/ui/icon';
import { entityLabel } from '@/nav/labels';
import { NONE, SelectField, type SelectOption } from '@/records/form-fields';
import { useLocationsQuery } from '@/records/lookups';
import { useRoles } from '@/records/roles';
import { t } from '@/records/t';
import { personRoles } from './clients-rules';
import { type AssignmentRow, newRow, TENANT, TREATING } from './team-rules';

/** "Patients they treat" with the tenant's own word for Contacts (DESIGN_SYSTEM §6: record words from nav/labels). */
export function treatingLabel(): string {
  return t('settings.team.where.treating', '{contacts} they treat', {
    contacts: entityLabel('contact', 'many'),
  });
}

/** The role and place choices every row offers. */
export function useRoleChoices(held: readonly string[] = []) {
  const roles = useRoles();
  const locations = useLocationsQuery();
  // the role made for programs is for a service client, never for a person (the API refuses it too); one a person holds already stays, so it can be taken off
  const roleOptions: SelectOption[] = personRoles(roles.data?.data ?? [], held).map((r) => ({
    id: r.id,
    label: r.name,
  }));
  const whereOptions: SelectOption[] = [
    { id: TENANT, label: t('settings.team.where.all', 'Whole workspace') },
    { id: TREATING, label: treatingLabel() },
    ...(locations.data ?? []).map((l) => ({ id: l.id, label: l.name })),
  ];
  return { roles, roleOptions, whereOptions };
}

/** The summary message for a row problem that is not about one row's place. */
export function problemText(problem: 'pick' | 'twice'): string {
  return problem === 'pick'
    ? t('settings.team.roles.pick', 'Choose a role for every row, or remove the row.')
    : t('settings.team.roles.twice', 'The same role is listed twice for the same place.');
}

export function placeRequiredText(): string {
  return t('settings.team.roles.place', 'Choose where this role applies.');
}

/**
 * The rows with their controls. `placeError` is the uid of the row the save was refused on (no place chosen): its
 * place select is marked invalid and says why, right under it.
 */
export function RoleRows({
  rows,
  onRows,
  roleOptions,
  whereOptions,
  placeError,
  onEdit,
}: {
  rows: AssignmentRow[];
  onRows: (next: AssignmentRow[]) => void;
  roleOptions: SelectOption[];
  whereOptions: SelectOption[];
  placeError: string | null;
  /** called on any change, so the screen can forget the message that was about the old rows */
  onEdit: () => void;
}) {
  const change = (next: AssignmentRow[]) => {
    onEdit();
    onRows(next);
  };
  return (
    <>
      {rows.map((row, i) => (
        // biome-ignore lint/a11y/useSemanticElements: a div, not a fieldset: the specs find a row as `div.rounded-[…]`, and the group only names the row
        <div
          key={row.uid}
          // the row is named by its number, so with several rows a screen reader says which "Role" and "Applies to" it is
          // in. The selects keep their plain names: a group is announced with them, and the label stays what is seen.
          role="group"
          aria-label={t('settings.team.roles.row', 'Role {n}', { n: i + 1 })}
          className="flex flex-col gap-2 rounded-[var(--radius-panel)] border border-[var(--color-line)] p-3"
        >
          <SelectField
            name={`role_${i}`}
            label={t('settings.team.role', 'Role')}
            value={row.role || NONE}
            options={roleOptions}
            placeholder={t('settings.team.role.pick', 'Choose a role')}
            onChange={(v) => change(rows.map((r, n) => (n === i ? { ...r, role: v } : r)))}
          />
          <SelectField
            name={`where_${i}`}
            label={t('settings.team.where', 'Applies to')}
            value={row.where || NONE}
            options={whereOptions}
            placeholder={t('settings.team.where.pick', 'Choose a place')}
            {...(placeError === row.uid ? { error: placeRequiredText() } : {})}
            onChange={(v) => change(rows.map((r, n) => (n === i ? { ...r, where: v } : r)))}
          />
          <div>
            <Button
              variant="ghost"
              size="sm"
              aria-label={t('settings.team.roles.removeRow', 'Remove this role (role {n})', { n: i + 1 })}
              onPress={() => change(rows.filter((_, n) => n !== i))}
            >
              <Icon icon={Trash2} name="Trash2" className="size-4" />
              {t('settings.team.roles.remove', 'Remove this role')}
            </Button>
          </div>
        </div>
      ))}
      <div>
        <Button variant="outline" onPress={() => change([...rows, newRow(`new-${crypto.randomUUID()}`)])}>
          <Icon icon={Plus} name="Plus" className="size-4" />
          {t('settings.team.roles.add', 'Add a role')}
        </Button>
      </div>
    </>
  );
}
