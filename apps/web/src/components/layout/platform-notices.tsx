// Notices from the platform team (M17-22, PADR-102): planned work, a new feature. The server decides which notices this
// business gets (from the session's tenant, never from the browser) and leaves out the ones this person dismissed. Each
// person dismisses a notice for themselves; the dismissal is kept on the server (no browser storage, nothing in the
// address). The look is the platform's own (a neutral bar with the accent edge and a megaphone), so it is never read as the
// business's own warning or as the operator-view bar. The live region is mounted before any notice arrives, so a notice
// that appears is announced. A notice list that cannot be read shows nothing: the banner is a courtesy, never a blocker.
// Title and text are plain text, drawn as text (never as markup).

import { i18n } from '@lingui/core';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { Megaphone, X } from 'lucide-react';
import { useRef, useState } from 'react';
import { api, unwrap } from '@/api/client';
import type { components } from '@/api/schema.gen';
import { Button } from '@/components/ui/button';
import { Icon } from '@/components/ui/icon';
import { t } from '@/records/t';

type NoticeList = components['schemas']['PlatformNoticeList'];
type PlatformNotice = NoticeList['items'][number];

export const PLATFORM_NOTICES_KEY = ['platform-notices'] as const;

/** A moment in the viewer's own zone, with the zone's short name (never read as another place's time). */
const until = (iso: string): string =>
  new Intl.DateTimeFormat(i18n.locale || undefined, {
    day: 'numeric',
    month: 'short',
    hour: 'numeric',
    minute: '2-digit',
    timeZoneName: 'short',
  }).format(new Date(iso));

export function PlatformNotices() {
  const queryClient = useQueryClient();
  const query = useQuery({
    queryKey: PLATFORM_NOTICES_KEY,
    retry: false,
    staleTime: 5 * 60_000,
    queryFn: async () => unwrap(await api().GET('/v1/notices')),
  });
  const [failed, setFailed] = useState<string | null>(null);
  const region = useRef<HTMLDivElement>(null);
  const dismiss = useMutation({
    mutationFn: async (id: string) =>
      unwrap(
        await api().POST('/v1/notices/{id}/dismiss', {
          params: { path: { id }, header: { 'Idempotency-Key': crypto.randomUUID() } },
        }),
      ),
    onMutate: () => setFailed(null),
    onSuccess: (_r, id) => {
      // the next notice's button takes focus; with none left, the page's main region (focus is never dropped)
      const buttons = [...(region.current?.querySelectorAll<HTMLElement>('[data-dismiss]') ?? [])];
      const at = buttons.findIndex((b) => b.dataset.dismiss === id);
      const next = buttons[at + 1] ?? buttons[at - 1];
      queryClient.setQueryData<NoticeList>(PLATFORM_NOTICES_KEY, (list) =>
        list ? { items: list.items.filter((n) => n.id !== id) } : list,
      );
      requestAnimationFrame(() => (next ?? document.getElementById('main'))?.focus());
    },
    onError: (_e, id) => setFailed(id),
  });
  const items: PlatformNotice[] = query.data?.items ?? [];

  return (
    <div ref={region} aria-live="polite" aria-relevant="additions" data-platform-notices>
      {items.map((n) => (
        <div
          key={n.id}
          data-notice={n.id}
          className="flex items-start gap-3 border-b border-s-4 border-[var(--color-line)] border-s-[var(--color-accent)] bg-[var(--color-surface)] px-4 py-2.5 text-sm text-[var(--color-ink)]"
        >
          <Icon
            icon={Megaphone}
            name="Megaphone"
            className="mt-0.5 size-4 shrink-0 text-[var(--color-accent)]"
          />
          <div className="flex min-w-0 flex-1 flex-col gap-0.5">
            <p className="font-medium" dir="auto">
              <span className="sr-only">{t('notices.from', 'From the platform team:')} </span>
              {n.title}
            </p>
            <p className="whitespace-pre-line text-[var(--color-ink)]" dir="auto">
              {n.text}
            </p>
            <p className="text-xs text-[var(--color-muted)]">
              {t('notices.untilLabel', 'Shown until')} <bdi>{until(n.ends_at)}</bdi>
            </p>
            {failed === n.id ? (
              <p role="alert" className="text-xs text-[var(--color-danger)]">
                {t('notices.dismissFailed', 'This notice could not be dismissed. Try again.')}
              </p>
            ) : null}
          </div>
          <Button
            variant="ghost"
            size="sm"
            data-dismiss={n.id}
            aria-label={t('notices.dismissNamed', 'Dismiss notice: {title}', { title: n.title })}
            aria-disabled={(dismiss.isPending && dismiss.variables === n.id) || undefined}
            onPress={() => {
              if (!dismiss.isPending) dismiss.mutate(n.id);
            }}
          >
            <Icon icon={X} name="X" className="size-4" />
            <span className="hidden sm:inline">{t('notices.dismiss', 'Dismiss')}</span>
          </Button>
        </div>
      ))}
    </div>
  );
}
