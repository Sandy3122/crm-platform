// Notices from the platform team (M17-22, PADR-102): planned work, a new feature. The server decides which notices this
// business gets (from the session's tenant, never from the browser) and leaves out the ones this person dismissed. Each
// person dismisses a notice for themselves; the dismissal is kept on the server (no browser storage, nothing in the
// address). The look is the shared Banner's `platform` tone, so it is never read as the business's own warning or as the
// operator-view bar.
// The area stays small, so the page under it stays usable on a phone: one notice shows its text cut to three lines with
// "Show more"; two or more fold into one row ("3 notices from the platform team") that opens a list capped at 40% of the
// screen height, scrollable by keyboard. A polite live region is mounted before any notice arrives and says how many came;
// a failed dismissal is an alert outside it. A list that cannot be read shows nothing: the banner is a courtesy.
// Title and text are plain text, drawn as text (never as markup).

import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { Info, X } from 'lucide-react';
import { useId, useLayoutEffect, useRef, useState } from 'react';
import { api, unwrap } from '@/api/client';
import type { components } from '@/api/schema.gen';
import { Banner } from '@/components/patterns/states';
import { Button } from '@/components/ui/button';
import { Icon } from '@/components/ui/icon';
import { formatDateTime } from '@/lib/format';
import { t } from '@/records/t';

type NoticeList = components['schemas']['PlatformNoticeList'];
type PlatformNotice = NoticeList['items'][number];

export const PLATFORM_NOTICES_KEY = ['platform-notices'] as const;

const viewerZone = (): string => new Intl.DateTimeFormat().resolvedOptions().timeZone;

const countWords = (count: number): string =>
  t('notices.count', '{count, plural, one {# notice} other {# notices}} from the platform team', { count });

/** The notice's text, cut to three lines with a "Show more" button when it is longer than that. */
function NoticeText({ text }: { text: string }) {
  const ref = useRef<HTMLParagraphElement>(null);
  const [open, setOpen] = useState(false);
  const [long, setLong] = useState(false);
  const id = useId();
  useLayoutEffect(() => {
    const el = ref.current;
    if (!el || open) return;
    const check = () => setLong(el.scrollHeight > el.clientHeight + 1);
    check();
    const watch = new ResizeObserver(check);
    watch.observe(el);
    return () => watch.disconnect();
  }, [open]);
  return (
    <>
      <p
        ref={ref}
        id={id}
        dir="auto"
        className={open ? 'whitespace-pre-line' : 'line-clamp-3 whitespace-pre-line'}
      >
        {text}
      </p>
      {long || open ? (
        <button
          type="button"
          aria-expanded={open}
          aria-controls={id}
          onClick={() => setOpen((o) => !o)}
          className="self-start text-xs font-medium text-[var(--color-accent)] underline-offset-2 hover:underline focus-visible:outline-2 focus-visible:outline-[var(--color-focus)]"
        >
          {open ? t('notices.showLess', 'Show less') : t('notices.showMore', 'Show more')}
        </button>
      ) : null}
    </>
  );
}

function NoticeRow({
  notice,
  busy,
  onDismiss,
}: {
  notice: PlatformNotice;
  busy: boolean;
  onDismiss: (id: string) => void;
}) {
  return (
    <Banner tone="platform" icon={Info} iconName="Info" state="platform-notice">
      <div data-notice={notice.id} className="flex items-start gap-3">
        <div className="flex min-w-0 flex-1 flex-col gap-0.5">
          <p className="font-medium">
            <span className="sr-only">{t('notices.from', 'From the platform team:')} </span>
            <bdi dir="auto">{notice.title}</bdi>
          </p>
          <NoticeText text={notice.text} />
          <p className="text-xs text-[var(--color-muted)]">
            {t('notices.untilLabel', 'Shown until')} <bdi>{formatDateTime(notice.ends_at, viewerZone())}</bdi>
          </p>
        </div>
        <Button
          variant="ghost"
          size="sm"
          data-dismiss={notice.id}
          aria-label={t('notices.dismissNamed', 'Dismiss notice: {title}', { title: notice.title })}
          aria-disabled={busy || undefined}
          onPress={() => {
            if (!busy) onDismiss(notice.id);
          }}
        >
          <Icon icon={X} name="X" className="size-4" />
          <span className="hidden sm:inline">{t('notices.dismiss', 'Dismiss')}</span>
        </Button>
      </div>
    </Banner>
  );
}

export function PlatformNotices() {
  const queryClient = useQueryClient();
  const query = useQuery({
    queryKey: PLATFORM_NOTICES_KEY,
    retry: false,
    staleTime: 5 * 60_000,
    queryFn: async () => unwrap(await api().GET('/v1/notices')),
  });
  const [failed, setFailed] = useState<string | null>(null);
  const [open, setOpen] = useState(false);
  const listId = useId();
  const items: PlatformNotice[] = query.data?.items ?? [];
  const dismiss = useMutation({
    mutationFn: async (id: string) =>
      unwrap(
        await api().POST('/v1/notices/{id}/dismiss', {
          params: { path: { id }, header: { 'Idempotency-Key': crypto.randomUUID() } },
        }),
      ),
    onMutate: () => setFailed(null),
    onSuccess: (_r, id) => {
      // the next notice's Dismiss takes focus; with none left, the page's main region (focus is never dropped)
      const at = items.findIndex((n) => n.id === id);
      const next = items[at + 1] ?? items[at - 1];
      queryClient.setQueryData<NoticeList>(PLATFORM_NOTICES_KEY, (list) =>
        list ? { items: list.items.filter((n) => n.id !== id) } : list,
      );
      requestAnimationFrame(() => {
        const target = next ? document.querySelector<HTMLElement>(`[data-dismiss="${next.id}"]`) : null;
        (target ?? document.getElementById('main'))?.focus();
      });
    },
    onError: (_e, id) => setFailed(id),
  });
  const failedNotice = failed ? items.find((n) => n.id === failed) : undefined;
  const row = (n: PlatformNotice) => (
    <NoticeRow
      key={n.id}
      notice={n}
      busy={dismiss.isPending && dismiss.variables === n.id}
      onDismiss={(id) => dismiss.mutate(id)}
    />
  );
  const first = items[0];

  return (
    <div data-platform-notices>
      <p className="sr-only" aria-live="polite">
        {items.length > 0 ? countWords(items.length) : ''}
      </p>
      {items.length === 1 && first ? row(first) : null}
      {items.length > 1 && first ? (
        <>
          <Banner tone="platform" icon={Info} iconName="Info" state="platform-notices">
            <div className="flex flex-wrap items-center gap-x-3 gap-y-1">
              <p className="min-w-0 flex-1">
                <span className="font-medium">{countWords(items.length)}</span>
                {open ? null : (
                  <span className="text-[var(--color-muted)]">
                    {' · '}
                    <bdi dir="auto">{first.title}</bdi>
                  </span>
                )}
              </p>
              <Button
                variant="ghost"
                size="sm"
                aria-expanded={open}
                aria-controls={listId}
                onPress={() => setOpen((o) => !o)}
              >
                {open ? t('notices.hideAll', 'Hide') : t('notices.showAll', 'Show all')}
              </Button>
            </div>
          </Banner>
          {open ? (
            <section
              id={listId}
              // biome-ignore lint/a11y/noNoninteractiveTabindex: a scrollable region must be reachable by keyboard
              tabIndex={0}
              aria-label={t('notices.region', 'Notices from the platform team')}
              className="max-h-[40dvh] overflow-y-auto focus-visible:outline-2 focus-visible:outline-[var(--color-focus)]"
            >
              {items.map(row)}
            </section>
          ) : null}
        </>
      ) : null}
      {failedNotice ? (
        <p
          role="alert"
          className="border-b border-[var(--color-line)] px-4 py-1.5 text-xs text-[var(--color-danger)]"
        >
          {t('notices.dismissFailedNamed', '"{title}" could not be dismissed. Try again.', {
            title: failedNotice.title,
          })}
        </p>
      ) : null}
    </div>
  );
}
