// Our team (M17-18, PADR-102 points 3 and 6): the operators, for owners only. Invite one (they get an e-mail and set up
// their authenticator at the first sign-in), change a role, reset an authenticator, disable. Each action asks for a
// reason and the authenticator code (step-up). The last active owner cannot be disabled or demoted: the server refuses.
// Addresses are shown on this list to owners only; they are never put in the address bar, the title or storage.
import { type Operator, team } from '@ops/api/people';
import { ActionDialog } from '@ops/components/action-dialog';
import { PageStates } from '@ops/components/page-states';
import { LabeledSelect } from '@ops/components/why-fields';
import { isExactAddress, TEAM_REASONS } from '@ops/lib/people-rules';
import { peopleProblemWords, roleLabel, whenUtc } from '@ops/lib/people-words';
import { t } from '@ops/lib/t';
import { useTitle } from '@ops/lib/use-title';
import { canOpen, type OpsRole, ROLES } from '@ops/nav/menu';
import { session } from '@ops/session/store';
import { ShieldCheck } from 'lucide-react';
import { useCallback, useEffect, useRef, useState, useSyncExternalStore } from 'react';
import { useAnnouncer } from '@/components/patterns/announcer';
import { FormField } from '@/components/patterns/form-pattern';
import { Badge } from '@/components/ui/badge';
import { Button } from '@/components/ui/button';
import { Icon } from '@/components/ui/icon';
import { Input } from '@/components/ui/input';
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from '@/components/ui/table';

type Load = { kind: 'loading' } | { kind: 'error'; words: string } | { kind: 'ready'; items: Operator[] };
type Acting =
  | { kind: 'invite' }
  | { kind: 'role'; op: Operator }
  | { kind: 'reset'; op: Operator }
  | { kind: 'disable'; op: Operator }
  | { kind: 'resend'; op: Operator };

const addressId = (op: Operator) => `operator-${op.operatorId}`;
const inviteRanOut = (op: Operator) =>
  op.state === 'invited' && op.inviteExpiresAt !== null && Date.parse(op.inviteExpiresAt) <= Date.now();

export function TeamPage() {
  const me = useSyncExternalStore(session.subscribe, session.get);
  const title = t('ops.menu.team', 'Our team');
  useTitle(title);
  const allowed = canOpen(me?.role, 'team');
  return (
    <div className="mx-auto flex max-w-5xl flex-col gap-6">
      {allowed ? (
        <TeamWork title={title} myId={me?.operatorId ?? ''} />
      ) : (
        <>
          <h1 className="text-[length:var(--text-2xl)] font-semibold text-[var(--color-ink)]">{title}</h1>
          <PageStates state={{ kind: 'forbidden' }} />
        </>
      )}
    </div>
  );
}

function TeamWork({ title, myId }: { title: string; myId: string }) {
  const [load, setLoad] = useState<Load>({ kind: 'loading' });
  const [acting, setActing] = useState<Acting | null>(null);
  // after an action whose button goes away (Disable), focus lands on that operator's address, not on the page
  const [focusOn, setFocusOn] = useState<{ id: string; n: number } | null>(null);
  const caption = useRef<HTMLTableCaptionElement>(null);
  const { announce, region } = useAnnouncer();

  useEffect(() => {
    if (!focusOn || acting) return;
    const target = document.getElementById(focusOn.id);
    if (target) target.focus();
    else caption.current?.focus();
  }, [focusOn, acting]);
  const landOn = (op: Operator) => setFocusOn((f) => ({ id: addressId(op), n: (f?.n ?? 0) + 1 }));

  const refresh = useCallback(() => {
    setLoad({ kind: 'loading' });
    team.list().then(
      (r) => setLoad({ kind: 'ready', items: r.items }),
      (e) => setLoad({ kind: 'error', words: peopleProblemWords(e) }),
    );
  }, []);
  useEffect(refresh, [refresh]);

  const replace = (next: Operator) =>
    setLoad((l) =>
      l.kind === 'ready'
        ? {
            kind: 'ready',
            items: l.items.some((o) => o.operatorId === next.operatorId)
              ? l.items.map((o) => (o.operatorId === next.operatorId ? next : o))
              : [...l.items, next],
          }
        : l,
    );

  return (
    <>
      {region}
      <div className="flex flex-wrap items-center justify-between gap-3">
        <h1 className="text-[length:var(--text-2xl)] font-semibold text-[var(--color-ink)]">{title}</h1>
        {load.kind === 'ready' && (
          <Button onPress={() => setActing({ kind: 'invite' })}>
            {t('ops.team.invite.open', 'Invite an operator')}
          </Button>
        )}
      </div>
      {load.kind === 'loading' && <PageStates state={{ kind: 'loading' }} />}
      {load.kind === 'error' && (
        <PageStates state={{ kind: 'error', description: load.words, onRetry: refresh }} />
      )}
      {load.kind === 'ready' && load.items.length === 0 && (
        <PageStates
          state={{
            kind: 'empty',
            title: t('ops.team.empty.title', 'No operators yet'),
            description: t('ops.team.empty.description', 'Invite the people who run the platform with you.'),
            icon: <Icon icon={ShieldCheck} name="team" />,
          }}
        />
      )}
      {load.kind === 'ready' && load.items.length > 0 && (
        <div className="overflow-x-auto rounded-[var(--radius-panel)] border border-[var(--color-line)] bg-[var(--color-surface)]">
          <Table>
            <caption id="team-caption" ref={caption} tabIndex={-1} className="sr-only">
              {t('ops.team.caption', 'Operators of the console')}
            </caption>
            <TableHeader>
              <TableRow>
                <TableHead>{t('ops.team.col.address', 'Address')}</TableHead>
                <TableHead>{t('ops.team.col.role', 'Role')}</TableHead>
                <TableHead>{t('ops.team.col.state', 'State')}</TableHead>
                <TableHead>{t('ops.team.col.authenticator', 'Authenticator')}</TableHead>
                <TableHead>
                  <span className="sr-only">{t('ops.team.col.actions', 'Actions')}</span>
                </TableHead>
              </TableRow>
            </TableHeader>
            <TableBody>
              {load.items.map((op) => {
                const self = op.operatorId === myId;
                const live = op.state !== 'disabled';
                return (
                  <TableRow key={op.operatorId}>
                    <TableCell>
                      <span
                        id={addressId(op)}
                        tabIndex={-1}
                        dir="ltr"
                        className="rounded-[var(--radius-control)] outline-none focus-visible:outline-2 focus-visible:outline-[color:var(--color-focus)]"
                      >
                        {op.email ?? t('ops.team.addressUnavailable', 'Address cannot be shown')}
                      </span>
                      {self && (
                        <span className="ms-2 text-[length:var(--text-sm)] text-[var(--color-muted)]">
                          {t('ops.team.you', '(you)')}
                        </span>
                      )}
                    </TableCell>
                    <TableCell>{roleLabel(op.role)}</TableCell>
                    <TableCell>
                      <div className="flex flex-col items-start gap-1">
                        <StateBadge state={op.state} expired={inviteRanOut(op)} />
                        {op.state === 'invited' && op.inviteExpiresAt && !inviteRanOut(op) && (
                          <span className="text-[length:var(--text-sm)] text-[var(--color-muted)]">
                            {t('ops.team.inviteUntil', 'Open until {when}', {
                              when: whenUtc(op.inviteExpiresAt),
                            })}
                          </span>
                        )}
                      </div>
                    </TableCell>
                    <TableCell>
                      {op.authenticatorSet
                        ? t('ops.team.authenticator.set', 'Set up')
                        : t('ops.team.authenticator.unset', 'Not set up')}
                    </TableCell>
                    <TableCell>
                      {live && (
                        // each button names its operator for a screen reader (the address beside it)
                        <div className="flex flex-wrap justify-end gap-2">
                          {op.state === 'invited' && op.email && (
                            <Button
                              size="sm"
                              variant="ghost"
                              aria-describedby={addressId(op)}
                              onPress={() => setActing({ kind: 'resend', op })}
                            >
                              {t('ops.team.action.resend', 'Resend invite')}
                            </Button>
                          )}
                          <Button
                            size="sm"
                            variant="ghost"
                            aria-describedby={addressId(op)}
                            onPress={() => setActing({ kind: 'role', op })}
                          >
                            {t('ops.team.action.role', 'Change role')}
                          </Button>
                          {!self && op.authenticatorSet && (
                            <Button
                              size="sm"
                              variant="ghost"
                              aria-describedby={addressId(op)}
                              onPress={() => setActing({ kind: 'reset', op })}
                            >
                              {t('ops.team.action.reset', 'Reset authenticator')}
                            </Button>
                          )}
                          {/* not on your own row: another owner disables you */}
                          {!self && (
                            <Button
                              size="sm"
                              variant="ghost"
                              aria-describedby={addressId(op)}
                              onPress={() => setActing({ kind: 'disable', op })}
                            >
                              {t('ops.team.action.disable', 'Disable')}
                            </Button>
                          )}
                        </div>
                      )}
                    </TableCell>
                  </TableRow>
                );
              })}
            </TableBody>
          </Table>
        </div>
      )}

      {acting?.kind === 'invite' && (
        <InviteDialog
          onClose={() => setActing(null)}
          onDone={(op) => {
            replace(op);
            setActing(null);
            announce(t('ops.team.invite.done', 'Invitation sent.'));
          }}
        />
      )}
      {acting?.kind === 'role' && (
        <RoleDialog
          op={acting.op}
          onClose={() => setActing(null)}
          onDone={(op) => {
            replace(op);
            setActing(null);
            announce(t('ops.team.role.done', 'Role changed.'));
          }}
        />
      )}
      {acting?.kind === 'reset' && (
        <ActionDialog
          title={t('ops.team.reset.title', 'Reset their authenticator?')}
          description={t(
            'ops.team.reset.description',
            'Their authenticator stops working and they are signed out. They set up a new one at their next sign-in.',
          )}
          confirmLabel={t('ops.team.reset.confirm', 'Reset authenticator')}
          destructive
          reasons={TEAM_REASONS}
          ticket="required"
          onClose={() => setActing(null)}
          onConfirm={async ({ reason, ticket }) => {
            replace(await team.resetAuthenticator(acting.op.operatorId, { reason, ticket: ticket ?? '' }));
            setActing(null);
            announce(t('ops.team.reset.done', 'Authenticator reset.'));
          }}
        />
      )}
      {acting?.kind === 'disable' && (
        <ActionDialog
          title={t('ops.team.disable.title', 'Disable this operator?')}
          description={t(
            'ops.team.disable.description',
            'They are signed out now and cannot sign in again. Their entries in the activity log stay.',
          )}
          confirmLabel={t('ops.team.disable.confirm', 'Disable')}
          destructive
          reasons={TEAM_REASONS}
          ticket="none"
          onClose={() => setActing(null)}
          onConfirm={async ({ reason }) => {
            const next = await team.disable(acting.op.operatorId, reason);
            replace(next);
            setActing(null);
            landOn(next);
            announce(t('ops.team.disable.done', 'Operator disabled.'));
          }}
        />
      )}
      {acting?.kind === 'resend' && acting.op.email && (
        <ActionDialog
          title={t('ops.team.resend.title', 'Send the invite again?')}
          description={t(
            'ops.team.resend.description',
            'We e-mail them the link again. The invite works for 7 days from now.',
          )}
          confirmLabel={t('ops.team.resend.confirm', 'Resend invite')}
          reasons={TEAM_REASONS}
          ticket="none"
          onClose={() => setActing(null)}
          onConfirm={async ({ reason }) => {
            const next = await team.invite(acting.op.email ?? '', acting.op.role, reason);
            replace(next);
            setActing(null);
            landOn(next);
            announce(t('ops.team.resend.done', 'Invitation sent again.'));
          }}
        />
      )}
    </>
  );
}

function StateBadge({ state, expired }: { state: Operator['state']; expired: boolean }) {
  switch (state) {
    case 'active':
      return <Badge variant="success">{t('ops.team.state.active', 'Active')}</Badge>;
    case 'invited':
      return expired ? (
        <Badge variant="danger">{t('ops.team.state.inviteExpired', 'Invite expired')}</Badge>
      ) : (
        <Badge variant="warning">{t('ops.team.state.invited', 'Invited')}</Badge>
      );
    default:
      return <Badge variant="secondary">{t('ops.team.state.disabled', 'Disabled')}</Badge>;
  }
}

const roleOptions = () => ROLES.map((r) => ({ id: r, label: roleLabel(r) }));

function InviteDialog({ onClose, onDone }: { onClose: () => void; onDone: (op: Operator) => void }) {
  const [email, setEmail] = useState('');
  const [role, setRole] = useState<OpsRole>('support');
  return (
    <ActionDialog
      title={t('ops.team.invite.title', 'Invite an operator')}
      description={t(
        'ops.team.invite.description',
        'We e-mail them a link to the console. They sign in with this address, then set up an authenticator app.',
      )}
      confirmLabel={t('ops.team.invite.confirm', 'Send invitation')}
      reasons={TEAM_REASONS}
      ticket="none"
      check={() =>
        isExactAddress(email)
          ? null
          : t('ops.team.invite.emailInvalid', 'Enter their full work e-mail address.')
      }
      onClose={onClose}
      onConfirm={async ({ reason }) => {
        const op = await team.invite(email.trim(), role, reason);
        setEmail('');
        onDone(op);
      }}
    >
      <FormField
        name="invite-email"
        label={t('ops.team.invite.email', 'Work e-mail')}
        type="email"
        value={email}
        onChange={setEmail}
        isRequired
        validationBehavior="aria"
      >
        <Input dir="ltr" autoComplete="off" autoCapitalize="none" spellCheck={false} inputMode="email" />
      </FormField>
      <LabeledSelect
        label={t('ops.team.role.label', 'Role')}
        value={role}
        options={roleOptions()}
        onChange={(v) => setRole(v as OpsRole)}
      />
    </ActionDialog>
  );
}

function RoleDialog({
  op,
  onClose,
  onDone,
}: {
  op: Operator;
  onClose: () => void;
  onDone: (op: Operator) => void;
}) {
  const [role, setRole] = useState<OpsRole>(op.role);
  return (
    <ActionDialog
      title={t('ops.team.role.title', 'Change role')}
      description={t(
        'ops.team.role.description',
        'Their open sessions end, so the new role applies from their next sign-in.',
      )}
      confirmLabel={t('ops.team.role.confirm', 'Change role')}
      reasons={TEAM_REASONS}
      ticket="none"
      check={() => (role === op.role ? t('ops.team.role.same', 'Pick a different role.') : null)}
      onClose={onClose}
      onConfirm={async ({ reason }) => onDone(await team.setRole(op.operatorId, role, reason))}
    >
      <LabeledSelect
        label={t('ops.team.role.label', 'Role')}
        value={role}
        options={roleOptions()}
        onChange={(v) => setRole(v as OpsRole)}
      />
    </ActionDialog>
  );
}
