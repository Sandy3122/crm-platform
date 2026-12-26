// Pieces the three Platform pages share (M17-20, M17-21): the owner gate, the page frame with its sub-navigation, a
// section card, the reason and ticket fields of a sensitive action, a load hook with the designed states, and dates.

import { PageStates } from '@ops/components/page-states';
import { checkReason, REASONS, type ReasonCode, type ReasonProblems, reasonBody } from '@ops/lib/platform';
import { t } from '@ops/lib/t';
import { useTitle } from '@ops/lib/use-title';
import { canOpen } from '@ops/nav/menu';
import { session } from '@ops/session/store';
import { type ReactNode, useCallback, useEffect, useId, useState, useSyncExternalStore } from 'react';
import { NavLink } from 'react-router';
import { FormField } from '@/components/patterns/form-pattern';
import { Input } from '@/components/ui/input';
import { Select, SelectItem } from '@/components/ui/select';

export function reasonLabel(code: ReasonCode): string {
  switch (code) {
    case 'routine_check':
      return t('ops.platform.reason.routineCheck', 'Routine check');
    case 'incident':
      return t('ops.platform.reason.incident', 'Incident');
    case 'customer_request':
      return t('ops.platform.reason.customerRequest', 'A business asked');
    case 'key_rotation':
      return t('ops.platform.reason.keyRotation', 'Key change or rotation');
    case 'abuse':
      return t('ops.platform.reason.abuse', 'Abuse');
    case 'partner_onboarding':
      return t('ops.platform.reason.partnerOnboarding', 'Partner set-up');
    case 'other':
      return t('ops.platform.reason.other', 'Other');
  }
}

/** The page frame: title, the three Platform pages as tabs-like links, and the owner gate (Platform is the owners'). */
export function PlatformFrame({ title, children }: { title: string; children: ReactNode }) {
  useTitle(title);
  const me = useSyncExternalStore(session.subscribe, session.get);
  const allowed = canOpen(me?.role, 'platform');
  const links = [
    { to: '/platform/settings', label: t('ops.platform.nav.settings', 'Settings') },
    { to: '/platform/maintenance', label: t('ops.platform.nav.maintenance', 'Maintenance') },
    { to: '/platform/email', label: t('ops.platform.nav.email', 'E-mail') },
  ];
  return (
    <div className="mx-auto flex max-w-5xl flex-col gap-6">
      <div className="flex flex-col gap-3">
        <h1 className="text-[length:var(--text-2xl)] font-semibold text-[var(--color-ink)]">{title}</h1>
        {allowed && (
          <nav aria-label={t('ops.platform.nav.label', 'Platform pages')}>
            <ul className="flex flex-wrap gap-1 border-b border-[var(--color-line)]">
              {links.map((l) => (
                <li key={l.to}>
                  <NavLink
                    to={l.to}
                    className={({ isActive }) =>
                      `-mb-px inline-flex h-9 items-center border-b-2 px-3 text-[length:var(--text-sm)] font-medium outline-none focus-visible:outline-2 focus-visible:outline-[color:var(--color-focus)] ${
                        isActive
                          ? 'border-[var(--color-accent)] text-[var(--color-ink)]'
                          : 'border-transparent text-[var(--color-muted)] hover:text-[var(--color-ink)]'
                      }`
                    }
                  >
                    {l.label}
                  </NavLink>
                </li>
              ))}
            </ul>
          </nav>
        )}
      </div>
      {allowed ? children : <PageStates state={{ kind: 'forbidden' }} />}
    </div>
  );
}

/** One titled part of a page. */
export function Section({
  title,
  description,
  children,
}: {
  title: string;
  description?: string;
  children: ReactNode;
}) {
  const id = useId();
  return (
    <section
      aria-labelledby={id}
      className="flex flex-col gap-4 rounded-[var(--radius-panel)] border border-[var(--color-line)] bg-[var(--color-surface)] p-5"
    >
      <div className="flex flex-col gap-1">
        <h2 id={id} className="text-[length:var(--text-lg)] font-semibold text-[var(--color-ink)]">
          {title}
        </h2>
        {description && (
          <p className="text-[length:var(--text-sm)] text-[var(--color-muted)]">{description}</p>
        )}
      </div>
      {children}
    </section>
  );
}

/** The reason (always) and the ticket (optional or required) of a sensitive action. */
export function ReasonFields({
  name,
  reason,
  ticket,
  onReason,
  onTicket,
  problems,
  ticketRequired = false,
}: {
  name: string;
  reason: string;
  ticket: string;
  onReason: (v: string) => void;
  onTicket: (v: string) => void;
  problems: ReasonProblems;
  ticketRequired?: boolean;
}) {
  const labelId = useId();
  const errorId = useId();
  return (
    <div className="grid gap-4 sm:grid-cols-2">
      <div className="flex flex-col gap-1">
        <span id={labelId} className="text-[length:var(--text-sm)] font-medium text-[color:var(--color-ink)]">
          {t('ops.platform.reason.label', 'Reason')}
        </span>
        <Select
          aria-labelledby={labelId}
          aria-describedby={problems.reason ? errorId : undefined}
          selectedKey={reason || null}
          onSelectionChange={(k) => onReason(String(k))}
          placeholder={t('ops.platform.reason.placeholder', 'Choose a reason')}
          isInvalid={Boolean(problems.reason)}
          isRequired
          name={`${name}-reason`}
        >
          {REASONS.map((r) => (
            <SelectItem key={r} id={r}>
              {reasonLabel(r)}
            </SelectItem>
          ))}
        </Select>
        {problems.reason && (
          <p id={errorId} className="text-[length:var(--text-sm)] text-[color:var(--color-danger)]">
            {t('ops.platform.reason.required', 'Choose why you are doing this. It goes in the activity log.')}
          </p>
        )}
      </div>
      <FormField
        name={`${name}-ticket`}
        label={
          ticketRequired
            ? t('ops.platform.ticket.labelRequired', 'Ticket')
            : t('ops.platform.ticket.label', 'Ticket (optional)')
        }
        value={ticket}
        onChange={onTicket}
        isRequired={ticketRequired}
        validationBehavior="aria"
        error={
          problems.ticket === 'required'
            ? t('ops.platform.ticket.required', 'This action needs a ticket number.')
            : problems.ticket === 'format'
              ? t('ops.platform.ticket.format', 'Write the ticket like SUP-123.')
              : undefined
        }
      >
        <Input dir="ltr" autoComplete="off" spellCheck={false} />
      </FormField>
    </div>
  );
}

export type Load<T> = { kind: 'loading' } | { kind: 'ready'; data: T } | { kind: 'error' };

/** Loads once, again on `reload` and when a value in `deps` changes; the page draws the loading and error states from it. */
export function useLoad<T>(fn: () => Promise<T>, deps: readonly unknown[] = []): [Load<T>, () => void] {
  const [state, setState] = useState<Load<T>>({ kind: 'loading' });
  const [round, setRound] = useState(0);
  // biome-ignore lint/correctness/useExhaustiveDependencies: `fn` is a fresh arrow on every render; `round` and `deps` reload
  useEffect(() => {
    let live = true;
    // a reload keeps what is on the page until the new answer comes (no flash, no lost result line)
    setState((s) => (s.kind === 'ready' ? s : { kind: 'loading' }));
    fn().then(
      (data) => live && setState({ kind: 'ready', data }),
      () => live && setState({ kind: 'error' }),
    );
    return () => {
      live = false;
    };
  }, [round, ...deps]);
  return [state, useCallback(() => setRound((r) => r + 1), [])];
}

/** The reason and ticket of one sensitive action: its fields, and `check()` that answers the body part or null. */
export function useReasonFields(ticketRequired = false) {
  const [reason, setReason] = useState('');
  const [ticket, setTicket] = useState('');
  const [problems, setProblems] = useState<ReasonProblems>({});
  const check = (): { reason: string; ticket?: string } | null => {
    const p = checkReason({ reason, ticket }, ticketRequired);
    setProblems(p);
    return Object.keys(p).length > 0 ? null : reasonBody({ reason, ticket });
  };
  const fields = (name: string) => (
    <ReasonFields
      name={name}
      reason={reason}
      ticket={ticket}
      onReason={setReason}
      onTicket={setTicket}
      problems={problems}
      ticketRequired={ticketRequired}
    />
  );
  return { reason, ticket, check, fields };
}

/** A date and time in the reader's language (the stored value is UTC). */
export function when(iso: string | null): string {
  if (!iso) return t('ops.platform.never', 'Never');
  return new Intl.DateTimeFormat(document.documentElement.lang || 'en', {
    dateStyle: 'medium',
    timeStyle: 'short',
  }).format(new Date(iso));
}

/** A polite line that announces the result of an action to screen readers too. */
export function Result({ tone, children }: { tone: 'ok' | 'problem'; children: ReactNode }) {
  return (
    <p
      role={tone === 'problem' ? 'alert' : 'status'}
      className={`rounded-[var(--radius-control)] border p-3 text-[length:var(--text-sm)] ${
        tone === 'problem'
          ? 'border-[color:var(--color-danger)] text-[color:var(--color-danger)]'
          : 'border-[var(--color-line)] bg-[var(--color-canvas)] text-[var(--color-ink)]'
      }`}
    >
      {children}
    </p>
  );
}
