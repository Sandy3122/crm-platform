// One business (M17-06): its own facts and counts (PADR-102 point 8: no customer data), its bundle and decision-due state,
// and what our team did in it lately. Owner and support can send the first admin a new invite (M17-07), with a reason and
// a ticket. The business name is shown in the page, never in the tab title.

import { type BusinessAction, type BusinessFacts, businesses } from '@ops/api/businesses';
import { OpsError } from '@ops/api/client';
import { useFocusFirstError, useFocusOnFailure, WhyFields } from '@ops/components/business-form-parts';
import { PageStates } from '@ops/components/page-states';
import { Badge } from '@ops/components/tone-badge';
import { businessActionsFor, stateTone } from '@ops/lib/business-filters';
import { byField, TICKET } from '@ops/lib/business-form';
import {
  actionWord,
  businessProblemWords,
  countryName,
  dateTimeWord,
  dateWord,
  isPastDay,
  kindWord,
  modeWord,
  planWord,
  resultWord,
  roleWord,
  stateWord,
} from '@ops/lib/business-words';
import { t } from '@ops/lib/t';
import { useTitle } from '@ops/lib/use-title';
import { canOpen } from '@ops/nav/menu';
import { session } from '@ops/session/store';
import { Building2 } from 'lucide-react';
import {
  type FormEvent,
  lazy,
  type ReactNode,
  Suspense,
  useEffect,
  useRef,
  useState,
  useSyncExternalStore,
} from 'react';
import { Link, useLocation, useNavigate, useParams } from 'react-router';
import { FormErrorSummary } from '@/components/patterns/form-pattern';
import { Button } from '@/components/ui/button';
import { Icon } from '@/components/ui/icon';

// The owner's action panels (plan, state, move, close) load when a business page opens, not with the first page.
const BusinessActionPanels = lazy(() =>
  import('@ops/components/business-action-panels').then((m) => ({ default: m.BusinessActionPanels })),
);
// M17-16/17: the access panels are used on live businesses by owner and support only; kept out of this page's first load.
const BusinessAccess = lazy(() => import('@ops/pages/business-access'));
// M17-11: the billing panel, loaded only for owner and billing (the console's bundle stays small)
const BusinessBillingPanel = lazy(() => import('@ops/pages/business-billing'));
// M17-19: the business's health (counts and ages), loaded only for owner and support
const BusinessHealthPanel = lazy(() => import('@ops/components/business-health'));

type Load =
  | { kind: 'loading' }
  | { kind: 'error' }
  | { kind: 'missing' }
  | { kind: 'ready'; business: BusinessFacts; actions: BusinessAction[] };

function Fact({ label, children }: { label: string; children: ReactNode }) {
  return (
    <div className="flex flex-col gap-0.5">
      <dt className="text-[length:var(--text-sm)] text-[var(--color-muted)]">{label}</dt>
      <dd className="text-[var(--color-ink)]">{children}</dd>
    </div>
  );
}

/** Why a business needs a decision, as one sentence per reason (whole sentences, so a translation can order them). */
function dueWords(reason: 'bundle_ended' | 'suspension_due', on: string | null): string {
  if (reason === 'bundle_ended')
    return on
      ? t(
          'ops.business.due.bundleEndedOn',
          'The last bundle ended without a new one. A decision is due on {date}.',
          {
            date: dateWord(on),
          },
        )
      : t('ops.business.due.bundleEnded', 'The last bundle ended without a new one.');
  return on
    ? t('ops.business.due.suspensionOn', 'Suspended long enough that it needs a decision, due on {date}.', {
        date: dateWord(on),
      })
    : t('ops.business.due.suspension', 'Suspended long enough that it needs a decision.');
}

function Panel({ title, children }: { title: string; children: ReactNode }) {
  return (
    <section className="flex flex-col gap-4 rounded-[var(--radius-panel)] border border-[var(--color-line)] bg-[var(--color-surface)] p-4">
      <h2 className="text-[length:var(--text-lg)] font-medium">{title}</h2>
      {children}
    </section>
  );
}

export function BusinessPage() {
  const { businessId = '' } = useParams();
  const location = useLocation();
  const navigate = useNavigate();
  // the "created" note shows once: kept here, then taken out of the history entry so a reload does not show it again
  const [arrived] = useState(() => (location.state ?? null) as { made?: boolean; test?: boolean } | null);
  const note = useRef<HTMLParagraphElement>(null);
  const me = useSyncExternalStore(session.subscribe, session.get);
  const allowed = canOpen(me?.role, 'businesses');
  const can = businessActionsFor(me?.role);
  const [load, setLoad] = useState<Load>({ kind: 'loading' });
  const [attempt, setAttempt] = useState(0);
  useTitle(t('ops.business.title', 'Business'));

  // biome-ignore lint/correctness/useExhaustiveDependencies: once, on arrival
  useEffect(() => {
    if (location.state) navigate(location.pathname, { replace: true, state: null });
  }, []);

  // after a create, the note gets the focus once the page is drawn (a screen reader hears it first)
  const ready = load.kind === 'ready';
  useEffect(() => {
    if (ready && arrived?.made !== undefined) note.current?.focus();
  }, [ready, arrived]);

  /** The recent actions again, without the loading state (after an action on this page). */
  const refreshActions = () =>
    businesses.get(businessId).then(
      (r) => setLoad({ kind: 'ready', business: r.business, actions: r.recentActions }),
      () => undefined, // the page stays as it is; the next visit shows the newest
    );

  // biome-ignore lint/correctness/useExhaustiveDependencies: attempt is Try again
  useEffect(() => {
    if (!allowed) return;
    let live = true;
    setLoad({ kind: 'loading' });
    businesses.get(businessId).then(
      (r) => live && setLoad({ kind: 'ready', business: r.business, actions: r.recentActions }),
      (e) =>
        live && setLoad(e instanceof OpsError && e.status === 404 ? { kind: 'missing' } : { kind: 'error' }),
    );
    return () => {
      live = false;
    };
  }, [businessId, allowed, attempt]);

  const back = (
    <Link
      to="/businesses"
      className="text-[length:var(--text-sm)] text-[var(--color-accent)] underline-offset-4 hover:underline"
    >
      {t('ops.businesses.back', 'Back to businesses')}
    </Link>
  );

  if (!allowed)
    return (
      <div className="mx-auto flex max-w-5xl flex-col gap-6">
        {back}
        <PageStates state={{ kind: 'forbidden' }} />
      </div>
    );
  if (load.kind === 'loading')
    return (
      <div className="mx-auto flex max-w-5xl flex-col gap-6">
        {back}
        <PageStates state={{ kind: 'loading' }} />
      </div>
    );
  if (load.kind === 'error')
    return (
      <div className="mx-auto flex max-w-5xl flex-col gap-6">
        {back}
        <PageStates state={{ kind: 'error', onRetry: () => setAttempt((n) => n + 1) }} />
      </div>
    );
  if (load.kind === 'missing')
    return (
      <div className="mx-auto flex max-w-5xl flex-col gap-6">
        {back}
        <PageStates
          state={{
            kind: 'empty',
            title: t('ops.business.missing.title', 'No business with this id'),
            description: t(
              'ops.business.missing.description',
              'Check the address, or find the business in the list.',
            ),
            icon: <Icon icon={Building2} name="Building2" />,
          }}
        />
      </div>
    );

  const b = load.business;
  return (
    <div className="mx-auto flex max-w-5xl flex-col gap-6">
      {back}
      <header className="flex flex-col gap-2">
        <div className="flex flex-wrap items-center gap-2">
          <h1 className="text-[length:var(--text-2xl)] font-semibold">{b.name}</h1>
          <Badge variant={stateTone(b.state)}>{stateWord(b.state)}</Badge>
          {b.kind === 'sandbox' ? <Badge variant="secondary">{kindWord(b.kind)}</Badge> : null}
          {b.mode === 'maintenance' ? <Badge variant="warning">{modeWord(b.mode)}</Badge> : null}
          {b.decisionDue ? (
            <Badge variant="warning">{t('ops.business.decisionDue', 'Needs a decision')}</Badge>
          ) : null}
        </div>
        <p dir="ltr" className="self-start font-mono text-[length:var(--text-sm)] text-[var(--color-muted)]">
          {b.id}
        </p>
      </header>

      {arrived?.made === true ? (
        <p
          ref={note}
          tabIndex={-1}
          role="status"
          className="rounded-[var(--radius-control)] border border-[var(--color-line)] bg-[var(--color-canvas)] p-3 text-[length:var(--text-sm)]"
        >
          {t('ops.business.made', 'Business created. The first admin has been sent an invite.')}
        </p>
      ) : null}
      {arrived?.made === false ? (
        <p
          ref={note}
          tabIndex={-1}
          role="status"
          className="rounded-[var(--radius-control)] border border-[var(--color-line)] bg-[var(--color-canvas)] p-3 text-[length:var(--text-sm)]"
        >
          {t('ops.business.alreadyMade', 'This test business already existed, so nothing new was created.')}
        </p>
      ) : null}

      <div className="grid gap-6 lg:grid-cols-2">
        <Panel title={t('ops.business.facts', 'Facts')}>
          <dl className="grid gap-4 sm:grid-cols-2">
            <Fact label={t('ops.businesses.col.country', 'Country')}>{countryName(b.countryCode)}</Fact>
            <Fact label={t('ops.businesses.col.plan', 'Plan')}>{planWord(b.planCode)}</Fact>
            <Fact label={t('ops.business.seats', 'Staff seats used')}>
              <span className="tabular-nums">
                {t('ops.business.ofLimit', '{used} of {limit}', {
                  used: b.staffSeatsUsed,
                  limit: b.staffSeatLimit,
                })}
              </span>
            </Fact>
            <Fact label={t('ops.business.locations', 'Locations used')}>
              <span className="tabular-nums">
                {t('ops.business.ofLimit', '{used} of {limit}', {
                  used: b.locationsUsed,
                  limit: b.locationLimit,
                })}
              </span>
            </Fact>
            <Fact label={t('ops.businesses.col.mode', 'Mode')}>
              {modeWord(b.mode)}
              {b.maintenanceSince ? (
                <span className="block text-[length:var(--text-sm)] text-[var(--color-muted)]">
                  {t('ops.business.since', 'Since {date}', { date: dateTimeWord(b.maintenanceSince) })}
                </span>
              ) : null}
            </Fact>
            <Fact label={t('ops.business.stateChanged', 'State changed')}>
              {dateTimeWord(b.stateChangedAt)}
            </Fact>
            <Fact label={t('ops.businesses.col.created', 'Created')}>{dateTimeWord(b.createdAt)}</Fact>
            {b.suspendedAt ? (
              <Fact label={t('ops.business.suspendedAt', 'Suspended')}>{dateTimeWord(b.suspendedAt)}</Fact>
            ) : null}
          </dl>
        </Panel>

        <Panel title={t('ops.business.bundle', 'Bundle')}>
          {b.bundle ? (
            <dl className="grid gap-4 sm:grid-cols-2">
              <Fact label={t('ops.business.bundle.starts', 'Starts')}>{dateWord(b.bundle.startsOn)}</Fact>
              <Fact
                label={
                  isPastDay(b.bundle.endsOn)
                    ? t('ops.business.bundle.ended', 'Ended')
                    : t('ops.business.bundle.ends', 'Ends')
                }
              >
                {dateWord(b.bundle.endsOn)}
              </Fact>
              <Fact label={t('ops.business.bundle.term', 'Term')}>
                {t('ops.business.bundle.months', '{count, plural, one {# month} other {# months}}', {
                  count: b.bundle.termMonths,
                })}
              </Fact>
              <Fact label={t('ops.business.bundle.payment', 'Payment')}>
                {b.bundle.paymentState === 'recorded_paid'
                  ? t('ops.business.bundle.paid', 'Paid')
                  : t('ops.business.bundle.unpaid', 'Not paid yet')}
              </Fact>
            </dl>
          ) : (
            <p className="text-[length:var(--text-sm)] text-[var(--color-muted)]">
              {t('ops.business.bundle.none', 'No bundle is running.')}
            </p>
          )}
          {b.decisionDue ? (
            <ul className="flex flex-col gap-1 text-[length:var(--text-sm)]">
              {b.decisionDueReasons.map((r) => (
                <li key={r}>{dueWords(r, b.decisionDueOn)}</li>
              ))}
            </ul>
          ) : null}
        </Panel>
      </div>

      {can.resendInvite && (b.state === 'provisioning' || b.state === 'active') ? (
        <ResendInvite businessId={b.id} onSent={refreshActions} />
      ) : null}

      <Suspense
        fallback={
          <p className="text-[length:var(--text-sm)] text-[var(--color-muted)]">
            {t('ops.loading', 'Loading…')}
          </p>
        }
      >
        <BusinessActionPanels business={b} role={me?.role} onChanged={refreshActions} />
      </Suspense>
      {/* M17-16/17: support access with the business's approval, and the founder look (owners only) */}
      {b.state === 'active' ? (
        <Suspense fallback={null}>
          <BusinessAccess businessId={b.id} role={me?.role} />
        </Suspense>
      ) : null}

      {canOpen(me?.role, 'money') ? (
        <Suspense
          fallback={
            <p className="text-[length:var(--text-sm)] text-[var(--color-muted)]">
              {t('ops.money.loading', 'Loading…')}
            </p>
          }
        >
          <BusinessBillingPanel businessId={b.id} />
        </Suspense>
      ) : null}

      {canOpen(me?.role, 'health') ? (
        <Suspense
          fallback={
            <p className="text-[length:var(--text-sm)] text-[var(--color-muted)]">
              {t('ops.health.loading', 'Checking…')}
            </p>
          }
        >
          <BusinessHealthPanel businessId={b.id} />
        </Suspense>
      ) : null}

      <Panel title={t('ops.business.recent', 'Recent actions by our team')}>
        {load.actions.length === 0 ? (
          <p className="text-[length:var(--text-sm)] text-[var(--color-muted)]">
            {t('ops.business.recent.none', 'Our team has not done anything in this business yet.')}
          </p>
        ) : (
          <ol className="flex flex-col divide-y divide-[var(--color-line)]">
            {load.actions.map((a) => (
              <li
                key={`${a.at}-${a.action}-${a.result}`}
                className="flex flex-wrap items-baseline justify-between gap-2 py-2"
              >
                <span className="flex flex-col">
                  <span className="font-medium">{actionWord(a.action)}</span>
                  <span className="text-[length:var(--text-sm)] text-[var(--color-muted)]">
                    {roleWord(a.operatorRole)}
                    {a.ticket ? (
                      <>
                        {' · '}
                        <span dir="ltr">{a.ticket}</span>
                      </>
                    ) : null}
                  </span>
                </span>
                <span className="flex items-center gap-2 text-[length:var(--text-sm)]">
                  <Badge
                    variant={
                      a.result === 'done' ? 'success' : a.result === 'attempted' ? 'secondary' : 'danger'
                    }
                  >
                    {resultWord(a.result)}
                  </Badge>
                  <time dateTime={a.at} className="text-[var(--color-muted)]">
                    {dateTimeWord(a.at)}
                  </time>
                </span>
              </li>
            ))}
          </ol>
        )}
      </Panel>
    </div>
  );
}

function ResendInvite({ businessId, onSent }: { businessId: string; onSent: () => void }) {
  const [open, setOpen] = useState(false);
  const [reason, setReason] = useState('');
  const [ticket, setTicket] = useState('');
  const [errors, setErrors] = useState<Record<string, string>>({});
  const [tries, setTries] = useState(0);
  const [failure, setFailure] = useState<string | null>(null);
  const [sent, setSent] = useState(false);
  const [busy, setBusy] = useState(false);
  const summary = useRef<HTMLDivElement>(null);
  const form = useRef<HTMLFormElement>(null);
  const done = useRef<HTMLParagraphElement>(null);
  useFocusOnFailure(failure, summary);
  useFocusFirstError(errors, tries, form);
  // the form closes on success: focus goes to the note that says it was sent, not to the top of the page
  useEffect(() => {
    if (sent) done.current?.focus();
  }, [sent]);

  const submit = async (e: FormEvent) => {
    e.preventDefault();
    if (busy) return;
    setFailure(null);
    const problems: Record<string, string> = {};
    if (!reason) problems.reason = 'required';
    if (!ticket.trim()) problems.ticket = 'required';
    else if (!TICKET.test(ticket.trim())) problems.ticket = 'format';
    if (Object.keys(problems).length > 0) {
      setErrors(problems);
      setTries((n) => n + 1);
      return;
    }
    setBusy(true);
    try {
      await businesses.resendInvite(businessId, { reason, ticket: ticket.trim() });
      setSent(true);
      setOpen(false);
      setReason('');
      setTicket('');
      onSent();
    } catch (err) {
      if (err instanceof OpsError && err.status === 422 && err.errors.length > 0) {
        setErrors(byField(err.errors));
        setTries((n) => n + 1);
      } else setFailure(businessProblemWords(err));
    } finally {
      setBusy(false);
    }
  };

  return (
    <Panel title={t('ops.business.invite', 'First admin invite')}>
      <p className="text-[length:var(--text-sm)] text-[var(--color-muted)]">
        {t(
          'ops.business.invite.lead',
          'If the first admin lost the invite or it expired, send a new one. The old link stops working.',
        )}
      </p>
      {sent ? (
        <p ref={done} tabIndex={-1} role="status" className="text-[length:var(--text-sm)] outline-none">
          {t('ops.business.invite.sent', 'A new invite is on its way to the admin.')}
        </p>
      ) : null}
      {open ? (
        <form ref={form} onSubmit={submit} noValidate className="flex flex-col gap-4">
          <FormErrorSummary ref={summary} message={failure} />
          <div className="grid gap-4 sm:grid-cols-2">
            <WhyFields
              kind="invite"
              reason={reason}
              ticket={ticket}
              onReason={(v) => {
                setReason(v);
                setErrors(({ reason: _r, ...rest }) => rest);
              }}
              onTicket={(v) => {
                setTicket(v);
                setErrors(({ ticket: _t, ...rest }) => rest);
              }}
              errors={errors}
            />
          </div>
          <div className="flex flex-wrap justify-end gap-2">
            <Button variant="outline" onPress={() => setOpen(false)} isDisabled={busy}>
              {t('ops.form.cancel', 'Cancel')}
            </Button>
            <Button type="submit" isDisabled={busy}>
              {busy
                ? t('ops.business.invite.sending', 'Sending…')
                : t('ops.business.invite.send', 'Send new invite')}
            </Button>
          </div>
        </form>
      ) : (
        <div>
          <Button
            variant="outline"
            onPress={() => {
              setSent(false);
              setOpen(true);
            }}
          >
            {t('ops.business.invite.open', 'Send a new invite')}
          </Button>
        </div>
      )}
    </Panel>
  );
}
