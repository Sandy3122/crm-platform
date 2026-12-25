// Small pieces the Webhooks screens share (M12-15): the state badge, a note that says what a state means, and the box
// that shows a value to copy. Nothing here fetches anything.
import { Ban, Check, CircleCheck, Copy, Info, PauseCircle, TriangleAlert, UserX } from 'lucide-react';
import { type ReactNode, useEffect, useRef, useState } from 'react';
import { Badge, type BadgeProps } from '@/components/ui/badge';
import { Button } from '@/components/ui/button';
import { Icon } from '@/components/ui/icon';
import { textLink } from '@/records/link-style';
import { t } from '@/records/t';
import type { Shown } from './webhooks-rules';
import { stateWord } from './webhooks-words';

export const QUIET = 'text-[length:var(--text-sm)] text-[var(--color-muted)]';

const BADGE: Record<
  Shown,
  { variant: NonNullable<BadgeProps['variant']>; icon: typeof Check; name: string }
> = {
  healthy: { variant: 'success', icon: CircleCheck, name: 'CircleCheck' },
  failing: { variant: 'danger', icon: TriangleAlert, name: 'TriangleAlert' },
  paused: { variant: 'warning', icon: PauseCircle, name: 'PauseCircle' },
  disabled: { variant: 'danger', icon: Ban, name: 'Ban' },
  client_disabled: { variant: 'secondary', icon: UserX, name: 'UserX' },
};

/** The state in words with an icon: colour is never the only signal. */
export function StateBadge({ shown }: { shown: Shown }) {
  const b = BADGE[shown];
  return (
    <Badge variant={b.variant} data-endpoint-state={shown} className="gap-1">
      <Icon icon={b.icon} name={b.name} className="size-3.5" />
      {stateWord(shown)}
    </Badge>
  );
}

type Tone = 'danger' | 'warning' | 'info';

const TONE: Record<Tone, string> = {
  danger:
    'border-[color-mix(in_srgb,var(--color-danger)_40%,transparent)] bg-[color-mix(in_srgb,var(--color-danger)_8%,transparent)]',
  warning:
    'border-[color-mix(in_srgb,var(--color-warning)_40%,transparent)] bg-[color-mix(in_srgb,var(--color-warning)_8%,transparent)]',
  info: 'border-[var(--color-line)] bg-[var(--color-surface)]',
};
const TONE_ICON: Record<Tone, string> = {
  danger: 'text-[var(--color-danger)]',
  warning: 'text-[var(--color-warning)]',
  info: 'text-[var(--color-muted)]',
};

/** A note that says what a state means and what happens next. `state` names it for tests and the reader. */
export function Note({
  tone,
  state,
  title,
  children,
  action,
  alert,
}: {
  tone: Tone;
  state: string;
  title?: string;
  children: ReactNode;
  action?: ReactNode;
  /** a note that appears because of what the person just did: read out at once (role="alert") instead of politely */
  alert?: boolean;
}) {
  const icon = tone === 'info' ? Info : TriangleAlert;
  return (
    <div
      role={alert ? 'alert' : 'status'}
      data-state={state}
      className={`flex items-start gap-3 rounded-[var(--radius-panel)] border p-4 ${TONE[tone]}`}
    >
      <Icon
        icon={icon}
        name={tone === 'info' ? 'Info' : 'TriangleAlert'}
        className={`mt-0.5 size-5 shrink-0 ${TONE_ICON[tone]}`}
      />
      <div className="flex min-w-0 flex-1 flex-col gap-1 text-[length:var(--text-sm)] text-[var(--color-ink)]">
        {title ? <p className="font-medium">{title}</p> : null}
        <div className="flex flex-col gap-1">{children}</div>
        {action ? <div className="mt-2 flex flex-wrap gap-2">{action}</div> : null}
      </div>
    </div>
  );
}

/**
 * A value to read and copy (an address, an endpoint id, a public key, a signing secret). The value is drawn left to
 * right whatever the page direction. The copy button keeps its focus and stays enabled, and the one live region next to
 * it says "Copied" or "Could not copy" for everyone. `label` names what is copied: several buttons that all say "Copy"
 * would be indistinguishable to a screen reader.
 */
export function CopyValue({
  value,
  label,
  multiline = false,
  autoFocus,
  onCopied,
}: {
  value: string;
  label: string;
  /** the value has several lines: they are kept as lines */
  multiline?: boolean;
  /** focus goes to the Copy button when this appears (a secret shown once) */
  autoFocus?: boolean;
  /** called after the text reached the clipboard */
  onCopied?: () => void;
}) {
  const [state, setState] = useState<'idle' | 'copied' | 'failed'>('idle');
  const timer = useRef<number | undefined>(undefined);
  useEffect(() => () => window.clearTimeout(timer.current), []);
  const copy = async () => {
    window.clearTimeout(timer.current);
    try {
      await navigator.clipboard.writeText(value);
      setState('copied');
      onCopied?.();
    } catch {
      setState('failed');
    }
    timer.current = window.setTimeout(() => setState('idle'), 2500);
  };
  return (
    <div className="flex flex-col gap-1.5">
      <div className="flex items-start gap-2">
        <code
          dir="ltr"
          className={`min-w-0 flex-1 select-all break-all ${multiline ? 'whitespace-pre-wrap' : ''} rounded-[var(--radius-control)] border border-[var(--color-line)] bg-[var(--color-canvas)] px-2.5 py-1.5 text-start text-[length:var(--text-sm)] text-[var(--color-ink)]`}
        >
          {value}
        </code>
        <Button
          variant="outline"
          size="sm"
          onPress={() => void copy()}
          {...(autoFocus ? { autoFocus: true } : {})}
          aria-label={t('settings.webhooks.copy.named', 'Copy {what}', { what: label })}
        >
          <Icon
            icon={state === 'copied' ? Check : Copy}
            name={state === 'copied' ? 'Check' : 'Copy'}
            className="size-4"
          />
          {state === 'copied' ? t('settings.webhooks.copied', 'Copied') : t('settings.webhooks.copy', 'Copy')}
        </Button>
      </div>
      <span role="status" className={QUIET}>
        {state === 'copied'
          ? t('settings.webhooks.copy.done', '{what} copied.', {
              what: label.charAt(0).toLocaleUpperCase() + label.slice(1),
            })
          : state === 'failed'
            ? t('settings.webhooks.copy.failed', 'Could not copy. Select the text and copy it yourself.')
            : ''}
      </span>
    </div>
  );
}

/** The way to verify a second factor: its page opens in a new tab, so what is on screen stays. */
export function SecondFactorLink() {
  return (
    <a href="/settings/account/second-factor" target="_blank" rel="noopener noreferrer" className={textLink}>
      {t('settings.webhooks.verify', 'Open the second factor page in a new tab')}
    </a>
  );
}

/** A term and its value, for the health and details lists. */
export function Fact({ term, children }: { term: string; children: ReactNode }) {
  return (
    <div className="min-w-0">
      <dt className={QUIET}>{term}</dt>
      <dd className="break-words font-medium text-[var(--color-ink)]">{children}</dd>
    </div>
  );
}
