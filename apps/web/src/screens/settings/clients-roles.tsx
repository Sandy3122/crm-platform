// "Give role" and "Change roles" on a client's page (M12-25c): the roles of one service client, several roles and a place for
// each, in the rows the Team screen uses. What is saved is the COMPLETE set (the API replaces it), so a role taken out of the
// rows is taken away from the client. The sheet says first what the roles allow, that a removed role ends at the client's next
// request, and when the new set gives more than the client has now. Needs a second factor verified in the last 10 minutes; the
// message offers the way to verify in a new tab, so what was chosen is kept.
import { useQueryClient } from '@tanstack/react-query';
import { useState } from 'react';
import { toast } from '@/components/ui/toast';
import type { SelectOption } from '@/records/form-fields';
import { SheetForm } from '@/records/form-sheet';
import { useLocationsQuery } from '@/records/lookups';
import { useRoles } from '@/records/roles';
import { t } from '@/records/t';
import { CLIENTS, replaceRoles, useClientWrite, useGrants } from './clients-data';
import {
  type Client,
  type ClientAssignment,
  clientRoles,
  grantsBody,
  type Role,
  rowsOfGrants,
  widens,
} from './clients-rules';
import { problemText, RoleRows } from './team-role-rows';
import { type AssignmentRow, TENANT } from './team-rules';
import { Note, QUIET, SecondFactorLink } from './webhooks-parts';

/** The text of a sheet that cannot be edited: its only button closes it. */
function Blocked({ message, onClose }: { message: string; onClose: () => void }) {
  // only for its state: nothing is ever sent from here
  const write = useClientWrite<{ role_assignments: ClientAssignment[] }, unknown>({
    send: (body, h) => replaceRoles('', body.role_assignments, h),
  });
  return (
    <SheetForm
      write={{ ...write, message, locked: true }}
      submitLabel={t('form.save', 'Save changes')}
      pendingLabel={t('form.saving', 'Saving…')}
      onSubmit={() => undefined}
      onCancel={onClose}
      onReload={() => undefined}
    >
      {null}
    </SheetForm>
  );
}

export function RolesForm({ client, onClose }: { client: Client; onClose: () => void }) {
  const grants = useGrants(client.id);
  const roles = useRoles();
  if (roles.status === 'error' || grants.status === 'error')
    return (
      <Blocked
        onClose={onClose}
        message={t(
          'settings.clients.roles.cannotRead',
          'The roles could not be read. You need the right to manage roles, and to manage service clients.',
        )}
      />
    );
  if (roles.status === 'pending' || grants.status === 'pending')
    return (
      <p role="status" className={`${QUIET} p-6`}>
        {t('settings.clients.roles.loading', 'Loading…')}
      </p>
    );
  const saved = rowsOfGrants(grants.data);
  if (saved === null)
    return (
      <Blocked
        onClose={onClose}
        message={t(
          'settings.clients.roles.unreadable',
          'This client has access that this screen cannot show, so it cannot be changed here. Disabling the client still stops all of its access.',
        )}
      />
    );
  return <RolesEditor client={client} saved={saved} roles={roles.data.data} onClose={onClose} />;
}

function RolesEditor({
  client,
  saved,
  roles,
  onClose,
}: {
  client: Client;
  saved: AssignmentRow[];
  roles: Role[];
  onClose: () => void;
}) {
  const queryClient = useQueryClient();
  const locations = useLocationsQuery();
  const [rows, setRows] = useState<AssignmentRow[]>(saved);
  const [problem, setProblem] = useState<string | null>(null);
  const [placeError, setPlaceError] = useState<string | null>(null);
  const [stepUp, setStepUp] = useState(false);
  const write = useClientWrite<{ role_assignments: ClientAssignment[] }, unknown>({
    send: (body, h) => replaceRoles(client.id, body.role_assignments, h),
    onStepUp: setStepUp,
  });
  // the roles a client can hold, and any it holds now (so it can be seen and taken away)
  const held = new Set(saved.map((r) => r.role));
  const offered = [...clientRoles(roles), ...roles.filter((r) => !r.client_allowed && held.has(r.id))];
  const roleOptions: SelectOption[] = offered.map((r) => ({ id: r.id, label: r.name }));
  const whereOptions: SelectOption[] = [
    { id: TENANT, label: t('settings.team.where.all', 'Whole workspace') },
    ...(locations.data ?? []).map((l) => ({ id: l.id, label: l.name })),
  ];
  const chosen = offered.filter((r) => rows.some((x) => x.role === r.id));
  const allowed = [
    ...new Map(chosen.flatMap((r) => r.permissions).map((p) => [p.key, p.description] as const)).values(),
  ];
  const more = widens(saved, rows);
  const edited = () => {
    setProblem(null);
    setPlaceError(null);
    setStepUp(false);
  };
  const submit = async () => {
    const made = grantsBody(rows);
    if ('problem' in made) {
      if (made.problem === 'place') {
        setProblem(null);
        setPlaceError(made.uid);
        return;
      }
      setPlaceError(null);
      setProblem(problemText(made.problem));
      return;
    }
    const done = await write.submit({ role_assignments: made.body });
    if (done) {
      void queryClient.invalidateQueries({ queryKey: [CLIENTS] });
      onClose();
      toast(t('settings.clients.roles.saved', 'Roles of the client changed'));
    }
  };
  return (
    <SheetForm
      write={{ ...write, message: write.message ?? problem }}
      {...(stepUp ? { action: <SecondFactorLink /> } : {})}
      submitLabel={
        saved.length === 0
          ? t('settings.clients.role.give', 'Give role')
          : t('settings.clients.roles.save', 'Save roles')
      }
      pendingLabel={t('form.saving', 'Saving…')}
      onSubmit={() => void submit()}
      onCancel={onClose}
      onReload={() => void write.refresh()}
    >
      <Note
        tone="info"
        state="roles-warning"
        title={t('settings.clients.roles.warnTitle', 'Before you change the roles')}
      >
        <p>
          {t(
            'settings.clients.roles.warn',
            'The roles listed here are the complete set. A role you take out is taken away from the client, and it stops working at the client’s next request. You can give or take away only rights that you hold yourself.',
          )}
        </p>
        <p>
          {t('settings.clients.roles.stepUp', 'This needs a second factor verified in the last 10 minutes.')}
        </p>
      </Note>
      {more ? (
        <Note
          tone="warning"
          state="roles-widen"
          title={t('settings.clients.roles.widenTitle', 'This gives the client more access')}
        >
          <p>
            {t(
              'settings.clients.roles.widen',
              'With these roles the client can reach records it cannot reach today. Check the place of each role before you save.',
            )}
          </p>
        </Note>
      ) : null}
      {rows.length === 0 ? (
        <p className={QUIET}>
          {t(
            'settings.clients.roles.none',
            'No role. Without a role the client can do nothing: whatever it asks, the answer is no.',
          )}
        </p>
      ) : null}
      <RoleRows
        rows={rows}
        onRows={setRows}
        roleOptions={roleOptions}
        whereOptions={whereOptions}
        placeError={placeError}
        onEdit={edited}
      />
      {allowed.length > 0 ? (
        <div className="flex flex-col gap-1" data-role-allows>
          <p className="text-[length:var(--text-sm)] font-medium text-[var(--color-ink)]">
            {t('settings.clients.roles.allows', 'With these roles the client may')}
          </p>
          <ul className={`${QUIET} list-disc ps-5`}>
            {allowed.map((d) => (
              <li key={d}>{d}</li>
            ))}
          </ul>
          <p className={QUIET}>{t('settings.clients.role.nothingElse', 'Nothing else.')}</p>
        </div>
      ) : null}
    </SheetForm>
  );
}
