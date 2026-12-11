// The search box in the top bar (M8-10): find a Contact by name or phone from any screen and open the record.
// POST /v1/search with `entity_type: contact` through the shared hook (screens/calendar/contact-search.ts), so the
// debounce (250 ms), the abort of an older request and the dropping of an older answer are the same as in the Add
// person dialog.
//
// Privacy (PADR-053, PADR-070 section 7): what is typed travels in the request body only. It is never in the address,
// the page title, browser storage, a query key or a log: the answer lives in this component's state (no TanStack Query,
// no history), and it is emptied on logout, a tenant switch and lock-and-switch (registerClearable) and after a record
// is opened. The input asks the browser not to keep a form history either (autocomplete off), and it is not in a
// <form>, so Enter can never become a `?q=` address.
//
// Semantics: the WAI-ARIA "combobox with listbox popup" (list autocomplete, the server filters): focus stays in the
// input; ArrowDown/ArrowUp move through the results (aria-activedescendant), Enter opens the highlighted Contact,
// Escape closes the list (a second Escape clears the box), Home/End move the text cursor as in any field.
//
// Why not React Aria's ComboBox like the other pickers: it adds 11 kB (gzip) to the app and the JavaScript budget (420
// kB) has no room for it (apps/web/package.json, size-limit); this file is the plain pattern in about 2 kB. This chunk
// is loaded on its own after the first screen (top-bar.tsx).
//
// States: idle (nothing typed), too short, searching, results (with a note when more match), no match, forbidden (403),
// refused, offline, and failed (Enter tries again). One polite status line says where the search is; the message in
// the list is the same words, shown for the eyes only.
import { Search } from 'lucide-react';
import { type KeyboardEvent, useEffect, useId, useMemo, useRef, useState, useSyncExternalStore } from 'react';
import { useNavigate } from 'react-router';
import { registerClearable } from '@/api/clear';
import { ApiError, isForbidden, isIpBlocked, problemMessage } from '@/api/errors';
import { Icon } from '@/components/ui/icon';
import { Spinner } from '@/components/ui/spinner';
import { cn } from '@/lib/utils';
import { entityLabel } from '@/nav/labels';
import { recordPath } from '@/nav/paths';
import { detailOf, type Found, someone, titleOf } from '@/records/found-text';
import { lower, num, t } from '@/records/t';
import { useContactSearch } from '@/screens/calendar/contact-search';
import { classify, MIN_NAME, MIN_PHONE_DIGITS } from '@/screens/calendar/search-term';

/** Rows shown in the list; more matches are said in one line (the API pages 50 at most). */
const ROWS = 10;
/** The API's longest name search (SearchRequest.name). */
const SEARCH_MAX = 200;
const DEBOUNCE_MS = 250;

const subscribeOnline = (notify: () => void) => {
  window.addEventListener('online', notify);
  window.addEventListener('offline', notify);
  return () => {
    window.removeEventListener('online', notify);
    window.removeEventListener('offline', notify);
  };
};
const isOnline = () => navigator.onLine;

type Shown =
  | { kind: 'none' }
  | { kind: 'message'; text: string; busy?: boolean }
  | { kind: 'rows'; rows: Found[]; more: boolean };

const selectable = (r: Found) => titleOf(r) !== null;
const NO_ROWS: Found[] = [];

export default function ContactSearchBox() {
  const navigate = useNavigate();
  const online = useSyncExternalStore(subscribeOnline, isOnline, () => true);
  const [text, setText] = useState('');
  const [open, setOpen] = useState(false);
  const [active, setActive] = useState(-1);
  const listId = useId();
  const root = useRef<HTMLDivElement>(null);
  const contacts = lower(entityLabel('contact'));

  // logout, a tenant switch and lock-and-switch forget what was typed (and so what was found)
  useEffect(
    () =>
      registerClearable(() => {
        setText('');
        setOpen(false);
        setActive(-1);
      }),
    [],
  );

  const typed = useMemo(() => classify(text), [text]);
  const search = useContactSearch(typed, DEBOUNCE_MS, ROWS);
  const found = search.state;

  const shown = useMemo<Shown>(() => {
    if (typed.kind === 'empty') return { kind: 'none' };
    if (typed.kind === 'short')
      return {
        kind: 'message',
        text:
          typed.of === 'name'
            ? t('search.box.shortName', 'Type at least {count} characters of the name.', {
                count: num(MIN_NAME),
              })
            : t('search.box.shortPhone', 'Type at least {count} digits of the phone number.', {
                count: num(MIN_PHONE_DIGITS),
              }),
      };
    if (!online)
      return {
        kind: 'message',
        text: t('search.box.offline', 'You are offline. Search needs a connection.'),
      };
    if (found.phase === 'error') {
      const e = found.error;
      if (e instanceof ApiError && isIpBlocked(e)) return { kind: 'message', text: problemMessage(e) };
      if (e instanceof ApiError && isForbidden(e))
        return {
          kind: 'message',
          text: t('search.box.forbidden', 'You do not have access to search {contacts}.', { contacts }),
        };
      return {
        kind: 'message',
        text: t('search.box.failed', 'Search is not working right now. Press Enter to try again.'),
      };
    }
    if (found.phase !== 'ready' || found.stale)
      return { kind: 'message', text: t('search.box.searching', 'Searching…'), busy: true };
    if (found.rows.length === 0)
      return {
        kind: 'message',
        text: t('search.box.noMatch', 'No match. Check the spelling or try a phone number.'),
      };
    return { kind: 'rows', rows: found.rows, more: found.next !== null };
  }, [typed, online, found, contacts]);

  const rows = shown.kind === 'rows' ? shown.rows : NO_ROWS;
  const listed = open && shown.kind === 'rows';
  const showPanel = open && shown.kind !== 'none';

  // a new set of results starts with nothing highlighted
  // biome-ignore lint/correctness/useExhaustiveDependencies: `rows` identity is the answer; a new answer resets the highlight
  useEffect(() => setActive(-1), [rows]);

  const moreHint = t(
    'search.box.moreHint',
    'More people match. Type more of the name or phone to narrow the list.',
  );
  // one polite line says where the search is (the list itself is read out through the highlighted option)
  let status = '';
  if (shown.kind === 'message') status = shown.text;
  else if (shown.kind === 'rows')
    status = shown.more
      ? moreHint
      : t('search.box.found', '{count} found', { count: num(shown.rows.length) });

  const optionId = (i: number) => `${listId}-${i}`;
  useEffect(() => {
    if (active >= 0) document.getElementById(`${listId}-${active}`)?.scrollIntoView({ block: 'nearest' });
  }, [active, listId]);

  const choose = (r: Found | undefined) => {
    if (!r || !selectable(r)) return;
    setText('');
    setOpen(false);
    setActive(-1);
    navigate(recordPath('contact', r.id));
  };

  /** The next row a person can pick, from `from` in `step` direction, going round. */
  const move = (from: number, step: 1 | -1): number => {
    const n = rows.length;
    for (let k = 1; k <= n; k++) {
      const i = (((from + step * k) % n) + n) % n;
      const row = rows[i];
      if (row && selectable(row)) return i;
    }
    return -1;
  };

  const onKeyDown = (e: KeyboardEvent<HTMLInputElement>) => {
    switch (e.key) {
      case 'ArrowDown':
      case 'ArrowUp':
        if (shown.kind === 'none') return;
        e.preventDefault();
        // a closed list opens on the first (ArrowDown) or last (ArrowUp) row, as in the WAI-ARIA pattern
        if (!open) setOpen(true);
        if (rows.length > 0)
          setActive(move(active === -1 && e.key === 'ArrowUp' ? 0 : active, e.key === 'ArrowDown' ? 1 : -1));
        return;
      case 'Enter':
        e.preventDefault(); // never a form submit, never an address
        if (listed && active >= 0) choose(rows[active]);
        // a failed search is tried again (no row is highlighted then)
        else if (found.phase === 'error' && typed.kind === 'term') {
          setOpen(true);
          search.retry();
        }
        return;
      case 'Escape':
        if (open) {
          e.preventDefault();
          setOpen(false);
          setActive(-1);
        } else if (text !== '') {
          e.preventDefault();
          setText('');
        }
        return;
    }
  };

  return (
    // biome-ignore lint/a11y/noStaticElementInteractions: a wrapper that only sees the focus leaving its input and list (blur bubbles up to it); it is not itself a control
    <div
      ref={root}
      role="presentation"
      className="relative min-w-0 flex-1 sm:max-w-md"
      onBlur={(e) => {
        // focus left the box (and its list): close it
        if (!root.current?.contains(e.relatedTarget)) {
          setOpen(false);
          setActive(-1);
        }
      }}
    >
      <Icon
        icon={Search}
        name="Search"
        className="pointer-events-none absolute inset-y-0 start-2.5 my-auto size-3.5 text-[color:var(--color-muted)]"
      />
      <input
        type="text"
        role="combobox"
        aria-label={t('search.box.label', 'Search {contacts}', { contacts })}
        aria-autocomplete="list"
        aria-expanded={listed}
        aria-controls={listed ? listId : undefined}
        aria-activedescendant={listed && active >= 0 ? optionId(active) : undefined}
        placeholder={t('search.box.placeholder', 'Name or phone')}
        autoComplete="off"
        autoCapitalize="off"
        autoCorrect="off"
        spellCheck={false}
        enterKeyHint="search"
        maxLength={SEARCH_MAX}
        value={text}
        onChange={(e) => {
          setText(e.target.value.slice(0, SEARCH_MAX));
          setOpen(true);
        }}
        onFocus={() => setOpen(true)}
        onKeyDown={onKeyDown}
        className="h-8 w-full rounded-[var(--radius-control)] border border-[color:var(--color-control-border)] bg-[var(--color-canvas)] ps-8 pe-3 text-[length:var(--text-sm)] text-[color:var(--color-ink)] outline-none transition-colors duration-[var(--duration-fast)] placeholder:text-[color:var(--color-muted)] hover:border-[color:var(--color-ink)] focus:border-[color:var(--color-accent)] focus-visible:outline-2 focus-visible:outline-offset-[-1px] focus-visible:outline-[color:var(--color-focus)]"
      />
      {showPanel ? (
        // a pointer press must not take the focus from the input (the list closes when focus leaves)
        // biome-ignore lint/a11y/noStaticElementInteractions: a presentational frame; the controls are the input and the options
        <div
          role="presentation"
          onMouseDown={(e) => e.preventDefault()}
          className="absolute start-0 top-full z-50 mt-1 w-[min(24rem,calc(100vw-2rem))] overflow-hidden rounded-[var(--radius-panel)] border border-[color:var(--color-line)] bg-[var(--color-surface)] shadow-[var(--shadow-float)]"
        >
          {shown.kind === 'message' ? (
            <div
              aria-hidden="true"
              className="flex items-center gap-2 px-3 py-2.5 text-[length:var(--text-sm)] text-[color:var(--color-muted)]"
            >
              {shown.busy ? <Spinner decorative size="sm" /> : null}
              <span>{shown.text}</span>
            </div>
          ) : (
            <>
              <div
                role="listbox"
                id={listId}
                aria-label={t('search.box.list', '{contacts} found', { contacts })}
                className="max-h-72 overflow-y-auto p-1"
              >
                {rows.map((r, i) => {
                  const title = titleOf(r);
                  const second = r.name ? detailOf(r) : '';
                  const on = i === active;
                  return (
                    // biome-ignore lint/a11y/useKeyWithClickEvents: the keyboard path is the input's own (arrows and Enter)
                    <div
                      key={r.id}
                      id={optionId(i)}
                      role="option"
                      tabIndex={-1}
                      aria-selected={on}
                      aria-disabled={title === null || undefined}
                      onClick={() => choose(r)}
                      onMouseMove={() => title !== null && !on && setActive(i)}
                      className={cn(
                        'flex min-h-8 cursor-default flex-col justify-center rounded-[var(--radius-control)] px-2 py-1.5 text-[color:var(--color-ink)]',
                        on && 'bg-[var(--color-accent)] text-[color:var(--color-on-accent)]',
                        title === null && 'opacity-50',
                      )}
                    >
                      <span className="break-words text-[length:var(--text-sm)] font-medium">
                        <bdi>{title ?? someone()}</bdi>
                      </span>
                      {second ? (
                        <span
                          className={cn(
                            'text-[length:var(--text-xs)]',
                            !on && 'text-[color:var(--color-muted)]',
                          )}
                        >
                          <bdi>{second}</bdi>
                        </span>
                      ) : null}
                    </div>
                  );
                })}
              </div>
              {shown.kind === 'rows' && shown.more ? (
                <p
                  aria-hidden="true"
                  className="border-t border-[color:var(--color-line)] px-3 py-2 text-[length:var(--text-xs)] text-[color:var(--color-muted)]"
                >
                  {moreHint}
                </p>
              ) : null}
            </>
          )}
        </div>
      ) : null}
      <p role="status" className="sr-only">
        {status}
      </p>
    </div>
  );
}
