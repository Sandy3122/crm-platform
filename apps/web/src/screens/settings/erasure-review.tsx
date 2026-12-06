// Settings > Data > Erasure review (M8-10; needs `retention.manage`). After a Contact is erased the API lists other
// records whose text may mention that person (`review_record_ids`). This page shows each erasure's list with a link to
// each record. The records are never changed automatically: a person opens each one and decides. The lists come from
// memory (records/erasure-review.ts), not the address, not browser storage: the API cannot send one again, so a reload
// or a sign-out loses them, and the page says so. One group per erasure; a group goes only on its own "Done reviewing".
// Rows are record types and short ids only (no names); a row opened in this session says so in words.
import { Check, ClipboardCheck } from 'lucide-react';
import { useEffect, useRef, useState } from 'react';
import { Link } from 'react-router';
import { Button } from '@/components/ui/button';
import { Icon } from '@/components/ui/icon';
import { ENTITY_DEFAULTS, type EntityKey } from '@/nav/entities';
import { entityLabel } from '@/nav/labels';
import { recordPath } from '@/nav/paths';
import { EmptyPlace } from '@/records/display';
import {
  erasedWords,
  markOpened,
  type Review,
  type ReviewRow,
  removeReview,
  rowKey,
  useReviews,
} from '@/records/erasure-review';
import { textLink } from '@/records/link-style';
import { lower, t } from '@/records/t';
import { SettingsPage } from './frame';

const isEntity = (type: string): type is EntityKey => Object.hasOwn(ENTITY_DEFAULTS, type);

/** The route of a record the app can open, or null for a type it has no screen for (the row is then not a link). */
function pathOf(row: ReviewRow): string | null {
  if (!isEntity(row.entity_type)) return null;
  try {
    return recordPath(row.entity_type, row.record_id);
  } catch {
    return null;
  }
}

/** The last characters of an id: enough to tell rows apart and to quote, never a name. */
const shortId = (id: string) => id.replace(/-/g, '').slice(-6);

export function Component() {
  const { groups, opened } = useReviews();
  const heading = useRef<HTMLHeadingElement>(null);
  const [cleared, setCleared] = useState(0);
  const arrived = groups.length > 0;
  // Focus goes to the page heading on arrival from an erase, and again after "Done reviewing" (UI review
  // 2026-12-06). The dialog that sent the person here is gone with the screen it was on, so without this the focus
  // is on <body>: somebody reading with the keyboard or a screen reader lands at the top of the window with no
  // word of where they are, and has to tab through the whole navigation to reach the list they were sent to read.
  useEffect(() => {
    if (arrived || cleared > 0) heading.current?.focus();
  }, [arrived, cleared]);
  const total = groups.reduce((n, g) => n + g.rows.length, 0);
  return (
    <SettingsPage
      title={t('settings.erasure.title', 'Erasure review')}
      description={t(
        'settings.erasure.description',
        'Records that may mention a person who was erased. They are never changed automatically: open each one and decide.',
      )}
      headingRef={heading}
      {...(groups.length > 0 ? { count: total } : {})}
    >
      {groups.length === 0 ? (
        <EmptyPlace
          icon={ClipboardCheck}
          iconName="ClipboardCheck"
          title={t('settings.erasure.empty.title', 'Nothing to review here')}
          description={t(
            'settings.erasure.empty.description',
            'The list appears right after you erase a {contact}, and only people who may erase {contacts} see it. It is kept only in this window, so it is gone after a reload or a sign-out.',
            {
              contact: lower(entityLabel('contact', 'one')),
              contacts: lower(entityLabel('contact', 'many')),
            },
          )}
        />
      ) : (
        <>
          <p className="text-[length:var(--text-sm)] text-[var(--color-muted)]">
            {t(
              'settings.erasure.note',
              'This list is kept only in this window, so review it before you reload or sign out.',
            )}
          </p>
          {groups.map((g) => (
            <Group
              key={g.id}
              group={g}
              opened={opened}
              onDone={() => {
                removeReview(g.id);
                setCleared((n) => n + 1);
              }}
            />
          ))}
        </>
      )}
    </SettingsPage>
  );
}

function Group({
  group,
  opened,
  onDone,
}: {
  group: Review;
  opened: ReadonlySet<string>;
  onDone: () => void;
}) {
  const label = `erasure-${group.id}`;
  // The notes are part of what "Done reviewing" means: a person who presses it has finished only the part of the
  // list they can see. So the button is described by them as well as by the heading (UI review 2026-12-06).
  const describedBy = [
    label,
    ...(group.truncated ? [`${label}-truncated`] : []),
    ...(group.limited ? [`${label}-limited`] : []),
  ].join(' ');
  return (
    <section aria-labelledby={label} className="flex flex-col gap-3">
      <h2 id={label} className="text-[length:var(--text-lg)] font-semibold text-[var(--color-ink)]">
        {erasedWords(group.erased)}
      </h2>
      {group.truncated ? (
        <p
          id={`${label}-truncated`}
          role="note"
          className="text-[length:var(--text-sm)] text-[var(--color-ink)]"
        >
          {t(
            'settings.erasure.truncated',
            'Only the first 50 are listed. More records may mention this person: search for them before you finish.',
          )}
        </p>
      ) : null}
      {group.limited ? (
        <p
          id={`${label}-limited`}
          role="note"
          className="text-[length:var(--text-sm)] text-[var(--color-ink)]"
        >
          {t(
            'settings.erasure.limited',
            'This list covers only what you can read, so it may be incomplete. Ask someone who can read sensitive and health notes in every Location to search for the name as well.',
          )}
        </p>
      ) : null}
      {group.rows.length === 0 ? (
        <p className="text-[length:var(--text-sm)] text-[var(--color-muted)]">
          {group.limited
            ? t('settings.erasure.noneLimited', 'No record you can read mentions the erased person.')
            : t('settings.erasure.none', 'No other record was found that may mention the erased person.')}
        </p>
      ) : (
        <ol className="m-0 flex list-none flex-col divide-y divide-[var(--color-line)] rounded-[var(--radius-panel)] border border-[var(--color-line)] bg-[var(--color-surface)] p-0">
          {group.rows.map((row) => {
            const to = pathOf(row);
            const type = isEntity(row.entity_type)
              ? entityLabel(row.entity_type, 'one')
              : t('settings.erasure.other', 'Other record');
            const text = t('settings.erasure.row', '{type} · {id}', { type, id: shortId(row.record_id) });
            const seen = opened.has(rowKey(row));
            return (
              <li
                key={rowKey(row)}
                className="flex items-center justify-between gap-3 px-4 py-3 text-[length:var(--text-sm)]"
              >
                {to ? (
                  <Link to={to} className={textLink} onClick={() => markOpened(row)}>
                    {text}
                  </Link>
                ) : (
                  <span className="text-[var(--color-ink)]">{text}</span>
                )}
                {seen ? (
                  <span className="inline-flex items-center gap-1 text-[length:var(--text-xs)] text-[var(--color-muted)]">
                    <Icon icon={Check} name="Check" className="size-3.5" />
                    {t('settings.erasure.opened', 'Opened')}
                  </span>
                ) : null}
              </li>
            );
          })}
        </ol>
      )}
      <div>
        <Button variant="outline" onPress={onDone} aria-describedby={describedBy}>
          {t('settings.erasure.done', 'Done reviewing')}
        </Button>
      </div>
    </section>
  );
}
