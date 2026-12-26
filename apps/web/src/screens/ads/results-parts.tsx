// Small pieces the three ad-result pages share (M16-12b): the state badges (a word and an icon, never colour alone), the list of
// warnings (a hint, never a stop), and the line that offers the second-factor page when a write asks for one.
import {
  CircleAlert,
  CircleCheck,
  CircleHelp,
  CirclePause,
  CircleX,
  Clock,
  Info,
  KeyRound,
  Send,
  ShieldAlert,
  TriangleAlert,
} from 'lucide-react';
import { createContext, type ReactNode, useContext } from 'react';
import { Badge, type BadgeProps } from '@/components/ui/badge';
import { Icon } from '@/components/ui/icon';
import { textLink } from '@/records/link-style';
import { t } from '@/records/t';
import { SecondFactorLink } from '../settings/webhooks-parts';
import type { ConnectionState, PlatformKey, ResultState } from './results-rules';
import {
  type CheckPoint,
  checklistTitle,
  connectionStateName,
  googleChecklist,
  metaChecklist,
  newTab,
  nothingSendsYet,
  stateName,
  viewOnly,
  warningWords,
} from './results-words';

type Variant = NonNullable<BadgeProps['variant']>;

/**
 * The word of a badge is in the ink colour (the tinted success badge on white reads 4.4:1, under the 4.5:1 of WCAG AA); the icon
 * keeps the colour of its kind, so colour is never the only signal.
 */
const TONE: Record<Variant, string> = {
  default: 'text-[var(--color-accent)]',
  secondary: 'text-[var(--color-muted)]',
  outline: 'text-[var(--color-ink)]',
  success: 'text-[var(--color-success)]',
  warning: 'text-[var(--color-warning)]',
  danger: 'text-[var(--color-danger)]',
};

const CONNECTION: Record<ConnectionState, { variant: Variant; icon: typeof Clock; name: string }> = {
  working: { variant: 'success', icon: CircleCheck, name: 'CircleCheck' },
  not_connected: { variant: 'secondary', icon: CirclePause, name: 'CirclePause' },
  needs_token: { variant: 'warning', icon: KeyRound, name: 'KeyRound' },
  access_expired: { variant: 'warning', icon: TriangleAlert, name: 'TriangleAlert' },
  blocked: { variant: 'danger', icon: ShieldAlert, name: 'ShieldAlert' },
  other: { variant: 'secondary', icon: CircleHelp, name: 'CircleHelp' },
};

export function ConnectionBadge({ state }: { state: ConnectionState }) {
  const b = CONNECTION[state];
  return (
    <Badge
      variant={b.variant}
      data-connection-state={state}
      className="gap-1 whitespace-nowrap text-[var(--color-ink)]"
    >
      <Icon icon={b.icon} name={b.name} className={`size-3.5 ${TONE[b.variant]}`} />
      {connectionStateName(state)}
    </Badge>
  );
}

const RESULT: Record<ResultState, { variant: Variant; icon: typeof Clock; name: string }> = {
  waiting: { variant: 'secondary', icon: Clock, name: 'Clock' },
  sending: { variant: 'secondary', icon: Send, name: 'Send' },
  checking: { variant: 'secondary', icon: Clock, name: 'Clock' },
  accepted: { variant: 'success', icon: CircleCheck, name: 'CircleCheck' },
  tested: { variant: 'secondary', icon: Info, name: 'Info' },
  refused: { variant: 'danger', icon: CircleX, name: 'CircleX' },
  not_sent: { variant: 'warning', icon: CirclePause, name: 'CirclePause' },
  unknown: { variant: 'warning', icon: CircleHelp, name: 'CircleHelp' },
};

export function ResultBadge({ state }: { state: ResultState }) {
  const b = RESULT[state] ?? RESULT.unknown;
  return (
    <Badge
      variant={b.variant}
      data-result-state={state}
      className="gap-1 whitespace-nowrap text-[var(--color-ink)]"
    >
      <Icon icon={b.icon} name={b.name} className={`size-3.5 ${TONE[b.variant]}`} />
      {stateName(state)}
    </Badge>
  );
}

/**
 * Notes the server gave a save or a list. Each is a sentence with an icon; none stops anything. The same code twice shows once.
 * `label` names the list for assistive technology.
 */
export function Notes({ codes, label }: { codes: readonly string[]; label: string }) {
  const seen = [...new Set(codes)];
  if (seen.length === 0) return null;
  return (
    <ul
      aria-label={label}
      data-notes
      className="flex flex-col gap-2 rounded-[var(--radius-control)] border border-[var(--color-line)] bg-[color-mix(in_srgb,var(--color-warning)_6%,transparent)] p-3"
    >
      {seen.map((code) => (
        <li
          key={code}
          data-note={code}
          className="flex items-start gap-2 text-[length:var(--text-sm)] text-[var(--color-ink)]"
        >
          <Icon
            icon={CircleAlert}
            name="CircleAlert"
            className="mt-0.5 size-4 shrink-0 text-[var(--color-warning)]"
          />
          <span>
            <span className="sr-only">{t('ads.results.note', 'Note: ')}</span>
            {warningWords(code)}
          </span>
        </li>
      ))}
    </ul>
  );
}

/** The sentence and the link of a step-up refusal, in the place of a message (a sheet or dialog passes this as its `action`). */
export const stepUpAction = (stepUp: boolean): ReactNode => (stepUp ? <SecondFactorLink /> : undefined);

/** A one-line problem of a control that has no form (a switch or a mode). It is read out as soon as it appears. */
export function Problem({ message, action }: { message: string | null; action?: ReactNode }) {
  if (!message) return null;
  return (
    <p
      role="alert"
      data-problem
      className="flex flex-wrap items-center gap-x-3 gap-y-1 text-[length:var(--text-sm)] text-[var(--color-danger)]"
    >
      <span>{message}</span>
      {action}
    </p>
  );
}

/**
 * The go-live check list for Meta (M16-13a decision 9): four points in fixed words, each with Meta's own help page where there is
 * one. It is advice and never a stop. On the Meta card it folds away; in the Go live dialog it is open.
 */
export function MetaChecklist({ folded = false }: { folded?: boolean }) {
  return <Checklist platform="meta" points={metaChecklist()} folded={folded} />;
}

/** The same for Google (M16-14a): facts with a source, advice only. */
export function GoogleChecklist({ folded = false }: { folded?: boolean }) {
  return <Checklist platform="google" points={googleChecklist()} folded={folded} />;
}

function Checklist({
  platform,
  points,
  folded,
}: {
  platform: PlatformKey;
  points: CheckPoint[];
  folded: boolean;
}) {
  const list = (
    <ul data-checklist={platform} className="mt-2 flex flex-col gap-2">
      {points.map((p) => (
        <li
          key={p.id}
          data-check={p.id}
          className="flex items-start gap-2 text-[length:var(--text-sm)] text-[var(--color-ink)]"
        >
          <Icon icon={Info} name="Info" className="mt-0.5 size-4 shrink-0 text-[var(--color-muted)]" />
          <span>
            {p.text}
            {p.link ? (
              <>
                {' '}
                <a href={p.link.href} target="_blank" rel="noopener noreferrer" className={textLink}>
                  {newTab(p.link.label)}
                </a>
              </>
            ) : null}
          </span>
        </li>
      ))}
    </ul>
  );
  if (!folded)
    return (
      <section aria-label={checklistTitle(platform)}>
        <h3 className="text-[length:var(--text-sm)] font-medium text-[var(--color-ink)]">
          {checklistTitle(platform)}
        </h3>
        {list}
      </section>
    );
  return (
    <details className="rounded-[var(--radius-control)] border border-[var(--color-line)] p-3">
      <summary className="cursor-pointer text-[length:var(--text-sm)] font-medium text-[var(--color-ink)]">
        {checklistTitle(platform)}
      </summary>
      {list}
    </details>
  );
}

/**
 * Whether the person may change anything here. The `Allow` header of the platforms answer decides (`PUT` only with the right to
 * manage); where it is missing the controls show and a refusal of a write is told in words. Without the right the controls are
 * not drawn at all, and the page says that the person can only look.
 */
export const ManageContext = createContext(true);
export const useCanChange = (): boolean => useContext(ManageContext);

const BOX =
  'flex flex-col gap-2 rounded-[var(--radius-control)] border border-[var(--color-line)] bg-[color-mix(in_srgb,var(--color-warning)_6%,transparent)] p-3';

/** One warning in the style of the notes: an icon, a sentence, perhaps a link. It stops nothing. */
export function Warning({ id, children }: { id: string; children: ReactNode }) {
  return (
    <div data-warning={id} className={BOX}>
      <div className="flex items-start gap-2 text-[length:var(--text-sm)] text-[var(--color-ink)]">
        <Icon
          icon={CircleAlert}
          name="CircleAlert"
          className="mt-0.5 size-4 shrink-0 text-[var(--color-warning)]"
        />
        <div className="flex flex-col gap-1">
          <span className="sr-only">{t('ads.results.note', 'Note: ')}</span>
          {children}
        </div>
      </div>
    </div>
  );
}

/** This system cannot send to the platform yet: said as a warning, with what happens to waiting results. */
export function CannotSend({ platform }: { platform: PlatformKey }) {
  return (
    <Warning id="cannot-send">
      <p data-hint="cannot-send">{nothingSendsYet(platform)}</p>
    </Warning>
  );
}

/** The one line that tells a person without the right that the page is for looking. */
export function ViewOnlyNote() {
  return (
    <p className="text-[length:var(--text-sm)] text-[var(--color-muted)]" data-view-only>
      {viewOnly()}
    </p>
  );
}
