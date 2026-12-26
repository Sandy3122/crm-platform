// The shell of one row of the builder (M16-08d): a condition or a step. A number, a title, a one-line summary, the buttons
// that move and remove it, and the notes under it (what is missing, what the server refused, what it warns about).
// A row can be folded to one line; the open one stays open. It never holds a typed value of its own.
import {
  AlertCircle,
  AlertTriangle,
  ArrowDown,
  ArrowUp,
  ChevronDown,
  ChevronRight,
  CircleCheck,
  CircleX,
  EyeOff,
  Info,
  Trash2,
} from 'lucide-react';
import type { ReactNode } from 'react';
import { Button } from '@/components/ui/button';
import { Icon } from '@/components/ui/icon';
import { cn } from '@/lib/utils';
import { t } from '@/records/t';

export interface RowNote {
  /**
   * `error` stops a publish (or a save), `warning` and `note` never do. `fits`, `nofit` and `unseen` are what "Try it" found
   * (M16-08e); they never stop anything either.
   */
  tone: 'error' | 'warning' | 'note' | 'fits' | 'nofit' | 'unseen';
  text: string;
}

const TONE: Record<RowNote['tone'], string> = {
  error: 'text-[var(--color-danger)]',
  warning: 'text-[var(--color-ink)]',
  note: 'text-[var(--color-muted)]',
  fits: 'text-[var(--color-success)]',
  nofit: 'text-[var(--color-ink)]',
  unseen: 'text-[var(--color-muted)]',
};

/** A mistake, a warning and a note differ by their icon and a word before the sentence, never by colour alone. */
const KIND = {
  error: { icon: AlertCircle, name: 'AlertCircle', word: () => t('builder.note.error', 'Mistake:') },
  warning: { icon: AlertTriangle, name: 'AlertTriangle', word: () => t('builder.note.warning', 'Warning:') },
  note: { icon: Info, name: 'Info', word: () => t('builder.note.note', 'Note:') },
  fits: { icon: CircleCheck, name: 'CircleCheck', word: () => t('builder.note.fits', 'Fits:') },
  nofit: { icon: CircleX, name: 'CircleX', word: () => t('builder.note.nofit', 'Does not fit:') },
  unseen: { icon: EyeOff, name: 'EyeOff', word: () => t('builder.note.unseen', 'Not shown to you:') },
} as const;

/** The notes under a row, or at the top of the page. They are on the page to be read in place, not announced one by one. */
export function RowNotes({ notes, id }: { notes: readonly RowNote[]; id?: string }) {
  if (notes.length === 0) return null;
  return (
    <ul id={id} className="flex flex-col gap-1 text-[length:var(--text-sm)]">
      {notes.map((n) => {
        const kind = KIND[n.tone];
        return (
          <li key={`${n.tone}-${n.text}`} className={cn('flex items-start gap-1.5', TONE[n.tone])}>
            <Icon icon={kind.icon} name={kind.name} className="mt-0.5 size-4 shrink-0" />
            <span>
              <span className="font-medium">{kind.word()}</span> {n.text}
            </span>
          </li>
        );
      })}
    </ul>
  );
}

export function RowCard({
  rowId,
  position,
  total,
  title,
  summary,
  open,
  onToggle,
  onMove,
  onRemove,
  notes,
  readOnly,
  children,
  numbered = true,
}: {
  rowId: string;
  position: number;
  total: number;
  title: string;
  /** one line that says what the row does; shown when folded */
  summary: string;
  open: boolean;
  onToggle: () => void;
  onMove: (delta: -1 | 1) => void;
  onRemove: () => void;
  notes: readonly RowNote[];
  readOnly: boolean;
  children?: ReactNode;
  numbered?: boolean;
}) {
  const bodyId = `body-${rowId}`;
  const hasMistake = notes.some((n) => n.tone === 'error');
  return (
    <li
      id={`row-${rowId}`}
      data-row={rowId}
      className={cn(
        'flex flex-col gap-3 rounded-[var(--radius-panel)] border bg-[var(--color-surface)] p-3',
        hasMistake ? 'border-[var(--color-danger)]' : 'border-[var(--color-line)]',
      )}
    >
      <div className="flex items-start justify-between gap-2">
        <button
          type="button"
          aria-expanded={open}
          aria-controls={bodyId}
          onClick={onToggle}
          className="flex min-w-0 flex-1 items-start gap-2 rounded-[var(--radius-control)] p-1 text-start outline-none focus-visible:outline-2 focus-visible:outline-offset-1 focus-visible:outline-[color:var(--color-focus)]"
        >
          <Icon
            icon={open ? ChevronDown : ChevronRight}
            name={open ? 'ChevronDown' : 'ChevronRight'}
            className="mt-1 size-4 shrink-0 text-[var(--color-muted)]"
          />
          <span className="min-w-0">
            <span className="block text-[length:var(--text-xs)] text-[var(--color-muted)]">
              {numbered ? t('builder.row.number', '{n} of {total}', { n: position, total }) : null}
              {numbered ? ' · ' : null}
              {title}
            </span>
            <span className="block min-w-0 break-words text-[var(--color-ink)]">{summary}</span>
          </span>
        </button>
        {readOnly ? null : (
          <div className="flex shrink-0 items-center">
            <Button
              variant="ghost"
              size="sm"
              isDisabled={position <= 1}
              data-move={`up-${rowId}`}
              aria-label={t('builder.row.moveUp', 'Move {title}, number {n}, earlier', {
                title,
                n: position,
              })}
              onPress={() => onMove(-1)}
            >
              <Icon icon={ArrowUp} name="ArrowUp" className="size-4" />
            </Button>
            <Button
              variant="ghost"
              size="sm"
              isDisabled={position >= total}
              data-move={`down-${rowId}`}
              aria-label={t('builder.row.moveDown', 'Move {title}, number {n}, later', {
                title,
                n: position,
              })}
              onPress={() => onMove(1)}
            >
              <Icon icon={ArrowDown} name="ArrowDown" className="size-4" />
            </Button>
            <Button
              variant="ghost"
              size="sm"
              data-remove={rowId}
              aria-label={t('builder.row.remove', 'Remove {title}, number {n}', { title, n: position })}
              onPress={onRemove}
            >
              <Icon icon={Trash2} name="Trash2" className="size-4" />
            </Button>
          </div>
        )}
      </div>
      <div id={bodyId} hidden={!open} className="flex flex-col gap-3">
        {open ? children : null}
      </div>
      <RowNotes notes={notes} />
    </li>
  );
}
