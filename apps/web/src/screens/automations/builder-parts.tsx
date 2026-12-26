// Small parts of the builder page (M16-08d): the question dialogs that ask first, the start card, the list of what is not
// complete, and the notice for a version conflict. They hold no state of the automation: the page passes everything in.
import { AlertTriangle, Info, RefreshCw } from 'lucide-react';
import { type ReactNode, useEffect, useId, useRef } from 'react';
import { useFormErrors as useErrors, type useFormErrors } from '@/components/patterns/form-pattern';
import { Banner, type Tone } from '@/components/patterns/states';
import { Button } from '@/components/ui/button';
import { Icon } from '@/components/ui/icon';
import { ConfirmDialog } from '@/records/confirm-dialog';
import { SelectField } from '@/records/form-fields';
import { t } from '@/records/t';
import type { Lookups } from './lookups';
import { changedFieldOf, type EditorDoc, setChangedField } from './model';
import type { ListedMistake } from './notes';
import { startWords, triggerWord } from './words';

/** A write that never fails and never waits: what a question dialog needs when its answer is only a click on the page. */
export function useQuietWrite(pending = false, message: string | null = null) {
  const errors: ReturnType<typeof useFormErrors> = useErrors();
  return {
    pending,
    message,
    failures: 0,
    locked: false,
    conflict: false,
    reloading: false,
    errors,
  };
}

export type ConflictKind = 'stale' | 'required';

/** The words of a refused save because the version was not the newest one. Who: someone else, or the same person in another window. */
export function conflictWords(kind: ConflictKind): { title: string; body: string } {
  return kind === 'stale'
    ? {
        title: t('builder.conflict.title', 'Someone else saved this automation'),
        body: t(
          'builder.conflict.body',
          'Another person, or you in another window, saved it, renamed it or published it after you opened it. Your changes are still here and nothing was lost.',
        ),
      }
    : {
        title: t('builder.conflict.requiredTitle', 'This page cannot tell which version it started from'),
        body: t(
          'builder.conflict.requiredBody',
          'The version it started from was not kept, so it cannot tell whether someone else saved in the meantime. Your changes are still here.',
        ),
      };
}

export function ConflictNotice({
  kind,
  busy,
  onLoad,
  onKeep,
}: {
  kind: ConflictKind;
  busy: boolean;
  onLoad: () => void;
  onKeep: () => void;
}) {
  const ref = useRef<HTMLDivElement>(null);
  useEffect(() => ref.current?.focus(), []);
  const words = conflictWords(kind);
  return (
    <div ref={ref} tabIndex={-1} className="outline-none" data-conflict={kind}>
      <Banner
        tone="warning"
        icon={AlertTriangle}
        iconName="AlertTriangle"
        role="alert"
        state="conflict"
        className={BOX}
      >
        <p className="font-medium text-[var(--color-ink)]">{words.title}</p>
        <p className="text-[var(--color-muted)]">{words.body}</p>
        <div className="mt-2 flex flex-wrap gap-2">
          <Button size="sm" variant="outline" isDisabled={busy} onPress={onLoad}>
            <Icon icon={RefreshCw} name="RefreshCw" className="size-4" />
            {t('builder.conflict.load', 'Load the newest version')}
          </Button>
          <Button size="sm" isDisabled={busy} onPress={onKeep}>
            {t('builder.conflict.keep', 'Keep my work and save over it')}
          </Button>
        </div>
      </Banner>
    </div>
  );
}

/** The box a notice of the builder is drawn in: the shared banner, as a panel with a full border. */
export const BOX = 'rounded-[var(--radius-panel)] border p-3 text-[length:var(--text-sm)]';

/** A line that says something quietly, in the shared banner: not read out, no alert. */
export function Notice({
  tone = 'info',
  children,
  state,
}: {
  tone?: Tone;
  children: ReactNode;
  state: string;
}) {
  return (
    <Banner tone={tone} icon={Info} iconName="Info" role="status" state={state} className={BOX}>
      {children}
    </Banner>
  );
}

/** The start card: what starts the automation, and the one field it may wait for when the start is "a field changed". */
export function StartCard({
  doc,
  trigger,
  allowChained,
  lookups,
  readOnly,
  onChange,
}: {
  doc: EditorDoc;
  trigger: string;
  allowChained: boolean;
  lookups: Lookups;
  readOnly: boolean;
  onChange: (doc: EditorDoc) => void;
}) {
  const fieldChange = trigger.endsWith('.field_changed');
  const changed = changedFieldOf(doc);
  const ANY = '__any__';
  const options = lookups.conditionFields
    .filter((f) => f.entity_type === lookups.entity && f.id.includes('.cf_'))
    .map((f) => ({ id: f.id, label: f.label }));
  if (changed && !options.some((o) => o.id === changed))
    options.unshift({ id: changed, label: t('builder.condition.gone', 'A field that is gone') });
  return (
    <section
      aria-labelledby="start-title"
      className="flex flex-wrap items-center gap-x-4 gap-y-2 rounded-[var(--radius-panel)] border border-[var(--color-line)] bg-[var(--color-surface)] px-4 py-3"
    >
      <h2 id="start-title" className="text-[length:var(--text-sm)] font-medium text-[var(--color-muted)]">
        {startWords()}
      </h2>
      <p className="min-w-0 break-words font-medium text-[var(--color-ink)]">{triggerWord(trigger)}</p>
      <p className="text-[length:var(--text-sm)] text-[var(--color-muted)]">
        {allowChained
          ? t('builder.start.chainedYes', 'It may also be started by another automation.')
          : t('builder.start.chainedNo', 'It is not started by another automation.')}
      </p>
      {fieldChange ? (
        <div className="w-full max-w-md">
          <SelectField
            name="trigger_filter"
            label={t('builder.start.field', 'Only when this field changes')}
            value={changed ?? ANY}
            isDisabled={readOnly}
            options={[{ id: ANY, label: t('builder.start.anyField', 'Any field') }, ...options]}
            onChange={(v) => onChange(setChangedField(doc, v === ANY ? null : v))}
          />
        </div>
      ) : null}
    </section>
  );
}

/**
 * What is not complete or was refused, in the order of the page; each line takes the person to its row. It stays on the page, so
 * it is not an alert: the page says the number once (the announcer) and moves the focus to this heading after a failed save.
 */
export function MistakeList({
  items,
  onGo,
  headingRef,
}: {
  items: readonly ListedMistake[];
  onGo: (item: ListedMistake) => void;
  headingRef: React.Ref<HTMLHeadingElement>;
}) {
  const id = useId();
  if (items.length === 0) return null;
  return (
    <section
      aria-labelledby={id}
      data-mistakes=""
      className="rounded-[var(--radius-panel)] border border-[var(--color-danger)] bg-[color-mix(in_srgb,var(--color-danger)_6%,transparent)] p-3"
    >
      <h2
        id={id}
        ref={headingRef}
        tabIndex={-1}
        className="text-[length:var(--text-sm)] font-medium text-[var(--color-ink)] outline-none"
      >
        {t('builder.mistakes.title', 'Not complete yet')}
      </h2>
      <ul className="mt-1 flex flex-col gap-1 text-[length:var(--text-sm)]">
        {items.map((m) => (
          <li key={`${m.setupId}-${m.rowId}-${m.text}`}>
            {m.setupId === null ? (
              m.text
            ) : (
              <button
                type="button"
                onClick={() => onGo(m)}
                className="rounded-[var(--radius-control)] text-start text-[var(--color-danger)] underline underline-offset-2 outline-none focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-[color:var(--color-focus)]"
              >
                {m.text}
              </button>
            )}
          </li>
        ))}
      </ul>
    </section>
  );
}

/** One question the page asks before it goes on (leave, remove a Setup, save over, load the newest). */
export function Question({
  open,
  onClose,
  title,
  description,
  confirmLabel,
  cancelLabel,
  pendingLabel,
  onConfirm,
  destructive = true,
  pending = false,
  children,
}: {
  open: boolean;
  onClose: () => void;
  title: string;
  description?: string;
  confirmLabel: string;
  cancelLabel?: string;
  pendingLabel?: string;
  onConfirm: () => void;
  destructive?: boolean;
  pending?: boolean;
  children?: ReactNode;
}) {
  const write = useQuietWrite(pending);
  return (
    <ConfirmDialog
      open={open}
      onClose={onClose}
      title={title}
      {...(description ? { description } : {})}
      confirmLabel={confirmLabel}
      pendingLabel={pendingLabel ?? confirmLabel}
      {...(cancelLabel ? { cancelLabel } : {})}
      destructive={destructive}
      write={write}
      onConfirm={onConfirm}
    >
      {children}
    </ConfirmDialog>
  );
}
