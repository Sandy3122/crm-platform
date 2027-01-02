// The "Media" tab of the template dialog (M15-TPL-SEND follow-up, 2027-01-02): a template whose header is a photo, a video or a
// document takes one file with every send. The file is chosen here, checked at once for type and size (the inbox's own limits),
// and uploaded through the inbox's attachment route only when Send is pressed, so nothing is stored for a send that never
// happens. The preview shows the file in the message as it will look.
import { FileText, ImageIcon, Video, X } from 'lucide-react';
import { type Ref, useEffect, useRef, useState } from 'react';
import { Button } from '@/components/ui/button';
import { Icon } from '@/components/ui/icon';
import { NAME_ONLY, Tooltip, TooltipTrigger } from '@/components/ui/tooltip';
import { t } from '@/records/t';
import { formatBytes } from './notes-rules';
import { HEADER_TYPES, type HeaderKind } from './template-fill';

const muted = 'text-[length:var(--text-sm)] text-[color:var(--color-muted)]';

const ICONS = { image: ImageIcon, video: Video, document: FileText } as const;
const ICON_NAMES = { image: 'ImageIcon', video: 'Video', document: 'FileText' } as const;

/** What the tab says about the kind of header, in words. */
function kindWords(kind: HeaderKind): { intro: string; choose: string; allowed: string } {
  if (kind === 'image')
    return {
      intro: t(
        'inbox.template.media.image',
        'This template has a photo in its header. Choose the photo that goes with it.',
      ),
      choose: t('inbox.template.media.chooseImage', 'Choose a photo'),
      allowed: t('inbox.template.media.allowedImage', 'JPEG or PNG, up to 5 MB.'),
    };
  if (kind === 'video')
    return {
      intro: t(
        'inbox.template.media.video',
        'This template has a video in its header. Choose the video that goes with it.',
      ),
      choose: t('inbox.template.media.chooseVideo', 'Choose a video'),
      allowed: t('inbox.template.media.allowedVideo', 'MP4 or 3GPP, up to 16 MB.'),
    };
  return {
    intro: t(
      'inbox.template.media.document',
      'This template has a document in its header. Choose the document that goes with it.',
    ),
    choose: t('inbox.template.media.chooseDocument', 'Choose a document'),
    allowed: t('inbox.template.media.allowedDocument', 'PDF, up to 16 MB.'),
  };
}

/** The file as the message will show it: the photo itself, or the file's name with its icon. */
export function HeaderPreview({ kind, file }: { kind: HeaderKind; file: File | null }) {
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
    return (
      <img
        src={url}
        alt={t('inbox.template.media.previewAlt', 'The photo in the header')}
        className="max-h-48 w-full rounded-[var(--radius-control)] object-cover"
      />
    );
  return (
    <p className="flex items-center gap-2 rounded-[var(--radius-control)] bg-[var(--color-canvas)] px-3 py-2 text-[length:var(--text-sm)] text-[color:var(--color-muted)]">
      <Icon icon={ICONS[kind]} name={ICON_NAMES[kind]} className="size-4 shrink-0" />
      <span dir="auto" className="min-w-0 truncate">
        {file ? file.name : kindWords(kind).choose}
      </span>
    </p>
  );
}

export default function MediaTab({
  kind,
  file,
  problem,
  disabled,
  locale,
  onFile,
  chooseRef,
}: {
  kind: HeaderKind;
  file: File | null;
  /** why the last file was refused, or that none is chosen yet after Send was pressed; in words */
  problem: string | null;
  disabled: boolean;
  locale: string | undefined;
  onFile: (file: File | null) => void;
  chooseRef: Ref<HTMLButtonElement>;
}) {
  const picker = useRef<HTMLInputElement>(null);
  const words = kindWords(kind);
  return (
    <div className="flex flex-col gap-3">
      <p className={muted}>{words.intro}</p>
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
          <Icon
            icon={ICONS[kind]}
            name={ICON_NAMES[kind]}
            className="size-4 shrink-0 text-[color:var(--color-muted)]"
          />
          <span dir="auto" className="min-w-0 truncate text-[length:var(--text-sm)]">
            {file.name}
          </span>
          <span className="shrink-0 text-[length:var(--text-xs)] text-[color:var(--color-muted)]">
            {formatBytes(file.size, locale)}
          </span>
          <TooltipTrigger delay={300}>
            <Button
              size="icon"
              variant="ghost"
              className="ms-auto size-7"
              isDisabled={disabled}
              aria-label={t('inbox.attach.remove', 'Remove {name}', { name: file.name })}
              {...NAME_ONLY}
              onPress={() => onFile(null)}
            >
              <Icon icon={X} name="X" className="size-4" />
            </Button>
            <Tooltip>{t('inbox.attach.removeTip', 'Remove the file')}</Tooltip>
          </TooltipTrigger>
        </div>
      ) : null}
      <Button
        ref={chooseRef}
        variant="outline"
        className="self-start"
        isDisabled={disabled}
        onPress={() => picker.current?.click()}
      >
        {file ? t('inbox.template.media.replace', 'Choose another file') : words.choose}
      </Button>
      <p className={muted}>{words.allowed}</p>
      {problem ? (
        <p role="alert" className="text-[length:var(--text-sm)] text-[color:var(--color-danger)]">
          {problem}
        </p>
      ) : null}
    </div>
  );
}
