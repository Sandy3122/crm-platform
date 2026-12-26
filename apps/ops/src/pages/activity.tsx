// The activity log (M17-18, PADR-102 point 7): every operator lookup and action, newest first, filtered by operator,
// action, business and dates, a page at a time, with a CSV download for owners. The log is read-only: nothing on this
// page (or anywhere in the console) can change or remove an entry. Filters stay in this page's state, not the address.
import { type ActivityEntry, activity, type Operator, saveFile, team } from '@ops/api/people';
import { PageStates } from '@ops/components/page-states';
import { LabeledSelect } from '@ops/components/why-fields';
import { type ActivityFilters, badFilter, NO_FILTERS } from '@ops/lib/people-rules';
import {
  ACTIVITY_ACTIONS,
  actionLabel,
  peopleProblemWords,
  reasonLabel,
  resultCodeLabel,
  roleLabel,
  whenUtc,
} from '@ops/lib/people-words';
import { t } from '@ops/lib/t';
import { useTitle } from '@ops/lib/use-title';
import { canOpen } from '@ops/nav/menu';
import { session } from '@ops/session/store';
import { ScrollText } from 'lucide-react';
import { type FormEvent, useCallback, useEffect, useRef, useState, useSyncExternalStore } from 'react';
import { useAnnouncer } from '@/components/patterns/announcer';
import { FormErrorSummary, FormField } from '@/components/patterns/form-pattern';
import { Badge } from '@/components/ui/badge';
import { Button } from '@/components/ui/button';
import { Icon } from '@/components/ui/icon';
import { Input } from '@/components/ui/input';
import { Spinner } from '@/components/ui/spinner';
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from '@/components/ui/table';

type Load =
  | { kind: 'loading' }
  | { kind: 'error'; words: string }
  | {
      kind: 'ready';
      items: ActivityEntry[];
      nextCursor: string | null;
      more: boolean;
      moreError: string | null;
    };

const ANY = '__any__';

export function ActivityPage() {
  const me = useSyncExternalStore(session.subscribe, session.get);
  const title = t('ops.menu.activity', 'Activity log');
  useTitle(title);
  const allowed = canOpen(me?.role, 'activity');
  return (
    <div className="mx-auto flex max-w-6xl flex-col gap-6">
      {allowed ? (
        <ActivityWork title={title} canExport={me?.role === 'owner'} />
      ) : (
        <>
          <h1 className="text-[length:var(--text-2xl)] font-semibold text-[var(--color-ink)]">{title}</h1>
          <PageStates state={{ kind: 'forbidden' }} />
        </>
      )}
    </div>
  );
}

function ActivityWork({ title, canExport }: { title: string; canExport: boolean }) {
  const [draft, setDraft] = useState<ActivityFilters>(NO_FILTERS);
  const [applied, setApplied] = useState<ActivityFilters>(NO_FILTERS);
  // the words and a count, so the same wrong filter twice still moves focus to the summary
  const [filterError, setFilterError] = useState<{ words: string; n: number } | null>(null);
  const filterSummary = useRef<HTMLDivElement>(null);
  const [load, setLoad] = useState<Load>({ kind: 'loading' });
  const [operators, setOperators] = useState<Operator[]>([]);
  const [downloading, setDownloading] = useState(false);
  const [downloadError, setDownloadError] = useState<string | null>(null);
  const { announce, region } = useAnnouncer();

  useEffect(() => {
    if (filterError) filterSummary.current?.focus();
  }, [filterError]);

  const fetchPage = useCallback((f: ActivityFilters) => {
    setLoad({ kind: 'loading' });
    activity.list(f, null).then(
      (r) =>
        setLoad({ kind: 'ready', items: r.items, nextCursor: r.nextCursor, more: false, moreError: null }),
      (e) => setLoad({ kind: 'error', words: peopleProblemWords(e) }),
    );
  }, []);
  useEffect(() => fetchPage(applied), [fetchPage, applied]);
  // the operator filter's choices; without them the filter offers "Any operator" only
  useEffect(() => {
    team.list().then(
      (r) => setOperators(r.items),
      () => setOperators([]),
    );
  }, []);

  // an operator not on the team list (the list did not load, or their address cannot be shown): words and the id's start
  const opName = (id: string) => {
    const op = operators.find((o) => o.operatorId === id);
    return op?.email ?? t('ops.activity.operatorUnlisted', 'Operator {id}', { id: id.slice(0, 8) });
  };

  const apply = (e: FormEvent) => {
    e.preventDefault();
    const bad = badFilter(draft);
    if (bad) {
      setFilterError((f) => ({ words: filterWords(bad), n: (f?.n ?? 0) + 1 }));
      return;
    }
    setFilterError(null);
    setApplied({ ...draft });
  };
  const clear = () => {
    setDraft(NO_FILTERS);
    setFilterError(null);
    setApplied(NO_FILTERS);
  };
  const more = () => {
    if (load.kind !== 'ready' || !load.nextCursor || load.more) return;
    setLoad({ ...load, more: true, moreError: null });
    activity.list(applied, load.nextCursor).then(
      (r) => {
        setLoad((l) =>
          l.kind === 'ready'
            ? {
                kind: 'ready',
                items: [...l.items, ...r.items],
                nextCursor: r.nextCursor,
                more: false,
                moreError: null,
              }
            : l,
        );
        announce(t('ops.activity.moreLoaded', '{count} more entries shown.', { count: r.items.length }));
      },
      // the rows already shown stay; the error is beside the button, which can be pressed again
      (err) =>
        setLoad((l) => (l.kind === 'ready' ? { ...l, more: false, moreError: peopleProblemWords(err) } : l)),
    );
  };
  const download = async () => {
    if (downloading) return;
    setDownloading(true);
    setDownloadError(null);
    try {
      const out = await activity.csv(applied);
      saveFile(out.text, 'activity-log.csv', 'text/csv;charset=utf-8');
      announce(
        out.truncated
          ? t(
              'ops.activity.download.truncated',
              'Download ready. It holds the newest 10,000 entries; narrow the filters for older ones.',
            )
          : t('ops.activity.download.done', 'Download ready.'),
      );
    } catch (err) {
      setDownloadError(peopleProblemWords(err));
    } finally {
      setDownloading(false);
    }
  };

  const set = (key: keyof ActivityFilters) => (v: string) => setDraft((d) => ({ ...d, [key]: v }));

  return (
    <>
      {region}
      <div className="flex flex-wrap items-center justify-between gap-3">
        <h1 className="text-[length:var(--text-2xl)] font-semibold text-[var(--color-ink)]">{title}</h1>
        {canExport && (
          <Button variant="outline" onPress={download} isDisabled={downloading}>
            {downloading ? <Spinner size="sm" tone="current" decorative /> : null}
            {t('ops.activity.download', 'Download CSV')}
          </Button>
        )}
      </div>
      <FormErrorSummary message={downloadError} />

      <search className="rounded-[var(--radius-panel)] border border-[var(--color-line)] bg-[var(--color-surface)] p-4">
        <form
          className="flex flex-col gap-4"
          onSubmit={apply}
          noValidate
          aria-label={t('ops.activity.filters', 'Filters')}
        >
          <FormErrorSummary ref={filterSummary} message={filterError?.words ?? null} />
          <div className="grid gap-4 sm:grid-cols-2 lg:grid-cols-5">
            <LabeledSelect
              label={t('ops.activity.filter.operator', 'Operator')}
              value={draft.operatorId || ANY}
              options={[
                { id: ANY, label: t('ops.activity.filter.anyOperator', 'Any operator') },
                ...operators.map((o) => ({
                  id: o.operatorId,
                  label: `${opName(o.operatorId)} · ${roleLabel(o.role)}`,
                })),
              ]}
              onChange={(v) => set('operatorId')(v === ANY ? '' : v)}
            />
            <LabeledSelect
              label={t('ops.activity.filter.action', 'Action')}
              value={draft.action || ANY}
              options={[
                { id: ANY, label: t('ops.activity.filter.anyAction', 'Any action') },
                ...ACTIVITY_ACTIONS.map((a) => ({ id: a, label: actionLabel(a) })),
              ]}
              onChange={(v) => set('action')(v === ANY ? '' : v)}
            />
            <FormField
              name="businessId"
              label={t('ops.activity.filter.business', 'Business ID')}
              value={draft.businessId}
              onChange={set('businessId')}
            >
              <Input dir="ltr" autoComplete="off" spellCheck={false} />
            </FormField>
            <FormField
              name="from"
              label={t('ops.activity.filter.fromUtc', 'From (UTC)')}
              type="date"
              value={draft.from}
              onChange={set('from')}
            >
              <Input dir="ltr" />
            </FormField>
            <FormField
              name="to"
              label={t('ops.activity.filter.toUtc', 'To (UTC)')}
              type="date"
              value={draft.to}
              onChange={set('to')}
            >
              <Input dir="ltr" />
            </FormField>
          </div>
          <div className="flex flex-wrap gap-2">
            <Button type="submit">{t('ops.activity.filter.apply', 'Apply filters')}</Button>
            <Button variant="ghost" onPress={clear}>
              {t('ops.activity.filter.clear', 'Clear')}
            </Button>
          </div>
        </form>
      </search>

      {load.kind === 'loading' && <PageStates state={{ kind: 'loading' }} />}
      {load.kind === 'error' && (
        <PageStates state={{ kind: 'error', description: load.words, onRetry: () => fetchPage(applied) }} />
      )}
      {load.kind === 'ready' && load.items.length === 0 && (
        <PageStates
          state={{
            kind: 'empty',
            title: t('ops.activity.empty.title', 'No entries match'),
            description: t(
              'ops.activity.empty.description',
              'Every lookup and action by our team is listed here. Change or clear the filters to see more.',
            ),
            icon: <Icon icon={ScrollText} name="activity" />,
          }}
        />
      )}
      {load.kind === 'ready' && load.items.length > 0 && (
        <>
          <div className="overflow-x-auto rounded-[var(--radius-panel)] border border-[var(--color-line)] bg-[var(--color-surface)]">
            <Table>
              <caption id="activity-caption" className="sr-only">
                {t('ops.activity.caption', 'Activity log entries, newest first')}
              </caption>
              <TableHeader>
                <TableRow>
                  <TableHead>{t('ops.activity.col.whenUtc', 'When (UTC)')}</TableHead>
                  <TableHead>{t('ops.activity.col.operator', 'Operator')}</TableHead>
                  <TableHead>{t('ops.activity.col.action', 'Action')}</TableHead>
                  <TableHead>{t('ops.activity.col.business', 'Business')}</TableHead>
                  <TableHead>{t('ops.activity.col.reason', 'Reason')}</TableHead>
                  <TableHead>{t('ops.activity.col.ticket', 'Ticket')}</TableHead>
                  <TableHead>{t('ops.activity.col.result', 'Result')}</TableHead>
                </TableRow>
              </TableHeader>
              <TableBody>
                {load.items.map((e) => (
                  <TableRow key={e.id}>
                    <TableCell className="whitespace-nowrap">{whenUtc(e.at)}</TableCell>
                    <TableCell>
                      <span dir="ltr">{opName(e.operatorId)}</span>
                      <span className="ms-1 text-[length:var(--text-sm)] text-[var(--color-muted)]">
                        {roleLabel(e.operatorRole)}
                      </span>
                    </TableCell>
                    <TableCell>{actionLabel(e.action)}</TableCell>
                    <TableCell>
                      {e.businessId ? (
                        (e.businessName ?? (
                          <span className="text-[var(--color-muted)]">
                            {t('ops.activity.businessUnreadable', 'Business {id}', {
                              id: e.businessId.slice(0, 8),
                            })}
                          </span>
                        ))
                      ) : (
                        <span className="text-[var(--color-muted)]">
                          {t('ops.activity.noBusiness', 'No business')}
                        </span>
                      )}
                    </TableCell>
                    <TableCell>{e.reasonCode ? reasonLabel(e.reasonCode) : '—'}</TableCell>
                    <TableCell className="whitespace-nowrap">
                      <span dir="ltr">{e.ticket ?? '—'}</span>
                    </TableCell>
                    <TableCell className="whitespace-nowrap">
                      <ResultBadge result={e.result} code={e.resultCode} />
                    </TableCell>
                  </TableRow>
                ))}
              </TableBody>
            </Table>
          </div>
          {load.nextCursor && (
            <div className="flex flex-col items-start gap-2">
              <FormErrorSummary message={load.moreError} />
              <Button variant="outline" onPress={more} isDisabled={load.more}>
                {load.more ? <Spinner size="sm" tone="current" decorative /> : null}
                {t('ops.activity.more', 'Show older entries')}
              </Button>
            </div>
          )}
        </>
      )}
    </>
  );
}

function ResultBadge({ result, code }: { result: string; code: string | null }) {
  const suffix = code ? ` · ${resultCodeLabel(code)}` : '';
  switch (result) {
    case 'done':
      return <Badge variant="success">{t('ops.activity.result.done', 'Done')}</Badge>;
    case 'attempted':
      return <Badge variant="secondary">{t('ops.activity.result.attempted', 'Started')}</Badge>;
    case 'refused':
      return <Badge variant="warning">{t('ops.activity.result.refused', 'Refused') + suffix}</Badge>;
    default:
      return <Badge variant="danger">{t('ops.activity.result.failed', 'Failed') + suffix}</Badge>;
  }
}

function filterWords(field: keyof ActivityFilters): string {
  switch (field) {
    case 'businessId':
      return t('ops.activity.filter.businessInvalid', 'The business ID is not right. Paste the full ID.');
    case 'action':
      return t(
        'ops.activity.filter.actionInvalid',
        'Enter an action code like staff.read, or leave it empty.',
      );
    default:
      return t('ops.activity.filter.datesInvalid', 'The end date must be on or after the start date.');
  }
}
