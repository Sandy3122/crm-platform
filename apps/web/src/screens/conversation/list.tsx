// The list pane of the inbox (M4-09): one button per conversation, for the folder the screen chose (M15-IX: the folder column
// is the one set of filters; the old filter tabs are gone). A row shows the initials, who,
// when, the channel, the last message's preview, a pin and the badges. M15-IX (PADR-109, owner 2027-01-01) reverses the rule
// that a row never shows message text: the preview comes with the list (the list still never reads messages), only when the
// business left it on, and its text for everyone who sees the chat in the list (owner, 2027-01-01); a photo or a file says
// its kind. The text is drawn in the row only: never in a URL, a page title, a query key or browser storage.
// States: loading (skeleton), empty (says what is empty in the folder), error (retry), not permitted (drawn by the screen).
import type { LucideIcon } from 'lucide-react';
import {
  Globe,
  Inbox,
  Mail,
  MessageCircle,
  MessageSquare,
  MessageSquareMore,
  Phone,
  Pin,
} from 'lucide-react';
import { ApiError, problemMessage } from '@/api/errors';
import { ErrorState, LoadingState } from '@/components/patterns/states';
import { Badge } from '@/components/ui/badge';
import { Button } from '@/components/ui/button';
import {
  EmptyState,
  EmptyStateDescription,
  EmptyStateIcon,
  EmptyStateTitle,
} from '@/components/ui/empty-state';
import { Icon } from '@/components/ui/icon';
import { formatDateTime } from '@/lib/format';
import { cn } from '@/lib/utils';
import { useLocations } from '@/records/lookups';
import { t } from '@/records/t';
import type { Conversation, useConversations } from './data';

/** The channel of a row: its icon and its word (read by a screen reader, shown when there is no preview). */
const CHANNELS: Record<Conversation['channel'], [LucideIcon, string, () => string]> = {
  whatsapp: [MessageCircle, 'MessageCircle', () => t('inbox.channel.whatsapp', 'WhatsApp')],
  sms: [MessageSquare, 'MessageSquare', () => t('inbox.channel.sms', 'SMS')],
  email: [Mail, 'Mail', () => t('inbox.channel.email', 'E-mail')],
  voice: [Phone, 'Phone', () => t('inbox.channel.voice', 'Phone call')],
  webchat: [Globe, 'Globe', () => t('inbox.channel.webchat', 'Website chat')],
  other: [MessageSquareMore, 'MessageSquareMore', () => t('inbox.channel.other', 'Other channel')],
};

/** The name a row goes by. The API omits it for a thread nobody is known for, and without `contacts.view`. */
export const unknownSender = (): string => t('inbox.unknownSender', 'Unknown sender');

export const nameOfRow = (c: Pick<Conversation, 'contact_display_name'>): string =>
  c.contact_display_name || unknownSender();

type Preview = NonNullable<Conversation['last_message_preview']>;
const KIND_WORDS: Record<Preview['kind'], () => string> = {
  text: () => t('inbox.preview.text', 'Message'),
  photo: () => t('inbox.preview.photo', 'Photo'),
  voice: () => t('inbox.preview.voice', 'Voice note'),
  audio: () => t('inbox.preview.audio', 'Audio'),
  video: () => t('inbox.preview.video', 'Video'),
  file: () => t('inbox.preview.file', 'File'),
  sticker: () => t('inbox.preview.sticker', 'Sticker'),
  location: () => t('inbox.preview.location', 'Location'),
  contact: () => t('inbox.preview.contact', 'Shared phone book entry'),
  other: () => t('inbox.preview.other', 'Message'),
};

/** The preview line: the text when it came, else the kind of the message ("Photo"); nothing when there is none. */
export const previewOf = (p: Conversation['last_message_preview']): string | null =>
  p ? (p.text ?? KIND_WORDS[p.kind]()) : null;

/** Up to two letters of the name, for the round mark; "?" for a sender nobody knows. */
export const initialsOf = (name: string | undefined | null): string => {
  const words = (name ?? '').trim().split(/\s+/u).filter(Boolean);
  if (words.length === 0) return '?';
  const first = [...(words[0] ?? '')][0] ?? '';
  const last = words.length > 1 ? ([...(words[words.length - 1] ?? '')][0] ?? '') : '';
  return (first + last).toLocaleUpperCase();
};

const ROW_FOCUS =
  'outline-none focus-visible:outline-2 focus-visible:outline-offset-[-2px] focus-visible:outline-[color:var(--color-focus)]';

function Row({
  row,
  selected,
  onChoose,
}: {
  row: Conversation;
  selected: boolean;
  onChoose: (row: Conversation) => void;
}) {
  const locations = useLocations();
  const place = locations.placeFor(row.location_id);
  const held = row.identity_state === 'held_for_staff';
  const preview = previewOf(row.last_message_preview);
  const [channelIcon, channelIconName, channelWord] = CHANNELS[row.channel] ?? CHANNELS.other;
  return (
    <li className="border-b border-[var(--color-line)] last:border-b-0">
      <button
        type="button"
        data-row-id={row.id}
        aria-current={selected ? 'true' : undefined}
        onClick={() => onChoose(row)}
        className={cn(
          'flex w-full flex-col gap-1.5 px-3 py-2.5 text-start transition-colors duration-[var(--duration-fast)] border-s-[3px] border-s-transparent hover:border-s-[var(--color-line)]',
          // a bar at the inline-start edge marks the open one (not a tint: badges keep their contrast on the plain surface)
          selected && 'border-s-[var(--color-accent)] hover:border-s-[var(--color-accent)]',
          ROW_FOCUS,
        )}
      >
        <span className="flex items-start gap-2.5">
          <span
            aria-hidden="true"
            className="mt-0.5 inline-flex size-8 shrink-0 items-center justify-center rounded-[var(--radius-full)] bg-[var(--color-canvas)] text-[length:var(--text-xs)] font-semibold text-[color:var(--color-muted)]"
          >
            {initialsOf(row.contact_display_name)}
          </span>
          <span className="flex min-w-0 flex-1 flex-col gap-0.5">
            <span className="flex items-baseline justify-between gap-3">
              <span
                dir="auto"
                className="min-w-0 truncate text-[length:var(--text-base)] font-medium text-[color:var(--color-ink)]"
              >
                {nameOfRow(row)}
              </span>
              {row.last_message_at ? (
                <time
                  dateTime={row.last_message_at}
                  className="shrink-0 text-[length:var(--text-xs)] text-[color:var(--color-muted)]"
                >
                  {formatDateTime(row.last_message_at, place)}
                </time>
              ) : null}
            </span>
            <span className="flex items-center gap-1.5 text-[length:var(--text-sm)] text-[color:var(--color-muted)]">
              <Icon icon={channelIcon} name={channelIconName} className="size-3.5 shrink-0" />
              {preview ? (
                <>
                  <span className="sr-only">{channelWord()}</span>
                  <span dir="auto" className="min-w-0 flex-1 truncate" data-part="preview">
                    {preview}
                  </span>
                </>
              ) : (
                // no preview (switched off, or no message yet): the channel's word in its place
                <span className="min-w-0 flex-1 truncate">{channelWord()}</span>
              )}
              {row.pinned ? (
                <>
                  <Icon icon={Pin} name="Pin" className="size-3.5 shrink-0" />
                  <span className="sr-only">{t('inbox.pinned', 'Pinned')}</span>
                </>
              ) : null}
            </span>
          </span>
        </span>
        <span className="flex flex-wrap gap-1">
          {row.window_open === undefined ? null : (
            <Badge variant={row.window_open ? 'success' : 'secondary'}>
              {row.window_open
                ? t('inbox.badge.windowOpen', 'Window open')
                : t('inbox.badge.windowClosed', 'Window closed')}
            </Badge>
          )}
          {row.needs_reply ? <Badge>{t('inbox.badge.needsReply', 'Needs reply')}</Badge> : null}
          {row.opted_out ? (
            <Badge variant="warning">{t('inbox.badge.optedOut', 'Opted out of marketing')}</Badge>
          ) : null}
          {held ? <Badge variant="warning">{t('inbox.badge.held', 'Held')}</Badge> : null}
        </span>
      </button>
    </li>
  );
}

export function ConversationList({
  list,
  empty,
  selectedId,
  onChoose,
}: {
  /** the read of the chosen folder (the screen holds it, because a refusal replaces the whole inbox) */
  list: ReturnType<typeof useConversations>;
  /** what an empty list says: it names the folder or chat tag that is open */
  empty: { title: string; hint: string | null };
  selectedId: string | null;
  onChoose: (row: Conversation) => void;
}) {
  if (list.isPending) return <LoadingState variant="list" rows={6} className="p-3" />;
  if (list.isError) {
    return (
      <ErrorState
        title={t('inbox.error', 'Conversations could not be loaded.')}
        description={list.error instanceof ApiError ? problemMessage(list.error) : undefined}
        onRetry={() => void list.refetch()}
        className="m-3"
      />
    );
  }
  if (list.rows.length === 0) {
    return (
      <EmptyState data-state="empty">
        <EmptyStateIcon>
          <Icon icon={Inbox} name="Inbox" />
        </EmptyStateIcon>
        <EmptyStateTitle>{empty.title}</EmptyStateTitle>
        {empty.hint ? <EmptyStateDescription>{empty.hint}</EmptyStateDescription> : null}
      </EmptyState>
    );
  }
  return (
    <>
      <ul aria-label={t('inbox.list', 'Conversations')} className="min-h-0 flex-1 overflow-y-auto">
        {list.rows.map((row) => (
          <Row key={row.id} row={row} selected={row.id === selectedId} onChoose={onChoose} />
        ))}
      </ul>
      {list.hasNextPage ? (
        <div className="border-t border-[var(--color-line)] p-2">
          <Button
            variant="outline"
            size="sm"
            className="w-full"
            isDisabled={list.isFetchingNextPage}
            onPress={() => void list.fetchNextPage()}
          >
            {t('inbox.loadMore', 'Load more')}
          </Button>
        </div>
      ) : null}
    </>
  );
}
