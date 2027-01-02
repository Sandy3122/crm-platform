// The "Media" tab of the template dialog (M15-TPL-SEND follow-up, 2027-01-02): a template whose header is a photo, a video or a
// document takes one file with every send. The file is chosen here, checked at once for type and size (the inbox's own limits),
// and uploaded through the inbox's attachment route only when Send is pressed, so nothing is stored for a send that never
// happens. The preview shows the file at the top of the message as it will look.
import { FileText, X } from 'lucide-react';
import { type Ref, useEffect, useId, useRef, useState } from 'react';
import { Button } from '@/components/ui/button';
import { Icon } from '@/components/ui/icon';
import { NAME_ONLY } from '@/components/ui/tooltip';
import { t } from '@/records/t';
import { formatBytes } from './notes-rules';
import { HEADER_TYPES, type HeaderKind } from './template-fill';

const muted = 'text-[length:var(--text-sm)] text-[color:var(--color-muted)]';
/** the message bubble's own tint, so the empty header reads as part of the message and not as a control */
const TINT = 'bg-[color-mix(in_srgb,var(--color-success)_10%,var(--color-surface))]';

/** What the tab says about the kind of header, in words: one sentence for all kinds, with the kind's own noun. */
function kindWords(kind: HeaderKind): { what: string; allowed: string } {
  if (kind === 'image')
    return {
      what: t('inbox.template.media.whatImage', 'photo'),
      allowed: t('inbox.template.media.allowedImage', 'JPEG or PNG, up to 5 MB.'),
    };
  if (kind === 'video')
    return {
      what: t('inbox.template.media.whatVideo', 'video'),
      allowed: t('inbox.template.media.allowedVideo', 'MP4 or 3GPP, up to 16 MB.'),
    };
  return {
    what: t('inbox.template.media.whatDocument', 'document'),
    allowed: t('inbox.template.media.allowedDocument', 'PDF preferred, up to 16 MB.'),
  };
}

/** Why a file of the wrong type is refused, in the words of the header's kind. */
export function wrongTypeWords(kind: HeaderKind): string {
  return t('inbox.template.media.wrongType', 'This template needs a {what}. Choose a {what}.', {
    what: kindWords(kind).what,
  });
}

/**
 * The top of the message bubble: the photo itself, or what the file is. With no file yet it is a placeholder, not a control:
 * the bubble's tint with a dashed line. It sits inside the bubble, whose rounded corners clip it.
 */
export function HeaderPreview({ kind, file }: { kind: HeaderKind; file: File | null }) {
  const words = kindWords(kind);
  const [url, setUrl] = useState<string | null>(null);
  useEffect(() => {
    if (!file || kind !== 'image') {
      setUrl(null);
      return;
    }
    // a link to the file in this browser only: it names nothing and is released when the photo changes or the dialog closes
    const made = URL.createObjectURL(file);
    setUrl(made);
    return () => URL.revokeObjectURL(made);
  }, [file, kind]);
  if (url)
    return <img src={url} alt="" className="max-h-48 w-full bg-[var(--color-canvas)] object-contain" />;
  return (
    <div
      className={`m-2 flex items-center gap-2 rounded-[var(--radius-control)] border border-dashed border-[color:var(--color-line)] px-3 py-5 text-[length:var(--text-sm)] text-[color:var(--color-muted)] ${TINT}`}
    >
      <Icon icon={FileText} name="FileText" className="size-4 shrink-0" />
      <span dir="auto" className={file ? 'min-w-0 truncate' : 'min-w-0 truncate capitalize'}>
        {file ? file.name : words.what}
      </span>
    </div>
  );
}

export default function MediaTab({
  kind,
  file,
  problem,
  warning,
  status,
  disabled,
  locale,
  onFile,
  chooseRef,
}: {
  kind: HeaderKind;
  file: File | null;
  /** why the last file was refused, or that none is chosen yet after Send was pressed. `live`: a refusal made while this tab is open (said aloud at once) */
  problem: { text: string; live: boolean } | null;
  /** a file that is allowed but may be refused later (a document that is not a PDF) */
  warning: string | null;
  /** what is happening to the file while Send runs ("Uploading …", "Sending…"), said politely */
  status: string | null;
  disabled: boolean;
  locale: string | undefined;
  onFile: (file: File | null) => void;
  chooseRef: Ref<HTMLButtonElement>;
}) {
  const picker = useRef<HTMLInputElement>(null);
  const words = kindWords(kind);
  const allowedId = useId();
  const problemId = useId();
  const warnId = useId();
  const describedBy = [problem ? problemId : null, warning ? warnId : null, allowedId]
    .filter(Boolean)
    .join(' ');
  return (
    <div className="flex flex-col gap-3">
      <p className={muted}>
        {t(
          'inbox.template.media.intro',
          'This template has a {what} in its header. Choose the one that goes with it.',
          {
            what: words.what,
          },
        )}
      </p>
      <input
        ref={picker}
        type="file"
        accept={HEADER_TYPES[kind].join(',')}
        tabIndex={-1}
        aria-hidden="true"
        className="hidden"
        onChange={(e) => {
          const chosen = e.target.files?.[0];
          // the same file can be chosen again after it was removed
          e.target.value = '';
          if (chosen) onFile(chosen);
        }}
      />
      {file ? (
        <div className="flex items-center gap-2 rounded-[var(--radius-control)] border border-[var(--color-line)] px-3 py-2">
          <Icon icon={FileText} name="FileText" className="size-4 shrink-0 text-[color:var(--color-muted)]" />
          <span dir="auto" className="min-w-0 truncate text-[length:var(--text-sm)]">
            {file.name}
          </span>
          <span className="shrink-0 text-[length:var(--text-xs)] text-[color:var(--color-muted)]">
            {formatBytes(file.size, locale)}
          </span>
          <Button
            size="icon"
            variant="ghost"
            className="ms-auto size-7 min-h-[var(--row-height,1.75rem)] min-w-[var(--row-height,1.75rem)]"
            isDisabled={disabled}
            aria-label={t('inbox.attach.remove', 'Remove {name}', { name: file.name })}
            {...NAME_ONLY}
            onPress={() => onFile(null)}
          >
            <Icon icon={X} name="X" className="size-4" />
          </Button>
        </div>
      ) : null}
      {/* always in the page, so a change of its words is said when it happens */}
      <p role="status" className={status ? muted : 'sr-only'}>
        {status}
      </p>
      <Button
        ref={chooseRef}
        variant="outline"
        className="self-start"
        isDisabled={disabled}
        aria-describedby={describedBy}
        onPress={() => picker.current?.click()}
      >
        {t('inbox.template.media.choose', 'Choose a {what}', { what: words.what })}
      </Button>
      {problem ? (
        <p
          id={problemId}
          role={problem.live ? 'alert' : undefined}
          className="text-[length:var(--text-sm)] text-[color:var(--color-danger)]"
        >
          {problem.text}
        </p>
      ) : null}
      {warning ? (
        <p id={warnId} className={muted}>
          {warning}
        </p>
      ) : null}
      <p id={allowedId} className={muted}>
        {words.allowed}
      </p>
    </div>
  );
}
