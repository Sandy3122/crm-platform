// A typed value that is never changed under the person's hands (M16-08d). The control shows the text as it was typed while it is
// being edited; every change is read at once (`commit` returns what is wrong, or null) and only a text that reads cleanly reaches
// the automation. A text that does not read stays on the screen with a sentence beside it (after the person leaves the control
// or tries to save) and keeps the page from saving, so nothing typed is turned into another value or lost without a word.
//
// The text that does not read is kept in the provider under the name of its field (row id and field), not in the control: a row
// that is folded, or a tab that is left, takes its controls away, and the text and its error are still there when they come back.
// The page marks the folded row and the tab while one is kept.
import {
  createContext,
  type ReactNode,
  useCallback,
  useContext,
  useEffect,
  useMemo,
  useRef,
  useState,
} from 'react';
import { Field } from '@/components/ui/field';
import { Input } from '@/components/ui/input';

interface Kept {
  text: string;
  error: string;
}

interface EntryContextValue {
  get: (name: string) => Kept | undefined;
  /** keeps the text that does not read under its name, or forgets the name when `kept` is null */
  keep: (name: string, kept: Kept | null) => void;
  /** how many times the person tried to save or publish: an error shows from the first try */
  attempts: number;
}
const EntryContext = createContext<EntryContextValue | null>(null);

/** The row a kept name belongs to: names are `<row id>.<field>`. */
export const rowOfName = (name: string): string =>
  name.slice(0, name.indexOf('.') === -1 ? undefined : name.indexOf('.'));

/** Gathers the typed values that do not read; the page asks before it saves, and says which rows hold one. */
export function EntryProvider({
  attempts,
  rowIds,
  onChange,
  children,
}: {
  attempts: number;
  /** the rows that are still on the page: what was kept for a removed row is dropped */
  rowIds: ReadonlySet<string>;
  /** the names that hold text which does not read (changes only when the set does) */
  onChange: (bad: ReadonlySet<string>) => void;
  children: ReactNode;
}) {
  const kept = useRef(new Map<string, Kept>());
  const announce = useCallback(() => onChange(new Set(kept.current.keys())), [onChange]);
  const keep = useCallback(
    (name: string, value: Kept | null) => {
      const had = kept.current.get(name);
      if (value === null) {
        if (kept.current.delete(name)) announce();
        return;
      }
      kept.current.set(name, value);
      if (!had) announce();
    },
    [announce],
  );
  const get = useCallback((name: string) => kept.current.get(name), []);
  useEffect(() => {
    let changed = false;
    for (const name of [...kept.current.keys()])
      if (!rowIds.has(rowOfName(name))) {
        kept.current.delete(name);
        changed = true;
      }
    if (changed) announce();
  }, [rowIds, announce]);
  const value = useMemo(() => ({ get, keep, attempts }), [get, keep, attempts]);
  return <EntryContext.Provider value={value}>{children}</EntryContext.Provider>;
}

/** How many times the person has tried to save or publish: a text that does not read is said from the first try. */
export const useAttempts = (): number => useContext(EntryContext)?.attempts ?? 0;

/* ---- a message that waits for the pointer ---- */
let pointerIsDown = false;
let listening = false;
function listenForPointer() {
  if (listening || typeof window === 'undefined') return;
  listening = true;
  window.addEventListener(
    'pointerdown',
    () => {
      pointerIsDown = true;
    },
    true,
  );
  const up = () => {
    pointerIsDown = false;
  };
  window.addEventListener('pointerup', up, true);
  window.addEventListener('pointercancel', up, true);
}
/** How long a sentence waits for the click of a press (a press that never ends in a click: a drag, a cancel). */
const CLICK_WAIT_MS = 300;
/**
 * Runs `fn` now, or, when the pointer is down (the field was left by a press on something else), when that press has made its
 * click (caught first, once), or after a short while if no click comes: a sentence that appears under a field must not move the
 * button the person is pressing away from under their finger.
 */
export function afterPointer(fn: () => void) {
  listenForPointer();
  if (!pointerIsDown) {
    fn();
    return;
  }
  let done = false;
  const run = () => {
    if (done) return;
    done = true;
    clearTimeout(timer);
    window.removeEventListener('click', run, true);
    fn();
  };
  const timer = setTimeout(run, CLICK_WAIT_MS);
  window.addEventListener('click', run, { capture: true, once: true });
}

/**
 * Keeps the page from saving while text typed beside a button waits to be used (a name typed and not added): the same hold as a
 * text that does not read, so the save says so and the row is marked. `error` null lets it go.
 */
export function useHold(name: string, error: string | null) {
  const keep = useContext(EntryContext)?.keep;
  useEffect(() => {
    keep?.(name, error === null ? null : { text: '', error });
    return () => keep?.(name, null);
  }, [keep, name, error]);
}

export function useEntry({
  name,
  external,
  commit,
}: {
  /** `<row id>.<field>`: the name the text is kept under */
  name: string;
  /** the text of the value the automation holds now */
  external: string;
  /** reads the text: null when it reads cleanly (and has been handed on), else what is wrong, in words */
  commit: (text: string) => string | null;
}) {
  const ctx = useContext(EntryContext);
  const stored = ctx?.get(name);
  const [draft, setDraft] = useState<string | null>(stored?.text ?? null);
  const [error, setError] = useState<string | null>(stored?.error ?? null);
  // an error that was there when the control came back is shown at once: the person has been here before
  const [blurred, setBlurred] = useState(stored !== undefined);
  const commitRef = useRef(commit);
  commitRef.current = commit;
  const keep = ctx?.keep;
  const read = (text: string) => {
    const wrong = commitRef.current(text);
    setError(wrong);
    keep?.(name, wrong === null ? null : { text, error: wrong });
    return wrong;
  };
  // said once the person has left the field or tried to save; from then on it stays while they are back in the field, follows
  // what they type and goes when the text reads
  const shown = error !== null && (blurred || (ctx?.attempts ?? 0) > 0);
  return {
    text: draft ?? external,
    error: shown ? error : null,
    invalid: error !== null,
    onChange: (text: string) => {
      setDraft(text);
      read(text);
    },
    /** reads the text again with the current `commit` (the unit of a length changed) */
    revalidate: () => {
      const wrong = read(draft ?? external);
      if (wrong === null) setDraft(null);
    },
    /** keeps the text on the screen as it is now, before something else it depends on (a unit) changes */
    hold: () => setDraft(draft ?? external),
    onBlur: () => {
      afterPointer(() => setBlurred(true));
      // a text that read cleanly goes back to the form the automation holds ("1." is "1"); one that did not stays as typed
      if (error === null) setDraft(null);
    },
  };
}

/** A labelled text field on `useEntry`. */
export function EntryField({
  name,
  label,
  description,
  external,
  commit,
  disabled,
  inputMode,
  type,
  dir,
  className,
}: {
  name: string;
  label: string;
  description?: string;
  external: string;
  commit: (text: string) => string | null;
  disabled?: boolean;
  inputMode?: 'numeric' | 'decimal' | 'text';
  type?: string;
  dir?: 'ltr' | 'rtl';
  className?: string;
}) {
  const entry = useEntry({ name, external, commit });
  return (
    <Field
      name={name}
      label={label}
      {...(description ? { description } : {})}
      value={entry.text}
      isDisabled={disabled ?? false}
      isInvalid={entry.error !== null}
      {...(entry.error ? { errorMessage: entry.error } : {})}
      {...(inputMode ? { inputMode } : {})}
      {...(className ? { className } : {})}
      onChange={entry.onChange}
      onBlur={entry.onBlur}
    >
      <Input {...(type ? { type } : {})} {...(dir ? { dir } : {})} />
    </Field>
  );
}
