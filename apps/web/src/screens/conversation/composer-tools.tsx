// The row of tools under the message box (M15-IX-7): attach a file (not available yet: outbound photos and files come
// later, so it is shown switched off with "Coming soon"), emoji, and "Send a template". The Send button stays at the end
// of the same row (in thread.tsx). The emoji picker is a lazy chunk, loaded the first time the button is pressed.
import { FileText, Paperclip, Smile } from 'lucide-react';
import { lazy, type RefObject, Suspense, useCallback, useLayoutEffect, useRef, useState } from 'react';
import { Dialog } from 'react-aria-components';
import { Button } from '@/components/ui/button';
import { Icon } from '@/components/ui/icon';
import { Popover, PopoverTrigger } from '@/components/ui/popover';
import { Skeleton } from '@/components/ui/skeleton';
import { NAME_ONLY, Tooltip, TooltipTrigger } from '@/components/ui/tooltip';
import { cn } from '@/lib/utils';
import { t } from '@/records/t';
import { insertAt } from './composer-text';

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
}) {
  const [emojiOpen, setEmojiOpen] = useState(false);
  // set by a pick: when the closing picker gives the focus back to its button, the button passes it on to the message box
  const handBack = useRef(false);
  const emojiName = t('inbox.emoji.open', 'Add emoji');
  const attachName = t('inbox.attach', 'Attach a file');
  return (
    <div className="flex items-center gap-1">
      <TooltipTrigger delay={300}>
        {/* not isDisabled: a switched-off button takes no hover or focus, so its tooltip could never be seen */}
        <Button
          variant="ghost"
          size="icon"
          data-action="attach"
          aria-label={attachName}
          aria-disabled="true"
          className={cn(TOOL, 'cursor-not-allowed opacity-50 data-[hovered]:bg-transparent')}
          onPress={() => {}}
        >
          <Icon icon={Paperclip} name="Paperclip" />
        </Button>
        <Tooltip>{t('inbox.attach.soon', 'Coming soon')}</Tooltip>
      </TooltipTrigger>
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
    </div>
  );
}
