// Team > People (UI1-13). API: GET /v1/members (`members.manage`), PATCH /v1/members/{id}: one change per
// request, either `status` (Deactivate ends the person's sessions and drops their roles at once; Reactivate brings them
// back with NO roles) or `role_assignments` (the whole new set, each a role for the whole workspace or for one
// Location; also needs `roles.manage`). Everything the API refuses is said in words: nobody can give out more than they
// hold (403), and nobody can change their own access (403). Deactivating stops access at the next request; work that is
// already running may finish, but its result is not handed to the person (PADR-039, PADR-074), and the dialog says so.
// The sign-in e-mail is shown only here, never in the address, the page title or browser storage. Inviting new staff
// (M10-13b) is the "Invite someone" button: team-invite.tsx. A new role row has no place until the admin chooses one
// (team-rules.ts), in the invite form and in this editor alike.

import { useQuery } from '@tanstack/react-query';
import { UserCog, UserPlus, Users } from 'lucide-react';
import { useEffect, useMemo, useRef, useState } from 'react';
import { api } from '@/api/client';
import type { components } from '@/api/schema.gen';
import { type ColumnDef, DataTable } from '@/components/patterns/data-table';
import { Badge } from '@/components/ui/badge';
import { Button } from '@/components/ui/button';
import { Icon } from '@/components/ui/icon';
import { toast } from '@/components/ui/toast';
import { ConfirmDialog } from '@/records/confirm-dialog';
import { EmptyPlace } from '@/records/display';
import { FormSheet, SheetForm } from '@/records/form-sheet';
import { useCursorList } from '@/records/hooks';
import { LoadMoreFooter } from '@/records/load-more-table';
import { useLocationsQuery } from '@/records/lookups';
import { RecordList } from '@/records/record-states';
import { t } from '@/records/t';
import { useWrite } from '@/records/write';
import { SettingsPage } from './frame';
import { findMember, type InviteFollowUp, InviteSheet } from './team-invite';
import { problemText, RoleRows, treatingLabel, useRoleChoices } from './team-role-rows';
import {
  type AssignmentRow,
  followUpRows,
  type MemberChange,
  type Place,
  placeOf,
  rolesProblem,
  rowsOf,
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

function RoleNotice({ children }: { children: React.ReactNode }) {
  return (
    <p
      role="status"
      className="rounded-[var(--radius-control)] border border-[var(--color-line)] bg-[var(--color-canvas)] p-3 text-[length:var(--text-sm)] text-[var(--color-ink)]"
    >
      {children}
    </p>
  );
}

function RolesForm({
  member,
  onClose,
  start,
}: {
  member: Member;
  onClose: () => void;
  /** after an invite: the rows the admin typed (so a failed save of them is not lost) and a note on why this opened */
  start?: { rows: AssignmentRow[] | null; notice: string };
}) {
  const { roles, roleOptions, whereOptions } = useRoleChoices(member.role_assignments.map((a) => a.role_id));
  // null: an assignment with a scope this screen cannot read; the editor is not offered (M10-11, fail closed)
  const [readable, setReadable] = useState(() => rowsOf(member));
  const [rows, setRows] = useState<AssignmentRow[]>(() =>
    readable === null ? [] : (start?.rows ?? readable),
  );
  const [problem, setProblem] = useState<string | null>(null);
  const [placeError, setPlaceError] = useState<string | null>(null);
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
    setPlaceError(null);
    setReadAgain(true);
    write.reset();
  }, [member, write]);
  const edited = () => {
    setProblem(null);
    setPlaceError(null);
    setReadAgain(false);
  };
  const submit = async () => {
    const made = toAssignments(rows);
    if ('problem' in made) {
      if (made.problem === 'place') {
        // the row says it, under its place: nothing is sent and no place is guessed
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
      onClose();
      toast(t('settings.team.roles.saved', 'Roles updated'));
    }
  };
  // Nothing can be edited: the roles cannot be read, or an assignment has a scope this screen cannot read (M10-11,
  // fail closed). SheetForm's locked mode shows the message with only a Close button, so mouse and touch can leave.
  const blocked =
    roles.status === 'error'
      ? rolesProblem(roles.error) === 'forbidden'
        ? t(
            'settings.team.roles.cannotRead',
            'The roles could not be read. You need permission to manage roles.',
          )
        : t('settings.team.roles.loadFailed', 'The roles could not be loaded. Close this and try again.')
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
      {start?.notice && !readAgain ? <RoleNotice>{start.notice}</RoleNotice> : null}
      {readAgain ? (
        <RoleNotice>
          {t(
            'settings.team.roles.readAgain',
            'Someone else changed this person’s roles. These are their roles now. Make your change again, then save.',
          )}
        </RoleNotice>
      ) : null}
      {rows.length === 0 ? (
        <p className="text-[length:var(--text-sm)] text-[var(--color-muted)]">
          {t(
            'settings.team.roles.none',
            'No roles. Without a role this person can sign in but sees nothing.',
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
    </SheetForm>
  );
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

/**
 * Cancel invite (M15-DEL3, PADR-107 point 10): DELETE /v1/memberships/invites/{id}. Shown only where the member list says
 * an invite is waiting (`invite_pending`, M15-DEL-F); a 404 (cancelled or used in the meantime) is still said in words. A
 * person who never joined leaves the list with it.
 */
/** The "Invite someone" button: where focus goes when a cancelled invite takes its row away. */
const INVITE_BUTTON_ID = 'team-invite-button';

function CancelInvite({ member, who }: { member: Member; who: string }) {
  const [open, setOpen] = useState(false);
  const write = useWrite<Record<string, never>, unknown>({
    resource: 'members',
    recordId: member.id,
    precondition: 'none',
    place: () => null,
    messageFor: (error) =>
      error.status === 404
        ? t(
            'settings.team.cancelInvite.none',
            'No invite is waiting for this person any more: they have just joined, or the invite was cancelled.',
          )
        : error.status === 403
          ? t(
              'settings.team.cancelInvite.forbidden',
              'You cannot cancel this invite: you would take away a role you could not give yourself.',
            )
          : null,
    send: (_body, h) =>
      api().DELETE('/v1/memberships/invites/{id}', {
        params: { path: { id: member.id }, header: { 'Idempotency-Key': h.idempotencyKey } },
      }),
  });
  return (
    <>
      <Button
        variant="ghost"
        size="sm"
        aria-label={t('settings.team.cancelInvite.named', 'Cancel invite for {who}', { who })}
        onPress={() => setOpen(true)}
      >
        {t('settings.team.cancelInvite', 'Cancel invite')}
      </Button>
      <ConfirmDialog
        open={open}
        // the row (or its button) goes with the invite: focus moves to "Invite someone", never to the page
        fallbackFocus={() => document.getElementById(INVITE_BUTTON_ID)}
        onClose={() => {
          write.reset();
          setOpen(false);
        }}
        title={t('settings.team.cancelInvite.title', 'Cancel the invite for {who}?', { who })}
        description={t(
          'settings.team.cancelInvite.description',
          'The invite link stops working. If this person never joined, they are taken off the list too.',
        )}
        confirmLabel={t('settings.team.cancelInvite.confirm', 'Cancel invite')}
        pendingLabel={t('settings.team.cancelInvite.pending', 'Cancelling…')}
        cancelLabel={t('settings.team.cancelInvite.keep', 'Keep invite')}
        destructive
        write={write}
        onConfirm={() =>
          void write.submit({}).then((done) => {
            if (done) {
              setOpen(false);
              toast(t('settings.team.cancelInvite.done', 'Invite cancelled'));
            }
          })
        }
      />
    </>
  );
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
          {member.role_assignments.length === 0
            ? t('settings.team.setRoles', 'Set roles')
            : t('settings.team.editRoles', 'Roles')}
        </Button>
      ) : null}
      {member.invite_pending ? <CancelInvite member={member} who={who} /> : null}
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

/** Rows and note for the editor after an invite: the member's real roles win over the typed ones (followUpRows). */
function followUpStart(member: Member, followUp: InviteFollowUp) {
  const { rows, notice } = followUpRows(rowsOf(member), followUp.typed);
  return {
    rows,
    notice:
      notice === 'existing'
        ? t(
            'settings.team.invite.existing',
            'This person already has roles here, so nothing was changed. A new invite was sent. These are their roles.',
          )
        : t(
            'settings.team.invite.rolesFailed',
            'The invite was sent, but the roles were not saved. Until you save them this person can sign in and sees nothing. Check the roles and save.',
          ),
  };
}

/** After an invite whose roles still need the admin: the role editor for that member, with a note on why it opened. */
function FollowUpSheet({ followUp, onClose }: { followUp: InviteFollowUp | null; onClose: () => void }) {
  const id = followUp?.id ?? '';
  // read through the members list (there is no single-member route); ['members', ...] so a save reads it again
  const found = useQuery({
    queryKey: ['members', 'one', id],
    enabled: followUp !== null,
    retry: false,
    queryFn: () => findMember(id),
  });
  const member = found.data ?? null;
  return (
    <FormSheet
      open={followUp !== null}
      onClose={onClose}
      title={t('settings.team.roles.title', 'Roles')}
      {...(member
        ? {
            description: t(
              'settings.team.roles.description',
              'This replaces all of the roles this person has. You can only give roles that you hold yourself.',
            ),
          }
        : {})}
    >
      {member && followUp ? (
        <RolesForm member={member} onClose={onClose} start={followUpStart(member, followUp)} />
      ) : (
        <div className="flex flex-col gap-4 p-6">
          <p
            role={found.isError || found.isSuccess ? 'alert' : 'status'}
            className="text-[length:var(--text-sm)] text-[var(--color-muted)]"
          >
            {found.isError || found.isSuccess
              ? t(
                  'settings.team.followUp.missing',
                  'This person could not be found in the list. Close this and open their row to set roles.',
                )
              : t('states.loading', 'Loading')}
          </p>
          <div>
            <Button variant="outline" onPress={onClose}>
              {t('form.close', 'Close')}
            </Button>
          </div>
        </div>
      )}
    </FormSheet>
  );
}

export function Component() {
  const [inviting, setInviting] = useState(false);
  const [followUp, setFollowUp] = useState<InviteFollowUp | null>(null);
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
            <span className="flex flex-wrap items-center gap-1">
              <Badge variant="outline">{t('settings.team.active', 'Active')}</Badge>
              {row.original.invite_pending ? (
                <Badge variant="secondary">{t('settings.team.inviteWaiting', 'Invite waiting')}</Badge>
              ) : null}
            </span>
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
      title={t('settings.team.title', 'People')}
      description={t(
        'settings.team.description',
        'The staff who can sign in to this workspace, and what each can do.',
      )}
      {...(list.status === 'success' && !list.hasNextPage ? { count: rows.length } : {})}
      actions={
        <Button id={INVITE_BUTTON_ID} onPress={() => setInviting(true)}>
          <Icon icon={UserPlus} name="UserPlus" className="size-4" />
          {t('settings.team.invite', 'Invite someone')}
        </Button>
      }
    >
      <InviteSheet open={inviting} onClose={() => setInviting(false)} onFollowUp={setFollowUp} />
      <FollowUpSheet followUp={followUp} onClose={() => setFollowUp(null)} />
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
            aria-label={t('settings.team.title', 'People')}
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
        </div>
      </RecordList>
    </SettingsPage>
  );
}
