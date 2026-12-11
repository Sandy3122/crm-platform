// Settings > Data > Held records (M8-10; needs `retention_hold.view`). Finds Contacts under an open retention hold by
// name: POST /v1/search/held. The ordinary search never returns them. Every use is written to the audit trail by the
// server (the count only), so a search is sent when the person presses Enter or Search, never while typing.
//
// Privacy (PADR-053, PADR-070 section 7): the text is in this component's state and the request body only; not in the
// address, the title, browser storage, a query key or a log (no TanStack Query here). It is not in a <form>, so Enter
// can never become a `?q=` address. It is emptied on logout, a tenant switch and lock-and-switch (registerClearable).
//
// States: idle, too short, a phone (held search is by name), offline, searching, results with "Show more" (cursor
// paging), none, 403, 429 (with Retry-After), failure (with Try again).
import { Search, SearchX } from 'lucide-react';
import { type KeyboardEvent, useEffect, useId, useMemo, useState, useSyncExternalStore } from 'react';
import { Link } from 'react-router';
import { registerClearable } from '@/api/clear';
import { ApiError, isForbidden, isIpBlocked, problemMessage } from '@/api/errors';
import { ErrorState, LoadingState, NotPermittedState } from '@/components/patterns/states';
import { Button } from '@/components/ui/button';
import { Icon } from '@/components/ui/icon';
import { Input } from '@/components/ui/input';
import { entityLabel } from '@/nav/labels';
import { recordPath } from '@/nav/paths';
import { EmptyPlace } from '@/records/display';
import { detailOf, someone, titleOf } from '@/records/found-text';
import { textLink } from '@/records/link-style';
import { lower, num, t } from '@/records/t';
import { useContactSearch } from '@/screens/calendar/contact-search';
import { classify, MIN_NAME, type Typed } from '@/screens/calendar/search-term';
import { SettingsPage } from './frame';

const SEARCH_MAX = 200;
const NONE: Typed = { kind: 'empty' };

const subscribeOnline = (notify: () => void) => {
  window.addEventListener('online', notify);
  window.addEventListener('offline', notify);
  return () => {
    window.removeEventListener('online', notify);
    window.removeEventListener('offline', notify);
  };
};

type Note = null | 'short' | 'phone';

export function Component() {
  const online = useSyncExternalStore(
    subscribeOnline,
    () => navigator.onLine,
    () => true,
  );
  const [text, setText] = useState('');
  const [sent, setSent] = useState<Typed>(NONE);
  const [note, setNote] = useState<Note>(null);
  const contacts = lower(entityLabel('contact'));
  const search = useContactSearch(sent, 0, 50, true);
  const found = search.state;
  // a 429 keeps "Try again" off until its Retry-After has passed
  const limit =
    found.phase === 'error' && found.error instanceof ApiError && found.error.status === 429
      ? found.error
      : null;
  const [waiting, setWaiting] = useState(false);
  useEffect(() => {
    if (!limit) return setWaiting(false);
    setWaiting(true);
    const timer = setTimeout(() => setWaiting(false), (limit.retryAfter ?? 5) * 1000);
    return () => clearTimeout(timer);
  }, [limit]);
  const labelId = useId();

  useEffect(
    () =>
      registerClearable(() => {
        setText('');
        setSent(NONE);
        setNote(null);
      }),
    [],
  );

  const submit = () => {
    // one search at a time: a press while one is running does nothing (each search is an audit entry)
    if (sent.kind === 'term' && (found.phase === 'loading' || (found.phase === 'ready' && found.stale)))
      return;
    const typed = classify(text);
    if (typed.kind === 'empty') return;
    if (typed.kind === 'short') {
      setSent(NONE);
      return setNote('short');
    }
    if (typed.term.kind !== 'name') {
      setSent(NONE);
      return setNote('phone');
    }
    setNote(null);
    // the same text again is a new search (and a new audit entry): the hook only re-runs for a changed term
    if (sent.kind === 'term' && sent.term.value === typed.term.value) search.retry();
    else setSent(typed);
  };
  const onKeyDown = (e: KeyboardEvent<HTMLInputElement>) => {
    if (e.key !== 'Enter') return;
    e.preventDefault();
    submit();
  };

  const body = useMemo(() => {
    if (note === 'short')
      return (
        <Message>
          {t('settings.held.short', 'Type at least {count} characters of the name.', {
            count: num(MIN_NAME),
          })}
        </Message>
      );
    if (note === 'phone')
      return (
        <Message>
          {t(
            'settings.held.phone',
            'Held {contacts} are searched by name. Type a name, not a phone number.',
            {
              contacts,
            },
          )}
        </Message>
      );
    if (sent.kind !== 'term') {
      return (
        <EmptyPlace
          icon={Search}
          iconName="Search"
          title={t('settings.held.idle.title', 'Search held {contacts}', { contacts })}
          description={t('settings.held.idle.description', 'Type a name and press Enter.')}
        />
      );
    }
    if (!online && found.phase !== 'ready')
      return <Message>{t('settings.held.offline', 'You are offline. Search needs a connection.')}</Message>;
    if (found.phase === 'error') {
      const e = found.error;
      if (e instanceof ApiError && isForbidden(e)) return <NotPermittedState />;
      if (e instanceof ApiError && isIpBlocked(e))
        return (
          <ErrorState
            title={t('settings.held.ipBlocked.title', 'This address is not allowed')}
            description={problemMessage(e)}
            {...(e.correlationId ? { correlationId: e.correlationId } : {})}
          />
        );
      if (e instanceof ApiError && e.status === 429)
        return (
          <ErrorState
            title={t('settings.held.limit.title', 'Too many searches')}
            description={
              e.retryAfter
                ? t('settings.held.limit.wait', 'Wait {seconds} seconds, then try again.', {
                    seconds: num(e.retryAfter),
                  })
                : t('settings.held.limit.later', 'Wait a moment, then try again.')
            }
            onRetry={search.retry}
            retryDisabled={waiting}
          />
        );
      return (
        <ErrorState
          title={t('settings.held.failed.title', 'Search is not working right now')}
          description={t(
            'settings.held.failed.description',
            'The search did not finish. Try again in a moment.',
          )}
          {...(e instanceof ApiError && e.correlationId ? { correlationId: e.correlationId } : {})}
          onRetry={search.retry}
        />
      );
    }
    if (found.phase !== 'ready' || found.stale) return <LoadingState variant="list" rows={3} />;
    if (found.rows.length === 0)
      return (
        <EmptyPlace
          icon={SearchX}
          iconName="SearchX"
          title={t('settings.held.none.title', 'No held {contacts} match', { contacts })}
          description={t(
            'settings.held.none.description',
            'Check the spelling. Only {contacts} under an open hold, in your Locations, are found.',
            { contacts },
          )}
        />
      );
    return (
      <section
        aria-label={t('settings.held.results', 'Held {contacts} found', { contacts })}
        className="flex flex-col gap-3"
      >
        <ul className="m-0 flex list-none flex-col divide-y divide-[var(--color-line)] rounded-[var(--radius-panel)] border border-[var(--color-line)] bg-[var(--color-surface)] p-0">
          {found.rows.map((r) => {
            const title = titleOf(r);
            const second = r.name ? detailOf(r) : '';
            return (
              <li key={r.id} className="flex flex-col px-4 py-3">
                {title ? (
                  <Link
                    to={recordPath('contact', r.id)}
                    className={`w-fit break-words text-[length:var(--text-sm)] font-medium ${textLink}`}
                  >
                    <bdi>{title}</bdi>
                  </Link>
                ) : (
                  <span className="text-[length:var(--text-sm)] text-[color:var(--color-muted)]">
                    {someone()}
                  </span>
                )}
                {second ? (
                  <span className="text-[length:var(--text-xs)] text-[color:var(--color-muted)]">
                    <bdi>{second}</bdi>
                  </span>
                ) : null}
              </li>
            );
          })}
        </ul>
        {found.next ? (
          <div className="flex flex-col items-start gap-2">
            {found.more === 'error' ? (
              <p role="alert" className="text-[length:var(--text-sm)] text-[color:var(--color-danger)]">
                {t('settings.held.moreFailed', 'More results could not be loaded. Try again.')}
              </p>
            ) : null}
            <Button variant="outline" isPending={found.more === 'loading'} onPress={search.more}>
              {t('settings.held.more', 'Show more')}
            </Button>
          </div>
        ) : null}
      </section>
    );
  }, [note, sent, online, found, search.retry, search.more, contacts, waiting]);

  const status =
    sent.kind === 'term' && found.phase === 'ready' && !found.stale && note === null
      ? found.rows.length === 0
        ? t('settings.held.none.title', 'No held {contacts} match', { contacts })
        : found.next
          ? t('settings.held.countMore', '{count} shown, more available', { count: num(found.rows.length) })
          : t('settings.held.count', '{count} found', { count: num(found.rows.length) })
      : '';

  return (
    <SettingsPage
      title={t('settings.held.title', 'Held records')}
      description={t(
        'settings.held.description',
        'Find {contacts} under a retention hold by name. The ordinary search never shows them, and every search here is audited.',
        { contacts },
      )}
    >
      <search className="flex max-w-xl flex-col gap-1.5">
        <label htmlFor={labelId} className="text-[length:var(--text-sm)] font-medium text-[var(--color-ink)]">
          {t('settings.held.label', 'Name')}
        </label>
        <div className="flex flex-wrap items-center gap-2">
          <div className="relative min-w-0 flex-1">
            <Icon
              icon={Search}
              name="Search"
              className="pointer-events-none absolute inset-y-0 start-2.5 my-auto size-3.5 text-[color:var(--color-muted)]"
            />
            <Input
              type="text"
              id={labelId}
              autoComplete="off"
              autoCapitalize="off"
              autoCorrect="off"
              spellCheck={false}
              enterKeyHint="search"
              maxLength={SEARCH_MAX}
              value={text}
              onChange={(e) => {
                setText(e.target.value.slice(0, SEARCH_MAX));
                setNote(null);
              }}
              onKeyDown={onKeyDown}
              className="ps-8"
            />
          </div>
          <Button onPress={submit}>{t('settings.held.search', 'Search')}</Button>
        </div>
      </search>
      {body}
      <p role="status" className="sr-only">
        {status}
      </p>
    </SettingsPage>
  );
}

function Message({ children }: { children: string }) {
  return (
    <p role="status" className="text-[length:var(--text-sm)] text-[color:var(--color-muted)]">
      {children}
    </p>
  );
}
