// Looking inside a business (M17-16, M17-17), two panels on the business page.
//  * Support access (owner and support): ask the business for read-only access for some minutes; the business approves it in
//    its CRM. Once approved, "Open" starts the read-only view in a new window.
//  * Look inside (owners only): the authenticator code entered now, a reason, a ticket and 1 to 8 hours; the same read-only
//    view, hidden from the business. Any owner can end any look.
// "Open" asks the server for a one-time address and hands it to a window opened at the click; the address is never shown,
// kept or logged here.

import { access, type FounderLook, type SupportGrant } from '@ops/api/access';
import { OpsError } from '@ops/api/client';
import {
  LabelledSelect,
  useFocusFirstError,
  useFocusOnFailure,
  WhyFields,
} from '@ops/components/business-form-parts';
import { CodeField } from '@ops/components/code-field';
import {
  accessActionsFor,
  canOpenGrant,
  checkWhy,
  isLookOpen,
  LOOK_DEFAULT_HOURS,
  LOOK_HOURS,
  openInNewWindow,
  SUPPORT_DEFAULT_MINUTES,
  SUPPORT_MINUTES,
} from '@ops/lib/access';
import { byField } from '@ops/lib/business-form';
import { businessProblemWords, dateTimeWord, fieldErrorWord } from '@ops/lib/business-words';
import { t } from '@ops/lib/t';
import type { OpsRole } from '@ops/nav/menu';
import { type FormEvent, type ReactNode, useCallback, useEffect, useRef, useState } from 'react';
import { FormErrorSummary } from '@/components/patterns/form-pattern';
import { Badge } from '@/components/ui/badge';
import { Button } from '@/components/ui/button';
import { SelectItem } from '@/components/ui/select';

function Panel({ title, lead, children }: { title: string; lead: string; children: ReactNode }) {
  return (
    <section
      data-access-panel
      className="flex flex-col gap-4 rounded-[var(--radius-panel)] border border-[var(--color-line)] bg-[var(--color-surface)] p-4"
    >
      <div className="flex flex-col gap-1">
        <h2 className="text-[length:var(--text-lg)] font-medium">{title}</h2>
        <p className="text-[length:var(--text-sm)] text-[var(--color-muted)]">{lead}</p>
      </div>
      {children}
    </section>
  );
}

function grantStatusWord(s: SupportGrant['status']): string {
  switch (s) {
    case 'pending':
      return t('ops.access.status.pending', 'Waiting for the business');
    case 'approved':
      return t('ops.access.status.approved', 'Approved');
    case 'denied':
      return t('ops.access.status.denied', 'Declined');
    case 'revoked':
      return t('ops.access.status.revoked', 'Ended by the business');
    default:
      return t('ops.access.status.ended', 'Ended');
  }
}

/** How long the hand-by-hand link stays on screen: the address it carries works for one minute. */
const BLOCKED_LINK_MS = 60_000;

/**
 * Opens the read-only view; when the browser blocks the window, a link to open it by hand (it works for one minute and is
 * cleared after that, or once it is used). One open at a time: a second press while a code is being made does nothing, so
 * no second code or window. A failure is focused so a keyboard or screen-reader user lands on it.
 */
function useOpen() {
  const [blocked, setBlocked] = useState<string | null>(null);
  const [failure, setFailure] = useState<string | null>(null);
  const [minting, setMinting] = useState<string | null>(null);
  const inFlight = useRef(false);
  const failureRef = useRef<HTMLDivElement>(null);
  useFocusOnFailure(failure, failureRef);
  useEffect(() => {
    if (!blocked) return;
    const timer = setTimeout(() => setBlocked(null), BLOCKED_LINK_MS);
    return () => clearTimeout(timer);
  }, [blocked]);
  const open = useCallback(async (key: string, mint: () => Promise<{ url: string }>) => {
    if (inFlight.current) return;
    inFlight.current = true;
    setMinting(key);
    setFailure(null);
    setBlocked(null);
    try {
      const r = await openInNewWindow(mint);
      if (!r.opened) setBlocked(r.url);
    } catch (e) {
      setFailure(businessProblemWords(e));
    } finally {
      inFlight.current = false;
      setMinting(null);
    }
  }, []);
  const clearBlocked = useCallback(() => setBlocked(null), []);
  return { open, blocked, failure, failureRef, minting, clearBlocked };
}

function OpenFallback({ url, onUsed }: { url: string; onUsed: () => void }) {
  return (
    <p role="status" className="text-[length:var(--text-sm)]">
      {t('ops.access.blocked', 'Your browser blocked the new window.')}{' '}
      <a
        href={url}
        target="_blank"
        rel="noopener noreferrer"
        onClick={onUsed}
        className="text-[var(--color-accent)] underline"
      >
        {t('ops.access.openHere', 'Open the read-only view')}
      </a>{' '}
      {t('ops.access.blockedHint', '(this link works for one minute)')}
    </p>
  );
}

/** The list could not be read: say so and offer to try again, never an empty list that looks like "nothing here". */
function ListFailed({ onRetry }: { onRetry: () => void }) {
  return (
    <FormErrorSummary
      message={t('ops.access.listFailed', 'The list could not be loaded.')}
      action={
        <Button variant="outline" size="sm" onPress={onRetry}>
          {t('ops.access.retry', 'Try again')}
        </Button>
      }
    />
  );
}

function ListLoading() {
  return (
    <p role="status" className="text-[length:var(--text-sm)] text-[var(--color-muted)]">
      {t('ops.access.loading', 'Loading…')}
    </p>
  );
}

/** A short note after a request or a look starts; focused so it is read out, then it stays until the next action. */
function DoneNote({ message }: { message: string | null }) {
  const ref = useRef<HTMLParagraphElement>(null);
  useEffect(() => {
    if (message) ref.current?.focus();
  }, [message]);
  if (!message) return null;
  return (
    <p
      ref={ref}
      role="status"
      tabIndex={-1}
      className="text-[length:var(--text-sm)] text-[var(--color-success)] outline-none focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-[color:var(--color-focus)]"
    >
      {message}
    </p>
  );
}

type ListState<T> = { kind: 'loading' } | { kind: 'failed' } | { kind: 'ready'; rows: T[] };

/**
 * The read-only panels load only on a live business page, and only owner and support use them: kept out of the business
 * page's first load (business.tsx imports this module with React.lazy).
 */
export default function BusinessAccess({
  businessId,
  role,
}: {
  businessId: string;
  role: OpsRole | undefined;
}) {
  const can = accessActionsFor(role);
  return (
    <>
      {can.support ? <SupportAccessPanel businessId={businessId} /> : null}
      {can.look ? <LookPanel businessId={businessId} /> : null}
    </>
  );
}

function SupportAccessPanel({ businessId }: { businessId: string }) {
  const [grants, setGrants] = useState<ListState<SupportGrant>>({ kind: 'loading' });
  const [asking, setAsking] = useState(false);
  const [done, setDone] = useState<string | null>(null);
  const [reason, setReason] = useState('');
  const [ticket, setTicket] = useState('');
  const [minutes, setMinutes] = useState(SUPPORT_DEFAULT_MINUTES);
  const [errors, setErrors] = useState<Record<string, string>>({});
  const [tries, setTries] = useState(0);
  const [failure, setFailure] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const summary = useRef<HTMLDivElement>(null);
  const form = useRef<HTMLFormElement>(null);
  useFocusOnFailure(failure, summary);
  useFocusFirstError(errors, tries, form);
  const opener = useOpen();
  const askButton = useRef<HTMLButtonElement>(null);
  const returnFocus = useRef(false);
  useEffect(() => {
    if (!asking && returnFocus.current) {
      returnFocus.current = false;
      askButton.current?.focus();
    }
  }, [asking]);

  const reload = useCallback(
    () =>
      access.supportList(businessId).then(
        (r) => setGrants({ kind: 'ready', rows: r.data }),
        () => setGrants({ kind: 'failed' }),
      ),
    [businessId],
  );
  useEffect(() => {
    void reload();
  }, [reload]);

  const submit = async (e: FormEvent) => {
    e.preventDefault();
    if (busy) return;
    setFailure(null);
    const problems = checkWhy({ reason, ticket });
    if (Object.keys(problems).length > 0) {
      setErrors(problems);
      setTries((n) => n + 1);
      return;
    }
    setBusy(true);
    try {
      await access.requestSupport(businessId, { minutes, reason, ticket: ticket.trim() });
      setAsking(false);
      setReason('');
      setTicket('');
      setDone(t('ops.access.requestDone', 'Asked. The business sees the request in its CRM.'));
      await reload();
    } catch (err) {
      if (err instanceof OpsError && err.status === 422 && err.errors.length > 0) {
        setErrors(byField(err.errors));
        setTries((n) => n + 1);
      } else setFailure(businessProblemWords(err));
    } finally {
      setBusy(false);
    }
  };

  const now = new Date();
  return (
    <Panel
      title={t('ops.access.title', 'Support access')}
      lead={t(
        'ops.access.lead',
        'Ask the business for read-only access. Its admin approves it in the CRM, and it ends by itself.',
      )}
    >
      <FormErrorSummary ref={opener.failureRef} message={opener.failure} />
      {opener.blocked ? <OpenFallback url={opener.blocked} onUsed={opener.clearBlocked} /> : null}
      <DoneNote message={done} />
      {grants.kind === 'loading' ? <ListLoading /> : null}
      {grants.kind === 'failed' ? (
        <ListFailed
          onRetry={() => {
            setGrants({ kind: 'loading' });
            void reload();
          }}
        />
      ) : null}
      {grants.kind === 'ready' && grants.rows.length > 0 ? (
        <ul className="flex flex-col divide-y divide-[var(--color-line)]">
          {grants.rows.slice(0, 10).map((g) => (
            <li key={g.id} className="flex flex-wrap items-center justify-between gap-2 py-2">
              <span className="flex flex-col">
                <span className="flex items-center gap-2">
                  <Badge
                    variant={
                      g.status === 'approved' ? 'success' : g.status === 'pending' ? 'secondary' : 'outline'
                    }
                  >
                    {grantStatusWord(g.status)}
                  </Badge>
                  <span dir="ltr" className="text-[length:var(--text-sm)]">
                    {g.ticket}
                  </span>
                </span>
                <span className="text-[length:var(--text-sm)] text-[var(--color-muted)]">
                  {g.expiresAt && g.status === 'approved' ? (
                    <>
                      {t('ops.access.untilWord', 'Until')} <bdi>{dateTimeWord(g.expiresAt)}</bdi>
                    </>
                  ) : (
                    <>
                      {t('ops.access.askedWord', 'Asked')} <bdi>{dateTimeWord(g.createdAt)}</bdi>
                    </>
                  )}
                </span>
              </span>
              {canOpenGrant(g, now) ? (
                <Button
                  variant="outline"
                  isPending={opener.minting !== null}
                  onPress={() => void opener.open(g.id, () => access.openSupport(businessId, g.id))}
                >
                  {opener.minting === g.id
                    ? t('ops.access.opening', 'Opening…')
                    : t('ops.access.open', 'Open read-only view')}
                </Button>
              ) : null}
            </li>
          ))}
        </ul>
      ) : grants.kind === 'ready' ? (
        <p className="text-[length:var(--text-sm)] text-[var(--color-muted)]">
          {t('ops.access.none', 'No access has been asked for yet.')}
        </p>
      ) : null}
      {asking ? (
        <form ref={form} onSubmit={submit} noValidate className="flex flex-col gap-4">
          <FormErrorSummary ref={summary} message={failure} />
          <div className="grid gap-4 sm:grid-cols-2">
            <WhyFields
              kind="access"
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
            <LabelledSelect
              label={t('ops.access.length', 'How long')}
              selectedKey={String(minutes)}
              onChange={(k) => setMinutes(Number(k))}
            >
              {SUPPORT_MINUTES.map((m) => (
                <SelectItem key={m} id={String(m)}>
                  {t('ops.access.minutes', '{count, plural, one {# minute} other {# minutes}}', { count: m })}
                </SelectItem>
              ))}
            </LabelledSelect>
          </div>
          <div className="flex flex-wrap justify-end gap-2">
            <Button
              variant="outline"
              isPending={busy}
              onPress={() => {
                returnFocus.current = true;
                setAsking(false);
              }}
            >
              {t('ops.form.cancel', 'Cancel')}
            </Button>
            <Button type="submit" isPending={busy}>
              {busy ? t('ops.access.asking', 'Asking…') : t('ops.access.ask', 'Ask the business')}
            </Button>
          </div>
        </form>
      ) : (
        <div>
          <Button
            ref={askButton}
            variant="outline"
            onPress={() => {
              setDone(null);
              setAsking(true);
            }}
          >
            {t('ops.access.request', 'Ask for access')}
          </Button>
        </div>
      )}
    </Panel>
  );
}

function LookPanel({ businessId }: { businessId: string }) {
  const [looks, setLooks] = useState<ListState<FounderLook>>({ kind: 'loading' });
  const [starting, setStarting] = useState(false);
  const [done, setDone] = useState<string | null>(null);
  const [ending, setEnding] = useState<string | null>(null);
  const [confirming, setConfirming] = useState<string | null>(null);
  const [endFailure, setEndFailure] = useState<string | null>(null);
  const endSummary = useRef<HTMLDivElement>(null);
  useFocusOnFailure(endFailure, endSummary);
  const [reason, setReason] = useState('');
  const [ticket, setTicket] = useState('');
  const [code, setCode] = useState('');
  const [hours, setHours] = useState(LOOK_DEFAULT_HOURS);
  const [errors, setErrors] = useState<Record<string, string>>({});
  const [tries, setTries] = useState(0);
  const [failure, setFailure] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const summary = useRef<HTMLDivElement>(null);
  const form = useRef<HTMLFormElement>(null);
  useFocusOnFailure(failure, summary);
  useFocusFirstError(errors, tries, form);
  const opener = useOpen();
  const startButton = useRef<HTMLButtonElement>(null);
  const returnFocus = useRef(false);
  useEffect(() => {
    if (!starting && returnFocus.current) {
      returnFocus.current = false;
      startButton.current?.focus();
    }
  }, [starting]);

  const reload = useCallback(
    () =>
      access.looks(businessId).then(
        (r) => setLooks({ kind: 'ready', rows: r.data }),
        () => setLooks({ kind: 'failed' }),
      ),
    [businessId],
  );
  useEffect(() => {
    void reload();
  }, [reload]);

  const submit = async (e: FormEvent) => {
    e.preventDefault();
    if (busy) return;
    setFailure(null);
    const problems = checkWhy({ reason, ticket, code });
    if (Object.keys(problems).length > 0) {
      setErrors(problems);
      setTries((n) => n + 1);
      return;
    }
    setBusy(true);
    try {
      await access.startLook(businessId, { minutes: hours * 60, reason, ticket: ticket.trim(), code });
      setStarting(false);
      setReason('');
      setTicket('');
      setCode('');
      setDone(t('ops.look.started', 'Look started. Open the read-only view from the list.'));
      await reload();
    } catch (err) {
      setCode('');
      if (err instanceof OpsError && err.code === 'totp_invalid') {
        setErrors({ code: 'format' });
        setTries((n) => n + 1);
      } else if (err instanceof OpsError && err.status === 422 && err.errors.length > 0) {
        setErrors(byField(err.errors));
        setTries((n) => n + 1);
      } else setFailure(businessProblemWords(err));
    } finally {
      setBusy(false);
    }
  };

  const end = async (lookId: string) => {
    if (ending) return;
    setEnding(lookId);
    setEndFailure(null);
    setDone(null);
    try {
      await access.endLook(businessId, lookId);
      setConfirming(null);
    } catch (err) {
      setEndFailure(businessProblemWords(err));
    } finally {
      setEnding(null);
    }
    await reload();
  };

  const now = new Date();
  const open = looks.kind === 'ready' ? looks.rows.filter((l) => isLookOpen(l, now)) : [];
  const mineOpen = open.some((l) => l.mine);
  return (
    <Panel
      title={t('ops.look.title', 'Look inside')}
      lead={t(
        'ops.look.lead',
        'Owners only. A read-only view the business does not see. Nothing can be changed, sent or downloaded. Every page you read is in our activity log.',
      )}
    >
      <FormErrorSummary ref={opener.failureRef} message={opener.failure} />
      <FormErrorSummary ref={endSummary} message={endFailure} />
      {opener.blocked ? <OpenFallback url={opener.blocked} onUsed={opener.clearBlocked} /> : null}
      <DoneNote message={done} />
      {looks.kind === 'loading' ? <ListLoading /> : null}
      {looks.kind === 'failed' ? (
        <ListFailed
          onRetry={() => {
            setLooks({ kind: 'loading' });
            void reload();
          }}
        />
      ) : null}
      {open.length > 0 ? (
        <ul className="flex flex-col divide-y divide-[var(--color-line)]">
          {open.map((l) => (
            <li key={l.id} className="flex flex-col gap-2 py-2">
              <div className="flex flex-wrap items-center justify-between gap-2">
                <span className="flex flex-col">
                  <span className="flex items-center gap-2">
                    <Badge variant="warning">
                      {l.mine ? t('ops.look.mine', 'Your look') : t('ops.look.other', 'Another owner')}
                    </Badge>
                    <span dir="ltr" className="text-[length:var(--text-sm)]">
                      {l.ticket}
                    </span>
                  </span>
                  <span className="text-[length:var(--text-sm)] text-[var(--color-muted)]">
                    {t('ops.access.untilWord', 'Until')} <bdi>{dateTimeWord(l.expiresAt)}</bdi>
                  </span>
                </span>
                <span className="flex gap-2">
                  {l.mine ? (
                    <Button
                      variant="outline"
                      isPending={opener.minting !== null}
                      onPress={() => void opener.open(l.id, () => access.openLook(businessId, l.id))}
                    >
                      {opener.minting === l.id
                        ? t('ops.access.opening', 'Opening…')
                        : t('ops.access.open', 'Open read-only view')}
                    </Button>
                  ) : null}
                  {confirming === l.id ? null : (
                    <Button
                      variant="outline"
                      isPending={ending === l.id}
                      onPress={() => (l.mine ? void end(l.id) : setConfirming(l.id))}
                    >
                      {ending === l.id ? t('ops.look.ending', 'Ending…') : t('ops.look.end', 'End look')}
                    </Button>
                  )}
                </span>
              </div>
              {confirming === l.id ? (
                <div className="flex flex-wrap items-center justify-end gap-2 text-[length:var(--text-sm)]">
                  <span>
                    {t('ops.look.confirmOther', 'End another owner’s look for ticket')}{' '}
                    <bdi dir="ltr">{l.ticket}</bdi>?
                  </span>
                  <Button
                    variant="outline"
                    size="sm"
                    isPending={ending !== null}
                    onPress={() => setConfirming(null)}
                  >
                    {t('ops.look.keep', 'Keep it')}
                  </Button>
                  <Button
                    variant="destructive"
                    size="sm"
                    isPending={ending === l.id}
                    onPress={() => void end(l.id)}
                  >
                    {ending === l.id ? t('ops.look.ending', 'Ending…') : t('ops.look.endIt', 'End it')}
                  </Button>
                </div>
              ) : null}
            </li>
          ))}
        </ul>
      ) : null}
      {starting ? (
        <form ref={form} onSubmit={submit} noValidate className="flex flex-col gap-4">
          <FormErrorSummary ref={summary} message={failure} />
          <div className="grid gap-4 sm:grid-cols-2">
            <WhyFields
              kind="access"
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
            <LabelledSelect
              label={t('ops.access.length', 'How long')}
              selectedKey={String(hours)}
              onChange={(k) => setHours(Number(k))}
            >
              {LOOK_HOURS.map((h) => (
                <SelectItem key={h} id={String(h)}>
                  {t('ops.look.hours', '{count, plural, one {# hour} other {# hours}}', { count: h })}
                </SelectItem>
              ))}
            </LabelledSelect>
            <div data-field="code">
              <CodeField
                name="code"
                label={t('ops.look.code', 'Authenticator code')}
                description={t('ops.look.codeHint', 'Needed now, even if you entered it a moment ago.')}
                value={code}
                onChange={(v) => {
                  setCode(v);
                  setErrors(({ code: _c, ...rest }) => rest);
                }}
                {...(errors.code ? { error: fieldErrorWord('code', errors.code) } : {})}
              />
            </div>
          </div>
          <div className="flex flex-wrap justify-end gap-2">
            <Button
              variant="outline"
              isPending={busy}
              onPress={() => {
                returnFocus.current = true;
                setStarting(false);
              }}
            >
              {t('ops.form.cancel', 'Cancel')}
            </Button>
            <Button type="submit" isPending={busy}>
              {busy ? t('ops.look.starting', 'Starting…') : t('ops.look.start', 'Start look')}
            </Button>
          </div>
        </form>
      ) : mineOpen ? null : (
        <div>
          <Button
            ref={startButton}
            variant="outline"
            onPress={() => {
              setDone(null);
              setStarting(true);
            }}
          >
            {t('ops.look.new', 'Start a look')}
          </Button>
        </div>
      )}
    </Panel>
  );
}
