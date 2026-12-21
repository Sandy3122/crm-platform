// Settings > Workspace > Team (UI1-13). API: GET /v1/members (`members.manage`), PATCH /v1/members/{id}: one change per
// request, either `status` (Deactivate ends the person's sessions and drops their roles at once; Reactivate brings them
// back with NO roles) or `role_assignments` (the whole new set, each a role for the whole workspace or for one
// Location; also needs `roles.manage`). Everything the API refuses is said in words: nobody can give out more than they
// hold (403), and nobody can change their own access (403). Deactivating stops access at the next request; work that is
// already running may finish, but its result is not handed to the person (PADR-039, PADR-074), and the dialog says so.
// The sign-in e-mail is shown only here, never in the address, the page title or browser storage. NOT built: inviting new
// staff (the invite route is not available in this deployment yet).
import { Plus, Trash2, UserCog, Users } from 'lucide-react';
import { useEffect, useMemo, useRef, useState } from 'react';
import { api } from '@/api/client';
import type { components } from '@/api/schema.gen';
import { type ColumnDef, DataTable } from '@/components/patterns/data-table';
import { Badge } from '@/components/ui/badge';
import { Button } from '@/components/ui/button';
import { Icon } from '@/components/ui/icon';
import { toast } from '@/components/ui/toast';
import { entityLabel } from '@/nav/labels';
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
import {
  type AssignmentRow,
  type MemberChange,
  type Place,
  placeOf,
  rowsOf,
  TENANT,
  TREATING,
  toAssignments,
} from './team-rules';

type Member = components['schemas']['Member'];
type Written = components['schemas']['MemberWritten'];

function useMemberWrite(member: Member) {
  return useWrite<MemberChange, Written>({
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
  // null: an assignment with a scope this screen cannot read; the editor is not offered (M10-11, fail closed)
  const [readable, setReadable] = useState(() => rowsOf(member));
  const [rows, setRows] = useState<AssignmentRow[]>(() => readable ?? []);
  const [problem, setProblem] = useState<string | null>(null);
  const [readAgain, setReadAgain] = useState(false);
  const write = useMemberWrite(member);
  // After a 412 Reload the list is read again and this member arrives with a new ETag. A save replaces the WHOLE set,
  // so the rows are read again from the fresh member, and the scope check runs again: the old rows are never sent
  // under the new ETag, which would silently undo another admin's change (M10-11 isolation audit).
  const shownEtag = useRef(member.etag);
  useEffect(() => {
    if (member.etag === shownEtag.current) return;
    shownEtag.current = member.etag;
    const next = rowsOf(member);
    setReadable(next);
    setRows(next ?? []);
    setProblem(null);
    setReadAgain(true);
    write.reset();
  }, [member, write]);
  const roleOptions = (roles.data?.data ?? []).map((r) => ({ id: r.id, label: r.name }));
  const whereOptions = [
    { id: TENANT, label: t('settings.team.where.all', 'Whole workspace') },
    { id: TREATING, label: treatingLabel() },
    ...(locations.data ?? []).map((l) => ({ id: l.id, label: l.name })),
  ];
  const set = (i: number, next: Partial<AssignmentRow>) => {
    setProblem(null);
    setReadAgain(false);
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
  // Nothing can be edited: the roles cannot be read, or an assignment has a scope this screen cannot read (M10-11,
  // fail closed). SheetForm's locked mode shows the message with only a Close button, so mouse and touch can leave.
  const blocked =
    roles.status === 'error'
      ? t(
          'settings.team.roles.cannotRead',
          'The roles could not be read. You need permission to manage roles.',
        )
      : readable === null
        ? t(
            'settings.team.roles.unreadable',
            'This person has access this screen cannot show, so it cannot be changed here. Deactivate still stops all of their access at once.',
          )
        : null;
  if (blocked) {
    return (
      <SheetForm
        write={{ ...write, message: blocked, locked: true }}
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
  return (
    <SheetForm
      write={{ ...write, message: write.message ?? problem }}
      submitLabel={t('form.save', 'Save changes')}
      pendingLabel={t('form.saving', 'Saving…')}
      onSubmit={() => void submit()}
      onCancel={onClose}
      onReload={() => void write.refresh()}
    >
      {readAgain ? (
        <p
          role="status"
          className="rounded-[var(--radius-control)] border border-[var(--color-line)] bg-[var(--color-canvas)] p-3 text-[length:var(--text-sm)] text-[var(--color-ink)]"
        >
          {t(
            'settings.team.roles.readAgain',
            'Someone else changed this person’s roles. These are their roles now. Make your change again, then save.',
          )}
        </p>
      ) : null}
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

/** "Patients they treat" with the tenant's own word for Contacts (DESIGN_SYSTEM §6: record words from nav/labels). */
function treatingLabel(): string {
  return t('settings.team.where.treating', '{contacts} they treat', {
    contacts: entityLabel('contact', 'many'),
  });
}

/** The words for where a role applies; a scope this screen cannot read is never called the whole workspace. */
function placeLabel(place: Place, names: Map<string, string>): string {
  switch (place.kind) {
    case 'tenant':
      return t('settings.team.where.all', 'Whole workspace');
    case 'treating':
      return treatingLabel();
    case 'location':
      return names.get(place.id) ?? t('settings.team.where.other', 'One Location');
    default:
      return t('settings.team.where.unknown', 'Other access');
  }
}

function RowActions({ member }: { member: Member }) {
  const editable = useMemo(() => rowsOf(member) !== null, [member]);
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
        description={
          editable
            ? t(
                'settings.team.roles.description',
                'This replaces all of the roles this person has. You can only give roles that you hold yourself.',
              )
            : undefined
        }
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
                <li key={`${a.role_id}|${a.scope_type}|${a.location_id ?? ''}`}>
                  {a.role_name}
                  <span className="text-[var(--color-muted)]">
                    {' · '}
                    {placeLabel(placeOf(a), where)}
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
