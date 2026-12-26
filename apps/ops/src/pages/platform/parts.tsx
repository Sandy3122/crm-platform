// Pieces the three Platform pages share (M17-20, M17-21): the owner gate, the page frame with its sub-navigation, a
// section card, the reason and ticket fields of a sensitive action, a load hook with the designed states, and dates.

import { PageStates } from '@ops/components/page-states';
import { checkReason, REASONS, type ReasonCode, type ReasonProblems, reasonBody } from '@ops/lib/platform';
import { t } from '@ops/lib/t';
import { useTitle } from '@ops/lib/use-title';
import { canOpen } from '@ops/nav/menu';
import { session } from '@ops/session/store';
import {
  type ComponentProps,
  type ReactNode,
  type RefObject,
  useCallback,
  useEffect,
  useId,
  useRef,
  useState,
  useSyncExternalStore,
} from 'react';
import { NavLink } from 'react-router';
import { FormField } from '@/components/patterns/form-pattern';
import { Button } from '@/components/ui/button';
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

/**
 * The reason and ticket of one sensitive action: its fields, and `check()` that answers the body part or null. Put `formRef` on
 * the form: a failed check (or `refuse()` from the form's own checks) focuses its first invalid field.
 */
export function useReasonFields<T extends HTMLElement = HTMLFormElement>(ticketRequired = false) {
  const [reason, setReason] = useState('');
  const [ticket, setTicket] = useState('');
  const [problems, setProblems] = useState<ReasonProblems>({});
  // the form's own fields (a business id, an address) call `refuse` too, so the focus goes to the first invalid one
  const { ref: formRef, refuse } = useFocusInvalid<T>();
  const check = (): { reason: string; ticket?: string } | null => {
    const p = checkReason({ reason, ticket }, ticketRequired);
    setProblems(p);
    if (Object.keys(p).length > 0) {
      refuse();
      return null;
    }
    return reasonBody({ reason, ticket });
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
  return { reason, ticket, check, fields, formRef, refuse };
}

/** A date and time in the reader's language and time zone, with the zone named (the stored value is UTC). */
export function when(iso: string | null): string {
  if (!iso) return t('ops.platform.never', 'Never');
  return new Intl.DateTimeFormat(document.documentElement.lang || 'en', {
    year: 'numeric',
    month: 'short',
    day: 'numeric',
    hour: 'numeric',
    minute: '2-digit',
    timeZoneName: 'short',
  }).format(new Date(iso));
}

/** The same date for a sentence: isolated (FSI ... PDI, as <bdi> does), so it keeps its order in a right-to-left sentence. */
export function whenInText(iso: string | null): string {
  return `\u2068${when(iso)}\u2069`;
}

/** A date on its own (a table cell): a <time> inside <bdi>. */
export function When({ iso }: { iso: string | null }) {
  if (!iso) return <>{when(null)}</>;
  return (
    <bdi>
      <time dateTime={iso}>{when(iso)}</time>
    </bdi>
  );
}

const FOCUS_RING =
  'outline-none focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-[color:var(--color-focus)]';

/**
 * Moves the keyboard focus to the element when `key` changes to a value (the answer of an action: a new object each time), so a
 * keyboard or screen reader user lands on the result or the error. After the next frame, so a closing dialog's own focus return
 * comes first.
 */
export function useFocusOn<T extends HTMLElement>(
  key: unknown,
  /** what to focus inside the element instead of the element itself (nothing found: the element) */
  pick?: (el: T) => HTMLElement | null,
): RefObject<T | null> {
  const ref = useRef<T>(null);
  const pickRef = useRef(pick);
  pickRef.current = pick;
  useEffect(() => {
    if (key === undefined || key === null || key === false || key === 0) return;
    const id = requestAnimationFrame(() => {
      const el = ref.current;
      if (!el) return;
      (pickRef.current?.(el) ?? el).focus();
    });
    return () => cancelAnimationFrame(id);
  }, [key]);
  return ref;
}

/** The first field of a form that shows an error: an invalid input, or the button of an invalid select. */
const firstInvalid = (el: HTMLElement): HTMLElement | null =>
  el.querySelector<HTMLElement>('[aria-invalid="true"], [data-invalid] button');

/**
 * A form that was sent with errors moves the focus to its first invalid field: put `ref` on the form and call `refuse()`
 * whenever its checks fail.
 */
export function useFocusInvalid<T extends HTMLElement = HTMLFormElement>() {
  const [round, setRound] = useState(0);
  const ref = useFocusOn<T>(round, firstInvalid);
  return { ref, refuse: useCallback(() => setRound((r) => r + 1), []) };
}

/** A table that may scroll sideways: a named region the keyboard can reach and scroll (WCAG 2.1.1). */
export function ScrollRegion({
  label,
  focusKey,
  children,
}: {
  label: string;
  /** focus the region when this changes to a value (it shows an action's answer) */
  focusKey?: unknown;
  children: ReactNode;
}) {
  const ref = useFocusOn<HTMLElement>(focusKey);
  return (
    <section
      ref={ref}
      aria-label={label}
      // biome-ignore lint/a11y/noNoninteractiveTabindex: a scrolling region must be reachable by keyboard to be scrolled
      tabIndex={0}
      className={`overflow-x-auto rounded-[var(--radius-control)] ${FOCUS_RING}`}
    >
      {children}
    </section>
  );
}

/**
 * A button that runs an action: while `busy` it stays focusable and is announced as unavailable (aria-disabled through
 * react-aria's pending state) instead of becoming disabled, so the keyboard focus is not lost.
 */
export function ActionButton({
  busy,
  className,
  ...props
}: ComponentProps<typeof Button> & { busy: boolean }) {
  return (
    <Button
      {...props}
      isPending={busy}
      className={`data-[pending]:cursor-progress data-[pending]:opacity-60 ${typeof className === 'string' ? className : ''}`}
    />
  );
}

/** A line with the result of an action, announced to screen readers; focused when `focusKey` changes to a value. */
export function Result({
  tone,
  focusKey,
  children,
}: {
  tone: 'ok' | 'problem';
  focusKey?: unknown;
  children: ReactNode;
}) {
  const ref = useFocusOn<HTMLDivElement>(focusKey);
  return (
    <div
      ref={ref}
      tabIndex={-1}
      role={tone === 'problem' ? 'alert' : 'status'}
      className={`rounded-[var(--radius-control)] border p-3 text-[length:var(--text-sm)] ${FOCUS_RING} ${
        tone === 'problem'
          ? 'border-[color:var(--color-danger)] text-[color:var(--color-danger)]'
          : 'border-[var(--color-line)] bg-[var(--color-canvas)] text-[var(--color-ink)]'
      }`}
    >
      {children}
    </div>
  );
}

/** A refusal code of a tool, in words; any code we do not know gets one neutral sentence (never the code itself). */
export function refusalWords(code: string | undefined): string {
  switch (code) {
    case 'no_such_business':
      return t('ops.platform.refused.noBusiness', 'No business has this id. Nothing changed.');
    case 'store_cannot_list':
      return t(
        'ops.platform.job.storeCannotList',
        'The secret store of this deployment cannot list its secrets.',
      );
    case 'no_secret_store':
      return t('ops.platform.refused.noStore', 'This deployment has no secret store. Nothing changed.');
    case 'no_fingerprint_key':
      return t(
        'ops.platform.job.noFingerprintKey',
        'This deployment has no fingerprint key, so this tool cannot run.',
      );
    case 'count_mismatch':
      return t('ops.platform.job.countMismatch', 'The number changed since the preview. Preview again.');
    case 'stopped_half_way':
      return t(
        'ops.platform.refused.halfWay',
        'It stopped part of the way. Preview again to see what is left; it is safe to repeat.',
      );
    default:
      return t('ops.platform.refused.other', 'The server refused this. Nothing changed.');
  }
}
