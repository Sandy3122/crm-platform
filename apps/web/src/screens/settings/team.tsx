// Settings > Workspace > Team (UI1-13). API: GET /v1/members (`members.manage`), PATCH /v1/members/{id}: one change per
// request, either `status` (Deactivate ends the person's sessions and drops their roles at once; Reactivate brings them
// back with NO roles) or `role_assignments` (the whole new set, each a role for the whole workspace or for one
// Location; also needs `roles.manage`). Everything the API refuses is said in words: nobody can give out more than they
// hold (403), and nobody can change their own access (403). Deactivating stops access at the next request; work that is
// already running may finish, but its result is not handed to the person (PADR-039, PADR-074), and the dialog says so.
// The sign-in e-mail is shown only here, never in the address, the page title or browser storage. NOT built: inviting new
// staff (the invite route is not available in this deployment yet).
import { Plus, Trash2, UserCog, Users } from 'lucide-react';
import { useMemo, useState } from 'react';
import { api } from '@/api/client';
import type { components } from '@/api/schema.gen';
import { type ColumnDef, DataTable } from '@/components/patterns/data-table';
import { Badge } from '@/components/ui/badge';
import { Button } from '@/components/ui/button';
import { Icon } from '@/components/ui/icon';
import { toast } from '@/components/ui/toast';
import { ConfirmDialog } from '@/records/confirm-dialog';
import { EmptyPlace } from '@/records/display';
import { SelectField } from '@/records/form-fields';
import { FormSheet, SheetForm } from '@/records/form-sheet';
import { useCursorList } from '@/records/hooks';
import { LoadMoreFooter } from '@/records/load-more-table';
import { useLocationsQuery } from '@/records/lookups';
import { RecordList } from '@/records/record-states';
import { useRoles } from '@/records/roles';
import { t } from '@/records/t';
import { useWrite } from '@/records/write';
import { SettingsPage } from './frame';

type Member = components['schemas']['Member'];
/** The body of PATCH /v1/members/{id}: one change per request. */
type Patch = {
  status?: 'active' | 'removed';
  role_assignments?: (
    | { role_id: string; scope_type: 'tenant' }
    | { role_id: string; scope_type: 'location'; location_id: string }
  )[];
};
type Written = components['schemas']['MemberWritten'];

const TENANT = 'tenant';

/** One row of the role editor: a role and where it applies ('tenant' = the whole workspace, or a Location id). */
export interface AssignmentRow {
  /** only to key the row in the editor; never sent */
  uid: string;
  role: string;
  where: string;
}

export function rowsOf(member: Pick<Member, 'role_assignments'>): AssignmentRow[] {
  return member.role_assignments.map((a, i) => ({
    uid: `saved-${i}`,
    role: a.role_id,
    where: a.scope_type === 'tenant' || !a.location_id ? TENANT : a.location_id,
  }));
}

/** The API body for the rows, or the first problem in words. A role cannot be listed twice for the same place. */
export function toAssignments(
  rows: AssignmentRow[],
): { body: Patch['role_assignments'] } | { problem: 'pick' | 'twice' } {
  const seen = new Set<string>();
  const out: NonNullable<Patch['role_assignments']> = [];
  for (const r of rows) {
    if (!r.role) return { problem: 'pick' };
    const key = `${r.role}|${r.where}`;
    if (seen.has(key)) return { problem: 'twice' };
    seen.add(key);
    out.push(
      r.where === TENANT
        ? { role_id: r.role, scope_type: 'tenant' }
        : { role_id: r.role, scope_type: 'location', location_id: r.where },
    );
  }
  return { body: out };
}

function useMemberWrite(member: Member) {
  return useWrite<Patch, Written>({
    resource: 'members',
    recordId: member.id,
    etag: member.etag,
    deferRefresh: true,
    place: () => null,
    send: (body, h) =>
      api().PATCH('/v1/members/{id}', {
        params: {
          path: { id: member.id },
          header: { 'If-Match': h.ifMatch ?? '', 'Idempotency-Key': h.idempotencyKey },
        },
        body,
      }),
  });
}

function RolesForm({ member, onClose }: { member: Member; onClose: () => void }) {
  const roles = useRoles();
  const locations = useLocationsQuery();
  const [rows, setRows] = useState<AssignmentRow[]>(() => rowsOf(member));
  const [problem, setProblem] = useState<string | null>(null);
  const write = useMemberWrite(member);
  const roleOptions = (roles.data?.data ?? []).map((r) => ({ id: r.id, label: r.name }));
  const whereOptions = [
    { id: TENANT, label: t('settings.team.where.all', 'Whole workspace') },
    ...(locations.data ?? []).map((l) => ({ id: l.id, label: l.name })),
  ];
  const set = (i: number, next: Partial<AssignmentRow>) => {
    setProblem(null);
    setRows((all) => all.map((r, n) => (n === i ? { ...r, ...next } : r)));
  };
  const submit = async () => {
    const made = toAssignments(rows);
    if ('problem' in made) {
      setProblem(
        made.problem === 'pick'
          ? t('settings.team.roles.pick', 'Choose a role for every row, or remove the row.')
          : t('settings.team.roles.twice', 'The same role is listed twice for the same place.'),
      );
      return;
    }
    const done = await write.submit({ role_assignments: made.body });
    if (done) {
      onClose();
      toast(t('settings.team.roles.saved', 'Roles updated'));
    }
  };
  if (roles.status === 'error') {
    return (
      <p role="alert" className="text-[length:var(--text-sm)] text-[var(--color-danger)]">
        {t(
          'settings.team.roles.cannotRead',
          'The roles could not be read. You need permission to manage roles.',
        )}
      </p>
    );
  }
  return (
    <SheetForm
      write={{ ...write, message: write.message ?? problem }}
      submitLabel={t('form.save', 'Save changes')}
      pendingLabel={t('form.saving', 'Saving…')}
      onSubmit={() => void submit()}
      onCancel={onClose}
      onReload={() => void write.refresh().then(() => write.reload())}
    >
      {rows.length === 0 ? (
        <p className="text-[length:var(--text-sm)] text-[var(--color-muted)]">
          {t(
            'settings.team.roles.none',
            'No roles. Without a role this person can sign in but sees nothing.',
          )}
        </p>
      ) : null}
      {rows.map((row, i) => (
        <div
          key={row.uid}
          className="flex flex-col gap-2 rounded-[var(--radius-panel)] border border-[var(--color-line)] p-3"
        >
          <SelectField
            name={`role_${i}`}
            label={t('settings.team.role', 'Role')}
            value={row.role || '__none__'}
            options={roleOptions}
            placeholder={t('settings.team.role.pick', 'Choose a role')}
            onChange={(v) => set(i, { role: v })}
          />
          <SelectField
            name={`where_${i}`}
            label={t('settings.team.where', 'Applies to')}
            value={row.where}
            options={whereOptions}
            onChange={(v) => set(i, { where: v })}
          />
          <div>
            <Button
              variant="ghost"
              size="sm"
              onPress={() => {
                setProblem(null);
                setRows((all) => all.filter((_, n) => n !== i));
              }}
            >
              <Icon icon={Trash2} name="Trash2" className="size-4" />
              {t('settings.team.roles.remove', 'Remove this role')}
            </Button>
          </div>
        </div>
      ))}
      <div>
        <Button
          variant="outline"
          onPress={() => {
            setProblem(null);
            setRows((all) => [...all, { uid: `new-${crypto.randomUUID()}`, role: '', where: TENANT }]);
          }}
        >
          <Icon icon={Plus} name="Plus" className="size-4" />
          {t('settings.team.roles.add', 'Add a role')}
        </Button>
      </div>
    </SheetForm>
  );
}

function RowActions({ member }: { member: Member }) {
  const [editing, setEditing] = useState(false);
  const [confirming, setConfirming] = useState(false);
  const write = useMemberWrite(member);
  const active = member.status === 'active';
  const who = member.email ?? t('settings.team.thisPerson', 'this person');
  return (
    <div className="flex flex-wrap items-center justify-end gap-1">
      {active ? (
        <Button variant="ghost" size="sm" onPress={() => setEditing(true)}>
          <Icon icon={UserCog} name="UserCog" className="size-4" />
          {t('settings.team.editRoles', 'Roles')}
        </Button>
      ) : null}
      {active ? (
        <Button variant="ghost" size="sm" onPress={() => setConfirming(true)}>
          {t('settings.team.deactivate', 'Deactivate')}
        </Button>
      ) : (
        <div className="flex flex-col items-end gap-1">
          <Button
            variant="ghost"
            size="sm"
            isPending={write.pending}
            onPress={() =>
              void write.submit({ status: 'active' }).then((done) => {
                if (done) toast(t('settings.team.reactivated', 'Reactivated with no roles'));
              })
            }
          >
            {t('settings.team.reactivate', 'Reactivate')}
          </Button>
          {write.message ? (
            <p
              role="alert"
              className="max-w-64 text-end text-[length:var(--text-xs)] text-[var(--color-danger)]"
            >
              {write.message}
            </p>
          ) : null}
        </div>
      )}
      <FormSheet
        open={editing}
        onClose={() => setEditing(false)}
        title={t('settings.team.roles.title', 'Roles')}
        description={t(
          'settings.team.roles.description',
          'This replaces all of the roles this person has. You can only give roles that you hold yourself.',
        )}
      >
        <RolesForm member={member} onClose={() => setEditing(false)} />
      </FormSheet>
      <ConfirmDialog
        open={confirming}
        onClose={() => {
          write.reset();
          setConfirming(false);
        }}
        title={t('settings.team.deactivate.title', 'Deactivate {who}?', { who })}
        description={t(
          'settings.team.deactivate.description',
          'Access ends at their next request and their roles are removed. Work that is already running may finish, but its result is not handed to them. You can reactivate them later; they start with no roles.',
        )}
        confirmLabel={t('settings.team.deactivate.confirm', 'Deactivate')}
        pendingLabel={t('settings.team.deactivating', 'Deactivating…')}
        destructive
        write={write}
        onConfirm={() =>
          void write.submit({ status: 'removed' }).then((done) => {
            if (done) {
              setConfirming(false);
              toast(t('settings.team.deactivated', 'Deactivated'));
            }
          })
        }
      />
    </div>
  );
}

export function Component() {
  const list = useCursorList({
    key: ['members', 'list'],
    fetcher: (cursor) => api().GET('/v1/members', { params: { query: cursor ? { cursor } : {} } }),
  });
  const locations = useLocationsQuery();
  const where = useMemo(() => new Map((locations.data ?? []).map((l) => [l.id, l.name])), [locations.data]);
  const rows = useMemo(
    () => [
      ...list.rows.filter((m) => m.status === 'active'),
      ...list.rows.filter((m) => m.status !== 'active'),
    ],
    [list.rows],
  );
  const columns = useMemo<ColumnDef<Member>[]>(
    () => [
      {
        id: 'person',
        accessorFn: (m) => m.email ?? '',
        header: t('settings.team.col.person', 'Person'),
        // the address is the server's, shown as it is; dir="auto" keeps it readable in right-to-left
        cell: ({ row }) =>
          row.original.email ? (
            <span dir="auto" className="font-medium text-[var(--color-ink)]">
              {row.original.email}
            </span>
          ) : (
            <span className="text-[var(--color-muted)]">{t('settings.team.noEmail', 'Staff member')}</span>
          ),
      },
      {
        id: 'status',
        accessorFn: (m) => m.status,
        header: t('settings.team.col.status', 'Status'),
        cell: ({ row }) =>
          row.original.status === 'active' ? (
            <Badge variant="outline">{t('settings.team.active', 'Active')}</Badge>
          ) : (
            <Badge variant="secondary">{t('settings.team.removed', 'Deactivated')}</Badge>
          ),
      },
      {
        id: 'roles',
        header: t('settings.team.col.roles', 'Roles'),
        enableSorting: false,
        cell: ({ row }) =>
          row.original.role_assignments.length === 0 ? (
            <span className="text-[var(--color-muted)]">{t('settings.team.noRoles', 'No roles')}</span>
          ) : (
            <ul className="flex flex-col gap-0.5">
              {row.original.role_assignments.map((a) => (
                <li key={`${a.role_id}|${a.location_id ?? TENANT}`}>
                  {a.role_name}
                  <span className="text-[var(--color-muted)]">
                    {' · '}
                    {a.scope_type === 'tenant' || !a.location_id
                      ? t('settings.team.where.all', 'Whole workspace')
                      : (where.get(a.location_id) ?? t('settings.team.where.other', 'One Location'))}
                  </span>
                </li>
              ))}
            </ul>
          ),
      },
      {
        id: 'actions',
        header: () => <span className="sr-only">{t('settings.team.col.actions', 'Actions')}</span>,
        enableSorting: false,
        meta: { align: 'end' },
        cell: ({ row }) => <RowActions member={row.original} />,
      },
    ],
    [where],
  );
  return (
    <SettingsPage
      title={t('settings.team.title', 'Team')}
      description={t(
        'settings.team.description',
        'The staff who can sign in to this workspace, and what each can do.',
      )}
      {...(list.status === 'success' && !list.hasNextPage ? { count: rows.length } : {})}
    >
      <RecordList
        query={list}
        isEmpty={rows.length === 0}
        padded={false}
        empty={
          <EmptyPlace
            icon={Users}
            iconName="Users"
            title={t('settings.team.empty.title', 'No staff yet')}
            description={t('settings.team.empty.description', 'Staff who can sign in appear here.')}
          />
        }
      >
        <div className="flex flex-col">
          <DataTable
            aria-label={t('settings.team.title', 'Team')}
            columns={columns}
            data={rows}
            getRowId={(m) => m.id}
            pagination={{
              pageIndex: 0,
              pageSize: Math.max(rows.length, 1),
              total: rows.length,
              onPageChange: () => {},
            }}
            showPagination={false}
            maxBodyHeight="65svh"
            density="compact"
          />
          <LoadMoreFooter list={list} />
          <p className="mt-3 text-[length:var(--text-sm)] text-[var(--color-muted)]">
            {t('settings.team.inviteNote', 'Inviting new staff is not available here yet.')}
          </p>
        </div>
      </RecordList>
    </SettingsPage>
  );
}
