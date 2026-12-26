// People (M17-15, PADR-102 points 6-8): find a staff user of any business by their FULL sign-in address, see their
// businesses and roles, and help them: reset their second factor, sign them out everywhere, block or allow sign-in.
// The address typed here lives in this component's state only: it goes in a request body, never in the address bar,
// the tab title or browser storage, and it is cleared from the form as soon as the server answers.
import { people, type StaffAction, type StaffUser } from '@ops/api/people';
import { ActionDialog } from '@ops/components/action-dialog';
import { PageStates } from '@ops/components/page-states';
import { ReasonField, reasonMissing, TicketField } from '@ops/components/why-fields';
import { isExactAddress, isTicket, maskAddress, normalTicket, STAFF_REASONS } from '@ops/lib/people-rules';
import { peopleProblemWords } from '@ops/lib/people-words';
import { t } from '@ops/lib/t';
import { useTitle } from '@ops/lib/use-title';
import { canOpen } from '@ops/nav/menu';
import { session } from '@ops/session/store';
import { UsersRound } from 'lucide-react';
import { type FormEvent, useEffect, useRef, useState, useSyncExternalStore } from 'react';
import { useAnnouncer } from '@/components/patterns/announcer';
import { FormErrorSummary, FormField } from '@/components/patterns/form-pattern';
import { LoadingState } from '@/components/patterns/states';
import { Badge } from '@/components/ui/badge';
import { Button } from '@/components/ui/button';
import { Icon } from '@/components/ui/icon';
import { Input } from '@/components/ui/input';
import { Spinner } from '@/components/ui/spinner';
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from '@/components/ui/table';

// `typed` is the address the operator typed, masked (f•••@domain): in memory only, to show which search this answers
type Found =
  | { kind: 'none' }
  | { kind: 'loading' }
  | { kind: 'found'; user: StaffUser; ticket: string; typed: string; n: number };
type Wrong = 'email' | 'reason' | 'ticket';

export function PeoplePage() {
  const me = useSyncExternalStore(session.subscribe, session.get);
  const title = t('ops.menu.people', 'People');
  useTitle(title);
  if (!canOpen(me?.role, 'people'))
    return (
      <Page title={title}>
        <PageStates state={{ kind: 'forbidden' }} />
      </Page>
    );
  return (
    <Page title={title}>
      <PeopleWork />
    </Page>
  );
}

function Page({ title, children }: { title: string; children: React.ReactNode }) {
  return (
    <div className="mx-auto flex max-w-5xl flex-col gap-6">
      <h1 className="text-[length:var(--text-2xl)] font-semibold text-[var(--color-ink)]">{title}</h1>
      {children}
    </div>
  );
}

function PeopleWork() {
  const [email, setEmail] = useState('');
  const [reason, setReason] = useState<string | null>(null); // never chosen for the operator
  const [ticket, setTicket] = useState('');
  const [emailError, setEmailError] = useState<string | undefined>();
  const [reasonError, setReasonError] = useState<string | undefined>();
  const [ticketError, setTicketError] = useState<string | undefined>();
  const [wrong, setWrong] = useState<{ field: Wrong; n: number } | null>(null);
  const [failure, setFailure] = useState<string | null>(null);
  const [found, setFound] = useState<Found>({ kind: 'none' });
  const [acting, setActing] = useState<StaffAction | null>(null);
  const emailInput = useRef<HTMLInputElement>(null);
  const reasonTrigger = useRef<HTMLButtonElement>(null);
  const ticketInput = useRef<HTMLInputElement>(null);
  const summary = useRef<HTMLDivElement>(null);
  const resultHeading = useRef<HTMLHeadingElement>(null);
  const { announce, region } = useAnnouncer();

  // focus moves after the screen has drawn what it points at: the summary, the first wrong field, the found person
  useEffect(() => {
    if (failure) summary.current?.focus();
  }, [failure]);
  useEffect(() => {
    if (!wrong) return;
    const to = { email: emailInput, reason: reasonTrigger, ticket: ticketInput }[wrong.field];
    to.current?.focus();
  }, [wrong]);
  const foundN = found.kind === 'found' ? found.n : 0;
  useEffect(() => {
    if (foundN > 0) resultHeading.current?.focus();
  }, [foundN]);

  const submit = async (e: FormEvent) => {
    e.preventDefault();
    if (found.kind === 'loading') return;
    const emailOk = isExactAddress(email);
    const ticketOk = isTicket(ticket);
    setEmailError(
      emailOk
        ? undefined
        : t('ops.people.email.exact', 'Enter their full sign-in address, like name@business.example.'),
    );
    setReasonError(reason ? undefined : reasonMissing());
    setTicketError(
      ticketOk ? undefined : t('ops.why.ticketInvalid', 'Enter the ticket reference, like OPS-1234.'),
    );
    const first: Wrong | null = !emailOk ? 'email' : !reason ? 'reason' : !ticketOk ? 'ticket' : null;
    if (first || !reason) {
      setWrong((w) => ({ field: first ?? 'reason', n: (w?.n ?? 0) + 1 }));
      return;
    }
    setFailure(null);
    const sentTicket = normalTicket(ticket);
    const typed = maskAddress(email);
    setFound({ kind: 'loading' });
    try {
      const user = await people.lookup(email.trim(), { reason, ticket: sentTicket });
      setFound((f) => ({ kind: 'found', user, ticket: sentTicket, typed, n: foundCount(f) + 1 }));
      announce(t('ops.people.found', 'Staff user found.'));
    } catch (err) {
      setFound({ kind: 'none' });
      setFailure(peopleProblemWords(err));
    } finally {
      setEmail(''); // the answer is in: the address is not kept, whatever it was
    }
  };

  const user = found.kind === 'found' ? found.user : null;

  return (
    <>
      {region}
      <search className="rounded-[var(--radius-panel)] border border-[var(--color-line)] bg-[var(--color-surface)] p-4">
        <form className="flex flex-col gap-4" onSubmit={submit} noValidate aria-labelledby="people-find">
          <div>
            <h2
              id="people-find"
              className="text-[length:var(--text-lg)] font-semibold text-[var(--color-ink)]"
            >
              {t('ops.people.find.heading', 'Find a staff user')}
            </h2>
            <p className="text-[length:var(--text-sm)] text-[var(--color-muted)]">
              {t(
                'ops.people.find.intro',
                'Enter their full sign-in address. Partial addresses are not searched, and every search is in the activity log.',
              )}
            </p>
          </div>
          <FormErrorSummary ref={summary} message={failure} />
          <div className="grid gap-4 sm:grid-cols-3">
            <FormField
              name="staff-email"
              label={t('ops.people.email.label', 'Sign-in address')}
              type="email"
              value={email}
              onChange={(v) => {
                setEmail(v);
                setEmailError(undefined);
              }}
              description={t('ops.people.email.help', 'Their whole address, as they sign in with it.')}
              error={emailError}
              isRequired
              validationBehavior="aria"
            >
              <Input
                ref={emailInput}
                dir="ltr"
                autoComplete="off"
                autoCapitalize="none"
                autoCorrect="off"
                spellCheck={false}
                inputMode="email"
              />
            </FormField>
            <ReasonField
              reasons={STAFF_REASONS}
              value={reason}
              onChange={(v) => {
                setReason(v);
                setReasonError(undefined);
              }}
              error={reasonError}
              description={t('ops.people.reason.help', 'Why you are looking them up.')}
              triggerRef={reasonTrigger}
            />
            <TicketField
              value={ticket}
              onChange={(v) => {
                setTicket(v);
                setTicketError(undefined);
              }}
              error={ticketError}
              inputRef={ticketInput}
            />
          </div>
          <div>
            <Button type="submit" isDisabled={found.kind === 'loading'}>
              {found.kind === 'loading' ? <Spinner size="sm" tone="current" decorative /> : null}
              {t('ops.people.find.submit', 'Find')}
            </Button>
          </div>
        </form>
      </search>

      {found.kind === 'loading' && <LoadingState variant="table" rows={3} />}
      {found.kind === 'none' && (
        <PageStates
          state={{
            kind: 'empty',
            title: t('ops.people.empty.title', 'No staff user shown'),
            description: t(
              'ops.people.empty.found',
              'Find a staff user above to see their businesses and roles, and to help them sign in.',
            ),
            icon: <Icon icon={UsersRound} name="people" />,
          }}
        />
      )}
      {user && found.kind === 'found' && (
        <section
          aria-labelledby="people-result"
          className="flex flex-col gap-4 rounded-[var(--radius-panel)] border border-[var(--color-line)] bg-[var(--color-surface)] p-4"
        >
          <div className="flex flex-wrap items-start justify-between gap-3">
            <div className="flex flex-col gap-1">
              <h2
                id="people-result"
                ref={resultHeading}
                tabIndex={-1}
                className="text-[length:var(--text-lg)] font-semibold text-[var(--color-ink)] outline-none"
              >
                {found.typed
                  ? t('ops.people.result.headingFor', 'Staff user {address}', { address: found.typed })
                  : t('ops.people.result.heading', 'Staff user')}
              </h2>
              <p className="text-[length:var(--text-sm)] text-[var(--color-muted)]">
                {t('ops.people.result.id', 'ID')}{' '}
                <span dir="ltr" className="font-mono">
                  {user.staffUserId}
                </span>
              </p>
            </div>
            {user.signInBlocked ? (
              <Badge variant="danger">{t('ops.people.blocked', 'Sign-in blocked')}</Badge>
            ) : (
              <Badge variant="success">{t('ops.people.allowed', 'Sign-in allowed')}</Badge>
            )}
          </div>

          {user.businesses.length === 0 ? (
            <p className="text-[length:var(--text-sm)] text-[var(--color-muted)]">
              {t('ops.people.noBusinesses', 'They are not a member of any business.')}
            </p>
          ) : (
            <div className="overflow-x-auto">
              <Table>
                <caption id="people-businesses" className="sr-only">
                  {t('ops.people.businesses.caption', 'Their businesses and roles')}
                </caption>
                <TableHeader>
                  <TableRow>
                    <TableHead>{t('ops.people.col.business', 'Business')}</TableHead>
                    <TableHead>{t('ops.people.col.membership', 'Membership')}</TableHead>
                    <TableHead>{t('ops.people.col.roles', 'Roles')}</TableHead>
                  </TableRow>
                </TableHeader>
                <TableBody>
                  {user.businesses.map((b) => (
                    <TableRow key={b.businessId}>
                      <TableCell>
                        <span className="font-medium">{b.businessName}</span>
                        {b.businessState !== 'active' && (
                          <span className="ms-2 text-[length:var(--text-sm)] text-[var(--color-muted)]">
                            {businessStateLabel(b.businessState)}
                          </span>
                        )}
                      </TableCell>
                      <TableCell>{membershipLabel(b.membership)}</TableCell>
                      <TableCell>
                        {b.roles.length ? b.roles.join(', ') : t('ops.people.noRoles', 'No roles')}
                      </TableCell>
                    </TableRow>
                  ))}
                </TableBody>
              </Table>
            </div>
          )}

          <div className="flex flex-wrap gap-2">
            <Button variant="outline" onPress={() => setActing('second-factor-reset')}>
              {t('ops.people.action.reset', 'Reset second factor')}
            </Button>
            <Button variant="outline" onPress={() => setActing('sign-out-everywhere')}>
              {t('ops.people.action.signOut', 'Sign out everywhere')}
            </Button>
            {user.signInBlocked ? (
              <Button variant="outline" onPress={() => setActing('sign-in-unblock')}>
                {t('ops.people.action.unblock', 'Allow sign-in')}
              </Button>
            ) : (
              <Button variant="destructive" onPress={() => setActing('sign-in-block')}>
                {t('ops.people.action.block', 'Block sign-in')}
              </Button>
            )}
          </div>
        </section>
      )}

      {acting && user && found.kind === 'found' && (
        <ActionDialog
          {...actionWords(acting)}
          reasons={STAFF_REASONS}
          ticket="required"
          initialTicket={found.ticket}
          onClose={() => setActing(null)}
          onConfirm={async ({ reason: r, ticket: tk }) => {
            const next = await people.act(user.staffUserId, acting, { reason: r, ticket: tk ?? '' });
            setFound({ ...found, user: next, ticket: tk ?? found.ticket });
            setActing(null);
            announce(actionWords(acting).done);
          }}
        />
      )}
    </>
  );
}

const foundCount = (f: Found): number => (f.kind === 'found' ? f.n : 0);

function actionWords(a: StaffAction) {
  switch (a) {
    case 'second-factor-reset':
      return {
        title: t('ops.people.reset.title', 'Reset their second factor?'),
        description: t(
          'ops.people.reset.description',
          'Their authenticator and passkeys stop working and they are signed out everywhere. They set up a new one at their next sign-in, and we e-mail them that it happened.',
        ),
        confirmLabel: t('ops.people.reset.confirm', 'Reset second factor'),
        destructive: true,
        done: t('ops.people.reset.done', 'Second factor reset.'),
      };
    case 'sign-out-everywhere':
      return {
        title: t('ops.people.signOut.title', 'Sign them out everywhere?'),
        description: t(
          'ops.people.signOut.description',
          'Every open session in every business ends now. They can sign in again.',
        ),
        confirmLabel: t('ops.people.signOut.confirm', 'Sign out everywhere'),
        destructive: false,
        done: t('ops.people.signOut.done', 'Signed out everywhere.'),
      };
    case 'sign-in-block':
      return {
        title: t('ops.people.block.title', 'Block their sign-in?'),
        description: t(
          'ops.people.block.description',
          'They are signed out everywhere and cannot sign in to any business until sign-in is allowed again.',
        ),
        confirmLabel: t('ops.people.block.confirm', 'Block sign-in'),
        destructive: true,
        done: t('ops.people.block.done', 'Sign-in blocked.'),
      };
    case 'sign-in-unblock':
      return {
        title: t('ops.people.unblock.title', 'Allow their sign-in again?'),
        description: t(
          'ops.people.unblock.description',
          'They can sign in to their businesses again, with the same rules as before.',
        ),
        confirmLabel: t('ops.people.unblock.confirm', 'Allow sign-in'),
        destructive: false,
        done: t('ops.people.unblock.done', 'Sign-in allowed.'),
      };
  }
}

function membershipLabel(m: string): string {
  switch (m) {
    case 'active':
      return t('ops.people.membership.active', 'Active');
    case 'removed':
      return t('ops.people.membership.removed', 'Removed');
    case 'expired':
      return t('ops.people.membership.expired', 'Access ended');
    default:
      return m;
  }
}

function businessStateLabel(s: string): string {
  switch (s) {
    case 'suspended':
      return t('ops.business.state.suspended', 'Suspended');
    case 'closed':
      return t('ops.business.state.closed', 'Closed');
    default:
      return s;
  }
}
