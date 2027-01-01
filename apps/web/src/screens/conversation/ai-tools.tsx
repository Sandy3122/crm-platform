// The AI help in the inbox (M15-IX group C, PADR-110): the "AI" menu under the message box (a suggested reply, and help with the text
// typed: rewrite, shorten, make friendlier, translate) and the chat summary in a panel under the thread header. The AI only returns
// text. It goes into the message box for the person to read and change, or into the panel: nothing is sent to the customer, nothing is
// stored, and the words asked or answered live in React state of the screen (never a query key, an address, a title, storage or a log).
import { i18n } from '@lingui/core';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import { Sparkles, X } from 'lucide-react';
import { type Ref, useEffect, useRef, useState } from 'react';
import { Button } from '@/components/ui/button';
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuSeparator,
  DropdownMenuSub,
} from '@/components/ui/dropdown-menu';
import { Icon } from '@/components/ui/icon';
import { Spinner } from '@/components/ui/spinner';
import { t } from '@/records/t';
import { AI_REFUSED, type AiWhy, type AssistKind, summarise } from './ai-actions';
import { aiNotYetWords } from './ai-words';
import { languageName } from './words';

/** The languages the app speaks: the ones "Translate" offers. */
const LANGUAGES = ['en', 'ar', 'hi'] as const;

/** The longest text the AI takes for help (the API's limit). */
export const ASSIST_MAX = 4096;

const ASSISTS: { id: Exclude<AssistKind, 'translate'>; label: () => string }[] = [
  { id: 'rewrite', label: () => t('ai.assist.rewrite', 'Rewrite') },
  { id: 'shorten', label: () => t('ai.assist.shorten', 'Make shorter') },
  { id: 'friendlier', label: () => t('ai.assist.friendlier', 'Make friendlier') },
];

/** The "AI" button of the tools row and its menu. `busy`: one AI action is running; `hasText`: the box has text to work on. */
export function AiMenu({
  disabled,
  busy,
  hasText,
  onDraft,
  onAssist,
}: {
  disabled: boolean;
  busy: boolean;
  hasText: boolean;
  onDraft: () => void;
  onAssist: (kind: AssistKind, language?: string) => void;
}) {
  const label = t('ai.menu', 'AI help');
  return (
    <DropdownMenu>
      <Button
        size="sm"
        variant="ghost"
        data-action="ai"
        aria-label={label}
        isDisabled={disabled || busy}
        className="text-[color:var(--color-muted)]"
      >
        {busy ? (
          <Spinner decorative size="sm" />
        ) : (
          <Icon icon={Sparkles} name="Sparkles" className="size-4" />
        )}
        {busy ? t('ai.working', 'Working…') : t('ai.menu.short', 'AI')}
      </Button>
      <DropdownMenuContent
        aria-label={label}
        placement="top start"
        onAction={(key) => {
          const k = String(key);
          if (k === 'draft') onDraft();
          else if (ASSISTS.some((a) => a.id === k)) onAssist(k as AssistKind);
          else if (k.startsWith('translate:')) onAssist('translate', k.slice('translate:'.length));
        }}
      >
        <DropdownMenuItem id="draft" data-action="ai-draft">
          {t('ai.draft', 'Try AI reply')}
        </DropdownMenuItem>
        <DropdownMenuSeparator />
        {ASSISTS.map((a) => (
          <DropdownMenuItem key={a.id} id={a.id} isDisabled={!hasText} data-action={`ai-${a.id}`}>
            {a.label()}
          </DropdownMenuItem>
        ))}
        <DropdownMenuSub>
          <DropdownMenuItem id="translate" isDisabled={!hasText} data-action="ai-translate">
            {t('ai.assist.translate', 'Translate to…')}
          </DropdownMenuItem>
          <DropdownMenuContent aria-label={t('ai.assist.translate.menu', 'Languages')}>
            {LANGUAGES.map((code) => (
              <DropdownMenuItem key={code} id={`translate:${code}`} textValue={languageName(code)}>
                {languageName(code)}
              </DropdownMenuItem>
            ))}
          </DropdownMenuContent>
        </DropdownMenuSub>
      </DropdownMenuContent>
    </DropdownMenu>
  );
}

/** Whether this business's AI has refused for lack of setup in this session ("setup", or "notyet"), and the way to say so. Lives in the query cache, so it goes with logout and a tenant switch. */
export function useAiRefused() {
  const queryClient = useQueryClient();
  const q = useQuery<AiWhy | false>({
    queryKey: AI_REFUSED,
    queryFn: () => false,
    initialData: false,
    staleTime: Number.POSITIVE_INFINITY,
    gcTime: Number.POSITIVE_INFINITY,
    retry: false,
  });
  return [
    q.data === 'setup' || q.data === 'notyet' ? q.data : null,
    (why: AiWhy) => {
      if (why !== 'other') queryClient.setQueryData(AI_REFUSED, why);
    },
  ] as const;
}

/** The calm one-line hint while the AI is not set up (or not available yet): no red banner, the controls are quietly off. */
export const aiRefusedWords = (why: 'setup' | 'notyet'): string =>
  why === 'notyet'
    ? aiNotYetWords()
    : t('ai.unset', 'AI help is not set up yet. An admin can set it up in Settings > AI assistant.');

/**
 * The line inside the message frame about AI text: the calm hint when AI is not set up, a suggestion that arrived while the box was
 * being edited (it never overwrites what was typed), or the note under text the AI wrote (read it, change it, or undo).
 */
export function AiLine({
  hint,
  suggestion,
  canUndo,
  onInsert,
  onDismiss,
  onUndo,
}: {
  hint: string | null;
  suggestion: boolean;
  canUndo: boolean;
  onInsert: () => void;
  onDismiss: () => void;
  onUndo: () => void;
}) {
  if (hint === null && !suggestion && !canUndo) return null;
  return (
    <div
      data-part="ai-line"
      className="flex flex-wrap items-center gap-x-2 border-t border-[var(--color-line)] px-3 py-1.5 text-[length:var(--text-sm)] text-[color:var(--color-muted)]"
    >
      {hint !== null ? (
        <p role="status">{hint}</p>
      ) : suggestion ? (
        <>
          <span role="status">{t('ai.suggestion', 'AI suggestion ready.')}</span>
          <Button variant="link" size="sm" className="h-auto px-0" data-action="ai-insert" onPress={onInsert}>
            {t('ai.insert', 'Insert')}
          </Button>
          <Button variant="link" size="sm" className="h-auto px-0" onPress={onDismiss}>
            {t('ai.dismiss', 'Dismiss')}
          </Button>
        </>
      ) : (
        <>
          <span>{t('ai.note', 'AI wrote this. Read it and change it before you send.')}</span>
          <Button variant="link" size="sm" className="h-auto px-0" data-action="ai-undo" onPress={onUndo}>
            {t('ai.undoText', 'Undo AI text')}
          </Button>
        </>
      )}
    </div>
  );
}

type Summary =
  | { kind: 'idle' }
  | { kind: 'loading' }
  | { kind: 'done'; text: string }
  | { kind: 'error'; words: string; why: AiWhy };

/** The summary of one chat. It goes when the chat changes or the person dismisses it; the text is never kept anywhere else. */
export function useSummary(id: string) {
  const [, markRefused] = useAiRefused();
  const [state, setState] = useState<Summary>({ kind: 'idle' });
  const current = useRef(id);
  current.current = id;
  // biome-ignore lint/correctness/useExhaustiveDependencies: a summary belongs to the chat it was asked for
  useEffect(() => setState({ kind: 'idle' }), [id]);
  const ask = async () => {
    if (state.kind === 'loading') return;
    const asked = id;
    setState({ kind: 'loading' });
    const r = await summarise(asked, i18n.locale || 'en');
    if (current.current !== asked) return;
    if (!r.ok) markRefused(r.why);
    setState(r.ok ? { kind: 'done', text: r.text } : { kind: 'error', words: r.words, why: r.why });
  };
  return { state, ask, dismiss: () => setState({ kind: 'idle' }) };
}

/** The button of the thread header. */
export function SummariseButton({
  loading,
  disabled = false,
  onPress,
  buttonRef,
}: {
  loading: boolean;
  disabled?: boolean;
  onPress: () => void;
  buttonRef?: Ref<HTMLButtonElement>;
}) {
  return (
    <Button
      ref={buttonRef}
      size="sm"
      variant="outline"
      data-action="ai-summary"
      isPending={loading}
      isDisabled={disabled}
      onPress={onPress}
    >
      {loading ? (
        <Spinner decorative size="sm" />
      ) : (
        <Icon icon={Sparkles} name="Sparkles" className="size-4" />
      )}
      {t('ai.summarise', 'Summarise')}
    </Button>
  );
}

/** The panel under the header: loading, the summary, or the refusal in words. Dismissible. It does not take the focus when it arrives (the page is being read): it is announced instead. */
export function SummaryPanel({
  state,
  onDismiss,
  onAgain,
  onAnnounce,
}: {
  state: Summary;
  onDismiss: () => void;
  onAgain: () => void;
  onAnnounce: (words: string) => void;
}) {
  const kind = state.kind;
  useEffect(() => {
    if (kind === 'done') onAnnounce(t('ai.announce.summary', 'AI summary is ready.'));
  }, [kind, onAnnounce]);
  if (state.kind === 'idle') return null;
  return (
    <section
      data-state="ai-summary"
      aria-label={t('ai.summary', 'AI summary')}
      className="flex items-start gap-3 border-b border-[var(--color-line)] bg-[var(--color-canvas)] px-4 py-3 text-[length:var(--text-sm)]"
    >
      <Icon
        icon={Sparkles}
        name="Sparkles"
        className="mt-0.5 size-4 shrink-0 text-[color:var(--color-muted)]"
      />
      <div className="flex max-h-[40dvh] min-w-0 flex-1 flex-col gap-2 overflow-y-auto">
        {state.kind === 'loading' ? (
          <p role="status" className="flex items-center gap-2 text-[color:var(--color-muted)]">
            <Spinner decorative size="sm" />
            {t('ai.summarising', 'Summarising the chat…')}
          </p>
        ) : state.kind === 'error' ? (
          <>
            {state.why === 'other' ? (
              <p role="alert" className="text-[color:var(--color-ink)]">
                {state.words}
              </p>
            ) : (
              <p role="status" className="text-[color:var(--color-muted)]">
                {state.words}
              </p>
            )}
            {state.why === 'other' ? (
              <div>
                <Button size="sm" variant="outline" onPress={onAgain}>
                  {t('ai.again', 'Try again')}
                </Button>
              </div>
            ) : null}
          </>
        ) : (
          <>
            <p dir="auto" className="whitespace-pre-wrap break-words text-[color:var(--color-ink)]">
              {state.text}
            </p>
            <p className="text-[length:var(--text-xs)] text-[color:var(--color-muted)]">
              {t(
                'ai.summary.note',
                'Written by AI from the latest messages. Check it before you rely on it.',
              )}
            </p>
            <div>
              <Button size="sm" variant="outline" onPress={onAgain}>
                {t('ai.summary.again', 'Summarise again')}
              </Button>
            </div>
          </>
        )}
      </div>
      <Button
        size="icon"
        variant="ghost"
        className="size-7 shrink-0"
        aria-label={t('ai.summary.dismiss', 'Close the summary')}
        data-action="ai-summary-dismiss"
        onPress={onDismiss}
      >
        <Icon icon={X} name="X" className="size-4" />
      </Button>
    </section>
  );
}
