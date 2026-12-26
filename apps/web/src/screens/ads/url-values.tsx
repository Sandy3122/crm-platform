// Ads > URL values (M16-07). API: /v1/tracking/url-values and /v1/tracking/names-seen (`tracking.manage`). A web address
// can carry values such as `utm_campaign=spring`. This page says which names are saved with a {lead}. The standard names are
// there from the start; a name a visitor's link brought that nobody chose is listed under "New names we have seen", by
// name only (never a value), with "Start saving" and "Ignore". A click id is saved apart, never shown, and used only to
// report results back to the ad platform.
//
// Designed states: loading, empty, error with a retry (each part on its own), refused (403), saving, 412 (the list is read
// again and the person is told), a warning for a name that often holds personal data (it never stops the save), data as of,
// and a search box above 20 rows. A name, a label and a value are never in the web address, the title or browser storage.
import { Plus } from 'lucide-react';
import { type RefObject, useEffect, useMemo, useRef, useState } from 'react';
import { Link } from 'react-router';
import { ApiError, isForbidden } from '@/api/errors';
import { DataAsOf } from '@/components/patterns/dashboard-section';
import { RecordSection } from '@/components/patterns/record-page';
import { Badge } from '@/components/ui/badge';
import { Button } from '@/components/ui/button';
import { Icon } from '@/components/ui/icon';
import {
  Table,
  TableBody,
  TableCaption,
  TableCell,
  TableHead,
  TableHeader,
  TableRow,
} from '@/components/ui/table';
import { toast } from '@/components/ui/toast';
import { EmptyPlace } from '@/records/display';
import { FormSheet } from '@/records/form-sheet';
import { textLink } from '@/records/link-style';
import { num, t } from '@/records/t';
import { SettingsPage } from '../settings/frame';
import {
  addValue,
  changeValue,
  type NameSeen,
  type UrlValue,
  useMayChangeTracking,
  useNamesSeen,
  useUrlValues,
  useValueWrite,
} from './data';
import { AdsProblem, NoMatch, QUIET, QueryBody, Region, SearchBox, SectionProblem } from './parts';
import { hasWarning, MEANING_PATH, matching, needsSearch, otherState } from './rules';
import { ValueForm } from './url-value-form';
import {
  clickIdBadge,
  clickIdHelp,
  clickIdIgnoredWarning,
  ignoredNote,
  isolate,
  leadWord,
  personalNameWarning,
  startedToast,
  stoppedToast,
  valueStateName,
  when,
} from './words';

const NAME = 'font-mono text-[length:var(--text-sm)] text-[var(--color-ink)] break-all';

function RowMessage({ text }: { text: string | null }) {
  return text ? (
    <p role="alert" className="mt-1 max-w-64 text-[length:var(--text-xs)] text-[var(--color-danger)]">
      {text}
    </p>
  ) : null;
}

/* ---- saved values ---- */

function SavedRow({
  row,
  mayChange,
  waiting,
  onLabel,
}: {
  row: UrlValue;
  mayChange: boolean;
  waiting: boolean;
  onLabel: () => void;
}) {
  const write = useValueWrite<{ state: 'kept' | 'ignored' }>({
    name: row.name,
    version: row.version,
    send: changeValue(row.name),
  });
  const failures = write.failures;
  // a 412 means the list on screen is old: read it again, so the next press works and the person sees what changed
  const latest = useRef(write);
  latest.current = write;
  useEffect(() => {
    if (failures > 0 && latest.current.conflict) void latest.current.refresh();
  }, [failures]);
  const next = otherState(row.state);
  const action =
    next === 'ignored' ? t('ads.values.stop', 'Stop saving') : t('ads.values.start', 'Start saving');
  const personal = row.state === 'kept' && hasWarning(row, 'personal_name');
  const change = async () => {
    const done = await write.submit({ state: next });
    if (done) toast(next === 'ignored' ? stoppedToast(row.name, row.click_id) : startedToast(row.name));
  };
  return (
    <TableRow data-value-name={row.name} data-value-state={row.state}>
      <TableCell className="align-top">
        <div className="flex min-w-0 flex-col gap-1">
          <code dir="ltr" className={`${NAME} w-fit`}>
            {row.name}
          </code>
          {row.label ? <span className="break-words text-[length:var(--text-sm)]">{row.label}</span> : null}
          <Badge
            variant={row.state === 'kept' ? 'success' : 'secondary'}
            className="w-fit whitespace-nowrap sm:hidden"
          >
            {valueStateName(row.state)}
          </Badge>
          {row.click_id ? (
            <div className="flex flex-col items-start gap-1">
              <Badge variant="secondary" data-click-id className="whitespace-nowrap">
                {clickIdBadge()}
              </Badge>
              <span className={QUIET}>{clickIdHelp()}</span>
            </div>
          ) : null}
          {personal ? (
            <p
              className="text-[length:var(--text-sm)] text-[var(--color-warning)]"
              data-warning="personal_name"
            >
              {personalNameWarning()}
            </p>
          ) : null}
          {row.state === 'ignored' ? (
            <div className="flex flex-col gap-0.5">
              <p className={QUIET} data-ignored-note>
                {ignoredNote()}
              </p>
              {row.click_id ? (
                <p
                  className="text-[length:var(--text-sm)] text-[var(--color-warning)]"
                  data-warning="click_id_ignored"
                >
                  {clickIdIgnoredWarning()}
                </p>
              ) : null}
            </div>
          ) : null}
        </div>
      </TableCell>
      <TableCell className="hidden align-top sm:table-cell">
        <Badge variant={row.state === 'kept' ? 'success' : 'secondary'} className="whitespace-nowrap">
          {valueStateName(row.state)}
        </Badge>
      </TableCell>
      {mayChange || waiting ? (
        <TableCell className="align-top">
          <div className="flex flex-col items-stretch gap-1 sm:items-end">
            <div className="flex flex-col gap-1 sm:flex-row sm:flex-wrap sm:justify-end">
              {row.click_id ? null : (
                <Button
                  variant="outline"
                  size="sm"
                  isDisabled={waiting}
                  aria-label={
                    row.label
                      ? t('ads.values.label.named', 'Edit the label of {name}', { name: isolate(row.name) })
                      : t('ads.values.label.addNamed', 'Add a label to {name}', { name: isolate(row.name) })
                  }
                  onPress={onLabel}
                >
                  {row.label
                    ? t('ads.values.label.edit', 'Edit label')
                    : t('ads.values.label.add', 'Add label')}
                </Button>
              )}
              <Button
                variant="outline"
                size="sm"
                isDisabled={waiting}
                isPending={write.pending}
                aria-label={t('ads.values.action.named', '{action}: {name}', {
                  action,
                  name: isolate(row.name),
                })}
                onPress={() => void change()}
              >
                {action}
              </Button>
            </div>
            <RowMessage text={write.message} />
          </div>
        </TableCell>
      ) : null}
    </TableRow>
  );
}

function SavedValues({
  mayChange,
  waiting,
  onLabel,
}: {
  mayChange: boolean;
  waiting: boolean;
  onLabel: (row: UrlValue) => void;
}) {
  const query = useUrlValues();
  const [search, setSearch] = useState('');
  // the API's own order (by name): a row never jumps when its state changes
  const rows = query.data ?? [];
  const shown = useMemo(() => matching(rows, search, (r) => `${r.name} ${r.label ?? ''}`), [rows, search]);
  return (
    <RecordSection
      title={t('ads.values.saved.title', 'Your URL values')}
      description={t(
        'ads.values.saved.description',
        'Saved names are kept with a {lead} when a visitor’s link carries them. Ignored names are not.',
        { lead: leadWord() },
      )}
      {...(query.status === 'success'
        ? { action: <Badge variant="secondary">{num(rows.length)}</Badge> }
        : {})}
    >
      <QueryBody
        query={query}
        isEmpty={rows.length === 0}
        loading="table"
        empty={
          <EmptyPlace
            title={t('ads.values.saved.empty.title', 'No value is saved yet')}
            description={t(
              'ads.values.saved.empty.description',
              'Standard names appear here once your business is set up. You can add your own.',
            )}
          />
        }
      >
        <div className="flex flex-col gap-3">
          {needsSearch(rows.length) ? (
            <SearchBox
              label={t('ads.values.saved.search', 'Search your URL values')}
              value={search}
              onChange={setSearch}
            />
          ) : null}
          {shown.length === 0 ? (
            <NoMatch />
          ) : (
            <Region label={t('ads.values.saved.title', 'Your URL values')}>
              <Table>
                <TableCaption className="sr-only">
                  {t('ads.values.saved.title', 'Your URL values')}
                </TableCaption>
                <TableHeader>
                  <TableRow>
                    <TableHead scope="col">{t('ads.values.col.name', 'Name')}</TableHead>
                    <TableHead scope="col" className="hidden sm:table-cell">
                      {t('ads.values.col.state', 'State')}
                    </TableHead>
                    {mayChange || waiting ? (
                      <TableHead scope="col">
                        <span className="sr-only">{t('ads.values.col.actions', 'Actions')}</span>
                      </TableHead>
                    ) : null}
                  </TableRow>
                </TableHeader>
                <TableBody>
                  {shown.map((r) => (
                    <SavedRow
                      key={r.name}
                      row={r}
                      mayChange={mayChange}
                      waiting={waiting}
                      onLabel={() => onLabel(r)}
                    />
                  ))}
                </TableBody>
              </Table>
            </Region>
          )}
        </div>
      </QueryBody>
    </RecordSection>
  );
}

/* ---- names seen ---- */

function SeenRow({
  row,
  mayChange,
  onDone,
}: {
  row: NameSeen;
  mayChange: boolean;
  onDone: (name: string, state: 'kept' | 'ignored') => void;
}) {
  const write = useValueWrite<{ name: string; state: 'kept' | 'ignored' }>({ send: addValue });
  const decide = async (state: 'kept' | 'ignored') => {
    const done = await write.submit({ name: row.name, state });
    if (done) onDone(row.name, state);
  };
  return (
    <TableRow data-seen-name={row.name}>
      <TableCell className="align-top">
        <code dir="ltr" className={NAME}>
          {row.name}
        </code>
        <p className={`${QUIET} sm:hidden`}>
          {t('ads.values.seen.both', 'First seen {first}. Last seen {last}.', {
            first: isolate(when(row.first_seen_at)),
            last: isolate(when(row.last_seen_at)),
          })}
        </p>
      </TableCell>
      <TableCell className="hidden align-top sm:table-cell">{when(row.first_seen_at)}</TableCell>
      <TableCell className="hidden align-top sm:table-cell">{when(row.last_seen_at)}</TableCell>
      {mayChange ? (
        <TableCell className="align-top">
          <div className="flex flex-col items-stretch gap-1 sm:items-end">
            <div className="flex flex-col gap-1 sm:flex-row sm:flex-wrap sm:justify-end">
              <Button
                variant="outline"
                size="sm"
                isPending={write.pending}
                aria-label={t('ads.values.seen.startNamed', 'Start saving {name}', {
                  name: isolate(row.name),
                })}
                onPress={() => void decide('kept')}
              >
                {t('ads.values.start', 'Start saving')}
              </Button>
              <Button
                variant="ghost"
                size="sm"
                isDisabled={write.pending}
                aria-label={t('ads.values.seen.ignoreNamed', 'Ignore {name}', { name: isolate(row.name) })}
                onPress={() => void decide('ignored')}
              >
                {t('ads.values.ignore', 'Ignore')}
              </Button>
            </div>
            <RowMessage text={write.message} />
          </div>
        </TableCell>
      ) : null}
    </TableRow>
  );
}

function NamesSeen({
  mayChange,
  headingRef,
}: {
  mayChange: boolean;
  headingRef: RefObject<HTMLHeadingElement | null>;
}) {
  const query = useNamesSeen();
  const [search, setSearch] = useState('');
  const rows = query.data ?? [];
  const shown = useMemo(() => matching(rows, search, (r) => r.name), [rows, search]);
  const done = (name: string, state: 'kept' | 'ignored') => {
    toast(
      state === 'kept'
        ? t('ads.values.seen.kept', '{name} will be saved from now on.', { name: isolate(name) })
        : t('ads.values.seen.ignored', '{name} will be ignored.', { name: isolate(name) }),
    );
    // the row leaves the list: focus goes to the heading of this part, not to the page
    headingRef.current?.focus();
  };
  return (
    <RecordSection
      headingRef={headingRef}
      title={t('ads.values.seen.title', 'New names we have seen')}
      description={t(
        'ads.values.seen.description',
        'Names that visitors’ links brought and that you have not chosen yet. Only the name is shown, never a value.',
      )}
      {...(query.status === 'success'
        ? { action: <Badge variant="secondary">{num(rows.length)}</Badge> }
        : {})}
    >
      {query.status === 'error' ? (
        <SectionProblem error={query.error} onRetry={() => void query.refetch()} />
      ) : (
        <QueryBody
          query={query}
          isEmpty={rows.length === 0}
          loading="table"
          empty={
            <EmptyPlace
              title={t('ads.values.seen.empty.title', 'No new names')}
              description={t(
                'ads.values.seen.empty',
                'No new names. Names from your website appear here when a visitor brings them.',
              )}
            />
          }
        >
          <div className="flex flex-col gap-3">
            {needsSearch(rows.length) ? (
              <SearchBox
                label={t('ads.values.seen.search', 'Search new names')}
                value={search}
                onChange={setSearch}
              />
            ) : null}
            {shown.length === 0 ? (
              <NoMatch />
            ) : (
              <Region label={t('ads.values.seen.title', 'New names we have seen')}>
                <Table>
                  <TableCaption className="sr-only">
                    {t('ads.values.seen.title', 'New names we have seen')}
                  </TableCaption>
                  <TableHeader>
                    <TableRow>
                      <TableHead scope="col">{t('ads.values.col.name', 'Name')}</TableHead>
                      <TableHead scope="col" className="hidden sm:table-cell">
                        {t('ads.values.col.first', 'First seen')}
                      </TableHead>
                      <TableHead scope="col" className="hidden sm:table-cell">
                        {t('ads.values.col.last', 'Last seen')}
                      </TableHead>
                      {mayChange ? (
                        <TableHead scope="col">
                          <span className="sr-only">{t('ads.values.col.actions', 'Actions')}</span>
                        </TableHead>
                      ) : null}
                    </TableRow>
                  </TableHeader>
                  <TableBody>
                    {shown.map((r) => (
                      <SeenRow key={r.name} row={r} mayChange={mayChange} onDone={done} />
                    ))}
                  </TableBody>
                </Table>
              </Region>
            )}
            {query.dataUpdatedAt > 0 ? <DataAsOf value={new Date(query.dataUpdatedAt)} /> : null}
          </div>
        </QueryBody>
      )}
    </RecordSection>
  );
}

/* ---- the page ---- */

type Sheet = { kind: 'add' } | { kind: 'label'; name: string };

export function Component() {
  const values = useUrlValues();
  const { may, waiting } = useMayChangeTracking();
  // the sheet holds only the NAME of the row it changes: the row itself is looked up in what the page has read, so after
  // a 412 and a reload the sheet works with the newest version, never a copy of the old one
  const [sheet, setSheet] = useState<Sheet | null>(null);
  const seenHeading = useRef<HTMLHeadingElement>(null);
  const refused = values.error instanceof ApiError && isForbidden(values.error);
  const target = sheet?.kind === 'label' ? values.data?.find((v) => v.name === sheet.name) : undefined;
  const gone = sheet?.kind === 'label' && values.status === 'success' && target === undefined;
  useEffect(() => {
    if (gone) setSheet(null);
  }, [gone]);
  const add =
    (may || waiting) && values.status !== 'error' ? (
      <Button isDisabled={waiting} onPress={() => setSheet({ kind: 'add' })}>
        <Icon icon={Plus} name="Plus" className="size-4" />
        {t('ads.values.add', 'Add a value')}
      </Button>
    ) : null;
  const adding = sheet?.kind === 'add';
  return (
    <SettingsPage
      title={t('ads.values.title', 'URL values')}
      description={t(
        'ads.values.description',
        'A web address can carry values, like which campaign a link belongs to. Choose which ones are saved with a {lead}.',
        { lead: leadWord() },
      )}
      actions={
        <>
          {refused ? null : (
            <Link to={MEANING_PATH} className={textLink}>
              {t('ads.values.meaningLink', 'Give values a meaning')}
            </Link>
          )}
          {add}
        </>
      }
    >
      {refused ? (
        <AdsProblem error={values.error} onRetry={() => void values.refetch()} />
      ) : (
        <>
          <SavedValues
            mayChange={may}
            waiting={waiting}
            onLabel={(row) => setSheet({ kind: 'label', name: row.name })}
          />
          <NamesSeen mayChange={may} headingRef={seenHeading} />
        </>
      )}
      <FormSheet
        open={adding || target !== undefined}
        onClose={() => setSheet(null)}
        title={
          target
            ? target.label
              ? t('ads.values.label.title', 'Edit label')
              : t('ads.values.label.addTitle', 'Add label')
            : t('ads.values.add', 'Add a value')
        }
        description={
          target
            ? t('ads.values.label.description', 'The label is for people. The name stays the same.')
            : t(
                'ads.values.add.description',
                'Choose a name from your web addresses to save with a {lead}.',
                {
                  lead: leadWord(),
                },
              )
        }
        fields={2}
      >
        <ValueForm
          {...(target ? { value: target } : {})}
          onClose={() => setSheet(null)}
          onSaved={(_saved, created) =>
            toast(created ? t('ads.values.added', 'Value added') : t('ads.values.labelSaved', 'Label saved'))
          }
        />
      </FormSheet>
    </SettingsPage>
  );
}
