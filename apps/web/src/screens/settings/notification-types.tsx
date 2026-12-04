// Settings > Automations > Standard messages (M6-18). API: /v1/notification-types... (`workflows.view` to read,
// `workflows.manage` for the wording and the timing, `workflows.publish` to switch on, switch off and arm).
//
// These five messages are the platform's own: the clinic decides whether each one is sent, from when, with which
// approved template and at what time, and nothing else. The order of the screen follows the order of a careful
// switch-on: say the old sender is off, read what it would mean, pick a start time, switch on, then watch the first
// two weeks for a message a patient got twice.
//
// "Manage" opens one message in the same page as `?message=<code>` - a platform code, never an id of a person.
//
// Designed states: loading, not permitted (403), error with a retry, and a card that says what is still missing
// before the switch can be turned on.
import { MessageSquare } from 'lucide-react';
import { useEffect, useRef } from 'react';
import { Link, useSearchParams } from 'react-router';
import { Badge } from '@/components/ui/badge';
import { Icon } from '@/components/ui/icon';
import { EmptyPlace } from '@/records/display';
import { RecordList } from '@/records/record-states';
import { t } from '@/records/t';
import { SettingsPage } from './frame';
import {
  isTypeCode,
  LIST_PATH,
  type NotificationType,
  useNotificationTypes,
} from './notification-types-data';
import { NotificationTypeView } from './notification-types-detail';
import {
  blockers,
  stateTone,
  stateWord,
  timingWords,
  typeName,
  typePurpose,
} from './notification-types-words';
import { useFocusHeading } from './unite-detail';

const QUIET = 'text-[length:var(--text-sm)] text-[var(--color-muted)]';

function TypeCard({ type }: { type: NotificationType }) {
  const missing = blockers(type);
  return (
    <li
      data-message={type.code}
      data-state={type.enabled ? 'on' : 'off'}
      className="flex flex-col gap-3 rounded-[var(--radius-panel)] border border-[var(--color-line)] bg-[var(--color-surface)] p-4"
    >
      <div className="flex items-start justify-between gap-x-4">
        <div className="flex min-w-0 items-center gap-3">
          <span className="flex size-9 shrink-0 items-center justify-center rounded-[var(--radius-control)] bg-[color-mix(in_srgb,var(--color-accent)_10%,transparent)] text-[var(--color-accent)]">
            <Icon icon={MessageSquare} name="MessageSquare" className="size-4" />
          </span>
          <div className="min-w-0">
            <h2 className="min-w-0 break-words font-medium text-[var(--color-ink)]">{typeName(type.code)}</h2>
            <p className={QUIET}>{typePurpose(type.code)}</p>
          </div>
        </div>
        <span className="shrink-0">
          <Badge variant={stateTone(type)}>{stateWord(type)}</Badge>
        </span>
      </div>
      <p className={QUIET}>{timingWords(type)}</p>
      {type.enabled ? null : missing.length === 0 ? (
        <p className={QUIET}>{t('notifications.card.ready', 'Ready to switch on.')}</p>
      ) : (
        <ul className="flex list-disc flex-col gap-1 ps-5 text-[length:var(--text-sm)] text-[var(--color-muted)]">
          {missing.map((m) => (
            <li key={m}>{m}</li>
          ))}
        </ul>
      )}
      {(type.duplicate_flags ?? 0) > 0 ? (
        <p className="text-[length:var(--text-sm)] text-[var(--color-warning)]">
          {t('notifications.card.duplicates', 'Staff reported {count} people who got this message twice.', {
            count: type.duplicate_flags ?? 0,
          })}
        </p>
      ) : null}
      <div>
        <Link
          to={`${LIST_PATH}?message=${type.code}`}
          data-manage={type.code}
          aria-label={t('notifications.card.manageNamed', 'Set up {name}', { name: typeName(type.code) })}
          className="inline-flex h-8 items-center justify-center rounded-[var(--radius-control)] border border-[color:var(--color-control-border)] bg-[var(--color-surface)] px-3 text-[length:var(--text-sm)] font-medium text-[color:var(--color-ink)] outline-none transition-controls duration-[var(--duration-normal)] hover:border-[color:var(--color-ink)] focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-[color:var(--color-focus)]"
        >
          {t('notifications.card.manage', 'Set up')}
        </Link>
      </div>
    </li>
  );
}

function TypeList() {
  const list = useNotificationTypes();
  const rows = list.data ?? [];
  return (
    <SettingsPage
      title={t('notifications.title', 'Standard messages')}
      description={t(
        'notifications.description',
        'The five messages the system can send about a visit. Each one is off until you switch it on, and nothing goes out before the start time you choose.',
      )}
      {...(list.status === 'success' ? { count: rows.length } : {})}
    >
      <RecordList
        query={list}
        isEmpty={rows.length === 0}
        padded={false}
        empty={
          <EmptyPlace
            icon={MessageSquare}
            iconName="MessageSquare"
            title={t('notifications.empty.title', 'No standard messages')}
            description={t(
              'notifications.empty.description',
              'This workspace has no standard messages set up yet. If this stays empty, ask your administrator.',
            )}
          />
        }
      >
        <ul
          aria-label={t('notifications.title', 'Standard messages')}
          className="grid grid-cols-[repeat(auto-fill,minmax(min(100%,22rem),1fr))] gap-3"
        >
          {rows.map((type) => (
            <TypeCard key={type.code} type={type} />
          ))}
        </ul>
      </RecordList>
    </SettingsPage>
  );
}

export function Component() {
  const [params] = useSearchParams();
  const raw = params.get('message');
  const code = isTypeCode(raw) ? raw : null;
  const headingRef = useFocusHeading(code !== null);
  // back to the list: focus returns to the "Set up" link of the message that was open
  const lastOpened = useRef<string | null>(null);
  useEffect(() => {
    if (code) {
      lastOpened.current = code;
      return;
    }
    const last = lastOpened.current;
    if (!last) return;
    lastOpened.current = null;
    const frame = requestAnimationFrame(() =>
      document.querySelector<HTMLElement>(`[data-manage="${last}"]`)?.focus(),
    );
    return () => cancelAnimationFrame(frame);
  }, [code]);
  return code ? <NotificationTypeView code={code} headingRef={headingRef} /> : <TypeList />;
}
