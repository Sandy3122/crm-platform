// The pieces of the inbox notes (M15-IX group B): a note in the thread and the list that "@" and "/" open under the message box.
// A note is internal: a tinted, dashed bubble with the words "Internal note" and a note icon, so it is never taken for a
// message to the customer (colour is not the only sign). Only its author can edit or delete it; a delete asks through the one
// confirm dialog. Note text is the staff's own words: shown with dir="auto", never put in a key, an address, a title or
// browser storage.
import { useQueryClient } from '@tanstack/react-query';
import { StickyNote } from 'lucide-react';
import { useEffect, useId, useRef, useState } from 'react';
import { api } from '@/api/client';
import { apiErrorFrom } from '@/api/errors';
import { Badge } from '@/components/ui/badge';
import { Button } from '@/components/ui/button';
import { Icon } from '@/components/ui/icon';
import { Textarea } from '@/components/ui/textarea';
import { formatDateTime } from '@/lib/format';
import { cn } from '@/lib/utils';
import { ConfirmDialog } from '@/records/confirm-dialog';
import { t } from '@/records/t';
import { useWrite } from '@/records/write';
import { editNote, type Note } from './notes-data';
import { splitMentions } from './notes-rules';
import { refusalWords } from './words';

type Place = Parameters<typeof formatDateTime>[1];

export function NoteItem({
  note,
  conversationId,
  place,
  author,
  mine,
  mentioned,
  onGone,
}: {
  note: Note;
  conversationId: string;
  place: Place;
  /** the author's name, or null when this person cannot be named */
  author: string | null;
  mine: boolean;
  /** the names of the people the note mentions */
  mentioned: string[];
  /** told after a delete, so the focus does not fall to the page */
  onGone: () => void;
}) {
  const queryClient = useQueryClient();
  const [mode, setMode] = useState<'view' | 'edit'>('view');
  const [deleting, setDeleting] = useState(false);
  const [draft, setDraft] = useState('');
  const [busy, setBusy] = useState(false);
  const [problem, setProblem] = useState<string | null>(null);
  const editButton = useRef<HTMLButtonElement>(null);
  const form = useRef<HTMLFormElement>(null);
  const errorId = useId();
  const helpId = useId();
  const body = note.body ?? '';
  const when = formatDateTime(note.created_at, place);

  // the form of an edit is in view when it opens (a long thread may have it below the fold)
  useEffect(() => {
    if (mode === 'edit') form.current?.scrollIntoView({ block: 'nearest' });
  }, [mode]);

  const remove = useWrite<Record<string, never>, unknown>({
    resource: 'conversations',
    also: [['conversations', 'notes', conversationId]],
    precondition: 'none',
    goneOn404: true,
    place: () => null,
    send: (_body, h) =>
      api().DELETE('/v1/conversations/{id}/notes/{note_id}', {
        params: {
          path: { id: conversationId, note_id: note.id },
          header: { 'Idempotency-Key': h.idempotencyKey },
        },
      }),
  });

  function backToView() {
    setMode('view');
    setProblem(null);
    // the button that opened the form is back: focus returns to it
    queueMicrotask(() => editButton.current?.focus());
  }
  const save = async () => {
    const next = draft.trim();
    if (busy || !next) return;
    if (next === body.trim()) return backToView();
    setBusy(true);
    setProblem(null);
    try {
      const r = await editNote(conversationId, note.id, next);
      if (!r.response.ok) {
        setProblem(refusalWords(await apiErrorFrom(r.response, r.error)));
        return;
      }
      await queryClient.invalidateQueries({ queryKey: ['conversations', 'notes', conversationId] });
      backToView();
    } catch (error) {
      setProblem(refusalWords(error));
    } finally {
      setBusy(false);
    }
  };

  return (
    <li
      data-note
      className={cn(
        'flex flex-col gap-1 self-stretch rounded-[var(--radius-panel)] border border-dashed px-3 py-2',
        'border-[var(--color-note)] bg-[var(--color-note-surface)]',
      )}
    >
      <p className="flex flex-wrap items-center gap-x-2 gap-y-1 text-[length:var(--text-xs)] text-[color:var(--color-muted)]">
        <Icon icon={StickyNote} name="StickyNote" className="size-3.5 text-[color:var(--color-note)]" />
        <span className="font-medium text-[color:var(--color-ink)]">
          {t('inbox.note.label', 'Internal note')}
        </span>
        <span>
          {mine
            ? t('inbox.note.byYou', 'by you')
            : author
              ? t('inbox.note.by', 'by {name}', { name: author })
              : t('inbox.note.byColleague', 'by a colleague')}
        </span>
        <time dateTime={note.created_at}>{when}</time>
        {note.edited_at ? <span>{t('inbox.note.edited', '(edited)')}</span> : null}
        {note.mention_unread ? (
          // a solid surface under the words: the tint of the note would lower the contrast of a tinted badge
          <Badge variant="outline" className="bg-[var(--color-surface)]">
            {t('inbox.note.mentionsYou', 'Mentions you')}
          </Badge>
        ) : null}
      </p>
      {mode === 'edit' ? (
        <form
          ref={form}
          className="flex flex-col gap-2"
          onSubmit={(e) => {
            e.preventDefault();
            void save();
          }}
        >
          <Textarea
            autoFocus
            dir="auto"
            rows={3}
            maxLength={4000}
            value={draft}
            onChange={(e) => setDraft(e.target.value)}
            onKeyDown={(e) => {
              if (e.key === 'Escape') {
                e.preventDefault();
                backToView();
              }
            }}
            aria-label={t('inbox.note.editLabel', 'Edit the note')}
            aria-describedby={problem ? `${helpId} ${errorId}` : helpId}
          />
          <p id={helpId} className="text-[length:var(--text-xs)] text-[color:var(--color-muted)]">
            {t('inbox.note.editHelp', "Mentions can't be changed when editing.")}
          </p>
          <div className="flex gap-2">
            <Button type="submit" size="sm" isDisabled={busy || draft.trim() === ''}>
              {t('inbox.note.save', 'Save')}
            </Button>
            <Button size="sm" variant="outline" isDisabled={busy} onPress={backToView}>
              {t('inbox.note.cancel', 'Cancel')}
            </Button>
          </div>
        </form>
      ) : (
        <p
          dir="auto"
          className="whitespace-pre-wrap break-words text-[length:var(--text-base)] text-[color:var(--color-ink)]"
        >
          {splitMentions(body, mentioned).map((piece, i) =>
            piece.mention ? (
              // the position is the identity: the pieces never reorder
              // biome-ignore lint/suspicious/noArrayIndexKey: see above
              <strong key={i} className="font-semibold text-[color:var(--color-accent)]">
                {piece.text}
              </strong>
            ) : (
              piece.text
            ),
          )}
        </p>
      )}
      {mine && mode === 'view' ? (
        <div className="flex gap-1">
          <Button
            ref={editButton}
            size="sm"
            variant="ghost"
            aria-label={t('inbox.note.editOf', 'Edit your note from {time}', { time: when })}
            onPress={() => {
              setDraft(body);
              setMode('edit');
            }}
          >
            {t('inbox.note.edit', 'Edit')}
          </Button>
          <Button
            size="sm"
            variant="ghost"
            aria-label={t('inbox.note.deleteOf', 'Delete your note from {time}', { time: when })}
            onPress={() => {
              remove.reset();
              setDeleting(true);
            }}
          >
            {t('inbox.note.delete', 'Delete')}
          </Button>
        </div>
      ) : null}
      {problem ? (
        <p
          id={errorId}
          role="alert"
          className="text-[length:var(--text-sm)] text-[color:var(--color-danger)]"
        >
          {problem}
        </p>
      ) : null}
      <ConfirmDialog
        open={deleting}
        onClose={() => setDeleting(false)}
        title={t('inbox.note.deleteTitle', 'Delete this note?')}
        description={t('inbox.note.deleteText', 'Your team will no longer see it. This cannot be undone.')}
        confirmLabel={t('inbox.note.delete', 'Delete')}
        pendingLabel={t('inbox.note.deleting', 'Deleting…')}
        destructive
        write={remove}
        fallbackFocus={() => editButton.current}
        onConfirm={() =>
          void remove.submit({}).then((saved) => {
            if (!saved) return;
            setDeleting(false);
            onGone();
          })
        }
      />
    </li>
  );
}

export interface Suggestion {
  id: string;
  label: string;
  /** a second line (a quick reply's text; a long text is cut by the line itself) */
  hint?: string;
}

/**
 * The list "@" and "/" open under the message box. The box keeps the focus and owns the keys;
 * this is its listbox: options by id, the active one named by the box's aria-activedescendant and kept in view. Pressing an
 * option (mouse or touch) picks it without taking the focus from the box.
 */
export function SuggestList({
  listId,
  label,
  options,
  active,
  empty,
  onPick,
  optionId,
}: {
  listId: string;
  label: string;
  options: readonly Suggestion[];
  active: number;
  /** said when nothing matches; null draws nothing at all */
  empty: string | null;
  onPick: (index: number) => void;
  optionId: (index: number) => string;
}) {
  // the arrow keys move the active option: it scrolls into view inside the list (never the page)
  // biome-ignore lint/correctness/useExhaustiveDependencies: only the active option's place matters
  useEffect(() => {
    document.getElementById(optionId(active))?.scrollIntoView({ block: 'nearest' });
  }, [active, options.length]);
  if (options.length === 0)
    return empty ? (
      <p role="status" className="px-3 py-2 text-[length:var(--text-sm)] text-[color:var(--color-muted)]">
        {empty}
      </p>
    ) : null;
  return (
    <div
      id={listId}
      role="listbox"
      tabIndex={-1}
      aria-label={label}
      className="max-h-48 overflow-y-auto border-b border-[var(--color-line)] py-1"
    >
      {options.map((o, i) => (
        // the keys belong to the box; a press picks without taking the focus from it
        <div
          key={o.id}
          id={optionId(i)}
          role="option"
          tabIndex={-1}
          aria-selected={i === active}
          onMouseDown={(e) => e.preventDefault()}
          onKeyDown={() => {}}
          onClick={() => onPick(i)}
          className={cn(
            'flex cursor-pointer flex-col px-3 py-1.5 text-[length:var(--text-sm)] text-[color:var(--color-ink)]',
            i === active
              ? 'bg-[color-mix(in_srgb,var(--color-accent)_14%,var(--color-surface))] font-medium'
              : 'hover:bg-[var(--color-canvas)]',
          )}
        >
          <span dir="auto" className="truncate">
            {o.label}
          </span>
          {o.hint ? (
            <span
              dir="auto"
              className="truncate text-[length:var(--text-xs)] text-[color:var(--color-muted)]"
            >
              {o.hint}
            </span>
          ) : null}
        </div>
      ))}
    </div>
  );
}
