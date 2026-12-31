// Small pieces of the Incoming webhooks page (M16-07, A4): the state badge, the answer to a read that is refused, a
// scrolling table region and the dialog that shows a secret once. Nothing here fetches anything.
import { CircleCheck, Clock, PauseCircle, Waypoints } from 'lucide-react';
import { type ReactNode, useEffect, useState } from 'react';
import { ApiError, isForbidden } from '@/api/errors';
import { ErrorState, LoadingState, NotPermittedState } from '@/components/patterns/states';
import { Badge, type BadgeProps } from '@/components/ui/badge';
import { Button } from '@/components/ui/button';
import {
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from '@/components/ui/dialog';
import { Icon } from '@/components/ui/icon';
import { RecordProblem } from '@/records/record-states';
import { t } from '@/records/t';
import { CopyValue, Note } from '../settings/webhooks-parts';
import type { SourceState } from './incoming-rules';
import { leadsWord, stateName } from './incoming-words';

export const QUIET = 'text-[length:var(--text-sm)] text-[var(--color-muted)]';
export const PANEL =
  'rounded-[var(--radius-panel)] border border-[var(--color-line)] bg-[var(--color-surface)] p-4';
export const H2 = 'text-[length:var(--text-base)] font-semibold text-[var(--color-ink)]';

const BADGE: Record<
  SourceState,
  { variant: NonNullable<BadgeProps['variant']>; icon: typeof Clock; name: string }
> = {
  waiting_for_test: { variant: 'secondary', icon: Clock, name: 'Clock' },
  needs_mapping: { variant: 'warning', icon: Waypoints, name: 'Waypoints' },
  ready: { variant: 'outline', icon: CircleCheck, name: 'CircleCheck' },
  active: { variant: 'success', icon: CircleCheck, name: 'CircleCheck' },
  paused: { variant: 'warning', icon: PauseCircle, name: 'PauseCircle' },
  paused_no_secret: { variant: 'warning', icon: PauseCircle, name: 'PauseCircle' },
};

/** The state in words with an icon: colour is never the only signal. */
export function StateBadge({ state }: { state: SourceState }) {
  const b = BADGE[state];
  return (
    <Badge variant={b.variant} data-source-state={state} className="gap-1 whitespace-nowrap">
      <Icon icon={b.icon} name={b.name} className="size-3.5" />
      {stateName(state)}
    </Badge>
  );
}

/** A read that was refused or failed: a 403 says so in words, anything else is the shared error with a retry. */
export function IncomingProblem({ error, onRetry }: { error: unknown; onRetry: () => void }) {
  if (error instanceof ApiError && isForbidden(error)) {
    return <NotPermittedState resource={t('incoming.thisPage', 'incoming webhooks')} />;
  }
  return <RecordProblem error={error} onRetry={onRetry} />;
}

interface QueryLike {
  status: 'pending' | 'error' | 'success';
  error: unknown;
  refetch: () => unknown;
}

/** The designed states of one read: loading, refused or failed, empty, and the content. */
export function QueryBody({
  query,
  isEmpty,
  empty,
  loading = 'card',
  rows = 3,
  children,
}: {
  query: QueryLike;
  isEmpty: boolean;
  empty: ReactNode;
  loading?: 'card' | 'table';
  rows?: number;
  children: ReactNode;
}) {
  if (query.status === 'pending') return <LoadingState variant={loading} rows={rows} />;
  if (query.status === 'error')
    return <IncomingProblem error={query.error} onRetry={() => void query.refetch()} />;
  return isEmpty ? empty : children;
}

/** One part of the page whose read failed while the rest is fine. */
export function SectionProblem({ error, onRetry }: { error: unknown; onRetry: () => void }) {
  if (error instanceof ApiError && isForbidden(error))
    return <IncomingProblem error={error} onRetry={onRetry} />;
  return (
    <ErrorState
      title={t('incoming.section.error', 'We could not load this part')}
      description={t('incoming.section.error.help', 'The rest of the page is fine. Try again in a moment.')}
      onRetry={onRetry}
    />
  );
}

/**
 * A table that can scroll sideways on a narrow screen: a named region that takes keyboard focus, so a keyboard user can
 * scroll it (WCAG 2.1.1).
 */
export function Region({ label, children }: { label: string; children: ReactNode }) {
  return (
    <section
      // biome-ignore lint/a11y/noNoninteractiveTabindex: a scrollable region must be keyboard-focusable (WCAG 2.1.1)
      tabIndex={0}
      aria-label={label}
      className="relative overflow-x-auto rounded-[var(--radius-control)] outline-none focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-[color:var(--color-focus)]"
    >
      {children}
    </section>
  );
}

/** The header a tool puts the secret in, with the one other way and the one thing never to do. */
export const SECRET_HEADER = 'X-Webhook-Secret';

export function HowToSend() {
  return (
    <div className="flex flex-col gap-2" data-how-to-send>
      <p className={QUIET}>
        {t(
          'incoming.send.how',
          'Your tool sends a POST request to this address with this header. The secret is its value.',
        )}
      </p>
      <CopyValue value={SECRET_HEADER} label={t('incoming.send.header', 'the header name')} />
      <p className={QUIET}>
        {t(
          'incoming.send.other',
          'Or send the header Authorization with Bearer and the secret. Never put the secret in a page of a website: anyone can read it there.',
        )}
      </p>
    </div>
  );
}

/**
 * The dialog that shows a secret once. The secret is in this component's props and nowhere else: not in the query cache,
 * the address, the title or browser storage. It cannot be dismissed by a click outside or Escape; the one button says the
 * person has copied it. `secret` null means the answer was a repeat of a request already answered, which never shows it.
 */
export function SecretDialog({
  open,
  secret,
  address,
  replaced,
  onDone,
}: {
  open: boolean;
  secret: string | null;
  address: string;
  /** set after "New secret": the old one still works until then */
  replaced: boolean;
  onDone: () => void;
}) {
  const [copied, setCopied] = useState(false);
  const [asked, setAsked] = useState(false);
  useEffect(() => {
    if (!open) {
      setCopied(false);
      setAsked(false);
    }
  }, [open]);
  // closing without a copy asks once: the secret is gone after this
  const done = () => {
    if (secret && !copied && !asked) {
      setAsked(true);
      return;
    }
    onDone();
  };
  return (
    <DialogContent
      isOpen={open}
      onOpenChange={() => {}}
      isDismissable={false}
      isKeyboardDismissDisabled
      className="max-w-xl"
    >
      <DialogHeader>
        <DialogTitle>
          {replaced
            ? t('incoming.secret.title.new', 'Your new secret')
            : t('incoming.secret.title', 'Your secret')}
        </DialogTitle>
        <DialogDescription>
          {t(
            'incoming.secret.description',
            'Give the address and the secret to the tool that sends the {leads}.',
            { leads: leadsWord() },
          )}
        </DialogDescription>
      </DialogHeader>
      <div className="flex flex-col gap-4 px-6 pt-4" data-secret-dialog>
        {secret ? (
          <>
            <Note
              tone="warning"
              state="secret-once"
              title={t('incoming.secret.once', 'Copy this secret now')}
            >
              <p>{t('incoming.secret.onceBody', 'It is not shown again. Nobody can read it later.')}</p>
              <p>
                {replaced
                  ? t(
                      'incoming.secret.replaced',
                      'The old secret works for 24 more hours, so you have time to change your tool.',
                    )
                  : t(
                      'incoming.secret.lost',
                      'If you lose it, make a new secret on the page of this incoming webhook.',
                    )}
              </p>
            </Note>
            <div className="flex flex-col gap-1">
              <span className="text-[length:var(--text-sm)] font-medium text-[var(--color-ink)]">
                {t('incoming.secret.label.title', 'Secret')}
              </span>
              <CopyValue
                value={secret}
                label={t('incoming.secret.label', 'the secret')}
                autoFocus
                onCopied={() => setCopied(true)}
              />
            </div>
          </>
        ) : (
          <Note
            tone="warning"
            state="secret-gone"
            title={t('incoming.secret.gone', 'The secret is not shown again')}
          >
            <p>
              {t(
                'incoming.secret.goneBody',
                'This request was already answered once, and the secret is shown only in that first answer. Make a new secret to get one.',
              )}
            </p>
          </Note>
        )}
        {address === '' ? null : (
          <div className="flex flex-col gap-1">
            <span className="text-[length:var(--text-sm)] font-medium text-[var(--color-ink)]">
              {t('incoming.address.title', 'Address')}
            </span>
            <CopyValue value={address} label={t('incoming.address.label', 'the address')} />
          </div>
        )}
        {secret ? <HowToSend /> : null}
        {asked && !copied ? (
          <p
            role="alert"
            data-state="not-copied"
            className="text-[length:var(--text-sm)] text-[var(--color-danger)]"
          >
            {t(
              'incoming.secret.notCopied',
              'You have not copied the secret, and it is not shown again. Copy it now, or press Done again to close without it.',
            )}
          </p>
        ) : null}
      </div>
      <DialogFooter>
        <Button {...(secret ? {} : { autoFocus: true })} onPress={done}>
          {secret
            ? t('incoming.secret.done', 'Done, I have copied it')
            : t('incoming.secret.doneNone', 'Done')}
        </Button>
      </DialogFooter>
    </DialogContent>
  );
}
