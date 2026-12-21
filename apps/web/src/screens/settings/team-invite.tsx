// Invite someone (M10-13b): an e-mail and, optionally, roles with a place each. The steps, in order:
//   1. check the form here (an address; every row has a role and a place) so a refused row sends NOTHING;
//   2. POST /v1/memberships/invites {email}: creates the Membership and mails a single-use link. It grants no role;
//   3. find the new member in GET /v1/members (its ETag is what the next step needs);
//   4. PATCH /v1/members/{id} with the whole role set: the one place the escalation rule is enforced (PADR-040).
// A member who ALREADY holds roles is never patched here (re-inviting must not overwrite their access): the role editor
// opens with a note instead. A failed step 3 or 4 leaves a member with no roles, which fails closed (they sign in and
// see nothing): the editor opens with the typed rows and a note, so the admin can set the roles again.
// The address is held in this form's memory only: never in the address bar, the title, browser storage or a query key.

import { useQueryClient } from '@tanstack/react-query';
import { useRef, useState } from 'react';
import { api, unwrap } from '@/api/client';
import type { components } from '@/api/schema.gen';
import { FormField } from '@/components/patterns/form-pattern';
import { ErrorState, LoadingState } from '@/components/patterns/states';
import { Input } from '@/components/ui/input';
import { toast } from '@/components/ui/toast';
import { FormSheet, SheetForm } from '@/records/form-sheet';
import { t } from '@/records/t';
import { useWrite } from '@/records/write';
import { problemText, RoleRows, useRoleChoices } from './team-role-rows';
import { type AssignmentRow, rolesProblem, type SentAssignment, toAssignments } from './team-rules';

type Member = components['schemas']['Member'];
type Accepted = components['schemas']['InviteAccepted'];

/** What the Team screen opens after an invite when the roles still need the admin: the editor for that member. */
export interface InviteFollowUp {
  id: string;
  /** the rows the admin typed. The editor offers them only if the member holds no roles when it reads them (followUpRows) */
  typed: AssignmentRow[];
}

const MAX_PAGES = 50;

/** One member by id, read through GET /v1/members (there is no single-member route). null when it is not found. */
export async function findMember(id: string): Promise<Member | null> {
  let cursor: string | null = null;
  for (let page = 0; page < MAX_PAGES; page++) {
    const list: { data: Member[]; next_cursor?: string | null } = await api()
      .GET('/v1/members', { params: { query: cursor ? { cursor } : {} } })
      .then(unwrap);
    const found = list.data.find((m) => m.id === id);
    if (found) return found;
    cursor = list.next_cursor ?? null;
    if (!cursor) return null;
  }
  return null;
}

type RolesOutcome = 'saved' | 'existing' | 'failed';

async function giveRoles(id: string, body: SentAssignment[]): Promise<RolesOutcome> {
  try {
    const member = await findMember(id);
    if (!member) return 'failed';
    if (member.role_assignments.length > 0) return 'existing';
    await api()
      .PATCH('/v1/members/{id}', {
        params: {
          path: { id },
          header: { 'If-Match': member.etag, 'Idempotency-Key': crypto.randomUUID() },
        },
        body: { role_assignments: body },
      })
      .then(unwrap);
    return 'saved';
  } catch {
    return 'failed';
  }
}

const ADDRESS = /^[^\s@]+@[^\s@]+$/;

function InviteForm({
  onClose,
  onFollowUp,
}: {
  onClose: () => void;
  onFollowUp: (f: InviteFollowUp) => void;
}) {
  const queryClient = useQueryClient();
  const { roles, roleOptions, whereOptions } = useRoleChoices();
  const [email, setEmail] = useState('');
  const [emailError, setEmailError] = useState<string | undefined>();
  const [rows, setRows] = useState<AssignmentRow[]>([]);
  const [problem, setProblem] = useState<string | null>(null);
  const [placeError, setPlaceError] = useState<string | null>(null);
  const [following, setFollowing] = useState(false);
  const busy = useRef(false);
  const write = useWrite<{ email: string }, Accepted>({
    resource: 'members',
    place: (field) => (field === 'email' ? 'email' : null),
    send: (body) => api().POST('/v1/memberships/invites', { body }),
  });
  // someone without `roles.manage` cannot read the roles: they can still invite, and set roles later
  const rolesError = roles.status === 'error' ? rolesProblem(roles.error) : null;

  const submit = async () => {
    if (busy.current) return;
    const address = email.trim();
    if (!ADDRESS.test(address)) {
      setEmailError(t('settings.team.invite.email.required', 'Enter the person’s e-mail address.'));
      return;
    }
    const made = toAssignments(rows);
    if ('problem' in made) {
      if (made.problem === 'place') {
        setProblem(null);
        setPlaceError(made.uid);
      } else {
        setPlaceError(null);
        setProblem(problemText(made.problem));
      }
      return; // nothing is sent: not even the invite
    }
    busy.current = true;
    setFollowing(true);
    try {
      const invited = await write.submit({ email: address });
      if (!invited) return;
      if (made.body.length === 0) {
        onClose();
        toast(t('settings.team.invite.sentNoRoles', 'Invite sent. They have no roles yet.'));
        return;
      }
      const outcome = await giveRoles(invited.membership_id, made.body);
      await queryClient.invalidateQueries({ queryKey: ['members'] });
      if (outcome === 'saved') {
        onClose();
        toast(t('settings.team.invite.sent', 'Invite sent, with roles.'));
        return;
      }
      onClose();
      onFollowUp({ id: invited.membership_id, typed: rows });
    } finally {
      busy.current = false;
      setFollowing(false);
    }
  };

  return (
    <SheetForm
      write={{ ...write, message: write.message ?? problem, pending: write.pending || following }}
      submitLabel={t('settings.team.invite.submit', 'Send invite')}
      pendingLabel={t('settings.team.invite.sending', 'Sending…')}
      onSubmit={() => void submit()}
      onCancel={onClose}
      onReload={() => undefined}
    >
      <FormField
        name="email"
        label={t('settings.team.invite.email', 'E-mail')}
        type="email"
        value={email}
        onChange={(v) => {
          setEmail(v);
          setEmailError(undefined);
        }}
        error={emailError}
        isRequired
        validationBehavior="aria"
        autoFocus
      >
        <Input dir="ltr" autoComplete="off" inputMode="email" spellCheck={false} />
      </FormField>
      <div className="flex flex-col gap-3">
        <h3 className="text-[length:var(--text-sm)] font-medium text-[var(--color-ink)]">
          {t('settings.team.roles.title', 'Roles')}
        </h3>
        {roles.status === 'pending' ? (
          <LoadingState variant="list" rows={2} />
        ) : rolesError === 'forbidden' ? (
          <p className="text-[length:var(--text-sm)] text-[var(--color-muted)]">
            {t(
              'settings.team.invite.rolesUnavailable',
              'You need permission to manage roles to choose one now. You can send the invite and set roles later.',
            )}
          </p>
        ) : rolesError === 'error' ? (
          <ErrorState
            title={t('settings.team.invite.rolesError', 'The roles could not be loaded')}
            description={t(
              'settings.team.invite.rolesErrorBody',
              'Try again. You can also send the invite now and set roles later.',
            )}
            onRetry={() => void roles.refetch()}
          />
        ) : (
          <>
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
              onEdit={() => {
                setProblem(null);
                setPlaceError(null);
              }}
            />
          </>
        )}
      </div>
    </SheetForm>
  );
}

export function InviteSheet({
  open,
  onClose,
  onFollowUp,
}: {
  open: boolean;
  onClose: () => void;
  onFollowUp: (f: InviteFollowUp) => void;
}) {
  return (
    <FormSheet
      open={open}
      onClose={onClose}
      title={t('settings.team.invite.title', 'Invite someone')}
      description={t(
        'settings.team.invite.description',
        'They get an e-mail with a sign-in link that works once and expires. Roles are saved after the invite is sent.',
      )}
      fields={2}
    >
      <InviteForm onClose={onClose} onFollowUp={onFollowUp} />
    </FormSheet>
  );
}
