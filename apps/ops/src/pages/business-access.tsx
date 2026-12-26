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
    <section className="flex flex-col gap-4 rounded-[var(--radius-panel)] border border-[var(--color-line)] bg-[var(--color-surface)] p-4">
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

/** Opens the read-only view; when the browser blocks the window, a link to open it by hand (it works for one minute). */
function useOpen() {
  const [blocked, setBlocked] = useState<string | null>(null);
  const [failure, setFailure] = useState<string | null>(null);
  const open = useCallback(async (mint: () => Promise<{ url: string }>) => {
    setFailure(null);
    setBlocked(null);
    try {
      const r = await openInNewWindow(mint);
      if (!r.opened) setBlocked(r.url);
    } catch (e) {
      setFailure(businessProblemWords(e));
    }
  }, []);
  return { open, blocked, failure };
}

function OpenFallback({ url }: { url: string }) {
  return (
    <p role="status" className="text-[length:var(--text-sm)]">
      {t('ops.access.blocked', 'Your browser blocked the new window.')}{' '}
      <a
        href={url}
        target="_blank"
        rel="noopener noreferrer"
        className="text-[var(--color-accent)] underline"
      >
        {t('ops.access.openHere', 'Open the read-only view')}
      </a>{' '}
      {t('ops.access.blockedHint', '(this link works for one minute)')}
    </p>
  );
}

export function BusinessAccess({ businessId, role }: { businessId: string; role: OpsRole | undefined }) {
  const can = accessActionsFor(role);
  return (
    <>
      {can.support ? <SupportAccessPanel businessId={businessId} /> : null}
      {can.look ? <LookPanel businessId={businessId} /> : null}
    </>
  );
}

function SupportAccessPanel({ businessId }: { businessId: string }) {
  const [grants, setGrants] = useState<SupportGrant[] | null>(null);
  const [asking, setAsking] = useState(false);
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

  const reload = useCallback(
    () =>
      access.supportList(businessId).then(
        (r) => setGrants(r.data),
        () => setGrants([]),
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
      {opener.failure ? <FormErrorSummary message={opener.failure} /> : null}
      {opener.blocked ? <OpenFallback url={opener.blocked} /> : null}
      {grants && grants.length > 0 ? (
        <ul className="flex flex-col divide-y divide-[var(--color-line)]">
          {grants.slice(0, 10).map((g) => (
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
                  {g.expiresAt && g.status === 'approved'
                    ? t('ops.access.until', 'Until {time}', { time: dateTimeWord(g.expiresAt) })
                    : t('ops.access.asked', 'Asked {time}', { time: dateTimeWord(g.createdAt) })}
                </span>
              </span>
              {canOpenGrant(g, now) ? (
                <Button
                  variant="outline"
                  onPress={() => void opener.open(() => access.openSupport(businessId, g.id))}
                >
                  {t('ops.access.open', 'Open read-only view')}
                </Button>
              ) : null}
            </li>
          ))}
        </ul>
      ) : grants ? (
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
            <Button variant="outline" onPress={() => setAsking(false)} isDisabled={busy}>
              {t('ops.form.cancel', 'Cancel')}
            </Button>
            <Button type="submit" isDisabled={busy}>
              {busy ? t('ops.access.asking', 'Asking…') : t('ops.access.ask', 'Ask the business')}
            </Button>
          </div>
        </form>
      ) : (
        <div>
          <Button variant="outline" onPress={() => setAsking(true)}>
            {t('ops.access.request', 'Ask for access')}
          </Button>
        </div>
      )}
    </Panel>
  );
}

function LookPanel({ businessId }: { businessId: string }) {
  const [looks, setLooks] = useState<FounderLook[] | null>(null);
  const [starting, setStarting] = useState(false);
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

  const reload = useCallback(
    () =>
      access.looks(businessId).then(
        (r) => setLooks(r.data),
        () => setLooks([]),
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
    try {
      await access.endLook(businessId, lookId);
    } catch (err) {
      setFailure(businessProblemWords(err));
    }
    await reload();
  };

  const now = new Date();
  const open = (looks ?? []).filter((l) => isLookOpen(l, now));
  const mineOpen = open.some((l) => l.mine);
  return (
    <Panel
      title={t('ops.look.title', 'Look inside')}
      lead={t(
        'ops.look.lead',
        'Owners only. A read-only view the business does not see. Nothing can be changed, sent or downloaded. Every page you read is in our activity log.',
      )}
    >
      {opener.failure ? <FormErrorSummary message={opener.failure} /> : null}
      {opener.blocked ? <OpenFallback url={opener.blocked} /> : null}
      {open.length > 0 ? (
        <ul className="flex flex-col divide-y divide-[var(--color-line)]">
          {open.map((l) => (
            <li key={l.id} className="flex flex-wrap items-center justify-between gap-2 py-2">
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
                  {t('ops.access.until', 'Until {time}', { time: dateTimeWord(l.expiresAt) })}
                </span>
              </span>
              <span className="flex gap-2">
                {l.mine ? (
                  <Button
                    variant="outline"
                    onPress={() => void opener.open(() => access.openLook(businessId, l.id))}
                  >
                    {t('ops.access.open', 'Open read-only view')}
                  </Button>
                ) : null}
                <Button variant="outline" onPress={() => void end(l.id)}>
                  {t('ops.look.end', 'End look')}
                </Button>
              </span>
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
            <Button variant="outline" onPress={() => setStarting(false)} isDisabled={busy}>
              {t('ops.form.cancel', 'Cancel')}
            </Button>
            <Button type="submit" isDisabled={busy}>
              {busy ? t('ops.look.starting', 'Starting…') : t('ops.look.start', 'Start look')}
            </Button>
          </div>
        </form>
      ) : mineOpen ? null : (
        <div>
          <Button variant="outline" onPress={() => setStarting(true)}>
            {t('ops.look.new', 'Start a look')}
          </Button>
        </div>
      )}
    </Panel>
  );
}
