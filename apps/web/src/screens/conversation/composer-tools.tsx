// The row of tools under the message box (M15-IX-7): attach a photo or file (group B: a file picker; paste and drop are in
// composer.tsx), quick replies, emoji, and "Send a template". In a note only the emoji stays (a note is not sent to the
// customer). The Send button stays at the end of the same row (composer.tsx). The emoji picker is a lazy chunk, loaded the
// first time the button is pressed.
import { FileText, MessageSquareText, Paperclip, Smile } from 'lucide-react';
import {
  lazy,
  type ReactNode,
  type RefObject,
  Suspense,
  useCallback,
  useLayoutEffect,
  useRef,
  useState,
} from 'react';
import { Dialog } from 'react-aria-components';
import { Button } from '@/components/ui/button';
import { Icon } from '@/components/ui/icon';
import { Popover, PopoverTrigger } from '@/components/ui/popover';
import { Skeleton } from '@/components/ui/skeleton';
import { NAME_ONLY, Tooltip, TooltipTrigger } from '@/components/ui/tooltip';
import { t } from '@/records/t';
import { insertAt } from './composer-text';
import { UPLOAD_ACCEPT } from './notes-rules';

const EmojiPicker = lazy(() => import('./emoji-picker'));

/**
 * Puts text where the caret of the message box was when the picker opened (or over the selected text), with the caret right
 * after it. React writes the new value first, which moves the caret to the end, so the caret is placed after the render.
 * `refocus` puts the focus back in the box at that caret: the picker keeps the focus inside while it is open and gives it
 * back to its button when it closes, so the move happens when the button gets it back (ComposerTools).
 */
export function useCaretInsert(
  box: RefObject<HTMLTextAreaElement | null>,
  value: string,
  setValue: (next: string) => void,
) {
  const at = useRef<{ start: number; end: number } | null>(null);
  const caret = useRef<number | null>(null);
  // biome-ignore lint/correctness/useExhaustiveDependencies: it runs after each new value is written, which is when the caret moved
  useLayoutEffect(() => {
    if (caret.current === null) return;
    box.current?.setSelectionRange(caret.current, caret.current);
    caret.current = null;
  }, [value, box]);
  const remember = useCallback(() => {
    const el = box.current;
    at.current = el ? { start: el.selectionStart, end: el.selectionEnd } : null;
  }, [box]);
  const insert = useCallback(
    (piece: string) => {
      const from = at.current ?? { start: value.length, end: value.length };
      const out = insertAt(value, from.start, from.end, piece);
      caret.current = out.caret;
      at.current = { start: out.caret, end: out.caret };
      setValue(out.value);
    },
    [value, setValue],
  );
  const refocus = useCallback(() => {
    const el = box.current;
    if (!el) return;
    el.focus();
    const end = at.current?.end ?? el.value.length;
    el.setSelectionRange(end, end);
  }, [box]);
  return { remember, insert, refocus };
}

const TOOL =
  'size-8 text-[color:var(--color-muted)] data-[hovered]:text-[color:var(--color-ink)] [&_svg]:size-[1.125rem]';

export function ComposerTools({
  canType,
  templateFirst,
  templateDisabled,
  onTemplate,
  onEmojiOpen,
  onEmoji,
  onEmojiDone,
  note,
  onFile,
  quick,
  extra,
}: {
  /** false while the window is closed or the thread has no person: emoji is then off too */
  canType: boolean;
  /** the window is closed: a template is the only way to write, so it is the main button */
  templateFirst: boolean;
  templateDisabled: boolean;
  onTemplate: () => void;
  onEmojiOpen: () => void;
  onEmoji: (emoji: string) => void;
  /** after a pick, once the picker has closed: the focus goes back to the message box */
  onEmojiDone: () => void;
  /** a note is being written: no file, no quick reply, no template */
  note: boolean;
  /** a file was chosen in the picker */
  onFile: (file: File) => void;
  /** the quick-reply list: whether it is open, its id and the press that opens or closes it */
  quick: { open: boolean; controls: string; onToggle: () => void };
  /** more tools after the emoji button (the AI menu, M15-IX group C); none in a note */
  extra?: ReactNode;
}) {
  const picker = useRef<HTMLInputElement>(null);
  const [emojiOpen, setEmojiOpen] = useState(false);
  // set by a pick: when the closing picker gives the focus back to its button, the button passes it on to the message box
  const handBack = useRef(false);
  const emojiName = t('inbox.emoji.open', 'Add emoji');
  const attachName = t('inbox.attach', 'Attach a file');
  const quickName = t('inbox.quick.open', 'Quick replies');
  return (
    <div className="flex items-center gap-1">
      {note ? null : (
        <>
          <input
            ref={picker}
            type="file"
            accept={UPLOAD_ACCEPT}
            tabIndex={-1}
            aria-hidden="true"
            className="hidden"
            onChange={(e) => {
              const file = e.target.files?.[0];
              // the same file can be chosen again after it was removed
              e.target.value = '';
              if (file) onFile(file);
            }}
          />
          <TooltipTrigger delay={300}>
            <Button
              variant="ghost"
              size="icon"
              data-action="attach"
              aria-label={attachName}
              {...NAME_ONLY}
              isDisabled={!canType}
              className={TOOL}
              onPress={() => picker.current?.click()}
            >
              <Icon icon={Paperclip} name="Paperclip" />
            </Button>
            <Tooltip>{attachName}</Tooltip>
          </TooltipTrigger>
          <TooltipTrigger delay={300}>
            <Button
              variant="ghost"
              size="icon"
              data-action="quick-replies"
              aria-label={quickName}
              aria-expanded={quick.open}
              aria-controls={quick.open ? quick.controls : undefined}
              {...NAME_ONLY}
              isDisabled={!canType}
              className={TOOL}
              onPress={quick.onToggle}
            >
              <Icon icon={MessageSquareText} name="MessageSquareText" />
            </Button>
            <Tooltip>{quickName}</Tooltip>
          </TooltipTrigger>
        </>
      )}
      <PopoverTrigger
        isOpen={emojiOpen}
        onOpenChange={(next) => {
          if (next) {
            handBack.current = false;
            onEmojiOpen();
          }
          setEmojiOpen(next);
        }}
      >
        <TooltipTrigger delay={300}>
          <Button
            variant="ghost"
            size="icon"
            data-action="emoji"
            aria-label={emojiName}
            {...NAME_ONLY}
            isDisabled={!canType}
            className={TOOL}
            onFocus={() => {
              if (!handBack.current) return;
              handBack.current = false;
              onEmojiDone();
            }}
          >
            <Icon icon={Smile} name="Smile" />
          </Button>
          <Tooltip>{emojiName}</Tooltip>
        </TooltipTrigger>
        <Popover placement="top start" className="w-[min(92vw,19rem)]">
          <Dialog aria-label={t('inbox.emoji', 'Emoji')} className="outline-none">
            <Suspense
              fallback={
                <div aria-hidden="true" className="flex flex-col gap-2 p-3">
                  <Skeleton className="h-8 w-full" />
                  <Skeleton className="h-40 w-full" />
                </div>
              }
            >
              <EmojiPicker
                onPick={(emoji) => {
                  onEmoji(emoji);
                  handBack.current = true;
                  setEmojiOpen(false);
                }}
              />
            </Suspense>
          </Dialog>
        </Popover>
      </PopoverTrigger>
      {note ? null : extra}
      {note ? null : (
        <Button
          size="sm"
          // with the window closed a template is the only way to write: it is the main button then
          variant={templateFirst ? 'default' : 'ghost'}
          data-action="send-template"
          isDisabled={templateDisabled}
          onPress={onTemplate}
        >
          <Icon icon={FileText} name="FileText" className="size-4" />
          {t('inbox.sendTemplate', 'Send a template')}
        </Button>
      )}
    </div>
  );
}
