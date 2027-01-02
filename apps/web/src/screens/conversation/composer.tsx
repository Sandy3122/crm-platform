// The message box of the inbox thread (M15-IX group B): Reply or Note, the tools under it, a photo or file with its caption,
// "@" to mention a colleague in a note and "/" (or the quick-reply button) for a canned text.
//
// - Reply | Note. A note is internal: it never reaches the customer, so the window, the template and the attach rules do not
//   apply to it. Each mode keeps its own draft. Drafts are React state of this component and go with it.
// - "@" (in a note) lists the people who can see the chat; the note names the ones still in its text. "/" at the very start of
//   a reply lists the quick replies of the chat's Location; picking one puts its text in the box to edit before sending.
//   The box keeps the focus and owns the arrow keys, Enter and Escape; the list is its listbox (aria-controls and
//   aria-activedescendant on the box, which stays a plain text box for screen readers).
// - A file is chosen with the picker, pasted or dropped, shown as a chip (name, size, remove), uploaded when Send is pressed
//   and sent with what is in the box as its caption. An upload that was made but not sent (the window closed meanwhile) is
//   kept for the next Send, never uploaded twice.

import { i18n } from '@lingui/core';
import { useQueryClient } from '@tanstack/react-query';
import { FileText, Send, X } from 'lucide-react';
import { useEffect, useId, useRef, useState } from 'react';
import { apiErrorFrom } from '@/api/errors';
import { Button } from '@/components/ui/button';
import { Icon } from '@/components/ui/icon';
import { Input } from '@/components/ui/input';
import { SegmentedControl, SegmentedItem } from '@/components/ui/segmented-control';
import { Textarea } from '@/components/ui/textarea';
import { NAME_ONLY, Tooltip, TooltipTrigger } from '@/components/ui/tooltip';
import { cn } from '@/lib/utils';
import { t } from '@/records/t';
import { type AiResult, assist, draftReply } from './ai-actions';
import { AiLine, AiMenu, ASSIST_MAX, aiRefusedWords, useAiRefused } from './ai-tools';
import { ComposerTools, useCaretInsert } from './composer-tools';
import { type Suggestion, SuggestList } from './note-parts';
import { type Attachment, addNote, notReady, uploadAttachment, useQuickReplies } from './notes-data';
import {
  fileProblem,
  filterQuickReplies,
  formatBytes,
  matchPeople,
  mentionIdsIn,
  mentionTrigger,
  type Person,
  slashTrigger,
} from './notes-rules';
import { detachedWords, fileWords, notYetWords, outsideWindowWord, refusalWords } from './words';

const fileClosedWords = (detached: boolean): string => (detached ? detachedWords() : outsideWindowWord());

type Mode = 'reply' | 'note';

export interface ComposerProps {
  id: string;
  locationId: string;
  windowOpen: boolean;
  /** the window is open and the chat has a person behind it */
  canSend: boolean;
  detached: boolean;
  /** the people who can see this chat (the mention picker's list, without the signed-in person) */
  people: Person[];
  /** the signed-in person's own membership id: never offered in the list */
  me: string | null;
  /** the list of people could not be read (a refusal or a failure): said in words, not "nobody" */
  peopleFailed: boolean;
  /** the notes routes answered "not available yet" (schema below 115) */
  notesOff: boolean;
  sending: boolean;
  /** sends one reply; resolves true when it was accepted (the thread words a refusal itself) */
  send: (body: { text?: string; attachment_id?: string }) => Promise<boolean>;
  onTemplate: () => void;
  templateDisabled: boolean;
  /** a line above the box: a refusal in words, or null to clear it */
  onNotice: (words: string | null) => void;
  onAnnounce: (words: string) => void;
  /** the id of the "typing is off" line, for aria-describedby */
  reasonId: string;
}

export function Composer(p: ComposerProps) {
  const { id, locationId, windowOpen, canSend, detached, notesOff, onNotice, onAnnounce } = p;
  const people = p.people.filter((x) => x.id !== p.me);
  const queryClient = useQueryClient();
  const [mode, setMode] = useState<Mode>('reply');
  const [replyText, setReplyText] = useState('');
  const [noteText, setNoteText] = useState('');
  const [picked, setPicked] = useState<Person[]>([]);
  const [file, setFile] = useState<File | null>(null);
  const uploaded = useRef<{ file: File; id: string } | null>(null);
  const [caret, setCaret] = useState(0);
  const [active, setActive] = useState(0);
  const [dismissed, setDismissed] = useState<string | null>(null);
  const [quickOpen, setQuickOpen] = useState(false);
  const [quickQuery, setQuickQuery] = useState('');
  const [busy, setBusy] = useState(false);
  // AI help (group C): one action at a time; `aiBefore` is what was typed before AI text took the box (kept for Undo, in memory only)
  const [aiBusy, setAiBusy] = useState(false);
  const [aiBefore, setAiBefore] = useState<string | null>(null);
  // an answer that came while the box was being changed is kept apart, never put over what was typed
  const [aiSuggestion, setAiSuggestion] = useState<string | null>(null);
  const [aiRefused, markAiRefused] = useAiRefused();
  const chat = useRef(id);
  chat.current = id;
  const box = useRef<HTMLTextAreaElement>(null);
  const quickSearch = useRef<HTMLInputElement>(null);
  const listId = useId();
  const note = mode === 'note';
  const text = note ? noteText : replyText;
  const setText = note ? setNoteText : setReplyText;
  const insert = useCaretInsert(box, text, setText);
  const latestReply = useRef(replyText);
  latestReply.current = replyText;

  // --- what the list under the box shows --------------------------------------------------------------------------------
  const mention = note ? mentionTrigger(noteText, caret) : null;
  const slash = !note && !file ? slashTrigger(replyText, caret) : null;
  const trigger = mention
    ? { kind: 'mention' as const, ...mention }
    : slash
      ? { kind: 'slash' as const, ...slash }
      : null;
  const triggerKey = trigger ? `${trigger.kind}:${trigger.start}` : null;
  const quick = useQuickReplies(slash !== null || quickOpen);
  const quickOff = quick.isError && notReady(quick.error);
  const quickQueryNow = quickOpen ? quickQuery : (slash?.query ?? '');
  const replies = filterQuickReplies(quick.data ?? [], quickQueryNow, locationId);
  const menu: {
    kind: 'mention' | 'slash' | 'button';
    label: string;
    options: Suggestion[];
    empty: string | null;
  } | null = quickOpen
    ? {
        kind: 'button',
        label: t('inbox.quick.list', 'Quick replies'),
        options: replies.map((r) => ({ id: r.id, label: `/${r.shortcut}`, hint: r.body })),
        empty: quickOff
          ? notYetWords()
          : quick.isPending
            ? t('inbox.quick.loading', 'Loading quick replies…')
            : quick.isError
              ? t('inbox.quick.error', 'Quick replies could not be loaded.')
              : (quick.data?.length ?? 0) === 0
                ? t(
                    'inbox.quick.empty',
                    'There are no quick replies yet. An admin can add them in Settings > Inbox setup.',
                  )
                : t('inbox.quick.none', 'No quick reply matches.'),
      }
    : trigger && triggerKey !== dismissed
      ? trigger.kind === 'mention'
        ? {
            kind: 'mention',
            label: t('inbox.mention.list', 'People to mention'),
            options: matchPeople(people, trigger.query).map((x) => ({ id: x.id, label: x.name })),
            empty: p.peopleFailed
              ? t('inbox.mention.failed', 'The list of people could not be loaded.')
              : people.length === 0
                ? t('inbox.mention.nobody', 'No one else can see this chat.')
                : t('inbox.mention.none', 'No one matches.'),
          }
        : {
            kind: 'slash',
            label: t('inbox.quick.list', 'Quick replies'),
            options: replies.map((r) => ({ id: r.id, label: `/${r.shortcut}`, hint: r.body })),
            // a reply that merely starts with "/" stays quiet unless the list itself has something to say
            empty: quickOff ? notYetWords() : null,
          }
      : null;
  const shown = menu !== null && (menu.options.length > 0 || menu.empty !== null);
  const count = menu?.options.length ?? 0;
  const at = Math.min(active, Math.max(0, count - 1));
  const optionId = (i: number) => `${listId}-${i}`;
  // the list that "@" or "/" opened is the box's own (the button's list has its own search box)
  const inList = shown && menu !== null && menu.kind !== 'button' && count > 0;
  // the first option is the active one again whenever what is typed changes
  // biome-ignore lint/correctness/useExhaustiveDependencies: the query and the kind are what reset it
  useEffect(() => setActive(0), [quickQueryNow, trigger?.query, trigger?.kind]);
  useEffect(() => {
    if (quickOpen) quickSearch.current?.focus();
  }, [quickOpen]);

  const pick = (i: number) => {
    if (!menu) return;
    const el = box.current;
    if (menu.kind === 'mention' && trigger) {
      const who = matchPeople(people, trigger.query)[i];
      if (!who || !el) return;
      el.setSelectionRange(trigger.start, caret);
      insert.remember();
      insert.insert(`@${who.name} `);
      setPicked((prev) => (prev.some((x) => x.id === who.id) ? prev : [...prev, who]));
    } else {
      const reply = replies[i];
      if (!reply) return;
      if (menu.kind === 'slash' && el) {
        el.setSelectionRange(0, caret);
        insert.remember();
      }
      insert.insert(reply.body);
      if (menu.kind === 'button') {
        setQuickOpen(false);
        insert.refocus();
      }
    }
    onAnnounce(t('inbox.announce.picked', 'Added'));
  };

  const onMenuKey = (e: React.KeyboardEvent) => {
    if (!shown) return;
    if (e.key === 'Escape') {
      e.preventDefault();
      if (menu?.kind === 'button') {
        setQuickOpen(false);
        insert.refocus();
      } else setDismissed(triggerKey);
      return;
    }
    if (count === 0) return;
    if (e.key === 'ArrowDown' || e.key === 'ArrowUp') {
      e.preventDefault();
      setActive((at + (e.key === 'ArrowDown' ? 1 : count - 1)) % count);
    } else if (e.key === 'Enter' || (e.key === 'Tab' && menu?.kind !== 'button')) {
      e.preventDefault();
      pick(at);
    }
  };

  // --- files ------------------------------------------------------------------------------------------------------------
  const chooseFile = (f: File) => {
    const problem = fileProblem(f);
    if (problem) {
      onNotice(fileWords(problem));
      return;
    }
    onNotice(null);
    uploaded.current = null;
    setFile(f);
    setQuickOpen(false);
    box.current?.focus();
    onAnnounce(t('inbox.announce.fileChosen', 'File added. Add a caption if you like, then send.'));
  };
  const removeFile = () => {
    setFile(null);
    uploaded.current = null;
    box.current?.focus();
  };

  // --- AI help: the answer goes into the box to read and change; nothing is sent -----------------------------------------------
  const runAi = async (ask: () => Promise<AiResult>) => {
    if (aiBusy || busy) return;
    const asked = id;
    const before = replyText;
    setAiBusy(true);
    onNotice(null);
    onAnnounce(t('ai.announce.working', 'AI is working.'));
    const r = await ask();
    setAiBusy(false);
    if (chat.current !== asked) return;
    if (!r.ok) {
      // a missing key, switch or model is said once, calmly, and the AI controls go quiet; anything else is a notice as before
      if (r.why === 'other') onNotice(r.words);
      else markAiRefused(r.why);
      return;
    }
    if (latestReply.current !== before) {
      // the person kept typing while the AI worked: offer the text, do not overwrite theirs
      setAiSuggestion(r.text);
      onAnnounce(t('ai.announce.suggestion', 'AI suggestion is ready. Choose Insert to use it.'));
      return;
    }
    setAiBefore(before);
    setReplyText(r.text);
    onAnnounce(
      t('ai.announce.done', 'AI text is in the message box. Read it and change it before you send.'),
    );
    queueMicrotask(() => box.current?.focus());
  };
  const aiDraft = () => void runAi(() => draftReply(id));
  const aiAssist = (kind: Parameters<typeof assist>[1], language?: string) => {
    const typed = replyText.trim();
    if (typed === '') return;
    if (typed.length > ASSIST_MAX) {
      onNotice(
        t(
          'ai.tooLong',
          'This text is too long for AI help. Make it shorter first (4,096 characters at most).',
        ),
      );
      return;
    }
    void runAi(() => assist(id, kind, typed, language));
  };
  const insertSuggestion = () => {
    if (aiSuggestion === null) return;
    setAiBefore(replyText);
    setReplyText(aiSuggestion);
    setAiSuggestion(null);
    box.current?.focus();
  };
  const undoAi = () => {
    if (aiBefore === null) return;
    setReplyText(aiBefore);
    setAiBefore(null);
    box.current?.focus();
  };

  // --- sending ----------------------------------------------------------------------------------------------------------
  const sendNote = async () => {
    const body = noteText.trim();
    if (!body || busy) return;
    setBusy(true);
    onNotice(null);
    try {
      const r = await addNote(id, body, mentionIdsIn(noteText, picked));
      if (!r.response.ok) {
        onNotice(refusalWords(await apiErrorFrom(r.response, r.error)));
        return;
      }
      setNoteText('');
      setPicked([]);
      await queryClient.invalidateQueries({ queryKey: ['conversations', 'notes', id] });
      onAnnounce(t('inbox.announce.noteAdded', 'Note added'));
    } catch (error) {
      onNotice(refusalWords(error));
    } finally {
      setBusy(false);
    }
  };
  const sendFile = async () => {
    if (!file || busy) return;
    setBusy(true);
    onNotice(null);
    try {
      let up = uploaded.current;
      if (!up || up.file !== file) {
        const r = await uploadAttachment(id, file);
        if (!r.response.ok) {
          onNotice(refusalWords(await apiErrorFrom(r.response, r.error)));
          return;
        }
        up = { file, id: (r.data as Attachment).id };
        uploaded.current = up;
      }
      // an audio file has no caption (the server refuses one)
      const caption = audio ? '' : replyText.trim();
      if (await p.send({ attachment_id: up.id, ...(caption ? { text: caption } : {}) })) {
        setFile(null);
        setReplyText('');
        setAiBefore(null);
        setAiSuggestion(null);
        uploaded.current = null;
      }
    } catch (error) {
      onNotice(refusalWords(error));
    } finally {
      setBusy(false);
    }
  };
  const submit = async () => {
    if (note) return sendNote();
    if (file) return sendFile();
    const body = replyText.trim();
    if (!body || busy) return;
    if (await p.send({ text: body })) {
      setReplyText('');
      setAiBefore(null);
      setAiSuggestion(null);
    }
  };

  const audio = file?.type.startsWith('audio/') === true;
  const labelName = note
    ? t('inbox.note.box', 'Internal note')
    : file
      ? t('inbox.caption', 'Caption (optional)')
      : t('inbox.composer', 'Message');
  const empty = note ? noteText.trim() === '' : file ? false : replyText.trim() === '';
  const off = note ? notesOff : !canSend;

  return (
    <form
      className="flex flex-col gap-2 border-t border-[var(--color-line)] p-3"
      onSubmit={(e) => {
        e.preventDefault();
        void submit();
      }}
    >
      <SegmentedControl
        aria-label={t('inbox.mode', 'Reply or internal note')}
        className="self-start"
        selectedKeys={[mode]}
        onSelectionChange={(keys) => {
          const next = [...keys][0];
          if (next !== 'reply' && next !== 'note') return;
          setMode(next);
          setQuickOpen(false);
          setAiBefore(null);
          setAiSuggestion(null);
          // the chosen box takes the focus, so typing goes on at once
          queueMicrotask(() => box.current?.focus());
        }}
      >
        <SegmentedItem id="reply" data-action="mode-reply">
          {t('inbox.mode.reply', 'Reply')}
        </SegmentedItem>
        <SegmentedItem id="note" data-action="mode-note">
          {t('inbox.mode.note', 'Note')}
        </SegmentedItem>
      </SegmentedControl>
      {/* biome-ignore lint/a11y/noStaticElementInteractions: dropping a file on the frame is a shortcut; the attach button is the keyboard way */}
      <div
        data-mode={mode}
        // a file dropped anywhere on the frame never opens in the browser; when it cannot be taken, the notice says why
        onDragOver={(e) => {
          if (e.dataTransfer.types.includes('Files')) e.preventDefault();
        }}
        onDrop={(e) => {
          const dropped = e.dataTransfer.files[0];
          if (!dropped) return;
          e.preventDefault();
          if (note)
            onNotice(t('inbox.note.noFiles', "Notes can't carry files. Switch to Reply to send one."));
          else if (!canSend) onNotice(fileClosedWords(detached));
          else chooseFile(dropped);
        }}
        className={cn(
          'flex flex-col rounded-[var(--radius-panel)] border bg-[var(--color-surface)]',
          note
            ? 'border-dashed border-[var(--color-note)] bg-[var(--color-note-surface)]'
            : 'border-[color:var(--color-control-border)]',
        )}
      >
        {shown && menu ? (
          <div className="flex flex-col">
            {menu.kind === 'button' ? (
              <div className="border-b border-[var(--color-line)] p-2">
                <Input
                  ref={quickSearch}
                  dir="auto"
                  placeholder={t('inbox.quick.search', 'Search quick replies')}
                  aria-label={t('inbox.quick.search', 'Search quick replies')}
                  aria-controls={listId}
                  aria-activedescendant={count > 0 ? optionId(at) : undefined}
                  value={quickQuery}
                  onChange={(e) => setQuickQuery(e.target.value)}
                  onKeyDown={onMenuKey}
                />
              </div>
            ) : null}
            <SuggestList
              listId={listId}
              label={menu.label}
              options={menu.options}
              active={at}
              empty={menu.empty}
              onPick={pick}
              optionId={optionId}
            />
          </div>
        ) : null}
        {file && note ? (
          <p className="border-b border-[var(--color-line)] px-3 py-2 text-[length:var(--text-sm)] text-[color:var(--color-muted)]">
            {t('inbox.note.fileStays', "The file stays with your reply. Notes can't carry files.")}
          </p>
        ) : null}
        {file && !note ? (
          <div className="flex items-center gap-2 border-b border-[var(--color-line)] px-3 py-2">
            <Icon
              icon={FileText}
              name="FileText"
              className="size-4 shrink-0 text-[color:var(--color-muted)]"
            />
            <span
              dir="auto"
              className="min-w-0 truncate text-[length:var(--text-sm)] text-[color:var(--color-ink)]"
            >
              {file.name}
            </span>
            <span className="shrink-0 text-[length:var(--text-xs)] text-[color:var(--color-muted)]">
              {formatBytes(file.size, i18n.locale || undefined)}
            </span>
            <TooltipTrigger delay={300}>
              <Button
                size="icon"
                variant="ghost"
                className="ms-auto size-7 min-h-[var(--row-height,1.75rem)] min-w-[var(--row-height,1.75rem)]"
                isDisabled={busy}
                aria-label={t('inbox.attach.remove', 'Remove {name}', { name: file.name })}
                {...NAME_ONLY}
                onPress={removeFile}
              >
                <Icon icon={X} name="X" className="size-4" />
              </Button>
              <Tooltip>{t('inbox.attach.removeTip', 'Remove the file')}</Tooltip>
            </TooltipTrigger>
          </div>
        ) : null}
        {!note && audio ? (
          <p className="px-3 py-3 text-[length:var(--text-sm)] text-[color:var(--color-muted)]">
            {t('inbox.audio.noCaption', 'Audio is sent without a caption.')}
          </p>
        ) : note && notesOff ? (
          <p role="status" className="px-3 py-3 text-[length:var(--text-sm)] text-[color:var(--color-muted)]">
            {t(
              'inbox.note.notYet',
              'Internal notes are not available yet. They will be after the next update.',
            )}
          </p>
        ) : (
          <Textarea
            ref={box}
            dir="auto"
            aria-autocomplete="list"
            aria-controls={inList ? listId : undefined}
            aria-activedescendant={inList ? optionId(at) : undefined}
            aria-label={labelName}
            placeholder={
              note
                ? t(
                    'inbox.note.placeholder',
                    'Internal note. Only your team sees this. Type @ to mention someone.',
                  )
                : file
                  ? t('inbox.caption.placeholder', 'Add a caption (optional)')
                  : t('inbox.composer.placeholder', 'Type / for quick replies')
            }
            aria-describedby={note || windowOpen || detached ? undefined : p.reasonId}
            value={text}
            maxLength={note ? 4000 : file ? 1024 : undefined}
            disabled={off}
            rows={2}
            className="min-h-16 resize-none rounded-b-none border-0 bg-transparent shadow-none"
            onChange={(e) => {
              setText(e.target.value);
              setCaret(e.target.selectionStart);
              setDismissed(null);
            }}
            onSelect={(e) => setCaret(e.currentTarget.selectionStart)}
            onKeyDown={onMenuKey}
            onPaste={(e) => {
              // a paste that carries text is text (a copied table also carries a picture of it)
              const pasted =
                e.clipboardData.getData('text/plain') === '' ? e.clipboardData.files[0] : undefined;
              if (!pasted || note || !canSend) return;
              e.preventDefault();
              chooseFile(pasted);
            }}
          />
        )}
        {note ? null : (
          <AiLine
            hint={aiRefused !== null ? aiRefusedWords(aiRefused) : null}
            suggestion={aiSuggestion !== null}
            canUndo={aiBefore !== null}
            onInsert={insertSuggestion}
            onDismiss={() => setAiSuggestion(null)}
            onUndo={undoAi}
          />
        )}
        <div className="flex flex-wrap items-center gap-2 border-t border-[var(--color-line)] px-2 py-1.5">
          <ComposerTools
            canType={note ? !notesOff : canSend}
            templateFirst={!windowOpen}
            templateDisabled={p.templateDisabled}
            onTemplate={p.onTemplate}
            onEmojiOpen={insert.remember}
            onEmoji={insert.insert}
            onEmojiDone={insert.refocus}
            note={note}
            extra={
              <AiMenu
                disabled={!canSend || file !== null || aiRefused !== null}
                busy={aiBusy}
                hasText={replyText.trim() !== ''}
                onDraft={aiDraft}
                onAssist={aiAssist}
              />
            }
            onFile={chooseFile}
            quick={{
              open: quickOpen,
              controls: listId,
              onToggle: () => {
                if (!quickOpen) {
                  insert.remember();
                  setQuickQuery('');
                }
                setQuickOpen(!quickOpen);
              },
            }}
          />
          <Button
            type="submit"
            size="sm"
            variant={note || windowOpen ? 'default' : 'outline'}
            className="ms-auto"
            isDisabled={off || p.sending || busy || empty}
          >
            <Icon icon={Send} name="Send" className="size-4 rtl:-scale-x-100" />
            {note ? t('inbox.note.add', 'Add note') : t('inbox.send', 'Send')}
          </Button>
        </div>
      </div>
      {note || windowOpen || detached ? null : (
        <p className="flex flex-wrap items-center gap-x-2 text-[length:var(--text-sm)] text-[color:var(--color-muted)]">
          <span id={p.reasonId}>
            {t('inbox.composer.closedReason', 'Typing is off because the reply window has closed.')}
          </span>
          <Button variant="link" size="sm" className="h-auto px-0" onPress={p.onTemplate}>
            {t('inbox.composer.chooseTemplate', 'Choose a template')}
          </Button>
        </p>
      )}
    </form>
  );
}
