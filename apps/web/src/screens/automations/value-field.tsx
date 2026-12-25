// A value of a step with two ways to give it (M16-08d): "Type a value", or "Use a value from the lead" (a path such as
// {{lead.utm_params.gclid}}). The path can be picked from a list with a search, or typed by hand; typing the two opening
// braces opens the same list. What is typed is kept as typed (a half-typed path is never thrown away); the row says what
// is wrong with it. The list comes from `GET /v1/workflow-action-fields`; a path it does not know only gets a warning from
// the server's check, and can still be saved.
import { Search } from 'lucide-react';
import { type KeyboardEvent, type ReactNode, useEffect, useId, useRef, useState } from 'react';
import { Button } from '@/components/ui/button';
import {
  Command,
  CommandEmpty,
  CommandGroup,
  CommandInput,
  CommandItem,
  CommandList,
} from '@/components/ui/command';
import { Field } from '@/components/ui/field';
import { Icon } from '@/components/ui/icon';
import { Input } from '@/components/ui/input';
import { Popover, PopoverTrigger } from '@/components/ui/popover';
import { SegmentedControl, SegmentedItem } from '@/components/ui/segmented-control';
import { cn } from '@/lib/utils';
import { afterPointer } from './entry';
import type { ValueMode } from './model';
import {
  groupPaths,
  insertPath,
  OPEN,
  openPathQuery,
  type PathEntry,
  type PathReadError,
  textToPath,
} from './paths';
import { pathErrorWords, pathFieldWords, pathGroupWords, valueModeWords } from './words';

export function PathPicker({
  paths,
  onPick,
  isDisabled,
  open,
  onOpenChange,
  initialQuery = '',
}: {
  paths: readonly PathEntry[];
  onPick: (stored: string) => void;
  isDisabled?: boolean;
  open: boolean;
  onOpenChange: (open: boolean) => void;
  initialQuery?: string;
}) {
  const [query, setQuery] = useState(initialQuery);
  // each time the list opens, its search starts with what was typed
  useEffect(() => {
    if (open) setQuery(initialQuery);
  }, [open, initialQuery]);
  const groups = groupPaths(paths, query);
  return (
    <PopoverTrigger isOpen={open} onOpenChange={onOpenChange}>
      <Button variant="outline" size="sm" isDisabled={isDisabled}>
        <Icon icon={Search} name="Search" className="size-4" />
        {valueModeWords.pickerButton()}
      </Button>
      <Popover placement="bottom start" className="w-[min(92vw,26rem)]">
        <Command
          className="border-0"
          inputValue={query}
          onInputChange={setQuery}
          filter={() => true /* the groups are already filtered by `groupPaths` */}
        >
          <CommandInput
            aria-label={valueModeWords.searchPlaceholder()}
            placeholder={valueModeWords.searchPlaceholder()}
          />
          <CommandList
            aria-label={valueModeWords.pickerButton()}
            onAction={(key) => {
              onPick(String(key));
              onOpenChange(false);
            }}
            renderEmptyState={() => <CommandEmpty>{pathFieldWords.nothingFound()}</CommandEmpty>}
          >
            {groups.map((g) => (
              <CommandGroup key={g.group} heading={pathGroupWords(g.group)}>
                {g.paths.map((p) => (
                  <CommandItem key={p.path} id={p.path} textValue={`${p.label} ${p.path}`}>
                    <span className="flex min-w-0 flex-col">
                      <span className="truncate">{p.label}</span>
                      <span className="truncate font-mono text-[length:var(--text-xs)] opacity-80">
                        {p.path}
                      </span>
                    </span>
                  </CommandItem>
                ))}
              </CommandGroup>
            ))}
          </CommandList>
        </Command>
      </Popover>
    </PopoverTrigger>
  );
}

/**
 * The path field with its suggestions, typed by hand or picked. The list opens only when the person types the second opening
 * brace, or presses the down arrow inside an open pair; the focus never leaves the field (the field is a combobox: the arrow
 * keys move through the list, Enter takes one, Escape closes it). Typing goes on as before: the list follows what is typed
 * after the braces and closes when the pair is closed. A path typed completely by hand needs no list at all.
 */
function PathInput({
  name,
  value,
  onChange,
  paths,
  disabled,
  extraError,
  attempts,
}: {
  name: string;
  value: string;
  onChange: (text: string) => void;
  paths: readonly PathEntry[];
  disabled: boolean;
  extraError?: string | undefined;
  attempts: number;
}) {
  const inputRef = useRef<HTMLInputElement>(null);
  const listId = useId();
  const [open, setOpen] = useState(false);
  const [active, setActive] = useState(-1);
  const [caret, setCaret] = useState(value.length);
  const [blurred, setBlurred] = useState(false);
  const opened = openPathQuery(value, caret);
  const query = opened?.query ?? '';
  const flat = groupPaths(paths, query).flatMap((g) => g.paths);
  const showing = open && opened !== null;
  const reading = value.trim() === '' ? null : textToPath(value);
  const problem: PathReadError | null = reading && !reading.ok ? reading.reason : null;
  // an empty field is the row's own "choose a value"; a text that is not a path is said once the person leaves the field
  // said once the person has left the field or tried to save; it then stays while they are back in it and follows the typing
  const shown = (blurred || attempts > 0) && problem !== null;
  const optionId = (i: number) => `${listId}-${i}`;

  const pick = (stored: string) => {
    const at = inputRef.current?.selectionStart ?? caret;
    const next = insertPath(value, at, stored);
    onChange(next.text);
    setOpen(false);
    setActive(-1);
    setCaret(next.caret);
    requestAnimationFrame(() => {
      inputRef.current?.focus();
      inputRef.current?.setSelectionRange(next.caret, next.caret);
    });
  };
  const keys = (e: KeyboardEvent<HTMLInputElement>) => {
    if (e.key === 'ArrowDown') {
      if (!showing) {
        if (openPathQuery(value, inputRef.current?.selectionStart ?? caret)) {
          e.preventDefault();
          setOpen(true);
          setActive(0);
        }
        return;
      }
      e.preventDefault();
      setActive((i) => Math.min(flat.length - 1, i + 1));
    } else if (e.key === 'ArrowUp' && showing) {
      e.preventDefault();
      setActive((i) => Math.max(0, i - 1));
    } else if (e.key === 'Enter' && showing && active >= 0 && flat[active]) {
      e.preventDefault();
      pick(flat[active].path);
    } else if (e.key === 'Escape' && showing) {
      e.preventDefault();
      e.stopPropagation();
      setOpen(false);
      setActive(-1);
    }
  };
  let index = -1;
  return (
    <div className="relative">
      <Field
        label={pathFieldWords.label()}
        description={pathFieldWords.help()}
        errorMessage={shown && problem ? pathErrorWords(problem) : extraError}
        isInvalid={shown || Boolean(extraError)}
        value={value}
        isDisabled={disabled}
        name={`${name}.path`}
        onChange={(text) => {
          const at = inputRef.current?.selectionStart ?? text.length;
          setCaret(at);
          // the list opens on the key that completes the opening braces, never on any other change
          const completed = text.length === value.length + 1 && text.slice(at - OPEN.length, at) === OPEN;
          onChange(text);
          if (completed) {
            setOpen(true);
            setActive(-1);
          }
        }}
        onBlur={() => {
          setOpen(false);
          // the sentence appears after a press elsewhere is over, so it cannot move what is being pressed
          afterPointer(() => setBlurred(true));
        }}
      >
        <Input
          ref={inputRef}
          dir="ltr"
          spellCheck={false}
          autoCapitalize="none"
          autoComplete="off"
          className="font-mono"
          role="combobox"
          aria-autocomplete="list"
          aria-expanded={showing}
          aria-controls={showing ? listId : undefined}
          aria-activedescendant={showing && active >= 0 ? optionId(active) : undefined}
          onKeyDown={keys}
          onKeyUp={(e) => {
            if (e.key.startsWith('Arrow') || e.key === 'Home' || e.key === 'End')
              setCaret(e.currentTarget.selectionStart ?? caret);
          }}
          onClick={(e) => setCaret(e.currentTarget.selectionStart ?? caret)}
        />
      </Field>
      {showing ? (
        <div
          id={listId}
          role="listbox"
          aria-label={valueModeWords.searchPlaceholder()}
          className="absolute inset-x-0 z-20 mt-1 max-h-60 overflow-y-auto rounded-[var(--radius-panel)] border border-[var(--color-line)] bg-[var(--color-surface)] p-1 shadow-[var(--shadow-elevated)]"
        >
          {flat.length === 0 ? (
            <p className="px-2 py-3 text-center text-[length:var(--text-sm)] text-[var(--color-muted)]">
              {pathFieldWords.nothingFound()}
            </p>
          ) : (
            groupPaths(paths, query).map((g) => (
              // a listbox holds options and groups only: a fieldset would not be one
              // biome-ignore lint/a11y/useSemanticElements: ARIA listbox structure
              <div key={g.group} role="group" aria-labelledby={`${listId}-${g.group}`}>
                <div
                  id={`${listId}-${g.group}`}
                  role="presentation"
                  className="px-2 py-1 text-[length:var(--text-xs)] font-medium text-[var(--color-muted)]"
                >
                  {pathGroupWords(g.group)}
                </div>
                {g.paths.map((p) => {
                  index += 1;
                  const mine = index;
                  return (
                    // the list is for the pointer; the keyboard works in the field itself (combobox)
                    <div
                      key={p.path}
                      id={optionId(mine)}
                      role="option"
                      aria-selected={mine === active}
                      tabIndex={-1}
                      onMouseDown={(e) => {
                        // the field keeps the focus; the pick happens on press
                        e.preventDefault();
                        pick(p.path);
                      }}
                      className={cn(
                        'flex min-w-0 cursor-default flex-col rounded-[var(--radius-control)] px-2 py-1.5 text-[length:var(--text-sm)]',
                        mine === active
                          ? 'bg-[var(--color-accent)] text-[var(--color-on-accent)]'
                          : 'hover:bg-[var(--color-canvas)]',
                      )}
                    >
                      <span className="truncate">{p.label}</span>
                      <span className="truncate font-mono text-[length:var(--text-xs)] opacity-80">
                        {p.path}
                      </span>
                    </div>
                  );
                })}
              </div>
            ))
          )}
        </div>
      ) : null}
    </div>
  );
}

/** The value of a step: the typed control (`typed`, given by the caller because it depends on the field) or a path. */
export function ValueField({
  name,
  label,
  mode,
  canPath,
  onMode,
  typed,
  pathText,
  onPathText,
  paths,
  disabled,
  extraError,
  attempts = 0,
}: {
  /** a unique name for the controls of this row */
  name: string;
  label: string;
  mode: ValueMode;
  /** false: this value cannot take a path (a condition, a field of a kind a path never fits) and only the typed control shows */
  canPath: boolean;
  onMode: (mode: ValueMode) => void;
  typed: ReactNode;
  /** what the step holds as its path (braces included), or what was typed when it is not one yet */
  pathText: string;
  onPathText: (text: string) => void;
  paths: readonly PathEntry[];
  disabled?: boolean;
  extraError?: string | undefined;
  /** how many times the person tried to save: a path that is not one is said from the first try */
  attempts?: number;
}) {
  const [open, setOpen] = useState(false);
  const inputBox = useRef<HTMLDivElement>(null);
  const modeLabelId = useId();
  return (
    <div className="flex flex-col gap-2" ref={inputBox}>
      {canPath ? (
        // the button to pick stands up here, beside the choice of way: a message that appears under the field when the
        // person leaves it must not move the button away from the press that left it
        <div className="flex flex-wrap items-end justify-between gap-2">
          <div className="flex flex-col gap-1">
            <span
              id={modeLabelId}
              className="text-[length:var(--text-sm)] font-medium text-[var(--color-ink)]"
            >
              {label}
            </span>
            <SegmentedControl
              aria-labelledby={modeLabelId}
              className="h-auto w-full flex-wrap sm:w-fit"
              selectedKeys={[mode]}
              isDisabled={disabled ?? false}
              onSelectionChange={(keys) => {
                const next = [...keys][0];
                if (next === 'value' || next === 'path') onMode(next);
              }}
            >
              <SegmentedItem id="value" className="min-h-8 whitespace-normal py-1">
                {valueModeWords.value()}
              </SegmentedItem>
              <SegmentedItem id="path" className="min-h-8 whitespace-normal py-1">
                {valueModeWords.path()}
              </SegmentedItem>
            </SegmentedControl>
          </div>
          {mode === 'path' ? (
            <PathPicker
              paths={paths}
              open={open}
              onOpenChange={setOpen}
              isDisabled={disabled ?? false}
              initialQuery={openPathQuery(pathText, pathText.length)?.query ?? ''}
              onPick={(stored) => {
                // a path half typed is completed by the pick; from the button on an empty field it is the value
                const half = openPathQuery(pathText, pathText.length);
                onPathText(half ? insertPath(pathText, pathText.length, stored).text : stored);
                requestAnimationFrame(() =>
                  inputBox.current?.querySelector<HTMLInputElement>('input[role="combobox"]')?.focus(),
                );
              }}
            />
          ) : null}
        </div>
      ) : null}
      {mode === 'path' && canPath ? (
        <PathInput
          name={name}
          value={pathText}
          onChange={onPathText}
          paths={paths}
          disabled={disabled ?? false}
          extraError={extraError}
          attempts={attempts}
        />
      ) : (
        typed
      )}
    </div>
  );
}
