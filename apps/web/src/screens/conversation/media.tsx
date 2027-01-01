// M15-S111: what a WhatsApp message that is not text shows in the thread. The kind in words ("Photo", "Voice note",
// "File: report.pdf"), then the saved file: a photo inline once its bubble is on screen, a voice note, audio or video after a
// click on its play button, any other file when its download button is clicked. Nothing is fetched before that, so a long
// thread does not pull every file and the read audit names only files a person asked for. The bytes come through the one API
// client with the session (same origin, no third-party request) and become a blob address that lives only while the bubble is
// on screen; the service worker never stores /v1 answers (vite.config.ts). The query key holds ids only and starts with
// `conversations`, so clearClientState() empties it with the rest; it is dropped from memory 30 s after the bubble goes.
// The file name is the customer's words: shown in the bubble and the download, never put in a key, a title or a log.
import { useQuery } from '@tanstack/react-query';
import { Download, Play } from 'lucide-react';
import { type RefObject, useEffect, useRef, useState } from 'react';
import { api } from '@/api/client';
import { ApiError, apiErrorFrom } from '@/api/errors';
import { Button } from '@/components/ui/button';
import { Icon } from '@/components/ui/icon';
import { Skeleton } from '@/components/ui/skeleton';
import { cn } from '@/lib/utils';
import { textLink } from '@/records/link-style';
import { t } from '@/records/t';
import type { Message } from './data';
import { patientWord } from './words';

type Kind = NonNullable<Message['content_kind']>;

/** The kind of a message in the reader's language; a file with its name when the customer's phone sent one. */
export function kindWords(kind: Kind, fileName: string | null | undefined): string {
  switch (kind) {
    case 'image':
      return t('inbox.media.image', 'Photo');
    case 'voice':
      return t('inbox.media.voice', 'Voice note');
    case 'audio':
      return t('inbox.media.audio', 'Audio');
    case 'video':
      return t('inbox.media.video', 'Video');
    case 'document':
      return fileName
        ? t('inbox.media.documentNamed', 'File: {name}', { name: fileName })
        : t('inbox.media.document', 'File');
    case 'sticker':
      return t('inbox.media.sticker', 'Sticker');
    case 'location':
      return t('inbox.media.location', 'Location');
    case 'contacts':
      return t('inbox.media.contacts', 'Shared phone book entry');
    case 'reply':
      return t('inbox.media.reply', 'Reply');
  }
}

const mediaKey = (messageId: string) => ['conversations', 'media', messageId] as const;

async function readFile(conversationId: string, messageId: string): Promise<Blob> {
  const r = await api().GET('/v1/conversations/{id}/messages/{messageId}/media', {
    params: { path: { id: conversationId, messageId } },
    parseAs: 'blob',
  });
  if (!r.response.ok || !(r.data instanceof Blob)) throw await apiErrorFrom(r.response, r.error);
  return r.data;
}

/** The stored file as a blob address once `enabled`, revoked when the bubble leaves the screen. */
function useMediaUrl(message: Message, enabled: boolean) {
  const read = useQuery<Blob>({
    queryKey: mediaKey(message.id),
    enabled,
    // a stored file never changes; keep it in memory only briefly once nothing shows it
    staleTime: Number.POSITIVE_INFINITY,
    gcTime: 30_000,
    retry: 1,
    queryFn: () => readFile(message.conversation_id, message.id),
  });
  const [url, setUrl] = useState<string | null>(null);
  useEffect(() => {
    if (!read.data) return;
    const made = URL.createObjectURL(read.data);
    setUrl(made);
    return () => {
      URL.revokeObjectURL(made);
      setUrl(null);
    };
  }, [read.data]);
  return { url, error: read.error, retry: () => void read.refetch() };
}

/** Why a file did not come, in words, with a way to try again when trying can help. */
function LoadFailed({ error, onRetry }: { error: unknown; onRetry?: () => void }) {
  const gone = error instanceof ApiError && error.status === 404;
  return (
    <div className="flex flex-wrap items-center gap-2">
      <p className="text-[length:var(--text-xs)] text-[color:var(--color-muted)]">
        {gone
          ? t('inbox.media.gone', 'This file is no longer available.')
          : t('inbox.media.failed', 'The file could not be loaded.')}
      </p>
      {!gone && onRetry ? (
        <Button variant="outline" size="sm" onPress={onRetry}>
          {t('inbox.media.retry', 'Try again')}
        </Button>
      ) : null}
    </div>
  );
}

/** Whether the element has come near the screen (once; it stays true). */
function useSeen<T extends Element>(): [RefObject<T | null>, boolean] {
  const ref = useRef<T>(null);
  const [seen, setSeen] = useState(false);
  useEffect(() => {
    const el = ref.current;
    if (!el || seen) return;
    const watch = new IntersectionObserver(
      (entries) => {
        if (entries.some((e) => e.isIntersecting)) {
          setSeen(true);
          watch.disconnect();
        }
      },
      { rootMargin: '200px' },
    );
    watch.observe(el);
    return () => watch.disconnect();
  }, [seen]);
  return [ref, seen];
}

function Photo({ message, sticker }: { message: Message; sticker: boolean }) {
  const [ref, seen] = useSeen<HTMLDivElement>();
  const { url, error, retry } = useMediaUrl(message, seen);
  // one height in every state, so the thread does not move when the photo arrives
  return (
    <div ref={ref} className="self-start">
      {error ? (
        <LoadFailed error={error} onRetry={retry} />
      ) : url === null ? (
        <Skeleton className={sticker ? 'size-32' : 'h-48 w-64 max-w-full'} />
      ) : (
        <img
          src={url}
          alt={
            message.direction === 'outbound'
              ? t('inbox.media.imageAltOut', 'Photo sent by us')
              : t('inbox.media.imageAlt', 'Photo sent by the {patient}', { patient: patientWord() })
          }
          decoding="async"
          className={cn(
            'rounded-[var(--radius-control)] object-contain',
            sticker ? 'size-32' : 'h-48 w-auto max-w-full',
          )}
        />
      )}
    </div>
  );
}

function Player({ message, video, label }: { message: Message; video: boolean; label: string }) {
  const [asked, setAsked] = useState(false);
  const [unplayable, setUnplayable] = useState(false);
  const { url, error, retry } = useMediaUrl(message, asked);
  if (!asked)
    return (
      <Button variant="outline" size="sm" className="self-start" onPress={() => setAsked(true)}>
        <Icon icon={Play} name="Play" className="size-4" />
        {video ? t('inbox.media.playVideo', 'Play video') : t('inbox.media.playAudio', 'Play')}
      </Button>
    );
  if (error) return <LoadFailed error={error} onRetry={retry} />;
  if (url === null)
    return <Skeleton className={video ? 'h-[180px] w-80 max-w-full' : 'h-10 w-64 max-w-full'} />;
  // a type this browser cannot play: the file can still be saved
  if (unplayable) return <FileDownload message={message} />;
  return video ? (
    // biome-ignore lint/a11y/useMediaCaption: a customer's video has no caption track to give
    <video
      controls
      preload="metadata"
      src={url}
      width={320}
      height={180}
      aria-label={label}
      onError={() => setUnplayable(true)}
      className="h-[180px] w-80 max-w-full self-start rounded-[var(--radius-control)] bg-[var(--color-canvas)]"
    />
  ) : (
    // biome-ignore lint/a11y/useMediaCaption: a customer's voice note has no caption track to give
    <audio
      controls
      preload="metadata"
      src={url}
      aria-label={label}
      onError={() => setUnplayable(true)}
      className="w-64 max-w-full self-start"
    />
  );
}

/** A file is fetched only when its download is asked for, then handed to the browser's own download. */
function FileDownload({ message }: { message: Message }) {
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<unknown>(null);
  const name = message.attachment_name ?? '';
  const save = async () => {
    setBusy(true);
    setError(null);
    try {
      const blob = await readFile(message.conversation_id, message.id);
      const url = URL.createObjectURL(blob);
      const a = document.createElement('a');
      a.href = url;
      a.download = name;
      a.click();
      // the browser has taken the file: the address is not needed any more
      setTimeout(() => URL.revokeObjectURL(url), 10_000);
    } catch (e) {
      setError(e);
    } finally {
      setBusy(false);
    }
  };
  if (error) return <LoadFailed error={error} onRetry={() => void save()} />;
  return (
    <button
      type="button"
      disabled={busy}
      onClick={() => void save()}
      className={cn(
        textLink,
        'inline-flex min-h-6 items-center gap-1 self-start text-[length:var(--text-sm)] disabled:opacity-50',
      )}
    >
      <Icon icon={Download} name="Download" className="size-4" />
      {name
        ? t('inbox.media.downloadNamed', 'Download {name}', { name })
        : t('inbox.media.downloadFile', 'Download the file')}
    </button>
  );
}

function StoredMedia({ message, kind, label }: { message: Message; kind: Kind; label: string }) {
  const type = message.media_mime ?? '';
  if (type.startsWith('image/')) return <Photo message={message} sticker={kind === 'sticker'} />;
  if (type.startsWith('audio/')) return <Player message={message} video={false} label={label} />;
  if (type.startsWith('video/')) return <Player message={message} video label={label} />;
  return <FileDownload message={message} />;
}

const note = 'text-[length:var(--text-xs)] text-[color:var(--color-muted)]';

/** The kind line and, once saved, the file. Nothing for a text message. */
export function MessageMedia({ message }: { message: Message }) {
  const kind = message.content_kind;
  if (!kind) return null;
  const label = kindWords(kind, message.attachment_name);
  return (
    <div className="flex flex-col gap-1">
      <p className="text-[length:var(--text-sm)] font-medium text-[color:var(--color-ink)]">{label}</p>
      {message.media_status === 'stored' ? <StoredMedia message={message} kind={kind} label={label} /> : null}
      {message.media_status === 'pending' ? (
        <p className={note}>{t('inbox.media.pending', 'Saving the file…')}</p>
      ) : null}
      {message.media_status === 'failed' ? (
        <p className={note}>{t('inbox.media.notSaved', 'The file could not be saved.')}</p>
      ) : null}
      {message.media_status === 'too_big' ? (
        <p className={note}>
          {t(
            'inbox.media.tooBig',
            'This file is over 16 MB, so it was not saved. Ask the {patient} to send it another way.',
            { patient: patientWord() },
          )}
        </p>
      ) : null}
    </div>
  );
}
